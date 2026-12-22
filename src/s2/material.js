import { Store } from '../store.js'
import { readSessionEvents, normalizePath } from './sources.js'
import { buildClean, buildFull, clampMaterial, collectTurns } from '../util/session-material.js'
import { resolvePinned, pinLine } from '../pinned.js'
import { aggregateFeedbackStats, usageOf, round4 } from '../reinforce.js'

/**
 * 阅读材料的组装。
 *
 * 三个角色读什么，只由这里决定：
 * - idle：本会话候选料（摘要 + 指针）+ 记忆库。**固定**，不看 `config.mode`。
 * - backlog / timer：跟 `config.mode` 走
 *     eco      → 候选料（摘要 + 指针）+ 记忆库
 *     default  → buildClean + 记忆库
 *     enhance  → 每 N 轮汇一次 buildFull、其余 buildClean，再 + 记忆库
 *
 * "指针"指候选记录里的 sessionId / turn / seqStart–seqEnd：agent 需要原文时
 * 用 `memory_source` 按指针去取，而不是把原文整段塞进来。
 */

const MODE_LABEL = { eco: '经济模式', default: '默认模式', enhance: '增强模式' }

/** nullish 感知的数值配置解析：显式 0 保留为 0，缺失/空串/非数才用默认值。 */
export function numberSetting(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export function normalizeMode(mode) {
  return mode === 'eco' || mode === 'enhance' ? mode : 'default'
}

/** 记忆库摘要：每条一行，正文截断，按最近更新排。 */
export function libraryBlock(store, { limit = 400, contentChars = 160 } = {}) {
  const all = store.allMemories().filter((m) => !m.archivedAt)
  all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  const shown = all.slice(0, limit)
  const lines = ['## 记忆库（共 ' + all.length + ' 条，按最近更新排序）']
  for (const m of shown) {
    const body = String(m.content || '').replace(/\s+/g, ' ').slice(0, contentChars)
    lines.push('- ' + m.id + ' ' + Store.recallLine({ ...m, content: body }))
  }
  if (all.length > shown.length) lines.push('- …还有 ' + (all.length - shown.length) + ' 条未列出')
  return lines.join('\n')
}

/** 某会话的候选料：摘要 + 指针 + 当前 stage。 */
export function candidatesBlock(store, sessionId, { limit = 60 } = {}) {
  const list = store.candidatesOfSession(sessionId).slice(0, limit)
  const head = '## 会话候选料 ' + sessionId + '（' + list.length + ' 条）'
  if (!list.length) return head + '\n（这个会话还没有候选料）'
  const lines = [head]
  for (const c of list) {
    lines.push(
      '- ' + c.id + ' · 第 ' + c.turn + ' 轮（seq ' + c.seqStart + '–' + c.seqEnd + '）· stage=' + c.stage +
        ' · ' + (c.topic || ''),
    )
    if (c.summary) lines.push('  摘要：' + c.summary)
    if (c.skipReason) lines.push('  跳过原因：' + c.skipReason)
    lines.push('  指针：session=' + c.sessionId + ' turn=' + c.turn + ' seq=' + c.seqStart + '–' + c.seqEnd)
  }
  return lines.join('\n')
}

/**
 * ⑥ pinned 人工置顶文本：让 S2 整理 agent 知道常驻层已被哪些 owner 人工记忆先占，
 * 标 active / passive 时不要重复、也别把预算算满。只读，S2 没有写 pinned 的工具。
 */
export function pinnedBlock(store, config, { role, sessionId = '', cwd = '' } = {}) {
  const all = typeof store?.listPins === 'function' ? store.listPins() : []
  if (!all.length) return ''
  const roleId = typeof role === 'string' ? role : role?.id
  let pins
  if (roleId === 'idle') pins = resolvePinned(store, { sessionId, cwd })
  else if (roleId === 'backlog') pins = resolvePinned(store, { sessionId: '', cwd })
  else pins = resolvePinned(store, { sessionId: '', cwd: '' })

  // 显式 0 是合法配置（不留常驻预算），不能被 `||` 当成未设置回落 10000。
  const tokens = numberSetting(config?.s2ResidentBudgetTokens, 10000)
  const budget = Math.max(0, Math.round(tokens * 1.7))
  const lines = ['## 常驻层 pinned 人工记忆（最高优先；owner 在设置面板管理，S2 只读不写）']
  let used = 0
  for (const p of pins) {
    const line = pinLine(p)
    const cost = line.length + 1
    used += cost
    lines.push(`${line}（id: ${p.id}；占 ${cost} 字符）`)
  }
  if (!pins.length) lines.push('（本范围没有生效的 pinned 文本）')
  lines.push(
    `常驻层预算 ${tokens} token ≈ ${budget} 字符；本范围适用 pinned ${pins.length} 条，按常驻块逐行先装填占 ${used} 字符，剩 ${Math.max(0, budget - used)} 字符留给 active 记忆。`,
  )
  if (roleId === 'timer') {
    const ws = all.filter((p) => p.scope === 'workspace').length
    const sess = all.filter((p) => p.scope === 'session').length
    if (ws || sess) lines.push(`（另有工作区级 ${ws} 条、会话级 ${sess} 条 pinned，只在对应会话的常驻层生效，不在本次全库视图内。）`)
  }
  lines.push('提醒：pinned 先占常驻预算，被它挤掉的 active 记忆额度相应减少；pinned 已写明的规则不要重复标 active。')
  return lines.join('\n')
}

function usefulnessAnchor(score) {
  if (score >= 0.9) return '关键'
  if (score >= 0.6) return '帮上忙'
  if (score >= 0.4) return '有些助力'
  if (score >= 0.2) return '没帮上忙'
  return '反作用'
}

/**
 * ⑥ 本会话使用事实：程序自动记录的 exposed / read / picked 汇总 + 已有 judged 判定。
 * 只读材料，供 idle 判「这一次有没有帮上忙」。无表或本会话无记录时也给出标题行（明确"没有"）。
 */
export function usageBlock(store, sessionId, { limit = 80 } = {}) {
  const head = '## 本会话使用事实（⑥ 程序记录；判「这一次有没有帮上忙」的依据）'
  const rows = typeof store?.feedback?.entries === 'function' ? store.feedback.entries() : []
  const byId = new Map()
  for (const [, e] of rows) {
    if (!e || e.sessionId !== sessionId) continue
    let u = byId.get(e.memoryId)
    if (!u) {
      u = { memoryId: e.memoryId, exposed: 0, read: 0, picked: 0, judged: 0, judgments: [], lastAt: 0 }
      byId.set(e.memoryId, u)
    }
    const n = Number(e.count) > 0 ? Number(e.count) : 1
    if (e.kind === 'exposed') u.exposed += n
    else if (e.kind === 'read') u.read += n
    else if (e.kind === 'picked') u.picked += n
    else if (e.kind === 'judged') {
      u.judged += 1
      u.judgments.push(e)
    }
    u.lastAt = Math.max(u.lastAt, Number(e.updatedAt || e.createdAt) || 0)
  }
  if (!byId.size) return `${head}\n（本会话没有程序记录的使用事实：没有曝光、检索命中、点名或反馈判定。）`
  const list = [...byId.values()].sort((a, b) => b.lastAt - a.lastAt || String(a.memoryId).localeCompare(String(b.memoryId)))
  const lines = [head]
  for (const u of list.slice(0, limit)) {
    const mem = store.memories.get(u.memoryId)
    const title = mem ? String(mem.summary || mem.content || '').replace(/\s+/g, ' ').slice(0, 70) : '（记忆已不存在或已合并）'
    lines.push(
      `- ${u.memoryId} 「${title}」 · 曝光 ${u.exposed} · 检索命中 ${u.read} · 点名正文 ${u.picked}` +
        (u.judged ? ` · 已判定 ${u.judged} 次` : ''),
    )
    if (u.judgments.length) {
      const last = [...u.judgments].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0]
      const score =
        typeof last.score === 'number' && Number.isFinite(last.score)
          ? `${last.score}（${usefulnessAnchor(last.score)}）`
          : '判断不了'
      lines.push(`  最近判定：${score}${last.note ? ' · 依据：' + last.note : ''}${last.source ? ' · 来源：' + last.source : ''}`)
    }
  }
  if (list.length > limit) lines.push(`（还有 ${list.length - limit} 条未列出）`)
  return lines.join('\n')
}

