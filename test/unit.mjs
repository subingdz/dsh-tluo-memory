/**
 * 纯逻辑单测（不依赖 DSH 运行时）。运行：node test/unit.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { fingerprintOf, tokenize } from '../src/util/fingerprint.js'
import { collectTurns, findTurn, buildClean, buildRough, buildFull, clampMaterial, isContentKind, isEmptyTurn } from '../src/util/session-material.js'
import { normalizeDetect } from '../src/detect.js'
import { normalizeAudit } from '../src/audit.js'
import { normalizeVerify } from '../src/verify.js'
import { Store, OWNER_PROTECTED_FIELDS, protectedOwnerFields } from '../src/store.js'
import { makeSingleton } from '../src/s2/queue.js'
import { completeJson, describeFailure, resolveAuxRoute, resolveLowestEffort, resolveRoute, resolveSlotRoute, MODEL_ROUTE_SLOTS, MODEL_ROUTE_ALIASES } from '../src/llm.js'
import { memorySchema, candidateSchema, TABLES, runSchema, LIMITS, DOMAIN_VERSION, DOMAIN_COMPATIBLE, PIN_SCOPES, splitProposalSchema } from '../src/schema.js'
import { checkTidyPlan, needsTidy, runTidy } from '../src/s2/tidy.js'
import { domainSpec } from '../src/domain.js'
import { collectWorkspaces } from '../src/s2/sources.js'
import { runScan, detectBacklog } from '../src/s2/scan.js'
import { resolveMergeRoute } from '../src/s2/merge.js'
import { buildS2ToolSpecs, buildRecallToolSpecs } from '../src/s2/tools.js'
import { createState, resetState, scopeText } from '../src/s2/task.js'
import { emptyLedger, ledgerOf, normalizeLedger, receiptKey, sourceReadKey } from '../src/s2/ledger.js'
import { ROLES } from '../src/s2/roles.js'
import { revertWorkspaceMemories } from '../src/s2/archive.js'
import { makeResident } from '../src/recall/resident.js'
import { makePassive, collectPassive, registerPassive, SOURCE_KIND } from '../src/recall/passive.js'
import { s2AdminToolSpecs } from '../src/tools/s2-admin.js'
import { libraryBlock, pinnedBlock, usageBlock, buildMaterial } from '../src/s2/material.js'
import { reinforceReviewBlock } from '../src/s2/material.js'
import { resolvePinned, pinLine, createPinnedApi, normalizeScopeKey } from '../src/pinned.js'
import { createManualMemoryApi } from '../src/manual.js'
import { REINFORCE_RULES, creditOfScore, penaltyOfScore, usageOf, aggregateFeedbackStats, runReinforce, reinforceSummaryLine } from '../src/reinforce.js'
import { archiveClosedWorkspaceMemories, migrateWorkspaceMemories } from '../src/s2/archive.js'
import { FORGOTTEN_PLACEHOLDER, FORGET_RULES, isAutoForgetEligible, forgetTokens, redactText, forgetRetention, runAutoForget, forgetSummaryLine, createForgetApi } from '../src/forget.js'
import { makeScheduler, runOnce } from '../src/s2/scheduler.js'
import { createForgetSweeper, forgetSweepInterval, FORGET_SWEEP_INTERVAL_MS, FORGET_SWEEP_INITIAL_DELAY_MS } from '../src/forget-sweeper.js'
import { createMergeProposalApi } from '../src/merge-proposals.js'
import { createUiBridge, createUiRoute, registerUiBridge, bridgeAuthRejection, UI_RPC_PATH } from '../src/ui-bridge.js'
import { CONFIG_FIELDS, CONFIG_GROUPS, configSnapshot, validateConfigPatch, configField } from '../src/config-meta.js'
import { createS2CompactionHook, registerS2Compaction, S2_COMPACTION_POLICY, isTerminalCompactionRefusal } from '../src/s2/compaction.js'
import { createReportStopHook } from '../src/s2/runner.js'
import { beginTask, initUsage } from '../src/s2/budget.js'
import { requestWorkerModel, workerToolDefs } from '../src/s2/worker-client.js'
import { fitWorkerMessages, runWorkerLoop } from '../src/s2/worker-loop.js'

let pass = 0
let chain = Promise.resolve()
function t(name, fn) {
  chain = chain.then(async () => {
    try {
      await fn()
      pass++
      console.log('  ok  ' + name)
    } catch (e) {
      console.error('  FAIL ' + name)
      console.error(e && e.message)
      process.exitCode = 1
    }
  })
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
  assert.ok(c.length <= 40, `clamped text must fit its limit, got ${c.length}`)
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
t('splitProposalSchema 补齐 WAL 默认字段并拒绝未知状态', () => {
  const rec = splitProposalSchema.parse({
    id: 'sprop-1',
    sourceId: 'mem-1',
    sourceVersion: 2,
    sourceFingerprint: 'fp',
    sourceContent: '人工原文',
    parts: [
      { content: '部分一', domain: 'owner', domainKey: 'owner' },
      { content: '部分二', domain: 'owner', domainKey: 'owner', summary: '二' },
    ],
    status: 'pending',
    createdAt: 1,
  })
  assert.equal(rec.parts.length, 2)
  assert.equal(rec.parts[0].summary, '')
  assert.equal(rec.plannedPartIds, null)
  assert.equal(rec.resultPartIds, null)
  assert.equal(rec.decidedBy, null)
  assert.throws(() => splitProposalSchema.parse({ ...rec, status: 'applied' }))
  assert.ok(TABLES.splitproposals, 'v9 新增 splitproposals 表')
})
t('domainSpec 必须把 compatibleVersions 传给宿主', () => {
  // 曾经漏传：schema.js 定义了 DOMAIN_COMPATIBLE=[1]，domain.js 却没写进 spec，
  // 于是宿主 storage-json 读到 v1 文件直接抛 version-mismatch，整个插件装不上。
  assert.deepEqual(domainSpec.compatibleVersions, DOMAIN_COMPATIBLE)
  assert.equal(domainSpec.version, DOMAIN_VERSION)
  assert.equal(domainSpec.invalidRecords, 'backup-and-skip')
})
t('domainSpec 声明的表与 TABLES 一致', () => {
  assert.deepEqual(Object.keys(domainSpec.tables).sort(), Object.keys(TABLES).sort())
  assert.equal(Object.keys(domainSpec.tables).length, 14)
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

t('collectWorkspaces 取不到 sessions 时报告原因，而不是静默返回空', async () => {
  const sink = { lastCollectError: null }
  const out = await collectWorkspaces({}, sink)
  assert.deepEqual(out, [])
  assert.ok(sink.lastCollectError, '必须留下 lastCollectError')
  assert.match(sink.lastCollectError, /session/)
})

t('collectWorkspaces 正常时按 cwd 归组并跳过子会话', async () => {
  const sink = { lastCollectError: null }
  const rows = [
    { header: { id: 'a1', cwd: 'D:\\p', createdAt: 1 }, live: true, persisted: false },
    { header: { id: 'a2', cwd: 'D:\\p', createdAt: 2 }, live: true, persisted: false },
    { header: { id: 'b1', cwd: 'D:\\q', createdAt: 3 }, live: true, persisted: false },
    { header: { id: 's1', cwd: 'D:\\p', origin: 'subagent', delegationDepth: 1 }, live: true, persisted: false },
    { header: { id: 's2', cwd: 'D:\\p', delegationDepth: 2 }, live: true, persisted: false },
  ]
  const fake = {
    get(name) {
      if (name === 'sessionQuery') return { listSessions: async () => rows }
      if (name === 'workspaceRegistry') {
        return { list: () => [{ path: 'D:\\p', sessionIds: ['a1', 'a2', 'b1'] }], archivedSessionIds: new Set() }
      }
      return undefined
    },
  }
  const out = await collectWorkspaces(fake, sink)
  assert.equal(sink.lastCollectError, null)
  assert.equal(out.length, 2)
  const p = out.find((w) => w.cwd === 'D:\\p')
  assert.equal(p.sessions.length, 2)
  assert.deepEqual(p.sessions.map((s) => s.sessionId).sort(), ['a1', 'a2'])
})

console.log('[queue]')
await ta('优先级队列：owner 请求插到自动触发之前，同级保持入队顺序', async () => {
  const q = makeSingleton()
  const order = []
  const job = (name, ms) => async () => {
    order.push(name)
    await new Promise((r) => setTimeout(r, ms))
  }
  const a = q.run(job('auto-1', 20), { priority: 0 })
  const b = q.run(job('auto-2', 5), { priority: 0 })
  const c = q.run(job('owner-1', 0), { priority: 1 })
  await Promise.all([a, b, c])
  assert.deepEqual(order, ['auto-1', 'owner-1', 'auto-2'])
  assert.equal(q.depth, 0)
})

console.log('[store]')
class FakeTable {
  constructor() { this.m = new Map() }
  get(k) { return this.m.get(k) }
  put(k, v) { this.m.set(k, v); return Promise.resolve() }
  async update(k, fn) { if (!this.m.has(k)) throw new Error('missing-key'); const n = fn(this.m.get(k)); this.m.set(k, n); return n }
  delete(k) { return Promise.resolve(this.m.delete(k)) }
  async deleteMany(keys) { let n = 0; for (const k of keys) if (this.m.delete(k)) n++; return n }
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

await ta('长度闸门：正文 4,000 / 摘要 200 / 关键词 10，超限拒绝写入', async () => {
  const mk = () => new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const base = { domain: 'project', domainKey: '/p', confidence: 0.5, validity: 'valid', needsReview: false, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's' }
  const store = mk()
  await assert.rejects(
    () => store.createMemory({ ...base, content: 'x'.repeat(LIMITS.contentChars + 1), summary: 'ok' }),
    /content too long/,
  )
  await assert.rejects(
    () => store.createMemory({ ...base, content: 'ok', summary: 'x'.repeat(LIMITS.summaryChars + 1) }),
    /summary too long/,
  )
  // 关键词不走拒绝：它是派生元数据，清洗后截断即可
  const many = await store.createMemory({ ...base, content: 'ok', summary: 'ok', keywords: Array.from({ length: LIMITS.keywords + 1 }, (_, i) => 'k' + i) })
  assert.equal(store.memories.get(many.id).keywords.length, LIMITS.keywords)
  // patch 路径同样要拦，否则可以绕过 createMemory 把超长正文写进去
  const good = await store.createMemory({ ...base, content: 'ok', summary: 'ok' })
  await assert.rejects(() => store.patchMemory(good.id, { content: 'y'.repeat(LIMITS.contentChars + 1) }), /content too long/)
  assert.equal(store.memories.get(good.id).content, 'ok')
})

await ta('keywords 落库：去空白、去重、截断到上限', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const m = await store.createMemory({
    domain: 'project', domainKey: '/p', content: 'x', summary: 'x', confidence: 0.5, validity: 'valid', needsReview: false,
    provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's',
    keywords: ['  storageDomain ', 'storageDomain', '', '指纹', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
  })
  assert.deepEqual(store.memories.get(m.id).keywords, ['storageDomain', '指纹', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
})

await ta('memorySchema 兼容老记录（无 keywords），并拒绝 number[] 形式的 embedding', () => {
  const old = {
    id: 'mem-1', domain: 'project', domainKey: '/p', content: 'x', summary: 'x', confidence: 0.5,
    validity: 'valid', fingerprint: 'f', version: 1,
    provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 },
    mergedInto: null, duplicateOf: null, needsReview: false,
    questioned: false, questionedBy: null, questionedNote: null, questionedAt: null,
    embedding: null, createdAt: 1, updatedAt: 1,
  }
  const parsed = memorySchema.safeParse(old)
  assert.equal(parsed.success, true)
  assert.deepEqual(parsed.data.keywords, [])
  assert.equal(memorySchema.safeParse({ ...old, embedding: [0.1, 0.2] }).success, false)
  assert.equal(memorySchema.safeParse({ ...old, embedding: { model: 'bge-m3', dim: 1024, dtype: 'float32', data: 'AAAA' } }).success, true)
})

await ta('prune：候选按年龄与总量清、runs 留最近 200、findings 只清已结', async () => {
  const day = 864e5
  const now = 1_000 * day
  const candidates = new FakeTable()
  const runs = new FakeTable()
  const findings = new FakeTable()
  const store = new Store({ memories: new FakeTable(), candidates, progress: new FakeTable(), findings, runs })
  const cand = (id, stage, ageDays) => candidates.put(id, { id, stage, createdAt: now - ageDays * day })
  cand('old-done', 'audited', 200)
  cand('old-pending', 'pending', 200)
  cand('fresh', 'audited', 1)
  for (let i = 0; i < 205; i++) await runs.put('run-' + i, { id: 'run-' + i, startedAt: i })
  findings.put('f-open', { id: 'f-open', status: 'open', createdAt: 0 })
  findings.put('f-closed-old', { id: 'f-closed-old', status: 'applied', createdAt: 0 })
  findings.put('f-closed-new', { id: 'f-closed-new', status: 'dismissed', createdAt: now - day })

  const removed = await store.prune({ now })
  assert.equal(candidates.get('old-done'), undefined)
  assert.ok(candidates.get('old-pending'), 'pending 不按年龄清')
  assert.ok(candidates.get('fresh'))
  assert.equal(removed.runs, 5)
  assert.equal(runs.get('run-0'), undefined)
  assert.ok(runs.get('run-204'))
  assert.ok(findings.get('f-open'), 'open 的 findings 永不清')
  assert.equal(findings.get('f-closed-old'), undefined)
  assert.ok(findings.get('f-closed-new'))
})

const mkFullStore = () =>
  new Store({
    memories: new FakeTable(),
    candidates: new FakeTable(),
    progress: new FakeTable(),
    findings: new FakeTable(),
    runs: new FakeTable(),
    s2state: new FakeTable(),
  })
const seedMemory = (store, { id, content, domain, domainKey }) =>
  store.memories.put(id, {
    id, domain, domainKey, content, summary: content, keywords: [], confidence: 0.5, validity: 'valid',
    fingerprint: id, version: 1, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 },
    mergedInto: null, duplicateOf: null, needsReview: false,
    questioned: false, questionedBy: null, questionedNote: null, questionedAt: null,
    embedding: null, createdAt: 1, updatedAt: 1,
  })
const mkArchiveCtx = (openPaths, sessions) => ({
  get: (name) => {
    if (name === 'workspaceRegistry') {
      return {
        list: () => openPaths.map((p) => ({
          path: p,
          sessionIds: sessions.filter(([, cwd]) => cwd === p).map(([id]) => id),
        })),
        archivedSessionIds: [],
      }
    }
    if (name === 'sessionQuery') return { listSessions: async () => sessions.map(([id, cwd]) => ({ header: { id, cwd } })) }
    return undefined
  },
})

await ta('archiveMemory 只加存档标记，不改 validity', async () => {
  const store = mkFullStore()
  await seedMemory(store, { id: 'm1', content: 'x', domain: 'project', domainKey: 'D:\\closed' })
  const r = await store.archiveMemory('m1', 'workspace-closed:D:\\closed')
  assert.equal(r.validity, 'valid')
  assert.ok(r.archivedAt > 0)
  assert.equal(r.archivedReason, 'workspace-closed:D:\\closed')
})

await ta('memory_search 默认不召回存档记忆，includeArchived 才给', async () => {
  const store = mkFullStore()
  await seedMemory(store, { id: 'm1', content: 'alpha 记忆', domain: 'project', domainKey: 'D:\\open' })
  await seedMemory(store, { id: 'm2', content: 'alpha 旧记忆', domain: 'project', domainKey: 'D:\\closed' })
  await store.archiveMemory('m2', 'closed')
  const spec = buildS2ToolSpecs({ store, state: createState(), ctx: mkArchiveCtx([], []) }).find((s) => s.name === 'memory_search')
  const plain = await spec.execute({ query: 'alpha' })
  assert.deepEqual(plain.lines.map((l) => l.id), ['m1'])
  const withArchived = await spec.execute({ query: 'alpha', includeArchived: true })
  assert.deepEqual(withArchived.lines.map((l) => l.id).sort(), ['m1', 'm2'])
})

await ta('libraryBlock 不列存档记忆', async () => {
  const store = mkFullStore()
  await seedMemory(store, { id: 'm1', content: '活记忆', domain: 'project', domainKey: 'D:\\open' })
  await seedMemory(store, { id: 'm2', content: '存档记忆', domain: 'project', domainKey: 'D:\\closed' })
  await store.archiveMemory('m2', 'closed')
  const block = libraryBlock(store)
  assert.match(block, /m1/)
  assert.doesNotMatch(block, /m2/)
})

await ta('archiveClosedWorkspaceMemories 只存档关闭工作区的记忆', async () => {
  const store = mkFullStore()
  await seedMemory(store, { id: 'p-open', content: 'a', domain: 'project', domainKey: 'D:\\open' })
  await seedMemory(store, { id: 'p-closed', content: 'b', domain: 'project', domainKey: 'D:\\closed' })
  await seedMemory(store, { id: 't-open', content: 'c', domain: 'task', domainKey: 's1' })
  await seedMemory(store, { id: 't-closed', content: 'd', domain: 'task', domainKey: 's2' })
  await seedMemory(store, { id: 'owner', content: 'e', domain: 'owner', domainKey: 'owner' })
  const ctx = mkArchiveCtx(['D:\\open'], [['s1', 'D:\\open'], ['s2', 'D:\\closed']])
  const r = await archiveClosedWorkspaceMemories({ ctx, store })
  assert.equal(r.archived, 2)
  assert.equal(store.memories.get('p-open').archivedAt, undefined)
  assert.ok(store.memories.get('p-closed').archivedAt > 0)
  assert.ok(store.memories.get('t-closed').archivedAt > 0)
  assert.equal(store.memories.get('owner').archivedAt, undefined)
})

await ta('migrateWorkspaceMemories 迁移后改归属、清存档、留痕迹', async () => {
  const store = mkFullStore()
  await seedMemory(store, { id: 'p-closed', content: 'b', domain: 'project', domainKey: 'D:\\closed' })
  await seedMemory(store, { id: 't-closed', content: 'd', domain: 'task', domainKey: 's2' })
  // 源工作区仍在注册表里时，它名下直接成员 s2 才可被官方枚举。先让两条处于存档态，
  // 再验证迁移会改归属并发还（取消归档）它们。
  const ctx = mkArchiveCtx(['D:\\open', 'D:\\closed'], [['s2', 'D:\\closed']])
  await store.archiveMemory('p-closed', 'closed')
  await store.archiveMemory('t-closed', 'closed')
  const archivedAtBefore = store.memories.get('p-closed').archivedAt
  const dry = await migrateWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\open', dryRun: true })
  assert.equal(dry.candidates, 2)
  assert.equal(store.memories.get('p-closed').archivedAt, archivedAtBefore, 'dry run must not touch records')
  assert.equal(store.memories.get('p-closed').domainKey, 'D:\\closed')
  const r = await migrateWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\open' })
  assert.equal(r.moved, 2)
  for (const id of ['p-closed', 't-closed']) {
    const m = store.memories.get(id)
    assert.equal(m.domain, 'project')
    assert.equal(m.domainKey, 'D:\\open')
    assert.equal(m.archivedAt, null)
    assert.ok(m.migratedFrom)
  }
  assert.equal(store.memories.get('t-closed').migratedFrom, 'session:s2')
})

await ta('migrateWorkspaceMemories 拒绝迁到未打开的工作区', async () => {
  const store = mkFullStore()
  await seedMemory(store, { id: 'm1', content: 'x', domain: 'project', domainKey: 'D:\\closed' })
  const ctx = mkArchiveCtx(['D:\\open'], [])
  const r = await migrateWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\typo' })
  assert.match(r.error, /not open/)
  assert.equal(store.memories.get('m1').domainKey, 'D:\\closed')
})

await ta('tidy 只接受 refresh / keywords，relate 与超长关键词一律丢弃', () => {
  const byId = new Map([['m1', { id: 'm1' }]])
  const ops = checkTidyPlan(
    {
      ops: [
        { op: 'refresh', id: 'm1', summary: '新摘要' },
        { op: 'keywords', id: 'm1', keywords: ['ok', 'x'.repeat(30), 'ok'] },
        { op: 'relate', id: 'm1', relatedId: 'm2' },
        { op: 'recall', id: 'm1', recall: 'active' },
        { op: 'refresh', id: 'm1', summary: 'x'.repeat(LIMITS.summaryChars + 1) },
      ],
    },
    byId,
  )
  assert.deepEqual(ops, [
    { op: 'refresh', id: 'm1', summary: '新摘要' },
    { op: 'keywords', id: 'm1', keywords: ['ok'] },
  ])
})

await ta('dismissFindings 必须带理由，且只判掉 open 的结论', async () => {
  const findings = new FakeTable()
  const store = new Store({
    memories: new FakeTable(),
    candidates: new FakeTable(),
    progress: new FakeTable(),
    findings,
  })
  const base = { runId: 'r', summary: 's', suggestedAction: 'memory_merge', confidence: 'high', status: 'open', createdAt: 1 }
  await store.addFinding({ id: 'f1', type: 'redundant', memoryIds: ['a', 'b'], ...base })
  await store.addFinding({ id: 'f2', type: 'conflict', memoryIds: ['c', 'd'], ...base })

  // 没理由的判掉是不可复核的，直接拒绝。
  await assert.rejects(() => store.dismissFindings(['f1'], { note: '   ' }), /reason/)
  assert.equal(store.findings.get('f1').status, 'open')

  // 不存在的 id 不算数，只统计真的判掉的。
  assert.equal(await store.dismissFindings(['f1', 'missing'], { note: '两个都是已失效条目的重复' }), 1)
  const f1 = store.findings.get('f1')
  assert.equal(f1.status, 'dismissed')
  assert.equal(f1.dismissNote, '两个都是已失效条目的重复')
  assert.ok(f1.dismissedAt > 0)
  assert.deepEqual(store.openFindings().map((f) => f.id), ['f2'])
})

await ta('autoDismissMootFindings 只判掉"对象已不在库里"的结论', async () => {
  const memories = new FakeTable()
  const findings = new FakeTable()
  const store = new Store({ memories, candidates: new FakeTable(), progress: new FakeTable(), findings })
  const mk = (content) =>
    store.createMemory({ domain: 'project', domainKey: '/p', content, summary: content, confidence: 0.5, validity: 'valid', needsReview: false, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's' })
  const live = await mk('活着的一条记忆')
  const live2 = await mk('另一条活着的记忆')
  const dead = await mk('已被判死的一条记忆')
  await store.patchMemory(dead.id, { validity: 'invalid' })
  const base = { runId: 'r', summary: 's', suggestedAction: '', confidence: 'high', status: 'open', createdAt: 1 }
  // fb：只涉及已失效的 → 机械可判。
  await store.addFinding({ id: 'fb', type: 'redundant', memoryIds: [dead.id], ...base })
  // fa：redundant 且有一方已失效 → 重复关系早已处理完，同样机械可判
  //     （第 7 次真机里 4 条 open 结论全是这种形状，旧规则判不掉）。
  await store.addFinding({ id: 'fa', type: 'redundant', memoryIds: [live.id, dead.id], ...base })
  // fc：两边都还活着 → 重复可能真的存在，必须留给模型。
  await store.addFinding({ id: 'fc', type: 'redundant', memoryIds: [live.id, live2.id], ...base })
  // fd：不是 redundant，一方失效不代表冲突不存在 → 留给模型。
  await store.addFinding({ id: 'fd', type: 'conflict', memoryIds: [live.id, dead.id], ...base })
  assert.equal(await store.autoDismissMootFindings(), 2)
  assert.equal(store.findings.get('fb').status, 'dismissed')
  assert.equal(store.findings.get('fb').dismissedBy, 'auto')
  assert.equal(store.findings.get('fa').status, 'dismissed')
  assert.match(store.findings.get('fa').dismissNote, /重复关系已经处理完毕/)
  assert.equal(store.findings.get('fc').status, 'open')
  assert.equal(store.findings.get('fd').status, 'open')
})

await ta('dismissFindingsByRefs 接受记忆 id，不只接受结论 id', async () => {
  const memories = new FakeTable()
  const store = new Store({ memories, candidates: new FakeTable(), progress: new FakeTable(), findings: new FakeTable() })
  const mk = (content) =>
    store.createMemory({ domain: 'project', domainKey: '/p', content, summary: content, confidence: 0.5, validity: 'valid', needsReview: false, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's' })
  const a = await mk('甲')
  const b = await mk('乙')
  const base = { runId: 'r', summary: 's', suggestedAction: '', confidence: 'high', status: 'open', createdAt: 1 }
  await store.addFinding({ id: 'f1', type: 'redundant', memoryIds: [a.id, b.id], ...base })

  // 模型自然会拿记忆 id 去判（提示里唯一看得见的标识）；旧实现只认结论 id，判 0 条。
  assert.equal(await store.dismissFindingsByRefs([a.id], { note: '重复关系早已处理' }), 1)
  assert.equal(store.findings.get('f1').status, 'dismissed')

  // 结论 id 仍然优先，已判过的再判一次返回 0（幂等）。
  assert.equal(await store.dismissFindingsByRefs(['f1', a.id], { note: '再判一次' }), 0)
})

await ta('buildTaskPrompt 把结论 id 渲染出来，不让模型猜', async () => {
  const { buildTaskPrompt } = await import('../src/s2/task.js')
  const prompt = buildTaskPrompt({
    role: { id: 'timer', task: 's2-timer.md', persona: 'persona-timer.md' },
    state: {
      id: 'timer',
      cwd: '',
      sessionIds: [],
      pending: [],
      changes: 0,
      findings: [
        { id: 'f-abc123', type: 'redundant', note: '和一条已失效条目重复', memoryIds: ['m1', 'm2'] },
      ],
    },
    config: { mode: 'default' },
    material: '（无）',
  })
  assert.ok(prompt.includes('f-abc123'), '结论 id 必须出现在提示里')
  assert.ok(prompt.includes('m1, m2'), '涉及的记忆 id 也要在')
})

/**
 * run 记录上的 scan 诊断必须能落盘读回，且不能让老记录变非法。
 *
 * 后者是真实风险：domain 声明了 `invalidRecords: 'backup-and-skip'`，
 * 旧 run 记录一旦过不了新 schema，就会被备份并从表里跳过（等于历史被抹掉）。
 * 所以加字段必须配 `.default(null)` / `.nullable()`，这里把契约钉住。
 */
await ta('runs 表的 scan 诊断能落盘读回，且老记录仍合法', async () => {
  const runs = new FakeTable()
  const store = new Store({ runs })
  await store.startRun({
    id: 'run-1',
    trigger: 'manual',
    scope: 'manual:all',
    status: 'running',
    detail: null,
    findings: 0,
    changes: 0,
    startedAt: Date.now(),
    endedAt: null,
  })
  await store.finishRun('run-1', {
    status: 'completed',
    detail: 'ok',
    findings: 3,
    changes: 5,
    scan: { scanned: 182, batches: 5, failed: 0, route: 'p/m', error: null },
    side: { keywords: 12, archived: 6 },
  })
  const back = runSchema.parse(runs.get('run-1'))
  assert.equal(back.scan.scanned, 182)
  assert.equal(back.scan.batches, 5)
  assert.equal(back.scan.route, 'p/m')
  assert.equal(back.status, 'completed')
  assert.deepEqual(back.side, { keywords: 12, archived: 6 }, '程序侧计数必须结构化落库')
  assert.equal(back.batch, null, '没有批次元数据的运行不伪造批次')

  await store.startRun({
    id: 'run-batch',
    role: 'timer',
    trigger: 'timer',
    scope: 'timer',
    status: 'running',
    batch: { index: 2, total: 5 },
    detail: null,
    findings: 0,
    changes: 0,
    startedAt: 10,
    endedAt: null,
  })
  await store.finishRun('run-batch', { status: 'completed', endedAt: 20 })
  const batchRun = runSchema.parse(runs.get('run-batch'))
  assert.deepEqual(batchRun.batch, { index: 2, total: 5 }, '外层分页批次随 run 持久化，不依赖进程内存')

  // 老记录：没有 scan 字段。
  const old = runSchema.parse({
    id: 'run-old',
    trigger: 'idle',
    scope: '',
    status: 'completed',
    detail: null,
    findings: 0,
    changes: 1,
    startedAt: 1,
    endedAt: 2,
  })
  assert.equal(old.scan, null, '老记录的 scan 必须是 null 而不是抛错')
  assert.equal(old.side, null, '老记录没有 side，必须是 null')
  assert.equal(old.batch, null, '老记录的 batch 必须是 null 而不是抛错')
  assert.equal(runSchema.safeParse({ ...old, batch: { index: 6, total: 5 } }).success, false, '越界批次不合法')
  assert.equal(runSchema.safeParse({ ...old, batch: { index: 0, total: 5 } }).success, false, '零批次不合法')
})

