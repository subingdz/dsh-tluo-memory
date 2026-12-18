/**
 * 串行队列：保证同一时刻只有一次主流程运行。
 *
 * 为什么必须串行：主流程是"读一批记忆 → 判断 → 改"，两个并发运行会
 * 各自读到同一批、各自给出相反的结论，最后互相覆盖。DSH 的
 * storageDomain 写入链只能保证单条记录不交错，保证不了"读-判-写"整段。
 *
 * 合并策略：同 key 的活已经在排队时不再重复入队（同一次 idle 触发十次只跑一次）。
 */
export function makeQueue() {
  const chains = new Map()
  const running = new Set()

  /**
   * @param key 去重键
   * @param job () => Promise<any>
   */
  function enqueue(key, job) {
    if (running.has(key)) return Promise.resolve({ status: 'skipped', detail: 'duplicate ' + key })
    running.add(key)
    const prev = chains.get(key) || Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        try {
          return await job()
        } finally {
          running.delete(key)
          if (chains.get(key) === next) chains.delete(key)
        }
      })
    chains.set(key, next)
    return next
  }

  return {
    enqueue,
    busy() {
      return chains.size > 0
    },
    /** 测试用：等所有队列排空。 */
    async drain() {
      while (chains.size > 0) {
        await Promise.allSettled([...chains.values()])
      }
    },
  }
}

/**
 * 全局单例锁（跨 key）：主流程本身只允许一个实例在跑，不管触发来源是什么。
 * 上面按 key 去重解决"同一件事不重复做"，这里解决"不同的事不要同时做"。
 *
 * 优先级（2026-12-14 用户裁定）：owner 显式下发的整理请求优先级最高——
 * 排到所有自动触发之前。**不抢占正在跑的那一轮**：主流程是"读一批 → 判 → 改"，
 * 中途打断会留下半完成的状态，而 storageDomain 只保证单条记录原子，保证不了整段。
 * 所以 owner 请求要么立即开始（队列空），要么等当前这轮收尾后第一个开始。
 */
export function makeSingleton() {
  const pending = []
  let running = false

  async function pump() {
    if (running) return
    running = true
    try {
      while (pending.length > 0) {
        // 稳定排序：同优先级保持入队顺序（ES2019 起 Array#sort 保证稳定）
        pending.sort((a, b) => b.priority - a.priority)
        const item = pending.shift()
        try {
          item.resolve(await item.job())
        } catch (err) {
          item.reject(err)
        }
      }
    } finally {
      running = false
    }
  }

  return {
    /** 排队中 + 正在跑的轮数（0 = 完全空闲）。 */
    get depth() {
      return pending.length + (running ? 1 : 0)
    },
    /**
     * @param job 要做的一次运行。
     * @param priority 数字越大越先跑；`'owner'` 触发用 1，自动触发用 0。
     */
    run(job, { priority = 0 } = {}) {
      return new Promise((resolve, reject) => {
        pending.push({ job, priority: Number(priority) || 0, resolve, reject })
        pump().catch((err) => {
          /* pump 自己不会抛；这里只防未处理拒绝 */
          void err
        })
      })
    },
  }
}
