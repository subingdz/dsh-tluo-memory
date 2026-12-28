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
import { collectTurns, buildClean } from '../util/session-material.js'
import { readSessionEvents, normalizePath } from './sources.js'
import { scoreMemories } from './score.js'
import { isTaskSessionId } from './mid.js'
import { createMergeProposalApi } from '../merge-proposals.js'
import { createSplitProposalApi } from '../split-proposals.js'
import {
  LEDGER_MUTATIONS,
  cloneReceiptResult,
  ledgerOf,
  mutateLedger,
  receiptFor,
  receiptKey,
  SOURCE_PAGE_CHARS,
  sourcePageCursor,
  sourceReadKey,
} from './ledger.js'

const DOMAIN_ENUM = ['owner', 'project', 'task']

/** 反馈埋点只记主对话会话：整理 agent 的任务会话、子代理、无会话一律不记。 */
function feedbackSessionId(exec) {
  const session = exec?.agent?.session
  const id = session?.id
  if (!id || isTaskSessionId(id)) return ''
  if (session?.header?.origin === 'subagent' || Number(session?.header?.delegationDepth) > 0) return ''
  return id
}

/**
 * 把任务清单里的短编号或模型抄写的候选 id 解析成库里的真实候选。
 * 优先用本次任务的 C1、C2 别名；同时兼容旧的完整 id、漏前缀、重复前缀和唯一的尾部截短。
 */
function resolveCandidateRef(store, state, raw) {
  const input = String(raw || '').trim()
  if (!input) return undefined
  const alias = input.toUpperCase().replace(/^([CP])-?(\d+)$/, '$1$2')
  const listed = Array.isArray(state?.pending)
    ? state.pending.find((c) => String(c?.alias || '').toUpperCase() === alias)
    : undefined
  if (listed) {
    const value = store.candidates?.get?.(listed.id)
    return value ? { key: listed.id, value } : undefined
  }
  let base = input
  while (base.startsWith('cand-cand-')) base = base.slice(5)
  let key = base.startsWith('cand-') ? base : 'cand-' + base
  const direct = store.candidates?.get?.(key)
  if (direct) return { key, value: direct }
  if (key.startsWith('cand-') && key.length >= 9) {
    const matches = []
    for (const [candidateKey] of store.candidates?.entries?.() || []) {
      if (String(candidateKey).startsWith(key)) matches.push(String(candidateKey))
    }
    if (matches.length === 1) return { key: matches[0], value: store.candidates.get(matches[0]) }
  }
  return undefined
}

async function recordSignal(store, exec, memoryIds, kind) {
  const ids = (Array.isArray(memoryIds) ? memoryIds : [memoryIds]).filter(Boolean).map(String)
  if (!ids.length) return
  const sessionId = feedbackSessionId(exec)
  if (!sessionId) return
  for (const memoryId of ids) {
    try {
      await store.recordFeedbackEvent?.({ sessionId, memoryId, kind, source: 'program' })
    } catch {
      /* 使用事实落表失败不影响检索/点名本身 */
    }
  }
}

function dom(v) {
  return DOMAIN_ENUM.includes(v) ? v : 'project'
}

