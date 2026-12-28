/**
 * 审计修复专项回归（store / proposals / task state / s2 tools 核心）。
 * 运行：node test/audit-core.mjs
 */
import assert from 'node:assert/strict'
import { Store } from '../src/store.js'
import { createState, resetState, buildTaskPrompt } from '../src/s2/task.js'
import { buildS2ToolSpecs } from '../src/s2/tools.js'
import { createMergeProposalApi } from '../src/merge-proposals.js'
import { createForgetApi } from '../src/forget.js'
import { createUiBridge } from '../src/ui-bridge.js'
import { LIMITS } from '../src/schema.js'

let pass = 0
let failed = 0
async function ta(name, fn) {
  try {
    await fn()
    pass++
    console.log('  ok  ' + name)
  } catch (e) {
    failed++
    console.error('  FAIL ' + name)
    console.error(e && e.stack ? e.stack : e)
    process.exitCode = 1
  }
}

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

function freshStore() {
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
async function mem(store, over = {}) {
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
const snapshot = (store) => [...store.memories.entries()].map(([id, m]) => ({ id, ...structuredClone(m) }))
const proposalsOf = (store) => createMergeProposalApi({ store })

console.log('[P1#1 task state reset]')

await ta('resetState 清掉工具挂上的所有 per-task 字段，并保留 scheduler 的 archived', () => {
  const state = createState()
  assert.equal(state.salienceWrites, 0)
  state.role = 'idle'
  state.taskSessionId = 'old-task'
  state.salienceWrites = 7
  state.customCounter = 3
  state.seen = new Set(['a'])
  state.cache = new Map([['k', 1]])
  state.archived = 2
  resetState(state, { role: 'timer', taskSessionId: 'new-task', cwd: '/w', sessionIds: ['s'], pending: [], findings: [] })
  assert.equal(state.role, 'timer')
  assert.equal(state.taskSessionId, 'new-task')
  assert.equal(state.salienceWrites, 0, 'salienceWrites 必须归零')
  assert.equal(state.customCounter, undefined)
  assert.equal(state.seen, undefined)
  assert.equal(state.cache, undefined)
  assert.equal(state.archived, 2, 'scheduler 拥有的 archived 不被 resetState 清掉')
  assert.equal(state.changes, 0)
  assert.equal(state.reported, false)
})

await ta('同一 state 连跑两个任务：第一个任务用尽 salience 额度，reset 后第二个任务重新有额度', async () => {
  const store = freshStore()
  const a = await mem(store, { summary: '原摘要', content: '原正文', salience: 0.5 })
  const state = createState()
  state.sessionIds = ['s']
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: { 's2SalienceMaxWritesPerRun': 1 } })
  const upd = specs.find((s) => s.name === 'memory_update')
  assert.ok(upd)
  const r1 = await upd.execute({ memoryId: a.id, salience: 0.8 })
  assert.equal(r1.status, 'updated')
  assert.equal(state.salienceWrites, 1)
  await assert.rejects(() => upd.execute({ memoryId: a.id, salience: 0.9 }), /exhausted/)
  assert.equal(store.getMemory(a.id).salience, 0.8)
  // 同一角色/同一 state 的下一个任务
  resetState(state, { role: 'idle', taskSessionId: 'task-2', cwd: 'D:\\p', sessionIds: ['s'], pending: [], findings: [] })
  assert.equal(state.salienceWrites, 0)
  assert.equal(state.changes, 0)
  const r2 = await upd.execute({ memoryId: a.id, salience: 0.9 })
  assert.equal(r2.status, 'updated', '新任务应重新获得 salience 写入额度')
  assert.equal(store.getMemory(a.id).salience, 0.9)
  assert.equal(state.salienceWrites, 1)
})

console.log('[P1#2 store concurrency / CAS]')

await ta('patchMemory expectVersion：过期版本拒绝覆盖；并发同版本只有一方成功且版本只加一次', async () => {
  const store = freshStore()
  const a = await mem(store, { summary: 'v1', content: '正文一' })
  assert.equal(a.version, 1)
  const updated = await store.patchMemory(a.id, { summary: 'v2' }, { expectVersion: 1 })
  assert.equal(updated.version, 2)
  assert.equal(updated.summary, 'v2')
  await assert.rejects(
    () => store.patchMemory(a.id, { summary: 'stale-write' }, { expectVersion: 1 }),
    (err) => err.code === 'MEMORY_VERSION_CONFLICT' && /version conflict/.test(err.message),
  )
  assert.equal(store.getMemory(a.id).summary, 'v2', '陈旧写不得覆盖新值')
  assert.equal(store.getMemory(a.id).version, 2, '失败写不递增版本')
  // 两个并发写都基于 version 2
  const results = await Promise.allSettled([
    store.patchMemory(a.id, { summary: '并发-A' }, { expectVersion: 2 }),
    store.patchMemory(a.id, { summary: '并发-B' }, { expectVersion: 2 }),
  ])
  const ok = results.filter((r) => r.status === 'fulfilled')
  const bad = results.filter((r) => r.status === 'rejected')
  assert.equal(ok.length, 1)
  assert.equal(bad.length, 1)
  assert.equal(bad[0].reason.code, 'MEMORY_VERSION_CONFLICT')
  const final = store.getMemory(a.id)
  assert.equal(final.version, 3, '版本只应递增一次')
  assert.equal(final.summary, ok[0].value.summary)
  assert.ok(['并发-A', '并发-B'].includes(final.summary))
})

await ta('applyMemoryPatch 冲突时标 questioned 并不覆盖；并发 patch 不留脏版本', async () => {
  const store = freshStore()
  const a = await mem(store, { summary: 'v1', content: '原始正文' })
  const stale = structuredClone(a)
  await store.patchMemory(a.id, { content: '别人先写的新正文' }, { expectVersion: a.version })
  // 模拟读到旧版本后调用 applyMemoryPatch
  const r = await store.applyMemoryPatch(a.id, { content: '我的旧版本写入' }, { expectVersion: stale.version, by: 's2-update', note: '冲突' })
  assert.equal(r.status, 'conflicted')
  const after = store.getMemory(a.id)
  assert.equal(after.content, '别人先写的新正文')
  assert.equal(after.questioned, true)
  assert.equal(after.version, 3)
  // 并发 applyMemoryPatch：一成功一冲突，不丢更新
  const b = await mem(store, { summary: 'b1', content: 'B 原正文' })
  const rr = await Promise.all([
    store.applyMemoryPatch(b.id, { summary: 'B-1' }, { expectVersion: b.version }),
    store.applyMemoryPatch(b.id, { summary: 'B-2' }, { expectVersion: b.version }),
  ])
  assert.deepEqual(rr.map((x) => x.status).sort(), ['conflicted', 'updated'])
  assert.equal(store.getMemory(b.id).version, 3)
  assert.equal(store.getMemory(b.id).questioned, true)
})

console.log('[P1#8 store.mergeMemories atomic validation]')

