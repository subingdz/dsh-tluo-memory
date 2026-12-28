/**
 * Tluo Memory — 插件详情页设置面板（2026-12-18）
 *
 * 这是一个零构建依赖的浏览器模块：由 DSH client module loader 直接执行，
 * 只 require('react')，全部通过同源 POST /api/tluo-memory/rpc 访问经过白名单
 * 编排的宿主桥。面板只负责展示与收集 owner 意图，真正的权限与校验在宿主与
 * Store 的 owner 保护里。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tluo-memory',
  factory: (require) => {
    const React = require('react');
    const { useState, useEffect, useRef, useCallback } = React;

    // 面板自带轻量双语词典：不改变宿主语言，只决定本面板如何显示。
    const UI_I18N_EN = {
  "总览": "Overview",
  "记忆": "Memories",
  "置顶": "Pinned notes",
  "合并申请": "Merge requests",
  "申请审批": "Approval requests",
  "合并": "Merge",
  "拆分": "Split",
  "反馈观察": "Feedback & observations",
  "整理运行": "Tidying runs",
  "遗忘清理": "Forgetting & cleanup",
  "运行配置": "Runtime settings",
  "长期记忆": "Long-term memory",
  "全局": "Global",
  "工作区": "Workspace",
  "会话": "Session",
  "有效": "Valid",
  "已过时": "Stale",
  "已失效": "Invalid",
  "常驻 A": "Always-on A",
  "按需 B": "On-demand B",
  "未列入索引": "Not indexed",
  "已完成": "Completed",
  "部分完成": "Partially completed",
  "失败": "Failed",
  "已跳过": "Skipped",
  "运行中": "Running",
  "排队中": "Queued",
  "会话整理": "Session tidying",
  "工作区整理": "Workspace tidying",
  "全库整理": "Library-wide tidying",
  "用户全局（owner）": "User-wide (owner)",
  "团队（team）": "Team (team)",
  "项目（project）": "Project (project)",
  "智能体（agent）": "Assistant (agent)",
  "任务会话（task）": "Task session (task)",
  "owner 人工": "owner (manual)",
  "derived 系统": "derived (system)",
  "确认正确": "Confirmed correct",
  "好像正确": "Likely correct",
  "较低": "Low",
  "无法连接宿主设置桥：": "Could not connect to the host settings bridge: ",
  "宿主设置桥返回了非 JSON 响应（HTTP ": "The host settings bridge returned a non-JSON response（HTTP ",
  "请求失败（HTTP ": "Request failed（HTTP ",
  "从未": "Never",
  "刚刚": "Just now",
  " 分钟前": " minutes ago",
  " 小时前": " hours ago",
  " 天前": " days ago",
  " 秒": " seconds",
  " 分 ": " min ",
  " 天": " days",
  " 小时": " hours",
  " 分钟": " minutes",
  "存量审查": "Inventory scan",
  "关键词整理": "Keyword tidying",
  "上下文压缩摘要": "Context compaction summaries",
  "未调用工具的回复": "Replies without tool calls",
  "旁挂 · 候选检测": "Sidecar · Candidate detection",
  "旁挂 · 记忆审计": "Sidecar · Memory audit",
  "旁挂 · 核验": "Sidecar · Verification",
  "旁挂 · 辅助模型": "Sidecar · Helper model",
  "主整理（登记阶段）": "Main tidying (recording phase)",
  "收尾补推（登记阶段）": "Wrap-up nudge (recording phase)",
  "工具 · ": "Tool · ",
  "尚未记账": "Not recorded yet",
  " 次 · 输入 ": " calls · input ",
  " · 输出 ": " · output ",
  " · 缓存读 ": " · cache read ",
  " · 缓存写 ": " · cache write ",
  " 次": " times",
  "尚无按环节记账的调用。": "No calls have been recorded by stage yet.",
  "：今日占比 ": ": today's share ",
  "；本月 ": "; this month ",
  "；今日输入 ": "; today input ",
  " / 输出 ": " / output ",
  " / 缓存读 ": " / cache read ",
  " / 缓存写 ": " / cache write ",
  "今日各环节 token 分布环形图：": "Donut chart of today's token usage by stage:",
  "今日各环节 token 分布环形图：今日尚无已记账的 tokens": "Donut chart of today's token usage by stage: no tokens recorded yet today",
  "；本月有记录：": "; this month has records:",
  "今日合计 ": "Today total ",
  " 次 · 悬停看明细": " calls · hover for details",
  " 次 · 聚焦看本月": " calls · focus to see this month",
  "今日 ": "Today ",
  "本月 ": "This month ",
  "今日输入 ": "Today input ",
  "S1 主对话旁挂": "S1 chat sidecar",
  "S1 主对话旁挂（检测/审计/核验）": "S1 chat sidecar (detect/audit/verify)",
  "S2 · 会话整理": "S2 · Session tidying",
  "S2 · 工作区整理": "S2 · Workspace tidying",
  "S2 · 全库整理": "S2 · Library-wide tidying",
  "其他（未归类）": "Other (uncategorized)",
  "成功": "Success",
  "已中断": "Interrupted",
  "结果未知": "Outcome unknown",
  "第 ": "No. ",
  " 批": " batch",
  "未知": "Unknown",
  "运行中 · 排队 ": "Running · queued ",
  "排队 ": "Queued ",
  " 项": " items",
  "空闲": "Idle",
  "自动整理运行状态": "Auto-tidying status",
  "自动整理": "Auto-tidying",
  "上次运行": "Last run",
  "；开始 ": "; started ",
  "；进程重启时发现该次运行尚未收尾，实际结束时间未知（发现于 ": "; the process restarted before this run finished, so the actual end time is unknown（noticed at ",
  "；结束 ": "; ended ",
  "；用时 ": "; duration ",
  "尚无已结束的运行记录": "No finished runs yet",
  "：当前": ": currently ",
  "（当前进程未提供该任务状态）": "（this process did not report a status for this task）",
  "本轮分批运行 · ": "This run is batched · ",
  "上次运行 ": "Last run: ",
  "尚无已结束运行": "No finished runs yet",
  " 次）": " calls）",
  " 次模型调用": " model calls",
  "token用量": "Token usage",
  "最近 7 天按整理任务堆叠，只统计记忆插件的模型调用；主对话自己的模型调用不在其中。": "Stacked by tidying task over the last 7 days. Counts only model calls made by the memory plugin, not model calls made by the main chat itself.",
  "token用量柱状图，最近 7 天": "Token usage bar chart, last 7 days",
  "今天": "Today",
  "最近 7 天尚无记忆模型调用。": "No memory model calls in the last 7 days yet.",
  "整理任务颜色图例": "Tidying task color legend",
  "置信度必须是 0 到 1 之间的数字": "Confidence must be a number between 0 and 1",
  "不能为空": "Cannot be empty",
  "必须是数字": "Must be a number",
  "必须是整数": "Must be a whole number",
  "不能小于 ": "Must be at least ",
  "不能大于 ": "Must be at most ",
  "不是可选项": "Not an available option",
  "不能包含控制字符或换行": "Must not contain control characters or line breaks",
  "最多 ": "At most ",
  " 个字符": " characters",
  "不支持的字段类型": "Unsupported field type",
  "（空）": "(empty)",
  "开启": "On",
  "关闭": "Off",
  " 条": " items",
  " 回合": " turns",
  " 字符": " characters",
  " 个会话": " sessions",
  "人工录入": "Manually entered",
  "已合并": "Merged",
  "已归档": "Archived",
  "待复核": "Needs review",
  "被举旗": "Flagged",
  "查看": "View ",
  "，点击查看": ", click to view",
  "重试": "Retry",
  "暂无数据": "No data yet",
  "（记忆已不存在或已被遗忘）": "(memory no longer exists or has been forgotten)",
  " · 置信度 ": " · Confidence ",
  " · 显著性 ": " · Importance (salience) ",
  "举旗说明：": "Flag reason: ",
  "今日折算用量 ": "Today's equivalent usage ",
  "，预期约 ": ", expected about ",
  "；本月折算 ": "; this month's equivalent ",
  "（等效输入 token）。按未缓存输入×1、缓存读×0.25、缓存写×1.25、输出×5 折算；这是识别异常用的保守估计，不等同模型服务商实际账单。大幅偏高时暂停记忆模型调用。": "(equivalent input tokens). Weighted as uncached input ×1, cache read ×0.25, cache write ×1.25, and output ×5; this is a conservative estimate for spotting anomalies and does not match your model provider's actual bill. Memory model calls pause when usage is far above expected.",
  "自动整理当前未完全开启。": "Auto-tidying is not fully enabled right now.",
  "S2 主流程整理已关闭，只能在外部配置中重新启用。": "S2 main tidying is turned off. It can only be re-enabled in the external configuration.",
  "自动触发总闸关闭中；你仍可在「整理运行」里手动触发。": "The auto-trigger master switch is off; you can still start a run manually from Tidying runs.",
  "前往整理运行": "Go to Tidying runs",
  "有 ": "You have ",
  " 条合并申请等待你审批。": " merge requests awaiting your approval.",
  "整理 agent 不能合并人工记忆，也不能替你做决定；请查看双方原文后批准或驳回。": "The tidying assistant cannot merge manual memories or decide for you; review both versions, then approve or reject.",
  "查看合并申请": "View merge requests",
  "查看申请": "Review requests",
  "每日自动遗忘定时器已关闭；只有手动清理或整理收尾会做自动遗忘。": "The daily auto-forgetting timer is off; forgetting only runs during manual cleanup or at the end of tidying.",
  "记忆总览": "Memory overview",
  "记忆总数": "Total memories",
  "仍保存在库中的全部记忆记录": "All memory records still stored in the library",
  "查看全部记忆": "View all memories",
  "候选总数": "Total candidates",
  "S1 产生的候选（含已审与非 pending）": "Candidates from S1 (including reviewed and non-pending ones)",
  "待审候选": "Candidates awaiting review",
  "尚未由判定或 S2 处理的候选": "Candidates not yet handled by judging or S2",
  "人工记忆": "Manual memories",
  "有效 ": "Valid: ",
  " / 全部 ": " / all ",
  "，仅显式 origin=owner": ", explicit origin=owner only",
  "筛选有效人工记忆": "Show valid manual memories",
  "置顶提示": "Pinned notes",
  "独立于记忆的常驻提示，按 scope 注入": "Always-on prompts separate from memories, injected by scope",
  "筛选查看置顶提示": "View pinned notes only",
  "待审批合并": "Merge requests awaiting approval",
  "待审批申请": "Requests awaiting approval",
  "已批准 ": "Approved: ",
  " / 已驳回 ": " / rejected ",
  "可自动清理": "Eligible for auto-cleanup",
  "已退场 derived 且满 ": "Retired derived memories after ",
  " 天，尚未删除": " days, not yet deleted",
  "筛出可自动清理记忆": "Show memories eligible for auto-cleanup",
  "待处理举旗/复核": "Flags / reviews to handle",
  "只统计仍有效、未归档、未合并的条目": "Counts only entries that are still valid, not archived, and not merged",
  "筛出待举旗/复核记忆": "Show memories with flags / reviews to handle",
  "模型用量": "Model usage",
  "仅统计记忆插件的模型调用；主整理的一次调用按其实际选择的工具归因，上下文压缩按 summary 事件单独记账。": "Counts only model calls made by the memory plugin; a main tidying call is attributed to the tool it actually chose, and context compaction is recorded separately as summary events.",
  "今日用量": "Today's usage",
  "本月用量": "This month's usage",
  "折算用量 / 预期": "Equivalent usage / expected",
  " 倍": " ×",
  "尚无预期": "No expected baseline yet",
  "今日": "Today",
  " 各环节用量（本月 ": " usage by stage (this month ",
  " 对照）": " for comparison)",
  "自动遗忘定时器": "Auto-forgetting timer",
  "独立于 S2 的纯程序维护，不调用模型；你不需要打开会话或整理即可触发。": "Pure housekeeping independent of S2; makes no model calls and runs without opening a chat or starting tidying.",
  "状态": "Status",
  "已关闭": "Off",
  "执行中": "In progress",
  "等待下次": "Waiting for next run",
  "未排程": "Not scheduled",
  "间隔": "Interval",
  "首次延迟 ": "First delay: ",
  "上次检查": "Last check",
  "已执行次数": "Times run",
  "上次删除 ": "Last deletion: ",
  "上次错误：": "Last error: ",
  "当前进程没有遗忘定时器状态（宿主未提供 effect，或每日自动遗忘巡检被关闭）。": "This process has no forgetting-timer status (the host did not provide the effect, or the daily auto-forgetting check is off).",
  "仍可处理的举旗 / 待复核记忆": "Memories with open flags / needing review",
  "已合并、已归档、已失效或已过时的条目不再计入，避免旧旗号虚高。": "Merged, archived, invalid, or stale entries are no longer counted, so old flags do not inflate the total.",
  "当前没有仍可处理的待复核/被举旗记忆。": "No memories currently need review or have open flags.",
  "这条记忆刚被其他操作更新或删除，列表已刷新。请关闭详情后重新打开，再执行操作。": "This memory was just updated or deleted by another action, and the list has been refreshed. Close the details and reopen them before trying again.",
  "正文不能为空": "Content cannot be empty",
  "正文最多 4000 个字符": "Content can be up to 4000 characters",
  "摘要最多 200 个字符": "Summary can be up to 200 characters",
  "关键词最多 10 个": "Up to 10 keywords",
  "类型": "Type",
  "置顶提示 · 独立于记忆表的常驻指令": "Pinned note · Always-on instruction stored outside the memory table",
  "作用范围": "Scope",
  "项目 / 范围键": "Project / scope key",
  "所有会话": "All sessions",
  "创建时间": "Created",
  "更新时间": "Updated",
  "来源": "Source",
  "owner · 人工录入": "owner · manually entered",
  "derived · 系统提炼": "derived · system-derived",
  "领域": "Domain",
  "置信度": "Confidence",
  "有效性": "Validity",
  "是": "Yes",
  "否": "No",
  " · 来源：": " · Source: ",
  "\\n说明：": "\\nNotes: ",
  "显著性": "Importance (salience)",
  "召回档位": "Recall tier",
  "版本": "Version",
  "关键词": "Keywords",
  "显著性说明": "Importance (salience) notes",
  "归档": "Archived",
  "归档原因": "Archive reason",
  "已合并至": "Merged into",
  "重复条目标记": "Duplicate marker",
  "迁移记录": "Migration history",
  "来自 ": "From ",
  "来源会话与序号": "Source session and sequence number",
  "owner 记忆审批与修订": "Reviewing and editing owner memories",
  "owner 审批与修订": "Owner review and edits",
  "你是所有者，可以认可这条记忆或将它标记为不可信，也可以直接修订正文、摘要、关键词和置信度，或永久删除。系统整理角色仍然不能修改 owner 人工原文；每次操作都会校验版本，避免覆盖并发更新。": "You are the owner. You can approve this memory or mark it as untrusted, directly edit its content, summary, keywords, and confidence, or permanently delete it. The tidying role still cannot change original owner-entered text; every action checks the version to avoid overwriting concurrent updates.",
  "置信度（0–1）": "Confidence (0–1)",
  "认可或保存修订时一并写入。": "Saved when you approve the memory or save edits.",
  "详情置信度": "Details: confidence",
  "不可信说明（可选）": "Reason for marking untrusted (optional)",
  "标记不可信时随旗标展示给召回模型；最多 300 字。": "Shown to the recall model with the flag when marked untrusted; up to 300 characters.",
  "不可信说明": "Untrusted reason",
  "例如：来源已过期，请勿作为事实使用": "For example: the source is out of date; do not treat this as fact",
  "认可该记忆": "Approve this memory",
  "处理中…": "Working…",
  "认可并更新": "Approve and update",
  "标记不可信": "Mark as untrusted",
  "标记为不可信": "Mark as untrusted",
  "正文": "Content",
  "最多 4000 字。保存后重算内容指纹，保留原来的来源、领域和范围。": "Up to 4000 characters. Saving recalculates the content fingerprint and keeps the original source, domain, and scope.",
  "详情正文": "Details: content",
  "摘要": "Summary",
  "最多 200 字；留空时由宿主按正文重新生成。": "Up to 200 characters; if left blank, the host regenerates it from the content.",
  "详情摘要": "Details: summary",
  "用逗号分隔，最多 10 个。": "Separate with commas, up to 10.",
  "详情关键词": "Details: keywords",
  "保存正文修正": "Save content changes",
  "删除该记忆": "Delete this memory",
  "永久删除这条记忆": "Permanently delete this memory",
  "置顶详情": "Pinned note details",
  "记忆详情": "Memory details",
  "（无摘要）": "(No summary)",
  "关闭置顶详情": "Close pinned note details",
  "关闭记忆详情": "Close memory details",
  "记忆列表分页": "Memory list pages",
  " 页 · 共 ": " pages · total ",
  "当前显示第 ": "Showing ",
  "每页": "Per page",
  "每页条数": "Items per page",
  "条": " items",
  "上一页": "Previous",
  "下一页": "Next",
  "返回页面顶部": "Back to top of page",
  "返回顶部": "Back to top",
  "请填写范围键（工作区路径或会话 ID）": "Enter a scope key (workspace path or session ID)",
  "人工记忆已更新。": "Manual memory updated.",
  "人工记忆已创建。": "Manual memory created.",
  "永久删除这条人工记忆？\\n\\n": "Permanently delete this manual memory?\\n\\n",
  "\\n\\n这会立即物理删除记忆正文及其关联数据并留下不含正文的删除记录，无法恢复。": "\\n\\nThis immediately and permanently deletes the memory content and related data, and leaves a deletion record without the content. It cannot be undone.",
  "人工记忆已永久删除。": "Manual memory permanently deleted.",
  "已将该记忆标记为不可信。": "This memory has been marked as untrusted.",
  "已认可该记忆并更新置信度。": "Memory approved and confidence updated.",
  "记忆正文与修订信息已保存。": "Memory content and edits saved.",
  "这条人工记忆": "This manual memory",
  "这条系统提炼记忆": "This system-derived memory",
  "永久删除": "Delete permanently",
  "记忆已永久删除。": "Memory permanently deleted.",
  "独立于记忆表的常驻提示": "Always-on prompts stored outside the memory table",
  "常驻": "Always on",
  "打开悬浮窗查看这条置顶提示的完整信息": "Open a pop-up to see full details for this pinned note",
  "查看详情": "View details",
  "记忆列表": "Memory list",
  "操作": "Actions",
  "系统": "System",
  "打开悬浮窗查看这条记忆的完整信息": "Open a pop-up to see full details for this memory",
  "已退场的记忆不可再编辑原文；可以永久删除": "Retired memories can no longer be edited; they can be permanently deleted",
  "编辑人工记忆原文": "Edit original manual memory",
  "编辑": "Edit",
  "永久删除这条人工记忆": "Permanently delete this manual memory",
  "正在加载置顶提示…": "Loading pinned notes…",
  "还没有置顶提示。可到「置顶」页新增。": "No pinned notes yet. Add one on the Pinned notes page.",
  "没有符合当前筛选条件的置顶提示。点击“清除筛选”查看全部。": "No pinned notes match the current filters. Click “Clear filters” to see them all.",
  "正在加载记忆…": "Loading memories…",
  "还没有任何记忆。系统提炼或人工录入后，会在这里按来源分类展示。": "No memories yet. Once memories are system-derived or manually entered, they appear here grouped by source.",
  "没有符合当前筛选条件的记忆。点击“清除筛选”查看全部。": "No memories match the current filters. Click “Clear filters” to see them all.",
  "正在查看置顶提示。": "Viewing pinned notes.",
  "置顶提示是独立于记忆表的常驻块，按全局、工作区或会话生效；这里只读展示，可按关键词和时间筛选。新增、编辑或移除请到「置顶」页。": "Pinned notes are always-on blocks stored outside the memory table, applied to a global, workspace, or session scope. This view is read-only and can be filtered by keyword and time. To add, edit, or remove one, go to the Pinned notes page.",
  "全部记忆都在这里，按来源分级保护。": "All memories live here, with protection levels based on source.",
  "owner 是人工录入的记忆，受硬保护：整理角色和系统流程不能改它们的正文、摘要、关键词、领域或归属，也不能合并或拆分；只能调整分数、档位、置信度或举旗。若整理流程认为人工记忆与系统记忆应合并，会提交到「合并申请」等你审批。": "owner memories are manually entered and strictly protected: tidying roles and system processes cannot change their content, summary, keywords, domain, or ownership, and cannot merge or split them. They can only adjust scores, recall tier, confidence, or flags. If the tidying flow thinks a manual memory should be merged with a system memory, it sends a merge request to Merge requests for your approval.",
  "加载中…": "Loading…",
  "共 ": "Total ",
  " 条置顶提示 · 当前显示 ": " pinned notes · showing ",
  " 条记忆 · 当前显示 ": " memories · showing ",
  "刷新": "Refresh",
  "返回查看全部记忆": "Back to all memories",
  "只查看独立于记忆表的置顶提示": "View only pinned notes stored outside the memory table",
  "返回全部记忆": "Back to all memories",
  "只看置顶提示": "Pinned notes only",
  "+ 新建人工记忆": "+ New manual memory",
  "记忆筛选": "Memory filters",
  "搜索置顶内容、ID、生效范围…": "Search pinned content, ID, scope…",
  "搜索摘要、正文、ID、关键词…": "Search summary, content, ID, keywords…",
  "搜索记忆": "Search memories",
  "来源（owner）": "Source (origin)",
  "来源筛选": "Filter by source",
  "全部来源": "All sources",
  "owner · 人工": "owner · manual",
  "derived · 系统": "derived · system",
  "领域筛选": "Filter by domain",
  "全部领域": "All domains",
  "项目范围键筛选": "Filter by project scope key",
  "全部项目": "All projects",
  "无范围键": "No scope key",
  "时间依据": "Time basis",
  "时间依据筛选": "Filter by time basis",
  "按更新时间": "By updated time",
  "按创建时间": "By created time",
  "时间范围": "Time range",
  "时间范围筛选": "Filter by time range",
  "全部时间": "All time",
  "最近 7 天": "Last 7 days",
  "最近 30 天": "Last 30 days",
  "最近 90 天": "Last 90 days",
  "置信度筛选": "Filter by confidence",
  "不限": "Any",
  "高（≥0.80 · 确认正确）": "High (≥0.80 · confirmed correct)",
  "中（≥0.60 且 <0.80 · 好像正确）": "Medium (≥0.60 and <0.80 · likely correct)",
  "低（<0.60）": "Low (<0.60)",
  "状态筛选": "Filter by status",
  "全部状态": "All statuses",
  "当前有效": "Currently valid",
  "待举旗 / 复核": "Needs review or flagging",
  "清除筛选": "Clear filters",
  "置顶提示不是记忆表记录，没有来源、领域、项目、置信度或记忆状态；切到置顶视图后这些条件不适用并已禁用。时间按本机时区计算。": "Pinned notes are not memory-table records and have no source, domain, project, confidence, or memory status. In the Pinned notes view these filters do not apply and are disabled. Times use your local timezone.",
  "筛选条件同时生效；时间按本机时区计算。「可自动清理」取当前遗忘预览，「待举旗 / 复核」仅看仍有效的记忆。": "Filters combine (all must match); times use your local timezone. “Eligible for auto-cleanup” uses the current forgetting preview, and “Needs review or flagging” only shows memories that are still valid.",
  "编辑人工记忆": "Edit manual memory",
  "新建人工记忆": "New manual memory",
  "记录 ID：": "Record ID: ",
  "origin 将固定为 owner；人工录入后默认不列入 A/B 检索（unlisted），由置顶或显式引用使用。": "origin is fixed to owner. Manual memories are unlisted from A/B recall by default and are used only via pinned notes or explicit references.",
  "取消": "Cancel",
  "全局（关于你 / 所有会话）": "Global (about you / all sessions)",
  "工作区（project · 精确路径）": "Workspace (project · exact path)",
  "会话（task · 会话 ID）": "Session (task · session ID)",
  "工作区路径": "Workspace path",
  "会话 ID": "Session ID",
  "需精确匹配 cwd；可从现有工作区选择或手动输入。": "Must match cwd exactly; choose an existing workspace or enter it manually.",
  "需与会话 header.id 完全一致。": "Must exactly match the session header.id.",
  "全局记忆在任意会话都可见；建议只放跨项目稳定事实。": "Global memories are visible in every session; use them only for stable facts that apply across projects.",
  "正文（不可被系统修改）": "Content (cannot be changed by the system)",
  "保存后正文计算指纹；系统整理无法编辑、合并或拆分这条人工原文。": "The content is fingerprinted on save; system tidying cannot edit, merge, or split this original manual text.",
  "输入要长期保留的事实、偏好或约定…": "Enter a fact, preference, or agreement to keep long-term…",
  "列表与检索展示用；留空时宿主自动截取正文前 120 字。": "Used in lists and search results; if left blank, the host takes the first 120 characters of the content.",
  "可选，一句话摘要": "Optional one-sentence summary",
  "0.8 以上显示“确认正确”，0.6 以上“好像正确”。": "Scores of 0.8 or higher show as “Confirmed correct”; 0.6 or higher as “Likely correct”.",
  "用逗号分隔，例如：术语，偏好，约定。": "Separate with commas, e.g. terms, preferences, conventions.",
  "可选": "Optional",
  "保存中…": "Saving…",
  "保存修改": "Save changes",
  "创建": "Create",
  "置顶内容不能为空": "Pinned content cannot be empty",
  "置顶内容最多 1000 个字符": "Pinned content can be up to 1000 characters",
  "请填写范围键": "Enter a scope key",
  "置顶内容已更新。": "Pinned content updated.",
  "置顶已添加。": "Pinned note added.",
  "移除这条置顶提示？\\n\\n": "Remove this pinned note?\\n\\n",
  "置顶已移除。": "Pinned note removed.",
  "置顶不存在或已被移除。": "The pinned note does not exist or has been removed.",
  "置顶是独立于记忆表的固定提示。": "Pinned notes are fixed prompts stored outside the memory table.",
  "每条置顶按 global / workspace / session 精确匹配注入 A 常驻块，并优先占用预算；不参与 salience、召回或反馈计分。": "Each pinned note is injected into the A always-on block by exact global / workspace / session match and takes priority in the budget; it does not count toward importance (salience), recall, or feedback scoring.",
  "若要从 ⑦ 强化闭环里保护某条长期事实，优先把那条记忆调为 active + 高 salience；置顶适合不能丢的短指令。": "To protect a long-term fact within the ⑦ reinforcement loop, set that memory to active with high importance (salience) first; pinned notes suit short instructions that must never be missed.",
  " 条置顶": " pinned notes",
  "+ 新建置顶": "+ New pinned note",
  "编辑置顶": "Edit pinned note",
  "新建置顶": "New pinned note",
  "工作区路径（精确匹配）": "Workspace path (exact match)",
  "会话 ID（精确匹配）": "Session ID (exact match)",
  "选择或输入工作区路径": "Choose or enter a workspace path",
  "全局置顶在每个会话的常驻块开头出现。": "Global pinned notes appear at the start of the always-on block in every session.",
  "置顶内容": "Pinned content",
  "只写你希望模型每次都要记住的短提示，不要粘贴整篇文档（最多 1000 字符，当前 ": "Write only a short reminder you want the model to remember every time; do not paste a whole document (up to 1000 characters, currently ",
  "添加置顶": "Add pinned note",
  "还没有置顶提示。": "No pinned notes yet.",
  "移除": "Remove",
  " · 更新 ": " · updated ",
  "已批准": "Approved",
  "已驳回": "Rejected",
  "待审批": "Awaiting approval",
  "涉及人工记忆": "Includes manual memories",
  "仅系统衍生记忆": "System-derived memories only",
  "参与记忆已不存在": "A participating memory no longer exists",
  "合并后的正文不能为空": "Merged content cannot be empty",
  "批准后将把 ": "Approving will merge ",
  " 条记忆并入保留条目。\\n\\n": " memories into the kept entry.\\n\\n",
  "其中包含人工记忆：合并后的保留条目来源将保持 origin = owner，由你对此内容负责。\\n": "This includes manual memories: the kept entry will keep origin = owner after merging, and you will be responsible for this content.\\n",
  "\\n被并入的记忆会被标记“已合并”，不再出现在正常检索中；这一步不是物理删除。\\n\\n确定批准？": "\\nMemories merged into it will be marked “Merged” and will no longer appear in normal recall. This step does not physically delete them.\\n\\nApprove this merge?",
  "合并已批准，保留条目 ": "Merge approved. Kept entry: ",
  "（来源：": "（source: ",
  "驳回这条合并申请？原始记忆不会被合并，仍保持现状。": "Reject this merge request? The original memories will not be merged and stay as they are.",
  "合并申请已驳回。": "Merge request rejected.",
  "删除这条合并申请记录？\\n\\n只会从记录中移除这条申请，不会删除或改动任何记忆条目（已批准的合并结果保持现状）；删除后无法恢复。": "Delete this merge request record?\\n\\nThis only removes the request from the records; it does not delete or change any memories (approved merge results stay as they are). Once deleted, it cannot be recovered.",
  "该合并申请记录已不存在。": "That merge request record no longer exists.",
  "合并申请记录已删除。": "Merge request record deleted.",
  "合并申请 · ": "Merge request · ",
  "申请人 ": "Requested by ",
  "发起 ": "Started ",
  " · 决定 ": " · decided ",
  "申请理由：": "Reason for request: ",
  "当前不可直接批准：涉及的某条记忆已不再活跃、已不存在或范围不再一致。建议驳回，等待整理流程重新判断。": "This cannot be approved right now: one of the involved memories is no longer active, no longer exists, or no longer shares the same scope. We suggest rejecting it and letting the tidying flow reassess.",
  "保留条目": "Kept entry",
  "将被并入的条目（": "Entries to be merged in（",
  "你的合并决定": "Your merge decision",
  "下面是整理流程建议的合并稿；你可以直接在批准前修改正文与摘要，最终写入的是你确认的版本。被并入条目的原文在批准前仍可在此卡和资料库中查看。": "Below is the suggested merged draft from the tidying flow; you can edit the content and summary directly before approving, and the version you confirm is what gets saved. The original text of memories being merged remains visible in this card and the library until you approve.",
  "合并后的正文": "Merged content",
  "合并后的摘要": "Merged summary",
  "审批备注（会记录在申请上）": "Review note (saved on the request)",
  "可选；驳回时建议写明原因": "Optional; if rejecting, please explain why",
  "驳回申请": "Reject request",
  "批准合并": "Approve merge",
  "批准的合并正文（保存在申请记录）": "Approved merged content (saved with the request record)",
  "申请中的合并稿（未应用，保存在申请记录）": "Proposed merged draft (not applied; saved with the request record)",
  "摘要：": "Summary: ",
  "这条记录没有保存合并正文。": "No merged content is saved for this record.",
  "决定记录：": "Decision record: ",
  "（无备注）": "(No note)",
  " · 保留条目 ": " · kept entry ",
  "删除记录": "Delete record",
  "人工记忆与系统记忆的合并，只由你决定。": "Only you can decide whether to merge a manual memory with a system memory.",
  "整理 agent 遇到涉及 origin = owner 的合并时会转为提交申请，不会直接合并。申请会列出保留条目、将被并入的条目和建议稿；批准前你可以修改正文/摘要，批准后保留条目的 origin 保持 owner，被并入条目仅逻辑标记 mergedInto，不是物理删除。": "When a merge involves origin = owner, the tidying assistant submits a request instead of merging directly. The request lists the kept entry, the entries to be merged in, and the proposed draft. Before approving you can edit the content and summary; after approval the kept entry retains origin = owner, and merged entries are only logically marked with mergedInto, not physically deleted.",
  "待审批 ": "Awaiting approval: ",
  " 条 · 历史 ": " · history: ",
  "正在加载合并申请…": "Loading merge requests…",
  "目前没有待审批的合并申请。系统整理可以自行合并纯衍生记忆；只有涉及人工记忆时才需要你在这里批准。": "There are no merge requests awaiting approval. System tidying can merge purely system-derived memories on its own; only merges involving manual memories need your approval here.",
  "历史决定": "Past decisions",
  "反馈与 judged 是观察数据，不是“真实使用率”的校准结论。": "Feedback and judgments are observational data, not a calibrated measure of real usage.",
  "agent 在整理时只能通过 idle 提示词看到最近对话与使用事实，并由模型决定是否记录反馈；judged 含未打分的“判断不了”，先作为观察点记录，只有带分数的才参与后续观察折算，不据此改判据或 salience 折算。": "During tidying, the assistant can only see recent conversations and usage facts through the idle prompt, and the model decides whether to record feedback. Judgments include unscored “can't tell” entries, which are recorded as observations first; only scored entries count toward later observational weights, and they are not used to change judging criteria or importance (salience) weights.",
  "反馈事件总数": "Total feedback events",
  "包含程序记的 exposed / read / picked 与模型 judged": "Includes exposed / read / picked recorded by the program, and judgments from the model",
  "judged 事件": "Helpfulness judgments",
  "由 idle 整理 agent 写入的“有没有帮助”判断": "“Was this helpful?” verdicts written by the tidying assistant during idle time",
  "已打分的 judged": "Scored judgments",
  "score 为非空 0–1；其余是“判断不了”的未知值": "score is a non-empty value from 0 to 1; everything else is an unknown “can't tell” value",
  "按类别计数": "Counts by category",
  "kind / source；程序信号来自真实工具或注入回调。": "kind / source; program signals come from real tool calls or injection callbacks.",
  "已打分 judged": "Scored judgments",
  "最多显示最近 20 条；只有这里带 score 的反馈参与后续观察折算。": "Shows at most the 20 most recent entries; only feedback with a score here counts toward later observational weights.",
  "还没有带分数的 judged 反馈。": "No scored judgments yet.",
  "说明：": "Notes: ",
  "最近 judged（含未打分）": "Recent judgments (including unscored)",
  "最多 12 条；未知分数在记录中为 null。": "Up to 12 entries; unknown scores are recorded as null.",
  "记忆模型调用因折算用量明显高于事前预期而暂停中。\\n\\n继续本次整理会先接受当前原始与折算实际用量为新的事前预期基线、解除暂停，然后提交本次整理。\\n如果自动触发已开启，解除暂停后自动整理也会恢复；本操作不会改动自动触发开关。\\n\\n": "Memory model calls are paused by the usage safety pause because equivalent usage is well above the expected baseline.\\n\\nContinuing this tidying run accepts the current actual raw and equivalent usage as the new expected baseline, lifts the pause, and then submits the run.\\nIf auto-triggering is on, auto-tidying also resumes once the pause is lifted; this action does not change the auto-trigger switch.\\n\\n",
  "将立即调用模型执行整理任务，可能产生模型调用费用并持续一段时间。\\n\\n当前范围：": "This will immediately call the model to run the tidying task. It may incur model usage costs and take a while.\\n\\nCurrent scope:",
  "工作区 · ": "Workspace · ",
  "会话 · ": "Session · ",
  "全库（可能较久）": "Library-wide (may take a while)",
  "\\n\\n确定提交？": "\\n\\nSubmit now?",
  "未受理": "Not accepted",
  "未提交整理：": "Tidying not submitted: ",
  "整理请求已提交：": "Tidying request submitted: ",
  "已受理": "Accepted",
  "S2 主流程整理 · 自动触发": "S2 main tidying · Auto-trigger",
  "已开启": "On",
  "未开启": "Off",
  "S2 主流程整理已关闭": "S2 main tidying is off",
  "自动触发开启后，会话整理按会话节奏运行、工作区整理在候选积压达到阈值时运行，全库整理每 ": "When auto-triggering is on, session tidying follows the session rhythm, workspace tidying runs when the candidate backlog reaches its threshold, and library-wide tidying runs every ",
  " 执行一次；它们都会真正调用模型。请确认本插件已配置可用的辅助模型与额度，且在你不用的时段也预期会发生调用。": ". All of them make real model calls. Please make sure this plugin has a usable helper model and sufficient quota, and that calls are expected even when you are not using it.",
  "有": "Yes",
  "无": "No",
  "详情见下方快照": "See the snapshot below for details",
  "当前没有整理占用": "Nothing is being tidied right now",
  "上次全库检查": "Last library-wide check",
  "上次工作区检查": "Last workspace check",
  "上次会话检查": "Last session check",
  "最近一次采集错误：": "Latest collection error: ",
  "当前运行快照": "Current run snapshot",
  "每次刷新从宿主实时拉取；运行中的 agent 可能持续数分钟。": "Pulled live from the host on each refresh; a running assistant may take several minutes.",
  "每次刷新从宿主实时拉取；当前没有运行中的整理任务，下面仍显示各整理任务槽位的空闲/排队明细。": "Pulled live from the host on each refresh. No tidying tasks are running right now; the status below still shows idle/queued details for each slot.",
  "当前进程没有运行快照。": "This process has no run snapshot.",
  "手动触发整理": "Run tidying manually",
  "用量异常暂停中，但 owner 仍可从这里明确确认后继续本次整理。": "The usage safety pause is active, but the owner can still explicitly confirm here to continue this tidying run.",
  "手动入口不依赖 s2AutoTriggers；仅在你点击并确认后调用。owner 请求优先级高于自动任务，但不会打断正在执行的整理轮。": "The manual entry does not depend on s2AutoTriggers and only runs after you click and confirm. Owner requests take priority over automatic tasks, but do not interrupt a tidying round already in progress.",
  "S2 已关闭，无法触发。": "S2 is off, so tidying cannot be started.",
  "维护接口不可用或 S2 未启用。": "The maintenance interface is unavailable or S2 is not enabled.",
  "花费异常暂停中，仍可从本页手动继续": "Usage safety pause is active; you can still continue manually from this page",
  "点击下方按钮并确认，会把当前实际用量接受为新基线并解除暂停，然后提交本次整理。若自动触发已开启，它也会恢复；本操作不会改动自动触发开关。": "Click the button below and confirm to accept actual current usage as the new baseline, lift the pause, and submit this tidying run. If auto-triggering is on, it resumes too; this action does not change the auto-trigger switch.",
  "范围": "Scope",
  "指定工作区（工作区整理只处理该工作区）": "Specific workspace (workspace tidying only handles that workspace)",
  "指定会话（会话整理只处理该会话）": "Specific session (session tidying only handles that session)",
  "全库（全库整理：跨会话整理、合并建议、关键词整理与归档）": "Library-wide (cross-session tidying, merge suggestions, keyword tidying, and archiving)",
  "仅列出当前打开的工作区；可手动修改。": "Lists only currently open workspaces; you can edit the value manually.",
  "需为真实主会话的 session id（不含本插件的整理任务会话）。": "Must be the session id of a real main chat session (not this plugin's tidying task sessions).",
  "全库整理会按游标分页观察所有打开的会话，耗时和调用量最大。": "Library-wide tidying pages through all open sessions with a cursor; it takes the most time and makes the most calls.",
  "提交中…": "Submitting…",
  "核对花费并继续整理…": "Review usage and continue tidying…",
  "开始整理…": "Start tidying…",
  "最近一次手动请求回执：": "Latest manual request receipt: ",
  "最近整理运行（最多 50 条）": "Recent tidying runs (up to 50)",
  "只展示元数据，不展示 prompt 或模型输出原文。": "Shows metadata only; does not show prompts or raw model output.",
  " · 用时 ": " · duration ",
  " · 改动 ": " · changes ",
  " · 发现 ": " · findings ",
  " · 扫描 ": " · scanned ",
  "（错误：": "（error: ",
  " · 整理失败 ": " · failed ",
  " 批（": " batches（",
  "未知错误": "Unknown error",
  "用量：": "Usage: ",
  "。环节：": ". Stages: ",
  "立即物理删除所有当前符合自动清理条件的已退场系统记忆？\\n\\n保留期：": "Permanently delete all retired system memories that currently qualify for auto-cleanup?\\n\\nRetention period: ",
  " 天\\n当前符合：": " days\\nCurrently eligible: ",
  " 条\\n\\n这些记忆不会进入回收站，无法恢复；人工记忆不在自动清理范围内。": " items\\n\\nThese memories do not go to the recycle bin and cannot be restored. Manual memories are not eligible for auto-cleanup.",
  "自动清理完成：本次删除 ": "Auto-cleanup complete: deleted ",
  "，跳过 ": ", skipped ",
  "物理遗忘是克制、不可逆的最终清理。": "Physical forgetting is a restrained, irreversible final cleanup.",
  "自动清理只处理同时满足以下条件的记忆：origin = derived（系统提炼）、未归档、已退场（已失效 / 已过时 / 已并入）且距最后更新满 ": "Auto-cleanup only handles memories that meet all of these conditions: origin = derived (system-derived), not archived, retired (invalid / stale / merged), and last updated at least ",
  " 天。人工录入的 origin = owner 记忆永远不会被自动删除；要删除人工记忆请到「人工记忆」显式永久删除。": " days ago. Manually entered origin = owner memories are never deleted automatically; to delete a manual memory, go to Manual memories and use permanent delete.",
  "保留期": "Retention period",
  "按最后更新时间计": "Based on last update time",
  "当前到期可清理": "Currently due for cleanup",
  "仅在点击“立即检查”或定时器/整理收尾时真正删除": "Actually deleted only when you click “Check now”, or when the timer / end of tidying runs",
  "每日定时器": "Daily timer",
  "无状态": "No status",
  "已排程": "Scheduled",
  "间隔 ": "Interval: ",
  " · 首次延迟 ": " · first delay ",
  "当前进程未注册定时器": "No timer is registered in this process",
  "尚未": "Not yet",
  " · 已执行 ": " · runs: ",
  "上次删除": "Last deletion",
  "上次符合 ": "Last eligible: ",
  "无记录": "No records",
  "删除记录数": "Deletion records",
  "无正文墓碑，只存元数据与清理计数": "Content-free tombstones that store only metadata and cleanup counts",
  "定时器上次错误：": "Last timer error: ",
  "立即检查并清理（owner 手动）": "Check and clean up now (owner manual action)",
  "与你手动删除单条不同：这里只触发与每日定时器相同的自动资格判断，最多删除符合保留期的已退场 derived 记忆。": "Unlike deleting a single memory manually, this only triggers the same automatic eligibility check as the daily timer and deletes at most the retired derived memories that meet the retention period.",
  "刷新预览": "Refresh preview",
  "清理中…": "Cleaning up…",
  "立即检查并清理": "Check and clean up now",
  "当前符合条件的记忆 ID（": "Memory IDs currently eligible（",
  "尚未删除；你可以先查看是否应该保留。": "Not deleted yet; you can check first whether any should be kept.",
  "删除记录（最近 100 条）": "Deletion records (latest 100)",
  "墓碑永久保存，只含 memoryId、方式、原因、来源与清理计数；不保存记忆正文或摘要。": "Tombstones are kept forever and contain only memoryId, mode, reason, source, and cleanup counts; memory content and summaries are not stored.",
  "还没有任何删除记录。": "No deletion records yet.",
  "自动清理": "Auto-cleanup",
  "owner 显式删除": "Explicit owner deletion",
  "人工": "Manual",
  "系统衍生": "System-derived",
  "原因：": "Reason: ",
  " · 删除记录 ": " · deletion record ",
  "清理计数：": "Cleanup counts: ",
  "无关联数据": "No linked data",
  " · 范围 ": " · range ",
  "（整数）": " (whole number)",
  " · 最多 ": " · up to ",
  "正在读取 DSH 模型目录…": "Reading the DSH model catalog…",
  "DSH 当前没有已注册的对话模型，可手动填写 Provider 与 Model ID。": "DSH has no registered chat models right now; you can enter the Provider and Model ID manually.",
  "读取 DSH 模型目录失败：": "Failed to read the DSH model catalog: ",
  " 已切换为手动输入。": " Switched to manual input.",
  "宿主没有提供可用的模型目录，可手动填写 Provider 与 Model ID。": "The host did not provide a usable model catalog; you can enter the Provider and Model ID manually.",
  "Provider 与 Model 必须同时选择，或同时留空": "Provider and Model must both be selected or both left blank",
  " 处输入无效，尚未保存：": " invalid inputs not saved yet: ",
  "打开自动整理总闸后，会话整理、工作区整理和全库整理会真实调用 LLM 并产生费用。": "Once the auto-tidying master switch is on, session, workspace, and library-wide tidying will make real LLM calls and incur costs.",
  "允许撤销迁移仅用于调测，会改动用户数据的归属。": "Allow migration rollback is for testing only and changes the ownership of user data.",
  "关闭 S2 会让整理工具、自动触发与收尾流程停止；正在进行的整理会被中断。": "Turning off S2 stops the tidying tools, auto-triggering, and wrap-up flow; any tidying run in progress will be interrupted.",
  "保存 ": "Save ",
  " 项配置并重启插件？\\n\\n保存由宿主 configEditor 写入 profile 并立即重新加载插件；正在运行的整理任务会被中断，面板会短暂断开并自动重连。": " settings and restart the plugin?\\n\\nSaving writes to the profile through the host configEditor and immediately reloads the plugin. Running tidying tasks will be interrupted, and the panel will briefly disconnect and reconnect automatically.",
  "\\n\\n需要额外确认：\\n· ": "\\n\\nExtra confirmation needed:\\n· ",
  "配置与当前生效值一致，未发生修改。": "Settings match the currently active values; nothing has changed.",
  "已保存 ": "Saved ",
  " 项配置，等待插件重启并加载新参数…": " settings; waiting for the plugin to restart and load the new values…",
  "保存配置失败：": "Failed to save settings: ",
  "已保存；等待宿主重启插件并重新连接…（面板每 8 秒自动重试，也可点右侧按钮立即重连）": "Saved; waiting for the host to restart the plugin and reconnect… (the panel retries every 8 seconds, or you can use the button on the right to reconnect now)",
  "已修改 ": "Changed ",
  " 项，其中 ": " settings, of which ",
  " 处输入无效，修正后才能保存。": " inputs are invalid and must be fixed before saving.",
  " 项，尚未保存。": " settings not saved yet.",
  "当前草稿与生效配置一致。": "The current draft matches the active settings.",
  "重新连接并刷新": "Reconnect and refresh",
  "撤销修改": "Discard changes",
  "正在保存…": "Saving…",
  "等待重启…": "Waiting for restart…",
  "保存并重启插件": "Save and restart plugin",
  "当前配置快照": "Current settings snapshot",
  "宿主没有返回配置字段元数据；以下为只读的生效值。重启 DSH 或更新插件后可获得完整的可编辑配置表单。": "The host did not return settings field metadata; below are the active values in read-only form. Restart DSH or update the plugin to get the full editable settings form.",
  "其他配置": "Other settings",
  " 项。": " settings.",
  "模型目录来自 DSH 当前已注册的 Provider；只为会话整理、工作区整理、全库整理分别选择，S1 与 merge 跟随会话整理，scan 与 tidy 跟随全库整理，留空跟随默认。": "The model catalog comes from the Providers currently registered in DSH; choose models separately for session tidying, workspace tidying, and library-wide tidying. S1 and merge follow session tidying; scan and tidy follow library-wide tidying; leave blank to follow the default.",
  "DSH llm 目录只提供对话模型；本插件当前不使用向量模型或向量检索。": "The DSH llm catalog provides chat models only; this plugin currently does not use embedding models or vector search.",
  "读取中…": "Reading…",
  "刷新模型目录": "Refresh model catalog",
  "从 DSH 目录选择": "Choose from DSH catalog",
  "留空（跟随默认 / 全局兜底）": "Leave blank (use default / global fallback)",
  "当前值：": "Current value: ",
  "（不在 DSH 目录中）": " (not in the DSH catalog)",
  "目录不可用：": "Catalog unavailable: ",
  "没有可用模型": "No models available",
  "手动输入 Provider / Model ID…": "Enter Provider / Model ID manually…",
  " 模型": " model",
  "留空（沿用默认/自动解析）": "Leave blank (use default / auto-resolve)",
  "留空（跟随默认路由）": "Leave blank (follow the default route)",
  "无效": "Invalid",
  "已修改": "Modified",
  "只读": "Read-only",
  "会产生费用": "Incurs costs",
  "仅调测": "Testing only",
  "会停用 S2": "Turns off S2",
  "输入无效：": "Invalid input: ",
  "当前选项：": "Current option: ",
  "默认值：": "Default: ",
  "运行配置（可编辑）· 共 ": "Runtime settings (editable) · total ",
  " 项，": " settings, managed in ",
  " 组统一管理": " groups",
  "这里覆盖三档模式（经济 / 默认 / 增强）、模型路由（会话整理、工作区整理、全库整理可选择 DSH 模型目录里的 Provider 与 Model；S1 与 merge 跟随会话整理，scan 与 tidy 跟随全库整理，留空跟随默认）、S1 审核与复核、S2 自动整理节奏与任务预算、召回常驻层与任务线预算、维护与每日遗忘、面板入口等全部配置。本插件目前不使用向量模型或向量检索。保存通过宿主 configEditor 写入并重启插件；面板先按元数据校验边界，宿主还会按真实 schema 再校验一次，失败时保留旧值并显示原因。": "This covers all settings: the three modes (Economy / Default / Enhanced), model routing (session tidying, workspace tidying, and library-wide tidying can each choose a Provider and Model from the DSH model catalog; S1 and merge follow session tidying, scan and tidy follow library-wide tidying, and blank follows the default), S1 review and re-checks, S2 auto-tidying cadence and task budgets, recall always-on layers and task-line budgets, maintenance and daily forgetting, and panel entry points. This plugin currently does not use embedding models or vector search. Saving writes through the host configEditor and restarts the plugin; the panel first validates bounds from metadata, and the host validates again against the real schema. On failure, old values are kept and the reason is shown.",
  "运行配置（当前只读）": "Runtime settings (read-only)",
  "宿主未提供可用的配置编辑能力；请通过 DSH 插件配置或 profile 修改。": "The host did not provide usable settings editing; please edit through DSH plugin settings or your profile.",
  "已确认本次用量；后续调用将按新的预期基线重新统计。": "Current usage confirmed; later calls will be measured against the new expected baseline.",
  "恢复调用失败：": "Failed to resume calls: ",
  "长期记忆 · 人工与整理": "Long-term memory · Manual & tidying",
  "人工记忆、置顶、合并审批、整理与遗忘的统一入口": "One place for manual memories, pinned notes, merge approvals, tidying, and forgetting",
  "读取面板总览失败：": "Failed to load panel overview: ",
  "正在连接宿主…": "Connecting to host…",
  "记忆模型调用因花费异常已暂停": "Memory model calls paused by the usage safety pause",
  "折算用量明显高于事前预期。": "Equivalent usage is well above the expected baseline.",
  "自动整理与对话旁挂调用保持暂停；你仍可点此按钮确认，或到「整理运行」页手动继续本次整理。这个确认会接受当前实际用量为新基线并解除全局暂停；若自动触发已开启，它也会恢复。不会中断正在生成的主对话。": "Auto-tidying and chat sidecar calls remain paused. You can still click this button to confirm, or go to Tidying runs to continue this tidying run manually. Confirming accepts current actual usage as the new baseline and lifts the global pause; if auto-triggering is on, it resumes too. The main chat response being generated will not be interrupted.",
  "触发时间：": "Triggered at: ",
  "请先核对用量或模型账单；确认接受本次花费后，再恢复记忆调用。": "Please check usage or your model bill first; resume memory calls only after you accept this usage.",
  "正在恢复…": "Resuming…",
  "已核对，恢复调用": "Reviewed — resume calls",
  "同步中…": "Syncing…",
  "已同步 · 8 秒自动刷新": "Synced · auto-refreshes every 8 seconds",
  "刷新总览失败：": "Failed to refresh overview: ",
  "关闭提示": "Dismiss notice",
  "管理人工记忆与置顶、审批系统提交的合并申请、触发或观察整理、查看遗忘清理，并统一查看与修改运行配置。": "Manage manual memories and pinned notes, approve merge requests submitted by the system, start or observe tidying, review forgetting cleanup, and view or edit runtime settings in one place.",
  "人工原文不可被 agent 修改": "Manual text cannot be changed by the assistant",
  "合并需 owner 审批": "Merges need owner approval",
  "每日自动遗忘": "Daily auto-forgetting"
};
    // Config metadata comes from the host bridge, so its labels and descriptions are
    // translated by value at the render boundary rather than duplicated in the JSX.
    Object.assign(UI_I18N_EN, {
      "有用": "Useful",
      "没用": "Not useful",
      "已标记为有用。": "Marked as useful.",
      "已标记为没用。这不等于删除。": "Marked as not useful. This is not a deletion.",
      "拆分申请": "Split requests",
      "真的帮到了": "It really helped",
      "判断不了": "Can't tell",
      "总开关与模式": "Master switches & modes",
      "插件总开关与三档整理模式。": "Plugin master switch and the three tidying modes.",
      "模型路由（DSH 模型目录）": "Model routing (DSH model catalog)",
      "只为会话整理、工作区整理、全库整理选择 Provider 与 Model；S1 与 merge 跟随会话整理，存量扫描与收尾跟随全库整理，不另设开关。留空跟随全局兜底或默认。目录来自当前 DSH 已注册的模型通道；本插件不使用向量模型。": "Choose a Provider and Model only for session tidying, workspace tidying, and library-wide tidying. S1 and merge follow session tidying; inventory scans and wrap-up follow library-wide tidying, with no separate switches. Leave blank to use the global fallback or default. The catalog comes from the model channels currently registered in DSH; this plugin does not use embedding models.",
      "S1：实时捕获、审核与复核": "S1: Real-time capture, review & verification",
      "每轮对话的 ② 候选抽取、③ 审核、① 复核。": "Runs on every turn: ② candidate extraction, ③ review, and ① verification.",
      "S2：自动整理与触发节奏": "S2: Auto-tidying and trigger cadence",
      "自动整理的开关、扫描频率与防抖；关闭自动触发不影响手动运行。": "Switches, scan frequency, and debounce for auto-tidying; turning off auto-triggering does not affect manual runs.",
      "S2：自动整理任务与本次运行预算": "S2: Auto-tidying tasks and per-run budget",
      "会话整理、工作区整理、全库整理的单轮输出、超时、阅读材料与批次上限。": "Per-round output, timeouts, reading material, and batch limits for session, workspace, and library-wide tidying.",
      "召回与常驻层预算": "Recall and always-on layer budgets",
      "A 通道常驻块与 B 通道任务线记忆索引的预算、条数与停留时间。": "Budgets, item counts, and dwell times for the A-channel always-on block and B-channel task-line memory index.",
      "维护、反馈与遗忘": "Maintenance, feedback & forgetting",
      "打分写入限额、迁移撤销、反馈保留期与每日自动遗忘巡检。": "Scoring write limits, migration rollback, feedback retention, and the daily auto-forgetting check.",
      "面板入口": "Panel entry points",
      "控制「长期记忆」在 DSH 侧边栏与设置页的入口；插件详情页的行配置入口始终保留作为兜底。": "Controls where Long-term memory appears in the DSH sidebar and settings page; the row config entry on the plugin details page always remains as a fallback.",
      "插件总开关": "Plugin master switch",
      "关闭后插件不注册任何钩子与工具。不能在设置面板里关闭：面板本身由插件提供，关闭后接口也会消失；请用 DSH 的插件管理或 profile 编辑。": "When off, the plugin registers no hooks or tools. You cannot turn it off from this settings panel: the panel itself is provided by the plugin, and its API disappears too. Use DSH plugin management or edit the profile instead.",
      "整理模式（三档）": "Tidying mode (three levels)",
      "决定 ② 候选抽取与 ① 复核各自拿到的物料和是否使用 LLM。三档都会写记忆，区别在“看多少、算多少”。": "Controls what input ② candidate extraction and ① verification receive and whether they use an LLM. All three modes write memories; they differ in how much they read and how much the LLM handles.",
      "经济（eco）": "Economy (eco)",
      "最省 Token：② 程序粗筛，① 吃加强版粗筛料。": "Lowest Token use: ② uses programmatic prefiltering; ① receives an enriched version of that prefiltered input.",
      "默认（default）": "Default (default)",
      "② 与 ① 都用 LLM，② 吃干净视图；质量与成本平衡。": "Both ② and ① use an LLM; ② gets the clean view. A balance of quality and cost.",
      "增强（enhance）": "Enhanced (enhance)",
      "② 用干净视图，① 用整轮原文；最细但最贵、上下文最大。": "② uses the clean view; ① uses the full raw round. Most thorough, but most expensive and largest context.",
      "辅助调用压到最低推理档": "Use the lowest reasoning level for helper calls",
      "开启后辅助调用请求该模型支持的最低推理档：实测可避免推理先耗光输出 Token 导致 JSON 截断；对没有推理档的模型无副作用。": "When on, helper calls request the lowest reasoning level the model supports. In testing this prevents reasoning from consuming the output Token budget and truncating JSON; it has no effect on models without reasoning levels.",
      "② 候选抽取：单次输出上限": "② Candidate extraction: max output per call",
      "程序粗筛/抽取阶段一次最多让模型输出多少 Token。必须覆盖最坏情况的候选条数，宁大勿小；太小会截断 JSON。": "Maximum Tokens the model may output in one prefiltering/extraction pass. It must cover the worst-case candidate count; err on the high side, since too low truncates the JSON.",
      "② 候选抽取：超时": "② Candidate extraction: timeout",
      "单次 ② 辅助调用的墙钟上限（毫秒）。超时该轮候选抽取失败但不影响主对话。": "Wall-clock limit (ms) for a single ② helper call. If it times out, candidate extraction for that turn fails, but the main conversation is unaffected.",
      "② 候选抽取：输入物料上限": "② Candidate extraction: max input material",
      "传给 ② 的会话物料字符上限；超出按前后截断。越大看得越全，但更贵、更慢。": "Character limit on the conversation material sent to ②; extra text is trimmed from both ends. A higher limit gives a fuller view, but costs more and runs slower.",
      "③ 候选审核开关": "③ Candidate review switch",
      "开启时 ③ 审核对新候选做通过/拒绝判断；关闭后候选审核步骤跳过（默认开启）。": "When on, ③ review decides pass or reject for each new candidate; when off, the candidate review step is skipped (on by default).",
      "③ 候选审核：输出上限": "③ Candidate review: max output",
      "审核一批候选时允许的最大输出 Token；只产出通过/拒绝的 JSON，通常不需要太大。": "Maximum output Tokens allowed when reviewing a batch of candidates. It only returns pass/reject JSON, so it usually does not need to be large.",
      "③ 候选审核：超时": "③ Candidate review: timeout",
      "单次 ③ 候选审核调用的墙钟上限（毫秒）。": "Wall-clock limit (ms) for a single ③ candidate review call.",
      "① 复核开关": "① Verification switch",
      "开启时 ① 复核上一轮原料并把确认的偏好/约定写成记忆；关闭后不再自动提炼。": "When on, ① verification checks the previous round's raw material and saves confirmed preferences and conventions as memories; when off, no automatic extraction occurs.",
      "① 复核：单次输出上限": "① Verification: max output per call",
      "① 复核一次最多输出多少 Token；过小会截断 JSON、漏提记忆。": "Maximum Tokens ① verification may output in one call; too low truncates JSON and misses memories.",
      "① 复核：超时": "① Verification: timeout",
      "单次 ① 复核调用的墙钟上限（毫秒）。": "Wall-clock limit (ms) for a single ① verification call.",
      "S2 主流程总开关": "S2 main flow master switch",
      "关闭后 S2 管理工具、三个自动触发与 S2 收尾流程都不运行；设置面板的观察/人工记忆/置顶/遗忘仍可使用。关闭会重启插件，并中断正在进行的整理。": "When off, the S2 management tools, all three auto-triggers, and the S2 wrap-up flow stop running. Viewing, manual memories, pinned notes, and forgetting in the settings panel remain available. Turning this off restarts the plugin and interrupts any tidying run in progress.",
      "自动整理总闸（会话 / 工作区 / 全库）": "Auto-tidying master switch (session / workspace / library-wide)",
      "打开后三个自动触发才会注册：会话整理、工作区整理、全库整理（默认每 7 天全量扫描与维护）。每次真实整理都会调用 LLM、耗时数分钟并产生费用；手动触发不受此开关影响。": "Only when on are the three auto-triggers registered: session tidying, workspace tidying, and library-wide tidying (a full scan and maintenance every 7 days by default). Each real tidying run calls an LLM, takes several minutes, and incurs costs; manual runs are not affected by this switch.",
      "定时全量扫描间隔": "Scheduled full-scan interval",
      "全库整理两次全量扫描之间的间隔（毫秒）。默认 7 天；越短越及时，但更频繁地调用模型与遍历全库。": "Interval (ms) between full scans in library-wide tidying. Defaults to 7 days; shorter is more timely, but calls the model and walks the whole library more often.",
      "积压审查阈值": "Review backlog threshold",
      "一条记忆被举旗等待复核多少天后，仍挂旗就报成 review-backlog；越小越早暴露遗留问题。": "How many days a flagged memory may wait for review before being reported as review-backlog if it is still flagged; smaller values surface lingering issues sooner.",
      "工作区整理触发阈值": "Workspace tidying trigger threshold",
      "同一工作区积压多少条未审核候选才触发一次工作区整理；越小越积极。": "Number of unreviewed candidates that must pile up in one workspace to trigger workspace tidying; lower is more eager.",
      "工作区整理触发冷却": "Workspace tidying cooldown",
      "两次工作区整理触发之间的最小间隔（毫秒），防止候选连续到来时反复起任务。": "Minimum interval (ms) between two workspace tidying triggers, to avoid starting runs repeatedly when candidates arrive back to back.",
      "会话整理空闲等待": "Session tidying idle delay",
      "一轮对话结束后等待多久没有新输入才排会话整理（毫秒）。留缓冲，避免与 ①② 抢同一轮；试运行配置用 300000（5 分钟）。": "How long (ms) to wait after a turn ends with no new input before queueing session tidying. This buffer keeps it from competing with ①② on the same turn; the trial-run configuration uses 300000 (5 minutes).",
      "会话整理冷却": "Session tidying cooldown",
      "同一会话两次会话整理之间的最小间隔（毫秒）。没有这道闸时每轮结束都会排队，实测会连续多批 agent 运行；试运行配置用 7200000（2 小时）。": "Minimum interval (ms) between two session tidying runs in the same session. Without this gate, every turn would queue a run at the end, and in testing that led to multiple back-to-back batches of assistant runs; the trial-run configuration uses 7200000 (2 hours).",
      "单次最多处理会话数": "Max sessions per run",
      "一次整理运行最多读几个会话；超出的留到下一轮（游标续跑）。越小越省，但全量覆盖更慢。": "Maximum number of sessions a single tidying run reads; the rest wait for the next run (resuming from a cursor). Lower saves cost, but full coverage takes longer.",
      "自动整理任务：单轮输出上限": "Auto-tidying task: max output per round",
      "每个自动整理任务中模型每一轮最多输出多少 Token。默认 32000 给“读十几条 + 改十几条 + 写报告”留余量；太小会在最后一次工具调用后被截断，走不到 memory_report。": "Maximum Tokens the model may output per round of each auto-tidying task. The default 32000 leaves room for reading a dozen or so items, editing a dozen or so, and writing a report; too low truncates after the last tool call before it can reach memory_report.",
      "S2 执行通道": "S2 execution channel",
      "dsh = 使用 DSH 一次性 agent；worker = 纯 Node 子进程只发模型 HTTP，工具/台账/预算/取消由插件自己执行。worker 不加载宿主插件，因此不受其进程内压缩拦截影响。": "dsh = uses a one-shot DSH assistant; worker = a plain Node child process that only sends model HTTP requests, while the plugin itself handles tools, ledger, budgets, and cancellation. The worker does not load host plugins, so it is not affected by the host's in-process compaction interception.",
      "worker 通道 API 地址": "Worker channel API URL",
      "s2Executor=worker 时必填，OpenAI 兼容 API 根地址，例如 http://127.0.0.1:3425/v1（不含 /chat/completions）。": "Required when s2Executor=worker. The root URL of an OpenAI-compatible API, for example http://127.0.0.1:3425/v1 (without /chat/completions).",
      "worker 通道密钥环境变量": "Worker channel API key environment variable",
      "worker 从该环境变量读取 API key；密钥本身不写入配置或交给子进程的 stdin。": "The worker reads the API key from this environment variable; the key itself is not written to config or passed to the child process's stdin.",
      "worker 通道单任务最大轮数": "Worker channel: max rounds per task",
      "worker 通道一次任务最多发多少轮模型请求；防止模型不调用 memory_report 而无限循环。": "Maximum number of model-request rounds the worker channel may send for one task; prevents an infinite loop if the model never calls memory_report.",
      "单次整理运行总超时": "Total timeout per tidying run",
      "一整次整理从开始到结束的墙钟上限（毫秒），超时中止并留痕。默认 45 分钟（2700000）是按实测中位约 300 秒、最长 1501 秒留的防挂死余量。": "Wall-clock limit (ms) for a whole tidying run from start to finish; on timeout it is aborted and recorded. The default 45 minutes (2700000) is a hang-prevention margin based on a measured median of about 300 seconds and a maximum of 1501 seconds.",
      "任务停滞判定": "Task stall detection",
      "一次任务内多久没有任何新事件就判定卡死（毫秒）。触发后取消当前 turn 并丢弃该角色，下次任务重建。与总超时的区别是它看“进程是否还动”。": "How long (ms) a task may go without any new event before it is considered stuck. When triggered, the current turn is cancelled and that role is discarded and rebuilt for the next task. Unlike the total timeout, this checks whether the process is still making progress.",
      "存量审查：每批条数": "Inventory scan: items per batch",
      "存量审查每次送给模型比对多少条记忆。条数越大产出越大越容易截断 JSON；默认 12 是实测后从 40 调下来的。": "How many memories the inventory scan sends to the model for comparison at a time. More items mean more output and a higher risk of truncating JSON; the default of 12 was lowered from 40 after testing.",
      "存量审查：单次最多批数": "Inventory scan: max batches per run",
      "一次整理运行最多做几批存量审查（批数 × 每批条数 = 本次体检规模）。读不完留到下一轮，防止一次把 Token 预算打穿。": "Maximum inventory-scan batches in one tidying run (batches × items per batch = the size of this checkup). Unread items wait for the next run, so a single run does not exhaust the Token budget.",
      "③ 候选审核：S2 输出上限": "③ Candidate review: S2 max output",
      "S2 内再次调用审核步骤时的输出 Token 上限；与 s1 的 auditMaxOutputTokens 分开配置，默认 3000。": "Output Token limit when the review step is called again inside S2; configured separately from s1's auditMaxOutputTokens, default 3000.",
      "存量审查：单批输出上限": "Inventory scan: max output per batch",
      "存量审查单次调用的输出上限。要逐组比对一批记忆，产出比一次候选审核大得多；3000 实测全被截断，默认 8000 且独立于 ③ 的旋钮。": "Output limit for a single inventory-scan call. It compares a batch of memories group by group, so its output is much larger than a candidate review; in testing 3000 always truncated, so the default is 8000, independent of the ③ setting.",
      "tidy 补关键词批次上限": "Keyword backfill limit (tidy)",
      "一次全库整理最多给多少条 derived 记忆补关键词；0 = 关闭。只处理未归档有效且无关键词的 derived，owner 人工条不动。": "Maximum number of derived memories that library-wide tidying may backfill with keywords in one run; 0 = off. Only valid, unarchived derived memories without keywords are handled; manual owner entries are left untouched.",
      "整轮视图抽样周期（enhance）": "Full-round view sampling period (enhance)",
      "enhance 模式下每隔多少轮抽 1 轮使用整轮原文视图；0 = 不用整轮视图。只影响 enhance。": "In enhance mode, use the full raw-round view for 1 out of every N turns; 0 = never use the full-round view. Affects enhance only.",
      "单次任务阅读材料总上限": "Total reading material limit per task",
      "一次整理任务塞进提示词的阅读材料总字符数上限（所有会话合计），防止撑爆上下文。": "Maximum total characters of reading material placed in the prompt for one tidying task (across all sessions), to keep the context from overflowing.",
      "单会话材料上限": "Per-session material limit",
      "多会话整理时每个会话正文材料单独截断到多少字符；太小会漏上下文。": "When tidying multiple sessions, each session's body text is truncated to this many characters; too low misses context.",
      "记忆库摘要最多列出": "Max entries in memory library summary",
      "整理提示词中记忆库摘要最多列多少条；库很大时限制长度，超出部分仍可由工具按需检索。": "Maximum entries listed in the memory library summary in the tidying prompt; caps length for large libraries, and tools can still search the rest on demand.",
      "A 通道：常驻块开关": "A channel: always-on block switch",
      "是否每轮注入常驻记忆块（人工置顶 + active 高显著性记忆）。关闭后 A 档位只剩工具可见；排查或对比实验时用。": "Whether to inject the always-on memory block each turn: pinned notes plus active memories with high importance (salience). When off, the A tier is visible only to tools; use this for troubleshooting or comparison experiments.",
      "A 通道：常驻块预算": "A channel: always-on block budget",
      "每轮常驻记忆块的 Token 预算（按 1 token ≈ 1.7 中文字符换算）。owner 置顶 pins 优先级最高先占，余下才给 active 记忆；0 = 不给记忆留额度。": "Token budget for the always-on memory block per turn (converted at 1 token ≈ 1.7 Chinese characters). Owner-pinned notes have the highest priority and claim budget first; active memories get what remains; 0 = reserve no budget for memories.",
      "B 通道：任务线索引预算": "B channel: task-line index budget",
      "被动索引块（B 通道）的 Token 预算，换算口径同上；0 = 关闭 B 通道，不注入任何清单。": "Token budget for the passive index block (B channel), using the same conversion; 0 = turn off the B channel and inject no list.",
      "B 通道：单会话最多列出条数": "B channel: max entries per session",
      "每个会话的 B 清单最多列多少条，是字符预算之外的兜底上限；先到字符预算就停。": "Maximum entries in each session's B list; a fallback cap in addition to the character budget. It stops at whichever limit is reached first.",
      "会话整理：最多提名条数": "Session tidying: max nominations",
      "会话整理一次最多向会话级 B 名单提名多少条（整份替换）；0 = 不提名。": "Maximum entries session tidying may nominate to the session-level B list in one run (replacing the whole list); 0 = no nominations.",
      "会话整理提名条目停留回合": "Turns session-tidying nominations stay",
      "会话整理写进 B 名单的条目默认维持多少个用户回合（从写入后开始计 turn/start），到期自动退出。": "How many user turns entries written to the B list by session tidying stay by default (counted from the turn/start after writing); they expire automatically.",
      "模型点名条目停留回合": "Turns model-named entries stay",
      "主模型用 memory_use 点名的条目默认维持几个用户回合；比会话整理提名短，因为它是临时唤起。": "How many user turns entries named by the main model via memory_use stay by default; shorter than session-tidying nominations because this is a temporary recall.",
      "B 块无变化时的重发间隔": "Resend interval when the B block is unchanged",
      "B 块内容没变时，距上次可见注入超过这么多轮就重发一遍更新版（防 compaction 漏网）；≤0 关闭重发。": "When the B block is unchanged, resend the updated version if this many turns have passed since it was last visibly injected (in case compaction drops it); ≤0 turns off resending.",
      "单次整理最多改多少条显著性/档位": "Max importance/tier changes per tidying run",
      "一次整理运行内成功修改 salience 或 recall 的次数上限（只数成功写入；无差异与冲突不占额）。调大能让 agent 更自由调权重，但大面积漂移会让每轮常驻块都变、破坏 KV 前缀缓存。": "Maximum number of successful changes to salience or recall tier in one tidying run (only successful writes count; unchanged or conflicting updates do not consume quota). Raising it gives the assistant more freedom to adjust weights, but widespread drift changes the always-on block every turn and breaks the KV prefix cache.",
      "允许撤销迁移（仅调测）": "Allow migration rollback (testing only)",
      "仅供调测：开启后 memory_s2_archive(action=\"revert\") 才可把已迁移记忆还原到原工作区。它动的是用户数据归属，正常使用不应打开；默认 false。": "For testing only: when on, memory_s2_archive(action=\"revert\") can move migrated memories back to their original workspace. This changes the ownership of user data and should not be enabled in normal use; default false.",
      "反馈事件保留天数": "Feedback event retention (days)",
      "⑥ 使用与反馈事件表的保留天数。过期行在运行收尾时折叠进终身累计统计（feedbackstats）后删除；活跃行不删。": "Retention period in days for the ⑥ usage and feedback events table. Expired rows are folded into lifetime cumulative stats (feedbackstats) at wrap-up and then deleted; live rows are not deleted.",
      "自动遗忘保留期（天）": "Auto-forgetting retention (days)",
      "已退场的 derived 记忆（invalid / stale / 旧合并源）距最后一次更新满这么多天，才由 S2 收尾或每日巡检物理删除。archived 与 owner 人工条不会自动删，只能由 owner 在面板或接口显式遗忘。": "Retired derived memories (invalid / stale / old merge sources) are permanently deleted by the S2 wrap-up or daily check only once this many days have passed since their last update. Archived entries and manual owner entries are never auto-deleted; the owner must explicitly forget them in the panel or API.",
      "每日自动遗忘巡检": "Daily auto-forgetting check",
      "独立轻量定时器：启动后约 15 秒补扫一次，之后按间隔扫描到期退场记忆并物理清理；纯程序、不调用 LLM，与 S2 开关相互独立，和 S2 收尾的清理共用同一策略与锁。": "An independent lightweight timer: it runs a catch-up scan about 15 seconds after startup, then scans at each interval for retired memories due for permanent cleanup. It is pure code with no LLM calls, independent of the S2 switch, and shares the same policy and lock as cleanup at S2 wrap-up.",
      "自动遗忘巡检间隔": "Auto-forgetting check interval",
      "每日自动遗忘定时器的扫描间隔（毫秒），默认 24 小时。小于 1000 ms 或非法值会被代码回退为 24 小时；面板边界为 1 秒到 30 天。修改后需重启插件以重建定时器。": "Scan interval (ms) for the daily auto-forgetting timer; default 24 hours. Values below 1000 ms or invalid values fall back to 24 hours in code; the panel accepts 1 second to 30 days. Restart the plugin after changing it to rebuild the timer.",
      "DSH 侧边栏入口": "DSH sidebar entry",
      "开启后在 DSH 左侧栏显示「长期记忆」入口，点击直接打开同一套记忆面板；默认开启。关闭后仍可从插件详情页的行配置入口进入。保存后宿主重启本插件，客户端会在数秒内自动同步入口显隐，无需刷新页面。": "When on, a Long-term memory entry appears in the DSH left sidebar and opens the same memory panel; on by default. When off, you can still open it from the row config entry on the plugin details page. After saving, the host restarts this plugin and the client syncs the entry's visibility within a few seconds, with no page refresh needed.",
      "DSH 设置页入口": "DSH settings page entry",
      "开启后在 DSH 设置导航中增加「长期记忆」页，直接显示同一套记忆面板（不跳转到侧边栏）；默认关闭。无论开关如何，插件详情页的行配置入口始终保留作为兜底。保存后宿主重启本插件，客户端会在数秒内自动同步入口显隐。": "When on, a Long-term memory page is added to DSH settings navigation and shows the same memory panel directly (without switching to the sidebar); off by default. Regardless of this switch, the row config entry on the plugin details page always remains as a fallback. After saving, the host restarts this plugin and the client syncs the entry's visibility within a few seconds.",
      "待审批轻提示": "Approval notifications",
      "在 DSH 窗口右下角提示待审批的合并或拆分申请：小弹框倒计时后收起为状态条，点「全部已读」后消失。只在 DSH 窗口内显示，不调用系统通知、不申请权限；默认开启。保存后由宿主重启插件生效。": "Shows pending merge and split requests in the bottom-right corner of the DSH window: a small popup counts down, then collapses into a compact status bar; choosing Mark all read dismisses it. It stays inside DSH, never calls system notifications or requests permissions, and is on by default. Saving applies it when the host restarts the plugin.",
      "全局辅助模型（默认兜底）": "Global helper model (default fallback)",
      "所有辅助调用共用的兜底模型。没有单独配置的 S1/S2 调用优先使用它；留空时 S1 沿用当前会话模型，S2 沿用 DSH 默认模型或活会话模型。只影响插件的辅助调用，不改变主对话模型。": "The fallback model shared by all helper calls. S1/S2 calls without their own model use it first; when blank, S1 uses the current session model, and S2 uses the DSH default model or the live session's model. This affects only the plugin's helper calls, not the main chat model.",
      "全局辅助模型（默认兜底） · Model": "Global helper model (default fallback) · Model",
      "由「全局辅助模型（默认兜底）」模型选择器同时写入；不需要单独编辑。": "Written together by the Global helper model (default fallback) model picker; no need to edit separately.",
      "会话整理": "Session tidying",
      "会话整理 使用的模型；S1 的检测/审核/复核与 merge共用这一配置，不单独设置模型。留空跟随全局辅助模型或该角色的默认路由；不改变主对话模型。": "Model used by session tidying; S1 detection/review/verification and merge share this setting and do not choose a model separately. Leave blank to follow the global helper model or this role's default route; does not change the main chat model.",
      "会话整理 · Model": "Session tidying · Model",
      "由「会话整理」模型选择器同时写入；不需要单独编辑。": "Written together by the Session tidying model picker; no need to edit separately.",
      "工作区整理": "Workspace tidying",
      "工作区整理 使用的模型；仅工作区整理自身共用这一配置，不单独设置模型。留空跟随全局辅助模型或该角色的默认路由；不改变主对话模型。": "Model used by workspace tidying; only workspace tidying itself shares this setting and does not choose a model separately. Leave blank to follow the global helper model or this role's default route; does not change the main chat model.",
      "工作区整理 · Model": "Workspace tidying · Model",
      "由「工作区整理」模型选择器同时写入；不需要单独编辑。": "Written together by the Workspace tidying model picker; no need to edit separately.",
      "全库整理": "Library-wide tidying",
      "全库整理 使用的模型；全库整理的存量扫描与收尾调用共用这一配置，不单独设置模型。留空跟随全局辅助模型或该角色的默认路由；不改变主对话模型。": "Model used by library-wide tidying; its inventory scans and wrap-up calls share this setting and do not choose a model separately. Leave blank to follow the global helper model or this role's default route; does not change the main chat model.",
      "全库整理 · Model": "Library-wide tidying · Model",
      "由「全库整理」模型选择器同时写入；不需要单独编辑。": "Written together by the Library-wide tidying model picker; no need to edit separately.",
      "tokens": "tokens",
      "ms": "ms",
      "chars": "characters",
      "days": "days",
      "entries": "entries",
      "sessions": "sessions",
      "steps": "rounds",
      "batches": "batches",
      "count": "times",
      "turns": "turns"
    });

    Object.assign(UI_I18N_EN, {
      '面板语言': 'Panel language',
      '跟随宿主': 'Follow host',
      '自动（宿主或系统）': 'Auto (host or system)',
      '界面语言': 'Interface language',
      '界面语言只影响这块记忆面板，不会更改 DSH 或系统中的其他页面。': 'This only changes the language of the memory panel, not the rest of DSH or your system.',
      '中文': '中文',
      'English': 'English',
      '批准并拆分': 'Approve and split',
      '驳回': 'Reject',
      '拆分申请已驳回。': 'Split request rejected.',
      '申请记录已移入历史。': 'Request moved to history.',
      '系统申请': 'Decided by system',
      'owner 申请': 'Decided by owner',
      '这条申请已过期，不能直接应用': 'This request is out of date and cannot be applied directly',
      '原记忆在申请后发生了变化，请让整理流程重新申请。': 'The source memory changed after the request was made. Ask the tidying flow to submit a new request.',
    });
    const UI_LANGUAGE_KEY = 'tluo-memory.ui-language';
    const UI_LANGUAGE_EVENT = 'tluo-memory:language';
    function normalizeUiLanguage(value) {
      const raw = String(value || '').trim().toLowerCase();
      if (raw === 'zh' || raw.startsWith('zh-') || raw.startsWith('zh_') || raw === 'cn' || raw.startsWith('zh_')) return 'zh';
      if (raw === 'en' || raw.startsWith('en-') || raw.startsWith('en_')) return 'en';
      return '';
    }
    function readSystemUiLanguage() {
      try {
        const nav = typeof navigator !== 'undefined' ? navigator : null;
        const list = nav ? (Array.isArray(nav.languages) && nav.languages.length ? nav.languages : [nav.language]) : [];
        for (const item of list) {
          const found = normalizeUiLanguage(item);
          if (found) return found;
        }
      } catch (err) { /* Hosts may expose a restricted navigator. */ }
      return 'zh';
    }
    function readStoredUiPreference() {
      try {
        const storage = (typeof window !== 'undefined' && window.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
        const value = storage && typeof storage.getItem === 'function' ? storage.getItem(UI_LANGUAGE_KEY) : null;
        if (value === 'auto' || value === 'zh' || value === 'en') return value;
      } catch (err) { /* Storage can be disabled by the host or privacy settings. */ }
      return 'auto';
    }
    let uiLanguagePreference = readStoredUiPreference();
    let hostUiLanguage = '';
    const uiLanguageListeners = new Set();
    function resolveUiLanguage() {
      if (uiLanguagePreference === 'zh' || uiLanguagePreference === 'en') return uiLanguagePreference;
      if (hostUiLanguage === 'zh' || hostUiLanguage === 'en') return hostUiLanguage;
      return readSystemUiLanguage();
    }
    let uiLanguage = resolveUiLanguage();
    function notifyUiLanguage() {
      for (const listener of [...uiLanguageListeners]) {
        try { listener(); } catch (err) { /* A closed panel must not block the others. */ }
      }
    }
    function refreshUiLanguage() {
      const next = resolveUiLanguage();
      const changed = next !== uiLanguage;
      uiLanguage = next;
      if (changed) notifyUiLanguage();
      return changed;
    }
    function T(text) {
      if (uiLanguage !== 'en' || typeof text !== 'string') return text;
      return Object.prototype.hasOwnProperty.call(UI_I18N_EN, text) ? UI_I18N_EN[text] : text;
    }
    // Dynamic sentences (counts, dates, ids, confirmations) are written whole in
    // both languages so English word order and pluralisation stay natural.
    function tr(zh, en) { return uiLanguage === 'en' ? en : zh; }
    function uiLocale() { return uiLanguage === 'en' ? 'en-US' : 'zh-CN'; }
    function subscribeUiLanguage(listener) {
      if (typeof listener !== 'function') return () => {};
      uiLanguageListeners.add(listener);
      return () => uiLanguageListeners.delete(listener);
    }
    function useUiLanguage() {
      const [, setRevision] = useState(0);
      useEffect(() => subscribeUiLanguage(() => setRevision((n) => n + 1)), []);
      return uiLanguage;
    }
    function getUiLanguageState() {
      return { language: uiLanguage, preference: uiLanguagePreference, hostLocale: hostUiLanguage };
    }
    function setUiLanguagePreference(value) {
      if (value !== 'auto' && value !== 'zh' && value !== 'en') return false;
      uiLanguagePreference = value;
      try {
        const storage = (typeof window !== 'undefined' && window.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
        if (storage && typeof storage.setItem === 'function') storage.setItem(UI_LANGUAGE_KEY, value);
      } catch (err) { /* The in-memory choice still applies for this page. */ }
      uiLanguage = resolveUiLanguage();
      notifyUiLanguage();
      return true;
    }
    function setHostUiLanguage(value) {
      const raw = value && typeof value === 'object' ? (value.active ?? value.locale ?? value.language ?? '') : value;
      const next = normalizeUiLanguage(raw);
      if (next === hostUiLanguage) return false;
      hostUiLanguage = next;
      return refreshUiLanguage();
    }
    function readHostUiLanguage(ctx) {
      try {
        if (!ctx || !ctx.locale) return '';
        let value = '';
        if (typeof ctx.locale.getLocale === 'function') value = ctx.locale.getLocale();
        if ((!value || typeof value === 'object') && typeof ctx.locale.getSnapshot === 'function') {
          const snap = ctx.locale.getSnapshot();
          value = snap && typeof snap === 'object' ? snap.active : snap;
        }
        if ((!value || typeof value === 'object') && ctx.locale.active) value = ctx.locale.active;
        return value;
      } catch (err) { return ''; }
    }

    const LANGUAGE_DISPLAY_ATTRS = new Set(['title', 'aria-label', 'aria-description', 'placeholder', 'alt', 'label', 'hint', 'help', 'emptyText']);
    // RawText is an explicit escape hatch for user data and backend diagnostics.
    // Those strings must never be looked up in the UI dictionary, even when a
    // memory happens to contain a word such as "记忆" or "取消".
    function raw(value) {
      return { __tluoRawText: value == null ? '' : String(value) };
    }
    function RawText({ value }) {
      return rawH('span', { className: 'tluo-mem-raw-text' }, value);
    }
    function translateDisplayValue(value) {
      if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, '__tluoRawText')) return value.__tluoRawText;
      if (typeof value === 'string') return T(value);
      if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? T(item) : item));
      return value;
    }
    // Translate text at the render boundary. Static literals stay readable dictionary keys,
    // and switching language only needs a re-render of this panel.
    function h(type, props, ...children) {
      let nextProps = props;
      if (props && typeof props === 'object') {
        let copied = false;
        for (const name of LANGUAGE_DISPLAY_ATTRS) {
          if (Object.prototype.hasOwnProperty.call(props, name) && props[name] != null) {
            const translated = translateDisplayValue(props[name]);
            if (translated !== props[name]) {
              if (!copied) { nextProps = { ...props }; copied = true; }
              nextProps[name] = translated;
            }
          }
        }
      }
      const translateChild = (child) => {
        if (typeof child === 'string') return T(child);
        if (Array.isArray(child)) return child.map(translateChild);
        if (child && typeof child === 'object' && Object.prototype.hasOwnProperty.call(child, '__tluoRawText')) {
          return rawH(RawText, { value: child.__tluoRawText });
        }
        return child;
      };
      const nextChildren = children.map(translateChild);
      return rawH(type, nextProps, ...nextChildren);
    }
    const rawH = React.createElement;

    const RPC_URL = '/api/tluo-memory/rpc';
    const TAB_IDS = ['overview', 'memories', 'pins', 'proposals', 'feedback', 'runs', 'forget', 'config'];
    const TABS = [
      { id: 'overview', label: '总览' },
      { id: 'memories', label: '记忆' },
      { id: 'pins', label: '置顶' },
      { id: 'proposals', label: '申请审批' },
      { id: 'feedback', label: '反馈观察' },
      { id: 'runs', label: '整理运行' },
      { id: 'forget', label: '遗忘清理' },
      { id: 'config', label: '运行配置' },
    ];
    const ENTRY_PANEL_ID = 'dsh-tluo-memory';
    const ENTRY_LABEL = '长期记忆';
    const ENTRY_POLL_MS = 4000;
    const APPROVAL_READ_KEY = 'tluo-memory.approval-read';
    const APPROVAL_POLL_MS = 4000;
    const APPROVAL_TOAST_SECONDS = 8;
    const APPROVAL_COLLAPSE_MS = 240;
    const approvalNavigationListeners = new Set();
    let pendingApprovalFilter = null;

    function readApprovalReadKeys() {
      try {
        const storage = (typeof window !== 'undefined' && window.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
        if (!storage || typeof storage.getItem !== 'function') return new Set();
        const parsed = JSON.parse(storage.getItem(APPROVAL_READ_KEY) || '[]');
        return new Set(Array.isArray(parsed) ? parsed.filter((key) => typeof key === 'string') : []);
      } catch (err) { return new Set(); }
    }
    function saveApprovalReadKeys(keys) {
      try {
        const storage = (typeof window !== 'undefined' && window.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
        if (storage && typeof storage.setItem === 'function') storage.setItem(APPROVAL_READ_KEY, JSON.stringify(Array.from(keys).slice(-300)));
      } catch (err) { /* Read marks remain valid for this page even when storage is unavailable. */ }
    }
    function subscribeApprovalNavigation(fn) {
      approvalNavigationListeners.add(fn);
      if (pendingApprovalFilter) {
        const filter = pendingApprovalFilter;
        pendingApprovalFilter = null;
        fn(filter);
      }
      return () => approvalNavigationListeners.delete(fn);
    }
    function navigateToApprovals(ctx, filter) {
      const target = filter === 'merge' || filter === 'split' ? filter : 'all';
      if (approvalNavigationListeners.size) {
        pendingApprovalFilter = null;
        for (const fn of [...approvalNavigationListeners]) {
          try { fn(target); } catch (err) { /* A stale hidden panel must not block the visible one. */ }
        }
      } else {
        pendingApprovalFilter = target;
      }
      try {
        if (ctx && ctx.layout && typeof ctx.layout.selectPanel === 'function') ctx.layout.selectPanel(ENTRY_PANEL_ID);
      } catch (err) { /* If the host moved away, the panel entry stays available without throwing. */ }
    }

    const SCOPE_LABEL = { global: '全局', workspace: '工作区', session: '会话' };
    const VALIDITY_LABEL = { valid: '有效', stale: '已过时', invalid: '已失效' };
    const RECALL_LABEL = { active: '常驻 A', passive: '按需 B', unlisted: '未列入索引' };
    const RUN_STATUS = { completed: '已完成', partial: '部分完成', failed: '失败', skipped: '已跳过', running: '运行中', queued: '排队中', interrupted: '已中断' };
    const ROLE_LABEL = { idle: '会话整理', backlog: '工作区整理', timer: '全库整理' };
    // B4：中断运行的停因/拒绝原因映射为双语，不把内部 reason code 直接展示给用户。
    const RUN_STOP_REASON = {
      'usage-guard': ['护栏暂停', 'Usage-guard pause'],
      'needs-review': ['待人工核对', 'Needs review'],
      maintenance: ['插件维护/重启中断', 'Interrupted by plugin maintenance or restart'],
      restart: ['插件重启中断', 'Interrupted by a plugin restart'],
      'plugin-restart': ['插件重启中断', 'Interrupted by a plugin restart'],
      shutdown: ['宿主关闭中断', 'Interrupted by host shutdown'],
      'host-shutdown': ['宿主关闭中断', 'Interrupted by host shutdown'],
      error: ['运行出错中断', 'Interrupted by an error'],
      timeout: ['运行超时中断', 'Interrupted by a timeout'],
      cancelled: ['运行已取消', 'Run cancelled'],
      abandoned: ['运行已放弃', 'Run abandoned'],
      'owner-abandon': ['已被 owner 放弃', 'Abandoned by the owner'],
    };
    const RUN_REJECT_REASON = {
      'already-running': ['已有整理任务正在运行', 'Another tidying run is already running'],
      'already-reported': ['该运行已经完成上报，无法继续', 'This run has already been reported and cannot continue'],
      'usage-guard': ['记忆模型调用处于护栏暂停中，请先确认本次花费', 'Memory calls are paused by the usage guard; confirm this usage first'],
      'needs-review': ['上次写操作结果不确定，请先重新核对', 'The previous write result is uncertain; recheck it first'],
      'not-resumable': ['该运行当前不可继续', 'This run cannot be continued right now'],
      'not-found': ['未找到该运行记录', 'The run record was not found'],
      'manual-only': ['只能由 owner 手动继续', 'Only the owner can continue this run manually'],
      'not-interrupted': ['该运行已不在中断状态', 'This run is no longer interrupted'],
      busy: ['整理任务正忙，请稍后再试', 'Tidying is busy; try again shortly'],
      unavailable: ['当前宿主不支持该操作', 'This operation is unavailable in this host'],
    };
    function runBilingualText(map, code) {
      if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(map, code)) return null;
      const pair = map[code];
      return uiLanguage === 'en' ? pair[1] : pair[0];
    }
    function runStopReasonText(code) {
      return runBilingualText(RUN_STOP_REASON, code) || tr('运行被中断', 'The run was interrupted');
    }
    function runRejectText(r) {
      const mapped = runBilingualText(RUN_REJECT_REASON, r && r.reason);
      const detail = r && typeof r.detail === 'string' ? r.detail.trim() : '';
      if (mapped) return mapped + (detail ? tr('：', ': ') + detail : '');
      if (detail) return detail;
      return tr('请求未被接受', 'The request was not accepted');
    }
    function runBlockedReasonText(r) {
      const resume = r && r.resume && typeof r.resume === 'object' ? r.resume : null;
      const blocked = resume && resume.blockedBy;
      if (blocked === 'usage-guard' || (r && r.guardBlocked)) return runBilingualText(RUN_REJECT_REASON, 'usage-guard');
      if (blocked === 'needs-review' || (r && r.reviewable)) return runBilingualText(RUN_REJECT_REASON, 'needs-review');
      return runBilingualText(RUN_REJECT_REASON, 'not-resumable');
    }
    const DOMAIN_LABEL = { owner: '用户全局（owner）', team: '团队（team）', project: '项目（project）', agent: '智能体（agent）', task: '任务会话（task）' };
    const ORIGIN_LABEL = { owner: 'owner 人工', derived: 'derived 系统' };
    const CONFIDENCE_BAND_LABEL = { high: '确认正确', medium: '好像正确', low: '较低' };
    const EMPTY_FILTER = { q: '', origin: 'all', project: 'all', domain: 'all', timeField: 'updated', timeRange: 'all', confidence: 'all', status: 'all', pinned: false };
    const PAGE_SIZE_OPTIONS = [5, 10, 20];
    const DEFAULT_PAGE_SIZE = 10;
    const BACK_TO_TOP_THRESHOLD = 240;
    async function rpc(action, payload = {}) {
      let response;
      try {
        response = await fetch(RPC_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, payload }),
        });
      } catch (err) {
        throw new Error(tr('无法连接宿主设置桥：', 'Cannot connect to the host settings bridge: ') + ((err && err.message) || String(err)));
      }
      let body = null;
      try {
        body = await response.json();
      } catch (err) {
        throw new Error(tr('宿主设置桥返回了非 JSON 响应（HTTP ', 'The host settings bridge returned a non-JSON response (HTTP ') + response.status + ')');
      }
      if (!response.ok || !body || body.ok !== true) {
        throw new Error((body && body.error) || (tr('请求失败（HTTP ', 'Request failed (HTTP ') + response.status + ')'));
      }
      return body.value;
    }

    function fmtDate(ts) {
      if (!ts) return '—';
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '—';
      return d.toLocaleString(uiLocale(), { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function fmtAgo(ts) {
      if (!ts) return tr('从未', 'Never');
      const diff = Date.now() - Number(ts);
      if (!Number.isFinite(diff)) return '—';
      if (diff < 0) return tr('刚刚', 'Just now');
      if (diff < 60000) return tr('刚刚', 'Just now');
      if (diff < 3600000) return Math.floor(diff / 60000) + tr(' 分钟前', ' min ago');
      if (diff < 86400000) return Math.floor(diff / 3600000) + tr(' 小时前', ' hr ago');
      return Math.floor(diff / 86400000) + tr(' 天前', ' days ago');
    }

    function fmtDuration(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n < 0) return '—';
      if (n < 1000) return Math.round(n) + ' ms';
      if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + tr(' 秒', ' sec');
      const m = Math.floor(n / 60000);
      const s = Math.round((n % 60000) / 1000);
      return tr(m + ' 分 ' + s + ' 秒', m + ' min ' + s + ' sec');
    }

    function fmtInterval(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n < 0) return '—';
      if (n >= 86400000) return (n / 86400000).toFixed(n % 86400000 === 0 ? 0 : 1) + tr(' 天', ' days');
      if (n >= 3600000) return (n / 3600000).toFixed(n % 3600000 === 0 ? 0 : 1) + tr(' 小时', ' hr');
      if (n >= 60000) return (n / 60000).toFixed(0) + tr(' 分钟', ' min');
      return (n / 1000).toFixed(0) + tr(' 秒', ' sec');
    }

    function fmtPercent(v) {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n * 100) + '%' : '—';
    }

    function fmtTokens(v) {
      const n = Math.max(0, Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
      if (n >= 1000000) return (Math.round(n / 10000) / 100) + 'M';
      if (n >= 1000) {
        const k = Math.round(n / 10) / 100;
        return k >= 1000 ? (Math.round(n / 10000) / 100) + 'M' : k + 'k';
      }
      return String(n);
    }

    function fmtCount(v) {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.round(n)).toLocaleString(uiLocale()) : '0';
    }

    // 用量暂停的原因由账本持久化；英文界面按同一份结构化数字重建，避免暴露中文长句。
    function usageGuardReason(guard) {
      const g = guard || {};
      if (uiLanguage !== 'en') return g.reason || '折算用量明显高于事前预期。';
      if (g.code !== 'usage-deviation') return 'Memory-model usage is well above the forecast.';
      const when = g.scope === 'month' ? 'this month’s' : 'today’s';
      const n = (v) => fmtTokens(Number(v) || 0);
      const ratio = Number(g.ratio);
      return when + ' equivalent memory-model usage is well above the forecast: ' + n(g.actualUnits)
        + ' equivalent tokens (raw ' + n(g.actualTokens) + ' tokens), against a forecast of about '
        + n(g.plannedUnits) + (Number.isFinite(ratio) ? ' (' + ratio + '×)' : '')
        + '. Estimated as uncached input ×1, cache read ×0.25, cache write ×1.25, output ×5; this is not your provider’s actual bill.';
    }

    const KIND_LABEL = {
      scan: '存量审查',
      tidy: '关键词整理',
      compact: '上下文压缩摘要',
      answer: '未调用工具的回复',
      's1.detect': '旁挂 · 候选检测',
      's1.audit': '旁挂 · 记忆审计',
      's1.verify': '旁挂 · 核验',
      s1: '旁挂 · 辅助模型',
      agent: '主整理（登记阶段）',
      'agent-nudge': '收尾补推（登记阶段）',
    };

    function kindLabel(kind) {
      const key = String(kind || 'unknown');
      if (KIND_LABEL[key]) return KIND_LABEL[key];
      if (key.startsWith('tool:')) return tr('工具 · ', 'Tool · ') + key.slice(5).split('+').join(' / ');
      return key;
    }

    function usageLine(u) {
      if (!u) return tr('尚未记账', 'Not recorded yet');
      return fmtTokens(u.tokens) + ' tokens · ' + fmtCount(u.calls) + tr(' 次 · 输入 ', ' calls · input ') + fmtTokens(u.inputTokens) + tr(' · 输出 ', ' · output ') + fmtTokens(u.outputTokens) + tr(' · 缓存读 ', ' · cache read ') + fmtTokens(u.cacheReadTokens) + tr(' · 缓存写 ', ' · cache write ') + fmtTokens(u.cacheWriteTokens);
    }

    function kindLine(byKind) {
      return Object.entries(byKind || {})
        .sort((a, b) => (Number(b[1]?.tokens) || 0) - (Number(a[1]?.tokens) || 0))
        .map(([kind, u]) => kindLabel(kind) + ' ' + fmtTokens(u?.tokens) + ' tokens / ' + fmtCount(u?.calls) + tr(' 次', ' calls'))
        .join(tr('；', '; '));
    }

    const KIND_TONE_COUNT = 16;

    function usageAmount(value) {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : 0;
    }

    function usageShare(tokens, total) {
      if (!(total > 0) || !(tokens > 0)) return '0%';
      const pct = (tokens / total) * 100;
      if (pct < 0.1) return '<0.1%';
      return (pct > 99.95 ? 100 : pct).toFixed(1) + '%';
    }

    /**
     * 各环节用量：只显示一张按今日 tokens 占比分片的环形图。
     * 鼠标悬停扇区或键盘聚焦图表时，才在浮层里显示该环节的今日 / 本月
     * tokens、调用次数与今日输入/输出/缓存读写；仅本月出现的环节不画扇区，
     * 其数据保留在整图的全量聚焦说明与无障碍标签里。
     */
    function UsageKinds({ daily, monthly }) {
      const d = daily || {};
      const m = monthly || {};
      const [hoveredKind, setHoveredKind] = useState(null);
      const [chartFocused, setChartFocused] = useState(false);
      const kinds = [...new Set([...Object.keys(d), ...Object.keys(m)])]
        .sort((a, b) => {
          const byDay = usageAmount(d[b]?.tokens) - usageAmount(d[a]?.tokens);
          if (byDay !== 0) return byDay;
          const byMonth = usageAmount(m[b]?.tokens) - usageAmount(m[a]?.tokens);
          if (byMonth !== 0) return byMonth;
          return String(a).localeCompare(String(b));
        });
      if (kinds.length === 0) return h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '尚无按环节记账的调用。');

      const rows = kinds.map((kind, index) => {
        const day = d[kind] || {};
        const month = m[kind] || {};
        return {
          kind,
          index,
          tone: index % KIND_TONE_COUNT,
          label: kindLabel(kind),
          day,
          month,
          dayTokens: usageAmount(day.tokens),
          monthTokens: usageAmount(month.tokens),
          dayCalls: usageAmount(day.calls),
        };
      });
      const dayTotal = rows.reduce((sum, row) => sum + row.dayTokens, 0);
      const dayCalls = rows.reduce((sum, row) => sum + row.dayCalls, 0);
      let consumed = 0;
      for (const row of rows) {
        row.share = usageShare(row.dayTokens, dayTotal);
        if (row.dayTokens > 0 && dayTotal > 0) {
          row.dash = (row.dayTokens / dayTotal) * 100;
          row.offset = consumed;
          row.slice = true;
          consumed += row.dash;
        } else {
          row.dash = 0;
          row.offset = 0;
          row.slice = false;
        }
      }
      const slices = rows.filter((row) => row.slice);
      const kindText = row => uiLanguage === 'en'
        ? row.label + ': ' + row.share + ' of today, ' + fmtTokens(row.dayTokens) + ' tokens / ' + fmtCount(row.dayCalls) + ' calls' +
          '; this month ' + fmtTokens(row.monthTokens) + ' tokens / ' + fmtCount(row.month.calls) + ' calls' +
          (row.dayCalls > 0
            ? '; today input ' + fmtTokens(row.day.inputTokens) + ' / output ' + fmtTokens(row.day.outputTokens) +
              ' / cache read ' + fmtTokens(row.day.cacheReadTokens) + ' / cache write ' + fmtTokens(row.day.cacheWriteTokens)
            : '')
        : row.label + '：今日占比 ' + row.share + '，' + fmtTokens(row.dayTokens) + ' tokens / ' + fmtCount(row.dayCalls) + ' 次' +
          '；本月 ' + fmtTokens(row.monthTokens) + ' tokens / ' + fmtCount(row.month.calls) + ' 次' +
          (row.dayCalls > 0
            ? '；今日输入 ' + fmtTokens(row.day.inputTokens) + ' / 输出 ' + fmtTokens(row.day.outputTokens) +
              ' / 缓存读 ' + fmtTokens(row.day.cacheReadTokens) + ' / 缓存写 ' + fmtTokens(row.day.cacheWriteTokens)
            : '');
      const chartLabel = dayTotal > 0
        ? tr('今日各环节 token 分布环形图：', 'Today’s token distribution by stage: ') + rows.map(kindText).join(tr('；', '; '))
        : tr('今日各环节 token 分布环形图：今日尚无已记账的 tokens', 'Today’s token distribution by stage: no tokens recorded today yet') +
          (rows.some((row) => row.monthTokens > 0) ? tr('；本月有记录：', '; recorded this month: ') + rows.map(kindText).join(tr('；', '; ')) : '');

      const hoveredRow = hoveredKind ? rows.find((row) => row.kind === hoveredKind) || null : null;
      const tipRows = hoveredRow ? [hoveredRow] : rows;
      const tipTitle = hoveredRow ? null : tr('今日合计 ', 'Today total ') + fmtTokens(dayTotal) + ' tokens · ' + fmtCount(dayCalls) + tr(' 次', ' calls');
      const hasMonthlyOnly = rows.some((row) => row.dayTokens === 0 && row.monthTokens > 0);
      const centerLabel = slices.length > 0
        ? fmtCount(dayCalls) + tr(' 次 · 悬停看明细', ' calls · hover for details')
        : hasMonthlyOnly ? fmtCount(dayCalls) + tr(' 次 · 聚焦看本月', ' calls · focus for this month') : fmtCount(dayCalls) + tr(' 次', ' calls');

      return h('div', { className: 'tluo-mem-kind-panel' },
        h('div', { className: 'tluo-mem-kind-visual' },
          h('div', { className: 'tluo-mem-kind-donut' },
            h('svg', {
              className: 'tluo-mem-kind-svg', viewBox: '0 0 120 120', role: 'img',
              'aria-label': chartLabel, focusable: 'true', tabIndex: 0,
              onFocus: () => setChartFocused(true),
              onBlur: () => { setChartFocused(false); setHoveredKind(null); },
            },
              h('circle', { className: 'tluo-mem-kind-track', cx: '60', cy: '60', r: '42', fill: 'none', strokeWidth: '20' }),
              slices.map(row => h('circle', {
                key: row.kind,
                className: 'tluo-mem-kind-slice tluo-mem-kind-tone-' + row.tone,
                cx: '60', cy: '60', r: '42', fill: 'none', strokeWidth: '20',
                pathLength: '100', strokeDasharray: row.dash + ' ' + (100 - row.dash),
                strokeDashoffset: row.offset ? -row.offset : 0, transform: 'rotate(-90 60 60)',
                'data-kind': row.kind,
                onMouseEnter: () => setHoveredKind(row.kind),
                onMouseLeave: () => setHoveredKind((current) => current === row.kind ? null : current),
              }))),
            h('div', { className: 'tluo-mem-kind-center', 'aria-hidden': 'true' },
              h('span', { className: 'tluo-mem-kind-center-value' }, fmtTokens(dayTotal) + ' tokens'),
              h('span', { className: 'tluo-mem-kind-center-label' }, centerLabel)),
            hoveredRow || chartFocused
              ? h('div', {
                  id: 'tluo-mem-kind-tooltip',
                  className: 'tluo-mem-kind-tooltip' + (hoveredRow ? ' tluo-mem-kind-tone-' + hoveredRow.tone : ''),
                  role: 'tooltip',
                },
                  tipTitle ? h('div', { className: 'tluo-mem-kind-tip-title' }, tipTitle) : null,
                  tipRows.map((row) => h('div', {
                    key: row.kind,
                    className: 'tluo-mem-kind-tip-item' + (hoveredRow ? '' : ' tluo-mem-kind-tone-' + row.tone),
                    'data-kind': row.kind,
                  },
                    h('div', { className: 'tluo-mem-kind-tip-head' },
                      h('span', { className: 'tluo-mem-kind-dot', 'aria-hidden': 'true' }),
                      h('strong', { className: 'tluo-mem-kind-tip-name' }, row.label),
                      h('span', { className: 'tluo-mem-kind-tip-share' }, row.share)),
                    h('div', { className: 'tluo-mem-kind-tip-line' }, tr('今日 ', 'Today ') + fmtTokens(row.day.tokens) + ' tokens / ' + fmtCount(row.day.calls) + tr(' 次', ' calls')),
                    h('div', { className: 'tluo-mem-kind-tip-line' }, tr('本月 ', 'This month ') + fmtTokens(row.month.tokens) + ' tokens / ' + fmtCount(row.month.calls) + tr(' 次', ' calls')),
                    row.dayCalls > 0
                      ? h('div', { className: 'tluo-mem-kind-tip-line tluo-mem-kind-tip-breakdown' },
                          tr('今日输入 ', 'Today input ') + fmtTokens(row.day.inputTokens) + tr(' · 输出 ', ' · output ') + fmtTokens(row.day.outputTokens) +
                          tr(' · 缓存读 ', ' · cache read ') + fmtTokens(row.day.cacheReadTokens) + tr(' · 缓存写 ', ' · cache write ') + fmtTokens(row.day.cacheWriteTokens))
                      : null)))
              : null)));
    }
    const DUTY_META = [
      { id: 's1', label: 'S1 主对话旁挂', legend: 'S1 主对话旁挂（检测/审计/核验）' },
      { id: 'idle', label: '会话整理', legend: 'S2 · 会话整理' },
      { id: 'backlog', label: '工作区整理', legend: 'S2 · 工作区整理' },
      { id: 'timer', label: '全库整理', legend: 'S2 · 全库整理' },
      { id: 'other', label: '其他（未归类）', legend: '其他（未归类）' },
    ];
    const STATUS_ROLES = [
      { id: 'idle', label: '会话整理' },
      { id: 'backlog', label: '工作区整理' },
      { id: 'timer', label: '全库整理' },
    ];
    const RUN_RESULT_LABEL = { completed: '成功', partial: '部分完成', failed: '失败', skipped: '已跳过' };
    const FINISHED_RUN_STATUSES = new Set(['completed', 'partial', 'failed', 'skipped']);

    function clientDayKey(d) {
      const p = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    }

    function recentDayKeys(today, count) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(today || ''));
      const base = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
      const out = [];
      for (let i = count - 1; i >= 0; i -= 1) {
        const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i);
        out.push(clientDayKey(d));
      }
      return out;
    }

    function lastFinishedRoleRun(s2, id, recentRuns) {
      const byRole = s2 && s2.lastFinishedByRole;
      if (byRole && typeof byRole === 'object' && Object.prototype.hasOwnProperty.call(byRole, id)) {
        return byRole[id] || null;
      }
      // 兼容尚未提供 lastFinishedByRole 的旧桥。fallback 列表可能被截断，
      // 因此只用于过渡，不能作为当前后端的权威来源。
      let best = null;
      for (const run of Array.isArray(recentRuns) ? recentRuns : []) {
        if (!run || run.role !== id || !FINISHED_RUN_STATUSES.has(run.status)) continue;
        const startedAt = Number(run.startedAt) || 0;
        const cur = best ? Number(best.startedAt) || 0 : -1;
        if (!best || startedAt > cur || (startedAt === cur && (Number(run.endedAt) || 0) > (Number(best.endedAt) || 0))) best = run;
      }
      return best;
    }

    function runOutcome(run) {
      if (!run) return null;
      const orphaned = run.status === 'skipped' && Number(run.orphanedAt) > 0;
      const label = orphaned ? tr('已中断', 'Interrupted') : T(RUN_RESULT_LABEL[run.status] || run.status || '结果未知');
      const tone = run.status === 'completed' ? 'completed' : run.status === 'partial' ? 'partial' : run.status === 'failed' ? 'failed' : 'skipped';
      return { label, tone, orphaned: orphaned || null };
    }

    // 仅当一次任务确实是多批中的一批才展示“第 N/M 批”；单批与旧记录不占位置。
    function runBatch(batch) {
      if (!batch || typeof batch !== 'object') return null;
      const index = batch.index, total = batch.total;
      if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 2 || index > total) return null;
      return { index, total, label: tr('第 ' + index + '/' + total + ' 批', 'Batch ' + index + ' of ' + total) };
    }

    function roleStatus(s2, id, recentRuns) {
      const snapshot = s2 && s2.snapshot;
      const slot = snapshot && typeof snapshot === 'object' && snapshot[id] && typeof snapshot[id] === 'object' ? snapshot[id] : null;
      const last = lastFinishedRoleRun(s2, id, recentRuns);
      const lastResult = runOutcome(last);
      if (!slot) return { text: tr('未知', 'Unknown'), tone: 'unknown', last, lastResult, known: false };
      const busy = slot.busy === true;
      const queued = Math.max(0, Number(slot.queued) || 0);
      // 这里只表达当前进程此刻在做什么；上次成功/失败/中断单独从持久化 run 读取。
      if (busy) return { text: queued > 0 ? tr('运行中 · 排队 ' + queued, 'Running · ' + queued + ' queued') : tr('运行中', 'Running'), tone: 'busy', batch: runBatch(slot.batch), last, lastResult, known: true };
      if (queued > 0) return { text: tr('排队 ' + queued + ' 项', queued + ' queued'), tone: 'queued', batch: null, last, lastResult, known: true };
      return { text: tr('空闲', 'Idle'), tone: 'idle', batch: null, last, lastResult, known: true };
    }

    /** 总览顶部常驻的一行：三项自动整理的活跃/排队状态与各自上次运行时间。 */
    function RoleStatusStrip({ s2, recentRuns }) {
      return h('div', { className: 'tluo-mem-status-strip', 'aria-label': '自动整理运行状态' },
        h('span', { className: 'tluo-mem-status-strip-title' }, '自动整理'),
        STATUS_ROLES.map((role) => {
          const info = roleStatus(s2, role.id, recentRuns);
          const last = info.last;
          const lastBatch = last ? runBatch(last.batch) : null;
          const lastTitle = last
            ? (uiLanguage === 'en'
                ? 'Last run: ' + (info.lastResult ? info.lastResult.label : 'result unknown') + '; started ' + fmtDate(last.startedAt)
                  + (lastBatch ? '; ' + lastBatch.label : '')
                  + (info.lastResult && info.lastResult.orphaned
                    ? '; found unfinished after a process restart at ' + fmtDate(last.orphanedAt) + ', so the actual end time is unknown'
                    : last.endedAt
                      ? '; ended ' + fmtDate(last.endedAt) + '; duration ' + fmtDuration(last.endedAt - last.startedAt)
                      : '')
                  + (last.detail ? '; ' + last.detail : '')
                : '上次运行' + (info.lastResult ? info.lastResult.label : '结果未知') + '；开始 ' + fmtDate(last.startedAt)
                  + (lastBatch ? '；' + lastBatch.label : '')
                  + (info.lastResult && info.lastResult.orphaned
                    ? '；进程重启时发现该次运行尚未收尾，实际结束时间未知（发现于 ' + fmtDate(last.orphanedAt) + '）'
                    : last.endedAt
                      ? '；结束 ' + fmtDate(last.endedAt) + '；用时 ' + fmtDuration(last.endedAt - last.startedAt)
                      : '')
                  + (last.detail ? '；' + last.detail : ''))
            : tr('尚无已结束的运行记录', 'No finished runs recorded yet');
          const currentBatch = info.batch ? tr('；', '; ') + info.batch.label : '';
          const title = T(role.label) + tr('：当前', ': now ') + info.text + currentBatch + (!info.known ? tr('（当前进程未提供该任务状态）', ' (this process does not expose this role’s status)') : '') + tr('；', '; ') + lastTitle;
          return h('span', { className: 'tluo-mem-status-role', key: role.id, title },
            h('span', { className: 'tluo-mem-status-role-name' }, role.label),
            h('span', { className: 'tluo-mem-status-state tluo-mem-status-' + info.tone },
              h('span', { className: 'tluo-mem-status-dot', 'aria-hidden': 'true' }),
              info.text),
            info.batch
              ? h('span', { className: 'tluo-mem-status-batch', title: tr('本轮分批运行 · ', 'Part of a paginated run · ') + info.batch.label }, info.batch.label)
              : null,
            h('span', { className: 'tluo-mem-status-last' + (info.lastResult ? ' tluo-mem-status-outcome-' + info.lastResult.tone : '') },
              info.lastResult && last
                ? tr('上次运行 ', 'Last run: ') + info.lastResult.label + (lastBatch ? ' · ' + lastBatch.label : '') + ' · ' + fmtAgo(last.startedAt)
                : tr('尚无已结束运行', 'No finished runs yet')));
        }));
    }

    /**
     * 模型用量卡内的最近 7 天每日用量柱状图。每根柱子按整理任务堆叠；
     * 今天取账本活值，过去的天取后端持久化的 history，不用当前内存倒推历史。
     */
    function DailyUsageChart({ usage }) {
      const u = usage || {};
      const today = /^\d{4}-\d{2}-\d{2}$/.test(String(u.day || '')) ? u.day : clientDayKey(new Date());
      const history = u.history && typeof u.history === 'object' ? u.history : {};
      const rows = recentDayKeys(today, 7).map((day) => {
        const todayRow = day === today;
        const entry = history[day] || {};
        const total = todayRow ? { calls: Number(u.calls) || 0, tokens: Number(u.tokens) || 0 } : (entry.total || { calls: 0, tokens: 0 });
        const byDuty = todayRow ? (u.byDuty || {}) : (entry.byDuty || {});
        const tokens = Math.max(0, Number(total.tokens) || 0);
        return { day, tokens, calls: Math.max(0, Number(total.calls) || 0), byDuty, today: todayRow };
      });
      const maxTokens = Math.max(1, ...rows.map((r) => r.tokens));
      const shownDuties = DUTY_META.filter((d) => d.id !== 'other' || rows.some((r) => Number(r.byDuty && r.byDuty.other && r.byDuty.other.tokens) > 0));
      for (const row of rows) row.height = row.tokens > 0 ? Math.max(2, Math.round((row.tokens / maxTokens) * 10000) / 100) : 0;
      const describe = (row) => {
        const parts = DUTY_META.map((d) => {
          const c = row.byDuty && row.byDuty[d.id] || {};
          const t = Math.max(0, Number(c.tokens) || 0);
          return t > 0 ? T(d.label) + ' ' + fmtTokens(t) + ' tokens' + tr('（' + fmtCount(c.calls) + ' 次）', ' (' + fmtCount(c.calls) + ' calls)') : '';
        }).filter(Boolean);
        return uiLanguage === 'en'
          ? row.day + ': ' + fmtTokens(row.tokens) + ' tokens, ' + fmtCount(row.calls) + ' model calls' + (parts.length ? '; ' + parts.join('; ') : '')
          : row.day + '：' + fmtTokens(row.tokens) + ' tokens，' + fmtCount(row.calls) + ' 次模型调用' + (parts.length ? '；' + parts.join('；') : '');
      };
      return h('section', { className: 'tluo-mem-usage-chart', 'aria-label': 'token用量' },
        h('div', { className: 'tluo-mem-usage-chart-head' },
          h('h5', { className: 'tluo-mem-usage-chart-title' }, 'token用量'),
          h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '最近 7 天按整理任务堆叠，只统计记忆插件的模型调用；主对话自己的模型调用不在其中。')),
        h('div', { className: 'tluo-mem-chart', role: 'list', 'aria-label': 'token用量柱状图，最近 7 天' },
          rows.map((row) => h('div', { className: 'tluo-mem-chart-day' + (row.today ? ' tluo-mem-chart-today' : ''), role: 'listitem', tabIndex: 0, key: row.day, title: describe(row), 'aria-label': describe(row) },
            h('div', { className: 'tluo-mem-chart-total' }, row.tokens > 0 ? fmtTokens(row.tokens) : '0'),
            h('div', { className: 'tluo-mem-chart-track' },
              row.tokens > 0
                ? h('div', { className: 'tluo-mem-chart-bar', style: { height: row.height + '%' } },
                    DUTY_META.map((d) => {
                      const c = row.byDuty && row.byDuty[d.id] || {};
                      const t = Math.max(0, Number(c.tokens) || 0);
                      const tip = row.day + ' · ' + T(d.label) + tr('：', ': ') + fmtTokens(t) + ' tokens' + tr('（' + fmtCount(c.calls) + ' 次）', ' (' + fmtCount(c.calls) + ' calls)');
                      return t > 0
                        ? h('span', { key: d.id, className: 'tluo-mem-chart-seg tluo-mem-duty-' + d.id, style: { height: (t / row.tokens * 100) + '%' }, title: tip, 'aria-label': tip })
                        : null;
                    }))
                : null),
            h('div', { className: 'tluo-mem-chart-date' }, row.today ? tr('今天', 'Today') : row.day.slice(5)))),
        ),
        !rows.some((r) => r.tokens > 0) ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '最近 7 天尚无记忆模型调用。') : null,
        h('div', { className: 'tluo-mem-chart-legend', 'aria-label': '整理任务颜色图例' },
          shownDuties.map((d) => h('span', { className: 'tluo-mem-chart-legend-item', key: d.id },
            h('span', { className: 'tluo-mem-chart-swatch tluo-mem-duty-' + d.id, 'aria-hidden': 'true' }),
            d.legend))));
    }

    function clamp01Text(v) {
      const s = String(v ?? '').trim();
      if (s === '') return '';
      const n = Number(s);
      return Number.isFinite(n) ? String(n) : s;
    }

    function parseScore(text) {
      const n = Number(text);
      if (!Number.isFinite(n)) throw new Error(tr('置信度必须是 0 到 1 之间的数字', 'Confidence must be a number from 0 to 1.'));
      return Math.max(0, Math.min(1, n));
    }

    // ---- 运行配置字段：把草稿值转换/校验为提交给宿主 configEditor 的值 ----
    function parseFieldValue(field, raw) {
      const key = field.key;
      if (field.type === 'boolean') return { ok: true, value: !!raw };
      if (field.type === 'number') {
        const text = String(raw ?? '').trim();
        if (text === '') return { ok: false, error: tr('不能为空', 'Cannot be empty.') };
        const n = Number(text);
        if (!Number.isFinite(n)) return { ok: false, error: tr('必须是数字', 'Must be a number.') };
        if (field.integer !== false && !Number.isInteger(n)) return { ok: false, error: tr('必须是整数', 'Must be a whole number.') };
        if (Number.isFinite(field.min) && n < field.min) return { ok: false, error: tr('不能小于 ', 'Cannot be less than ') + field.min };
        if (Number.isFinite(field.max) && n > field.max) return { ok: false, error: tr('不能大于 ', 'Cannot be greater than ') + field.max };
        return { ok: true, value: n };
      }
      if (field.type === 'enum') {
        const text = String(raw ?? '');
        if (!(field.options || []).some((o) => o.value === text)) return { ok: false, error: tr('不是可选项', 'Not an available option.') };
        return { ok: true, value: text };
      }
      if (field.type === 'string') {
        const text = String(raw ?? '');
        if (/[\u0000-\u001f]/.test(text)) return { ok: false, error: tr('不能包含控制字符或换行', 'Cannot contain control characters or line breaks.') };
        if (field.maxLength && text.length > field.maxLength) return { ok: false, error: tr('最多 ' + field.maxLength + ' 个字符', 'At most ' + field.maxLength + ' characters.') };
        return { ok: true, value: text };
      }
      return { ok: false, error: tr('不支持的字段类型', 'Unsupported field type.') };
    }

    function fmtConfigValue(field, value) {
      if (value === undefined || value === null || value === '') return tr('（空）', '(empty)');
      if (typeof value === 'boolean') return value ? tr('开启', 'On') : tr('关闭', 'Off');
      const n = Number(value);
      if (field.type === 'number' && !Number.isFinite(n)) return String(value);
      switch (field.unit) {
        case 'ms': return fmtDuration(n) + tr('（' + Number(value).toLocaleString(uiLocale()) + ' ms）', ' (' + Number(value).toLocaleString(uiLocale()) + ' ms)');
        case 'tokens': return n.toLocaleString(uiLocale()) + ' tokens';
        case 'days': return n + tr(' 天', ' days');
        case 'entries': return n + tr(' 条', ' entries');
        case 'turns': return n + tr(' 回合', ' turns');
        case 'chars': return n.toLocaleString(uiLocale()) + tr(' 字符', ' characters');
        case 'count': return n + tr(' 次', ' calls');
        case 'sessions': return n + tr(' 个会话', ' sessions');
        case 'batches': return n + tr(' 批', ' batches');
        default: return String(value);
      }
    }

    function scopeText(scope, key) {
      const s = SCOPE_LABEL[scope] || scope || '—';
      if (scope === 'global') return T('全局');
      return s + (key ? ' · ' + key : '');
    }

    function memoryBadges(m) {
      const out = [];
      if (m.origin === 'owner') out.push(['人工录入', 'info']);
      if (m.mergedInto) out.push(['已合并', 'neutral']);
      if (m.archivedAt) out.push(['已归档', 'neutral']);
      if (m.validity === 'invalid') out.push(['已失效', 'bad']);
      else if (m.validity === 'stale') out.push(['已过时', 'warn']);
      else if (!m.mergedInto && !m.archivedAt) out.push(['有效', 'good']);
      if (m.needsReview) out.push(['待复核', 'warn']);
      if (m.questioned) out.push([tr('被举旗', 'Flagged') + (m.questionedBy ? ' · ' + m.questionedBy : ''), 'warn']);
      return out;
    }

    function Btn({ children, onClick, disabled, tone, size, title, type }) {
      let cls = 'tluo-mem-btn';
      if (tone) cls += ' tluo-mem-btn-' + tone;
      if (size === 'sm') cls += ' tluo-mem-btn-sm';
      return h('button', { type: type || 'button', className: cls, onClick, disabled: !!disabled, title }, children);
    }

    function Chip({ tone, children, title }) {
      const content = typeof children === 'string'
        ? T(children)
        : Array.isArray(children) ? children.map((part) => typeof part === 'string' ? T(part) : part) : children;
      return h('span', { className: 'tluo-mem-chip' + (tone ? ' tluo-mem-chip-' + tone : ''), title }, content);
    }

    function Badges({ items }) {
      if (!items || items.length === 0) return null;
      return h('span', { className: 'tluo-mem-chips' }, items.map((it, i) => h(Chip, { key: i, tone: it[1] }, it[0])));
    }

    function Card({ title, sub, actions, children, tone, className }) {
      return h('section', { className: 'tluo-mem-card' + (tone ? ' tluo-mem-card-' + tone : '') + (className ? ' ' + className : '') },
        (title || actions)
          ? h('div', { className: 'tluo-mem-card-head' },
              h('div', { className: 'tluo-mem-card-title-wrap' },
                title ? h('h4', { className: 'tluo-mem-card-title' }, title) : null,
                sub ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, sub) : null),
              actions ? h('div', { className: 'tluo-mem-actions' }, actions) : null)
          : null,
        children);
    }

    function Stat({ label, value, hint, tone, onClick, actionLabel }) {
      const cls = 'tluo-mem-stat' + (tone ? ' tluo-mem-stat-' + tone : '') + (onClick ? ' tluo-mem-stat-clickable' : '');
      const shownLabel = T(label);
      const shownAction = actionLabel ? T(actionLabel) : '';
      const content = [
        h('div', { className: 'tluo-mem-stat-label' }, label),
        h('div', { className: 'tluo-mem-stat-value' }, value),
        hint ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, hint) : null,
        onClick ? h('div', { className: 'tluo-mem-stat-action', 'aria-hidden': 'true' }, (shownAction || tr('查看', 'View')) + ' →') : null,
      ];
      if (!onClick) return h('div', { className: cls }, content);
      return h('button', {
        type: 'button', className: cls, onClick,
        title: shownAction ? (shownLabel + tr('：', ': ') + shownAction) : (tr('查看', 'View ') + shownLabel),
        'aria-label': shownLabel + ' ' + value + (shownAction ? tr('，', ': ') + shownAction : tr('，点击查看', ' — click to view')),
      }, content);
    }

    function Field({ label, hint, children }) {
      return h('label', { className: 'tluo-mem-field' },
        h('span', { className: 'tluo-mem-field-label' }, label),
        children,
        hint ? h('span', { className: 'tluo-mem-muted tluo-mem-small' }, hint) : null);
    }

    function ErrorBox({ message, onRetry }) {
      if (!message) return null;
      return h('div', { className: 'tluo-mem-errorbox', role: 'alert' },
        h('span', null, raw(message)),
        onRetry ? h(Btn, { tone: 'ghost', size: 'sm', onClick: onRetry }, '重试') : null);
    }

    function Empty({ children }) {
      return h('div', { className: 'tluo-mem-empty' }, children || '暂无数据');
    }

    function MemoryBody({ m, compact }) {
      if (!m || m.missing) return h('div', { className: 'tluo-mem-muted' }, '（记忆已不存在或已被遗忘）');
      return h('div', { className: 'tluo-mem-memory' },
        h('div', { className: 'tluo-mem-row' },
          h('div', { className: 'tluo-mem-memory-title' }, raw(m.summary || (m.content || '').slice(0, 80) || m.id)),
          h(Badges, { items: memoryBadges(m) })),
        h('div', { className: 'tluo-mem-mono tluo-mem-small tluo-mem-muted' }, raw(m.id + ' · ' + tr('置信度 ', 'confidence ') + fmtPercent(m.confidence) + ' · ' + tr('显著性 ', 'importance ') + fmtPercent(m.salience) + ' · ' + scopeText(m.domain, m.domainKey))),
        h('div', { className: 'tluo-mem-memory-content' + (compact ? ' tluo-mem-clamp' : '') }, raw(m.content)),
        m.questioned && m.questionedNote ? h('div', { className: 'tluo-mem-note' }, raw(tr('举旗说明：', 'Flag note: ') + m.questionedNote)) : null,
        (m.keywords && m.keywords.length) ? h('div', { className: 'tluo-mem-chips' }, m.keywords.map((k, i) => h(Chip, { key: i }, raw(k)))) : null);
    }

    // ------------------------------------------------------------------ 总览
    function OverviewTab({ data, openTab }) {
      const stats = data.stats || {};
      const owner = data.ownerManual || {};
      const proposals = data.proposals || {};
      const splitProposals = data.splitProposals || {};
      const pendingMerges = proposals.pending || 0;
      const pendingSplits = splitProposals.pending || 0;
      const pendingRequests = pendingMerges + pendingSplits;
      const decidedRequests = (proposals.approved || 0) + (proposals.rejected || 0) + (splitProposals.approved || 0) + (splitProposals.rejected || 0);
      const forget = data.forget || {};
      const preview = forget.preview || { count: 0 };
      const timer = forget.timer;
      const s2 = data.s2 || {};
      const usage = s2.usage || {};
      const monthUsage = usage.monthTotal || {};
      const equivalent = usage.equivalent || {};
      const plannedDay = (usage.planned && usage.planned.day) || {};
      const plannedMonth = (usage.planned && usage.planned.month) || {};
      const guardHint = uiLanguage === 'en'
        ? 'Today’s equivalent usage ' + fmtTokens(equivalent.day || 0) + ', expected about ' + fmtTokens(plannedDay.units || plannedDay.tokens || 0) +
          '; this month ' + fmtTokens(equivalent.month || 0) + ', expected about ' + fmtTokens(plannedMonth.units || plannedMonth.tokens || 0) +
          ' (equivalent input tokens). Weighted as uncached input ×1, cache read ×0.25, cache write ×1.25, output ×5. This conservative estimate is for spotting anomalies, not an actual provider bill. Memory model calls pause when usage is far above it.'
        : '今日折算用量 ' + fmtTokens(equivalent.day || 0) + '，预期约 ' + fmtTokens(plannedDay.units || plannedDay.tokens || 0) +
          '；本月折算 ' + fmtTokens(equivalent.month || 0) + '，预期约 ' + fmtTokens(plannedMonth.units || plannedMonth.tokens || 0) +
          '（等效输入 token）。按未缓存输入×1、缓存读×0.25、缓存写×1.25、输出×5 折算；这是识别异常用的保守估计，不等同模型服务商实际账单。大幅偏高时暂停记忆模型调用。';
      const resumeSummary = s2.resumeSummary && typeof s2.resumeSummary === 'object' ? s2.resumeSummary : null;
      const interruptedCount = resumeSummary ? (Number(resumeSummary.interrupted) || 0) : 0;
      const readyToResume = resumeSummary ? (Number(resumeSummary.canResume) || 0) : 0;
      const guardBlockedCount = resumeSummary ? (Number(resumeSummary.guardBlocked) || 0) : 0;
      const needsReviewCount = resumeSummary ? (Number(resumeSummary.needsReview) || 0) : 0;
      return h('div', { className: 'tluo-mem-stack' },
        h(RoleStatusStrip, { s2, recentRuns: data.recentRuns }),
        interruptedCount > 0
          ? h('div', { className: 'tluo-mem-banner ' + (guardBlockedCount > 0 || needsReviewCount > 0 ? 'tluo-mem-banner-warn' : 'tluo-mem-banner-info') },
              h('strong', null, tr(
                '有 ' + interruptedCount + ' 条被中断的整理运行等待处理。',
                interruptedCount + (interruptedCount === 1 ? ' interrupted tidying run needs' : ' interrupted tidying runs need') + ' attention.')),
              h('span', null, tr(
                '现在可直接继续 ' + readyToResume + ' 条；被护栏暂停待确认花费 ' + guardBlockedCount + ' 条；需要人工核对 ' + needsReviewCount + ' 条。继续运行不会自动确认花费，确认花费也不会自动续跑；两步都在「整理运行」页完成。',
                'Ready to resume now: ' + readyToResume + '; paused by the usage guard, awaiting usage confirmation: ' + guardBlockedCount + '; needing manual review: ' + needsReviewCount + '. Resuming never confirms usage automatically, and confirming usage never resumes a run automatically; both steps are on the Runs tab.')),
              h(Btn, { size: 'sm', tone: 'primary', onClick: () => openTab('runs') },
                readyToResume > 0 ? tr('前往运行页继续', 'Open Runs to continue') : tr('前往运行页处理', 'Open Runs to handle')))
          : null,
        !s2.autoTriggers || !s2.enabled
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' },
              h('strong', null, '自动整理当前未完全开启。'),
              h('span', null, s2.enabled === false ? 'S2 主流程整理已关闭，只能在外部配置中重新启用。' : '自动触发总闸关闭中；你仍可在「整理运行」里手动触发。'),
              s2.enabled !== false ? h(Btn, { size: 'sm', onClick: () => openTab('runs') }, '前往整理运行') : null)
          : null,
        pendingRequests > 0
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
              h('strong', null, tr('有 ' + pendingRequests + ' 条申请等待你审批（合并 ' + pendingMerges + ' 条 · 拆分 ' + pendingSplits + ' 条）。', 'You have ' + pendingRequests + (pendingRequests === 1 ? ' request' : ' requests') + ' awaiting approval (merge: ' + pendingMerges + ' · split: ' + pendingSplits + ').')),
              h('span', null, tr('整理 agent 不能替你决定合并或拆分；请查看原文后在这里批准或驳回。', 'The tidying assistant cannot merge or split your manual memories on its own; review the proposed changes and approve or reject them here.')),
              h(Btn, { size: 'sm', tone: 'primary', onClick: () => openTab('proposals') }, '查看申请'))
          : null,
        !data.config.s2ForgetSweepEnabled
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' }, '每日自动遗忘定时器已关闭；只有手动清理或整理收尾会做自动遗忘。')
          : null,
        h('section', { className: 'tluo-mem-memory-bubbles', 'aria-label': '记忆总览' },
          h('div', { className: 'tluo-mem-memory-bubbles-title' }, '记忆总览'),
          h('div', { className: 'tluo-mem-grid' },
            h(Stat, { label: '记忆总数', value: stats.memories ?? '—', hint: '仍保存在库中的全部记忆记录', actionLabel: '查看全部记忆', onClick: () => openTab('memories', {}) }),
            h(Stat, { label: '候选总数', value: stats.candidates ?? '—', hint: 'S1 产生的候选（含已审与非 pending）', actionLabel: '前往整理运行', onClick: () => openTab('runs') }),
            h(Stat, { label: '待审候选', value: stats.pending ?? 0, hint: '尚未由判定或 S2 处理的候选', tone: (stats.pending || 0) > 0 ? 'warn' : '', actionLabel: '前往整理运行', onClick: () => openTab('runs') }),
            h(Stat, { label: '人工记忆', value: owner.active ?? 0, hint: tr('有效 ', 'Valid ') + (owner.active ?? 0) + tr(' / 全部 ', ' / total ') + (owner.total ?? 0) + tr('，仅显式 origin=owner', ', explicit origin=owner only'), tone: 'info', actionLabel: '筛选有效人工记忆', onClick: () => openTab('memories', { origin: 'owner', status: 'active' }) }),
            h(Stat, { label: '置顶提示', value: (data.pins && data.pins.total) ?? 0, hint: '独立于记忆的常驻提示，按 scope 注入', actionLabel: '筛选查看置顶提示', onClick: () => openTab('memories', { pinned: true }) }),
            h(Stat, { label: '待审批申请', value: pendingRequests, hint: tr('合并 ' + pendingMerges + ' · 拆分 ' + pendingSplits + ' · 已决定 ' + decidedRequests + ' 条', 'Merge: ' + pendingMerges + ' · Split: ' + pendingSplits + ' · decided: ' + decidedRequests), tone: pendingRequests > 0 ? 'warn' : '', actionLabel: '查看申请', onClick: () => openTab('proposals') }),
            h(Stat, { label: '可自动清理', value: preview.count ?? 0, hint: tr('已退场 derived 且满 ' + (forget.retentionDays ?? 30) + ' 天，尚未删除', 'Retired derived memories at least ' + (forget.retentionDays ?? 30) + ' days old, not deleted yet'), tone: (preview.count || 0) > 0 ? 'warn' : '', actionLabel: '筛出可自动清理记忆', onClick: () => openTab('memories', { status: 'forget' }) }),
            h(Stat, { label: '待处理举旗/复核', value: (data.flagged || []).length, hint: '只统计仍有效、未归档、未合并的条目', actionLabel: '筛出待举旗/复核记忆', onClick: () => openTab('memories', { status: 'flagged' }) }))),
        h(Card, { title: '模型用量', sub: '仅统计记忆插件的模型调用；主整理的一次调用按其实际选择的工具归因，上下文压缩按 summary 事件单独记账。' },
          h('div', { className: 'tluo-mem-grid' },
            h(Stat, { label: '今日用量', value: fmtTokens(usage.tokens) + ' tokens', hint: usageLine(usage), tone: usage.paused ? 'warn' : '' }),
            h(Stat, { label: '本月用量', value: fmtTokens(monthUsage.tokens) + ' tokens', hint: usageLine(monthUsage) }),
            h(Stat, { label: '折算用量 / 预期', value: usage.ratio && usage.ratio.day ? usage.ratio.day + tr(' 倍', '×') : tr('尚无预期', 'No estimate yet'), hint: guardHint, tone: usage.paused ? 'bad' : '' })),
          h(DailyUsageChart, { usage }),
          h('div', { className: 'tluo-mem-usage-kinds' },
            h('div', { className: 'tluo-mem-muted tluo-mem-small' }, tr((usage.day || '今日') + ' 各环节用量（本月 ' + (usage.month || '—') + ' 对照）', 'Usage by stage · today ' + (usage.day || 'today') + ' (this month: ' + (usage.month || '—') + ')')),
            h(UsageKinds, { daily: usage.byKind, monthly: usage.monthByKind }))),
        h(Card, { title: '自动遗忘定时器', sub: '独立于 S2 的纯程序维护，不调用模型；你不需要打开会话或整理即可触发。',
          actions: h(Btn, { size: 'sm', onClick: () => openTab('forget') }, '遗忘清理') },
          timer
            ? h('div', { className: 'tluo-mem-grid' },
                h(Stat, { label: '状态', value: timer.enabled === false ? tr('已关闭', 'Off') : (timer.running ? tr('执行中', 'Running') : (timer.scheduled ? tr('等待下次', 'Waiting for next run') : tr('未排程', 'Not scheduled'))), tone: timer.enabled === false ? 'bad' : (timer.scheduled || timer.running ? 'good' : 'warn') }),
                h(Stat, { label: '间隔', value: fmtInterval(timer.intervalMs), hint: tr('首次延迟 ', 'First delay: ') + fmtDuration(timer.initialDelayMs) }),
                h(Stat, { label: '上次检查', value: fmtAgo(timer.lastSweepAt || timer.lastAttemptAt), hint: fmtDate(timer.lastSweepAt || timer.lastAttemptAt) }),
                h(Stat, { label: '已执行次数', value: timer.sweeps ?? 0, hint: tr('上次删除 ' + (timer.lastForgotten ?? '—') + ' 条', 'Last run deleted: ' + (timer.lastForgotten ?? '—')) }),
                timer.lastError ? h('div', { className: 'tluo-mem-errorbox tluo-mem-span-all' }, tr('上次错误：', 'Last error: ') + timer.lastError) : null)
            : h('div', { className: 'tluo-mem-muted' }, '当前进程没有遗忘定时器状态（宿主未提供 effect，或每日自动遗忘巡检被关闭）。')),
        h(Card, { title: '仍可处理的举旗 / 待复核记忆', sub: '已合并、已归档、已失效或已过时的条目不再计入，避免旧旗号虚高。' },
          (data.flagged || []).length === 0
            ? h('div', { className: 'tluo-mem-muted' }, '当前没有仍可处理的待复核/被举旗记忆。')
            : h('div', { className: 'tluo-mem-list' },
                data.flagged.slice(0, 20).map((m) =>
                  h('div', { className: 'tluo-mem-list-item', key: m.id }, h(MemoryBody, { m, compact: true }))))));
    }

    // ------------------------------------------------------------------ 记忆查询与人工维护
    function emptyManualForm(workspaces) {
      return { id: '', scope: 'workspace', scopeKey: (workspaces && workspaces[0] && workspaces[0].path) || '', content: '', summary: '', keywords: '', confidence: '0.6' };
    }

    function confidenceBand(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return '';
      if (n >= 0.8) return 'high';
      if (n >= 0.6) return 'medium';
      return 'low';
    }

    function isActiveMemory(m) {
      return !!m && !m.mergedInto && !m.archivedAt && m.validity !== 'invalid' && m.validity !== 'stale';
    }

    function memoryStatusText(m) {
      const parts = [];
      if (m.mergedInto) parts.push('已合并');
      if (m.archivedAt) parts.push('已归档');
      if (m.validity === 'invalid') parts.push('已失效');
      else if (m.validity === 'stale') parts.push('已过时');
      else if (!m.mergedInto && !m.archivedAt) parts.push('有效');
      if (m.needsReview) parts.push('待复核');
      if (m.questioned) parts.push('被举旗');
      return parts.join(' · ');
    }

    function timeRangeFloor(range, now) {
      const day = 86400000;
      if (range === 'today') {
        const d = new Date(now);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
      }
      const days = { '7d': 7, '30d': 30, '90d': 90 }[range];
      return days ? now - days * day : null;
    }

    function filterMemories(items, filters, forgetIds, now) {
      const q = String(filters.q || '').trim().toLowerCase();
      const floor = filters.timeRange === 'all' ? null : timeRangeFloor(filters.timeRange, now);
      return items.filter((m) => {
        if (q) {
          const haystack = [m.id, m.summary, m.content, m.domainKey, (m.keywords || []).join(' '), m.questionedNote]
            .map((v) => String(v || '')).join('\n').toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        const origin = m.origin === 'owner' ? 'owner' : 'derived';
        if (filters.origin !== 'all' && origin !== filters.origin) return false;
        if (filters.domain !== 'all' && m.domain !== filters.domain) return false;
        if (filters.project !== 'all') {
          if (filters.project === '__no_domain_key__') {
            if (m.domainKey) return false;
          } else if ((m.domainKey || '') !== filters.project) return false;
        }
        if (floor !== null) {
          const ts = Number(filters.timeField === 'created' ? m.createdAt : m.updatedAt);
          if (!Number.isFinite(ts) || ts < floor) return false;
        }
        if (filters.confidence !== 'all' && confidenceBand(m.confidence) !== filters.confidence) return false;
        switch (filters.status) {
          case 'all': return true;
          case 'active': return isActiveMemory(m);
          case 'flagged': return isActiveMemory(m) && !!(m.needsReview || m.questioned);
          case 'forget': return forgetIds.has(m.id);
          case 'archived': return !!m.archivedAt;
          case 'merged': return !!m.mergedInto;
          case 'invalid': return m.validity === 'invalid';
          case 'stale': return m.validity === 'stale';
          default: return true;
        }
      });
    }

    function filterPins(items, filters, now) {
      const q = String(filters.q || '').trim().toLowerCase();
      const floor = filters.timeRange === 'all' ? null : timeRangeFloor(filters.timeRange, now);
      return items.filter((p) => {
        if (q) {
          const haystack = [p.id, p.content, p.scope, SCOPE_LABEL[p.scope], p.scopeKey]
            .map((v) => String(v || '')).join('\n').toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        if (floor !== null) {
          const ts = Number(filters.timeField === 'created' ? p.createdAt : (p.updatedAt || p.createdAt));
          if (!Number.isFinite(ts) || ts < floor) return false;
        }
        return true;
      });
    }

    function detailActionError(err) {
      const message = (err && err.message) || String(err);
      if (/version conflict/i.test(message)) {
        return raw(T('这条记忆刚被其他操作更新或删除，列表已刷新。请关闭详情后重新打开，再执行操作。'));
      }
      return raw(message);
    }

    function MemoryDetailDialog({ memory, onClose, onReview, onEdit, onDelete, onFeedback }) {
      if (!memory) return null;
      const m = memory;
      const pin = m.recordKind === 'pin';
      const [confidence, setConfidence] = useState(String(m.confidence ?? 0.6));
      const [note, setNote] = useState('');
      const [content, setContent] = useState(m.content || '');
      const [summary, setSummary] = useState(m.summary || '');
      const [keywords, setKeywords] = useState((m.keywords || []).join('，'));
      const [busy, setBusy] = useState(false);
      const [actionError, setActionError] = useState('');
      const [rating, setRating] = useState((m.ownerFeedback && m.ownerFeedback.rating) || '');

      function parsedConfidence() {
        const raw = String(confidence).trim();
        const value = raw === '' ? NaN : Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('置信度必须是 0 到 1 之间的数字');
        return value;
      }

      async function review(decision) {
        setActionError('');
        let value;
        try { value = parsedConfidence(); } catch (err) { setActionError(err.message); return; }
        setBusy(true);
        try {
          const payload = { id: m.id, expectVersion: m.version || 1, decision, confidence: value };
          if (decision === 'untrusted') payload.note = String(note || '').trim();
          const saved = await onReview(payload);
          if (saved) setNote('');
        } catch (err) {
          setActionError(detailActionError(err));
        } finally {
          setBusy(false);
        }
      }

      async function submitEdit() {
        setActionError('');
        let payload;
        try {
          const nextContent = String(content || '').trim();
          if (!nextContent) throw new Error('正文不能为空');
          if (nextContent.length > 4000) throw new Error('正文最多 4000 个字符');
          const nextSummary = String(summary || '').trim();
          if (nextSummary.length > 200) throw new Error('摘要最多 200 个字符');
          const nextKeywords = [...new Set(String(keywords || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean))];
          if (nextKeywords.length > 10) throw new Error('关键词最多 10 个');
          payload = {
            id: m.id, expectVersion: m.version || 1, content: nextContent, summary: nextSummary,
            keywords: nextKeywords, confidence: parsedConfidence(),
          };
        } catch (err) {
          setActionError(err.message);
          return;
        }
        setBusy(true);
        try {
          await onEdit(payload);
        } catch (err) {
          setActionError(detailActionError(err));
        } finally {
          setBusy(false);
        }
      }

      async function rate(value) {
        setActionError('');
        setBusy(true);
        try {
          const saved = await onFeedback({ id: m.id, rating: value });
          if (saved && saved.ownerFeedback) setRating(saved.ownerFeedback.rating);
        } catch (err) {
          setActionError(detailActionError(err));
        } finally {
          setBusy(false);
        }
      }

      async function removeMemory() {
        setActionError('');
        setBusy(true);
        try {
          await onDelete(m);
        } catch (err) {
          setActionError(detailActionError(err));
        } finally {
          setBusy(false);
        }
      }

      // Values contain user/admin text (scope keys, notes, source IDs). Compose any
      // localized labels first, then pass the whole value through raw() so a value
      // such as "记忆" or "取消" is never mistaken for an interface string.
      const rows = pin ? [
        ['类型', tr('置顶提示 · 独立于记忆表的常驻指令', 'Pinned note · a resident instruction outside the memory table')],
        ['作用范围', T(SCOPE_LABEL[m.scope] || m.scope || '—')],
        ['项目 / 范围键', m.scope === 'global' ? tr('所有会话', 'All sessions') : (m.scopeKey || '—')],
        ['创建时间', fmtDate(m.createdAt)],
        ['更新时间', fmtDate(m.updatedAt)],
      ] : [
        ['来源', m.origin === 'owner' ? T('owner · 人工录入') : T('derived · 系统提炼')],
        ['领域', T(DOMAIN_LABEL[m.domain] || m.domain || '—')],
        ['项目 / 范围键', m.domainKey || '—'],
        ['置信度', fmtPercent(m.confidence) + (confidenceBand(m.confidence) ? ' · ' + T(CONFIDENCE_BAND_LABEL[confidenceBand(m.confidence)]) : '')],
        ['有效性', T(VALIDITY_LABEL[m.validity] || '有效')],
        ['待复核', m.needsReview ? T('是') : T('否')],
        ['被举旗', m.questioned
          ? tr('是', 'Yes') + (m.questionedBy ? tr(' · 来源：', ' · Flagged by: ') + m.questionedBy : '') + (m.questionedAt ? ' · ' + fmtDate(m.questionedAt) : '') + (m.questionedNote ? tr('\n说明：', '\nNote: ') + m.questionedNote : '')
          : T('否')],
        ['显著性', fmtPercent(m.salience)],
        ['召回档位', T(RECALL_LABEL[m.recall] || m.recall || '未列入索引')],
        ['版本', 'v' + (m.version || 1)],
        ['关键词', (m.keywords || []).length ? m.keywords.join('、') : '—'],
        ['创建时间', fmtDate(m.createdAt)],
        ['更新时间', fmtDate(m.updatedAt)],
      ];
      if (m.salienceNote) rows.push(['显著性说明', m.salienceNote]);
      if (m.archivedAt) rows.push(['归档', fmtDate(m.archivedAt) + (m.archivedReason ? ' · ' + m.archivedReason : '')]);
      else if (m.archivedReason) rows.push(['归档原因', m.archivedReason]);
      if (m.mergedInto) rows.push(['已合并至', m.mergedInto]);
      if (m.duplicateOf) rows.push(['重复条目标记', m.duplicateOf]);
      if (m.migratedFrom || m.migratedAt) {
        rows.push(['迁移记录', [m.migratedFrom ? tr('来自 ', 'From ') + m.migratedFrom : '', m.migratedAt ? fmtDate(m.migratedAt) : ''].filter(Boolean).join(' · ')]);
      }
      const p = m.provenance;
      if (p && (p.sessionId || p.seqStart != null || p.seqEnd != null)) {
        rows.push(['来源会话与序号', (p.sessionId || '—') + ' · seq ' + (p.seqStart ?? '—') + '–' + (p.seqEnd ?? '—')]);
      }
      const ownerPanel = pin ? null : h('section', { className: 'tluo-mem-owner-panel', 'aria-label': 'owner 记忆审批与修订' },
        h('h4', { className: 'tluo-mem-detail-heading' }, 'owner 审批与修订'),
        h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '你是所有者，可以认可这条记忆或将它标记为不可信，也可以直接修订正文、摘要、关键词和置信度，或永久删除。系统整理角色仍然不能修改 owner 人工原文；每次操作都会校验版本，避免覆盖并发更新。'),
        actionError ? h('div', { className: 'tluo-mem-owner-error', role: 'alert' }, actionError) : null,
        h('div', { className: 'tluo-mem-owner-grid' },
          h(Field, { label: '置信度（0–1）', hint: '认可或保存修订时一并写入。' },
            h('input', {
              className: 'tluo-mem-input', type: 'number', min: '0', max: '1', step: '0.05',
              'aria-label': '详情置信度', value: confidence, onChange: (e) => setConfidence(e.target.value), disabled: busy,
            })),
          h(Field, { label: '不可信说明（可选）', hint: '标记不可信时随旗标展示给召回模型；最多 300 字。' },
            h('input', {
              className: 'tluo-mem-input', 'aria-label': '不可信说明', value: note, maxLength: 300,
              placeholder: '例如：来源已过期，请勿作为事实使用',
              onChange: (e) => setNote(e.target.value), disabled: busy,
            }))),
        h('div', { className: 'tluo-mem-actions' },
          h('button', {
            type: 'button', className: 'tluo-mem-btn tluo-mem-btn-primary', 'aria-label': '认可该记忆',
            onClick: () => review('approve'), disabled: busy,
          }, busy ? '处理中…' : '认可并更新'),
          h('button', {
            type: 'button', className: 'tluo-mem-btn tluo-mem-btn-warn', 'aria-label': '标记不可信',
            onClick: () => review('untrusted'), disabled: busy,
          }, '标记为不可信')),
        isActiveMemory(m)
          ? h('div', { className: 'tluo-mem-owner-feedback' },
              h('span', { className: 'tluo-mem-small tluo-mem-muted' }, rating
                ? tr('你标记为：' + (rating === 'useful' ? '有用' : '没用') + '。这不是删除，可随时改评。', 'You marked this as ' + (rating === 'useful' ? 'useful' : 'not useful') + '. This is not a deletion, and you can change it at any time.')
                : tr('这条记忆对你有帮助吗？标记只用于回顾，不会删除或自动修改记忆。', 'Was this memory helpful? Your mark is only for your review; it does not delete or automatically change the memory.')),
              h('div', { className: 'tluo-mem-actions' },
                h('button', { type: 'button', className: 'tluo-mem-btn tluo-mem-btn-primary', 'aria-label': '有用', 'aria-pressed': rating === 'useful' ? 'true' : 'false', onClick: () => rate('useful'), disabled: busy }, rating === 'useful' ? tr('✓ 有用', '✓ Useful') : tr('有用', 'Useful')),
                h('button', { type: 'button', className: 'tluo-mem-btn tluo-mem-btn-ghost', 'aria-label': '没用', 'aria-pressed': rating === 'unhelpful' ? 'true' : 'false', onClick: () => rate('unhelpful'), disabled: busy }, rating === 'unhelpful' ? tr('✓ 没用', '✓ Not useful') : tr('没用', 'Not useful'))))
          : null,
        h('div', { className: 'tluo-mem-owner-divider' }),
        h(Field, { label: '正文', hint: '最多 4000 字。保存后重算内容指纹，保留原来的来源、领域和范围。' },
          h('textarea', {
            className: 'tluo-mem-input tluo-mem-textarea', 'aria-label': '详情正文', value: content, rows: 6,
            onChange: (e) => setContent(e.target.value), disabled: busy,
          })),
        h('div', { className: 'tluo-mem-form-grid' },
          h(Field, { label: '摘要', hint: '最多 200 字；留空时由宿主按正文重新生成。' },
            h('input', {
              className: 'tluo-mem-input', 'aria-label': '详情摘要', value: summary, maxLength: 200,
              onChange: (e) => setSummary(e.target.value), disabled: busy,
            })),
          h(Field, { label: '关键词', hint: '用逗号分隔，最多 10 个。' },
            h('input', {
              className: 'tluo-mem-input', 'aria-label': '详情关键词', value: keywords,
              onChange: (e) => setKeywords(e.target.value), disabled: busy,
            }))),
        h('div', { className: 'tluo-mem-actions tluo-mem-owner-danger' },
          h('button', {
            type: 'button', className: 'tluo-mem-btn tluo-mem-btn-primary', 'aria-label': '保存正文修正',
            onClick: submitEdit, disabled: busy,
          }, busy ? '处理中…' : '保存正文修正'),
          h('button', {
            type: 'button', className: 'tluo-mem-btn tluo-mem-btn-danger', 'aria-label': '删除该记忆',
            onClick: removeMemory, disabled: busy,
          }, '永久删除这条记忆')));
      return h('div', {
        className: 'tluo-mem-modal-backdrop',
        onClick: (e) => { if (e && e.target === e.currentTarget) onClose(); },
      },
        h('div', {
          className: 'tluo-mem-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tluo-mem-detail-title',
          onClick: (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); },
        },
          h('div', { className: 'tluo-mem-modal-head' },
            h('div', { className: 'tluo-mem-modal-title-wrap' },
              h('div', { className: 'tluo-mem-small tluo-mem-muted' }, pin ? '置顶详情' : '记忆详情'),
              h('h3', { className: 'tluo-mem-modal-title', id: 'tluo-mem-detail-title' }, raw(pin ? (m.content || T('（空）')) : (m.summary || T('（无摘要）')))),
              h('div', { className: 'tluo-mem-mono tluo-mem-small tluo-mem-muted' }, raw(m.id))),
            h('button', { type: 'button', className: 'tluo-mem-modal-close', onClick: onClose, 'aria-label': pin ? '关闭置顶详情' : '关闭记忆详情', title: '关闭', autoFocus: true }, '×')),
          h('div', { className: 'tluo-mem-modal-body' },
            h('div', { className: 'tluo-mem-chips' }, (pin ? [['置顶提示', 'info'], [SCOPE_LABEL[m.scope] || m.scope, 'neutral']] : memoryBadges(m)).map((it, i) => h(Chip, { key: i, tone: it[1] }, it[0]))),
            h('section', { className: 'tluo-mem-detail-section' },
              h('h4', { className: 'tluo-mem-detail-heading' }, '正文'),
              h('div', { className: 'tluo-mem-detail-content' }, raw(m.content || T('（空）')))),
            h('dl', { className: 'tluo-mem-detail-grid' },
              rows.map((row, i) => h('div', { className: 'tluo-mem-detail-row', key: i },
                h('dt', null, T(row[0])),
                h('dd', null, raw(row[1]))))),
            ownerPanel)));
    }

    function MemoryPager({ page, pages, total, pageSize, onPage, onPageSize }) {
      const first = (page - 1) * pageSize + 1;
      const last = Math.min(total, page * pageSize);
      return h('div', { className: 'tluo-mem-pager', role: 'navigation', 'aria-label': '记忆列表分页' },
        h('div', { className: 'tluo-mem-pager-info' },
          h('span', { className: 'tluo-mem-pager-count' }, tr('第 ' + page + ' / ' + pages + ' 页 · 共 ' + total + ' 条', 'Page ' + page + ' of ' + pages + ' · ' + total + (total === 1 ? ' item' : ' items'))),
          h('span', { className: 'tluo-mem-pager-range tluo-mem-muted' }, tr('当前显示第 ' + first + '–' + last + ' 条', 'Showing ' + first + '–' + last))),
        h('div', { className: 'tluo-mem-pager-controls' },
          h('label', { className: 'tluo-mem-pager-size' }, '每页',
            h('select', {
              className: 'tluo-mem-input tluo-mem-pager-select', 'aria-label': '每页条数', value: String(pageSize),
              onChange: (e) => onPageSize(Number(e.target.value)),
            }, PAGE_SIZE_OPTIONS.map((n) => h('option', { key: n, value: String(n) }, String(n)))),
            '条'),
          h(Btn, { size: 'sm', onClick: () => onPage(page - 1), disabled: page <= 1, title: '上一页' }, '上一页'),
          h('span', { className: 'tluo-mem-pager-page', 'aria-current': 'page' }, String(page)),
          h(Btn, { size: 'sm', onClick: () => onPage(page + 1), disabled: page >= pages, title: '下一页' }, '下一页')));
    }

    function scrollingAncestor(node) {
      if (!node || typeof window === 'undefined') return null;
      let parent = node.parentElement || null;
      while (parent) {
        let overflowY = '';
        try {
          const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(parent) : parent.style;
          overflowY = String((style && style.overflowY) || '');
        } catch (err) {
          overflowY = '';
        }
        if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return parent;
        parent = parent.parentElement || null;
      }
      return null;
    }

    function BackToTop({ anchorRef, resetKey }) {
      const targetRef = useRef(null);
      const [shown, setShown] = useState(false);

      useEffect(() => {
        const root = anchorRef && anchorRef.current;
        if (!root || typeof window === 'undefined') return undefined;
        const target = scrollingAncestor(root);
        targetRef.current = target;
        const host = target || window;
        if (typeof host.addEventListener !== 'function') return undefined;
        const measure = () => {
          const top = target
            ? Number(target.scrollTop) || 0
            : Math.max(Number(window.scrollY) || 0, Number(window.pageYOffset) || 0);
          setShown(top > BACK_TO_TOP_THRESHOLD);
        };
        host.addEventListener('scroll', measure, { passive: true });
        measure();
        return () => {
          if (typeof host.removeEventListener === 'function') host.removeEventListener('scroll', measure);
        };
      }, [anchorRef, resetKey]);

      function backToTop() {
        const target = targetRef.current;
        let reduceMotion = false;
        try {
          reduceMotion = typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        } catch (err) {
          reduceMotion = false;
        }
        const behavior = reduceMotion ? 'auto' : 'smooth';
        try {
          if (target) {
            if (typeof target.scrollTo === 'function') target.scrollTo({ top: 0, behavior });
            else target.scrollTop = 0;
          } else if (typeof window.scrollTo === 'function') {
            window.scrollTo({ top: 0, behavior });
          }
        } catch (err) {
          if (target) target.scrollTop = 0;
        }
        setShown(false);
      }

      if (!shown) return null;
      return h('button', {
        type: 'button', className: 'tluo-mem-back-top', title: '返回页面顶部', 'aria-label': '返回顶部', onClick: backToTop,
      }, h('span', { className: 'tluo-mem-back-top-arrow', 'aria-hidden': 'true' }, '↑'), '返回顶部');
    }

    function MemoriesTab({ data, refresh, flash, initialFilter }) {
      const [items, setItems] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [pins, setPins] = useState([]);
      const [pinsLoading, setPinsLoading] = useState(false);
      const [pinsError, setPinsError] = useState('');
      const [form, setForm] = useState(null);
      const [busy, setBusy] = useState(false);
      const [filters, setFilters] = useState(() => ({ ...EMPTY_FILTER, ...(initialFilter || {}) }));
      const [detail, setDetail] = useState(null);
      const [page, setPage] = useState(1);
      const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
      const workspaces = data.workspaces || [];

      const load = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
          setItems(await rpc('memory.list'));
        } catch (err) {
          setError((err && err.message) || String(err));
        } finally {
          setLoading(false);
        }
      }, []);
      useEffect(() => { load(); }, [load]);
      const loadPins = useCallback(async () => {
        setPinsLoading(true);
        setPinsError('');
        try {
          const rows = await rpc('pinned.list');
          setPins(Array.isArray(rows) ? rows : []);
        } catch (err) {
          setPinsError((err && err.message) || String(err));
        } finally {
          setPinsLoading(false);
        }
      }, []);
      useEffect(() => { if (filters.pinned) loadPins(); }, [filters.pinned, loadPins]);

      const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
      const openCreate = () => setForm(emptyManualForm(workspaces));
      const openEdit = (m) => setForm({
        id: m.id, scope: m.domain === 'project' ? 'workspace' : (m.domain === 'task' ? 'session' : 'global'),
        scopeKey: m.domainKey || '', content: m.content || '', summary: m.summary || '',
        keywords: (m.keywords || []).join('，'), confidence: String(m.confidence ?? 0.6),
      });

      async function save() {
        if (!form) return;
        setBusy(true);
        try {
          const content = String(form.content || '').trim();
          if (!content) throw new Error('正文不能为空');
          if (content.length > 4000) throw new Error('正文最多 4000 个字符');
          if (form.scope !== 'global' && !String(form.scopeKey || '').trim()) throw new Error('请填写范围键（工作区路径或会话 ID）');
          const confidence = Number(form.confidence === '' ? '0.6' : form.confidence);
          if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('置信度必须是 0 到 1 之间的数字');
          const keywords = [...new Set(String(form.keywords || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean))];
          if (keywords.length > 10) throw new Error('关键词最多 10 个');
          const summary = String(form.summary || '').trim();
          if (summary.length > 200) throw new Error('摘要最多 200 个字符');
          const payload = {
            id: form.id || undefined, scope: form.scope, scopeKey: form.scope === 'global' ? '' : form.scopeKey.trim(),
            content, keywords, confidence,
          };
          // 摘要留空时不提交该字段：新建由宿主截取正文前 120 字；编辑已有条时宿主会随新正文重算。
          if (summary) payload.summary = summary;
          await rpc('manual.save', payload);
          flash(form.id ? '人工记忆已更新。' : '人工记忆已创建。');
          setForm(null);
          await load();
          refresh();
        } catch (err) {
          flash(raw((err && err.message) || String(err)), 'bad');
        } finally {
          setBusy(false);
        }
      }

      async function remove(m) {
        const title = m.summary || (m.content || '').slice(0, 40);
        if (!window.confirm(tr('永久删除这条人工记忆？\n\n' + title + '\n\n这会立即物理删除记忆正文及其关联数据并留下不含正文的删除记录，无法恢复。', 'Permanently delete this manual memory?\n\n' + title + '\n\nThis immediately and permanently deletes its text and related data, leaving a deletion record without the text. This cannot be undone.'))) return;
        setBusy(true);
        try {
          await rpc('manual.delete', { id: m.id, confirm: true });
          flash('人工记忆已永久删除。');
          await load();
          refresh();
        } catch (err) {
          flash(raw((err && err.message) || String(err)), 'bad');
        } finally {
          setBusy(false);
        }
      }

      async function ownerReview(payload) {
        let saved;
        try {
          saved = await rpc('memory.owner.review', payload);
        } catch (err) {
          if (/version conflict/i.test((err && err.message) || String(err))) await load();
          throw err;
        }
        flash(payload.decision === 'untrusted' ? '已将该记忆标记为不可信。' : '已认可该记忆并更新置信度。');
        setDetail(saved);
        await load();
        refresh();
        return saved;
      }

      async function ownerEdit(payload) {
        let saved;
        try {
          saved = await rpc('memory.owner.edit', payload);
        } catch (err) {
          if (/version conflict/i.test((err && err.message) || String(err))) await load();
          throw err;
        }
        flash('记忆正文与修订信息已保存。');
        setDetail(saved);
        await load();
        refresh();
        return saved;
      }

      async function ownerFeedback(payload) {
        const saved = await rpc('memory.owner.feedback', payload);
        flash(saved && saved.rating === 'useful' ? T('已标记为有用。') : T('已标记为没用。这不等于删除。'));
        setDetail((prev) => prev && prev.id === payload.id ? { ...prev, ownerFeedback: saved.ownerFeedback } : prev);
        await load();
        return saved;
      }

      async function ownerDelete(m) {
        const title = m.summary || (m.content || '').slice(0, 60);
        const kind = m.origin === 'owner' ? '这条人工记忆' : '这条系统提炼记忆';
        if (!window.confirm(tr('永久删除' + kind + '？\n\n' + title + '\n\n这会立即物理删除记忆正文及其关联数据并留下不含正文的删除记录，无法恢复。', 'Permanently delete ' + (m.origin === 'owner' ? 'this manual memory' : 'this derived memory') + '?\n\n' + title + '\n\nThis immediately and permanently deletes its text and related data, leaving a deletion record without the text. This cannot be undone.'))) return false;
        try {
          await rpc('memory.owner.delete', { id: m.id, confirm: true, expectVersion: m.version || 1 });
        } catch (err) {
          if (/version conflict/i.test((err && err.message) || String(err))) await load();
          throw err;
        }
        flash('记忆已永久删除。');
        setDetail(null);
        await load();
        refresh();
        return true;
      }

      function setFilter(key, value) {
        setFilters((prev) => ({ ...prev, [key]: value }));
        setPage(1);
      }
      function togglePinnedOnly() {
        const next = !filters.pinned;
        // 置顶条目没有来源、领域、置信度、状态等记忆字段；切换时只保留适用于两者的关键词与时间。
        setFilters((prev) => ({
          ...EMPTY_FILTER, pinned: next,
          q: prev.q, timeField: prev.timeField, timeRange: prev.timeRange,
        }));
        setDetail(null);
        setPage(1);
      }
      const now = Date.now();
      const forgetIds = new Set((data.forget && data.forget.preview && data.forget.preview.ids) || []);
      const filtered = filters.pinned ? filterPins(pins, filters, now) : filterMemories(items, filters, forgetIds, now);
      const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
      const currentPage = Math.min(Math.max(1, page), totalPages);
      const visible = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
      const projectKeys = Array.from(new Set(items.map((m) => m.domainKey).filter(Boolean)))
        .sort((a, b) => String(a).localeCompare(String(b), 'zh-CN'));
      const filtering = Object.keys(EMPTY_FILTER).some((k) => filters[k] !== EMPTY_FILTER[k]);
      const option = (value, label) => h('option', { key: value, value }, label);
      const resetFilters = () => { setFilters({ ...EMPTY_FILTER }); setPage(1); };
      const changePageSize = (value) => {
        if (!PAGE_SIZE_OPTIONS.includes(value)) return;
        setPageSize(value);
        setPage(1);
      };
      const goPage = (next) => setPage(Math.min(Math.max(1, next), totalPages));
      useEffect(() => {
        if (page !== currentPage) setPage(currentPage);
      }, [page, currentPage]);
      const activeLoading = filters.pinned ? pinsLoading : loading;
      const activeError = filters.pinned ? pinsError : error;
      const refreshActive = () => (filters.pinned ? loadPins() : load());
      const pinRow = (p) => {
        const scopeTextValue = SCOPE_LABEL[p.scope] || p.scope || '—';
        const rangeText = p.scope === 'global' ? T('所有会话') : (p.scopeKey || '—');
        return h('tr', { key: p.id, className: 'tluo-mem-query-row tluo-mem-query-row-pinned' },
          h('td', { className: 'tluo-mem-col-origin' }, h('span', { className: 'tluo-mem-origin-badge tluo-mem-origin-pinned' }, '置顶')),
          h('td', { className: 'tluo-mem-col-domain' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: scopeTextValue }, scopeTextValue)),
          h('td', { className: 'tluo-mem-col-project' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: raw(rangeText) }, raw(rangeText))),
        h('td', { className: 'tluo-mem-col-summary' }, h('span', { className: 'tluo-mem-cell-ellipsis tluo-mem-summary-ellipsis', title: raw(p.content || p.id) }, raw(p.content || T('（空）')))),
          h('td', { className: 'tluo-mem-col-confidence' }, '—'),
          h('td', { className: 'tluo-mem-col-status' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: '独立于记忆表的常驻提示' }, '常驻')),
          h('td', { className: 'tluo-mem-col-updated' }, fmtDate(p.updatedAt || p.createdAt)),
          h('td', { className: 'tluo-mem-col-actions' }, h('div', { className: 'tluo-mem-query-actions' },
            h(Btn, { size: 'sm', onClick: () => setDetail({ ...p, recordKind: 'pin' }), title: '打开悬浮窗查看这条置顶提示的完整信息' }, '查看详情'))));
      };
      const pinTable = h('div', { className: 'tluo-mem-query-table-wrap' },
        h('table', { className: 'tluo-mem-query-table', 'aria-label': '记忆列表' },
          h('thead', null, h('tr', null,
            ['来源', '领域', '项目 / 范围键', '摘要', '置信度', '状态', '更新时间', '操作'].map((col) => h('th', { key: col, scope: 'col', className: col === '摘要' ? 'tluo-mem-col-summary' : (col === '操作' ? 'tluo-mem-col-actions' : '') }, col)))),
          h('tbody', null, visible.map(pinRow))));
      const memoryRow = (m) => {
        const dead = !!(m.mergedInto || m.archivedAt || m.validity === 'invalid' || m.validity === 'stale');
        const domainText = DOMAIN_LABEL[m.domain] || m.domain || '—';
        return h('tr', { key: m.id, className: 'tluo-mem-query-row' + (dead ? ' tluo-mem-query-row-inactive' : '') },
          h('td', { className: 'tluo-mem-col-origin' }, h('span', { className: 'tluo-mem-origin-badge tluo-mem-origin-' + (m.origin === 'owner' ? 'owner' : 'derived') }, m.origin === 'owner' ? 'owner' : '系统')),
          h('td', { className: 'tluo-mem-col-domain' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: domainText }, domainText)),
          h('td', { className: 'tluo-mem-col-project' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: raw(m.domainKey || '—') }, raw(m.domainKey || '—'))),
          h('td', { className: 'tluo-mem-col-summary' }, h('span', { className: 'tluo-mem-cell-ellipsis tluo-mem-summary-ellipsis', title: raw(m.summary || m.content || m.id) }, raw(m.summary || m.content || T('（无摘要）')))),
          h('td', { className: 'tluo-mem-col-confidence' }, fmtPercent(m.confidence)),
          h('td', { className: 'tluo-mem-col-status' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: memoryStatusText(m) }, memoryStatusText(m))),
          h('td', { className: 'tluo-mem-col-updated' }, fmtDate(m.updatedAt)),
          h('td', { className: 'tluo-mem-col-actions' }, h('div', { className: 'tluo-mem-query-actions' },
            h(Btn, { size: 'sm', onClick: () => setDetail(m), title: '打开悬浮窗查看这条记忆的完整信息' }, '查看详情'),
            m.origin === 'owner' ? h(Btn, { size: 'sm', onClick: () => openEdit(m), disabled: busy || dead, title: dead ? '已退场的记忆不可再编辑原文；可以永久删除' : '编辑人工记忆原文' }, '编辑') : null,
            m.origin === 'owner' ? h(Btn, { size: 'sm', tone: 'danger', onClick: () => remove(m), disabled: busy, title: '永久删除这条人工记忆' }, '永久删除') : null)));
      };
      const memoryTable = h('div', { className: 'tluo-mem-query-table-wrap' },
        h('table', { className: 'tluo-mem-query-table', 'aria-label': '记忆列表' },
          h('thead', null, h('tr', null,
            ['来源', '领域', '项目 / 范围键', '摘要', '置信度', '状态', '更新时间', '操作'].map((col) => h('th', { key: col, scope: 'col', className: col === '摘要' ? 'tluo-mem-col-summary' : (col === '操作' ? 'tluo-mem-col-actions' : '') }, col)))),
          h('tbody', null, visible.map(memoryRow))));
      let listBody = null;
      if (filters.pinned) {
        if (pinsLoading && pins.length === 0) listBody = h('div', { className: 'tluo-mem-muted' }, '正在加载置顶提示…');
        else if (pins.length === 0) listBody = !pinsLoading && !pinsError ? h(Empty, null, '还没有置顶提示。可到「置顶」页新增。') : null;
        else if (filtered.length === 0) listBody = h(Empty, null, '没有符合当前筛选条件的置顶提示。点击“清除筛选”查看全部。');
        else listBody = pinTable;
      } else {
        if (loading && items.length === 0) listBody = h('div', { className: 'tluo-mem-muted' }, '正在加载记忆…');
        else if (items.length === 0) listBody = !loading && !error ? h(Empty, null, '还没有任何记忆。系统提炼或人工录入后，会在这里按来源分类展示。') : null;
        else if (filtered.length === 0) listBody = h(Empty, null, '没有符合当前筛选条件的记忆。点击“清除筛选”查看全部。');
        else listBody = memoryTable;
      }
      const pager = filtered.length > 0 && !activeLoading
        ? h(MemoryPager, {
            page: currentPage, pages: totalPages, total: filtered.length, pageSize,
            onPage: goPage, onPageSize: changePageSize,
          })
        : null;

      return h('div', { className: 'tluo-mem-stack' },
        filters.pinned
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
              h('strong', null, '正在查看置顶提示。'),
              h('span', null, '置顶提示是独立于记忆表的常驻块，按全局、工作区或会话生效；这里只读展示，可按关键词和时间筛选。新增、编辑或移除请到「置顶」页。'))
          : h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
              h('strong', null, '全部记忆都在这里，按来源分级保护。'),
              h('span', null, 'owner 是人工录入的记忆，受硬保护：整理角色和系统流程不能改它们的正文、摘要、关键词、领域或归属，也不能合并或拆分；只能调整分数、档位、置信度或举旗。若整理流程认为人工记忆与系统记忆应合并，会提交到「合并申请」等你审批。')),
        h('div', { className: 'tluo-mem-toolbar' },
          h('div', { className: 'tluo-mem-muted' }, activeLoading
            ? '加载中…'
            : filters.pinned
              ? tr('共 ' + pins.length + ' 条置顶提示 · 当前显示 ' + visible.length + ' 条', pins.length + (pins.length === 1 ? ' pinned note' : ' pinned notes') + ' · showing ' + visible.length)
              : tr('共 ' + items.length + ' 条记忆 · 当前显示 ' + visible.length + ' 条', items.length + (items.length === 1 ? ' memory' : ' memories') + ' · showing ' + visible.length)),
          h('div', { className: 'tluo-mem-actions' },
            h(Btn, { onClick: refreshActive, disabled: activeLoading }, '刷新'),
            h(Btn, { tone: filters.pinned ? 'primary' : undefined, onClick: togglePinnedOnly, disabled: busy, title: filters.pinned ? '返回查看全部记忆' : '只查看独立于记忆表的置顶提示' }, filters.pinned ? '返回全部记忆' : '只看置顶提示'),
            !filters.pinned ? h(Btn, { tone: 'primary', onClick: openCreate, disabled: busy }, '+ 新建人工记忆') : null)),
        h('div', { className: 'tluo-mem-query-panel', role: 'search', 'aria-label': '记忆筛选' },
          h('div', { className: 'tluo-mem-query-grid' },
            h(Field, { label: '关键词' },
              h('input', { className: 'tluo-mem-input', type: 'search', value: filters.q, placeholder: filters.pinned ? '搜索置顶内容、ID、生效范围…' : '搜索摘要、正文、ID、关键词…', 'aria-label': '搜索记忆', onChange: (e) => setFilter('q', e.target.value) })),
            h(Field, { label: '来源（owner）' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '来源筛选', value: filters.origin, disabled: filters.pinned, onChange: (e) => setFilter('origin', e.target.value) },
                [option('all', '全部来源'), option('owner', 'owner · 人工'), option('derived', 'derived · 系统')])),
            h(Field, { label: '领域' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '领域筛选', value: filters.domain, disabled: filters.pinned, onChange: (e) => setFilter('domain', e.target.value) },
                [option('all', '全部领域')].concat(Object.keys(DOMAIN_LABEL).map((d) => option(d, T(DOMAIN_LABEL[d]) + ' · ' + d))))),
            h(Field, { label: '项目 / 范围键' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '项目范围键筛选', value: filters.project, disabled: filters.pinned, onChange: (e) => setFilter('project', e.target.value) },
                [option('all', '全部项目'), option('__no_domain_key__', '无范围键')].concat(projectKeys.map((p) => option(p, raw(p)))))),
            h(Field, { label: '时间依据' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '时间依据筛选', value: filters.timeField, onChange: (e) => setFilter('timeField', e.target.value) },
                [option('updated', '按更新时间'), option('created', '按创建时间')])),
            h(Field, { label: '时间范围' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '时间范围筛选', value: filters.timeRange, onChange: (e) => setFilter('timeRange', e.target.value) },
                [option('all', '全部时间'), option('today', '今天'), option('7d', '最近 7 天'), option('30d', '最近 30 天'), option('90d', '最近 90 天')])),
            h(Field, { label: '置信度' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '置信度筛选', value: filters.confidence, disabled: filters.pinned, onChange: (e) => setFilter('confidence', e.target.value) },
                [option('all', '不限'), option('high', '高（≥0.80 · 确认正确）'), option('medium', '中（≥0.60 且 <0.80 · 好像正确）'), option('low', '低（<0.60）')])),
            h(Field, { label: '状态' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '状态筛选', value: filters.status, disabled: filters.pinned, onChange: (e) => setFilter('status', e.target.value) },
                [option('all', '全部状态'), option('active', '当前有效'), option('flagged', '待举旗 / 复核'), option('forget', '可自动清理'), option('archived', '已归档'), option('merged', '已合并'), option('invalid', '已失效'), option('stale', '已过时')])),
            h('div', { className: 'tluo-mem-query-reset' },
              h(Btn, { size: 'sm', onClick: resetFilters, disabled: !filtering }, '清除筛选'))),
          h('div', { className: 'tluo-mem-muted tluo-mem-small' }, filters.pinned
            ? '置顶提示不是记忆表记录，没有来源、领域、项目、置信度或记忆状态；切到置顶视图后这些条件不适用并已禁用。时间按本机时区计算。'
            : '筛选条件同时生效；时间按本机时区计算。「可自动清理」取当前遗忘预览，「待举旗 / 复核」仅看仍有效的记忆。')),
        form ? h(Card, { title: form.id ? '编辑人工记忆' : '新建人工记忆', sub: form.id ? tr('记录 ID：', 'Record ID: ') + form.id : 'origin 将固定为 owner；人工录入后默认不列入 A/B 检索（unlisted），由置顶或显式引用使用。',
          actions: h(Btn, { size: 'sm', tone: 'ghost', onClick: () => setForm(null), disabled: busy }, '取消') },
          h('div', { className: 'tluo-mem-form-grid' },
            h(Field, { label: '作用范围' },
              h('select', { className: 'tluo-mem-input', value: form.scope, onChange: (e) => set('scope', e.target.value), disabled: busy },
                h('option', { value: 'global' }, '全局（关于你 / 所有会话）'),
                h('option', { value: 'workspace' }, '工作区（project · 精确路径）'),
                h('option', { value: 'session' }, '会话（task · 会话 ID）'))),
            form.scope !== 'global'
              ? h(Field, { label: form.scope === 'workspace' ? '工作区路径' : '会话 ID', hint: form.scope === 'workspace' ? '需精确匹配 cwd；可从现有工作区选择或手动输入。' : '需与会话 header.id 完全一致。' },
                  h('input', { className: 'tluo-mem-input', list: form.scope === 'workspace' ? 'tluo-mem-workspaces' : undefined, value: form.scopeKey, onChange: (e) => set('scopeKey', e.target.value), placeholder: form.scope === 'workspace' ? 'D:\\path\\to\\workspace' : 'session-…', disabled: busy }),
                  form.scope === 'workspace' && workspaces.length ? h('div', { className: 'tluo-mem-quick-picks' }, workspaces.slice(0, 6).map((w) => h('button', { key: w.path, type: 'button', className: 'tluo-mem-quick', title: raw(w.path), onClick: () => set('scopeKey', w.path) }, raw((w.name || w.path).slice(0, 32))))) : null)
              : h('div', { className: 'tluo-mem-muted tluo-mem-small tluo-mem-self-center' }, '全局记忆在任意会话都可见；建议只放跨项目稳定事实。')),
          h(Field, { label: '正文（不可被系统修改）', hint: '保存后正文计算指纹；系统整理无法编辑、合并或拆分这条人工原文。' },
            h('textarea', { className: 'tluo-mem-input tluo-mem-textarea', value: form.content, onChange: (e) => set('content', e.target.value), rows: 5, maxLength: 4000, placeholder: '输入要长期保留的事实、偏好或约定…', disabled: busy })),
          h('div', { className: 'tluo-mem-form-grid' },
            h(Field, { label: '摘要', hint: '列表与检索展示用；留空时宿主自动截取正文前 120 字。' },
              h('input', { className: 'tluo-mem-input', value: form.summary, onChange: (e) => set('summary', e.target.value), maxLength: 200, placeholder: '可选，一句话摘要', disabled: busy })),
            h(Field, { label: '置信度（0–1）', hint: '0.8 以上显示“确认正确”，0.6 以上“好像正确”。' },
              h('input', { className: 'tluo-mem-input', type: 'number', min: '0', max: '1', step: '0.05', value: form.confidence, onChange: (e) => set('confidence', e.target.value), disabled: busy }))),
          h(Field, { label: '关键词', hint: '用逗号分隔，例如：术语，偏好，约定。' },
            h('input', { className: 'tluo-mem-input', value: form.keywords, onChange: (e) => set('keywords', e.target.value), placeholder: '可选', disabled: busy })),
          h('div', { className: 'tluo-mem-actions tluo-mem-actions-end' },
            h(Btn, { onClick: () => setForm(null), disabled: busy }, '取消'),
            h(Btn, { tone: 'primary', onClick: save, disabled: busy }, busy ? '保存中…' : (form.id ? '保存修改' : '创建')))) : null,
        activeError ? h(ErrorBox, { message: activeError, onRetry: filters.pinned ? loadPins : load }) : null,
        listBody,
        pager,
        detail ? h(MemoryDetailDialog, {
          key: detail.id + ':' + (detail.version || 1) + ':' + (detail.recordKind || 'memory'),
          memory: detail, onClose: () => setDetail(null),
          onReview: ownerReview, onEdit: ownerEdit, onDelete: ownerDelete, onFeedback: ownerFeedback,
        }) : null);
    }

    // ------------------------------------------------------------------ 置顶
    function PinsTab({ data, refresh, flash }) {
      const [items, setItems] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [form, setForm] = useState(null);
      const [busy, setBusy] = useState(false);
      const workspaces = data.workspaces || [];
      const load = useCallback(async () => {
        setLoading(true); setError('');
        try { setItems(await rpc('pinned.list')); }
        catch (err) { setError((err && err.message) || String(err)); }
        finally { setLoading(false); }
      }, []);
      useEffect(() => { load(); }, [load]);
      const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
      const openCreate = () => setForm({ id: '', scope: 'global', scopeKey: '', content: '' });
      async function save() {
        setBusy(true);
        try {
          if (!form) return;
          const content = String(form.content || '').trim();
          if (!content) throw new Error('置顶内容不能为空');
          if (content.length > 1000) throw new Error('置顶内容最多 1000 个字符');
          if (form.scope !== 'global' && !String(form.scopeKey || '').trim()) throw new Error('请填写范围键');
          await rpc('pinned.set', { id: form.id || undefined, scope: form.scope, scopeKey: form.scope === 'global' ? '' : form.scopeKey.trim(), content });
          flash(form.id ? '置顶内容已更新。' : '置顶已添加。');
          setForm(null); await load(); refresh();
        } catch (err) { flash(raw((err && err.message) || String(err)), 'bad'); }
        finally { setBusy(false); }
      }
      async function remove(p) {
        if (!window.confirm(tr('移除这条置顶提示？\n\n' + p.content.slice(0, 120) + (p.content.length > 120 ? '…' : ''), 'Remove this pinned note?\n\n' + p.content.slice(0, 120) + (p.content.length > 120 ? '…' : '')))) return;
        setBusy(true);
        try {
          const r = await rpc('pinned.remove', { id: p.id });
          flash(r.removed ? '置顶已移除。' : '置顶不存在或已被移除。');
          await load(); refresh();
        } catch (err) { flash(raw((err && err.message) || String(err)), 'bad'); }
        finally { setBusy(false); }
      }
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
          h('strong', null, '置顶是独立于记忆表的固定提示。'),
          h('span', null, '每条置顶按 global / workspace / session 精确匹配注入 A 常驻块，并优先占用预算；不参与 salience、召回或反馈计分。'),
          h('span', { className: 'tluo-mem-muted' }, '若要从 ⑦ 强化闭环里保护某条长期事实，优先把那条记忆调为 active + 高 salience；置顶适合不能丢的短指令。')),
        h('div', { className: 'tluo-mem-toolbar' },
          h('div', { className: 'tluo-mem-muted' }, loading ? '加载中…' : tr('共 ' + items.length + ' 条置顶', items.length + (items.length === 1 ? ' pinned note' : ' pinned notes'))),
          h('div', { className: 'tluo-mem-actions' },
            h(Btn, { onClick: load, disabled: loading }, '刷新'),
            h(Btn, { tone: 'primary', onClick: openCreate, disabled: busy }, '+ 新建置顶'))),
        form ? h(Card, { title: form.id ? '编辑置顶' : '新建置顶', actions: h(Btn, { size: 'sm', tone: 'ghost', onClick: () => setForm(null), disabled: busy }, '取消') },
          h('div', { className: 'tluo-mem-form-grid' },
            h(Field, { label: '作用范围' },
              h('select', { className: 'tluo-mem-input', value: form.scope, onChange: (e) => set('scope', e.target.value), disabled: busy },
                h('option', { value: 'global' }, '全局'),
                h('option', { value: 'workspace' }, '工作区'),
                h('option', { value: 'session' }, '会话'))),
            form.scope !== 'global'
              ? h(Field, { label: form.scope === 'workspace' ? '工作区路径（精确匹配）' : '会话 ID（精确匹配）' },
                  h('input', { className: 'tluo-mem-input', value: form.scopeKey, onChange: (e) => set('scopeKey', e.target.value), placeholder: form.scope === 'workspace' ? '选择或输入工作区路径' : 'session-…', disabled: busy }),
                  form.scope === 'workspace' && workspaces.length ? h('div', { className: 'tluo-mem-quick-picks' }, workspaces.slice(0, 6).map((w) => h('button', { key: w.path, type: 'button', className: 'tluo-mem-quick', title: raw(w.path), onClick: () => set('scopeKey', w.path) }, raw((w.name || w.path).slice(0, 32))))) : null)
              : h('div', { className: 'tluo-mem-muted tluo-mem-small tluo-mem-self-center' }, '全局置顶在每个会话的常驻块开头出现。')),
          h(Field, { label: '置顶内容', hint: tr('只写你希望模型每次都要记住的短提示，不要粘贴整篇文档（最多 1000 字符，当前 ' + String(form.content || '').length + '）。', 'Write a short reminder the model should see every time; do not paste a whole document (maximum 1,000 characters, currently ' + String(form.content || '').length + ').') },
            h('textarea', { className: 'tluo-mem-input tluo-mem-textarea', value: form.content, onChange: (e) => set('content', e.target.value), rows: 4, maxLength: 1000, disabled: busy })),
          h('div', { className: 'tluo-mem-actions tluo-mem-actions-end' },
            h(Btn, { onClick: () => setForm(null), disabled: busy }, '取消'),
            h(Btn, { tone: 'primary', onClick: save, disabled: busy }, busy ? '保存中…' : (form.id ? '保存修改' : '添加置顶')))
          ) : null,
        error ? h(ErrorBox, { message: error, onRetry: load }) : null,
        items.length === 0 && !loading && !error
          ? h(Empty, null, '还没有置顶提示。')
          : h('div', { className: 'tluo-mem-list' }, items.map((p) => h('div', { className: 'tluo-mem-card tluo-mem-item', key: p.id },
              h('div', { className: 'tluo-mem-row' },
                h(Badges, { items: [[T(SCOPE_LABEL[p.scope] || p.scope), 'info'], [raw(p.scope === 'global' ? T('所有会话') : p.scopeKey), 'neutral']] }),
                h('div', { className: 'tluo-mem-actions' },
                  h(Btn, { size: 'sm', onClick: () => setForm({ id: p.id, scope: p.scope, scopeKey: p.scopeKey || '', content: p.content || '' }), disabled: busy }, '编辑'),
                  h(Btn, { size: 'sm', tone: 'danger', onClick: () => remove(p), disabled: busy }, '移除'))),
              h('div', { className: 'tluo-mem-item-content tluo-mem-pre-wrap' }, raw(p.content)),
              h('div', { className: 'tluo-mem-meta-line' }, raw(p.id + tr(' · 更新 ', ' · updated ') + fmtDate(p.updatedAt || p.createdAt)))))));
    }

    // ------------------------------------------------------------------ 合并申请
    function ProposalCard({ p, onChanged, flash }) {
      const [content, setContent] = useState(p.content || (p.keep && p.keep.content) || '');
      const [summary, setSummary] = useState(p.summary || (p.keep && p.keep.summary) || '');
      const [note, setNote] = useState(p.decideNote || '');
      const [busy, setBusy] = useState(false);
      const pending = p.status === 'pending';
      const participants = [p.keep, ...(p.merge || [])].filter((m) => m && !m.missing);
      const hasOwner = participants.some((m) => m.origin === 'owner');
      const statusTone = p.status === 'approved' ? 'good' : (p.status === 'rejected' ? 'bad' : 'warn');
      const statusLabel = p.status === 'approved' ? '已批准' : (p.status === 'rejected' ? '已驳回' : '待审批');
      const participantBadge = hasOwner
        ? ['涉及人工记忆', 'info']
        : (participants.length > 0 ? ['仅系统衍生记忆', 'neutral'] : ['参与记忆已不存在', 'neutral']);
      async function approve() {
        if (!content.trim()) { flash('合并后的正文不能为空', 'bad'); return; }
        const label = tr('批准后将把 ' + (p.merge || []).length + ' 条记忆并入保留条目。\n\n' + (hasOwner ? '其中包含人工记忆：合并后的保留条目来源将保持 origin = owner，由你对此内容负责。\n' : '') + '\n被并入的记忆会被标记“已合并”，不再出现在正常检索中；这一步不是物理删除。\n\n确定批准？', 'Approving merges ' + (p.merge || []).length + (Number((p.merge || []).length) === 1 ? ' memory' : ' memories') + ' into the kept entry.\n\n' + (hasOwner ? 'This includes a manual memory: the kept entry will remain origin = owner and you are responsible for the merged text.\n' : '') + '\nMerged entries will be marked “merged” and excluded from normal recall. This is not permanent deletion.\n\nApprove?');
        if (!window.confirm(label)) return;
        setBusy(true);
        try {
          const r = await rpc('proposals.approve', { id: p.id, content: content.trim(), summary: summary.trim(), note: note.trim() || 'owner-approved' });
          flash(tr('合并已批准，保留条目 ' + r.memoryId + '（来源：' + r.origin + '）。', 'Merge approved. Kept ' + r.memoryId + ' (origin: ' + r.origin + ').'));
          await onChanged();
        } catch (err) { flash(raw((err && err.message) || String(err)), 'bad'); }
        finally { setBusy(false); }
      }
      async function reject() {
        if (!window.confirm(tr('驳回这条合并申请？原始记忆不会被合并，仍保持现状。', 'Reject this merge request? The original memories stay as they are.'))) return;
        setBusy(true);
        try {
          await rpc('proposals.reject', { id: p.id, note: note.trim() || 'owner-rejected' });
          flash(tr('合并申请已驳回。', 'Merge request rejected.'));
          await onChanged();
        } catch (err) { flash(raw((err && err.message) || String(err)), 'bad'); }
        finally { setBusy(false); }
      }
      async function removeRecord() {
        if (!window.confirm(tr('删除这条合并申请记录？\n\n只会从记录中移除这条申请，不会删除或改动任何记忆条目（已批准的合并结果保持现状）；删除后无法恢复。', 'Remove this merge-request record?\n\nThis only removes the request from the history. It does not delete or change any memory (an approved merge stays in effect). This cannot be undone.'))) return;
        setBusy(true);
        try {
          const r = await rpc('proposals.delete', { id: p.id });
          flash(r && r.removed === false ? tr('该合并申请记录已不存在。', 'That merge-request record no longer exists.') : tr('合并申请记录已删除。', 'Merge-request record removed.'));
          await onChanged();
        } catch (err) { flash(raw((err && err.message) || String(err)), 'bad'); }
        finally { setBusy(false); }
      }
      return h('div', { className: 'tluo-mem-card tluo-mem-proposal tluo-mem-approval-card tluo-mem-approval-card-merge' },
        h('div', { className: 'tluo-mem-row' },
          h('div', { className: 'tluo-mem-item-head' },
            h('span', { className: 'tluo-mem-item-title' }, raw(tr('合并申请 · ', 'Merge request · ') + (p.keep ? (p.keep.summary || p.keep.id) : p.keepId))),
            h(Badges, { items: [[raw(tr('合并', 'Merge')), 'info'], [statusLabel, statusTone], participantBadge, [raw(tr('申请人 ', 'Requested by ') + (p.requestedBy || '—')), 'neutral']] })),
          h('span', { className: 'tluo-mem-mono tluo-mem-small tluo-mem-muted' }, raw(p.id))),
        h('div', { className: 'tluo-mem-meta-line' }, raw(tr('发起 ', 'Requested ') + fmtDate(p.createdAt) + (p.decidedAt ? tr(' · 决定 ', ' · decided ') + fmtDate(p.decidedAt) + ' · ' + (p.decidedBy || '—') : ''))),
        p.reason ? h('div', { className: 'tluo-mem-note' }, raw(tr('申请理由：', 'Reason: ') + p.reason)) : null,
        !p.applicable && pending ? h('div', { className: 'tluo-mem-warning-line' }, '当前不可直接批准：涉及的某条记忆已不再活跃、已不存在或范围不再一致。建议驳回，等待整理流程重新判断。') : null,
        h('div', { className: 'tluo-mem-proposal-cols' },
          h('div', { className: 'tluo-mem-proposal-col' },
            h('div', { className: 'tluo-mem-col-title' }, '保留条目'),
            h(MemoryBody, { m: p.keep, compact: true })),
          h('div', { className: 'tluo-mem-proposal-col' },
            h('div', { className: 'tluo-mem-col-title' }, tr('将被并入的条目（' + (p.merge || []).length + '）', 'Entries to merge (' + (p.merge || []).length + ')')),
            h('div', { className: 'tluo-mem-list-sm' }, (p.merge || []).map((m) => h(MemoryBody, { key: m.id, m, compact: true }))))),
        pending
          ? h('div', { className: 'tluo-mem-decision' },
              h('div', { className: 'tluo-mem-col-title' }, '你的合并决定'),
              h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '下面是整理流程建议的合并稿；你可以直接在批准前修改正文与摘要，最终写入的是你确认的版本。被并入条目的原文在批准前仍可在此卡和资料库中查看。'),
              h(Field, { label: '合并后的正文' },
                h('textarea', { className: 'tluo-mem-input tluo-mem-textarea', rows: 5, value: content, onChange: (e) => setContent(e.target.value), disabled: busy })),
              h('div', { className: 'tluo-mem-form-grid' },
                h(Field, { label: '合并后的摘要' }, h('input', { className: 'tluo-mem-input', value: summary, onChange: (e) => setSummary(e.target.value), disabled: busy })),
                h(Field, { label: '审批备注（会记录在申请上）' }, h('input', { className: 'tluo-mem-input', value: note, onChange: (e) => setNote(e.target.value), placeholder: '可选；驳回时建议写明原因', disabled: busy }))),
              h('div', { className: 'tluo-mem-actions tluo-mem-actions-end' },
                h(Btn, { tone: 'danger', onClick: reject, disabled: busy }, busy ? '处理中…' : '驳回申请'),
                h(Btn, { tone: 'primary', onClick: approve, disabled: busy || !p.applicable }, busy ? '处理中…' : '批准合并')))
          : h('div', { className: 'tluo-mem-decision' },
              h('div', { className: 'tluo-mem-col-title' }, p.status === 'approved' ? '批准的合并正文（保存在申请记录）' : '申请中的合并稿（未应用，保存在申请记录）'),
              p.summary ? h('div', { className: 'tluo-mem-small tluo-mem-muted' }, raw(tr('摘要：', 'Summary: ') + p.summary)) : null,
              p.content
                ? h('div', { className: 'tluo-mem-item-content tluo-mem-pre-wrap' }, raw(p.content))
                : h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '这条记录没有保存合并正文。'),
              h('div', { className: 'tluo-mem-note' },
                raw(tr('决定记录：', 'Decision: ') + (p.decidedBy || '—') + ' · ' + (p.decideNote || tr('（无备注）', '(no note)')) + (p.resultMemoryId ? tr(' · 保留条目 ', ' · kept entry ') + p.resultMemoryId : ''))),
              h('div', { className: 'tluo-mem-actions tluo-mem-actions-end' },
                h(Btn, { tone: 'danger', size: 'sm', onClick: removeRecord, disabled: busy }, busy ? '处理中…' : '删除记录'))),
        );
    }

    function ApprovalsTab({ refresh, flash, approvalFilter = 'all', setApprovalFilter }) {
      const filter = approvalFilter === 'merge' || approvalFilter === 'split' ? approvalFilter : 'all';
      const [merges, setMerges] = useState([]);
      const [splits, setSplits] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const load = useCallback(async () => {
        setLoading(true); setError('');
        const results = await Promise.allSettled([rpc('proposals.list'), rpc('splitProposals.list')]);
        const problems = [];
        if (results[0].status === 'fulfilled') setMerges(Array.isArray(results[0].value) ? results[0].value : []);
        else problems.push(tr('合并申请：', 'Merge requests: ') + ((results[0].reason && results[0].reason.message) || String(results[0].reason)));
        if (results[1].status === 'fulfilled') setSplits(Array.isArray(results[1].value) ? results[1].value : []);
        else problems.push(tr('拆分申请：', 'Split requests: ') + ((results[1].reason && results[1].reason.message) || String(results[1].reason)));
        setError(problems.join(' · '));
        setLoading(false);
      }, []);
      useEffect(() => { load(); }, [load]);
      async function changed() { await load(); refresh(); }
      const mergePending = merges.filter((p) => p.status === 'pending');
      const mergeHistory = merges.filter((p) => p.status !== 'pending');
      const splitPending = splits.filter((p) => p.status === 'pending');
      const splitHistory = splits.filter((p) => p.status !== 'pending');
      const byNewest = (field) => (a, b) => String(b.item[field] || b.item.createdAt || '').localeCompare(String(a.item[field] || a.item.createdAt || ''));
      const pendingEntries = [];
      if (filter !== 'split') pendingEntries.push(...mergePending.map((item) => ({ kind: 'merge', key: 'merge:' + item.id, item })));
      if (filter !== 'merge') pendingEntries.push(...splitPending.map((item) => ({ kind: 'split', key: 'split:' + item.id, item })));
      pendingEntries.sort(byNewest('createdAt'));
      const historyEntries = [];
      if (filter !== 'split') historyEntries.push(...mergeHistory.map((item) => ({ kind: 'merge', key: 'merge:' + item.id, item })));
      if (filter !== 'merge') historyEntries.push(...splitHistory.map((item) => ({ kind: 'split', key: 'split:' + item.id, item })));
      historyEntries.sort(byNewest('decidedAt'));
      const renderEntry = (entry) => entry.kind === 'merge'
        ? h(ProposalCard, { key: entry.key, p: entry.item, onChanged: changed, flash })
        : h(SplitCard, { key: entry.key, p: entry.item, onChanged: changed, flash });
      const filterButton = (kind, zh, en, count) => h('button', {
        type: 'button',
        className: 'tluo-mem-approval-filter' + (filter === kind ? ' tluo-mem-approval-filter-active' : ''),
        'aria-pressed': filter === kind ? 'true' : 'false',
        onClick: () => { if (typeof setApprovalFilter === 'function') setApprovalFilter(kind); },
      }, tr(zh, en) + ' · ' + count);
      const emptyText = filter === 'merge'
        ? tr('目前没有待审批的合并申请。系统整理可以自行合并纯衍生记忆；只有涉及人工记忆时才需要你在这里批准。', 'There are no merge requests awaiting approval. System tidying can merge purely system-derived memories on its own; only merges involving manual memories need your approval here.')
        : filter === 'split'
          ? tr('目前没有待审批的拆分申请。', 'There are no split requests awaiting approval.')
          : tr('目前没有待审批的申请。', 'There are no requests awaiting approval.');
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
          h('strong', null, tr('人工记忆的合并与拆分，由你决定。', 'Merging or splitting a manual memory is your decision.')),
          h('span', null, tr('整理 agent 遇到需要你决定的人工记忆合并或拆分时，会提交待审批申请，不会直接改写原文。本页统一列出两类申请：查看原条目与草稿后，你可以批准或驳回；批准合并只会把被并入条目逻辑标记为已合并，批准拆分则会原子地生成新条目，两者都不是永久删除。',
            'When the tidying assistant needs your decision to merge or split a manual memory, it submits a request instead of making the change. This page lists both kinds together: review the originals and drafts, then approve or reject. Approving a merge only marks the merged entries as merged; approving a split atomically creates the new entries. Neither permanently deletes text.'))),
        h('div', { className: 'tluo-mem-toolbar' },
          h('div', { className: 'tluo-mem-approval-filters', role: 'group', 'aria-label': tr('按申请类型筛选', 'Filter by request type') },
            filterButton('all', '全部', 'All', merges.length + splits.length),
            filterButton('merge', '合并', 'Merge', merges.length),
            filterButton('split', '拆分', 'Split', splits.length)),
          h('div', { className: 'tluo-mem-actions' },
            h('span', { className: 'tluo-mem-muted tluo-mem-small' }, loading
              ? tr('加载中…', 'Loading…')
              : tr('待审批 ' + pendingEntries.length + ' 条 · 历史 ' + historyEntries.length + ' 条', 'Pending: ' + pendingEntries.length + ' · History: ' + historyEntries.length)),
            h(Btn, { size: 'sm', onClick: load, disabled: loading }, tr('刷新', 'Refresh')))),
        error ? h(ErrorBox, { message: error, onRetry: load }) : null,
        loading && merges.length === 0 && splits.length === 0 ? h('div', { className: 'tluo-mem-muted' }, tr('正在加载申请…', 'Loading requests…')) : null,
        !loading && !error && pendingEntries.length === 0 ? h(Empty, null, emptyText) : null,
        pendingEntries.length > 0 ? h('div', { className: 'tluo-mem-stack tluo-mem-approval-pending' },
          pendingEntries.map(renderEntry)) : null,
        historyEntries.length > 0 ? h('div', { className: 'tluo-mem-stack-sm tluo-mem-approval-history' },
          h('h4', { className: 'tluo-mem-section-title' }, tr('历史决定', 'Past decisions')),
          historyEntries.map(renderEntry)) : null);
    }

    // ------------------------------------------------------------------ 拆分申请
    const SPLIT_STATUS = { pending: '待审批', approved: '已批准', rejected: '已驳回' };
    // Server decisions and stale checks are rendered from stable codes, never by
    // guessing the language of a backend diagnostic string.
    const SPLIT_REASON_TEXT = {
      'source-conflict': ['源记忆已被另一条拆分申请处理。', 'The source memory was already handled by another split request.'],
      'source-missing': ['源记忆已不存在。', 'The source memory no longer exists.'],
      'source-merged': ['源记忆已被合并或拆分。', 'The source memory has already been merged or split.'],
      'source-inactive': ['源记忆已归档或失效。', 'The source memory is archived or no longer valid.'],
      'source-not-owner': ['源记忆已不再是人工记忆。', 'The source memory is no longer a manual memory.'],
      'source-version-changed': ['源记忆在申请后被修改，拆分草稿已过期。', 'The source memory was changed after the request; the proposed split is out of date.'],
      'source-content-changed': ['源记忆的正文在申请后发生变化，拆分草稿已过期。', 'The source text changed after the request; the proposed split is out of date.'],
      'parts-invalid': ['拆分草稿不符合当前规则。', 'The proposed split parts no longer pass validation.'],
      'check-unavailable': ['暂时无法核对该申请是否仍可应用。', 'The request cannot be checked for applicability right now.'],
      'recovery-failed': ['拆分未能完成，系统已驳回这条申请；原记忆未被改动。', 'The split could not be completed. The system rejected this request; the source memory was not changed.'],
    };
    function splitStaleText(p) {
      if (p && p.staleCode) {
        const text = Object.prototype.hasOwnProperty.call(SPLIT_REASON_TEXT, p.staleCode) ? SPLIT_REASON_TEXT[p.staleCode] : null;
        return text ? tr(text[0], text[1]) : tr('原记忆在申请后发生了变化，请让整理流程重新申请。', 'The source memory changed after the request. Ask the tidying flow to submit a new request.');
      }
      // Older records have no code; their diagnostic is displayed verbatim.
      return p && p.staleReason ? p.staleReason : tr('原记忆在申请后发生了变化，请让整理流程重新申请。', 'The source memory changed after the request. Ask the tidying flow to submit a new request.');
    }
    function splitDecisionText(p) {
      if (p && p.decideCode) {
        const text = Object.prototype.hasOwnProperty.call(SPLIT_REASON_TEXT, p.decideCode) ? SPLIT_REASON_TEXT[p.decideCode] : null;
        return text ? tr(text[0], text[1]) : tr('系统已处理这条申请。', 'The system processed this request.');
      }
      // An owner's note is their own text; never translate or rewrite it.
      return (p && p.decideNote) || '';
    }

    function SplitCard({ p, onChanged, flash }) {
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const source = p.source || { id: p.sourceId, missing: true };
      const pending = p.status === 'pending';
      const statusLabel = T(SPLIT_STATUS[p.status] || p.status || '—');
      const tone = p.status === 'approved' ? 'good' : p.status === 'rejected' ? 'neutral' : 'warn';
      async function act(kind) {
        if (kind === 'approve') {
          const ok = window.confirm(tr('批准后将原记忆拆成 ' + (p.parts || []).length + ' 条独立记忆，原条目只保留为已拆分记录。\n\n此操作不会删除原文，但会改变召回内容。确定批准？', 'Approving replaces the recalled entry with ' + (p.parts || []).length + ' separate memories and keeps the original only as a split record.\n\nNo text is deleted, but recall will change. Approve?'));
          if (!ok) return;
        }
        if (kind === 'reject' && !window.confirm(tr('驳回这条拆分申请？原记忆不会改变。', 'Reject this split request? The original memory will stay unchanged.'))) return;
        if (kind === 'delete' && !window.confirm(tr('从历史中删除这条申请记录？不会恢复或删除原记忆。', 'Remove this request from history? This does not restore or delete the source memory.'))) return;
        setBusy(true); setError('');
        try {
          if (kind === 'approve') {
            const r = await rpc('splitProposals.approve', { id: p.id });
            flash(tr('拆分已批准，已生成 ' + ((r && r.created) || []).length + ' 条记忆。', 'Split approved: ' + ((r && r.created) || []).length + ' memories created.'));
          } else if (kind === 'reject') {
            await rpc('splitProposals.reject', { id: p.id });
            flash(T('拆分申请已驳回。'));
          } else {
            await rpc('splitProposals.delete', { id: p.id });
            flash(T('申请记录已移入历史。'));
          }
          await onChanged();
        } catch (err) { setError((err && err.message) || String(err)); }
        finally { setBusy(false); }
      }
      return h(Card, { className: 'tluo-mem-approval-card tluo-mem-approval-card-split', title: raw(tr('拆分申请 · ', 'Split request · ') + (source.missing ? p.sourceId : (source.summary || source.id))),
        sub: pending ? tr('只拆原来由你人工写下的这一条，不会自动改写正文。', 'Only the original manual memory is split; its text is not rewritten automatically.') : undefined,
        actions: h(Badges, { items: [[raw(tr('拆分', 'Split')), 'info'], [statusLabel, tone], p.systemDecided ? T('系统申请') : T('owner 申请'), [fmtDate(p.createdAt), 'neutral']] }) },
        h('div', { className: 'tluo-mem-muted tluo-mem-small' }, raw(tr('由 ', 'From ') + p.sourceId + (p.requestedBy ? ' · ' + tr('申请人 ', 'requested by ') + p.requestedBy : ''))),
        source.missing ? h('div', { className: 'tluo-mem-errorbox' }, tr('原记忆已不存在或不可读取；这条申请不能再应用。', 'The source memory is missing or unreadable; this request can no longer be applied.')) : null,
        !pending && (p.decideNote || p.decideCode) ? h('div', { className: 'tluo-mem-note' }, raw(tr('决定备注：', 'Decision note: ') + splitDecisionText(p))) : null,
        pending && !p.applicable ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' }, h('strong', null, T('这条申请已过期，不能直接应用')), h('span', null, raw(splitStaleText(p)))) : null,
        source.missing ? null : h('div', { className: 'tluo-mem-proposal-col' },
          h('div', { className: 'tluo-mem-col-title' }, tr('原记忆（版本 ' + (source.version || p.sourceVersion || 1) + '）', 'Source memory (version ' + (source.version || p.sourceVersion || 1) + ')')),
          h('div', { className: 'tluo-mem-body-text' }, raw(source.content || tr('（空）', '(empty)'))),
        ((p.parts || []).length ? h('div', { className: 'tluo-mem-stack-sm' },
          h('div', { className: 'tluo-mem-col-title' }, tr('批准后拆成 ' + p.parts.length + ' 条', 'Will become ' + p.parts.length + (p.parts.length === 1 ? ' memory' : ' memories'))),
          h('div', { className: 'tluo-mem-owner-grid' }, p.parts.map((part, i) => h('div', { className: 'tluo-mem-proposal-col', key: i },
            h('div', { className: 'tluo-mem-col-title' }, tr('第 ' + (i + 1) + ' 条', 'Part ' + (i + 1))),
            h('div', { className: 'tluo-mem-body-text' }, raw(part.content || T('（空）'))),
            part.summary ? h('div', { className: 'tluo-mem-small tluo-mem-muted' }, raw(tr('摘要：', 'Summary: ') + part.summary)) : null,
            h('div', { className: 'tluo-mem-small tluo-mem-muted' }, raw(tr('归属：', 'Scope: ') + (part.domain || '—') + ' / ' + (part.domainKey || '—')))))) ) : null)),
        error ? h(ErrorBox, { message: error }) : null,
        h('div', { className: 'tluo-mem-actions' },
          pending ? h('button', { type: 'button', className: 'tluo-mem-btn tluo-mem-btn-primary', disabled: busy || !p.applicable, onClick: () => act('approve') }, busy ? T('处理中…') : T('批准并拆分')) : null,
          pending ? h('button', { type: 'button', className: 'tluo-mem-btn tluo-mem-btn-ghost', disabled: busy, onClick: () => act('reject') }, T('驳回')) : null,
          !pending ? h('button', { type: 'button', className: 'tluo-mem-btn tluo-mem-btn-ghost', disabled: busy, onClick: () => act('delete') }, T('删除记录')) : null));
    }

    // ------------------------------------------------------------------ 反馈观察
    function FeedbackTab({ data }) {
      const fb = data.feedback || { total: 0, byKind: {}, judgedCount: 0, scoredJudgedCount: 0, scoredJudged: [], recentJudged: [] };
      const byKind = fb.byKind || {};
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
          h('strong', null, '反馈与 judged 是观察数据，不是“真实使用率”的校准结论。'),
          h('span', null, 'agent 在整理时只能通过 idle 提示词看到最近对话与使用事实，并由模型决定是否记录反馈；judged 含未打分的“判断不了”，先作为观察点记录，只有带分数的才参与后续观察折算，不据此改判据或 salience 折算。')),
        h('div', { className: 'tluo-mem-grid' },
          h(Stat, { label: '反馈事件总数', value: fb.total ?? 0, hint: '包含程序记的 exposed / read / picked 与模型 judged' }),
          h(Stat, { label: 'judged 事件', value: fb.judgedCount ?? 0, hint: '由 idle 整理 agent 写入的“有没有帮助”判断' }),
          h(Stat, { label: '已打分的 judged', value: fb.scoredJudgedCount ?? 0, hint: 'score 为非空 0–1；其余是“判断不了”的未知值', tone: 'info' })),
        h(Card, { title: '按类别计数', sub: 'kind / source；程序信号来自真实工具或注入回调。' },
          Object.keys(byKind).length === 0 ? h(Empty) : h('div', { className: 'tluo-mem-chips' }, Object.entries(byKind).map(([k, n]) => h(Chip, { key: k, tone: 'neutral' }, k + ' · ' + n)))),
        h(Card, { title: '已打分 judged', sub: '最多显示最近 20 条；只有这里带 score 的反馈参与后续观察折算。' },
          (fb.scoredJudged || []).length === 0 ? h(Empty, null, '还没有带分数的 judged 反馈。') : h('div', { className: 'tluo-mem-list-sm' }, fb.scoredJudged.map((r, i) => h('div', { className: 'tluo-mem-list-item', key: i },
            h('div', { className: 'tluo-mem-row' },
              h('span', { className: 'tluo-mem-mono tluo-mem-small' }, raw(r.memoryId)),
              h(Badges, { items: [['score ' + r.score, r.score >= 0.6 ? 'good' : 'warn'], [fmtDate(r.createdAt), 'neutral']] })),
            r.note ? h('div', { className: 'tluo-mem-small tluo-mem-muted' }, raw(tr('说明：', 'Note: ') + r.note)) : null)))),
        h(Card, { title: '最近 judged（含未打分）', sub: '最多 12 条；未知分数在记录中为 null。' },
          (fb.recentJudged || []).length === 0 ? h(Empty) : h('div', { className: 'tluo-mem-list-sm' }, fb.recentJudged.map((r, i) => h('div', { className: 'tluo-mem-list-item', key: i },
            h('div', { className: 'tluo-mem-row' },
              h('span', { className: 'tluo-mem-mono tluo-mem-small' }, raw(r.memoryId)),
              h(Badges, { items: [[r.score === null ? '未知' : 'score ' + r.score, r.score === null ? 'neutral' : 'warn'], [fmtDate(r.createdAt), 'neutral']] })),
            r.note ? h('div', { className: 'tluo-mem-small tluo-mem-muted' }, raw(r.note)) : null)))));
    }

    // ------------------------------------------------------------------ 整理运行
    function RunsTab({ data, refresh, flash, runsRevision }) {
      const [runs, setRuns] = useState(data.recentRuns || []);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const [rowBusy, setRowBusy] = useState('');
      const [scope, setScope] = useState('workspace');
      const [cwd, setCwd] = useState((data.workspaces && data.workspaces[0] && data.workspaces[0].path) || '');
      const [sessionId, setSessionId] = useState('');
      const [lastTrigger, setLastTrigger] = useState(null);
      const workspaces = data.workspaces || [];
      const s2 = data.s2 || {};
      const state = s2.state || {};
      const paused = !!(state.usageGuard && state.usageGuard.paused);
      // running 是布尔值；snapshot 是各角色槽位的明细（空闲时也存在），二者分开消费。
      const running = s2.running === true;
      const snapshot = s2.snapshot ?? null;
      const load = useCallback(async () => {
        setLoading(true); setError('');
        try {
          const rows = await rpc('runs.list', { limit: 50 });
          setRuns(Array.isArray(rows) ? rows : []);
          return rows;
        }
        catch (err) { setError((err && err.message) || String(err)); return null; }
        finally { setLoading(false); }
      }, []);
      useEffect(() => { load(); }, [load, runsRevision]);
      useEffect(() => { if (data.recentRuns && runs.length === 0) setRuns(data.recentRuns); }, [data.recentRuns]);
      async function start() {
        const pausedNotice = paused
          ? tr(
            '记忆模型调用因折算用量明显高于事前预期而暂停中。\n\n继续本次整理会先接受当前原始与折算实际用量为新的事前预期基线、解除暂停，然后提交本次整理。\n如果自动触发已开启，解除暂停后自动整理也会恢复；本操作不会改动自动触发开关。\n\n',
            'Memory calls are paused because equivalent usage is well above the forecast.\n\nContinuing this tidying accepts the current raw and equivalent usage as the new forecast baseline, lifts the pause, and submits this run. If auto-triggering is on, it resumes after the pause is lifted. This does not change the auto-trigger switches.\n\n')
          : '';
        const scopeText = scope === 'workspace'
          ? tr('工作区 · ', 'Workspace · ') + cwd
          : scope === 'session' ? tr('会话 · ', 'Session · ') + sessionId : tr('全库（可能较久）', 'Entire library (may take a while)');
        if (!window.confirm(pausedNotice
          + tr('将立即调用模型执行整理任务，可能产生模型调用费用并持续一段时间。\n\n当前范围：', 'This will call the model to tidy memory now. It may take a while and incur model usage charges.\n\nScope: ')
          + scopeText + tr('\n\n确定提交？', '\n\nSubmit?'))) return;
        setBusy(true); setError('');
        try {
          const r = await rpc('run.start', { scope, sessionId: sessionId.trim(), cwd: cwd.trim() });
          setLastTrigger(r);
          if (r && r.accepted === false) {
            const reason = r.detail || r.status || tr('未受理', 'not accepted');
            setError(tr('未提交整理：', 'Tidying was not submitted: ') + reason);
            flash(tr('未提交整理：', 'Tidying was not submitted: ') + reason, 'bad');
          } else {
            flash(tr('整理请求已提交：', 'Tidying request submitted: ') + (r && (r.status || (r.accepted ? 'accepted' : 'queued')) || tr('已受理', 'accepted')));
          }
          refresh();
          setTimeout(() => { load(); refresh(); }, 1200);
        } catch (err) { setError((err && err.message) || String(err)); flash(raw((err && err.message) || String(err)), 'bad'); }
        finally { setBusy(false); }
      }
      const guardInfo = state.usageGuard && typeof state.usageGuard === 'object' ? state.usageGuard : null;
      function rowKey(id, kind) { return String(id) + ':' + kind; }
      // B4：每条中断运行的两个步骤严格分开——「确认花费」(usage.ack) 与「继续运行」(run.resume) 互不触发。
      async function resumeRun(r) {
        if (rowBusy) return;
        setRowBusy(rowKey(r.id, 'resume')); setError('');
        try {
          const res = await rpc('run.resume', { runId: r.id });
          if (!res || res.accepted === false) {
            flash(raw(tr('无法继续该运行：', 'Could not resume this run: ') + runRejectText(res)), 'bad');
          } else {
            flash(raw(tr('继续运行已受理：服务端会排队执行该运行，并不代表已经完成。', 'Resume accepted: the server will queue this run; it is not finished yet.')));
          }
          await load(); refresh();
        } catch (err) {
          const msg = (err && err.message) || String(err);
          setError(msg); flash(raw(msg), 'bad');
        } finally { setRowBusy(''); }
      }
      async function confirmUsageForRun(r) {
        if (rowBusy) return;
        const reason = guardInfo ? usageGuardReason(guardInfo) : '';
        const ok = window.confirm(tr(
          '确认本次异常花费并恢复记忆模型调用？\n\n这会接受当前实际用量为新的预期基线，并解除全局护栏暂停；若自动触发已开启，自动整理也会恢复。\n\n注意：这不是继续运行。确认成功后，仍需点击该运行记录的「继续运行」才会续跑。'
            + (reason ? '\n\n护栏原因：' + reason : ''),
          'Confirm this unusual usage and resume memory model calls?\n\nThis accepts the current actual usage as the new forecast baseline and lifts the global usage-guard pause; auto-tidying also resumes if it is enabled.\n\nNote: this does not resume the run. After confirming, you still need to click "Resume run" on this run to continue it.'
            + (reason ? '\n\nGuard reason: ' + reason : '')));
        if (!ok) return;
        setRowBusy(rowKey(r.id, 'ack')); setError('');
        try {
          await rpc('usage.ack', {});
          flash(raw(tr('已确认本次花费并解除护栏暂停；请点击该运行的「继续运行」来续跑（确认花费不会自动续跑）。', 'Usage confirmed and the guard pause lifted; click "Resume run" on this run to continue (confirming usage does not resume it).')));
          const rows = await load();
          const fresh = Array.isArray(rows) ? rows.find((x) => x && x.id === r.id) : null;
          if (fresh && fresh.status === 'interrupted' && fresh.canResume !== true) {
            const why = runBlockedReasonText(fresh);
            flash(raw(tr('已确认花费，但该运行仍不能继续：', 'Usage confirmed, but this run still cannot continue: ') + (why || tr('原因未知', 'reason unknown'))), 'bad');
          }
          refresh();
        } catch (err) {
          flash(raw(tr('恢复调用失败：', 'Could not resume memory calls: ') + ((err && err.message) || String(err))), 'bad');
        } finally { setRowBusy(''); }
      }
      async function recheckRun(r) {
        if (rowBusy) return;
        setRowBusy(rowKey(r.id, 'recheck')); setError('');
        try {
          const res = await rpc('run.recheck', { runId: r.id });
          if (!res || res.accepted === false) {
            flash(raw(tr('重新核对失败：', 'Recheck failed: ') + runRejectText(res)), 'bad');
          } else {
            const review = res.review && typeof res.review === 'object' ? res.review : null;
            const remaining = review ? Math.max(0, Math.floor(Number(review.remaining) || 0)) : 0;
            if (remaining > 0) {
              flash(raw(tr('核对完成，但仍有 ' + remaining + ' 个写操作结果不确定，仍需人工核对。', 'Recheck finished, but ' + remaining + (remaining === 1 ? ' write result is' : ' write results are') + ' still uncertain and still need review.')), 'bad');
            } else {
              flash(raw(tr('核对完成；若没有其他阻断，现在可以继续运行该记录。', 'Recheck finished; if nothing else blocks it, you can now resume this run.')));
            }
          }
          await load(); refresh();
        } catch (err) {
          const msg = (err && err.message) || String(err);
          setError(msg); flash(raw(msg), 'bad');
        } finally { setRowBusy(''); }
      }
      async function abandonRun(r) {
        if (rowBusy) return;
        const ok = window.confirm(tr(
          '放弃本次运行？\n\n该运行会被标记为失败，未完成的工作不会继续；之后将无法再继续、核对或恢复它。此操作不可恢复。',
          'Abandon this run?\n\nThis run will be marked as failed and its unfinished work will not continue; it can no longer be resumed, rechecked, or recovered. This cannot be undone.'));
        if (!ok) return;
        setRowBusy(rowKey(r.id, 'abandon')); setError('');
        try {
          const res = await rpc('run.abandon', { runId: r.id });
          if (!res || res.accepted === false) {
            flash(raw(tr('无法放弃该运行：', 'Could not abandon this run: ') + runRejectText(res)), 'bad');
          } else {
            flash(raw(tr('已放弃本次运行；它不会再被继续或恢复。', 'Run abandoned; it will not be continued or recovered.')));
          }
          await load(); refresh();
        } catch (err) {
          const msg = (err && err.message) || String(err);
          setError(msg); flash(raw(msg), 'bad');
        } finally { setRowBusy(''); }
      }
      function renderRunRow(r) {
        const resume = r.resume && typeof r.resume === 'object' ? r.resume : null;
        const blockedBy = resume && (resume.blockedBy === 'usage-guard' || resume.blockedBy === 'needs-review')
          ? resume.blockedBy
          : (r.reviewable === true ? 'needs-review' : (r.guardBlocked === true ? 'usage-guard' : null));
        const interrupted = r.status === 'interrupted';
        const attempts = resume && Number(resume.attempts) > 0 ? Math.floor(Number(resume.attempts)) : 0;
        const originText = r.origin === 'auto' ? tr('自动触发', 'Auto') : (r.origin === 'owner' ? tr('owner 手动', 'Owner manual') : '');
        const attemptText = attempts > 0 ? tr('第 ' + attempts + ' 次尝试', 'Attempt ' + attempts) : '';
        const headParts = [attemptText, originText, resume ? runStopReasonText(resume.stopReason) : ''].filter(Boolean);
        const completionPending = !!(resume && resume.completionPending === true);
        const canResume = interrupted && r.canResume === true && blockedBy === null;
        const showGuard = interrupted && blockedBy === 'usage-guard';
        const showReview = interrupted && (blockedBy === 'needs-review' || r.reviewable === true);
        const showAbandon = interrupted && r.abandonable !== false;
        const showStuck = interrupted && !canResume && !showGuard && !showReview;
        const pending = resume && Array.isArray(resume.pendingIntents) ? resume.pendingIntents : [];
        const reviewCount = resume && Number(resume.reviewCount) > 0 ? Math.floor(Number(resume.reviewCount)) : pending.length;
        const pendingText = pending.length > 0
          ? tr('待核对写操作（共 ' + Math.max(reviewCount, pending.length) + ' 项，显示 ' + pending.length + ' 项）：', 'Pending writes needing review (' + Math.max(reviewCount, pending.length) + ' total, showing ' + pending.length + '): ')
            + pending.map((it) => {
              const tool = it && typeof it.tool === 'string' && it.tool ? it.tool : tr('未知工具', 'unknown tool');
              const at = it && Number(it.at) > 0 ? ' · ' + fmtDate(it.at) : '';
              return tool + at;
            }).join(tr('；', '; '))
          : '';
        const busyNow = !!rowBusy;
        const badgeItems = [
          [T(RUN_STATUS[r.status] || r.status || '—'), r.status === 'completed' ? 'good' : r.status === 'failed' ? 'bad' : (r.status === 'running' || r.status === 'interrupted') ? 'warn' : 'neutral'],
          [T(ROLE_LABEL[r.role] || r.role || '—'), 'info'],
        ];
        if (attempts > 0) badgeItems.push([attemptText, 'neutral']);
        if (originText) badgeItems.push([originText, 'neutral']);
        const showActions = canResume || showAbandon;
        return h('div', { className: 'tluo-mem-run-row', key: r.id },
          h('div', { className: 'tluo-mem-row' },
            h('span', { className: 'tluo-mem-mono tluo-mem-small' }, raw(r.id || '—')),
            h(Badges, { items: badgeItems })),
          h('div', { className: 'tluo-mem-small' },
            raw(fmtDate(r.startedAt) + (r.endedAt ? tr(' · 用时 ', ' · duration ') + fmtDuration(r.endedAt - r.startedAt) : '') + tr(' · 改动 ', ' · changes ') + (r.changes ?? 0) + tr(' · 发现 ', ' · findings ') + (r.findings ?? 0) + (r.scan ? tr(' · 扫描 ', ' · scanned ') + r.scan.scanned + (r.scan.error ? tr('（错误：', ' (error: ') + r.scan.error + tr('）', ')') : '') : '') + (r.side?.tidy?.failedBatches ? tr(' · 整理失败 ', ' · tidy failures: ') + r.side.tidy.failedBatches + tr(' 批（', ' batches (') + (r.side.tidy.error || tr('未知错误', 'unknown error')) + tr('）', ')') : ''))),
          resume && headParts.length ? h('div', { className: 'tluo-mem-small' }, raw(tr('恢复信息：', 'Recovery: ') + headParts.join(' · '))) : null,
          completionPending
            ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, tr('上次运行的收尾上报尚未应用，服务端会补应用。', 'The previous run’s completion report has not been applied yet; the server will apply it.'))
            : null,
          r.usage ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, raw(tr('用量：', 'Usage: ') + usageLine(r.usage) + (r.usage.byKind && Object.keys(r.usage.byKind).length ? tr('。环节：', '. Steps: ') + kindLine(r.usage.byKind) : ''))) : null,
          r.detail ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, raw(r.detail)) : null,
          showGuard
            ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' },
                h('div', null, tr('护栏暂停，请先确认本次花费', 'Usage guard paused; confirm this usage first')),
                h('div', { className: 'tluo-mem-actions' },
                  h(Btn, { size: 'sm', onClick: () => { confirmUsageForRun(r); }, disabled: busyNow }, tr('确认花费', 'Confirm usage')),
                  h('span', { className: 'tluo-mem-muted tluo-mem-small' }, tr('确认成功后这里会出现「继续运行」按钮；确认花费本身不会续跑。', 'After confirming, a "Resume run" button appears here; confirming usage never resumes the run by itself.'))))
            : null,
          showReview
            ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' },
                h('div', null, tr('需要人工核对：上次写操作结果不确定', 'Manual review needed: the previous write result is uncertain')),
                pendingText ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, raw(pendingText)) : null,
                h('div', { className: 'tluo-mem-actions' },
                  h(Btn, { size: 'sm', onClick: () => { recheckRun(r); }, disabled: busyNow }, tr('重新核对', 'Recheck')),
                  h('span', { className: 'tluo-mem-muted tluo-mem-small' }, tr('由服务端核对这些写操作的真实结果；不会强行重试，也不会假定未生效。', 'The server checks what these writes actually did; nothing is force-retried and nothing is assumed not to have happened.'))))
            : null,
          showStuck
            ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, tr('该中断运行当前不能继续：恢复信息不完整或尚未达到续跑条件。', 'This interrupted run cannot be continued right now: recovery metadata is incomplete or resume conditions are not met.'))
            : null,
          showActions
            ? h('div', { className: 'tluo-mem-actions' },
                canResume ? h(Btn, { size: 'sm', tone: 'primary', onClick: () => { resumeRun(r); }, disabled: busyNow }, tr('继续运行', 'Resume run')) : null,
                showAbandon ? h(Btn, { size: 'sm', tone: 'danger', onClick: () => { abandonRun(r); }, disabled: busyNow }, tr('放弃本次运行', 'Abandon run')) : null)
            : null);
      }
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner ' + (s2.autoTriggers ? 'tluo-mem-banner-info' : 'tluo-mem-banner-warn') },
          h('strong', null, s2.enabled ? tr('S2 主流程整理 · 自动触发' + (s2.autoTriggers ? '已开启' : '未开启'), 'S2 main tidying · auto-triggering ' + (s2.autoTriggers ? 'on' : 'off')) : T('S2 主流程整理已关闭')),
          h('span', null, tr('自动触发开启后，会话整理按会话节奏运行、工作区整理在候选积压达到阈值时运行，全库整理每 ' + fmtInterval(data.config.s2FullScanIntervalMs) + ' 执行一次；它们都会真正调用模型。请确认本插件已配置可用的辅助模型与额度，且在你不用的时段也预期会发生调用。', 'When auto-triggering is on, session tidying follows the session rhythm, workspace tidying runs when the candidate backlog reaches its threshold, and library-wide tidying runs every ' + fmtInterval(data.config.s2FullScanIntervalMs) + '. All of them make real model calls. Please make sure this plugin has a usable helper model and sufficient quota, and that calls are expected even when you are not using it.'))),
        h('div', { className: 'tluo-mem-grid' },
          h(Stat, { label: '运行中', value: running ? '有' : '无', hint: running ? '详情见下方快照' : '当前没有整理占用', tone: running ? 'warn' : 'good' }),
          h(Stat, { label: '上次全库检查', value: fmtAgo(state.lastFullScanAt), hint: fmtDate(state.lastFullScanAt) }),
          h(Stat, { label: '上次工作区检查', value: fmtAgo(state.lastBacklogScanAt), hint: fmtDate(state.lastBacklogScanAt) }),
          h(Stat, { label: '上次会话检查', value: fmtAgo(state.lastIdleScanAt), hint: fmtDate(state.lastIdleScanAt) })),
        state.lastCollectError ? h('div', { className: 'tluo-mem-errorbox' }, raw(tr('最近一次采集错误：', 'Latest collection error: ') + state.lastCollectError)) : null,
        h(Card, { title: '当前运行快照', sub: running ? '每次刷新从宿主实时拉取；运行中的 agent 可能持续数分钟。' : '每次刷新从宿主实时拉取；当前没有运行中的整理任务，下面仍显示各整理任务槽位的空闲/排队明细。' },
          snapshot
            ? h('pre', { className: 'tluo-mem-pre' }, JSON.stringify(snapshot, null, 2))
            : h('div', { className: 'tluo-mem-muted' }, '当前进程没有运行快照。')),
        h(Card, { title: '手动触发整理', sub: s2.enabled ? (paused ? '用量异常暂停中，但 owner 仍可从这里明确确认后继续本次整理。' : '手动入口不依赖 s2AutoTriggers；仅在你点击并确认后调用。owner 请求优先级高于自动任务，但不会打断正在执行的整理轮。') : 'S2 已关闭，无法触发。' },
          !data.maintenanceAvailable || !s2.enabled
            ? h('div', { className: 'tluo-mem-muted' }, '维护接口不可用或 S2 未启用。')
            : h('div', { className: 'tluo-mem-stack-sm' },
                paused ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn', role: 'status' },
                  h('strong', null, '花费异常暂停中，仍可从本页手动继续'),
                  h('span', null, '点击下方按钮并确认，会把当前实际用量接受为新基线并解除暂停，然后提交本次整理。若自动触发已开启，它也会恢复；本操作不会改动自动触发开关。')) : null,
                h('div', { className: 'tluo-mem-form-grid' },
                  h(Field, { label: '范围' },
                    h('select', { className: 'tluo-mem-input', value: scope, onChange: (e) => { setScope(e.target.value); }, disabled: busy },
                      h('option', { value: 'workspace' }, '指定工作区（工作区整理只处理该工作区）'),
                      h('option', { value: 'session' }, '指定会话（会话整理只处理该会话）'),
                      h('option', { value: 'all' }, '全库（全库整理：跨会话整理、合并建议、关键词整理与归档）'))),
                  scope === 'workspace'
                    ? h(Field, { label: '工作区路径（精确匹配）', hint: '仅列出当前打开的工作区；可手动修改。' },
                        h('input', { className: 'tluo-mem-input', list: 'tluo-mem-runs-workspaces', value: cwd, onChange: (e) => setCwd(e.target.value), disabled: busy }),
                        h('datalist', { id: 'tluo-mem-runs-workspaces' }, workspaces.map((w) => h('option', { key: w.path, value: w.path }, raw(w.name || w.path)))))
                    : scope === 'session'
                      ? h(Field, { label: '会话 ID', hint: '需为真实主会话的 session id（不含本插件的整理任务会话）。' },
                          h('input', { className: 'tluo-mem-input', value: sessionId, onChange: (e) => setSessionId(e.target.value), placeholder: 'session-…', disabled: busy }))
                      : h('div', { className: 'tluo-mem-muted tluo-mem-small tluo-mem-self-center' }, '全库整理会按游标分页观察所有打开的会话，耗时和调用量最大。')),
                h('div', { className: 'tluo-mem-actions tluo-mem-actions-end' },
                  h(Btn, { tone: 'primary', onClick: start, disabled: busy || (scope === 'workspace' && !cwd.trim()) || (scope === 'session' && !sessionId.trim()) }, busy ? '提交中…' : paused ? '核对花费并继续整理…' : '开始整理…')),
                lastTrigger ? h('div', { className: 'tluo-mem-note' }, raw(tr('最近一次手动请求回执：', 'Latest manual request receipt: ') + JSON.stringify(lastTrigger))) : null)),
        error ? h(ErrorBox, { message: error, onRetry: () => { load(); refresh(); } }) : null,
        h(Card, { title: '最近整理运行（最多 50 条）', sub: '只展示元数据，不展示 prompt 或模型输出原文。',
          actions: h(Btn, { size: 'sm', onClick: () => { load(); refresh(); }, disabled: loading }, loading ? '加载中…' : '刷新') },
          runs.length === 0 ? h(Empty) : h('div', { className: 'tluo-mem-list-sm' }, runs.map((r) => renderRunRow(r)))));
    }

    // ------------------------------------------------------------------ 遗忘清理
    function ForgetTab({ data, refresh, flash }) {
      const [log, setLog] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const forget = data.forget || {};
      const preview = forget.preview || { count: 0, ids: [], retentionDays: forget.retentionDays ?? 30 };
      const timer = forget.timer;
      const load = useCallback(async () => {
        setLoading(true); setError('');
        try { setLog(await rpc('forget.log', { limit: 100 })); }
        catch (err) { setError((err && err.message) || String(err)); }
        finally { setLoading(false); }
      }, []);
      useEffect(() => { load(); }, [load]);
      async function sweep() {
        if (!window.confirm(tr('立即物理删除所有当前符合自动清理条件的已退场系统记忆？\n\n保留期：' + preview.retentionDays + ' 天\n当前符合：' + preview.count + ' 条\n\n这些记忆不会进入回收站，无法恢复；人工记忆不在自动清理范围内。', 'Permanently delete every retired system memory that currently qualifies for automatic cleanup?\n\nRetention: ' + preview.retentionDays + ' days\nCurrently eligible: ' + preview.count + '\n\nThese memories do not go to a recycle bin and cannot be restored. Manual memories are never included in automatic cleanup.'))) return;
        setBusy(true); setError('');
        try {
          const r = await rpc('forget.sweep');
          flash(tr('自动清理完成：本次删除 ' + (r.forgotten ?? 0) + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条' : '') + '。', 'Automatic cleanup finished: deleted ' + (r.forgotten ?? 0) + ' memories' + (r.skipped ? '; skipped ' + r.skipped : '') + '.'));
          await load(); refresh();
        } catch (err) { setError((err && err.message) || String(err)); flash(raw((err && err.message) || String(err)), 'bad'); }
        finally { setBusy(false); }
      }
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
          h('strong', null, '物理遗忘是克制、不可逆的最终清理。'),
          h('span', null, tr('自动清理只处理同时满足以下条件的记忆：origin = derived（系统提炼）、未归档、已退场（已失效 / 已过时 / 已并入）且距最后更新满 ' + (forget.retentionDays ?? 30) + ' 天。人工录入的 origin = owner 记忆不会被自动删除；要删除人工记忆请到「人工记忆」显式永久删除。', 'Automatic cleanup removes only memories that meet all of these conditions: origin = derived (system-extracted), not archived, retired (invalid / stale / merged), and at least ' + (forget.retentionDays ?? 30) + ' days past their last update. Manual memories with origin = owner are never deleted automatically; to delete a manual memory, permanently delete it explicitly under Memories.'))),
        h('div', { className: 'tluo-mem-grid' },
          h(Stat, { label: '保留期', value: (forget.retentionDays ?? 30) + tr(' 天', ' days'), hint: '按最后更新时间计' }),
          h(Stat, { label: '当前到期可清理', value: preview.count ?? 0, hint: '仅在点击“立即检查”或定时器/整理收尾时真正删除', tone: (preview.count || 0) > 0 ? 'warn' : 'good' }),
          h(Stat, { label: '每日定时器', value: !timer ? '无状态' : (timer.enabled === false ? '已关闭' : (timer.running ? '执行中' : (timer.scheduled ? '已排程' : '未排程'))), hint: timer ? tr('间隔 ' + fmtInterval(timer.intervalMs) + ' · 首次延迟 ' + fmtDuration(timer.initialDelayMs), 'Every ' + fmtInterval(timer.intervalMs) + ' · first run in ' + fmtDuration(timer.initialDelayMs)) : '当前进程未注册定时器', tone: timer && timer.scheduled ? 'good' : 'warn' }),
          h(Stat, { label: '上次检查', value: timer && (timer.lastSweepAt || timer.lastAttemptAt) ? fmtAgo(timer.lastSweepAt || timer.lastAttemptAt) : '尚未', hint: timer ? fmtDate(timer.lastSweepAt || timer.lastAttemptAt) + tr(' · 已执行 ' + (timer.sweeps ?? 0) + ' 次', ' · ' + (timer.sweeps ?? 0) + (timer.sweeps === 1 ? ' run' : ' runs')) : '—' }),
          h(Stat, { label: '上次删除', value: timer ? (timer.lastForgotten ?? '—') : '—', hint: timer && timer.lastEligible !== null && timer.lastEligible !== undefined ? tr('上次符合 ' + timer.lastEligible + ' 条', 'Last eligible: ' + timer.lastEligible) : '无记录' }),
          h(Stat, { label: '删除记录数', value: forget.logCount ?? log.length, hint: '无正文墓碑，只存元数据与清理计数' })),
        timer && timer.lastError ? h('div', { className: 'tluo-mem-errorbox' }, tr('定时器上次错误：', 'Latest timer error: ') + timer.lastError) : null,
        h(Card, { title: '立即检查并清理（owner 手动）', sub: '与你手动删除单条不同：这里只触发与每日定时器相同的自动资格判断，最多删除符合保留期的已退场 derived 记忆。' },
          h('div', { className: 'tluo-mem-actions' },
            h(Btn, { onClick: () => { load(); refresh(); }, disabled: busy || loading }, '刷新预览'),
            h(Btn, { tone: 'danger', onClick: sweep, disabled: busy }, busy ? '清理中…' : '立即检查并清理'))),
        (preview.ids && preview.ids.length > 0)
          ? h(Card, { title: tr('当前符合条件的记忆 ID（' + preview.ids.length + '）', 'Memory IDs currently eligible (' + preview.ids.length + ')'), sub: '尚未删除；你可以先查看是否应该保留。' },
              h('div', { className: 'tluo-mem-chips' }, preview.ids.map((id) => h(Chip, { key: id, tone: 'warn' }, raw(id)))))
          : null,
        error ? h(ErrorBox, { message: error, onRetry: load }) : null,
        h(Card, { title: '删除记录（最近 100 条）', sub: '墓碑永久保存，只含 memoryId、方式、原因、来源与清理计数；不保存记忆正文或摘要。',
          actions: h(Btn, { size: 'sm', onClick: load, disabled: loading }, loading ? '加载中…' : '刷新') },
          log.length === 0 ? h(Empty, null, '还没有任何删除记录。') : h('div', { className: 'tluo-mem-list-sm' }, log.map((r) => h('div', { className: 'tluo-mem-run-row', key: r.id },
            h('div', { className: 'tluo-mem-row' },
              h('span', { className: 'tluo-mem-mono tluo-mem-small' }, raw(r.memoryId || r.id)),
              h(Badges, { items: [[r.mode === 'auto' ? '自动清理' : 'owner 显式删除', r.mode === 'auto' ? 'warn' : 'bad'], [r.origin === 'owner' ? '人工' : '系统衍生', r.origin === 'owner' ? 'info' : 'neutral'], [fmtDate(r.deletedAt), 'neutral']] })),
            h('div', { className: 'tluo-mem-small' }, raw(tr('原因：', 'Reason: ') + T(r.reason || '—') + tr(' · 删除记录 ', ' · deletion record ') + r.id)),
            h('div', { className: 'tluo-mem-muted tluo-mem-small' }, raw(tr('清理计数：', 'Cleanup counts: ') + (r.cleaned ? Object.entries(r.cleaned).filter(([, n]) => n).map(([k, n]) => k + '=' + n).join(' · ') || T('无关联数据') : '—'))))))));
    }

    // ------------------------------------------------------------------ 配置
    function configRangeText(f) {
      if (f.type === 'number' && (Number.isFinite(f.min) || Number.isFinite(f.max))) {
        const lo = Number.isFinite(f.min) ? Number(f.min).toLocaleString(uiLocale()) : '—';
        const hi = Number.isFinite(f.max) ? Number(f.max).toLocaleString(uiLocale()) : '—';
        return tr(' · 范围 ', ' · range ') + lo + ' … ' + hi + (f.integer !== false ? tr('（整数）', ' (whole number)') : '');
      }
      if (f.type === 'string' && f.maxLength) return tr(' · 最多 ', ' · up to ') + f.maxLength + tr(' 个字符', ' characters');
      return '';
    }

    function ConfigTab({ data, refresh, flash }) {
      const cfg = data.config || {};
      const fields = Array.isArray(data.configFields) ? data.configFields : [];
      const groups = Array.isArray(data.configGroups) ? data.configGroups : [];
      // 模型选择器的隐藏 Model 键仍参与草稿/脏检查/提交，但不在表单里单独占一行。
      const visibleFields = fields.filter((f) => f.control !== 'hidden' && f.hidden !== true);
      const editable = data.configEditable === true;
      const [draft, setDraft] = useState(() => ({ ...cfg }));
      const [saving, setSaving] = useState(false);
      const [catalog, setCatalog] = useState(null);
      const [catalogLoading, setCatalogLoading] = useState(true);
      const [catalogError, setCatalogError] = useState('');
      const [catalogTick, setCatalogTick] = useState(0);
      const [manualSlots, setManualSlots] = useState({});
      // 已成功写入、但宿主配置快照还没反映出来的目标值。用目标值（而不是旧配置的签名）
      // 判断“等待重启”：否则保存成功后 dirty 仍在，宿主重启后又会永远停在 savedPending。
      const [savedTarget, setSavedTarget] = useState(null);
      const sig = JSON.stringify(cfg);
      const savedPending = !!savedTarget && fields.some((f) => savedTarget[f.key] !== cfg[f.key]);
      const disabled = !editable || saving || savedPending;

      // 只有宿主返回的配置签名真的变了才重置草稿；8 秒轮询拿到相同配置不会覆盖正在输入的内容。
      useEffect(() => { setDraft({ ...cfg }); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [sig]);
      // 模型目录只读加载；失败时页面不阻塞，选择器自动退回手动输入。
      useEffect(() => {
        let alive = true;
        setCatalogLoading(true);
        setCatalogError('');
        rpc('models.list').then((r) => {
          if (alive) setCatalog(r || null);
        }).catch((err) => {
          if (alive) {
            setCatalog(null);
            setCatalogError((err && err.message) || String(err));
          }
        }).finally(() => {
          if (alive) setCatalogLoading(false);
        });
        return () => { alive = false; };
      }, [catalogTick]);
      const catalogAvailable = !!(catalog && catalog.available === true);
      const catalogProviders = catalogAvailable && Array.isArray(catalog.providers) ? catalog.providers : [];
      const catalogStatus = catalogLoading
        ? '正在读取 DSH 模型目录…'
        : (catalogAvailable
          ? (catalogProviders.length ? '' : raw(T('DSH 当前没有已注册的对话模型，可手动填写 Provider 与 Model ID。')))
          : (catalogError ? raw(tr('读取 DSH 模型目录失败：', 'Failed to read the DSH model catalog: ') + catalogError + tr(' 已切换为手动输入。', ' Switched to manual input.')) : ((catalog && catalog.reason) ? raw(catalog.reason) : raw(T('宿主没有提供可用的模型目录，可手动填写 Provider 与 Model ID。')))));

      const dirty = [];
      const errors = {};
      for (const f of fields) {
        if (f.editable === false || !editable) continue;
        const fieldValue = draft[f.key];
        const parsed = parseFieldValue(f, fieldValue);
        if (!parsed.ok) {
          if (String(fieldValue ?? '') !== String(cfg[f.key] ?? '')) { dirty.push(f.key); errors[f.key] = parsed.error; }
        } else if (parsed.value !== cfg[f.key]) {
          dirty.push(f.key);
        }
        if (f.control === 'model') {
          const p = String(draft[f.key] ?? '').trim();
          const m = String(draft[f.modelKey] ?? '').trim();
          if (Boolean(p) !== Boolean(m)) {
            if (!errors[f.key]) errors[f.key] = tr('Provider 与 Model 必须同时选择，或同时留空', 'Provider and Model must both be selected or both left blank');
            if (!dirty.includes(f.key)) dirty.push(f.key);
          }
        }
      }
      const dirtySet = new Set(dirty);
      const errorCount = Object.keys(errors).length;

      const update = (key, value) => setDraft((prev) => ({ ...prev, [key]: value }));

      async function save() {
        if (disabled || !dirty.length) return;
        if (errorCount) {
          const firstKey = Object.keys(errors)[0];
          const first = fields.find((f) => f.key === firstKey);
          flash(tr('有 ' + errorCount + ' 处输入无效，尚未保存：' + (first ? T(first.label) : firstKey) + ' ' + errors[firstKey], errorCount + (errorCount === 1 ? ' invalid input' : ' invalid inputs') + ' not saved yet: ' + (first ? T(first.label) : firstKey) + ' ' + errors[firstKey]), 'bad');
          return;
        }
        const patch = {};
        for (const f of fields) {
          if (!dirtySet.has(f.key)) continue;
          const parsed = parseFieldValue(f, draft[f.key]);
          if (!parsed.ok) { flash((T(f.label) || f.key) + tr('：', ': ') + parsed.error, 'bad'); return; }
          patch[f.key] = parsed.value;
        }
        const risks = [];
        if (patch.s2AutoTriggers === true && cfg.s2AutoTriggers !== true) risks.push('打开自动整理总闸后，会话整理、工作区整理和全库整理会真实调用 LLM 并产生费用。');
        if (patch.s2AllowRevert === true && cfg.s2AllowRevert !== true) risks.push('允许撤销迁移仅用于调测，会改动用户数据的归属。');
        if (patch.s2Enabled === false && cfg.s2Enabled !== false) risks.push('关闭 S2 会让整理工具、自动触发与收尾流程停止；正在进行的整理会被中断。');
        const count = Object.keys(patch).length;
        const message = tr('保存 ' + count + ' 项配置并重启插件？\n\n保存由宿主 configEditor 写入 profile 并立即重新加载插件；正在运行的整理任务会被中断，面板会短暂断开并自动重连。', 'Save ' + count + (count === 1 ? ' setting' : ' settings') + ' and restart the plugin?\n\nSaving writes to the profile through the host configEditor and immediately reloads the plugin. Running tidying tasks will be interrupted, and the panel will briefly disconnect and reconnect automatically.')
          + (risks.length ? tr('\n\n需要额外确认：\n· ', '\n\nExtra confirmation needed:\n· ') + risks.map((risk) => T(risk)).join(tr('\n· ', '\n· ')) : '');
        if (!window.confirm(message)) return;
        setSaving(true);
        try {
          const r = await rpc('config.save', { patch });
          if (r && r.status === 'unchanged') {
            setDraft({ ...cfg });
            setSavedTarget(null);
            flash('配置与当前生效值一致，未发生修改。');
            return;
          }
          setSavedTarget({ ...cfg, ...patch });
          flash(tr('已保存 ' + ((r && Array.isArray(r.changed) && r.changed.length) || count) + ' 项配置，等待插件重启并加载新参数…', 'Saved ' + ((r && Array.isArray(r.changed) && r.changed.length) || count) + ' settings; waiting for the plugin to restart and load the new values…'));
          for (const ms of [800, 2000, 4500, 9000, 15000]) {
            setTimeout(() => { refresh(); }, ms);
          }
        } catch (err) {
          flash(tr('保存配置失败：', 'Failed to save settings: ') + ((err && err.message) || String(err)), 'bad');
        } finally {
          setSaving(false);
        }
      }

      const bar = editable ? h('div', { className: 'tluo-mem-config-bar' },
        h('div', { className: 'tluo-mem-config-bar-status tluo-mem-small' },
          savedPending
            ? '已保存；等待宿主重启插件并重新连接…（面板每 8 秒自动重试，也可点右侧按钮立即重连）'
            : (errorCount
              ? h('span', { className: 'tluo-mem-text-bad' }, tr('已修改 ' + dirty.length + ' 项，其中 ' + errorCount + ' 处输入无效，修正后才能保存。', 'Changed ' + dirty.length + ' settings; ' + errorCount + ' ' + (errorCount === 1 ? 'input is' : 'inputs are') + ' invalid and must be fixed before saving.'))
              : (dirty.length ? tr('已修改 ' + dirty.length + ' 项，尚未保存。', 'Changed ' + dirty.length + (dirty.length === 1 ? ' setting' : ' settings') + ' not saved yet.') : '当前草稿与生效配置一致。'))),
        h('div', { className: 'tluo-mem-actions' },
          savedPending ? h(Btn, { size: 'sm', onClick: refresh, disabled: saving }, '重新连接并刷新') : null,
          h(Btn, { size: 'sm', onClick: () => setDraft({ ...cfg }), disabled: disabled || dirty.length === 0 }, '撤销修改'),
          h(Btn, { tone: 'primary', onClick: save, disabled: disabled || dirty.length === 0 }, saving ? '正在保存…' : (savedPending ? '等待重启…' : '保存并重启插件')))) : null;

      let content;
      if (!fields.length) {
        content = h(Card, { title: '当前配置快照', sub: '宿主没有返回配置字段元数据；以下为只读的生效值。重启 DSH 或更新插件后可获得完整的可编辑配置表单。' },
          h('div', { className: 'tluo-mem-config-list' }, Object.keys(cfg).sort().map((key) => h('div', { className: 'tluo-mem-config-row', key },
            h('div', { className: 'tluo-mem-config-name' }, h('code', { className: 'tluo-mem-mono tluo-mem-small' }, raw(key))),
            h('div', { className: 'tluo-mem-config-val tluo-mem-mono' }, raw(String(cfg[key])))))));
      } else {
        const used = new Set(groups.map((g) => g.id));
        const sections = groups.map((g) => ({ ...g, fields: visibleFields.filter((f) => f.group === g.id) }))
          .concat([{ id: '__other', label: '其他配置', hint: '', fields: visibleFields.filter((f) => !used.has(f.group)) }])
          .filter((g) => g.fields.length > 0);
        content = h('div', { className: 'tluo-mem-stack' }, sections.map((g) => h(Card, {
          key: g.id, title: g.label, sub: tr((g.hint ? T(g.hint) + ' ' : '') + '共 ' + g.fields.length + ' 项。', (g.hint ? T(g.hint) + ' ' : '') + 'Total: ' + g.fields.length + (g.fields.length === 1 ? ' setting.' : ' settings.')),
        },
        g.id === 'models' ? h('div', { className: 'tluo-mem-model-note' },
          h('div', { className: 'tluo-mem-row' },
            h('span', { className: 'tluo-mem-small' }, raw(T('模型目录来自 DSH 当前已注册的 Provider；只为会话整理、工作区整理、全库整理分别选择，S1 与 merge 跟随会话整理，scan 与 tidy 跟随全库整理，留空跟随默认。') + ((catalog && catalog.embedding && catalog.embedding.reason) || T('DSH llm 目录只提供对话模型；本插件当前不使用向量模型或向量检索。')))),
            h(Btn, { size: 'sm', onClick: () => setCatalogTick((n) => n + 1), disabled: catalogLoading }, catalogLoading ? '读取中…' : '刷新模型目录')),
          catalogStatus ? h('div', { className: 'tluo-mem-meta-line' }, catalogStatus) : null) : null,
        h('div', { className: 'tluo-mem-config-list' }, g.fields.map((f) => {
          const fieldDisabled = disabled || f.editable === false;
          const isDirty = dirtySet.has(f.key);
          const fieldValue = draft[f.key];
          const parsed = parseFieldValue(f, fieldValue);
          const err = errors[f.key] || (isDirty && !parsed.ok ? parsed.error : '');
          const selectedOpt = f.type === 'enum' ? (f.options || []).find((o) => o.value === String(fieldValue ?? '')) : null;
          let control;
          if (f.type === 'boolean') {
            control = h('label', { className: 'tluo-mem-switch' + (fieldDisabled ? ' tluo-mem-switch-disabled' : '') },
              h('input', { type: 'checkbox', checked: !!fieldValue, disabled: fieldDisabled, onChange: (e) => update(f.key, e.target.checked) }),
              h('span', null, fieldValue ? '开启' : '关闭'));
          } else if (f.type === 'enum') {
            control = h('select', { className: 'tluo-mem-input', value: String(fieldValue ?? ''), disabled: fieldDisabled, onChange: (e) => update(f.key, e.target.value) },
              (f.options || []).map((o) => h('option', { key: o.value, value: o.value }, o.label)));
          } else if (f.type === 'number') {
            control = h('input', {
              className: 'tluo-mem-input tluo-mem-mono', type: 'number', inputMode: 'numeric',
              min: Number.isFinite(f.min) ? f.min : undefined, max: Number.isFinite(f.max) ? f.max : undefined, step: 1,
              value: fieldValue === undefined || fieldValue === null ? '' : fieldValue, disabled: fieldDisabled,
              onChange: (e) => update(f.key, e.target.value),
            });
          } else if (f.control === 'model') {
            const providerRaw = String(draft[f.key] ?? '').trim();
            const modelRaw = String(draft[f.modelKey] ?? '').trim();
            const routeValue = (providerRaw || modelRaw) ? JSON.stringify([providerRaw, modelRaw]) : '';
            const isManual = !catalogAvailable || manualSlots[f.modelSlot] === true;
            if (isManual) {
              control = h('div', { className: 'tluo-mem-model-manual', 'data-model-slot': f.modelSlot },
                h('input', {
                  className: 'tluo-mem-input tluo-mem-mono tluo-mem-model-provider', type: 'text', spellCheck: false, autoComplete: 'off',
                  maxLength: 200, value: draft[f.key] ?? '', disabled: fieldDisabled,
                  'aria-label': T(f.label) + ' Provider', placeholder: 'Provider ID',
                  onChange: (e) => update(f.key, e.target.value),
                }),
                h('input', {
                  className: 'tluo-mem-input tluo-mem-mono tluo-mem-model-id', type: 'text', spellCheck: false, autoComplete: 'off',
                  maxLength: 200, value: draft[f.modelKey] ?? '', disabled: fieldDisabled,
                  'aria-label': T(f.label) + ' Model', placeholder: 'Model ID',
                  onChange: (e) => update(f.modelKey, e.target.value),
                }),
                catalogAvailable ? h(Btn, {
                  size: 'sm', disabled: fieldDisabled,
                  onClick: () => setManualSlots((prev) => ({ ...prev, [f.modelSlot]: false })),
                }, '从 DSH 目录选择') : null);
            } else {
              const currentFound = catalogProviders.some((p) => p.id === providerRaw && (Array.isArray(p.models) ? p.models : []).some((m) => m.id === modelRaw));
              const options = [h('option', { key: '', value: '' }, '留空（跟随默认 / 全局兜底）')];
              if ((providerRaw || modelRaw) && !currentFound) {
                options.push(h('option', { key: '__current__', value: routeValue }, raw(tr('当前值：', 'Current value: ') + (providerRaw || '—') + ' / ' + (modelRaw || '—') + tr('（不在 DSH 目录中）', ' (not in the DSH catalog)'))));
              }
              for (const p of catalogProviders) {
                const models = Array.isArray(p.models) ? p.models : [];
                const providerLabel = p.name && p.name !== p.id ? p.name + tr('（', ' (') + p.id + tr('）', ')') : p.id;
                if (!models.length) {
                  options.push(h('option', { key: 'empty:' + p.id, value: '__unavailable__:' + p.id, disabled: true },
                    raw(providerLabel + ' · ' + (p.error ? tr('目录不可用：', 'Catalog unavailable: ') + p.error : T('没有可用模型')))));
                  continue;
                }
                options.push(h('optgroup', { key: 'provider:' + p.id, label: raw(providerLabel) }, models.map((m) => h('option', {
                  key: p.id + '/' + m.id, value: JSON.stringify([p.id, m.id]), title: m.description ? raw(m.description) : undefined,
                }, raw(m.name && m.name !== m.id ? m.name + '（' + m.id + '）' : m.id)))));
              }
              options.push(h('option', { key: '__manual__', value: '__manual__' }, '手动输入 Provider / Model ID…'));
              control = h('select', {
                className: 'tluo-mem-input tluo-mem-model-select', value: routeValue, disabled: fieldDisabled,
                'aria-label': T(f.label) + tr(' 模型', ' model'), 'data-model-slot': f.modelSlot,
                onChange: (e) => {
                  const v = e.target.value;
                  if (v === '__manual__') {
                    setManualSlots((prev) => ({ ...prev, [f.modelSlot]: true }));
                    return;
                  }
                  if (!v) { update(f.key, ''); update(f.modelKey, ''); return; }
                  try {
                    const pair = JSON.parse(v);
                    if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
                      update(f.key, pair[0]); update(f.modelKey, pair[1]);
                    }
                  } catch (err) { /* 非目录值（占位项）不改草稿 */ }
                },
              }, options);
            }
          } else {
            control = h('input', {
              className: 'tluo-mem-input', type: 'text', spellCheck: false, autoComplete: 'off',
              maxLength: f.maxLength || 200, value: fieldValue === undefined || fieldValue === null ? '' : fieldValue, disabled: fieldDisabled,
              placeholder: f.default === '' ? '留空（沿用默认/自动解析）' : '',
              onChange: (e) => update(f.key, e.target.value),
            });
          }
          const metaText = f.control === 'model'
            ? ((String(draft[f.key] ?? '').trim() || String(draft[f.modelKey] ?? '').trim())
              ? raw(String(draft[f.key] ?? '').trim() + ' / ' + String(draft[f.modelKey] ?? '').trim())
              : raw(T('留空（跟随默认路由）')))
            : raw(parsed.ok ? fmtConfigValue(f, parsed.value) : '—');
          return h('div', { key: f.key, className: 'tluo-mem-config-field' + (f.control === 'model' ? ' tluo-mem-config-field-model' : '') + (isDirty ? ' tluo-mem-config-field-dirty' : '') },
            h('div', { className: 'tluo-mem-config-name' },
              h('div', { className: 'tluo-mem-row' },
                h('strong', null, f.label ? T(f.label) : raw(f.key)),
                h('div', { className: 'tluo-mem-actions' },
                  isDirty ? h(Chip, { tone: err ? 'bad' : 'warn' }, err ? '无效' : '已修改') : null,
                  f.editable === false ? h(Chip, { tone: 'neutral' }, '只读') : null,
                  f.risk === 'cost' ? h(Chip, { tone: 'warn' }, '会产生费用') : null,
                  f.risk === 'danger' ? h(Chip, { tone: 'warn' }, '仅调测') : null,
                  f.risk === 'disable-s2' ? h(Chip, { tone: 'warn' }, '会停用 S2') : null)),
              h('code', { className: 'tluo-mem-mono tluo-mem-small' }, raw(f.key))),
            h('div', { className: 'tluo-mem-config-control' }, control,
              h('div', { className: 'tluo-mem-meta-line' },
                metaText),
              err ? h('div', { className: 'tluo-mem-config-err', role: 'alert' }, tr('输入无效：', 'Invalid input: ') + err) : null),
            h('div', { className: 'tluo-mem-config-desc tluo-mem-small' },
              h('div', null, f.description || ''),
              selectedOpt && selectedOpt.description ? h('div', { className: 'tluo-mem-meta-line' }, tr('当前选项：', 'Current option: ') + T(selectedOpt.description)) : null,
              h('div', { className: 'tluo-mem-meta-line' }, tr('默认值：', 'Default: ') + fmtConfigValue(f, f.default) + configRangeText(f))));
        })))));
      }

      return h('div', { className: 'tluo-mem-stack' },
        editable
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
            h('strong', null, tr('运行配置（可编辑）· 共 ' + visibleFields.length + ' 项，' + ((data.configGroups && data.configGroups.length) || 8) + ' 组统一管理', 'Runtime settings (editable) · ' + visibleFields.length + ' settings in ' + ((data.configGroups && data.configGroups.length) || 8) + ' groups')),
            h('span', null, '这里覆盖三档模式（经济 / 默认 / 增强）、模型路由（会话整理、工作区整理、全库整理可选择 DSH 模型目录里的 Provider 与 Model；S1 与 merge 跟随会话整理，scan 与 tidy 跟随全库整理，留空跟随默认）、S1 审核与复核、S2 自动整理节奏与任务预算、召回常驻层与任务线预算、维护与每日遗忘、面板入口等全部配置。本插件目前不使用向量模型或向量检索。保存通过宿主 configEditor 写入并重启插件；面板先按元数据校验边界，宿主还会按真实 schema 再校验一次，失败时保留旧值并显示原因。'))
          : h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' },
            h('strong', null, '运行配置（当前只读）'),
            h('span', null, data.configEditReason ? raw(data.configEditReason) : '宿主未提供可用的配置编辑能力；请通过 DSH 插件配置或 profile 修改。')),
        bar,
        content);
    }

    const LANGUAGE_CHOICES = [
      { value: 'auto', label: '跟随宿主' },
      { value: 'zh', label: '中文' },
      { value: 'en', label: 'English' },
    ];
    function LanguageControl() {
      useUiLanguage();
      const state = getUiLanguageState();
      return h('label', { className: 'tluo-mem-lang' },
        h('span', { className: 'tluo-mem-lang-label' }, '面板语言'),
        h('select', {
          className: 'tluo-mem-lang-select',
          'aria-label': '面板语言',
          title: '界面语言只影响这块记忆面板，不会更改 DSH 或系统中的其他页面。',
          value: state.preference,
          onChange: (event) => {
            const next = event && event.target ? event.target.value : 'auto';
            setUiLanguagePreference(next);
          },
        }, ...LANGUAGE_CHOICES.map((choice) => h('option', { key: choice.value, value: choice.value }, choice.label))));
    }

    // DSH 内审批轻提示：独立于记忆面板挂载，等待宿主进程内存在即可显示。
    // 只主动展示新出现的未读申请；倒计时收起为小状态条，可一键全部已读。
    function ApprovalNoticesOverlay({ ctx } = {}) {
      useUiLanguage();
      const [notice, setNotice] = useState({ enabled: true, pending: [] });
      const [readKeys, setReadKeys] = useState(() => readApprovalReadKeys());
      const [phase, setPhase] = useState('hidden');
      const [seconds, setSeconds] = useState(APPROVAL_TOAST_SECONDS);
      const seenKeys = useRef(new Set());

      useEffect(() => {
        let alive = true;
        const poll = async () => {
          try {
            const next = await rpc('approvalNotices.list');
            if (!alive || !next || typeof next !== 'object') return;
            setNotice({
              enabled: next.enabled !== false,
              pending: Array.isArray(next.pending) ? next.pending.filter((item) => item && typeof item.key === 'string') : [],
            });
          } catch (err) { /* Bridge restarts are transient; keep the last known notice until the next poll. */ }
        };
        void poll();
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void poll();
        }, APPROVAL_POLL_MS);
        return () => { alive = false; clearInterval(timer); };
      }, []);

      const pending = notice.enabled ? notice.pending : [];
      const unread = pending.filter((item) => !readKeys.has(item.key));
      const signature = unread.map((item) => item.key).join('\u001f');

      useEffect(() => {
        if (!notice.enabled || !unread.length) {
          setPhase('hidden');
          return;
        }
        let fresh = false;
        for (const item of unread) {
          if (!seenKeys.current.has(item.key)) {
            seenKeys.current.add(item.key);
            fresh = true;
          }
        }
        if (fresh) {
          setPhase('toast');
          setSeconds(APPROVAL_TOAST_SECONDS);
          return;
        }
        // Newly mounted/remounted overlays with still-unread requests start as the compact status bar.
        setPhase((current) => current === 'hidden' ? 'bar' : current);
      }, [notice.enabled, signature]);

      useEffect(() => {
        if (phase !== 'toast') return;
        const timer = setTimeout(() => {
          if (seconds <= 1) setPhase('collapsing');
          else setSeconds((current) => Math.max(1, current - 1));
        }, 1000);
        return () => clearTimeout(timer);
      }, [phase, seconds]);

      useEffect(() => {
        if (phase !== 'collapsing') return;
        const timer = setTimeout(() => setPhase((current) => current === 'collapsing' ? 'bar' : current), APPROVAL_COLLAPSE_MS);
        return () => clearTimeout(timer);
      }, [phase]);

      if (!notice.enabled || !unread.length || phase === 'hidden') return null;

      const total = unread.length;
      const mergeCount = unread.filter((item) => item.kind === 'merge').length;
      const splitCount = total - mergeCount;
      const title = tr(
        `有 ${total} 条申请待审批`,
        total === 1 ? '1 request is awaiting approval' : `${total} requests are awaiting approval`,
      );
      const breakdown = mergeCount > 0 && splitCount > 0
        ? tr(`合并 ${mergeCount} · 拆分 ${splitCount}`, `Merges ${mergeCount} · Splits ${splitCount}`)
        : '';
      const expanded = phase === 'toast' || phase === 'collapsing';
      const readLabel = tr('全部已读', 'Mark all read');
      const openLabel = tr('查看待审批申请', 'View requests awaiting approval');

      const markAllRead = () => {
        const next = new Set(readKeys);
        for (const item of pending) next.add(item.key);
        saveApprovalReadKeys(next);
        setReadKeys(next);
        setPhase('hidden');
      };
      const openApprovals = () => {
        markAllRead();
        navigateToApprovals(ctx);
      };

      return h('div', { className: 'tluo-approval-notice-layer' },
        h('section', {
          className: 'tluo-approval-notice',
          'data-phase': phase,
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'false',
        },
          h('button', {
            type: 'button',
            className: 'tluo-approval-notice-main',
            onClick: openApprovals,
            title: openLabel,
            'aria-label': openLabel,
            disabled: phase === 'collapsing',
          },
            h('svg', {
              className: 'tluo-approval-notice-icon',
              viewBox: '0 0 24 24',
              width: '18',
              height: '18',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: '2',
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': 'true',
            },
              h('path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }),
              h('path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }),
            ),
            h('span', { className: 'tluo-approval-notice-copy' },
              h('span', { className: 'tluo-approval-notice-title' }, title),
              breakdown ? h('span', { className: 'tluo-approval-notice-breakdown' }, breakdown) : null,
            ),
          ),
          h('div', { className: 'tluo-approval-notice-actions' },
            expanded ? h('span', {
              className: 'tluo-approval-notice-countdown',
              'aria-hidden': 'true',
            }, tr(`${seconds} 秒后收起`, `Collapses in ${seconds}s`)) : null,
            h('button', {
              type: 'button',
              className: 'tluo-approval-notice-read',
              onClick: markAllRead,
              disabled: phase === 'collapsing',
            }, readLabel),
          ),
        ),
      );
    }

    // ------------------------------------------------------------------ 面板骨架
    function MemoryPanel() {
      useUiLanguage();
      const [tab, setTab] = useState('overview');
      const [memoryFilter, setMemoryFilter] = useState({});
      const [approvalFilter, setApprovalFilter] = useState('all');
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [acking, setAcking] = useState(false);
      const [runsRevision, setRunsRevision] = useState(0);
      const noticeTimer = useRef(null);
      const requestSeq = useRef(0);
      const rootRef = useRef(null);

      const openTab = useCallback((next, params) => {
        const target = next === 'manual' ? 'memories' : (next === 'splits' ? 'proposals' : next);
        setMemoryFilter(target === 'memories' && params && typeof params === 'object' ? { ...params } : {});
        if (target === 'proposals') {
          setApprovalFilter(params && (params.kind === 'merge' || params.kind === 'split') ? params.kind : 'all');
        }
        setTab(target);
      }, []);

      const load = useCallback(async () => {
        const seq = ++requestSeq.current;
        try {
          const d = await rpc('dashboard');
          if (seq === requestSeq.current) { setData(d); setError(''); }
          return d;
        } catch (err) {
          if (seq === requestSeq.current) setError((err && err.message) || String(err));
          return null;
        } finally {
          if (seq === requestSeq.current) setLoading(false);
        }
      }, []);

      useEffect(() => {
        let cancelled = false;
        load().then((d) => { if (cancelled) return; if (d) setData((old) => old || d); });
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') load();
        }, 8000);
        return () => { cancelled = true; clearInterval(timer); if (noticeTimer.current) clearTimeout(noticeTimer.current); };
      }, [load]);

      useEffect(() => subscribeApprovalNavigation((filter) => {
        setMemoryFilter({});
        setApprovalFilter(filter);
        setTab('proposals');
      }), []);

      const flash = useCallback((message, tone) => {
        setNotice({ message, tone: tone || 'ok' });
        if (noticeTimer.current) clearTimeout(noticeTimer.current);
        noticeTimer.current = setTimeout(() => setNotice(null), tone === 'bad' ? 9000 : 4500);
      }, []);

      const refresh = useCallback(() => { load(); }, [load]);
      const acknowledgeUsage = useCallback(async () => {
        setAcking(true);
        try {
          await rpc('usage.ack');
          flash('已确认本次用量；后续调用将按新的预期基线重新统计。', 'ok');
          await load();
          // 让已挂载的运行页立刻重新拉取：确认花费后若存在已解除护栏的中断运行，
          // 其「继续运行」按钮应在当前视图直接出现，不需要用户再猜下一步。
          setRunsRevision((n) => n + 1);
        } catch (err) {
          flash(tr('恢复调用失败：', 'Could not resume memory calls: ') + ((err && err.message) || String(err)), 'bad');
        } finally {
          setAcking(false);
        }
      }, [flash, load]);
      if (!data) {
        return h('div', { className: 'tluo-mem' },
          h('div', { className: 'tluo-mem-panel-head' },
            h('div', { className: 'tluo-mem-panel-head-main' },
              h('h3', { className: 'tluo-mem-title' }, '长期记忆 · 人工与整理'),
              h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '人工记忆、置顶、合并审批、整理与遗忘的统一入口')),
          h('div', { className: 'tluo-mem-actions tluo-mem-panel-head-actions' }, h(LanguageControl))),
          error ? h(ErrorBox, { message: tr('读取面板总览失败：', 'Could not load the overview: ') + error, onRetry: load }) : h('div', { className: 'tluo-mem-muted' }, loading ? tr('正在连接宿主…', 'Connecting to the host…') : tr('暂无数据', 'No data yet')));
      }

      const counts = data.proposals || {};
      const usageGuard = data.s2 && data.s2.state && data.s2.state.usageGuard;
      const guardBanner = usageGuard && usageGuard.paused
        ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn', role: 'alert' },
            h('strong', null, tr('记忆模型调用因花费异常已暂停', 'Memory calls paused: usage well above forecast')),
            h('div', null, usageGuardReason(usageGuard)),
            h('div', { className: 'tluo-mem-muted tluo-mem-small' },
              tr('自动整理与对话旁挂调用保持暂停；你仍可点此按钮确认，或到「整理运行」页手动继续本次整理。这个确认会接受当前实际用量为新基线并解除全局暂停；若自动触发已开启，它也会恢复。不会中断正在生成的主对话。', 'Auto-tidying and sidecar calls stay paused. You can confirm here, or continue this tidying manually from the Runs tab. Confirming accepts current actual usage as the new baseline and lifts the global pause; if auto-triggering is on, it resumes too. The main conversation is not interrupted.') +
              (usageGuard.at ? tr('触发时间：', 'Triggered at: ') + fmtDate(usageGuard.at) + tr('。', '.') : '')),
            h('span', { className: 'tluo-mem-muted tluo-mem-small' },
              tr('请先核对用量或模型账单；确认接受本次花费后，再恢复记忆调用。', 'Check usage or your model bill first. Resume memory calls only after accepting this usage.')),
            h(Btn, { size: 'sm', tone: 'primary', disabled: acking, onClick: acknowledgeUsage },
              acking ? tr('正在恢复…', 'Resuming…') : tr('已核对，恢复调用', 'Usage checked — resume calls')))
        : null;
      const tabs = TABS.map((t) => {
        const splitCounts = data.splitProposals || {};
        const pendingRequestCount = Number(counts.pending || 0) + Number(splitCounts.pending || 0);
        const badge = t.id === 'proposals' && pendingRequestCount ? String(pendingRequestCount) : '';
        return h('button', { key: t.id, type: 'button', className: 'tluo-mem-tab' + (tab === t.id ? ' tluo-mem-tab-active' : ''), onClick: () => openTab(t.id), 'aria-current': tab === t.id ? 'page' : undefined },
          t.label, badge ? h('span', { className: 'tluo-mem-tab-badge' }, badge) : null);
      });
      const props = { data, refresh, flash, openTab, runsRevision };
      let body = null;
      if (tab === 'overview') body = h(OverviewTab, props);
      else if (tab === 'memories') body = h(MemoriesTab, { data, refresh, flash, openTab, initialFilter: memoryFilter });
      else if (tab === 'pins') body = h(PinsTab, props);
      else if (tab === 'proposals') body = h(ApprovalsTab, { refresh, flash, approvalFilter, setApprovalFilter });
      else if (tab === 'feedback') body = h(FeedbackTab, props);
      else if (tab === 'runs') body = h(RunsTab, props);
      else if (tab === 'forget') body = h(ForgetTab, props);
      else if (tab === 'config') body = h(ConfigTab, props);
      return h('div', { className: 'tluo-mem', ref: rootRef },
        h('div', { className: 'tluo-mem-panel-head' },
          h('div', { className: 'tluo-mem-panel-head-main' },
            h('h3', { className: 'tluo-mem-title' }, '长期记忆 · 人工与整理'),
            h('div', { className: 'tluo-mem-muted tluo-mem-small' }, tr('人工记忆、置顶、合并与拆分审批、整理与遗忘的统一入口', 'Manual memories, pinned notes, merge and split approvals, tidying, and forgetting in one place'))),
          h('div', { className: 'tluo-mem-actions tluo-mem-panel-head-actions' },
            h(LanguageControl),
            h('span', { className: 'tluo-mem-muted tluo-mem-small' }, loading ? '同步中…' : '已同步 · 8 秒自动刷新'),
            h(Btn, { size: 'sm', onClick: () => load(), disabled: loading }, '刷新'))),
        error ? h(ErrorBox, { message: tr('刷新总览失败：', 'Could not refresh the overview: ') + error, onRetry: load }) : null,
        guardBanner,
        notice ? h('div', { className: 'tluo-mem-toast tluo-mem-toast-' + notice.tone, role: 'status' },
          h('span', null, notice.message),
          h('button', { type: 'button', className: 'tluo-mem-toast-close', onClick: () => setNotice(null), 'aria-label': '关闭提示' }, '×')) : null,
        h('div', { className: 'tluo-mem-tabs', role: 'tablist' }, tabs),
        h('div', { className: 'tluo-mem-body', role: 'tabpanel' }, body),
        h(BackToTop, { anchorRef: rootRef, resetKey: tab }));
    }

    function MemorySummary() {
      useUiLanguage();
      return h('div', { className: 'tluo-mem-summary' },
        h('div', { className: 'tluo-mem-summary-title' }, '长期记忆 · 人工与整理'),
        h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '管理人工记忆与置顶、审批系统提交的合并申请、触发或观察整理、查看遗忘清理，并统一查看与修改运行配置。'),
        h('div', { className: 'tluo-mem-chips tluo-mem-chips-tight' },
          h(Chip, { tone: 'info' }, '人工原文不可被 agent 修改'),
          h(Chip, { tone: 'neutral' }, '合并需 owner 审批'),
          h(Chip, { tone: 'neutral' }, '每日自动遗忘')));
    }

    // DSH 侧边栏 / 设置页入口：同一套 MemoryPanel，仅外层容器不同。
    function MemoryEntryPage() {
      return h('div', { className: 'tluo-mem-page' }, h(MemoryPanel));
    }

    function MemorySettingsPage() {
      return h('div', { className: 'tluo-mem-settings-page' }, h(MemoryPanel));
    }

    function MemorySidebarIcon() {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true',
      },
        h('path', {
          d: 'M12 4.5c-1.8-1.3-4.2-1.6-6.5-1.1v14c2.3-.5 4.7-.2 6.5 1.1 1.8-1.3 4.2-1.6 6.5-1.1v-14c-2.3-.5-4.7-.2-6.5 1.1Z',
          stroke: 'currentColor', strokeWidth: '1.6', strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M12 4.5v14M8 7.5c1 .1 1.9.4 2.6.9M8 11c1 .1 1.9.4 2.6.9M16 7.5c-1 .1-1.9.4-2.6.9M16 11c-1 .1-1.9.4-2.6.9',
          stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round',
        }));
    }

    const STYLE = `
.tluo-mem { --tm-fg: var(--dsw-alias-label-primary, #1f2328); --tm-fg2: var(--dsw-alias-label-secondary, #57606a); --tm-fg3: var(--dsw-alias-label-tertiary, #8c959f); --tm-bg: var(--dsw-alias-bg-base, #ffffff); --tm-layer: var(--dsw-alias-bg-layer-1, #ffffff); --tm-layer2: var(--dsw-alias-bg-layer-2, #f6f8fa); --tm-border: var(--dsw-alias-border-l2, rgba(0,0,0,.10)); --tm-border3: var(--dsw-alias-border-l3, rgba(0,0,0,.14)); --tm-accent: var(--dsw-alias-state-business-primary, #3b82f6); --tm-good: var(--dsw-alias-state-success-primary, #16a34a); --tm-bad: var(--dsw-alias-state-error-primary, #dc2626); --tm-warn: var(--dsw-alias-state-warning-primary, var(--dsw-static-amber-500, #d97706)); --tm-btn-bg: #e0f2fe; --tm-btn-strong: #bae6fd; --tm-btn-hover: #bae6fd; --tm-btn-border: #7dd3fc; --tm-btn-ink: #0c4a6e; font-family: var(--dsw-font-family, inherit); color: var(--tm-fg); font-size: 13px; line-height: 1.55; display: flex; flex-direction: column; gap: 14px; width: 100%; box-sizing: border-box; padding: 2px 0 28px; }
.tluo-mem *, .tluo-mem *::before, .tluo-mem *::after { box-sizing: border-box; }
.tluo-mem-page { flex: 1 1 auto; width: 100%; max-width: 1160px; height: 100%; min-height: 0; margin: 0 auto; padding: 20px 24px 36px; box-sizing: border-box; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-gutter: stable; color: var(--dsw-alias-label-primary, #1f2328); }
.tluo-mem-settings-page { width: 100%; max-width: 1080px; margin: 0 auto; padding: 2px 2px 32px; box-sizing: border-box; color: var(--dsw-alias-label-primary, #1f2328); }
@media (max-width: 760px) { .tluo-mem-page { padding: 14px 12px 28px; } .tluo-mem-settings-page { padding: 0 0 24px; } }
.tluo-mem button, .tluo-mem input, .tluo-mem select, .tluo-mem textarea { font: inherit; color: inherit; }
.tluo-mem-panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.tluo-mem-panel-head-main { flex: 1 1 360px; min-width: 0; }
.tluo-mem-panel-head-main .tluo-mem-title { overflow-wrap: anywhere; }
.tluo-mem-panel-head-actions { flex: 0 0 auto; margin-left: auto; justify-content: flex-end; flex-wrap: nowrap; max-width: 100%; }
@media (max-width: 640px) { .tluo-mem-panel-head-actions { flex-wrap: wrap; justify-content: flex-start; margin-left: 0; } }
.tluo-mem-title { margin: 0 0 4px; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; color: var(--tm-fg); }
.tluo-mem-muted { color: var(--tm-fg2); }
.tluo-mem-small { font-size: 12px; line-height: 1.5; }
.tluo-mem-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.tluo-mem-text-bad { color: var(--tm-bad); }
.tluo-mem-stack { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.tluo-mem-stack-sm { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.tluo-mem-list { display: flex; flex-direction: column; gap: 10px; }
.tluo-mem-list-sm { display: flex; flex-direction: column; gap: 2px; }
.tluo-mem-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; min-width: 0; }
.tluo-mem-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.tluo-mem-approval-filters { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.tluo-mem-approval-filter { border: 1px solid var(--tm-border2, #cbd5e1); background: var(--tm-layer2); color: var(--tm-fg2); padding: 5px 10px; border-radius: 999px; cursor: pointer; font: inherit; font-size: 12px; font-weight: 550; line-height: 1.4; white-space: nowrap; }
.tluo-mem-approval-filter:hover { background: var(--tm-btn-hover); border-color: var(--tm-btn-border); }
.tluo-mem-approval-filter:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 2px; }
.tluo-mem-approval-filter-active { background: var(--tm-btn-strong); color: var(--tm-btn-ink); border-color: #38bdf8; font-weight: 650; }
.tluo-mem-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tluo-mem-actions-end { justify-content: flex-end; }
.tluo-mem-card { background: var(--tm-layer); border: 1px solid var(--tm-border); border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.tluo-mem-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.tluo-mem-card-title-wrap { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.tluo-mem-card-title { margin: 0; font-size: 14px; font-weight: 650; color: var(--tm-fg); }
.tluo-mem-section-title { margin: 4px 0 0; font-size: 13px; font-weight: 650; color: var(--tm-fg2); }
.tluo-mem-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
.tluo-mem-span-all { grid-column: 1 / -1; }
.tluo-mem-stat { border: 1px solid var(--tm-border); border-radius: 10px; padding: 10px 12px; background: var(--tm-layer); display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.tluo-mem-stat-label { font-size: 12px; color: var(--tm-fg2); }
.tluo-mem-stat-value { font-size: 21px; font-weight: 650; letter-spacing: -0.02em; line-height: 1.25; overflow-wrap: anywhere; }
.tluo-mem-stat-hint { font-size: 11px; color: var(--tm-fg3); }
.tluo-mem-stat-info .tluo-mem-stat-value { color: var(--tm-accent); }
.tluo-mem-stat-good .tluo-mem-stat-value { color: var(--tm-good); }
.tluo-mem-stat-warn .tluo-mem-stat-value { color: var(--tm-warn); }
.tluo-mem-stat-bad .tluo-mem-stat-value { color: var(--tm-bad); }
.tluo-mem-stat-clickable { cursor: pointer; text-align: left; }
.tluo-mem-stat-clickable:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 2px; }
.tluo-mem-banner { display: flex; flex-direction: column; gap: 6px; padding: 11px 13px; border: 1px solid var(--tm-border); border-left-width: 3px; border-radius: 10px; background: var(--tm-layer2); font-size: 12.5px; }
.tluo-mem-banner strong { font-size: 13px; }
.tluo-mem-banner-info { border-left-color: var(--tm-accent); }
.tluo-mem-banner-warn { border-left-color: var(--tm-warn); }
.tluo-mem-banner .tluo-mem-btn { align-self: flex-start; }
.tluo-mem-errorbox { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 9px 12px; border: 1px solid color-mix(in srgb, var(--tm-bad) 35%, transparent); background: color-mix(in srgb, var(--tm-bad) 7%, var(--tm-layer)); color: var(--tm-bad); border-radius: 10px; font-size: 12.5px; overflow-wrap: anywhere; }
.tluo-mem-toast { position: sticky; top: 6px; z-index: 5; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 9px 12px; border-radius: 10px; border: 1px solid var(--tm-border); background: var(--tm-layer2); font-size: 12.5px; box-shadow: 0 4px 16px rgba(0,0,0,.08); overflow-wrap: anywhere; }
.tluo-mem-toast-ok { border-left: 3px solid var(--tm-good); }
.tluo-mem-toast-bad { border-left: 3px solid var(--tm-bad); color: var(--tm-bad); }
.tluo-mem-toast-close { flex: 0 0 auto; width: 24px; height: 24px; padding: 0; border: 1px solid var(--tm-btn-border); border-radius: 6px; background: var(--tm-btn-bg); cursor: pointer; color: var(--tm-btn-ink); font-size: 17px; line-height: 1; }
.tluo-mem-toast-close:hover { background: var(--tm-btn-hover); color: #082f49; }
.tluo-mem-toast-close:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 1px; }
.tluo-mem-tabs { display: flex; flex-wrap: wrap; gap: 4px; padding-bottom: 8px; border-bottom: 1px solid var(--tm-border); }
.tluo-mem-tab { border: 1px solid #bae6fd; background: #eff6ff; color: #075985; padding: 6px 11px; border-radius: 9px; cursor: pointer; font-size: 12.5px; display: inline-flex; align-items: center; gap: 5px; transition: background .12s, color .12s, border-color .12s; }
.tluo-mem-tab:hover { background: var(--tm-btn-hover); border-color: var(--tm-btn-border); color: #082f49; }
.tluo-mem-tab:focus-visible, .tluo-mem-btn:focus-visible, .tluo-mem-input:focus-visible, .tluo-mem-quick:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 1px; }
.tluo-mem-tab-active { background: var(--tm-btn-strong); color: var(--tm-btn-ink); border-color: #38bdf8; font-weight: 650; box-shadow: inset 0 -2px 0 #0284c7; }
.tluo-mem-tab-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px; padding: 0 4px; border-radius: 999px; background: var(--tm-warn); color: var(--dsw-alias-label-primary-inverted, #fff); font-size: 10px; font-weight: 650; }
.tluo-mem-body { min-width: 0; }
.tluo-mem-btn { border: 1px solid var(--tm-btn-border); background: var(--tm-btn-bg); color: var(--tm-btn-ink); padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 12.5px; font-weight: 600; line-height: 1.4; white-space: nowrap; transition: background .12s, border-color .12s, color .12s; }
.tluo-mem-btn:hover:not(:disabled) { background: var(--tm-btn-hover); border-color: #38bdf8; color: #082f49; }
.tluo-mem-btn-sm { padding: 3px 9px; font-size: 12px; }
.tluo-mem-btn-primary { background: var(--tm-btn-strong); color: var(--tm-btn-ink); border-color: #38bdf8; font-weight: 650; }
.tluo-mem-btn-primary:hover:not(:disabled) { background: #7dd3fc; border-color: #38bdf8; color: #082f49; }
.tluo-mem-btn-danger { background: var(--tm-btn-bg); color: #991b1b; border-color: var(--tm-btn-border); }
.tluo-mem-btn-danger:hover:not(:disabled) { background: var(--tm-btn-hover); border-color: #38bdf8; color: #7f1d1d; }
.tluo-mem-btn-warn { background: var(--tm-btn-bg); color: #92400e; border-color: var(--tm-btn-border); }
.tluo-mem-btn-warn:hover:not(:disabled) { background: var(--tm-btn-hover); border-color: #38bdf8; color: #78350f; }
.tluo-mem-btn-ghost { border-color: #bae6fd; background: #eff6ff; color: #075985; }
.tluo-mem-btn-ghost:hover:not(:disabled) { background: var(--tm-btn-hover); border-color: var(--tm-btn-border); color: #082f49; }
.tluo-mem-btn:disabled, .tluo-mem-btn-primary:disabled, .tluo-mem-btn-danger:disabled, .tluo-mem-btn-warn:disabled, .tluo-mem-btn-ghost:disabled { background: #eff6ff; color: #475569; border-color: #bae6fd; opacity: 1; cursor: not-allowed; }
.tluo-mem-chip { display: inline-flex; align-items: center; max-width: 100%; padding: 1px 8px; border-radius: 999px; font-size: 11.5px; line-height: 1.65; border: 1px solid var(--tm-border); background: var(--tm-layer2); color: var(--tm-fg2); overflow-wrap: anywhere; }
.tluo-mem-chip-info { color: var(--tm-accent); background: color-mix(in srgb, var(--tm-accent) 9%, var(--tm-layer)); border-color: color-mix(in srgb, var(--tm-accent) 25%, transparent); }
.tluo-mem-chip-good { color: var(--tm-good); background: color-mix(in srgb, var(--tm-good) 9%, var(--tm-layer)); border-color: color-mix(in srgb, var(--tm-good) 25%, transparent); }
.tluo-mem-chip-warn { color: var(--tm-warn); background: color-mix(in srgb, var(--tm-warn) 10%, var(--tm-layer)); border-color: color-mix(in srgb, var(--tm-warn) 28%, transparent); }
.tluo-mem-chip-bad { color: var(--tm-bad); background: color-mix(in srgb, var(--tm-bad) 8%, var(--tm-layer)); border-color: color-mix(in srgb, var(--tm-bad) 25%, transparent); }
.tluo-mem-chips { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.tluo-mem-chips-tight { gap: 4px; margin-top: 4px; }
.tluo-mem-summary { display: flex; flex-direction: column; gap: 5px; max-width: 760px; font-size: 12.5px; }
.tluo-mem-summary-title { font-weight: 600; color: var(--dsw-alias-label-primary, #1f2328); font-size: 13px; }
.tluo-mem-summary .tluo-mem-muted { color: var(--dsw-alias-label-secondary, #57606a); }
.tluo-mem-summary .tluo-mem-chip { color: var(--dsw-alias-label-secondary, #57606a); }
.tluo-mem-field { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; min-width: 0; flex: 1 1 200px; }
.tluo-mem-field-label { font-weight: 600; color: var(--tm-fg2); }
.tluo-mem-input { width: 100%; min-width: 0; padding: 7px 9px; border: 1px solid var(--tm-border3); border-radius: 8px; background: var(--tm-bg); color: var(--tm-fg); font-size: 13px; line-height: 1.45; }
.tluo-mem-input::placeholder { color: var(--tm-fg3); }
.tluo-mem-input:disabled { opacity: .6; }
.tluo-mem-textarea { resize: vertical; min-height: 78px; line-height: 1.55; }
.tluo-mem-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; align-items: start; }
.tluo-mem-self-center { align-self: end; padding-bottom: 7px; }
.tluo-mem-quick-picks { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
.tluo-mem-quick { border: 1px dashed var(--tm-btn-border); background: #eff6ff; color: #075985; border-radius: 6px; padding: 1px 6px; font-size: 11px; cursor: pointer; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tluo-mem-quick:hover { background: var(--tm-btn-hover); border-style: solid; color: #082f49; }
.tluo-mem-item { gap: 8px; }
.tluo-mem-item-head { display: flex; flex-direction: column; gap: 5px; min-width: 0; flex: 1 1 240px; }
.tluo-mem-item-title { font-weight: 650; font-size: 13.5px; overflow-wrap: anywhere; }
.tluo-mem-item-content { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; line-height: 1.6; }
.tluo-mem-pre-wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
.tluo-mem-memory { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.tluo-mem-memory-title { font-weight: 600; font-size: 12.5px; overflow-wrap: anywhere; flex: 1 1 160px; min-width: 0; }
.tluo-mem-memory-content { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12.5px; line-height: 1.55; }
.tluo-mem-clamp { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.tluo-mem-note { font-size: 12px; color: var(--tm-fg2); background: var(--tm-layer2); border: 1px solid var(--tm-border); border-radius: 8px; padding: 7px 9px; white-space: pre-wrap; overflow-wrap: anywhere; }
.tluo-mem-warning-line { font-size: 12px; color: var(--tm-warn); }
.tluo-mem-meta-line { font-size: 11.5px; color: var(--tm-fg3); overflow-wrap: anywhere; }
.tluo-mem-empty { padding: 22px 16px; border: 1px dashed var(--tm-border3); border-radius: 10px; color: var(--tm-fg2); font-size: 12.5px; text-align: center; background: var(--tm-layer); }
.tluo-mem-kv { display: flex; flex-wrap: wrap; gap: 4px 14px; }
.tluo-mem-list-item { padding: 9px 11px; border: 1px solid var(--tm-border); border-radius: 9px; background: var(--tm-layer); display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.tluo-mem-run-row { padding: 9px 10px; border-bottom: 1px solid var(--tm-border); display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.tluo-mem-run-row:last-child { border-bottom: none; }
.tluo-mem-proposal { gap: 11px; }
.tluo-mem-proposal-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 10px; }
.tluo-mem-proposal-col { background: var(--tm-layer2); border: 1px solid var(--tm-border); border-radius: 10px; padding: 10px 11px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.tluo-mem-col-title { font-size: 11.5px; font-weight: 650; color: var(--tm-fg2); letter-spacing: .02em; }
.tluo-mem-decision { border-top: 1px dashed var(--tm-border3); padding-top: 10px; display: flex; flex-direction: column; gap: 9px; }
.tluo-mem-pre { margin: 0; padding: 10px 12px; border-radius: 9px; background: var(--tm-layer2); border: 1px solid var(--tm-border); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; line-height: 1.5; overflow: auto; max-height: 260px; white-space: pre-wrap; overflow-wrap: anywhere; }
.tluo-mem-config-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px 14px; flex-wrap: wrap; padding: 9px 12px; border: 1px solid var(--tm-border3); border-radius: 10px; background: var(--tm-layer); position: sticky; top: 0; z-index: 3; box-shadow: 0 2px 10px rgba(0,0,0,.06); }
.tluo-mem-config-bar-status { flex: 1 1 260px; min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
.tluo-mem-config-list { display: flex; flex-direction: column; }
.tluo-mem-config-row { display: grid; grid-template-columns: minmax(170px, 1.1fr) minmax(110px, .7fr) minmax(200px, 1.6fr); gap: 10px 16px; padding: 10px 0; border-bottom: 1px solid var(--tm-border); align-items: start; }
.tluo-mem-config-row:last-child { border-bottom: none; }
.tluo-mem-config-field { display: grid; grid-template-columns: minmax(185px, 1.05fr) minmax(180px, .8fr) minmax(220px, 1.65fr); gap: 8px 16px; padding: 12px 8px; margin: 0 -8px; border-bottom: 1px solid var(--tm-border); border-radius: 8px; align-items: start; }
.tluo-mem-config-field:last-child { border-bottom: none; }
.tluo-mem-config-field-dirty { background: var(--tm-layer2); box-shadow: inset 3px 0 0 var(--tm-warn); padding-left: 11px; }
.tluo-mem-config-field-model { grid-template-columns: minmax(185px, 1.05fr) minmax(260px, 1.15fr) minmax(200px, 1.25fr); }
.tluo-mem-config-name { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.tluo-mem-config-name code { color: var(--tm-fg3); }
.tluo-mem-config-control { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.tluo-mem-config-val { font-weight: 600; font-size: 12.5px; overflow-wrap: anywhere; }
.tluo-mem-config-desc { overflow-wrap: anywhere; min-width: 0; }
.tluo-mem-config-err { color: var(--tm-bad); font-size: 11.5px; line-height: 1.45; }
.tluo-mem-model-note { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; margin-bottom: 10px; border: 1px solid var(--tm-border); border-radius: 10px; background: var(--tm-layer2); }
.tluo-mem-model-note .tluo-mem-row { align-items: flex-start; }
.tluo-mem-model-note .tluo-mem-row > span { flex: 1 1 260px; min-width: 0; overflow-wrap: anywhere; }
.tluo-mem-model-manual { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.tluo-mem-model-manual .tluo-mem-input { flex: 1 1 130px; min-width: 100px; }
.tluo-mem-switch { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; font-size: 13px; padding: 6px 0; cursor: pointer; }
.tluo-mem-switch input { width: 16px; height: 16px; margin: 0; accent-color: var(--tm-accent); cursor: pointer; }
.tluo-mem-switch-disabled { opacity: .6; cursor: not-allowed; }
@media (max-width: 760px) { .tluo-mem-config-field { grid-template-columns: 1fr; gap: 6px; } .tluo-mem-config-row { grid-template-columns: 1fr 1fr; } .tluo-mem-config-desc { grid-column: 1 / -1; } .tluo-mem-card { padding: 12px; } }
.tluo-mem-status-strip { position: sticky; top: 0; z-index: 4; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 16px; padding: 9px 14px; border: 1px solid var(--tm-border); border-radius: 16px; background: var(--tm-layer); box-shadow: 0 2px 10px rgba(0,0,0,.05); font-size: 12px; }
.tluo-mem-status-strip-title { font-weight: 650; color: var(--tm-fg); }
.tluo-mem-status-role { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 5px 6px; min-width: 0; }
.tluo-mem-status-role-name { color: var(--tm-fg2); font-weight: 600; }
.tluo-mem-status-state { display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px; background: var(--tm-layer2); color: var(--tm-fg2); font-size: 11.5px; font-weight: 600; line-height: 1.55; }
.tluo-mem-status-batch { display: inline-flex; align-items: center; padding: 1px 7px; border: 1px solid #bae6fd; border-radius: 999px; background: #e0f2fe; color: #075985; font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums; line-height: 1.55; white-space: nowrap; }
.tluo-mem-status-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: 0 0 auto; }
.tluo-mem-status-busy { color: #047857; background: color-mix(in srgb, #10b981 13%, transparent); }
.tluo-mem-status-busy .tluo-mem-status-dot { animation: tluo-mem-status-pulse 1.5s ease-in-out infinite; }
.tluo-mem-status-queued { color: #b45309; background: color-mix(in srgb, #f59e0b 14%, transparent); }
.tluo-mem-status-bad { color: var(--tm-bad); background: color-mix(in srgb, var(--tm-bad) 9%, transparent); }
.tluo-mem-status-idle { color: var(--tm-fg2); }
.tluo-mem-status-idle .tluo-mem-status-dot { background: #94a3b8; }
    .tluo-mem-status-unknown .tluo-mem-status-dot { background: var(--tm-fg3); }
    .tluo-mem-status-last { color: var(--tm-fg3); font-size: 11.5px; }
    .tluo-mem-status-outcome-completed { color: #047857; }
    .tluo-mem-status-outcome-failed, .tluo-mem-status-outcome-partial { color: var(--tm-bad); }
    .tluo-mem-status-outcome-skipped { color: #b45309; }
    @keyframes tluo-mem-status-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .tluo-mem-status-busy .tluo-mem-status-dot { animation: none; } }
.tluo-mem-memory-bubbles { display: flex; flex-direction: column; gap: 9px; padding: 12px 14px 14px; border: 1px solid var(--tm-border); border-radius: 20px; background: var(--tm-layer2); }
.tluo-mem-memory-bubbles-title { font-size: 13px; font-weight: 650; color: var(--tm-fg2); }
.tluo-mem-memory-bubbles .tluo-mem-stat { border-radius: 16px; padding: 10px 13px; background: var(--tm-layer); box-shadow: 0 1px 2px rgba(0,0,0,.035); }
.tluo-mem-usage-chart { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; border-top: 1px solid var(--tm-border); min-width: 0; }
.tluo-mem-usage-chart-head { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.tluo-mem-usage-chart-title { margin: 0; font-size: 13px; font-weight: 650; line-height: 1.4; color: var(--tm-fg); }
.tluo-mem-usage-kinds { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; border-top: 1px solid var(--tm-border); min-width: 0; }
.tluo-mem-chart { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 0; align-items: end; padding: 12px 10px 8px; min-height: 0; border: 1px solid var(--tm-border); border-radius: 14px; background: color-mix(in srgb, var(--tm-fg3) 5%, transparent); box-shadow: inset 0 1px 3px rgba(15, 23, 42, .04); }
.tluo-mem-chart-day { display: flex; flex-direction: column; align-items: center; gap: 6px; min-width: 0; padding: 4px 4px 6px; border-radius: 10px; outline: none; transition: background .15s ease; }
.tluo-mem-chart-day:hover { background: color-mix(in srgb, var(--tm-accent) 6%, transparent); }
.tluo-mem-chart-today { background: color-mix(in srgb, var(--tm-accent) 8%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tm-accent) 20%, transparent); }
.tluo-mem-chart-day:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 1px; }
.tluo-mem-chart-total { min-height: 17px; font-size: 11.5px; font-weight: 600; color: var(--tm-fg2); font-variant-numeric: tabular-nums; letter-spacing: -.01em; white-space: nowrap; }
.tluo-mem-chart-today .tluo-mem-chart-total { color: var(--tm-fg); font-weight: 700; }
.tluo-mem-chart-track { position: relative; display: flex; align-items: flex-end; justify-content: center; width: 100%; height: 132px; background: transparent; }
.tluo-mem-chart-track::before { content: ''; position: absolute; inset: 0; z-index: 0; pointer-events: none; background-image: linear-gradient(to top, color-mix(in srgb, var(--tm-fg3) 16%, transparent) 1px, transparent 1px); background-size: 100% 25%; opacity: .78; }
.tluo-mem-chart-bar { position: relative; z-index: 1; display: flex; flex-direction: column-reverse; width: 62%; max-width: 82px; min-width: 14px; border-radius: 7px 7px 2px 2px; overflow: hidden; box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .04); }
.tluo-mem-chart-seg { display: block; flex: 0 0 auto; width: 100%; }
.tluo-mem-chart-date { font-size: 11.5px; color: var(--tm-fg2); font-variant-numeric: tabular-nums; }
.tluo-mem-chart-today .tluo-mem-chart-date { color: var(--tm-fg); font-weight: 650; }
.tluo-mem-chart-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 14px; font-size: 11.5px; color: var(--tm-fg2); }
.tluo-mem-chart-legend-item { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.tluo-mem-chart-swatch { width: 9px; height: 9px; border-radius: 3px; flex: 0 0 auto; }
.tluo-mem-duty-s1 { background: #3b82f6; }
.tluo-mem-duty-idle { background: #10b981; }
.tluo-mem-duty-backlog { background: #f59e0b; }
.tluo-mem-duty-timer { background: #8b5cf6; }
.tluo-mem-duty-other { background: #94a3b8; }
.tluo-mem-query-panel { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border: 1px solid var(--tm-border); border-radius: 12px; background: var(--tm-layer); min-width: 0; }
.tluo-mem-query-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(148px, 1fr)); gap: 10px; align-items: end; min-width: 0; }
.tluo-mem-query-grid .tluo-mem-field { flex: none; min-width: 0; }
.tluo-mem-query-reset { display: flex; align-items: flex-end; padding-bottom: 1px; }
.tluo-mem-query-table-wrap { width: 100%; overflow-x: auto; border: 1px solid var(--tm-border); border-radius: 12px; background: var(--tm-layer); -webkit-overflow-scrolling: touch; }
.tluo-mem-query-table { width: 100%; min-width: 1040px; border-collapse: separate; border-spacing: 0; table-layout: fixed; }
.tluo-mem-query-table th { padding: 9px 8px; background: var(--tm-layer2); border-bottom: 1px solid var(--tm-border); color: var(--tm-fg2); font-size: 11.5px; font-weight: 600; text-align: left; white-space: nowrap; }
.tluo-mem-query-table td { padding: 10px 8px; border-bottom: 1px solid var(--tm-border); font-size: 12.5px; line-height: 1.5; vertical-align: middle; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tluo-mem-query-table th:first-child, .tluo-mem-query-table td:first-child { padding-left: 12px; }
.tluo-mem-query-table th:last-child, .tluo-mem-query-table td:last-child { padding-right: 12px; }
.tluo-mem-query-table tbody tr:last-child td { border-bottom: none; }
.tluo-mem-pager { display: flex; align-items: center; justify-content: space-between; gap: 10px 16px; flex-wrap: wrap; padding: 9px 12px; border: 1px solid var(--tm-border); border-radius: 12px; background: var(--tm-layer); }
.tluo-mem-pager-info { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; min-width: 0; font-size: 12px; line-height: 1.6; color: var(--tm-fg2); font-variant-numeric: tabular-nums; }
.tluo-mem-pager-count { color: var(--tm-fg); font-weight: 600; }
.tluo-mem-pager-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.tluo-mem-pager-size { display: inline-flex; align-items: center; gap: 5px; color: var(--tm-fg2); font-size: 12px; white-space: nowrap; }
.tluo-mem-pager-select { width: auto; min-width: 58px; height: 28px; padding: 3px 8px; font-size: 12px; }
.tluo-mem-pager-page { display: inline-flex; align-items: center; justify-content: center; min-width: 30px; height: 28px; padding: 0 8px; border: 1px solid var(--tm-btn-border); border-radius: 8px; background: var(--tm-btn-strong); color: var(--tm-btn-ink); font-size: 12px; font-weight: 650; font-variant-numeric: tabular-nums; }
.tluo-mem-query-row:hover td { background: var(--tm-layer2); }
.tluo-mem-query-row-inactive td { color: var(--tm-fg2); }
.tluo-mem-query-row-inactive .tluo-mem-col-summary .tluo-mem-cell-ellipsis { opacity: .72; }
.tluo-mem-col-origin { width: 68px; }
.tluo-mem-col-domain { width: 84px; }
.tluo-mem-col-project { width: 140px; }
.tluo-mem-col-confidence { width: 72px; font-variant-numeric: tabular-nums; }
.tluo-mem-col-status { width: 138px; }
.tluo-mem-col-updated { width: 126px; color: var(--tm-fg2); font-variant-numeric: tabular-nums; }
.tluo-mem-col-actions { width: 214px; }
.tluo-mem-col-summary { width: auto; }
.tluo-mem-cell-ellipsis { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tluo-mem-summary-ellipsis { color: var(--tm-fg); font-weight: 550; }
.tluo-mem-origin-badge { display: inline-flex; align-items: center; justify-content: center; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--tm-border); font-size: 11px; line-height: 1.6; white-space: nowrap; }
.tluo-mem-origin-owner { color: var(--tm-accent); border-color: color-mix(in srgb, var(--tm-accent) 32%, var(--tm-border)); background: color-mix(in srgb, var(--tm-accent) 9%, transparent); font-weight: 600; }
.tluo-mem-origin-derived { color: var(--tm-fg2); background: var(--tm-layer2); }
.tluo-mem-origin-pinned { color: #6d28d9; border-color: color-mix(in srgb, #8b5cf6 36%, var(--tm-border)); background: color-mix(in srgb, #8b5cf6 11%, transparent); font-weight: 600; }
.tluo-mem-query-actions { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; }
.tluo-mem-modal-backdrop { position: fixed; inset: 0; z-index: 100000; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(15, 23, 42, .46); -webkit-backdrop-filter: blur(2px); backdrop-filter: blur(2px); }
.tluo-mem-modal { display: flex; flex-direction: column; width: min(760px, 100%); max-height: calc(100vh - 48px); overflow: hidden; border: 1px solid var(--tm-border3); border-radius: 14px; background: var(--tm-layer); color: var(--tm-fg); box-shadow: 0 24px 64px rgba(0, 0, 0, .3); }
.tluo-mem-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 18px 20px 14px; border-bottom: 1px solid var(--tm-border); flex: 0 0 auto; }
.tluo-mem-modal-title-wrap { min-width: 0; flex: 1 1 auto; }
.tluo-mem-modal-title { margin: 2px 0 4px; font-size: 16px; font-weight: 650; line-height: 1.5; overflow-wrap: anywhere; }
.tluo-mem-modal-close { flex: 0 0 auto; width: 30px; height: 30px; padding: 0; border: 1px solid var(--tm-btn-border); border-radius: 8px; background: var(--tm-btn-bg); color: var(--tm-btn-ink); font-size: 19px; line-height: 1; cursor: pointer; }
.tluo-mem-modal-close:hover { background: var(--tm-btn-hover); border-color: #38bdf8; color: #082f49; }
.tluo-mem-modal-close:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 2px; }
.tluo-mem-modal-body { display: flex; flex-direction: column; gap: 14px; padding: 16px 20px 20px; overflow-y: auto; flex: 1 1 auto; min-height: 0; overscroll-behavior: contain; }
.tluo-mem-detail-heading { margin: 0 0 6px; font-size: 12.5px; font-weight: 650; color: var(--tm-fg2); }
.tluo-mem-detail-content { padding: 12px 14px; border: 1px solid var(--tm-border); border-radius: 10px; background: var(--tm-layer2); font-size: 13px; line-height: 1.75; white-space: pre-wrap; overflow-wrap: anywhere; }
.tluo-mem-detail-grid { margin: 0; display: flex; flex-direction: column; border-top: 1px solid var(--tm-border); }
.tluo-mem-detail-row { display: grid; grid-template-columns: 132px minmax(0, 1fr); gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--tm-border); font-size: 12.5px; line-height: 1.6; }
.tluo-mem-detail-row dt { color: var(--tm-fg2); }
.tluo-mem-detail-row dd { margin: 0; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.tluo-mem-owner-panel { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px 14px; border: 1px solid var(--tm-btn-border); border-radius: 12px; background: color-mix(in srgb, var(--tm-btn-bg) 28%, var(--tm-layer)); }
.tluo-mem-owner-panel h4 { margin: 0; color: var(--tm-fg); font-size: 13.5px; font-weight: 650; }
.tluo-mem-owner-panel .tluo-mem-muted { margin: 0; }
.tluo-mem-owner-grid { display: grid; grid-template-columns: minmax(130px, .8fr) minmax(200px, 1.2fr); gap: 9px 12px; align-items: start; }
.tluo-mem-owner-field-wide { grid-column: 1 / -1; }
.tluo-mem-owner-divider { height: 1px; background: var(--tm-border); }
.tluo-mem-owner-error { padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--tm-bad) 38%, transparent); border-radius: 8px; background: color-mix(in srgb, var(--tm-bad) 8%, var(--tm-layer)); color: var(--tm-bad); font-size: 12px; overflow-wrap: anywhere; }
.tluo-mem-owner-feedback { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 11px; border: 1px solid var(--tm-border); border-radius: 10px; background: var(--tm-layer); }
.tluo-mem-owner-feedback .tluo-mem-btn[aria-pressed="true"] { border-color: #0369a1; background: #bae6fd; color: #082f49; font-weight: 700; }
.tluo-mem-owner-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.tluo-mem-owner-actions-split { justify-content: space-between; }
.tluo-mem-back-top { position: fixed; right: 24px; bottom: 24px; z-index: 95000; display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 14px 0 11px; border: 1px solid var(--tm-btn-border); border-radius: 999px; background: var(--tm-btn-bg); color: var(--tm-btn-ink); font: inherit; font-size: 12.5px; font-weight: 650; line-height: 1.4; box-shadow: 0 6px 20px rgba(15, 23, 42, .18); cursor: pointer; transition: background .15s ease, box-shadow .15s ease, transform .15s ease; }
.tluo-mem-back-top:hover { background: var(--tm-btn-hover); border-color: #38bdf8; color: #082f49; box-shadow: 0 8px 24px rgba(15, 23, 42, .24); transform: translateY(-1px); }
.tluo-mem-back-top:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 2px; }
.tluo-mem-back-top-arrow { color: #0369a1; font-size: 15px; line-height: 1; font-weight: 700; }
@media (prefers-reduced-motion: reduce) { .tluo-mem-back-top { transition: none; } .tluo-mem-back-top:hover { transform: none; } }
.tluo-mem-kind-panel { display: flex; justify-content: center; align-items: flex-start; min-width: 0; position: relative; }
.tluo-mem-kind-visual { display: flex; flex-direction: column; align-items: center; gap: 5px; min-width: 0; padding-top: 2px; }
.tluo-mem-kind-donut { position: relative; width: 336px; height: 336px; max-width: 100%; flex: 0 0 auto; }
.tluo-mem-kind-svg { display: block; width: 100%; height: 100%; overflow: visible; border-radius: 50%; cursor: default; }
.tluo-mem-kind-svg:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 3px; }
.tluo-mem-kind-track { stroke: var(--tm-layer2); }
.tluo-mem-kind-slice { stroke: var(--tm-kind, #94a3b8); stroke-linecap: butt; pointer-events: stroke; transition: opacity .16s ease, stroke-width .16s ease; }
.tluo-mem-kind-donut:hover .tluo-mem-kind-slice { opacity: .7; }
.tluo-mem-kind-donut:hover .tluo-mem-kind-slice:hover { opacity: 1; stroke-width: 22px; }
.tluo-mem-kind-center { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; padding: 0 24px; text-align: center; pointer-events: none; }
.tluo-mem-kind-center-value { max-width: 100%; color: var(--tm-fg); font-size: 32px; font-weight: 700; line-height: 1.15; white-space: nowrap; font-variant-numeric: tabular-nums; }
.tluo-mem-kind-center-label { max-width: 100%; color: var(--tm-fg2); font-size: 14px; line-height: 1.35; white-space: nowrap; }
.tluo-mem-kind-tooltip { position: absolute; top: calc(100% + 14px); left: 50%; transform: translateX(-50%); z-index: 40; width: max-content; max-width: min(320px, calc(100vw - 56px)); padding: 10px 12px; border: 1px solid var(--tm-border3); border-radius: 10px; background: var(--tm-layer); color: var(--tm-fg); box-shadow: 0 8px 24px rgba(15, 23, 42, .2); font-size: 11.5px; line-height: 1.55; text-align: left; font-variant-numeric: tabular-nums; pointer-events: none; animation: tluo-mem-kind-tip-in .12s ease-out; }
@keyframes tluo-mem-kind-tip-in { from { opacity: 0; } to { opacity: 1; } }
.tluo-mem-kind-tip-title { padding-bottom: 6px; margin-bottom: 2px; border-bottom: 1px solid var(--tm-border); color: var(--tm-fg); font-size: 11.5px; font-weight: 650; }
.tluo-mem-kind-tip-item { min-width: 0; padding-top: 6px; }
.tluo-mem-kind-tip-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.tluo-mem-kind-dot { width: 9px; height: 9px; border-radius: 3px; flex: 0 0 auto; background: var(--tm-kind, #94a3b8); }
.tluo-mem-kind-tip-name { flex: 1 1 auto; min-width: 0; color: var(--tm-fg); font-size: 12px; font-weight: 650; line-height: 1.45; overflow-wrap: anywhere; }
.tluo-mem-kind-tip-share { flex: 0 0 auto; padding: 1px 6px; border-radius: 999px; background: var(--tm-layer2); color: var(--tm-fg); font-size: 10.5px; font-weight: 650; line-height: 1.5; }
.tluo-mem-kind-tip-line { color: var(--tm-fg2); font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.tluo-mem-kind-tip-breakdown { color: var(--tm-fg3); font-size: 10.5px; line-height: 1.55; }
.tluo-mem-kind-tone-0 { --tm-kind: #2563eb; }
.tluo-mem-kind-tone-1 { --tm-kind: #059669; }
.tluo-mem-kind-tone-2 { --tm-kind: #d97706; }
.tluo-mem-kind-tone-3 { --tm-kind: #7c3aed; }
.tluo-mem-kind-tone-4 { --tm-kind: #db2777; }
.tluo-mem-kind-tone-5 { --tm-kind: #0891b2; }
.tluo-mem-kind-tone-6 { --tm-kind: #65a30d; }
.tluo-mem-kind-tone-7 { --tm-kind: #ea580c; }
.tluo-mem-kind-tone-8 { --tm-kind: #4f46e5; }
.tluo-mem-kind-tone-9 { --tm-kind: #0d9488; }
.tluo-mem-kind-tone-10 { --tm-kind: #c026d3; }
.tluo-mem-kind-tone-11 { --tm-kind: #475569; }
.tluo-mem-kind-tone-12 { --tm-kind: #dc2626; }
.tluo-mem-kind-tone-13 { --tm-kind: #a16207; }
.tluo-mem-kind-tone-14 { --tm-kind: #0369a1; }
.tluo-mem-kind-tone-15 { --tm-kind: #9333ea; }
@media (max-width: 760px) {
  .tluo-mem-status-strip { position: static; gap: 5px 10px; padding: 8px 10px; border-radius: 12px; }
  .tluo-mem-memory-bubbles { padding: 10px; border-radius: 16px; }
  .tluo-mem-chart { gap: 0; min-height: 0; padding: 10px 4px 6px; border-radius: 12px; }
  .tluo-mem-chart-day { padding: 4px 2px 6px; }
  .tluo-mem-chart-track { height: 112px; }
  .tluo-mem-chart-total { font-size: 10px; }
  .tluo-mem-chart-legend-item { white-space: normal; }
  .tluo-mem-query-grid { grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); }
  .tluo-mem-modal-backdrop { padding: 12px; }
  .tluo-mem-modal { max-height: calc(100vh - 24px); }
  .tluo-mem-modal-head { padding: 14px 14px 10px; }
  .tluo-mem-modal-body { padding: 12px 14px 16px; }
  .tluo-mem-detail-row { grid-template-columns: 1fr; gap: 2px; }
  .tluo-mem-owner-grid { grid-template-columns: 1fr; }
  .tluo-mem-owner-actions { align-items: stretch; }
  .tluo-mem-owner-actions-split { flex-direction: column; }
  .tluo-mem-back-top { right: 12px; bottom: 12px; }
  .tluo-mem-pager { padding: 9px 10px; }
  .tluo-mem-kind-donut { width: 312px; height: 312px; }
}
@media (prefers-reduced-motion: reduce) { .tluo-mem-kind-slice { transition: none; } .tluo-mem-kind-tooltip { animation: none; } }
@media (prefers-reduced-motion: reduce) { .tluo-mem-chart-day { transition: none; } }
.tluo-mem-lang { display: inline-flex; align-items: center; gap: 6px; color: #334155; font-size: 12px; white-space: nowrap; }
.tluo-mem-lang-label { color: #64748b; }
.tluo-mem-lang-select { min-height: 28px; border: 1px solid #7dd3fc; border-radius: 8px; background: #e0f2fe; color: #0c4a6e; padding: 3px 7px; font: inherit; font-weight: 650; cursor: pointer; }
.tluo-mem-lang-select:focus-visible { outline: 2px solid var(--tm-accent); outline-offset: 2px; }
.tluo-approval-notice-layer { position: fixed; right: 20px; bottom: calc(68px + env(safe-area-inset-bottom, 0px)); z-index: 20; display: flex; justify-content: flex-end; max-width: calc(100vw - 32px); pointer-events: none; }
.tluo-approval-notice { --ta-fg: var(--dsw-alias-label-primary, #1f2328); --ta-fg2: var(--dsw-alias-label-secondary, #57606a); --ta-bg: var(--dsw-alias-bg-layer-1, #ffffff); --ta-border: var(--dsw-alias-border-l3, rgba(0, 0, 0, .14)); --ta-link: var(--dsw-alias-state-business-primary, #0369a1); display: flex; align-items: center; gap: 6px; min-width: 0; max-width: min(360px, calc(100vw - 32px)); padding: 7px 8px 7px 10px; border: 1px solid var(--ta-border); border-radius: 14px; background: var(--ta-bg); color: var(--ta-fg); box-shadow: 0 10px 28px rgba(15, 23, 42, .16), 0 2px 6px rgba(15, 23, 42, .08); font: inherit; font-size: 12.5px; line-height: 1.45; pointer-events: auto; transition: opacity .2s ease, transform .2s ease; }
.tluo-approval-notice[data-phase="toast"] { flex-direction: column; align-items: stretch; gap: 7px; padding: 11px 12px 10px; border-radius: 16px; box-shadow: 0 16px 42px rgba(15, 23, 42, .2), 0 3px 10px rgba(15, 23, 42, .08); }
.tluo-approval-notice[data-phase="collapsing"] { opacity: 0; transform: translateY(6px) scale(.975); pointer-events: none; }
.tluo-approval-notice-main { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; padding: 0; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.tluo-approval-notice-main:focus-visible, .tluo-approval-notice-read:focus-visible { outline: 2px solid var(--ta-link); outline-offset: 2px; }
.tluo-approval-notice-icon { flex: 0 0 auto; display: block; color: var(--ta-link); }
.tluo-approval-notice-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.tluo-approval-notice-title { font-weight: 600; color: var(--ta-fg); overflow-wrap: anywhere; }
.tluo-approval-notice-breakdown { color: var(--ta-fg2); font-size: 11.5px; line-height: 1.4; }
.tluo-approval-notice-actions { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.tluo-approval-notice[data-phase="toast"] .tluo-approval-notice-actions { justify-content: flex-end; gap: 8px; }
.tluo-approval-notice-countdown { margin-right: auto; color: var(--ta-fg2); font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.tluo-approval-notice-read { flex: 0 0 auto; padding: 4px 6px; border: 0; border-radius: 7px; background: transparent; color: var(--ta-link); font: inherit; font-size: 12px; font-weight: 650; line-height: 1.35; white-space: nowrap; cursor: pointer; }
.tluo-approval-notice-read:hover, .tluo-approval-notice-main:hover .tluo-approval-notice-title { background: color-mix(in srgb, var(--ta-link) 8%, transparent); }
.tluo-approval-notice-main:hover .tluo-approval-notice-title { background: transparent; color: var(--ta-link); }
.tluo-approval-notice button:disabled { cursor: default; opacity: .75; }
@media (max-width: 480px) {
  .tluo-approval-notice-layer { right: 12px; bottom: calc(64px + env(safe-area-inset-bottom, 0px)); max-width: calc(100vw - 24px); }
  .tluo-approval-notice { max-width: calc(100vw - 24px); }
}
@media (prefers-reduced-motion: reduce) { .tluo-approval-notice { transition: none; } }
`;

    const inject = ['slots', 'locale', 'layout'];

    function apply(ctx) {
      setHostUiLanguage(readHostUiLanguage(ctx));
      let lastEntryState = { sidebarEntry: true, settingsEntry: false };
      let styleEl = null;
      if (typeof document !== 'undefined' && document.head && !document.getElementById('tluo-mem-settings-style')) {
        const style = document.createElement('style');
        style.id = 'tluo-mem-settings-style';
        style.textContent = STYLE;
        document.head.appendChild(style);
        styleEl = style;
      }

      // 兜底入口：插件详情页的行配置页始终保留，不受 uiSidebarEntry / uiSettingsEntry 两个开关影响。
      ctx.slots.inject('plugins.row.config', () =>
        ctx.slots.register(
          { name: 'plugins.row.config', key: 'dsh-tluo-memory#tluo-memory' },
          (slotProps) => (slotProps && slotProps.view === 'summary' ? h(MemorySummary) : h(MemoryPanel)),
        ),
      );

      const disposers = { sidebar: [], settings: [], overlay: [] };
      let disposed = false;

      function disposeGroup(group) {
        const list = disposers[group] || [];
        disposers[group] = [];
        for (const dispose of list) {
          try {
            if (typeof dispose === 'function') dispose();
            else if (dispose && typeof dispose.dispose === 'function') dispose.dispose();
          } catch (err) {
            // 卸载一个入口失败不应阻塞另一个入口或后续轮询。
          }
        }
      }

      function registerSidebar() {
        if (disposers.sidebar.length) return;
        disposers.sidebar.push(ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: ENTRY_PANEL_ID }, MemoryEntryPage),
        ));
        disposers.sidebar.push(ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: ENTRY_PANEL_ID, order: 40, label: () => T(ENTRY_LABEL) },
            MemorySidebarIcon,
          ),
        ));
      }

      function registerSettings() {
        if (disposers.settings.length) return;
        disposers.settings.push(ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: ENTRY_PANEL_ID, order: 40, label: () => T(ENTRY_LABEL) },
            MemorySettingsPage,
          ),
        ));
      }

      function applyEntryState(state) {
        if (disposed || !state || typeof state !== 'object') return;
        lastEntryState = state;
        if (state.sidebarEntry !== false) registerSidebar();
        else disposeGroup('sidebar');
        if (state.settingsEntry === true) registerSettings();
        else disposeGroup('settings');
      }

      async function syncEntryState() {
        try {
          applyEntryState(await rpc('ui.entryState'));
        } catch (err) {
          // 宿主桥暂时不可用（重启/断网）时保留上一次成功的状态；初始默认是侧栏开、设置关。
        }
      }

      // 默认先按侧栏开、设置关注册；拿到宿主真实配置后再对齐。
      applyEntryState({ sidebarEntry: true, settingsEntry: false });
      // 审批轻提示挂在 DSH 的全局浮层，不依赖侧栏/设置入口是否开启；
      // 仅跟随当前宿主页面，不调用系统通知、不申请权限。
      disposers.overlay.push(ctx.slots.inject('shell.overlay', () => ctx.slots.register(
        { name: 'shell.overlay', id: 'tluo-memory.approval-notices', order: 40 },
        () => h(ApprovalNoticesOverlay, { ctx }),
      )));
      void syncEntryState();

      if (typeof ctx.effect === 'function') {
        ctx.effect(() => {
          const timer = setInterval(() => {
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void syncEntryState();
          }, ENTRY_POLL_MS);
          const stopLanguage = subscribeUiLanguage(() => {
            if (disposed) return;
            // Slot labels are plain functions in the host. Re-register only the host-owned entries
            // so the sidebar/settings labels follow a manual panel-language choice too.
            disposeGroup('sidebar');
            disposeGroup('settings');
            applyEntryState(lastEntryState);
          });
          let stopHostLocale = null;
          try {
            if (ctx.locale && typeof ctx.locale.subscribe === 'function') {
              const off = ctx.locale.subscribe((snapshot) => {
                if (snapshot && typeof snapshot === 'object' && snapshot.active != null) setHostUiLanguage(snapshot);
                else setHostUiLanguage(readHostUiLanguage(ctx));
              });
              stopHostLocale = typeof off === 'function' ? off : (off && typeof off.dispose === 'function' ? () => off.dispose() : null);
            } else if (typeof ctx.on === 'function') {
              const off = ctx.on('locale/change', (snapshot) => {
                if (snapshot && typeof snapshot === 'object' && snapshot.active != null) setHostUiLanguage(snapshot);
                else setHostUiLanguage(readHostUiLanguage(ctx));
              });
              stopHostLocale = typeof off === 'function' ? off : (off && typeof off.dispose === 'function' ? () => off.dispose() : null);
            }
          } catch (err) { /* Locale events are optional; system language remains the fallback. */ }
          return () => {
            disposed = true;
            clearInterval(timer);
            stopLanguage();
            if (stopHostLocale) { try { stopHostLocale(); } catch (err) { /* already disposed */ } }
            disposeGroup('sidebar');
            disposeGroup('settings');
            disposeGroup('overlay');
            pendingApprovalFilter = null;
            if (styleEl) {
              try {
                if (typeof styleEl.remove === 'function') styleEl.remove();
                else if (styleEl.parentNode && typeof styleEl.parentNode.removeChild === 'function') styleEl.parentNode.removeChild(styleEl);
              } catch (err) {
                // 样式节点可能已随宿主卸载而移除。
              }
              styleEl = null;
            }
          };
        });
      }
    }

    return { apply, inject };
  },
});
