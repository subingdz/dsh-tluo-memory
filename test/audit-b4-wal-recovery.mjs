/**
 * B4 写工具 WAL：已实现工具的三值对账回归（node test/audit-b4-wal-recovery.mjs）。
 *
 * 针对 memory_merge / memory_split / memory_question / memory_forget / memory_confirm /
 * memory_dismiss 以及它们的 owner 申请路径：崩溃落在“业务已写、回执未写”时补齐一次，
 * 明确未写时清意图，部分写入/无法归因时保留 intent 并停 needs-review，绝不自动重放。
 */
import assert from 'node:assert/strict'
import { Store } from '../src/store.js'
import { buildS2ToolSpecs } from '../src/s2/tools.js'
import { createState, resetState } from '../src/s2/task.js'
import { emptyLedger, receiptKey } from '../src/s2/ledger.js'
import { prepareIntent, reconcileRunIntents } from '../src/s2/intents.js'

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
    memories: new FakeTable(), candidates: new FakeTable(), progress: new FakeTable(), findings: new FakeTable(),
    runs: new FakeTable(), s2state: new FakeTable(), bplans: new FakeTable(), pins: new FakeTable(),
    feedback: new FakeTable(), feedbackstats: new FakeTable(), reinforce: new FakeTable(), forgetlog: new FakeTable(),
    mergeproposals: new FakeTable(), splitproposals: new FakeTable(),
  })
}

let seq = 0
const SESSION = 'sess-recovery'
const DOMAIN = 'project'
const KEY = 'D:\\proj'

async function newRun() {
  const store = await newStore()
  const runId = 'run-recovery-' + (++seq)
  await store.startRun({
    id: runId, role: 'backlog', status: 'running',
    ledger: emptyLedger({ runId, taskSessionId: SESSION, role: 'backlog' }),
    resume: { attempts: 1, lease: { attempt: 1, owner: runId } },
  })
  return { store, runId }
}

function makeState(run, attempt = 1) {
  const row = run.store.runs.get(run.runId)
  const state = createState()
  resetState(state, {
    role: 'backlog', taskSessionId: SESSION, runId: run.runId, attempt,
    cwd: KEY, sessionIds: [SESSION], ledger: row.ledger,
  })
  return state
}

function toolsFor(store, state) {
  const out = {}
  for (const spec of buildS2ToolSpecs({ store, state, ctx: null, config: {} })) out[spec.name] = spec
  return out
}

async function newMemory(store, extra = {}) {
  return store.createMemory({
    domain: DOMAIN, domainKey: KEY, content: '正文', summary: '摘要', confidence: 0.5,
    validity: 'valid', needsReview: false, provenance: { sessionId: SESSION, seqStart: 1, seqEnd: 2 },
    sessionId: SESSION, ...extra,
  })
}

async function bumpLease(store, runId) {
  const cur = store.runs.get(runId)
  const nextAttempt = (Number(cur.resume.lease.attempt) || 1) + 1
  await store.runs.put(runId, {
    ...cur,
    resume: { ...cur.resume, attempts: nextAttempt, lease: { attempt: nextAttempt, owner: runId } },
  })
  return nextAttempt
}

/** 让第 on 次 fenced 台账写失败；用于模拟“写入已发生，回执未落盘”。 */
function failFencedCall(store, on) {
  const original = store.updateRunLedgerForAttempt.bind(store)
  let calls = 0
  store.updateRunLedgerForAttempt = async (...args) => {
    calls++
    if (calls === on) {
      const err = new Error('simulated receipt write failure')
      err.code = 'SIMULATED_RECEIPT_CRASH'
      throw err
    }
    return original(...args)
  }
  return { restore() { delete store.updateRunLedgerForAttempt } }
}

async function resumeApplied(run) {
  const attempt = await bumpLease(run.store, run.runId)
  const state = makeState(run, attempt)
  const rec = await reconcileRunIntents(run.store, state)
  return { state, rec, ledger: run.store.runs.get(run.runId).ledger }
}

