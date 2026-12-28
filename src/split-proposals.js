import { randomUUID } from 'node:crypto'
import { withKey } from './util/cas.js'
import { LIMITS, SPLIT_PROPOSAL_LIMITS, DOMAINS } from './schema.js'

/**
 * owner 人工记忆拆分申请（A4，2026-12-26）。
 *
 * 整理 agent 不能直接拆分 origin='owner' 的人工记忆：memory_split 遇到人工记忆只调用
 * request() 写一条 pending 申请（源记忆当时的版本/正文/指纹 + 拟拆出的各部分），
 * 不新建、不改动任何记忆。owner 在设置面板看到申请与当前源记忆后只能批准或拒绝，
 * 首版不支持在审批时改写 parts。
 *
 * ── 崩溃恢复 / 并发（与 merge-proposals 同构的 WAL）──────────────────────
 * 复用已有字段做预写意图：
 *   1. 批准时先校验源条现态与 parts，再一次性写入
 *      `status:'approved'`、`plannedPartIds`（预先分配的新条 id，每个 part 一个）、
 *      `resultPartIds:null`、decidedAt/decidedBy/decideNote —— 这就是意图。
 *   2. 意图落盘后按幂等方式推进：store.applyProposalSplit 在同一套 plannedPartIds 上
 *      建条并更新源条 mergedInto；若上次已建完/已改完源条，重放会识别为已完成而不再新建、
 *      不再升版本；半成品孤儿条先清掉再重来。随后结清相关 findings。
 *   3. 最后写 `resultPartIds = 实际拆出的 ids`（完成标记），并自动拒绝引用同一源条的
 *      其他 pending 拆分申请（它们已因源条退场而不可应用）。
 * 任何一步崩溃后，下一次 list/get/approve/reject/remove 都会在锁内把意图推完。
 * 推不动（源条被改/被删/已退场/不再是人工条、parts 不合法）时把申请标为 rejected
 * （decidedBy:'system'、decideNote 说明原因），源记忆保持现状、不留半成品。
 * 所有申请操作共用一把全局申请锁 `splitproposal`；记忆写入由 store.applyProposalSplit
 * 在 mem:<sourceId> 锁内完成（锁序固定：splitproposal → mem:*，无死锁）。
 */
const LOCK = 'splitproposal'
const CONFLICT_NOTE = '源记忆已被另一条拆分申请处理'

function coded(message, code) {
  const err = new Error(message)
  err.code = code
  return err
}
const invalid = (message) => coded(message, 'MEMORY_SPLIT_INVALID')
const stale = (message) => coded(message, 'MEMORY_SPLIT_STALE')

function cleanNote(note) {
  return typeof note === 'string' ? note.trim().slice(0, 300) : ''
}

/**
 * 校验并规范化 agent 提交的 parts。规则（首版保持简单清晰）：
 * - 必须是数组，条数在 SPLIT_PROPOSAL_LIMITS.minParts..maxParts 之间（至少 2 条才叫拆）；
 * - 每条必须是对象，content 为非空字符串，去首尾空白后 ≤ LIMITS.contentChars；
 * - summary 可省略/为空串，≤ LIMITS.summaryChars；confidence 可省略，若给出须为 0..1 的有限数；
 * - 不得跨域：给出的 domain 必须等于源记忆 domain，给出的 domainKey 必须等于源记忆 domainKey
 *   （空/省略视为沿用源记忆）；落盘时只保留白名单字段并固定为源记忆的 domain/domainKey，
 *   agent 夹带的 origin/id/mergedInto/version 等字段一律丢弃，不能借拆分申请改别的记忆。
 * 不合规一律抛 code='MEMORY_SPLIT_INVALID'，此时不写任何东西。
 */
