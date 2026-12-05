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
export const inject = ['storageDomain', 'llm', 'tools']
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
