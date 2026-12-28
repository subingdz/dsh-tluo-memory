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
import { createSplitProposalApi } from '../src/split-proposals.js'
import { createPinnedApi } from '../src/pinned.js'
import { createForgetApi } from '../src/forget.js'
import { createUiBridge } from '../src/ui-bridge.js'
import { aggregateFeedbackStats, runReinforce } from '../src/reinforce.js'
import { buildS2ToolSpecs } from '../src/s2/tools.js'
import { createState } from '../src/s2/task.js'
import { reinforceReviewBlock } from '../src/s2/material.js'
import { configSnapshot } from '../src/config-meta.js'
import { localDayKey } from '../src/s2/budget.js'
import { feedbackSchema, runSchema } from '../src/schema.js'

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
  assert.match(CLIENT_SOURCE, /tokens \/ ' \+ fmtCount\(u\?\.calls\) \+ tr\(' 次', ' calls'\)/)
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
    'provenance', 'migratedFrom', 'migratedAt', 'ownerFeedback',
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
  for (const item of got) assert.equal(item.ownerFeedback, null, item.id + ' 无反馈表/旧数据时 ownerFeedback 为 null')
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
// A1：owner 有用 / 没用两态反馈（后端 + 回归）
// ===========================================================================

await ta('A1 owner 两态反馈契约：有用/没用同键一行、幂等、切换保留 createdAt、拒绝非法输入且不动记忆', async () => {
  const store = v3store()
  const config = configSnapshot({})
  const manual = createManualMemoryApi({ store })
  const bridge = createUiBridge({ store, config, manual })
  const snapshot = (id) => JSON.parse(JSON.stringify(store.getMemory(id)))
  const derived = await v3mem(store, {
    origin: 'derived', content: '系统提炼原文 A1', summary: '系统摘要 A1', keywords: ['旧词'],
    confidence: 0.42, needsReview: true,
  })
  await store.memories.put(derived.id, {
    ...store.memories.get(derived.id), questioned: true, questionedBy: 'verify', questionedNote: '证据不足', questionedAt: 50,
  })
  const derivedBefore = snapshot(derived.id)
  const owner = await manual.save({
    scope: 'global', content: 'owner 人工原文 A1', summary: '人工摘要 A1', keywords: ['人工'], confidence: 0.7,
  })
  const ownerBefore = snapshot(owner.id)
  const beforeCount = store.allMemories().length

  // 初始：无记录 → 列表投影为 null
  let list = await bridge.handlers['memory.list']()
  assert.equal(list.length, 2)
  for (const item of list) assert.equal(item.ownerFeedback, null, '无记录时 ownerFeedback 为 null')

  // 无记录 → useful：写入一行，返回白名单结果
  const useful = await bridge.handlers['memory.owner.feedback']({ id: derived.id, rating: 'useful' })
  assert.deepEqual(Object.keys(useful).sort(), ['id', 'ownerFeedback', 'rating', 'unchanged', 'updated'])
  assert.equal(useful.id, derived.id)
  assert.equal(useful.rating, 'useful')
  assert.equal(useful.updated, true)
  assert.equal(useful.unchanged, false)
  assert.deepEqual(Object.keys(useful.ownerFeedback).sort(), ['rating', 'updatedAt'])
  assert.equal(useful.ownerFeedback.rating, 'useful')
  const key = 'fbo:' + derived.id
  const row = store.feedback.get(key)
  assert.ok(row, '稳定键 fbo:<memoryId>')
  assert.equal(store.feedback.size, 1, '同一记忆仅一行')
  assert.equal(row.id, key)
  assert.equal(row.sessionId, 'owner-panel')
  assert.equal(row.memoryId, derived.id)
  assert.equal(row.kind, 'judged')
  assert.equal(row.source, 'owner')
  assert.equal(row.score, 0.7, 'useful → 0.7 帮上忙')
  assert.equal(row.count, 1)
  assert.equal(row.note, 'owner 标记：有用（帮上忙）')
  assert.equal(row.createdAt, row.updatedAt)
  assert.equal(useful.ownerFeedback.updatedAt, row.updatedAt)
  const parsedUseful = feedbackSchema.parse(row)
  assert.equal(parsedUseful.source, 'owner', 'owner 行通过 feedbackSchema 校验（含 sessionId=owner-panel）')
  assert.equal(parsedUseful.id, key)

  // 只写 feedback 表：记忆零改动、未删除、未举旗、未触发强化
  assert.deepEqual(store.getMemory(derived.id), derivedBefore, '不改记忆 version/原文/置信度/validity/questioned 等任何字段')
  assert.ok(store.getMemory(derived.id), '有用反馈不删除记忆')
  assert.equal(store.allMemories().length, beforeCount)
  assert.equal(store.feedbackstats.size, 0)
  assert.equal(store.reinforce.size, 0)
  assert.equal(store.forgetlog.size, 0, '反馈不触发遗忘/删除，不留遗忘日志')

  // memory.list 投影当前态；只给白名单字段；不泄露对象引用
  list = await bridge.handlers['memory.list']()
  let item = list.find((m) => m.id === derived.id)
  assert.deepEqual(item.ownerFeedback, { rating: 'useful', updatedAt: row.updatedAt })
  assert.deepEqual(Object.keys(item.ownerFeedback).sort(), ['rating', 'updatedAt'])
  item.ownerFeedback.rating = 'unhelpful'
  item.ownerFeedback.updatedAt = 1
  item.ownerFeedback.score = 0.3
  assert.deepEqual(store.feedback.get(key), row, '篡改列表返回的投影不影响落盘行')
  assert.deepEqual(store.getOwnerFeedback(derived.id), { rating: 'useful', updatedAt: row.updatedAt })
  list = await bridge.handlers['memory.list']()
  item = list.find((m) => m.id === derived.id)
  assert.deepEqual(item.ownerFeedback, { rating: 'useful', updatedAt: row.updatedAt }, '再次读取仍是当前落盘态')

  // 重复同评价：纯幂等，不新建、不改 createdAt/updatedAt/score/count
  await new Promise((r) => setTimeout(r, 25))
  const repeat = await bridge.handlers['memory.owner.feedback']({ id: derived.id, rating: 'useful' })
  assert.equal(repeat.rating, 'useful')
  assert.equal(repeat.updated, false)
  assert.equal(repeat.unchanged, true)
  assert.deepEqual(repeat.ownerFeedback, { rating: 'useful', updatedAt: row.updatedAt })
  assert.equal(store.feedback.size, 1)
  assert.deepEqual(store.feedback.get(key), row, '重复同评价后落盘行逐字段不变')

  // useful → unhelpful：同一行更新 score/note/updatedAt，保留 createdAt
  const switched = await bridge.handlers['memory.owner.feedback']({ id: derived.id, rating: 'unhelpful' })
  assert.equal(switched.id, derived.id)
  assert.equal(switched.rating, 'unhelpful')
  assert.equal(switched.updated, true)
  assert.equal(switched.unchanged, false)
  assert.equal(switched.ownerFeedback.rating, 'unhelpful')
  const row2 = store.feedback.get(key)
  assert.equal(store.feedback.size, 1, '切换评价不新增行/不新增计数行')
  assert.equal(row2.id, key)
  assert.equal(row2.kind, 'judged')
  assert.equal(row2.source, 'owner')
  assert.equal(row2.sessionId, 'owner-panel')
  assert.equal(row2.memoryId, derived.id)
  assert.equal(row2.score, 0.3, 'unhelpful → 0.3 没帮上忙')
  assert.equal(row2.count, 1)
  assert.equal(row2.note, 'owner 标记：没用（没帮上忙）')
  assert.equal(row2.createdAt, row.createdAt, '切换保留 createdAt')
  assert.ok(row2.updatedAt > row.createdAt, '切换刷新 updatedAt')
  assert.equal(switched.ownerFeedback.updatedAt, row2.updatedAt)
  feedbackSchema.parse(row2)
  assert.deepEqual(store.getMemory(derived.id), derivedBefore, '标记没用不改记忆任何字段、不删除、不可信/有效性/置信度都不变')
  assert.equal(store.getMemory(derived.id).questioned, true, '原有 questioned 状态原样保留')
  assert.equal(store.getMemory(derived.id).validity, 'valid')
  assert.equal(store.allMemories().length, beforeCount)
  assert.equal(store.forgetlog.size, 0)
  list = await bridge.handlers['memory.list']()
  assert.deepEqual(list.find((m) => m.id === derived.id).ownerFeedback, { rating: 'unhelpful', updatedAt: row2.updatedAt })

  // 切回 useful 仍是同一行
  const back = await bridge.handlers['memory.owner.feedback']({ id: derived.id, rating: 'useful' })
  assert.equal(back.rating, 'useful')
  assert.equal(back.updated, true)
  assert.equal(store.feedback.size, 1)
  assert.equal(store.feedback.get(key).score, 0.7)
  assert.equal(store.feedback.get(key).createdAt, row.createdAt)
  await bridge.handlers['memory.owner.feedback']({ id: derived.id, rating: 'unhelpful' })
  const rowAfterBack = store.feedback.get(key)
  assert.equal(rowAfterBack.score, 0.3)
  assert.equal(rowAfterBack.createdAt, row.createdAt)
  assert.equal(rowAfterBack.count, 1)

  // owner 人工记忆（manual.save 产物）同样可反馈；manual API 直调也可用
  const ownerFb = await bridge.handlers['memory.owner.feedback']({ id: owner.id, rating: 'useful' })
  assert.equal(ownerFb.rating, 'useful')
  assert.equal(ownerFb.updated, true)
  assert.equal(store.feedback.size, 2)
  const ownerRow = store.feedback.get('fbo:' + owner.id)
  assert.equal(ownerRow.source, 'owner')
  assert.equal(ownerRow.score, 0.7)
  assert.equal(ownerRow.sessionId, 'owner-panel')
  assert.deepEqual(store.getMemory(owner.id), ownerBefore, 'owner 人工记忆也不被反馈改动')
  feedbackSchema.parse(ownerRow)
  const direct = await manual.feedback({ id: owner.id, rating: 'unhelpful' })
  assert.equal(direct.rating, 'unhelpful')
  assert.equal(direct.updated, true)
  assert.equal(store.feedback.size, 2)
  assert.equal(store.feedback.get('fbo:' + owner.id).score, 0.3)
  assert.equal(store.feedback.get('fbo:' + owner.id).createdAt, ownerRow.createdAt)
  list = await bridge.handlers['memory.list']()
  assert.deepEqual(list.find((m) => m.id === owner.id).ownerFeedback, {
    rating: 'unhelpful', updatedAt: direct.ownerFeedback.updatedAt,
  })
  // owner 修正正文（其它写接口）返回的 catalog 也带当前 ownerFeedback
  const ownerVersion = store.getMemory(owner.id).version
  const edited = await bridge.handlers['memory.owner.edit']({
    id: owner.id, expectVersion: ownerVersion, content: 'owner 修订正文 A1', summary: 'owner 修订摘要 A1',
    keywords: ['人工', '修订'], confidence: 0.75,
  })
  assert.equal(edited.content, 'owner 修订正文 A1')
  assert.equal(edited.version, ownerVersion + 1, 'edit 自身递增版本；此前反馈未改版本')
  assert.equal(edited.ownerFeedback.rating, 'unhelpful', 'edit 返回的白名单视图带当前反馈态')
  assert.equal(edited.ownerFeedback.updatedAt, direct.ownerFeedback.updatedAt)

  // 拒绝：rating 必选且仅 useful|unhelpful（无 neutral/clear 第三态）
  const rowsBeforeRejects = [...store.feedback.entries()].map(([k, r]) => [k, { ...r }])
  for (const bad of [undefined, null, '', 'neutral', 'clear', 'none', 'useful ', 'USEFUL', 'Unhelpful', 1, 0, true, {}, []]) {
    await assert.rejects(
      () => bridge.handlers['memory.owner.feedback']({ id: derived.id, rating: bad }),
      /rating must be useful or unhelpful/,
      '应拒绝非法 rating：' + String(bad),
    )
  }
  await assert.rejects(() => bridge.handlers['memory.owner.feedback']({ id: derived.id }), /rating must be useful or unhelpful/)
  // 拒绝：无效 id
  for (const badId of [undefined, null, '', '   ']) {
    await assert.rejects(
      () => bridge.handlers['memory.owner.feedback']({ id: badId, rating: 'useful' }),
      /memory id is required/,
      '应拒绝无效 id：' + String(badId),
    )
  }
  await assert.rejects(() => bridge.handlers['memory.owner.feedback']({ rating: 'useful' }), /memory id is required/)
  await assert.rejects(() => bridge.handlers['memory.owner.feedback']({ id: 'm-not-exist-a1', rating: 'useful' }), /memory not found/)
  await assert.rejects(() => manual.feedback({ id: 'm-not-exist-a1', rating: 'unhelpful' }), /memory not found/)
  assert.equal(store.feedback.get('fbo:m-not-exist-a1'), undefined, '不存在/已删除的记忆不产生幽灵行')
  assert.deepEqual(
    [...store.feedback.entries()].map(([k, r]) => [k, r]),
    rowsBeforeRejects,
    '所有被拒绝的调用都不改动已有反馈行',
  )
  assert.equal(store.feedback.size, 2)
  assert.ok(store.getMemory(derived.id) && store.getMemory(owner.id), '校验失败不删除任何记忆')
})

await ta('A1 owner 反馈隔离于 ⑦ 自动强化/举旗/晋升：aggregateFeedbackStats 排除 owner 行，其它调用者同样看不到', async () => {
  const store = v3store()
  const config = configSnapshot({})
  const manual = createManualMemoryApi({ store })
  const bridge = createUiBridge({ store, config, manual })
  const t0 = Date.now()
  const A = await v3mem(store, {
    origin: 'derived', summary: 'A1 没用样例', content: 'A1 没用正文', salience: 0.5, recall: 'unlisted', confidence: 0.6,
  })
  const B = await v3mem(store, {
    origin: 'derived', summary: 'A1 有用样例', content: 'A1 有用正文', salience: 0.5, recall: 'unlisted', confidence: 0.6,
  })
  const a0 = JSON.parse(JSON.stringify(store.getMemory(A.id)))
  const b0 = JSON.parse(JSON.stringify(store.getMemory(B.id)))

  await bridge.handlers['memory.owner.feedback']({ id: A.id, rating: 'unhelpful' })
  await bridge.handlers['memory.owner.feedback']({ id: B.id, rating: 'useful' })

  // feedbackSummary 的事件总数/byKind 统计全部；idle judged 视图与 owner 自评分开
  const summary = await bridge.handlers['feedback.summary']()
  assert.equal(summary.total, 2)
  assert.equal(summary.byKind['judged/owner'], 2)
  assert.equal(summary.judgedCount, 0, 'owner 自评不计入 idle judged')
  assert.equal(summary.scoredJudgedCount, 0)
  assert.deepEqual(summary.scoredJudged, [])
  assert.deepEqual(summary.recentJudged, [])
  assert.deepEqual(summary.ownerFeedback, { useful: 1, unhelpful: 1, total: 2 })
  const dash = await bridge.handlers.dashboard()
  assert.deepEqual(dash.feedback, summary, 'dashboard.feedback 与 feedback.summary 同源')
  // 但聚合不包含 owner 行
  assert.equal(aggregateFeedbackStats(store).size, 0, '只有 owner 反馈时不产生任何强化聚合项')
  const r0 = await runReinforce({ store, now: t0 })
  assert.deepEqual(r0, {
    total: 0, applied: 0, changed: 0, flagged: 0, promoted: 0, skipped: 0,
    promotedIds: [], flaggedIds: [], changedIds: [],
  })
  assert.deepEqual(store.getMemory(A.id), a0, 'owner 标记没用不扣 salience、不举旗、不改任何字段')
  assert.deepEqual(store.getMemory(B.id), b0, 'owner 标记有用不加 salience、不晋升、不改任何字段')
  assert.equal(store.reinforce.size, 0, '没有为 owner-only 记忆写强化台账')
  const timerBlock = reinforceReviewBlock(store, { role: 'timer' })
  assert.match(timerBlock, /暂无带 judged 判定或使用量/)
  assert.ok(!timerBlock.includes(A.id) && !timerBlock.includes(B.id), '复核材料（另一聚合调用者）也不消费 owner 反馈')

  // 同一记忆混入 idle 判定：只看 idle 那一条，owner 的没用不被折算为负向
  const idleRec = await store.recordFeedbackEvent({ sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle', score: 0.8 })
  assert.ok(idleRec, '预置的 idle 判定行已写入')
  const summaryWithIdle = await bridge.handlers['feedback.summary']()
  assert.equal(summaryWithIdle.total, 3)
  assert.equal(summaryWithIdle.judgedCount, 1, '仅一条 idle judged 进入判定列表')
  assert.equal(summaryWithIdle.scoredJudgedCount, 1)
  assert.deepEqual(summaryWithIdle.scoredJudged.map((r) => [r.memoryId, r.score]), [[A.id, 0.8]])
  assert.deepEqual(summaryWithIdle.recentJudged.map((r) => [r.memoryId, r.score]), [[A.id, 0.8]])
  assert.deepEqual(summaryWithIdle.ownerFeedback, { useful: 1, unhelpful: 1, total: 2 })
  let agg = aggregateFeedbackStats(store)
  assert.deepEqual([...agg.keys()], [A.id])
  assert.equal(agg.has(B.id), false, 'owner-only 的 B 不进入聚合')
  const sa = agg.get(A.id)
  assert.equal(sa.judged, 1)
  assert.equal(sa.positiveCount, 1)
  assert.equal(sa.negativeCount, 0)
  assert.equal(sa.zeroCount, 0)
  assert.equal(sa.positiveCredit, 0.04)
  assert.equal(sa.negativePenalty, 0)
  assert.equal(sa.negativeScoreSum, 0)
  assert.equal(sa.usefulnessCount, 1)
  assert.equal(sa.usefulnessSum, 0.8)
  let r = await runReinforce({ store, now: t0 + 1000 })
  assert.equal(r.total, 1)
  assert.equal(r.applied, 1)
  assert.equal(r.changed, 1)
  assert.equal(r.flagged, 0)
  assert.equal(r.promoted, 0)
  const a1 = store.getMemory(A.id)
  assert.equal(a1.salience, 0.54, '仅按 idle 0.8 加 +0.04；owner 没用不参与扣分')
  assert.equal(a1.confidence, a0.confidence)
  assert.equal(a1.validity, a0.validity)
  assert.equal(a1.questioned, a0.questioned, '未被自动举旗')
  assert.equal(a1.recall, 'unlisted')
  assert.equal(store.getReinforce(A.id).negativeApplied, 0)
  assert.equal(store.getReinforce(A.id).positiveApplied, 0.04)
  assert.deepEqual(store.getMemory(B.id), b0, 'B 仍未被 owner 有用推动晋升')

  // owner 把没用改回有用，再跑 ⑦：仍不产生任何新的强化动作
  await bridge.handlers['memory.owner.feedback']({ id: A.id, rating: 'useful' })
  const beforeFlip = JSON.parse(JSON.stringify(store.getMemory(A.id)))
  agg = aggregateFeedbackStats(store)
  assert.equal(agg.get(A.id).judged, 1)
  assert.equal(agg.get(A.id).positiveCount, 1)
  r = await runReinforce({ store, now: t0 + 2000 })
  assert.equal(r.total, 1)
  assert.equal(r.changed, 0)
  assert.equal(r.flagged, 0)
  assert.equal(r.promoted, 0)
  assert.deepEqual(store.getMemory(A.id), beforeFlip, 'owner 改评不改变 ⑦ 的统计或记忆状态')
  assert.deepEqual(store.getMemory(B.id), b0)

  // 复核材料只显示 idle 那 1 条判定，不把 owner 当前态算进去
  const block2 = reinforceReviewBlock(store, { role: 'timer' })
  const aLine = block2.split('\n').find((l) => l.startsWith(`- ${A.id} `))
  assert.ok(aLine, 'A 因 idle 判定出现在复核材料')
  assert.ok(aLine.includes('判 1 次（正 1 / 负 0 / 判断不了 0）'), '复核材料只计 idle 行：' + aLine)
  assert.ok(!block2.includes(B.id), 'B 只有 owner 有用，不进入复核材料')
})

await ta('A1 owner 反馈持久性：foldFeedback 跳过 owner 行、旧 idle 行照常折叠、切换/删除/遗忘/并发不留幽灵', async () => {
  const store = v3store()
  const config = configSnapshot({})
  const manual = createManualMemoryApi({ store })
  const forget = createForgetApi({ store, config })
  const bridge = createUiBridge({ store, config, manual, forget })
  const feedback = (id, rating) => bridge.handlers['memory.owner.feedback']({ id, rating })
  const t0 = Date.now()
  const A = await v3mem(store, {
    origin: 'derived', summary: 'A1 折叠样例', content: 'A1 折叠正文', salience: 0.5, confidence: 0.6, recall: 'unlisted',
  })
  await feedback(A.id, 'unhelpful')
  const ownerKey = 'fbo:' + A.id
  const ownerRow = { ...store.feedback.get(ownerKey) }
  assert.equal(ownerRow.score, 0.3)
  // 预置旧的 idle 判定行（过期）
  const oldIdle = {
    id: 'fbj:s:old-idle-a1', sessionId: 's', memoryId: A.id, kind: 'judged', source: 'idle',
    count: 1, score: 0.8, note: '旧 idle 判定', createdAt: 100, updatedAt: 100,
  }
  await store.feedback.put(oldIdle.id, oldIdle)

  const folded = await store.foldFeedback({ now: t0, retentionMs: 30 * 864e5 })
  assert.deepEqual(folded, { folded: 1, memories: 1 }, '只折叠过期的 idle 行，owner 行绝不折叠')
  assert.equal(store.feedback.get(oldIdle.id), undefined, '旧 idle 行照常折叠删除')
  assert.equal(store.feedback.size, 1)
  const ownerAfterFold = store.feedback.get(ownerKey)
  assert.ok(ownerAfterFold, 'owner 行折叠后仍保留')
  assert.equal(ownerAfterFold.createdAt, ownerRow.createdAt, '折叠不改 owner 行 createdAt')
  assert.equal(ownerAfterFold.updatedAt, ownerRow.updatedAt, '折叠不刷新 owner 行 updatedAt')
  assert.equal(ownerAfterFold.score, 0.3)
  assert.equal(ownerAfterFold.source, 'owner')
  assert.equal(ownerAfterFold.count, 1)
  // 折叠只把 idle 行计入终身 stats，owner 行不进去
  const stats = store.feedbackstats.get(A.id)
  assert.ok(stats, '旧 idle 行已写入终身统计')
  assert.equal(stats.judgedCount, 1, '终身统计只含 idle 判定，不含 owner 行')
  assert.equal(stats.usefulnessCount, 1)
  assert.equal(stats.positiveCount, 1)
  assert.equal(stats.negativeCount, 0)
  // aggregate/runReinforce 仍只看终身统计里的 idle 行
  let agg = aggregateFeedbackStats(store)
  assert.equal(agg.get(A.id).judged, 1)
  assert.equal(agg.get(A.id).negativeCount, 0)
  assert.equal(agg.get(A.id).positiveCount, 1)
  let r = await runReinforce({ store, now: t0 + 1000 })
  assert.equal(r.total, 1)
  assert.equal(r.applied, 1)
  assert.equal(r.changed, 1)
  assert.equal(r.flagged, 0)
  assert.equal(r.promoted, 0)
  assert.equal(store.getMemory(A.id).salience, 0.54, '按 idle 0.8 记 +0.04，owner 没用没扣分')
  assert.equal(store.getMemory(A.id).questioned, false, 'owner 没用未举旗')

  // 折叠之后切换 owner 评价：仍是同一行，不重复计数、createdAt 保留
  await new Promise((res) => setTimeout(res, 5))
  const flipped = await feedback(A.id, 'useful')
  assert.equal(flipped.updated, true)
  const ownerFlipped = store.feedback.get(ownerKey)
  assert.equal(store.feedback.size, 1, '折叠后切换不新增行')
  assert.equal(ownerFlipped.id, ownerKey)
  assert.equal(ownerFlipped.score, 0.7)
  assert.equal(ownerFlipped.count, 1)
  assert.equal(ownerFlipped.createdAt, ownerRow.createdAt, '折叠后切换仍保留最初 createdAt')
  assert.ok(ownerFlipped.updatedAt >= ownerRow.updatedAt)
  agg = aggregateFeedbackStats(store)
  assert.equal(agg.get(A.id).judged, 1, 'owner 切到有用不叠加计数')
  assert.equal(agg.get(A.id).positiveCount, 1)
  assert.equal(agg.get(A.id).negativeCount, 0)
  assert.equal(agg.get(A.id).usefulnessSum, 0.8)
  r = await runReinforce({ store, now: t0 + 2000 })
  assert.equal(r.total, 1)
  assert.equal(r.changed, 0)
  assert.equal(r.flagged, 0)
  assert.equal(r.promoted, 0)
  assert.equal(store.getMemory(A.id).salience, 0.54, 'owner 改评不再强化')

  // 很久以后再折叠：owner 行仍然常驻，无行可折
  assert.deepEqual(
    await store.foldFeedback({ now: t0 + 1000 * 864e5, retentionMs: 30 * 864e5 }),
    { folded: 0, memories: 0 },
  )
  assert.ok(store.feedback.get(ownerKey), 'owner 行常驻直到改评/删除/遗忘')
  assert.equal(store.feedback.get(ownerKey).score, 0.7)
  assert.equal(store.feedbackstats.get(A.id).judgedCount, 1, '再次折叠不把 owner 行累计进终身统计')

  // 显式删除（memory.owner.delete）：清掉 owner 行
  const del = await bridge.handlers['memory.owner.delete']({
    id: A.id, expectVersion: store.getMemory(A.id).version, confirm: true,
  })
  assert.equal(del.forgotten, true)
  assert.equal(store.getMemory(A.id), null)
  assert.equal(store.feedback.get(ownerKey), undefined, '显式删除记忆时清掉 owner 反馈行')
  assert.equal(store.feedback.size, 0)
  await assert.rejects(() => feedback(A.id, 'useful'), /memory not found/, '已删除记忆不能再反馈')
  assert.equal(store.feedback.size, 0, '已删除记忆反馈被拒后不产生幽灵行')

  // 遗忘路径（createForgetApi.forget）：清掉 owner 行；遗忘后拒绝反馈且不留幽灵
  const B = await v3mem(store, { origin: 'derived', summary: 'A1 遗忘样例', content: 'A1 遗忘正文' })
  const fbB = await feedback(B.id, 'useful')
  assert.equal(fbB.rating, 'useful')
  assert.ok(store.feedback.get('fbo:' + B.id))
  const forgottenB = await forget.forget(B.id, { confirm: true })
  assert.equal(forgottenB.forgotten, true)
  assert.equal(store.getMemory(B.id), null)
  assert.equal(store.feedback.get('fbo:' + B.id), undefined, '遗忘记忆时清掉 owner 反馈行')
  await assert.rejects(() => feedback(B.id, 'unhelpful'), /memory not found/)
  assert.equal(store.feedback.size, 0, '遗忘后反馈被拒且不产生幽灵行')

  // 先遗忘、从未反馈过的记忆：拒绝且不留行
  const C = await v3mem(store, { origin: 'derived', summary: 'A1 先忘后评', content: 'A1 先忘后评正文' })
  const forgottenC = await forget.forget(C.id, { confirm: true })
  assert.equal(forgottenC.forgotten, true)
  await assert.rejects(() => feedback(C.id, 'useful'), /memory not found/)
  assert.equal(store.feedback.get('fbo:' + C.id), undefined)
  assert.equal(store.feedback.size, 0)

  // 并发同记忆：同一把锁串行，恒只一行；最终态是最后一次评价
  const D = await v3mem(store, { origin: 'derived', summary: 'A1 并发样例', content: 'A1 并发正文' })
  const [r1, r2] = await Promise.all([feedback(D.id, 'useful'), feedback(D.id, 'unhelpful')])
  assert.equal(r1.rating, 'useful')
  assert.equal(r2.rating, 'unhelpful')
  assert.equal(store.feedback.size, 1)
  const dRow = store.feedback.get('fbo:' + D.id)
  assert.equal(dRow.score, 0.3)
  assert.equal(dRow.count, 1)
  assert.equal(dRow.createdAt, r1.ownerFeedback.updatedAt, 'createdAt 来自首次写入')
  assert.equal(dRow.updatedAt, r2.ownerFeedback.updatedAt, 'updatedAt 来自最后一次切换')
  assert.ok(dRow.updatedAt >= dRow.createdAt)
  assert.deepEqual(store.getOwnerFeedback(D.id), { rating: 'unhelpful', updatedAt: dRow.updatedAt })
  feedbackSchema.parse(dRow)

  // 并发：反馈先入队、遗忘随后——反馈先写行，遗忘再把行清掉，不留幽灵
  const E = await v3mem(store, { origin: 'derived', summary: 'A1 并发遗忘样例 1', content: 'A1 并发遗忘正文 1' })
  const settledE = await Promise.allSettled([feedback(E.id, 'useful'), forget.forget(E.id, { confirm: true })])
  assert.equal(settledE[0].status, 'fulfilled', '反馈先取锁：先写入成功')
  assert.equal(settledE[0].value.rating, 'useful')
  assert.equal(settledE[1].status, 'fulfilled', '遗忘随后成功')
  assert.equal(settledE[1].value.forgotten, true)
  assert.equal(store.getMemory(E.id), null)
  assert.equal(store.feedback.get('fbo:' + E.id), undefined, '并发反馈/遗忘后不得留下幽灵行')
  assert.equal([...store.feedback.entries()].filter(([, row]) => row.memoryId === E.id).length, 0)
  assert.equal(store.feedback.size, 1, '仅剩 D 的一行')

  // 并发：遗忘先入队、反馈随后——反馈在锁内看到记忆已消失，拒绝且不留幽灵
  const F = await v3mem(store, { origin: 'derived', summary: 'A1 并发遗忘样例 2', content: 'A1 并发遗忘正文 2' })
  const settledF = await Promise.allSettled([forget.forget(F.id, { confirm: true }), feedback(F.id, 'unhelpful')])
  assert.equal(settledF[0].status, 'fulfilled')
  assert.equal(settledF[0].value.forgotten, true)
  assert.equal(settledF[1].status, 'rejected', '遗忘先取锁：反馈被拒')
  assert.match(String(settledF[1].reason?.message), /memory not found/)
  assert.equal(store.getMemory(F.id), null)
  assert.equal(store.feedback.get('fbo:' + F.id), undefined, '已遗忘记忆不产生幽灵反馈行')
  assert.equal(store.feedback.size, 1)
})

// ===========================================================================
console.log('[audit-ui: A4 owner 人工记忆拆分审批（真实 Store + S2 memory_split + API + UI bridge）]')
// ===========================================================================

async function splitFixture({ withTable = true, withService = true } = {}) {
  const store = v3store()
  if (!withTable) store.splitproposals = undefined
  const manual = createManualMemoryApi({ store })
  const splitProposals = createSplitProposalApi({ store })
  const saved = await manual.save({
    scope: 'workspace', scopeKey: 'D:\\p',
    content: '人工原文：部署必须走灰度和双人复核；另外周五下午四点前提交周报',
    summary: '人工发布与周报规则', confidence: 0.9,
  })
  const owner = store.getMemory(saved.id)
  const specs = buildS2ToolSpecs({ store, state: createState(), ctx: {}, config: {} })
  const split = specs.find((s) => s.name === 'memory_split')
  const bridge = createUiBridge({
    store, config: configSnapshot({}), manual,
    ...(withService ? { splitProposals } : {}),
  })
  return {
    store, manual, splitProposals, owner, specs, split, bridge,
    snapshot: () => JSON.stringify([...store.memories.m.entries()].sort(([a], [b]) => a.localeCompare(b))),
  }
}

const A4_OWNER_PARTS = [
  { content: '部署必须走灰度和双人复核', summary: '发布规则' },
  { content: '周五下午四点前提交周报', summary: '周报截止' },
]
async function askSplit(fx, parts = A4_OWNER_PARTS, extra = {}) {
  return fx.split.execute({ memoryId: fx.owner.id, parts, ...extra })
}

await ta('A4 派生记忆仍由 memory_split 直接拆；人工记忆只生成待审批申请且原文/条目不变', async () => {
  const fx = await splitFixture()
  const { store, owner, split } = fx
  const derived = await v3mem(store, { domain: owner.domain, domainKey: owner.domainKey, content: '派生原文：两件事', summary: '派生', confidence: 0.7 })
  const direct = await split.execute({ memoryId: derived.id, parts: [{ content: '派生一' }, { content: '派生二' }] })
  assert.equal(direct.status, 'split')
  assert.equal(direct.created.length, 2)
  assert.equal(store.getMemory(derived.id).mergedInto, direct.created[0])
  assert.equal(store.getMemory(derived.id).version, 2)
  for (const id of direct.created) assert.equal(store.getMemory(id).origin, 'derived')
  assert.equal(store.listSplitProposals().length, 0, '派生直接拆分不产生拆分申请')

  const ownerBefore = JSON.stringify(store.getMemory(owner.id))
  const idsBefore = [...store.memories.m.keys()].sort()
  const asked = await askSplit(
    fx,
    [{ content: '  部署必须走灰度和双人复核  ' }, { content: '周五下午四点前提交周报', summary: '周报截止', confidence: 0.8 }],
    { reason: '两件不相干的事' },
  )
  assert.equal(asked.status, 'owner-approval-required')
  assert.ok(String(asked.proposalId).startsWith('sprop-'), '返回申请 id 供面板定位')
  assert.deepEqual(asked.created, [], '待审批阶段不能返回新建的记忆')
  assert.equal(asked.sourceId, owner.id)
  assert.equal(JSON.stringify(store.getMemory(owner.id)), ownerBefore, '批准前人工原文、版本、归属等一律不变')
  assert.deepEqual([...store.memories.m.keys()].sort(), idsBefore, '待审批申请不新建任何记忆')
  const rec = store.getSplitProposal(asked.proposalId)
  assert.equal(rec.status, 'pending')
  assert.equal(rec.sourceId, owner.id)
  assert.equal(rec.sourceVersion, 1)
  assert.equal(rec.sourceContent, owner.content)
  assert.equal(rec.sourceFingerprint, owner.fingerprint)
  assert.equal(rec.reason, '两件不相干的事')
  assert.equal(rec.requestedBy, 's2-split')
  assert.equal(rec.decidedAt, null)
  assert.equal(rec.decidedBy, null)
  assert.equal(rec.decideNote, null)
  assert.equal(rec.plannedPartIds, null)
  assert.equal(rec.resultPartIds, null)
  assert.equal(rec.parts.length, 2)
  assert.deepEqual(Object.keys(rec.parts[0]).sort(), ['content', 'domain', 'domainKey', 'summary'])
  assert.equal(rec.parts[0].content, '部署必须走灰度和双人复核', 'parts 正文去首尾空白')
  assert.equal(rec.parts[0].summary, '')
  assert.equal(rec.parts[0].domain, owner.domain)
  assert.equal(rec.parts[0].domainKey, owner.domainKey)
  assert.equal(rec.parts[1].summary, '周报截止')
  assert.equal(rec.parts[1].confidence, 0.8)
  assert.equal(store.listSplitProposals({ status: 'pending' }).length, 1)
  assert.equal(JSON.stringify(store.getMemory(owner.id)), ownerBefore)
  // 申请不能偷带 id/mergedInto 等字段：写入后源条和其他记忆原样
  assert.equal(store.getMemory(owner.id).mergedInto, null)
})

await ta('A4 申请 parts 白名单规范化：夹带字段丢弃；相同申请幂等复用；派生记忆不能提申请', async () => {
  const fx = await splitFixture()
  const { store, owner, split, splitProposals, bridge } = fx
  const asked = await split.execute({
    memoryId: owner.id,
    parts: [
      { content: '部署必须走灰度和双人复核', domain: owner.domain, origin: 'derived', id: 'mem-evil', mergedInto: 'mem-other', version: 99, extra: 'x' },
      { content: '周五下午四点前提交周报', domainKey: owner.domainKey, actor: 'owner' },
    ],
  })
  const rec = store.getSplitProposal(asked.proposalId)
  assert.deepEqual(Object.keys(rec.parts[0]).sort(), ['content', 'domain', 'domainKey', 'summary'])
  assert.deepEqual(Object.keys(rec.parts[1]).sort(), ['content', 'domain', 'domainKey', 'summary'])
  assert.equal(rec.parts[0].origin, undefined)
  assert.equal(rec.parts[0].id, undefined)
  assert.equal(rec.parts[0].mergedInto, undefined)
  assert.equal(rec.parts[1].actor, undefined)
  const again = await askSplit(fx, [{ content: '部署必须走灰度和双人复核' }, { content: '周五下午四点前提交周报' }])
  assert.equal(again.proposalId, asked.proposalId, '相同源版本 + 相同 parts 的重复申请复用同一条 pending')
  assert.equal(store.listSplitProposals().length, 1)
  const changed = await askSplit(fx, [{ content: '部署必须走灰度和双人复核' }, { content: '周五下午四点前提交周报', summary: '周报' }])
  assert.notEqual(changed.proposalId, asked.proposalId, 'parts 不同则是另一条申请')
  assert.equal(store.listSplitProposals().length, 2)
  const listed = await bridge.handlers['splitProposals.list']()
  assert.equal(listed.length, 2)
  for (const p of listed) {
    assert.equal('plannedPartIds' in p, false, '不向面板暴露 WAL 字段')
    assert.equal('sourceFingerprint' in p, false, '不向面板暴露内部指纹')
    assert.equal(p.source.id, owner.id)
    assert.equal(p.source.origin, 'owner')
    assert.equal(p.applicable, true)
    assert.equal(p.stale, false)
    assert.equal(p.staleReason, null)
    assert.equal(p.parts.length, 2)
    for (const part of p.parts) {
      assert.ok(Object.keys(part).every((k) => ['content', 'summary', 'confidence', 'domain', 'domainKey'].includes(k)))
    }
  }
  const derived = await v3mem(store, { domain: owner.domain, domainKey: owner.domainKey, content: '派生直拆即可', summary: '派生', confidence: 0.5 })
  await assert.rejects(() => splitProposals.request({ sourceId: derived.id, parts: A4_OWNER_PARTS }), /only for owner manual memories/)
  assert.equal(store.listSplitProposals().length, 2)
  assert.equal(store.getMemory(derived.id).mergedInto, null)
  // 服务层去重（不依赖 S2 工具回执缓存）：同一源版本 + 规范化后相同的 parts 复用同一条 pending；
  // 带夹带字段或不同摘要则视为不同申请。
  const serviceParts = [{ content: '服务层拆一' }, { content: '服务层拆二' }]
  const s1 = await splitProposals.request({ sourceId: owner.id, parts: serviceParts, reason: 'A' })
  const s2 = await splitProposals.request({ sourceId: owner.id, parts: [{ content: '服务层拆一', origin: 'owner', id: 'evil' }, { content: '服务层拆二', summary: '' }] })
  assert.equal(s2.id, s1.id, '服务层对规范化后相同的 parts 去重')
  assert.equal(s2.reason, 'A', '复用已有 pending，不覆盖首条申请的理由')
  const s3 = await splitProposals.request({ sourceId: owner.id, parts: [{ content: '服务层拆一', summary: '补充' }, { content: '服务层拆二' }] })
  assert.notEqual(s3.id, s1.id)
  assert.equal(store.listSplitProposals({ status: 'pending' }).length, 4)
})

await ta('A4 非法 parts 一律拒绝：空/条数/超长/跨域/非法 confidence，不写申请且不改任何记忆', async () => {
  const fx = await splitFixture()
  const { store, owner, split, splitProposals } = fx
  const before = fx.snapshot()
  const otherDomain = owner.domain === 'owner' ? 'project' : 'owner'
  const bad = [
    { name: '缺 content', parts: [{ content: '甲' }, { content: '   ' }], re: /each part needs content|non-empty content/ },
    { name: '空数组', parts: [], re: /memoryId and parts\[\] are required/ },
    { name: '只有一条', parts: [{ content: '只有一条' }], re: /at least 2 parts/ },
    { name: '超过上限', parts: Array.from({ length: 21 }, (_, i) => ({ content: '第' + (i + 1) + '条独立的事' })), re: /at most 20 parts/ },
    { name: '正文超长', parts: [{ content: '甲'.repeat(4001) }, { content: '乙' }], re: /content too long/ },
    { name: '摘要超长', parts: [{ content: '甲' }, { content: '乙', summary: '摘'.repeat(201) }], re: /summary too long/ },
    { name: '摘要非字符串', parts: [{ content: '甲' }, { content: '乙', summary: 123 }], re: /summary must be a string/ },
    { name: '跨 domain', parts: [{ content: '甲' }, { content: '乙', domain: otherDomain }], re: /differs from source domain|refusing cross-domain/ },
    { name: '跨 domainKey', parts: [{ content: '甲' }, { content: '乙', domainKey: owner.domainKey + '-evil' }], re: /domainKey differs|refusing cross-domain/ },
    { name: 'confidence>1', parts: [{ content: '甲' }, { content: '乙', confidence: 1.5 }], re: /confidence must be a number between 0 and 1/ },
    { name: 'confidence<0', parts: [{ content: '甲' }, { content: '乙', confidence: -0.1 }], re: /confidence must be a number between 0 and 1/ },
    { name: 'confidence NaN', parts: [{ content: '甲' }, { content: '乙', confidence: Number.NaN }], re: /confidence must be a number between 0 and 1/ },
    { name: 'part 非对象', parts: [{ content: '甲' }, '乙'], re: /each part needs content|must be an object/ },
  ]
  for (const c of bad) {
    await assert.rejects(() => split.execute({ memoryId: owner.id, parts: c.parts, reason: c.name }), c.re, c.name)
    assert.equal(store.listSplitProposals().length, 0, c.name + '：非法 parts 不能生成申请')
    assert.equal(fx.snapshot(), before, c.name + '：非法 parts 不能改动任何记忆')
  }
  await assert.rejects(() => splitProposals.request({ sourceId: owner.id, parts: 'not-array' }), /parts must be an array/)
  assert.equal(store.listSplitProposals().length, 0)
  assert.equal(fx.snapshot(), before)
})

await ta('A4 面板列表附源记忆与可应用状态；源记忆版本或正文变化后过期，批准被拒且不拆', async () => {
  const fx = await splitFixture()
  const { store, owner, manual, bridge } = fx
  const asked = await askSplit(fx)
  let list = await bridge.handlers['splitProposals.list']()
  assert.equal(list.length, 1)
  let p = list[0]
  assert.equal(p.id, asked.proposalId)
  assert.equal(p.sourceId, owner.id)
  assert.equal(p.sourceVersion, 1)
  assert.equal(p.sourceContent, owner.content)
  assert.equal(p.status, 'pending')
  assert.equal(p.reason, '')
  assert.equal(p.requestedBy, 's2-split')
  assert.equal(p.decidedAt, null)
  assert.equal(p.decidedBy, null)
  assert.equal(p.decideNote, null)
  assert.equal(p.resultPartIds, null)
  assert.equal(p.systemDecided, false)
  assert.equal(p.applicable, true)
  assert.equal(p.stale, false)
  assert.equal(p.staleReason, null)
  assert.equal(p.staleCode, null)
  assert.equal(p.decideCode, null)
  assert.equal(p.source.id, owner.id)
  assert.equal(p.source.content, owner.content)
  assert.equal(p.source.origin, 'owner')
  assert.equal(p.source.version, 1)
  assert.deepEqual(p.parts.map((x) => x.content), ['部署必须走灰度和双人复核', '周五下午四点前提交周报'])
  assert.equal(p.parts[0].summary, '发布规则')

  // (a) 正文修改 → 版本 +1：旧申请 parts 过期，批准被拒且状态/原文都不动
  const edited = await manual.edit({ id: owner.id, expectVersion: owner.version, content: '人工改写：部署改为直接上线；周五周报照旧' })
  assert.equal(edited.version, 2)
  const afterEdit = fx.snapshot()
  list = await bridge.handlers['splitProposals.list']()
  p = list[0]
  assert.equal(p.status, 'pending')
  assert.equal(p.applicable, false)
  assert.equal(p.stale, true)
  assert.equal(p.staleCode, 'source-version-changed', '过期原因提供稳定码，面板不猜测诊断文本语言')
  assert.match(p.staleReason, /version 2/)
  assert.match(p.staleReason, /stale/)
  assert.equal(p.sourceContent, owner.content, '申请仍保存提交时的原文快照')
  assert.equal(p.source.content, '人工改写：部署改为直接上线；周五周报照旧', 'source 是实时白名单快照')
  assert.equal(p.source.version, 2)
  await assert.rejects(
    () => bridge.handlers['splitProposals.approve']({ id: p.id, note: '照批' }),
    (err) => err.code === 'MEMORY_SPLIT_STALE' && /cannot be applied/.test(err.message) && /version 2/.test(err.message),
  )
  assert.equal(fx.snapshot(), afterEdit, '过期批准被拒：不新建条、不改源记忆')
  let raw = store.getSplitProposal(p.id)
  assert.equal(raw.status, 'pending', '过期被拒后申请保持待定，仍可由 owner 拒绝')
  assert.equal(raw.plannedPartIds, null)
  assert.equal(raw.resultPartIds, null)
  assert.equal(raw.decidedBy, null)
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  const rejected = await bridge.handlers['splitProposals.reject']({ id: p.id, note: '原文已改，旧申请作废' })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.decidedBy, 'owner')
  assert.equal(rejected.decideNote, '原文已改，旧申请作废')
  assert.equal(rejected.decideCode, null, 'owner 的拒绝由人工备注表达，不伪造系统原因码')
  assert.equal(fx.snapshot(), afterEdit, '拒绝过期申请也不改原文')
  list = await bridge.handlers['splitProposals.list']()
  assert.equal(list[0].applicable, false)
  assert.equal(list[0].stale, false)
  assert.equal(list[0].staleReason, null)
  assert.equal(list[0].source.content, '人工改写：部署改为直接上线；周五周报照旧')
  await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: p.id }), /already rejected/)
  assert.equal(fx.snapshot(), afterEdit)

  // (b) 只改元数据（版本 +1，正文未变）也算过期
  const fx2 = await splitFixture()
  const asked2 = await askSplit(fx2)
  const metaEdited = await fx2.manual.edit({ id: fx2.owner.id, expectVersion: fx2.owner.version, summary: '只改了摘要' })
  assert.equal(metaEdited.version, 2)
  const afterMeta = fx2.snapshot()
  const p2 = (await fx2.bridge.handlers['splitProposals.list']()).find((x) => x.id === asked2.proposalId)
  assert.equal(p2.applicable, false)
  assert.equal(p2.stale, true)
  assert.equal(p2.staleCode, 'source-version-changed')
  assert.match(p2.staleReason, /version 2/)
  await assert.rejects(() => fx2.bridge.handlers['splitProposals.approve']({ id: asked2.proposalId }), (err) => err.code === 'MEMORY_SPLIT_STALE')
  assert.equal(fx2.snapshot(), afterMeta)
  assert.equal(fx2.store.getSplitProposal(asked2.proposalId).status, 'pending')

  // (c) 版本没变但正文被绕过改写（同版本篡改）→ 仍按正文/指纹识别为过期
  const fx3 = await splitFixture()
  const asked3 = await askSplit(fx3)
  await fx3.store.memories.update(fx3.owner.id, (cur) => ({ ...cur, content: cur.content + '。' }))
  const afterTamper = fx3.snapshot()
  const p3 = (await fx3.bridge.handlers['splitProposals.list']()).find((x) => x.id === asked3.proposalId)
  assert.equal(p3.applicable, false)
  assert.equal(p3.stale, true)
  assert.equal(p3.staleCode, 'source-content-changed')
  assert.match(p3.staleReason, /content changed/)
  await assert.rejects(
    () => fx3.bridge.handlers['splitProposals.approve']({ id: asked3.proposalId }),
    (err) => err.code === 'MEMORY_SPLIT_STALE' && /content changed/.test(err.message),
  )
  assert.equal(fx3.snapshot(), afterTamper)
  assert.equal(fx3.store.getMemory(fx3.owner.id).mergedInto, null)
  assert.equal(fx3.store.getSplitProposal(asked3.proposalId).status, 'pending')

  // (d) 磁盘上的申请 parts 被外部改坏（跨域）→ 按现态校验拒绝应用
  const fx4 = await splitFixture()
  const asked4 = await askSplit(fx4)
  const otherDomain4 = fx4.owner.domain === 'owner' ? 'project' : 'owner'
  await fx4.store.splitproposals.update(asked4.proposalId, (cur) => ({ ...cur, parts: cur.parts.map((x, i) => (i === 1 ? { ...x, domain: otherDomain4 } : x)) }))
  const before4 = fx4.snapshot()
  const p4 = (await fx4.bridge.handlers['splitProposals.list']()).find((x) => x.id === asked4.proposalId)
  assert.equal(p4.applicable, false)
  assert.equal(p4.stale, true)
  assert.equal(p4.staleCode, 'parts-invalid')
  assert.match(p4.staleReason, /differs from source domain|cross-domain/)
  await assert.rejects(
    () => fx4.bridge.handlers['splitProposals.approve']({ id: asked4.proposalId }),
    (err) => err.code === 'MEMORY_SPLIT_INVALID' && /differs from source domain|cross-domain/.test(err.message),
  )
  assert.equal(fx4.snapshot(), before4)
  assert.equal(fx4.store.getSplitProposal(asked4.proposalId).status, 'pending')
})

