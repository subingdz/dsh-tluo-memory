/**
 * B4 跨运行断点续跑：写工具意图 WAL（write-ahead intent）+ 核对器。
 *
 * 设计约束（见 B4 设计 §4.5/§4.6/§4.8）：
 * - 任何写工具在产生副作用之前，必须先把意图（intent）以 strict + fenced 台账
 *   写入持久化；写意图失败则绝不执行原操作。
 * - 崩溃后由 reconcileIntent 只读当前 store 业务状态推导三值结论：
 *   applied / not-applied / unknown。推导不调用模型、不执行新的业务副作用。
 * - applied 才能自动补齐回执与计数；not-applied 移除意图后可重试；
 *   unknown 保留意图（state='unknown'）并 fail-closed 停 needs-review，绝不自动重放。
 *
 * 本模块保持纯 ESM，不依赖 tools.js，便于 scheduler 独立调用。
 */
import { canonicalArgs, cloneReceiptResult, ledgerOf, mutateLedger, normalizeLedger } from './ledger.js'

function msg(err) {
  return String(err?.message || err || '')
}

function errorWith(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  return err
}

/** 保留底层错误的 code（STALE_ATTEMPT / LEDGER_FENCE_UNAVAILABLE 等），供 scheduler 分类。 */
function wrapLedgerError(prefix, err) {
  return errorWith(prefix + '：' + msg(err), String(err?.code || 'LEDGER_NOT_PERSISTED'))
}

/**
 * 台账写选项：
 * - 有 fence 的 attempt（state.attempt > 0）一律 strict + fencedAttempt；
 * - 旧单测 / 无 attempt 的旧路径保持既有非严格行为（options 为空）。
 * scheduler 对不支持 fencing 的旧 store 会把 attempt 置 0，同样走旧行为。
 */
export function walWriteOptions(state) {
  const attempt = Number(state?.attempt)
  if (state && state.attempt !== undefined && state.attempt !== null && Number.isFinite(attempt) && attempt > 0) {
    return { strict: true, fencedAttempt: attempt }
  }
  return {}
}

/** 记录台账不可写：后续所有写工具与 memory_report 都必须 fail-closed。 */
export function markLedgerBlocked(state, err) {
  if (!state || typeof state !== 'object') return
  state.ledgerBlocked = true
  state.ledgerPersistError = msg(err) || 'run ledger persistence failed'
}

/** 台账不可写时统一的报错文案（写操作未执行 / 未提交）。 */
export function ledgerBlockedMessage(prefix) {
  return prefix + '：台账不可写（run ledger persistence failed），已停止继续写入；需人工复核或修复存储后重试。'
}

function rawIntents(ledgerOrState) {
  if (!ledgerOrState || typeof ledgerOrState !== 'object') return {}
  const direct = ledgerOrState.intents
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct
  const inner = ledgerOrState.ledger
  if (inner && typeof inner === 'object') {
    const m = inner.intents
    if (m && typeof m === 'object' && !Array.isArray(m)) return m
  }
  return {}
}

/** 台账里是否还有未决写意图（pending 或 unknown）。参数可传 ledger 或 state。 */
export function hasUnresolvedIntents(ledgerOrState) {
  return Object.keys(rawIntents(ledgerOrState)).length > 0
}

/** 精简摘要列表：只暴露 tool / at / state，不吐 args/正文/锚点。 */
export function intentSummary(ledgerOrState) {
  return Object.values(rawIntents(ledgerOrState)).map((it) => ({
    tool: String(it?.tool || 'write'),
    at: Number(it?.at) || 0,
    state: String(it?.state || 'pending'),
  }))
}

/** 只含声明参数的非敏感 args 快照（用于 intent 记录，不含任何未声明字段）。 */
export function sanitizeIntentArgs(args, allowedKeys) {
  const out = {}
  const keys = Array.isArray(allowedKeys) ? allowedKeys : []
  for (const k of keys) {
    if (args && typeof args === 'object' && args[k] !== undefined && typeof args[k] !== 'function') out[k] = args[k]
  }
  try {
    return JSON.parse(canonicalArgs(out))
  } catch {
    return out
  }
}

function normalizeDelta(delta) {
  const d = delta && typeof delta === 'object' ? delta : {}
  return {
    changes: Math.max(0, Math.floor(Number(d.changes) || 0)),
    closed: Math.max(0, Math.floor(Number(d.closed) || 0)),
    changedMemories: Array.isArray(d.changedMemories) ? d.changedMemories.filter((x) => x && x.id) : [],
    closedCandidates: Array.isArray(d.closedCandidates) ? d.closedCandidates.filter((x) => x && x.key) : [],
  }
}

