/**
 * S2 元数据整理：刷新摘要、补关键词。
 *
 * 为什么这一步单独存在：记忆的正文一旦写对，剩下的毛病都在元数据上——
 * 摘要太长/太泛、关键词缺失。这些一次调用就能改完，不需要 agent 多步决策，
 * 所以走"单次调用 + 程序核对"的形态。
 *
 * 2026-12-12 起 `relate`（关联）**已删除**：它需要 `related` 字段把关系指向另一条记忆，
 * 而召回阶段裁决为"不做关系层"（ARCHITECTURE 8.1.1 第 4 条），字段不加、操作不留。
 * `recall` 档位由 ⑤ 召回机制负责；tidy 只补摘要和关键词，不碰档位、不碰原文。
 */
import { completeJson, describeFailure, resolveLowestEffort } from '../llm.js'
import { loadTidy } from './prompts.js'
import { resolveTidyRoute } from './merge.js'
import { LIMITS } from '../schema.js'

const TIDY_OPS = ['refresh', 'keywords']

/**
 * 是否适合交给 tidy 自动整理元数据。
 * 只处理仍有效的派生记忆；owner 手写原文、已归档和已退场的记录都不自动改写。
 * 当前只挑缺关键词的记录，避免定时任务每轮都给全库重写摘要。
 */
export function needsTidy(m) {
  if (!m || m.mergedInto || m.archivedAt) return false
  if (m.origin === 'owner') return false
  if (m.validity === 'invalid' || m.validity === 'stale') return false
  return !Array.isArray(m.keywords) || m.keywords.length === 0
}

/** 单个关键词最长多少字符，超过就丢（正常关键词是 2-8 个字）。 */
const MAX_KEYWORD_CHARS = 24

/**
 * 核对模型给的整理方案。
 * 返回可执行动作列表；`recall`/`relate` 一律拒绝——前者机制没定，后者字段已删。
 */
export function checkTidyPlan(obj, byId) {
  const ops = Array.isArray(obj?.ops) ? obj.ops : []
  const out = []
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue
    const kind = String(op.op || '')
    if (!TIDY_OPS.includes(kind)) continue
    const m = byId.get(String(op.id || ''))
    if (!m) continue
    if (kind === 'refresh') {
      const summary = String(op.summary || '').trim()
      if (!summary || summary.length > LIMITS.summaryChars) continue
      out.push({ op: 'refresh', id: m.id, summary })
    } else if (kind === 'keywords') {
      const kws = [...new Set(
        (Array.isArray(op.keywords) ? op.keywords : [])
          .map((x) => String(x).trim())
          .filter((x) => x && x.length <= MAX_KEYWORD_CHARS),
      )].slice(0, LIMITS.keywords)
      if (kws.length === 0) continue
      out.push({ op: 'keywords', id: m.id, keywords: kws })
    }
  }
  return out
}

/**
 * 跑一次整理。落 `refresh`（摘要）与 `keywords`（关键词）。
 * 两者都是就地改已有记忆，只动元数据，不动正文、不动置信度。
 */
export async function runTidy({ ctx, store, config, memories, signal }) {
  // 调用方可能直接传全库快照；在落笔前再筛一次，保证任何入口都不会整理已退场或 owner 人工记忆。
  const work = (Array.isArray(memories) ? memories : []).filter(needsTidy)
  if (work.length === 0) return { applied: 0, skipped: 'empty' }
  const route = resolveTidyRoute(ctx, config)
  if (!route) return { applied: 0, skipped: 'no-route' }
  let effort
  if (config.preferLowestReasoning !== false) effort = await resolveLowestEffort(ctx, route.provider, route.model, signal)

  const batchSize = Math.max(5, Number(config.s2ScanBatchSize) || 40)
  let applied = 0
  for (let i = 0; i < work.length; i += batchSize) {
    if (signal?.aborted) break
    const slice = work.slice(i, i + batchSize)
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
      } else if (op.op === 'keywords') {
        await store.patchMemory(op.id, { keywords: op.keywords })
        applied++
      }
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
    keywords: m.keywords || [],
  }))
  return [
    '这一批记忆的元数据需要整理。可以做两类：refresh（重写摘要，不超过 200 字符）、keywords（补/改关键词，最多 10 个，每个不超过 24 个字符）。',
    '**不要**输出 relate / relatedId：关联字段已删除，不会落库。',
    '',
    JSON.stringify(rows, null, 2),
    '',
    '输出 {"ops":[{"op":"refresh","id":"...","summary":"..."},{"op":"keywords","id":"...","keywords":["..."]}]}，没有要改的就输出空数组。',
  ].join('\n')
}
