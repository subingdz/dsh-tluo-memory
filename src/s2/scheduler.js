import { makeSingleton } from './queue.js'
import { ROLES } from './roles.js'
import { createState, resetState, buildTaskPrompt } from './task.js'
import {
  accumulateLedgerUsage,
  emptyLedger,
  ledgerOf,
  meterToLedgerUsage,
  mutateLedger,
  normalizeLedger,
} from './ledger.js'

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

/** 读取 run 原始记录（只读；兼容不同 store 形态）。 */
function readRunRow(store, id) {
  try {
    if (typeof store.getRun === 'function') return store.getRun(id) || null
    if (store.runs && typeof store.runs.get === 'function') return store.runs.get(id) || null
  } catch {
    /* ignore */
  }
  return null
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

/** 写意图/WAL 模块可能晚于本文件落盘：按需导入，缺失时退回保守处理。 */
let intentsPromise = null
function loadIntentsModule() {
  if (!intentsPromise) {
    intentsPromise = import('./intents.js').catch(() => null)
  }
  return intentsPromise
}

/** 只保留 JSON 安全、非密钥的纯数据字段（task 快照用）。 */
const SNAPSHOT_SKIP_KEYS = new Set(['signal', 'apiKey', 'token', 'secret', 'authorization'])
function plainJson(value, depth = 0) {
  if (value == null) return value
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (depth > 6) return undefined
  if (Array.isArray(value)) {
    return value.map((v) => {
      const p = plainJson(v, depth + 1)
      return p === undefined ? null : p
    })
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (SNAPSHOT_SKIP_KEYS.has(k)) continue
      const p = plainJson(v, depth + 1)
      if (p !== undefined) out[k] = p
    }
    return out
  }
  return undefined
}

/** 新 run 持久化的任务快照（scope/cwd/sessionIds/revisions/batch/原始 pending 顺序）。 */
function makeTaskSnapshot(roleId, task, pending, batch) {
  const src = task && typeof task === 'object' ? task : {}
  return plainJson({
    role: String(roleId || ''),
    scope: String(src.scope ?? ''),
    cwd: String(src.cwd ?? ''),
    sessionIds: Array.isArray(src.sessionIds) ? src.sessionIds.map((s) => String(s)) : [],
    revisions:
      src.revisions && typeof src.revisions === 'object' && !Array.isArray(src.revisions)
        ? Object.fromEntries(Object.entries(src.revisions).map(([k, v]) => [String(k), String(v)]))
        : {},
    batch: batch || null,
    pending: Array.isArray(pending) ? pending : [],
    collectError: typeof src.collectError === 'string' ? src.collectError : null,
  })
}

/** completion 参数（写入 run.resume.completion，完成后由 store.applyRunCompletion 幂等应用）。 */
function normalizeCompletion(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const kind = ['timer', 'backlog', 'manual-all'].includes(raw.kind) ? raw.kind : null
  if (!kind) return null
  const num = (v, d = null) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  const str = (v) => (v == null ? null : String(v))
  return {
    kind,
    scanCursorBefore: str(raw.scanCursorBefore),
    scanCursorAfter: str(raw.scanCursorAfter),
    scanDone: raw.scanDone === true,
    doneAt: num(raw.doneAt, null),
    fullScanDone: raw.fullScanDone === true,
    backlogDone: raw.backlogDone === true,
    applyAfter: num(raw.applyAfter, now),
  }
}

