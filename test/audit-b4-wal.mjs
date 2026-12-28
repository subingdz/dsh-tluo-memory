/**
 * B4 写工具意图 WAL + 核对器审计测试（独立可跑：node test/audit-b4-wal.mjs）
 *
 * 覆盖设计 §4.5 / §4.6 / §4.8 与 T04/T07–T11 的工具侧核心场景：
 * - save 执行成功但提交台账失败 → intent 留在持久台账、无回执；续跑核对 applied 补齐一次；重放幂等
 * - save intent 存在但记忆不存在 → not-applied 清除、不写回执不增计数；再次调用真正创建一次
 * - close_candidate：全部到达目标 stage → applied 且只计本次新关闭数；部分生效 → unknown 阻断；全没变 → not-applied
 * - b_plan / feedback：可安全重放，核对清除后重做不双计、不重复明细
 * - 其他写工具（merge/split/question/forget/confirm/dismiss）遗留 intent → 保守 unknown，不自动重放
 * - intent 持久化失败 → original 未执行；commit 失败 → 抛错并标记台账不可写；report 在 blocked 下失败
 * - 旧无 attempt 工具路径（非严格 updateRunLedger）保持回执幂等
 */
import assert from 'node:assert/strict'
import { Store } from '../src/store.js'
import { buildS2ToolSpecs } from '../src/s2/tools.js'
import { createState, resetState } from '../src/s2/task.js'
import { emptyLedger, receiptKey } from '../src/s2/ledger.js'
import {
  hasUnresolvedIntents,
  intentSummary,
  prepareIntent,
  reconcileIntent,
  reconcileRunIntents,
  reconcileLedgerIntents,
} from '../src/s2/intents.js'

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

async function newStore() {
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

let runSeq = 0
const TASK_SESSION = 'tluo-memory-task-v1-88888888-8888-4888-8888-888888888888'
const TARGET_SESSION = 'sess-target'

async function newRun(opts = {}) {
  const store = opts.store || await newStore()
  runSeq += 1
  const runId = opts.runId || ('run-wal-' + runSeq)
  const taskSessionId = opts.taskSessionId || TASK_SESSION
  const role = opts.role || 'backlog'
  await store.startRun({
    id: runId,
    role,
    status: 'running',
    ledger: emptyLedger({ runId, taskSessionId, role }),
    resume: { attempts: 1, lease: { attempt: 1, owner: runId } },
  })
  return { store, runId, taskSessionId, role }
}

function makeState(run, patch = {}) {
  const row = run.store.runs.get(run.runId)
  const state = createState()
  resetState(state, {
    role: run.role,
    taskSessionId: run.taskSessionId,
    runId: run.runId,
    attempt: 1,
    cwd: 'D:\\proj',
    sessionIds: [TARGET_SESSION],
    ledger: row?.ledger || null,
    ...patch,
  })
  return state
}

function stateFromRun(run, patch = {}) {
  const row = run.store.runs.get(run.runId)
  const attempt = Number(row?.resume?.lease?.attempt) || 1
  return makeState(run, { attempt, ledger: row?.ledger || null, ...patch })
}

function toolsFor(store, state, config = {}) {
  const specs = buildS2ToolSpecs({ store, state, ctx: null, config })
  const out = {}
  for (const spec of specs) out[spec.name] = spec
  return out
}

async function bumpLease(store, runId) {
  const cur = store.runs.get(runId)
  const prev = Number(cur?.resume?.lease?.attempt) || 1
  const next = {
    ...cur,
    resume: {
      ...(cur.resume || {}),
      attempts: (Number(cur.resume?.attempts) || 1) + 1,
      lease: { ...(cur.resume?.lease || {}), attempt: prev + 1 },
    },
  }
  await store.runs.put(runId, next)
  return prev + 1
}

/** 让第 failOn 次 fenced 台账写失败（模拟崩溃/存储故障）。 */
function failFencedCall(store, failOn) {
  const original = store.updateRunLedgerForAttempt.bind(store)
  let calls = 0
  store.updateRunLedgerForAttempt = async (runId, attempt, mutate) => {
    calls += 1
    if (failOn(calls)) {
      const err = new Error('simulated ledger store failure')
      err.code = 'SIMULATED_CRASH'
      throw err
    }
    return original(runId, attempt, mutate)
  }
  return {
    calls: () => calls,
    restore() { delete store.updateRunLedgerForAttempt },
  }
}

function saveArgs(content) {
  return { domain: 'project', domainKey: 'D:\\proj', content, summary: 'wal ' + content.slice(0, 20) }
}

async function putCandidate(store, id, stage = 'pending', extra = {}) {
  const row = { id, stage, sessionId: TARGET_SESSION, turn: 1, seqStart: 1, seqEnd: 2, topic: 't', summary: 's', rationale: '', signals: [], memoryId: null, ...extra }
  await store.candidates.put(id, row)
  return row
}

async function newMemory(store, extra = {}) {
  return store.createMemory({
    domain: 'project',
    domainKey: 'D:\\proj',
    content: '旧正文',
    summary: '旧摘要',
    confidence: 0.5,
    validity: 'valid',
    needsReview: false,
    provenance: { sessionId: TARGET_SESSION, seqStart: 1, seqEnd: 2 },
    sessionId: TARGET_SESSION,
    ...extra,
  })
}

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log('ok   ' + name)
  } catch (err) {
    results.push({ name, ok: false, err })
    console.log('FAIL ' + name)
    console.log((err && err.stack) || String(err))
  }
}

/* ------------------------------------------------------------------ *
 * T07：save original 成功但 commit 台账写失败 → intent 留且无回执；
 * 新 attempt 续跑 reconcile → applied 补回执/计数一次；重放幂等、核对两次不重复
 * ------------------------------------------------------------------ */
await test('T07 save: commit 失败后 intent/无回执，续跑核对 applied 补齐一次且重放幂等', async () => {
  const run = await newRun()
  const { store } = run
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const args = saveArgs('WAL T07 首条记忆')
  const fail = failFencedCall(store, (n) => n === 2) // 1=prepareIntent, 2=commit
  try {
    await assert.rejects(() => tools.memory_save.execute(args), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      assert.match(String(err.message), /台账提交失败|回执\/计数未能持久化/)
      return true
    })
  } finally {
    fail.restore()
  }
  assert.equal(fail.calls(), 2)
  assert.equal(state.ledgerBlocked, true, 'commit 失败后 state.ledgerBlocked 必须为 true')

  // 业务副作用已发生（原工具创建了记忆），但台账没有回执/计数，intent 仍在
  const persisted = store.runs.get(run.runId).ledger
  const key = receiptKey('memory_save', args)
  const intent = persisted.intents[key]
  assert.ok(intent, '崩溃窗口里 intent 必须留在持久台账')
  assert.equal(intent.tool, 'memory_save')
  assert.equal(intent.state, 'pending')
  assert.deepEqual(intent.pre, { changes: 0, closed: 0 })
  assert.equal(persisted.receipts[key], undefined, '提交失败时不得写成功回执')
  assert.equal(persisted.changes, 0, 'pre 计数未被 bump 提前写入台账')
  assert.equal(persisted.closed, 0)
  assert.equal(store.memories.size, 1)
  const created = store.memories.get(intent.allocatedId)
  assert.ok(created, 'original 必须使用 intent 预分配的 allocatedId')
  assert.equal(created.id, intent.allocatedId)
  assert.match(intent.allocatedId, /^mem-[0-9a-f]{12}$/)
  assert.ok(!JSON.stringify(intent.args).includes('sk'), 'intent.args 只保存声明参数')

  // 崩溃后重启：新 attempt + 从持久台账重建 state
  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2 })
  assert.equal(hasUnresolvedIntents(st2), true)
  const summaryList = intentSummary(st2)
  assert.equal(summaryList.length, 1)
  assert.deepEqual(Object.keys(summaryList[0]).sort(), ['at', 'state', 'tool'])
  assert.equal(summaryList[0].tool, 'memory_save')

  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 1)
  assert.equal(rec.cleared, 0)
  assert.deepEqual(rec.unknown, [])
  assert.equal(rec.blocked, false)
  assert.equal(rec.remaining, 0)
  assert.match(rec.summary, /补齐回执 1 项/)
  assert.equal(st2.recoverySummary, rec.summary)
  const after = store.runs.get(run.runId).ledger
  assert.deepEqual(after.receipts[key], { tool: 'memory_save', at: after.receipts[key].at, result: { id: intent.allocatedId, status: 'created' } })
  assert.equal(after.changes, 1)
  assert.equal(after.closed, 0)
  assert.equal(after.changedMemories[intent.allocatedId].at, intent.at)
  assert.equal(after.intents[key], undefined)
  assert.equal(st2.changes, 1)
  assert.equal(st2.closed, 0)
  assert.equal(hasUnresolvedIntents(st2), false)

  // 第二次核对：不重复补回执/计数
  const before = JSON.stringify(store.runs.get(run.runId).ledger)
  const rec2 = await reconcileRunIntents(store, st2)
  assert.deepEqual({ applied: rec2.applied, cleared: rec2.cleared, unknown: rec2.unknown, blocked: rec2.blocked }, { applied: 0, cleared: 0, unknown: [], blocked: false })
  assert.equal(JSON.stringify(store.runs.get(run.runId).ledger), before)

  // 同参再次调用：命中回执直接返回，不再创建记忆
  const tools2 = toolsFor(store, st2)
  const replay = await tools2.memory_save.execute(args)
  assert.deepEqual(replay, { id: intent.allocatedId, status: 'created' })
  assert.equal(store.memories.size, 1, '回执重放不得新增记忆')
  assert.equal(store.runs.get(run.runId).ledger.changes, 1)
  assert.equal(Object.keys(store.runs.get(run.runId).ledger.receipts).length, 1)
})

