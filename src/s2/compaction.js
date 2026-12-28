/**
 * S2 任务的上下文压缩入口。
 *
 * 真正的摘要、按路由窗口计算阈值、保留近期消息和上下文替换全部由 DSH 内置
 * `compaction` 服务完成（`@deepseek-ai/dsh-compaction-basic`）；本插件只做两件事：
 *  1) 只在 S2 自建的一次性任务会话上触发，不接管主对话或用户的其它 agent；
 *  2) 每个步骤前调用内置 `compactIfNeeded`，由内置引擎按本次路由的
 *     `contextWindow` 与 token 水位决定是否压缩；请求输出预留不移动压力阈值。
 *
 * 根压缩后端的 `auto` 必须关闭，避免它又给其它会话装一份自动监听；S2 也不依赖
 * 第三方的 `dsh-auto-compact` 触发器。服务不存在时 fail-open：不压缩、不拦主流程。
 */
import { warn } from '../util/log.js'
import { isTaskSessionId } from './mid.js'

/**
 * 写入 bundle patch 的 DSH 内置压缩策略。所有模型共用同一份窗口比例策略；
 * 不写死模型名或具体窗口。绝对 headroom 始终为 0，避免默认 32768 的 headroom
 * 在一个更小的窗口上把压力预算吃完；压力阈值始终为
 * `floor(min(W × thresholdRatio, W − headroomTokens))`，与输出预留无关。
 * `retainTail: true` 是 DSH 0.4 保留最近原文的必要开关（默认点仅把近期对话摘成
 * 文本引用）；原始近期消息预算为 `floor((W − O) × retainRatio)`，其中 O 是本次
 * 路由请求的输出预留。摘要输出上限与原文尾预算都是跨窗口的安全上限。该组数值
 * 覆盖 32K 及以上的模型窗口；摘要请求本身也要容纳当前上下文和输出上限，更小窗口
 * 需要另行评估。
 */
export const S2_COMPACTION_POLICY = Object.freeze({
  auto: false,
  thresholdRatio: 0.75,
  headroomTokens: 0,
  maxTokens: 4096,
  retainTail: true,
  retainRatio: 0.16,
})

/**
 * 生成 `agent/pre-step` waterfall 监听器。只有成功的压缩或普通放行；任何压缩
 * 异常都只记录一次，并必须调用 `next()`，不能因维护性压缩中断整理。
 *
 * @param {{ compaction?: { compactIfNeeded?: Function }, onError?: (err: unknown, agent?: object) => void }} options
 */
export function createS2CompactionHook({ compaction, onError } = {}) {
  const warned = new WeakSet()
  const terminal = new WeakSet()
  return async function s2CompactionPreStep(payload, next) {
    const signal = payload?.signal
    const agent = payload?.agent
    if (
      signal &&
      typeof signal.aborted === 'boolean' &&
      !signal.aborted &&
      isTaskSessionId(agent?.session?.id) &&
      !terminal.has(agent) &&
      typeof compaction?.compactIfNeeded === 'function'
    ) {
      try {
        await compaction.compactIfNeeded(agent, 'pressure', signal)
      } catch (err) {
        // bili owns compression on its lanes and rejects DSH-native compaction
        // unconditionally (`bili_final`). Retrying can never succeed and only
        // adds noise; stop invoking compaction for this task agent.
        if (isTerminalCompactionRefusal(err)) terminal.add(agent)
        if (!signal.aborted && agent && !warned.has(agent)) {
          warned.add(agent)
          try {
            onError?.(err, agent)
          } catch {
            /* logging must never break the step */
          }
        }
      }
    }
    return next()
  }
}

/** Whether a compaction failure proves native compaction is closed on this lane. */
export function isTerminalCompactionRefusal(err) {
  const message = String(err?.message || err || '')
  return /dsh_compaction_refused|bili_final|bili owns compression(?: on this lane)?/i.test(message)
}

/**
 * 在宿主提供内置 `compaction` 服务时注册 S2 压缩检查。没有该服务或当前 DSH
 * 不暴露可选注入时直接跳过，保持记忆整理可运行。
 *
 * @param {object} ctx Cordis 插件上下文
 * @returns {boolean} 是否向宿主安排了可选注入
 */
export function registerS2Compaction(ctx) {
  if (typeof ctx?.inject !== 'function') return false
  ctx.inject(['compaction'], (sctx) => {
    const compaction = (typeof sctx?.get === 'function' ? sctx.get('compaction') : undefined) ?? sctx?.compaction
    if (!compaction || typeof compaction.compactIfNeeded !== 'function') return
    const target = typeof sctx?.on === 'function' ? sctx : ctx
    if (typeof target?.on !== 'function') return
    target.on(
      'agent/pre-step',
      createS2CompactionHook({
        compaction,
        onError: (err) => warn(ctx, 's2 adaptive compaction failed', err),
      }),
    )
  })
  return true
}
