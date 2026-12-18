/**
 * 记忆检索打分（⑤ 召回的第一块地基）。
 *
 * 为什么重写：旧实现是 substring 或匹配、每命中一个词 +1 分，且中文按**单字**切分。
 * 实测（`.probe/p89.mjs`，40 条查询）：每个查询命中 p50 = 197 条、100% 的查询命中 >50 条；
 * 单查 `memory` 的 87 条命中**全部并列最高分**。也就是说 top-10 是"并列集合里的前 10 条"，
 * 不是"最相关的 10 条"。
 *
 * 这里换成三件事：
 *   1. 归一化词项：小写 + 去标点 + 中文取「双字 + 单字」，英文/数字整词；
 *   2. 字段权重：keywords ×3、summary ×2、content ×1；
 *   3. IDF 加权（在本次候选集内算），常见词权重天然变低。
 *
 * 排序固定为 score → confidence → updatedAt → id，保证同分时结果可复现。
 */

const CJK = /[\u4e00-\u9fff]/

/** 把一个查询串拆成归一化词项。中文双字为主，单字只在单字词里出现。 */
export function normalizeTerms(text) {
  const raw = String(text ?? '').toLowerCase()
  const tokens = raw.match(/[a-z0-9_]+|[\u4e00-\u9fff]+/g) || []
  const out = new Set()
  for (const tok of tokens) {
    if (CJK.test(tok)) {
      if (tok.length === 1) out.add(tok)
      for (let i = 0; i < tok.length - 1; i++) out.add(tok.slice(i, i + 2))
    } else if (tok.length >= 2) {
      out.add(tok)
    }
  }
  return [...out]
}

/** 某个词在文本里出现几次（不重叠）。 */
function countOccurrences(hay, term) {
  if (!hay || !term) return 0
  let n = 0
  let from = 0
  while (true) {
    const at = hay.indexOf(term, from)
    if (at < 0) return n
    n++
    from = at + term.length
  }
}

/** 字段权重：关键词是人工标注的检索入口，权重最高。 */
const FIELD_WEIGHT = { keywords: 3, summary: 2, content: 1 }

/**
 * 给候选记忆打分。
 * @param entries 可迭代的 [id, memory]
 * @param opts.query 查询串；opts.limit 之后由调用方截断
 * @returns {Array<{ id, memory, score, matched, snippet }>} 已按稳定顺序排好
 */
export function scoreMemories(entries, { query, contentMax = 400 } = {}) {
  const terms = normalizeTerms(query)
  if (terms.length === 0) return []

  const rows = []
  for (const [id, m] of entries) {
    const hay = {
      keywords: Array.isArray(m.keywords) ? m.keywords.join(' ').toLowerCase() : '',
      summary: String(m.summary || '').toLowerCase(),
      content: String(m.content || '').toLowerCase(),
    }
    rows.push({ id, m, hay })
  }
  if (rows.length === 0) return []

  // 候选集内的文档频率 → IDF。常见词（"记忆""会话"）权重自然被压低。
  const N = rows.length
  const idf = new Map()
  for (const t of terms) {
    let df = 0
    for (const r of rows) {
      if (r.hay.keywords.includes(t) || r.hay.summary.includes(t) || r.hay.content.includes(t)) df++
    }
    idf.set(t, Math.log(1 + (N + 1) / (df + 0.5)))
  }

  const scored = []
  for (const r of rows) {
    let score = 0
    let matched = 0
    for (const t of terms) {
      let termScore = 0
      for (const [field, weight] of Object.entries(FIELD_WEIGHT)) {
        const n = countOccurrences(r.hay[field], t)
        if (n > 0) termScore += idf.get(t) * weight * (1 + 0.5 * (n - 1))
      }
      if (termScore > 0) {
        matched++
        score += termScore
      }
    }
    if (score <= 0) continue
    const text = String(r.m.content || '')
    const snippet = text.length > contentMax ? text.slice(0, contentMax) + '…' : text
    scored.push({ id: r.id, memory: r.m, score: +score.toFixed(3), matched, snippet })
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (Number(b.memory.confidence) || 0) - (Number(a.memory.confidence) || 0) ||
      (Number(b.memory.updatedAt) || 0) - (Number(a.memory.updatedAt) || 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  return scored
}
