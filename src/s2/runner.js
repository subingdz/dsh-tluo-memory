/**
 * S2 执行层：给一次任务装配一个一次性 agent，并把这次任务跑完。
 *
 * 每次运行新建自己的 agent 和会话，结束后 dispose；任务之间不继承上下文，
 * 也不让上一条任务的失败影响下一条。
 *
 * 生命周期三条（沿用）：
 *  1) 会话用 `tluo-memory-task-v1-<uuid>` 命名并带 `origin:"subagent"`，
 *     既不出现在会话列表，也不会被"收集会话"的路径当成用户会话。
 *  2) 每个角色一条自己的串行队列（scheduler.js），角色之间可以并发。
 *  3) 任何失败只留痕，不抛给触发方——挂旗/定时器里抛错会污染主对话。
 */
import { isTaskSessionId, S2_TOOLS } from './mid.js'
import { buildS2ToolSpecs } from './tools.js'
import { loadPrompt, loadScan, loadMerge, loadTidy } from './prompts.js'
import { collectWorkspaces, scanOneSession } from './sources.js'
import { resolveAuxRoute } from '../llm.js'
import { scopeText } from './task.js'
import { ledgerOf } from './ledger.js'

/**
 * `memory_report` 写下报告即表示任务完成。工具的返回值本身不会结束 turn，
 * 因而在下一个 pre-step（下一次模型请求之前）取消本任务 agent，阻止模型继续
 * 调工具烧上下文。只针对创建时绑定的 S2 会话，其他 agent 不受影响。
 */
export function createReportStopHook(state, sessionId) {
  let cancelled = false
  return async function stopAfterMemoryReport(payload, next) {
    try {
      if (
        !cancelled &&
        ledgerOf(state).phase === 'reported' &&
        sessionId &&
        payload?.agent?.session?.id === sessionId &&
        payload?.signal?.aborted !== true &&
        typeof payload?.agent?.cancel === 'function'
      ) {
        payload.agent.cancel({ kind: 'hook', reason: 'memory_report recorded; ending S2 task' })
        cancelled = true
      }
    } catch {
      /* cancellation is best-effort; never veto the pre-step by throwing */
    }
    return next()
  }
}

function warn(ctx, tag, err) {
  try {
    const msg = err && err.stack ? err.stack : String(err)
    ctx?.logger?.warn?.(`[tluo-memory] s2 ${tag}: ${msg}`)
  } catch {
    /* never throw from logging */
  }
}

/**
 * 建一次性 agent 的 setup 回调：挂预设、装人格与范围段、遮蔽继承工具、限制执行并注册本角色工具。
 *
 * 工具分权靠"只注册本角色那几个"，不靠 `restrict({allow})`——restrict 只能遮蔽
 * **继承层**的名字，本作用域 register 进来的永远不在可限制名单里（ARCHITECTURE 11.7）。
 */
export function makeSetup({ ctx, store, config, defineTool, role, state }) {
  return async (agentCtx, agent) => {
    const presets = ctx.get?.('agentPresets')
    if (presets && typeof presets.mount === 'function') {
      try {
        await presets.mount(agentCtx)
      } catch (err) {
        warn(ctx, 'preset mount skipped', err)
      }
    }

    if (typeof agentCtx.systemPrompt?.section === 'function') {
      const base = agentCtx.systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 10
      agentCtx.systemPrompt.section({
        name: 'tluo-memory:persona:' + role.id,
        order: base,
        text: loadPromptSafe(role.persona),
      })
      // 范围是动态的：常驻 agent 的会话跨很多次任务，只有现取才能看到"现在在哪个范围"。
      agentCtx.systemPrompt.section({
        name: 'tluo-memory:scope:' + role.id,
        order: base + 1,
        text: () => scopeText(state),
      })
    }

    if (typeof agentCtx.tools?.restrict === 'function') {
      agentCtx.tools.restrict({ allow: [] })
    }

    const allow = new Set(role.tools)
    // restrict 只过滤继承层；CUA 等插件稍后在 agent 自己的作用域注册，仍然可见。
    // guard 在该作用域的执行链上检查，任何未列入本角色白名单的调用都在执行前拒绝。
    if (typeof agentCtx.tools?.guard !== 'function') {
      throw new Error('S2 task setup requires tools.guard to block tools outside the role allowlist')
    }
    agentCtx.tools.guard((exec) => {
      if (allow.has(exec?.name)) return undefined
      return {
        reason:
          '这个工具不属于当前记忆整理任务。只使用本任务提供的 memory_* 工具完成整理并调用 memory_report；不要运行代码，也不要调用其他工具。',
        info: { name: 'S2ToolDeniedError', code: 'S2_TOOL_DENIED' },
      }
    })

    for (const spec of buildS2ToolSpecs({ store, state, ctx, config })) {
      if (!allow.has(spec.name)) continue
      agentCtx.tools.register(defineTool(spec))
    }

    if (typeof agentCtx.on === 'function' && agent?.session?.id) {
      agentCtx.on('agent/pre-step', createReportStopHook(state, agent.session.id))
    }
  }
}

function loadPromptSafe(name) {
  try {
    return loadPrompt(name)
  } catch {
    return '你是 tluo-memory 的记忆维护 agent。'
  }
}

/**
 * 收工判定：轮询到"有过活动 + 连续两次采样 seq 不变 + status 空闲"。
 *
 * 为什么不用 `agent.whenIdle()`：它只等"当前这轮活动"，本来就空闲时立刻返回，
 * 不构成"我们刚投的任务跑完了"的判据；而且它不接受 signal，超时中断后不会 reject。
 */
