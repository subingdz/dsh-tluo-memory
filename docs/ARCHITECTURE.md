# tluo-memory 架构

> 状态：设计已定稿，**S1 骨架已实现并通过测试**（见第 11 节）；S2 主流程、S3 召回/加强/遗忘未开始。
> 本文只写两类内容：**已经拍板的结论**，和**已经讨论过但还没拍板的问题**。
> 还没轮到的步骤不写进这两类，只看第 8.1 节的进度表。
> 函数名、事件名、字段名全部取自 DSH 源码（`D:\software\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`），未新造词。

![已定架构](assets/fig10-architecture.png)

---

## 0. 这个插件解决什么

给 DSH 一套记忆能力：把会话里发生过的事沉淀成**可被后续会话检索、核验、修正的条目**，并在下一次对话里按需把它们送回上下文。

已明确排除：

- **不跨进程**。只服务本机这一个 DSH 进程。
- **不记录状态变迁历史**。每条记忆只保留当前值。
- **不记录「极性」**。没有「正确 / 错误」标记，只有置信度与有效性。
- **不在写入时判重**。判重是主流程的活。

---

## 1. 记忆是什么

### 1.1 领域是一维枚举

| 值 | 含义 | domainKey | 本期启用 |
|---|---|---|---|
| `owner` | 用户本人 | 用户身份 | ✅ |
| `team` | 团队 | 团队标识 | ❌ |
| `project` | 工作区 / 项目 | 工作区 | ✅ |
| `agent` | 代理本身 | agent 标识 | ❌ |
| `task` | 任务 | `session.id` | ✅ |

一期只开 `owner`、`project`、`task`。枚举留着 `team`、`agent` 两个位置，不实现。

**`project` 承载项目级记忆，`task` 与它解耦**：`task` 的 `session.id` 只是**作用域标签**，不是"以后拿来匹配"的身份凭据。task 记忆默认只在本会话内可用，不做跨会话自动匹配。

会话之间若有继承关系，才允许迁移或查询原会话的 task 记忆。DSH 的继承有两种，**只有一种可查**：

| 机制 | 写不写 `parentSession` | 能否沿链上溯 |
|---|---|---|
| 子 agent 会话 | ✅ `childMetadata()` 显式写 `parentSession: parentHeader.id` | 能 |
| `session.fork()` | ❌ 不写 | 不能，只能靠 `isSeeded: true` 与 seed 内容反推 |

fork 出来的会话在日志里没有任何继承指针，链条是断的。

### 1.2 两个正交的轴

- **置信度 confidence**：数值，范围完全开放，不做区间限制。**但写入方分级**：① / ② 只能写两档「刚发生（不确定）」「好像正确」；范围完全开放只给主流程与对话 agent 的 `memory_write` 接口。
- **有效性 validity**：`有效` / `被质疑中` / `已失效` / `已过时`。

两者互不推导：高置信度的条目可以被判失效，低置信度的条目可以是有效的。

**置信度本身承担了"是不是初筛料"的表达**，不再额外加「来源入口」字段。

#### 1.2.1 谁能动 validity（用户裁定）

| 写者 | 能写什么 | 不能写什么 |
|---|---|---|
| ① `agent/pre-step` | 只能**举旗**：`questioned = true` + 记谁举的、为什么 | ❌ 不能把 `validity` 改成「已失效」/「已过时」 |
| ② `agent/turn-stopping` | 只能产出候选料，不碰记忆 | ❌ 完全不碰 `memories` 表 |
| ③ 审核 | 新记忆落库、`validity` 初值 | — |
| 主流程 ⑧ | 摘旗、判失效、判过时、合并、结清复核 | — |
| 对话 agent `memory_write` | 新增记忆（标 `needsReview`）；**完整维护通道**：举旗 / 判失效 / 判过时 / 标待复核 / 结清 | ❌ 不能物理删除，也不能清空 `provenance` |

「举旗」用四个独立字段表达，**不动 `validity`**：`questioned` / `questionedBy` / `questionedNote` / `questionedAt`。
被举旗的记忆**仍然是 `valid`、仍然被召回**，召回文本前面挂标签，由模型自己掂量：

```
[project:D:\agent\memory · 好像正确 · 被质疑] 本仓库默认分支是 dev
```

标签由 `Store.recallLine()` 统一渲染：领域、置信度档（确认正确 / 好像正确 / 刚发生 / 存疑）、`被质疑`、`已失效`、`已过时`、`待复核`。**标记必须进文本，不能只躺在字段里**——模型看到的就是这段字符串。

#### 1.2.2 对话 agent 的记忆接口（用户 2026-12-05 裁定）

`memory_write` 是给正常对话 agent 用的完整维护接口，不是只能新增。用 `action` 区分：

| `action` | 作用 | 落到的字段 | 返回 `status` |
|---|---|---|---|
| `create`（默认） | 新增一条记忆 | 新行，`needsReview = true` | `pending_review` |
| `question` | 举旗 | `questioned = true` + 四件套 | `questioned` |
| `invalidate` | 判定失效（被推翻、不再成立） | `validity = invalid` | `invalid` |
| `stale` | 判定过时（还成立但情况变了） | `validity = stale` | `stale` |
| `review` | 请求复核 | `needsReview = true` | `reviewing` |
| `settle` | 复核结清，可顺带调置信度 | `needsReview = false`，可选改 `confidence` | `settled` |

维护类动作一律要 `memoryId`、可用 `content` 写一句理由（进 `questionedNote`）；缺 `memoryId` 直接报错，**绝不静默退化成"新增"**。
`create` 且传了 `memoryId` 时按 `question` 处理（这是 S1 的旧行为，保留兼容）。

三个语义别混：**被质疑 ≠ 失效 ≠ 过时**。被质疑是"有人怀疑但没定性"，记忆照样可用；失效是"已经被推翻"；过时是"当年是对的，现在情况变了"。三者都改**不同的字段**，召回文本里也是三个不同的标签。

### 1.3 有效性的流转

![一条记忆的状态](assets/fig11-record-states.png)

```
写入 ──核验通过──▶ 有效 ──两写者不一致──▶ 被质疑中 ──复核判定为假──▶ 已失效 / 已过时
                    ▲                        │
                    └──── 复核确认可靠 ───────┘
                    │
                    └──清洗命中同源──▶ 打 merged_into 指向新条，本条退出召回
```

只保留当前值，不记状态变迁。`merged_into` 是唯一留在记录上的历史痕迹——它存在是为了崩溃后自愈，不是审计。

---

## 2. 记忆条目

存放在 `ctx.storageDomain` 的**一个 domain**（名 `tluo-memory`），表 `memories`，`key = 记忆 id`。

| 字段 | 说明 |
|---|---|
| `id` | 记忆 id |
| `domain` | 领域枚举，见 1.1 |
| `domainKey` | 作用域：`owner` = 用户；`project` = 工作区；`task` = `session.id`（仅作标签） |
| `content` | 记忆正文。**抽取后的事实，不是原话** |
| `confidence` | 置信度，数值。① / ② 只能写两档：`刚发生`、`好像正确`；主流程与 `memory_write` 可写任意值 |
| `validity` | 有效性，见 1.2 |
| `fingerprint` | 归一化指纹：去标点 → 统一大小写 → 中文分词 → 排序 → 哈希。**写入时算一次** |
| `version` | 自增整数，CAS 用。**不用时间戳**——毫秒精度不够，且系统时钟可回拨 |
| `provenance` | 来源：`sessionId` + `seq` + 原句引用，可点回原对话 |
| `merged_into` | 清洗痕迹，指向合并后的新条目。未合并为空 |
| `questioned` | 被质疑标记，**独立于 `validity`**。只有 ① / `memory_write` / 主流程能举旗，见 1.2.1 |
| `questionedBy` | 谁举的旗（如 `verify:invalid`） |
| `questionedNote` | 举旗理由，一句话 |
| `questionedAt` | 举旗时间 |
| `embedding` | **字段留，本期不实现**：始终为 `null`。留它是为了避免将来加向量召回时改表结构——`storageDomain` 的 KV 表没有二级索引，加字段就是一次全量迁移 |

`embedding` 只留占位，不写值、不读、不影响任何现有逻辑。什么时候填：真到了十万级规模、全表扫开始变慢的时候。那时回填是一次性批量写，旧的 `null` 记录按需懒填即可。

选 `storageDomain` 而不是自建 SQLite：它是 DSH 官方持久化路径，**每个 domain 只有一条写入链**（见 4.2），并且符合插件规范「keep plugin-owned data in a storage service found through inspection」。

### 2.1 候选料条目（另一张表）

同一个 domain 里第二张表 `candidates`，`key = 候选 id`。**只存指针，不存原文。**

| 字段 | 说明 |
|---|---|
| `id` | 候选 id |
| `sessionId` + `seqRange` | 指向原始日志的 `[start, end]`。要看细节回日志读，不在这里存副本 |
| `topic` | 这段在谈什么 |
| `summary` | 一行事实，② 抽出来的 |
| `rationale` | ② 当时凭什么认为将来会再用到 |
| `signals` | 信号标记数组（`code-change` / `failure` / …） |
| `stage` | `pending` / `audited` / `rejected` / `skipped`。**只由 ③ 写**，表达审核结论 |
| `skipReason` | 仅 `skipped` 时有值：`R1` / `R2` / `R3-no-route` / `R3-failed:<原因>` / `skip:<模型给的理由>` / `audit:reject` |
| `auditResult` | ③ 的结论：七个动作中的哪一个 + 结果说明 |
| `verifyVerdict` | ① 的复核结论：`likely` / `stale` / `invalid` / `keep`。**与 `stage` 分开存**——两个环节各管一件事，不互相覆盖 |
| `verifyNote` | ① 复核的一句话理由 |
| `createdAt` | 写入时间 |

**候选料审完不删**——留痕，用于回答"这条记忆从哪来、当初怎么判的、为什么放行"。单条只有几百字节（纯指针 + 蒸馏文本）。

---

## 3. 五个产出入口

八步生命周期里的 ① 与 ② 分别由下面的入口实现。

| 生命周期步骤 | 由哪个入口实现 |
|---|---|
| ① 产生 | `agent/pre-step`（`step === 1`）、`memory_write` 工具 |
| ② 写入判定 | `agent/turn-stopping` |
| 后段（核验 / 清洗 / 调整） | 全局单例主流程 |

**①② 都是每轮各 1 次，不是每次对话 1 次。** 一次对话 = 一轮（用户问一次 + 回复一次），所以①触发 1 次、②触发 1 次。一个会话有 N 轮就有 N 次。实测本机 992 轮 → 各 992 次。唯一例外：一轮中途 `steer()` 塞了新消息，轮不收尾，② 会再次进入。

### 3.0 ①② 的时序分工：② 产料，① 复核

两者处理的是同一批料的两个时刻，形成一条流水线：

| | 何时 | 处理哪一轮 | 做什么 |
|---|---|---|---|
| **②** `agent/turn-stopping` | 本轮收尾前 | **本轮** | 只产出原料，一律标「刚发生」 |
| **①** `agent/pre-step`（`step === 1`） | 下一轮开始时 | **上一轮** | 拿本轮用户消息当反馈，复核上一轮的原料：升级为「好像正确」/ 打回「过时 · 无效」/ 纠正内容 |

