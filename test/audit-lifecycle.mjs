// audit-lifecycle.mjs — lifecycle fixes from the Codex audit round:
// P1#5 incremental scan cursor, P1#6 revision watermark, P1#7 archive binding sync,
// P2#11 tidy budget, P2#12 timeout/abort during tidy, P2#14 empty sessions,
// P2#10 nullish config parsing, P3 normalizePath platform case.
import assert from 'node:assert/strict'
import { Store } from '../src/store.js'
import { runScan } from '../src/s2/scan.js'
import { buildMaterial, libraryBlock, pinnedBlock } from '../src/s2/material.js'
import { runTidy, tidyLimit, TIDY_CALL_BATCH } from '../src/s2/tidy.js'
import { archiveClosedWorkspaceMemories, migrateWorkspaceMemories, revertWorkspaceMemories } from '../src/s2/archive.js'
import { pickSessions } from '../src/s2/runner.js'
import { collectWorkspaces, normalizePath, readOpenWorkspaces, querySessionRows } from '../src/s2/sources.js'
import { completeJson } from '../src/llm.js'
import { runOnce, makeScheduler } from '../src/s2/scheduler.js'
import { createManualMemoryApi } from '../src/manual.js'
import { localDayKey, initUsage, dynamicRequestBudget, normalizeUsage, sampleAgentUsage, beginTask, meterUsage, usageSummary, planModelUsage, recordModelUsage, forecastEquivalent } from '../src/s2/budget.js'
import { createMaintenanceApi } from '../src/maintenance.js'
import { s2StateSchema } from '../src/schema.js'
import { GUARD_WEIGHTS, equivalentTokens, plannedEquivalent } from '../src/usage-guard.js'

let passed = 0
const failures = []
async function t(name, fn) {
  try {
    await fn()
    passed++
    console.log('  ok  ' + name)
  } catch (err) {
    failures.push(name)
    console.error('  FAIL ' + name + '\n' + (err?.stack || err))
  }
}

class FakeTable {
  constructor() { this.map = new Map() }
  get(k) { return this.map.get(k) }
  put(k, v) { this.map.set(k, v); return v }
  async update(k, fn) {
    const cur = this.map.get(k)
    if (cur === undefined) throw new Error('missing row ' + k)
    const next = fn(cur)
    this.map.set(k, next)
    return next
  }
  delete(k) { return this.map.delete(k) }
  entries() { return this.map.entries() }
  keys() { return this.map.keys() }
  get size() { return this.map.size }
}

const TABLE_NAMES = ['memories', 'candidates', 'progress', 'findings', 'runs', 's2state', 'bplans', 'pins', 'feedback', 'feedbackstats', 'reinforce', 'forgetlog', 'mergeproposals', 'splitproposals']
function makeStore() {
  const tables = {}
  for (const k of TABLE_NAMES) tables[k] = new FakeTable()
  return { store: new Store(tables), tables }
}

function baseMem(id, over = {}) {
  return {
    id,
    domain: 'project',
    domainKey: 'D:\\open',
    summary: 'summary ' + id,
    content: 'content ' + id,
    keywords: ['kw-' + id],
    confidence: 0.7,
    validity: 'valid',
    origin: 'derived',
    provenance: { sessionId: 's1', seqStart: 1, seqEnd: 2 },
    version: 1,
    createdAt: 1,
    updatedAt: 1000,
    ...over,
  }
}
function put(store, m) { store.memories.put(m.id, m); return m }

function fakeLlmCtx(streamImpl) {
  const calls = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      async resolveModelInfo() { return { reasoning: { efforts: [{ id: 'low' }] } } },
      async *stream(req) { calls.push(req); yield* streamImpl(req, calls.length) },
    },
    get() { return undefined },
  }
  return { ctx, calls }
}

