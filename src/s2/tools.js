/**
 * S2 主流程 agent 的十个工具。
 *
 * 这些工具**只**注册在整理 agent 自己的 agentCtx 上（`setup` 回调里），
 * 对话侧的会话 agent 看不到它们——对话 agent 只有 `memory_write`。
 * 共用同一份 store 与同一套 CAS 写路径，所以两边写同一条记忆不会互相覆盖。
 *
 * 权限分权（ARCHITECTURE 3.2）：主流程能判死（memory_forget），对话 agent 也能；
 * 但 ①（pre-step 复核）只能走 questionMemory。见 memory-write.js 的注释。
 */
import { fingerprintOf, shortId } from '../util/fingerprint.js'
import { collectTurns, buildClean, clampMaterial } from '../util/session-material.js'
import { readSessionEvents } from './sources.js'

const DOMAIN_ENUM = ['owner', 'project', 'task']

function dom(v) {
  return DOMAIN_ENUM.includes(v) ? v : 'project'
}

/** 把记忆压成审查用的精简对象（只留判据需要的字段，省 token）。 */
export function digest(m) {
  return {
    id: m.id,
    domain: m.domain,
    domainKey: m.domainKey,
    summary: m.summary,
    content: m.content,
    confidence: m.confidence,
    validity: m.validity,
    questioned: !!m.questioned,
    needsReview: !!m.needsReview,
    updatedAt: m.updatedAt,
    provenance: m.provenance,
  }
}