**为什么这样切**：② 在收轮时看不到用户的下一条消息，只能标「刚发生」——它没有验收依据。① 在下一轮开头，手里正好有用户对上一轮的回应，这才是升级或打回的唯一凭据。一条原料经过两次判断，第二次带真实反馈。

#### ① 的输入取料顺序

| 优先 | 喂什么 | 何时用 |
|---|---|---|
| **A** | 上一轮 ② 产出的原料（带 `seq` 区间）+ 本轮用户消息 | 默认。约 200 tokens |
| **B** | 重读上一轮原文（人类消息 + 助手正文）再判 | 原料缺失时兜底（上个版本插件没跑、② 失败、跨版本升级）。约 700 tokens |

A 便宜是因为原料已经带 `seq` 区间，需要细节时可回原会话取，不必整段塞进判定。

**两个入口都需要 LLM，不做纯规则。** 规则只能做辅助：「过时 / 无效」这类可以靠确定性比对（后续事实出现、来源被删改）先标一遍，但「升级为好像正确」是判断，规则做不了。

#### 三个必须处理的边界

1. **会话最后一轮的原料永远等不到 ①。** ① 靠「下一轮开始」触发，最后一轮没有下一轮 —— 只有 ② 的「刚发生」标记。这部分由主流程扫描时补复核。
2. **用户新消息不一定是反馈。** 用户可能直接换话题。① 必须先判「这条消息是在回应上一轮，还是开了新话题」，是回应才拿来做升级/降级。这句判断本身要花 token。
3. **② 的物料比 ① 宽。** ② 要看本轮全部步的产出才能抽料；① 只读 ② 的产物。

#### 成本

已定三种输入口径，**具体数字与取舍见 8.2「三种输入口径」表**。摘要：

| 模式 | ① 的输入 | 998 轮总量 | 相对默认 |
|---|---|---|---|
| 节能 | 加强版粗筛料 | 238 万 | −37% |
| 默认 | 干净视图 | 378 万 | 基准 |
| 增强 | 整轮原文 | 1,738 万 | +360% |

一句话：**贵在「① 喂整轮」，不在「多一次调用」**。整轮是干净视图的 14.1 倍单价，② 那一侧三种模式几乎一样。

被砍掉的是工具结果（占整轮 40.67%）与推理块（30.33%），这两项合计 71%——也就是「过程」。三种模式的全部差别，就是对过程保留到什么程度：加强版粗筛料压缩后留下、整轮原样保留、干净视图直接不要。

### 3.0.1 产出分两层：广而粗 与 小而精

**主流程也做 add**。两层产出并存，职责不同：

| | 谁产出 | 特征 | 输入量 | 去向 |
|---|---|---|---|---|
| **广而粗** | ① ② ③ | 量大、判据宽、宁多勿漏、带置信度「刚发生 / 好像正确 / 待复核」 | 每会话每轮都过一遍 | 候选池 |
| **小而精** | 主流程 | 跨会话跨轮次比对后新增、核验、清洗、调整领域与有效性 | 只在扫描时 | 直接进记忆库 |

