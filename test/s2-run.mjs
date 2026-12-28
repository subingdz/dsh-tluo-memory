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
import { runOnce, makeRunner } from '../src/s2/scheduler.js'
import { archiveTaskSession, pickSessions, classifyRunEnd, makeSetup } from '../src/s2/runner.js'
import { buildTaskPrompt, createState, resetState } from '../src/s2/task.js'
import { ROLES } from '../src/s2/roles.js'
import { makeQueue, makeSingleton } from '../src/s2/queue.js'
import { newTaskSessionId, isTaskSessionId, S2_TOOLS } from '../src/s2/mid.js'
import { checkMergePlan, checkSplitPlan, mergeCandidates } from '../src/s2/merge.js'
import { checkTidyPlan } from '../src/s2/tidy.js'
import { normalizeFindings, buildScanUser, runScan, saveBacklogFindings } from '../src/s2/scan.js'
import { buildS2ToolSpecs, lineOf, resolveKey } from '../src/s2/tools.js'
import { collectWorkspaces } from '../src/s2/sources.js'
// 用真的 defineTool，不用 `(spec) => spec` 的假货。
// 原因：defineTool 会立刻把参数/输出 schema 编译成 JSON Schema 并抛错，
// 假实现让"嵌套 object 漏 additionalProperties"这类错误永远测不出来，
// 直到线上真跑 S2 才炸（ARCHITECTURE 11.8）。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { createScope } from '@deepseek-ai/dsh-scope'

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
  mergeproposals: new FakeTable(),
  splitproposals: new FakeTable(),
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

  /**
   * 忠实模拟 dsh-agent-loop 的 whenIdle()：
   *   `do await (activity = this.activityDone); while (activity !== this.activityDone)`
   * 关键点——**agent 本来就空闲时它立刻返回**，不会因为刚 followup 就一定等过一轮。
   * 假实现曾在这里"第一次 whenIdle 就把活干完"，于是
   * "whenIdle 返回后立刻以为收工"的错误永远测不出来（那次线上表现为
   * runs 里 status=running 卡到超时）。
   */
  let activityDone = Promise.resolve()
  const agent = {
    id: sessionId,
    session,
    status: 'idle',
    async whenIdle() {
      // 与真实现一致：只等"当前这轮活动"，没有活动就立刻返回。
      let activity
      do {
        activity = activityDone
        await activity
      } while (activity !== activityDone)
    },
    followup(msg) {
      session.append('user/message', msg)
      agent.status = 'running'
      // 活动是异步起来的：先让出事件循环，模拟"driver 还没启动"的窗口期。
      activityDone = (async () => {
        await new Promise((r) => setTimeout(r, 5))
        session.append('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } })
        // 主流程必须恰好调一次 memory_report，否则 runOnce 会判 reported=false。
        session.append('tool/call', { name: 'memory_report' })
        session.append('turn/end', { turn: 1, reason: turnEndReason })
        agent.status = 'idle'
      })()
    },
  }
  return agent
}

const registry = {
  list: () => [],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  archiveSession: async (id) => archived.push(id),
}

/**
 * 假审查模型。
 *
 * `runScan` 走 `ctx.llm.stream()`，所以只要在 ctx 上挂一个假的 llm 就能整条链路
 * 跑通——不需要真模型、不需要网络。payload 由测试给定：审查报什么，
 * 这里就返回什么。`resolveModelInfo` 也提供，否则 `resolveLowestEffort`
 * 会静默返回 undefined，推理档位那条路径就测不到。
 */
