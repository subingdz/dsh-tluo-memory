# 隐私与安全

> 适用版本：`0.1.0-beta.1`。本文说明 Tluo Memory 作为本地 DSH 插件把哪些数据存在哪里、在什么条件下会发给模型、owner 数据有哪些保护、审批轻提示会读取什么，以及当前版本明确不做哪些保证。它是行为说明，不是安全认证或合规评估结论；使用前请结合自己的 DSH 配置、模型服务商与操作系统环境判断。相关操作见[用户指南](user-guide.md)，备份与异常处置见[运维与恢复](operations.md)，设计细节见[架构说明](architecture.md)。

## 1. 数据流与存储位置

### 1.1 数据流总览

```text
DSH 会话日志（宿主管理）──只读解析──▶ 会话物料（片段、摘要、候选）
                                         │
                    ┌────────────────────┴─────────────────────┐
                    ▼                                           ▼
        S1 实时钩子（检测/审核/复核）                S2 整理（手动或自动触发）
                    │                                           │
                    └──────────────┬────────────────────────────┘
                                   ▼  仅在调用模型时
                    dsh 通道：经宿主 ctx.llm 旁挂调用、由 DSH provider 发出
                    或 worker 通道：纯 Node 子进程直连 s2WorkerBaseUrl（显式启用）
                                   │
                                   ▼  模型返回判断/工具调用
                  插件白名单工具与校验 ──▶ Store ──▶ DSH 本地存储域 tluo_memory
```

- 插件**只读取**用户会话日志，不向会话日志追加事件，也不把记忆写回对话记录；记忆与会话分离。S2 整理需要模型读写时，使用的是插件自己通过宿主创建的一次性任务会话，结束按规则归档；用户主对话内容不会被插件改写。会话日志解析依赖 DSH 的会话格式，升级 DSH 后需要回归。
- 插件的数据存储使用 **DSH 本地 storage domain `tluo_memory`**（通过宿主 `ctx.storageDomain.open` 打开），当前 schema version 9、共 14 张表。插件**不另起数据库、不启动外部服务，也不决定存储文件在磁盘上的具体目录**；实际位置、落盘格式与底层持久化由 DSH 宿主决定。因此备份与迁移的对象是 DSH profile 及其记忆存储，见[运维与恢复](operations.md)与[版本范围与已知限制](roadmap.md)。
- 插件不包含遥测、统计上报或自建远端服务。除下面第 2 节描述的模型调用与 DSH 宿主自身的行为外，插件不主动外发数据。当前不使用向量检索，也不调用 embedding 服务（`embedding` 字段保留但未启用）。

### 1.2 各存储表保存的内容边界

| 表 | 保存什么 | 不保存什么 / 备注 |
|---|---|---|
| `memories` | 记忆正文（最多 4000 字符）、摘要（最多 200 字符）、关键词（最多 10 个）、来源 `origin`（`owner` 人工或 `derived` 派生）、领域与 `domainKey`、`salience`、`confidence`、`validity`、`recall` 档位、版本号、`fingerprint`、`provenance`（来源会话 id 与起止序号）、`mergedInto`/`duplicateOf`/`archivedAt` 等状态字段 | 不保存模型密钥；`embedding` 当前不写入使用 |
| `candidates` | 从会话提取、尚未成为记忆的候选料（正文/摘要等）及来源指针、状态 | 属于会话派生的待审材料 |
| `pins` | owner 在「置顶」页维护的置顶提示文本（单条上限 `pinnedChars = 1000`）与元数据 | 置顶表对 S2 只读 |
| `feedback` / `feedbackstats` | S2/工具反馈记录、聚合统计；owner 在面板上的「有用 / 没用」自评以 `source='owner'`、`sessionId='owner-panel'`、稳定 id `fbo:<memoryId>` 保存 | owner 反馈不参与聚合统计与自动强化（见 3.4） |
| `mergeproposals` | 合并申请：涉及条目、拟合并正文/摘要、状态、决定记录 `decidedAt`/`decidedBy`/`decideNote`，以及 WAL 用的结果字段 | 申请本身不含密钥 |
| `splitproposals` | 拆分申请：提交时的 `sourceVersion`、`sourceFingerprint`、`sourceContent`（源记忆当时的正文），拟拆 `parts`、理由、状态、决定记录，以及 WAL 内部字段 `plannedPartIds`/`resultPartIds` | 由 owner 面板审批；`resultOf` 对调用方不返回 WAL 内部字段 |
| `runs` / `s2state` / `progress` / `bplans` | 整理运行记录（状态、角色、尝试、租约、任务快照、台账、写前意图、用量与护栏状态）、调度状态、游标/进度、B 计划 | B4 续跑字段保存在既有 `runs` 记录内，不新增表；写前意图随运行结束后清理或保留待核对 |
| `findings` | 整理发现/审计条目：对记忆的观察、建议与引用 | 涉及被遗忘记忆时按规则脱敏或清除，见 3.5 |
| `reinforce` | 反馈强化台账（哪些记忆的正/负反馈已应用），用于幂等 | 只记 id 与应用计数；owner 反馈不进入 |
| `forgetlog` | 遗忘墓碑：删除请求的 pending 意图与完成后记录的元数据（如记忆 id、时间、原因、计数），**不含正文** | 共享审计记录中的字面脱敏见 3.5 |