function normalizePre(pre) {
  const p = pre && typeof pre === 'object' ? pre : {}
  return { changes: Math.max(0, Number(p.changes) || 0), closed: Math.max(0, Number(p.closed) || 0) }
}

/** 只读对账共用的严格字段比较：null 与 undefined 在这些快照里视为未设置。 */
function sameFieldValue(a, b) {
  if (a === b) return true
  if ((a === undefined || a === null) && (b === undefined || b === null)) return true
  return false
}

function matchesFields(obj, expected) {
  if (!obj || typeof obj !== 'object' || !expected || typeof expected !== 'object') return false
  return Object.keys(expected).every((k) => sameFieldValue(obj[k], expected[k]))
}

/**
 * 应用一次已核对为 applied 的提交到台账对象（纯函数式的 mutator 内容）。
 * 计数用 max(当前值, pre + 本次实际 delta)，避免与 original 期间可能已落盘的
 * bump 重复累加；同时保证多次崩溃/重试不会重复计数。
 */
function applyAppliedCommit(ledger, key, intent, rec) {
  const result = cloneReceiptResult(rec?.result)
  const delta = normalizeDelta(rec?.delta || intent?.delta)
  const pre = normalizePre(intent?.pre)
  const at = Number(intent?.at) || Date.now()
  const now = Date.now()
  ledger.changes = Math.max(Number(ledger.changes) || 0, pre.changes + delta.changes)
  ledger.closed = Math.max(Number(ledger.closed) || 0, pre.closed + delta.closed)
  for (const cm of delta.changedMemories) {
    ledger.changedMemories[String(cm.id)] = { at }
  }
  for (const cc of delta.closedCandidates) {
    ledger.closedCandidates[String(cc.key)] = {
      alias: String(cc.alias || cc.key),
      stage: String(cc.stage || intent?.stage || ''),
      at,
    }
  }
  ledger.receipts[key] = { tool: String(intent?.tool || ''), at: now, result }
  if (ledger.intents && Object.prototype.hasOwnProperty.call(ledger.intents, key)) delete ledger.intents[key]
  return result
}

/**
 * 在副作用之前构造 intent 并强制持久化写入 ledger.intents[key]。
 * 若该键已有 intent 则直接返回既有项（由调用方走 reconcile 分支，不重复覆盖）。
 * 写失败 throw（strict + fenced），并置 state.ledgerBlocked；绝不执行 original。
 *
 * spec: { key, tool, args, at?, delta?, anchors? }；pre 由函数从当前 ledger 捕获。
 */
export async function prepareIntent(store, state, spec) {
  const key = String(spec?.key || '')
  if (!key) throw errorWith('WAL: intent key is required', 'INTENT_KEY_REQUIRED')
  const existing = ledgerOf(state).intents?.[key]
  if (existing) return { key, intent: existing, existing: true }
  const ledger = ledgerOf(state)
  const now = Number(spec?.at) || Date.now()
  const anchors = spec?.anchors && typeof spec.anchors === 'object' ? spec.anchors : {}
  const intent = {
    tool: String(spec?.tool || ''),
    args: spec?.args && typeof spec.args === 'object' ? spec.args : {},
    attempt: Number(state?.attempt) || 0,
    at: now,
    state: 'pending',
    pre: { changes: Number(ledger.changes) || 0, closed: Number(ledger.closed) || 0 },
    ...(spec?.delta ? { delta: normalizeDelta(spec.delta) } : {}),
    ...anchors,
  }
  try {
    await mutateLedger(
      store,
      state,
      (next) => {
        next.intents[key] = intent
      },
      walWriteOptions(state),
    )
  } catch (err) {
    markLedgerBlocked(state, err)
    throw wrapLedgerError('写操作未执行：写意图未能持久化，台账不可写', err)
  }
  return { key, intent: ledgerOf(state).intents?.[key] || intent, existing: false }
}

/**
 * 只读核对单项 intent：不调用模型、不执行新副作用、不改 store 业务数据。
 * 返回 {outcome:'applied', result, delta} | {outcome:'not-applied'} | {outcome:'unknown', evidence}。
 */