export function normalizeSplitProposalParts(parts, source) {
  if (!source || typeof source !== 'object') throw invalid('split proposal needs an existing source memory')
  const list = Array.isArray(parts) ? parts : null
  if (!list) throw invalid('parts must be an array')
  if (list.length < SPLIT_PROPOSAL_LIMITS.minParts) {
    throw invalid(`a split needs at least ${SPLIT_PROPOSAL_LIMITS.minParts} parts (got ${list.length})`)
  }
  if (list.length > SPLIT_PROPOSAL_LIMITS.maxParts) {
    throw invalid(`a split can have at most ${SPLIT_PROPOSAL_LIMITS.maxParts} parts (got ${list.length})`)
  }
  const srcDomain = String(source.domain || '')
  const srcDomainKey = String(source.domainKey || '')
  if (!DOMAINS.includes(srcDomain)) throw invalid(`source memory has an unknown domain: ${srcDomain || '(empty)'}`)
  const out = []
  for (let i = 0; i < list.length; i++) {
    const p = list[i]
    const at = `part ${i + 1}`
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw invalid(`${at} must be an object`)
    if (typeof p.content !== 'string' || !p.content.trim()) throw invalid(`${at} needs non-empty content`)
    const content = p.content.trim()
    if (content.length > LIMITS.contentChars) {
      throw invalid(`${at} content too long (${content.length} > ${LIMITS.contentChars} chars)`)
    }
    if (p.summary !== undefined && p.summary !== null && typeof p.summary !== 'string') {
      throw invalid(`${at} summary must be a string`)
    }
    const summary = typeof p.summary === 'string' ? p.summary.trim() : ''
    if (summary.length > LIMITS.summaryChars) {
      throw invalid(`${at} summary too long (${summary.length} > ${LIMITS.summaryChars} chars)`)
    }
    if (p.domain !== undefined && p.domain !== null && p.domain !== '' && p.domain !== srcDomain) {
      throw invalid(`${at} domain ${String(p.domain)} differs from source domain ${srcDomain}; refusing cross-domain split`)
    }
    if (p.domainKey !== undefined && p.domainKey !== null && p.domainKey !== '' && p.domainKey !== srcDomainKey) {
      throw invalid(`${at} domainKey differs from source domainKey; refusing cross-domain split`)
    }
    let confidence
    if (p.confidence !== undefined && p.confidence !== null) {
      if (typeof p.confidence !== 'number' || !Number.isFinite(p.confidence) || p.confidence < 0 || p.confidence > 1) {
        throw invalid(`${at} confidence must be a number between 0 and 1`)
      }
      confidence = p.confidence
    }
    const part = { content, summary, domain: srcDomain, domainKey: srcDomainKey }
    if (confidence !== undefined) part.confidence = confidence
    out.push(part)
  }
  return out
}

