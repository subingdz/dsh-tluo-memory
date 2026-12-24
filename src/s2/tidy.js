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
import { completeJson, describeFailure, resolveAuxRoute, resolveLowestEffort } from '../llm.js'
import { loadTidy } from './prompts.js'
import { LIMITS } from '../schema.js'
import { recordModelUsage } from './budget.js'

const TIDY_OPS = ['refresh', 'keywords']

/** 单次 tidy 模型调用的安全批大小：固定 12，与存量审查的 s2ScanBatchSize 解耦。 */
export const TIDY_CALL_BATCH = 12
/** 每轮 tidy 的默认总条目上限（s2TidyBatchSize）。 */
export const TIDY_DEFAULT_TOTAL = 40

/**
 * 解析每轮 tidy 总上限。nullish 感知：显式 0 表示关闭/不整理（不是回退默认 40）。
 */
export function tidyLimit(config) {
  const raw = config?.s2TidyBatchSize
  if (raw === undefined || raw === null || raw === '') return TIDY_DEFAULT_TOTAL
  const n = Number(raw)
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : TIDY_DEFAULT_TOTAL
}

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
export async function runTidy({ ctx, store, config, memories, signal, meter = null }) {
  // 调用方可能直接传全库快照；在落笔前再筛一次，保证任何入口都不会整理已退场或 owner 人工记忆。
  const eligible = (Array.isArray(memories) ? memories : []).filter(needsTidy)
  if (eligible.length === 0) return { applied: 0, skipped: 'empty' }
  // s2TidyBatchSize 是**每轮总量**上限（默认 40）；单次调用固定最多 12 条，
  // 所以默认 40 条会分成 12+12+12+4 四次调用，而不是被 s2ScanBatchSize 牵着走。
  const totalCap = tidyLimit(config)
  if (totalCap <= 0) return { applied: 0, skipped: 'disabled' }
  const work = eligible.slice(0, totalCap)
  const route = resolveAuxRoute(ctx, config, 's2.tidy')
  if (!route) return { applied: 0, skipped: 'no-route' }
  let effort
  if (config.preferLowestReasoning !== false) effort = await resolveLowestEffort(ctx, route.provider, route.model, signal)

  let applied = 0
  let conflicts = 0
  let aborted = false
  let failedBatches = 0
  let firstError = ''
  // 落笔用乐观锁：每条记忆记下本轮读到的版本；同一条先 refresh 再 keywords 时
  // 用上一笔写回的新版本继续，别人插队则跳过这笔陈旧 patch，绝不覆盖更新的内容。
  const versions = new Map(work.map((m) => [m.id, m.version]))
  for (let i = 0; i < work.length; i += TIDY_CALL_BATCH) {
    if (signal?.aborted) {
      aborted = true
      break
    }
    const slice = work.slice(i, i + TIDY_CALL_BATCH)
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
        signal,
        budgetMeter: meter || null,
        budgetRole: meter?.role || 'timer',
        budgetKind: 'tidy',
        onUsage: (usage) => meter
          ? recordModelUsage(ctx, meter, { role: meter.role || 'timer', kind: 'tidy', usage })
          : recordModelUsage(ctx, null, { role: 'timer', kind: 'tidy', usage }),
      })
    } catch (err) {
      if (signal?.aborted || err?.code === 'TLUO_ABORTED' || err?.name === 'AbortError') {
        aborted = true
        break
      }
      failedBatches++
      if (!firstError) firstError = describeFailure(err)
      ctx?.logger?.warn?.(`[tluo-memory] s2 tidy failed: ${firstError}`)
      continue
    }
    // 模型调用返回后、落库前再确认中止：中止后绝不写任何 patch。
    if (signal?.aborted) {
      aborted = true
      break
    }
    for (const op of checkTidyPlan(obj, byId)) {
      if (signal?.aborted) {
        aborted = true
        break
      }
      const expected = versions.get(op.id)
      if (expected === undefined) continue
      const patch = op.op === 'refresh' ? { summary: op.summary } : { keywords: op.keywords }
      let updated
      try {
        updated = await store.patchMemory(op.id, patch, { expectVersion: expected })
      } catch (err) {
        if (err?.code === 'MEMORY_VERSION_CONFLICT') {
          conflicts++
          continue
        }
        throw err
      }
      if (updated === null) continue
      versions.set(op.id, typeof updated?.version === 'number' ? updated.version : expected + 1)
      applied++
    }
    if (aborted) break
  }
  const result = aborted ? { applied, skipped: 'aborted' } : { applied }
  if (failedBatches > 0) {
    result.failedBatches = failedBatches
    result.error = firstError
  }
  if (conflicts > 0) result.conflicts = conflicts
  return result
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