const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('ok   ' + name) }
  catch (err) { results.push({ name, ok: false }); console.log('FAIL ' + name + '\n     ' + String(err?.stack || err).split('\n').join('\n     ')) }
}

const mergeArgs = () => ({ keep: 'PLACEHOLDER', merge: [], content: '合并后的正文', summary: '合并后的摘要' })

await test('direct merge: receipt 未落盘 → 下次续跑补齐 applied，计数与回执各只一次，重放不再写', async () => {
  const run = await newRun()
  const { store } = run
  const keep = await newMemory(store, { content: '保留', summary: '保留摘要' })
  const victim = await newMemory(store, { content: '并入', summary: '并入摘要' })
  const args = { ...mergeArgs(), keep: keep.id, merge: [victim.id] }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const key = receiptKey('memory_merge', args)
  const fail = failFencedCall(store, 2)
  try {
    await assert.rejects(() => tools.memory_merge.execute(args), (err) => err.code === 'SIMULATED_RECEIPT_CRASH')
  } finally { fail.restore() }
  assert.equal(store.getMemory(keep.id).version, 2)
  assert.equal(store.getMemory(victim.id).mergedInto, keep.id)
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(ledger.intents[key].tool, 'memory_merge')

  const { state: st2, rec, ledger: ledger2 } = await resumeApplied(run)
  assert.equal(rec.applied, 1)
  assert.equal(rec.unknown.length, 0)
  assert.equal(rec.cleared, 0)
  assert.equal(ledger2.changes, 1)
  assert.deepEqual(ledger2.receipts[key].result, { keepId: keep.id, merged: [victim.id], status: 'merged' })
  assert.deepEqual(ledger2.intents, {})
  assert.equal(st2.changes, 1)
  assert.ok(ledger2.changedMemories[keep.id] && ledger2.changedMemories[victim.id])

  const tools2 = toolsFor(store, st2)
  const replay = await tools2.memory_merge.execute(args)
  assert.deepEqual(replay, { keepId: keep.id, merged: [victim.id], status: 'merged' })
  assert.equal(store.getMemory(keep.id).version, 2)
  assert.equal(store.getMemory(victim.id).version, 2)
  assert.equal(store.runs.get(run.runId).ledger.changes, 1)
})

await test('direct merge: 写前失败 → not-applied 清意图且原样抛错，重试成功只合并一次', async () => {
  const run = await newRun()
  const { store } = run
  const keep = await newMemory(store, { content: '保留', summary: '保留摘要' })
  const victim = await newMemory(store, { content: '并入', summary: '并入摘要' })
  const args = { ...mergeArgs(), keep: keep.id, merge: [victim.id] }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const key = receiptKey('memory_merge', args)
  const real = store.mergeMemories.bind(store)
  store.mergeMemories = async () => {
    const err = new Error('simulated merge pre-write failure')
    err.code = 'SIMULATED_MERGE_BEFORE_WRITE'
    throw err
  }
  try {
    await assert.rejects(() => tools.memory_merge.execute(args), (err) => err.code === 'SIMULATED_MERGE_BEFORE_WRITE')
  } finally { store.mergeMemories = real }
  let ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(store.getMemory(keep.id).version, 1)
  assert.equal(store.getMemory(victim.id).mergedInto, null)

  const out = await tools.memory_merge.execute(args)
  assert.equal(out.status, 'merged')
  assert.equal(store.getMemory(keep.id).version, 2)
  assert.equal(store.getMemory(victim.id).mergedInto, keep.id)
  ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.changes, 1)
  assert.equal(ledger.intents[key], undefined)
})

