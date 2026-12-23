/**
 * 把一个 turn 的原始会话事件折叠成三档物料（见 ARCHITECTURE 8.3 与三模式定义）：
 *  clean = 人类消息 + 助手正文 + 工具名序列 + 报错前 N 字（不含推理块、不含工具结果全文）
 *  rough = clean + 工具参数前 800 字 + 工具结果前 2000 字
 *  full  = 推理块 + 正文 + 参数全文 + 结果全文
 * 只读原始事件（session.snapshotEvents），不读 deriveMessages（它已被 compaction 替换过）。
 */

const ERROR_RE = /\b(error|exception|traceback|failed|failure)\b|失败|报错|异常|exit code/i

/**
 * 哪些 source.kind 算"有内容的消息"。
 * 不能只认 'user'：send_message 投递是 'agent-message'，子代理交回是 'subagent-settled'，
 * 目标生成是 'goal'，人工审批答复是 'user-approval'——这些都有真实语义，按空轮丢掉等于漏记。
 * 反过来 runtime-context / skill-catalog / time-context / working-directory / tool-jobs 等是宿主注入，不算。
 */
const CONTENT_KIND_EXACT = new Set(['user', 'goal', 'user-approval', 'agent-message'])
export function isContentKind(kind) {
  if (typeof kind !== 'string' || !kind) return false
  if (CONTENT_KIND_EXACT.has(kind)) return true
  return kind.startsWith('subagent')
}

function contentBlocks(x) {
  if (!x) return []
  if (Array.isArray(x.content)) return x.content.filter(Boolean)
  if (Array.isArray(x.message?.content)) return x.message.content.filter(Boolean)
  return []
}

function textOf(msg) {
  return contentBlocks(msg)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/** 把事件数组按 turn 切块。events 必须按 seq 升序。 */
export function collectTurns(events) {
  const turns = []
  let cur = null
  for (const e of events) {
    if (e.type === 'turn/start') {
      const turn = e.data?.turn ?? e.turn ?? null
      cur = { turn, startSeq: e.seq, endSeq: null, reason: null, events: [] }
      turns.push(cur)
      continue
    }
    if (!cur) continue
    cur.events.push(e)
    if (e.type === 'turn/end') {
      cur.endSeq = e.seq
      cur.reason = e.data?.reason?.kind ?? e.data?.reason ?? null
    }
  }
  // 未收结尾的块用最后一条事件的 seq 兜底
  for (const t of turns) if (t.endSeq === null) t.endSeq = t.events.length ? t.events[t.events.length - 1].seq : t.startSeq
  return turns
}

/** 找指定 turn 号最近的块。 */
export function findTurn(turns, turn) {
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].turn === turn) return turns[i]
  return null
}

function truncate(s, n) {
  if (typeof s !== 'string') return ''
  if (s.length <= n) return s
  return s.slice(0, n) + '…[已截断 ' + (s.length - n) + ' 字]'
}

/**
 * 图片块也算"有内容"：用户只贴截图不打字是常态（实测主会话 18 轮），
 * 只认文本会把这类轮整轮判空。图片本身不进物料（没有视觉通路、且体积大），
 * 但必须留一行占位，让模型知道"这一轮人是发了一张图"。
 */
export function hasImageBlocks(msg) {
  return contentBlocks(msg).some((b) => b && b.type === 'image')
}

function imagePlaceholder(b) {
  const a = b?.attachment
  const w = a?.width
  const h = a?.height
  const name = typeof a?.name === 'string' && a.name ? a.name : ''
  const dim = w && h ? w + '×' + h + ' ' : ''
  return '【图片】' + dim + (name || b?.path || '未命名')
}

function userTexts(block) {
  const out = []
  for (const e of block.events) {
    if (e.type !== 'user/message') continue
    const kind = e.data?.source?.kind
    if (!isContentKind(kind)) continue
    const blocks = contentBlocks(e.data)
    const parts = []
    for (const b of blocks) {
      if (b && b.type === 'image') parts.push(imagePlaceholder(b))
      else if (b && b.type === 'file') parts.push('【文件】' + (b?.attachment?.name || '未命名'))
    }
    const t = textOf(e.data)
    if (t) parts.push(t)
    if (!parts.length) continue
    const body = parts.join('\n')
    // 用入口区分：标出这条是从哪个入口进来的，模型据此判断"人说的"还是"代理转达的"
    out.push(kind === 'user' ? body : '（来源 ' + kind + '）' + body)
  }
  return out
}

