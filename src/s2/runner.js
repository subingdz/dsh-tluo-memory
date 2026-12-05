/**
 * S2 主流程：造一个整理 agent、把活儿交给它、等它跑完、归档。
 *
 * 为什么是 agent 而不是一次裸 LLM 调用（用户 m04754 裁定）：整理需要
 * "看一批 → 觉得可疑 → 去查相邻那条 → 再决定改不改"，这是多步 + 工具决策，
 * 单次调用做不了。参考 t_mnemon 的 idle review，但简化了两级 owner/子代理，
 * 单层 agent + 十个工具足够。
 *
 * 生命周期三条：
 *  1) 每次运行新建会话（`tluo-memory-task-v1-<uuid>`），跑完 dispose + 归档，
 *     和 mnemon 的 archiveTaskSession 同一套做法——否则会话列表会被这些
 *     临时会话塞满。归档失败不影响主流程结果。
 *  2) 全局单例：同一时刻只允许一次运行。三个触发入口都进同一条队列。
 *  3) 任何失败都只留痕，不抛给触发方（挂旗/定时器里抛错会污染主对话）。
 */
import { newTaskSessionId, isTaskSessionId, TASK_TITLE, S2_TOOLS, REPORT_TOOL } from './mid.js'
import { buildS2ToolSpecs } from './tools.js'
import { loadPersona, loadScan, loadMerge, loadTidy } from './prompts.js'
import { runScan } from './scan.js'
import { makeQueue, makeSingleton } from './queue.js'
import { collectWorkspaces, scanOneSession, backlogWorkspaces } from './sources.js'

function warn(ctx, tag, err) {
  try {
    const msg = err && err.stack ? err.stack : String(err)
    ctx?.logger?.warn?.(`[tluo-memory] s2 ${tag}: ${msg}`)
  } catch {
    /* never throw from logging */
  }
}

/**
 * 建主流程 agent 的 setup 回调：挂预设、装 persona、限工具、注册十个工具。
 * `setup(agentCtx, agent)` 是 DSH 的 AgentSetup 契约；`agentCtx` 是这个
 * agent 的私有作用域，注册的东西随它销毁。
 */
function makeSetup({ ctx, store, config, state, defineTool }) {
  return async (agentCtx, agent) => {
    // 1) 挂预设：不挂就是空壳（只有共享 loop，没有人格没有工具）。
    const presets = ctx.get?.('agentPresets')
    if (presets && typeof presets.mount === 'function') {
      try {
        await presets.mount(agentCtx)
      } catch (err) {
        warn(ctx, 'preset mount skipped', err)
      }
    }

    // 2) 人格：用 systemPrompt.section，占位在 deployment persona prefix 之前。
    //    这是官方"身份/指令"的注入口（见 @deepseek-ai/dsh-time-context 的用法）。
    if (typeof agentCtx.systemPrompt?.section === 'function') {
      agentCtx.systemPrompt.section({
        name: 'tluo-memory:s2-persona',
        order: agentCtx.systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 10,
        text: loadPersona(),
      })
      // 本次运行的上下文：在整理哪个范围、模式是什么、今天几号。
      agentCtx.systemPrompt.section({
        name: 'tluo-memory:s2-scope',
        order: (agentCtx.systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 10) + 1,
        text: scopeText(state),
      })
    }

    // 3) 工具分权：只放这十个。restrict 是"交集"语义，不会放开别的。
    if (typeof agentCtx.tools?.restrict === 'function') {
      agentCtx.tools.restrict({ allow: [...S2_TOOLS] })
    }

    // 4) 注册工具。注意用 agentCtx.tools.register，注册在这个 agent 的作用域里，
    //    对话侧 agent 看不到——这正是"共用一套 store、分权靠 restrict"的落点。
    for (const spec of buildS2ToolSpecs({ store, state, ctx })) {
      agentCtx.tools.register(defineTool(spec))
    }

    // 5) 给 loop 一个明确的收尾信号：记忆整理 agent 不该自己再拉长对话。
    void agent
  }
}

