import { makeSingleton } from './queue.js'
import { ROLES } from './roles.js'
import { createState, resetState, buildTaskPrompt } from './task.js'
import { emptyLedger, normalizeLedger } from './ledger.js'

/** 把 pickSessions 结果里的 revision 收成 `{ sessionId: revision }`，交给材料层判"没变就不重读"。 */
function revisionMap(list) {
  const out = {}
  for (const s of list || []) if (s && s.sessionId && s.revision) out[s.sessionId] = String(s.revision)
  return out
}
import { buildMaterial, numberSetting } from './material.js'
import {
  archiveTaskSession,
  classifyRunEnd,
  lastTurnEnd,
  makeSetup,
  pickSessions,
  resolveRouteForTask,
  waitIdle,
} from './runner.js'
import { makeTaskSessionId, taskTitleOf } from './mid.js'
import { resolveLowestEffort } from '../llm.js'
import { backlogWorkspaces } from './sources.js'
import { runScan, saveBacklogFindings } from './scan.js'
import { needsTidy, runTidy, tidyLimit } from './tidy.js'
import { archiveClosedWorkspaceMemories } from './archive.js'
import { runReinforce, reinforceSummaryLine } from '../reinforce.js'
import { runAutoForget, forgetSummaryLine } from '../forget.js'
import { runWorkerLoop } from './worker-loop.js'
import {
  beginTask,
  dynamicRequestBudget,
  initUsage,
  meterUsage,
  planModelUsage,
  readBudget,
  reliabilityPolicy,
  resolveContextWindow,
  sampleAgentUsage,
  usageSummary,
} from './budget.js'

function warn(ctx, tag, err) {
  try {
    ctx?.logger?.warn?.(`[tluo-memory] s2 ${tag}: ${err?.stack || err}`)
  } catch {
    /* never throw from logging */
  }
}

/** run 只接收正整数轴、且序号不超过总数的批次快照；其余一律视作未分批。 */
function validRunBatch(batch) {
  if (!batch || typeof batch !== 'object') return null
  const { index, total } = batch
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 1 || index > total) return null
  return { index, total }
}

/**
 * 角色任务的有效候选清单。
 *
 * idle 自动触发与手动单会话此前不带 task.pending，导致提示词说“没有积压候选”，
 * memory_source(candidateId=C1) 也解析不了；timer 自动触发同理。调用方显式给出的
 * 数组（包括空数组）保持原样，未给出时从存储按本次范围补全。
 */
function pendingForTask(store, roleId, task) {
  if (Array.isArray(task?.pending)) return task.pending
  if (!store || typeof store.pendingCandidates !== 'function') return []
  if (roleId === 'idle') {
    const ids = new Set(Array.isArray(task?.sessionIds) ? task.sessionIds : [])
    return store
      .pendingCandidates('', Number.MAX_SAFE_INTEGER)
      .filter((c) => ids.has(c.sessionId))
      .slice(0, 30)
  }
  const cwd = roleId === 'backlog' ? String(task?.cwd || '') : ''
  return store.pendingCandidates(cwd)
}

/**
 * 一个角色 = 一个串行槽位 + 一条自己的队列；每个任务创建一个一次性 agent。
 *
 * 同一个角色内部严格串行，因为一次任务里"读一批 → 判断 → 改"整段不能被第二次任务插进来。
 */
class RoleSlot {
  constructor({ ctx, store, config, defineTool, role }) {
    this.ctx = ctx
    this.store = store
    this.config = config
    this.defineTool = defineTool
    this.role = role

    this.state = createState()
    this.state.role = role.id

    this.handle = null
    this.sessionId = null
    this.taskCount = 0
    this.runs = 0
    this.lastRun = null
    this.currentBatch = null
    this.running = false
    this.lastError = null
    this.pendingKeys = new Set()
    this.singleton = makeSingleton()
    this.useWorker = false
  }

  get busy() {
    return this.running
  }

  get depth() {
    return this.singleton.depth
  }

