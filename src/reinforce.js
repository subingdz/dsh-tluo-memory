/**
 * ⑦ 加强（强化闭环）——纯程序规则，不调 LLM、不新增触发入口。
 *
 * 输入：⑥ 的使用反馈（judged 且 score 非空）。每轮 S2 run 收尾时对全库跑一次：
 *   1) salience 双向折算：
 *        score ≥ 0.5 → +0.05 × score（正向积分）
 *        score < 0.5 → −0.05 × (1 − score)（负向扣分）
 *      clamp 到 [0.05, 0.95]；不动 confidence / validity / 正文。
 *   2) 自动举旗（只挂 questioned，不判死）：
 *        出现 score = 0（反作用），或
 *        累计负向判定 ≥ 2 次且负向平均分 ≤ 0.3。
 *      已经举旗的条目跳过正向加分、跳过自动晋升；负向扣分照常。
 *   3) 自动晋升：只做 unlisted → passive；条件：
 *        正向判定 ≥ 2 次、使用量 U = read + 2×picked ≥ 3、salience ≥ 0.55、
 *        validity=valid、未被举旗。
 *      passive → active、降档（passive → unlisted）由 timer / backlog 复核决定。
 *
 * 幂等：`reinforce` 台账记已折算的 positiveApplied / negativeApplied；
 * 每轮只折算“终身累计（feedbackstats + 活跃 judged）− 已应用”的差额。
 * 被举旗期间的负向扣分照常消耗；正向积分先挂起（台账不推进），摘旗后再补。
 */

import { withKey } from './util/cas.js'

/**
 * 反馈账本锁：foldFeedback 与 runReinforce 共用，保证「读终身累计 → 改 salience → 记账」
 * 与「统计落 feedbackstats → 删除旧事件行」不会交错。曝光记账也在这把锁内改行，
 * 否则折叠按旧快照删行时会吞掉并发新增的次数。
 */
export const FEEDBACK_LOCK_KEY = 'feedback:fold'

export const REINFORCE_RULES = Object.freeze({
  step: 0.05,
  positiveMin: 0.5,
  salienceMin: 0.05,
  salienceMax: 0.95,
  promotePositiveCount: 2,
  promoteUsage: 3,
  promoteSalience: 0.55,
  flagNegativeCount: 2,
  flagNegativeAvg: 0.3,
})

export function round4(n) {
  return Math.round((Number(n) + Number.EPSILON) * 1e4) / 1e4
}

/** 正向积分（score ≥ 0.5）：+0.05 × score；其余返回 0。 */
export function creditOfScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0
  if (score < REINFORCE_RULES.positiveMin) return 0
  return round4(REINFORCE_RULES.step * score)
}

/** 负向扣分（score < 0.5）：0.05 × (1 − score)；其余返回 0。 */
export function penaltyOfScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0
  if (score >= REINFORCE_RULES.positiveMin) return 0
  return round4(REINFORCE_RULES.step * (1 - score))
}

/** 使用量定义：read + 2×picked（曝光只做参考，不直接算 U）。 */
export function usageOf(stats) {
  return round4((Number(stats?.readCount ?? stats?.read) || 0) + 2 * (Number(stats?.pickedCount ?? stats?.picked) || 0))
}

function emptyAgg(memoryId) {
  return {
    memoryId,
    exposed: 0,
    read: 0,
    picked: 0,
    judged: 0,
    unknown: 0,
    usefulnessSum: 0,
    usefulnessCount: 0,
    positiveCount: 0,
    positiveCredit: 0,
    negativeCount: 0,
    negativeScoreSum: 0,
    negativePenalty: 0,
    zeroCount: 0,
    minScore: null,
  }
}

function addUsableScore(agg, score, n = 1) {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    agg.unknown += n
    return
  }
  agg.usefulnessSum += score * n
  agg.usefulnessCount += n
  agg.minScore = agg.minScore === null ? score : Math.min(agg.minScore, score)
  if (score >= REINFORCE_RULES.positiveMin) {
    agg.positiveCount += n
    agg.positiveCredit += creditOfScore(score) * n
  } else {
    agg.negativeCount += n
    agg.negativeScoreSum += score * n
    agg.negativePenalty += penaltyOfScore(score) * n
    if (score === 0) agg.zeroCount += n
  }
}

/**
 * 汇总每条记忆的终身证据：feedbackstats（已折叠）+ 活跃 feedback 行（judged）。
 * 返回 Map<memoryId, stats>；memoryId 涵盖所有有使用/反馈记录的条目。
 */
