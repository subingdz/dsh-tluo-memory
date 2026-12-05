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
 */
export function makeSingleton() {
  let tail = Promise.resolve()
  let depth = 0
  return {
    get depth() {
      return depth
    },
    async run(job) {
      depth++
      const prev = tail
      let release
      tail = new Promise((r) => (release = r))
      try {
        await prev.catch(() => undefined)
        return await job()
      } finally {
        depth--
        release()
      }
    },
  }
}