/* ------------------------------------------------------------------ *
 * T08：intent 存在但 memory 不存在 → not-applied；清除后不写回执不增计数；
 * 再次调用 original 真正创建一次
 * ------------------------------------------------------------------ */
await test('T08 save: 记忆不存在 → 核对 not-applied 清意图，不写回执；再次调用创建一次', async () => {
  const run = await newRun()
  const { store } = run
  const state = makeState(run)
  const args = saveArgs('WAL T08 事后创建')
  const key = receiptKey('memory_save', args)
  const deadId = 'mem-deadbeef0000'
  await prepareIntent(store, state, {
    key,
    tool: 'memory_save',
    args,
    at: Date.now(),
    anchors: { allocatedId: deadId, domain: 'project', domainKey: 'D:\\proj' },
    delta: { changes: 1, closed: 0, changedMemories: [{ id: deadId }], closedCandidates: [] },
  })
  assert.equal(store.memories.get(deadId), undefined)
  assert.ok(store.runs.get(run.runId).ledger.intents[key], 'prepareIntent 必须已持久化意图')

  const rec = await reconcileRunIntents(store, state)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 1)
  assert.deepEqual(rec.unknown, [])
  assert.equal(rec.blocked, false)
  const clearedLedger = store.runs.get(run.runId).ledger
  assert.equal(clearedLedger.intents[key], undefined)
  assert.equal(clearedLedger.receipts[key], undefined, 'not-applied 不得写回执')
  assert.equal(clearedLedger.changes, 0)
  assert.equal(store.memories.size, 0)

  // 此时再次调用 original：真正创建一次
  const tools = toolsFor(store, state)
  const out = await tools.memory_save.execute(args)
  assert.equal(out.status, 'created')
  assert.equal(store.memories.size, 1)
  assert.ok(store.memories.get(out.id))
  const ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.receipts[key].result, out)
  assert.equal(ledger.changes, 1)
  assert.equal(ledger.intents[key], undefined)
  assert.equal(state.changes, 1)

  // 再调一次回执重放
  const again = await tools.memory_save.execute(args)
  assert.deepEqual(again, out)
  assert.equal(store.memories.size, 1)
  assert.equal(store.runs.get(run.runId).ledger.changes, 1)
})

await test('T08b save: 同键遗留 pending intent 时工具调用先核对 not-applied 再执行一次', async () => {
  const run = await newRun()
  const { store } = run
  const state = makeState(run)
  const args = saveArgs('WAL T08b 同键重试')
  const key = receiptKey('memory_save', args)
  const deadId = 'mem-000000000001'
  await prepareIntent(store, state, {
    key,
    tool: 'memory_save',
    args,
    at: Date.now(),
    anchors: { allocatedId: deadId, domain: 'project', domainKey: 'D:\\proj' },
    delta: { changes: 1, closed: 0, changedMemories: [{ id: deadId }], closedCandidates: [] },
  })
  const tools = toolsFor(store, state)
  const out = await tools.memory_save.execute(args)
  assert.equal(out.status, 'created')
  assert.notEqual(out.id, deadId, 'not-applied 后应重新分配新 id 真正执行')
  assert.equal(store.memories.size, 1)
  const ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key], undefined)
  assert.deepEqual(ledger.receipts[key].result, out)
  assert.equal(ledger.changes, 1)
})

/* ------------------------------------------------------------------ *
 * intent 持久化失败 → original 未执行；后续写/report fail-closed
 * ------------------------------------------------------------------ */
await test('intent 持久化失败：original 未执行、state 标记 blocked，report 失败且 reported=false', async () => {
  const run = await newRun()
  const { store } = run
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const fail = failFencedCall(store, (n) => n === 1)
  try {
    await assert.rejects(() => tools.memory_save.execute(saveArgs('不应被创建')), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      assert.match(String(err.message), /写意图未能持久化/)
      return true
    })
  } finally {
    fail.restore()
  }
  assert.equal(fail.calls(), 1)
  assert.equal(store.memories.size, 0, 'intent 未持久化时绝不能执行 original')
  assert.equal(state.ledgerBlocked, true)
  assert.match(state.ledgerPersistError, /simulated ledger store failure/)
  const ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.deepEqual(ledger.receipts, {})
  assert.equal(ledger.changes, 0)
  assert.equal(ledger.phase, 'working')

  await assert.rejects(() => tools.memory_report.execute({ summary: '不应该成功' }), (err) => {
    assert.equal(err.code, 'LEDGER_NOT_PERSISTED')
    assert.match(String(err.message), /台账不可写/)
    return true
  })
  assert.equal(state.reported, false)
  assert.equal(store.runs.get(run.runId).ledger.phase, 'working')
  assert.equal(store.runs.get(run.runId).ledger.report, null)

  // 后续写工具在 blocked 状态下也拒绝，不产生副作用
  await assert.rejects(() => tools.memory_save.execute(saveArgs('阻断后不应创建')), /台账不可写|停止继续写入/)
  assert.equal(store.memories.size, 0)
})

await test('fenced 写遇到 STALE_ATTEMPT：不执行 original，lease 不匹配即停', async () => {
  const run = await newRun()
  const { store } = run
  const state = makeState(run, { attempt: 99 })
  const tools = toolsFor(store, state)
  await assert.rejects(() => tools.memory_save.execute(saveArgs('stale')), (err) => {
    assert.equal(err.code, 'STALE_ATTEMPT')
    return true
  })
  assert.equal(store.memories.size, 0)
  assert.equal(state.ledgerBlocked, true)
})

/* ------------------------------------------------------------------ *
 * close_candidate：全部 target 到达目标 stage → applied；部分 → unknown；全没变 → not-applied
 * ------------------------------------------------------------------ */
