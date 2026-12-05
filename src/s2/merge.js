/**
 * S2 合并与元数据整理：把 s2-merge.md / s2-tidy.md 变成可执行的动作。
 *
 * 这两个是"单次调用 + 程序核对后执行"的形态（区别于主流程 agent 的多步工具决策）：
 * 合并/拆分的输出是结构化 JSON，程序逐条核对约束后再落库。
 * 约束核对必须在程序里做——模型说"可以合并"不算数，跨域、变长、降低置信度都要拦。
 */
import { completeJson, describeFailure, resolveLowestEffort } from '../llm.js'
import { loadMerge } from './prompts.js'
import { digest } from './tools.js'

/** 合并候选：同一 domain + domainKey 内，摘要或指纹近似的分组。 */
export function mergeCandidates(memories) {
  const groups = new Map()
  for (const m of memories) {
    if (m.mergedInto) continue
    const key = m.domain + '\u0000' + (m.domainKey || '')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(m)
  }
  const out = []
  for (const [, list] of groups) {
    if (list.length < 2) continue
    out.push(list)
  }
  return out
}

/**
 * 程序侧核对：模型给的合并方案是否合法。
 * 返回 null 表示拒绝（附原因），否则返回可执行参数。
 */
export function checkMergePlan(plan, byId) {
  if (!plan || typeof plan !== 'object') return { ok: false, reason: 'not an object' }
  const keep = byId.get(String(plan.keep || ''))
  if (!keep) return { ok: false, reason: 'keep id not found' }
  const mergeIds = (Array.isArray(plan.merge) ? plan.merge : []).map(String)
  if (mergeIds.length === 0) return { ok: false, reason: 'nothing to merge' }
  const victims = []
  let totalLen = keep.content.length
  let floor = keep.confidence
  for (const id of mergeIds) {
    const v = byId.get(id)
    if (!v) return { ok: false, reason: 'merge id not found: ' + id }
    if (v.domain !== keep.domain || v.domainKey !== keep.domainKey) {
      return { ok: false, reason: 'cross-domain merge refused' }
    }
    victims.push(v)
    totalLen += v.content.length
    floor = Math.min(floor, v.confidence)
  }
  const content = String(plan.content || '').trim()
  if (!content) return { ok: false, reason: 'empty content' }
  // 合并后不能明显变长：否则说明本来就该分开（s2-merge.md 铁律 4）。
  // 留一点余量——把两条拼起来必然要加连接词与标点，那不算"变长"。
  const budget = Math.ceil(totalLen * 1.15) + 16
  if (content.length > budget) return { ok: false, reason: 'merged content longer than the sum of parts' }
  if (typeof plan.confidence === 'number' && plan.confidence > floor) {
    return { ok: false, reason: 'merge cannot raise confidence' }
  }
  return {
    ok: true,
    keepId: keep.id,
    mergeIds: victims.map((v) => v.id),
    content,
    summary: String(plan.summary || '').trim() || keep.summary,
    confidenceFloor: floor,
  }
}

/** 程序侧核对拆分。 */
export function checkSplitPlan(plan, byId) {
  if (!plan || typeof plan !== 'object') return { ok: false, reason: 'not an object' }
  // 提示词里写的是 `split`，但模型常写成 `id` / `memoryId`；三种都认，省得整条被丢。
  const src = byId.get(String(plan.split || plan.id || plan.memoryId || ''))
  if (!src) return { ok: false, reason: 'split id not found' }
  const parts = Array.isArray(plan.parts) ? plan.parts : []
  if (parts.length < 2) return { ok: false, reason: 'split needs at least two parts' }
  const clean = []
  for (const p of parts) {
    const content = String(p?.content || '').trim()
    if (!content) return { ok: false, reason: 'a part has empty content' }
    const confidence = typeof p?.confidence === 'number' ? Math.min(p.confidence, src.confidence) : src.confidence
    clean.push({
      content,
      summary: String(p?.summary || '').trim() || content.slice(0, 40),
      confidence,
      domain: src.domain,
      domainKey: src.domainKey,
    })
  }
  return { ok: true, sourceId: src.id, parts: clean }
}

/**
 * 跑一次合并。返回 { applied, rejected }。
 * 只改记忆库，不碰候选——候选是证据，一直留着。
 */
export async function runMerge({ ctx, store, config, memories, signal }) {
  const groups = mergeCandidates(memories)
  if (groups.length === 0) return { applied: 0, rejected: 0 }

  const route = resolveTidyRoute(ctx, config)
  if (!route) return { applied: 0, rejected: 0, skipped: 'no-route' }
  let effort
  if (config.preferLowestReasoning !== false) effort = await resolveLowestEffort(ctx, route.provider, route.model, signal)

  let applied = 0
  let rejected = 0
  // 每组一次调用：组内才有可比性（跨组必然跨域，合并环节不管）。
  for (const group of groups) {
    if (signal?.aborted) break
    if (group.length < 2) continue
    const byId = new Map(group.map((m) => [m.id, m]))
    let obj
    try {
      obj = await completeJson({
        ctx,
        provider: route.provider,
        model: route.model,
        system: loadMerge(),
        user: buildMergeUser(group),
        sessionId: 'tluo-memory-merge-' + (group[0]?.id || 'x'),
        maxTokens: Math.max(2000, Number(config.s2AuditMaxTokens) || 3000),
        timeoutMs: Number(config.auditTimeoutMs) || 60000,
        reasoningEffort: effort,
      })
    } catch (err) {
      ctx?.logger?.warn?.(`[tluo-memory] s2 merge failed: ${describeFailure(err)}`)
      continue
    }
    for (const plan of Array.isArray(obj?.merges) ? obj.merges : []) {
      const checked = checkMergePlan(plan, byId)
      if (!checked.ok) {
        rejected++
        ctx?.logger?.debug?.(`[tluo-memory] s2 merge rejected: ${checked.reason}`)
        continue
      }
      await store.mergeMemories({
        keepId: checked.keepId,
        mergeIds: checked.mergeIds,
        content: checked.content,
        summary: checked.summary,
        confidenceFloor: checked.confidenceFloor,
      })
      applied++
    }
    for (const plan of Array.isArray(obj?.splits) ? obj.splits : []) {
      const checked = checkSplitPlan(plan, byId)
      if (!checked.ok) {
        rejected++
        continue
      }
      await store.splitMemory({
        sourceId: checked.sourceId,
        parts: checked.parts,
        sessionId: 's2-merge',
      })
      applied++
    }
  }
  return { applied, rejected }
}

export function buildMergeUser(group) {
  const rows = group.map((m) => {
    const d = digest(m)
    return { ...d, content: String(d.content || '') }
  })
  return [
    '这一批的记忆（同 domain + domainKey）：',
    JSON.stringify(rows, null, 2),
    '',
    '判断哪些该合并、哪些该拆分。没有就返回空数组。',
  ].join('\n')
}

/** 合并/整理用的路由（与审查同一套解析）。 */
export function resolveTidyRoute(ctx, config) {
  if (config.llmProvider && config.llmModel) return { provider: config.llmProvider, model: config.llmModel }
  try {
    const el = ctx.get?.('agentDefaultModel')
    if (el && typeof el.currentSelection === 'function') {
      const sel = el.currentSelection()
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model }
    }
  } catch {
    /* fall through */
  }
  return null
}