export async function reconcileIntent(store, state, key, intent) {
  const tool = String(intent?.tool || '')
  if (!intent || typeof intent !== 'object') return { outcome: 'unknown', evidence: '意图记录缺失或损坏' }
  try {
    if (tool === 'memory_save') {
      const id = String(intent?.allocatedId || '')
      if (!id) return { outcome: 'unknown', evidence: 'memory_save 意图缺少 allocatedId 锚点' }
      if (!store || !store.memories || typeof store.memories.get !== 'function') {
        return { outcome: 'unknown', evidence: '无法读取 memories 存储，不能确认 memory_save 是否生效' }
      }
      let rec
      try {
        rec = store.memories.get(id)
      } catch (err) {
        return { outcome: 'unknown', evidence: '读取记忆失败：' + msg(err) }
      }
      if (rec === undefined || rec === null) return { outcome: 'not-applied' }
      if (typeof rec !== 'object' || (rec.id !== undefined && String(rec.id) !== id)) {
        return { outcome: 'unknown', evidence: '记忆读取结果异常，无法确认 memory_save 是否生效' }
      }
      return {
        outcome: 'applied',
        result: { id, status: 'created' },
        delta: { changes: 1, closed: 0, changedMemories: [{ id }], closedCandidates: [] },
      }
    }

    if (tool === 'memory_update') {
      const id = String(intent?.memoryId || '')
      if (!id) return { outcome: 'unknown', evidence: 'memory_update 意图缺少 memoryId 锚点' }
      const patch =
        intent?.patch && typeof intent.patch === 'object' && !Array.isArray(intent.patch) ? intent.patch : null
      const fieldKeys = patch ? Object.keys(patch) : []
      if (intent?.noop === true || (patch && fieldKeys.length === 0)) {
        // 与原工具语义一致：无任何字段改动时不写 store、不写回执；撤回意图后重放仍是无副作用 no-op。
        return { outcome: 'not-applied' }
      }
      if (!patch || fieldKeys.length === 0) {
        return { outcome: 'unknown', evidence: 'memory_update 意图缺少 patch 锚点，无法确认是否生效' }
      }
      if (!store || !store.memories || typeof store.memories.get !== 'function') {
        return { outcome: 'unknown', evidence: '无法读取 memories 存储，不能确认 memory_update 是否生效' }
      }
      let cur
      try {
        cur = store.memories.get(id)
      } catch (err) {
        return { outcome: 'unknown', evidence: '读取记忆失败：' + msg(err) }
      }
      if (cur === undefined || cur === null) {
        // 写入后会先做版本推进，再被其他流程移除/合入/归档：仅凭“现在不存在”无法断言本意图没生效。
        return { outcome: 'unknown', evidence: `记忆 ${id} 在核对时不存在，无法确定本意图是否生效后又被移除` }
      }
      if (typeof cur !== 'object') {
        return { outcome: 'unknown', evidence: '记忆读取结果异常，无法确认 memory_update 是否生效' }
      }
      const preVersion = intent?.preVersion
      if (typeof preVersion !== 'number' || !Number.isFinite(preVersion)) {
        return { outcome: 'unknown', evidence: 'memory_update 意图缺少 preVersion 锚点，无法判断版本推进' }
      }
      const version = cur.version
      if (typeof version !== 'number' || !Number.isFinite(version)) {
        return { outcome: 'unknown', evidence: '记忆缺少可比较的 version 字段，无法确认 memory_update 是否生效' }
      }
      const sameValue = (x, y) => {
        if (x === y) return true
        if ((x === undefined || x === null) && (y === undefined || y === null)) return true
        return false
      }
      const preFields = intent?.preFields && typeof intent.preFields === 'object' ? intent.preFields : {}
      if (version < preVersion) {
        return {
          outcome: 'unknown',
          evidence: `记忆 ${id} 当前版本（${version}）早于意图锚点（${preVersion}），无法确认写入状态`,
        }
      }
      if (version === preVersion) {
        // 版本未推进：本意图的 patch 没有写入（包括版本冲突只标 questioned 的情况）；
        // 此时其它流程的写入与字段是否碰巧等于 patch 都无关，撤回意图后可让模型按最新版本重试。
        return { outcome: 'not-applied' }
      }
      const matchesExpected = fieldKeys.every((k) => sameValue(cur[k], patch[k]))
      const matchesPre = fieldKeys.every((k) => sameValue(cur[k], preFields[k]))
      if (version === preVersion + 1 && matchesExpected) {
        return {
          outcome: 'applied',
          result: { id, status: 'updated' },
          delta: { changes: 1, closed: 0, changedMemories: [{ id }], closedCandidates: [] },
        }
      }
      if (matchesPre && version === preVersion + 1) {
        // 版本恰好推进一次（=本意图之外的某个写者，例如版本冲突只标 questioned），而 patch
        // 字段仍全部停留在执行前快照：可以确定本意图没有落地，撤回后可按最新版本重试。
        return { outcome: 'not-applied' }
      }
      if (version > preVersion + 1 && matchesExpected) {
        return {
          outcome: 'unknown',
          evidence: `记忆 ${id} 版本从 ${preVersion} 推进到 ${version}（多次写入），字段虽与预期一致但无法确认是否为本意图所为`,
        }
      }
      if (version > preVersion + 1 && matchesPre) {
        return {
          outcome: 'unknown',
          evidence: `记忆 ${id} 版本从 ${preVersion} 推进到 ${version}（多次写入）且字段停在执行前快照，无法排除本意图生效后又被改回`,
        }
      }
      return {
        outcome: 'unknown',
        evidence: `记忆 ${id} 字段状态与意图的更新后锚点不一致，无法确定本意图是否生效`,
      }
    }

    if (tool === 'memory_close_candidate') {
      const targets = Array.isArray(intent?.targets) ? intent.targets : []
      const stage = String(intent?.stage || '')
      if (!targets.length || !stage) {
        return { outcome: 'unknown', evidence: 'memory_close_candidate 意图缺少 targets/stage 锚点' }
      }
      if (!store || !store.candidates || typeof store.candidates.get !== 'function') {
        return { outcome: 'unknown', evidence: '无法读取 candidates 存储，不能确认候选关闭是否生效' }
      }
      let pendingNew = 0
      let newDone = 0
      let preAlready = 0
      const closedTargets = []
      for (const t of targets) {
        const tkey = String(t?.key || '')
        if (!tkey) return { outcome: 'unknown', evidence: 'close 意图 target 缺少 key' }
        let cand
        try {
          cand = store.candidates.get(tkey)
        } catch (err) {
          return { outcome: 'unknown', evidence: `读取候选 ${tkey} 失败：` + msg(err) }
        }
        if (!cand || typeof cand !== 'object') {
          return { outcome: 'unknown', evidence: `候选 ${tkey} 当前不存在，无法确定是否由本意图关闭` }
        }
        const atStage = String(cand.stage || '') === stage
        if (t?.wasAlready === true) {
          preAlready++
          // 创建意图前已是目标 stage；如今被别的写者改成别的 stage 时无法归因，保守 unknown。
          if (!atStage) return { outcome: 'unknown', evidence: `候选 ${tkey} 在意图创建前已关闭、现又变为其他状态` }
          continue
        }
        pendingNew++
        if (atStage) {
          newDone++
          closedTargets.push({ key: tkey, alias: String(t?.alias || tkey), stage })
        }
      }
      if (pendingNew === 0) {
        // 所有 target 在意图创建前就已是目标 stage：没有任何新副作用可确认，也无需补写业务数据；
        // 结果 closed=0，补齐回执是安全的（幂等、不重复计数）。
        void preAlready
        return {
          outcome: 'applied',
          result: { closed: 0, stage, missing: Array.isArray(intent.missing) ? intent.missing : [] },
          delta: { changes: 0, closed: 0, changedMemories: [], closedCandidates: [] },
        }
      }
      if (newDone === pendingNew) {
        return {
          outcome: 'applied',
          result: { closed: pendingNew, stage, missing: Array.isArray(intent.missing) ? intent.missing : [] },
          delta: { changes: 0, closed: pendingNew, changedMemories: [], closedCandidates: closedTargets },
        }
      }
      if (newDone === 0) {
        return { outcome: 'not-applied' }
      }
      return {
        outcome: 'unknown',
        evidence: `候选仅部分到达目标 stage（${newDone}/${pendingNew}），无法确定本意图实际生效范围，需人工复核`,
      }
    }

    if (tool === 'memory_merge' && intent.ownerInvolved) {
      const pid = String(intent.proposalId || '')
      const table = store && store.mergeproposals
      if (!pid || !table || typeof table.get !== 'function') {
        return { outcome: 'unknown', evidence: 'memory_merge 的 owner 申请意图缺少可读的 proposalId 或申请存储' }
      }
      const prop = table.get(pid)
      if (!prop || typeof prop !== 'object') return { outcome: 'not-applied' }
      const ids = [...new Set((Array.isArray(prop.mergeIds) ? prop.mergeIds : []).map(String))]
      const expectedIds = Array.isArray(intent.mergeIds) ? intent.mergeIds.map(String) : []
      if (String(prop.keepId || '') !== String(intent.keepId || '') ||
          ids.length !== expectedIds.length || ids.some((id) => !expectedIds.includes(id))) {
        return { outcome: 'unknown', evidence: 'owner 合并申请存在，但其对象与本意图的锚点不一致' }
      }
      return {
        outcome: 'applied',
        result: {
          keepId: String(intent.keepId),
          merged: [],
          status: 'owner-approval-required',
          proposalId: pid,
        },
        delta: { changes: 0, closed: 0, changedMemories: [], closedCandidates: [] },
      }
    }

    if (tool === 'memory_split' && intent.ownerInvolved) {
      const pid = String(intent.proposalId || '')
      const table = store && store.splitproposals
      if (!pid || !table || typeof table.get !== 'function') {
        return { outcome: 'unknown', evidence: 'memory_split 的 owner 申请意图缺少可读的 proposalId 或申请存储' }
      }
      const prop = table.get(pid)
      if (!prop || typeof prop !== 'object') return { outcome: 'not-applied' }
      if (String(prop.sourceId || '') !== String(intent.sourceId || '') ||
          prop.sourceVersion !== intent.sourceVersion) {
        return { outcome: 'unknown', evidence: 'owner 拆分申请存在，但其源条或版本与本意图的锚点不一致' }
      }
      return {
        outcome: 'applied',
        result: { sourceId: String(intent.sourceId), created: [], status: 'owner-approval-required', proposalId: pid },
        delta: { changes: 0, closed: 0, changedMemories: [], closedCandidates: [] },
      }
    }

    if (tool === 'memory_merge') {
      const keepId = String(intent.keepId || '')
      const pre = intent.mergePre
      const expected = intent.mergeExpected
      const ids = Array.isArray(intent.mergeIds) ? intent.mergeIds.map(String) : []
      if (!keepId || !ids.length || !pre || !pre.keep || !Array.isArray(pre.victims) ||
          !expected || !expected.keep || !Array.isArray(expected.victimIds)) {
        return { outcome: 'unknown', evidence: 'memory_merge 意图缺少完整的前后状态锚点' }
      }
      const keep = store.memories.get(keepId)
      if (!keep || typeof keep !== 'object') {
        return { outcome: 'unknown', evidence: `记忆 ${keepId} 在核对时不存在，无法确定合并是否已生效` }
      }
      const victims = []
      for (const id of ids) {
        const v = store.memories.get(id)
        const vpre = pre.victims.find((x) => String(x?.id) === id)
        if (!v || typeof v !== 'object' || !vpre) {
          return { outcome: 'unknown', evidence: `被合并记忆 ${id} 缺失或锚点不完整，无法确定合并状态` }
        }
        victims.push({ id, cur: v, pre: vpre })
      }
      const keepPreFields = {
        content: pre.keep.content,
        summary: pre.keep.summary,
        confidence: pre.keep.confidence,
      }
      const allPre =
        keep.version === pre.keep.version &&
        matchesFields(keep, keepPreFields) &&
        victims.every((v) => v.cur.version === v.pre.version && sameFieldValue(v.cur.mergedInto, v.pre.mergedInto))
      if (allPre) return { outcome: 'not-applied' }
      const keepExpected = {
        content: expected.keep.content,
        summary: expected.keep.summary,
        confidence: expected.keep.confidence,
        fingerprint: expected.keep.fingerprint,
      }
      const questionOk = expected.keep.questioned
        ? keep.questioned === true && keep.questionedBy === expected.keep.questionedBy
        : !keep.questioned
      const applied =
        keep.version === Number(pre.keep.version) + 1 &&
        matchesFields(keep, keepExpected) &&
        questionOk &&
        victims.every((v) => v.cur.version === Number(v.pre.version) + 1 && v.cur.mergedInto === keepId)
      if (applied) {
        return {
          outcome: 'applied',
          result: { keepId, merged: ids.slice(), status: 'merged' },
          delta: {
            changes: 1,
            closed: 0,
            changedMemories: [keepId, ...ids].map((id) => ({ id })),
            closedCandidates: [],
          },
        }
      }
      return {
        outcome: 'unknown',
        evidence: '合并参与者只有部分达到预期状态，或状态已被其他写入改写，无法确认本次合并结果',
      }
    }

    if (tool === 'memory_split') {
      const sourceId = String(intent.sourceId || '')
      const partIds = Array.isArray(intent.partIds) ? intent.partIds.map(String) : []
      const expected = intent.splitExpected
      const preVersion = Number(intent.splitPre?.sourceVersion)
      const expectedParts = Array.isArray(expected?.parts) ? expected.parts : []
      if (!sourceId || !partIds.length || partIds.length !== expectedParts.length ||
          !Number.isFinite(preVersion)) {
        return { outcome: 'unknown', evidence: 'memory_split 意图缺少完整的源条版本或拆出条锚点' }
      }
      const src = store.memories.get(sourceId)
      if (!src || typeof src !== 'object') {
        return { outcome: 'unknown', evidence: `源记忆 ${sourceId} 在核对时不存在，无法确定拆分是否已生效` }
      }
      const records = partIds.map((id) => {
        try {
          return store.memories.get(id)
        } catch {
          return null
        }
      })
      const noneCreated = records.every((r) => r === undefined || r === null)
      if (noneCreated && src.version === preVersion && !src.mergedInto) return { outcome: 'not-applied' }
      if (noneCreated) {
        return { outcome: 'unknown', evidence: '源条版本或合并标记已变化，但预分配的拆出条均不存在' }
      }
      const partsOk = records.every((r, i) => {
        if (!r || typeof r !== 'object') return false
        const p = expectedParts[i] || {}
        const content = String(p.content ?? '').trim()
        const wantedDomain = p.domain || src.domain
        const wantedKey = p.domainKey || src.domainKey
        const wantedSummary = String(p.summary ?? '') || content.slice(0, 120)
        return String(r.content ?? '') === content &&
          String(r.summary ?? '') === wantedSummary &&
          r.domain === wantedDomain &&
          String(r.domainKey ?? '') === String(wantedKey ?? '') &&
          r.version === 1
      })
      const applied = partsOk && src.version === preVersion + 1 && src.mergedInto === partIds[0]
      if (applied) {
        return {
          outcome: 'applied',
          result: { sourceId, created: partIds.slice(), status: 'split' },
          delta: {
            changes: 1,
            closed: 0,
            changedMemories: [sourceId, ...partIds].map((id) => ({ id })),
            closedCandidates: [],
          },
        }
      }
      return {
        outcome: 'unknown',
        evidence: '拆分只留下部分拆出条，或源条/拆出条已被后续写入改写，无法确认本次拆分结果',
      }
    }

    if (tool === 'memory_question' || tool === 'memory_forget' || tool === 'memory_confirm') {
      const id = String(intent.memoryId || '')
      const preVersion = intent.preVersion
      const pre = intent.preLifecycle
      const expected = tool === 'memory_question'
        ? intent.questionExpected
        : tool === 'memory_forget'
          ? intent.forgetExpected
          : intent.confirmExpected
      if (!id || !pre || !expected || typeof preVersion !== 'number' || !Number.isFinite(preVersion)) {
        return { outcome: 'unknown', evidence: `${tool} 意图缺少完整的生命周期前后锚点` }
      }
      const cur = store.memories.get(id)
      if (!cur || typeof cur !== 'object') {
        return { outcome: 'unknown', evidence: `记忆 ${id} 在核对时不存在，无法确定其生命周期是否已被本意图修改` }
      }
      if (cur.version !== preVersion && cur.version !== preVersion + 1) {
        return { outcome: 'unknown', evidence: `记忆 ${id} 在锚点后发生了多次版本变化（${preVersion} → ${cur.version}），无法归因` }
      }
      if (cur.version === preVersion) {
        return matchesFields(cur, pre)
          ? { outcome: 'not-applied' }
          : { outcome: 'unknown', evidence: `记忆 ${id} 版本未推进，但字段已偏离执行前快照，无法确认状态` }
      }
      if (matchesFields(cur, expected)) {
        const status = tool === 'memory_question' ? 'questioned' : tool === 'memory_forget' ? 'invalid' : 'confirmed'
        return {
          outcome: 'applied',
          result: { id, status },
          delta: { changes: 1, closed: 0, changedMemories: [{ id }], closedCandidates: [] },
        }
      }
      if (matchesFields(cur, pre)) return { outcome: 'not-applied' }
      return {
        outcome: 'unknown',
        evidence: `记忆 ${id} 版本推进一次，但生命周期字段既非预期结果也非执行前快照，无法确认本意图是否生效`,
      }
    }

    if (tool === 'memory_dismiss') {
      const targets = Array.isArray(intent.findingIds) ? intent.findingIds.map(String) : []
      const expectedNote = String(intent.args?.reason ?? '').trim().slice(0, 300)
      if (!targets.length) return { outcome: 'unknown', evidence: 'memory_dismiss 意图缺少目标结论锚点' }
      let mine = 0
      let open = 0
      let other = 0
      let missing = 0
      for (const fid of targets) {
        const f = store.findings.get(fid)
        if (!f || typeof f !== 'object') {
          missing++
          continue
        }
        if (f.status === 'dismissed' && f.dismissedBy === 's2' && f.dismissNote === expectedNote) {
          mine++
        } else if (f.status === 'open') {
          open++
        } else {
          other++
        }
      }
      if (mine === targets.length) {
        return {
          outcome: 'applied',
          result: { dismissed: targets.length },
          delta: { changes: 0, closed: 0, changedMemories: [], closedCandidates: [] },
        }
      }
      if (mine === 0 && missing === 0) {
        // 目标还未被本意图判掉（仍 open），或已被其他写者用不同理由处理；原操作尚未落地，
        // 撤回意图后可安全重试（若已不存在可判对象，原工具会按原语义报错）。
        void open
        void other
        return { outcome: 'not-applied' }
      }
      return {
        outcome: 'unknown',
        evidence: `审查结论只被判掉一部分（本意图 ${mine}/${targets.length}，缺失 ${missing}），无法确认本次实际生效范围`,
      }
    }

    if (tool === 'memory_b_plan' || tool === 'memory_feedback') {
      // 二者均为整份替换 / 同键 upsert 的幂等写：撤回意图后让模型重做是安全的。
      // 注意：这里不是“证明没生效”，而是“可安全重放”分类，不补回执、不重复计数。
      return { outcome: 'not-applied' }
    }

    // 其他写工具（merge/split/question/forget/confirm/dismiss 等）：无法仅凭当前状态
    // 可靠断言“本意图所为”，保守判 unknown，保留意图等待 owner 复核，绝不自动重放。
    return {
      outcome: 'unknown',
      evidence: `${tool || 'write'}: 无法仅凭当前存储状态确定该写操作是否已生效，需人工复核`,
    }
  } catch (err) {
    return { outcome: 'unknown', evidence: '核对异常：' + msg(err) }
  }
}