function constStream(obj = { findings: [] }) {
  return async function* () {
    yield { type: 'text-delta', text: JSON.stringify(obj) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function scanStore(memories) {
  const findings = []
  return {
    findings,
    allMemories: () => memories,
    findEquivalentOpenFinding: () => false,
    async addFinding(r) { findings.push(r); return r },
  }
}

function scanCfg(extra = {}) {
  return {
    llmProvider: 'fake', llmModel: 'm', preferLowestReasoning: false,
    s2ScanBatchSize: 3, s2ScanMaxBatches: 1, ...extra,
  }
}

function scanMemories(n = 8) {
  return Array.from({ length: n }, (_, i) => baseMem('m' + String(i + 1).padStart(2, '0')))
}

// ── P1#5 incremental scan cursor ───────────────────────────────────────────
await t('P1#5 runScan: second run starts after cursor; third reaches done; wrap resets', async () => {
  const memories = scanMemories(8)
  const { ctx, calls } = fakeLlmCtx(constStream())
  const store = scanStore(memories)
  const r1 = await runScan({ ctx, store, config: scanCfg(), runId: 'r1', memories, stats: {} })
  assert.equal(calls.length, 1)
  assert.equal(r1.nextCursor, 'm03')
  assert.equal(r1.done, false)
  const r2 = await runScan({ ctx, store, config: scanCfg(), runId: 'r2', memories, cursor: r1.nextCursor, stats: {} })
  assert.equal(calls.length, 2)
  assert.ok(!calls[1].messages[0].content[0].text.includes('"m01"'), 'second run must not reread first batch')
  assert.ok(calls[1].messages[0].content[0].text.includes('"m04"'))
  assert.equal(r2.nextCursor, 'm06')
  assert.equal(r2.done, false)
  const r3 = await runScan({ ctx, store, config: scanCfg(), runId: 'r3', memories, cursor: r2.nextCursor, stats: {} })
  assert.equal(calls.length, 3)
  assert.ok(calls[2].messages[0].content[0].text.includes('"m07"'))
  assert.equal(r3.nextCursor, null)
  assert.equal(r3.done, true)
  // After done the scheduler resets the cursor to null => wrap to the beginning.
  const r4 = await runScan({ ctx, store, config: scanCfg(), runId: 'r4', memories, cursor: null, stats: {} })
  assert.equal(calls.length, 4)
  assert.ok(calls[3].messages[0].content[0].text.includes('"m01"'))
  assert.equal(r4.nextCursor, 'm03')
  assert.equal(r4.done, false)
})

await t('P1#5 runScan: stale/out-of-range cursor resumes deterministically by id sort', async () => {
  const memories = scanMemories(8).reverse() // order-independent: sorted by id
  const { ctx, calls } = fakeLlmCtx(constStream())
  const s1 = await runScan({ ctx, store: scanStore(memories), config: scanCfg(), memories, cursor: 'm03x', stats: {} })
  assert.equal(s1.nextCursor, 'm06')
  assert.ok(calls[0].messages[0].content[0].text.includes('"m04"'))
  assert.ok(!calls[0].messages[0].content[0].text.includes('"m01"'))
  const s2 = await runScan({ ctx, store: scanStore(memories), config: scanCfg(), memories, cursor: 'zzz', stats: {} })
  assert.equal(s2.nextCursor, 'm03')
  assert.ok(calls[1].messages[0].content[0].text.includes('"m01"'))
  assert.equal(s2.done, false)
})

await t('P1#5 runScan: failed batches advance attempted cursor but abort/timeout does not jump ahead', async () => {
  const memories = scanMemories(6)
  const boom = fakeLlmCtx(async function* () { throw new Error('E500 boom') })
  const sf = await runScan({ ctx: boom.ctx, store: scanStore(memories), config: scanCfg(), memories, stats: {} })
  assert.equal(sf.nextCursor, 'm03')
  assert.equal(sf.done, false)
  assert.equal(sf.length, 0)
  // abort during second batch: first batch (m01..m03) attempted, second aborted; cursor stays at m03.
  const ac = new AbortController()
  const ab = fakeLlmCtx(async function* (req, n) {
    if (n === 1) {
      yield { type: 'text-delta', text: '{"findings":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    await new Promise((resolve) => req.signal.addEventListener('abort', resolve, { once: true }))
  })
  setTimeout(() => ac.abort(new Error('stop-now')), 20)
  const sa = await runScan({ ctx: ab.ctx, store: scanStore(memories), config: scanCfg({ s2ScanMaxBatches: 3 }), memories, signal: ac.signal, stats: {} })
  assert.equal(sa.nextCursor, 'm03', 'aborted batch must not be treated as attempted')
  assert.equal(sa.done, false)
  assert.equal(ab.calls.length, 2)
})

await t('P1#5 runScan: empty library still reports empty-library and done', async () => {
  const { ctx } = fakeLlmCtx(constStream())
  const r = await runScan({ ctx, store: scanStore([]), config: scanCfg(), memories: [], stats: {} })
  assert.equal(r.length, 0)
  assert.equal(r.done, true)
  assert.equal(r.nextCursor, null)
})

// ── P2#10 nullish config and P1#6 material progress ───────────────────────────
await t('P2#10 pinnedBlock: s2ResidentBudgetTokens=0 => budget 0, diagnostics still rendered', async () => {
  const pins = [
    { id: 'p-se', scope: 'session', scopeKey: 's1', content: 'session rule', createdAt: 1 },
    { id: 'p-ws', scope: 'workspace', scopeKey: 'D:\\proj', content: 'workspace rule', createdAt: 2 },
    { id: 'p-gl', scope: 'global', scopeKey: '', content: 'global rule', createdAt: 3 },
  ]
  const store = { listPins: () => pins }
  const txt = pinnedBlock(store, { s2ResidentBudgetTokens: 0 }, { role: { id: 'idle' }, sessionId: 's1', cwd: 'D:\\proj' })
  assert.ok(txt.includes('常驻层预算 0 token ≈ 0 字符'), txt)
  assert.ok(txt.includes('本范围适用 pinned 3 条'))
  assert.ok(txt.includes('剩 0 字符留给 active 记忆'))
  // unset still uses default 10000
  const txt2 = pinnedBlock(store, {}, { role: { id: 'idle' }, sessionId: 's1', cwd: 'D:\\proj' })
  assert.ok(txt2.includes('常驻层预算 10000 token ≈ 17000 字符'))
})

await t('P2#10 libraryBlock explicit limit 0 lists no rows; buildMaterial reads config limit 0', async () => {
  const { store } = makeStore()
  put(store, baseMem('a1', { updatedAt: 20 }))
  put(store, baseMem('a2', { updatedAt: 10 }))
  const b = libraryBlock(store, { limit: 0 })
  assert.ok(b.includes('共 2 条'))
  assert.ok(b.includes('…还有 2 条未列出'))
  assert.ok(!b.includes('- a1 '))
  const m = await buildMaterial({
    ctx: {}, store, config: { s2LibraryMaxLines: 0 }, role: { id: 'idle', material: 'candidates' }, task: { sessionIds: ['s1'], revisions: {} },
  })
  assert.ok(m.includes('…还有 2 条未列出'))
  assert.ok(!m.includes('- a1 '))
})

function evTurn(text) {
  return [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } },
    { seq: 4, type: 'turn/end', data: { reason: { kind: 'stop' } } },
  ]
}
function materialCtx(texts) {
  const read = []
  return {
    read,
    ctx: {
      sessions: { get: (sid) => { read.push(sid); return texts[sid] === undefined ? undefined : { header: { id: sid, cwd: 'D:\\proj' }, snapshotEvents: () => evTurn(texts[sid]) } } },
      get: () => undefined,
    },
  }
}

await t('P1#6 buildMaterial progress: consumed only fully included; overflowed NOT consumed; unchanged skipped is safe', async () => {
  const { store } = makeStore()
  const mc = materialCtx({ s1: 'A'.repeat(3000), s2: 'B'.repeat(3000), s3: 'C'.repeat(3000) })
  const progress = {}
  const task = { sessionIds: ['s1', 's2', 's3'], revisions: { s1: 'r1', s2: 'r2', s3: 'r3' }, cwd: 'D:\\proj' }
  const cfg = { ...{ s2MaterialPerSessionChars: 2000, s2MaterialMaxChars: 4000 }, mode: 'default' }
  await buildMaterial({ ctx: mc.ctx, store, config: cfg, role: { id: 'timer', material: 'clean' }, task, progress })
  assert.ok(progress.consumed.length >= 1, 'at least one session fits')
  assert.ok(progress.overflowed, 'later session overflows')
  assert.ok(!progress.consumed.includes(progress.overflowed), 'overflow session must NOT be consumed')
  assert.ok(progress.read.includes('s1'))

  // unchanged skipped session: no read, but consumed/marked safe
  await store.setProgress('s1', { lastRevision: 'r1' })
  const readBefore = mc.read.length
  const p2 = {}
  await buildMaterial({ ctx: mc.ctx, store, config: cfg, role: { id: 'timer', material: 'clean' }, task, progress: p2 })
  assert.ok(p2.skippedUnchanged.includes('s1'))
  assert.ok(p2.consumed.includes('s1'))
  assert.equal(mc.read.length - readBefore, mc.read.length === readBefore ? 0 : mc.read.length - readBefore) // no strict: just verify s1 not re-read below
  assert.ok(!mc.read.slice(readBefore).includes('s1'), 'unchanged session must not be read again')
})

await t('P1#6 buildMaterial overflow: first (only) session too large is not consumed, no false watermark', async () => {
  const { store } = makeStore()
  const hugePin = { id: 'p1', scope: 'global', scopeKey: '', content: 'x'.repeat(5000), createdAt: 1 }
  store.pins.put(hugePin.id, hugePin)
  const mc = materialCtx({ s1: 'A'.repeat(1000) })
  const progress = {}
  const task = { sessionIds: ['s1'], revisions: { s1: 'r1' }, cwd: 'D:\\proj' }
  await buildMaterial({
    ctx: mc.ctx, store,
    config: { s2MaterialPerSessionChars: 2000, s2MaterialMaxChars: 4000, mode: 'default' },
    role: { id: 'timer', material: 'clean' }, task, progress,
  })
  assert.equal(progress.overflowed, 's1')
  assert.deepEqual(progress.consumed, [])
  assert.ok(progress.read.length === 0)
})

await t('P1#6 buildMaterial: oversized first session does not starve a later smaller one', async () => {
  const { store } = makeStore()
  store.pins.put('p1', { id: 'p1', scope: 'global', scopeKey: '', content: 'P'.repeat(1900), createdAt: 1 })
  const mc = materialCtx({ s1: 'A'.repeat(3000), s2: 'small follow-up' })
  const progress = {}
  const task = { sessionIds: ['s1', 's2'], revisions: { s1: 'r1', s2: 'r2' }, cwd: 'D:\\proj' }
  const material = await buildMaterial({
    ctx: mc.ctx, store,
    config: { s2MaterialPerSessionChars: 2000, s2MaterialMaxChars: 4000, mode: 'default' },
    role: { id: 'timer', material: 'clean' }, task, progress,
  })
  assert.equal(progress.overflowed, 's1')
  assert.deepEqual(progress.overflowedIds, ['s1'])
  assert.ok(!progress.consumed.includes('s1'))
  assert.ok(progress.consumed.includes('s2'), 'later small session must still be included')
  assert.deepEqual(progress.read, ['s2'])
  assert.ok(material.includes('s2'))
  assert.ok(material.includes('small follow-up'))
  assert.ok(material.includes('1 个会话未纳入'))
  assert.ok(material.length <= 4000, `material length ${material.length}`)
})

await t('P1#6 buildMaterial: huge library cannot truncate already-consumed sessions', async () => {
  const { store } = makeStore()
  for (let i = 0; i < 80; i++) {
    put(store, baseMem('lib' + i, { content: ('库'.repeat(150) + i), updatedAt: 100 + i }))
  }
  const mc = materialCtx({ s1: 'first body', s2: 'second body', s3: 'third body' })
  const progress = {}
  const task = { sessionIds: ['s1', 's2', 's3'], revisions: { s1: 'r1', s2: 'r2', s3: 'r3' }, cwd: 'D:\\proj' }
  const material = await buildMaterial({
    ctx: mc.ctx, store,
    config: { s2MaterialPerSessionChars: 2000, s2MaterialMaxChars: 4000, s2LibraryMaxLines: 400, mode: 'default' },
    role: { id: 'timer', material: 'clean' }, task, progress,
  })
  assert.deepEqual(progress.consumed, ['s1', 's2', 's3'])
  assert.ok(material.length <= 4000, `material length ${material.length}`)
  for (const sid of progress.consumed) assert.ok(material.includes('## 会话 ' + sid), `missing consumed session ${sid}`)
  assert.ok(material.includes('## 记忆库'))
})

await t('P1#6 buildMaterial: candidates mode budgets every session and only marks fully included ones consumed', async () => {
  const { store } = makeStore()
  for (let i = 0; i < 20; i++) {
    put(store, baseMem('m' + i, { keywords: ['k'] }))
    store.candidates.put('c' + i, {
      id: 'c' + i, sessionId: 's' + i, turn: i + 1, seqStart: 1, seqEnd: 2,
      topic: 'topic ' + i, summary: 'summary '.repeat(12), stage: 'new', createdAt: i + 1,
    })
  }
  const texts = {}
  for (let i = 0; i < 20; i++) texts['s' + i] = 'candidate dialogue ' + i
  const mc = materialCtx(texts)
  const progress = {}
  const task = { sessionIds: Object.keys(texts), revisions: {}, cwd: 'D:\\proj' }
  const material = await buildMaterial({
    ctx: mc.ctx, store,
    config: { s2MaterialPerSessionChars: 2000, s2MaterialMaxChars: 4000, s2LibraryMaxLines: 400, mode: 'default' },
    role: { id: 'idle', material: 'candidates' }, task, progress,
  })
  assert.ok(material.length <= 4000, `material length ${material.length}`)
  assert.ok(progress.consumed.length > 0 && progress.consumed.length < 20, 'some but not all candidate sessions fit')
  for (const sid of progress.consumed) {
    assert.ok(material.includes('## 会话候选料 ' + sid), `missing consumed candidate ${sid}`)
  }
  for (const sid of task.sessionIds.filter((s) => !progress.consumed.includes(s))) {
    assert.ok(!material.includes('## 会话候选料 ' + sid), `overflowed candidate ${sid} leaked into material`)
  }
  assert.ok(progress.overflowed)
})

// ── P1#7 archive binding sync ────────────────────────────────────────────────
function regCtx({ open = ['D:\\open'], workspaceItems = null, archived = [], listThrows = null, archivedThrows = null, archivedMissing = false, sessions = [{ id: 's1', cwd: 'D:\\open' }], sessionsThrows = null, noQuery = false, regMissing = false } = {}) {
  // 官方 Workspace 直接成员：workspaceItems 显式给定；未给时按 sessions 的 cwd 归到同名打开工作区。
  // 注意这仅是测试造数的默认便捷规则，生产代码只认 registry 的 sessionIds（见 readWorkspaceBindings）。
  const workspaceRows = workspaceItems ?? open.map((p) => ({
    path: p,
    sessionIds: sessions.filter((s) => s.cwd === p).map((s) => s.id),
  }))
  const registry = {
    list() {
      if (listThrows) throw new Error(listThrows)
      return workspaceRows
    },
    async archiveSession() {},
  }
  if (!archivedMissing) {
    Object.defineProperty(registry, 'archivedSessionIds', {
      enumerable: true,
      get() {
        if (archivedThrows) throw new Error(archivedThrows)
        return archived
      },
    })
  }
  return {
    logger: { info() {}, warn() {} },
    get(name) {
      if (name === 'workspaceRegistry') return regMissing ? undefined : registry
      if (name === 'sessionQuery' && !noQuery) {
        return {
          async listSessions() {
            if (sessionsThrows) throw new Error(sessionsThrows)
            return sessions.map((s) => ({ header: { id: s.id, cwd: s.cwd }, live: true, persisted: false }))
          },
        }
      }
      return undefined
    },
    sessions: {
      list() {
        if (sessionsThrows) throw new Error(sessionsThrows)
        return sessions
      },
    },
  }
}

await t('P1#7 archive sync: project/task closed/open/owner/merged/global/manual/auto rules', async () => {
  const { store } = makeStore()
  const seed = (id, over) => put(store, baseMem(id, over))
  seed('p-closed', { domain: 'project', domainKey: 'D:\\closed' })
  seed('p-open', { domain: 'project', domainKey: 'D:\\open' })
  seed('p-rule-reopen', { domain: 'project', domainKey: 'D:\\reopen', archivedAt: 5, archivedReason: 'workspace-closed:D:\\reopen' })
  seed('p-manual-reopen', { domain: 'project', domainKey: 'D:\\reopen', archivedAt: 6, archivedReason: 'manual:keep' })
  seed('p-owner-origin', { domain: 'project', domainKey: 'D:\\closed', origin: 'owner' })
  seed('p-owner-domain', { domain: 'owner', domainKey: 'D:\\closed' })
  seed('p-merged', { domain: 'project', domainKey: 'D:\\closed', mergedInto: 'other' })
  seed('t-arch', { domain: 'task', domainKey: 's-arch' })
  seed('t-missing', { domain: 'task', domainKey: 's-missing' })
  seed('t-closedws', { domain: 'task', domainKey: 's-closedws' })
  seed('t-open', { domain: 'task', domainKey: 's-open' })
  seed('t-rule-restored', { domain: 'task', domainKey: 's-open', archivedAt: 3, archivedReason: 'workspace-closed:session:s-open' })
  seed('t-manual-open', { domain: 'task', domainKey: 's-open', archivedAt: 4, archivedReason: 'user-manual' })
  seed('t-owner-origin', { domain: 'task', domainKey: 's-arch', origin: 'owner' })
  seed('t-owner-domain', { domain: 'owner', domainKey: 's-open' })
  // Already rule-archived due to session archived / missing workspace: kept archived, not restored.
  seed('t-arch-rule', { domain: 'task', domainKey: 's-arch', archivedAt: 2, archivedReason: 'workspace-closed:session:s-arch' })
  const ctx = regCtx({
    open: ['D:\\open', 'D:\\reopen'],
    // 官方直接成员，而不是 header.cwd：s-open 故意不在 D:\open 的 cwd 仍应是有效成员；
    // s-closedws 故意 cwd=D:\open 但不是任何工作区成员，仍应归档。
    workspaceItems: [
      { path: 'D:\\open', sessionIds: ['s-open', 's-arch'] },
      { path: 'D:\\reopen', sessionIds: [] },
    ],
    archived: ['s-arch'],
    sessions: [{ id: 's-open', cwd: 'D:\\unrelated' }, { id: 's-closedws', cwd: 'D:\\open' }, { id: 's-arch', cwd: 'D:\\open' }],
  })
  const r = await archiveClosedWorkspaceMemories({ ctx, store })
  assert.equal(r.archived, 4, JSON.stringify(r))
  assert.equal(r.restored, 2, JSON.stringify(r))
  assert.equal(r.skipped, null)
  assert.equal(r.error, null)
  const get = (id) => store.getMemory(id)
  for (const id of ['p-closed', 't-arch', 't-missing', 't-closedws']) {
    assert.ok(get(id).archivedAt, id + ' should be archived')
    assert.ok(get(id).archivedReason.startsWith('workspace-closed:'), id + ' reason prefix')
  }
  assert.ok(get('p-closed').archivedReason.startsWith('workspace-closed:D:\\closed'))
  assert.ok(get('t-arch').archivedReason.startsWith('workspace-closed:session:s-arch'))
  assert.ok(!get('p-open').archivedAt, 'open project stays active')
  assert.ok(!get('t-open').archivedAt, 'open session in open workspace stays active')
  assert.ok(!get('p-rule-reopen').archivedAt, 'rule archive restored when workspace open')
  assert.ok(!get('t-rule-restored').archivedAt, 'rule archive restored when session+workspace valid')
  assert.ok(get('p-manual-reopen').archivedAt, 'manual archive never auto-restored')
  assert.ok(get('t-manual-open').archivedAt, 'manual task archive never auto-restored')
  assert.ok(!get('p-owner-origin').archivedAt, 'owner origin never archived')
  assert.ok(!get('t-owner-origin').archivedAt, 'owner origin task never archived')
  assert.ok(!get('p-owner-domain').archivedAt, 'owner domain never archived')
  assert.ok(!get('t-owner-domain').archivedAt, 'owner domain task never archived')
  assert.ok(!get('p-merged').archivedAt, 'merged never archived')
  assert.ok(get('t-arch-rule').archivedAt, 'rule archive with archived session remains archived')
})

await t('P1#7 session unarchive restores only while it is still a direct workspace member', async () => {
  const { store } = makeStore()
  put(store, baseMem('t1', { domain: 'task', domainKey: 's-gone', archivedAt: 9, archivedReason: 'workspace-closed:session:s-gone' }))
  put(store, baseMem('t2', { domain: 'task', domainKey: 's-missing', archivedAt: 7, archivedReason: 'workspace-closed:session:s-missing' }))
  put(store, baseMem('t3', { domain: 'task', domainKey: 's-member', archivedAt: 8, archivedReason: 'workspace-closed:session:s-member' }))
  const ctx = regCtx({
    open: ['D:\\open'],
    archived: [],
    workspaceItems: [{ path: 'D:\\open', sessionIds: ['s-member'] }],
    sessions: [{ id: 's-gone', cwd: 'D:\\open' }, { id: 's-member', cwd: 'D:\\unrelated' }],
  })
  const r = await archiveClosedWorkspaceMemories({ ctx, store })
  assert.equal(r.restored, 1, 'only unarchived direct member restores, even if its cwd differs')
  assert.equal(r.archived, 0)
  assert.ok(store.getMemory('t1').archivedAt)
  assert.ok(store.getMemory('t2').archivedAt)
  assert.ok(!store.getMemory('t3').archivedAt)
})

await t('P1#7 empty successful lists are legitimate: open=[] archives; sessions=[] makes tasks missing', async () => {
  const { store: s1 } = makeStore()
  put(s1, baseMem('p1', { domain: 'project', domainKey: 'D:\\open' }))
  put(s1, baseMem('t1', { domain: 'task', domainKey: 's1' }))
  const r1 = await archiveClosedWorkspaceMemories({ ctx: regCtx({ open: [], archived: [], sessions: [{ id: 's1', cwd: 'D:\\open' }] }), store: s1 })
  assert.equal(r1.skipped, null)
  assert.equal(r1.archived, 2)
  assert.ok(s1.getMemory('p1').archivedAt && s1.getMemory('t1').archivedAt)
  const { store: s2 } = makeStore()
  put(s2, baseMem('p2', { domain: 'project', domainKey: 'D:\\open' }))
  put(s2, baseMem('t2', { domain: 'task', domainKey: 's1' }))
  const r2 = await archiveClosedWorkspaceMemories({ ctx: regCtx({ open: ['D:\\open'], archived: [], sessions: [] }), store: s2 })
  assert.equal(r2.skipped, null)
  assert.equal(r2.archived, 1)
  assert.ok(!s2.getMemory('p2').archivedAt, 'open project unaffected by empty sessions')
  assert.ok(s2.getMemory('t2').archivedAt, 'task whose session is genuinely missing is archived')
})

await t('P1#7 registry unavailable/failure => no mass archive (zero writes)', async () => {
  for (const opts of [{ listThrows: 'LIST_FAIL' }, { regMissing: true }]) {
    const { store } = makeStore()
    put(store, baseMem('p1', { domain: 'project', domainKey: 'D:\\closed' }))
    put(store, baseMem('t1', { domain: 'task', domainKey: 's-arch' }))
    const r = await archiveClosedWorkspaceMemories({ ctx: regCtx(opts), store })
    assert.equal(r.archived, 0)
    assert.equal(r.restored, 0)
    assert.equal(r.skipped, 'no-workspace-registry')
    assert.ok(!store.getMemory('p1').archivedAt)
    assert.ok(!store.getMemory('t1').archivedAt)
  }
})

await t('P1#7 archive sync uses official membership without touching sessionQuery; malformed membership skips all writes', async () => {
  const { store } = makeStore()
  put(store, baseMem('p1', { domain: 'project', domainKey: 'D:\\closed' }))
  put(store, baseMem('p2', { domain: 'project', domainKey: 'D:\\open' }))
  put(store, baseMem('t1', { domain: 'task', domainKey: 's1' }))
  put(store, baseMem('t2', { domain: 'task', domainKey: 's1', archivedAt: 5, archivedReason: 'workspace-closed:session:s1' }))
  const r = await archiveClosedWorkspaceMemories({ ctx: regCtx({ open: ['D:\\open'], sessionsThrows: 'SESS_FAIL', archived: [] }), store })
  assert.equal(r.archived, 1)
  assert.equal(r.restored, 1)
  assert.equal(r.skipped, null)
  assert.equal(r.error, null)
  assert.ok(store.getMemory('p1').archivedAt && !store.getMemory('p2').archivedAt)
  assert.ok(!store.getMemory('t1').archivedAt, 'member task stays active independent of sessionQuery')
  assert.ok(!store.getMemory('t2').archivedAt, 'unarchived member task restores independent of sessionQuery')

  for (const bad of [{ path: 'D:\\open' }, { path: 'D:\\open', sessionIds: 's1' }, { path: 'D:\\open', sessionIds: 3 }, { sessionIds: ['s1'] }, { path: '', sessionIds: ['s1'] }]) {
    const { store: bstore } = makeStore()
    put(bstore, baseMem('p1', { domain: 'project', domainKey: 'D:\\closed' }))
    put(bstore, baseMem('t1', { domain: 'task', domainKey: 's1' }))
    const rbad = await archiveClosedWorkspaceMemories({ ctx: regCtx({ workspaceItems: [bad] }), store: bstore })
    assert.equal(rbad.archived, 0)
    assert.equal(rbad.restored, 0)
    assert.equal(rbad.skipped, 'no-workspace-registry')
    assert.match(String(rbad.error), /sessionIds|path/)
    assert.ok(!bstore.getMemory('p1').archivedAt)
    assert.ok(!bstore.getMemory('t1').archivedAt)
  }
})

await t('P1#7 archivedSessionIds missing/throws => skip task mutations, project still syncs', async () => {
  for (const opts of [{ archivedMissing: true }, { archivedThrows: 'ARCH_FAIL' }]) {
    const { store } = makeStore()
    put(store, baseMem('p1', { domain: 'project', domainKey: 'D:\\closed' }))
    put(store, baseMem('t1', { domain: 'task', domainKey: 's1' }))
    put(store, baseMem('t2', { domain: 'task', domainKey: 's1', archivedAt: 5, archivedReason: 'workspace-closed:session:s1' }))
    const r = await archiveClosedWorkspaceMemories({ ctx: regCtx({ open: ['D:\\open'], archivedMissing: opts.archivedMissing, archivedThrows: opts.archivedThrows, archived: [], sessions: [{ id: 's1', cwd: 'D:\\open' }] }), store })
    assert.equal(r.archived, 1)
    assert.equal(r.restored, 0)
    assert.ok(r.skipped.includes('archived-sessions-unavailable'), r.skipped)
    if (opts.archivedThrows) assert.ok(String(r.error).includes('ARCH_FAIL'), r.error)
    assert.ok(!store.getMemory('t1').archivedAt)
    assert.ok(store.getMemory('t2').archivedAt)
  }
})

await t('P1#7 workspace migration: removed source workspace has no known task members; project still migrates/reverts', async () => {
  const { store } = makeStore()
  put(store, baseMem('p1', { domain: 'project', domainKey: 'D:\\closed' }))
  put(store, baseMem('t1', { domain: 'task', domainKey: 's2' }))
  put(store, baseMem('own1', { domain: 'project', domainKey: 'D:\\closed', origin: 'owner' }))
  // 源工作区已从注册表删除：只保留了 project 记忆的 domainKey 路径，官方无法再给出旧成员。
  const ctx = regCtx({ workspaceItems: [{ path: 'D:\\open', sessionIds: [] }], archived: [] })
  const dry = await migrateWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\open', dryRun: true })
  assert.equal(dry.candidates, 1)
  assert.deepEqual(dry.ids, ['p1'])
  assert.equal(dry.moved, 0)
  const bad = await migrateWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\nope' })
  assert.ok(String(bad.error).includes('target workspace is not open'))
  const moved = await migrateWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\open' })
  assert.equal(moved.moved, 1)
  assert.equal(store.getMemory('p1').domainKey, 'D:\\open')
  assert.equal(store.getMemory('t1').domain, 'task')
  assert.equal(store.getMemory('t1').domainKey, 's2')
  assert.equal(store.getMemory('own1').domainKey, 'D:\\closed')
  const rev = await revertWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\open' })
  assert.equal(rev.reverted, 1)
  assert.equal(rev.archived, 2, 'source workspace and its removed session are both unbound now')
  assert.equal(store.getMemory('p1').domainKey, 'D:\\closed')
  assert.equal(store.getMemory('t1').domain, 'task')
  assert.equal(store.getMemory('t1').domainKey, 's2')
  assert.ok(store.getMemory('p1').archivedAt)
  assert.ok(store.getMemory('t1').archivedAt)
  assert.ok(!store.getMemory('own1').archivedAt)
})

await t('P1#7 session migration by id works after workspace removal; revert by source session id', async () => {
  const { store } = makeStore()
  put(store, baseMem('p1', { domain: 'project', domainKey: 'D:\\closed' }))
  put(store, baseMem('t1', { domain: 'task', domainKey: 's2' }))
  put(store, baseMem('t2', { domain: 'task', domainKey: 's3' }))
  const ctx = regCtx({
    workspaceItems: [{ path: 'D:\\open', sessionIds: [] }],
    archived: [],
    sessions: [{ id: 's2', cwd: 'D:\\closed' }, { id: 's3', cwd: 'D:\\closed' }],
  })
  const dry = await migrateWorkspaceMemories({ ctx, store, from: 's2', to: 'D:\\open', scope: 'session', dryRun: true })
  assert.equal(dry.candidates, 1)
  assert.deepEqual(dry.ids, ['t1'])
  const moved = await migrateWorkspaceMemories({ ctx, store, from: 's2', to: 'D:\\open', scope: 'session' })
  assert.equal(moved.moved, 1)
  assert.equal(store.getMemory('p1').domainKey, 'D:\\closed', 'scope=session leaves project domain alone')
  assert.equal(store.getMemory('t1').domain, 'project')
  assert.equal(store.getMemory('t1').domainKey, 'D:\\open')
  assert.equal(store.getMemory('t1').migratedFrom, 'session:s2')
  assert.equal(store.getMemory('t2').domain, 'task')
  assert.equal(store.getMemory('t2').domainKey, 's3')
  const rev = await revertWorkspaceMemories({ ctx, store, from: 's2', to: 'D:\\open' })
  assert.equal(rev.reverted, 1)
  assert.equal(rev.archived, 3, 'neither source workspace nor its sessions remain bound')
  assert.equal(store.getMemory('t1').domain, 'task')
  assert.equal(store.getMemory('t1').domainKey, 's2')
  assert.ok(store.getMemory('t1').archivedAt)
  assert.ok(store.getMemory('p1').archivedAt)
  assert.ok(store.getMemory('t2').archivedAt)
})

await t('P1#7 scope=all migrates direct task members of a still-registered source workspace; revert by workspace path', async () => {
  const { store } = makeStore()
  put(store, baseMem('p1', { domain: 'project', domainKey: 'D:\\closed' }))
  put(store, baseMem('t2', { domain: 'task', domainKey: 's2' }))
  put(store, baseMem('t3', { domain: 'task', domainKey: 's3' }))
  put(store, baseMem('t4', { domain: 'task', domainKey: 's4' }))
  const ctx = regCtx({
    workspaceItems: [
      { path: 'D:\\closed', sessionIds: ['s2', 's3'] },
      { path: 'D:\\open', sessionIds: [] },
    ],
    archived: [],
    sessions: [{ id: 's2', cwd: 'D:\\anywhere' }, { id: 's3', cwd: 'D:\\closed' }, { id: 's4', cwd: 'D:\\closed' }],
  })
  const moved = await migrateWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\open' })
  assert.equal(moved.moved, 3)
  for (const id of ['p1', 't2', 't3']) {
    assert.equal(store.getMemory(id).domain, 'project')
    assert.equal(store.getMemory(id).domainKey, 'D:\\open')
  }
  assert.equal(store.getMemory('t4').domain, 'task', 'cwd-only is never treated as membership')
  assert.equal(store.getMemory('t4').domainKey, 's4')
  const rev = await revertWorkspaceMemories({ ctx, store, from: 'D:\\closed', to: 'D:\\open' })
  assert.equal(rev.reverted, 3)
  assert.equal(rev.archived, 1, 'the untouched non-member t4 is archived; rebound memories remain active')
  for (const id of ['p1', 't2', 't3']) assert.equal(store.getMemory(id).archivedAt, null)
  assert.ok(store.getMemory('t4').archivedAt)
  assert.equal(store.getMemory('p1').domainKey, 'D:\\closed')
  assert.equal(store.getMemory('t2').domain, 'task')
  assert.equal(store.getMemory('t2').domainKey, 's2')
  assert.equal(store.getMemory('t3').domainKey, 's3')
})

// ── P2#11 tidy budget: per-call 12 independent; s2TidyBatchSize total ───────
function tidyMemories(n) {
  return Array.from({ length: n }, (_, i) => baseMem('t' + String(i + 1).padStart(2, '0'), { keywords: [] }))
}
function tidyCallsWithIds(calls) {
  return calls.map((req) => {
    const text = req.messages?.[0]?.content?.[0]?.text || ''
    return (text.match(/"id": "t\d+"/g) || []).length
  })
}
await t('P2#11 tidy: s2TidyBatchSize=40 (total) => calls 12+12+12+4 regardless of s2ScanBatchSize', async () => {
  const { ctx, calls } = fakeLlmCtx(constStream({ ops: [] }))
  const patches = []
  const store = { async patchMemory(id, p) { patches.push({ id, p }) } }
  const config = {
    llmProvider: 'fake', llmModel: 'm', preferLowestReasoning: false,
    s2TidyBatchSize: 40, s2ScanBatchSize: 3, auditTimeoutMs: 600000,
  }
  const r = await runTidy({ ctx, store, config, memories: tidyMemories(45) })
  assert.deepEqual(r, { applied: 0 })
  assert.deepEqual(tidyCallsWithIds(calls), [12, 12, 12, 4])
  assert.equal(calls.length, 4)
  assert.equal(patches.length, 0)
  const { ctx: ctx2, calls: calls2 } = fakeLlmCtx(constStream({ ops: [] }))
  await runTidy({ ctx: ctx2, store, config: { ...config, s2TidyBatchSize: 5, s2ScanBatchSize: 40 }, memories: tidyMemories(20) })
  assert.deepEqual(tidyCallsWithIds(calls2), [5], 'changing s2ScanBatchSize must not change tidy call size or total')
  assert.equal(TIDY_CALL_BATCH, 12)
})
await t('P2#11 tidy: explicit 0 / nullish limits; s2TidyBatchSize caps fewer than one call', async () => {
  assert.equal(tidyLimit(undefined), 40)
  assert.equal(tidyLimit({}), 40)
  assert.equal(tidyLimit({ s2TidyBatchSize: 0 }), 0)
  assert.equal(tidyLimit({ s2TidyBatchSize: '7' }), 7)
  assert.equal(tidyLimit({ s2TidyBatchSize: '' }), 40)
  const { ctx, calls } = fakeLlmCtx(constStream({ ops: [] }))
  const store = { async patchMemory() {} }
  const base = { llmProvider: 'fake', llmModel: 'm', preferLowestReasoning: false, s2ScanBatchSize: 99, auditTimeoutMs: 600000 }
  const r0 = await runTidy({ ctx, store, config: { ...base, s2TidyBatchSize: 0 }, memories: tidyMemories(5) })
  assert.deepEqual(r0, { applied: 0, skipped: 'disabled' })
  assert.equal(calls.length, 0)
  const r7 = await runTidy({ ctx, store, config: { ...base, s2TidyBatchSize: 7 }, memories: tidyMemories(20) })
  assert.deepEqual(tidyCallsWithIds(calls), [7])
  const rEmpty = await runTidy({ ctx, store, config: base, memories: [] })
  assert.deepEqual(rEmpty, { applied: 0, skipped: 'empty' })
})
await t('P2#12 tidy: abort before first/second call/write prevents patches; applied count preserved', async () => {
  const { ctx, calls } = fakeLlmCtx(async function* (req, n) {
    // First call returns a valid keywords op; second call hangs until abort.
    if (n === 1) {
      yield { type: 'text-delta', text: JSON.stringify({ ops: [{ op: 'keywords', id: 't01', keywords: ['k1'] }] }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    await new Promise((_, reject) => {
      req.signal.addEventListener('abort', () => reject(req.signal.reason || new Error('aborted')), { once: true })
    })
  })
  const patches = []
  const store = { async patchMemory(id, p) { patches.push({ id, p }) } }
  const ac = new AbortController()
  const p = runTidy({
    ctx, store, signal: ac.signal,
    config: { llmProvider: 'fake', llmModel: 'm', preferLowestReasoning: false, s2TidyBatchSize: 20, auditTimeoutMs: 600000 },
    memories: tidyMemories(20),
  })
  setTimeout(() => ac.abort(new Error('stop-tidy')), 15)
  const r = await p
  assert.deepEqual(r, { applied: 1, skipped: 'aborted' })
  assert.deepEqual(patches, [{ id: 't01', p: { keywords: ['k1'] } }])
  assert.equal(calls.length, 2)
})

await t('tidy failure accounting: one bad batch is reported while another batch still applies', async () => {
  const { ctx } = fakeLlmCtx(async function* (_req, n) {
    if (n === 1) throw new Error('tidy-model-batch-1-failed')
    yield { type: 'text-delta', text: JSON.stringify({ ops: [{ op: 'keywords', id: 't13', keywords: ['k2'] }] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const { store } = makeStore()
  for (const m of tidyMemories(14)) put(store, { ...m, version: 1 })
  const r = await runTidy({
    ctx, store,
    config: { llmProvider: 'fake', llmModel: 'm', preferLowestReasoning: false, s2TidyBatchSize: 14, auditTimeoutMs: 600000 },
    memories: store.allMemories(),
  })
  assert.equal(r.applied, 1)
  assert.equal(r.failedBatches, 1)
  assert.ok(String(r.error).includes('tidy-model-batch-1-failed'), JSON.stringify(r))
  assert.deepEqual(store.getMemory('t13').keywords, ['k2'])
  assert.deepEqual(store.getMemory('t01').keywords, [])
})

await t('P1#2 tidy CAS: two ops on one memory chain versions; a concurrent edit wins and stale patch is dropped', async () => {
  const { ctx } = fakeLlmCtx(constStream({ ops: [
    { op: 'refresh', id: 't01', summary: 'refreshed summary' },
    { op: 'keywords', id: 't01', keywords: ['fresh-keyword'] },
  ] }))
  const cfg = { llmProvider: 'fake', llmModel: 'm', preferLowestReasoning: false, s2TidyBatchSize: 20, auditTimeoutMs: 600000 }

  const { store } = makeStore()
  put(store, baseMem('t01', { keywords: [], version: 1 }))
  const ok = await runTidy({ ctx, store, config: cfg, memories: store.allMemories() })
  assert.deepEqual(ok, { applied: 2 })
  assert.equal(store.getMemory('t01').summary, 'refreshed summary')
  assert.deepEqual(store.getMemory('t01').keywords, ['fresh-keyword'])
  assert.equal(store.getMemory('t01').version, 3, 'both sequential ops must chain the version')

  const second = makeStore()
  const { store: raced } = second
  put(raced, baseMem('t01', { keywords: [], version: 1 }))
  const realPatch = raced.patchMemory.bind(raced)
  let injected = false
  raced.patchMemory = async (id, patch, opts) => {
    if (!injected && patch.keywords) {
      injected = true
      await realPatch(id, { summary: 'concurrent owner update' }, { actor: 'owner' })
    }
    return realPatch(id, patch, opts)
  }
  const r = await runTidy({ ctx, store: raced, config: cfg, memories: raced.allMemories() })
  assert.equal(r.applied, 1)
  assert.equal(r.conflicts, 1)
  assert.equal(raced.getMemory('t01').summary, 'concurrent owner update')
  assert.deepEqual(raced.getMemory('t01').keywords, [], 'stale keywords must not overwrite the newer revision')
  assert.equal(raced.getMemory('t01').version, 3)
})

await t('P1#2 manual CAS: owner API refuses to overwrite a concurrent edit', async () => {
  const { store } = makeStore()
  const manual = createManualMemoryApi({ store })
  const created = await manual.save({ scope: 'global', content: 'original manual text' })
  const realPatch = store.patchMemory.bind(store)
  let injected = false
  store.patchMemory = async (id, patch, opts) => {
    if (!injected) {
      injected = true
      await realPatch(id, { content: 'newer concurrent text' }, { actor: 'owner' })
    }
    return realPatch(id, patch, opts)
  }
  await assert.rejects(
    manual.save({ id: created.id, content: 'stale save' }),
    (err) => err?.code === 'MEMORY_VERSION_CONFLICT',
  )
  assert.equal(store.getMemory(created.id).content, 'newer concurrent text')
  assert.equal(store.getMemory(created.id).version, created.version + 1)
})

// ── P2#12 completeJson abort forwarding / no result after abort ─────────────
await t('P2#12 completeJson forwards signal and rejects promptly on outer abort even if stream hangs', async () => {
  const { ctx, calls } = fakeLlmCtx(async function* () { await new Promise(() => {}) })
  const ac = new AbortController()
  const p = completeJson({
    ctx, provider: 'fake', model: 'm', system: 's', user: 'u', sessionId: 'sq', maxTokens: 100,
    timeoutMs: 600000, signal: ac.signal,
  })
  setTimeout(() => ac.abort(new Error('cancel-now')), 10)
  await assert.rejects(p, (err) => err?.message === 'cancel-now')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].signal.aborted, true)
})
await t('P2#12 completeJson does not return a result if stream yields JSON after abort', async () => {
  const { ctx } = fakeLlmCtx(async function* () {
    await new Promise((r) => setTimeout(r, 30))
    yield { type: 'text-delta', text: '{"ops":[{"op":"keywords","id":"t01","keywords":["late"]}]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const ac = new AbortController()
  const onUsage = []
  const p = completeJson({
    ctx, provider: 'fake', model: 'm', system: 's', user: 'u', sessionId: 'late', maxTokens: 100,
    timeoutMs: 600000, signal: ac.signal, onUsage: (u) => onUsage.push(u),
  })
  setTimeout(() => ac.abort(new Error('stop-before-return')), 5)
  await assert.rejects(p, (err) => err?.message === 'stop-before-return')
  await new Promise((r) => setTimeout(r, 45))
  assert.equal(onUsage.length, 0)
})
await t('P2#12 completeJson internal timeout still aborts and normal call still parses', async () => {
  const { ctx: slowCtx } = fakeLlmCtx(async function* () { await new Promise(() => {}) })
  await assert.rejects(
    completeJson({ ctx: slowCtx, provider: 'fake', model: 'm', system: 's', user: 'u', timeoutMs: 20 }),
    (err) => String(err?.message || '').includes('timeout'),
  )
  const { ctx } = fakeLlmCtx(constStream({ ok: true }))
  const obj = await completeJson({ ctx, provider: 'fake', model: 'm', system: 's', user: 'u', timeoutMs: 600000 })
  assert.deepEqual(obj, { ok: true })
})

// ── Fake scheduler context for P1#6 watermark + P2#12 timeout/abort ────────
function makeSchedulerFixture({ tidyStream, coreHang = false, openWorkspaces = ['D:\\open'], sessionIds = ['s1'], liveSessions = {}, assistantUsage = null, scanUsage = null } = {}) {
  const calls = { scan: [], tidy: [] }
  const registered = new Map()
  const agents = new Map()
  const created = []
  const followups = []
  const warnings = []
  const sessionRows = sessionIds.map((id) => ({ header: { id, cwd: 'D:\\open' }, live: true, persisted: false }))
  const open = new Set(openWorkspaces.map((p) => normalizePath(p)))
  const registry = {
    list() {
      return openWorkspaces.map((p) => ({
        path: p,
        sessionIds: sessionRows
          .filter((r) => normalizePath(r.header.cwd) === normalizePath(p))
          .map((r) => r.header.id),
      }))
    },
    archivedSessionIds: [],
    async archiveSession() {},
  }
  const ctx = {
    logger: { info() {}, warn(msg) { warnings.push(String(msg)) }, error(msg) { warnings.push(String(msg)) } },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 32768 }, reasoning: { efforts: [{ id: 'low' }] } } },
      async *stream(req) {
        const sid = String(req.sessionId || '')
        if (sid.startsWith('tluo-memory-scan-')) {
          calls.scan.push(req)
          yield { type: 'text-delta', text: JSON.stringify({ findings: [] }) }
          if (scanUsage) yield { type: 'usage', usage: scanUsage }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (sid.startsWith('tluo-memory-tidy-')) {
          calls.tidy.push(req)
          yield* tidyStream(req)
          return
        }
        throw new Error('unexpected llm call ' + sid)
      },
    },
    agents: {
      get(id) { return agents.get(id) },
      async create(opts) {
        created.push(opts.sessionId)
        const events = []
        const session = {
          header: { id: opts.sessionId, cwd: 'D:\\open', origin: 'subagent' },
          get seq() { return events.length },
          snapshotEvents(after = 0) { return events.filter((e) => e.seq > after) },
          append(type, data) {
            const ev = { seq: events.length + 1, type, data }
            events.push(ev)
            return ev
          },
        }
        const agent = {
          session,
          status: 'idle',
          followup(msg) {
            followups.push(msg)
            session.append('user/message', msg)
            if (coreHang) {
              agent.status = 'running'
              return
            }
            queueMicrotask(async () => {
              try {
                const report = registered.get('memory_report')
                if (report && typeof report.execute === 'function') await report.execute({ summary: 'fixture report', skipped: '' })
                session.append('assistant/message', { message: { content: [{ type: 'text', text: 'done' }] }, ...(assistantUsage ? { usage: assistantUsage } : {}) })
                session.append('turn/end', { reason: { kind: 'completed' } })
                agent.status = 'idle'
              } catch (err) {
                warnings.push('fixture followup error ' + (err?.stack || err))
                session.append('turn/end', { reason: { kind: 'error', error: { message: String(err?.message || err) } } })
                agent.status = 'idle'
              }
            })
          },
          cancel() { agent.status = 'idle' },
        }
        await opts.setup({
          systemPrompt: { section() {}, getSectionOrder() { return 10 } },
          tools: { restrict() {}, guard() {}, register(spec) { registered.set(spec.name, spec) } },
        }, agent)
        agents.set(opts.sessionId, agent)
        return { agent, async dispose() { agents.delete(opts.sessionId) } }
      },
    },
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionQuery') return { async listSessions() { return sessionRows } }
      if (name === 'agentPresets') return { async mount() {} }
      return undefined
    },
    sessions: {
      get(sid) { return liveSessions[sid] },
    },
  }
  return { ctx, calls, warnings, created, followups }
}

function schedConfig(extra = {}) {
  return {
    s2Enabled: true,
    mode: 'default',
    llmProvider: 'fake',
    llmModel: 'm',
    preferLowestReasoning: false,
    auditEnabled: false,
    s2RunTimeoutMs: 60000,
    s2TaskStallMs: 600000,
    s2TidyBatchSize: 5,
    s2ScanBatchSize: 3,
    auditTimeoutMs: 600000,
    s2ResidentBudgetTokens: 100,
    s2BacklogDays: 7,
    ...extra,
  }
}

function liveSessionEvents(longText = 'hello') {
  return [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: longText }] } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'reply' }] } } },
    { seq: 4, type: 'turn/end', data: { reason: { kind: 'stop' } } },
  ]
}

