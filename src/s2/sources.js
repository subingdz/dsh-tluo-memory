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
 * 供 runner 使用的同步视图：从 ctx 现状收集工作区与会话。
 *
 * 2026-12-13 改成**含历史会话**（用户裁定：timer 的清单要含历史，但归档过的不要扫）：
 *  - 清单走 `ctx.sessionQuery.listSessions()`（持久化 + 活会话的并集）；
 *  - 过滤四刀：`origin=subagent`、`delegationDepth>0`、插件自己的 task 会话、**已归档**；
 *  - 历史会话顺带取 `sessionPersistence.stat(id)` 的 revision 与 eventCount：
 *    `eventCount=0` 的空壳直接跳过；revision 交给 runner 做"没变就不重读"的判据（ARCHITECTURE §3）。
 *
 * 这里绝不能再把所有异常都吞成空数组——S2 的三个触发器正是靠它判断"有没有活"，
 * 一旦静默返回 []，整条主流程会永远空转且日志里一个字都没有（详见 ARCHITECTURE 11.6
 * 记的那次线上故障）。所以失败时把原因写进 lastCollectError，由 tick 系列上报。
 */
export async function collectWorkspaces(ctx, sink) {
  const out = []
  try {
    const rows = await listAllSessions(ctx)
    if (!rows.length) {
      if (sink) sink.lastCollectError = 'session list unavailable'
      return out
    }
    const archived = archivedSessionIds(ctx)
    const openPaths = openWorkspacePaths(ctx)
    for (const rec of rows) {
      const h = rec?.header
      if (!h || !h.id) continue
      if (h.origin === 'subagent') continue
      if (typeof h.delegationDepth === 'number' && h.delegationDepth > 0) continue
      // 同 groupByWorkspace：整理 agent 的任务会话不进候选池。
      if (isTaskSessionId(h.id)) continue
      // 归档 = 从列表隐藏，不是删除；按用户裁定不扫。
      if (archived.has(String(h.id))) continue
      // 工作区已关闭（不在 workspaceRegistry 里）→ 不扫。2026-12-13 补：
      // 之前把已关闭工作区的历史会话也算进来，和面板数字对不上。
      if (openPaths && !openPaths.has(normalizePath(h.cwd))) continue

      let revision = null
      let eventCount
      if (!rec.live) {
        const snap = await persistenceStat(ctx, h.id)
        if (snap) {
          eventCount = typeof snap.eventCount === 'number' ? snap.eventCount : undefined
          // 空壳会话（建了但一条事件没写）没有可整理的内容，直接跳过。
          if (eventCount !== undefined && eventCount <= 0) continue
          if (snap.revision !== undefined && snap.revision !== null) revision = String(snap.revision)
        }
        // 空白会话（只有配置事件、从未出现 turn/start）面板也不显示，不扫。
        // 判据用 DSH 自己的 `sessionListMetadata` 投影，不自己猜。
        const blank = await isBlankSession(ctx, h.id)
        if (blank === true) continue
      }

      const cwd = h.cwd || ''
      let ws = out.find((w) => w.cwd === cwd)
      if (!ws) {
        ws = { cwd, sessions: [] }
        out.push(ws)
      }
      ws.sessions.push({
        sessionId: h.id,
        cwd,
        live: !!rec.live,
        persisted: !!rec.persisted,
        revision,
        eventCount,
        createdAt: h.createdAt || 0,
      })
    }
    if (sink) sink.lastCollectError = null
  } catch (err) {
    // 记下真实原因（典型是 `cannot get property "sessions" without inject`），
    // 而不是让 S2 假装"没有工作区"。
    if (sink) sink.lastCollectError = String(err?.message || err).slice(0, 300)
  }
  return out
}

/** 归档会话 id 集合。取不到就当空集（宁可多扫，不要因为读不到注册表就整体静默）。 */
function archivedSessionIds(ctx) {
  try {
    const reg = ctx.get?.('workspaceRegistry')
    const ids = reg?.archivedSessionIds
    return new Set(Array.from(ids || [], (x) => String(x)))
  } catch {
    return new Set()
  }
}

/** 路径归一：去尾部分隔符、统一小写（Windows 路径大小写不敏感）。 */
export function normalizePath(p) {
  return String(p || '')
    .replace(/[\\/]+$/, '')
    .toLowerCase()
}

/**
 * 当前打开的工作区路径集合。取不到返回 null（此时不过滤，宁可多扫）。
 * `workspaceRegistry.list()` 返回按注册顺序排列的 Workspace 实体，实体上带 `path`。
 */
export function openWorkspacePaths(ctx) {
  try {
    const reg = ctx.get?.('workspaceRegistry')
    if (!reg || typeof reg.list !== 'function') return null
    const paths = new Set()
    for (const w of reg.list()) {
      if (w && w.path) paths.add(normalizePath(w.path))
    }
    return paths.size > 0 ? paths : null
  } catch {
    return null
  }
}

/**
 * 会话是不是"空白会话"——建了但从未出现 `turn/start`。
 *
 * 判据直接借 DSH 的 `sessionListMetadata` 投影（面板隐藏 blank 会话用的就是它），
 * 不自己解析会话文件。拿不到投影就返回 null，调用方按"不跳过"处理。
 */
async function isBlankSession(ctx, sessionId) {
  try {
    const q = ctx.get?.('sessionQuery')
    if (!q || typeof q.observeSession !== 'function') return null
    const lease = await q.observeSession(sessionId, { projectionMode: 'all' })
    try {
      const meta = lease?.projections?.sessionListMetadata
      if (meta && typeof meta.blank === 'boolean') return meta.blank
      return null
    } finally {
      try {
        lease?.[Symbol.dispose]?.()
      } catch {
        /* 释放失败不影响结果 */
      }
    }
  } catch {
    return null
  }
}

async function persistenceStat(ctx, sessionId) {
  try {
    const p = ctx.get?.('sessionPersistence')
    if (!p || typeof p.stat !== 'function') return null
    return await p.stat(sessionId)
  } catch {
    return null
  }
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
