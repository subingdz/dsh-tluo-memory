# dsh-tluo-memory

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的分层记忆插件。
需求文档与技术架构文档**不在本代码仓内**，独立归档于 `D:\agent\memory\tluo-memory-docs`（v1.0 初版，2026-12-18）：`requirements.md` 与 `architecture.md`。开发期工程笔记也一并迁至该目录的 `archive/`。

> **开源协议**：当前暂未添加开源协议，保留所有权利（All rights reserved）。后续由项目 owner 选定协议后再补 LICENSE 并更新 `package.json`。

> 状态：S1 + S2 + ⑤ 召回 v3 + ⑥ 使用与反馈 v1 + ⑦ 加强 v1 + ⑧ 遗忘 v1 + 设置面板（已落地；核心链路已于 2026-12-17～18 真机验证，面板真机目视与 idle/timer 自动触发待确认）。会话侧三个实时入口（①②③）、审核（通过/拒绝）、对话 agent 的记忆工具、
> 主流程整理 agent（三个触发入口 + 十五个工具）、六类存量检查已通；
> 召回（A 常驻块 10k token / B 任务线记忆 passive 6k token：索引 + 热条目全文 + 带 TTL 的会话 B 名单 / C `memory_search` + `memory_get` + `memory_use`）已落地，
> ⑥ 使用与反馈 v1（程序记 exposed / read / picked 使用事实；idle 用 `memory_feedback` 判「这一次有没有帮上忙」，0–1 或判断不了；`feedback` 事件保留 30 天后折叠进 `feedbackstats` 累计；`pinned` 改为 owner 在设置面板**显式置顶**的人工文本，按全局/工作区/会话生效并先占 A 常驻预算；未置顶的 owner 人工记忆是 `origin='owner'` 的普通记忆，走常规打分/档位/反馈流程，程序接口 `memoryManual`）已落地并完成真机验证（2026-12-17）；
> ⑦ 加强 v1（2026-12-17，已真机验证）：程序在每次 S2 run 收尾按 judged 非空分数双向折算 `salience`（正向 `+0.05×score`、负向 `−0.05×(1−score)`，只动 salience、不动 confidence），严格阈值自动举旗（只挂「被质疑」），并自动做 `unlisted→passive` 晋升；`timer`/`backlog` 复核材料新增「强化复核参考」，可人工调 salience、决定升/降档、举旗/摘旗。重启后一次 S2 run 已验证 `score=0.8` 折算 `+0.04` 落账（`reinforce` 1 行、salience 0.54）；举旗/晋升/幂等差额仍仅单测覆盖。
> ⑧ 遗忘 v1（2026-12-17，已落地并真机验证收尾链路）：每次 S2 run 收尾自动物理清理 `origin='derived'`、未存档、已退场（`invalid` / `stale` / 旧合并源）且距上次更新满 30 天的记忆；`archivedAt` 与 owner 人工记忆只允许 owner 显式立即遗忘（`memoryForget` 程序接口；设置面板「遗忘清理」页签已接，不对 agent 开工具）。物理删除会清理该记忆的专属反馈/统计/台账/B 名单条目/生成它的候选料，独占 finding 整行删，共享 finding 摘 id、脱敏并由 open 置 dismissed，runs 只做字面脱敏不删行；每次删除留一条不含正文的 `forgetlog` 墓碑。真机已验证 v7 / 12 表与 S2 收尾全链路无报错；线上暂无满 30 天的退场条目，实际级联删除、墓碑与 owner 显式删除目前由离线单测覆盖。
>
> **2026-12-18 收口审计修复**：新增 owner 人工记忆原文保护与轻量每日自动遗忘巡检；修复 `memory_update` 冲突/无变化计数、task 记忆缺 `domainKey` 误落到 cwd、退场记忆生成待复核积压或计入举旗状态、迟到举旗刷新退场时间、关键词整理触碰退场/归档/人工条、定时扫描被并发跳过仍推进游标等缺陷。宿主重启后已加载 v8 / 13 表并运行过一次自动 backlog 检查；细节见外部归档 `tluo-memory-docs/architecture.md` 与 `archive/ARCHITECTURE.md`。
>
> **2026-12-18 设置面板**：提供 8 个页签（总览 / 人工记忆 / 置顶 / 合并申请 / 反馈观察 / 整理运行 / 遗忘清理 / 运行配置），可通过面板增删改 owner 人工记忆与置顶、审批或驳回系统与人工记忆的合并申请、手动触发整理、执行遗忘预览/清理/看墓碑、查看反馈观察数据，并**直接编辑并保存全部 52 个配置项**（走宿主 `configEditor`，保存后由宿主重启插件生效）。入口有三处：DSH 左侧栏「长期记忆」（`uiSidebarEntry`，默认开启）、DSH 设置页「长期记忆」（`uiSettingsEntry`，默认关闭）、插件详情页行配置入口（始终保留的兜底）。侧栏主面板容器已支持纵向滚动。当前 `node test/unit.mjs` 113 条断言、`node test/ui-client.mjs` 6 组界面交互测试全绿；细节见外部归档 `tluo-memory-docs/architecture.md`。