export function buildS2ToolSpecs({ store, state, ctx }) {
  /** 本次运行内累计的改动数，memory_report 汇报用。 */
  const bump = () => {
    state.changes++
  }

  return [
    {
      name: 'memory_search',
      description:
        '检索长期记忆。按关键词匹配正文与摘要，每行开头就是记忆 id——要读全文就拿这个 id 调 memory_get。' +
        '\n必须给 query，不能空查。按 owner / project / task 过滤可选。',
      parameters: {
        query: { type: 'string', required: true, description: '关键词，用空格分隔多个词' },
        domain: { type: 'string', description: '可选，限定领域', enum: DOMAIN_ENUM },
        domainKey: { type: 'string', description: '可选，限定领域键（工作区路径或会话 id）' },
        limit: { type: 'number', description: '可选，最多返回几条，缺省 20' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            total: { type: 'number', description: '命中的总数' },
            lines: {
              type: 'array',
              description: '命中的记忆摘要行',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  line: { type: 'string', description: '带标记的一行' },
                },
              },
            },
          },
        },
        /**
         * render 是模型唯一能看到的文本。id 必须出现在这里。
         *
         * 曾经只拼 `l.line`（标记行），id 虽然放进了结构化 output，却从没进过
         * 模型视野；于是整理 agent 想读某条的全文时只能靠猜 id，实测一轮里
         * 连猜 20 次 `memory_get`（"review-backlog 阈值"/"mem-1"/"m00001"…）
         * 全部落空，130 次工具调用里大半是这种空转（ARCHITECTURE 11.9）。
         */
        render: (_a, v) =>
          [
            {
              type: 'text',
              text: v.lines.length
                ? `共 ${v.total} 条命中（显示 ${v.lines.length} 条），首列是 id：\n` +
                  v.lines.map((l) => `- ${l.id}  ${l.line}`).join('\n')
                : '（无命中）',
            },
          ],
      },
      async execute(args) {
        const q = String(args?.query || '').trim()
        if (!q) throw new Error('query is required: pass keywords to search for')
        const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
        const limit = Math.max(1, Math.min(100, Number(args?.limit) || 20))
        const hits = []
        for (const [id, m] of store.memories.entries()) {
          if (m.mergedInto) continue
          if (args?.domain && m.domain !== args.domain) continue
          if (args?.domainKey && m.domainKey !== args.domainKey) continue
          const hay = (m.content + ' ' + m.summary).toLowerCase()
          let score = 0
          for (const t of terms) if (hay.includes(t)) score++
          if (score === 0) continue
          hits.push({ score, m: { id, ...m } })
        }
        hits.sort((a, b) => b.score - a.score || b.m.confidence - a.m.confidence)
        return {
          total: hits.length,
          lines: hits.slice(0, limit).map((h) => ({ id: h.m.id, line: lineOf(h.m) })),
        }
      },
    },

    {
      name: 'memory_get',
      description: '按 id 读一条记忆的全文与全部字段。改动前先读，避免凭摘要误判。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '记忆 id' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            found: { type: 'boolean' },
            text: { type: 'string', description: '格式化后的完整内容' },
          },
        },
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      async execute(args) {
        const m = store.getMemory(String(args?.memoryId || ''))
        if (!m) return { found: false, text: '（没找到这条记忆）' }
        return { found: true, text: formatFull(m) }
      },
    },

    {
      name: 'memory_source',
      description:
        '按记忆的来源指针回到会话日志，读那一段的原始内容。' +
        '\n改动前想核对原话时用它——摘要可能失准，原文不会。' +
        '\n需要 sessionId 与 seq 区间，都在 memory_get 的"来源"一行里。',
      parameters: {
        sessionId: { type: 'string', description: '会话 id；缺省用这条记忆自己的来源会话' },
        seqStart: { type: 'number', description: '起始 seq（含）' },
        seqEnd: { type: 'number', description: '结束 seq（含）' },
        memoryId: { type: 'string', description: '可选：传记忆 id 则自动用它的来源指针' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            found: { type: 'boolean' },
            text: { type: 'string' },
            turns: { type: 'number' },
          },
        },
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      async execute(args) {
        let sessionId = String(args?.sessionId || '')
        let a = Number(args?.seqStart)
        let b = Number(args?.seqEnd)
        if (args?.memoryId) {
          const m = store.getMemory(String(args.memoryId))
          if (!m) throw new Error('memory not found: ' + args.memoryId)
          sessionId = m.provenance?.sessionId || sessionId
          if (!Number.isFinite(a)) a = Number(m.provenance?.seqStart)
          if (!Number.isFinite(b)) b = Number(m.provenance?.seqEnd)
        }
        if (!sessionId || !Number.isFinite(a) || !Number.isFinite(b)) {
          throw new Error('need sessionId + seqStart + seqEnd, or a memoryId that has provenance')
        }
        const { events } = await readSessionEvents(ctx, sessionId)
        const clipped = events.filter((e) => typeof e.seq === 'number' && e.seq >= a && e.seq <= b)
        if (clipped.length === 0) return { found: false, text: '（这段 seq 区间没有内容）', turns: 0 }
        const turns = collectTurns(clipped)
        const body = turns
          .map((t) => '—— 第 ' + t.turn + ' 轮（seq ' + t.startSeq + '–' + t.endSeq + '，' + (t.reason || '?') + '）——\n' + buildClean(t))
          .join('\n\n')
        return {
          found: true,
          text: clampMaterial(body || '（这段区间没有可读的对话内容）', 12000),
          turns: turns.length,
        }
      },
    },

    {
      name: 'memory_save',
      description:
        '新增一条记忆。写之前先 memory_search，别新建近似条目。' +
        '\n置信度：直接看到用户原话 0.6，多方印证 0.8；凭推断的最高 0.5。',
      parameters: {
        content: { type: 'string', required: true, description: '一条能独立看懂的事实/决定/约定，不要照抄对话原文' },
        summary: { type: 'string', description: '一行标题，60 字以内' },
        domain: { type: 'string', description: 'owner / project / task，缺省 project', enum: DOMAIN_ENUM },
        domainKey: { type: 'string', description: 'project 填工作区绝对路径；task 填会话 id；owner 留空' },
        confidence: { type: 'number', description: '0–1，缺省 0.6' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            status: { type: 'string' },
          },
        },
        render: (_a, v) => [{ type: 'text', text: `已记下：${v.id}` }],
      },
      async execute(args) {
        const content = String(args?.content || '').trim()
        if (!content) throw new Error('content is required')
        const domain = dom(args?.domain)
        const rec = await store.createMemory({
          domain,
          domainKey: resolveKey(domain, args?.domainKey, state.cwd),
          content,
          summary: args?.summary || content.slice(0, 40),
          confidence: typeof args?.confidence === 'number' ? args.confidence : 0.6,
          validity: 'valid',
          needsReview: false,
          provenance: { sessionId: state.taskSessionId, seqStart: 0, seqEnd: 0 },
          sessionId: state.taskSessionId,
        })
        bump()
        return { id: rec.id, status: 'created' }
      },
    },

    {
      name: 'memory_update',
      description:
        '改一条已有记忆：正文、摘要、领域、置信度、有效性。' +
        '\n只改确实错的部分，没提到的字段保持原样。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '记忆 id' },
        content: { type: 'string', description: '新的完整正文；不传则不改' },
        summary: { type: 'string', description: '新的一行摘要' },
        domain: { type: 'string', description: '新领域', enum: DOMAIN_ENUM },
        domainKey: { type: 'string', description: '新的领域键' },
        confidence: { type: 'number', description: '新置信度 0–1' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string' }, status: { type: 'string' } },
        },
        render: (_a, v) => [{ type: 'text', text: `已更新：${v.id}` }],
      },
      async execute(args) {
        const id = String(args?.memoryId || '')
        const cur = store.getMemory(id)
        if (!cur) throw new Error('memory not found: ' + id)
        const patch = {}
        if (typeof args?.content === 'string' && args.content.trim()) {
          patch.content = args.content.trim()
          patch.fingerprint = fingerprintOf(patch.content)
        }
        if (typeof args?.summary === 'string' && args.summary.trim()) patch.summary = args.summary.trim()
        if (typeof args?.domain === 'string') patch.domain = dom(args.domain)
        if (typeof args?.domainKey === 'string') patch.domainKey = args.domainKey
        if (typeof args?.confidence === 'number') patch.confidence = Math.max(0, Math.min(1, args.confidence))
        if (Object.keys(patch).length === 0) return { id, status: 'unchanged' }
        await store.patchMemory(id, patch)
        bump()
        return { id, status: 'updated' }
      },
    },

    {
      name: 'memory_merge',
      description:
        '把几条同域记忆并入一条。keep 是要保留的那条，merge 是并进去的其余 id。' +
        '\n合并后置信度取被合并各条的最低值；任何一条被举旗，合并后仍被举旗。',
      parameters: {
        keep: { type: 'string', required: true, description: '保留哪条记忆的 id' },
        merge: { type: 'array', required: true, description: '并进它的其余记忆 id', items: { type: 'string' } },
        content: { type: 'string', required: true, description: '合并后的完整正文' },
        summary: { type: 'string', description: '合并后的一行摘要' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            keepId: { type: 'string' },
            merged: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_a, v) => [{ type: 'text', text: `已合并 ${v.merged.length + 1} 条到 ${v.keepId}` }],
      },
      async execute(args) {
        const keepId = String(args?.keep || '')
        const mergeIds = Array.isArray(args?.merge) ? args.merge.map(String) : []
        const content = String(args?.content || '').trim()
        if (!keepId || mergeIds.length === 0 || !content) {
          throw new Error('keep, merge[] and content are all required')
        }
        const keep = store.getMemory(keepId)
        if (!keep) throw new Error('memory not found: ' + keepId)
        let floor = keep.confidence
        let anyQuestioned = !!keep.questioned
        for (const id of mergeIds) {
          const v = store.getMemory(id)
          if (!v) continue
          if (v.domain !== keep.domain || v.domainKey !== keep.domainKey) {
            throw new Error(`refusing cross-domain merge: ${id} is ${v.domain}:${v.domainKey}, keep is ${keep.domain}:${keep.domainKey}`)
          }
          floor = Math.min(floor, v.confidence)
          anyQuestioned = anyQuestioned || !!v.questioned
        }
        const r = await store.mergeMemories({
          keepId,
          mergeIds,
          content,
          summary: args?.summary,
          confidenceFloor: floor,
        })
        if (anyQuestioned) {
          await store.questionMemory(keepId, { by: 's2-merge', note: '合并进来的条目原本被举旗' })
        }
        bump()
        return r
      },
    },

    {
      name: 'memory_split',
      description: '把一条装了几件不相干事情的记忆拆开。拆出的每条必须自身完整可行动。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '要拆的记忆 id' },
        parts: {
          type: 'array',
          required: true,
          description: '拆出的各条',
          items: {
            type: 'object',
            // 宿主 dsh-tools 的 schema 编译器要求每个 object（含嵌套、含数组元素）
            // 都显式声明 additionalProperties，漏了会抛
            // `unsupported JSON schema: parameters.parts.items.additionalProperties
            // must be explicitly true or false` 并让整次 S2 运行作废（ARCHITECTURE 11.8）。
            additionalProperties: false,
            properties: {
              content: { type: 'string', description: '这一部分的正文' },
              summary: { type: 'string', description: '这一部分的一行摘要' },
              confidence: { type: 'number', description: '置信度，不高于原条' },
              domain: { type: 'string', description: '所属领域', enum: DOMAIN_ENUM },
              domainKey: { type: 'string', description: '领域键' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sourceId: { type: 'string' },
            created: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_a, v) => [{ type: 'text', text: `已拆成 ${v.created.length} 条：${v.created.join(', ')}` }],
      },
      async execute(args) {
        const sourceId = String(args?.memoryId || '')
        const parts = Array.isArray(args?.parts) ? args.parts : []
        if (!sourceId || parts.length === 0) throw new Error('memoryId and parts[] are required')
        for (const p of parts) if (!p || typeof p.content !== 'string' || !p.content.trim()) throw new Error('each part needs content')
        const r = await store.splitMemory({
          sourceId,
          parts: parts.map((p) => ({ ...p, content: p.content.trim() })),
          sessionId: state.taskSessionId,
        })
        if (!r) throw new Error('memory not found: ' + sourceId)
        bump()
        return r
      },
    },

    {
      name: 'memory_question',
      description:
        '给一条记忆举旗：标记"有理由怀疑"，但它仍然有效、仍然会被召回，召回时带"被质疑"字样。' +
        '\n没把握时用这个，不要用 memory_forget。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '记忆 id' },
        note: { type: 'string', description: '一句话说明怀疑的理由' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string' }, status: { type: 'string' } },
        },
        render: (_a, v) => [{ type: 'text', text: `已举旗：${v.id}（仍然有效）` }],
      },
      async execute(args) {
        const id = String(args?.memoryId || '')
        const hit = await store.questionMemory(id, { by: 's2', note: String(args?.note || '').slice(0, 200) || null })
        if (!hit) throw new Error('memory not found: ' + id)
        bump()
        return { id, status: 'questioned' }
      },
    },

    {
      name: 'memory_forget',
      description:
        '把一条记忆判为失效。只在有直接证据时用（用户亲口否定、或已被明确取代）。' +
        '\n含糊的怀疑改用 memory_question。判失效不删记录，仍可被按 id 查到。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '记忆 id' },
        reason: { type: 'string', description: '一句话说明为什么失效' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string' }, status: { type: 'string' } },
        },
        render: (_a, v) => [{ type: 'text', text: `已判失效：${v.id}` }],
      },
      async execute(args) {
        const id = String(args?.memoryId || '')
        const hit = await store.setValidity(id, 'invalid', {
          by: 's2',
          note: String(args?.reason || '').slice(0, 200) || null,
        })
        if (!hit) throw new Error('memory not found: ' + id)
        bump()
        return { id, status: 'invalid' }
      },
    },

    {
      name: 'memory_confirm',
      description:
        '确认一条记忆仍然成立：摘掉"待复核"与"被质疑"标记，可顺带把置信度提上去。' +
        '\n只在核对过内容之后用。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '记忆 id' },
        confidence: { type: 'number', description: '可选，确认后的置信度 0–1' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string' }, status: { type: 'string' } },
        },
        render: (_a, v) => [{ type: 'text', text: `已确认：${v.id}` }],
      },
      async execute(args) {
        const id = String(args?.memoryId || '')
        const hit = await store.settleReview(id, {
          confidence: typeof args?.confidence === 'number' ? args.confidence : undefined,
          by: 's2',
        })
        if (!hit) throw new Error('memory not found: ' + id)
        // settleReview 只摘 needsReview；"被质疑"要单独摘。
        if (hit.questioned) {
          await store.patchMemory(id, {
            questioned: false,
            questionedBy: null,
            questionedNote: null,
            questionedAt: null,
          })
        }
        bump()
        return { id, status: 'confirmed' }
      },
    },

    {
      name: 'memory_report',
      description:
        '结束本次整理，**恰好调用一次**。写这次做了什么、跳过了什么、为什么。' +
        '\n文案给人看，不要写 id。调完就停。',
      parameters: {
        summary: { type: 'string', required: true, description: '一两句话说明这次整理做了什么' },
        skipped: { type: 'string', description: '可选：跳过了什么、为什么' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { recorded: { type: 'boolean' }, changes: { type: 'number' } },
        },
        render: (_a, v) => [{ type: 'text', text: `已收尾：本次改动 ${v.changes} 处` }],
      },
      async execute(args) {
        state.report = {
          summary: String(args?.summary || '').trim().slice(0, 500),
          skipped: String(args?.skipped || '').trim().slice(0, 500),
        }
        state.reported = true
        return { recorded: true, changes: state.changes }
      },
    },
  ]
}

