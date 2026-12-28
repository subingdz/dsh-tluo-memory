/**
 * B4 跨运行断点续跑：调度/生命周期/自动续跑 审计测试。
 * 运行：node test/audit-b4-resume.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Store } from '../src/store.js'
import { makeScheduler } from '../src/s2/scheduler.js'
import { emptyLedger } from '../src/s2/ledger.js'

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

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

/** 模拟持久化：读写都做 JSON 深拷贝，避免测试/调度共享对象引用而掩盖未持久化。 */
class JsonTable extends FakeTable {
  get(k) {
    const v = super.get(k)
    return v === undefined ? undefined : clone(v)
  }
  put(k, v) {
    return super.put(k, clone(v))
  }
  async update(k, fn) {
    if (!this.m.has(k)) throw new Error('missing-key')
    const n = fn(clone(this.m.get(k)))
    this.m.set(k, clone(n))
    return clone(n)
  }
}

function freshStore() {
  const tables = {}
  for (const name of [
    'memories', 'candidates', 'progress', 'findings', 'runs', 's2state', 'bplans', 'pins',
    'feedback', 'feedbackstats', 'reinforce', 'forgetlog', 'mergeproposals', 'splitproposals',
  ]) {
    tables[name] = new JsonTable()
  }
  return new Store(tables)
}

function sessionEvents(sid, pad = 220) {
  return [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 2,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: `PAGE-${sid}-UNIQUE 用户讨论内容 ` + 'x'.repeat(pad) }],
      },
    },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `reply-${sid}` }] } } },
    { seq: 4, type: 'turn/end', data: { reason: { kind: 'stop' } } },
  ]
}

function defaultConfig(extra = {}) {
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
    s2MaterialPerSessionChars: 100000,
    s2MaterialMaxChars: 200000,
    s2AgentMaxOutputTokens: 2000,
    ...extra,
  }
}

/**
 * 真实 Store + 假 agent/ctx 的测试夹具。
 * behaviors：按 agent 创建顺序消费的脚本；字符串（'report' / 'no-report' / 'error' / 'hang'）或异步函数。
 */
function makeHarness(opts = {}) {
  const store = opts.store || freshStore()
  const sessionIds = opts.sessionIds || ['s1', 's2']
  const reads = {}
  const live = {}
  const ensureLive = (id) => {
    if (live[id]) return live[id]
    const events = clone(opts.events?.[id] || sessionEvents(id, opts.materialSizes?.[id] || opts.materialSize || 220))
    reads[id] = 0
    const session = {
      header: { id, cwd: 'D:\\open', origin: 'user', title: 't-' + id, createdAt: 1 },
      get seq() { return events.length ? events[events.length - 1].seq : 0 },
      snapshotEvents(after = 0) {
        reads[id]++
        return clone(events.filter((e) => e.seq > after))
      },
      append(type, data) {
        const seq = this.seq + 1
        events.push({ seq, type, data })
        return { seq }
      },
    }
    live[id] = session
    return session
  }
  for (const id of sessionIds) ensureLive(id)

  const warnings = []
  const created = []
  const followups = []
  const prompts = []
  const behaviors = [...(opts.behaviors || [])]
  const config = defaultConfig(opts.config || {})
  const rows = sessionIds.map((id) => ({
    header: { id, cwd: 'D:\\open', origin: 'user', title: 't-' + id, createdAt: 1 },
    live: true,
    persisted: false,
  }))
  const registry = { list: () => [{ path: 'D:\\open', sessionIds }], archivedSessionIds: new Set() }
  const ctx = {
    logger: {
      info() {},
      warn(...a) { warnings.push(a.map((x) => (x && x.message) || String(x)).join(' ')) },
      error(...a) { warnings.push('ERROR ' + a.map((x) => (x && x.message) || String(x)).join(' ')) },
      debug() {},
    },
    get(name) {
      const map = {
        workspaceRegistry: registry,
        sessionQuery: { listSessions: async () => rows },
      }
      return map[name]
    },
    // 一些工具/材料读取直接访问 ctx.sessions
    sessions: {
      get(id) { return live[id] || null },
      list: [],
    },
    llm: {
      resolveModelInfo: async () => ({ context: { contextWindow: opts.contextWindow || 32768 }, reasoning: { efforts: [{ id: 'low' }] } }),
      stream: async () => { throw new Error('unexpected llm.stream call in audit-b4-resume') },
      completeJson: async () => { throw new Error('unexpected llm.completeJson call in audit-b4-resume') },
    },
    agents: {
      async create(o) {
        const registered = new Map()
        const session = {
          header: { id: o.sessionId, cwd: o.meta?.cwd || 'D:\\open', origin: 'subagent', title: 'task' },
          events: [],
          get seq() { return this.events.length ? this.events[this.events.length - 1].seq : 0 },
          snapshotEvents(after = 0) { return clone(this.events.filter((e) => e.seq > after)) },
          append(type, data) {
            const seq = this.seq + 1
            this.events.push({ seq, type, data })
            return { seq }
          },
        }
        const agent = {
          session,
          status: 'idle',
          followup(msg) {
            followups.push(msg)
            const text = Array.isArray(msg?.content) ? msg.content.map((c) => c?.text || '').join('\n') : String(msg || '')
            prompts.push(text)
            session.append('user/message', clone(msg))
            const index = created.length - 1
            // 每个 agent 拥有自己的逐轮脚本：调度器的补推（nudge）消费该 agent 自己的后续轮次，
            // 不会误用下一个 agent 的 behavior。脚本用尽后默认 no-report（不擅自替模型补 report）。
            queueMicrotask(() => runTurn(agent, session, registered, text, index, nextScript()))
          },
          cancel() { this.status = 'idle' },
        }
        const nextSpec = behaviors.length ? behaviors.shift() : (opts.defaultBehavior || 'report')
        const localScript = Array.isArray(nextSpec) ? [...nextSpec] : [nextSpec]
        const nextScript = () => (localScript.length ? localScript.shift() : 'no-report')
        created.push({ agent, sessionId: o.sessionId, registered })
        o.setup(
          {
            systemPrompt: { section() {}, getSectionOrder() { return 10 } },
            tools: {
              restrict() {},
              guard() {},
              register(spec) { registered.set(spec.name, spec) },
            },
          },
          agent,
        )
        return { agent, async dispose() {} }
      },
    },
  }
  const runTurn = async (agent, session, registered, prompt, index, script) => {
    const exec = async (name, args) => {
      const spec = registered.get(name)
      if (!spec) throw new Error('tool not registered: ' + name)
      return await spec.execute(args || {}, {})
    }
    const end = (kind = 'completed', usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, totalTokens: 1200 }) => {
      session.append('assistant/message', {
        message: { content: [{ type: 'text', text: 'done' }] },
        ...(usage ? { usage } : {}),
      })
      session.append('turn/end', {
        reason: kind === 'error' ? { kind: 'error', error: { message: 'simulated turn error' } } : { kind },
      })
      agent.status = 'idle'
    }
    const env = { exec, end, prompt, index, session, registered, agent, store, config, behaviors }
    try {
      if (typeof script === 'function') {
        await script(env)
        return
      }
      if (script === 'report') {
        await exec('memory_report', { summary: 'audit-b4 report', skipped: '' })
        end('completed')
      } else if (script === 'no-report') {
        end('completed')
      } else if (script === 'error') {
        end('error')
      } else if (script === 'hang') {
        agent.status = 'running'
      } else {
        throw new Error('unknown behavior ' + script)
      }
    } catch (err) {
      warnings.push('behavior error: ' + String(err?.stack || err))
      end('error')
    }
  }
  return { store, ctx, config, warnings, created, followups, prompts, reads, live, registry }
}