function scopeText(state) {
  const rows = [`本次整理范围：${state.scope || '未指定'}`]
  if (state.cwd) rows.push(`工作区：${state.cwd}`)
  if (state.sessionIds?.length) rows.push(`涉及会话：${state.sessionIds.length} 个`)
  if (state.mode) rows.push(`模式：${state.mode}`)
  rows.push(`今天：${new Date().toISOString().slice(0, 10)}`)
  return rows.join('\n')
}

/**
 * 跑一次整理。返回 { runId, status, detail, changes, findings }。
 * 调用方必须是队列的独占持有者。
 */
export async function runOnce({ ctx, store, config, trigger, scope, cwd, sessionIds, defineTool, signal }) {
  const runId = 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  const taskSessionId = newTaskSessionId()
  const state = {
    changes: 0,
    findings: 0,
    report: null,
    reported: false,
    scope,
    cwd,
    taskSessionId,
    sessionIds: sessionIds || [],
    mode: config.mode,
  }

  await store.startRun({
    id: runId,
    trigger,
    scope: scope || '',
    status: 'running',
    detail: null,
    findings: 0,
    changes: 0,
    startedAt: Date.now(),
    endedAt: null,
  })

  const ctl = new AbortController()
  const onAbort = () => ctl.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(
    () => ctl.abort(new Error('s2 run timeout')),
    Math.max(60000, Number(config.s2RunTimeoutMs) || 600000),
  )

  let agent = null
  let handle = null
  let status = 'completed'
  let detail = null
  try {
    const agents = ctx.agents
    if (!agents || typeof agents.create !== 'function') throw new Error('agents service unavailable')

    // route 走主对话同一套解析：requestHeader().config → agent.options → 配置覆写。
    const route = resolveRouteForTask(ctx, config)
    handle = await agents.create({
      sessionId: taskSessionId,
      meta: { cwd: cwd || process.cwd() },
      agentOptions: {
        ...(route.provider ? { provider: route.provider } : {}),
        ...(route.model ? { model: route.model } : {}),
        maxTokens: config.s2AgentMaxOutputTokens,
      },
      signal: ctl.signal,
      setup: makeSetup({ ctx, store, config, state, defineTool }),
    })
    agent = handle.agent

    // 预设的标题写在会话上，便于归档时认领与排查。
    try {
      agent.session?.append?.('session/title', { title: TASK_TITLE, source: { kind: 'user' } })
    } catch {
      /* 标题只是便利，失败无所谓 */
    }

    const startSeq = agent.session?.seq ?? 0
    const prompt = buildTaskPrompt({ state, config, kind: trigger, store })
    agent.followup({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })

    // 等它彻底安静：中途可能还会有工具步，不能只看一次 whenIdle。
    for (;;) {
      if (ctl.signal.aborted) throw ctl.signal.reason || new Error('aborted')
      await agent.whenIdle()
      const seq = agent.session?.seq ?? 0
      if (agent.status === 'idle' && (agent.session?.seq ?? 0) === seq) break
    }

    // 读这一轮的结果：投了没投报告、有没有报错。
    const end = lastTurnEnd(agent.session, startSeq)
    const reason = end?.data?.reason
    if (reason?.kind === 'error') {
      status = 'failed'
      detail = 'turn ended with error: ' + String(reason.error?.message || '').slice(0, 300)
    } else if (reason?.kind === 'aborted') {
      status = 'skipped'
      detail = 'run aborted'
    } else if (!state.reported) {
      // 没调 memory_report 也算跑完了，但记一笔——这类运行通常没做完该做的事。
      status = 'completed'
      detail = 'agent finished without calling memory_report'
    }
  } catch (err) {
    status = ctl.signal.aborted ? 'skipped' : 'failed'
    detail = String(err?.message || err).slice(0, 400)
    warn(ctx, 'run failed', err)
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
    try {
      if (handle && typeof handle.dispose === 'function') await handle.dispose()
    } catch (err) {
      warn(ctx, 'dispose failed', err)
    }
    // 归档：脚本会话不留在会话列表里。dispose 之后再归档（否则 agents.get 还查得到，
    // 归档会被跳过——见 t_mnemon/task-session-cleanup.ts 的判据顺序）。
    await archiveTaskSession(ctx, taskSessionId, agent)
    const summary = state.report?.summary || detail || '（无报告）'
    try {
      await store.finishRun(runId, {
        status,
        detail: summary,
        findings: state.findings,
        changes: state.changes,
      })
    } catch (err) {
      warn(ctx, 'finishRun failed', err)
    }
  }

  return { runId, status, detail, changes: state.changes, findings: state.findings, report: state.report }
}

