import { info, warn } from './util/log.js'
import { runAutoForget, forgetSummaryLine } from './forget.js'

/**
 * ⑧ 轻量自动遗忘定时器（2026-12-18 用户批准）。
 *
 * 只做纯程序的一次 sweep：不创建 agent、不调 LLM、不看 S2 人工触发。
 * 与 S2 收尾的 runAutoForget 共用同一份策略和 Store 锁，因此即使重叠执行，
 * 每条退场记忆也只删一次（forgetMemories 在锁内重读并复核 guard）。
 *
 * 不直接依赖真实 setTimeout：由工厂参数注入，便于单测验证调度与清理。
 */
export const FORGET_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000
/** 启动后先等一小会儿再补扫一次，避开插件加载尖峰；之后每 intervalMs 一次。 */
export const FORGET_SWEEP_INITIAL_DELAY_MS = 15 * 1000

/** 间隔必须 ≥ 1 秒；非法值回退到一天。0 不是“停用”，停用用 s2ForgetSweepEnabled=false。 */
export function forgetSweepInterval(config = {}) {
  const n = Number(config?.s2ForgetSweepIntervalMs)
  return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : FORGET_SWEEP_INTERVAL_MS
}

export function createForgetSweeper({
  store,
  config = {},
  ctx = null,
  now = Date.now,
  run = runAutoForget,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  initialDelayMs,
} = {}) {
  const intervalMs = forgetSweepInterval(config)
  const firstDelay = Number.isFinite(Number(initialDelayMs))
    ? Math.max(0, Number(initialDelayMs))
    : Math.min(intervalMs, FORGET_SWEEP_INITIAL_DELAY_MS)

  let timer = null
  let stopped = false
  let inFlight = null
  let lastSweepAt = 0
  let lastAttemptAt = 0
  let lastResult = null
  let lastError = null
  let sweeps = 0

  function arm(delay) {
    if (stopped) return
    if (timer != null) {
      clearTimeoutFn(timer)
      timer = null
    }
    timer = setTimeoutFn(() => {
      timer = null
      tick()
    }, Math.max(0, delay))
    // 定时器不应单独拖住宿主进程退出；真正干活的 Promise 仍由 tick 自己持有。
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  /** 立即扫一次；并发调用共用同一个 Promise，不会叠出第二轮删除。 */
  function tick() {
    if (stopped) return Promise.resolve(null)
    if (inFlight) return inFlight
    const p = (async () => {
      // 先让出一次微任务，保证 inFlight 在 finally 之前已经指向本次 Promise。
      await Promise.resolve()
      lastAttemptAt = now()
      try {
        const result = await run({ store, config, now: now() })
        lastResult = result
        lastSweepAt = now()
        lastError = null
        sweeps += 1
        const line = forgetSummaryLine(result)
        if (line) info(ctx, line)
        return result
      } catch (err) {
        lastError = err && err.message ? err.message : String(err)
        warn(ctx, 'auto forget sweep failed', err)
        return null
      } finally {
        inFlight = null
        if (!stopped) arm(intervalMs)
      }
    })()
    inFlight = p
    return p
  }

  /** 排定首次补扫；重复 start 不会重复排程。 */
  function start() {
    if (stopped || timer != null || inFlight) return
    arm(firstDelay)
  }

  /** 停用：清掉待触发的定时器；正在跑的一轮允许自然结束，结束后不再排下一轮。 */
  function stop() {
    stopped = true
    if (timer != null) {
      clearTimeoutFn(timer)
      timer = null
    }
  }

  function status() {
    return {
      enabled: config?.s2ForgetSweepEnabled !== false,
      intervalMs,
      initialDelayMs: firstDelay,
      scheduled: timer != null,
      running: inFlight != null,
      sweeps,
      lastAttemptAt,
      lastSweepAt,
      lastError,
      lastForgotten: lastResult?.forgotten ?? null,
      lastEligible: lastResult?.eligible ?? null,
    }
  }

  return { start, stop, tick, status }
}