await ta('store.mergeMemories 对重复/自并/空/缺失/已归档/已合并/失效/跨域/owner 原子失败，不写任何一条', async () => {
  const store = freshStore()
  const a = await mem(store, { content: 'A' })
  const b = await mem(store, { content: 'B' })
  const archived = await mem(store, { content: '已归档' })
  await store.archiveMemory(archived.id, 'closed')
  const merged = await mem(store, { content: '已并入' })
  await store.patchMemory(merged.id, { mergedInto: a.id })
  const invalid = await mem(store, { content: '已失效', validity: 'invalid' })
  const stale = await mem(store, { content: '已过时', validity: 'stale' })
  const cross = await mem(store, { content: '跨域', domainKey: 'D:\\q' })
  const owner = await mem(store, { content: 'owner 原文', origin: 'owner' })
  const before = snapshot(store)
  const cases = [
    [{ keepId: a.id, mergeIds: [b.id, b.id], content: 'M' }, /duplicate/i],
    [{ keepId: a.id, mergeIds: [a.id], content: 'M' }, /keep/i],
    [{ keepId: a.id, mergeIds: [], content: 'M' }, /required|nothing|empty/i],
    [{ keepId: a.id, mergeIds: [b.id, 'm-nope'], content: 'M' }, /not found/i],
    [{ keepId: 'm-nope', mergeIds: [b.id], content: 'M' }, /not found/i],
    [{ keepId: a.id, mergeIds: [b.id, archived.id], content: 'M' }, /no longer active/i],
    [{ keepId: archived.id, mergeIds: [b.id], content: 'M' }, /no longer active/i],
    [{ keepId: a.id, mergeIds: [b.id, merged.id], content: 'M' }, /no longer active/i],
    [{ keepId: a.id, mergeIds: [b.id, invalid.id], content: 'M' }, /no longer active/i],
    [{ keepId: a.id, mergeIds: [b.id, stale.id], content: 'M' }, /no longer active/i],
    [{ keepId: a.id, mergeIds: [b.id, cross.id], content: 'M' }, /cross-domain/i],
    [{ keepId: a.id, mergeIds: [b.id, owner.id], content: 'M' }, /owner manual memory/i],
    [{ keepId: a.id, mergeIds: [b.id], content: '   ' }, /content/i],
  ]
  for (const [args, re] of cases) {
    await assert.rejects(() => store.mergeMemories(args), re, JSON.stringify(args))
    assert.deepEqual(snapshot(store), before, '失败合并不得产生任何部分写入: ' + JSON.stringify(args))
  }
})

await ta('store.mergeMemories 并发同组：恰一方成功，victim 只并一次，keep 版本只递增一次', async () => {
  const store = freshStore()
  const a = await mem(store, { content: 'A 正文', confidence: 0.8 })
  const b = await mem(store, { content: 'B 正文', confidence: 0.5 })
  const rs = await Promise.allSettled([
    store.mergeMemories({ keepId: a.id, mergeIds: [b.id], content: '合并一', confidenceFloor: 0.5 }),
    store.mergeMemories({ keepId: a.id, mergeIds: [b.id], content: '合并二', confidenceFloor: 0.5 }),
  ])
  const ok = rs.filter((r) => r.status === 'fulfilled')
  const bad = rs.filter((r) => r.status === 'rejected')
  assert.equal(ok.length, 1)
  assert.equal(bad.length, 1)
  assert.equal(store.getMemory(b.id).mergedInto, a.id)
  assert.equal(store.getMemory(b.id).version, 2)
  const keep = store.getMemory(a.id)
  assert.equal(keep.version, 2, 'keep 只应被一次成功合并改到')
  assert.ok(['合并一', '合并二'].includes(keep.content))
  assert.equal(keep.confidence, 0.5, '置信度取被合并各条最低值')
})

await ta('memory_confirm：一次锁内写清待复核/被质疑/置信度，版本只加一次', async () => {
  const store = freshStore()
  const a = await mem(store, { content: '确认用正文', summary: '确认用', confidence: 0.4 })
  await store.markForReview(a.id, { by: 's2', note: '待复核' })
  await store.questionMemory(a.id, { by: 's2', note: '旧疑点' })
  const state = createState()
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const confirm = specs.find((s) => s.name === 'memory_confirm')
  assert.ok(confirm)
  const origUpdate = store.memories.update.bind(store.memories)
  let updates = 0
  store.memories.update = async (...args) => {
    updates++
    return origUpdate(...args)
  }
  const beforeVersion = store.getMemory(a.id).version
  const r = await confirm.execute({ memoryId: a.id, confidence: 0.95 })
  store.memories.update = origUpdate
  assert.equal(r.status, 'confirmed')
  assert.equal(updates, 1, '确认必须只做一次记忆表更新')
  const after = store.getMemory(a.id)
  assert.equal(after.questioned, false)
  assert.equal(after.questionedBy, null)
  assert.equal(after.questionedNote, null)
  assert.equal(after.questionedAt, null)
  assert.equal(after.needsReview, false)
  assert.equal(after.confidence, 0.95)
  assert.equal(after.version, beforeVersion + 1, '一次确认只加一版')
  assert.equal(state.changes, 1)
})

await ta('memory_confirm：写入失败不留半确认，原状态与版本完全不变，修复后可重试', async () => {
  const store = freshStore()
  const a = await mem(store, { content: '失败用正文', summary: '失败用', confidence: 0.4 })
  await store.markForReview(a.id, { by: 's2', note: '待复核' })
  await store.questionMemory(a.id, { by: 's2', note: '旧疑点' })
  const state = createState()
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const confirm = specs.find((s) => s.name === 'memory_confirm')
  const before = structuredClone(store.getMemory(a.id))
  const origUpdate = store.memories.update.bind(store.memories)
  store.memories.update = async () => { throw new Error('injected update failure') }
  await assert.rejects(() => confirm.execute({ memoryId: a.id, confidence: 0.9 }), /injected update failure/)
  store.memories.update = origUpdate
  assert.deepEqual(store.getMemory(a.id), before, '写失败时不得留下任何半确认字段')
  assert.equal(state.changes, 0)
  const ok = await confirm.execute({ memoryId: a.id, confidence: 0.9 })
  assert.equal(ok.status, 'confirmed')
  const after = store.getMemory(a.id)
  assert.equal(after.needsReview, false)
  assert.equal(after.questioned, false)
  assert.equal(after.confidence, 0.9)
  assert.equal(after.version, before.version + 1)
})

console.log('[P1#2 split atomicity]')

await ta('splitMemory 先校验后写入；坏 part 不产生任何新记忆；并发拆分只成功一次', async () => {
  const store = freshStore()
  const src = await mem(store, { content: '源正文内容', summary: '源摘要', confidence: 0.8 })
  const before = snapshot(store)
  await assert.rejects(() => store.splitMemory({ sourceId: src.id, parts: [], sessionId: 's' }), /at least one part|required/i)
  await assert.rejects(
    () => store.splitMemory({ sourceId: src.id, parts: [{ content: '好的一段' }, { content: '   ' }], sessionId: 's' }),
    /needs content|empty content/i,
  )
  await assert.rejects(
    () => store.splitMemory({ sourceId: src.id, parts: [{ content: 'A', domain: 'task' }], sessionId: 's' }),
    /differs from source|cross-domain/i,
  )
  assert.deepEqual(snapshot(store), before, '非法拆分不得留下半截新记忆或标记源条')
  await store.archiveMemory(src.id, 'closed')
  await assert.rejects(
    () => store.splitMemory({ sourceId: src.id, parts: [{ content: 'A 段' }, { content: 'B 段' }], sessionId: 's' }),
    /no longer active/i,
  )
  // 有效拆分 + 并发竞争
  const src2 = await mem(store, { content: '源二正文', summary: '源二', confidence: 0.7 })
  const parts = [{ content: '第一段正文' }, { content: '第二段正文' }]
  const rs = await Promise.allSettled([
    store.splitMemory({ sourceId: src2.id, parts, sessionId: 's' }),
    store.splitMemory({ sourceId: src2.id, parts, sessionId: 's' }),
  ])
  const ok = rs.filter((r) => r.status === 'fulfilled')
  assert.equal(ok.length, 1, '同一源条并发拆分只能成功一次')
  // 只应新增这一组两个 part（上面非法调用没留下任何东西）
  const partMemories = [...store.memories.entries()].filter(([, m]) => ['第一段正文', '第二段正文'].includes(m.content))
  assert.equal(partMemories.length, 2, '只产生一组 parts，无重复记忆')
  assert.equal(store.memories.size, 4, '只有原有的 src、src2 和这一组成功拆出的 2 个 part')
  const ids = ok[0].value.created
  assert.equal(ids.length, 2)
  const after = store.getMemory(src2.id)
  assert.equal(after.mergedInto, ids[0])
  assert.equal(after.version, 2)
})