await test('close_candidate: original 成功但 commit 失败 → 续跑 applied 只计新关闭数一次，重放幂等', async () => {
  const run = await newRun()
  const { store } = run
  await putCandidate(store, 'cand-aaa111', 'pending')
  await putCandidate(store, 'cand-bbb222', 'pending')
  const state = makeState(run, { pending: [{ id: 'cand-aaa111', alias: 'C1' }, { id: 'cand-bbb222', alias: 'C2' }] })
  const tools = toolsFor(store, state)
  const args = { ids: ['C1', 'C2'], action: 'accepted', note: 'ok' }
  const key = receiptKey('memory_close_candidate', args)
  const fail = failFencedCall(store, (n) => n === 2)
  try {
    await assert.rejects(() => tools.memory_close_candidate.execute(args), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      return true
    })
  } finally {
    fail.restore()
  }
  assert.equal(fail.calls(), 2)
  assert.equal(state.ledgerBlocked, true)
  // 业务侧已关闭两个候选，但台账只有 pre 计数与 pending intent
  assert.equal(store.candidates.get('cand-aaa111').stage, 'audited')
  assert.equal(store.candidates.get('cand-bbb222').stage, 'audited')
  const persisted = store.runs.get(run.runId).ledger
  const intent = persisted.intents[key]
  assert.ok(intent)
  assert.equal(intent.tool, 'memory_close_candidate')
  assert.equal(intent.state, 'pending')
  assert.equal(intent.stage, 'audited')
  assert.deepEqual(intent.targets.map((t) => ({ key: t.key, alias: t.alias, wasAlready: t.wasAlready })), [
    { key: 'cand-aaa111', alias: 'C1', wasAlready: false },
    { key: 'cand-bbb222', alias: 'C2', wasAlready: false },
  ])
  assert.deepEqual(intent.missing, [])
  assert.equal(persisted.receipts[key], undefined)
  assert.equal(persisted.closed, 0, '崩溃后 pre 计数仍为 0，尚未提交')
  assert.deepEqual(persisted.closedCandidates, {})

  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2, pending: state.pending })
  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 1)
  assert.equal(rec.cleared, 0)
  assert.deepEqual(rec.unknown, [])
  assert.equal(rec.blocked, false)
  const after = store.runs.get(run.runId).ledger
  assert.deepEqual(after.receipts[key], {
    tool: 'memory_close_candidate',
    at: after.receipts[key].at,
    result: { closed: 2, stage: 'audited', missing: [] },
  })
  assert.equal(after.closed, 2, '本次实际新关闭 2 个，恰好计一次')
  assert.equal(after.changes, 0)
  assert.deepEqual(Object.keys(after.closedCandidates).sort(), ['cand-aaa111', 'cand-bbb222'])
  assert.equal(after.closedCandidates['cand-aaa111'].alias, 'C1')
  assert.equal(after.closedCandidates['cand-aaa111'].stage, 'audited')
  assert.equal(after.closedCandidates['cand-aaa111'].at, intent.at)
  assert.equal(after.intents[key], undefined)
  assert.equal(st2.closed, 2)
  assert.equal(st2.changes, 0)

  // 二次核对不重复计数
  const rec2 = await reconcileRunIntents(store, st2)
  assert.equal(rec2.applied + rec2.cleared, 0)
  assert.equal(rec2.blocked, false)
  assert.equal(store.runs.get(run.runId).ledger.closed, 2)

  // 同参回执重放：不再 patch，不再计数
  const tools2 = toolsFor(store, st2)
  const replay = await tools2.memory_close_candidate.execute(args)
  assert.deepEqual(replay, { closed: 2, stage: 'audited', missing: [] })
  assert.equal(store.runs.get(run.runId).ledger.closed, 2)
  // 重放不得改动候选（stage/updatedAt 不变）
  assert.equal(store.candidates.get('cand-aaa111').stage, 'audited')
})

await test('close_candidate: 部分 target 生效 → unknown 保留 intent 并停 needs-review，不自动补写也拒绝重放', async () => {
  const run = await newRun()
  const { store } = run
  await putCandidate(store, 'cand-ccc333', 'pending')
  await putCandidate(store, 'cand-ddd444', 'pending')
  const state = makeState(run, { pending: [{ id: 'cand-ccc333', alias: 'C1' }, { id: 'cand-ddd444', alias: 'C2' }] })
  const tools = toolsFor(store, state)
  const args = { ids: ['C1', 'C2'], action: 'rejected' }
  const key = receiptKey('memory_close_candidate', args)

  const origPatch = store.patchCandidate.bind(store)
  let patchCalls = 0
  store.patchCandidate = async (id, patch) => {
    patchCalls += 1
    if (patchCalls === 2) throw new Error('simulated patch failure')
    return origPatch(id, patch)
  }
  try {
    await assert.rejects(() => tools.memory_close_candidate.execute(args), (err) => {
      assert.equal(err.code, 'INTENT_UNKNOWN')
      assert.match(String(err.message), /结果不确定/)
      assert.match(String(err.message), /不能重放/)
      return true
    })
  } finally {
    delete store.patchCandidate
  }
  assert.equal(patchCalls, 2)
  assert.equal(store.candidates.get('cand-ccc333').stage, 'rejected', '第一个候选已生效')
  assert.equal(store.candidates.get('cand-ddd444').stage, 'pending', '第二个候选未被改动')
  assert.equal(state.blockedBy, 'needs-review')
  assert.equal(state.reviewRequired, true)
  assert.notEqual(state.ledgerBlocked, true, 'unknown 是业务不确定，不是台账不可写')

  const ledger = store.runs.get(run.runId).ledger
  const intent = ledger.intents[key]
  assert.ok(intent, 'unknown 意图必须保留')
  assert.equal(intent.state, 'unknown')
  assert.match(String(intent.unknownEvidence), /部分|1\/2/)
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(ledger.closed, 0, 'unknown 不自动提交计数')
  assert.deepEqual(ledger.closedCandidates, {})

  // 同键再次调用：必须直接拒绝，绝不再次执行 original（否则可能重复关闭/误补）
  const tools2 = toolsFor(store, state)
  const before = JSON.stringify(store.runs.get(run.runId).ledger)
  await assert.rejects(() => tools2.memory_close_candidate.execute(args), (err) => {
    assert.equal(err.code, 'INTENT_UNKNOWN')
    return true
  })
  assert.equal(store.candidates.get('cand-ddd444').stage, 'pending', '不得自动补齐第二个候选')
  assert.equal(JSON.stringify(store.runs.get(run.runId).ledger), before, '拒绝重放不应改动台账')

  // 续跑核对：unknown 保留、blocked、不自动提交
  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2, pending: state.pending })
  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 0)
  assert.equal(rec.unknown.length, 1)
  assert.equal(rec.unknown[0].key, key)
  assert.equal(rec.unknown[0].tool, 'memory_close_candidate')
  assert.equal(rec.unknown[0].state, 'unknown')
  assert.equal(rec.blocked, true)
  assert.equal(st2.blockedBy, 'needs-review')
  assert.equal(st2.reviewRequired, true)
  assert.match(rec.summary, /结果不确定/)
  assert.equal(store.runs.get(run.runId).ledger.closed, 0)
  assert.equal(store.runs.get(run.runId).ledger.receipts[key], undefined)
  assert.equal(store.runs.get(run.runId).ledger.intents[key].state, 'unknown')

  // 新 state 下 report 不得收尾
  const tools3 = toolsFor(store, st2)
  await assert.rejects(() => tools3.memory_report.execute({ summary: '不应收尾' }), (err) => {
    assert.equal(err.code, 'INTENTS_UNRESOLVED')
    return true
  })
  assert.equal(st2.reported, false)
})