function installScanLlm(target, payload) {
  const calls = []
  target.llm = {
    async resolveModelInfo() {
      return { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
    },
    async *stream(request) {
      calls.push(request)
      yield { type: 'text-delta', text: typeof payload === 'function' ? payload(request) : JSON.stringify(payload) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return {
    calls,
    uninstall() { delete target.llm },
  }
}

const fakeCtx = {
  logger: { info: () => {}, warn: (...a) => console.log('WARN', ...a) },
  get(name) {
    if (name === 'agentPresets') return { mount: async (ctx) => { captured.presetMounted = true; void ctx } }
    if (name === 'sessionQuery') return { listSessions: async () => [] }
    if (name === 'workspaceRegistry') return registry
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
    return undefined
  },
  agents: {
    list: () => [],
    get: (id) => created.find((a) => a.id === id),
    async create(opts) {
      const agent = makeFakeAgent(opts.sessionId)
      // 每个 agent 的注册独立记账。captured 只指向"最近一个"，否则第二次
      // runOnce 会把工具数累加成 55，末尾的 OK 行也跟着虚报。
      const tools = []
      const guards = []
      const sections = []
      const agentCtx = {
        systemPrompt: { section: (s) => { sections.push(s) }, getSectionOrder: () => 10 },
        tools: {
          /**
           * 与真宿主同语义（@deepseek-ai/dsh-tools 的 view()/admits()）：
           *  · 可限制名单只有「继承层」的名字，本作用域自己注册的永远不在其中；
           *  · 所以 allow 里写自己的工具名必然抛 unknown global tools；
           *  · 而 `allow: []` 合法，语义是"遮蔽全部继承来的全局工具"，
           *    本作用域注册的保持可见。
           * 曾经这里的假实现什么都不校验，于是"想用 allow 遮住自己的工具"这个
           * 语义错误一路带到线上（ARCHITECTURE 11.7）。
           */
          restrict: (f) => {
            const inherited = new Set(fakeCtx.inheritedTools || [])
            const unknown = (f?.allow || []).filter((n) => !inherited.has(n))
            if (unknown.length) {
              throw new Error(
                `tools.restrict() names unknown global tools ${unknown.map((n) => `"${n}"`).join(', ')}; ` +
                  `known global tools: ${[...inherited].sort().join(', ')}`,
              )
            }
            captured.restrict = f
            // 真语义：allow 只作用于「继承层」。所以可见集合 = 本作用域自己注册的
            // 全部工具 + （被 allow 放行的继承工具）。allow=[] 时就是"只剩自己的"。
            captured.maskedInherited = new Set(fakeCtx.inheritedTools || [])
            return () => {}
          },
          register: (t) => { tools.push(t.name); return () => {} },
          guard: (fn) => { guards.push(fn); return () => {} },
        },
      }
      captured = {}
      captured.tools = tools
      captured.guards = guards
      captured.sections = sections
      // 留存引用：dispose 之后 created 会被清空，断言还需要的现场得先抓住。
      captured.agent = agent
      // 真宿主在 create 解析之前就跑完 setup
      await opts.setup(agentCtx, agent)
      created.push(agent)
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
  // 模拟真实存在的全局工具：restrict 的 allow 只校验这些名字（继承层）。
  inheritedTools: ['read', 'write', 'edit', 'grep', 'glob', 'pwsh'],
}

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

// 收工判据回归：假 agent 的 whenIdle() 在活动未起时立刻返回，若 runOnce 只等一次
// 就认定收工，这里会读到 turn/end 之前的状态（status 仍是 running / lastTurnEnd 为 null）。
// B4 之后「没有调用 memory_report」属于已中断、可续，不再伪装为正常完成。
assert.equal(r.status, 'interrupted', 'unreported run should be interrupted: ' + r.detail)
assert.ok(
  captured.agent.session.snapshotEvents().some((e) => e.type === 'turn/end'),
  'runOnce must have observed the turn/end, not returned early',
)
assert.ok(captured.presetMounted, 'setup must mount the preset')
const secText = (s) => (typeof s.text === 'function' ? s.text() : s.text)
assert.equal(captured.sections.length, 2, 'setup must inject two prompt sections')
assert.equal(captured.sections[0].name, 'tluo-memory:persona:idle')
assert.ok(secText(captured.sections[0]).length > 200, 'persona text looks empty')
assert.equal(captured.sections[1].name, 'tluo-memory:scope:idle')
assert.ok(secText(captured.sections[1]).includes('/proj'), 'scope section must name the workspace')
// 分权语义：allow 必须为空（遮蔽全部继承工具），真正可见的是自己注册的那批。
// 写 `allow: S2_TOOLS` 是错的——那些名字不在继承层，真宿主直接抛 unknown global tools。
assert.deepEqual(captured.restrict.allow, [], 'restrict must mask every inherited tool with an empty allow list')
const idleTools = ROLES.find((r) => r.id === 'idle').tools
assert.equal(captured.tools.length, idleTools.length, 'the idle role registers exactly its own tools')
for (const name of idleTools) assert.ok(captured.tools.includes(name), 'missing tool: ' + name)
assert.ok(!captured.tools.includes('memory_merge'), 'idle must not get merge: that is backlog/timer work')
assert.ok(
  captured.tools.includes('memory_close_candidate'),
  'every role must be able to close candidates, otherwise the same backlog is re-read on the next run',
)
assert.equal(captured.maskedInherited.size, fakeCtx.inheritedTools.length, 'allow:[] must mask every inherited tool')
assert.deepEqual(captured.tools.slice().sort(), idleTools.slice().sort(), 'own registrations survive the mask')
assert.equal(captured.guards.length, 1, 'setup must install an execution guard for plugin-injected tools')
assert.match(captured.guards[0]({ name: 'cua_run_code' }).reason, /不属于当前记忆整理任务/)
assert.equal(captured.guards[0]({ name: 'memory_search' }), undefined, 'the role allowlist must remain callable')

// 跑完必须 dispose + 归档，否则会话列表里会留下垃圾
assert.equal(disposed.length, 1, 'handle.dispose must be called once')
assert.deepEqual(archived, [disposed[0]], 'the task session must be archived, and only it')

// ── 2b) abort 必须真的打断等待 ─────────────────────────────────────
// 线上事故：超时 600 秒，实际跑满 1501 秒才停。根因是收工循环用
// `await agent.whenIdle()` 等 —— 这个 promise 不接受 signal，abort 后
// 不会 reject，`if (aborted)` 只在下一轮循环被检查，而那一轮永远等不到。
// 这里造一个"永不收工"的 agent，看 runOnce 是否能在超时后立刻返回。
{
  const stuckAgent = makeFakeAgent('stuck-session')
  stuckAgent.status = 'running' // 永远在跑
  // 真实现的坑就在这里：whenIdle 等一个不会到来的活动，且不看 signal。
  stuckAgent.whenIdle = async () => {
    await new Promise(() => {})
  }
  stuckAgent.followup = () => {}
  const stuckTables = {
    memories: new FakeTable(),
    candidates: new FakeTable(),
    progress: new FakeTable(),
    findings: new FakeTable(),
    runs: new FakeTable(),
    s2state: new FakeTable(),
    mergeproposals: new FakeTable(),
    splitproposals: new FakeTable(),
  }
  const stuckStore = new Store(stuckTables)
  const started = Date.now()
  const ac = new AbortController()
  // 超时下限被钳到 60s，这里用外部 abort 走同一条代码路径。
  setTimeout(() => ac.abort(new Error('test abort')), 300)
  const r2 = await runOnce({
    ctx: {
      ...fakeCtx,
      agents: { create: async () => ({ agent: stuckAgent, dispose: async () => {} }) },
      sessions: { list: () => [] },
    },
    store: stuckStore,
    config: { ...config, s2RunTimeoutMs: 600000 },
    trigger: 'idle',
    scope: 'idle:stuck',
    cwd: '/proj',
    sessionIds: ['stuck'],
    defineTool,
    signal: ac.signal,
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 5000, `a stuck agent must not block the runner; took ${elapsed}ms`)
  assert.notEqual(r2.status, 'completed', 'a stuck run cannot be reported as completed')
}

// runs 表留痕
const runRows = [...tables.runs.entries()]
assert.equal(runRows.length, 1)
assert.equal(runRows[0][1].status, 'interrupted')

// ── 2b) 收尾状态判定：旧版纯函数对本地事件收尾的分类保持兼容 ──────────
// 线上事故：一次运行合并了 20 多组重复、改了 107 处，只因超过 600 秒超时，
// 异常冒到 catch 里把状态覆盖成 skipped，报告还留在 detail 里却像"什么都没做"。
// 超时下限是 60 秒（见 runner 里的 Math.max(60000, ...)），用配置造不出超时，
// 所以把判定抽成纯函数直接测。
{
  assert.equal(classifyRunEnd({ reported: true, timedOut: true, aborted: true }), 'completed', 'already reported wins over timeout/abort')
  assert.equal(classifyRunEnd({ reported: true, timedOut: false, aborted: false }), 'completed')
  assert.equal(classifyRunEnd({ reported: false, timedOut: true, aborted: true }), 'failed', 'a timeout with zero changes is a failure')
  assert.equal(classifyRunEnd({ reported: false, timedOut: true, aborted: true, changes: 45 }), 'partial', 'a timeout that already changed 45 things must not be reported as a plain failure')
  assert.equal(classifyRunEnd({ reported: false, timedOut: false, aborted: true }), 'skipped', 'a real abort with no changes is skipped')
  assert.equal(classifyRunEnd({ reported: false, timedOut: false, aborted: true, changes: 4 }), 'partial', 'an abort that wrote something is partial')
  assert.equal(classifyRunEnd({ reported: false, timedOut: false, aborted: false }), 'failed')
}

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

// ── 4b) idle 冷却：同一个会话短时间内不得反复排整理 ──────────────────
// 线上事故：每一轮对话结束都排一次整理，而一次整理要 400–900 秒，
// 用户的对话节奏远快于此，队列里永远有下一个 idle 任务，agent 连续跑批。
{
  const runs2 = []
  const store2 = {
    getS2State: () => ({ lastBacklogScanAt: 0, lastIdleScanAt: 0, lastCollectError: null }),
    setS2State: async () => {},
    startRun: async (r) => { runs2.push(r); return r },
    finishRun: async () => {},
    // runOnce 现在无条件读一次 open 结论（scan 是低频的，但读数不是）。
    // 假 store 少了这些方法会当场抛，躲不过去——这正是想要的：
    // 线上第一次跑 timer 触发时才炸，远不如这里炸。
    allMemories: () => [],
    openFindings: () => [],
  autoDismissMootFindings: async () => 0,
    candidatesOfSession: () => [],
    pendingCandidates: () => [],
    findEquivalentOpenFinding: () => null,
    addFinding: async (r) => r,
    settleFindingsFor: async () => 0,
  }
  // 这一段会真的跑一次 runOnce（假 agent），先把前面收集的 captured 存起来，
  // 免得第二次运行的工具注册把它的计数翻倍、污染上面的断言。
  const savedCaptured = captured
  const savedCapturedTools = captured.tools.slice()
  captured = null

  const runner = makeRunner({
    ctx: fakeCtx,
    store: store2,
    config: { ...config, s2Enabled: true, s2IdleCooldownMs: 60_000, s2MaxSessionsPerRun: 1 },
    defineTool,
  })
  const first = await runner.tickIdle('abc', '/proj')
  const second = await runner.tickIdle('abc', '/proj')
  assert.ok(first, 'the first idle tick must submit')
  assert.equal(second.status, 'skipped', 'a second idle tick inside the cooldown must be skipped')
  assert.equal(second.detail, 'idle cooldown')
}

// ── 4c) 整理 agent 自己的任务会话不得进入候选池（自我级联） ──────────
// 线上事故：整理 agent 每跑一次就是一个新会话，它收尾时也翻 idle、也排下一次整理，
// 下一次又建一个新任务会话 —— 自我级联，永远停不下来。
{
  const taskId = newTaskSessionId()
  const rows = [
    { header: { id: taskId, cwd: '/proj' }, live: true, persisted: false },
    { header: { id: 'real-user-session', cwd: '/proj' }, live: true, persisted: false },
    { header: { id: 'sub-one', cwd: '/proj', origin: 'subagent' }, live: true, persisted: false },
    { header: { id: 'sub-two', cwd: '/proj', delegationDepth: 2 }, live: true, persisted: false },
  ]
  const fakeList = {
    get(name) {
      if (name === 'sessionQuery') return { listSessions: async () => rows }
      if (name === 'workspaceRegistry') {
        return {
          list: () => [{ path: '/proj', sessionIds: [taskId, 'real-user-session', 'sub-one', 'sub-two'] }],
          archivedSessionIds: [],
        }
      }
      return undefined
    },
  }
  const sink = { lastCollectError: null }
  const ws = await collectWorkspaces(fakeList, sink)
  const ids = ws.flatMap((w) => w.sessions.map((s) => s.sessionId))
  assert.deepEqual(ids, ['real-user-session'], 'only genuine user sessions may enter the candidate pool: ' + ids)
  assert.equal(sink.lastCollectError, null)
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

// ── 8b) memory_search 的 render 必须把 id 交给模型 ────────────────────
// 线上事故：结构化 output 里有 id，但 render 只拼了标记行，模型看不到 id，
// 于是整理 agent 反复猜 id 调 memory_get（一轮 130 次调用里大半是空转）。
{
  const specs = buildS2ToolSpecs({ store, state: { changes: 0 }, ctx: fakeCtx })
  const search = specs.find((s) => s.name === 'memory_search')
  assert.ok(search, 'memory_search must exist')
  const out = search.output.render({}, {
    total: 2,
    lines: [
      { id: 'mem-aaa', line: '[project:/p · 好像正确] 第一条' },
      { id: 'mem-bbb', line: '[owner:owner · 刚发生] 第二条' },
    ],
  })
  const text = out.map((c) => c.text).join('\n')
  assert.ok(text.includes('mem-aaa'), 'render must expose the id mem-aaa: ' + text)
  assert.ok(text.includes('mem-bbb'), 'render must expose the id mem-bbb: ' + text)
  assert.ok(text.includes('共 2 条命中'), 'render must state the total: ' + text)
}

// ── 9) 任务 prompt 与游标 ────────────────────────────────────────────
{
  const prompt = buildTaskPrompt({
    role: ROLES.find((r) => r.id === 'idle'),
    state: { role: 'idle', cwd: '/proj', sessionIds: ['s1', 's2'], pending: [], findings: [], changes: 0 },
    config,
    material: '（测试材料）',
  })
  assert.ok(prompt.includes('memory_report'), 'prompt must tell the agent how to finish')
  assert.ok(prompt.includes('s1') && prompt.includes('s2'), 'prompt must name the sessions in scope')
  assert.ok(prompt.includes('范围：单个会话'), 'idle prompt must state its scope')

  const aliasedState = createState()
  resetState(aliasedState, {
    role: 'idle',
    pending: [{ id: 'cand-123456789abc', turn: 8, seqStart: 20, seqEnd: 30, topic: '候选原文' }],
  })
  const aliasPrompt = buildTaskPrompt({
    role: ROLES.find((r) => r.id === 'idle'),
    state: aliasedState,
    config,
    material: '（测试材料）',
  })
  assert.ok(aliasPrompt.includes('- C1 · 第 8 轮'), 'the pending list must expose its short task alias')
  assert.ok(!aliasPrompt.includes('cand-123456789abc'), 'random candidate ids must not be copied by the model')
  assert.match(aliasPrompt, /传 candidateId=行首编号（如 C1）/)

  const picks = await pickSessions({
    ctx: {
      get(name) {
        if (name === 'sessionQuery') {
          return {
            listSessions: async () => [
              { header: { id: 'b', cwd: '/x' }, live: true, persisted: false },
              { header: { id: 'a', cwd: '/x' }, live: true, persisted: false },
              { header: { id: 'z', cwd: '/y' }, live: true, persisted: false },
              { header: { id: 'sub', cwd: '/y', origin: 'subagent' }, live: true, persisted: false },
            ],
          }
        }
        if (name === 'workspaceRegistry') {
          return { list: () => [{ path: '/x', sessionIds: ['a', 'b', 'z', 'sub'] }], archivedSessionIds: [] }
        }
        return undefined
      },
    },
    config,
    cursor: null,
  })
  assert.equal(picks.list.length, 2, 'page size must be respected')
  assert.deepEqual(picks.list.map((s) => s.sessionId), ['a', 'b'], 'must be deterministic')
  assert.equal(picks.done, false)
  assert.deepEqual(picks.batch, { index: 1, total: 2 }, 'first page reports batch 1 of 2')
  assert.ok(picks.nextCursor)

  const second = await pickSessions({
    ctx: {
      get(name) {
        if (name === 'sessionQuery') {
          return {
            listSessions: async () => [
              { header: { id: 'b', cwd: '/x' }, live: true, persisted: false },
              { header: { id: 'a', cwd: '/x' }, live: true, persisted: false },
              { header: { id: 'z', cwd: '/y' }, live: true, persisted: false },
            ],
          }
        }
        if (name === 'workspaceRegistry') {
          return { list: () => [{ path: '/x', sessionIds: ['a', 'b', 'z'] }], archivedSessionIds: [] }
        }
        return undefined
      },
    },
    config,
    cursor: picks.nextCursor,
  })
  assert.deepEqual(second.list.map((s) => s.sessionId), ['z'], 'cursor must continue, not restart')
  assert.equal(second.done, true)
  assert.deepEqual(second.batch, { index: 2, total: 2 }, 'last page reports batch 2 of 2')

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

// ── 12) 存量审查（runScan）真的接进主流程了 ───────────────────────────
// 这一段是 m11471 那条需求的验收：审查必须**由主流程自己触发**，
// 而不是只存在于 scan.js 里等人调用。
{
  const freshTables = () => ({
    memories: new FakeTable(),
    candidates: new FakeTable(),
    progress: new FakeTable(),
    findings: new FakeTable(),
    runs: new FakeTable(),
    s2state: new FakeTable(),
    mergeproposals: new FakeTable(),
    splitproposals: new FakeTable(),
  })

  // 12a) runScan 把模型报的问题入库；同一件事第二次不再重复入库
  {
    const t = freshTables()
    const s = new Store(t)
    await s.createMemory({ domain: 'project', domainKey: '/p', content: 'A 说用 pnpm', summary: 'pnpm', confidence: 0.7 })
    await s.createMemory({ domain: 'project', domainKey: '/p', content: 'A 说用 npm', summary: 'npm', confidence: 0.7 })
    const ids = s.allMemories().map((m) => m.id)

    const scanCtx = {
      get: () => undefined,
      llm: {
        async resolveModelInfo() { return { reasoning: { efforts: [{ id: 'low' }] } } },
        async *stream() {
          yield { type: 'text-delta', text: JSON.stringify({ findings: [
            { type: 'conflict', memoryIds: ids, summary: '包管理器说法冲突', suggestedAction: 'memory_merge', confidence: 'high' },
          ] }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    }
    const cfg = { ...config, llmProvider: 'p', llmModel: 'm' }
    const first = await runScan({ ctx: scanCtx, store: s, config: cfg, runId: 'r1', memories: s.allMemories() })
    assert.equal(first.length, 1, 'runScan must persist the finding')
    assert.equal(s.openFindings().length, 1)

    const second = await runScan({ ctx: scanCtx, store: s, config: cfg, runId: 'r2', memories: s.allMemories() })
    assert.equal(second.length, 0, 'the same open finding must not be stored twice')
    assert.equal(s.openFindings().length, 1, 'dedup must not grow the findings table')
  }

  // 12b) 批数上限真的生效（8.4.7 的"整次体检有 token 上限"）
  {
    const t = freshTables()
    const s = new Store(t)
    for (let i = 0; i < 12; i++) {
      await s.createMemory({ domain: 'project', domainKey: '/p', content: 'm' + i, summary: 'm' + i, confidence: 0.6 })
    }
    let calls = 0
    const scanCtx = {
      get: () => undefined,
      llm: {
        async resolveModelInfo() { return { reasoning: { efforts: [{ id: 'low' }] } } },
        async *stream() { calls++; yield { type: 'text-delta', text: '{"findings":[]}' }; yield { type: 'finish', reason: { kind: 'stop' } } },
      },
    }
    await runScan({
      ctx: scanCtx,
      store: s,
      config: { ...config, llmProvider: 'p', llmModel: 'm', s2ScanBatchSize: 5, s2ScanMaxBatches: 2 },
      runId: 'r3',
      memories: s.allMemories(),
    })
    assert.equal(calls, 2, 'scan must stop at s2ScanMaxBatches, not loop the whole library; got ' + calls)
  }

  // 12c) review-backlog 是程序算的，且同样去重
  {
    const t = freshTables()
    const s = new Store(t)
    const old = Date.now() - 30 * 24 * 3600 * 1000
    const rec = await s.createMemory({ domain: 'project', domainKey: '/p', content: 'x', summary: 'x', confidence: 0.5 })
    // patchMemory 无条件把 updatedAt 刷成 now（这是对的：改过就是新的），
    // 所以要造一条"挂了 30 天"的记录只能直接改表。
    t.memories.m.set(rec.id, { ...s.getMemory(rec.id), needsReview: true, updatedAt: old })
    const a = await saveBacklogFindings({ store: s, runId: 'r4', memories: s.allMemories(), backlogDays: 7 })
    assert.equal(a.length, 1, 'an overdue memory must be reported')
    const b = await saveBacklogFindings({ store: s, runId: 'r5', memories: s.allMemories(), backlogDays: 7 })
    assert.equal(b.length, 0, 'the backlog finding must not pile up on every run')
  }

  // 12d) 触发入口：只有 timer / manual 才扫，idle / backlog 不扫
  //      （idle 每轮对话都触发，在那里扫全库等于把低频批量变成高频全量）
  {
    const makeScanCounter = () => {
      const t = freshTables()
      const s = new Store(t)
      let scans = 0
      const ctx = {
        ...fakeCtx,
        get: (n) => (n === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) } : undefined),
        llm: {
          async resolveModelInfo() { return { reasoning: { efforts: [{ id: 'low' }] } } },
          async *stream() { scans++; yield { type: 'text-delta', text: '{"findings":[]}' }; yield { type: 'finish', reason: { kind: 'stop' } } },
        },
      }
      // 库里有货才会有审查调用：空库时 runScan 直接返回（没有可审的东西，
      // 白花一次模型调用是没意义的）。所以这里必须先放一条。
      return { s, ctx, count: () => scans, seed: () => s.createMemory({ domain: 'project', domainKey: '/proj', content: 'x', summary: 'x', confidence: 0.6 }) }
    }

    // 只有 timer 角色做存量审查：idle/backlog 不该花这个钱（manual 也不再无条件扫）。
    for (const [trigger, expected] of [['timer', true], ['manual', false], ['idle', false], ['backlog', false]]) {
      const h = makeScanCounter()
      await h.seed()
      await runOnce({
        ctx: h.ctx,
        store: h.s,
        config: { ...config, llmProvider: 'p', llmModel: 'm' },
        trigger,
        scope: trigger + ':x',
        cwd: '/proj',
        sessionIds: ['x'],
        defineTool,
      })
      assert.equal(h.count() > 0, expected, `trigger=${trigger} must ${expected ? '' : 'not '}run the scan (got ${h.count()} calls)`)
    }
  }

  // 12e) 审出来的结论必须真的进提示词，否则 agent 根本不知道要修什么
  {
    const prompt = buildTaskPrompt({
      role: ROLES.find((r) => r.id === 'timer'),
      state: {
        role: 'timer',
        cwd: '/p',
        sessionIds: [],
        findings: [
          { type: 'contradiction', memoryIds: ['m1', 'm2'], note: '包管理器说法冲突' },
        ],
        pending: [],
        changes: 0,
      },
      config: { mode: 'default' },
      material: '（测试材料）',
    })
    assert.ok(prompt.includes('包管理器说法冲突'), 'open findings must reach the task prompt')
    assert.ok(prompt.includes('m1, m2'), 'the prompt must name the memories involved')
    assert.ok(prompt.includes('只报不改') || prompt.includes('核实'), 'the prompt must tell the agent to verify before acting')
  }

  // 12f) 改动即结清：被改过的记忆名下 open 结论自动结清，没被碰的留着
  {
    const t = freshTables()
    const s = new Store(t)
    const a = await s.createMemory({ domain: 'project', domainKey: '/p', content: 'a', summary: 'a', confidence: 0.6 })
    const b = await s.createMemory({ domain: 'project', domainKey: '/p', content: 'b', summary: 'b', confidence: 0.6 })
    await s.addFinding({ id: 'f1', runId: 'r', type: 'vague', memoryIds: [a.id], summary: 'a 太模糊', suggestedAction: 'memory_update', confidence: 'high', status: 'open', createdAt: Date.now() })
    await s.addFinding({ id: 'f2', runId: 'r', type: 'vague', memoryIds: [b.id], summary: 'b 太模糊', suggestedAction: 'memory_update', confidence: 'high', status: 'open', createdAt: Date.now() })

    const tool = buildS2ToolSpecs({ store: s, state: { changes: 0 }, ctx: fakeCtx }).find((x) => x.name === 'memory_update')
    await tool.execute({ memoryId: a.id, content: 'a 写清楚了' })
    const open = s.openFindings().map((f) => f.id)
    assert.deepEqual(open, ['f2'], 'only findings hung on the untouched memory may stay open; got ' + JSON.stringify(open))
  }
}

// ── 13) 真工具运行时：作用域后注册的工具不被 restrict 遮蔽，但 guard 会在执行前拒绝 ──
{
  const guardCtx = new Context()
  await guardCtx.plugin(PersistedSessionDataService)
  await guardCtx.plugin(SessionProjectionRegistry)
  await guardCtx.plugin(SystemPrompt, {})
  await guardCtx.plugin(ToolRuntime)
  await guardCtx.plugin(NativeToolRegistry)
  const guardAgent = { id: 's2-guard-agent' }
  let guardScope
  await guardCtx.plugin(Object.assign(
    (inner) => { guardScope = createScope(inner, guardAgent) },
    { inject: ['tools', 'systemPrompt'] },
  ))
  const state = createState()
  const setup = makeSetup({
    ctx: guardCtx,
    store,
    config,
    defineTool,
    role: ROLES.find((r) => r.id === 'idle'),
    state,
  })
  await setup(guardScope.ctx, guardAgent)
  let cuaRuns = 0
  guardScope.ctx.tools.register(defineTool({
    name: 'cua_run_code',
    description: '模拟在 agent 自身作用域后注册的 CUA 工具',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute() { cuaRuns++; return 'ran' },
  }))
  const names = guardCtx.tools.getAll(guardAgent).map((t) => t.name)
  assert.ok(names.includes('cua_run_code'), 'own-scope registration remains visible despite restrict')
  assert.ok(names.includes('memory_search'), 'the S2 allowlist must be visible')
  const denied = guardCtx.tools.checkGuards({ name: 'cua_run_code', agent: guardAgent })
  assert.match(denied?.reason || '', /不属于当前记忆整理任务/)
  assert.equal(denied?.info?.code, 'S2_TOOL_DENIED')
  assert.equal(cuaRuns, 0, 'the guard must deny before the tool body runs')
  const batch = await guardCtx.tools.execute({
    calls: [{ type: 'tool-call', id: 'guard-cua-c1', name: 'cua_run_code', arguments: '{}' }],
    signal: new AbortController().signal,
    agent: guardAgent,
  })
  assert.equal(cuaRuns, 0, 'the executor must not dispatch a denied plugin tool')
  assert.equal(batch.results[0].result.isError, true)
  assert.match(batch.results[0].result.content[0].text, /不属于当前记忆整理任务/)
  assert.equal(guardCtx.tools.checkGuards({ name: 'memory_search', agent: guardAgent }), undefined)
  await guardScope.dispose()
}

console.log('S2 RUN OK', {
  tools: captured.tools.length,
  archived: 1,
  runs: runRows.length,
})
