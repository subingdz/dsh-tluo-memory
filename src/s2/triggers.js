/**
 * S2 的三个触发入口（用户 2026-12-07 定的优先序：idle > 积压 > 定时）。
 *
 *  1) `agent/status` 变 idle —— 某个会话刚安静。等一个缓冲期再跑，避免和 ①②
 *     抢同一轮（①② 在收轮时还在写）。
 *  2) 积压阈值 —— 某个工作区 pending 候选超阈值。由一个低频定时器轮询判断，
 *     因为它没有对应的事件。
 *  3) 定时全量 —— 默认一周一次，按游标续跑全工作区 / 全会话 / 全记忆库。
 *
 * 三条都只"提交"，永不阻塞钩子；失败只留痕。
 */
import { warn } from '../util/log.js'
import { isTaskSessionId } from './mid.js'

const TICK_MS = 5 * 60 * 1000

export function registerS2Triggers(ctx, { runner: scheduler, store, config }) {
  // 自动触发默认关闭（s2AutoTriggers 默认 false，见 config.js 说明）。
  // 插件被加载但未显式开启自动触发时，这里直接返回：不注册 idle/status 监听，
  // 也不注册积压/定时轮询，非测试期绝不自行跑整理。手动入口 memory_s2_run 不受影响。
  if (!config.s2Enabled || config.s2AutoTriggers !== true) return

  const pendingIdle = new Map()
  let ticker = null

  /** 会话安静后等 s2IdleDelayMs 再提交，期间又来活就取消。 */
  const scheduleIdle = (agent) => {
    const session = agent?.session
    if (!session?.id) return
    if (session.header?.origin === 'subagent') return
    if (typeof session.header?.delegationDepth === 'number' && session.header.delegationDepth > 0) return
    /**
     * **绝不能拿整理 agent 自己的任务会话当触发源。**
     *
     * 整理 agent 每跑一次就是一个新会话，它收尾时也会翻 idle，于是排下一次整理；
     * 下一次整理又建一个新任务会话……自我级联，永远停不下来（实测连续起了
     * `idle:tluo-memory-task-v1-...` 好几轮）。同理，跑整理这件事本身不该被
     * 自己产生的活动叫回来。
     */
    if (isTaskSessionId(session.id)) return
    const prev = pendingIdle.get(session.id)
    if (prev) clearTimeout(prev)
    const delay = Math.max(0, Number(config.s2IdleDelayMs) || 0)
    const timer = setTimeout(() => {
      pendingIdle.delete(session.id)
      scheduler.tickIdle(session.id, session.header?.cwd || '').catch((err) => warn(ctx, 'idle trigger', err))
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    pendingIdle.set(session.id, timer)
  }

  const onStatus = (payload) => {
    try {
      if (payload?.status !== 'idle') return
      scheduleIdle(payload.agent)
    } catch (err) {
      warn(ctx, 'status listener', err)
    }
  }

  const onTurnEnd = (payload) => {
    // 事件驱动的更早信号：一轮结束了，可以开始倒数。status 可能还没翻成 idle。
    try {
      scheduleIdle(payload?.agent)
    } catch (err) {
      warn(ctx, 'turn-end listener', err)
    }
  }

  ctx.on('agent/status', onStatus)
  ctx.on('agent/turn-stopping', onTurnEnd)

  ctx.effect(() => () => {
    for (const t of pendingIdle.values()) clearTimeout(t)
    pendingIdle.clear()
  })

  // 积压 + 定时：同一个低频轮询（5 分钟一次，几乎无成本）。
  ticker = setInterval(() => {
    scheduler.tickBacklog().catch((err) => warn(ctx, 'backlog tick', err))
    scheduler.tickTimer().catch((err) => warn(ctx, 'timer tick', err))
    // 自动续跑：只处理 origin=auto、interrupted、blockedBy=null 的运行；boot 不自动续。
    if (typeof scheduler.tickResume === 'function') {
      scheduler.tickResume().catch((err) => warn(ctx, 'resume tick', err))
    }
  }, TICK_MS)
  if (typeof ticker.unref === 'function') ticker.unref()

  ctx.effect(() => () => {
    if (ticker) clearInterval(ticker)
    ticker = null
  })

  // 启动时补一次：DSH 可能在插件装好之前已经跑过很多会话。
  const boot = setTimeout(() => {
    scheduler.tickBacklog().catch((err) => warn(ctx, 'boot backlog', err))
  }, 30 * 1000)
  if (typeof boot.unref === 'function') boot.unref()
  ctx.effect(() => () => clearTimeout(boot))

  void store
}
