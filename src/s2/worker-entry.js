/**
 * 纯 Node 模型请求子进程。
 *
 * 不加载 DSH、插件或任何第三方压缩器：stdin 只收一次结构化请求，向模型发
 * OpenAI 兼容的普通（非流式）chat/completions，stdout 只回一行结果 JSON。
 * 密钥由父进程通过环境变量传入，不接受命令行参数，也不写入任何日志。
 */
function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (c) => chunks.push(c))
    process.stdin.on('end', () => resolve(chunks.join('')))
    process.stdin.on('error', reject)
  })
}

function send(value) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

function toolCallsOf(message) {
  const out = []
  for (const tc of message?.tool_calls || []) {
    const fn = tc?.function || {}
    out.push({
      id: String(tc?.id || `call_${out.length + 1}`),
      type: 'function',
      function: {
        name: String(fn.name || ''),
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      },
    })
  }
  return out
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0)
  const prompt = n(u.prompt_tokens ?? u.input_tokens)
  const completion = n(u.completion_tokens ?? u.output_tokens)
  const cacheRead = n(
    u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens,
  )
  const cacheWrite = n(u.prompt_tokens_details?.cache_write_tokens ?? u.cache_creation_input_tokens)
  const explicit = n(u.total_tokens)
  const total = explicit || prompt + completion
  if (!total && !prompt && !completion) return null
  // DSH 的 inputTokens 是不含缓存读的净输入；总额仍为 prompt + completion。
  const inputTokens = Math.max(0, prompt - cacheRead - cacheWrite)
  return {
    inputTokens,
    outputTokens: completion,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: Math.max(total, inputTokens + completion + cacheRead + cacheWrite),
  }
}

function parseBody(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) throw new Error('empty response body')
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  // 某些网关即使 stream:false 也回 SSE；按 delta 聚合正文与工具调用。
  let sawChunk = false
  let content = ''
  let finishReason = null
  let usage = null
  const calls = new Map()
  for (const raw of trimmed.split(/\r?\n/)) {
    if (!raw.startsWith('data:')) continue
    const payload = raw.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    const chunk = JSON.parse(payload)
    sawChunk = true
    if (chunk.usage) usage = chunk.usage
    const choice = chunk.choices?.[0] || {}
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta || choice.message || {}
    if (typeof delta.content === 'string') content += delta.content
    for (const tc of delta.tool_calls || []) {
      const key = Number.isInteger(tc.index) ? tc.index : tc.id || calls.size
      const prior = calls.get(key) || { id: '', type: 'function', function: { name: '', arguments: '' } }
      if (tc.id) prior.id = String(tc.id)
      const fn = tc.function || {}
      if (fn.name) prior.function.name = String(prior.function.name || fn.name)
      if (typeof fn.arguments === 'string') prior.function.arguments = String(prior.function.arguments || '') + fn.arguments
      else if (fn.arguments != null) prior.function.arguments = JSON.stringify(fn.arguments)
      calls.set(key, prior)
    }
  }
  if (!sawChunk) throw new Error('response was neither JSON nor SSE')
  const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc)
  return {
    choices: [{
      message: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: finishReason,
    }],
    ...(usage ? { usage } : {}),
  }
}

async function main() {
  const input = JSON.parse(await readStdin())
  const base = String(input.baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('worker baseUrl must start with http:// or https://')
  const keyEnv = String(input.apiKeyEnv || '')
  const apiKey = keyEnv ? String(process.env[keyEnv] || '') : ''
  if (!apiKey) throw new Error(`worker API key env is missing: ${keyEnv}`)
  const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions'
  const body = {
    model: input.model,
    messages: input.messages,
    tools: input.tools,
    stream: false,
  }
  if (input.maxOutput > 0) body.max_tokens = input.maxOutput
  if (input.reasoningEffort) body.reasoning_effort = input.reasoningEffort
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: input.timeoutMs > 0 ? AbortSignal.timeout(input.timeoutMs) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = parseBody(text)
  } catch (err) {
    if (!res.ok) throw new Error(`model HTTP ${res.status}: ${text.slice(0, 300)}`)
    throw err
  }
  if (!res.ok || json?.error) {
    const message = json?.error?.message || text.slice(0, 300) || `HTTP ${res.status}`
    throw new Error(`model HTTP ${res.status}: ${String(message).slice(0, 400)}`)
  }
  const choice = json.choices?.[0] || {}
  const message = choice.message || {}
  let content = message.content
  if (Array.isArray(content)) content = content.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('')
  send({
    type: 'result',
    content: typeof content === 'string' ? content : '',
    toolCalls: toolCallsOf(message),
    finishReason: choice.finish_reason || null,
    usage: normalizeUsage(json.usage),
  })
}

main().catch((err) => {
  send({ type: 'error', message: String(err?.message || err).slice(0, 800) })
  process.exitCode = 1
})
