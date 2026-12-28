/**
 * 离线插件装载冒烟：伪造一个最小 ctx，把真实插件 apply 起来，
 * 验证 config/domain/store/hooks/工具注册都能跑通，且钩子能在假事件上工作。
 * 需要宿主包（dsh-tools / schemastery），因此用 Electron 的 node 跑。
 * 运行：ELECTRON_RUN_AS_NODE=1 "<exe>" test/plugin-smoke.mjs
 */
import assert from 'node:assert/strict'
import { apply, Config } from '../src/index.js'
import { isEmptyTurn } from '../src/util/session-material.js'
import { Store } from '../src/store.js'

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

const tables = {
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
}
let closed = false
const facility = {
  async open(spec) {
    assert.equal(spec.name, 'tluo_memory')
    assert.deepEqual(Object.keys(spec.tables).sort(), ['bplans', 'candidates', 'feedback', 'feedbackstats', 'findings', 'forgetlog', 'memories', 'mergeproposals', 'pins', 'progress', 'reinforce', 'runs', 's2state', 'splitproposals'])
    return {
      table: (n) => {
        assert.ok(tables[n], 'unknown table ' + n)
        return tables[n]
      },
      close: () => { closed = true },
    }
  },
}

const listeners = new Map()
const effects = []
const tools = new Map()
const ctx = {
  storageDomain: facility,
  llm: { async *stream() { yield { type: 'text-delta', text: '{}' }; yield { type: 'finish', reason: { kind: 'stop' } } } },
  tools: {
    register: (t) => {
      tools.set(t.name, t)
      return () => tools.delete(t.name)
    },
    restrict: () => () => {},
    guard: () => {},
  },
  agents: {
    list: () => [],
    get: () => undefined,
    async create() { throw new Error('agents.create should not be called in smoke') },
  },
  get(name) {
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
    return undefined
  },
  logger: { info: (m) => console.log('INFO ' + m), warn: (m) => console.log('WARN ' + m) },
  on(name, fn) {
    const arr = listeners.get(name) || []
    arr.push(fn)
    listeners.set(name, arr)
    return () => {
      const cur = listeners.get(name) || []
      const i = cur.indexOf(fn)
      if (i >= 0) cur.splice(i, 1)
    }
  },
  effect(fn) { const d = fn(); effects.push(d); return () => (typeof d === 'function' ? d() : undefined) },
}

/** 取某事件上的第一个监听器（钩子总是先于触发器注册）。 */
function hook(name) {
  return (listeners.get(name) || [])[0]
}

// schemastery 会补默认值；这里手动补齐以模拟宿主行为
const config = {
  enabled: true, mode: 'default', llmProvider: '', llmModel: '',
  detectMaxOutputTokens: 4000, detectTimeoutMs: 60000, detectMaxMaterialChars: 24000,
  auditEnabled: true, auditMaxOutputTokens: 3000, auditTimeoutMs: 60000,
  verifyEnabled: true, verifyMaxOutputTokens: 4000, verifyTimeoutMs: 60000, preferLowestReasoning: true,
  s2Enabled: true,
}

await apply(ctx, config)
assert.ok(listeners.has('agent/turn-stopping'), 'turn-stopping hook missing')
assert.ok(listeners.has('agent/pre-step'), 'pre-step hook missing')
// 自动触发默认关闭（s2AutoTriggers 未设置即 false）：非测试期加载插件也不注册 idle 触发。
// 这是 2026-12-07「插件常态化运行」事故的回归护栏——没有这个断言，默认值被改回
// true 时测试仍会全绿，问题会在用户机器上以「一直自动跑整理」的形式复发。
assert.ok(!listeners.has('agent/status'), 'auto triggers must be OFF when s2AutoTriggers is not set')
const registeredTool = tools.get('memory_write')
assert.ok(registeredTool, 'memory_write tool not registered')
assert.deepEqual(
  [...tools.keys()].sort(),
  [
    'memory_get',
    'memory_migrate',
    'memory_s2_archive',
    'memory_s2_findings',
    'memory_s2_run',
    'memory_s2_status',
    'memory_search',
    'memory_use',
    'memory_write',
  ],
  'unexpected tool set',
)

// 工具的基本形状：content 不再是必填——传 memoryId 时走"举旗"分支，不需要正文
assert.equal(registeredTool.name, 'memory_write')
assert.equal(registeredTool.parameters.type, 'object')
assert.ok(!(registeredTool.parameters.required || []).includes('content'))
assert.ok(registeredTool.parameters.properties.memoryId, 'memoryId param missing')
assert.equal(registeredTool.parameters.properties.domain.enum.length, 3)
assert.equal(registeredTool.parameters.properties.action.enum.length, 6, 'action enum missing')

