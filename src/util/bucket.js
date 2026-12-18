import { withKey } from './cas.js'

/**
 * 多条记忆的"桶锁"。
 *
 * 用途：合并 / 拆分 / 一次改多条时，要把涉及的所有记忆一起锁住，
 * 否则两条流程各持一半、各改一半，最后合出来的正文互相覆盖。
 *
 * 两个要点：
 * 1. 键排序后再依次持有。所有流程都按同一顺序加锁，就不会出现 A 等 B、
 *    B 等 A 的环。
 * 2. 键前缀用 `bkt:`，和 store 内部的 `mem:` 分开。store 的写方法自己会
 *    再拿 `mem:<id>`，嵌套在 `bkt:<id>` 里面不会自我等待。
 */
export function withBuckets(ids, fn) {
  const keys = [...new Set((ids || []).filter((x) => typeof x === 'string' && x))].sort()
  const step = (i) => (i >= keys.length ? fn() : withKey('bkt:' + keys[i], () => step(i + 1)))
  return Promise.resolve().then(() => step(0))
}
