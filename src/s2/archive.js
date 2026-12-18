/**
 * 工作区关闭后的记忆存档与迁移（ARCHITECTURE 12.2.2）。
 *
 * 为什么要做：记忆的 `domainKey` 是工作区路径（`project` 域）或会话 id（`task` 域）。
 * 工作区从面板上删掉后，这些记忆仍然有效，但它们的归属已经不存在了——继续参与召回
 * 只会把"上一个工作区的约定"塞进新工作区的上下文。所以：
 *   - 关闭的工作区 → 把它的记忆**存档**（不删、不改 validity）；
 *   - 用户把工作区迁到新路径（或换了个工作区继续）→ 用 `memory_migrate` 迁过去并恢复。
 *
 * 存档与迁移都只动 `domain` / `domainKey` / `archived*` / `migrated*`，不动正文与置信度。
 */
import { normalizePath, openWorkspacePaths } from './sources.js'

/** sessionId → cwd。拿不到返回空表，调用方按"会话不可考"处理。 */
async function sessionCwdMap(ctx) {
  const out = new Map()
  try {
    const q = ctx.get?.('sessionQuery')
    if (q && typeof q.listSessions === 'function') {
      for (const rec of await q.listSessions()) {
        const h = rec?.header
        if (h?.id) out.set(String(h.id), String(h.cwd || ''))
      }
    }
  } catch {
    /* 拿不到就按"会话已不可考"处理，宁可存档 */
  }
  return out
}

/**
 * 把"归属工作区已经不在打开列表里"的记忆存档。
 * 取不到工作区注册表时直接跳过——宁可漏存，也不能因为读不到注册表就把全库存档。
 */
export async function archiveClosedWorkspaceMemories({ ctx, store }) {
  const open = openWorkspacePaths(ctx)
  if (!open) return { archived: 0, skipped: 'no-workspace-registry' }
  const cwdOf = await sessionCwdMap(ctx)
  const targets = []
  for (const m of store.allMemories()) {
    if (m.mergedInto || m.archivedAt) continue
    if (m.origin === 'owner') continue
    if (m.domain === 'owner') continue
    if (m.domain === 'project') {
      if (open.has(normalizePath(m.domainKey))) continue
      targets.push({ id: m.id, reason: 'workspace-closed:' + m.domainKey })
    } else if (m.domain === 'task') {
      const cwd = cwdOf.get(String(m.domainKey))
      if (cwd && open.has(normalizePath(cwd))) continue
      targets.push({ id: m.id, reason: 'workspace-closed:session:' + m.domainKey })
    }
  }
  let archived = 0
  for (const t of targets) {
    if (await store.archiveMemory(t.id, t.reason)) archived++
  }
  return { archived, candidates: targets.length }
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
 * `config.s2AllowRevert` 开关，默认关闭。还原后再按"关闭工作区"规则重新存档一次：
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