function assistantTexts(block) {
  const out = []
  for (const e of block.events) {
    if (e.type !== 'assistant/message') continue
    const t = textOf(e.data?.message ?? e.data)
    if (t) out.push(t)
  }
  return out
}

function toolNames(block) {
  const out = []
  for (const e of block.events) {
    if (e.type === 'tool/call' && e.data?.name) out.push(e.data.name)
  }
  return out
}

function toolResults(block) {
  const out = []
  for (const e of block.events) {
    if (e.type !== 'tool/result') continue
    const t = textOf(e.data?.message ?? e.data)
    if (t) out.push(t)
  }
  return out
}

function errorsOf(block) {
  const out = []
  for (const e of block.events) {
    if (e.type !== 'tool/result') continue
    const t = textOf(e.data?.message ?? e.data)
    if (t && ERROR_RE.test(t)) out.push(truncate(t, 300))
  }
  return out
}

/**
 * 人在工具里做的选择，是仅次于打字的人类意图信号，但它不在 user/message 里：
 *   - ask_user_question 的答案在 tool/result 的 JSON 文本 `{"answers":[{"id":..,"selected":[..]}]}`
 *   - 审批结论在 approval/decided 事件（allowed-once / rejected / cancelled）
 * 两者不进物料就等于"人明确表达过的偏好被丢掉"。这里只取结论，不取长理由。
 */
const ASK_ANSWER_RE = /"answers"\s*:\s*\[(.*)\]\s*\}?\s*$/s
const ASK_SELECTED_RE = /"selected"\s*:\s*\[([^\]]*)\]/g
const ASK_ID_RE = /"id"\s*:\s*"([^"]*)"/g

function askAnswersOf(block) {
  const out = []
  for (const e of block.events) {
    if (e.type !== 'tool/result') continue
    const t = textOf(e.data?.message ?? e.data)
    if (!t || !ASK_ANSWER_RE.test(t)) continue
    const ids = [...t.matchAll(ASK_ID_RE)].map((m) => m[1])
    const sels = [...t.matchAll(ASK_SELECTED_RE)].map((m) =>
      m[1]
        .split('","')
        .map((s) => s.replace(/^"|"$/g, '').trim())
        .filter(Boolean)
        .join('、'),
    )
    for (let i = 0; i < sels.length; i++) out.push((ids[i] || 'question') + ' → ' + sels[i])
  }
  return out
}

function approvalLinesOf(block) {
  const out = []
  const asked = new Map()
  for (const e of block.events) {
    if (e.type === 'approval/asked' && e.data?.id) asked.set(e.data.id, e.data)
  }
  for (const e of block.events) {
    if (e.type !== 'approval/decided') continue
    const outcome = typeof e.data?.outcome === 'string' ? e.data.outcome : ''
    if (!outcome || /^allowed/i.test(outcome)) continue // 放行是常态，不占位置
    const a = e.data?.id ? asked.get(e.data.id) : null
    out.push('工具 ' + (a?.toolName || '?') + ' 被 ' + outcome)
  }
  return out
}

/**
 * 「这一轮什么都没发生过」的判据：干净视图一个字都拼不出来。
 * 之所以用 buildClean 而不是再写一套条件，是因为它已经把文本、图片占位、文件占位、
 * 用户选择、审批结论、助手正文、工具名、报错全都算进去了——判据只有一份，不会漂移。
 * 注意它**只在节能模式里**当硬跳过的门槛用；默认/增强模式一律交模型判（见 ARCHITECTURE 8.3.2）。
 */
export function isEmptyTurn(block) {
  return buildClean(block).length === 0
}

/** 干净视图。 */
export function buildClean(block) {
  const parts = []
  const users = userTexts(block)
  if (users.length) parts.push('【用户】\n' + users.join('\n'))
  const picks = askAnswersOf(block)
  if (picks.length) parts.push('【用户的选择】\n' + picks.map((s) => '· ' + s).join('\n'))
  const approvals = approvalLinesOf(block)
  if (approvals.length) parts.push('【审批结论】\n' + approvals.map((s) => '· ' + s).join('\n'))
  const asst = assistantTexts(block)
  if (asst.length) parts.push('【助手】\n' + asst.join('\n'))
  const names = toolNames(block)
  if (names.length) parts.push('【工具调用顺序】' + names.join(' → '))
  const errs = errorsOf(block)
  if (errs.length) parts.push('【报错】\n' + errs.join('\n'))
  return parts.join('\n\n').trim()
}