await ta('A4 批准：owner 原样执行 parts、保留人工身份、只作用一次、结清 findings；删除记录不回滚记忆', async () => {
  const fx = await splitFixture()
  const { store, owner, bridge } = fx
  const bystander = await v3mem(store, { domain: 'project', domainKey: 'D:\\p', content: '旁观看板', summary: '旁观', confidence: 0.4 })
  const bystanderBefore = JSON.stringify(store.getMemory(bystander.id))
  await store.addFinding({ id: 'fd-a4-split', type: 'redundant', status: 'open', summary: '人工条混了多件事，应拆分', memoryIds: [owner.id], createdAt: Date.now() })
  const ownerBefore = JSON.parse(JSON.stringify(store.getMemory(owner.id)))
  const asked = await askSplit(fx, [
    { content: '部署必须走灰度和双人复核', summary: '发布规则', confidence: 0.8 },
    { content: '周五下午四点前提交周报' },
    { content: '发布窗口只在周二和周四', confidence: 0.9, domain: owner.domain, domainKey: owner.domainKey },
  ], { reason: '一条人工记忆装了三件事' })
  const listed0 = await bridge.handlers['splitProposals.list']()
  assert.equal(listed0.find((x) => x.id === asked.proposalId).applicable, true)
  // 夹带 content/parts 想改写申请：桥接只批准原申请，不采用调用方传入的任何 parts 改写
  const res = await bridge.handlers['splitProposals.approve']({
    id: asked.proposalId, note: '同意拆分', content: '篡改后的合并正文', parts: [{ content: '篡改' }], memoryId: 'mem-evil',
  })
  assert.equal(res.sourceId, owner.id)
  assert.equal(res.origin, 'owner')
  assert.equal(res.created.length, 3)
  assert.equal(new Set(res.created).size, 3)
  assert.equal(res.proposal.status, 'approved')
  assert.equal(res.proposal.decidedBy, 'owner')
  assert.equal(res.proposal.decideNote, '同意拆分')
  assert.ok(res.proposal.decidedAt > 0)
  assert.deepEqual(res.proposal.resultPartIds, res.created)
  assert.equal('plannedPartIds' in res.proposal, false, '审批结果不向面板暴露 WAL 字段')
  assert.equal('sourceFingerprint' in res.proposal, false)
  assert.equal(store.getSplitProposal(asked.proposalId).plannedPartIds.length, 3)
  const expectedContents = ['部署必须走灰度和双人复核', '周五下午四点前提交周报', '发布窗口只在周二和周四']
  const expectedSummaries = ['发布规则', '周五下午四点前提交周报', '发布窗口只在周二和周四']
  const expectedConf = [0.8, ownerBefore.confidence, Math.min(0.9, ownerBefore.confidence)]
  res.created.forEach((id, i) => {
    const m = store.getMemory(id)
    assert.ok(m, '拆出条 ' + id + ' 已写入')
    assert.equal(m.origin, 'owner')
    assert.equal(m.domain, ownerBefore.domain)
    assert.equal(m.domainKey, ownerBefore.domainKey)
    assert.equal(m.content, expectedContents[i], '拆出条正文原样来自申请 parts')
    assert.equal(m.summary, expectedSummaries[i])
    assert.equal(m.confidence, expectedConf[i], '拆出条置信度不高于原条')
    assert.equal(m.validity, ownerBefore.validity)
    assert.equal(m.needsReview, ownerBefore.needsReview)
    assert.deepEqual(m.provenance, ownerBefore.provenance)
    assert.equal(m.mergedInto, null)
    assert.equal(m.version, 1)
  })
  // 源条：原文没有变，只是退场并指向第一条；版本只升一次
  const src = store.getMemory(owner.id)
  assert.equal(src.content, ownerBefore.content)
  assert.equal(src.summary, ownerBefore.summary)
  assert.equal(src.origin, 'owner')
  assert.equal(src.mergedInto, res.created[0])
  assert.equal(src.version, ownerBefore.version + 1)
  assert.equal(JSON.stringify(store.getMemory(bystander.id)), bystanderBefore, '旁观记忆完全不受影响')
  assert.equal(store.openFindings().length, 0, '挂在源条上的 open finding 被结清')
  assert.equal(store.findings.get('fd-a4-split').status, 'applied')
  // 面板列表：已批准记录保留结果 ids，不再是可应用
  let list = await bridge.handlers['splitProposals.list']()
  let p = list.find((x) => x.id === asked.proposalId)
  assert.equal(p.status, 'approved')
  assert.deepEqual(p.resultPartIds, res.created)
  assert.equal(p.applicable, false)
  assert.equal(p.stale, false)
  assert.equal(p.staleReason, null)
  assert.equal(p.systemDecided, false)
  assert.equal(p.plannedPartIds, undefined, '不向面板暴露 WAL 字段')
  assert.equal(p.source.mergedInto, res.created[0], 'source 实时快照反映源条已退场')
  assert.equal(p.parts.length, 3, '申请记录的 parts 原样保留供查看')
  // 重复点击批准：拒绝且不再拆/不再升版本/不再建条
  const afterApprove = fx.snapshot()
  const countAfter = store.memories.size
  await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId, note: '再点一次' }), /already approved/)
  assert.equal(fx.snapshot(), afterApprove, '重复批准不改动任何记忆（含版本与 updatedAt）')
  assert.equal(store.memories.size, countAfter)
  assert.equal(store.getMemory(owner.id).version, ownerBefore.version + 1)
  for (const id of res.created) assert.equal(store.getMemory(id).version, 1)
  assert.equal(store.getSplitProposal(asked.proposalId).decideNote, '同意拆分')
  // 已批准申请不能再拒绝
  await assert.rejects(() => bridge.handlers['splitProposals.reject']({ id: asked.proposalId }), /already approved/)
  assert.equal(fx.snapshot(), afterApprove)
  // 删除已批准申请记录：只删记录，不动记忆
  const del = await bridge.handlers['splitProposals.delete']({ id: asked.proposalId })
  assert.deepEqual(del, { id: asked.proposalId, removed: true })
  assert.equal(store.getSplitProposal(asked.proposalId), null)
  assert.equal(fx.snapshot(), afterApprove, '删除申请记录不能回滚已生效的拆分')
  await assert.rejects(() => bridge.handlers['splitProposals.delete']({ id: asked.proposalId }), /not found/)
  list = await bridge.handlers['splitProposals.list']()
  assert.equal(list.length, 0)
})

