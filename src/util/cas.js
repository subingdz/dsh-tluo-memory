/**
 * 进程内按 key 串行（一条 Promise 链）。DSH 没有全局互斥原语，storage domain 只保证
 * "同一 domain 一条写入链"；本模块补上"同一会话 / 同一条记忆"这一层的显式串行，
 * 让 get→判→put/update 之间没有窗口（见 ARCHITECTURE 第 5 节）。
 */
const chains = new Map()

export function withKey(key, fn) {
  const prev = chains.get(key) || Promise.resolve()
  const run = prev.then(() => fn(), () => fn())
  const tail = run.then(() => {}, () => {})
  chains.set(key, tail)
  // 链走完后，若自己仍是最新一条，清掉条目（避免 Map 随会话数无限增长）
  tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key)
  })
  return run
}

/** 在 withKey 内部使用的 upsert：不存在则 put，存在则 update（传纯变换）。 */
export async function upsert(table, key, make, transform) {
  const current = table.get(key)
  if (current === undefined) {
    const next = make()
    await table.put(key, next)
    return next
  }
  const next = transform(current)
  await table.update(key, () => next)
  return next
}
