/**
 * ② 写入判定的初筛（每轮一次，产候选料）。见 ARCHITECTURE 8.3。
 * 只做"这一轮有没有将来可能被再次用到的信息"，按话题切段；不判置信度、不判领域、不判去重。
 */

export const DETECT_SYSTEM = [
  '你是记忆原料初筛器。给你一轮对话的摘录，判断这一轮里有没有将来可能被再次用到的信息。',
  '有就按话题切段，每段一条候选；没有就返回 skipReason。',
  '不要判断置信度，不要判断记忆领域，不要判断是否和已有记忆重复——这些不是你的职责。',
  'summary 写成一句能独立看懂的事实或决定，不要照抄原文，不要写"用户问/助手答"。',
  'topic 是 2-12 字的短标签。rationale 用一句话说明为什么值得记。',
  '只输出 JSON，不要解释，不要 markdown 围栏。',
].join('\n')

export function buildDetectUser(material) {
  return [
    '【这一轮的物料】',
    material,
    '',
    '按此 JSON 形状输出：',
    '{"candidates":[{"topic":"...","summary":"...","rationale":"...","signals":["..."]}],"skipReason":null}',
    '没有值得记的内容时：{"candidates":[],"skipReason":"一句话说明原因"}',
  ].join('\n')
}

function str(x, max) {
  return typeof x === 'string' ? x.slice(0, max) : ''
}

/** 校验并规整 ② 的返回，丢弃不合规的候选。 */
export function normalizeDetect(obj, block) {
  const out = { candidates: [], skipReason: null }
  if (!obj || typeof obj !== 'object') return out
  const list = Array.isArray(obj.candidates) ? obj.candidates : []
  for (const c of list) {
    if (!c || typeof c !== 'object') continue
    const summary = str(c.summary, 2000).trim()
    const topic = str(c.topic, 60).trim() || '未命名话题'
    if (!summary) continue
    const signals = Array.isArray(c.signals) ? c.signals.filter((s) => typeof s === 'string').slice(0, 8) : []
    out.candidates.push({
      topic,
      summary,
      rationale: str(c.rationale, 600).trim(),
      signals,
      seqStart: block.startSeq,
      seqEnd: block.endSeq,
    })
  }
  if (out.candidates.length === 0) {
    out.skipReason = str(obj.skipReason, 300).trim() || 'no-candidate'
  }
  return out
}
