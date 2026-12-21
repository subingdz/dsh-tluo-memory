/**
 * 工作区关闭后的记忆存档、恢复与迁移（ARCHITECTURE 12.2.2）。
 *
 * 为什么要做：记忆的 `domainKey` 是工作区路径（`project` 域）或会话 id（`task` 域）。
 * 工作区或会话脱离归属后，这些记忆仍然有效，但归属已经不存在了——继续参与召回
 * 只会把"上一个工作区的约定"塞进新工作区的上下文。所以：
 *   - 工作区从注册表删除 / 会话不再属于任何已注册工作区或其已归档 → 把对应派生记忆
 *     **存档**（不删、不改 validity）；
 *   - 工作区重新注册且路径相同 / 会话取消归档且仍是某工作区的直接成员 → 按同一规则
 *     **自动恢复**；
 *   - 用户把工作区迁到新路径（或换了个工作区继续）→ 用 `memory_migrate` 迁过去并恢复。
 *
 * 归属一律以 DSH 官方状态为准：
 *   - `workspaceRegistry.list()`：已注册的工作区及其 `Workspace.sessionIds` 直接成员；
 *   - `workspaceRegistry.archivedSessionIds`：归档集合。
 * 官方 `unarchiveSession` 只从归档集合移除，不会恢复工作区注册，也不会把会话 attach
 * 回工作区；所以判断 task 能否恢复必须同时看「未归档」与「仍是工作区直接成员」。
 * 不再按 `header.cwd` 是否命中某个已注册路径来推断归属。
 *
 * 存档与迁移都只动 `domain` / `domainKey` / `archived*` / `migrated*`，不动正文与置信度。
 *
 * 数据安全边界：
 *  - 只处理 `origin='derived'` 且 `domain` 为 project/task 的活记忆；owner 人工记忆、
 *    其他领域、已合并记录一律跳过；
 *  - 只自动恢复**本规则**创建的存档（`archivedReason` 以 `workspace-closed:` 开头），
 *    owner/手动/其他原因存档绝不擅自取消；
 *  - 任何清单查询失败都不等于「清单为空」：注册表/成员关系不可用 → 整轮跳过；
 *    archivedSessionIds 不可用 → 跳过全部 task 域变更并回报原因，绝不因为读不到
 *    归档集就把全库存档。
 */
import { normalizePath, readArchivedSessionIds, readWorkspaceBindings } from './sources.js'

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
 * 工作区绑定同步（双向）：
 *
 *  - `project` 域派生记忆：注册表里有同路径工作区 → 若属于本规则的存档则恢复；
 *    没有 → 未存档的存档，已存档的保持原状。
 *  - `task` 域派生记忆：所属会话在某个已注册工作区的 `sessionIds` 里（直接成员），
 *    且不在 `archivedSessionIds` 里 → 恢复本规则的存档；否则 → 未存档的存档。
 *    取消归档后若原工作区已删除，会话不再属于任何工作区，仍保持存档。
 *  - 查询不可用：workspaceRegistry/成员关系不可用 → 整轮不写任何记忆；
 *    archivedSessionIds 不可用 → 只同步 project 域，task 域不写并回报 skipped/error。
 */