await test('close_candidate: 候选读取失败/缺失 → unknown（不能断言没生效）', async () => {
  const run = await newRun()
  const { store } = run
  await putCandidate(store, 'cand-eee555', 'pending')
  await putCandidate(store, 'cand-fff666', 'pending')
  const state = makeState(run, { pending: [{ id: 'cand-eee555', alias: 'C1' }, { id: 'cand-fff666', alias: 'C2' }] })
  const tools = toolsFor(store, state)
  const args = { ids: ['C1', 'C2'], action: 'skipped' }
  const key = receiptKey('memory_close_candidate', args)
  // 模拟 original 只 patch 成功一个且第二个读取抛错：直接用 prepareIntent 造部分生效现场更可控
  const key2 = key
  await prepareIntent(store, state, {
    key: key2,
    tool: 'memory_close_candidate',
    args,
    at: Date.now(),
    anchors: {
      targets: [
        { key: 'cand-eee555', alias: 'C1', wasAlready: false, memoryId: null },
        { key: 'cand-fff666', alias: 'C2', wasAlready: false, memoryId: null },
      ],
      stage: 'skipped',
      memoryId: null,
      note: '',
      missing: [],
    },
    delta: { changes: 0, closed: 2, changedMemories: [], closedCandidates: [{ key: 'cand-eee555', alias: 'C1', stage: 'skipped' }, { key: 'cand-fff666', alias: 'C2', stage: 'skipped' }] },
  })
  // 两个候选都还在 pending，但第二个候选被别处删除：第一个没变、第二个缺失 → unknown
  await store.candidates.delete('cand-fff666')
  const rec = await reconcileRunIntents(store, state)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 0)
  assert.equal(rec.unknown.length, 1)
  assert.equal(rec.blocked, true)
  assert.equal(store.runs.get(run.runId).ledger.intents[key].state, 'unknown')
  assert.equal(store.runs.get(run.runId).ledger.closed, 0)
})

await test('close_candidate: 同键旧 intent 但候选全没变 → not-applied 清除后工具真正执行一次；已stage目标不重复计 closed', async () => {
  const run = await newRun()
  const { store } = run
  await putCandidate(store, 'cand-ggg777', 'pending')
  await putCandidate(store, 'cand-hhh888', 'pending')
  const state = makeState(run, { pending: [{ id: 'cand-ggg777', alias: 'C1' }, { id: 'cand-hhh888', alias: 'C2' }] })
  const args = { ids: ['C1', 'C2'], action: 'rejected' }
  const key = receiptKey('memory_close_candidate', args)
  // 手工造“崩溃在 original 之前”的 pending intent：候选仍是 pending → 核对 not-applied
  await prepareIntent(store, state, {
    key,
    tool: 'memory_close_candidate',
    args,
    at: Date.now(),
    anchors: {
      targets: [
        { key: 'cand-ggg777', alias: 'C1', wasAlready: false, memoryId: null },
        { key: 'cand-hhh888', alias: 'C2', wasAlready: false, memoryId: null },
      ],
      stage: 'rejected',
      memoryId: null,
      note: '',
      missing: [],
    },
    delta: { changes: 0, closed: 2, changedMemories: [], closedCandidates: [{ key: 'cand-ggg777', alias: 'C1', stage: 'rejected' }, { key: 'cand-hhh888', alias: 'C2', stage: 'rejected' }] },
  })
  const tools = toolsFor(store, state)
  const out = await tools.memory_close_candidate.execute(args)
  assert.deepEqual(out, { closed: 2, stage: 'rejected', missing: [] })
  assert.equal(store.candidates.get('cand-ggg777').stage, 'rejected')
  assert.equal(store.candidates.get('cand-hhh888').stage, 'rejected')
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key], undefined)
  assert.deepEqual(ledger.receipts[key].result, out)
  assert.equal(ledger.closed, 2)

  // 部分 target 在创建意图前已是目标 stage：只计本次新关闭数，重放不重复计
  const run2 = await newRun({ store: await newStore() })
  const s2 = run2.store
  await putCandidate(s2, 'cand-iii999', 'rejected')
  await putCandidate(s2, 'cand-jjj000', 'pending')
  const st = makeState(run2, { pending: [{ id: 'cand-iii999', alias: 'C1' }, { id: 'cand-jjj000', alias: 'C2' }] })
  const t2 = toolsFor(s2, st)
  const args2 = { ids: ['C1', 'C2'], action: 'rejected' }
  const out2 = await t2.memory_close_candidate.execute(args2)
  assert.deepEqual(out2, { closed: 1, stage: 'rejected', missing: [] }, 'C1 创建意图前已是 rejected，不计入本次新关闭')
  const l2 = s2.runs.get(run2.runId).ledger
  assert.equal(l2.closed, 1)
  assert.equal(l2.closedCandidates['cand-iii999'], undefined, 'wasAlready 目标不写 closedCandidates')
  assert.ok(l2.closedCandidates['cand-jjj000'])
  const out3 = await t2.memory_close_candidate.execute(args2)
  assert.deepEqual(out3, out2)
  assert.equal(s2.runs.get(run2.runId).ledger.closed, 1, '回执重放不得再计 closed')
})

/* ------------------------------------------------------------------ *
 * b_plan / feedback：可安全重放
 * ------------------------------------------------------------------ */
await test('b_plan: 替换后 commit 失败 → 核对清意图（可安全重放），重做只留一份名单、不双计', async () => {
  const run = await newRun({ role: 'idle' })
  const { store } = run
  const m = await store.createMemory({
    domain: 'project', domainKey: 'D:\\proj', content: 'B 计划候选记忆', summary: 'plan-mem',
    confidence: 0.6, validity: 'valid', needsReview: false,
    provenance: { sessionId: TARGET_SESSION, seqStart: 1, seqEnd: 2 }, sessionId: TARGET_SESSION,
  })
  const state = makeState(run, { sessionIds: [TARGET_SESSION], pending: [] })
  const tools = toolsFor(store, state)
  const args = { items: [{ memoryId: m.id, score: 0.9, reason: '会反复用' }] }
  const key = receiptKey('memory_b_plan', args)
  const fail = failFencedCall(store, (n) => n === 2)
  try {
    await assert.rejects(() => tools.memory_b_plan.execute(args), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      return true
    })
  } finally {
    fail.restore()
  }
  const persisted = store.runs.get(run.runId).ledger
  assert.ok(persisted.intents[key])
  assert.equal(persisted.intents[key].tool, 'memory_b_plan')
  assert.equal(persisted.intents[key].state, 'pending')
  assert.equal(persisted.receipts[key], undefined)
  // 原工具已经整份替换了 B 名单（同参幂等）
  assert.equal(store.bplans.get(TARGET_SESSION).items.length, 1)

  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2, sessionIds: [TARGET_SESSION] })
  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 1, 'b_plan 属可安全重放，核对清除意图而不补回执')
  assert.equal(rec.blocked, false)
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key], undefined)
  assert.equal(ledger.receipts[key], undefined, '可安全重放分类不写回执')
  assert.equal(ledger.changes, 0)
  assert.equal(ledger.closed, 0)

  // 模型重做：同参再执行，整份替换仍只有一份明细，并正常提交一次回执
  const tools2 = toolsFor(store, st2)
  const out = await tools2.memory_b_plan.execute(args)
  assert.equal(out.sessionId, TARGET_SESSION)
  assert.equal(out.count, 1)
  assert.deepEqual(out.skipped, [])
  ledger = store.runs.get(run.runId).ledger
  assert.equal(store.bplans.get(TARGET_SESSION).items.length, 1, 'B 名单不得出现重复明细')
  assert.equal(ledger.changes, 0)
  assert.equal(ledger.closed, 0)
  assert.deepEqual(ledger.receipts[key].result, out)
  assert.equal(ledger.intents[key], undefined)

  // 回执重放
  const again = await tools2.memory_b_plan.execute(args)
  assert.deepEqual(again, out)
  assert.equal(store.bplans.get(TARGET_SESSION).items.length, 1)
  assert.equal(Object.keys(store.runs.get(run.runId).ledger.receipts).length, 1)
})

