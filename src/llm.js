import { planModelUsage, readBudget } from './s2/budget.js'

/**
 * 辅助 LLM 调用。全部走 ctx.llm.stream() 旁挂调用，不进任何 agent 的对话。
 * 三条硬规矩（见 ARCHITECTURE 8.3.5）：
 *  1) sessionId 用派生 id，冒充原会话会被宿主当成那个对话的一轮；
 *  2) 只累加 text-delta，累加 reasoning 会把思维链拼进输出导致 JSON 解析失败；
 *  3) 自己管超时，不透传钩子的轮级 signal。
 */

/**
 * 只给三个常驻整理角色各配一对 Provider/Model 配置键。
 * 面板据此用 DSH 的模型目录渲染三个选择器；运行时按同一份清单解析路由，避免两处漂移。
 * 其他辅助调用不单独暴露配置，统一由 MODEL_ROUTE_ALIASES 跟随所属角色。
 * `id` 只在这里和调用点使用，不写进配置文件。
 */
export const MODEL_ROUTE_SLOTS = [
  { id: 's2.idle', providerKey: 's2IdleProvider', modelKey: 's2IdleModel', label: 'idle · 会话整理', consumers: 'S1 的 detect/audit/verify 与 merge' },
  { id: 's2.backlog', providerKey: 's2BacklogProvider', modelKey: 's2BacklogModel', label: 'backlog · 工作区治理', consumers: '仅 backlog 角色自身' },
  { id: 's2.timer', providerKey: 's2TimerProvider', modelKey: 's2TimerModel', label: 'timer · 全库治理', consumers: 'timer 角色的 scan 与 tidy 辅助调用' },
]

const MODEL_ROUTE_SLOT_BY_ID = new Map(MODEL_ROUTE_SLOTS.map((slot) => [slot.id, slot]))

/**
 * 辅助调用位置 → 所属常驻角色。辅助调用沿用角色的模型配置，不另设槽位：
 * S1 在会话中做实时判断，跟随 idle；scan/tidy 是 timer 的前置体检与收尾，
 * 跟随 timer；merge 是未接线的预留能力，默认跟随 idle。
 */
export const MODEL_ROUTE_ALIASES = Object.freeze({
  's1.detect': 's2.idle',
  's1.audit': 's2.idle',
  's1.verify': 's2.idle',
  's2.scan': 's2.timer',
  's2.merge': 's2.idle',
  's2.tidy': 's2.timer',
})

/** 只有 Provider 和 Model 都填了才算有效覆写；半截配置回退默认路由，不把请求发到半空地址。 */
function pairRoute(provider, model) {
  const p = typeof provider === 'string' ? provider.trim() : ''
  const m = typeof model === 'string' ? model.trim() : ''
  return p && m ? { provider: p, model: m } : null
}

/** 取某个调用位置所属角色的显式覆写；辅助调用经别名共享角色配置，未配置或只填一边时返回 null。 */
export function resolveSlotRoute(config, slotId) {
  const slot = MODEL_ROUTE_SLOT_BY_ID.get(MODEL_ROUTE_ALIASES[slotId] || slotId)
  if (!slot) return null
  return pairRoute(config?.[slot.providerKey], config?.[slot.modelKey])
}

/**
 * S1 会话侧的路由：所属角色（固定 idle）配置 → 全局辅助模型覆写 → 当前会话 requestHeader → agent.options。
 * 显式配置优先于会话模型；留空才沿用当前会话。S1 的 ②/③/① 不单独选模型。
 */
export function resolveRoute(agent, config, slotId) {
  const slot = resolveSlotRoute(config, slotId)
  if (slot) return slot
  const global = pairRoute(config?.llmProvider, config?.llmModel)
  if (global) return global
  let header
  try {
    header = agent?.session?.requestHeader?.()
  } catch {
    header = undefined
  }
  const cfg = header?.config
  const provider = cfg?.provider || agent?.options?.provider || undefined
  const model = cfg?.model || agent?.options?.model || undefined
  if (!provider || !model) return null
  return { provider, model }
}

/**
 * S2 旁挂调用与常驻角色的路由，依次回退：
 *   1) 所属角色的显式覆写（idle / backlog / timer；scan/tidy 跟随 timer，merge 跟随 idle）；
 *   2) 全局辅助模型覆写（config.llmProvider + config.llmModel）；
 *   3) `agentDefaultModel` 的当前选择（宿主设置里的默认模型）；
 *   4) 任意活会话的 requestHeader 里的 config —— 兜底。
 *
 * 为什么必须有第 3 层：这三个模块原先各自抄了一份只有前两层的实现，
 * 结果在"用户没设默认模型、但当前会话跑在某个模型上"的常见情形下全部
 * 静默 `return null` → 审查直接返回空数组。症状是"扫描跑完了，0 条问题"，
 * 与"真的没问题"完全无法区分。路由解析是同一件事，只该有一份实现。
 */
