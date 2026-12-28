/**
 * B4 跨运行断点续跑——存储/台账核心审计测试。
 * 运行：node test/audit-b4-core.mjs
 */
import assert from 'node:assert/strict'
import { Store } from '../src/store.js'
import { runSchema, DOMAIN_VERSION } from '../src/schema.js'
import {
  LEDGER_VERSION,
  emptyLedger,
  normalizeLedger,
  ledgerOf,
  ledgerText,
  meterToLedgerUsage,
  accumulateLedgerUsage,
  mutateLedger,
  sourceReadKey,
  sourcePageCursor,
} from '../src/s2/ledger.js'

let checks = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    checks++
    console.log('  ok  ' + name)
  } catch (err) {
    failed++
    console.error('  FAIL ' + name)
    console.error(err && err.stack ? err.stack : err)
    process.exitCode = 1
  }
}

class FakeTable {
  constructor() { this.m = new Map() }
  get(k) { return this.m.get(k) }
  put(k, v) { this.m.set(k, v); return Promise.resolve() }
  async update(k, fn) {
    if (!this.m.has(k)) throw new Error('missing-key')
    const n = fn(this.m.get(k))
    this.m.set(k, n)
    return n
  }
  delete(k) { return Promise.resolve(this.m.delete(k)) }
  async deleteMany(keys) {
    let n = 0
    for (const k of keys) if (this.m.delete(k)) n++
    return n
  }
  *entries() { yield* this.m.entries() }
  get size() { return this.m.size }
}

function freshStore() {
  const tables = {}
  for (const name of [
    'memories', 'candidates', 'progress', 'findings', 'runs', 's2state', 'bplans', 'pins',
    'feedback', 'feedbackstats', 'reinforce', 'forgetlog', 'mergeproposals', 'splitproposals',
  ]) {
    tables[name] = new FakeTable()
  }
  return new Store(tables)
}

const clone = (v) => JSON.parse(JSON.stringify(v))

function baseRun(over = {}) {
  const id = over.id || 'run-1'
  return {
    id,
    trigger: 'timer',
    role: 'timer',
    scope: 'timer',
    status: 'interrupted',
    detail: 'interrupted: process ended before this run finished',
    findings: 0,
    changes: 0,
    scan: null,
    side: null,
    startedAt: 100,
    endedAt: null,
    origin: 'auto',
    task: {
      role: 'timer',
      scope: 'timer',
      cwd: '',
      sessionIds: ['s1'],
      revisions: {},
      pending: [{ id: 'cand-1', alias: 'C1' }],
      batch: null,
    },
    resume: {
      version: 1,
      attempts: 1,
      stopReason: 'process-exit',
      interruptedAt: 500,
      blockedBy: null,
      lease: null,
      completion: null,
      finalizedAt: null,
    },
    ledger: emptyLedger({ runId: id, taskSessionId: 'task-' + id, role: 'timer' }),
    ...over,
  }
}

function runningRun(over = {}) {
  const id = over.id || 'run-1'
  return baseRun({
    id,
    status: 'running',
    resume: {
      version: 1,
      attempts: 1,
      stopReason: null,
      interruptedAt: null,
      blockedBy: null,
      lease: { attempt: 1, owner: 'boot-1', since: 100 },
      completion: null,
      finalizedAt: null,
    },
    ...over,
  })
}

const putRun = async (store, run) => {
  await store.runs.put(run.id, clone(run))
  return run.id
}

const getRun = (store, id) => store.runs.get(id)

// ---------------------------------------------------------------------------
console.log('[schema / ledger v2 兼容]')

await test('旧 run 行（无 origin/task/resume）与 v1 台账仍可 parse', () => {
  const old = runSchema.parse({
    id: 'run-old', trigger: 'idle', scope: '', status: 'completed', detail: null,
    findings: 0, changes: 0, startedAt: 1, endedAt: 2,
  })
  assert.equal(old.resume, undefined)
  assert.equal(old.origin, undefined)
  assert.equal(old.task, undefined)
  const v1Ledger = {
    version: 1, runId: 'run-old', taskSessionId: 'task', role: 'idle', phase: 'working',
    report: null, changes: 2, closed: 1, changedMemories: { m1: true }, closedCandidates: {},
    receipts: { r1: { tool: 'memory_save', at: 1, result: {} } },
    sourceReads: { k: { sessionId: 's', seqStart: 1, seqEnd: 2, turns: 1, pages: 1, at: 1 } },
    sourceCursors: {}, updatedAt: 3,
  }
  const parsed = runSchema.parse({ ...old, ledger: v1Ledger })
  assert.equal(parsed.ledger.version, 1, 'schema 保留原始版本号，由 normalizeLedger 归一到 v2')
  assert.deepEqual(parsed.ledger.usage, {
    calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  })
  assert.deepEqual(parsed.ledger.intents, {})
  assert.ok(parsed.ledger.receipts.r1)
  const normalized = normalizeLedger(parsed.ledger)
  assert.equal(normalized.version, 2)
  assert.equal(normalized.changes, 2)
  assert.ok(normalized.receipts.r1)
  assert.ok(normalized.changedMemories.m1)
  assert.equal(LEDGER_VERSION, 2)
  assert.equal(DOMAIN_VERSION, 9, '只新增可选字段/无新表，DOMAIN_VERSION 保持 9')
})

await test('interrupted run + origin/task/resume 通过 schema 且 task 不被 strip', () => {
  const row = runSchema.parse({
    id: 'run-i', trigger: 'timer', scope: 'timer', status: 'interrupted', detail: null,
    findings: 0, changes: 0, startedAt: 1, endedAt: null,
    origin: 'auto',
    task: {
      role: 'timer', scope: 'timer', cwd: 'D:\\p', sessionIds: ['s1'], revisions: { s1: 'r1' },
      pending: [{ id: 'c1', alias: 'C1', topic: 't' }], batch: { index: 1, total: 2 }, custom: { nested: true },
    },
    resume: {
      version: 1, attempts: 2, stopReason: 'process-exit', interruptedAt: 123,
      blockedBy: 'needs-review', lease: null,
      completion: {
        kind: 'timer', scanCursorBefore: 'a', scanCursorAfter: 'b', scanDone: true, doneAt: 55,
        fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: null,
      },
      finalizedAt: null,
    },
    ledger: emptyLedger({ runId: 'run-i', taskSessionId: 't', role: 'timer' }),
  })
  assert.equal(row.status, 'interrupted')
  assert.equal(row.origin, 'auto')
  assert.deepEqual(row.task.pending, [{ id: 'c1', alias: 'C1', topic: 't' }])
  assert.deepEqual(row.task.custom, { nested: true })
  assert.equal(row.task.batch.index, 1)
  assert.equal(row.resume.attempts, 2)
  assert.equal(row.resume.blockedBy, 'needs-review')
  assert.equal(row.resume.completion.scanCursorAfter, 'b')
  assert.equal(row.resume.completion.doneAt, 55)
  assert.equal(runSchema.parse(row).task.role, 'timer', '再次 parse 仍保留 task')
})