// 工具执行链路：写一条待复核记忆
const session = { id: 's1', seq: 5, header: { cwd: '/proj' } }
const out = await registeredTool.execute({ content: '项目用 pnpm', confidence: 0.9 }, { agent: { session } })
assert.equal(out.status, 'pending_review')
const mem = tables.memories.get(out.id)
assert.ok(mem, 'memory not stored')
assert.equal(mem.needsReview, true)
assert.equal(mem.domain, 'project')
assert.equal(mem.domainKey, '/proj')
assert.equal(mem.confidence, 0.9)

// 举旗分支：传 memoryId 只标 questioned，记忆仍 valid
const flagged = await registeredTool.execute({ memoryId: out.id, content: '这条其实已经过时了' }, { agent: { session } })
assert.equal(flagged.status, 'questioned')
assert.equal(flagged.id, out.id)
const after = tables.memories.get(out.id)
assert.equal(after.questioned, true)
assert.equal(after.validity, 'valid', '举旗不得改 validity')
assert.equal(after.questionedBy, 'memory_write')
assert.equal(tables.memories.size, 1, '举旗不应新增记忆')

// 维护动作全通道：对话 agent 能标 失效 / 过时 / 待复核 / 结清，语义各自独立
const inv = await registeredTool.execute({ action: 'invalidate', memoryId: out.id, content: '被新决定推翻' }, { agent: { session } })
assert.equal(inv.status, 'invalid')
assert.equal(tables.memories.get(out.id).validity, 'invalid')
assert.equal(tables.memories.get(out.id).questionedNote, '被新决定推翻')

const st = await registeredTool.execute({ action: 'stale', memoryId: out.id }, { agent: { session } })
assert.equal(st.status, 'stale')
assert.equal(tables.memories.get(out.id).validity, 'stale')

const rv = await registeredTool.execute({ action: 'review', memoryId: out.id }, { agent: { session } })
assert.equal(rv.status, 'reviewing')
assert.equal(tables.memories.get(out.id).needsReview, true)
assert.equal(tables.memories.get(out.id).validity, 'stale', 'review 不动 validity')

const se = await registeredTool.execute({ action: 'settle', memoryId: out.id, confidence: 0.95 }, { agent: { session } })
assert.equal(se.status, 'settled')
assert.equal(tables.memories.get(out.id).needsReview, false)
assert.equal(tables.memories.get(out.id).confidence, 0.95)
assert.equal(tables.memories.size, 1, '维护动作都不应新增记忆')

// 维护动作缺 memoryId 必须报错，而不是静默变成"新增"
await assert.rejects(
  () => registeredTool.execute({ action: 'invalidate', content: '忘了 id' }, { agent: { session } }),
  /memoryId is required/,
)

// 召回文本必须把标记带给模型：已失效的记忆读起来就是"已失效"
await registeredTool.execute({ action: 'invalidate', memoryId: out.id }, { agent: { session } })
const line = Store.recallLine(tables.memories.get(out.id))
assert.ok(line.includes('已失效'), 'recall line lost validity: ' + line)
assert.ok(line.includes('确认正确'), 'recall line lost confidence: ' + line)
assert.ok(line.includes('被质疑'), 'recall line lost the flag: ' + line)

// pre-step 钩子在 step!==1 时直接放行
let nextCalled = 0
const decision = await hook('agent/pre-step')({ step: 2, agent: { session } }, async () => { nextCalled++; return { kind: 'enter', messages: [] } })
assert.equal(nextCalled, 1)
assert.equal(decision.kind, 'enter')

// turn-stopping 在空 agent 上不抛
await hook('agent/turn-stopping')({ agent: undefined, turn: 1 })

// 子会话不产候选：delegationDepth > 0 直接跳过
const subSession = {
  id: 'sub1',
  seq: 0,
  header: { cwd: '/proj', origin: 'subagent', delegationDepth: 1 },
  snapshotEvents: () => [],
}
await hook('agent/turn-stopping')({ agent: { session: subSession, options: {} }, turn: 1 })
assert.equal(tables.progress.get('sub1'), undefined, 'subagent session must not be processed')

// 子会话的 pre-step 也不复核
const subDecision = await hook('agent/pre-step')(
  { step: 1, turn: 2, agent: { session: subSession, options: {} } },
  async () => ({ kind: 'enter', messages: [] }),
)
assert.equal(subDecision.kind, 'enter')
assert.equal(tables.progress.get('sub1'), undefined)

