/**
 * S2 主流程的离线测试：不接真模型、不接真宿主。
 *
 * 验证四件在真实运行里最容易坏的事：
 *  1) `setup` 回调里到底装了什么（预设挂载 / persona 注入 / 工具分权 / 工具注册）；
 *  2) `runOnce` 把活交给 agent 之后，能正确等它安静、读 turn/end、dispose、归档；
 *  3) 归档判据：只归档自己的任务会话，别的会话一个都不许动；
 *  4) 队列：同 key 去重、不同 key 也串行（singleton）。
 *
 * 运行：ELECTRON_RUN_AS_NODE=1 "<dsh exe>" --import ./test/asar-loader.mjs test/s2-run.mjs
 */
import assert from 'node:assert/strict'
import { runOnce, archiveTaskSession, pickSessions, buildTaskPrompt } from '../src/s2/runner.js'
import { makeQueue, makeSingleton } from '../src/s2/queue.js'
import { newTaskSessionId, isTaskSessionId, S2_TOOLS } from '../src/s2/mid.js'
import { checkMergePlan, checkSplitPlan, mergeCandidates } from '../src/s2/merge.js'
import { checkTidyPlan } from '../src/s2/tidy.js'
import { normalizeFindings, buildScanUser } from '../src/s2/scan.js'
import { buildS2ToolSpecs, lineOf, resolveKey } from '../src/s2/tools.js'

class FakeTable {
  constructor() { this.m = new Map() }
  get(k) { return this.m.get(k) }
  put(k, v) { this.m.set(k, v); return Promise.resolve() }
  delete(k) { return Promise.resolve(this.m.delete(k)) }
  async update(k, fn) { if (!this.m.has(k)) throw new Error('missing-key'); const n = fn(this.m.get(k)); this.m.set(k, n); return n }
  *entries() { yield* this.m.entries() }
  *keys() { yield* this.m.keys() }
  get size() { return this.m.size }
}

const tables = {
  memories: new FakeTable(),
  candidates: new FakeTable(),
  progress: new FakeTable(),
  findings: new FakeTable(),
  runs: new FakeTable(),
  s2state: new FakeTable(),
}
const { Store } = await import('../src/store.js')
const store = new Store(tables)

const config = {
  mode: 'default',
  s2AgentMaxOutputTokens: 8000,
  s2RunTimeoutMs: 600000,
  s2MaxSessionsPerRun: 2,
  s2BacklogDays: 7,
  s2ScanBatchSize: 40,
  s2AuditMaxTokens: 3000,
  auditTimeoutMs: 60000,
  preferLowestReasoning: true,
  llmProvider: '',
  llmModel: '',
}

// ── 1) setup 回调：装了什么 ───────────────────────────────────────────
let captured = null
const created = []
const disposed = []
const archived = []