/**
 * 加强版粗筛料：在 clean 之上补少量工具证据，但总量有上限——
 * 每轮最多 ROUGH_MAX_TOOL_CALLS 条调用参数（各 400 字）与 ROUGH_MAX_RESULTS 条结果（各 600 字）。
 * 为什么必须设上限：不设的话「每结果截 2000 字」在一轮几十个工具调用时会让 rough 变成 clean 的 6 倍，
 * 节能模式反而比默认模式更贵（实测 6.28×）。上限 12 条是"足够判这轮在干什么"的经验值。
 */
const ROUGH_MAX_TOOL_CALLS = 6
const ROUGH_MAX_RESULTS = 6
const ROUGH_ARG_CHARS = 400
const ROUGH_RESULT_CHARS = 600

export function buildRough(block) {
  const base = buildClean(block)
  const argLines = []
  for (const e of block.events) {
    if (e.type !== 'tool/call') continue
    if (argLines.length >= ROUGH_MAX_TOOL_CALLS) break
    const raw = typeof e.data?.arguments === 'string' ? e.data.arguments : JSON.stringify(e.data?.arguments ?? '')
    if (raw) argLines.push('· ' + (e.data?.name || '?') + ' ' + truncate(raw, ROUGH_ARG_CHARS))
  }
  const resLines = toolResults(block)
    .slice(0, ROUGH_MAX_RESULTS)
    .map((t) => '· ' + truncate(t, ROUGH_RESULT_CHARS))
  const tail = []
  if (argLines.length) tail.push('【工具参数（截断）】\n' + argLines.join('\n'))
  if (resLines.length) tail.push('【工具结果（截断）】\n' + resLines.join('\n'))
  return [base, ...tail].filter(Boolean).join('\n\n').trim()
}

/** 整轮原文。 */
export function buildFull(block) {
  const parts = []
  const users = userTexts(block)
  if (users.length) parts.push('【用户】\n' + users.join('\n'))
  for (const e of block.events) {
    if (e.type === 'assistant/message') {
      for (const b of contentBlocks(e.data?.message ?? e.data)) {
        if (b.type === 'reasoning' && b.text) parts.push('【推理】\n' + b.text)
        else if (b.type === 'text' && b.text) parts.push('【助手】\n' + b.text)
        else if (b.type === 'tool-call') parts.push('【调用】' + (b.name || '?') + ' ' + truncate(String(b.arguments || ''), 4000))
      }
    } else if (e.type === 'tool/call') {
      // 已被 assistant 的 tool-call 块覆盖时避免重复：仅在块缺失时补
      const hasBlock = contentBlocks(e.data?.message ?? e.data).length > 0
      if (!hasBlock && typeof e.data?.arguments === 'string') parts.push('【调用】' + (e.data.name || '?') + ' ' + e.data.arguments)
    } else if (e.type === 'tool/result') {
      const t = textOf(e.data?.message ?? e.data)
      if (t) parts.push('【结果】\n' + t)
    }
  }
  return parts.join('\n\n').trim()
}

/** 把物料按上限截断（保留头 70% + 尾 30%）。 */
export function clampMaterial(text, maxChars) {
  if (!maxChars) return text
  const limit = Math.floor(Number(maxChars))
  if (!Number.isFinite(limit) || limit <= 0) return text
  if (text.length <= limit) return text
  const note = (omitted) => '\n…[中间省略 ' + omitted + ' 字]…\n'
  // 省略标记也占用上限，不能先按上限保留头尾再额外拼上标记。
  let marker = note(text.length)
  let content = limit - marker.length
  for (let i = 0; i < 4 && content > 0; i++) {
    const next = note(text.length - content)
    const nextContent = limit - next.length
    marker = next
    if (nextContent === content) break
    content = nextContent
  }
  if (content <= 1) return text.slice(0, limit)
  const head = Math.floor(content * 0.7)
  const tail = content - head
  return text.slice(0, head) + marker + text.slice(text.length - tail)
}
