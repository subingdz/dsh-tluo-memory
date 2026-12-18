/**
 * 辅助 LLM 调用。全部走 ctx.llm.stream() 旁挂调用，不进任何 agent 的对话。
 * 三条硬规矩（见 ARCHITECTURE 8.3.5）：
 *  1) sessionId 用派生 id，冒充原会话会被宿主当成那个对话的一轮；
 *  2) 只累加 text-delta，累加 reasoning 会把思维链拼进输出导致 JSON 解析失败；
 *  3) 自己管超时，不透传钩子的轮级 signal。
 */

/**
 * 每个会调用模型的位置对应一对 Provider/Model 配置键。
 * 面板据此用 DSH 的模型目录渲染选择器；运行时按同一份清单解析路由，避免两处漂移。
 * `id` 只在这里和调用点使用，不写进配置文件。
 */
export const MODEL_ROUTE_SLOTS = [
  { id: 's1.detect', providerKey: 's1DetectProvider', modelKey: 's1DetectModel', label: '② 候选抽取' },
  { id: 's1.audit', providerKey: 's1AuditProvider', modelKey: 's1AuditModel', label: '③ 候选审核' },
  { id: 's1.verify', providerKey: 's1VerifyProvider', modelKey: 's1VerifyModel', label: '① 复核' },
  { id: 's2.idle', providerKey: 's2IdleProvider', modelKey: 's2IdleModel', label: 'S2 常驻角色 · idle（会话整理）' },
  { id: 's2.backlog', providerKey: 's2BacklogProvider', modelKey: 's2BacklogModel', label: 'S2 常驻角色 · backlog（工作区治理）' },
  { id: 's2.timer', providerKey: 's2TimerProvider', modelKey: 's2TimerModel', label: 'S2 常驻角色 · timer（全库治理）' },
  { id: 's2.scan', providerKey: 's2ScanProvider', modelKey: 's2ScanModel', label: 'S2 存量审查（scan）' },
  { id: 's2.merge', providerKey: 's2MergeProvider', modelKey: 's2MergeModel', label: 'S2 合并 / 拆分（merge）' },
  { id: 's2.tidy', providerKey: 's2TidyProvider', modelKey: 's2TidyModel', label: 'S2 元数据整理（tidy）' },
]

const MODEL_ROUTE_SLOT_BY_ID = new Map(MODEL_ROUTE_SLOTS.map((slot) => [slot.id, slot]))

/** 只有 Provider 和 Model 都填了才算有效覆写；半截配置回退默认路由，不把请求发到半空地址。 */
function pairRoute(provider, model) {
  const p = typeof provider === 'string' ? provider.trim() : ''
  const m = typeof model === 'string' ? model.trim() : ''
  return p && m ? { provider: p, model: m } : null
}

/** 取某个调用位置的显式覆写；未配置或只填了一边时返回 null。 */
export function resolveSlotRoute(config, slotId) {
  const slot = MODEL_ROUTE_SLOT_BY_ID.get(slotId)
  if (!slot) return null
  return pairRoute(config?.[slot.providerKey], config?.[slot.modelKey])
}

/**
 * S1 会话侧的路由：位置覆写 → 全局辅助模型覆写 → 当前会话 requestHeader → agent.options。
 * 显式配置优先于会话模型；留空才沿用当前会话。这样每个 ②/③/① 可以独立选模型。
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
 *   1) 当前调用位置的显式覆写（scan / merge / tidy / idle / backlog / timer）；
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
