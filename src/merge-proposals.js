import { randomUUID } from 'node:crypto'
import { withKey } from './util/cas.js'
import { LIMITS } from './schema.js'

/**
 * 人工记忆与系统记忆的合并申请（2026-12-18 用户拍板）。
 *
 * 整理 agent 永远不能直接合并含 owner 人工记忆的条目；它只能通过 memory_merge 留下
 * 一条 pending 申请。owner 在设置面板看到申请及涉及的原文，可修改合并后的正文并批准，
 * 或拒绝。批准前不动任何记忆；批准后若有人工记忆参与，保留项升级为 origin='owner'，
 * 之后其原文仍只受 owner 控制。拒绝与批准都留 decidedAt/By/Note。
 *
 * ── 崩溃恢复 / 并发（P1#3）─────────────────────────────────────────────
 * 不改 schema（mergeProposalSchema 会 strip 未知字段），所以用已有字段做预写意图（WAL）：
 *   1. `status:'approved' && resultMemoryId == null` 就是「已决定、尚未完成」的意图；
 *      此时 content/summary/decidedAt/decidedBy/decideNote 已经是最终值。
 *   2. 意图落盘后，按幂等方式推进：合并全部参与者（已 mergedInto keep 的受害者视为
 *      上一步已完成；origin=owner、questioned 与正文在同一次 keep 更新里完成）、
 *      结清 findings、自动拒绝引用了被并入条目的其他 pending 申请。
 *   3. 最后写 `resultMemoryId = keepId`（完成标记）。
 * 任何一步崩溃后，下一次 list/get/approve/reject/remove 都会在锁内把意图推完；
 * 每一步都可重放且不产生重复合并/多余版本号，所以恰好生效一次。
 * 所有申请操作共用一把全局申请锁 `mergeproposal`，审批与拒绝严格串行；记忆写入由
 * store.applyProposalMerge 在 mem:<id> 锁内原子完成（锁序固定，无死锁）。
 */
const LOCK = 'mergeproposal'
const CONFLICT_NOTE = '相关记忆已被另一条合并申请处理'

