# 开发与测试

> 适用版本：`0.2.0-beta.2`。本文面向维护者与贡献者，说明技术栈、仓库结构、本地验证方式、改动约定和文档维护流程。用户侧操作见[用户指南](user-guide.md)，行为与设计见[架构说明](architecture.md)，逐项配置见[配置参考](configuration.md)。

## 技术栈与运行要求

| 方面 | 约定 |
|---|---|
| 模块形态 | 裸 ESM（`package.json` 的 `"type": "module"`），**无构建、无转译、无打包**；修改源码后直接运行测试即可 |
| 宿主 | DeepSeek Harness（DSH）插件，`engines.dsh` 声明 `^0.4.0-rc.1`；当前已在 DSH `0.4.0-rc.1` 上核对过相关行为。DSH 0.3.x 请使用 `0.2.0-beta.1`；升级宿主后要先同步 `package.json`、`package-lock.json` 与文档中的范围并重新验证，不能依赖版本豁免 |
| Node 版本 | `engines.node` 声明 `>=20`，这是运行插件代码的最低要求；**测试运行时版本另有要求**，见下表 |
| 运行时依赖 | 只有 `zod`（`^3.25.76`）。`@deepseek-ai/cordis`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-storage-domain`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery` 是 `optional` 的 peer 依赖，由已安装的 DSH 提供，仓库不复制宿主包 |
| 测试依赖 | 没有 `devDependencies`，没有 `scripts` 段（没有 `npm test`、`npm run build`、`npm run lint` 之类的脚本）。测试直接用 `node test/<文件名>.mjs` 运行 |
| 浏览器面板 | `client.js` 是无需构建的浏览器 ESM 模块，经宿主的 `window.__ModuleLoader__`（`id: 'dsh-tluo-memory'`）加载，只用 `require('react')`，不含 JSX；样式以字符串形式写在同一个文件里 |
| 插件声明 | `package.json` 的 `main` 指向 `src/index.js`；`dsh.bundle.patch` 指向 `cordis.patch.yml`；`dsh.client.platform` 为 `web`；`exports` 暴露 `.`、`./client`、`./package.json` |
| 发布内容 | `files` 包含 `src`、`client.js`、`doc`、`cordis.patch.yml`、`README.md`、`LICENSE`；`doc/` 目录随 npm 包发布，并与仓库内文档保持同步 |

运行时版本与测试运行时的区别：

- **纯离线测试**（`unit`、`ui-client`、`audit-core`、`audit-lifecycle`、`audit-ui`、四套 `audit-b4-*`）可在 Node >= 20 下运行；它们不需要宿主运行时，但 `store.js`/`schema.js` 会导入 `zod`，所以仓库里要先有 `node_modules/zod`（在仓库根执行 `npm ci` 或 `npm install` 即可；`package-lock.json` 锁定版本）。
- **`test/e2e.mjs`** 需要读取多帧 zstd 压缩的会话日志（`zlib.zstdDecompressSync`），因此需要 Node >= 24 的 zstd 支持。本机 PATH 默认的 Node 22.13.1 不带 zstd，直接运行会报 `no suitable session found`——这不是业务失败，请改用下面带 zstd 的 Electron Node 运行时执行。
- **需要宿主包的测试**（`plugin-smoke`、`s2-run`、`compaction-engine`、`audit-b4-cross-process`、`scripts/validate-store.mjs`）必须用已安装 DSH 自带的 Electron Node 运行时（`ELECTRON_RUN_AS_NODE=1`，Node >= 24）并带 `--import ./test/asar-loader.mjs`，由它把 `@deepseek-ai/*` 与 `zod` 解析到 `app.asar` 内的真实安装位置。`test/asar-loader.mjs` 里的 asar 根路径是**安装位置相关**的（当前写死为本机 `D:/software/DeepSeek Harness/resources/app.asar/dsh/`），换机器前要按本机 DSH 安装位置调整。

## 仓库目录地图

```text
tluo-memory/
├─ package.json / package-lock.json   包清单、唯一运行时依赖 zod、DSH 插件声明
├─ cordis.patch.yml                   打包补丁：compaction-basic 配置 + insert 本插件
├─ client.js                          浏览器面板、样式、i18n 字典、审批轻提示与轮询（无构建）
├─ README.md                          项目主页：安装、面板速览、配置分组、数据与隐私、维护者注意事项
├─ LICENSE                            MITNC-1.0 自定义许可（条款以该文件为准）
├─ .gitignore / .gitattributes        忽略 node_modules/、.probe/、*.log、.DS_Store
├─ scripts/
│  └─ validate-store.mjs              只读全量校验真实存储（改 schema / 升版本前用）
├─ doc/                               仓库内中文文档（随 npm 包发布，索引见 doc/README.md）
├─ src/                               宿主侧 ESM 源码
└─ test/                              可直接运行的 .mjs 测试与辅助脚本
```