await test('direct merge: 原调用已经完整写入后抛错 → 只读核对 applied 并补回执，不重复执行', async () => {
  const run = await newRun()
  const { store } = run
  const keep = await newMemory(store, { content: '保留', summary: '保留摘要' })
  const victim = await newMemory(store, { content: '并入', summary: '并入摘要' })
  const args = { ...mergeArgs(), keep: keep.id, merge: [victim.id] }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const real = store.mergeMemories.bind(store)
  let calls = 0
  store.mergeMemories = async (a) => { calls++; await real(a); throw new Error('simulated post-write throw') }
  try {
    const out = await tools.memory_merge.execute(args)
    assert.equal(out.status, 'merged')
  } finally { store.mergeMemories = real }
  assert.equal(calls, 1)
  assert.equal(store.getMemory(keep.id).version, 2)
  assert.equal(store.getMemory(victim.id).version, 2)
  const ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.changes, 1)
  assert.equal(ledger.receipts[receiptKey('memory_merge', args)].result.status, 'merged')
  assert.deepEqual(ledger.intents, {})
  assert.equal(state.blockedBy, undefined)
})

await test('direct split: receipt 未落盘 → 续跑补齐 applied（固定 partIds），再次调用不重复建条', async () => {
  const run = await newRun()
  const { store } = run
  const src = await newMemory(store, { content: '一整段', summary: '整段' })
  const args = {
    memoryId: src.id,
    parts: [
      { content: '第一件事', summary: '一', domain: DOMAIN, domainKey: KEY },
      { content: '第二件事', summary: '', domain: DOMAIN, domainKey: KEY },
    ],
  }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const key = receiptKey('memory_split', args)
  const fail = failFencedCall(store, 2)
  try {
    await assert.rejects(() => tools.memory_split.execute(args), (err) => err.code === 'SIMULATED_RECEIPT_CRASH')
  } finally { fail.restore() }
  let ledger = store.runs.get(run.runId).ledger
  const planned = ledger.intents[key].partIds
  assert.equal(planned.length, 2)
  assert.equal(planned.includes(undefined), false)

  const { state: st2, rec, ledger: ledger2 } = await resumeApplied(run)
  assert.equal(rec.applied, 1)
  assert.equal(rec.unknown.length, 0)
  assert.equal(ledger2.changes, 1)
  assert.deepEqual(ledger2.receipts[key].result, { sourceId: src.id, created: planned, status: 'split' })
  assert.deepEqual(ledger2.intents, {})
  assert.equal(store.getMemory(src.id).mergedInto, planned[0])
  assert.equal(store.getMemory(src.id).version, 2)
  assert.equal(store.getMemory(planned[0]).version, 1)
  assert.equal(store.getMemory(planned[1]).summary, '第二件事')

  const tools2 = toolsFor(store, st2)
  const replay = await tools2.memory_split.execute(args)
  assert.equal(replay.status, 'split')
  assert.equal(replay.created.length, 2)
  assert.equal(store.memories.size, 3)
  assert.equal(store.getMemory(src.id).version, 2)
})

await test('direct split: 原调用只建了部分拆出条后抛错 → unknown 保留意图并停 needs-review', async () => {
  const run = await newRun()
  const { store } = run
  const src = await newMemory(store, { content: '一整段', summary: '整段' })
  const args = {
    memoryId: src.id,
    parts: [
      { content: '第一件事', summary: '一', domain: DOMAIN, domainKey: KEY },
      { content: '第二件事', summary: '二', domain: DOMAIN, domainKey: KEY },
    ],
  }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const key = receiptKey('memory_split', args)
  const real = store.splitMemory.bind(store)
  store.splitMemory = async (a) => {
    const intent = store.runs.get(run.runId).ledger.intents[key]
    await store.createMemory({
      id: intent.partIds[0], domain: DOMAIN, domainKey: KEY, content: args.parts[0].content,
      summary: args.parts[0].summary, confidence: 0.5, validity: 'valid', needsReview: false,
      provenance: src.provenance, sessionId: SESSION, origin: 'derived',
    })
    throw new Error('simulated hard crash after first part')
  }
  try {
    await assert.rejects(() => tools.memory_split.execute(args), (err) => err.code === 'UNKNOWN_OUTCOME' || /部分|无法确认/.test(String(err.message)))
  } finally { store.splitMemory = real }
  const ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key].state, 'unknown')
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(ledger.changes, 0)
  assert.equal(state.blockedBy, 'needs-review')
  assert.equal(store.getMemory(src.id).mergedInto, null)

  // 重启后再次核对仍是 unknown，不清理、不重放
  const { rec, ledger: after } = await resumeApplied(run)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 0)
  assert.equal(rec.unknown.length, 1)
  assert.equal(after.intents[key].state, 'unknown')
  assert.equal(store.memories.size, 2)
})

