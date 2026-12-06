import { fingerprintOf, shortId } from './util/fingerprint.js'
import { withKey, upsert } from './util/cas.js'

/**
 * 记忆库读写层：两张业务表 + 一张水位表。所有写都在 withKey(会话/记忆) 内做，
 * 保证与 DSH 的"每 domain 一条写入链"叠加后，get→判→put/update 无竞态。
 */
export class Store {
  constructor({ memories, candidates, progress, findings, runs, s2state }) {
    this.memories = memories
    this.candidates = candidates
    this.progress = progress
    this.findings = findings
    this.runs = runs
    this.s2state = s2state
  }

  getProgress(sessionId) {
    const p = this.progress.get(sessionId)
    return p ? { ...p } : { lastProcessedSeq: -1, lastVerifiedTurn: -1, updatedAt: 0 }
  }

  async setProgress(sessionId, patch) {
    await withKey('progress:' + sessionId, async () => {
      await upsert(
        this.progress,
        sessionId,
        () => ({ lastProcessedSeq: -1, lastVerifiedTurn: -1, updatedAt: Date.now(), ...patch }),
        (cur) => ({ ...cur, ...patch, updatedAt: Date.now() }),
      )
    })
  }

  /** 落一条候选料（pending）。返回记录。 */
  async addCandidate(sessionId, base) {
    const rec = {
      id: shortId('cand', sessionId + ':' + base.turn + ':' + base.topic),
      sessionId,
      cwd: base.cwd || '',
      turn: base.turn,
      seqStart: base.seqStart,
      seqEnd: base.seqEnd,
      topic: base.topic,
      summary: base.summary,
      rationale: base.rationale || '',
      signals: Array.isArray(base.signals) ? base.signals : [],
      stage: 'pending',
      skipReason: null,
      verifyVerdict: null,
      verifyNote: null,
      auditResult: null,
      memoryId: null,
      createdAt: Date.now(),
    }
    await withKey('cand:' + rec.id, () => this.candidates.put(rec.id, rec))
    return rec
  }

  /** 记一条"被跳过"的留痕（不静默跳过，见 ARCHITECTURE 8.3.2）。 */
  async addSkipped(sessionId, base, reason) {
    const rec = {
      id: shortId('cand', sessionId + ':skip:' + base.turn + ':' + reason),
      sessionId,
      cwd: base.cwd || '',
      turn: base.turn,
      seqStart: base.seqStart,
      seqEnd: base.seqEnd,
      topic: 'skipped',
      summary: '',
      rationale: '',
      signals: [],
      stage: 'skipped',
      skipReason: reason,
      verifyVerdict: null,
      verifyNote: null,
      auditResult: null,
      memoryId: null,
      createdAt: Date.now(),
    }
    await withKey('cand:' + rec.id, () => this.candidates.put(rec.id, rec))
    return rec
  }

  /** 拿某会话某轮的全部候选（用于 ① 复核）。 */
  candidatesOfTurn(sessionId, turn) {
    const out = []
    for (const [, c] of this.candidates.entries()) {
      if (c.sessionId === sessionId && c.turn === turn) out.push(c)
    }
    return out
  }

  /** 存在则更新候选，不存在则忽略。 */
  async patchCandidate(id, patch) {
    await withKey('cand:' + id, async () => {
      const cur = this.candidates.get(id)
      if (!cur) return
      await this.candidates.update(id, () => ({ ...cur, ...patch }))
    })
  }

  /** 同指纹是否已有记忆（S1 表小，直接扫）。 */
  findByFingerprint(fp) {
    for (const [id, m] of this.memories.entries()) if (m.fingerprint === fp) return { id, ...m }
    return null
  }