## 它做什么

一条记忆从产生到可召回要走八格，本插件负责前六格：

| 入口 | DSH 钩子 | 时机 | 干什么 |
|---|---|---|---|
| ① 复核 | `agent/pre-step`（`step === 1`） | 每轮第一次进入 | 拿上一轮 ② 产的候选料 → 结合本轮用户消息复核：升级、补一条、或给已有记忆举旗 |
| ② 产料 | `agent/turn-stopping` | 每轮收尾前 | 从原始会话事件里切一轮物料 → 判「这轮在干什么」→ 产候选料（只存指针） |
| ③ 自记 | 工具 `memory_write` | 模型主动调用 | 对话 agent 自己写一条记忆（标「待复核」），或维护已有记忆 |
| ④ 主流程 | 三个自动入口 + `manual` | 空闲 / 积压 / 定时 / 手动 | 由常驻整理 agent 跨会话读记忆库，做新增/核验/清洗/合并/判失效（自动总闸默认关闭，见下） |

候选料 → 审核 → 正式记忆 的路径在 ② 之后同步跑。

**`memory_write` 的 `action`**（ARCHITECTURE 1.2.2）：

| action | 作用 | 返回 status |
|---|---|---|
| `create`（默认） | 新增记忆，`needsReview = true` | `pending_review` |
| `question` | 举旗，记忆仍有效 | `questioned` |
| `invalidate` | 判失效（被推翻） | `invalid` |
| `stale` | 判过时（情况变了） | `stale` |
| `review` | 请求复核 | `reviewing` |
| `settle` | 复核结清，可顺带调置信度 | `settled` |

维护类动作必须传 `memoryId`，否则直接报错（不会静默变成新增）。

## 三种运行模式

| 模式 | ② 的输入 | 是否调模型 | 用途 |
|---|---|---|---|
| `eco` 节能 | 加强版粗筛料（程序裁） | ② 不调，① 调 | 最省 token（实测 −29%） |
| `default` 默认 | 干净视图（人类消息 + 助手正文 + 工具名 + 报错前 300 字） | ①② 都调 | 推荐 |
| `enhance` 增强 | 整轮原文（含推理块与工具结果） | ①② 都调 | 最全但最贵（实测约 14 倍物料） |

主流程读什么也跟模式走：`eco` 读候选料、`default` 读干净视图、`enhance` 间歇读整轮。

## 主流程（S2）

单例、串行、优先级 `idle > 积压 > 定时`：

| 触发 | 判据 | 默认 |
|---|---|---|
| `idle` | 某会话安静下来（`agent/status` 或 `turn-stopping` 后延迟） | 延迟 60s |
| `backlog` | 某工作区 `pending` 候选条数达阈值 | 20 条，冷却 1h |
| `timer` | 距上次全量扫够久 | 7 天，游标续跑，每次 8 个会话 |
| `manual` | 维护接口 `memoryMaintenance`（主对话工具 `memory_s2_run` / 设置面板） | owner 显式下发，优先级最高，不看冷却 |