export function createMergeProposalApi({ store }) {
  const rawList = (opts = {}) => store.listMergeProposals?.(opts) || []
  const rawGet = (id) => store.getMergeProposal?.(id) || null
  const inFlight = (p) => !!p && p.status === 'approved' && !p.resultMemoryId
  const invalid = (message) => {
    const err = new Error(message)
    err.code = 'MEMORY_MERGE_INVALID'
    return err
  }

  /**
   * 推进一个 in-flight 批准意图（调用方必须已持有 LOCK）。幂等：每一步都先看当前
   * 持久状态，已完成就跳过。抛出带 code=MEMORY_MERGE_INVALID 的错误表示目标集合
   * 已无法完成（调用方决定回退 pending 或标 rejected），其他错误原样抛出以便重试。
   */
  async function applyApprovedLocked(prop) {
    const cur = rawGet(prop.id)
    if (!cur) throw invalid(`merge proposal ${prop.id} disappeared while applying`)
    if (cur.status !== 'approved' || cur.resultMemoryId) return cur
    const keep = store.getMemory(cur.keepId)
    if (!keep) throw invalid(`keep memory ${cur.keepId} is gone`)
    if (keep.mergedInto || keep.archivedAt || keep.validity === 'invalid' || keep.validity === 'stale') {
      throw invalid(`keep memory ${cur.keepId} is no longer active`)
    }
    const mergeIds = Array.isArray(cur.mergeIds) ? cur.mergeIds.map(String) : []
    const participants = [keep]
    for (const mid of mergeIds) {
      if (mid === cur.keepId) throw invalid(`memory ${mid} is no longer active`)
      const m = store.getMemory(mid)
      if (!m) throw invalid(`memory ${mid} is gone`)
      // 重放时，上一次崩溃前已并入本 keep 的受害者算已完成；并入别的条目的不算。
      if (m.mergedInto === cur.keepId) {
        participants.push(m)
        continue
      }
      if (m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale') {
        throw invalid(`memory ${mid} is no longer active`)
      }
      if (m.domain !== keep.domain || m.domainKey !== keep.domainKey) {
        throw invalid('memories changed scope')
      }
      participants.push(m)
    }
    const text = String(cur.content ?? '').trim()
    if (!text) throw invalid('merged content is missing')
    const sum = String(cur.summary ?? '').trim() || text.replace(/\s+/g, ' ').slice(0, 120)
    const anyOwner = participants.some((m) => m.origin === 'owner')
    const anyQuestioned = participants.some((m) => m.questioned)
    const floor = Math.min(...participants.map((m) => Number(m.confidence)))
    await store.applyProposalMerge({
      keepId: cur.keepId,
      mergeIds,
      content: text,
      summary: sum,
      confidenceFloor: Number.isFinite(floor) ? floor : undefined,
      ownerOrigin: anyOwner,
      questioned: anyQuestioned,
    })
    // findings 结清是幂等的：只有 open 的会变 applied，重放不会重复计数/改状态。
    await store.settleFindingsFor?.([cur.keepId, ...mergeIds])
    // 其他用到了已被并入条目的 pending 申请已经无法原样执行，标记拒绝并说明原因。
    for (const other of rawList({ status: 'pending' })) {
      if (other.id === cur.id) continue
      if (other.keepId === cur.keepId) continue
      const ids = [other.keepId, ...(other.mergeIds || [])]
      if (!ids.some((x) => mergeIds.includes(x))) continue
      await store.saveMergeProposal({
        ...other,
        status: 'rejected',
        decidedAt: Date.now(),
        decidedBy: 'system',
        decideNote: CONFLICT_NOTE,
      })
    }
    const done = { ...cur, resultMemoryId: cur.keepId }
    await store.saveMergeProposal(done)
    return done
  }

  /** 恢复一个 in-flight 意图；目标已无法完成时落成 rejected（system 说明），不再反复重试。 */
  async function recoverInFlightLocked(prop) {
    try {
      return await applyApprovedLocked(prop)
    } catch (err) {
      if (err && err.code === 'MEMORY_MERGE_INVALID') {
        const rejected = {
          ...prop,
          status: 'rejected',
          decidedAt: Date.now(),
          decidedBy: 'system',
          decideNote: `合并未能完成：${String(err.message || err)}`.slice(0, 300),
          resultMemoryId: null,
        }
        await store.saveMergeProposal(rejected)
        return rejected
      }
      throw err
    }
  }

  async function recoverAllLocked() {
    for (const p of rawList({ status: 'approved' })) {
      if (!inFlight(p)) continue
      try {
        await recoverInFlightLocked(p)
      } catch {
        // 存储层暂时失败：保留 in-flight 记录，下次 list/get 再试。
      }
    }
  }

  function buildResult(done) {
    const keep = store.getMemory(done.keepId)
    return {
      keepId: done.keepId,
      merged: [...(done.mergeIds || [])],
      origin: keep ? keep.origin : 'owner',
      proposal: { ...done },
    }
  }

  /**
   * 列出申请。会先等待/完成任何崩溃遗留的 in-flight 批准，所以是 async。
   * 已决定（approved/rejected）的申请始终保留 content/summary，即使目标记忆已被遗忘。
   */
  async function list({ status } = {}) {
    await withKey(LOCK, async () => {
      await recoverAllLocked()
    })
    return rawList({ status })
  }

  /** 读取单条申请；若它停在 in-flight 批准上，先恢复完成再返回。 */
  async function get(id) {
    return withKey(LOCK, async () => {
      const rec = rawGet(id)
      if (!rec) return null
      if (inFlight(rec)) {
        try {
          return await recoverInFlightLocked(rec)
        } catch {
          return rawGet(id)
        }
      }
      return rec
    })
  }

  async function request({ keepId, mergeIds, content, summary, reason = '', requestedBy = 's2' } = {}) {
    if (!store.mergeproposals) throw new Error('merge proposal table is unavailable')
    return withKey(LOCK, async () => {
      const keep = String(keepId || '').trim()
      const ids = [...new Set((Array.isArray(mergeIds) ? mergeIds : []).map((x) => String(x || '').trim()).filter(Boolean))]
        .filter((id) => id !== keep)
      if (!keep || ids.length === 0) throw new Error('keep and at least one merge id are required')
      const text = String(content ?? '').trim()
      if (!text) throw new Error('merged content is required')
      if (text.length > LIMITS.contentChars) {
        throw new Error(`merged content too long (${text.length} > ${LIMITS.contentChars} chars)`)
      }
      const sum = String(summary ?? '').trim() || text.replace(/\s+/g, ' ').slice(0, 120)
      if (sum.length > LIMITS.summaryChars) {
        throw new Error(`merged summary too long (${sum.length} > ${LIMITS.summaryChars} chars)`)
      }
      const participants = []
      for (const id of [keep, ...ids]) {
        const m = store.getMemory(id)
        if (!m) throw new Error(`memory not found: ${id}`)
        if (m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale') {
          throw new Error(`memory ${id} is no longer active and cannot be merged`)
        }
        participants.push(m)
      }
      const first = participants[0]
      if (participants.some((m) => m.domain !== first.domain || m.domainKey !== first.domainKey)) {
        throw new Error('refusing cross-domain merge proposal: all memories must share domain and domainKey')
      }
      if (!participants.some((m) => m.origin === 'owner')) {
        throw new Error('merge proposal is only for merges involving an owner manual memory')
      }
      const existing = rawList({ status: 'pending' }).find(
        (p) => p.keepId === keep && [...p.mergeIds].sort().join('\u0000') === [...ids].sort().join('\u0000'),
      )
      if (existing) return existing
      const rec = {
        id: 'mprop-' + randomUUID(),
        keepId: keep,
        mergeIds: ids,
        content: text,
        summary: sum,
        reason: String(reason || '').trim().slice(0, 300),
        requestedBy: String(requestedBy || 's2').slice(0, 40),
        status: 'pending',
        createdAt: Date.now(),
        decidedAt: null,
        decidedBy: null,
        decideNote: null,
        resultMemoryId: null,
      }
      await store.saveMergeProposal(rec)
      return { ...rec }
    })
  }

  async function approve(id, { content, summary, note = '', decidedBy = 'owner' } = {}) {
    return withKey(LOCK, async () => {
      const prop = rawGet(id)
      if (!prop) throw new Error(`merge proposal not found: ${id}`)
      if (prop.status === 'pending') {
        // ── 先校验、后落意图：校验失败时任何状态都没动，申请保持 pending 等 owner 拒绝。──
        const keep = store.getMemory(prop.keepId)
        if (!keep) throw new Error(`merge proposal ${id} cannot be applied: keep memory is gone; reject it instead`)
        const liveIds = []
        const participants = [keep]
        for (const mid of prop.mergeIds || []) {
          const m = store.getMemory(mid)
          if (!m) throw new Error(`merge proposal ${id} cannot be applied: memory ${mid} is gone; reject it instead`)
          if (m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale' || mid === keep.id) {
            throw new Error(`merge proposal ${id} cannot be applied: memory ${mid} is no longer active; reject it instead`)
          }
          liveIds.push(mid)
          participants.push(m)
        }
        if (liveIds.length === 0) {
          throw new Error(`merge proposal ${id} has no memories left to merge; reject it instead`)
        }
        if (participants.some((m) => m.domain !== keep.domain || m.domainKey !== keep.domainKey)) {
          throw new Error(`merge proposal ${id} cannot be applied: memories changed scope; reject it instead`)
        }
        const text = String(content ?? prop.content ?? '').trim()
        if (!text) throw new Error('merged content is required')
        if (text.length > LIMITS.contentChars) {
          throw new Error(`merged content too long (${text.length} > ${LIMITS.contentChars} chars)`)
        }
        const sum = String(summary ?? prop.summary ?? '').trim() || text.replace(/\s+/g, ' ').slice(0, 120)
        if (sum.length > LIMITS.summaryChars) {
          throw new Error(`merged summary too long (${sum.length} > ${LIMITS.summaryChars} chars)`)
        }
        // 1) WAL 意图：resultMemoryId=null 表示"已决定、进行中"。崩溃后由恢复流程推完。
        const intent = {
          ...prop,
          status: 'approved',
          content: text,
          summary: sum,
          decidedAt: Date.now(),
          decidedBy: String(decidedBy || 'owner'),
          decideNote: String(note || '').trim().slice(0, 300) || null,
          resultMemoryId: null,
        }
        await store.saveMergeProposal(intent)
        try {
          const done = await applyApprovedLocked(intent)
          return buildResult(done)
        } catch (err) {
          if (err && err.code === 'MEMORY_MERGE_INVALID') {
            // 写入前的原子校验失败（例如并行的直接合并先拿走了某条）：把意图退回 pending，
            // 让 owner 可以拒绝或重试；applyProposalMerge 已回滚本轮写入，无半合并。
            const current = rawGet(id)
            if (current && current.status === 'approved' && !current.resultMemoryId) {
              await store.saveMergeProposal({
                ...prop,
                status: 'pending',
                content: prop.content,
                summary: prop.summary,
                decidedAt: null,
                decidedBy: null,
                decideNote: null,
                resultMemoryId: null,
              })
            }
            throw new Error(`merge proposal ${id} cannot be applied: ${err.message}; reject it instead`)
          }
          throw err
        }
      }
      // 上次批准崩溃留下的 in-flight 意图：这次 approve 调用负责把它推完并返回结果。
      if (inFlight(prop)) {
        const done = await recoverInFlightLocked(prop)
        if (done && done.status === 'approved' && done.resultMemoryId) return buildResult(done)
        throw new Error(`merge proposal ${id} could not be recovered: ${done?.decideNote || 'unknown error'}`)
      }
      throw new Error(`merge proposal ${id} is already ${prop.status}`)
    })
  }

  async function reject(id, { note = '', decidedBy = 'owner' } = {}) {
    return withKey(LOCK, async () => {
      const prop = rawGet(id)
      if (!prop) throw new Error(`merge proposal not found: ${id}`)
      // 拒绝绝不能与批准竞争：若批准意图已落盘，必须先把批准推完，再按"已批准"拒绝这次 reject。
      if (inFlight(prop)) {
        const done = await recoverInFlightLocked(prop)
        if (done && done.status === 'rejected') throw new Error(`merge proposal ${id} is already rejected`)
        throw new Error(`merge proposal ${id} is already approved`)
      }
      if (prop.status !== 'pending') throw new Error(`merge proposal ${id} is already ${prop.status}`)
      const updated = {
        ...prop,
        status: 'rejected',
        decidedAt: Date.now(),
        decidedBy: String(decidedBy || 'owner'),
        decideNote: String(note || '').trim().slice(0, 300) || null,
      }
      await store.saveMergeProposal(updated)
      return { ...updated }
    })
  }

  /**
   * 删除申请记录（只删申请，不再改任何记忆）。仅 approved/rejected 可删；pending 必须先拒绝。
   * 若申请停在 in-flight 批准上，先恢复完成（或落为 rejected）再删，避免删掉尚未落地的决定。
   */
  async function remove(id) {
    const pid = String(id ?? '').trim()
    if (!pid) throw new Error('merge proposal id is required')
    return withKey(LOCK, async () => {
      let prop = rawGet(pid)
      if (!prop) throw new Error(`merge proposal not found: ${pid}`)
      if (inFlight(prop)) prop = await recoverInFlightLocked(prop)
      if (prop.status === 'pending') throw new Error(`merge proposal ${pid} is pending; reject it before removing`)
      if (prop.status !== 'approved' && prop.status !== 'rejected') {
        throw new Error(`merge proposal ${pid} cannot be removed while ${prop.status}`)
      }
      if (!store.mergeproposals || typeof store.mergeproposals.deleteMany !== 'function') {
        throw new Error('merge proposal table is unavailable')
      }
      await store.mergeproposals.deleteMany([pid])
      return { id: pid, removed: true }
    })
  }

  return { list, get, request, approve, reject, remove }
}
