/**
 * 真实 DSH 内置压缩后端的契约验证（需在 DSH 的 Electron Node 下运行）：
 *   ELECTRON_RUN_AS_NODE=1 <DSH 可执行文件> --import ./test/asar-loader.mjs test/compaction-engine.mjs
 *
 * 该测试不调用模型：只验证 bundle 使用的窗口策略能被已安装的 compaction-basic
 * 接受，并验证旧默认 headroom 在 32K 上确实复现，防止以后误把绝对余量写回来。
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createS2CompactionHook, registerS2Compaction, S2_COMPACTION_POLICY } from '../src/s2/compaction.js'

function makeEngine(policy) {
  let contextWindow = 32768
  let defaultMaxTokens = 8192
  const ctx = new Context()
  ctx.provide('llm', {
    resolveModelInfo: async () => ({ context: { contextWindow }, defaultMaxTokens }),
  })
  ctx.provide('tokenMeter', { measure: () => ({ totalTokens: 0 }) })
  ctx.provide('sessions', {})
  ctx.provide('sessionProjections', { register: async () => ({ dispose() {} }) })
  const engine = new BasicCompactionEngine(ctx, policy)
  return { engine, setWindow(window) { contextWindow = window } }
}

function fakeAgent(id, provider, model, maxTokens) {
  const header = { config: { provider, model, maxTokens } }
  return {
    session: {
      id,
      requestHeader: () => header,
      snapshotEvents: () => [],
      surface: { nodes: [] },
    },
  }
}

// 负例：DSH 默认 headroomTokens=32768 在 32K 路由上原样重现本次真机错误
// （65536 是默认 maxTokens，不是默认 headroom）。
{
  const { engine } = makeEngine({})
  await assert.rejects(
    engine.compactIfNeeded(fakeAgent('probe', 'magpie', 'group/free', 6553), 'pressure', new AbortController().signal),
    /leaves? no pressure budget|leaving no pressure budget/,
  )
}

// 正例：同一策略不指定任何模型名，32K 到 1M 路由的实际窗口都能算出正的压力预算。
for (const [window, output] of [[32768, 6553], [65536, 13107], [131072, 26214], [1048576, 32000]]) {
  const { engine, setWindow } = makeEngine(S2_COMPACTION_POLICY)
  // DSH 0.4 只有在 retainTail=true 时保留最近的原始消息；否则 retainRatio
  // 不参与运行，只会按默认 quoteRatio 将近期对话写成文本引用。
  assert.equal(engine.config.retainTail, true)
  assert.equal(engine.config.retainRatio, 0.16)
  assert.equal(engine.config.thresholdRatio, 0.75)
  assert.equal(engine.config.headroomTokens, 0)
  assert.equal(engine.config.maxTokens, 4096)
  setWindow(window)
  const result = await engine.compactIfNeeded(
    fakeAgent('probe', 'provider-' + window, 'model-' + window, output),
    'pressure',
    new AbortController().signal,
  )
  assert.equal(result, null, `below-threshold probe must accept the policy for ${window}`)
}

// 插件钩子可以调用真实内置引擎；非 S2 会话不触发；异常不阻断 next。
{
  const { engine } = makeEngine(S2_COMPACTION_POLICY)
  const hook = createS2CompactionHook({ compaction: engine })
  let next = 0
  const continueStep = async () => {
    next++
    return { kind: 'continue' }
  }
  await hook(
    { agent: fakeAgent('tluo-memory-task-v1-11111111-1111-4111-8111-111111111111', 'magpie', 'group/free', 6553), signal: new AbortController().signal },
    continueStep,
  )
  assert.equal(next, 1)
  const denied = await hook(
    { agent: fakeAgent('user-conversation', 'magpie', 'group/free', 6553), signal: new AbortController().signal },
    continueStep,
  )
  assert.deepEqual(denied, { kind: 'continue' })
  assert.equal(next, 2)
}

// 真实 Cordis 注入：提供内置 compaction 服务后，可选注入会自动挂上 pre-step 监听。
{
  const ctx = new Context()
  let calls = 0
  ctx.provide('compaction', {
    async compactIfNeeded(agent, trigger, signal) {
      calls++
      assert.equal(agent.session.id, 'tluo-memory-task-v1-11111111-1111-4111-8111-111111111111')
      assert.equal(trigger, 'pressure')
      assert.equal(signal.aborted, false)
      return null
    },
  })
  assert.equal(registerS2Compaction(ctx), true)
  await new Promise((resolve) => setTimeout(resolve, 25))
  const next = async () => ({ kind: 'continue' })
  await ctx.waterfall(
    'agent/pre-step',
    { agent: fakeAgent('tluo-memory-task-v1-11111111-1111-4111-8111-111111111111', 'magpie', 'group/free', 6553), signal: new AbortController().signal },
    next,
  )
  assert.equal(calls, 1)
  await ctx.waterfall(
    'agent/pre-step',
    { agent: fakeAgent('user-conversation', 'magpie', 'group/free', 6553), signal: new AbortController().signal },
    next,
  )
  assert.equal(calls, 1)
}

console.log('COMPACTION ENGINE OK', { policy: S2_COMPACTION_POLICY })
