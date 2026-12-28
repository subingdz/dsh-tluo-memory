import { LIMITS, PIN_SCOPES } from './schema.js'
import { normalizeScopeKey } from './pinned.js'
import { fingerprintOf } from './util/fingerprint.js'
import { OWNER_FEEDBACK_SCORES, ownerRatingOfScore } from './store.js'

/**
 * ⑥ owner 人工记忆（普通档，2026-12-16 用户纠正后拆出）。
 *
 * owner 在设置面板人工填写 ≠ pinned：
 * - 本文件处理**未显式标记 pinned** 的条目：它们是普通记忆，写进 `memories`，
 *   `origin = 'owner'`，初始 `recall = 'unlisted'`、`salience = 0.5`，之后照常参与
 *   A/B/C 打分、档位与反馈；原文/摘要/关键词/归属只有 owner 经本接口能改，
 *   整理 agent 最多打分、举旗、复核，不能合并或拆分人工记忆；
 * - 显式标记 pinned 的条目走 `memoryPinned`（`src/pinned.js` / `pins` 表），
 *   是常驻层最高优先的人工文本，不参与打分。
 *
 * 作用域映射沿用记忆库的 domain 语义：
 * - global    → domain `owner`，domainKey 空串；
 * - workspace → domain `project`，domainKey 为归一化 cwd；
 * - session   → domain `task`，domainKey 为会话 id。
 *
 * 设置面板接这个程序接口 `ctx.get('memoryManual')`；当前不开放给任何 agent 工具。
 * 除人工记忆 CRUD 外，owner 还可经这里审批/修正全部记忆（含系统提炼）；
 * 系统流程仍然不能修改 owner 人工原文。
 */

const SCOPE_DOMAIN = { global: 'owner', workspace: 'project', session: 'task' }

function targetOf(scope, scopeKey) {
  if (!PIN_SCOPES.includes(scope)) {
    throw new Error(`scope must be one of ${PIN_SCOPES.join('|')}`)
  }
  const key = normalizeScopeKey(scope, scopeKey)
  if (scope !== 'global' && !key) {
    throw new Error(`scopeKey is required for scope=${scope}`)
  }
  return { domain: SCOPE_DOMAIN[scope], domainKey: key }
}

function cleanContent(input) {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('owner manual memory content is required')
  if (text.length > LIMITS.contentChars) {
    throw new Error(
      `owner manual memory content too long (${text.length} > ${LIMITS.contentChars} chars)`,
    )
  }
  return text
}

function cleanConfidence(input) {
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0 || input > 1) {
    throw new Error('confidence must be a number 0–1')
  }
  return input
}

/** 默认摘要：压空白后取前 120 字（与 memories 的默认摘要口径一致）。 */
function defaultSummary(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120)
}

function cleanId(input) {
  const id = String(input ?? '').trim()
  if (!id) throw new Error('memory id is required')
  return id
}

function cleanVersion(input) {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1) {
    throw new Error('expectVersion must be a positive integer from the memory being changed')
  }
  return input
}

function cleanKeywords(input) {
  if (!Array.isArray(input)) throw new Error('keywords must be an array of strings')
  const seen = new Set()
  const out = []
  for (const raw of input) {
    const kw = String(raw ?? '').trim()
    if (!kw || seen.has(kw)) continue
    seen.add(kw)
    out.push(kw)
  }
  if (out.length > LIMITS.keywords) throw new Error(`keywords too long (${out.length} > ${LIMITS.keywords})`)
  return out
}

