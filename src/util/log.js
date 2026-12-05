/**
 * 统一的日志出口。钩子、定时器、后台任务都可能在没有 logger 的环境下跑，
 * 所以每一次写日志都要包一层 try——日志炸掉绝不能把业务带下水。
 */
export function warn(ctx, tag, err) {
  try {
    const msg = err && err.stack ? err.stack : String(err)
    ctx?.logger?.warn?.(`[tluo-memory] ${tag}: ${msg}`)
  } catch {
    /* never throw from logging */
  }
}

export function info(ctx, msg) {
  try {
    ctx?.logger?.info?.(`[tluo-memory] ${msg}`)
  } catch {
    /* never throw from logging */
  }
}