面板在浏览器端还会使用 `localStorage` 保存两项非记忆设置：面板语言偏好键 `tluo-memory.ui-language`（`auto`/`zh`/`en`）与审批轻提示已读键 `tluo-memory.approval-read`（已读的轻提示 key 列表）。**密钥不会写入 `localStorage`**，面板也不会把记忆正文缓存到 `localStorage`。

## 2. 何时会外发数据

### 2.1 触发条件

只有发生模型调用时，数据才会离开本机存储并交给所选通道。实际调用由配置与运行方式决定：

- **S1 会话侧实时整理**：会话轮次事件触发检测、审核、复核（`turn-stopping` 产料、`pre-step` 复核上一轮、审核即时进行）。只有解析到可用模型路由且调用发生时才会发请求；没有路由会跳过，而不是报错到主对话。
- **S2 整理**：三常驻角色（会话整理 `idle`、工作区整理 `backlog`、全库整理 `timer`）以及扫描、收尾、合并等辅助调用。可以由 owner 在面板手动启动；自动触发由 `s2AutoTriggers` 控制，**默认关闭**，开启后才会按配置的间隔/事件自动运行并产生用量。
- **独立 worker 通道**：仅在配置 `s2Executor='worker'` 且设置了 `s2WorkerBaseUrl` 时启用；默认 `s2Executor='dsh'`。worker 是单次请求的纯 Node 子进程，发送的是同样的整理/辅助模型请求，不额外扩大数据范围。
- 任何模型调用都会在本地用量账本记账；没有调用就没有外发，也没有 token 消耗。

### 2.2 发送哪些材料

模型请求只包含插件构造并裁剪过的材料（见 `src/llm.js`、`src/util/session-material.js`、`src/s2/material.js` 与各提示词），典型包括：

- 系统提示与角色/任务说明（仓库内 `src/prompts/` 等固定文本）；
- 会话片段、轮次文本或从会话提取的物料（S1 按轮次与配置上限裁剪；S2 按预算和批量配置选取）；
- 与任务相关的记忆、候选、置顶提示、申请或运行台账摘要；
- 工具定义与工具回执（模型可见的工具结果）；
- 本次调用的模型名、输出上限与（若配置）推理档位等参数。

并非无差别上传整份会话日志或整个记忆库；材料大小受 `detectMaxMaterialChars`、上下文预算、批量与分页配置等限制。但**被选中发送的片段仍然可能包含敏感内容**（会话原文、个人数据、代码、密钥等）。模型服务商如何记录、保留、训练或跨境传输这些数据，由该服务商与所选通道决定，插件无法控制。

### 2.3 默认 `dsh` 通道

`s2Executor='dsh'`（默认）下，所有辅助模型调用都通过宿主的 `ctx.llm.stream()` 作为旁挂调用发出，经 DSH 配置的 provider 到达模型服务商；数据流向、服务商侧日志与保留策略由 DSH 与该服务商决定。辅助调用使用派生的会话 id，不冒充原会话、不写入用户对话；模型输出只用于内部判断与存储。

**对主对话的影响**：插件不把辅助调用、记忆注入、审批内容或整理结果写进用户主对话的消息记录，也不改动主对话所用的模型路由（模型路由配置只影响本插件的辅助/整理调用；全局路由的解析顺序见 `src/llm.js`）。S1 钩子中的任何失败都被隔离，不得影响主对话。素材读取发送给模型属于外发行为，但不等于修改主对话。