console.log('[material]')
await ta('clampMaterial 保留头尾并注明省略字数', () => {
  const text = 'A'.repeat(100) + 'B'.repeat(100)
  const out = clampMaterial(text, 40)
  assert.ok(out.length <= 40, `省略标记不能额外撑破上限，got ${out.length}`)
  assert.ok(out.startsWith('A'))
  assert.ok(out.endsWith('B'))
  assert.ok(out.includes('中间省略'))
  for (const limit of [1, 2, 10, 18, 19, 20, 25, 41, 199]) {
    const edge = clampMaterial(text, limit)
    assert.ok(edge.length <= limit, `limit ${limit}, got ${edge.length}`)
  }
  assert.equal(clampMaterial('abc', 0), 'abc', '0 仍表示不截断')
  assert.equal(clampMaterial('A'.repeat(100), 1), 'A')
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

/**
 * 路由解析必须三层齐备。
 *
 * 这条测试是针对一个真实缺陷：审查/合并/造 agent 三处各抄了一份路由解析，
 * 其中两份只有"配置覆写 + agentDefaultModel"两层，没有"从活会话借"的第三层。
 * 后果是——用户没在设置里选默认模型时，审查静默 `return null` 直接返回空数组，
 * 状态里显示"跑了 0 条问题"，与"真的没问题"完全一样，谁也没法发现。
 */
await ta('resolveAuxRoute 三层回退：配置覆写 → agentDefaultModel → 活会话', async () => {
  // 第 1 层：配置显式覆写优先于一切。
  assert.deepEqual(
    resolveAuxRoute(
      {
        get: () => ({ currentSelection: () => ({ provider: 'def', model: 'def-m' }) }),
        agents: { list: () => [] },
      },
      { llmProvider: 'cfg', llmModel: 'cfg-m' },
    ),
    { provider: 'cfg', model: 'cfg-m' },
  )

  // 第 2 层：没有覆写时用宿主默认模型。
  assert.deepEqual(
    resolveAuxRoute(
      {
        get: () => ({ currentSelection: () => ({ provider: 'def', model: 'def-m' }) }),
        agents: { list: () => [] },
      },
      {},
    ),
    { provider: 'def', model: 'def-m' },
  )

  // 第 3 层：默认模型没设（或服务缺失），从活会话借用——这正是原先缺失的一层。
  assert.deepEqual(
    resolveAuxRoute(
      {
        get: () => undefined,
        agents: {
          list: () => [{ session: { requestHeader: () => ({ config: { provider: 'live', model: 'live-m' } }) } }],
        },
      },
      {},
    ),
    { provider: 'live', model: 'live-m' },
  )

  // 三层都取不到才算失败，且必须是 null（旁挂调用据此跳过，而不是发一个空路由请求）。
  assert.equal(resolveAuxRoute({ get: () => undefined, agents: { list: () => [] } }, {}), null)

  // 任何一层抛错都不能把调用方带崩。
  assert.equal(
    resolveAuxRoute(
      {
        get: () => {
          throw new Error('boom')
        },
        agents: {
          list: () => {
            throw new Error('boom')
          },
        },
      },
      {},
    ),
    null,
  )
})

await ta('模型路由：只给三个常驻角色配置，S1/merge 共用 idle、scan/tidy 共用 timer，半截配置不生效', async () => {
  assert.equal(MODEL_ROUTE_SLOTS.length, 3)
  assert.equal(new Set(MODEL_ROUTE_SLOTS.map((s) => s.id)).size, 3)
  assert.deepEqual(MODEL_ROUTE_SLOTS.map((s) => s.id), [
    's2.idle', 's2.backlog', 's2.timer',
  ])
  assert.deepEqual(MODEL_ROUTE_ALIASES, {
    's1.detect': 's2.idle', 's1.audit': 's2.idle', 's1.verify': 's2.idle',
    's2.scan': 's2.timer', 's2.merge': 's2.idle', 's2.tidy': 's2.timer',
  })
  const cfg = {
    llmProvider: 'global-p', llmModel: 'global-m',
    s2IdleProvider: 'idle-p', s2IdleModel: 'idle-m',
    s2TimerProvider: 'timer-p', s2TimerModel: 'timer-m',
    s2BacklogProvider: 'only-provider', s2BacklogModel: '',
  }
  const idle = { provider: 'idle-p', model: 'idle-m' }
  const timer = { provider: 'timer-p', model: 'timer-m' }
  const global = { provider: 'global-p', model: 'global-m' }
  // 角色显式配置优先于全局；辅助调用经别名共用所属角色配置，不再有独立键。
  assert.deepEqual(resolveSlotRoute(cfg, 's2.idle'), idle)
  assert.deepEqual(resolveSlotRoute(cfg, 's2.timer'), timer)
  assert.equal(resolveSlotRoute(cfg, 's2.backlog'), null, '半截角色槽位不能生效')
  for (const slot of ['s1.detect', 's1.audit', 's1.verify', 's2.merge']) {
    assert.deepEqual(resolveSlotRoute(cfg, slot), idle, `${slot} 应共用 idle 配置`)
    assert.deepEqual(resolveAuxRoute({}, cfg, slot), idle, `${slot} 运行时也共用 idle 配置`)
  }
  for (const slot of ['s2.scan', 's2.tidy']) {
    assert.deepEqual(resolveSlotRoute(cfg, slot), timer, `${slot} 应共用 timer 配置`)
    assert.deepEqual(resolveAuxRoute({}, cfg, slot), timer, `${slot} 运行时也共用 timer 配置`)
  }
  assert.equal(resolveSlotRoute(cfg, 'unknown'), null)
  const ctx = {
    get: () => ({ currentSelection: () => ({ provider: 'def', model: 'def-m' }) }),
    agents: { list: () => [] },
  }
  assert.deepEqual(resolveMergeRoute(ctx, cfg), idle, 'merge 默认走 idle 的配置')
  assert.deepEqual(resolveAuxRoute(ctx, cfg, 's2.backlog'), global, '半截角色槽位应回退到全局')
  const onlyGlobal = { llmProvider: 'global-p', llmModel: 'global-m' }
  assert.deepEqual(resolveAuxRoute(ctx, onlyGlobal, 's2.scan'), global, '未配置 timer 时 scan 跟随全局')
  assert.deepEqual(resolveAuxRoute(ctx, onlyGlobal, 's2.merge'), global, '未配置 idle 时 merge 跟随全局')
  assert.deepEqual(resolveAuxRoute(ctx, onlyGlobal, 's1.audit'), global, '未配置 idle 时 S1 跟随全局')
  assert.deepEqual(resolveAuxRoute(ctx, { llmProvider: 'only-p', llmModel: '' }, 's1.detect'), { provider: 'def', model: 'def-m' }, '半截全局不能遮蔽默认')
  // S1 同步路由：所属 idle 配置 → 全局成对 → 当前会话 → agent.options。
  const agent = {
    session: { requestHeader: () => ({ config: { provider: 'sess', model: 'sess-m' } }) },
    options: { provider: 'agent', model: 'agent-m' },
  }
  for (const slot of ['s1.detect', 's1.audit', 's1.verify']) {
    assert.deepEqual(resolveRoute(agent, cfg, slot), idle, `${slot} 应使用 idle 的显式模型`)
  }
  assert.deepEqual(resolveRoute(agent, onlyGlobal, 's1.verify'), global)
  assert.deepEqual(resolveRoute(agent, {}, 's1.verify'), { provider: 'sess', model: 'sess-m' })
  assert.deepEqual(resolveRoute({ options: { provider: 'agent', model: 'agent-m' } }, {}, 's1.verify'), { provider: 'agent', model: 'agent-m' })
})

/** 审查“跑了但没审”时，诊断必须说得出原因，而不是静默返回空数组。 */
await ta('runScan 的诊断能区分 空库 / 无路由 / 调用失败', async () => {
  const noop = { findEquivalentOpenFinding: () => false, addFinding: async () => {} }

  // 空库：说明是没东西可审。
  const d1 = {}
  assert.deepEqual(await runScan({ ctx: {}, store: noop, config: {}, runId: 'r', memories: [], stats: d1 }), [])
  assert.equal(d1.error, 'empty-library')

  // 有记忆但没有可用路由：必须记 no-route，而不是假装审过。
  const d2 = {}
  assert.deepEqual(
    await runScan({ ctx: {}, store: noop, config: {}, runId: 'r', memories: [{ id: 'm1' }], stats: d2 }),
    [],
  )
  assert.equal(d2.error, 'no-route')
  assert.equal(d2.scanned, 0)

  // 路由拿得到但调用失败：要留下失败批数与第一条原因。
  const d3 = {}
  const ctxFail = {
    get: () => ({ currentSelection: () => ({ provider: 'p', model: 'm' }) }),
    llm: {
      resolveModelInfo: async () => ({}),
      // 立刻以错误结束的流，模拟 provider 报错。
      async *stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream 500', code: 'E500' } } }
      },
    },
  }
  assert.deepEqual(
    await runScan({
      ctx: ctxFail,
      store: noop,
      config: { s2ScanBatchSize: 5 },
      runId: 'r',
      memories: [{ id: 'm1' }],
      stats: d3,
    }),
    [],
  )
  assert.equal(d3.batches, 1)
  assert.equal(d3.failed, 1)
  assert.equal(d3.scanned, 0)
  assert.ok(String(d3.error).includes('E500'), '失败原因要带出 provider 错误码，实际: ' + d3.error)
})

/** 已经判失效/过时的条目不再是知识：拿它们比重复只会产出无法执行的结论。 */
await ta('runScan 只审活记忆，全库都已失效时直接说 no-live-memories', async () => {
  const noop = { findEquivalentOpenFinding: () => false, addFinding: async () => {} }
  const d = {}
  const dead = [
    { id: 'm1', validity: 'invalid' },
    { id: 'm2', validity: 'stale' },
    { id: 'm3', validity: 'valid', mergedInto: 'm9' },
  ]
  assert.deepEqual(
    await runScan({ ctx: {}, store: noop, config: {}, runId: 'r', memories: dead, stats: d }),
    [],
  )
  assert.equal(d.error, 'no-live-memories')
  assert.equal(d.scanned, 0)
})

await ta('runScan 一批失败会拆半重试，而不是整批丢掉', async () => {
  // 2026-12-09 首次真机全库审查：40 条/批 + 3000 输出上限，5 批全被截断，
  // 表现成"审了但一条没报"。拆半重试就是为了让这种批次还能救回来。
  const saved = []
  const store = {
    findEquivalentOpenFinding: () => false,
    addFinding: async (rec) => saved.push(rec),
  }
  const ctxSplit = {
    get: () => ({ currentSelection: () => ({ provider: 'p', model: 'm' }) }),
    llm: {
      resolveModelInfo: async () => ({}),
      async *stream(opts) {
        const text = opts.messages[0].content[0].text
        const n = (text.match(/mem_/g) || []).length
        if (n > 4) {
          // 塞太多条 → 输出被截断，JSON 不完整（真实失败长这样）。
          yield { type: 'text-delta', text: '{"findings":[{"type":"conflict"' }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        // 用这一批里真实存在的 id：normalizeFindings 会丢掉不属于本批的 id。
        const ids = [...new Set(text.match(/mem_\d+/g) || [])]
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            findings: [
              { type: 'redundant', memoryIds: ids.slice(0, 2), summary: '两条重复', suggestedAction: '合并', confidence: 'high' },
            ],
          }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const memories = Array.from({ length: 8 }, (_, i) => ({ id: 'mem_' + i, content: 'c' + i }))
  const d = {}
  const got = await runScan({
    ctx: ctxSplit,
    store,
    config: { s2ScanBatchSize: 8, s2ScanMaxTokens: 8000 },
    runId: 'r',
    memories,
    stats: d,
  })
  assert.equal(d.batches, 3, '1 次整批失败 + 2 次拆半，实际: ' + d.batches)
  assert.equal(d.failed, 0, '拆半后都成功，就不该记失败批')
  assert.equal(d.splits, 1, '拆半本身要留痕，否则"没毛病"和"一直靠拆半"分不开')
  assert.equal(d.scanned, 8, '拆半成功后这 8 条都算审过，实际: ' + d.scanned)
  assert.equal(d.error, null, '救回来了就不该留失败原因')
  assert.equal(got.length, 2)
  assert.equal(saved.length, 2)
})

await ta('存档与迁移：archiveMemory 不改 validity、migrateMemory 改归属、revert 还原', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const mk = (content, domainKey) =>
    store.createMemory({
      domain: 'project',
      domainKey,
      content,
      summary: 's',
      confidence: 0.5,
      validity: 'valid',
      needsReview: false,
      provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 },
      sessionId: 's',
    })
  const a = await mk('工作区 A 的约定', 'D:\\ws-a')
  await store.archiveMemory(a.id, 'workspace-closed:D:\\ws-a')
  let got = store.memories.get(a.id)
  assert.equal(got.validity, 'valid', '存档不能改 validity')
  assert.ok(got.archivedAt)
  await store.migrateMemory(a.id, { domainKey: 'D:\\ws-b', from: 'D:\\ws-a' })
  got = store.memories.get(a.id)
  assert.equal(got.domainKey, 'D:\\ws-b')
  assert.equal(got.archivedAt, null)
  assert.equal(got.migratedFrom, 'D:\\ws-a')
  const r = await revertWorkspaceMemories({ ctx: { get: () => undefined }, store })
  assert.equal(r.reverted, 1)
  got = store.memories.get(a.id)
  assert.equal(got.domainKey, 'D:\\ws-a')
  assert.equal(got.migratedFrom, null)
})

await ta('revert 默认关闭：s2AllowRevert 不为 true 时工具拒绝执行', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const specs = s2AdminToolSpecs({ store, runner: {}, config: {}, ctx: {} })
  const spec = specs.find((s) => s.name === 'memory_s2_archive')
  const out = await spec.execute({ action: 'revert' }, {})
  assert.match(out.text, /默认关闭/)
})

await ta('常驻块：先装 pinned 人工文本（最高优先、整条装填）再取 active、超限写明省略、缓存稳定、记录曝光', () => {
  const mk = (id, over = {}) => ({
    id,
    domain: 'project',
    domainKey: 'D:\\p',
    content: '正文 ' + id,
    summary: '摘要 ' + id,
    confidence: 0.5,
    validity: 'valid',
    version: 1,
    recall: 'unlisted',
    salience: 0.5,
    mergedInto: null,
    archivedAt: null,
    updatedAt: 1,
    ...over,
  })
  const list = [
    mk('m-owner', { domain: 'owner', domainKey: 'owner', recall: 'active' }),
    mk('m-active', { recall: 'active' }),
    mk('m-unlisted'),
    mk('m-task', { domain: 'task', domainKey: 'session-1', recall: 'active' }),
    mk('m-dead', { validity: 'invalid', recall: 'active' }),
    mk('m-archived', { archivedAt: 1, recall: 'active' }),
    mk('m-merged', { mergedInto: 'm-owner', recall: 'active' }),
    mk('m-fill-1', { recall: 'active' }),
    mk('m-fill-2', { recall: 'active' }),
  ]
  const pins = [{ id: 'pin-global', scope: 'global', scopeKey: '', content: 'pinned 用户规则', createdAt: 1, updatedAt: 1 }]
  const exposures = []
  const store = {
    allMemories: () => list,
    listPins: () => pins,
    recordExposure: (sessionId, ids) => {
      exposures.push([sessionId, [...ids]])
    },
  }
  const session = {
    id: 'session-real',
    snapshotEvents: () => [{ type: 'user/message', data: { content: [{ type: 'text', text: '部署 流程 约定' }] } }],
  }
  // 65 token ≈ 111 字符：pinned 27 字 + owner/active 各一行 ≈ 97 → 剩下的装不下 fill-1；
  // 没有 pinned 时 active 都装得下 → pinned 确实先占预算。
  const resident = makeResident({ store, config: { s2ResidentBudgetTokens: 65 } })
  const text = resident.text(session)
  assert.match(text, /## 长期记忆（常驻）/)
  const lines = text.split('\n')
  assert.equal(lines[1], '- [pinned · 全局] pinned 用户规则', 'pinned 人工文本排最前、无 id 后缀')
  assert.ok(lines.findIndex((l) => l.includes('m-owner')) < lines.findIndex((l) => l.includes('m-active')))
  assert.match(text, /m-owner/)
  assert.match(text, /m-active/)
  assert.match(text, /省略/)
  // pinned 占了预算，fill-1 / fill-2 装不下；未授权/失效/存档/已合并的也不进
  for (const bad of ['m-unlisted', 'm-task', 'm-dead', 'm-archived', 'm-merged', 'm-fill-1', 'm-fill-2']) {
    assert.ok(!lines.some((l) => l.startsWith('- ') && l.includes(bad)), `${bad} 不该进常驻块`)
  }
  // 通知不超过 200 字符预算
  const notice = text.split('\n').filter((l) => l.startsWith('（常驻记忆预算'))[0]
  assert.ok(notice && notice.length <= 200)
  assert.match(notice, /m-fill-1/)
  // 曝光事实只记 active 记忆（pinned 文本是人工设置，不是 memories 行）
  assert.deepEqual(exposures[0], ['session-real', ['m-owner', 'm-active']])
  // 缓存：同一份库存重复取，文本完全一致
  assert.equal(resident.text(session), text)
  // 整理 agent 的会话不生成常驻块
  assert.equal(resident.text({ id: 'tluo-memory-task-v1-11111111-1111-4111-8111-111111111111' }), '')
})

console.log('[recall:passive]')
function pvMem(id, over = {}) {
  return {
    id,
    domain: 'project',
    domainKey: 'D:\\p',
    content: '正文 ' + id,
    summary: '摘要 ' + id,
    confidence: 0.5,
    validity: 'valid',
    version: 1,
    pinned: false,
    recall: 'passive',
    salience: 0.5,
    mergedInto: null,
    archivedAt: null,
    updatedAt: 1,
    ...over,
  }
}
const pvSession = {
  id: 'session-real',
  header: { cwd: 'D:\\p' },
  snapshotEvents: () => [{ type: 'user/message', data: { content: [{ type: 'text', text: '技术路线 规划' }] } }],
}

await ta('B 通道：只取 passive、按域范围选、分组与举旗标记、排除 A 已注入', () => {
  const list = [
    pvMem('m-owner', { domain: 'owner', domainKey: 'owner', confidence: 0.9 }),
    pvMem('m-proj', { salience: 0.8, confidence: 0.7 }),
    pvMem('m-proj-q', { salience: 0.6, questioned: true, confidence: 0.3 }),
    pvMem('m-task', { domain: 'task', domainKey: 'session-real', salience: 0.7 }),
    pvMem('m-other-ws', { domainKey: 'D:\\other' }),
    pvMem('m-other-task', { domain: 'task', domainKey: 'session-other' }),
    pvMem('m-unlisted', { recall: 'unlisted' }),
    pvMem('m-active', { recall: 'active' }),
    pvMem('m-invalid', { validity: 'invalid' }),
    pvMem('m-stale', { validity: 'stale' }),
    pvMem('m-archived', { archivedAt: 1 }),
    pvMem('m-merged', { mergedInto: 'm-proj' }),
    pvMem('m-team', { domain: 'team', domainKey: 'x' }),
  ]
  const index = makePassive({ store: { allMemories: () => list }, config: {} })
  const text = index.text(pvSession)
  assert.match(text, /## 任务线记忆（本会话相关 · 索引）/)
  assert.match(text, /memory_get\(id\)/)
  for (const id of ['m-owner', 'm-proj', 'm-proj-q', 'm-task']) {
    assert.ok(text.includes('id: ' + id + ' ·'), `${id} 应该在 B 清单里`)
  }
  for (const id of ['m-other-ws', 'm-other-task', 'm-unlisted', 'm-active', 'm-invalid', 'm-stale', 'm-archived', 'm-merged', 'm-team']) {
    assert.ok(!text.includes('id: ' + id + ' ·'), `${id} 不该进 B 清单`)
  }
  // 分组顺序：全局 → 本项目 → 本会话
  assert.ok(text.indexOf('### 全局') >= 0 && text.indexOf('### 全局') < text.indexOf('### 本项目'))
  assert.ok(text.indexOf('### 本项目') < text.indexOf('### 本会话'))
  // 行格式：摘要 + id + 置信度标签
  const pline = text.split('\n').find((l) => l.includes('id: m-proj ·'))
  assert.equal(pline, '- 摘要 m-proj（id: m-proj · 好像正确）')
  // 举旗的带标记、按 salience 正常排序（不降权）
  const qline = text.split('\n').find((l) => l.includes('id: m-proj-q ·'))
  assert.match(qline, /被质疑/)
  assert.ok(text.indexOf('id: m-proj ·') < text.indexOf('id: m-proj-q ·'))
  // 没有条被省略时不写通知
  assert.ok(!text.includes('任务线记忆预算'))
})

await ta('B 通道：超预算整行跳过并写明省略（≤200 字符）；条数上限生效；预算 0 关闭', () => {
  const list = Array.from({ length: 8 }, (_, i) =>
    pvMem('m-' + i, { summary: '一'.repeat(80) + i, confidence: 0.9, salience: 1 - i * 0.05 }),
  )
  const session = { id: 's1', header: { cwd: 'D:\\p' }, snapshotEvents: () => [] }
  // 120 token ≈ 204 字符：装得下 1 条，装不下 8 条
  const idx = makePassive({ store: { allMemories: () => list }, config: { s2PassiveBudgetTokens: 120, s2PassiveMaxEntries: 60 } })
  const text = idx.text(session)
  const notice = text.split('\n').filter((l) => l.startsWith('（任务线记忆预算'))[0]
  assert.ok(notice, '必须有省略通知')
  assert.ok(notice.length <= 200, `通知长度 ${notice.length}`)
  assert.match(notice, /省略 \d+ 条/)
  const lines = text.split('\n').filter((l) => l.startsWith('- '))
  assert.ok(lines.length >= 1 && lines.length < 8, '只装得下部分条目')
  assert.ok(lines[0].includes('id: m-0 ·'), '按 salience 排最前的先装')
  // 条数上限 2
  const idx2 = makePassive({ store: { allMemories: () => list }, config: { s2PassiveMaxEntries: 2 } })
  const text2 = idx2.text(session)
  const lines2 = text2.split('\n').filter((l) => l.startsWith('- '))
  assert.equal(lines2.length, 2)
  assert.match(text2, /省略 6 条/)
  // 预算 0 = 关闭 B 通道
  assert.equal(makePassive({ store: { allMemories: () => list }, config: { s2PassiveBudgetTokens: 0 } }).text(session), '')
  // 没有 passive 条目时不注入
  assert.equal(makePassive({ store: { allMemories: () => [] }, config: {} }).text(session), '')
})

await ta('B 通道：每步重估、按需注入（首份索引 → 仍可见且未变不重注）', () => {
  const store = { list: [pvMem('m-1')], allMemories() { return this.list } }
  const index = makePassive({ store, config: {} })
  const events = []
  const session = { id: 'session-real', header: { cwd: 'D:\\p' }, snapshotEvents: () => events }
  const msgs = collectPassive({ session, index, query: '技术路线' })
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0].role, 'user')
  assert.equal(msgs[0].source.kind, SOURCE_KIND)
  assert.equal(msgs[0].source.form, 'snapshot')
  const first = msgs[0].content[0].text
  assert.match(first, /## 任务线记忆（本会话相关 · 索引）/)
  assert.match(first, /id: m-1 ·/)
  // 注入已落进上下文：换一个 query（排序可能不同）但内容集合没变 → 不重复注入
  events.push({ type: 'user/message', seq: 10, data: { role: 'user', content: [{ type: 'text', text: first }], source: { kind: SOURCE_KIND } } })
  assert.equal(collectPassive({ session, index, query: '完全不同的话题' }).length, 0)
  assert.equal(collectPassive({ session, index, query: '' }).length, 0)
  const task = { id: 'tluo-memory-task-v1-11111111-1111-4111-8111-111111111111', header: { cwd: 'D:\\p' }, snapshotEvents: () => [] }
  assert.equal(collectPassive({ session: task, index }).length, 0)
  const sub = { id: 's-sub', header: { cwd: 'D:\\p', origin: 'subagent' }, snapshotEvents: () => [] }
  assert.equal(collectPassive({ session: sub, index }).length, 0)
})

await ta('B 通道：内容变化追加更新版；被 compaction 遮蔽后重注；清空发作废告知', () => {
  const store = { list: [pvMem('m-1')], allMemories() { return this.list } }
  const index = makePassive({ store, config: {} })
  const events = []
  const session = { id: 'session-real', header: { cwd: 'D:\\p' }, snapshotEvents: () => events }
  const push = (seq, text) => events.push({ type: 'user/message', seq, data: { role: 'user', content: [{ type: 'text', text }], source: { kind: SOURCE_KIND } } })
  push(10, collectPassive({ session, index, query: '' })[0].content[0].text)
  // 新来一条 passive → 追加更新版，声明取代此前索引
  store.list.push(pvMem('m-2'))
  const upd = collectPassive({ session, index, query: '' })
  assert.equal(upd.length, 1)
  assert.match(upd[0].content[0].text, /## 任务线记忆（本会话相关 · 索引 · 更新）/)
  assert.match(upd[0].content[0].text, /取代本会话此前注入的那份/)
  assert.match(upd[0].content[0].text, /id: m-2 ·/)
  push(20, upd[0].content[0].text)
  // 又来一条 → 基于更新版再更新
  store.list.push(pvMem('m-3'))
  const upd2 = collectPassive({ session, index, query: '' })
  assert.match(upd2[0].content[0].text, /索引 · 更新/)
  assert.match(upd2[0].content[0].text, /id: m-3 ·/)
  push(30, upd2[0].content[0].text)
  // 全部降级/移走 → 追加"已清空"告知；只发一次
  store.list.length = 0
  const tomb = collectPassive({ session, index, query: '' })
  assert.equal(tomb.length, 1)
  assert.match(tomb[0].content[0].text, /索引 · 已清空/)
  assert.match(tomb[0].content[0].text, /作废/)
  push(40, tomb[0].content[0].text)
  assert.equal(collectPassive({ session, index, query: '' }).length, 0)
  // 清空后又有新的 passive → 出新索引
  store.list.push(pvMem('m-4'))
  const again = collectPassive({ session, index, query: '' })
  assert.equal(again.length, 1)
  assert.match(again[0].content[0].text, /id: m-4 ·/)
  // 上一条可见的是"已清空"告知 → 没有可取代的索引，发普通头而不是"更新"头
  assert.match(again[0].content[0].text, /^## 任务线记忆（本会话相关 · 索引）\n/)
  push(50, again[0].content[0].text)
  // compaction 遮蔽掉最后一条注入 → 视为从未注入，重发普通头（不是"更新"）
  events.push({ type: 'compaction/summary', seq: 60, data: { shadowedSeqs: [10, 20, 30, 40, 50], shadowedRange: { start: 1, end: 59 } } })
  const back = collectPassive({ session, index, query: '' })
  assert.equal(back.length, 1)
  assert.match(back[0].content[0].text, /^## 任务线记忆（本会话相关 · 索引）\n/)
  assert.ok(!back[0].content[0].text.includes('索引 · 更新'))
})

await ta('B 通道：registerPassive 每一步都重估（step 2 / turn N 也可），保留 decision 字段', async () => {
  const store = { list: [pvMem('m-1')], allMemories() { return this.list } }
  const handlers = {}
  const fakeCtx = { on(evt, fn) { handlers[evt] = fn } }
  registerPassive(fakeCtx, { store, config: {} })
  assert.equal(typeof handlers['agent/pre-step'], 'function')
  const events = []
  const session = { id: 'session-real', header: { cwd: 'D:\\p' }, snapshotEvents: () => events }
  const claimed = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: '技术路线' }] }]
  const decision = { kind: 'enter', messages: claimed, startsRequestSeries: true }
  const next = async () => decision
  const out = await handlers['agent/pre-step']({ agent: { session }, messages: claimed, turn: 1, step: 1 }, next)
  assert.equal(out.messages.length, 2)
  assert.equal(out.startsRequestSeries, true, '必须保留 startsRequestSeries')
  assert.equal(out.messages[1].source.kind, SOURCE_KIND)
  events.push({ type: 'user/message', seq: 10, data: { role: 'user', content: [{ type: 'text', text: out.messages[1].content[0].text }], source: { kind: SOURCE_KIND } } })
  // 同轮 step 2：真实宿主里 decision.messages 为空（没有新领到的用户消息）——没变化 → 不追加
  const nextContinuation = async () => ({ kind: 'enter', messages: [] })
  const step2 = await handlers['agent/pre-step']({ agent: { session }, messages: [], turn: 1, step: 2 }, nextContinuation)
  assert.equal(step2.messages.length, 0)
  // 下一轮 step 1：没变化 → 不追加
  const out3 = await handlers['agent/pre-step']({ agent: { session }, messages: claimed, turn: 2, step: 1 }, next)
  assert.equal(out3.messages.length, 1)
  // 轮中途 S2 写了新的 passive → 下一步（step 3，decision.messages 为空）就能追加更新版
  store.list.push(pvMem('m-2'))
  const out4 = await handlers['agent/pre-step']({ agent: { session }, messages: [], turn: 2, step: 3 }, nextContinuation)
  assert.equal(out4.messages.length, 1)
  assert.match(out4.messages[0].content[0].text, /索引 · 更新/)
  // 空消息步（无步回合）不因注入变成一次请求
  const empty = await handlers['agent/pre-step'](
    { agent: { session }, messages: [], turn: 3, step: 1 },
    async () => ({ kind: 'enter', messages: [], startsRequestSeries: true }),
  )
  assert.equal(empty.messages.length, 0)
  // reject 决策原样返回
  const rej = await handlers['agent/pre-step'](
    { agent: { session }, messages: claimed, turn: 3, step: 1 },
    async () => ({ kind: 'reject' }),
  )
  assert.equal(rej.kind, 'reject')
})


await ta('memory_update 写 salience/recall 有每轮上限，超出拒绝', async () => {
  const store = new Store({ memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable() })
  const m = await store.createMemory({
    domain: 'project',
    domainKey: 'D:\\p',
    content: '一条约定',
    summary: '约定',
    confidence: 0.5,
    validity: 'valid',
    needsReview: false,
    provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 },
    sessionId: 's',
  })
  const state = createState()
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: { s2SalienceMaxWritesPerRun: 1 } })
  const upd = specs.find((s) => s.name === 'memory_update')
  assert.ok(upd)
  const ok = await upd.execute({ memoryId: m.id, salience: 0.9, salienceNote: '跨会话常用', recall: 'active' })
  assert.equal(ok.status, 'updated')
  assert.equal(store.memories.get(m.id).salience, 0.9)
  assert.equal(store.memories.get(m.id).recall, 'active')
  await assert.rejects(() => upd.execute({ memoryId: m.id, salience: 0.1 }), /exhausted/)
})

console.log('[recall:passive v3]')
async function v3store() {
  return new Store({
    memories: new FakeTable(),
    candidates: new FakeTable(),
    progress: new FakeTable(),
    findings: new FakeTable(),
    runs: new FakeTable(),
    s2state: new FakeTable(),
    bplans: new FakeTable(),
    pins: new FakeTable(),
    feedback: new FakeTable(),
    feedbackstats: new FakeTable(),
    reinforce: new FakeTable(),
    forgetlog: new FakeTable(),
    mergeproposals: new FakeTable(),
    splitproposals: new FakeTable(),
  })
}
async function v3mem(store, over = {}) {
  const m = await store.createMemory({
    domain: 'project',
    domainKey: 'D:\\p',
    summary: '摘要',
    content: '正文',
    confidence: 0.6,
    validity: 'valid',
    needsReview: false,
    provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 },
    sessionId: 's',
    ...over,
  })
  return store.memories.get(m.id)
}
const v3sess = (events) => ({ id: 'sess-1', header: { cwd: 'D:\\p' }, snapshotEvents: () => events })

await ta('B v3：idle 名单把 unlisted 临时拉进索引并给全文；过期自动退回；别的会话名单不串', async () => {
  const store = await v3store()
  const a = await v3mem(store, { summary: '路线', content: '先落地索引，再补正文。' })
  const b = await v3mem(store, { summary: '验收口径', content: '验收以会话日志为准。' })
  b.recall = 'passive'
  const index = makePassive({ store, config: {} })
  const events = []
  const session = v3sess(events)
  // 没有名单时：unlisted 的 a 不进；passive 的 b 只在索引、不给全文（salience 0.5、无 query）
  let out = index.preview(session)
  assert.ok(out.text.includes('id: ' + b.id + ' ·'))
  assert.ok(!out.text.includes(a.id))
  assert.equal(out.bodies, 0)
  // idle 写名单：a 进索引并给全文
  await store.upsertBPlanItem('sess-1', { id: a.id, score: 0.9, reason: '接下来要照着做', source: 'idle', ttlTurns: 2, createdAt: 1000 })
  events.push({ type: 'turn/start', time: 2000 }) // since = 1 ≤ 2，有效
  out = index.preview(session)
  assert.ok(out.text.includes('id: ' + a.id + ' ·'), '名单里的 unlisted 记忆应进索引')
  assert.ok(out.bodyIds.includes(a.id), '名单条目应进正文')
  assert.ok(out.text.includes('#### ' + a.id + ' · 路线'))
  assert.ok(out.text.includes('先落地索引，再补正文。'))
  assert.ok(!out.bodyIds.includes(b.id))
  // 别的会话的名单不影响本会话
  await store.upsertBPlanItem('sess-other', { id: b.id, score: 1, reason: '', source: 'idle', ttlTurns: 9, createdAt: 1000 })
  assert.deepEqual(index.preview(session).bodyIds, [a.id])
  // 再过 2 个用户回合：since = 3 > 2 → 过期，a 退回（不在索引也不在正文）
  events.push({ type: 'turn/start', time: 3000 }, { type: 'turn/start', time: 4000 })
  out = index.preview(session)
  assert.ok(!out.text.includes(a.id), '过期的名单条目应退出 B')
  assert.ok(out.text.includes('id: ' + b.id + ' ·'), 'passive 的 b 仍在索引')
})

await ta('B v3：热条目=salience≥0.85 或 相关性≥0.3；正文受剩余预算限制并写进通知', async () => {
  const store = await v3store()
  const hot = await v3mem(store, { summary: '热条目', content: '热条目全文内容'.repeat(30) })
  hot.recall = 'passive'
  hot.salience = 0.9
  const cool = await v3mem(store, { summary: '部署脚本', content: '部署脚本内容与本次提问无关' })
  cool.recall = 'passive'
  cool.salience = 0.5
  const index = makePassive({ store, config: {} })
  const out = index.preview(v3sess([]), '热条目')
  assert.ok(out.bodyIds.includes(hot.id), 'salience 高 / 相关性高的给全文')
  assert.ok(out.text.includes('#### ' + hot.id + ' · 热条目'))
  assert.ok(out.text.includes('热条目全文内容'))
  assert.ok(!out.bodyIds.includes(cool.id), '不热的不给全文')
  // 预算收紧：索引装得下，正文装不下（整条跳过，通知里有正文条数与省略）
  const tight = makePassive({ store, config: { s2PassiveBudgetTokens: 210 } })
  const out2 = tight.preview(v3sess([]), '热条目')
  assert.ok(out2.count >= 1)
  assert.equal(out2.bodies, 0)
  assert.ok(out2.bodyOmitted.includes(hot.id))
  const notice = out2.text.split('\n').find((l) => l.startsWith('（任务线记忆预算'))
  assert.ok(notice && notice.length <= 200)
  assert.match(notice, /索引 \d+ 条/)
  assert.match(notice, /正文 0 条/)
})

await ta('B v3：内容相同但距上次可见注入满 N 轮 → 重发更新版；未满不重发', async () => {
  const store = await v3store()
  const m = await v3mem(store, { summary: '规则', content: '一直有效的规则' })
  m.recall = 'passive'
  const index = makePassive({ store, config: { s2PassiveResendTurns: 2 } })
  const events = []
  const session = v3sess(events)
  const first = collectPassive({ session, index, query: '' })
  assert.equal(first.length, 1)
  events.push({ type: 'user/message', seq: 10, time: 1000, data: { role: 'user', content: [{ type: 'text', text: first[0].content[0].text }], source: { kind: SOURCE_KIND } } })
  events.push({ type: 'turn/start', time: 2000 }) // 1 轮：没到 2
  assert.equal(collectPassive({ session, index, query: '' }).length, 0)
  events.push({ type: 'turn/start', time: 3000 }) // 2 轮：到下限
  const again = collectPassive({ session, index, query: '' })
  assert.equal(again.length, 1)
  assert.match(again[0].content[0].text, /索引 · 更新/)
  events.push({ type: 'user/message', seq: 11, time: 4000, data: { role: 'user', content: [{ type: 'text', text: again[0].content[0].text }], source: { kind: SOURCE_KIND } } })
  assert.equal(collectPassive({ session, index, query: '' }).length, 0, '重发后重新计时')
})

