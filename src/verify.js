/**
 * ① 上一轮原料的复核（每轮一次，在 agent/pre-step 的 step === 1）。见 ARCHITECTURE 3.0 与 8.2。
 * 输入优先 A：上一轮 ② 的候选料 + 本轮用户消息；A 为空则退 B：重读上一轮原文再判。
 * 产出：把候选升级（刚发生 → 好像正确）、举旗（被质疑），或补出新候选。
 *
 * 注意语义边界：这里的 stale / invalid 只表示"值得怀疑"，不是判死。
 * ① 无权处置记忆——它只能举旗，记忆仍 valid 仍被召回，只是带「被质疑」标记给模型看。
 */

export const VERIFY_SYSTEM = [
  '你在复核上一轮的候选记忆原料。现在用户给出了新的发言，请判断他是在回应/修正上一轮，还是直接换了话题。',
  '对每条上一轮的候选，给出裁决：',
  '  likely  —— 本轮用户确认、补充或沿用，可信度可升到「好像正确」；',
  '  stale   —— 本轮信息让人怀疑它已过时（只是标记存疑，不删不判死）；',
  '  invalid —— 本轮信息让人怀疑它当时就不对（只是标记存疑，不删不判死）；',
  '  keep    —— 没有新信息，维持原状。',
  '如果本轮用户又交代了新的、上一轮没覆盖的可复用信息，放进 newCandidates。',
  '只输出 JSON，不要解释，不要 markdown 围栏。',
].join('\n')

export function buildVerifyUserFromCandidates(candidates, userMessage) {
  const lines = candidates.map((c, i) => `${i}. topic=${c.topic} | summary=${c.summary}`)
  return [
    '【上一轮的候选】',
    lines.join('\n') || '（无）',
    '',
    '【本轮用户发言】',
    userMessage || '（空）',
    '',
    '按此 JSON 形状输出：',
    '{"upgrades":[{"index":0,"verdict":"likely|stale|invalid|keep","reason":"一句话"}],"newCandidates":[{"topic":"...","summary":"...","rationale":"..."}]}',
  ].join('\n')
}

export function buildVerifyUserFromMaterial(material, userMessage) {
  return [
    '【上一轮对话原文（摘录）】',
    material || '（无）',
    '',
    '【本轮用户发言】',
    userMessage || '（空）',
    '',
    '请从上一轮里找出值得记住的、可复用的信息；本轮用户若在回应或修正上一轮，据此裁决。',
    '按此 JSON 形状输出：',
    '{"upgrades":[],"newCandidates":[{"topic":"...","summary":"...","rationale":"..."}]}',
  ].join('\n')
}

const VERDICTS = new Set(['likely', 'stale', 'invalid', 'keep'])

export function normalizeVerify(obj, candidateCount) {
  const result = { verdicts: [], newCandidates: [] }
  if (!obj || typeof obj !== 'object') return result
  const ups = Array.isArray(obj.upgrades) ? obj.upgrades : []
  for (const u of ups) {
    if (!u || typeof u !== 'object') continue
    const i = Number(u.index)
    if (!Number.isInteger(i) || i < 0 || i >= candidateCount) continue
    const verdict = VERDICTS.has(u.verdict) ? u.verdict : 'keep'
    result.verdicts.push({ index: i, verdict, reason: typeof u.reason === 'string' ? u.reason.slice(0, 400) : '' })
  }
  const news = Array.isArray(obj.newCandidates) ? obj.newCandidates : []
  for (const c of news) {
    if (!c || typeof c !== 'object') continue
    const summary = typeof c.summary === 'string' ? c.summary.slice(0, 2000).trim() : ''
    if (!summary) continue
    result.newCandidates.push({
      topic: (typeof c.topic === 'string' ? c.topic.slice(0, 60).trim() : '') || '未命名话题',
      summary,
      rationale: typeof c.rationale === 'string' ? c.rationale.slice(0, 600).trim() : '',
    })
  }
  return result
}