console.log('[P1#3 merge proposal state machine / recovery]')

async function ownerPair(store, tag = 'x') {
  const owner = await mem(store, { content: `owner 原文 ${tag}`, summary: `owner 摘要 ${tag}`, origin: 'owner', confidence: 0.9 })
  const derived = await mem(store, { content: `derived 原文 ${tag}`, summary: `derived 摘要 ${tag}`, confidence: 0.6 })
  return { owner, derived }
}

await ta('approve 恰一次：并发 approve/reject 串行化；重复 approve 拒绝且不重复改记忆', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'a')
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '合并后正文 A', summary: '合并后摘要 A' })
  const [ra, rb] = await Promise.allSettled([
    proposals.approve(p.id, { content: '合并后正文 A', summary: '合并后摘要 A', note: '批准' }),
    proposals.approve(p.id, { content: '合并后正文 B', summary: '合并后摘要 B' }),
  ])
  assert.equal(ra.status, 'fulfilled', '先到 approve 成功')
  assert.equal(rb.status, 'rejected')
  assert.match(rb.reason.message, /already approved/)
  const keep = store.getMemory(derived.id)
  const victim = store.getMemory(owner.id)
  assert.equal(keep.origin, 'owner', '任一 owner 参与 => 最终 origin=owner')
  assert.equal(keep.content, '合并后正文 A')
  assert.equal(keep.summary, '合并后摘要 A')
  assert.equal(keep.version, 2, '合并只改一次版本')
  assert.equal(victim.mergedInto, derived.id)
  assert.equal(victim.version, 2)
  const rec = await proposals.get(p.id)
  assert.equal(rec.status, 'approved')
  assert.equal(rec.resultMemoryId, derived.id)
  assert.equal(rec.content, '合并后正文 A')
  assert.equal(rec.summary, '合并后摘要 A')
  assert.equal(rec.decideNote, '批准')
  // 再次 approve 拒绝，且没有任何写入
  const snap = snapshot(store)
  await assert.rejects(() => proposals.approve(p.id), /already approved/)
  assert.deepEqual(snapshot(store), snap)
})

await ta('approve 与 reject 同时发起（两种顺序）：只有先到的那个生效', async () => {
  {
    const store = freshStore()
    const proposals = proposalsOf(store)
    const { owner, derived } = await ownerPair(store, 'ap')
    const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '批准优先' })
    const [a, r] = await Promise.allSettled([proposals.approve(p.id), proposals.reject(p.id, { note: '迟到拒绝' })])
    assert.equal(a.status, 'fulfilled')
    assert.equal(r.status, 'rejected')
    assert.match(r.reason.message, /already approved/)
    assert.equal(store.getMemory(owner.id).mergedInto, derived.id)
    assert.equal((await proposals.get(p.id)).status, 'approved')
  }
  {
    const store = freshStore()
    const proposals = proposalsOf(store)
    const { owner, derived } = await ownerPair(store, 'rj')
    const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '拒绝优先' })
    const before = snapshot(store)
    const [r, a] = await Promise.allSettled([proposals.reject(p.id, { note: '先拒绝' }), proposals.approve(p.id)])
    assert.equal(r.status, 'fulfilled')
    assert.equal(a.status, 'rejected')
    assert.match(a.reason.message, /already rejected/)
    assert.deepEqual(snapshot(store), before, '拒绝后 approve 不得改任何记忆')
    const rec = await proposals.get(p.id)
    assert.equal(rec.status, 'rejected')
    assert.equal(rec.decideNote, '先拒绝')
  }
})

await ta('崩溃恢复：apply 前崩溃（intent 已落盘）→ 后续 list 恢复并完成；重复恢复不重复合并', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'cr1')
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '崩溃恢复正文', summary: '崩溃恢复摘要' })
  const orig = store.applyProposalMerge.bind(store)
  let crashed = false
  store.applyProposalMerge = async (args) => {
    if (!crashed) { crashed = true; throw new Error('simulated crash before apply') }
    return orig(args)
  }
  await assert.rejects(() => proposals.approve(p.id), /simulated crash before apply/)
  const raw = store.getMergeProposal(p.id)
  assert.equal(raw.status, 'approved')
  assert.equal(raw.resultMemoryId, null, '崩溃后处于 in-flight（approved + resultMemoryId=null）')
  assert.equal(store.getMemory(owner.id).mergedInto, null, 'apply 尚未发生')
  // 重启后 list 触发恢复
  store.applyProposalMerge = orig
  const listed = await proposals.list({ status: 'approved' })
  const rec = listed.find((x) => x.id === p.id)
  assert.ok(rec)
  assert.equal(rec.status, 'approved')
  assert.equal(rec.resultMemoryId, derived.id)
  assert.equal(rec.content, '崩溃恢复正文')
  assert.equal(rec.summary, '崩溃恢复摘要')
  assert.equal(store.getMemory(derived.id).origin, 'owner')
  assert.equal(store.getMemory(derived.id).content, '崩溃恢复正文')
  assert.equal(store.getMemory(owner.id).mergedInto, derived.id)
  const v = store.getMemory(derived.id).version
  // 再次 get/list 是幂等的
  await proposals.get(p.id)
  await proposals.list()
  assert.equal(store.getMemory(derived.id).version, v, '幂等恢复不得再增版本')
  assert.equal(store.getMemory(owner.id).version, 2)
})

await ta('崩溃恢复：merge 已应用但 proposal 结果未落盘 → get 幂等补齐 resultMemoryId，不重复改版本/来源', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'cr2')
  await store.questionMemory(owner.id, { by: 's2', note: '旧疑点' })
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '已合并但没收尾', summary: '摘要' })
  const f = { id: 'f-merge-1', type: 'redundant', status: 'open', summary: '两条重复', memoryIds: [owner.id, derived.id], createdAt: Date.now() }
  await store.addFinding(f)
  const orig = store.applyProposalMerge.bind(store)
  let crashed = false
  store.applyProposalMerge = async (args) => {
    const r = await orig(args)
    if (!crashed) { crashed = true; throw new Error('simulated crash after apply') }
    return r
  }
  await assert.rejects(() => proposals.approve(p.id), /simulated crash after apply/)
  const keepAfterApply = store.getMemory(derived.id)
  assert.equal(keepAfterApply.content, '已合并但没收尾')
  assert.equal(keepAfterApply.origin, 'owner')
  assert.equal(keepAfterApply.questioned, true, '被举旗的参与者 Flags 保留')
  assert.equal(keepAfterApply.questionedBy, 'owner-merge')
  assert.equal(store.openFindings().length, 1, '崩溃发生在 applyProposalMerge 内，findings 尚未结清')
  assert.equal(store.getMergeProposal(p.id).resultMemoryId, null)
  store.applyProposalMerge = orig
  const rec = await proposals.get(p.id)
  assert.equal(rec.status, 'approved')
  assert.equal(rec.resultMemoryId, derived.id)
  const keepFinal = store.getMemory(derived.id)
  assert.equal(keepFinal.version, keepAfterApply.version, '恢复重放不得再改版本')
  assert.equal(store.getMemory(owner.id).version, 3, '举旗一次 + 合并一次')
  assert.equal(keepFinal.origin, 'owner')
  assert.equal(keepFinal.questioned, true)
  assert.equal(store.openFindings().length, 0, '恢复后 findings 必须已结清')
})

