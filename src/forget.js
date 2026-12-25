/**
 * ⑧ 遗忘（v1，2026-12-17）——受控、可审计的物理删除。
 *
 * 两条路径：
 *   - 自动清理（runAutoForget）：每次 S2 run 收尾执行一次。只清理
 *     `origin='derived'`、未存档、已退场（validity invalid/stale 或 mergedInto 非空）
 *     且距最后一次更新满保留期（默认 30 天）的记忆；archivedAt 与 owner 人工记忆绝不自动删。
 *   - owner 显式遗忘（createForgetApi().forget(id,{confirm:true})）：立即、不可恢复，
 *     仅提供程序接口（以后由设置面板接），不对任何 agent 开放工具。
 *
 * 删除范围：记忆本体 + 指向它的活跃状态/引用（bplans 条目、feedback、feedbackstats、
 * reinforce 台账、生成它的候选料、以它为唯一对象的 findings）；共享审计记录（runs、
 * 仍涉及其他记忆的 findings）不整行删，只做确定性的字面脱敏（记忆 id 与 ≥12 字的
 * 正文/摘要原文，替换为「[已遗忘]」）。绝不修改其他存活记忆的正文与元数据。
 * 每次删除先写一条无正文的 pending 意图，清完引用、删完本体后才转为 complete 墓碑。
 */
export const FORGOTTEN_PLACEHOLDER = '[已遗忘]'
export const FORGET_RULES = Object.freeze({ defaultRetentionDays: 30, minTextTokenChars: 12 })

export function emptyForgetCounts() {
  return {
    candidates: 0,
    findings: 0,
    findingsTrimmed: 0,
    bplanItems: 0,
    feedbackRows: 0,
    feedbackStats: 0,
    reinforce: 0,
    runsRedacted: 0,
    textFieldsRedacted: 0,
  }
}

/** 读取保留天数与毫秒时长；非法/非正数回退默认 30 天。 */
export function forgetRetention(config = {}) {
  const raw = Number(config?.s2ForgetRetentionDays)
  const days = Number.isFinite(raw) && raw > 0 ? raw : FORGET_RULES.defaultRetentionDays
  return { days, ms: days * 864e5 }
}

/**
 * 自动清理资格。纯函数，时间与保留期由调用方给，方便单测和 S2 收尾重检。
 * 退场时间保守地用 updatedAt（任何后续修改都会刷新它，从而推迟清理）。
 */
export function isAutoForgetEligible(memory, { now = Date.now(), retentionMs = 30 * 864e5 } = {}) {
  if (!memory || !memory.id) return false
  if ((memory.origin ?? 'derived') !== 'derived') return false
  if (memory.archivedAt) return false
  if (!(memory.mergedInto || memory.validity === 'invalid' || memory.validity === 'stale')) return false
  const since = Number(memory.updatedAt ?? memory.createdAt)
  if (!Number.isFinite(since)) return false
  return now - since >= retentionMs
}

/** 某条记忆被自动清理的原因标签（只进墓碑，不含正文）。 */
export function retiredAsOf(memory) {
  if (memory?.mergedInto) return 'merged'
  return memory?.validity || ''
}

function collapse(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 需要从共享审计文本里抹掉的原文片段：记忆 id 全部保留；正文/摘要只取 ≥12 字
 * 的原文及空白折叠变体（短词容易误伤其他记忆的审计文本）。
 */
export function forgetTokens(memories) {
  const set = new Set()
  for (const m of Array.isArray(memories) ? memories : []) {
    if (!m) continue
    if (m.id) set.add(String(m.id))
    for (const raw of [m.content, m.summary]) {
      const text = String(raw ?? '').trim()
      if (text.length >= FORGET_RULES.minTextTokenChars) {
        set.add(text)
        const flat = collapse(text)
        if (flat.length >= FORGET_RULES.minTextTokenChars) set.add(flat)
      }
    }
  }
  return [...set].filter(Boolean).sort((a, b) => b.length - a.length || a.localeCompare(b))
}

/** 字面替换（最长片段优先）。返回新字符串与替换次数，不修改入参。 */
export function redactText(text, tokens) {
  if (typeof text !== 'string' || !text) return { value: text, changed: false, replacements: 0 }
  let value = text
  let replacements = 0
  for (const token of tokens || []) {
    if (!token || !value.includes(token)) continue
    const parts = value.split(token)
    replacements += parts.length - 1
    value = parts.join(FORGOTTEN_PLACEHOLDER)
  }
  return { value, changed: value !== text, replacements }
}

/**
 * 自动清理一次。逐条调用 store.forgetMemories（每条内部重新拿锁并复核资格），
 * 返回汇总计数。store 必须已接 forgetlog 表才能留墓碑；缺表时仍删除，只是不留痕。
 */
export async function runAutoForget({ store, config = {}, now = Date.now() } = {}) {
  const cleaned = emptyForgetCounts()
  const ids = []
  const { days, ms } = forgetRetention(config)
  if (!store || typeof store.allMemories !== 'function' || typeof store.forgetMemories !== 'function') {
    return { retentionDays: days, eligible: 0, forgotten: 0, ids, cleaned }
  }
  // 重放之前已受理但未完成的删除（含本体已删、只差墓碑的记录），再按保留期挑选新的候选。
  if (typeof store.recoverForgetJobs === 'function') await store.recoverForgetJobs({ now })
  const eligible = store
    .allMemories()
    .filter((m) => isAutoForgetEligible(m, { now, retentionMs: ms }))
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0) || String(a.id).localeCompare(String(b.id)))
  for (const m of eligible) {
    const res = await store.forgetMemories([m.id], {
      mode: 'auto',
      reason: `retention-expired:${retiredAsOf(m) || 'retired'}`,
      now,
      guard: (cur) => isAutoForgetEligible(cur, { now, retentionMs: ms }),
    })
    if (!res.forgotten) continue
    ids.push(m.id)
    for (const k of Object.keys(cleaned)) cleaned[k] += Number(res.cleaned?.[k] || 0)
  }
  return { retentionDays: days, eligible: eligible.length, forgotten: ids.length, ids, cleaned }
}