await ta('A4 并发批准：多击只拆一次；批准/拒绝并发恰好一个决定生效且状态与记忆一致', async () => {
  const fx = await splitFixture()
  const { store, owner, bridge } = fx
  const asked = await askSplit(fx)
  const results = await Promise.allSettled([
    bridge.handlers['splitProposals.approve']({ id: asked.proposalId, note: '点击1' }),
    bridge.handlers['splitProposals.approve']({ id: asked.proposalId, note: '点击2' }),
    bridge.handlers['splitProposals.approve']({ id: asked.proposalId, note: '点击3' }),
  ])
  const ok = results.filter((r) => r.status === 'fulfilled')
  const bad = results.filter((r) => r.status === 'rejected')
  assert.equal(ok.length, 1, '三次并发批准恰好一次成功')
  assert.equal(bad.length, 2)
  for (const b of bad) assert.match(String(b.reason?.message), /already approved/)
  const created = ok[0].value.created
  assert.equal(created.length, 2)
  assert.equal(store.memories.size, 3, '只有源条 + 拆出 2 条，没有重复拆')
  assert.equal(store.getMemory(owner.id).mergedInto, created[0])
  assert.equal(store.getMemory(owner.id).version, 2)
  for (const id of created) {
    assert.equal(store.getMemory(id).origin, 'owner')
    assert.equal(store.getMemory(id).version, 1)
  }
  assert.deepEqual(store.getSplitProposal(asked.proposalId).resultPartIds, created)
  assert.equal(store.listSplitProposals().length, 1)
  assert.equal(store.getMemory(owner.id).content, owner.content, '并发批准后源条正文仍不变')

  for (const order of [['approve', 'reject'], ['reject', 'approve']]) {
    const f = await splitFixture()
    const a = await askSplit(f)
    const ops = {
      approve: () => f.bridge.handlers['splitProposals.approve']({ id: a.proposalId }),
      reject: () => f.bridge.handlers['splitProposals.reject']({ id: a.proposalId, note: '并发拒绝' }),
    }
    const settled = await Promise.allSettled(order.map((k) => ops[k]()))
    const finalRec = f.store.getSplitProposal(a.proposalId)
    const fulfilled = settled.filter((r) => r.status === 'fulfilled').length
    assert.equal(fulfilled, 1, order.join(' vs ') + '：恰好一个决定生效')
    if (finalRec.status === 'approved') {
      assert.equal(settled[order.indexOf('approve')].status, 'fulfilled')
      assert.equal(settled[order.indexOf('reject')].status, 'rejected')
      assert.equal(f.store.memories.size, 3)
      assert.equal(f.store.getMemory(f.owner.id).mergedInto, finalRec.resultPartIds[0])
      assert.equal(f.store.getMemory(f.owner.id).version, 2)
    } else {
      assert.equal(finalRec.status, 'rejected')
      assert.equal(settled[order.indexOf('reject')].status, 'fulfilled')
      assert.equal(settled[order.indexOf('approve')].status, 'rejected')
      assert.equal(f.store.memories.size, 1, '拒绝胜出时不新建任何条')
      assert.equal(f.store.getMemory(f.owner.id).mergedInto, null)
      assert.equal(f.store.getMemory(f.owner.id).version, 1)
      assert.equal(f.store.getMemory(f.owner.id).content, f.owner.content)
    }
  }
})

