/**
 * ⑤ 召回 · 常驻块（active 档位）——R2 装填 + R3 会话相关性。
 *
 * 为什么要有它：主对话每轮都要"知道"全局约定与用户偏好，靠模型自己想起来不可靠。
 * 常驻块就是把这批记忆钉进 system prompt；但要守三条硬约束：
 *
 *   1. **顺序确定性**：同一份库存 → 同一段文本 → 同一 KV 前缀，绝不每轮重排；
 *   2. **整条装填**：超预算时整条不进，绝不截半条（半条规则比没有更危险）；
 *   3. **显式超限**：块尾写明预算与省略了哪些 id，不静默丢。
 *
 * R3 相关性只在**会话开始**算一次（用该会话第一条用户消息），之后冻结；
 * 数据变化（salience / 档位 / 版本）才允许重建——由缓存签名判断。
 */
import { scoreMemories } from '../s2/score.js'
import { isTaskSessionId } from '../s2/mid.js'
import { resolvePinned, pinLine } from '../pinned.js'

/** 常驻只放 owner 与 project；task 变化太快，走 C 通道或工具。 */
const TIER = { owner: 0, project: 1 }

/** 从会话事件里取第一条用户消息的文本。 */
function firstUserText(session) {
  try {
    const events = session?.snapshotEvents?.(0) || []
    for (const e of events) {
      if (e?.type !== 'user/message') continue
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

export function makeResident({ store, config = {} }) {
  /** sessionId → { sig, text }：同一库存不重建，保证前缀稳定。 */
  const cache = new Map()

  function budgetChars() {
    const tokens = Number(config.s2ResidentBudgetTokens) || 10000
    return Math.max(0, Math.round(tokens * 1.7))
  }

  function candidates() {
    const out = []
    for (const m of store.allMemories()) {
      if (m.mergedInto || m.archivedAt) continue
      if (m.validity === 'invalid') continue
      if (!TIER[m.domain] && m.domain !== 'owner') continue
      if (m.recall !== 'active') continue
      out.push(m)
    }
    return out
  }

  /** R3：会话首条用户消息 × 记忆的打分，归一化到 0–1；没有消息就全 0。 */
  function relevance(session, list) {
    const text = firstUserText(session)
    if (!text) return new Map()
    const scored = scoreMemories(list.map((m) => [m.id, m]), { query: text, contentMax: 0 })
    const max = scored.reduce((a, s) => Math.max(a, s.score), 0)
    if (!max) return new Map()
    return new Map(scored.map((s) => [s.id, s.score / max]))
  }

  function signature(list, pins) {
    const memPart = list.map((m) => `m:${m.id}:${m.version}:${m.recall}:${m.salience}`)
    const pinPart = pins.map((p) => `p:${p.id}:${p.updatedAt}`)
    return [...memPart, ...pinPart].sort().join('|')
  }

  function build(session) {
    const list = candidates()
    const rel = relevance(session, list)
    const pins = resolvePinned(store, {
      sessionId: session?.id || '',
      cwd: session?.header?.cwd || '',
    })
    const sorted = [...list].sort(
      (a, b) =>
        (TIER[a.domain] ?? 9) - (TIER[b.domain] ?? 9) ||
        (rel.get(b.id) || 0) - (rel.get(a.id) || 0) ||
        (Number(b.salience) || 0) - (Number(a.salience) || 0) ||
        (Number(b.confidence) || 0) - (Number(a.confidence) || 0) ||
        (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )

    const budget = budgetChars()
    const used = []
    const exposed = []
    const omitted = []
    let chars = 0

    // ⑥ pinned：owner 在设置面板**显式置顶**的人工文本（普通人工记忆不在这里，见 manual.js），常驻层预算优先级最高——
    // 先逐条整行装填，装不下的进 omitted；之后 active 记忆只能用剩下的预算。
    for (const pin of pins) {
      const line = pinLine(pin)
      const cost = line.length + 1
      if (chars + cost > budget) {
        omitted.push(pin.id)
        continue
      }
      used.push(line)
      chars += cost
    }

    for (const m of sorted) {
      const line = `- [${m.domain}] ${String(m.summary || m.content || '').replace(/\s+/g, ' ').slice(0, 160)}（id: ${m.id}）`
      const cost = line.length + 1
      // 整条装填：装不下就跳过这条继续看后面的，但**不回头补位**——保序。
      if (chars + cost > budget) {
        omitted.push(m.id)
        continue
      }
      used.push(line)
      exposed.push(m.id)
      chars += cost
    }

    if (used.length === 0 && omitted.length === 0) return { sig: '', text: '', exposed: [] }
    const notice = omitted.length
      ? `（常驻记忆预算 ${Number(config.s2ResidentBudgetTokens) || 10000} token ≈ ${budget} 字符，本次省略 ${omitted.length} 条：${omitted.slice(0, 12).join(', ')}${omitted.length > 12 ? '…' : ''}）`.slice(
          0,
          200,
        )
      : ''
    const text = ['## 长期记忆（常驻）', ...used, ...(notice ? [notice] : [])].join('\n')
    return { sig: signature(list, pins), text, exposed }
  }

  /** 注入了常驻块就记曝光事实（fire-and-forget；子代理不记）。 */
  function recordExposure(session, exposed) {
    if (!session?.id || !exposed?.length) return
    if (session.header?.origin === 'subagent' || Number(session.header?.delegationDepth) > 0) return
    try {
      Promise.resolve(store.recordExposure?.(session.id, exposed)).catch(() => {})
    } catch {
      /* 反馈记录失败不影响注入 */
    }
  }

  return {
    /**
     * 给一个会话的常驻块文本。非用户会话（整理 agent）返回空串。
     * @param session DSH Session；缺省返回空串
     */
    text(session) {
      if (!session?.id || isTaskSessionId(session.id)) return ''
      const built = build(session)
      recordExposure(session, built.exposed)
      const prev = cache.get(session.id)
      if (prev && prev.sig === built.sig) return prev.text
      cache.set(session.id, built)
      return built.text
    },
    /** 数据变化后让某个会话（或全部）下次重新生成。 */
    invalidate(sessionId) {
      if (sessionId) cache.delete(sessionId)
      else cache.clear()
    },
    /** 只读视图：给测试和排查用。 */
    preview(session) {
      return build(session)
    },
  }
}
