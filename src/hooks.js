/**
 * 会话侧三个实时入口的编排：
 *   ② agent/turn-stopping —— 每轮一次，产候选料（② 写入判定初筛）
 *   ① agent/pre-step(step===1) —— 每轮一次，复核上一轮原料
 *   ③ 审核（最小版：通过/拒绝）—— ② 产料后立即同步跑
 * 三条铁律：钩子里任何失败都不得影响主对话；写存储不吃轮级 signal；判定吃 signal。
 */
import { collectTurns, findTurn, buildClean, buildRough, buildFull, clampMaterial, isContentKind, isEmptyTurn } from './util/session-material.js'
import { resolveRoute, completeJson, describeFailure, resolveLowestEffort } from './llm.js'
import { DETECT_SYSTEM, buildDetectUser, normalizeDetect } from './detect.js'
import { AUDIT_SYSTEM, buildAuditUser, normalizeAudit } from './audit.js'
import { VERIFY_SYSTEM, buildVerifyUserFromCandidates, buildVerifyUserFromMaterial, normalizeVerify } from './verify.js'
import { LIMITS } from './schema.js'
import { recordModelUsage } from './s2/budget.js'

function warn(ctx, tag, err) {
  try {
    const msg = err && err.stack ? err.stack : String(err)
    ctx?.logger?.warn?.(`[tluo-memory] ${tag}: ${msg}`)
  } catch {
    /* never throw from logging */
  }
}

function deriveId(prefix, session) {
  return prefix + '-' + (session?.id || 'x')
}

/**
 * 辅助调用的统一入口：解析路由 + 决定推理档位 + 发请求。
 * 推理档位按 provider/model 缓存一次，避免每次都探。
 */
const effortCache = new Map()

function makeAux(ctx, config, slot) {
  return async function aux({ agent, system, user, sessionId, maxTokens, timeoutMs }) {
    const route = resolveRoute(agent, config, slot)
    if (!route) return { skipped: 'no-route' }
    let reasoningEffort
    if (config.preferLowestReasoning !== false) {
      const key = route.provider + '\u0000' + route.model
      if (effortCache.has(key)) reasoningEffort = effortCache.get(key)
      else {
        reasoningEffort = await resolveLowestEffort(ctx, route.provider, route.model)
        effortCache.set(key, reasoningEffort)
      }
    }
    const obj = await completeJson({
      ctx,
      provider: route.provider,
      model: route.model,
      system,
      user,
      sessionId,
      maxTokens,
      timeoutMs,
      reasoningEffort,
      budgetRole: 'idle',
      budgetKind: slot || 's1',
      onUsage: (usage) => recordModelUsage(ctx, null, { role: 'idle', kind: slot || 's1', usage }),
    })
    return { obj, route }
  }
}

