import { randomUUID } from 'node:crypto'
import { LIMITS, PIN_SCOPES } from './schema.js'
import { normalizePath } from './s2/sources.js'

/**
 * ⑥ 人工置顶记忆（pinned，2026-12-16 用户拍板）。
 *
 * 它不是 memories 上的布尔位，也**不是全部 owner 人工记忆**（2026-12-16 用户纠正）：
 * 只有 owner 在设置面板里**显式标记置顶（pinned）**的人工文本才进这里，
 * 存在独立的 `pins` 表，按作用域生效；未置顶的人工记忆走 `memories` + `origin='owner'`
 * （见 `src/manual.js` / ctx: memoryManual），照常参与打分与档位：
 * - global：所有会话的常驻层（A）都带上；
 * - workspace：只在 cwd 归一化后相同的工作区会话生效；
 * - session：只在指定会话生效（排序上更具体者优先）。
 *
 * 常驻层预算优先级最高：先装 pinned，剩余字符预算才留给 active 记忆。
 * 写入只来自 owner 面板（以后开发）；这里提供置顶程序 API（ctx: memoryPinned），
 * 不开放给任何 agent 工具。
 */

export const PIN_LABELS = { global: '全局', workspace: '本项目', session: '本会话' }

/** 作用域键归一化：global 永远空串；workspace 用 normalizePath；session 去首尾空白。 */
export function normalizeScopeKey(scope, scopeKey) {
  if (scope === 'global') return ''
  const raw = String(scopeKey ?? '').trim()
  if (scope === 'workspace') return normalizePath(raw)
  return raw
}

/** 展示标签：「pinned · 全局 / 本项目 / 本会话」。 */
export function pinLabel(scope) {
  return `pinned · ${PIN_LABELS[scope] || scope}`
}

/** 常驻块里的一行：不截断文本、不附 id（它是 owner 的人话，不是给模型查表的索引）。 */
export function pinLine(pin) {
  const text = String(pin?.content ?? '').replace(/\s+/g, ' ').trim()
  return `- [${pinLabel(pin?.scope)}] ${text}`
}

/**
 * 解析某个会话真正生效的 pins，按「具体优先」排序：session → workspace → global，
 * 同作用域按创建时间升序、id 字典序。
 */
export function resolvePinned(store, { sessionId = '', cwd = '' } = {}) {
  const lib = (typeof store?.listPins === 'function' ? store.listPins() : []) || []
  const cwdNorm = cwd ? normalizePath(cwd) : ''
  const out = lib.filter((p) => {
    if (!p || typeof p.content !== 'string') return false
    if (p.scope === 'global') return true
    if (p.scope === 'workspace') return Boolean(cwdNorm) && normalizePath(p.scopeKey) === cwdNorm
    if (p.scope === 'session') return Boolean(sessionId) && p.scopeKey === sessionId
    return false
  })
  const rank = { session: 0, workspace: 1, global: 2 }
  out.sort((a, b) => {
    const d = (rank[a.scope] ?? 9) - (rank[b.scope] ?? 9)
    if (d !== 0) return d
    const t = (a.createdAt || 0) - (b.createdAt || 0)
    if (t !== 0) return t
    return String(a.id).localeCompare(String(b.id))
  })
  return out
}

/**
 * 给宿主 / 设置面板用的程序 API：ctx.get('memoryPinned')。
 * set 无 id 则新建；传 id 则原地更新（保留 createdAt）。remove 返回是否删掉了。
 */
export function createPinnedApi({ store }) {
  function list({ scope, scopeKey } = {}) {
    let items = store.listPins()
    if (scope) {
      items = items.filter((p) => p.scope === scope)
      if (scopeKey != null) {
        const norm = normalizeScopeKey(scope, scopeKey)
        items = items.filter((p) => normalizeScopeKey(p.scope, p.scopeKey) === norm)
      }
    }
    return items
  }

  async function set({ id, scope, scopeKey, content } = {}) {
    if (!PIN_SCOPES.includes(scope)) {
      throw new Error(`scope must be one of ${PIN_SCOPES.join('|')}`)
    }
    const text = String(content ?? '').trim()
    if (!text) throw new Error('pinned content is required')
    if (text.length > LIMITS.pinnedChars) {
      throw new Error(`pinned content too long (${text.length} > ${LIMITS.pinnedChars} chars)`)
    }
    const key = normalizeScopeKey(scope, scopeKey)
    if (scope !== 'global' && !key) {
      throw new Error(`scopeKey is required for scope=${scope}`)
    }
    if (id) {
      const cur = store.getPin(id)
      if (!cur) throw new Error(`pinned item not found: ${id}`)
    }
    return store.savePin({
      id: id || 'pin-' + randomUUID(),
      scope,
      scopeKey: key,
      content: text,
    })
  }

  async function remove(id) {
    return store.removePin(id)
  }

  function resolve({ sessionId = '', cwd = '' } = {}) {
    return resolvePinned(store, { sessionId, cwd })
  }

  return { list, set, remove, resolve }
}