async function waitSettled(h, scheduler, runId, pred) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const busy = [...scheduler.slots.values()].some((s) => s.busy || s.depth > 0 || s.pendingKeys.size > 0)
    const row = runId ? h.store.runs.get(runId) : null
    if (!busy && (!runId || !pred || pred(row))) return row
    await sleep(15)
  }
  const row = runId ? h.store.runs.get(runId) : null
  throw new Error(
    'timeout waiting run=' + runId + ' status=' + row?.status + ' warnings=' + h.warnings.join(' | '),
  )
}

function baseRun(over = {}) {
  const id = over.id || 'run-1'
  const roleId = over.role || 'timer'
  const task = over.task || {
    role: roleId,
    scope: over.scope || (roleId === 'timer' ? 'timer' : 'scope'),
    cwd: '',
    sessionIds: ['s1'],
    revisions: {},
    pending: [],
    batch: null,
  }
  const ledger = over.ledger || emptyLedger({ runId: id, taskSessionId: 'task-' + id, role: roleId })
  return {
    id,
    trigger: roleId,
    role: roleId,
    scope: task.scope,
    status: 'interrupted',
    detail: 'interrupted: test',
    findings: 0,
    changes: 0,
    scan: null,
    side: null,
    startedAt: 100,
    endedAt: null,
    batch: null,
    origin: 'auto',
    task,
    ledger,
    resume: {
      version: 1,
      attempts: 1,
      stopReason: 'no-report',
      interruptedAt: 200,
      blockedBy: null,
      lease: null,
      completion: null,
      finalizedAt: null,
    },
    ...over,
  }
}

const putRun = (h, run) => h.store.runs.put(run.id, clone(run))