await ta('A4 拒绝不改源记忆；pending 必须先驳回才能删除；重复拒绝/批准均拒绝且不覆盖决定', async () => {
  const fx = await splitFixture()
  const { store, owner, bridge } = fx
  const asked = await askSplit(fx)
  const before = fx.snapshot()
  const recBefore = JSON.stringify(store.getSplitProposal(asked.proposalId))
  await assert.rejects(() => bridge.handlers['splitProposals.delete']({ id: asked.proposalId }), /pending.*reject/i)
  assert.equal(JSON.stringify(store.getSplitProposal(asked.proposalId)), recBefore, '试图删除 pending 不能改记录')
  assert.equal(fx.snapshot(), before)
  const rejected = await bridge.handlers['splitProposals.reject']({ id: asked.proposalId, note: ' 不想拆，保持原文  ' })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.decidedBy, 'owner')
  assert.equal(rejected.decideNote, '不想拆，保持原文')
  assert.ok(rejected.decidedAt > 0)
  assert.equal(rejected.resultPartIds, null)
  assert.equal('plannedPartIds' in rejected, false, '拒绝结果不向面板暴露 WAL 字段')
  assert.equal('sourceFingerprint' in rejected, false, '拒绝结果不向面板暴露内部指纹')
  assert.equal(fx.snapshot(), before, '拒绝不得改源记忆、不新建条、不升版本')
  assert.equal(store.getMemory(owner.id).version, 1)
  assert.equal(store.getMemory(owner.id).mergedInto, null)
  const list = await bridge.handlers['splitProposals.list']()
  assert.equal(list.length, 1)
  assert.equal(list[0].status, 'rejected')
  assert.equal(list[0].applicable, false)
  assert.equal(list[0].stale, false)
  assert.equal(list[0].staleReason, null)
  assert.equal(list[0].source.content, owner.content)
  assert.equal(list[0].systemDecided, false)
  await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }), /already rejected/)
  await assert.rejects(() => bridge.handlers['splitProposals.reject']({ id: asked.proposalId, note: '再点一次' }), /already rejected/)
  assert.equal(fx.snapshot(), before)
  assert.equal(store.getSplitProposal(asked.proposalId).decideNote, '不想拆，保持原文', '重复拒绝不能覆盖第一次的决定说明')
  const removed = await bridge.handlers['splitProposals.delete']({ id: asked.proposalId })
  assert.deepEqual(removed, { id: asked.proposalId, removed: true })
  assert.equal(store.getSplitProposal(asked.proposalId), null)
  assert.equal(fx.snapshot(), before)
  // 同一源条可以再提交新的申请（旧申请已驳回/删除）。直接走服务，避开同一 S2 运行内
  // "相同工具参数返回同一回执"的幂等缓存（那是运行级回执，不是申请记录还存在）。
  assert.equal((await askSplit(fx)).proposalId, asked.proposalId, '同一 S2 运行内相同调用返回的是原回执（不落库）')
  assert.equal(store.getSplitProposal(asked.proposalId), null, '回执不是申请记录：不会把已删除的申请复活')
  const again = await fx.splitProposals.request({ sourceId: owner.id, parts: A4_OWNER_PARTS.map((p) => ({ ...p })), reason: '重新提交' })
  assert.notEqual(again.id, asked.proposalId)
  assert.ok(String(again.id).startsWith('sprop-'))
  assert.equal(store.listSplitProposals({ status: 'pending' }).length, 1)
  assert.equal(again.status, 'pending')
})

