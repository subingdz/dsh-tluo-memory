/**
 * ③ 审核的最小实现（S1：只做「通过 / 拒绝」）。见 ARCHITECTURE 8.4。
 * 输入只喂候选料本身（topic + summary + rationale + signals），不召回库里旧记忆；
 * 一批候选合并成一次调用，省 token（设计上等价于逐条审"只喂候选本身"）。
 */

export const AUDIT_SYSTEM = [
  '你是记忆审核员。给你若干条候选记忆原料，逐条判断它是否值得成为一条长期记忆。',
  '通过的判据：将来换到一个新会话里，这条信息仍可能被用到（决定、契约、任务状态、稳定的项目事实、踩过的坑）。',
  '拒绝的判据：一次性的过程叙述、寒暄、可从代码或文件随时读到的内容、含糊到无法独立成立的内容。',
  '另外两条判据：',
  '- 一条候选里塞了多件互不相关的事 → 拒绝，理由写"需要拆成多条"。一条记忆只讲一件事。',
  '- 候选正文超过 4,000 字符 → 拒绝，理由写"太长，需要拆分"。程序侧也会拦。',
  '只输出 JSON，不要解释，不要 markdown 围栏。',
].join('\n')

export function buildAuditUser(candidates) {
  const lines = candidates.map((c, i) => `${i}. topic=${c.topic} | summary=${c.summary} | rationale=${c.rationale || ''}`)
  return [
    '【候选列表】',
    lines.join('\n'),
    '',
    '按此 JSON 形状输出（index 与上面编号一致，每条都要给结论）：',
    '{"decisions":[{"index":0,"action":"pass","reason":"一句话"},{"index":1,"action":"reject","reason":"一句话"}]}',
  ].join('\n')
}

/** 把审核返回映射成与 candidates 等长的决定数组。缺项按拒绝处理。 */
export function normalizeAudit(obj, count) {
  const decisions = new Array(count).fill(null).map(() => ({ action: 'reject', reason: 'no-decision' }))
  if (!obj || typeof obj !== 'object') return decisions
  const list = Array.isArray(obj.decisions) ? obj.decisions : []
  const seen = new Set()
  for (const d of list) {
    if (!d || typeof d !== 'object') continue
    const i = Number(d.index)
    if (!Number.isInteger(i) || i < 0 || i >= count || seen.has(i)) continue
    const action = d.action === 'pass' ? 'pass' : 'reject'
    decisions[i] = { action, reason: typeof d.reason === 'string' ? d.reason.slice(0, 400) : '' }
    seen.add(i)
  }
  return decisions
}