/** 把原文按轮次装成有上限的页；超长单轮也切块，保证每次工具结果不会灌满上下文。 */
function paginateSource(turns, maxChars = SOURCE_PAGE_CHARS) {
  const pages = []
  let current = ''
  const flush = () => {
    if (current) pages.push(current)
    current = ''
  }
  for (const t of turns) {
    const block =
      '—— 第 ' + t.turn + ' 轮（seq ' + t.startSeq + '–' + t.endSeq + '，' + (t.reason || '?') + '）——\n' + buildClean(t)
    if (block.length > maxChars) {
      flush()
      for (let at = 0; at < block.length; at += maxChars) pages.push(block.slice(at, at + maxChars))
      continue
    }
    if (current && current.length + 2 + block.length > maxChars) flush()
    current = current ? current + '\n\n' + block : block
  }
  flush()
  return pages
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

function instrumentTools(specs, { store, state }) {
  return specs.map((spec) => {
    if (!LEDGER_MUTATIONS.has(spec.name)) return spec
    const original = spec.execute
    return {
      ...spec,
      async execute(args, exec) {
        if (ledgerOf(state).phase === 'reported') {
          throw new Error('memory_report 已成功记录，本次任务已收尾；不再执行其他写操作。')
        }
        const key = receiptKey(spec.name, args)
        const prior = receiptFor(state, key)
        if (prior?.result && prior.tool === spec.name) {
          // 已成功的同一逻辑操作：不再次写库，返回同一回执让模型继续向后走。
          return cloneReceiptResult(prior.result)
        }
        const result = await original(args, exec)
        if (result?.status !== 'conflicted') {
          const at = Date.now()
          await mutateLedger(store, state, (ledger, current) => {
            ledger.changes = Math.max(ledger.changes, Number(current.changes) || 0)
            ledger.closed = Math.max(ledger.closed, Number(current.closed) || 0)
            if (spec.name === 'memory_close_candidate' && result?.closed > 0) {
              const missing = new Set(Array.isArray(result.missing) ? result.missing : [])
              const raws = Array.isArray(args?.ids) ? args.ids : [args?.id]
              for (const raw of raws.map((x) => String(x || '').trim()).filter(Boolean)) {
                if (missing.has(raw)) continue
                const found = resolveCandidateRef(store, state, raw)
                const alias =
                  (Array.isArray(state?.pending) ? state.pending.find((c) => c.id === found?.key)?.alias : null) || raw
                ledger.closedCandidates[found?.key || raw] = { alias, stage: result.stage || '', at }
              }
            }
            ledger.receipts[key] = { tool: spec.name, at, result: cloneReceiptResult(result) }
          })
        }
        return result
      },
    }
  })
}

export function buildS2ToolSpecs({ store, state, ctx, config = {} }) {
  /**
   * 本次运行内累计的改动数，memory_report 汇报用。
   *
   * 顺带结清挂在被改动记忆名下的审查结论：`runScan` 只诊断不改库，
   * agent 改了哪条，就说明那条的旧账处理过了。没被碰过的结论保持 open，
   * 下一轮整理还会出现在提示词里——旧账不会被悄悄丢掉。
   * 加 `runScan` 之前这个函数只加计数，现在多了一件事，所以改成 async。
   */
  const bump = async (memoryIds) => {
    state.changes++
    await mutateLedger(store, state, (ledger, current) => {
      ledger.changes = Math.max(ledger.changes, Number(current.changes) || 0)
      const at = Date.now()
      for (const id of Array.isArray(memoryIds) ? memoryIds : []) {
        if (id) ledger.changedMemories[String(id)] = { at }
      }
    })
    if (memoryIds?.length && typeof store.settleFindingsFor === 'function') {
      try {
        await store.settleFindingsFor(memoryIds)
      } catch {
        /* 结清失败不影响改动本身 */
      }
    }
  }

  const specs = [
    {
      name: 'memory_search',
      description:
        '检索长期记忆。按关键词匹配正文与摘要，每行开头就是记忆 id——要读全文就拿这个 id 调 memory_get。' +
        '\n必须给 query，不能空查。按 owner / project / task 过滤可选。',
      parameters: {
        query: { type: 'string', required: true, description: '关键词，用空格分隔多个词' },
        domain: { type: 'string', description: '可选，限定领域', enum: DOMAIN_ENUM },
        domainKey: { type: 'string', description: '可选，限定领域键（工作区路径或会话 id）' },
        limit: { type: 'number', description: '可选，最多返回几条，缺省 10，上限 50' },
        contentMax: { type: 'number', description: '可选，每条正文最多返回多少字符，缺省 400' },
        domains: {
          type: 'array',
          description: '可选，一次限定多个领域（数组优先于 domain）',
          items: { type: 'string', enum: DOMAIN_ENUM },
        },
        includeArchived: {
          type: 'boolean',
          description: '可选，是否连已存档（归属工作区已关闭）的记忆一起搜。缺省 false',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            total: { type: 'number', description: '命中的总数' },
            hits: {
              type: 'array',
              description: '结构化命中：id / 摘要 / 分数 / 归属',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  snippet: { type: 'string' },
                  score: { type: 'number' },
                  matched: { type: 'number' },
                  domain: { type: 'string' },
                  domainKey: { type: 'string' },
                  confidence: { type: 'number' },
                  validity: { type: 'string' },
                  archived: { type: 'boolean' },
                },
              },
            },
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
      async execute(args, exec) {
        const q = String(args?.query || '').trim()
        if (!q) throw new Error('query is required: pass keywords to search for')
        const limit = Math.max(1, Math.min(50, Number(args?.limit) || 10))
        const contentMax = Math.max(80, Math.min(2000, Number(args?.contentMax) || 400))
        const domains = Array.isArray(args?.domains) && args.domains.length
          ? args.domains
          : args?.domain
            ? [args.domain]
            : null
        const picked = []
        for (const [id, m] of store.memories.entries()) {
          if (m.mergedInto) continue
          // 存档 = 归属工作区已关闭。默认不召回；显式 includeArchived 才给。
          if (m.archivedAt && !args?.includeArchived) continue
          if (domains && !domains.includes(m.domain)) continue
          if (args?.domainKey && m.domainKey !== args.domainKey) continue
          picked.push([id, m])
        }
        const scored = scoreMemories(picked, { query: q, contentMax })
        const top = scored.slice(0, limit)
        await recordSignal(store, exec, top.map((s) => s.id), 'read')
        return {
          total: scored.length,
          hits: top.map((s) => ({
            id: s.id,
            snippet: s.snippet,
            score: s.score,
            matched: s.matched,
            domain: s.memory.domain,
            domainKey: s.memory.domainKey,
            confidence: Number(s.memory.confidence) || 0,
            validity: s.memory.validity,
            archived: !!s.memory.archivedAt,
          })),
          lines: top.map((s) => ({ id: s.id, line: lineOf(s.memory) + ' · score ' + s.score })),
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
      async execute(args, exec) {
        const m = store.getMemory(String(args?.memoryId || ''))
        if (!m) return { found: false, text: '（没找到这条记忆）' }
        await recordSignal(store, exec, m.id, 'read')
        return { found: true, text: formatFull(m) }
      },
    },

    {
      name: 'memory_source',
      description:
        '按记忆的来源指针回到会话日志，读那一段的原始内容。' +
        '\n改动前想核对原话时用它——摘要可能失准，原文不会。' +
        '\n原文按页返回（约 6K 字符/页）；有 nextCursor 时必须带 cursor 继续读，读完再判断。' +
        '\n读整理候选的原文时传 candidateId=任务清单行首编号（如 C1），工具会直接取那条候选的会话和区间；' +
        '读记忆来源时传 memoryId，或按 memory_get 的"来源"一行给 sessionId 与 seq 区间。',
      parameters: {
        sessionId: { type: 'string', description: '会话 id；缺省用这条记忆自己的来源会话' },
        seqStart: { type: 'number', description: '起始 seq（含）' },
        seqEnd: { type: 'number', description: '结束 seq（含）' },
        memoryId: { type: 'string', description: '可选：传记忆 id 则自动用它的来源指针' },
        candidateId: { type: 'string', description: '可选：传任务清单里的候选编号（如 C1）或完整 id（cand-…），自动用它的来源会话与区间' },
        cursor: { type: 'string', description: '可选：上一页返回的 nextCursor；传它继续读下一页，不必重复给区间' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            found: { type: 'boolean' },
            text: { type: 'string' },
            turns: { type: 'number' },
            nextCursor: { type: 'string' },
          },
        },
        render: (_a, v) => [{
          type: 'text',
          text: v.nextCursor
            ? `${v.text}\n\n（原文尚未读完，本次只返回一页。继续请调用 memory_source 并传 cursor="${v.nextCursor}"；读完前不要凭截断内容作结论。）`
            : v.text,
        }],
      },
      async execute(args, exec) {
        if (args?.cursor) {
          const cursor = String(args.cursor)
          const saved = ledgerOf(state).sourceCursors[cursor]
          if (!saved) throw new Error('source cursor 不属于本次任务或已失效；请重新用 candidateId / memoryId / seq 区间读取第一页')
          if (!saved.servedAt) {
            await mutateLedger(store, state, (ledger) => {
              const entry = ledger.sourceCursors[cursor]
              if (entry) entry.servedAt = Date.now()
            })
          }
          if (Number(saved.page) === Number(saved.pages) - 1) {
            const key = sourceReadKey(saved.sessionId, saved.seqStart, saved.seqEnd)
            if (!ledgerOf(state).sourceReads[key]) {
              await mutateLedger(store, state, (ledger) => {
                ledger.sourceReads[key] = {
                  sessionId: saved.sessionId,
                  seqStart: saved.seqStart,
                  seqEnd: saved.seqEnd,
                  pages: saved.pages,
                  at: Date.now(),
                }
              })
            }
          }
          return saved.result || { found: false, text: '（该游标没有保存可重放的页）', turns: 0 }
        }
        let sessionId = String(args?.sessionId || '')
        let a = Number(args?.seqStart)
        let b = Number(args?.seqEnd)
        if (args?.candidateId) {
          const raw = String(args.candidateId).trim()
          const found = resolveCandidateRef(store, state, raw)
          if (!found) throw new Error('candidate not found: ' + raw + '；请使用任务清单行首编号（如 C1）')
          const c = found.value
          sessionId = c.sessionId || ''
          if (!Number.isFinite(a)) a = Number(c.seqStart)
          if (!Number.isFinite(b)) b = Number(c.seqEnd)
        }
        if (args?.memoryId) {
          const m = store.getMemory(String(args.memoryId))
          if (!m) throw new Error('memory not found: ' + args.memoryId)
          sessionId = m.provenance?.sessionId || sessionId
          if (!Number.isFinite(a)) a = Number(m.provenance?.seqStart)
          if (!Number.isFinite(b)) b = Number(m.provenance?.seqEnd)
        }
        if (!sessionId || !Number.isFinite(a) || !Number.isFinite(b)) {
          throw new Error('need candidateId, or sessionId + seqStart + seqEnd, or a memoryId that has provenance')
        }
        const { events } = await readSessionEvents(ctx, sessionId)
        // Verify-generated candidates point at the user/message seq (for example
        // seq 2 inside a turn spanning seq 1..7), while processTurnEnd candidates
        // span the whole turn. Select overlapping complete turns so either pointer
        // reaches the same original material; then key the read ledger by the
        // normalized turn range so both pointers do not cause a second read.
        const turns = collectTurns(events).filter((t) => t.startSeq <= b && t.endSeq >= a)
        if (turns.length === 0) {
          const clipped = events.filter((e) => typeof e.seq === 'number' && e.seq >= a && e.seq <= b)
          const seqs = events.map((e) => e.seq).filter((seq) => typeof seq === 'number')
          const hint = !seqs.length
            ? '读不到该会话的事件；请确认 sessionId 正确且会话内容仍可访问'
            : `该会话现有事件的 seq 范围是 ${Math.min(...seqs)}–${Math.max(...seqs)}，不含 ${a}–${b}；请核对 sessionId 与来源指针，候选可用 candidateId 直接定位`
          return { found: false, text: `（这段 seq 区间没有内容：${hint}）`, turns: 0 }
        }
        a = Math.min(...turns.map((t) => t.startSeq))
        b = Math.max(...turns.map((t) => t.endSeq))
        const readKey = sourceReadKey(sessionId, a, b)
        if (ledgerOf(state).sourceReads[readKey]) {
          return {
            found: true,
            text: `（本次任务已读过这段原文并记入程序台账：${sessionId} seq ${a}–${b}。无论对话是否压缩都不必重复回读；请基于已读内容继续判断。）`,
            turns: 0,
          }
        }
        const pages = paginateSource(turns)
        if (pages.length === 0) return { found: true, text: '（这段区间没有可读的对话内容）', turns: 0 }
        // 多页区间会被模型分多步读取，期间上下文可能已膨胀。重复用 candidateId/区间
        // 回读同一段时不要再次灌入已返回的整页；只把续读游标交回模型。完成判断仍只看
        // 最后一页是否实际送达，避免把"台账里预存了页面"误认为已经读完。
        const savedPages = Object.entries(ledgerOf(state).sourceCursors)
          .filter(([, c]) =>
            c &&
            c.sessionId === sessionId &&
            Number(c.seqStart) === a &&
            Number(c.seqEnd) === b &&
            Number.isFinite(Number(c.page)) &&
            Number.isFinite(Number(c.pages)),
          )
          .map(([key, c]) => ({ key, ...c }))
        const alreadyServed = savedPages.filter((c) => c.servedAt)
        if (alreadyServed.length > 0 && !ledgerOf(state).sourceReads[readKey]) {
          const next = savedPages
            .filter((c) => !c.servedAt)
            .sort((x, y) => Number(x.page) - Number(y.page))[0]
          const pagesTotal = Math.max(...savedPages.map((c) => Number(c.pages)))
          if (next) {
            const nextCursor = sourcePageCursor(sessionId, a, b, Number(next.page))
            return {
              found: true,
              turns: 0,
              nextCursor,
              text:
                `（这段原文已开始读取：${sessionId} seq ${a}–${b}，共 ${pagesTotal} 页，` +
                `已返回 ${alreadyServed.length} 页并记入程序台账；为免重复灌入，本次不重发已返回的页面。` +
                `请带 cursor="${nextCursor}" 继续读下一页；读完前不要凭截断内容下结论。）`,
            }
          }
        }
        const result = { found: true, text: pages[0], turns: turns.length }
        if (pages.length > 1) result.nextCursor = sourcePageCursor(sessionId, a, b, 1)
        const at = Date.now()
        await mutateLedger(store, state, (ledger) => {
          for (let i = 0; i < pages.length; i++) {
            const cursor = sourcePageCursor(sessionId, a, b, i)
            ledger.sourceCursors[cursor] = {
              sessionId,
              seqStart: a,
              seqEnd: b,
              page: i,
              pages: pages.length,
              at,
              ...(i === 0 ? { servedAt: at } : {}),
              result: i === 0 ? result : { found: true, text: pages[i], turns: turns.length, ...(i + 1 < pages.length ? { nextCursor: sourcePageCursor(sessionId, a, b, i + 1) } : {}) },
            }
          }
          if (pages.length === 1) {
            ledger.sourceReads[readKey] = { sessionId, seqStart: a, seqEnd: b, turns: turns.length, pages: 1, at }
          }
        })
        return result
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
        domainKey: { type: 'string', description: 'project 填工作区绝对路径；task 填会话 id（本次只有一个会话时可省略并自动用它）；owner 留空' },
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
        const domainKey = resolveKey(domain, args?.domainKey, state.cwd, state?.sessionIds)
        if (domain === 'task' && !domainKey) {
          throw new Error('domain=task needs domainKey (a session id); could not infer it in this run')
        }
        const rec = await store.createMemory({
          domain,
          domainKey,
          content,
          summary: args?.summary || content.slice(0, 40),
          confidence: typeof args?.confidence === 'number' ? args.confidence : 0.6,
          validity: 'valid',
          needsReview: false,
          provenance: { sessionId: state.taskSessionId, seqStart: 0, seqEnd: 0 },
          sessionId: state.taskSessionId,
        })
        await bump([rec.id])
        return { id: rec.id, status: 'created' }
      },
    },

    {
      name: 'memory_update',
      description:
        '改一条已有记忆：正文、摘要、领域、置信度、显著性、档位（有效性用 memory_forget / memory_confirm）。' +
        '\n只改确实错的部分，没提到的字段保持原样。owner 人工记忆（origin=owner）的原正文、摘要、领域、关键词只能由 owner 改，整理 agent 只能改显著性/档位/置信度等派生字段。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '记忆 id' },
        content: { type: 'string', description: '新的完整正文；不传则不改' },
        summary: { type: 'string', description: '新的一行摘要' },
        domain: { type: 'string', description: '新领域', enum: DOMAIN_ENUM },
        domainKey: { type: 'string', description: '新的领域键' },
        confidence: { type: 'number', description: '新置信度 0–1' },
        salience: {
          type: 'number',
          description:
            '新的显著性 0–1：这条有多值得进常驻块。整理时按"跨会话复用价值"给值，拿不准就保持原样。' +
            '\n每轮最多改 20 条（超了会被拒绝，留到下一轮）。',
        },
        salienceNote: { type: 'string', description: '给显著性的一句话理由' },
        recall: {
          type: 'string',
          description:
            '注入档位：active = 进常驻块 A / passive = 进任务线记忆 B 的索引（热条目给全文）/ unlisted = 默认只可通过 memory_search 或 memory_use 拉到 B。' +
            '\n默认 unlisted；只有真正的全局约定才给 active。',
          enum: ['active', 'passive', 'unlisted'],
        },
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
        const scoringPatch = {}
        if (typeof args?.content === 'string' && args.content.trim()) {
          const content = args.content.trim()
          if (content !== cur.content) {
            patch.content = content
            patch.fingerprint = fingerprintOf(content)
          }
        }
        if (typeof args?.summary === 'string' && args.summary.trim()) {
          const summary = args.summary.trim()
          if (summary !== cur.summary) patch.summary = summary
        }
        if (typeof args?.domain === 'string') {
          const domain = dom(args.domain)
          if (domain !== cur.domain) patch.domain = domain
        }
        if (typeof args?.domainKey === 'string' && args.domainKey !== (cur.domainKey ?? '')) {
          patch.domainKey = args.domainKey
        }
        if (typeof args?.confidence === 'number') {
          const confidence = Math.max(0, Math.min(1, args.confidence))
          if (confidence !== cur.confidence) patch.confidence = confidence
        }
        // 显著性 / 档位：模板值由整理 agent 写，但要限速——大面积漂移会让常驻块每轮变化。
        // 只有真正改到存盘记录的值才占名额；no-op 与版本冲突都不算一次写入。
        if (args?.salience !== undefined || args?.salienceNote !== undefined || args?.recall !== undefined) {
          if (typeof args?.salience === 'number') {
            const salience = Math.max(0, Math.min(1, args.salience))
            if (salience !== (cur.salience ?? 0.5)) scoringPatch.salience = salience
          }
          if (typeof args?.salienceNote === 'string') {
            const salienceNote = args.salienceNote.trim().slice(0, 200) || null
            if (salienceNote !== (cur.salienceNote ?? null)) scoringPatch.salienceNote = salienceNote
          }
          if (args?.recall !== undefined) {
            if (!['active', 'passive', 'unlisted'].includes(args.recall)) {
              throw new Error('recall must be one of active|passive|unlisted')
            }
            if (args.recall !== (cur.recall ?? 'unlisted')) scoringPatch.recall = args.recall
          }
        }
        const scoringRequested = Object.keys(scoringPatch).length > 0
        if (Object.keys(patch).length === 0 && !scoringRequested) return { id, status: 'unchanged' }
        let used = 0
        if (scoringRequested) {
          const cap = Math.max(0, Number(config.s2SalienceMaxWritesPerRun ?? 20))
          used = Number(state?.salienceWrites) || 0
          if (used >= cap) {
            throw new Error(
              `salience/recall writes exhausted for this run (cap ${cap}); leave the rest to the next round`,
            )
          }
          Object.assign(patch, scoringPatch)
        }
        // 带版本写入：读完之后若被别的角色改过，不覆盖，改为标「被质疑」。
        const r = await store.applyMemoryPatch(id, patch, {
          expectVersion: cur.version,
          by: 's2-update',
          note: '本条在我读完之后被另一条流程改过，保留后写入的内容并标为被质疑',
        })
        if (r.status === 'missing') throw new Error('memory not found: ' + id)
        if (r.status === 'conflicted') return { id, status: 'conflicted' }
        if (scoringRequested) state.salienceWrites = used + 1
        await bump([id])
        return { id, status: 'updated' }
      },
    },

    {
      name: 'memory_merge',
      description:
        '把几条同域记忆并入一条。keep 是要保留的那条，merge 是并进去的其余 id。' +
        '\n合并后置信度取被合并各条的最低值；任何一条被举旗，合并后仍被举旗。' +
        '\n涉及 owner 人工记忆（origin=owner）的合并不会直接执行：无论人工条是 keep 还是被并入，本工具只提交一条合并申请并返回 owner-approval-required，由 owner 在设置面板查看双方原文、编辑后批准或拒绝。批准前人工原文和其他记忆都不变。',
      parameters: {
        keep: { type: 'string', required: true, description: '保留哪条记忆的 id' },
        merge: { type: 'array', required: true, description: '并进它的其余记忆 id', items: { type: 'string' } },
        content: { type: 'string', required: true, description: '合并后的完整正文' },
        summary: { type: 'string', description: '合并后的一行摘要' },
        reason: { type: 'string', description: '可选的合并理由，会显示在给 owner 的审批申请里' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            keepId: { type: 'string' },
            merged: { type: 'array', items: { type: 'string' } },
            status: { type: 'string', enum: ['merged', 'owner-approval-required'] },
            proposalId: { type: 'string' },
          },
        },
        render: (_a, v) => [
          {
            type: 'text',
            text:
              v.status === 'owner-approval-required'
                ? `涉及 owner 人工记忆，未合并；已提交合并申请 ${v.proposalId}，等待 owner 在设置面板批准或拒绝`
                : `已合并 ${v.merged.length + 1} 条到 ${v.keepId}`,
          },
        ],
      },
      async execute(args) {
        const keepId = String(args?.keep || '').trim()
        const rawMerge = Array.isArray(args?.merge) ? args.merge.map((x) => String(x ?? '').trim()) : []
        const content = String(args?.content || '').trim()
        if (!keepId || rawMerge.length === 0 || !content) {
          throw new Error('keep, merge[] and content are all required')
        }
        // ── 任何写入之前把整组参数校验完：重复 id、自并、缺失、已合并/归档/失效/过时、
        //    跨域一律直接拒绝，绝不跳过坏项再合并剩下的。──
        if (rawMerge.some((id) => !id)) throw new Error('merge ids must be non-empty')
        const duplicates = [...new Set(rawMerge.filter((id, i) => rawMerge.indexOf(id) !== i))]
        if (duplicates.length > 0) throw new Error(`duplicate merge id: ${duplicates.join(', ')}`)
        if (rawMerge.includes(keepId)) {
          throw new Error(`merge ids must not include the keep memory (${keepId})`)
        }
        const retired = (m) => !!(m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale')
        const keep = store.getMemory(keepId)
        if (!keep) throw new Error('memory not found: ' + keepId)
        if (retired(keep)) throw new Error(`memory ${keepId} is no longer active and cannot be merged into`)
        const victimIds = []
        let ownerVictim = false
        for (const id of rawMerge) {
          const v = store.getMemory(id)
          if (!v) throw new Error('memory not found: ' + id)
          if (retired(v)) throw new Error(`memory ${id} is no longer active and cannot be merged`)
          if (v.domain !== keep.domain || v.domainKey !== keep.domainKey) {
            throw new Error(`refusing cross-domain merge: ${id} is ${v.domain}:${v.domainKey}, keep is ${keep.domain}:${keep.domainKey}`)
          }
          ownerVictim = ownerVictim || v.origin === 'owner'
          victimIds.push(id)
        }
        const ownerInvolved = keep.origin === 'owner' || ownerVictim
        if (ownerInvolved) {
          if (!store.mergeproposals) {
            throw new Error('owner manual memory cannot be merged by agents; a settings-panel merge proposal table is unavailable')
          }
          const proposals = createMergeProposalApi({ store })
          const proposal = await proposals.request({
            keepId,
            mergeIds: victimIds,
            content,
            summary: args?.summary,
            reason: String(args?.reason || '整理流程认为这些记忆应合并').slice(0, 300),
            requestedBy: 's2-merge',
          })
          // 没有改任何记忆：不计入 changes、不结清 findings；等 owner 决定。
          return { keepId, merged: [], status: 'owner-approval-required', proposalId: proposal.id }
        }
        // 存储层会在 mem 锁内重读整组参与者，派生置信度下限、owner 来源与举旗状态，
        // 并和正文一起写在同一次 keep 更新里；任一失效/缺失/跨域/owner 都会在写入前失败。
        const r = await store.mergeMemories({
          keepId,
          mergeIds: victimIds,
          content,
          summary: args?.summary,
        })
        // 被合并掉的那些条目也挂在同一个结论上，一起结清。
        await bump([keepId, ...victimIds])
        return { ...r, status: 'merged' }
      },
    },

    {
      name: 'memory_split',
      description:
        '把一条装了几件不相干事情的记忆拆开。拆出的每条必须自身完整可行动。' +
        '\nowner 人工记忆（origin=owner）不能被整理 agent 直接拆分：涉及人工记忆时本工具只提交一条拆分申请' +
        '（返回 status=owner-approval-required 与 proposalId），由 owner 在设置面板查看原条与拟拆出的各部分后' +
        '批准或拒绝；批准前人工原文和其他记忆都不变。至少拆成 2 条，且各部分必须与人工记忆同领域、同领域键。',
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
        reason: { type: 'string', description: '可选：建议拆分的原因，会附在给 owner 的审批申请里' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sourceId: { type: 'string' },
            created: { type: 'array', items: { type: 'string' } },
            status: { type: 'string', enum: ['split', 'owner-approval-required'] },
            proposalId: { type: 'string' },
          },
        },
        render: (_a, v) =>
          v.status === 'owner-approval-required'
            ? [
                {
                  type: 'text',
                  text: `涉及 owner 人工记忆，未拆分；已提交拆分申请 ${v.proposalId}，等待 owner 在设置面板批准或拒绝`,
                },
              ]
            : [{ type: 'text', text: `已拆成 ${v.created.length} 条：${v.created.join(', ')}` }],
      },
      async execute(args) {
        const sourceId = String(args?.memoryId || '')
        const parts = Array.isArray(args?.parts) ? args.parts : []
        if (!sourceId || parts.length === 0) throw new Error('memoryId and parts[] are required')
        for (const p of parts) if (!p || typeof p.content !== 'string' || !p.content.trim()) throw new Error('each part needs content')
        const cleanParts = parts.map((p) => ({ ...p, content: p.content.trim() }))
        const src = store.getMemory(sourceId)
        if (!src) throw new Error('memory not found: ' + sourceId)
        if (src.mergedInto || src.archivedAt || src.validity === 'invalid' || src.validity === 'stale') {
          throw new Error(`memory ${sourceId} is no longer active and cannot be split`)
        }
        if (src.origin === 'owner') {
          // 人工记忆：整理 agent 只能写一条待 owner 审批的拆分申请，批准前不改任何记忆。
          if (!store.splitproposals) {
            throw new Error(`owner manual memory cannot be split by agents; split proposals table is unavailable (${sourceId})`)
          }
          const proposal = await createSplitProposalApi({ store }).request({
            sourceId,
            parts: cleanParts,
            reason: args?.reason,
            requestedBy: 's2-split',
          })
          return { sourceId, created: [], status: 'owner-approval-required', proposalId: proposal.id }
        }
        const r = await store.splitMemory({
          sourceId,
          parts: cleanParts,
          sessionId: state.taskSessionId,
        })
        if (!r) throw new Error('memory not found: ' + sourceId)
        await bump([sourceId, ...(r.created || [])])
        return { ...r, status: 'split' }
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
        await bump([id])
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
        await bump([id])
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
        render: (_a, v) => [
          {
            type: 'text',
            text: `已确认：${v.id}`,
          },
        ],
      },
      async execute(args) {
        const id = String(args?.memoryId || '')
        const hit = await store.confirmMemory(id, {
          confidence: typeof args?.confidence === 'number' ? args.confidence : undefined,
          by: 's2',
        })
        if (!hit) throw new Error('memory not found: ' + id)
        await bump([id])
        return { id, status: 'confirmed' }
      },
    },

    {
      name: 'memory_dismiss',
      description:
        '判掉一条审查结论：复核后确定它不成立，或它说的问题已经不存在。' +
        '\n和"改了记忆"不是一回事——改过记忆的结论由系统自动结清（applied），只有**不需要任何改动**的结论才用这个工具判掉（dismissed）。' +
        '\n必须写理由：判掉之后，同一类型、同一组记忆的结论不会再被报出来，理由要够后来的人复核你这个判断。',
      parameters: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description:
            '结论 id 列表（提示里每条结论开头的 `f-…`）；也可以直接给记忆 id，' +
            '工具会把它涉及的结论一并判掉（可一次判多条）',
        },
        reason: {
          type: 'string',
          required: true,
          description: '为什么判它不成立（必填；不能只写"误报"）',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { dismissed: { type: 'number' } },
        },
        render: (_a, v) => [{ type: 'text', text: `已判掉 ${v.dismissed} 条审查结论` }],
      },
      async execute(args) {
        const ids = Array.isArray(args?.ids) ? args.ids.map(String).filter(Boolean) : []
        if (ids.length === 0) throw new Error('ids is required')
        const n = await store.dismissFindingsByRefs(ids, { by: 's2', note: args?.reason })
        if (n === 0) {
          throw new Error(
            '没有找到可判掉的未结审查结论：' + ids.join(', ') +
            '。memory_dismiss 只结清审查结论，不会修改记忆本身；请使用未结结论的 f-… id，或确认该记忆确实有待处理结论。',
          )
        }
        return { dismissed: n }
      },
    },

    {
      name: 'memory_close_candidate',
      description:
        '把候选标记为已处理。**每条候选都要关**，否则下一轮它还会出现在积压清单里被重读一遍。' +
        '\naccepted = 内容已写进记忆库；rejected = 不值得记；skipped = 信息不足，留待下次。' +
        '\n这是记账，不是判断——判断已经在你写不写记忆时做完了。' +
        '\nids 直接用任务清单行首的编号（如 C1、C2…）；找不到会明确报错。',
      parameters: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: '任务清单行首的候选编号列表（如 C1、C2…，可一次关多条）',
        },
        action: {
          type: 'string',
          required: true,
          enum: ['accepted', 'rejected', 'skipped'],
          description: '处理结论',
        },
        note: { type: 'string', description: '可选：一句话理由' },
        memoryId: { type: 'string', description: '可选：accepted 时对应的记忆 id' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            closed: { type: 'number' },
            stage: { type: 'string' },
            missing: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_a, v) => [{
          type: 'text',
          text: `已关 ${v.closed} 条候选（${v.stage}）` +
            (v.missing?.length ? `；未找到 ${v.missing.length} 个 id（未关闭）：${v.missing.join(', ')}。请使用清单行首的编号（如 C1）重试。` : ''),
        }],
      },
      async execute(args) {
        const ids = (Array.isArray(args?.ids) ? args.ids : [args?.id])
          .map((x) => String(x || '').trim())
          .filter(Boolean)
        if (!ids.length) throw new Error('ids 不能为空')
        const action = ['accepted', 'rejected', 'skipped'].includes(args?.action) ? args.action : 'skipped'
        const stage = action === 'accepted' ? 'audited' : action
        const note = String(args?.note || '').trim().slice(0, 300)
        const memoryId = args?.memoryId ? String(args.memoryId) : null
        let closed = 0
        const missing = []
        const handled = new Set()
        for (const raw of new Set(ids)) {
          const found = resolveCandidateRef(store, state, raw)
          if (!found) {
            missing.push(raw)
            continue
          }
          if (handled.has(found.key)) continue
          handled.add(found.key)
          await store.patchCandidate(found.key, {
            stage,
            auditResult: note || stage,
            auditedAt: Date.now(),
            auditBy: 's2:' + (state.role || '?'),
            memoryId: memoryId || found.value.memoryId || null,
          })
          closed++
        }
        state.closed = Number(state.closed || 0) + closed
        if (closed === 0 && missing.length) {
          throw new Error(`没有找到候选：${missing.join(', ')}。请使用任务清单行首的编号（如 C1）；本次未关闭任何候选。`)
        }
        return { closed, stage, missing }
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
        if (state.reported || ledgerOf(state).phase === 'reported') {
          throw new Error('memory_report 已成功记录，本次任务正在收尾；不要重复调用，也不要继续调用其他工具。')
        }
        state.report = {
          summary: String(args?.summary || '').trim().slice(0, 500),
          skipped: String(args?.skipped || '').trim().slice(0, 500),
        }
        state.reported = true
        await mutateLedger(store, state, (ledger, current) => {
          ledger.phase = 'reported'
          ledger.report = { ...state.report, at: Date.now() }
          ledger.changes = Number(current.changes) || 0
          ledger.closed = Number(current.closed) || 0
        })
        return { recorded: true, changes: state.changes }
      },
    },

    {
      name: 'memory_b_plan',
      description:
        '写「本会话的 B 名单」（慢判断）——只作用于本次 idle 整理的那个会话，整份替换上一次 idle 写的名单（主模型用 memory_use 自己点的条目不受影响）。' +
        '\n每条给出记忆 id、score（0–1，越接近 1 越该在接下来几轮把全文放进 B 正文）和一句 reason。' +
        '\n哪些值得进：接下来几轮会反复用到、光看摘要不够、需要细节的——当前目标与约束、技术路线取舍、验收口径、未决问题、用户定的临时规矩。' +
        '\n已经标了 passive 档的记忆会自动进索引，不必在这里重复点名；把 items 传空数组表示清空本会话名单。',
      parameters: {
        items: {
          type: 'array',
          required: true,
          description: '本会话的名单（整份替换）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              memoryId: { type: 'string', description: '记忆 id' },
              score: { type: 'number', description: '0–1，越接近 1 越该给全文' },
              reason: { type: 'string', description: '可选：一句话理由' },
              turns: { type: 'number', description: '可选：这笔热度维持几个用户回合（1–20，默认取配置）' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string' },
            count: { type: 'number' },
            skipped: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_a, v) => [{ type: 'text', text: `已记下本会话的 B 名单：${v.count} 条（跳过 ${v.skipped.length} 条）` }],
      },
      async execute(args) {
        const sessionId = String(state.sessionIds?.[0] || '').trim()
        if (!sessionId) throw new Error('memory_b_plan only works in an idle run with a target session')
        const raw = Array.isArray(args?.items) ? args.items : null
        if (!raw) throw new Error('items[] is required (empty array clears the plan)')
        const cap = Math.max(0, Number(config.s2PlanMaxEntries ?? 20))
        if (raw.length > cap) throw new Error(`too many items (${raw.length}); cap ${cap} per idle run`)
        const defaultTurns = Math.max(1, Number(config.s2PlanTtlTurns ?? 10))
        const now = Date.now()
        const byId = new Map()
        const skipped = []
        for (const it of raw) {
          const id = String(it?.memoryId || '').trim()
          if (!id) continue
          const m = store.memories.get(id)
          const alive =
            m &&
            !m.mergedInto &&
            !m.archivedAt &&
            m.validity !== 'invalid' &&
            m.validity !== 'stale' &&
            m.recall !== 'active'
          if (!alive) {
            skipped.push(id)
            continue
          }
          const turnsRaw = Number(it?.turns)
          const ttlTurns = Number.isFinite(turnsRaw) && turnsRaw > 0 ? Math.min(20, Math.round(turnsRaw)) : defaultTurns
          const score = Math.max(0, Math.min(1, Number(it?.score) || 0))
          byId.set(id, {
            id,
            score,
            reason: it?.reason ? String(it.reason).trim().slice(0, 200) || null : null,
            source: 'idle',
            ttlTurns,
            createdAt: now,
          })
        }
        const items = [...byId.values()]
        await store.replaceBPlan(sessionId, 'idle', items)
        return { sessionId, count: items.length, skipped }
      },
    },

    {
      name: 'memory_feedback',
      description:
        '⑥ 使用与反馈（只在 idle 整理时可用）：看完「本会话使用事实」与最近对话后，对本会话里被曝光/检索命中/点名过的记忆逐条判「这一次有没有帮上忙」，记录判定与依据。' +
        '\nscore 为 0–1 连续分（大=有大用，小=有些助力）：1 关键 / 0.7 帮上忙 / 0.5 有些助力 / 0.3 没帮上忙 / 0 反作用。' +
        '\n只能判本会话里真正被曝光/检索命中/点名过（有使用事实）的记忆；没有使用事实的判定会被拒绝。' +
        '\n**判断不了也要调**，只是不传 score（会记为「判断不了」，不是 0 分）。同会话对同一记忆只保留一条判定，重复调用会覆盖旧判定而不是重复计数；只写反馈事实，本工具不改 salience / confidence / validity / 档位。' +
        '\n写下的 0–1 分会在每次整理收尾被 ⑦ 强化程序按规则折算成 salience 的正/负向调整，并可能自动举旗或自动晋升 unlisted→passive；不需要你另去改分。',
      parameters: {
        memoryId: { type: 'string', required: true, description: '记忆 id（本会话使用事实里列出的）' },
        score: { type: 'number', description: '可选：0–1 有用性连续分；不传=判断不了（仍记录）' },
        note: { type: 'string', description: '可选：判定依据（引用了哪句/帮在了哪一步）；判断不了也写明原因' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            memoryId: { type: 'string' },
            recorded: { type: 'boolean' },
            unknown: { type: 'boolean' },
            score: { type: 'number' },
          },
        },
        render: (_a, v) => [
          {
            type: 'text',
            text: `已记录反馈：${v.memoryId} → ${v.unknown ? '判断不了' : 'score ' + v.score}`,
          },
        ],
      },
      async execute(args) {
        const sessionId = String(state.sessionIds?.[0] || '').trim()
        if (!sessionId) throw new Error('memory_feedback only works in an idle run with a target session')
        const id = String(args?.memoryId || '').trim()
        if (!id) throw new Error('memoryId is required')
        const m = store.memories.get(id)
        if (!m) throw new Error('memory not found: ' + id)
        if (m.mergedInto) throw new Error(`memory ${id} was merged into ${m.mergedInto}`)
        if (m.archivedAt) throw new Error(`memory ${id} is archived`)
        if (m.validity === 'invalid' || m.validity === 'stale') throw new Error(`memory ${id} is ${m.validity}`)
        if (!store.feedback || typeof store.recordJudgedFeedback !== 'function') {
          throw new Error('feedback table is unavailable')
        }
        // 判定必须由本会话里这条记忆的真实使用事实背书（exposed/read/picked）。
        if (typeof store.hasUsageFact === 'function' && !store.hasUsageFact(sessionId, id)) {
          throw new Error(
            `cannot judge memory ${id}: this session has no usage fact (exposed/read/picked) for it; only judge memories actually used in this session`,
          )
        }
        let score = null
        if (args?.score !== undefined && args?.score !== null) {
          const n = Number(args.score)
          if (!Number.isFinite(n) || n < 0 || n > 1) {
            throw new Error('score must be a number 0–1 (omit it when you cannot tell)')
          }
          score = n
        }
        const note = args?.note ? String(args.note).trim().slice(0, 300) || null : null
        // 持久去重：同一 session×memory 的 idle 判定落在固定键上，重复调用只更新该行。
        const rec = await store.recordJudgedFeedback({ sessionId, memoryId: id, score, note, source: 'idle' })
        if (!rec || rec.status !== 'recorded') {
          if (rec?.status === 'no-usage') {
            throw new Error(
              `cannot judge memory ${id}: this session has no usage fact (exposed/read/picked) for it; only judge memories actually used in this session`,
            )
          }
          throw new Error('feedback table is unavailable')
        }
        return { memoryId: id, recorded: true, unknown: score === null, score: score === null ? 0 : score }
      },
    },

  ]
  return instrumentTools(specs, { store, state })
}