export function forgetSummaryLine(result) {
  if (!result || !result.forgotten) return ''
  return `⑧ 遗忘：自动清理 ${result.forgotten} 条已退场记忆（保留期 ${result.retentionDays} 天）`
}

/**
 * ⑧ 的 owner 程序接口（未来设置面板调用；不注册为 agent 工具）。
 *   preview({now})              → 当前达到自动清理条件的记忆 id 列表
 *   sweep({now})                → 立刻执行一次自动清理
 *   forget(id,{confirm:true})   → 显式立即遗忘任意一条（含 owner 人工记忆/已存档），不可恢复
 *   log({limit})                → 最近墓碑记录（无正文）
 */
export function createForgetApi({ store, config = {}, sweeper = null } = {}) {
  return {
    async preview({ now = Date.now() } = {}) {
      const { days, ms } = forgetRetention(config)
      const ids = (store?.allMemories?.() || [])
        .filter((m) => isAutoForgetEligible(m, { now, retentionMs: ms }))
        .map((m) => m.id)
      return { retentionDays: days, ids, count: ids.length }
    },

    async sweep({ now = Date.now() } = {}) {
      return runAutoForget({ store, config, now })
    },

    async forget(memoryId, { confirm = false, reason = '', now = Date.now(), expectVersion } = {}) {
      const id = String(memoryId ?? '').trim()
      if (!id) throw new Error('memoryId is required')
      if (confirm !== true) {
        throw new Error('explicit forget requires confirm: true (this cannot be undone)')
      }
      if (expectVersion !== undefined && (!Number.isInteger(expectVersion) || expectVersion < 1)) {
        throw new Error('expectVersion must be a positive integer from the memory being deleted')
      }
      const text = String(reason || 'owner-explicit').trim().slice(0, 120) || 'owner-explicit'
      const guard = expectVersion === undefined ? null : (cur) => cur.version === expectVersion
      const res = await store.forgetMemories([id], { mode: 'owner', reason: text, now, guard })
      if (expectVersion !== undefined && !res.forgotten) {
        const cur = store.getMemory(id)
        if (cur && cur.version !== expectVersion) {
          const err = new Error(
            `memory ${id} version conflict: expected ${expectVersion} but found ${cur.version}; refusing to delete a newer revision`,
          )
          err.code = 'MEMORY_VERSION_CONFLICT'
          err.memoryId = id
          err.expectedVersion = expectVersion
          err.currentVersion = cur.version
          throw err
        }
      }
      return { ...res, forgotten: res.forgotten > 0, memoryId: id }
    },

    async log({ limit = 50 } = {}) {
      const table = store?.forgetlog
      if (!table || typeof table.entries !== 'function') return []
      const max = Math.max(1, Math.min(500, Number.isFinite(Number(limit)) ? Number(limit) : 50))
      return [...table.entries()]
        .map(([, rec]) => rec)
        .filter((rec) => rec && rec.state !== 'pending')
        .map((rec) => ({ ...rec }))
        .sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0) || String(a.id).localeCompare(String(b.id)))
        .slice(0, max)
    },

    /** ⑧ 每日轻量定时器的内存态（最近一次执行、错误、下次排程是否在等），调试与面板用。 */
    timerStatus() {
      return sweeper && typeof sweeper.status === 'function' ? sweeper.status() : null
    },
  }
}
