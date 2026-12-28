/**
 * 设置面板的后端桥（2026-12-18）。
 *
 * 只暴露经过白名单编排的 owner 级操作：人工记忆、置顶、合并申请、显式遗忘、
 * 手动触发整理、总览，以及经宿主 configEditor 校验的配置修改。不会把任意 store
 * 方法或宿主服务透传给浏览器；配置修改也只接受本插件声明的字段与面板护栏。
 * 路由与 free-search 的设置桥同构：POST JSON、检查 Host/Origin/Sec-Fetch-Site、
 * 并向 connection 服务做与宿主相同的准入检查；拿不到 connection 时失败关闭。
 */
import { DOMAIN_VERSION } from './schema.js'
import { CONFIG_FIELDS, CONFIG_GROUPS, configSnapshot, validateConfigPatch } from './config-meta.js'
import { usageSummary } from './s2/budget.js'
import { ownerRatingOfScore } from './store.js'

export const UI_RPC_PATH = '/api/tluo-memory/rpc'
const MAX_BODY_BYTES = 128 * 1024

function text(value, max = 4000) {
  return String(value ?? '').slice(0, max)
}

function catalogText(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

const EMBEDDING_NOTE = {
  available: false,
  reason: 'DSH llm 目录只提供对话模型；本插件当前不使用向量模型或向量检索。',
}

function publicMemory(m) {
  if (!m) return null
  return {
    id: m.id,
    domain: m.domain,
    domainKey: m.domainKey || '',
    content: m.content || '',
    summary: m.summary || '',
    keywords: Array.isArray(m.keywords) ? m.keywords : [],
    confidence: m.confidence,
    validity: m.validity || 'valid',
    needsReview: !!m.needsReview,
    questioned: !!m.questioned,
    questionedBy: m.questionedBy || null,
    questionedNote: m.questionedNote || null,
    origin: m.origin === 'owner' ? 'owner' : 'derived',
    recall: m.recall || 'unlisted',
    salience: Number.isFinite(Number(m.salience)) ? Number(m.salience) : 0.5,
    version: m.version || 1,
    createdAt: m.createdAt || 0,
    updatedAt: m.updatedAt || 0,
    archivedAt: m.archivedAt || null,
    mergedInto: m.mergedInto || null,
  }
}

/**
 * A1：owner 面板两态反馈的白名单投影。只透出 rating 与 updatedAt；
 * 非法/缺失/旧数据一律为 null（不把内部 feedback 行或对象引用交给调用方）。
 */
function publicOwnerFeedback(feedback) {
  if (!feedback || typeof feedback !== 'object') return null
  if (feedback.rating !== 'useful' && feedback.rating !== 'unhelpful') return null
  return { rating: feedback.rating, updatedAt: Number(feedback.updatedAt) || 0 }
}

/**
 * 记忆查询表与详情弹窗使用的只读视图。
 * 保留 publicMemory 的轻量契约，只补充展示所需的元数据；不暴露
 * fingerprint、embedding 等内部存储字段。
 * ownerFeedback 是 owner 面板「有用 / 没用」当前态（无记录/旧数据为 null）；
 * 需由调用方从 store.getOwnerFeedback 读出后传入，避免把反馈表引用混进记忆对象。
 */
function catalogMemory(m, ownerFeedback = null) {
  if (!m) return null
  const p = m.provenance && typeof m.provenance === 'object' ? m.provenance : null
  return {
    ...publicMemory(m),
    salienceNote: m.salienceNote || null,
    questionedAt: m.questionedAt || null,
    duplicateOf: m.duplicateOf || null,
    archivedReason: m.archivedReason || null,
    provenance: p
      ? { sessionId: p.sessionId || '', seqStart: p.seqStart ?? null, seqEnd: p.seqEnd ?? null }
      : null,
    migratedFrom: m.migratedFrom || null,
    migratedAt: m.migratedAt || null,
    ownerFeedback: publicOwnerFeedback(ownerFeedback),
  }
}

/** 把已合并/已失效/已归档的条目从可操作列表里分出去，面板仍能看到但不会误操作。 */
function activeMemory(m) {
  return m && !m.mergedInto && !m.archivedAt && m.validity !== 'invalid' && m.validity !== 'stale'
}

function countBy(list, keyFn) {
  const out = {}
  for (const item of list) {
    const k = keyFn(item)
    out[k] = (out[k] || 0) + 1
  }
  return out
}

export function createUiBridge({
  store,
  config = {},
  manual,
  pinned,
  forget,
  mergeProposals,
  splitProposals,
  runner = null,
  maintenance = null,
  ctx = null,
  configEditor = null,
  configEntry = null,
  getConfigEditor = null,
}) {
  function resolveConfigTarget() {
    let editor = configEditor
    if (typeof getConfigEditor === 'function') {
      try {
        editor = getConfigEditor()
      } catch {
        editor = null
      }
    }
    const entry = configEntry || ctx?.fiber?.entry || null
    if (!editor || typeof editor.edit !== 'function') {
      return { writable: false, reason: '宿主未提供 configEditor 服务；配置只能通过 DSH 插件配置或 profile 修改。', editor: null, entry: null }
    }
    if (!entry) {
      return { writable: false, reason: '当前插件实例没有可编辑的配置入口；请用 DSH 插件配置或 profile 修改。', editor, entry: null }
    }
    if (typeof editor.entries === 'function') {
      try {
        const entries = editor.entries()
        if (Array.isArray(entries) && !entries.includes(entry)) {
          return { writable: false, reason: '当前插件入口不在可编辑列表中（可能是继承或只读配置）；请用 DSH 插件配置或 profile 修改。', editor: null, entry: null }
        }
      } catch {
        return { writable: false, reason: '无法确认插件配置入口；请用 DSH 插件配置或 profile 修改。', editor: null, entry: null }
      }
    }
    return { writable: true, reason: '', editor, entry }
  }

  const RUN_ROLES = new Set(['idle', 'backlog', 'timer'])
  const FINAL_RUN_STATUSES = new Set(['completed', 'partial', 'failed', 'skipped'])

  /**
   * 运行记录可能来自旧版本：有些只有 trigger（manual 无法据此区分角色），
   * 有些只在 ledger 里保存了角色。读时归一，不改写旧记录本身。
   */
  function runRole(r) {
    const explicit = typeof r?.role === 'string' ? r.role.trim().toLowerCase() : ''
    if (RUN_ROLES.has(explicit)) return explicit
    const ledgerRole = typeof r?.ledger?.role === 'string' ? r.ledger.role.trim().toLowerCase() : ''
    if (RUN_ROLES.has(ledgerRole)) return ledgerRole
    const trigger = typeof r?.trigger === 'string' ? r.trigger.trim().toLowerCase() : ''
    return RUN_ROLES.has(trigger) ? trigger : null
  }

  /** 只透传确实分成多批的合法页码对；旧 run 无 batch、单批或损坏值，一律显示为未分批。 */
  function publicBatch(batch) {
    if (!batch || typeof batch !== 'object') return null
    const { index, total } = batch
    if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 2 || index > total) return null
    return { index, total }
  }

  function publicRun(r) {
    // 旧版本把“重启后发现遗留 running”的恢复时刻写进了 endedAt。该时刻
    // 不是实际结束时刻；读视图把它迁到 orphanedAt，旧存储本身不改写。
    const legacyOrphan = r.status === 'skipped'
      && !(Number(r.orphanedAt) > 0)
      && typeof r.detail === 'string'
      && r.detail.startsWith('orphaned:');
    const recovery = publicRecovery(r)
    return {
      id: r.id,
      role: runRole(r),
      status: r.status,
      batch: publicBatch(r.batch),
      detail: text(r.detail, 300),
      changes: r.changes || 0,
      findings: r.findings || 0,
      startedAt: r.startedAt || 0,
      endedAt: legacyOrphan ? null : (r.endedAt || null),
      orphanedAt: r.orphanedAt || (legacyOrphan ? r.endedAt || null : null),
      scan: r.scan ? { scanned: r.scan.scanned || 0, error: text(r.scan.error, 200) || null } : null,
      usage: r.usage || null,
      origin: recovery.origin,
      resumable: recovery.resumable,
      canResume: recovery.canResume,
      reviewable: recovery.reviewable,
      recheckAvailable: recovery.recheckAvailable,
      abandonable: recovery.abandonable,
      guardBlocked: recovery.guardBlocked,
      reviewBlocked: recovery.reviewBlocked,
      resume: recovery.resume,
    }
  }

  /**
   * B4：跨运行续跑的公开恢复视图。只做白名单投影：
   * - 不返回 lease.owner / task.pending / task.sessionIds / task.cwd 等原始任务数据；
   * - ledger.intents 只取 tool 与 at，不返回 receiptKey / args / allocatedId / pre 等；
   * - 全局护栏只读取、不修改存储。
   */
  function readUsageGuard() {
    try {
      const state = store && typeof store.getS2State === 'function' ? store.getS2State() : null
      const guard = state && state.usageGuard && typeof state.usageGuard === 'object' ? state.usageGuard : null
      return { paused: !!guard && guard.paused === true, guard }
    } catch {
      return { paused: false, guard: null }
    }
  }

  function publicRecovery(r) {
    const raw = r && typeof r === 'object' ? r : {}
    const resume = raw.resume && typeof raw.resume === 'object' && !Array.isArray(raw.resume) ? raw.resume : null
    const task = raw.task && typeof raw.task === 'object' && !Array.isArray(raw.task) ? raw.task : null
    const ledger = raw.ledger && typeof raw.ledger === 'object' && !Array.isArray(raw.ledger) ? raw.ledger : null
    const interrupted = raw.status === 'interrupted'
    const attemptsRaw = resume ? Number(resume.attempts) : 0
    const attempts = Number.isFinite(attemptsRaw) && attemptsRaw > 0 ? Math.floor(attemptsRaw) : 0
    const stopReason = resume && typeof resume.stopReason === 'string' && resume.stopReason.trim()
      ? text(resume.stopReason.trim(), 80)
      : null
    const storedBlocked = resume && (resume.blockedBy === 'usage-guard' || resume.blockedBy === 'needs-review')
      ? resume.blockedBy
      : null
    const intentMap = ledger && ledger.intents && typeof ledger.intents === 'object' && !Array.isArray(ledger.intents)
      ? ledger.intents
      : null
    const intentEntries = intentMap
      ? Object.keys(intentMap).map((key) => intentMap[key]).filter((it) => it && typeof it === 'object' && !Array.isArray(it))
      : []
    const pendingIntents = intentEntries.slice(0, 5).map((it) => {
      const at = Number(it.at)
      return {
        tool: typeof it.tool === 'string' && it.tool.trim() ? text(it.tool.trim(), 80) : 'unknown',
        at: Number.isFinite(at) && at > 0 ? at : null,
      }
    })
    const guard = readUsageGuard()
    // 存储里的 usage-guard 阻断只有在该 run 关联护栏（阻断或停因）且全局护栏仍暂停时才算数；
    // 确认花费（usage.ack）之后视图立刻恢复为未阻断。
    const guardBlocked = guard.paused && (storedBlocked === 'usage-guard' || stopReason === 'usage-guard')
    // 未消除的未知/未决副作用意图一律 fail-closed：即使 blockedBy 尚未写回也按人工核对处理。
    const reviewBlocked = interrupted && (storedBlocked === 'needs-review' || intentEntries.length > 0)
    const taskComplete = !!task
      && typeof task.role === 'string' && task.role.trim().length > 0
      && typeof task.scope === 'string' && task.scope.trim().length > 0
      && Array.isArray(task.sessionIds)
      && Array.isArray(task.pending)
    const versionOk = !!resume && resume.version === 1
    const phase = ledger && typeof ledger.phase === 'string' ? ledger.phase : null
    const resumable = interrupted && phase !== 'reported' && taskComplete && versionOk && !reviewBlocked
    const reviewable = interrupted && reviewBlocked
    const blockedBy = guardBlocked ? 'usage-guard' : (reviewBlocked ? 'needs-review' : null)
    const canResume = resumable && blockedBy === null && !guard.paused
    const completion = resume && resume.completion && typeof resume.completion === 'object' && !Array.isArray(resume.completion)
      ? resume.completion
      : null
    const completionPending = !!(completion && !completion.appliedAt)
    const interruptedAtRaw = resume ? Number(resume.interruptedAt) : 0
    return {
      origin: raw.origin === 'auto' || raw.origin === 'owner' ? raw.origin : null,
      resume: resume
        ? {
            attempts,
            stopReason,
            blockedBy,
            interruptedAt: Number.isFinite(interruptedAtRaw) && interruptedAtRaw > 0 ? interruptedAtRaw : null,
            reviewCount: intentEntries.length,
            pendingIntents,
            completionPending,
          }
        : null,
      resumable,
      canResume,
      reviewable,
      recheckAvailable: reviewable,
      abandonable: interrupted,
      guardBlocked,
      reviewBlocked,
    }
  }

  function allRunRecords() {
    const table = store?.runs
    if (!table || typeof table.entries !== 'function') return []
    return [...table.entries()].map(([, r]) => r).filter((r) => r && typeof r === 'object')
  }

  function recentRuns(limit = 20) {
    const table = store?.runs
    if (!table || typeof table.entries !== 'function') return []
    return [...table.entries()]
      .map(([, r]) => publicRun(r))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, Math.max(1, Math.min(100, limit)))
  }

  /**
   * B4：运行页列表。最近的运行（按 limit 截断）之外，必须并入所有仍然活跃的记录：
   * running / interrupted，以及仍待应用 completion 的 completed。
   * 否则一个较早的中断记录会被 recent 截断隐藏，owner 无法核对、放弃或继续。
   */
  function listRuns(limit = 50) {
    const wanted = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)))
    const out = []
    const seen = new Set()
    const push = (r) => {
      const id = r && r.id != null ? String(r.id) : ''
      if (id && seen.has(id)) return
      if (id) seen.add(id)
      out.push(r)
    }
    for (const r of recentRuns(wanted)) push(r)
    for (const raw of allRunRecords()) {
      if (!(raw.status === 'running' || raw.status === 'interrupted' || isUnappliedCompletion(raw))) continue
      push(publicRun(raw))
    }
    return out
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, 100)
  }

  function isUnappliedCompletion(r) {
    const completion = r && r.resume && r.resume.completion
    return r?.status === 'completed' && !!completion && typeof completion === 'object' && !completion.appliedAt
  }

  /** 总览护栏/中断提示用的轻量计数；中断记录从不计入“上次已结束”。 */
  function resumeSummary() {
    const out = { interrupted: 0, resumable: 0, canResume: 0, guardBlocked: 0, needsReview: 0, reviewable: 0 }
    for (const raw of allRunRecords()) {
      if (raw.status !== 'interrupted') continue
      const view = publicRun(raw)
      out.interrupted += 1
      if (view.resumable) out.resumable += 1
      if (view.canResume) out.canResume += 1
      if (view.guardBlocked) out.guardBlocked += 1
      if (view.reviewable) { out.needsReview += 1; out.reviewable += 1 }
    }
    return out
  }

  /**
   * 总览顶部不能依赖进程内槽位或 recentRuns 的前 N 条：前者重启即丢，
   * 后者是跨角色截断，低频角色会被挤出。这里直接遍历持久化 runs，
   * 每个角色独立取最近一条**已结束**记录；running 不算“上次运行”。
   */
  function lastFinishedByRole() {
    const out = { idle: null, backlog: null, timer: null }
    const table = store?.runs
    if (!table || typeof table.entries !== 'function') return out
    for (const [, r] of table.entries()) {
      if (!r || !FINAL_RUN_STATUSES.has(r.status)) continue
      const role = runRole(r)
      if (!role || !Object.hasOwn(out, role)) continue
      const view = publicRun(r)
      const cur = out[role]
      if (!cur || view.startedAt > cur.startedAt || (view.startedAt === cur.startedAt && (view.endedAt || 0) > (cur.endedAt || 0))) {
        out[role] = view
      }
    }
    return out
  }

  function feedbackSummary() {
    const table = store?.feedback
    if (!table || typeof table.entries !== 'function') {
      return {
        total: 0,
        byKind: {},
        judgedCount: 0,
        scoredJudgedCount: 0,
        scoredJudged: [],
        recentJudged: [],
        ownerFeedback: { useful: 0, unhelpful: 0, total: 0 },
      }
    }
    const all = [...table.entries()].map(([, r]) => r)
    // judged counts/detail describe the tidying agent's judgments. Owner self-reports
    // are a separate observation channel and must not inflate those figures.
    const judged = all.filter((r) => r.kind === 'judged' && r.source !== 'owner').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    const scoredJudged = judged.filter((r) => typeof r.score === 'number' && Number.isFinite(r.score))
    // A1：owner 面板两态反馈按当前行统计（每条记忆只有一行，不会重复计数）；
    // 只做展示汇总，不参与任何自动强化/举旗/晋升判断。
    const ownerFeedback = { useful: 0, unhelpful: 0, total: 0 }
    for (const r of all) {
      if (r.kind !== 'judged' || r.source !== 'owner') continue
      const rating = ownerRatingOfScore(r.score)
      if (!rating) continue
      ownerFeedback[rating] += 1
      ownerFeedback.total += 1
    }
    return {
      total: all.length,
      byKind: countBy(all, (r) => `${r.kind || 'unknown'}/${r.source || 'unknown'}`),
      judgedCount: judged.length,
      scoredJudgedCount: scoredJudged.length,
      scoredJudged: scoredJudged
        .slice(0, 20)
        .map((r) => ({ memoryId: r.memoryId, score: r.score, note: text(r.note, 120), createdAt: r.createdAt || 0 })),
      recentJudged: judged.slice(0, 12).map((r) => ({
        memoryId: r.memoryId,
        score: typeof r.score === 'number' ? r.score : null,
        note: text(r.note, 120),
        createdAt: r.createdAt || 0,
      })),
      ownerFeedback,
    }
  }

  /** 读一条记忆当前的 owner 两态反馈；旧 store / 旧数据 / 异常一律按无记录处理。 */
  function ownerFeedbackOf(id) {
    if (!id || typeof store?.getOwnerFeedback !== 'function') return null
    try {
      return publicOwnerFeedback(store.getOwnerFeedback(id))
    } catch {
      return null
    }
  }

  /** catalogMemory + ownerFeedback 投影：每次读都返回新对象，不持有 store 引用。 */
  function catalogWithOwnerFeedback(m) {
    return catalogMemory(m, ownerFeedbackOf(m?.id))
  }

  async function proposalsWithMemories() {
    if (!mergeProposals) return []
    // list() 是异步的：合并申请存储会先恢复在途审批，再返回记录。
    const list = (await mergeProposals.list()) || []
    return [...list]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((p) => {
        const status = p.status || 'pending'
        const keep = publicMemory(store.getMemory(p.keepId))
        const merge = (Array.isArray(p.mergeIds) ? p.mergeIds : []).map(
          (id) => publicMemory(store.getMemory(id)) || { id, missing: true },
        )
        return {
          ...p,
          // 申请自身保存的记录字段永远随记录返回：来源记忆被合并/归档/遗忘后，
          // owner 已批准的合并正文、已驳回的提案正文与决定信息仍然可见。
          keepId: p.keepId,
          mergeIds: Array.isArray(p.mergeIds) ? p.mergeIds : [],
          content: p.content ?? '',
          summary: p.summary ?? '',
          reason: p.reason ?? '',
          requestedBy: p.requestedBy ?? '',
          status,
          createdAt: p.createdAt ?? 0,
          decidedAt: p.decidedAt ?? null,
          decidedBy: p.decidedBy ?? null,
          decideNote: p.decideNote ?? null,
          resultMemoryId: p.resultMemoryId ?? null,
          // 仅标注决定来源；是否由系统自动驳回由 UI 决定如何展示，记录本身不隐藏。
          systemDecided: status !== 'pending' && p.decidedBy === 'system',
          // 参与记忆的实时快照：存在就给白名单字段；已被遗忘就显式标 missing。
          keep: keep || { id: p.keepId, missing: true },
          merge,
          applicable:
            status === 'pending' &&
            !!keep &&
            [keep, ...merge].every(
              (m) => m && !m.missing && activeMemory(m) && m.domain === keep.domain && m.domainKey === keep.domainKey,
            ),
        }
      })
  }

  /**
   * A4：owner 人工记忆拆分申请的白名单投影。每条申请附带：
   * - source：源记忆的实时白名单快照（publicMemory）；已被遗忘则 { id, missing:true }；
   * - parts：申请里 agent 原样提议的拆分（owner 只能批准或拒绝，首版不能改）；
   * - applicable / stale / staleReason：按当前源记忆判断"此刻批准能否应用"。
   *   pending 且源条版本/正文/指纹变化、退场或 parts 不合法 → applicable:false、stale:true 并说明原因；
   *   已 approved/rejected 的记录 applicable:false、stale:false、staleReason:null，仅作历史展示。
   * 不暴露内部 plannedPartIds/fingerprint 等 WAL 字段。
   */
  /** Explicit public projection for split requests and every RPC result. */
  function publicSplitProposal(p) {
    const status = p?.status || 'pending'
    return {
      id: p?.id ?? '',
      sourceId: p?.sourceId ?? '',
      sourceVersion: Number(p?.sourceVersion) || 0,
      sourceContent: p?.sourceContent ?? '',
      parts: (Array.isArray(p?.parts) ? p.parts : []).map((x) => ({
        content: x?.content ?? '',
        summary: x?.summary ?? '',
        ...(typeof x?.confidence === 'number' ? { confidence: x.confidence } : {}),
        domain: x?.domain ?? '',
        domainKey: x?.domainKey ?? '',
      })),
      reason: p?.reason ?? '',
      requestedBy: p?.requestedBy ?? '',
      status,
      createdAt: p?.createdAt ?? 0,
      decidedAt: p?.decidedAt ?? null,
      decidedBy: p?.decidedBy ?? null,
      decideNote: p?.decideNote ?? null,
      decideCode: p?.decideCode ?? null,
      resultPartIds: Array.isArray(p?.resultPartIds) ? [...p.resultPartIds] : null,
      systemDecided: status !== 'pending' && p?.decidedBy === 'system',
    }
  }

  async function splitProposalsWithSource() {
    if (!splitProposals) return []
    const list = (await splitProposals.list()) || []
    return [...list]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((p) => {
        const status = p.status || 'pending'
        const rawSource = store.getMemory(p.sourceId)
        const source = publicMemory(rawSource) || { id: p.sourceId, missing: true }
        const check =
          typeof splitProposals.applicableOf === 'function'
            ? splitProposals.applicableOf(p, rawSource)
            : { applicable: false, stale: status === 'pending', staleReason: 'applicability check unavailable', staleCode: 'check-unavailable' }
        return {
          ...publicSplitProposal(p),
          source,
          applicable: status === 'pending' && check.applicable === true,
          stale: status === 'pending' && check.stale === true,
          staleReason: status === 'pending' ? (check.staleReason ?? null) : null,
          staleCode: status === 'pending' ? (check.staleCode ?? null) : null,
        }
      })
  }

  /** runner 快照：详情单独暴露；running 只在任一角色槽位忙或有排队任务时为 true。 */
  function runningInfo() {
    const snapshot = typeof runner?.snapshot === 'function' ? runner.snapshot() ?? null : null
    if (!snapshot || typeof snapshot !== 'object') {
      return { running: runner?.busy === true, snapshot: null }
    }
    const slots = Object.values(snapshot).filter((s) => s && typeof s === 'object')
    const busy = slots.some((s) => s.busy === true || (Number(s.queued) || 0) > 0)
    return { running: busy || snapshot.running === true, snapshot }
  }

  function workspaceList() {
    let ws = []
    try {
      const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null
      ws = registry?.list?.() || []
    } catch {
      ws = []
    }
    if (!Array.isArray(ws)) return []
    return ws
      .map((w) => ({ path: String(w?.path || ''), name: String(w?.name || w?.title || '') }))
      .filter((w) => w.path)
      .slice(0, 50)
  }

  async function dashboard() {
    const stats = store.stats()
    const flaggedAll = store.flaggedMemories()
    const ownerAll = manual ? manual.list() : []
    const ownerActive = ownerAll.filter(activeMemory)
    const pins = pinned ? pinned.list() : []
    const proposals = mergeProposals ? (await mergeProposals.list()) || [] : []
    const splitProposalsAll = splitProposals ? (await splitProposals.list()) || [] : []
    const forgetLogCount = (() => {
      try {
        return [...(store.forgetlog?.entries?.() || [])].filter(([, rec]) => rec?.state !== 'pending').length
      } catch {
        return 0
      }
    })()
    let forgetPreview = { count: 0, ids: [], retentionDays: config.s2ForgetRetentionDays ?? 30 }
    try {
      if (forget) forgetPreview = await forget.preview({})
    } catch {
      /* preview is best-effort for the overview */
    }
    const lastRun = runner?.lastRun || null
    const runState = runningInfo()
    const finishedByRole = lastFinishedByRole()
    const s2State = store.getS2State()
    const usage = usageSummary(s2State, config)
    const configTarget = resolveConfigTarget()
    return {
      version: DOMAIN_VERSION,
      stats,
      ownerManual: { total: ownerAll.length, active: ownerActive.length },
      pins: { total: pins.length },
      proposals: {
        pending: proposals.filter((p) => p.status === 'pending').length,
        approved: proposals.filter((p) => p.status === 'approved').length,
        rejected: proposals.filter((p) => p.status === 'rejected').length,
      },
      splitProposals: {
        pending: splitProposalsAll.filter((p) => p.status === 'pending').length,
        approved: splitProposalsAll.filter((p) => p.status === 'approved').length,
        rejected: splitProposalsAll.filter((p) => p.status === 'rejected').length,
      },
      forget: {
        preview: forgetPreview,
        logCount: forgetLogCount,
        timer: forget?.timerStatus?.() || null,
        retentionDays: config.s2ForgetRetentionDays ?? 30,
      },
      feedback: feedbackSummary(),
      flagged: flaggedAll.map(publicMemory),
      s2: {
        enabled: config.s2Enabled !== false,
        autoTriggers: config.s2AutoTriggers === true,
        state: s2State,
        usage,
        // running 是布尔值：空闲时调度器快照仍是对象（每个槽位 busy:false），不能当“运行中”用。
        running: runState.running,
        snapshot: runState.snapshot,
        // 与上方当前进程快照分开：这些是持久化的“上次已结束运行”结果。
        lastFinishedByRole: finishedByRole,
        // B4：需要 owner 处理的中断运行数量（护栏阻断 / 人工核对 / 可直接继续）。
        resumeSummary: resumeSummary(),
        lastRun: lastRun
          ? {
              runId: lastRun.runId,
              role: lastRun.role,
              status: lastRun.status,
              batch: publicBatch(lastRun.batch),
              detail: text(lastRun.detail, 300),
              changes: lastRun.changes || 0,
              findings: lastRun.findings || 0,
              usage: lastRun.usage || null,
              startedAt: lastRun.startedAt,
              endedAt: lastRun.endedAt || null,
            }
          : null,
      },
      config: configSnapshot(config),
      configFields: CONFIG_FIELDS,
      configGroups: CONFIG_GROUPS,
      configEditable: configTarget.writable,
      configEditReason: configTarget.reason,
      workspaces: workspaceList(),
      recentRuns: recentRuns(20),
      maintenanceAvailable: !!maintenance,
    }
  }

  const handlers = {
    async dashboard() {
      return dashboard()
    },

    // 轻量入口状态：客户端用来决定是否注册 DSH 侧边栏 / 设置页入口，不读 store、不返回业务数据。
    async 'ui.entryState'() {
      const snapshot = configSnapshot(config)
      return {
        sidebarEntry: snapshot.uiSidebarEntry !== false,
        settingsEntry: snapshot.uiSettingsEntry === true,
      }
    },

    /**
     * DSH 模型目录（只读）。面板只拿展示模型选择器所需的白名单字段；
     * 某个 Provider 的 listModels 失败只影响它自己，不拖垮整个目录。
     */
    async 'models.list'() {
      let llm = null
      try {
        llm = ctx?.llm || (typeof ctx?.get === 'function' ? ctx.get('llm') : null)
      } catch {
        llm = null
      }
      if (!llm || typeof llm.listProviders !== 'function') {
        return {
          available: false,
          reason: '宿主未提供 llm.listProviders()，无法读取 DSH 模型目录；可在下方手动填写 Provider 与 Model ID。',
          providers: [],
          embedding: EMBEDDING_NOTE,
        }
      }
      let raw
      try {
        raw = await llm.listProviders()
      } catch (err) {
        return {
          available: false,
          reason: `读取 DSH Provider 列表失败：${text(err?.message || String(err), 200)}`,
          providers: [],
          embedding: EMBEDDING_NOTE,
        }
      }
      if (!Array.isArray(raw)) {
        return { available: false, reason: '宿主 llm.listProviders() 返回了非数组结果。', providers: [], embedding: EMBEDDING_NOTE }
      }
      const seen = new Set()
      const providers = []
      for (const p of raw) {
        if (providers.length >= 100) break
        const id = catalogText(p?.id)
        if (!id || seen.has(id)) continue
        seen.add(id)
        providers.push({ id, name: catalogText(p?.name) || id })
      }
      const result = await Promise.all(providers.map(async (p) => {
        if (typeof llm.listModels !== 'function') {
          return { ...p, models: [], error: '宿主 llm 服务未提供 listModels()' }
        }
        try {
          const list = await llm.listModels(p.id)
          const models = []
          const seenModels = new Set()
          for (const m of Array.isArray(list) ? list : []) {
            if (models.length >= 1000) break
            const mid = catalogText(m?.id, 300)
            if (!mid || seenModels.has(mid)) continue
            seenModels.add(mid)
            models.push({
              id: mid,
              name: catalogText(m?.name, 200) || mid,
              description: catalogText(m?.description, 300),
              inputModalities: Array.isArray(m?.inputModalities)
                ? [...new Set(m.inputModalities.map((x) => catalogText(x, 32)).filter(Boolean))].slice(0, 8)
                : [],
            })
          }
          return { ...p, models, error: null }
        } catch (err) {
          return { ...p, models: [], error: text(err?.message || String(err), 200) }
        }
      }))
      return { available: true, providers: result, embedding: EMBEDDING_NOTE }
    },

    async 'manual.list'({ scope, scopeKey } = {}) {
      const items = manual ? manual.list({ scope, scopeKey }) : []
      return [...items].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(publicMemory)
    },

    // 全部记忆的只读查询视图（含人工、系统提炼及已归档/合并/失效等历史记录）。
    // 面板在本地筛选，避免每输入一个字都走一次宿主桥；写入仍只走 manual.* 与已有专用审批接口。
    async 'memory.list'() {
      const items = typeof store?.allMemories === 'function' ? store.allMemories() : []
      return [...items]
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id || '').localeCompare(String(b.id || '')))
        .map(catalogWithOwnerFeedback)
    },

    async 'manual.save'(args = {}) {
      if (!manual) throw new Error('memoryManual service is unavailable')
      const saved = await manual.save({
        id: args.id || undefined,
        scope: args.scope,
        scopeKey: args.scopeKey,
        content: args.content,
        summary: args.summary,
        keywords: args.keywords,
        confidence: args.confidence,
      })
      return publicMemory(saved)
    },

    async 'manual.delete'({ id, confirm } = {}) {
      if (!manual || !forget) throw new Error('owner memory services are unavailable')
      if (confirm !== true) throw new Error('explicit forget requires confirm: true (this cannot be undone)')
      const cur = manual.get(id)
      if (!cur) throw new Error(`owner manual memory not found: ${id}`)
      const res = await forget.forget(id, { confirm: true, reason: 'owner-panel-delete' })
      if (!res.forgotten) throw new Error(`memory not deleted: ${id}`)
      return { id, forgotten: true, cleaned: res.cleaned || {} }
    },

    // owner 对任意一条记忆（人工或系统提炼）的审批、正文修正与物理删除。
    // 写入都必须带详情读到的版本；系统流程仍无权修改 owner 人工原文。
    async 'memory.owner.review'(args = {}) {
      if (!manual || typeof manual.review !== 'function') {
        throw new Error('owner memory review service is unavailable')
      }
      const saved = await manual.review({
        id: args.id,
        expectVersion: args.expectVersion,
        decision: args.decision,
        confidence: args.confidence,
        note: args.note,
      })
      return catalogWithOwnerFeedback(saved)
    },

    async 'memory.owner.edit'(args = {}) {
      if (!manual || typeof manual.edit !== 'function') {
        throw new Error('owner memory edit service is unavailable')
      }
      const saved = await manual.edit({
        id: args.id,
        expectVersion: args.expectVersion,
        content: args.content,
        summary: args.summary,
        keywords: args.keywords,
        confidence: args.confidence,
      })
      return catalogWithOwnerFeedback(saved)
    },

    // A1：owner 面板对任意现存记忆（人工或系统提炼）的「有用 / 没用」两态反馈。
    // 只记录供 owner 查看与改评：不改记忆任何字段、不删除、不举旗，也不进入 ⑦ 自动强化。
    // 请求 { id, rating:'useful'|'unhelpful' }；返回白名单 { id, rating, ownerFeedback, updated, unchanged }。
    async 'memory.owner.feedback'(args = {}) {
      if (!manual || typeof manual.feedback !== 'function') {
        throw new Error('owner memory feedback service is unavailable')
      }
      const res = await manual.feedback({ id: args?.id, rating: args?.rating })
      const projected = publicOwnerFeedback(res?.ownerFeedback)
      if (!res || !projected) throw new Error('owner feedback could not be recorded')
      return {
        id: String(res.id ?? ''),
        rating: projected.rating,
        ownerFeedback: projected,
        updated: !!res.updated,
        unchanged: !!res.unchanged,
      }
    },

    async 'memory.owner.delete'(args = {}) {
      if (!forget || typeof store?.getMemory !== 'function') {
        throw new Error('owner memory deletion service is unavailable')
      }
      const id = String(args.id ?? '').trim()
      if (!id) throw new Error('memory id is required')
      if (args.confirm !== true) throw new Error('explicit forget requires confirm: true (this cannot be undone)')
      if (!Number.isInteger(args.expectVersion) || args.expectVersion < 1) {
        throw new Error('expectVersion must be a positive integer from the memory being deleted')
      }
      const cur = store.getMemory(id)
      if (!cur) throw new Error(`memory not found: ${id}`)
      const res = await forget.forget(id, {
        confirm: true,
        reason: 'owner-panel-delete',
        expectVersion: args.expectVersion,
      })
      if (!res.forgotten) throw new Error(`memory not deleted: ${id}`)
      return { id, forgotten: true, cleaned: res.cleaned || {} }
    },

    async 'pinned.list'({ scope, scopeKey } = {}) {
      return (pinned ? pinned.list({ scope, scopeKey }) : []).map((p) => ({
        id: p.id,
        scope: p.scope,
        scopeKey: p.scopeKey || '',
        content: p.content,
        createdAt: p.createdAt || 0,
        updatedAt: p.updatedAt || 0,
      }))
    },

    async 'pinned.set'({ id, scope, scopeKey, content } = {}) {
      if (!pinned) throw new Error('memoryPinned service is unavailable')
      return pinned.set({ id: id || undefined, scope, scopeKey, content })
    },

    async 'pinned.remove'({ id } = {}) {
      if (!pinned) throw new Error('memoryPinned service is unavailable')
      if (!id) throw new Error('pinned id is required')
      return { id, removed: !!(await pinned.remove(id)) }
    },

    async 'proposals.list'() {
      return await proposalsWithMemories()
    },

    async 'proposals.approve'({ id, content, summary, note } = {}) {
      if (!mergeProposals) throw new Error('merge proposals service is unavailable')
      const r = await mergeProposals.approve(id, { content, summary, note, decidedBy: 'owner' })
      return { memoryId: r.keepId, origin: r.origin, proposal: r.proposal }
    },

    async 'proposals.reject'({ id, note } = {}) {
      if (!mergeProposals) throw new Error('merge proposals service is unavailable')
      return mergeProposals.reject(id, { note, decidedBy: 'owner' })
    },

    async 'proposals.delete'({ id } = {}) {
      if (!mergeProposals) throw new Error('merge proposals service is unavailable')
      const pid = String(id || '').trim()
      if (!pid) throw new Error('proposal id is required')
      if (typeof mergeProposals.remove !== 'function') throw new Error('merge proposal removal service is unavailable')
      // 仅允许删除已决定（approved/rejected）的记录；pending 必须先驳回，由 remove 自己校验。
      return mergeProposals.remove(pid)
    },

    async 'splitProposals.list'() {
      return await splitProposalsWithSource()
    },

    async 'splitProposals.approve'({ id, note } = {}) {
      if (!splitProposals) throw new Error('split proposals service is unavailable')
      const pid = String(id ?? '').trim()
      if (!pid) throw new Error('split proposal id is required')
      // 只批准申请里原样的 parts：不接受调用方传入的 content/parts 改写。
      const r = await splitProposals.approve(pid, { note, decidedBy: 'owner' })
      return { sourceId: r.sourceId, created: [...(r.created || [])], origin: r.origin, proposal: publicSplitProposal(r.proposal) }
    },

    async 'splitProposals.reject'({ id, note } = {}) {
      if (!splitProposals) throw new Error('split proposals service is unavailable')
      const pid = String(id ?? '').trim()
      if (!pid) throw new Error('split proposal id is required')
      return publicSplitProposal(await splitProposals.reject(pid, { note, decidedBy: 'owner' }))
    },

    async 'splitProposals.delete'({ id } = {}) {
      if (!splitProposals) throw new Error('split proposals service is unavailable')
      const pid = String(id ?? '').trim()
      if (!pid) throw new Error('split proposal id is required')
      if (typeof splitProposals.remove !== 'function') throw new Error('split proposal removal service is unavailable')
      // 仅允许删除已决定（approved/rejected）的记录；pending 必须先批准或驳回，由 remove 自己校验。
      return splitProposals.remove(pid)
    },

    async 'forget.preview'() {
      if (!forget) return { count: 0, ids: [], retentionDays: config.s2ForgetRetentionDays ?? 30 }
      return forget.preview({})
    },

    async 'forget.sweep'() {
      if (!forget) throw new Error('memoryForget service is unavailable')
      return forget.sweep({})
    },

    async 'forget.log'({ limit } = {}) {
      if (!forget) return []
      return forget.log({ limit: Math.max(1, Math.min(200, Number(limit) || 50)) })
    },

    async 'runs.list'({ limit } = {}) {
      return listRuns(Number(limit) || 20)
    },

    async 'run.start'({ scope = 'workspace', sessionId = '', cwd = '' } = {}) {
      if (!maintenance || typeof maintenance.trigger !== 'function') throw new Error('memoryMaintenance service is unavailable')
      if (!['session', 'workspace', 'all'].includes(scope)) throw new Error('scope must be session, workspace or all')
      if (scope === 'session' && !String(sessionId || '').trim()) throw new Error('sessionId is required for scope=session')
      if (scope === 'workspace' && !String(cwd || '').trim()) throw new Error('cwd is required for scope=workspace')
      return maintenance.trigger({
        scope,
        sessionId: String(sessionId || '').trim(),
        cwd: String(cwd || '').trim(),
        source: 'owner',
      })
    },

    async 'usage.ack'() {
      if (!store?.ackUsageGuard) throw new Error('usage guard is unavailable')
      const guard = await store.ackUsageGuard(Date.now())
      if (!guard) throw new Error('usage guard is not active')
      return { acknowledgedAt: guard.acknowledgedAt, guard }
    },

    // B4：续跑/核对/放弃只转发给 scheduler 的 runner，各自独立；
    // 不调用 maintenance.trigger，不隐式 acknowledge usage guard。
    // 业务性拒绝一律返回结构化 accepted=false（而不是 HTTP 400）。
    async 'run.resume'({ runId } = {}) {
      const id = requireRunId(runId)
      requireResumeHost('resumeRun', 'run resume is unavailable in this host')
      const r = await runner.resumeRun({ runId: id, mode: 'manual' })
      const ok = !!(r && r.ok === true)
      const attemptRaw = Number(r && r.attempt)
      return {
        accepted: ok,
        status: ok ? 'queued' : 'rejected',
        reason: optionalLabel(r && r.reason, 80),
        detail: optionalLabel(r && r.detail, 500),
        attempt: Number.isFinite(attemptRaw) && attemptRaw > 0 ? Math.floor(attemptRaw) : null,
      }
    },

    async 'run.recheck'({ runId } = {}) {
      const id = requireRunId(runId)
      requireResumeHost('recheckRun', 'run recheck is unavailable in this host')
      const r = await runner.recheckRun({ runId: id })
      const ok = !!(r && r.ok === true)
      const rawReview = r && r.review && typeof r.review === 'object' && !Array.isArray(r.review) ? r.review : null
      let review = null
      if (rawReview) {
        const unknownList = Array.isArray(rawReview.unknown) ? rawReview.unknown.slice(0, 20) : []
        const unknown = unknownList.map((it) => {
          if (typeof it === 'string') return { tool: text(it, 80) || 'unknown', at: null }
          const at = Number(it && it.at)
          return {
            tool: it && typeof it.tool === 'string' && it.tool.trim() ? text(it.tool.trim(), 80) : 'unknown',
            at: Number.isFinite(at) && at > 0 ? at : null,
          }
        })
        const remainingRaw = Number(rawReview.remaining)
        const remaining = Number.isFinite(remainingRaw) && remainingRaw >= 0
          ? Math.floor(remainingRaw)
          : unknownList.length
        review = { remaining, unknown }
      }
      return {
        accepted: ok,
        status: ok ? (typeof r.status === 'string' && r.status ? text(r.status, 40) : 'reviewed') : 'rejected',
        reason: optionalLabel(r && r.reason, 80),
        detail: optionalLabel(r && r.detail, 500),
        review,
      }
    },

    async 'run.abandon'({ runId } = {}) {
      const id = requireRunId(runId)
      requireResumeHost('abandonRun', 'run abandon is unavailable in this host')
      const r = await runner.abandonRun({ runId: id })
      const ok = !!(r && r.ok === true)
      return {
        accepted: ok,
        status: ok ? (typeof r.status === 'string' && r.status ? text(r.status, 40) : 'abandoned') : 'rejected',
        reason: optionalLabel(r && r.reason, 80),
        detail: optionalLabel(r && r.detail, 500),
      }
    },

    async 'feedback.summary'() {
      return feedbackSummary()
    },

    /**
     * DSH 内审批轻提示使用的轻量只读快照。
     * 只返回待审批申请的标识、类型与创建时间，不返回记忆正文、拆分内容或内部指纹。
     * 已读状态由当前客户端保存；关闭由配置 uiApprovalNotify 控制，默认开启。
     */
    async 'approvalNotices.list'() {
      const pending = []
      const mergeList = mergeProposals ? (await mergeProposals.list()) || [] : []
      for (const p of mergeList) {
        if (p?.status === 'pending' && p.id) {
          pending.push({ key: `merge:${p.id}`, kind: 'merge', id: String(p.id), createdAt: p.createdAt ?? null })
        }
      }
      const splitList = splitProposals ? (await splitProposals.list()) || [] : []
      for (const p of splitList) {
        if (p?.status === 'pending' && p.id) {
          pending.push({ key: `split:${p.id}`, kind: 'split', id: String(p.id), createdAt: p.createdAt ?? null })
        }
      }
      pending.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      return { enabled: config.uiApprovalNotify !== false, total: pending.length, pending }
    },

    async 'config.save'({ patch } = {}) {
      const target = resolveConfigTarget()
      if (!target.writable) throw new Error(target.reason || 'config editing is unavailable')
      const checked = validateConfigPatch(patch, config)
      if (!checked.ok) throw new Error(checked.error)
      const changed = Object.keys(checked.patch)
      if (!changed.length) return { status: 'unchanged', changed: [] }
      try {
        await target.editor.edit(target.entry, (current) => ({ ...(current || {}), ...checked.patch }))
      } catch (err) {
        const reason = text(err?.message || String(err), 500)
        throw new Error(`配置保存失败（宿主拒绝或回滚）：${reason}`)
      }
      return { status: 'saved', changed }
    },
  }

  function requireRunId(runId) {
    if (typeof runId !== 'string' || !runId.trim()) throw new Error('runId is required')
    return runId.trim()
  }

  function optionalLabel(value, max) {
    if (typeof value !== 'string' || !value.trim()) return null
    return text(value.trim(), max)
  }

  function requireResumeHost(method, message) {
    if (!maintenance) throw new Error('memoryMaintenance service is unavailable')
    if (!runner || typeof runner[method] !== 'function') throw new Error(message)
  }

  async function dispatch(action, payload) {
    const fn = Object.prototype.hasOwnProperty.call(handlers, action) ? handlers[action] : null
    if (!fn) return { ok: false, status: 404, error: `unknown action: ${text(action, 80)}` }
    if (payload != null && (typeof payload !== 'object' || Array.isArray(payload))) {
      return { ok: false, status: 400, error: 'payload must be a JSON object' }
    }
    try {
      const value = await fn(payload || {})
      return { ok: true, status: 200, value }
    } catch (err) {
      return { ok: false, status: 400, error: text(err?.message || String(err), 1000) }
    }
  }

  return { handlers, dispatch, publicMemory, catalogMemory, activeMemory, dashboard }
}