await ta('memory_b_plan：写本会话名单、整份替换 idle 条目并保留 model 条目；坏 id 跳过；超限/无会话拒绝', async () => {
  const store = await v3store()
  const a = await v3mem(store, { summary: 'A' })
  const b = await v3mem(store, { summary: 'B' })
  const state = createState()
  state.sessionIds = ['sess-1']
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: { s2PlanMaxEntries: 2, s2PlanTtlTurns: 7 } })
  const plan = specs.find((s) => s.name === 'memory_b_plan')
  assert.ok(plan)
  const r1 = await plan.execute({ items: [{ memoryId: a.id, score: 0.8, reason: '当前路线' }] })
  assert.equal(r1.count, 1)
  const rec = store.getBPlan('sess-1')
  assert.equal(rec.items.length, 1)
  assert.equal(rec.items[0].id, a.id)
  assert.equal(rec.items[0].source, 'idle')
  assert.equal(rec.items[0].ttlTurns, 7)
  assert.equal(rec.items[0].score, 0.8)
  // 主模型点名的条目保留
  await store.upsertBPlanItem('sess-1', { id: b.id, score: 1, reason: null, source: 'model', ttlTurns: 3, createdAt: 5 })
  const r2 = await plan.execute({ items: [{ memoryId: b.id, score: 0.6 }, { memoryId: 'mem-nope', score: 1 }] })
  assert.equal(r2.count, 1)
  assert.deepEqual(r2.skipped, ['mem-nope'])
  const ids = store.getBPlan('sess-1').items.map((x) => x.source + ':' + x.id).sort()
  assert.deepEqual(ids, ['idle:' + b.id, 'model:' + b.id])
  // 清空
  const r3 = await plan.execute({ items: [] })
  assert.equal(r3.count, 0)
  assert.deepEqual(store.getBPlan('sess-1').items.map((x) => x.source), ['model'])
  // 超限
  await assert.rejects(() => plan.execute({ items: [{ memoryId: a.id }, { memoryId: a.id }, { memoryId: a.id }] }), /too many items/)
  // 不在 idle 运行里
  const state2 = createState()
  const plan2 = buildS2ToolSpecs({ store, state: state2, ctx: {}, config: {} }).find((s) => s.name === 'memory_b_plan')
  await assert.rejects(() => plan2.execute({ items: [] }), /only works in an idle run/)
})

await ta('memory_use（主对话）：点名进本会话名单、TTL 默认 3；越界/失效拒绝；注册在全局召回工具集', async () => {
  const store = await v3store()
  const proj = await v3mem(store, { summary: '本项目约定' })
  const owner = await v3mem(store, { domain: 'owner', domainKey: 'owner', summary: '用户偏好' })
  const other = await v3mem(store, { domainKey: 'D:\\q', summary: '别的工作区' })
  const dead = await v3mem(store, { summary: '作废' })
  dead.validity = 'invalid'
  const specs = buildRecallToolSpecs({ store, state: {}, ctx: {}, config: {} })
  assert.deepEqual(specs.map((s) => s.name).sort(), ['memory_get', 'memory_search', 'memory_use'])
  const use = specs.find((s) => s.name === 'memory_use')
  const exec = { agent: { session: { id: 'sess-1', header: { cwd: 'D:\\p' } } } }
  const r = await use.execute({ memoryId: proj.id, reason: '接下来要用' }, exec)
  assert.equal(r.turns, 3)
  const items = store.getBPlan('sess-1').items
  assert.equal(items.length, 1)
  assert.equal(items[0].id, proj.id)
  assert.equal(items[0].source, 'model')
  assert.equal(items[0].score, 1)
  assert.equal(items[0].ttlTurns, 3)
  // 同一条再点名：覆盖不重复
  await use.execute({ memoryId: proj.id, turns: 50 }, exec)
  assert.equal(store.getBPlan('sess-1').items.length, 1)
  assert.equal(store.getBPlan('sess-1').items[0].ttlTurns, 20, 'turns 上限 20')
  // owner 在范围内
  await use.execute({ memoryId: owner.id }, exec)
  assert.equal(store.getBPlan('sess-1').items.length, 2)
  await assert.rejects(() => use.execute({ memoryId: other.id }, exec), /outside this session's B scope/)
  await assert.rejects(() => use.execute({ memoryId: dead.id }, exec), /is invalid/)
  await assert.rejects(() => use.execute({ memoryId: 'mem-nope' }, exec), /memory not found/)
  // 没有会话报错
  await assert.rejects(() => use.execute({ memoryId: proj.id }), /needs an active session/)
})

console.log('[pinned / feedback]')

await ta('⑥ pinned API：人工文本按会话→工作区→全局解析、作用域键归一化、整条更新保留 createdAt、校验与删除', async () => {
  const store = await v3store()
  const api = createPinnedApi({ store })
  assert.deepEqual(PIN_SCOPES, ['global', 'workspace', 'session'])
  assert.equal(normalizeScopeKey('workspace', 'D:\\P\\'), 'd:\\p')
  const g = await api.set({ scope: 'global', scopeKey: 'ignored', content: '  全局规则  ' })
  assert.equal(g.content, '全局规则')
  assert.equal(g.scopeKey, '')
  const w1 = await api.set({ scope: 'workspace', scopeKey: 'D:\\p\\', content: '工作区规则' })
  const w2 = await api.set({ scope: 'workspace', scopeKey: 'D:\\q', content: '别区规则' })
  const s1 = await api.set({ scope: 'session', scopeKey: 'sess-a', content: '会话规则' })
  const s2 = await api.set({ scope: 'session', scopeKey: 'sess-b', content: '别的会话规则' })
  assert.equal(store.listPins().length, 5)
  assert.deepEqual(api.resolve({ sessionId: 'sess-a', cwd: 'D:\\P' }).map((p) => p.id), [s1.id, w1.id, g.id])
  assert.deepEqual(api.resolve({ sessionId: '', cwd: 'D:\\p' }).map((p) => p.id), [w1.id, g.id])
  assert.deepEqual(api.resolve({ sessionId: 'sess-a', cwd: '' }).map((p) => p.id), [s1.id, g.id])
  assert.deepEqual(api.list({ scope: 'workspace', scopeKey: 'D:\\P' }).map((p) => p.id), [w1.id])
  assert.equal(api.list({ scope: 'workspace' }).length, 2)
  const upd = await api.set({ id: g.id, scope: 'global', scopeKey: '', content: '全局规则 v2' })
  assert.equal(upd.createdAt, g.createdAt)
  assert.equal(upd.content, '全局规则 v2')
  assert.equal(store.getPin(g.id).content, '全局规则 v2')
  assert.equal(await api.remove(w2.id), true)
  assert.equal(await api.remove(w2.id), false)
  assert.equal(store.getPin(w2.id), null)
  await assert.rejects(() => api.set({ scope: 'team', content: 'x' }), /scope must be one of/)
  await assert.rejects(() => api.set({ scope: 'global', content: '   ' }), /pinned content is required/)
  await assert.rejects(() => api.set({ scope: 'global', content: 'x'.repeat(LIMITS.pinnedChars + 1) }), /too long/)
  await assert.rejects(() => api.set({ scope: 'workspace', scopeKey: '  ', content: 'x' }), /scopeKey is required/)
  await assert.rejects(() => api.set({ id: 'nope', scope: 'global', content: 'x' }), /pinned item not found/)
})

await ta('⑥ owner 人工普通记忆（未显式置顶）：入 memories、origin=owner、不写 pins，默认进普通链路，可改可过滤', async () => {
  const store = await v3store()
  const api = createManualMemoryApi({ store })
  const g = await api.save({ scope: 'global', content: '  我的全局偏好：回答先说结论  ', keywords: ['偏好'] })
  assert.equal(g.origin, 'owner')
  assert.equal(g.domain, 'owner')
  assert.equal(g.domainKey, '')
  assert.equal(g.recall, 'unlisted')
  assert.equal(g.salience, 0.5)
  assert.equal(g.confidence, 0.6)
  assert.equal(g.validity, 'valid')
  assert.equal(g.summary, '我的全局偏好：回答先说结论')
  assert.deepEqual(g.keywords, ['偏好'])
  assert.equal(store.listPins().length, 0)

  const raw = await api.save({ scope: 'session', scopeKey: ' sess-a ', content: '我会话里的偏好', confidence: 0.9 })
  assert.equal(raw.domain, 'task')
  assert.equal(raw.domainKey, 'sess-a')
  const w = await api.save({ scope: 'workspace', scopeKey: 'D:\\P\\', content: '工作区项目约定', summary: '自定义摘要' })
  assert.equal(w.domain, 'project')
  assert.equal(w.domainKey, 'd:\\p')
  assert.equal(w.summary, '自定义摘要')

  assert.equal(api.list().length, 3)
  assert.deepEqual(api.list({ scope: 'global' }).map((m) => m.id), [g.id])
  assert.deepEqual(api.list({ scope: 'workspace', scopeKey: 'D:\\p' }).map((m) => m.id), [w.id])
  assert.equal(api.list({ scope: 'session', scopeKey: 'sess-a' }).length, 1)
  assert.equal(api.get(g.id).content, '我的全局偏好：回答先说结论')

  // 普通人工记忆照常参与 C 检索（无按 origin 排除）
  const hits = await buildRecallToolSpecs({ store, state: {}, config: {}, ctx: {} })
    .find((s) => s.name === 'memory_search').execute({ query: '全局偏好' }, {})
  assert.ok(hits.total >= 1)

  // 修改：内容默认摘要跟随、版本递增、指纹更新；也可改作用域与其它字段
  const upd = await api.save({ id: g.id, content: '回答先给结论，再列证据和风险' })
  assert.equal(upd.content, '回答先给结论，再列证据和风险')
  assert.equal(upd.summary, '回答先给结论，再列证据和风险')
  assert.equal(upd.version, g.version + 1)
  assert.equal(upd.fingerprint, fingerprintOf(upd.content))
  assert.equal(upd.origin, 'owner')
  const moved = await api.save({ id: w.id, scope: 'session', scopeKey: 'sess-b', summary: '改摘要', keywords: ['k2'], confidence: 0.7 })
  assert.equal(moved.domain, 'task')
  assert.equal(moved.domainKey, 'sess-b')
  assert.equal(moved.summary, '改摘要')
  assert.deepEqual(moved.keywords, ['k2'])
  assert.equal(moved.confidence, 0.7)

  // 只认本接口建的人工记忆；非 owner 不可经本接口改或删读
  const derived = await store.createMemory({ domain: 'project', domainKey: 'd:\\p', content: '整理流程写的普通记忆', summary: '整理流程写的普通记忆', confidence: 0.6, validity: 'valid', needsReview: false, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 } })
  assert.equal(derived.origin, 'derived')
  assert.equal(api.get(derived.id), null)
  assert.equal(api.list().length, 3)
  await assert.rejects(() => api.save({ id: derived.id, content: 'x' }), /owner manual memory not found/)
  await assert.rejects(() => api.save({ id: 'nope', content: 'x' }), /owner manual memory not found/)
  await assert.rejects(() => api.save({ scope: 'team', content: 'x' }), /scope must be one of/)
  await assert.rejects(() => api.save({ scope: 'workspace', scopeKey: ' ', content: 'x' }), /scopeKey is required/)
  await assert.rejects(() => api.save({ scope: 'global', content: '   ' }), /content is required/)
  await assert.rejects(() => api.save({ scope: 'global', content: 'x'.repeat(LIMITS.contentChars + 1) }), /content too long/)
  await assert.rejects(() => api.save({ scope: 'global', content: 'x', keywords: 'k' }), /keywords must be an array/)
  await assert.rejects(() => api.save({ scope: 'global', content: 'x', confidence: 1.5 }), /confidence must be a number/)
  await assert.rejects(() => api.save({ id: g.id, scopeKey: 'sess' }), /scope is required/)
  assert.equal(store.listPins().length, 0)
})

await ta('⑥ 使用事实存储：曝光按会话×记忆累计、读/点名/判定逐次、过期折叠累计终身统计并只删旧行', async () => {
  const store = await v3store()
  const mA = await v3mem(store, { summary: 'A 摘要', content: 'A 正文' })
  const mB = await v3mem(store, { summary: 'B 摘要', content: 'B 正文' })
  const idA = mA.id
  const idB = mB.id
  assert.equal(await store.recordExposure('', [idA]), 0)
  assert.equal(await store.recordExposure('s', ['missing-memory']), 0, '不存在的记忆不写曝光')
  assert.equal(await store.recordFeedbackEvent({ sessionId: 's', memoryId: 'missing-memory', kind: 'read' }), null)
  assert.notEqual(await store.recordFeedbackEvent({ sessionId: 's', memoryId: idA, kind: 'read' }), null)
  assert.equal(await store.recordFeedbackEvent({}), null)
  // 曝光去重 + 累计
  assert.equal(await store.recordExposure('s-old', [idA, idA, idB]), 2)
  assert.equal(await store.recordExposure('s-old', [idA, idB]), 2)
  const expA = store.feedback.get('exp:s-old:' + idA)
  assert.equal(expA.count, 2)
  assert.equal(expA.kind, 'exposed')
  assert.equal(expA.source, 'program')
  // 活跃事件（不过期）
  await store.recordExposure('s1', [idA])
  await store.recordFeedbackEvent({ sessionId: 's1', memoryId: idA, kind: 'judged', source: 'idle', score: 0.9, note: '帮上忙' })
  // 旧事件
  for (const args of [
    { sessionId: 's-old', memoryId: idA, kind: 'read' },
    { sessionId: 's-old', memoryId: idA, kind: 'read' },
    { sessionId: 's-old', memoryId: idA, kind: 'picked' },
    { sessionId: 's-old', memoryId: idA, kind: 'judged', source: 'idle', score: 0.7, note: '有用' },
    { sessionId: 's-old', memoryId: idA, kind: 'judged', source: 'idle', score: null, note: '判断不了' },
    { sessionId: 's-old', memoryId: idB, kind: 'judged', source: 'idle', score: 0.2, note: '没帮上' },
  ]) {
    const rec = await store.recordFeedbackEvent(args)
    assert.equal(rec.score, args.kind === 'judged' && typeof args.score === 'number' ? args.score : null)
  }
  // 预置一条终身统计，验证折叠是累加而不是覆盖
  await store.feedbackstats.put(idA, {
    memoryId: idA,
    exposedCount: 1,
    readCount: 0,
    pickedCount: 0,
    judgedCount: 0,
    unknownCount: 0,
    usefulnessSum: 0,
    usefulnessCount: 0,
    updatedAt: 1,
  })
  const old = Date.now() - 40 * 864e5
  for (const row of store.feedback.m.values()) {
    if (row.sessionId === 's-old') {
      row.createdAt = old
      row.updatedAt = old
    }
  }
  const before = [...store.feedback.m.values()].length
  const folded = await store.foldFeedback({ retentionMs: 30 * 864e5 })
  assert.deepEqual(folded, { folded: 8, memories: 2 })
  const left = [...store.feedback.m.values()]
  assert.equal(left.length, before - 8)
  assert.ok(left.every((r) => r.sessionId === 's1' || r.sessionId === 's'), '只删过期行，活跃行保留')
  assert.ok(left.some((r) => r.sessionId === 's1'))
  const a = store.feedbackstats.get(idA)
  assert.equal(a.exposedCount, 3)
  assert.equal(a.readCount, 2)
  assert.equal(a.pickedCount, 1)
  assert.equal(a.judgedCount, 2)
  assert.equal(a.unknownCount, 1)
  assert.equal(a.usefulnessCount, 1)
  assert.ok(Math.abs(a.usefulnessSum - 0.7) < 1e-9)
  const b = store.feedbackstats.get(idB)
  assert.equal(b.exposedCount, 2)
  assert.equal(b.judgedCount, 1)
  assert.equal(b.usefulnessCount, 1)
  assert.ok(Math.abs(b.usefulnessSum - 0.2) < 1e-9)
  assert.deepEqual(await store.foldFeedback({ retentionMs: 30 * 864e5 }), { folded: 0, memories: 0 })
})

await ta('⑥ idle 只有 memory_feedback；记 0–1 分与判断不了；memory_search/get/use 自动记 read/picked', async () => {
  const store = await v3store()
  const mA = await v3mem(store, { summary: '架构约定摘要', content: '架构约定正文，部署流程。' })
  assert.ok(ROLES.find((r) => r.id === 'idle').tools.includes('memory_feedback'))
  assert.ok(ROLES.find((r) => r.id === 'idle').tools.includes('memory_b_plan'))
  assert.ok(!ROLES.find((r) => r.id === 'backlog').tools.includes('memory_feedback'))
  assert.ok(!ROLES.find((r) => r.id === 'timer').tools.includes('memory_feedback'))
  const state = createState()
  state.sessionIds = ['sess-1']
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const fb = specs.find((s) => s.name === 'memory_feedback')
  assert.ok(fb)
  // 审计修复：没有本会话使用事实的判定一律拒绝（凭空判定）
  await assert.rejects(
    () => fb.execute({ memoryId: mA.id, score: 0.7, note: '凭空判定' }),
    /no usage fact/,
  )
  const mB = await v3mem(store, { summary: '另一条', content: '另一条正文，用来测会话隔离。' })
  await store.recordFeedbackEvent({ sessionId: 'sess-other', memoryId: mB.id, kind: 'read', source: 'program' })
  await assert.rejects(() => fb.execute({ memoryId: mB.id, score: 0.5 }), /no usage fact/, '别的会话的使用事实不算')
  // 本会话真实使用事实（read）背书后可以判定
  await store.recordFeedbackEvent({ sessionId: 'sess-1', memoryId: mA.id, kind: 'read', source: 'program' })
  const r = await fb.execute({ memoryId: mA.id, score: 0.7, note: '引用了第 2 轮约定' })
  assert.deepEqual(r, { memoryId: mA.id, recorded: true, unknown: false, score: 0.7 })
  let rows = [...store.feedback.m.values()].filter((x) => x.kind === 'judged')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'fbj:sess-1:' + mA.id, '同会话×同记忆用稳定键持久去重')
  assert.equal(rows[0].source, 'idle')
  assert.equal(rows[0].sessionId, 'sess-1')
  assert.equal(rows[0].score, 0.7)
  assert.equal(rows[0].note, '引用了第 2 轮约定')
  // 重复调用只更新同一行，不新增行、不重复计数（同一轮/同会话）
  const u = await fb.execute({ memoryId: mA.id, note: '会话太短判断不了' })
  assert.equal(u.unknown, true)
  assert.equal(u.score, 0)
  rows = [...store.feedback.m.values()].filter((x) => x.kind === 'judged' && x.note === '会话太短判断不了')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].score, null, '判断不了=score 为 null，不是 0 分')
  const allJudged = [...store.feedback.m.values()].filter((x) => x.kind === 'judged')
  assert.equal(allJudged.length, 1, '同一记忆同一会话的判定只有一行')
  assert.equal(allJudged[0].count, 1, '重复判定不累计 count')
  await assert.rejects(() => fb.execute({ memoryId: mA.id, score: 1.5 }), /score must be a number 0–1/)
  await assert.rejects(() => fb.execute({ memoryId: 'm-nope', score: 0.5 }), /memory not found/)
  // 新的真实使用事实到来后，再判一次仍是同一行
  await store.recordFeedbackEvent({ sessionId: 'sess-1', memoryId: mA.id, kind: 'picked', source: 'program' })
  const r2 = await fb.execute({ memoryId: mA.id, score: 0.9, note: '重新判' })
  assert.equal(r2.score, 0.9)
  assert.equal([...store.feedback.m.values()].filter((x) => x.kind === 'judged').length, 1)
  assert.equal(store.feedback.get('fbj:sess-1:' + mA.id).score, 0.9)
  // 主对话工具记 read / picked（程序来源）
  const recall = buildRecallToolSpecs({ store, state: {}, ctx: {}, config: {} })
  const exec = { agent: { session: { id: 'sess-main', header: { cwd: 'D:\\p' } } } }
  await recall.find((s) => s.name === 'memory_search').execute({ query: '架构约定' }, exec)
  await recall.find((s) => s.name === 'memory_get').execute({ memoryId: mA.id }, exec)
  await recall.find((s) => s.name === 'memory_use').execute({ memoryId: mA.id, turns: 2 }, exec)
  rows = [...store.feedback.m.values()]
  const reads = rows.filter((x) => x.kind === 'read')
  assert.ok(reads.some((x) => x.memoryId === mA.id && x.source === 'program' && x.sessionId === 'sess-main'))
  assert.ok(reads.filter((x) => x.memoryId === mA.id && x.sessionId === 'sess-main').length >= 2)
  assert.ok(rows.some((x) => x.kind === 'picked' && x.memoryId === mA.id && x.sessionId === 'sess-main' && x.source === 'program'))
  // 无会话的 idle run 拒绝
  const fbNo = buildS2ToolSpecs({ store, state: createState(), ctx: {}, config: {} }).find((s) => s.name === 'memory_feedback')
  await assert.rejects(() => fbNo.execute({ memoryId: mA.id }), /only works in an idle run/)
})

await ta('⑥ 材料：pinned 块按角色/会话/工作区生效并提示预算；使用事实块渲染曝光/命中/点名/判定与判断不了', async () => {
  const store = await v3store()
  const mA = await v3mem(store, { summary: '架构约定' })
  const mB = await v3mem(store, { summary: '背景资料' })
  const pins = [
    { id: 'g1', scope: 'global', scopeKey: '', content: '全局规则', createdAt: 1, updatedAt: 1 },
    { id: 'w1', scope: 'workspace', scopeKey: 'd:\\p', content: '工作区规则', createdAt: 1, updatedAt: 1 },
    { id: 'w2', scope: 'workspace', scopeKey: 'd:\\q', content: '别区规则', createdAt: 1, updatedAt: 1 },
    { id: 's1', scope: 'session', scopeKey: 'sess-a', content: '会话规则', createdAt: 1, updatedAt: 1 },
  ]
  store.listPins = () => pins
  const cfg = { s2ResidentBudgetTokens: 100 }
  const idle = pinnedBlock(store, cfg, { role: 'idle', sessionId: 'sess-a', cwd: 'D:\\P' })
  assert.match(idle, /## 常驻层 pinned 人工记忆/)
  assert.ok(idle.includes('id: s1；') && idle.includes('id: w1；') && idle.includes('id: g1；'))
  assert.ok(!idle.includes('id: w2；'))
  assert.ok(idle.indexOf('id: s1；') < idle.indexOf('id: w1；') && idle.indexOf('id: w1；') < idle.indexOf('id: g1；'))
  assert.match(idle, /本范围适用 pinned 3 条/)
  const backlog = pinnedBlock(store, cfg, { role: 'backlog', cwd: 'D:\\p' })
  assert.ok(backlog.includes('id: w1；') && backlog.includes('id: g1；') && !backlog.includes('id: s1；'))
  assert.match(backlog, /本范围适用 pinned 2 条/)
  const timer = pinnedBlock(store, cfg, { role: 'timer' })
  assert.ok(timer.includes('id: g1；') && !timer.includes('id: w1；') && !timer.includes('id: s1；'))
  assert.match(timer, /另有工作区级 2 条、会话级 1 条/)
  assert.equal(pinnedBlock({ listPins: () => [] }, cfg, { role: 'idle' }), '')
  // usageBlock
  assert.match(usageBlock(store, 's-use'), /没有程序记录的使用事实/)
  await store.recordExposure('s-use', [mA.id])
  await store.recordExposure('s-use', [mA.id])
  await store.recordExposure('s-use', [mB.id])
  await store.recordFeedbackEvent({ sessionId: 's-use', memoryId: mA.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's-use', memoryId: mA.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's-use', memoryId: mA.id, kind: 'picked' })
  await store.recordFeedbackEvent({ sessionId: 's-use', memoryId: mA.id, kind: 'judged', source: 'idle', score: 0.7, note: '第 2 轮引用了架构边界' })
  await store.recordFeedbackEvent({ sessionId: 's-use', memoryId: mB.id, kind: 'judged', source: 'idle', score: null, note: '会话里没有体现' })
  const usage = usageBlock(store, 's-use')
  assert.match(usage, /## 本会话使用事实/)
  assert.ok(usage.includes(`${mA.id} 「架构约定」 · 曝光 2 · 检索命中 2 · 点名正文 1 · 已判定 1 次`))
  assert.ok(usage.includes('最近判定：0.7（帮上忙） · 依据：第 2 轮引用了架构边界 · 来源：idle'))
  assert.ok(usage.includes(`${mB.id} 「背景资料」 · 曝光 1 · 检索命中 0 · 点名正文 0 · 已判定 1 次`))
  assert.ok(usage.includes('最近判定：判断不了 · 依据：会话里没有体现 · 来源：idle'))
  // idle 材料把它们都装进去（pinned 块 + 使用事实 + 候选料 + 记忆库）
  const role = ROLES.find((r) => r.id === 'idle')
  const mat = await buildMaterial({ ctx: {}, store, config: {}, role, task: { sessionIds: ['s-use'], cwd: 'D:\\p' } })
  assert.ok(mat.includes('## 常驻层 pinned 人工记忆（最高优先；owner 在设置面板管理，S2 只读不写）'))
  assert.ok(mat.includes(`- ${mA.id} 「架构约定」 · 曝光 2 · 检索命中 2 · 点名正文 1 · 已判定 1 次`))
  assert.ok(mat.includes('## 会话候选料 s-use'))
  assert.ok(mat.includes('## 记忆库'))
})

console.log('[reinforce ⑦]')

await ta('⑦ 规则：正负向积分公式与锚点、使用量 U=read+2×picked', () => {
  assert.equal(REINFORCE_RULES.step, 0.05)
  assert.equal(creditOfScore(1), 0.05)
  assert.equal(creditOfScore(0.7), 0.035)
  assert.equal(creditOfScore(0.5), 0.025)
  assert.equal(creditOfScore(0.49), 0)
  assert.equal(creditOfScore(null), 0)
  assert.equal(creditOfScore(undefined), 0)
  assert.equal(penaltyOfScore(0.3), 0.035)
  assert.equal(penaltyOfScore(0), 0.05)
  assert.equal(penaltyOfScore(0.4), 0.03)
  assert.equal(penaltyOfScore(0.5), 0)
  assert.equal(penaltyOfScore(0.9), 0)
  assert.equal(penaltyOfScore(null), 0)
  assert.equal(usageOf({ readCount: 2, pickedCount: 1 }), 4)
  assert.equal(usageOf({ read: 1, picked: 3 }), 7)
  assert.equal(usageOf({}), 0)
})

await ta('⑦ 存储：foldFeedback 累计正/负向积分与最低分，aggregate 合并终身统计与活跃行', async () => {
  const store = await v3store()
  const A = await v3mem(store, { summary: '有帮助的约定', salience: 0.5 })
  await store.recordExposure('s-old', [A.id])
  await store.recordFeedbackEvent({ sessionId: 's-old', memoryId: A.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's-old', memoryId: A.id, kind: 'picked' })
  await store.recordFeedbackEvent({ sessionId: 's-old', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.8 })
  await store.recordFeedbackEvent({ sessionId: 's-old', memoryId: A.id, kind: 'judged', source: 'idle', score: 0 })
  await store.recordFeedbackEvent({ sessionId: 's-old', memoryId: A.id, kind: 'judged', source: 'idle', score: null })
  const old = Date.now() - 40 * 864e5
  for (const row of store.feedback.m.values()) {
    row.createdAt = old
    row.updatedAt = old
  }
  assert.deepEqual(await store.foldFeedback({ retentionMs: 30 * 864e5 }), { folded: 6, memories: 1 })
  const fs = store.feedbackstats.get(A.id)
  assert.equal(fs.judgedCount, 3)
  assert.equal(fs.unknownCount, 1)
  assert.equal(fs.usefulnessCount, 2)
  assert.equal(fs.positiveCount, 1)
  assert.equal(fs.positiveCredit, 0.04)
  assert.equal(fs.negativeCount, 1)
  assert.equal(fs.negativeScoreSum, 0)
  assert.equal(fs.negativePenalty, 0.05)
  assert.equal(fs.zeroCount, 1)
  assert.equal(fs.minScore, 0)
  assert.equal(fs.readCount, 1)
  assert.equal(fs.pickedCount, 1)
  assert.equal(fs.exposedCount, 1)
  // 折叠之后活跃行：一条正向 0.7 + 两条 read；aggregate 把两边相加
  await store.recordFeedbackEvent({ sessionId: 's1', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.7 })
  await store.recordFeedbackEvent({ sessionId: 's1', memoryId: A.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's1', memoryId: A.id, kind: 'read' })
  const agg = aggregateFeedbackStats(store)
  const a = agg.get(A.id)
  assert.equal(a.judged, 4)
  assert.equal(a.unknown, 1)
  assert.equal(a.positiveCount, 2)
  assert.equal(a.positiveCredit, 0.075)
  assert.equal(a.negativeCount, 1)
  assert.equal(a.negativePenalty, 0.05)
  assert.equal(a.zeroCount, 1)
  assert.equal(a.minScore, 0)
  assert.equal(a.read, 3)
  assert.equal(a.picked, 1)
  assert.equal(a.exposed, 1)
  assert.equal(usageOf(a), 5)
  // 无表容错：runReinforce 直接返回零
  const empty = await runReinforce({ store: {} })
  assert.equal(empty.changed, 0)
  assert.equal(reinforceSummaryLine(empty), '')
})

await ta('⑦ runReinforce：按终身累计差额双向调 salience（不动 confidence）、幂等、clamp 上下限', async () => {
  const store = await v3store()
  const A = await v3mem(store, { salience: 0.5, confidence: 0.6 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.8 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.7 })
  let r = await runReinforce({ store, now: 1000 })
  assert.equal(r.total, 1)
  assert.equal(r.changed, 1)
  assert.equal(r.applied, 1)
  assert.deepEqual(r.changedIds, [A.id])
  let cur = store.memories.get(A.id)
  assert.equal(cur.salience, 0.575)
  assert.equal(cur.confidence, 0.6, '⑦ 不动 confidence')
  assert.equal(cur.recall ?? 'unlisted', 'unlisted')
  let lg = store.getReinforce(A.id)
  assert.equal(lg.positiveApplied, 0.075)
  assert.equal(lg.negativeApplied, 0)
  assert.equal(lg.lastDelta, 0.075)
  assert.equal(lg.lastAppliedAt, 1000)
  // 第二轮：没有新证据 → 完全幂等（不改 salience/version）
  const v1 = cur.version
  r = await runReinforce({ store, now: 2000 })
  assert.equal(r.changed, 0)
  assert.equal(r.applied, 0)
  assert.equal(store.memories.get(A.id).version, v1)
  assert.equal(store.memories.get(A.id).salience, 0.575)
  // 负向 0.3：−0.05×(1−0.3)=−0.035
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.3 })
  r = await runReinforce({ store, now: 3000 })
  cur = store.memories.get(A.id)
  assert.equal(cur.salience, 0.54)
  assert.equal(cur.confidence, 0.6)
  lg = store.getReinforce(A.id)
  assert.equal(lg.positiveApplied, 0.075)
  assert.equal(lg.negativeApplied, 0.035)
  assert.equal(lg.lastDelta, -0.035)
  // 判断不了（null）不加不减；再记 0.5 → +0.025
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: null })
  r = await runReinforce({ store, now: 4000 })
  assert.equal(store.memories.get(A.id).salience, 0.54)
  assert.equal(r.changed, 0)
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.5 })
  r = await runReinforce({ store, now: 5000 })
  assert.equal(store.memories.get(A.id).salience, 0.565)
  // 上限 0.95：B 从 0.93 开始，一条 1.0 得 +0.05 → 0.95（lastDelta 0.02），台账记满 0.05；
  // 再一条 1.0 → 台账推进到 0.10 但 salience 不动、version 不加；之后不再重算。
  const B = await v3mem(store, { salience: 0.93, recall: 'passive' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'judged', source: 'idle', score: 1 })
  r = await runReinforce({ store, now: 6000 })
  assert.equal(r.changed, 1)
  assert.equal(store.memories.get(B.id).salience, 0.95)
  assert.equal(store.getReinforce(B.id).lastDelta, 0.02)
  assert.equal(store.getReinforce(B.id).positiveApplied, 0.05)
  const bv = store.memories.get(B.id).version
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'judged', source: 'idle', score: 1 })
  r = await runReinforce({ store, now: 7000 })
  assert.equal(store.memories.get(B.id).salience, 0.95)
  assert.equal(store.memories.get(B.id).version, bv, '到上限后不改 version')
  assert.equal(store.getReinforce(B.id).positiveApplied, 0.1)
  assert.equal(store.getReinforce(B.id).lastDelta, 0)
  r = await runReinforce({ store, now: 8000 })
  assert.equal(r.changed, 0)
  assert.equal(r.applied, 0)
  // 下限 0.05：C 从 0.08 开始，一条 0 分 −0.05 → 0.05（lastDelta −0.03），台账记满 0.05；被自动举旗
  const C = await v3mem(store, { salience: 0.08, recall: 'passive' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'judged', source: 'idle', score: 0 })
  r = await runReinforce({ store, now: 9000 })
  assert.equal(store.memories.get(C.id).salience, 0.05)
  assert.equal(store.memories.get(C.id).questioned, true)
  assert.equal(store.getReinforce(C.id).lastDelta, -0.03)
  assert.equal(store.getReinforce(C.id).negativeApplied, 0.05)
  const cv = store.memories.get(C.id).version
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'judged', source: 'idle', score: 0 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'judged', source: 'idle', score: 0.1 })
  r = await runReinforce({ store, now: 10000 })
  assert.equal(store.memories.get(C.id).salience, 0.05)
  assert.equal(store.memories.get(C.id).version, cv, '到下限后不改 version')
  assert.equal(store.getReinforce(C.id).negativeApplied, 0.145)
  assert.equal(store.getReinforce(C.id).lastDelta, 0)
})

