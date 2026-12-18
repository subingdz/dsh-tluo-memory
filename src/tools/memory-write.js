/**
 * 对话 agent 自己记录/维护记忆的入口（ARCHITECTURE 3.1 的 ③ 里的"LLM 自主记忆"通道）。
 *
 * 两种用法，靠 action 区分：
 *   - create（默认）：新增一条记忆。置信度范围完全开放 0..1，但一律 needsReview = true。
 *   - 对已有记忆的维护：question / invalidate / stale / review / settle，都要传 memoryId。
 *
 * 权限边界（ARCHITECTURE 1.2.1）：①（pre-step 复核）只能举旗；
 * 对话 agent 与主流程则是完整的维护通道——可以标被质疑、失效、过时、待复核、结清。
 */
const ACTIONS = ['create', 'question', 'invalidate', 'stale', 'review', 'settle']

const VALIDITY_OF = {
  question: 'questioned',
  invalidate: 'invalid',
  stale: 'stale',
}

export function memoryWriteToolSpec({ store }) {
  return {
    name: 'memory_write',
    description:
      '维护 Tluo Memory：新增一条记忆，或改一条已有记忆的状态。' +
      '\n- action=create（默认）：记住用户的偏好、项目的约定、关键决定、踩过的坑。写入后标记"待复核"。' +
      '\n- action=question：给已有记忆挂"被质疑"标记，它仍然有效、仍会被召回，只是被标了出来。' +
      '\n- action=invalidate：判定已有记忆已经失效（被推翻、不再成立）。' +
      '\n- action=stale：判定已有记忆已过时（还成立，但情况变了，比如版本升级）。' +
      '\n- action=review：把已有记忆标成"待复核"，交给后续整理去核。' +
      '\n- action=settle：复核结清，摘掉"待复核"，可顺带调置信度。' +
      '\n不要写临时过程，不要写能从代码里直接读到的东西。维护类动作都要传 memoryId。' +
      '\nowner 人工记忆（origin=owner）受保护：任何 agent 都不能改它的正文、摘要、关键词、归属，也不能合并或拆分；只能打分、举旗、复核/结清或标记派生状态。与系统记忆需要合并时留给未来设置面板由 owner 编辑或批准。',
    parameters: {
      action: {
        type: 'string',
        description: '可选：create / question / invalidate / stale / review / settle。缺省 create',
        enum: ACTIONS,
      },
      content: {
        type: 'string',
        description:
          'action=create 时必填：一条能独立看懂的事实/决定/约定，一句话说清，不要照抄对话原文。' +
          '维护类动作时可选：写一句为什么这么改，会存进 questionedNote',
      },
      memoryId: { type: 'string', description: '维护类动作必填：要操作的已有记忆 id' },
      summary: { type: 'string', description: '可选的一句话标题（不超过 40 字），缺省从 content 截取' },
      domain: {
        type: 'string',
        description: '可选：owner（关于用户）/ project（关于当前项目）/ task（关于当前任务）。缺省 project',
        enum: ['owner', 'project', 'task'],
      },
      confidence: {
        type: 'number',
        description: 'create 时是初始置信度（缺省 0.5）；settle 时是复核后的新置信度',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: '记忆 id' },
          status: { type: 'string', description: 'pending_review / created / questioned / invalid / stale / reviewing / settled' },
          domain: { type: 'string', description: '落到的领域；维护类动作为空串' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: describe(value) }],
    },
    async execute(args, exec) {
      const session = exec?.agent?.session
      const sessionId = session?.id || 'unknown-session'
      const cwd = session?.header?.cwd || ''
      const action = ACTIONS.includes(args?.action) ? args.action : 'create'
      const note = String(args?.content || '').trim().slice(0, 200) || null
      const memoryId = args?.memoryId ? String(args.memoryId) : null

      if (action !== 'create') {
        if (!memoryId) throw new Error(`memoryId is required for action=${action}`)
        const hit = await applyMaintenance(store, action, memoryId, { note, confidence: args?.confidence })
        if (!hit) throw new Error('memory not found: ' + memoryId)
        return { id: hit.id, status: statusOf(action), domain: '' }
      }

      if (memoryId) {
        const hit = await store.questionMemory(memoryId, { by: 'memory_write', note })
        if (!hit) throw new Error('memory not found: ' + memoryId)
        return { id: hit.id, status: 'questioned', domain: '' }
      }

      const content = String(args?.content || '').trim()
      if (!content) throw new Error('content is required (or pass memoryId to maintain an existing memory)')
      const domain = ['owner', 'project', 'task'].includes(args?.domain) ? args.domain : 'project'
      const confidence = typeof args?.confidence === 'number' ? args.confidence : 0.5
      const seq = session?.seq ?? 0
      const rec = await store.createMemory({
        domain,
        domainKey: domain === 'project' ? cwd : domain === 'task' ? sessionId : 'owner',
        content,
        summary: args?.summary || content.slice(0, 40),
        confidence,
        validity: 'valid',
        needsReview: true,
        provenance: { sessionId, seqStart: seq, seqEnd: seq },
        sessionId,
      })
      return { id: rec.id, status: 'pending_review', domain: rec.domain }
    },
  }
}

async function applyMaintenance(store, action, id, { note, confidence }) {
  const by = 'memory_write'
  switch (action) {
    case 'question':
      return store.questionMemory(id, { by, note })
    case 'invalidate':
    case 'stale':
      return store.setValidity(id, VALIDITY_OF[action], { by, note })
    case 'review':
      return store.markForReview(id, { by, note })
    case 'settle':
      return store.settleReview(id, { by, note, confidence })
    default:
      return null
  }
}

function statusOf(action) {
  return {
    question: 'questioned',
    invalidate: 'invalid',
    stale: 'stale',
    review: 'reviewing',
    settle: 'settled',
  }[action]
}

function describe(v) {
  if (v.domain) return `已记下（${v.domain}, 待复核）：${v.id}`
  switch (v.status) {
    case 'questioned':
      return `已标记为被质疑：${v.id}（记忆仍然有效，召回时会带标记）`
    case 'invalid':
      return `已标记失效：${v.id}`
    case 'stale':
      return `已标记过时：${v.id}`
    case 'reviewing':
      return `已标记待复核：${v.id}`
    case 'settled':
      return `复核已结清：${v.id}`
    default:
      return `已更新：${v.id}`
  }
}