await test('feedback: 写入后 commit 失败 → 核对清意图（可安全重放），重做同键 upsert 不重复、不双计', async () => {
  const run = await newRun({ role: 'idle' })
  const { store } = run
  const m = await store.createMemory({
    domain: 'project', domainKey: 'D:\\proj', content: '反馈目标记忆', summary: 'fb-mem',
    confidence: 0.6, validity: 'valid', needsReview: false,
    provenance: { sessionId: TARGET_SESSION, seqStart: 1, seqEnd: 2 }, sessionId: TARGET_SESSION,
  })
  await store.recordFeedbackEvent({ sessionId: TARGET_SESSION, memoryId: m.id, kind: 'exposed', source: 'program' })
  const state = makeState(run, { sessionIds: [TARGET_SESSION], pending: [] })
  const tools = toolsFor(store, state)
  const args = { memoryId: m.id, score: 0.7, note: '帮上了' }
  const key = receiptKey('memory_feedback', args)
  const fail = failFencedCall(store, (n) => n === 2)
  try {
    await assert.rejects(() => tools.memory_feedback.execute(args), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      return true
    })
  } finally {
    fail.restore()
  }
  const persisted = store.runs.get(run.runId).ledger
  assert.ok(persisted.intents[key])
  assert.equal(persisted.intents[key].tool, 'memory_feedback')
  assert.equal(persisted.intents[key].sessionId, TARGET_SESSION)
  assert.equal(persisted.intents[key].memoryId, m.id)
  assert.equal(persisted.receipts[key], undefined)
  assert.equal(persisted.changes, 0)

  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2, sessionIds: [TARGET_SESSION] })
  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 1)
  assert.equal(rec.blocked, false)
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key], undefined)
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(ledger.changes, 0)

  const countJudged = () => [...store.feedback.entries()].filter(([, row]) => row && row.kind === 'judged').length
  const beforeRetry = countJudged()
  assert.equal(beforeRetry, 1, '原工具已写入一条 judged 反馈')
  const tools2 = toolsFor(store, st2)
  const out = await tools2.memory_feedback.execute(args)
  assert.equal(out.recorded, true)
  assert.equal(out.memoryId, m.id)
  ledger = store.runs.get(run.runId).ledger
  assert.equal(countJudged(), 1, '同一 session×memory 只保留一行 judged 反馈，不重复明细')
  assert.equal(ledger.changes, 0)
  assert.equal(ledger.closed, 0)
  assert.deepEqual(ledger.receipts[key].result, out)
  assert.equal(ledger.intents[key], undefined)

  const again = await tools2.memory_feedback.execute(args)
  assert.deepEqual(again, out)
  assert.equal(countJudged(), 1)
  assert.equal(Object.keys(ledger.receipts).length, 1)
})

/* ------------------------------------------------------------------ *
 * 其他写工具遗留 intent → unknown，阻断且不自动重放/清除
 * ------------------------------------------------------------------ */
await test('其他写工具（forget/question/confirm/merge/split/dismiss）遗留 intent → unknown 阻断，不自动重放或清除', async () => {
  const run = await newRun()
  const { store } = run
  const m = await store.createMemory({
    domain: 'project', domainKey: 'D:\\proj', content: '保守 unknown 的目标记忆', summary: 'unknown-mem',
    confidence: 0.6, validity: 'valid', needsReview: false,
    provenance: { sessionId: TARGET_SESSION, seqStart: 1, seqEnd: 2 }, sessionId: TARGET_SESSION,
  })
  const state = makeState(run)
  const args = { memoryId: m.id }
  const key = receiptKey('memory_forget', args)
  await prepareIntent(store, state, {
    key,
    tool: 'memory_forget',
    args,
    at: Date.now(),
    anchors: { memoryId: m.id },
    delta: { changes: 1, closed: 0, changedMemories: [{ id: m.id }], closedCandidates: [] },
  })
  const tools = toolsFor(store, state)
  // 直接调用同键写工具：已有 unknown/无法证明的 intent → 拒绝重放，不能执行 original
  await assert.rejects(() => tools.memory_forget.execute(args), (err) => {
    assert.equal(err.code, 'INTENT_UNKNOWN')
    assert.match(String(err.message), /结果不确定/)
    assert.match(String(err.message), /不能重放/)
    return true
  })
  const cur = store.memories.get(m.id)
  assert.ok(cur && !cur.validity?.includes?.('invalid') && !cur.forgottenAt, '原工具不得被重放')
  assert.equal(state.blockedBy, 'needs-review')
  assert.equal(state.reviewRequired, true)
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key].state, 'unknown', 'unknown 意图必须保留并标记')
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(ledger.changes, 0)
  assert.equal(ledger.changedMemories[m.id], undefined)

  // 续跑核对：unknown 不清除、不提交
  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2 })
  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 0)
  assert.equal(rec.unknown.length, 1)
  assert.equal(rec.unknown[0].tool, 'memory_forget')
  assert.equal(rec.blocked, true)
  ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key].state, 'unknown')
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(ledger.changes, 0)
  // 第二次核对仍 unknown，不重复写
  const rec2 = await reconcileRunIntents(store, st2)
  assert.equal(rec2.unknown.length, 1)
  assert.equal(rec2.blocked, true)

  // report 不得成功收尾
  const tools2 = toolsFor(store, st2)
  await assert.rejects(() => tools2.memory_report.execute({ summary: '不应收尾' }), (err) => {
    assert.equal(err.code, 'INTENTS_UNRESOLVED')
    return true
  })
  assert.equal(st2.reported, false)
  assert.equal(store.runs.get(run.runId).ledger.phase, 'working')
})

/* ------------------------------------------------------------------ *
 * memory_update：真实写记忆工具纳入 WAL（intent → 版本/字段锚点核对 → 回执）
 * ------------------------------------------------------------------ */
await test('memory_update: prepare 持久化失败 → original 未执行、无 intent/回执、blocked，report 失败', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const args = { memoryId: m.id, content: '不应写入的新正文', summary: '不应写入的新摘要' }
  const fail = failFencedCall(store, (n) => n === 1)
  try {
    await assert.rejects(() => tools.memory_update.execute(args), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      assert.match(String(err.message), /写意图未能持久化/)
      return true
    })
  } finally {
    fail.restore()
  }
  assert.equal(fail.calls(), 1)
  assert.equal(state.ledgerBlocked, true)
  assert.equal(store.getMemory(m.id).content, '旧正文', 'intent 未持久化时绝不能执行 original')
  assert.equal(store.getMemory(m.id).summary, '旧摘要')
  assert.equal(store.getMemory(m.id).version, 1)
  const ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.deepEqual(ledger.receipts, {})
  assert.equal(ledger.changes, 0)
  assert.equal(ledger.phase, 'working')

  await assert.rejects(() => tools.memory_report.execute({ summary: '不应该成功' }), (err) => {
    assert.equal(err.code, 'LEDGER_NOT_PERSISTED')
    return true
  })
  assert.equal(state.reported, false)
  assert.equal(store.runs.get(run.runId).ledger.phase, 'working')
  assert.equal(store.runs.get(run.runId).ledger.report, null)

  await assert.rejects(() => tools.memory_update.execute({ memoryId: m.id, content: '阻断后不应写入' }), /台账不可写|停止继续写入/)
  assert.equal(store.getMemory(m.id).content, '旧正文')
})