function withFastTimers(fn) {
  const real = globalThis.setTimeout
  globalThis.setTimeout = (cb, ms, ...args) => {
    let delay = ms
    // Keep the scheduler's 60s outer timeout short without racing the
    // fixture's real async work; 40ms occasionally expired before tidy began
    // under load, while every assertion here still finishes quickly at 500ms.
    if (ms === 60000) delay = 500
    else if (ms === 250) delay = 5
    return real(cb, delay, ...args)
  }
  return Promise.resolve().then(fn).finally(() => { globalThis.setTimeout = real })
}

await t('P1#6 scheduler watermark: only consumed sessions get lastRevision (overflowed/truncated not marked)', async () => {
  const { store } = makeStore()
  const big = 'x'.repeat(3000)
  const live = {
    s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents(big) },
    s2: { header: { id: 's2', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents(big) },
    s3: { header: { id: 's3', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents(big) },
  }
  const fx = makeSchedulerFixture({ tidyStream: constStream({ ops: [] }), sessionIds: ['s1', 's2', 's3'], liveSessions: live })
  const config = schedConfig({
    // Material caps: each session clamps to 2000 chars, total 4000 => s2 overflows.
    's2MaterialPerSessionChars': 2000,
    's2MaterialMaxChars': 4000,
  })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config, defineTool: (spec) => spec })
  try {
    const r = await scheduler.slots.get('timer').submit({
      scope: 'timer', cwd: 'D:\\open', sessionIds: ['s1', 's2', 's3'],
      revisions: { s1: 'r1', s2: 'r2', s3: 'r3' },
    })
    assert.equal(r.status, 'completed', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(store.getProgress('s1').lastRevision, 'r1', 'fully included session gets watermark')
    assert.notEqual(store.getProgress('s2')?.lastRevision, 'r2', 'overflowed session must NOT be marked')
    assert.notEqual(store.getProgress('s3')?.lastRevision, 'r3', 'unvisited session must NOT be marked')
  } finally {
    await scheduler.disposeAll()
  }
})