// ── R2 只属于节能模式 ────────────────────────────────────────────────
// 构造一轮"人只发了一张图、没打字、只读不写"的对话。默认模式下它必须交模型判，
// 不能被程序判成空轮吞掉（用户裁定：R2 收进经济模式）。
const imgSession = {
  id: 'img1',
  seq: 8,
  header: { cwd: '/proj' },
  requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
  snapshotEvents: () => [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: { width: 800, height: 600 } }] } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '这张图里是构建失败的日志。' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ],
}
const imgAgent = { session: imgSession, options: { provider: 'p', model: 'm' } }
const ecoSkipped = isEmptyTurn({
  startSeq: 1, endSeq: 4, events: imgSession.snapshotEvents(),
})
assert.equal(ecoSkipped, false, 'image-only turn must NOT be treated as empty')

// disabled 时什么都不做
const before = listeners.size
const ctx2 = { ...ctx, on() { throw new Error('should not register when disabled') } }
await apply(ctx2, { ...config, enabled: false })

// S2 管理工具：status 能读状态，findings 空库给明确文本，run 不阻塞
const statusTool = tools.get('memory_s2_status')
const stView = await statusTool.execute({}, {})
assert.ok(statusTool, 'memory_s2_status missing')
assert.equal(typeof stView.memories, 'number')
assert.ok(stView.text.includes('记忆'), 'status text missing')

const findingsTool = tools.get('memory_s2_findings')
const f0 = await findingsTool.execute({}, {})
assert.equal(f0.total, 0)
assert.ok(f0.text.includes('没有'), 'empty findings text should say so')

const runTool = tools.get('memory_s2_run')
assert.ok(runTool, 'memory_s2_run missing')
assert.deepEqual(runTool.parameters.properties.scope.enum, ['workspace', 'session', 'all'])

// S2 的 backlog 检测：纯日期算术，7 天阈值
{
  const { detectBacklog } = await import('../src/s2/scan.js')
  const now = Date.now()
  const DAY = 24 * 3600 * 1000
  const old = detectBacklog(
    [{ id: 'm1', summary: 'x', content: 'x', needsReview: true, questioned: false, updatedAt: now - 9 * DAY }],
    { backlogDays: 7, now },
  )
  assert.equal(old.length, 1, 'needsReview 超过 7 天应当报 backlog')
  assert.equal(old[0].type, 'review-backlog')
  assert.equal(old[0].ageDays, 9)
  const young = detectBacklog(
    [{ id: 'm2', summary: 'x', content: 'x', needsReview: true, questioned: false, updatedAt: now - 3 * DAY }],
    { backlogDays: 7, now },
  )
  assert.equal(young.length, 0, '未到期不该报')
  const clean = detectBacklog(
    [{ id: 'm3', summary: 'x', content: 'x', needsReview: false, questioned: false, updatedAt: now - 90 * DAY }],
    { backlogDays: 7, now },
  )
  assert.equal(clean.length, 0, '既非待复核也非被举旗的不该报')
}

// S2 的工具分权：整理 agent 只允许这十五个名字
{
  const { S2_TOOLS } = await import('../src/s2/mid.js')
  assert.equal(S2_TOOLS.length, 15)
  assert.ok(S2_TOOLS.includes('memory_b_plan'), 'idle 需要写会话 B 名单')
  assert.ok(S2_TOOLS.includes('memory_feedback'), 'idle 需要写使用反馈判定')
  assert.ok(S2_TOOLS.includes('memory_report'))
  assert.ok(S2_TOOLS.includes('memory_source'), '整理 agent 必须能回读原文')
  assert.ok(!S2_TOOLS.includes('pwsh'), 's2 must not be allowed shell access')
  // 对话侧拿不到 memory_forget / memory_b_plan；memory_use 只写本会话 B 名单
  assert.ok(![...tools.keys()].includes('memory_forget'), 'conversation agent must not forget directly')
  assert.ok(![...tools.keys()].includes('memory_b_plan'), 'memory_b_plan is idle-only')
  assert.ok(![...tools.keys()].includes('memory_feedback'), 'memory_feedback is idle-only')
}

// 卸载：effect 清理应关闭 domain
for (const d of effects) if (typeof d === 'function') d()
assert.equal(closed, true)

console.log('PLUGIN SMOKE OK', { hookKeys: [...listeners.keys()], closed, tool: tools.size === 0 ? 'disposed' : 'live' })
void before