export async function archiveClosedWorkspaceMemories({ ctx, store, signal }) {
  void signal
  const bindings = readWorkspaceBindings(ctx)
  if (!bindings.ok) {
    return {
      archived: 0,
      restored: 0,
      candidates: 0,
      restoreCandidates: 0,
      skipped: 'no-workspace-registry',
      error: bindings.error || null,
    }
  }
  const archivedSessions = readArchivedSessionIds(ctx)
  const skipped = []
  const errors = []
  let taskReady = true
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
      const registeredNow = bindings.paths.has(normalizePath(m.domainKey))
      if (registeredNow) {
        if (m.archivedAt && isRuleArchived(m)) {
          restoreTargets.push({ id: m.id, reason: 'workspace-registered:' + String(m.domainKey || '') })
        }
      } else if (!m.archivedAt) {
        archiveTargets.push({ id: m.id, reason: RULE_ARCHIVE_PREFIX + String(m.domainKey || '') })
      }
      continue
    }
    // task 域：依赖官方直接成员集合 + 归档会话集合，两者缺一不可。
    if (!taskReady) continue
    const sid = String(m.domainKey ?? '')
    const member = bindings.members.has(sid)
    const sessionArchived = archivedSessions.ids.has(sid)
    if (member && !sessionArchived) {
      if (m.archivedAt && isRuleArchived(m)) {
        restoreTargets.push({ id: m.id, reason: 'workspace-member:session:' + sid })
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
 *   - `workspace`：只迁 `project` 域（按 domainKey 路径匹配 `from`）；
 *   - `session`：只迁 `task` 域（`from` 是源会话 id，精确匹配 domainKey），转成目标工作区的 `project` 域；
 *   - `all`（默认）：`project` 按 `from` 路径匹配；`task` 只挑 `from` 对应工作区的官方
 *     `sessionIds` 直接成员。工作区已从注册表删除时无法知道旧成员，应改用 `scope=session`。
 *
 * `to` 必须是注册表里当前存在的工作区路径；注册表/成员关系不可用或目标不存在都拒绝。
 */
export async function migrateWorkspaceMemories({ ctx, store, from, to, scope = 'all', dryRun = false }) {
  if (!from || !to) return { error: 'from/to are required' }
  const bindings = readWorkspaceBindings(ctx)
  if (!bindings.ok) return { error: bindings.error || 'workspaceRegistry unavailable' }
  if (!bindings.paths.has(normalizePath(to))) return { error: 'target workspace is not open: ' + to }
  const src = normalizePath(from)
  const fromId = String(from)
  const sourceMembers = new Set()
  for (const w of bindings.workspaces) {
    if (w.key !== src) continue
    for (const sid of w.sessionIds) sourceMembers.add(sid)
  }
  const picks = []
  for (const m of store.allMemories()) {
    if (m.mergedInto) continue
    if (m.origin === 'owner') continue
    if (scope !== 'session' && m.domain === 'project' && normalizePath(m.domainKey) === src) picks.push(m)
    else if (scope !== 'workspace' && m.domain === 'task') {
      const sid = String(m.domainKey ?? '')
      if (scope === 'session' ? sid === fromId : sourceMembers.has(sid)) picks.push(m)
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
 * `config.s2AllowRevert` 开关，默认关闭。`from` 可为源工作区路径（同时按官方直接成员
 * 集合匹配从该工作区迁出的 `session:` 条目），也可直接是 `scope=session` 迁移时的源会话 id。
 * 还原后再按"关闭工作区"规则重新同步一次：原工作区已不在注册表时，它们会立刻回到
 * archived 状态，而不是变成孤儿。
 */
export async function revertWorkspaceMemories({ ctx, store, from = '', to = '' }) {
  const bindings = readWorkspaceBindings(ctx)
  const fromRaw = String(from || '')
  const fromKey = normalizePath(fromRaw)
  const sourceMembers = new Set()
  if (bindings.ok && fromRaw) {
    for (const w of bindings.workspaces) {
      if (w.key !== fromKey) continue
      for (const sid of w.sessionIds) sourceMembers.add(sid)
    }
  }
  const picks = []
  for (const m of store.allMemories()) {
    if (!m.migratedFrom) continue
    if (m.origin === 'owner') continue
    if (to && normalizePath(m.domainKey) !== normalizePath(to)) continue
    if (fromRaw) {
      const tag = String(m.migratedFrom)
      if (tag.startsWith('session:')) {
        const sid = tag.slice('session:'.length)
        if (sid !== fromRaw && !sourceMembers.has(sid)) continue
      } else if (normalizePath(tag) !== fromKey) continue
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
