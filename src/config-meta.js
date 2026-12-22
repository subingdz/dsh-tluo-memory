/**
 * 设置面板的配置元数据（2026-12-18）。
 *
 * 面板通过它渲染全部配置项、解释每个参数的含义并做提交前校验。这里是给 owner
 * 看的“安全边界”，不是第二份 schema：真正的类型默认值仍由 src/config.js 的
 * schemastery 定义并最终由宿主 configEditor 校验。键集合与默认值由单测逐项对齐。
 *
 * 字段：
 *   key / group / label / description   必填，面板展示用
 *   type: boolean | number | string | enum
 *   default                              宿主默认值（与 src/config.js 一致）
 *   unit: ms | tokens | days | entries | turns | chars | count   仅用于显示换算与单位
 *   min / max / step / integer           number 的取值边界
 *   maxLength                           string 的最大字符数
 *   options: [{value,label,description}] enum 可选项
 *   editable: false                     面板不可改（目前只有 enabled：关闭会卸载桥，面板自身失联）
 *   risk: cost | disable-s2 | danger    保存前需要额外确认的影响提示
 */

import { MODEL_ROUTE_SLOTS } from './llm.js'

export const CONFIG_GROUPS = [
  { id: 'general', label: '总开关与模式', hint: '插件总开关与三档整理模式。' },
  { id: 'models', label: '模型路由（DSH 模型目录）', hint: '只为三个常驻角色（idle / backlog / timer）选择 Provider 与 Model；S1 与 merge 跟随 idle，scan 与 tidy 跟随 timer，不另设开关。留空跟随全局兜底或默认。目录来自当前 DSH 已注册的模型通道；本插件不使用向量模型。' },
  { id: 's1', label: 'S1：实时捕获、审核与复核', hint: '每轮对话的 ② 候选抽取、③ 审核、① 复核。' },
  { id: 's2-trigger', label: 'S2：自动整理与触发节奏', hint: '自动整理的开关、扫描频率与防抖；关闭自动触发不影响手动运行。' },
  { id: 's2-agent', label: 'S2：常驻角色与本次运行预算', hint: '三个角色（idle / backlog / timer）的单轮输出、超时、阅读材料与批次上限。' },
  { id: 'recall', label: '召回与常驻层预算', hint: 'A 通道常驻块与 B 通道任务线记忆索引的预算、条数与停留时间。' },
  { id: 'governance', label: '维护、反馈与遗忘', hint: '打分写入限额、迁移撤销、反馈保留期与每日自动遗忘巡检。' },
  { id: 'ui', label: '面板入口', hint: '控制「长期记忆」在 DSH 侧边栏与设置页的入口；插件详情页的行配置入口始终保留作为兜底。' },
]