/** 召回行：标记必须在文本里，模型看到的就是这段字符串。 */
export function lineOf(m) {
  const conf =
    m.confidence >= 0.8 ? '确认正确' : m.confidence >= 0.6 ? '好像正确' : m.confidence >= 0.4 ? '刚发生' : '存疑'
  const tags = [m.domain + ':' + (m.domainKey || '*'), conf]
  if (m.validity === 'questioned' || m.questioned) tags.push('被质疑')
  if (m.validity === 'invalid') tags.push('已失效')
  if (m.validity === 'stale') tags.push('已过时')
  if (m.needsReview) tags.push('待复核')
  return '[' + tags.join(' · ') + '] ' + (m.summary || m.content)
}

export function formatFull(m) {
  const rows = [
    `id: ${m.id}`,
    `领域: ${m.domain}:${m.domainKey || '*'}`,
    `置信度: ${m.confidence}`,
    `有效性: ${m.validity}${m.questioned ? '（被举旗）' : ''}${m.needsReview ? '（待复核）' : ''}`,
    `版本: ${m.version}`,
    `来源: ${m.provenance?.sessionId || '?'} seq ${m.provenance?.seqStart}–${m.provenance?.seqEnd}`,
    `写入: ${new Date(m.createdAt).toISOString()}  更新: ${new Date(m.updatedAt).toISOString()}`,
    '',
    '正文:',
    m.content,
  ]
  if (m.mergedInto) rows.push('', `已并入: ${m.mergedInto}`)
  return rows.join('\n')
}

/** domainKey 兜底：project 没给就用当前工作区，task 没给就用本次主流程的会话 id。 */
export function resolveKey(domain, key, cwd) {
  const k = String(key || '').trim()
  if (domain === 'owner') return 'owner'
  if (k) return k
  if (domain === 'project') return String(cwd || '')
  return String(cwd || '')
}
