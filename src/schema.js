import { z } from 'zod'

/** 一维领域枚举。本期启用 owner / project / task，team 与 agent 保留位（见 ARCHITECTURE 1.1）。 */
export const DOMAINS = ['owner', 'team', 'project', 'agent', 'task']

/** 有效性四态（见 ARCHITECTURE 1.3）。 */
export const VALIDITY = ['valid', 'questioned', 'invalid', 'stale']

/** 候选料阶段（见 ARCHITECTURE 2.1）。 */
export const CANDIDATE_STAGE = ['pending', 'audited', 'rejected', 'skipped']

/** 单条记忆的硬上限（ARCHITECTURE 8.1.1 第 15 条）。写入侧校验，超限直接拒绝。 */
export const LIMITS = {
  /** 一条记忆正文最多多少字符。mnemon 的事故就是没有这个上限。 */
  contentChars: 4000,
  /** 摘要最多多少字符。召回列表里只显示摘要。 */
  summaryChars: 200,
  /** 一条记忆最多带几个关键词。 */
  keywords: 10,
  /** owner 人工置顶的一条文本最多多少字符（设置面板写入）。 */
  pinnedChars: 1000,
}

/** 一条长期记忆。字段对应 ARCHITECTURE 2.0。 */
export const memorySchema = z.object({
  id: z.string(),
  domain: z.enum(DOMAINS),
  domainKey: z.string(),
  /**
   * 来源（2026-12-16 用户纠正）：`derived` = 会话/整理流程产出的普通记忆（默认）；
   * `owner` = owner 人工填写的**普通**记忆（由设置面板以后经 `ctx.memoryManual` 写入）。
   * 人工记忆不等于 pinned：只有显式标了 pinned 的才进 `pins` 表（常驻层最高优先）；
   * 这里 `origin === 'owner'` 的条目没有置顶特权，照常参与打分、档位与反馈。
   */
  origin: z.enum(['derived', 'owner']).default('derived'),
  content: z.string(),
  summary: z.string(),
  /** 检索用关键词。只存原文，归一化在查询时现算（8.1.1 第 12 条）。 */
  keywords: z.array(z.string()).default([]),
  /**
   * 注入档位（⑤ v1）：`active` 进常驻块、`passive` 留给 pre-step 接口、
   * `unlisted` 只靠工具检索。默认 `unlisted`——新记忆先不占常驻预算，等 agent 判断。
   */
  recall: z.enum(['active', 'passive', 'unlisted']).default('unlisted'),
  /**
   * 常驻价值分 0–1。由 timer/backlog 的 agent 写，程序拿它排序（⑤ v1 决策）。
   * 没打过分时 0.5 中性；`salienceNote` 是打分理由，可回滚、可解释。
   */
  salience: z.number().min(0).max(1).default(0.5),
  salienceNote: z.string().nullable().default(null),
  confidence: z.number().min(0).max(1),
  validity: z.enum(VALIDITY),
  fingerprint: z.string(),
  version: z.number().int().nonnegative(),
  provenance: z.object({
    sessionId: z.string(),
    seqStart: z.number(),
    seqEnd: z.number(),
  }),
  mergedInto: z.string().nullable(),
  duplicateOf: z.string().nullable(),
  needsReview: z.boolean(),
  /**
   * 被质疑标记。独立于 validity：① 只能把它置 true，绝不能动 validity。
   * 按用户裁定——① 不得把记忆判成失效/过时，只能"举旗"，记忆照样 valid、照样被召回，
   * 召回时把这个标记一并带给模型，由模型自己决定信不信。摘旗/判死归主流程（⑧）。
   */
  questioned: z.boolean().default(false),
  questionedBy: z.string().nullable().default(null),
  questionedNote: z.string().nullable().default(null),
  questionedAt: z.number().nullable().default(null),
  /**
   * 向量。null = 没算过；对象形式把 model/dim/dtype 与向量绑在一起，
   * 换模型时老数据仍能按自己的元信息解释（ARCHITECTURE 8.1.1 第 14 条）。
   */
  embedding: z
    .object({
      model: z.string(),
      dim: z.number().int().positive(),
      dtype: z.enum(['float32', 'float16', 'int8']),
      /** base64 编码的定长向量。 */
      data: z.string(),
    })
    .nullable(),
  /**
   * 存档（工作区关闭时触发）。与 validity 正交：存档不改变"这条记忆对不对"，
   * 只表示"它的归属工作区已经不在了，先收起来"。存档的记忆默认不参与召回，
   * 但可以被 `memory_migrate` 迁移到新工作区后恢复。
   */
  archivedAt: z.number().nullable().default(null),
  /** 存档原因，例如 `workspace-closed:D:\old`。 */
  archivedReason: z.string().nullable().default(null),
  /** 迁移来源（工作区路径或 `session:<id>`），迁移后保留用于追溯。 */
  migratedFrom: z.string().nullable().default(null),
  migratedAt: z.number().nullable().default(null),
  /**
   * 存档标记：归属的工作区已关闭（ARCHITECTURE 12.2.2）。
   * **不是失效**——validity 不变，只是默认不参与召回；迁到新工作区后清空。
   */
  archivedAt: z.number().nullable().default(null),
  archivedReason: z.string().nullable().default(null),
  /** 迁移痕迹：从哪个归属迁过来的（工作区路径或 `session:<id>`）。 */
  migratedFrom: z.string().nullable().default(null),
  migratedAt: z.number().nullable().default(null),
  createdAt: z.number(),
  updatedAt: z.number(),
})

