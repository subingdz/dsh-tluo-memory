/**
 * S2 运行台账：本次任务的已执行操作、改动、已关候选与已读原文，随 run 记录持久化。
 *
 * 它不读取也不依赖对话事件或压缩摘要。工具先查台账再执行，重复调用返回已成功的
 * 同一回执；系统提示的动态「范围」段从台账生成进度，因此换模型、压缩上下文或
 * 重建 agent 都不要求模型从对话历史里回忆自己做过什么。
 */
import { createHash } from 'node:crypto'

export const LEDGER_VERSION = 2
const MAX_RECEIPTS = 200
const MAX_READS = 100
const MAX_CURSORS = 100
const MAX_CHANGED = 200
const MAX_CLOSED = 200
export const SOURCE_PAGE_CHARS = 6000
const USAGE_FIELDS = ['calls', 'tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/** 有副作用、成功回执可安全重放的工具。只读检索与终态 report 不在此列。 */
export const LEDGER_MUTATIONS = new Set([
  'memory_save',
  'memory_merge',
  'memory_split',
  'memory_question',
  'memory_forget',
  'memory_confirm',
  'memory_dismiss',
  'memory_close_candidate',
  'memory_b_plan',
  'memory_feedback',
])

export function emptyLedger({ runId = '', taskSessionId = '', role = '' } = {}) {
  return {
    version: LEDGER_VERSION,
    runId: String(runId || ''),
    taskSessionId: String(taskSessionId || ''),
    role: String(role || ''),
    phase: 'working',
    report: null,
    changes: 0,
    closed: 0,
    changedMemories: {},
    closedCandidates: {},
    receipts: {},
    sourceReads: {},
    sourceCursors: {},
    /** B4 台账 v2：跨 attempt 累计用量；空台账全 0。 */
    usage: meterToLedgerUsage(null),
    /** B4 台账 v2：未决/待核对副作用意图（键 = receiptKey）。 */
    intents: {},
    updatedAt: 0,
  }
}

function plainObject(v) {
  return isPlainObject(v) ? v : {}
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function nonNegInt(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * 把一个 meter / ledger.usage 快照规范成台账 usage 形状（纯函数，不改入参）。
 * 旧 meter 带 byKind 时按同口径保留（每个分桶也只保留 6 个非负整数字段）。
 * `finishReportedRun` 也用它把 ledger.usage 转成 run.usage。
 */
export function meterToLedgerUsage(usage) {
  const src = isPlainObject(usage) ? usage : {}
  const out = {}
  for (const field of USAGE_FIELDS) out[field] = nonNegInt(src[field])
  if (isPlainObject(src.byKind)) {
    const byKind = {}
    for (const [kind, raw] of Object.entries(src.byKind)) {
      if (!isPlainObject(raw)) continue
      const row = {}
      for (const field of USAGE_FIELDS) row[field] = nonNegInt(raw[field])
      byKind[String(kind)] = row
    }
    out.byKind = byKind
  }
  return out
}

/** 纯函数：把一次 meter 增量累加到 base 用量上，返回新的 ledger.usage。 */
export function accumulateLedgerUsage(base, delta) {
  const out = meterToLedgerUsage(base)
  const add = meterToLedgerUsage(delta)
  for (const field of USAGE_FIELDS) out[field] += add[field]
  if (out.byKind || add.byKind) {
    const byKind = { ...(out.byKind || {}) }
    for (const [kind, row] of Object.entries(add.byKind || {})) {
      const prev = meterToLedgerUsage(byKind[kind])
      for (const field of USAGE_FIELDS) prev[field] += row[field]
      byKind[kind] = prev
    }
    out.byKind = byKind
  }
  return out
}

/** 把旧记录、半截记录或内存态归一成完整台账；不信任反序列化出来的形状。 */
export function normalizeLedger(raw, meta = {}) {
  const src = plainObject(raw)
  const base = emptyLedger(meta)
  return {
    ...base,
    // v1 只缺 usage/intents；统一读作当前版本（v2），未知/畸形版本也按当前结构容错。
    version: LEDGER_VERSION,
    runId: String(src.runId ?? base.runId),
    // 旧版本在 ensure() 生成任务会话 id 之前就写入了空串；内存态已有真实 id 时
    // 用元数据补正，避免持久化后的台账永远丢失所属任务会话。
    taskSessionId: String(src.taskSessionId || base.taskSessionId || ''),
    role: String(src.role ?? base.role),
    phase: src.phase === 'reported' ? 'reported' : 'working',
    report:
      src.report && typeof src.report === 'object'
        ? {
            summary: String(src.report.summary || ''),
            skipped: String(src.report.skipped || ''),
            at: Number(src.report.at) || 0,
          }
        : null,
    changes: Math.max(0, Math.floor(Number(src.changes) || 0)),
    closed: Math.max(0, Math.floor(Number(src.closed) || 0)),
    changedMemories: { ...plainObject(src.changedMemories) },
    closedCandidates: { ...plainObject(src.closedCandidates) },
    receipts: { ...plainObject(src.receipts) },
    sourceReads: { ...plainObject(src.sourceReads) },
    sourceCursors: { ...plainObject(src.sourceCursors) },
    usage: meterToLedgerUsage(src.usage),
    intents: { ...plainObject(src.intents) },
    updatedAt: Number(src.updatedAt) || 0,
  }
}

/** 键排序后的稳定序列化，用于把一次工具调用的参数压成回执键。 */
export function canonicalArgs(args) {
  const seen = new WeakSet()
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return v
    if (seen.has(v)) return null
    seen.add(v)
    if (Array.isArray(v)) return v.map(walk)
    const out = {}
    for (const k of Object.keys(v).sort()) {
      if (v[k] !== undefined) out[k] = walk(v[k])
    }
    return out
  }
  return JSON.stringify(walk(args ?? {}))
}

/** 一次工具操作在当前 run 内的幂等键。同一参数在复盘时重试会命中同一键。 */
export function receiptKey(tool, args) {
  return createHash('sha256').update(String(tool) + '\n' + canonicalArgs(args)).digest('hex')
}

/** 固定原文区间的读取键：区间在事件日志中不可变，读过就无需再灌一遍。 */
export function sourceReadKey(sessionId, seqStart, seqEnd) {
  return createHash('sha256').update(`${sessionId}\0${seqStart}\0${seqEnd}`).digest('hex')
}

/** 分页游标绑定到固定区间与页序号；游标是否有效只认当前 run 台账。 */
export function sourcePageCursor(sessionId, seqStart, seqEnd, pageIndex) {
  return 'src:' + sourceReadKey(sessionId, seqStart, seqEnd).slice(0, 16) + ':' + (Number(pageIndex) || 0)
}

function trimOldest(map, max) {
  const keys = Object.keys(map)
  if (keys.length <= max) return
  for (const k of keys.slice(0, keys.length - max)) delete map[k]
}

function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v))
}