/**
 * 提交一个已核对为 applied 的意图：一次 strict/fenced 写入里写回执、按 pre+delta
 * 校正计数、写 changedMemories/closedCandidates、删除意图。
 * 写失败抛错并置 state.ledgerBlocked（持久态仍保留 pending 意图，供下次续跑核对）。
 */
export async function commitAppliedIntent(store, state, key, intent, rec = {}) {
  if (!rec || rec.outcome !== 'applied' || rec.result === undefined) {
    throw errorWith('commitAppliedIntent: 需要已核对为 applied 的结果', 'INTENT_NOT_APPLIED')
  }
  let result
  try {
    await mutateLedger(
      store,
      state,
      (ledger) => {
        result = applyAppliedCommit(ledger, key, intent, rec)
      },
      walWriteOptions(state),
    )
  } catch (err) {
    markLedgerBlocked(state, err)
    throw wrapLedgerError('写操作台账提交失败（业务副作用已发生，但回执/计数未能持久化）', err)
  }
  const l = ledgerOf(state)
  state.changes = Math.max(Number(state.changes) || 0, Number(l.changes) || 0)
  state.closed = Math.max(Number(state.closed) || 0, Number(l.closed) || 0)
  return { key, applied: true, result: cloneReceiptResult(result), ledger: l }
}