/** 主流程的模型路由：优先复用最近活跃的会话配置，其次 agent default，再次配置覆写。 */
export function resolveRouteForTask(ctx, config) {
  if (config.llmProvider && config.llmModel) return { provider: config.llmProvider, model: config.llmModel }
  try {
    const el = ctx.get?.('agentDefaultModel')
    if (el && typeof el.currentSelection === 'function') {
      const sel = el.currentSelection()
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model }
    }
  } catch {
    /* fall through */
  }
  // 再退一步：从任意活会话的 requestHeader 借路由（与 ①② 的解析顺序一致）。
  try {
    for (const a of ctx.agents?.list?.() || []) {
      const cfg = a?.session?.requestHeader?.()?.config
      if (cfg?.provider && cfg?.model) return { provider: cfg.provider, model: cfg.model }
    }
  } catch {
    /* fall through */
  }
  return {}
}

function lastTurnEnd(session, afterSeq) {
  try {
    const events = session.snapshotEvents(afterSeq) || []
    for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'turn/end') return events[i]
  } catch {
    /* ignore */
  }
  return undefined
}

/**
 * 会话归档。判据顺序照 t_mnemon：
 * 已归档/已固定就跳过；还有活 agent 就跳过；否则 archiveSession。
 * 这里额外用 id 前缀兜底——只归档自己造的。
 */
export async function archiveTaskSession(ctx, sessionId, agent) {
  try {
    if (!isTaskSessionId(sessionId)) return false
    const reg = ctx.get?.('workspaceRegistry')
    if (!reg || typeof reg.archiveSession !== 'function') return false
    if (reg.archivedSessionIds?.includes?.(sessionId)) return false
    if (reg.pinnedSessionIds?.includes?.(sessionId)) return false
    if (ctx.agents?.get?.(sessionId) !== undefined) return false
    void agent
    await reg.archiveSession(sessionId)
    return true
  } catch (err) {
    warn(ctx, 'archive failed', err)
    return false
  }
}

/** 拼给整理 agent 的第一条任务消息。人是看不到的（会话随后归档），但它决定这一趟做什么。 */
export function buildTaskPrompt({ state, config, kind }) {
  const lines = []
  if (kind === 'idle') {
    lines.push('请整理这个会话新增的记忆原料。')
  } else if (kind === 'backlog') {
    lines.push('这个工作区积压了未整理的候选料，请把该区的会话一并处理。')
  } else if (kind === 'timer') {
    lines.push('这是定期的全库整理。请按下面的步骤做。')
  } else {
    lines.push('请做一次记忆库整理。')
  }
  lines.push('')
  lines.push('步骤：')
  lines.push('1. 先用 memory_search / memory_get 把范围内相关的记忆看清楚，不要凭印象改。')
  lines.push('2. 有确定该记的，用 memory_save 新增；有错的，用 memory_update 改；重复的用 memory_merge。')
  lines.push('3. 挂旗太久或明显成立的，用 memory_confirm 确认；明显失效的用 memory_forget；拿不准的用 memory_question。')
  lines.push('4. 没有值得改的就什么都不改——默认不动是正确的选择。')
  lines.push('5. 最后调一次 memory_report 收尾。')
  lines.push('')
  if (state.sessionIds?.length) {
    lines.push(`本次涉及的会话 id：${state.sessionIds.join(', ')}`)
    lines.push('需要看原文时用 memory_get 拿到的 provenance 里的 seq 区间，不要臆测。')
  }
  if (Number(config.s2BacklogDays) > 0) {
    lines.push(`判定"待复核积压"的天数阈值：${config.s2BacklogDays} 天。`)
  }
  return lines.join('\n')
}

