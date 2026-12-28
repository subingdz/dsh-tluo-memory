import { fingerprintOf, shortId } from './util/fingerprint.js'
import { withKey, upsert } from './util/cas.js'
import { LIMITS } from './schema.js'
import { FEEDBACK_LOCK_KEY, creditOfScore, penaltyOfScore, round4 } from './reinforce.js'
import { emptyForgetCounts, forgetTokens, redactText } from './forget.js'
import { dutyBucketsFor, emptyDutyBuckets, usageDuty } from './usage-duty.js'
import { equivalentTokens, plannedEquivalent } from './usage-guard.js'
import { isDeepStrictEqual } from 'node:util'
import { meterToLedgerUsage, normalizeLedger } from './s2/ledger.js'

/** B4：返回给调用方的 run 记录做深拷贝，避免调用方改动 store 内的对象。 */
function cloneRunRecord(run) {
  if (run == null) return run
  try {
    return JSON.parse(JSON.stringify(run))
  } catch {
    return run
  }
}

/**
 * B4：run 是否带完整的跨运行恢复元数据。
 * 旧行/半截快照（缺 role/scope/sessionIds/pending 或 resume.version 不是 1）
 * 一律不可续，不能凭猜测补快照。
 */
function hasCompleteRecoveryMetadata(run) {
  if (!run || typeof run !== 'object') return false
  const task = run.task
  if (!task || typeof task !== 'object' || Array.isArray(task)) return false
  if (typeof task.role !== 'string' || !task.role.trim()) return false
  if (typeof task.scope !== 'string' || !task.scope.trim()) return false
  if (!Array.isArray(task.sessionIds)) return false
  if (!Array.isArray(task.pending)) return false
  const resume = run.resume
  if (!resume || typeof resume !== 'object' || Array.isArray(resume)) return false
  if (resume.version !== 1) return false
  return true
}

/** B4：台账里是否还有未决/待核对的副作用意图。 */
function hasPendingIntents(run) {
  const intents = run?.ledger?.intents
  return Boolean(intents && typeof intents === 'object' && !Array.isArray(intents) && Object.keys(intents).length > 0)
}

/**
 * B4 prune：只允许淘汰终态历史。running/interrupted 永远保留；
 * completed 且仍有待应用 completion（completion 存在但 appliedAt 为空）也保留。
 * 没有 completion 的旧 completed 记录按终态历史处理。
 */
function isPrunableRun(run) {
  if (!run || typeof run !== 'object') return false
  if (run.status === 'running' || run.status === 'interrupted') return false
  if (run.status === 'completed') {
    const completion = run.resume?.completion
    if (completion && !completion.appliedAt) return false
  }
  return true
}

/**
 * Acquire several withKey lock chains at once, in a fixed (sorted) order, and run
 * `fn` while holding all of them. Every multi-key operation in this module goes
 * through here so two flows that touch the same set of memories can never take
 * the same locks in opposite order (no deadlock), and all of them share one lock
 * domain with single-id writers (patch/merge/split/forget).
 */
export function withLocks(keys, fn) {
  const ordered = [...new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean).map(String))].sort()
  const acquire = (index) =>
    index >= ordered.length ? Promise.resolve().then(() => fn()) : withKey(ordered[index], () => acquire(index + 1))
  return acquire(0)
}

