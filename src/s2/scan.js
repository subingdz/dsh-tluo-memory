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
import { completeJson, describeFailure, resolveAuxRoute, resolveLowestEffort } from '../llm.js'
import { recordModelUsage } from './budget.js'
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
 * 跑一次审查。返回入库后的 finding 记录（数组），并在数组上挂两个**不可枚举**属性
 * `nextCursor` / `done` 供增量调度使用（不可枚举是为了保持既有 `deepEqual(result, [])` 契约）。
 *
 * 增量规则：
 *  - 活记忆按 `id` 稳定排序；`cursor` 是上一轮最后一个**已尝试完**批次的最后一条 id；
 *    本轮只审 `id > cursor` 的条目，最多 maxBatches 批（`s2ScanBatchSize` 条/批）。
 *  - `nextCursor`：未扫完时给下一轮接着审的位置；扫到库尾时 `done=true`、`nextCursor=null`
 *    由调度方清空游标，下一轮从头开始（新一圈）。
 *  - 某批调用失败（含拆半后仍失败）也算"已尝试"，可以越过它（`diag.failed` 留痕）；
 *    但中止/超时（`signal`）发生时**绝不越过**当前批：nextCursor 仍停在上一个完成批次。
 *  - 游标在库里找不到（记忆被删/改）时按 id 顺序找到第一条大于游标的；若游标已越过
 *    全部当前条目则回绕到开头，避免死等。
 *
 * @param deps { ctx, store, config, runId, memories, signal, stats, cursor }
 */