await test('normalizeLedger 兼容畸形/v1 并规范为 v2 六字段 usage + 普通对象 intents', () => {
  const malformed = normalizeLedger({
    version: 99, phase: 'hacked', changes: -3, receipts: [], sourceReads: 'bad',
    usage: { calls: 2, tokens: 10, inputTokens: -5, outputTokens: '7', cacheReadTokens: 3, cacheWriteTokens: 4, byKind: { main: { calls: 1, tokens: 5 } } },
    intents: ['not', 'object'],
  })
  assert.equal(malformed.version, 2)
  assert.equal(malformed.phase, 'working')
  assert.equal(malformed.changes, 0)
  assert.deepEqual(malformed.receipts, {})
  assert.deepEqual(malformed.usage, {
    calls: 2, tokens: 10, inputTokens: 0, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 4,
    byKind: { main: { calls: 1, tokens: 5, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  })
  assert.deepEqual(malformed.intents, {})
  assert.equal(ledgerOf({ ledger: null }).version, 2)
  assert.deepEqual(ledgerOf({ ledger: null }).usage.calls, 0)
  assert.deepEqual(ledgerOf({ ledger: null }).intents, {})
  assert.equal(normalizeLedger({ taskSessionId: '' }, { taskSessionId: 'live' }).taskSessionId, 'live')
  const withIntents = normalizeLedger({ intents: { k: { tool: 'memory_save', at: 1, state: 'pending' } } })
  assert.equal(withIntents.intents.k.tool, 'memory_save')
})

await test('meterToLedgerUsage / accumulateLedgerUsage 为纯函数且保留 byKind', () => {
  const meter = {
    calls: 2, tokens: 30, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 5,
    byKind: { main: { calls: 1, tokens: 15, inputTokens: 5, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  }
  const snap = meterToLedgerUsage(meter)
  assert.equal(snap.calls, 2)
  assert.equal(snap.tokens, 30)
  assert.deepEqual(meter, {
    calls: 2, tokens: 30, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 5,
    byKind: { main: { calls: 1, tokens: 15, inputTokens: 5, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  }, '不修改入参')
  const base = meterToLedgerUsage({ calls: 1, tokens: 10, inputTokens: 4, outputTokens: 6 })
  const next = accumulateLedgerUsage(base, meter)
  assert.equal(next.calls, 3)
  assert.equal(next.tokens, 40)
  assert.equal(base.calls, 1, '不修改 base')
  assert.equal(next.byKind.main.tokens, 15)
  const again = accumulateLedgerUsage(next, { calls: 1, tokens: 2, byKind: { main: { calls: 1, tokens: 2 } } })
  assert.equal(again.byKind.main.tokens, 17)
  assert.equal(again.byKind.main.calls, 2)
})

// ---------------------------------------------------------------------------
console.log('[mutateLedger 选项]')

await test('startRun 持久化 origin/task/resume（lease attempt=1），runSchema parse 不丢字段；台账写入保留快照', async () => {
  const store = freshStore()
  const task = {
    role: 'timer', scope: 'timer', cwd: '', sessionIds: ['s1'], revisions: { s1: 'r1' },
    pending: [{ id: 'c1', alias: 'C1' }], batch: { index: 1, total: 2 },
  }
  const resume = {
    version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null,
    lease: { attempt: 1, owner: 'boot-1', since: 10 }, completion: null, finalizedAt: null,
  }
  const ledger = emptyLedger({ runId: 'run-start', taskSessionId: 'task-start', role: 'timer' })
  const row = await store.startRun({
    id: 'run-start', trigger: 'timer', role: 'timer', scope: 'timer', status: 'running',
    detail: null, findings: 0, changes: 0, startedAt: 10, endedAt: null,
    origin: 'owner', task, resume, ledger,
  })
  assert.equal(row.origin, 'owner')
  assert.equal(row.resume.lease.attempt, 1)
  const stored = getRun(store, 'run-start')
  assert.deepEqual(stored.task, task)
  assert.deepEqual(stored.resume, resume)
  assert.equal(stored.ledger.version, 2)
  const parsed = runSchema.parse(stored)
  assert.equal(parsed.origin, 'owner')
  assert.deepEqual(parsed.task, task)
  assert.equal(parsed.resume.lease.attempt, 1)
  assert.equal(parsed.resume.lease.owner, 'boot-1')
  assert.equal(parsed.resume.version, 1)

  // 旧 updateRunLedger / fenced 写 / finishRunAttempt 均保留 task/origin/resume
  await store.updateRunLedger('run-start', (raw) => {
    const l = normalizeLedger(raw)
    l.changes = 2
    return l
  })
  const afterLegacyLedger = getRun(store, 'run-start')
  assert.deepEqual(afterLegacyLedger.task, task)
  assert.equal(afterLegacyLedger.origin, 'owner')
  assert.equal(afterLegacyLedger.resume.lease.attempt, 1)
  await store.updateRunLedgerForAttempt('run-start', 1, (raw) => {
    const l = normalizeLedger(raw)
    l.changes = 3
    return l
  })
  const afterFenced = getRun(store, 'run-start')
  assert.deepEqual(afterFenced.task, task)
  assert.equal(afterFenced.origin, 'owner')
  assert.equal(afterFenced.resume.lease.attempt, 1)
  await store.finishRunAttempt('run-start', 1, { status: 'completed', detail: 'done' })
  const afterFinish = getRun(store, 'run-start')
  assert.deepEqual(afterFinish.task, task)
  assert.equal(afterFinish.origin, 'owner')
  assert.equal(afterFinish.resume.version, 1)
  assert.equal(afterFinish.resume.lease, null)
  assert.equal(afterFinish.ledger.changes, 3)
})

await test('mutateLedger 保留无 options 语义：持久化 + 内存 fallback + value', async () => {
  const store = freshStore()
  const ledger = emptyLedger({ runId: 'run-m', taskSessionId: 'task', role: 'timer' })
  await putRun(store, runningRun({ id: 'run-m', ledger }))
  const state = { runId: 'run-m', taskSessionId: 'task', role: 'timer', ledger: clone(ledger) }
  const out = await mutateLedger(store, state, (l, s) => {
    l.receipts.k = { tool: 'memory_save', at: 1, result: { id: 'm1' } }
    l.changes = 4
    s.changes = 4
    return 'derived'
  })
  assert.equal(out.value, 'derived')
  assert.equal(out.ledger.changes, 4)
  assert.equal(state.ledger.changes, 4)
  assert.equal(getRun(store, 'run-m').ledger.receipts.k.tool, 'memory_save')
  assert.equal(getRun(store, 'run-m').ledger.version, 2)

  // 无 store：内存 fallback，不抛
  const memState = { runId: '', ledger: emptyLedger() }
  const memOut = await mutateLedger(null, memState, (l) => { l.changes = 3; return 9 })
  assert.equal(memOut.value, 9)
  assert.equal(memState.ledger.changes, 3)
})

await test('mutateLedger strict：无 store/无 run/无方法必须 throw 且不静默保留内存态', async () => {
  const store = freshStore()
  const ledger = emptyLedger({ runId: 'run-x', taskSessionId: 'task', role: 'timer' })
  const state = { runId: 'run-x', taskSessionId: 'task', role: 'timer', ledger: clone(ledger) }
  await assert.rejects(
    () => mutateLedger(null, state, (l) => { l.changes = 99 }, { strict: true }),
    /persistence failed|no store|runId is missing/i,
  )
  assert.equal(state.ledger.changes, 0, 'strict 失败不保留内存变更')
  await assert.rejects(
    () => mutateLedger(store, state, (l) => { l.changes = 99 }, { strict: true }),
    /persistence failed|not found/i,
  )
  assert.equal(state.ledger.changes, 0)
  // fenced 但 store 没有 updateRunLedgerForAttempt：不得退回无 fencing 的旧入口
  const legacyStore = { updateRunLedger: async () => { throw new Error('must not be called') } }
  await assert.rejects(
    () => mutateLedger(legacyStore, state, (l) => { l.changes = 99 }, { strict: true, fencedAttempt: 1 }),
    (err) => err.code === 'LEDGER_FENCE_UNAVAILABLE',
  )
  assert.equal(state.ledger.changes, 0)
})

await test('mutateLedger 默认不裁剪；trim:true 才裁剪且永不裁 intents', async () => {
  const big = emptyLedger()
  for (let i = 0; i < 205; i++) {
    big.receipts['r' + i] = { tool: 'x', at: i, result: {} }
    big.sourceReads['s' + i] = { sessionId: 's', seqStart: i, seqEnd: i + 1, at: i }
    big.sourceCursors['c' + i] = { sessionId: 's', seqStart: i, seqEnd: i + 1, page: 0, pages: 1, at: i }
    big.changedMemories['m' + i] = true
    big.closedCandidates['k' + i] = { alias: 'C' + i }
    big.intents['i' + i] = { tool: 'memory_save', at: i, state: 'pending' }
  }
  const stateDefault = { ledger: clone(big) }
  await mutateLedger(null, stateDefault, (l) => { l.changes = 1 })
  assert.equal(Object.keys(stateDefault.ledger.receipts).length, 205, '默认不裁剪 receipts')
  assert.equal(Object.keys(stateDefault.ledger.intents).length, 205, '默认不裁剪 intents')

  const stateTrim = { ledger: clone(big) }
  await mutateLedger(null, stateTrim, (l) => { l.changes = 1 }, { trim: true })
  assert.equal(Object.keys(stateTrim.ledger.receipts).length, 200)
  assert.equal(Object.keys(stateTrim.ledger.sourceReads).length, 100)
  assert.equal(Object.keys(stateTrim.ledger.sourceCursors).length, 100)
  assert.equal(Object.keys(stateTrim.ledger.changedMemories).length, 200)
  assert.equal(Object.keys(stateTrim.ledger.closedCandidates).length, 200)
  assert.equal(Object.keys(stateTrim.ledger.intents).length, 205, 'intents 永不裁剪')
})

await test('mutateLedger fencedAttempt：当前 attempt 持久化，旧 attempt strict 抛 STALE_ATTEMPT', async () => {
  const store = freshStore()
  const run = runningRun({
    id: 'run-f',
    resume: { version: 1, attempts: 2, stopReason: null, interruptedAt: 400, blockedBy: null, lease: { attempt: 2, owner: 'boot', since: 500 }, completion: null, finalizedAt: null },
    ledger: emptyLedger({ runId: 'run-f', taskSessionId: 'task', role: 'timer' }),
  })
  await putRun(store, run)
  const state = { runId: 'run-f', taskSessionId: 'task', role: 'timer', ledger: clone(run.ledger) }
  const ok = await mutateLedger(store, state, (l) => {
    l.usage = accumulateLedgerUsage(l.usage, { calls: 1, tokens: 12 })
    return 'usage-added'
  }, { fencedAttempt: 2, strict: true })
  assert.equal(ok.value, 'usage-added')
  assert.equal(getRun(store, 'run-f').ledger.usage.calls, 1)
  assert.equal(state.ledger.usage.tokens, 12)

  const before = clone(state.ledger)
  await assert.rejects(
    () => mutateLedger(store, state, (l) => { l.changes = 777; return 'old' }, { fencedAttempt: 1, strict: true }),
    (err) => err.code === 'STALE_ATTEMPT',
  )
  assert.equal(state.ledger.changes, before.changes, '失败不写入内存 state')
  assert.equal(getRun(store, 'run-f').ledger.changes, before.changes, '失败不写库')
})

// ---------------------------------------------------------------------------
console.log('[claimRunResume]')

await test('claim 成功：attempt+1、新 lease、清 stopReason/blockedBy、保留历史/快照/台账', async () => {
  const store = freshStore()
  const run = baseRun({
    id: 'run-claim',
    origin: 'auto',
    resume: {
      version: 1, attempts: 3, stopReason: 'timeout', interruptedAt: 1234, blockedBy: 'usage-guard',
      lease: null, completion: { kind: 'timer', scanCursorBefore: null, scanCursorAfter: 'next', scanDone: false, doneAt: 10, fullScanDone: false, applyAfter: null, appliedAt: null },
      finalizedAt: null,
    },
    ledger: { ...emptyLedger({ runId: 'run-claim', taskSessionId: 'task', role: 'timer' }), changes: 7 },
  })
  await putRun(store, run)
  const res = await store.claimRunResume('run-claim', { owner: 'host-A', mode: 'manual', now: 5000 })
  assert.equal(res.ok, true)
  assert.equal(res.attempt, 4)
  assert.equal(res.owner, 'host-A')
  assert.equal(res.run.status, 'running')
  assert.equal(res.run.resume.attempts, 4)
  assert.deepEqual(res.run.resume.lease, { attempt: 4, owner: 'host-A', since: 5000 })
  assert.equal(res.run.resume.stopReason, null)
  assert.equal(res.run.resume.blockedBy, null)
  assert.equal(res.run.resume.interruptedAt, 1234, '不清历史中断时刻')
  assert.deepEqual(res.run.task, run.task)
  assert.equal(res.run.ledger.changes, 7)
  assert.deepEqual(res.run.resume.completion, run.resume.completion)
  const stored = getRun(store, 'run-claim')
  assert.equal(stored.status, 'running')
  assert.equal(stored.resume.lease.attempt, 4)
})

await test('claim 拒绝：not-found / not-resumable / already-reported / already-running', async () => {
  const store = freshStore()
  assert.deepEqual(await store.claimRunResume('missing', { owner: 'o' }), { ok: false, reason: 'not-found', detail: '运行记录不存在' })
  await putRun(store, baseRun({ id: 'done', status: 'completed' }))
  assert.equal((await store.claimRunResume('done', { owner: 'o' })).reason, 'not-resumable')
  await putRun(store, baseRun({ id: 'failed', status: 'failed' }))
  assert.equal((await store.claimRunResume('failed', { owner: 'o' })).reason, 'not-resumable')
  await putRun(store, baseRun({ id: 'partial', status: 'partial' }))
  assert.equal((await store.claimRunResume('partial', { owner: 'o' })).reason, 'not-resumable')
  await putRun(store, baseRun({ id: 'skipped', status: 'skipped' }))
  assert.equal((await store.claimRunResume('skipped', { owner: 'o' })).reason, 'not-resumable')
  await putRun(store, baseRun({
    id: 'reported',
    ledger: { ...emptyLedger({ runId: 'reported', taskSessionId: 't', role: 'timer' }), phase: 'reported' },
  }))
  assert.equal((await store.claimRunResume('reported', { owner: 'o' })).reason, 'already-reported')
  await putRun(store, runningRun({ id: 'busy' }))
  assert.equal((await store.claimRunResume('busy', { owner: 'o' })).reason, 'already-running')

  // 不完整快照/版本不认识
  const noPending = baseRun({ id: 'no-pending' })
  delete noPending.task.pending
  await putRun(store, noPending)
  assert.equal((await store.claimRunResume('no-pending', { owner: 'o' })).reason, 'not-resumable')
  await putRun(store, baseRun({ id: 'no-task', task: null }))
  assert.equal((await store.claimRunResume('no-task', { owner: 'o' })).reason, 'not-resumable')
  await putRun(store, baseRun({ id: 'bad-version', resume: { version: 2, attempts: 1, lease: null } }))
  assert.equal((await store.claimRunResume('bad-version', { owner: 'o' })).reason, 'not-resumable')
  await putRun(store, baseRun({ id: 'no-session-array', task: { role: 'timer', scope: 'timer', sessionIds: 's1', pending: [] } }))
  assert.equal((await store.claimRunResume('no-session-array', { owner: 'o' })).reason, 'not-resumable')
})

await test('claim 拒绝：manual-only / needs-review（对外不能绕过）', async () => {
  const store = freshStore()
  await putRun(store, baseRun({ id: 'owner-run', origin: 'owner' }))
  assert.equal((await store.claimRunResume('owner-run', { owner: 'o', mode: 'auto' })).reason, 'manual-only')
  assert.equal((await store.claimRunResume('owner-run', { owner: 'o', mode: 'manual' })).ok, true)

  const reviewResume = {
    version: 1, attempts: 1, stopReason: 'intent-unknown', interruptedAt: 10, blockedBy: 'needs-review',
    lease: null, completion: null, finalizedAt: null,
  }
  await putRun(store, baseRun({ id: 'review', resume: reviewResume }))
  const rejected = await store.claimRunResume('review', { owner: 'o' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'needs-review')
  assert.equal(getRun(store, 'review').status, 'interrupted', '拒绝不改行')
  const allowed = await store.claimRunResume('review', { owner: 'o', reviewPending: true })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.run.resume.blockedBy, null)
})

await test('claim 护栏阻断：全局 paused 即使 blockedBy 为空也拒绝并附 guard；ack 后可继续并清 blockedBy', async () => {
  const store = freshStore()
  await putRun(store, baseRun({ id: 'guard-run', resume: { version: 1, attempts: 1, stopReason: 'usage-guard', interruptedAt: 10, blockedBy: null, lease: null, completion: null, finalizedAt: null } }))
  await store.setS2State({ usageGuard: { paused: true, code: 'usage-deviation', reason: 'over budget', at: 5 } })
  const blocked = await store.claimRunResume('guard-run', { owner: 'o' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'usage-guard')
  assert.equal(blocked.guard.paused, true)
  assert.equal(blocked.guard.reason, 'over budget')
  assert.equal(getRun(store, 'guard-run').status, 'interrupted')

  await store.ackUsageGuard(100)
  assert.equal(store.getS2State().usageGuard.paused, false)
  const retry = await store.claimRunResume('guard-run', { owner: 'o', now: 200 })
  assert.equal(retry.ok, true)
  assert.equal(retry.run.resume.blockedBy, null)
  assert.equal(retry.run.resume.stopReason, null)
  assert.equal(retry.attempt, 2)
})

await test('两次并发 claim 只一个成功', async () => {
  const store = freshStore()
  await putRun(store, baseRun({ id: 'race' }))
  const [a, b] = await Promise.all([
    store.claimRunResume('race', { owner: 'A', now: 10 }),
    store.claimRunResume('race', { owner: 'B', now: 11 }),
  ])
  const winners = [a, b].filter((x) => x.ok)
  const losers = [a, b].filter((x) => !x.ok)
  assert.equal(winners.length, 1)
  assert.equal(losers.length, 1)
  assert.equal(losers[0].reason, 'already-running')
  assert.equal(getRun(store, 'race').resume.attempts, 2)
  assert.equal(getRun(store, 'race').resume.lease.attempt, 2)
})

// ---------------------------------------------------------------------------
console.log('[markRunInterrupted / fenced attempt CAS]')

await test('markRunInterrupted 只有当前 attempt 能转 interrupted，且不写假 endedAt', async () => {
  const store = freshStore()
  const run = runningRun({
    id: 'run-mi',
    resume: { version: 1, attempts: 2, stopReason: null, interruptedAt: 300, blockedBy: null, lease: { attempt: 2, owner: 'boot', since: 400 }, completion: { kind: 'backlog', scanCursorBefore: null, scanCursorAfter: null, scanDone: false, doneAt: 1, fullScanDone: false, applyAfter: null, appliedAt: null }, finalizedAt: null },
  })
  run.ledger.changes = 5
  run.usage = { calls: 9, tokens: 900, inputTokens: 500, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0 }
  await putRun(store, run)
  assert.equal((await store.markRunInterrupted('missing', 2, { reason: 'timeout', now: 600 })).reason, 'not-found')
  assert.equal((await store.markRunInterrupted('run-mi', 1, { reason: 'timeout', now: 600 })).reason, 'stale-attempt')
  // attempts 与 attempt 不一致也拒
  const inconsistent = clone(getRun(store, 'run-mi'))
  inconsistent.resume.attempts = 3
  await store.runs.put('run-mi', inconsistent)
  assert.equal((await store.markRunInterrupted('run-mi', 2, { reason: 'timeout', now: 600 })).reason, 'stale-attempt')
  await store.runs.put('run-mi', clone(run))

  const res = await store.markRunInterrupted('run-mi', 2, {
    reason: 'timeout',
    blockedBy: 'usage-guard',
    now: 600,
    detail: 'stopped by timeout',
    usage: { calls: 3, tokens: 300, inputTokens: 150, outputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10 },
  })
  assert.equal(res.ok, true)
  assert.equal(res.run.status, 'interrupted')
  assert.equal(res.run.endedAt, null, '不写假结束时间')
  assert.equal(res.run.resume.lease, null)
  assert.equal(res.run.resume.stopReason, 'timeout')
  assert.equal(res.run.resume.blockedBy, 'usage-guard')
  assert.equal(res.run.resume.interruptedAt, 600)
  assert.equal(res.run.resume.attempts, 2, 'attempts 不递增')
  assert.equal(res.run.detail, 'stopped by timeout')
  assert.deepEqual(res.run.resume.completion, run.resume.completion)
  assert.equal(res.run.ledger.changes, 5, 'ledger 不变')
  assert.deepEqual(res.run.task, run.task, 'task 不变')
  assert.deepEqual(res.run.usage, {
    calls: 3, tokens: 300, inputTokens: 150, outputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10,
  }, '传入 usage 时规范化为 ledger.usage 六字段并覆盖 run.usage')
  assert.deepEqual(getRun(store, 'run-mi').usage, res.run.usage, 'usage 已持久化')

  // 不传 usage：保留 cur.usage（不清零/不丢）
  const keepRun = runningRun({
    id: 'run-mi-keep',
    usage: { calls: 1, tokens: 7, inputTokens: 4, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
  })
  await putRun(store, keepRun)
  const kept = await store.markRunInterrupted('run-mi-keep', 1, { reason: 'stall', now: 700 })
  assert.equal(kept.ok, true)
  assert.deepEqual(kept.run.usage, keepRun.usage, '不传 usage 保持 cur.usage')
  assert.deepEqual(getRun(store, 'run-mi-keep').usage, keepRun.usage)
  assert.equal((await store.markRunInterrupted('run-mi', 2, { reason: 'again', now: 700 })).reason, 'not-running')
})

await test('updateRunLedgerForAttempt：lease 校验、owner 校验、null 不改、缺失 run 抛 RUN_NOT_FOUND', async () => {
  const store = freshStore()
  const run = runningRun({
    id: 'run-cas',
    resume: { version: 1, attempts: 2, stopReason: null, interruptedAt: null, blockedBy: null, lease: { attempt: 2, owner: 'boot', since: 400 }, completion: null, finalizedAt: null },
  })
  await putRun(store, run)
  await assert.rejects(
    () => store.updateRunLedgerForAttempt('nope', 2, () => ({})),
    (err) => err.code === 'RUN_NOT_FOUND',
  )
  await assert.rejects(
    () => store.updateRunLedgerForAttempt('run-cas', 1, () => ({})),
    (err) => err.code === 'STALE_ATTEMPT',
  )
  await assert.rejects(
    () => store.updateRunLedgerForAttempt('run-cas', 2, () => ({}), { owner: 'other' }),
    (err) => err.code === 'STALE_ATTEMPT',
  )
  // mutate 返回 null：不改并返回原台账
  const same = await store.updateRunLedgerForAttempt('run-cas', 2, () => null)
  assert.equal(same.changes, 0)
  assert.deepEqual(getRun(store, 'run-cas').ledger, same)
  const next = await store.updateRunLedgerForAttempt('run-cas', 2, (raw) => {
    const l = normalizeLedger(raw)
    l.changes = 9
    return l
  }, { owner: 'boot' })
  assert.equal(next.changes, 9)
  assert.equal(getRun(store, 'run-cas').ledger.changes, 9)
})

await test('finishRunAttempt：旧 attempt 被拒，当前 attempt 写终态并清 lease', async () => {
  const store = freshStore()
  const run = runningRun({
    id: 'run-fin',
    resume: { version: 1, attempts: 2, stopReason: null, interruptedAt: 300, blockedBy: null, lease: { attempt: 2, owner: 'boot', since: 400 }, completion: { kind: 'timer', scanCursorBefore: 'a', scanCursorAfter: 'b', scanDone: true, doneAt: 5, fullScanDone: false, applyAfter: null, appliedAt: null }, finalizedAt: null },
  })
  await putRun(store, run)
  const stale = await store.finishRunAttempt('run-fin', 1, { status: 'completed', changes: 99 })
  assert.deepEqual(stale, { ok: false, reason: 'stale-attempt' })
  assert.equal(getRun(store, 'run-fin').status, 'running')
  const res = await store.finishRunAttempt('run-fin', 2, { status: 'completed', detail: 'ok', changes: 4, endedAt: 12345 })
  assert.equal(res.ok, true)
  assert.equal(res.run.status, 'completed')
  assert.equal(res.run.endedAt, 12345)
  assert.equal(res.run.changes, 4)
  assert.equal(res.run.resume.lease, null)
  assert.deepEqual(res.run.resume.completion, run.resume.completion, '终态保留 completion 元数据')
  assert.deepEqual(res.run.task, run.task)
  assert.equal(res.run.origin, 'auto')
  assert.equal((await store.finishRunAttempt('missing', 2, {})).reason, 'not-found')
  // 再次用旧 attempt 收尾被拒
  assert.equal((await store.finishRunAttempt('run-fin', 2, { status: 'failed' })).reason, 'stale-attempt')
})

// ---------------------------------------------------------------------------
console.log('[finishReportedRun / reconcileRunsOnBoot]')

await test('finishReportedRun：reported->completed，保留 task/ledger、计数与 usage、endedAt/finalizedAt 正确且幂等', async () => {
  const store = freshStore()
  const task = { role: 'timer', scope: 'timer', sessionIds: ['s1'], pending: [{ id: 'c1', alias: 'C1' }] }
  const ledger = normalizeLedger({
    runId: 'run-rep', taskSessionId: 'task-rep', role: 'timer', phase: 'reported',
    report: { summary: '记下发布前回归', skipped: '', at: 4321 },
    changes: 6, closed: 2,
    receipts: { r: { tool: 'memory_save', at: 1, result: { id: 'm1' } } },
    usage: { calls: 3, tokens: 333, inputTokens: 200, outputTokens: 100, cacheReadTokens: 30, cacheWriteTokens: 3 },
  })
  const run = runningRun({
    id: 'run-rep', task, ledger,
    resume: { version: 1, attempts: 2, stopReason: 'process-exit', interruptedAt: 4000, blockedBy: 'usage-guard', lease: { attempt: 2, owner: 'boot', since: 4000 }, completion: null, finalizedAt: null },
  })
  await putRun(store, run)
  const beforeTask = clone(run.task)
  const beforeLedger = clone(run.ledger)
  const res = await store.finishReportedRun('run-rep', { now: 9000 })
  assert.equal(res.ok, true)
  assert.equal(res.changed, true)
  assert.equal(res.run.status, 'completed')
  assert.equal(res.run.detail, '记下发布前回归')
  assert.equal(res.run.changes, 6)
  assert.equal(res.run.endedAt, 4321)
  assert.equal(res.run.resume.lease, null)
  assert.equal(res.run.resume.stopReason, null)
  assert.equal(res.run.resume.blockedBy, null)
  assert.equal(res.run.resume.finalizedAt, 9000)
  assert.equal(res.run.resume.attempts, 2)
  assert.deepEqual(res.run.usage, {
    calls: 3, tokens: 333, inputTokens: 200, outputTokens: 100, cacheReadTokens: 30, cacheWriteTokens: 3,
  })
  assert.deepEqual(res.run.task, beforeTask, '不改 task')
  assert.deepEqual(res.run.ledger, beforeLedger, '不改 ledger')
  assert.equal(getRun(store, 'run-rep').status, 'completed')

  const again = await store.finishReportedRun('run-rep', { now: 9999 })
  assert.equal(again.ok, true)
  assert.equal(again.changed, false)
  assert.equal(again.run.endedAt, 4321)
  assert.equal(again.run.resume.finalizedAt, 9000, '重复调用不刷新 finalizedAt')

  assert.equal((await store.finishReportedRun('missing')).ok, false)
  const working = runningRun({ id: 'still-working' })
  await putRun(store, working)
  assert.equal((await store.finishReportedRun('still-working')).ok, false)
})

await test('finishReportedRun：旧 ledger 无 usage 时保留现有 run.usage 或 null，不伪造 0', async () => {
  const store = freshStore()
  const oldLedger = (runId) => ({
    version: 1, runId, taskSessionId: 't', role: 'timer', phase: 'reported',
    report: { summary: 'old done', skipped: '', at: 400 }, changes: 2, closed: 0,
    changedMemories: {}, closedCandidates: {}, receipts: {}, sourceReads: {}, sourceCursors: {}, updatedAt: 1,
  })
  await putRun(store, runningRun({
    id: 'run-old-usage',
    ledger: oldLedger('run-old-usage'),
    usage: { calls: 9, tokens: 90, inputTokens: 50, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }))
  const a = await store.finishReportedRun('run-old-usage', { now: 1000 })
  assert.equal(a.ok, true)
  assert.equal(a.run.status, 'completed')
  assert.deepEqual(a.run.usage, { calls: 9, tokens: 90, inputTokens: 50, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 })
  assert.equal(a.run.detail, 'old done')
  assert.equal(a.run.endedAt, 400)

  await putRun(store, runningRun({ id: 'run-old-null', ledger: oldLedger('run-old-null'), usage: null }))
  const b = await store.finishReportedRun('run-old-null', { now: 1000 })
  assert.equal(b.ok, true)
  assert.equal(b.run.usage, null, '旧台账无 usage 且 run.usage 也为空 -> 保持 null，不造 0')
})

await test('reconcileRunsOnBoot：reported->completed、working+快照->interrupted、无快照->旧孤儿、幂等计数', async () => {
  const store = freshStore()
  await store.setS2State({ lastScanCursor: 'cur-before', lastFullScanAt: 1, lastCollectError: 'old-error' })
  // R1: running + reported（timer completion 待应用）
  await putRun(store, runningRun({
    id: 'r1-reported',
    startedAt: 1,
    task: { role: 'timer', scope: 'timer', sessionIds: ['s1'], pending: [] },
    ledger: normalizeLedger({
      runId: 'r1-reported', taskSessionId: 't1', role: 'timer', phase: 'reported',
      report: { summary: '完成报告', at: 1000 }, changes: 3,
      usage: { calls: 1, tokens: 50, inputTokens: 30, outputTokens: 20 },
    }),
    resume: {
      version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null,
      lease: { attempt: 1, owner: 'boot', since: 10 },
      completion: {
        kind: 'timer', scanCursorBefore: 'cur-before', scanCursorAfter: 'cur-after', scanDone: true, doneAt: 1000,
        fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: null,
      },
      finalizedAt: null,
    },
  }))
  // R2: running + working + 完整快照，无 intents
  await putRun(store, runningRun({
    id: 'r2-working',
    startedAt: 2,
    resume: {
      version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null,
      lease: { attempt: 1, owner: 'boot', since: 20 }, completion: null, finalizedAt: null,
    },
  }))
  // R3: running + working + 完整快照 + 未决 intent
  const r3 = runningRun({
    id: 'r3-intent',
    startedAt: 3,
    resume: {
      version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null,
      lease: { attempt: 1, owner: 'boot', since: 30 }, completion: null, finalizedAt: null,
    },
  })
  r3.ledger.intents = { k1: { tool: 'memory_save', at: 1, state: 'pending', args: { secret: 'x' } } }
  await putRun(store, r3)
  // R4: running + working + 旧数据（无 task/resume）
  const r4 = baseRun({ id: 'r4-legacy', status: 'running', detail: null })
  delete r4.task
  delete r4.resume
  delete r4.origin
  await putRun(store, r4)
  // R5: 已 interrupted + 完整快照 + intents，blockedBy 空
  const r5 = baseRun({
    id: 'r5-interrupted',
    resume: {
      version: 1, attempts: 2, stopReason: 'process-exit', interruptedAt: 999, blockedBy: null,
      lease: null, completion: null, finalizedAt: null,
    },
  })
  r5.ledger.intents = { k1: { tool: 'memory_close_candidate', at: 2, state: 'unknown' } }
  await putRun(store, r5)
  // R6: 旧 interrupted（无快照）即便有 intents 也不动 blockedBy
  const r6 = baseRun({
    id: 'r6-old-interrupted',
    task: null,
    resume: { version: 1, attempts: 1, stopReason: 'x', interruptedAt: 777, blockedBy: null, lease: null, completion: null, finalizedAt: null },
  })
  r6.ledger.intents = { k1: { tool: 'memory_save', at: 3, state: 'pending' } }
  await putRun(store, r6)

  const result = await store.reconcileRunsOnBoot({ now: 5000, owner: 'boot' })
  assert.equal(result.reported, 1)
  assert.equal(result.interrupted, 2)
  assert.equal(result.orphaned, 1)
  assert.equal(result.needsReview, 2, 'r3 + r5')
  assert.equal(result.failed, 0)

  const r1After = getRun(store, 'r1-reported')
  assert.equal(r1After.status, 'completed')
  assert.equal(r1After.detail, '完成报告')
  assert.equal(r1After.changes, 3)
  assert.equal(r1After.endedAt, 1000)
  assert.equal(r1After.resume.finalizedAt, 5000)
  assert.deepEqual(r1After.task, { role: 'timer', scope: 'timer', sessionIds: ['s1'], pending: [] })
  assert.equal(r1After.ledger.phase, 'reported', '不改 ledger')
  assert.equal(r1After.resume.completion.appliedAt > 0, true, 'reported 收尾后应用 completion')
  const st = store.getS2State()
  assert.equal(st.lastScanCursor, 'cur-after')
  assert.equal(st.lastFullScanAt, 1000)
  assert.equal(st.lastCollectError, null)

  const r2After = getRun(store, 'r2-working')
  assert.equal(r2After.status, 'interrupted')
  assert.equal(r2After.endedAt, null, '不伪造 endedAt')
  assert.equal(r2After.resume.lease, null)
  assert.equal(r2After.resume.stopReason, 'process-exit')
  assert.equal(r2After.resume.blockedBy, null)
  assert.equal(r2After.resume.interruptedAt, 5000)
  assert.equal(r2After.resume.attempts, 1)
  assert.deepEqual(r2After.task, baseRun().task)
  assert.equal(r2After.ledger.changes, 0)

  const r3After = getRun(store, 'r3-intent')
  assert.equal(r3After.status, 'interrupted')
  assert.equal(r3After.resume.blockedBy, 'needs-review')
  assert.equal(r3After.resume.stopReason, 'process-exit')
  assert.equal(r3After.resume.lease, null)
  assert.equal(r3After.endedAt, null)
  assert.ok(r3After.ledger.intents.k1, '保留 intents')

  const r4After = getRun(store, 'r4-legacy')
  assert.equal(r4After.status, 'skipped')
  assert.equal(r4After.detail, 'orphaned: process ended before this run finished')
  assert.equal(r4After.endedAt, null)
  assert.equal(r4After.orphanedAt, 5000)
  assert.equal(r4After.resume, undefined)

  const r5After = getRun(store, 'r5-interrupted')
  assert.equal(r5After.status, 'interrupted')
  assert.equal(r5After.resume.blockedBy, 'needs-review')
  assert.equal(r5After.resume.interruptedAt, 999, '不重置已有 interruptedAt')
  assert.equal(r5After.resume.attempts, 2)

  const r6After = getRun(store, 'r6-old-interrupted')
  assert.equal(r6After.resume.blockedBy, null, '旧/不可续 interrupted 不动')
  assert.equal(r6After.resume.interruptedAt, 777)

  // 幂等：再次对账不重复计数/不重置时刻/不重复应用 completion
  const result2 = await store.reconcileRunsOnBoot({ now: 9000, owner: 'boot' })
  assert.equal(result2.reported, 0)
  assert.equal(result2.interrupted, 0)
  assert.equal(result2.orphaned, 0)
  assert.equal(result2.needsReview, 2)
  assert.equal(result2.failed, 0)
  assert.equal(getRun(store, 'r2-working').resume.interruptedAt, 5000)
  assert.equal(getRun(store, 'r5-interrupted').resume.interruptedAt, 999)
  assert.equal(getRun(store, 'r1-reported').resume.finalizedAt, 5000)
  assert.equal(store.getS2State().lastScanCursor, 'cur-after')
})

await test('reconcileRunsOnBoot：单条坏记录 catch 计入 failed，不阻断其他记录', async () => {
  const store = freshStore()
  const runs = store.runs
  const origUpdate = runs.update.bind(runs)
  runs.update = async (k, fn) => {
    if (k === 'bad-run') throw new Error('boom')
    return origUpdate(k, fn)
  }
  await putRun(store, runningRun({ id: 'bad-run' }))
  await putRun(store, runningRun({ id: 'good-run' }))
  const result = await store.reconcileRunsOnBoot({ now: 100 })
  assert.equal(result.failed, 1)
  assert.equal(result.interrupted, 1)
  assert.equal(getRun(store, 'good-run').status, 'interrupted')
  assert.equal(getRun(store, 'bad-run').status, 'running')
})

// ---------------------------------------------------------------------------
console.log('[applyRunCompletion]')

function completedRun(id, completion) {
  return baseRun({
    id,
    status: 'completed',
    endedAt: 200,
    resume: {
      version: 1, attempts: 1, stopReason: null, interruptedAt: 100, blockedBy: null, lease: null,
      completion, finalizedAt: 200,
    },
  })
}

await test('applyRunCompletion timer：推进游标、scanDone 置 lastFullScanAt 清错、写 appliedAt 且幂等', async () => {
  const store = freshStore()
  await store.setS2State({ lastScanCursor: 'b1', lastFullScanAt: 1, lastCollectError: 'scan-error' })
  await putRun(store, completedRun('run-t', {
    kind: 'timer', scanCursorBefore: 'b1', scanCursorAfter: 'b2', scanDone: true, doneAt: 5000,
    fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: null,
  }))
  const res = await store.applyRunCompletion('run-t', { now: 6000 })
  assert.equal(res.applied, true)
  assert.ok(res.run.resume.completion.appliedAt > 0)
  const st = store.getS2State()
  assert.equal(st.lastScanCursor, 'b2')
  assert.equal(st.lastFullScanAt, 5000)
  assert.equal(st.lastCollectError, null)
  assert.equal(res.state.lastScanCursor, 'b2')
  const appliedAt = res.run.resume.completion.appliedAt
  const again = await store.applyRunCompletion('run-t', { now: 7000 })
  assert.equal(again.applied, false)
  assert.equal(again.run.resume.completion.appliedAt, appliedAt, '幂等：appliedAt 不变')
  assert.equal(store.getS2State().lastScanCursor, 'b2')
})

await test('applyRunCompletion timer：不倒退别的 run 已推进的游标', async () => {
  const store = freshStore()
  await store.setS2State({ lastScanCursor: 'advanced-by-other' })
  await putRun(store, completedRun('run-regress', {
    kind: 'timer', scanCursorBefore: 'b1', scanCursorAfter: 'b2', scanDone: false, doneAt: 5000,
    fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: null,
  }))
  const res = await store.applyRunCompletion('run-regress', { now: 6000 })
  assert.equal(res.applied, true)
  assert.equal(store.getS2State().lastScanCursor, 'advanced-by-other', '不倒退')
  assert.ok(res.run.resume.completion.appliedAt > 0, '仍记已应用')
})

await test('applyRunCompletion timer：before/after 都为 null 视为整圈结束', async () => {
  const store = freshStore()
  await store.setS2State({ lastScanCursor: null, lastFullScanAt: 10, lastCollectError: 'e' })
  await putRun(store, completedRun('run-null', {
    kind: 'timer', scanCursorBefore: null, scanCursorAfter: null, scanDone: true, doneAt: 8000,
    fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: null,
  }))
  const res = await store.applyRunCompletion('run-null', { now: 9000 })
  assert.equal(res.applied, true)
  assert.equal(store.getS2State().lastScanCursor, null)
  assert.equal(store.getS2State().lastFullScanAt, 8000)
  assert.equal(store.getS2State().lastCollectError, null)
})

await test('applyRunCompletion backlog / manual-all', async () => {
  const store = freshStore()
  await store.setS2State({ lastBacklogScanAt: 1, lastCollectError: 'backlog-err' })
  await putRun(store, completedRun('run-b', {
    kind: 'backlog', scanCursorBefore: null, scanCursorAfter: null, scanDone: false, doneAt: 5000,
    fullScanDone: false, backlogDone: true, applyAfter: null, appliedAt: null,
  }))
  const b = await store.applyRunCompletion('run-b', { now: 6000 })
  assert.equal(b.applied, true)
  assert.equal(store.getS2State().lastBacklogScanAt, 5000)
  assert.equal(store.getS2State().lastCollectError, null)

  await store.setS2State({ lastFullScanAt: 1, lastScanCursor: 'partial', lastCollectError: 'x' })
  await putRun(store, completedRun('run-all', {
    kind: 'manual-all', scanCursorBefore: null, scanCursorAfter: null, scanDone: false, doneAt: 7000,
    fullScanDone: true, backlogDone: false, applyAfter: null, appliedAt: null,
  }))
  const a = await store.applyRunCompletion('run-all', { now: 8000 })
  assert.equal(a.applied, true)
  assert.equal(store.getS2State().lastFullScanAt, 7000)
  assert.equal(store.getS2State().lastScanCursor, null)
})

await test('applyRunCompletion：applyAfter 未到不应用，到点后应用；interrupted/无 completion 不应用', async () => {
  const store = freshStore()
  await store.setS2State({ lastScanCursor: 'before' })
  await putRun(store, completedRun('run-later', {
    kind: 'timer', scanCursorBefore: 'before', scanCursorAfter: 'after', scanDone: false, doneAt: 1,
    fullScanDone: false, backlogDone: false, applyAfter: 10000, appliedAt: null,
  }))
  const early = await store.applyRunCompletion('run-later', { now: 5000 })
  assert.equal(early.applied, false)
  assert.equal(early.run.resume.completion.appliedAt, null)
  assert.equal(store.getS2State().lastScanCursor, 'before')
  const due = await store.applyRunCompletion('run-later', { now: 10000 })
  assert.equal(due.applied, true)
  assert.equal(store.getS2State().lastScanCursor, 'after')

  const interrupted = baseRun({
    id: 'run-interrupted-comp',
    resume: {
      version: 1, attempts: 1, stopReason: null, interruptedAt: 1, blockedBy: null, lease: null,
      completion: { kind: 'timer', scanCursorBefore: 'after', scanCursorAfter: 'regress', scanDone: false, doneAt: 1, fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: null },
      finalizedAt: null,
    },
  })
  await putRun(store, interrupted)
  const ni = await store.applyRunCompletion('run-interrupted-comp', { now: 20000 })
  assert.equal(ni.applied, false)
  assert.equal(store.getS2State().lastScanCursor, 'after', 'interrupted 不应用')
  assert.equal(getRun(store, 'run-interrupted-comp').resume.completion.appliedAt, null)

  await putRun(store, completedRun('run-nocomp', null))
  const nc = await store.applyRunCompletion('run-nocomp', { now: 1 })
  assert.equal(nc.applied, false)
  assert.equal(getRun(store, 'run-nocomp').resume.completion, null)
})

// ---------------------------------------------------------------------------
console.log('[prune 保护]')

await test('prune 保留 running/interrupted/未应用 completion，只按 startedAt 淘汰终态', async () => {
  const store = freshStore()
  const mk = (id, status, startedAt, resume = null) => ({
    id, trigger: 'timer', role: 'timer', scope: 'timer', status, detail: null,
    findings: 0, changes: 0, startedAt, endedAt: null, resume,
  })
  await putRun(store, mk('p-running', 'running', 1))
  await putRun(store, mk('p-interrupted', 'interrupted', 2))
  await putRun(store, mk('p-pending', 'completed', 3, {
    version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null, lease: null,
    completion: { kind: 'timer', scanCursorBefore: null, scanCursorAfter: null, scanDone: false, doneAt: 1, fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: null },
    finalizedAt: 1,
  }))
  await putRun(store, mk('p-applied-new', 'completed', 10, {
    version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null, lease: null,
    completion: { kind: 'timer', scanCursorBefore: null, scanCursorAfter: null, scanDone: false, doneAt: 1, fullScanDone: false, backlogDone: false, applyAfter: null, appliedAt: 99 },
    finalizedAt: 1,
  }))
  await putRun(store, mk('p-failed', 'failed', 9))
  await putRun(store, mk('p-skipped', 'skipped', 8))
  await putRun(store, mk('p-old-completed', 'completed', 7))
  await putRun(store, mk('p-partial', 'partial', 6))

  const removed = await store.prune({ now: 100000, runsMax: 2 })
  assert.equal(removed.runs, 3, '只淘汰最旧 3 条可清理终态')
  assert.ok(getRun(store, 'p-running'), 'running 保留')
  assert.ok(getRun(store, 'p-interrupted'), 'interrupted 保留')
  assert.ok(getRun(store, 'p-pending'), '未应用 completion 保留')
  assert.ok(getRun(store, 'p-applied-new'), '最新可清理终态保留')
  assert.ok(getRun(store, 'p-failed'), '次新可清理终态保留')
  assert.equal(getRun(store, 'p-skipped'), undefined)
  assert.equal(getRun(store, 'p-old-completed'), undefined)
  assert.equal(getRun(store, 'p-partial'), undefined)
})

// ---------------------------------------------------------------------------
console.log('[abandonInterruptedRun / recheckInterruptedRun]')

await test('abandonInterruptedRun：仅 interrupted 可放弃，置 failed/endedAt/abandoned，保留 ledger/task', async () => {
  const store = freshStore()
  const run = baseRun({
    id: 'run-ab',
    detail: null,
    resume: {
      version: 1, attempts: 2, stopReason: 'intent-unknown', interruptedAt: 400, blockedBy: 'needs-review',
      lease: null, completion: null, finalizedAt: null,
    },
  })
  run.ledger.changes = 3
  await putRun(store, run)
  const res = await store.abandonInterruptedRun('run-ab', { now: 5000 })
  assert.equal(res.ok, true)
  assert.equal(res.run.status, 'failed')
  assert.equal(res.run.detail, 'abandoned by owner')
  assert.equal(res.run.endedAt, 5000)
  assert.equal(res.run.resume.stopReason, 'abandoned')
  assert.equal(res.run.resume.blockedBy, null)
  assert.equal(res.run.resume.lease, null)
  assert.equal(res.run.resume.finalizedAt, 5000)
  assert.equal(res.run.resume.attempts, 2)
  assert.equal(res.run.ledger.changes, 3, '保留 ledger')
  assert.deepEqual(res.run.task, run.task, '保留 task')
  assert.equal((await store.abandonInterruptedRun('run-ab')).reason, 'not-resumable')
  assert.equal((await store.abandonInterruptedRun('nope')).reason, 'not-found')
  await putRun(store, runningRun({ id: 'run-ab-running' }))
  assert.equal((await store.abandonInterruptedRun('run-ab-running')).reason, 'not-resumable')
})

await test('recheckInterruptedRun：intents 清空后清 blockedBy/stopReason，仍有 intents 保持 needs-review', async () => {
  const store = freshStore()
  const reviewResume = {
    version: 1, attempts: 2, stopReason: 'intent-unknown', interruptedAt: 400, blockedBy: 'needs-review',
    lease: null, completion: null, finalizedAt: null,
  }
  const mkLedger = (id) => {
    const l = emptyLedger({ runId: id, taskSessionId: 't', role: 'timer' })
    l.intents = { k1: { tool: 'memory_save', at: 1, state: 'pending', args: { content: 'x' } } }
    return l
  }
  await putRun(store, baseRun({ id: 'rc-clear', resume: reviewResume, ledger: mkLedger('rc-clear') }))
  const cleared = await store.recheckInterruptedRun('rc-clear', async (raw) => {
    assert.ok(raw.intents.k1, 'mutate 收到台账副本')
    assert.equal(raw.changes, 0)
    raw.intents = {}
    raw.receipts.k1 = { tool: 'memory_save', at: 2, result: { id: 'm1' } }
    raw.changes = 1
    return raw
  })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.blocked, false)
  assert.equal(cleared.blockedBy, null)
  assert.equal(cleared.run.status, 'interrupted')
  assert.equal(cleared.run.resume.blockedBy, null)
  assert.equal(cleared.run.resume.stopReason, null)
  assert.equal(cleared.run.resume.attempts, 2)
  assert.equal(cleared.run.resume.lease, null)
  assert.deepEqual(cleared.run.task, baseRun().task)
  assert.equal(getRun(store, 'rc-clear').ledger.changes, 1)
  assert.ok(getRun(store, 'rc-clear').ledger.receipts.k1)

  // 仍有 intents：保持 needs-review / intent-unknown
  await putRun(store, baseRun({ id: 'rc-keep', resume: { ...reviewResume, stopReason: 'process-exit', blockedBy: null }, ledger: mkLedger('rc-keep') }))
  const kept = await store.recheckInterruptedRun('rc-keep', async (raw) => {
    raw.intents.k1.state = 'unknown'
    return raw
  })
  assert.equal(kept.ok, true)
  assert.equal(kept.blocked, true)
  assert.equal(kept.blockedBy, 'needs-review')
  assert.equal(kept.run.resume.blockedBy, 'needs-review')
  assert.equal(kept.run.resume.stopReason, 'intent-unknown')
  assert.equal(getRun(store, 'rc-keep').ledger.intents.k1.state, 'unknown')

  // mutate 返回 null 但原台账无 intents：仍按无 intents 清掉 needs-review
  const noneLedger = emptyLedger({ runId: 'rc-null', taskSessionId: 't', role: 'timer' })
  await putRun(store, baseRun({ id: 'rc-null', resume: reviewResume, ledger: noneLedger }))
  const nullRes = await store.recheckInterruptedRun('rc-null', async () => null)
  assert.equal(nullRes.ok, true)
  assert.equal(nullRes.blocked, false)
  assert.equal(nullRes.run.resume.blockedBy, null)
  assert.equal(nullRes.run.resume.stopReason, null)
})

await test('recheckInterruptedRun：mutate 抛错上抛且不改行；非 interrupted 拒绝；隔离副本', async () => {
  const store = freshStore()
  const resume = {
    version: 1, attempts: 1, stopReason: 'intent-unknown', interruptedAt: 400, blockedBy: 'needs-review',
    lease: null, completion: null, finalizedAt: null,
  }
  const ledger = emptyLedger({ runId: 'rc-throw', taskSessionId: 't', role: 'timer' })
  ledger.intents = { k1: { tool: 'memory_save', at: 1, state: 'pending' } }
  await putRun(store, baseRun({ id: 'rc-throw', resume, ledger }))
  const before = clone(getRun(store, 'rc-throw'))
  await assert.rejects(() => store.recheckInterruptedRun('rc-throw', async (raw) => {
    raw.changes = 123
    raw.intents = {}
    throw new Error('mutate-boom')
  }), /mutate-boom/)
  assert.deepEqual(getRun(store, 'rc-throw'), before, 'mutate 抛错不改行（fail-closed）')

  const missing = await store.recheckInterruptedRun('missing', async () => null)
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'not-found')
  await putRun(store, runningRun({ id: 'rc-running' }))
  const notInt = await store.recheckInterruptedRun('rc-running', async () => null)
  assert.equal(notInt.ok, false)
  assert.equal(notInt.reason, 'not-resumable')
})

// ---------------------------------------------------------------------------
console.log('[ledgerText 进度摘要]')

await test('ledgerText：保留中文进度行，加入 runId/attempt、usage、intent 摘要与已读段 next cursor，且不泄漏参数', () => {
  const state = {
    runId: 'run-text',
    attempt: 2,
    pending: [
      { id: 'cand-1', alias: 'C1', topic: '发布流程' },
      { id: 'cand-2', alias: 'C2', topic: '待处理' },
    ],
    ledger: {
      version: 2,
      runId: 'run-text',
      taskSessionId: 't',
      role: 'timer',
      phase: 'working',
      report: null,
      changes: 2,
      closed: 1,
      changedMemories: { m1: true },
      closedCandidates: { 'cand-1': { alias: 'C1' } },
      receipts: { r1: { tool: 'memory_save', at: 1, result: {} } },
      sourceReads: {},
      sourceCursors: {
        a: { sessionId: 's1', seqStart: 1, seqEnd: 10, page: 0, pages: 2, at: 1, servedAt: 1, result: { text: 'first' } },
        b: { sessionId: 's1', seqStart: 1, seqEnd: 10, page: 1, pages: 2, at: 1, result: { text: 'second' } },
      },
      usage: { calls: 3, tokens: 1200, inputTokens: 800, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0 },
      intents: {
        k1: { tool: 'memory_save', at: 1700000000000, attempt: 2, state: 'pending', args: { content: 'SECRET_ARG' } },
      },
      updatedAt: 1,
    },
  }
  const text = ledgerText(state)
  assert.match(text, /状态：整理中；已记改动 2 处，已关候选 1 条/)
  assert.match(text, /runId=run-text/)
  assert.match(text, /第 2 次尝试/)
  assert.match(text, /模型调用 3 次，tokens 1200/)
  assert.match(text, /已改记忆：m1/)
  assert.match(text, /已关候选：C1/)
  assert.match(text, /尚未关闭的候选：C2（待处理）/)
  assert.match(text, /已成功执行工具操作 1 次/)
  const expectedCursor = sourcePageCursor('s1', 1, 10, 1)
  assert.ok(text.includes(expectedCursor), '给出下一未返回页 cursor')
  assert.match(text, /memory_save/)
  assert.ok(text.includes(new Date(1700000000000).toISOString()))
  assert.match(text, /状态 pending/)
  assert.equal(text.includes('SECRET_ARG'), false, '不灌 intent 参数')
  assert.equal(text.includes('first'), false, '不灌回执原文')

  // 找不到 cursor 结构时保持原句
  const fallback = {
    ledger: {
      ...state.ledger,
      sourceCursors: {},
      sourceReads: { [sourceReadKey('s1', 1, 10)]: { sessionId: 's1', seqStart: 1, seqEnd: 10, at: 1 } },
      intents: {},
      usage: { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  }
  const fbText = ledgerText(fallback)
  assert.match(fbText, /已读原文 1 段（本任务内不要重复回读同一段）/)
  assert.equal(fbText.includes('原文续读 cursor'), false)
})

// ---------------------------------------------------------------------------
if (failed > 0) {
  console.error(`B4 CORE TESTS FAILED — ${failed} failed, ${checks} passed.`)
  process.exit(1)
}
console.log(`B4 CORE TESTS OK — ${checks} checks passed.`)