await ta('崩溃恢复：in-flight 但参与者已失效 → 恢复时标 rejected（含原因），不写记忆，随后 reject 报告 already rejected', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'cr3')
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '将失效的申请', summary: '摘要3' })
  await store.mergeproposals.update(p.id, (cur) => ({
    ...cur,
    status: 'approved',
    content: '将失效的申请',
    summary: '摘要3',
    decidedAt: Date.now(),
    decidedBy: 'owner',
    resultMemoryId: null,
  }))
  // 归档非 owner 的 keep（owner 条只能由 owner 归档）
  await store.archiveMemory(derived.id, 'closed')
  const before = snapshot(store)
  const rec = await proposals.get(p.id)
  assert.equal(rec.status, 'rejected')
  assert.equal(rec.resultMemoryId, null)
  assert.match(rec.decideNote, /合并未能完成/)
  assert.equal(rec.content, '将失效的申请', '失败恢复仍保留申请正文供面板查看')
  assert.equal(rec.summary, '摘要3')
  assert.deepEqual(snapshot(store), before, '失败恢复不得改任何记忆')
  await assert.rejects(() => proposals.reject(p.id), /already rejected/)
})

await ta('reject 面对 in-flight approve：先恢复完成合并，再以 already approved 拒绝（不把已合并的申请标成 rejected）', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'cr4')
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: 'in-flight 拒绝' })
  const orig = store.applyProposalMerge.bind(store)
  let crashed = false
  store.applyProposalMerge = async (args) => {
    if (!crashed) { crashed = true; throw new Error('crash mid approve') }
    return orig(args)
  }
  await assert.rejects(() => proposals.approve(p.id), /crash mid approve/)
  store.applyProposalMerge = orig
  await assert.rejects(() => proposals.reject(p.id, { note: '想撤回' }), /already approved/)
  const rec = await proposals.get(p.id)
  assert.equal(rec.status, 'approved')
  assert.equal(rec.resultMemoryId, derived.id)
  assert.equal(store.getMemory(owner.id).mergedInto, derived.id)
  assert.equal(store.getMemory(derived.id).content, 'in-flight 拒绝')
})

console.log('[P1#4 proposal content survives forget + remove]')

await ta('已批准申请在参与者被遗忘后仍保留 approved 状态与 content/summary，且可被 remove', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'fg1')
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '批准并遗忘的正文', summary: '批准并遗忘的摘要' })
  await proposals.approve(p.id, { content: '批准并遗忘的正文', summary: '批准并遗忘的摘要', note: 'ok' })
  await store.forgetMemories([owner.id, derived.id], { mode: 'owner', reason: 'cleanup' })
  assert.equal(store.getMemory(owner.id), null)
  assert.equal(store.getMemory(derived.id), null)
  const rec = await proposals.get(p.id)
  assert.ok(rec, '已决定申请必须仍可读')
  assert.equal(rec.status, 'approved')
  assert.equal(rec.content, '批准并遗忘的正文')
  assert.equal(rec.summary, '批准并遗忘的摘要')
  assert.equal(rec.resultMemoryId, derived.id)
  const listed = await proposals.list()
  assert.equal(listed.find((x) => x.id === p.id).content, '批准并遗忘的正文')
  assert.deepEqual(await proposals.remove(p.id), { id: p.id, removed: true })
  assert.equal(await proposals.get(p.id), null)
  await assert.rejects(() => proposals.remove(p.id), /merge proposal not found/)
})

await ta('已拒绝申请在目标被遗忘后仍可读；pending 不能直接 remove，必须先 reject', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'fg2')
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: '将拒绝的正文', summary: '将拒绝的摘要' })
  await assert.rejects(() => proposals.remove(p.id), /pending; reject it before removing/)
  assert.ok(await proposals.get(p.id), 'pending 不能被 remove')
  await proposals.reject(p.id, { note: '不合并' })
  await store.forgetMemories([owner.id, derived.id], { mode: 'owner' })
  const rec = await proposals.get(p.id)
  assert.equal(rec.status, 'rejected')
  assert.equal(rec.content, '将拒绝的正文')
  assert.equal(rec.summary, '将拒绝的摘要')
  assert.equal(rec.decideNote, '不合并')
  assert.deepEqual(await proposals.remove(p.id), { id: p.id, removed: true })
  await assert.rejects(() => proposals.remove('mprop-nope'), /merge proposal not found/)
  await assert.rejects(() => proposals.remove('  '), /merge proposal id is required/)
})

await ta('pending 申请引用的记忆被遗忘 → 遗忘钩子标 rejected（保留正文/摘要），不误伤已决定申请', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const { owner, derived } = await ownerPair(store, 'fg3')
  const p = await proposals.request({ keepId: derived.id, mergeIds: [owner.id], content: 'pending 被遗忘的正文', summary: 'pending 被遗忘的摘要' })
  await store.forgetMemories([owner.id], { mode: 'owner', reason: 'forget target' })
  const rec = await proposals.get(p.id)
  assert.equal(rec.status, 'rejected')
  assert.equal(rec.decidedBy, 'system')
  assert.match(rec.decideNote, /遗忘/)
  assert.equal(rec.content, 'pending 被遗忘的正文')
  assert.equal(rec.summary, 'pending 被遗忘的摘要')
  assert.equal(store.getMemory(derived.id).content, 'derived 原文 fg3', 'keep 记忆不被申请状态影响')
  assert.deepEqual(await proposals.remove(p.id), { id: p.id, removed: true })
})

console.log('[P2 forget order: cleanup refs before deleting the memory]')