### 2.4 显式启用的 `worker` 直连通道

开启方式：在运行配置中把 `s2Executor` 设为 `worker`，并填写 `s2WorkerBaseUrl`（OpenAI 兼容接口基址，如 `http://127.0.0.1:3425/v1`）与密钥环境变量名 `s2WorkerApiKeyEnv`（默认名 `MAGPIE_GATEWAY_KEY`，保存的是**变量名**而不是密钥值）。

- 父进程仍持有工具、权限、台账、预算、护栏与取消逻辑；每次模型请求由 `src/s2/worker-client.js` 拉起纯 Node 子进程 `src/s2/worker-entry.js`，把结构化请求经 stdin 交给它，子进程向 `s2WorkerBaseUrl` 的 `/chat/completions` 直接发普通（非流式）HTTP(S) 请求，密钥只放在 `Authorization: Bearer ...` 请求头里。子进程不加载 DSH、不加载本插件，也不经过宿主进程内的请求拦截（例如 billion-context 的拦截）；模型返回的 `tool_calls` 回到父进程按白名单逐个执行。
- 该通道**不强制 HTTPS**：`s2WorkerBaseUrl` 只校验以 `http://` 或 `https://` 开头。使用 `http://` 时，请求内容与 Bearer 密钥会以明文经过网络（本机回环除外）；请只指向可信端点，跨网络时使用 `https://` 并自行确认链路与证书校验（插件不做证书固定或额外传输加密）。
- 子进程继承父进程环境（会删除 `NODE_OPTIONS`，保留密钥环境变量），因此能读取配置指定的环境变量；启用前请确认运行环境可信，不要在共享或不可信机器上启用。

### 2.5 密钥与本地模型配置

- 插件配置中保存的是**模型路由**（provider/model 标识）与 worker 的地址、密钥环境变量名，不保存 API 密钥明文。通过 `dsh` 通道时的模型服务商凭据由 DSH 管理，插件不读取也不写入。
- worker 的 API 密钥由父进程环境传入子进程，子进程按 `process.env[s2WorkerApiKeyEnv]` 读取；缺失时显式失败（`worker API key env is missing: <变量名>`），不会退回空密钥继续请求。密钥不写入 stdout、模型消息、请求体、插件配置、运行台账或 `localStorage`，插件也不把它写进日志。
- 需要如实说明的边界：worker 失败时会把上游错误响应文本截断（约数百字符）作为错误信息返回，这类文本可能出现在错误提示或宿主机日志中；它通常不含请求头里的密钥，但可能包含服务商返回的其他信息。宿主机、中间代理与模型服务商仍可能记录请求内容与元数据。
- 插件不自行加密存储数据，也没有端到端加密。传输安全取决于通道：`https://` 由 Node 的系统 TLS 校验保护；`http://` 不加密；`dsh` 通道由宿主的 provider 传输与安全策略决定。静态数据保护依赖 DSH 存储所在磁盘/账户/操作系统的措施，见 6.2。

## 3. 权限与 owner 保护

### 3.1 owner 人工记忆的原文保护

owner 在面板中创建的人工记忆标记为 `origin='owner'`；置顶提示单独存 `pins` 表且对 S2 只读。对 `origin='owner'` 的记忆：