await test('memory_update: original 成功但 commit 台账失败 → intent 留/无回执，续跑核对 applied 补一次，重放幂等', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const args = { memoryId: m.id, content: '新正文', summary: '新摘要', confidence: 0.9, salience: 0.8, salienceNote: '常驻' }
  const key = receiptKey('memory_update', args)
  const fail = failFencedCall(store, (n) => n === 2) // 1=prepareIntent, 2=commit
  try {
    await assert.rejects(() => tools.memory_update.execute(args), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      assert.match(String(err.message), /台账提交失败|回执\/计数未能持久化/)
      return true
    })
  } finally {
    fail.restore()
  }
  assert.equal(fail.calls(), 2)
  assert.equal(state.ledgerBlocked, true)
  assert.equal(state.salienceWrites, 1)

  const persisted = store.runs.get(run.runId).ledger
  const intent = persisted.intents[key]
  assert.ok(intent, '崩溃窗口里 memory_update 的 intent 必须留在持久台账')
  assert.equal(intent.tool, 'memory_update')
  assert.equal(intent.state, 'pending')
  assert.equal(intent.memoryId, m.id)
  assert.equal(intent.preVersion, 1)
  assert.deepEqual(intent.pre, { changes: 0, closed: 0 })
  assert.equal(intent.preFields.content, '旧正文')
  assert.equal(intent.preFields.summary, '旧摘要')
  assert.equal(intent.patch.content, '新正文')
  assert.equal(intent.patch.summary, '新摘要')
  assert.equal(intent.patch.confidence, 0.9)
  assert.equal(intent.patch.salience, 0.8)
  assert.equal(intent.patch.salienceNote, '常驻')
  assert.deepEqual(intent.delta, { changes: 1, closed: 0, changedMemories: [{ id: m.id }], closedCandidates: [] })
  assert.equal(persisted.receipts[key], undefined, '提交失败时不得写成功回执')
  assert.equal(persisted.changes, 0, 'bump 在 WAL 模式下不得提前写台账')
  assert.equal(persisted.closed, 0)
  const updated = store.getMemory(m.id)
  assert.equal(updated.content, '新正文')
  assert.equal(updated.summary, '新摘要')
  assert.equal(updated.confidence, 0.9)
  assert.equal(updated.salience, 0.8)
  assert.equal(updated.version, 2)

  // 崩溃后重启：新 attempt + 从持久台账重建 state
  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2 })
  assert.equal(hasUnresolvedIntents(st2), true)
  const summaryList = intentSummary(st2)
  assert.equal(summaryList.length, 1)
  assert.deepEqual(Object.keys(summaryList[0]).sort(), ['at', 'state', 'tool'])
  assert.equal(summaryList[0].tool, 'memory_update')

  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 1)
  assert.equal(rec.cleared, 0)
  assert.deepEqual(rec.unknown, [])
  assert.equal(rec.blocked, false)
  assert.equal(rec.remaining, 0)
  assert.equal(st2.recoverySummary, rec.summary)
  const after = store.runs.get(run.runId).ledger
  assert.deepEqual(after.receipts[key], { tool: 'memory_update', at: after.receipts[key].at, result: { id: m.id, status: 'updated' } })
  assert.equal(after.changes, 1)
  assert.equal(after.closed, 0)
  assert.equal(after.changedMemories[m.id].at, intent.at)
  assert.equal(after.intents[key], undefined)
  assert.equal(st2.changes, 1)
  assert.equal(hasUnresolvedIntents(st2), false)

  // 第二次核对：不重复补回执/计数
  const before = JSON.stringify(store.runs.get(run.runId).ledger)
  const rec2 = await reconcileRunIntents(store, st2)
  assert.deepEqual({ applied: rec2.applied, cleared: rec2.cleared, unknown: rec2.unknown, blocked: rec2.blocked }, { applied: 0, cleared: 0, unknown: [], blocked: false })
  assert.equal(JSON.stringify(store.runs.get(run.runId).ledger), before)

  // 同参再次调用：目标值已满足，fresh 评估为 unchanged；不靠参数指纹假装 updated，
  // 这样模型先改回 0.5、再改回 0.7 仍能生效。
  const verAfter = store.getMemory(m.id).version
  const updAfter = store.getMemory(m.id).updatedAt
  const tools2 = toolsFor(store, st2)
  const replay = await tools2.memory_update.execute(args)
  assert.deepEqual(replay, { id: m.id, status: 'unchanged' })
  assert.equal(store.getMemory(m.id).version, verAfter, '同参重调不得再次写记忆')
  assert.equal(store.getMemory(m.id).updatedAt, updAfter)
  assert.equal(store.runs.get(run.runId).ledger.changes, 1)
  assert.equal(Object.keys(store.runs.get(run.runId).ledger.receipts).length, 1)
  assert.deepEqual(store.runs.get(run.runId).ledger.intents, {})

  // 关键回归：同参数上一次成功不能把“把值改回去”也当成重放跳过。
  const interim = await tools2.memory_update.execute({ ...args, salience: 0.4, salienceNote: '临时降低' })
  assert.deepEqual(interim, { id: m.id, status: 'updated' })
  assert.equal(store.getMemory(m.id).salience, 0.4)
  const restored = await tools2.memory_update.execute(args)
  assert.deepEqual(restored, { id: m.id, status: 'updated' })
  assert.equal(store.getMemory(m.id).salience, 0.8)
})

await test('memory_update: original 抛错但写入已生效 → 核对 applied 补回执计数并返回 updated，不重放', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const args = { memoryId: m.id, content: '异常后已生效' }
  const key = receiptKey('memory_update', args)
  const realApply = store.applyMemoryPatch.bind(store)
  let calls = 0
  store.applyMemoryPatch = async (...a) => {
    const r = await realApply(...a)
    calls += 1
    if (calls === 1) {
      const err = new Error('simulated post-write crash')
      err.code = 'E_AFTER_WRITE'
      throw err
    }
    return r
  }
  let out
  try {
    out = await tools.memory_update.execute(args)
  } finally {
    delete store.applyMemoryPatch
  }
  assert.deepEqual(out, { id: m.id, status: 'updated' })
  assert.equal(calls, 1, 'original 抛错后不得被重放')
  const cur = store.getMemory(m.id)
  assert.equal(cur.version, 2)
  assert.equal(cur.content, '异常后已生效')
  const ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.receipts[key], { tool: 'memory_update', at: ledger.receipts[key].at, result: { id: m.id, status: 'updated' } })
  assert.equal(ledger.changes, 1)
  assert.deepEqual(ledger.intents, {})
  assert.equal(state.changes, 1)
  assert.equal(state.blockedBy, undefined)
  assert.equal(state.reviewRequired, undefined)
})

await test('memory_update: original 抛错且未生效 → not-applied 清意图、原样抛错、不写回执；重试成功一次', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const args = { memoryId: m.id, content: '重试后才写入' }
  const key = receiptKey('memory_update', args)
  const realApply = store.applyMemoryPatch.bind(store)
  store.applyMemoryPatch = async () => {
    const err = new Error('simulated pre-write failure')
    err.code = 'E_BEFORE_WRITE'
    throw err
  }
  try {
    await assert.rejects(() => tools.memory_update.execute(args), (err) => {
      assert.equal(err.code, 'E_BEFORE_WRITE')
      assert.match(String(err.message), /simulated pre-write failure/)
      return true
    })
  } finally {
    delete store.applyMemoryPatch
  }
  const cur = store.getMemory(m.id)
  assert.equal(cur.version, 1)
  assert.equal(cur.content, '旧正文')
  let ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {}, 'not-applied 必须清除意图')
  assert.deepEqual(ledger.receipts, {})
  assert.equal(ledger.changes, 0)
  assert.equal(ledger.changedMemories[m.id], undefined)
  assert.equal(state.changes, 0)
  assert.equal(state.ledgerBlocked, undefined)
  assert.equal(state.blockedBy, undefined)
  assert.ok(realApply)

  // 再次调用真正执行一次
  const out = await tools.memory_update.execute(args)
  assert.deepEqual(out, { id: m.id, status: 'updated' })
  const cur2 = store.getMemory(m.id)
  assert.equal(cur2.version, 2)
  assert.equal(cur2.content, '重试后才写入')
  ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.receipts[key].result, { id: m.id, status: 'updated' })
  assert.equal(ledger.changes, 1)
  assert.deepEqual(ledger.intents, {})
})

