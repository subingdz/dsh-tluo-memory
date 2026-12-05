/**
 * S2 的运行标识与工具名常量。
 * 会话 id 用固定前缀 + uuid，跑完靠前缀认领、归档，不留在会话列表里
 * （做法照 t_mnemon/src/host/task-session-cleanup.ts）。
 */
import { randomUUID } from 'node:crypto'

/** 主流程 agent 的会话 id 前缀。 */
export const TASK_PREFIX = 'tluo-memory-task-v1-'
export const TASK_TITLE = 'Tluo Memory · 整理'

const TASK_RE = /^tluo-memory-task-v1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function newTaskSessionId() {
  return TASK_PREFIX + randomUUID()
}

export function isTaskSessionId(id) {
  return typeof id === 'string' && TASK_RE.test(id)
}

/**
 * 主流程独占的 11 个工具名。对话 agent 看不到它们（只在 agentCtx 上注册）。
 *
 * 比对话侧多的是"读原文"与"改结构"这几件：memory_source（回日志取 seq 区间原文）、
 * memory_merge / memory_split（合并拆分也是改结构，对话里做等于让模型在无关任务里
 * 顺手重排记忆库）。两套共用同一份 store，分权靠 setup 里的 tools.restrict。
 */
export const S2_TOOLS = [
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
  'memory_report',
]

/** 收尾工具名。主流程必须恰好调一次。 */
export const REPORT_TOOL = 'memory_report'