判据宽是有意的设计，不是妥协：**写入时的判据本质是预测「未来是否可复用」，而这件事 LLM 做得很差**。调研里唯一系统检验写入阈值的是 [arXiv:2610.07100](https://arxiv.org/abs/2610.07100)：保留决策应按语义类别条件化设阈值——4715 条候选里「价值 / 信念」类只有 77.9% 有来源支撑，其他类 96.2%。

主流做法也是宽进 + 事后治理：mem0 是 `ADD-only`（只增不改）、MemoryOS 全写靠 heat 事后淘汰、Claude Code 由主 agent 自主决定。判「写不写」的三家——Hindsight（专用 0.8B `hs-decide-1-flash`）、[Dual-Layer 记忆](https://arxiv.org/abs/2608.22215)（1.7B/8B 三分类 `non-write / write-new / write-update`）、[Gated-Memory Routing](https://arxiv.org/abs/2609.00237)（训一个 write gate）——**没有一家用主模型判「写不写」**。

既然本插件复用 DSH 的 LLM 配置、大概率跑在主力模型上，**写的时候只能给粗条件**：输出空间必须小（话题 + 是否入池 + 一行理由），不能让主力模型在每一轮上都做一次细粒度价值判断。

这里有一处张力，需要说清楚：

- **粗条件写**省的是**每轮的即时成本**——不把细判断压进同步调用，调用便宜、失败面小。
- 但它**换来更多候选料**，事后治理的量确实变大。

两者不是同一个账。省下来的是一次次同步调用，付出去的是主流程的批量处理。**批量处理一次能吃掉很多条候选，单条摊薄后便宜得多**；而每轮判细，是每条候选都付一次主力模型的钱。所以总账仍然划算，但前提是**主流程真的批量化**，而不是一条一条处理。这条如果没做到，粗条件写就只是把成本推迟到后面。

### 3.1 会话侧 · 实时入口（每会话一组，N 工作区 × M 会话 = N×M 组）

| 入口 | 事件模式 | 触发条件 | 职责 |
|---|---|---|---|
| `agent/pre-step` | waterfall | `payload.step === 1`（**每轮一次**，不是每次对话一次） | **① 复核上一轮**：取 A（上一轮 ② 的料 + 本轮用户消息），无料则取 B（重读原文）；调 LLM 初筛，升级 / 打回 / 纠正 |
| `agent/turn-stopping` | serial | 正常收轮（**每轮一次**） | **② 产料**：只产出本轮原料，一律标「刚发生」 |
| `memory_write` 工具 | 工具调用 | 模型自主决定 | LLM 自主记忆 |

**两处都要 LLM，不做纯规则。** 规则只做辅助：「过时 / 无效」里有一部分能靠确定性比对（后续事实已出现、来源被删改）先标一遍；但「升级为好像正确」是判断，规则做不了。① 没有上一轮原料时（上个版本没跑、② 失败、跨版本升级）退回 B 口径重读原文，这一路也是 LLM 判。

**两个钩子按「上一轮 / 本轮」分工，用 seq 水位去重**：每条会话存一个 `lastProcessedSeq`，判定前先比它。**不能用 `turn` 号去重**——`turn` 变量在 while 外固定，`turn-stopping` 里若 `steer()` 塞了新消息就不收轮、再跑一步，同一个 `turn` 会第二次进入 `turn-stopping`。

**`agent/pre-step` 只在该轮第一步触发**：每轮开始 `phase.step` 重置为 0，第一步 `payload.step` 恒为 1。它是**每 step** 派发的钩子，所以必须自带 `step === 1` 判断。同步等待，返回的 `messages` 替换进入该步的内容。

**`agent/turn-stopping` 是收轮边界**：`await` 之后才提交 `turn/end`，慢监听器直接推迟收尾。它只检查 `nextStep` 队列是否为空——"还有活没干完"时不触发；"下一轮用户消息已排队"时照样触发、照样等。

**它只覆盖正常收轮。** 源码里 `await this.dispatch.serial('agent/turn-stopping', …)` 位于 `this.step(...)` 之后、`turn/end` 之前；一旦 `step()` 抛错或触发 abort，控制流直接跳到外层 `catch` 设置 `turnEnds = { kind: 'error' | 'aborted' }`，**不会回到那个 `if`**。实测本机 48 个会话共 992 轮：异常 70 轮（**7.1%**），其中 **66 轮（94.3%）后面还有同会话的下一轮**，只有 4 轮（5.7%）是会话最后一轮 —— 所以这一段的料几乎都能被下一次 `step === 1` 顺带捞回来，主流程只需兜最后那一小撮。

官方已有监听器：`dsh-workspace-changes` 在 `agent/turn-stopping` 里 `await recorders.get(agent.session)?.stopping(turn)`，把自己排进一条内部 `chain` 队列做 git 快照。**它会在收轮前做真实 I/O**，所以"这里不能做耗时活"不是硬规则，只是需要自己排进队列别阻塞。

**`memory_write` 工具**：模型自己决定记什么。置信度范围完全开放，写入一律标「待复核」，由主流程处理。

### 3.2 全局出口 · 主流程（全局只有一个）

三个后段入口（注入式 / 后台式 / 旁挂式）收敛成**一个全局单例主流程**，串行处理「工作区 → 会话」。

```js
ctx.agents.create({
  sessionId: `tluo-memory-task-v1-${randomUUID()}`,
  meta: { origin: 'subagent' },
  agentOptions,
  setup,            // 不挂 preset 就是空壳 agent，见下
  signal,
})
```

| 项 | 做法 |
|---|---|
| 可见性 | `meta.origin: 'subagent'` 让客户端列表不渲染它——`sessionVisible()` 第一行就 `return false` |
| 收尾 | `await operation(agent)` → `await handle.dispose()` → `workspaceRegistry.archiveSession(id)` |
| 为什么必须归档 | 不归档就留在会话列表里。但归档必须等它跑完：`ArchivedSessionGate` 会沿 `parentSession` 链查祖先，已归档的会话不再接受新步骤 |
| 调度 | 插件内**一条 Promise 链**，新任务挂链尾。全局只有一个，串行处理工作区 → 会话 |
| 跳过条件 | 活会话比 `session.seq`；历史会话比 `sessionPersistence.stat(id).revision`。**相等 = 一个字节都不读** |
| preset | `ctx.agents.create()` **不会自动挂 preset**。要自己 `await presets.mount(agentCtx, resolvedId)`，否则只有宿主共享的 loop，无人格无工具 |

**为什么造 agent 而不是纯 `ctx.llm.stream()`**：要工具循环。造 agent 拿到的是 DSH 完整的 loop（工具、历史、中止、状态），不用手写循环。代价是它会作为真会话落盘——用 `origin: 'subagent'` 隐藏 + 跑完归档来消除。

**为什么不用 `runMaintenance`**：它必须借某个 agent 的活动槽。主流程改成全局单例后不隶属任何 agent，借不到槽。

---

## 4. 三条既定机制

### 4.1 A · 归一化指纹

写入时算一次归一化指纹存进字段。**它不是去重**——两条照写。它做三件事：

1. 让**召回**能识别同源：同 `fingerprint` 的条目只取 `version` 最高的一条进上下文。
2. 让**清洗**用确定性的键找候选，比语义相似度便宜且可测。
3. 让**新增撞同源**时有确定判据，而不是靠向量距离猜。

### 4.2 B · 冲突桶（唯一的一道锁）

`ctx.storageDomain` 的每个 domain **只有一条写入链**：`put` / `delete` / `deleteMany` / `update` / `global.set` 全部在其上排队，`update` 的变换在链上独占槽位。源码原文：

> 每个领域一条写入链。`put`、`delete`、`deleteMany`、`update` 与 `global.set` 都在其上排队；`update` 的变换在链上自己的槽位运行，因此并发更新绝不会交错。

**CAS 必须写在 `update` 的变换内部**，在外面比对再写仍有窗口：

```js
const next = await memories.update(id, current => {
  if (current.version !== expectedVersion) throw new StaleWriteError(id)
  return { ...merged, version: current.version + 1 }
})
```

粒度是 domain，所以**变换里不能有 I/O、不能调模型**。

### 4.3 C · 中间态 + 可恢复

跨多条 key 的合并**没有事务可用**（DSH 无跨表事务）。所以：

```
先写新条目 → 再逐条标 merged_into → 最后删除
```

任何一步崩了，下次扫描按 `merged_into` 回滚。**不需要锁**。

---

## 5. 并发

### 5.1 结论

**冲突面只有一处：同一条记忆 id 被两个写者同时写。**

其余「同时跑」（多会话同时触发 / 主流程与主对话 / 跨工作区）不构成原子性冲突，只带来两个非正确性代价：**排队延迟**（同一 domain 一条写入链）与 **token 翻倍**（两个会话各调一次 LLM）。

### 5.2 一次写入撞上并发时的裁决

| 情形 | 裁决 |
|---|---|
| 同一 id · 同一操作 · 值相同 | 归一：写一次，`version + 1` |
| 同一 id · 同一操作 · 值不同 | **不 last-write-wins**。两个值都留在 `provenance` 里，`validity` 标「被质疑中」，交主流程复核 |
| 同一 id · 不同字段 | 正交，直接合并写。改置信度与标失效不冲突 |
| 新增撞同 `fingerprint` | 两条都写，其中一条标 `duplicate_of`，主流程合并 |

### 5.3 三条写入规则

1. **写入不判重**。重复就都写。去重与标记是主流程的活——写的时候判重，等于把「未来是否可复用」的长期判断压进一次同步调用。
2. **`version` 只增不减**。所有写都带期望 version，CAS 在 `KvTable.update` 的 fn 内部做。失败的一方不重试，按 5.2 的表裁决。
3. **状态变迁不记录**。只保留当前值。`merged_into` 是唯一留在记录上的历史痕迹，为了崩溃后自愈，不是审计。

### 5.4 死锁禁区（DSH 源码与官方 practices 明令）

| 禁止 | 原因 |
|---|---|
| 在 `agent/created` 里 `await agent.whenIdle()` | 会自己等自己。官方原文："listeners must not await agent.whenIdle() or their own owner's disposal" |
| 在 agent 正 running 时 `runMaintenance` | 抛 `already has active work` |
| 在 `agent/pre-step` 里再 `await ctx.sessions.flush()` | `dsh-session-checkpoint-policy` 已在 pre-step flush，叠加会放大每一步等待 |
| 轮询 `agent/status` | 官方原文："Do not poll agent/status. whenIdle() does not mean one follow-up finished" |
| 用新的 `type` 追加会话事件 | 官方原文："Do not append session events with a new type" |

`agent/turn-stopping` 里做耗时活**不在禁区**，但要自己排队：官方 `dsh-workspace-changes` 就是这么干的（内部一条 `chain`）。

---

## 6. 召回机制清单（只是记录 DSH 有这三种，**未讨论、未选择**）

第 ⑤ 格还没开始。这里只把 DSH 提供的三种注入机制列出来备查，不代表已经选了哪一种，也不代表已经定了各自的内容：

| 机制 | DSH 里是什么 | 性质 |
|---|---|---|
| `ctx.systemPrompt.section()` | 提示词段落 | 压缩免疫，容量最贵 |
| `agent/pre-step` 返回 `messages` | 追加消息，带 `source.kind` | KV-cache 友好，但会被 `compaction` 吃掉 |
| 注册工具 | 如 `memory_search` | 不查不花钱，但模型得知道有这个工具 |

---

## 7. 技术底座（全部取自 DSH）

| 能力 | 用的是什么 |
|---|---|
| 持久化 | `ctx.storageDomain`（一个 domain，`KvTable`，单写入链） |
| 实时钩子 | `agent/pre-step`（waterfall）、`agent/turn-stopping`（serial） |
| 工具 | `ctx.tools` + `ctx.tools.guard()`（guard 是同步的） |
| 主流程 | `ctx.agents.create()` + `ctx.llm.stream()` |
| 会话读取 | `ctx.sessions`（活会话）/ `ctx.sessionPersistence`（含历史） |
| 增量判据 | `session.seq` / `stat(id).revision` |
| 工作区 | `ctx.workspaceRegistry`（`archiveSession()`） |

### 7.1 两套会话 API 的区别（决定采集口径）

| | `ctx.sessions.list()` / `get()` | `ctx.sessionPersistence.list()` / `open(id,'read')` |
|---|---|---|
| 范围 | 只含当前活着的 | 全量已落盘的，含已关闭的 |
| 能读 | `snapshotEvents()` 原始日志、`deriveMessages()` 模型实际所见、`surface` | 只有原始 `SessionEvent[]`，**无 surface、无 compaction 投影** |

**采集记忆必须用原始事件**：`deriveMessages()` 已被 `compaction` replace 掉，吃掉的部分永远采不到。

**绝不能对活跃会话开写句柄**——写句柄在 `JsonlWriter` 手里，被占直接抛 `SessionAlreadyOwnedError`。

---

## 8. 进度与未决

### 8.1 讨论进度（逐格过八步）

| 步骤 | 状态 |
|---|---|
| ① 产生 | **已定 + 已实现**。入口、主流程形态、取料 A/B 已定（8.2）；会话侧 `agent/pre-step`(step===1) 已跑通。 |
| ② 写入判定 | **已定 + 已实现**。判定规格见 8.3；`agent/turn-stopping` 已跑通。 |
| ③ 审核 | **已定 + 最小实现**。规格见 8.4；当前只实现了「通过 / 拒绝」两动作，7 动作与 6 类 finding 待 S2。 |
| ④ 存储 | **已定 + 已实现**（`storageDomain` 三表）。 |
| ⑤ 召回 | 未开始。**四个岔路未选**（全表扫 / 倒排表 / 指纹精确匹配 / 向量）。 |
| ⑥ 使用与反馈 | 未开始。 |
| ⑦ 加强 | 未开始。 |
| ⑧ 遗忘 | 未开始。 |

**代码进度**：**S1 已落地、已装机、已在真实运行态跑出记忆**（见第 11 节）。已实现：三张表、② 产料（三模式）、③ 最小审核、① 复核 + 举旗、`memory_write` 完整维护通道（create / question / invalidate / stale / review / settle）、子会话过滤、A/B 成本脚本。
**未实现**：主流程单例 agent（S2）、③ 的其余 5 个动作与 6 类 finding、⑤ 召回、⑦⑧。

### 8.2 ①② 分工的已定结论

**② 只产料**：收轮前把本轮原料抽出来，一律标「刚发生」。它看不到用户的下一条消息，没有验收依据，所以不做升级。

**① 复核**：下一轮第一步，拿本轮用户消息当反馈，把上一轮 ② 的原料升级为「好像正确」/ 打回「过时 · 无效」/ 纠正内容。

**两处都要 LLM，不做纯规则。** 规则只做辅助：「过时 / 无效」里有一部分能靠确定性比对（后续事实已出现、来源被删改）先标一遍；但「升级」是判断，规则做不了。

**① 的取料顺序**：

| 优先 | 喂什么 | 何时用 |
|---|---|---|
| **A** | 上一轮 ② 产出的原料（带 `seq` 区间）+ 本轮用户消息 | 默认，约 200 tok |
| **B** | 重读上一轮原文再判 | 原料缺失时兜底（上个版本没跑、② 失败、跨版本升级），约 700 tok |

**判定分两层**：①② 做「门槛判定」（这轮值不值得进候选池），主流程做「价值判定」（值不值得成为记忆、什么结构 / 领域 / 置信度）。门槛判据宽是有意的——写入判据本质是预测「未来是否可复用」，LLM 做得很差。

**判定输入**：派生的干净视图，不是整轮原文。

| 取 | 不取 |
|---|---|
| 人类消息（`source.kind === 'user'`） | 工具结果正文（占整轮物料 40.67%） |
| 助手正文 | 推理块（占 30.33%，且占助手自身输出 92.7%） |
| 工具调用的**名字序列** | 工具调用参数（占 22.46%，`write` 的参数就是文件本体） |
| 报错 / 失败类工具结果的前 N 行 | |

实测差异：纯文本（人类 + 助手正文）每轮 `p50 = 1442`、`p90 = 3432` 字符；整轮全物料每轮 `p50 = 19734`、`p90 = 108026` 字符。**差一个数量级（13.7×）。**

注意区分两件事：

- **② 的产出**永远是蒸馏过的候选料（一条 = 摘要 + 话题 + 来源指针），**不是原文拷贝**。这一点没有争议。
- 有争议的是 **② 的输入**：喂整轮原文，还是喂派生干净视图。前者 13.7 倍大，但能看见「怎么做的、试了什么、在哪失败」；后者只剩「用户要什么 + 最后给了什么」。

被砍掉的 71%（工具结果 40.67% + 推理块 30.33%）正是「过程」。要哪一种取决于记忆将来要回答什么问题：
- 只回答「这个项目定过什么」——最后那句总结就够。
- 要回答「上次那个 peerDeps 不匹配是怎么发现的」——答案在工具结果里，最后那句总结里没有。

**产出单位**：**一轮多条候选，按话题切**。一条候选 = `sessionId` + `seq` 区间 + 话题标签 + 一行摘要 + 判定理由。

**`seq` 是什么**：DSH 会话日志的全局自增序号。`Session` 每 `append` 一条事件，`seq` 加一。它不是轮号、不是步号——一条消息、一次工具调用、一次工具结果，各自占一个 `seq`。

实测一个 10 步的轮，事件 `seq` 从 9 到 163：

```
  9 turn/start
 13 user/message        src=user   "我想创建一个给dsh使用的记忆插件…"
 23 assistant/message   blocks=["reasoning","tool-call","tool-call"] step=1
 25 tool/result         4591ch
 32 assistant/message   blocks=["reasoning","text","tool-call"…] step=2
 37 tool/result         47488ch
 ...
163 turn/end
```

一轮 155 个事件、跨 155 个 `seq`。**「`seq` 区间」= `[9, 163]` 这一对边界**，它唯一地钉死了这一段会话日志。

**为什么候选要带它**：候选只存一行摘要，原文还在会话日志里。带 `[9, 163]` 之后，① 复核时如果觉得摘要太粗，可以按这个区间回日志取原文，不必重读整轮、也不必猜「说的是哪一段」。这是「指针」而不是「拷贝」——带上它几乎不增加 token，但保留了追溯能力。

**触发时点**：`agent/pre-step` 的 `payload.step === 1` 与 `agent/turn-stopping`，**每轮各一次**。

> 注意：这里的「一次」是**每轮一次**，不是「每次对话一次」。一次对话 = 一轮 = ① 1 次 + ② 1 次。一个会话有 N 轮就有 N 次。实测本会话 754 个 step / 35 轮：`agent/pre-step` 派发 754 次，加 `step === 1` 过滤后仍是 **35 次**。

**去重**：同一个 `turn` 只判一次，**用 seq 水位去重**（每条会话存一个 `lastProcessedSeq`），而不是用 `turn` 号。原因：`turn` 变量在 while 外固定，`turn-stopping` 里若 `steer()` 塞了新消息就不收轮、再跑一步，**同一个 turn 会第二次进入 `turn-stopping`**。

**三种输入口径（已定，开发验证后按效果保留）**：

| 模式 | ② 的输入 | ① 的输入 | 每轮调用 | 998 轮总量 | 相对默认 |
|---|---|---|---|---|---|
| **节能** | 程序粗筛（不调 LLM） | 加强版粗筛料：干净视图 + 报错全文 + 参数前 800 字 + 结果前 2,000 字 | 1 | **238 万** | **−37%** |
| **默认** | 干净视图（LLM） | 干净视图（LLM） | 2 | **378 万** | 基准 |
| **增强** | 干净视图（LLM） | 整轮原文（LLM） | 2 | **1,738 万** | **+360%** |

口径：system 600 tok/次、输出 250 tok/次、CJK 0.62 / 其他 0.27 字符→token；样本 48 会话 × 998 轮。

实测每轮 payload 均值：干净视图 **1,043 tok**；加强版粗筛料 **1,539 tok**；整轮原文 **14,670 tok**（= 干净视图的 14.1 倍）。整轮 token 分布 p50 = 5,796 / p75 = 14,158 / p90 = 31,935 / p99 = 146,516 / max = 276,918。

**关键点：贵在“整轮”，不在“多一次调用”。**
- 节能模式只有 1 次调用，但 ① 吃的是压缩后的料，所以反而最便宜。
- 增强模式比默认贵 4.6 倍，差的全在「① 喂整轮」那 14 倍单价上——② 那一侧两边几乎一样。
- 若将来 ① 必须吃整轮，单轮截断是唯一能压回来的手段：截 2,000 tok → 258 万（−32%，但 74% 的轮被截）；截 4,000 tok → 391 万（+3%，60% 被截）。

**取舍的实质**：干净视图砍掉工具结果（40.67%）、推理块（30.33%）、工具参数（22.46%），也就是「过程」——怎么试、在哪报错、怎么发现的。加强版粗筛料是把过程「压缩后留下」（报错原文、参数片段、结果片段都在），整轮则是原样保留。**三种模式对过程保留的程度不同，这就是它们的全部差别。**

开发验证阶段核对：同一批会话跑三种口径，比「主流程清洗后进库的记忆条数 / 召回命中率 / 误记率」，再决定保留哪几种。

**三个必须处理的边界**：

1. **会话最后一轮的原料永远等不到 ①**（没有下一轮），只有 ② 的「刚发生」。由主流程补复核。所以主流程要兜的不止异常轮，还有每个会话的正常最后一轮。
2. **用户新消息不一定是反馈**（可能直接换话题）。① 必须先判「是在回应上一轮还是开新话题」，这句判断本身花 token。
3. **异常 / 中断轮次**：② 只覆盖正常收轮（`completed`），不覆盖 `error` / `aborted` / `max-tokens`。实测 992 轮里 70 轮异常（7.1%），其中 66 轮（94.3%）后面还有同会话的下一轮，只有 4 轮（5.7%）是会话最后一轮 —— 这一段的料几乎都能被下一次 `step === 1` 顺带捞回来，主流程只需兜最后那一小撮。

**其他项目怎么判的**（12 家，全部读过源码或文档）：

| 项目 | 判不判「写不写」 | 用什么判 | 判定时机 |
|---|---|---|---|
| mem0 | 判，但只增不改 | 单次 LLM + `md5` 去重 | `add()` 内 |
| Graphiti / Zep | 判新事实与旧事实冲突 | 多次 LLM + bi-temporal | `add_episode()` 内 |
| A-MEM | 不判 | — | — |
| MemoryOS | 不判，全写 | heat 分数事后淘汰 | 后台 |
| Memobase | 判，profile 槽位制 | LLM + 程序 + schema 白名单 | buffer 内异步 |
| Claude Code | 主 agent 自己决定 | 模型自己在热路径 | 边聊边写 |
| Codex | 判 | 两阶段 LLM（提取 → 校验） | idle ≥ 6h + 下次启动回扫 |
| Gemini CLI | 判 | 后台 LLM + **人工 inbox 审批** | idle ≥ 3h |
| mnemon | 判 | idle-review 子 agent | idle 30s |
| dsh-meow | 判 | dream 轮 + 14 条逐条核查清单 | 空窗三轮 |
| dsh-plastic | **只治理存量，不管写入** | 语义体检 LLM + 6 类 finding | 后台 |
| Hindsight | 判 | **专用 0.8B 小模型 `hs-decide-1-flash`** | `retain` 内 |

**三条结论**：

1. **主流是「无条件写、事后治理」**。因为「值得记」本质是预测未来可复用性，判不准就不如都留着靠淘汰。
2. **判「写不写」的三家全用便宜手段**：Hindsight 0.8B、[Dual-Layer](https://arxiv.org/abs/2608.22215) 1.7B/8B 三分类（`non-write` / `write-new` / `write-update`）、[Gated-Memory Routing](https://arxiv.org/abs/2609.00237) 训一个 write gate。**没有一家用主模型判「写不写」**——本插件复用 DSH 的 LLM 配置只能用主模型，所以判据必须宽，不能细。
3. **判「该不该失效」反而值得判**：Graphiti 的 `invalid_at`、meow 的「有没有后继事实才归档」、plastic 的 6 类 finding。这部分交主流程。

**实现要点**：

1. **门槛用程序规则，判「这轮在干什么」才用 LLM。** 不要在门槛上消耗模型。
2. **不能拿消息长度当判据。** 实测 976 条人类消息里 **47.4% 短于 30 字符**，但抽样看它们是「开始吧」「认可，你继续吧」「1. 同意。2. 那就保留吧。3. 可以」——**这些恰是最高价值的决策**。真正的寒暄只占 5.0%。
3. **失败绝不阻断主对话。** `turn-stopping` 抛错会走外层 `catch`，把这一轮标成 `error`——**插件的 bug 会污染用户的对话历史**。
4. **写存储那一步不能吃 `signal`。** `turn-stopping` 拿到的 `signal` 是这一轮的 abort 信号，用户按 Esc 会连带掐掉正在写的记忆。
5. **判定要留理由。** `memory_write` 写入一律标「待复核」，主流程复核时必须知道 ② 当时凭什么放了它，否则是盲审。
6. **去重不在 ② 做。** 在召回侧（同 `fingerprint` 取 `version` 最高）与主流程（标 `duplicate_of` 后合并）做。
7. **跨会话别在 ② 做。** ② 只知道当前这一轮。
8. **不能在 `agent/pre-step` 里另起判定。** 它是 per-step 派发（本会话 754 次）。判定必须加 `step === 1` 过滤。
9. **判定逻辑要能关。** 出问题时不卸载插件也能停。

### 8.3 ② 判定规格（已定，可直接照写）

#### 8.3.1 三层分工

| 层 | 谁做 | 做什么 | 判错代价 |
|---|---|---|---|
| 硬跳过 | 程序 | 这一轮**一定**没料 | 永久丢掉一轮原料 |
| 打信号 | 程序 | 给料打标记，不拦截 | 无（只是标注） |
| 内容判定 | LLM | 这一轮在谈什么、值不值得进候选池 | 脏料进库，主流程可清 |

原则：**程序只做「零风险才跳」的硬跳过，其余全部交给 LLM。** 不做"程序先筛掉一部分再给 LLM"——实测那类结构规则通过率 95.7%，筛不掉东西（见 8.4）。

#### 8.3.2 跳过规则（用户裁定后：R1 全模式保留，R2 只属于节能模式）

| 规则 | 归属 | 判据 | 命中场景 |
|---|---|---|---|
| R1 无新事件 | **所有模式** | `block.endSeq <= lastProcessedSeq` | 重复触发、steer 造成的二次进入 |
| R2 空轮 | **仅节能模式** | 整轮干净视图一个字都拼不出来（`isEmptyTurn`） | 打开就被中断的空壳轮 |

R1 是**防重复水位**，不是内容判断，任何模式都必须先过它，否则同一轮会被重复产料。
R2 是**判内容的省钱捷径**，只属节能模式——默认 / 增强模式一律交模型判（用户裁定：粗筛交给 LLM，程序不要替它筛）。

`isEmptyTurn(block)` 的定义就是 `buildClean(block).length === 0`，复用同一份取料逻辑，不另立条件，避免判据漂移。它把这几样都算作"有内容"：文本、**图片占位**、文件占位、`ask_user_question` 的选中项、被拒/取消的审批结论、助手正文、工具名、报错。
→ 全机 49 个主会话实测：旧 R2（只认 `source.kind === 'user'` 的文本）判空 **31 轮**；新 `isEmptyTurn` 判空 **5 轮**，且这 5 轮全是 `aborted` / `error` 的 3–13 事件空壳轮。**只发图片的 18 轮全部救回。**

**R3 纯重试轮**：判据过软（什么算"同一参数的连续重试"没有客观边界），**S1 不实现**，留待有真实数据再定。

跳过时**不静默**：写一条 `stage: 'skipped'` 的候选记录（`skipReason` 带原因），供主流程复查。这也是"跳过的料还能找回来"的实现方式——记录只存指针，主流程想看就回日志读原文。

#### 8.3.3 信号规则（不拦截，只标注）

| 信号 | 判据 | 依据 |
|---|---|---|
| `code-change` | 本轮出现 `write` / `edit` / `notebook_edit` | 代码变更点通常对应项目决策 |
| `failure` | `tool/result` 文本命中 `error` / `失败` / `exit code` / `Exception` / `traceback` | 报错原文是"过程"里最值钱的部分 |
| `explicit-remember` | 人类消息命中「记住 / 以后 / 永远 / 下次 / 都」等词 | 用户显式要求，最高优先级 |
| `new-entity` | 本轮出现此前会话未见的文件路径或实体名 | 新信息优先 |
| `short-reply` | 人类消息 < 30 字符 | **只标注，绝不据此跳过** |

⚠️ **长度只能当信号，不能当门槛。** 实测 976 条人类消息里 47.4% 短于 30 字符，但抽样看是「开始吧」「认可，你继续吧」「1. 同意。2. 那就保留吧。3. 可以」——**恰是最高价值的决策**。真正的寒暄只占 5.0%。

#### 8.3.4 LLM 判定的输出结构

```json
{
  "candidates": [
    {
      "topic": "这段在谈什么",
      "summary": "一行事实，不是原话",
      "seqRange": [123, 456],
      "signals": ["code-change", "failure"],
      "rationale": "凭什么认为将来会再用到"
    }
  ],
  "skipReason": "仅在无料时出现，有料则为 null"
}
```

**三处刻意留白，由架构强制**：

1. **不让 LLM 判置信度。** ② 产出一律「刚发生」，① 复核后才可能升级为「好像正确」。判断权在 ①，不在生成的那一次。
2. **不让 LLM 判领域。** 它只看得到一轮，分不清项目级还是任务级，交主流程。
3. **不让 LLM 判去重。** 它看不到库里已有条目，也看不到别的会话。

**prompt 的判据只写一句话**：这一轮里有没有将来可能被再次用到的信息？有就按话题切段；没有就返回 `skipReason`。

#### 8.3.5 这次 LLM 调用怎么发

用 `ctx.llm.stream()`，**不经过 agent loop**，所以不占主对话的上下文、不进会话历史、不产生新的 `assistant/message`。

```ts
const options = {
  provider,                     // 解析顺序见下
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: payload }] }],
  system: DETECT_SYSTEM_PROMPT,
  maxTokens: 1200,
  sessionId: `tluo-memory-detect-${session.id}`,  // 派生 id，不是原会话 id
  purpose: 'tluo-memory/detect',
  signal,
}
for await (const chunk of ctx.llm.stream(options)) { /* 只累加 text-delta */ }
```

**四个必须照抄的细节**：

1. **`sessionId` 用派生 id**（`dsh-plastic` 的做法）：宿主按原 id 会把这次请求当成那个对话的一轮——附带上传它的会话日志、往里追加事件。派生 id 查不到会话，这些都不发生。
2. **只累加 `text-delta`**，不要累加 reasoning：推理块会把思维链拼进输出，导致 JSON 解析失败。
3. **`provider` / `model` 解析顺序**（与官方 compaction 一致）：配置项 → `agent.session.requestHeader()?.config` → `agent.options.provider/model`。三者全空则跳过本轮（算失败降级）。
4. **超时自管**：`signal` 要包一层 `AbortSignal.timeout()`，不要直接透传 `turn-stopping` 的轮级 signal。

**输出解析**：先剥掉可能的 ```json 围栏，`JSON.parse` 后用 zod 校验 schema。**任何一步失败都走 8.3.6。**

#### 8.3.6 失败降级：跳过

判定链路上任何一处失败——LLM 调用报错、超时、返回非法 JSON、zod 校验不通过、provider/model 解析不出来——**一律跳过这一轮，不重试、不落脏数据**。

「谁失败了」= 这次判定调用本身。它失败不影响任何别的环节：主对话已经正常收轮，库里也不会多出东西。

- 失败要留痕：和硬跳过共用那张记录表，`skipped: 'failed'`，附错误摘要。
- **绝不阻断主对话**：`turn-stopping` 里抛错会走外层 `catch`，把这一轮标成 `error`——插件的 bug 会污染用户的对话历史。
- **写存储不吃 `signal`**：`turn-stopping` 拿到的 `signal` 是这一轮的 abort 信号，用户按 Esc 会连带掐掉正在写的记忆。判定阶段可以吃，落库阶段不吃。

### 8.4 ③ 审核规格（已定）

#### 8.4.1 位置：两张表 + 一道门

```
① ② 产出            ③ 审核                  ④ 存储
candidates 表  ──▶  通过/拒绝/合并/…  ──▶  memories 表
（原文指针）         改置信度/改有效性
```

**两张表分开，③ 是那道门。** 审核结果是**生成一条记忆**，候选料本身留痕不删（用户已定）。

理由：候选料长期膨胀不可怕——它只存指针（`sessionId` + `seqRange`），不存原文。但要能回答"这条记忆是从哪来的、当时 ② 怎么判的、③ 为什么放行"，所以候选不删，只标结果。

#### 8.4.2 做什么：审新候选 + 审存量，两趟

| | 审候选料 | 审存量记忆 |
|---|---|---|
| 频率 | **高频**，一入库就审 | **低频**，按增量键 |
| 范围 | 每轮新增几条 | 库里全部，但只审变了的 |
| 输入 | 只喂候选料本身（`topic` + `summary` + `rationale`） | 被质疑的重审时喂 `seqRange` 原文 + 库里相似记忆（见 8.4.4） |

**两趟不合并**（用户已定）。

#### 8.4.3 触发时点：候选料一入库就审

同步、延迟最低。代价是每条候选调一次模型——但候选料本身就是 ② 蒸馏过的（`topic` + `summary` + `rationale`，几百 token），单价低。

#### 8.4.4 输入口径

| 场景 | 喂什么 |
|---|---|
| 审新候选 | **候选料本身**：`topic` + `summary` + `rationale` + 信号标记 |
| 重审被质疑的记忆 | **原文 + 相似记忆**：回日志读 `seqRange` 原文，再召回库里相似条目（判重、判冲突必须看着库里才有依据） |

**为什么审新候选不召回**：新候选还没进库，召回的是"和它像的旧记忆"——那属于存量侧的事，是另一趟。混在一起会让每次审核都背上一次召回开销。

#### 8.4.5 七个动作（全部可用）

| 动作 | 效果 |
|---|---|
| `通过` | 生成记忆，`confidence` 升到「好像正确」 |
| `拒绝` | 不生成记忆，候选标 `rejected` |
| `合并` | 生成记忆并打 `merged_into` 指向被合并的旧条 |
| `拆分` | 一条候选拆成多条记忆 |
| `改内容` | ② 抽错了，③ 改写 `summary` 后再生成 |
| `改领域` | ② 不分领域（见 8.3.4），③ 补上 |
| `标被质疑` | 生成记忆时置 `questioned = true`，等主流程或对话 agent 复核（`validity` 仍是 `有效`） |

**三个入口都能举旗**（用户已定）：`agent/pre-step`（`step === 1`）、主流程、对话 agent 的 `memory_write` 工具。
**但权限不同**（用户 2026-12-05 补充裁定）：① 只能举旗；**对话 agent 的记忆接口是完整维护通道**——能标被质疑、失效、过时、待复核、结清。详见 1.2.2。

#### 8.4.6 「质量」= 塑料的 6 类 finding

存量清洗照抄 `dsh-plastic` 的分类（`src/governance/semantic-scan.ts` 的 `SEMANTIC_TYPES`）：

| 类型 | 含义 |
|---|---|
| `conflict` | 两条记忆互相矛盾 |
| `missed-change` | 依据变了但没跟着更新 |
| `exception` | 适用范围写错了 |
| `redundancy` | 重复 |
| `misplaced` | 放错领域 |
| `unclear` | 说不清 |

输出的 finding 结构也照抄（`src/governance/schema.ts` 的 `findingSchema`）：`{type, memoryIds[], summary, suggestedAction, severity}`。

#### 8.4.7 存量的增量键（照抄塑料的 checkup-plan）

省 token 的关键不是"少扫"，是"扫过的别再扫"。塑料的做法（`src/governance/checkup-plan.ts`）：

- **批的键 = 判断上下文 + 排好序的成员指纹**：`batchKey(ctx, members) = sha1([ctx, ...members])`。成员或上下文没变 → 直接复用上次结论，**一个 token 都不花**。
- **判断上下文** = `promptVersion` + `provider` + `model` + `reasoningEffort` + 指令文件摘要。换模型自动重扫，同模型不重扫。
- **整次体检有 token 上限**（塑料默认 `SCAN_TOKEN_CAP_DEFAULT = 200_000`），超了就停，下次接着来。
- **命中但超过 30 天**（`REFRESH_AFTER_MS`）的批，预算有余才刷新。

这套"键 + 缓存 + 上限 + 到期刷新"四件套直接搬。

### 8.5 已排除的做法（记下来，免得重提）

- **自带小模型**：已放弃，全部复用主对话模型。
- **`runMaintenance` 做后台**：主流程改全局单例后借不到活动槽。
- **跨进程锁**（plastic 那种 `BEGIN IMMEDIATE` 锁文件）：只服务单进程。
- **时间戳做版本**：毫秒精度不够，且时钟可回拨。
- **「来源入口」标记字段**：置信度已经表达初筛状态，不重复加字段。
- **常驻层预算**：属于第 ⑤ 格，还没轮到。
- **用消息长度 / 有没有人说话做 ② 的结构预筛**：实测几乎筛不掉东西——990 轮里「无人类消息」的只有 42 轮（4.2%）、「全文 < 800 字符」的只有 40 轮（4.0%），结构筛通过率 95.7%。靠这类规则省 token 等于没省；真正能省的只有 seq 水位与增量判据。

---

## 9. 开发期的 A/B 验证

**这不是产品功能，是开发阶段用来定「默认保留哪一档」的实测手段。** 三种模式（节能 / 默认 / 增强）在真机上各跑一遍，用数据决定去留。

### 9.1 方法：同一批语料，三种模式各跑一遍

语料就用本机已落盘的历史会话——48 个会话 998 轮天然现成，不需要造。抽 **30–50 个轮次结构多样的会话**（包含有工具调用的、纯对话的、报错收尾的），三种模式分别跑，产出放在一起比。

三种模式的差别只落在两个位置：

| 模式 | ② 的输入 | ① 的输入 | 每轮调用 |
|---|---|---|---|
| 节能 | 程序粗筛（0 次 LLM） | 加强版粗筛料 | 1 |
| 默认 | LLM + 干净视图 | LLM + 干净视图 | 2 |
| 增强 | LLM + 干净视图 | LLM + 整轮原文 | 2 |

### 9.2 比什么

| 指标 | 怎么测 | 为什么关键 |
|---|---|---|
| 成本 | 实际 token 数（输入 + 输出分开记） | 现在的 238 万 / 378 万 / 1738 万只是估算，跑完才是真的 |
| 产出量 | 候选料条数、每轮几条、有料的轮占比 | 太少说明漏了，太多说明灌水 |
| 准确率 | 人工抽查 50–100 条，判「这条将来真会被用到吗」 | **必须人来判**，模型判不了自己产的东西 |
| 重复率 | 同 `fingerprint` 撞车比例 | 反映 ② 按话题切得粗不粗 |
| 漏判率 | 事先人工标出「这轮必须记住的 N 条」，看每种模式抓到几条 | 最关键，见 9.3 |

### 9.3 漏判是一票否决项

漏判是**永久损失**——那轮过去了，① 等不到下一轮，主流程也未必捞得回来。误判只是多一条要清洗的候选，成本低得多。

所以 A/B 里如果节能模式漏掉了一条本该记住的决策，**那是否决它的理由，跟它省了多少 token 无关**。

「事先人工标注」是 A/B 唯一的人工成本，也是它唯一可信的来源：翻几十轮对话，标出一份「这轮必须记住的 X 条」基准集。这份基准集同时是回归测试的输入。

### 9.4 产出

跑完得到三份产出 + 一张对照表。对照表人工填「准确率 / 漏判率」两列，其余由脚本自动统计。依据这张表决定默认档，其它档保留为配置项。

---

## 10. 实现计划（里程碑）

| 片 | 内容 | 交付后能回答什么 |
|---|---|---|
| **S1** | 插件骨架 + `storageDomain` + 两张表 + ①（`agent/pre-step` `step===1`）+ ②（`agent/turn-stopping`）+ 最小 ③（只做「通过 / 拒绝」）+ A/B 脚本 | ② 产的候选料靠不靠谱？三种模式差多少？ |
| **S2** | ③ 完整（7 动作 + 6 类 finding + 增量键）+ 主流程 agent（`ctx.agents.create` + 跑完归档） | 存量清洗跑得动吗？ |
| **S3** | ⑤ 召回 / ⑥ 使用 / ⑦ 加强 / ⑧ 遗忘 | 召回与遗忘 |

三条约束贯穿全程：**函数名与事件名全部取自 DSH，不造词**；**所有写入都走 `KvTable.update()` 的 CAS**；**任何钩子里的失败都不阻断主对话**。## 11. S1 实现记录

### 11.1 文件地图

```
src/index.js                 插件入口（inject storageDomain/llm/tools；开 domain；注册钩子与工具；effect 关闭）
src/config.js                schemastery Config（enabled/mode/llm 覆写/三个超时与上限）
src/schema.js                zod：memories(17) / candidates(16) / progress(3)
src/domain.js                defineDomainLocal（复刻官方三校验）+ domainSpec（name=tluo_memory, version=1）
src/store.js                 Store：三表的读写与 CAS（withKey + upsert + KvTable.update）
src/hooks.js                 ② processTurnEnd / ③ runAudit / ① verifyPreviousTurn / registerHooks
src/llm.js                   resolveRoute + parseJsonLoose + completeJson（旁挂 ctx.llm.stream）
src/detect.js                ② 的 prompt 与输出归一
src/audit.js                 ③ 最小审核的 prompt 与输出归一
src/verify.js                ① 复核的 prompt 与输出归一
src/util/fingerprint.js      单字词袋 + sha1 指纹；shortId
src/util/cas.js              进程内按 key 串行 withKey + upsert
src/util/session-material.js collectTurns / buildClean / buildRough / buildFull / clampMaterial
src/tools/memory-write.js    memory_write 工具 spec（纯 spec，不 import 宿主包）
cordis.patch.yml             - insert: id=tluo-memory, name=dsh-tluo-memory
test/unit.mjs                37 断言（纯逻辑 + LLM 调用层，无需宿主）
test/e2e.mjs                 离线重放真实会话日志 + 假模型：②→③→① 全链路
test/plugin-smoke.mjs        假 ctx 真实 apply：钩子/工具注册与清理
test/ab.mjs                  三模式成本 A/B（--dry 口径 / --live 调真模型）
test/asar-loader.mjs         把 @deepseek-ai/* 与 zod 解析到本机 app.asar 的 ESM hook
```

### 11.2 关键实现决定

- **旁挂调用不建会话**：`completeJson` 走 `ctx.llm.stream`，`sessionId` 用派生 id（`tluo-memory-detect|audit|verify-<id>`）。用真 id 会被宿主当成那个对话的一轮、附带上传会话日志并追加事件——这是 `dsh-plastic` 的教训。
- **只累加 `text-delta`**：`reasoning-delta` 也带 `.text`，不过滤会把思维链拼进输出导致 JSON 解析失败。
- **写入不吃轮级 signal**：钩子的 `signal` 属于那一轮，失败降级一律"跳过并留痕"，绝不阻断主对话。
- **`turn-stopping` 抛错会让整轮变 `error`**：所以两个钩子全部 try/catch，出错只 `logger.warn`。
- **去重用 seq 水位**：`turn` 在同一轮多次 `turn-stopping` 里不变，只有 `lastProcessedSeq`（会话日志 seq）能判重。
- **指纹与语序无关**：`tokenize` 取单字词袋（拉丁整词 + 单个汉字），排序后 sha1；`createMemory` 撞同指纹时仍写，只标 `duplicateOf`，不覆盖。
- **`buildRough` 有硬上限**：至多 6 条调用参数（各 400 字）+ 6 条结果（各 600 字）。不设上限时「每结果截 2000 字」在一轮几十个工具调用下会让 rough 变成 clean 的 **6.28 倍**，节能模式反而更贵。
- **`turn` 切块缓存**：`snapshotEvents()` 是整本日志，`turnsOf(session)` 用 WeakMap 按 `session.seq` 缓存，避免每轮重切退化成 O(n²)。
- **`ctx.storageDomain` 缺失即禁用**：`apply` 检测不到就 warn 后 return，不半死不活。

### 11.3 测试结果（本机实测）

- `test/unit.mjs`：**37 断言全绿**（新增 6 条覆盖 LLM 调用层：只累加 `text-delta`、`finish=max-tokens` 归为 `TLUO_TRUNCATED` 并留原文、非法 JSON 归为 `TLUO_JSON_PARSE`、`finish.reason=error` 带出 provider 错误码、`describeFailure` 压成一行、`resolveLowestEffort` 取最低档）。
- `test/e2e.mjs`：真实会话日志离线重放，`SMOKE OK { detectCalls: 1, auditCalls: 2, verifyCalls: 1, memories: 1, candidates: 1 }`；R1 重跑同轮返回 `R1-processed`；① 二次跑返回 `already`。
- `test/plugin-smoke.mjs`：`PLUGIN SMOKE OK { hookKeys: ['agent/turn-stopping','agent/pre-step'], closed: true, tool: 'disposed' }`。
- `test/ab.mjs --dry --sessions 20`（20 会话 703 轮，R2 硬跳过 4）：

| 模式 | 调用/轮 | 总 tok | 相对 default |
|---|---|---|---|
| eco | 1 | 1,947,438 | **−28.9%** |
| default | 2 | 2,739,894 | 基准 |
| enhance | 2 | 9,318,918 | +240.1% |

口径：system 600 tok/次、输出 250 tok/次、物料上限 24000 字符、CJK 0.62 / 其他 0.27。**这是"成本"的真跑；"准确率 / 漏判率"必须有真模型才能测**，见第 9 节。

### 11.6 实机首跑踩到的那个坑：JSON 被推理吃光

插件装进 profile 后的第一轮真实调用直接落了 `R3-failed`，且当初只记了一个哑掉的标记，看不出原因。逐层剥开：

1. **`R3-failed` 不带原因，等于不可诊断。** 现在失败原因一律入库：`skipReason = "R3-failed:<code>: <message> | raw: <模型原文前 240 字>"`（`describeFailure()`）。JSON 解析失败单独分成两类 code：`TLUO_TRUNCATED`（`finish.reason.kind === 'max-tokens'`，输出被截断）与 `TLUO_JSON_PARSE`（模型给了非 JSON）。

2. **真因是推理 token 把输出预算吃光。** 用 `group/deepseek-flash` 重放同一轮真实物料，三组对照（`.probe/p45.mjs`、`p46.mjs`、`p47.mjs`）：

| 档位 | max_tokens | 推理字符 | 正文字符 | finish | JSON |
|---|---|---|---|---|---|
| 模型默认档 | 1500 | 7320 | 750 | **length（截断）** | 坏 |
| 模型默认档 | 800 | 1291 | 552 | length | 坏 |
| 模型默认档 | 400 | 818 | 0 | length | 空 |
| 模型默认档 | 4000 | 3022 | 2364 | stop | 好（8 条候选） |
| 模型默认档 | 8000 | 1622 | 1787 | stop | 好（6 条） |
| `low` | 4000 | 873 | 1807 | stop | 好 |
| `low` | 1500 | 2293 | 1366 | **length** | 坏 |
| `none` | 4000 | 0 | 1902 | stop | 好 |

结论：**1500 的输出预算对这种"先长篇推理再出 JSON"的模型根本不够**，截断必然发生在 JSON 中间。

3. 三处修正（都已落盘）：
   - `detectMaxOutputTokens` 1500 → **4000**，`auditMaxOutputTokens` 1200/1500 → **3000**，`verifyMaxOutputTokens` 1500 → **4000**。宁大勿小：输出上限只封顶不预扣，真用多少算多少。
   - 新增配置 **`preferLowestReasoning`（默认 true）**：调用前用 `ctx.llm.resolveModelInfo(provider, model)` 读该路由声明的 `reasoning.efforts`，取 `efforts[0].id` 作为 `reasoningEffort` 传下去；解析失败就留 undefined 用模型自身默认。实测该路由声明的是 `low / high / max`（profile `cordis.patch.yml`），取到 `low` 后推理从 3022 字符降到 873 字符，同预算下正文从 2364 升到 1807 且稳定出完整 JSON。**注意不是所有模型都暴露档位，没暴露就无副作用。**
   - 推理档位按 `provider + model` 缓存（`effortCache`），每轮不重复探测。

4. 顺带做的两处收口：
   - `completeJson` 增加 `reasoningEffort` 参数、`usage` 回调、`purpose: 'tluo-memory'`。
   - 三个入口（② detect / ③ audit / ① verify）统一走 `makeAux(ctx, config)` 包装，路由解析、档位决策、错误归类只写一处。

### 11.7 「人类输入」判据放宽的真实收益（实测）

旧判据 `source.kind === 'user'` 会把**整轮**判成 R2 空轮丢掉。全机 48 会话 **1013 轮**对照：

| | 判空轮数 |
|---|---|
| 旧判据（只认 `user`） | 19 |
| 新判据（`isContentKind`） | 17 |
| **被旧判据误吞、新判据救回** | **2** |

两轮分别是：
- `fc5dd7d1`（depth=1 子会话）turn 2 —— `send_message` 投递的 `agent-message`；
- `session-61039c83`（depth=0 主会话）turn 52 —— **`goal` 来源的目标轮**（`<goal_round>Objective: …` + Round 1/40）。

**但加上子会话过滤之后，救回的只剩 1 轮。** 只看 depth 0（`.probe/p52.mjs`，989 轮）：旧判据空轮 18、新判据空轮 17、救回 1 —— 就是那个 `goal` 轮。也就是说：

- `agent-message` 那一份增益**只在子会话里出现过**，而子会话现在整体不产候选，所以它对主链路是零收益。放宽判据对 `agent-message` 的真正作用，是让**主会话里的 agent-team 团队消息**（16 条 depth 0 / 9 条子会话）不被当空轮丢掉。
- 真正撑住这次放宽的是 **`goal`**：不只会丢代理转达，**也会丢 goal 自动续跑的目标轮**——那正是"这一轮到底要干什么"的原始记载。所以白名单里 `goal` 与 `user-approval`（8 条，全在 depth 0）必须在。

同时必须挡住的宿主注入（实测字符量都不小）：`time-context` 1058 条 / 270,873 字符、`agent-instructions` 39 条 / 255,789 字符、`compact-checkpoint` 14 条 / 174,578 字符、`skill-catalog` 56 条 / 141,734 字符、`subagent-settled` 23 条 / 141,236 字符、`runtime-context` 124 条 / 114,746 字符。这些进物料只会稀释信号。

**来源标记本身还没证明有效。** 拿 `fc5dd7d1` turn 2（一条 `agent-message`）同一份物料跑真模型两遍，只差「（来源 agent-message）」这几个字：

| | 产出的候选 |
|---|---|
| 带标记 | `[记忆插件代号]` 本项目记忆插件的代号是 tluo-memory，代码仓库… |
| 去掉标记 | `[记忆插件仓库信息]` 本项目使用的记忆插件代号为 tluo-memory，代码仓库… |

两次都正确抽出了同一条事实，标记没改变判词。原因是 `DETECT_SYSTEM` 没要求模型区分消息来源，它只是把标记当正文的一部分读过去。所以这个标记眼下是**诊断用的**（人读物料时能看出这是代理转达而非用户原话），不是判据。要让它真正起作用，得在 prompt 里加一条归属要求（如"代理转达的内容，summary 里要写明是谁转达的"），这属于 S2 待定项。

### 11.8 怎么跑

```powershell
# 纯逻辑单测（系统 node 即可）
node test/unit.mjs

# 需要宿主包/多帧 zstd 的三个测试：用 Electron 的 node + asar loader
$env:ELECTRON_RUN_AS_NODE=1
& "D:\software\DeepSeek Harness\DeepSeek Harness.exe" --import ./test/asar-loader.mjs test/e2e.mjs
& "D:\software\DeepSeek Harness\DeepSeek Harness.exe" --import ./test/asar-loader.mjs test/plugin-smoke.mjs
& "D:\software\DeepSeek Harness\DeepSeek Harness.exe" test/ab.mjs --dry --sessions 20
```

安装到 profile（需用户批准）：`plugin_manager action=install_bundle target="D:\agent\memory\tluo-memory"`。

### 11.9 S1 已知边界（留到 S2/S3）

- ③ 只做「通过 / 拒绝」两动作，`merge / split / edit-content / edit-domain / mark-questioned` 未实现。
- 举旗已有实现：①（`verify` 裁决 `stale`/`invalid` 时调 `store.questionMemory`）。`memory_write` 与主流程的"对已有记忆举旗"未实现。
- 主流程 agent（`ctx.agents.create` + 跑完 `archiveSession`）未实现，因此**异常轮 / 会话最后一轮的兜底语料**目前没人补。
- 召回机制只在 `Store.recallLine()` 里备好了渲染（带置信度与举旗标签），三种机制（`systemPrompt.section` / `pre-step` 注入 / `memory_search` 工具）一个都还没接。
- 没有 `plan`：跨会话清洗的增量键、`SCAN_TOKEN_CAP` 等都在 S2。

> 以上五条在 S2 中已全部落地或改写，见第 12 节。

## 12. S2 实现记录

### 12.1 主流程为什么是 agent 而非一次调用

整理要做的是「看一批 → 觉得可疑 → 去查相邻那条 → 再决定改不改」，这是多步加工具决策。
一次 `ctx.llm.stream()` 调用做不了后半段：模型在返回结论之前看不到它想要的那条记忆。
所以主流程用 `ctx.agents.create()` 造一个真 agent，把活交给它（用户 m04754 裁定）。

三个参考项目里只有 mnemon 是这个形态（meow 全走 `agent.steer()` 复用主对话，plastic 纯旁挂调用），
我们照 mnemon 的生命周期骨架，砍掉它的 owner/子代理两级，单层 agent 加十一个工具就够。

### 12.2 三个触发入口与优先级

| 触发 | 挂在什么上 | 判据 | 默认参数 |
|---|---|---|---|
| `idle` | `agent/status`（`status === 'idle'`）+ `agent/turn-stopping` | 会话安静后延迟触发 | `s2IdleDelayMs` 60s |
| `backlog` | 5 分钟一次的轮询 | 某工作区 `stage === 'pending'` 候选数 ≥ 阈值 | `s2BacklogThreshold` 20、`s2BacklogCooldownMs` 1h |
| `timer` | 同一轮询 | 距 `lastFullScanAt` 够久 | `s2FullScanIntervalMs` 7 天 |
| `manual` | 工具 `memory_s2_run` | 人/模型主动 | — |

优先级 `idle > backlog > timer` 靠两件事保证：`makeQueue()` 按 `trigger:scope` 去重（同一件事不重复做），
`makeSingleton()` 让不同的事也串行（不同 key 不并发读改同一批记忆）。

**为什么必须串行**：`storageDomain` 的写入链只保证单条记录不交错，保证不了"读一批 → 判断 → 改"整段。
两个并发运行会各读同一批、各给相反结论、互相覆盖。

**为什么用集合语义而不是队列**：同一会话连续触发十次，只该处理一次。`makeQueue` 的 `running` Set
在 key 已在跑时直接返回 `{status:'skipped'}`，天然合并。

### 12.3 一次运行的生命周期

```
runOnce()
  ├─ store.startRun()                      留痕，写完就算失败也能查
  ├─ resolveRouteForTask()                 配置覆写 → agentDefaultModel → 任意活会话的 requestHeader
  ├─ agents.create({ sessionId: tluo-memory-task-v1-<uuid>, meta:{cwd}, agentOptions, setup })
  │    └─ setup(agentCtx, agent)           ← 这里才是分权的地方
  │         ├─ presets.mount(agentCtx)     不挂就是空壳
  │         ├─ systemPrompt.section(...)   两段：persona + 本次范围
  │         ├─ tools.restrict({allow: S2_TOOLS})
  │         └─ tools.register(...)         十一个工具，只在这个 agent 作用域里可见
  ├─ session.append('session/title', ...)  便于归档时认领
  ├─ agent.followup({role:'user', source:{kind:'user'}, content:[任务]})
  ├─ for(;;) { await agent.whenIdle(); 检查 seq 与 status }   只看一次不够，工具步会续命
  ├─ lastTurnEnd() 判 reason                error / aborted / 未调 memory_report
  └─ finally
       ├─ handle.dispose()                先 dispose
       ├─ archiveTaskSession()            再归档（dispose 前 agents.get 还查得到，会被跳过）
       └─ store.finishRun()
```

**归档判据**（照 `t_mnemon/src/host/task-session-cleanup.ts`）：会话 id 必须匹配
`tluo-memory-task-v1-<uuid4>` → 已归档/已固定跳过 → `agents.get(id) !== undefined` 跳过 →
才 `workspaceRegistry.archiveSession(id)`。**只归档自己造的**，这条有测试守着。

### 12.4 十一个工具与两处分权

| 工具 | 谁能用 | 说明 |
|---|---|---|
| `memory_write` | 对话 agent | 六种 action：create / question / invalidate / stale / review / settle |
| `memory_s2_status` `memory_s2_run` `memory_s2_findings` | 对话 agent | 看状态、手动触发、看审查结论 |
| `memory_search` `memory_get` `memory_source` | 主流程 | 检索、取全文、**按 seq 区间回日志读原文** |
| `memory_save` `memory_update` | 主流程 | 新增、修改 |
| `memory_merge` `memory_split` | 主流程 | 合并、拆分（改结构，不给对话侧） |
| `memory_question` `memory_forget` `memory_confirm` | 主流程 | 举旗、判失效、结清 |

共用一套 store 与同一套 CAS 写路径，分权靠 `setup` 里的 `tools.restrict({ allow })` 一行，
不靠维护两套工具。新增 `memory_source` 是因为主流程要核对原话——摘要可能失准，原文不会。

### 12.5 六类存量检查（按领域模型改造过）

| 类别 | 判据 | 与 plastic 的差别 |
|---|---|---|
| `conflict` | 同 `domain + domainKey` 内互斥，且**先各自问"归属放对了吗"** | 加了"先判归属"第 0 条 |
| `stale-fact` | 有后继事实取代了它 | plastic 叫 `missed-change`，靠 `validFrom/validTo` 判新旧；我们没有这些字段，改用 `provenance.seqEnd` + `updatedAt`，并明确"没有后继事实取代就不算过时" |
| `redundant` | 近似条目，留置信度高的 | 同 |
| `misplaced` | `domain / domainKey` 放错了 | 同 |
| `vague` | 短且无法行动 | 加了"短但清楚的不报" |
| `review-backlog` | 挂了 `needsReview` / `questioned` 且超过 N 天没人处理 | **新增，且由程序算** |

**删掉了 `exception`**：plastic 报它是因为它的记忆是平的；我们的 `task ⊂ project ⊂ owner` 是层级，
跨层互斥是合法具体化，报出来全是噪声。

**`review-backlog` 为什么由程序算**：纯日期算术，模型算不准，也没有判断空间。
阈值先设 7 天（用户裁定），跑一段看实际挂旗频率再调。这是 `detectBacklog()`，不经过 LLM。

**为什么现在这一类报不出东西**：真实库里 `needsReview = 0`、`questioned = 0`（68 条记忆一条都没挂旗）。
所以第一次跑全量整理，六类里只有前五类可能命中。等 ① 与 `memory_write` 开始挂旗之后这类才有输入。

### 12.6 `recall` 档位为什么没实现

`s2-tidy.md` 原本有第四件事：给每条记忆标 `recall` 档位（`active` 常驻 / `passive` 起名字 / `unlisted` 只检索）。
**这三档不是独立小功能，它是召回机制的具体形态**，分别对应 DSH 三种注入机制：

| 档位 | 对应机制 |
|---|---|
| `active` | `ctx.systemPrompt.section()` —— 常驻，压缩免疫，容量最贵 |
| `passive` | `agent/pre-step` 返回 `messages` —— 带来源标记，KV-cache 友好，会被 compaction 吃掉 |
| `unlisted` | 注册工具 `memory_search` —— 不查不花钱 |

第 6 节还只是"记录 DSH 有三种机制，未讨论、未选择"。所以 `checkTidyPlan()` **一律丢弃 `recall` 操作**，
`runTidy()` 只落 `refresh`（重写摘要）；`keywords` / `relate` 也不落库，因为 `memorySchema` 还没有这两个字段。
等 ⑤ 定下来，字段和写入一起加（用户 m04784 裁定）。

### 12.7 测试

| 测试 | 断言数 | 覆盖 |
|---|---|---|
| `test/unit.mjs` | 37 | 指纹、物料三档、三个 normalize、schema、store |
| `test/e2e.mjs` | 全流程 | 离线重放真实日志 + 假模型，跑 ②→③→① |
| `test/plugin-smoke.mjs` | 全流程 | 假 ctx 真实 `apply`：钩子注册、四个工具、举旗、子会话过滤、S2 backlog 算术 |
| `test/s2-run.mjs` | 全流程 | setup 装了什么、runOnce 全流程、归档判据、队列去重与串行、合并/拆分/整理核对、findings 规范化、游标 |
| `test/ab.mjs` | — | 三模式成本对比（dry 估算） |

`test/s2-run.mjs` 用一个假 `agents.create` 把 setup 抓下来逐项断言——这是最容易静默坏掉的地方
（预设没挂、persona 没注入、restrict 没生效，运行起来不会报错，只是整理 agent 什么都不做）。

**A/B 结果（20 个会话 / 719 轮）**：`eco` −29.5%、`default` 基准、`enhance` +234%。

### 12.8 S2 已知边界

- `runMerge` / `runTidy` / `runScan` 三条"单次调用"路径**还没接进 runner**。主流程 agent 自己的十一个工具
  覆盖了同等的改动能力，接线留到 S3——先看真跑出来的 `findings` 质量，再决定要不要让程序侧也动手。
- `enhance` 模式的"间歇整轮视图"未实现（`s2FullViewEvery` 配置项已留）。
- 定时全量扫用游标续跑，但游标存在单行 `s2state` 里，多进程不共享（不做跨进程，用户已裁定）。
- 召回三档（`active` / `passive` / `unlisted`）未接，等 ⑤ 召回确定后统一做。

## 13. 首次真机运行暴露的问题（2026-12-06）

这一轮的价值不在"跑通了"，而在**五类静默失败**——它们全都不报错、不写日志，只表现为
"`runs` 表是空的"或"`status=running` 一直不结束"。以下按发现顺序记，每条都配了防回归手段。

### 13.1 插件没 inject `agents` / `sessions`，S2 从未真正跑起来

`src/index.js` 原先只有 `inject = ['storageDomain', 'llm', 'tools']`，S2 第一次 `ctx.agents` 就抛
`cannot get property "agents" without inject`。而这条错误只落进 `runs.detail`，界面上完全看不出来。

**Cordis 的 `inject` 语义（实测，容易记错）**：

- **只认数组**。`{ required: [...], optional: [...] }`、`{ required: [] }`、`{ name: { required: false } }`、
  `{ name: true }`、`{}` 这些写法都会让 `apply` **根本不执行**（不是报错，是静默不跑）。
- 完全不写 `inject`，`apply` 会照常执行。
- `ctx.get(name)` 与 `ctx[name]` 在"服务已注册但没 inject"时**都能拿到**；只有服务**完全不存在**时，
  `ctx.get` 返回 `undefined`、`ctx[name]` 抛 `cannot get property "..." without inject`。

### 13.2 `collectWorkspaces` 把异常吞成空数组

`src/s2/sources.js` 原本整体 `try { ... } catch { /* ignore */ }`。`ctx.sessions` 拿不到时直接变成
"没有工作区"，三个触发器全部早退，日志零痕迹。

改法：`collectWorkspaces(ctx, sink)`，把失败写进 `sink.lastCollectError`；`s2state` 表新增同名字段，
`tickTimer` / `tickBacklog` 见到它在非空时**不推进时间戳**（否则下一次要等一整周）。

### 13.3 `tools.restrict()` 的语义：只能遮继承层，遮不掉自己的注册

报错：`tools.restrict() names unknown global tools "memory_search", ...`。

第一版误判为"顺序问题"（把 `restrict` 挪到 `register` 之后）——**仍然错**。真语义在
`@deepseek-ai/dsh-tools` 的 `view(scope)`：`restrictableNames` **只收继承层**（global + 祖先作用域），
本作用域 `agentCtx.tools.register()` 注册的名字永远不在可限制名单里。README 原文：「掩码取交集，
作用域注册保持可见」。另外直接对 context-global 调 `restrict` 会抛
`requires a scoped context (agent.ctx)`。

**正确姿势是反过来**：

```js
agentCtx.tools.restrict({ allow: [] })   // 遮蔽全部继承来的全局工具
// 然后 register 自己那批 —— 它们本来就挡不掉，也不必挡
```

### 13.4 `memory_search` 的 id 没进模型视野 → agent 反复猜 id 空转

结构化 `output` 里有 `id`，但 `render` 只拼了标记行。模型看不到 id，想读全文时只能瞎猜：
实测一轮里连抛 20 次 `memory_get`（`"review-backlog 阈值"`、`"mem-1"`、`"m00001"`…）全部落空，
130 次工具调用里大半是这种空转。

**`render` 是模型唯一能看到的文本**。凡是模型后续要拿来引用的东西（id、序号、路径），
必须出现在 `render` 里，不能只放在结构化 output 里。

### 13.5 收尾状态：已经 `memory_report` 的运行被标成 `skipped`/`running`

两个独立问题：

1. **`whenIdle()` 会立刻返回**。实现是 `do await (activity = this.activityDone); while (activity !== this.activityDone)`
   ——只保证"当前这轮活动跑完"，agent 本来就空闲时它立刻返回。旧代码写成
   `const seq = agent.session.seq; if (status === 'idle' && seq === seq) break`，条件恒真，
   **每次运行都卡到 10 分钟超时**。正确判据：活动确实发生过（`seq` 增长过）+ 之后连续两次采样
   `seq` 不变且 `status === 'idle'`。
2. **超时把成功覆盖成失败**。有一次运行合并了 20 多组重复、改了 **107 处**，只因超过 600 秒，
   异常冒到 `catch` 把状态覆盖成 `skipped`，报告还留在 `detail` 里，看起来却像"什么都没做"。
   判定抽成纯函数 `classifyRunEnd({ reported, timedOut, aborted })`：**已报告的一律 `completed`**；
   超时记 `failed` 并写明"timeout after Ns"；真正的 abort 才 `skipped`。

另外补了启动时的 `store.reapOrphanRuns()`：运行态只在内存里，进程退出后没人推进那些记录，
不收尾就会永远留着"假活"的 `running`（重载插件打断的那次运行就属于这种）。

### 13.6 idle 触发没有冷却，会连续跑批

`agent/status` 翻 idle 和 `agent/turn-stopping` 都会排一次整理，而实测一次整理要 **400–900 秒**，
用户的对话节奏远快于此 —— 队列里永远排着下一个 idle 任务。加了 `s2IdleCooldownMs`（默认 30 分钟，
进程内按会话计时）：同一会话半小时内最多整理一次。

### 13.7 这一轮真正的运行结果

修完之后 S2 确实在工作，`runs` 里出现真实成果：

| 时间 | 触发 | 状态 | 改动 | 耗时 | 做了什么 |
|---|---|---|---|---|---|
| 16:54 | manual | completed | 0 | 410s | 逐条核对复核阈值、举旗、空轮判据，确认无需改动 |
| 17:19 | manual | **skipped**（超时误判，实为完成） | **107** | 868s | 合并 20 余组重复条目，闭环挂账判失效，摘旗提置信度 |
| 17:35 | idle | completed | 10 | 429s | 再合并两组重复，补记 `recallLine` 格式，更新「有料」判据实测数据 |

`memories` 从 81 条增到 93 条，重复条目被实际收敛。**这一轮就抓到了它该抓的东西。**

### 13.8 最后一个：整理 agent 会把自己"喂"回触发器（自我级联）

修完上面全部之后重载插件，`runs` 里冒出一串 `idle:tluo-memory-task-v1-...` ——
**触发源就是整理 agent 自己的任务会话**。链条是：

```
用户会话收尾 → idle 触发 → 新建任务会话 A 跑整理
  → A 收尾也翻 idle → idle 触发 → 新建任务会话 B 跑整理
    → B 收尾也翻 idle → ……
```

它比"没有冷却"更隐蔽：即使冷却生效，只要触发源是整理自己的会话，每一轮都是新 id，
冷却按会话计根本挡不住。两道闸都得有：

1. `triggers.js` 的 `scheduleIdle` 用 `isTaskSessionId(session.id)` 直接排除任务会话；
2. `sources.js` 的 `collectWorkspaces` / `groupByWorkspace` 把任务会话挡在候选池外——
   它们不是用户的决策记录，本来也不该被"整理"。

**教训**：凡是"由活动触发、又会自己产生活动"的机制，都要先回答"它会不会把自己的输出
当输入"。这道自检比任何并发控制都更早该做。

## 14. 第二次复测：超时不是"限时"，是"防挂死"（2026-12-07）

第一次修完的五类问题都是"完全跑不起来"，这一轮的三个问题不同——S2 **已经在正常
干活了**，但它会在干到一半时被自己的收尾逻辑误判、误伤。

### 14.1 `whenIdle()` 不接受 signal，abort 打不断等待

真实数据：超时设 600 秒，实际跑满 **1501 秒**才停，然后把一次**落了 45 处改动、
确认了 4 条记忆**的运行标成 `failed`。

根因在 `dsh-agent-loop` 的实现：

```js
async whenIdle() {
  let activity
  do await (activity = this.activityDone)
  while (activity !== this.activityDone)
}
```

它**没有 signal 参数**。超时触发 `ctl.abort()` 之后，这个 promise 不会 reject，
`if (ctl.signal.aborted)` 只在下一轮循环才被检查到——而那一轮永远等不到。

改法：收工判据自己轮询（250ms 一次），**每一轮都先看 abort**，不再 `await whenIdle()`：

```js
for (;;) {
  if (ctl.signal.aborted) throw ctl.signal.reason || new Error('aborted')
  const seq = agent.session?.seq ?? 0
  if (seq > startSeq) sawActivity = true
  if (sawActivity && agent.status === 'idle' && seq === lastSeq) {
    if (++stable >= 2) break
  } else stable = 0
  lastSeq = seq
  await new Promise((r) => setTimeout(r, 250))
}
```

回归测试造了一个 `whenIdle()` 永不返回的 agent，断言外部 abort 后 5 秒内必须返回——
这条断言如果早存在，1501 秒那次事故根本不会发生。

### 14.2 收尾状态把"干了一半"标成 `failed`

`classifyRunEnd` 原先只有四档，超时/中断一律 `failed` 或 `skipped`，**不看已经改了什么**。
于是 `changes: 45` 和 `changes: 0` 在 runs 表里长得一样。

新增 `partial`：超时或中断时，**只要已经产生改动**就记 `partial`，并在 `detail`
里写明保留了几处改动。"失败"应该只留给什么都没干成的运行。

### 14.3 超时 600 秒对真实负载太短

19 次运行的耗时：均值 350 秒，**5 次超过 600 秒**（627 / 866 / 868 / 996 / 1501）。
600 秒会稳定切掉重活。改成 **45 分钟**，语义从"限时完成任务"改为"防挂死"——
真挂死的运行连 1 秒产出都没有，45 分钟足够区分。

### 14.4 卡住的候选永远没人认领

`lastVerifiedTurn` 是单向水位。12-06 00:29 第 62 轮产出的 5 条候选，到水位推到 73 时
就**再也不会被 ① 复核**——它们安静地留在 `pending` 里，`s2_status` 显示"未审核 5 条"，
但没有任何入口会处理它们。

修法：积压触发时显式把清单塞进任务提示词：

```js
pending: store.pendingCandidates(target.cwd)
```

提示词里列成 `- <id> turn=<n> topic=<摘要>`，并明确要求逐条裁决。这样"积压"才真的是
一个能被消费的队列，而不是一个只能增长的数字。

### 14.5 状态工具看不到上一次运行的结局

连续两次 `failed` 我都是翻存储文件才发现的——`memory_s2_status` 只报"空闲"。
现在它多一行：

```
上次运行：completed · 877s · 改动 10 处
```

### 14.6 这一轮的验证结果

| 时间 | 状态 | 耗时 | 改动 |
|---|---|---|---|
| 18:37 | partial（原 failed） | 1501s | **45** |
| 19:03 | failed | 866s | 0 |
| 00:10 | **completed** | 877s | 10 |

最后一行是关键：877 秒的运行在旧配置下会被判超时，现在正常收尾，摘要显示它
"按会话原文核对后做了三处纠偏…并确认了四条经核对仍成立的记忆"。

**这一轮最值得记住的一句**：一个会写数据的后台任务，它的"失败"必须区分
"没干成"和"干到一半被叫停"。把后者记成前者，等于让一次真实的工作在日志里消失。



