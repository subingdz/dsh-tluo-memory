/**
 * `memory_migrate` 工具：把旧工作区（或某个会话）的记忆迁到当前工作区并恢复。
 *
 * 与 `memory_save` 的区别：那个是新增，这个是**改归属**。场景是工作区被关掉、
 * 路径变了、或用户换了个工作区继续做同一件事——记忆本身没变，变的只是它属于谁。
 * 存档（`archivedAt`）在这里会被清掉，所以迁完就能重新被召回。
 */
import { migrateWorkspaceMemories } from '../s2/archive.js'

export function memoryMigrateToolSpec({ ctx, store }) {
  return {
    name: 'memory_migrate',
    description:
      '把某个旧工作区（或某个会话）的记忆迁到当前工作区。' +
      '\n用于：工作区路径变了、工作区被关掉后重新打开、或用户换工作区继续做同一件事。' +
      '\n迁移会清掉存档标记，迁完立即参与召回；建议先 dryRun 看条数。',
    parameters: {
      from: {
        type: 'string',
        required: true,
        description: '源工作区路径；scope=session 时填源会话 id',
      },
      to: {
        type: 'string',
        description: '目标工作区路径；缺省用当前会话的 cwd',
      },
      scope: {
        type: 'string',
        description: 'all=工作区记忆 + 该区会话记忆（缺省）；workspace=只迁 project 域；session=只迁 task 域',
        enum: ['all', 'workspace', 'session'],
      },
      dryRun: { type: 'boolean', description: 'true 只统计候选条数，不写库' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          moved: { type: 'number', description: '实际迁移条数' },
          candidates: { type: 'number', description: '匹配到的候选条数' },
          text: { type: 'string', description: '给模型看的一句话结果' },
        },
      },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args, exec) {
      const from = String(args?.from || '').trim()
      if (!from) throw new Error('from is required: pass the source workspace path')
      const to = String(args?.to || exec?.agent?.session?.header?.cwd || '').trim()
      if (!to) throw new Error('to is required: no current workspace and no explicit target')
      const scope = ['all', 'workspace', 'session'].includes(args?.scope) ? args.scope : 'all'
      const dryRun = args?.dryRun === true
      const r = await migrateWorkspaceMemories({ ctx, store, from, to, scope, dryRun })
      if (r.error) return { moved: 0, candidates: 0, text: '迁移未执行：' + r.error }
      const text = dryRun
        ? `试运行：from=${from} → to=${to}，匹配 ${r.candidates} 条，未写库。`
        : `已迁移 ${r.moved} 条：from=${from} → to=${to}（scope=${scope}）。`
      return { moved: r.moved, candidates: r.candidates, text }
    },
  }
}
