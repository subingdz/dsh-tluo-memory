/**
 * dsh-tluo-memory —— DSH 的分层记忆插件。
 * 形态照 @yolk_vat-y/dsh-project-memory：裸 ESM JS，无构建，靠 package.json 的
 * `dsh.bundle.patch` 声明插桩行。见 docs/ARCHITECTURE.md。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Config } from './config.js'
import { domainSpec } from './domain.js'
import { Store } from './store.js'
import { registerHooks } from './hooks.js'
import { memoryWriteToolSpec } from './tools/memory-write.js'
import { s2AdminToolSpecs } from './tools/s2-admin.js'
import { makeRunner } from './s2/runner.js'
import { registerS2Triggers } from './s2/triggers.js'
import { info, warn } from './util/log.js'

export const name = 'tluo-memory'
// `agents` 与 `sessions` 必须显式声明：Cordis 的服务代理在隔离域里对未声明的服务
// 直接抛 `cannot get property "..." without inject`，而 S2 主流程要用 agents.create
// 造整理 agent、用 sessions 枚举活会话。漏声明会让 S2 静默空转（详见 ARCHITECTURE 11.6）。
export const inject = ['storageDomain', 'llm', 'tools', 'agents', 'sessions']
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
  })

  registerHooks(ctx, { store, config })

  if (typeof ctx.tools?.register === 'function') {
    const tool = defineTool(memoryWriteToolSpec({ store }))
    ctx.effect(() => ctx.tools.register(tool))
  }

  // S2 主流程：单例 runner + 三个触发入口 + 三个管理工具。
  if (config.s2Enabled !== false) {
    // 先把上一进程遗留的 running 收掉：运行态只在内存里，进程没了就没人推进这些记录。
    try {
      const n = await store.reapOrphanRuns()
      if (n) info(ctx, `reaped ${n} orphaned run(s) from a previous process`)
    } catch (err) {
      warn(ctx, 'reap orphan runs', err)
    }
    const runner = makeRunner({ ctx, store, config, defineTool })
    registerS2Triggers(ctx, { runner, store, config })
    if (typeof ctx.tools?.register === 'function') {
      for (const spec of s2AdminToolSpecs({ store, runner, config })) {
        const t = defineTool(spec)
        ctx.effect(() => ctx.tools.register(t))
      }
    }
    info(ctx, 's2 runner ready')
  }

  info(
    ctx,
    `ready (mode=${config.mode}, audit=${config.auditEnabled}, verify=${config.verifyEnabled}, s2=${config.s2Enabled !== false})`,
  )
}
