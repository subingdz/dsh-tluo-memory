/**
 * 记忆模型的花费护栏。
 *
 * 单次请求能装多少材料由当前路由模型的窗口按比例动态推导；不设固定的单任务
 * token / 调用次数 / 每日额度上限。每次模型调用前先按提示规模登记“事前预期”，
 * 调用后用真实用量累计；当天或当月的实际花费达到预期的数倍时暂停记忆模型调用，
 * 在面板里持续告警，等 owner 确认后才恢复。自动触发的失败退避与熔断是内部策略，
 * 不对 owner 暴露额外配置项。
 *
 * 用量口径与 DSH assistant/message.usage 一致：totalTokens 若由上游给出就直接用，
 * 否则按 inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens 求和。
 */

import { dutyBucketsFor, emptyDutyBuckets } from '../usage-duty.js'

const CONTEXT = new WeakMap()
const DEFAULT_WINDOW = 32768
const MIN_OUTPUT = 256
const BACKOFF_BASE_MS = 5 * 60 * 1000
const CIRCUIT_THRESHOLD = 3
const CIRCUIT_OPEN_MS = 6 * 60 * 60 * 1000
const PLANNED_AGENT_CALLS = 6
const ALERT_RATIO = 3
const ALERT_MIN_EXCESS = 100000

export function reliabilityPolicy() {
  return {
    backoffBaseMs: BACKOFF_BASE_MS,
    circuitThreshold: CIRCUIT_THRESHOLD,
    circuitOpenMs: CIRCUIT_OPEN_MS,
    plannedAgentCalls: PLANNED_AGENT_CALLS,
    alertRatio: ALERT_RATIO,
    alertMinExcess: ALERT_MIN_EXCESS,
  }
}