await ta('A4 审批崩溃恢复：意图后崩/落地后崩/孤儿半成品都恰好完成一次；在途源变则系统驳回', async () => {
  // (a) 写完批准意图后崩溃（apply 未执行）：决定已落盘，下一次读取自动推完
  {
    const fx = await splitFixture()
    const { store, owner, bridge } = fx
    const asked = await askSplit(fx)
    const orig = store.applyProposalSplit.bind(store)
    store.applyProposalSplit = async () => { throw new Error('simulated crash before apply') }
    const before = fx.snapshot()
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId, note: '批准' }), /simulated crash before apply/)
    let raw = store.getSplitProposal(asked.proposalId)
    assert.equal(raw.status, 'approved', '意图已落盘：owner 的决定不因崩溃丢失')
    assert.equal(raw.decidedBy, 'owner')
    assert.equal(raw.resultPartIds, null, '完成标记还没写')
    assert.equal(raw.plannedPartIds.length, 2)
    assert.equal(fx.snapshot(), before, '崩溃时还没动任何记忆')
    store.applyProposalSplit = orig
    let calls = 0
    store.applyProposalSplit = async (args) => { calls++; return orig(args) }
    const list = await bridge.handlers['splitProposals.list']()
    const p = list.find((x) => x.id === asked.proposalId)
    assert.equal(p.status, 'approved')
    assert.deepEqual(p.resultPartIds, raw.plannedPartIds)
    assert.equal(p.applicable, false)
    assert.equal(p.stale, false)
    assert.equal(calls, 1)
    const src = store.getMemory(owner.id)
    assert.equal(src.mergedInto, raw.plannedPartIds[0])
    assert.equal(src.version, 2)
    assert.equal(src.content, owner.content)
    assert.equal(store.memories.size, 3)
    for (const id of raw.plannedPartIds) {
      assert.equal(store.getMemory(id).origin, 'owner')
      assert.equal(store.getMemory(id).version, 1)
    }
    const after = fx.snapshot()
    await bridge.handlers['splitProposals.list']()
    await bridge.handlers['splitProposals.list']()
    assert.equal(calls, 1, '完成后的记录不再触发 applyProposalSplit')
    assert.equal(fx.snapshot(), after, '重复读取不新建条、不再升版本')
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }), /already approved/)
    assert.equal(fx.snapshot(), after)
  }
  // (b) 拆分已落地但完成标记未写（apply 返回后崩溃）：重放识别已完成，不建第二批
  {
    const fx = await splitFixture()
    const { store, owner, bridge } = fx
    const asked = await askSplit(fx)
    const beforeSrc = JSON.parse(JSON.stringify(store.getMemory(owner.id)))
    const orig = store.applyProposalSplit.bind(store)
    store.applyProposalSplit = async (args) => { await orig(args); throw new Error('simulated crash after apply') }
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId, note: '批准' }), /simulated crash after apply/)
    const raw = store.getSplitProposal(asked.proposalId)
    assert.equal(raw.status, 'approved')
    assert.equal(raw.resultPartIds, null)
    assert.equal(store.getMemory(owner.id).mergedInto, raw.plannedPartIds[0])
    assert.equal(store.memories.size, 3)
    store.applyProposalSplit = orig
    const afterApply = fx.snapshot()
    const list = await bridge.handlers['splitProposals.list']()
    const p = list.find((x) => x.id === asked.proposalId)
    assert.equal(p.status, 'approved')
    assert.deepEqual(p.resultPartIds, raw.plannedPartIds)
    assert.equal(fx.snapshot(), afterApply, '重放识别已完成：不新建第二批、不再升源条版本')
    assert.equal(store.memories.size, 3)
    assert.equal(store.getMemory(owner.id).version, beforeSrc.version + 1)
    assert.equal(store.getMemory(owner.id).content, beforeSrc.content)
    for (const id of raw.plannedPartIds) assert.equal(store.getMemory(id).version, 1)
  }
  // (c) 半成品：上次崩溃只留下部分孤儿条（源条尚未 mergedInto）→ 清掉孤儿后按申请重建
  {
    const fx = await splitFixture()
    const { store, owner, bridge } = fx
    const asked = await askSplit(fx)
    const orig = store.applyProposalSplit.bind(store)
    store.applyProposalSplit = async () => { throw new Error('simulated crash before apply') }
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }), /simulated crash before apply/)
    store.applyProposalSplit = orig
    const planned = store.getSplitProposal(asked.proposalId).plannedPartIds
    const orphan = await store.createMemory({ id: planned[0], domain: owner.domain, domainKey: owner.domainKey, content: '崩溃残留的半成品', summary: '半成品', confidence: 0.5, validity: 'valid', needsReview: false, provenance: { sessionId: 's', seqStart: 1, seqEnd: 2 }, sessionId: 's', origin: 'owner' })
    assert.equal(orphan.id, planned[0])
    assert.equal(store.memories.size, 2)
    const list = await bridge.handlers['splitProposals.list']()
    const p = list.find((x) => x.id === asked.proposalId)
    assert.equal(p.status, 'approved')
    assert.deepEqual(p.resultPartIds, planned)
    assert.equal(store.memories.size, 3, '孤儿半成品被清掉后按申请原样重建两条')
    assert.equal(store.getMemory(planned[0]).content, '部署必须走灰度和双人复核', '拆出条内容来自申请 parts，不是崩溃残留')
    assert.equal(store.getMemory(planned[0]).version, 1)
    assert.equal(store.getMemory(owner.id).mergedInto, planned[0])
    assert.equal(store.getMemory(owner.id).version, 2)
  }
  // (d) 意图在途时源记忆被 owner 改写 → 恢复时系统驳回并说明，不拆、不留半成品
  {
    const fx = await splitFixture()
    const { store, owner, manual, bridge } = fx
    const asked = await askSplit(fx)
    const orig = store.applyProposalSplit.bind(store)
    store.applyProposalSplit = async () => { throw new Error('simulated crash before apply') }
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId, note: '批准' }), /simulated crash/)
    store.applyProposalSplit = orig
    const edited = await manual.edit({ id: owner.id, expectVersion: owner.version, content: '在途期间 owner 改写了原文' })
    assert.equal(edited.version, 2)
    const afterEdit = fx.snapshot()
    const list = await bridge.handlers['splitProposals.list']()
    const p = list.find((x) => x.id === asked.proposalId)
    assert.equal(p.status, 'rejected', '推不动的在途意图转为系统驳回')
    assert.equal(p.decidedBy, 'system')
    assert.equal(p.systemDecided, true)
    assert.equal(p.decideCode, 'recovery-failed', '恢复失败的意图提供稳定码，面板不直接当英文展示中文决定备注')
    assert.match(p.decideNote, /could not be completed/)
    assert.match(p.decideNote, /stale|changed/)
    assert.equal(p.resultPartIds, null)
    assert.equal(p.applicable, false)
    assert.equal(p.stale, false)
    assert.equal(fx.snapshot(), afterEdit, '不拆、不新建、不回滚 owner 的改写')
    assert.equal(store.getMemory(owner.id).mergedInto, null)
    assert.equal(store.getMemory(owner.id).version, 2)
    assert.equal(store.memories.size, 1)
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }), /already rejected/)
    assert.equal(fx.snapshot(), afterEdit)
  }
  // (e) 意图在途时 owner 点拒绝 → 先恢复出已批准结果，再拒绝"已批准"
  {
    const fx = await splitFixture()
    const { store, owner, bridge } = fx
    const asked = await askSplit(fx)
    const orig = store.applyProposalSplit.bind(store)
    store.applyProposalSplit = async () => { throw new Error('simulated crash before apply') }
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }), /simulated crash/)
    store.applyProposalSplit = orig
    await assert.rejects(() => bridge.handlers['splitProposals.reject']({ id: asked.proposalId, note: '想拒绝' }), /already approved/)
    const raw = store.getSplitProposal(asked.proposalId)
    assert.equal(raw.status, 'approved')
    assert.equal(raw.resultPartIds.length, 2)
    assert.equal(raw.decideNote, '', '原来批准的说明不被后来的拒绝覆盖')
    assert.equal(store.getMemory(owner.id).mergedInto, raw.resultPartIds[0])
    assert.equal(store.memories.size, 3)
  }
})