/** 移除一个 not-applied（或 conflicted）意图；写失败 fail-closed。 */
export async function dropIntent(store, state, key) {
  try {
    await mutateLedger(
      store,
      state,
      (ledger) => {
        if (ledger.intents && Object.prototype.hasOwnProperty.call(ledger.intents, key)) delete ledger.intents[key]
      },
      walWriteOptions(state),
    )
  } catch (err) {
    markLedgerBlocked(state, err)
    throw wrapLedgerError('台账不可写（无法清除写意图）', err)
  }
}

/** 把 intent 持久化标记为 unknown（已 unknown 时不重复写）。写失败 fail-closed。 */
export async function markIntentUnknown(store, state, key, intent, evidence) {
  const prev = intent && typeof intent === 'object' ? intent : {}
  if (prev.state === 'unknown') return { ...prev, state: 'unknown' }
  const next = {
    ...prev,
    state: 'unknown',
    ...(evidence ? { unknownEvidence: String(evidence).slice(0, 400) } : {}),
  }
  try {
    await mutateLedger(
      store,
      state,
      (ledger) => {
        ledger.intents[key] = next
      },
      walWriteOptions(state),
    )
  } catch (err) {
    markLedgerBlocked(state, err)
    throw wrapLedgerError('台账不可写（无法登记不确定写意图）', err)
  }
  return next
}

