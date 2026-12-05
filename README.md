# dsh-tluo-memory

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的分层记忆插件。
设计文档见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

> 状态：S1 + S2。会话侧三个实时入口（①②③）、审核（通过/拒绝）、对话 agent 的记忆工具、
> 主流程整理 agent（三个触发入口 + 十一个工具）、六类存量检查已通；
> 召回 / 加强 / 遗忘（S3）未实现，`recall` 档位等召回机制定下来再加。

## 它做什么

一条记忆从产生到可召回要走八格，本插件负责前六格：

| 入口 | DSH 钩子 | 时机 | 干什么 |
|---|---|---|---|
| ① 复核 | `agent/pre-step`（`step === 1`） | 每轮第一次进入 | 拿上一轮 ② 产的候选料 → 结合本轮用户消息复核：升级、补一条、或给已有记忆举旗 |
| ② 产料 | `agent/turn-stopping` | 每轮收尾前 | 从原始会话事件里切一轮物料 → 判「这轮在干什么」→ 产候选料（只存指针） |
| ③ 自记 | 工具 `memory_write` | 模型主动调用 | 对话 agent 自己写一条记忆（标「待复核」），或维护已有记忆 |
| ④ 主流程 | 三个触发入口 | 空闲 / 积压 / 定时 | 造一个整理 agent，跨会话读记忆库，做新增/核验/清洗/合并/判失效 |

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
| `manual` | 工具 `memory_s2_run` | — |

跑一次 = 新建会话 `tluo-memory-task-v1-<uuid>` → 挂预设 → 注入 persona → `tools.restrict` 限成 11 个工具
→ 投一句任务 → 等安静 → dispose → **归档**（不让它堆在会话列表里）。

整理 agent 的十一个工具：`memory_search` / `memory_get` / `memory_source` / `memory_save` /
`memory_update` / `memory_merge` / `memory_split` / `memory_question` / `memory_forget` /
`memory_confirm` / `memory_report`。对话侧只有 `memory_write` 与三个查看工具。

**六类存量检查**（`conflict` / `stale-fact` / `redundant` / `misplaced` / `vague` / `review-backlog`）。
其中 `review-backlog` 由程序算（纯日期算术），其余交给模型；`exception` 被删——我们的领域是层级，
跨层互斥是合法具体化，报出来全是噪声。

## 数据落在哪

六张表，全部走 DSH 的 `storageDomain`（domain 名 `tluo_memory`，version 2，兼容 v1）：

- `memories` —— 正式记忆（领域 / 置信度 / 有效性 / 指纹 / 版本 / 出处 seqRange / 举旗标记）
- `candidates` —— 候选料（只存 `sessionId + seqRange` 指针与一行摘要，不存原文）
- `progress` —— 每会话的处理水位（`lastProcessedSeq` / `lastVerifiedTurn`）
- `findings` —— 存量检查报出来的问题
- `runs` —— 主流程每次运行的留痕
- `s2state` —— 主流程的游标与上次运行时间

## 安装

```bash
plugin_manager action=install_bundle target="D:\\agent\\memory\\tluo-memory"
```

不要在插件包里写依赖安装步骤；宿主的 `plugin_manager` 负责接线。唯一的运行时依赖是 `zod`
（已在 `dependencies` 里，`npm install` 会装好）。

## 开发

```bash
# 单元测试：纯逻辑，不碰宿主
node test/unit.mjs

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