/**
 * ⑦ 强化复核参考：给 timer（全库）/ backlog（本工作区 project 域）复核时看的
 * 终身证据（feedbackstats + 活跃 feedback），含正/负向判定、均值/最低分、使用量 U、
 * 当前 salience/confidence/recall/validity/questioned/未结 findings、⑦ 已折算台账。
 * 只读材料；复核判断由提示词引导，模型可用 memory_update / memory_question /
 * memory_confirm 调整或摘旗。没有记录也返回标题行（明确“暂无”）。
 */
export function reinforceReviewBlock(store, { role, cwd = '', limit = 30 } = {}) {
  const roleId = typeof role === 'string' ? role : role?.id
  if (roleId !== 'timer' && roleId !== 'backlog') return ''
  if (roleId === 'backlog' && !String(cwd || '').trim()) return ''
  const head = '## 强化复核参考（⑦；程序已按反馈自动折算，复核可再改）'
  const legend =
    '规则：judged 非空分 score≥0.5 记正向（每次 salience +0.05×score）；score<0.5 记负向（每次 −0.05×(1−score)）；' +
    '上下限 0.95 / 0.05。自动举旗：出现 score=0（反作用），或负向判定≥2 次且均值≤0.3 → 仅挂 questioned（不改 validity）。' +
    '自动晋升：正向判定≥2、U=read+2×picked≥3、salience≥0.55 → 只做 unlisted→passive。' +
    '被举旗的条目暂缓正向加分与自动晋升、摘旗后补，负向扣分照常。'
  const stats = aggregateFeedbackStats(store)
  const findings = typeof store.openFindings === 'function' ? store.openFindings() : []
  const findingCount = new Map()
  for (const f of findings) {
    for (const id of f.memoryIds || []) findingCount.set(id, (findingCount.get(id) || 0) + 1)
  }
  const cwdNorm = normalizePath(cwd || '')
  const rows = []
  for (const s of stats.values()) {
    const usage = usageOf(s)
    if (!(s.judged > 0) && usage < 3) continue
    const m = store.memories?.get?.(s.memoryId) || store.getMemory?.(s.memoryId)
    if (!m) continue
    if (m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale') continue
    if (roleId === 'backlog') {
      if (m.domain !== 'project' || !cwdNorm || normalizePath(m.domainKey || '') !== cwdNorm) continue
    }
    rows.push({ s, m, usage })
  }
  // 负向优先（风险最高），其次正向积分、使用量、判定次数；同分按 id 稳定。
  rows.sort((a, b) => {
    const r = (x) => (x.s.negativeCount > 0 ? 1 : 0)
    return (
      r(b) - r(a) ||
      (b.s.negativeCount || 0) - (a.s.negativeCount || 0) ||
      (b.s.positiveCredit || 0) - (a.s.positiveCredit || 0) ||
      b.usage - a.usage ||
      (b.s.judged || 0) - (a.s.judged || 0) ||
      String(a.s.memoryId).localeCompare(String(b.s.memoryId))
    )
  })
  const lines = [head, legend]
  if (!rows.length) {
    lines.push('（暂无带 judged 判定或使用量 U≥3 的记忆）')
    return lines.join('\n')
  }
  for (const { s, m, usage } of rows.slice(0, limit)) {
    const title = String(m.summary || m.content || '').replace(/\s+/g, ' ').slice(0, 60)
    const parts = []
    parts.push(`判 ${s.judged} 次（正 ${s.positiveCount} / 负 ${s.negativeCount} / 判断不了 ${s.unknown}）`)
    if (s.negativeCount) {
      const avgNeg = round4(s.negativeScoreSum / s.negativeCount)
      parts.push(`负向均值 ${avgNeg}${typeof s.minScore === 'number' ? ' · 最低 ' + s.minScore : ''}`)
    }
    parts.push(
      s.usefulnessCount > 0 ? `非空均值 ${round4(s.usefulnessSum / s.usefulnessCount)}` : '非空均值 —',
    )
    parts.push(`U=${usage}（曝光 ${s.exposed} / 读 ${s.read} / 点名 ${s.picked}）`)
    parts.push(
      `salience ${m.salience} · confidence ${m.confidence} · recall ${m.recall || 'unlisted'} · validity ${m.validity}` +
        (m.questioned ? ` · 被质疑（${m.questionedBy || '—'}）` : ''),
    )
    const fcount = findingCount.get(s.memoryId) || 0
    if (fcount) parts.push(`未结 findings ${fcount}`)
    if (typeof store.getReinforce === 'function') {
      const lg = store.getReinforce(s.memoryId)
      if (lg.lastAppliedAt) {
        parts.push(`⑦已折算 正 ${round4(lg.positiveApplied)} / 负 ${round4(lg.negativeApplied)}（上次Δ ${lg.lastDelta}）`)
      }
    }
    lines.push(`- ${s.memoryId} 「${title}」 · ${parts.join(' · ')}`)
  }
  if (rows.length > limit) lines.push(`（还有 ${rows.length - limit} 条未列出）`)
  return lines.join('\n')
}

/** 本会话最近几轮的干净对话（截到 maxChars），给 idle 判反馈时当上下文证据。 */
export async function recentDialogueBlock(ctx, sessionId, { turns = 4, maxChars = 6000 } = {}) {
  try {
    const { events } = await readSessionEvents(ctx, sessionId)
    const list = collectTurns(events)
      .filter((t) => t.turn)
      .slice(-turns)
    const parts = []
    for (const t of list) {
      const body = buildClean(t)
      if (!body) continue
      parts.push(`—— 第 ${t.turn} 轮 ——\n${body}`)
    }
    if (!parts.length) return ''
    return clampMaterial('## 本会话最近对话\n' + parts.join('\n\n'), maxChars)
  } catch {
    return ''
  }
}

/** 一个会话的正文材料，按模式挑。 */
export async function sessionMaterial({ ctx, config, sessionId, mode, maxChars }) {
  const m = normalizeMode(mode)
  if (m === 'eco') return '（经济模式：正文不展开，只有候选料里的摘要与指针）'

  const { events } = await readSessionEvents(ctx, sessionId)
  const turns = collectTurns(events).filter((t) => t.turn)
  // 0 explicitly turns the intermittent full view off (README/config contract);
  // otherwise keep at least every 2 turns and fall back to 50 when unset/invalid.
  const every = Number(config.s2FullViewEvery) === 0 ? 0 : Math.max(2, Number(config.s2FullViewEvery) || 50)
  const parts = []
  for (const t of turns) {
    const useFull = m === 'enhance' && every > 0 && t.turn % every === 0
    const body = useFull ? buildFull(t) : buildClean(t)
    if (!body) continue
    parts.push('—— 第 ' + t.turn + ' 轮（seq ' + t.startSeq + '–' + t.endSeq + (useFull ? '，原文' : '') + '）——\n' + body)
  }
  const text = parts.join('\n\n')
  return text ? clampMaterial(text, maxChars) : '（这个会话没有可读的对话内容）'
}

/**
 * 组装一次任务的全部材料。`task.sessionIds` 是本次要读的会话，
 * 由触发端算好（timer 的游标在触发端推进，避免跑的过程中范围漂移）。
 */
export async function buildMaterial({ ctx, store, config, role, task, progress, limits = null }) {
  const mode = normalizeMode(config.mode)
  // Scheduler may pass a smaller, request-local budget derived from the model's
  // actual context window. It overrides the static character defaults only for
  // this build; records that do not fit stay unconsumed for the next run.
  const perSession = Math.max(400, Number(limits?.perSessionChars) || Math.max(2000, numberSetting(config.s2MaterialPerSessionChars, 20000)))
  const totalMax = Math.max(600, Number(limits?.totalChars) || Math.max(4000, numberSetting(config.s2MaterialMaxChars, 90000)))
  const libraryLimit = Math.max(0, Math.floor(limits?.libraryLimit ?? numberSetting(config.s2LibraryMaxLines, 400)))
  const libraryText = libraryBlock(store, { limit: libraryLimit })
  // 先给记忆库和溢出提示留出预算，再装会话。否则先标了 consumed、最后整段
  // clampMaterial 又会把夹在中间/尾部的会话裁掉，水位就会谎报"已经读完"。
  const NOTICE_RESERVE = 96
  const libraryReserve = Math.min(libraryText.length, Math.floor(totalMax * 0.3))
  const sessionBudget = totalMax - 1 - libraryReserve - NOTICE_RESERVE

  // 进度回报（可选）：报告哪些会话被完整纳入/因未变化安全跳过，可写 lastRevision 水位。
  // 因 totalMax 溢出而没被纳入的会话不在 consumed 里，也不占"已读"水位，下一轮会重读。
  const consumed = []
  const skippedUnchanged = []
  const read = []
  const overflowedIds = []
  const markConsumed = (sid) => {
    if (sid && !consumed.includes(sid)) consumed.push(sid)
  }

  const parts = []
  const label = '本次材料模式：' + (MODE_LABEL[mode] || mode)
  parts.push(label)

  const firstSession = task.sessionIds?.[0] || ''
  const pinned = pinnedBlock(store, config, { role, sessionId: firstSession, cwd: task.cwd || '' })
  if (pinned) parts.push(pinned)
  if (role.material !== 'candidates') {
    const review = reinforceReviewBlock(store, { role, cwd: task.cwd || '' })
    if (review) parts.push(review)
  }

  let currentLen = parts.join('\n').length
  const tryAppend = (sid, chunk) => {
    const nextLen = currentLen + 1 + chunk.length
    if (nextLen > sessionBudget) {
      if (sid && !overflowedIds.includes(sid)) overflowedIds.push(sid)
      return false
    }
    parts.push(chunk)
    currentLen = nextLen
    return true
  }

  if (role.material === 'candidates') {
    for (const sid of task.sessionIds) {
      const pieces = [usageBlock(store, sid)]
      const recent = await recentDialogueBlock(ctx, sid)
      if (recent) pieces.push(recent)
      pieces.push(candidatesBlock(store, sid))
      if (tryAppend(sid, pieces.join('\n'))) markConsumed(sid)
    }
  } else if (mode === 'eco') {
    for (const sid of task.sessionIds) {
      if (tryAppend(sid, candidatesBlock(store, sid))) markConsumed(sid)
    }
  } else {
    let n = 0
    for (let idx = 0; idx < task.sessionIds.length; idx++) {
      const sid = task.sessionIds[idx]
      n++
      const head = '\n## 会话 ' + sid + '（' + n + '/' + task.sessionIds.length + '）'
      // 历史会话判据：`sessionPersistence.stat().revision` 与上次整理时相同，说明日志没变，
      // 不重读（ARCHITECTURE §3）。活会话比 session.seq，不在此列（revisions 里没有它）。
      const rev = task.revisions?.[sid]
      const prog = typeof store.getProgress === 'function' ? store.getProgress(sid) : null
      if (rev && prog?.lastRevision && String(prog.lastRevision) === String(rev)) {
        const section = head + '\n（会话未变化，跳过）'
        if (tryAppend(sid, section)) {
          skippedUnchanged.push(sid)
          markConsumed(sid)
        }
        continue
      }
      const body = await sessionMaterial({ ctx, config, sessionId: sid, mode, maxChars: perSession })
      const section = head + '\n' + body
      // 超出 totalMax 的会话不会被完整放进材料（clampMaterial 会截断），所以即使它是
      // 本轮第一条要新读的会话，也不能计入 consumed——否则调度器会写 revision 水位，
      // 下一轮把这条没完整读过的会话误判为"未变化跳过"。
      if (tryAppend(sid, section)) {
        read.push(sid)
        markConsumed(sid)
      }
    }
  }

  // 超预算的会话不挤掉后面的小会话：本轮第一条过大的记录可能一直重读，但后续会话
  // 仍能推进；未纳入的记录保持未消费，不会写入 lastRevision。
  if (overflowedIds.length > 0) {
    parts.push(`（本次材料预算不足，${overflowedIds.length} 个会话未纳入，留到下一次）`)
  }

  if (progress && typeof progress === 'object') {
    progress.consumed = consumed
    progress.skippedUnchanged = skippedUnchanged
    progress.read = read
    progress.overflowed = overflowedIds[0] || null
    progress.overflowedIds = overflowedIds
  }
  const beforeLibrary = parts.join('\n')
  const libraryAvailable = totalMax - beforeLibrary.length - 1
  if (libraryAvailable <= 0) {
    // 只有固定材料本身就超过总预算时才走到这里（此时没有任何会话被纳入/标记消费）。
    return clampMaterial(beforeLibrary + '\n' + libraryText, totalMax)
  }
  parts.push(
    libraryText.length <= libraryAvailable
      ? libraryText
      : clampMaterial(libraryText, Math.max(1, libraryAvailable - 64)),
  )
  return parts.join('\n')
}