export async function waitIdle({ agent, startSeq, signal, stallMs, onSample }) {
  let sawActivity = false
  let stable = 0
  let lastSeq = startSeq
  let lastChangeAt = Date.now()

  for (;;) {
    // Sample usage before checking abort: a task can cross its token/call cap
    // between two tool steps, in which case onSample aborts the signal.
    if (typeof onSample === 'function') {
      try { await onSample() } catch { /* metering must not break waiting */ }
    }
    if (signal?.aborted) throw signal.reason || new Error('aborted')
    const seq = agent.session?.seq ?? 0
    if (seq > startSeq) sawActivity = true
    if (seq !== lastSeq) lastChangeAt = Date.now()

    if (sawActivity && agent.status === 'idle' && seq === lastSeq) {
      if (++stable >= 2) return { sawActivity }
    } else {
      stable = 0
    }
    lastSeq = seq

    if (stallMs > 0 && Date.now() - lastChangeAt > stallMs) {
      const err = new Error('s2 task stalled for ' + Math.round(stallMs / 1000) + 's')
      err.stalled = true
      throw err
    }
    await new Promise((r) => setTimeout(r, 250))
  }
}

/**
 * 收尾状态判定（纯函数，便于测试）：
 *  · 调过 memory_report → completed
 *  · 超时/中断但已有改动 → partial（不是失败）
 *  · 什么都没干就被停 → failed / skipped
 */
export function classifyRunEnd({ reported, timedOut, aborted, changes = 0 }) {
  if (reported) return 'completed'
  if (timedOut) return changes > 0 ? 'partial' : 'failed'
  if (aborted) return changes > 0 ? 'partial' : 'skipped'
  return 'failed'
}

/** 主流程常驻角色的模型路由：角色槽位覆写 → 全局覆写 → agent 默认 → 活会话。 */
export function resolveRouteForTask(ctx, config, roleId) {
  return resolveAuxRoute(ctx, config, roleId ? `s2.${roleId}` : undefined) || {}
}

export function lastTurnEnd(session, afterSeq) {
  try {
    const events = session.snapshotEvents(afterSeq) || []
    for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'turn/end') return events[i]
  } catch {
    /* ignore */
  }
  return undefined
}

/**
 * 会话归档。判据顺序：已归档/已固定跳过；还有活 agent 跳过；只归档自己造的。
 * 调用前必须先 dispose，否则 `agents.get()` 还查得到，归档被跳过。
 */
export async function archiveTaskSession(ctx, sessionId) {
  try {
    if (!isTaskSessionId(sessionId)) return false
    const reg = ctx.get?.('workspaceRegistry')
    if (!reg || typeof reg.archiveSession !== 'function') return false
    if (reg.archivedSessionIds?.includes?.(sessionId)) return false
    if (reg.pinnedSessionIds?.includes?.(sessionId)) return false
    if (ctx.agents?.get?.(sessionId) !== undefined) return false
    await reg.archiveSession(sessionId)
    return true
  } catch (err) {
    warn(ctx, 'archive failed', err)
    return false
  }
}

/**
 * 挑一批会话。游标是 `cwd|sessionId`（上次处理到的那条），下一次从它后面接。
 * `limit<=0` 表示不限（经济模式读候选料时用，材料很小，一次看完）。
 * 返回 `{ list, done, nextCursor, batch, error }`：
 *  - `error === null` 且 `list=[]` 是**成功的空清单**（合法空库，done=true、nextCursor=null）；
 *  - 只有会话清单查询不可用/失败时 `error` 才非空（此时 list=[]，done/nextCursor 无意义）。
 *  - `batch` 是本次分页在**当前**会话清单里的序号/总批数；会话增删或每批条数
 *    改变后，后续批次的总数可能随之变化。空清单单批不分页，batch=null。
 */
export async function pickSessions({ ctx, config, cursor, cwd, limit }) {
  const sink = { lastCollectError: null }
  const all = await collectWorkspaces(ctx, sink)
  const flat = []
  for (const ws of all) {
    if (cwd && ws.cwd !== cwd) continue
    for (const s of ws.sessions) flat.push({ ...s, cwd: ws.cwd })
  }
  flat.sort((a, b) => (a.cwd || '').localeCompare(b.cwd) || (a.sessionId || '').localeCompare(b.sessionId || ''))

  let start = 0
  if (cursor) {
    const idx = flat.findIndex((x) => (x.cwd || '') + '|' + x.sessionId === cursor)
    if (idx >= 0) start = idx + 1
  }
  // limit 未给时退回配置里的页大小；显式 0 表示"不限"。
  const cap = limit === undefined || limit === null ? Number(config?.s2MaxSessionsPerRun) || 8 : Number(limit)
  const n = Number.isFinite(cap) && cap > 0 ? cap : flat.length || 1
  const slice = flat.slice(start, start + n)
  const done = start + n >= flat.length
  const nextCursor = done ? null : (slice[slice.length - 1]?.cwd || '') + '|' + (slice[slice.length - 1]?.sessionId || '')
  const total = slice.length ? Math.ceil(flat.length / n) : 0
  const batch = total ? { index: Math.min(total, Math.floor(start / n) + 1), total } : null
  return { list: slice, done, nextCursor, batch, error: sink.lastCollectError }
}

export { scanOneSession, loadScan, loadMerge, loadTidy }
