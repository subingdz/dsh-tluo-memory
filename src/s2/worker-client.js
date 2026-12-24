/**
 * 父进程侧的最小模型请求客户端：每次请求起一个纯 Node 子进程，stdin 交请求，
 * stdout 收一行结果，取消时显式 kill。这里从不启动 DSH，也不加载宿主插件。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CHILD_ENTRY = fileURLToPath(new URL('./worker-entry.js', import.meta.url))

/** 把模型工具规格（参数为字段表）转成 OpenAI function tools。 */
export function workerToolDefs(specs) {
  function convert(node) {
    if (!node || typeof node !== 'object') return {}
    const out = {}
    for (const [k, v] of Object.entries(node)) {
      if (k === 'required') continue
      if (k === 'properties' && v && typeof v === 'object') {
        const props = {}
        for (const [name, field] of Object.entries(v)) props[name] = convert(field)
        out.properties = props
      } else if (k === 'items' && v && typeof v === 'object') {
        out.items = convert(v)
      } else if (k === 'additionalProperties' && v && typeof v === 'object') {
        out.additionalProperties = convert(v)
      } else if (k === 'enum' && Array.isArray(v)) {
        out.enum = v.filter((x) => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean')
      } else {
        out[k] = v
      }
    }
    return out
  }
  return specs.map((spec) => {
    const raw = spec.parameters && typeof spec.parameters === 'object' ? spec.parameters : {}
    const properties = {}
    const required = []
    for (const [name, field] of Object.entries(raw)) {
      properties[name] = convert(field)
      if (field?.required) required.push(name)
    }
    const parameters = { type: 'object', properties }
    if (required.length) parameters.required = required
    return {
      type: 'function',
      function: {
        name: spec.name,
        description: spec.description || '',
        parameters,
      },
    }
  })
}

/**
 * 发一次模型请求。`payload` 包含 baseUrl/apiKeyEnv/model/messages/tools/maxOutput。
 * 结果要么是 `{content, toolCalls, finishReason, usage}`，要么抛错；取消杀子进程。
 */
export function requestWorkerModel(payload, { signal, childEntry = CHILD_ENTRY } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('aborted'))
      return
    }
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    // 子进程不继承会注入宿主钩子的 Node 选项；模型密钥环境变量保留。
    delete env.NODE_OPTIONS
    const child = spawn(process.execPath, [childEntry], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    })
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (err, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      if (err) reject(err)
      else resolve(value)
    }
    const kill = () => {
      try { child.kill() } catch { /* already gone */ }
    }
    const onAbort = () => {
      kill()
      finish(signal?.reason || new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    child.on('error', (err) => finish(new Error(`worker spawn failed: ${err.message}`)))
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += String(chunk)
    })
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.length > 2_000_000) {
        kill()
        finish(new Error('worker response exceeded 2 MB'))
      }
    })
    child.on('close', (code) => {
      if (settled) return
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      let msg = null
      for (const line of lines) {
        if (!line.startsWith('{')) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed?.type === 'result' || parsed?.type === 'error') msg = parsed
        } catch { /* ignore non-protocol output */ }
      }
      if (msg?.type === 'error') {
        finish(new Error(`worker model error: ${msg.message}`))
        return
      }
      if (code !== 0 || !msg) {
        finish(new Error(`worker exited (${code}) without a model result${stderr.trim() ? ': ' + stderr.trim().slice(0, 300) : ''}`))
        return
      }
      finish(null, msg)
    })
    try {
      child.stdin.on('error', () => { /* close races are reported through close */ })
      child.stdin.end(JSON.stringify(payload))
    } catch (err) {
      kill()
      finish(err)
    }
  })
}