/** 与 free-search 相同的宿主准入检查；拿不到 connection 时返回 503（失败关闭）。 */
export function bridgeAuthRejection(request, connection) {
  if (connection === undefined || connection === null) return 503
  const admit = connection.admit
  if (typeof admit === 'function') {
    try {
      const admission = admit.call(connection, request)
      if (admission && typeof admission === 'object' && 'rejection' in admission) return admission.rejection
      if (admission && typeof admission === 'object' && 'peer' in admission) return undefined
      return 503
    } catch {
      return 503
    }
  }
  const reject = connection.requestRejection
  if (typeof reject !== 'function') return 503
  try {
    return reject.call(connection, request) ?? undefined
  } catch {
    return 503
  }
}

function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

function isSameOriginRequest(request) {
  const headers = request?.headers || {}
  const host = headers.host
  if (typeof host !== 'string' || !host.trim()) return false
  let hostUrl
  try {
    hostUrl = new URL('http://' + host)
  } catch {
    return false
  }
  if (headers['sec-fetch-site'] === 'cross-site') return false
  const origin = headers.origin
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== hostUrl.host) return false
    } catch {
      return false
    }
  }
  return true
}

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) return { tooLarge: true }
    chunks.push(buffer)
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { invalid: true }
  }
}

/**
 * 生成精确路由对象；handler 内自行做准入、方法、同源与 JSON 体积检查。
 * getConnection 在每次请求时读取，以便 connection 服务热替换后仍能取到新实例。
 */