await ta('遗忘中途失败：记忆本体仍在，已清引用不复活，重试后全部清干净、墓碑无正文', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const m = await mem(store, {
    content: '遗忘故障注入专用原文片段一二三四五',
    summary: '遗忘故障注入摘要',
    keywords: ['遗忘故障注入关键词'],
  })
  const other = await mem(store, { content: '申请另一方的正文', summary: '另一方', origin: 'owner' })
  await store.recordExposure('sess-1', [m.id])
  await store.replaceBPlan('sess-1', 'idle', [
    { id: m.id, score: 0.9, reason: '旧名单', source: 'idle', ttlTurns: 3, createdAt: Date.now() },
  ])
  const linked = await store.addCandidate('sess-1', {
    turn: 1, seqStart: 1, seqEnd: 2, topic: 'linked', summary: '由记忆生成的候选', rationale: 'r', signals: [],
  })
  await store.patchCandidate(linked.id, { stage: 'audited', memoryId: m.id })
  const late = await store.addCandidate('sess-1', {
    turn: 2, seqStart: 3, seqEnd: 4, topic: 'late', summary: '清理途中并发关联的候选', rationale: 'r', signals: [],
  })
  await store.addFinding({
    id: 'f-forget-1', type: 'conflict', status: 'open',
    summary: '冲突包含原文：' + m.content,
    memoryIds: [m.id], createdAt: Date.now(),
  })
  await store.runs.put('run-forget-1', {
    id: 'run-forget-1', createdAt: Date.now(),
    detail: `扫描了 ${m.id}：${m.content}`,
    scan: { route: `route ${m.id}`, error: '' },
  })
  const p = await proposals.request({
    keepId: m.id, mergeIds: [other.id], content: '待批准申请的保留正文', summary: '待批准保留摘要',
  })
  const beforeMemory = structuredClone(store.getMemory(m.id))

  let releaseGate
  let enteredGate
  const entered = new Promise((r) => { enteredGate = r })
  const gate = new Promise((r) => { releaseGate = r })
  const origFindingDeleteMany = store.findings.deleteMany.bind(store.findings)
  store.findings.deleteMany = async () => {
    enteredGate()
    await gate
    throw new Error('injected cleanup failure before delete')
  }

  const attempt = store.forgetMemories([m.id], { mode: 'owner', reason: '故障测试' })
  await entered
  // 清理正在途中：记忆还在，但其他短锁写入方不能把它重新挂回 B 名单/候选料
  await store.upsertBPlanItem('sess-1', {
    id: m.id, score: 0.8, reason: '并发重挂', source: 'model', ttlTurns: 2, createdAt: Date.now(),
  })
  await store.patchCandidate(late.id, { stage: 'audited', memoryId: m.id })
  assert.equal(store.getBPlan('sess-1').items.length, 0, '遗忘途中不能重挂 B 名单')
  assert.equal(store.candidates.get(late.id).memoryId, undefined, '遗忘途中不能给候选料挂回该记忆')
  releaseGate()
  await assert.rejects(() => attempt, /injected cleanup failure before delete/)
  store.findings.deleteMany = origFindingDeleteMany

  assert.deepEqual(store.getMemory(m.id), beforeMemory, '清理失败时绝不能先删记忆本体')
  assert.equal(store.getMemory(m.id).version, beforeMemory.version, '失败的遗忘不改记忆版本')
  const rows = [...store.feedback.entries()].filter(([, r]) => r.memoryId === m.id)
  assert.equal(rows.length, 0, '先做的反馈清理可重入，已清行不再存在')
  assert.equal(store.candidates.get(linked.id), undefined, '先做的专属候选料清理不复活')
  assert.ok(store.findings.get('f-forget-1'), '故障点尚未清掉的 finding 保留到重试')
  assert.equal(store.getMergeProposal(p.id).status, 'pending', '本体未删前不能提前决定申请')
  const pendingRows = [...store.forgetlog.entries()].map(([, r]) => r)
  assert.equal(pendingRows.length, 1, '失败保留一条无正文待办，不能伪装成已完成墓碑')
  assert.equal(pendingRows[0].state, 'pending')
  assert.equal(pendingRows[0].deletedAt, null)
  assert.equal(pendingRows[0].cleaned.candidates, 1, '已完成阶段的清理计数随待办持久化')
  assert.equal(pendingRows[0].cleaned.feedbackRows, 1)
  assert.equal(store._forgettingMemoryIds.has(m.id), true, '未完成遗忘期间继续挡住引用回流')
  assert.equal((await createForgetApi({ store }).log()).length, 0, 'pending 意图不出现在完成墓碑列表')

  const retry = await store.forgetMemories([m.id], { mode: 'owner', reason: '故障测试' })
  assert.equal(retry.forgotten, 1)
  assert.deepEqual(retry.ids, [m.id])
  assert.equal(store.getMemory(m.id), null, '重试成功才删本体')
  assert.equal(store.findings.get('f-forget-1'), undefined)
  assert.equal(store.getBPlan('sess-1').items.length, 0)
  assert.equal(store.candidates.get(linked.id), undefined)
  const run = store.runs.get('run-forget-1')
  assert.ok(!run.detail.includes(m.id) && !run.detail.includes(m.content), 'run detail 的 id 与原文都要脱敏')
  assert.ok(run.detail.includes('[已遗忘]'))
  assert.ok(!run.scan.route.includes(m.id))
  assert.ok(run.detail.includes('扫描了'), '共享 run 不被整行删除')
  const kept = store.getMergeProposal(p.id)
  assert.equal(kept.status, 'rejected')
  assert.equal(kept.decidedBy, 'system')
  assert.equal(kept.content, '待批准申请的保留正文', 'pending 申请只标 rejected，保留正文')
  assert.equal(kept.summary, '待批准保留摘要')
  assert.equal(store.getMemory(other.id).content, '申请另一方的正文')
  const tomb = [...store.forgetlog.entries()][0][1]
  assert.equal(store.forgetlog.size, 1, '完成墓碑复用同一待办记录，不新增第二条')
  assert.equal(tomb.state, 'complete')
  assert.equal(tomb.memoryId, m.id)
  assert.equal(tomb.mode, 'owner')
  assert.equal('content' in tomb, false)
  assert.equal('summary' in tomb, false)
  assert.equal('keywords' in tomb, false)
  assert.equal(JSON.stringify(tomb).includes(m.content), false, '墓碑绝不能序列化出正文')
})

await ta('自动遗忘同样先清引用再删本体；guard 拒绝时任何引用都不动', async () => {
  const store = freshStore()
  const denied = await mem(store, { content: '保留的自动清理对象', validity: 'stale' })
  await store.recordExposure('sess-a', [denied.id])
  const refused = await store.forgetMemories([denied.id], {
    mode: 'auto', reason: 'retention-expired', guard: () => false,
  })
  assert.equal(refused.forgotten, 0)
  assert.ok(store.getMemory(denied.id))
  assert.equal([...store.feedback.entries()].filter(([, r]) => r.memoryId === denied.id).length, 1)
  assert.equal(store.forgetlog.size, 0)

  const m = await mem(store, { content: '自动清理的原正文', validity: 'invalid' })
  await store.recordExposure('sess-a', [m.id])
  const origDeleteMany = store.memories.deleteMany.bind(store.memories)
  store.memories.deleteMany = async () => { throw new Error('injected delete failure') }
  await assert.rejects(
    () => store.forgetMemories([m.id], { mode: 'auto', reason: 'retention-expired', guard: () => true }),
    /injected delete failure/,
  )
  store.memories.deleteMany = origDeleteMany
  assert.ok(store.getMemory(m.id), '删本体失败时记忆仍在')
  assert.equal([...store.feedback.entries()].filter(([, r]) => r.memoryId === m.id).length, 0, '引用已先清')
  assert.equal(store.forgetlog.size, 1, '删本体失败后保留可恢复的 pending 删除意图')
  assert.equal([...store.forgetlog.entries()][0][1].state, 'pending')
  assert.equal(store._forgettingMemoryIds.has(m.id), true)
  const retry = await store.forgetMemories([m.id], {
    mode: 'auto', reason: 'retention-expired', guard: () => false,
  })
  assert.equal(retry.forgotten, 1)
  assert.equal(store.getMemory(m.id), null)
  const tomb = [...store.forgetlog.entries()][0][1]
  assert.equal(store.forgetlog.size, 1)
  assert.equal(tomb.state, 'complete')
  assert.equal(tomb.mode, 'auto')
  assert.equal(tomb.reason, 'retention-expired')
  assert.equal(store._forgettingMemoryIds.size, 0)
})

