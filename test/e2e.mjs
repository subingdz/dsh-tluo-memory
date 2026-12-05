/**
 * S1 端到端冒烟：用真实会话日志（离线重放）+ 假的 llm/storage 服务，
 * 跑通 ② 产料 → ③ 审核 → ① 复核 的完整链路。不连网、不调模型。
 * 运行：node test/e2e.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { processTurnEnd, verifyPreviousTurn } from '../src/hooks.js'
import { Store } from '../src/store.js'

function inflate(p) {
  const b = fs.readFileSync(p)
  const out = []
  let i = 0
  while (i < b.length) {
    if (!(b[i] === 0x28 && b[i + 1] === 0xb5 && b[i + 2] === 0x2f && b[i + 3] === 0xfd)) { i++; continue }
    let j = i + 4
    while (j + 3 < b.length) {
      if (b[j] === 0x28 && b[j + 1] === 0xb5 && b[j + 2] === 0x2f && b[j + 3] === 0xfd) break
      j++
    }
    try { out.push(zlib.zstdDecompressSync(b.subarray(i, j))) } catch { /* skip bad frame */ }
    i = j
  }
  return Buffer.concat(out).toString('utf8')
}

const root = 'C:\\Users\\sby54\\.dsh\\sessions'
const files = []
;(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name === 'session.v4.jsonl.zstd') files.push(p)
  }
})(root)

// 选一个既有完整轮、又不太大的会话
let picked = null
for (const f of files) {
  const text = inflate(f)
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* skip */ }
  }
  const turns = events.filter((e) => e.type === 'turn/start').length
  if (turns >= 3) { picked = { f, events }; break }
}
assert.ok(picked, 'no suitable session found')

class FakeTable {
  constructor() { this.m = new Map() }
  get(k) { return this.m.get(k) }
  put(k, v) { this.m.set(k, v); return Promise.resolve() }
  async update(k, fn) { if (!this.m.has(k)) throw new Error('missing-key'); const n = fn(this.m.get(k)); this.m.set(k, n); return n }
  *entries() { yield* this.m.entries() }
  get size() { return this.m.size }
}

// 假 llm：按 prompt 里出现的关键词返回固定 JSON
let detectCalls = 0, auditCalls = 0, verifyCalls = 0
const fakeLlm = {
  async *stream(req) {
    const user = req.messages?.[0]?.content?.[0]?.text || ''
    if (user.includes('【这一轮的物料】')) {
      detectCalls++
      yield { type: 'text-delta', text: '{"candidates":[{"topic":"冒烟","summary":"这是一条冒烟候选","rationale":"测试","signals":["explicit-remember"]}],"skipReason":null}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (user.includes('【候选列表】')) {
      auditCalls++
      yield { type: 'text-delta', text: '{"decisions":[{"index":0,"action":"pass","reason":"可复用"}]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (user.includes('【本轮用户发言】') || user.includes('【上一轮的候选】')) {
      verifyCalls++
      yield { type: 'text-delta', text: '{"upgrades":[{"index":0,"verdict":"invalid","reason":"用户说这条记错了"}],"newCandidates":[{"topic":"补充约定","summary":"仓库默认分支是 dev","rationale":"用户交代"}]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'text-delta', text: '{}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const ctx = {
  llm: fakeLlm,
  logger: { warn: (m) => console.error('WARN ' + m), info: (m) => console.log('INFO ' + m) },
}
const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
const config = {
  enabled: true,
  mode: 'default',
  llmProvider: '',
  llmModel: '',
  detectMaxOutputTokens: 1500,
  detectTimeoutMs: 60000,
  detectMaxMaterialChars: 24000,
  auditEnabled: true,
  auditMaxOutputTokens: 1200,
  auditTimeoutMs: 60000,
  verifyEnabled: true,
  verifyMaxOutputTokens: 1500,
  verifyTimeoutMs: 60000,
}

// 假 agent：提供 session 形状 + options.provider/model
const session = {
  id: picked.f.split(path.sep).slice(-2)[0],
  seq: picked.events.length,
  header: { cwd: 'D:\\smoke' },
  snapshotEvents: (from = 0, to) => picked.events.slice(from, to ?? picked.events.length),
  requestHeader: () => ({ config: { provider: 'fake', model: 'fake-model' } }),
}
const agent = { session, options: { provider: 'fake', model: 'fake-model' } }

const turns = picked.events.filter((e) => e.type === 'turn/start').map((e) => e.data?.turn ?? null)
const t1 = turns[1]

const r1 = await processTurnEnd({ ctx, store, config, agent, session, turn: t1 })
console.log('processTurnEnd ->', r1)
assert.ok(detectCalls >= 1, 'detect should be called')
assert.ok(r1.created > 0, 'should create candidates')
const memAfterAudit = [...store.memories.entries()].map(([, v]) => v)
assert.ok(memAfterAudit.length > 0, 'audit pass should create a memory')
assert.equal(memAfterAudit[0].needsReview, false)
assert.ok(memAfterAudit[0].fingerprint.length === 40)

// R1：再跑同一轮必须跳过
const r2 = await processTurnEnd({ ctx, store, config, agent, session, turn: t1 })
assert.equal(r2.skipped, 'R1-processed')

// ①：复核上一轮（把 turn 设成 t1+1，prev = t1）
const r3 = await verifyPreviousTurn({
  ctx, store, config, agent, session, turn: t1 + 1,
  incomingMessages: [{ content: [{ type: 'text', text: '对，就按你说的来' }] }],
})
console.log('verifyPreviousTurn ->', r3)
assert.ok(verifyCalls >= 1, 'verify should be called')
const cands = store.candidatesOfTurn(session.id, t1)
// ① 的裁决只写 verifyVerdict，不许改 stage（stage 归 ③ 的审核结论，两字段各管一件事）
const invalid = cands.filter((c) => c.verifyVerdict === 'invalid')
assert.ok(invalid.length > 0, 'candidate should be marked invalid by verify')
assert.ok(invalid.every((c) => c.stage === 'audited' && c.memoryId), 'verify must not touch stage or kill the candidate')
assert.ok(r3.questioned > 0, 'verify should question the memory')
const flagged = [...store.memories.entries()].map(([, v]) => v).filter((m) => m.questioned)
assert.ok(flagged.length > 0, 'memory should be flagged questioned')
assert.ok(flagged.every((m) => m.validity === 'valid'), '① must NOT change validity')
assert.equal(flagged[0].questionedBy, 'verify:invalid')
assert.ok(Store.recallLine(flagged[0]).includes('被质疑'), 'recall line must carry the questioned tag')
// ① 补出的候选必须立刻进 ③，不能挂在 pending
assert.ok(r3.created > 0, 'verify should create new candidates')
const fresh = store.candidatesOfTurn(session.id, t1 + 1)
assert.ok(fresh.length > 0, 'verify-created candidate should belong to the current turn')
assert.ok(fresh.every((c) => c.stage !== 'pending'), 'verify-created candidate must be audited immediately')
assert.ok(fresh.some((c) => c.memoryId), 'audit pass should attach a memory to the verify-created candidate')

// 再跑一次 ① 应因水位跳过
const r4 = await verifyPreviousTurn({ ctx, store, config, agent, session, turn: t1 + 1, incomingMessages: [] })
assert.equal(r4.skipped, 'already')

console.log('\nSMOKE OK', { detectCalls, auditCalls, verifyCalls, memories: memAfterAudit.length, candidates: cands.length })