- **代理/系统路径不能改原文与关键元数据**：`src/store.js` 的 `OWNER_PROTECTED_FIELDS` 包括 `content`、`summary`、`keywords`、`domain`、`domainKey`、`fingerprint`、`origin`、`provenance`、`duplicateOf`、`mergedInto`。当 `actor !== 'owner'` 时，对这些字段的修改会被拒绝（报错 `owner manual memory <id> is read-only for agents: cannot change ...`）。代理仍可经正常整理调整 `salience`、召回档位 `recall`、`confidence`、`validity`、举旗/复核等元数据，但不会改动原文。
- **不能由代理归档、恢复或迁移**：`archiveMemory`/`unarchiveMemory` 在 `origin='owner'` 且 `actor !== 'owner'` 时抛错（`... is archived only by the owner; agents cannot archive or move it` / `... is unarchived only by the owner; agents cannot restore it`）。
- **不能由代理直接合并或拆分**：`memory_merge` 遇到人工记忆只会写一条 `pending` 申请；`memory_split` 对 `origin='owner'` 只会写拆分申请（`src/split-proposals.js`），不会新建或改动记忆。批准/拒绝只能在 owner 面板完成。首版的拆分申请在审批时**不能改写 `parts`**，只能批准或拒绝原申请。
- **不能由代理删除**：遗忘清理只自动删除 `origin='derived'`、未归档、已退场且超过保留期（默认 30 天）的派生记忆；`archivedAt` 非空与 owner 人工记忆绝不自动删除。owner 的显式遗忘只能通过面板/程序接口（`memory.owner.delete`、`manual.delete` 等）在 `confirm: true` 确认后执行，立即且不可恢复；该能力不注册为 agent 工具。
- 说明：这些是插件内针对 agent 工具与程序路径的约束，不是操作系统级隔离。能直接调用宿主 API 的其他插件、拥有存储目录读写权限的用户或进程、以及直接改存储文件的操作，不受此保护约束。

### 3.2 合并与人工拆分审批

- **合并**：agent 提交的 `memory_merge` 只是 pending 申请。owner 在「申请审批」页查看涉及条目与原文，可以修改合并后的正文再批准，或拒绝；批准前不修改任何记忆。批准后若涉及 owner 人工记忆，保留项升级为 `origin='owner'`，之后其原文仍只受 owner 控制。批准与拒绝都记录 `decidedAt`/`decidedBy`/`decideNote`。批准过程中若其他 pending 申请引用了被并入的条目，会自动被拒绝（因为已不可应用）。
- **拆分**：agent 只能为活跃的 owner 人工记忆提交 `splitproposals` 中的 pending 申请（记录源版本/正文/指纹与拟拆 `parts`，只保留白名单字段，域必须与源一致）；同一源/版本/相同 `parts` 的重复提交复用已有 pending。owner 只能批准原样的 `parts` 或拒绝；重复点击/并发/已决定会被拒绝，保证一次申请最多拆一次。
- 合并/拆分批准采用 WAL 意图与幂等推进：意图落盘后若中途崩溃，下一次 list/get/approve/reject/remove 会在锁内把意图推完；推不动（源条被改/被删/已退场/不再是人工条、parts 非法）时把申请标记为 `rejected`（`decidedBy:'system'`、附原因），源记忆保持现状、不留半成品。详见[架构说明](architecture.md)。

### 3.3 版本、指纹与过期判断

- 每条记忆带 `version` 与 `fingerprint`（正文/摘要/关键词等内容指纹）。面板编辑与 owner 操作提交详情版本，Store 在 `mem:<id>` 锁内校验 `expectVersion`，冲突时拒绝覆盖并要求刷新/重开详情后再操作。`memory_update` 等代理写入同样受版本校验约束。
- 拆分申请记录源记忆当时的 `sourceVersion`、`sourceFingerprint`、`sourceContent`；批准时若源条版本、正文或指纹任一与申请不一致，或源条已被删除/退场/不再是 owner 人工条，视为过期：返回 `MEMORY_SPLIT_STALE` 或按规则拒绝，申请保持 pending 或标记系统拒绝，**不覆盖源记忆**。审批页会提示申请无法批准及原因。
- 人工记忆一旦被合并（`mergedInto` 非空）、归档、失效或过时，仍可在面板查看与修订，但不再参与活跃召回，也不再显示「有用 / 没用」。

### 3.4 owner 反馈：只记录，不删除、不强化

面板详情里的「有用 / 没用」是 owner 的两态自评，可随时改评；它只写入 `feedback` 表中 `source='owner'`、`sessionId='owner-panel'`、稳定 id `fbo:<memoryId>` 的记录，不修改记忆正文、版本、置信度或有效性，也不删除记忆。`src/reinforce.js` 的聚合统计显式跳过 `source === 'owner'` 的行，因此 owner 反馈**不进入**自动强化（salience 调整）、举旗、晋升，也不进入 S2 的复核/审核物料；已合并、已归档、已失效或已过时的人工记忆不再提供该操作。删除记忆时相关反馈（含 owner 反馈）作为引用被级联清理。

### 3.5 遗忘与审计墓碑的边界

