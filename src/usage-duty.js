/**
 * Token 用量的职责分桶（与记账、面板共用）。
 *
 * 记忆插件的调用源有两类：主对话轮次里的 S1 旁挂（候选检测/审计/核验），
 * 以及 S2 的三个整理角色。主对话自己的模型调用不经过本插件记账，因此 S1
 * 桶只代表"主对话旁挂"，不代表主对话的整体花费。旧账按 byRole/byKind
 * 惰性换算：旧版把 S1 记在 idle 名下，byKind 的 s1 前缀可以用来还原。
 */
export const USAGE_DUTIES = Object.freeze(['s1', 'idle', 'backlog', 'timer', 'other'])

const COUNTER_FIELDS = ['calls', 'tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function emptyCounter() {
  return { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function counterOf(v) {
  const c = emptyCounter()
  if (!v || typeof v !== 'object') return c
  for (const key of COUNTER_FIELDS) c[key] = num(v[key])
  return c
}

/** 所有职责的空桶；每次调用返回独立对象，调用方可以原地累加。 */
export function emptyDutyBuckets() {
  const out = {}
  for (const duty of USAGE_DUTIES) out[duty] = emptyCounter()
  return out
}

/**
 * 一次调用属于哪条职责线。role 是新记账的权威来源；kind 的 s1.* 前缀兼容
 * 旧调用以及尚未显式传 role 的旁挂路径。未知角色统一进 other，不冒充任一角色。
 */
export function usageDuty(role, kind) {
  const r = String(role ?? '').toLowerCase()
  const k = String(kind ?? '').toLowerCase()
  if (r === 's1' || r === 'main' || k === 's1' || k.startsWith('s1.')) return 's1'
  if (r === 'idle' || r === 'backlog' || r === 'timer') return r
  return 'other'
}

/** 清洗一份已经分好的职责桶；缺失的职责补零。 */
export function normalizeDutyBuckets(raw) {
  const out = emptyDutyBuckets()
  if (!raw || typeof raw !== 'object') return out
  for (const duty of USAGE_DUTIES) out[duty] = counterOf(raw[duty])
  return out
}

function addInto(target, source) {
  for (const field of COUNTER_FIELDS) target[field] += source[field]
}

/**
 * 读取（或换算）一份 usage 的职责桶。已有 byDuty 就直接用；旧账没有这个字段时，
 * 先把 byRole 映射到职责，再把旧 idle 中 byKind 的 s1.* 挪回 S1，并从 idle 扣掉
 * 同样的量（按字段取非负交集，损坏的账不会把某个桶减成负数）。
 */
export function dutyBucketsFor(usage) {
  // 读旧数据时 schema 会给 byDuty 补一个空对象 {}；空对象不等于已分好桶，
  // 仍要从旧 byRole/byKind 换算，否则升级当天的 S1 用量会显示为零。
  if (usage && usage.byDuty && typeof usage.byDuty === 'object' && Object.keys(usage.byDuty).length > 0) return normalizeDutyBuckets(usage.byDuty)
  const out = emptyDutyBuckets()
  const byRole = usage?.byRole && typeof usage.byRole === 'object' ? usage.byRole : {}
  for (const [role, raw] of Object.entries(byRole)) {
    const bucket = usageDuty(role, '')
    addInto(out[bucket], counterOf(raw))
  }
  const byKind = usage?.byKind && typeof usage.byKind === 'object' ? usage.byKind : {}
  const legacyS1 = emptyCounter()
  for (const [kind, raw] of Object.entries(byKind)) {
    if (kind === 's1' || kind.startsWith('s1.')) addInto(legacyS1, counterOf(raw))
  }
  for (const field of COUNTER_FIELDS) {
    const moved = Math.min(out.idle[field], legacyS1[field])
    out.idle[field] -= moved
    out.s1[field] += moved
  }
  return out
}
