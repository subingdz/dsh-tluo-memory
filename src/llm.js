/**
 * 辅助 LLM 调用。全部走 ctx.llm.stream() 旁挂调用，不进任何 agent 的对话。
 * 三条硬规矩（见 ARCHITECTURE 8.3.5）：
 *  1) sessionId 用派生 id，冒充原会话会被宿主当成那个对话的一轮；
 *  2) 只累加 text-delta，累加 reasoning 会把思维链拼进输出导致 JSON 解析失败；
 *  3) 自己管超时，不透传钩子的轮级 signal。
 */

/** 从会话请求头 / agent options / 配置 依次解析 provider+model。 */
export function resolveRoute(agent, config) {
  let header
  try {
    header = agent?.session?.requestHeader?.()
  } catch {
    header = undefined
  }
  const cfg = header?.config
  const provider = cfg?.provider || agent?.options?.provider || config.llmProvider || undefined
  const model = cfg?.model || agent?.options?.model || config.llmModel || undefined
  if (!provider || !model) return null
  return { provider, model }
}

/**
 * 旁挂调用（审查/合并/整理）的路由，三层依次回退：
 *   1) 配置里显式覆写的 provider+model；
 *   2) `agentDefaultModel` 的当前选择（宿主设置里的默认模型）；
 *   3) 任意活会话的 requestHeader 里的 config —— 兜底。
 *
 * 为什么必须有第 3 层：这三个模块原先各自抄了一份只有前两层的实现，
 * 结果在"用户没设默认模型、但当前会话跑在某个模型上"的常见情形下全部
 * 静默 `return null` → 审查直接返回空数组。症状是"扫描跑完了，0 条问题"，
 * 与"真的没问题"完全无法区分。路由解析是同一件事，只该有一份实现。
 */
export function resolveAuxRoute(ctx, config) {
  if (config?.llmProvider && config?.llmModel) {
    return { provider: config.llmProvider, model: config.llmModel }
  }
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
 * @param {object} deps { ctx, provider, model, system, user, sessionId, maxTokens, timeoutMs, reasoningEffort }
 */
export async function completeJson(deps) {
  const { ctx, provider, model, system, user, sessionId, maxTokens, timeoutMs, reasoningEffort, onUsage } = deps
  const llm = ctx.llm
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('llm service unavailable')
  }
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('tluo-memory llm timeout')), limit)
  let out = ''
  let usage
  let finishKind
  try {
    const request = {
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      ...(system ? { system } : {}),
      ...(typeof maxTokens === 'number' ? { maxTokens } : {}),
      ...(typeof reasoningEffort === 'string' && reasoningEffort ? { reasoningEffort } : {}),
      ...(sessionId ? { sessionId } : {}),
      purpose: 'tluo-memory',
      signal: ac.signal,
    }
    for await (const chunk of llm.stream(request)) {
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
          throw ac.signal.reason || new Error('llm aborted')
        }
      }
    }
  } finally {
    clearTimeout(timer)
  }
  if (ac.signal.aborted) throw ac.signal.reason || new Error('llm aborted')
  if (typeof onUsage === 'function' && usage) {
    try {
      onUsage(usage)
    } catch {
      /* usage callbacks never break the call */
    }
  }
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
