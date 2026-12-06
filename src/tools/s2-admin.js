/**
 * S2 的三个管理工具（人/对话 agent 用的入口，与主流程的十个工具不同）：
 *   memory_s2_status  —— 看主流程状态与积压
 *   memory_s2_run     —— 手动跑一次（指定范围）
 *   memory_s2_findings —— 看存量审查报出来的问题
 *
 * 这三个注册在插件作用域（对话 agent 能看到），因为它们不读会话原文、
 * 只操作记忆库，主对话里用它们是安全的。
 */
export function s2AdminToolSpecs({ store, runner, config }) {
  return [
    {
      name: 'memory_s2_status',
      description: '查看记忆库与整理流程的状态：记忆条数、待复核/被举旗条数、积压候选、上次整理时间。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', description: '给人看的摘要' },
            memories: { type: 'number' },
            flagged: { type: 'number' },
            pending: { type: 'number' },
            openFindings: { type: 'number' },
          },
        },
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      async execute() {
        const s = store.stats()
        const flagged = store.flaggedMemories().length
        const findings = store.openFindings().length
        const state = store.getS2State()
        const last = state.lastFullScanAt ? new Date(state.lastFullScanAt).toISOString() : '从未'
        const lines = [
          `记忆 ${s.memories} 条（待复核/被举旗 ${flagged} 条）`,
          `候选 ${s.candidates} 条（未审核 ${s.pending} 条）`,
          `未处理的审查结论 ${findings} 条`,
          `上次全量整理：${last}`,
          `整理流程：${runner.busy ? '正在运行' : '空闲'}（模式 ${config.mode}）`,
        ]
        // 上一次运行的结局必须露出来。此前两次超时失败在状态里完全看不见，
        // 只有翻存储文件的 runs 表才能发现。
        const lr = runner.lastRun
        if (lr) {
          const dur = lr.endedAt ? Math.round((lr.endedAt - lr.startedAt) / 1000) : null
          lines.push(
            `上次运行：${lr.status}${dur != null ? ` · ${dur}s` : ''} · 改动 ${lr.changes} 处` +
              (lr.detail ? `\n  ${String(lr.detail).slice(0, 200)}` : ''),
          )
        }
        return {
          text: lines.join('\n'),
          memories: s.memories,
          flagged,
          pending: s.pending,
          openFindings: findings,
        }
      },
    },

    {
      name: 'memory_s2_run',
      description:
        '手动触发一次记忆整理。可以只整理当前工作区，或只整理指定会话。' +
        '\n整理在后台跑，工具立即返回；用 memory_s2_status 看进度。',
      parameters: {
        scope: {
          type: 'string',
          description: '可选：workspace = 只整理当前工作区；session = 只整理当前会话；all = 全库。缺省 workspace',
          enum: ['workspace', 'session', 'all'],
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { accepted: { type: 'boolean' }, text: { type: 'string' } },
        },
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session
        const kind = ['workspace', 'session', 'all'].includes(args?.scope) ? args.scope : 'workspace'
        const cwd = session?.header?.cwd || ''
        const ids = kind === 'session' && session?.id ? [session.id] : []
        // 不 await：整理可能跑好几分钟，工具调用不该卡住对话。
        runner
          .submit({
            trigger: 'manual',
            scope: 'manual:' + kind + ':' + (kind === 'session' ? session?.id : cwd),
            cwd: kind === 'all' ? '' : cwd,
            sessionIds: ids,
          })
          .catch(() => {})
        return {
          accepted: true,
          text: `已排入整理队列（范围：${kind}）。用 memory_s2_status 查看进度。`,
        }
      },
    },

    {
      name: 'memory_s2_findings',
      description: '查看存量审查报出来的问题（冲突、过时、冗余、错域、模糊、待复核积压）。',
      parameters: {
        limit: { type: 'number', description: '最多返回几条，缺省 10' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { total: { type: 'number' }, text: { type: 'string' } },
        },
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      async execute(args) {
        const limit = Math.max(1, Math.min(50, Number(args?.limit) || 10))
        const list = store.openFindings()
        if (list.length === 0) return { total: 0, text: '（没有未处理的审查结论）' }
        const rows = list.slice(0, limit).map((f, i) => {
          const label = {
            conflict: '冲突',
            'stale-fact': '过时',
            redundant: '冗余',
            misplaced: '错域',
            vague: '模糊',
            'review-backlog': '待复核积压',
          }[f.type] || f.type
          const ids = f.memoryIds.join(' / ')
          return `${i + 1}. [${label}] ${f.summary}\n   涉及：${ids}\n   建议：${f.suggestedAction}`
        })
        return {
          total: list.length,
          text: `共 ${list.length} 条未处理，显示前 ${Math.min(limit, list.length)} 条：\n\n` + rows.join('\n'),
        }
      },
    },
  ]
}