> **自动触发总闸**：只有显式设置 `s2AutoTriggers: true` 才注册 `idle` / `backlog` / `timer` 三个自动入口；默认 `false`，避免空闲时自动调用模型。`manual`（`memory_s2_run`）不受该开关影响。试运行配置及建议节流值见外部归档 `tluo-memory-docs/architecture.md`。

现行生命周期 = 每个角色（`idle` / `backlog` / `timer`）维护一个长期常驻 agent：首次需要时创建自造会话 `tluo-memory-task-v1-<uuid>` → 挂预设 → 注入 persona 与本次任务 → `tools.restrict` 屏蔽继承工具、只注册成本角色允许的工具 → `followup` → 等安静/补推 → 记录本次 run。角色会话跨任务复用，至多 `s2RoleRecreateEvery`（默认 20）次任务后 `dispose` 并归档自造会话（只归档自己创建的会话，不让它们堆在会话列表里）。

整理 agent 的十五个工具：`memory_search` / `memory_get` / `memory_source` / `memory_save` /
`memory_update` / `memory_merge` / `memory_split` / `memory_question` / `memory_forget` /
`memory_confirm` / `memory_dismiss` / `memory_close_candidate` / `memory_report` /
`memory_b_plan`（仅 idle）/ `memory_feedback`（仅 idle）。对话侧能看到 `memory_write`、`memory_search`、`memory_get`、`memory_use` 与 S2 管理工具。

**六类存量检查**（`conflict` / `stale-fact` / `redundant` / `misplaced` / `vague` / `review-backlog`）。
其中 `review-backlog` 由程序算（纯日期算术），其余交给模型；`exception` 被删——我们的领域是层级，
跨层互斥是合法具体化，报出来全是噪声。

## 设置面板与入口

同一套「长期记忆 · 人工与整理」面板可从三处进入：

- **DSH 左侧栏「长期记忆」**（新增，默认开启）：`uiSidebarEntry: true` 时注册 `sidebar.panellist` 与 `main` 面板，点击侧栏图标直接打开完整面板。
- **DSH 设置页「长期记忆」**（新增，默认关闭）：`uiSettingsEntry: true` 时注册 `settings.section`，在设置导航里直接显示同一套面板，不跳转。
- **插件详情页行配置入口**（兜底，始终保留）：不受上面两个开关影响。路径：DSH 插件管理 → 已安装 → `dsh-tluo-memory` → 包含的组件 → 点击 `tluo-memory` 行（配置 tluo-memory）→ 页面下方显示面板；插件行内也会显示摘要。

两个开关都在「运行配置」的「面板入口」组里；保存经宿主 `configEditor` 重启本插件后，客户端在 4 秒内通过 `ui.entryState` 自动同步入口显隐（页面隐藏时暂停轮询，断网/桥暂不可用时保留上次状态），无需刷新页面。浏览器端入口是手写的 `client.js`（`dsh.client` / `exports["./client"]`），只 `require('react')`，不使用 iframe，也不另起服务器。面板通过同源 POST `/api/tluo-memory/rpc` 与宿主 `src/ui-bridge.js` 通信，宿主侧复用 `memoryManual` / `memoryPinned` / `memoryForget` / `memoryMaintenance` / `memoryMergeProposals` 等接口，路由在 `ctx.effect` 内注册并随插件卸载释放。

