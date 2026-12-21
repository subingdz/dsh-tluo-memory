/**
 * S2 的数据来源：工作区与会话清单、单会话的原料读取。
 *
 * 三条依据（都在 ARCHITECTURE 里记过）：
 *  - `ctx.sessionQuery.listSessions()` 是"统一、活优先"的会话清单，含已关闭的历史会话；
 *  - `ctx.sessions.list()` 只有活着的，不能用来做全量扫；
 *  - 会话归属工作区以官方 `workspaceRegistry.list()` 的 `Workspace.sessionIds` 为准
 *    （直接成员关系，不再用 `header.cwd` 自行推断；取消归档不改变成员关系）。
 */
import { isTaskSessionId } from './mid.js'

function errorText(err) {
  return String(err?.message || err || 'unknown error').slice(0, 300)
}

/**
 * 读会话清单，并**明确区分**「成功但为空」与「查询不可用/失败」。
 *
 * 这个区分是数据安全的前提：归档绑定同步把「查不到会话」当作会话缺失就会把
 * task 域派生记忆整批存档；把「空清单」当成查询失败又会让空库永远无法收尾。
 *
 * 返回 `{ ok:true, rows, source }` 或 `{ ok:false, error }`。
 *  - 平台提供 `ctx.get`（完整平台上下文）时只认 `sessionQuery.listSessions`：查询缺失、
 *    抛错、拒绝、非数组都算失败，绝不静默回退到只有活会话的 `ctx.sessions.list()`
 *    （否则历史会话会被误判成不存在，归档同步会误存档）。
 *  - 只有 `ctx.get` 本身不存在（无平台的精简上下文/旧桩）才回退到活会话列表。
 */
export async function querySessionRows(ctx, signal) {
  let q
  if (typeof ctx?.get === 'function') {
    try {
      q = ctx.get('sessionQuery')
    } catch (err) {
      return { ok: false, error: 'sessionQuery unavailable: ' + errorText(err) }
    }
    if (!q || typeof q.listSessions !== 'function') {
      return { ok: false, error: 'sessionQuery.listSessions unavailable' }
    }
  }
  if (q && typeof q.listSessions === 'function') {
    try {
      const rows = await q.listSessions(signal)
      if (!Array.isArray(rows)) return { ok: false, error: 'sessionQuery.listSessions returned non-array' }
      return { ok: true, rows, source: 'sessionQuery' }
    } catch (err) {
      return { ok: false, error: 'sessionQuery.listSessions failed: ' + errorText(err) }
    }
  }
  let list
  try {
    list = ctx?.sessions?.list
  } catch (err) {
    return { ok: false, error: 'sessions.list unavailable: ' + errorText(err) }
  }
  if (typeof list !== 'function') {
    return { ok: false, error: 'session list unavailable: no sessionQuery.listSessions or sessions.list' }
  }
  try {
    const live = list.call(ctx.sessions)
    if (!Array.isArray(live)) return { ok: false, error: 'sessions.list returned non-array' }
    const rows = live.map((s) => ({
      header: s?.header ?? { id: s?.id, cwd: s?.header?.cwd },
      live: true,
      persisted: false,
    }))
    return { ok: true, rows, source: 'sessions' }
  } catch (err) {
    return { ok: false, error: 'sessions.list failed: ' + errorText(err) }
  }
}

