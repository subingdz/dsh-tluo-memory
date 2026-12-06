import { z } from 'zod'

/** 一维领域枚举。本期启用 owner / project / task，team 与 agent 保留位（见 ARCHITECTURE 1.1）。 */
export const DOMAINS = ['owner', 'team', 'project', 'agent', 'task']

/** 有效性四态（见 ARCHITECTURE 1.3）。 */
export const VALIDITY = ['valid', 'questioned', 'invalid', 'stale']

/** 候选料阶段（见 ARCHITECTURE 2.1）。 */
export const CANDIDATE_STAGE = ['pending', 'audited', 'rejected', 'skipped']

/** 一条长期记忆。字段对应 ARCHITECTURE 2.0。 */
export const memorySchema = z.object({
  id: z.string(),
  domain: z.enum(DOMAINS),
  domainKey: z.string(),
  content: z.string(),
  summary: z.string(),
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
  embedding: z.array(z.number()).nullable(),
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
})

/** 一次主流程运行的留痕，用于汇报与排查。 */
export const runSchema = z.object({
  id: z.string(),
  trigger: z.enum(['idle', 'backlog', 'timer', 'manual']),
  scope: z.string(),
  status: z.enum(['running', 'completed', 'partial', 'failed', 'skipped']),
  detail: z.string().nullable(),
  findings: z.number(),
  changes: z.number(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
})

/**
 * 主流程的全局状态（单行，key 恒为 'global'）。
 * cursor 是"定时扫描走到哪了"的断点：N 个工作区 × M 个会话一轮扫不完，
 * 下一轮从 lastScanCursor 继续，不从头再来。
 */
export const s2StateSchema = z.object({
  lastFullScanAt: z.number(),
  lastScanCursor: z.string().nullable(),
  lastBacklogScanAt: z.number(),
  lastIdleScanAt: z.number(),
  /**
   * 上次收集工作区/会话时的失败原因，null 表示正常。
   * 加这个字段是因为曾经把 `cannot get property "sessions" without inject`
   * 吞成空数组，S2 空转了整整一天而日志里毫无痕迹（ARCHITECTURE 11.6）。
   */
  lastCollectError: z.string().nullable().default(null),
  updatedAt: z.number(),
})

/** 四张新表接在原有三张之后；domain 版本随之上调（见 DOMAIN_VERSION）。 */
export const TABLES = {
  memories: { valueSchema: memorySchema },
  candidates: { valueSchema: candidateSchema },
  progress: { valueSchema: progressSchema },
  findings: { valueSchema: findingSchema },
  runs: { valueSchema: runSchema },
  s2state: { valueSchema: s2StateSchema },
}

export const DOMAIN_NAME = 'tluo_memory'
/** v2 只新增表，不改旧表字段；compatibleVersions 声明可就地读 v1 的存量记录。 */
export const DOMAIN_VERSION = 2
export const DOMAIN_COMPATIBLE = [1]