await test('owner merge/split：只写 pending 申请、不动记忆；续跑核对为 applied，delta 为 0', async () => {
  for (const kind of ['merge', 'split']) {
    const run = await newRun()
    const { store } = run
    const owner = await newMemory(store, { content: '人工原文', summary: '人工摘要', origin: 'owner' })
    const other = kind === 'merge' ? await newMemory(store, { content: '另一条', summary: '另一条' }) : null
    const args = kind === 'merge'
      ? { keep: owner.id, merge: [other.id], content: '人工合并草稿', summary: '草稿', reason: '合并理由' }
      : { memoryId: owner.id, parts: [
          { content: '人工一', summary: '一', domain: DOMAIN, domainKey: KEY },
          { content: '人工二', summary: '二', domain: DOMAIN, domainKey: KEY },
        ], reason: '拆分理由' }
    const state = makeState(run)
    const tools = toolsFor(store, state)
    const tool = kind === 'merge' ? 'memory_merge' : 'memory_split'
    const key = receiptKey(tool, args)
    const fail = failFencedCall(store, 2)
    try {
      await assert.rejects(() => tools[tool].execute(args), (err) => err.code === 'SIMULATED_RECEIPT_CRASH')
    } finally { fail.restore() }
    assert.equal(store.getMemory(owner.id).version, 1)
    assert.equal(store.getMemory(owner.id).content, '人工原文')
    if (other) assert.equal(store.getMemory(other.id).version, 1)
    let ledger = store.runs.get(run.runId).ledger
    const pid = ledger.intents[key].proposalId
    assert.ok(pid)
    assert.equal(ledger.changes, 0)

    const { rec, ledger: ledger2 } = await resumeApplied(run)
    assert.equal(rec.applied, 1)
    assert.equal(rec.unknown.length, 0)
    assert.equal(ledger2.changes, 0)
    assert.equal(ledger2.receipts[key].result.status, 'owner-approval-required')
    assert.equal(ledger2.receipts[key].result.proposalId, pid)
    assert.deepEqual(ledger2.intents, {})
    assert.equal(ledger2.changedMemories[owner.id], undefined)
    if (kind === 'merge') assert.ok(store.mergeproposals.get(pid))
    else assert.ok(store.splitproposals.get(pid))
  }
})