| 页签 | 可做的事 |
|---|---|
| 总览 | 记忆/候选/待审/人工/置顶/待审批合并/可自动清理/待处理举旗统计，最近整理、自动遗忘定时器、待处理举旗列表 |
| 人工记忆 | 列出并新建/编辑/删除 `origin='owner'` 人工记忆；删除是物理删除（等价 `memoryForget.forget`，有二次确认） |
| 置顶 | 新建/编辑/移除全局、工作区、会话级 pinned 文本（≤1000 字），可一键选取工作区路径 |
| 合并申请 | 查看系统提交的「系统记忆 + 人工记忆」合并申请、双方原文与理由；owner 可修改正文/摘要/备注后**批准**或**驳回**；历史只读 |
| 反馈观察 | 查看 `judged` 数量、有分数数量、按 kind 计数及最近观察记录（88 条开发期测试数据只作观察，不改判据） |
| 整理运行 | 选择会话 / 工作区 / 全库手动触发 S2（会真实调用模型，有二次确认），查看当前运行快照与最近 50 次运行 |
| 遗忘清理 | 查看到期可清理预览、立即执行一次自动遗忘巡检（二次确认）、查看无正文墓碑日志 |
| 运行配置 | 52 个配置项、7 组统一管理：三档模式（eco 节能 / default 默认 / enhance 增强）、S1 检测与审核/校验、S2 自动触发与节流、召回 A/B 预算与条数、反馈/遗忘保留期与巡检、面板入口（`uiSidebarEntry` / `uiSettingsEntry`）、逐项中文含义；修改后显示“未保存改动”，保存经宿主 `configEditor` 校验并写 profile，成功后宿主重启本插件使配置生效 |

面板中的人工记忆原文只能由 owner 在界面里编辑；整理 agent 的工具仍不能改原文、合并或拆分人工条。合并申请由整理工具 `memory_merge` 在检测到人工条参与时自动生成，或通过程序接口 `memoryMergeProposals.request` 生成；宿主不会伪造 owner 的批准。

## 人工记忆保护（owner 原文）

- 只有显式 `origin === 'owner'` 的是经 `memoryManual` 录入的人工记忆；`domain === 'owner'` 只表示“关于用户的全局领域”，不等于人工（旧版线上 7 条 `domain='owner'` 记录均无 `origin`，是 S2 从真实会话或整理会话提炼的 `derived` 记忆，不回填为 owner）。
- 整理 agent 与对话 agent、以及任何非 owner 调用，都不能修改人工记忆的**正文、摘要、关键词、领域/归属、指纹、来源**，也不能对它执行合并、拆分、归档、迁移或还原；store 层会抛 `owner manual memory ...` 错误阻断。
- 系统衍生的判断仍可写：打分（`salience` / `salienceNote`）、调档（`recall`）、调置信度、有效性、待复核/被质疑标记、确认或结清，以及生成整理结论（findings）。`manual.save` 以 `actor: 'owner'` 修改本人原文。`memory_update` 对人工记忆只允许派生字段。
- `splitMemory` 在 store 层仍让新条继承原 `origin`（`owner` / `derived`），防止未来经 owner 授权的拆分把人工来源洗成 `derived`。**系统记忆与人工记忆的合并不会直接执行**：`memory_merge` 发现 keep 或任一被合并条是 `origin='owner'` 时，不再改动任何记忆，而是写入一条 `mergeproposals`（状态 `pending`），返回 `{status:'owner-approval-required', proposalId}`；总览和「合并申请」页签会提示 owner。只有 owner 在设置面板点击批准（可先改合并正文/摘要）后，`mergeMemories` 才以 `actor:'owner'` 执行，结果保留 `origin='owner'`；驳回不改任何记忆。相关记忆已被另一申请处理时，其余 pending 申请自动标为 `rejected`。

## 试运行与后台维护

- **自动整理试运行**：需要在宿主 profile 的 `tluo-memory` 插件配置里显式写 `s2Enabled: true` 与 `s2AutoTriggers: true`；仓库默认仍是 `s2AutoTriggers: false`。打开后 `idle`（会话安静后）、`backlog`（pending 候选达阈值）、`timer`（每 7 天全量游标扫描）会自动运行并真实调用 LLM；事件循环每 5 分钟轮询 `backlog`/`timer`。建议试跑时在 profile 调大 `s2IdleDelayMs` / `s2IdleCooldownMs`、调小 `s2MaxSessionsPerRun`（含义见外部归档 `tluo-memory-docs/architecture.md`）。
- **每日自动遗忘巡检**：`s2ForgetSweepEnabled` 默认 `true`，`s2ForgetSweepIntervalMs` 默认 24 小时。它独立于 `s2AutoTriggers`，纯程序、不调 LLM；首次启动最多 15 秒后补扫一次，之后每 24 小时执行 `runAutoForget`，清到期的退场 `derived` 记忆。失败只 warn 并续排；`memoryForget.timerStatus()` 可查看调度与最近一次结果。只做 ⑧ 遗忘，不折叠 ⑥ 也不折算 ⑦。
- **宿主试运行配置（2026-12-18 已写入）**：`C:\Users\sby54\.dsh\profiles\desktop\cordis.patch.yml` 的 `tluo-memory` 已带完整 `config`（`s2AutoTriggers: true`、`s2IdleDelayMs: 300000`、`s2IdleCooldownMs: 7200000`、`s2MaxSessionsPerRun: 2` 等）；宿主重启后已加载 v8 / 13 表并自动执行过 backlog 检查。仓库默认仍保持 `s2AutoTriggers: false`。