/**
 * 读改写台账的唯一入口。有 runId 时存进 runs 表锁内。
 *
 * 默认（无 options）保持旧语义：持久化失败仍保留内存态，不让已经成功的业务写入
 * 因为审计台账故障而被报告成失败（下一次仍需人工核对）。mutator 只改传入对象；
 * 返回 {value} 可把派生结果交给调用方。
 *
 * options:
 * - `fencedAttempt`：给出时经 `store.updateRunLedgerForAttempt(runId, attempt, fn)`
 *   做租约 fencing；旧 attempt 的写会被拒（STALE_ATTEMPT）。缺少该方法时绝不退回
 *   无 fencing 的旧写入口（按持久化失败处理）。
 * - `strict`：true 时持久化失败（含无 run/无 store/方法缺失）必须 throw，不静默保留内存态。
 * - `trim`：默认不裁剪；仅 true 时裁剪 receipts/sourceReads/sourceCursors/
 *   changedMemories/closedCandidates。intents 永不裁剪。
 */
export async function mutateLedger(store, state, mutator, options = {}) {
  const meta = {
    runId: state?.runId || '',
    taskSessionId: state?.taskSessionId || '',
    role: state?.role || '',
  }
  const opts = isPlainObject(options) ? options : {}
  const strict = opts.strict === true
  const doTrim = opts.trim === true
  const fencedAttempt = opts.fencedAttempt
  const fenced = fencedAttempt !== undefined && fencedAttempt !== null
  let value
  const apply = (raw) => {
    const next = normalizeLedger(raw ?? state?.ledger, meta)
    value = mutator(next, state)
    next.updatedAt = Date.now()
    if (doTrim) {
      if (next.changedMemories && typeof next.changedMemories === 'object') trimOldest(next.changedMemories, MAX_CHANGED)
      if (next.closedCandidates && typeof next.closedCandidates === 'object') trimOldest(next.closedCandidates, MAX_CLOSED)
      if (next.receipts && typeof next.receipts === 'object') trimOldest(next.receipts, MAX_RECEIPTS)
      if (next.sourceReads && typeof next.sourceReads === 'object') trimOldest(next.sourceReads, MAX_READS)
      if (next.sourceCursors && typeof next.sourceCursors === 'object') trimOldest(next.sourceCursors, MAX_CURSORS)
    }
    return next
  }
  const persistError = (message, code) => {
    const err = new Error(message)
    if (code) err.code = code
    return err
  }
  const runId = meta.runId
  let next
  if (fenced && runId && store && typeof store.updateRunLedgerForAttempt === 'function') {
    try {
      next = await store.updateRunLedgerForAttempt(runId, fencedAttempt, (raw) => apply(raw))
      if (next == null) {
        const err = persistError(`run ledger persistence failed: run ${runId} not found`, 'LEDGER_NOT_PERSISTED')
        if (strict) throw err
        if (state) state.ledgerPersistError = String(err.message)
        next = undefined
      }
    } catch (err) {
      if (strict) throw err
      if (state) state.ledgerPersistError = String(err?.message || err)
      next = undefined
    }
  } else if (fenced) {
    // 要求 fenced 写却没有可用的 runId/store/方法：不能静默退回无 fencing 的旧入口，
    // 否则旧 attempt 的异步回调仍可能污染新 attempt 的台账。
    const err = persistError(
      runId
        ? 'run ledger persistence failed: store.updateRunLedgerForAttempt is unavailable'
        : 'run ledger persistence failed: runId is missing',
      'LEDGER_FENCE_UNAVAILABLE',
    )
    if (strict) throw err
    if (state) state.ledgerPersistError = String(err.message)
  } else if (runId && store && typeof store.updateRunLedger === 'function') {
    try {
      next = await store.updateRunLedger(runId, (raw) => apply(raw))
      if (next == null) {
        const err = persistError(`run ledger persistence failed: run ${runId} not found`, 'LEDGER_NOT_PERSISTED')
        if (strict) throw err
        if (state) state.ledgerPersistError = String(err.message)
        next = undefined
      }
    } catch (err) {
      if (strict) throw err
      if (state) state.ledgerPersistError = String(err?.message || err)
      next = undefined
    }
  } else if (strict) {
    throw persistError(
      runId
        ? 'run ledger persistence failed: store.updateRunLedger is unavailable'
        : 'run ledger persistence failed: runId is missing',
      'LEDGER_NOT_PERSISTED',
    )
  }
  if (!next) next = apply(state?.ledger)
  if (state) state.ledger = next
  return { ledger: next, value }
}

