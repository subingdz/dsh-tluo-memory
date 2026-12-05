/**
 * S2 存量审查：一次 `ctx.llm.stream()`，把一批记忆交给审查员，拿回 findings。
 *
 * 与 ③（候选审核）的分工：③ 只看得到一批候选、判"能不能成为记忆"；
 * 这里看的是**已经在库里的记忆**，判"这条记忆本身有没有毛病"。
 * 两趟分开跑（用户 m02600 裁定）：这批是低频、批量的。
 *
 * 为什么用裸 LLM 而不是 agent：审查是只读诊断，不需要工具决策，
 * 出诊断之后由主流程 agent 拿工具去改（见 s2-scan.md 的"只出诊断不改"）。
 */
import { completeJson, describeFailure, resolveLowestEffort } from '../llm.js'
import { FINDING_TYPES } from '../schema.js'
import { loadScan } from './prompts.js'
import { digest } from './tools.js'
import { shortId } from '../util/fingerprint.js'

const DAY = 24 * 3600 * 1000

/** 把一批记忆压成审查输入。正文截断到 600 字，避免单条吃满预算。 */
export function buildScanUser(memories, { backlogDays }) {
  const rows = memories.map((m) => {
    const d = digest(m)
    return {
      ...d,
      content: String(d.content || '').slice(0, 600),
      ageDays: Number.isFinite(m.updatedAt) ? Math.floor((Date.now() - m.updatedAt) / DAY) : null,
    }
  })
  const head = [
    '这是一批供审查的记忆。逐组检查有没有问题，只报有把握的。',
    '',
    `review-backlog 的天数阈值：${backlogDays} 天。`,
    '',
    '记忆列表（JSON）：',
    JSON.stringify(rows, null, 2),
  ]
  return head.join('\n')
}

/** 校验并规整审查输出。非法条目丢弃（宁少勿错）。 */
export function normalizeFindings(obj, allowedIds) {
  const raw = Array.isArray(obj?.findings) ? obj.findings : []
  const ok = new Set(allowedIds)
  const out = []
  for (const f of raw) {
    if (!f || typeof f !== 'object') continue
    const type = String(f.type || '')
    if (!FINDING_TYPES.includes(type)) continue
    // review-backlog 由程序算（纯日期算术，模型算不准），这里丢弃模型报的，
    // 避免同一件事被记两遍。
    if (type === 'review-backlog') continue
    const ids = (Array.isArray(f.memoryIds) ? f.memoryIds : [])
      .map((x) => String(x))
      .filter((x) => ok.has(x))
    if (ids.length === 0) continue
    if (type !== 'review-backlog' && ids.length < 2 && (type === 'conflict' || type === 'stale-fact' || type === 'redundant')) {
      // 这三类必须涉及两条，一条的丢弃。
      continue
    }
    const confidence = String(f.confidence || 'medium')
    if (confidence === 'low') continue
    out.push({
      type,
      memoryIds: ids,
      summary: String(f.summary || '').trim().slice(0, 300),
      suggestedAction: String(f.suggestedAction || '').trim().slice(0, 200),
      confidence,
    })
  }
  return out
}

/**
 * 跑一次审查。返回入库后的 finding 记录。
 * @param deps { ctx, store, config, runId, memories, signal }
 */
export async function runScan({ ctx, store, config, runId, memories, signal }) {
  if (!memories || memories.length === 0) return []
  const route = resolveScanRoute(ctx, config)
  if (!route) return []

  let effort
  if (config.preferLowestReasoning !== false) {
    effort = await resolveLowestEffort(ctx, route.provider, route.model, signal)
  }
  const batch = Math.max(5, Number(config.s2ScanBatchSize) || 40)
  const collected = []
  for (let i = 0; i < memories.length; i += batch) {
    if (signal?.aborted) break
    const slice = memories.slice(i, i + batch)
    let obj
    try {
      obj = await completeJson({
        ctx,
        provider: route.provider,
        model: route.model,
        system: loadScan(),
        user: buildScanUser(slice, { backlogDays: config.s2BacklogDays }),
        sessionId: 'tluo-memory-scan-' + (runId || 'run'),
        maxTokens: Math.max(2000, Number(config.s2AuditMaxTokens) || 3000),
        timeoutMs: Number(config.auditTimeoutMs) || 60000,
        reasoningEffort: effort,
      })
    } catch (err) {
      // 一批失败不影响其他批（审查是增量诊断，丢一批只丢那批的发现）。
      ctx?.logger?.warn?.(`[tluo-memory] s2 scan batch failed: ${describeFailure(err)}`)
      continue
    }
    for (const f of normalizeFindings(obj, slice.map((m) => m.id))) {
      const rec = {
        id: shortId('fnd', (runId || '') + ':' + f.type + ':' + f.memoryIds.join(',') + ':' + Date.now()),
        runId: runId || '',
        type: f.type,
        memoryIds: f.memoryIds,
        summary: f.summary,
        suggestedAction: f.suggestedAction,
        confidence: f.confidence,
        status: 'open',
        createdAt: Date.now(),
      }
      await store.addFinding(rec)
      collected.push(rec)
    }
  }
  return collected
}

/** 审查用的路由：优先 agentDefaultModel，其次配置覆写。审查不绑定任何会话。 */
export function resolveScanRoute(ctx, config) {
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

/**
 * review-backlog 由程序算，不交给模型。
 * 理由：这是纯日期算术，模型算不准，也没有判断空间——挂了多久就是多久。
 * 用户 m04784 裁定阈值 7 天（先跑一段看实际挂旗频率再调）。
 */
export function detectBacklog(memories, { backlogDays, now = Date.now() }) {
  const limit = Math.max(1, Number(backlogDays) || 7) * DAY
  const out = []
  for (const m of memories) {
    if (m.mergedInto) continue
    if (!m.needsReview && !m.questioned) continue
    const since = typeof m.questionedAt === 'number' ? m.questionedAt : m.updatedAt
    if (!Number.isFinite(since)) continue
    const age = now - since
    if (age < limit) continue
    const days = Math.floor(age / DAY)
    const what = m.needsReview && m.questioned ? '待复核且被举旗' : m.needsReview ? '待复核' : '被举旗'
    out.push({
      type: 'review-backlog',
      memoryIds: [m.id],
      summary: `「${m.summary || m.content.slice(0, 30)}」${what}已 ${days} 天未处理`,
      suggestedAction: 'memory_confirm',
      confidence: 'high',
      ageDays: days,
    })
  }
  return out
}

/** 把程序算出的 backlog 条目入库（与模型报的 findings 同一张表）。 */
export async function saveBacklogFindings({ store, runId, memories, backlogDays }) {
  const hits = detectBacklog(memories, { backlogDays })
  const saved = []
  for (const h of hits) {
    // 同一条记忆同一类问题只留一条 open，避免每次运行都堆一条。
    const dup = store.openFindings().find((f) => f.type === 'review-backlog' && f.memoryIds[0] === h.memoryIds[0])
    if (dup) continue
    const rec = {
      id: shortId('fnd', 'backlog:' + h.memoryIds[0] + ':' + Date.now()),
      runId: runId || '',
      type: 'review-backlog',
      memoryIds: h.memoryIds,
      summary: h.summary,
      suggestedAction: h.suggestedAction,
      confidence: h.confidence,
      status: 'open',
      createdAt: Date.now(),
    }
    await store.addFinding(rec)
    saved.push(rec)
  }
  return saved
}