/**
 * 主对话快选工具 memory_use：把一条记忆点名进本会话的 B 名单（默认维持 3 个用户回合）。
 * 只注册在主对话全局；S2 角色不拿它。
 */
export function buildMemoryUseSpec({ store, config = {} }) {
  return {
    name: 'memory_use',
    description:
      '把一条记忆点名加入本会话的 B 名单（快选）：接下来几个用户回合里它会以全文出现在「任务线记忆」的正文中，到期自动退回索引。' +
      '\n当你在对话中发现某条记忆接下来会反复用到、需要记住细节时调用。memory_search 只给摘要，memory_get 看全文，memory_use 让它留在眼前。',
    parameters: {
      memoryId: { type: 'string', required: true, description: '记忆 id' },
      score: { type: 'number', description: '可选：0–1 热度，默认 1' },
      reason: { type: 'string', description: '可选：为什么接下来几轮要用它' },
      turns: { type: 'number', description: '可选：维持几个用户回合（1–20，默认取配置）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          memoryId: { type: 'string' },
          turns: { type: 'number' },
          summary: { type: 'string' },
        },
      },
      render: (_a, v) => [
        {
          type: 'text',
          text: `已把 ${v.memoryId} 加入本会话的 B 名单：接下来 ${v.turns} 个用户回合以全文呈现。${v.summary ? '（' + v.summary + '）' : ''}`,
        },
      ],
    },
    async execute(args, exec) {
      const session = exec?.agent?.session
      const sessionId = session?.id
      if (!sessionId) throw new Error('memory_use needs an active session')
      const id = String(args?.memoryId || '').trim()
      if (!id) throw new Error('memoryId is required')
      const m = store.memories.get(id)
      if (!m) throw new Error('memory not found: ' + id)
      if (m.mergedInto) throw new Error(`memory ${id} was merged into ${m.mergedInto}`)
      if (m.archivedAt) throw new Error(`memory ${id} is archived`)
      if (m.validity === 'invalid' || m.validity === 'stale') throw new Error(`memory ${id} is ${m.validity}`)
      const cwd = normalizePath(session?.header?.cwd || '')
      const inScope =
        m.domain === 'owner' ||
        (m.domain === 'project' && cwd !== '' && normalizePath(m.domainKey) === cwd) ||
        (m.domain === 'task' && String(m.domainKey) === sessionId)
      if (!inScope) throw new Error(`memory ${id} is outside this session's B scope (${m.domain}:${m.domainKey})`)
      const rawTurns = Number(args?.turns)
      const ttlTurns =
        Number.isFinite(rawTurns) && rawTurns > 0
          ? Math.min(20, Math.round(rawTurns))
          : Math.max(1, Number(config.s2ModelPickTtlTurns ?? 3))
      const rawScore = Number(args?.score)
      const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(1, rawScore)) : 1
      await store.upsertBPlanItem(sessionId, {
        id,
        score,
        reason: args?.reason ? String(args.reason).trim().slice(0, 200) || null : null,
        source: 'model',
        ttlTurns,
        createdAt: Date.now(),
      })
      await recordSignal(store, exec, id, 'picked')
      return { memoryId: id, turns: ttlTurns, summary: String(m.summary || '').slice(0, 80) }
    },
  }
}