await t('token guard: manually triggered backlog with oversized fixed material still builds a prompt within budget', async () => {
  const { store } = makeStore()
  for (let i = 0; i < 12; i++) {
    await store.savePin({ id: 'pbig' + i, scope: 'global', scopeKey: '', content: '规则'.repeat(400) })
  }
  const fx = makeSchedulerFixture({ tidyStream: constStream({ ops: [] }) })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config: schedConfig(), defineTool: (spec) => spec })
  try {
    const r = await scheduler.manual({ kind: 'workspace', cwd: 'D:\\open' })
    assert.equal(r.status, 'completed', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(fx.created.length, 1)
    assert.equal(fx.followups.length, 1)
    const budget = scheduler.slots.get('backlog').requestBudget
    const prompt = fx.followups[0].content[0].text
    assert.ok(prompt.length <= budget.promptChars, `prompt ${prompt.length} > ${budget.promptChars}`)
  } finally {
    await scheduler.disposeAll()
  }
})

await t('P2#12 timeout hits ONLY during tidy: run stays completed; side.tidy skipped timeout; no tidy write', async () => {
  await withFastTimers(async () => {
    const { store, tables } = makeStore()
    put(store, baseMem('m-slow', { keywords: [], domain: 'project', domainKey: 'D:\\open', updatedAt: 2000 }))
    let signalled = false
    const fx = makeSchedulerFixture({
      liveSessions: { s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') } },
      async *tidyStream(req) {
        signalled = true
        yield { type: 'text-delta', text: JSON.stringify({ ops: [{ op: 'keywords', id: 'm-slow', keywords: ['late'] }] }) }
        await new Promise(() => {})
      },
    })
    const r = await runOnce({ ctx: fx.ctx, store, config: schedConfig(), trigger: 'timer', sessionIds: ['s1'], cwd: 'D:\\open' })
    assert.equal(r.status, 'completed', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(fx.calls.tidy.length, 1)
    assert.ok(signalled)
    assert.equal(fx.calls.tidy[0].signal.aborted, true)
    assert.deepEqual(r.side.tidy, { applied: 0, total: 1, skipped: true, reason: 'timeout' })
    assert.equal(r.side.keywords, 0)
    assert.deepEqual(store.getMemory('m-slow').keywords, [], 'no tidy patch after timeout')
    const saved = Array.from(tables.runs.map.values()).at(-1)
    assert.equal(saved.status, 'completed')
    assert.deepEqual(saved.side.tidy, { applied: 0, total: 1, skipped: true, reason: 'timeout' })
    assert.equal(saved.side.keywords, 0)
  })
})

await t('P2#12 outer abort during tidy after core completed: stays completed; side.tidy skipped aborted; no write', async () => {
  await withFastTimers(async () => {
    const { store, tables } = makeStore()
    put(store, baseMem('m-slow', { keywords: [], domain: 'project', domainKey: 'D:\\open', updatedAt: 2000 }))
    const ac = new AbortController()
    const fx = makeSchedulerFixture({
      liveSessions: { s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') } },
      async *tidyStream() {
        // Deterministically cancel while the tidy model call is in flight (core is already completed).
        ac.abort(new Error('outer-cancel'))
        await new Promise(() => {})
      },
    })
    const r = await runOnce({ ctx: fx.ctx, store, config: schedConfig(), trigger: 'timer', sessionIds: ['s1'], cwd: 'D:\\open', signal: ac.signal })
    assert.equal(r.status, 'completed', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(fx.calls.tidy.length, 1)
    assert.equal(fx.calls.tidy[0].signal.aborted, true)
    assert.deepEqual(r.side.tidy, { applied: 0, total: 1, skipped: true, reason: 'aborted' })
    assert.equal(r.side.keywords, 0)
    assert.deepEqual(store.getMemory('m-slow').keywords, [])
    const saved = Array.from(tables.runs.map.values()).at(-1)
    assert.equal(saved.status, 'completed')
    assert.equal(saved.side.tidy.skipped, true)
    assert.equal(saved.side.tidy.reason, 'aborted')
  })
})

await t('tidy side exposure: failed model batch is queryable on completed run', async () => {
  await withFastTimers(async () => {
    const { store, tables } = makeStore()
    put(store, baseMem('m-bad', { keywords: [], domain: 'project', domainKey: 'D:\\open', updatedAt: 2000 }))
    const fx = makeSchedulerFixture({
      liveSessions: { s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') } },
      async *tidyStream() { throw new Error('tidy-model-parse-failed') },
    })
    const r = await runOnce({ ctx: fx.ctx, store, config: schedConfig(), trigger: 'timer', sessionIds: ['s1'], cwd: 'D:\\open' })
    assert.equal(r.status, 'completed', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(r.side.tidy.failedBatches, 1)
    assert.ok(String(r.side.tidy.error).includes('tidy-model-parse-failed'), JSON.stringify(r.side.tidy))
    assert.equal(r.side.tidy.skipped, false)
    assert.equal(r.side.tidy.applied, 0)
    const saved = Array.from(tables.runs.map.values()).at(-1)
    assert.equal(saved.side.tidy.failedBatches, 1)
    assert.ok(String(saved.side.tidy.error).includes('tidy-model-parse-failed'))
    assert.deepEqual(store.getMemory('m-bad').keywords, [])
  })
})

await t('P2#12 outer abort before core completes: status skipped, no tidy call, no watermark, side.tidy aborted', async () => {
  await withFastTimers(async () => {
    const { store, tables } = makeStore()
    put(store, baseMem('m-slow', { keywords: [], domain: 'project', domainKey: 'D:\\open' }))
    const fx = makeSchedulerFixture({ coreHang: true, tidyStream: async function* () { throw new Error('tidy must not run') } })
    const ac = new AbortController()
    globalThis.setTimeout(() => ac.abort(new Error('outer-cancel-core')), 10)
    // makeScheduler accepts explicit revisions so we can assert no watermark on incomplete core.
    const scheduler = makeScheduler({ ctx: fx.ctx, store, config: schedConfig(), defineTool: (spec) => spec })
    let r
    try {
      r = await scheduler.slots.get('timer').submit({
        scope: 'timer', cwd: 'D:\\open', sessionIds: ['s1'], revisions: { s1: 'r1' }, signal: ac.signal,
      })
    } finally {
      await scheduler.disposeAll()
    }
    assert.equal(r.status, 'skipped', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(fx.calls.tidy.length, 0, 'tidy never runs when core did not complete')
    assert.deepEqual(r.side.tidy, { applied: 0, total: 0, skipped: true, reason: 'aborted' })
    assert.equal(r.side.keywords, 0)
    assert.notEqual(store.getProgress('s1')?.lastRevision, 'r1')
    assert.deepEqual(store.getMemory('m-slow').keywords, [])
    const saved = Array.from(tables.runs.map.values()).at(-1)
    assert.equal(saved.status, 'skipped')
    assert.equal(saved.side.tidy.skipped, true)
  })
})

await t('P2#12 timeout before core completes: status interrupted (resumable), no tidy, side.tidy skipped timeout', async () => {
  await withFastTimers(async () => {
    const { store, tables } = makeStore()
    put(store, baseMem('m-slow', { keywords: [], domain: 'project', domainKey: 'D:\\open' }))
    const fx = makeSchedulerFixture({ coreHang: true, tidyStream: async function* () { throw new Error('tidy must not run') } })
    const ac = new AbortController()
    const scheduler = makeScheduler({ ctx: fx.ctx, store, config: schedConfig(), defineTool: (spec) => spec })
    let r
    try {
      r = await scheduler.slots.get('timer').submit({
        scope: 'timer', cwd: 'D:\\open', sessionIds: ['s1'], revisions: { s1: 'r1' }, signal: ac.signal,
      })
    } finally {
      await scheduler.disposeAll()
    }
    assert.equal(r.status, 'interrupted', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(fx.calls.tidy.length, 0)
    assert.deepEqual(r.side.tidy, { applied: 0, total: 0, skipped: true, reason: 'timeout' })
    assert.notEqual(store.getProgress('s1')?.lastRevision, 'r1')
    const saved = Array.from(tables.runs.map.values()).at(-1)
    assert.equal(saved.status, 'interrupted')
    assert.equal(saved.side.tidy.reason, 'timeout')
  })
})

// ── P2#14 empty successful sessions vs query failure ─────────────────────────
await t('P2#14 pickSessions/collectWorkspaces: genuine empty successful list has no error, failure does', async () => {
  const emptySessionsCtx = { sessions: { list: () => [] } }
  const sink = { lastCollectError: null }
  const ws = await collectWorkspaces(emptySessionsCtx, sink)
  assert.deepEqual(ws, [])
  assert.equal(sink.lastCollectError, null, 'empty successful list is not "session list unavailable"')
  const rEmpty = await pickSessions({ ctx: emptySessionsCtx, config: {}, cwd: 'D:\\p' })
  assert.deepEqual(rEmpty, { list: [], done: true, nextCursor: null, batch: null, error: null })

  const failSink = { lastCollectError: null }
  const failCtx = { sessions: { list: () => { throw new Error('LIST_DOWN') } } }
  const wsFail = await collectWorkspaces(failCtx, failSink)
  assert.deepEqual(wsFail, [])
  assert.ok(String(failSink.lastCollectError).includes('LIST_DOWN'), failSink.lastCollectError)
  const rFail = await pickSessions({ ctx: failCtx, config: {}, cwd: 'D:\\p' })
  assert.deepEqual(rFail.list, [])
  assert.ok(String(rFail.error).includes('LIST_DOWN'), rFail.error)

  const qEmpty = await querySessionRows({ get: (n) => (n === 'sessionQuery' ? { listSessions: async () => [] } : undefined) })
  assert.equal(qEmpty.ok, true)
  assert.deepEqual(qEmpty.rows, [])
  const qFail = await querySessionRows({ get: (n) => (n === 'sessionQuery' ? { listSessions: async () => { throw new Error('Q_FAIL') } } : undefined) })
  assert.equal(qFail.ok, false)
  assert.ok(String(qFail.error).includes('Q_FAIL'))
  const missing = await pickSessions({ ctx: {}, config: {}, cwd: 'D:\\p' })
  assert.ok(missing.error, 'missing query API still reports unavailable')
})

// ── P3 normalizePath platform case handling ─────────────────────────────────
await t('P3 normalizePath: case normalization only on Windows; trailing separators trimmed', async () => {
  assert.equal(normalizePath(''), '')
  if (process.platform === 'win32') {
    assert.equal(normalizePath('D:\\Proj\\Sub\\'), 'd:\\proj\\sub')
    assert.equal(normalizePath('D:\\Proj\\Sub'), 'd:\\proj\\sub')
  } else {
    assert.equal(normalizePath('/Users/Alice/Proj/'), '/Users/Alice/Proj')
    assert.equal(normalizePath('/Users/Alice/Proj'), '/Users/Alice/Proj')
  }
})

// ── Review regressions (2026-12-20 01:36): ensure failure, backlog submit result, manual collect errors ──
await t('review#1 ensure() failure uses fresh run state: not completed, timer cursor/whole-scan time not advanced', async () => {
  const { store } = makeStore()
  const live = {
    s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') },
    s2: { header: { id: 's2', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') },
  }
  const fx = makeSchedulerFixture({ sessionIds: ['s1', 's2'], liveSessions: live })
  const config = schedConfig({ auditEnabled: false, 's2MaxSessionsPerRun': 1, 's2FullScanIntervalMs': 600000 })
  store.setS2State({ lastFullScanAt: 0, lastScanCursor: null, lastCollectError: null })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config, defineTool: (spec) => spec })
  try {
    const r1 = await scheduler.tickTimer()
    assert.equal(r1.status, 'completed', JSON.stringify({ detail: r1.detail, warnings: fx.warnings }))
    assert.deepEqual(r1.batch, { index: 1, total: 2 }, 'first automatic timer page is batch 1 of 2')
    const run1 = [...store.runs.entries()].map(([, run]) => run).find((run) => run.id === r1.runId)
    assert.deepEqual(run1.batch, { index: 1, total: 2 }, 'batch metadata is persisted on startRun')
    const after1 = store.getS2State()
    assert.ok(after1.lastScanCursor, 'first page persisted a cursor to s1')
    assert.equal(after1.lastScanCursor.includes('s1'), true, after1.lastScanCursor)
    assert.equal(after1.lastFullScanAt, 0, 'first page was not a whole-circle completion')
    // Drop the resident handle so the next run must call ensure() -> agents.create, which now fails.
    await scheduler.slots.get('timer').dispose()
    fx.ctx.agents.create = async () => { throw new Error('ensure boom') }
    const r2 = await scheduler.tickTimer()
    assert.notEqual(r2.status, 'completed', 'ensure failure must never inherit previous completed report')
    assert.equal(r2.status, 'failed')
    assert.deepEqual(r2.batch, { index: 2, total: 2 }, 'the failed retry still carries the batch it attempted')
    assert.ok(String(r2.detail).includes('ensure boom'), r2.detail)
    const after2 = store.getS2State()
    assert.equal(after2.lastScanCursor, after1.lastScanCursor, 'failed ensure must not advance timer cursor')
    assert.equal(after2.lastFullScanAt, 0, 'failed ensure must not mark whole-circle completion')
    const failedRun = [...store.runs.entries()].map(([, run]) => run).find((run) => run.id === r2.runId)
    assert.deepEqual(failedRun.batch, { index: 2, total: 2 }, 'failed attempt keeps its batch snapshot separate from the last successful batch')
  } finally {
    await scheduler.disposeAll()
  }
})

await t('review#2 tickBacklog: only completed advances/clears; skipped preserves; failed writes error; empty hot clears stale', async () => {
  const seedCandidate = (store) => {
    store.candidates.put('c1', { stage: 'pending', cwd: 'D:\\open', createdAt: 1 })
  }
  const cfg = schedConfig({ 's2BacklogCooldownMs': 1, 's2BacklogThreshold': 1, auditEnabled: false })

  // (a) skipped submit: neither timestamp nor stale error changed
  {
    const { store } = makeStore()
    seedCandidate(store)
    store.setS2State({ lastBacklogScanAt: 111, lastCollectError: 'old-err' })
    const fx = makeSchedulerFixture({ sessionIds: ['s1'], liveSessions: { s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') } } })
    const scheduler = makeScheduler({ ctx: fx.ctx, store, config: cfg, defineTool: (spec) => spec })
    scheduler.slots.get('backlog').pendingKeys.add('backlog:backlog:D:\\open')
    try {
      const r = await scheduler.tickBacklog()
      assert.equal(r.status, 'skipped')
      const st = store.getS2State()
      assert.equal(st.lastBacklogScanAt, 111, 'skipped must not advance lastBacklogScanAt')
      assert.equal(st.lastCollectError, 'old-err', 'skipped must not clear stale error')
    } finally {
      await scheduler.disposeAll()
    }
  }

  // (b) failed run: timestamp preserved, predicate error written, not cleared
  {
    const { store } = makeStore()
    seedCandidate(store)
    store.setS2State({ lastBacklogScanAt: 222, lastCollectError: 'old-err' })
    const fx = makeSchedulerFixture({ sessionIds: ['s1'], liveSessions: { s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') } } })
    fx.ctx.agents.create = async () => { throw new Error('backlog ensure boom') }
    const scheduler = makeScheduler({ ctx: fx.ctx, store, config: cfg, defineTool: (spec) => spec })
    try {
      const r = await scheduler.tickBacklog()
      assert.equal(r.status, 'failed')
      const st = store.getS2State()
      assert.equal(st.lastBacklogScanAt, 222, 'failed run must not advance lastBacklogScanAt')
      assert.ok(String(st.lastCollectError).includes('backlog ensure boom'), String(st.lastCollectError))
    } finally {
      await scheduler.disposeAll()
    }
  }

  // (c) completed run: advances and clears persisted error
  {
    const { store } = makeStore()
    seedCandidate(store)
    store.setS2State({ lastBacklogScanAt: 0, lastCollectError: 'old-err' })
    const fx = makeSchedulerFixture({ sessionIds: ['s1'], liveSessions: { s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') } } })
    const scheduler = makeScheduler({ ctx: fx.ctx, store, config: cfg, defineTool: (spec) => spec })
    try {
      const r = await scheduler.tickBacklog()
      assert.equal(r.status, 'completed', JSON.stringify({ detail: r?.detail, warnings: fx.warnings }))
      const st = store.getS2State()
      assert.ok(st.lastBacklogScanAt > 0, 'completed advances lastBacklogScanAt')
      assert.equal(st.lastCollectError, null, 'completed clears stale error')
    } finally {
      await scheduler.disposeAll()
    }
  }

  // (d) genuinely no hot workspace: stale collect error cleared, timestamp advanced
  {
    const { store } = makeStore()
    store.setS2State({ lastBacklogScanAt: 333, lastCollectError: 'stale-error' })
    const fx = makeSchedulerFixture()
    const scheduler = makeScheduler({ ctx: fx.ctx, store, config: cfg, defineTool: (spec) => spec })
    try {
      const r = await scheduler.tickBacklog()
      assert.equal(r, null)
      const st = store.getS2State()
      assert.ok(st.lastBacklogScanAt > 333)
      assert.equal(st.lastCollectError, null)
    } finally {
      await scheduler.disposeAll()
    }
  }
})

await t('review#3 manual() collection failure does not submit empty task or advance full-scan time', async () => {
  const { store, tables } = makeStore()
  const fx = makeSchedulerFixture({ sessionIds: ['s1'] })
  const origGet = fx.ctx.get.bind(fx.ctx)
  fx.ctx.get = (name) => (name === 'sessionQuery'
    ? { async listSessions() { throw new Error('LIST_DOWN') } }
    : origGet(name))
  store.setS2State({ lastFullScanAt: 0, lastScanCursor: null, lastCollectError: null })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config: schedConfig(), defineTool: (spec) => spec })
  try {
    const all = await scheduler.manual({ kind: 'all' })
    assert.equal(all.status, 'skipped')
    assert.ok(String(all.error).includes('LIST_DOWN'), all.error)
    const ws = await scheduler.manual({ kind: 'workspace', cwd: 'D:\\open' })
    assert.equal(ws.status, 'skipped')
    assert.ok(String(ws.error).includes('LIST_DOWN'), ws.error)
    assert.equal(tables.runs.size, 0, 'no run row for collection failure')
    const st = store.getS2State()
    assert.equal(st.lastFullScanAt, 0, 'collection failure must not mark manual:all as whole-circle completed')
    assert.equal(st.lastScanCursor, null)
  } finally {
    await scheduler.disposeAll()
  }
})

await t('review#3 whole-circle completion rejects manual:all with empty sessionIds; valid all still completes', async () => {
  // Successful run but empty sessionIds must not advance lastFullScanAt.
  {
    const { store } = makeStore()
    const fx = makeSchedulerFixture({ sessionIds: [] })
    store.setS2State({ lastFullScanAt: 0, lastScanCursor: null, lastCollectError: null })
    const r = await runOnce({ ctx: fx.ctx, store, config: schedConfig(), trigger: 'timer', scope: 'manual:all', sessionIds: [] })
    assert.equal(r.status, 'completed', JSON.stringify({ detail: r.detail, warnings: fx.warnings }))
    assert.equal(store.getS2State().lastFullScanAt, 0, 'empty sessionIds is not an accepted whole-circle completion')
  }
  // Valid manual all with a live session does complete and advances.
  {
    const { store } = makeStore()
    const fx = makeSchedulerFixture({
      sessionIds: ['s1'],
      liveSessions: { s1: { header: { id: 's1', cwd: 'D:\\open', origin: 'user' }, snapshotEvents: () => liveSessionEvents('short') } },
    })
    store.setS2State({ lastFullScanAt: 0, lastScanCursor: null, lastCollectError: null })
    const scheduler = makeScheduler({ ctx: fx.ctx, store, config: schedConfig(), defineTool: (spec) => spec })
    try {
      const r = await scheduler.manual({ kind: 'all' })
      assert.equal(r.status, 'completed', JSON.stringify({ detail: r?.detail, warnings: fx.warnings }))
      assert.ok(store.getS2State().lastFullScanAt > 0, 'valid manual:all advances lastFullScanAt')
    } finally {
      await scheduler.disposeAll()
    }
  }
})

await t('review#3 trigger() reflects collection failure: accepted=false, skipped, no submission/no timestamp', async () => {
  const { store, tables } = makeStore()
  const fx = makeSchedulerFixture({ sessionIds: ['s1'] })
  const origGet = fx.ctx.get.bind(fx.ctx)
  fx.ctx.get = (name) => (name === 'sessionQuery'
    ? { async listSessions() { throw new Error('TRIGGER_LIST_DOWN') } }
    : origGet(name))
  store.setS2State({ lastFullScanAt: 0, lastScanCursor: null, lastCollectError: null })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config: schedConfig(), defineTool: (spec) => spec })
  try {
    const res = await scheduler.trigger({ scope: 'all', cwd: '' })
    assert.equal(res.accepted, false, JSON.stringify(res))
    assert.equal(res.status, 'skipped')
    assert.ok(String(res.detail).includes('TRIGGER_LIST_DOWN'), res.detail)
    assert.equal(tables.runs.size, 0, 'trigger must not enqueue a run on collection failure')
    assert.equal(store.getS2State().lastFullScanAt, 0)
    assert.equal(store.getS2State().lastScanCursor, null)
  } finally {
    await scheduler.disposeAll()
  }
})

await t('P2#14 full ctx never falls back to live-only sessions when sessionQuery is unavailable', async () => {
  let liveCalls = 0
  const sessions = { list: () => { liveCalls++; return [{ id: 'live-only', header: { id: 'live-only', cwd: 'D:\\p' } }] } }
  for (const get of [
    () => { throw new Error('GET_DOWN') },
    () => undefined,
    () => ({ listSessions: 'not-a-function' }),
    () => ({ listSessions: async () => { throw new Error('QUERY_DOWN') } }),
    () => ({ listSessions: async () => ({ rows: [] }) }),
  ]) {
    const r = await querySessionRows({ get, sessions })
    assert.equal(r.ok, false, JSON.stringify(r))
    assert.equal(liveCalls, 0, 'a live-only list must not mask an unavailable unified session query')
  }
  // 只有连平台 get 都没有的精简上下文才允许用活会话列表。
  const fallback = await querySessionRows({ sessions })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.source, 'sessions')
  assert.equal(fallback.rows.length, 1)
  assert.equal(liveCalls, 1)
})

await t('usage guard: an already reported task stays completed, but overspend pauses future work and backs off', async () => {
  const { store } = makeStore()
  const fx = makeSchedulerFixture({
    tidyStream: constStream({ ops: [] }),
    assistantUsage: { inputTokens: 800000, outputTokens: 200000, cacheReadTokens: 0, totalTokens: 1000000 },
  })
  const config = schedConfig({ s2AgentMaxOutputTokens: 32000 })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config, defineTool: (spec) => spec })
  try {
    const first = await scheduler.tickTimer()
    // memory_report 的台账 phase=reported 是终态事实，报告后才发现超支不能把运行降级；
    // 但超支原因和自动退避必须保留（旧测试在 B4 前断言 failed，B4 第一版改成 interrupted 后卡死）。
    assert.equal(first.status, 'completed', JSON.stringify({ detail: first?.detail, usage: first?.usage }))
    assert.equal(first.status, 'completed')
    assert.match(String(first.detail), /usage guard paused/)
    assert.equal(first.usage.tokens, 1000000)
    assert.equal(first.usage.calls, 1)
    const slot = scheduler.slots.get('timer')
    assert.equal(slot.requestBudget.window, 32768)
    assert.equal(slot.requestBudget.maxOutput, 6553, 'requested 32000 output must fit the model window')
    assert.equal(fx.created.length, 1, 'one fresh session for the first task')
    assert.equal(store.getS2State().usageGuard.paused, true)
    assert.equal(store.getS2State().usageGuard.scope, 'day')
    assert.equal(store.getS2State().autoBackoff.timer.failures, 1)
    assert.ok(store.getS2State().autoBackoff.timer.nextRetryAt > Date.now())
    const second = await scheduler.tickTimer()
    assert.equal(second.status, 'skipped')
    assert.match(String(second.detail), /auto backoff/)
    assert.equal(fx.created.length, 1, 'backoff prevents creating another model session')
    assert.equal(scheduler.usageSnapshot().tokens, 1000000)
    assert.equal(scheduler.usageSnapshot().paused, true)
    // A normal task disposes its session, so a later task gets a different id.
    const okFx = makeSchedulerFixture({ tidyStream: constStream({ ops: [] }) })
    const okStore = makeStore().store
    const okScheduler = makeScheduler({ ctx: okFx.ctx, store: okStore, config: schedConfig(), defineTool: (spec) => spec })
    try {
      await okStore.setS2State({
        autoBackoff: { timer: { failures: 2, nextRetryAt: 0, circuitOpenUntil: 0, lastError: 'older failure', lastFailedAt: 1 } },
      })
      const a = await okScheduler.tickTimer()
      assert.equal(a.status, 'completed')
      assert.equal(okStore.getS2State().autoBackoff.timer.failures, 0, 'a successful automatic run clears the backoff')
      await okStore.setS2State({ lastFullScanAt: 0 })
      const b = await okScheduler.tickTimer()
      assert.equal(b.status, 'completed')
      assert.equal(okFx.created.length, 2)
      assert.notEqual(okFx.created[0], okFx.created[1])
    } finally {
      await okScheduler.disposeAll()
    }
  } finally {
    await scheduler.disposeAll()
  }
})

await t('usage guard: anomaly pause stops manual and auxiliary calls before another request; owner ack resumes', async () => {
  const { store } = makeStore()
  const config = schedConfig()
  const { ctx, calls } = fakeLlmCtx(constStream({ ok: true }))
  initUsage(ctx, { store, config })
  const now = Date.now()
  await store.planUsage({ day: localDayKey(now), month: localDayKey(now).slice(0, 7), role: 'idle', kind: 'audit', tokens: 10000, calls: 1, now })
  await store.recordUsage({ day: localDayKey(now), month: localDayKey(now).slice(0, 7), role: 'idle', kind: 'audit', usage: { totalTokens: 1000000, inputTokens: 700000, outputTokens: 300000 }, now })
  await store.pauseUsageGuard({
    paused: true, code: 'usage-deviation', scope: 'day', reason: 'spending far above forecast',
    day: localDayKey(now), month: localDayKey(now).slice(0, 7), at: now, actualTokens: 1000000, plannedTokens: 10000,
  })
  await assert.rejects(
    completeJson({ ctx, provider: 'fake', model: 'm', system: 's', user: 'u', timeoutMs: 600000 }),
    (err) => err?.code === 'TLUO_USAGE_PAUSED',
  )
  assert.equal(calls.length, 0, 'paused guard must stop the request before llm.stream')
  const pendingMeter = { role: 'timer', calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, plannedTokens: 1, exceeded: null }
  await sampleAgentUsage(ctx, pendingMeter, { snapshotEvents() { throw new Error('paused task must stop before reading session usage') } }, 0, {})
  assert.match(String(pendingMeter.exceeded), /usage guard paused|spending far above forecast/, 'a paused guard also stops a task with no new usage event')
  const counted = normalizeUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 })
  assert.equal(counted.totalTokens, 190, 'when upstream omits totalTokens, cache writes count too')
  assert.equal(normalizeUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, totalTokens: 150 }).totalTokens, 150, 'an authoritative upstream total is preserved')
  const fx = makeSchedulerFixture({ tidyStream: constStream({ ops: [] }) })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config, defineTool: (spec) => spec })
  try {
    const r = await scheduler.manual({ kind: 'workspace', cwd: 'D:\\open' })
    assert.equal(r.status, 'skipped')
    assert.match(String(r.detail), /usage guard paused/)
    assert.equal(fx.created.length, 0, 'manual runs also respect the stop')
    const ack = await store.ackUsageGuard(now + 1000)
    assert.equal(ack.paused, false)
    assert.equal(ack.acknowledgedAt, now + 1000)
    assert.equal(store.getS2State().usage.forecast.day.tokens >= store.getS2State().usage.total.tokens, true)
  } finally {
    await scheduler.disposeAll()
  }
})

await t('token guard: usage emitted before a stream error is still reported', async () => {
  let observed = 0
  const ctx = {
    llm: {
      async *stream() {
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 23, totalTokens: 123 } }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'E_FAIL', message: 'upstream failed after charging' } } }
      },
    },
  }
  await assert.rejects(
    completeJson({ ctx, provider: 'fake', model: 'm', system: 's', user: 'u', onUsage: (u) => { observed = u.totalTokens } }),
    /upstream failed after charging/,
  )
  assert.equal(observed, 123, 'failed model calls must still contribute their reported usage')
})