await test('memory_update: 崩溃窗口内别人又写了（版本推进多次）→ unknown 保留意图并阻断，不重放不自动清除', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const args = { memoryId: m.id, content: '意图正文' }
  const key = receiptKey('memory_update', args)
  const fail = failFencedCall(store, (n) => n === 2)
  try {
    await assert.rejects(() => tools.memory_update.execute(args), (err) => {
      assert.equal(err.code, 'SIMULATED_CRASH')
      return true
    })
  } finally {
    fail.restore()
  }
  assert.equal(store.getMemory(m.id).version, 2)
  // 另一个写者随后改了别的字段：版本 2 -> 3，intent 的 patch.content 仍与当前一致
  await store.applyMemoryPatch(m.id, { summary: '别人又改了摘要' }, { expectVersion: 2, by: 'other' })
  assert.equal(store.getMemory(m.id).version, 3)

  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2 })
  const rec = await reconcileRunIntents(store, st2)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 0)
  assert.equal(rec.unknown.length, 1)
  assert.equal(rec.unknown[0].key, key)
  assert.equal(rec.unknown[0].tool, 'memory_update')
  assert.equal(rec.unknown[0].state, 'unknown')
  assert.equal(rec.blocked, true)
  assert.equal(rec.remaining, 1)
  assert.equal(st2.blockedBy, 'needs-review')
  assert.equal(st2.reviewRequired, true)
  const ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key].state, 'unknown')
  assert.match(String(ledger.intents[key].unknownEvidence || ''), /多次写入/)
  assert.equal(ledger.receipts[key], undefined, 'unknown 不得写回执')
  assert.equal(ledger.changes, 0, 'unknown 不得计改动')
  assert.equal(ledger.changedMemories[m.id], undefined)

  // 重启后同参调用：拒绝重放，不改记忆/不回执
  const tools2 = toolsFor(store, st2)
  await assert.rejects(() => tools2.memory_update.execute(args), (err) => {
    assert.equal(err.code, 'INTENT_UNKNOWN')
    assert.match(String(err.message), /结果不确定/)
    assert.match(String(err.message), /不能重放/)
    return true
  })
  assert.equal(store.getMemory(m.id).version, 3)
  assert.equal(store.getMemory(m.id).content, '意图正文')
  // 另一个参数（不同键）的写工具同样被 needs-review 阻断
  await assert.rejects(() => tools2.memory_update.execute({ memoryId: m.id, content: '不应写入' }), (err) => {
    assert.equal(err.code, 'INTENT_UNKNOWN')
    return true
  })
  assert.equal(store.getMemory(m.id).content, '意图正文')
  const ledger2 = store.runs.get(run.runId).ledger
  assert.equal(ledger2.intents[key].state, 'unknown')
  assert.equal(ledger2.receipts[key], undefined)
  assert.equal(ledger2.changes, 0)
  // 再次核对仍 unknown，不重复写
  const rec2 = await reconcileRunIntents(store, st2)
  assert.equal(rec2.unknown.length, 1)
  assert.equal(rec2.blocked, true)
  assert.equal(rec2.applied, 0)
})

await test('memory_update: 冲突（版本不匹配）返回 conflicted 不写回执不计数；下次调用重新读取后成功一次', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const args = { memoryId: m.id, content: '我的更新' }
  const key = receiptKey('memory_update', args)
  const realApply = store.applyMemoryPatch.bind(store)
  let first = true
  store.applyMemoryPatch = async (id, patch, opts) => {
    if (first) {
      first = false
      // 在 original 读到版本 1 之后、applyMemoryPatch 写之前插队一个别的写者
      await realApply(id, { summary: '别人先写' }, { expectVersion: 1, by: 'other' })
    }
    return realApply(id, patch, opts)
  }
  let out
  try {
    out = await tools.memory_update.execute(args)
  } finally {
    delete store.applyMemoryPatch
  }
  assert.deepEqual(out, { id: m.id, status: 'conflicted' })
  let cur = store.getMemory(m.id)
  assert.equal(cur.questioned, true)
  assert.equal(cur.content, '旧正文', '版本冲突时不得覆盖')
  assert.equal(cur.summary, '别人先写')
  assert.equal(cur.version, 3)
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.receipts[key], undefined, 'conflicted 不写成功回执')
  assert.equal(ledger.changes, 0)
  assert.equal(state.changes, 0)
  assert.deepEqual(ledger.intents, {})

  // 下一次调用按最新版本重新读取，正常成功一次
  const out2 = await tools.memory_update.execute(args)
  assert.deepEqual(out2, { id: m.id, status: 'updated' })
  cur = store.getMemory(m.id)
  assert.equal(cur.content, '我的更新')
  assert.equal(cur.version, 4)
  ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.receipts[key].result, { id: m.id, status: 'updated' })
  assert.equal(ledger.changes, 1)
  assert.deepEqual(ledger.intents, {})
  assert.equal(state.changes, 1)
})

await test('memory_update 核对器三值分类：版本未推进 not-applied、缺失/字段不符/多次写入 unknown', async () => {
  const run = await newRun()
  const { store } = run
  const state = makeState(run)
  const m1 = await newMemory(store, { content: '旧一', summary: '摘一' })
  const delta = { changes: 1, closed: 0, changedMemories: [{ id: m1.id }], closedCandidates: [] }
  const make = async (key, anchors) => {
    await prepareIntent(store, state, { key, tool: 'memory_update', args: { memoryId: m1.id }, anchors, delta })
    return store.runs.get(run.runId).ledger.intents[key]
  }

  // 1) 版本未推进 → not-applied
  let intent = await make('mu-stale', { memoryId: m1.id, preVersion: 1, preFields: { content: '旧一' }, patch: { content: '新一' } })
  let rec = await reconcileIntent(store, state, 'mu-stale', intent)
  assert.equal(rec.outcome, 'not-applied')

  // 2) 版本推进一次但字段不符（同版本别人改了同一字段）→ unknown
  await store.applyMemoryPatch(m1.id, { content: '别人改的' }, { expectVersion: 1, by: 'other' })
  intent = store.runs.get(run.runId).ledger.intents['mu-stale']
  rec = await reconcileIntent(store, state, 'mu-stale', intent)
  assert.equal(rec.outcome, 'unknown')
  assert.match(String(rec.evidence), /不一致/)

  // 3) 缺 preVersion 锚点 → unknown
  intent = await make('mu-noanchor', { memoryId: m1.id, patch: { content: '新一' } })
  rec = await reconcileIntent(store, state, 'mu-noanchor', intent)
  assert.equal(rec.outcome, 'unknown')
  assert.match(String(rec.evidence), /preVersion/)

  // 4) 记忆不存在 → unknown（无法确定是否生效后又被移除）
  intent = await make('mu-missing', { memoryId: 'mem-nope-000000', preVersion: 1, patch: { content: '新一' } })
  rec = await reconcileIntent(store, state, 'mu-missing', intent)
  assert.equal(rec.outcome, 'unknown')
  assert.match(String(rec.evidence), /不存在/)

  // 5) 多次写入但字段与预期一致 → unknown
  const m2 = await newMemory(store, { content: '旧二', summary: '摘二' })
  await prepareIntent(store, state, {
    key: 'mu-multi',
    tool: 'memory_update',
    args: { memoryId: m2.id },
    anchors: { memoryId: m2.id, preVersion: 1, preFields: { content: '旧二' }, patch: { content: '新二' } },
    delta: { changes: 1, closed: 0, changedMemories: [{ id: m2.id }], closedCandidates: [] },
  })
  await store.applyMemoryPatch(m2.id, { content: '新二' }, { expectVersion: 1, by: 'other' })
  await store.applyMemoryPatch(m2.id, { summary: '又改了' }, { expectVersion: 2, by: 'other' })
  intent = store.runs.get(run.runId).ledger.intents['mu-multi']
  rec = await reconcileIntent(store, state, 'mu-multi', intent)
  assert.equal(rec.outcome, 'unknown')
  assert.match(String(rec.evidence), /多次写入/)

  // 6) noop / 空 patch 锚点 → not-applied
  intent = await make('mu-noop', { memoryId: m1.id, preVersion: 2, patch: {}, noop: true })
  rec = await reconcileIntent(store, state, 'mu-noop', intent)
  assert.equal(rec.outcome, 'not-applied')
})

