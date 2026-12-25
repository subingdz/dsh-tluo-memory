/**
 * 审计修复回归测试（resident-ui 负责范围）：
 *  - P2#10 常驻块预算显式 0
 *  - P2#16 常驻 A 通道排除 stale；有效但被质疑/待复核的条目保留并带标签（A 与 B 通道）
 *  - P2#15 dashboard.s2.running 是布尔值，snapshot 单独给出
 *  - P1#4 owner 合并申请记录：正文/摘要/理由/决定信息不随参与记忆消失而丢失；proposals.delete 调 mergeProposals.remove
 *  - 客户端静态回归：RunsTab 不再按 snapshot 真值判断；ProposalsTab 有删除记录入口与已决定正文展示
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { Store } from '../src/store.js'
import { makeResident } from '../src/recall/resident.js'
import { makePassive } from '../src/recall/passive.js'
import { createManualMemoryApi } from '../src/manual.js'
import { createMergeProposalApi } from '../src/merge-proposals.js'
import { createPinnedApi } from '../src/pinned.js'
import { createForgetApi } from '../src/forget.js'
import { createUiBridge } from '../src/ui-bridge.js'
import { configSnapshot } from '../src/config-meta.js'
import { localDayKey } from '../src/s2/budget.js'
import { runSchema } from '../src/schema.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_SOURCE = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

let pass = 0
const failures = []
async function ta(name, fn) {
  try {
    await fn()
    pass++
    console.log('  ok  ' + name)
  } catch (e) {
    failures.push(name)
    console.error('  FAIL ' + name)
    console.error(e && e.stack)
    process.exitCode = 1
  }
}

// ---------------------------------------------------------------------------
// 内存 fake store（与 test/unit.mjs 同构）
// ---------------------------------------------------------------------------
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

function v3store() {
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

// ===========================================================================
console.log('[audit-ui: P2#10 resident budget 0]')
// ===========================================================================

function residentRow(id, over = {}) {
  return {
    id,
    domain: 'project',
    domainKey: 'D:\\p',
    content: '正文 ' + id,
    summary: '摘要 ' + id,
    confidence: 0.5,
    validity: 'valid',
    version: 1,
    recall: 'active',
    salience: 0.5,
    mergedInto: null,
    archivedAt: null,
    updatedAt: 1,
    ...over,
  }
}

function residentStore(rows, pins = []) {
  const exposures = []
  return {
    exposures,
    allMemories: () => rows,
    listPins: () => pins,
    recordExposure: (sessionId, ids) => { exposures.push([sessionId, [...ids]]) },
  }
}

const residentSession = {
  id: 'session-audit-budget',
  header: { cwd: 'D:\\p' },
  snapshotEvents: () => [{ type: 'user/message', data: { content: [{ type: 'text', text: '部署 流程 约定' }] } }],
}

await ta('常驻预算显式 0：不注入任何 pinned/active 记忆，诊断写明预算 0 与省略条数，不回退默认 10000', () => {
  const rows = [
    residentRow('m-owner', { domain: 'owner', domainKey: 'owner', summary: '全局偏好' }),
    residentRow('m-active', { summary: '有效项目约定' }),
  ]
  const pins = [{ id: 'pin-global', scope: 'global', scopeKey: '', content: 'pinned 用户规则', createdAt: 1, updatedAt: 1 }]
  for (const budget of [0, '0', -5]) {
    const store = residentStore(rows, pins)
    const resident = makeResident({ store, config: { s2ResidentBudgetTokens: budget } })
    const built = resident.preview(residentSession)
    const text = resident.text(residentSession)
    assert.equal(text, built.text)
    assert.equal(built.exposed.length, 0, `budget=${budget} 不应曝光任何记忆`)
    assert.equal(store.exposures.length, 0, '无注入则不记曝光')
    assert.ok(!text.split('\n').some((l) => l.startsWith('- ')), `budget=${budget} 不得有 pinned/记忆行：${text}`)
    assert.ok(!text.includes('pinned 用户规则'), 'budget 0 时 pinned 也不注入')
    assert.ok(!text.includes('全局偏好') && !text.includes('有效项目约定'), 'budget 0 时 active 记忆也不注入')
    assert.match(text, /## 长期记忆（常驻）/)
    assert.match(text, /常驻记忆预算 0 token ≈ 0 字符/, '诊断仍写预算 0，不得写默认 10000')
    assert.doesNotMatch(text, /10000 token/)
    assert.match(text, /本次省略 3 条/, '省略条目含 1 条 pinned + 2 条 active')
    const notice = text.split('\n').find((l) => l.startsWith('（常驻记忆预算'))
    assert.ok(notice && notice.length <= 200)
    assert.ok(notice.includes('pin-global'), '省略清单应列出被省略的 pinned id')
    assert.ok(notice.includes('m-owner') && notice.includes('m-active'), '省略清单应列出被省略的 active id')
  }
})

await ta('常驻预算未设置/null/空白/NaN 才回退默认 10000；显式小预算按数值生效', () => {
  const rows = [residentRow('m-a', { summary: '甲约定' }), residentRow('m-b', { summary: '乙约定' })]
  for (const budget of [undefined, null, '', '   ', NaN, 'abc']) {
    const resident = makeResident({ store: residentStore(rows), config: budget === undefined ? {} : { s2ResidentBudgetTokens: budget } })
    const text = resident.text(residentSession)
    assert.match(text, /m-a/); assert.match(text, /m-b/)
    assert.ok(!text.includes('常驻记忆预算'), `budget=${String(budget)} 不应出现省略诊断`)
  }
  // 默认值与回退值都应是 10000：构造需要超过 10000 token 的库存才会出现省略通知。
  const huge = residentRow('m-huge', { summary: '长'.repeat(160) })
  const filler = Array.from({ length: 130 }, (_, i) => residentRow('m-fill-' + i, { summary: `填充${i}` + '长'.repeat(140) }))
  const text = makeResident({ store: residentStore([huge, ...filler]), config: {} }).text(residentSession)
  assert.match(text, /常驻记忆预算 10000 token ≈ 17000 字符/, '未设置时使用默认 10000 token')
  const explicit = makeResident({ store: residentStore([huge, ...filler]), config: { s2ResidentBudgetTokens: 100 } }).text(residentSession)
  assert.match(explicit, /常驻记忆预算 100 token ≈ 170 字符/, '显式 100 按 100 生效而不是默认值')
})

// ===========================================================================
console.log('[audit-ui: P2#16 resident A flags]')
// ===========================================================================

await ta('常驻 A：有效+被质疑/待复核仍注入并带标签；stale/invalid/archived/merged 一律排除', () => {
  const rows = [
    residentRow('m-valid', { summary: '普通有效约定' }),
    residentRow('m-questioned', { summary: '被质疑的有效约定', validity: 'questioned', questioned: true }),
    residentRow('m-questioned-flag', { summary: '带举旗标记的有效约定', validity: 'valid', questioned: true }),
    residentRow('m-review', { summary: '待复核的有效约定', needsReview: true }),
    residentRow('m-both', { summary: '既被质疑又待复核', validity: 'questioned', questioned: true, needsReview: true }),
    residentRow('m-stale', { summary: '已过时的活跃约定', validity: 'stale' }),
    residentRow('m-stale-questioned', { summary: '过时但仍被举旗', validity: 'stale', questioned: true }),
    residentRow('m-invalid', { summary: '已失效的活跃约定', validity: 'invalid' }),
    residentRow('m-archived', { summary: '已归档的活跃约定', archivedAt: 123 }),
    residentRow('m-merged', { summary: '已合并的活跃约定', mergedInto: 'm-valid' }),
    residentRow('m-owner-q', { domain: 'owner', domainKey: 'owner', summary: '被质疑的全局偏好', validity: 'questioned', questioned: true }),
  ]
  const resident = makeResident({ store: residentStore(rows), config: { s2ResidentBudgetTokens: 100000 } })
  const built = resident.preview(residentSession)
  const text = built.text
  const lineOf = (id) => text.split('\n').find((l) => l.includes(`id: ${id}`) || l.includes(`id: ${id} ·`))
  for (const id of ['m-valid', 'm-questioned', 'm-questioned-flag', 'm-review', 'm-both', 'm-owner-q']) {
    assert.ok(lineOf(id), `${id} 应注入常驻块：\n${text}`)
  }
  for (const id of ['m-stale', 'm-stale-questioned', 'm-invalid', 'm-archived', 'm-merged']) {
    assert.ok(!text.includes(`id: ${id}`), `${id} 不应注入常驻块：\n${text}`)
    assert.ok(!built.exposed.includes(id), `${id} 不应记为已曝光`)
  }
  // 旧格式：- [domain] summary（id: id）
  assert.equal(lineOf('m-valid'), '- [project] 普通有效约定（id: m-valid）')
  assert.match(lineOf('m-questioned'), /^\- \[project\] 被质疑的有效约定（id: m-questioned · 被质疑）$/)
  assert.match(lineOf('m-questioned-flag'), /（id: m-questioned-flag · 被质疑）$/)
  assert.equal(lineOf('m-review'), '- [project] 待复核的有效约定（id: m-review · 待复核）')
  assert.equal(lineOf('m-both'), '- [project] 既被质疑又待复核（id: m-both · 被质疑 · 待复核）')
  assert.equal(lineOf('m-owner-q'), '- [owner] 被质疑的全局偏好（id: m-owner-q · 被质疑）')
  // 未带标签的条目不得误标
  assert.doesNotMatch(lineOf('m-valid'), /被质疑|待复核/)
  assert.deepEqual(
    [...built.exposed].sort(),
    ['m-owner-q', 'm-valid', 'm-questioned', 'm-questioned-flag', 'm-review', 'm-both'].sort(),
    '曝光记录应包含全部有效条目（含被质疑/待复核），不含任何被排除条目',
  )
})

await ta('常驻 A 缓存签名：举旗/待复核状态切换后标签随之重建（不沿用旧文本）', () => {
  const rows = [residentRow('m-flag', { summary: '会变状态的约定' })]
  const resident = makeResident({ store: residentStore(rows), config: { s2ResidentBudgetTokens: 10000 } })
  const first = resident.text(residentSession)
  assert.equal(first, '## 长期记忆（常驻）\n- [project] 会变状态的约定（id: m-flag）')
  rows[0] = { ...rows[0], validity: 'questioned', questioned: true, needsReview: true, version: 2 }
  const second = resident.text(residentSession)
  assert.ok(second.includes('id: m-flag · 被质疑 · 待复核'), '状态变化后签名失效并重建标签：' + second)
  assert.equal(resident.text(residentSession), second)
})

await ta('B 通道（passive）：被质疑/待复核的有效条目保留标签，stale/invalid/archived/merged 仍不入索引', () => {
  const rows = [
    residentRow('m-p-valid', { recall: 'passive', summary: '普通索引约定', confidence: 0.7 }),
    residentRow('m-p-q', { recall: 'passive', summary: '被质疑的索引约定', validity: 'questioned', questioned: true, confidence: 0.3 }),
    residentRow('m-p-review', { recall: 'passive', summary: '待复核的索引约定', needsReview: true, confidence: 0.9 }),
    residentRow('m-p-both', { recall: 'passive', summary: '双重标记的索引约定', validity: 'questioned', questioned: true, needsReview: true, confidence: 0.8 }),
    residentRow('m-p-stale', { recall: 'passive', summary: '过时的索引约定', validity: 'stale' }),
    residentRow('m-p-invalid', { recall: 'passive', summary: '失效的索引约定', validity: 'invalid' }),
    residentRow('m-p-archived', { recall: 'passive', summary: '归档的索引约定', archivedAt: 9 }),
    residentRow('m-p-merged', { recall: 'passive', summary: '合并的索引约定', mergedInto: 'm-p-valid' }),
  ]
  const index = makePassive({ store: { allMemories: () => rows }, config: {} })
  const text = index.text(residentSession)
  const pline = (id) => text.split('\n').find((l) => l.includes(`id: ${id} ·`))
  assert.ok(pline('m-p-valid'))
  assert.match(pline('m-p-q'), /被质疑/)
  assert.match(pline('m-p-review'), /待复核/)
  assert.match(pline('m-p-both'), /被质疑.*待复核/)
  for (const id of ['m-p-stale', 'm-p-invalid', 'm-p-archived', 'm-p-merged']) {
    assert.ok(!text.includes(`id: ${id}`), `${id} 不应进 B 通道`)
  }
})

// ===========================================================================
console.log('[audit-ui: P2#15 dashboard.s2.running boolean + snapshot]')
// ===========================================================================

const IDLE_SNAPSHOT = {
  idle: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
  timer: { busy: false, queued: 0, runs: 2, taskCount: 1, lastRun: { runId: 'r-1' }, lastError: null },
}

function bridgeWithRunner(runner, store = v3store()) {
  return createUiBridge({
    store,
    config: configSnapshot({}),
    manual: createManualMemoryApi({ store }),
    pinned: createPinnedApi({ store }),
    mergeProposals: createMergeProposalApi({ store }),
    runner,
  })
}

await ta('running：空闲快照对象存在时 running === false，snapshot 单独带上明细', async () => {
  const bridge = bridgeWithRunner({ snapshot: () => IDLE_SNAPSHOT })
  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.s2.running, false, 'running 必须是布尔 false，而不是快照对象')
  assert.equal(typeof dash.s2.running, 'boolean')
  assert.deepEqual(dash.s2.snapshot, IDLE_SNAPSHOT, '明细快照保留在 s2.snapshot')
})

await ta('running：任一槽位 busy 或 queued>0 才是 true；任一槽位忙/排队都算', async () => {
  const cases = [
    [{ idle: { busy: true, queued: 0 }, timer: { busy: false, queued: 0 } }, true],
    [{ idle: { busy: false, queued: 2 }, timer: { busy: false, queued: 0 } }, true],
    [{ idle: { busy: false, queued: 0 }, timer: { busy: true, queued: 0 } }, true],
    [{ idle: { busy: false, queued: 0 }, timer: { busy: false, queued: 1 } }, true],
    [{ idle: { busy: false, queued: 0 }, timer: { busy: false, queued: 0 } }, false],
    [{ idle: { busy: false, queued: 0, runs: 5, taskCount: 3 }, timer: { busy: false, queued: 0, runs: 9 } }, false],
  ]
  for (const [snapshot, expected] of cases) {
    const bridge = bridgeWithRunner({ snapshot: () => snapshot })
    const dash = await bridge.handlers.dashboard()
    assert.equal(dash.s2.running, expected, JSON.stringify(snapshot))
    assert.deepEqual(dash.s2.snapshot, snapshot)
  }
})

await ta('running：兼容旧快照 {running} 与无 snapshot 的 runner（busy 标志）；没有 runner 时为 false', async () => {
  for (const [runner, expected, expectedSnapshot] of [
    [{ snapshot: () => ({ running: false }) }, false, { running: false }],
    [{ snapshot: () => ({ running: true }) }, true, { running: true }],
    [{ busy: true, snapshot: () => ({ running: false, idle: { busy: false, queued: 0 } }) }, false, { running: false, idle: { busy: false, queued: 0 } }],
    [{ busy: true }, true, null],
    [{ busy: false }, false, null],
    [{ snapshot: () => null, busy: true }, true, null],
    [null, false, null],
  ]) {
    const bridge = bridgeWithRunner(runner)
    const dash = await bridge.handlers.dashboard()
    assert.equal(dash.s2.running, expected)
    assert.deepEqual(dash.s2.snapshot, expectedSnapshot)
  }
})

await ta('dashboard：按环节显示当日/当月用量，运行记录保留每次归因', async () => {
  const store = v3store()
  const now = Date.now()
  const day = localDayKey(now)
  await store.planUsage({ day, month: day.slice(0, 7), role: 'timer', kind: 'agent', tokens: 10000, calls: 6, now })
  await store.recordUsage({
    day, month: day.slice(0, 7), role: 'timer', kind: 'tool:memory_search',
    usage: { totalTokens: 190, inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 }, now,
  })
  await store.recordUsage({
    day, month: day.slice(0, 7), role: 'timer', kind: 'compact',
    usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 7 }, now,
  })
  await store.recordUsage({
    day, month: day.slice(0, 7), role: 'backlog', kind: 'tool:memory_get+memory_search',
    usage: { totalTokens: 80, inputTokens: 40, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 10 }, now,
  })
  const bridge = bridgeWithRunner({ snapshot: () => IDLE_SNAPSHOT }, store)
  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.s2.usage.tokens, 342)
  assert.equal(dash.s2.usage.monthTotal.tokens, 342)
  assert.equal(dash.s2.usage.byKind['tool:memory_search'].tokens, 190)
  assert.equal(dash.s2.usage.byKind.compact.tokens, 72)
  assert.equal(dash.s2.usage.monthByKind['tool:memory_get+memory_search'].tokens, 80)
  assert.equal(dash.s2.usage.byKind.agent, undefined, 'forecast is not mixed into actual stage usage')
  assert.equal(dash.s2.usage.planned.day.tokens, 10000)
  assert.equal(dash.s2.usage.planned.day.units, 10000, 'an old forecast without units falls back to raw tokens')
  assert.equal(dash.s2.usage.equivalent.day, 523, 'the guard sees weighted inputs, cache reads/writes and outputs')
  assert.equal(dash.s2.usage.ratio.day, 0.05)
})

// ===========================================================================
console.log('[audit-ui: P1#4 proposals.list record fields + proposals.delete]')
// ===========================================================================

async function proposalFixture() {
  const store = v3store()
  const manual = createManualMemoryApi({ store })
  const proposals = createMergeProposalApi({ store })
  const owner = await manual.save({
    scope: 'workspace', scopeKey: 'D:\\p',
    content: '人工原文：部署必须走灰度和双人复核',
    summary: '人工发布规则', confidence: 0.9,
  })
  const derived = await v3mem(store, {
    domain: owner.domain, domainKey: owner.domainKey,
    content: '系统草稿：上线前先灰度，关键变更需要复核', summary: '系统草稿', confidence: 0.6,
  })
  const extra = await v3mem(store, {
    domain: owner.domain, domainKey: owner.domainKey,
    content: '系统补充：发布前要双人复核', summary: '系统补充', confidence: 0.7,
  })
  const owner2 = await manual.save({
    scope: 'global', content: '人工约定二：先结论后理由', summary: '人工约定二', confidence: 0.8,
  })
  const derived2 = await v3mem(store, {
    domain: owner2.domain, domainKey: owner2.domainKey,
    content: '系统提炼二：回答先说结论', summary: '系统提炼二', confidence: 0.5,
  })
  const bridge = createUiBridge({
    store, config: configSnapshot({}), manual, pinned: createPinnedApi({ store }), mergeProposals: proposals,
  })
  return { store, manual, proposals, bridge, owner, derived, extra, owner2, derived2 }
}

await ta('proposals.list：pending 显示参与记忆实时正文；每条返回自身 content/summary/reason/status/决定字段与安全白名单', async () => {
  const { store, proposals, bridge, owner, derived, extra } = await proposalFixture()
  const p1 = await proposals.request({
    keepId: derived.id, mergeIds: [owner.id, extra.id],
    content: '合并草稿正文', summary: '合并草稿摘要', reason: '重复表达', requestedBy: 's2-test',
  })
  const p2 = await proposals.request({
    keepId: owner.id, mergeIds: [derived.id],
    content: '第二条草稿正文', summary: '第二条草稿摘要', reason: '人工条覆盖草稿', requestedBy: 's2-merge',
  })
  const list = await bridge.handlers['proposals.list']()
  assert.equal(list.length, 2)
  const shown1 = list.find((p) => p.id === p1.id)
  const shown2 = list.find((p) => p.id === p2.id)
  assert.ok(shown1 && shown2)
  for (const [shown, orig] of [[shown1, p1], [shown2, p2]]) {
    assert.equal(shown.status, 'pending')
    assert.equal(shown.content, orig.content)
    assert.equal(shown.summary, orig.summary)
    assert.equal(shown.reason, orig.reason)
    assert.equal(shown.requestedBy, orig.requestedBy)
    assert.equal(shown.keepId, orig.keepId)
    assert.deepEqual(shown.mergeIds, orig.mergeIds)
    assert.equal(shown.decidedAt, null)
    assert.equal(shown.decidedBy, null)
    assert.equal(shown.decideNote, null)
    assert.equal(shown.resultMemoryId, null)
    assert.equal(shown.systemDecided, false)
    assert.equal(shown.applicable, true)
  }
  // pending 时参与记忆的实时正文可直接供 owner 对照审阅
  assert.equal(shown1.keep.content, '系统草稿：上线前先灰度，关键变更需要复核')
  assert.equal(shown1.merge.find((m) => m.id === owner.id).content, '人工原文：部署必须走灰度和双人复核')
  assert.equal(shown1.merge.find((m) => m.id === extra.id).content, '系统补充：发布前要双人复核')
  assert.equal(shown2.keep.content, '人工原文：部署必须走灰度和双人复核')
  assert.equal(shown2.merge[0].content, '系统草稿：上线前先灰度，关键变更需要复核')
  // 安全白名单：participant 快照不泄露内部 provenance
  assert.equal(Object.hasOwn(shown1.keep, 'provenance'), false)
  for (const m of [...shown1.merge, ...shown2.merge]) assert.equal(Object.hasOwn(m, 'provenance'), false)
})

await ta('P1#4 已批准/owner 驳回/系统自动驳回：参与记忆被遗忘后记录正文、摘要、理由、决定信息仍完整返回', async () => {
  const { store, proposals, bridge, owner, derived, extra, owner2, derived2 } = await proposalFixture()
  const p1 = await proposals.request({
    keepId: derived.id, mergeIds: [owner.id, extra.id],
    content: '合并草稿正文', summary: '合并草稿摘要', reason: '重复表达', requestedBy: 's2-test',
  })
  const p2 = await proposals.request({
    keepId: owner.id, mergeIds: [derived.id],
    content: '第二条草稿正文', summary: '第二条草稿摘要', reason: '人工条覆盖草稿', requestedBy: 's2-merge',
  })
  const pRej = await proposals.request({
    keepId: derived2.id, mergeIds: [owner2.id],
    content: '人工驳回的合并正文', summary: '人工驳回摘要', reason: '措辞近似', requestedBy: 's2-test',
  })

  // owner 驳回第二条独立申请（decidedBy=owner，非 system）
  const rejected = await bridge.handlers['proposals.reject']({ id: pRej.id, note: '两条不是一回事' })
  assert.equal(rejected.status, 'rejected')

  // owner 批准 p1（可修改正文/摘要）；p2 因引用了被并入条目被系统自动驳回
  const approved = await bridge.handlers['proposals.approve']({
    id: p1.id,
    content: '人工审定后的合并正文：发布必须灰度并双人复核。',
    summary: '人工审定的发布摘要',
    note: '同意合并，保留人工原文核心',
  })
  assert.equal(approved.memoryId, derived.id)
  assert.equal((await proposals.get(p2.id)).status, 'rejected')
  assert.equal((await proposals.get(p2.id)).decidedBy, 'system')

  let list = await bridge.handlers['proposals.list']()
  let shown1 = list.find((p) => p.id === p1.id)
  assert.equal(shown1.status, 'approved')
  assert.equal(shown1.content, '人工审定后的合并正文：发布必须灰度并双人复核。')
  assert.equal(shown1.summary, '人工审定的发布摘要')
  assert.equal(shown1.reason, '重复表达')
  assert.equal(shown1.requestedBy, 's2-test')
  assert.equal(shown1.decidedBy, 'owner')
  assert.equal(shown1.decideNote, '同意合并，保留人工原文核心')
  assert.equal(typeof shown1.decidedAt, 'number')
  assert.equal(shown1.resultMemoryId, derived.id)
  assert.equal(shown1.systemDecided, false)
  assert.equal(shown1.applicable, false)
  assert.equal(shown1.keep.id, derived.id)
  assert.equal(shown1.keep.content, '人工审定后的合并正文：发布必须灰度并双人复核。', '批准后未遗忘时 keep 仍是实时条目')
  let shown2 = list.find((p) => p.id === p2.id)
  assert.equal(shown2.status, 'rejected')
  assert.equal(shown2.decidedBy, 'system')
  assert.equal(shown2.systemDecided, true)
  assert.equal(shown2.content, '第二条草稿正文', '系统自动驳回记录也保留原提案正文')
  let shownRej = list.find((p) => p.id === pRej.id)
  assert.equal(shownRej.status, 'rejected')
  assert.equal(shownRej.decidedBy, 'owner')
  assert.equal(shownRej.systemDecided, false)
  assert.equal(shownRej.content, '人工驳回的合并正文')
  assert.equal(shownRej.summary, '人工驳回摘要')
  assert.equal(shownRej.reason, '措辞近似')
  assert.equal(shownRej.decideNote, '两条不是一回事')
  assert.equal(typeof shownRej.decidedAt, 'number')

  // 让所有参与记忆消失（已遗忘：store 中查不到），记录本身必须原样可读
  for (const id of [derived.id, owner.id, extra.id, owner2.id, derived2.id]) await store.memories.delete(id)

  list = await bridge.handlers['proposals.list']()
  assert.equal(list.length, 3, '记忆消失不应导致申请记录消失')
  shown1 = list.find((p) => p.id === p1.id)
  assert.equal(shown1.content, '人工审定后的合并正文：发布必须灰度并双人复核。', 'owner 批准的最终正文随申请记录保留')
  assert.equal(shown1.summary, '人工审定的发布摘要')
  assert.equal(shown1.reason, '重复表达')
  assert.equal(shown1.status, 'approved')
  assert.equal(shown1.decidedBy, 'owner')
  assert.equal(shown1.decideNote, '同意合并，保留人工原文核心')
  assert.equal(shown1.resultMemoryId, derived.id)
  assert.equal(shown1.systemDecided, false)
  assert.equal(shown1.applicable, false, '参与记忆不存在时不得再允许批准')
  assert.deepEqual(shown1.keep, { id: derived.id, missing: true }, '缺失参与记忆显式标 missing 而不是 null/崩溃')
  assert.deepEqual(shown1.merge, [{ id: owner.id, missing: true }, { id: extra.id, missing: true }])
  assert.deepEqual(shown1.mergeIds, [owner.id, extra.id])

  shown2 = list.find((p) => p.id === p2.id)
  assert.equal(shown2.status, 'rejected')
  assert.equal(shown2.decidedBy, 'system')
  assert.equal(shown2.systemDecided, true)
  assert.equal(shown2.content, '第二条草稿正文')
  assert.equal(shown2.summary, '第二条草稿摘要')
  assert.deepEqual(shown2.keep, { id: owner.id, missing: true })
  assert.equal(shown2.merge[0].id, derived.id)
  assert.equal(shown2.merge[0].missing, true)

  shownRej = list.find((p) => p.id === pRej.id)
  assert.equal(shownRej.content, '人工驳回的合并正文', 'owner 驳回的提案正文随记录保留')
  assert.equal(shownRej.summary, '人工驳回摘要')
  assert.equal(shownRej.reason, '措辞近似')
  assert.equal(shownRej.status, 'rejected')
  assert.equal(shownRej.decidedBy, 'owner')
  assert.equal(shownRej.decideNote, '两条不是一回事')
  assert.equal(shownRej.systemDecided, false)
  assert.equal(shownRej.applicable, false)
  assert.deepEqual(shownRej.keep, { id: derived2.id, missing: true })
  assert.deepEqual(shownRej.merge, [{ id: owner2.id, missing: true }])
})

await ta('proposals.delete 桥接：参数校验、service 缺失提示，并原样返回/调用 mergeProposals.remove(id)', async () => {
  const calls = []
  const bridge = createUiBridge({
    store: v3store(),
    config: configSnapshot({}),
    mergeProposals: {
      list: async () => {
        await Promise.resolve()
        return []
      },
      remove: async (id) => {
        calls.push(id)
        if (id === 'pending-1') throw new Error('pending merge proposal must be rejected before removal: pending-1')
        return { id, removed: true }
      },
    },
  })
  const listed = await bridge.handlers['proposals.list']()
  assert.deepEqual(listed, [], 'proposals.list 必须 await 异步 list()，返回数组而不是 Promise')
  const r = await bridge.handlers['proposals.delete']({ id: '  p-approved-1  ' })
  assert.deepEqual(r, { id: 'p-approved-1', removed: true })
  assert.deepEqual(calls, ['p-approved-1'], 'id 去空白后调用 remove')
  await assert.rejects(() => bridge.handlers['proposals.delete']({ id: 'pending-1' }), /pending merge proposal must be rejected before removal/)
  await assert.rejects(() => bridge.handlers['proposals.delete']({}), /proposal id is required/)
  await assert.rejects(() => bridge.handlers['proposals.delete']({ id: '   ' }), /proposal id is required/)

  const noRemove = createUiBridge({ store: v3store(), config: configSnapshot({}), mergeProposals: { list: async () => [] } })
  await assert.rejects(() => noRemove.handlers['proposals.delete']({ id: 'p-1' }), /merge proposal removal service is unavailable/)
  const noService = createUiBridge({ store: v3store(), config: configSnapshot({}) })
  await assert.rejects(() => noService.handlers['proposals.delete']({ id: 'p-1' }), /merge proposals service is unavailable/)
})

await ta('proposals.delete 集成：有 remove 时删除已决定记录；pending 拒绝先驳回；删除只移除记录不改记忆', async () => {
  const { store, proposals, bridge, owner, derived, owner2, derived2 } = await proposalFixture()
  if (typeof proposals.remove !== 'function') {
    console.log('  (skip) src/merge-proposals.js 尚未导出 remove(id)（store-core 负责），跳过真实存储集成断言')
    return
  }
  const pApproved = await proposals.request({
    keepId: derived.id, mergeIds: [owner.id],
    content: '待批准的合并正文', summary: '待批准摘要', reason: '重复', requestedBy: 's2-test',
  })
  const pending = await proposals.request({
    keepId: derived2.id, mergeIds: [owner2.id],
    content: '仍未决定的申请正文', summary: '仍待审批', reason: '重复', requestedBy: 's2-test',
  })
  // pending 不能直接删：必须先驳回
  await assert.rejects(() => bridge.handlers['proposals.delete']({ id: pending.id }), /pending|reject/i)
  assert.ok(await proposals.get(pending.id), 'pending 记录在拒绝删除后仍在')

  await bridge.handlers['proposals.approve']({
    id: pApproved.id, content: '批准后的合并正文', summary: '批准后的摘要', note: '同意',
  })
  const memoriesBefore = store.stats().memories
  const keepBefore = { ...store.getMemory(derived.id) }
  const ownerBefore = { ...store.getMemory(owner.id) }
  const removed = await bridge.handlers['proposals.delete']({ id: pApproved.id })
  assert.deepEqual(removed, { id: pApproved.id, removed: true })
  assert.equal(await proposals.get(pApproved.id), null, '删除后记录不再存在')
  const list = await bridge.handlers['proposals.list']()
  assert.equal(list.some((p) => p.id === pApproved.id), false)
  assert.ok(list.some((p) => p.id === pending.id), '其他 pending 申请不受影响')
  // 删除记录不触碰记忆本体
  assert.equal(store.stats().memories, memoriesBefore)
  assert.deepEqual(store.getMemory(derived.id), keepBefore)
  assert.deepEqual(store.getMemory(owner.id), ownerBefore)
  // 再删一次：记录已不存在
  await assert.rejects(() => bridge.handlers['proposals.delete']({ id: pApproved.id }), /not found|不存在/i)

  // 驳回后（owner-decided rejected）可删；系统自动驳回的记录也可删，删除后不影响其他记录
  const rej = await bridge.handlers['proposals.reject']({ id: pending.id, note: '不合并' })
  assert.equal(rej.status, 'rejected')
  assert.equal(rej.decidedBy, 'owner')
  const removed2 = await bridge.handlers['proposals.delete']({ id: pending.id })
  assert.deepEqual(removed2, { id: pending.id, removed: true })
  assert.equal(await proposals.get(pending.id), null)
})

// ===========================================================================
console.log('[audit-ui: client static regression]')
// ===========================================================================

await ta('client.js：RunsTab 用布尔 running 判定、详情取 s2.snapshot；不再把错误对象当运行中', () => {
  assert.match(CLIENT_SOURCE, /const running = s2\.running === true/)
  assert.match(CLIENT_SOURCE, /const snapshot = s2\.snapshot \?\? null/)
  assert.doesNotMatch(CLIENT_SOURCE, /s2\.running\s*\?/, 'RunsTab 不得再对 s2.running 做真值判断')
  assert.doesNotMatch(CLIENT_SOURCE, /JSON\.stringify\(s2\.running/, '快照 JSON 不得再序列化 s2.running')
  assert.match(CLIENT_SOURCE, /JSON\.stringify\(snapshot, null, 2\)/)
  assert.match(CLIENT_SOURCE, /'运行中'/, '运行状态标签仍在')
})

await ta('client.js：ProposalsTab 已决定记录展示存储正文 + 删除记录入口（确认后调 proposals.delete，失败 flash 错误）', () => {
  assert.match(CLIENT_SOURCE, /批准的合并正文（保存在申请记录）/)
  assert.match(CLIENT_SOURCE, /这条记录没有保存合并正文/)
  assert.match(CLIENT_SOURCE, /rpc\('proposals\.delete',\s*\{\s*id:\s*p\.id\s*\}\)/)
  assert.match(CLIENT_SOURCE, /只会从记录中移除这条申请/)
  assert.match(CLIENT_SOURCE, /删除记录/)
  assert.match(CLIENT_SOURCE, /合并申请记录已删除/)
  assert.match(CLIENT_SOURCE, /if \(!m \|\| m\.missing\)/, '缺失参与记忆优雅降级')
  assert.doesNotMatch(CLIENT_SOURCE, /目前 88 条 judged 主要来自测试与整理自查/, '移除写死的开发期计数声明')
})

await ta('usage.ack 桥接与面板：暂停告警可确认恢复；无活动护栏时拒绝；客户端经 RPC 确认', async () => {
  let clock = 0
  const fakeStore = {
    async ackUsageGuard(now) {
      clock = now
      return { paused: false, acknowledgedAt: now }
    },
  }
  const bridge = createUiBridge({ store: fakeStore, config: configSnapshot({}) })
  const result = await bridge.handlers['usage.ack']()
  assert.equal(clock, result.acknowledgedAt)
  assert.equal(result.guard.paused, false)
  const idleStore = { async ackUsageGuard() { return null } }
  const idleBridge = createUiBridge({ store: idleStore, config: configSnapshot({}) })
  await assert.rejects(() => idleBridge.handlers['usage.ack'](), /usage guard is not active/)
  assert.match(CLIENT_SOURCE, /rpc\('usage\.ack'\)/)
  assert.match(CLIENT_SOURCE, /记忆模型调用因花费异常已暂停/)
  assert.match(CLIENT_SOURCE, /已核对，恢复调用/)
  assert.match(CLIENT_SOURCE, /花费异常暂停中，仍可从本页手动继续/)
  assert.match(CLIENT_SOURCE, /核对花费并继续整理/)
  assert.match(CLIENT_SOURCE, /解除暂停后自动整理也会恢复；本操作不会改动自动触发开关/)
  assert.match(CLIENT_SOURCE, /if \(r && r\.accepted === false\)/)
  assert.match(CLIENT_SOURCE, /未提交整理：/)
})

await ta('client.js：按环节用量卡与运行记录显示实际 token 与调用次数，不把预期当已花费', () => {
  assert.match(CLIENT_SOURCE, /title: '模型用量'/)
  assert.match(CLIENT_SOURCE, /\.tluo-mem-usage-chart-title/)
  assert.doesNotMatch(CLIENT_SOURCE, /最近一次整理|每日 Token 消耗/)
  assert.match(CLIENT_SOURCE, /今日用量/)
  assert.match(CLIENT_SOURCE, /本月用量/)
  assert.match(CLIENT_SOURCE, /h\(UsageKinds, \{ daily: usage\.byKind, monthly: usage\.monthByKind \}\)/)
  assert.match(CLIENT_SOURCE, /折算用量 \/ 预期/)
  assert.match(CLIENT_SOURCE, /等效输入 token/)
  assert.match(CLIENT_SOURCE, /未缓存输入×1、缓存读×0\.25、缓存写×1\.25、输出×5/)
  assert.match(CLIENT_SOURCE, /不等同模型服务商实际账单/)
  assert.match(CLIENT_SOURCE, /工具 · /)
  assert.match(CLIENT_SOURCE, /if \(n >= 1000000\) return \(Math\.round\(n \/ 10000\) \/ 100\) \+ 'M'/)
  assert.match(CLIENT_SOURCE, /return k >= 1000 \? .* : k \+ 'k'/)
  assert.match(CLIENT_SOURCE, /tokens \/ ' \+ fmtCount\(u\?\.calls\) \+ ' 次/)
  assert.match(CLIENT_SOURCE, /r\.usage\.byKind && Object\.keys\(r\.usage\.byKind\)\.length/)
})

await ta('memory.list：全量只读视图按更新时间倒序，补齐详情元数据且不泄露指纹/向量等内部字段', async () => {
  const rows = [
    {
      id: 'm-archived', origin: 'owner', domain: 'project', domainKey: 'D:\\p', content: '旧草稿', summary: '归档项',
      keywords: ['旧'], confidence: 0.5, validity: 'stale', needsReview: true, questioned: true,
      questionedBy: 'review-agent', questionedNote: '证据不足', questionedAt: 111,
      salience: 0.2, salienceNote: '已过时', archivedAt: 222, archivedReason: '超过保留期',
      mergedInto: 'm-owner', duplicateOf: 'm-owner', version: 4, recall: 'passive',
      createdAt: 10, updatedAt: 100, fingerprint: 'fp-archived', embedding: [0.5, 0.5],
      provenance: { sessionId: 's-old', seqStart: 1, seqEnd: 2, rawEvent: 'SECRET-EVENT' },
      migratedFrom: 'v2', migratedAt: 33, sessionId: 'SECRET-SESSION', rawPayload: 'SECRET-RAW',
    },
    {
      id: 'm-other', origin: 'unknown-origin', domain: 'owner', domainKey: '', content: '普通正文', summary: '普通项',
      keywords: 'not-an-array', confidence: 0.7, validity: undefined, needsReview: 0, questioned: 0,
      version: 0, createdAt: 20, updatedAt: 200, fingerprint: 'fp-other', embedding: { secret: true },
      provenance: null, rawPayload: 'SECRET-OTHER',
    },
    {
      id: 'm-owner', origin: 'owner', domain: 'project', domainKey: 'D:\\p', content: '人工原文', summary: '人工项',
      keywords: ['发布', '灰度'], confidence: 0.9, validity: 'valid', needsReview: false, questioned: false,
      salience: 0.95, salienceNote: '核心约定', recall: 'active', version: 2, createdAt: 30, updatedAt: 300,
      fingerprint: 'fp-owner', embedding: [1, 0, 0], provenance: { sessionId: 's-owner', seqStart: 3, seqEnd: 5 },
      rawPayload: 'SECRET-OWNER', internalNotes: 'SECRET-NOTE',
    },
  ]
  const fakeStore = { allMemories: () => rows }
  const bridge = createUiBridge({ store: fakeStore, config: configSnapshot({}) })
  const got = await bridge.handlers['memory.list']()
  assert.deepEqual(got.map((m) => m.id), ['m-owner', 'm-other', 'm-archived'], '全部来源与退休记录都必须保留，仅排序')
  assert.deepEqual(rows.map((m) => m.id), ['m-archived', 'm-other', 'm-owner'], 'store 返回顺序不被修改')
  const expectedKeys = [
    'id', 'domain', 'domainKey', 'content', 'summary', 'keywords', 'confidence', 'validity', 'needsReview',
    'questioned', 'questionedBy', 'questionedNote', 'origin', 'recall', 'salience', 'version', 'createdAt',
    'updatedAt', 'archivedAt', 'mergedInto', 'salienceNote', 'questionedAt', 'duplicateOf', 'archivedReason',
    'provenance', 'migratedFrom', 'migratedAt',
  ].sort()
  for (const item of got) {
    assert.deepEqual(Object.keys(item).sort(), expectedKeys, item.id + ' 只输出展示白名单字段')
    for (const secret of ['fingerprint', 'embedding', 'rawPayload', 'raw', 'sessionId', 'internalNotes']) {
      assert.equal(Object.hasOwn(item, secret), false, item.id + ' must not expose ' + secret)
    }
    assert.doesNotMatch(JSON.stringify(item), /SECRET-/, item.id + ' 不泄露未声明的内部内容')
  }
  const owner = got[0]
  assert.equal(owner.origin, 'owner')
  assert.deepEqual(owner.keywords, ['发布', '灰度'])
  assert.equal(owner.salienceNote, '核心约定')
  assert.equal(owner.archivedReason, null)
  assert.equal(owner.duplicateOf, null)
  assert.equal(owner.questionedAt, null)
  assert.deepEqual(owner.provenance, { sessionId: 's-owner', seqStart: 3, seqEnd: 5 }, 'provenance 同样只投影三个展示字段')
  const other = got[1]
  assert.equal(other.origin, 'derived', '未知 origin 必须归一化为 derived')
  assert.equal(other.domainKey, '')
  assert.equal(other.validity, 'valid')
  assert.equal(other.needsReview, false)
  assert.equal(other.archivedAt, null)
  assert.equal(other.mergedInto, null)
  assert.deepEqual(other.keywords, [])
  assert.equal(other.provenance, null)
  assert.equal(other.version, 1)
  assert.equal(other.salience, 0.5)
  const archived = got[2]
  assert.equal(archived.validity, 'stale')
  assert.equal(archived.archivedReason, '超过保留期')
  assert.equal(archived.mergedInto, 'm-owner')
  assert.equal(archived.duplicateOf, 'm-owner')
  assert.equal(archived.migratedFrom, 'v2')
  assert.equal(archived.migratedAt, 33)
  assert.equal(archived.questionedBy, 'review-agent')
  assert.equal(archived.questionedAt, 111)
  assert.deepEqual(archived.provenance, { sessionId: 's-old', seqStart: 1, seqEnd: 2 })
  const emptyBridge = createUiBridge({ store: {}, config: configSnapshot({}) })
  assert.deepEqual(await emptyBridge.handlers['memory.list'](), [], '缺少 allMemories 能力的宿主返回空列表而非抛错')
})

// ===========================================================================
console.log('[audit-ui: durable run roles + last finished per role]')
// ===========================================================================

await ta('run durability：startRun 写入角色，旧记录按 ledger/trigger 归一，schema 保留角色与孤儿发现时间', async () => {
  const store = v3store()
  const explicit = await store.startRun({ id: 'r-idle', role: 'idle', trigger: 'manual', status: 'running', startedAt: 10 })
  assert.equal(explicit.role, 'idle')
  assert.equal(store.runs.get('r-idle').role, 'idle')
  const inferred = await store.startRun({ id: 'r-backlog', trigger: 'backlog', status: 'running', startedAt: 11 })
  assert.equal(inferred.role, 'backlog')
  const ledger = await store.startRun({ id: 'r-ledger', trigger: 'timer', ledger: { role: ' backLog ' }, status: 'running', startedAt: 12 })
  assert.equal(ledger.role, 'backlog', 'ledger 角色优先于 trigger')
  const unknown = await store.startRun({ id: 'r-unknown', trigger: 'manual', status: 'running', startedAt: 13 })
  assert.equal(unknown.role, null)
  const schemaBase = { ...explicit, trigger: 'manual', scope: 'workspace', status: 'running', detail: null, findings: 0, changes: 0, endedAt: null }
  const parsed = runSchema.parse(schemaBase)
  assert.equal(parsed.role, 'idle')
  assert.equal(parsed.orphanedAt, null)
  const orphan = runSchema.parse({ ...schemaBase, status: 'skipped', endedAt: null, orphanedAt: 1234 })
  assert.equal(orphan.endedAt, null)
  assert.equal(orphan.orphanedAt, 1234)
  const { role: _role, ...withoutRole } = schemaBase
  const legacy = runSchema.parse({ ...withoutRole, id: 'old', status: 'completed' })
  assert.equal(legacy.role, null)
})

await ta('dashboard：running 不冒充上次结果；重启留下的孤儿保留未知结束时间并显示发现时间', async () => {
  const store = v3store()
  await store.startRun({ id: 'old-ok', role: 'backlog', status: 'running', startedAt: 100 })
  await store.finishRun('old-ok', { status: 'completed', detail: '上次成功', endedAt: 200 })
  await store.startRun({ id: 'interrupted', trigger: 'timer', status: 'running', startedAt: 300 })
  await store.runs.put('legacy-no-role', { id: 'legacy-no-role', trigger: 'idle', status: 'failed', detail: '旧失败', startedAt: 50, endedAt: 60 })
  await store.runs.put('legacy-orphan', { id: 'legacy-orphan', role: 'timer', status: 'skipped', detail: 'orphaned: process ended before this run finished', startedAt: 10, endedAt: 4000 })
  assert.equal(await store.reapOrphanRuns(5000), 1)
  const reaped = store.runs.get('interrupted')
  assert.equal(reaped.status, 'skipped')
  assert.equal(reaped.role, 'timer')
  assert.equal(reaped.endedAt, null)
  assert.equal(reaped.orphanedAt, 5000)
  const bridge = createUiBridge({
    store, config: configSnapshot({}),
    runner: { snapshot: () => ({ idle: { busy: true, queued: 1 }, backlog: { busy: false, queued: 0 }, timer: { busy: false, queued: 0 } }) },
  })
  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.s2.running, true)
  assert.deepEqual(Object.keys(dash.s2.lastFinishedByRole).sort(), ['backlog', 'idle', 'timer'])
  assert.equal(dash.s2.lastFinishedByRole.backlog.id, 'old-ok')
  assert.equal(dash.s2.lastFinishedByRole.backlog.status, 'completed')
  assert.equal(dash.s2.lastFinishedByRole.timer.id, 'interrupted')
  assert.equal(dash.s2.lastFinishedByRole.timer.status, 'skipped')
  assert.equal(dash.s2.lastFinishedByRole.timer.endedAt, null, '不能用发现/恢复时间伪造实际结束时间')
  assert.equal(dash.s2.lastFinishedByRole.timer.orphanedAt, 5000)
  assert.equal(dash.s2.lastFinishedByRole.idle.id, 'legacy-no-role', '旧记录也可由 trigger 归一')
  assert.equal(dash.s2.lastFinishedByRole.idle.role, 'idle')
  assert.equal(Object.hasOwn(store.runs.get('legacy-no-role'), 'role'), false, '读时兼容不改写旧记录')
  const recent = await bridge.handlers['runs.list']({ limit: 20 })
  assert.equal(recent.find((r) => r.id === 'interrupted').orphanedAt, 5000)
  assert.equal(recent.find((r) => r.id === 'interrupted').endedAt, null)
  // 旧版本的孤儿记录曾把恢复时刻写进 endedAt；读视图同样迁移为发现时间，
  // 避免把升级前遗留的记录继续显示成“刚刚正常结束”。原记录保持不变。
  const oldOrphan = recent.find((r) => r.id === 'legacy-orphan')
  assert.equal(oldOrphan.endedAt, null)
  assert.equal(oldOrphan.orphanedAt, 4000)
  assert.equal(store.runs.get('legacy-orphan').endedAt, 4000, '只读归一不回写旧记录')
})

await ta('dashboard：每角色独立扫描全量 runs，running 不算上次结果，低频角色不被最近 20 条挤出', async () => {
  const store = v3store()
  const put = (id, rec) => store.runs.put(id, { id, ...rec })
  await put('backlog-old', { role: 'backlog', status: 'failed', detail: '旧失败', startedAt: 100, endedAt: 200 })
  await put('idle-partial', { ledger: { role: 'idle' }, trigger: 'other', status: 'partial', detail: '部分完成', startedAt: 150, endedAt: 250 })
  await put('timer-old', { role: 'timer', status: 'completed', detail: '旧成功', startedAt: 300, endedAt: 400 })
  for (let i = 0; i < 220; i++) {
    await put('timer-later-' + i, { role: 'timer', status: 'completed', startedAt: 1000 + i, endedAt: 1000 + i })
  }
  await put('timer-newest-ok', { role: 'timer', status: 'completed', detail: '新成功', startedAt: 5000, endedAt: 5100 })
  // 更新但尚未结束：它不该覆盖“上次已结束”的结果。
  await put('idle-running', { role: 'idle', status: 'running', detail: '仍在运行', startedAt: 6000 })
  await put('timer-running', { role: 'timer', status: 'running', detail: '仍在运行', startedAt: 7000 })
  const bridge = createUiBridge({
    store, config: configSnapshot({}),
    runner: { snapshot: () => ({ idle: { busy: true, queued: 0 }, backlog: { busy: false, queued: 0 }, timer: { busy: true, queued: 0 } }) },
  })
  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.s2.running, true)
  assert.equal(dash.s2.lastRun, null, '进程内 lastRun 仍为空，不代表没有持久化的上次结果')
  assert.equal(dash.recentRuns.length, 20)
  assert.ok(!dash.recentRuns.some((r) => r.id === 'backlog-old'), '最近列表确实截断')
  assert.equal(dash.s2.lastFinishedByRole.backlog.id, 'backlog-old')
  assert.equal(dash.s2.lastFinishedByRole.idle.id, 'idle-partial')
  assert.equal(dash.s2.lastFinishedByRole.timer.id, 'timer-newest-ok')
  assert.equal(dash.s2.lastFinishedByRole.timer.status, 'completed')
  assert.equal(store.runs.get('timer-running').status, 'running', '展示查询无副作用')
})

await ta('运行批次：startRun/finishRun 持久化批次，读视图只放行合法多批，过期、越界与单批不显示', async () => {
  const store = v3store()
  const started = await store.startRun({
    id: 'timer-b1', role: 'timer', trigger: 'timer', scope: 'timer', status: 'running',
    detail: null, findings: 0, changes: 0, startedAt: 100, endedAt: null, batch: { index: 1, total: 3 },
  })
  assert.deepEqual(started.batch, { index: 1, total: 3 })
  await store.finishRun('timer-b1', { status: 'completed', detail: '第 1 页完成', endedAt: 150 })
  assert.deepEqual(store.runs.get('timer-b1').batch, { index: 1, total: 3 }, 'finishPatch 不覆盖启动时的批次快照')
  assert.deepEqual(runSchema.parse(store.runs.get('timer-b1')).batch, { index: 1, total: 3 })
  await store.runs.put('timer-bad', { id: 'timer-bad', role: 'timer', status: 'completed', detail: '越界旧记录', startedAt: 200, endedAt: 250, batch: { index: 4, total: 3 } })
  const bridge = createUiBridge({
    store, config: configSnapshot({}),
    runner: { snapshot: () => ({ idle: { busy: false, queued: 0 }, backlog: { busy: false, queued: 0 }, timer: { busy: true, queued: 0, batch: { index: 2, total: 4 } } }) },
  })
  let dash = await bridge.handlers.dashboard()
  assert.deepEqual(dash.s2.snapshot.timer.batch, { index: 2, total: 4 }, 'runner 快照中的当前批次交给客户端显示')
  assert.equal(dash.s2.lastFinishedByRole.timer.id, 'timer-bad')
  assert.equal(dash.s2.lastFinishedByRole.timer.batch, null, '上次结果中的越界批次被清为 null')
  assert.deepEqual(dash.recentRuns.find((r) => r.id === 'timer-b1').batch, { index: 1, total: 3 }, '快照列表保留合法批次')
  assert.equal(dash.recentRuns.find((r) => r.id === 'timer-bad').batch, null)
  const listed = await bridge.handlers['runs.list']({ limit: 20 })
  assert.deepEqual(listed.find((r) => r.id === 'timer-b1').batch, { index: 1, total: 3 })
  assert.equal(listed.find((r) => r.id === 'timer-bad').batch, null, 'runs.list 同样按白名单清洗批次')
  assert.deepEqual(store.runs.get('timer-bad').batch, { index: 4, total: 3 }, '只清洗读视图，不改写已存记录')

  await store.startRun({ id: 'timer-b2', role: 'timer', status: 'completed', startedAt: 300, endedAt: 350, batch: { index: 3, total: 3 } })
  dash = await bridge.handlers.dashboard()
  assert.deepEqual(dash.s2.lastFinishedByRole.timer.batch, { index: 3, total: 3 })
  await store.startRun({ id: 'timer-single', role: 'timer', status: 'completed', startedAt: 400, endedAt: 450, batch: { index: 1, total: 1 } })
  dash = await bridge.handlers.dashboard()
  assert.equal(dash.s2.lastFinishedByRole.timer.id, 'timer-single')
  assert.equal(dash.s2.lastFinishedByRole.timer.batch, null, '单批没有可展示的多批进度')
  assert.equal((await bridge.handlers['runs.list']({ limit: 20 })).find((r) => r.id === 'timer-single').batch, null)
})

await ta('owner 记忆审批：可认可/标记不可信/修正正文并更新置信度，版本冲突与物理删除均受保护', async () => {
  const store = v3store()
  const config = configSnapshot({})
  const manual = createManualMemoryApi({ store })
  const forget = createForgetApi({ store, config })
  const bridge = createUiBridge({ store, config, manual, forget })
  let derived = await v3mem(store, {
    origin: 'derived', content: '系统提炼的原始正文', summary: '系统摘要', keywords: ['旧词'],
    confidence: 0.3, needsReview: true,
  })
  await store.memories.put(derived.id, {
    ...store.memories.get(derived.id), questioned: true, questionedBy: 'verify', questionedNote: '证据不足', questionedAt: 50,
  })
  derived = store.getMemory(derived.id)
  assert.equal(derived.version, 1)
  assert.equal(derived.needsReview, true)
  assert.equal(derived.questioned, true)
  const approved = await bridge.handlers['memory.owner.review']({
    id: derived.id, expectVersion: 1, decision: 'approve', confidence: 0.9,
  })
  assert.equal(approved.origin, 'derived')
  assert.equal(approved.needsReview, false)
  assert.equal(approved.questioned, false)
  assert.equal(approved.questionedBy, null)
  assert.equal(approved.questionedNote, null)
  assert.equal(approved.questionedAt, null)
  assert.equal(approved.confidence, 0.9)
  assert.equal(approved.version, 2)
  assert.equal(Object.hasOwn(approved, 'fingerprint'), false, '审批响应仍走只读白名单')
  await assert.rejects(
    () => bridge.handlers['memory.owner.edit']({
      id: derived.id, expectVersion: 1, content: '不应覆盖', summary: '旧版本', keywords: [], confidence: 0.8,
    }),
    /version conflict/,
  )
  assert.equal(store.getMemory(derived.id).content, '系统提炼的原始正文', '陈旧版本不得覆盖正文')
  const edited = await bridge.handlers['memory.owner.edit']({
    id: derived.id, expectVersion: 2, content: 'owner 修正后的正文', summary: 'owner 修正后的摘要',
    keywords: ['修订', '核心', '修订'], confidence: 0.85,
  })
  assert.equal(edited.content, 'owner 修正后的正文')
  assert.equal(edited.summary, 'owner 修正后的摘要')
  assert.deepEqual(edited.keywords, ['修订', '核心'], '关键词去空白去重')
  assert.equal(edited.confidence, 0.85)
  assert.equal(edited.version, 3)
  assert.equal(edited.origin, 'derived')
  assert.equal(edited.domain, derived.domain)
  assert.equal(edited.domainKey, derived.domainKey)
  assert.equal(edited.validity, 'valid')
  const savedDerived = store.getMemory(derived.id)
  assert.notEqual(savedDerived.fingerprint, derived.fingerprint, '改正文同步重算指纹')
  assert.equal(savedDerived.duplicateOf, null)
  await assert.rejects(
    () => bridge.handlers['memory.owner.review']({
      id: derived.id, expectVersion: 2, decision: 'untrusted', note: '陈旧',
    }),
    /version conflict/,
  )
  const untrusted = await bridge.handlers['memory.owner.review']({
    id: derived.id, expectVersion: 3, decision: 'untrusted', confidence: 0.12, note: '来源不可靠',
  })
  assert.equal(untrusted.version, 4)
  assert.equal(untrusted.needsReview, false)
  assert.equal(untrusted.questioned, true)
  assert.equal(untrusted.questionedBy, 'owner')
  assert.equal(untrusted.questionedNote, '来源不可靠')
  assert.equal(typeof untrusted.questionedAt, 'number')
  assert.equal(untrusted.validity, 'valid', '标记不可信只举旗，不擅自改有效性')
  assert.equal(untrusted.confidence, 0.12)
  assert.equal(untrusted.origin, 'derived')
  await assert.rejects(
    () => bridge.handlers['memory.owner.review']({ id: derived.id, expectVersion: 4, decision: 'delete' }),
    /decision must be approve or untrusted/,
  )
  await assert.rejects(
    () => bridge.handlers['memory.owner.edit']({
      id: derived.id, expectVersion: 4, content: '正文', summary: '摘要', keywords: [], confidence: 1.2,
    }),
    /confidence must be a number/,
  )
  await assert.rejects(
    () => bridge.handlers['memory.owner.edit']({
      id: derived.id, expectVersion: 4, content: '   ', summary: '摘要', keywords: [], confidence: 0.5,
    }),
    /content is required/,
  )
  await assert.rejects(
    () => bridge.handlers['memory.owner.edit']({
      id: derived.id, expectVersion: 4, content: '正文', summary: '摘要', keywords: ['1','2','3','4','5','6','7','8','9','10','11'], confidence: 0.5,
    }),
    /keywords too long/,
  )
  assert.equal(store.getMemory(derived.id).version, 4, '校验失败不得写入或递增版本')

  const ownerRow = await manual.save({
    scope: 'workspace', scopeKey: 'D:\\p', content: 'owner 原始记忆', summary: '人工摘要', keywords: ['人工'], confidence: 0.7,
  })
  assert.equal(ownerRow.origin, 'owner')
  await assert.rejects(
    () => store.patchMemory(ownerRow.id, { content: '整理流程试图覆盖' }, { actor: 'system' }),
    /read-only for agents/,
  )
  const ownerEdited = await bridge.handlers['memory.owner.edit']({
    id: ownerRow.id, expectVersion: ownerRow.version, content: 'owner 亲自修订的人工正文',
    summary: '人工新摘要', keywords: ['人工', '修订'], confidence: 0.95,
  })
  assert.equal(ownerEdited.origin, 'owner')
  assert.equal(ownerEdited.content, 'owner 亲自修订的人工正文')
  assert.equal(ownerEdited.version, ownerRow.version + 1)
  assert.equal(store.getMemory(ownerRow.id).content, 'owner 亲自修订的人工正文')

  await assert.rejects(
    () => bridge.handlers['memory.owner.delete']({ id: derived.id, expectVersion: 4, confirm: false }),
    /confirm: true/,
  )
  await assert.rejects(
    () => bridge.handlers['memory.owner.delete']({ id: derived.id, expectVersion: 3, confirm: true }),
    /version conflict/,
  )
  assert.ok(store.getMemory(derived.id), '陈旧版本不得删除已被修改的记忆')
  const removed = await bridge.handlers['memory.owner.delete']({ id: derived.id, expectVersion: 4, confirm: true })
  assert.deepEqual(removed, { id: derived.id, forgotten: true, cleaned: removed.cleaned })
  assert.equal(store.getMemory(derived.id), null, 'owner 可物理删除系统提炼记忆')
  assert.ok((await forget.log()).length >= 1, '删除留墓碑')
  const removedOwner = await bridge.handlers['memory.owner.delete']({
    id: ownerRow.id, expectVersion: ownerRow.version + 1, confirm: true,
  })
  assert.equal(removedOwner.forgotten, true)
  assert.equal(store.getMemory(ownerRow.id), null, 'owner 也可物理删除人工记忆')
})

// ===========================================================================
console.log(failures.length ? `\nAUDIT UI TESTS FAILED (${failures.length} failed, ${pass} passed)` : `\nAUDIT UI TESTS OK — ${pass} groups passed.`)
if (failures.length) process.exitCode = 1