function userTextFromMessages(messages) {
  const parts = []
  for (const m of messages || []) {
    const blocks = Array.isArray(m?.content) ? m.content : []
    for (const b of blocks) if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n').trim()
}

function materialFn(mode) {
  if (mode === 'eco') return buildRough
  if (mode === 'enhance') return buildFull
  return buildClean
}

/**
 * 子会话不产候选：delegationDepth > 0 或 origin === 'subagent'。
 * 理由见 ARCHITECTURE 3.2——子代理的对话是工作过程，不是用户与助手之间的决策。
 */
export function isSubagentSession(session) {
  const h = session?.header
  if (!h) return false
  if (h.origin === 'subagent') return true
  return typeof h.delegationDepth === 'number' && h.delegationDepth > 0
}

/**
 * 找出本轮用户侧内容消息的 seq 区间（用于 ① 产出的候选标注来源）。
 * ① 在 pre-step 跑，本轮 block 还没收尾，所以只能从日志里捞已落盘的 user/message 事件。
 */
function currentTurnRange(session, afterSeq) {
  let start = null
  let end = null
  for (const e of session.snapshotEvents()) {
    if (e.seq <= afterSeq) continue
    if (e.type !== 'user/message' || !isContentKind(e.data?.source?.kind)) continue
    const blocks = Array.isArray(e.data?.content) ? e.data.content : []
    // 只发图片的轮也算有内容（实测主会话 18 轮），不能因为没文本就漏掉来源标注。
    if (!blocks.some((b) => b && (b.type === 'text' || b.type === 'image' || b.type === 'file'))) continue
    if (start === null) start = e.seq
    end = e.seq
  }
  return start === null ? null : { seqStart: start, seqEnd: end }
}

/**
 * 轮次切块缓存：snapshotEvents() 是整本日志，每轮都重切会退化成 O(n²)。
 * 用 WeakMap 按 session 对象缓存，只在 session.seq 前进时重算。
 */
const turnCache = new WeakMap()
function turnsOf(session) {
  const seq = typeof session.seq === 'number' ? session.seq : -1
  const hit = turnCache.get(session)
  if (hit && hit.seq === seq) return hit.turns
  const turns = collectTurns(session.snapshotEvents())
  turnCache.set(session, { seq, turns })
  return turns
}

/** ② 全程：产候选料 + 立即审核。返回统计，便于测试。 */
export async function processTurnEnd({ ctx, store, config, agent, session, turn }) {
  const sessionId = session.id
  const cwd = session.header?.cwd || ''
  const turns = turnsOf(session)
  const block = findTurn(turns, turn)
  if (!block) return { skipped: 'no-block' }

  const prog = store.getProgress(sessionId)
  if (block.endSeq <= prog.lastProcessedSeq) return { skipped: 'R1-processed' }

  const mode = ['eco', 'default', 'enhance'].includes(config.mode) ? config.mode : 'default'
  const base = { turn, seqStart: block.startSeq, seqEnd: block.endSeq, cwd }

  // R2 只是节能模式的省钱捷径，不是内容判据：默认/增强模式一律交模型判（用户裁定）。
  // R1 是防重复水位，必须在所有模式之前（上面已判）。
  const created = []
  if (mode === 'eco') {
    if (isEmptyTurn(block)) {
      await store.addSkipped(sessionId, base, 'R2-empty')
      await store.setProgress(sessionId, { lastProcessedSeq: block.endSeq })
      return { skipped: 'R2-empty' }
    }
    const clean = clampMaterial(buildClean(block), 1200)
    if (clean) {
      created.push(
        await store.addCandidate(sessionId, { ...base, topic: 'raw', summary: clean.slice(0, 500), rationale: 'eco-program-coarse', signals: [] }),
      )
    }
  } else {
    const route = resolveRoute(agent, config, 's1.detect')
    if (!route) {
      await store.addSkipped(sessionId, base, 'R3-no-route')
      await store.setProgress(sessionId, { lastProcessedSeq: block.endSeq })
      return { skipped: 'R3-no-route' }
    }
    const material = clampMaterial(buildClean(block), config.detectMaxMaterialChars)
    let obj
    try {
      const aux = makeAux(ctx, config, 's1.detect')
      const res = await aux({
        agent,
        system: DETECT_SYSTEM,
        user: buildDetectUser(material),
        sessionId: deriveId('tluo-memory-detect', session),
        maxTokens: config.detectMaxOutputTokens,
        timeoutMs: config.detectTimeoutMs,
      })
      if (res.skipped) {
        await store.addSkipped(sessionId, base, 'R3-no-route')
        await store.setProgress(sessionId, { lastProcessedSeq: block.endSeq })
        return { skipped: 'R3-no-route' }
      }
      obj = res.obj
    } catch (err) {
      warn(ctx, 'detect failed', err)
      await store.addSkipped(sessionId, base, 'R3-failed:' + describeFailure(err))
      await store.setProgress(sessionId, { lastProcessedSeq: block.endSeq })
      return { skipped: 'R3-failed' }
    }
    const norm = normalizeDetect(obj, block)
    if (norm.candidates.length === 0) {
      await store.addSkipped(sessionId, base, 'skip:' + norm.skipReason)
    } else {
      for (const c of norm.candidates) created.push(await store.addCandidate(sessionId, { ...base, ...c }))
    }
  }

  await store.setProgress(sessionId, { lastProcessedSeq: block.endSeq })

  if (config.auditEnabled && (mode === 'default' || mode === 'enhance') && created.length) {
    await runAudit({ ctx, store, config, agent, session, candidates: created })
  }
  return { created: created.length, mode }
}

/** ③ 最小审核：通过 → 生成记忆；拒绝 → 标 rejected。 */
export async function runAudit({ ctx, store, config, agent, session, candidates }) {
  const cwd = session?.header?.cwd || ''
  let obj
  try {
    const aux = makeAux(ctx, config, 's1.audit')
    const res = await aux({
      agent,
      system: AUDIT_SYSTEM,
      user: buildAuditUser(candidates),
      sessionId: deriveId('tluo-memory-audit', session),
      maxTokens: config.auditMaxOutputTokens,
      timeoutMs: config.auditTimeoutMs,
    })
    if (res.skipped) return
    obj = res.obj
  } catch (err) {
    warn(ctx, 'audit failed', err)
    return
  }
  const decisions = normalizeAudit(obj, candidates.length)
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]
    const d = decisions[i]
    if (d.action === 'pass') {
      const content = c.summary + (c.rationale ? '\n\n' + c.rationale : '')
      // ③ 的"超长先拆"（ARCHITECTURE 8.1.1 第 15 条）：正文超 4,000 字符不进库，
      // 记成 rejected 而不是硬截断——硬截断会丢后半段，且调用方看不出丢了。
      if (content.length > LIMITS.contentChars) {
        await store.patchCandidate(c.id, {
          stage: 'rejected',
          skipReason: 'audit:too-long',
          auditResult: `reject:too-long(${content.length}>${LIMITS.contentChars})，应先拆成多条`,
        })
        continue
      }
      const confidence = c.verifyVerdict === 'likely' ? 0.6 : 0.5
      let mem
      try {
        mem = await store.createMemory({
          domain: 'project',
          domainKey: cwd,
          content,
          summary: c.topic + '：' + c.summary.slice(0, 60),
          confidence,
          validity: 'valid',
          needsReview: false,
          provenance: { sessionId: c.sessionId, seqStart: c.seqStart, seqEnd: c.seqEnd },
          sessionId: c.sessionId,
        })
      } catch (err) {
        // 长度闸门或其他写入校验失败：把候选标成 rejected 留痕，不吞成"什么都没发生"。
        await store.patchCandidate(c.id, {
          stage: 'rejected',
          skipReason: 'audit:rejected-by-store',
          auditResult: 'reject:' + (err?.message || 'store error').slice(0, 400),
        })
        continue
      }
      await store.patchCandidate(c.id, { stage: 'audited', auditResult: 'pass:' + d.reason, memoryId: mem.id })
    } else {
      await store.patchCandidate(c.id, { stage: 'rejected', skipReason: 'audit:reject', auditResult: 'reject:' + d.reason })
    }
  }
}