await ta('删本体后写完成墓碑前崩溃：重启后按 pending 补完，计数不重复、墓碑无正文', async () => {
  const store = freshStore()
  const m = await mem(store, {
    content: '删后崩溃测试原文片段足够长',
    summary: '删后崩溃测试摘要',
    validity: 'stale',
  })
  await store.recordExposure('sess-crash', [m.id])
  await store.replaceBPlan('sess-crash', 'idle', [
    { id: m.id, score: 0.8, reason: '待清', source: 'idle', ttlTurns: 2, createdAt: Date.now() },
  ])
  const origUpdate = store.forgetlog.update.bind(store.forgetlog)
  let failComplete = true
  store.forgetlog.update = async (k, fn) => {
    if (failComplete && fn()?.state === 'complete') throw new Error('crash before complete tombstone')
    return origUpdate(k, fn)
  }
  await assert.rejects(() => store.forgetMemories([m.id], { mode: 'owner', reason: '崩溃测试' }), /crash before complete/)
  store.forgetlog.update = origUpdate
  assert.equal(store.getMemory(m.id), null, '本体已删除')
  const pending = [...store.forgetlog.entries()][0][1]
  assert.equal(pending.state, 'pending')
  assert.equal(pending.deletedAt, null)
  assert.equal(pending.cleaned.feedbackRows, 1)
  assert.equal(pending.cleaned.bplanItems, 1)

  // 新进程：构造时即从持久化 pending 恢复护栏，再通过启动恢复补完。
  const restarted = new Store({
    memories: store.memories,
    candidates: store.candidates,
    progress: store.progress,
    findings: store.findings,
    runs: store.runs,
    s2state: store.s2state,
    bplans: store.bplans,
    pins: store.pins,
    feedback: store.feedback,
    feedbackstats: store.feedbackstats,
    reinforce: store.reinforce,
    forgetlog: store.forgetlog,
    mergeproposals: store.mergeproposals,
    splitproposals: store.splitproposals,
  })
  assert.equal(restarted._forgettingMemoryIds.has(m.id), true, '重启后未恢复前仍须挡住引用回流')
  assert.equal((await createForgetApi({ store: restarted }).log()).length, 0)
  const t = Date.now() + 123
  const rec = await restarted.recoverForgetJobs({ now: t })
  assert.equal(rec.total, 1)
  assert.equal(rec.recovered, 1)
  assert.equal(rec.failed, 0)
  assert.equal(restarted._forgettingMemoryIds.size, 0)
  const done = [...restarted.forgetlog.entries()][0][1]
  assert.equal(restarted.forgetlog.size, 1, '恢复复用 pending 记录，不重复写墓碑')
  assert.equal(done.state, 'complete')
  assert.equal(done.deletedAt, t)
  assert.equal(done.cleaned.feedbackRows, 1, '保留原阶段计数，不因重放翻倍')
  assert.equal(done.cleaned.bplanItems, 1)
  assert.equal(JSON.stringify(done).includes(m.content), false, 'pending/complete 全程都不含正文')
  assert.equal((await restarted.recoverForgetJobs({ now: t + 1 })).total, 0, '再次恢复是幂等的')
})

console.log('[P1#8 memory_merge tool validation]')

await ta('memory_merge 在任何 mutation 前拒绝重复/自并/缺失/已归档/已合并/失效/过时/跨域，并保持 changes 不变', async () => {
  const store = freshStore()
  const state = createState()
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const merge = specs.find((s) => s.name === 'memory_merge')
  assert.ok(merge)
  const a = await mem(store, { content: 'A 正文' })
  const b = await mem(store, { content: 'B 正文' })
  const archived = await mem(store, { content: '归档条' })
  await store.archiveMemory(archived.id, 'closed')
  const merged = await mem(store, { content: '已并入条' })
  await store.patchMemory(merged.id, { mergedInto: a.id })
  const invalid = await mem(store, { content: '失效条', validity: 'invalid' })
  const stale = await mem(store, { content: '过时条', validity: 'stale' })
  const cross = await mem(store, { content: '跨域条', domainKey: 'D:\\q' })
  const owner = await mem(store, { content: 'owner 原文不可动', origin: 'owner' })
  const before = snapshot(store)
  const cases = [
    [{ keep: a.id, merge: [b.id, b.id], content: 'M' }, /duplicate merge id/],
    [{ keep: a.id, merge: [a.id], content: 'M' }, /must not include the keep/],
    [{ keep: a.id, merge: [], content: 'M' }, /are all required/],
    [{ keep: a.id, merge: [b.id], content: '   ' }, /are all required/],
    [{ keep: 'm-nope', merge: [b.id], content: 'M' }, /memory not found/],
    [{ keep: a.id, merge: [b.id, 'm-nope'], content: 'M' }, /memory not found/],
    [{ keep: a.id, merge: [b.id, archived.id], content: 'M' }, /no longer active/],
    [{ keep: archived.id, merge: [b.id], content: 'M' }, /no longer active/],
    [{ keep: a.id, merge: [b.id, merged.id], content: 'M' }, /no longer active/],
    [{ keep: a.id, merge: [b.id, invalid.id], content: 'M' }, /no longer active/],
    [{ keep: a.id, merge: [b.id, stale.id], content: 'M' }, /no longer active/],
    [{ keep: a.id, merge: [b.id, cross.id], content: 'M' }, /refusing cross-domain merge/],
    [{ keep: a.id, merge: [b.id, ''], content: 'M' }, /must be non-empty/],
  ]
  for (const [args, re] of cases) {
    await assert.rejects(() => merge.execute(args), re, JSON.stringify(args))
    assert.deepEqual(snapshot(store), before, '非法 memory_merge 不得改动任何记忆: ' + JSON.stringify(args))
    assert.equal(state.changes, 0, '非法 memory_merge 不增加 changes')
  }
})

await ta('memory_merge 涉及 owner 时只提交申请不改任何原文；合法派生合并正常执行', async () => {
  const store = freshStore()
  const state = createState()
  const proposals = proposalsOf(store)
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const merge = specs.find((s) => s.name === 'memory_merge')
  const a = await mem(store, { content: 'A 正文' })
  const b = await mem(store, { content: 'B 正文' })
  const owner = await mem(store, { content: 'owner 原文', summary: 'owner 摘要', origin: 'owner' })
  const before = snapshot(store)
  const ro = await merge.execute({ keep: a.id, merge: [b.id, owner.id], content: '申请合并正文', summary: '申请合并摘要', reason: '重复' })
  assert.equal(ro.status, 'owner-approval-required')
  assert.deepEqual(ro.merged, [])
  assert.equal(state.changes, 0)
  assert.deepEqual(snapshot(store), before, '涉及 owner 的工具调用不得直接改任何记忆')
  const prop = await proposals.get(ro.proposalId)
  assert.equal(prop.status, 'pending')
  assert.equal(prop.keepId, a.id)
  assert.deepEqual(prop.mergeIds, [b.id, owner.id])
  assert.equal(prop.content, '申请合并正文')
  assert.equal(prop.summary, '申请合并摘要')
  await proposals.reject(prop.id)
  // owner 作为 keep
  const ro2 = await merge.execute({ keep: owner.id, merge: [b.id], content: 'owner keep 的申请' })
  assert.equal(ro2.status, 'owner-approval-required')
  assert.deepEqual(snapshot(store), before, 'owner 作为 keep 也不得直接改记忆')
  await proposals.reject(ro2.proposalId)
  // 合法派生合并
  const rb = await merge.execute({ keep: a.id, merge: [b.id], content: '合法合并后的正文', summary: '合法合并摘要' })
  assert.equal(rb.status, 'merged')
  assert.deepEqual(rb.merged, [b.id])
  assert.equal(store.getMemory(a.id).content, '合法合并后的正文')
  assert.equal(store.getMemory(b.id).mergedInto, a.id)
  assert.ok(state.changes >= 1)
})

