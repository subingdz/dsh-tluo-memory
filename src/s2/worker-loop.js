/**
 * S2 主循环的 `worker` 执行路径。
 *
 * 父进程持有工具、台账、权限与预算；独立纯 Node 子进程只做模型 HTTP。
 * 模型每轮的 tool_calls 在这里逐个执行，`memory_report` 写入后立即结束，
 * 不再为证明「可以停」多发一轮请求。
 */
import { loadPrompt } from './prompts.js'
import { buildS2ToolSpecs } from './tools.js'
import { scopeText } from './task.js'
import { ledgerOf, mutateLedger } from './ledger.js'
import {
  planModelUsage,
  readBudget,
  recordModelUsage,
} from './budget.js'
import { requestWorkerModel, workerToolDefs } from './worker-client.js'

function safeSystemPrompt(role, state) {
  let persona = ''
  try {
    persona = loadPrompt(role.persona)
  } catch {
    persona = '你是 tluo-memory 的记忆维护 agent。'
  }
  return persona + '\n\n' + scopeText(state)
}

function renderToolResult(spec, args, value) {
  try {
    const render = spec.output?.render
    if (typeof render === 'function') {
      const blocks = render(args, value)
      if (Array.isArray(blocks)) {
        const text = blocks
          .filter((b) => b && b.type === 'text')
          .map((b) => String(b.text || ''))
          .join('\n')
        if (text) return text
      }
    }
  } catch {
    /* fall back to the structured value */
  }
  return typeof value === 'string' ? value : JSON.stringify(value ?? null)
}

