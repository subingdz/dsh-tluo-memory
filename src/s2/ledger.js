/**
 * S2 运行台账：本次任务的已执行操作、改动、已关候选与已读原文，随 run 记录持久化。
 *
 * 它不读取也不依赖对话事件或压缩摘要。工具先查台账再执行，重复调用返回已成功的
 * 同一回执；系统提示的动态「范围」段从台账生成进度，因此换模型、压缩上下文或
 * 重建 agent 都不要求模型从对话历史里回忆自己做过什么。
 */
import { createHash } from 'node:crypto'

export const LEDGER_VERSION = 1
const MAX_RECEIPTS = 200
const MAX_READS = 100
const MAX_CURSORS = 100
const MAX_CHANGED = 200
const MAX_CLOSED = 200
export const SOURCE_PAGE_CHARS = 6000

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
    updatedAt: 0,
  }
}

function plainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

/** 把旧记录、半截记录或内存态归一成完整台账；不信任反序列化出来的形状。 */
export function normalizeLedger(raw, meta = {}) {
  const src = plainObject(raw)
  const base = emptyLedger(meta)
  return {
    ...base,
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
 * 读改写台账的唯一入口。有 runId 时存进 runs 表锁内；持久化失败仍保留内存态，
 * 不让已经成功的业务写入因为审计台账故障而被报告成失败（下一次仍需人工核对）。
 * mutator 只改传入对象；返回 {value} 可把派生结果交给调用方。
 */
export async function mutateLedger(store, state, mutator) {
  const meta = {
    runId: state?.runId || '',
    taskSessionId: state?.taskSessionId || '',
    role: state?.role || '',
  }
  let value
  const apply = (raw) => {
    const next = normalizeLedger(raw ?? state?.ledger, meta)
    value = mutator(next, state)
    next.updatedAt = Date.now()
    if (next.changedMemories && typeof next.changedMemories === 'object') trimOldest(next.changedMemories, MAX_CHANGED)
    if (next.closedCandidates && typeof next.closedCandidates === 'object') trimOldest(next.closedCandidates, MAX_CLOSED)
    if (next.receipts && typeof next.receipts === 'object') trimOldest(next.receipts, MAX_RECEIPTS)
    if (next.sourceReads && typeof next.sourceReads === 'object') trimOldest(next.sourceReads, MAX_READS)
    if (next.sourceCursors && typeof next.sourceCursors === 'object') trimOldest(next.sourceCursors, MAX_CURSORS)
    return next
  }
  const runId = meta.runId
  let next
  if (runId && store && typeof store.updateRunLedger === 'function') {
    try {
      next = await store.updateRunLedger(runId, (raw) => apply(raw))
    } catch (err) {
      if (state) state.ledgerPersistError = String(err?.message || err)
    }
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
  const receipts = Object.keys(l.receipts).length
  if (receipts) lines.push(`- 已成功执行工具操作 ${receipts} 次（重复同一调用会直接返回原回执，不会再次写库）`)
  return lines.join('\n')
}

export function receiptFor(state, key) {
  return ledgerOf(state).receipts[key] || null
}

export function cloneReceiptResult(result) {
  return clone(result)
}