/** 一条候选料。只存指针（seqRange），不存原文；字段对应 ARCHITECTURE 2.1。 */
export const candidateSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  cwd: z.string(),
  turn: z.number(),
  seqStart: z.number(),
  seqEnd: z.number(),
  topic: z.string(),
  summary: z.string(),
  rationale: z.string(),
  signals: z.array(z.string()),
  stage: z.enum(CANDIDATE_STAGE),
  skipReason: z.string().nullable(),
  verifyVerdict: z.string().nullable(),
  /** ① 给出裁决时的一句话理由；与 auditResult 分开存，两个环节各留各的痕。 */
  verifyNote: z.string().nullable().default(null),
  auditResult: z.string().nullable(),
  memoryId: z.string().nullable(),
  createdAt: z.number(),
})

/** 每个会话的处理水位。R1 判据用 lastProcessedSeq，① 判"上一轮已复核"用 lastVerifiedTurn。 */
export const progressSchema = z.object({
  lastProcessedSeq: z.number(),
  lastVerifiedTurn: z.number(),
  /**
   * 历史会话上次被整理时的 `sessionPersistence.stat().revision`（ARCHITECTURE §3 判据）。
   * 活会话比 seq，历史会话比 revision；相同就说明没变，不必重读。
   * 加字段走迁移纪律 F1（有默认值，不升 domain 版本）。
   */
  lastRevision: z.string().nullable().default(null),
  updatedAt: z.number(),
})

/** 存量审查报出的六类问题（见 s2-scan.md）。`review-backlog` 是本地新增的第 6 类。 */
export const FINDING_TYPES = ['conflict', 'stale-fact', 'redundant', 'misplaced', 'vague', 'review-backlog']

/** 一条存量审查结论。只报不改——改动由主流程 agent 拿工具去做。 */
export const findingSchema = z.object({
  id: z.string(),
  runId: z.string(),
  type: z.enum(FINDING_TYPES),
  memoryIds: z.array(z.string()),
  summary: z.string(),
  suggestedAction: z.string(),
  confidence: z.string(),
  /** open = 还没人处理；applied = 主流程已按它改了；dismissed = 复核后判定不成立。 */
  status: z.enum(['open', 'applied', 'dismissed']),
  createdAt: z.number(),
  /** 判掉时留痕：谁判的、什么时候、为什么。dismissed 但没有理由是说不通的。 */
  dismissedAt: z.number().nullable().default(null),
  dismissedBy: z.string().nullable().default(null),
  dismissNote: z.string().nullable().default(null),
})

/**
 * B4 跨运行断点续跑的可选元数据（stage 1）。全部字段带默认值/可空，
 * 旧 run 行（没有 origin/task/resume）必须继续 parse 成功。
 *
 * completion 是“完成提交”的幂等载荷：run 进入 completed 后，由
 * store.applyRunCompletion 依据它推进/清除 s2state 的扫描水位。
 */
export const runCompletionSchema = z
  .object({
    kind: z.enum(['timer', 'backlog', 'manual-all']).nullable().optional().default(null),
    scanCursorBefore: z.string().nullable().optional().default(null),
    scanCursorAfter: z.string().nullable().optional().default(null),
    scanDone: z.boolean().optional().default(false),
    doneAt: z.number().nullable().optional().default(null),
    fullScanDone: z.boolean().optional().default(false),
    backlogDone: z.boolean().optional().default(false),
    applyAfter: z.number().nullable().optional().default(null),
    appliedAt: z.number().nullable().optional().default(null),
  })
  .passthrough()

export const runLeaseSchema = z
  .object({
    attempt: z.number().int().positive(),
    owner: z.string().default(''),
    since: z.number().default(0),
  })
  .passthrough()