function summaryText(appliedCount, cleared, unknown) {
  const clearedTools = Array.isArray(cleared) ? cleared.map((x) => String(x || 'write')) : []
  const clearedCount = Array.isArray(cleared) ? cleared.length : Number(cleared) || 0
  const parts = [`已核对上次遗留写意图：补齐回执 ${appliedCount} 项，清除待重试项 ${clearedCount} 项`]
  if (clearedTools.length) {
    const names = [...new Set(clearedTools)].join('、')
    parts.push(
      `已清除的待重试工具：${names}；这些项没有成功回执。若仍需要其效果，请先确认当前状态，再按工具说明重新调用（b_plan/feedback 可幂等重放，其他已知未生效或已不存在的操作可按原意图重试）；已补齐回执的操作不要重复调用`,
    )
  }
  if (unknown.length) {
    parts.push(`仍有 ${unknown.length} 项结果不确定，需人工复核（${unknown.map((u) => u.tool || 'write').join('、')}）；不会自动重放`)
  }
  return parts.join('；') + '。'
}

/**
 * 续跑 / 新 attempt 开始前调用：遍历台账全部遗留意图。
 * applied → 补提交回执/计数并删意图；not-applied → 删意图；unknown → 保留并标 state='unknown'。
 * 只读业务状态 + 写台账，不调用模型、不执行原工具。
 * 有 unknown 时置 state.blockedBy='needs-review' / state.reviewRequired=true 并返回 blocked:true。
 * 台账写入失败会 throw（state.ledgerBlocked 已置），保证 fail-closed。
 *
 * 返回 {applied, cleared, unknown:[{key,tool,at,state}], blocked, summary, remaining,
 *       appliedKeys:[...], clearedKeys:[...]}。
 */