export function resolveAuxRoute(ctx, config, slotId) {
  const slot = resolveSlotRoute(config, slotId)
  if (slot) return slot
  const global = pairRoute(config?.llmProvider, config?.llmModel)
  if (global) return global
  try {
    const el = ctx?.get?.('agentDefaultModel')
    if (el && typeof el.currentSelection === 'function') {
      const sel = el.currentSelection()
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model }
    }
  } catch {
    /* fall through */
  }
  try {
    for (const a of ctx?.agents?.list?.() || []) {
      const cfg = a?.session?.requestHeader?.()?.config
      if (cfg?.provider && cfg?.model) return { provider: cfg.provider, model: cfg.model }
    }
  } catch {
    /* fall through */
  }
  return null
}

/** 宽松 JSON 解析：剥 ```json 围栏，再取第一个 { 到最后一个 }。 */
export function parseJsonLoose(text) {
  let s = String(text || '').trim()
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a >= 0 && b > a) s = s.slice(a, b + 1)
  return JSON.parse(s)
}

/**
 * 取该路由支持的最低推理档位 id。推理档位可选的模型若不指定，会用自己默认档，
 * 默认档常常先烧掉几千 token 推理，把 maxTokens 挤爆导致 JSON 截断（实测
 * group/deepseek-flash 默认档 7320 字符推理 / 750 字符正文）。
 * 解析不出来就返回 undefined，由适配器用自身默认。
 */
export async function resolveLowestEffort(ctx, provider, model, signal) {
  try {
    const info = await ctx?.llm?.resolveModelInfo?.(provider, model, signal)
    const efforts = info?.reasoning?.efforts
    if (Array.isArray(efforts) && efforts.length > 0) {
      const first = efforts[0]
      if (first && typeof first.id === 'string') return first.id
    }
  } catch {
    /* 解析失败就当没有档位可调 */
  }
  return undefined
}

/**
 * 发一次旁挂模型调用，返回解析后的 JSON 对象。
 * @param {object} deps { ctx, provider, model, system, user, sessionId, maxTokens, timeoutMs, reasoningEffort, onUsage, signal }
 * `signal` 是本次任务/调用的取消信号（例如 s2RunTimeoutMs 超时或外层 AbortSignal）：
 * 它被转发进 `llm.stream(request).signal`，并且一旦中止，本函数绝不返回解析结果。
 */