### `src/` 顶层文件

| 文件 | 职责 |
|---|---|
| `index.js` | 插件入口 `apply(ctx, config)`：打开存储域、装配 Store、注册钩子/工具/桥、启动定期遗忘清理；`inject` 显式声明所依赖的宿主服务 |
| `config.js` | 用 `@deepseek-ai/schemastery` 定义的 `Config`：默认值、取值范围、字段说明 |
| `config-meta.js` | 面板「运行配置」的字段元数据：分组、标签、说明、步进、边界、`risk` 风险标记、只读/隐藏项，以及 `validateConfigPatch` 预校验 |
| `domain.js` | 存储域声明 `defineDomainLocal`（名称、版本、兼容版本、`invalidRecords: 'backup-and-skip'`、各表 schema） |
| `schema.js` | zod 记录 schema、`DOMAIN_NAME='tluo_memory'`、`DOMAIN_VERSION=9`、`DOMAIN_COMPATIBLE=[1..8]`、14 张表清单与 `LIMITS`/`SPLIT_PROPOSAL_LIMITS` |
| `store.js` | 所有持久化操作与锁（`withKey`/`withLocks`）：记忆增删改合并拆分、owner 保护字段、版本冲突、遗忘持久意图与恢复、B4 fenced 台账写入 |
| `hooks.js` | 会话侧 S1 实时入口编排（产料、审核、复核），任何失败都不影响主对话 |
| `llm.js` | 辅助模型调用：全部走 `ctx.llm.stream()` 旁挂调用；模型路由槽位与别名（`MODEL_ROUTE_SLOTS`/`MODEL_ROUTE_ALIASES`）、最低推理档探测、宽松 JSON 解析 |
| `detect.js` / `audit.js` / `verify.js` | S1 三个判断环节的提示词与结果归一化（纯逻辑） |
| `reinforce.js` | 反馈强化闭环（纯程序、不调模型）：按判定分数调 salience、自动举旗/晋升；owner 反馈不参与 |
| `manual.js` / `pinned.js` | owner 人工记忆（`origin='owner'`）与置顶提示的程序 API；不作为 agent 工具开放 |
| `merge-proposals.js` / `split-proposals.js` | 人工记忆合并/拆分的待审批申请与 WAL 崩溃恢复；agent 只能提交 pending，批准/拒绝只在 owner 面板 |
| `forget.js` / `forget-sweeper.js` | 受控遗忘：自动清理已退场的派生记忆、owner 显式遗忘程序接口、轻量定时清理器；墓碑无正文 |
| `ui-bridge.js` | 面板 RPC 桥：`/api/tluo-memory/rpc`，同源与宿主连接准入检查、动作白名单、字段投影（`publicMemory`/`catalogMemory` 等） |
| `maintenance.js` | 面板维护类只读/管理 API |
| `usage-guard.js` / `usage-duty.js` | 用量护栏与每日用量职责（缓存感知折算、基线、暂停判断） |

### `src/` 子目录

| 目录 | 内容与职责 |
|---|---|
| `src/s2/` | S2 整理子系统。`scheduler.js` 调度与 runs/续跑/重试；`runner.js` 创建与运行一次性任务会话、归档任务会话；`task.js` 任务提示与状态机；`roles.js` 三常驻角色；`queue.js` 去重与串行；`tools.js` S2 工具定义与权限；`material.js` 物料收集与裁剪；`sources.js` 工作区/会话来源；`budget.js` 预算与每日用量账本；`ledger.js` 运行台账；`intents.js` B4 写前意图 WAL 与核对器；`compaction.js` S2 任务会话压缩策略；`scan.js`/`tidy.js`/`merge.js`/`archive.js`/`score.js` 全库体检、收尾、合并计划、归档与打分；`triggers.js` 自动触发；`prompts.js`/`mid.js` 提示与常量；`worker-entry.js`（纯 Node 子进程发模型请求）、`worker-client.js`（父进程每次请求拉起子进程）、`worker-loop.js`（worker 执行器的工具循环） |
| `src/recall/` | `resident.js` 常驻召回（置顶与活跃记忆入选）、`passive.js` 被动召回工具与预算 |
| `src/tools/` | 对外注册的工具：`memory-write.js`（`memory_save` 等写入）、`migrate.js`（迁移）、`s2-admin.js`（S2 管理工具）；S2 专用工具定义在 `src/s2/tools.js` |
| `src/util/` | `cas.js` 键锁；`bucket.js` 分桶；`fingerprint.js` 文本指纹与分拣；`log.js` 日志前缀封装；`session-material.js` 会话日志只读解析与物料裁剪 |
| `src/prompts/` | 常驻整理角色（idle / backlog / timer）、工作区整理、全库扫描/收尾/合并等提示词 markdown，用 UTF-8 读取 |