export async function reconcileRunIntents(store, state) {
  const initial = ledgerOf(state)
  const keys = Object.keys(initial.intents || {})
  const appliedKeys = []
  const clearedKeys = []
  const clearedTools = []
  const unknown = []
  for (const key of keys) {
    const currentIntents = ledgerOf(state).intents || {}
    const intent = currentIntents[key]
    if (!intent) continue
    const rec = await reconcileIntent(store, state, key, intent)
    if (rec.outcome === 'applied') {
      await commitAppliedIntent(store, state, key, intent, rec)
      appliedKeys.push(key)
    } else if (rec.outcome === 'not-applied') {
      await dropIntent(store, state, key)
      clearedKeys.push(key)
      clearedTools.push(String(intent?.tool || 'write'))
    } else {
      await markIntentUnknown(store, state, key, intent, rec.evidence)
      unknown.push({
        key,
        tool: String(intent?.tool || 'write'),
        at: Number(intent?.at) || 0,
        state: 'unknown',
      })
    }
  }
  const blocked = unknown.length > 0
  if (blocked) {
    state.blockedBy = 'needs-review'
    state.reviewRequired = true
  }
  const summary = appliedKeys.length || clearedKeys.length || blocked
    ? summaryText(appliedKeys.length, clearedTools, unknown)
    : ''
  state.recoverySummary = summary
  return {
    applied: appliedKeys.length,
    cleared: clearedKeys.length,
    unknown,
    blocked,
    summary,
    remaining: unknown.length,
    appliedKeys,
    clearedKeys,
    clearedTools: [...new Set(clearedTools)],
  }
}