await ta('⑦ 自动举旗：一次 0 分或 ≥2 次负向且均值≤0.3；只挂 questioned 不改 validity；不重复改写，摘旗后补正向、有新负向证据才再举', async () => {
  const store = await v3store()
  const A = await v3mem(store, { salience: 0.5, confidence: 0.6 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.8 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.7 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0 })
  let r = await runReinforce({ store, now: 1000 })
  let cur = store.memories.get(A.id)
  assert.equal(r.flagged, 1)
  assert.deepEqual(r.flaggedIds, [A.id])
  assert.equal(cur.questioned, true)
  assert.equal(cur.validity, 'valid', '只举旗，不改 validity')
  assert.equal(cur.confidence, 0.6, '举旗不动 confidence')
  assert.equal(cur.questionedBy, 'reinforce')
  assert.match(cur.questionedNote, /score=0（反作用）/)
  assert.equal(cur.salience, 0.45, '新举旗本轮跳过正向加分，负向 −0.05 照常')
  assert.equal(store.getReinforce(A.id).positiveApplied, 0, '被举旗时正向积分挂起')
  assert.equal(store.getReinforce(A.id).negativeApplied, 0.05)
  assert.equal(store.getReinforce(A.id).flaggedZeroCount, 1)
  const flaggedVersion = cur.version
  // 第二轮：已举旗 → 不重复改写、不加分；负向无新增
  r = await runReinforce({ store, now: 2000 })
  assert.equal(r.flagged, 0)
  cur = store.memories.get(A.id)
  assert.equal(cur.version, flaggedVersion)
  assert.equal(cur.salience, 0.45)
  assert.equal(cur.questionedNote, store.memories.get(A.id).questionedNote)
  // 摘旗（人/复核确认）→ 下一轮补发挂起的正向积分（+0.075），且旧 0 分证据不会再把它举回去
  store.memories.m.set(A.id, { ...cur, questioned: false, questionedBy: null, questionedNote: null, questionedAt: null })
  r = await runReinforce({ store, now: 3000 })
  assert.equal(r.flagged, 0, '摘旗后旧证据不重复举旗')
  cur = store.memories.get(A.id)
  assert.equal(cur.questioned, false)
  assert.equal(cur.salience, 0.525)
  assert.equal(store.getReinforce(A.id).positiveApplied, 0.075)
  // 摘旗后又出现新的 0 分 → 重新举旗；已有正向积分不再重发，新增负向 −0.05
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0 })
  r = await runReinforce({ store, now: 4000 })
  assert.equal(r.flagged, 1)
  cur = store.memories.get(A.id)
  assert.equal(cur.questioned, true)
  assert.equal(cur.salience, 0.475)
  assert.equal(store.getReinforce(A.id).positiveApplied, 0.075)
  assert.equal(store.getReinforce(A.id).flaggedZeroCount, 2)
  // B：两次 0.3，均值 0.3 → 举旗；各 −0.035 → 0.43
  const B = await v3mem(store, { salience: 0.5 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'judged', source: 'idle', score: 0.3 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'judged', source: 'idle', score: 0.3 })
  r = await runReinforce({ store, now: 5000 })
  const b = store.memories.get(B.id)
  assert.equal(b.questioned, true)
  assert.match(b.questionedNote, /负向判定 2 次，均值 0\.3/)
  assert.equal(b.salience, 0.43)
  // C：两次 0.4，均值 0.4 > 0.3 → 不举旗，只扣分 −0.03×2=0.06
  const C = await v3mem(store, { salience: 0.5 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'judged', source: 'idle', score: 0.4 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'judged', source: 'idle', score: 0.4 })
  // D：一次 0.2 + 一次 null → 只有 1 次负向，不满足 ≥2；−0.04
  const D = await v3mem(store, { salience: 0.5 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: D.id, kind: 'judged', source: 'idle', score: 0.2 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: D.id, kind: 'judged', source: 'idle', score: null })
  r = await runReinforce({ store, now: 6000 })
  assert.equal(r.flagged, 0)
  assert.equal(store.memories.get(C.id).questioned, false)
  assert.equal(store.memories.get(C.id).salience, 0.44)
  assert.equal(store.memories.get(D.id).questioned, false)
  assert.equal(store.memories.get(D.id).salience, 0.46)
})

await ta('⑦ 自动晋升：仅 unlisted→passive，需正向≥2、U≥3、salience≥0.55、valid、未举旗、域允许；被举旗不加分不晋升', async () => {
  const store = await v3store()
  const A = await v3mem(store, { salience: 0.5, recall: 'unlisted' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.7 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.7 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'picked' })
  let r = await runReinforce({ store, now: 1000 })
  assert.equal(r.promoted, 1)
  assert.deepEqual(r.promotedIds, [A.id])
  assert.equal(store.memories.get(A.id).salience, 0.57)
  assert.equal(store.memories.get(A.id).recall, 'passive')
  // 已经是 passive 的条目不会再被程序升级成 active；重复跑不重复计 promoted
  r = await runReinforce({ store, now: 2000 })
  assert.equal(r.promoted, 0)
  assert.equal(store.memories.get(A.id).recall, 'passive')
  // B：条件齐备但已被举旗（人工）→ 正向挂起、不晋升、不改旗
  const B = await v3mem(store, { salience: 0.5, recall: 'unlisted' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'judged', source: 'idle', score: 0.9 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'judged', source: 'idle', score: 0.9 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: B.id, kind: 'read' })
  await store.questionMemory(B.id, { by: 'idle', note: '待核对' })
  r = await runReinforce({ store, now: 3000 })
  assert.equal(store.memories.get(B.id).questioned, true)
  assert.equal(store.memories.get(B.id).questionedBy, 'idle', '不覆盖别人的举旗理由')
  assert.equal(store.memories.get(B.id).salience, 0.5, '被举旗时正向不加分')
  assert.equal(store.memories.get(B.id).recall, 'unlisted')
  assert.equal(store.getReinforce(B.id).positiveApplied, 0)
  // 摘旗后下一轮：补发加分并自动晋升
  const b = store.memories.get(B.id)
  store.memories.m.set(B.id, { ...b, questioned: false, questionedBy: null, questionedNote: null, questionedAt: null })
  r = await runReinforce({ store, now: 4000 })
  assert.equal(store.memories.get(B.id).salience, 0.59)
  assert.equal(store.memories.get(B.id).recall, 'passive')
  assert.ok(r.promotedIds.includes(B.id))
  // C：2 条正向且 salience 够，但 U=2（只有 2 次 read）→ 不晋升
  const C = await v3mem(store, { salience: 0.5, recall: 'unlisted' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'judged', source: 'idle', score: 0.9 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'judged', source: 'idle', score: 0.9 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: C.id, kind: 'read' })
  // D：1 条正向 + U≥3 → 不晋升
  const D = await v3mem(store, { salience: 0.5, recall: 'unlisted' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: D.id, kind: 'judged', source: 'idle', score: 1 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: D.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: D.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: D.id, kind: 'read' })
  // E：条件齐备但域是 agent（不参与 A 常驻 / B 索引）→ 不自动晋升
  const E = await v3mem(store, { salience: 0.5, recall: 'unlisted', domain: 'agent', domainKey: 'agent-x' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: E.id, kind: 'judged', source: 'idle', score: 0.9 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: E.id, kind: 'judged', source: 'idle', score: 0.9 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: E.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: E.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: E.id, kind: 'read' })
  // F：owner 域、条件齐备 → 可自动晋升
  const F = await v3mem(store, { salience: 0.5, recall: 'unlisted', domain: 'owner', domainKey: '' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: F.id, kind: 'judged', source: 'idle', score: 0.7 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: F.id, kind: 'judged', source: 'idle', score: 0.6 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: F.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: F.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: F.id, kind: 'read' })
  r = await runReinforce({ store, now: 5000 })
  assert.equal(store.memories.get(C.id).recall, 'unlisted')
  assert.equal(store.memories.get(D.id).recall, 'unlisted')
  assert.equal(store.memories.get(E.id).recall, 'unlisted')
  assert.equal(store.memories.get(F.id).recall, 'passive')
  // 负向证据不自动降档：已 passive 的 A 得到一条 0.4（−0.03）→ 只扣 salience，仍 passive
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.4 })
  r = await runReinforce({ store, now: 6000 })
  assert.equal(store.memories.get(A.id).salience, 0.54)
  assert.equal(store.memories.get(A.id).recall, 'passive')
  assert.equal(store.memories.get(A.id).questioned, false)
})

await ta('⑦ 复核材料：timer 全库 / backlog 仅本工作区 project；含正/负向、U、状态、findings、台账；buildMaterial 只给 timer/backlog 装', async () => {
  const store = await v3store()
  const P = await v3mem(store, { summary: '本区约定', content: '本区约定正文', domain: 'project', domainKey: 'D:\\p', salience: 0.5 })
  const Q = await v3mem(store, { summary: '别区踩坑', content: '别区踩坑正文', domain: 'project', domainKey: 'D:\\q', salience: 0.5 })
  const O = await v3mem(store, { summary: '全局规则', content: '全局规则正文', domain: 'owner', domainKey: '', salience: 0.5 })
  const T = await v3mem(store, { summary: '会话任务', content: '会话任务正文', domain: 'task', domainKey: 's1', salience: 0.5 })
  // P：2 正（0.8、0.6）+ 1 负（0.3）+ 1 判断不了；曝光 3、读 2、点名 1 → U=4
  await store.recordExposure('s', [P.id])
  await store.recordExposure('s', [P.id])
  await store.recordExposure('s', [P.id])
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: P.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: P.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: P.id, kind: 'picked' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: P.id, kind: 'judged', source: 'idle', score: 0.8 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: P.id, kind: 'judged', source: 'idle', score: 0.6 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: P.id, kind: 'judged', source: 'idle', score: 0.3 })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: P.id, kind: 'judged', source: 'idle', score: null })
  // Q：一条 0 分 → 自动举旗；再加一条未结 finding
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: Q.id, kind: 'judged', source: 'idle', score: 0 })
  await store.addFinding({ id: 'f-q', runId: 'r1', type: 'conflict', memoryIds: [Q.id], summary: '与别条冲突', suggestedAction: '复核', confidence: 'medium', status: 'open', createdAt: 1 })
  // O：只靠使用量 U=3（3 次 read）入选；没有 judged
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: O.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: O.id, kind: 'read' })
  await store.recordFeedbackEvent({ sessionId: 's', memoryId: O.id, kind: 'read' })
  // T：只有曝光、无 judged、U=0 → 不进入复核块
  await store.recordExposure('s', [T.id])
  const r = await runReinforce({ store, now: 1000 })
  assert.equal(r.changed, 2)
  assert.equal(r.flagged, 1)
  const timer = reinforceReviewBlock(store, { role: 'timer' })
  assert.match(timer, /## 强化复核参考（⑦/)
  const pLine = timer.split('\n').find((l) => l.startsWith(`- ${P.id} `))
  assert.ok(pLine, 'timer 应列出 P')
  assert.ok(pLine.includes('「本区约定」'))
  assert.ok(pLine.includes('判 4 次（正 2 / 负 1 / 判断不了 1）'))
  assert.ok(pLine.includes('负向均值 0.3'))
  assert.ok(pLine.includes('最低 0.3'))
  assert.ok(pLine.includes('非空均值'))
  assert.ok(pLine.includes('U=4（曝光 3 / 读 2 / 点名 1）'))
  assert.ok(pLine.includes('salience 0.535'))
  assert.ok(pLine.includes('confidence 0.6'))
  assert.ok(pLine.includes('recall unlisted'))
  assert.ok(pLine.includes('validity valid'))
  assert.ok(!pLine.includes('被质疑'))
  assert.ok(pLine.includes('⑦已折算 正 0.07 / 负 0.035（上次Δ 0.035）'))
  const qLine = timer.split('\n').find((l) => l.startsWith(`- ${Q.id} `))
  assert.ok(qLine)
  assert.ok(qLine.includes('负 1'))
  assert.ok(qLine.includes('被质疑（reinforce）'))
  assert.ok(qLine.includes('未结 findings 1'))
  assert.ok(qLine.includes('salience 0.45'))
  const oLine = timer.split('\n').find((l) => l.startsWith(`- ${O.id} `))
  assert.ok(oLine)
  assert.ok(oLine.includes('判 0 次'))
  assert.ok(oLine.includes('U=3（曝光 0 / 读 3 / 点名 0）'))
  // 负向优先：带负向的 P / Q 都排在只有使用量的 O 之前；P / Q 同为 1 次负向时按正向积分排序（P 先）
  assert.ok(timer.indexOf(`- ${P.id} `) < timer.indexOf(`- ${Q.id} `))
  assert.ok(timer.indexOf(`- ${Q.id} `) < timer.indexOf(`- ${O.id} `))
  assert.ok(!timer.includes(T.id), '只有曝光、无判定、U=0 的不进入复核块')
  // backlog 只列本项目（cwd 归一化：大小写、尾斜杠不敏感）
  const backlog = reinforceReviewBlock(store, { role: 'backlog', cwd: 'D:\\P\\' })
  assert.ok(backlog.includes(`- ${P.id} `))
  assert.ok(!backlog.includes(Q.id) && !backlog.includes(O.id) && !backlog.includes(T.id))
  // 不适用角色 / 空库
  assert.equal(reinforceReviewBlock(store, { role: 'idle' }), '')
  assert.equal(reinforceReviewBlock(store, { role: 'backlog', cwd: '' }), '')
  const emptyStore = await v3store()
  assert.match(reinforceReviewBlock(emptyStore, { role: 'timer' }), /暂无带 judged 判定或使用量/)
  // buildMaterial：timer / backlog 自动装复核块；idle 不装（由使用事实块承担）
  const timerMat = await buildMaterial({ ctx: {}, store, config: {}, role: ROLES.find((x) => x.id === 'timer'), task: { sessionIds: [], cwd: 'D:\\p' } })
  assert.ok(timerMat.includes('## 强化复核参考（⑦'))
  assert.ok(timerMat.includes(`- ${P.id} `))
  const backlogMat = await buildMaterial({ ctx: {}, store, config: {}, role: ROLES.find((x) => x.id === 'backlog'), task: { sessionIds: [], cwd: 'D:\\p' } })
  assert.ok(backlogMat.includes('## 强化复核参考（⑦'))
  // 记忆库列表会列出全库 id；这里只截复核参考这一段检查 backlog 的范围过滤
  const backlogReview = backlogMat.slice(backlogMat.indexOf('## 强化复核参考（⑦'), backlogMat.indexOf('\n## 记忆库'))
  assert.ok(backlogReview.includes(`- ${P.id} `) && !backlogReview.includes(`- ${Q.id} `))
  const idleMat = await buildMaterial({ ctx: {}, store, config: {}, role: ROLES.find((x) => x.id === 'idle'), task: { sessionIds: ['s1'], cwd: 'D:\\p' } })
  assert.ok(!idleMat.includes('## 强化复核参考（⑦'))
})