/** 旧入口：拿不到返回空表。需要区分「空」与「失败」的调用方用 querySessionRows。 */
export function listAllSessions(ctx, signal) {
  return querySessionRows(ctx, signal).then((r) => (r.ok ? r.rows : []))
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
  const listed = await querySessionRows(ctx)
  if (!listed.ok) {
    if (sink) sink.lastCollectError = listed.error || 'session list unavailable'
    return out
  }
  try {
    const rows = listed.rows
    if (!rows.length) {
      // 成功查到 0 个会话是合法的空库，不是故障；不要把空清单报成 unavailable。
      if (sink) sink.lastCollectError = null
      return out
    }
    // 官方工作区成员：只收集直接挂在某个已注册工作区名下的会话。查不到成员关系
    // 时不能退化成按 cwd 猜，否则会把未绑定/已移除工作区的历史会话重新纳入扫描。
    const bindings = readWorkspaceBindings(ctx)
    if (!bindings.ok) {
      if (sink) sink.lastCollectError = bindings.error || 'workspace session membership unavailable'
      return out
    }
    const archived = archivedSessionIds(ctx)
    for (const rec of rows) {
      const h = rec?.header
      if (!h || !h.id) continue
      if (h.origin === 'subagent') continue
      if (typeof h.delegationDepth === 'number' && h.delegationDepth > 0) continue
      // 同 groupByWorkspace：整理 agent 的任务会话不进候选池。
      if (isTaskSessionId(h.id)) continue
      // 归档 = 从列表隐藏，不是删除；按用户裁定不扫。
      if (archived.has(String(h.id))) continue
      // 只有官方工作区的直接成员才在某个工作区里；取消归档不会把会话重新挂回工作区。
      if (!bindings.members.has(String(h.id))) continue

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

/**
 * 归档会话 id 集合，带可用性。
 * 返回 `{ ok:true, ids:Set }` 或 `{ ok:false, error }`。
 * 空集合（`archivedSessionIds: []`/Set 空）是成功的合法状态；缺失/非可迭代/抛错算不可用。
 */
export function readArchivedSessionIds(ctx) {
  let reg
  try {
    reg = ctx?.get?.('workspaceRegistry')
  } catch (err) {
    return { ok: false, error: 'archivedSessionIds unavailable: ' + errorText(err) }
  }
  if (!reg) return { ok: false, error: 'archivedSessionIds unavailable: no workspaceRegistry' }
  try {
    const ids = reg.archivedSessionIds
    if (ids === undefined || ids === null || typeof ids === 'string' || typeof ids[Symbol.iterator] !== 'function') {
      return { ok: false, error: 'archivedSessionIds unavailable' }
    }
    return { ok: true, ids: new Set(Array.from(ids, (x) => String(x))) }
  } catch (err) {
    return { ok: false, error: 'archivedSessionIds failed: ' + errorText(err) }
  }
}

/** 归档会话 id 集合（宽松版，仅用于扫描过滤：读不到就当空集，宁可多扫）。 */
function archivedSessionIds(ctx) {
  const r = readArchivedSessionIds(ctx)
  return r.ok ? r.ids : new Set()
}

const CASE_INSENSITIVE_FS = process.platform === 'win32'

/** 路径归一：去尾部分隔符；仅在大小写不敏感的平台（Windows）转小写，POSIX 保留原大小写。 */
export function normalizePath(p) {
  const trimmed = String(p || '').replace(/[\\/]+$/, '')
  return CASE_INSENSITIVE_FS ? trimmed.toLowerCase() : trimmed
}

/**
 * 当前打开的工作区路径集合，带可用性。
 * 返回 `{ ok:true, paths:Set }`（成功但为空 = 一个工作区都没打开）或 `{ ok:false, error }`。
 * `workspaceRegistry.list()` 返回按注册顺序排列的 Workspace 实体，实体上带 `path`。
 */
export function readOpenWorkspaces(ctx) {
  let reg
  try {
    reg = ctx?.get?.('workspaceRegistry')
  } catch (err) {
    return { ok: false, error: 'workspaceRegistry unavailable: ' + errorText(err) }
  }
  if (!reg || typeof reg.list !== 'function') return { ok: false, error: 'workspaceRegistry unavailable' }
  try {
    const list = reg.list()
    if (!Array.isArray(list)) return { ok: false, error: 'workspaceRegistry.list returned non-array' }
    const paths = new Set()
    for (const w of list) {
      if (w && w.path) paths.add(normalizePath(w.path))
    }
    return { ok: true, paths }
  } catch (err) {
    return { ok: false, error: 'workspaceRegistry.list failed: ' + errorText(err) }
  }
}

/**
 * 官方工作区绑定快照：注册表列表里的路径、直接成员关系。
 *
 * 返回 `{ ok:true, paths:Set, members:Set, workspaces:[{path,key,sessionIds}] }`
 * 或 `{ ok:false, error }`。任意一条实体缺路径或可迭代的 `sessionIds` 都算失败：
 * 读不全成员就不做任何依赖工作区归属的写入，绝不退回按路径/cwd 推断。
 */
export function readWorkspaceBindings(ctx) {
  let reg
  try {
    reg = ctx?.get?.('workspaceRegistry')
  } catch (err) {
    return { ok: false, error: 'workspaceRegistry unavailable: ' + errorText(err) }
  }
  if (!reg || typeof reg.list !== 'function') return { ok: false, error: 'workspaceRegistry unavailable' }
  try {
    const list = reg.list()
    if (!Array.isArray(list)) return { ok: false, error: 'workspaceRegistry.list returned non-array' }
    const paths = new Set()
    const members = new Set()
    const workspaces = []
    for (const w of list) {
      if (typeof w?.path !== 'string' || !w.path) {
        return { ok: false, error: 'workspaceRegistry.list item path unavailable' }
      }
      const raw = w?.sessionIds
      if (raw === undefined || raw === null || typeof raw === 'string' || typeof raw[Symbol.iterator] !== 'function') {
        return { ok: false, error: 'workspaceRegistry.list item sessionIds unavailable' }
      }
      const sessionIds = new Set(Array.from(raw, (x) => String(x)))
      const key = normalizePath(w.path)
      paths.add(key)
      for (const sid of sessionIds) members.add(sid)
      workspaces.push({ path: w.path, key, sessionIds })
    }
    return { ok: true, paths, members, workspaces }
  } catch (err) {
    return { ok: false, error: 'workspaceRegistry.list failed: ' + errorText(err) }
  }
}

/**
 * 当前打开的工作区路径集合。不可用返回 null（调用方决定是跳过还是不过滤）；
 * 成功但空清单返回空 Set（= 没有打开的工作区）。
 */
export function openWorkspacePaths(ctx) {
  const r = readOpenWorkspaces(ctx)
  return r.ok ? r.paths : null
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
