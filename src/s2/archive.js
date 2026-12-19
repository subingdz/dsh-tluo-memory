/**
 * 工作区关闭后的记忆存档、恢复与迁移（ARCHITECTURE 12.2.2）。
 *
 * 为什么要做：记忆的 `domainKey` 是工作区路径（`project` 域）或会话 id（`task` 域）。
 * 工作区从面板上删掉后，这些记忆仍然有效，但它们的归属已经不存在了——继续参与召回
 * 只会把"上一个工作区的约定"塞进新工作区的上下文。所以：
 *   - 关闭的工作区 → 把它的派生记忆**存档**（不删、不改 validity）；
 *   - 工作区重新打开 / 会话取消归档且所在工作区仍打开 → 按同一规则**自动恢复**；
 *   - 用户把工作区迁到新路径（或换了个工作区继续）→ 用 `memory_migrate` 迁过去并恢复。
 *
 * 存档与迁移都只动 `domain` / `domainKey` / `archived*` / `migrated*`，不动正文与置信度。
 *
 * 数据安全边界：
 *  - 只处理 `origin='derived'` 且 `domain` 为 project/task 的活记忆；owner 人工记忆、
 *    其他领域、已合并记录一律跳过；
 *  - 只自动恢复**本规则**创建的存档（`archivedReason` 以 `workspace-closed:` 开头），
 *    owner/手动/其他原因存档绝不擅自取消；
 *  - 任何清单查询失败都不等于「清单为空」：注册表不可用 → 整轮跳过；会话清单或
 *    archivedSessionIds 不可用 → 跳过全部 task 域（依赖会话状态的）变更并回报原因，
 *    绝不因为读不到会话/注册表就把全库存档。
 */
import {
  normalizePath,
  openWorkspacePaths,
  querySessionRows,
  readArchivedSessionIds,
  readOpenWorkspaces,
} from './sources.js'

const RULE_ARCHIVE_PREFIX = 'workspace-closed:'

function errorText(err) {
  return String(err?.message || err || 'unknown error').slice(0, 200)
}

function isRuleArchived(m) {
  return typeof m?.archivedReason === 'string' && m.archivedReason.startsWith(RULE_ARCHIVE_PREFIX)
}

/** 只有派生的 project / task 活记忆参与工作区绑定同步。 */
function isEligibleMemory(m) {
  if (!m || m.mergedInto) return false
  if ((m.origin ?? 'derived') !== 'derived') return false
  return m.domain === 'project' || m.domain === 'task'
}

/**
 * 会话状态：sessionId → { cwd }。带可用性，区分「成功但为空」与「查询失败」。
 * 拿不到返回 `{ ok:false, error }`，调用方必须跳过所有 task 域变更。
 */
async function readSessionState(ctx, signal) {
  const rows = await querySessionRows(ctx, signal)
  if (!rows.ok) return { ok: false, error: rows.error }
  const byId = new Map()
  for (const rec of rows.rows) {
    const h = rec?.header
    if (!h?.id) continue
    const id = String(h.id)
    if (!byId.has(id)) byId.set(id, { cwd: String(h.cwd || '') })
  }
  return { ok: true, byId }
}

/** sessionId → cwd。拿不到返回空表（迁移只按能确认的归属挑，不会误迁）。 */
async function sessionCwdMap(ctx) {
  const state = await readSessionState(ctx)
  return state.ok ? new Map(Array.from(state.byId, ([id, s]) => [id, s.cwd])) : new Map()
}

/**
 * 工作区绑定同步（双向）：
 *
 *  - `project` 域派生记忆：归属工作区路径在注册表里打开 → 若属于本规则的存档则恢复；
 *    不在注册表里 → 未存档的存档，已存档的保持原状。
 *  - `task` 域派生记忆：所属会话存在、未归档、且会话 cwd 的工作区仍打开 → 恢复本规则的存档；
 *    否则（会话归档 / 会话缺失 / 工作区未打开）→ 未存档的存档。
 *    会话取消归档但工作区已删除时，两个维度不同时满足，仍保持存档。
 *  - 查询不可用：workspaceRegistry 不可用 → 整轮不写任何记忆；sessionQuery 或
 *    archivedSessionIds 不可用 → 只同步 project 域，task 域不写并回报 skipped/error。
 */