await ta('⑦ 并发：runReinforce 与 foldFeedback 共用账本锁，不把同一批旧反馈重复折算', async () => {
  const store = await v3store()
  const m = await v3mem(store, { salience: 0.5, confidence: 0.6 })
  await store.recordFeedbackEvent({ sessionId: 's-race', memoryId: m.id, kind: 'judged', source: 'idle', score: 0.8 })
  const old = Date.now() - 40 * 864e5
  for (const row of store.feedback.m.values()) {
    row.createdAt = old
    row.updatedAt = old
  }
  // 卡在「feedbackstats 已经写入、旧 feedback 行还没删除」的窗口：此时账本同时看得到两份
  let openGate
  const gate = new Promise((resolve) => { openGate = resolve })
  let reachedGate
  const atGate = new Promise((resolve) => { reachedGate = resolve })
  const origDeleteMany = store.feedback.deleteMany.bind(store.feedback)
  store.feedback.deleteMany = async (keys) => {
    reachedGate()
    await gate
    return origDeleteMany(keys)
  }
  const folding = store.foldFeedback({ retentionMs: 30 * 864e5 })
  await atGate
  const reinforcing = runReinforce({ store, now: 5000 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  // 折叠尚未删完旧行时，强化必须等锁，不能读到「stats + 旧行」两份
  assert.equal(store.getReinforce(m.id).lastAppliedAt, null)
  assert.equal(store.memories.get(m.id).salience, 0.5)
  openGate()
  const [folded, r] = await Promise.all([folding, reinforcing])
  assert.equal(folded.folded, 1)
  assert.equal(r.changed, 1)
  assert.equal(store.feedback.m.size, 0)
  assert.equal(store.getReinforce(m.id).positiveApplied, 0.04)
  assert.equal(store.getReinforce(m.id).lastAppliedAt, 5000)
  assert.equal(store.memories.get(m.id).salience, 0.54)
  assert.equal(store.memories.get(m.id).confidence, 0.6)
})

await ta('⑥/⑦ 并发：曝光记账与 foldFeedback 串行，折叠删旧行时不吞并发曝光次数', async () => {
  const store = await v3store()
  const m = await v3mem(store)
  await store.recordExposure('s-exp', [m.id])
  const old = Date.now() - 40 * 864e5
  for (const row of store.feedback.m.values()) {
    row.createdAt = old
    row.updatedAt = old
  }
  const key = 'exp:s-exp:' + m.id
  let openGate
  const gate = new Promise((resolve) => { openGate = resolve })
  let reachedGate
  const atGate = new Promise((resolve) => { reachedGate = resolve })
  const origDeleteMany = store.feedback.deleteMany.bind(store.feedback)
  store.feedback.deleteMany = async (keys) => {
    reachedGate()
    await gate
    return origDeleteMany(keys)
  }
  const folding = store.foldFeedback({ retentionMs: 30 * 864e5 })
  await atGate
  const exposing = store.recordExposure('s-exp', [m.id])
  await new Promise((resolve) => setTimeout(resolve, 20))
  // 折叠还没删旧行时曝光不能往将被删除的旧行上加 count（那样会随删行一起丢失）
  assert.equal(store.feedback.get(key).count, 1)
  openGate()
  const [folded] = await Promise.all([folding, exposing])
  assert.equal(folded.folded, 1)
  assert.equal(store.feedbackstats.get(m.id).exposedCount, 1)
  assert.equal(store.feedback.get(key).count, 1)
  const agg = aggregateFeedbackStats(store).get(m.id)
  assert.equal(agg.exposed, 2)
})

console.log('[forget ⑧]')
await ta('⑧ 规则：默认保留期/非法回退、自动清理资格只看 derived 已退场且过期', async () => {
  assert.deepEqual(forgetRetention({}), { days: 30, ms: 30 * 864e5 })
  assert.deepEqual(forgetRetention({ s2ForgetRetentionDays: 7 }), { days: 7, ms: 7 * 864e5 })
  assert.deepEqual(forgetRetention({ s2ForgetRetentionDays: 0 }), { days: 30, ms: 30 * 864e5 })
  assert.deepEqual(forgetRetention({ s2ForgetRetentionDays: 'bad' }), { days: 30, ms: 30 * 864e5 })

  const now = 2_000_000_000_000
  const day = 864e5
  const ms = 30 * day
  const base = { id: 'mem-x', origin: 'derived', validity: 'invalid', updatedAt: now - 31 * day }
  assert.equal(isAutoForgetEligible(base, { now, retentionMs: ms }), true)
  assert.equal(isAutoForgetEligible({ ...base, updatedAt: now - 30 * day }, { now, retentionMs: ms }), true, '恰好到期也算')
  assert.equal(isAutoForgetEligible({ ...base, updatedAt: now - 30 * day + 1 }, { now, retentionMs: ms }), false)
  assert.equal(isAutoForgetEligible({ ...base, validity: 'stale' }, { now, retentionMs: ms }), true)
  assert.equal(isAutoForgetEligible({ ...base, validity: 'valid', mergedInto: 'mem-y' }, { now, retentionMs: ms }), true, '旧合并源也算退场')
  assert.equal(isAutoForgetEligible({ ...base, validity: 'valid', mergedInto: null }, { now, retentionMs: ms }), false, 'valid 不能自动删')
  assert.equal(isAutoForgetEligible({ ...base, archivedAt: now - day }, { now, retentionMs: ms }), false, 'archivedAt 不自动删')
  assert.equal(isAutoForgetEligible({ ...base, origin: 'owner' }, { now, retentionMs: ms }), false, 'owner 人工记忆不自动删')
  assert.equal(isAutoForgetEligible({ ...base, origin: undefined }, { now, retentionMs: ms }), true, '缺省 origin 视为 derived')
  assert.equal(isAutoForgetEligible({ ...base, updatedAt: undefined, createdAt: now - 31 * day }, { now, retentionMs: ms }), true)
  assert.equal(isAutoForgetEligible({ ...base, updatedAt: undefined }, { now, retentionMs: ms }), false)
  assert.equal(isAutoForgetEligible(null, { now, retentionMs: ms }), false)
})

await ta('⑧ 脱敏：只替换 id 与 ≥12 字的原文（最长优先、不动入参），短词不误伤', async () => {
  const long = '甲'.repeat(12)
  const short = '乙'.repeat(11)
  const spaced = '前  段 文  字  较  长  的  原  文'
  const tokens = forgetTokens([
    { id: 'mem-1', content: `  ${long}  `, summary: short },
    { id: 'mem-2', content: spaced, summary: '短摘要' },
    { id: 'mem-1', content: long, summary: short },
  ])
  assert.ok(tokens.includes('mem-1') && tokens.includes('mem-2'))
  assert.ok(tokens.includes(long))
  assert.ok(!tokens.includes(short), '短于 12 字的摘要不进入替换 token')
  assert.ok(tokens.includes(spaced) && tokens.includes(spaced.replace(/\s+/g, ' ').trim()), '原文与空白折叠变体都收')
  assert.equal(new Set(tokens).size, tokens.length)
  // 最长优先：先用长句替换，不会留下被短片段切碎的一半
  const text = `记录 mem-1：${long}；还有 ${spaced}。短摘要 ${short} 不改。`
  const before = text
  const r = redactText(text, tokens)
  assert.equal(r.changed, true)
  assert.equal(text, before, '不修改入参')
  assert.ok(!r.value.includes('mem-1'))
  assert.ok(!r.value.includes(long))
  assert.ok(!r.value.includes(spaced))
  assert.ok(r.value.includes(short), '未进 token 的短摘要保持原样')
  assert.ok(r.value.includes(FORGOTTEN_PLACEHOLDER))
  assert.ok(r.replacements >= 3)
  assert.deepEqual(redactText('无敏感内容', tokens), { value: '无敏感内容', changed: false, replacements: 0 })
  assert.deepEqual(redactText(null, tokens), { value: null, changed: false, replacements: 0 })
  assert.deepEqual(redactText('x', []), { value: 'x', changed: false, replacements: 0 })
})

await ta('⑧ 遗忘级联：删本体与专属数据；共享 findings 摘 id/脱敏/作废，runs 只脱敏不删行，墓碑不含正文', async () => {
  const store = await v3store()
  const now = 2_000_000_000_000
  const t = await v3mem(store, {
    content: 'TARGET_SECRET_alpha 的完整正文内容',
    summary: 'TARGET_SUMMARY_beta 的标题摘要',
    keywords: ['target-only-keyword'],
    recall: 'passive',
  })
  const l = await v3mem(store, {
    content: 'KEEP_OTHER_MEMORY_gamma 的另一段正文内容',
    summary: 'KEEP_SUMMARY_delta 的另一条摘要',
    recall: 'passive',
  })
  const lBefore = JSON.parse(JSON.stringify(store.memories.get(l.id)))

  // 候选料：一条由目标记忆生成，一条属于别的记忆，一条无归属
  await store.candidates.put('cand-target', { id: 'cand-target', sessionId: 's', memoryId: t.id, summary: t.summary })
  await store.candidates.put('cand-other', { id: 'cand-other', sessionId: 's', memoryId: l.id, summary: l.summary })
  await store.candidates.put('cand-free', { id: 'cand-free', sessionId: 's', memoryId: null, summary: '无归属候选' })

  // 会话 B 名单：s1 同时有目标与保留项；s2 只有目标；s3 只有保留项
  const item = (m) => ({ id: m.id, score: 0.8, reason: 'r', source: 'idle', ttlTurns: 10, createdAt: now })
  await store.bplans.put('s1', { sessionId: 's1', items: [item(t), item(l)], updatedAt: now })
  await store.bplans.put('s2', { sessionId: 's2', items: [item(t)], updatedAt: now })
  await store.bplans.put('s3', { sessionId: 's3', items: [item(l)], updatedAt: now })

  // 活跃反馈/台账（用真实 API 写入，再补终身统计与 reinforce）
  await store.recordExposure('s-fb', [t.id])
  await store.recordExposure('s-fb', [t.id])
  const judgedT = await store.recordFeedbackEvent({ sessionId: 's-fb', memoryId: t.id, kind: 'judged', source: 'idle', score: 0.8, note: `引用了 ${t.summary}` })
  await store.recordFeedbackEvent({ sessionId: 's-fb', memoryId: t.id, kind: 'read', source: 'program' })
  await store.recordExposure('s-fb', [l.id])
  const judgedL = await store.recordFeedbackEvent({ sessionId: 's-fb', memoryId: l.id, kind: 'judged', source: 'idle', score: 0.8 })
  assert.ok(judgedT && judgedL)
  await store.feedbackstats.put(t.id, { memoryId: t.id, exposedCount: 2, readCount: 0, pickedCount: 0, judgedCount: 1, unknownCount: 0, usefulnessSum: 0.8, usefulnessCount: 1, positiveCount: 1, positiveCredit: 0.04, negativeCount: 0, negativeScoreSum: 0, negativePenalty: 0, zeroCount: 0, minScore: 0.8, updatedAt: now })
  await store.feedbackstats.put(l.id, { memoryId: l.id, exposedCount: 1, judgedCount: 1, usefulnessSum: 0.8, usefulnessCount: 1, updatedAt: now })
  await store.reinforce.put(t.id, { memoryId: t.id, positiveApplied: 0.04, negativeApplied: 0, lastDelta: 0.04, lastSalience: 0.54, flaggedNegativeCount: 0, flaggedZeroCount: 0, flaggedAt: null, lastAppliedAt: now, updatedAt: now })
  await store.reinforce.put(l.id, { memoryId: l.id, positiveApplied: 0.04, negativeApplied: 0, lastDelta: 0.04, lastSalience: 0.54, flaggedNegativeCount: 0, flaggedZeroCount: 0, flaggedAt: null, lastAppliedAt: now, updatedAt: now })

  // findings：独占/共享/其他，以及一条已关闭的共享结论
  const fSolo = { id: 'f-solo', runId: 'run-1', type: 'stale-fact', memoryIds: [t.id], summary: `旧事实：${t.content}`, suggestedAction: '重写', confidence: 'high', status: 'applied', createdAt: now }
  const fSharedBefore = { id: 'f-shared', runId: 'run-1', type: 'conflict', memoryIds: [t.id, l.id], summary: `冲突：${t.summary} 与 ${l.summary}`, suggestedAction: `核对 ${t.id} 的原话：${t.content}`, confidence: 'medium', status: 'open', createdAt: now }
  const fClosedBefore = { id: 'f-closed-shared', runId: 'run-1', type: 'redundant', memoryIds: [t.id, l.id], summary: `归档审计：${t.id}`, suggestedAction: '合并', confidence: 'low', status: 'applied', createdAt: now }
  const fOtherBefore = { id: 'f-other', runId: 'run-2', type: 'vague', memoryIds: [l.id], summary: `只关于 ${l.summary}`, suggestedAction: '补充细节', confidence: 'low', status: 'open', createdAt: now }
  for (const f of [fSolo, fSharedBefore, fClosedBefore, fOtherBefore]) await store.findings.put(f.id, { ...f })

  // runs：run-1 的 detail/route/error 提到目标；run-2 只涉及保留项
  const run1Before = { id: 'run-1', trigger: 'idle', scope: 's', status: 'completed', detail: `整理：${t.id} 提到 ${t.content}；也涉及 ${l.summary}。`, findings: 4, changes: 3, scan: { scanned: 2, batches: 1, failed: 0, splits: 0, route: `来源 ${t.id} / ${t.summary}`, error: `警告：${t.content}` }, startedAt: now - 10, endedAt: now }
  const run2Before = { id: 'run-2', trigger: 'timer', scope: 's', status: 'completed', detail: `只总结 ${l.content}`, findings: 1, changes: 1, scan: null, startedAt: now - 5, endedAt: now }
  await store.runs.put('run-1', { ...run1Before, scan: { ...run1Before.scan } })
  await store.runs.put('run-2', { ...run2Before })

  const res = await store.forgetMemories([t.id, t.id], { mode: 'owner', reason: 'owner explicit test', now })
  assert.equal(res.forgotten, 1)
  assert.deepEqual(res.ids, [t.id])
  assert.deepEqual(res.cleaned, {
    candidates: 1,
    findings: 1,
    findingsTrimmed: 2,
    bplanItems: 2,
    feedbackRows: 3,
    feedbackStats: 1,
    reinforce: 1,
    runsRedacted: 1,
    textFieldsRedacted: 6,
  })

  // 本体与专属数据消失；其他记忆与无归属数据原样保留
  assert.equal(store.memories.get(t.id), undefined)
  assert.deepEqual(store.memories.get(l.id), lBefore, '其他存活记忆正文与元数据完全不动')
  assert.equal(store.candidates.get('cand-target'), undefined)
  assert.ok(store.candidates.get('cand-other'))
  assert.ok(store.candidates.get('cand-free'))
  assert.equal(store.bplans.get('s2'), undefined, '空名单整行清掉')
  assert.deepEqual(store.bplans.get('s1').items.map((x) => x.id), [l.id])
  assert.deepEqual(store.bplans.get('s3').items.map((x) => x.id), [l.id])
  assert.ok(![...store.feedback.entries()].some(([, row]) => row.memoryId === t.id))
  assert.ok([...store.feedback.entries()].some(([, row]) => row.memoryId === l.id))
  assert.equal(store.feedbackstats.get(t.id), undefined)
  assert.ok(store.feedbackstats.get(l.id))
  assert.equal(store.reinforce.get(t.id), undefined)
  assert.ok(store.reinforce.get(l.id))

  // findings：独占的删；共享的摘 id、脱敏并作废 open；已关闭共享的只摘 id/脱敏；其他原样
  assert.equal(store.findings.get('f-solo'), undefined)
  const fShared = store.findings.get('f-shared')
  assert.deepEqual(fShared.memoryIds, [l.id])
  assert.equal(fShared.status, 'dismissed')
  assert.equal(fShared.dismissedBy, 'forget')
  assert.equal(fShared.dismissedAt, now)
  assert.equal(fShared.dismissNote, '相关记忆已遗忘，原结论不再适用')
  const sharedText = JSON.stringify(fShared)
  for (const secret of [t.id, t.summary, t.content, 'TARGET_SECRET_alpha', 'TARGET_SUMMARY_beta']) assert.ok(!sharedText.includes(secret))
  assert.ok(fShared.summary.includes(l.summary), '共享结论里另一条记忆的内容保留')
  assert.ok(fShared.suggestedAction.includes(FORGOTTEN_PLACEHOLDER))
  const fClosed = store.findings.get('f-closed-shared')
  assert.deepEqual(fClosed.memoryIds, [l.id], '已关闭的共享结论也要摘掉被遗忘的 id')
  assert.equal(fClosed.status, 'applied')
  assert.ok(!fClosed.summary.includes(t.id))
  assert.deepEqual(store.findings.get('f-other'), fOtherBefore)

  // runs：只脱敏目标相关文字，绝不删整行
  const run1 = store.runs.get('run-1')
  assert.equal(run1.status, 'completed')
  assert.ok(run1.detail.includes(FORGOTTEN_PLACEHOLDER))
  assert.ok(run1.detail.includes(l.summary), 'run 中其他记忆的内容保留')
  for (const secret of [t.id, t.summary, t.content]) {
    assert.ok(!run1.detail.includes(secret))
    assert.ok(!run1.scan.route.includes(secret))
    assert.ok(!run1.scan.error.includes(secret))
  }
  assert.ok(run1.scan.route.includes(FORGOTTEN_PLACEHOLDER) && run1.scan.error.includes(FORGOTTEN_PLACEHOLDER))
  assert.deepEqual(store.runs.get('run-2'), run2Before, '无关 run 原样保留')

  // 墓碑无正文/摘要/关键词
  const tomb = store.forgetlog.get(res.tombstones[0].id)
  assert.equal(tomb.memoryId, t.id)
  assert.equal(tomb.mode, 'owner')
  assert.equal(tomb.reason, 'owner explicit test')
  assert.equal(tomb.origin, 'derived')
  assert.equal(tomb.domain, 'project')
  assert.equal(tomb.validity, 'valid')
  assert.equal(tomb.recall, 'passive')
  assert.equal(tomb.deletedAt, now)
  assert.deepEqual(tomb.cleaned, res.cleaned)
  const tombText = JSON.stringify(tomb)
  for (const secret of [t.content, t.summary, 'target-only-keyword', 'TARGET_SECRET_alpha', 'TARGET_SUMMARY_beta']) assert.ok(!tombText.includes(secret))

  // 遗忘后迟到/重放的写入不能把状态写回
  assert.equal(await store.recordExposure('s-new', [t.id]), 0)
  assert.equal(await store.recordFeedbackEvent({ sessionId: 's-new', memoryId: t.id, kind: 'read' }), null)
  const planBefore = JSON.stringify(store.bplans.get('s3'))
  await store.upsertBPlanItem('s3', { ...item(t), source: 'model' })
  assert.equal(JSON.stringify(store.bplans.get('s3')), planBefore)
  await store.replaceBPlan('s4', 'model', [item(t), { ...item(l), source: 'model' }])
  assert.deepEqual(store.getBPlan('s4').items.map((x) => x.id), [l.id], 'replaceBPlan 过滤已遗忘条目')
  await store.replaceBPlan('s5', 'model', [item(t)])
  assert.equal(store.bplans.get('s5'), undefined, '全是被遗忘条目的名单不落盘')
})

await ta('⑧ 自动清理：只删到期的 derived；owner/archived/未到期/仍有效不动；variants 与预览/台账/幂等', async () => {
  const store = await v3store()
  const now = 2_000_000_000_000
  const day = 864e5
  const mk = async (over, ageDays) => {
    const m = await v3mem(store, over)
    m.updatedAt = now - ageDays * day
    return m
  }
  const merged = await mk({ content: 'MERGED_OLD_SECRET_111 合并源', summary: '合并源摘要足够长', validity: 'valid' }, 40)
  merged.mergedInto = 'mem-target-current'
  const boundary = await mk({ content: 'BOUNDARY_OLD_SECRET_222 到期', summary: '到期摘要足够长', validity: 'invalid' }, 30)
  const ownerOld = await mk({ content: 'OWNER_SECRET_333 人工记忆', summary: '人工摘要足够长', origin: 'owner', validity: 'invalid' }, 60)
  const archivedOld = await mk({ content: 'ARCHIVED_SECRET_444 已存档', summary: '存档摘要足够长', validity: 'stale' }, 60)
  archivedOld.archivedAt = now - 20 * day
  const staleFresh = await mk({ content: 'FRESH_SECRET_555 还没到期', summary: '新摘要足够长', validity: 'stale' }, 29)
  const validOld = await mk({ content: 'VALID_SECRET_666 仍有效', summary: '有效摘要足够长', validity: 'valid' }, 100)
  const api = createForgetApi({ store, config: { s2ForgetRetentionDays: 30 } })
  const pv = await api.preview({ now })
  assert.equal(pv.retentionDays, 30)
  assert.equal(pv.count, 2)
  assert.deepEqual([...pv.ids].sort(), [merged.id, boundary.id].sort())

  const r = await runAutoForget({ store, config: { s2ForgetRetentionDays: 30 }, now })
  assert.equal(r.eligible, 2)
  assert.equal(r.forgotten, 2)
  assert.equal(r.retentionDays, 30)
  assert.deepEqual(r.ids, [merged.id, boundary.id], '按 updatedAt 从旧到新清理')
  assert.equal(store.memories.get(merged.id), undefined)
  assert.equal(store.memories.get(boundary.id), undefined)
  for (const keep of [ownerOld, archivedOld, staleFresh, validOld]) assert.ok(store.memories.get(keep.id), '不该自动删的仍在')
  assert.equal(store.forgetlog.size, 2)
  const logs = await api.log({ limit: 10 })
  assert.equal(logs.length, 2)
  assert.ok(logs.every((x) => x.mode === 'auto'))
  const logText = JSON.stringify(logs)
  for (const s of ['MERGED_OLD_SECRET_111', 'BOUNDARY_OLD_SECRET_222', 'OWNER_SECRET_333', 'ARCHIVED_SECRET_444', 'FRESH_SECRET_555', 'VALID_SECRET_666']) assert.ok(!logText.includes(s))
  const logMerged = logs.find((x) => x.memoryId === merged.id)
  const logBoundary = logs.find((x) => x.memoryId === boundary.id)
  assert.equal(logMerged.reason, 'retention-expired:merged')
  assert.equal(logBoundary.reason, 'retention-expired:invalid')
  assert.equal(forgetSummaryLine(r), '⑧ 遗忘：自动清理 2 条已退场记忆（保留期 30 天）')
  assert.equal(forgetSummaryLine({ forgotten: 0 }), '')
  // 幂等：再跑一次什么都不删
  const again = await runAutoForget({ store, config: { s2ForgetRetentionDays: 30 }, now })
  assert.equal(again.forgotten, 0)
  assert.equal(again.eligible, 0)
  assert.equal(store.forgetlog.size, 2)
  assert.equal((await api.preview({ now })).count, 0)
})

await ta('⑧ owner 程序接口：显式遗忘须 confirm，可删 owner/archived；预览/sweep 用配置保留期；log 最新在前；不存在不报错不留墓碑', async () => {
  const store = await v3store()
  const now = 2_000_000_000_000
  const day = 864e5
  const ownerMem = await v3mem(store, { origin: 'owner', content: 'OWNER_SECRET_777 人工普通记忆', summary: '人工记忆摘要够长', validity: 'invalid' })
  ownerMem.updatedAt = now - 100 * day
  const archived = await v3mem(store, { content: 'ARCHIVED_SECRET_888 已存档记忆', summary: '存档记忆摘要够长', validity: 'stale' })
  archived.archivedAt = now - 50 * day
  archived.updatedAt = now - 100 * day
  const derivedDue = await v3mem(store, { content: 'DERIVED_SECRET_999 到期清理', summary: '到期记忆摘要够长', validity: 'invalid' })
  derivedDue.updatedAt = now - 8 * day
  const active = await v3mem(store, { content: 'ACTIVE_SECRET_000 活跃记忆', summary: '活跃记忆摘要够长', validity: 'valid' })
  const api = createForgetApi({ store, config: { s2ForgetRetentionDays: 7 } })

  await assert.rejects(() => api.forget('', { confirm: true, now }), /memoryId is required/)
  await assert.rejects(() => api.forget(ownerMem.id, { now }), /confirm: true/)
  await assert.rejects(() => api.forget(ownerMem.id, { confirm: 'yes', now }), /confirm: true/)
  assert.ok(store.memories.get(ownerMem.id), '未确认时不得删除')
  assert.equal((await api.preview({ now })).retentionDays, 7)
  assert.deepEqual((await api.preview({ now })).ids, [derivedDue.id], 'owner/archived 即便更老也不在自动预览里')
  assert.deepEqual((await api.preview({ now })).ids.includes(ownerMem.id), false)

  const r1 = await api.forget(ownerMem.id, { confirm: true, reason: '用户明确要求遗忘', now })
  assert.equal(r1.forgotten, true)
  assert.equal(r1.memoryId, ownerMem.id)
  assert.equal(r1.tombstones[0].mode, 'owner')
  assert.equal(r1.tombstones[0].origin, 'owner')
  assert.equal(r1.tombstones[0].reason, '用户明确要求遗忘')
  assert.equal(store.memories.get(ownerMem.id), undefined)
  const r2 = await api.forget(archived.id, { confirm: true, now: now + 1 })
  assert.equal(r2.forgotten, true, 'archivedAt 只禁止自动清理，允许 owner 显式遗忘')
  assert.equal(r2.tombstones[0].mode, 'owner')
  assert.equal(r2.tombstones[0].origin, 'derived')
  assert.equal(store.memories.get(archived.id), undefined)
  // 重复/不存在的 id：无操作，不抛，不留墓碑
  const beforeLogs = store.forgetlog.size
  const r3 = await api.forget(archived.id, { confirm: true, now })
  assert.equal(r3.forgotten, false)
  assert.deepEqual(r3.ids, [])
  const r4 = await api.forget('mem-does-not-exist', { confirm: true, now })
  assert.equal(r4.forgotten, false)
  assert.equal(store.forgetlog.size, beforeLogs)
  const logs = await api.log({ limit: 10 })
  assert.equal(logs.length, 2)
  assert.equal(logs[0].memoryId, archived.id, 'log 最新在前')
  assert.equal(logs[1].memoryId, ownerMem.id)
  assert.equal((await api.log({ limit: 1 })).length, 1)
  const allLogText = JSON.stringify(await api.log({ limit: 50 }))
  for (const s of ['OWNER_SECRET_777', 'ARCHIVED_SECRET_888']) assert.ok(!allLogText.includes(s))

  // sweep 按配置 7 天清理 derivedDue，不动仍有效的 active
  const swept = await api.sweep({ now })
  assert.equal(swept.retentionDays, 7)
  assert.equal(swept.forgotten, 1)
  assert.deepEqual(swept.ids, [derivedDue.id])
  assert.equal(store.memories.get(derivedDue.id), undefined)
  assert.ok(store.memories.get(active.id), '仍有效/非退场记忆不被自动清理')
  assert.equal(store.forgetlog.size, 3)
  // 显式遗忘仍然可以立即删掉一条活跃记忆
  const r5 = await api.forget(active.id, { confirm: true, now: now + 2 })
  assert.equal(r5.forgotten, true)
  assert.equal(store.memories.get(active.id), undefined)
  assert.deepEqual(await runAutoForget({ store: null }), {
    retentionDays: 30,
    eligible: 0,
    forgotten: 0,
    ids: [],
    cleaned: {
      candidates: 0, findings: 0, findingsTrimmed: 0, bplanItems: 0, feedbackRows: 0,
      feedbackStats: 0, reinforce: 0, runsRedacted: 0, textFieldsRedacted: 0,
    },
  }, '缺 store 安全返回零')
})

await ta('⑧ 并发：遗忘与曝光/读反馈/写 B 名单同时发生，结束后不留幽灵引用', async () => {
  const store = await v3store()
  const now = 2_000_000_000_000
  const t = await v3mem(store, { content: 'RACE_TARGET_SECRET 需要删除的正文', summary: '竞态目标摘要足够长', recall: 'passive' })
  const l = await v3mem(store, { content: 'RACE_KEEP_SECRET 需要保留的正文', summary: '竞态保留摘要足够长', recall: 'passive' })
  const item = (m) => ({ id: m.id, score: 0.9, reason: 'race', source: 'model', ttlTurns: 3, createdAt: now })
  const ops = [
    store.recordExposure('s-race', [t.id, t.id]),
    store.recordFeedbackEvent({ sessionId: 's-race', memoryId: t.id, kind: 'read', source: 'program' }),
    store.upsertBPlanItem('s-race', item(t)),
    store.forgetMemories([t.id], { mode: 'owner', reason: 'race', now }),
    store.recordExposure('s-race', [l.id]),
    store.recordFeedbackEvent({ sessionId: 's-race', memoryId: l.id, kind: 'judged', source: 'idle', score: 0.7 }),
    store.upsertBPlanItem('s-race', item(l)),
  ]
  const results = await Promise.all(ops)
  const forgot = results[3]
  assert.equal(forgot.forgotten, 1)
  assert.equal(store.memories.get(t.id), undefined)
  assert.ok(store.memories.get(l.id))
  assert.ok(![...store.feedback.entries()].some(([, row]) => row.memoryId === t.id), '无论先后，目标记忆不留反馈幽灵行')
  assert.ok([...store.feedback.entries()].some(([, row]) => row.memoryId === l.id))
  const plan = store.getBPlan('s-race')
  assert.deepEqual(plan.items.map((x) => x.id), [l.id], 'B 名单不留已遗忘条目')
  assert.equal(await store.recordExposure('s-race', [t.id]), 0)
  assert.equal(await store.recordFeedbackEvent({ sessionId: 's-race', memoryId: t.id, kind: 'picked' }), null)
  const pickedL = await store.recordFeedbackEvent({ sessionId: 's-race', memoryId: l.id, kind: 'picked' })
  assert.ok(pickedL && pickedL.memoryId === l.id)
})

await ta('审计修复：owner 人工记忆原文/摘要/关键词/归属只读，派生字段可打分举旗；旧 derived 不误判', async () => {
  const store = await v3store()
  const manual = createManualMemoryApi({ store })
  const owner = await manual.save({ scope: 'global', content: 'OWNER_ORIGINAL_alpha 原文', keywords: ['人工'], confidence: 0.7 })
  assert.equal(owner.origin, 'owner')
  assert.deepEqual(protectedOwnerFields(owner, { content: 'x', salience: 0.9 }), ['content'])
  assert.deepEqual(protectedOwnerFields(owner, { content: 'x' }, 'owner'), [])
  const all = Object.fromEntries(OWNER_PROTECTED_FIELDS.map((k) => [k, 'x']))
  assert.equal(protectedOwnerFields(owner, all).length, OWNER_PROTECTED_FIELDS.length)

  const old = await v3mem(store, { domain: 'owner', domainKey: '', origin: undefined, content: '旧系统提炼的偏好', summary: '旧系统' })
  assert.equal(old.domain, 'owner')
  assert.equal(old.origin, 'derived')
  assert.deepEqual(protectedOwnerFields(old, { content: 'x', summary: 'y' }), [], '旧 domain=owner 但无 owner 来源是系统记忆，不是人工记忆')
  await store.patchMemory(old.id, { content: '旧系统条目可修订' })
  assert.equal(store.getMemory(old.id).content, '旧系统条目可修订')

  const before = store.getMemory(owner.id)
  await assert.rejects(() => store.patchMemory(owner.id, { content: 'agent rewrite' }), /read-only for agents/)
  await assert.rejects(
    () => store.patchMemory(owner.id, { keywords: ['agent'], summary: 'agent summary', domain: 'project', domainKey: 'D:\\p' }),
    /read-only for agents/,
  )
  await assert.rejects(() => store.applyMemoryPatch(owner.id, { content: 'c', salience: 0.9 }, { expectVersion: owner.version }), /read-only for agents/)
  const unchanged = store.getMemory(owner.id)
  assert.equal(unchanged.content, before.content)
  assert.equal(unchanged.summary, before.summary)
  assert.deepEqual(unchanged.keywords, before.keywords)
  assert.equal(unchanged.domain, before.domain)
  assert.equal(unchanged.version, before.version)

  await store.patchMemory(owner.id, { salience: 0.82, confidence: 0.91, recall: 'passive', salienceNote: '被对话引用' })
  await store.questionMemory(owner.id, { by: 's2', note: '有冲突' })
  let m = store.getMemory(owner.id)
  assert.equal(m.content, before.content)
  assert.equal(m.salience, 0.82)
  assert.equal(m.confidence, 0.91)
  assert.equal(m.recall, 'passive')
  assert.equal(m.questioned, true)
  assert.equal(m.validity, 'valid')

  const state = createState()
  const upd = buildS2ToolSpecs({ store, state, ctx: {}, config: {} }).find((x) => x.name === 'memory_update')
  await assert.rejects(() => upd.execute({ memoryId: owner.id, content: 'AGENT_HACK', salience: 0.1 }), /read-only for agents/)
  m = store.getMemory(owner.id)
  assert.equal(m.content, before.content)
  assert.equal(m.salience, 0.82, '含禁用字段的更新必须整次拒绝')
  const scored = await upd.execute({ memoryId: owner.id, salience: 0.84, salienceNote: '人工约定被复述', confidence: 0.93, recall: 'active' })
  assert.equal(scored.status, 'updated')
  m = store.getMemory(owner.id)
  assert.equal(m.salience, 0.84)
  assert.equal(m.recall, 'active')
  assert.equal(m.confidence, 0.93)
  assert.equal(m.content, before.content)
  const edited = await manual.save({ id: owner.id, content: 'OWNER_EDITED 新原文', keywords: ['人工改'] })
  assert.equal(edited.content, 'OWNER_EDITED 新原文')
  assert.equal(edited.summary, 'OWNER_EDITED 新原文')
  assert.equal(edited.origin, 'owner')
  assert.equal(edited.salience, 0.84)

  const d = await v3mem(store, { content: '旧草稿', summary: '旧草稿摘要' })
  assert.equal((await upd.execute({ memoryId: d.id, content: '修订草稿' })).status, 'updated')
  assert.equal(store.getMemory(d.id).content, '修订草稿')
})

await ta('审计修复：owner 人工条不能合并/拆分，拒绝时不改任何记录；owner 授权拆分保留来源', async () => {
  const store = await v3store()
  const manual = createManualMemoryApi({ store })
  const owner = await manual.save({ scope: 'global', content: '人工主条', keywords: ['人工'] })
  const derived = await v3mem(store, { domain: 'owner', domainKey: owner.domainKey, content: '系统同域条一', summary: '系统一' })
  const derived2 = await v3mem(store, { domain: 'owner', domainKey: owner.domainKey, content: '系统同域条二', summary: '系统二' })
  await assert.rejects(() => store.mergeMemories({ keepId: owner.id, mergeIds: [derived.id], content: '合并主题' }), /owner manual memory cannot be merged or split/)
  assert.equal(store.getMemory(derived.id).mergedInto, null)
  assert.equal(store.getMemory(owner.id).content, '人工主条')
  await assert.rejects(() => store.mergeMemories({ keepId: derived2.id, mergeIds: [owner.id], content: '合并主题二' }), /owner manual memory cannot be merged or split/)
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  assert.equal(store.getMemory(derived2.id).content, '系统同域条二')
  assert.equal(store.getMemory(derived2.id).mergedInto, null)
  const beforeCount = store.memories.size
  await assert.rejects(() => store.splitMemory({ sourceId: owner.id, parts: [{ content: '部分一' }, { content: '部分二' }] }), /owner manual memory cannot be merged or split/)
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  assert.equal(store.memories.size, beforeCount, '被拒绝的拆分不能留下新条')

  const specs = buildS2ToolSpecs({ store, state: createState(), ctx: {}, config: {} })
  const merge = specs.find((x) => x.name === 'memory_merge')
  const split = specs.find((x) => x.name === 'memory_split')
  const asked = await merge.execute({ keep: owner.id, merge: [derived.id], content: '工具合并' })
  assert.equal(asked.status, 'owner-approval-required')
  assert.ok(asked.proposalId, '涉及人工记忆的合并只能留下待 owner 批准的申请')
  assert.equal(store.getMemory(derived.id).mergedInto, null)
  assert.equal(store.getMemory(owner.id).content, '人工主条')
  // A4：人工记忆野生拆分只会留下待 owner 审批的申请；非法 parts（只有 1 条）连申请都不生成。
  await assert.rejects(() => split.execute({ memoryId: owner.id, parts: [{ content: '工具拆分' }] }), /at least 2 parts/)
  assert.equal(store.getMemory(derived.id).mergedInto, null)
  assert.equal(store.memories.size, beforeCount)
  const splitAsked = await split.execute({ memoryId: owner.id, parts: [{ content: '工具拆出一' }, { content: '工具拆出二' }], reason: '两件事' })
  assert.equal(splitAsked.status, 'owner-approval-required')
  assert.ok(splitAsked.proposalId, '涉及人工记忆的拆分只能留下待 owner 批准的申请')
  assert.deepEqual(splitAsked.created, [])
  const pendingSplit = store.getSplitProposal(splitAsked.proposalId)
  assert.equal(pendingSplit.status, 'pending')
  assert.equal(pendingSplit.sourceId, owner.id)
  assert.equal(pendingSplit.sourceVersion, 1)
  assert.equal(pendingSplit.reason, '两件事')
  assert.equal(pendingSplit.parts.length, 2)
  assert.equal(store.getMemory(owner.id).content, '人工主条')
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  assert.equal(store.memories.size, beforeCount, '待审批的拆分申请不能新建任何记忆')
  // 重复提交相同的 parts 复用同一条 pending，不堆积重复申请。
  const splitAgain = await split.execute({ memoryId: owner.id, parts: [{ content: '工具拆出一' }, { content: '工具拆出二' }] })
  assert.equal(splitAgain.proposalId, splitAsked.proposalId)
  assert.equal(store.listSplitProposals().length, 1)
  // 派生记忆的直接拆分行为不变，也不会生成申请。
  const derivedSplit = await split.execute({ memoryId: derived.id, parts: [{ content: '系统拆出一' }, { content: '系统拆出二' }] })
  assert.equal(derivedSplit.status, 'split')
  assert.equal(derivedSplit.created.length, 2)
  assert.equal(store.getMemory(derived.id).mergedInto, derivedSplit.created[0])
  for (const id of derivedSplit.created) assert.equal(store.getMemory(id).origin, 'derived')
  assert.equal(store.listSplitProposals().length, 1, '派生直接拆分不产生拆分申请')

  const r = await store.splitMemory({ sourceId: owner.id, parts: [{ content: '人工拆出一' }, { content: '人工拆出二' }], sessionId: 'owner:approved', actor: 'owner' })
  assert.equal(r.created.length, 2)
  for (const id of r.created) assert.equal(store.getMemory(id).origin, 'owner', '未来 owner 授权的拆分必须保留人工来源')
  assert.equal(store.getMemory(owner.id).mergedInto, r.created[0])
})

await ta('审计修复：owner 人工条不因工作区关闭/迁移被程序存档、迁走或还原，store 直调也拒绝', async () => {
  const store = await v3store()
  const manual = createManualMemoryApi({ store })
  const closed = 'D:\\closed-ws'
  const open = 'D:\\open-ws'
  const owner = await manual.save({ scope: 'workspace', scopeKey: closed, content: '人工记录的工作区约定' })
  const derived = await v3mem(store, { domain: 'project', domainKey: closed, content: '系统提炼的工作区约定' })
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return { list: () => [{ path: open, sessionIds: [] }], archivedSessionIds: new Set() }
      if (name === 'sessionQuery') return { listSessions: async () => [] }
      return undefined
    },
  }
  await assert.rejects(() => store.archiveMemory(owner.id, 'agent-archived'), /archived only by the owner/)
  await assert.rejects(() => store.migrateMemory(owner.id, { domainKey: open, from: closed }), /migrated only by the owner/)
  await assert.rejects(() => store.revertMemory(owner.id, { domain: 'project', domainKey: closed }), /migrated only by the owner/)
  assert.equal(store.getMemory(owner.id).archivedAt ?? null, null)
  assert.equal(store.getMemory(owner.id).domainKey, owner.domainKey)

  const dry = await migrateWorkspaceMemories({ ctx, store, from: closed, to: open, dryRun: true })
  assert.deepEqual(dry.ids, [derived.id], '迁移预览不能选到人工记忆')
  const migrated = await migrateWorkspaceMemories({ ctx, store, from: closed, to: open })
  assert.equal(migrated.moved, 1)
  let om = store.getMemory(owner.id)
  assert.equal(om.domainKey, owner.domainKey)
  assert.equal(om.archivedAt ?? null, null)
  assert.equal(om.migratedFrom ?? null, null)
  assert.equal(store.getMemory(derived.id).domainKey, open)

  const arc = await archiveClosedWorkspaceMemories({ ctx, store })
  assert.equal(arc.archived, 0, '关闭旧工作区不能把人工条存档')
  om = store.getMemory(owner.id)
  assert.equal(om.archivedAt ?? null, null)
  assert.equal(om.domainKey, owner.domainKey)
})

await ta('审计修复：memory_update 无变化不计名额，冲突不改值不计数，成功才结清 finding/计入', async () => {
  const store = await v3store()
  const m = await v3mem(store, { content: '原始正文', summary: '原始摘要', salience: 0.5, recall: 'passive' })
  await store.addFinding({ id: 'f-upd', runId: 'r', type: 'vague', memoryIds: [m.id], summary: '待核', suggestedAction: 'memory_update', confidence: 'high', status: 'open', createdAt: Date.now() })
  const state = createState()
  const config = { s2SalienceMaxWritesPerRun: 1 }
  const upd = buildS2ToolSpecs({ store, state, ctx: {}, config }).find((x) => x.name === 'memory_update')
  const noop = await upd.execute({ memoryId: m.id, content: '原始正文', summary: '原始摘要', salience: 0.5, recall: 'passive' })
  assert.equal(noop.status, 'unchanged')
  assert.equal(state.salienceWrites ?? 0, 0)
  assert.equal(state.changes, 0)
  assert.equal(store.openFindings().length, 1)

  const stale = store.getMemory(m.id)
  await store.patchMemory(m.id, { confidence: 0.75 })
  const realGet = store.getMemory.bind(store)
  store.getMemory = (id) => (id === m.id ? stale : realGet(id))
  let rc
  try {
    rc = await upd.execute({ memoryId: m.id, salience: 0.9 })
  } finally {
    store.getMemory = realGet
  }
  assert.equal(rc.status, 'conflicted')
  assert.equal(state.salienceWrites ?? 0, 0)
  assert.equal(state.changes, 0)
  let after = store.getMemory(m.id)
  assert.equal(after.confidence, 0.75)
  assert.equal(after.salience, 0.5)
  assert.equal(after.questioned, true)
  assert.equal(after.questionedBy, 's2-update')
  assert.equal(store.openFindings().length, 1, '冲突没改到内容，不能结清 finding')

  const ok = await upd.execute({ memoryId: m.id, salience: 0.9 })
  assert.equal(ok.status, 'updated')
  assert.equal(state.salienceWrites, 1)
  assert.equal(store.getMemory(m.id).salience, 0.9)
  assert.equal(store.openFindings().length, 0)
  assert.equal(state.changes, 1)
  await assert.rejects(() => upd.execute({ memoryId: m.id, salience: 0.95 }), /exhausted/)
  assert.equal(store.getMemory(m.id).salience, 0.9)
  const ed = await upd.execute({ memoryId: m.id, content: '修订后的正文' })
  assert.equal(ed.status, 'updated')
  assert.equal(store.getMemory(m.id).content, '修订后的正文')
  assert.equal(state.salienceWrites, 1)
  assert.equal(state.changes, 2)
})

await ta('审计修复：memory_save 的 task 领域只从唯一会话推断，不再回退到 cwd/taskSessionId', async () => {
  const store = await v3store()
  const state = createState()
  state.cwd = 'D:\\workspace'
  state.taskSessionId = 'task-x'
  state.sessionIds = ['sess-a']
  const save = buildS2ToolSpecs({ store, state, ctx: {}, config: {} }).find((x) => x.name === 'memory_save')
  const r = await save.execute({ content: '任务内约定', domain: 'task' })
  const rec = store.getMemory(r.id)
  assert.equal(rec.domain, 'task')
  assert.equal(rec.domainKey, 'sess-a')

  const beforeCount = store.memories.size
  state.sessionIds = ['a', 'b']
  await assert.rejects(() => save.execute({ content: '无法推断的', domain: 'task' }), /domain=task needs domainKey/)
  assert.equal(store.memories.size, beforeCount)
  const explicit = await save.execute({ content: '显式会话约定', domain: 'task', domainKey: 'sess-b' })
  assert.equal(store.getMemory(explicit.id).domainKey, 'sess-b')
  state.sessionIds = []
  await assert.rejects(() => save.execute({ content: '空会话', domain: 'task' }), /domain=task needs domainKey/)
  const proj = await save.execute({ content: '工作区约定', domain: 'project' })
  assert.equal(store.getMemory(proj.id).domainKey, 'D:\\workspace')
})

await ta('审计修复：已归档/失效/过时/合并条目不再进入 backlog、举旗统计或 tidy', async () => {
  const now = 2_000_000_000_000
  const old = now - 8 * 86400000
  const mk = (id, over = {}) => ({ id, content: 'c-' + id, summary: 's-' + id, domain: 'project', domainKey: 'D:\\p', validity: 'valid', needsReview: true, updatedAt: old, createdAt: old, ...over })
  const samples = [
    mk('active'),
    mk('invalid', { validity: 'invalid' }),
    mk('stale', { validity: 'stale' }),
    mk('archived', { archivedAt: old }),
    mk('merged', { mergedInto: 'active' }),
    mk('questioned', { needsReview: false, questioned: true }),
  ]
  const hits = detectBacklog(samples, { backlogDays: 7, now })
  assert.deepEqual(hits.map((h) => h.memoryIds[0]).sort(), ['active', 'questioned'])
  assert.equal(hits.find((h) => h.memoryIds[0] === 'questioned').type, 'review-backlog')
  const store = await v3store()
  for (const m of samples) store.memories.m.set(m.id, m)
  assert.deepEqual(store.flaggedMemories().map((m) => m.id).sort(), ['active', 'questioned'], '状态只统计仍可处理的举旗条目')

  const tidyOk = { id: 'd', domain: 'project', validity: 'valid', origin: 'derived', keywords: [] }
  assert.equal(needsTidy(tidyOk), true)
  assert.equal(needsTidy({ ...tidyOk, keywords: ['已有'] }), false)
  for (const over of [{ archivedAt: old }, { validity: 'invalid' }, { validity: 'stale' }, { mergedInto: 'x' }, { origin: 'owner' }]) {
    assert.equal(needsTidy({ ...tidyOk, ...over }), false, JSON.stringify(over))
  }
  const r = await runTidy({ ctx: {}, store, config: {}, memories: [samples[2], samples[3], samples[4], { ...tidyOk, id: 'owner-x', origin: 'owner' }] })
  assert.deepEqual(r, { applied: 0, skipped: 'empty' })
})

await ta('审计修复：迟到举旗不刷新已退场条目的 updatedAt，活跃条目的举旗正常刷新', async () => {
  const store = await v3store()
  const old = 1_234_567_890
  const m = await v3mem(store, { content: '已退场的正文' })
  store.memories.m.set(m.id, { ...store.getMemory(m.id), validity: 'invalid', updatedAt: old, version: 3 })
  await store.questionMemory(m.id, { by: 'verify:stale', note: '迟到冲突' })
  let after = store.getMemory(m.id)
  assert.equal(after.updatedAt, old)
  assert.equal(after.questioned, true)
  assert.equal(after.version, 4)
  const merged = await v3mem(store, { content: '已合并的正文' })
  store.memories.m.set(merged.id, { ...store.getMemory(merged.id), mergedInto: 'other', updatedAt: old, version: 2 })
  await store.questionMemory(merged.id, { by: 'verify:stale' })
  assert.equal(store.getMemory(merged.id).updatedAt, old)
  assert.equal(store.getMemory(merged.id).questioned, true)
  const active = await v3mem(store, { content: '仍有效的正文' })
  store.memories.m.set(active.id, { ...store.getMemory(active.id), updatedAt: old })
  const beforeNow = Date.now()
  await store.questionMemory(active.id, { by: 'verify:stale' })
  assert.ok(store.getMemory(active.id).updatedAt >= beforeNow)
})

await ta('审计修复：timer 取批被并发跳过时不推进扫描游标或整扫时间，成功后才推进', async () => {
  const store = await v3store()
  const ctx = {
    logger: { warn() {}, info() {} },
    get(name) {
      if (name === 'sessionQuery') return { listSessions: async () => [{ header: { id: 's1', cwd: 'D:\\p' }, live: true, persisted: false }] }
      if (name === 'workspaceRegistry') return { list: () => [{ path: 'D:\\p', sessionIds: ['s1'] }], archivedSessionIds: new Set() }
      return undefined
    },
  }
  const config = { s2Enabled: true, mode: 'default', s2MaxSessionsPerRun: 1, s2FullScanIntervalMs: 1, s2BacklogDays: 7 }
  const sched = makeScheduler({ ctx, store, config, defineTool: (s) => s })
  const timerSlot = sched.slots.get('timer')
  let received = null
  timerSlot.submit = async (task) => {
    received = task
    return { status: 'skipped', detail: 'duplicate timer:timer' }
  }
  const r = await sched.tickTimer()
  assert.equal(r.status, 'skipped')
  assert.equal(received.role, 'timer')
  assert.deepEqual(received.sessionIds, ['s1'])
  let st = store.getS2State()
  assert.equal(st.lastScanCursor ?? null, null)
  assert.equal(st.lastFullScanAt ?? 0, 0)
  for (const bad of ['failed', 'partial']) {
    timerSlot.submit = async () => ({ status: bad })
    const rb = await sched.tickTimer()
    assert.equal(rb.status, bad)
    st = store.getS2State()
    assert.equal(st.lastScanCursor ?? null, null, bad + ' 不推进游标')
    assert.equal(st.lastFullScanAt ?? 0, 0, bad + ' 不记整扫完成')
  }
  timerSlot.submit = async (task) => {
    received = task
    return { status: 'completed' }
  }
  const r2 = await sched.tickTimer()
  assert.equal(r2.status, 'completed')
  st = store.getS2State()
  assert.equal(st.lastScanCursor, null)
  assert.ok(st.lastFullScanAt > 0)
  await sched.disposeAll()
})