export async function runScan({ ctx, store, config, runId, memories, signal, stats, cursor, meter = null }) {
  // 诊断计数。审查是"跑完了但一条没报"最容易骗人的环节：没有这组数字，
  // 就无法区分「查了、没毛病」「路由没解析出来」「每批都调用失败」。
  const diag = stats || {}
  diag.scanned = 0
  diag.batches = 0
  diag.failed = 0
  diag.error = null
  const collected = []
  const incoming = typeof cursor === 'string' && cursor ? cursor : null
  const finish = (nextCursor, done) => {
    Object.defineProperty(collected, 'nextCursor', { value: nextCursor, enumerable: false, configurable: true })
    Object.defineProperty(collected, 'done', { value: done, enumerable: false, configurable: true })
    return collected
  }

  // 只审"活着的"知识。已经判失效/过时、已并入别处、或已存档（归属工作区关闭）的条目
  // 不再是知识库的一部分；拿它们去比重复，只会产出"和一条 invalid 条目重复"这种
  // 既不该执行、也无法执行的结论——2026-12-10 第 5 次真机，7 条 open 结论里有 6 条正是这种。
  const live = (memories || []).filter(
    (m) => m && !m.mergedInto && !m.archivedAt && m.validity !== 'invalid' && m.validity !== 'stale',
  )
  if (live.length === 0) {
    diag.error = memories && memories.length ? 'no-live-memories' : 'empty-library'
    return finish(null, true)
  }
  const route = resolveAuxRoute(ctx, config, 's2.scan')
  if (!route) {
    diag.error = 'no-route'
    // 没真正发起审查：游标原地不动，不能因为"这轮没路由"就把没审的部分跳过去。
    return finish(incoming, false)
  }
  diag.route = route.provider + '/' + route.model

  // 稳定键排序（id 的码点序）：增删/更新其他条目不会让未审条目越过游标。
  const keyOf = (m) => String(m?.id ?? '')
  live.sort((a, b) => {
    const ka = keyOf(a)
    const kb = keyOf(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
  let start = 0
  if (incoming) {
    start = live.findIndex((m) => keyOf(m) > incoming)
    // 游标不在库里（库已变化/被删）：大于游标的都不存在时回绕到开头重新一圈。
    if (start < 0) start = 0
  }

  let effort
  if (config.preferLowestReasoning !== false) {
    effort = await resolveLowestEffort(ctx, route.provider, route.model, signal)
  }
  const batch = Math.max(3, Number(config.s2ScanBatchSize) || 12)
  // 8.4.7 的"整次体检有 token 上限"：审查是低频批量任务，读不完留到下次。
  const maxBatches = Math.max(1, Number(config.s2ScanMaxBatches) || 5)
  const maxTokens = Math.max(2000, Number(config.s2ScanMaxTokens) || 8000)

  /** 真正发一次调用。计数放在这里，拆半重试时才数得准。 */
  const callSlice = async (slice) => {
    diag.batches++
    return completeJson({
      ctx,
      provider: route.provider,
      model: route.model,
      system: loadScan(),
      user: buildScanUser(slice, { backlogDays: config.s2BacklogDays }),
      sessionId: 'tluo-memory-scan-' + (runId || 'run'),
      maxTokens,
      timeoutMs: Number(config.auditTimeoutMs) || 60000,
      reasoningEffort: effort,
      signal,
      budgetMeter: meter || null,
      budgetRole: meter?.role || 'timer',
      budgetKind: 'scan',
      onUsage: (usage) => meter
        ? recordModelUsage(ctx, meter, { role: meter.role || 'timer', kind: 'scan', usage })
        : recordModelUsage(ctx, null, { role: 'timer', kind: 'scan', usage }),
    })
  }

  /**
   * 审一小批，失败就拆半再试一次。
   *
   * 拆半而不是原样重试：这一层最常见的失败是输出被 maxTokens 截断（JSON 不完整），
   * 原样重试会得到同样的截断；把批拆小，产出才收得住。只拆一层——再拆下去单批太小，
   * 跨条目的 conflict / redundant 反而看不出来。
   */
  const scanSlice = async (slice, depth = 0) => {
    if (signal?.aborted) return
    let obj
    try {
      obj = await callSlice(slice)
    } catch (err) {
      // 中止/超时不是模型失败：不拆半、不重试、不计成功，也不写任何 finding。
      if (signal?.aborted || err?.code === 'TLUO_ABORTED' || err?.name === 'AbortError') {
        if (!diag.error) diag.error = 'aborted'
        return
      }
      if (depth < 1 && slice.length > 4) {
        const mid = Math.ceil(slice.length / 2)
        diag.splits = (Number(diag.splits) || 0) + 1
        ctx?.logger?.info?.(`[tluo-memory] s2 scan split ${slice.length} -> ${mid}+${slice.length - mid}`)
        await scanSlice(slice.slice(0, mid), depth + 1)
        if (signal?.aborted) return
        await scanSlice(slice.slice(mid), depth + 1)
        return
      }
      // 一批失败不影响其他批（审查是增量诊断，丢一批只丢那批的发现）。
      const reason = describeFailure(err)
      diag.failed++
      // 只留第一条失败原因：同一轮里通常全是同一个原因，全部拼起来反而看不动。
      if (!diag.error) diag.error = reason
      ctx?.logger?.warn?.(`[tluo-memory] s2 scan batch failed: ${reason}`)
      return
    }
    // 调用返回后、落库前再确认一次：中止后绝不把结果当成功或写 finding。
    if (signal?.aborted) return
    diag.scanned += slice.length
    for (const f of normalizeFindings(obj, slice.map((m) => m.id))) {
      // 同一件问题已经有 open 的结论就不再报一遍。审查是周期性的，
      // 没有这道闸，同一个冲突每周都会以新 id 重新入库一次。
      if (store.findEquivalentOpenFinding(f.type, f.memoryIds)) continue
      if (signal?.aborted) return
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

  // lastGone = 最后一个「已尝试完成」批次的末条 id；初始为传入游标，
  // 这样第一批就被中止时游标原地不动，不会跳过去。
  let lastGone = incoming
  let idx = start
  let taken = 0
  let aborted = false
  while (idx < live.length && taken < maxBatches) {
    if (signal?.aborted) {
      aborted = true
      if (!diag.error) diag.error = 'aborted'
      break
    }
    const slice = live.slice(idx, idx + batch)
    await scanSlice(slice)
    if (signal?.aborted) {
      aborted = true
      if (!diag.error) diag.error = 'aborted'
      break
    }
    // 批次被尝试完了（成功或失败均记入 diag）：游标可越过这一批。
    lastGone = keyOf(slice[slice.length - 1])
    idx += batch
    taken++
  }
  const reachedEnd = !aborted && idx >= live.length
  return finish(reachedEnd ? null : lastGone, reachedEnd)
}

/**
 * 审查用的路由。保留这个导出是为了兼容既有测试与调用方，
 * 实现统一走 `resolveAuxRoute`（三层回退，见 llm.js 里的说明）。
 */
export function resolveScanRoute(ctx, config) {
  return resolveAuxRoute(ctx, config, 's2.scan')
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
    // 退场的条目（已归档 / 已失效 / 已过时）不再可处理，不能生成「待复核」积压；
    // 否则它们会永远挂在 open findings 里，成为只增不减的脏数据。
    if (m.archivedAt || m.validity === 'invalid' || m.validity === 'stale') continue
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
    if (store.findEquivalentOpenFinding(h.type, h.memoryIds)) continue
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