await test('question/forget/confirm：业务写入成功但回执未落盘 → 续跑按生命周期锚点补 applied', async () => {
  for (const kind of ['question', 'forget', 'confirm']) {
    const run = await newRun()
    const { store } = run
    const m = await newMemory(store, kind === 'confirm' ? { confidence: 0.4 } : {})
    if (kind !== 'question') {
      await store.questionMemory(m.id, { by: 'verify', note: '旧疑问' })
    }
    if (kind === 'confirm') await store.markForReview(m.id, { by: 'verify' })
    const baseVersion = store.getMemory(m.id).version
    const args = kind === 'question' ? { memoryId: m.id, note: '新疑问' }
      : kind === 'forget' ? { memoryId: m.id }
        : { memoryId: m.id, confidence: 0.9 }
    const state = makeState(run)
    const tools = toolsFor(store, state)
    const tool = 'memory_' + kind
    const key = receiptKey(tool, args)
    const fail = failFencedCall(store, 2)
    try {
      await assert.rejects(() => tools[tool].execute(args), (err) => err.code === 'SIMULATED_RECEIPT_CRASH')
    } finally { fail.restore() }
    assert.equal(store.getMemory(m.id).version, baseVersion + 1)

    const { rec, ledger } = await resumeApplied(run)
    assert.equal(rec.applied, 1, kind)
    assert.equal(rec.unknown.length, 0, kind)
    assert.equal(ledger.changes, 1, kind)
    assert.equal(ledger.receipts[key].result.id, m.id, kind)
    assert.deepEqual(ledger.intents, {}, kind)
    const cur = store.getMemory(m.id)
    if (kind === 'question') {
      assert.equal(ledger.receipts[key].result.status, 'questioned')
      assert.equal(cur.questioned, true)
      assert.equal(cur.questionedBy, 's2')
      assert.equal(cur.questionedNote, '新疑问')
    } else if (kind === 'forget') {
      assert.equal(ledger.receipts[key].result.status, 'invalid')
      assert.equal(cur.validity, 'invalid')
      assert.equal(cur.questionedBy, 's2')
      // reason 缺省保留旧 questionedNote（与 setValidity 的实际语义一致）。
      assert.equal(cur.questionedNote, '旧疑问')
    } else {
      assert.equal(ledger.receipts[key].result.status, 'confirmed')
      assert.equal(cur.needsReview, false)
      assert.equal(cur.questioned, false)
      assert.equal(cur.questionedBy, null)
      assert.equal(cur.questionedNote, null)
      assert.equal(cur.confidence, 0.9)
    }
  }
})

await test('question: 写前失败 → not-applied 清意图并抛原错，不写回执、不计数', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  const args = { memoryId: m.id, note: '这次不会写入' }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const key = receiptKey('memory_question', args)
  const real = store.questionMemory.bind(store)
  store.questionMemory = async () => { throw new Error('simulated question before write') }
  try {
    await assert.rejects(() => tools.memory_question.execute(args), /simulated question before write/)
  } finally { store.questionMemory = real }
  const ledger = store.runs.get(run.runId).ledger
  assert.deepEqual(ledger.intents, {})
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(ledger.changes, 0)
  assert.equal(store.getMemory(m.id).version, 1)
})

await test('dismiss: 结论已判掉但回执未落盘 → 续跑补 applied，delta 为 0；重放不产生额外写入', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  await store.findings.put('f-recovery-1', { id: 'f-recovery-1', status: 'open', memoryIds: [m.id], type: 'noise' })
  const args = { ids: ['f-recovery-1'], reason: '  误报，已核对  ' }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const key = receiptKey('memory_dismiss', args)
  const fail = failFencedCall(store, 2)
  try {
    await assert.rejects(() => tools.memory_dismiss.execute(args), (err) => err.code === 'SIMULATED_RECEIPT_CRASH')
  } finally { fail.restore() }
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.receipts[key], undefined)
  assert.ok(ledger.intents[key])

  const { state: st2, rec, ledger: ledger2 } = await resumeApplied(run)
  assert.equal(rec.applied, 1)
  assert.equal(rec.unknown.length, 0)
  assert.equal(ledger2.changes, 0)
  assert.deepEqual(ledger2.receipts[key].result, { dismissed: 1 })
  assert.deepEqual(ledger2.intents, {})
  const f = store.findings.get('f-recovery-1')
  assert.equal(f.status, 'dismissed')
  assert.equal(f.dismissedBy, 's2')
  assert.equal(f.dismissNote, '误报，已核对')

  const tools2 = toolsFor(store, st2)
  const replay = await tools2.memory_dismiss.execute(args)
  assert.deepEqual(replay, { dismissed: 1 })
  assert.equal(store.runs.get(run.runId).ledger.changes, 0)
})