export const CONFIG_FIELDS = [
  // ------------------------------------------------------------ 总开关与模式
  {
    key: 'enabled', group: 'general', label: '插件总开关', type: 'boolean', default: true, editable: false,
    description: '关闭后插件不注册任何钩子与工具。不能在设置面板里关闭：面板本身由插件提供，关闭后接口也会消失；请用 DSH 的插件管理或 profile 编辑。',
  },
  {
    key: 'mode', group: 'general', label: '整理模式（三档）', type: 'enum', default: 'default',
    description: '决定 ② 候选抽取与 ① 复核各自拿到的物料和是否使用 LLM。三档都会写记忆，区别在“看多少、算多少”。',
    options: [
      { value: 'eco', label: '经济（eco）', description: '最省 Token：② 程序粗筛，① 吃加强版粗筛料。' },
      { value: 'default', label: '默认（default）', description: '② 与 ① 都用 LLM，② 吃干净视图；质量与成本平衡。' },
      { value: 'enhance', label: '增强（enhance）', description: '② 用干净视图，① 用整轮原文；最细但最贵、上下文最大。' },
    ],
  },
  {
    key: 'preferLowestReasoning', group: 'general', label: '辅助调用压到最低推理档', type: 'boolean', default: true,
    description: '开启后辅助调用请求该模型支持的最低推理档：实测可避免推理先耗光输出 Token 导致 JSON 截断；对没有推理档的模型无副作用。',
  },

  // ------------------------------------------------------------ S1
  {
    key: 'detectMaxOutputTokens', group: 's1', label: '② 候选抽取：单次输出上限', type: 'number', default: 4000, unit: 'tokens', min: 256, max: 128000, integer: true,
    description: '程序粗筛/抽取阶段一次最多让模型输出多少 Token。必须覆盖最坏情况的候选条数，宁大勿小；太小会截断 JSON。',
  },
  {
    key: 'detectTimeoutMs', group: 's1', label: '② 候选抽取：超时', type: 'number', default: 60000, unit: 'ms', min: 1000, max: 600000, integer: true,
    description: '单次 ② 辅助调用的墙钟上限（毫秒）。超时该轮候选抽取失败但不影响主对话。',
  },
  {
    key: 'detectMaxMaterialChars', group: 's1', label: '② 候选抽取：输入物料上限', type: 'number', default: 24000, unit: 'chars', min: 1000, max: 500000, integer: true,
    description: '传给 ② 的会话物料字符上限；超出按前后截断。越大看得越全，但更贵、更慢。',
  },
  {
    key: 'auditEnabled', group: 's1', label: '③ 候选审核开关', type: 'boolean', default: true,
    description: '开启时 ③ 审核对新候选做通过/拒绝判断；关闭后候选审核步骤跳过（默认开启）。',
  },
  {
    key: 'auditMaxOutputTokens', group: 's1', label: '③ 候选审核：输出上限', type: 'number', default: 3000, unit: 'tokens', min: 256, max: 128000, integer: true,
    description: '审核一批候选时允许的最大输出 Token；只产出通过/拒绝的 JSON，通常不需要太大。',
  },
  {
    key: 'auditTimeoutMs', group: 's1', label: '③ 候选审核：超时', type: 'number', default: 60000, unit: 'ms', min: 1000, max: 600000, integer: true,
    description: '单次 ③ 候选审核调用的墙钟上限（毫秒）。',
  },
  {
    key: 'verifyEnabled', group: 's1', label: '① 复核开关', type: 'boolean', default: true,
    description: '开启时 ① 复核上一轮原料并把确认的偏好/约定写成记忆；关闭后不再自动提炼。',
  },
  {
    key: 'verifyMaxOutputTokens', group: 's1', label: '① 复核：单次输出上限', type: 'number', default: 4000, unit: 'tokens', min: 256, max: 128000, integer: true,
    description: '① 复核一次最多输出多少 Token；过小会截断 JSON、漏提记忆。',
  },
  {
    key: 'verifyTimeoutMs', group: 's1', label: '① 复核：超时', type: 'number', default: 60000, unit: 'ms', min: 1000, max: 600000, integer: true,
    description: '单次 ① 复核调用的墙钟上限（毫秒）。',
  },

  // ------------------------------------------------------------ S2 触发
  {
    key: 's2Enabled', group: 's2-trigger', label: 'S2 主流程总开关', type: 'boolean', default: true, risk: 'disable-s2',
    description: '关闭后 S2 管理工具、三个自动触发与 S2 收尾流程都不运行；设置面板的观察/人工记忆/置顶/遗忘仍可使用。关闭会重启插件，并中断正在进行的整理。',
  },
  {
    key: 's2AutoTriggers', group: 's2-trigger', label: '自动整理总闸（idle / 积压 / 定时）', type: 'boolean', default: false, risk: 'cost',
    description: '打开后三个自动触发才会注册：idle 空闲整理、backlog 候选积压整理、timer 每周全量扫描与维护。每次真实整理都会调用 LLM、耗时数分钟并产生费用；手动触发不受此开关影响。',
  },
  {
    key: 's2FullScanIntervalMs', group: 's2-trigger', label: '定时全量扫描间隔', type: 'number', default: 604800000, unit: 'ms', min: 60000, max: 2592000000, integer: true,
    description: 'timer 角色两次全量扫描之间的间隔（毫秒）。默认 7 天；越短越及时，但更频繁地调用模型与遍历全库。',
  },
  {
    key: 's2BacklogDays', group: 's2-trigger', label: '积压审查阈值', type: 'number', default: 7, unit: 'days', min: 1, max: 3650, integer: true,
    description: '一条记忆被举旗等待复核多少天后，仍挂旗就报成 review-backlog；越小越早暴露遗留问题。',
  },
  {
    key: 's2BacklogThreshold', group: 's2-trigger', label: '积压触发阈值', type: 'number', default: 20, unit: 'entries', min: 1, max: 10000, integer: true,
    description: '同一工作区积压多少条未审核候选才触发一次 backlog 整理；越小越积极。',
  },
  {
    key: 's2BacklogCooldownMs', group: 's2-trigger', label: '积压触发冷却', type: 'number', default: 3600000, unit: 'ms', min: 10000, max: 604800000, integer: true,
    description: '两次 backlog 触发之间的最小间隔（毫秒），防止候选连续到来时反复起任务。',
  },
  {
    key: 's2IdleDelayMs', group: 's2-trigger', label: 'idle 空闲等待', type: 'number', default: 60000, unit: 'ms', min: 1000, max: 86400000, integer: true,
    description: '一轮对话结束后等待多久没有新输入才排 idle 整理（毫秒）。留缓冲，避免与 ①② 抢同一轮；试运行配置用 300000（5 分钟）。',
  },
  {
    key: 's2IdleCooldownMs', group: 's2-trigger', label: 'idle 冷却', type: 'number', default: 1800000, unit: 'ms', min: 60000, max: 604800000, integer: true,
    description: '同一会话两次 idle 整理之间的最小间隔（毫秒）。没有这道闸时每轮结束都会排队，实测会连续多批 agent 运行；试运行配置用 7200000（2 小时）。',
  },
  {
    key: 's2MaxSessionsPerRun', group: 's2-trigger', label: '单次最多处理会话数', type: 'number', default: 8, unit: 'sessions', min: 1, max: 100, integer: true,
    description: '一次整理运行最多读几个会话；超出的留到下一轮（游标续跑）。越小越省，但全量覆盖更慢。',
  },

  // ------------------------------------------------------------ S2 常驻角色与预算
  {
    key: 's2AgentMaxOutputTokens', group: 's2-agent', label: '整理角色：单轮输出上限', type: 'number', default: 32000, unit: 'tokens', min: 1024, max: 256000, integer: true,
    description: '常驻整理 agent 每一轮最多输出多少 Token。默认 32000 给“读十几条 + 改十几条 + 写报告”留余量；太小会在最后一次工具调用后被截断，走不到 memory_report。',
  },
  {
    key: 's2RunTimeoutMs', group: 's2-agent', label: '单次整理运行总超时', type: 'number', default: 2700000, unit: 'ms', min: 60000, max: 86400000, integer: true,
    description: '一整次整理从开始到结束的墙钟上限（毫秒），超时中止并留痕。默认 45 分钟（2700000）是按实测中位约 300 秒、最长 1501 秒留的防挂死余量。',
  },
  {
    key: 's2TaskStallMs', group: 's2-agent', label: '任务停滞判定', type: 'number', default: 1200000, unit: 'ms', min: 60000, max: 86400000, integer: true,
    description: '一次任务内多久没有任何新事件就判定卡死（毫秒）。触发后取消当前 turn 并丢弃该角色，下次任务重建。与总超时的区别是它看“进程是否还动”。',
  },
  {
    key: 's2RoleRecreateEvery', group: 's2-agent', label: '常驻角色重建周期', type: 'number', default: 20, unit: 'count', min: 1, max: 1000, integer: true,
    description: '三个常驻角色每跑满多少个任务就 dispose 并重建一次（各自计数）。重建清空该角色累积的对话历史，避免上下文越滚越长。',
  },
  {
    key: 's2ScanBatchSize', group: 's2-agent', label: '存量审查：每批条数', type: 'number', default: 12, unit: 'entries', min: 1, max: 500, integer: true,
    description: '存量审查每次送给模型比对多少条记忆。条数越大产出越大越容易截断 JSON；默认 12 是实测后从 40 调下来的。',
  },
  {
    key: 's2ScanMaxBatches', group: 's2-agent', label: '存量审查：单次最多批数', type: 'number', default: 5, unit: 'batches', min: 1, max: 1000, integer: true,
    description: '一次整理运行最多做几批存量审查（批数 × 每批条数 = 本次体检规模）。读不完留到下一轮，防止一次把 Token 预算打穿。',
  },
  {
    key: 's2AuditMaxTokens', group: 's2-agent', label: '③ 候选审核：S2 输出上限', type: 'number', default: 3000, unit: 'tokens', min: 256, max: 128000, integer: true,
    description: 'S2 内再次调用审核步骤时的输出 Token 上限；与 s1 的 auditMaxOutputTokens 分开配置，默认 3000。',
  },
  {
    key: 's2ScanMaxTokens', group: 's2-agent', label: '存量审查：单批输出上限', type: 'number', default: 8000, unit: 'tokens', min: 256, max: 128000, integer: true,
    description: '存量审查单次调用的输出上限。要逐组比对一批记忆，产出比一次候选审核大得多；3000 实测全被截断，默认 8000 且独立于 ③ 的旋钮。',
  },
  {
    key: 's2TidyBatchSize', group: 's2-agent', label: 'tidy 补关键词批次上限', type: 'number', default: 40, unit: 'entries', min: 0, max: 1000, integer: true,
    description: '一次 timer 运行最多给多少条 derived 记忆补关键词；0 = 关闭。只处理未归档有效且无关键词的 derived，owner 人工条不动。',
  },
  {
    key: 's2FullViewEvery', group: 's2-agent', label: '整轮视图抽样周期（enhance）', type: 'number', default: 50, unit: 'count', min: 0, max: 10000, integer: true,
    description: 'enhance 模式下每隔多少轮抽 1 轮使用整轮原文视图；0 = 不用整轮视图。只影响 enhance。',
  },
  {
    key: 's2MaterialMaxChars', group: 's2-agent', label: '单次任务阅读材料总上限', type: 'number', default: 90000, unit: 'chars', min: 1000, max: 1000000, integer: true,
    description: '一次整理任务塞进提示词的阅读材料总字符数上限（所有会话合计），防止撑爆上下文。',
  },
  {
    key: 's2MaterialPerSessionChars', group: 's2-agent', label: '单会话材料上限', type: 'number', default: 20000, unit: 'chars', min: 500, max: 500000, integer: true,
    description: '多会话整理时每个会话正文材料单独截断到多少字符；太小会漏上下文。',
  },
  {
    key: 's2LibraryMaxLines', group: 's2-agent', label: '记忆库摘要最多列出', type: 'number', default: 400, unit: 'entries', min: 10, max: 5000, integer: true,
    description: '整理提示词中记忆库摘要最多列多少条；库很大时限制长度，超出部分仍可由工具按需检索。',
  },

  // ------------------------------------------------------------ 召回与预算
  {
    key: 's2ResidentEnabled', group: 'recall', label: 'A 通道：常驻块开关', type: 'boolean', default: true,
    description: '是否每轮注入常驻记忆块（人工置顶 + active 高显著性记忆）。关闭后 A 档位只剩工具可见；排查或对比实验时用。',
  },
  {
    key: 's2ResidentBudgetTokens', group: 'recall', label: 'A 通道：常驻块预算', type: 'number', default: 10000, unit: 'tokens', min: 0, max: 200000, integer: true,
    description: '每轮常驻记忆块的 Token 预算（按 1 token ≈ 1.7 中文字符换算）。owner 置顶 pins 优先级最高先占，余下才给 active 记忆；0 = 不给记忆留额度。',
  },
  {
    key: 's2PassiveBudgetTokens', group: 'recall', label: 'B 通道：任务线索引预算', type: 'number', default: 6000, unit: 'tokens', min: 0, max: 100000, integer: true,
    description: '被动索引块（B 通道）的 Token 预算，换算口径同上；0 = 关闭 B 通道，不注入任何清单。',
  },
  {
    key: 's2PassiveMaxEntries', group: 'recall', label: 'B 通道：单会话最多列出条数', type: 'number', default: 60, unit: 'entries', min: 0, max: 1000, integer: true,
    description: '每个会话的 B 清单最多列多少条，是字符预算之外的兜底上限；先到字符预算就停。',
  },
  {
    key: 's2PlanMaxEntries', group: 'recall', label: 'idle 慢判断：最多提名条数', type: 'number', default: 20, unit: 'entries', min: 0, max: 500, integer: true,
    description: 'idle 慢判断一次最多向会话级 B 名单提名多少条（整份替换）；0 = 不提名。',
  },
  {
    key: 's2PlanTtlTurns', group: 'recall', label: 'idle 提名条目停留回合', type: 'number', default: 10, unit: 'turns', min: 1, max: 1000, integer: true,
    description: 'idle 写进 B 名单的条目默认维持多少个用户回合（从写入后开始计 turn/start），到期自动退出。',
  },
  {
    key: 's2ModelPickTtlTurns', group: 'recall', label: '模型点名条目停留回合', type: 'number', default: 3, unit: 'turns', min: 1, max: 100, integer: true,
    description: '主模型用 memory_use 点名的条目默认维持几个用户回合；比 idle 提名短，因为它是临时唤起。',
  },
  {
    key: 's2PassiveResendTurns', group: 'recall', label: 'B 块无变化时的重发间隔', type: 'number', default: 20, unit: 'turns', min: 0, max: 1000, integer: true,
    description: 'B 块内容没变时，距上次可见注入超过这么多轮就重发一遍更新版（防 compaction 漏网）；≤0 关闭重发。',
  },

  // ------------------------------------------------------------ 维护与遗忘
  {
    key: 's2SalienceMaxWritesPerRun', group: 'governance', label: '单次整理最多改多少条显著性/档位', type: 'number', default: 20, unit: 'entries', min: 0, max: 1000, integer: true,
    description: '一次整理运行内成功修改 salience 或 recall 的次数上限（只数成功写入；无差异与冲突不占额）。调大能让 agent 更自由调权重，但大面积漂移会让每轮常驻块都变、破坏 KV 前缀缓存。',
  },
  {
    key: 's2AllowRevert', group: 'governance', label: '允许撤销迁移（仅调测）', type: 'boolean', default: false, risk: 'danger',
    description: '仅供调测：开启后 memory_s2_archive(action="revert") 才可把已迁移记忆还原到原工作区。它动的是用户数据归属，正常使用不应打开；默认 false。',
  },
  {
    key: 's2FeedbackRetentionDays', group: 'governance', label: '反馈事件保留天数', type: 'number', default: 30, unit: 'days', min: 1, max: 3650, integer: true,
    description: '⑥ 使用与反馈事件表的保留天数。过期行在运行收尾时折叠进终身累计统计（feedbackstats）后删除；活跃行不删。',
  },
  {
    key: 's2ForgetRetentionDays', group: 'governance', label: '自动遗忘保留期（天）', type: 'number', default: 30, unit: 'days', min: 1, max: 3650, integer: true,
    description: '已退场的 derived 记忆（invalid / stale / 旧合并源）距最后一次更新满这么多天，才由 S2 收尾或每日巡检物理删除。archived 与 owner 人工条不会自动删，只能由 owner 在面板或接口显式遗忘。',
  },
  {
    key: 's2ForgetSweepEnabled', group: 'governance', label: '每日自动遗忘巡检', type: 'boolean', default: true,
    description: '独立轻量定时器：启动后约 15 秒补扫一次，之后按间隔扫描到期退场记忆并物理清理；纯程序、不调用 LLM，与 S2 开关相互独立，和 S2 收尾的清理共用同一策略与锁。',
  },
  {
    key: 's2ForgetSweepIntervalMs', group: 'governance', label: '自动遗忘巡检间隔', type: 'number', default: 86400000, unit: 'ms', min: 1000, max: 2592000000, integer: true,
    description: '每日自动遗忘定时器的扫描间隔（毫秒），默认 24 小时。小于 1000 ms 或非法值会被代码回退为 24 小时；面板边界为 1 秒到 30 天。修改后需重启插件以重建定时器。',
  },

  // ------------------------------------------------------------ 面板入口
  {
    key: 'uiSidebarEntry', group: 'ui', label: 'DSH 侧边栏入口', type: 'boolean', default: true,
    description: '开启后在 DSH 左侧栏显示「长期记忆」入口，点击直接打开同一套记忆面板；默认开启。关闭后仍可从插件详情页的行配置入口进入。保存后宿主重启本插件，客户端会在数秒内自动同步入口显隐，无需刷新页面。',
  },
  {
    key: 'uiSettingsEntry', group: 'ui', label: 'DSH 设置页入口', type: 'boolean', default: false,
    description: '开启后在 DSH 设置导航中增加「长期记忆」页，直接显示同一套记忆面板（不跳转到侧边栏）；默认关闭。无论开关如何，插件详情页的行配置入口始终保留作为兜底。保存后宿主重启本插件，客户端会在数秒内自动同步入口显隐。',
  },
]