function makeFakeAgent(sessionId, { turnEndReason = { kind: 'completed' } } = {}) {
  const events = []
  let seq = 0
  const session = {
    id: sessionId,
    header: { id: sessionId, cwd: '/proj' },
    get seq() { return seq },
    append(type, data) {
      seq++
      events.push({ seq, type, data })
      return seq
    },
    snapshotEvents(fromSeq = 0) { return events.filter((e) => e.seq >= fromSeq) },
    requestHeader() { return { config: { provider: 'p', model: 'm' } } },
  }
  return {
    id: sessionId,
    session,
    status: 'idle',
    async whenIdle() {
      // 模拟"跑完一轮"：投递 prompt 之后产生 assistant 与 turn/end
      if (session.seq === 0) return
      if (!events.some((e) => e.type === 'turn/end')) {
        session.append('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } })
        session.append('turn/end', { turn: 1, reason: turnEndReason })
      }
    },
    followup(msg) { session.append('user/message', msg) },
  }
}

const registry = {
  archivedSessionIds: [],
  pinnedSessionIds: [],
  archiveSession: async (id) => archived.push(id),
}

const fakeCtx = {
  logger: { info: () => {}, warn: (...a) => console.log('WARN', ...a) },
  get(name) {
    if (name === 'agentPresets') return { mount: async (ctx) => { captured.presetMounted = true; void ctx } }
    if (name === 'workspaceRegistry') return registry
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
    return undefined
  },
  agents: {
    list: () => [],
    get: (id) => created.find((a) => a.id === id),
    async create(opts) {
      const agent = makeFakeAgent(opts.sessionId)
      const agentCtx = {
        systemPrompt: { section: (s) => { if (!captured.sections) captured.sections = []; captured.sections.push(s) }, getSectionOrder: () => 10 },
        tools: {
          restrict: (f) => { captured.restrict = f; return () => {} },
          register: (t) => { if (!captured.tools) captured.tools = []; captured.tools.push(t.name); return () => {} },
        },
      }
      captured = captured || {}
      // 真宿主在 create 解析之前就跑完 setup
      await opts.setup(agentCtx, agent)
      created.push(agent)
      agent.followup = (msg) => {
        agent.session.append('user/message', msg)
        // 主流程必须恰好调一次 memory_report；这里模拟它调了
        agent.session.append('tool/call', { name: 'memory_report' })
      }
      return {
        agent,
        dispose: async () => {
          disposed.push(agent.id)
          // 真宿主 dispose 之后 agents.get() 就查不到了；归档判据依赖这一点。
          const i = created.indexOf(agent)
          if (i >= 0) created.splice(i, 1)
        },
      }
    },
  },
  sessions: { list: () => [] },
}

const defineTool = (spec) => spec

// ── 2) runOnce 全流程 ────────────────────────────────────────────────
const taskId = newTaskSessionId()
assert.ok(isTaskSessionId(taskId), 'task session id must match the claimable pattern')
assert.ok(!isTaskSessionId('session-61039c83'), 'an ordinary session must not match')

const r = await runOnce({
  ctx: fakeCtx,
  store,
  config,
  trigger: 'idle',
  scope: 'idle:abc',
  cwd: '/proj',
  sessionIds: ['abc'],
  defineTool,
})

assert.equal(r.status, 'completed', 'run should complete: ' + r.detail)
assert.ok(captured.presetMounted, 'setup must mount the preset')
assert.equal(captured.sections.length, 2, 'setup must inject two prompt sections')
assert.equal(captured.sections[0].name, 'tluo-memory:s2-persona')
assert.ok(captured.sections[0].text.length > 200, 'persona text looks empty')
assert.equal(captured.sections[1].name, 'tluo-memory:s2-scope')
assert.ok(captured.sections[1].text.includes('/proj'), 'scope section must name the workspace')
assert.deepEqual(captured.restrict.allow, S2_TOOLS, 'tool restriction must be the S2 allow list')
assert.equal(captured.tools.length, S2_TOOLS.length, 'every allowed tool must actually be registered')
for (const name of S2_TOOLS) assert.ok(captured.tools.includes(name), 'missing tool: ' + name)

// 跑完必须 dispose + 归档，否则会话列表里会留下垃圾
assert.equal(disposed.length, 1, 'handle.dispose must be called once')
assert.deepEqual(archived, [disposed[0]], 'the task session must be archived, and only it')

// runs 表留痕
const runRows = [...tables.runs.entries()]
assert.equal(runRows.length, 1)
assert.equal(runRows[0][1].status, 'completed')

// ── 3) 归档判据：不是自己的会话绝不碰 ────────────────────────────────
archived.length = 0
assert.equal(await archiveTaskSession(fakeCtx, 'session-61039c83', null), false, 'must refuse a non-task session')
assert.equal(await archiveTaskSession(fakeCtx, 'session-61039c83-abc', null), false)
assert.equal(archived.length, 0, 'nothing may be archived for a foreign session')
const mine = newTaskSessionId()
assert.equal(await archiveTaskSession(fakeCtx, mine, null), true)
assert.deepEqual(archived, [mine])

// 已归档 / 已固定 / 还活着 三个跳过条件
const reg = fakeCtx.get('workspaceRegistry')
reg.archivedSessionIds.push(mine)
assert.equal(await archiveTaskSession(fakeCtx, mine, null), false, 'already archived must be skipped')
reg.archivedSessionIds.length = 0
reg.pinnedSessionIds.push(mine)
assert.equal(await archiveTaskSession(fakeCtx, mine, null), false, 'pinned must be skipped')
reg.pinnedSessionIds.length = 0
const liveId = newTaskSessionId()
created.push({ id: liveId })
assert.equal(await archiveTaskSession(fakeCtx, liveId, null), false, 'a live agent must be skipped')

// ── 4) 队列：同 key 去重、不同 key 串行 ──────────────────────────────
{
  const q = makeQueue()
  let ran = 0
  const slow = () => new Promise((res) => setTimeout(() => { ran++; res(ran) }, 20))
  const a = q.enqueue('k', slow)
  const b = q.enqueue('k', slow)
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(ran, 1, 'same key must not run twice')
  assert.equal(rb.status, 'skipped')
  assert.equal(ra, 1)
}
{
  const s = makeSingleton()
  const order = []
  const job = (n) => async () => { order.push('start' + n); await new Promise((r) => setTimeout(r, 10)); order.push('end' + n); return n }
  const [x, y] = await Promise.all([s.run(job(1)), s.run(job(2))])
  assert.equal(x, 1)
  assert.equal(y, 2)
  assert.deepEqual(order, ['start1', 'end1', 'start2', 'end2'], 'different keys must still serialize: ' + order)
}

// ── 5) 合并 / 拆分 / 整理 的核对逻辑 ────────────────────────────────
{
  const byId = new Map([
    ['a', { id: 'a', domain: 'project', domainKey: '/p', content: 'aa', confidence: 0.6 }],
    ['b', { id: 'b', domain: 'project', domainKey: '/p', content: 'bb', confidence: 0.8 }],
    ['c', { id: 'c', domain: 'owner', domainKey: 'owner', content: 'cc', confidence: 0.9 }],
  ])
  const ok = checkMergePlan({ keep: 'a', merge: ['b'], content: 'aa bb' }, byId)
  assert.equal(ok.ok, true)
  assert.equal(ok.confidenceFloor, 0.6, 'merge confidence takes the floor')

  const cross = checkMergePlan({ keep: 'a', merge: ['c'], content: 'x' }, byId)
  assert.equal(cross.ok, false, 'cross-domain merge must be refused')

  const inflate = checkMergePlan({ keep: 'a', merge: ['b'], content: 'x'.repeat(99), confidence: 0.95 }, byId)
  assert.equal(inflate.ok, false, 'merge must not raise confidence above the floor')

  const tooLong = checkMergePlan({ keep: 'a', merge: ['b'], content: 'x'.repeat(99) }, byId)
  assert.equal(tooLong.ok, false, 'merge must not balloon the content: ' + JSON.stringify(tooLong))

  const onePart = checkSplitPlan({ id: 'a', parts: [{ content: 'only one' }] }, byId)
  assert.equal(onePart.ok, false, 'split needs at least two parts')

  const twoParts = checkSplitPlan({ id: 'a', parts: [{ content: 'p1' }, { content: 'p2', confidence: 0.9 }] }, byId)
  assert.equal(twoParts.ok, true)
  assert.equal(twoParts.parts[1].confidence, 0.6, 'split parts cannot be more confident than the source')
}

// ── 6) findings 规范化：review-backlog 只认程序算的 ──────────────────
{
  const allowed = new Set(['m1', 'm2'])
  const got = normalizeFindings(
    {
      findings: [
        { type: 'conflict', memoryIds: ['m1', 'm2'], summary: 's', suggestedAction: 'a', confidence: 'high' },
        { type: 'review-backlog', memoryIds: ['m1'], summary: 's', suggestedAction: 'a', confidence: 'high' },
        { type: 'conflict', memoryIds: ['m1'], summary: 's', suggestedAction: 'a', confidence: 'high' },
        { type: 'conflict', memoryIds: ['zz'], summary: 's', suggestedAction: 'a', confidence: 'high' },
        { type: 'nonsense', memoryIds: ['m1', 'm2'], summary: 's', suggestedAction: 'a', confidence: 'high' },
        { type: 'redundant', memoryIds: ['m1', 'm2'], summary: 's', suggestedAction: 'a', confidence: 'low' },
      ],
    },
    allowed,
  )
  assert.equal(got.length, 1, 'only the well-formed high-confidence conflict survives: ' + JSON.stringify(got))
  assert.equal(got[0].type, 'conflict')
}

// ── 7) tidy：recall 档位必须被丢弃（机制未定） ───────────────────────
{
  const byId = new Map([['m1', { id: 'm1', content: 'x', summary: 'y' }]])
  const ops = checkTidyPlan(
    {
      ops: [
        { op: 'refresh', id: 'm1', summary: '新的摘要' },
        { op: 'recall', id: 'm1', recall: 'passive' },
        { op: 'refresh', id: 'm1', summary: '' },
        { op: 'keywords', id: 'missing', keywords: ['a'] },
      ],
    },
    byId,
  )
  assert.equal(ops.length, 1, 'only the valid refresh survives: ' + JSON.stringify(ops))
  assert.equal(ops[0].op, 'refresh')
}

// ── 8) 召回行与领域键 ────────────────────────────────────────────────
{
  const line = lineOf({ domain: 'project', domainKey: '/p', confidence: 0.9, validity: 'valid', content: '用 pnpm' })
  assert.ok(line.includes('确认正确'), line)
  assert.ok(line.startsWith('[project:/p · '), line)
  assert.equal(resolveKey('project', '', '/ws'), '/ws', 'project key falls back to cwd')
  assert.equal(resolveKey('owner', '', '/ws'), 'owner')
  assert.equal(resolveKey('task', 'given', '/ws'), 'given')
}

// ── 9) 任务 prompt 与游标 ────────────────────────────────────────────
{
  const prompt = buildTaskPrompt({ state: { sessionIds: ['s1', 's2'] }, config, kind: 'idle' })
  assert.ok(prompt.includes('memory_report'), 'prompt must tell the agent how to finish')
  assert.ok(prompt.includes('s1, s2'), 'prompt must name the sessions in scope')
  assert.ok(prompt.includes('7 天'), 'prompt must carry the backlog threshold')

  const picks = pickSessions({
    ctx: {
      sessions: {
        list: () => [
          { header: { id: 'b', cwd: '/x' } },
          { header: { id: 'a', cwd: '/x' } },
          { header: { id: 'z', cwd: '/y' } },
          { header: { id: 'sub', cwd: '/y', origin: 'subagent' } },
        ],
      },
    },
    config,
    cursor: null,
  })
  assert.equal(picks.list.length, 2, 'page size must be respected')
  assert.deepEqual(picks.list.map((s) => s.sessionId), ['a', 'b'], 'must be deterministic')
  assert.equal(picks.done, false)
  assert.ok(picks.nextCursor)

  const second = pickSessions({
    ctx: {
      sessions: {
        list: () => [
          { header: { id: 'b', cwd: '/x' } },
          { header: { id: 'a', cwd: '/x' } },
          { header: { id: 'z', cwd: '/y' } },
        ],
      },
    },
    config,
    cursor: picks.nextCursor,
  })
  assert.deepEqual(second.list.map((s) => s.sessionId), ['z'], 'cursor must continue, not restart')

  const merge = mergeCandidates([
    { id: 'm1', domain: 'project', domainKey: '/p' },
    { id: 'm2', domain: 'project', domainKey: '/p' },
    { id: 'm3', domain: 'owner', domainKey: 'owner' },
  ])
  assert.equal(merge.length, 1, 'only the group with >=2 members is a merge candidate')
  assert.equal(merge[0].length, 2)
}

// ── 10) 整理工具的基础形状（对话侧看不到 memory_get） ────────────────
{
  const specs = buildS2ToolSpecs({ store, state: { changes: 0 }, ctx: fakeCtx })
  assert.equal(specs.length, S2_TOOLS.length)
  const names = specs.map((s) => s.name)
  for (const n of S2_TOOLS) assert.ok(names.includes(n), 'spec missing: ' + n)
  const save = specs.find((s) => s.name === 'memory_save')
  assert.ok(save.parameters.content.required)
  const report = specs.find((s) => s.name === 'memory_report')
  assert.ok(report.parameters.summary.required)

  // memory_save 真的能落一条，且 provenance 指向任务会话
  const state = { changes: 0, cwd: '/proj', taskSessionId: newTaskSessionId() }
  const saveTool = buildS2ToolSpecs({ store, state, ctx: fakeCtx }).find((s) => s.name === 'memory_save')
  const out = await saveTool.execute({ content: '构建用 pnpm', confidence: 0.7 })
  assert.equal(out.status, 'created')
  const saved = store.getMemory(out.id)
  assert.equal(saved.domain, 'project')
  assert.equal(saved.domainKey, '/proj')
  assert.equal(state.changes, 1)

  // memory_report 只能收尾一次
  const reportTool = buildS2ToolSpecs({ store, state, ctx: fakeCtx }).find((s) => s.name === 'memory_report')
  const rr = await reportTool.execute({ summary: '记了一条约定' })
  assert.equal(rr.recorded, true)
  assert.equal(state.reported, true)
}

// ── 11) 扫描输入形状 ────────────────────────────────────────────────
{
  const user = buildScanUser([{ id: 'm1', domain: 'project', domainKey: '/p', content: 'x', summary: 'y', confidence: 0.6, updatedAt: Date.now() }], {
    backlogDays: 7,
  })
  assert.ok(user.includes('m1'))
  assert.ok(user.includes('review-backlog'))
}

console.log('S2 RUN OK', {
  tools: captured.tools.length,
  archived: 1,
  runs: runRows.length,
})