await t('usage detail: every tool call and compaction summary is attributed by stage and counted in day/month ledgers', async () => {
  const { store } = makeStore()
  const config = schedConfig()
  const { ctx } = fakeLlmCtx(constStream({ ok: true }))
  initUsage(ctx, { store, config })
  const now = Date.now()
  await store.planUsage({
    day: localDayKey(now),
    month: localDayKey(now).slice(0, 7),
    role: 'timer', kind: 'agent', tokens: 1000000, calls: 10, now,
  })
  const events = [
    {
      seq: 1, type: 'assistant/message',
      data: {
        message: { content: [{ type: 'tool-call', id: 'c1', name: 'memory_search', arguments: '{}' }] },
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 },
      },
    },
    {
      seq: 2, type: 'compaction/summary',
      data: { usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 7 } },
    },
    {
      seq: 3, type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'tool-call', id: 'c2', name: 'memory_search', arguments: '{}' },
            { type: 'tool-call', id: 'c3', name: 'memory_get', arguments: '{}' },
          ],
        },
        usage: { totalTokens: 80, inputTokens: 40, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 10 },
      },
    },
  ]
  const session = { snapshotEvents() { return events } }
  const meter = beginTask(ctx, { role: 'timer' })
  const seen = {}
  await sampleAgentUsage(ctx, meter, session, 0, seen)
  assert.deepEqual(meterUsage(meter), {
    calls: 3, tokens: 342, inputTokens: 190, outputTokens: 50, cacheReadTokens: 45, cacheWriteTokens: 57,
    byKind: {
      'tool:memory_search': { calls: 1, tokens: 190, inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 },
      compact: { calls: 1, tokens: 72, inputTokens: 50, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 7 },
      'tool:memory_get+memory_search': { calls: 1, tokens: 80, inputTokens: 40, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 10 },
    },
  }, 'the task meter must preserve the actual tool and summary attribution')
  const usage = store.getS2State().usage
  assert.equal(usage.total.tokens, 342)
  assert.equal(usage.total.cacheWriteTokens, 57)
  assert.equal(usage.monthTotal.tokens, 342)
  assert.equal(usage.byKind.compact.tokens, 72)
  assert.equal(usage.byKind['tool:memory_search'].cacheReadTokens, 30)
  assert.equal(usage.monthByKind['tool:memory_get+memory_search'].tokens, 80)
  await sampleAgentUsage(ctx, meter, session, 0, seen)
  assert.equal(meter.calls, 3, 'sampling the same events again must not charge twice')
  assert.equal(store.getS2State().usage.total.tokens, 342)
  // 新一天只重置日维度；同月仍保留月维度累计。若恰好跨月，则月维度应重新起账。
  const tomorrow = now + 24 * 60 * 60 * 1000
  const tomorrowDay = localDayKey(tomorrow)
  await store.recordUsage({
    day: tomorrowDay, month: tomorrowDay.slice(0, 7), role: 'timer', kind: 'compact',
    usage: { inputTokens: 3, outputTokens: 2 }, now: tomorrow,
  })
  const rotated = store.getS2State().usage
  assert.equal(rotated.day, tomorrowDay)
  assert.equal(rotated.total.calls, 1)
  assert.equal(rotated.total.tokens, 5)
  assert.equal(rotated.byKind.compact.tokens, 5)
  assert.equal(Object.keys(rotated.byKind).length, 1, 'the daily stage breakdown rotates with the day')
  assert.equal(rotated.monthByKind.compact.tokens, tomorrowDay.slice(0, 7) === usage.month ? 77 : 5)
})