/**
 * 模型路由选择器：只有三个常驻角色各一个，辅助调用不再有独立配置。
 * 一个可见的 Provider 字段承载完整选择，隐藏的 Model 字段由它同步写入。
 * 面板把两项当作一个下拉框提交；宿主 schema 仍保留两个普通字符串键，配置文件保持扁平、可手工编辑。
 */
const MODEL_ROUTE_CHOICES = [
  {
    id: 'global', providerKey: 'llmProvider', modelKey: 'llmModel',
    label: '全局辅助模型（默认兜底）',
    description: '所有辅助调用共用的兜底模型。没有单独配置的 S1/S2 调用优先使用它；留空时 S1 沿用当前会话模型，S2 沿用 DSH 默认模型或活会话模型。只影响插件的辅助调用，不改变主对话模型。',
  },
  ...MODEL_ROUTE_SLOTS.map((slot) => ({
    ...slot,
    description: `${slot.label} 使用的模型；${slot.consumers}共用这一配置，不单独设置模型。留空跟随全局辅助模型或该角色的默认路由；不改变主对话模型。`,
  })),
]

const MODEL_ROUTE_FIELDS = MODEL_ROUTE_CHOICES.flatMap((choice) => [
  {
    key: choice.providerKey, group: 'models', label: choice.label, type: 'string', default: '', maxLength: 200,
    control: 'model', modelKey: choice.modelKey, modelSlot: choice.id, description: choice.description,
  },
  {
    key: choice.modelKey, group: 'models', label: choice.label + ' · Model', type: 'string', default: '', maxLength: 200,
    hidden: true, control: 'hidden',
    description: `由「${choice.label}」模型选择器同时写入；不需要单独编辑。`,
  },
])