await ta('⑧ 每日遗忘定时器：默认 24h、首次 15s、unref、在途去重、错误续排、stop 清理', async () => {
  assert.equal(FORGET_SWEEP_INTERVAL_MS, 86400000)
  assert.equal(FORGET_SWEEP_INITIAL_DELAY_MS, 15000)
  assert.equal(forgetSweepInterval({}), FORGET_SWEEP_INTERVAL_MS)
  assert.equal(forgetSweepInterval({ s2ForgetSweepIntervalMs: 0 }), FORGET_SWEEP_INTERVAL_MS)
  assert.equal(forgetSweepInterval({ s2ForgetSweepIntervalMs: 1000 }), 1000)
  const timers = new Map()
  let seq = 0
  let unrefCalls = 0
  const setTimeoutFn = (fn, ms) => {
    const token = { id: ++seq }
    token.unref = () => { unrefCalls++ }
    timers.set(token.id, { fn, ms, token })
    return token
  }
  const clearTimeoutFn = (token) => { timers.delete(token.id) }
  const fire = async (token) => {
    const t = timers.get(token.id)
    timers.delete(token.id)
    t.fn()
    await new Promise((r) => setImmediate(r))
  }
  const logs = { info: [], warn: [] }
  const ctx = { logger: { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m) } }
  let now = 1000
  let calls = 0
  let fail = false
  let gate = null
  const run = async () => {
    calls++
    if (gate) await gate
    if (fail) throw new Error('boom')
    return { eligible: 0, forgotten: 2, scanned: 2 }
  }
  const sweeper = createForgetSweeper({ store: {}, config: {}, ctx, now: () => now, run, setTimeoutFn, clearTimeoutFn })
  sweeper.start()
  assert.equal(timers.size, 1)
  const first = [...timers.values()][0]
  assert.equal(first.ms, 15000)
  assert.equal(first.token.unref(), undefined)
  assert.ok(unrefCalls >= 1, '定时器必须 unref，不能阻止进程退出')
  sweeper.start()
  assert.equal(timers.size, 1, '重复 start 不能重排已有 timer')
  await fire(first.token)
  assert.equal(calls, 1)
  let s = sweeper.status()
  assert.equal(s.sweeps, 1)
  assert.equal(s.lastForgotten, 2)
  assert.equal(s.lastEligible, 0)
  assert.equal(s.running, false)
  assert.equal(timers.size, 1)
  let next = [...timers.values()][0]
  assert.equal(next.ms, 86400000)
  assert.ok(logs.info.some((l) => String(l).includes('[tluo-memory]')), '成功清理写摘要日志')

  fail = true
  await fire(next.token)
  assert.equal(calls, 2)
  s = sweeper.status()
  assert.equal(s.sweeps, 1)
  assert.match(s.lastError, /boom/)
  assert.ok(logs.warn.some((l) => String(l).includes('[tluo-memory]')))
  assert.equal(timers.size, 1, '失败后仍须续排')
  next = [...timers.values()][0]
  assert.equal(next.ms, 86400000)

  fail = false
  await fire(next.token)
  s = sweeper.status()
  assert.equal(s.sweeps, 2)
  assert.equal(s.lastError, null)
  next = [...timers.values()][0]
  let release
  gate = new Promise((r) => { release = r })
  timers.delete(next.token.id)
  const p1 = sweeper.tick()
  const p2 = sweeper.tick()
  assert.equal(p1, p2, '在途 tick 必须复用同一个 Promise')
  assert.equal(sweeper.status().running, true)
  const callsBefore = calls
  await new Promise((r) => setImmediate(r))
  assert.equal(calls, callsBefore + 1)
  release()
  await p1
  s = sweeper.status()
  assert.equal(s.running, false)
  assert.equal(timers.size, 1)
  next = [...timers.values()][0]
  assert.equal(next.ms, 86400000)
  sweeper.stop()
  assert.equal(timers.size, 0)
  assert.equal(sweeper.status().scheduled, false)
  sweeper.start()
  assert.equal(timers.size, 0, 'stop 后不能重新排')
  assert.equal(await sweeper.tick(), null)

  const custom = createForgetSweeper({ config: { s2ForgetSweepIntervalMs: 5000 }, run: async () => ({}), setTimeoutFn, clearTimeoutFn })
  custom.start()
  assert.equal([...timers.values()][0].ms, 5000)
  custom.stop()
})

console.log('[merge proposals + ui bridge]')

await ta('合并申请：人工+系统只提交申请不改原文，面板批准后保留人工来源，其他冲突申请自动驳回', async () => {
  const store = await v3store()
  const manual = createManualMemoryApi({ store })
  const proposals = createMergeProposalApi({ store })
  const owner = await manual.save({
    scope: 'workspace',
    scopeKey: 'D:\\p',
    content: '人工原文：部署必须走灰度和双人复核',
    summary: '人工发布规则',
    keywords: ['发布', '人工'],
    confidence: 0.9,
  })
  const derived = await v3mem(store, {
    domain: owner.domain,
    domainKey: owner.domainKey,
    content: '系统草稿：上线前先灰度，关键变更需要复核',
    summary: '系统草稿',
    confidence: 0.6,
  })
  const extra = await v3mem(store, {
    domain: owner.domain,
    domainKey: owner.domainKey,
    content: '系统补充：发布前要双人复核',
    summary: '系统补充',
    confidence: 0.7,
  })
  const other = await v3mem(store, { domain: 'project', domainKey: 'D:\\q', content: '其他工作区', summary: '其他' })
  await store.questionMemory(extra.id, { by: 's2', note: '旧疑点' })

  await assert.rejects(
    () => proposals.request({ keepId: derived.id, mergeIds: [extra.id], content: '没有人工参与' }),
    /only for merges involving an owner manual memory/,
  )
  await assert.rejects(
    () => proposals.request({ keepId: owner.id, mergeIds: [derived.id, other.id], content: '跨工作区' }),
    /refusing cross-domain merge proposal/,
  )
  await assert.rejects(
    () => proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '   ' }),
    /merged content is required/,
  )
  const before = store.stats()
  const p1 = await proposals.request({
    keepId: derived.id,
    mergeIds: [owner.id, extra.id, owner.id],
    content: '合并草稿正文',
    summary: '合并草稿摘要',
    reason: '重复表达',
    requestedBy: 's2-test',
  })
  assert.equal(p1.status, 'pending')
  assert.deepEqual(p1.mergeIds, [owner.id, extra.id])
  assert.equal(p1.reason, '重复表达')
  assert.equal(p1.requestedBy, 's2-test')
  assert.equal(store.getMemory(derived.id).origin, 'derived')
  assert.equal(store.getMemory(derived.id).content, '系统草稿：上线前先灰度，关键变更需要复核')
  assert.equal(store.getMemory(owner.id).content, '人工原文：部署必须走灰度和双人复核')
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  assert.equal(store.getMemory(extra.id).mergedInto, null)
  const dup = await proposals.request({
    keepId: derived.id,
    mergeIds: [extra.id, owner.id],
    content: '另一份草稿不应另开申请',
  })
  assert.equal(dup.id, p1.id, '同一 keep/merge 集合的 pending 申请应复用')
  assert.equal((await proposals.list({ status: 'pending' })).length, 1)

  const specs = buildS2ToolSpecs({ store, state: createState(), ctx: {}, config: {} })
  const merge = specs.find((x) => x.name === 'memory_merge')
  assert.ok(merge.parameters.reason, 'memory_merge 应接受可选 reason')
  const asked = await merge.execute({
    keep: owner.id,
    merge: [derived.id],
    content: '把系统草稿并入人工条',
    summary: '人工合并摘要',
    reason: '人工发布规则覆盖草稿',
  })
  assert.equal(asked.status, 'owner-approval-required')
  assert.deepEqual(asked.merged, [])
  assert.ok(asked.proposalId)
  const p2 = await proposals.get(asked.proposalId)
  assert.equal(p2.status, 'pending')
  assert.equal(p2.keepId, owner.id)
  assert.equal(p2.reason, '人工发布规则覆盖草稿')
  assert.equal(p2.requestedBy, 's2-merge')
  assert.equal(store.getMemory(derived.id).mergedInto, null)
  assert.equal(store.getMemory(owner.id).content, '人工原文：部署必须走灰度和双人复核')
  assert.equal(store.stats().memories, before.memories, '提交申请不新增/不合并记忆')
  assert.equal(store.getMemory(derived.id).version, 1, '提交申请不改版本')
  assert.equal((await proposals.list({ status: 'pending' })).length, 2)

  const statusTool = s2AdminToolSpecs({ store, runner: { busy: false, lastRun: null }, config: { mode: 'default' }, ctx: {} }).find(
    (x) => x.name === 'memory_s2_status',
  )
  const statusView = await statusTool.execute()
  assert.equal(statusView.pendingMergeProposals, 2)
  assert.match(statusView.text, /等待 owner 审批的合并申请 2 条/)

  const feedbackRows = [
    ['f1', { id: 'f1', kind: 'judged', source: 'idle', memoryId: 'm1', score: null, note: '判断不了', createdAt: 30 }],
    ['f2', { id: 'f2', kind: 'judged', source: 'idle', memoryId: 'm2', score: 0.8, note: '有帮助', createdAt: 20 }],
    ['f3', { id: 'f3', kind: 'read', source: 'resident', memoryId: 'm2', score: undefined, note: '', createdAt: 10 }],
  ]
  for (const [k, v] of feedbackRows) await store.feedback.put(k, v)
  await store.runs.put('run-1', {
    id: 'run-1',
    role: 'timer',
    status: 'completed',
    detail: 'ok',
    changes: 2,
    findings: 1,
    startedAt: 200,
    endedAt: 300,
    scan: { scanned: 5, error: null },
  })
  let triggered = null
  const maintenance = {
    trigger: async (job) => {
      triggered = job
      return { accepted: true, status: 'queued', detail: 'queued by test' }
    },
  }
  const runner = {
    lastRun: { runId: 'run-1', role: 'timer', status: 'completed', detail: 'ok', changes: 2, findings: 1, startedAt: 200, endedAt: 300 },
    snapshot: () => ({ running: false }),
  }
  const bridge = createUiBridge({
    store,
    config: {
      enabled: true,
      mode: 'default',
      s2Enabled: true,
      s2AutoTriggers: true,
      s2IdleDelayMs: 300000,
      s2IdleCooldownMs: 7200000,
      s2ForgetRetentionDays: 30,
    },
    manual,
    mergeProposals: proposals,
    runner,
    maintenance,
    ctx: { get: (name) => (name === 'workspaceRegistry' ? { list: () => [{ path: 'D:\\p', name: '项目 P' }] } : undefined) },
  })
  const listed = await bridge.handlers['proposals.list']()
  assert.equal(listed.length, 2)
  const shown1 = listed.find((p) => p.id === p1.id)
  assert.equal(shown1.applicable, true)
  assert.equal(shown1.keep.content, '系统草稿：上线前先灰度，关键变更需要复核')
  assert.equal(shown1.merge.length, 2)
  assert.equal(shown1.merge.find((m) => m.id === owner.id).content, '人工原文：部署必须走灰度和双人复核')
  assert.equal(Object.hasOwn(shown1.keep, 'provenance'), false, '桥返回白名单字段，不泄露内部溯源')
  assert.equal(Object.hasOwn(shown1.merge[0], 'provenance'), false)

  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.stats.memories, before.memories)
  assert.equal(dash.ownerManual.total, 1)
  assert.equal(dash.ownerManual.active, 1)
  assert.equal(dash.proposals.pending, 2)
  assert.equal(dash.feedback.total, 3)
  assert.equal(dash.feedback.judgedCount, 2)
  assert.equal(dash.feedback.scoredJudgedCount, 1)
  assert.equal(dash.feedback.scoredJudged[0].score, 0.8)
  assert.deepEqual(dash.feedback.recentJudged.map((r) => r.score), [null, 0.8])
  assert.equal(dash.s2.enabled, true)
  assert.equal(dash.s2.autoTriggers, true)
  assert.equal(dash.s2.running, false, 'running 是布尔值；空闲时 snapshot 对象仍存在，不能被当作运行中')
  assert.deepEqual(dash.s2.snapshot, { running: false }, '空闲快照单独放在 snapshot 字段供明细展示')
  assert.equal(dash.s2.lastRun.runId, 'run-1')
  assert.equal(dash.recentRuns[0].scan.scanned, 5)
  assert.deepEqual(dash.workspaces, [{ path: 'D:\\p', name: '项目 P' }])
  assert.equal(dash.config.s2IdleDelayMs, 300000)
  assert.equal(dash.maintenanceAvailable, true)

  await assert.rejects(() => bridge.handlers['run.start']({ scope: 'bogus' }), /scope must be/)
  await assert.rejects(() => bridge.handlers['run.start']({ scope: 'session' }), /sessionId is required/)
  await assert.rejects(() => bridge.handlers['run.start']({ scope: 'workspace' }), /cwd is required/)
  const started = await bridge.handlers['run.start']({ scope: 'workspace', cwd: '  D:\\p  ' })
  assert.equal(started.accepted, true)
  assert.deepEqual(triggered, { scope: 'workspace', sessionId: '', cwd: 'D:\\p', source: 'owner' })
  await bridge.handlers['run.start']({ scope: 'all' })
  assert.equal(triggered.scope, 'all')
  await bridge.handlers['run.start']({ scope: 'session', sessionId: '  sess-9  ' })
  assert.equal(triggered.sessionId, 'sess-9')

  const approved = await bridge.handlers['proposals.approve']({
    id: p1.id,
    content: '人工审定后的合并正文：发布必须灰度并双人复核。',
    summary: '人工审定的发布规则',
    note: '同意合并',
  })
  assert.equal(approved.memoryId, derived.id)
  assert.equal(approved.origin, 'owner')
  assert.equal(approved.proposal.status, 'approved')
  const merged = store.getMemory(derived.id)
  assert.equal(merged.origin, 'owner', '合并进来的条目含人工来源，结果继续受人工保护')
  assert.equal(merged.content, '人工审定后的合并正文：发布必须灰度并双人复核。')
  assert.equal(merged.summary, '人工审定的发布规则')
  assert.equal(merged.mergedInto, null)
  assert.equal(merged.confidence, 0.6, '取参与者最低置信度')
  assert.equal(merged.questioned, true, '任一参与者原本被举旗，合并结果仍标记被质疑')
  assert.equal(merged.questionedBy, 'owner-merge')
  assert.ok(merged.version > 1, '批准合并会修改 keep 并写入新版本')
  assert.equal(merged.decidedBy, undefined, '记忆本身不带申请审批字段')
  const victimOwner = store.getMemory(owner.id)
  assert.equal(victimOwner.origin, 'owner')
  assert.equal(victimOwner.content, '人工原文：部署必须走灰度和双人复核', '批准合并也不会改写被并入的人工原文')
  assert.equal(victimOwner.mergedInto, derived.id)
  assert.equal(store.getMemory(extra.id).mergedInto, derived.id)
  assert.equal(store.getMemory(extra.id).content, '系统补充：发布前要双人复核')
  const decided1 = await proposals.get(p1.id)
  assert.equal(decided1.status, 'approved')
  assert.equal(decided1.decidedBy, 'owner')
  assert.equal(decided1.decideNote, '同意合并')
  assert.equal(decided1.resultMemoryId, derived.id)
  assert.equal(decided1.content, '人工审定后的合并正文：发布必须灰度并双人复核。')
  const decided2 = await proposals.get(p2.id)
  assert.equal(decided2.status, 'rejected', '另一条引用了被并入条目的申请不能再原样执行')
  assert.equal(decided2.decidedBy, 'system')
  assert.equal(decided2.decideNote, '相关记忆已被另一条合并申请处理')
  await assert.rejects(() => bridge.handlers['proposals.approve']({ id: p1.id }), /already approved/)
  await assert.rejects(() => bridge.handlers['proposals.reject']({ id: p1.id }), /already approved/)
  const afterDash = await bridge.handlers.dashboard()
  assert.equal(afterDash.proposals.pending, 0)
  assert.equal(afterDash.proposals.approved, 1)
  assert.equal(afterDash.proposals.rejected, 1)
  assert.equal(afterDash.ownerManual.total, 2, '被并入的原人工条仍留痕，合并结果也成为新的人工条')
  assert.equal(afterDash.ownerManual.active, 1, '合并结果现在也是 owner 人工条')
  const update = specs.find((x) => x.name === 'memory_update')
  await assert.rejects(
    () => update.execute({ memoryId: derived.id, content: 'agent 想改写合并结果' }),
    /read-only for agents/,
  )
  assert.equal(store.getMemory(derived.id).content, '人工审定后的合并正文：发布必须灰度并双人复核。')
})

await ta('合并申请：拒绝审批不改记忆；参与者退场或主条丢失时拒绝批准并提示驳回', async () => {
  const store = await v3store()
  const manual = createManualMemoryApi({ store })
  const proposals = createMergeProposalApi({ store })
  const owner = await manual.save({ scope: 'global', content: '全局人工约定：先结论后理由', summary: '全局人工约定', confidence: 0.8 })
  const derived = await v3mem(store, {
    domain: owner.domain,
    domainKey: owner.domainKey,
    content: '系统提炼的全局偏好',
    summary: '系统偏好',
    confidence: 0.5,
  })
  const pReject = await proposals.request({
    keepId: derived.id,
    mergeIds: [owner.id],
    content: '不建议合并的正文',
    summary: '不建议合并',
    reason: '看似重复',
  })
  const bridge = createUiBridge({ store, config: {}, manual, mergeProposals: proposals })
  const rejected = await bridge.handlers['proposals.reject']({ id: pReject.id, note: '不要合并' })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.decidedBy, 'owner')
  assert.equal(rejected.decideNote, '不要合并')
  assert.equal(store.getMemory(derived.id).content, '系统提炼的全局偏好')
  assert.equal(store.getMemory(derived.id).origin, 'derived')
  assert.equal(store.getMemory(owner.id).content, '全局人工约定：先结论后理由')
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  await assert.rejects(() => proposals.reject(pReject.id, {}), /already rejected/)
  await assert.rejects(() => proposals.approve(pReject.id, {}), /already rejected/)
  await assert.rejects(() => proposals.reject('mprop-missing', {}), /merge proposal not found/)
  await assert.rejects(() => proposals.approve('mprop-missing', {}), /merge proposal not found/)

  const pStale = await proposals.request({
    keepId: derived.id,
    mergeIds: [owner.id],
    content: '第二次申请',
    summary: '第二次',
  })
  assert.notEqual(pStale.id, pReject.id)
  await store.patchMemory(owner.id, { validity: 'stale' })
  const shown = await bridge.handlers['proposals.list']()
  assert.equal(shown.find((p) => p.id === pStale.id).applicable, false, '参与者在申请后失效，面板不能标为可批准')
  await assert.rejects(() => bridge.handlers['proposals.approve']({ id: pStale.id }), /no longer active; reject it instead/)
  assert.equal(store.getMemory(owner.id).content, '全局人工约定：先结论后理由')
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  assert.equal((await proposals.get(pStale.id)).status, 'pending', '批准失败不改申请状态，owner 还能选择驳回')
  const blockedDash = await bridge.handlers.dashboard()
  assert.equal(blockedDash.proposals.pending, 1)
  await store.patchMemory(owner.id, { validity: 'valid' })
  store.memories.m.delete(owner.id)
  await assert.rejects(() => proposals.approve(pStale.id, {}), /gone; reject it instead/)
  assert.equal((await proposals.get(pStale.id)).status, 'pending')
  const rejectedAfter = await proposals.reject(pStale.id, { note: '原条已不在' })
  assert.equal(rejectedAfter.status, 'rejected')
})

