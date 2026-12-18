import { randomUUID } from 'node:crypto'
import { LIMITS } from './schema.js'

/**
 * 人工记忆与系统记忆的合并申请（2026-12-18 用户拍板）。
 *
 * 整理 agent 永远不能直接合并含 owner 人工记忆的条目；它只能通过 memory_merge 留下
 * 一条 pending 申请。owner 在设置面板看到申请及涉及的原文，可修改合并后的正文并批准，
 * 或拒绝。批准前不动任何记忆；批准后若有人工记忆参与，保留项升级为 origin='owner'，
 * 之后其原文仍只受 owner 控制。拒绝与批准都留 decidedAt/By/Note。
 */
export function createMergeProposalApi({ store }) {
  function list({ status } = {}) {
    return store.listMergeProposals?.({ status }) || []
  }

  function get(id) {
    return store.getMergeProposal?.(id) || null
  }

  async function request({
    keepId,
    mergeIds,
    content,
    summary,
    reason = '',
    requestedBy = 's2',
  } = {}) {
    if (!store.mergeproposals) throw new Error('merge proposal table is unavailable')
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
    const key = [keep, ...ids].sort().join('\u0000')
    const existing = list({ status: 'pending' }).find(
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
  }

  async function approve(id, { content, summary, note = '', decidedBy = 'owner' } = {}) {
    const prop = get(id)
    if (!prop) throw new Error(`merge proposal not found: ${id}`)
    if (prop.status !== 'pending') throw new Error(`merge proposal ${id} is already ${prop.status}`)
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
    if (liveIds.length === 0) throw new Error(`merge proposal ${id} has no memories left to merge; reject it instead`)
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
    const floor = Math.min(...participants.map((m) => Number(m.confidence)))
    const anyQuestioned = participants.some((m) => m.questioned)
    const anyOwner = participants.some((m) => m.origin === 'owner')
    const r = await store.mergeMemories({
      keepId: prop.keepId,
      mergeIds: liveIds,
      content: text,
      summary: sum,
      confidenceFloor: floor,
      actor: 'owner',
    })
    if (!r) throw new Error(`merge proposal ${id} could not be applied: keep memory is gone`)
    // 含人工来源的合并结果继续归 owner，避免后续整理 agent 改到原人工内容。
    if (anyOwner && keep.origin !== 'owner') {
      await store.patchMemory(prop.keepId, { origin: 'owner' }, { actor: 'owner' })
    }
    if (anyQuestioned) {
      await store.questionMemory(prop.keepId, { by: 'owner-merge', note: '合并进来的条目原本被举旗' })
    }
    await store.settleFindingsFor?.([prop.keepId, ...liveIds])
    const updated = {
      ...prop,
      status: 'approved',
      content: text,
      summary: sum,
      decidedAt: Date.now(),
      decidedBy: String(decidedBy || 'owner'),
      decideNote: String(note || '').trim().slice(0, 300) || null,
      resultMemoryId: prop.keepId,
    }
    await store.saveMergeProposal(updated)
    // 其他用到了已被并入条目的 pending 申请已经无法原样执行，标记拒绝并说明原因。
    for (const other of list({ status: 'pending' })) {
      if (other.id === id) continue
      if (other.keepId === prop.keepId) continue
      const ids = [other.keepId, ...(other.mergeIds || [])]
      if (!ids.some((x) => liveIds.includes(x))) continue
      await store.saveMergeProposal({
        ...other,
        status: 'rejected',
        decidedAt: Date.now(),
        decidedBy: 'system',
        decideNote: '相关记忆已被另一条合并申请处理',
      })
    }
    return { ...r, origin: anyOwner ? 'owner' : keep.origin, proposal: updated }
  }

  async function reject(id, { note = '', decidedBy = 'owner' } = {}) {
    const prop = get(id)
    if (!prop) throw new Error(`merge proposal not found: ${id}`)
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
  }

  return { list, get, request, approve, reject }
}