### `test/` 文件

| 文件 | 类型 | 说明 |
|---|---|---|
| `unit.mjs` | 离线、无宿主 | 纯逻辑单测，零宿主依赖 |
| `ui-client.mjs` | 离线、无浏览器 | 在 `vm` 中加载 `client.js` + 极简 React 桩，测面板交互 |
| `audit-core.mjs` / `audit-lifecycle.mjs` / `audit-ui.mjs` | 离线 | 审计回归（核心不变量、生命周期与用量、UI 桥与投影） |
| `audit-b4-core.mjs` / `audit-b4-wal.mjs` / `audit-b4-resume.mjs` / `audit-b4-wal-recovery.mjs` | 离线 | B4 续跑：fencing/台账、写前意图核对、续跑闸门、崩溃恢复 |
| `audit-b4-cross-process.mjs` | 宿主 Electron Node | 真实子进程跨进程续跑验收（需 asar loader） |
| `e2e.mjs` | 离线，需 zstd | S1 端到端冒烟：用真实会话日志离线重放 + 假 llm/storage，不联网、不调模型 |
| `plugin-smoke.mjs` | 宿主 Electron Node | 离线插件装载冒烟：用假的最小 `ctx` 把真实插件 `apply` 起来（需 asar loader） |
| `s2-run.mjs` | 宿主 Electron Node | S2 主流程离线集成测试：不接真模型/真宿主存储，但用真实 Cordis/ToolsService 与 `defineTool`（需 asar loader） |
| `compaction-engine.mjs` | 宿主 Electron Node | 对真实已安装的 `BasicCompactionEngine` 做策略契约验证：解析后配置必须启用 `retainTail:true`、`retainRatio:0.16` 等；不调模型（需 asar loader） |
| `asar-loader.mjs` | 测试辅助 | ESM 解析钩子：把 `@deepseek-ai/*` 和 `zod` 解析到 `app.asar` 内的宿主安装位置 |
| `ab.mjs` | 维护者脚本 | S1 的 A/B 对照验证：`--dry` 用物料估算 token 不调模型；`--live` 会真实调用模型并产生用量，**不属于默认测试套件** |

## 本地准备与验证

### 准备

1. 在仓库根执行 `npm ci`（或 `npm install`），安装唯一的运行时依赖 `zod`。不需要构建步骤。
2. 确认本机已安装 DSH，并记下它的可执行文件路径（示例为 `D:\software\DeepSeek Harness\DeepSeek Harness.exe`）。
3. 如换机器运行宿主测试，先按本机 DSH 安装位置修改 `test/asar-loader.mjs` 中的 `ASAR_ROOT`。
4. 测试不会读写 live profile；真实模型自测须使用隔离的 `DSH_HOME`/profile 与合成数据，详见下文「测试数据不要污染 live profile」。

### 离线测试：命令、数量与覆盖

在仓库根逐条运行，或以任意顺序跑完后确认每条退出码为 0：

```powershell
node test/unit.mjs
node test/ui-client.mjs
node test/audit-core.mjs
node test/audit-lifecycle.mjs
node test/audit-ui.mjs
node test/audit-b4-core.mjs
node test/audit-b4-wal.mjs
node test/audit-b4-resume.mjs
node test/audit-b4-wal-recovery.mjs
node test/e2e.mjs   # 需要带 zstd 的 Node（>= 24）；否则放到下一节的 Electron 运行时里跑
```

当前基线数量与覆盖范围（数量随功能增长而变化，修改测试时同步更新本表与 README）：