function httpJsonRequest(port, { method = 'POST', path = UI_RPC_PATH, headers = {}, body, omitHost = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const h = {
      ...(omitHost ? {} : { host: `127.0.0.1:${port}` }),
      ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      ...headers,
    }
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: h, setHost: !omitHost }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          /* non-JSON errors are inspected through text */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function serveRoute(route) {
  const server = createServer((req, res) => {
    Promise.resolve(route.handler(req, res)).catch((err) => {
      res.statusCode = 500
      res.end(String(err?.message || err))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

await ta('设置面板后端：人工记忆/置顶/遗忘/概览全部可用，删除仅限显式确认的人工条', async () => {
  const store = await v3store()
  const manual = createManualMemoryApi({ store })
  const pinned = createPinnedApi({ store })
  const sweeper = { status: () => ({ enabled: true, scheduled: true, sweeps: 2, lastError: null, lastForgotten: 0 }) }
  const config = {
    enabled: true,
    mode: 'default',
    s2Enabled: false,
    s2AutoTriggers: false,
    auditEnabled: false,
    verifyEnabled: true,
    s2ResidentEnabled: false,
    s2ForgetSweepEnabled: true,
    s2ForgetSweepIntervalMs: 86400000,
    s2ForgetRetentionDays: 30,
    s2FeedbackRetentionDays: 30,
  }
  const forget = createForgetApi({ store, config, sweeper })
  const bridge = createUiBridge({
    store,
    config,
    manual,
    pinned,
    forget,
    ctx: { get: (name) => (name === 'workspaceRegistry' ? { list: () => [{ path: 'D:\\p', name: '项目 P' }] } : undefined) },
  })
  const created = await bridge.handlers['manual.save']({
    scope: 'global',
    content: '人工全局偏好：回答先给结论',
    summary: '先给结论',
    keywords: ['表达', '人工'],
    confidence: 0.85,
  })
  assert.equal(created.origin, 'owner')
  assert.equal(created.domain, 'owner')
  assert.equal(created.domainKey, '')
  assert.equal(created.recall, 'unlisted')
  assert.equal(created.salience, 0.5)
  assert.equal(Object.hasOwn(created, 'provenance'), false)
  const edited = await bridge.handlers['manual.save']({
    id: created.id,
    scope: 'global',
    content: '人工全局偏好：先给结论，再列理由',
    summary: '先结论后理由',
    keywords: ['表达'],
    confidence: 0.9,
  })
  assert.equal(edited.id, created.id)
  assert.equal(edited.content, '人工全局偏好：先给结论，再列理由')
  assert.equal(edited.summary, '先结论后理由')
  assert.equal(edited.confidence, 0.9)
  assert.equal(edited.origin, 'owner')
  assert.deepEqual((await bridge.handlers['manual.list']()).map((m) => m.id), [created.id])
  await assert.rejects(() => bridge.handlers['manual.save']({ scope: 'global', content: '   ' }), /content is required/)
  await assert.rejects(
    () => bridge.handlers['manual.save']({ scope: 'workspace', scopeKey: '', content: '缺工作区' }),
    /scopeKey is required|needs/,
  )
  const derived = await v3mem(store, { content: '普通系统记忆', summary: '普通系统记忆' })
  await assert.rejects(() => bridge.handlers['manual.save']({ id: derived.id, scope: 'project', content: '冒充人工' }), /owner|manual/i)
  assert.equal(store.getMemory(derived.id).content, '普通系统记忆')
  // 旧 domain=owner 的 derived 不能出现在人工记忆列表里，也不能通过人工删除接口删除。
  await v3mem(store, { domain: 'owner', domainKey: '', content: '旧系统提炼的关于主人的偏好', summary: '旧偏好' })
  assert.deepEqual((await bridge.handlers['manual.list']()).map((m) => m.id), [created.id])
  await assert.rejects(
    () => bridge.handlers['manual.delete']({ id: derived.id, confirm: true }),
    /owner manual memory not found/,
  )
  assert.ok(store.getMemory(derived.id))

  const pin = await bridge.handlers['pinned.set']({ scope: 'global', content: '置顶约定：回答保持中文' })
  assert.ok(pin.id)
  assert.equal(pin.scope, 'global')
  assert.equal(pin.scopeKey, '')
  await bridge.handlers['pinned.set']({ scope: 'workspace', scopeKey: 'D:\\p', content: '本工作区先查日志再改代码' })
  await assert.rejects(() => bridge.handlers['pinned.set']({ scope: 'workspace', content: '缺 key' }), /scopeKey is required/)
  await assert.rejects(() => bridge.handlers['pinned.set']({ scope: 'bogus', content: '坏 scope' }), /scope must be/)
  const pins = await bridge.handlers['pinned.list']()
  assert.equal(pins.length, 2)
  assert.equal((await bridge.handlers['pinned.list']({ scope: 'global' })).length, 1)
  assert.equal((await bridge.handlers['pinned.list']({ scope: 'workspace', scopeKey: 'D:\\p' })).length, 1)
  const pin2 = await bridge.handlers['pinned.set']({
    id: pin.id,
    scope: 'session',
    scopeKey: 'sess-1',
    content: '本会话只做排查',
  })
  assert.equal(pin2.id, pin.id)
  assert.equal(pin2.scope, 'session')
  assert.equal((await bridge.handlers['pinned.list']({ scope: 'session', scopeKey: 'sess-1' }))[0].content, '本会话只做排查')
  assert.deepEqual(await bridge.handlers['pinned.remove']({ id: pin.id }), { id: pin.id, removed: true })
  assert.deepEqual(await bridge.handlers['pinned.remove']({ id: pin.id }), { id: pin.id, removed: false })
  await assert.rejects(() => bridge.handlers['pinned.remove']({}), /pinned id is required/)

  // 一个到期的已退场 derived、一个仍活跃的 derived，以及刚录入的 owner 人工条。
  const stale = await v3mem(store, { content: '已过期且已退场的系统记忆', summary: '待遗忘' })
  const old = Date.now() - 31 * 24 * 60 * 60 * 1000
  store.memories.m.set(stale.id, { ...store.getMemory(stale.id), validity: 'invalid', updatedAt: old })
  await store.feedback.put('f1', { id: 'f1', kind: 'judged', source: 'idle', memoryId: 'm1', score: null, note: '判断不了', createdAt: 30 })
  await store.feedback.put('f2', { id: 'f2', kind: 'judged', source: 'idle', memoryId: 'm2', score: 0.8, note: '有帮助', createdAt: 20 })
  await store.feedback.put('f3', { id: 'f3', kind: 'read', source: 'resident', memoryId: 'm2', note: '', createdAt: 10 })

  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.version, DOMAIN_VERSION)
  assert.equal(dash.ownerManual.total, 1)
  assert.equal(dash.ownerManual.active, 1)
  assert.equal(dash.pins.total, 1)
  assert.equal(dash.forget.preview.count, 1)
  assert.deepEqual(dash.forget.preview.ids, [stale.id])
  assert.equal(dash.forget.retentionDays, 30)
  assert.equal(dash.forget.logCount, 0)
  assert.equal(dash.forget.timer.sweeps, 2)
  assert.equal(dash.feedback.total, 3)
  assert.equal(dash.feedback.judgedCount, 2)
  assert.equal(dash.feedback.scoredJudgedCount, 1)
  assert.deepEqual(dash.feedback.recentJudged.map((r) => r.score), [null, 0.8])
  assert.equal(dash.s2.enabled, false)
  assert.equal(dash.s2.autoTriggers, false)
  assert.equal(dash.maintenanceAvailable, false)
  assert.equal(dash.config.mode, 'default')
  assert.equal(dash.config.s2ResidentEnabled, false)
  assert.equal(dash.config.s2ForgetSweepEnabled, true)
  await assert.rejects(() => bridge.handlers['run.start']({ scope: 'all' }), /memoryMaintenance service is unavailable/)
  const preview = await bridge.handlers['forget.preview']()
  assert.equal(preview.count, 1)
  const swept = await bridge.handlers['forget.sweep']()
  assert.equal(swept.forgotten, 1)
  assert.equal(store.getMemory(stale.id), null)
  assert.ok(store.getMemory(derived.id), '仍活跃的系统记忆不自动清理')
  assert.ok(store.getMemory(created.id), 'owner 人工条不自动清理')
  const log1 = await bridge.handlers['forget.log']({ limit: 100 })
  assert.equal(log1.length, 1)
  assert.equal(log1[0].memoryId, stale.id)
  assert.equal(log1[0].mode, 'auto')
  assert.equal(JSON.stringify(log1).includes('已过期且已退场的系统记忆'), false, '遗忘日志不保存正文')
  const dashAfterSweep = await bridge.handlers.dashboard()
  assert.equal(dashAfterSweep.forget.preview.count, 0)
  assert.equal(dashAfterSweep.forget.logCount, 1)

  await assert.rejects(() => bridge.handlers['manual.delete']({ id: created.id }), /confirm: true/)
  await assert.rejects(() => bridge.handlers['manual.delete']({ id: created.id, confirm: 'yes' }), /confirm: true/)
  assert.ok(store.getMemory(created.id))
  const deleted = await bridge.handlers['manual.delete']({ id: created.id, confirm: true })
  assert.equal(deleted.forgotten, true)
  assert.equal(typeof deleted.cleaned, 'object')
  assert.equal(deleted.cleaned.textFieldsRedacted, 0)
  assert.equal(deleted.cleaned.feedbackRows, 0)
  assert.equal(store.getMemory(created.id), null)
  assert.equal((await bridge.handlers['manual.list']()).length, 0)
  const log2 = await bridge.handlers['forget.log']({ limit: 100 })
  assert.equal(log2.length, 2)
  assert.equal(log2.find((e) => e.memoryId === created.id).reason, 'owner-panel-delete')
  assert.equal(log2.find((e) => e.memoryId === created.id).mode, 'owner')
  const dashEnd = await bridge.handlers.dashboard()
  assert.equal(dashEnd.ownerManual.total, 0)
  assert.equal(dashEnd.forget.logCount, 2)

  assert.equal((await bridge.dispatch('feedback.summary', {})).ok, true)
  assert.equal((await bridge.dispatch('not-an-action', {})).status, 404)
  assert.equal((await bridge.dispatch('toString', {})).status, 404)
  assert.equal((await bridge.dispatch('feedback.summary', [])).status, 400)
  assert.equal((await bridge.dispatch('feedback.summary', 'x')).status, 400)
  const bad = await bridge.dispatch('manual.save', { scope: 'global', content: '' })
  assert.equal(bad.ok, false)
  assert.equal(bad.status, 400)
  assert.match(bad.error, /content is required/)
})

await ta('UI RPC 路由：鉴权+同源检查、POST/JSON/体积限制、成功与错误都不泄露堆栈', async () => {
  let conn = { admit: () => ({ peer: { id: 'test' } }) }
  const bridge = {
    async dispatch(action, payload) {
      if (Array.isArray(payload)) return { ok: false, status: 400, error: 'payload must be a JSON object' }
      if (action === 'echo') return { ok: true, status: 200, value: { got: payload } }
      if (action === 'nope') return { ok: false, status: 404, error: 'unknown action: nope' }
      throw new Error('unexpected action ' + action)
    },
  }
  const route = createUiRoute(bridge, () => conn)
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, UI_RPC_PATH)
  const srv = await serveRoute(route)
  try {
    let r = await httpJsonRequest(srv.port, { body: { action: 'echo', payload: { n: 1 } } })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { ok: true, value: { got: { n: 1 } } })
    assert.match(r.headers['content-type'], /application\/json/)
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.equal(r.headers['referrer-policy'], 'no-referrer')

    r = await httpJsonRequest(srv.port, { method: 'GET', body: undefined })
    assert.equal(r.status, 405)
    assert.equal(r.json.ok, false)

    conn = null
    r = await httpJsonRequest(srv.port, { body: { action: 'echo' } })
    assert.equal(r.status, 503)
    assert.equal(r.json.ok, false)
    conn = { admit: () => ({ rejection: 403 }) }
    r = await httpJsonRequest(srv.port, { body: { action: 'echo' } })
    assert.equal(r.status, 403)
    conn = { admit: () => ({ weird: true }) }
    r = await httpJsonRequest(srv.port, { body: { action: 'echo' } })
    assert.equal(r.status, 503)
    conn = { admit: () => ({ peer: {} }) }

    r = await httpJsonRequest(srv.port, { body: { action: 'echo' }, headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(r.status, 403)
    r = await httpJsonRequest(srv.port, { body: { action: 'echo' }, headers: { origin: 'http://evil.example' } })
    assert.equal(r.status, 403)
    r = await httpJsonRequest(srv.port, {
      body: { action: 'echo', payload: { ok: 1 } },
      headers: { origin: `http://127.0.0.1:${srv.port}`, 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.value.got, { ok: 1 })
    r = await httpJsonRequest(srv.port, { body: { action: 'echo' }, headers: { origin: 'not a url' } })
    assert.equal(r.status, 403)
    r = await httpJsonRequest(srv.port, { body: { action: 'echo' }, headers: { 'sec-fetch-site': 'same-site' } })
    assert.equal(r.status, 200, '同站其他子域不能仅凭 sec-fetch-site 通过，Host/Origin 仍是准绳的补充；这里无 Origin 且 Host 匹配')
    r = await httpJsonRequest(srv.port, { body: '{"action":"echo"' })
    assert.equal(r.status, 400)
    assert.match(r.json.error, /malformed JSON/)
    r = await httpJsonRequest(srv.port, { body: { payload: {} } })
    assert.equal(r.status, 400)
    r = await httpJsonRequest(srv.port, { body: [] })
    assert.equal(r.status, 400)
    r = await httpJsonRequest(srv.port, { body: new Array(1024).join('x') })
    assert.equal(r.status, 400)
    r = await httpJsonRequest(srv.port, { body: { action: 'echo', payload: [] } })
    assert.equal(r.status, 400)
    assert.match(r.json.error, /payload must be a JSON object/)
    r = await httpJsonRequest(srv.port, { body: { action: 'nope' } })
    assert.equal(r.status, 404)
    assert.equal(r.json.error, 'unknown action: nope')
    const oversized = JSON.stringify({ action: 'echo', payload: { pad: 'x'.repeat(129 * 1024) } })
    r = await httpJsonRequest(srv.port, { body: oversized })
    assert.equal(r.status, 413)
    assert.match(r.json.error, /too large/)
  } finally {
    await srv.close()
  }
  // Node 的 HTTP/1.1 解析器会在进入 handler 前拒收缺 Host 的请求；这里直接驱动 handler 验证同源围栏。
  async function invokeDirect(headers, body) {
    const req = {
      method: 'POST',
      headers,
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from(body)
      },
    }
    let out = null
    const res = {
      writeHead(status, responseHeaders) {
        out = { status, headers: responseHeaders }
      },
      end(text) {
        out.text = text
      },
    }
    await route.handler(req, res)
    return out
  }
  let direct = await invokeDirect({}, '{"action":"echo"}')
  assert.equal(direct.status, 403, '缺 Host 必须拒绝')
  direct = await invokeDirect({ host: '   ' }, '{"action":"echo"}')
  assert.equal(direct.status, 403, '空白 Host 必须拒绝')
  direct = await invokeDirect({ host: 'bad host' }, '{"action":"echo"}')
  assert.equal(direct.status, 403, '非法 Host 必须拒绝')
  direct = await invokeDirect({ host: '127.0.0.1:54999', origin: 'http://127.0.0.1:1111' }, '{"action":"echo"}')
  assert.equal(direct.status, 403, 'Origin 的 host 与 Host 不一致必须拒绝')
})

await ta('UI 路由注册：只注入 webServer，随后取 connection；卸载时释放路由', async () => {
  const seen = { outer: [], nested: [], effects: 0 }
  let registered = null
  let routeDisposed = 0
  let authEffectDisposer = null
  let authDisposed = false
  const fakeConnection = { admit: () => ({ peer: {} }) }
  const authCtx = {
    get(name) {
      if (name === 'connection') return fakeConnection
      return undefined
    },
    effect(fn) {
      authEffectDisposer = fn()
      seen.effects++
      return () => {}
    },
  }
  const sctx = {
    get(name) {
      if (name === 'webServer') {
        return {
          register(route) {
            registered = route
            return () => {
              registered = null
              routeDisposed++
            }
          },
        }
      }
      return undefined
    },
    inject(names, cb) {
      seen.nested.push(names)
      cb(authCtx)
    },
    effect(fn) {
      const d = fn()
      seen.effects++
      sctx._dispose = d
    },
  }
  const ctx = {
    inject(names, cb) {
      seen.outer.push(names)
      cb(sctx)
    },
  }
  const bridge = { async dispatch() { return { ok: true, status: 200, value: { works: true } } } }
  registerUiBridge(ctx, bridge)
  assert.deepEqual(seen.outer, [['webServer']], '避免把缺少的 connection.authentication 变成插件硬依赖')
  assert.deepEqual(seen.nested, [['connection.authentication']])
  assert.ok(registered)
  assert.equal(registered.kind, 'exact')
  assert.equal(registered.path, UI_RPC_PATH)
  assert.equal(typeof registered.handler, 'function')
  assert.equal(seen.effects, 2)
  // 在 connection.authentication 上下文里能取到 connection，请求可通过。
  const srv = await serveRoute(registered)
  try {
    let r = await httpJsonRequest(srv.port, { body: { action: 'anything' } })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { ok: true, value: { works: true } })
    // 认证服务卸载后回退到 webServer 上下文，那里没有 connection → 失败关闭为 503。
    authDisposed = true
    authEffectDisposer()
    assert.equal(authDisposed, true)
    r = await httpJsonRequest(srv.port, { body: { action: 'anything' } })
    assert.equal(r.status, 503)
  } finally {
    await srv.close()
  }
  sctx._dispose()
  assert.equal(registered, null)
  assert.equal(routeDisposed, 1)
  assert.equal(typeof registerUiBridge({}, bridge), 'undefined', '没有 inject 的旧宿主必须安全跳过')
  assert.equal(bridgeAuthRejection({}, undefined), 503)
  assert.equal(bridgeAuthRejection({}, { requestRejection: () => undefined }), undefined)
  assert.equal(bridgeAuthRejection({}, { requestRejection: () => 401 }), 401)
  assert.equal(bridgeAuthRejection({}, { admit: () => { throw new Error('x') } }), 503)
})

await ta('运行配置元数据：62 个键、8 组、类型、默认值与 src/config.js 逐项对齐', async () => {
  const src = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8')
  const declared = [...src.matchAll(/^\s{2}([a-zA-Z]\w*): Schema\.(boolean|number|string)\(\)\.default\((.+?)\),\s*$/gm)]
  assert.equal(declared.length, CONFIG_FIELDS.length, '元数据与 schema 的配置项数量必须一致')
  assert.equal(CONFIG_FIELDS.length, 62)
  assert.equal(CONFIG_GROUPS.length, 8)
  assert.ok(CONFIG_GROUPS.some((g) => g.id === 'models'), '应有模型路由分组')
  assert.ok(CONFIG_GROUPS.some((g) => g.id === 'ui'), '应有面板入口分组')
  assert.equal(new Set(CONFIG_FIELDS.map((f) => f.key)).size, CONFIG_FIELDS.length, '键不能重复')
  const groupIds = new Set(CONFIG_GROUPS.map((g) => g.id))
  const byKey = new Map(CONFIG_FIELDS.map((f) => [f.key, f]))
  assert.equal(byKey.get('uiApprovalNotify')?.default, true, 'DSH 内审批轻提示默认开启')
  assert.equal(byKey.get('uiApprovalNotify')?.type, 'boolean')
  assert.equal(configSnapshot({}).uiApprovalNotify, true)
  assert.equal(configSnapshot({ uiApprovalNotify: false }).uiApprovalNotify, false)
  for (const [, key, schemaType, raw] of declared) {
    const f = byKey.get(key)
    assert.ok(f, `元数据缺少配置项 ${key}`)
    const expectedType = key === 'mode' ? 'enum' : schemaType
    assert.equal(f.type, expectedType, `${key} 类型`)
    let expected
    if (schemaType === 'boolean') expected = raw === 'true'
    else if (schemaType === 'string') {
      assert.ok(/^'[^']*'$/.test(raw), `${key} 默认值应是单行字符串`)
      expected = raw.slice(1, -1)
    } else {
      assert.match(raw, /^[0-9\s*+()./-]+$/, `${key} 默认值应是纯数字算术表达式`)
      expected = Function('"use strict"; return (' + raw + ')')()
    }
    assert.equal(f.default, expected, `${key} 默认值必须与 schema 一致`)
    assert.ok(f.label && f.description, `${key} 需要可读名称与解释`)
    assert.ok(groupIds.has(f.group), `${key} 分组必须存在`)
    if (f.unit === undefined) assert.notEqual(f.key, 's2ResidentBudgetTokens')
    if (f.type === 'number') {
      assert.ok(Number.isFinite(f.min) && Number.isFinite(f.max) && f.min <= f.default && f.default <= f.max, `${key} 边界应覆盖默认值`)
    }
    if (f.type === 'string') assert.ok(f.maxLength > 0, `${key} 应有长度上限`)
    if (key === 'enabled') assert.equal(f.editable, false, '总开关不能从面板里关闭（否则桥随插件卸载）')
    else assert.notEqual(f.editable, false, `${key} 应该可以在面板修改`)
  }
  for (const key of byKey.keys()) assert.ok(src.includes(`${key}: Schema.`), `schema 缺少元数据键 ${key}`)
  const mode = configField('mode')
  assert.deepEqual(mode.options.map((o) => o.value), ['eco', 'default', 'enhance'])
  assert.ok(mode.options.every((o) => o.label && o.description))
  assert.equal(configField('uiSidebarEntry').default, true, '侧边栏入口默认开启')
  assert.equal(configField('uiSettingsEntry').default, false, '设置页入口默认关闭')
  assert.equal(configField('uiSidebarEntry').group, 'ui')
  assert.equal(configField('uiSettingsEntry').group, 'ui')
  assert.equal(configField('nope'), null)
  // 模型路由：3 个常驻角色 + 1 个全局兜底，每个可见选择器配一个隐藏 Model 键。
  const modelFields = CONFIG_FIELDS.filter((f) => f.group === 'models')
  assert.equal(modelFields.length, 8)
  const pickers = modelFields.filter((f) => f.control === 'model')
  assert.equal(pickers.length, 4)
  assert.deepEqual(pickers.map((f) => f.modelSlot), ['global', ...MODEL_ROUTE_SLOTS.map((s) => s.id)])
  assert.equal(new Set(pickers.map((f) => f.modelKey)).size, 4)
  for (const p of pickers) {
    const m = byKey.get(p.modelKey)
    assert.ok(m, `缺少隐藏 Model 键 ${p.modelKey}`)
    assert.equal(m.hidden, true)
    assert.equal(m.control, 'hidden')
    assert.equal(p.default, '')
    assert.equal(m.default, '')
    assert.equal(p.type, 'string')
    assert.equal(m.type, 'string')
    assert.ok(p.label && p.description)
  }
  for (const f of CONFIG_FIELDS.filter((f) => !pickers.includes(f) && f.control === 'hidden')) {
    assert.ok(pickers.some((p) => p.modelKey === f.key), `隐藏字段 ${f.key} 必须挂在选择器下`)
  }
  const snap = configSnapshot({ mode: 'eco', s2ResidentBudgetTokens: 8000, unknownKey: 1 })
  assert.equal(snap.mode, 'eco')
  assert.equal(snap.s2ResidentBudgetTokens, 8000)
  assert.equal(snap.s2IdleCooldownMs, 1800000)
  assert.equal(snap.uiSidebarEntry, true)
  assert.equal(snap.uiSettingsEntry, false)
  assert.equal(snap.llmProvider, '')
  assert.equal(snap.s2IdleProvider, '')
  for (const legacy of ['s1DetectProvider', 's1AuditProvider', 's1VerifyProvider', 's2ScanProvider', 's2MergeProvider', 's2TidyProvider']) {
    assert.equal(Object.hasOwn(snap, legacy), false, `辅助调用不应再有独立配置 ${legacy}`)
    assert.equal(byKey.has(legacy), false)
  }
  assert.equal(Object.hasOwn(snap, 'unknownKey'), false)
})

await ta('配置补丁校验：拒绝未知键/只读总开关/类型越界，只提交真实变化', async () => {
  const current = configSnapshot({})
  let r = validateConfigPatch({ mode: 'eco', s2ResidentBudgetTokens: 9000, s2AutoTriggers: true }, current)
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch, { mode: 'eco', s2ResidentBudgetTokens: 9000, s2AutoTriggers: true })
  assert.deepEqual(r.changed.sort(), ['mode', 's2AutoTriggers', 's2ResidentBudgetTokens'])
  r = validateConfigPatch({ uiSidebarEntry: false, uiSettingsEntry: true }, current)
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch, { uiSidebarEntry: false, uiSettingsEntry: true })
  // 模型路由：Provider 与 Model 必须成对提交；一起保存时两项都进 patch。
  r = validateConfigPatch({ llmProvider: 'p', llmModel: 'm' }, current)
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch, { llmProvider: 'p', llmModel: 'm' })
  r = validateConfigPatch({ s2IdleProvider: 'ap', s2IdleModel: 'am' }, current)
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch, { s2IdleProvider: 'ap', s2IdleModel: 'am' })
  for (const bad of [
    [{ llmProvider: 'p' }, /全局辅助模型（默认兜底）：Provider 与 Model 必须同时选择/],
    [{ llmModel: 'm' }, /全局辅助模型（默认兜底）：Provider 与 Model 必须同时选择/],
    [{ s2TimerModel: 'm' }, /全库整理：Provider 与 Model 必须同时选择/],
    [{ llmProvider: '   ', llmModel: 'm' }, /Provider 与 Model 必须同时选择/],
  ]) {
    r = validateConfigPatch(bad[0], current)
    assert.equal(r.ok, false, `应拒绝半截模型路由 ${JSON.stringify(bad[0])}`)
    assert.match(r.error, bad[1])
    assert.equal(Object.hasOwn(r, 'patch'), false)
  }
  // 已经存了成对路由时，不能只清空其中一边；两项一起清空才是合法变更。
  const withPair = { ...current, llmProvider: 'p', llmModel: 'm' }
  r = validateConfigPatch({ llmProvider: '' }, withPair)
  assert.equal(r.ok, false)
  assert.match(r.error, /必须同时选择/)
  r = validateConfigPatch({ llmProvider: '', llmModel: '' }, withPair)
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch, { llmProvider: '', llmModel: '' })
  r = validateConfigPatch({ llmProvider: '   ', llmModel: '   ' }, current)
  assert.equal(r.ok, true)
  assert.deepEqual(r.changed, [])
  // 清空已有路由时，纯空白按空值处理，写回干净的 ''。
  r = validateConfigPatch({ llmProvider: '   ', llmModel: '   ' }, withPair)
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch, { llmProvider: '', llmModel: '' })
  for (const bad of [
    [null, /必须先是一个对象|必须是一个对象/],
    [[], /必须是一个对象/],
    ['x', /必须是一个对象/],
    [{}, /没有提供任何配置项/],
    [{ nope: 1 }, /未知配置项：nope/],
    [{ enabled: false }, /不能在面板中修改/],
    [{ mode: 'turbo' }, /只能是 eco \/ default \/ enhance/],
    [{ mode: 1 }, /只能是 eco/],
    [{ s2Enabled: 'yes' }, /必须是布尔值/],
    [{ s2Enabled: 0 }, /必须是布尔值/],
    [{ s2ResidentBudgetTokens: '10000' }, /必须是有限数字/],
    [{ s2ResidentBudgetTokens: NaN }, /必须是有限数字/],
    [{ s2ResidentBudgetTokens: Infinity }, /必须是有限数字/],
    [{ s2MaxSessionsPerRun: 2.5 }, /必须是整数/],
    [{ s2MaxSessionsPerRun: 0 }, /不能小于 1/],
    [{ s2MaxSessionsPerRun: 101 }, /不能大于 100/],
    [{ s2ResidentBudgetTokens: -1 }, /不能小于 0/],
    [{ llmProvider: 3 }, /必须是字符串/],
    [{ llmModel: 'x'.repeat(201) }, /最多 200 个字符/],
    [{ llmModel: 'bad\nline' }, /不能包含控制字符或换行/],
  ]) {
    r = validateConfigPatch(bad[0], current)
    assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(bad[0])}`)
    assert.match(r.error, bad[1])
    assert.equal(Object.hasOwn(r, 'patch'), false)
  }
  // 边界值本身合法，且只把与当前生效值不同的键放进 patch。
  r = validateConfigPatch({ s2ResidentBudgetTokens: 0, s2ForgetRetentionDays: 3650, s2IdleDelayMs: 1000, mode: 'default' }, current)
  assert.equal(r.ok, true)
  assert.deepEqual(r.patch, { s2ResidentBudgetTokens: 0, s2ForgetRetentionDays: 3650, s2IdleDelayMs: 1000 })
  r = validateConfigPatch({ mode: 'default', s2Enabled: true }, current)
  assert.equal(r.ok, true)
  assert.deepEqual(r.changed, [])
  // 校验器不能改写元数据或入参。
  const input = { mode: 'enhance' }
  validateConfigPatch(input, current)
  assert.deepEqual(input, { mode: 'enhance' })
  assert.equal(configField('mode').default, 'default')
})

await ta('设置面板配置：dashboard 暴露全部字段，config.save 经 configEditor 校验保存并可只读回退', async () => {
  const store = await v3store()
  const manual = createManualMemoryApi({ store })
  const pinned = createPinnedApi({ store })
  const live = configSnapshot({})
  const entry = { id: 'tluo-memory' }
  let editCalls = 0
  let applied = null
  let editError = null
  const fakeEditor = {
    entries: () => [entry],
    edit: async (e, change) => {
      editCalls++
      assert.equal(e, entry)
      if (editError) throw editError
      applied = change({ ...live })
    },
  }
  const build = (over = {}) => createUiBridge({
    store, config: live, manual, pinned, forget: createForgetApi({ store, config: live }),
    configEntry: entry, getConfigEditor: () => fakeEditor, ctx: {}, ...over,
  })
  let bridge = build()
  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.version, DOMAIN_VERSION)
  assert.equal(dash.configFields.length, 62)
  assert.deepEqual(dash.configGroups, CONFIG_GROUPS)
  assert.equal(dash.configEditable, true)
  assert.equal(dash.config.mode, 'default')
  assert.equal(dash.config.s2ResidentBudgetTokens, 10000)
  assert.equal(dash.config.s2PassiveBudgetTokens, 6000)
  assert.equal(dash.config.s2IdleDelayMs, 60000)
  assert.equal(dash.config.s2AutoTriggers, false)
  assert.equal(dash.config.s2ForgetSweepEnabled, true)
  assert.equal(dash.config.s2ForgetSweepIntervalMs, 86400000)
  assert.equal(dash.config.uiSidebarEntry, true)
  assert.equal(dash.config.uiSettingsEntry, false)
  assert.equal(JSON.stringify(dash).includes('"edit"'), false, 'dashboard 不能泄露 editor 对象')

  // 入口显隐：默认侧栏开、设置关；可分别覆盖；缺失字段仍按默认值。
  assert.deepEqual(await bridge.handlers['ui.entryState'](), { sidebarEntry: true, settingsEntry: false })
  const entriesBridge = build({ config: { ...live, uiSidebarEntry: false, uiSettingsEntry: true } })
  assert.deepEqual(await entriesBridge.handlers['ui.entryState'](), { sidebarEntry: false, settingsEntry: true })
  const sparseBridge = build({ config: { uiSidebarEntry: undefined, uiSettingsEntry: undefined } })
  assert.deepEqual(await sparseBridge.handlers['ui.entryState'](), { sidebarEntry: true, settingsEntry: false })

  let r = await bridge.handlers['config.save']({ patch: { mode: 'eco', s2ResidentBudgetTokens: 9000, s2AutoTriggers: true } })
  assert.deepEqual(r, { status: 'saved', changed: ['mode', 's2ResidentBudgetTokens', 's2AutoTriggers'] })
  assert.equal(editCalls, 1)
  assert.equal(applied.mode, 'eco')
  assert.equal(applied.s2ResidentBudgetTokens, 9000)
  assert.equal(applied.s2AutoTriggers, true)
  assert.equal(applied.s2PassiveBudgetTokens, 6000, '未修改字段必须保留原值')

  r = await bridge.handlers['config.save']({ patch: { mode: 'default', s2Enabled: true } })
  assert.deepEqual(r, { status: 'unchanged', changed: [] })
  assert.equal(editCalls, 1, '没有真实变化时不触碰宿主配置')
  // 所有被面板拒绝的补丁都不能触达 configEditor。
  for (const patch of [{ enabled: false }, { s2IdleDelayMs: '300000' }, { s2MaxSessionsPerRun: 2.5 }, { mode: 'turbo' }, { nope: 1 }, { s2TimerProvider: 'only-provider' }, { s2TidyProvider: 'only-provider' }, {}]) {
    await assert.rejects(() => bridge.handlers['config.save']({ patch }))
  }
  assert.equal(editCalls, 1)
  assert.ok(applied)

  editError = new Error('schema validation rejected: s2IdleDelayMs')
  await assert.rejects(
    () => bridge.handlers['config.save']({ patch: { s2IdleDelayMs: 300000 } }),
    /配置保存失败（宿主拒绝或回滚）：schema validation rejected: s2IdleDelayMs/,
  )
  editError = null
  // dispatch 走同一套处理器，错误作为结构化结果返回而不是抛出堆栈。
  r = await bridge.dispatch('config.save', { patch: { mode: 'enhance' } })
  assert.equal(r.ok, true)
  assert.deepEqual(r.value, { status: 'saved', changed: ['mode'] })
  r = await bridge.dispatch('config.save', { patch: { enabled: false } })
  assert.equal(r.ok, false)
  assert.match(r.error, /不能在面板中修改/)
  assert.equal(r.status, 400)

  // 没有 configEditor（或读取服务时抛错）→ 只读 + 明确原因，仍展示全部字段。
  bridge = build({ getConfigEditor: () => { throw new Error('not ready') } })
  let d = await bridge.handlers.dashboard()
  assert.equal(d.configEditable, false)
  assert.match(d.configEditReason, /configEditor/)
  assert.equal(d.configFields.length, 62)
  await assert.rejects(() => bridge.handlers['config.save']({ patch: { mode: 'eco' } }), /configEditor/)
  // 没有 entry 或 entry 不在可编辑列表 → 只读 + 明确原因。
  bridge = build({ configEntry: null })
  d = await bridge.handlers.dashboard()
  assert.equal(d.configEditable, false)
  assert.match(d.configEditReason, /没有可编辑的配置入口/)
  bridge = build({ configEntry: { id: 'other' } })
  d = await bridge.handlers.dashboard()
  assert.equal(d.configEditable, false)
  assert.match(d.configEditReason, /不在可编辑列表/)
  // 有 edit 但没有 entries() 的 editor 也能工作。
  bridge = build({ getConfigEditor: () => ({ edit: async () => {} }) })
  assert.equal((await bridge.handlers.dashboard()).configEditable, true)
  r = await bridge.handlers['config.save']({ patch: { mode: 'eco' } })
  assert.deepEqual(r, { status: 'saved', changed: ['mode'] })
})

await ta('DSH 模型目录桥：只读白名单字段、单 Provider 失败隔离、缺失时诚实降级', async () => {
  const store = await v3store()
  const build = (over = {}) => createUiBridge({
    store, config: configSnapshot({}), manual: createManualMemoryApi({ store }), pinned: createPinnedApi({ store }),
    forget: createForgetApi({ store, config: configSnapshot({}) }), ctx: {}, ...over,
  })
  // 宿主没有 llm 服务：不抛错、不伪造模型，面板可回退手输。
  let r = await build().handlers['models.list']()
  assert.equal(r.available, false)
  assert.match(r.reason, /listProviders/)
  assert.deepEqual(r.providers, [])
  assert.equal(r.embedding.available, false)
  assert.match(r.embedding.reason, /不使用向量模型/)

  const calls = []
  const llm = {
    listProviders: () => [
      { id: 'p1', name: '通道一', secret: 'do-not-leak' },
      { id: 'p1', name: '重复项' },
      { id: 'p2', name: '' },
    ],
    listModels: async (provider) => {
      calls.push(provider)
      if (provider === 'p2') throw new Error('目录暂时不可用')
      return [
        { provider: 'p1', id: 'm1', name: '模型一', description: '适合日常', inputModalities: ['text', 'image', 'text', ''], badge: 'secret' },
        { provider: 'p1', id: 'm1', name: '重复模型' },
        { provider: 'p1', id: 'm2', name: '', description: 'x'.repeat(400) },
        { provider: 'p1', id: '' },
      ]
    },
  }
  // ctx.get('llm') 回退路径也能拿到目录。
  r = await build({ ctx: { get: (name) => (name === 'llm' ? llm : undefined) } }).handlers['models.list']()
  assert.equal(r.available, true)
  assert.deepEqual(r.providers.map((p) => p.id), ['p1', 'p2'])
  assert.deepEqual(calls, ['p1', 'p2'])
  const p1 = r.providers[0]
  assert.equal(p1.name, '通道一')
  assert.equal(p1.error, null)
  assert.deepEqual(p1.models.map((m) => m.id), ['m1', 'm2'])
  assert.deepEqual(p1.models[0], { id: 'm1', name: '模型一', description: '适合日常', inputModalities: ['text', 'image'] })
  assert.equal(p1.models[1].name, 'm2')
  assert.equal(p1.models[1].description.length, 300)
  assert.equal(JSON.stringify(r).includes('secret'), false, '目录响应不能带出非白名单字段')
  assert.equal(r.providers[1].error, '目录暂时不可用')
  assert.deepEqual(r.providers[1].models, [])
  assert.equal(r.embedding.available, false)

  // 列表本身抛错 → available:false + 可读原因，而不是整个 RPC 500。
  r = await build({ ctx: { llm: { listProviders: async () => { throw new Error('目录离线') }, listModels: async () => [] } } }).handlers['models.list']()
  assert.equal(r.available, false)
  assert.match(r.reason, /目录离线/)
  assert.deepEqual(r.providers, [])

  // 缺 listModels 方法：Provider 仍返回，但每个都带明确错误。
  r = await build({ ctx: { llm: { listProviders: () => [{ id: 'p1', name: '通道一' }] } } }).handlers['models.list']()
  assert.equal(r.available, true)
  assert.equal(r.providers[0].models.length, 0)
  assert.match(r.providers[0].error, /listModels/)

  // dispatch 路径：成功包裹为 ok:true，且无鉴权以外的副作用。
  r = await build({ ctx: { llm } }).dispatch('models.list', {})
  assert.equal(r.ok, true)
  assert.equal(r.value.available, true)
})

await ta('试跑回归：候选短 id 补全、无效 id 报错、candidateId 可直接回读原话', async () => {
  const store = await v3store()
  const idA = 'cand-111122223333'
  const idB = 'cand-444455556666'
  const sessionId = 'session-11111111-2222-3333-4444-555555555555'
  for (const [id, seqStart, seqEnd] of [[idA, 2, 6], [idB, 1, 7]]) {
    await store.candidates.put(id, {
      id, sessionId, cwd: 'D:\\demo', turn: 3, seqStart, seqEnd, stage: 'pending', createdAt: Date.now(),
    })
  }
  const events = mkTurn()
  const ctx = {
    sessions: { get: (id) => (id === sessionId ? { header: { id }, snapshotEvents: () => events } : undefined) },
  }
  const state = createState()
  const specs = buildS2ToolSpecs({ store, state, ctx, config: {} })
  const close = specs.find((x) => x.name === 'memory_close_candidate')
  const source = specs.find((x) => x.name === 'memory_source')

  // 试跑中模型反复省略 cand- 前缀；仍应定位到真正候选，而不是“已关 0 条”。
  let closed = await close.execute({ ids: ['111122223333', '111122223333'], action: 'accepted', note: '已写入' })
  assert.deepEqual(closed, { closed: 1, stage: 'audited', missing: [] })
  assert.equal(store.candidates.get(idA).stage, 'audited')
  assert.equal(state.closed, 1)

  // 部分找不到：找到的照常关，返回明确 missing，不能静默成功。
  closed = await close.execute({ ids: ['444455556666', 'cand-000000000000'], action: 'rejected' })
  assert.equal(closed.closed, 1)
  assert.deepEqual(closed.missing, ['cand-000000000000'])
  assert.equal(store.candidates.get(idB).stage, 'rejected')
  const partialText = close.output.render({}, closed)[0].text
  assert.match(partialText, /未找到 1 个 id/)
  assert.match(partialText, /cand-000000000000/)
  assert.equal(state.closed, 2)

  // 全部找不到：明确抛错；不能伪造成功或推进关闭数。
  await assert.rejects(() => close.execute({ ids: ['not-a-real-id'], action: 'accepted' }), /没有找到候选.*not-a-real-id.*本次未关闭任何候选/s)
  assert.equal(state.closed, 2)

  // candidateId 自动定位该候选自己的会话与默认区间；不需要模型猜 sessionId。
  const read = await source.execute({ candidateId: '444455556666' })
  assert.equal(read.found, true)
  assert.ok(read.turns >= 1)
  assert.match(read.text, /帮我改一下登录重试/)
  assert.match(read.text, /好的，我给登录加重试/)
  await assert.rejects(() => source.execute({ candidateId: 'cand-ffffffffffff' }), /candidate not found/)

  // 传错会话/区间时明确说明现有范围和定位办法，而不是只回“没有内容”。
  const wrong = await source.execute({ sessionId: 'session-wrong0000-0000-0000-0000-000000000000', seqStart: 2, seqEnd: 6 })
  assert.equal(wrong.found, false)
  assert.match(wrong.text, /读不到该会话的事件/)
  const rangeCtx = { sessions: { get: () => ({ snapshotEvents: () => events }) } }
  const outOfRange = await buildS2ToolSpecs({ store, state, ctx: rangeCtx, config: {} })
    .find((x) => x.name === 'memory_source').execute({ sessionId: 'has-events', seqStart: 20, seqEnd: 30 })
  assert.match(outOfRange.text, /seq 范围是 1–7，不含 20–30/)
  assert.match(outOfRange.text, /candidateId 直接定位/)

  // 真机模型会把 17 位随机候选 id 抄错成截短或重复前缀；任务清单改用 C1、C2 短编号，
  // 工具还兼容那些抄写变体，避免反复报错空转。
  for (const id of [idA, idB]) await store.patchCandidate(id, { stage: 'pending' })
  resetState(state, {
    role: 'backlog',
    pending: [
      { id: idA, turn: 3, seqStart: 2, seqEnd: 6, topic: '登录重试' },
      { id: idB, turn: 3, seqStart: 1, seqEnd: 7, topic: '登录重试' },
    ],
  })
  assert.equal(state.pending[0].alias, 'C1')
  assert.equal(state.pending[1].alias, 'C2')
  closed = await close.execute({ ids: ['C1', 'cand-111122223333', 'c1'], action: 'accepted' })
  assert.equal(closed.closed, 1)
  assert.equal(store.candidates.get(idA).stage, 'audited')
  const byAlias = await source.execute({ candidateId: 'C2' })
  assert.equal(byAlias.found, true)
  closed = await close.execute({ ids: ['cand-cand-444455556666', 'cand-111122'], action: 'rejected' })
  assert.deepEqual(closed, { closed: 2, stage: 'rejected', missing: [] })
  assert.equal(store.candidates.get(idB).stage, 'rejected')
})

t('S2 adaptive compaction: only own task sessions trigger DSH built-in compaction, with a model-independent window policy', async () => {
  const taskId = 'tluo-memory-task-v1-11111111-1111-4111-8111-111111111111'
  const controller = new AbortController()
  const calls = []
  const failures = []
  const compaction = {
    async compactIfNeeded(agent, trigger, signal) {
      calls.push({ agent, trigger, signal })
      if (agent.fail) throw new Error('compaction unavailable')
      return { summarySeq: 1 }
    },
  }
  const hook = createS2CompactionHook({
    compaction,
    onError: (err, agent) => failures.push([err.message, agent.session.id]),
  })
  let nextCalls = 0
  const next = async () => {
    nextCalls++
    return { kind: 'continue' }
  }
  const own = { session: { id: taskId } }
  assert.deepEqual(await hook({ agent: own, signal: controller.signal }, next), { kind: 'continue' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agent, own)
  assert.equal(calls[0].trigger, 'pressure')
  assert.equal(calls[0].signal, controller.signal)
  assert.equal(nextCalls, 1)

  await hook({ agent: { session: { id: 'session-user-main' } }, signal: controller.signal }, next)
  assert.equal(calls.length, 1, 'non-S2 sessions must be left to DSH preset/host compaction')
  const aborted = new AbortController()
  aborted.abort()
  await hook({ agent: own, signal: aborted.signal }, next)
  assert.equal(calls.length, 1, 'an aborted step must not start a compaction call')
  assert.equal(nextCalls, 3, 'every skipped path must still call next exactly once')

  const bad = { session: { id: taskId }, fail: true }
  await hook({ agent: bad, signal: controller.signal }, next)
  await hook({ agent: bad, signal: controller.signal }, next)
  assert.deepEqual(failures, [['compaction unavailable', taskId]], 'failed maintenance compaction is fail-open and warned once per task')
  assert.equal(nextCalls, 5)
  assert.equal((await createS2CompactionHook({ compaction: null })({ agent: own, signal: controller.signal }, next))?.kind, 'continue')

  let injected
  let listener
  const fakeCtx = {
    inject(names, callback) {
      injected = names
      callback({ get: (name) => (name === 'compaction' ? compaction : undefined), on: (name, fn) => { listener = { name, fn } } })
    },
  }
  assert.equal(registerS2Compaction(fakeCtx), true)
  assert.deepEqual(injected, ['compaction'])
  assert.equal(listener.name, 'agent/pre-step')
  assert.equal(typeof listener.fn, 'function')
  let noServiceHook = false
  registerS2Compaction({ inject(_names, callback) { callback({ get: () => undefined, on() { noServiceHook = true } }) } })
  assert.equal(noServiceHook, false, 'missing built-in compaction service must degrade without registering')

  const policy = S2_COMPACTION_POLICY
  assert.deepEqual(policy, { auto: false, thresholdRatio: 0.75, headroomTokens: 0, maxTokens: 4096, retainTail: true, retainRatio: 0.16 })
  assert.equal(Object.hasOwn(policy, 'provider'), false)
  assert.equal(Object.hasOwn(policy, 'model'), false)
  const spec = (contextWindow, reservedOutput) => {
    // DSH 0.4: the pressure trigger never subtracts the request output reservation.
    const pressureBudget = contextWindow - policy.headroomTokens
    assert.ok(pressureBudget > 0)
    const threshold = Math.floor(Math.min(contextWindow * policy.thresholdRatio, pressureBudget))
    // retainTail:true keeps original recent messages; without it retainRatio is inert
    // and DSH only quotes their text. The reservation is read only for this tail budget.
    assert.equal(policy.retainTail, true)
    const retained = Math.floor((contextWindow - reservedOutput) * policy.retainRatio)
    return { threshold, retained, pressureBudget }
  }
  assert.deepEqual(spec(32768, 6553), { threshold: 24576, retained: 4194, pressureBudget: 32768 })
  assert.deepEqual(spec(1048576, 32000), { threshold: 786432, retained: 162652, pressureBudget: 1048576 })
  assert.equal(spec(32768, 0).threshold, spec(32768, 6553).threshold, 'output reservation must not move the pressure trigger')
  for (const [window, output] of [[32768, 6553], [65536, 13107], [131072, 26214], [1048576, 32000]]) {
    const { threshold, retained, pressureBudget } = spec(window, output)
    assert.equal(pressureBudget > 0, true, `positive pressure budget for ${window}`)
    assert.equal(threshold > retained + policy.maxTokens, true, `worst-case summary + tail should fit under the trigger for ${window}`)
    assert.equal(threshold + policy.maxTokens <= window - 1024, true, `summary input + output leaves room in the window for ${window}`)
    assert.equal(threshold < window, true, `window ${window} keeps headroom before the trigger`)
  }
  const yaml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(yaml, /id: compaction-basic[\s\S]*disabled: false[\s\S]*auto: false[\s\S]*thresholdRatio: 0\.75[\s\S]*headroomTokens: 0[\s\S]*maxTokens: 4096[\s\S]*retainTail: true[\s\S]*retainRatio: 0\.16/)
  assert.doesNotMatch(yaml, /modelPolicies\s*:|extensionModels\s*:|group\/free|s2(?:Idle|Backlog|Timer)/, 'the compaction policy must not be pinned to model names or role routes')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.dependencies['dsh-auto-compact'], undefined)
  assert.equal(pkg.peerDependencies['dsh-auto-compact'], undefined)
  assert.equal(pkg.optionalDependencies?.['dsh-auto-compact'], undefined)
})

t('S2 terminal compaction refusal: bili_final breaker stops retries for that task agent only', async () => {
  const taskA = { session: { id: 'tluo-memory-task-v1-22222222-2222-4222-8222-222222222222' } }
  const taskB = { session: { id: 'tluo-memory-task-v1-33333333-3333-4333-8333-333333333333' } }
  const calls = []
  const failures = []
  const hook = createS2CompactionHook({
    compaction: {
      async compactIfNeeded(agent) {
        calls.push(agent)
        if (agent === taskA) {
          const err = new Error('HTTP 422 dsh_compaction_refused: bili owns compression on this lane (#1729); bili_final:true')
          err.code = 'dsh_compaction_refused'
          throw err
        }
        return { summarySeq: 2 }
      },
    },
    onError: (err, agent) => failures.push([err.code, agent.session.id]),
  })
  let nextCalls = 0
  const next = async () => (++nextCalls, { kind: 'continue' })
  const signal = new AbortController().signal
  await hook({ agent: taskA, signal }, next)
  await hook({ agent: taskA, signal }, next)
  await hook({ agent: taskA, signal }, next)
  assert.equal(calls.filter((a) => a === taskA).length, 1, 'terminal bili_final refusal must not be retried')
  assert.deepEqual(failures, [['dsh_compaction_refused', taskA.session.id]])
  await hook({ agent: taskB, signal }, next)
  assert.equal(calls.filter((a) => a === taskB).length, 1, 'other task agents still attempt their own compaction')
  assert.equal(nextCalls, 4, 'breaker remains fail-open and calls next exactly once per step')
  assert.equal(isTerminalCompactionRefusal('bili_final: true'), true)
  assert.equal(isTerminalCompactionRefusal('summary is not smaller than the shadowed content'), false)
})

t('S2 report completion: next pre-step cancels only this task after memory_report and rejects duplicate reports', async () => {
  const store = await v3store()
  const state = createState()
  const report = buildS2ToolSpecs({ store, state, ctx: {}, config: {} }).find((x) => x.name === 'memory_report')
  const agent = {
    session: { id: 'tluo-memory-task-v1-44444444-4444-4444-8444-444444444444' },
    cancelled: [],
    cancel(cause) { this.cancelled.push(cause) },
  }
  const other = {
    session: { id: 'session-main' },
    cancelled: [],
    cancel(cause) { this.cancelled.push(cause) },
  }
  const hook = createReportStopHook(state, agent.session.id)
  let nextCalls = 0
  const next = async () => (++nextCalls, { kind: 'continue' })
  const signal = new AbortController().signal
  await hook({ agent, signal }, next)
  assert.equal(agent.cancelled.length, 0, 'no cancellation before the report')
  const first = await report.execute({ summary: '已完成本轮整理', skipped: '' })
  assert.deepEqual(first.changes, 0)
  await assert.rejects(() => report.execute({ summary: '第二次报告会覆盖', skipped: '' }), /已成功记录.*不要重复调用/)
  assert.equal(state.report.summary, '已完成本轮整理')
  await hook({ agent, signal }, next)
  assert.deepEqual(agent.cancelled, [{ kind: 'hook', reason: 'memory_report recorded; ending S2 task' }])
  await hook({ agent, signal }, next)
  assert.equal(agent.cancelled.length, 1, 'an already aborted turn is not cancelled again')
  await hook({ agent: other, signal }, next)
  assert.equal(other.cancelled.length, 0, 'another session is never touched by this task hook')
  assert.equal(nextCalls, 4)
})

t('S2 memory_dismiss: wrong ids fail explicitly instead of reporting zero findings dismissed', async () => {
  const store = await v3store()
  store.findings.put('f-open', { id: 'f-open', status: 'open', type: 'redundant', memoryIds: [], createdAt: 1 })
  const spec = buildS2ToolSpecs({ store, state: createState(), ctx: {}, config: {} }).find((x) => x.name === 'memory_dismiss')
  await assert.rejects(() => spec.execute({ ids: ['mem-not-a-finding'], reason: '核对归属' }), /没有找到可判掉的未结审查结论[\s\S]*memory_dismiss 只结清审查结论/)
  assert.equal(store.findings.get('f-open').status, 'open')
  assert.deepEqual(await spec.execute({ ids: ['f-open'], reason: '已人工核对' }), { dismissed: 1 })
  await assert.rejects(() => spec.execute({ ids: ['f-open'], reason: '重复调用' }), /没有找到可判掉的未结审查结论/)
})

t('S2 ledger: source reads survive compaction and agent rebuild, and reset with the run', async () => {
  const store = await v3store()
  const events = mkTurn()
  const sessionId = 'session-22222222-2222-4222-8222-222222222222'
  const otherSessionId = 'session-22222222-2222-4222-8222-222233333333'
  const ctx = {
    sessions: {
      get: (id) => (id === sessionId || id === otherSessionId ? { header: { id }, snapshotEvents: () => events } : undefined),
    },
  }
  const runId = 'run-ledger-source'
  await store.startRun({ id: runId, ledger: emptyLedger({ runId, taskSessionId: 'task', role: 'idle' }) })
  const state = createState()
  resetState(state, { role: 'idle', taskSessionId: 'task', runId, ledger: store.runs.get(runId).ledger })
  const source = buildS2ToolSpecs({ store, state, ctx, config: {} }).find((x) => x.name === 'memory_source')
  const exec = { agent: { session: { id: 'tluo-memory-task-v1-55555555-5555-4555-8555-555555555555', snapshotEvents: () => events } } }
  const a = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 }, exec)
  assert.equal(a.found, true)
  assert.ok(a.turns > 0)
  assert.match(a.text, /登录重试/)
  const b = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 }, exec)
  assert.match(b.text, /本次任务已读过这段原文并记入程序台账/)
  assert.equal(b.turns, 0)
  assert.ok(store.runs.get(runId).ledger.sourceReads[sourceReadKey(sessionId, 1, 7)], 'read cursor is persisted on the run')
  events.push({ seq: 8, type: 'compaction/summary', data: { messageId: 'm-summary' } })
  const c = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 }, exec)
  assert.match(c.text, /本次任务已读过这段原文/, 'successful compaction must not invalidate the read cursor')
  const rebuilt = createState()
  resetState(rebuilt, { role: 'idle', taskSessionId: 'task', runId, ledger: store.runs.get(runId).ledger })
  const source2 = buildS2ToolSpecs({ store, state: rebuilt, ctx, config: {} }).find((x) => x.name === 'memory_source')
  const d = await source2.execute({ sessionId, seqStart: 1, seqEnd: 7 }, exec)
  assert.match(d.text, /本次任务已读过这段原文/, 'a rebuilt agent reads its progress from the durable run ledger')
  const other = await source2.execute({ sessionId: otherSessionId, seqStart: 1, seqEnd: 7 }, exec)
  assert.equal(other.turns, a.turns, 'the same seq range in another source session is still readable')
  assert.match(other.text, /登录重试/)
  resetState(state, { role: 'backlog', taskSessionId: 'new-task', sessionIds: [sessionId], pending: [], findings: [] })
  assert.equal(Object.keys(state.ledger.sourceReads).length, 0, 'a new task starts with a clean ledger and no read cache')
})

t('S2 ledger: a verify candidate pointing at the user message reads its full turn and shares the normalized read cursor', async () => {
  const store = await v3store()
  const events = mkTurn()
  const sessionId = 'session-22222222-2222-4222-8222-222222222222'
  const ctx = { sessions: { get: (id) => (id === sessionId ? { header: { id }, snapshotEvents: () => events } : undefined) } }
  const runId = 'run-ledger-user-seq'
  const taskSessionId = 'tluo-memory-task-v1-66666666-6666-4666-8666-666666666666'
  await store.startRun({ id: runId, ledger: emptyLedger({ runId, taskSessionId, role: 'idle' }) })
  // verify-generated candidates use currentTurnRange(), whose pointer is the
  // user/message seq (2 here) rather than the enclosing turn range (1..7).
  const candidate = await store.addCandidate(sessionId, {
    cwd: '/proj', turn: 3, seqStart: 2, seqEnd: 2, topic: '登录重试', summary: '给登录加重试',
  })
  const state = createState()
  resetState(state, {
    role: 'idle', taskSessionId, runId, cwd: '/proj', ledger: store.runs.get(runId).ledger,
    pending: [{ id: candidate.id, alias: 'C1', topic: '登录重试', summary: '给登录加重试' }],
  })
  const source = buildS2ToolSpecs({ store, state, ctx, config: {} }).find((x) => x.name === 'memory_source')
  const fromCandidate = await source.execute({ candidateId: 'C1' })
  assert.equal(fromCandidate.found, true)
  assert.match(fromCandidate.text, /帮我改一下登录重试/, 'the user message inside the candidate pointer is readable')
  assert.match(fromCandidate.text, /好的，我给登录加重试/, 'the complete enclosing turn supplies the original wording')
  assert.ok(ledgerOf(state).sourceReads[sourceReadKey(sessionId, 1, 7)], 'the cursor is stored under the normalized full-turn range')
  const byTurnRange = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 })
  assert.match(byTurnRange.text, /本次任务已读过这段原文/)
  assert.equal(byTurnRange.turns, 0, 'the other pointer to the same turn does not trigger a second read')
  const middle = await source.execute({ sessionId, seqStart: 4, seqEnd: 6 })
  assert.match(middle.text, /本次任务已读过这段原文/)
  assert.equal(middle.turns, 0, 'a subrange of a turn already read is also answered from the ledger')
})

t('S2 ledger: large source ranges are paged by durable cursors and complete only after the final page', async () => {
  const store = await v3store()
  const events = mkTurn()
  events[1].data.content[0].text = '原文分页校验' + '甲'.repeat(13000)
  const sessionId = 'session-22222222-2222-4222-8222-222222222222'
  const ctx = { sessions: { get: (id) => (id === sessionId ? { header: { id }, snapshotEvents: () => events } : undefined) } }
  const runId = 'run-ledger-pages'
  await store.startRun({ id: runId, ledger: emptyLedger({ runId, taskSessionId: 'task', role: 'idle' }) })
  const state = createState()
  resetState(state, { role: 'idle', taskSessionId: 'task', runId, ledger: store.runs.get(runId).ledger })
  const source = buildS2ToolSpecs({ store, state, ctx, config: {} }).find((x) => x.name === 'memory_source')
  const page1 = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 })
  assert.ok(page1.nextCursor, 'large range returns a continuation cursor')
  assert.ok(page1.text.length <= 6000, 'first page is bounded')
  const rendered = source.output.render({}, page1).map((x) => x.text).join('\n')
  assert.ok(rendered.includes(page1.nextCursor), 'model-visible text includes the continuation cursor')
  assert.match(rendered, /继续请调用 memory_source 并传 cursor=/, 'rendered result tells the model how to continue paging')
  assert.equal(ledgerOf(state).sourceReads[sourceReadKey(sessionId, 1, 7)], undefined, 'partial page does not mark range complete')
  const repeated = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 })
  assert.equal(repeated.turns, 0, 'repeating an in-progress range does not resend the raw page')
  assert.match(repeated.text, /已开始读取[\s\S]*不重发已返回的页面/)
  assert.equal(repeated.nextCursor, page1.nextCursor, 'a repeated range points at the next unread page')
  assert.ok(!repeated.text.includes(page1.text.slice(0, 100)), 'repeat hint does not duplicate the page body')
  const page2 = await source.execute({ cursor: page1.nextCursor })
  assert.ok(page2.nextCursor, 'middle page keeps the chain going')
  const replay = await source.execute({ cursor: page1.nextCursor })
  assert.equal(replay.text, page2.text, 'replaying the same cursor returns the same page')
  const afterSecond = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 })
  assert.equal(afterSecond.turns, 0)
  assert.equal(afterSecond.nextCursor, page2.nextCursor, 'progress in the ledger advances the reminder to the next unread page')
  let cursor = page2.nextCursor
  let final = null
  let pages = 2
  while (cursor) {
    final = await source.execute({ cursor })
    pages++
    cursor = final.nextCursor
  }
  assert.ok(pages >= 3)
  assert.equal(cursor, undefined)
  assert.ok(ledgerOf(state).sourceReads[sourceReadKey(sessionId, 1, 7)], 'final page marks range complete')
  const duplicate = await source.execute({ sessionId, seqStart: 1, seqEnd: 7 })
  assert.equal(duplicate.turns, 0, 'completed range is answered from ledger')
  assert.match(duplicate.text, /本次任务已读过这段原文/, 'completed range keeps the existing short answer')
  const rebuilt = createState()
  resetState(rebuilt, { role: 'idle', taskSessionId: 'task', runId, ledger: store.runs.get(runId).ledger })
  const rebuiltSource = buildS2ToolSpecs({ store, state: rebuilt, ctx, config: {} }).find((x) => x.name === 'memory_source')
  assert.equal((await rebuiltSource.execute({ cursor: page1.nextCursor })).text, page2.text, 'saved pages survive agent rebuild')
  await assert.rejects(() => rebuiltSource.execute({ cursor: 'src:not-this-run:0' }), /不属于本次任务或已失效/)
})

t('S2 ledger: successful tool receipts are persisted and replayed without a second write', async () => {
  const store = await v3store()
  const runId = 'run-ledger-ops'
  const taskSessionId = 'tluo-memory-task-v1-77777777-7777-4777-8777-777777777777'
  await store.startRun({ id: runId, ledger: emptyLedger({ runId, taskSessionId, role: 'idle' }) })
  const state = createState()
  resetState(state, { role: 'idle', taskSessionId, cwd: '/proj', runId, ledger: store.runs.get(runId).ledger })
  const specs = () => buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const by = (name) => specs().find((x) => x.name === name)
  const save = by('memory_save')
  const args = { content: '项目发布前必须跑回归', summary: '发布前回归', confidence: 0.8 }
  const first = await save.execute(args)
  const ledgerAfterFirst = JSON.parse(JSON.stringify(store.runs.get(runId).ledger))
  const second = await save.execute(args)
  assert.equal(second.id, first.id, 'duplicate save returns the original receipt')
  assert.equal(store.allMemories().length, 1, 'duplicate save creates no second memory')
  assert.equal(state.changes, 1)
  assert.equal(store.runs.get(runId).ledger.changes, 1)
  assert.ok(store.runs.get(runId).ledger.changedMemories[first.id])
  assert.ok(store.runs.get(runId).ledger.receipts[receiptKey('memory_save', args)], 'successful mutation is durably recorded')
  assert.deepEqual(
    Object.keys(store.runs.get(runId).ledger.receipts),
    Object.keys(ledgerAfterFirst.receipts),
    'replay does not add another receipt',
  )
  const rebuiltState = createState()
  resetState(rebuiltState, { role: 'idle', taskSessionId, cwd: '/proj', runId, ledger: store.runs.get(runId).ledger })
  const rebuiltSave = buildS2ToolSpecs({ store, state: rebuiltState, ctx: {}, config: {} }).find((x) => x.name === 'memory_save')
  const third = await rebuiltSave.execute(args)
  assert.equal(third.id, first.id, 'a rebuilt tool closure replays the persisted receipt')
  assert.equal(store.allMemories().length, 1)

  // update 不做参数指纹回放：它本就只在值真变化时才写库，允许模型有意把值改回去。
  const update = by('memory_update')
  const up1 = await update.execute({ memoryId: first.id, salience: 0.7, salienceNote: '反复用到' })
  assert.equal(up1.status, 'updated')
  const up2 = await update.execute({ memoryId: first.id, salience: 0.5, salienceNote: '降低' })
  assert.equal(up2.status, 'updated')
  const up3 = await update.execute({ memoryId: first.id, salience: 0.7, salienceNote: '反复用到' })
  assert.equal(up3.status, 'updated')
  assert.equal(store.getMemory(first.id).salience, 0.7)
  const again = await update.execute({ memoryId: first.id, salience: 0.7, salienceNote: '反复用到' })
  assert.equal(again.status, 'unchanged')

  // 候选关闭回执：第二次同参数不重复 patch；动态范围段列出未关/已关候选，不靠对话记忆。
  store.candidates.put('cand-aaaaaaaaaaaaaaaa', { id: 'cand-aaaaaaaaaaaaaaaa', stage: 'pending', sessionId: 's', cwd: '/proj', turn: 1, seqStart: 1, seqEnd: 2 })
  state.pending = [{ id: 'cand-aaaaaaaaaaaaaaaa', alias: 'C1', topic: '发布流程', summary: '先跑回归再发布' }]
  assert.match(scopeText(state), /尚未关闭的候选：C1（发布流程）/)
  const close = by('memory_close_candidate')
  const closed1 = await close.execute({ ids: ['C1'], action: 'rejected', note: '无需入库' })
  const closed2 = await close.execute({ ids: ['C1'], action: 'rejected', note: '无需入库' })
  assert.deepEqual(closed2, closed1)
  assert.equal(state.closed, 1, 'replayed candidate closure does not increment twice')
  assert.equal(store.runs.get(runId).ledger.closed, 1)
  assert.equal(store.runs.get(runId).ledger.closedCandidates['cand-aaaaaaaaaaaaaaaa'].alias, 'C1')
  assert.match(scopeText(state), /已关候选：C1/)
  assert.match(scopeText(state), /本次候选已全部关闭/)

  // 终态报告也写入台账，动态范围提示后续直接显示已收尾。
  const report = by('memory_report')
  const rr = await report.execute({ summary: '记下发布前回归', skipped: '' })
  assert.equal(rr.recorded, true)
  const persisted = store.runs.get(runId).ledger
  assert.equal(persisted.phase, 'reported')
  assert.equal(persisted.report.summary, '记下发布前回归')
  assert.match(scopeText(state), /状态：已收尾（记下发布前回归）/)
  await assert.rejects(() => report.execute({ summary: '重复', skipped: '' }), /已成功记录/)
})

t('S2 ledger: normalizes old/malformed records and is accepted by the durable run schema', async () => {
  const oldRun = runSchema.parse({
    id: 'run-old', trigger: 'idle', scope: '', status: 'completed', detail: null,
    findings: 0, changes: 0, scan: null, side: null, startedAt: 1, endedAt: 2,
  })
  assert.equal(oldRun.ledger, undefined, 'existing runs without a ledger remain valid')
  const parsed = runSchema.parse({ ...oldRun, ledger: emptyLedger({ runId: 'run-old', taskSessionId: 'task', role: 'idle' }) })
  assert.equal(parsed.ledger.version, 2)
  const malformed = normalizeLedger({ version: 99, phase: 'hacked', changes: -3, receipts: [], sourceReads: 'bad' })
  assert.equal(malformed.version, 2)
  assert.equal(malformed.phase, 'working')
  assert.equal(malformed.changes, 0)
  assert.deepEqual(malformed.receipts, {})
  assert.equal(ledgerOf({ ledger: null }).version, 2)
  assert.equal(
    normalizeLedger({ taskSessionId: '' }, { taskSessionId: 'task-generated-later' }).taskSessionId,
    'task-generated-later',
    'an empty legacy task session id is filled from the live run metadata',
  )
  assert.equal(
    normalizeLedger({ taskSessionId: 'task-original' }, { taskSessionId: 'task-other' }).taskSessionId,
    'task-original',
    'a non-empty persisted task session id is never overwritten',
  )
})

console.log('[S2 worker channel]')

async function workerServer(handler) {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let body = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = null
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body })
      try {
        await handler(req, res, requests.length, body)
      } catch (err) {
        res.statusCode = 500
        res.end(String(err?.message || err))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    base: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function workerReply(res, message, usage) {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({
    choices: [{ message, finish_reason: message?.tool_calls?.length ? 'tool_calls' : 'stop' }],
    ...(usage ? { usage } : {}),
  }))
}

t('S2 worker: child model request carries tools, reads key from env, never stdin, and normalizes cached usage', async () => {
  const keyEnv = 'TLUO_TEST_WORKER_KEY'
  const old = process.env[keyEnv]
  process.env[keyEnv] = 'sk-test-only'
  const s = await workerServer((req, res) => {
    workerReply(
      res,
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'memory_report', arguments: '{"summary":"ok"}' },
        }],
      },
      { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 } },
    )
  })
  try {
    const store = await v3store()
    const specs = buildS2ToolSpecs({ store, state: createState(), ctx: {}, config: {} })
      .filter((x) => x.name === 'memory_report')
    const tools = workerToolDefs(specs)
    assert.equal(tools[0].function.name, 'memory_report')
    assert.deepEqual(tools[0].function.parameters.required, ['summary'])
    const result = await requestWorkerModel({
      baseUrl: s.base,
      apiKeyEnv: keyEnv,
      model: 'group/free',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
      maxOutput: 256,
    }, { signal: new AbortController().signal })
    assert.equal(result.content, '')
    assert.equal(result.finishReason, 'tool_calls')
    assert.equal(result.toolCalls[0].function.name, 'memory_report')
    assert.deepEqual(result.usage, {
      inputTokens: 70,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheWriteTokens: 10,
      totalTokens: 150,
    })
    assert.equal(s.requests.length, 1)
    assert.equal(s.requests[0].url, '/v1/chat/completions')
    assert.equal(s.requests[0].headers.authorization, 'Bearer sk-test-only')
    assert.equal(s.requests[0].body.model, 'group/free')
    assert.equal(s.requests[0].body.max_tokens, 256)
    assert.equal(s.requests[0].body.stream, false)
    assert.equal(typeof s.requests[0].body.tools, 'object')
    assert.equal(JSON.stringify(s.requests[0].body).includes('sk-test-only'), false, 'key never enters model payload')
  } finally {
    if (old === undefined) delete process.env[keyEnv]
    else process.env[keyEnv] = old
    await s.close()
  }
})

t('S2 worker loop: meters the actual call, stops immediately after memory_report, and does not run later calls in the same batch', async () => {
  const keyEnv = 'TLUO_TEST_WORKER_KEY'
  process.env[keyEnv] = 'sk-test-only'
  const s = await workerServer((req, res) => {
    workerReply(
      res,
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_report',
            type: 'function',
            function: { name: 'memory_report', arguments: '{"summary":"没改任何记忆，只核对了一条"}' },
          },
          {
            id: 'call_after_report',
            type: 'function',
            function: { name: 'memory_save', arguments: '{"content":"这条不应在收尾之后写入"}' },
          },
        ],
      },
      { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    )
  })
  try {
    const store = await v3store()
    const ctx = {}
    initUsage(ctx, { store, config: {} })
    const meter = beginTask(ctx, { role: 'idle' })
    const state = createState()
    const ledger = emptyLedger({ runId: 'run-worker-loop', taskSessionId: 'task-worker-loop', role: 'idle' })
    resetState(state, { role: 'idle', taskSessionId: 'task-worker-loop', cwd: '/proj', runId: 'run-worker-loop', ledger })
    const result = await runWorkerLoop({
      ctx,
      config: { s2WorkerBaseUrl: s.base, s2WorkerApiKeyEnv: keyEnv },
      store,
      role: { id: 'idle', persona: 'missing-persona-for-test', tools: ['memory_report', 'memory_save'] },
      state,
      route: { provider: 'p', model: 'm' },
      prompt: '整理一次',
      requestBudget: { maxOutput: 256 },
      meter,
      signal: new AbortController().signal,
      timeoutMs: 5000,
    })
    assert.equal(result.status, 'completed')
    assert.equal(state.reported, true)
    assert.equal(state.ledger.phase, 'reported')
    assert.equal(state.report.summary, '没改任何记忆，只核对了一条')
    assert.equal(s.requests.length, 1, 'no extra model request is sent to prove it can stop')
    assert.equal(meter.calls, 1)
    assert.equal(meter.tokens, 120)
    assert.equal(meter.byKind['memory_report+memory_save'].calls, 1)
    assert.equal(store.allMemories().length, 0, 'a tool queued after memory_report must not write')
    assert.equal(s.requests[0].body.tools.length, 2)
    assert.ok(s.requests[0].body.messages[0].content.includes('整理一次') === false)
  } finally {
    delete process.env[keyEnv]
    await s.close()
  }
})

t('S2 worker loop: unknown tools return an error result, nudges lead to report, and paused guard sends zero requests', async () => {
  const keyEnv = 'TLUO_TEST_WORKER_KEY'
  process.env[keyEnv] = 'sk-test-only'
  const s = await workerServer((req, res, n) => {
    if (n === 1) {
      workerReply(res, {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'bad', type: 'function', function: { name: 'run_shell', arguments: '{}' } }],
      }, { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 })
    } else {
      workerReply(res, {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'good', type: 'function', function: { name: 'memory_report', arguments: '{"summary":"无改动"}' } }],
      }, { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 })
    }
  })
  try {
    const store = await v3store()
    const ctx = {}
    initUsage(ctx, { store, config: {} })
    const meter = beginTask(ctx, { role: 'idle' })
    const state = createState()
    const ledger = emptyLedger({ runId: 'run-worker-guard', taskSessionId: 'task-worker-guard', role: 'idle' })
    resetState(state, { role: 'idle', taskSessionId: 'task-worker-guard', cwd: '/proj', runId: 'run-worker-guard', ledger })
    const common = {
      ctx,
      config: { s2WorkerBaseUrl: s.base, s2WorkerApiKeyEnv: keyEnv },
      store,
      role: { id: 'idle', persona: 'missing-persona-for-test', tools: ['memory_report'] },
      state,
      route: { provider: 'p', model: 'm' },
      prompt: '整理',
      requestBudget: { maxOutput: 256 },
      meter,
      signal: new AbortController().signal,
      timeoutMs: 5000,
    }
    const result = await runWorkerLoop(common)
    assert.equal(result.status, 'completed')
    assert.equal(state.reported, true)
    assert.equal(s.requests.length, 2)
    const toolMessage = s.requests[1].body.messages.find((m) => m.role === 'tool')
    assert.match(toolMessage.content, /不属于当前记忆整理任务.*run_shell/)
    assert.equal(meter.calls, 2)
    assert.equal(meter.tokens, 150)
    assert.equal(meter.byKind.run_shell.calls, 1)
    assert.equal(meter.byKind.memory_report.calls, 1)

    await store.setS2State({ usageGuard: { paused: true, reason: 'manual test pause' } })
    const before = s.requests.length
    await assert.rejects(
      () => runWorkerLoop({ ...common, state: createState(), meter: beginTask(ctx, { role: 'idle' }) }),
      /usage guard paused: manual test pause/,
    )
    assert.equal(s.requests.length, before, 'paused guard stops before any HTTP request')
  } finally {
    delete process.env[keyEnv]
    await s.close()
  }
})

t('S2 worker loop: missing usage is charged conservatively, never treated as zero, and stops the loop', async () => {
  const keyEnv = 'TLUO_TEST_WORKER_KEY'
  process.env[keyEnv] = 'sk-test-only'
  const s = await workerServer((req, res) => {
    workerReply(res, { role: 'assistant', content: 'done' }, null)
  })
  try {
    const store = await v3store()
    const ctx = {}
    initUsage(ctx, { store, config: {} })
    const meter = beginTask(ctx, { role: 'idle' })
    const state = createState()
    const ledger = emptyLedger({ runId: 'run-worker-usage', taskSessionId: 'task-worker-usage', role: 'idle' })
    resetState(state, { role: 'idle', taskSessionId: 'task-worker-usage', cwd: '/proj', runId: 'run-worker-usage', ledger })
    await assert.rejects(
      () => runWorkerLoop({
        ctx,
        config: { s2WorkerBaseUrl: s.base, s2WorkerApiKeyEnv: keyEnv },
        store,
        role: { id: 'idle', persona: 'missing-persona-for-test', tools: ['memory_report'] },
        state,
        route: { provider: 'p', model: 'm' },
        prompt: '整理',
        requestBudget: { maxOutput: 512 },
        meter,
        signal: new AbortController().signal,
        timeoutMs: 5000,
      }),
      /missing usage; charged conservative estimate/,
    )
    assert.equal(s.requests.length, 1)
    assert.equal(meter.calls, 1)
    assert.equal(meter.outputTokens, 512)
    assert.ok(meter.tokens >= 512)
  } finally {
    delete process.env[keyEnv]
    await s.close()
  }
})

t('S2 worker context: drops oldest complete tool rounds and truncates oversized output without orphan tool messages', () => {
  const messages = [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'task material' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'memory_source', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'old', content: '甲'.repeat(9000) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'mid', type: 'function', function: { name: 'memory_source', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'mid', content: '乙'.repeat(9000) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'last', type: 'function', function: { name: 'memory_report', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'last', content: '丙'.repeat(3000) + '已记下：本次报告' },
  ]
  const fitted = fitWorkerMessages(messages, { maxInputTokens: 1100, tools: [] })
  assert.equal(fitted.pruned, true)
  assert.ok(fitted.droppedGroups >= 1, 'older assistant/tool rounds were removed')
  assert.equal(fitted.messages[0].role, 'system')
  assert.equal(fitted.messages[1].role, 'user')
  assert.match(fitted.messages[1].content, /较早的 \d+ 轮交互已从本次请求的上下文移出/)
  assert.equal(fitted.messages.filter((m) => m.role === 'user').length, 1, 'pruning notice is merged into the task prompt rather than adding adjacent user turns')
  const calledIds = new Set()
  for (const m of fitted.messages) {
    if (m.role === 'assistant') for (const t of m.tool_calls || []) calledIds.add(t.id)
    if (m.role === 'tool') assert.ok(calledIds.has(m.tool_call_id), `tool ${m.tool_call_id} has its assistant call`)
  }
  assert.ok(fitted.messages.some((m) => m.tool_call_id === 'last' || (m.role === 'assistant' && m.tool_calls?.[0]?.id === 'last')), 'latest round is retained')
  assert.ok(fitted.truncated.length > 0, 'remaining oversized output is truncated rather than overflowing')
  const fittedText = fitted.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n')
  assert.match(fittedText, /内容因窗口预算被省略/)
  assert.ok(!fitted.messages.some((m) => m.tool_call_id === 'old'), 'oldest tool output was fully removed')
  assert.throws(
    () => fitWorkerMessages([{ role: 'system', content: '不可截断的系统提示'.repeat(100) }], { maxInputTokens: 16 }),
    /cannot fit the model budget/,
    'an unfittable request is rejected locally instead of sent over the window',
  )
})

t('S2 scheduler: an idle run derives C1 pending candidates and persists its generated task session id', async () => {
  const keyEnv = 'TLUO_TEST_WORKER_KEY'
  process.env[keyEnv] = 'sk-test-only'
  const s = await workerServer((req, res) => {
    workerReply(
      res,
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'report', type: 'function', function: { name: 'memory_report', arguments: '{"summary":"核对 C1"}' } }],
      },
      { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    )
  })
  try {
    const store = await v3store()
    const cwd = '/proj'
    const sessionId = 'session-88888888-8888-4888-8888-888888888888'
    const candidate = await store.addCandidate(sessionId, {
      cwd,
      turn: 1,
      seqStart: 1,
      seqEnd: 4,
      topic: '发布前校验',
      summary: '发布前必须运行回归',
      rationale: '用户明确约定',
      signals: [],
    })
    const events = mkTurn()
    const ctx = {
      logger: { warn() {}, info() {} },
      get(name) {
        if (name === 'sessionQuery') return { listSessions: async () => [{ header: { id: sessionId, cwd }, live: true, persisted: false }] }
        if (name === 'workspaceRegistry') {
          return { list: () => [{ path: cwd, sessionIds: [sessionId] }], archivedSessionIds: new Set() }
        }
        return undefined
      },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: 262144, reasoning: { efforts: [{ id: 'low' }] } }
        },
      },
      sessions: {
        get(id) {
          return id === sessionId ? { header: { id, cwd }, snapshotEvents: () => events } : undefined
        },
      },
    }
    const config = {
      mode: 'default',
      s2Enabled: true,
      llmProvider: 'p',
      llmModel: 'm',
      s2Executor: 'worker',
      s2WorkerBaseUrl: s.base,
      s2WorkerApiKeyEnv: keyEnv,
      s2AgentMaxOutputTokens: 256,
      preferLowestReasoning: true,
      auditEnabled: false,
      verifyEnabled: false,
      s2RunTimeoutMs: 60000,
      s2TaskStallMs: 60000,
    }
    // Deliberately omit pending, as tickIdle() and manual single-session trigger do.
    const result = await runOnce({ ctx, store, config, defineTool: (x) => x, trigger: 'idle', scope: 'idle:' + sessionId, cwd, sessionIds: [sessionId] })
    assert.equal(result.status, 'completed')
    assert.equal(s.requests.length, 1)
    const prompt = s.requests[0].body.messages.find((m) => m.role === 'user').content
    assert.match(prompt, /C1 · 第 1 轮（seq 1–4）· 发布前校验/, 'the real idle task prompt exposes the C1 alias')
    assert.match(prompt, /这 1 条全部要在收尾前用 memory_close_candidate 关掉/)
    const persisted = store.runs.get(result.runId)
    assert.match(persisted.ledger.taskSessionId, /^tluo-memory-task-v1-/)
    assert.equal(persisted.ledger.phase, 'reported')
    assert.equal(persisted.ledger.taskSessionId, persisted.ledger.taskSessionId.trim())
    assert.equal(store.candidates.get(candidate.id).stage, 'pending', 'no unreported side effects from a report-only run')
  } finally {
    delete process.env[keyEnv]
    await s.close()
  }
})

await chain
console.log('\n' + pass + ' assertions passed')