  /**
   * 由一条内容生成记忆（带指纹、版本 1、需求复核标记）。
   * 撞同指纹时仍写，但标 duplicateOf（见 ARCHITECTURE 5 / fig11 裁决表）。
   */
  async createMemory({ domain, domainKey, content, summary, confidence, validity, needsReview, provenance, sessionId }) {
    const fp = fingerprintOf(content)
    const now = Date.now()
    // id 必须全局唯一：不能只用 fp 派生，否则两个会话产出同指纹内容时会互相覆盖（本表是 append 型，重复靠 duplicateOf 标）。
    const id = shortId('mem', sessionId + ':' + fp + ':' + now + ':' + Math.random())
    const dup = this.findByFingerprint(fp)
    const rec = {
      id,
      domain,
      domainKey: domainKey || '',
      content,
      summary: summary || content.slice(0, 120),
      confidence: Math.max(0, Math.min(1, confidence)),
      validity: validity || 'valid',
      fingerprint: fp,
      version: 1,
      provenance,
      mergedInto: null,
      duplicateOf: dup ? dup.id : null,
      needsReview: !!needsReview,
      questioned: false,
      questionedBy: null,
      questionedNote: null,
      questionedAt: null,
      embedding: null,
      createdAt: now,
      updatedAt: now,
    }
    await withKey('mem:' + fp, async () => {
      const again = this.findByFingerprint(fp)
      if (again) rec.duplicateOf = again.id
      await this.memories.put(rec.id, rec)
    })
    return rec
  }