await ta('A4 缺服务/缺表/直接拆仍失败关闭：agent 无法绕过审批；store 原语对越权 parts 纵深拒绝', async () => {
  // 缺 splitproposals 表：memory_split 对人工记忆拒绝且不改任何东西；派生直接拆不受影响
  {
    const fx = await splitFixture({ withTable: false })
    const { store, owner, split, splitProposals } = fx
    const before = fx.snapshot()
    await assert.rejects(() => split.execute({ memoryId: owner.id, parts: A4_OWNER_PARTS }), /split proposals table is unavailable|cannot be split by agents/)
    assert.equal(fx.snapshot(), before)
    assert.deepEqual(await splitProposals.list(), [], '缺表时 list 安全返回空表')
    await assert.rejects(() => splitProposals.request({ sourceId: owner.id, parts: A4_OWNER_PARTS }), /split proposals table is unavailable/)
    assert.equal(fx.snapshot(), before)
    const derived = await v3mem(store, { domain: owner.domain, domainKey: owner.domainKey, content: '派生仍可直拆', summary: '派生', confidence: 0.5 })
    const r = await split.execute({ memoryId: derived.id, parts: [{ content: '派生甲' }, { content: '派生乙' }] })
    assert.equal(r.status, 'split')
    assert.equal(r.created.length, 2)
    assert.equal(JSON.stringify(store.getMemory(owner.id)), JSON.stringify(owner), '只有派生条被拆；人工条不受影响')
    assert.equal(store.getMemory(owner.id).mergedInto, null)
    assert.equal(store.getMemory(derived.id).mergedInto, r.created[0])
  }
  // store.splitMemory 的 owner 保护没放宽：agent(默认 actor='system') 仍不能直接拆人工条
  {
    const fx = await splitFixture()
    const { store, owner } = fx
    const before = fx.snapshot()
    await assert.rejects(() => store.splitMemory({ sourceId: owner.id, parts: [{ content: '甲' }, { content: '乙' }] }), /owner manual memory cannot be merged or split/)
    await assert.rejects(() => store.splitMemory({ sourceId: owner.id, parts: [{ content: '甲' }, { content: '乙' }], actor: 'system' }), /owner manual memory cannot be merged or split/)
    await assert.rejects(() => store.splitMemory({ sourceId: owner.id, parts: [{ content: '甲' }, { content: '乙' }], actor: 's2' }), /owner manual memory cannot be merged or split/)
    assert.equal(fx.snapshot(), before)
  }
  // store.applyProposalSplit 纵深防御：跨域 part / 版本不符 / 重复 id 都拒绝，且不留条不改源条
  {
    const fx = await splitFixture()
    const { store, owner } = fx
    const otherDomain = owner.domain === 'owner' ? 'project' : 'owner'
    const before = fx.snapshot()
    const base = { sourceId: owner.id, sourceVersion: owner.version, sourceContent: owner.content, sourceFingerprint: owner.fingerprint, sessionId: 'x' }
    const good = [
      { content: '甲', summary: '', domain: owner.domain, domainKey: owner.domainKey },
      { content: '乙', summary: '', domain: owner.domain, domainKey: owner.domainKey },
    ]
    await assert.rejects(
      () => store.applyProposalSplit({ ...base, parts: [{ ...good[0], domain: otherDomain }, good[1]], partIds: ['mem-a4-x1', 'mem-a4-x2'] }),
      (err) => err.code === 'MEMORY_SPLIT_INVALID' && /differs from source/.test(err.message),
    )
    await assert.rejects(
      () => store.applyProposalSplit({ ...base, parts: [{ ...good[0], domainKey: 'evil' }, good[1]], partIds: ['mem-a4-x1', 'mem-a4-x2'] }),
      (err) => err.code === 'MEMORY_SPLIT_INVALID',
    )
    await assert.rejects(
      () => store.applyProposalSplit({ ...base, sourceVersion: owner.version + 1, parts: good, partIds: ['mem-a4-x1', 'mem-a4-x2'] }),
      (err) => err.code === 'MEMORY_SPLIT_STALE',
    )
    await assert.rejects(
      () => store.applyProposalSplit({ ...base, parts: good, partIds: ['dup', 'dup'] }),
      (err) => err.code === 'MEMORY_SPLIT_INVALID',
    )
    assert.equal(fx.snapshot(), before, '非法 store 原语调用不留条、不改源条')
  }
  // 桥接缺 splitProposals 服务：list 安全返回空；approve/reject/delete 一律拒绝；参数校验
  {
    const store = v3store()
    const manual = createManualMemoryApi({ store })
    const savedOwner = await manual.save({ scope: 'global', content: '人工全局', summary: '人工', confidence: 0.8 })
    const bridge = createUiBridge({ store, config: configSnapshot({}), manual })
    assert.deepEqual(await bridge.handlers['splitProposals.list'](), [])
    for (const action of ['approve', 'reject', 'delete']) {
      await assert.rejects(() => bridge.handlers['splitProposals.' + action]({ id: 'sprop-x' }), /split proposals service is unavailable/, action)
    }
    const noRemove = createUiBridge({
      store, config: configSnapshot({}), manual,
      splitProposals: { list: async () => [], approve: async () => ({}), reject: async () => ({}), applicableOf: () => ({ applicable: false, stale: false, staleReason: null }) },
    })
    await assert.rejects(() => noRemove.handlers['splitProposals.delete']({ id: 'sprop-x' }), /split proposal removal service is unavailable/)
    const fx = await splitFixture()
    for (const action of ['approve', 'reject', 'delete']) {
      await assert.rejects(() => fx.bridge.handlers['splitProposals.' + action]({}), /split proposal id is required/, action)
      await assert.rejects(() => fx.bridge.handlers['splitProposals.' + action]({ id: '   ' }), /split proposal id is required/, action)
    }
    await assert.rejects(() => fx.splitProposals.approve(''), /id is required/)
    await assert.rejects(() => fx.splitProposals.reject('   '), /id is required/)
    await assert.rejects(() => fx.splitProposals.remove(''), /id is required/)
    await assert.rejects(() => fx.splitProposals.approve('sprop-unknown'), /not found/)
    await assert.rejects(() => fx.splitProposals.reject('sprop-unknown'), /not found/)
    await assert.rejects(() => fx.splitProposals.remove('sprop-unknown'), /not found/)
    // 合并审批入口不能审批拆分申请：只认 mergeproposals 表
    const mergeBridge = createUiBridge({ store: fx.store, config: {}, manual: fx.manual, mergeProposals: createMergeProposalApi({ store: fx.store }) })
    const asked = await askSplit(fx)
    await assert.rejects(() => mergeBridge.handlers['proposals.approve']({ id: asked.proposalId }), /merge proposal not found/)
    await assert.rejects(() => mergeBridge.handlers['proposals.reject']({ id: asked.proposalId }), /merge proposal not found/)
    assert.equal(fx.store.getSplitProposal(asked.proposalId).status, 'pending')
    assert.equal(fx.store.getMemory(fx.owner.id).mergedInto, null)
    assert.ok(savedOwner.id)
  }
})