await ta('memory_merge 并发落旗/变更置信度：锁内派生现态，不在锁外快照后另行改写', async () => {
  const store = freshStore()
  const state = createState()
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const merge = specs.find((s) => s.name === 'memory_merge')
  const keep = await mem(store, { content: '并发合并主条正文', summary: '主条', confidence: 0.9 })
  const victim = await mem(store, { content: '并发合并被并条', summary: '被并条', confidence: 0.8 })
  const origMerge = store.mergeMemories.bind(store)
  // 模拟工具读到快照后、真正拿参与者 mem 锁前，另一写入改低了被并条并给它举旗。
  store.mergeMemories = async (args) => {
    await store.patchMemory(victim.id, { confidence: 0.2 })
    await store.questionMemory(victim.id, { by: 's2-update', note: '并发写入的疑点' })
    return origMerge(args)
  }
  const r = await merge.execute({ keep: keep.id, merge: [victim.id], content: '并发后最终合并正文' })
  store.mergeMemories = origMerge
  assert.equal(r.status, 'merged')
  const merged = store.getMemory(keep.id)
  assert.equal(merged.confidence, 0.2, '置信度下限必须包含并发改低后的现态')
  assert.equal(merged.questioned, true, '并发新增的举旗不能漏挂')
  assert.equal(merged.questionedBy, 's2-merge')
  assert.equal(merged.version, 2, '主条仍只写一次、只递增一版')
  assert.equal(store.getMemory(victim.id).mergedInto, keep.id)
})

await ta('owner 审批合并：审批等待期间被并条被改低/举旗，批准结果仍含最新置信度与旗标', async () => {
  const store = freshStore()
  const proposals = proposalsOf(store)
  const owner = await mem(store, { content: 'owner 审批并发原文', summary: 'owner 并发摘要', origin: 'owner', confidence: 0.8 })
  const derived = await mem(store, { content: '派生审批并发正文', summary: '派生并发摘要', confidence: 0.9 })
  const p = await proposals.request({
    keepId: derived.id,
    mergeIds: [owner.id],
    content: '审批并发合并结果正文',
    summary: '审批并发合并结果',
  })
  const origApply = store.applyProposalMerge.bind(store)
  store.applyProposalMerge = async (args) => {
    // 模拟审批人在等待参与者 mem 锁期间，另一并发写入改低并并举起 owner 条。
    await store.patchMemory(owner.id, { confidence: 0.15 })
    await store.questionMemory(owner.id, { by: 's2-update', note: '审批等待期间的新疑点' })
    return origApply(args)
  }
  await proposals.approve(p.id, { content: '审批并发合并结果正文', summary: '审批并发合并结果', note: '批准' })
  store.applyProposalMerge = origApply
  const keep = store.getMemory(derived.id)
  assert.equal(keep.origin, 'owner')
  assert.equal(keep.confidence, 0.15, '不得用审批前快照的 0.8 下限')
  assert.equal(keep.questioned, true, '不得漏掉等待期间新增的举旗')
  assert.equal(keep.questionedBy, 'owner-merge')
  assert.equal(keep.version, 2, '来源、旗标、置信度与正文只在同一次主条写入里更新')
  const rec = await proposals.get(p.id)
  assert.equal(rec.status, 'approved')
  assert.equal(rec.resultMemoryId, derived.id)
})

await ta('合并置信度只按锁内实际最低值，不接受外部提高后的 confidenceFloor', async () => {
  const store = freshStore()
  const a = await mem(store, { content: '外部下限主条', confidence: 0.9 })
  const b = await mem(store, { content: '外部下限低值条', confidence: 0.2 })
  const r = await store.mergeMemories({
    keepId: a.id, mergeIds: [b.id], content: '外部下限合并正文', confidenceFloor: 0.95,
  })
  assert.deepEqual(r, { keepId: a.id, merged: [b.id] })
  assert.equal(store.getMemory(a.id).confidence, 0.2)
})

console.log('[P2#13 memory_feedback grounding + persistent dedupe]')

await ta('memory_feedback 必须有本会话真实使用事实；无凭据/别会话/仅 judged/无会话一律拒绝且不落 judged 行', async () => {
  const store = freshStore()
  const state = createState()
  state.sessionIds = ['sess-1']
  const specs = buildS2ToolSpecs({ store, state, ctx: {}, config: {} })
  const fb = specs.find((s) => s.name === 'memory_feedback')
  const a = await mem(store, { content: '用于反馈测试的记忆' })
  const b = await mem(store, { content: '没有使用过的记忆' })
  const judgedRows = () => [...store.feedback.entries()].filter(([, x]) => x.kind === 'judged')
  await assert.rejects(() => fb.execute({ memoryId: a.id, score: 0.8, note: '凭空' }), /no usage fact/)
  assert.equal(judgedRows().length, 0)
  // 别的会话用过不算
  await store.recordFeedbackEvent({ sessionId: 'sess-other', memoryId: a.id, kind: 'read', source: 'program' })
  await assert.rejects(() => fb.execute({ memoryId: a.id, score: 0.8 }), /no usage fact/)
  // judged 不能给自己背书
  await store.recordFeedbackEvent({ sessionId: 'sess-1', memoryId: a.id, kind: 'judged', source: 'idle', score: 0.9 })
  await assert.rejects(() => fb.execute({ memoryId: a.id, score: 0.8 }), /no usage fact/)
  assert.equal(judgedRows().length, 1, '只应存在手动种下的那条，工具没有新增')
  // 无使用事实的只要不传 score（判断不了）也不能记
  await assert.rejects(() => fb.execute({ memoryId: b.id, note: '判断不了' }), /no usage fact/)
  // 另一会话确实用过 b：sess-1 仍不能判 b
  await store.recordExposure('sess-other', [b.id])
  await assert.rejects(() => fb.execute({ memoryId: b.id, score: 0.5 }), /no usage fact/)
  // 无会话
  const fbNo = buildS2ToolSpecs({ store, state: createState(), ctx: {}, config: {} }).find((s) => s.name === 'memory_feedback')
  await assert.rejects(() => fbNo.execute({ memoryId: a.id, score: 0.5 }), /only works in an idle run/)
})