- 自动/显式遗忘删除记忆本体，并清理指向它的活跃引用（B 计划条目、反馈、反馈统计、强化台账、生成它的候选料、以它为唯一对象的 findings）；每条删除先写一条**无正文**的 pending 意图，清完引用、删完本体后才转为 complete 墓碑（`forgetlog`，不含正文），启动时还会重放未完成的删除意图。
- 共享审计记录（`runs`、仍涉及其他记忆的 `findings`）不整行删除，而是做**确定性的字面脱敏**：被遗忘记忆的 id 与长度 ≥ 12 字的正文/摘要原文（及其空白折叠变体）替换为「[已遗忘]」；其余仍存活记忆的正文与元数据不被修改。注意：短于 12 字的片段不会作为脱敏 token（避免误伤其他记忆的审计文本），且共享审计行仍保留运行描述与其他存活记忆的信息，因此「遗忘」不等于从所有历史记录中无痕抹除。
- 遗忘不是备份/导出的替代品；如需回退只能依赖你在操作前自行保留的 DSH profile/存储备份。

### 3.6 面板桥的白名单 RPC

面板与插件之间只通过 `POST /api/tluo-memory/rpc`（JSON，单次请求体上限 128 KiB）交互，不暴露任意 Store 方法或宿主服务：

- 入口校验同源（`Host`/`Origin`/`Sec-Fetch-Site`）、要求宿主连接准入；宿主认证不可用时返回 `503`（`host authentication required`），非同源返回 `403`，非 POST 返回 `405`，体过大 `413`，格式错误 `400`。响应带 `Cache-Control: no-store` 与 `Referrer-Policy: no-referrer`。
- 只按自有属性分派白名单动作，未知动作返回 `404 unknown action`：`ui.entryState`、`models.list`、`manual.list/save/delete`、`memory.list`、`memory.owner.review/edit/feedback/delete`、`pinned.list/set/remove`、`proposals.list/approve/reject/delete`、`splitProposals.list/approve/reject/delete`、`forget.preview/sweep/log`、`runs.list`、`run.start`、`usage.ack`、`run.resume`、`run.recheck`、`run.abandon`、`feedback.summary`、`approvalNotices.list`、`config.save`。新增动作必须同时考虑权限、投影字段与回归测试。
- 返回数据经过白名单投影：`publicMemory` 不含 `fingerprint`/`embedding` 等内部字段；`catalogMemory` 仅额外包含详情视图所需的 `provenance`、`migratedFrom`、`ownerFeedback` 等明确字段；`publicOwnerFeedback` 只含 `{rating, updatedAt}`；拆分结果不暴露预分配 id 等 WAL 内部字段。`config.save` 只修改宿主允许编辑的配置目标（`enabled` 只读）；`enabled=false` 时插件不注册接口。

## 4. 审批轻提示的隐私

「待审批轻提示」是在 DSH 窗口右下角显示待审批合并/拆分申请的小弹框：小弹框倒计时后收起为状态条，点「全部已读」后消失；由 `uiApprovalNotify` 控制，默认开启，关闭后既不轮询也不显示。它只存在于 DSH 页面内：

- **轮询生命周期**：客户端组件挂载时立即取一次，之后每 `APPROVAL_POLL_MS = 4000` 毫秒调用一次 `approvalNotices.list`；当页面不可见（`document.visibilityState === 'hidden'`）时跳过该次轮询；组件卸载（关闭/离开 DSH 面板）即清除定时器。它不创建后台进程、Service Worker 或定时任务，DSH 页面/进程不存活时不会轮询。
- **最小快照**：`approvalNotices.list` 只遍历 pending 的合并/拆分申请，返回 `{ enabled, total, pending }`，其中每条 pending 仅含 `key`（`merge:<申请id>` 或 `split:<申请id>`）、`kind`（`merge`/`split`）、`id`（申请记录 id）、`createdAt`，按创建时间由新到旧排列。**不返回**正文、摘要、源记忆 id、拆分 parts、指纹或理由等内容字段。
- **本地已读**：已读的轻提示 key 存在浏览器 `localStorage` 的 `tluo-memory.approval-read` 键中，刷新/重挂载后不重复弹窗；新出现的 pending 会再次提示；批准或拒绝后下一次轮询会自动移除。已读记录只含申请 id 组成的 key，不含记忆内容。
- **不调用系统通知**：当前实现不调用系统通知 API、不申请通知权限、不弹系统级通知；提示只绘制在 DSH 窗口内，点击跳转通过宿主的面板选择接口（`layout.selectPanel`）进入「申请审批」页签。对 DSH `0.3.0-rc.5` 已安装源码的核对确认 `ctx.locale` 可用，但本插件未使用任何系统级通知/推送接口。
- 关闭或禁用提示后，待审批申请仍会在「申请审批」页签中显示；轻提示只是提醒，不参与审批权限（批准/拒绝仍需要 owner 通过面板 RPC 发起）。