CONFIG_FIELDS.push(
  {
    key: 's2TaskTokenBudget', group: 's2-agent', label: 'S2 单任务累计 Token 上限', type: 'number', default: 500000,
    unit: 'tokens', min: 1000, max: 100000000, integer: true, risk: 'cost',
    description: '单次 S2 任务内主代理、scan、tidy 等所有模型调用的累计 token 上限（含缓存读）。这是固定安全阀；每次请求能装多少材料另按当前模型上下文窗口动态计算。',
  },
  {
    key: 's2TaskMaxCalls', group: 's2-agent', label: 'S2 单任务模型调用次数上限', type: 'number', default: 24,
    unit: 'count', min: 1, max: 1000, integer: true, risk: 'cost',
    description: '单次 S2 任务累计允许的模型响应次数；达到后中止当前任务，不推进自动水位。',
  },
  {
    key: 's2DailyTokenBudget', group: 's2-agent', label: '每日记忆模型累计 Token 上限', type: 'number', default: 10000000,
    unit: 'tokens', min: 1000, max: 1000000000, integer: true, risk: 'cost',
    description: '插件每天所有模型调用（主对话旁挂与全部 S2 角色）合计的上限，按本地自然日滚动；达到后停止自动与手动整理。',
  },
  {
    key: 's2AutoBackoffBaseMs', group: 's2-trigger', label: '自动触发失败初始退避', type: 'number', default: 300000,
    unit: 'ms', min: 1000, max: 86400000, integer: true,
    description: '自动任务失败后首次等待多久再试，后续按连续失败次数指数增长（封顶 24 小时）。失败不推进扫描水位。',
  },
  {
    key: 's2AutoCircuitThreshold', group: 's2-trigger', label: '自动触发连续失败熔断阈值', type: 'number', default: 3,
    unit: 'count', min: 1, max: 100, integer: true,
    description: '同一类自动触发连续失败达到次数后打开熔断，等待熔断时长后才允许再次尝试。',
  },
  {
    key: 's2AutoCircuitOpenMs', group: 's2-trigger', label: '自动触发熔断时长', type: 'number', default: 21600000,
    unit: 'ms', min: 60000, max: 604800000, integer: true,
    description: '连续失败触发熔断后，至少等待这么久才允许自动重试；不影响手动入口。',
  },
  {
    key: 's2ContextSafetyTokens', group: 's2-agent', label: '上下文安全余量', type: 'number', default: 1024,
    unit: 'tokens', min: 0, max: 100000, integer: true,
    description: '按模型窗口动态计算单次请求预算时预留的协议与消息封装余量；系统提示、常驻记忆与工具定义另按窗口比例预留（最多 45%），输出最多占 20%。',
  },
  ...MODEL_ROUTE_FIELDS,
)

