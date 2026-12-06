/**
 * S2 的数据来源：工作区与会话清单、单会话的原料读取。
 *
 * 三条依据（都在 ARCHITECTURE 里记过）：
 *  - `ctx.sessionQuery.listSessions()` 是"统一、活优先"的会话清单，含已关闭的历史会话；
 *  - `ctx.sessions.list()` 只有活着的，不能用来做全量扫；
 *  - 会话归属工作区的判据是 `header.cwd`（会话本身不带 workspaceId）。
 */
import { isTaskSessionId } from './mid.js'

/** 从 ctx 拿会话清单。拿不到返回空表，绝不抛。 */
export function listAllSessions(ctx, signal) {
  const out = []
  try {
    const q = ctx.get?.('sessionQuery')
    if (q && typeof q.listSessions === 'function') {
      // listSessions 是同步返回 Promise 的抽象方法；这里不 await，交给调用方。
      return Promise.resolve(q.listSessions(signal)).then((rows) => (Array.isArray(rows) ? rows : []))
    }
  } catch {
    /* fall through */
  }
  try {
    for (const s of ctx.sessions?.list?.() || []) {
      out.push({ header: s.header ?? { id: s.id, cwd: s.header?.cwd }, live: true, persisted: false })
    }
  } catch {
    /* ignore */
  }
  return Promise.resolve(out)
}

/** 读一个会话的原始事件（活会话优先走内存，历史会话走持久化）。 */
export async function readSessionEvents(ctx, sessionId, signal) {
  // 活的优先：内存里已经是完整日志。
  try {
    const live = ctx.sessions?.get?.(sessionId)
    if (live) return { header: live.header, events: live.snapshotEvents(0) || [], live: true }
  } catch {
    /* fall through */
  }
  try {
    const q = ctx.get?.('sessionQuery')
    if (q && typeof q.readSession === 'function') {
      const snap = await q.readSession(sessionId, signal)
      return { header: snap.session, events: snap.events || [], live: false }
    }
  } catch {
    /* fall through */
  }
  try {
    const p = ctx.get?.('sessionPersistence')
    if (p && typeof p.list === 'function') {
      const handle = await p.open(sessionId, 'read')
      try {
        const snap = handle.read?.(0, handle.stat?.()?.eventCount ?? 0)
        return { header: snap?.header, events: snap?.events || [], live: false }
      } finally {
        await handle.close?.()
      }
    }
  } catch {
    /* ignore */
  }
  return { header: undefined, events: [], live: false }
}

/**
 * 把会话清单按 cwd 归组。跳过子代理会话（它们不是用户的决策记录），
 * 与 ①② 的 `isSubagentSession` 保持同一判据。
 */
export function groupByWorkspace(records) {
  const map = new Map()
  for (const rec of records) {
    const h = rec?.header
    if (!h) continue
    if (h.origin === 'subagent') continue
    if (typeof h.delegationDepth === 'number' && h.delegationDepth > 0) continue
    // 整理 agent 自己的任务会话不是用户的决策记录，不参与整理（理由见 triggers.js）。
    if (isTaskSessionId(h.id)) continue
    const cwd = h.cwd || ''
    if (!map.has(cwd)) map.set(cwd, [])
    map.get(cwd).push({
      sessionId: h.id,
      cwd,
      live: !!rec.live,
      persisted: !!rec.persisted,
      createdAt: h.createdAt || 0,
    })
  }
  return map
}

/**
 * 供 runner 使用的同步视图：从 ctx 现状收集工作区与会话（能拿多少拿多少，不 await）。
 *
 * 这里绝不能再把所有异常都吞成空数组——S2 的三个触发器正是靠它判断"有没有活"，
 * 一旦静默返回 []，整条主流程会永远空转且日志里一个字都没有（详见 ARCHITECTURE 11.6
 * 记的那次线上故障）。所以失败时把原因写进 lastCollectError，由 tick 系列上报。
 */
export function collectWorkspaces(ctx, sink) {
  const out = []
  try {
    const sessions = ctx.sessions
    const list = typeof sessions?.list === 'function' ? sessions.list() : null
    if (!list) {
      if (sink) sink.lastCollectError = 'sessions.list unavailable'
      return out
    }
    for (const s of list) {
      const h = s.header
      if (!h || h.origin === 'subagent') continue
      if (typeof h.delegationDepth === 'number' && h.delegationDepth > 0) continue
      // 同 groupByWorkspace：整理 agent 的任务会话不进候选池。
      if (isTaskSessionId(h.id)) continue
      const cwd = h.cwd || ''
      let ws = out.find((w) => w.cwd === cwd)
      if (!ws) {
        ws = { cwd, sessions: [] }
        out.push(ws)
      }
      ws.sessions.push({ sessionId: h.id, cwd, live: true, createdAt: h.createdAt || 0 })
    }
    if (sink) sink.lastCollectError = null
  } catch (err) {
    // 记下真实原因（典型是 `cannot get property "sessions" without inject`），
    // 而不是让 S2 假装"没有工作区"。
    if (sink) sink.lastCollectError = String(err?.message || err).slice(0, 300)
  }
  return out
}

/** 积压工作区：pending 候选超过阈值的。 */
export function backlogWorkspaces({ store, threshold }) {
  const counts = new Map()
  for (const [, c] of store.candidates.entries()) {
    if (c.stage !== 'pending') continue
    const k = c.cwd || ''
    counts.set(k, (counts.get(k) || 0) + 1)
  }
  const out = []
  for (const [cwd, n] of counts) if (n >= threshold) out.push({ cwd, pending: n })
  out.sort((a, b) => b.pending - a.pending)
  return out
}

/** 读一个会话的原料（供审查环节用）。返回已按轮切好的块。 */
export async function scanOneSession(ctx, sessionId, signal) {
  const { header, events } = await readSessionEvents(ctx, sessionId, signal)
  return { header, events }
}
