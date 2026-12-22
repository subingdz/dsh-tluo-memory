import Schema from '@deepseek-ai/schemastery'

/**
 * 插件配置（schemastery；DSH 的插件 Config 一律 schemastery，域内记录才是 zod）。
 * 字段全部扁平，避免嵌套 default 的兼容坑。
 */
export const Config = Schema.object({
  /** 总开关。关掉时插件不注册任何钩子与工具。 */
  enabled: Schema.boolean().default(true),
  /**
   * DSH 左侧栏「长期记忆」入口开关（默认开启）。
   * 仅控制客户端是否注册 sidebar.panellist + main 面板；插件详情页行配置入口始终保留作为兜底。
   */
  uiSidebarEntry: Schema.boolean().default(true),
  /**
   * DSH 设置页「长期记忆」入口开关（默认关闭）。
   * 开启后在设置导航中增加同一套面板；插件详情页行配置入口始终保留作为兜底。
   */
  uiSettingsEntry: Schema.boolean().default(false),
  /** 模式：eco = ② 程序粗筛 + ① 吃加强版粗筛料；default = ①② 都 LLM + 干净视图；enhance = ② 干净视图 + ① 整轮原文。 */
  mode: Schema.string().default('default'),
  /** 全局辅助模型覆写（成对生效）；所有辅助调用与常驻角色共用的兜底。 */
  llmProvider: Schema.string().default(''),
  llmModel: Schema.string().default(''),
  /**
   * 三个常驻角色各自的模型路由。每项都是成对的 Provider/Model：
   * 两项都非空才生效；留空跟随全局辅助模型或默认路由。
   * S1 与 merge 跟随 idle，scan 与 tidy 跟随 timer；辅助调用不单独配置。
   * 面板从 DSH 的模型目录选择，写入的仍是普通字符串，配置文件保持扁平。
   */
  s2IdleProvider: Schema.string().default(''),
  s2IdleModel: Schema.string().default(''),
  s2BacklogProvider: Schema.string().default(''),
  s2BacklogModel: Schema.string().default(''),
  s2TimerProvider: Schema.string().default(''),
  s2TimerModel: Schema.string().default(''),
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
  /** 主流程总开关。关掉时 S2 管理工具与三个自动触发都不注册。 */
  s2Enabled: Schema.boolean().default(true),
  /**
   * 三个自动触发（idle / 积压 / 定时）的开关，**默认关闭**。
   *
   * 教训（2026-12-07）：插件装在 profile 里，DSH 每次启动都会加载它；只要它
   * 注册了 idle 钩子，日常对话每收一轮就会在 30 分钟冷却后自动起一次整理，
   * 而一次整理会重新通读整条会话（实测一次 idle run 读 13MB 会话、150 次工具
   * 调用、跑近 20 分钟）。这等于"常态化运行"——非测试期绝不能发生。
   *
   * 因此自动触发默认关掉：非测试期不跑；要实测自动触发时在 profile 配置里显式
   * 写 `s2AutoTriggers: true`。手动整理（`memory_s2_run` 工具）不受此开关影响。
   */
  s2AutoTriggers: Schema.boolean().default(false),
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
  /**
   * 主流程 agent 的单轮输出上限。
   *
   * 8000 是实测出来的"不够"值：2026-12-09 的 timer 运行一轮改了 13 处、清光 11 条
   * 审查结论，但每个 turn 都在最后一次 memory_update 之后被 maxTokens 截断，
   * 三轮都没走到 memory_report，运行只能记成"改动 13 处 · 没报告"。
   * 这个角色的单轮确实会读十几条记忆再批量改，输出预算给小了，能做的工作永远
   * 差最后一步收不了尾。32000 是给"读十几条 + 改十几条 + 写报告"留的余量。
   * 上游若不接受这么大的 maxTokens，会在 turn/end 里报 error，届时再往下调。
   */
  s2AgentMaxOutputTokens: Schema.number().default(32000),
  /**
   * 一整次主流程运行的墙钟上限（毫秒）。超时即中止并留痕。
   *
   * 默认值按实测放宽：本机真实运行耗时的中位数约 300 秒，但有 5 次超过
   * 600 秒（最长 1501 秒），600 秒会稳定切掉重活。现在的语义是"防挂死"
   * 而不是"限时完成任务"——真挂死的运行连 1 秒都不会有产出。
   */
  s2RunTimeoutMs: Schema.number().default(45 * 60 * 1000),
  /**
   * 固定累计预算（与按模型窗口动态计算的“单次请求上下文预算”不同）：
   * 单次 S2 任务累计最多消耗多少 token / 调用模型多少次；跨子代理与 scan/tidy
   * 全部计入。达到上限会中止本任务，不推进调度水位。
   */
  s2TaskTokenBudget: Schema.number().default(500000),
  s2TaskMaxCalls: Schema.number().default(24),
  /** 插件今日全部模型调用（主对话旁挂 + S2 全部角色/辅助调用）的累计 token 安全阀。 */
  s2DailyTokenBudget: Schema.number().default(10000000),
  /** 自动触发失败后的退避：首次等待、连续失败达到阈值后熔断及其开启时长。 */
  s2AutoBackoffBaseMs: Schema.number().default(5 * 60 * 1000),
  s2AutoCircuitThreshold: Schema.number().default(3),
  s2AutoCircuitOpenMs: Schema.number().default(6 * 60 * 60 * 1000),
  /** 每次请求动态扣掉的安全余量（token），用于系统提示与协议开销。 */
  s2ContextSafetyTokens: Schema.number().default(1024),
  /**
   * 存量审查每批发多少条记忆。
   *
   * 教训（2026-12-09 首次真机全库审查）：默认 40 条时 5 批全部失败，原因不是路由
   * 也不是超时，而是**输出被 maxTokens 截断**——40 条记忆要模型逐组比对，产出的
   * findings JSON 轻松超过 3000 token，截断后 JSON 不完整、解析必然失败，表现成
   * "审查了但一条没报"。现在默认 12 条：单批产出可控，批数变多但每次调用更便宜，
   * 且失败只丢 12 条而不是 40 条。
   */
  s2ScanBatchSize: Schema.number().default(12),
  /**
   * 存量审查单次运行最多读几批（= s2ScanBatchSize 的批数）。
   *
   * 这是 8.4.7 说的"整次体检有 token 上限"的落地形式：审查是低频批量任务，
   * 一次读不完就留到下周，不要为了"一次扫干净"把预算打穿。默认 5 批 ≈ 200 条，
   * 在 S2 的规模（当前 132 条）下等于一轮扫完，等到库变大才真正开始限流。
   */
  s2ScanMaxBatches: Schema.number().default(5),
  /** ③ 候选审核单次调用的输出上限（审一批候选、只出 JSON 判定）。 */
  s2AuditMaxTokens: Schema.number().default(3000),
  /**
   * 存量审查单次调用的输出上限。
   *
   * 与 `s2AuditMaxTokens` 分开：③ 一次审一批候选，产出很小；存量审查要逐组比对
   * 一批记忆，产出大得多。2026-12-09 首次全库审查用 3000 时 5 批全被截断，
   * 所以这里单独给 8000，并且不再和 ③ 共用一个旋钮。
   */
  s2ScanMaxTokens: Schema.number().default(8000),
  /**
   * 一次 timer 运行里最多给多少条记忆补关键词（tidy）。
   *
   * 为什么单独一个旋钮：tidy 是"每条记忆一次便宜调用"的维护活，不该拖长每次运行。
   * timer 是全库治理，顺手补一批；0 = 关闭。默认 40 条 ≈ 一次调用。
   * `keywords` 落库规则见 ARCHITECTURE 8.1.1 第 12 条。
   */
  s2TidyBatchSize: Schema.number().default(40),
  /**
   * 常驻块预算（token）。2026-12-14 用户暂行 **10,000**。
   * 2026-12-16 ⑥ 拍板：owner 在设置面板写的人工 pinned 文本（pins 表，全局/工作区/会话级）
   * 优先级最高、先占这份预算；余下的字符额度才给 active 记忆。
   *
   * 字符换算在 `src/recall/resident.js`（1 token ≈ 1.7 中文字符）。
   */
  s2ResidentBudgetTokens: Schema.number().default(10000),
  /** 关掉常驻块（A 档位只剩工具可见）。排查或对比实验时用。 */
  s2ResidentEnabled: Schema.boolean().default(true),
  /**
   * B 通道（passive 档 · 任务线记忆索引）预算（token）。2026-12-15 用户暂行 **6,000**，
   * 视试运行效果最终裁定。换算沿用 1 token ≈ 1.7 字符（与常驻块同一口径）；
   * `0` = 关闭 B 通道（不注入任何清单）。`src/recall/passive.js` 使用。
   */
  s2PassiveBudgetTokens: Schema.number().default(6000),
  /**
   * B 通道每个会话最多列多少条（兜底；先到字符预算就停）。默认 **60**：
   * 实测本库摘要平均 85 字符、p90 137 字符，60 条按 p90 算约 10,500 字符（略高于
   * 6k token 的 10,200 字符），所以正常情况下字符预算是更紧的那道闸。
   */
  s2PassiveMaxEntries: Schema.number().default(60),
  /** idle 慢判断一次最多提名多少条写进会话级 B 名单（整份替换；默认 20）。 */
  s2PlanMaxEntries: Schema.number().default(20),
  /** idle 写进 B 名单的条目默认维持多少个用户回合（从写入后开始数 turn/start）。 */
  s2PlanTtlTurns: Schema.number().default(10),
  /** 主模型 memory_use 点名的条目默认维持几个用户回合。 */
  s2ModelPickTtlTurns: Schema.number().default(3),
  /** B 块内容没变时，距上次可见注入超过这么多轮就重发一遍更新版（防 compaction 漏网）；≤0 关闭。 */
  s2PassiveResendTurns: Schema.number().default(20),
  /**
   * 一次整理运行里最多改几条 `salience` / `recall`。
   *
   * 为什么限量：这两个字段是整理 agent 自主写的模板值，大面积漂移会让常驻块
   * 每轮都变（KV 前缀失效）。20 条/轮是"能调整但不震荡"的上限。
   */
  s2SalienceMaxWritesPerRun: Schema.number().default(20),
  /**
   * 是否允许 `memory_s2_archive(action='revert')` 撤销迁移。
   *
   * **仅供调测**：默认 false。迁移动的是用户数据归属，正常使用不该有"一键还原"入口；
   * 调测时把它设为 true 并重启，`revert` 才生效。
   */
  s2AllowRevert: Schema.boolean().default(false),
  /**
   * ⑥ 使用与反馈的事件表保留天数（默认 30）。过期行在运行收尾时折叠进
   * feedbackstats（每条记忆终身累计），再从 feedback 删除；活跃行永不删。
   */
  s2FeedbackRetentionDays: Schema.number().default(30),
  /**
   * ⑧ 遗忘的保留期（天，默认 30）：已退场的 derived 记忆（invalid / stale / 旧合并源）
   * 距最后一次更新满这么久，由每次 S2 run 收尾自动物理清理。archivedAt 与 owner
   * 人工记忆不自动删，只能由 owner 程序接口显式遗忘。
   */
  s2ForgetRetentionDays: Schema.number().default(30),
  /**
   * ⑧ 每日轻量自动遗忘定时器（2026-12-18 用户批准）。纯程序、不调 LLM：启动后先补扫一次，
   * 之后每 s2ForgetSweepIntervalMs 扫一次到期退场记忆；与 S2 收尾的自动清理共用同一策略与锁。
   * 关掉它也仍可在每次 S2 run 收尾时清理；手动 memory_s2_run 不受影响。
   */
  s2ForgetSweepEnabled: Schema.boolean().default(true),
  /** 自动遗忘扫描间隔（毫秒，默认 24 小时）。非法或小于 1 秒回退到 24 小时。 */
  s2ForgetSweepIntervalMs: Schema.number().default(24 * 60 * 60 * 1000),
  /** review-backlog 的天数阈值：挂旗超过这么多天没处理就报。 */
  s2BacklogDays: Schema.number().default(7),
  /** enhance 模式下"间歇用整轮视图"的抽取比例：每 N 轮抽 1 轮。0 = 不用整轮视图。 */
  s2FullViewEvery: Schema.number().default(50),
  /**
   * 常驻 agent 每跑满多少任务就 dispose + 重建一次。
   *
   * 三个角色各算各的计数。重建 = 把该角色会话的累积历史清零，避免上下文
   * 越跑越长。默认 20（用户暂定，开发期会再调）。
   */
  s2RoleRecreateEvery: Schema.number().default(20),
  /**
   * 一次任务内"多久没有任何新事件"就算卡死（毫秒）。
   *
   * 与 `s2RunTimeoutMs` 的区别：那个是整次运行的墙钟上限，这个是"进程还活着
   * 但 agent 不动了"的兜底。触发后取消当前 turn、丢弃该角色的 agent，下一次
   * 任务重建一个新的。
   */
  s2TaskStallMs: Schema.number().default(20 * 60 * 1000),
  /** 一次任务塞进提示词的阅读材料总字数上限（防撑爆上下文）。 */
  s2MaterialMaxChars: Schema.number().default(90000),
  /** 单个会话的正文材料上限（多会话时逐个截断）。 */
  s2MaterialPerSessionChars: Schema.number().default(20000),
  /** 记忆库摘要最多列多少条。 */
  s2LibraryMaxLines: Schema.number().default(400),
})
