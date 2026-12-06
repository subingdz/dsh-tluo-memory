/**
 * 纯逻辑单测（不依赖 DSH 运行时）。运行：node test/unit.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fingerprintOf, tokenize } from '../src/util/fingerprint.js'
import { collectTurns, findTurn, buildClean, buildRough, buildFull, clampMaterial, isContentKind, isEmptyTurn } from '../src/util/session-material.js'
import { normalizeDetect } from '../src/detect.js'
import { normalizeAudit } from '../src/audit.js'
import { normalizeVerify } from '../src/verify.js'
import { Store } from '../src/store.js'
import { completeJson, describeFailure, resolveLowestEffort } from '../src/llm.js'
import { memorySchema, candidateSchema, TABLES } from '../src/schema.js'
import { domainSpec } from '../src/domain.js'
import { collectWorkspaces } from '../src/s2/sources.js'

let pass = 0
function t(name, fn) {
  try {
    fn()
    pass++
    console.log('  ok  ' + name)
  } catch (e) {
    console.error('  FAIL ' + name)
    console.error(e && e.message)
    process.exitCode = 1
  }
}
async function ta(name, fn) {
  try {
    await fn()
    pass++
    console.log('  ok  ' + name)
  } catch (e) {
    console.error('  FAIL ' + name)
    console.error(e && e.stack)
    process.exitCode = 1
  }
}

console.log('[fingerprint]')
t('相同语义不同语序同指纹', () => {
  assert.equal(fingerprintOf('用户偏好使用 TypeScript'), fingerprintOf('TypeScript 用户偏好使用'))
})
t('不同内容不同指纹', () => {
  assert.notEqual(fingerprintOf('项目使用 Postgres'), fingerprintOf('项目使用 MySQL'))
})
t('tokenize 丢弃标点', () => {
  const tk = tokenize('Hello, world! 你好，世界。')
  assert.ok(tk.includes('hello') && tk.includes('world'))
})

console.log('[session-material]')
function mkTurn() {
  return [
    { seq: 1, type: 'turn/start', data: { turn: 3 } },
    { seq: 2, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '帮我改一下登录重试' }], source: { kind: 'user' } } },
    {
      seq: 3,
      type: 'assistant/message',
      data: {
        turn: 3,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '内部推理不该进 clean' },
            { type: 'text', text: '好的，我给登录加重试。' },
            { type: 'tool-call', name: 'edit', arguments: '{"path":"a.ts","content":"BIG"}' },
          ],
        },
      },
    },
    { seq: 4, type: 'tool/call', data: { name: 'edit', arguments: '{"path":"a.ts","content":"BIG"}' } },
    { seq: 5, type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'Result body 很长很长' }] }, toolCallId: 'c1' } },
    { seq: 6, type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'Error: boom' }] }, toolCallId: 'c2' } },
    { seq: 7, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
  ]
}
t('collectTurns 正确切块', () => {
  const turns = collectTurns(mkTurn())
  assert.equal(turns.length, 1)
  assert.equal(turns[0].turn, 3)
  assert.equal(turns[0].startSeq, 1)
  assert.equal(turns[0].endSeq, 7)
  assert.equal(turns[0].reason, 'completed')
})
t('clean 不含推理块与工具结果正文', () => {
  const b = findTurn(collectTurns(mkTurn()), 3)
  const clean = buildClean(b)
  assert.ok(clean.includes('帮我改一下登录重试'))
  assert.ok(clean.includes('好的，我给登录加重试'))
  assert.ok(clean.includes('edit'))
  assert.ok(!clean.includes('内部推理'))
  assert.ok(!clean.includes('Result body'))
  assert.ok(clean.includes('Error: boom'))
})
t('rough 含截断后的参数与结果', () => {
  const b = findTurn(collectTurns(mkTurn()), 3)
  const rough = buildRough(b)
  assert.ok(rough.includes('BIG'))
  assert.ok(rough.includes('Result body'))
})
t('full 含推理块', () => {
  const b = findTurn(collectTurns(mkTurn()), 3)
  assert.ok(buildFull(b).includes('内部推理'))
})
t('clampMaterial 保留头尾', () => {
  const s = 'A'.repeat(100) + 'B'.repeat(100)
  const c = clampMaterial(s, 40)
  assert.ok(c.startsWith('A') && c.endsWith('B'))
  assert.ok(c.length < s.length)
})
t('isContentKind 认人类与代理来源，不认宿主注入', () => {
  for (const k of ['user', 'goal', 'user-approval', 'agent-message', 'subagent-settled']) {
    assert.ok(isContentKind(k), k + ' should count')
  }
  for (const k of ['runtime-context', 'skill-catalog', 'time-context', 'working-directory', 'tool-jobs']) {
    assert.ok(!isContentKind(k), k + ' should not count')
  }
})
t('agent-message 进 clean 并标注来源', () => {
  const events = mkTurn()
  events[1] = {
    seq: 2,
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: '本仓库默认分支是 dev' }], source: { kind: 'agent-message' } },
  }
  const clean = buildClean(findTurn(collectTurns(events), 3))
  assert.ok(clean.includes('本仓库默认分支是 dev'))
  assert.ok(clean.includes('来源 agent-message'))
})
t('宿主注入消息不进 clean', () => {
  const events = mkTurn()
  events[1] = {
    seq: 2,
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: '<system-reminder>噪声</system-reminder>' }], source: { kind: 'runtime-context' } },
  }
  const clean = buildClean(findTurn(collectTurns(events), 3))
  assert.ok(!clean.includes('噪声'))
})
t('只发图片的轮不算空轮，且留下占位', () => {
  const events = mkTurn()
  events[1] = {
    seq: 2,
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'image', attachment: { width: 800, height: 600, name: 'shot.png' } }], source: { kind: 'user' } },
  }
  const block = findTurn(collectTurns(events), 3)
  const clean = buildClean(block)
  assert.ok(clean.includes('【图片】'))
  assert.ok(clean.includes('800×600'))
  assert.equal(isEmptyTurn(block), false, 'image-only turn must not be empty')
})
t('真正空白的轮才是空轮', () => {
  // 只有 turn/start + turn/end，中间什么都没有（例如打开就被中断的空壳轮）
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 3 } },
    { seq: 2, type: 'turn/end', data: { turn: 3, reason: { kind: 'aborted' } } },
  ]
  assert.equal(isEmptyTurn(findTurn(collectTurns(events), 3)), true)
})
t('ask_user_question 的选中项进 clean', () => {
  const events = mkTurn()
  events.splice(3, 0, {
    seq: 3,
    type: 'tool/result',
    data: { toolCallId: 'c1', message: { content: [{ type: 'text', text: '{"answers":[{"id":"next","selected":["A′ 个性化页面"]}]}' }] } },
  })
  const clean = buildClean(findTurn(collectTurns(events), 3))
  assert.ok(clean.includes('【用户的选择】'))
  assert.ok(clean.includes('next → A′ 个性化页面'))
})
t('被拒的审批结论进 clean，放行不占位', () => {
  const events = mkTurn()
  events.splice(2, 0, { seq: 2, type: 'approval/asked', data: { id: 'a1', toolName: 'pwsh' } })
  events.splice(3, 0, { seq: 3, type: 'approval/decided', data: { id: 'a1', outcome: 'rejected' } })
  events.splice(4, 0, { seq: 4, type: 'approval/asked', data: { id: 'a2', toolName: 'read' } })
  events.splice(5, 0, { seq: 5, type: 'approval/decided', data: { id: 'a2', outcome: 'allowed-once' } })
  const clean = buildClean(findTurn(collectTurns(events), 3))
  assert.ok(clean.includes('pwsh 被 rejected'))
  assert.ok(!clean.includes('read 被'))
})

console.log('[normalizeDetect]')
t('规整候选并填 seqRange', () => {
  const block = { startSeq: 10, endSeq: 20 }
  const norm = normalizeDetect({ candidates: [{ topic: '认证', summary: '用 JWT', rationale: '决定', signals: ['explicit-remember', 1] }] }, block)
  assert.equal(norm.candidates.length, 1)
  assert.equal(norm.candidates[0].seqStart, 10)
  assert.deepEqual(norm.candidates[0].signals, ['explicit-remember'])
})
t('空候选给 skipReason', () => {
  const norm = normalizeDetect({ candidates: [], skipReason: '闲聊' }, { startSeq: 1, endSeq: 2 })
  assert.equal(norm.candidates.length, 0)
  assert.equal(norm.skipReason, '闲聊')
})
t('丢弃无 summary 的候选', () => {
  const norm = normalizeDetect({ candidates: [{ topic: 'x' }] }, { startSeq: 1, endSeq: 2 })
  assert.equal(norm.candidates.length, 0)
})

console.log('[normalizeAudit]')
t('缺项按拒绝', () => {
  const d = normalizeAudit({ decisions: [{ index: 0, action: 'pass', reason: 'r' }] }, 2)
  assert.equal(d[0].action, 'pass')
  assert.equal(d[1].action, 'reject')
})
t('非法 index 忽略', () => {
  const d = normalizeAudit({ decisions: [{ index: 9, action: 'pass' }] }, 1)
  assert.equal(d[0].action, 'reject')
})

console.log('[normalizeVerify]')
t('裁决与新增候选', () => {
  const r = normalizeVerify({ upgrades: [{ index: 0, verdict: 'likely', reason: 'ok' }, { index: 5, verdict: 'likely' }], newCandidates: [{ topic: 't', summary: 's' }] }, 1)
  assert.equal(r.verdicts.length, 1)
  assert.equal(r.verdicts[0].verdict, 'likely')
  assert.equal(r.newCandidates.length, 1)
})
t('未知 verdict 归 keep', () => {
  const r = normalizeVerify({ upgrades: [{ index: 0, verdict: 'whatever' }] }, 1)
  assert.equal(r.verdicts[0].verdict, 'keep')
})

console.log('[schema]')
t('memorySchema 接受合法记录', () => {
  const rec = {
    id: 'm1', domain: 'project', domainKey: '/x', content: 'c', summary: 's', confidence: 0.5, validity: 'valid',
    fingerprint: 'f', version: 1, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 },
    mergedInto: null, duplicateOf: null, needsReview: true, embedding: null, createdAt: 1, updatedAt: 1,
  }
  assert.equal(memorySchema.parse(rec).id, 'm1')
})
t('candidateSchema 拒绝缺字段', () => {
  assert.throws(() => candidateSchema.parse({ id: 'c', sessionId: 's' }))
})
t('domainSpec 必须把 compatibleVersions 传给宿主', () => {
  // 曾经漏传：schema.js 定义了 DOMAIN_COMPATIBLE=[1]，domain.js 却没写进 spec，
  // 于是宿主 storage-json 读到 v1 文件直接抛 version-mismatch，整个插件装不上。
  assert.deepEqual(domainSpec.compatibleVersions, [1])
  assert.equal(domainSpec.version, 2)
  assert.equal(domainSpec.invalidRecords, 'backup-and-skip')
})
t('domainSpec 声明的表与 TABLES 一致', () => {
  assert.deepEqual(Object.keys(domainSpec.tables).sort(), Object.keys(TABLES).sort())
  assert.equal(Object.keys(domainSpec.tables).length, 6)
})

console.log('[inject / sources]')

t('插件必须显式 inject agents 与 sessions', () => {
  // 线上故障：漏声明这两个服务后，ctx.agents 在隔离域里直接抛
  // `cannot get property "agents" without inject`，S2 从此一次都没真正跑起来，
  // 而 collectWorkspaces 把这个异常吞成空数组，日志里毫无痕迹（ARCHITECTURE 11.6）。
  //
  // 这里读源码文本而不是 import src/index.js：index.js 顶部 import 了
  // `@deepseek-ai/dsh-tools`，纯 node 环境解析不到，只有 Electron 的 asar-loader 能跑。
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  const m = src.match(/export const inject = \[([^\]]*)\]/)
  assert.ok(m, 'src/index.js 里找不到 `export const inject = [...]`')
  const names = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  assert.ok(names.includes('agents'), 'inject 缺 agents')
  assert.ok(names.includes('sessions'), 'inject 缺 sessions')
  assert.ok(names.includes('storageDomain') && names.includes('llm') && names.includes('tools'))
})

t('collectWorkspaces 取不到 sessions 时报告原因，而不是静默返回空', () => {
  const sink = { lastCollectError: null }
  const out = collectWorkspaces({}, sink)
  assert.deepEqual(out, [])
  assert.ok(sink.lastCollectError, '必须留下 lastCollectError')
  assert.match(sink.lastCollectError, /sessions/)
})

t('collectWorkspaces 正常时按 cwd 归组并跳过子会话', () => {
  const sink = { lastCollectError: null }
  const fake = {
    sessions: {
      list: () => [
        { header: { id: 'a1', cwd: 'D:\\p', createdAt: 1 } },
        { header: { id: 'a2', cwd: 'D:\\p', createdAt: 2 } },
        { header: { id: 'b1', cwd: 'D:\\q', createdAt: 3 } },
        { header: { id: 's1', cwd: 'D:\\p', origin: 'subagent', delegationDepth: 1 } },
        { header: { id: 's2', cwd: 'D:\\p', delegationDepth: 2 } },
      ],
    },
  }
  const out = collectWorkspaces(fake, sink)
  assert.equal(sink.lastCollectError, null)
  assert.equal(out.length, 2)
  const p = out.find((w) => w.cwd === 'D:\\p')
  assert.equal(p.sessions.length, 2)
  assert.deepEqual(p.sessions.map((s) => s.sessionId).sort(), ['a1', 'a2'])
})

console.log('[store]')
class FakeTable {
  constructor() { this.m = new Map() }
  get(k) { return this.m.get(k) }
  put(k, v) { this.m.set(k, v); return Promise.resolve() }
  async update(k, fn) { if (!this.m.has(k)) throw new Error('missing-key'); const n = fn(this.m.get(k)); this.m.set(k, n); return n }
  *entries() { yield* this.m.entries() }
  get size() { return this.m.size }
}
await ta('createMemory 与 duplicateOf', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const a = await store.createMemory({ domain: 'project', domainKey: '/p', content: '使用 Postgres 数据库', summary: 'db', confidence: 0.5, validity: 'valid', needsReview: true, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's' })
  const b = await store.createMemory({ domain: 'project', domainKey: '/p', content: 'Postgres 数据库使用', summary: 'db2', confidence: 0.5, validity: 'valid', needsReview: true, provenance: { sessionId: 's', seqStart: 3, seqEnd: 4 }, sessionId: 's' })
  assert.equal(a.duplicateOf, null)
  assert.equal(b.duplicateOf, a.id)
})
await ta('patchMemory 递增版本', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const a = await store.createMemory({ domain: 'project', domainKey: '/p', content: 'x', summary: 'x', confidence: 0.5, validity: 'valid', needsReview: true, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's' })
  await store.patchMemory(a.id, { validity: 'questioned' })
  const got = store.memories.get(a.id)
  assert.equal(got.version, 2)
  assert.equal(got.validity, 'questioned')
})
await ta('progress 读写', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  assert.equal(store.getProgress('s').lastProcessedSeq, -1)
  await store.setProgress('s', { lastProcessedSeq: 7 })
  assert.equal(store.getProgress('s').lastProcessedSeq, 7)
})
await ta('addCandidate stage=pending，addSkipped stage=skipped', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const c = await store.addCandidate('s', { turn: 1, seqStart: 1, seqEnd: 2, cwd: '/p', topic: 't', summary: 'x', rationale: '', signals: [] })
  assert.equal(c.stage, 'pending')
  const k = await store.addSkipped('s', { turn: 1, seqStart: 1, seqEnd: 2, cwd: '/p' }, 'R2-empty')
  assert.equal(k.stage, 'skipped')
  assert.equal(store.candidatesOfTurn('s', 1).length, 2)
})
await ta('createMemory 每次生成独立 id（同指纹不互相覆盖）', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const a = await store.createMemory({ domain: 'project', domainKey: '/p', content: '同一条内容', summary: 'a', confidence: 0.5, validity: 'valid', needsReview: true, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's' })
  const b = await store.createMemory({ domain: 'project', domainKey: '/p', content: '同一条内容', summary: 'b', confidence: 0.5, validity: 'valid', needsReview: true, provenance: { sessionId: 's', seqStart: 3, seqEnd: 4 }, sessionId: 's' })
  assert.notEqual(a.id, b.id)
  assert.equal(b.duplicateOf, a.id)
  assert.equal(store.stats().memories, 2)
})

console.log('[material]')
await ta('clampMaterial 保留头尾并注明省略字数', () => {
  const text = 'A'.repeat(100) + 'B'.repeat(100)
  const out = clampMaterial(text, 40)
  assert.ok(out.length < text.length)
  assert.ok(out.startsWith('A'))
  assert.ok(out.endsWith('B'))
  assert.ok(out.includes('中间省略'))
})
await ta('buildRough 对工具调用与结果都有条数上限', () => {
  const events = [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }]
  for (let i = 0; i < 20; i++) {
    events.push({ type: 'tool/call', seq: 2 + i * 2, data: { name: 'pwsh', arguments: 'x'.repeat(2000) } })
    events.push({ type: 'tool/result', seq: 3 + i * 2, data: { message: { content: [{ type: 'text', text: 'y'.repeat(5000) }] } } })
  }
  const block = { turn: 1, startSeq: 1, endSeq: 100, events }
  const rough = buildRough(block)
  // 20 条调用 / 20 条结果各只保留 6 条 × 上限字数，总量远小于全量
  assert.ok(rough.length < 6 * 400 + 6 * 600 + 2000)
})

console.log('[llm]')
await ta('completeJson 只累加 text-delta，能解析完整 JSON', async () => {
  const ctx = {
    llm: {
      stream: async function* () {
        yield { type: 'text-delta', text: '{"candidates":[' }
        yield { type: 'reasoning-delta', text: '这段思维链必须被忽略否则 JSON 会坏' }
        yield { type: 'text-delta', text: '{"topic":"a","summary":"b"}]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const obj = await completeJson({ ctx, provider: 'p', model: 'm', user: 'u' })
  assert.equal(obj.candidates.length, 1)
})

await ta('completeJson 在 finish=max-tokens 时抛 TLUO_TRUNCATED 并留原文', async () => {
  const ctx = {
    llm: {
      stream: async function* () {
        yield { type: 'text-delta', text: '{"candidates":[{"topic":' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    },
  }
  let caught
  try {
    await completeJson({ ctx, provider: 'p', model: 'm', user: 'u' })
  } catch (e) {
    caught = e
  }
  assert.ok(caught, '必须抛错')
  assert.equal(caught.code, 'TLUO_TRUNCATED')
  assert.ok(caught.message.includes('maxTokens'))
  assert.equal(caught.rawText, '{"candidates":[{"topic":')
})

await ta('completeJson 在非法 JSON 时抛 TLUO_JSON_PARSE', async () => {
  const ctx = {
    llm: {
      stream: async function* () {
        yield { type: 'text-delta', text: 'not json at all' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  let caught
  try {
    await completeJson({ ctx, provider: 'p', model: 'm', user: 'u' })
  } catch (e) {
    caught = e
  }
  assert.equal(caught.code, 'TLUO_JSON_PARSE')
})

await ta('finish.reason=error 会带出 provider 错误码', async () => {
  const ctx = {
    llm: {
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'too many requests', code: 'rate_limited' } } }
      },
    },
  }
  let caught
  try {
    await completeJson({ ctx, provider: 'p', model: 'm', user: 'u' })
  } catch (e) {
    caught = e
  }
  assert.equal(caught.code, 'rate_limited')
})

await ta('describeFailure 带 code 与原文片段，且压成一行', () => {
  const e = new Error('boom\nsecond line')
  e.code = 'TLUO_JSON_PARSE'
  e.rawText = '{"a":\n1'
  const s = describeFailure(e)
  assert.ok(s.includes('TLUO_JSON_PARSE'))
  assert.ok(s.includes('boom second line'))
  assert.ok(s.includes('raw: {"a": 1'))
  assert.ok(!s.includes('\n'))
})

await ta('resolveLowestEffort 取 efforts[0].id；解析失败返回 undefined', async () => {
  const ok = {
    llm: {
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'none' }, { id: 'high' }] } }),
    },
  }
  assert.equal(await resolveLowestEffort(ok, 'p', 'm'), 'none')
  const noEfforts = { llm: { resolveModelInfo: async () => ({}) } }
  assert.equal(await resolveLowestEffort(noEfforts, 'p', 'm'), undefined)
  const throws = {
    llm: {
      resolveModelInfo: async () => {
        throw new Error('nope')
      },
    },
  }
  assert.equal(await resolveLowestEffort(throws, 'p', 'm'), undefined)
})

console.log('\n' + pass + ' assertions passed')