await ta('A4 源记忆退场/消失/不再是人工条：旧申请不可应用并说明；批准被拒；拒绝不改任何记忆', async () => {
  // (a) 源被归档（退场）
  {
    const fx = await splitFixture()
    const { store, owner, bridge } = fx
    const asked = await askSplit(fx)
    await store.memories.update(owner.id, (cur) => ({ ...cur, archivedAt: Date.now() }))
    const before = fx.snapshot()
    const p = (await bridge.handlers['splitProposals.list']())[0]
    assert.equal(p.applicable, false)
    assert.equal(p.stale, true)
    assert.equal(p.staleCode, 'source-inactive')
    assert.match(p.staleReason, /no longer active/)
    assert.ok(p.source.archivedAt > 0)
    await assert.rejects(
      () => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }),
      (err) => err.code === 'MEMORY_SPLIT_STALE' && /no longer active/.test(err.message),
    )
    assert.equal(fx.snapshot(), before)
    assert.equal(store.getSplitProposal(asked.proposalId).status, 'pending')
    assert.equal(store.getMemory(owner.id).mergedInto, null)
  }
  // (b) 源被物理移除（不存在）
  {
    const fx = await splitFixture()
    const { store, owner, bridge } = fx
    const asked = await askSplit(fx)
    await store.memories.deleteMany([owner.id])
    const before = fx.snapshot()
    const p = (await bridge.handlers['splitProposals.list']())[0]
    assert.equal(p.sourceId, owner.id)
    assert.equal(p.source.missing, true)
    assert.equal(p.sourceContent, owner.content, '申请仍保留提交时的原文快照供 owner 查看')
    assert.equal(p.applicable, false)
    assert.equal(p.stale, true)
    assert.equal(p.staleCode, 'source-missing')
    assert.match(p.staleReason, /gone/)
    await assert.rejects(
      () => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }),
      (err) => err.code === 'MEMORY_SPLIT_STALE' && /gone/.test(err.message),
    )
    assert.equal(fx.snapshot(), before, '源不存在时批准不能新建任何条')
    assert.equal(store.getSplitProposal(asked.proposalId).status, 'pending')
    const rejected = await bridge.handlers['splitProposals.reject']({ id: asked.proposalId, note: '源已删除' })
    assert.equal(rejected.status, 'rejected')
    assert.equal(fx.snapshot(), before)
  }
  // (c) 源不再是人工记忆（origin 被改为 derived）
  {
    const fx = await splitFixture()
    const { store, owner, bridge } = fx
    const asked = await askSplit(fx)
    await store.memories.update(owner.id, (cur) => ({ ...cur, origin: 'derived' }))
    const before = fx.snapshot()
    const p = (await bridge.handlers['splitProposals.list']())[0]
    assert.equal(p.stale, true)
    assert.equal(p.staleCode, 'source-not-owner')
    assert.match(p.staleReason, /no longer an owner manual memory/)
    await assert.rejects(
      () => bridge.handlers['splitProposals.approve']({ id: asked.proposalId }),
      (err) => err.code === 'MEMORY_SPLIT_STALE' && /no longer an owner manual memory/.test(err.message),
    )
    assert.equal(fx.snapshot(), before)
    assert.equal(store.getSplitProposal(asked.proposalId).status, 'pending')
  }
  // (d) 同一人工条上的第二条申请：第一条批准后，另一条自动被系统驳回并说明
  {
    const fx = await splitFixture()
    const { store, owner, bridge, split } = fx
    const first = await askSplit(fx)
    const second = await split.execute({ memoryId: owner.id, parts: [{ content: '另一种拆法甲' }, { content: '另一种拆法乙' }], reason: '另一种拆法' })
    assert.notEqual(second.proposalId, first.proposalId)
    assert.equal(store.listSplitProposals({ status: 'pending' }).length, 2)
    const res = await bridge.handlers['splitProposals.approve']({ id: first.proposalId, note: '按第一种拆' })
    assert.equal(res.created.length, 2)
    assert.equal(store.getMemory(owner.id).mergedInto, res.created[0])
    const other = store.getSplitProposal(second.proposalId)
    assert.equal(other.status, 'rejected')
    assert.equal(other.decidedBy, 'system')
    assert.equal(other.decideNote, '源记忆已被另一条拆分申请处理')
    assert.equal(other.decideCode, 'source-conflict', '自动驳回原因以稳定码暴露给面板')
    assert.equal(other.resultPartIds, null)
    assert.equal(other.plannedPartIds, null)
    assert.equal(store.memories.size, 3, '只按批准的申请拆一次，另一条不能也拆')
    await assert.rejects(() => bridge.handlers['splitProposals.reject']({ id: second.proposalId }), /already rejected/)
    await assert.rejects(() => bridge.handlers['splitProposals.approve']({ id: second.proposalId }), /already rejected/)
    const list = await bridge.handlers['splitProposals.list']()
    const shown = list.find((x) => x.id === second.proposalId)
    assert.equal(shown.stale, false)
    assert.equal(shown.applicable, false)
    assert.equal(shown.systemDecided, true)
    assert.equal(shown.decideCode, 'source-conflict')
    assert.equal(store.memories.size, 3)
  }
})

// ===========================================================================
// DSH 内审批轻提示：只读最小摘要 + 默认开启的配置开关
// ===========================================================================
console.log('[audit-ui: DSH 内审批轻提示摘要、排序、状态过滤与开关]')
await ta('approvalNotices.list 汇总真实待审批合并/拆分，按新到旧、仅最小字段；拒绝后移除，关闭开关仅控制展示', async () => {
  const fx = await splitFixture()
  const { store, manual, owner } = fx
  const derived = await v3mem(store, {
    domain: owner.domain, domainKey: owner.domainKey,
    content: '派生草稿：上线前先灰度并双人复核', summary: '系统草稿', confidence: 0.6,
  })
  const mergeProposals = createMergeProposalApi({ store })
  const merge = await mergeProposals.request({
    keepId: derived.id, mergeIds: [owner.id],
    content: '合并后的正文敏感占位', summary: '合并后的摘要敏感占位',
    reason: '重复表达敏感占位', requestedBy: 's2-test',
  })
  await new Promise((resolve) => setTimeout(resolve, 4))
  const split = await askSplit(fx)
  assert.equal(store.getMergeProposal(merge.id).status, 'pending')
  assert.equal(store.getSplitProposal(split.proposalId).status, 'pending')
  const bridge = createUiBridge({
    store, config: configSnapshot({}), manual,
    mergeProposals, splitProposals: fx.splitProposals,
  })
  let out = await bridge.handlers['approvalNotices.list']()
  assert.deepEqual(Object.keys(out).sort(), ['enabled', 'pending', 'total'])
  assert.equal(out.enabled, true, '未配置时默认开启')
  assert.equal(out.total, 2)
  assert.deepEqual(out.pending.map((x) => x.kind), ['split', 'merge'], '按 createdAt 从新到旧')
  assert.deepEqual(out.pending.map((x) => x.id), [split.proposalId, merge.id])
  assert.equal(out.pending[0].key, `split:${split.proposalId}`)
  assert.equal(out.pending[1].key, `merge:${merge.id}`)
  for (const x of out.pending) {
    assert.deepEqual(Object.keys(x).sort(), ['createdAt', 'id', 'key', 'kind'])
    assert.equal(typeof x.createdAt, 'number')
    assert.ok(Number.isFinite(x.createdAt))
  }
  const wire = JSON.stringify(out)
  for (const secret of ['敏感占位', '人工原文', 'sourceFingerprint', 'plannedPartIds', owner.id, derived.id]) {
    assert.equal(wire.includes(secret), false, `通知快照不泄露 ${secret}`)
  }

  const off = createUiBridge({
    store, config: configSnapshot({ uiApprovalNotify: false }), manual,
    mergeProposals, splitProposals: fx.splitProposals,
  })
  const disabled = await off.handlers['approvalNotices.list']()
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.total, 2, '关闭仅禁止显示，不改变服务端待审批事实')
  assert.deepEqual(disabled.pending, out.pending)

  await bridge.handlers['proposals.reject']({ id: merge.id, note: '暂不合并' })
  out = await bridge.handlers['approvalNotices.list']()
  assert.equal(out.total, 1)
  assert.deepEqual(out.pending.map((x) => x.key), [`split:${split.proposalId}`])
  await bridge.handlers['splitProposals.reject']({ id: split.proposalId })
  out = await bridge.handlers['approvalNotices.list']()
  assert.deepEqual(out, { enabled: true, total: 0, pending: [] })

  const empty = createUiBridge({ store: v3store(), config: {} })
  assert.deepEqual(await empty.handlers['approvalNotices.list'](), { enabled: true, total: 0, pending: [] },
    '缺表、缺服务或旧调用方只得到空快照；默认仍开启')
})

// ===========================================================================
// B4 跨运行断点续跑：真实 bridge 的公开恢复视图、runs.list 合并、续跑/核对/放弃转发
// ===========================================================================
console.log('[audit-ui: B4 跨运行续跑 UI/API 接线]')

function b4Run(id, over = {}) {
  return {
    id,
    role: 'backlog',
    trigger: 'timer',
    scope: 'workspace',
    status: 'interrupted',
    origin: 'auto',
    startedAt: 100,
    endedAt: null,
    task: {
      role: 'backlog', scope: 'workspace', cwd: 'D:\\secret-cwd',
      sessionIds: ['sess-secret'], pending: [{ secret: 'pending-secret' }],
    },
    resume: { version: 1, attempts: 2, stopReason: 'usage-guard', blockedBy: 'usage-guard', interruptedAt: 150, completion: null },
    ledger: { phase: 'intent', intents: {} },
    lease: { owner: 'lease-owner-secret', until: 999999 },
    changes: 0, findings: 0, detail: 'stopped: usage-guard',
    ...over,
  }
}

await ta('publicRun 白名单：不泄露 lease/task/intent 参数，旧记录缺字段保守为不可续跑', async () => {
  const store = v3store()
  await store.setS2State({ usageGuard: { paused: true, reason: 'usage spike' } })
  await store.runs.put('r-guard', b4Run('r-guard'))
  await store.runs.put('r-legacy', {
    id: 'r-legacy', role: 'idle', trigger: 'idle', status: 'interrupted', startedAt: 50, changes: 1,
    task: { role: 'idle', scope: 'workspace', cwd: 'D:\\secret-cwd', sessionIds: [], pending: [] },
  })
  const bridge = createUiBridge({ store, config: configSnapshot({}) })
  const rows = await bridge.handlers['runs.list']({ limit: 50 })
  const wire = JSON.stringify(rows)
  for (const secret of ['lease-owner-secret', 'secret-cwd', 'sess-secret', 'pending-secret', 'args-secret', 'rk-secret']) {
    assert.equal(wire.includes(secret), false, `公开运行视图不泄露 ${secret}`)
  }
  const guardRow = rows.find((r) => r.id === 'r-guard')
  assert.deepEqual(Object.keys(guardRow).sort(), [
    'abandonable', 'batch', 'canResume', 'changes', 'detail', 'endedAt', 'findings', 'guardBlocked', 'id',
    'origin', 'orphanedAt', 'recheckAvailable', 'resumable', 'resume', 'reviewBlocked', 'reviewable', 'role',
    'scan', 'startedAt', 'status', 'usage',
  ])
  assert.equal(guardRow.resumable, true)
  assert.equal(guardRow.canResume, false, '护栏暂停时不可点继续')
  assert.equal(guardRow.guardBlocked, true)
  assert.equal(guardRow.resume.blockedBy, 'usage-guard')
  assert.equal(guardRow.resume.attempts, 2)
  assert.equal(guardRow.resume.stopReason, 'usage-guard')
  assert.equal(guardRow.abandonable, true)
  const legacy = rows.find((r) => r.id === 'r-legacy')
  assert.equal(legacy.resume, null, '旧记录没有 resume 时保持 null（保守默认，不伪造 attempts）')
  assert.equal(legacy.resumable, false)
  assert.equal(legacy.canResume, false)
  assert.equal(legacy.origin, null, '旧记录 origin 缺失时为 null，不按 trigger 猜')
  // 查看运行列表不应改写存储中的护栏
  assert.equal(store.getS2State().usageGuard.paused, true, '读视图不修改护栏状态')
})