/** 只读快照：不要改返回值，它是存储边界的克隆。 */
export function ledgerOf(state) {
  return normalizeLedger(state?.ledger, {
    runId: state?.runId || '',
    taskSessionId: state?.taskSessionId || '',
    role: state?.role || '',
  })
}

/** 供 scopeText 用的紧凑进度文本。台账是事实，对话摘要不是。 */
export function ledgerText(state) {
  const l = ledgerOf(state)
  const lines = []
  if (l.phase === 'reported') {
    lines.push(`- 状态：已收尾（${l.report?.summary || '无摘要'}）`)
  } else {
    lines.push(`- 状态：整理中；已记改动 ${l.changes} 处，已关候选 ${l.closed} 条`)
  }
  const runId = l.runId || state?.runId || ''
  const rawAttempt = Number(state?.attempt ?? state?.resume?.lease?.attempt ?? state?.resume?.attempts)
  const attempt = Number.isFinite(rawAttempt) && rawAttempt > 0 ? Math.floor(rawAttempt) : 0
  if (runId || attempt) {
    const bits = []
    if (runId) bits.push(`runId=${runId}`)
    if (attempt) bits.push(`第 ${attempt} 次尝试`)
    lines.push(`- 运行：${bits.join('，')}`)
  }
  if (l.usage.calls || l.usage.tokens) {
    lines.push(`- 累计花费：模型调用 ${l.usage.calls} 次，tokens ${l.usage.tokens}`)
  }
  const closed = Object.values(l.closedCandidates).map((c) => c?.alias).filter(Boolean)
  if (closed.length) lines.push(`- 已关候选：${closed.slice(-20).join('、')}${closed.length > 20 ? ' …' : ''}`)
  const pending = Array.isArray(state?.pending) ? state.pending : []
  const open = pending.filter((c) => c && !l.closedCandidates[c.id])
  if (open.length) {
    const shown = open.slice(0, 20).map((c) => {
      const label = String(c.alias || c.id)
      const topic = String(c.topic || c.summary || '').replace(/\s+/g, ' ').trim().slice(0, 60)
      return topic ? `${label}（${topic}）` : label
    })
    lines.push(`- 尚未关闭的候选：${shown.join('、')}${open.length > 20 ? ` 等 ${open.length} 条` : ''}`)
  } else if (pending.length) {
    lines.push('- 本次候选已全部关闭')
  }
  const changed = Object.keys(l.changedMemories)
  if (changed.length) lines.push(`- 已改记忆：${changed.slice(-20).join('、')}${changed.length > 20 ? ' …' : ''}`)
  const reads = Object.values(l.sourceReads)
  if (reads.length) lines.push(`- 已读原文 ${reads.length} 段（本任务内不要重复回读同一段）`)
  const nextCursors = nextSourceCursors(l)
  if (nextCursors.length) {
    const parts = nextCursors
      .slice(0, 8)
      .map((c) => `${c.sessionId} seq ${c.seqStart}–${c.seqEnd} 下一页 ${c.next}`)
    lines.push(`- 原文续读 cursor：${parts.join('；')}${nextCursors.length > 8 ? ` 等 ${nextCursors.length} 段` : ''}`)
  }
  const intents = Object.entries(l.intents)
  if (intents.length) {
    const items = intents.slice(0, 20).map(([, raw]) => {
      const it = isPlainObject(raw) ? raw : {}
      const tool = String(it.tool || '未知工具')
      const at = formatLedgerTime(it.at)
      const attemptText = Number.isFinite(Number(it.attempt)) && Number(it.attempt) > 0 ? `，第 ${Math.floor(Number(it.attempt))} 次尝试` : ''
      const stateText = it.state ? `，状态 ${String(it.state)}` : ''
      return `${tool}（${at}${attemptText}${stateText}）`
    })
    lines.push(`- 待核对写操作 ${intents.length} 项（核对完成前不要重复执行）：${items.join('、')}${intents.length > 20 ? ' …' : ''}`)
  }
  const receipts = Object.keys(l.receipts).length
  if (receipts) lines.push(`- 已成功执行工具操作 ${receipts} 次（重复同一调用会直接返回原回执，不会再次写库）`)
  return lines.join('\n')
}