await t('usage guard: owner panel confirmation resumes and submits, while tool and auto triggers stay blocked', async () => {
  const { store } = makeStore()
  const config = schedConfig()
  const fx = makeSchedulerFixture({ tidyStream: constStream({ ops: [] }) })
  const now = Date.now()
  await store.planUsage({ day: localDayKey(now), month: localDayKey(now).slice(0, 7), role: 'idle', kind: 'audit', tokens: 10000, calls: 1, now })
  await store.recordUsage({ day: localDayKey(now), month: localDayKey(now).slice(0, 7), role: 'idle', kind: 'audit', usage: { totalTokens: 1000000, inputTokens: 700000, outputTokens: 300000 }, now })
  await store.pauseUsageGuard({
    paused: true, code: 'usage-deviation', scope: 'day', reason: 'spending far above forecast',
    day: localDayKey(now), month: localDayKey(now).slice(0, 7), at: now, actualTokens: 1000000, plannedTokens: 10000,
  })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config, defineTool: (spec) => spec })
  const maintenance = createMaintenanceApi({ ctx: fx.ctx, store, config, runner: scheduler })
  try {
    const auto = await maintenance.trigger({ scope: 'workspace', cwd: 'D:\\open', source: 'auto' })
    assert.equal(auto.accepted, false)
    assert.match(String(auto.detail), /usage guard paused/)
    const tool = await maintenance.trigger({ scope: 'workspace', cwd: 'D:\\open', source: 'tool' })
    assert.equal(tool.accepted, false)
    assert.match(String(tool.detail), /usage guard paused/)
    assert.equal(store.getS2State().usageGuard.paused, true, 'auto/tool requests never acknowledge the guard')
    assert.equal(fx.created.length, 0)

    const owner = await maintenance.trigger({ scope: 'workspace', cwd: 'D:\\open', source: 'owner' })
    assert.equal(owner.accepted, true)
    assert.equal(owner.status, 'queued')
    const guard = store.getS2State().usageGuard
    assert.equal(guard.paused, false, 'the owner confirm dialog is the acknowledgement')
    assert.equal(guard.acknowledgedAt >= now, true)
    assert.equal(store.getS2State().usage.forecast.day.tokens >= store.getS2State().usage.total.tokens, true,
      'acknowledging raises the baseline so this manual run is not immediately paused again')
  } finally {
    await scheduler.disposeAll()
  }
})