| 测试 | 计数 | 覆盖什么 |
|---|---|---|
| `test/unit.mjs` | 132 项断言 | 纯逻辑单测（零宿主依赖）：会话物料解析与裁剪、检测/审核/复核归一化、Store 与 owner 保护字段、锁、队列、模型路由与槽位/别名、配置元数据键数与默认值对齐、schema v9、任务压缩策略、运行台账、worker 子进程/循环、拆分申请与 owner 反馈等 |
| `test/audit-core.mjs` | 31 项断言 | 确认原子性、合并的锁内派生、遗忘的持久意图与恢复、反馈凭据等核心不变量 |
| `test/audit-lifecycle.mjs` | 55 项断言 | 扫描/归档/超时/游标/动态窗口预算、缓存感知用量护栏、按环节用量与持久日历史、全库分页批次 |
| `test/audit-ui.mjs` | 43 组 | 面板桥与数据投影：常驻标签、预算 0、运行状态持久字段、续跑/放弃/护栏确认与 intent 核对桥接、运行批次、合并/拆分申请、按环节用量、owner 记忆审批与两态反馈、审批轻提示最小快照 |
| `test/ui-client.mjs` | 30 组 | 无需浏览器的客户端交互：i18n 与 raw 边界、统一「申请审批」页加载/筛选/徽标、审批轻提示倒计时→状态条→全部已读与本地已读持久化、查询分页、置顶提示、owner 反馈、运行页入口与续跑操作等 |
| `test/audit-b4-core.mjs` | 31 项 | 执行权租约 fencing、任务快照、续跑尝试与累计用量、完成收尾 |
| `test/audit-b4-wal.mjs` | 23 项 | 写前意图：常见写工具的 `applied` / `not-applied` / `unknown` 核对、不可重放判定与状态迁移 |
| `test/audit-b4-resume.mjs` | 12 个场景 | 调度：重启对账、手动/自动续跑闸门、退避熔断与护栏、放弃与并发请求 |
| `test/audit-b4-wal-recovery.mjs` | 11 项 | 崩溃恢复：写前意图在部分成功、业务冲突、恢复失败与待核对状态下的收敛 |

说明：

- `unit.mjs` 与 `ui-client.mjs` 不需要安装宿主包，但需要 `node_modules/zod`。`ui-client.mjs` 用 `vm` 与极简 React 桩仿真渲染，**不是真实浏览器或 Electron 窗口验收**。
- `e2e.mjs` 是离线冒烟：真实会话日志离线重放 + 假 llm/storage，不联网、不调用模型；输出 `SMOKE OK`。`plugin-smoke.mjs` 输出 `PLUGIN SMOKE OK`，`s2-run.mjs` 输出 `S2 RUN OK`，`compaction-engine.mjs` 输出 `COMPACTION ENGINE OK`；这些是测试脚本的完成标记，不代表真实 GUI 视觉已验收。
- 测试输出里的 `test abort` 与 `s2 agent never called memory_report` 警告是集成测试刻意覆盖的中止/无报告路径，不是失败；以退出码 0 和最终完成标记为准。

### 宿主 Electron Node 测试与跨进程验收

需要本机 DSH 的 Electron 运行时。PowerShell 中设置 `ELECTRON_RUN_AS_NODE=1`，并用 `Start-Process -Wait -PassThru` 配合 `-RedirectStandardOutput` / `-RedirectStandardError` 获取输出与退出码（Windows 上直接 `& "<exe>" ...` 可能因 GUI 子系统捕获不到输出）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$exe = 'D:\software\DeepSeek Harness\DeepSeek Harness.exe'   # 按本机安装位置修改
$outDir = Join-Path $env:TEMP 'tluo-memory-test'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

