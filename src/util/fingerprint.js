import { createHash } from 'node:crypto'

/**
 * 归一化分词：拉丁/数字按词切，CJK 按单字切，标点空白全部丢弃。
 * 不做二元组——二元组编码了相邻顺序，"用户偏好"与"偏好用户"会得到不同集合；
 * 我们要的是与语序无关的键，所以只用单字词袋。
 */
export function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const out = new Set()
  const re = /[a-z0-9]+|[\u4e00-\u9fff]/gu
  let m
  while ((m = re.exec(s)) !== null) out.add(m[0])
  return [...out]
}

/** 归一化指纹：不分先后、去重、排序、sha1。同指纹 = 疑似同一条记忆（见 ARCHITECTURE 4.1）。 */
export function fingerprintOf(text) {
  const tokens = tokenize(text).sort()
  return createHash('sha1').update(tokens.join('\u0001')).digest('hex')
}

/** 稳定 id：前缀 + 短哈希。 */
export function shortId(prefix, seed) {
  const h = createHash('sha1').update(String(seed) + ':' + Math.random()).digest('hex').slice(0, 12)
  return prefix + '-' + h
}