await t('usage guard: scan spending can pause and abort before the main agent receives a prompt', async () => {
  const { store } = makeStore()
  put(store, baseMem('mem-scan-budget'))
  const fx = makeSchedulerFixture({
    tidyStream: constStream({ ops: [] }),
    scanUsage: { inputTokens: 800000, outputTokens: 200000, totalTokens: 1000000 },
  })
  const config = schedConfig({ auditEnabled: true })
  const scheduler = makeScheduler({ ctx: fx.ctx, store, config, defineTool: (spec) => spec })
  try {
    const r = await scheduler.tickTimer()
    assert.equal(r.status, 'interrupted')
    assert.match(String(r.detail), /usage guard paused/)
    assert.equal(r.usage.tokens, 1000000)
    assert.equal(r.usage.calls, 1)
    assert.equal(fx.calls.scan.length, 1)
    assert.equal(fx.followups.length, 0, 'no main-agent request after the scan tripped the spending guard')
    assert.equal(store.getS2State().autoBackoff.timer.failures, 1)
    const budget = dynamicRequestBudget(32768, 32000)
    assert.equal(budget.maxOutput, 6553)
    assert.equal(budget.availableInput, 8194)
    assert.equal(budget.promptChars, 9832)
    const maintenance = createMaintenanceApi({
      ctx: {}, store, config,
      runner: { trigger: async () => ({ accepted: false, status: 'blocked', detail: 'usage guard paused' }) },
    })
    const blocked = await maintenance.trigger({ scope: 'all' })
    assert.equal(blocked.accepted, false, 'a budget-blocked trigger is not an accepted job')
  } finally {
    await scheduler.disposeAll()
  }
})