export function aggregateFeedbackStats(store) {
  const map = new Map()
  const ensure = (id) => {
    let a = map.get(id)
    if (!a) {
      a = emptyAgg(id)
      map.set(id, a)
    }
    return a
  }
  const statsRows = typeof store?.feedbackstats?.entries === 'function' ? store.feedbackstats.entries() : []
  for (const [key, s] of statsRows) {
    if (!s) continue
    const id = s.memoryId || key
    const a = ensure(id)
    a.exposed += Number(s.exposedCount) || 0
    a.read += Number(s.readCount) || 0
    a.picked += Number(s.pickedCount) || 0
    a.judged += Number(s.judgedCount) || 0
    a.unknown += Number(s.unknownCount) || 0
    a.usefulnessSum += Number(s.usefulnessSum) || 0
    a.usefulnessCount += Number(s.usefulnessCount) || 0
    a.positiveCount += Number(s.positiveCount) || 0
    a.positiveCredit += Number(s.positiveCredit) || 0
    a.negativeCount += Number(s.negativeCount) || 0
    a.negativeScoreSum += Number(s.negativeScoreSum) || 0
    a.negativePenalty += Number(s.negativePenalty) || 0
    a.zeroCount += Number(s.zeroCount) || 0
    if (typeof s.minScore === 'number' && Number.isFinite(s.minScore)) {
      a.minScore = a.minScore === null ? s.minScore : Math.min(a.minScore, s.minScore)
    }
  }
  const feedbackRows = typeof store?.feedback?.entries === 'function' ? store.feedback.entries() : []
  for (const [, row] of feedbackRows) {
    if (!row || !row.memoryId) continue
    // A1：owner 面板的「有用 / 没用」只记录给 owner 看，不能成为 ⑦ 自动强化、自动举旗
    // 或自动晋升的证据。这里整行排除（不计入 map，也不产生空的聚合项）；idle/program 行照旧。
    // 所有聚合调用者（runReinforce、s2/material.js 的复核材料）因此都看不到 owner 反馈。
    if (row.source === 'owner') continue
    const a = ensure(row.memoryId)
    const n = Number(row.count) > 0 ? Number(row.count) : 1
    if (row.kind === 'exposed') a.exposed += n
    else if (row.kind === 'read') a.read += n
    else if (row.kind === 'picked') a.picked += n
    else if (row.kind === 'judged') {
      a.judged += n
      addUsableScore(a, row.score, n)
    }
  }
  for (const a of map.values()) {
    for (const k of [
      'usefulnessSum',
      'positiveCredit',
      'negativeScoreSum',
      'negativePenalty',
    ]) {
      a[k] = round4(a[k])
    }
    a.positiveCount = Math.round(a.positiveCount)
    a.negativeCount = Math.round(a.negativeCount)
    a.judged = Math.round(a.judged)
    a.zeroCount = Math.round(a.zeroCount)
    a.unknown = Math.round(a.unknown)
  }
  return map
}

function isAlive(m) {
  return Boolean(
    m &&
      !m.mergedInto &&
      !m.archivedAt &&
      m.validity !== 'invalid' &&
      m.validity !== 'stale',
  )
}

/**
 * 收尾强化：幂等折算 salience + 自动举旗 + unlisted→passive 自动晋升。
 * 调用方（scheduler 收尾）在每次 run 完成后调用，失败只记日志不影响 run。
 */
export async function runReinforce({ store, config = {}, now = Date.now() } = {}) {
  const result = {
    total: 0,
    applied: 0,
    changed: 0,
    flagged: 0,
    promoted: 0,
    skipped: 0,
    promotedIds: [],
    flaggedIds: [],
    changedIds: [],
  }
  void config
  if (!store || !store.memories || !store.feedback || !store.feedbackstats || !store.reinforce) return result
  await withKey(FEEDBACK_LOCK_KEY, async () => {
  const map = aggregateFeedbackStats(store)
  result.total = map.size
  for (const stats of map.values()) {
    const id = stats.memoryId
    let cur = typeof store.getMemory === 'function' ? store.getMemory(id) : store.memories.get(id)
    if (!cur || !isAlive(cur)) {
      result.skipped++
      continue
    }
    // 1) 自动举旗放前面：本轮新举旗的条目本轮就跳过正向加分（仍可扣负向）。
    try {
      if (typeof store.applyAutoFlag === 'function') {
        const fr = await store.applyAutoFlag(id, {
          negativeCount: stats.negativeCount,
          zeroCount: stats.zeroCount,
          negativeScoreSum: stats.negativeScoreSum,
          minScore: stats.minScore,
          now,
        })
        if (fr?.flagged) {
          result.flagged++
          result.flaggedIds.push(id)
        }
      }
    } catch {
      /* 单条失败不拖累整轮 */
    }
    // 2) salience 双向折算（正负各自幂等记账）。
    try {
      if (typeof store.reinforceMemory === 'function') {
        const rr = await store.reinforceMemory(id, {
          positiveTarget: stats.positiveCredit,
          negativeTarget: stats.negativePenalty,
          now,
        })
        if (rr?.applied) result.applied++
        if (rr?.changed) {
          result.changed++
          result.changedIds.push(id)
        }
      }
    } catch {
      /* 同上 */
    }
    // 3) 自动晋升：只做 unlisted（或未写档位）→ passive；被举旗 / 非 valid 的跳过。
    try {
      cur = typeof store.getMemory === 'function' ? store.getMemory(id) : store.memories.get(id)
      const usage = usageOf(stats)
      const recall = cur?.recall || 'unlisted'
      const ok =
        isAlive(cur) &&
        cur.validity === 'valid' &&
        !cur.questioned &&
        ['owner', 'project', 'task'].includes(cur.domain) &&
        recall === 'unlisted' &&
        stats.positiveCount >= REINFORCE_RULES.promotePositiveCount &&
        usage >= REINFORCE_RULES.promoteUsage &&
        (Number(cur.salience) || 0) >= REINFORCE_RULES.promoteSalience
      if (ok && typeof store.applyMemoryPatch === 'function') {
        const pr = await store.applyMemoryPatch(
          id,
          { recall: 'passive' },
          {
            expectVersion: cur.version,
            by: 'reinforce',
            note: '强化自动晋升时发现本条被另一条流程改过，保留后写入的内容并标为被质疑',
          },
        )
        if (pr?.status === 'updated') {
          result.promoted++
          result.promotedIds.push(id)
        }
      }
    } catch {
      /* 单条失败不拖累整轮 */
    }
  }
  })
  return result
}

/** 给状态/日志的一行摘要。 */
export function reinforceSummaryLine(r) {
  if (!r) return ''
  const parts = []
  if (r.changed) parts.push(`salience 调整 ${r.changed} 条`)
  if (r.flagged) parts.push(`自动举旗 ${r.flagged} 条`)
  if (r.promoted) parts.push(`自动升 passive ${r.promoted} 条`)
  return parts.length ? '⑦ 强化：' + parts.join('，') : ''
}