await test('memory_update: unchanged 无回执不计数；owner 保护/salience 上限/非法 recall 保持原错误且不留 intent', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const owner = await newMemory(store, { origin: 'owner', content: 'owner 人工原文', summary: 'owner 摘要' })
  const state = makeState(run)
  const tools = toolsFor(store, state)

  // unchanged：无任何字段变化 → 不写回执/不计数/不留意图
  const out = await tools.memory_update.execute({ memoryId: m.id, content: '旧正文' })
  assert.deepEqual(out, { id: m.id, status: 'unchanged' })
  assert.equal(store.getMemory(m.id).version, 1)
  let ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.deepEqual(ledger.receipts, {})
  assert.equal(ledger.changes, 0)
  assert.equal(state.changes, 0)

  // owner 保护：原错误原样抛出，不写回执不计数不留 intent
  await assert.rejects(() => tools.memory_update.execute({ memoryId: owner.id, content: 'agent 想改人工原文' }), (err) => {
    assert.match(String(err.message), /owner manual memory/)
    assert.match(String(err.message), /read-only for agents/)
    return true
  })
  assert.equal(store.getMemory(owner.id).content, 'owner 人工原文')
  assert.equal(store.getMemory(owner.id).version, 1)
  ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.deepEqual(ledger.receipts, {})
  assert.equal(ledger.changes, 0)
  assert.equal(state.blockedBy, undefined)

  // salience 上限：执行前抛原错误，不落 intent
  const capped = toolsFor(store, state, { s2SalienceMaxWritesPerRun: 0 })
  await assert.rejects(() => capped.memory_update.execute({ memoryId: m.id, salience: 0.9 }), /salience\/recall writes exhausted for this run \(cap 0\)/)
  ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.deepEqual(ledger.receipts, {})
  assert.equal(ledger.changes, 0)
  assert.equal(store.getMemory(m.id).version, 1)

  // 非法 recall：执行前抛原错误，不落 intent
  await assert.rejects(() => tools.memory_update.execute({ memoryId: m.id, recall: 'bogus' }), /recall must be one of active\|passive\|unlisted/)
  ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.equal(ledger.changes, 0)
  assert.equal(store.getMemory(m.id).version, 1)
})

await test('memory_update: 重启残留 pending intent 时同参调用先核对 applied 补回执并返回，不二次写记忆', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const state = makeState(run)
  const args = { memoryId: m.id, content: '只写一次' }
  const key = receiptKey('memory_update', args)
  const fail = failFencedCall(store, (n) => n === 2)
  try {
    await assert.rejects(() => toolsFor(store, state).memory_update.execute(args))
  } finally {
    fail.restore()
  }
  assert.ok(store.runs.get(run.runId).ledger.intents[key])
  const attempt2 = await bumpLease(store, run.runId)
  const st2 = stateFromRun(run, { attempt: attempt2 })
  // 不先跑 reconcileRunIntents：直接以新 attempt 用同参调用
  const out = await toolsFor(store, st2).memory_update.execute(args)
  assert.deepEqual(out, { id: m.id, status: 'updated' })
  assert.equal(store.getMemory(m.id).version, 2, '不得因重放再次推进版本')
  const ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.receipts[key].result, { id: m.id, status: 'updated' })
  assert.equal(ledger.changes, 1)
  assert.deepEqual(ledger.intents, {})
  assert.equal(st2.blockedBy, undefined)
})

await test('memory_update: 旧 attempt 拒绝（STALE_ATTEMPT）不改记忆无 intent；旧无 attempt 路径走非 fenced 且回执幂等', async () => {
  // 1) 旧 attempt：fenced 写拒绝
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const stale = makeState(run, { attempt: 99 })
  await assert.rejects(() => toolsFor(store, stale).memory_update.execute({ memoryId: m.id, content: 'stale 不应写入' }), (err) => {
    assert.equal(err.code, 'STALE_ATTEMPT')
    return true
  })
  assert.equal(stale.ledgerBlocked, true)
  assert.equal(store.getMemory(m.id).content, '旧正文')
  assert.equal(store.getMemory(m.id).version, 1)
  assert.deepEqual(store.runs.get(run.runId).ledger.intents, {})
  assert.deepEqual(store.runs.get(run.runId).ledger.receipts, {})
  assert.equal(store.runs.get(run.runId).ledger.changes, 0)

  // 2) 旧无 attempt 路径：不触发 fenced API，同参重调按当前值重新评估
  const run2 = await newRun()
  const store2 = run2.store
  const m2 = await newMemory(store2)
  const legacyState = makeState(run2, { attempt: 0 })
  store2.updateRunLedgerForAttempt = async () => { throw new Error('fenced API must not be used in legacy mode') }
  const legacyTools = toolsFor(store2, legacyState)
  const args = { memoryId: m2.id, content: 'legacy 新正文' }
  const out = await legacyTools.memory_update.execute(args)
  assert.deepEqual(out, { id: m2.id, status: 'updated' })
  assert.equal(store2.getMemory(m2.id).version, 2)
  assert.equal(store2.getMemory(m2.id).content, 'legacy 新正文')
  let ledger = store2.runs.get(run2.runId).ledger
  const key = receiptKey('memory_update', args)
  assert.deepEqual(ledger.receipts[key].result, { id: m2.id, status: 'updated' })
  assert.equal(ledger.changes, 1)
  assert.deepEqual(ledger.intents, {})

  const replay = await legacyTools.memory_update.execute(args)
  assert.deepEqual(replay, { id: m2.id, status: 'unchanged' })
  assert.equal(store2.getMemory(m2.id).version, 2, '同参重调不得再次推进版本')
  ledger = store2.runs.get(run2.runId).ledger
  assert.equal(ledger.changes, 1)
  assert.equal(Object.keys(ledger.receipts).length, 1)
  assert.deepEqual(ledger.intents, {})
})

/* ------------------------------------------------------------------ *
 * 旧无 attempt 路径：非严格 updateRunLedger，回执/报告仍兼容
 * ------------------------------------------------------------------ */
await test('旧无 attempt 路径：使用 updateRunLedger（不触发 fenced API），回执幂等、report 正常', async () => {
  const run = await newRun()
  const { store } = run
  const state = makeState(run, { attempt: 0 })
  assert.equal(state.attempt, 0)
  // 旧模式不应调用 fenced API
  store.updateRunLedgerForAttempt = async () => { throw new Error('fenced API must not be used in legacy mode') }

  const tools = toolsFor(store, state)
  const args = saveArgs('legacy save')
  const out = await tools.memory_save.execute(args)
  assert.equal(out.status, 'created')
  assert.equal(store.memories.size, 1)
  let ledger = store.runs.get(run.runId).ledger
  const key = receiptKey('memory_save', args)
  assert.deepEqual(ledger.receipts[key].result, out)
  assert.equal(ledger.changes, 1)
  assert.equal(ledger.intents[key], undefined)

  const replay = await tools.memory_save.execute(args)
  assert.deepEqual(replay, out)
  assert.equal(store.memories.size, 1)
  assert.equal(store.runs.get(run.runId).ledger.changes, 1)

  const rep = await tools.memory_report.execute({ summary: '旧模式收尾', skipped: '' })
  assert.equal(rep.recorded, true)
  assert.equal(rep.changes, 1)
  assert.equal(state.reported, true)
  ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.phase, 'reported')
  assert.equal(ledger.report.summary, '旧模式收尾')
  await assert.rejects(() => tools.memory_save.execute(saveArgs('报告后不应创建')), /已成功记录/)
  assert.equal(store.memories.size, 1)
})

/* ------------------------------------------------------------------ */
console.log('')
const failed = results.filter((r) => !r.ok)
console.log(`audit-b4-wal: ${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  for (const f of failed) console.log('  FAILED: ' + f.name)
  process.exitCode = 1
}