// ---------------------------------------------------------------------------
// T04：手动续跑同一 run，不重飞已读页，C 编号保持，report 后同 run 完成
// ---------------------------------------------------------------------------
await test('T04 manual resume: same runId/role/scope, new taskSessionId, ledger & C aliases preserved, read page not resent', async () => {
  const h = makeHarness({
    sessionIds: ['s0', 's1', 's2'],
    materialSizes: { s0: 220, s1: 26000, s2: 26000 },
    contextWindow: 50000,
    config: {},
    behaviors: [
      [
        async (env) => {
          // s0 很小：单页原文，sourceReads 回执单条落台账（s1 大文本会被分页，只进 sourceCursors）
          const r = await env.exec('memory_source', { sessionId: 's0', seqStart: 1, seqEnd: 4 })
          assert.equal(r?.found, true, 'memory_source on s0 should find events')
          env.end('completed') // no memory_report → 中断（下一轮补推以 error 结束）
        },
        'error',
      ],
      'report',
    ],
  })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const pending = [
      { id: 'cand-1', sessionId: 's1', cwd: 'D:\\open', content: '候选一', reason: '候选一原因' },
      { id: 'cand-2', sessionId: 's2', cwd: 'D:\\open', content: '候选二', reason: '候选二原因' },
    ]
    const r1 = await scheduler.slots.get('timer').submit({
      scope: 'timer', cwd: '', sessionIds: ['s0', 's1', 's2'], revisions: { s0: 'r0', s1: 'r1', s2: 'r2' }, pending,
    })
    assert.equal(r1.status, 'interrupted', JSON.stringify({ detail: r1.detail, warnings: h.warnings }))
    const runId = r1.runId
    assert.ok(runId)
    const row1 = h.store.runs.get(runId)
    assert.equal(row1.status, 'interrupted')
    assert.equal(row1.endedAt, null, 'interrupted must not set endedAt')
    assert.equal(row1.origin, 'owner')
    assert.equal(row1.resume.version, 1)
    assert.equal(row1.resume.attempts, 1)
    assert.equal(row1.resume.lease, null)
    assert.equal(row1.resume.stopReason, 'turn-error')
    assert.ok(String(row1.detail).includes('turn ended with error'), String(row1.detail))
    assert.equal(row1.resume.blockedBy, null)
    assert.equal(row1.ledger.phase, 'working')
    assert.deepEqual(row1.task.sessionIds, ['s0', 's1', 's2'])
    assert.deepEqual(row1.task.revisions, { s0: 'r0', s1: 'r1', s2: 'r2' })
    assert.deepEqual(row1.task.pending.map((p) => p.id), ['cand-1', 'cand-2'])
    assert.equal(row1.task.cwd, '')
    assert.equal(row1.task.role, 'timer')
    assert.equal(row1.task.scope, 'timer')
    const firstTaskSession = row1.ledger.taskSessionId
    assert.ok(firstTaskSession && firstTaskSession !== '')
    assert.equal(h.created.length, 1)
    assert.equal(h.created[0].sessionId, firstTaskSession)
    // 第一 attempt 的已读原文事实已落在 ledger
    assert.ok(
      Object.keys(row1.ledger.sourceReads || {}).length >= 1,
      'first attempt read receipt persisted in ledger; warnings=' + JSON.stringify(h.warnings),
    )
    assert.ok(h.prompts[0].includes('C1') && h.prompts[0].includes('C2'), 'first prompt has C1/C2 aliases')
    assert.ok(h.prompts[0].includes('PAGE-s0-UNIQUE'), 'first attempt reads s0 material')
    assert.ok(h.prompts[0].includes('PAGE-s1-UNIQUE'), 'first attempt reads s1 material')
    assert.ok(!h.prompts[0].includes('PAGE-s2-UNIQUE'), 's2 overflows the material budget in attempt 1')
    // 保守语义：中断的 attempt 绝不推进全局 lastRevision（只有真正 completed 才算读完）；
    // s0/s1 已纳入材料的事实只保存在该 run 的恢复事实里（不落全局 progress）。
    assert.notEqual(h.store.getProgress('s0')?.lastRevision, 'r0', 'interrupted attempt must not advance s0 watermark')
    assert.notEqual(h.store.getProgress('s1')?.lastRevision, 'r1', 'interrupted attempt must not advance s1 watermark')
    assert.notEqual(h.store.getProgress('s2')?.lastRevision, 'r2')
    const s0ReadsAfterFirst = h.reads.s0
    const s1ReadsAfterFirst = h.reads.s1
    const promptsBeforeResume = h.prompts.length

    const rr = await scheduler.resumeRun({ runId, mode: 'manual' })
    assert.equal(rr.ok, true, JSON.stringify(rr))
    assert.equal(rr.status, 'queued')
    assert.equal(rr.attempt, 2)
    const done = await waitSettled(h, scheduler, runId, (row) => row.status === 'completed')
    assert.equal(done.status, 'completed', JSON.stringify({ detail: done.detail, warnings: h.warnings }))
    assert.equal(done.id, runId)
    assert.equal(done.role, 'timer')
    assert.equal(done.scope, 'timer')
    assert.equal(done.resume.attempts, 2)
    assert.equal(done.resume.lease, null)
    assert.equal(done.resume.blockedBy, null)
    assert.equal(done.resume.stopReason, null)
    assert.equal(typeof done.endedAt, 'number')
    assert.equal(done.ledger.phase, 'reported')
    // 同 run 只有一条记录
    const all = [...h.store.runs.entries()]
    assert.equal(all.length, 1)
    // 新 task sessionId 且 ledger.taskSessionId 被 fenced 更新
    assert.equal(h.created.length, 2)
    const secondTaskSession = h.created[1].sessionId
    assert.notEqual(secondTaskSession, firstTaskSession)
    assert.equal(done.ledger.taskSessionId, secondTaskSession)
    assert.equal(done.ledger.runId, runId)
    // 台账未覆盖：sourceReads 仍保留
    assert.ok(Object.keys(done.ledger.sourceReads || {}).length >= 1, 'ledger receipts preserved across attempts')
    // 恢复段与 C 编号
    const secondPrompt = h.prompts[promptsBeforeResume]
    assert.ok(secondPrompt.includes('第 2 次尝试（断点续跑）'), 'resume prompt includes recovery section')
    assert.ok(secondPrompt.includes('已读原文段 1 段'), 'recovery summary reflects ledger source reads')
    assert.ok(secondPrompt.includes('C1') && secondPrompt.includes('C2'), 'C aliases rebuilt from pending order on resume')
    assert.ok(secondPrompt.includes('memory_report'), 'resume prompt still requires report')
    assert.ok(
      secondPrompt.includes('上次尝试已纳入材料且未变化的会话本次不重发'),
      'resume recovery note explains run-scoped material skip: ' + secondPrompt.slice(-800),
    )
    // 已读页不重发：s1 被水位跳过，不在 resume 材料里，也不再次读取；s2 上一 attempt 溢出 → 已读
    assert.equal(h.reads.s0, s0ReadsAfterFirst, 's0 must not be re-read on resume')
    assert.equal(h.reads.s1, s1ReadsAfterFirst, 's1 must not be re-read on resume')
    assert.ok(!secondPrompt.includes('PAGE-s0-UNIQUE'), 'already-read s0 page must not be resent in resume material')
    assert.ok(!secondPrompt.includes('PAGE-s1-UNIQUE'), 'already-read s1 page must not be resent in resume material')
    assert.ok(secondPrompt.includes('PAGE-s2-UNIQUE'), 'overflowed s2 is read on resume')
    // 只有续 attempt 真正 completed 并 fenced 提交成功后才推进全局读水位（含本次因 run 级事实跳过的 s0/s1）
    assert.equal(h.store.getProgress('s0')?.lastRevision, 'r0', 'completed resume advances s0 watermark')
    assert.equal(h.store.getProgress('s1')?.lastRevision, 'r1', 'completed resume advances s1 watermark')
    assert.equal(h.store.getProgress('s2')?.lastRevision, 'r2', 'completed resume advances s2 watermark')
    // 收敛后 busy 为 false
    assert.equal(scheduler.busy, false)
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T05：并发只一次 claim；各类业务拒绝
// ---------------------------------------------------------------------------
await test('T17 interrupted/abandoned run never advances global progress; a later new run covers the same sessions normally', async () => {
  const h = makeHarness({
    sessionIds: ['s0', 's1'],
    materialSizes: { s0: 160, s1: 160 },
    config: {},
    behaviors: [['no-report'], 'report'],
  })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const r1 = await scheduler.slots.get('timer').submit({
      scope: 'timer', cwd: '', sessionIds: ['s0', 's1'], revisions: { s0: 'r0', s1: 'r1' }, pending: [],
    })
    assert.equal(r1.status, 'interrupted', JSON.stringify({ detail: r1.detail, warnings: h.warnings }))
    const row1 = h.store.runs.get(r1.runId)
    assert.equal(row1.status, 'interrupted')
    assert.equal(row1.resume.attempts, 1)
    assert.notEqual(h.store.getProgress('s0')?.lastRevision, 'r0', 'interrupted attempt must not advance s0 watermark')
    assert.notEqual(h.store.getProgress('s1')?.lastRevision, 'r1', 'interrupted attempt must not advance s1 watermark')

    const ab = await scheduler.abandonRun({ runId: r1.runId })
    assert.equal(ab.ok, true, JSON.stringify(ab))
    assert.equal(h.store.runs.get(r1.runId).status, 'failed')
    assert.notEqual(h.store.getProgress('s0')?.lastRevision, 'r0', 'abandon must leave global progress untouched')
    assert.notEqual(h.store.getProgress('s1')?.lastRevision, 'r1', 'abandon must leave global progress untouched')
    const afterAbandon = await scheduler.resumeRun({ runId: r1.runId, mode: 'manual' })
    assert.equal(afterAbandon.ok, false)
    assert.equal(afterAbandon.reason, 'not-resumable')

    // 放弃后新 run（新 runId）必须能正常覆盖相同会话，而不是永久漏处理
    const r2 = await scheduler.slots.get('timer').submit({
      scope: 'timer', cwd: '', sessionIds: ['s0', 's1'], revisions: { s0: 'r0', s1: 'r1' }, pending: [],
    })
    assert.equal(r2.status, 'completed', JSON.stringify({ detail: r2.detail, warnings: h.warnings }))
    assert.notEqual(r2.runId, r1.runId)
    assert.equal([...h.store.runs.entries()].length, 2)
    const secondPrompt = h.prompts[h.prompts.length - 1]
    assert.ok(secondPrompt.includes('PAGE-s0-UNIQUE'), 'new run re-includes s0 material')
    assert.ok(secondPrompt.includes('PAGE-s1-UNIQUE'), 'new run re-includes s1 material')
    assert.equal(h.store.getProgress('s0')?.lastRevision, 'r0', 'completed new run advances s0 watermark')
    assert.equal(h.store.getProgress('s1')?.lastRevision, 'r1', 'completed new run advances s1 watermark')
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T05：并发只一次 claim；各类业务拒绝
// ---------------------------------------------------------------------------
await test('T05 concurrent manual resumes: only one claim/queued; rejections for running/completed/nonresumable/needs-review/guard', async () => {
  const h = makeHarness({ config: { s2AutoTriggers: true }, behaviors: ['report'] })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    // 可续跑的 auto 运行
    const runA = baseRun({ id: 'run-t05-a' })
    await putRun(h, runA)
    const [a, b] = await Promise.all([
      scheduler.resumeRun({ runId: runA.id, mode: 'manual' }),
      scheduler.resumeRun({ runId: runA.id, mode: 'manual' }),
    ])
    const oks = [a, b].filter((x) => x.ok)
    const noks = [a, b].filter((x) => !x.ok)
    assert.equal(oks.length, 1, JSON.stringify({ a, b }))
    assert.equal(oks[0].status, 'queued')
    assert.equal(oks[0].attempt, 2)
    assert.equal(noks.length, 1)
    assert.ok(['already-running', 'already-reported'].includes(noks[0].reason), String(noks[0].reason))
    const done = await waitSettled(h, scheduler, runA.id, (row) => row.status === 'completed')
    assert.equal(done.status, 'completed', JSON.stringify({ detail: done.detail, warnings: h.warnings }))
    assert.equal(h.created.length, 1, 'only one continuation attempt ran')

    // 已完成的 run
    const rCompleted = await scheduler.resumeRun({ runId: runA.id, mode: 'manual' })
    assert.equal(rCompleted.ok, false)
    assert.ok(['not-resumable', 'already-reported'].includes(rCompleted.reason), String(rCompleted.reason))

    // running 的 run
    const running = baseRun({ id: 'run-t05-running', status: 'running', resume: { version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null, lease: { attempt: 1, owner: 'x', since: 10 }, completion: null } })
    await putRun(h, running)
    const rRunning = await scheduler.resumeRun({ runId: running.id })
    assert.equal(rRunning.ok, false)
    assert.equal(rRunning.reason, 'already-running')

    // 旧记录：缺完整 task/resume 元数据
    const oldRun = baseRun({ id: 'run-t05-old', origin: null, task: undefined, resume: undefined })
    await putRun(h, oldRun)
    const rOld = await scheduler.resumeRun({ runId: oldRun.id })
    assert.equal(rOld.ok, false)
    assert.equal(rOld.reason, 'not-resumable')

    // needs-review
    const reviewRun = baseRun({
      id: 'run-t05-review',
      resume: { version: 1, attempts: 1, stopReason: 'intent-unknown', interruptedAt: 200, blockedBy: 'needs-review', lease: null, completion: null, finalizedAt: null },
    })
    await putRun(h, reviewRun)
    const rReview = await scheduler.resumeRun({ runId: reviewRun.id })
    assert.equal(rReview.ok, false)
    assert.equal(rReview.reason, 'needs-review')
    assert.equal(h.store.runs.get(reviewRun.id).status, 'interrupted')

    // 护栏暂停
    const guardRun = baseRun({ id: 'run-t05-guard' })
    await putRun(h, guardRun)
    await h.store.setS2State({ usageGuard: { paused: true, reason: 'ratio', at: 50 } })
    const rGuard = await scheduler.resumeRun({ runId: guardRun.id })
    assert.equal(rGuard.ok, false)
    assert.equal(rGuard.reason, 'usage-guard')
    assert.equal(h.store.runs.get(guardRun.id).status, 'interrupted')
    assert.equal(h.store.getS2State().usageGuard.paused, true, 'resumeRun must not ack the guard')
    await h.store.ackUsageGuard(Date.now())

    // 不存在的 run
    const rMissing = await scheduler.resumeRun({ runId: 'run-missing' })
    assert.equal(rMissing.ok, false)
    assert.equal(rMissing.reason, 'not-found')

    // auto 模式：origin owner 的运行 → manual-only；开关未开 → 拒绝
    const ownerRun = baseRun({ id: 'run-t05-owner', origin: 'owner' })
    await putRun(h, ownerRun)
    const rManualOnly = await scheduler.resumeRun({ runId: ownerRun.id, mode: 'auto' })
    assert.equal(rManualOnly.ok, false)
    assert.equal(rManualOnly.reason, 'manual-only')
    assert.equal(h.store.runs.get(ownerRun.id).status, 'interrupted')
  } finally {
    await scheduler.disposeAll()
  }

  // s2Enabled=false 时 manual 也拒绝
  const h2 = makeHarness({ config: { s2Enabled: false } })
  const sched2 = makeScheduler({ ctx: h2.ctx, store: h2.store, config: h2.config, defineTool: (s) => s })
  try {
    const run = baseRun({ id: 'run-t05-disabled', origin: 'owner' })
    await putRun(h2, run)
    const r = await sched2.resumeRun({ runId: run.id })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'disabled')
    const auto = await sched2.resumeRun({ runId: run.id, mode: 'auto' })
    assert.equal(auto.ok, false)
    assert.equal(h2.created.length, 0)
  } finally {
    await sched2.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T06：旧 attempt 的 fenced 写入/收尾被拒，不推进外部状态
// ---------------------------------------------------------------------------
await test('T06 stale attempt: fenced ledger update and finish rejected; old attempt does not advance external state', async () => {
  const h = makeHarness({ behaviors: ['no-report'] })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const run = baseRun({ id: 'run-t06', origin: 'owner', task: { role: 'timer', scope: 'timer', cwd: '', sessionIds: ['s1'], revisions: { s1: 'r1' }, pending: [], batch: null } })
    await putRun(h, run)
    const claim = await h.store.claimRunResume(run.id, { owner: 'manual-resume', mode: 'manual', now: Date.now() })
    assert.equal(claim.ok, true)
    assert.equal(claim.attempt, 2)
    const claimed = h.store.runs.get(run.id)
    assert.equal(claimed.status, 'running')
    assert.equal(claimed.resume.lease.attempt, 2)
    assert.equal(claimed.resume.attempts, 2)
    const ledgerBefore = clone(claimed.ledger)

    // 直接 fenced 写：旧 attempt=1 被拒且不改台账
    await assert.rejects(
      () => h.store.updateRunLedgerForAttempt(run.id, 1, (raw) => ({ ...raw, changes: 99 })),
      (err) => String(err?.code || '') === 'STALE_ATTEMPT' || /stale/i.test(String(err?.message || err)),
    )
    assert.deepEqual(h.store.runs.get(run.id).ledger, ledgerBefore, 'stale fenced write must not touch ledger')
    const finOld = await h.store.finishRunAttempt(run.id, 1, { status: 'completed', detail: 'stale', endedAt: Date.now() })
    assert.equal(finOld.ok, false)
    assert.equal(finOld.reason, 'stale-attempt')
    assert.equal(h.store.runs.get(run.id).status, 'running', 'stale finish must not complete run')

    // 调度器以旧 attempt=1 跑续执行（模拟迟到 attempt）：模型不产出 report，收尾写入应被拒
    const stateBefore = clone(h.store.getS2State())
    const r = await scheduler.slots.get('timer').submit({
      resume: true,
      runId: run.id,
      attempt: 1,
      origin: 'owner',
      runTask: claimed.task,
      ledger: claimed.ledger,
      scope: 'timer',
      cwd: '',
      sessionIds: ['s1'],
      revisions: { s1: 'r1' },
      pending: [],
      batch: null,
      startedAt: claimed.startedAt,
      taskSessionId: claimed.ledger.taskSessionId,
      resumeCompletion: null,
    })
    assert.notEqual(r.status, 'completed', 'stale attempt must not report completed')
    const after = h.store.runs.get(run.id)
    assert.equal(after.status, 'running', 'stale attempt must not overwrite lease-holder run status')
    assert.equal(after.resume.lease.attempt, 2)
    assert.equal(after.resume.attempts, 2)
    assert.equal(after.detail, claimed.detail)
    assert.deepEqual(after.ledger, ledgerBefore, 'stale attempt must not overwrite ledger')
    assert.deepEqual(h.store.getS2State(), stateBefore, 'stale attempt must not advance global cursors/state')
    assert.notEqual(h.store.getProgress('s1')?.lastRevision, 'r1', 'stale attempt must not advance global read progress')
    assert.ok(h.warnings.some((w) => /finishRunAttempt rejected|markRunInterrupted rejected|STALE/i.test(w)), 'stale rejection logged: ' + h.warnings.join(' | '))
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T12：护栏中断 → 手动续跑被拒 → ack 后成功；跨 attempt 用量累计不归零
// ---------------------------------------------------------------------------
await test('T12 usage-guard interrupted: manual resume rejected until ack, then resumes; usage accumulates across attempts', async () => {
  const h = makeHarness({ behaviors: ['report'] })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const baseUsage = {
      calls: 2, tokens: 1200, inputTokens: 900, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0,
      byKind: { memory_report: { calls: 1, tokens: 500, inputTokens: 400, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    }
    const ledger = { ...emptyLedger({ runId: 'run-t12', taskSessionId: 'task-t12', role: 'timer' }), usage: baseUsage }
    const run = baseRun({
      id: 'run-t12',
      origin: 'owner',
      ledger,
      resume: { version: 1, attempts: 1, stopReason: 'usage-guard', interruptedAt: 200, blockedBy: 'usage-guard', lease: null, completion: null, finalizedAt: null },
    })
    await putRun(h, run)
    await h.store.setS2State({ usageGuard: { paused: true, reason: 'ratio exceeded', at: 150 } })

    const denied = await scheduler.resumeRun({ runId: run.id, mode: 'manual' })
    assert.equal(denied.ok, false)
    assert.equal(denied.reason, 'usage-guard')
    const still = h.store.runs.get(run.id)
    assert.equal(still.status, 'interrupted')
    assert.equal(still.resume.attempts, 1)
    assert.equal(still.resume.blockedBy, 'usage-guard')
    assert.equal(still.resume.lease, null)
    assert.equal(h.created.length, 0)

    await h.store.ackUsageGuard(Date.now())
    const ok = await scheduler.resumeRun({ runId: run.id, mode: 'manual' })
    assert.equal(ok.ok, true, JSON.stringify(ok))
    assert.equal(ok.attempt, 2)
    const done = await waitSettled(h, scheduler, run.id, (row) => row.status === 'completed')
    assert.equal(done.status, 'completed', JSON.stringify({ detail: done.detail, warnings: h.warnings }))
    assert.equal(done.resume.attempts, 2)
    assert.equal(done.resume.blockedBy, null)
    // 本次 attempt 的假模型 usage：input 1000 / output 200 / total 1200
    assert.equal(done.ledger.usage.calls, 3, 'calls accumulate across attempts: ' + JSON.stringify(done.ledger.usage))
    assert.equal(done.ledger.usage.tokens, 2400)
    assert.equal(done.ledger.usage.inputTokens, 1900)
    assert.equal(done.ledger.usage.outputTokens, 500)
    assert.equal(done.ledger.usage.byKind.memory_report.tokens, 500, 'existing byKind bucket survives')
    assert.equal(done.ledger.usage.byKind.answer.tokens, 1200, 'resume attempt usage merges into byKind')
    assert.deepEqual(done.usage, done.ledger.usage, 'run row usage equals cumulative ledger usage')
    assert.equal(done.usage.tokens, 2400, 'usage never reset to zero')
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T13：s2AutoTriggers=false 时 tickResume 不发请求
// ---------------------------------------------------------------------------
await test('T13 tickResume: no auto requests when s2AutoTriggers is false or run is owner-origin', async () => {
  const h = makeHarness({ config: { s2AutoTriggers: false }, behaviors: ['report', 'report'] })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const run = baseRun({ id: 'run-t13', origin: 'auto' })
    await putRun(h, run)
    const out = await scheduler.tickResume()
    assert.equal(out, null)
    assert.equal(h.created.length, 0)
    const row = h.store.runs.get(run.id)
    assert.equal(row.status, 'interrupted')
    assert.equal(row.resume.attempts, 1)
    assert.equal(row.resume.lease, null)
    // auto 模式 resumeRun 同样被拒
    const r = await scheduler.resumeRun({ runId: run.id, mode: 'auto' })
    assert.equal(r.ok, false)
    assert.ok(['auto-disabled', 'disabled'].includes(r.reason), String(r.reason))
    assert.equal(h.created.length, 0)
  } finally {
    await scheduler.disposeAll()
  }

  // 开关开，但 origin=owner 的运行不自动续
  const h2 = makeHarness({ config: { s2AutoTriggers: true }, behaviors: ['report'] })
  const sched2 = makeScheduler({ ctx: h2.ctx, store: h2.store, config: h2.config, defineTool: (s) => s })
  try {
    const ownerRun = baseRun({ id: 'run-t13-owner', origin: 'owner' })
    await putRun(h2, ownerRun)
    const out = await sched2.tickResume()
    assert.equal(out, null)
    assert.equal(h2.created.length, 0)
    assert.equal(h2.store.runs.get(ownerRun.id).status, 'interrupted')
  } finally {
    await sched2.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T14/T15：tickResume 正例、退避拦截、护栏暂停不 ack、失败计入退避
// ---------------------------------------------------------------------------
await test('T14/T15 tickResume: resumes earliest eligible auto run, honors backoff/guard, never acks guard, failures count backoff', async () => {
  // 正例：origin auto + 开关开 → 续跑完成
  {
    const h = makeHarness({ config: { s2AutoTriggers: true }, behaviors: ['report'] })
    const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
    try {
      const run = baseRun({ id: 'run-t14', origin: 'auto', resume: { version: 1, attempts: 1, stopReason: 'no-report', interruptedAt: 200, blockedBy: null, lease: null, completion: null, finalizedAt: null } })
      await putRun(h, run)
      const out = await scheduler.tickResume()
      assert.ok(out && out.status === 'completed', JSON.stringify({ out, warnings: h.warnings }))
      assert.equal(h.created.length, 1)
      const done = h.store.runs.get(run.id)
      assert.equal(done.status, 'completed')
      assert.equal(done.resume.attempts, 2)
      assert.equal(done.resume.lease, null)
      // 成功清退避
      const backoff = h.store.getS2State().autoBackoff?.timer
      assert.ok(!backoff || backoff.failures === 0, 'success resets autoBackoff failures')
      // 不 ack guard（guard 本来没 paused）
      assert.notEqual(h.store.getS2State().usageGuard?.paused, true)
    } finally {
      await scheduler.disposeAll()
    }
  }
  // 退避拦截：autoBackoff 未到期 → 不请求
  {
    const h = makeHarness({ config: { s2AutoTriggers: true }, behaviors: ['report'] })
    const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
    try {
      const run = baseRun({ id: 'run-t15-backoff', origin: 'auto' })
      await putRun(h, run)
      const future = Date.now() + 3600000
      await h.store.setS2State({ autoBackoff: { timer: { failures: 2, nextRetryAt: future, circuitOpenUntil: 0, lastError: 'previous failure', lastFailedAt: Date.now() } } })
      const out = await scheduler.tickResume()
      assert.ok(out && out.status === 'skipped', JSON.stringify(out))
      assert.match(String(out.detail || ''), /backoff|circuit/i)
      assert.equal(h.created.length, 0)
      assert.equal(h.store.runs.get(run.id).status, 'interrupted')
      assert.equal(h.store.getS2State().autoBackoff.timer.failures, 2, 'gate does not itself mutate backoff')
    } finally {
      await scheduler.disposeAll()
    }
  }
  // 全局护栏暂停：tickResume 跳过且不 ack
  {
    const h = makeHarness({ config: { s2AutoTriggers: true }, behaviors: ['report'] })
    const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
    try {
      const run = baseRun({ id: 'run-t15-guard', origin: 'auto' })
      await putRun(h, run)
      await h.store.setS2State({ usageGuard: { paused: true, reason: 'guard ratio', at: 60 } })
      const out = await scheduler.tickResume()
      assert.ok(out && out.status === 'skipped', JSON.stringify(out))
      assert.match(String(out.detail || ''), /usage guard paused/i)
      assert.equal(h.created.length, 0)
      assert.equal(h.store.getS2State().usageGuard.paused, true, 'auto resume must never ack guard')
      assert.equal(h.store.runs.get(run.id).status, 'interrupted')
      assert.equal(h.store.runs.get(run.id).resume.attempts, 1)
    } finally {
      await scheduler.disposeAll()
    }
  }
  // 自动续跑失败计入角色 autoBackoff（no-report → interrupted 视为失败）
  {
    const h = makeHarness({ config: { s2AutoTriggers: true }, behaviors: ['no-report'] })
    const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
    try {
      const run = baseRun({ id: 'run-t15-fail', origin: 'auto' })
      await putRun(h, run)
      const out = await scheduler.tickResume()
      assert.ok(out && out.status === 'interrupted', JSON.stringify({ out, warnings: h.warnings }))
      const row = h.store.runs.get(run.id)
      assert.equal(row.status, 'interrupted')
      assert.equal(row.resume.attempts, 2)
      const b = h.store.getS2State().autoBackoff?.timer
      assert.ok(b && b.failures >= 1, 'auto failure counted into autoBackoff: ' + JSON.stringify(b))
      assert.ok(b.nextRetryAt > Date.now(), 'autoBackoff schedules next retry')
      assert.equal(h.store.getS2State().usageGuard?.paused, undefined)
    } finally {
      await scheduler.disposeAll()
    }
  }
})

// ---------------------------------------------------------------------------
// T16：timer completion 在 finish 后、apply 前崩溃 → boot/reconcile 后推进一次且幂等
// ---------------------------------------------------------------------------
await test('T16 timer completion crash between finishRun and apply: boot reconcile applies cursor once, idempotent', async () => {
  const h = makeHarness({
    sessionIds: ['s1', 's2'],
    config: { s2AutoTriggers: true, s2FullScanIntervalMs: 1, s2MaxSessionsPerRun: 1 },
    behaviors: ['report'],
  })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const realApply = h.store.applyRunCompletion.bind(h.store)
    let applyAttempts = 0
    h.store.applyRunCompletion = async (...args) => {
      applyAttempts++
      if (applyAttempts === 1) throw new Error('simulated crash before applyRunCompletion')
      return await realApply(...args)
    }
    const r = await scheduler.tickTimer()
    assert.ok(r && r.runId, JSON.stringify({ r, warnings: h.warnings }))
    assert.equal(r.status, 'completed', JSON.stringify({ r, warnings: h.warnings }))
    const runId = r.runId
    const row = h.store.runs.get(runId)
    assert.equal(row.status, 'completed')
    assert.equal(row.origin, 'auto')
    assert.equal(row.resume.lease, null)
    const comp = row.resume.completion
    assert.equal(comp.kind, 'timer')
    assert.equal(comp.scanCursorBefore, null)
    assert.equal(comp.scanCursorAfter, 'D:\\open|s1')
    assert.equal(comp.scanDone, false)
    assert.equal(typeof comp.doneAt, 'number')
    assert.equal(typeof comp.applyAfter, 'number')
    assert.equal(comp.appliedAt ?? null, null, 'crash before apply leaves completion unapplied')
    // 崩溃后游标尚未推进
    let st = h.store.getS2State()
    assert.equal(st.lastScanCursor ?? null, null)
    assert.equal(st.lastFullScanAt ?? 0, 0)
    assert.ok(h.warnings.some((w) => /applyRunCompletion failed/.test(w)), 'apply failure logged: ' + h.warnings.join(' | '))

    // 恢复 apply 能力，模拟启动对账（index.js: reconcileRunsOnBoot + apply pending completions）
    h.store.applyRunCompletion = realApply
    const boot = async () => {
      const rep = await h.store.reconcileRunsOnBoot({ now: Date.now() })
      for (const [id, run] of [...h.store.runs.entries()]) {
        if (run.status === 'completed' && run.resume?.completion && !run.resume.completion.appliedAt) {
          await h.store.applyRunCompletion(id, { now: Date.now() })
        }
      }
      return rep
    }
    await boot()
    st = h.store.getS2State()
    assert.equal(st.lastScanCursor, 'D:\\open|s1', 'cursor advances after boot apply')
    assert.equal(st.lastFullScanAt ?? 0, 0, 'not done scanning → no lastFullScanAt yet')
    const applied = h.store.runs.get(runId).resume.completion.appliedAt
    assert.equal(typeof applied, 'number')
    // 幂等：再次 boot/apply 不重复推进
    const stateSnap = clone(st)
    await boot()
    const again = await h.store.applyRunCompletion(runId, { now: Date.now() })
    assert.equal(again.applied, false)
    assert.deepEqual(h.store.getS2State(), stateSnap, 'second boot/apply is a no-op')
    assert.equal(h.store.runs.get(runId).resume.completion.appliedAt, applied)
    // 没有重新调用模型
    assert.equal(h.created.length, 1)
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T02：running 中断在 finish 前被重启 → boot 对账为 interrupted 且可续跑
// ---------------------------------------------------------------------------
await test('T02 boot reconcile: running run killed before finish → interrupted, later resumable to completion', async () => {
  const h = makeHarness({ behaviors: ['report'] })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const run = baseRun({
      id: 'run-t02',
      status: 'running',
      origin: 'owner',
      endedAt: null,
      task: { role: 'timer', scope: 'timer', cwd: '', sessionIds: ['s1'], revisions: { s1: 'r1' }, pending: [], batch: null },
      resume: { version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null, lease: { attempt: 1, owner: 'run', since: 100 }, completion: null, finalizedAt: null },
    })
    await putRun(h, run)
    const rep = await h.store.reconcileRunsOnBoot({ now: Date.now() })
    assert.equal(rep.interrupted, 1, JSON.stringify(rep))
    const row = h.store.runs.get(run.id)
    assert.equal(row.status, 'interrupted')
    assert.equal(row.resume.stopReason, 'process-exit')
    assert.equal(row.resume.blockedBy, null)
    assert.equal(row.resume.lease, null)
    assert.equal(row.resume.attempts, 1)
    assert.equal(row.endedAt, null)
    assert.equal(h.created.length, 0, 'boot reconcile makes no model call')

    const rr = await scheduler.resumeRun({ runId: run.id, mode: 'manual' })
    assert.equal(rr.ok, true, JSON.stringify(rr))
    assert.equal(rr.attempt, 2)
    const done = await waitSettled(h, scheduler, run.id, (r) => r.status === 'completed')
    assert.equal(done.status, 'completed', JSON.stringify({ detail: done.detail, warnings: h.warnings }))
    assert.equal(done.resume.attempts, 2)
    assert.equal([...h.store.runs.entries()].length, 1)
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T03：running + reported 在 boot → completed，不请求模型
// ---------------------------------------------------------------------------
await test('T03 boot reconcile: running run whose ledger already reported becomes completed without model call', async () => {
  const h = makeHarness({ behaviors: ['report'] })
  const ledger = emptyLedger({ runId: 'run-t03', taskSessionId: 'task-t03', role: 'timer' })
  ledger.phase = 'reported'
  ledger.report = { summary: '已报告', skipped: '', at: 500 }
  ledger.changes = 0
  const run = baseRun({
    id: 'run-t03',
    status: 'running',
    origin: 'auto',
    endedAt: null,
    ledger,
    resume: { version: 1, attempts: 1, stopReason: null, interruptedAt: null, blockedBy: null, lease: { attempt: 1, owner: 'run', since: 100 }, completion: null, finalizedAt: null },
  })
  await putRun(h, run)
  const rep = await h.store.reconcileRunsOnBoot({ now: Date.now() })
  assert.equal(rep.reported, 1, JSON.stringify(rep))
  const row = h.store.runs.get(run.id)
  assert.equal(row.status, 'completed')
  assert.equal(typeof row.endedAt, 'number')
  assert.equal(row.resume.lease, null)
  assert.equal(row.resume.blockedBy, null)
  assert.equal(row.detail, '已报告')
  assert.equal(h.created.length, 0, 'boot reconcile makes no model call')
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const again = await scheduler.resumeRun({ runId: run.id, mode: 'manual' })
    assert.equal(again.ok, false)
    assert.equal(h.created.length, 0)
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// T11：recheck needs-review（真实 intents 模块）清 blocked → resume；abandon → failed
// ---------------------------------------------------------------------------
await test('T11 recheckRun clears resolvable intents without model/lease change; unknown stays blocked; abandonRun → failed', async () => {
  const h = makeHarness({ sessionIds: ['s1'], behaviors: ['report'] })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    const mkReviewRun = (id, intents) => baseRun({
      id,
      origin: 'owner',
      task: { role: 'timer', scope: 'timer', cwd: '', sessionIds: ['s1'], revisions: {}, pending: [], batch: null },
      ledger: { ...emptyLedger({ runId: id, taskSessionId: 'task-' + id, role: 'timer' }), intents },
      resume: { version: 1, attempts: 1, stopReason: 'intent-unknown', interruptedAt: 200, blockedBy: 'needs-review', lease: null, completion: null, finalizedAt: null },
    })

    // 可判定（可安全重放）的 memory_b_plan intent：reconcile 后清除 intents 与 blockedBy
    const runA = mkReviewRun('run-t11-a', {
      'intent-1': { tool: 'memory_b_plan', args: { sessionId: 's1' }, state: 'pending', at: 120, attempt: 1 },
    })
    await putRun(h, runA)
    // 结果不确定的 memory_merge intent：保持 blocked needs-review
    const runB = mkReviewRun('run-t11-b', {
      'intent-2': { tool: 'memory_merge', args: {}, state: 'pending', at: 130, attempt: 1 },
    })
    await putRun(h, runB)

    // B：recheck 后仍 blocked
    const rb = await scheduler.recheckRun({ runId: runB.id })
    assert.equal(rb.ok, true, JSON.stringify(rb))
    assert.equal(rb.blocked, true)
    assert.equal(rb.remaining, 1)
    assert.equal(rb.blockedBy, 'needs-review')
    assert.equal(rb.review.unknown.length, 1)
    assert.equal(rb.review.unknown[0].tool, 'memory_merge')
    const rowB = h.store.runs.get(runB.id)
    assert.equal(rowB.status, 'interrupted')
    assert.equal(rowB.resume.blockedBy, 'needs-review')
    assert.equal(rowB.resume.attempts, 1, 'recheck does not claim/increment attempts')
    assert.equal(rowB.resume.lease, null, 'recheck does not touch lease')
    assert.equal(h.created.length, 0, 'recheck makes no model call')
    const stillBlocked = await scheduler.resumeRun({ runId: runB.id, mode: 'manual' })
    assert.equal(stillBlocked.ok, false)
    assert.equal(stillBlocked.reason, 'needs-review')

    // B：abandon → failed，不再可续
    const ab = await scheduler.abandonRun({ runId: runB.id })
    assert.equal(ab.ok, true, JSON.stringify(ab))
    assert.equal(ab.status, 'abandoned')
    const rowBAfter = h.store.runs.get(runB.id)
    assert.equal(rowBAfter.status, 'failed')
    assert.equal(typeof rowBAfter.endedAt, 'number')
    const afterAbandon = await scheduler.resumeRun({ runId: runB.id, mode: 'manual' })
    assert.equal(afterAbandon.ok, false)
    assert.equal(afterAbandon.reason, 'not-resumable')
    const abAgain = await scheduler.abandonRun({ runId: runB.id })
    assert.equal(abAgain.ok, false)
    assert.equal(abAgain.reason, 'not-resumable')
    const rNotInterrupted = await scheduler.recheckRun({ runId: runB.id })
    assert.equal(rNotInterrupted.ok, false)
    assert.equal(rNotInterrupted.reason, 'not-interrupted')
    const abMissing = await scheduler.abandonRun({ runId: 'no-such-run' })
    assert.equal(abMissing.ok, false)
    assert.equal(abMissing.reason, 'not-found')
    assert.equal(h.created.length, 0)

    // A：recheck 清 blocked，不增 attempts、不碰 lease，然后手动 resume 成功
    const ra = await scheduler.recheckRun({ runId: runA.id })
    assert.equal(ra.ok, true, JSON.stringify(ra))
    assert.equal(ra.accepted, true)
    assert.equal(ra.blocked, false)
    assert.equal(ra.remaining, 0)
    const rowA = h.store.runs.get(runA.id)
    assert.equal(rowA.status, 'interrupted')
    assert.equal(rowA.resume.blockedBy, null)
    assert.equal(rowA.resume.attempts, 1)
    assert.equal(rowA.resume.lease, null)
    assert.equal(rowA.resume.stopReason, null)
    assert.equal(Object.keys(rowA.ledger.intents || {}).length, 0, 'resolvable intent cleared')
    assert.equal(h.created.length, 0)

    const rr = await scheduler.resumeRun({ runId: runA.id, mode: 'manual' })
    assert.equal(rr.ok, true, JSON.stringify(rr))
    assert.equal(rr.attempt, 2)
    const done = await waitSettled(h, scheduler, runA.id, (row) => row.status === 'completed')
    assert.equal(done.status, 'completed', JSON.stringify({ detail: done.detail, warnings: h.warnings }))
    assert.equal(done.ledger.runId, runA.id)
    // 已完成后 recheck 被拒
    const rDone = await scheduler.recheckRun({ runId: runA.id })
    assert.equal(rDone.ok, false)
    // 缺截断日志的依赖提示
    assert.equal([...h.store.runs.entries()].length, 2)
  } finally {
    await scheduler.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// Worker executor：续 attempt 仍走原 run/ledger/attempt 并完成
// ---------------------------------------------------------------------------
await test('worker executor: new run and resumed attempt both complete on the same run via worker model path', async () => {
  const keyEnv = 'TLUO_TEST_B4_RESUME_WORKER_KEY'
  process.env[keyEnv] = 'sk-test-only'
  let n = 0
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      n++
      try { requests.push(JSON.parse(body || '{}')) } catch { requests.push({}) }
      const message = {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_' + n,
            type: 'function',
            function: { name: 'memory_report', arguments: JSON.stringify({ summary: 'worker report ' + n }) },
          },
        ],
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/v1`
  const h = makeHarness({
    sessionIds: ['s1'],
    config: {
      s2Executor: 'worker',
      s2WorkerBaseUrl: base,
      s2WorkerApiKeyEnv: keyEnv,
      s2MaterialPerSessionChars: 100000,
      s2MaterialMaxChars: 200000,
    },
    behaviors: [],
  })
  const scheduler = makeScheduler({ ctx: h.ctx, store: h.store, config: h.config, defineTool: (s) => s })
  try {
    // 1) 新 run 经 worker 执行完成
    const r1 = await scheduler.slots.get('timer').submit({
      scope: 'timer', cwd: '', sessionIds: ['s1'], revisions: { s1: 'r1' }, origin: 'auto', pending: [],
    })
    assert.equal(r1.status, 'completed', JSON.stringify({ detail: r1.detail, warnings: h.warnings }))
    const runId = r1.runId
    const row1 = h.store.runs.get(runId)
    assert.equal(row1.status, 'completed')
    assert.equal(row1.ledger.phase, 'reported')
    assert.equal(row1.ledger.runId, runId)
    assert.equal(row1.resume.attempts, 1)
    assert.equal(row1.resume.lease, null)
    assert.equal(h.created.length, 0, 'worker path does not create DSH agents')
    assert.ok(n >= 1)

    // 2) 构造同一 run 的 interrupted 状态并手动续跑（worker 路径），验证沿用原 ledger/attempt 完成
    const ledger2 = clone(row1.ledger)
    ledger2.phase = 'working'
    ledger2.report = null
    const interrupted = clone(row1)
    interrupted.status = 'interrupted'
    interrupted.endedAt = null
    interrupted.detail = 'interrupted: simulated'
    interrupted.ledger = { ...ledger2, intents: { 'intent-x': { tool: 'memory_b_plan', args: {}, state: 'pending', at: 100, attempt: 1 } } }
    interrupted.resume = {
      version: 1, attempts: 1, stopReason: 'no-report', interruptedAt: Date.now(), blockedBy: null, lease: null, completion: null, finalizedAt: null,
    }
    await putRun(h, interrupted)
    const before = n
    const rr = await scheduler.resumeRun({ runId, mode: 'manual' })
    assert.equal(rr.ok, true, JSON.stringify(rr))
    assert.equal(rr.attempt, 2)
    const done = await waitSettled(h, scheduler, runId, (row) => row.status === 'interrupted' || row.status === 'completed')
    // worker 报告成功 → completed，同 run 不产生第二条记录
    if (done.status !== 'completed') {
      // 给出更清楚失败信息
      throw new Error('worker resumed run not completed: ' + JSON.stringify({ status: done.status, detail: done.detail, warnings: h.warnings }))
    }
    assert.equal(done.id, runId)
    assert.equal(done.resume.attempts, 2)
    assert.equal(done.resume.lease, null)
    assert.equal(done.ledger.phase, 'reported')
    assert.equal(done.ledger.runId, runId)
    assert.equal(Object.keys(done.ledger.intents || {}).length, 0, 'resumed worker attempt reconciled intents')
    assert.equal([...h.store.runs.entries()].length, 1)
    assert.ok(n > before, 'worker model was called for resumed attempt')
    // 续跑请求里包含恢复说明（prompt 作为 user/system 消息之一）
    const allText = JSON.stringify(requests[n - 1] || {})
    assert.ok(/断点续跑|已读原文段|同一个 run/.test(allText), 'worker resume prompt carries recovery summary')
  } finally {
    await scheduler.disposeAll()
    delete process.env[keyEnv]
    await new Promise((resolve) => server.close(resolve))
  }
})

console.log(`\n${checks} passed, ${failed} failed`)
if (failed) process.exit(1)
