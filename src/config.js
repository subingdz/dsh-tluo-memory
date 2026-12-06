import Schema from '@deepseek-ai/schemastery'

/**
 * 插件配置（schemastery；DSH 的插件 Config 一律 schemastery，域内记录才是 zod）。
 * 字段全部扁平，避免嵌套 default 的兼容坑。
 */
export const Config = Schema.object({
  /** 总开关。关掉时插件不注册任何钩子与工具。 */
  enabled: Schema.boolean().default(true),
  /** 模式：eco = ② 程序粗筛 + ① 吃加强版粗筛料；default = ①② 都 LLM + 干净视图；enhance = ② 干净视图 + ① 整轮原文。 */
  mode: Schema.string().default('default'),
  /** 辅助 LLM 的路由覆写（缺省取当前会话 requestHeader().config，再退 agent.options）。 */
  llmProvider: Schema.string().default(''),
  llmModel: Schema.string().default(''),
  /**
   * 把辅助调用的推理档位压到该模型支持的最低档。
   * 理由（实测 group/deepseek-flash）：不指定档位时默认档先花掉 7000+ 字符推理，
   * 正文只输出 750 字符就被 maxTokens 截断，JSON 直接解析失败。压到最低档后
   * 推理 0 字符、正文完整。仅对暴露了推理档位的模型生效，其他模型无副作用。
   */
  preferLowestReasoning: Schema.boolean().default(true),
  /** ② 产候选料的单次输出上限与超时。输出上限必须覆盖最坏情况的候选条数，宁大勿小。 */
  detectMaxOutputTokens: Schema.number().default(4000),
  detectTimeoutMs: Schema.number().default(60000),
  /** 传进 ② 的物料字符上限（超出按前后截断，保留中间不保留）。 */
  detectMaxMaterialChars: Schema.number().default(24000),
  /** ③ 审核（S1 只做通过 / 拒绝）。 */
  auditEnabled: Schema.boolean().default(true),
  auditMaxOutputTokens: Schema.number().default(3000),
  auditTimeoutMs: Schema.number().default(60000),
  /** ① 复核上一轮原料。 */
  verifyEnabled: Schema.boolean().default(true),
  verifyMaxOutputTokens: Schema.number().default(4000),
  verifyTimeoutMs: Schema.number().default(60000),

  // ---- S2 主流程（见 ARCHITECTURE 3.2） ----
  /** 主流程总开关。关掉时定时器/积压/idle 三个触发都不注册，S2 工具也不注册。 */
  s2Enabled: Schema.boolean().default(true),
  /** 定时全量扫描间隔（毫秒）。默认一周。 */
  s2FullScanIntervalMs: Schema.number().default(7 * 24 * 3600 * 1000),
  /** 同一工作区积压多少条未审核候选才触发该区整理。 */
  s2BacklogThreshold: Schema.number().default(20),
  /** 两次积压触发之间的最小间隔（毫秒），防抖。 */
  s2BacklogCooldownMs: Schema.number().default(3600000),
  /** 会话 idle 后等多久再跑（毫秒）。留缓冲，避免与 ①② 抢同一轮。 */
  s2IdleDelayMs: Schema.number().default(60000),
  /**
   * 同一会话两次 idle 整理之间的最小间隔。
   *
   * 没有这道闸的话，**每一轮对话结束都会排一次整理**：一次整理实测要 400–900 秒，
   * 用户的对话节奏远快于此，于是整理队列永远排着下一个 idle 任务，agent 一批接
   * 一批地跑（实测重载插件后几分钟内又起了新一轮），既烧钱又让"空闲时整理"
   * 变成"持续的负载"。默认 30 分钟：一个会话半小时内最多整理一次，够用。
   */
  s2IdleCooldownMs: Schema.number().default(30 * 60 * 1000),
  /** 单次运行最多读几个会话，超出留到下一轮（游标续跑）。 */
  s2MaxSessionsPerRun: Schema.number().default(8),
  /** 主流程 agent 的单轮输出上限。 */
  s2AgentMaxOutputTokens: Schema.number().default(8000),
  /**
   * 一整次主流程运行的墙钟上限（毫秒）。超时即中止并留痕。
   *
   * 默认值按实测放宽：本机真实运行耗时的中位数约 300 秒，但有 5 次超过
   * 600 秒（最长 1501 秒），600 秒会稳定切掉重活。现在的语义是"防挂死"
   * 而不是"限时完成任务"——真挂死的运行连 1 秒都不会有产出。
   */
  s2RunTimeoutMs: Schema.number().default(45 * 60 * 1000),
  /** 存量审查每批发多少条记忆（受 s2AgentMaxOutputTokens 约束，宁小勿大）。 */
  s2ScanBatchSize: Schema.number().default(40),
  /** 存量审查单次调用的输出上限（审查只出 JSON 诊断，比 agent 小）。 */
  s2AuditMaxTokens: Schema.number().default(3000),
  /** review-backlog 的天数阈值：挂旗超过这么多天没处理就报。 */
  s2BacklogDays: Schema.number().default(7),
  /** enhance 模式下"间歇用整轮视图"的抽取比例：每 N 轮抽 1 轮。0 = 不用整轮视图。 */
  s2FullViewEvery: Schema.number().default(50),
})