foreach ($t in 'e2e', 'plugin-smoke', 's2-run', 'compaction-engine', 'audit-b4-cross-process') {
  $out = Join-Path $outDir "$t.out.log"
  $err = Join-Path $outDir "$t.err.log"
  $p = Start-Process -FilePath $exe -Wait -PassThru `
    -ArgumentList '--import', './test/asar-loader.mjs', "test/$t.mjs" `
    -RedirectStandardOutput $out -RedirectStandardError $err
  "$t exit=$($p.ExitCode)  stdout=$out  stderr=$err"
}
```

要点：

- 需要宿主包（`@deepseek-ai/*`）的测试要带 `--import ./test/asar-loader.mjs`，否则从仓库根直接运行会报找不到 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery` 等包。`e2e.mjs` 本身不依赖 `@deepseek-ai/*`，只需要带 zstd 的运行时，用上面的写法与其他几套一起跑也没有副作用。
- 一次只看一套时，可写成同样的 `Start-Process` 或 `& $exe --import ./test/asar-loader.mjs test/<name>.mjs` 后检查 `$LASTEXITCODE`；需要稳定抓取输出时优先 `Start-Process`。
- `audit-b4-cross-process.mjs` 是**跨进程**验收：在真实子进程里使用宿主真实 `JsonStorageBackend` + `DomainFacility`，按「写库前中断 → 新进程对账并续第 2 次尝试」和「已报告但未收尾 → 新进程完成收尾且不再调模型、旧 attempt 写入被拒」等阶段验证续跑；子进程在关键持久写入后被强制终止，父进程只读真实落盘事实。它较慢，但仍属于合并前的推荐检查项。
- 本机运行时参考：Electron Node 24.22.3（带 zstd）上四套 Electron 测试与跨进程验收均曾以退出码 0 通过。记录中的完成标记只证明离线/运行时回归通过，**不证明真实 Electron 窗口中的面板视觉、响应式与人工交互已验收**；这些仍列在[版本范围与已知限制](roadmap.md)中。
- `scripts/validate-store.mjs` 用同一套 Electron Node + asar loader 运行（`--import ./test/asar-loader.mjs scripts/validate-store.mjs`），只读地全量校验本机 DSH 存储并打印结果，不修改文件。改 schema 或升 `DOMAIN_VERSION` 之前应确认失败数为 0，原因见下文「存储 schema 变更」。

## 开发约定

### 配置键

配置只有一个来源体系，但要同步下列位置：

1. **`src/config.js`**：在 `Config`（schemastery）中定义键、类型、默认值、取值范围和字段注释；这是运行时实际使用的类型与默认值来源。
2. **`src/config-meta.js`**：在 `FIELDS` 中补充面板元数据（`group` 分组、`label`、`description`、`type`、`default`、边界/步进、`options`、`risk`、`editable: false` 等）。注释明确：它「是给 owner 看的安全边界，不是第二份 schema」；键集合与默认值由单测与 `config.js` 对齐校验。分组在 `CONFIG_GROUPS`。会花钱或危险的项要标 `risk`（已用值：`cost`、`disable-s2`、`danger`）；`enabled` 为 `editable: false`，只能在 DSH 插件管理或 profile 中关闭。
3. **最终校验与保存**：`src/ui-bridge.js` 的 `config.save` 先检查配置目标 `writable`，再调用 `validateConfigPatch(patch, config)` 做预校验，经宿主的 `editor.edit` 合并保存；宿主拒绝或回滚时返回 `配置保存失败（宿主拒绝或回滚）：...`；空补丁返回 `unchanged`，成功返回 `{status:'saved', changed}`。跨字段约束（例如 `s2WorkerBaseUrl` 在启用 worker 时的必填/格式要求，以及本地模型直连配置）必须在这些校验与注释中写清楚，不能只靠面板禁用按钮。
4. **测试同步**：`test/unit.mjs` 中有配置键总数（当前 62 键）、可见控件数（58 个可见控件 + 4 个隐藏模型键）与默认值对齐的断言；新增/删除键后要更新这些断言，并确认 `test/audit-ui.mjs`、`test/ui-client.mjs` 中的配置保存/交互用例仍然成立。
5. **文档同步**：`doc/configuration.md` 的逐项表格、README 的配置分组与键数说明、以及需要时的[用户指南](user-guide.md)（面板可见项）与[运维与恢复](operations.md)（费用/风险项）。README「维护者注意事项」也要求改动后核对 62 键/8 组的说明。

新增配置键的最小步骤：先在 `config.js` 定义（带默认值、边界、说明）→ 再在 `config-meta.js` 定义元数据与分组/风险 → 需要跨字段校验则在 `config-meta.js` 的 `validateConfigPatch` 或 `config.js` 中实现 → 更新 `unit.mjs` 的计数/默认值断言和 `ui-client.mjs`/`audit-ui.mjs` 的相关交互回归 → 更新 `doc/configuration.md`、README 配置分组与键数，涉及费用或数据外发时更新[隐私与安全](privacy-and-security.md)与[运维与恢复](operations.md)。

### 存储 schema 变更规则

- 存储域：`tluo_memory`，当前 `DOMAIN_VERSION = 9`、`DOMAIN_COMPATIBLE = [1, 2, 3, 4, 5, 6, 7, 8]`，共 14 张表（`memories`、`candidates`、`progress`、`findings`、`runs`、`s2state`、`bplans`、`pins`、`feedback`、`feedbackstats`、`reinforce`、`forgetlog`、`mergeproposals`、`splitproposals`）。域声明由 `src/domain.js` 的 `defineDomainLocal` 生成，`src/schema.js` 的 `TABLES` 提供每张表的 `valueSchema`，`invalidRecords: 'backup-and-skip'`。
- **兼容读取，不写迁移代码**：宿主打开旧数据时，缺失的表视为空；已有记录逐条用当前 `valueSchema`（zod）校验，缺少的新增可选字段由 zod 默认值补齐。因此「给现有记录增加带默认值的可选字段」不需要升版本，也不需要写迁移脚本。`DOMAIN_VERSION = 9` 时仅在既有记录内追加了拆分申请表（新表）与 B4 的可选运行字段/台账结构。v1–v8 旧数据仍兼容读取。
- **何时升级 `DOMAIN_VERSION`**：新增表、改变既有字段的语义/类型、或任何无法由当前 `valueSchema` + 默认值兼容读取的破坏性变更，都要提升 `DOMAIN_VERSION`，必要时调整 `DOMAIN_COMPATIBLE`，并在[架构说明](architecture.md)（存储表）、[版本范围与已知限制](roadmap.md)、README「数据与隐私」中同步版本号与表数。只给 `runs` 记录内部新增续跑/用量/意图字段这类「可选 + 有默认值」的变更，不新增表、不上调版本。
- **改 schema 前的验证**：因为 `invalidRecords: 'backup-and-skip'`，一条过不了校验的记录会被备份并跳过，现象看起来像「数据丢了」。所以任何改 schema / 升版本之前，必须先用 `scripts/validate-store.mjs`（Electron Node + asar loader）对本机真实存储做只读全量校验，确认失败数为 0；再把新 schema 与旧版本读取写进回归测试（`test/unit.mjs` 中的 schema/默认值断言、`audit-core`/`audit-lifecycle` 的数据路径用例）。
- **WAL 幂等**：涉及多步写入的地方（合并/拆分批准、遗忘、B4 写工具）都是「先落意图、再幂等推进」。改动这些路径时要保持：意图字段可恢复、重放不重复建条/不重复升版本、失败/过期进入安全状态而非覆盖。合并申请用 `status:'approved' && resultMemoryId == null` 表示意图；拆分申请用 `status:'approved' && !Array.isArray(resultPartIds)` 加 `plannedPartIds` 表示意图；遗忘先写无正文的 pending 意图、清完引用删完本体后才写 complete 墓碑；B4 写工具在产生副作用前用 strict + fenced 台账持久化意图，`unknown` 保留意图并 fail-closed 进入 `needs-review`，绝不自动重放。对应回归：`test/audit-core.mjs`、`test/audit-b4-wal.mjs`、`test/audit-b4-wal-recovery.mjs`、`test/audit-b4-resume.mjs`、`test/audit-b4-cross-process.mjs`，以及 `unit.mjs` 中的拆分/WAL 用例。
- 注意 `schema.js` 里的 `embedding` 字段保留但当前未使用，不做向量检索；不要把它当成已启用的能力写进文档或新功能假设。

### i18n（面板多语言）

- 实现在 `client.js`，无构建、无第三方 i18n 库：英文查表在 `UI_I18N_EN` 字典中，`T(text)` 仅在面板语言为英文且字典有该键时返回英文，否则返回中文原文；`tr(zh, en)` 用于带动态数据的整句（例如计数文案、确认/错误/提醒）。新增静态界面文案时必须在 `UI_I18N_EN` 中补英文，并在 `ui-client.mjs`/`audit-ui.mjs` 的双语路径回归中覆盖。
- **raw 边界**：用户数据、记忆正文/摘要/关键词、会话片段、id、配置键、后端诊断文本等动态内容不能进入界面字典查找。`raw(value)` 用 `{__tluoRawText}` 标记，`RawText` 组件套 `span.tluo-mem-raw-text` 渲染；通用 `h()` 渲染边界只翻译未标记的字符串子节点与显示属性（`title`、`aria-label`、`aria-description`、`placeholder`、`alt`、`label`、`hint`、`help`、`emptyText`），遇到 raw 标记则原样输出。即使记忆正文恰好是「记忆」「取消」这类与界面词条相同的词，也必须原样显示。
- 面板语言偏好保存在浏览器 `localStorage` 的 `tluo-memory.ui-language`（`auto` / `zh` / `en`）；`auto` 时通过 `ctx.locale` 只读跟随宿主语言，读不到再回退浏览器/系统语言，仍无法识别时用中文。切换面板语言只影响本面板的重渲染，**不修改宿主或系统语言**，也不调用宿主语言设置接口。新增文案不要绕过 `T`/`tr`，也不要把宿主语言写进配置。

### owner 数据保护与公共投影

- `origin='owner'` 的人工记忆受 `OWNER_PROTECTED_FIELDS` 保护：`content`、`summary`、`keywords`、`domain`、`domainKey`、`fingerprint`、`origin`、`provenance`、`duplicateOf`、`mergedInto`，仅在 `actor !== 'owner'` 时拒绝修改（报错文案见 `src/store.js`）；`archiveMemory`/`unarchiveMemory` 同样拒绝非 owner 对人工记忆的归档/恢复。代理可以调整 salience、召回档位、confidence、validity、举旗/复核等元数据，但不能改原文、不能直接合并/拆分（`memory_merge`/`memory_split` 只写 pending 申请），也不能通过 agent 工具归档或删除人工记忆。
- 只有通过 owner 面板的 `memory.owner.edit`、`memory.owner.review`、`memory.owner.feedback`、`memory.owner.delete`、`manual.save`、`manual.delete`、`proposals.*`、`splitProposals.*` 等白名单动作才能以 owner 身份操作；`memoryManual`、`memoryPinned`、`memoryForget`、`memoryMergeProposals`、`memorySplitProposals` 只是 `ctx.provide` 的程序 API，不注册为 agent 工具。改动任何写入路径时先确认 `actor` 传递正确，不要把 owner 操作误走成系统身份，也不要新增能绕过保护的工具。
- 面板桥只返回投影字段：`publicMemory`（不含 `fingerprint`、`embedding` 等内部字段）、`catalogMemory`（在详情视图中追加 `provenance`、`migratedFrom`、`ownerFeedback` 等明确白名单字段）、`publicOwnerFeedback` 只暴露 `{rating, updatedAt}`；拆分结果的 `resultOf` 不暴露 `plannedPartIds` 等 WAL 内部字段。新增记录字段时，要显式决定是否加入投影并在 `audit-ui.mjs`/`ui-client.mjs` 中补白名单或「不泄露」断言；不要把 Store 原始记录直接 JSON 返回。
- 改动 owner 相关行为时同时更新[用户指南](user-guide.md)、[隐私与安全](privacy-and-security.md)与[架构说明](architecture.md)中对应小节。

### 测试数据不要污染 live profile

- 离线测试只使用内存假表、临时目录或仓库内隔离目录；`ui-client.mjs` 与 `audit-ui.mjs` 使用假 `ctx`/桩，不会打开真实存储域。不要在测试或手工验证中把 `DSH_HOME`、profile 或存储目录指向日常使用的 live 配置。
- 真实模型/宿主自测必须显式选用隔离的 `DSH_HOME` 与独立 profile（例如 `.selftest/dsh-home` 下的 `selftest` profile），使用合成数据，并保持自动触发默认关闭；不要修改 live profile 的配置或在 live 存储上跑模型。
- `.selftest/`、`.probe/` 是本地临时产物目录，不是交付物。当前 `.gitignore` 忽略 `node_modules/`、`.probe/`、`*.log`、`.DS_Store`，**并不忽略 `.selftest/`**，且测试输出可能落在 `.selftest/`；提交前逐项用 `git status` 核对，不要把 `.selftest/`、临时日志、隔离的 DSH_HOME、真实 profile 或任何密钥加入暂存区。不要依赖并不存在的清理或忽略脚本。

## 文档维护

仓库内文档位于 `doc/`，索引是 [doc/README.md](README.md)。当前文件清单：

| 文件 | 内容 |
|---|---|
| `doc/README.md` | 文档索引、阅读路径、文档口径与相关入口 |
| `doc/user-guide.md` | 使用者的安装启用、8 个页签、记忆与置顶、owner 反馈、合并/拆分审批、审批轻提示、中断运行的处置 |
| `doc/configuration.md` | 62 个配置键/8 个分组逐项默认值、边界、风险与重启影响 |
| `doc/architecture.md` | S1/S2、召回、存储表与版本、台账与续跑、写前意图 WAL、护栏、面板桥 |
| `doc/operations.md` | 安装后的检查、备份升级、异常运行处置、成本与安全排错 |
| `doc/privacy-and-security.md` | 数据存放、何时外发、owner 保护、轻提示最小快照、权限与边界 |
| `doc/development.md` | 本文：仓库结构、测试、改动约定、文档维护 |
| `doc/roadmap.md` | 版本范围、明确不保证的内容、尚未完成真实 GUI 验收的部分 |
| `doc/license.md` | MITNC-1.0 阅读指引；条款以根目录 [LICENSE](../LICENSE) 为准 |

维护规则：

- **版本口径一致**：每篇文档开头写明适用版本（当前 `0.2.0-beta.2`）；发布或升版本时统一更新各文档开头与 README。正式版前接口、配置与存储结构可能调整，文档不要写成永久承诺。
- **索引**：新增、重命名或删除 `doc/` 下文件时，同步更新 [doc/README.md](README.md) 的表格与「按任务查找」中的锚点链接，并检查根 [README](../README.md) 的文档入口是否仍指向存在的文件。`doc/` 随 npm 包发布（见 `package.json` 的 `files`），但安装后的用户仍主要从 README 进入，因此关键操作与边界仍要在 README 保留入口或摘要。
- **新功能要同步更新哪些文档**（按改动类型对照）：

| 改动 | 至少要同步的文档 |
|---|---|
| 新配置键 / 改默认值 / 改风险项 | `doc/configuration.md`、README 配置分组与键数说明；涉及费用/安全时 `doc/operations.md`、`doc/privacy-and-security.md`；面板可见时 `doc/user-guide.md` |
| 面板页签、文案、交互、i18n | `doc/user-guide.md`；行为变化写进 `doc/architecture.md`（若涉及数据流）；测试覆盖更新到本文；未验收的视觉/交互写入 `doc/roadmap.md` |
| 存储表 / `DOMAIN_VERSION` / 迁移行为 | `doc/architecture.md`（存储表）、`doc/operations.md`（备份恢复）、`doc/roadmap.md`（版本范围）、`doc/privacy-and-security.md`（数据边界）、README「数据与隐私」 |
| 模型外发范围、worker、密钥配置 | `doc/privacy-and-security.md`、`doc/operations.md`、`doc/architecture.md`、README「数据与隐私 / 独立执行通道」 |
| 新工具、owner 权限、审批规则 | `doc/user-guide.md`、`doc/privacy-and-security.md`、`doc/architecture.md` |
| 测试命令、运行时版本要求、测试数量 | 本文「本地准备与验证」、README「开发与测试」 |
| 已知限制 / 未完成验收 | `doc/roadmap.md`、README「项目阶段」与「数据与隐私」相关声明 |

- **检查相对链接**：文档一律用相对路径链接仓库内文件（如 `[配置参考](configuration.md)`、`[配置元数据](../src/config-meta.js)`），不要写本机绝对路径。重命名或删除文件后，在合并前检查相关链接目标仍存在（GitHub 的 Markdown 预览/编辑器中的链接提示即可；本仓库不为此新增脚本）。避免引用不存在的文档、锚点或脚本。
- **不编造能力**：文档只描述已实现并有源码/测试依据的行为；未实现的功能（内建备份/恢复/导出、端到端加密、系统通知、跨宿主互斥等）写入限制说明，而不是写成功能。真实 Electron GUI 的视觉/交互未验收时，不要写成「已验收」。

## 提交流程建议

- **小步提交**：每个提交聚焦一件事（例如「schema 变更 + 对应测试 + 文档」为一个小步，或纯文档修订单独一个提交）；不要把无关改动、临时脚本或测试日志混进同一个提交。仓库没有格式化器或 lint 脚本，提交前至少确认相关测试通过。
- **推送前运行哪些测试**（按改动范围取并集）：
  - 纯文档改动：核对相对链接、版本口径与术语一致；不强制跑测试。
  - 改 `client.js` 或面板桥：`unit`、`ui-client`、`audit-ui`（必要时 `audit-lifecycle`）、Electron 的 `plugin-smoke`。
  - 改 `store.js`、schema、遗忘/合并/拆分/反馈：`unit`、`audit-core`、`audit-lifecycle`、`audit-ui`、`audit-b4-wal`、`audit-b4-wal-recovery`（涉及续跑语义时再加 `audit-b4-core`、`audit-b4-resume`、`audit-b4-cross-process` 与 Electron 四套）。
  - 改 `src/s2/*` 或 `src/llm.js`：`unit`、`audit-lifecycle`、`audit-b4-*`、Electron 的 `s2-run`、`plugin-smoke`、`compaction-engine`。
  - 改会话物料、hooks：`e2e`（带 zstd 的运行时）、`audit-core`、`plugin-smoke`。
  - 发布或打标签前：尽量跑全量离线测试、全部 `audit-b4-*`（含跨进程）与 Electron 四套，并确认退出码均为 0；在 `doc/roadmap.md` 与 README 中如实记录验证范围与尚未验收项。
- **不把真实模型调用当默认测试**：默认测试全部为离线/本地假数据；`ab.mjs --live`、真实模型自测等会消耗真实 token 并可能产生费用，只在隔离 profile、合成数据和明确需要时手动执行，不要加入常规 CI 或推送前必跑项。实际配置中自动触发默认关闭（`s2AutoTriggers=false`），真实模型/自动触发的验证也要保持这一默认。
- **提交前检查工作区**：用 `git status` / `git diff --check` 核对，只暂存本次改动；不要提交 `.selftest/`、`.probe/`、`*.log`、隔离 `DSH_HOME`、真实 profile、密钥或模型响应原文。不要动 live 配置或在提交前用 live profile 跑验证。