/** Run `fn` while holding `mem:<id>` for every memory id in `ids`. */
export function withMemoryLocks(ids, fn) {
  return withLocks((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map((id) => 'mem:' + String(id)), fn)
}

/**
 * owner 亲手录入的记忆（origin='owner'）：原文与归属只能由 owner 自己改。
 *
 * 程序与整理 agent 仍可改打分、档位、置信度、有效性与举旗等派生字段
 * （因此这些字段不在此列表里）；但正文、摘要、关键词、作用域与身份字段一旦被
 * 程序改写，就不再是 owner 当初写的那条记忆。合并/拆分另有整条禁令。
 */
export const OWNER_PROTECTED_FIELDS = Object.freeze([
  'content',
  'summary',
  'keywords',
  'domain',
  'domainKey',
  'fingerprint',
  'origin',
  'provenance',
  'duplicateOf',
  'mergedInto',
])

/** 返回本次 patch 中不允许程序改动的 owner 原文/归属字段。 */
export function protectedOwnerFields(memory, patch, actor = 'system') {
  if (!memory || memory.origin !== 'owner' || actor === 'owner' || !patch || typeof patch !== 'object') return []
  return Object.keys(patch).filter((k) => OWNER_PROTECTED_FIELDS.includes(k))
}

function assertOwnerPatchAllowed(memory, patch, actor) {
  const blocked = protectedOwnerFields(memory, patch, actor)
  if (blocked.length) {
    throw new Error(
      `owner manual memory ${memory.id} is read-only for agents: cannot change ${blocked.join(', ')}; only the owner may edit its original text, summary, keywords or scope`,
    )
  }
}

/**
 * 写入侧的长度闸门（ARCHITECTURE 8.1.1 第 15 条）。
 *
 * 为什么在这里而不是在提示词里：mnemon 的事故就是"只有提示词、没有代码兜底"，
 * 于是整段回答被当成一条记忆写进去，占掉 78% 的常驻预算。超限时**拒绝写入并报错**，
 * 让写者去拆，而不是静默截断——静默截断会让调用方以为写成功了。
 */
function assertLengths({ content, summary }) {
  if (typeof content === 'string' && content.length > LIMITS.contentChars) {
    throw new Error(
      `memory content too long: ${content.length} chars > ${LIMITS.contentChars}; split it into several memories`,
    )
  }
  if (typeof summary === 'string' && summary.length > LIMITS.summaryChars) {
    throw new Error(`memory summary too long: ${summary.length} chars > ${LIMITS.summaryChars}`)
  }
}

/** 关键词入库前的清洗：去空白、去空串、去重、截断到上限。只存原文，不归一化。 */
function cleanKeywords(input) {
  if (!Array.isArray(input)) return []
  const seen = new Set()
  const out = []
  for (const raw of input) {
    const kw = String(raw ?? '').trim()
    if (!kw) continue
    if (seen.has(kw)) continue
    seen.add(kw)
    out.push(kw)
    if (out.length >= LIMITS.keywords) break
  }
  return out
}

/** 写入前对 patch 做同样的长度/关键词校验，返回可以安全落盘的副本。 */
function sanitizePatch(patch) {
  if (!patch || typeof patch !== 'object') return {}
  const out = { ...patch }
  if ('content' in out || 'summary' in out || 'keywords' in out) {
    assertLengths({ content: out.content, summary: out.summary })
  }
  if ('keywords' in out) out.keywords = cleanKeywords(out.keywords)
  return out
}

function storedCounter(v) {
  const c = { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  for (const key of Object.keys(c)) {
    const n = Number(v?.[key])
    c[key] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  return c
}

function storedPlan(v) {
  const c = { calls: 0, tokens: 0, units: 0 }
  for (const key of Object.keys(c)) {
    const n = Number(v?.[key])
    c[key] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  // 旧账没有折算预期：当时存的就是原始 tokens 预期，不能当零预算。
  if (!c.units) c.units = c.tokens
  return c
}

function localDateKey(now) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

const HISTORY_DAY_RE = /^\d{4}-\d{2}-\d{2}$/

function storedKindCounters(v) {
  const out = {}
  if (!v || typeof v !== 'object') return out
  for (const [kind, raw] of Object.entries(v)) out[kind] = storedCounter(raw)
  return out
}

function storedHistory(v) {
  const out = {}
  if (!v || typeof v !== 'object') return out
  for (const [day, entry] of Object.entries(v)) {
    if (!HISTORY_DAY_RE.test(day) || !entry || typeof entry !== 'object') continue
    out[day] = {
      total: storedCounter(entry.total),
      byDuty: dutyBucketsFor(entry),
      byKind: storedKindCounters(entry.byKind),
    }
  }
  return out
}

function hasUsageCounters(c) {
  return c.calls > 0 || c.tokens > 0 || c.inputTokens > 0 || c.outputTokens > 0 || c.cacheReadTokens > 0 || c.cacheWriteTokens > 0
}

/** Keep today within today's counters and this month within the month's; old periods roll over. */
function usageLedgerFor(prior, day, month) {
  const sameDay = !!prior && prior.day === day
  const sameMonth = !!prior && prior.month === month
  // 日轮转时把上一天完整归档（总量 + 按职责 + 按环节）；过去的天不再被月轮转清掉。
  const history = storedHistory(prior?.history)
  if (prior?.day && prior.day !== day && HISTORY_DAY_RE.test(prior.day) && hasUsageCounters(storedCounter(prior.total))) {
    history[prior.day] = {
      total: storedCounter(prior.total),
      byDuty: dutyBucketsFor(prior),
      byKind: storedKindCounters(prior.byKind),
    }
  }
  return {
    day,
    month,
    total: sameDay ? storedCounter(prior.total) : storedCounter(),
    monthTotal: sameMonth ? storedCounter(prior.monthTotal) : storedCounter(),
    byRole: sameDay && prior.byRole ? { ...prior.byRole } : {},
    byKind: sameDay && prior.byKind ? { ...prior.byKind } : {},
    monthByKind: sameMonth && prior.monthByKind ? { ...prior.monthByKind } : {},
    byDuty: sameDay ? dutyBucketsFor(prior) : emptyDutyBuckets(),
    history,
    forecast: {
      day: sameDay ? storedPlan(prior.forecast?.day) : storedPlan(),
      month: sameMonth ? storedPlan(prior.forecast?.month) : storedPlan(),
    },
  }
}

/**
 * owner 面板的「有用 / 没用」两态反馈（A1，2026-12-26）。
 *
 * 只复用现有 feedback 表（kind='judged'、source='owner'、sessionId='owner-panel'），
 * 不新增表、不升级 schema。每条记忆恒只占一行，键为 `fbo:<memoryId>`：
 *   - useful    → score 0.7，note「owner 标记：有用（帮上忙）」；
 *   - unhelpful → score 0.3，note「owner 标记：没用（没帮上忙）」。
 * 两档分数刻意远离 0 / 1：owner 说的是「这一次帮没帮上忙」，不是「关键」或「反作用」。
 * 这份记录只供 owner 查看与改评：不参与 ⑦ 强化（aggregateFeedbackStats 排除 owner 行）、
 * 不进入 foldFeedback 的终身统计（owner 行常驻，直到改评/显式删除/记忆被遗忘）。
 */
export const OWNER_FEEDBACK_SESSION_ID = 'owner-panel'
export const OWNER_FEEDBACK_SCORES = Object.freeze({ useful: 0.7, unhelpful: 0.3 })
export const OWNER_FEEDBACK_NOTES = Object.freeze({
  useful: 'owner 标记：有用（帮上忙）',
  unhelpful: 'owner 标记：没用（没帮上忙）',
})
export const OWNER_FEEDBACK_RATINGS = Object.freeze(['useful', 'unhelpful'])

/** owner 反馈行的稳定键：一条记忆最多一行，改评只更新这一行。 */
export function ownerFeedbackKey(memoryId) {
  return 'fbo:' + String(memoryId ?? '').trim()
}

/** 把落盘的 judged 分数映射回面板两态；只有本模块写入的 0.7 / 0.3 有对应评价。 */
export function ownerRatingOfScore(score) {
  if (score === OWNER_FEEDBACK_SCORES.useful) return 'useful'
  if (score === OWNER_FEEDBACK_SCORES.unhelpful) return 'unhelpful'
  return null
}

/**
 * 记忆库读写层：两张业务表 + 一张水位表。所有写都在 withKey(会话/记忆) 内做，
 * 保证与 DSH 的"每 domain 一条写入链"叠加后，get→判→put/update 无竞态。
 */
export class Store {
  constructor({ memories, candidates, progress, findings, runs, s2state, bplans, pins, feedback, feedbackstats, reinforce, forgetlog, mergeproposals, splitproposals }) {
    this.memories = memories
    this.candidates = candidates
    this.progress = progress
    this.findings = findings
    this.runs = runs
    this.s2state = s2state
    this.bplans = bplans
    this.pins = pins
    this.feedback = feedback
    this.feedbackstats = feedbackstats
    this.reinforce = reinforce
    this.forgetlog = forgetlog
    this.mergeproposals = mergeproposals
    this.splitproposals = splitproposals
    // 正在物理遗忘、但尚未删掉本体（先清引用）的记忆 id。其他短锁写入方据此拒绝
    // 把已进入遗忘流程的记忆重新挂回 B 名单、候选料或审查结论。
    this._forgettingMemoryIds = new Set()
    // 启动时就恢复上次崩溃/失败留下的删除意图标记，避免恢复动作开始前有写入把引用挂回去。
    if (this.forgetlog?.entries) {
      for (const [, rec] of this.forgetlog.entries()) {
        if (rec?.state === 'pending' && rec.memoryId) this._forgettingMemoryIds.add(String(rec.memoryId))
      }
    }
  }

  /** 记忆仍存在且没有处在"清理引用→删除本体"的途中。 */
  isMemoryAlive(id) {
    const key = String(id ?? '')
    return Boolean(key && this.memories?.get(key) && !this._forgettingMemoryIds.has(key))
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

  /** 某会话的全部候选（idle 角色的阅读材料与"待处理"清单都从这里来）。 */
  candidatesOfSession(sessionId) {
    const out = []
    for (const [id, c] of this.candidates.entries()) {
      if (c.sessionId !== sessionId) continue
      out.push({ id, ...c })
    }
    out.sort((a, b) => (a.turn || 0) - (b.turn || 0) || (a.createdAt || 0) - (b.createdAt || 0))
    return out
  }

  /** 存在则更新候选，不存在则忽略。 */
  async patchCandidate(id, patch) {
    await withKey('cand:' + id, async () => {
      const cur = this.candidates.get(id)
      if (!cur) return
      const next = { ...cur, ...patch }
      // 并发写入的候选料不能再指向一条正在被遗忘的记忆。
      if (next.memoryId != null && !this.isMemoryAlive(next.memoryId)) delete next.memoryId
      await this.candidates.update(id, () => next)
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
  async createMemory({ id, domain, domainKey, content, summary, keywords, confidence, validity, needsReview, provenance, sessionId, origin = 'derived', recall, salience }) {
    const text = String(content ?? '')
    const sum = String(summary ?? '')
    assertLengths({ content: text, summary: sum, keywords })
    const fp = fingerprintOf(text)
    const now = Date.now()
    // id 必须全局唯一：不能只用 fp 派生，否则两个会话产出同指纹内容时会互相覆盖（本表是 append 型，重复靠 duplicateOf 标）。
    // 拆分申请的 WAL 需要预先分配拆出条 id：恢复时按这套 id 判断"已建到哪一步"。
    // 普通创建仍是随机短 id，行为不变。
    const recId = typeof id === 'string' && id.trim() ? id.trim() : shortId('mem', sessionId + ':' + fp + ':' + now + ':' + Math.random())
    const dup = this.findByFingerprint(fp)
    const rec = {
      id: recId,
      domain,
      domainKey: domainKey || '',
      origin: origin === 'owner' ? 'owner' : 'derived',
      content: text,
      summary: sum || text.slice(0, 120),
      keywords: cleanKeywords(keywords),
      ...(recall ? { recall } : {}),
      ...(typeof salience === 'number' ? { salience } : {}),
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

  async patchMemory(id, patch, { actor = 'system', expectVersion } = {}) {
    const safe = sanitizePatch(patch)
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      assertOwnerPatchAllowed(cur, safe, actor)
      // CAS：调用方若给出读到的那一版，而写的时候版本已经变了，绝不覆盖更新后的
      // 内容（调用方应改用 applyMemoryPatch 走举旗冲突），而是抛版本冲突。
      if (typeof expectVersion === 'number' && cur.version !== expectVersion) {
        const err = new Error(
          `memory ${id} version conflict: expected ${expectVersion} but found ${cur.version}; refusing to overwrite a newer revision`,
        )
        err.code = 'MEMORY_VERSION_CONFLICT'
        err.memoryId = id
        err.expectedVersion = expectVersion
        err.currentVersion = cur.version
        throw err
      }
      const next = { ...cur, ...safe, version: cur.version + 1, updatedAt: Date.now() }
      await this.memories.update(id, () => next)
      return this.memories.get(id)
    })
  }

  /**
   * 带版本校验的改：给"我读完到我要写"之间可能被别人插队的地方用。
   *
   * `expectVersion` 是调用方读到的那一版；写的时候如果已经不是这一版，
   * 说明有另一条流程先改了它。这时**不覆盖**，而是把这条标成「被质疑」，
   * 把最新内容留给下一个读它的人判断——这正是"不一致就举旗"的落点。
   */
  async applyMemoryPatch(id, patch, { expectVersion, by, note, actor = 'system' } = {}) {
    const safe = sanitizePatch(patch)
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return { status: 'missing' }
      assertOwnerPatchAllowed(cur, safe, actor)
      if (typeof expectVersion === 'number' && cur.version !== expectVersion) {
        await this.memories.update(id, () => ({
          ...cur,
          questioned: true,
          questionedBy: by || 'conflict',
          questionedNote: note || '两条流程同时改这一条，保留后写入的内容并标为被质疑',
          questionedAt: Date.now(),
          version: cur.version + 1,
          updatedAt: Date.now(),
        }))
        return { status: 'conflicted', memory: this.memories.get(id) }
      }
      await this.memories.update(id, () => ({
        ...cur,
        ...safe,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return { status: 'updated', memory: this.memories.get(id) }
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
      // 迟到举旗只写 questioned 元数据，不能刷新退场时间，否则会无限推迟 ⑧ 的保留期。
      const retired = !!(cur.mergedInto || cur.archivedAt || cur.validity === 'invalid' || cur.validity === 'stale')
      await this.memories.update(id, () => ({
        ...cur,
        questioned: true,
        questionedBy: by || 'verify',
        questionedNote: note || null,
        questionedAt: Date.now(),
        version: cur.version + 1,
        updatedAt: retired ? cur.updatedAt : Date.now(),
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
   * S2 的 memory_confirm：摘掉"待复核"与"被质疑"两类旗标，可顺带更新置信度。
   * 这三项必须一次写完：分开写时，第二步冲突会留下"已结清待复核、却重新被质疑"
   * 的半确认状态。只做一次 update；写入失败则原记录与版本都保持不变。
   */
  async confirmMemory(id, { confidence, by = 's2', note } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      const next = {
        ...cur,
        needsReview: false,
        questioned: false,
        questionedBy: null,
        questionedNote: null,
        questionedAt: null,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }
      if (typeof confidence === 'number' && Number.isFinite(confidence)) {
        next.confidence = Math.max(0, Math.min(1, confidence))
      }
      // 保留可选说明字段的接口形态（当前确认不写备注，确认后旗标一律清空）。
      void by
      void note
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
      // 只统计仍可处理的条目：已合并/归档/失效/过时的条目即使残留旧旗标，也不再是待办。
      if (m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale') continue
      if (m.needsReview || m.questioned) out.push({ id, ...m })
    }
    return out
  }

  /** 合并：保留 keep，其余并入并标 mergedInto。整组参与者同域且活跃才执行，先校验后写入。 */
  async mergeMemories(args) {
    const parsed = this._parseMergeArgs(args)
    // 全部参与者在同一锁域内：先按字典序拿 mem:<id> 锁，再重读、整组校验，最后才写。
    return withMemoryLocks([parsed.keepKey, ...parsed.victimIds], () => this._applyMergeLocked(args, parsed, {}))
  }

  _parseMergeArgs({ keepId, mergeIds, content } = {}) {
    const keepKey = String(keepId ?? '')
    const text = typeof content === 'string' ? content.trim() : ''
    if (!keepKey) throw new Error('mergeMemories: keepId is required')
    if (!Array.isArray(mergeIds) || mergeIds.length === 0) {
      throw new Error('mergeMemories: at least one merge id is required')
    }
    if (!text) throw new Error('mergeMemories: merged content is required')
    const rawIds = mergeIds.map((id) => String(id ?? ''))
    if (rawIds.some((id) => !id)) throw new Error('mergeMemories: merge ids must be non-empty')
    const dupes = [...new Set(rawIds.filter((id, i) => rawIds.indexOf(id) !== i))]
    if (dupes.length > 0) throw new Error(`mergeMemories: duplicate merge id: ${dupes.join(', ')}`)
    const victimIds = [...new Set(rawIds)]
    if (victimIds.includes(keepKey)) throw new Error(`mergeMemories: merge ids must not include the keep memory (${keepKey})`)
    return { keepKey, victimIds }
  }

  /**
   * 合并申请的落地原语：在调用方（merge-proposals）已持有申请锁、并且已通过
   * 同类校验后调用；自己取全部参与者的 mem 锁并做幂等重放。
   * - 受害者已经 mergedInto=keep 视为上一次崩溃前已完成的步骤（重放时跳过）；
   * - origin 升级、举旗、最低置信度全部在锁内从参与者现态派生，并和正文更新在同一
   *   次 keep 写入里完成；调用方不得传入锁外算好的快照；
   * - 重放时若 keep 已经是目标状态则不再自增版本号；
   * - 任何一步失败都会回滚本轮已写入的参与者，然后抛出带 code=MEMORY_MERGE_INVALID 的错。
   */
  async applyProposalMerge({ keepId, mergeIds, content, summary }) {
    const args = { keepId, mergeIds, content, summary, actor: 'owner' }
    const parsed = this._parseMergeArgs(args)
    return withMemoryLocks([parsed.keepKey, ...parsed.victimIds], () =>
      this._applyMergeLocked(args, parsed, { idempotent: true }),
    )
  }

  async _applyMergeLocked(
    { keepId, mergeIds, content, summary, confidence, actor = 'system' },
    parsed,
    { idempotent = false } = {},
  ) {
    const keepKey = parsed ? parsed.keepKey : String(keepId ?? '')
    const victimIds = parsed
      ? parsed.victimIds
      : [...new Set((Array.isArray(mergeIds) ? mergeIds : []).map((id) => String(id ?? '')))]
    const text = typeof content === 'string' ? content.trim() : ''
    const curKeep = this.memories.get(keepKey)
    const isRetired = (m) => !!(m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale')
    const fail = (message) => {
      const err = new Error(message)
      err.code = 'MEMORY_MERGE_INVALID'
      return err
    }
    if (!curKeep) throw fail(`memory not found: ${keepKey}`)
    if (isRetired(curKeep)) throw fail(`memory ${keepKey} is no longer active and cannot be merged into`)
    const victims = []
    for (const id of victimIds) {
      const victim = this.memories.get(id)
      if (!victim) throw fail(`memory not found: ${id}`)
      const alreadyApplied = idempotent && victim.mergedInto === keepKey
      if (!alreadyApplied && isRetired(victim)) throw fail(`memory ${id} is no longer active and cannot be merged`)
      if (victim.domain !== curKeep.domain || victim.domainKey !== curKeep.domainKey) {
        throw fail(
          `refusing cross-domain merge: ${id} is ${victim.domain}:${victim.domainKey}, keep is ${curKeep.domain}:${curKeep.domainKey}`,
        )
      }
      victims.push({ id, memory: victim, alreadyApplied })
    }
    const anyOwner = curKeep.origin === 'owner' || victims.some((v) => v.memory.origin === 'owner')
    if (actor !== 'owner' && anyOwner) {
      throw fail(
        `owner manual memory cannot be merged or split by agents; ask the owner to edit or approve the merge in the settings panel (${keepKey})`,
      )
    }

    const now = Date.now()
    const targetSummary = typeof summary === 'string' && summary.trim() ? summary : text.slice(0, 120)
    // 合并不能提高可信度：取锁内参与者现态的最低置信度；显式 confidence 也只能更低。
    const confidences = [curKeep, ...victims.map((v) => v.memory)]
      .map((m) => Number(m.confidence))
      .filter((v) => Number.isFinite(v))
    const floor = confidences.length > 0 ? Math.min(...confidences) : curKeep.confidence
    const requested = typeof confidence === 'number' && Number.isFinite(confidence) ? confidence : Infinity
    const targetConfidence = Math.min(floor, requested)
    const targetFingerprint = fingerprintOf(text)
    // owner 批准的人工合并才升级来源；system 合并已在上面拒绝任何含 owner 的参与者。
    const targetOrigin = actor === 'owner' && anyOwner ? 'owner' : curKeep.origin
    // 任一参与者被举旗，就在同一次 keep 写入里保留/挂上旗标；标记区分来源，供重放幂等判断。
    const anyQuestioned = curKeep.questioned === true || victims.some((v) => v.memory.questioned === true)
    const questionMarker = actor === 'owner' ? 'owner-merge' : 's2-merge'
    const keepAlreadyTarget =
      idempotent &&
      curKeep.content === text &&
      curKeep.summary === targetSummary &&
      curKeep.confidence === targetConfidence &&
      curKeep.fingerprint === targetFingerprint &&
      curKeep.origin === targetOrigin &&
      (!anyQuestioned || (curKeep.questioned === true && curKeep.questionedBy === questionMarker))
    const pendingVictims = victims.filter((v) => !v.alreadyApplied)
    if (pendingVictims.length === 0 && keepAlreadyTarget) {
      return { keepId: keepKey, merged: victimIds }
    }

    const nextKeep = {
      ...curKeep,
      content: text,
      summary: targetSummary,
      confidence: targetConfidence,
      fingerprint: targetFingerprint,
      origin: targetOrigin,
      version: curKeep.version + 1,
      updatedAt: now,
    }
    if (anyQuestioned) {
      nextKeep.questioned = true
      nextKeep.questionedBy = questionMarker
      nextKeep.questionedNote = '合并进来的条目原本被举旗'
      nextKeep.questionedAt = now
    }
    const prevKeep = curKeep
    const done = []
    try {
      for (const { id, memory } of pendingVictims) {
        // 锁内确认还是校验时那一版，防止绕过 withKey 的外部写入被覆盖。
        const live = this.memories.get(id)
        if (!live || live.version !== memory.version) throw fail(`memory ${id} changed during merge; aborting without partial writes`)
        await this.memories.update(id, () => ({ ...memory, mergedInto: keepKey, version: memory.version + 1, updatedAt: now }))
        done.push({ id, prev: memory })
      }
      if (!keepAlreadyTarget) await this.memories.update(keepKey, () => nextKeep)
    } catch (err) {
      // 写入过程中存储层报错时尽力回滚已经改过的参与者，避免半合并。
      for (const { id, prev } of done) {
        try {
          await this.memories.update(id, () => prev)
        } catch { /* best effort */ }
      }
      try {
        const currentKeep = this.memories.get(keepKey)
        if (currentKeep && currentKeep.version !== prevKeep.version) await this.memories.update(keepKey, () => prevKeep)
      } catch { /* best effort */ }
      throw err
    }
    return { keepId: keepKey, merged: victimIds }
  }

  /** 拆分：原条标 mergedInto 指向第一条拆出的，拆出的各条独立。源条与新建各条同一锁域、先校验后写入。 */
  async splitMemory({ sourceId, parts, sessionId, actor = 'system', partIds }) {
    const srcKey = String(sourceId ?? '')
    const list = Array.isArray(parts) ? parts : []
    if (!srcKey) throw new Error('splitMemory: sourceId is required')
    const fail = (message) => {
      const err = new Error(message)
      err.code = 'MEMORY_SPLIT_INVALID'
      return err
    }
    return withKey('mem:' + srcKey, async () => {
      const src = this.memories.get(srcKey)
      if (!src) return null
      if (!list.length) throw fail('splitMemory: at least one part is required')
      for (const p of list) {
        if (!p || typeof p.content !== 'string' || !p.content.trim()) throw fail('splitMemory: each part needs content')
        if (p.domain && p.domain !== src.domain) throw fail(`splitMemory: part domain ${p.domain} differs from source ${src.domain}`)
      }
      let plannedIds = null
      if (partIds !== undefined) {
        if (!Array.isArray(partIds) || partIds.length !== list.length) {
          throw fail('splitMemory: partIds length does not match parts')
        }
        plannedIds = partIds.map((id) => String(id ?? ''))
        if (plannedIds.some((id) => !id) || new Set(plannedIds).size !== plannedIds.length) {
          throw fail('splitMemory: partIds must be unique non-empty ids')
        }
        if (plannedIds.some((id) => this.memories.get(id))) {
          throw fail('splitMemory: a planned part id already exists; refusing to overwrite an existing memory')
        }
      }
      if (src.mergedInto || src.archivedAt || src.validity === 'invalid' || src.validity === 'stale') {
        throw fail(`memory ${srcKey} is no longer active and cannot be split`)
      }
      if (actor !== 'owner' && src.origin === 'owner') {
        throw fail(
          `owner manual memory cannot be merged or split by agents; ask the owner to edit or approve the split in the settings panel (${srcKey})`,
        )
      }
      const created = []
      try {
        for (let i = 0; i < list.length; i++) {
          const p = list[i]
          const rec = await this.createMemory({
            id: plannedIds ? plannedIds[i] : undefined,
            domain: p.domain || src.domain,
            domainKey: p.domainKey || src.domainKey,
            content: p.content,
            summary: p.summary,
            confidence: typeof p.confidence === 'number' ? Math.min(p.confidence, src.confidence) : src.confidence,
            validity: src.validity,
            needsReview: src.needsReview,
            provenance: src.provenance,
            sessionId,
            // 拆分不得洗掉来源身份：未来仅 owner 授权的拆分也应继续标为人工记忆。
            origin: src.origin === 'owner' ? 'owner' : 'derived',
          })
          created.push(rec)
        }
        // 锁内复核源条未被外部改写/退场后才落 mergedInto。
        const live = this.memories.get(srcKey)
        if (!live || live.version !== src.version) throw fail(`memory ${srcKey} changed during split; rolling back new parts`)
        await this.memories.update(srcKey, () => ({
          ...live,
          mergedInto: created[0].id,
          version: live.version + 1,
          updatedAt: Date.now(),
        }))
      } catch (err) {
        for (const rec of created) {
          try {
            await this.memories.deleteMany([rec.id])
          } catch { /* best effort */ }
        }
        throw err
      }
      return { sourceId: srcKey, created: created.map((r) => r.id) }
    })
  }

  /** 列出合并申请；可按状态过滤。表缺失（旧库/旧单测）时当作空表。 */
  listMergeProposals({ status } = {}) {
    if (!this.mergeproposals || typeof this.mergeproposals.entries !== 'function') return []
    const out = []
    for (const [, rec] of this.mergeproposals.entries()) {
      if (status && rec.status !== status) continue
      out.push({ ...rec })
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)))
    return out
  }

  getMergeProposal(id) {
    if (!this.mergeproposals || typeof this.mergeproposals.get !== 'function') return null
    const rec = this.mergeproposals.get(id)
    return rec ? { ...rec } : null
  }

  async saveMergeProposal(rec) {
    if (!this.mergeproposals) return null
    await withKey('mergeproposal:' + rec.id, () => this.mergeproposals.put(rec.id, rec))
    return rec
  }

  // ---------------- owner 人工记忆拆分申请（A4） ----------------

  /** 列出拆分申请；可按状态/源记忆过滤。表缺失（旧库/旧单测）时当作空表。 */
  listSplitProposals({ status, sourceId } = {}) {
    if (!this.splitproposals || typeof this.splitproposals.entries !== 'function') return []
    const out = []
    for (const [, rec] of this.splitproposals.entries()) {
      if (status && rec.status !== status) continue
      if (sourceId && rec.sourceId !== sourceId) continue
      out.push({ ...rec })
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)))
    return out
  }

  getSplitProposal(id) {
    if (!this.splitproposals || typeof this.splitproposals.get !== 'function') return null
    const rec = this.splitproposals.get(id)
    return rec ? { ...rec } : null
  }

  async saveSplitProposal(rec) {
    if (!this.splitproposals) return null
    await withKey('splitproposal:' + rec.id, () => this.splitproposals.put(rec.id, rec))
    return rec
  }

  /**
   * owner 批准拆分申请的落地原语（由 split-proposals 在申请锁内、校验通过后调用；不直接暴露给工具）。
   *
   * 与 merge 的 applyProposalMerge 不同，拆分一次要新建多条记忆，所以用 WAL 做到"只作用一次"：
   * - 写入批准意图时由审批服务预先分配 partIds；本方法在同一套 partIds 上幂等重放。
   * - 源条 mergedInto === partIds[0] 且 parts 全在 → 上一次已完成，直接返回 alreadyApplied（不再新建、不再升版本）。
   * - 源条还没指向 parts、但存在同 id 的孤儿条 → 那是上次崩溃留下的半成品，先清掉再按现态重做。
   * - 全部校验在 mem:<sourceId> 的串行锁内按现态做：源条必须仍活跃、仍是 origin='owner'、
   *   版本/正文/fingerprint 与申请记录完全一致，parts 仍合法且与源条同域。任一不满足就抛
   *   code='MEMORY_SPLIT_STALE'（源变了/没了）或 'MEMORY_SPLIT_INVALID'（源不再是人工条/parts 不合法），
   *   内存态回滚本次已建的条，不改源条正文。
   * - 只改源条的 mergedInto/version/updatedAt，不移动、不修改其他任何记忆。
   */
  async applyProposalSplit({ sourceId, sourceVersion, sourceContent, sourceFingerprint, parts, partIds, sessionId }) {
    const srcKey = String(sourceId ?? '')
    const list = Array.isArray(parts) ? parts : []
    const planned = Array.isArray(partIds) ? partIds.map((x) => String(x ?? '')) : []
    const fail = (message, code = 'MEMORY_SPLIT_INVALID') => {
      const err = new Error(message)
      err.code = code
      return err
    }
    if (!srcKey) throw fail('applyProposalSplit: sourceId is required')
    if (!planned.length || planned.length !== list.length || planned.some((id) => !id) || new Set(planned).size !== planned.length) {
      throw fail('applyProposalSplit: partIds must be unique ids matching parts')
    }
    return withKey('mem:' + srcKey, async () => {
      const src = this.memories.get(srcKey)
      const existing = planned.filter((id) => !!this.memories.get(id))
      if (src && src.mergedInto && src.mergedInto === planned[0]) {
        if (existing.length === planned.length) {
          return { sourceId: srcKey, created: [...planned], alreadyApplied: true }
        }
        throw fail(`memory ${srcKey} is already linked to this split but some of its parts are missing`, 'MEMORY_SPLIT_INVALID')
      }
      if (!src && existing.length === planned.length) {
        // 拆分已完成、源条随后被物理遗忘/清理：parts 都在即视为已完成，供审批恢复收尾。
        return { sourceId: srcKey, created: [...planned], alreadyApplied: true }
      }
      // 清理上一次崩溃留下的孤儿 parts（它们只能由本申请的意图创建：partIds 在写入意图时才生成）。
      for (const id of existing) {
        try {
          await this.memories.deleteMany([id])
        } catch {
          /* 下一次恢复/重试再清 */
        }
        if (this.memories.get(id)) throw fail(`could not clean up unfinished split part ${id}; retry later`)
      }
      const cur = this.memories.get(srcKey)
      if (!cur) throw fail(`source memory ${srcKey} is gone; the proposed split is stale`, 'MEMORY_SPLIT_STALE')
      if (cur.mergedInto || cur.archivedAt || cur.validity === 'invalid' || cur.validity === 'stale') {
        throw fail(`source memory ${srcKey} is no longer active; the proposed split is stale`, 'MEMORY_SPLIT_STALE')
      }
      if (cur.origin !== 'owner') throw fail(`source memory ${srcKey} is no longer an owner manual memory; the proposed split is stale`, 'MEMORY_SPLIT_STALE')
      if (cur.version !== sourceVersion) {
        throw fail(`source memory ${srcKey} changed (version ${cur.version}, proposal was based on version ${sourceVersion}); the proposed split is stale`, 'MEMORY_SPLIT_STALE')
      }
      if (cur.content !== sourceContent || cur.fingerprint !== sourceFingerprint) {
        throw fail(`source memory ${srcKey} content changed; the proposed split is stale`, 'MEMORY_SPLIT_STALE')
      }
      // parts 再校验一遍（申请写盘后可能被旧版本/外部改写）：只接受与源条同域的白名单字段。
      const clean = []
      for (let i = 0; i < list.length; i++) {
        const p = list[i]
        if (!p || typeof p !== 'object') throw fail(`part ${i + 1} must be an object`)
        if (typeof p.content !== 'string' || !p.content.trim()) throw fail(`part ${i + 1} needs non-empty content`)
        const content = p.content.trim()
        if (content.length > LIMITS.contentChars) throw fail(`part ${i + 1} content too long (${content.length} > ${LIMITS.contentChars} chars)`)
        const summary = typeof p.summary === 'string' ? p.summary.trim() : ''
        if (summary.length > LIMITS.summaryChars) throw fail(`part ${i + 1} summary too long (${summary.length} > ${LIMITS.summaryChars} chars)`)
        if (p.domain !== cur.domain || (p.domainKey || '') !== (cur.domainKey || '')) {
          throw fail(`part ${i + 1} scope ${p.domain}:${p.domainKey || ''} differs from source ${cur.domain}:${cur.domainKey || ''}; refusing cross-domain split`)
        }
        let confidence
        if (p.confidence !== undefined && p.confidence !== null) {
          if (typeof p.confidence !== 'number' || !Number.isFinite(p.confidence) || p.confidence < 0 || p.confidence > 1) {
            throw fail(`part ${i + 1} confidence must be a number between 0 and 1`)
          }
          confidence = Math.min(p.confidence, cur.confidence)
        }
        clean.push({ content, summary, domain: cur.domain, domainKey: cur.domainKey || '', confidence })
      }
      const created = []
      try {
        for (let i = 0; i < clean.length; i++) {
          const p = clean[i]
          const rec = await this.createMemory({
            id: planned[i],
            domain: cur.domain,
            domainKey: cur.domainKey,
            content: p.content,
            summary: p.summary || undefined,
            confidence: typeof p.confidence === 'number' ? p.confidence : cur.confidence,
            validity: cur.validity,
            needsReview: cur.needsReview,
            provenance: cur.provenance,
            sessionId,
            origin: 'owner',
          })
          created.push(rec.id)
        }
        const live = this.memories.get(srcKey)
        if (!live || live.version !== cur.version || live.content !== cur.content || live.mergedInto) {
          throw fail(`memory ${srcKey} changed during split; rolling back new parts`, 'MEMORY_SPLIT_STALE')
        }
        await this.memories.update(srcKey, () => ({
          ...live,
          mergedInto: created[0],
          version: live.version + 1,
          updatedAt: Date.now(),
        }))
      } catch (err) {
        for (const id of created) {
          try {
            await this.memories.deleteMany([id])
          } catch {
            /* 恢复流程会按 plannedPartIds 再清 */
          }
        }
        throw err
      }
      return { sourceId: srcKey, created: [...created], alreadyApplied: false }
    })
  }

  // ---------------- findings / runs / 主流程状态 ----------------

  async addFinding(rec) {
    if (Array.isArray(rec?.memoryIds) && this._forgettingMemoryIds.size > 0) {
      const remaining = rec.memoryIds.filter((id) => !this._forgettingMemoryIds.has(String(id)))
      if (remaining.length === 0) return null
      if (remaining.length !== rec.memoryIds.length) rec = { ...rec, memoryIds: remaining }
    }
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

  /**
   * 找一条"同一类问题 + 同一组记忆"的未处理结论。
   *
   * 没有这个判据，审查每跑一次就把同样的冲突再报一遍——`runScan` 生成的
   * finding id 带 `Date.now()`，同一件事每次都是新 id，`findings` 表会
   * 无界增长，`memory_s2_findings` 也就退化成噪音列表。
   *
   * 比较用排序后的 id 集合：审查报 [a,b] 还是 [b,a] 是同一件事。
   */
  findEquivalentOpenFinding(type, memoryIds) {
    const want = [...memoryIds].map(String).sort().join('\u0000')
    for (const [, f] of this.findings.entries()) {
      if (f.status !== 'open' || f.type !== type) continue
      const got = [...(f.memoryIds || [])].map(String).sort().join('\u0000')
      if (got === want) return f
    }
    return null
  }

  /**
   * 结清挂在某些记忆名下的 open 结论。
   *
   * 改动本身就是"处理过了"的证据——`memory_update` 改过、`memory_forget` 判死、
   * `memory_confirm` 确认，这三种动作只要落在某条记忆上，挂在它名下的结论就该
   * 结清。没被碰过的结论保持 open，下一轮还会出现在提示词里，这正是我们要的
   * "旧账不会被悄悄丢掉"。
   *
   * 只有"不需要任何改动"的结论才走 `dismissFindings`（另一条路径，必须带理由）。
   * 两条路径分开：applied 证明有人动过手，dismissed 证明有人看过并说不用动。
   * 全是 dismissed、从不 applied，说明审查在报噪音。
   *
   * @returns 结清的条数
   */
  async settleFindingsFor(memoryIds, status = 'applied') {
    const touched = new Set((memoryIds || []).map(String))
    if (touched.size === 0) return 0
    let n = 0
    for (const [id, f] of this.findings.entries()) {
      if (f.status !== 'open') continue
      if (!(f.memoryIds || []).some((x) => touched.has(String(x)))) continue
      await this.patchFinding(id, { status })
      n++
    }
    return n
  }

  /**
   * 判掉一条审查结论：复核后确定它不成立、或问题已经不存在。
   *
   * 为什么需要这个动作：`settleFindingsFor` 只在记忆被改动时结清结论，可有些
   * 结论根本不需要改动——审查误报、或它报的重复关系其实早就处理完了。这类结论
   * 会一直 open：每轮重新塞进提示词（上限 40 条），还会靠
   * `findEquivalentOpenFinding` 把将来同类型的真问题永久压住。
   * 2026-12-10 第 5 次真机就撞上了这个死角：7 条结论里 6 条是"和一条已判失效的
   * 条目重复"，agent 判断得对，却没有任何工具能把它们关掉。
   *
   * 与 `settleFindingsFor` 的分工：改动了记忆 → applied；没改动也不需要改动 → dismissed。
   * 两个都要留痕，理由不一样。
   */
  async dismissFindings(ids, { by = 's2', note = '' } = {}) {
    const reason = String(note || '').trim()
    if (!reason) throw new Error('dismissFindings: a reason is required')
    let n = 0
    for (const raw of ids || []) {
      const id = String(raw)
      const cur = this.findings.get(id)
      if (!cur || cur.status !== 'open') continue
      await this.patchFinding(id, {
        status: 'dismissed',
        dismissedAt: Date.now(),
        dismissedBy: by,
        dismissNote: reason.slice(0, 300),
      })
      n++
    }
    return n
  }

  /**
   * 程序判掉"指控对象已经不在知识库里"的结论。
   *
   * 这一类不需要模型判断：结论涉及的记忆全都已 `invalid` / `stale` / 已合并，
   * 问题本身就不存在了——删一条已经失效的重复条目没有意义，报告"它和一条
   * 失效条目重复"也没有意义。2026-12-10 第 6 次真机：agent 逐条核完 8 组，
   * 报告里写得清清楚楚"被指控的那条都已为 invalid 且带已并入标记"，却没有
   * 调 `memory_dismiss` 逐条判掉（模型天然不把"记账"当动作），于是这 8 条继续
   * open。机械可判的事不该指望模型去做。
   *
   * 与 `dismissFindings` 的分工：那个是"看过、判断不成立"，要理由；这个是
   * "对象已经没了"，纯结构判断。两者都留痕，`dismissedBy` 区分。
   */
  async autoDismissMootFindings() {
    let n = 0
    for (const [id, f] of this.findings.entries()) {
      if (f.status !== 'open') continue
      const ids = f.memoryIds || []
      if (ids.length === 0) continue
      const dead = (mid) => {
        const m = this.memories.get(String(mid))
        if (!m) return true
        return !!m.mergedInto || m.validity === 'invalid' || m.validity === 'stale'
      }
      // 两种"问题已经不存在"：
      //   ① 全部对象都没了（结论失去了指控对象）；
      //   ② 这是一条 redundant（"这几条重复"），而其中至少一条已经失效/并入——
      //      重复关系早就处理完了，再合并只能合到一条失效条目上。
      //
      // ② 是 2026-12-10 第 7 次真机补的：5 条 open 里 4 条是 redundant，每组都是
      // "活的保留条目 + 已 invalid 的重复条目"，① 判不出来（保留那条是活的），
      // agent 也每轮只能判"不成立"却关不掉。类型本身就是判据，不必问模型。
      const moot =
        ids.every(dead) || (f.type === 'redundant' && ids.some(dead))
      if (!moot) continue
      await this.patchFinding(id, {
        status: 'dismissed',
        dismissedAt: Date.now(),
        dismissedBy: 'auto',
        dismissNote:
          f.type === 'redundant' && !ids.every(dead)
            ? '重复对里的另一方已失效/已合并，重复关系已经处理完毕'
            : '涉及的记忆都已失效/过时/已合并，问题不再存在',
      })
      n++
    }
    return n
  }

  /**
   * 按"任意引用"判掉结论：既接受结论 id，也接受结论涉及的记忆 id。
   *
   * 为什么需要这层：第 7 次真机里 agent **十次**调 `memory_dismiss`，每次都被
   * 判掉 0 条——它照着提示词里唯一能看见的东西（记忆 id）去拼，拼出了记忆 id、
   * 成对记忆 id、构造的 `redundant:mem-a,mem-b`、序号 1..5，甚至空串，全都不命中。
   * 它最后的 report 写着"tool keys on finding ids that this material renders as blank"。
   *
   * 两头都得补：提示词把结论 id 渲染出来（`renderFindings`），工具也得接受记忆 id
   * 这种"模型自然会用的引用"。按结论 id 精确命中优先，剩下的引用再按 memoryIds 匹配。
   */
  async dismissFindingsByRefs(refs, { by = 's2', note = '' } = {}) {
    const list = (refs || []).map((x) => String(x).trim()).filter(Boolean)
    if (list.length === 0) return 0
    const targets = new Set()
    const leftovers = []
    for (const ref of list) {
      const cur = this.findings.get(ref)
      if (cur && cur.status === 'open') targets.add(ref)
      else leftovers.push(ref)
    }
    if (leftovers.length > 0) {
      const set = new Set(leftovers)
      for (const [id, f] of this.findings.entries()) {
        if (f.status !== 'open') continue
        if ((f.memoryIds || []).some((m) => set.has(String(m)))) targets.add(id)
      }
    }
    return this.dismissFindings([...targets], { by, note })
  }


  /**
   * 清理增长型表（ARCHITECTURE 8.1.1 第 16 条）。
   *
   * 为什么必须有：这个 domain 是**单 JSON、每次写全量重写**（见 8.1.1 第 11 条），
   * 表越大每次写越慢；而候选料、runs、已结 findings 都是只增不减的。实测 candidates
   * 已经涨到 376 条 / 335KB，仅次于 memories。
   *
   * 规则（2026-12-12 拍板）：候选留 90 天且总量 ≤2,000；runs 留最近 200 次；
   * findings 只清已结（applied/dismissed）且超 90 天的，**open 的永远留着**。
   * `stage === 'pending'` 的候选不按年龄清——它还在等审。
   */
  async prune({
    now = Date.now(),
    candidatesMaxAgeMs = 90 * 864e5,
    candidatesMax = 2000,
    runsMax = 200,
    findingsMaxAgeMs = 90 * 864e5,
  } = {}) {
    const removed = { candidates: 0, runs: 0, findings: 0 }

    const cands = [...this.candidates.entries()].map(([id, c]) => ({ id, c }))
    const drop = new Set(
      cands.filter((x) => x.c.stage !== 'pending' && now - (x.c.createdAt || 0) > candidatesMaxAgeMs).map((x) => x.id),
    )
    const remain = cands.filter((x) => !drop.has(x.id))
    if (remain.length > candidatesMax) {
      remain.sort((a, b) => (a.c.createdAt || 0) - (b.c.createdAt || 0))
      for (const x of remain.slice(0, remain.length - candidatesMax)) drop.add(x.id)
    }
    if (drop.size > 0) {
      await this.candidates.deleteMany([...drop])
      removed.candidates = drop.size
    }

    // B4：可续/运行中/待提交 completion 的记录永不参与淘汰，也不占 runsMax 名额；
    // runsMax 只约束可清理的终态历史（旧 completed/failed/skipped/partial）。
    const runs = [...this.runs.entries()].filter(([, r]) => isPrunableRun(r)).map(([id, r]) => ({ id, r }))
    if (runs.length > runsMax) {
      runs.sort((a, b) => (b.r.startedAt || 0) - (a.r.startedAt || 0))
      const ids = runs.slice(runsMax).map((x) => x.id)
      await this.runs.deleteMany(ids)
      removed.runs = ids.length
    }

    const oldFindings = [...this.findings.entries()]
      .filter(([, f]) => f.status !== 'open' && now - (f.createdAt || 0) > findingsMaxAgeMs)
      .map(([id]) => id)
    if (oldFindings.length > 0) {
      await this.findings.deleteMany(oldFindings)
      removed.findings = oldFindings.length
    }

    return removed
  }

  /**
   * 存档一条记忆：工作区关闭时由 timer 调用。**不改 validity**——存档只表示
   * "归属的工作区没了，先收起来"，不表示这条记忆是错的。存档后默认不参与召回，
   * 但 `memory_migrate` 可以把它迁到新工作区并恢复。
   */
  async archiveMemory(id, reason, { actor = 'system' } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur || cur.archivedAt) return null
      if (actor !== 'owner' && cur.origin === 'owner') {
        throw new Error(`owner manual memory ${id} is archived only by the owner; agents cannot archive or move it`)
      }
      await this.memories.update(id, () => ({
        ...cur,
        archivedAt: Date.now(),
        archivedReason: reason || null,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return this.memories.get(id)
    })
  }

  /**
   * 撤销存档（生命周期同步用）：在 memory 锁内清 archivedAt/archivedReason，
   * 版本号 +1 并刷新 updatedAt。不存在或本来就没存档 → null。
   */
  async unarchiveMemory(id, { reason = '', actor = 'system' } = {}) {
    void reason
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur || !cur.archivedAt) return null
      // 与 archiveMemory / migrateMemory 同一道人工保护：工作区同步或整理助手
      // 只能恢复自己规则下的派生条，不能把 owner 主动归档的人工记忆带回来。
      if (actor !== 'owner' && cur.origin === 'owner') {
        throw new Error(`owner manual memory ${id} is unarchived only by the owner; agents cannot restore it`)
      }
      await this.memories.update(id, () => ({
        ...cur,
        archivedAt: null,
        archivedReason: null,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return this.memories.get(id)
    })
  }

  /** 迁移一条记忆到新工作区：改归属、清存档、留迁移痕迹。 */
  async migrateMemory(id, { domainKey, from }, { actor = 'system' } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      if (actor !== 'owner' && cur.origin === 'owner') {
        throw new Error(`owner manual memory ${id} is migrated only by the owner; agents cannot archive or move it`)
      }
      await this.memories.update(id, () => ({
        ...cur,
        domain: 'project',
        domainKey,
        archivedAt: null,
        archivedReason: null,
        migratedFrom: from || cur.migratedFrom || null,
        migratedAt: Date.now(),
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return this.memories.get(id)
    })
  }

  /**
   * 撤销一次迁移：把记忆还原到 `migratedFrom` 记录的原始归属。
   * **仅供调测**（由 `s2AllowRevert` 开关把关），正常使用不应出现。
   */
  async revertMemory(id, { domain, domainKey }, { actor = 'system' } = {}) {
    return withKey('mem:' + id, async () => {
      const cur = this.memories.get(id)
      if (!cur) return null
      if (actor !== 'owner' && cur.origin === 'owner') {
        throw new Error(`owner manual memory ${id} is migrated only by the owner; agents cannot archive or move it`)
      }
      await this.memories.update(id, () => ({
        ...cur,
        domain,
        domainKey,
        archivedAt: null,
        archivedReason: null,
        migratedFrom: null,
        migratedAt: null,
        version: cur.version + 1,
        updatedAt: Date.now(),
      }))
      return this.memories.get(id)
    })
  }

  async startRun(rec) {
    const row = { ...rec }
    const roles = new Set(['idle', 'backlog', 'timer'])
    const candidates = [row.role, row.ledger?.role, row.trigger]
    const normalized = candidates.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')).find((v) => roles.has(v))
    row.role = normalized || null
    await withKey('run:' + rec.id, () => this.runs.put(rec.id, row))
    return row
  }

  async finishRun(id, patch) {
    await withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return
      // 收尾耗时可能远晚于 agent 收工（tidy / 存档都在 report 之后），
      // 调用方给了 endedAt 就用它，否则取当前时间（ARCHITECTURE 12.3）。
      await this.runs.update(id, () => ({ ...cur, ...patch, endedAt: typeof patch?.endedAt === 'number' ? patch.endedAt : Date.now() }))
    })
  }

  /**
   * 原子读改写一次运行的持久台账。与 start/finish 共用 run 锁；mutator 返回的
   * 新对象整份写回，返回 null 表示没有变化。运行记录不存在时返回 null，让工具
   * 在内存态继续可用（例如台账表不可用或单测只装配工具）。
   */
  async updateRunLedger(id, mutate) {
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return null
      const next = mutate(cur.ledger ?? null)
      if (!next) return cur.ledger ?? null
      await this.runs.update(id, () => ({ ...cur, ledger: next }))
      return next
    })
  }

  /**
   * B4：原子认领一次 interrupted run 的续跑。检查与写入都在 run 锁内完成；
   * 业务拒绝用返回值表达（不抛异常）。
   *
   * 成功：{ok:true, run, attempt, owner}
   * 拒绝：{ok:false, reason, detail, guard?}
   * reason: not-found | already-running | not-resumable | already-reported |
   *         needs-review | usage-guard | manual-only
   *
   * reviewPending 仅供内部对账在重新核对意图后使用；对外（UI/手动继续）不得传。
   */
  async claimRunResume(runId, { owner, mode = 'manual', now = Date.now(), reviewPending = false } = {}) {
    const id = String(runId ?? '')
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return { ok: false, reason: 'not-found', detail: '运行记录不存在' }
      if (cur.status === 'running') return { ok: false, reason: 'already-running', detail: '该运行已被认领，正在执行' }
      if (cur.status !== 'interrupted') {
        return { ok: false, reason: 'not-resumable', detail: `当前状态 ${String(cur.status)} 不可续跑` }
      }
      if (cur.ledger && cur.ledger.phase === 'reported') {
        return { ok: false, reason: 'already-reported', detail: '台账已报告完成，不再续跑，等待/执行完成收尾' }
      }
      if (!hasCompleteRecoveryMetadata(cur)) {
        return { ok: false, reason: 'not-resumable', detail: '缺少完整的任务快照或恢复元数据，不能按同一 run 续跑' }
      }
      if (mode !== 'manual' && mode !== 'auto') {
        return { ok: false, reason: 'not-resumable', detail: `未知的续跑模式：${String(mode)}` }
      }
      const resume = cur.resume && typeof cur.resume === 'object' ? cur.resume : {}
      const blocked = resume.blockedBy
      if (blocked === 'needs-review' && reviewPending !== true) {
        return { ok: false, reason: 'needs-review', detail: '存在未决/待核对的写操作，需先核对完成' }
      }
      if (blocked && blocked !== 'usage-guard' && blocked !== 'needs-review') {
        return { ok: false, reason: 'needs-review', detail: `存在未知阻断 ${String(blocked)}，未核对前不能继续` }
      }
      // 全局护栏暂停是事实源：即使 blockedBy/停因是空的，也不能放行续跑。
      const guard = this.getS2State()?.usageGuard || null
      if (guard?.paused === true) {
        return {
          ok: false,
          reason: 'usage-guard',
          detail: '护栏已暂停，请先核对花费并完成显式确认',
          guard: cloneRunRecord(guard),
        }
      }
      if (mode === 'auto' && cur.origin !== 'auto') {
        return { ok: false, reason: 'manual-only', detail: 'owner 发起的运行只能手动继续' }
      }
      const prevAttempts = Math.max(0, Math.floor(Number(resume.attempts) || 0))
      const attempt = prevAttempts + 1
      const nextResume = {
        ...resume,
        version: 1,
        attempts: attempt,
        stopReason: null,
        blockedBy: null,
        // 不清历史中断时刻；保留 task/ledger/completion。
        interruptedAt: resume.interruptedAt ?? null,
        lease: { attempt, owner: String(owner || ''), since: now },
        completion: resume.completion ?? null,
      }
      const next = { ...cur, status: 'running', resume: nextResume }
      await this.runs.update(id, () => next)
      return { ok: true, run: cloneRunRecord(next), attempt, owner: nextResume.lease.owner }
    })
  }

  /**
   * B4：仅当当前租约仍属于 attempt 时，把 running 收为 interrupted。
   * 不写假 endedAt（保持 null/原值）、不改 ledger/task、不递增 attempts。
   * 返回 {ok:true, run} 或 {ok:false, reason:'stale-attempt'|'not-found'|'not-running'}。
   */
  async markRunInterrupted(runId, attempt, { reason, blockedBy = null, now = Date.now(), detail = null, usage = null, findings, changes, scan, side } = {}) {
    const id = String(runId ?? '')
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return { ok: false, reason: 'not-found' }
      if (cur.status !== 'running') return { ok: false, reason: 'not-running' }
      const resume = cur.resume && typeof cur.resume === 'object' ? cur.resume : null
      const lease = resume?.lease
      const attemptNum = Number(attempt)
      const leaseMatches = Boolean(lease) && Number.isFinite(attemptNum) && Number(lease.attempt) === attemptNum
      // attempts 是已开始的次数，正常情况下与当前租约 attempt 相同。
      const attemptsMatch = resume?.attempts == null || Number(resume.attempts) === attemptNum
      if (!leaseMatches || !attemptsMatch) return { ok: false, reason: 'stale-attempt' }
      if (cur.ledger && typeof cur.ledger === 'object' && cur.ledger.phase === 'reported') {
        return { ok: false, reason: 'already-reported' }
      }
      const block = blockedBy === 'needs-review' || blockedBy === 'usage-guard' ? blockedBy : null
      const nextResume = {
        ...(resume || {}),
        version: resume?.version ?? 1,
        attempts: resume?.attempts ?? attemptNum,
        stopReason: reason != null ? String(reason) : null,
        blockedBy: block,
        interruptedAt: now,
        lease: null,
        completion: resume?.completion ?? null,
      }
      const next = {
        ...cur,
        status: 'interrupted',
        detail: detail != null ? String(detail) : (cur.detail ?? null),
        endedAt: cur.endedAt ?? null,
        resume: nextResume,
        // 可选：中断时一并保存跨 attempt 累计用量快照；不传则保留 cur.usage。
        ...(usage && typeof usage === 'object' && !Array.isArray(usage) ? { usage: meterToLedgerUsage(usage) } : {}),
        // 中断不是“什么都没发生”：已扫描/变更/归档的只读汇总随本次 fence 一起落盘，
        // 否则进程重启或 UI 回读时看不到中断前已经完成的 tidy/side 结果。
        ...(findings !== undefined ? { findings: Math.max(0, Math.floor(Number(findings) || 0)) } : {}),
        ...(changes !== undefined ? { changes: Math.max(0, Math.floor(Number(changes) || 0)) } : {}),
        ...(scan !== undefined ? { scan: cloneRunRecord(scan) } : {}),
        ...(side !== undefined ? { side: cloneRunRecord(side) } : {}),
      }
      await this.runs.update(id, () => next)
      return { ok: true, run: cloneRunRecord(next) }
    })
  }

  /**
   * B4：owner 显式放弃一次中断的运行。
   * 仅 status==='interrupted' 可放弃；status -> failed，endedAt=now（明确动作的真实
   * 时刻），resume.stopReason='abandoned'，清 blockedBy/lease，写 finalizedAt=now；
   * ledger/task 原样保留供审计，不删数据。业务拒绝不抛异常。
   */
  async abandonInterruptedRun(runId, { now = Date.now(), owner = 'owner' } = {}) {
    void owner
    const id = String(runId ?? '')
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return { ok: false, reason: 'not-found' }
      if (cur.status !== 'interrupted') return { ok: false, reason: 'not-resumable' }
      const prevResume = cur.resume && typeof cur.resume === 'object' ? cur.resume : {}
      const detail = typeof cur.detail === 'string' && cur.detail.trim() ? cur.detail : 'abandoned by owner'
      const resume = {
        ...prevResume,
        version: prevResume.version ?? 1,
        stopReason: 'abandoned',
        blockedBy: null,
        lease: null,
        finalizedAt: now,
      }
      const next = { ...cur, status: 'failed', detail, endedAt: now, resume }
      await this.runs.update(id, () => next)
      return { ok: true, run: cloneRunRecord(next) }
    })
  }

  /**
   * B4：对 interrupted run 重新核对未决意图。
   * 仅 status==='interrupted' 可调用；mutate 收到的是台账副本（隔离，mutate 抛错
   * 时 store 内记录不被改坏，fail-closed），签名 `async mutate(rawLedgerOrNull, run)`
   * 返回下一 ledger 或 null/undefined（视为不改）；返回值 normalize 成 v2 后写回。
   * 若仍有未解决 intents（intents 非空）→ blockedBy='needs-review'、stopReason='intent-unknown'；
   * 若无 intents 且原 blockedBy==='needs-review' → 清 blockedBy，stopReason 为
   * 'intent-unknown' 时清 null；status 仍 interrupted，不改 lease/attempts。
   * 返回 {ok:true, run, blocked, blockedBy, result, ledger}（blocked 为布尔）。
   * 不吞 mutate 抛出的错。
   */
  async recheckInterruptedRun(runId, mutate, { now = Date.now() } = {}) {
    void now
    const id = String(runId ?? '')
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return { ok: false, reason: 'not-found' }
      if (cur.status !== 'interrupted') return { ok: false, reason: 'not-resumable' }
      const inputLedger = cur.ledger == null ? null : cloneRunRecord(cur.ledger)
      // 不 catch：mutate 抛错必须上抛且不改行（fail-closed）。
      const result = await mutate(inputLedger, cloneRunRecord(cur))
      const meta = {
        runId: id,
        taskSessionId: (cur.ledger && cur.ledger.taskSessionId) || '',
        role: (cur.ledger && cur.ledger.role) || cur.role || '',
      }
      const nextLedger = result == null ? (cur.ledger ?? null) : normalizeLedger(result, meta)
      const intents = nextLedger && typeof nextLedger === 'object' ? nextLedger.intents : null
      const hasIntents = Boolean(
        intents && typeof intents === 'object' && !Array.isArray(intents) && Object.keys(intents).length > 0,
      )
      const prevResume = cur.resume && typeof cur.resume === 'object' ? cur.resume : {}
      const resume = { ...prevResume }
      if (hasIntents) {
        resume.blockedBy = 'needs-review'
        resume.stopReason = 'intent-unknown'
      } else if (prevResume.blockedBy === 'needs-review') {
        resume.blockedBy = null
        if (prevResume.stopReason === 'intent-unknown') resume.stopReason = null
      }
      const ledgerChanged = result != null && !isDeepStrictEqual(cur.ledger ?? null, nextLedger)
      const resumeChanged = !isDeepStrictEqual(prevResume, resume)
      let finalRun = cur
      if (ledgerChanged || resumeChanged) {
        finalRun = { ...cur, resume, ...(ledgerChanged ? { ledger: nextLedger } : {}) }
        await this.runs.update(id, () => finalRun)
      }
      return {
        ok: true,
        run: cloneRunRecord(finalRun),
        blocked: Boolean(resume.blockedBy),
        blockedBy: resume.blockedBy ?? null,
        result,
        ledger: nextLedger,
      }
    })
  }

  /**
   * B4 fenced 台账写：仅当当前租约属于 attempt（给了 options.owner 时还须匹配
   * owner）才执行 mutate。不匹配抛错并带 code='STALE_ATTEMPT'；run 不存在抛
   * code='RUN_NOT_FOUND'。mutate 返回 null/undefined 表示不改（返回原台账）。
   * 旧 updateRunLedger 保持不变，供旧流程使用。
   */
  async updateRunLedgerForAttempt(runId, attempt, mutate, options = {}) {
    const id = String(runId ?? '')
    const owner = options && typeof options === 'object' ? options.owner : undefined
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) {
        const err = new Error(`run not found: ${id}`)
        err.code = 'RUN_NOT_FOUND'
        throw err
      }
      const lease = cur.resume?.lease
      const attemptNum = Number(attempt)
      const attemptMatches = Boolean(lease) && Number.isFinite(attemptNum) && Number(lease.attempt) === attemptNum
      const ownerMatches = owner === undefined || owner === null || String(lease?.owner ?? '') === String(owner)
      if (!attemptMatches || !ownerMatches) {
        const err = new Error(
          `stale attempt for run ${id}: expected lease attempt ${lease?.attempt ?? 'none'}, got ${String(attempt)}`,
        )
        err.code = 'STALE_ATTEMPT'
        throw err
      }
      const next = mutate(cur.ledger ?? null)
      if (next == null) return cur.ledger ?? null
      await this.runs.update(id, () => ({ ...cur, ledger: next }))
      return next
    })
  }

  /**
   * B4：仅当当前租约属于 attempt 时写入终态/收尾 patch，并清 resume.lease。
   * 旧 attempt 的收尾不能污染新 attempt；返回 {ok:true, run} 或 {ok:false, reason}。
   * endedAt 用 patch.endedAt（number）或当前时刻；resume 元数据（含 completion）保留。
   */
  async finishRunAttempt(runId, attempt, patch = {}) {
    const id = String(runId ?? '')
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return { ok: false, reason: 'not-found' }
      const lease = cur.resume?.lease
      const attemptNum = Number(attempt)
      if (!lease || !Number.isFinite(attemptNum) || Number(lease.attempt) !== attemptNum) {
        return { ok: false, reason: 'stale-attempt' }
      }
      if (cur.status !== 'running') return { ok: false, reason: 'not-running' }
      const patchRow = patch && typeof patch === 'object' ? patch : {}
      if (cur.ledger && typeof cur.ledger === 'object' && cur.ledger.phase === 'reported' && patchRow.status !== 'completed') {
        // 已提交报告是终态事实；不能用 interrupted/failed 覆盖，收尾必须走 finishReportedRun。
        return { ok: false, reason: 'already-reported' }
      }
      const prevResume = cur.resume && typeof cur.resume === 'object' ? cur.resume : null
      const patchResume = patchRow.resume && typeof patchRow.resume === 'object' ? patchRow.resume : null
      let resume = prevResume
      if (prevResume || patchResume) {
        resume = { ...(prevResume || {}), ...(patchResume || {}), lease: null }
      }
      if (patchRow.resume === null) resume = null
      const endedAt = typeof patchRow.endedAt === 'number' ? patchRow.endedAt : Date.now()
      const next = { ...cur, ...patchRow, endedAt, ...(resume ? { resume } : {}) }
      await this.runs.update(id, () => next)
      return { ok: true, run: cloneRunRecord(next) }
    })
  }

  /**
   * B4：把台账已 reported 但尚未收尾的 run 补齐为 completed。
   * - 只改 run，不应用 completion 游标（由 applyRunCompletion 负责）。
   * - 幂等：已 completed 且字段一致时 changed=false。
   * - 旧 ledger 没有 usage 时保留现有 run.usage 或 null，不伪造 0。
   * - endedAt 用报告时刻（或现在），另记 resume.finalizedAt=now；
   *   已是 completed 的记录保留已有 endedAt/detail/finalizedAt，避免覆盖更好的信息。
   */
  async finishReportedRun(runId, { now = Date.now() } = {}) {
    const id = String(runId ?? '')
    return withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur) return { ok: false, changed: false, run: null, reason: 'not-found' }
      if (!cur.ledger || typeof cur.ledger !== 'object' || cur.ledger.phase !== 'reported') {
        return { ok: false, changed: false, run: cloneRunRecord(cur), reason: 'not-reported' }
      }
      if (cur.status !== 'running' && cur.status !== 'completed' && cur.status !== 'interrupted') {
        return { ok: false, changed: false, run: cloneRunRecord(cur), reason: 'bad-status' }
      }
      const prevResume = cur.resume && typeof cur.resume === 'object' ? cur.resume : {}
      const summary = cur.ledger.report && typeof cur.ledger.report.summary === 'string' ? cur.ledger.report.summary : ''
      const keepExistingDetail = cur.status === 'completed' && typeof cur.detail === 'string' && cur.detail.trim()
      const detail = keepExistingDetail ? cur.detail : summary.trim() ? summary : (cur.detail ?? null)
      const rawChanges = Number(cur.ledger.changes)
      const changes = Number.isFinite(rawChanges) ? Math.max(0, Math.floor(rawChanges)) : (Number(cur.changes) || 0)
      const rawUsage = cur.ledger.usage
      const usage = rawUsage && typeof rawUsage === 'object' ? meterToLedgerUsage(rawUsage) : (cur.usage ?? null)
      const reportAt = Number(cur.ledger.report?.at)
      const endedAt =
        cur.status === 'completed' && typeof cur.endedAt === 'number'
          ? cur.endedAt
          : Number.isFinite(reportAt) && reportAt > 0
            ? reportAt
            : now
      const resume = {
        ...prevResume,
        version: prevResume.version ?? 1,
        attempts: Number.isFinite(Number(prevResume.attempts)) ? Math.max(0, Math.floor(Number(prevResume.attempts))) : 1,
        stopReason: null,
        interruptedAt: prevResume.interruptedAt ?? null,
        blockedBy: null,
        lease: null,
        completion: prevResume.completion ?? null,
        finalizedAt: prevResume.finalizedAt ?? now,
      }
      const next = { ...cur, status: 'completed', detail, changes, usage, endedAt, resume }
      const changed =
        cur.status !== 'completed' ||
        cur.detail !== detail ||
        cur.changes !== changes ||
        !isDeepStrictEqual(cur.usage ?? null, usage) ||
        cur.endedAt !== endedAt ||
        !isDeepStrictEqual(cur.resume ?? null, resume)
      if (!changed) return { ok: true, changed: false, run: cloneRunRecord(cur) }
      await this.runs.update(id, () => next)
      return { ok: true, changed: true, run: cloneRunRecord(next) }
    })
  }

  /**
   * B4：启动对账（可替代 index 的 reapOrphanRuns 调用，旧方法保留给旧测试）。
   *
   * - running + ledger.phase==='reported'：补齐 completed（不改 task/ledger）；
   * - running + ledger.phase==='working' + 完整恢复元数据：转 interrupted（进程退出），
   *   有未决 intents 时 blockedBy='needs-review'；不写假 endedAt；
   * - running + 无完整快照/旧数据：按旧语义 skipped + orphaned；
   * - 已 interrupted：不改状态/不重置 interruptedAt；完整的可续记录若仍有 intents
   *   且 blockedBy 不是 needs-review，补标 needs-review；
   * - completed 但 completion 尚未应用：按 applyAfter 幂等补应用 completion。
   *
   * 返回 {reported, interrupted, orphaned, needsReview, failed} 计数；
   * 单条坏记录 catch 计入 failed，不让整个启动失败。
   */
  async reconcileRunsOnBoot({ now = Date.now(), owner = 'boot' } = {}) {
    void owner
    const result = { reported: 0, interrupted: 0, orphaned: 0, needsReview: 0, failed: 0 }
    const ids = [...this.runs.entries()].map(([id]) => id)
    for (const id of ids) {
      let action = null
      try {
        action = await withKey('run:' + id, async () => {
          const cur = this.runs.get(id)
          if (!cur) return null
          if (cur.status === 'running') {
            if (cur.ledger && typeof cur.ledger === 'object' && cur.ledger.phase === 'reported') {
              return { type: 'reported' }
            }
            if (
              hasCompleteRecoveryMetadata(cur) &&
              cur.ledger &&
              typeof cur.ledger === 'object' &&
              cur.ledger.phase === 'working'
            ) {
              const pending = hasPendingIntents(cur)
              const prevResume = cur.resume && typeof cur.resume === 'object' ? cur.resume : {}
              const leaseAttempt = Number(prevResume.lease?.attempt)
              const attempts = Number.isFinite(Number(prevResume.attempts))
                ? Math.max(0, Math.floor(Number(prevResume.attempts)))
                : Number.isFinite(leaseAttempt) && leaseAttempt > 0
                  ? Math.floor(leaseAttempt)
                  : 1
              const resume = {
                ...prevResume,
                version: 1,
                attempts,
                stopReason: prevResume.stopReason || 'process-exit',
                interruptedAt: now,
                blockedBy: pending ? 'needs-review' : null,
                lease: null,
                completion: prevResume.completion ?? null,
              }
              const next = {
                ...cur,
                status: 'interrupted',
                detail: pending
                  ? 'interrupted: process ended before this run finished; pending write intents need review'
                  : 'interrupted: process ended before this run finished',
                endedAt: cur.endedAt ?? null,
                resume,
              }
              await this.runs.update(id, () => next)
              return { type: 'interrupted' }
            }
            const next = {
              ...cur,
              status: 'skipped',
              detail: 'orphaned: process ended before this run finished',
              endedAt: cur.endedAt ?? null,
              orphanedAt: now,
            }
            await this.runs.update(id, () => next)
            return { type: 'orphaned' }
          }
          // 旧版本可能在报告已提交后误标为 interrupted（或启动对账在 finishReportedRun 前中断）。
          // 台账 phase=reported 优先，修复为 completed，再由下方统一幂等应用 completion。
          if (
            cur.status === 'interrupted' &&
            cur.ledger &&
            typeof cur.ledger === 'object' &&
            cur.ledger.phase === 'reported'
          ) {
            return { type: 'reported' }
          }
          if (cur.status === 'interrupted' && hasCompleteRecoveryMetadata(cur) && hasPendingIntents(cur)) {
            if (cur.resume?.blockedBy !== 'needs-review') {
              const next = {
                ...cur,
                resume: {
                  ...(cur.resume && typeof cur.resume === 'object' ? cur.resume : {}),
                  blockedBy: 'needs-review',
                },
              }
              await this.runs.update(id, () => next)
            }
          }
          return null
        })
      } catch {
        result.failed++
        continue
      }
      if (!action) continue
      try {
        if (action.type === 'reported') {
          const finished = await this.finishReportedRun(id, { now })
          if (finished.ok && finished.changed) result.reported++
        } else if (action.type === 'interrupted') {
          result.interrupted++
        } else if (action.type === 'orphaned') {
          result.orphaned++
        }
      } catch {
        result.failed++
      }
    }
    // 已 completed 但 completion 尚未应用（含上面刚补齐的 reported run）：
    // 在锁外调用 applyRunCompletion；applyAfter 未到的保持未应用。
    const allIds = [...this.runs.entries()].map(([id]) => id)
    for (const id of allIds) {
      try {
        const run = this.runs.get(id)
        if (run && run.status === 'completed' && run.resume?.completion && !run.resume.completion.appliedAt) {
          await this.applyRunCompletion(id, { now })
        }
      } catch {
        result.failed++
      }
    }
    for (const [, run] of this.runs.entries()) {
      if (run && run.status === 'interrupted' && run.resume?.blockedBy === 'needs-review') result.needsReview++
    }
    return result
  }

  /**
   * B4：把 completed run 的 resume.completion 幂等应用到 s2state。
   * 只处理 status==='completed'、completion.appliedAt 为空且 applyAfter 已到/为空。
   *
   * - timer：若当前 lastScanCursor 仍等于 scanCursorBefore（或都为 null）才写
   *   scanCursorAfter（null 表示整圈结束），不倒退别人已推进的游标；
   *   scanDone 时置 lastFullScanAt=doneAt||now 并清 lastCollectError。
   * - backlog：置 lastBacklogScanAt=doneAt||now，清 lastCollectError。
   * - manual-all：fullScanDone 时置 lastFullScanAt=doneAt||now，lastScanCursor=null。
   *
   * 先写 s2state，再在 run 锁内写回 completion.appliedAt=Date.now()。
   * 返回 {applied:boolean, run?, state?}；不会给 interrupted/未完成 run 应用。
   */
  async applyRunCompletion(runId, { now = Date.now() } = {}) {
    const id = String(runId ?? '')
    const snapshot = this.runs.get(id)
    if (!snapshot) return { applied: false, reason: 'not-found' }
    if (snapshot.status !== 'completed') {
      return { applied: false, run: cloneRunRecord(snapshot), reason: 'not-completed' }
    }
    const completion = snapshot.resume?.completion
    if (!completion || typeof completion !== 'object') {
      return { applied: false, run: cloneRunRecord(snapshot), reason: 'no-completion' }
    }
    if (completion.appliedAt) {
      return { applied: false, run: cloneRunRecord(snapshot), reason: 'already-applied', state: this.getS2State() }
    }
    const applyAfter = completion.applyAfter
    if (typeof applyAfter === 'number' && Number.isFinite(applyAfter) && applyAfter > now) {
      return { applied: false, run: cloneRunRecord(snapshot), reason: 'not-due' }
    }
    const state = this.getS2State()
    const patch = {}
    const kind = completion.kind || null
    const doneAt =
      Number.isFinite(Number(completion.doneAt)) && Number(completion.doneAt) > 0 ? Number(completion.doneAt) : now
    if (kind === 'timer') {
      const before = completion.scanCursorBefore ?? null
      const after = completion.scanCursorAfter ?? null
      const current = state.lastScanCursor ?? null
      if (current === before) patch.lastScanCursor = after
      if (completion.scanDone === true) {
        patch.lastFullScanAt = doneAt
        patch.lastCollectError = null
      }
    } else if (kind === 'backlog') {
      patch.lastBacklogScanAt = doneAt
      patch.lastCollectError = null
    } else if (kind === 'manual-all') {
      if (completion.fullScanDone === true) {
        patch.lastFullScanAt = doneAt
        patch.lastScanCursor = null
      }
    }
    if (Object.keys(patch).length > 0) await this.setS2State(patch)
    const appliedAt = Date.now()
    let updated = null
    await withKey('run:' + id, async () => {
      const cur = this.runs.get(id)
      if (!cur || cur.status !== 'completed') return
      const comp = cur.resume?.completion
      if (!comp || typeof comp !== 'object' || comp.appliedAt) return
      const next = { ...cur, resume: { ...cur.resume, completion: { ...comp, appliedAt } } }
      await this.runs.update(id, () => next)
      updated = next
    })
    if (!updated) {
      return { applied: false, run: cloneRunRecord(this.runs.get(id) ?? snapshot), state: this.getS2State() }
    }
    return { applied: true, run: cloneRunRecord(updated), state: this.getS2State() }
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
          // 恢复时刻不是实际结束时刻。保留 endedAt 的未知语义，另记发现时间；
          // 否则面板会把刚启动误报成“刚刚结束了一次运行”。
          endedAt: cur.endedAt ?? null,
          orphanedAt: now,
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

  /**
   * 合并一次真实模型用量到当日/当月账本，同时保留既有的事前预期与暂停状态。
   * 读取-修改-写回都在 s2state 锁内，所有入口并发记账不会互相覆盖。
   * 只读全局单行，不新增表、不升域版本。
   */
  async recordUsage({ day, month, role = 'unknown', kind = 'unknown', usage = {}, now = Date.now() } = {}) {
    const ymd = day || localDateKey(now)
    const ym = month || ymd.slice(0, 7)
    await withKey('s2state', async () => {
      const cur = this.s2state.get('global')
      const base = cur || {
        lastFullScanAt: 0,
        lastScanCursor: null,
        lastBacklogScanAt: 0,
        lastIdleScanAt: 0,
        lastCollectError: null,
        updatedAt: now,
      }
      const ledger = usageLedgerFor(base.usage, ymd, ym)
      const inputTokens = Number(usage.inputTokens) || 0
      const outputTokens = Number(usage.outputTokens) || 0
      const cacheReadTokens = Number(usage.cacheReadTokens) || 0
      const cacheWriteTokens = Number(usage.cacheWriteTokens) || 0
      const u = {
        calls: 1,
        tokens: Number(usage.totalTokens) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      }
      for (const field of ['calls', 'tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
        ledger.total[field] += u[field]
        ledger.monthTotal[field] += u[field]
      }
      const fields = ['calls', 'tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
      const add = (prior) => {
        const next = storedCounter(prior)
        for (const field of fields) next[field] += u[field]
        return next
      }
      ledger.byRole = { ...ledger.byRole, [role]: add(ledger.byRole[role]) }
      const category = String(kind || 'unknown')
      ledger.byKind = { ...ledger.byKind, [category]: add(ledger.byKind[category]) }
      ledger.monthByKind = { ...ledger.monthByKind, [category]: add(ledger.monthByKind[category]) }
      const duty = usageDuty(role, category)
      ledger.byDuty[duty] = add(ledger.byDuty[duty])
      const next = { ...base, usage: ledger, updatedAt: now }
      if (cur) await this.s2state.update('global', () => next)
      else await this.s2state.put('global', next)
    })
    return this.s2state.get('global')?.usage || null
  }

  /**
   * 每次模型请求发出前登记事前预期。日/月各自累计；轮转日/月时旧周期不计入
   * 新周期，预期也从新周期重新累计，避免昨天的高估豁免今天。
   */
  async planUsage({ day, month, role = 'unknown', kind = 'unknown', tokens = 0, units, calls = 1, now = Date.now() } = {}) {
    const ymd = day || localDateKey(now)
    const ym = month || ymd.slice(0, 7)
    const t = Math.max(0, Math.floor(Number(tokens) || 0))
    const rawUnits = Number(units)
    const u = Number.isFinite(rawUnits) && rawUnits > 0 ? Math.floor(rawUnits) : t
    const c = Math.max(0, Math.floor(Number(calls) || 0))
    await withKey('s2state', async () => {
      const cur = this.s2state.get('global')
      const base = cur || {
        lastFullScanAt: 0,
        lastScanCursor: null,
        lastBacklogScanAt: 0,
        lastIdleScanAt: 0,
        lastCollectError: null,
        updatedAt: now,
      }
      const ledger = usageLedgerFor(base.usage, ymd, ym)
      ledger.forecast.day.tokens += t
      ledger.forecast.day.units += u
      ledger.forecast.day.calls += c
      ledger.forecast.month.tokens += t
      ledger.forecast.month.units += u
      ledger.forecast.month.calls += c
      const next = { ...base, usage: ledger, updatedAt: now }
      if (cur) await this.s2state.update('global', () => next)
      else await this.s2state.put('global', next)
    })
    return this.s2state.get('global')?.usage || null
  }

  /**
   * 花费大幅偏离事前预期时暂停记忆模型调用。若已有暂停，保留最先触发的告警，
   * 避免并发记账覆盖原因；同一把 s2state 锁保证只留下一条有效告警。
   */
  async pauseUsageGuard(alert = {}) {
    let saved = null
    await withKey('s2state', async () => {
      const cur = this.s2state.get('global')
      if (cur?.usageGuard?.paused) {
        saved = cur.usageGuard
        return
      }
      const base = cur || {
        lastFullScanAt: 0,
        lastScanCursor: null,
        lastBacklogScanAt: 0,
        lastIdleScanAt: 0,
        lastCollectError: null,
        updatedAt: alert.at || Date.now(),
      }
      saved = { ...alert, paused: true }
      const next = { ...base, usageGuard: saved, updatedAt: alert.at || Date.now() }
      if (cur) await this.s2state.update('global', () => next)
      else await this.s2state.put('global', next)
    })
    return saved
  }

  /**
   * owner 确认本次异常并恢复自动/助手调用。恢复时把当前周期的预期基线抬到已发生
   * 的实际花费（接受当前账单为新基线），否则同一笔历史花费会让下一次调用立刻再次暂停。
   */
  async ackUsageGuard(now = Date.now()) {
    let saved = null
    await withKey('s2state', async () => {
      const cur = this.s2state.get('global')
      if (!cur?.usageGuard) {
        saved = null
        return
      }
      const guard = { ...cur.usageGuard, paused: false, acknowledgedAt: now }
      let usage = cur.usage
      if (usage) {
        const ledger = usageLedgerFor(usage, usage.day, usage.month)
        if (usage.day === guard.day) {
          ledger.forecast.day.tokens = Math.max(ledger.forecast.day.tokens, ledger.total.tokens)
          ledger.forecast.day.units = Math.max(plannedEquivalent(ledger.forecast.day), equivalentTokens(ledger.total))
          ledger.forecast.day.calls = Math.max(ledger.forecast.day.calls, ledger.total.calls)
        }
        if (usage.month === guard.month) {
          ledger.forecast.month.tokens = Math.max(ledger.forecast.month.tokens, ledger.monthTotal.tokens)
          ledger.forecast.month.units = Math.max(plannedEquivalent(ledger.forecast.month), equivalentTokens(ledger.monthTotal))
          ledger.forecast.month.calls = Math.max(ledger.forecast.month.calls, ledger.monthTotal.calls)
        }
        usage = ledger
      }
      const next = { ...cur, usage, usageGuard: guard, updatedAt: now }
      await this.s2state.update('global', () => next)
      saved = guard
    })
    return saved
  }

  /**
   * B 通道的会话级名单（`bplans` 表，键 = 会话 id）。
   *
   * 两个写入方各写自己那部分：idle 慢判断整份替换 `source='idle'` 的条目；
   * 主对话的 memory_use 按 id 增改 `source='model'` 的条目。互不覆盖。
   * 没有该表（老的单测/精简 Store）时当作空名单。
   */
  getBPlan(sessionId) {
    const empty = { sessionId: String(sessionId || ''), items: [], updatedAt: 0 }
    if (!this.bplans || !sessionId) return empty
    const rec = this.bplans.get(sessionId)
    if (!rec) return empty
    return { ...rec, items: Array.isArray(rec.items) ? rec.items.map((x) => ({ ...x })) : [] }
  }

  /** 用一份新名单替换某个写入方的全部条目（另一方保留）。条目由调用方组好：{id, score, reason, source, ttlTurns, createdAt}。 */
  async replaceBPlan(sessionId, source, items) {
    if (!this.bplans || !sessionId) return
    await withKey('bplan:' + sessionId, async () => {
      const cur = this.bplans.get(sessionId)
      // ⑧：已遗忘的记忆不得借名单写回；顺手清掉旧名单里指向已不存在记忆的条目。
      const alive = (x) => Boolean(x?.id && this.isMemoryAlive(x.id))
      const kept = (cur?.items || []).filter((x) => x.source !== source && alive(x))
      const fresh = (Array.isArray(items) ? items : []).filter(alive)
      const all = [...kept, ...fresh]
      if (all.length === 0) {
        if (cur) await this.bplans.deleteMany([sessionId])
        return
      }
      const record = { sessionId, items: all, updatedAt: Date.now() }
      if (cur) await this.bplans.update(sessionId, () => record)
      else await this.bplans.put(sessionId, record)
    })
  }

  /** 加/改一条名单条目（同 source 同 id 覆盖）。 */
  async upsertBPlanItem(sessionId, item) {
    if (!this.bplans || !sessionId || !item?.id) return
    if (!this.isMemoryAlive(item.id)) return
    await withKey('bplan:' + sessionId, async () => {
      const cur = this.bplans.get(sessionId)
      // ⑧：写名单前在锁内复核记忆仍存在；同时剔除指向已遗忘记忆的旧条目。
      if (!this.isMemoryAlive(item.id)) return
      const kept = (cur?.items || []).filter(
        (x) => x.id !== item.id && this.isMemoryAlive(x.id),
      )
      const record = { sessionId, items: [...kept, item], updatedAt: Date.now() }
      if (cur) await this.bplans.update(sessionId, () => record)
      else await this.bplans.put(sessionId, record)
    })
  }

  // ─────────────────────────── ⑥ 人工置顶 pins ───────────────────────────

  /** 全部人工置顶文本（无表→[]）。作用域解析在 pinned.js 做。 */
  listPins() {
    if (!this.pins) return []
    return [...this.pins.entries()].map(([, rec]) => ({ ...rec }))
  }

  getPin(id) {
    if (!this.pins || !id) return null
    const rec = this.pins.get(id)
    return rec ? { ...rec } : null
  }

  /** 新增或更新（保留 createdAt，刷新 updatedAt）。返回落盘后的记录。 */
  async savePin(pin) {
    if (!this.pins || !pin?.id) return null
    let saved = null
    await withKey('pin:' + pin.id, async () => {
      const now = Date.now()
      const cur = this.pins.get(pin.id)
      if (cur) {
        const next = {
          ...cur,
          scope: pin.scope,
          scopeKey: pin.scopeKey ?? '',
          content: pin.content,
          updatedAt: now,
        }
        await this.pins.update(pin.id, () => next)
        saved = next
      } else {
        const rec = {
          id: pin.id,
          scope: pin.scope,
          scopeKey: pin.scopeKey ?? '',
          content: pin.content,
          createdAt: now,
          updatedAt: now,
        }
        await this.pins.put(pin.id, rec)
        saved = rec
      }
    })
    return saved ? { ...saved } : null
  }

  async removePin(id) {
    if (!this.pins || !id) return false
    let existed = false
    await withKey('pin:' + id, async () => {
      existed = Boolean(this.pins.get(id))
      if (existed) await this.pins.deleteMany([id])
    })
    return existed
  }

  // ─────────────────────────── ⑥ 使用与反馈 ───────────────────────────

  /**
   * 曝光事实（B 索引注入 / A 常驻块）：按 会话×记忆 聚合一行、count 递增。
   * 返回本次实际写入的条数（0 表示无表或缺参）。
   */
  async recordExposure(sessionId, memoryIds) {
    if (!this.feedback || !sessionId) return 0
    const ids = [...new Set((Array.isArray(memoryIds) ? memoryIds : []).filter(Boolean).map(String))]
    if (ids.length === 0) return 0
    let written = 0
    // 与 foldFeedback / ⑦ 强化 / ⑧ 遗忘共用一把账本锁：既不能在折叠按旧快照删行时吞掉
    // 并发新增的次数，也不能给已被遗忘的记忆重新写出一条幽灵曝光。
    await withKey(FEEDBACK_LOCK_KEY, async () => {
      const now = Date.now()
      for (const memoryId of ids) {
        if (!this.isMemoryAlive(memoryId)) continue
        const key = 'exp:' + sessionId + ':' + memoryId
        const cur = this.feedback.get(key)
        if (cur) {
          const next = { ...cur, count: (cur.count || 1) + 1, updatedAt: now }
          await this.feedback.update(key, () => next)
        } else {
          const rec = {
            id: key,
            sessionId,
            memoryId,
            kind: 'exposed',
            source: 'program',
            count: 1,
            score: null,
            note: null,
            createdAt: now,
            updatedAt: now,
          }
          await this.feedback.put(key, rec)
        }
        written++
      }
    })
    return written
  }

  /** 单条反馈事件（read / picked / judged）。返回落盘记录或 null。 */
  async recordFeedbackEvent({
    sessionId,
    memoryId,
    kind,
    source = 'program',
    score = null,
    note = null,
  } = {}) {
    if (!this.feedback || !sessionId || !memoryId || !kind) return null
    const now = Date.now()
    const id = shortId('fb', sessionId + ':' + kind + ':' + memoryId)
    const rec = {
      id,
      sessionId: String(sessionId),
      memoryId: String(memoryId),
      kind,
      source,
      count: 1,
      score: kind === 'judged' && typeof score === 'number' && Number.isFinite(score) ? score : null,
      note: note == null ? null : String(note),
      createdAt: now,
      updatedAt: now,
    }
    // 与折叠、强化、⑧ 遗忘共用账本锁；锁内复核记忆仍存在，已遗忘的记忆不再产生新反馈。
    let stored = false
    await withKey(FEEDBACK_LOCK_KEY, async () => {
      if (!this.isMemoryAlive(rec.memoryId)) return
      await this.feedback.put(id, rec)
      stored = true
    })
    return stored ? rec : null
  }

  /**
   * 该会话里是否真的用过这条记忆：只看 exposed / read / picked 使用事实，
   * 不看任何 judged 行（否则空口判定会给自己背书）。
   */
  hasUsageFact(sessionId, memoryId) {
    if (!this.feedback || !sessionId || !memoryId) return false
    const sid = String(sessionId)
    const mid = String(memoryId)
    for (const [, row] of this.feedback.entries()) {
      if (!row) continue
      if (String(row.sessionId) !== sid || String(row.memoryId) !== mid) continue
      if (row.kind === 'exposed' || row.kind === 'read' || row.kind === 'picked') return true
    }
    return false
  }

  /**
   * idle 整理对一条记忆的判定：同会话×同记忆只保留一行（稳定键 + 账本锁内 upsert），
   * 重复调用只更新这一行的 score/note/updatedAt，不新增行、不重复计数。
   * 必须以该会话里 real 使用事实（exposed/read/picked）为前提；没有就拒绝记录。
   * 返回 { status: 'recorded'|'no-usage'|'missing', record?, updated? }。
   */
  async recordJudgedFeedback({ sessionId, memoryId, score = null, note = null, source = 'idle' } = {}) {
    if (!this.feedback || !sessionId || !memoryId) return { status: 'missing' }
    const sid = String(sessionId)
    const mid = String(memoryId)
    const key = 'fbj:' + sid + ':' + mid
    let result = { status: 'missing' }
    await withKey(FEEDBACK_LOCK_KEY, async () => {
      if (!this.isMemoryAlive(mid)) {
        result = { status: 'missing' }
        return
      }
      if (!this.hasUsageFact(sid, mid)) {
        result = { status: 'no-usage' }
        return
      }
      const now = Date.now()
      const value = typeof score === 'number' && Number.isFinite(score) ? score : null
      const cleanNote = note == null ? null : String(note).slice(0, 300)
      const cur = this.feedback.get(key)
      if (cur) {
        const next = { ...cur, score: value, note: cleanNote, count: 1, updatedAt: now }
        await this.feedback.update(key, () => next)
        result = { status: 'recorded', record: next, updated: true }
        return
      }
      const rec = {
        id: key,
        sessionId: sid,
        memoryId: mid,
        kind: 'judged',
        source,
        count: 1,
        score: value,
        note: cleanNote,
        createdAt: now,
        updatedAt: now,
      }
      await this.feedback.put(key, rec)
      result = { status: 'recorded', record: rec, updated: false }
    })
    return result
  }

  /**
   * 读一条记忆当前生效的 owner 两态反馈，返回白名单对象 `{ rating, updatedAt }` 或 null。
   * 每次返回新对象，不把 feedback 内部行或引用交给调用方；旧数据没有 owner 行时为 null。
   */
  getOwnerFeedback(memoryId) {
    const mid = String(memoryId ?? '').trim()
    if (!mid || !this.feedback || typeof this.feedback.get !== 'function') return null
    const row = this.feedback.get(ownerFeedbackKey(mid))
    if (!row || row.kind !== 'judged' || row.source !== 'owner') return null
    if (String(row.memoryId ?? '') !== mid) return null
    const rating = ownerRatingOfScore(row.score)
    if (!rating) return null
    return { rating, updatedAt: Number(row.updatedAt ?? row.createdAt ?? 0) || 0 }
  }

  /**
   * owner 面板写一次「有用 / 没用」（A1）。与 idle 判定不同：不要求使用事实，
   * 因为这是 owner 自己看到面板条目后的直接表态。
   * - 只接受 rating='useful'|'unhelpful'；其它值返回 { status: 'invalid' }，不落盘。
   * - 持 FEEDBACK_LOCK_KEY 后再查 this.isMemoryAlive：已遗忘、正在遗忘、或并发被删的记忆
   *   一律返回 { status: 'missing' }，不产生幽灵行。
   * - 同一记忆只有一行（键 `fbo:<memoryId>`）：首次写入 createdAt/updatedAt；
   *   重复同评价是纯幂等 no-op（不写、不刷新 updatedAt，返回 unchanged:true）；
   *   有用↔没用只更新同一行的 score/note/updatedAt，保留 createdAt、count 恒为 1。
   * - 只写 feedback 表：不改 memories 的任何字段（version / salience / questioned /
   *   validity / confidence / 正文都不动），更不做删除。
   * 返回 { status:'recorded', record, updated, unchanged }。record 是新拷贝。
   * updated=true 表示这次调用真正落盘了（首次新写或改评）；重复同评价是 unchanged=true、updated=false。
   */
  async recordOwnerFeedback({ memoryId, rating } = {}) {
    const mid = String(memoryId ?? '').trim()
    if (!this.feedback) return { status: 'missing' }
    if (typeof rating !== 'string' || !Object.prototype.hasOwnProperty.call(OWNER_FEEDBACK_SCORES, rating)) {
      return { status: 'invalid' }
    }
    if (!mid) return { status: 'missing' }
    const score = OWNER_FEEDBACK_SCORES[rating]
    const note = OWNER_FEEDBACK_NOTES[rating]
    const key = ownerFeedbackKey(mid)
    let result = { status: 'missing' }
    await withKey(FEEDBACK_LOCK_KEY, async () => {
      if (!this.isMemoryAlive(mid)) {
        result = { status: 'missing' }
        return
      }
      const cur = this.feedback.get(key)
      if (
        cur &&
        cur.kind === 'judged' &&
        cur.source === 'owner' &&
        cur.score === score &&
        cur.note === note &&
        String(cur.sessionId ?? '') === OWNER_FEEDBACK_SESSION_ID &&
        String(cur.memoryId ?? '') === mid
      ) {
        result = { status: 'recorded', record: { ...cur }, updated: false, unchanged: true }
        return
      }
      const now = Date.now()
      if (cur) {
        const next = {
          ...cur,
          id: key,
          sessionId: OWNER_FEEDBACK_SESSION_ID,
          memoryId: mid,
          kind: 'judged',
          source: 'owner',
          count: 1,
          score,
          note,
          createdAt: Number(cur.createdAt ?? now) || now,
          updatedAt: now,
        }
        await this.feedback.update(key, () => next)
        result = { status: 'recorded', record: { ...next }, updated: true, unchanged: false }
        return
      }
      const rec = {
        id: key,
        sessionId: OWNER_FEEDBACK_SESSION_ID,
        memoryId: mid,
        kind: 'judged',
        source: 'owner',
        count: 1,
        score,
        note,
        createdAt: now,
        updatedAt: now,
      }
      await this.feedback.put(key, rec)
      result = { status: 'recorded', record: { ...rec }, updated: true, unchanged: false }
    })
    return result
  }

  // ─────────────────────────── ⑦ 加强（强化台账） ───────────────────────────

  /** 强化台账默认值（无表/未记过都返回 0 值对象，绝不返回 null 给规则层）。 */
  reinforceDefault(memoryId) {
    return {
      memoryId: String(memoryId || ''),
      positiveApplied: 0,
      negativeApplied: 0,
      lastDelta: 0,
      lastSalience: 0.5,
      flaggedNegativeCount: 0,
      flaggedZeroCount: 0,
      flaggedAt: null,
      lastAppliedAt: null,
      updatedAt: 0,
    }
  }

  getReinforce(memoryId) {
    const base = this.reinforceDefault(memoryId)
    if (!this.reinforce || !memoryId) return base
    const rec = this.reinforce.get(memoryId)
    return rec ? { ...base, ...rec } : base
  }

  /**
   * 把终身累计的正/负向积分按差额折算进 salience（同一把 mem 锁内完成，幂等）。
   * - positiveTarget / negativeTarget 是终身累计值（不是本次增量）；
   * - 被举旗的条目：正向挂起（positiveApplied 不推进，摘旗后补），负向照常扣；
   * - 到达上/下限时积分仍算已折算（不会在之后再重复补发/补扣）；
   * - 只改 salience + version/updatedAt；不动 confidence / validity / salienceNote。
   */
  async reinforceMemory(memoryId, { positiveTarget = 0, negativeTarget = 0, now = Date.now() } = {}) {
    if (!this.reinforce || !this.memories || !memoryId) return { applied: false, changed: false }
    return withKey('mem:' + memoryId, async () => {
      const cur = this.memories.get(memoryId)
      if (!cur || cur.mergedInto || cur.archivedAt || cur.validity === 'invalid' || cur.validity === 'stale') {
        return { applied: false, changed: false, skipped: true }
      }
      const ledger = this.getReinforce(memoryId)
      const posTotal = Math.max(0, Number(positiveTarget) || 0)
      const negTotal = Math.max(0, Number(negativeTarget) || 0)
      const posDue = round4(Math.max(0, posTotal - (ledger.positiveApplied || 0)))
      const negDue = round4(Math.max(0, negTotal - (ledger.negativeApplied || 0)))
      const questioned = Boolean(cur.questioned || cur.validity === 'questioned')
      const posApply = questioned ? 0 : posDue
      const negApply = negDue
      if (posApply <= 0 && negApply <= 0) {
        return { applied: false, changed: false, blockedPositive: questioned && posDue > 0 }
      }
      const curSal = typeof cur.salience === 'number' && Number.isFinite(cur.salience) ? cur.salience : 0.5
      const nextSal = round4(Math.min(0.95, Math.max(0.05, curSal + posApply - negApply)))
      const actualDelta = round4(nextSal - curSal)
      const changed = Math.abs(actualDelta) > 1e-9
      if (changed) {
        await this.memories.update(memoryId, () => ({
          ...cur,
          salience: nextSal,
          version: (cur.version || 0) + 1,
          updatedAt: now,
        }))
      }
      const nextLedger = {
        ...ledger,
        memoryId,
        // 被举旗时正向积分挂起（保持原值）；其余情况消费到目标值（单调不回退）。
        positiveApplied: questioned ? ledger.positiveApplied || 0 : Math.max(ledger.positiveApplied || 0, posTotal),
        negativeApplied: Math.max(ledger.negativeApplied || 0, negTotal),
        lastDelta: actualDelta,
        lastSalience: nextSal,
        lastAppliedAt: now,
        updatedAt: now,
      }
      const oldLedger = this.reinforce.get(memoryId)
      if (oldLedger) await this.reinforce.update(memoryId, () => nextLedger)
      else await this.reinforce.put(memoryId, nextLedger)
      return { applied: true, changed, delta: actualDelta, salience: nextSal, questioned }
    })
  }

  /**
   * ⑦ 自动举旗（严格阈值，任一满足即触发）：
   *   - 出现 score = 0（反作用）；或
   *   - 累计负向判定 ≥ 2 次且负向平均分 ≤ 0.3。
   * 只挂 questioned（questionedBy='reinforce'），绝不改 validity。
   * 已举旗的条目不重复改写；摘旗后只有新增的负向证据超过上次覆盖量才会再举。
   */
  async applyAutoFlag(memoryId, { negativeCount = 0, zeroCount = 0, negativeScoreSum = 0, minScore = null, now = Date.now() } = {}) {
    if (!this.reinforce || !this.memories || !memoryId) return { flagged: false }
    return withKey('mem:' + memoryId, async () => {
      const cur = this.memories.get(memoryId)
      if (!cur || cur.mergedInto || cur.archivedAt || cur.validity === 'invalid' || cur.validity === 'stale') {
        return { flagged: false, skipped: true }
      }
      const ledger = this.getReinforce(memoryId)
      const negCount = Math.max(0, Math.round(Number(negativeCount) || 0))
      const zeros = Math.max(0, Math.round(Number(zeroCount) || 0))
      const negSum = Number(negativeScoreSum) || 0
      const flaggedNeg = Number(ledger.flaggedNegativeCount) || 0
      const flaggedZero = Number(ledger.flaggedZeroCount) || 0
      const already = Boolean(cur.questioned || cur.validity === 'questioned')
      if (already) {
        // 别人已经举旗 / 此前已自动举旗：把这批证据记为“已覆盖”，避免摘旗后拿旧证据再举。
        if (negCount > flaggedNeg || zeros > flaggedZero) {
          const synced = {
            ...ledger,
            memoryId,
            flaggedNegativeCount: Math.max(flaggedNeg, negCount),
            flaggedZeroCount: Math.max(flaggedZero, zeros),
            updatedAt: now,
          }
          const old = this.reinforce.get(memoryId)
          if (old) await this.reinforce.update(memoryId, () => synced)
          else await this.reinforce.put(memoryId, synced)
        }
        return { flagged: false, already: true }
      }
      const newZero = zeros > 0 && zeros > flaggedZero
      const avg = negCount > 0 ? negSum / negCount : 1
      const avgRule = negCount >= 2 && avg <= 0.3 + 1e-9 && negCount > flaggedNeg
      if (!newZero && !avgRule) return { flagged: false }
      const reasons = []
      if (newZero) reasons.push(`出现 ${zeros} 次 score=0（反作用）`)
      if (avgRule) {
        const low = typeof minScore === 'number' && Number.isFinite(minScore) ? `，最低分 ${minScore}` : ''
        reasons.push(`负向判定 ${negCount} 次，均值 ${round4(avg)}${low}`)
      }
      const note = ('⑦ 强化规则：' + reasons.join('；')).slice(0, 200)
      await this.memories.update(memoryId, () => ({
        ...cur,
        questioned: true,
        questionedBy: 'reinforce',
        questionedNote: note,
        questionedAt: now,
        version: (cur.version || 0) + 1,
        updatedAt: now,
      }))
      const nextLedger = {
        ...ledger,
        memoryId,
        flaggedNegativeCount: Math.max(flaggedNeg, negCount),
        flaggedZeroCount: Math.max(flaggedZero, zeros),
        flaggedAt: now,
        updatedAt: now,
      }
      const old = this.reinforce.get(memoryId)
      if (old) await this.reinforce.update(memoryId, () => nextLedger)
      else await this.reinforce.put(memoryId, nextLedger)
      return { flagged: true, note }
    })
  }

  /**
   * 过期反馈折叠：把 updatedAt < now - retentionMs 的行按 memoryId 累计进
   * feedbackstats（终身汇总），再从 feedback 表删除这些旧行。活跃行永远不删。
   * A1：source='owner' 的 judged 行（owner 面板两态反馈）是常驻当前态，不参与折叠、
   * 不删除、不计入 feedbackstats；只随改评更新或随记忆遗忘清理。
   * 返回 {folded, memories}（folded=删除的事件行数，memories=涉及的记忆数）。
   */
  async foldFeedback({ now = Date.now(), retentionMs = 30 * 864e5 } = {}) {
    if (!this.feedback || !this.feedbackstats) return { folded: 0, memories: 0 }
    let folded = 0
    let memories = 0
    await withKey(FEEDBACK_LOCK_KEY, async () => {
      const cutoff = now - retentionMs
      const oldKeys = []
      const byMemory = new Map()
      for (const [key, row] of this.feedback.entries()) {
        if (!row) continue
        // A1：owner 面板的「有用 / 没用」是常驻当前态，不是可折叠的会话事件。
        // 不折叠、不删除（否则改评会重复计数/丢失当前态）；保留到改评、显式删除或记忆被遗忘。
        // 旧 idle/program 行不受影响，照常按保留期折叠。
        if (row.source === 'owner') continue
        const ts = row.updatedAt ?? row.createdAt ?? 0
        if (ts >= cutoff) continue
        oldKeys.push(key)
        const id = row.memoryId
        let agg = byMemory.get(id)
        if (!agg) {
          agg = {
            exposed: 0,
            read: 0,
            picked: 0,
            judged: 0,
            unknown: 0,
            sum: 0,
            useful: 0,
            positiveCount: 0,
            positiveCredit: 0,
            negativeCount: 0,
            negativeScoreSum: 0,
            negativePenalty: 0,
            zeroCount: 0,
            minScore: null,
          }
          byMemory.set(id, agg)
        }
        const n = Number(row.count) > 0 ? Number(row.count) : 1
        if (row.kind === 'exposed') agg.exposed += n
        else if (row.kind === 'read') agg.read += n
        else if (row.kind === 'picked') agg.picked += n
        else if (row.kind === 'judged') {
          agg.judged += 1
          if (typeof row.score === 'number' && Number.isFinite(row.score)) {
            agg.sum += row.score
            agg.useful += 1
            agg.minScore = agg.minScore === null ? row.score : Math.min(agg.minScore, row.score)
            if (row.score >= 0.5) {
              agg.positiveCount += 1
              agg.positiveCredit += creditOfScore(row.score)
            } else {
              agg.negativeCount += 1
              agg.negativeScoreSum += row.score
              agg.negativePenalty += penaltyOfScore(row.score)
              if (row.score === 0) agg.zeroCount += 1
            }
          } else {
            agg.unknown += 1
          }
        }
      }
      if (oldKeys.length === 0) return
      for (const [memoryId, agg] of byMemory) {
        const cur = this.feedbackstats.get(memoryId)
        const base = cur || {
          memoryId,
          exposedCount: 0,
          readCount: 0,
          pickedCount: 0,
          judgedCount: 0,
          unknownCount: 0,
          usefulnessSum: 0,
          usefulnessCount: 0,
          positiveCount: 0,
          positiveCredit: 0,
          negativeCount: 0,
          negativeScoreSum: 0,
          negativePenalty: 0,
          zeroCount: 0,
          minScore: null,
          updatedAt: 0,
        }
        const prevMin = typeof base.minScore === 'number' && Number.isFinite(base.minScore) ? base.minScore : null
        const nextMin =
          agg.minScore === null ? prevMin : prevMin === null ? agg.minScore : Math.min(prevMin, agg.minScore)
        const next = {
          ...base,
          memoryId,
          exposedCount: (base.exposedCount || 0) + agg.exposed,
          readCount: (base.readCount || 0) + agg.read,
          pickedCount: (base.pickedCount || 0) + agg.picked,
          judgedCount: (base.judgedCount || 0) + agg.judged,
          unknownCount: (base.unknownCount || 0) + agg.unknown,
          usefulnessSum: (base.usefulnessSum || 0) + agg.sum,
          usefulnessCount: (base.usefulnessCount || 0) + agg.useful,
          positiveCount: (base.positiveCount || 0) + agg.positiveCount,
          positiveCredit: round4((base.positiveCredit || 0) + agg.positiveCredit),
          negativeCount: (base.negativeCount || 0) + agg.negativeCount,
          negativeScoreSum: round4((base.negativeScoreSum || 0) + agg.negativeScoreSum),
          negativePenalty: round4((base.negativePenalty || 0) + agg.negativePenalty),
          zeroCount: (base.zeroCount || 0) + agg.zeroCount,
          minScore: nextMin,
          updatedAt: now,
        }
        if (cur) await this.feedbackstats.update(memoryId, () => next)
        else await this.feedbackstats.put(memoryId, next)
      }
      await this.feedback.deleteMany(oldKeys)
      folded = oldKeys.length
      memories = byMemory.size
    })
    return { folded, memories }
  }

  // ─────────────────────────── ⑧ 遗忘（物理删除 + 关联清理 + 无正文墓碑） ───────────────────────────

  /** 找出某条记忆尚未确认完成的删除意图（无正文，存在 forgetlog 中）。 */
  _findPendingForgetJob(memoryId) {
    if (!this.forgetlog?.entries) return null
    const id = String(memoryId)
    for (const [key, rec] of this.forgetlog.entries()) {
      if (rec?.state === 'pending' && String(rec.memoryId) === id) {
        return { ...rec, id: rec.id || key, cleaned: { ...emptyForgetCounts(), ...(rec.cleaned || {}) } }
      }
    }
    return null
  }

  /** 把已清理的阶段计数持久化到待办本身；崩溃后重试从这份进度继续，不重复计入。 */
  async _checkpointForgetJob(job, counts) {
    job.cleaned = { ...counts }
    if (!this.forgetlog) return
    const snapshot = { ...job, state: 'pending', deletedAt: null, cleaned: { ...counts } }
    await this.forgetlog.update(job.id, () => snapshot)
  }

  /**
   * 启动或定时整理时重放未完成的遗忘。强制走内部删除（已受理的意图不因保留期重算而取消），
   * 逐条隔离错误；失败的记录与 `_forgettingMemoryIds` 防护保留，下次重试仍可继续。
   */
  async recoverForgetJobs({ now = Date.now() } = {}) {
    const pending = []
    if (this.forgetlog?.entries) {
      for (const [, rec] of this.forgetlog.entries()) {
        if (rec?.state === 'pending' && rec.memoryId) pending.push(rec)
      }
    }
    let recovered = 0
    let failed = 0
    const errors = []
    for (const rec of pending) {
      try {
        const r = await this.forgetMemories([rec.memoryId], {
          mode: rec.mode === 'auto' ? 'auto' : 'owner',
          reason: rec.reason || '',
          now,
          guard: () => true,
        })
        if (r.ids.includes(String(rec.memoryId))) recovered++
      } catch (err) {
        failed++
        errors.push({ memoryId: rec.memoryId, error: err?.message || String(err) })
      }
    }
    return { total: pending.length, recovered, failed, errors }
  }

  /**
   * 删除一批记忆并清理指向它们的活跃状态/衍生文本。仅由 ⑧ 的自动清理与 owner API 调用；
   * 不对模型开工具。返回实际删除的 id、各类清理计数与墓碑。
   *
   * 顺序：先在 forgetlog 写下无正文的 pending 意图，再为每条记忆做可重复的关联清理
   * （反馈、B 名单、候选料、finding、run 审计文本、引用它的 pending 合并申请），全部
   * 成功后才删除记忆本体并把同一意图转成 complete 无正文墓碑。中途任何一步抛错/进程
   * 退出，pending 与内存防护标记保留；重试从剩余引用继续，即使本体已删也会补完墓碑。
   * 这是"最终可完成的删除意图"，不是多表原子事务：中途仍可能暂时留有引用。
   *
   * 并发：持有反馈账本锁 FEEDBACK_LOCK_KEY，再按 `mergeproposal` → `mem:<id>` →
   * `bplan:*` / `cand:*` / `finding:*` / `run:*` 的顺序取锁。审批路径也是
   * `mergeproposal` → `mem`，同序不互等；其他写入方要么只拿后面的单锁，要么先拿
   * FEEDBACK_LOCK_KEY。锁内对每条关联记录都重读后再判断，避免删掉刚写入的其他记忆数据。
   * 清理期间用 `_forgettingMemoryIds` 挡住短锁写入方把该记忆重新挂回引用。
   */
  async forgetMemories(rawIds, { mode = 'owner', reason = '', now = Date.now(), guard = null } = {}) {
    const ids = [...new Set((Array.isArray(rawIds) ? rawIds : [rawIds]).filter(Boolean).map(String))]
    const totals = emptyForgetCounts()
    const forgottenIds = []
    const tombstones = []
    if (!this.memories || ids.length === 0) {
      return { forgotten: 0, ids: [], cleaned: totals, tombstones }
    }

    await withKey(FEEDBACK_LOCK_KEY, async () => {
      for (const id of ids) {
        let counts = emptyForgetCounts()
        let removed = null
        let tombstone = null

        const run = async () => {
          await withKey('mem:' + id, async () => {
            const cur = this.memories.get(id)
            const pending = this._findPendingForgetJob(id)
            if (!cur) {
              if (!pending) return
              // 上次已经删掉本体但没来得及写完成标记：直接补完，不重复计分/不要求重新过保留期。
              this._forgettingMemoryIds.add(id)
              let finished = false
              try {
                counts = { ...emptyForgetCounts(), ...(pending.cleaned || {}) }
                const completed = { ...pending, state: 'complete', deletedAt: now, cleaned: { ...counts } }
                if (this.forgetlog) await this.forgetlog.update(pending.id, () => completed)
                tombstone = completed
                removed = { id }
                finished = true
              } finally {
                if (finished) this._forgettingMemoryIds.delete(id)
              }
              return
            }
            // 已经持久化的删除意图不因重算的资格（例如保留期）失效；新请求才检查 guard。
            if (!pending && typeof guard === 'function' && !(await guard({ ...cur, id }))) return
            this._forgettingMemoryIds.add(id)
            let recorded = !!pending
            let finished = false
            try {
              let job = pending
              if (job) {
                counts = { ...emptyForgetCounts(), ...(job.cleaned || {}) }
              } else {
                job = {
                  id: shortId('fg', `${id}:${mode}:${now}:${Math.random()}`),
                  memoryId: id,
                  mode: mode === 'auto' ? 'auto' : 'owner',
                  reason: String(reason || (mode === 'auto' ? 'retention-expired' : 'owner-explicit')).slice(0, 200),
                  origin: cur.origin === 'owner' ? 'owner' : 'derived',
                  domain: cur.domain || '',
                  validity: cur.validity ?? null,
                  recall: cur.recall ?? null,
                  state: 'pending',
                  startedAt: now,
                  deletedAt: null,
                  cleaned: emptyForgetCounts(),
                }
                if (this.forgetlog) {
                  await this.forgetlog.put(job.id, { ...job, cleaned: { ...job.cleaned } })
                  recorded = true
                }
              }
              const snapshot = { ...cur }
              const tokens = forgetTokens([snapshot])
              let textFields = 0

              // 1) 纯反馈派生的表：整行属于这条记忆，直接删。
              if (this.feedback) {
                const keys = []
                for (const [key, row] of this.feedback.entries()) {
                  if (row && String(row.memoryId) === id) keys.push(key)
                }
                if (keys.length > 0) {
                  await this.feedback.deleteMany(keys)
                  counts.feedbackRows += keys.length
                }
              }
              if (this.feedbackstats) {
                const keys = []
                for (const [key, row] of this.feedbackstats.entries()) {
                  if (key === id || String(row?.memoryId) === id) keys.push(key)
                }
                if (keys.length > 0) {
                  await this.feedbackstats.deleteMany(keys)
                  counts.feedbackStats += keys.length
                }
              }
              if (this.reinforce) {
                const keys = []
                for (const [key, row] of this.reinforce.entries()) {
                  if (key === id || String(row?.memoryId) === id) keys.push(key)
                }
                if (keys.length > 0) {
                  await this.reinforce.deleteMany(keys)
                  counts.reinforce += keys.length
                }
              }
              await this._checkpointForgetJob(job, counts)

              // 2) 会话级 B 名单：删掉指向它的条目，空名单整行清掉；在 bplan 锁内重读。
              if (this.bplans) {
                for (const [sessionId, plan] of [...this.bplans.entries()]) {
                  if (!(plan?.items || []).some((x) => String(x.id) === id)) continue
                  await withKey('bplan:' + sessionId, async () => {
                    const row = this.bplans.get(sessionId)
                    if (!row) return
                    const before = Array.isArray(row.items) ? row.items : []
                    const after = before.filter((x) => String(x.id) !== id)
                    const dropped = before.length - after.length
                    if (dropped <= 0) return
                    counts.bplanItems += dropped
                    if (after.length === 0) await this.bplans.deleteMany([sessionId])
                    else await this.bplans.update(sessionId, () => ({ ...row, items: after, updatedAt: now }))
                  })
                }
              }
              await this._checkpointForgetJob(job, counts)

              // 3) 由它生成的那条候选料：整行属于该记忆，删。其他候选料（包括其他记忆的）不碰。
              if (this.candidates) {
                for (const [candId, c] of [...this.candidates.entries()]) {
                  if (String(c?.memoryId ?? '') !== id) continue
                  await withKey('cand:' + candId, async () => {
                    const row = this.candidates.get(candId)
                    if (!row || String(row.memoryId ?? '') !== id) return
                    await this.candidates.deleteMany([candId])
                    counts.candidates++
                  })
                }
              }
              await this._checkpointForgetJob(job, counts)

              // 4) findings：全部对象都被遗忘 → 删整条；仍涉及其他记忆 → 摘掉被遗忘的 id，
              //    open 的结论因失去一方而作废（dismissedBy='forget'），并脱敏文本中的目标原文。
              if (this.findings) {
                for (const [findingId] of [...this.findings.entries()]) {
                  await withKey('finding:' + findingId, async () => {
                    const row = this.findings.get(findingId)
                    if (!row) return
                    const mids = Array.isArray(row.memoryIds) ? row.memoryIds.map(String) : []
                    if (!mids.includes(id)) return
                    const remaining = [...new Set(mids.filter((x) => x !== id))]
                    if (remaining.length === 0) {
                      await this.findings.deleteMany([findingId])
                      counts.findings++
                      return
                    }
                    const next = { ...row, memoryIds: remaining }
                    let changed = remaining.length !== mids.length
                    for (const key of ['summary', 'suggestedAction', 'confidence', 'dismissNote']) {
                      if (typeof row[key] !== 'string') continue
                      const r = redactText(row[key], tokens)
                      if (r.changed) {
                        next[key] = r.value
                        changed = true
                        textFields++
                      }
                    }
                    if (row.status === 'open') {
                      next.status = 'dismissed'
                      next.dismissedAt = now
                      next.dismissedBy = 'forget'
                      next.dismissNote = '相关记忆已遗忘，原结论不再适用'
                      changed = true
                    }
                    if (!changed) return
                    await this.findings.update(findingId, () => next)
                    counts.findingsTrimmed++
                  })
                }
              }
              await this._checkpointForgetJob(job, counts)

              // 5) runs 是跨记忆的全局审计：绝不整行删；只在 detail / scan.route / scan.error
              //    中把目标记忆的 id 与原文片段替换为「[已遗忘]」，其他记忆的审计文本原样保留。
              if (this.runs) {
                for (const [runId] of [...this.runs.entries()]) {
                  await withKey('run:' + runId, async () => {
                    const row = this.runs.get(runId)
                    if (!row) return
                    const next = { ...row }
                    let changed = false
                    const scrub = (value) => {
                      if (typeof value !== 'string') return value
                      const r = redactText(value, tokens)
                      if (r.changed) {
                        changed = true
                        textFields++
                      }
                      return r.value
                    }
                    if (typeof row.detail === 'string') next.detail = scrub(row.detail)
                    if (row.scan && typeof row.scan === 'object') {
                      const scan = { ...row.scan }
                      let scanChanged = false
                      for (const key of ['route', 'error']) {
                        if (typeof scan[key] !== 'string') continue
                        const before = scan[key]
                        scan[key] = scrub(scan[key])
                        if (scan[key] !== before) scanChanged = true
                      }
                      if (scanChanged) next.scan = scan
                    }
                    if (!changed) return
                    await this.runs.update(runId, () => next)
                    counts.runsRedacted++
                  })
                }
              }
              counts.textFieldsRedacted += textFields
              await this._checkpointForgetJob(job, counts)

              // 6) 合并申请：正文给面板看/删除，绝不删除或改写；只把仍 pending 且引用
              //    本条记忆的申请标成 rejected，已决定（approved/rejected）的记录保留。
              //    与审批/恢复共用全局 'mergeproposal' 锁；调用方已经先拿了这把锁。
              if (this.mergeproposals) {
                for (const [proposalId, proposal] of [...this.mergeproposals.entries()]) {
                  if (!proposal || proposal.status !== 'pending') continue
                  const refs = [proposal.keepId, ...(Array.isArray(proposal.mergeIds) ? proposal.mergeIds : [])].map(String)
                  if (!refs.includes(id)) continue
                  const row = this.mergeproposals.get(proposalId)
                  if (!row || row.status !== 'pending') continue
                  await this.mergeproposals.update(proposalId, () => ({
                    ...row,
                    status: 'rejected',
                    decidedAt: now,
                    decidedBy: 'system',
                    decideNote: '相关记忆已被遗忘，申请不再适用',
                  }))
                }
              }
              await this._checkpointForgetJob(job, counts)

              // 7) 引用全部清干净，最后才删本体。
              await this.memories.deleteMany([id])
              removed = { ...snapshot, id }

              // 8) 同一无正文待办转成完成墓碑：只有元数据与清理计数，绝不写回正文/摘要/关键词。
              tombstone = {
                ...job,
                state: 'complete',
                deletedAt: now,
                cleaned: { ...counts },
              }
              if (this.forgetlog) await this.forgetlog.update(job.id, () => tombstone)
              finished = true
            } finally {
              if (!recorded || finished) this._forgettingMemoryIds.delete(id)
            }
          })
        }

        // 批准/恢复也先拿 `mergeproposal` 再进 `mem`；遗忘清理同样按这个顺序。
        if (this.mergeproposals) await withKey('mergeproposal', run)
        else await run()
        if (!removed || !tombstone) continue
        tombstones.push(tombstone)
        forgottenIds.push(id)
        for (const key of Object.keys(totals)) totals[key] += counts[key]
      }
    })
    return { forgotten: forgottenIds.length, ids: forgottenIds, cleaned: totals, tombstones }
  }
}