await ta('exposed / read / picked 任一使用事实即可判；同会话同记忆重复调用只更新同一行且 count=1', async () => {
  const store = freshStore()
  const state = createState()
  state.sessionIds = ['sess-1']
  const fb = buildS2ToolSpecs({ store, state, ctx: {}, config: {} }).find((s) => s.name === 'memory_feedback')
  const a = await mem(store, { content: '曝光过的记忆' })
  const b = await mem(store, { content: '被读过的记忆' })
  const c = await mem(store, { content: '被点名的记忆' })
  await store.recordExposure('sess-1', [a.id])
  await store.recordFeedbackEvent({ sessionId: 'sess-1', memoryId: b.id, kind: 'read', source: 'program' })
  await store.recordFeedbackEvent({ sessionId: 'sess-1', memoryId: c.id, kind: 'picked', source: 'program' })
  const r1 = await fb.execute({ memoryId: a.id, score: 0.7, note: '帮上了' })
  assert.deepEqual(r1, { memoryId: a.id, recorded: true, unknown: false, score: 0.7 })
  const key = 'fbj:sess-1:' + a.id
  let row = store.feedback.get(key)
  assert.ok(row, '使用稳定键 fbj:<session>:<memory> 落盘')
  assert.equal(row.kind, 'judged')
  assert.equal(row.source, 'idle')
  assert.equal(row.count, 1)
  assert.equal(row.score, 0.7)
  assert.equal(row.note, '帮上了')
  const created = row.createdAt
  // 同会话同记忆再次调用（包括改为判断不了）：仍只有一行，不重复计数
  const r2 = await fb.execute({ memoryId: a.id, note: '后来判断不了' })
  assert.equal(r2.unknown, true)
  row = store.feedback.get(key)
  assert.equal(row.score, null)
  assert.equal(row.note, '后来判断不了')
  assert.equal(row.count, 1)
  assert.equal(row.createdAt, created)
  const judgedA = [...store.feedback.entries()].filter(([, x]) => x.kind === 'judged' && x.memoryId === a.id)
  assert.equal(judgedA.length, 1)
  // 不同记忆各自一行
  await fb.execute({ memoryId: b.id, score: 0.5 })
  await fb.execute({ memoryId: c.id, score: 1 })
  const judged = [...store.feedback.entries()].filter(([, x]) => x.kind === 'judged' && x.source === 'idle')
  assert.equal(judged.length, 3)
  // 另一个会话有该记忆的使用事实时可独立判定
  await store.recordExposure('sess-2', [a.id])
  const fb2 = buildS2ToolSpecs({ store, state: Object.assign(createState(), { sessionIds: ['sess-2'] }), ctx: {}, config: {} }).find((s) => s.name === 'memory_feedback')
  await fb2.execute({ memoryId: a.id, score: 0.3 })
  assert.equal(store.feedback.get('fbj:sess-2:' + a.id).score, 0.3)
  assert.equal(store.feedback.get(key).score, null, '会话之间互不覆盖')
})

console.log('[P2#9 renderFindings summary]')

await ta('buildTaskPrompt 渲染 findings 的真实 summary，空/缺失时安全回退 note', () => {
  const prompt = buildTaskPrompt({
    role: { id: 'timer', task: 's2-timer.md', persona: 'persona-timer.md' },
    state: {
      id: 'timer', cwd: '', sessionIds: [], pending: [], changes: 0,
      findings: [
        { id: 'f-real', type: 'redundant', summary: '真实结论：两条重复', note: '旧备注不该出现', memoryIds: ['m1', 'm2'] },
        { id: 'f-note', type: 'conflict', note: '只有旧备注时的回退', memoryIds: ['m3'] },
        { id: 'f-empty', type: 'audit', summary: '   ', note: '空摘要回退备注', memoryIds: ['m4'] },
        { id: 'f-none', type: 'audit', memoryIds: ['m5'] },
      ],
    },
    config: { mode: 'default' },
    material: '（无）',
  })
  assert.ok(prompt.includes('- [redundant] f-real：真实结论：两条重复 → m1, m2'), '应渲染 summary 而非 note')
  assert.ok(!prompt.includes('旧备注不该出现'), '有 summary 时不应显示旧 note')
  assert.ok(prompt.includes('- [conflict] f-note：只有旧备注时的回退 → m3'))
  assert.ok(prompt.includes('- [audit] f-empty：空摘要回退备注 → m4'))
  assert.ok(prompt.includes('- [audit] f-none： → m5'))
})

console.log('[P2#9 archive / unarchive store helpers]')

await ta('archiveMemory 递增版本；unarchiveMemory 清 archivedAt/archivedReason、递增 version/updatedAt，缺失或未归档返回 null', async () => {
  const store = freshStore()
  const a = await mem(store, { content: '将被归档' })
  const t0 = Date.now()
  const archived = await store.archiveMemory(a.id, 'workspace closed', { actor: 'system' })
  assert.ok(archived.archivedAt >= t0)
  assert.equal(archived.archivedReason, 'workspace closed')
  assert.equal(archived.version, 2, 'archiveMemory 必须 bump version')
  const vBefore = archived.version
  const uAt = archived.updatedAt
  await new Promise((r) => setTimeout(r, 5))
  const restored = await store.unarchiveMemory(a.id, { reason: 'workspace reopened', actor: 'owner' })
  assert.equal(restored.archivedAt, null)
  assert.equal(restored.archivedReason, null)
  assert.equal(restored.version, vBefore + 1)
  assert.ok(restored.updatedAt >= uAt)
  const stored = store.getMemory(a.id)
  assert.equal(stored.archivedAt, null)
  assert.equal(stored.version, vBefore + 1)
  // 未归档再 unarchive → null，不改版本
  const snap = snapshot(store)
  assert.equal(await store.unarchiveMemory(a.id), null)
  assert.equal(await store.unarchiveMemory('m-nope'), null)
  assert.deepEqual(snapshot(store), snap)
  // 第二次归档再解档也正常
  const again = await store.archiveMemory(a.id, 'again')
  assert.equal(again.version, vBefore + 2)
  const restored2 = await store.unarchiveMemory(a.id)
  assert.equal(restored2.version, vBefore + 3)
  assert.equal(restored2.archivedAt, null)
  // 人工记忆只能由 owner 解档；系统/工作区同步不能擅自恢复。
  const ownerRec = await store.createMemory({
    content: 'owner 亲自归档的人工条', summary: 'owner 归档', origin: 'owner', domain: 'project', domainKey: 'D:\\p',
  })
  await store.archiveMemory(ownerRec.id, 'owner 手动归档', { actor: 'owner' })
  await assert.rejects(
    () => store.unarchiveMemory(ownerRec.id, { actor: 'system', reason: 'workspace reopened' }),
    /unarchived only by the owner/,
  )
  assert.ok(store.getMemory(ownerRec.id).archivedAt, '系统解档被拒后人工条仍保持归档')
  const restoredOwner = await store.unarchiveMemory(ownerRec.id, { actor: 'owner' })
  assert.equal(restoredOwner.archivedAt, null)
})

await ta('待恢复的遗忘意图不伪装成已完成记录：面板计数只统计有墓碑的条目', async () => {
  const store = freshStore()
  await store.forgetlog.put('pending-only', {
    id: 'pending-only', memoryId: 'm1', mode: 'owner', reason: 'test', origin: 'derived',
    domain: 'project', domainKey: 'D:\\p', validity: 'active', recall: 'normal',
    state: 'pending', startedAt: Date.now(), deletedAt: null, cleaned: { findings: 2 },
  })
  await store.forgetlog.put('done', {
    id: 'done', memoryId: 'm2', mode: 'owner', reason: 'test', origin: 'derived',
    domain: 'project', domainKey: 'D:\\p', validity: 'active', recall: 'normal',
    state: 'complete', startedAt: Date.now(), deletedAt: Date.now(), cleaned: {},
  })
  const bridge = createUiBridge({ store })
  const dash = await bridge.handlers.dashboard()
  assert.equal(dash.forget.logCount, 1, '恢复中的 pending 不能计入完成遗忘数')
})

console.log(`\n${pass} passed, ${failed} failed`)