await test('dismiss: 只判掉一部分结论后抛错 → unknown 保留意图并停 needs-review，不补回执', async () => {
  const run = await newRun()
  const { store } = run
  const m = await newMemory(store)
  for (const id of ['f-part-1', 'f-part-2']) {
    await store.findings.put(id, { id, status: 'open', memoryIds: [m.id], type: 'noise' })
  }
  const args = { ids: ['f-part-1', 'f-part-2'], reason: '误报' }
  const state = makeState(run)
  const tools = toolsFor(store, state)
  const key = receiptKey('memory_dismiss', args)
  const real = store.dismissFindings.bind(store)
  store.dismissFindings = async (ids, opts) => {
    await real([ids[0]], opts)
    throw new Error('simulated crash after first finding')
  }
  try {
    await assert.rejects(() => tools.memory_dismiss.execute(args), (err) => err.code === 'UNKNOWN_OUTCOME' || /部分|无法确认/.test(String(err.message)))
  } finally { store.dismissFindings = real }
  let ledger = store.runs.get(run.runId).ledger
  assert.equal(ledger.intents[key].state, 'unknown')
  assert.equal(ledger.receipts[key], undefined)
  assert.equal(state.blockedBy, 'needs-review')
  assert.equal(store.findings.get('f-part-1').status, 'dismissed')
  assert.equal(store.findings.get('f-part-2').status, 'open')

  const { rec, ledger: after } = await resumeApplied(run)
  assert.equal(rec.unknown.length, 1)
  assert.equal(rec.applied, 0)
  assert.equal(after.intents[key].state, 'unknown')
  assert.equal(store.findings.get('f-part-2').status, 'open')
})

await test('恢复摘要：清除待重试意图时点名工具并明确没有回执、可确认后重新调用', async () => {
  const run = await newRun()
  const { store } = run
  const keep = await newMemory(store, { content: '保留', summary: '保留摘要' })
  const victim = await newMemory(store, { content: '并入', summary: '并入摘要' })
  const args = { ...mergeArgs(), keep: keep.id, merge: [victim.id] }
  const key = receiptKey('memory_merge', args)
  const state = makeState(run)
  await prepareIntent(store, state, {
    key,
    tool: 'memory_merge',
    args,
    anchors: {
      keepId: keep.id,
      mergeIds: [victim.id],
      ownerInvolved: false,
      mergePre: {
        keep: { version: keep.version, content: keep.content, summary: keep.summary, confidence: keep.confidence },
        victims: [{ id: victim.id, version: victim.version, mergedInto: victim.mergedInto }],
      },
      mergeExpected: {
        keep: { content: '合并后的正文', summary: '合并后的摘要', confidence: keep.confidence },
        victimIds: [victim.id],
      },
    },
  })
  assert.ok(store.runs.get(run.runId).ledger.intents[key])
  const { state: st2, rec, ledger } = await resumeApplied(run)
  assert.equal(rec.applied, 0)
  assert.equal(rec.cleared, 1)
  assert.deepEqual(rec.clearedTools, ['memory_merge'])
  assert.deepEqual(ledger.intents, {})
  assert.equal(ledger.receipts[key], undefined)
  assert.match(rec.summary, /补齐回执 0 项/)
  assert.match(rec.summary, /清除待重试项 1 项/)
  assert.match(rec.summary, /已清除的待重试工具：memory_merge/)
  assert.match(rec.summary, /这些项没有成功回执/)
  assert.match(rec.summary, /重新调用/)
  assert.equal(st2.recoverySummary, rec.summary)
  assert.equal(store.getMemory(keep.id).version, 1)
  assert.equal(store.getMemory(victim.id).mergedInto, null)
})

console.log('')
const failed = results.filter((r) => !r.ok)
console.log(`audit-b4-wal-recovery: ${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  for (const f of failed) console.log('  FAILED: ' + f.name)
  process.exitCode = 1
}