await ta('needs-review 记录：resumable=false、reviewable/recheckAvailable=true、pendingIntents 只投影工具名与时间', async () => {
  const store = v3store()
  await store.runs.put('r-review', b4Run('r-review', {
    resume: { version: 1, attempts: 3, stopReason: 'needs-review', blockedBy: 'needs-review', interruptedAt: 160, completion: null },
    ledger: {
      phase: 'intent',
      intents: {
        k1: { tool: 'memory.write', at: 1400, args: { secret: 'args-secret' }, receiptKey: 'rk-secret' },
        k2: { tool: 'memory.delete', at: 1450, args: { secret: 'args-secret-2' } },
      },
    },
  }))
  const bridge = createUiBridge({ store, config: configSnapshot({}) })
  const row = (await bridge.handlers['runs.list']({ limit: 50 }))[0]
  assert.equal(row.status, 'interrupted')
  assert.equal(row.resumable, false, '有未决意图时不能直接续跑')
  assert.equal(row.canResume, false)
  assert.equal(row.reviewable, true)
  assert.equal(row.recheckAvailable, true)
  assert.equal(row.reviewBlocked, true)
  assert.equal(row.abandonable, true)
  assert.equal(row.resume.blockedBy, 'needs-review')
  assert.equal(row.resume.reviewCount, 2)
  assert.deepEqual(row.resume.pendingIntents, [
    { tool: 'memory.write', at: 1400 },
    { tool: 'memory.delete', at: 1450 },
  ])
  const wire = JSON.stringify(row)
  for (const secret of ['args-secret', 'rk-secret', 'lease-owner-secret', 'pending-secret', 'secret-cwd']) {
    assert.equal(wire.includes(secret), false, `needs-review 视图不泄露 ${secret}`)
  }
})

await ta('lastFinishedByRole 排除 interrupted；resumeSummary 正确计数；runs.list 保留被 recent 截断的旧中断记录', async () => {
  const store = v3store()
  await store.setS2State({ usageGuard: { paused: false } })
  await store.runs.put('r-done-old', {
    id: 'r-done-old', role: 'backlog', trigger: 'timer', status: 'completed', startedAt: 100, endedAt: 120, changes: 1, findings: 0,
  })
  await store.runs.put('r-done-new', {
    id: 'r-done-new', role: 'backlog', trigger: 'timer', status: 'completed', startedAt: 200, endedAt: 220, changes: 1, findings: 0,
  })
  await store.runs.put('r-int-newer', b4Run('r-int-newer', { startedAt: 300 }))
  for (let i = 0; i < 24; i++) {
    await store.runs.put('r-fill-' + i, {
      id: 'r-fill-' + i, role: 'idle', trigger: 'idle', status: 'completed', startedAt: 1000 + i, endedAt: 1005 + i,
    })
  }
  await store.runs.put('r-int-ancient', b4Run('r-int-ancient', { startedAt: 1, role: 'timer' }))
  const bridge = createUiBridge({ store, config: configSnapshot({}) })
  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.s2.lastFinishedByRole.backlog.id, 'r-done-new', 'interrupted 不冒充“上次已结束”')
  assert.equal(dash.s2.lastFinishedByRole.timer, null, 'timer 只有中断记录时没有上次已结束')
  assert.equal(dash.recentRuns.some((r) => r.id === 'r-int-ancient'), false, 'recent 20 截断不包含最老的中断记录')
  assert.deepEqual(dash.s2.resumeSummary, { interrupted: 2, resumable: 2, canResume: 2, guardBlocked: 0, needsReview: 0, reviewable: 0 })

  const rows = await bridge.handlers['runs.list']({ limit: 20 })
  const ids = rows.map((r) => r.id)
  assert.equal(new Set(ids).size, ids.length, 'id 去重')
  assert.ok(ids.includes('r-int-ancient'), '旧中断记录必须保留，可核对/放弃/继续')
  assert.ok(ids.includes('r-int-newer'))
  assert.equal(rows.length <= 100, true, '总数上限 100')
  for (let i = 1; i < rows.length; i++) {
    assert.ok((rows[i - 1].startedAt || 0) >= (rows[i].startedAt || 0), '按 startedAt 降序')
  }
  assert.ok(rows.length > 20, '活跃记录在 limit 之外并入')
})

await ta('usage.ack 后公开视图解除护栏阻断并可继续，但仍不改变 needs-review；run.resume 不隐式 ack', async () => {
  const store = v3store()
  await store.setS2State({ usageGuard: { paused: true, reason: 'usage spike', suspicious: true } })
  await store.runs.put('r-guard', b4Run('r-guard'))
  await store.runs.put('r-review', b4Run('r-review', {
    resume: { version: 1, attempts: 1, stopReason: 'needs-review', blockedBy: 'needs-review', interruptedAt: 160, completion: null },
    ledger: { phase: 'intent', intents: { k1: { tool: 'memory.write', at: 1400 } } },
  }))
  const calls = []
  let triggers = 0
  const runner = {
    async resumeRun(arg) { calls.push(['resumeRun', arg]); return { ok: false, reason: 'usage-guard', detail: 'guard paused' } },
    async recheckRun(arg) { calls.push(['recheckRun', arg]); return { ok: true, review: { remaining: 0, unknown: [] } } },
    async abandonRun(arg) { calls.push(['abandonRun', arg]); return { ok: true } },
  }
  const bridge = createUiBridge({ store, config: configSnapshot({}), runner, maintenance: { trigger() { triggers++ } } })
  // 护栏暂停时即使调 resume 也由 runner 拒绝；handler 不 ack、不触发 maintenance
  const rejected = await bridge.handlers['run.resume']({ runId: 'r-guard' })
  assert.deepEqual(rejected, { accepted: false, status: 'rejected', reason: 'usage-guard', detail: 'guard paused', attempt: null })
  assert.equal(store.getS2State().usageGuard.paused, true, 'run.resume 不得隐式确认花费')
  assert.equal(triggers, 0, 'run.resume 不得调用 maintenance.trigger')
  assert.deepEqual(calls, [['resumeRun', { runId: 'r-guard', mode: 'manual' }]])

  // 确认花费只走 usage.ack；成功后护栏阻断消失、继续按钮条件成立
  await bridge.handlers['usage.ack']()
  const rows = await bridge.handlers['runs.list']({ limit: 50 })
  const guard = rows.find((r) => r.id === 'r-guard')
  assert.equal(guard.resume.blockedBy, null)
  assert.equal(guard.guardBlocked, false)
  assert.equal(guard.resumable, true)
  assert.equal(guard.canResume, true)
  const review = rows.find((r) => r.id === 'r-review')
  assert.equal(review.resume.blockedBy, 'needs-review', '确认花费不会清掉人工核对阻断')
  assert.equal(review.canResume, false)
  assert.equal(review.reviewable, true)
})

await ta('run.resume/recheck/abandon 结构化契约：业务拒绝 accepted=false、不泄露 review 细节、缺 runner 抛错', async () => {
  const store = v3store()
  const calls = []
  const runner = {
    async resumeRun(arg) {
      calls.push(['resumeRun', arg])
      return arg.runId === 'r-ok'
        ? { ok: true, attempt: 3, detail: 'queued by scheduler' }
        : { ok: false, reason: 'already-running', detail: 'executor holds lease' }
    },
    async recheckRun(arg) {
      calls.push(['recheckRun', arg])
      if (arg.runId === 'r-ok') return { ok: true, review: { remaining: 2, unknown: [{ tool: 'memory.write', at: 1400, args: { secret: 'args-secret' } }, 'memory.delete', { args: { hack: 1 } }] } }
      return { ok: false, reason: 'still-pending', detail: 'recheck offline', review: null }
    },
    async abandonRun(arg) {
      calls.push(['abandonRun', arg])
      return arg.runId === 'r-ok' ? { ok: true, status: 'failed' } : { ok: false, reason: 'not-interrupted', detail: 'already finished' }
    },
  }
  const bridge = createUiBridge({ store, config: configSnapshot({}), runner, maintenance: { trigger() { throw new Error('must not trigger maintenance') } } })

  const okResume = await bridge.handlers['run.resume']({ runId: 'r-ok' })
  assert.deepEqual(okResume, { accepted: true, status: 'queued', reason: null, detail: 'queued by scheduler', attempt: 3 })
  const noResume = await bridge.handlers['run.resume']({ runId: 'r-no' })
  assert.deepEqual(noResume, { accepted: false, status: 'rejected', reason: 'already-running', detail: 'executor holds lease', attempt: null })

  const recheckOk = await bridge.handlers['run.recheck']({ runId: 'r-ok' })
  assert.equal(recheckOk.accepted, true)
  assert.equal(recheckOk.review.remaining, 2)
  assert.deepEqual(recheckOk.review.unknown, [
    { tool: 'memory.write', at: 1400 },
    { tool: 'memory.delete', at: null },
    { tool: 'unknown', at: null },
  ])
  assert.equal(JSON.stringify(recheckOk).includes('args-secret'), false, 'review.unknown 只投影 tool/at')
  assert.equal(JSON.stringify(recheckOk).includes('hack'), false)
  const recheckNo = await bridge.handlers['run.recheck']({ runId: 'r-no' })
  assert.deepEqual(recheckNo, { accepted: false, status: 'rejected', reason: 'still-pending', detail: 'recheck offline', review: null })

  const abandonOk = await bridge.handlers['run.abandon']({ runId: 'r-ok' })
  assert.deepEqual(abandonOk, { accepted: true, status: 'failed', reason: null, detail: null })
  const abandonNo = await bridge.handlers['run.abandon']({ runId: 'r-no' })
  assert.deepEqual(abandonNo, { accepted: false, status: 'rejected', reason: 'not-interrupted', detail: 'already finished' })

  assert.deepEqual(calls, [
    ['resumeRun', { runId: 'r-ok', mode: 'manual' }],
    ['resumeRun', { runId: 'r-no', mode: 'manual' }],
    ['recheckRun', { runId: 'r-ok' }],
    ['recheckRun', { runId: 'r-no' }],
    ['abandonRun', { runId: 'r-ok' }],
    ['abandonRun', { runId: 'r-no' }],
  ])
  assert.equal(store.getS2State().usageGuard, undefined, '三个 handler 都不写护栏/状态')

  // 入参校验
  for (const action of ['run.resume', 'run.recheck', 'run.abandon']) {
    await assert.rejects(() => bridge.handlers[action]({}), /runId is required/)
    await assert.rejects(() => bridge.handlers[action]({ runId: '   ' }), /runId is required/)
    await assert.rejects(() => bridge.handlers[action]({ runId: 42 }), /runId is required/)
  }
  // 宿主能力缺失时明确抛错，不静默成功
  const noRunner = createUiBridge({ store, config: configSnapshot({}) })
  await assert.rejects(() => noRunner.handlers['run.resume']({ runId: 'x' }), /unavailable|service/)
  await assert.rejects(() => noRunner.handlers['run.recheck']({ runId: 'x' }), /unavailable|service/)
  await assert.rejects(() => noRunner.handlers['run.abandon']({ runId: 'x' }), /unavailable|service/)
  const noMaintenance = createUiBridge({ store, config: configSnapshot({}), runner })
  await assert.rejects(() => noMaintenance.handlers['run.resume']({ runId: 'x' }), /unavailable|service/)
  const partialRunner = createUiBridge({ store, config: configSnapshot({}), runner: { resumeRun: runner.resumeRun }, maintenance: {} })
  await assert.rejects(() => partialRunner.handlers['run.recheck']({ runId: 'x' }), /unavailable|service/)
  await assert.rejects(() => partialRunner.handlers['run.abandon']({ runId: 'x' }), /unavailable|service/)
})

await ta('client.js 静态接线：中断状态、双语操作区、确认花费与继续运行分离、总览入口', () => {
  for (const needle of [
    "interrupted: '已中断'",
    "'Interrupted'",
    "rpc('run.resume', { runId: r.id })",
    "rpc('run.recheck', { runId: r.id })",
    "rpc('run.abandon', { runId: r.id })",
    "rpc('usage.ack', {})",
    'canResume',
    'guardBlocked',
    'resumeSummary',
    'runsRevision',
    '前往运行页继续',
    '确认花费',
    '重新核对',
    '放弃本次运行',
    '护栏暂停，请先确认本次花费',
    '需要人工核对：上次写操作结果不确定',
  ]) {
    assert.ok(CLIENT_SOURCE.includes(needle) || CLIENT_SOURCE.includes(needle.replace(/^'|'$/g, '')), `client.js 应包含 ${needle}`)
  }
  // 确认花费的处理函数不得调用 run.resume；继续运行的处理函数不得调用 usage.ack
  const ackFn = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('async function confirmUsageForRun'), CLIENT_SOURCE.indexOf('async function recheckRun'))
  assert.ok(ackFn.length > 0)
  assert.equal(ackFn.includes("rpc('run.resume'"), false, '确认花费不得自动续跑')
  const resumeFn = CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('async function resumeRun'), CLIENT_SOURCE.indexOf('async function confirmUsageForRun'))
  assert.ok(resumeFn.length > 0)
  assert.equal(resumeFn.includes("rpc('usage.ack'"), false, '继续运行不得隐式确认花费')
})

// ===========================================================================
console.log(failures.length ? `\nAUDIT UI TESTS FAILED (${failures.length} failed, ${pass} passed)` : `\nAUDIT UI TESTS OK — ${pass} groups passed.`)
if (failures.length) process.exitCode = 1
