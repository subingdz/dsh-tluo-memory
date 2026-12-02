# tluo-memory 架构

> 状态：设计阶段，**尚未开始写代码**。
> 本文只记录**已经拍板**的结论；未拍板的集中在文末「仍未拍板」，不在正文里替读者做决定。
> 所有函数名、事件名、字段名均取自 DSH 源码（`D:\software\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`），未新造词。

![已定架构](assets/fig10-architecture.png)

---

## 0. 这个插件解决什么

给 DSH 一套记忆能力：把会话里发生过的事沉淀成**可被后续会话检索、核验、修正的条目**，并在下一次对话里按需把它们送回上下文。

它不做的事（已明确排除）：

- **不跨进程**。只服务本机这一个 DSH 进程，不做多进程一致性。
- **不记录状态变迁历史**。每条记忆只保留当前值。
- **不记录"极性"**。没有「正确 / 错误」标记，只有置信度与有效性。
- **不在写入时判重**。判重是主流程的活，不在实时路径上做。

---

## 1. 记忆是什么

### 1.1 领域是一维枚举

| 值 | 含义 | domainKey | 本期内启用 |
|---|---|---|---|
| `owner` | 用户本人 | 用户身份 | ✅ |
| `team` | 团队 | 团队标识 | ❌ |
| `project` | 工作区 / 项目 | 工作区 | ✅ |
| `agent` | 代理本身 | agent 标识 | ❌ |
| `task` | 任务 | `session.id` | ✅ |

一期只开 `owner`、`project`、`task`。枚举留着 `team`、`agent` 两个位置，不实现。

### 1.2 两个正交的轴

- **置信度 confidence**：数值，**范围完全开放，不做区间限制**。谁写谁给。
- **有效性 validity**：`有效` / `被质疑中` / `已失效` / `已过时`。

两者互不推导：一个高置信度的条目可以被判失效，一个低置信度的条目可以是有效的。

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
| `domainKey` | 领域键：`owner` = 用户；`project` = 工作区；`task` = `session.id` |
| `content` | 记忆正文。**抽取后的事实，不是原话** |
| `confidence` | 置信度，范围完全开放 |
| `validity` | 有效性，见 1.2 |
| `fingerprint` | 归一化指纹：去标点 → 统一大小写 → 中文分词 → 排序 → 哈希。**写入时算一次** |
| `version` | 自增整数，CAS 用。**不用时间戳**——毫秒精度不够，且系统时钟可回拨 |
| `provenance` | 来源：`sessionId` + `seq` + 原句引用，可点回原对话 |
| `merged_into` | 清洗痕迹，指向合并后的新条目。未合并为空 |

选 `storageDomain` 而不是自建 SQLite 的理由：它是 DSH 官方持久化路径，**每个 domain 只有一条写入链**（见 4.2），并且符合插件规范「keep plugin-owned data in a storage service found through inspection」。

---

## 3. 五个入口

### 3.1 会话侧 · 实时入口（每会话一组，N 工作区 × M 会话 = N×M 组）

| 序号 | 入口 | 事件模式 | 触发条件 | 职责 |
|---|---|---|---|---|
| ① | `agent/pre-step` | waterfall | `payload.step === 1` | 产出**初级语料** |
| ② | `agent/turn-stopping` | serial | 收轮边界 | 产出**初级语料** |
| ③ | `memory_write` 工具 | 工具调用 | 模型自主决定 | LLM 自主记忆 |

**① `agent/pre-step` 只在该轮第一步触发**：每轮开始 `phase.step` 重置为 0，第一步 `payload.step` 恒为 1。它是**每 step** 派发的钩子（不是每轮），所以必须自带 `step === 1` 判断。同步等待，返回的 `messages` 替换进入该步的内容。

**② `agent/turn-stopping` 是收轮边界**：`await` 之后才提交 `turn/end`，慢监听器直接推迟收尾。它只检查 `nextStep` 队列是否为空——即"还有活没干完"时不触发；"下一轮用户消息已排队"时照样触发、照样等。所以它不是"因为没活可干所以不阻塞"，而是"只在还不需要收轮时不触发"，一旦触发就会阻塞收尾。

**③ `memory_write` 工具**：模型自己决定记什么。**置信度范围完全开放，写入一律标「待复核」**，由主流程处理。

①② 是**初级语料与初筛**，③ 是模型的自主通道。三者都在主 agent loop 内，互相串行，不构成并发。

### 3.2 全局出口 · 主流程（全局只有一个）

三个入口（③ 注入式 / ④ 后台式 / ⑤ 旁挂式）收敛成**一个全局单例主流程**，串行处理「工作区 → 会话」。

```js
ctx.agents.create({
  sessionId: `tluo-memory-task-v1-${randomUUID()}`,
  meta: { origin: 'subagent' },
  agentOptions,
  signal,
})
```

| 项 | 做法 |
|---|---|
| 可见性 | `meta.origin: 'subagent'` 让客户端列表不渲染它——`sessionVisible()` 第一行就 `return false` |
| 收尾 | `await operation(agent)` → `await handle.dispose()` → `workspaceRegistry.archiveSession(id)` |
| 为什么必须归档 | 不归档就留在会话列表里。但归档必须等它跑完：`ArchivedSessionGate` 会沿 `parentSession` 链查祖先，已归档就拒绝任何 step |
| 调度 | 插件内**一条 Promise 链**，新任务挂链尾。全局只有一个，串行处理工作区 → 会话 |
| 跳过条件 | 活会话比 `session.seq`；历史会话比 `sessionPersistence.stat(id).revision`。**相等 = 一个字节都不读** |
| 任务 | 新增 / 核验 / 清洗 / 调整领域·置信度·有效性；并处理 ③ 写下的「待复核」 |

