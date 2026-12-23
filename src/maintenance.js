/**
 * 维护接口（ARCHITECTURE 12.2）：插件对外的唯一「整理一次」入口。
 *
 * 为什么单独抽出来：2026-12-14 用户裁定——manual 入口从"一个工具"改成**接口**，
 * 同时提供给主对话（`memory_s2_run` 工具）与设置面板（后续开发），并支持
 * 某一会话 / 某一工作区 / 全量三种范围。设置面板拿不到工具，只能拿服务，
 * 所以服务必须是服务层，工具只是它的消费者之一。
 *
 * 暴露方式：`ctx.provide('memoryMaintenance', api)`；宿主或客户端插件用
 * `ctx.get('memoryMaintenance')` 取。触发后由调度器按范围交给对应角色
 * （session→idle、workspace→backlog、all→timer），owner 来源的任务优先级最高。
 */
export function createMaintenanceApi({ ctx, store, config, runner }) {
  return {
    /**
     * 触发一次整理。同步校验范围，成功则入队。
     * @param scope 会话范围：`session` / `workspace` / `all`。
     * @param sessionId `scope=session` 时必填。
     * @param cwd `scope=workspace` 时的工作区路径（缺省用当前会话的 cwd）。
     * @param source 触发来源：`owner`（主对话/设置面板，默认）或 `auto`。
     * @returns `{accepted, status, detail}`；`accepted=false` 时 detail 是人话原因。
     */
    async trigger({ scope = 'session', sessionId = '', cwd = '', source = 'owner' } = {}) {
      if (config.s2Enabled === false) return { accepted: false, status: 'disabled', detail: 's2Enabled=false' }
      const kind = ['session', 'workspace', 'all'].includes(scope) ? scope : 'session'
      if (kind === 'session' && !sessionId) {
        return { accepted: false, status: 'invalid', detail: 'scope=session 需要 sessionId' }
      }
      // 面板 owner 已在确认框里明确看到花费异常并选择继续：这次点击就是确认，
      // 接受当前实际花费为新基线后再入队。主对话工具（source='tool'）和自动触发
      // 不会走这条路径，仍须遵守用量暂停，避免模型绕过 owner 的停机决定。
      if (source === 'owner' && store?.getS2State?.()?.usageGuard?.paused) {
        if (typeof store.ackUsageGuard !== 'function') {
          return { accepted: false, status: 'blocked', detail: 'usage guard paused: owner confirmation is unavailable' }
        }
        const guard = await store.ackUsageGuard(Date.now())
        if (!guard || guard.paused) {
          return { accepted: false, status: 'blocked', detail: 'usage guard paused: owner confirmation failed' }
        }
      }
      const result = await runner.trigger({
        scope: kind,
        sessionId,
        cwd,
        priority: source === 'auto' ? 'auto' : 'owner',
      })
      const status = result?.status || 'queued'
      const accepted = typeof result?.accepted === 'boolean'
        ? result.accepted === true && status !== 'skipped' && status !== 'blocked'
        : status !== 'skipped' && status !== 'blocked'
      return { accepted, status, detail: result?.detail || '' }
    },
    /** 只读快照：设置面板与 `memory_s2_status` 共用（不调模型、不写库）。 */
    snapshot() {
      return {
        running: runner.snapshot(),
        lastRun: runner.lastRun || null,
        usage: runner.usageSnapshot ? runner.usageSnapshot() : null,
        autoBackoff: runner.autoBackoff ? runner.autoBackoff() : null,
      }
    },
    /** owner 已核对异常花费，接受当前用量作为新的预期基线并恢复调用。 */
    async acknowledgeUsage() {
      if (!store?.ackUsageGuard) return null
      return store.ackUsageGuard(Date.now())
    },
  }
}
