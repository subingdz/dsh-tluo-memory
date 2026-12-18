/**
 * ⑤ 召回 · B 通道（任务线记忆）—— v3（2026-12-15 用户拍板：慢判断 + 快装配 + 主模型自己选）。
 *
 * 一份 B 消息 =「索引」+「正文」：
 * - **索引** = passive 档记忆 ∪ 本会话的 B 名单（idle 慢判断写的 `bplans` 条目 + 主模型
 *   memory_use 自己点的条目），每行是摘要 + id + 置信度标签。名单有 TTL（按写入后的
 *   `turn/start` 计数），过期自动退回：本来不是 passive 的退出索引；passive 的留在索引、
 *   只是不再进正文。
 * - **正文** = 热条目的全文。热 = 名单里未过期（名单分 > 0）或 本轮相关性高 或
 *   salience ≥ 0.85；总分 = 0.45·相关性 + 0.35·名单分 + 0.15·salience + 0.05·新鲜度
 *   （新鲜度 = exp(-距今/14 天)）。用索引装完后的剩余预算整条装全文，装不下整条跳过。
 *
 * 时机与保鲜（沿用 v2 的机制，2026-12-15 用户认可）：
 * - **每步重估**：每个 step 的 `agent/pre-step` 都重算；本轮新领到的用户消息（含 steer）
 *   优先当 query。
 * - **变了才追加**：与上下文里仍可见的最近一条本通道消息比正文（按行集合比较，忽略行序）。
 *   相同 → 不注入；不同 → 追加一条「更新版」，声明取代此前注入的那份。
 * - **丢了补回**：上一条被 compaction 摘要 / prune 遮蔽、不在上下文里 → 视为从未注入，重发完整版。
 * - **下限重发**：内容相同但距上次可见注入超过 `s2PassiveResendTurns` 轮 → 再发一份更新版，
 *   防摘要没把旧注入算进遮蔽范围时模型再也看不见（默认 20 轮，≤0 关闭）。
 * - **清空告知**：此前有可见索引、这轮候选为空 → 追加短消息声明旧索引作废。
 *
 * 范围：owner（全局）/ project 且 domainKey = 当前会话 cwd / task 且 domainKey = 当前会话 id；
 * 排除 A 常驻块已注入的（active）、已合并、已存档、invalid / stale。
 * 举旗（questioned）的带 `被质疑` 标记、不降权。
 */
import { randomUUID } from 'node:crypto'
import { scoreMemories } from '../s2/score.js'
import { isTaskSessionId } from '../s2/mid.js'
import { normalizePath } from '../s2/sources.js'

export const SOURCE_KIND = 'tluo-memory:passive'
/** 分组的固定顺序：全局 → 本项目 → 本会话。 */
const TIER = { owner: 0, project: 1, task: 2 }
const GROUP_TITLE = { owner: '全局', project: '本项目', task: '本会话' }
const BODY_TITLE = '### 正文（给全文）'
/** 热条目的相关性门槛（归一化后 0–1）与 salience 门槛。 */
const HOT_RELEVANCE = 0.3
const HOT_SALIENCE = 0.85
/** 总分权重：相关性、名单分、salience、新鲜度。 */
const W_RELEVANCE = 0.45
const W_PLAN = 0.35
const W_SALIENCE = 0.15
const W_FRESH = 0.05
/** 新鲜度半衰（指数衰减常数，天）。 */
const FRESH_DAYS = 14

const HEADER = [
  '## 任务线记忆（本会话相关 · 索引）',
  '> 这是索引，不是全文；需要细节用 memory_get(id) 取。正文条目已给全文，到期自动退回索引。',
].join('\n')
/** 内容变化后的追加版：明确声明取代此前注入的那份。 */
const HEADER_UPDATE = [
  '## 任务线记忆（本会话相关 · 索引 · 更新）',
  '> 本份取代本会话此前注入的那份；需要细节用 memory_get(id) 取。',
].join('\n')
/** 索引被清空后的告知（两行，无正文）。 */
const TOMBSTONE = [
  '## 任务线记忆（本会话相关 · 索引 · 已清空）',
  '> 本会话此前注入的任务线记忆作废：当前没有索引条目；需要历史背景请用 memory_search。',
].join('\n')
/** 头部固定两行；预算按两种头部的较长者预留。 */
const HEADER_COST = Math.max(HEADER.length, HEADER_UPDATE.length) + 1