/** 对中文/英文都取保守侧的本地 token 估算；只用于 worker 自己的上下文裁剪门槛。 */
export function estimateWorkerTokens(value) {
  return Math.ceil(Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8') / 3)
}

/**
 * 只裁剪发给 worker 模型的这一份请求，不删除任务记录或台账。
 *
 * - 固定保留 system 与最初的任务材料；
 * - 按 assistant 轮分组，从最旧完整轮开始移出，绝不留下无主的 tool 消息；
 * - 单轮仍放不下时截断最长的旧工具输出，当前状态仍以工具和台账为准；
 * - 返回实际移出/截断事实，由调用方在真变化时让来源阅读缓存失效，允许重读原文。
 */
export function fitWorkerMessages(messages, { maxInputTokens = 0, tools = [] } = {}) {
  const fixedCount = Math.min(2, messages.length)
  const fixed = messages.slice(0, fixedCount)
  const rest = messages.slice(fixedCount)
  const groups = []
  for (const message of rest) {
    if (message.role === 'assistant' || groups.length === 0) groups.push([message])
    else groups[groups.length - 1].push(message)
  }
  const sizeOf = (list) => estimateWorkerTokens({ messages: list, tools })
  const baseSize = sizeOf(fixed)
  const limit = maxInputTokens > 0 ? maxInputTokens : Infinity
  let dropped = 0
  const assemble = () => {
    const out = fixed.map((m) => ({ ...m }))
    if (dropped) {
      const notice = `（较早的 ${dropped} 轮交互已从本次请求的上下文移出，以免撑爆模型窗口。任务台账、已做改动与待办都仍有效；不要重做已完成的工作。需要核对原文时可用 memory_source / memory_get 再读。）`
      const last = out[out.length - 1]
      if (last?.role === 'user' && typeof last.content === 'string') {
        out[out.length - 1] = { ...last, content: `${last.content}\n\n${notice}` }
      } else {
        out.push({ role: 'user', content: notice })
      }
    }
    out.push(...groups.slice(dropped).flat().map((m) => ({ ...m })))
    return out
  }
  let out = assemble()
  while (out.length > fixedCount && sizeOf(out) > limit && dropped < groups.length - 1) {
    dropped++
    out = assemble()
  }
  const truncated = []
  while (sizeOf(out) > limit) {
    let target = null
    for (let i = fixedCount; i < out.length; i++) {
      const content = out[i]?.content
      if (typeof content === 'string' && content.length > 1200) {
        if (!target || content.length > String(out[target].content).length) target = i
      }
    }
    if (target == null) break
    const original = String(out[target].content)
    const keep = Math.min(1600, Math.max(400, Math.floor(original.length / 2)))
    out[target] = {
      ...out[target],
      content: original.slice(0, keep) + '\n…（以下内容因窗口预算被省略；可按需用工具重读，台账仍保留本次回执。）',
    }
    const stableId = out[target].tool_call_id || out[target].tool_calls?.[0]?.id || out[target].role
    truncated.push(`${stableId}:${original.length}`)
  }
  if (sizeOf(out) > limit) {
    throw new Error(`worker request context cannot fit the model budget (${sizeOf(out)} > ${limit} estimated tokens)`)
  }
  return {
    messages: out,
    droppedGroups: dropped,
    truncated,
    pruned: dropped > 0 || truncated.length > 0,
    signature: `${dropped}:${truncated.join(',')}`,
    size: sizeOf(out),
    baseSize,
    limit,
  }
}

/**
 * 执行一次 worker 任务循环。返回值与 DSH 路径的收尾分类一致：
 * `{status, detail}`；预算异常、护栏暂停、HTTP 错误等继续向上抛，由调度器留痕。
 */
export async function runWorkerLoop({
  ctx,
  config,
  store,
  role,
  state,
  route,
  prompt,
  requestBudget,
  meter,
  signal,
  reasoningEffort,
  timeoutMs,
}) {
  const baseUrl = String(config.s2WorkerBaseUrl || '').trim()
  const apiKeyEnv = String(config.s2WorkerApiKeyEnv || '').trim()
  if (!baseUrl) throw new Error('s2Executor=worker requires s2WorkerBaseUrl')
  if (!apiKeyEnv) throw new Error('s2Executor=worker requires s2WorkerApiKeyEnv')
  const model = String(route?.model || '').trim()
  if (!model) throw new Error('worker channel has no resolved model')
  const maxSteps = Math.max(1, Math.min(256, Number(config.s2WorkerMaxSteps) || 64))
  const allowed = new Set(role.tools)
  const specs = buildS2ToolSpecs({ store, state, ctx, config }).filter((s) => allowed.has(s.name))
  const tools = workerToolDefs(specs)
  const byName = new Map(specs.map((s) => [s.name, s]))
  const messages = [
    { role: 'system', content: safeSystemPrompt(role, state) },
    { role: 'user', content: prompt },
  ]
  const maxOutput = requestBudget.maxOutput
  const windowTokens = Number(requestBudget.window) || 0
  const maxInputTokens =
    windowTokens > 0 ? Math.max(512, windowTokens - maxOutput - Math.floor(windowTokens * 0.1)) : 0
  let lastPruneSignature = ''
  let nudges = 0
  let lastKind = null
  let lastToolNames = []
  const assertActive = () => {
    if (!signal?.aborted) return
    const reason = signal.reason
    throw reason instanceof Error ? reason : new Error('s2 task aborted')
  }

  for (let step = 0; step < maxSteps; step++) {
    assertActive()
    if (ledgerOf(state).phase === 'reported') break
    const budget = await readBudget(ctx, { store, config })
    if (budget.guard?.paused) {
      throw new Error(`usage guard paused: ${budget.guard.reason || 'owner confirmation required'}`)
    }
    const fitted = fitWorkerMessages(messages, { maxInputTokens, tools })
    if (fitted.pruned && fitted.signature !== lastPruneSignature) {
      lastPruneSignature = fitted.signature
      await mutateLedger(store, state, (ledger) => {
        // 被移出上下文的原文，模型已看不见；允许重新读到，而不是回一句「已读过」。
        ledger.sourceReads = {}
        ledger.sourceCursors = {}
      })
    }
    const requestMessages = fitted.messages
    const promptChars = JSON.stringify(requestMessages).length + JSON.stringify(tools).length
    const plannedKind = lastToolNames.length ? lastToolNames.join('+') : 'answer'
    await planModelUsage(ctx, meter, {
      role: role.id,
      kind: plannedKind,
      promptChars,
      maxOutput,
      calls: 1,
      now: Date.now(),
    })
    assertActive()
    const result = await requestWorkerModel(
      {
        baseUrl,
        apiKeyEnv,
        model,
        messages: requestMessages,
        tools,
        maxOutput,
        reasoningEffort,
        timeoutMs,
      },
      { signal },
    )
    assertActive()
    const usedKind = result.toolCalls?.length
      ? [...new Set(result.toolCalls.map((t) => t.function.name).filter(Boolean))].sort().join('+')
      : plannedKind
    if (!result.usage) {
      // 缺 usage 绝不能当 0：先按输入估算 + 本轮最大输出记账，再停止继续花预算。
      await recordModelUsage(ctx, meter, {
        role: role.id,
        kind: usedKind,
        usage: { inputTokens: Math.ceil(promptChars / 4), outputTokens: maxOutput },
        now: Date.now(),
      })
      throw new Error(`worker response missing usage; charged conservative estimate (${maxOutput} output tokens)`)
    }
    await recordModelUsage(ctx, meter, {
      role: role.id,
      kind: usedKind,
      usage: result.usage,
      now: Date.now(),
    })
    if (meter.exceeded) throw new Error(meter.exceeded)

    const toolCalls = Array.isArray(result.toolCalls) ? result.toolCalls : []
    lastToolNames = toolCalls.map((t) => t.function.name).filter(Boolean)
    messages.push({
      role: 'assistant',
      content: result.content || null,
      ...(toolCalls.length
        ? {
            tool_calls: toolCalls.map((t) => ({
              id: t.id,
              type: 'function',
              function: { name: t.function.name, arguments: t.function.arguments || '{}' },
            })),
          }
        : {}),
    })
    const finish = result.finishReason
    lastKind = finish === 'length' || finish === 'max_tokens' ? 'max-tokens' : finish || null

    if (!toolCalls.length) {
      if (nudges >= 3) break
      nudges++
      const text =
        lastKind === 'max-tokens'
          ? '上一条回复被输出上限截断了，工作没做完。接着做：不要重复已经读过的记忆，直接处理剩下的，做完调用 memory_report 收尾。'
          : '你还没有调用 memory_report。本轮结束的唯一方式是调用一次 memory_report：即使什么都没改，也用一句话说明本轮无改动的原因。现在调用它，然后结束。'
      messages.push({ role: 'user', content: text })
      continue
    }

    for (let index = 0; index < toolCalls.length; index++) {
      const call = toolCalls[index]
      assertActive()
      const name = call.function?.name || ''
      let args = {}
      let text = ''
      try {
        const parsed = call.function?.arguments ? JSON.parse(call.function.arguments) : {}
        args = parsed && typeof parsed === 'object' ? parsed : {}
        const spec = byName.get(name)
        if (!spec) {
          text = `Error: 这个工具不属于当前记忆整理任务（${name}）。只使用本任务提供的 memory_* 工具。`
        } else {
          const value = await spec.execute(args, { signal })
          text = renderToolResult(spec, args, value)
        }
      } catch (err) {
        text = `Error: ${String(err?.message || err)}`
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: text })
      if (ledgerOf(state).phase === 'reported') {
        // 同一批 tool_calls 里排在 memory_report 后面的调用也不再执行；补上结果占位，
        // 保持消息协议完整，然后立即收尾，不再发下一轮模型请求。
        for (const remaining of toolCalls.slice(index + 1)) {
          messages.push({
            role: 'tool',
            tool_call_id: remaining.id || `call_${index + 1}`,
            content: '未执行：memory_report 已成功记录，本次任务已收尾。',
          })
        }
        break
      }
    }
    if (ledgerOf(state).phase === 'reported') break
  }

  if (ledgerOf(state).phase === 'reported') {
    return { status: 'completed', detail: null }
  }
  return {
    status: 'completed',
    detail:
      lastKind === 'max-tokens'
        ? `worker 输出撞上 maxTokens 被截断，补推 ${nudges} 次仍未调用 memory_report`
        : 'worker finished without calling memory_report',
  }
}