/**
 * 主对话也要用的工具：memory_search / memory_get（只读）+ memory_use（快选进 B 名单）。
 * 插件在全局注册这几个；S2 角色仍在自己作用域注册 search/get 同一实现（就近遮蔽），
 * 因此两边看到的行为完全一致，不需要两套代码。
 */
export function buildRecallToolSpecs(deps) {
  const specs = buildS2ToolSpecs(deps).filter((spec) => spec.name === 'memory_search' || spec.name === 'memory_get')
  return [...specs, buildMemoryUseSpec({ store: deps.store, config: deps.config })]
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

/**
 * domainKey 兜底：project 没给就用当前工作区；task 没给时，只有本次运行恰好带一个会话
 * 才能用它的 id。task 是会话级记忆，绝不能拿工作区路径当 domainKey（那样永远搜不到）。
 */
export function resolveKey(domain, key, cwd, sessionIds = []) {
  const k = String(key || '').trim()
  if (domain === 'owner') return 'owner'
  if (k) return k
  if (domain === 'project') return String(cwd || '')
  if (domain === 'task') {
    const ids = Array.isArray(sessionIds) ? sessionIds.map((x) => String(x || '').trim()).filter(Boolean) : []
    return ids.length === 1 ? ids[0] : ''
  }
  return ''
}