/** 单例队列：三个触发入口共用，保证同一时刻只有一次运行。 */
export function makeRunner({ ctx, store, config, defineTool }) {
  const queue = makeQueue()
  // 按 key 去重解决"同一件事不重复做"，singleton 解决"不同的事不要同时做"。
  // 两者都要：idle 和 backlog 的 key 不同，光靠去重会并发跑两次。
  const singleton = makeSingleton()
  let lastRun = null

  async function submit(job) {
    if (!config.s2Enabled) return { status: 'skipped', detail: 's2 disabled' }
    const key = job.trigger + ':' + (job.scope || '')
    return queue.enqueue(key, () =>
      singleton.run(async () => {
        const r = await runOnce({
          ctx,
          store,
          config,
          trigger: job.trigger,
          scope: job.scope,
          cwd: job.cwd,
          sessionIds: job.sessionIds,
          defineTool,
          signal: job.signal,
        })
        lastRun = r
        return r
      }),
    )
  }

  return {
    submit,
    get lastRun() {
      return lastRun
    },
    get busy() {
      return queue.busy()
    },
    /** 定时扫描：按游标续跑，一次处理 s2MaxSessionsPerRun 个会话。 */
    async tickTimer() {
      if (!config.s2Enabled) return null
      const st = store.getS2State()
      const now = Date.now()
      if (now - st.lastFullScanAt < config.s2FullScanIntervalMs) return null
      const picked = pickSessions({ ctx, store, config, cursor: st.lastScanCursor })
      if (!picked.list.length) {
        await store.setS2State({ lastFullScanAt: now, lastScanCursor: null })
        return null
      }
      const r = await submit({
        trigger: 'timer',
        scope: 'timer-scan',
        cwd: picked.list[0]?.cwd || '',
        sessionIds: picked.list.map((s) => s.sessionId),
      })
      await store.setS2State({
        lastScanCursor: picked.nextCursor,
        ...(picked.done ? { lastFullScanAt: now } : {}),
      })
      return r
    },
    /** 积压触发：某工作区 pending 超过阈值就跑一次。 */
    async tickBacklog() {
      if (!config.s2Enabled) return null
      const st = store.getS2State()
      if (Date.now() - st.lastBacklogScanAt < config.s2BacklogCooldownMs) return null
      const hot = backlogWorkspaces({ store, threshold: config.s2BacklogThreshold })
      if (!hot.length) {
        await store.setS2State({ lastBacklogScanAt: Date.now() })
        return null
      }
      const target = hot[0]
      const sessions = pickSessions({ ctx, store, config, cwd: target.cwd }).list
      const r = await submit({
        trigger: 'backlog',
        scope: 'backlog:' + target.cwd,
        cwd: target.cwd,
        sessionIds: sessions.map((s) => s.sessionId),
      })
      await store.setS2State({ lastBacklogScanAt: Date.now() })
      return r
    },
    /** idle 触发：某个会话刚安静下来。 */
    async tickIdle(sessionId, cwd) {
      if (!config.s2Enabled) return null
      await store.setS2State({ lastIdleScanAt: Date.now() })
      return submit({
        trigger: 'idle',
        scope: 'idle:' + sessionId,
        cwd: cwd || '',
        sessionIds: [sessionId],
      })
    },
  }
}

/**
 * 挑一批会话。游标是"上次扫到哪儿"的字符串（`cwd|sessionId`），
 * 保证 N 个工作区 × M 个会话不会每次从头扫，也不会漏。
 */
export function pickSessions({ ctx, config, cursor, cwd }) {
  const all = collectWorkspaces(ctx)
  const flat = []
  for (const ws of all) {
    if (cwd && ws.cwd !== cwd) continue
    for (const s of ws.sessions) flat.push({ ...s, cwd: ws.cwd })
  }
  flat.sort((a, b) => (a.cwd || '').localeCompare(b.cwd) || (a.sessionId || '').localeCompare(b.sessionId || ''))
  let start = 0
  if (cursor) {
    const idx = flat.findIndex((x) => (x.cwd || '') + '|' + x.sessionId === cursor)
    // 游标记的是"上次处理到的那个"，所以下一次从它后面接着走，不是重跑它。
    if (idx >= 0) start = idx + 1
  }
  const limit = Math.max(1, Number(config.s2MaxSessionsPerRun) || 8)
  const slice = flat.slice(start, start + limit)
  const done = start + limit >= flat.length
  const nextCursor = done ? null : (slice[slice.length - 1]?.cwd || '') + '|' + (slice[slice.length - 1]?.sessionId || '')
  return { list: slice, done, nextCursor }
}

export { scanOneSession, loadScan, loadMerge, loadTidy }
