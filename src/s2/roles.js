/**
 * 三个常驻角色。
 *
 * 每个角色是一个长期活着的 agent（不是每次任务新建），各自一条队列、
 * 各自一个人格段与任务说明、各自一个工具白名单。三者可以同时跑，
 * 写冲突靠 `util/bucket.js` 的桶锁 + `store.applyMemoryPatch` 的版本校验兜住。
 */

export const TOOL_NAMES = [
  'memory_search',
  'memory_get',
  'memory_source',
  'memory_save',
  'memory_update',
  'memory_merge',
  'memory_split',
  'memory_question',
  'memory_forget',
  'memory_confirm',
  'memory_dismiss',
  'memory_close_candidate',
  'memory_report',
  'memory_b_plan',
  'memory_feedback',
]

/**
 * 基础读写 + 举旗 + 关候选 + 收尾：三个角色都拿得到。
 * `memory_dismiss` 只给会看审查结论的角色（backlog / timer），见下面的 ROLES。
 */
const BASE = [
  'memory_search',
  'memory_get',
  'memory_source',
  'memory_save',
  'memory_update',
  'memory_question',
  'memory_forget',
  'memory_confirm',
  'memory_close_candidate',
  'memory_report',
]

export const ROLES = [
  {
    id: 'idle',
    label: '会话整理',
    persona: 'persona-idle.md',
    task: 's2-idle.md',
    tools: [...BASE, 'memory_b_plan', 'memory_feedback'],
    /**
     * idle 的阅读材料是固定的：本会话候选料（摘要 + 指针）+ 记忆库。
     * 不跟 `config.mode` 走——用户在 2026-12-07 明确要求过，别再改。
     */
    material: 'candidates',
  },
  {
    id: 'backlog',
    label: '工作区治理',
    persona: 'persona-backlog.md',
    task: 's2-backlog.md',
    tools: [...BASE, 'memory_merge', 'memory_split', 'memory_dismiss'],
    /** 该工作区的全对话审查：材料跟 `config.mode` 走。 */
    material: 'mode',
  },
  {
    id: 'timer',
    label: '全库治理',
    persona: 'persona-timer.md',
    task: 's2-timer.md',
    // timer 不写会话级 B 名单、也不写会话级使用反馈（都是 idle 对本会话的判断），其余与 TOOL_NAMES 相同。
    tools: TOOL_NAMES.filter((n) => n !== 'memory_b_plan' && n !== 'memory_feedback'),
    /** 全工作区 / 全会话 / 全记忆库：材料跟 `config.mode` 走。 */
    material: 'mode',
  },
]

export const ROLE_IDS = ROLES.map((r) => r.id)

export function roleOf(id) {
  const r = ROLES.find((x) => x.id === id)
  if (!r) throw new Error('unknown memory role: ' + String(id))
  return r
}