export function localDayKey(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function localMonthKey(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}`
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function normalizeUsage(u) {
  const inputTokens = num(u?.inputTokens)
  const outputTokens = num(u?.outputTokens)
  const cacheReadTokens = num(u?.cacheReadTokens)
  const cacheWriteTokens = num(u?.cacheWriteTokens)
  const explicit = num(u?.totalTokens)
  const totalTokens = explicit || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens }
}

export function emptyCounter() {
  return { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function emptyPlan() {
  return { calls: 0, tokens: 0 }
}

function counterOf(v) {
  const base = emptyCounter()
  for (const key of Object.keys(base)) base[key] = num(v?.[key])
  return base
}

function planOf(v) {
  return { calls: num(v?.calls), tokens: num(v?.tokens) }
}

function counterMapOf(v) {
  const out = {}
  if (!v || typeof v !== 'object') return out
  for (const [key, raw] of Object.entries(v)) out[key] = counterOf(raw)
  return out
}

export function addCounter(base, usage) {
  const c = counterOf(base)
  const u = normalizeUsage(usage)
  c.calls += 1
  c.tokens += u.totalTokens
  c.inputTokens += u.inputTokens
  c.outputTokens += u.outputTokens
  c.cacheReadTokens += u.cacheReadTokens
  c.cacheWriteTokens += u.cacheWriteTokens
  return c
}

/**
 * 把当日实际花费、当月实际花费和各自的事前预期合成只读视图。
 * 实际花费是账本；是否暂停只看持久化的 usageGuard（由记账方在突破比例时写入）。
 */
export function usageSummary(state = {}, _config = {}, now = Date.now()) {
  const day = localDayKey(now)
  const month = localMonthKey(now)
  const u = state?.usage
  const sameDay = !!u && u.day === day
  const sameMonth = !!u && u.month === month
  const actualDay = sameDay ? counterOf(u.total) : emptyCounter()
  const actualMonth = sameMonth ? counterOf(u.monthTotal) : emptyCounter()
  const planDay = sameDay ? planOf(u.forecast?.day) : emptyPlan()
  const planMonth = sameMonth ? planOf(u.forecast?.month) : emptyPlan()
  const guard = state?.usageGuard || null
  const ratio = (actual, plan) => (plan.tokens > 0 ? Math.round((actual.tokens / plan.tokens) * 100) / 100 : 0)
  // 每日用量只在跨日时归档；今天是活账。旧版账本没有历史或 byDuty 时也能读：
  // 从旧 byRole/byKind 还原职责，过去的天若从未归档则不补造。
  const history = {}
  if (u?.history && typeof u.history === 'object') {
    for (const [key, entry] of Object.entries(u.history)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !entry || typeof entry !== 'object') continue
      history[key] = {
        total: counterOf(entry.total),
        byDuty: dutyBucketsFor(entry),
        byKind: counterMapOf(entry.byKind),
      }
    }
  }
  if (u?.day && u.day !== day && /^\d{4}-\d{2}-\d{2}$/.test(u.day)) {
    const priorTotal = counterOf(u.total)
    if (priorTotal.calls > 0 || priorTotal.tokens > 0) {
      history[u.day] = { total: priorTotal, byDuty: dutyBucketsFor(u), byKind: counterMapOf(u.byKind) }
    }
  }
  return {
    day,
    month,
    ...actualDay,
    monthTotal: actualMonth,
    byRole: sameDay && u.byRole ? u.byRole : {},
    byKind: sameDay && u.byKind ? u.byKind : {},
    monthByKind: sameMonth && u.monthByKind ? u.monthByKind : {},
    byDuty: sameDay ? dutyBucketsFor(u) : emptyDutyBuckets(),
    history,
    planned: { day: planDay, month: planMonth },
    ratio: { day: ratio(actualDay, planDay), month: ratio(actualMonth, planMonth) },
    guard,
    paused: !!guard?.paused,
  }
}

/** Initialize the per-ctx meter once. Called by plugin wiring and scheduler tests. */
export function initUsage(ctx, { store, config }) {
  if (!ctx || typeof ctx !== 'object') return null
  let h = CONTEXT.get(ctx)
  if (!h) {
    h = { store, config }
    CONTEXT.set(ctx, h)
  } else {
    h.store = store
    h.config = config
  }
  return h
}

function handlerOf(ctx) {
  if (ctx && typeof ctx === 'object') return CONTEXT.get(ctx)
  return undefined
}

export async function readBudget(ctx, fallback = {}) {
  const h = handlerOf(ctx) || fallback
  let state = {}
  try {
    state = typeof h.store?.getS2State === 'function' ? h.store.getS2State() : {}
  } catch {
    state = {}
  }
  return usageSummary(state, h.config, Date.now())
}

export function beginTask(ctx, { role, controller = null } = {}) {
  return {
    role,
    controller,
    tokens: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    byKind: {},
    plannedTokens: 0,
    plannedCalls: 0,
    exceeded: null,
    abortedReason: null,
  }
}

export function meterUsage(meter) {
  if (!meter) return { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, byKind: {} }
  return {
    calls: meter.calls,
    tokens: meter.tokens,
    inputTokens: meter.inputTokens,
    outputTokens: meter.outputTokens,
    cacheReadTokens: meter.cacheReadTokens,
    cacheWriteTokens: meter.cacheWriteTokens || 0,
    byKind: { ...(meter.byKind || {}) },
  }
}

function openCircuit(meter, reason) {
  if (!meter || meter.exceeded) return
  meter.exceeded = reason
  meter.abortedReason = reason
  try {
    meter.controller?.abort?.(new Error(reason))
  } catch {
    /* already aborted */
  }
}

/** 请求前的保守预期：按字符估输入 token，加上本次输出上限；不把上限当硬额度。 */
export function forecastTokens({ promptChars = 0, maxOutput = 0, calls = 1 } = {}) {
  const c = Math.max(1, Math.round(Number(calls) || 1))
  const input = Math.ceil(Math.max(0, Number(promptChars) || 0) / 1.2)
  const output = Math.max(0, Number(maxOutput) || 0)
  return Math.max(1, Math.ceil((input + output) * c))
}

/** 每次真正发请求前登记预期，供天/月累计与真实花费对照。 */
export async function planModelUsage(ctx, meter, {
  role = 'unknown',
  kind = 'unknown',
  promptChars = 0,
  maxOutput = 0,
  calls = 1,
  now = Date.now(),
} = {}) {
  const nCalls = Math.max(1, Math.round(Number(calls) || 1))
  const tokens = forecastTokens({ promptChars, maxOutput, calls: nCalls })
  if (meter) {
    meter.plannedTokens += tokens
    meter.plannedCalls += nCalls
  }
  const h = handlerOf(ctx)
  let ledger = null
  if (h?.store && typeof h.store.planUsage === 'function') {
    try {
      ledger = await h.store.planUsage({
        day: localDayKey(now),
        month: localMonthKey(now),
        role: role || 'unknown',
        kind: kind || 'unknown',
        tokens,
        calls: nCalls,
        now,
      })
    } catch {
      /* forecast accounting must not prevent the request */
    }
  }
  return { tokens, calls: nCalls, ledger }
}

function anomalyReason(scope, actual, planned) {
  const ratio = planned > 0 ? Math.round((actual / planned) * 100) / 100 : 0
  return `${scope === 'month' ? '本月' : '今日'}记忆模型花费明显高于事前预期：实际 ${actual} tokens，预期约 ${planned} tokens（${ratio} 倍）`
}

async function pauseForAnomaly(h, alert, now) {
  let saved = null
  try {
    if (typeof h?.store?.pauseUsageGuard === 'function') {
      saved = await h.store.pauseUsageGuard(alert)
    } else if (typeof h?.store?.setS2State === 'function') {
      await h.store.setS2State({ usageGuard: alert })
      saved = alert
    }
  } catch {
    saved = null
  }
  return saved || { ...alert, at: now }
}

/**
 * 记一次真实用量并对照天/月事前预期。若大幅偏离或护栏已暂停，打开当前任务的
 * circuit，让调度器停止继续追加模型调用；hook 等一次性调用下次会在 completeJson 入口被拦下。
 */
export async function recordModelUsage(ctx, meter, { role = 'unknown', kind = 'unknown', usage, now = Date.now() } = {}) {
  const u = normalizeUsage(usage)
  if (u.totalTokens === 0 && u.inputTokens === 0 && u.outputTokens === 0) return null
  if (meter) {
    meter.calls += 1
    meter.tokens += u.totalTokens
    meter.inputTokens += u.inputTokens
    meter.outputTokens += u.outputTokens
    meter.cacheReadTokens += u.cacheReadTokens
    meter.cacheWriteTokens = (meter.cacheWriteTokens || 0) + u.cacheWriteTokens
    meter.byKind ||= {}
    const category = String(kind || 'unknown')
    const prior = meter.byKind[category] || emptyCounter()
    meter.byKind[category] = addCounter(prior, u)
  }
  const h = handlerOf(ctx)
  let ledger = null
  if (h?.store && typeof h.store.recordUsage === 'function') {
    try {
      ledger = await h.store.recordUsage({
        day: localDayKey(now),
        month: localMonthKey(now),
        role: role || 'unknown',
        kind: kind || 'unknown',
        usage: u,
        now,
      })
    } catch {
      /* usage accounting must never make the model call itself fail */
    }
  }
  if (!ledger) return ledger
  let guard = null
  try {
    guard = (handlerOf(ctx)?.store || h.store)?.getS2State?.()?.usageGuard || null
  } catch {
    guard = null
  }
  const summary = usageSummary({ usage: ledger, usageGuard: guard }, h.config, now)
  if (summary.guard?.paused) {
    openCircuit(meter, `usage guard paused: ${summary.guard.reason || 'memory model spending paused'}`)
    return ledger
  }
  const checks = [
    { scope: 'day', actual: summary.tokens, planned: summary.planned.day.tokens },
    { scope: 'month', actual: summary.monthTotal.tokens, planned: summary.planned.month.tokens },
  ]
  for (const check of checks) {
    const threshold = Math.max(check.planned * ALERT_RATIO, check.planned + ALERT_MIN_EXCESS)
    if (!(check.planned > 0 && check.actual > threshold)) continue
    const alert = {
      paused: true,
      code: 'usage-deviation',
      scope: check.scope,
      reason: anomalyReason(check.scope, check.actual, check.planned),
      at: now,
      day: summary.day,
      month: summary.month,
      actualTokens: check.actual,
      plannedTokens: check.planned,
      ratio: Math.round((check.actual / check.planned) * 100) / 100,
      role,
      kind,
      acknowledgedAt: null,
    }
    const saved = await pauseForAnomaly({ store: handlerOf(ctx)?.store }, alert, now)
    openCircuit(meter, `usage guard paused: ${saved.reason || alert.reason}`)
    return ledger
  }
  return ledger
}

/** Extract cumulative usage from a DSH session snapshot after `afterSeq`. */
export function usageFromSession(session, afterSeq = -Infinity) {
  let events = []
  try {
    events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() || [] : []
  } catch {
    events = []
  }
  const out = emptyCounter()
  for (const e of events) {
    if (!e || (typeof e.seq === 'number' && e.seq <= afterSeq)) continue
    const kind = eventUsageKind(e)
    if (!kind) continue
    const u = normalizeUsage(e.data?.usage)
    if (!u.totalTokens && !u.inputTokens && !u.outputTokens) continue
    out.calls += 1
    out.tokens += u.totalTokens
    out.inputTokens += u.inputTokens
    out.outputTokens += u.outputTokens
    out.cacheReadTokens += u.cacheReadTokens
    out.cacheWriteTokens += u.cacheWriteTokens
    out.byKind ||= {}
    out.byKind[kind] = addCounter(out.byKind[kind], u)
  }
  return out
}

function eventUsageKind(e) {
  if (e?.type === 'compaction/summary') return 'compact'
  if (e?.type !== 'assistant/message') return null
  const content = e.data?.message?.content
  if (!Array.isArray(content)) return 'answer'
  const names = [...new Set(content
    .filter((block) => block?.type === 'tool-call' && typeof block.name === 'string')
    .map((block) => block.name))]
  return names.length ? 'tool:' + names.sort().join('+') : 'answer'
}

/** Turn a subagent session delta into metered calls, one assistant/message at a time. */
export async function sampleAgentUsage(ctx, meter, session, afterSeq, state = {}) {
  // 旁挂调用或别的角色可能已经打开暂停；即使本会话暂时没有新的 usage 事件，
  // 也要中止正在运行的任务，不能在护栏暂停后继续生成。
  const pre = await readBudget(ctx)
  if (pre.guard?.paused) {
    openCircuit(meter, `usage guard paused: ${pre.guard.reason || 'owner confirmation required'}`)
    return state
  }
  let events = []
  try {
    events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() || [] : []
  } catch {
    return state
  }
  for (const e of events) {
    if (!e || typeof e.seq !== 'number' || e.seq <= afterSeq) continue
    const kind = eventUsageKind(e)
    if (!kind) continue
    const key = String(e.seq)
    if (state.seen?.has(key)) continue
    state.seen ||= new Set()
    state.seen.add(key)
    await recordModelUsage(ctx, meter, { role: meter?.role, kind, usage: e.data?.usage })
  }
  return state
}

export async function resolveContextWindow(ctx, provider, model, signal) {
  try {
    const info = await ctx?.llm?.resolveModelInfo?.(provider, model, signal)
    const w = Number(info?.context?.contextWindow ?? info?.contextWindow)
    if (Number.isFinite(w) && w > 0) return Math.floor(w)
  } catch {
    /* fall through to the conservative default */
  }
  return DEFAULT_WINDOW
}

/**
 * 单次请求的动态上下文预算，全部由当前模型窗口按比例推导：
 * 系统/常驻材料/工具预留最多 45%，输出最多 20%，协议余量 10%，其余留给输入材料。
 * 对 32k 窗口约为：输出 6553、协议余量 3276、系统/工具/常驻预留 14745，
 * 留给任务提示词约 8194 tokens（按 9832 字符估算）。
 */
export function dynamicRequestBudget(window, requestedOutput) {
  const w = Number.isFinite(window) && window > 0 ? Math.floor(window) : DEFAULT_WINDOW
  const requested = Math.max(MIN_OUTPUT, Math.floor(Number(requestedOutput) || 8000))
  const overheadTokens = Math.min(16000, Math.floor(w * 0.45))
  const maxOutput = Math.min(requested, Math.max(MIN_OUTPUT, Math.floor(w * 0.2)))
  const safety = Math.floor(w * 0.1)
  const availableInput = Math.max(0, w - maxOutput - safety - overheadTokens)
  return { window: w, maxOutput, availableInput, promptChars: Math.max(0, Math.floor(availableInput * 1.2)) }
}
