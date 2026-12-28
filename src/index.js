/**
 * dsh-tluo-memory —— DSH 的分层记忆插件。
 * 形态照 @yolk_vat-y/dsh-project-memory：裸 ESM JS，无构建，靠 package.json 的
 * `dsh.bundle.patch` 声明插桩行。详细架构见项目外部文档归档 tluo-memory-docs/architecture.md。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Config } from './config.js'
import { domainSpec } from './domain.js'
import { Store } from './store.js'
import { registerHooks } from './hooks.js'
import { memoryWriteToolSpec } from './tools/memory-write.js'
import { memoryMigrateToolSpec } from './tools/migrate.js'
import { s2AdminToolSpecs } from './tools/s2-admin.js'
import { createMaintenanceApi } from './maintenance.js'
import { makeScheduler } from './s2/scheduler.js'
import { buildRecallToolSpecs } from './s2/tools.js'
import { registerS2Triggers } from './s2/triggers.js'
import { registerS2Compaction } from './s2/compaction.js'
import { initUsage } from './s2/budget.js'
import { makeResident } from './recall/resident.js'
import { registerPassive } from './recall/passive.js'
import { createPinnedApi } from './pinned.js'
import { createManualMemoryApi } from './manual.js'
import { createForgetApi } from './forget.js'
import { createForgetSweeper } from './forget-sweeper.js'
import { createMergeProposalApi } from './merge-proposals.js'
import { createSplitProposalApi } from './split-proposals.js'
import { createUiBridge, registerUiBridge } from './ui-bridge.js'
// ⑦ 加强（强化闭环）由 scheduler 每次收尾调用；这里只负责把 reinforce 台账表接进 Store。
import { info, warn } from './util/log.js'

export const name = 'tluo-memory'
// `agents` 与 `sessions` 必须显式声明：Cordis 的服务代理在隔离域里对未声明的服务
// 直接抛 `cannot get property "..." without inject`，而 S2 主流程要用 agents.create
// 造整理 agent、用 sessions 枚举活会话。漏声明会让 S2 静默空转（详见 ARCHITECTURE 11.6）。
// `sessionQuery` / `workspaceRegistry`（2026-12-13 加）：timer 的会话清单要含历史会话，
// 走 sessionQuery 的持久化并集；归档过滤要读 workspaceRegistry.archivedSessionIds。
export const inject = ['storageDomain', 'llm', 'tools', 'agents', 'sessions', 'sessionQuery', 'workspaceRegistry', 'systemPrompt']
export { Config }

export async function apply(ctx, config) {
  if (!config || config.enabled === false) return

  const facility = ctx.storageDomain ?? (typeof ctx.get === 'function' ? ctx.get('storageDomain') : undefined)
  if (!facility || typeof facility.open !== 'function') {
    warn(ctx, 'apply', 'storageDomain service unavailable; plugin disabled')
    return
  }

  const domain = await facility.open(domainSpec)
  ctx.effect(() => () => {
    try {
      const p = domain.close()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch {
      /* already closed */
    }
  })

  const store = new Store({
    memories: domain.table('memories'),
    candidates: domain.table('candidates'),
    progress: domain.table('progress'),
    findings: domain.table('findings'),
    runs: domain.table('runs'),
    s2state: domain.table('s2state'),
    bplans: domain.table('bplans'),
    pins: domain.table('pins'),
    feedback: domain.table('feedback'),
    feedbackstats: domain.table('feedbackstats'),
    reinforce: domain.table('reinforce'),
    forgetlog: domain.table('forgetlog'),
    mergeproposals: domain.table('mergeproposals'),
    splitproposals: domain.table('splitproposals'),
  })
  // 所有旁挂与 S2 调用共用一份当日用量账本；失败不影响启动。
  initUsage(ctx, { store, config })
  // 启动时先重放上次进程中断/写入失败的删除意图；失败只告警，pending 与护栏保留到下次重试。
  try {
    const recovered = await store.recoverForgetJobs()
    if (recovered.recovered > 0) info(ctx, `recovered ${recovered.recovered} unfinished forget job(s)`)
    if (recovered.failed > 0) warn(ctx, 'apply', `forget recovery failed for ${recovered.failed} memory(ies); will retry`)
  } catch (err) {
    warn(ctx, 'apply', `forget recovery unavailable at startup: ${err?.message || err}`)
  }

  // ⑥ owner 人工记忆（2026-12-16 用户纠正拆成两个程序 API，均不给 agent 开工具）：
  //   - memoryManual：人工填写的**普通**记忆（origin='owner'，未置顶）→ 进 memories，
  //     照常参与 A/B/C 打分、档位与反馈；原文/摘要/关键词/归属只有 owner 能改，
  //     S2 只能打分、举旗、复核，不能合并或拆分人工记忆（2026-12-18）；
  //   - memoryPinned：显式标记 pinned 的人工文本 → 独立的 pins 表，
  //     常驻层（A）预算最高优先，S2 只读。
  const memoryManual = createManualMemoryApi({ store })
  ctx.provide?.('memoryManual', memoryManual)
  const memoryPinned = createPinnedApi({ store })
  ctx.provide?.('memoryPinned', memoryPinned)
  // ⑧ owner 显式遗忘程序接口（未来设置面板调用）；不注册为 agent 工具。
  // 自动清理有两条纯程序路径：scheduler 每次 S2 run 收尾，以及下面独立的每日轻量定时器。
  const forgetSweeper = createForgetSweeper({ store, config, ctx })
  const memoryForget = createForgetApi({ store, config, sweeper: forgetSweeper })
  ctx.provide?.('memoryForget', memoryForget)
  // owner 批准人工/系统合并申请的接口（2026-12-18）；agent 只能提交 pending 申请。
  const mergeProposals = createMergeProposalApi({ store })
  try {
    ctx.provide?.('memoryMergeProposals', mergeProposals)
  } catch (err) {
    warn(ctx, 'provide memoryMergeProposals failed', err)
  }
  // owner 批准人工记忆拆分申请的接口（2026-12-26，A4）；整理 agent 只能经 memory_split
  // 提交一条 pending 申请，不能直接拆分人工记忆，也没有批准/拒绝工具。
  const splitProposals = createSplitProposalApi({ store })
  try {
    ctx.provide?.('memorySplitProposals', splitProposals)
  } catch (err) {
    warn(ctx, 'provide memorySplitProposals failed', err)
  }
  if (config.s2ForgetSweepEnabled !== false && typeof ctx.effect === 'function') {
    ctx.effect(() => {
      forgetSweeper.start()
      return () => forgetSweeper.stop()
    })
  }

  registerHooks(ctx, { store, config })

  // ⑤ 召回 v3（+ ⑥ 使用与反馈）：
  //   A 常驻  —— 先装 owner 的 pinned 人工文本（最高优先），余下预算给 active 记忆；
  //             进 system prompt，按会话冻结、数据变才重建；注入即记 exposed；
  //   B 任务线 —— 每个用户回合开头在 agent/pre-step 拼一份「本会话相关」的消息：
  //             索引 = passive 档 ∪ 会话级 B 名单（idle 慢判断 + memory_use 快选），
  //             余额装热条目全文；内容变（或不一致很久）才追加更新版，compaction 遮蔽后重发；
  //             注入即记 exposed；
  //   C 检索  —— memory_search / memory_get / memory_use 对主对话可见（S2 角色共用同一实现，
  //             所以这几个不再在 agent 作用域重复注册，见 s2/tools.js 末尾的过滤）。
  const resident = makeResident({ store, config })
  if (config.s2ResidentEnabled !== false && typeof ctx.systemPrompt?.section === 'function') {
    ctx.effect(() =>
      ctx.systemPrompt.section({
        name: 'tluo-memory:resident',
        // 放在人格与工具说明之后、运行时上下文之前的分界上；数字故意留大，便于以后插段。
        order: 1000,
        text: (assembly) => resident.text(assembly?.session),
      }),
    )
  }
  registerPassive(ctx, { store, config })
  if (typeof ctx.tools?.register === 'function') {
    for (const spec of buildRecallToolSpecs({ store, state: {}, ctx, config })) {
      const t = defineTool(spec)
      ctx.effect(() => ctx.tools.register(t))
    }
  }

  if (typeof ctx.tools?.register === 'function') {
    const tool = defineTool(memoryWriteToolSpec({ store }))
    ctx.effect(() => ctx.tools.register(tool))
    // 工作区换路径/重开时把记忆迁过去（ARCHITECTURE 12.2.2）。
    const migrate = defineTool(memoryMigrateToolSpec({ ctx, store }))
    ctx.effect(() => ctx.tools.register(migrate))
  }

  // S2 主流程：单例 runner + 三个触发入口 + 三个管理工具。
  let runner = null
  let maintenance = null
  if (config.s2Enabled !== false) {
    // 启动对账（B4）：running + ledger.phase==='reported' → completed；running + 未报告 →
    // interrupted（可续跑）；缺恢复元数据的旧 running → orphaned/skipped。不调用模型。
    // 同时幂等应用已完成但尚未落游标的 completion；旧 store 退回 reapOrphanRuns。
    try {
      if (typeof store.reconcileRunsOnBoot === 'function') {
        const rep = await store.reconcileRunsOnBoot({ now: Date.now() })
        if (rep && (rep.reported || rep.interrupted || rep.orphaned || rep.needsReview)) {
          info(
            ctx,
            `boot run reconcile: reported=${rep.reported || 0} interrupted=${rep.interrupted || 0} orphaned=${rep.orphaned || 0} needsReview=${rep.needsReview || 0}`,
          )
        }
        if (typeof store.applyRunCompletion === 'function' && store.runs && typeof store.runs.entries === 'function') {
          for (const [id, run] of store.runs.entries()) {
            if (!run || run.status !== 'completed') continue
            const comp = run.resume && typeof run.resume === 'object' ? run.resume.completion : null
            if (!comp || comp.appliedAt) continue
            try {
              const ap = await store.applyRunCompletion(id, { now: Date.now() })
              if (ap && ap.applied) info(ctx, `applied pending completion for ${id}`)
            } catch (err) {
              warn(ctx, 'apply pending completion', err)
            }
          }
        }
      } else if (typeof store.reapOrphanRuns === 'function') {
        const n = await store.reapOrphanRuns()
        if (n) info(ctx, `reaped ${n} orphaned run(s) from a previous process`)
      }
    } catch (err) {
      warn(ctx, 'reconcile runs on boot', err)
    }
    runner = makeScheduler({ ctx, store, config, defineTool })
    // 只用 DSH 内置 compaction 服务：按 S2 会话各自的实际路由窗口判断，
    // 不引入第三方压缩插件；服务不可用时静默降级。
    registerS2Compaction(ctx)
    // 对外维护接口：主对话工具与设置面板（经 ui-bridge）共用（ARCHITECTURE 12.2 / §22）。
    maintenance = createMaintenanceApi({ ctx, store, config, runner })
    try {
      ctx.provide?.('memoryMaintenance', maintenance)
    } catch (err) {
      warn(ctx, 'provide memoryMaintenance failed', err)
    }
    registerS2Triggers(ctx, { runner, store, config })
    // 卸载时把三个常驻 agent 收掉，别留孤儿会话。
    ctx.effect(() => () => {
      runner.disposeAll().catch((err) => warn(ctx, 'dispose scheduler', err))
    })
    if (typeof ctx.tools?.register === 'function') {
      for (const spec of s2AdminToolSpecs({ store, runner, config, ctx })) {
        const t = defineTool(spec)
        ctx.effect(() => ctx.tools.register(t))
      }
    }
    info(ctx, 's2 runner ready')
  }

  // 设置面板宿主桥（2026-12-18）：只编排 owner 级白名单操作，经宿主鉴权与同源检查后执行。
  const uiBridge = createUiBridge({
    store,
    config,
    manual: memoryManual,
    pinned: memoryPinned,
    forget: memoryForget,
    mergeProposals,
    splitProposals,
    runner,
    maintenance,
    ctx,
    // 配置修改走宿主 configEditor（校验 + 写 profile + 重启插件）；服务缺失时面板只读。
    // 用 getter 每次现取，避免在插件 apply 早期服务尚未就绪时把 null 缓存下来。
    getConfigEditor: () => (typeof ctx.get === 'function' ? ctx.get('configEditor') : null),
    configEntry: ctx.fiber?.entry || null,
  })
  try {
    registerUiBridge(ctx, uiBridge)
  } catch (err) {
    warn(ctx, 'register ui bridge failed', err)
  }

  info(
    ctx,
    `ready (mode=${config.mode}, audit=${config.auditEnabled}, verify=${config.verifyEnabled}, s2=${config.s2Enabled !== false}, autoTriggers=${config.s2AutoTriggers === true})`,
  )
}