审查是「先审后修」：`timer` / `manual` 两个低频入口先跑 `runScan`，诊断结论入库后，
连同库里所有 open 结论一起塞进提示词，交给整理 agent 逐条处理。`idle` / `backlog` 不扫——
它们每轮都触发，在那里扫全库等于把「低频批量」变成「高频全量」。

审查诊断（`scanned` / `batches` / `failed` / `route` / `error`）跟着 run 记录一起落盘，
`s2_status` 会显示「送审 N 条 / M 批」。**`scanned=0` 必须当成「根本没审」，不是「审了没毛病」**——
审查正常但无发现时，`scanned` 等于本次读过的记忆条数，`findings` 才可能为 0。

## 数据落在哪

十三张表，全部走 DSH 的 `storageDomain`（domain 名 `tluo_memory`，version 8，兼容 v1–v7）：

- `memories` —— 正式记忆（领域 / 置信度 / 有效性 / 指纹 / 版本 / 出处 seqRange / 举旗标记 / `origin`：`derived` 自动产出或 `owner` 人工填写的普通记忆）
- `candidates` —— 候选料（只存 `sessionId + seqRange` 指针与一行摘要，不存原文）
- `progress` —— 每会话的处理水位（`lastProcessedSeq` / `lastVerifiedTurn`）
- `findings` —— 存量检查报出来的问题
- `runs` —— 主流程每次运行的留痕
- `s2state` —— 主流程的游标与上次运行时间
- `bplans` —— 会话级 B 名单（`source` 为 `idle` 或 `model`，带 `ttlTurns`）
- `pins` —— owner 显式置顶的常驻记忆文本（`scope` 为 `global` / `workspace` / `session`；不是全部 owner 人工记忆）
- `feedback` —— 使用事实事件（`exposed` / `read` / `picked` 由程序记，`judged` 由 idle 记；默认保留 30 天）
- `feedbackstats` —— 过期 `feedback` 折叠出来的每条记忆终身汇总（永久保留；含正向/负向判定次数、正向积分、负向扣分、最低分）
- `reinforce` —— ⑦ 强化台账，按记忆记已折算的正向积分 / 负向扣分及上次变化（`positiveApplied` / `negativeApplied` / `lastDelta`…），保证每轮收尾只折算「终身累计 − 已应用」的差额，重复运行不重复改分
- `forgetlog` —— ⑧ 物理遗忘的墓碑审计：每次删除一行（`mode` 为 `auto` / `owner`、原因、原记忆的 domain/validity/recall 与清理计数），**不含正文、摘要或关键词**
- `mergeproposals` —— 系统记忆与人工记忆的合并申请（`keepId` / `mergeIds` / 建议的 `content` / `summary` / `reason` / `status` 为 `pending` / `approved` / `rejected` / 审批结果与 `resultMemoryId`）；批准前不改任何记忆

## 安装

```bash
plugin_manager action=install_bundle target="D:\\agent\\memory\\tluo-memory"
```

不要在插件包里写依赖安装步骤；宿主的 `plugin_manager` 负责接线。唯一的运行时依赖是 `zod`
（已在 `dependencies` 里，`npm install` 会装好）。

## 开发

