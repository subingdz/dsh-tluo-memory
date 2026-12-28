# Tluo Memory

[![License: MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-red.svg)](LICENSE)
![Status: Beta](https://img.shields.io/badge/status-beta-orange.svg)
![Version](https://img.shields.io/badge/version-0.2.0--beta.2-blue.svg)

**给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的长期记忆插件：记住该记住的，需要时想得起来。**

Tluo Memory 会从日常对话里提炼候选记忆，复核后才收下；之后在合适的时机把相关记忆带回上下文，并在后台整理重复、冲突和过时的内容。所有记忆都保存在本机，人工写下的记忆由你掌控。

## 详细文档

更完整的使用步骤、配置字段和内部设计已经放进仓库的 [`doc/`](doc/README.md) 目录，README 只保留速览和入口：

| 我想了解 | 文档 |
|---|---|
| 怎么用面板、批准申请、处理中断或调整语言 | [用户指南](doc/user-guide.md) |
| 62 个配置键分别是什么意思、默认值和费用影响 | [配置参考](doc/configuration.md) |
| 内部流程、数据表、续跑与安全边界 | [架构说明](doc/architecture.md) · [隐私与安全](doc/privacy-and-security.md) |
| 安装检查、备份升级、成本与故障处置 | [运维与恢复](doc/operations.md) |
| 怎么改代码、跑测试、更新配置元数据 | [开发与测试](doc/development.md) |
| 当前 Beta 的范围、已知限制和许可证阅读提示 | [版本范围](doc/roadmap.md) · [许可证说明](doc/license.md) |
| 这一版新增了什么、如何升级 | [版本发布说明](doc/changelog.md#020-beta2--兼容性修订2026-12-29) |

## 它能做什么

- **越聊越懂你**：从真实对话中提炼长期有效的信息，而不是把整段聊天塞进上下文。
- **需要时才出现**：常驻要点、当前任务线、按需搜索三层配合，让记忆用得上，也不挤占对话空间。
- **会整理，也会复核**：后台整理 agent 合并重复、校验事实、处理冲突；重要判断留下可追溯的记录。
- **记得明白，忘得清楚**：自动清理有明确条件；删除后只留不含正文的审计记录。
- **你说了算**：人工记忆不会被 agent 改写；人工与系统的合并、人工记忆的拆分都需要你在面板里批准。

## 快速开始

**环境**：DeepSeek Harness `^0.4.0-rc.1`（已在 `0.4.0-rc.1` 验证），Node.js `>=20`。仍在使用 DSH 0.3.x 时请继续使用 `0.2.0-beta.1`。无需构建，运行时只依赖宿主提供的 `zod`。

1. 安装 npm 包 `dsh-tluo-memory`：

   - 应用内：打开 **插件 → 添加插件**，搜索并安装 `dsh-tluo-memory`。
   - 命令行（`web` profile）：

     ```bash
     dsh plugin --profile web add dsh-tluo-memory
     ```

     锁定本版 beta：`dsh plugin --profile web add dsh-tluo-memory@0.2.0-beta.2`。

   > DSH 桌面端由应用管理 profile，请从应用内安装。

2. 启用后打开「长期记忆」面板。它默认出现在左侧栏；也可以从 **插件管理 → 已安装 → dsh-tluo-memory → 包含的组件 → tluo-memory** 进入（这个兜底入口始终保留）。

面板里有 8 个页签：总览、记忆、置顶、申请审批、反馈观察、整理运行、遗忘清理、运行配置。合并与拆分申请统一显示在「申请审批」页签，各卡片带类型标签，可按「全部 / 合并 / 拆分」筛选，页签徽标合计待审批数量。面板顶部可切换「面板语言」：默认跟随宿主（先读 DSH 语言，读不到再按浏览器/系统语言，仍无法识别时用中文），也可选中文或 English；选择只保存在当前浏览器本地，只影响这块记忆面板，不修改 DSH 或系统语言，页签、按钮、提示、悬停/无障碍文本、日期和数字格式会一起更新。在「记忆」里可以查询全部记忆：按关键词、来源（owner / derived）、领域、项目范围键、时间、置信度、状态筛选，或用「只看置顶提示」切换到独立的置顶表（只读，管理仍在「置顶」页）；每条记忆单行省略展示，点「查看详情」打开悬浮窗看全文和元数据。详情弹窗的正文区可独立上下滚动。普通且仍活跃的记忆详情里，owner 可直接认可或标记不可信（可填写说明），一并调整置信度，修订正文、摘要、关键词，或经确认后永久删除该记忆；每次写入校验详情版本，冲突时刷新列表并要求重开详情后再操作。详情里还有「有用 / 没用」两态自评，可随时改评；它只记录 owner 的判断，不删除、不改正文，也不参与自动强化、举旗或晋升。已合并、已归档、已失效或已过时的人工记忆仍可查看和修订，但不再显示「有用 / 没用」。置顶提示详情保持只读。也可以在表格入口新建、编辑或永久删除人工记忆。查询表和只读置顶表共用分页，可选每页 5 / 10 / 20 条（默认 10），页脚显示页码、总条数和本页范围；更改筛选、切到置顶或改每页条数会回到第 1 页，刷新后条数减少会自动收拢到有效页。在「总览」点击记忆总览的数据框会跳到对应的记忆筛选或专页；这些数据框属于内容气泡，沿用宿主主题的背景、边框与语义文字颜色，不套用操作按钮配色。面板各页签向下滚动超过约 240 像素后，右下角出现「返回顶部」按钮，点击回到面板顶部。总览顶部逐项显示会话整理、工作区整理、全库整理当前是运行中/排队/空闲，以及各自最近一次**已结束**运行的持久结果（成功/部分完成/失败/已中断）与时间；重启后历史保留，进程重启时尚未收尾的旧运行标为“已中断”，不伪造结束时间。全库整理自动触发分页时，只在当前运行确实分成多批（总数至少 2）时标出「第 N / M 批」；当前状态与上次已结束结果的批次分别来自本次调度和该次运行记录，单批、旧记录或非法批次不显示，也不把其他手动触发的单次运行伪装成多批。面板的主要、普通、危险、禁用等操作按钮统一使用固定的淡蓝底、深蓝字配色，不依赖宿主主题的按钮颜色。在「运行配置」里为会话整理、工作区整理、全库整理选择 DSH 已配置的模型。

> 更细的操作步骤与解释见[用户指南](doc/user-guide.md)，全部字段的默认值、范围与费用确认见[配置参考](doc/configuration.md)。

「申请审批」中的拆分申请只处理系统整理 agent 对 **owner 人工记忆**提出的拆分草稿：agent 不能改写或直接拆分人工原文，只能提交拟拆成的各部分；owner 看到原记忆与每份草稿后批准或驳回，批准前原记忆保持不变。首版只能原样批准或驳回，不能在审批时编辑各部分；源记忆在申请后发生变化、已不存在或草案不合法时不能直接应用。批准后会生成各自的 owner 记忆（沿用原领域与范围），原条目保留为已拆分记录，原文不丢失；系统提炼的记忆仍由整理流程直接拆分，不走此审批。历史决定留在申请记录中，已决定的记录可删除，不影响记忆。合并申请仍可在批准前修订合并稿；两类历史按最近决定时间排在待审批项之后。

审批提醒做在 DSH 窗口内，仅在 DSH 页面/进程存活时显示，不调用系统通知、不申请通知权限，也不随宿主的 `Notification` API 行为变化。设置里的「待审批轻提示」默认开启，可关闭；开启时客户端约每 4 秒读取一次仅含待审批合并/拆分标识、类型和创建时间的最小快照。有新申请时右下角出现倒计时约 8 秒的小弹框，随后渐隐为一条紧凑状态栏，点「全部已读」后消失，已读集合保存在当前浏览器本地；点击提示条（悬停/无障碍名称为「查看待审批申请」）会切到「申请审批」页。关闭后不再显示轻提示，已有待审批事实与页内徽标不受影响。完全退出 DSH 后不会提醒。

> 自动整理默认关闭，不会在空闲时自行调用模型。手动整理和自动整理都会真实调用模型，开启前请留意用量与费用。

如果 DSH 退出、崩溃或重启时还有整理运行没有收尾，该次运行会记为「已中断」，而不是正常结束。面板的「整理运行」页会列出中断原因、已完成的尝试次数，以及下一次可以做什么：

- **手动继续**：尚未被护栏或安全核对挡住的运行可点「继续运行」，沿用同一份运行记录与任务身份，从上次检查点接着做，不新建一次重复整理。只有原本由自动触发开始、且自动触发仍开启的运行，才由宿主按原开关与退避规则自动续跑；自动触发关闭时不会因存在断点而发请求。
- **两件事分开**：护栏暂停表示模型调用被暂停；核对用量接受新基线只恢复调用，不会自动续跑。确认恢复后，仍需在该条已中断运行上点「继续运行」。处于护栏暂停或任务安全核对未完成时，该按钮会被禁用并说明原因。
- **不重复生效**：成功回执会记入运行台账；续跑时直接复用已完成调用的回执，不再次写入数据库或重复计入改动。写操作在落盘前先记下意图，重启后逐项核对实际结果。无法确认结果或存在冲突时，运行会停在「需要核对」，不自动重放这项写操作；owner 可在核对后继续，或放弃该运行。放弃会把运行标为失败并永久停止其未完成工作。
- **边界**：续跑的防重复以同一时间只有一个宿主写入该份存储为前提；多开宿主同时操作同一存储可能越过此保证。网盘同步、手动复制 profile 或直接改动共享存储不在保护范围内。

> 面板操作见图解式说明[用户指南 · 记忆](doc/user-guide.md#记忆)、[申请审批](doc/user-guide.md#申请审批)和[运行中断后的操作](doc/user-guide.md#运行中断后的操作)；模型路由与全部配置见[配置参考 · 模型路由怎么工作](doc/configuration.md#模型路由怎么工作)。中断处置、核对与备份步骤见[运维与恢复](doc/operations.md)。

## 项目阶段

当前是 `0.2.0-beta.2`，第二个公开预览版的 DSH `0.4.0-rc.1` 兼容性修订（Beta）。相对 `0.2.0-beta.1`，本版将宿主兼容范围更新为 `^0.4.0-rc.1` 并在 DSH `0.4.0-rc.1` 上重新验证，不新增记忆功能、不改变存储 schema 或默认配置；仍使用 DSH 0.3.x 时请继续使用 `0.2.0-beta.1`。第二个公开预览版补上了跨运行断点续跑与写前意图 WAL、中英双语面板、owner「有用 / 没用」反馈、人工记忆拆分审批、合一申请审批页、DSH 内审批轻提示与健康诊断。核心链路、面板、离线测试、Electron 运行时回归与真实四进程强杀恢复已验证；自动整理、长时间运行下的反馈闭环等仍需要更多真实使用验证。正式版前，接口、配置与存储结构可能调整，升级前建议备份 DSH profile 与记忆存储。

详见[版本发布说明](doc/changelog.md)与[版本范围与已知限制](doc/roadmap.md)，其中包括从 `0.1.0-beta.1` 升级的注意事项、仍需持续人工验收的部分、单宿主前提和不会自动重放的写操作。

## 社区收录

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库并展示该插件的信息。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

本项目采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)，版权归 `subingdz` 所有。该许可证对除 Anthropic, PBC 及其关联方等排除对象以外的使用者授予 MIT 式权利，并明确保留针对排除对象的权利；它是 **source-available**，不是 OSI 开源许可证。第三方依赖仍遵循各自许可证。欢迎通过 [GitHub Issues](https://github.com/subingdz/dsh-tluo-memory/issues) 反馈问题与建议。

许可证的定位与阅读提示见[许可证说明](doc/license.md)。

<!-- AI-AGENT-GUIDE:START -->
## AI Agent 阅读区

> 以下内容面向 AI coding agent 和维护者。人类读者读到这里就可以停止了。

### 项目事实

- 包名 `dsh-tluo-memory`，当前版本 `0.2.0-beta.2`，ESM（`"type": "module"`），许可证为自定义的 MITNC-1.0（`package.json` 声明 `SEE LICENSE IN LICENSE`，Copyright (c) 2026 subingdz；非 OSI 开源，详见 [LICENSE](LICENSE)）。
- 仓库：`https://github.com/subingdz/dsh-tluo-memory`；入口 `src/index.js`，客户端入口 `client.js`；`files` 仅发布 `src`、`client.js`、`doc`、`cordis.patch.yml`、`README.md`、`LICENSE`。
- 运行要求：DSH `^0.4.0-rc.1`（当前在 `0.4.0-rc.1` 验证；`package.json` 顶层 `engines.dsh`），Node.js `>=20`。DSH 0.3.x 请使用 `0.2.0-beta.1`；升级 DSH 时须同步更新引擎范围、锁文件与文档并重新验证。运行时依赖只有 `zod`（`^3.25.76`）；宿主包（Cordis、`@deepseek-ai/dsh-llm`、storage-domain、tools、schemastery）是可选 peerDependencies，由 DSH 提供。
- 无构建步骤。宿主侧是原生 ESM；浏览器侧 `client.js` 使用 DSH 的 `window.__ModuleLoader__` 模块格式与 `React.createElement`，不依赖 JSX 打包。
- 状态：第二个公开 Beta 的兼容性修订（`0.2.0-beta.2`）。已验证 S1/S2 主链路、面板、入口开关、模型目录选择、离线单测、Electron 运行时回归、真实四进程强杀恢复，以及 `0.1.0-beta.1` 的 v8 单文件存储升级读取与 v9 重写；`0.2.0-beta.2` 另在 DSH `0.4.0-rc.1` 上验证了运行链路、压缩配置与存储读取，并已在本机 desktop profile 的插件清单中识别为已启用的 beta.2、无兼容性报错。`idle`/`timer` 自动整理、长期反馈强化闭环、部分级联删除场景和真实 Electron GUI 的全面人工验收仍需要更多真实使用验证；发布说明见 [`doc/changelog.md`](doc/changelog.md)。
- 详细说明文档在仓库内 [`doc/`](doc/README.md)（用户指南、配置参考、架构、运维与恢复、隐私与安全、开发与测试、版本范围、许可证说明、版本发布说明），随 npm 包发布；需求档案与历史过程文档由维护者在仓库外单独归档，不替代 `doc/`。本 README 保留速览和入口。

### 安装与启用

- 安装：`dsh plugin --profile web add dsh-tluo-memory`（锁定本版 beta：`dsh-tluo-memory@0.2.0-beta.2`），或在 DSH 应用内 **插件 → 添加插件** 搜索包名安装；桌面端 profile 由应用管理。安装后需要启用插件（应用内开关，或 `plugin_manager action=set_plugin target="include:tluo-memory" enabled=true`）。
- 插件 ID 为 `tluo-memory`；DSH 配置中可能出现 `include:tluo-memory`。插件包声明在 `cordis.patch.yml`，不要同时保留手写的重复 `insert` 与 override，否则禁用 bundle 后显式条目仍可能运行。
- 设置面板有三个入口：左侧栏「长期记忆」（`uiSidebarEntry`，默认开）、DSH 设置页「长期记忆」（`uiSettingsEntry`，默认关）、插件详情页行配置入口（始终保留的兜底）。入口状态由宿主桥 `ui.entryState` 提供，客户端约每 4 秒同步一次；页面隐藏时暂停轮询，桥失败时保留上次状态。
- 保存配置由宿主校验并重启本插件；浏览器侧入口显隐会自动同步，无需刷新。如果手动修改了 `client.js`，需要确认客户端热重载/刷新；Host 侧 schema 变化必须重启 DSH 才完全生效。

### 配置模型路由（62 键 / 8 组）

- 配置元数据在 `src/config-meta.js`，实际 schema 在 `src/config.js`。当前共 62 个键、8 个分组，其中 58 个在面板可见、4 个是模型 Model 隐藏键（由同一选择器成对写入）。分组计数：`general` 3、`models` 8、`s1` 9、`s2-trigger` 9、`s2-agent` 16、`recall` 8、`governance` 6、`ui` 3。
- 面板的「模型路由（DSH 模型目录）」组有 4 个选择器：1 个全局兜底（`llmProvider`/`llmModel`）加会话整理、工作区整理、全库整理。每个位置存为扁平的两个字符串键 `<prefix>Provider` / `<prefix>Model`，所以配置可手工编辑，也保持宿主 schema 兼容。S1 与辅助子步骤不单独暴露配置，而是通过 `MODEL_ROUTE_ALIASES` 跟随对应任务，避免用户要为十来个调用点逐一选模型。

| 配置位置 | Provider / Model 键 | 覆盖的辅助调用 |
|---|---|---|
| 全局辅助模型（默认兜底） | `llmProvider` / `llmModel` | 所有未配置角色覆盖的 S1/S2 辅助调用；留空时走该调用的默认路由 |
| 会话整理 | `s2IdleProvider` / `s2IdleModel` | 会话整理；S1 的 detect/audit/verify 与预留的 merge 也跟随这一组 |
| 工作区整理 | `s2BacklogProvider` / `s2BacklogModel` | 工作区整理自身 |
| 全库整理 | `s2TimerProvider` / `s2TimerModel` | 全库整理；其 scan 存量审查与 tidy 元数据整理跟随这一组 |

- 目录来源：宿主桥 `models.list` 调用 `ctx.llm.listProviders()` 与 `ctx.llm.listModels(provider)`，只展示当前 DSH 已注册 provider 实际返回的模型；不硬编码厂商或模型名。单个 provider 拉取失败时只标记该 provider，不影响其他 provider；全部失败或宿主桥不可用时，面板提示读取失败并自动切换为手动输入，恢复后可点「刷新模型目录」。
- 选择与写入：面板把 Provider 与 Model 作为一个下拉选择器提交，同时成对写入两个键；选择「跟随默认」会同时清空两键。目录里没有的自定义值仍显示当前值，可切到手动输入并填写任意 Provider/Model；手动模式要求两者同时填写或同时留空，否则拦截保存。目录中的 provider 按宿主顺序分组展示。
- 运行时解析顺序（`src/llm.js`）：先看调用位置所属角色的槽位（辅助位置经别名找到 `idle`/`timer`）；槽位键成对存在时优先使用。否则使用全局 `llmProvider`/`llmModel`（成对时）。否则 S1 取当前会话 `session.requestHeader().config` → `agent.options`（逐字段回退），S2 取 DSH 默认模型 `ctx.agentDefaultModel.currentSelection()` → 任意活会话配置。只写单个键不构成路由，会回退到下一级。辅助调用通过 `ctx.llm.stream({ ..., purpose: 'tluo-memory' })` 发出，不改变主对话模型。
- 向量模型：DSH 的 `ctx.llm` 目录只提供对话/流式模型，没有 embedding 模型 API；本插件当前不使用向量模型或向量检索，因此面板不提供向量模型选择器，`models.list` 明确返回 `embedding: { available: false, reason: ... }`。记忆召回基于文本、标签、分层与程序打分，不是语义向量检索。不要为它新增一个名为 embedding 的假选择器。
- 模型目录只在面板打开/刷新或宿主重启后重新读取；DSH 新增 provider 后，点「刷新模型目录」或重新打开面板即可看到。选择器的改动不会立即调用模型，保存配置后才随插件重启生效。

### 配置分组

| 分组 | 可见项 | 内容 |
|---|---|---|
| 总开关与模式 | 3 | `enabled`（面板只读，需从插件管理关闭）、`mode`（eco/default/enhance）、`preferLowestReasoning`（辅助调用压到最低推理档） |
| 模型路由 | 4 | 上述 4 个选择器（另有 4 个隐藏 Model 键） |
| S1 | 9 | 提取、审核、复核的开关与调用预算 |
| S2 自动触发 | 9 | `s2Enabled`、`s2AutoTriggers`、会话整理/工作区整理/全库整理的节奏；自动触发默认关 |
| S2 自动整理任务与预算 | 16 | 会话整理/工作区整理/全库整理的输出、超时、材料、批次上限，以及 S2 执行通道（`dsh`/`worker`）、worker API 地址与密钥环境变量和最大轮数 |
| 召回与常驻层预算 | 8 | A 常驻块、B 任务线索引的预算、条数与重发间隔，以及会话整理提名条目的数量与停留回合 |
| 维护、反馈与遗忘 | 6 | 打分写入限额、迁移撤销、反馈保留期、每日自动遗忘巡检（纯程序） |
| 面板入口 | 3 | `uiSidebarEntry`、`uiSettingsEntry`、`uiApprovalNotify`（DSH 内审批轻提示，默认开启） |

完整字段、默认值、边界与说明以面板「运行配置」和 `src/config-meta.js` 为准；`configSnapshot()` 只输出元数据声明的字段，`validateConfigPatch()` 做提交前校验，最终由宿主 schema 校验。`enabled` 不能在面板中关闭：面板由插件自身提供，关闭后桥也会消失。

### 架构速览

- **S1 会话侧**：挂载 DSH 的 `agent/pre-step` 与 `agent/turn-stopping` 钩子。turn-stopping 抽取候选材料并保存会话指针与摘要；pre-step 用下一轮用户消息复核、升级或举旗。辅助调用不阻断主对话，也不向会话日志写入事件。S1 的 `detect`/`audit`/`verify`、S2 的 `scan`/`tidy` 旁挂调用使用 `ctx.llm.stream`，请求前登记事前预期，收到 usage 后按环节记入插件当日/当月用量账本。
- **召回**：A 常驻层（owner 置顶文本 + 高价值记忆）、B 任务线层（会话索引与热条目）、C 按需层（`memory_search`/`memory_get`/`memory_use`）。使用事实 `exposed`/`read`/`picked`/`judged` 进入反馈与强化。
- **S2 整理侧**：`src/s2/` 下是角色、队列、调度器、扫描、合并、整理与任务会话。单例、串行，优先级 `idle > backlog > timer`；触发方式 `idle`/`backlog`/`timer`/`manual`。每个角色一个槽位，但**每个任务新建独立 agent/会话**（`tluo-memory-task-v1-*`），结束即销毁并归档，不复用上一任务的历史。主代理每一步的 usage、其工具调用按实际工具名归因（同一步多工具以 `+` 连接），以及与主代理共用会话的上下文压缩摘要按 `compact` 单独记账；`scan`/`tidy` 按各自环节记账。都计入运行明细与当日/当月账本。
- **S2 台账与可选独立执行通道**：默认 `s2Executor=dsh`，整理任务仍走 DSH agent 与当前模型路由；每次运行的进度另存 `runs.ledger`（运行台账，可为旧记录缺省）：记录成功回执、已改记忆、已关候选、已读原文区间/分页游标与是否已收尾。幂等键是“工具名 + 规范参数”；重复成功调用重放原回执、不二次写库，`memory_update` 只在值真实变化时执行、不做回执重放（允许有意改回）。`memory_source` 大区间按约 6000 字分页，未完成时在模型可见的工具结果尾部附 `nextCursor` 续读指引；台账逐页记录实际返回时间 `servedAt`，同一未完成范围被重复读取时不重发已返回整页，只回报进度与下一页游标，最后一页实际返回才标读完。读进度独立于对话和压缩事件（仅模型上下文裁剪后清空游标允许重读）。动态系统提示从台账生成进度，模型不必从可被压缩的对话里回忆。
- **独立执行通道（`s2Executor=worker`，显式启用）**：父进程仍持有工具、权限、台账、用量护栏与预算；模型请求改由纯 Node 子进程发出，再经父进程逐个执行白名单工具。子进程不加载 DSH、不加载插件，因此也不经过宿主进程内的 billion-context 拦截；它每次用 `s2WorkerBaseUrl` 发 OpenAI 兼容 `chat/completions`（默认不启用、不自动切换现有配置）。密钥只在子进程环境变量中按 `s2WorkerApiKeyEnv` 读取，不写入 stdout、日志或模型请求体；密钥环境变量缺失会显式失败。实际模型名仍取 S2 角色路由，请求窗口预算按对应路由计算，`maxOutput` 为本次调用输出上限。父进程为本次请求做本地上下文裁剪（按 assistant 轮整组移出旧轮次，必要时截断旧工具输出，不删任务台账），模型每轮返回的 tool_calls 按序执行，`memory_report` 成功后台账立即转为已收尾，同批后续工具不执行，也不再发模型请求；没有工具调用时最多补推 3 次，总轮数默认上限 64（`s2WorkerMaxSteps`）。每次请求前检查护栏，返回后必须记入实际 usage；模型未返回 usage 时按输入估算加满额输出保守记账并停轮，不能当作零费用。worker 是单次请求子进程，仍复用 S2 角色路由、工具白名单与台账；已通过离线/本地 HTTP 合成响应及 2026-12-24 隔离合成资料的真实模型验收（见下），默认仍为 `dsh`，未切换 live profile。
- **自适应上下文压缩（只用 DSH 内置）**：插件的 bundle patch 启用 DSH 自带 `@deepseek-ai/dsh-compaction-basic`，配置 `auto:false`（不注册第二条全局自动路径）、`thresholdRatio:0.75`、`headroomTokens:0`、`maxTokens:4096`、`retainTail:true`、`retainRatio:0.16`；本包自身不依赖第三方 `dsh-auto-compact`。插件在自身 `agent/pre-step` 监听中只处理 `tluo-memory-task-v1-*` 会话，调用内置 `compaction.compactIfNeeded`；压力阈值由内置引擎按本次实际路由的窗口 `W` 计算：`floor(min(W × 0.75, W − 0)) = floor(0.75 × W)`，请求输出预留不移动触发点。`retainTail:true` 让最近的原始消息按 `floor((W − O) × 0.16)` 保留（`O` 为本次请求的输出上限），而不是只把近期对话写成文本引用；因此这里的 `retainRatio` 实际生效，`quoteRatio`/`quoteTokens` 不再用于本策略。会话整理用 32K 小模型、全库/工作区用 1M 模型时使用同一套比例策略，owner 改配后下一任务自动按新窗口生效，不写死模型名。该策略覆盖 32K 及以上窗口；摘要消耗按 `compact` 入账。服务不可用或压缩失败时 fail-open，不阻断整理；若失败是 billion-context 的 `dsh_compaction_refused`/`bili_final` 终态拒绝，则对当前任务 agent 熔断，后续 pre-step 不再重试原生压缩。主对话不被本钩子接管，继续由 DSH preset 与已安装的 `dsh-auto-compact` 管理；**支持两者共存、不要求移除 `dsh-auto-compact`**。共存时两者触发同一个 DSH 内置引擎，不引入第二套压缩器；根后端策略以本包 patch 为准，因此需保持本包在 bundles 中后应用（当前安装顺序满足）。billion-context 的 DSH 插件在 v0.1.219 全局拦截模型请求，没有按会话/前缀排除的配置开关；要让它完全不接管 S2，只能全局停用/移除它或使用不加载它的独立运行环境。保留它时由它负责该 lane 的 wire 压缩，DSH 原生压缩的终态拒绝由上述熔断止损。
- **工具**：对话 agent 可用的 `memory_write`、`memory_search`、`memory_get`、`memory_use` 等；S2 角色共用 15 个整理工具（`memory_search`、`memory_get`、`memory_source`、`memory_save`、`memory_update`、`memory_merge`、`memory_split`、`memory_question`、`memory_forget`、`memory_confirm`、`memory_dismiss`、`memory_close_candidate`、`memory_report`、`memory_b_plan`、`memory_feedback`），运行时按角色白名单限制（集成测试捕获的 idle 角色可用工具为 13 个），并在任务作用域安装执行前 guard：即使 CUA 等插件后注册的工具仍出现在模型工具表里，实际调用也会被拒绝且不执行。worker 路径只向模型暴露同一角色白名单内的工具规格，调用先在父进程校验名称再执行；已收尾后写工具直接拒绝。待处理候选在提示里用本次任务的短编号 `C1`、`C2`…列出；`memory_close_candidate` 与 `memory_source(candidateId=…)` 直接接受短编号，并兼容旧的完整 id、漏/重复 `cand-` 前缀和唯一的前缀截短，找不到时明确返回未关闭，避免模型抄随机 id 后反复空转。`memory_report` 成功记录一次后，下一个 `agent/pre-step` 只取消本次 S2 任务 agent，阻止继续请求模型；worker 路径在成功当下停止执行后续写工具且不再发轮次；重复调用直接报错，收尾取消仍按 completed 归类。`memory_dismiss` 只结清未结审查结论，零条命中时明确报错而不是“成功判掉 0 条”。`memory_source` 在同一任务台账内对尚未读完的相同会话/区间的重复读取返回“已读到哪里、下一页游标”的短进度，不重发已返回整页；所有页读完后的重复读取才返回已读短回执。每页是否实际返回与是否完成都以持久游标为准，**不再以压缩事件为缓存版本**：成功的上游压缩不会清掉已读记录，重建 agent 也沿用同一运行台账。有副作用的工具把成功回执、已关候选、已改记忆与已读段记入 `runs.ledger`；重复同一调用直接返回原回执而不二次写库（`memory_update` 不做参数回放，仍只在值真变化时写入并允许有意改回）。动态系统提示从台账输出已收尾/改动数、已关与未关候选、已读段数及成功操作数，模型不必从被压缩的对话里回忆进度。设置面板通过宿主桥 `/api/tluo-memory/rpc` 调用 `dashboard`、`config.save`、`models.list`、`ui.entryState`、`runs.list` 等白名单动作。
- **反馈、强化与遗忘**：反馈记录曝光/读取/采用与 idle 判定；按反馈调整 salience，低质量自动举旗；到期自动遗忘由独立每日巡检执行（`s2ForgetSweepEnabled`，默认开，纯程序不调用模型），只清理满足条件的非人工派生记忆，墓碑不含正文、摘要、关键词。A1 的 owner 两态自评以 `source='owner'`、`sessionId='owner-panel'`、稳定 id `fbo:<memoryId>` 写进 `feedback`（`kind='judged'`，有用 0.7 / 没用 0.3），每条记忆只有一行、改评覆盖同一行；它不写记忆正文或版本，不进入 `aggregateFeedbackStats`、自动强化、举旗或晋升，也不会被 `foldFeedback` 折叠掉；删除记忆时和其他反馈一起级联清理。
- **人工保护**：`origin='owner'` 的原文、摘要、关键词与归属不可被 agent 改写、合并、拆分、归档或删除；人工与系统的合并必须由 owner 在面板批准。需要拆分人工记忆时，整理 agent 只能经 `memory_split` 提交一条 `pending` 拆分申请（同源同版本/指纹，待审不重复；首版只允许原样 2–20 份草稿），owner 在面板批准或驳回；系统记忆仍可像以前一样直接拆分。批准走持久意图与预分配的新条 id，崩溃后可继续收尾且不重复创建；源记忆已被改过或申请校验失败即拒绝应用，原记忆不变。
- **按窗口的请求预算**：每次模型调用，插件都按该次路由的模型 `contextWindow` 计算能装多少内容，不假设窗口固定为 32K。S2 请求预留最多 45% 给系统提示/常驻材料/工具定义、协议与封装余量约 10%、输出最多 20%，余下留给任务提示；实现上用字符数保守估算，是留有余量的边界，不是精确 tokenizer。S2 输出不得超过窗口 20%；其他辅助 JSON 调用的输出也按窗口 20% 封顶（显式配置只会更低）。缺少模型窗口元数据时按 32768 保守回退；S2 每任务仍新建一次会话，不沿用历史上下文。
- **缓存感知的按预期对照护栏**：不设固定单任务、每日或每月 token 额度，也不新增配置项。每次发请求前按提示规模、输出上限与预计调用轮数登记“事前预期”，收到真实 usage 后把原始输入、输出、缓存读、缓存写与调用次数累计到本地自然日/自然月账本。护栏不直接拿原始 token 总数比较，而是把实际与预期按同一组保守权重折算为**等效输入 token**：未缓存输入 ×1、缓存读 ×0.25、缓存写 ×1.25、输出 ×5；拆分项之外无法归类的 `totalTokens` 余量按未缓存输入计，只有总数、没有拆分的旧账也按 ×1，不擅自给折扣。这组权重是识别异常的通用估计，不是任何服务商的报价，也不等同于实际账单；多轮任务反复命中缓存前缀不会因廉价缓存读取被按全价误判，输出与缓存写的单位成本则被纳入。折算后的实际超过折算预期约 3 倍且超出额至少 10 万等效 token 时，告警保留原始与折算两种数值、说明权重和估算边界，自动暂停记忆模型调用，不再继续发自动、手动或旁挂请求（不会中断正在生成的主对话）。面板顶部持续告警，用户核对后点「已核对，恢复调用」，原始预期与折算预期基线都抬到当前实际用量再恢复。跨日/跨月时实际计数换新周期、预期清零重算；重启不丢暂停状态。自动 idle/backlog/timer 连续失败时内部按 5 分钟起、最多 6 小时退避，连续 3 次打开 6 小时熔断，失败不推进扫描水位；手动入口不被自动退避拦住，但同样遵守花费暂停。worker 路径同样逐次检查护栏：若任务中途护栏被外部暂停，下一轮请求前即报错停止，已返回的模型调用按真实 usage 入账；单轮模型输出无 usage 时保守记账并停止，避免无凭证继续消耗。模型服务商账单与上游配额为准，插件账本只是收到 usage 后的本地记账。

### 数据与隐私

- 存储使用 DSH 本地 storage domain `tluo_memory`，当前 schema version 9，共 14 张表：`memories`、`candidates`、`progress`、`findings`、`runs`、`s2state`、`bplans`、`pins`、`feedback`、`feedbackstats`、`reinforce`、`forgetlog`、`mergeproposals`、`splitproposals`。v9 只追加拆分申请表，v1–v8 旧数据仍兼容读取；B4 的续跑尝试、执行权租约、任务快照、累计用量与写前意图记录保存在既有 `runs` 记录内，不新增表，也不再上调 domain 版本；不另起数据库或外部服务。
- 插件只读取会话日志，不向会话日志追加事件；记忆与会话分离。会话日志解析依赖 DSH 的会话格式，升级 DSH 后需回归。
- 自动触发默认关闭，避免空闲时产生模型调用；手动 S2 与自动整理会真实调用模型，面板在保存高风险/产生费用的配置前会要求确认。每日遗忘巡检是纯程序，不调用 LLM，与 S2 开关独立。
- `s2state.usage` 分别保存本日/本月实际累计用量（优先上游 totalTokens，缺失时含缓存读写）、事前预期（`forecast` 的日/月项各自保存原始 tokens 与折算 units、调用次数）、当日 `byDuty` 与 `byKind`、当月 `monthByKind`，以及跨日归档的 `history`（每天保留总量、职责桶和按环节明细；日切只重置日维度，月累计继续）。`s2state.usageGuard` 保存暂停原因、实际/预期原始 token 与折算 units、确认时间；`runs.usage` 保存单次运行的实际用量、缓存读写与 `byKind`，`runs.ledger` 保存运行台账；每条运行还持久化 `role`（会话整理/工作区整理/全库整理；旧记录可按台账角色或 trigger 归一，无法确定则留空）和进程重启收尾时的 `orphanedAt`。全库整理自动触发按会话页叠批运行时，`runs.batch` 以 `{index,total}` 持久化该运行本次页批在整轮分页中的位置；调度器同时保留当前运行的批次快照，供运行中的状态显示，旧记录没有该字段。每批完成后才会推进扫描游标或刷新完整扫描时间，因此一轮全库更新可能表现为多次定时运行，并不等于完成整库。旧版本孤儿记录曾把恢复时刻写入 `endedAt`，读视图将其改显为 `orphanedAt` 发现时间且不回写旧记录。总览顶部不从内存里的旧 `lastRun` 推断上次结果，而由宿主桥 `dashboard.s2.lastFinishedByRole` 按全表查出每个角色最近一次终态运行（不受最近 20 条列表截断影响）；当前“正在运行/排队”只来自本进程的调度快照，多批时同时在当前状态与上次结果旁显示各自批次，单批统一不显示。面板的「模型用量」卡展示今日/本月实际与折算用量相对预期的提醒；各环节用量只用一张按今日 token 占比分片的纯 SVG 环形图，不新增图表依赖，不常驻显示环节列表或标注网格；环心恰好两行：第一行今日合计 tokens，第二行今日调用次数并内联「悬停看明细」（仅本月有记录而无今日扇区时为「聚焦看本月」）；图下不再另起提示或数据行；鼠标悬停某个扇区时才显示该环节的浮层说明，含环节名、今日占比、今日与本月 tokens 和调用次数，以及今日有调用时的输入/输出/缓存读/缓存写分项；仅本月有记录而不画今日扇区的环节不常驻标注，键盘聚焦整张图时浮层一次列出今日与本月并集及各自分项（不编造今日分项），整图的 aria-label 同样包含全部数据；空日或零值不画误导性扇区；卡内「token用量」以最近 7 天的堆叠柱状图区分 S1 主对话旁挂、会话整理、工作区整理、全库整理和其他调用，悬停整柱或单独色段可看对应合计、token 与调用次数。七天柱体共用一块圆角浅灰绘图区与贯穿各列的四等分水平网格线，不再按天分别画灰框；柱体居中约占轨道六成并设上限、顶部圆角，今日只用柔和强调色底与内描边高亮所在列，减少动态效果偏好下取消列底色过渡。柱图按原始已入账 token 绘制，不把折算权重混入真实用量；token 用 k/M 表示（不足 1k 显示原数），不把预期当已花费；运行页保留每次运行的明细。旧账本没有日历史时不补造过去日期，旧 forecast 无 units 时护栏退回当时的原始预期数。检测到异常或护栏处于暂停状态后，旁挂调用与 S2（含手动）停止再发请求，直到在面板确认恢复；owner 仍可在暂停卡片核对用量并手动继续（不改自动触发开关）。当前轮询清理/自动遗忘仍是纯程序，不会调用模型。
- 模型调用只把插件构造的材料（系统提示、会话片段、记忆/候选摘要、工具定义与工具回执等）发给所选模型通道：默认 `dsh` 通道由 DSH provider 决定数据流向；显式启用 `worker` 时由插件自身的纯 Node 子进程直接向 `s2WorkerBaseUrl` 发 HTTPS/HTTP 请求，密钥从配置的宿主环境变量读取，不写入模型消息。`localStorage`、运行台账与日志都不保存密钥；未启用 worker 时父进程不直接发模型 HTTP 请求。

### 开发与测试

```bash
node test/unit.mjs       # 纯逻辑单测（当前 132 项断言；含按任务触发 DSH 内置压缩、窗口无关策略、运行台账与 worker 子进程/循环、拆分申请/owner 反馈与 schema v9）
node test/ui-client.mjs  # 面板客户端交互测试（30 组，无需浏览器）
node test/audit-core.mjs     # 审计回归：确认原子性、合并锁内派生、遗忘持久意图与恢复、反馈凭据（31 项断言）
node test/audit-lifecycle.mjs # 审计回归：扫描/归档/超时/游标/动态窗口预算、缓存感知用量护栏、按环节用量与持久日历史、全库分页批次（55 项断言）
node test/audit-ui.mjs       # 审计回归：常驻标签、预算 0、运行状态持久字段、续跑/放弃/护栏与 intent 核对桥接、运行批次、合并/拆分申请、按环节用量、owner 记忆审批与两态反馈、审批轻提示快照（43 组）
node test/audit-b4-core.mjs  # B4 核心：执行权租约 fencing、任务快照、续跑尝试与累计用量、完成收尾（31 项）
node test/audit-b4-wal.mjs   # B4 写前意图：常见写工具 applied/not-applied/unknown 核对、不可重放判定与状态迁移（23 项）
node test/audit-b4-resume.mjs # B4 调度：重启对账、手动/自动续跑闸门、退避熔断与护栏、放弃与并发请求（12 个场景）
node test/audit-b4-wal-recovery.mjs # B4 崩溃恢复：写前意图在部分成功、业务冲突、恢复失败与待核对状态下的收敛（11 项）

node test/e2e.mjs        # S1 离线端到端冒烟（需 Node >= 24 的 zstd；Node 22 可用下方 Electron 运行时执行）
```

真实的跨进程续跑验收另见 `test/audit-b4-cross-process.mjs`，它按真实子进程退出/重启顺序模拟“失败发生在写库前、写库后回执前、完成报告落盘后”，需要本机 DSH 的 Electron Node 运行时与下方 asar loader：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
Start-Process -Wait -PassThru 'D:\software\DeepSeek Harness\DeepSeek Harness.exe' `
  -ArgumentList '--import', './test/asar-loader.mjs', 'test/audit-b4-cross-process.mjs'
```

- Electron 插件冒烟、S2 集成与压缩引擎契约测试需要本机已安装 DSH，并使用其 Electron 运行时（`ELECTRON_RUN_AS_NODE=1`，Node.js >= 24）。命令形态：`ELECTRON_RUN_AS_NODE=1 "<DSH 可执行文件>" --import ./test/asar-loader.mjs test/plugin-smoke.mjs`（`test/s2-run.mjs`、`test/compaction-engine.mjs` 同理）。`test/asar-loader.mjs` 中的 asar 根路径是安装位置相关的，其他机器运行前需按本机 DSH 安装位置调整。
- 在 Windows 上直接用 `& "<DSH 可执行文件>" ...` 可能因 GUI 子系统没有捕获到输出；用 `Start-Process -Wait -RedirectStandardOutput/-RedirectStandardError` 并设置环境变量 `ELECTRON_RUN_AS_NODE=1` 可拿到退出码和输出。需要宿主包（`@deepseek-ai/*`）的运行时测试要带 `--import ./test/asar-loader.mjs`，否则从仓库根直接运行会报找不到 `@deepseek-ai/dsh-tools` 等包。测试脚本内的 `test abort`/`s2 agent never called memory_report` 警告是集成测试刻意覆盖的中止/无报告路径，最终看 `S2 RUN OK` 与退出码 0；`test/s2-run.mjs` 还在真实 DSH 的 Cordis/ToolsService 上验证后注册的 `cua_run_code` 不被 `restrict` 遮蔽，但 guard 使执行器拒绝分发且工具体调用次数为 0。
- v15 A4/A1 改动验证记录（2026-12-27）：unit 132 断言、ui-client 22 组、audit-core 31 项、audit-lifecycle 55 项、audit-ui 36 组全部通过；在 DSH 的 Electron 运行时（Node 24.22.3，带 zstd）下重跑 `e2e` `SMOKE OK`、`PLUGIN SMOKE OK`、`S2 RUN OK`、`COMPACTION ENGINE OK`（退出码均为 0）。A4/A1 的新回归覆盖：跟随宿主 locale、宿主不可用时回退浏览器/系统语言、手动选择持久化且不改宿主语言、切换中英文后页签/入口/all-pages 文案与日期数字格式、动态确认/错误/用量提醒/反馈/拆分文案，以及英文下的小型宿主桥和操作路径；拆分申请的真实 Store 批准/拒绝/版本过期、合并与批准并发、待审去重、2–20 份边界、非人工源拒绝、WAL 崩溃恢复不重复、owner 桥接白名单与错误、系统流程仍不可直接拆分人工记忆；owner 两态反馈白名单、改评同一行、不写记忆版本、归属/删除级联、不进入聚合/自动强化/举旗且不被折叠。离线测试还覆盖 A5 总览布局/称呼/卡内 token 用量图与逐色段悬停、职责分桶及按日持久化历史、重启后的上次运行时间补齐，两项 C2 缺陷修复，「记忆」页全量只读列表中的来源/领域/项目/时间/置信度/状态筛选、单行省略、详情悬浮窗、置顶只读筛选和总览数据框跳转，A7 查询分页（每页条数、筛选/置顶切换回第一页、刷新后页码钳制）和面板滚动超过阈值显示的返回顶部按钮（含无面板滚动容器时回退窗口），以及 B1 缓存感知折算护栏：原账与折算账同时持久化、权重精确断言、多轮缓存读不误报、输出偏重时触发暂停、原始/折算双基线随 owner 确认抬升、旧预期无折算值时按原始回退、面板提醒与估算边界，以及各环节用量环形图：纯 SVG 今日占比/累计偏移/颜色、环心仅两行（今日合计 tokens、今日调用次数并内联悬停/聚焦提示），默认 DOM 不含常驻标注/合计行，鼠标悬停与离开扇区时浮层单项切换和收起、键盘聚焦/失焦时全量浮层列出今日与本月并集（含仅本月环节且不编造今日分项）及今日输入/输出/缓存读/缓存写、聚焦期间悬停单项与移开恢复全量，以及空日/零值/仅本月有记录时的扇区、提示与无障碍标签。总览状态回归还覆盖：运行记录写入角色（归一大小写/空格）、旧记录按台账角色或 trigger 推导、进程重启遗留运行转为已中断且保留发现时间、升级前旧孤儿记录的恢复时刻仅映射为发现时间、每角色上次已结束运行不受最近 20 条截断影响、当前空闲/运行/排队不遮挡上次持久结果、旧桥降级不把运行中误作上次结果，以及不伪造中断运行的结束时间。A8 owner 详情操作回归覆盖：认可并结清复核/举旗、标记不可信保留有效性并写说明、调整置信度、修订正文/摘要/去重关键词与重算指纹、版本冲突拒绝覆盖并刷新列表、取消删除保留详情、确认且携带详情版本的永久删除，以及系统流程仍不能改 owner 人工原文；按钮色对比度对主要、普通、危险、禁用样式做 WCAG 断言，固定浅蓝底深蓝字不依赖宿主主题；总览记忆气泡则单独断言沿用主题语义色，不被按钮配色覆盖。运行批次回归覆盖全库分页按配置批次取会话并保存 `{index,total}`、三个连续自动触发批次的起止记录、前两批不刷新完成时间而最后一批推进游标与完成时间，以及运行中与上次结果分别显示各自批次；单批、旧记录、非法或越界批次在读视图和面板均不显示，旧桥降级只认可多批，越界记录只在读视图省略且不回写存储。DSH `0.3.0-rc.5` 的已安装源码核对确认 `ctx.locale` 可用，但没有供本插件调用的系统级通知/系统推送接口；本版不新增通知配置，也不把面板内提示写成系统通知。折算权重仅为本项目通用的本地保守估计，未用真实模型或真实服务商账单校准。面板视觉、响应式与真实交互（含非中文界面在真实 DSH 中的视觉）尚未在 Electron GUI 中验收。`test/compaction-engine.mjs` 用真实已安装的 `BasicCompactionEngine` 验证默认 65536 headroom 的 32K 失败可复现、同一模型无关策略在 32K/64K/128K/1M 窗口均通过预算计算，并验证真实 Cordis 可选注入只在 S2 会话触发。本机 PATH 默认 Node 22.13.1 不带 zstd，直接运行 `node test/e2e.mjs` 会因读不了会话日志而报 `no suitable session found`，不是业务失败。`test/probe-meta.mjs` 是维护者本地探测脚本，不纳入提交与发布包。
- 独立只读复核（2026-12-27）：未发现阻断/高危问题；已关闭通用渲染器误把用户数据当界面词条、owner 人工反馈混入自动判定的汇总计数、拆分原因文案未双语及驳回返回值未做公共白名单投影四项，并补齐用户数据/标识/诊断文本的边界回归（`ui-client` 22 组）。
- UI 验收追修（2026-12-28，已提交 `7d47432`）：全量重跑通过：unit 132 断言、audit-core 31 项、audit-lifecycle 55 项、audit-ui 36 组、`ui-client` 25 组；Electron 四套再次退出码 0，分别输出 `SMOKE OK`、`PLUGIN SMOKE OK`、`S2 RUN OK`、`COMPACTION ENGINE OK`（日志 `.selftest/ux-final/`）。`ui-client` 新增 3 组覆盖统一申请审批页（两类申请同页加载、类型标签、合计徽标、筛选与英文界面，旧双页签移除）、详情弹窗的滚动结构与非活跃人工记忆不显示有用/没用（活跃记录仍显示且可编辑），以及面板头部为标题/动作分组提供可收缩布局。头部修改针对英文标题说明变长后整组动作被 flex-wrap 挤到下一行：标题块改为可收缩的弹性项，语言、同步状态和刷新作为右对齐动作组；窄屏媒体规则仍允许动作组内部换行。该项为结构与 CSS 规则回归，真实 Electron 视觉与弹窗滚动仍需重载后面板实测。系统通知本轮仅只读调研社区插件与 Electron/Web 能力，未改代码、未装插件；初步方案待 owner 商量，见 requirements v15 追记。
- DSH 内审批轻提示（2026-12-28，已提交 `7d47432`）：筛选真实待审批合并/拆分申请的最小快照，`approvalNotices.list` 只返回 `enabled`、`total` 和按创建时间新到旧排列的 `key` / `kind` / `id` / `createdAt`，不返回正文、摘要、来源记忆 id 或内部指纹；拒绝/批准后在下一次轮询时移除。新增 `uiApprovalNotify`（默认开启）只控制显示，设置与 `dashboard.configFields` 元数据同步；`unit` 132 断言（配置键 61→62、可见字段 57→58）与 `audit-ui` 37 组通过。`ui-client` 27 组覆盖倒计时→状态条→全部已读、本地已读持久化与重新挂载不重复弹、新申请再次提示、配置关闭、英文界面、点击发送 `layout.selectPanel` 到申请审批页（含面板尚未挂载时先记录跳转目标）、下一次轮询移除与已读隐藏、定时器卸载清理。Electron 四套于 2026-12-28 再次验证退出码 0（日志 `.selftest/notify-electron-final/`），`git diff --check` 通过。该功能纯页内 CSS/DOM 与轮询，不发系统通知、不申请权限、不新增后台常驻进程；滚屏/窗口缩放视觉与真实 DSH 窗口内点击跳转尚待实机验收。
- B4 跨运行断点续跑与 A3 运行页入口（2026-12-28，已提交 `7d47432`；真实 GUI 视觉与人工续跑操作仍待验收）：最终离线全量通过：`unit` 132 断言、`audit-core` 31 项、`audit-lifecycle` 55 项、`audit-ui` 43 组、`ui-client` 30 组；B4 专项 `audit-b4-core` 31 项、`audit-b4-wal` 23 项、`audit-b4-resume` 12 项、`audit-b4-wal-recovery` 11 项；真实子进程四阶段 `audit-b4-cross-process` 通过（写库前中断→新进程对账并续第 2 次尝试；已报告但未收尾→新进程完成收尾且不再调模型、旧 attempt 写入被拒）。Electron Node 24.22.3 带 asar loader 重跑 `e2e`、`plugin-smoke`、`s2-run`、`compaction-engine` 均退出码 0（日志 `.selftest/v16-b4-final/`）。独立只读复核无阻断/高危问题；其修订已关闭 `reported` 可被清理降级为 `interrupted`、已存在 intent 被启动对账绕过的两处高危，并补写前意图长度/崩溃循环回归。最终护栏语义为：成功落盘的 `memory_report` 保持 `completed`，若同一 attempt 随后采样到超额用量，只标 `runs.ledger`/run 的 `guardPaused`、暂停后续调用并按既有自动退避/熔断记账，不把已完成报告改成另一终态。`s2-run` 旧断言随 D1 口径更新：未调用 `memory_report` 的 agent 结束记为 `interrupted`（可续），不再伪装为 `completed`。已知限制：`memory_update` 的结果已写入记忆但回执未落盘时，恢复以库内值为准，不重放同参更新，计数归属可能略少；写前意图与业务写之间依赖单宿主单写者前提，不提供跨宿主互斥；`unknown`/冲突需要核对时停在 `needs-review`，owner 可核对后继续或放弃，不自动放行；模型已花 token 不保证退回。运行页新增中断、待核对、护栏确认与继续操作已有离线交互覆盖，真实 Electron 面板视觉与人工续跑操作仍待验收。
- **真实模型隔离自测记录（2026-12-24）**：使用 `D:\agent\memory\.selftest\dsh-home` 作为独立 `DSH_HOME`、独立 `selftest` profile 和合成记忆数据；未修改 live profile/存储，未启用自动触发。默认 `s2Executor=dsh` 通过真实 DSH headless CLI 和后端模型 `magpie/group/free` 跑通：隔离 `runs` 中的 idle 运行 `run-my1nb167-sa7q5l` 以 3 次真实模型请求完成（`memory_get`、`memory_b_plan`、`memory_report`，共 25549 tokens），停止后无额外请求，`runs.ledger.phase=reported`、`taskSessionId` 非空，报告内容与持久回执一致；自动候选链在该隔离库另生成了 3 条已审计候选和对应记忆，S2 正确识别无需重复写入。`s2Executor=worker` 由脚本 `D:\agent\memory\.selftest\real-worker-idle.mjs` 用合成候选调用真实后端模型、真实纯 Node 子进程与真实工具/台账：运行 `run-my1mt8x6-221v14` 经 6 次请求完成并计费 40327 tokens（`memory_search+memory_source`、`memory_save`、`memory_update`、`memory_close_candidate`、`memory_b_plan`、`memory_report` 各一次），写入一条置信度 0.9 的合成记忆，关闭 C1/audited 与 C2/rejected 两条候选并建立一条 B 计划；`runs.ledger` 有 4 个写/计划成功回执、2 条已关候选、1 条已读原文、最后为 `reported`，无持久化错误，真实响应报告后未再请求。自测发现并修复了默认 DSH 路径的四个问题：待处理候选在上游审计后未自动触发 idle（现自动入队）；新台账 `taskSessionId` 默认空串覆盖运行会话（现补正并保留既有非空值）；默认 DSH 工具覆盖层暴露的候选短编号/序号与底层事件指针口径不同（现统一规范化）；长原文第一页的 `nextCursor` 初版仅在工具程序返回值里、没进入模型可见的工具结果，导致模型无法续读且重复首读会再次灌整段（现 `render` 附加续读提示，重复未完成读取只回报已读进度与下一页游标）。针对最后一项，另用隔离 `dsh-home-p2` 写入合成长规范原文并预置一条 `pending` 合成候选（只测 S2 分页，不代表自动识别该文），经真实 headless DSH CLI 与真实 `magpie/group/free` 复跑：`run-my1qefny-6pfk53` 在 6 次请求、111416 tokens 内完成，两次 `memory_source` 分别读第 1、2 页，随后 `memory_save`、`memory_update`、`memory_b_plan`、`memory_close_candidate`、`memory_report` 各实际执行；落盘原文记忆 2315 字、候选转 `audited`、台账 `phase=reported`、报告后 hook 中止任务且运行保持 `completed`。详细结果保存在 `D:\agent\memory\.selftest\real-worker-idle-result.json` 与 `D:\agent\memory\.selftest\dsh-real-3.log`；隔离 p2 记录见 `D:\agent\memory\.selftest\dsh-page-run4.out`；隔离自测未验证自动定时触发、GUI 面板操作或线上配置切换。
- 目录：`src/` 宿主实现（config、config-meta、llm、hooks、store、ui-bridge、s2/、recall/、tools/ 等）；`client.js` 浏览器面板与样式；`cordis.patch.yml` 插件包声明；`test/` 测试。无构建产物，修改后直接跑测试。
- `0.2.0-beta.2` 的 DSH `0.4.0-rc.1` 兼容性验证（2026-12-29）：离线 `unit` 132 条断言、`audit-core` 31、`audit-lifecycle` 55 条断言、`audit-ui` 43 组、`ui-client` 30 组，以及 B4 核心 31、WAL 23/23、恢复 12 和 WAL 恢复 11/11 全通过；Electron 运行时 `e2e`、`plugin-smoke`、`s2-run`、`compaction-engine` 和真实四进程 `audit-b4-cross-process` 均通过。详细范围见 [`doc/changelog.md`](doc/changelog.md#020-beta2--兼容性修订2026-12-29)。

### 维护者注意事项

- 改配置键时同步 `src/config.js`（schema/默认值）与 `src/config-meta.js`（面板元数据/分组），并更新单测中的键数、可见项与默认值对齐断言；再检查 README 的 62 键（58 个可见控件 + 4 个隐藏 Model 键）/8 组说明。
- 改模型路由时同时检查 `src/llm.js` 的槽位表与 `MODEL_ROUTE_ALIASES`、`src/hooks.js` 的 S1 路由、`src/s2/{scan,merge,tidy,scheduler}.js` 的 S2 路由以及 `test/ui-client.mjs` 的模型选择交互测试。不要让全局路由意外影响主对话模型。
- 入口开关、滚动样式、配置元数据都有 ui-client 回归断言；面板改动需保持 `client.js` 无构建、可直接被 `__ModuleLoader__` 加载。
- 发布前请确认 git 工作区干净、未跟踪的本地探测脚本不被误提交，并核对 LICENSE（MITNC-1.0）与 package.json 的自定义许可证声明（`SEE LICENSE IN LICENSE`）。
<!-- AI-AGENT-GUIDE:END -->