const MODEL_ROUTE_KEYS = new Set(MODEL_ROUTE_FIELDS.map((f) => f.key))

/** 把运行时 config 整理成面板快照：补上默认值，只输出元数据声明的字段。 */
export function configSnapshot(config = {}) {
  const out = {}
  for (const f of CONFIG_FIELDS) {
    const raw = config?.[f.key]
    out[f.key] = raw === undefined || raw === null ? f.default : raw
  }
  return out
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 校验面板提交的配置补丁（只校验面板自己的护栏；宿主 configEditor 仍会按 schema 再校验）。
 * 返回 { ok:true, patch } 或 { ok:false, error }。不会修改入参。
 */
export function validateConfigPatch(input, current = {}) {
  if (!isPlainObject(input)) return { ok: false, error: '配置补丁必须是一个对象' }
  const keys = Object.keys(input)
  if (!keys.length) return { ok: false, error: '没有提供任何配置项' }
  const byKey = new Map(CONFIG_FIELDS.map((f) => [f.key, f]))
  const patch = {}
  for (const key of keys) {
    const f = byKey.get(key)
    if (!f) return { ok: false, error: `未知配置项：${key}` }
    if (f.editable === false) {
      return { ok: false, error: `配置项 ${key} 不能在面板中修改${f.key === 'enabled' ? '（关闭插件会同时卸载面板本身）' : ''}` }
    }
    let value = input[key]
    const label = f.label || key
    if (f.type === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, error: `${label}（${key}）必须是布尔值` }
    } else if (f.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, error: `${label}（${key}）必须是有限数字` }
      if (f.integer !== false && !Number.isInteger(value)) return { ok: false, error: `${label}（${key}）必须是整数` }
      if (Number.isFinite(f.min) && value < f.min) return { ok: false, error: `${label}（${key}）不能小于 ${f.min}${f.unit ? ' ' + f.unit : ''}` }
      if (Number.isFinite(f.max) && value > f.max) return { ok: false, error: `${label}（${key}）不能大于 ${f.max}${f.unit ? ' ' + f.unit : ''}` }
    } else if (f.type === 'string') {
      if (typeof value !== 'string') return { ok: false, error: `${label}（${key}）必须是字符串` }
      if (f.maxLength && value.length > f.maxLength) return { ok: false, error: `${label}（${key}）最多 ${f.maxLength} 个字符` }
      if (/[\u0000-\u001f]/.test(value)) return { ok: false, error: `${label}（${key}）不能包含控制字符或换行` }
    } else if (f.type === 'enum') {
      if (!f.options.some((o) => o.value === value)) return { ok: false, error: `${label}（${key}）只能是 ${f.options.map((o) => o.value).join(' / ')}` }
    } else {
      return { ok: false, error: `配置项 ${key} 的类型不受面板支持` }
    }
    if (MODEL_ROUTE_KEYS.has(key) && typeof value === 'string') value = value.trim()
    if (current[f.key] !== value) patch[key] = value
  }
  // 模型路由必须成对：只填 Provider 或只填 Model 都会让运行时的默认回退悄悄盖掉用户意图。
  const merged = { ...(current || {}), ...input }
  for (const choice of MODEL_ROUTE_CHOICES) {
    const provider = typeof merged[choice.providerKey] === 'string' ? merged[choice.providerKey].trim() : ''
    const model = typeof merged[choice.modelKey] === 'string' ? merged[choice.modelKey].trim() : ''
    if (Boolean(provider) !== Boolean(model)) {
      return { ok: false, error: `${choice.label}：Provider 与 Model 必须同时选择，或同时留空` }
    }
  }
  return { ok: true, patch, changed: Object.keys(patch) }
}

export function configField(key) {
  return CONFIG_FIELDS.find((f) => f.key === key) || null
}
