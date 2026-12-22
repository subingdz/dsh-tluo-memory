/**
 * S2 的花费与上下文护栏。
 *
 * 两类预算不是同一件事：
 *  - 单次请求的上下文预算由当前路由模型的 contextWindow 动态推导，决定这一轮
 *    最多能装多少材料、能留多少输出；模型换了，预算跟着换。
 *  - 单任务 / 每日累计 token 上限是固定配置的安全阀，跨多次模型调用累计，
 *    防止一次任务或一整天反复调用把配额烧穿。
 *
 * 用量口径与 DSH assistant/message.usage 一致：totalTokens 若由上游给出就直接用，
 * 否则按 inputTokens + outputTokens + cacheReadTokens 求和（缓存读也计入花费）。
 */

const CONTEXT = new WeakMap()
const DEFAULT_WINDOW = 32768
const HARD_MIN_OUTPUT = 512

export function localDayKey(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function normalizeUsage(u) {
  const inputTokens = num(u?.inputTokens)
  const outputTokens = num(u?.outputTokens)
  const cacheReadTokens = num(u?.cacheReadTokens)
  const explicit = num(u?.totalTokens)
  const totalTokens = explicit || inputTokens + outputTokens + cacheReadTokens
  return { inputTokens, outputTokens, cacheReadTokens, totalTokens }
}

export function emptyCounter() {
  return { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
}

export function addCounter(base, usage) {
  const c = { ...emptyCounter(), ...(base || {}) }
  const u = normalizeUsage(usage)
  c.calls += 1
  c.tokens += u.totalTokens
  c.inputTokens += u.inputTokens
  c.outputTokens += u.outputTokens
  c.cacheReadTokens += u.cacheReadTokens
  return c
}

export function budgetLimits(config = {}) {
  const pos = (v, fallback) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
  }
  return {
    taskTokens: pos(config.s2TaskTokenBudget, 500000),
    dailyTokens: pos(config.s2DailyTokenBudget, 10000000),
    taskCalls: pos(config.s2TaskMaxCalls, 24),
    backoffBaseMs: pos(config.s2AutoBackoffBaseMs, 300000),
    circuitThreshold: pos(config.s2AutoCircuitThreshold, 3),
    circuitOpenMs: pos(config.s2AutoCircuitOpenMs, 21600000),
  }
}

export function usageSummary(state, config = {}, now = Date.now()) {
  const limits = budgetLimits(config)
  const u = state?.usage
  const sameDay = u && u.day === localDayKey(now)
  const total = sameDay ? { ...emptyCounter(), ...(u.total || {}) } : emptyCounter()
  return {
    day: localDayKey(now),
    ...total,
    limits,
    remainingTokens: Math.max(0, limits.dailyTokens - total.tokens),
    exhausted: total.tokens >= limits.dailyTokens,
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

function handlerOf(ctx, fallback = {}) {
  if (ctx && typeof ctx === 'object') {
    const h = CONTEXT.get(ctx)
    if (h) return h
  }
  return undefined
}

export async function readBudget(ctx, fallback = {}) {
  const h = handlerOf(ctx) || fallback
  const config = h.config || {}
  let state = {}
  try {
    state = typeof h.store?.getS2State === 'function' ? h.store.getS2State() : {}
  } catch {
    state = {}
  }
  return usageSummary(state, config)
}

export function beginTask(ctx, { role, controller = null } = {}) {
  const h = handlerOf(ctx)
  const config = h?.config || {}
  const limits = budgetLimits(config)
  const meter = {
    role,
    tokens: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    limits,
    exceeded: null,
    abortedReason: null,
    controller,
  }
  return meter
}

export function meterUsage(meter) {
  if (!meter) return { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
  return {
    calls: meter.calls,
    tokens: meter.tokens,
    inputTokens: meter.inputTokens,
    outputTokens: meter.outputTokens,
    cacheReadTokens: meter.cacheReadTokens,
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

/**
 * Record one completed model call. `meter` is present for calls made inside an S2
 * task; hook calls pass null so they only contribute to the daily ledger.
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
    if (meter.calls > meter.limits.taskCalls) {
      openCircuit(meter, `task call limit reached (${meter.limits.taskCalls})`)
    } else if (meter.tokens >= meter.limits.taskTokens) {
      openCircuit(meter, `task token budget reached (${meter.limits.taskTokens})`)
    }
  }
  const h = handlerOf(ctx)
  let ledger = null
  if (h?.store && typeof h.store.recordUsage === 'function') {
    try {
      ledger = await h.store.recordUsage({
        day: localDayKey(now),
        role: role || 'unknown',
        kind: kind || 'unknown',
        usage: u,
        now,
      })
    } catch {
      /* usage accounting must never make the model call itself fail */
    }
  }
  const total = ledger?.total?.tokens
  if (meter && Number.isFinite(total) && total >= meter.limits.dailyTokens) {
    openCircuit(meter, `daily token budget reached (${meter.limits.dailyTokens})`)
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
    if (e.type !== 'assistant/message') continue
    const u = normalizeUsage(e.data?.usage)
    if (!u.totalTokens && !u.inputTokens && !u.outputTokens) continue
    out.calls += 1
    out.tokens += u.totalTokens
    out.inputTokens += u.inputTokens
    out.outputTokens += u.outputTokens
    out.cacheReadTokens += u.cacheReadTokens
  }
  return out
}

/** Turn a subagent session delta into metered calls, one assistant/message at a time. */
export async function sampleAgentUsage(ctx, meter, session, afterSeq, state = {}) {
  let events = []
  try {
    events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() || [] : []
  } catch {
    return state
  }
  for (const e of events) {
    if (!e || typeof e.seq !== 'number' || e.seq <= afterSeq) continue
    if (e.type !== 'assistant/message') continue
    const key = String(e.seq)
    if (state.seen?.has(key)) continue
    state.seen ||= new Set()
    state.seen.add(key)
    await recordModelUsage(ctx, meter, { role: meter?.role, kind: 'agent', usage: e.data?.usage })
  }
  return state
}

export async function resolveContextWindow(ctx, provider, model, signal) {
  try {
    const info = await ctx?.llm?.resolveModelInfo?.(provider, model, signal)
    const w = Number(info?.context?.contextWindow ?? info?.contextWindow)
    if (Number.isFinite(w) && w > 0) return Math.floor(w)
  } catch {
    /* fall through to the documented default */
  }
  return DEFAULT_WINDOW
}

export function dynamicRequestBudget(window, requestedOutput, safetyTokens = 1024) {
  const w = Number.isFinite(window) && window > 0 ? Math.floor(window) : DEFAULT_WINDOW
  const requested = Math.max(HARD_MIN_OUTPUT, Math.floor(Number(requestedOutput) || 8000))
  // The request also carries a substantial system prompt (resident memories,
  // role rules, tool schemas). Reserve up to 45% of the window for it instead
  // of pretending only the material/user text occupies the input.
  const overheadTokens = Math.min(16000, Math.floor(w * 0.45))
  // Keep output to 20% of the window. A 32k window previously asked for 32k
  // output; that alone could never fit and made every following step overflow.
  const maxOutput = Math.min(requested, Math.max(HARD_MIN_OUTPUT, Math.floor(w * 0.2)))
  const safety = Math.min(Math.max(0, Math.floor(Number(safetyTokens) || 0)), Math.floor(w * 0.1))
  const availableInput = Math.max(0, w - maxOutput - safety - overheadTokens)
  return { window: w, maxOutput, availableInput, promptChars: Math.max(1200, Math.floor(availableInput * 1.2)) }
}