export async function archiveClosedWorkspaceMemories({ ctx, store, signal }) {
  const openRes = readOpenWorkspaces(ctx)
  if (!openRes.ok) {
    return {
      archived: 0,
      restored: 0,
      candidates: 0,
      restoreCandidates: 0,
      skipped: 'no-workspace-registry',
      error: openRes.error || null,
    }
  }
  const open = openRes.paths
  const sessionState = await readSessionState(ctx, signal)
  const archivedSessions = readArchivedSessionIds(ctx)
  const skipped = []
  const errors = []
  let taskReady = true
  if (!sessionState.ok) {
    taskReady = false
    skipped.push('session-list-unavailable')
    errors.push(sessionState.error || 'session list unavailable')
  }
  if (!archivedSessions.ok) {
    taskReady = false
    skipped.push('archived-sessions-unavailable')
    errors.push(archivedSessions.error || 'archivedSessionIds unavailable')
  }

  const archiveTargets = []
  const restoreTargets = []
  for (const m of store.allMemories()) {
    if (!isEligibleMemory(m)) continue
    if (m.domain === 'project') {
      const openNow = open.has(normalizePath(m.domainKey))
      if (openNow) {
        if (m.archivedAt && isRuleArchived(m)) {
          restoreTargets.push({ id: m.id, reason: 'workspace-open:' + String(m.domainKey || '') })
        }
      } else if (!m.archivedAt) {
        archiveTargets.push({ id: m.id, reason: RULE_ARCHIVE_PREFIX + String(m.domainKey || '') })
      }
      continue
    }
    // task 域：依赖会话清单 + 归档会话集合 + 打开的工作区，三者缺一不可。
    if (!taskReady) continue
    const sid = String(m.domainKey ?? '')
    const session = sessionState.byId.get(sid)
    const exists = !!session
    const sessionArchived = archivedSessions.ids.has(sid)
    const workspaceOpen = exists && open.has(normalizePath(session.cwd))
    if (exists && !sessionArchived && workspaceOpen) {
      if (m.archivedAt && isRuleArchived(m)) {
        restoreTargets.push({ id: m.id, reason: 'workspace-open:session:' + sid })
      }
    } else if (!m.archivedAt) {
      archiveTargets.push({ id: m.id, reason: RULE_ARCHIVE_PREFIX + 'session:' + sid })
    }
  }

  let archived = 0
  for (const t of archiveTargets) {
    try {
      if (await store.archiveMemory(t.id, t.reason)) archived++
    } catch (err) {
      errors.push('archive ' + t.id + ': ' + errorText(err))
    }
  }

  let restored = 0
  let notedUnarchiveUnavailable = false
  for (const t of restoreTargets) {
    if (typeof store.unarchiveMemory !== 'function') {
      if (!notedUnarchiveUnavailable) {
        notedUnarchiveUnavailable = true
        skipped.push('unarchive-unavailable')
        errors.push('store.unarchiveMemory unavailable')
      }
      continue
    }
    try {
      const done = await store.unarchiveMemory(t.id, { reason: t.reason, actor: 'system' })
      if (done) restored++
    } catch (err) {
      errors.push('unarchive ' + t.id + ': ' + errorText(err))
    }
  }

  return {
    archived,
    restored,
    candidates: archiveTargets.length,
    restoreCandidates: restoreTargets.length,
    skipped: skipped.length ? skipped.join(',') : null,
    error: errors.length ? errors.join('; ').slice(0, 300) : null,
  }
}

/**
 * 把某个工作区的记忆迁到新工作区。
 *
 * `scope`：
 *   - `workspace`：只迁 `project` 域（按 domainKey 路径匹配）；
 *   - `session`：只迁 `task` 域（按"该会话的 cwd = from"匹配），迁过去后转成 `project` 域；
 *   - `all`（默认）：两者都迁。
 *
 * `to` 必须是当前打开的工作区路径，否则拒绝——迁到一个不存在的工作区等于制造新的孤儿。
 */
export async function migrateWorkspaceMemories({ ctx, store, from, to, scope = 'all', dryRun = false }) {
  if (!from || !to) return { error: 'from/to are required' }
  const open = openWorkspacePaths(ctx)
  if (open && !open.has(normalizePath(to))) return { error: 'target workspace is not open: ' + to }
  const src = normalizePath(from)
  const cwdOf = await sessionCwdMap(ctx)
  const picks = []
  for (const m of store.allMemories()) {
    if (m.mergedInto) continue
    if (m.origin === 'owner') continue
    if (scope !== 'session' && m.domain === 'project' && normalizePath(m.domainKey) === src) picks.push(m)
    else if (scope !== 'workspace' && m.domain === 'task' && normalizePath(cwdOf.get(String(m.domainKey)) || '') === src) {
      picks.push(m)
    }
  }
  if (dryRun) return { moved: 0, candidates: picks.length, dryRun: true, ids: picks.slice(0, 10).map((m) => m.id) }
  let moved = 0
  for (const m of picks) {
    const fromTag = m.domain === 'task' ? 'session:' + m.domainKey : m.domainKey
    if (await store.migrateMemory(m.id, { domainKey: to, from: fromTag })) moved++
  }
  return { moved, candidates: picks.length }
}

/**
 * 撤销迁移：把带 `migratedFrom` 的记忆还原到迁移前的归属。
 *
 * **仅供调测**——调用方（`memory_s2_archive(action='revert')`）必须再套一层
 * `config.s2AllowRevert` 开关，默认关闭。还原后再按"关闭工作区"规则重新同步一次：
 * 如果原工作区已经不在打开列表里，它们会立刻回到 archived 状态，而不是变成孤儿。
 */
export async function revertWorkspaceMemories({ ctx, store, from = '', to = '' }) {
  const picks = []
  for (const m of store.allMemories()) {
    if (!m.migratedFrom) continue
    if (m.origin === 'owner') continue
    if (to && normalizePath(m.domainKey) !== normalizePath(to)) continue
    if (from) {
      const origin = String(m.migratedFrom).replace(/^session:/, '')
      if (normalizePath(origin) !== normalizePath(from)) continue
    }
    picks.push(m)
  }
  let reverted = 0
  for (const m of picks) {
    const fromTag = String(m.migratedFrom)
    const isSession = fromTag.startsWith('session:')
    const done = await store.revertMemory(m.id, {
      domain: isSession ? 'task' : 'project',
      domainKey: isSession ? fromTag.slice('session:'.length) : fromTag,
    })
    if (done) reverted++
  }
  const arc = await archiveClosedWorkspaceMemories({ ctx, store })
  return { reverted, archived: arc.archived }
}
