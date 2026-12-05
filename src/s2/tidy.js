/**
 * S2 元数据整理：刷新摘要、关键词、关联。
 *
 * 为什么这一步单独存在：记忆的正文一旦写对，剩下的毛病都在元数据上——
 * 摘要太长/太泛、关键词缺失、相似的两条没建立关联。这些一次调用就能改完，
 * 不需要 agent 多步决策，所以走"单次调用 + 程序核对"的形态。
 *
 * 注意 `recall` 档位（active/passive/unlisted）**未实现**：它对应 ⑤ 召回机制，
 * 而那部分还没定（用户裁定暂时跳过）。这里只保留不涉及召回的三个操作。
 */
import { completeJson, describeFailure, resolveLowestEffort } from '../llm.js'
import { loadTidy } from './prompts.js'
import { resolveTidyRoute } from './merge.js'

const TIDY_OPS = ['refresh', 'keywords', 'relate']

/**
 * 核对模型给的整理方案。
 * 返回可执行动作列表；`recall` 一律拒绝——机制没定，落了也存不住。
 */
export function checkTidyPlan(obj, byId) {
  const ops = Array.isArray(obj?.ops) ? obj.ops : []
  const out = []
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue
    const kind = String(op.op || '')
    if (kind === 'recall') continue
    if (!TIDY_OPS.includes(kind)) continue
    const m = byId.get(String(op.id || ''))
    if (!m) continue
    if (kind === 'refresh') {
      const summary = String(op.summary || '').trim()
      if (!summary || summary.length > 80) continue
      out.push({ op: 'refresh', id: m.id, summary })
    } else if (kind === 'keywords') {
      const kws = (Array.isArray(op.keywords) ? op.keywords : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 12)
      if (kws.length === 0) continue
      out.push({ op: 'keywords', id: m.id, keywords: kws })
    } else if (kind === 'relate') {
      const other = byId.get(String(op.relatedId || ''))
      if (!other || other.id === m.id) continue
      out.push({ op: 'relate', id: m.id, relatedId: other.id })
    }
  }
  return out
}

/**
 * 跑一次整理。目前只落 `refresh`（摘要）——`keywords`/`relate` 需要
 * memories 表新增字段，等 ⑤ 一起加，这里先只收不落，避免写入 schema 不含的键。
 */
export async function runTidy({ ctx, store, config, memories, signal }) {
  if (!memories || memories.length === 0) return { applied: 0, skipped: 'empty' }
  const route = resolveTidyRoute(ctx, config)
  if (!route) return { applied: 0, skipped: 'no-route' }
  let effort
  if (config.preferLowestReasoning !== false) effort = await resolveLowestEffort(ctx, route.provider, route.model, signal)

  const batchSize = Math.max(5, Number(config.s2ScanBatchSize) || 40)
  let applied = 0
  for (let i = 0; i < memories.length; i += batchSize) {
    if (signal?.aborted) break
    const slice = memories.slice(i, i + batchSize)
    const byId = new Map(slice.map((m) => [m.id, m]))
    let obj
    try {
      obj = await completeJson({
        ctx,
        provider: route.provider,
        model: route.model,
        system: loadTidy(),
        user: buildTidyUser(slice),
        sessionId: 'tluo-memory-tidy-' + (slice[0]?.id || 'x'),
        maxTokens: Math.max(1500, Number(config.s2AuditMaxTokens) || 3000),
        timeoutMs: Number(config.auditTimeoutMs) || 60000,
        reasoningEffort: effort,
      })
    } catch (err) {
      ctx?.logger?.warn?.(`[tluo-memory] s2 tidy failed: ${describeFailure(err)}`)
      continue
    }
    for (const op of checkTidyPlan(obj, byId)) {
      if (op.op === 'refresh') {
        await store.patchMemory(op.id, { summary: op.summary })
        applied++
      }
      // keywords / relate 的写入字段还没进 schema，暂不落库（见文件头注释）。
    }
  }
  return { applied }
}

export function buildTidyUser(memories) {
  const rows = memories.map((m) => ({
    id: m.id,
    domain: m.domain,
    domainKey: m.domainKey,
    content: String(m.content || '').slice(0, 400),
    summary: m.summary,
  }))
  return [
    '这一批记忆的元数据需要整理。只做 refresh（重写摘要）这一类，其他操作暂不支持。',
    '',
    JSON.stringify(rows, null, 2),
    '',
    '输出 {"ops":[{"op":"refresh","id":"...","summary":"..."}]}，没有要改的就输出空数组。',
  ].join('\n')
}