function eventsOf(session) {
  try {
    const events = session?.snapshotEvents?.(0)
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

/** 从会话事件里取第一条用户消息的文本（无新消息时作相关性兜底）。 */
function firstUserText(session) {
  try {
    for (const e of eventsOf(session)) {
      if (e?.type !== 'user/message') continue
      if (e?.data?.source?.kind === SOURCE_KIND) continue // 本通道自己注入的不算用户提问
      const parts = e?.data?.content
      const text = (parts || [])
        .filter?.((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
      if (text) return text
    }
  } catch {
    /* 取不到就按"无相关性信息"处理 */
  }
  return ''
}

/** 本步刚领到的用户消息文本（此刻它可能还没落盘）。 */
function textOfMessages(messages) {
  try {
    const parts = []
    for (const msg of messages || []) {
      const content = msg?.content
      if (typeof content === 'string') parts.push(content)
      else if (Array.isArray(content)) {
        for (const p of content) if (p?.type === 'text' && typeof p.text === 'string') parts.push(p.text)
      }
    }
    return parts.join('\n').slice(0, 4000)
  } catch {
    return ''
  }
}

/** 在 `time` 之后发生了多少个用户回合（turn/start）。TTL 与下限重发都用它。 */
function turnsSince(events, time) {
  if (typeof time !== 'number' || !Number.isFinite(time)) return 0
  let n = 0
  for (const e of events) if (e?.type === 'turn/start' && typeof e.time === 'number' && e.time > time) n++
  return n
}

/** 一行一条：摘要 + id + 置信度标签（与 memory_search 的 lineOf 同一套标签口径）。 */
function lineOf(m) {
  const conf =
    m.confidence >= 0.8 ? '确认正确' : m.confidence >= 0.6 ? '好像正确' : m.confidence >= 0.4 ? '刚发生' : '存疑'
  const tags = [conf]
  if (m.validity === 'questioned' || m.questioned) tags.push('被质疑')
  if (m.needsReview) tags.push('待复核')
  const summary = String(m.summary || m.content || '').replace(/\s+/g, ' ').slice(0, 160)
  return `- ${summary}（id: ${m.id} · ${tags.join(' · ')}）`
}

/** 去掉固定两行头部后的正文（分组、行、块尾通知）。 */
function bodyOf(text) {
  return String(text || '').split('\n').slice(2).join('\n')
}

/** 比较口径：只看"有哪些行"，不看行的先后（排序随本轮 query 变动不算内容变化）。 */
function canonical(body) {
  return String(body || '')
    .split('\n')
    .filter((l) => l.length > 0)
    .sort()
    .join('\n')
}

/**
 * 上下文里仍然可见的、本通道最近一条消息。被 compaction 摘要 / prune 遮蔽的不算。
 * @returns `{ seq, text, time }` 或 null
 */
function lastVisibleInjection(session) {
  const events = eventsOf(session)
  if (events.length === 0) return null
  const hidden = new Set()
  const ranges = []
  for (const e of events) {
    if (e?.type !== 'compaction/summary' && e?.type !== 'compaction/prune') continue
    const d = e?.data
    if (Array.isArray(d?.shadowedSeqs)) for (const s of d.shadowedSeqs) hidden.add(s)
    const r = d?.shadowedRange
    if (r && typeof r.start === 'number' && typeof r.end === 'number') ranges.push([r.start, r.end])
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e?.type !== 'user/message') continue
    if (e?.data?.source?.kind !== SOURCE_KIND) continue
    const seq = e?.seq
    if (typeof seq === 'number') {
      if (hidden.has(seq)) continue
      if (ranges.some(([a, b]) => seq >= a && seq <= b)) continue
    }
    const parts = Array.isArray(e?.data?.content) ? e.data.content : []
    const text = parts
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
    if (text) return { seq, text, time: e?.time }
  }
  return null
}

/**
 * 建一个 B 通道索引器（纯函数式：同一库存 + 同一会话 + 同一名单 → 同一文本）。
 * @param opts.store 记忆存储（`allMemories()` / `getBPlan()`）
 * @param opts.config 插件配置（`s2PassiveBudgetTokens` / `s2PassiveMaxEntries` / `s2PassiveResendTurns`）
 */
export function makePassive({ store, config = {} } = {}) {
  function tokenBudget() {
    const n = Number(config.s2PassiveBudgetTokens)
    return Number.isFinite(n) ? n : 6000
  }
  function budgetChars() {
    return Math.max(0, Math.round(tokenBudget() * 1.7))
  }
  function maxEntries() {
    const n = Number(config.s2PassiveMaxEntries)
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 60
  }
  function resendTurns() {
    const n = Number(config.s2PassiveResendTurns)
    return Number.isFinite(n) ? n : 20
  }

  /** 本会话名单里尚未过期的条目：id → { score(取最大), sources, ... }。 */
  function alivePlan(sessionId, events) {
    const out = new Map()
    let rec
    try {
      rec = store.getBPlan?.(sessionId)
    } catch {
      rec = null
    }
    for (const it of rec?.items || []) {
      if (!it?.id) continue
      const since = turnsSince(events, it.createdAt)
      const ttl = Number.isFinite(Number(it.ttlTurns)) ? Number(it.ttlTurns) : 0
      if (since > ttl) continue
      const cur = out.get(it.id) || { score: 0, sources: [] }
      cur.score = Math.max(cur.score, Math.max(0, Math.min(1, Number(it.score) || 0)))
      cur.sources.push(it.source)
      out.set(it.id, cur)
    }
    return out
  }

  /** 本会话 B 范围内的活记忆（不论档位）。 */
  function inScope({ sessionId, cwd }) {
    const out = []
    for (const m of store.allMemories()) {
      if (m.mergedInto || m.archivedAt) continue
      if (m.validity === 'invalid' || m.validity === 'stale') continue
      if (m.recall === 'active') continue // 归 A 常驻，不重复列
      if (m.domain === 'owner') {
        out.push(m)
        continue
      }
      if (m.domain === 'project') {
        if (cwd && normalizePath(m.domainKey) === cwd) out.push(m)
        continue
      }
      if (m.domain === 'task') {
        if (String(m.domainKey || '') === sessionId) out.push(m)
        continue
      }
      // team / agent 等其它域不进 B（只服务 owner / project / task）
    }
    return out
  }

  const EMPTY = {
    sig: '',
    body: '',
    text: '',
    updateText: '',
    count: 0,
    bodies: 0,
    indexed: [],
    bodyIds: [],
    omitted: 0,
    indexOmitted: [],
    bodyOmitted: [],
  }

  function build(session, query) {
    const sessionId = String(session?.id || '')
    if (!sessionId) return EMPTY
    const budget = budgetChars()
    if (budget <= 0 || maxEntries() <= 0) return EMPTY
    const cwd = normalizePath(session?.header?.cwd || '')
    const events = eventsOf(session)
    const plan = alivePlan(sessionId, events)
    // 候选 = passive 档 ∪ 名单里未过期的（后者把任意档位的记忆临时拉进来，到期自动退出）。
    const list = inScope({ sessionId, cwd }).filter((m) => m.recall === 'passive' || plan.has(m.id))
    if (list.length === 0) return EMPTY

    // 相关性（归一化到 0–1）。
    const relevance = new Map()
    const q = query || firstUserText(session)
    if (q) {
      try {
        const scored = scoreMemories(list.map((m) => [m.id, m]), { query: q, contentMax: 0 })
        const max = scored.reduce((a, s) => Math.max(a, s.score), 0)
        if (max) for (const s of scored) relevance.set(s.id, s.score / max)
      } catch {
        /* 打分失败退化为按 salience 排序 */
      }
    }
    const rel = (m) => relevance.get(m.id) || 0
    const planScore = (m) => plan.get(m.id)?.score || 0
    const sal = (m) => Number(m.salience) || 0

    // 索引排序：分组 → 名单分 → 相关性 → salience → confidence → updatedAt → id。
    const sorted = [...list].sort(
      (a, b) =>
        (TIER[a.domain] ?? 9) - (TIER[b.domain] ?? 9) ||
        planScore(b) - planScore(a) ||
        rel(b) - rel(a) ||
        sal(b) - sal(a) ||
        (Number(b.confidence) || 0) - (Number(a.confidence) || 0) ||
        (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )

    // ① 索引：整行装填。
    const cap = maxEntries()
    const groups = { owner: [], project: [], task: [] }
    const indexed = []
    let chars = HEADER_COST
    const indexOmitted = []
    for (const m of sorted) {
      if (indexed.length >= cap) {
        indexOmitted.push(m.id)
        continue
      }
      const line = lineOf(m)
      const titleCost = groups[m.domain].length === 0 ? '### '.length + GROUP_TITLE[m.domain].length + 1 : 0
      const cost = line.length + 1 + titleCost
      if (chars + cost > budget) {
        indexOmitted.push(m.id)
        continue
      }
      groups[m.domain].push(line)
      indexed.push(m)
      chars += cost
    }
    if (indexed.length === 0) return { ...EMPTY, indexOmitted, omitted: indexOmitted.length }

    // ② 正文：热条目给全文，用剩余预算整条装填。
    const now = Date.now()
    const hotScore = (m) => {
      const updated = Number(m.updatedAt || m.createdAt) || now
      const ageDays = Math.max(0, (now - updated) / 86400000)
      const fresh = Math.exp(-ageDays / FRESH_DAYS)
      return W_RELEVANCE * rel(m) + W_PLAN * planScore(m) + W_SALIENCE * sal(m) + W_FRESH * fresh
    }
    const hot = indexed
      .filter((m) => plan.has(m.id) || rel(m) >= HOT_RELEVANCE || sal(m) >= HOT_SALIENCE)
      .sort((a, b) => hotScore(b) - hotScore(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const blocks = []
    const bodyIds = []
    const bodyOmitted = []
    let bodyChars = 0
    const remaining = budget - chars
    for (const m of hot) {
      const summary = String(m.summary || '').replace(/\s+/g, ' ').slice(0, 120)
      const content = String(m.content || '').trim()
      if (!content) continue
      const block = `#### ${m.id} · ${summary}\n${content}`
      const titleCost = blocks.length === 0 ? BODY_TITLE.length + 1 : 0
      const cost = block.length + 1 + titleCost
      if (bodyChars + cost > remaining) {
        bodyOmitted.push(m.id)
        continue
      }
      blocks.push(block)
      bodyIds.push(m.id)
      bodyChars += cost
    }

    const parts = []
    for (const d of ['owner', 'project', 'task']) {
      if (groups[d].length === 0) continue
      parts.push(`### ${GROUP_TITLE[d]}`, ...groups[d])
    }
    if (blocks.length > 0) parts.push(BODY_TITLE, ...blocks)
    const omitted = [...indexOmitted, ...bodyOmitted]
    if (omitted.length > 0) {
      const notice = `（任务线记忆预算 ${Math.round(tokenBudget())} token ≈ ${budget} 字符，索引 ${indexed.length} 条，正文 ${bodyIds.length} 条，省略 ${omitted.length} 条：${omitted.slice(0, 12).join(', ')}${omitted.length > 12 ? '…' : ''}）`.slice(
        0,
        200,
      )
      parts.push(notice)
    }
    const body = parts.join('\n')
    const sig = list
      .map(
        (m) =>
          `${m.id}:${m.version ?? ''}:${m.recall}:${m.validity}:${m.questioned ? 1 : 0}:${m.salience ?? ''}:${planScore(m)}:${m.updatedAt ?? ''}:${(m.summary || '').length}`,
      )
      .sort()
      .join('|')
    return {
      sig,
      body,
      text: `${HEADER}\n${body}`,
      updateText: `${HEADER_UPDATE}\n${body}`,
      count: indexed.length,
      bodies: bodyIds.length,
      indexed: indexed.map((m) => m.id),
      bodyIds,
      omitted: omitted.length,
      indexOmitted,
      bodyOmitted,
    }
  }

  return {
    /** 给一个会话的 B 通道文本（没有索引条目时为空串）。 */
    text(session, query) {
      return build(session, query).text
    },
    /** 只读视图：给测试和排查用。 */
    preview(session, query) {
      return build(session, query)
    },
    budgetChars,
    maxEntries,
    resendTurns,
  }
}

/**
 * 决定这一步要额外注入哪些消息（B 通道）。
 *
 * 每步都重估：本轮 query 变了、S2 改了档位、名单过没过期、上一条被 compaction 遮蔽，
 * 都可能产出新消息；内容与仍可见的最近一条一致时返回 `[]`（除非到了下限重发轮数）。
 * @param opts.session 当前会话
 * @param opts.index makePassive() 的返回值
 * @param opts.query 本轮新领到的用户消息文本（用于相关性排序；空则回退首条用户消息）
 * @param opts.onInject 可选回调：真的注入了索引条目时调用 `{session, ids}`（⑥ 曝光事实埋点）
 * @returns 追加到该步的 messages；不该注入时为 `[]`
 */
export function collectPassive({ session, index, query, onInject } = {}) {
  if (!index || !session?.id) return []
  if (isTaskSessionId(session.id)) return []
  const header = session.header
  if (header?.origin === 'subagent') return []
  if (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0) return []

  const built = index.preview(session, query)
  const nextState = canonical(built.body)
  const prev = lastVisibleInjection(session)
  const prevState = prev ? canonical(bodyOf(prev.text)) : null

  let text
  let injectedIds = []
  if (prevState !== null && prevState === nextState) {
    // 上下文里那份与现在该给的完全一致：通常不追加；但距上次可见注入已过下限轮数时重发更新版。
    if (!nextState) return []
    const resend = typeof index.resendTurns === 'function' ? index.resendTurns() : 0
    if (!(resend > 0) || turnsSince(eventsOf(session), prev.time) < resend) return []
    text = built.updateText
    injectedIds = built.indexed
  } else if (!nextState) {
    // 现在没有条目：从没注入过就不发；此前有可见索引才发"已清空"告知。
    if (prevState === null) return []
    text = TOMBSTONE
  } else {
    // prevState 为空串表示上一条可见的是"已清空"告知：没有可取代的索引，按新索引重发。
    text = prevState ? built.updateText : built.text
    injectedIds = built.indexed
  }
  if (injectedIds.length) {
    try {
      onInject?.({ session, ids: injectedIds })
    } catch {
      /* 曝光记录失败不影响注入 */
    }
  }
  return [
    {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: SOURCE_KIND, text }] },
    },
  ]
}

/**
 * 把 B 通道挂到 `agent/pre-step`：每个 step 都重估一次——有变化就追加一条带 source 的
 * user 消息（首次为完整版，之后为更新版 / 已清空告知）；无变化、不在时机时原样放行。
 */
export function registerPassive(ctx, { store, config } = {}) {
  const index = makePassive({ store, config })
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    // 只在「本回合第一次 pre-step 且没有任何消息」时视为无步回合（DSH 不会为此发模型请求）。
    // step>1 的后续步骤 decision.messages 天然为空（新领到的用户消息只出现在 step 1），必须继续重估。
    if (payload?.step === 1 && (!Array.isArray(decision.messages) || decision.messages.length === 0)) return decision
    const query = textOfMessages(payload?.messages)
    const extra = collectPassive({
      session: payload?.agent?.session,
      index,
      query,
      onInject: ({ session, ids }) => {
        try {
          Promise.resolve(store?.recordExposure?.(session.id, ids)).catch(() => {})
        } catch {
          /* ignore */
        }
      },
    })
    if (!extra.length) return decision
    return { ...decision, messages: [...decision.messages, ...extra] }
  })
  return index
}