export function createSplitProposalApi({ store }) {
  const rawList = (opts = {}) => store.listSplitProposals?.(opts) || []
  const rawGet = (id) => store.getSplitProposal?.(id) || null
  const inFlight = (p) => !!p && p.status === 'approved' && !Array.isArray(p.resultPartIds)
  const requireTable = () => {
    if (!store.splitproposals) throw new Error('split proposals table is unavailable')
  }

  /**
   * 申请当前能否被应用（纯读，不改任何状态）。仅 pending 的申请可能是 applicable：
   * - status !== 'pending' → { applicable:false, stale:false, staleReason:null }
   * - pending 但按现态应用会失败 → { applicable:false, stale:true, staleReason, code }
   * - pending 且可应用 → { applicable:true, stale:false, staleReason:null, code:null }
   * 源条版本/正文/指纹任一与申请记录不一致都算过期（stale），即使只改了元数据。
   */
  function applicableOf(prop, source) {
    if (!prop || prop.status !== 'pending') return { applicable: false, stale: false, staleReason: null, staleCode: null, code: null }
    const sid = String(prop.sourceId ?? '')
    if (!source) return { applicable: false, stale: true, staleReason: `source memory ${sid} is gone`, staleCode: 'source-missing', code: 'MEMORY_SPLIT_STALE' }
    if (source.mergedInto) {
      return { applicable: false, stale: true, staleReason: `source memory ${sid} was already merged or split`, staleCode: 'source-merged', code: 'MEMORY_SPLIT_STALE' }
    }
    if (source.archivedAt || source.validity === 'invalid' || source.validity === 'stale') {
      return { applicable: false, stale: true, staleReason: `source memory ${sid} is no longer active (archived or invalid)`, staleCode: 'source-inactive', code: 'MEMORY_SPLIT_STALE' }
    }
    if (source.origin !== 'owner') {
      return { applicable: false, stale: true, staleReason: `source memory ${sid} is no longer an owner manual memory`, staleCode: 'source-not-owner', code: 'MEMORY_SPLIT_STALE' }
    }
    if (source.version !== prop.sourceVersion) {
      return {
        applicable: false,
        stale: true,
        staleReason: `source memory ${sid} changed (version ${source.version}, proposal was based on version ${prop.sourceVersion}); the proposed parts are stale`,
        staleCode: 'source-version-changed',
        code: 'MEMORY_SPLIT_STALE',
      }
    }
    if (source.content !== prop.sourceContent || (prop.sourceFingerprint && source.fingerprint !== prop.sourceFingerprint)) {
      return { applicable: false, stale: true, staleReason: `source memory ${sid} content changed; the proposed parts are stale`, staleCode: 'source-content-changed', code: 'MEMORY_SPLIT_STALE' }
    }
    try {
      normalizeSplitProposalParts(prop.parts, source)
    } catch (err) {
      return { applicable: false, stale: true, staleReason: String(err?.message || err), staleCode: 'parts-invalid', code: 'MEMORY_SPLIT_INVALID' }
    }
    return { applicable: true, stale: false, staleReason: null, staleCode: null, code: null }
  }

  function validatePending(prop) {
    const check = applicableOf(prop, store.getMemory(prop.sourceId))
    if (!check.applicable) {
      const err = coded(`split proposal ${prop.id} cannot be applied: ${check.staleReason}; reject it instead`, check.code || 'MEMORY_SPLIT_INVALID')
      err.staleCode = check.staleCode
      throw err
    }
    return store.getMemory(prop.sourceId)
  }

  function resultOf(done) {
    // 对外结果不带 WAL 内部字段（预分配 ids、指纹）；申请记录本身的公开字段照常返回。
    const { plannedPartIds: _planned, sourceFingerprint: _fp, ...proposal } = done
    return {
      sourceId: done.sourceId,
      created: Array.isArray(done.resultPartIds) ? [...done.resultPartIds] : [],
      origin: 'owner',
      proposal,
    }
  }

  /** 推进一个 in-flight 批准意图（调用方必须已持有 LOCK）。返回最新的已完成记录。 */
  async function applyApprovedLocked(prop) {
    const cur = rawGet(prop.id)
    if (!cur) throw invalid(`split proposal ${prop.id} disappeared while applying`)
    if (cur.status !== 'approved' || Array.isArray(cur.resultPartIds)) return cur
    const planned = Array.isArray(cur.plannedPartIds) ? cur.plannedPartIds : []
    if (planned.length === 0) throw invalid(`split proposal ${cur.id} has no planned part ids`)
    const r = await store.applyProposalSplit({
      proposalId: cur.id,
      sourceId: cur.sourceId,
      sourceVersion: cur.sourceVersion,
      sourceContent: cur.sourceContent,
      sourceFingerprint: cur.sourceFingerprint,
      parts: cur.parts,
      partIds: planned,
      sessionId: 'owner:split-proposal:' + cur.id,
    })
    const created = Array.isArray(r?.created) ? r.created : planned
    // 结清 findings 是幂等的；重复执行不会多记。
    if (typeof store.settleFindingsFor === 'function') {
      await store.settleFindingsFor([cur.sourceId, ...created])
    }
    // 同一源条的其他待审批拆分申请已不可能成立，自动驳回并说明。
    // 先于完成标记落盘：这样即使在这里崩溃，恢复重放也还会再扫一遍 pending 兄弟申请。
    for (const other of rawList({ status: 'pending' })) {
      if (other.id === cur.id || other.sourceId !== cur.sourceId) continue
      await store.saveSplitProposal({
        ...other,
        status: 'rejected',
        decidedAt: Date.now(),
        decidedBy: 'system',
        decideNote: CONFLICT_NOTE,
        decideCode: 'source-conflict',
        resultPartIds: null,
      })
    }
    const done = { ...cur, resultPartIds: [...created] }
    await store.saveSplitProposal(done)
    return done
  }

  /** 恢复一个 in-flight 意图；推不动（源条变化/退场）就整条标为 rejected 并写明原因。 */
  async function recoverInFlightLocked(prop) {
    try {
      return await applyApprovedLocked(prop)
    } catch (err) {
      if (err && (err.code === 'MEMORY_SPLIT_INVALID' || err.code === 'MEMORY_SPLIT_STALE')) {
        const rejected = {
          ...prop,
          status: 'rejected',
          decidedAt: Date.now(),
          decidedBy: 'system',
          decideNote: `split could not be completed: ${String(err.message || err)}`.slice(0, 300),
          decideCode: err.staleCode || (err.code === 'MEMORY_SPLIT_INVALID' ? 'parts-invalid' : 'recovery-failed'),
          resultPartIds: null,
        }
        await store.saveSplitProposal(rejected)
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
        /* 存储仍未就绪：留待下一次恢复，不在此处假称成功 */
      }
    }
  }

  /**
   * agent 提交拆分申请。只接受 origin='owner' 的活跃人工记忆；校验全部通过才写一条 pending，
   * 不触碰任何记忆。完全相同的 parts 对同一源条/同一版本重复提交时复用已有 pending（幂等）。
   */
  async function request({ id, sourceId, parts, reason = '', requestedBy = 's2' } = {}) {
    requireTable()
    return withKey(LOCK, async () => {
      const sid = String(sourceId ?? '').trim()
      if (!sid) throw invalid('sourceId is required for a split proposal')
      const src = store.getMemory(sid)
      if (!src) throw invalid(`memory not found: ${sid}`)
      if (src.mergedInto || src.archivedAt || src.validity === 'invalid' || src.validity === 'stale') {
        throw invalid(`memory ${sid} is no longer active and cannot be split`)
      }
      if (src.origin !== 'owner') {
        throw invalid(`split proposals are only for owner manual memories; split derived memory ${sid} directly`)
      }
      const normalized = normalizeSplitProposalParts(parts, src)
      const fingerprint = String(src.fingerprint || '')
      const partsJson = JSON.stringify(normalized)
      for (const prev of rawList({ status: 'pending' })) {
        if (prev.sourceId !== sid) continue
        if (prev.sourceVersion !== src.version || prev.sourceContent !== src.content || prev.sourceFingerprint !== fingerprint) continue
        if (JSON.stringify(prev.parts) !== partsJson) continue
        return { ...prev }
      }
      const rec = {
        id: typeof id === 'string' && id.trim() ? id.trim() : 'sprop-' + randomUUID(),
        sourceId: sid,
        sourceVersion: src.version,
        sourceFingerprint: fingerprint,
        sourceContent: String(src.content ?? ''),
        parts: normalized,
        reason: String(reason ?? '').trim().slice(0, 300),
        requestedBy: String(requestedBy ?? 's2').trim().slice(0, 60) || 's2',
        status: 'pending',
        createdAt: Date.now(),
        decidedAt: null,
        decidedBy: null,
        decideNote: null,
        decideCode: null,
        plannedPartIds: null,
        resultPartIds: null,
      }
      await store.saveSplitProposal(rec)
      return { ...rec }
    })
  }

  /** 列出申请（先恢复所有 in-flight 意图）。原始记录；可应用状态由 applicableOf 给出。 */
  async function list({ status } = {}) {
    if (!store.splitproposals) return []
    return withKey(LOCK, async () => {
      await recoverAllLocked()
      return rawList({ status })
    })
  }

  async function get(id) {
    if (!store.splitproposals) return null
    return withKey(LOCK, async () => {
      const prop = rawGet(id)
      if (!prop) return null
      if (!inFlight(prop)) return prop
      try {
        return await recoverInFlightLocked(prop)
      } catch {
        return rawGet(id)
      }
    })
  }

  /**
   * owner 批准：只批准申请里原样的 parts（不接受改写）。重复点击/并发/已决定都拒绝，
   * 保证一次申请最多拆一次。源条 stale 时抛 code='MEMORY_SPLIT_STALE' 的错并保留 pending
   * （原件与记录都不动）；首版不支持改写 parts 后再批准。
   */
  async function approve(id, { note = '', decidedBy = 'owner' } = {}) {
    requireTable()
    const pid = String(id ?? '').trim()
    if (!pid) throw new Error('split proposal id is required')
    return withKey(LOCK, async () => {
      const prop = rawGet(pid)
      if (!prop) throw new Error(`split proposal not found: ${pid}`)
      if (prop.status === 'pending') {
        validatePending(prop)
        // 预分配拆出条 id；几乎不可能与现有记忆撞 id，撞了就换一个。
        const planned = prop.parts.map(() => {
          let gen = 'mem-' + randomUUID().replace(/-/g, '').slice(0, 12)
          while (store.getMemory(gen)) gen = 'mem-' + randomUUID().replace(/-/g, '').slice(0, 12)
          return gen
        })
        const intent = {
          ...prop,
          status: 'approved',
          decidedAt: Date.now(),
          decidedBy: String(decidedBy || 'owner'),
          decideNote: cleanNote(note),
          decideCode: null,
          plannedPartIds: planned,
          resultPartIds: null,
        }
        await store.saveSplitProposal(intent)
        try {
          const done = await applyApprovedLocked(intent)
          return resultOf(done)
        } catch (err) {
          if (err && (err.code === 'MEMORY_SPLIT_STALE' || err.code === 'MEMORY_SPLIT_INVALID')) {
            // 意图写入后、落地前源条被并发改动（或磁盘上的 parts 被外部写坏）：退回 pending，绝不覆盖。
            const current = rawGet(pid)
            if (current && current.status === 'approved' && !Array.isArray(current.resultPartIds)) {
              await store.saveSplitProposal({
                ...prop,
                status: 'pending',
                decidedAt: null,
                decidedBy: null,
                decideNote: null,
                decideCode: null,
                plannedPartIds: null,
                resultPartIds: null,
              })
            }
            throw coded(`split proposal ${pid} cannot be applied: ${err.message}; reject it instead`, err.code)
          }
          throw err
        }
      }
      if (inFlight(prop)) {
        const done = await recoverInFlightLocked(prop)
        if (done && done.status === 'approved' && Array.isArray(done.resultPartIds)) return resultOf(done)
        throw coded(`split proposal ${pid} cannot be applied: ${done?.decideNote || 'recovery failed'}`, 'MEMORY_SPLIT_STALE')
      }
      throw new Error(`split proposal ${pid} is already ${prop.status}`)
    })
  }

  /** owner 拒绝：只改申请记录，不碰源记忆与任何其他记忆；已批准/恢复中的申请不能再拒绝。 */
  async function reject(id, { note = '', decidedBy = 'owner' } = {}) {
    requireTable()
    const pid = String(id ?? '').trim()
    if (!pid) throw new Error('split proposal id is required')
    return withKey(LOCK, async () => {
      let prop = rawGet(pid)
      if (!prop) throw new Error(`split proposal not found: ${pid}`)
      if (inFlight(prop)) {
        prop = await recoverInFlightLocked(prop)
        if (prop.status === 'approved') throw new Error(`split proposal ${pid} is already approved`)
      }
      if (prop.status !== 'pending') throw new Error(`split proposal ${pid} is already ${prop.status}`)
      const next = {
        ...prop,
        status: 'rejected',
        decidedAt: Date.now(),
        decidedBy: String(decidedBy || 'owner'),
        decideNote: cleanNote(note),
        decideCode: null,
        resultPartIds: null,
      }
      await store.saveSplitProposal(next)
      return { ...next }
    })
  }

  /** 删除申请记录（只允许已决定 approved/rejected 的；pending 必须先拒绝或批准）。不改任何记忆。 */
  async function remove(id) {
    requireTable()
    const pid = String(id ?? '').trim()
    if (!pid) throw new Error('split proposal id is required')
    return withKey(LOCK, async () => {
      let prop = rawGet(pid)
      if (!prop) throw new Error(`split proposal not found: ${pid}`)
      if (inFlight(prop)) {
        prop = await recoverInFlightLocked(prop)
        if (prop.status === 'approved') throw new Error(`split proposal ${pid} is already approved`)
      }
      if (prop.status === 'pending') throw new Error(`split proposal ${pid} is pending; reject it before removing`)
      await store.splitproposals.deleteMany([pid])
      return { id: pid, removed: true }
    })
  }

  return { request, list, get, approve, reject, remove, applicableOf, normalizeParts: normalizeSplitProposalParts }
}