export function createUiRoute(bridge, getConnection) {
  return {
    kind: 'exact',
    path: UI_RPC_PATH,
    handler: async (req, res) => {
      const rejection = bridgeAuthRejection(req, getConnection())
      if (rejection !== undefined) {
        writeJson(res, rejection || 503, { ok: false, error: 'host authentication required' })
        return
      }
      if (!isSameOriginRequest(req)) {
        writeJson(res, 403, { ok: false, error: 'requests must come from the same origin' })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed: use POST' })
        return
      }
      const body = await readBody(req)
      if (body.tooLarge) {
        writeJson(res, 413, { ok: false, error: 'request body too large' })
        return
      }
      if (body.invalid || !body.value || typeof body.value !== 'object' || typeof body.value.action !== 'string') {
        writeJson(res, 400, { ok: false, error: 'malformed JSON body: expected { action, payload }' })
        return
      }
      const result = await bridge.dispatch(body.value.action, body.value.payload ?? {})
      if (result.ok) writeJson(res, 200, { ok: true, value: result.value })
      else writeJson(res, result.status || 400, { ok: false, error: result.error || 'request failed' })
    },
  }
}

/**
 * 把面板路由挂到宿主的 webServer 上。宿主没有 webServer 或没有 connection 时
 * 路由仍可注册但所有请求都返回 503（失败关闭），不会暴露无鉴权接口。
 */
export function registerUiBridge(ctx, bridge) {
  if (typeof ctx?.inject !== 'function') return
  ctx.inject(['webServer'], (sctx) => {
    let connectionContext = sctx
    const injectAuth = typeof sctx.inject === 'function' ? sctx.inject.bind(sctx) : ctx.inject.bind(ctx)
    injectAuth(['connection.authentication'], (actx) => {
      connectionContext = actx
      actx.effect(() => () => {
        if (connectionContext === actx) connectionContext = sctx
      })
    })
    sctx.effect(() => {
      const webServer = sctx.get('webServer')
      if (!webServer || typeof webServer.register !== 'function') return () => {}
      const route = createUiRoute(bridge, () => {
        try {
          return typeof connectionContext.get === 'function' ? connectionContext.get('connection') : undefined
        } catch {
          return undefined
        }
      })
      return webServer.register(route)
    })
  })
}