## 5. 护栏与崩溃安全

### 5.1 单宿主单写者前提

- 插件使用进程内键锁（`withKey` 等）串行化对同一条记忆/运行/申请的操作；B4 续跑用运行记录内的租约与 `attempt` 做 fencing，只有当前 attempt 的写入才被接受（过期写入报 `STALE_ATTEMPT`）。这些保证都建立在**同一时间只有一个宿主进程写入这一份存储**的前提上。
- 本版本**不提供**跨宿主、跨进程、网盘同步目录或多 profile 之间的互斥：同时多开宿主操作同一存储、手动复制 profile、直接改共享存储文件、或把存储放在会并发同步的云盘目录，都可能绕过锁与 fencing，导致重复写入或核对错误。这类场景不在保护范围内。需要并行使用时请使用相互独立的 DSH profile/存储副本并明确取舍。

### 5.2 WAL 写前意图与崩溃恢复

- **写工具先写意图再产生副作用**：S2 的写工具在真正修改业务数据之前，必须先把意图以 strict + fenced 台账写入持久化；写意图失败则**绝不执行**原操作并置台账阻塞。崩溃后 `reconcileIntent` 只读取当前 Store 业务状态，推导 `applied` / `not-applied` / `unknown` 三种结论，不调用模型、不执行新的业务副作用：`applied` 才自动补齐回执与计数（幂等，不重复累加）；`not-applied` 清除意图后可重试；`unknown` 保留意图、标记 `state='unknown'` 并 fail-closed 停在 `needs-review`，**绝不自动重放**。
- 处于 `needs-review` 的运行需要 owner 在运行页明确核对后继续（`run.resume`/`run.recheck`）或放弃（`run.abandon`），不会自动放行。已成功落盘的 `memory_report` 保持 `completed`；若同一 attempt 随后采样到超额用量，只标 `guardPaused` 并按自动退避/熔断记账，不把已完成报告改成另一终态。
- 已知局限：`memory_update` 结果已写入记忆但回执未落盘时，恢复以库内值为准、不重放同参更新，因此计数归属可能略少。合并/拆分申请与遗忘删除同样采用意图 + 幂等推进（见 3.2、3.5），但依赖上述单写者前提。
- 这些机制保护的是「崩溃/重启后的收敛与不重复」，不是对恶意并发写入或磁盘损坏的完整防护。

### 5.3 用量护栏只是本地估计

- 插件维护自己的本地用量账本（`s2state.usage`/`usageGuard`、`runs.usage`/`runs.ledger`）与预算/护栏：估算时把未缓存输入按 ×1、缓存读按 ×0.25、缓存写按 ×1.25、输出按 ×5 折算为等效 token；当实际等效用量超出预测基线约 3 倍且多出至少 10 万等效 token 时暂停自动/后续调用，等待 owner 确认（`usage.ack` 把基线抬升到当前实际值）后再继续。自动触发有退避（5 分钟到 6 小时）与连续失败 3 次的熔断；手动运行不受退避阻塞，但同样遵守费用暂停。
- 该折算权重是本项目通用的**本地保守估计**，未用任何真实服务商账单校准，也不等于账单或配额：实际扣费、缓存计价、赠送额度与限额以模型服务商账单/控制台为准。模型未返回 usage 时按输入估算加满额输出保守记账。插件账本只是本地记录，不构成退款或计费依据。
- **已消费的模型 token 不可退**：护栏只能暂停后续调用，无法撤回已经发出的请求或已经产生的费用；暂停、放弃运行也不会退还已消耗的 token。是否开启自动触发、是否手动运行、选择哪个模型通道由 owner 决定并承担费用。

## 6. 使用建议

### 6.1 备份与升级