  async patchMemory(id, patch) {
    await withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return
      await this.memories.update(id, () => ({ ...cur, ...patch, version: cur.version + 1, updatedAt: Date.now() }))
    })
  }

  /**
   * 举旗：只把 questioned 置 true，绝不动 validity。
   * 用户裁定——① 无权判死一条记忆，只能"举旗"；记忆仍然 valid、仍然被召回，
   * 召回时把标记带给模型由它自己掂量。摘旗/判死归主流程 ⑧。
   */
  async questionMemory(id, { by, note } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      await this.memories.update(id, () => ({
        ...cur,
        questioned: true,
        questionedBy: by || 'verify',
        questionedNote: note || null,
        questionedAt: Date.now(),
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return this.memories.get(id)
    })
  }

  /**
   * 改有效性：对话 agent 与主流程都能用。
   * 与 questionMemory 的区别：questionMemory 只举旗（validity 不动），这个直接改 validity。
   * 按用户裁定——①（pre-step 复核）只能用 questionMemory；对话 agent 的记忆接口两者都能用。
   */
  async setValidity(id, validity, { by, note } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      await this.memories.update(id, () => ({
        ...cur,
        validity,
        questioned: validity === 'questioned' ? true : cur.questioned,
        questionedBy: by || cur.questionedBy,
        questionedNote: note || cur.questionedNote,
        questionedAt: validity === 'questioned' ? Date.now() : cur.questionedAt,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return this.memories.get(id)
    })
  }

  /** 请求复核：置 needsReview，不动 validity。 */
  async markForReview(id, { by, note } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      await this.memories.update(id, () => ({
        ...cur,
        needsReview: true,
        questionedBy: by || cur.questionedBy,
        questionedNote: note || cur.questionedNote,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return this.memories.get(id)
    })
  }

  /** 复核结清：摘掉 needsReview；可选升/降置信度。主流程与对话 agent 都能用。 */
  async settleReview(id, { confidence, by, note } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      const next = {
        ...cur,
        needsReview: false,
        questionedBy: by || cur.questionedBy,
        questionedNote: note || cur.questionedNote,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }
      if (typeof confidence === 'number') next.confidence = Math.max(0, Math.min(1, confidence))
      await this.memories.update(id, () => next)
      return this.memories.get(id)
    })
  }

  /**
   * 召回时给模型看的文本：每条记忆前面挂上它的置信/有效性/被质疑标记。
   * 标记必须在文本里，不能只存在字段里——模型看到的就是这段字符串。
   */
  static recallLine(m) {
    const conf =
      m.confidence >= 0.8 ? '确认正确' : m.confidence >= 0.6 ? '好像正确' : m.confidence >= 0.4 ? '刚发生' : '存疑'
    const tags = [m.domain + ':' + (m.domainKey || '*'), conf]
    if (m.validity === 'questioned' || m.questioned) tags.push('被质疑')
    if (m.validity === 'invalid') tags.push('已失效')
    if (m.validity === 'stale') tags.push('已过时')
    if (m.needsReview) tags.push('待复核')
    return '[' + tags.join(' · ') + '] ' + m.content
  }

  stats() {
    let mem = 0, cand = 0, pending = 0
    for (const [, m] of this.memories.entries()) { mem++; void m }
    for (const [, c] of this.candidates.entries()) { cand++; if (c.stage === 'pending') pending++ }
    return { memories: mem, candidates: cand, pending }
  }

  // ---------------- S2 主流程用到的查询与写入 ----------------

  /** 全库快照（审查、合并都要整批看，S2 规模下直接扫）。 */
  allMemories() {
    const out = []
    for (const [id, m] of this.memories.entries()) out.push({ id, ...m })
    return out
  }

  getMemory(id) {
    const m = this.memories.get(id)
    return m ? { id, ...m } : null
  }

  /** 按 domain + domainKey 分组，合并环节按组处理。 */
  groupByScope(list) {
    const map = new Map()
    for (const m of list) {
      const key = m.domain + '\u0000' + (m.domainKey || '')
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(m)
    }
    return map
  }

  /** 某工作区里还没被审核的候选条数（积压触发的判据）。 */
  backlogCount(cwd) {
    let n = 0
    for (const [, c] of this.candidates.entries()) {
      if (c.cwd === cwd && c.stage === 'pending') n++
    }
    return n
  }

  /**
   * 列出某工作区里卡住的候选。
   *
   * `pendingCandidates` 的用途是给积压触发一个明确的处理清单：这些候选
   * 的 `turn` 往往已经落在 `lastVerifiedTurn` 水位之下，① 再也不会回头
   * 审它们（水位是单向的）。没有这个清单，积压触发只能把会话列表丢给
   * agent，而 agent 无从知道"哪几条是没人认领的"。
   *
   * 按 cwd 过滤；`limit` 防止一次塞太多进 prompt。
   */
  pendingCandidates(cwd, limit = 30) {
    const out = []
    for (const [id, c] of this.candidates.entries()) {
      if (c.stage !== 'pending') continue
      if (cwd && c.cwd !== cwd) continue
      out.push({ id, ...c })
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    return out.slice(0, limit)
  }

  /** 挂在"待处理"标记上的记忆：needsReview 或 questioned。 */
  flaggedMemories() {
    const out = []
    for (const [id, m] of this.memories.entries()) {
      if (m.needsReview || m.questioned) out.push({ id, ...m })
    }
    return out
  }

  /** 合并：保留 keep，其余并入并标 mergedInto。 */
  async mergeMemories({ keepId, mergeIds, content, summary, confidence, confidenceFloor }) {
    const keep = this.memories.get(keepId)
    if (!keep) return null
    const merged = []
    for (const id of mergeIds) {
      const victim = this.memories.get(id)
      if (!victim || id === keepId) continue
      merged.push(id)
    }
    for (const id of merged) {
      await withKey('mem:' + id, async () => {
        const cur = this.memories.get(id)
        if (!cur) return
        await this.memories.update(id, () => ({
          ...cur,
          mergedInto: keepId,
          version: cur.version + 1,
          updatedAt: Date.now(),
        }))
      })
    }
    await this.patchMemory(keepId, {
      content,
      summary: summary || content.slice(0, 120),
      // 合并不能提高可信度：取被合并各条里最低的那个。
      confidence: typeof confidenceFloor === 'number' ? Math.min(confidenceFloor, confidence ?? confidenceFloor) : confidence,
      fingerprint: fingerprintOf(content),
    })
    return { keepId, merged }
  }

  /** 拆分：原条标 mergedInto 指向第一条拆出的，拆出的各条独立。 */
  async splitMemory({ sourceId, parts, sessionId }) {
    const src = this.memories.get(sourceId)
    if (!src) return null
    const created = []
    for (const p of parts) {
      const rec = await this.createMemory({
        domain: p.domain || src.domain,
        domainKey: p.domainKey || src.domainKey,
        content: p.content,
        summary: p.summary,
        confidence: typeof p.confidence === 'number' ? Math.min(p.confidence, src.confidence) : src.confidence,
        validity: src.validity,
        needsReview: src.needsReview,
        provenance: src.provenance,
        sessionId,
      })
      created.push(rec)
    }
    if (created.length > 0) {
      await this.patchMemory(sourceId, { mergedInto: created[0].id })
    }
    return { sourceId, created: created.map((r) => r.id) }
  }

  // ---------------- findings / runs / 主流程状态 ----------------

  async addFinding(rec) {
    await withKey('finding:' + rec.id, () => this.findings.put(rec.id, rec))
    return rec
  }

  async patchFinding(id, patch) {
    await withKey('finding:' + id, async () => {
      const cur = this.findings.get(id)
      if (!cur) return
      await this.findings.update(id, () => ({ ...cur, ...patch }))
    })
  }

  openFindings() {
    const out = []
    for (const [id, f] of this.findings.entries()) if (f.status === 'open') out.push({ id, ...f })
    return out
  }

  async startRun(rec) {
    await withKey('run:' + rec.id, () => this.runs.put(rec.id, rec))
    return rec
  }

  async finishRun(id, patch) {
    await withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return
      await this.runs.update(id, () => ({ ...cur, ...patch, endedAt: Date.now() }))
    })
  }

  /**
   * 插件启动时把上一进程遗留的 running 记录收尾。
   *
   * 运行中的记录只活在内存里（AbortController + 队列），进程一退出就没人能推进它。
   * 不收尾的话 runs 表会永久留着"假活"的记录，`s2_status` 和排查都会被误导
   * ——比如重载插件打断的那次运行，看起来像"卡住了"，其实早就没了。
   */
  async reapOrphanRuns(now = Date.now()) {
    const stale = []
    for (const [id, r] of this.runs.entries()) if (r.status === 'running') stale.push({ id, r })
    for (const { id, r } of stale) {
      await withKey('run:' + id, async () => {
        const cur = this.runs.get(id)
        if (!cur || cur.status !== 'running') return
        await this.runs.update(id, () => ({
          ...cur,
          status: 'skipped',
          detail: 'orphaned: process ended before this run finished',
          endedAt: now,
        }))
      })
    }
    return stale.length
  }

  /**
   * 主流程单行状态。`update` 只对已存在的键生效，所以空库时先 put 再 update。
   * 所有读改写都在 withKey('s2state') 内做，与 DSH 的 domain 写入链叠加后无竞态。
   */
  getS2State() {
    const s = this.s2state.get('global')
    return s
      ? { lastCollectError: null, ...s }
      : {
          lastFullScanAt: 0,
          lastScanCursor: null,
          lastBacklogScanAt: 0,
          lastIdleScanAt: 0,
          lastCollectError: null,
          updatedAt: 0,
        }
  }

  async setS2State(patch) {
    await withKey('s2state', async () => {
      const cur = this.s2state.get('global')
      const now = Date.now()
      if (!cur) {
        await this.s2state.put('global', {
          lastFullScanAt: 0,
          lastScanCursor: null,
          lastBacklogScanAt: 0,
          lastIdleScanAt: 0,
          lastCollectError: null,
          ...patch,
          updatedAt: now,
        })
        return
      }
      await this.s2state.update('global', () => ({ ...cur, ...patch, updatedAt: now }))
    })
  }
}
