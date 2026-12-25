/**
 * 用量护栏的折算口径。
 *
 * 账本仍保存上游报告的原始 tokens（含输入、输出、缓存读、缓存写）；护栏只把
 * 这些字段按同一组权重折算成“等效输入 token”再与事前预期比较，避免多轮任务
 * 因为反复命中的缓存前缀而被按未缓存原价误判。权重是保守的通用估计，不是
 * 任何 provider 的报价；没有拆分字段时不能擅自给折扣，按未缓存输入计。
 */
export const GUARD_WEIGHTS = Object.freeze({
  uncachedInput: 1,
  cacheRead: 0.25,
  cacheWrite: 1.25,
  output: 5,
})

function positiveInt(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * 把一条实际用量或累计计数器折算成等效输入 token。
 * - 已拆分的 input/output/cacheRead/cacheWrite 分别加权；
 * - 上游 totalTokens 大于拆分项之和时，无法归类的余量按未缓存输入计；
 * - 完全没有拆分、只有 totalTokens 时，整笔按未缓存输入计（不假设有缓存优惠）。
 */
export function equivalentTokens(v) {
  const input = positiveInt(v?.inputTokens)
  const output = positiveInt(v?.outputTokens)
  const cacheRead = positiveInt(v?.cacheReadTokens)
  const cacheWrite = positiveInt(v?.cacheWriteTokens)
  const explicit = positiveInt(v?.tokens ?? v?.totalTokens)
  const parts = input + output + cacheRead + cacheWrite
  if (parts === 0) return explicit
  const residual = Math.max(0, explicit - parts)
  const weighted =
    input * GUARD_WEIGHTS.uncachedInput +
    output * GUARD_WEIGHTS.output +
    cacheRead * GUARD_WEIGHTS.cacheRead +
    cacheWrite * GUARD_WEIGHTS.cacheWrite +
    residual * GUARD_WEIGHTS.uncachedInput
  return Math.ceil(weighted)
}

/** 新账本存 forecast.{day,month}.units；旧账没有 units 时沿用当时的 tokens 预期。 */
export function plannedEquivalent(plan) {
  const tokens = positiveInt(plan?.tokens)
  const units = Number(plan?.units)
  return Number.isFinite(units) && units > 0 ? Math.ceil(units) : tokens
}