export const runResumeSchema = z
  .object({
    version: z.number().int().positive().default(1),
    /** 已开始的执行次数；下一次 claim 得到 attempts+1。 */
    attempts: z.number().int().nonnegative().default(0),
    stopReason: z.string().nullable().optional().default(null),
    interruptedAt: z.number().nullable().optional().default(null),
    blockedBy: z.enum(['usage-guard', 'needs-review']).nullable().optional().default(null),
    /** 仅活跃 attempt 持有；否则 null。 */
    lease: runLeaseSchema.nullable().optional().default(null),
    completion: runCompletionSchema.nullable().optional().default(null),
    /** 启动对账补写 completed 的时刻（与 endedAt 的真实结束语义分开）。 */
    finalizedAt: z.number().nullable().optional().default(null),
  })
  .passthrough()
  .nullable()
  .optional()

const ledgerUsageCounterSchema = z.object({
  calls: z.number().nonnegative().default(0),
  tokens: z.number().nonnegative().default(0),
  inputTokens: z.number().nonnegative().default(0),
  outputTokens: z.number().nonnegative().default(0),
  cacheReadTokens: z.number().nonnegative().default(0),
  cacheWriteTokens: z.number().nonnegative().default(0),
})

/** 台账 v2 的累计用量（跨 attempt）；byKind 保留旧 meter 的分桶（可选）。 */
const ledgerUsageSchema = z
  .object({
    calls: z.number().nonnegative().default(0),
    tokens: z.number().nonnegative().default(0),
    inputTokens: z.number().nonnegative().default(0),
    outputTokens: z.number().nonnegative().default(0),
    cacheReadTokens: z.number().nonnegative().default(0),
    cacheWriteTokens: z.number().nonnegative().default(0),
    byKind: z.record(z.string(), z.any()).optional(),
  })
  .default({})

