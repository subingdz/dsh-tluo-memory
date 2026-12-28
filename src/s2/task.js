import { loadPrompt } from './prompts.js'
import { emptyLedger, ledgerText, normalizeLedger } from './ledger.js'

/**
 * 一次任务的"可变状态"。
 *
 * 常驻 agent 的 tool 是注册一次、用一辈子的，所以工具闭包里拿到的是**同一个**
 * state 对象；每次任务开始前用 `resetState` 原地改写它的字段，而不是换一个新对象。
 * 这样工具永远读到当前任务的数据，agent 也不必重建。
 */
const BASE_STATE_FIELDS = new Set([
  'role',
  'taskSessionId',
  'cwd',
  'sessionIds',
  'pending',
  'findings',
  'changes',
  'closed',
  'report',
  'reported',
  'startedAt',
  'runId',
  'ledger',
  'attempt',
  'recoverySummary',
])

// scheduler.js resets `archived` itself around the archive step of each run; it is
// not a tool-owned counter and must survive resetState so the end-of-task report
// still sees the real archive count.
const SCHEDULER_OWNED_FIELDS = new Set(['archived'])

/**
 * Tool-owned per-task counters. 常驻 agent 的工具闭包拿到的是同一个 state 对象，
 * 所以凡是工具往 state 上挂的计数器（目前只有 salience/recall 写入额度
 * `salienceWrites`），都必须在每轮 resetState 时归零，不能带到下一个任务。
 */
function toolStateDefaults() {
  return { salienceWrites: 0 }
}

export function createState() {
  return {
    role: '',
    taskSessionId: '',
    cwd: '',
    sessionIds: [],
    pending: [],
    findings: [],
    changes: 0,
    closed: 0,
    report: null,
    reported: false,
    startedAt: 0,
    runId: '',
    ledger: emptyLedger(),
    attempt: 0,
    recoverySummary: '',
    ...toolStateDefaults(),
  }
}

export function resetState(state, next) {
  const src = next || {}
  // Drop every own key that is not part of the structural base or scheduler-owned
  // state. This clears tool-created per-task fields (counters, maps, sets) even if
  // a future tool forgets to register them in toolStateDefaults().
  for (const key of Object.keys(state)) {
    if (!BASE_STATE_FIELDS.has(key) && !SCHEDULER_OWNED_FIELDS.has(key)) delete state[key]
  }
  state.role = src.role
  state.taskSessionId = src.taskSessionId
  state.cwd = src.cwd || ''
  state.sessionIds = Array.isArray(src.sessionIds) ? src.sessionIds : []
  state.pending = Array.isArray(src.pending)
    ? src.pending.map((c, index) => ({ ...c, alias: 'C' + (index + 1) }))
    : []
  state.findings = Array.isArray(src.findings) ? src.findings : []
  state.changes = 0
  state.closed = 0
  state.report = null
  state.reported = false
  state.startedAt = Date.now()
  state.runId = String(src.runId || '')
  state.ledger = normalizeLedger(src.ledger, {
    runId: state.runId,
    taskSessionId: state.taskSessionId,
    role: state.role,
  })
  state.changes = state.ledger.changes
  state.closed = state.ledger.closed
  state.reported = state.ledger.phase === 'reported'
  state.report = state.ledger.report
    ? { summary: state.ledger.report.summary, skipped: state.ledger.report.skipped }
    : null
  // B4：续跑尝试序号（旧任务/旧测试为 0）与恢复说明（只含台账事实，不含旧对话）。
  state.attempt = Math.max(0, Math.floor(Number(src.attempt) || 0))
  state.recoverySummary = typeof src.recoverySummary === 'string' && src.recoverySummary.trim() ? src.recoverySummary.trim() : ''
  Object.assign(state, toolStateDefaults())
  return state
}

/**
 * 系统提示里的"本次范围"段。
 *
 * 写成一个函数，让 DSH 每次组装提示时现取——常驻 agent 的会话在任务之间
 * 是连续的，只有动态读取才能让模型看到"现在处理的是哪个范围"。
 */
export function scopeText(state) {
  if (!state.role) return '（还没有任务）'
  const lines = ['当前角色：' + state.role]
  if (state.cwd) lines.push('工作区：' + state.cwd)
  if (state.sessionIds.length) {
    lines.push('会话数：' + state.sessionIds.length)
    for (const id of state.sessionIds.slice(0, 40)) lines.push('- ' + id)
    if (state.sessionIds.length > 40) lines.push('- …还有 ' + (state.sessionIds.length - 40) + ' 个')
  }
  lines.push('', '程序台账（本次运行事实，独立于对话与压缩）：')
  lines.push(ledgerText(state))
  if (state.recoverySummary) {
    lines.push('', '断点续跑说明（同一运行继续）：')
    lines.push(state.recoverySummary)
  }
  return lines.join('\n')
}

