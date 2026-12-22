/**
 * S2 的管理工具（人/对话 agent 用的入口，与主流程的工具不同）：
 *   memory_s2_status   —— 看主流程状态与积压
 *   memory_s2_run      —— 手动跑一次（指定范围）
 *   memory_s2_findings —— 看存量审查报出来的问题
 *   memory_s2_archive  —— 工作区关闭后的存档/迁移（ARCHITECTURE 12.2.2）
 *
 * 注册在插件作用域（对话 agent 能看到），因为它们不读会话原文、
 * 只操作记忆库，主对话里用它们是安全的。
 */
import { archiveClosedWorkspaceMemories, migrateWorkspaceMemories, revertWorkspaceMemories } from '../s2/archive.js'

export function s2AdminToolSpecs({ store, runner, config, ctx }) {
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
            pendingMergeProposals: { type: 'number', description: '等待 owner 审批的合并申请数' },
          },
        },
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      async execute() {
        const s = store.stats()
        const flagged = store.flaggedMemories().length
        const findings = store.openFindings().length
        const pendingMergeProposals = (store.listMergeProposals?.({ status: 'pending' }) || []).length
        const state = store.getS2State()
        const last = state.lastFullScanAt ? new Date(state.lastFullScanAt).toISOString() : '从未'
        const lines = [
          `记忆 ${s.memories} 条（待复核/被举旗 ${flagged} 条）`,
          `候选 ${s.candidates} 条（未审核 ${s.pending} 条）`,
          `未处理的审查结论 ${findings} 条`,
          `等待 owner 审批的合并申请 ${pendingMergeProposals} 条`,
          `上次全量整理：${last}`,
          `整理流程：${runner.busy ? '正在运行' : '空闲'}（模式 ${config.mode}）`,
        ]
        // 上一次运行的结局必须露出来。此前两次超时失败在状态里完全看不见，
        // 只有翻存储文件的 runs 表才能发现。
        const lr = runner.lastRun
        if (lr) {
          const dur = lr.endedAt ? Math.round((lr.endedAt - lr.startedAt) / 1000) : null
          lines.push(
            `上次运行：${lr.status}${dur != null ? ` · ${dur}s` : ''} · 改动 ${lr.changes} 处 · 审查 ${lr.findings} 条` +
              (lr.detail ? `\n  ${String(lr.detail).slice(0, 200)}` : ''),
          )
          // 程序侧计数单独一行：拼进 detail 会被下面的 200 字符裁掉（12.3）。
          const side = lr.side
          if (side && (side.keywords || side.archived)) {
            lines.push(`  程序附加：关键词 ${side.keywords || 0} 条 · 存档 ${side.archived || 0} 条`)
          }
          // 审查的"跑了但没审"必须与"审了没毛病"区分开：
          // scanned 是真正送进模型的记忆条数，error 是没跑起来的原因。
          const sc = lr.scan
          if (sc) {
            const why = sc.error ? `（${sc.error}）` : ''
            lines.push(
              `  审查明细：送审 ${sc.scanned} 条 / ${sc.batches} 批` +
                (sc.failed ? ` · 失败 ${sc.failed} 批` : '') +
                (sc.splits ? ` · 拆半 ${sc.splits} 批` : '') +
                why +
                (sc.route ? ` · 路由 ${sc.route}` : ''),
            )
          }
        }
        const guard = state.usageGuard
        if (guard?.paused) {
          lines.push(`⚠ 记忆模型调用已暂停，等待 owner 在面板确认：${guard.reason || '花费超出事前预期'}`)
        }
        return {
          text: lines.join('\n'),
          memories: s.memories,
          flagged,
          pending: s.pending,
          openFindings: findings,
          pendingMergeProposals,
        }
      },
    },

    {
      name: 'memory_s2_run',
      description:
        '触发一次记忆整理（owner 显式下发，优先级最高）。范围：当前会话 / 当前工作区 / 全库。' +
        '\n与设置面板触发的是同一个维护接口；整理在后台跑，工具立即返回。' +
        '\n用 memory_s2_status 看进度。',
      parameters: {
        scope: {
          type: 'string',
          description: '可选：session = 只整理当前会话；workspace = 只整理当前工作区；all = 全库。缺省 workspace',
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
        const sessionId = session?.id || ''
        // 走维护接口（与设置面板同一条路）；接口没暴露时退回 runner，保证工具本身可用。
        const api = ctx?.get?.('memoryMaintenance')
        const job =
          kind === 'session'
            ? { scope: 'session', sessionId, cwd }
            : kind === 'all'
              ? { scope: 'all', cwd: '' }
              : { scope: 'workspace', cwd }
        // 入队本身很快（只挑选会话 + 提交），可以等；真正跑整理在后台。
        const call = api
          ? api.trigger({ ...job, source: 'tool' })
          : runner.manual({ kind, sessionId: kind === 'session' ? sessionId : '', cwd: kind === 'all' ? '' : cwd })
        const result = await call
        if (result && result.accepted === false) {
          return { accepted: false, text: `未入队：${result.detail || result.status || 'unknown'}` }
        }
        return {
          accepted: true,
          text: `已排入整理队列（范围：${job.scope}，owner 优先级）。用 memory_s2_status 查看进度。`,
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

    {
      name: 'memory_s2_archive',
      description:
        '工作区关闭后的记忆存档与迁移（ARCHITECTURE 12.2.2）。' +
        '\naction=run：按 DSH 官方工作区成员与归档状态同步派生记忆的存档/恢复（timer 每轮开头也会自动做一次）。' +
        '\naction=migrate：把旧工作区/旧会话的派生记忆迁到已注册的目标工作区并恢复召回；all 只含源工作区的官方直接成员会话，源工作区已删除时用 scope=session + 源会话 id；建议先 dryRun。' +
        '\naction=revert：把已迁移的记忆还原到原工作区（**仅供调测**，默认关闭，需配置 s2AllowRevert=true）。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          description: 'run = 执行一次存档；migrate = 迁移；revert = 撤销迁移（仅调测）',
          enum: ['run', 'migrate', 'revert'],
        },
        from: { type: 'string', description: 'migrate/revert 时的源工作区路径；scope=session 或源工作区已删除时填源会话 id' },
        to: { type: 'string', description: 'migrate 时的目标工作区路径，须已注册；缺省用当前会话所属工作区的 cwd' },
        scope: { type: 'string', description: 'all=旧路径 project + 源工作区直接成员的 task（缺省）；workspace=只迁 project；session=按源会话 id 只迁 task', enum: ['all', 'workspace', 'session'] },
        dryRun: { type: 'boolean', description: 'migrate 时只统计候选，不写库' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            archived: { type: 'number', description: 'run 时存档条数' },
            moved: { type: 'number', description: 'migrate 时实际迁移条数' },
            candidates: { type: 'number', description: 'migrate 时匹配到的候选条数' },
            text: { type: 'string' },
          },
        },
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      async execute(args, exec) {
        const action = ['migrate', 'revert'].includes(args?.action) ? args.action : 'run'
        if (action === 'run') {
          const r = await archiveClosedWorkspaceMemories({ ctx, store })
          const text = r.skipped
            ? `未执行存档：${r.skipped}`
            : `已存档 ${r.archived} 条（归属工作区已关闭）；候选 ${r.candidates ?? r.archived} 条。`
          return { archived: r.archived, moved: 0, candidates: r.candidates ?? 0, text }
        }
        if (action === 'revert') {
          if (config?.s2AllowRevert !== true) {
            return {
              archived: 0,
              moved: 0,
              candidates: 0,
              text: 'revert 仅供调测，默认关闭：把配置 s2AllowRevert 设为 true 并重启后再用。',
            }
          }
          const from = String(args?.from || '').trim()
          const to = String(args?.to || exec?.agent?.session?.header?.cwd || '').trim()
          const r = await revertWorkspaceMemories({ ctx, store, from, to })
          return {
            archived: r.archived,
            moved: r.reverted,
            candidates: r.reverted + r.archived,
            text: `已还原 ${r.reverted} 条，重新存档 ${r.archived} 条。`,
          }
        }
        const from = String(args?.from || '').trim()
        if (!from) throw new Error('from is required for action=migrate')
        const to = String(args?.to || exec?.agent?.session?.header?.cwd || '').trim()
        if (!to) throw new Error('to is required: no current workspace and no explicit target')
        const scope = ['all', 'workspace', 'session'].includes(args?.scope) ? args.scope : 'all'
        const r = await migrateWorkspaceMemories({ ctx, store, from, to, scope, dryRun: args?.dryRun === true })
        if (r.error) return { archived: 0, moved: 0, candidates: 0, text: '迁移未执行：' + r.error }
        const text =
          args?.dryRun === true
            ? `试运行：${from} → ${to}，匹配 ${r.candidates} 条，未写库。`
            : `已迁移 ${r.moved} 条：${from} → ${to}（scope=${scope}）。`
        return { archived: 0, moved: r.moved, candidates: r.candidates, text }
      },
    },
  ]
}