```bash
# 单元测试：纯逻辑，不碰宿主（当前 113 条断言，含宿主桥、合并审批、配置元数据）
node test/unit.mjs

# 设置面板客户端交互测试（零依赖 React 桩 + 真实 client.js 在 VM 中运行，6 组）
node test/ui-client.mjs

# 以下三个需要 node >= 24（读多帧 zstd）+ 宿主包
$env:ELECTRON_RUN_AS_NODE=1
& "D:\software\DeepSeek Harness\DeepSeek Harness.exe" --import ./test/asar-loader.mjs test/e2e.mjs         # 离线重放真实会话日志
& "D:\software\DeepSeek Harness\DeepSeek Harness.exe" --import ./test/asar-loader.mjs test/plugin-smoke.mjs  # 插件装载冒烟
& "D:\software\DeepSeek Harness\DeepSeek Harness.exe" --import ./test/asar-loader.mjs test/s2-run.mjs       # 主流程全流程

# 三模式成本对比（不接模型，按物料估算 token）
& "D:\software\DeepSeek Harness\DeepSeek Harness.exe" --import ./test/asar-loader.mjs test/ab.mjs --dry --sessions 20
```

宿主包（`@deepseek-ai/*`）不在本仓库安装。`test/asar-loader.mjs` 用 ESM resolve hook
把它们解析到本地 DSH 安装的 `app.asar` 内，所以不需要复制 300MB。

## 设计上的几条硬约束

- **钩子绝不阻断主对话**：`agent/turn-stopping` 抛错会让整个轮次被标成 `error`，所以两个钩子内部全包 try/catch，失败只写日志并留一条 `skipped` 痕迹。
- **写入不吃轮级 signal**：`turn-stopping` 的 `signal` 属于那一轮，轮结束就 abort；存储写入必须独立，否则会半途而废。
- **判重靠指纹**：`fingerprintOf` 是「与语序无关的单字词袋 + sha1」，不是语义去重，只用来让召回侧同指纹取一条、让清洗有确定性键。
- **水位不靠轮号**：`turn` 在同一轮的多次 `turn-stopping` 里不变，去重必须用 `lastProcessedSeq`（会话日志的 seq）。
- **会话日志只读不写**：记忆落自己的 domain，绝不往会话里 append 新事件（DSH 会拒绝未知事件类型）。
- **①只能举旗不能判死**：`validity` 仍为 `valid`，只在召回行上多一个「被质疑」标记。判死归主流程。
- **主流程只归档自己造的会话**：会话 id 必须匹配 `tluo-memory-task-v1-<uuid4>`，别的会话一个都不碰。
- **LLM 调用要压推理档**：不压的话 1500 token 预算会被思考吃光、JSON 被截断（实测踩过）。
- **⑦ 只改 `salience`，不判死**：程序按反馈规则双向调 `salience` 并自动举旗；自动晋升只做 `unlisted→passive`；不自动降档、不动 `confidence`/`validity`、不归档/删除，降档与升 `active` 由 timer/backlog 复核，物理遗忘属 ⑧。
- **⑧ 物理删除很克制且不可恢复**：自动只清到期的退场 derived 记忆；`archivedAt` / owner 人工记忆永不自动删。`memory_forget` 工具仍只是逻辑退场（标 `invalid`），不直接删行；显式遗忘只走 owner 程序接口并要求 `confirm: true`。删除后同一 `id` 的迟到曝光/反馈/B 名单写入会被拒绝。
- **owner 人工原文不可被 agent 改写**：原文 / 摘要 / 关键词 / 归属只读，不能合并、拆分、归档或迁移；打分、举旗、复核等派生字段可写。人工-系统合并须面板申请并经 owner 批准。旧记录按 `origin` 缺省 `derived` 处理，不按 `domain='owner'` 猜来源。
- **轻量定时器只做遗忘**：独立 `forget-sweeper` 每日扫一次自动遗忘资格，不调模型；`s2AutoTriggers` 仍须显式开启，两者互不代替。
- **配置只经宿主 `configEditor` 写回**：面板自身不读写 profile YAML；保存走宿主校验与串行写入，普通字段在宿主重启插件后生效；桥只接受同源、已认证的 POST，并只暴露白名单字段/动作。