function renderPending(pending) {
  if (!pending.length) return '（没有积压候选）'
  const lines = []
  for (const [index, c] of pending.slice(0, 40).entries()) {
    lines.push(
      '- ' + (c.alias || 'C' + (index + 1)) + ' · 第 ' + c.turn + ' 轮（seq ' + c.seqStart + '–' + c.seqEnd + '）· ' + (c.topic || ''),
    )
    if (c.summary) lines.push('  摘要：' + c.summary)
  }
  if (pending.length > 40) lines.push('- …还有 ' + (pending.length - 40) + ' 条')
  return lines.join('\n')
}

function renderFindings(findings) {
  if (!findings.length) return '（没有未结的审查结论）'
  // 必须带结论 id：第 7 次真机里 agent 十次调 memory_dismiss 全被判 0 条，
  // 因为它只看得见记忆 id，只能拿记忆 id / 成对 id / 序号去凑。工具现在也接受
  // 记忆 id 了，但"要判谁"这件事不该让模型猜。
  return findings
    .slice(0, 40)
    .map((f) => {
      // 审查结论的正文存在 `summary`；旧版本/手工构造的对象可能只有 `note`。
      // 先取真实 summary，空串再安全回退到 note。
      const summary = typeof f.summary === 'string' && f.summary.trim() ? f.summary : ''
      const note = typeof f.note === 'string' ? f.note : ''
      const text = summary || note
      return '- [' + (f.type || 'finding') + '] ' + f.id + '：' + text + ' → ' + (f.memoryIds || []).join(', ')
    })
    .join('\n')
}

/**
 * 组装本次任务的消息：角色说明 → 本次范围 → 待处理清单 → 阅读材料。
 *
 * 阅读材料放在最后，因为它最长；指令在前能让模型先知道"要干什么"再看料。
 */
export function buildTaskPrompt({ role, state, config, material }) {
  const parts = []
  parts.push(loadPrompt(role.task).trim())

  parts.push('## 本次任务')
  if (state.recoverySummary) {
    parts.push('## 断点续跑说明（同一运行继续）')
    parts.push(state.recoverySummary)
  }
  parts.push(role.id === 'idle' ? '范围：单个会话' : role.id === 'backlog' ? '范围：单个工作区' : '范围：全库')
  if (state.cwd) parts.push('工作区：' + state.cwd)
  parts.push('会话数：' + state.sessionIds.length)
  if (state.sessionIds.length) {
    parts.push('本次阅读的会话：')
    for (const id of state.sessionIds.slice(0, 20)) parts.push('- ' + id)
    if (state.sessionIds.length > 20) parts.push('- …还有 ' + (state.sessionIds.length - 20) + ' 个')
  }
  parts.push('当前模式：' + (config.mode || 'default') + '（材料已按该模式挑选，不需要再自己去读别的东西）')

  parts.push('\n## 人工记忆保护（不可越过）')
  parts.push(
    'origin="owner" 是 owner 亲手录入的人工记忆。你不能修改它的正文、摘要、关键词、领域或归属，也不能合并或拆分它；' +
      '最多只能对它做打分、调档位、改置信度、举旗、复核等派生操作。' +
      '若 system 记忆与 owner 人工记忆看起来可以合并，不要调用 memory_merge / memory_split，留给未来设置面板由 owner 编辑或批准。' +
      (role.id === 'timer' ? '自动关键词整理（tidy）也只处理 origin="derived" 的活记忆。' : ''),
  )

  parts.push('\n## 待处理的积压候选')
  parts.push(renderPending(state.pending))
  if (state.pending.length) {
    // 不关候选 = 下一轮重读同一批。这条要求写在提示词里，是因为"关"这个动作
    // 只有模型自己做得到（它才知道每条最后是写进去了还是不该写）。
    parts.push('这 ' + state.pending.length + ' 条全部要在收尾前用 memory_close_candidate 关掉，一条都不能留；ids 直接用清单行首的编号（C1、C2…），工具会找到本次任务中的那条候选。')
    parts.push('需要核对某条候选的原话时，用 memory_source 并传 candidateId=行首编号（如 C1）；工具会定位到该候选自己的会话和 seq 区间，不要从会话列表猜 sessionId。')
  }

  parts.push('\n## 未结的审查结论')
  parts.push(renderFindings(state.findings))

  parts.push('\n## 阅读材料')
  parts.push(material || '（本次没有可读的材料）')

  return parts.join('\n')
}