/**
 * 供 scheduler.recheckRun / store.recheckInterruptedRun 使用的纯台账核对：
 * 输入原始 ledger（可能为 null），返回 {changed, ledger, applied, cleared, unknown, blocked}。
 * 不依赖 state / 租约；只用于 interrupted + needs-review 运行的人工重新核对。
 */
export async function reconcileLedgerIntents(rawLedger, { store } = {}) {
  if (!rawLedger || typeof rawLedger !== 'object') {
    return { changed: false, ledger: rawLedger, applied: 0, cleared: 0, unknown: [], blocked: false }
  }
  const base = normalizeLedger(rawLedger)
  const keys = Object.keys(base.intents || {})
  if (!keys.length) {
    return { changed: false, ledger: rawLedger, applied: 0, cleared: 0, unknown: [], blocked: false }
  }
  let ledger = JSON.parse(JSON.stringify(base))
  let changed = false
  let applied = 0
  let cleared = 0
  const clearedTools = []
  const unknown = []
  for (const key of keys) {
    const intent = ledger.intents?.[key]
    if (!intent) continue
    const rec = await reconcileIntent(store, null, key, intent)
    if (rec.outcome === 'applied') {
      applyAppliedCommit(ledger, key, intent, rec)
      applied++
      changed = true
    } else if (rec.outcome === 'not-applied') {
      delete ledger.intents[key]
      cleared++
      clearedTools.push(String(intent?.tool || 'write'))
      changed = true
    } else {
      if (intent.state !== 'unknown') {
        ledger.intents[key] = {
          ...intent,
          state: 'unknown',
          ...(rec.evidence ? { unknownEvidence: String(rec.evidence).slice(0, 400) } : {}),
        }
        changed = true
      }
      unknown.push({ key, tool: String(intent?.tool || 'write'), at: Number(intent?.at) || 0, state: 'unknown' })
    }
  }
  const blocked = unknown.length > 0
  return {
    changed,
    ledger: changed ? ledger : rawLedger,
    applied,
    cleared,
    unknown,
    blocked,
    clearedTools: [...new Set(clearedTools)],
    summary: changed || blocked ? summaryText(applied, clearedTools, unknown) : '',
  }
}