export function createManualMemoryApi({ store }) {
  /** 列出 owner 人工填写的**普通**记忆（不包含 pins 表中的置顶文本）。 */
  function list({ scope, scopeKey } = {}) {
    const out = []
    for (const m of store.allMemories()) {
      if (m.origin !== 'owner') continue
      if (scope) {
        if (!PIN_SCOPES.includes(scope)) {
          throw new Error(`scope must be one of ${PIN_SCOPES.join('|')}`)
        }
        if (m.domain !== SCOPE_DOMAIN[scope]) continue
        if (scope !== 'global' && scopeKey != null) {
          if (m.domainKey !== normalizeScopeKey(scope, scopeKey)) continue
        }
      }
      out.push(m)
    }
    out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)))
    return out
  }

  /** 取一条 owner 人工普通记忆；非人工或不存在返回 null。 */
  function get(id) {
    const m = id ? store.getMemory(id) : null
    return m && m.origin === 'owner' ? m : null
  }

  /**
   * 新建或修改一条 owner 人工的普通记忆。
   * - 无 id：新建；scope 必填，content 必填，summary 缺省取压空白后的前 120 字，
   *   keywords 缺省 []，confidence 缺省 0.6，recall='unlisted'、salience=0.5。
   * - 有 id：只能改本接口建的（origin='owner'）；可改 content / summary / keywords /
   *   confidence，或传 scope（+ scopeKey）改作用域。改 content 未传 summary 时摘要自动跟随。
   * 置顶不在这里：要 pinned 请另调 `memoryPinned.set`（显式标记）。
   */
  async function save({ id, scope, scopeKey, content, summary, keywords, confidence } = {}) {
    if (id) {
      const cur = get(id)
      if (!cur) throw new Error(`owner manual memory not found: ${id}`)
      const patch = {}
      if (scope !== undefined) {
        const target = targetOf(scope, scopeKey)
        patch.domain = target.domain
        patch.domainKey = target.domainKey
      } else if (scopeKey !== undefined) {
        throw new Error('scope is required when updating scopeKey')
      }
      if (content !== undefined) {
        const text = cleanContent(content)
        patch.content = text
        patch.fingerprint = fingerprintOf(text)
        const dup = store.findByFingerprint?.(patch.fingerprint)
        patch.duplicateOf = dup && dup.id !== id ? dup.id : null
        if (summary === undefined) patch.summary = defaultSummary(text)
      }
      if (summary !== undefined) patch.summary = String(summary ?? '').trim()
      if (keywords !== undefined) {
        if (!Array.isArray(keywords)) throw new Error('keywords must be an array of strings')
        patch.keywords = keywords.map((k) => String(k))
      }
      if (confidence !== undefined) patch.confidence = cleanConfidence(confidence)
      // 读到写之间若另一条流程更新了同一条记忆，宁可报版本冲突让 owner 重试，
      // 也不能拿刚才读到的旧快照覆盖后写入的正文/归属。
      if (Object.keys(patch).length > 0) {
        await store.patchMemory(id, patch, { actor: 'owner', expectVersion: cur.version })
      }
      return store.getMemory(id)
    }

    const target = targetOf(scope, scopeKey)
    const text = cleanContent(content)
    if (keywords !== undefined && !Array.isArray(keywords)) {
      throw new Error('keywords must be an array of strings')
    }
    return store.createMemory({
      domain: target.domain,
      domainKey: target.domainKey,
      content: text,
      summary: summary === undefined ? defaultSummary(text) : String(summary ?? '').trim(),
      keywords: keywords === undefined ? [] : keywords.map((k) => String(k)),
      confidence: confidence === undefined ? 0.6 : cleanConfidence(confidence),
      validity: 'valid',
      needsReview: false,
      provenance: { sessionId: 'owner:' + scope, seqStart: 0, seqEnd: 0 },
      sessionId: 'owner:' + scope,
      origin: 'owner',
      recall: 'unlisted',
      salience: 0.5,
    })
  }

  /**
   * owner 对任意一条记忆的审批（不仅限人工录入的记忆）。
   * - approve：一次清除待复核/被质疑并可选更新置信度；
   * - untrusted：记录 questioned=true、来源 owner 与说明，不改 validity/归属/origin。
   * 必须带详情里读到的 expectVersion；期间被别的流程改过就抛版本冲突，不覆盖新版本。
   */
  async function review({ id, expectVersion, decision, confidence, note } = {}) {
    const mid = cleanId(id)
    const version = cleanVersion(expectVersion)
    if (decision !== 'approve' && decision !== 'untrusted') {
      throw new Error('decision must be approve or untrusted')
    }
    if (confidence !== undefined) cleanConfidence(confidence)
    const cur = store.getMemory(mid)
    if (!cur) throw new Error(`memory not found: ${mid}`)
    const patch = decision === 'approve'
      ? { needsReview: false, questioned: false, questionedBy: null, questionedNote: null, questionedAt: null }
      : {
          needsReview: false,
          questioned: true,
          questionedBy: 'owner',
          questionedNote: String(note ?? '').trim().slice(0, 300) || 'owner 标记该条记忆不可信',
          questionedAt: Date.now(),
        }
    if (confidence !== undefined) patch.confidence = confidence
    const saved = await store.patchMemory(mid, patch, { actor: 'owner', expectVersion: version })
    if (!saved) throw new Error(`memory not found: ${mid}`)
    return saved
  }

  /**
   * owner 修正任意记忆的正文/摘要/关键词/置信度（不改归属、origin 或有效性）。
   * 正文变化时同步重算指纹与重复标记；必须带 expectVersion。
   */
  async function edit({ id, expectVersion, content, summary, keywords, confidence } = {}) {
    const mid = cleanId(id)
    const version = cleanVersion(expectVersion)
    const cur = store.getMemory(mid)
    if (!cur) throw new Error(`memory not found: ${mid}`)
    const patch = {}
    let text
    if (content !== undefined) {
      text = cleanContent(content)
      patch.content = text
      patch.fingerprint = fingerprintOf(text)
      const dup = store.findByFingerprint?.(patch.fingerprint)
      patch.duplicateOf = dup && dup.id !== mid ? dup.id : null
      if (summary === undefined) patch.summary = defaultSummary(text)
    }
    if (summary !== undefined) {
      const s = String(summary ?? '').trim()
      if (s.length > LIMITS.summaryChars) {
        throw new Error(`summary too long (${s.length} > ${LIMITS.summaryChars} chars)`)
      }
      patch.summary = s || defaultSummary(text ?? cur.content)
    }
    if (keywords !== undefined) patch.keywords = cleanKeywords(keywords)
    if (confidence !== undefined) patch.confidence = cleanConfidence(confidence)
    if (Object.keys(patch).length === 0) throw new Error('no editable memory fields provided')
    const saved = await store.patchMemory(mid, patch, { actor: 'owner', expectVersion: version })
    if (!saved) throw new Error(`memory not found: ${mid}`)
    return saved
  }

  /**
   * A1：owner 面板对任意现存记忆表态「有用 / 没用」（只有两态，必须二选一）。
   * - 只写 feedback 表：不传 actor、不走 patchMemory，不改记忆任何字段，不删除、不举旗，
   *   也不把「没用」当成不可信、置信度或有效性下降；
   * - 已遗忘/不存在的记忆由 store 在锁内判 missing 并拒绝，不留幽灵行；
   * - 不要求 expectVersion：表态不覆盖记忆内容，与并发改正文互不冲突。
   * 返回白名单结果：{ id, rating, ownerFeedback:{rating,updatedAt}, updated, unchanged }。
   * updated=true 表示这次新写/改评了落盘行；unchanged=true 表示重复同评价的幂等 no-op。
   */
  async function feedback({ id, rating } = {}) {
    const mid = cleanId(id)
    if (typeof rating !== 'string' || !Object.prototype.hasOwnProperty.call(OWNER_FEEDBACK_SCORES, rating)) {
      throw new Error('rating must be useful or unhelpful')
    }
    const res = await store.recordOwnerFeedback?.({ memoryId: mid, rating })
    if (!res || res.status === 'missing') throw new Error(`memory not found: ${mid}`)
    if (res.status !== 'recorded' || !res.record) throw new Error('rating must be useful or unhelpful')
    const current = ownerRatingOfScore(res.record.score)
    if (!current) throw new Error('owner feedback could not be recorded')
    return {
      id: mid,
      rating: current,
      ownerFeedback: { rating: current, updatedAt: Number(res.record.updatedAt ?? res.record.createdAt ?? 0) || 0 },
      updated: Boolean(res.updated),
      unchanged: Boolean(res.unchanged),
    }
  }

  return { list, get, save, review, edit, feedback }
}