await t('usage history: duties are recorded by role, persist across day/month rollover, and legacy S1 is recovered from byKind', async () => {
  const { store } = makeStore()
  const at = (y, m, d) => new Date(y, m - 1, d, 12).getTime()
  const t1 = at(2026, 12, 24)
  const t2 = at(2026, 12, 25)
  const t3 = at(2027, 1, 1)
  const d1 = localDayKey(t1)
  const d2 = localDayKey(t2)
  const d3 = localDayKey(t3)
  assert.equal(d1, '2026-12-24')
  assert.equal(d2, '2026-12-25')
  assert.equal(d3, '2027-01-01')

  await store.planUsage({ day: d1, month: '2026-12', role: 'idle', kind: 's1.audit', tokens: 900, calls: 1, now: t1 })
  await store.recordUsage({ day: d1, month: '2026-12', role: 'idle', kind: 's1.audit', usage: { totalTokens: 1200, inputTokens: 900, outputTokens: 300 }, now: t1 })
  await store.recordUsage({ day: d1, month: '2026-12', role: 'idle', kind: 'scan', usage: { totalTokens: 300, inputTokens: 300 }, now: t1 })
  await store.recordUsage({ day: d1, month: '2026-12', role: 'mystery', kind: 'probe', usage: { totalTokens: 50 }, now: t1 })
  assert.equal(store.getS2State().usage.byDuty.s1.tokens, 1200, 'kind s1.* belongs to S1 even when an old caller passes role idle')
  assert.equal(store.getS2State().usage.byDuty.idle.tokens, 300)
  assert.equal(store.getS2State().usage.byDuty.other.tokens, 50)

  await store.planUsage({ day: d2, month: '2026-12', role: 'timer', kind: 'tidy', tokens: 1700, calls: 2, now: t2 })
  await store.recordUsage({ day: d2, month: '2026-12', role: 's1', kind: 's1.verify', usage: { totalTokens: 700, inputTokens: 700 }, now: t2 })
  await store.recordUsage({ day: d2, month: '2026-12', role: 'backlog', kind: 'scan', usage: { totalTokens: 200, inputTokens: 200 }, now: t2 })
  const day2 = usageSummary(store.getS2State(), {}, t2)
  assert.equal(day2.day, d2)
  assert.equal(day2.byDuty.s1.tokens, 700)
  assert.equal(day2.byDuty.backlog.tokens, 200)
  assert.equal(day2.byDuty.idle.tokens, 0)
  assert.equal(day2.byDuty.timer.tokens, 0)
  assert.equal(day2.history[d1].total.tokens, 1550)
  assert.equal(day2.history[d1].total.calls, 3)
  assert.equal(day2.history[d1].byDuty.s1.tokens, 1200)
  assert.equal(day2.history[d1].byDuty.idle.tokens, 300)
  assert.equal(day2.history[d1].byDuty.other.tokens, 50)
  assert.equal(day2.history[d1].byDuty.timer.tokens, 0)
  assert.equal(day2.history[d1].byKind.scan.tokens, 300)
  assert.equal(day2.history[d2], undefined, 'today is live, never duplicated into history')

  // A new month clears the month counters but keeps older days for the chart.
  await store.recordUsage({ day: d3, month: '2027-01', role: 'timer', kind: 'scan', usage: { totalTokens: 40 }, now: t3 })
  const day3 = usageSummary(store.getS2State(), {}, t3)
  assert.equal(day3.tokens, 40)
  assert.equal(day3.monthTotal.tokens, 40)
  assert.equal(day3.planned.day.tokens, 0)
  assert.equal(day3.history[d1].total.tokens, 1550)
  assert.equal(day3.history[d2].total.tokens, 900)
  assert.equal(day3.history[d2].byDuty.timer.tokens, 0)
  assert.equal(day3.history[d2].byDuty.s1.tokens, 700)
  assert.equal(day3.history[d2].byDuty.backlog.tokens, 200)
  assert.equal(day3.byDuty.timer.tokens, 40)
  // The real host validates rows with s2StateSchema; zod strips undeclared keys.
  const persisted = s2StateSchema.parse(store.getS2State())
  assert.equal(persisted.usage.byDuty.timer.tokens, 40)
  assert.equal(persisted.usage.history[d1].total.tokens, 1550)
  assert.equal(persisted.usage.history[d1].byDuty.s1.tokens, 1200)
  assert.equal(persisted.usage.history[d2].byDuty.backlog.tokens, 200)
  const withoutHistory = s2StateSchema.parse({ ...store.getS2State(), usage: { ...store.getS2State().usage, byDuty: undefined, history: undefined } })
  assert.deepEqual(withoutHistory.usage.byDuty, {})
  assert.deepEqual(withoutHistory.usage.history, {})

  // Old persisted ledgers had only byRole/byKind and counted S1 under idle.
  const { store: legacy } = makeStore()
  await legacy.recordUsage({ day: d2, month: '2026-12', role: 'timer', kind: 'scan', usage: { totalTokens: 100 }, now: t2 })
  const s = legacy.getS2State()
  await legacy.setS2State({
    usage: {
      day: d2, month: '2026-12',
      total: { calls: 3, tokens: 900, inputTokens: 900, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      monthTotal: { calls: 3, tokens: 900, inputTokens: 900, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      byRole: { idle: { calls: 3, tokens: 900, inputTokens: 800, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      byKind: {
        's1.audit': { calls: 1, tokens: 600, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
        'scan': { calls: 2, tokens: 300, inputTokens: 300, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    },
    forecast: s.forecast,
  })
  const legacyToday = usageSummary(legacy.getS2State(), {}, t2)
  assert.equal(legacyToday.byDuty.s1.tokens, 600, 'legacy idle s1.* is shown as S1')
  assert.equal(legacyToday.byDuty.idle.tokens, 300, 'and removed from idle by the same counter amount')
  const parsedLegacy = s2StateSchema.parse(legacy.getS2State())
  assert.deepEqual(parsedLegacy.usage.byDuty, {}, 'schema fills an empty object for an old row without byDuty')
  const parsedLegacyToday = usageSummary(parsedLegacy, {}, t2)
  assert.equal(parsedLegacyToday.byDuty.s1.tokens, 600, 'an empty schema default must still fall back to legacy byKind attribution')
  assert.equal(parsedLegacyToday.byDuty.idle.tokens, 300)
  await legacy.recordUsage({ day: d3, month: '2027-01', role: 'backlog', kind: 'scan', usage: { totalTokens: 10 }, now: t3 })
  const archived = usageSummary(legacy.getS2State(), {}, t3).history[d2]
  assert.equal(archived.total.tokens, 900)
  assert.equal(archived.byDuty.s1.tokens, 600)
  assert.equal(archived.byDuty.idle.tokens, 300)
  assert.equal(archived.byKind['s1.audit'].tokens, 600)
})

await t('usage guard: equivalent tokens weight cache reads, cache writes, uncached input and output; legacy forecasts fall back to raw tokens', async () => {
  assert.deepEqual(GUARD_WEIGHTS, { uncachedInput: 1, cacheRead: 0.25, cacheWrite: 1.25, output: 5 })
  assert.equal(equivalentTokens({ inputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 100, outputTokens: 100 }), 975)
  assert.equal(equivalentTokens({ totalTokens: 777 }), 777, 'without a breakdown no cache discount may be assumed')
  assert.equal(equivalentTokens({ inputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 50, outputTokens: 20, totalTokens: 500 }), 443, 'unclassified total above the reported parts is charged as uncached input')
  assert.equal(plannedEquivalent({ tokens: 123 }), 123, 'an old forecast has no units')
  assert.equal(plannedEquivalent({ tokens: 123, units: 456 }), 456)
  assert.equal(forecastEquivalent({ promptChars: 1200, maxOutput: 1000, calls: 1 }), 6000)
  assert.equal(forecastEquivalent({ promptChars: 1200, maxOutput: 1000, calls: 5 }), 30000)
})

await t('usage guard: repeated cached reads stay below the threshold while the raw and weighted ledgers both persist', async () => {
  const { store } = makeStore()
  const config = schedConfig()
  const ctx = {}
  initUsage(ctx, { store, config })
  const now = Date.now()
  const meter = beginTask(ctx, { role: 'idle' })
  const planned = await planModelUsage(ctx, meter, {
    role: 'idle', kind: 'tool:memory_search', promptChars: 1200, maxOutput: 1000, calls: 5, now,
  })
  assert.deepEqual({ tokens: planned.tokens, units: planned.units, calls: planned.calls }, { tokens: 10000, units: 30000, calls: 5 })
  const cached = { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 1000 }
  const eachEquivalent = 100 + 900 * GUARD_WEIGHTS.cacheRead + 100 * GUARD_WEIGHTS.cacheWrite + 1000 * GUARD_WEIGHTS.output
  for (let i = 0; i < 5; i++) {
    await recordModelUsage(ctx, meter, { role: 'idle', kind: 'tool:memory_search', usage: cached, now })
  }
  const state = store.getS2State()
  const summary = usageSummary(state, config, now)
  assert.equal(summary.tokens, 10500, 'the raw token ledger is unchanged')
  assert.equal(summary.equivalent.day, eachEquivalent * 5)
  assert.equal(summary.planned.day.units, 30000)
  assert.equal(summary.ratio.day, 0.91)
  assert.equal(summary.guard, null)
  assert.equal(meter.exceeded, null)
  const parsed = s2StateSchema.parse(state)
  assert.equal(parsed.usage.forecast.day.units, 30000)
  assert.equal(parsed.usage.total.cacheReadTokens, 4500)
  assert.equal(parsed.usage.total.outputTokens, 5000)
})

await t('usage guard: output-heavy turns trip the persisted weighted guard, and owner acknowledgement raises both raw and weighted baselines', async () => {
  const { store } = makeStore()
  const config = schedConfig()
  const ctx = {}
  initUsage(ctx, { store, config })
  const now = Date.now()
  const meter = beginTask(ctx, { role: 'idle' })
  await planModelUsage(ctx, meter, {
    role: 'idle', kind: 'tool:memory_get', promptChars: 1200, maxOutput: 1000, calls: 5, now,
  })
  for (let i = 0; i < 5; i++) {
    await recordModelUsage(ctx, meter, {
      role: 'idle', kind: 'tool:memory_get',
      usage: { inputTokens: 1000, outputTokens: 6000 }, now,
    })
  }
  const state = store.getS2State()
  const guard = state.usageGuard
  assert.equal(guard.paused, true)
  assert.equal(guard.code, 'usage-deviation')
  assert.equal(guard.scope, 'day')
  assert.equal(guard.actualTokens, 35000)
  assert.equal(guard.plannedTokens, 10000)
  assert.equal(guard.actualUnits, 155000)
  assert.equal(guard.plannedUnits, 30000)
  assert.equal(guard.ratio, 5.17)
  assert.match(guard.reason, /折算用量 155000/)
  assert.match(guard.reason, /原始 35000 tokens/)
  assert.match(guard.reason, /不等同服务商实际账单/)
  assert.ok(guard.actualTokens < Math.max(guard.plannedTokens * 3, guard.plannedTokens + 100000), 'the raw token counts alone would have stayed below the old trigger')
  assert.match(String(meter.exceeded), /usage guard paused/)
  const parsed = s2StateSchema.parse(state)
  assert.equal(parsed.usage.forecast.day.units, 30000)
  assert.equal(parsed.usage.byDuty.idle.outputTokens, 30000)
  assert.equal(parsed.usageGuard.actualUnits, 155000)
  assert.equal(parsed.usageGuard.plannedUnits, 30000)
  const resumed = await store.ackUsageGuard(now + 1000)
  assert.equal(resumed.paused, false)
  const accepted = store.getS2State().usage.forecast
  assert.equal(accepted.day.tokens, 35000)
  assert.equal(accepted.day.units, 155000)
  assert.equal(accepted.month.tokens, 35000)
  assert.equal(accepted.month.units, 155000)
  const afterAck = usageSummary(store.getS2State(), config, now + 1000)
  assert.equal(afterAck.planned.day.units, 155000)
  assert.equal(afterAck.ratio.day, 1)
  const nextMeter = beginTask(ctx, { role: 'idle' })
  await recordModelUsage(ctx, nextMeter, {
    role: 'idle', kind: 'tool:memory_get', usage: { inputTokens: 1000, outputTokens: 100 }, now: now + 2000,
  })
  assert.equal(store.getS2State().usageGuard.paused, false, 'ordinary usage after acknowledgement does not immediately pause again')
  assert.equal(nextMeter.exceeded, null)
})

await t('timer batches: automatic full-library pagination exposes and persists page index/total across all pages', async () => {
  const { store } = makeStore()
  const ids = ['s1', 's2', 's3', 's4', 's5']
  const liveSessions = Object.fromEntries(ids.map((id) => [id, {
    header: { id, cwd: 'D:\\open', origin: 'user' },
    snapshotEvents: () => liveSessionEvents('hello'),
  }]))
  const fx = makeSchedulerFixture({ sessionIds: ids, liveSessions })
  const config = schedConfig({
    auditEnabled: false,
    's2MaxSessionsPerRun': 2,
    's2FullScanIntervalMs': 600000,
  })
  store.setS2State({ lastFullScanAt: 0, lastScanCursor: null, lastCollectError: null })
  let scheduler
  let duringStart = null
  const originalStartRun = store.startRun.bind(store)
  store.startRun = async (record) => {
    const started = await originalStartRun(record)
    const snap = scheduler.snapshot().timer
    duringStart = { busy: snap.busy, batch: snap.batch, persisted: started.batch }
    return started
  }
  scheduler = makeScheduler({ ctx: fx.ctx, store, config, defineTool: (spec) => spec })
  try {
    const r1 = await scheduler.tickTimer()
    assert.equal(r1.status, 'completed', JSON.stringify({ detail: r1.detail, warnings: fx.warnings }))
    assert.deepEqual(r1.batch, { index: 1, total: 3 })
    assert.deepEqual(duringStart, { busy: true, batch: { index: 1, total: 3 }, persisted: { index: 1, total: 3 } }, 'snapshot exposes the active batch and the run row persists it')
    assert.deepEqual(scheduler.slots.get('timer').lastRun.batch, { index: 1, total: 3 })
    assert.equal(scheduler.snapshot().timer.batch, null, 'finished slot no longer advertises an active batch')
    assert.equal(store.getS2State().lastFullScanAt, 0, 'first page does not complete the whole circle')
    assert.ok(store.getS2State().lastScanCursor)

    const r2 = await scheduler.tickTimer()
    assert.equal(r2.status, 'completed', JSON.stringify({ detail: r2.detail, warnings: fx.warnings }))
    assert.deepEqual(r2.batch, { index: 2, total: 3 })
    assert.equal(store.getS2State().lastFullScanAt, 0, 'second page still does not complete the whole circle')
    assert.notEqual(store.getS2State().lastScanCursor, null)

    const r3 = await scheduler.tickTimer()
    assert.equal(r3.status, 'completed', JSON.stringify({ detail: r3.detail, warnings: fx.warnings }))
    assert.deepEqual(r3.batch, { index: 3, total: 3 })
    assert.ok(store.getS2State().lastFullScanAt > 0, 'last page completes the full scan')
    assert.equal(store.getS2State().lastScanCursor, null)

    const runs = [...store.runs.entries()].map(([, run]) => run)
    assert.equal(runs.length, 3)
    assert.deepEqual(runs.sort((a, b) => a.startedAt - b.startedAt).map((run) => run.batch), [
      { index: 1, total: 3 },
      { index: 2, total: 3 },
      { index: 3, total: 3 },
    ], 'every page keeps the snapshot it actually ran with')
  } finally {
    await scheduler.disposeAll()
  }
})

console.log('\n' + passed + ' assertions passed' + (failures.length ? ', ' + failures.length + ' FAILED' : ''))
if (failures.length) process.exitCode = 1