function formatLedgerTime(ms) {
  const n = Number(ms)
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : '时间未知'
}

/**
 * 从 sourceCursors 推导每段“已开始但尚未返回完”的下一页 cursor。
 * 旧/畸形结构给不出时返回空数组，ledgerText 保持原有进度句即可。
 */
function nextSourceCursors(ledger) {
  const groups = new Map()
  for (const raw of Object.values(ledger.sourceCursors)) {
    if (!isPlainObject(raw)) continue
    const sessionId = raw.sessionId
    const seqStart = Number(raw.seqStart)
    const seqEnd = Number(raw.seqEnd)
    const page = Number(raw.page)
    const pages = Number(raw.pages)
    if (!sessionId || !Number.isFinite(seqStart) || !Number.isFinite(seqEnd)) continue
    if (!Number.isFinite(page) || !Number.isFinite(pages) || pages < 1 || page < 0) continue
    const gkey = `${sessionId}\u0000${seqStart}\u0000${seqEnd}`
    let group = groups.get(gkey)
    if (!group) {
      group = { sessionId, seqStart, seqEnd, pages: Math.floor(pages), cursors: new Map() }
      groups.set(gkey, group)
    }
    group.pages = Math.max(group.pages, Math.floor(pages))
    group.cursors.set(Math.floor(page), Boolean(raw.servedAt))
  }
  const out = []
  for (const g of groups.values()) {
    if (ledger.sourceReads[sourceReadKey(g.sessionId, g.seqStart, g.seqEnd)]) continue
    for (let page = 0; page < g.pages; page++) {
      if (!g.cursors.has(page)) continue
      if (g.cursors.get(page)) continue
      out.push({
        sessionId: g.sessionId,
        seqStart: g.seqStart,
        seqEnd: g.seqEnd,
        next: sourcePageCursor(g.sessionId, g.seqStart, g.seqEnd, page),
      })
      break
    }
  }
  return out
}

export function receiptFor(state, key) {
  return ledgerOf(state).receipts[key] || null
}

export function cloneReceiptResult(result) {
  return clone(result)
}