export async function completeJson(deps) {
  const { ctx, provider, model, system, user, sessionId, maxTokens, timeoutMs, reasoningEffort, onUsage, signal: outerSignal } = deps
  const llm = ctx.llm
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('llm service unavailable')
  }
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000
  const ac = new AbortController()
  const abortError = () => {
    const reason = ac.signal.reason
    if (reason instanceof Error) return reason
    const err = new Error(typeof reason === 'string' && reason ? reason : 'llm aborted')
    err.code = 'TLUO_ABORTED'
    return err
  }
  const onOuterAbort = () => {
    if (!ac.signal.aborted) ac.abort(outerSignal?.reason || new Error('llm aborted'))
  }
  if (outerSignal) {
    if (outerSignal.aborted) onOuterAbort()
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  }
  const timer = setTimeout(() => {
    if (!ac.signal.aborted) ac.abort(new Error('tluo-memory llm timeout'))
  }, limit)
  let out = ''
  let usage
  let usageReported = false
  let finishKind
  const reportUsage = async () => {
    if (usageReported || !usage || typeof onUsage !== 'function') return
    usageReported = true
    try {
      await onUsage(usage)
    } catch {
      /* usage callbacks never break the call */
    }
  }
  let iterator = null
  let rejectAborted
  // 有些适配器/测试流不会立刻响应 request.signal；同一个中止信号同时打断
  // `iterator.next()` 的等待，保证 abort 后 completeJson 及时 reject，而不是挂到适配器自己醒。
  const abortedPromise = new Promise((_, reject) => { rejectAborted = reject })
  abortedPromise.catch(() => {})
  let onAcAbort = null
  if (ac.signal.aborted) rejectAborted(abortError())
  else {
    onAcAbort = () => rejectAborted(abortError())
    ac.signal.addEventListener('abort', onAcAbort, { once: true })
  }
  const stopStream = () => {
    if (!iterator || typeof iterator.return !== 'function') return
    try {
      Promise.resolve(iterator.return()).catch(() => {})
    } catch {
      /* ignore */
    }
  }
  let effectiveMaxTokens = maxTokens
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    let window = 32768
    try {
      const info = await ctx.llm.resolveModelInfo?.(provider, model, outerSignal)
      const w = Number(info?.context?.contextWindow ?? info?.contextWindow)
      if (Number.isFinite(w) && w > 0) window = Math.floor(w)
    } catch {
      /* metadata unavailable: apply the conservative 32k fallback */
    }
    // 模型窗口不固定：显式配置只作为请求上限，最终输出仍不得超过当前窗口的 20%。
    effectiveMaxTokens = Math.max(256, Math.min(maxTokens, Math.floor(window * 0.2)))
  }
  try {
    if (ac.signal.aborted) throw abortError()
    const budget = await readBudget(ctx)
    if (budget.guard?.paused) {
      const err = new Error(`memory model spending paused: ${budget.guard.reason || 'owner confirmation required'}`)
      err.code = 'TLUO_USAGE_PAUSED'
      throw err
    }
    // 请求前先登记本次事前预期；调用结束后由 onUsage 记真实用量并检查异常偏离。
    await planModelUsage(ctx, deps.budgetMeter || null, {
      role: deps.budgetRole || 'hook',
      kind: deps.budgetKind || deps.purpose || 'aux',
      promptChars: String(system || '').length + String(user || '').length,
      maxOutput: typeof effectiveMaxTokens === 'number' ? effectiveMaxTokens : 0,
      calls: 1,
      now: Date.now(),
    })
    const request = {
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      ...(system ? { system } : {}),
      ...(typeof effectiveMaxTokens === 'number' ? { maxTokens: effectiveMaxTokens } : {}),
      ...(typeof reasoningEffort === 'string' && reasoningEffort ? { reasoningEffort } : {}),
      ...(sessionId ? { sessionId } : {}),
      purpose: 'tluo-memory',
      signal: ac.signal,
    }
    const stream = llm.stream(request)
    iterator = typeof stream?.[Symbol.asyncIterator] === 'function' ? stream[Symbol.asyncIterator]() : stream
    if (!iterator || typeof iterator.next !== 'function') throw new Error('llm stream is not async iterable')
    while (true) {
      if (ac.signal.aborted) throw abortError()
      const step = await Promise.race([iterator.next(), abortedPromise])
      if (ac.signal.aborted) throw abortError()
      if (step.done) break
      const chunk = step.value
      // 适配器未必立刻响应 signal；每收到一块都再核对一次，中止后绝不继续累计/返回结果。
      if (ac.signal.aborted) throw abortError()
      if (chunk.type === 'text-delta') out += chunk.text
      else if (chunk.type === 'usage') usage = chunk.usage ?? usage
      else if (chunk.type === 'finish') {
        const reason = chunk.reason
        finishKind = reason?.kind
        if (reason && reason.kind === 'error') {
          const err = new Error(reason.failure?.message || 'llm error')
          err.code = reason.failure?.code
          throw err
        }
        if (reason && reason.kind === 'aborted' && ac.signal.aborted) {
          throw abortError()
        }
      }
    }
  } catch (err) {
    stopStream()
    // 上游可能先发 usage 再报错/中止；失败请求同样消耗了配额，也要记账。
    await reportUsage()
    if (ac.signal.aborted) throw abortError()
    throw err
  } finally {
    clearTimeout(timer)
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort)
    if (onAcAbort) ac.signal.removeEventListener('abort', onAcAbort)
  }
  if (ac.signal.aborted) throw abortError()
  await reportUsage()
  if (ac.signal.aborted) throw abortError()
  try {
    return parseJsonLoose(out)
  } catch (err) {
    // 解析失败时必须留下模型原文与截断标记，否则只能看到 "R3-failed" 这种哑掉的标记。
    const truncated = finishKind === 'max-tokens'
    const e = new Error(`llm json parse failed${truncated ? ' (finish=max-tokens, 输出被 maxTokens 截断)' : ''}: ${err.message}`)
    e.code = truncated ? 'TLUO_TRUNCATED' : 'TLUO_JSON_PARSE'
    e.finishKind = finishKind
    e.rawText = out
    throw e
  }
}

/** 把错误压成一行可入库的原因：code + message + 模型原文片段。 */
export function describeFailure(err, maxRaw = 240) {
  if (!err) return 'unknown'
  const code = err.code ? String(err.code) : err.name || 'Error'
  const msg = String(err.message || '').replace(/\s+/g, ' ').slice(0, 200)
  const raw = typeof err.rawText === 'string' ? err.rawText.replace(/\s+/g, ' ').slice(0, maxRaw) : ''
  return raw ? `${code}: ${msg} | raw: ${raw}` : `${code}: ${msg}`
}