- 正式版前接口、配置与存储结构可能调整。升级插件、修改 schema 相关版本或大改配置前，先按[运维与恢复](operations.md)备份 **DSH profile 与记忆存储**。当前版本没有内建的备份、恢复、导出或跨机迁移工具；需要自行复制/归档 DSH profile 与存储目录，并在恢复前确认宿主已停止写入、版本兼容。
- 恢复旧备份时注意：插件不保证旧版本代码能读取由更新 `DOMAIN_VERSION` 写入的数据；降级/回滚前先确认版本兼容性。

### 6.2 限制访问权限

- 记忆正文、候选与会话片段都是明文保存在 DSH 存储中（插件不额外加密）。请依靠操作系统账户权限、磁盘/目录访问控制以及按需的全盘加密来限制能读取 DSH profile 与存储的人或进程；不要把 profile/存储放在共享目录或会被同步到他人空间的云盘目录中。
- 插件对 owner 记忆的保护只覆盖插件自己的工具与程序路径，不能防止拥有宿主/存储/Debug 权限的本机用户或其他插件读取数据。

### 6.3 谨慎开启自动触发与直连通道

- `s2AutoTriggers` 默认关闭。开启前先在「运行配置」核对模型路由、预算与触发间隔，并了解每次自动整理都会调用真实模型、发送 2.2 所述材料并产生用量。
- 涉及费用或风险的配置项在面板中带有风险提示（`config-meta.js` 标注 `cost` / `disable-s2` / `danger`，如 `s2AutoTriggers`、`s2AllowRevert`、`s2Enabled`）；保存会经插件预校验与宿主 `editor.edit` 合并，可能需要确认后才生效，保存后按宿主的插件/配置生效方式（部分项需重载或重启插件）生效。不要在未确认后果时修改启用 worker、允许回退或自动触发等高影响项。
- worker 密钥只放在宿主进程可见的环境变量中，变量名通过 `s2WorkerApiKeyEnv` 配置；不要把密钥写进插件配置、文档、Issue、聊天或记忆内容。密钥只通过 `Authorization` 头发送，但 URL 使用 `http://` 时不加密；优先 `https://` 且仅指向可信端点。

### 6.4 报告问题与敏感数据

- 问题反馈入口见仓库 [README](../README.md) 与 [doc/README.md](README.md) 中列出的 Issue 地址（`https://github.com/subingdz/dsh-tluo-memory/issues`）。提交 Issue 或 Discussions 时**不要粘贴** API 密钥/令牌、记忆正文或摘要、会话原文、模型请求/响应全文、完整 `DSH_HOME`/profile 路径或含个人信息的日志；用占位内容与最小复现替代，必要时只描述数据结构与错误码。
- 怀疑存在密钥或记忆数据泄露时，优先停止自动触发、关闭插件与 worker 通道、轮换相关密钥，并在本地处置数据（owner 可在面板永久删除相关记忆；注意不可恢复）。若问题涉及安全漏洞或敏感数据，不要在公开 Issue 里贴细节或真实数据；请按仓库中实际存在的安全政策/私下渠道与维护者协调（仓库未声明时，可先以不含敏感细节的方式联系维护者询问私密报告方式）。**本文不提供也不编造任何邮箱、安全政策或漏洞赏金承诺。**

## 7. 边界与不夸大的部分

- Tluo Memory 是运行在 DSH 里的**本地插件**，不是安全边界产品、密钥管理产品或合规套件。它不提供端到端加密、租户隔离、多用户权限、细粒度访问审计、静态加密或防篡改日志；不要把它当作保护敏感数据的唯一控制措施。
- 数据保护实际取决于：DSH 宿主与存储实现、操作系统账户与磁盘权限、所配置的模型通道与网络、模型服务商的隐私与保留政策，以及用户自己的配置与备份习惯。插件内的 owner 保护、审批白名单、轻提示最小快照、WAL 幂等与用量护栏，都是在这一环境内降低误操作与意外外发的机制，而不是对恶意本机代码、其他插件、宿主漏洞或远端服务商行为的防御保证。
- 单宿主单写者前提、共享审计的字面脱敏范围（≥ 12 字片段）、`memory_update` 回执缺失时计数可能略少、本地护栏不等同账单等限制，详见[版本范围与已知限制](roadmap.md)与[架构说明](architecture.md)；任何关于「不会失败」「不会泄露」「费用可控」的绝对保证都超出了当前版本的能力。