**为什么要造 agent 而不是纯 `ctx.llm.stream()`**：要工具循环。造 agent 拿到的是 DSH 完整的 loop（工具、历史、中止、状态），不用手写循环。代价是它会作为真会话落盘——用 `origin: 'subagent'` 隐藏 + 跑完归档来消除这个代价。

**为什么不再用 `runMaintenance`**：`runMaintenance` 必须借某个 agent 的活动槽。主流程改成全局单例后，它不隶属任何一个 agent，无法借槽。造独立 agent 是等价替代，且满足串行要求（一条 Promise 链）。

**无新增信息就跳过**：`session.seq` / `stat(id).revision` 相等即日志未变，直接跳过，不消耗 token。

---

## 4. 三条既定机制

### 4.1 A · 归一化指纹

写入时算一次归一化指纹存进字段。

**它不是去重**——两条照写。它做三件事：

1. 让**召回**能识别同源：同 `fingerprint` 的条目只取 `version` 最高的一条进上下文，重复不会被去重，但不会双份进上下文。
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

其余「同时跑」（多会话同时触发 / 主流程与主对话 / 跨工作区）不构成原子性冲突，只带来两个非正确性代价：**排队延迟**（同一 domain 一条写入链）与 **token 翻倍**（两个会话各调一次 LLM）。这两者都不是数据竞争。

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
| 在 `agent/turn-stopping` 里 await 长任务 | `await` 发生在 `turn/end` 之前，会推迟收尾；若再等主对话就互相等 |
| 在 agent 正 running 时 `runMaintenance` | 抛 `already has active work` |
| 在 `agent/pre-step` 里再 `await ctx.sessions.flush()` | `dsh-session-checkpoint-policy` 已在 pre-step flush，叠加会放大每一步等待 |
| 轮询 `agent/status` | 官方原文："Do not poll agent/status. whenIdle() does not mean one follow-up finished" |
| 用新的 `type` 追加会话事件 | 官方原文："Do not append session events with a new type" |

---

## 6. 召回（三条通道）

召回不是本阶段重点，但架构上已定形态：

| 通道 | 机制 | 性质 |
|---|---|---|
| **常驻** | `ctx.systemPrompt.section()` | 压缩免疫，容量最贵。只放指针与不可裁剪的约束 |
| **追加** | `agent/pre-step` 返回 messages，带 `source.kind` | KV-cache 友好，但会被 `compaction` 吃掉 |
| **按需** | 注册 `memory_search` 工具 | 不查不花钱，但模型得知道有指针可查 |

同 `fingerprint` 的条目只取 `version` 最高的一条进上下文。

> 第 ⑤ 格（触发与输入）尚未过，通道细节与预算均未拍板。

---

## 7. 技术底座（全部取自 DSH）

| 能力 | 用的是什么 | 备注 |
|---|---|---|
| 持久化 | `ctx.storageDomain` | 一个 domain，`KvTable`，单写入链 |
| 实时钩子 | `agent/pre-step`、`agent/turn-stopping` | waterfall / serial |
| 工具 | `ctx.tools` + `ctx.tools.guard()` | guard 是同步的 |
| 主流程 | `ctx.agents.create()` + `ctx.llm.stream()` | 造 agent、跑完归档 |
| 会话读取 | `ctx.sessions`（活会话）/ `ctx.sessionPersistence`（含历史） | 见 7.1 |
| 增量判据 | `session.seq` / `stat(id).revision` | 相等即跳过 |
| 工作区 | `ctx.workspaceRegistry` | `archiveSession()` |

### 7.1 两套会话 API 的区别（决定了采集口径）

| | `ctx.sessions.list()` / `get()` | `ctx.sessionPersistence.list()` / `open(id,'read')` |
|---|---|---|
| 范围 | 只含当前活着的 | 全量已落盘的，含已关闭的 |
| 能读 | `snapshotEvents()` 原始日志、`deriveMessages()` 模型实际所见、`surface`（压缩后节点） | 只有原始 `SessionEvent[]`，**无 surface、无 compaction 投影** |

**采集记忆必须用原始事件**：`deriveMessages()` 已被 `compaction` replace 掉，吃掉的部分永远采不到。

**绝不能对活跃会话开写句柄**——写句柄在 `JsonlWriter` 手里，被占直接抛 `SessionAlreadyOwnedError`。记忆落 `storageDomain`，也符合「Do not append session events with a new type」。

---

## 8. 仍未拍板

1. **`task` 域的 `domainKey = session.id`**：新会话 id 变了就匹配不上。要不要引入跨会话的任务身份？
2. **①② 产出的记忆要不要带「来源入口」标记**？不带的话存量里分不清哪些是初筛料。
3. **常驻层（`systemPrompt.section`）到底放什么、给多大预算**？第 ⑤ 格还没过。
4. **主流程用哪个 `agentPreset`，要不要挂工具**？

已排除的选项（记录在此，避免反复）：

- **自带小模型**：已放弃，全部复用主对话模型。
- **`runMaintenance` 做后台**：主流程改单例后不再适用。
- **跨进程锁**（plastic 那种 `BEGIN IMMEDIATE` 锁文件）：不需要，只服务单进程。
- **时间戳做版本**：毫秒精度不够，且时钟可回拨。
