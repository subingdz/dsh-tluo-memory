import { randomUUID } from 'node:crypto'
import { TOOL_NAMES } from './roles.js'

/**
 * 主流程自己的会话（常驻 agent 的会话）与工具的公共常量。
 *
 * 这些会话由插件创建，不是用户开的对话；它们用 `tluo-memory-task-v1-<uuid>`
 * 命名，并在 `agents.create` 时带 `origin: 'subagent'`，所以既不会出现在
 * 会话列表里，也会被所有"收集会话"的路径跳过。
 */
export const TASK_PREFIX = 'tluo-memory-task-v1-'

export const TASK_RE =
  /^tluo-memory-task-v1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const ROLE_TITLE = {
  idle: 'Tluo Memory · 会话整理',
  backlog: 'Tluo Memory · 工作区治理',
  timer: 'Tluo Memory · 全库治理',
}

export function makeTaskSessionId() {
  return TASK_PREFIX + randomUUID()
}

/** 旧名，保留给已有调用点。 */
export const newTaskSessionId = makeTaskSessionId

export function isTaskSessionId(sessionId) {
  return typeof sessionId === 'string' && TASK_RE.test(sessionId)
}

export function taskTitleOf(role) {
  return ROLE_TITLE[role] || 'Tluo Memory · 整理'
}

/** 旧名，保留给已有调用点。 */
export const TASK_TITLE = 'Tluo Memory · 整理'

/** 全部 S2 工具名（三个角色共用这些工具，运行时按角色 restrict）。 */
export const S2_TOOLS = TOOL_NAMES

export const REPORT_TOOL = 'memory_report'

export const DOMAIN_ENUM = ['owner', 'project', 'task']

export const VALIDITY_ENUM = ['valid', 'questioned', 'invalid', 'stale']