const USAGE_FIELDS = ['calls', 'tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
/** a - b（按字段与 byKind 逐项，负数按 0 处理）。无差值时返回 null。 */
function usageSubtract(a, b) {
  const out = {}
  let any = false
  for (const f of USAGE_FIELDS) {
    const d = Math.max(0, (Number(a?.[f]) || 0) - (Number(b?.[f]) || 0))
    out[f] = d
    if (d > 0) any = true
  }
  const ak = a?.byKind && typeof a.byKind === 'object' ? a.byKind : {}
  const bk = b?.byKind && typeof b.byKind === 'object' ? b.byKind : {}
  const kinds = new Set([...Object.keys(ak), ...Object.keys(bk)])
  if (kinds.size > 0) {
    const byKind = {}
    for (const k of kinds) {
      const av = ak[k] || {}
      const bv = bk[k] || {}
      const entry = {}
      for (const f of USAGE_FIELDS) {
        const d = Math.max(0, (Number(av[f]) || 0) - (Number(bv[f]) || 0))
        if (d > 0) {
          entry[f] = d
          any = true
        }
      }
      if (Object.keys(entry).length > 0) byKind[k] = entry
    }
    if (Object.keys(byKind).length > 0) out.byKind = byKind
  }
  return any ? out : null
}

function usageEqual(a, b) {
  const norm = (u) => {
    const o = {}
    for (const f of USAGE_FIELDS) o[f] = Number(u?.[f]) || 0
    const k = u?.byKind && typeof u.byKind === 'object' ? Object.keys(u.byKind).sort() : []
    o.byKind = k.map((name) => {
      const e = u.byKind[name] || {}
      return [name, USAGE_FIELDS.map((f) => Number(e[f]) || 0)]
    })
    return JSON.stringify(o)
  }
  return norm(a) === norm(b)
}

/** 续跑 prompt 的恢复说明（只含台账事实，不含旧对话/密钥）。 */
function resumeSummaryText(state, attempt) {
  const l = ledgerOf(state) || {}
  const count = (m) => (m && typeof m === 'object' ? Object.keys(m).length : 0)
  const lines = [
    `这是同一个 run 的第 ${Math.max(2, Number(attempt) || 0)} 次尝试（断点续跑），不是新任务；请接着上次的进度继续。`,
    `程序台账已恢复：已完成写操作回执 ${count(l.receipts)} 项，已读原文段 ${count(l.sourceReads)} 段，待处理候选 ${
      Array.isArray(state.pending) ? state.pending.length : 0
    } 条，未决写意图 ${count(l.intents)} 项。`,
    '已成功执行过的写操作不要重做，台账里不确定的写操作不要重放，已经读过的原文不要重复读取。',
    '之前尝试的对话不在本会话里，请以程序台账和本次材料为准；完成剩余工作后必须调用 memory_report 收尾。',
  ]
  return lines.join('\n')
}

/** 尽力从台账取待核对 intent 摘要（recheckRun 的 review 字段）。 */
function intentEntries(ledger, intentsModule) {
  const m = ledger?.intents && typeof ledger.intents === 'object' ? ledger.intents : {}
  if (intentsModule && typeof intentsModule.intentSummary === 'function') {
    try {
      const list = intentsModule.intentSummary(ledger)
      if (Array.isArray(list)) {
        return list.map((e) => ({
          tool: String(e?.tool || 'write'),
          at: Number(e?.at) || 0,
          ...(e?.state ? { state: String(e.state) } : {}),
        }))
      }
    } catch {
      /* fall through */
    }
  }
  return Object.values(m).map((it) => ({
    tool: String(it?.tool || 'write'),
    at: Number(it?.at) || 0,
  }))
}

/**
 * 未完成（interrupted）尝试「已纳入材料」的 run 级恢复事实。
 *
 * 只按 runId 隔离地保存在上一次 fenced 中断提交成功之后：不写全局 progress.lastRevision
 * （中断的运行永远不算把会话永久读完，owner 放弃后新 run 仍会正常覆盖这些会话），
 * 只用于同一 run 的续跑 attempt 跳过上一次已完整纳入且 revision 未变的会话材料。
 * 进程重启后此内存事实丢失属保守回退：材料会重新纳入（宁可重发，不漏处理），
 * 恢复说明会提示以台账为准、不要重复已完成的读写。
 */
const runMaterialFacts = new Map()

/**
 * 只读检查：run 仍 running 且 lease 归指定 attempt（没有 run 记录/旧假 store 时视为通过）。
 * 仅用于在收尾/外部写入前自检 lease，不能替代 store 的原子 fenced 校验。
 */
function leaseHeldBy(store, runId, attempt) {
  const row = runId ? readRunRow(store, runId) : null
  if (!row) return true
  if (row.status !== 'running') return false
  const lease = row.resume?.lease
  if (!lease) return false
  if (Number(lease.attempt) !== Number(attempt)) return false
  const atts = row.resume?.attempts
  if (atts != null && Number(atts) !== Number(attempt)) return false
  return true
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
    // 续跑任务的去重键是 runId（同一 run 只能排一次），新任务仍是 role:scope。
    const key = task.pendingKey ? String(task.pendingKey) : this.role.id + ':' + (task.scope || '')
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
    const resumed = task?.resume === true
    const startedAt = resumed ? (Number(task.startedAt) || Date.now()) : Date.now()
    const runId = resumed
      ? String(task.runId || '')
      : 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    const attempt = resumed ? Math.max(1, Math.floor(Number(task.attempt) || 1)) : 1
    const timeoutMs = Math.max(60000, Number(config.s2RunTimeoutMs) || 600000)
    const stallMs = Math.max(60000, Number(config.s2TaskStallMs) || 1200000)
    const origin = task?.origin === 'auto' ? 'auto' : 'owner'
    // 旧存储/旧假 store 没有 fenced 台账写入：退回旧的非 fenced 写（attempt=0），原测试仍可跑。
    const fenceAvailable = typeof store.updateRunLedgerForAttempt === 'function'
    const completion = normalizeCompletion(task?.resumeCompletion, startedAt)

    this.running = true
    this.currentBatch = validRunBatch(task.batch)
    this.state.cwd = task.cwd || ''
    this.state.archived = 0
    const effectivePending = resumed
      ? (Array.isArray(task.pending) ? task.pending : [])
      : pendingForTask(store, role.id, task)
    const taskSnapshot = resumed
      ? (task.runTask && typeof task.runTask === 'object'
        ? plainJson(task.runTask)
        : makeTaskSnapshot(role.id, task, effectivePending, this.currentBatch))
      : makeTaskSnapshot(role.id, task, effectivePending, this.currentBatch)
    const initialLedger = resumed
      ? normalizeLedger(task.ledger, { runId, taskSessionId: task.taskSessionId || '', role: role.id })
      : emptyLedger({ runId, taskSessionId: this.sessionId || '', role: role.id })
    resetState(this.state, {
      role: role.id,
      taskSessionId: resumed ? '' : (this.sessionId || ''),
      cwd: task.cwd || '',
      sessionIds: task.sessionIds,
      pending: effectivePending,
      findings: [],
      runId,
      ledger: initialLedger,
      attempt: fenceAvailable ? attempt : 0,
    })

    const scanDiag = { scanned: 0, batches: 0, failed: 0, splits: 0, error: null, route: null }
    let status = 'completed'
    let detail = null
    let materialProgress = null
    let stopReason = null
    let blockedBy = null
    let modelStarted = false
    let nudges = 0
    let workerDetail = null
    let failure = null
    let guardHit = false
    let guardAfterReport = false
    let agentRef = null
    let staleLease = false

    if (!resumed) {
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
          ledger: initialLedger,
          startedAt,
          endedAt: null,
          origin,
          task: taskSnapshot,
          resume: {
            version: 1,
            attempts: 1,
            stopReason: null,
            interruptedAt: null,
            blockedBy: null,
            lease: { attempt: 1, owner: 'run', since: startedAt },
            completion,
          },
        })
      } catch (err) {
        warn(ctx, 'startRun failed', err)
        this.state.attempt = 0
      }
    }

    let timedOut = false
    const ctl = new AbortController()
    const timer = setTimeout(() => {
      timedOut = true
      ctl.abort(new Error(`s2 ${role.id} task timeout after ${timeoutMs / 1000}s`))
    }, timeoutMs)
    const onOuterAbort = () => {
      ctl.abort(task.signal?.reason || new Error('s2 task cancelled'))
    }
    if (task.signal) task.signal.addEventListener('abort', onOuterAbort, { once: true })
    const meter = beginTask(ctx, { role: role.id, controller: ctl })
    let startSeq = 0
    const usageState = { seen: new Set() }
    const sample = () =>
      agentRef?.session ? sampleAgentUsage(ctx, meter, agentRef.session, startSeq, usageState) : Promise.resolve()
    const assertActive = () => {
      if (ctl.signal.aborted) {
        const reason = ctl.signal.reason
        throw reason instanceof Error ? reason : new Error('s2 task cancelled')
      }
    }

    try {
      try {
        const pre = await readBudget(ctx, { store, config })
        if (pre.guard?.paused) {
          guardHit = true
          throw new Error(`usage guard paused: ${pre.guard.reason || 'owner confirmation required'}`)
        }
        // 续跑尝试先核对上一轮留下的写意图（WAL）：补回执、清可重放、标不确定。
        // 不确定（或核对/落盘失败）时绝不调用模型，标 interrupted + needs-review。
        if (resumed) {
          const intentsModule = await loadIntentsModule()
          const reconcileFn = intentsModule && typeof intentsModule.reconcileRunIntents === 'function' ? intentsModule.reconcileRunIntents : null
          if (reconcileFn) {
            let rr
            try {
              rr = await reconcileFn(store, this.state)
            } catch (err) {
              const e = new Error('intents reconcile failed: ' + String(err?.message || err))
              e.code = 'INTENTS_RECONCILE_FAILED'
              throw e
            }
            if (rr && rr.blocked) {
              const e = new Error('pending write intents need review: ' + String(rr.summary || `${rr.remaining || 0} intent(s)`))
              e.code = 'INTENTS_BLOCKED'
              throw e
            }
          } else {
            const left = ledgerOf(this.state)?.intents
            if (left && typeof left === 'object' && Object.keys(left).length > 0) {
              const e = new Error('pending write intents need review (intent reconciler unavailable)')
              e.code = 'INTENTS_BLOCKED'
              throw e
            }
          }
        }

        const handle = await this.ensure()
        const agent = handle?.agent || null
        agentRef = agent
        // 续跑/新跑都换用新的 taskSessionId；续跑时把新 sessionId 写回同一 run 的台账（fenced）。
        if (this.sessionId) {
          const curLedger = ledgerOf(this.state)
          if (curLedger.taskSessionId !== this.sessionId) {
            try {
              if (this.state.attempt > 0 && typeof store.updateRunLedgerForAttempt === 'function') {
                await mutateLedger(
                  store,
                  this.state,
                  (ledger) => {
                    ledger.taskSessionId = this.sessionId
                  },
                  { fencedAttempt: this.state.attempt, strict: true },
                )
              } else {
                const base = { ...curLedger, taskSessionId: this.sessionId }
                if (typeof store.updateRunLedger === 'function') {
                  await store.updateRunLedger(runId, (raw) =>
                    normalizeLedger(
                      { ...(raw || base), taskSessionId: this.sessionId },
                      { runId, taskSessionId: this.sessionId, role: role.id },
                    ),
                  )
                }
                if (this.state.ledger) this.state.ledger.taskSessionId = this.sessionId
              }
            } catch (err) {
              if (resumed) throw err
              warn(ctx, 'sync run taskSessionId failed', err)
            }
          }
        }
        // 进入工作前先自检：lease 已被夺走（对账/外部停止）就不再继续任何外部写入。
        if (Number(this.state.attempt) > 0 && !leaseHeldBy(store, runId, attempt)) {
          const e = new Error('lease lost; not advancing external state')
          e.code = 'STALE_ATTEMPT'
          throw e
        }
        // run 级恢复事实（仅内存、按 runId 隔离）：上次中断 attempt 已完整纳入材料的会话。
        // 只在本 run 且 revision 未变时用来跳过重发；不写全局 progress.lastRevision。
        const deliveredFacts = resumed ? runMaterialFacts.get(runId) : null
        const deliveredRevs =
          deliveredFacts && deliveredFacts.revisions && typeof deliveredFacts.revisions === 'object'
            ? deliveredFacts.revisions
            : null
        const deliveredSkip = deliveredRevs
          ? Object.keys(deliveredRevs).filter(
              (sid) => String(task.revisions?.[sid] ?? '') !== '' && String(deliveredRevs[sid]) === String(task.revisions[sid]),
            )
          : []
        const materialRecoveryNote = resumed
          ? deliveredSkip.length > 0
            ? `上次尝试已纳入材料且未变化的会话本次不重发：${deliveredSkip.join(', ')}。`
            : '上次尝试纳入的材料无法跨进程确认；若材料区再次出现已读会话原文，只作背景，不要重复读取或重复已完成的操作。'
          : ''
        const recoverySummary = resumed
          ? [this.state.recoverySummary, resumeSummaryText(this.state, attempt), materialRecoveryNote].filter(Boolean).join('\n')
          : (this.state.recoverySummary || '')
        // resetState 会按原任务的 pending 顺序重建 C 编号别名（续跑绝不覆盖/清空进度）。
        resetState(this.state, {
          role: role.id,
          taskSessionId: this.sessionId,
          cwd: task.cwd,
          sessionIds: task.sessionIds,
          pending: effectivePending,
          findings: store.openFindings().slice(0, 40),
          runId,
          ledger: ledgerOf(this.state),
          attempt: fenceAvailable ? attempt : 0,
          recoverySummary,
        })

        try {
          if (typeof store.autoDismissMootFindings === 'function') {
            const moot = await store.autoDismissMootFindings()
            if (moot > 0) this.state.findings = store.openFindings().slice(0, 40)
          }
        } catch (err) {
          warn(ctx, 'auto dismiss findings failed', err)
        }
        assertActive()

        // 旧一轮的收尾材料/审查：续跑尝试绝不重做（不重扫审查、不重存档、不重建任务快照）。
        if (!resumed && role.id === 'timer' && typeof store.allMemories === 'function') {
          const auditEnabled = config.auditEnabled !== false
          let prevAuditCursor = null
          try {
            const st = typeof store.getS2State === 'function' ? await store.getS2State() : null
            prevAuditCursor = st?.auditCursor ?? null
          } catch (err) {
            warn(ctx, 'read audit cursor failed', err)
          }
          try {
            if (auditEnabled) {
              const scanResult = await runScan({
                ctx,
                store,
                config,
                runId,
                memories: store.allMemories(),
                signal: ctl.signal,
                stats: scanDiag,
                cursor: prevAuditCursor,
                meter,
              })
              const done = !scanResult?.nextCursor && !scanResult?.hasMore
              const next = done ? null : (scanResult?.nextCursor ?? prevAuditCursor)
              if (typeof store.setS2State === 'function') await store.setS2State({ auditCursor: next })
            }
          } catch (err) {
            scanDiag.error = String(err?.message || err).slice(300)
            warn(ctx, 'audit scan failed', err)
          }
          assertActive()
          try {
            const arc = await archiveClosedWorkspaceMemories({ ctx, store })
            this.state.archived = arc?.archived || 0
          } catch (err) {
            warn(ctx, 'archive failed', err)
          }
          assertActive()
        }

        materialProgress = {}
        // 给 buildMaterial 一个只读代理：resume 时把 run 级恢复事实伪装成「该会话读水位」，
        // 让未变化的已纳入会话被跳过；不改全局 progress，不写入任何 store。
        const materialStore =
          deliveredRevs && deliveredSkip.length > 0
            ? new Proxy(store, {
                get(target, prop, receiver) {
                  if (prop === 'getProgress') {
                    return (sid) => {
                      const base = typeof target.getProgress === 'function' ? target.getProgress(sid) : null
                      const delivered = deliveredRevs[sid]
                      if (delivered && String(task.revisions?.[sid] ?? '') === String(delivered)) {
                        return { ...(base || {}), lastRevision: String(delivered) }
                      }
                      return base
                    }
                  }
                  const v = Reflect.get(target, prop, receiver)
                  return typeof v === 'function' ? v.bind(target) : v
                },
              })
            : store
        const reqBudget = this.requestBudget || dynamicRequestBudget(32768, config.s2AgentMaxOutputTokens)
        const bare = buildTaskPrompt({ role, state: this.state, config, material: '' })
        const promptCharLimit = reqBudget.promptChars
        if (bare.length >= promptCharLimit - 600) {
          throw new Error(`task prompt exceeds dynamic context budget (${bare.length}/${promptCharLimit} chars)`)
        }
        const configuredTotal = Math.max(4000, numberSetting(config.s2MaterialMaxChars, 90000))
        const configuredPerSession = Math.max(2000, numberSetting(config.s2MaterialPerSessionChars, 20000))
        const materialChars = Math.min(Math.max(600, promptCharLimit - bare.length), configuredTotal)
        const materialTask = {
          scope: task.scope || '',
          cwd: task.cwd || '',
          sessionIds: Array.isArray(task.sessionIds) ? task.sessionIds : [],
          revisions: task.revisions && typeof task.revisions === 'object' ? task.revisions : {},
          pending: effectivePending,
          batch: this.currentBatch,
        }
        const material = await buildMaterial({
          ctx,
          store: materialStore,
          config,
          role,
          task: materialTask,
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
          workerDetail = null
          modelStarted = true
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
          workerDetail = r?.detail ?? null
          await sample()
        } else {
          await planModelUsage(ctx, meter, {
            role: role.id,
            kind: 'agent',
            promptChars: prompt.length,
            maxOutput: reqBudget.maxOutput,
            calls: reliabilityPolicy().plannedAgentCalls,
            now: Date.now(),
          })
          modelStarted = true
          agent.followup({
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: prompt }],
          })
          await waitIdle({ agent, startSeq, signal: ctl.signal, stallMs, onSample: sample })
          let lastKind = lastTurnEnd(agent.session, startSeq)?.data?.reason?.kind
          const reported = () => ledgerOf(this.state)?.phase === 'reported'
          while (!reported() && nudges < 3 && !ctl.signal.aborted) {
            if (lastKind === 'error' || lastKind === 'aborted') break
            nudges++
            const nudgeStart = agent.session?.seq ?? 0
            const text =
              lastKind === 'max-tokens'
                ? '上一轮输出撞上了 maxTokens 被截断，memory_report 没有调用成功。请直接调用 memory_report 收尾（一句话总结本轮做了什么或为何无改动），不要再展开。'
                : '你还没有调用 memory_report。本轮结束的唯一方式是调用一次 memory_report：即使什么都没改，也用一句话说明本轮无改动的原因。现在调用它，然后结束。'
            assertActive()
            await planModelUsage(ctx, meter, {
              role: role.id,
              kind: 'agent-nudge',
              promptChars: text.length,
              maxOutput: Math.min(2048, reqBudget.maxOutput),
              calls: 2,
              continueFrom: agent.session?.seq ?? 0,
              now: Date.now(),
            })
            agent.followup({
              role: 'user',
              source: { kind: 'user' },
              content: [{ type: 'text', text }],
            })
            const deadline = Date.now() + Math.min(600000, Math.max(60000, stallMs))
            while (Date.now() < deadline && !reported() && !ctl.signal.aborted) {
              await sample()
              const done = lastTurnEnd(agent.session, nudgeStart)
              if (done && agent.status === 'idle') break
              await new Promise((r) => setTimeout(r, 500))
            }
            const done = lastTurnEnd(agent.session, nudgeStart)
            if (!done) break
            lastKind = done?.data?.reason?.kind
          }
          if (!reported()) warn(ctx, 'agent never called memory_report', new Error('no memory_report'))
          await sample()
        }
      } catch (err) {
        failure = err
        guardHit = guardHit || /usage guard paused/i.test(String(err?.message || ''))
        try {
          this.handle?.agent?.cancel?.(new Error('s2 task stopped'))
        } catch {
          /* ignore */
        }
      } finally {
        this.running = false
      }

      const ledgerNow = () => ledgerOf(this.state)
      const reportedNow = ledgerNow()?.phase === 'reported'
      const intentsLeft = () => {
        const m = ledgerNow()?.intents
        return Boolean(m && typeof m === 'object' && Object.keys(m).length > 0)
      }
      const codeOf = (err) => String(err?.code || '')
      const messageOf = (err) => String(err?.message || err || '')
      const guardNow = () => !!meter.exceeded || guardHit || /usage guard paused|budget guard/i.test(String(failure?.message || ''))

      if (failure) {
        await sample().catch(() => {})
        const aborted = ctl.signal.aborted
        const stalled = !!failure?.stalled
        const errCode = codeOf(failure)
        const message = messageOf(failure)
        staleLease = errCode === 'STALE_ATTEMPT' || /stale attempt for run/i.test(message)
        const ledgerWriteFailed =
          ['LEDGER_NOT_PERSISTED', 'LEDGER_FENCE_UNAVAILABLE', 'RUN_NOT_FOUND'].includes(errCode) ||
          this.state.ledgerBlocked === true ||
          this.state.ledgerPersistError != null
        if (staleLease) {
          status = 'stale'
          stopReason = 'stale-attempt'
          detail = 'lease lost; not advancing external state'
        } else if (reportedNow) {
          // memory_report 已提交，台账 phase=reported 是权威结果；之后采样/护栏或收尾错误
          // 不能把一个已经报告完成的运行降级为 interrupted。
          status = 'completed'
          // 但护栏若在报告之后才发现超支，仍需留下可见原因并进入自动退避；
          // 否则下一次 tick 会在不知情的情况下继续花费。
          if (guardNow() || errCode === 'USAGE_GUARD') {
            guardAfterReport = true
            detail = meter.exceeded ? String(meter.exceeded) : (message || 'usage guard paused')
          } else {
            detail = null
          }
        } else if (ledgerWriteFailed || intentsLeft() || errCode === 'INTENTS_BLOCKED' || errCode === 'INTENTS_RECONCILE_FAILED') {
          status = 'interrupted'
          stopReason = errCode === 'INTENTS_BLOCKED' || errCode === 'INTENTS_RECONCILE_FAILED' ? 'needs-review' : 'ledger-blocked'
          blockedBy = 'needs-review'
          detail = message
        } else if (guardNow() || errCode === 'USAGE_GUARD') {
          status = 'interrupted'
          stopReason = 'usage-guard'
          blockedBy = 'usage-guard'
          detail = meter.exceeded ? String(meter.exceeded) : message
        } else if (aborted && !timedOut) {
          status = 'skipped'
          stopReason = 'aborted'
          detail = message || 'task cancelled'
        } else if (timedOut) {
          status = 'interrupted'
          stopReason = 'timeout'
          detail = `task timeout after ${Math.round((Date.now() - startedAt) / 1000)}s`
        } else if (stalled) {
          status = 'interrupted'
          stopReason = 'stall'
          detail = 'task stalled; agent cancelled and will be rebuilt'
        } else if (!modelStarted) {
          status = 'failed'
          stopReason = 'setup-error'
          detail = message
        } else {
          status = 'interrupted'
          stopReason = 'turn-error'
          detail = message
        }
        this.lastError = detail
        warn(ctx, `task ended: ${status} (${role.id}-${attempt})`, failure)
      } else {
        if (reportedNow) {
          status = 'completed'
          if (guardNow()) {
            guardAfterReport = true
            detail = meter.exceeded ? String(meter.exceeded) : 'usage guard paused'
          }
        } else if (this.state.ledgerBlocked === true || this.state.ledgerPersistError != null || intentsLeft()) {
          status = 'interrupted'
          stopReason = 'ledger-blocked'
          blockedBy = 'needs-review'
          detail = this.state.ledgerPersistError
            ? 'ledger write failed: ' + String(this.state.ledgerPersistError)
            : 'pending write intents need review'
        } else if (guardNow()) {
          status = 'interrupted'
          stopReason = 'usage-guard'
          blockedBy = 'usage-guard'
          detail = meter.exceeded ? String(meter.exceeded) : 'usage guard paused'
        } else if (timedOut) {
          status = 'interrupted'
          stopReason = 'timeout'
          detail = `task timeout after ${Math.round((Date.now() - startedAt) / 1000)}s`
        } else if (workerDetail) {
          status = 'interrupted'
          stopReason = 'no-report'
          detail = String(workerDetail)
        } else {
          const end = startSeq && agentRef?.session ? lastTurnEnd(agentRef.session, startSeq) : null
          const rk = end?.data?.reason?.kind
          status = 'interrupted'
          stopReason = 'no-report'
          detail =
            rk === 'max-tokens'
              ? `agent 输出撞上 maxTokens 被截断，补推 ${nudges} 次仍未调用 memory_report`
              : 'agent finished without calling memory_report'
          if (rk === 'error') {
            stopReason = 'turn-error'
            detail = 'turn ended with error: ' + String(end?.data?.reason?.error?.message || '').slice(0, 300)
          } else if (rk === 'aborted') {
            stopReason = 'aborted'
            detail = 'turn aborted'
          }
        }
      }

      this.taskCount++
      this.runs++
      this.lastRequestBudget = this.requestBudget || null
      await this.dispose()

      // 跨 attempt 累计用量：每 attempt 结束把本次 meterUsage 合入 ledger.usage（fenced/strict）。
      const ledgerBaseUsage = meterToLedgerUsage(ledgerNow()?.usage)
      let mergedDelta = meterToLedgerUsage(null)
      let mergeFailed = false
      const mergeUsage = async () => {
        if (status === 'stale' || !runId || !(Number(this.state.attempt) > 0)) return
        const want = meterToLedgerUsage(meterUsage(meter))
        // mergedDelta 记录本 attempt 已并入台账的部分；remaining 只补差，不重复累计。
        const remaining = usageSubtract(want, mergedDelta)
        if (!remaining) return
        try {
          if (typeof store.updateRunLedgerForAttempt === 'function') {
            await mutateLedger(
              store,
              this.state,
              (ledger) => {
                ledger.usage = accumulateLedgerUsage(ledger.usage, remaining)
                ledger.changes = Math.max(Number(ledger.changes) || 0, Number(this.state.changes) || 0)
                ledger.closed = Math.max(Number(ledger.closed) || 0, Number(this.state.closed) || 0)
                if (ledger.phase !== 'reported' && reportedNow) ledger.phase = 'reported'
              },
              { fencedAttempt: this.state.attempt, strict: true },
            )
          } else {
            this.state.ledger = normalizeLedger(this.state.ledger, {
              runId,
              taskSessionId: this.state.taskSessionId || '',
              role: role.id,
            })
            this.state.ledger.usage = accumulateLedgerUsage(this.state.ledger.usage, remaining)
          }
          mergedDelta = accumulateLedgerUsage(mergedDelta, remaining)
        } catch (err) {
          if (codeOf(err) === 'STALE_ATTEMPT' || /stale attempt for run/i.test(messageOf(err))) {
            status = 'stale'
            staleLease = true
            warn(ctx, 'ledger fenced write rejected (stale attempt)', err)
          } else {
            mergeFailed = true
            warn(ctx, 'ledger usage merge failed', err)
          }
        }
      }

      await mergeUsage()

      const report = {
        runId,
        role: role.id,
        status,
        attempt,
        batch: this.currentBatch,
        detail: meter.exceeded ? detail : (this.state.report?.summary || detail || '（无报告）'),
        changes: this.state.changes,
        findings: this.state.findings.length,
        scan: scanDiag,
        usage: meterUsage(meter),
        guardPaused: guardAfterReport,
        startedAt,
        endedAt: Date.now(),
        taskCount: this.taskCount,
      }
      if (report.detail == null) report.detail = status === 'completed' ? '（无报告）' : String(stopReason || status || '')
      this.lastRun = report
      // 进入收尾前再自检 lease：被夺走时绝不做 tidy 等后续业务写入，也不推进任何外部状态。
      // （单宿主假设：running 期间只有当前 attempt 持有 lease；这里防的是对账/人工停止把 lease 移走。）
      if (status !== 'stale' && !staleLease && !leaseHeldBy(store, runId, attempt)) {
        staleLease = true
        status = 'stale'
        stopReason = 'stale-attempt'
        detail = 'lease lost; not advancing external state'
        report.status = 'skipped'
        report.detail = detail
        warn(ctx, 'lease lost before tidy/terminal', new Error('lease lost'))
      }
      // 关键词整理（tidy）：只给 timer（全库治理）做；续跑只在真正完成时做。
      // 总预算 s2RunTimeoutMs 覆盖到这里（timer 在最外层 finally 才清）。
      const coreCompleted = status === 'completed'
      let tidyApplied = 0
      let tidySide = null
      const setTidySide = (applied, total, skipped, reason, failedBatches = 0, error = '') => {
        tidyApplied = applied || 0
        tidySide = { applied: tidyApplied, total: total || 0, skipped: !!skipped, reason: reason || null }
        if (failedBatches > 0) {
          tidySide.failedBatches = failedBatches
          tidySide.error = error || 'tidy failed'
        }
      }
      if (role.id === 'timer' && typeof store.allMemories === 'function') {
        const tidyCap = tidyLimit(config)
        if (!coreCompleted) {
          setTidySide(0, 0, true, timedOut ? 'timeout' : ctl.signal.aborted ? 'aborted' : 'core-incomplete')
        } else if (tidyCap <= 0) {
          setTidySide(0, 0, true, 'disabled')
        } else if (ctl.signal.aborted) {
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
      }
      if (tidySide) {
        report.side = {
          ...(report.side || {}),
          keywords: tidyApplied,
          archived: this.state.archived || 0,
          tidy: tidySide,
        }
      } else if (this.state.archived) {
        report.side = { ...(report.side || {}), keywords: 0, archived: this.state.archived }
      }
      // tidy 之后用量再合并一次（tidy 用同一个 meter）。
      await mergeUsage()

      report.usage = meterUsage(meter)
      report.endedAt = Date.now()
      // 本次尝试的完整用量（含 tidy）。合并失败时用作 run patch 的兜底累计值。
      const totalNow = meterToLedgerUsage(report.usage)
      const fullyMerged = usageEqual(mergedDelta, totalNow)
      const cumulativeUsage = fullyMerged
        ? meterToLedgerUsage(ledgerNow()?.usage)
        : accumulateLedgerUsage(ledgerBaseUsage, totalNow)
      report.usageCumulative = cumulativeUsage

      const stale = status === 'stale' || staleLease
      const finalStatus = status === 'stale' ? 'skipped' : status
      report.status = finalStatus
      if (stale) {
        report.detail = 'lease lost; not advancing external state'
        report.endedAt = Date.now()
        return report
      }

      let persistOk = true
      let finishedKind = 'none'
      try {
        if (status === 'completed') {
          const endedAt = report.endedAt
          const resumePatch = {
            stopReason: null,
            blockedBy: null,
            interruptedAt: null,
          }
          if (completion) {
            const doneAt = typeof completion.doneAt === 'number' ? completion.doneAt : endedAt
            const applyAfter = typeof completion.applyAfter === 'number' ? completion.applyAfter : endedAt
            resumePatch.completion = { ...completion, doneAt, applyAfter }
          }
          if (typeof store.finishRunAttempt === 'function' && Number(this.state.attempt) > 0 && runId) {
            const res = await store.finishRunAttempt(runId, this.state.attempt, {
              status: 'completed',
              detail: report.detail,
              findings: report.findings,
              changes: report.changes,
              scan: scanDiag,
              usage: cumulativeUsage,
              side: report.side || null,
              endedAt,
              resume: resumePatch,
            })
            if (res && res.ok === false) {
              persistOk = false
              staleLease = true
              warn(ctx, 'finishRunAttempt rejected', new Error(String(res.reason || 'unknown')))
            } else {
              finishedKind = 'finish'
            }
          } else if (typeof store.finishRun === 'function') {
            await store.finishRun(runId, {
              status: 'completed',
              detail: report.detail,
              findings: report.findings,
              changes: report.changes,
              scan: scanDiag,
              usage: cumulativeUsage,
              side: report.side || null,
              endedAt,
            })
            finishedKind = 'finish'
          }
        } else if (status === 'interrupted') {
          if (typeof store.markRunInterrupted === 'function' && Number(this.state.attempt) > 0 && runId) {
            const res = await store.markRunInterrupted(runId, this.state.attempt, {
              reason: stopReason || 'interrupted',
              blockedBy: blockedBy === 'usage-guard' || blockedBy === 'needs-review' ? blockedBy : null,
              now: Date.now(),
              detail: report.detail,
              usage: cumulativeUsage,
              findings: report.findings,
              changes: report.changes,
              scan: scanDiag,
              side: report.side || null,
            })
            if (res && res.ok === false) {
              persistOk = false
              staleLease = true
              warn(ctx, 'markRunInterrupted rejected', new Error(String(res.reason || 'unknown')))
            } else {
              finishedKind = 'interrupted'
            }
          } else if (typeof store.finishRun === 'function') {
            await store.finishRun(runId, {
              status: 'interrupted',
              detail: report.detail,
              findings: report.findings,
              changes: report.changes,
              scan: scanDiag,
              usage: cumulativeUsage,
              side: report.side || null,
              endedAt: report.endedAt,
            })
            finishedKind = 'interrupted'
          }
        } else {
          // failed / skipped：终态，租约仍归本 attempt 时用 finishRunAttempt 落 endedAt。
          if (typeof store.finishRunAttempt === 'function' && Number(this.state.attempt) > 0 && runId) {
            const resumePatch = {
              stopReason: stopReason || status,
              blockedBy: null,
              interruptedAt: null,
              finalizedAt: Date.now(),
            }
            const res = await store.finishRunAttempt(runId, this.state.attempt, {
              status,
              detail: report.detail,
              findings: report.findings,
              changes: report.changes,
              scan: scanDiag,
              usage: cumulativeUsage,
              side: report.side || null,
              endedAt: report.endedAt,
              resume: resumePatch,
            })
            if (res && res.ok === false) {
              persistOk = false
              staleLease = true
              warn(ctx, 'finishRunAttempt rejected', new Error(String(res.reason || 'unknown')))
            } else {
              finishedKind = 'terminal'
            }
          } else if (typeof store.finishRun === 'function') {
            await store.finishRun(runId, {
              status,
              detail: report.detail,
              findings: report.findings,
              changes: report.changes,
              scan: scanDiag,
              usage: cumulativeUsage,
              side: report.side || null,
              endedAt: report.endedAt,
            })
            finishedKind = 'terminal'
          }
        }
      } catch (err) {
        persistOk = false
        if (codeOf(err) === 'STALE_ATTEMPT' || /stale attempt for run/i.test(messageOf(err))) staleLease = true
        warn(ctx, 'persist run terminal state failed', err)
      }
      if (persistOk && finishedKind === 'finish' && mergeFailed) {
        // 台账合并失败但 finishRunAttempt 已写入兜底累计用量：记录提示。
        warn(ctx, 'run usage stored via finish patch (ledger merge failed)', new Error('usage-merge-failed'))
      }
      report.endedAt = Date.now()

      // 未完成尝试已纳入材料的事实：只有在 fenced 中断提交成功后才记入 run 级恢复事实；
      // 不写全局 progress.lastRevision（中断不算永久读完），lease 失效时什么都不写。
      if (persistOk && finishedKind === 'interrupted' && !staleLease && Number(this.state.attempt) > 0) {
        const consumedNow = Array.isArray(materialProgress?.consumed) ? materialProgress.consumed : []
        const revisions = {}
        for (const sid of consumedNow) {
          const rev = task.revisions?.[sid]
          if (sid && rev) revisions[sid] = String(rev)
        }
        if (Object.keys(revisions).length > 0) runMaterialFacts.set(runId, { attempt, revisions })
        else runMaterialFacts.delete(runId)
      } else if (persistOk && !staleLease) {
        runMaterialFacts.delete(runId)
      }

      // 只有真正完成且落库成功的 run 才推进全局副作用：completion 游标、强化、反馈折叠、遗忘。
      const finalDone = status === 'completed' && persistOk && !staleLease
      if (finalDone) {
        // 已读会话的 revision 水位：只有真正完成且 fenced 终态提交成功的 attempt 才推进全局 progress。
        // 中断/失败/被拒（STALE_ATTEMPT）/旧 attempt 绝不推进（续跑的重发控制见 runMaterialFacts）。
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
        runMaterialFacts.delete(runId)
        // 幂等 completion 应用（防倒退）。旧 store 无此方法时保持旧行为（由触发端写游标）。
        if (typeof store.applyRunCompletion === 'function') {
          try {
            await store.applyRunCompletion(runId, { now: Date.now() })
          } catch (err) {
            warn(ctx, 'applyRunCompletion failed', err)
          }
        } else if (
          task.scope === 'manual:all' &&
          !task.collectError &&
          Array.isArray(task.sessionIds) &&
          task.sessionIds.length > 0 &&
          typeof store.setS2State === 'function'
        ) {
          try {
            await store.setS2State({ lastFullScanAt: Date.now(), lastScanCursor: null })
          } catch (err) {
            warn(ctx, 'advance lastFullScanAt failed', err)
          }
        }
        try {
          const reinforced = await runReinforce({ store, config: this.config || config })
          const line = reinforceSummaryLine(reinforced)
          if (line) ctx?.logger?.info?.(`[tluo-memory] ${line}`)
        } catch (err) {
          warn(ctx, 'reinforce failed', err)
        }
        try {
          if (typeof store.foldFeedback === 'function') {
            const days = Number(this.config?.s2FeedbackRetentionDays)
            const retentionMs = (Number.isFinite(days) && days > 0 ? days : 30) * 864e5
            const folded = await store.foldFeedback({ retentionMs })
            if (folded?.folded) {
              ctx?.logger?.info?.(`[tluo-memory] folded feedback events=${folded.folded} memories=${folded.memories}`)
            }
          }
        } catch (err) {
          warn(ctx, 'fold feedback failed', err)
        }
        try {
          const forgotten = await runAutoForget({ store, config: this.config || config })
          const line = forgetSummaryLine(forgotten)
          if (line) ctx?.logger?.info?.(`[tluo-memory] ${line}`)
        } catch (err) {
          warn(ctx, 'auto forget failed', err)
        }
      }
      // 每次运行收尾顺手清一次增长型表（可安全 prune；中断也清）。
      try {
        if (typeof store.prune === 'function') {
          const purged = await store.prune()
          if (purged && (purged.candidates || purged.runs || purged.findings)) {
            ctx?.logger?.info?.(
              `[tluo-memory] pruned candidates=${purged.candidates} runs=${purged.runs} findings=${purged.findings}`,
            )
          }
        }
      } catch (err) {
        warn(ctx, 'prune failed', err)
      }
      if (!finalDone) report.side = report.side || null
      return report
    } finally {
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
    if (r.status === 'completed' && r.guardPaused !== true) {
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
    const r = await submit('idle', { scope: 'idle:' + sessionId, cwd: cwd || '', sessionIds: [sessionId], origin: 'auto' })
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
    const completionAt = Date.now()
    const r = await submit('backlog', {
      scope: 'backlog:' + target.cwd,
      cwd: target.cwd,
      sessionIds: picked.list.map((s) => s.sessionId),
      revisions: revisionMap(picked.list),
      pending: store.pendingCandidates(target.cwd),
      origin: 'auto',
      resumeCompletion: {
        kind: 'backlog',
        scanCursorBefore: st.lastBacklogScanAt ?? null,
        scanCursorAfter: null,
        scanDone: false,
        doneAt: completionAt,
        fullScanDone: false,
        backlogDone: true,
        applyAfter: completionAt,
      },
    })
    // 与 timer 同理：只有完整 completed 才推进整轮时间并清错；
    // 失败写回原因，skipped/partial 保留既有时间与错误（不能把未跑完的一批跳过）。
    if (r && r.status === 'completed') {
      // 新 store 由 run 收尾/store.applyRunCompletion 幂等推进；旧 store 保留原路径。
      if (!r.runId || typeof store.applyRunCompletion !== 'function') {
        await store.setS2State({ lastBacklogScanAt: Date.now(), lastCollectError: null })
      }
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
      origin: 'auto',
      resumeCompletion: {
        kind: 'timer',
        scanCursorBefore: st.lastScanCursor ?? null,
        scanCursorAfter: picked.nextCursor ?? null,
        scanDone: picked.done === true,
        doneAt: now,
        fullScanDone: false,
        applyAfter: now,
      },
    })
    // 同一角色槽已有本批任务在跑时 submit 会 skipped；失败/部分完成同样不能把这一批记成已扫，
    // 否则游标越过了没处理完的会话，下次也就是 7 天后了。只有完整 completed 才推进。
    if (!r || r.status !== 'completed') return noteAutoResult('timer', r)
    if (!r.runId || typeof store.applyRunCompletion !== 'function') {
      await store.setS2State({
        lastScanCursor: picked.nextCursor,
        ...(picked.done ? { lastFullScanAt: now } : {}),
        lastCollectError: null,
      })
    }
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
        task: { scope, cwd, sessionIds: [sessionId], priority, origin: 'owner' },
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
          origin: 'owner',
          // manual:all 的整圈游标推进也走 completion（完成后原子幂等应用）。
          resumeCompletion: {
            kind: 'manual-all',
            scanCursorBefore: null,
            scanCursorAfter: null,
            scanDone: false,
            doneAt: null,
            fullScanDone: true,
            applyAfter: null,
          },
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
        origin: 'owner',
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

  /**
   * 断点续跑：先由 store 原子 claim（status/lease/guard/needs-review/并发），再投递对应角色槽。
   * 绝不调用 usage.ack/ackUsageGuard/maintenance.trigger；不受 autoBackoff 限制（手动路径）。
   */
  async function claimAndEnqueueResume({ runId, mode = 'manual' } = {}) {
    const id = String(runId ?? '')
    if (!config.s2Enabled) return { ok: false, reason: 'disabled', detail: 's2 disabled' }
    if (mode !== 'manual' && mode !== 'auto') {
      return { ok: false, reason: 'not-resumable', detail: '未知的续跑模式：' + String(mode) }
    }
    if (mode === 'auto' && config.s2AutoTriggers !== true) {
      return { ok: false, reason: 'auto-disabled', detail: 's2AutoTriggers 未开启，不自动续跑' }
    }
    if (typeof store.claimRunResume !== 'function') {
      return { ok: false, reason: 'not-resumable', detail: '当前存储不支持断点续跑' }
    }
    const row = readRunRow(store, id)
    if (mode === 'auto' && row && row.origin !== 'auto') {
      return { ok: false, reason: 'manual-only', detail: 'owner 发起的运行只能手动继续' }
    }
    const roleId = String(row?.task?.role || row?.role || '')
    if (roleId) {
      const preSlot = slots.get(roleId)
      if (preSlot && preSlot.pendingKeys && preSlot.pendingKeys.has('resume:' + id)) {
        return { ok: false, reason: 'already-running', detail: '该运行已在续跑队列中' }
      }
    }
    let claim
    try {
      claim = await store.claimRunResume(id, {
        owner: mode === 'auto' ? 'auto-resume' : 'manual-resume',
        mode,
        now: Date.now(),
      })
    } catch (err) {
      return { ok: false, reason: 'error', detail: String(err?.message || err) }
    }
    if (!claim || !claim.ok) {
      const out = { ok: false, reason: String(claim?.reason || 'not-resumable'), detail: String(claim?.detail || '') }
      if (claim?.blockedBy) out.blockedBy = claim.blockedBy
      if (claim?.guard) out.guard = claim.guard
      return out
    }
    const run = claim.run || row || {}
    const runRole = String(run.task?.role || run.role || roleId || '')
    const attempt = Number(claim.attempt) || Number(run.resume?.attempts) || 1
    const slot = runRole ? slots.get(runRole) : null
    const failAfterClaim = async (detail) => {
      try {
        if (typeof store.markRunInterrupted === 'function') {
          await store.markRunInterrupted(id, attempt, {
            reason: 'resume-enqueue-failed',
            blockedBy: null,
            now: Date.now(),
            detail,
          })
        }
      } catch (err) {
        warn(ctx, 'markRunInterrupted after resume enqueue failure failed', err)
      }
    }
    if (!slot) {
      await failAfterClaim('未知角色：' + runRole)
      return { ok: false, reason: 'not-resumable', detail: '未知角色：' + runRole }
    }
    const runTask = run.task && typeof run.task === 'object' ? run.task : {}
    const task = {
      resume: true,
      runId: id,
      attempt,
      origin: run.origin === 'auto' ? 'auto' : 'owner',
      runTask,
      ledger: run.ledger || null,
      scope: String(runTask.scope ?? run.scope ?? ''),
      cwd: String(runTask.cwd ?? ''),
      sessionIds: Array.isArray(runTask.sessionIds) ? runTask.sessionIds : [],
      revisions: runTask.revisions && typeof runTask.revisions === 'object' ? runTask.revisions : {},
      pending: Array.isArray(runTask.pending) ? runTask.pending : [],
      batch: runTask.batch || run.batch || null,
      startedAt: run.startedAt,
      taskSessionId: run.ledger?.taskSessionId || '',
      resumeCompletion: run.resume?.completion || null,
      priority: mode === 'auto' ? 'auto' : 'owner',
      pendingKey: 'resume:' + id,
    }
    let pending
    try {
      pending = slot.submit(task)
    } catch (err) {
      await failAfterClaim('续跑入队失败：' + String(err?.message || err))
      return { ok: false, reason: 'error', detail: String(err?.message || err) }
    }
    pending = Promise.resolve(pending).then(async (res) => {
      if (res && res.status === 'skipped' && String(res.detail || '').includes('duplicate')) {
        // 理论上不会发生（claim 已保证同一 run 只入队一次）；若发生，别让 run 卡在 running。
        await failAfterClaim('续跑入队被去重跳过')
        return { runId: id, role: runRole, status: 'skipped', detail: 'duplicate resume' }
      }
      return res
    })
    return { ok: true, runId: id, attempt, status: 'queued', detail: '', pending, role: runRole }
  }

  async function resumeRun({ runId, mode = 'manual' } = {}) {
    const r = await claimAndEnqueueResume({ runId, mode })
    if (!r.ok) {
      const out = { ok: false, reason: r.reason, detail: r.detail }
      if (r.blockedBy) out.blockedBy = r.blockedBy
      return out
    }
    Promise.resolve(r.pending).catch((err) => warn(ctx, 'resume run failed', err))
    return { ok: true, runId: r.runId, attempt: r.attempt, status: 'queued', detail: '' }
  }

  /**
   * 重新核对 interrupted + needs-review 的运行：只做写意图（WAL）核对，不调模型、不碰 lease。
   * 不确定项仍存在时保持 blocked；全部可判定后清 blockedBy，等待 owner 再手动 resume。
   */
  async function recheckRun({ runId } = {}) {
    const id = String(runId ?? '')
    if (!config.s2Enabled) return { ok: false, reason: 'disabled', detail: 's2 disabled' }
    if (typeof store.recheckInterruptedRun !== 'function') {
      return { ok: false, reason: 'not-resumable', detail: '当前存储不支持重新核对' }
    }
    const row = readRunRow(store, id)
    if (!row) return { ok: false, reason: 'not-found', detail: '运行记录不存在' }
    if (row.status !== 'interrupted') {
      return {
        ok: false,
        reason: row.status === 'running' ? 'already-running' : 'not-interrupted',
        detail: `当前状态 ${String(row.status)} 不需要核对`,
      }
    }
    const prevBlocked = row.resume && typeof row.resume === 'object' ? row.resume.blockedBy : null
    if (prevBlocked !== 'needs-review') {
      return { ok: false, reason: 'not-needs-review', detail: '该运行未因写操作待核对而阻塞，无需重新核对' }
    }
    const intentsModule = await loadIntentsModule()
    let result
    try {
      result = await store.recheckInterruptedRun(id, async (rawLedger) => {
        const reconcileLedger =
          intentsModule && typeof intentsModule.reconcileLedgerIntents === 'function'
            ? intentsModule.reconcileLedgerIntents
            : null
        if (!reconcileLedger) {
          const left = rawLedger?.intents && typeof rawLedger.intents === 'object' ? Object.keys(rawLedger.intents) : []
          if (left.length > 0) {
            const e = new Error('intent reconciler unavailable; ' + left.length + ' intent(s) pending')
            e.code = 'INTENTS_RECONCILER_UNAVAILABLE'
            throw e
          }
          return null
        }
        const r = await reconcileLedger(rawLedger, { store })
        return r && r.changed ? r.ledger : null
      })
    } catch (err) {
      return {
        ok: false,
        reason: err?.code === 'INTENTS_RECONCILER_UNAVAILABLE' ? 'reconciler-unavailable' : 'recheck-failed',
        detail: String(err?.message || err),
      }
    }
    if (!result || !result.ok) {
      return { ok: false, reason: String(result?.reason || 'not-resumable'), detail: '当前状态不可重新核对' }
    }
    const runNow = result.run || readRunRow(store, id) || {}
    const blocked = result.blocked === true || runNow.resume?.blockedBy === 'needs-review'
    const list = intentEntries(runNow.ledger, intentsModule)
    const remaining = blocked
      ? Object.keys(runNow.ledger?.intents && typeof runNow.ledger.intents === 'object' ? runNow.ledger.intents : {}).length
      : 0
    const out = {
      ok: true,
      accepted: true,
      blocked,
      remaining,
      detail: blocked ? `${remaining} 项写操作仍待核对` : '写意图已核对，可以手动继续',
      review: { remaining, unknown: list },
      status: blocked ? 'needs-review' : 'reviewed',
    }
    if (blocked) {
      out.blockedBy = result.blockedBy || 'needs-review'
      out.reason = 'needs-review'
    }
    return out
  }

  /** 放弃 interrupted 的运行（终态 failed），不调模型、不删记忆。 */
  async function abandonRun({ runId } = {}) {
    const id = String(runId ?? '')
    if (!config.s2Enabled) return { ok: false, reason: 'disabled', detail: 's2 disabled' }
    if (typeof store.abandonInterruptedRun !== 'function') {
      return { ok: false, reason: 'not-resumable', detail: '当前存储不支持放弃中断运行' }
    }
    const row = readRunRow(store, id)
    if (!row) return { ok: false, reason: 'not-found', detail: '运行记录不存在' }
    if (row.status !== 'interrupted') {
      return { ok: false, reason: 'not-resumable', detail: `当前状态 ${String(row.status)} 不可放弃` }
    }
    const roleId = String(row.task?.role || row.role || '')
    if (roleId && slots.get(roleId)?.pendingKeys?.has('resume:' + id)) {
      return { ok: false, reason: 'already-running', detail: '该运行正在续跑，不能放弃' }
    }
    try {
      const res = await store.abandonInterruptedRun(id, { now: Date.now(), owner: 'owner' })
      if (!res || !res.ok) {
        return {
          ok: false,
          reason: String(res?.reason || 'not-resumable'),
          detail: res?.reason === 'not-found' ? '运行记录不存在' : '该运行当前状态不可放弃',
        }
      }
      runMaterialFacts.delete(id)
      return { ok: true, status: 'abandoned', detail: '' }
    } catch (err) {
      return { ok: false, reason: 'error', detail: String(err?.message || err) }
    }
  }

  /**
   * 自动续跑 tick：仅 origin=auto、interrupted、blockedBy=null（非 guard/needs-review），
   * 且 s2AutoTriggers 开启；先过全局 guard 与角色 autoBackoff/熔断门。
   * 每 tick 至多续一个（最早中断的先来）；结果计入角色退避；绝不 ack guard。
   */
  async function tickResume() {
    if (!config.s2Enabled || config.s2AutoTriggers !== true) return null
    const dg = await dailyGate()
    if (dg) return dg
    const runsTable = store.runs
    if (!runsTable || typeof runsTable.entries !== 'function' || typeof store.claimRunResume !== 'function') return null
    let candidates = []
    try {
      for (const [id, run] of runsTable.entries()) {
        if (!run || run.status !== 'interrupted') continue
        if (run.origin !== 'auto') continue
        const resume = run.resume && typeof run.resume === 'object' ? run.resume : null
        if (!resume || resume.blockedBy != null) continue
        candidates.push({ id: String(run.id || id), run })
      }
    } catch (err) {
      warn(ctx, 'tickResume scan', err)
      return null
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => (Number(a.run.resume?.interruptedAt) || 0) - (Number(b.run.resume?.interruptedAt) || 0))
    const skipped = []
    for (const { id, run } of candidates) {
      const roleId = String(run.task?.role || run.role || '')
      const slot = slots.get(roleId)
      if (!slot) continue
      if (slot.pendingKeys && slot.pendingKeys.has('resume:' + id)) continue
      if (slot.busy || slot.depth > 0) {
        skipped.push({ status: 'skipped', runId: id, role: roleId, detail: 'role slot busy' })
        continue
      }
      // 角色自动退避/熔断门（复用原自动闸，不压过它）。
      const gate = await autoGate(roleId)
      if (gate) {
        skipped.push({ ...gate, runId: id, role: roleId })
        continue
      }
      const dgNow = await dailyGate()
      if (dgNow) return dgNow
      let r
      try {
        r = await claimAndEnqueueResume({ runId: id, mode: 'auto' })
      } catch (err) {
        r = { ok: false, reason: 'error', detail: String(err?.message || err) }
      }
      if (!r.ok) {
        skipped.push({ ok: false, reason: r.reason, detail: r.detail, runId: id, role: roleId })
        // 并行业务拒绝/护栏类拒绝不算新的自动失败；异常、claim 失败计入退避。
        const nonFailure = [
          'already-running',
          'manual-only',
          'needs-review',
          'usage-guard',
          'disabled',
          'not-found',
          'not-resumable',
          'already-reported',
          'auto-disabled',
        ]
        if (!nonFailure.includes(String(r.reason))) {
          await noteAutoResult(
            roleId,
            { status: 'interrupted', detail: r.detail || r.reason, reason: r.reason, usage: null },
            Date.now(),
          )
        }
        continue
      }
      let report
      try {
        report = await r.pending
      } catch (err) {
        report = { status: 'failed', detail: String(err?.message || err), runId: id, role: roleId }
        warn(ctx, 'auto resume run failed', err)
      }
      const noted = await noteAutoResult(roleId, report, Date.now())
      const out = noted || report
      return skipped.length ? { ...out, skipped } : out
    }
    return skipped.length ? skipped[0] : null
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
    resumeRun,
    recheckRun,
    abandonRun,
    tickResume,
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
    return await scheduler.slots.get(roleId).submit({ scope, cwd, sessionIds, pending, signal, origin: 'owner' })
  } finally {
    await scheduler.disposeAll().catch(() => {})
  }
}

/** 旧名字的别名，避免外部脚本一次性全坏。 */
export const makeRunner = makeScheduler