/** 一次主流程运行的留痕，用于汇报与排查。 */
export const runSchema = z.object({
  id: z.string(),
  trigger: z.enum(['idle', 'backlog', 'timer', 'manual']),
  /**
   * 该次运行所属的整理角色。旧版本的 run 没有写 role（部分旧记录只有
   * trigger），所以必须可空并保留默认值；读取侧会按 trigger / ledger 回退。
   */
  role: z.string().nullable().default(null),
  scope: z.string(),
  status: z.enum(['running', 'completed', 'partial', 'failed', 'skipped', 'interrupted']),
  /** B4：最初由自动触发还是 owner 手动发起；旧记录没有该字段。 */
  origin: z.enum(['auto', 'owner']).nullable().optional(),
  /**
   * B4：原始任务输入快照（只存 JSON 数据：role/scope/cwd/sessionIds/
   * revisions/pending/batch 等）。缺失或残缺时该 run 不可续，只按旧语义处理。
   */
  task: z.any().nullable().optional(),
  /** B4：attempt 次数、租约、停因/阻断与完成提交载荷；旧记录没有该字段。 */
  resume: runResumeSchema,
  /**
   * 外层会话批次（目前仅自动全库整理按游标跨轮分批）。记录该次运行开始时
   * 的页序号/总页数快照；旧 run、单批任务和会话/工作区整理为 null。
   */
  batch: z
    .object({
      index: z.number().int().positive(),
      total: z.number().int().positive(),
    })
    .refine((b) => b.index <= b.total, { message: 'batch.index must not exceed batch.total' })
    .nullable()
    .default(null),
  detail: z.string().nullable(),
  findings: z.number(),
  changes: z.number(),
  /**
   * 存量审查的诊断。
   *
   * 为什么 findings 旁边还必须有这个：`runScan` 在「库为空」「解析不出路由」
   * 「每批调用都失败」三种情形下都返回空数组，落到 findings 上与「审了没毛病」
   * 一模一样。有这个字段，`scanned=0` 才说得清是「根本没审」。
   *
   * 允许 null 是因为 v2 之前的历史 run 没有这个字段（zod 的 default 补不上嵌套对象）。
   */
  scan: z
    .object({
      scanned: z.number().default(0),
      batches: z.number().default(0),
      failed: z.number().default(0),
      // 被拆半重试的批数：失败但救回来了的，要能看出来，不然"没毛病"和
      // "一直在拆半"在诊断里长得一样。
      splits: z.number().default(0),
      route: z.string().nullable().default(null),
      error: z.string().nullable().default(null),
    })
    .nullable()
    .default(null),
  /**
   * 程序侧附加计数（结构化字段，ARCHITECTURE 12.3）。
   *
   * 为什么不是拼进 `detail`：存档数、关键词数这类"程序知道、模型不知道"的计数
   * 拼成自然语言会被渲染层的 `slice(0, 200)` 裁掉（2026-12-13 实测 detail 323 字符，
   * 末尾计数丢失）。分字段存，UI/状态各自取，不再互相挤。
   * 老 run 没有该字段 → null，渲染时跳过。
   */
  side: z
    .object({
      keywords: z.number().default(0),
      archived: z.number().default(0),
      /**
       * 元数据整理（tidy）的结构化结果。旧 run 没有该字段 → null。
       * `applied` 是已落库的整理操作数（=keywords 兼容字段）；`total` 是本次挑中的
       * 待整理条数（受 s2TidyBatchSize 总上限约束）；`skipped` 表示 tidy 没有正常跑完；
       * `reason` 记录跳过原因（timeout / aborted / disabled / empty / no-route / error /
       * core-incomplete）。核心 agent 阶段已完成时，tidy 被超时打断不改 run 状态。
       */
      tidy: z
        .object({
          applied: z.number().default(0),
          total: z.number().default(0),
          skipped: z.boolean().default(false),
          reason: z.string().nullable().default(null),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .default(null),
  /** 本次运行实际记账的模型用量（主代理各步 + scan/tidy 辅助调用）。 */
  usage: z
    .object({
      calls: z.number().default(0),
      tokens: z.number().default(0),
      inputTokens: z.number().default(0),
      outputTokens: z.number().default(0),
      cacheReadTokens: z.number().default(0),
      cacheWriteTokens: z.number().default(0),
      byKind: z.record(z.object({
        calls: z.number().default(0),
        tokens: z.number().default(0),
        inputTokens: z.number().default(0),
        outputTokens: z.number().default(0),
        cacheReadTokens: z.number().default(0),
        cacheWriteTokens: z.number().default(0),
      })).default({}),
    })
    .nullable()
    .optional(),
  /**
   * S2 运行台账：已成功的工具回执、已关候选、已改记忆与已读原文。
   * 旧 run 没有该字段；台账不依赖对话历史或压缩事件，供幂等重放与动态进度提示使用。
   */
  ledger: z
    .object({
      version: z.number().int().positive(),
      runId: z.string().default(''),
      taskSessionId: z.string().default(''),
      role: z.string().default(''),
      phase: z.enum(['working', 'reported']).default('working'),
      report: z
        .object({ summary: z.string().default(''), skipped: z.string().default(''), at: z.number().default(0) })
        .nullable()
        .default(null),
      changes: z.number().int().nonnegative().default(0),
      closed: z.number().int().nonnegative().default(0),
      changedMemories: z.record(z.string(), z.any()).default({}),
      closedCandidates: z.record(z.string(), z.any()).default({}),
      receipts: z.record(z.string(), z.any()).default({}),
      sourceReads: z.record(z.string(), z.any()).default({}),
      sourceCursors: z.record(z.string(), z.any()).default({}),
      /** B4 台账 v2：跨 attempt 累计的模型用量（旧 v1 台账缺省为全 0）。 */
      usage: ledgerUsageSchema,
      /** B4 台账 v2：未决/待核对的副作用意图（键 = receiptKey）；旧 v1 台账缺省 {}。 */
      intents: z.record(z.string(), z.any()).default({}),
      updatedAt: z.number().default(0),
    })
    .nullable()
    .optional(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  /**
   * 启动时回收上一进程遗留 running 记录的时刻。`endedAt` 仍保持为空：
   * 进程退出发生在什么时候无人知晓，不能把恢复时刻伪装成真实结束时间。
   */
  orphanedAt: z.number().nullable().default(null),
})

const usageCounterSchema = z.object({
  calls: z.number().default(0),
  tokens: z.number().default(0),
  inputTokens: z.number().default(0),
  outputTokens: z.number().default(0),
  cacheReadTokens: z.number().default(0),
  cacheWriteTokens: z.number().default(0),
})

/**
 * 主流程的全局状态（单行，key 恒为 'global'）。
 * cursor 是"定时扫描走到哪了"的断点：N 个工作区 × M 个会话一轮扫不完，
 * 下一轮从 lastScanCursor 继续，不从头再来。
 */
export const s2StateSchema = z.object({
  lastFullScanAt: z.number(),
  lastScanCursor: z.string().nullable(),
  /**
   * 存量审查（runScan）的增量游标：上一次审到哪条活记忆的稳定键（记忆 id）。
   * 与 `lastScanCursor`（timer 取会话批的分页游标）是两件事：会话批分页按
   * `cwd|sessionId`，审查分页按记忆 id 排序。null = 从头开始/上一圈已扫完。
   * 新增字段带 default(null)，读旧数据时由 zod 补齐，不升 domain 版本。
   */
  auditCursor: z.string().nullable().default(null),
  lastBacklogScanAt: z.number(),
  lastIdleScanAt: z.number(),
  /**
   * 上次收集工作区/会话时的失败原因，null 表示正常。
   * 加这个字段是因为曾经把 `cannot get property "sessions" without inject`
   * 吞成空数组，S2 空转了整整一天而日志里毫无痕迹（ARCHITECTURE 11.6）。
   */
  lastCollectError: z.string().nullable().default(null),
  /**
   * 记忆模型调用（含主对话旁挂的 detect/audit/verify 与 S2 的 scan/tidy/主代理）
   * 的真实用量与事前预期。日、月各一套；实际 tokens 与上游同口径（优先上游
   * totalTokens，缺失时含缓存读写）。
   * 不设固定累计额度，仅作为异常偏离判断的依据。
   */
  usage: z
    .object({
      day: z.string(),
      month: z.string().default(''),
      total: z.object({
        calls: z.number().default(0),
        tokens: z.number().default(0),
        inputTokens: z.number().default(0),
        outputTokens: z.number().default(0),
        cacheReadTokens: z.number().default(0),
        cacheWriteTokens: z.number().default(0),
      }),
      monthTotal: z.object({
        calls: z.number().default(0),
        tokens: z.number().default(0),
        inputTokens: z.number().default(0),
        outputTokens: z.number().default(0),
        cacheReadTokens: z.number().default(0),
        cacheWriteTokens: z.number().default(0),
      }).default({}),
      forecast: z.object({
        day: z.object({ calls: z.number().default(0), tokens: z.number().default(0), units: z.number().default(0) }).default({}),
        month: z.object({ calls: z.number().default(0), tokens: z.number().default(0), units: z.number().default(0) }).default({}),
      }).default({}),
      byRole: z.record(z.object({
        calls: z.number().default(0),
        tokens: z.number().default(0),
        inputTokens: z.number().default(0),
        outputTokens: z.number().default(0),
        cacheReadTokens: z.number().default(0),
        cacheWriteTokens: z.number().default(0),
      })).default({}),
      byKind: z.record(z.object({
        calls: z.number().default(0),
        tokens: z.number().default(0),
        inputTokens: z.number().default(0),
        outputTokens: z.number().default(0),
        cacheReadTokens: z.number().default(0),
        cacheWriteTokens: z.number().default(0),
      })).default({}),
      // 当前日的职责分桶，以及跨日保留的完整日账（供过去 7 天堆叠图读取）。
      // 旧数据没有这两个字段，缺省为空；today 永远从活账 byDuty/byKind 读取。
      byDuty: z.record(usageCounterSchema).default({}),
      history: z.record(z.object({
        total: usageCounterSchema,
        byDuty: z.record(usageCounterSchema).default({}),
        byKind: z.record(usageCounterSchema).default({}),
      })).default({}),
      monthByKind: z.record(z.object({
        calls: z.number().default(0),
        tokens: z.number().default(0),
        inputTokens: z.number().default(0),
        outputTokens: z.number().default(0),
        cacheReadTokens: z.number().default(0),
        cacheWriteTokens: z.number().default(0),
      })).default({}),
    })
    .nullable()
    .default(null),
  /**
   * 实际花费明显高于事前预期时，暂停记忆模型调用并等待 owner 在面板确认。
   * guard 独立于 autoBackoff：后者只控制自动触发的失败重试，仍允许 owner 手动排查。
   */
  usageGuard: z
    .object({
      paused: z.boolean().default(false),
      code: z.string().default('usage-deviation'),
      scope: z.string().default('day'),
      reason: z.string().default(''),
      at: z.number().default(0),
      day: z.string().nullable().default(null),
      month: z.string().nullable().default(null),
      actualTokens: z.number().default(0),
      plannedTokens: z.number().default(0),
      actualUnits: z.number().default(0),
      plannedUnits: z.number().default(0),
      ratio: z.number().default(0),
      role: z.string().nullable().default(null),
      kind: z.string().nullable().default(null),
      acknowledgedAt: z.number().nullable().default(null),
    })
    .nullable()
    .default(null),
  /**
   * 自动触发（idle/backlog/timer）的失败退避与熔断状态。失败不推进扫描水位；
   * 独立记 nextRetryAt/circuitOpenUntil，轮询到点也必须等这里放行。
   */
  autoBackoff: z
    .record(z.object({
      failures: z.number().default(0),
      nextRetryAt: z.number().default(0),
      circuitOpenUntil: z.number().default(0),
      lastError: z.string().nullable().default(null),
      lastFailedAt: z.number().default(0),
    }))
    .nullable()
    .default(null),
  updatedAt: z.number(),
})

/**
 * B 通道的会话级名单（键 = 会话 id）。两个写入方：
 * - idle 慢判断（source='idle'）：整理这个会话时，通读对话后给出「未来几轮值得给全文」的名单；
 * - 主对话快选（source='model'）：模型自己调 memory_use 点名一条。
 * 每条带 `ttlTurns`：从 `createdAt` 之后数 `turn/start`，超过这个轮数就过期（退回索引/退出 B）。
 * 写在会话上而不是记忆上：同一条记忆在不同会话里的热度不同，不能被别的会话误用。
 */
export const bplanItemSchema = z.object({
  id: z.string(),
  score: z.number(),
  reason: z.string().nullable().default(null),
  source: z.enum(['idle', 'model']),
  ttlTurns: z.number(),
  createdAt: z.number(),
})
export const bplanSchema = z.object({
  sessionId: z.string(),
  items: z.array(bplanItemSchema).default([]),
  updatedAt: z.number(),
})

/**
 * pin（⑥ 用户拍板，2026-12-16；同日纠正）：**只有显式标记 pinned 的** owner 人工记忆
 * 才在 `pins` 表里，不再是 memories 上的一个布尔位，也不等于全部人工记忆
 * （未标记的走 `memories` + `origin='owner'`，见 `src/manual.js`）。
 * 作用域三档：global / workspace / session；常驻层（A）预算优先级最高，占用后其余记忆相应减少。
 */
export const PIN_SCOPES = ['global', 'workspace', 'session']
export const pinSchema = z.object({
  id: z.string(),
  scope: z.enum(PIN_SCOPES),
  /** global 为空；workspace 归一化路径；session 为会话 id。 */
  scopeKey: z.string().default(''),
  content: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

/**
 * ⑥ 使用与反馈的事件表（事件型，append；曝光聚合成一行带 count）。
 * - exposed：B 索引/常驻层把哪些记忆露给了会话（程序记，按 会话×记忆 聚合 count）。
 * - read：memory_search 命中 / memory_get 取到（程序记，逐次事件）。
 * - picked：主对话 memory_use 点名（程序记，逐次事件）。
 * - judged：「这一次有没有帮上忙」的判定（idle 写 source='idle'；owner 面板写 source='owner'）。
 *   judged 的 score 为 0–1 连续分（1 关键 / 0.7 帮上忙 / 0.5 有些助力 / 0.3 没帮上忙 / 0 反作用）；
 *   score === null 表示「判断不了」，也要记录，但不是 0 分。
 *   A1 owner 两态反馈（source='owner'、sessionId='owner-panel'、id='fbo:<memoryId>'，每条记忆一行）：
 *   useful→0.7「帮上忙」、unhelpful→0.3「没帮上忙」；仅记录供 owner 查看/改评，
 *   不参与 ⑦ 自动强化/自动举旗/晋升，也不被 foldFeedback 折叠（见 store.js/reinforce.js）。
 */
export const FEEDBACK_KINDS = ['exposed', 'read', 'picked', 'judged']
export const FEEDBACK_SOURCES = ['program', 'idle', 'owner']
export const feedbackSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  memoryId: z.string(),
  kind: z.enum(FEEDBACK_KINDS),
  source: z.enum(FEEDBACK_SOURCES).default('program'),
  /** 只有 exposed（按 会话×记忆 聚合）> 1；其余事件恒为 1。 */
  count: z.number().int().positive().default(1),
  /** 仅 judged 使用；null = 判断不了。 */
  score: z.number().min(0).max(1).nullable().default(null),
  note: z.string().nullable().default(null),
  createdAt: z.number(),
  updatedAt: z.number(),
})

/**
 * 反馈事件过期前折叠出的「每条记忆终身累计汇总」（键 = memoryId，永久保留）。
 * 结构同 feedback 但只按记忆聚合，不会话化。
 */
export const feedbackStatsSchema = z.object({
  memoryId: z.string(),
  exposedCount: z.number().default(0),
  readCount: z.number().default(0),
  pickedCount: z.number().default(0),
  judgedCount: z.number().default(0),
  unknownCount: z.number().default(0),
  usefulnessSum: z.number().default(0),
  usefulnessCount: z.number().default(0),
  /**
   * ⑦ 加强用（2026-12-17）：终身累计的“正/负向证据”。
   * 只统计 judged 且 score 非空的记录；score ≥ 0.5 记正向积分 +0.05×score，
   * score < 0.5 记负向扣分 0.05×(1−score)。折进来的旧行没有这些字段 → default 0。
   */
  positiveCount: z.number().default(0),
  positiveCredit: z.number().default(0),
  negativeCount: z.number().default(0),
  negativeScoreSum: z.number().default(0),
  negativePenalty: z.number().default(0),
  zeroCount: z.number().default(0),
  minScore: z.number().min(0).max(1).nullable().default(null),
  updatedAt: z.number(),
})

/**
 * ⑦ 强化台账（键 = memoryId）：程序已经折算进 salience 的正向积分 / 负向扣分。
 * 幂等的关键——每轮用终身累计（feedbackstats + 活跃 judged）减这里的已应用值，
 * 同一批反馈只生效一次。`flaggedNegativeCount` / `flaggedZeroCount` 是上次自动举旗时
 * 已覆盖的证据量：摘旗后只有新负向证据才会再次自动举旗。
 */
export const reinforceSchema = z.object({
  memoryId: z.string(),
  positiveApplied: z.number().default(0),
  negativeApplied: z.number().default(0),
  lastDelta: z.number().default(0),
  lastSalience: z.number().default(0.5),
  flaggedNegativeCount: z.number().default(0),
  flaggedZeroCount: z.number().default(0),
  flaggedAt: z.number().nullable().default(null),
  lastAppliedAt: z.number().nullable().default(null),
  updatedAt: z.number(),
})

/**
 * ⑧ 遗忘墓碑（键 = 每次删除事件的 id）：只记录「哪条记忆被删、为何被删、清理了多少关联行」，
 * **绝不保存**正文、摘要、关键词或会话原文。自动清理与 owner 显式遗忘各写一条。
 */
export const FORGET_MODES = ['auto', 'owner']
export const forgetCountsSchema = z.object({
  candidates: z.number().int().nonnegative().default(0),
  findings: z.number().int().nonnegative().default(0),
  findingsTrimmed: z.number().int().nonnegative().default(0),
  bplanItems: z.number().int().nonnegative().default(0),
  feedbackRows: z.number().int().nonnegative().default(0),
  feedbackStats: z.number().int().nonnegative().default(0),
  reinforce: z.number().int().nonnegative().default(0),
  runsRedacted: z.number().int().nonnegative().default(0),
  textFieldsRedacted: z.number().int().nonnegative().default(0),
})
export const forgetLogSchema = z.object({
  id: z.string(),
  memoryId: z.string(),
  mode: z.enum(FORGET_MODES),
  reason: z.string(),
  origin: z.enum(['derived', 'owner']).default('derived'),
  domain: z.string().default(''),
  validity: z.string().nullable().default(null),
  recall: z.string().nullable().default(null),
  /**
   * pending = 已受理、尚未确认删除完成的操作意图（同样无正文）；complete = 已完成
   * 删除的墓碑。旧记录没有 state 时按 complete 读取。pending 的 deletedAt 为 null。
   */
  state: z.enum(['pending', 'complete']).default('complete'),
  startedAt: z.number().default(0),
  deletedAt: z.number().nullable().default(null),
  cleaned: forgetCountsSchema.default({}),
})

/**
 * 人工记忆合并申请（v8，2026-12-18）。整理 agent 不能直接合并 owner 人工记忆：
 * 当它认为系统记忆与人工记忆应当合并时，只能写一条 pending 申请，由 owner 在设置面板
 * 查看、编辑合并后的正文并批准或拒绝；批准前不改动任何记忆。
 */
export const MERGE_PROPOSAL_STATUS = ['pending', 'approved', 'rejected']
export const mergeProposalSchema = z.object({
  id: z.string(),
  keepId: z.string(),
  mergeIds: z.array(z.string()),
  /** 申请方拟的合并正文/摘要，owner 批准时可改。 */
  content: z.string(),
  summary: z.string(),
  reason: z.string().default(''),
  requestedBy: z.string().default('s2'),
  status: z.enum(MERGE_PROPOSAL_STATUS),
  createdAt: z.number(),
  decidedAt: z.number().nullable().default(null),
  decidedBy: z.string().nullable().default(null),
  decideNote: z.string().nullable().default(null),
  /** 系统决定原因的稳定代码（如 source-conflict）；owner 自己写的备注没有代码。 */
  decideCode: z.string().nullable().default(null),
  /** 批准后保留的那条记忆 id（目前恒为 keepId，留作以后调整保留项）。 */
  resultMemoryId: z.string().nullable().default(null),
})

/**
 * owner 人工记忆拆分申请（v9，2026-12-26）。整理 agent 不能直接拆分 owner 人工记忆：
 * 当它认为一条人工记忆装了多件不相干的事时，只能写一条 pending 申请，写明源记忆当时的
 * 版本/正文与拟拆出的各部分；owner 在设置面板查看后批准或拒绝。批准前不改动任何记忆。
 * 首版 owner 只能批准或拒绝申请里原样的 parts，不支持在审批时改写 parts。
 */
export const SPLIT_PROPOSAL_STATUS = ['pending', 'approved', 'rejected']
/** 拆分申请的 parts 条数护栏：至少两条才叫拆；上限防止一条申请无限膨胀。 */
export const SPLIT_PROPOSAL_LIMITS = Object.freeze({ minParts: 2, maxParts: 20 })
export const splitProposalPartSchema = z.object({
  /** 该部分正文（已去首尾空白）。 */
  content: z.string(),
  summary: z.string().default(''),
  confidence: z.number().optional(),
  /** 所属领域/领域键：提交时已规范化为与源记忆相同，批准时仍按源记忆现态核对。 */
  domain: z.string(),
  domainKey: z.string().default(''),
})
export const splitProposalSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  /** 提交申请时源记忆的版本、正文与归一化指纹；批准时逐项核对，任一变化都算 parts 过期。 */
  sourceVersion: z.number(),
  sourceFingerprint: z.string(),
  sourceContent: z.string(),
  /** 申请方拟拆出的各部分（白名单字段，已规范化）。 */
  parts: z.array(splitProposalPartSchema),
  reason: z.string().default(''),
  requestedBy: z.string().default('s2'),
  status: z.enum(SPLIT_PROPOSAL_STATUS),
  createdAt: z.number(),
  decidedAt: z.number().nullable().default(null),
  decidedBy: z.string().nullable().default(null),
  decideNote: z.string().nullable().default(null),
  /** 批准意图里预先分配的拆出条 id（WAL）；pending/rejected 时为 null。 */
  plannedPartIds: z.array(z.string()).nullable().default(null),
  /** 批准并完成拆分后新建的各条记忆 id（按 parts 顺序）；null 表示尚未完成，非 null 即完成标记。 */
  resultPartIds: z.array(z.string()).nullable().default(null),
})

/** 新表接在原有表之后；domain 版本随之上调（见 DOMAIN_VERSION）。 */
export const TABLES = {
  memories: { valueSchema: memorySchema },
  candidates: { valueSchema: candidateSchema },
  progress: { valueSchema: progressSchema },
  findings: { valueSchema: findingSchema },
  runs: { valueSchema: runSchema },
  s2state: { valueSchema: s2StateSchema },
  bplans: { valueSchema: bplanSchema },
  pins: { valueSchema: pinSchema },
  feedback: { valueSchema: feedbackSchema },
  feedbackstats: { valueSchema: feedbackStatsSchema },
  reinforce: { valueSchema: reinforceSchema },
  forgetlog: { valueSchema: forgetLogSchema },
  mergeproposals: { valueSchema: mergeProposalSchema },
  splitproposals: { valueSchema: splitProposalSchema },
}

export const DOMAIN_NAME = 'tluo_memory'
/**
 * v7：新增 `forgetlog` 无正文墓碑表（⑧ 遗忘，2026-12-17）。追加式：读旧文件缺表当空表；
 * 1–6 均可兼容读取。
 *
 * v6：新增 `reinforce` 台账表（⑦ 加强，2026-12-17）；`feedbackstats` 带默认值追加
 * positiveCount / positiveCredit / negativeCount / negativeScoreSum / negativePenalty / zeroCount。
 * 都是追加式，读旧文件缺表当空表、新字段由 zod default 补 0；1–5 均可兼容读取。
 *
 * v5：新增 `pins` / `feedback` / `feedbackstats` 三张表（⑥ 使用与反馈 + pinned 人工置顶，
 * 2026-12-16）；同时 `memories.pinned` 布尔位退役改由 `pins` 表承载（仅显式置顶的
 * owner 人工记忆）；`memories.origin` 字段带默认值 `derived`，不另升版本。
 * 新表追加式：读旧文件缺表当空表、旧记录多出的 pinned 字段由 zod strip；
 * 1–4 均可兼容读取，版本闸门抬到 5。
 *
 * v4：新增 `bplans` 表（B 通道的会话级名单，2026-12-15）。新表是追加式的：
 * 读旧文件时 storage-json 把缺失的表当空表，不需要数据迁移；按既有做法
 * （v2 追加 findings/runs/s2state 时同样升了版本）把版本闸门抬到 4，
 * 并把 1–3 列进兼容列表。
 *
 * v8：新增 `mergeproposals` 人工/系统合并申请表（2026-12-18）。追加式：读旧文件缺表当空表；
 * 1–7 均可兼容读取。
 *
 * v9：新增 `splitproposals` 人工记忆拆分申请表（2026-12-26）。追加式：读旧文件（含 v8）
 * 缺表当空表，新记录字段由 zod default 补齐；1–8 均可兼容读取。
 * v9 同时带 B4 跨运行续跑的可选 run 字段（status='interrupted'、origin/task/resume）
 * 与 ledger v2 的 usage/intents：只新增可选/带默认字段，无新表，旧行仍可读，
 * 因此不再上调 DOMAIN_VERSION（保持 9）。
 *
 * 更早：v3 = `memories` 加 `keywords` + `embedding` 改对象（ARCHITECTURE 8.1.1）。
 */
export const DOMAIN_VERSION = 9
export const DOMAIN_COMPATIBLE = [1, 2, 3, 4, 5, 6, 7, 8]