/** ① 复核上一轮。 */
export async function verifyPreviousTurn({ ctx, store, config, agent, session, turn, incomingMessages }) {
  const prev = (typeof turn === 'number' ? turn : 0) - 1
  if (prev < 1) return { skipped: 'first-turn' }
  const sessionId = session.id
  const prog = store.getProgress(sessionId)
  if (prog.lastVerifiedTurn >= prev) return { skipped: 'already' }

  const mode = ['eco', 'default', 'enhance'].includes(config.mode) ? config.mode : 'default'
  const route = resolveRoute(agent, config, 's1.verify')
  if (!route) return { skipped: 'no-route' }

  const prevBlock = findTurn(turnsOf(session), prev)
  if (!prevBlock) return { skipped: 'no-prev-block' }

  const userMsg = userTextFromMessages(incomingMessages)
  const cands = store.candidatesOfTurn(sessionId, prev).filter((c) => c.stage !== 'skipped')

  let obj
  try {
    const aux = makeAux(ctx, config, 's1.verify')
    const useMaterial = mode === 'eco' || cands.length === 0
    const material = useMaterial ? clampMaterial(materialFn(mode)(prevBlock), config.detectMaxMaterialChars) : ''
    const res = await aux({
      agent,
      system: VERIFY_SYSTEM,
      user: useMaterial ? buildVerifyUserFromMaterial(material, userMsg) : buildVerifyUserFromCandidates(cands, userMsg),
      sessionId: deriveId('tluo-memory-verify', session),
      maxTokens: config.verifyMaxOutputTokens,
      timeoutMs: config.verifyTimeoutMs,
    })
    if (res.skipped) return { skipped: 'no-route' }
    obj = res.obj
  } catch (err) {
    warn(ctx, 'verify failed', err)
    return { skipped: 'failed', reason: describeFailure(err) }
  }

  const norm = normalizeVerify(obj, cands.length)
  let questioned = 0
  for (const v of norm.verdicts) {
    const c = cands[v.index]
    if (!c) continue
    // ① 只记复核结论，不改候选的生死：stage 归 ③ 的审核结论，
    // verifyVerdict 归 ① 的复核结论，两个字段各管一件事，不互相覆盖。
    await store.patchCandidate(c.id, { verifyVerdict: v.verdict, verifyNote: v.reason || null })
    if ((v.verdict === 'stale' || v.verdict === 'invalid') && c.memoryId) {
      // 用户裁定：① 不得把记忆判成失效/过时，只能举旗。
      // 记忆仍 valid、仍被召回，只是带「被质疑」标记给模型看；判死归主流程 ⑧。
      const hit = await store.questionMemory(c.memoryId, {
        by: 'verify:' + v.verdict,
        note: (v.reason || '').slice(0, 200) || null,
      })
      if (hit) questioned++
    }
  }
  // ① 补出来的候选，信息来自"本轮用户发言"，所以来源标本轮的 turn 与 seq 区间，
  // 不能标上一轮的区间——否则回原始日志读原料时会读到错的那一轮。
  const curTurn = typeof turn === 'number' ? turn : prev + 1
  const curRange = currentTurnRange(session, prevBlock.endSeq)
  const newBase = curRange
    ? { turn: curTurn, seqStart: curRange.seqStart, seqEnd: curRange.seqEnd, cwd: session?.header?.cwd || '' }
    : { turn: curTurn, seqStart: prevBlock.startSeq, seqEnd: prevBlock.endSeq, cwd: session?.header?.cwd || '' }
  const created = []
  for (const nc of norm.newCandidates) {
    created.push(
      await store.addCandidate(sessionId, {
        ...newBase,
        topic: nc.topic,
        summary: nc.summary,
        rationale: nc.rationale || 'verify-new',
        signals: [],
      }),
    )
  }
  await store.setProgress(sessionId, { lastVerifiedTurn: prev })

  // ① 产出的候选也要立刻进 ③：否则会一直挂在 pending，没有任何消费者。
  if (config.auditEnabled && (mode === 'default' || mode === 'enhance') && created.length) {
    await runAudit({ ctx, store, config, agent, session, candidates: created })
  }
  return { verified: prev, questioned, created: created.length }
}

/** 注册两个钩子。 */
export function registerHooks(ctx, deps) {
  const { store, config } = deps

  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      const agent = payload?.agent
      const session = agent?.session
      if (!session) return
      if (isSubagentSession(session)) return
      await processTurnEnd({ ctx, store, config, agent, session, turn: payload?.turn })
    } catch (err) {
      warn(ctx, 'turn-stopping handler', err)
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter') return decision
      if (!config.verifyEnabled) return decision
      if (payload?.step !== 1) return decision
      const agent = payload?.agent
      const session = agent?.session
      if (!session) return decision
      if (isSubagentSession(session)) return decision
      await verifyPreviousTurn({
        ctx,
        store,
        config,
        agent,
        session,
        turn: payload?.turn,
        incomingMessages: decision.messages ?? payload?.messages,
      })
    } catch (err) {
      warn(ctx, 'pre-step handler', err)
    }
    return decision
  })
}