  /** 为本次任务创建一次性 agent。会话带 `origin:"subagent"`，不出现在会话列表。 */
  async ensure() {
    const sessionId = makeTaskSessionId()
    this.sessionId = sessionId
    this.state.taskSessionId = sessionId
    const executor = this.config.s2Executor ?? 'dsh'
    if (executor !== 'dsh' && executor !== 'worker') {
      throw new Error(`s2Executor 只能是 dsh 或 worker，收到：${String(this.config.s2Executor)}`)
    }
    this.useWorker = executor === 'worker'

    const route = resolveRouteForTask(this.ctx, this.config, this.role.id)
    const window = await resolveContextWindow(this.ctx, route.provider, route.model)
    const req = dynamicRequestBudget(window, this.config.s2AgentMaxOutputTokens)
    this.requestBudget = { ...req, provider: route.provider, model: route.model }

    // 任务 agent 的思考档。
    //
    // 实测（2026-12-09 第三次真机）：默认思考档下，模型每一步都把全部 8000 输出
    // token 烧在 reasoning 上——usage `outputTokens:8000`，content 块只有一个
    // reasoning、没有任何 tool-call，于是连续三段 turn 全被 maxTokens 截断，
    // 一次库都没写。治理判断是"照着清单核对、动手或不动"，不需要长篇推演，
    // 取模型给的最低档即可；`preferLowestReasoning` 与 scan/merge/tidy 共用同一个开关。
    let reasoningEffort
    if (this.config.preferLowestReasoning !== false) {
      try {
        reasoningEffort = await resolveLowestEffort(this.ctx, route.provider, route.model)
      } catch {
        reasoningEffort = undefined
      }
    }
    this.reasoningEffort = reasoningEffort

    if (this.useWorker) {
      this.handle = null
      return null
    }

    const handle = await this.ctx.agents.create({
      sessionId,
      meta: { cwd: this.state.cwd || process.cwd(), origin: 'subagent' },
      agentOptions: {
        ...(route.provider ? { provider: route.provider } : {}),
        ...(route.model ? { model: route.model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        maxTokens: req.maxOutput,
      },
      setup: makeSetup({
        ctx: this.ctx,
        store: this.store,
        config: this.config,
        defineTool: this.defineTool,
        role: this.role,
        state: this.state,
      }),
    })
    this.handle = handle
    try {
      handle.agent?.session?.append?.('session/title', {
        title: taskTitleOf(this.role.id),
        source: { kind: 'user' },
      })
    } catch {
      /* 标题只是便利 */
    }
    return handle
  }

  /** 销毁本次任务 agent（结束 / 出错 / 插件卸载都走这里），然后归档它的会话。 */
  async dispose() {
    const handle = this.handle
    const sessionId = this.sessionId
    this.handle = null
    this.sessionId = null
    this.state.taskSessionId = ''
    if (handle) {
      try {
        if (typeof handle.dispose === 'function') await handle.dispose()
      } catch (err) {
        warn(this.ctx, 'dispose failed (' + this.role.id + ')', err)
      }
    }
    if (sessionId && !this.useWorker) await archiveTaskSession(this.ctx, sessionId)
  }

  /** 这个角色槽是否已有一个同 scope 的任务在排队/在跑（用于同步判重）。 */
  hasPending(scope) {
    return this.pendingKeys.has(this.role.id + ':' + (scope || ''))
  }

  async submit(task) {
    const key = this.role.id + ':' + (task.scope || '')
    if (this.pendingKeys.has(key)) return { status: 'skipped', detail: 'duplicate ' + key }
    this.pendingKeys.add(key)
    // owner 显式请求排在自动触发之前（同一角色槽内）；不抢占正在跑的那一轮。
    const priority = task.priority === 'owner' ? 1 : 0
    return this.singleton.run(async () => {
      try {
        return await this.run(task)
      } finally {
        this.pendingKeys.delete(key)
      }
    }, { priority })
  }

  async run(task) {
    const { ctx, store, config, role } = this
    const startedAt = Date.now()
    const runId = 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    const timeoutMs = Math.max(60000, Number(config.s2RunTimeoutMs) || 600000)
    const stallMs = Math.max(60000, Number(config.s2TaskStallMs) || 1200000)

    this.running = true
    this.currentBatch = validRunBatch(task.batch)
    this.state.cwd = task.cwd || ''
    this.state.archived = 0
    const runLedger = emptyLedger({ runId, taskSessionId: this.sessionId || '', role: role.id })
    // 本轮干净状态：必须在可能失败的 ensure() 之前清掉上一轮遗留的 reported/report/changes，
    // 否则常驻 agent 重建失败时 catch 会把上一轮的成功报告误判成本轮 completed。
    const effectivePending = pendingForTask(store, role.id, task)
    resetState(this.state, {
      role: role.id,
      taskSessionId: this.sessionId || '',
      cwd: task.cwd,
      sessionIds: task.sessionIds,
      pending: effectivePending,
      findings: [],
      runId,
      ledger: runLedger,
    })

    const scanDiag = { scanned: 0, batches: 0, failed: 0, splits: 0, error: null, route: null }
    let status = 'completed'
    let detail = null
    let materialProgress = null

    try {
      await store.startRun({
        id: runId,
        role: role.id,
        trigger: role.id,
        scope: task.scope || '',
        status: 'running',
        batch: this.currentBatch,
        detail: null,
        findings: 0,
        changes: 0,
        ledger: runLedger,
        startedAt,
        endedAt: null,
      })
    } catch (err) {
      warn(ctx, 'startRun failed', err)
    }

    const ctl = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ctl.abort(new Error(`s2 ${role.id} task timeout after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    // 触发方（例如测试或手动取消）也能打断这次任务。
    const onOuterAbort = () => ctl.abort(task.signal?.reason || new Error('s2 task cancelled'))
    if (task.signal) {
      if (task.signal.aborted) onOuterAbort()
      else task.signal.addEventListener('abort', onOuterAbort, { once: true })
    }
    const meter = beginTask(this.ctx, { role: role.id, controller: ctl })
    let startSeq = 0
    const usageState = { seen: new Set() }
    const sample = () =>
      this.handle?.agent?.session
        ? sampleAgentUsage(this.ctx, meter, this.handle.agent.session, startSeq, usageState)
        : Promise.resolve()
    const assertActive = () => {
      if (!ctl.signal.aborted) return
      const reason = ctl.signal.reason
      throw reason instanceof Error ? reason : new Error('s2 task aborted')
    }

    try {
      try {
      const pre = await readBudget(this.ctx, { store, config })
      if (pre.guard?.paused) {
        throw new Error(`usage guard paused: ${pre.guard.reason || 'owner confirmation required'}`)
      }
      const handle = await this.ensure()
      const agent = handle?.agent || null

      // ensure() 才生成一次性的任务会话 id。台账必须在此后同步到持久 run，
      // 否则工具 provenance 与 runs.ledger.taskSessionId 对不上（真机实测为空串）。
      if (this.sessionId && runLedger.taskSessionId !== this.sessionId) {
        runLedger.taskSessionId = this.sessionId
        runLedger.updatedAt = Date.now()
        try {
          if (typeof store.updateRunLedger === 'function') {
            await store.updateRunLedger(runId, (raw) =>
              normalizeLedger({ ...(raw || runLedger), taskSessionId: this.sessionId }, {
                runId,
                taskSessionId: this.sessionId,
                role: role.id,
              }),
            )
          }
        } catch (err) {
          warn(ctx, 'sync run taskSessionId failed', err)
        }
      }

      resetState(this.state, {
        role: role.id,
        taskSessionId: this.sessionId,
        cwd: task.cwd,
        sessionIds: task.sessionIds,
        pending: effectivePending,
        findings: store.openFindings().slice(0, 40),
        runId,
        ledger: runLedger,
      })

      // 先由程序判掉"指控对象已经不在了"的结论（涉及的记忆全已失效/已合并）。
      // 这类结论不该进提示词浪费模型的注意力，也不该指望模型去点"判掉"。
      const moot = await store.autoDismissMootFindings()
      if (moot > 0) this.state.findings = store.openFindings().slice(0, 40)

      // 全库治理先做只读存量审查（不动数据，结论交给 agent 处理）。
      if (role.id === 'timer' && config.auditEnabled !== false) {
        try {
          let auditCursor = null
          try {
            const prevState = typeof store.getS2State === 'function' ? await store.getS2State() : null
            if (typeof prevState?.auditCursor === 'string' && prevState.auditCursor) auditCursor = prevState.auditCursor
          } catch (err) {
            warn(ctx, 'read audit cursor failed', err)
          }
          const scanResult = await runScan({
            ctx,
            store,
            config,
            runId,
            memories: store.allMemories(),
            signal: ctl.signal,
            stats: scanDiag,
            cursor: auditCursor,
            meter,
          })
          // 增量审查游标：审完（含失败批次）的进度持久化到 s2state；中止/超时发生时
          // runScan 返回的 nextCursor 停在上一个已尝试完的批次，绝不越过未审部分。
          try {
            if (scanResult && typeof store.setS2State === 'function') {
              const done = scanResult.done === true
              const next = done ? null : scanResult.nextCursor ?? auditCursor
              await store.setS2State({ auditCursor: next })
            }
          } catch (err) {
            warn(ctx, 'persist audit cursor failed', err)
          }
          await saveBacklogFindings({
            store,
            runId,
            memories: store.allMemories(),
            backlogDays: config.s2BacklogDays,
          })
          this.state.findings = store.openFindings().slice(0, 40)
        } catch (err) {
          scanDiag.error = String(err?.message || err).slice(0, 200)
          warn(ctx, 'scan failed (task continues)', err)
        }
      // 审查用量计入账本；护栏暂停或超时后不得再发主代理请求。
        assertActive()
      }

      // 工作区关闭 → 存档它的记忆（ARCHITECTURE 12.2.2）。放在建材料之前：
      // 存档后的记忆不该再进这一轮的材料与召回。
      if (role.id === 'timer') {
        try {
          const arc = await archiveClosedWorkspaceMemories({ ctx, store })
          if (arc.archived || arc.restored) {
            this.state.archived = arc.archived || 0
            ctx?.logger?.info?.(
              `[tluo-memory] workspace archive sync: archived ${arc.archived || 0}, restored ${arc.restored || 0}`,
            )
          }
          if (arc.skipped || arc.error) {
            warn(ctx, 'archive sync skipped/failed part', new Error(String(arc.skipped || arc.error)))
          }
        } catch (err) {
          warn(ctx, 'archive closed workspaces failed', err)
        }
      }

      materialProgress = {}
      // 单次请求上下文预算是动态的：按本次实际路由模型的窗口分配输出、固定开销与输入材料。
      const reqBudget = this.requestBudget || dynamicRequestBudget(32768, config.s2AgentMaxOutputTokens)
      const bare = buildTaskPrompt({ role, state: this.state, config, material: '' })
      const promptCharLimit = reqBudget.promptChars
      if (bare.length >= promptCharLimit - 600) {
        throw new Error(`task prompt exceeds dynamic context budget (${bare.length}/${promptCharLimit} chars)`)
      }
      const configuredTotal = Math.max(4000, numberSetting(config.s2MaterialMaxChars, 90000))
      const configuredPerSession = Math.max(2000, numberSetting(config.s2MaterialPerSessionChars, 20000))
      const materialChars = Math.min(Math.max(600, promptCharLimit - bare.length), configuredTotal)
      const material = await buildMaterial({
        ctx,
        store,
        config,
        role,
        task,
        progress: materialProgress,
        limits: {
          totalChars: materialChars,
          perSessionChars: Math.min(materialChars, configuredPerSession),
        },
      })
      const prompt = buildTaskPrompt({ role, state: this.state, config, material })
      if (prompt.length > promptCharLimit) {
        throw new Error(`built prompt exceeds dynamic context budget (${prompt.length}/${promptCharLimit} chars)`)
      }
      startSeq = agent?.session?.seq ?? 0

      assertActive()
      if (this.useWorker) {
        const r = await runWorkerLoop({
          ctx,
          config,
          store,
          role,
          state: this.state,
          route: { provider: this.requestBudget?.provider, model: this.requestBudget?.model },
          prompt,
          requestBudget: reqBudget,
          meter,
          signal: ctl.signal,
          reasoningEffort: this.reasoningEffort,
          timeoutMs: stallMs,
        })
        status = r.status
        detail = r.detail
        await sample()
        if (meter.exceeded) {
          status = 'failed'
          detail = 'budget guard: ' + meter.exceeded
        }
      } else {
      await planModelUsage(ctx, meter, {
        role: role.id,
        kind: 'agent',
        promptChars: prompt.length,
        maxOutput: reqBudget.maxOutput,
        calls: reliabilityPolicy().plannedAgentCalls,
        now: Date.now(),
      })
      agent.followup({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })
      await waitIdle({ agent, startSeq, signal: ctl.signal, stallMs, onSample: sample })

      // 收尾补推。
      //
      // 实测两种收不了尾的情况：① 模型把"没发现问题"当成可以直接结束，忘了
      // memory_report；② 一个 turn 里读得太多，输出撞上 maxTokens 被硬截断
      // （2026-12-09 首次真机：连续 19 次 memory_get 后 turn/end=max-tokens）。
      // 两种都不是失败，只是"这一轮被切断了"，正确反应是接着推它做完，
      // 而不是记一句"没调 report"就当完成。最多推 3 次：再推下去就是模型的问题。
      let nudges = 0
      let lastKind = lastTurnEnd(agent.session, startSeq)?.data?.reason?.kind
      while (!this.state.reported && nudges < 3 && !ctl.signal.aborted) {
        if (lastKind === 'error' || lastKind === 'aborted') break
        nudges++
        const nudgeStart = agent.session?.seq ?? 0
        const text =
          lastKind === 'max-tokens'
            ? '上一条回复被输出上限截断了，工作没做完。接着做：不要重复已经读过的记忆，直接处理剩下的，做完调用 memory_report 收尾。'
            : '你还没有调用 memory_report。本轮结束的唯一方式是调用一次 memory_report：即使什么都没改，也用一句话说明本轮无改动的原因。现在调用它，然后结束。'
        assertActive()
        await planModelUsage(ctx, meter, {
          role: role.id,
          kind: 'agent-nudge',
          promptChars: text.length,
          maxOutput: reqBudget.maxOutput,
          calls: 2,
          now: Date.now(),
        })
        agent.followup({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
        // 补推的那一轮也得跑完才能判。实测一次 turn 要 100~300s，原来 120s 的
        // 窗口会让刚发出去的补推被判成"没回应"（2026-12-09 只记了"补推 1 次"，
        // 其实后面两轮都在跑）。上限取 stallMs，另封顶 10 分钟。
        const deadline = Date.now() + Math.min(600_000, Math.max(60_000, stallMs))
        while (Date.now() < deadline && !this.state.reported && !ctl.signal.aborted) {
          await sample()
          const e = lastTurnEnd(agent.session, nudgeStart)
          if (e && agent.status === 'idle') break
          await new Promise((r) => setTimeout(r, 500))
        }
        const done = lastTurnEnd(agent.session, nudgeStart)
        if (!done) break
        lastKind = done?.data?.reason?.kind
      }
      if (!this.state.reported) warn(ctx, 'agent never called memory_report', new Error('no report'))

      const end = lastTurnEnd(agent.session, startSeq)
      const reason = end?.data?.reason
      if (this.state.reported) {
        // memory_report 已在最后一步记录；随后的 hook 取消是为了阻止模型再发
        // 一次请求，不能把这次收尾取消误判成任务被取消。
        status = 'completed'
      } else if (reason?.kind === 'error') {
        status = 'failed'
        detail = 'turn ended with error: ' + String(reason.error?.message || '').slice(0, 300)
      } else if (reason?.kind === 'aborted') {
        status = 'skipped'
        detail = 'turn aborted'
      } else if (!this.state.reported) {
        status = 'completed'
        detail =
          reason?.kind === 'max-tokens'
            ? `agent 输出撞上 maxTokens 被截断，补推 ${nudges} 次仍未调用 memory_report`
            : 'agent finished without calling memory_report'
      }
      await sample()
      if (meter.exceeded) {
        status = 'failed'
        detail = 'budget guard: ' + meter.exceeded
      }
      }
    } catch (err) {
      const aborted = ctl.signal.aborted
      const stalled = !!err?.stalled
      status = classifyRunEnd({
        reported: this.state.reported,
        timedOut,
        aborted: aborted && !timedOut,
        changes: this.state.changes,
      })
      if (stalled) detail = 'task stalled; agent cancelled and will be rebuilt'
      else if (aborted) detail = `task timeout after ${Math.round((Date.now() - startedAt) / 1000)}s`
      else detail = String(err?.message || err)
      this.lastError = detail
      await sample().catch(() => {})
      if (meter.exceeded) {
        status = 'failed'
        detail = 'budget guard: ' + meter.exceeded
        this.lastError = detail
      }
      // 卡死兜底：取消当前 turn 并丢弃这个 agent，下一次任务重建。
      try {
        this.handle?.agent?.cancel?.(new Error('s2 task stopped'))
      } catch {
        /* ignore */
      }
      await this.dispose()
      warn(ctx, 'task ended: ' + status + ' (' + role.id + ')', err)
    } finally {
      this.running = false
    }

    this.taskCount++
    this.runs++

    // 记录本次窗口预算，并确保一次性会话已销毁（异常路径也会再次安全调用）。
    this.lastRequestBudget = this.requestBudget || null
    await this.dispose()

    const report = {
      runId,
      role: role.id,
      status,
      batch: this.currentBatch,
      detail: meter.exceeded ? detail : (this.state.report?.summary || detail || '（无报告）'),
      changes: this.state.changes,
      findings: this.state.findings.length,
      scan: scanDiag,
      usage: meterUsage(meter),
      startedAt,
      endedAt: Date.now(),
      taskCount: this.taskCount,
    }
    // 存档是这轮开头做的，模型不知道，所以由程序记进 `side`（结构化字段，见 runSchema）：
    // 2026-12-13 首轮 archivedAt 落了 6 条而 detail 一个字没提；之后把计数拼进 detail
    // 才又被 200 字符渲染上限裁掉。2026-12-14 用户裁定改成结构化字段。
    this.lastRun = report
    // 关键词整理（tidy）：只给 timer（全库治理）做，且只补 keywords 为空的活记忆。
    // 放在 finishRun 之前，好让"关键词 N 条"进 run 的 detail，事后排查看得见。
    // 总预算 s2RunTimeoutMs 覆盖到这里（timer 在最外层 finally 才清）；单次 tidy 调用
    // 固定最多 12 条（见 tidy.js），s2TidyBatchSize 是每轮总量上限。
    const coreCompleted = status === 'completed'
    let tidyApplied = 0
    let tidySide = null
    const setTidySide = (applied, total, skipped, reason, failedBatches = 0, error = '') => {
      tidyApplied = applied || 0
      tidySide = { applied: tidyApplied, total: total || 0, skipped: !!skipped, reason: reason || null }
      // 模型/解析失败不能伪装成“正常无动作”。核心阶段仍保持 completed，
      // 但 side.tidy 要能被最近运行记录和面板查到失败批数及首条原因。
      if (failedBatches > 0) {
        tidySide.failedBatches = failedBatches
        tidySide.error = error || 'tidy failed'
      }
    }
    if (role.id === 'timer' && typeof store.allMemories === 'function') {
      const tidyCap = tidyLimit(config)
      if (!coreCompleted) {
        // 核心阶段没完成（failed/skipped/partial/timeout/outer abort）：不跑 tidy，
        // 也不让 tidy 改写状态；记为因核心未完成而跳过。
        setTidySide(0, 0, true, timedOut ? 'timeout' : ctl.signal.aborted ? 'aborted' : 'core-incomplete')
      } else if (tidyCap <= 0) {
        setTidySide(0, 0, true, 'disabled')
      } else if (ctl.signal.aborted) {
        // 核心阶段已 completed，超时/取消发生在进入 tidy 前：保持 completed，仅记跳过。
        setTidySide(0, 0, true, timedOut ? 'timeout' : 'aborted')
      } else {
        let targets = []
        try {
          const need = store.allMemories().filter(needsTidy)
          targets = need.slice(0, tidyCap)
          if (targets.length === 0) {
            setTidySide(0, 0, true, 'empty')
          } else {
            let r
            try {
              r = await runTidy({ ctx, store, config, memories: targets, signal: ctl.signal, meter })
            } catch (err) {
              warn(ctx, 'tidy failed', err)
              r = { applied: 0, skipped: timedOut ? 'timeout' : ctl.signal.aborted ? 'aborted' : 'error' }
            }
            const applied = r?.applied || 0
            let skipped = !!r?.skipped
            let reason = r?.skipped ? String(r.skipped) : null
            if (reason === 'aborted') reason = timedOut ? 'timeout' : 'aborted'
            if (!skipped && ctl.signal.aborted) {
              skipped = true
              reason = timedOut ? 'timeout' : 'aborted'
            }
            setTidySide(applied, targets.length, skipped, reason, r?.failedBatches || 0, r?.error || '')
          }
        } catch (err) {
          warn(ctx, 'tidy failed', err)
          setTidySide(tidyApplied, targets.length, true, timedOut ? 'timeout' : ctl.signal.aborted ? 'aborted' : 'error')
        }
      }
      // 关键：tidy 期间的超时/取消只记录在 side.tidy，绝不把已完成的核心阶段改成失败。
    }
    if (tidySide) {
      // 计数进结构化字段，不拼 detail（ARCHITECTURE 12.3）。
      report.side = {
        ...(report.side || {}),
        keywords: tidyApplied,
        archived: this.state.archived || 0,
        tidy: tidySide,
      }
    } else if (this.state.archived) {
      report.side = { ...(report.side || {}), keywords: 0, archived: this.state.archived }
    }
    // 收尾（tidy/存档）可能又花掉几分钟；report.endedAt 必须在这之后再取，
    // 否则状态页显示 433s、存储里却是 550s（2026-12-14 实测）。
    // tidy 也使用本轮 meter，所以报告与落库的用量必须在它结束后再取最终值。
    report.usage = meterUsage(meter)
    report.endedAt = Date.now()
    // 记下本次读过的历史会话 revision，下次日志没变就不重读（ARCHITECTURE §3）。
    // 只给本轮材料里**真正完整纳入/确认未变化**的会话写水位：因 totalMax 溢出被截掉的
    // 会话不在 consumed 里，下次仍会重读，不会被误跳过。
    if (status === 'completed' || status === 'partial') {
      try {
        const consumed = new Set(Array.isArray(materialProgress?.consumed) ? materialProgress.consumed : [])
        for (const sid of task.sessionIds || []) {
          if (!consumed.has(sid)) continue
          const rev = task.revisions?.[sid]
          if (rev && typeof store.setProgress === 'function') await store.setProgress(sid, { lastRevision: String(rev) })
        }
      } catch (err) {
        warn(ctx, 'record revision failed', err)
      }
    }
    try {
      await store.finishRun(runId, {
        status,
        detail: report.detail,
        findings: report.findings,
        changes: report.changes,
        scan: scanDiag,
        usage: report.usage,
        side: report.side || null,
        endedAt: report.endedAt,
      })
    } catch (err) {
      warn(ctx, 'finishRun failed', err)
    }
    // 语义按用户裁定（2026-12-14）：`lastFullScanAt` = 上次**全量整理**，手动 all 也推进。
    // 自动 timer 在 tickTimer 里按圈写（避免分页中途误标完成），手动 all 是整圈一次跑完。
    // 手动全量只在本轮真正常规跑完、采集无错且确实带了会话时记整圈完成；
    // 采集失败/空 sessionIds 不能把 lastFullScanAt 推成"刚扫完全库"。
    if (
      task.scope === 'manual:all' &&
      status === 'completed' &&
      !task.collectError &&
      Array.isArray(task.sessionIds) &&
      task.sessionIds.length > 0
    ) {
      try {
        await store.setS2State({ lastFullScanAt: Date.now(), lastScanCursor: null })
      } catch (err) {
        warn(ctx, 'advance lastFullScanAt failed', err)
      }
    }
    // 每次运行收尾顺手清一次增长型表（ARCHITECTURE 8.1.1 第 16 条）。
    // 放在 finishRun 之后：清理失败不影响这次运行的结论。
    try {
      if (typeof store.prune === 'function') {
        const purged = await store.prune()
        if (purged.candidates || purged.runs || purged.findings) {
          ctx?.logger?.info?.(
            `[tluo-memory] pruned candidates=${purged.candidates} runs=${purged.runs} findings=${purged.findings}`,
          )
        }
      }
    } catch (err) {
      warn(ctx, 'prune failed', err)
    }
    // ⑦ 加强（强化闭环）：每次 run 收尾按终身累计反馈折算 salience（正/负向双向）、
    // 自动举旗（只挂 questioned）、自动晋升 unlisted→passive。纯程序、幂等、不调 LLM。
    // 放在 foldFeedback 之前或之后都等价（折叠只搬行，不改变累计数）；先做强化再折叠。
    try {
      const reinforced = await runReinforce({ store, config: this.config || config })
      const line = reinforceSummaryLine(reinforced)
      if (line) ctx?.logger?.info?.(`[tluo-memory] ${line}`)
    } catch (err) {
      warn(ctx, 'reinforce failed', err)
    }
    // ⑥ 使用与反馈：过保留期的反馈事件先折叠成每条记忆终身汇总（feedbackstats）再删除。
    try {
      if (typeof store.foldFeedback === 'function') {
        const days = Number(this.config?.s2FeedbackRetentionDays)
        const retentionMs = (Number.isFinite(days) && days > 0 ? days : 30) * 864e5
        const folded = await store.foldFeedback({ retentionMs })
        if (folded?.folded) {
          ctx?.logger?.info?.(
            `[tluo-memory] folded feedback events=${folded.folded} memories=${folded.memories}`,
          )
        }
      }
    } catch (err) {
      warn(ctx, 'fold feedback failed', err)
    }
    // ⑧ 遗忘：每次 run 收尾自动清理到期退场记忆（只动 derived 且未存档者）。
    // 放在强化与反馈折叠之后：清理会连带删掉目标的反馈/台账行；失败只告警不影响本次运行。
    try {
      const forgotten = await runAutoForget({ store, config: this.config || config })
      const line = forgetSummaryLine(forgotten)
      if (line) ctx?.logger?.info?.(`[tluo-memory] ${line}`)
    } catch (err) {
      warn(ctx, 'auto forget failed', err)
    }
      return report
      } finally {
        // 整个任务（含 tidy 与收尾）超时后才清计时器；同时摘掉外部取消监听。
        clearTimeout(timer)
        this.currentBatch = null
        try {
        if (task.signal && typeof onOuterAbort === 'function') task.signal.removeEventListener('abort', onOuterAbort)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 调度器：三个槽 + 三个触发入口。
 *
 * 触发端只负责"这件事该谁做、范围是什么"，材料与并发都在这里收口。
 */
export function makeScheduler({ ctx, store, config, defineTool }) {
  initUsage(ctx, { store, config })
  const slots = new Map()
  for (const role of ROLES) slots.set(role.id, new RoleSlot({ ctx, store, config, defineTool, role }))

  const lastIdleAt = new Map()

  function slotOf(roleId) {
    const s = slots.get(roleId)
    if (!s) throw new Error('unknown memory role: ' + String(roleId))
    return s
  }

  /** 自动触发专用的失败退避/熔断；手动入口不读取它。 */
  async function autoGate(kind, now = Date.now()) {
    let backoff = {}
    try {
      backoff = store.getS2State()?.autoBackoff || {}
    } catch {
      backoff = {}
    }
    const b = backoff[kind]
    if (b && Number(b.nextRetryAt) > now) {
      const mins = Math.ceil((Number(b.nextRetryAt) - now) / 60000)
      const circuit = Number(b.circuitOpenUntil) > now
      return {
        status: 'skipped',
        detail: `${kind} auto ${circuit ? 'circuit open' : 'backoff'}: retry in ${mins}m (${b.lastError || 'recent failure'})`,
        nextRetryAt: b.nextRetryAt,
        circuitOpenUntil: b.circuitOpenUntil || 0,
      }
    }
    return null
  }

  async function dailyGate() {
    const b = await readBudget(ctx, { store, config })
    if (b.guard?.paused) {
      return {
        status: 'skipped',
        detail: `usage guard paused: ${b.guard.reason || 'owner confirmation required'}`,
        guard: true,
      }
    }
    return null
  }

  async function noteAutoResult(kind, r, now = Date.now()) {
    if (!r || r.status === 'skipped' || r.status === 'disabled' || r.status === 'queued') return r
    if (typeof store.setS2State !== 'function' || typeof store.getS2State !== 'function') return r
    const state = store.getS2State()?.autoBackoff || {}
    const prev = state[kind] || { failures: 0, nextRetryAt: 0, circuitOpenUntil: 0, lastError: null, lastFailedAt: 0 }
    if (r.status === 'completed') {
      if (!prev.failures && !prev.nextRetryAt && !prev.circuitOpenUntil) return r
      const next = { ...state, [kind]: { failures: 0, nextRetryAt: 0, circuitOpenUntil: 0, lastError: null, lastFailedAt: 0 } }
      await store.setS2State({ autoBackoff: next })
      return r
    }
    // 测试替身可能只返回 {status:'failed'} 而没有真实运行详情；真实 RoleSlot.run
    // 始终带 detail 或 usage。不要把这种桩结果写成生产退避状态。
    if (!r.detail && !r.usage) return r
    const limits = reliabilityPolicy()
    const failures = (Number(prev.failures) || 0) + 1
    const exp = Math.min(24 * 3600 * 1000, limits.backoffBaseMs * Math.pow(2, Math.min(10, failures - 1)))
    const circuitOpenUntil = failures >= limits.circuitThreshold ? now + limits.circuitOpenMs : 0
    const nextRetryAt = Math.max(now + exp, circuitOpenUntil)
    const lastError = String(r.reason || r.detail || r.status || 'failed').slice(0, 300)
    await store.setS2State({
      autoBackoff: {
        ...state,
        [kind]: { failures, nextRetryAt, circuitOpenUntil, lastError, lastFailedAt: now },
      },
    })
    return { ...r, backoff: { failures, nextRetryAt, circuitOpenUntil } }
  }

  async function submit(roleId, task) {
    if (!config.s2Enabled) return { status: 'skipped', detail: 's2 disabled' }
    const dg = await dailyGate()
    if (dg) return dg
    return slotOf(roleId).submit({ ...task, role: roleId })
  }

  /** idle：某个会话刚安静下来。材料固定为候选料 + 记忆库。 */
  async function tickIdle(sessionId, cwd) {
    if (!config.s2Enabled) return null
    const gate = await autoGate('idle')
    if (gate) return gate
    const last = lastIdleAt.get(sessionId) || 0
    const cooldown = Math.max(0, Number(config.s2IdleCooldownMs) || 0)
    if (cooldown > 0 && Date.now() - last < cooldown) {
      return { status: 'skipped', detail: 'idle cooldown' }
    }
    lastIdleAt.set(sessionId, Date.now())
    await store.setS2State({ lastIdleScanAt: Date.now() })
    const r = await submit('idle', { scope: 'idle:' + sessionId, cwd: cwd || '', sessionIds: [sessionId] })
    return noteAutoResult('idle', r)
  }

  /** backlog：某工作区积压超过阈值。范围 = 该工作区全部会话 + 卡住的候选。 */
  async function tickBacklog() {
    if (!config.s2Enabled) return null
    const gate = await autoGate('backlog')
    if (gate) return gate
    const st = store.getS2State()
    if (Date.now() - st.lastBacklogScanAt < config.s2BacklogCooldownMs) return null

    const hot = backlogWorkspaces({ store, threshold: config.s2BacklogThreshold })
    if (!hot.length) {
      await store.setS2State({ lastBacklogScanAt: Date.now(), lastCollectError: null })
      return null
    }
    const target = hot[0]
    const picked = await pickSessions({ ctx, config, cwd: target.cwd, limit: 0 })
    if (picked.error) {
      await store.setS2State({ lastCollectError: picked.error })
      warn(ctx, 'backlog scan', picked.error)
      return null
    }
    const r = await submit('backlog', {
      scope: 'backlog:' + target.cwd,
      cwd: target.cwd,
      sessionIds: picked.list.map((s) => s.sessionId),
      revisions: revisionMap(picked.list),
      pending: store.pendingCandidates(target.cwd),
    })
    // 与 timer 同理：只有完整 completed 才推进整轮时间并清错；
    // 失败写回原因，skipped/partial 保留既有时间与错误（不能把未跑完的一批跳过）。
    if (r && r.status === 'completed') {
      await store.setS2State({ lastBacklogScanAt: Date.now(), lastCollectError: null })
    } else if (r && r.status === 'failed') {
      await store.setS2State({ lastCollectError: String(r.detail || 'backlog run failed').slice(0, 300) })
    }
    return noteAutoResult('backlog', r)
  }

  /**
   * timer：全工作区 / 全会话 / 全记忆库。
   *
   * 经济模式读的是候选料（很小），一次可以把全部会话都带上；默认与增强要读
   * 会话正文，按 `s2MaxSessionsPerRun` 分页，游标推到 null 时记一次整圈完成。
   */
  async function tickTimer() {
    if (!config.s2Enabled) return null
    const gate = await autoGate('timer')
    if (gate) return gate
    const st = store.getS2State()
    const now = Date.now()
    if (now - st.lastFullScanAt < config.s2FullScanIntervalMs) return null

    const eco = config.mode === 'eco'
    const picked = await pickSessions({
      ctx,
      config,
      cursor: st.lastScanCursor,
      limit: eco ? 0 : Number(config.s2MaxSessionsPerRun) || 8,
    })
    if (picked.error) {
      await store.setS2State({ lastCollectError: picked.error })
      warn(ctx, 'timer scan', picked.error)
      return null
    }
    if (!picked.list.length) {
      await store.setS2State({ lastFullScanAt: now, lastScanCursor: null, lastCollectError: null })
      return null
    }

    const r = await submit('timer', {
      scope: 'timer',
      cwd: '',
      sessionIds: picked.list.map((s) => s.sessionId),
      revisions: revisionMap(picked.list),
      batch: picked.batch,
    })
    // 同一角色槽已有本批任务在跑时 submit 会 skipped；失败/部分完成同样不能把这一批记成已扫，
    // 否则游标越过了没处理完的会话，下次也就是 7 天后了。只有完整 completed 才推进。
    if (!r || r.status !== 'completed') return noteAutoResult('timer', r)
    await store.setS2State({
      lastScanCursor: picked.nextCursor,
      ...(picked.done ? { lastFullScanAt: now } : {}),
      lastCollectError: null,
    })
    return noteAutoResult('timer', r)
  }

  async function disposeAll() {
    for (const s of slots.values()) await s.dispose()
  }

  /**
   * 中央触发接口（ARCHITECTURE 12.2）：主对话工具与设置面板共用同一入口。
   *
   * 与自动触发的区别：不看冷却、owner 显式下发、排到该角色队列最前（不抢占正在跑的一轮）。
   * `scope` 用对外名字：`session` / `workspace` / `all`，分别交给 idle / backlog / timer。
   */
  /**
   * 维护接口的触发入口（ARCHITECTURE 12.2）：**立即返回**，不等整轮跑完。
   *
   * 2026-12-14 实测：`memory_s2_run` 工具调一次 `all` 阻塞了 9 分钟（550s 的 run），
   * 因为 `manual()` 一路 await 到底。工具描述写的是"立即返回、用 status 看进度"，
   * 行为却相反。这里先判重，再只等异步"挑会话"这一步：提交后立刻返回 queued，不等整轮；
   * 采集失败/不可用时绝不把空清单按正常任务入队，返回 accepted=false。
   */
  async function trigger({ scope = 'session', sessionId = '', cwd = '', priority = 'owner' } = {}) {
    if (!config.s2Enabled) return { accepted: false, status: 'disabled', detail: 's2 disabled' }
    const dg = await dailyGate()
    if (dg) return { accepted: false, status: 'blocked', detail: dg.detail }
    const kind = ['session', 'workspace', 'all'].includes(scope) ? scope : 'session'
    if (kind === 'session' && !sessionId) {
      return { accepted: false, status: 'invalid', detail: 'sessionId is required for scope=session' }
    }
    const roleId = kind === 'session' ? 'idle' : kind === 'all' ? 'timer' : 'backlog'
    const key = kind === 'session' ? 'manual:session:' + sessionId : kind === 'all' ? 'manual:all' : 'manual:ws:' + cwd
    if (slotOf(roleId).hasPending(key)) {
      return { accepted: false, status: 'skipped', detail: 'already queued: ' + key }
    }
    const plan = await prepareManual({ kind, sessionId, cwd, priority })
    if (plan.error) {
      return { accepted: false, status: plan.error.status || 'skipped', detail: plan.error.detail || plan.error.error }
    }
    // 采集期间可能已有同键任务入队；提交前再查一次，避免重复排队。
    if (slotOf(plan.roleId).hasPending(plan.key)) {
      return { accepted: false, status: 'skipped', detail: 'already queued: ' + plan.key }
    }
    // 不 await 整轮：提交成功即返回 queued，跑完由 status/run 记录体现。
    slotOf(plan.roleId).submit(plan.task).catch((err) => warn(ctx, 'manual trigger', err))
    return { accepted: true, status: 'queued', detail: '' }
  }

  /**
   * 挑出一次手动任务真正要提交的载荷。采集失败返回 `{error}`（不伪造空清单），
   * 成功返回 `{roleId, key, task}`；手动入口与 trigger 共用，避免两处语义漂移。
   */
  async function prepareManual({ kind = 'workspace', sessionId = '', cwd = '', priority = 'owner' } = {}) {
    if (kind === 'session' && sessionId) {
      const scope = 'manual:session:' + sessionId
      return {
        roleId: 'idle',
        key: scope,
        task: { scope, cwd, sessionIds: [sessionId], priority },
      }
    }
    if (kind === 'all') {
      const picked = await pickSessions({ ctx, config, limit: 0 })
      if (picked.error) {
        warn(ctx, 'manual all scan', picked.error)
        const error = { status: 'skipped', detail: 'session collection failed: ' + picked.error, error: picked.error }
        return { roleId: 'timer', key: 'manual:all', error }
      }
      return {
        roleId: 'timer',
        key: 'manual:all',
        task: {
          scope: 'manual:all',
          cwd: '',
          sessionIds: picked.list.map((s) => s.sessionId),
          revisions: revisionMap(picked.list),
          collectError: null,
          priority,
        },
      }
    }
    const picked = await pickSessions({ ctx, config, cwd, limit: 0 })
    if (picked.error) {
      warn(ctx, 'manual workspace scan', picked.error)
      const error = { status: 'skipped', detail: 'session collection failed: ' + picked.error, error: picked.error }
      return { roleId: 'backlog', key: 'manual:ws:' + cwd, error }
    }
    const scope = 'manual:ws:' + cwd
    return {
      roleId: 'backlog',
      key: scope,
      task: {
        scope,
        cwd,
        sessionIds: picked.list.map((s) => s.sessionId),
        revisions: revisionMap(picked.list),
        pending: store.pendingCandidates(cwd),
        priority,
      },
    }
  }

  /**
   * 手动入口：把"整理一次"翻译成对应角色的任务。
   * 与自动触发的区别只有一点——不看冷却，owner 点了就排，且优先级最高。
   */
  async function manual({ kind = 'workspace', sessionId = '', cwd = '', priority = 'owner' } = {}) {
    const plan = await prepareManual({ kind, sessionId, cwd, priority })
    if (plan.error) return plan.error
    return submit(plan.roleId, plan.task)
  }

  function isBusy() {
    for (const s of slots.values()) if (s.busy || s.depth > 0) return true
    return false
  }

  function latestRun() {
    let last = null
    for (const s of slots.values()) {
      if (s.lastRun && (!last || s.lastRun.endedAt > last.endedAt)) last = s.lastRun
    }
    return last
  }

  function snapshot() {
    const out = {}
    for (const [id, s] of slots) {
      out[id] = {
        busy: s.busy,
        queued: s.depth,
        runs: s.runs,
        taskCount: s.taskCount,
        sessionId: s.sessionId,
        batch: s.busy ? s.currentBatch : null,
        lastRun: s.lastRun,
        lastError: s.lastError,
      }
    }
    return out
  }

  return {
    submit,
    manual,
    trigger,
    tickIdle,
    tickBacklog,
    tickTimer,
    disposeAll,
    snapshot,
    usageSnapshot() {
      try {
        return usageSummary(store.getS2State(), config)
      } catch {
        return null
      }
    },
    autoBackoff() {
      try {
        return store.getS2State()?.autoBackoff || {}
      } catch {
        return {}
      }
    },
    slots,
    get busy() {
      return isBusy()
    },
    get lastRun() {
      return latestRun()
    },
  }
}

/**
 * 兼容入口：跑**一次**就收工，不常驻。
 *
 * 用途只有两个：手动/测试时确认整条链路还活着，以及给老测试保留一个
 * "跑一次看结果"的入口。平时三个角色走 `makeScheduler` 的常驻路径。
 */
export async function runOnce({
  ctx,
  store,
  config,
  defineTool,
  trigger = 'idle',
  scope = '',
  cwd = '',
  sessionIds = [],
  pending,
  signal,
}) {
  const roleId = ROLES.some((r) => r.id === trigger) ? trigger : 'idle'
  const scheduler = makeScheduler({ ctx, store, config, defineTool: defineTool || ((spec) => spec) })
  try {
    // 显式调用不受 `s2Enabled` 闸门约束（闸门只挡自动触发）。
    return await scheduler.slots.get(roleId).submit({ scope, cwd, sessionIds, pending, signal })
  } finally {
    await scheduler.disposeAll().catch(() => {})
  }
}

/** 旧名字的别名，避免外部脚本一次性全坏。 */
export const makeRunner = makeScheduler
