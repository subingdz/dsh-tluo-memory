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
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const RPC_URL = '/api/tluo-memory/rpc';
    const TAB_IDS = ['overview', 'memories', 'pins', 'proposals', 'feedback', 'runs', 'forget', 'config'];
    const TABS = [
      { id: 'overview', label: '总览' },
      { id: 'memories', label: '记忆' },
      { id: 'pins', label: '置顶' },
      { id: 'proposals', label: '合并申请' },
      { id: 'feedback', label: '反馈观察' },
      { id: 'runs', label: '整理运行' },
      { id: 'forget', label: '遗忘清理' },
      { id: 'config', label: '运行配置' },
    ];
    const ENTRY_PANEL_ID = 'dsh-tluo-memory';
    const ENTRY_LABEL = '长期记忆';
    const ENTRY_POLL_MS = 4000;

    const SCOPE_LABEL = { global: '全局', workspace: '工作区', session: '会话' };
    const VALIDITY_LABEL = { valid: '有效', stale: '已过时', invalid: '已失效' };
    const RECALL_LABEL = { active: '常驻 A', passive: '按需 B', unlisted: '未列入索引' };
    const RUN_STATUS = { completed: '已完成', partial: '部分完成', failed: '失败', skipped: '已跳过', running: '运行中', queued: '排队中' };
    const ROLE_LABEL = { idle: '会话整理', backlog: '工作区整理', timer: '全库整理' };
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
        throw new Error('无法连接宿主设置桥：' + ((err && err.message) || String(err)));
      }
      let body = null;
      try {
        body = await response.json();
      } catch (err) {
        throw new Error('宿主设置桥返回了非 JSON 响应（HTTP ' + response.status + '）');
      }
      if (!response.ok || !body || body.ok !== true) {
        throw new Error((body && body.error) || ('请求失败（HTTP ' + response.status + '）'));
      }
      return body.value;
    }

    function fmtDate(ts) {
      if (!ts) return '—';
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '—';
      return d.toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function fmtAgo(ts) {
      if (!ts) return '从未';
      const diff = Date.now() - Number(ts);
      if (!Number.isFinite(diff)) return '—';
      if (diff < 0) return '刚刚';
      if (diff < 60000) return '刚刚';
      if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
      if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
      return Math.floor(diff / 86400000) + ' 天前';
    }

    function fmtDuration(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n < 0) return '—';
      if (n < 1000) return Math.round(n) + ' ms';
      if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + ' 秒';
      const m = Math.floor(n / 60000);
      const s = Math.round((n % 60000) / 1000);
      return m + ' 分 ' + s + ' 秒';
    }

    function fmtInterval(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n < 0) return '—';
      if (n >= 86400000) return (n / 86400000).toFixed(n % 86400000 === 0 ? 0 : 1) + ' 天';
      if (n >= 3600000) return (n / 3600000).toFixed(n % 3600000 === 0 ? 0 : 1) + ' 小时';
      if (n >= 60000) return (n / 60000).toFixed(0) + ' 分钟';
      return (n / 1000).toFixed(0) + ' 秒';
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
      return Number.isFinite(n) ? Math.max(0, Math.round(n)).toLocaleString('zh-CN') : '0';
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
      if (key.startsWith('tool:')) return '工具 · ' + key.slice(5).split('+').join(' / ');
      return key;
    }

    function usageLine(u) {
      if (!u) return '尚未记账';
      return fmtTokens(u.tokens) + ' tokens · ' + fmtCount(u.calls) + ' 次 · 输入 ' + fmtTokens(u.inputTokens) + ' · 输出 ' + fmtTokens(u.outputTokens) + ' · 缓存读 ' + fmtTokens(u.cacheReadTokens) + ' · 缓存写 ' + fmtTokens(u.cacheWriteTokens);
    }

    function kindLine(byKind) {
      return Object.entries(byKind || {})
        .sort((a, b) => (Number(b[1]?.tokens) || 0) - (Number(a[1]?.tokens) || 0))
        .map(([kind, u]) => kindLabel(kind) + ' ' + fmtTokens(u?.tokens) + ' tokens / ' + fmtCount(u?.calls) + ' 次')
        .join('；');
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
      const kindText = row => row.label + '：今日占比 ' + row.share + '，' + fmtTokens(row.dayTokens) + ' tokens / ' + fmtCount(row.dayCalls) + ' 次' +
        '；本月 ' + fmtTokens(row.monthTokens) + ' tokens / ' + fmtCount(row.month.calls) + ' 次' +
        (row.dayCalls > 0
          ? '；今日输入 ' + fmtTokens(row.day.inputTokens) + ' / 输出 ' + fmtTokens(row.day.outputTokens) +
            ' / 缓存读 ' + fmtTokens(row.day.cacheReadTokens) + ' / 缓存写 ' + fmtTokens(row.day.cacheWriteTokens)
          : '');
      const chartLabel = dayTotal > 0
        ? '今日各环节 token 分布环形图：' + rows.map(kindText).join('；')
        : '今日各环节 token 分布环形图：今日尚无已记账的 tokens' +
          (rows.some((row) => row.monthTokens > 0) ? '；本月有记录：' + rows.map(kindText).join('；') : '');

      const hoveredRow = hoveredKind ? rows.find((row) => row.kind === hoveredKind) || null : null;
      const tipRows = hoveredRow ? [hoveredRow] : rows;
      const tipTitle = hoveredRow ? null : '今日合计 ' + fmtTokens(dayTotal) + ' tokens · ' + fmtCount(dayCalls) + ' 次';
      const hasMonthlyOnly = rows.some((row) => row.dayTokens === 0 && row.monthTokens > 0);
      const centerLabel = slices.length > 0
        ? fmtCount(dayCalls) + ' 次 · 悬停看明细'
        : hasMonthlyOnly ? fmtCount(dayCalls) + ' 次 · 聚焦看本月' : fmtCount(dayCalls) + ' 次';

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
                    h('div', { className: 'tluo-mem-kind-tip-line' }, '今日 ' + fmtTokens(row.day.tokens) + ' tokens / ' + fmtCount(row.day.calls) + ' 次'),
                    h('div', { className: 'tluo-mem-kind-tip-line' }, '本月 ' + fmtTokens(row.month.tokens) + ' tokens / ' + fmtCount(row.month.calls) + ' 次'),
                    row.dayCalls > 0
                      ? h('div', { className: 'tluo-mem-kind-tip-line tluo-mem-kind-tip-breakdown' },
                          '今日输入 ' + fmtTokens(row.day.inputTokens) + ' · 输出 ' + fmtTokens(row.day.outputTokens) +
                          ' · 缓存读 ' + fmtTokens(row.day.cacheReadTokens) + ' · 缓存写 ' + fmtTokens(row.day.cacheWriteTokens))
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
      const label = orphaned ? '已中断' : (RUN_RESULT_LABEL[run.status] || run.status || '结果未知');
      const tone = run.status === 'completed' ? 'completed' : run.status === 'partial' ? 'partial' : run.status === 'failed' ? 'failed' : 'skipped';
      return { label, tone, orphaned: orphaned || null };
    }

    // 仅当一次任务确实是多批中的一批才展示“第 N/M 批”；单批与旧记录不占位置。
    function runBatch(batch) {
      if (!batch || typeof batch !== 'object') return null;
      const index = batch.index, total = batch.total;
      if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 2 || index > total) return null;
      return { index, total, label: '第 ' + index + '/' + total + ' 批' };
    }

    function roleStatus(s2, id, recentRuns) {
      const snapshot = s2 && s2.snapshot;
      const slot = snapshot && typeof snapshot === 'object' && snapshot[id] && typeof snapshot[id] === 'object' ? snapshot[id] : null;
      const last = lastFinishedRoleRun(s2, id, recentRuns);
      const lastResult = runOutcome(last);
      if (!slot) return { text: '未知', tone: 'unknown', last, lastResult, known: false };
      const busy = slot.busy === true;
      const queued = Math.max(0, Number(slot.queued) || 0);
      // 这里只表达当前进程此刻在做什么；上次成功/失败/中断单独从持久化 run 读取。
      if (busy) return { text: queued > 0 ? '运行中 · 排队 ' + queued : '运行中', tone: 'busy', batch: runBatch(slot.batch), last, lastResult, known: true };
      if (queued > 0) return { text: '排队 ' + queued + ' 项', tone: 'queued', batch: null, last, lastResult, known: true };
      return { text: '空闲', tone: 'idle', batch: null, last, lastResult, known: true };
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
            ? '上次运行' + (info.lastResult ? info.lastResult.label : '结果未知') + '；开始 ' + fmtDate(last.startedAt)
              + (lastBatch ? '；' + lastBatch.label : '')
              + (info.lastResult && info.lastResult.orphaned
                ? '；进程重启时发现该次运行尚未收尾，实际结束时间未知（发现于 ' + fmtDate(last.orphanedAt) + '）'
                : last.endedAt
                  ? '；结束 ' + fmtDate(last.endedAt) + '；用时 ' + fmtDuration(last.endedAt - last.startedAt)
                  : '')
              + (last.detail ? '；' + last.detail : '')
            : '尚无已结束的运行记录';
          const currentBatch = info.batch ? '；' + info.batch.label : '';
          const title = role.label + '：当前' + info.text + currentBatch + (!info.known ? '（当前进程未提供该任务状态）' : '') + '；' + lastTitle;
          return h('span', { className: 'tluo-mem-status-role', key: role.id, title },
            h('span', { className: 'tluo-mem-status-role-name' }, role.label),
            h('span', { className: 'tluo-mem-status-state tluo-mem-status-' + info.tone },
              h('span', { className: 'tluo-mem-status-dot', 'aria-hidden': 'true' }),
              info.text),
            info.batch
              ? h('span', { className: 'tluo-mem-status-batch', title: '本轮分批运行 · ' + info.batch.label }, info.batch.label)
              : null,
            h('span', { className: 'tluo-mem-status-last' + (info.lastResult ? ' tluo-mem-status-outcome-' + info.lastResult.tone : '') },
              info.lastResult && last
                ? '上次运行 ' + info.lastResult.label + (lastBatch ? ' · ' + lastBatch.label : '') + ' · ' + fmtAgo(last.startedAt)
                : '尚无已结束运行'));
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
          return t > 0 ? d.label + ' ' + fmtTokens(t) + ' tokens（' + fmtCount(c.calls) + ' 次）' : '';
        }).filter(Boolean);
        return row.day + '：' + fmtTokens(row.tokens) + ' tokens，' + fmtCount(row.calls) + ' 次模型调用' + (parts.length ? '；' + parts.join('；') : '');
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
                      const tip = row.day + ' · ' + d.label + '：' + fmtTokens(t) + ' tokens（' + fmtCount(c.calls) + ' 次）';
                      return t > 0
                        ? h('span', { key: d.id, className: 'tluo-mem-chart-seg tluo-mem-duty-' + d.id, style: { height: (t / row.tokens * 100) + '%' }, title: tip, 'aria-label': tip })
                        : null;
                    }))
                : null),
            h('div', { className: 'tluo-mem-chart-date' }, row.today ? '今天' : row.day.slice(5)))),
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
      if (!Number.isFinite(n)) throw new Error('置信度必须是 0 到 1 之间的数字');
      return Math.max(0, Math.min(1, n));
    }

    // ---- 运行配置字段：把草稿值转换/校验为提交给宿主 configEditor 的值 ----
    function parseFieldValue(field, raw) {
      const key = field.key;
      if (field.type === 'boolean') return { ok: true, value: !!raw };
      if (field.type === 'number') {
        const text = String(raw ?? '').trim();
        if (text === '') return { ok: false, error: '不能为空' };
        const n = Number(text);
        if (!Number.isFinite(n)) return { ok: false, error: '必须是数字' };
        if (field.integer !== false && !Number.isInteger(n)) return { ok: false, error: '必须是整数' };
        if (Number.isFinite(field.min) && n < field.min) return { ok: false, error: '不能小于 ' + field.min };
        if (Number.isFinite(field.max) && n > field.max) return { ok: false, error: '不能大于 ' + field.max };
        return { ok: true, value: n };
      }
      if (field.type === 'enum') {
        const text = String(raw ?? '');
        if (!(field.options || []).some((o) => o.value === text)) return { ok: false, error: '不是可选项' };
        return { ok: true, value: text };
      }
      if (field.type === 'string') {
        const text = String(raw ?? '');
        if (/[\u0000-\u001f]/.test(text)) return { ok: false, error: '不能包含控制字符或换行' };
        if (field.maxLength && text.length > field.maxLength) return { ok: false, error: '最多 ' + field.maxLength + ' 个字符' };
        return { ok: true, value: text };
      }
      return { ok: false, error: '不支持的字段类型' };
    }

    function fmtConfigValue(field, value) {
      if (value === undefined || value === null || value === '') return '（空）';
      if (typeof value === 'boolean') return value ? '开启' : '关闭';
      const n = Number(value);
      if (field.type === 'number' && !Number.isFinite(n)) return String(value);
      switch (field.unit) {
        case 'ms': return fmtDuration(n) + '（' + Number(value).toLocaleString('zh-CN') + ' ms）';
        case 'tokens': return n.toLocaleString('zh-CN') + ' tokens';
        case 'days': return n + ' 天';
        case 'entries': return n + ' 条';
        case 'turns': return n + ' 回合';
        case 'chars': return n.toLocaleString('zh-CN') + ' 字符';
        case 'count': return n + ' 次';
        case 'sessions': return n + ' 个会话';
        case 'batches': return n + ' 批';
        default: return String(value);
      }
    }

    function scopeText(scope, key) {
      const s = SCOPE_LABEL[scope] || scope || '—';
      if (scope === 'global') return '全局';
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
      if (m.questioned) out.push(['被举旗' + (m.questionedBy ? ' · ' + m.questionedBy : ''), 'warn']);
      return out;
    }

    function Btn({ children, onClick, disabled, tone, size, title, type }) {
      let cls = 'tluo-mem-btn';
      if (tone) cls += ' tluo-mem-btn-' + tone;
      if (size === 'sm') cls += ' tluo-mem-btn-sm';
      return h('button', { type: type || 'button', className: cls, onClick, disabled: !!disabled, title }, children);
    }

    function Chip({ tone, children, title }) {
      return h('span', { className: 'tluo-mem-chip' + (tone ? ' tluo-mem-chip-' + tone : ''), title }, children);
    }

    function Badges({ items }) {
      if (!items || items.length === 0) return null;
      return h('span', { className: 'tluo-mem-chips' }, items.map((it, i) => h(Chip, { key: i, tone: it[1] }, it[0])));
    }

    function Card({ title, sub, actions, children, tone }) {
      return h('section', { className: 'tluo-mem-card' + (tone ? ' tluo-mem-card-' + tone : '') },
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
      const content = [
        h('div', { className: 'tluo-mem-stat-label' }, label),
        h('div', { className: 'tluo-mem-stat-value' }, value),
        hint ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, hint) : null,
        onClick ? h('div', { className: 'tluo-mem-stat-action', 'aria-hidden': 'true' }, (actionLabel || '查看') + ' →') : null,
      ];
      if (!onClick) return h('div', { className: cls }, content);
      return h('button', {
        type: 'button', className: cls, onClick,
        title: actionLabel ? (label + '：' + actionLabel) : ('查看' + label),
        'aria-label': label + ' ' + value + (actionLabel ? '，' + actionLabel : '，点击查看'),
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
        h('span', null, message),
        onRetry ? h(Btn, { tone: 'ghost', size: 'sm', onClick: onRetry }, '重试') : null);
    }

    function Empty({ children }) {
      return h('div', { className: 'tluo-mem-empty' }, children || '暂无数据');
    }

    function MemoryBody({ m, compact }) {
      if (!m || m.missing) return h('div', { className: 'tluo-mem-muted' }, '（记忆已不存在或已被遗忘）');
      return h('div', { className: 'tluo-mem-memory' },
        h('div', { className: 'tluo-mem-row' },
          h('div', { className: 'tluo-mem-memory-title' }, m.summary || (m.content || '').slice(0, 80) || m.id),
          h(Badges, { items: memoryBadges(m) })),
        h('div', { className: 'tluo-mem-mono tluo-mem-small tluo-mem-muted' }, m.id + ' · 置信度 ' + fmtPercent(m.confidence) + ' · 显著性 ' + fmtPercent(m.salience) + ' · ' + scopeText(m.domain, m.domainKey)),
        h('div', { className: 'tluo-mem-memory-content' + (compact ? ' tluo-mem-clamp' : '') }, m.content),
        m.questioned && m.questionedNote ? h('div', { className: 'tluo-mem-note' }, '举旗说明：' + m.questionedNote) : null,
        (m.keywords && m.keywords.length) ? h('div', { className: 'tluo-mem-chips' }, m.keywords.map((k, i) => h(Chip, { key: i }, k))) : null);
    }

    // ------------------------------------------------------------------ 总览
    function OverviewTab({ data, openTab }) {
      const stats = data.stats || {};
      const owner = data.ownerManual || {};
      const proposals = data.proposals || {};
      const forget = data.forget || {};
      const preview = forget.preview || { count: 0 };
      const timer = forget.timer;
      const s2 = data.s2 || {};
      const usage = s2.usage || {};
      const monthUsage = usage.monthTotal || {};
      const equivalent = usage.equivalent || {};
      const plannedDay = (usage.planned && usage.planned.day) || {};
      const plannedMonth = (usage.planned && usage.planned.month) || {};
      const guardHint = '今日折算用量 ' + fmtTokens(equivalent.day || 0) + '，预期约 ' + fmtTokens(plannedDay.units || plannedDay.tokens || 0) +
        '；本月折算 ' + fmtTokens(equivalent.month || 0) + '，预期约 ' + fmtTokens(plannedMonth.units || plannedMonth.tokens || 0) +
        '（等效输入 token）。按未缓存输入×1、缓存读×0.25、缓存写×1.25、输出×5 折算；这是识别异常用的保守估计，不等同模型服务商实际账单。大幅偏高时暂停记忆模型调用。';
      return h('div', { className: 'tluo-mem-stack' },
        h(RoleStatusStrip, { s2, recentRuns: data.recentRuns }),
        !s2.autoTriggers || !s2.enabled
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' },
              h('strong', null, '自动整理当前未完全开启。'),
              h('span', null, s2.enabled === false ? 'S2 主流程整理已关闭，只能在外部配置中重新启用。' : '自动触发总闸关闭中；你仍可在「整理运行」里手动触发。'),
              s2.enabled !== false ? h(Btn, { size: 'sm', onClick: () => openTab('runs') }, '前往整理运行') : null)
          : null,
        (proposals.pending || 0) > 0
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
              h('strong', null, '有 ' + proposals.pending + ' 条合并申请等待你审批。'),
              h('span', null, '整理 agent 不能合并人工记忆，也不能替你做决定；请查看双方原文后批准或驳回。'),
              h(Btn, { size: 'sm', tone: 'primary', onClick: () => openTab('proposals') }, '查看合并申请'))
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
            h(Stat, { label: '人工记忆', value: owner.active ?? 0, hint: '有效 ' + (owner.active ?? 0) + ' / 全部 ' + (owner.total ?? 0) + '，仅显式 origin=owner', tone: 'info', actionLabel: '筛选有效人工记忆', onClick: () => openTab('memories', { origin: 'owner', status: 'active' }) }),
            h(Stat, { label: '置顶提示', value: (data.pins && data.pins.total) ?? 0, hint: '独立于记忆的常驻提示，按 scope 注入', actionLabel: '筛选查看置顶提示', onClick: () => openTab('memories', { pinned: true }) }),
            h(Stat, { label: '待审批合并', value: proposals.pending ?? 0, hint: '已批准 ' + (proposals.approved ?? 0) + ' / 已驳回 ' + (proposals.rejected ?? 0), tone: (proposals.pending || 0) > 0 ? 'warn' : '', actionLabel: '查看合并申请', onClick: () => openTab('proposals') }),
            h(Stat, { label: '可自动清理', value: preview.count ?? 0, hint: '已退场 derived 且满 ' + (forget.retentionDays ?? 30) + ' 天，尚未删除', tone: (preview.count || 0) > 0 ? 'warn' : '', actionLabel: '筛出可自动清理记忆', onClick: () => openTab('memories', { status: 'forget' }) }),
            h(Stat, { label: '待处理举旗/复核', value: (data.flagged || []).length, hint: '只统计仍有效、未归档、未合并的条目', actionLabel: '筛出待举旗/复核记忆', onClick: () => openTab('memories', { status: 'flagged' }) }))),
        h(Card, { title: '模型用量', sub: '仅统计记忆插件的模型调用；主整理的一次调用按其实际选择的工具归因，上下文压缩按 summary 事件单独记账。' },
          h('div', { className: 'tluo-mem-grid' },
            h(Stat, { label: '今日用量', value: fmtTokens(usage.tokens) + ' tokens', hint: usageLine(usage), tone: usage.paused ? 'warn' : '' }),
            h(Stat, { label: '本月用量', value: fmtTokens(monthUsage.tokens) + ' tokens', hint: usageLine(monthUsage) }),
            h(Stat, { label: '折算用量 / 预期', value: usage.ratio && usage.ratio.day ? usage.ratio.day + ' 倍' : '尚无预期', hint: guardHint, tone: usage.paused ? 'bad' : '' })),
          h(DailyUsageChart, { usage }),
          h('div', { className: 'tluo-mem-usage-kinds' },
            h('div', { className: 'tluo-mem-muted tluo-mem-small' }, (usage.day || '今日') + ' 各环节用量（本月 ' + (usage.month || '—') + ' 对照）'),
            h(UsageKinds, { daily: usage.byKind, monthly: usage.monthByKind }))),
        h(Card, { title: '自动遗忘定时器', sub: '独立于 S2 的纯程序维护，不调用模型；你不需要打开会话或整理即可触发。',
          actions: h(Btn, { size: 'sm', onClick: () => openTab('forget') }, '遗忘清理') },
          timer
            ? h('div', { className: 'tluo-mem-grid' },
                h(Stat, { label: '状态', value: timer.enabled === false ? '已关闭' : (timer.running ? '执行中' : (timer.scheduled ? '等待下次' : '未排程')), tone: timer.enabled === false ? 'bad' : (timer.scheduled || timer.running ? 'good' : 'warn') }),
                h(Stat, { label: '间隔', value: fmtInterval(timer.intervalMs), hint: '首次延迟 ' + fmtDuration(timer.initialDelayMs) }),
                h(Stat, { label: '上次检查', value: fmtAgo(timer.lastSweepAt || timer.lastAttemptAt), hint: fmtDate(timer.lastSweepAt || timer.lastAttemptAt) }),
                h(Stat, { label: '已执行次数', value: timer.sweeps ?? 0, hint: '上次删除 ' + (timer.lastForgotten ?? '—') + ' 条' }),
                timer.lastError ? h('div', { className: 'tluo-mem-errorbox tluo-mem-span-all' }, '上次错误：' + timer.lastError) : null)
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
      if (/version conflict/i.test(message)) return '这条记忆刚被其他操作更新或删除，列表已刷新。请关闭详情后重新打开，再执行操作。';
      return message;
    }

    function MemoryDetailDialog({ memory, onClose, onReview, onEdit, onDelete }) {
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

      const rows = pin ? [
        ['类型', '置顶提示 · 独立于记忆表的常驻指令'],
        ['作用范围', SCOPE_LABEL[m.scope] || m.scope || '—'],
        ['项目 / 范围键', m.scope === 'global' ? '所有会话' : (m.scopeKey || '—')],
        ['创建时间', fmtDate(m.createdAt)],
        ['更新时间', fmtDate(m.updatedAt)],
      ] : [
        ['来源', m.origin === 'owner' ? 'owner · 人工录入' : 'derived · 系统提炼'],
        ['领域', DOMAIN_LABEL[m.domain] || m.domain || '—'],
        ['项目 / 范围键', m.domainKey || '—'],
        ['置信度', fmtPercent(m.confidence) + (confidenceBand(m.confidence) ? ' · ' + CONFIDENCE_BAND_LABEL[confidenceBand(m.confidence)] : '')],
        ['有效性', VALIDITY_LABEL[m.validity] || '有效'],
        ['待复核', m.needsReview ? '是' : '否'],
        ['被举旗', m.questioned
          ? '是' + (m.questionedBy ? ' · 来源：' + m.questionedBy : '') + (m.questionedAt ? ' · ' + fmtDate(m.questionedAt) : '') + (m.questionedNote ? '\n说明：' + m.questionedNote : '')
          : '否'],
        ['显著性', fmtPercent(m.salience)],
        ['召回档位', RECALL_LABEL[m.recall] || m.recall || '未列入索引'],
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
        rows.push(['迁移记录', [m.migratedFrom ? '来自 ' + m.migratedFrom : '', m.migratedAt ? fmtDate(m.migratedAt) : ''].filter(Boolean).join(' · ')]);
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
              h('h3', { className: 'tluo-mem-modal-title', id: 'tluo-mem-detail-title' }, pin ? (m.content || '（空）') : (m.summary || '（无摘要）')),
              h('div', { className: 'tluo-mem-mono tluo-mem-small tluo-mem-muted' }, m.id)),
            h('button', { type: 'button', className: 'tluo-mem-modal-close', onClick: onClose, 'aria-label': pin ? '关闭置顶详情' : '关闭记忆详情', title: '关闭', autoFocus: true }, '×')),
          h('div', { className: 'tluo-mem-modal-body' },
            h('div', { className: 'tluo-mem-chips' }, (pin ? [['置顶提示', 'info'], [SCOPE_LABEL[m.scope] || m.scope, 'neutral']] : memoryBadges(m)).map((it, i) => h(Chip, { key: i, tone: it[1] }, it[0]))),
            h('section', { className: 'tluo-mem-detail-section' },
              h('h4', { className: 'tluo-mem-detail-heading' }, '正文'),
              h('div', { className: 'tluo-mem-detail-content' }, m.content || '（空）')),
            h('dl', { className: 'tluo-mem-detail-grid' },
              rows.map((row, i) => h('div', { className: 'tluo-mem-detail-row', key: i },
                h('dt', null, row[0]),
                h('dd', null, row[1]))))),
            ownerPanel));
    }

    function MemoryPager({ page, pages, total, pageSize, onPage, onPageSize }) {
      const first = (page - 1) * pageSize + 1;
      const last = Math.min(total, page * pageSize);
      return h('div', { className: 'tluo-mem-pager', role: 'navigation', 'aria-label': '记忆列表分页' },
        h('div', { className: 'tluo-mem-pager-info' },
          h('span', { className: 'tluo-mem-pager-count' }, '第 ' + page + ' / ' + pages + ' 页 · 共 ' + total + ' 条'),
          h('span', { className: 'tluo-mem-pager-range tluo-mem-muted' }, '当前显示第 ' + first + '–' + last + ' 条')),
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
          flash((err && err.message) || String(err), 'bad');
        } finally {
          setBusy(false);
        }
      }

      async function remove(m) {
        const title = m.summary || (m.content || '').slice(0, 40);
        if (!window.confirm('永久删除这条人工记忆？\n\n' + title + '\n\n这会立即物理删除记忆正文及其关联数据并留下不含正文的删除记录，无法恢复。')) return;
        setBusy(true);
        try {
          await rpc('manual.delete', { id: m.id, confirm: true });
          flash('人工记忆已永久删除。');
          await load();
          refresh();
        } catch (err) {
          flash((err && err.message) || String(err), 'bad');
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

      async function ownerDelete(m) {
        const title = m.summary || (m.content || '').slice(0, 60);
        const kind = m.origin === 'owner' ? '这条人工记忆' : '这条系统提炼记忆';
        if (!window.confirm('永久删除' + kind + '？\n\n' + title + '\n\n这会立即物理删除记忆正文及其关联数据并留下不含正文的删除记录，无法恢复。')) return false;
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
        const rangeText = p.scope === 'global' ? '所有会话' : (p.scopeKey || '—');
        return h('tr', { key: p.id, className: 'tluo-mem-query-row tluo-mem-query-row-pinned' },
          h('td', { className: 'tluo-mem-col-origin' }, h('span', { className: 'tluo-mem-origin-badge tluo-mem-origin-pinned' }, '置顶')),
          h('td', { className: 'tluo-mem-col-domain' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: scopeTextValue }, scopeTextValue)),
          h('td', { className: 'tluo-mem-col-project' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: rangeText }, rangeText)),
          h('td', { className: 'tluo-mem-col-summary' }, h('span', { className: 'tluo-mem-cell-ellipsis tluo-mem-summary-ellipsis', title: p.content || p.id }, p.content || '（空）')),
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
          h('td', { className: 'tluo-mem-col-project' }, h('span', { className: 'tluo-mem-cell-ellipsis', title: m.domainKey || '—' }, m.domainKey || '—')),
          h('td', { className: 'tluo-mem-col-summary' }, h('span', { className: 'tluo-mem-cell-ellipsis tluo-mem-summary-ellipsis', title: m.summary || m.content || m.id }, m.summary || m.content || '（无摘要）')),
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
              ? '共 ' + pins.length + ' 条置顶提示 · 当前显示 ' + visible.length + ' 条'
              : '共 ' + items.length + ' 条记忆 · 当前显示 ' + visible.length + ' 条'),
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
                [option('all', '全部领域')].concat(Object.keys(DOMAIN_LABEL).map((d) => option(d, DOMAIN_LABEL[d] + ' · ' + d))))),
            h(Field, { label: '项目 / 范围键' },
              h('select', { className: 'tluo-mem-input', 'aria-label': '项目范围键筛选', value: filters.project, disabled: filters.pinned, onChange: (e) => setFilter('project', e.target.value) },
                [option('all', '全部项目'), option('__no_domain_key__', '无范围键')].concat(projectKeys.map((p) => option(p, p))))),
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
        form ? h(Card, { title: form.id ? '编辑人工记忆' : '新建人工记忆', sub: form.id ? '记录 ID：' + form.id : 'origin 将固定为 owner；人工录入后默认不列入 A/B 检索（unlisted），由置顶或显式引用使用。',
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
                  form.scope === 'workspace' && workspaces.length ? h('div', { className: 'tluo-mem-quick-picks' }, workspaces.slice(0, 6).map((w) => h('button', { key: w.path, type: 'button', className: 'tluo-mem-quick', title: w.path, onClick: () => set('scopeKey', w.path) }, (w.name || w.path).slice(0, 32)))) : null)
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
          onReview: ownerReview, onEdit: ownerEdit, onDelete: ownerDelete,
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
        } catch (err) { flash((err && err.message) || String(err), 'bad'); }
        finally { setBusy(false); }
      }
      async function remove(p) {
        if (!window.confirm('移除这条置顶提示？\n\n' + p.content.slice(0, 120) + (p.content.length > 120 ? '…' : ''))) return;
        setBusy(true);
        try {
          const r = await rpc('pinned.remove', { id: p.id });
          flash(r.removed ? '置顶已移除。' : '置顶不存在或已被移除。');
          await load(); refresh();
        } catch (err) { flash((err && err.message) || String(err), 'bad'); }
        finally { setBusy(false); }
      }
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
          h('strong', null, '置顶是独立于记忆表的固定提示。'),
          h('span', null, '每条置顶按 global / workspace / session 精确匹配注入 A 常驻块，并优先占用预算；不参与 salience、召回或反馈计分。'),
          h('span', { className: 'tluo-mem-muted' }, '若要从 ⑦ 强化闭环里保护某条长期事实，优先把那条记忆调为 active + 高 salience；置顶适合不能丢的短指令。')),
        h('div', { className: 'tluo-mem-toolbar' },
          h('div', { className: 'tluo-mem-muted' }, loading ? '加载中…' : '共 ' + items.length + ' 条置顶'),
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
                  form.scope === 'workspace' && workspaces.length ? h('div', { className: 'tluo-mem-quick-picks' }, workspaces.slice(0, 6).map((w) => h('button', { key: w.path, type: 'button', className: 'tluo-mem-quick', title: w.path, onClick: () => set('scopeKey', w.path) }, (w.name || w.path).slice(0, 32)))) : null)
              : h('div', { className: 'tluo-mem-muted tluo-mem-small tluo-mem-self-center' }, '全局置顶在每个会话的常驻块开头出现。')),
          h(Field, { label: '置顶内容', hint: '只写你希望模型每次都要记住的短提示，不要粘贴整篇文档（最多 1000 字符，当前 ' + String(form.content || '').length + '）。' },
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
                h(Badges, { items: [[SCOPE_LABEL[p.scope] || p.scope, 'info'], [p.scope === 'global' ? '所有会话' : p.scopeKey, 'neutral']] }),
                h('div', { className: 'tluo-mem-actions' },
                  h(Btn, { size: 'sm', onClick: () => setForm({ id: p.id, scope: p.scope, scopeKey: p.scopeKey || '', content: p.content || '' }), disabled: busy }, '编辑'),
                  h(Btn, { size: 'sm', tone: 'danger', onClick: () => remove(p), disabled: busy }, '移除'))),
              h('div', { className: 'tluo-mem-item-content tluo-mem-pre-wrap' }, p.content),
              h('div', { className: 'tluo-mem-meta-line' }, p.id + ' · 更新 ' + fmtDate(p.updatedAt || p.createdAt))))));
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
        const label = '批准后将把 ' + (p.merge || []).length + ' 条记忆并入保留条目。\n\n' + (hasOwner ? '其中包含人工记忆：合并后的保留条目来源将保持 origin = owner，由你对此内容负责。\n' : '') + '\n被并入的记忆会被标记“已合并”，不再出现在正常检索中；这一步不是物理删除。\n\n确定批准？';
        if (!window.confirm(label)) return;
        setBusy(true);
        try {
          const r = await rpc('proposals.approve', { id: p.id, content: content.trim(), summary: summary.trim(), note: note.trim() || 'owner-approved' });
          flash('合并已批准，保留条目 ' + r.memoryId + '（来源：' + r.origin + '）。');
          await onChanged();
        } catch (err) { flash((err && err.message) || String(err), 'bad'); }
        finally { setBusy(false); }
      }
      async function reject() {
        if (!window.confirm('驳回这条合并申请？原始记忆不会被合并，仍保持现状。')) return;
        setBusy(true);
        try {
          await rpc('proposals.reject', { id: p.id, note: note.trim() || 'owner-rejected' });
          flash('合并申请已驳回。');
          await onChanged();
        } catch (err) { flash((err && err.message) || String(err), 'bad'); }
        finally { setBusy(false); }
      }
      async function removeRecord() {
        if (!window.confirm('删除这条合并申请记录？\n\n只会从记录中移除这条申请，不会删除或改动任何记忆条目（已批准的合并结果保持现状）；删除后无法恢复。')) return;
        setBusy(true);
        try {
          const r = await rpc('proposals.delete', { id: p.id });
          flash(r && r.removed === false ? '该合并申请记录已不存在。' : '合并申请记录已删除。');
          await onChanged();
        } catch (err) { flash((err && err.message) || String(err), 'bad'); }
        finally { setBusy(false); }
      }
      return h('div', { className: 'tluo-mem-card tluo-mem-proposal' },
        h('div', { className: 'tluo-mem-row' },
          h('div', { className: 'tluo-mem-item-head' },
            h('span', { className: 'tluo-mem-item-title' }, '合并申请 · ' + (p.keep ? (p.keep.summary || p.keep.id) : p.keepId)),
            h(Badges, { items: [[statusLabel, statusTone], participantBadge, ['申请人 ' + (p.requestedBy || '—'), 'neutral']] })),
          h('span', { className: 'tluo-mem-mono tluo-mem-small tluo-mem-muted' }, p.id)),
        h('div', { className: 'tluo-mem-meta-line' }, '发起 ' + fmtDate(p.createdAt) + (p.decidedAt ? ' · 决定 ' + fmtDate(p.decidedAt) + ' · ' + (p.decidedBy || '—') : '')),
        p.reason ? h('div', { className: 'tluo-mem-note' }, '申请理由：' + p.reason) : null,
        !p.applicable && pending ? h('div', { className: 'tluo-mem-warning-line' }, '当前不可直接批准：涉及的某条记忆已不再活跃、已不存在或范围不再一致。建议驳回，等待整理流程重新判断。') : null,
        h('div', { className: 'tluo-mem-proposal-cols' },
          h('div', { className: 'tluo-mem-proposal-col' },
            h('div', { className: 'tluo-mem-col-title' }, '保留条目'),
            h(MemoryBody, { m: p.keep, compact: true })),
          h('div', { className: 'tluo-mem-proposal-col' },
            h('div', { className: 'tluo-mem-col-title' }, '将被并入的条目（' + (p.merge || []).length + '）'),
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
              p.summary ? h('div', { className: 'tluo-mem-small tluo-mem-muted' }, '摘要：' + p.summary) : null,
              p.content
                ? h('div', { className: 'tluo-mem-item-content tluo-mem-pre-wrap' }, p.content)
                : h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '这条记录没有保存合并正文。'),
              h('div', { className: 'tluo-mem-note' },
                '决定记录：' + (p.decidedBy || '—') + ' · ' + (p.decideNote || '（无备注）') + (p.resultMemoryId ? ' · 保留条目 ' + p.resultMemoryId : '')),
              h('div', { className: 'tluo-mem-actions tluo-mem-actions-end' },
                h(Btn, { tone: 'danger', size: 'sm', onClick: removeRecord, disabled: busy }, busy ? '处理中…' : '删除记录'))),
        );
    }

    function ProposalsTab({ data, refresh, flash }) {
      const [items, setItems] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const load = useCallback(async () => {
        setLoading(true); setError('');
        try { setItems(await rpc('proposals.list')); }
        catch (err) { setError((err && err.message) || String(err)); }
        finally { setLoading(false); }
      }, []);
      useEffect(() => { load(); }, [load]);
      async function changed() { await load(); refresh(); }
      const pending = items.filter((p) => p.status === 'pending');
      const history = items.filter((p) => p.status !== 'pending');
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
          h('strong', null, '人工记忆与系统记忆的合并，只由你决定。'),
          h('span', null, '整理 agent 遇到涉及 origin = owner 的合并时会转为提交申请，不会直接合并。申请会列出保留条目、将被并入的条目和建议稿；批准前你可以修改正文/摘要，批准后保留条目的 origin 保持 owner，被并入条目仅逻辑标记 mergedInto，不是物理删除。')),
        h('div', { className: 'tluo-mem-toolbar' },
          h('div', { className: 'tluo-mem-muted' }, loading ? '加载中…' : '待审批 ' + pending.length + ' 条 · 历史 ' + history.length + ' 条'),
          h(Btn, { onClick: load, disabled: loading }, '刷新')),
        error ? h(ErrorBox, { message: error, onRetry: load }) : null,
        loading && items.length === 0 ? h('div', { className: 'tluo-mem-muted' }, '正在加载合并申请…') : null,
        pending.length === 0 && !loading ? h(Empty, null, '目前没有待审批的合并申请。系统整理可以自行合并纯衍生记忆；只有涉及人工记忆时才需要你在这里批准。') : null,
        pending.length > 0 ? h('div', { className: 'tluo-mem-stack' }, pending.map((p) => h(ProposalCard, { key: p.id, p, onChanged: changed, flash }))) : null,
        history.length > 0 ? h('div', { className: 'tluo-mem-stack-sm' },
          h('h4', { className: 'tluo-mem-section-title' }, '历史决定'),
          history.map((p) => h(ProposalCard, { key: p.id, p, onChanged: changed, flash }))) : null);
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
              h('span', { className: 'tluo-mem-mono tluo-mem-small' }, r.memoryId),
              h(Badges, { items: [['score ' + r.score, r.score >= 0.6 ? 'good' : 'warn'], [fmtDate(r.createdAt), 'neutral']] })),
            r.note ? h('div', { className: 'tluo-mem-small tluo-mem-muted' }, '说明：' + r.note) : null)))),
        h(Card, { title: '最近 judged（含未打分）', sub: '最多 12 条；未知分数在记录中为 null。' },
          (fb.recentJudged || []).length === 0 ? h(Empty) : h('div', { className: 'tluo-mem-list-sm' }, fb.recentJudged.map((r, i) => h('div', { className: 'tluo-mem-list-item', key: i },
            h('div', { className: 'tluo-mem-row' },
              h('span', { className: 'tluo-mem-mono tluo-mem-small' }, r.memoryId),
              h(Badges, { items: [[r.score === null ? '未知' : 'score ' + r.score, r.score === null ? 'neutral' : 'warn'], [fmtDate(r.createdAt), 'neutral']] })),
            r.note ? h('div', { className: 'tluo-mem-small tluo-mem-muted' }, r.note) : null)))));
    }

    // ------------------------------------------------------------------ 整理运行
    function RunsTab({ data, refresh, flash }) {
      const [runs, setRuns] = useState(data.recentRuns || []);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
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
        try { setRuns(await rpc('runs.list', { limit: 50 })); }
        catch (err) { setError((err && err.message) || String(err)); }
        finally { setLoading(false); }
      }, []);
      useEffect(() => { load(); }, [load]);
      useEffect(() => { if (data.recentRuns && runs.length === 0) setRuns(data.recentRuns); }, [data.recentRuns]);
      async function start() {
        const pausedNotice = paused
          ? '记忆模型调用因折算用量明显高于事前预期而暂停中。\n\n继续本次整理会先接受当前原始与折算实际用量为新的事前预期基线、解除暂停，然后提交本次整理。\n如果自动触发已开启，解除暂停后自动整理也会恢复；本操作不会改动自动触发开关。\n\n'
          : '';
        if (!window.confirm(pausedNotice + '将立即调用模型执行整理任务，可能产生模型调用费用并持续一段时间。\n\n当前范围：' + (scope === 'workspace' ? '工作区 · ' + cwd : scope === 'session' ? '会话 · ' + sessionId : '全库（可能较久）') + '\n\n确定提交？')) return;
        setBusy(true); setError('');
        try {
          const r = await rpc('run.start', { scope, sessionId: sessionId.trim(), cwd: cwd.trim() });
          setLastTrigger(r);
          if (r && r.accepted === false) {
            const reason = r.detail || r.status || '未受理';
            setError('未提交整理：' + reason);
            flash('未提交整理：' + reason, 'bad');
          } else {
            flash('整理请求已提交：' + (r && (r.status || (r.accepted ? 'accepted' : 'queued')) || '已受理'));
          }
          refresh();
          setTimeout(() => { load(); refresh(); }, 1200);
        } catch (err) { setError((err && err.message) || String(err)); flash((err && err.message) || String(err), 'bad'); }
        finally { setBusy(false); }
      }
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner ' + (s2.autoTriggers ? 'tluo-mem-banner-info' : 'tluo-mem-banner-warn') },
          h('strong', null, s2.enabled ? ('S2 主流程整理 · 自动触发' + (s2.autoTriggers ? '已开启' : '未开启')) : 'S2 主流程整理已关闭'),
          h('span', null, '自动触发开启后，会话整理按会话节奏运行、工作区整理在候选积压达到阈值时运行，全库整理每 ' + fmtInterval(data.config.s2FullScanIntervalMs) + ' 执行一次；它们都会真正调用模型。请确认本插件已配置可用的辅助模型与额度，且在你不用的时段也预期会发生调用。')),
        h('div', { className: 'tluo-mem-grid' },
          h(Stat, { label: '运行中', value: running ? '有' : '无', hint: running ? '详情见下方快照' : '当前没有整理占用', tone: running ? 'warn' : 'good' }),
          h(Stat, { label: '上次全库检查', value: fmtAgo(state.lastFullScanAt), hint: fmtDate(state.lastFullScanAt) }),
          h(Stat, { label: '上次工作区检查', value: fmtAgo(state.lastBacklogScanAt), hint: fmtDate(state.lastBacklogScanAt) }),
          h(Stat, { label: '上次会话检查', value: fmtAgo(state.lastIdleScanAt), hint: fmtDate(state.lastIdleScanAt) })),
        state.lastCollectError ? h('div', { className: 'tluo-mem-errorbox' }, '最近一次采集错误：' + state.lastCollectError) : null,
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
                        h('datalist', { id: 'tluo-mem-runs-workspaces' }, workspaces.map((w) => h('option', { key: w.path, value: w.path }, w.name || w.path))))
                    : scope === 'session'
                      ? h(Field, { label: '会话 ID', hint: '需为真实主会话的 session id（不含本插件的整理任务会话）。' },
                          h('input', { className: 'tluo-mem-input', value: sessionId, onChange: (e) => setSessionId(e.target.value), placeholder: 'session-…', disabled: busy }))
                      : h('div', { className: 'tluo-mem-muted tluo-mem-small tluo-mem-self-center' }, '全库整理会按游标分页观察所有打开的会话，耗时和调用量最大。')),
                h('div', { className: 'tluo-mem-actions tluo-mem-actions-end' },
                  h(Btn, { tone: 'primary', onClick: start, disabled: busy || (scope === 'workspace' && !cwd.trim()) || (scope === 'session' && !sessionId.trim()) }, busy ? '提交中…' : paused ? '核对花费并继续整理…' : '开始整理…')),
                lastTrigger ? h('div', { className: 'tluo-mem-note' }, '最近一次手动请求回执：' + JSON.stringify(lastTrigger)) : null)),
        error ? h(ErrorBox, { message: error, onRetry: () => { load(); refresh(); } }) : null,
        h(Card, { title: '最近整理运行（最多 50 条）', sub: '只展示元数据，不展示 prompt 或模型输出原文。',
          actions: h(Btn, { size: 'sm', onClick: () => { load(); refresh(); }, disabled: loading }, loading ? '加载中…' : '刷新') },
          runs.length === 0 ? h(Empty) : h('div', { className: 'tluo-mem-list-sm' }, runs.map((r) => h('div', { className: 'tluo-mem-run-row', key: r.id },
            h('div', { className: 'tluo-mem-row' },
              h('span', { className: 'tluo-mem-mono tluo-mem-small' }, r.id || '—'),
              h(Badges, { items: [[RUN_STATUS[r.status] || r.status || '—', r.status === 'completed' ? 'good' : r.status === 'failed' ? 'bad' : r.status === 'running' ? 'warn' : 'neutral'], [ROLE_LABEL[r.role] || r.role || '—', 'info']] })),
            h('div', { className: 'tluo-mem-small' },
              fmtDate(r.startedAt) + (r.endedAt ? ' · 用时 ' + fmtDuration(r.endedAt - r.startedAt) : '') + ' · 改动 ' + (r.changes ?? 0) + ' · 发现 ' + (r.findings ?? 0) + (r.scan ? ' · 扫描 ' + r.scan.scanned + (r.scan.error ? '（错误：' + r.scan.error + '）' : '') : '') + (r.side?.tidy?.failedBatches ? ' · 整理失败 ' + r.side.tidy.failedBatches + ' 批（' + (r.side.tidy.error || '未知错误') + '）' : '')),
            r.usage ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '用量：' + usageLine(r.usage) + (r.usage.byKind && Object.keys(r.usage.byKind).length ? '。环节：' + kindLine(r.usage.byKind) : '')) : null,
            r.detail ? h('div', { className: 'tluo-mem-muted tluo-mem-small' }, r.detail) : null)))));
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
        if (!window.confirm('立即物理删除所有当前符合自动清理条件的已退场系统记忆？\n\n保留期：' + preview.retentionDays + ' 天\n当前符合：' + preview.count + ' 条\n\n这些记忆不会进入回收站，无法恢复；人工记忆不在自动清理范围内。')) return;
        setBusy(true); setError('');
        try {
          const r = await rpc('forget.sweep');
          flash('自动清理完成：本次删除 ' + (r.forgotten ?? 0) + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条' : '') + '。');
          await load(); refresh();
        } catch (err) { setError((err && err.message) || String(err)); flash((err && err.message) || String(err), 'bad'); }
        finally { setBusy(false); }
      }
      return h('div', { className: 'tluo-mem-stack' },
        h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
          h('strong', null, '物理遗忘是克制、不可逆的最终清理。'),
          h('span', null, '自动清理只处理同时满足以下条件的记忆：origin = derived（系统提炼）、未归档、已退场（已失效 / 已过时 / 已并入）且距最后更新满 ' + (forget.retentionDays ?? 30) + ' 天。人工录入的 origin = owner 记忆永远不会被自动删除；要删除人工记忆请到「人工记忆」显式永久删除。')),
        h('div', { className: 'tluo-mem-grid' },
          h(Stat, { label: '保留期', value: (forget.retentionDays ?? 30) + ' 天', hint: '按最后更新时间计' }),
          h(Stat, { label: '当前到期可清理', value: preview.count ?? 0, hint: '仅在点击“立即检查”或定时器/整理收尾时真正删除', tone: (preview.count || 0) > 0 ? 'warn' : 'good' }),
          h(Stat, { label: '每日定时器', value: !timer ? '无状态' : (timer.enabled === false ? '已关闭' : (timer.running ? '执行中' : (timer.scheduled ? '已排程' : '未排程'))), hint: timer ? '间隔 ' + fmtInterval(timer.intervalMs) + ' · 首次延迟 ' + fmtDuration(timer.initialDelayMs) : '当前进程未注册定时器', tone: timer && timer.scheduled ? 'good' : 'warn' }),
          h(Stat, { label: '上次检查', value: timer && (timer.lastSweepAt || timer.lastAttemptAt) ? fmtAgo(timer.lastSweepAt || timer.lastAttemptAt) : '尚未', hint: timer ? fmtDate(timer.lastSweepAt || timer.lastAttemptAt) + ' · 已执行 ' + (timer.sweeps ?? 0) + ' 次' : '—' }),
          h(Stat, { label: '上次删除', value: timer ? (timer.lastForgotten ?? '—') : '—', hint: timer && timer.lastEligible !== null && timer.lastEligible !== undefined ? '上次符合 ' + timer.lastEligible + ' 条' : '无记录' }),
          h(Stat, { label: '删除记录数', value: forget.logCount ?? log.length, hint: '无正文墓碑，只存元数据与清理计数' })),
        timer && timer.lastError ? h('div', { className: 'tluo-mem-errorbox' }, '定时器上次错误：' + timer.lastError) : null,
        h(Card, { title: '立即检查并清理（owner 手动）', sub: '与你手动删除单条不同：这里只触发与每日定时器相同的自动资格判断，最多删除符合保留期的已退场 derived 记忆。' },
          h('div', { className: 'tluo-mem-actions' },
            h(Btn, { onClick: () => { load(); refresh(); }, disabled: busy || loading }, '刷新预览'),
            h(Btn, { tone: 'danger', onClick: sweep, disabled: busy }, busy ? '清理中…' : '立即检查并清理'))),
        (preview.ids && preview.ids.length > 0)
          ? h(Card, { title: '当前符合条件的记忆 ID（' + preview.ids.length + '）', sub: '尚未删除；你可以先查看是否应该保留。' },
              h('div', { className: 'tluo-mem-chips' }, preview.ids.map((id) => h(Chip, { key: id, tone: 'warn' }, id))))
          : null,
        error ? h(ErrorBox, { message: error, onRetry: load }) : null,
        h(Card, { title: '删除记录（最近 100 条）', sub: '墓碑永久保存，只含 memoryId、方式、原因、来源与清理计数；不保存记忆正文或摘要。',
          actions: h(Btn, { size: 'sm', onClick: load, disabled: loading }, loading ? '加载中…' : '刷新') },
          log.length === 0 ? h(Empty, null, '还没有任何删除记录。') : h('div', { className: 'tluo-mem-list-sm' }, log.map((r) => h('div', { className: 'tluo-mem-run-row', key: r.id },
            h('div', { className: 'tluo-mem-row' },
              h('span', { className: 'tluo-mem-mono tluo-mem-small' }, r.memoryId || r.id),
              h(Badges, { items: [[r.mode === 'auto' ? '自动清理' : 'owner 显式删除', r.mode === 'auto' ? 'warn' : 'bad'], [r.origin === 'owner' ? '人工' : '系统衍生', r.origin === 'owner' ? 'info' : 'neutral'], [fmtDate(r.deletedAt), 'neutral']] })),
            h('div', { className: 'tluo-mem-small' }, '原因：' + (r.reason || '—') + ' · 删除记录 ' + r.id),
            h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '清理计数：' + (r.cleaned ? Object.entries(r.cleaned).filter(([, n]) => n).map(([k, n]) => k + '=' + n).join(' · ') || '无关联数据' : '—')))))));
    }

    // ------------------------------------------------------------------ 配置
    function configRangeText(f) {
      if (f.type === 'number' && (Number.isFinite(f.min) || Number.isFinite(f.max))) {
        const lo = Number.isFinite(f.min) ? Number(f.min).toLocaleString('zh-CN') : '—';
        const hi = Number.isFinite(f.max) ? Number(f.max).toLocaleString('zh-CN') : '—';
        return ' · 范围 ' + lo + ' … ' + hi + (f.integer !== false ? '（整数）' : '');
      }
      if (f.type === 'string' && f.maxLength) return ' · 最多 ' + f.maxLength + ' 个字符';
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
          ? (catalogProviders.length ? '' : 'DSH 当前没有已注册的对话模型，可手动填写 Provider 与 Model ID。')
          : (catalogError ? '读取 DSH 模型目录失败：' + catalogError + ' 已切换为手动输入。' : ((catalog && catalog.reason) || '宿主没有提供可用的模型目录，可手动填写 Provider 与 Model ID。')));

      const dirty = [];
      const errors = {};
      for (const f of fields) {
        if (f.editable === false || !editable) continue;
        const raw = draft[f.key];
        const parsed = parseFieldValue(f, raw);
        if (!parsed.ok) {
          if (String(raw ?? '') !== String(cfg[f.key] ?? '')) { dirty.push(f.key); errors[f.key] = parsed.error; }
        } else if (parsed.value !== cfg[f.key]) {
          dirty.push(f.key);
        }
        if (f.control === 'model') {
          const p = String(draft[f.key] ?? '').trim();
          const m = String(draft[f.modelKey] ?? '').trim();
          if (Boolean(p) !== Boolean(m)) {
            if (!errors[f.key]) errors[f.key] = 'Provider 与 Model 必须同时选择，或同时留空';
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
          flash('有 ' + errorCount + ' 处输入无效，尚未保存：' + (first ? first.label : firstKey) + ' ' + errors[firstKey], 'bad');
          return;
        }
        const patch = {};
        for (const f of fields) {
          if (!dirtySet.has(f.key)) continue;
          const parsed = parseFieldValue(f, draft[f.key]);
          if (!parsed.ok) { flash((f.label || f.key) + '：' + parsed.error, 'bad'); return; }
          patch[f.key] = parsed.value;
        }
        const risks = [];
        if (patch.s2AutoTriggers === true && cfg.s2AutoTriggers !== true) risks.push('打开自动整理总闸后，会话整理、工作区整理和全库整理会真实调用 LLM 并产生费用。');
        if (patch.s2AllowRevert === true && cfg.s2AllowRevert !== true) risks.push('允许撤销迁移仅用于调测，会改动用户数据的归属。');
        if (patch.s2Enabled === false && cfg.s2Enabled !== false) risks.push('关闭 S2 会让整理工具、自动触发与收尾流程停止；正在进行的整理会被中断。');
        const count = Object.keys(patch).length;
        const message = '保存 ' + count + ' 项配置并重启插件？\n\n保存由宿主 configEditor 写入 profile 并立即重新加载插件；正在运行的整理任务会被中断，面板会短暂断开并自动重连。'
          + (risks.length ? '\n\n需要额外确认：\n· ' + risks.join('\n· ') : '');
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
          flash('已保存 ' + ((r && Array.isArray(r.changed) && r.changed.length) || count) + ' 项配置，等待插件重启并加载新参数…');
          for (const ms of [800, 2000, 4500, 9000, 15000]) {
            setTimeout(() => { refresh(); }, ms);
          }
        } catch (err) {
          flash('保存配置失败：' + ((err && err.message) || String(err)), 'bad');
        } finally {
          setSaving(false);
        }
      }

      const bar = editable ? h('div', { className: 'tluo-mem-config-bar' },
        h('div', { className: 'tluo-mem-config-bar-status tluo-mem-small' },
          savedPending
            ? '已保存；等待宿主重启插件并重新连接…（面板每 8 秒自动重试，也可点右侧按钮立即重连）'
            : (errorCount
              ? h('span', { className: 'tluo-mem-text-bad' }, '已修改 ' + dirty.length + ' 项，其中 ' + errorCount + ' 处输入无效，修正后才能保存。')
              : (dirty.length ? '已修改 ' + dirty.length + ' 项，尚未保存。' : '当前草稿与生效配置一致。'))),
        h('div', { className: 'tluo-mem-actions' },
          savedPending ? h(Btn, { size: 'sm', onClick: refresh, disabled: saving }, '重新连接并刷新') : null,
          h(Btn, { size: 'sm', onClick: () => setDraft({ ...cfg }), disabled: disabled || dirty.length === 0 }, '撤销修改'),
          h(Btn, { tone: 'primary', onClick: save, disabled: disabled || dirty.length === 0 }, saving ? '正在保存…' : (savedPending ? '等待重启…' : '保存并重启插件')))) : null;

      let content;
      if (!fields.length) {
        content = h(Card, { title: '当前配置快照', sub: '宿主没有返回配置字段元数据；以下为只读的生效值。重启 DSH 或更新插件后可获得完整的可编辑配置表单。' },
          h('div', { className: 'tluo-mem-config-list' }, Object.keys(cfg).sort().map((key) => h('div', { className: 'tluo-mem-config-row', key },
            h('div', { className: 'tluo-mem-config-name' }, h('code', { className: 'tluo-mem-mono tluo-mem-small' }, key)),
            h('div', { className: 'tluo-mem-config-val tluo-mem-mono' }, String(cfg[key]))))));
      } else {
        const used = new Set(groups.map((g) => g.id));
        const sections = groups.map((g) => ({ ...g, fields: visibleFields.filter((f) => f.group === g.id) }))
          .concat([{ id: '__other', label: '其他配置', hint: '', fields: visibleFields.filter((f) => !used.has(f.group)) }])
          .filter((g) => g.fields.length > 0);
        content = h('div', { className: 'tluo-mem-stack' }, sections.map((g) => h(Card, {
          key: g.id, title: g.label, sub: (g.hint ? g.hint + ' ' : '') + '共 ' + g.fields.length + ' 项。',
        },
        g.id === 'models' ? h('div', { className: 'tluo-mem-model-note' },
          h('div', { className: 'tluo-mem-row' },
            h('span', { className: 'tluo-mem-small' }, '模型目录来自 DSH 当前已注册的 Provider；只为会话整理、工作区整理、全库整理分别选择，S1 与 merge 跟随会话整理，scan 与 tidy 跟随全库整理，留空跟随默认。' + ((catalog && catalog.embedding && catalog.embedding.reason) || 'DSH llm 目录只提供对话模型；本插件当前不使用向量模型或向量检索。')),
            h(Btn, { size: 'sm', onClick: () => setCatalogTick((n) => n + 1), disabled: catalogLoading }, catalogLoading ? '读取中…' : '刷新模型目录')),
          catalogStatus ? h('div', { className: 'tluo-mem-meta-line' }, catalogStatus) : null) : null,
        h('div', { className: 'tluo-mem-config-list' }, g.fields.map((f) => {
          const fieldDisabled = disabled || f.editable === false;
          const isDirty = dirtySet.has(f.key);
          const raw = draft[f.key];
          const parsed = parseFieldValue(f, raw);
          const err = errors[f.key] || (isDirty && !parsed.ok ? parsed.error : '');
          const selectedOpt = f.type === 'enum' ? (f.options || []).find((o) => o.value === String(raw ?? '')) : null;
          let control;
          if (f.type === 'boolean') {
            control = h('label', { className: 'tluo-mem-switch' + (fieldDisabled ? ' tluo-mem-switch-disabled' : '') },
              h('input', { type: 'checkbox', checked: !!raw, disabled: fieldDisabled, onChange: (e) => update(f.key, e.target.checked) }),
              h('span', null, raw ? '开启' : '关闭'));
          } else if (f.type === 'enum') {
            control = h('select', { className: 'tluo-mem-input', value: String(raw ?? ''), disabled: fieldDisabled, onChange: (e) => update(f.key, e.target.value) },
              (f.options || []).map((o) => h('option', { key: o.value, value: o.value }, o.label)));
          } else if (f.type === 'number') {
            control = h('input', {
              className: 'tluo-mem-input tluo-mem-mono', type: 'number', inputMode: 'numeric',
              min: Number.isFinite(f.min) ? f.min : undefined, max: Number.isFinite(f.max) ? f.max : undefined, step: 1,
              value: raw === undefined || raw === null ? '' : raw, disabled: fieldDisabled,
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
                  'aria-label': f.label + ' Provider', placeholder: 'Provider ID',
                  onChange: (e) => update(f.key, e.target.value),
                }),
                h('input', {
                  className: 'tluo-mem-input tluo-mem-mono tluo-mem-model-id', type: 'text', spellCheck: false, autoComplete: 'off',
                  maxLength: 200, value: draft[f.modelKey] ?? '', disabled: fieldDisabled,
                  'aria-label': f.label + ' Model', placeholder: 'Model ID',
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
                options.push(h('option', { key: '__current__', value: routeValue }, '当前值：' + (providerRaw || '—') + ' / ' + (modelRaw || '—') + '（不在 DSH 目录中）'));
              }
              for (const p of catalogProviders) {
                const models = Array.isArray(p.models) ? p.models : [];
                const providerLabel = p.name && p.name !== p.id ? p.name + '（' + p.id + '）' : p.id;
                if (!models.length) {
                  options.push(h('option', { key: 'empty:' + p.id, value: '__unavailable__:' + p.id, disabled: true },
                    providerLabel + ' · ' + (p.error ? '目录不可用：' + p.error : '没有可用模型')));
                  continue;
                }
                options.push(h('optgroup', { key: 'provider:' + p.id, label: providerLabel }, models.map((m) => h('option', {
                  key: p.id + '/' + m.id, value: JSON.stringify([p.id, m.id]), title: m.description || undefined,
                }, m.name && m.name !== m.id ? m.name + '（' + m.id + '）' : m.id))));
              }
              options.push(h('option', { key: '__manual__', value: '__manual__' }, '手动输入 Provider / Model ID…'));
              control = h('select', {
                className: 'tluo-mem-input tluo-mem-model-select', value: routeValue, disabled: fieldDisabled,
                'aria-label': f.label + ' 模型', 'data-model-slot': f.modelSlot,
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
              maxLength: f.maxLength || 200, value: raw === undefined || raw === null ? '' : raw, disabled: fieldDisabled,
              placeholder: f.default === '' ? '留空（沿用默认/自动解析）' : '',
              onChange: (e) => update(f.key, e.target.value),
            });
          }
          const metaText = f.control === 'model'
            ? ((String(draft[f.key] ?? '').trim() || String(draft[f.modelKey] ?? '').trim())
              ? String(draft[f.key] ?? '').trim() + ' / ' + String(draft[f.modelKey] ?? '').trim()
              : '留空（跟随默认路由）')
            : (parsed.ok ? fmtConfigValue(f, parsed.value) : '—');
          return h('div', { key: f.key, className: 'tluo-mem-config-field' + (f.control === 'model' ? ' tluo-mem-config-field-model' : '') + (isDirty ? ' tluo-mem-config-field-dirty' : '') },
            h('div', { className: 'tluo-mem-config-name' },
              h('div', { className: 'tluo-mem-row' },
                h('strong', null, f.label || f.key),
                h('div', { className: 'tluo-mem-actions' },
                  isDirty ? h(Chip, { tone: err ? 'bad' : 'warn' }, err ? '无效' : '已修改') : null,
                  f.editable === false ? h(Chip, { tone: 'neutral' }, '只读') : null,
                  f.risk === 'cost' ? h(Chip, { tone: 'warn' }, '会产生费用') : null,
                  f.risk === 'danger' ? h(Chip, { tone: 'warn' }, '仅调测') : null,
                  f.risk === 'disable-s2' ? h(Chip, { tone: 'warn' }, '会停用 S2') : null)),
              h('code', { className: 'tluo-mem-mono tluo-mem-small' }, f.key)),
            h('div', { className: 'tluo-mem-config-control' }, control,
              h('div', { className: 'tluo-mem-meta-line' },
                metaText),
              err ? h('div', { className: 'tluo-mem-config-err', role: 'alert' }, '输入无效：' + err) : null),
            h('div', { className: 'tluo-mem-config-desc tluo-mem-small' },
              h('div', null, f.description || ''),
              selectedOpt && selectedOpt.description ? h('div', { className: 'tluo-mem-meta-line' }, '当前选项：' + selectedOpt.description) : null,
              h('div', { className: 'tluo-mem-meta-line' }, '默认值：' + fmtConfigValue(f, f.default) + configRangeText(f))));
        })))));
      }

      return h('div', { className: 'tluo-mem-stack' },
        editable
          ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-info' },
            h('strong', null, '运行配置（可编辑）· 共 ' + visibleFields.length + ' 项，' + ((data.configGroups && data.configGroups.length) || 8) + ' 组统一管理'),
            h('span', null, '这里覆盖三档模式（经济 / 默认 / 增强）、模型路由（会话整理、工作区整理、全库整理可选择 DSH 模型目录里的 Provider 与 Model；S1 与 merge 跟随会话整理，scan 与 tidy 跟随全库整理，留空跟随默认）、S1 审核与复核、S2 自动整理节奏与任务预算、召回常驻层与任务线预算、维护与每日遗忘、面板入口等全部配置。本插件目前不使用向量模型或向量检索。保存通过宿主 configEditor 写入并重启插件；面板先按元数据校验边界，宿主还会按真实 schema 再校验一次，失败时保留旧值并显示原因。'))
          : h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn' },
            h('strong', null, '运行配置（当前只读）'),
            h('span', null, data.configEditReason || '宿主未提供可用的配置编辑能力；请通过 DSH 插件配置或 profile 修改。')),
        bar,
        content);
    }

    // ------------------------------------------------------------------ 面板骨架
    function MemoryPanel() {
      const [tab, setTab] = useState('overview');
      const [memoryFilter, setMemoryFilter] = useState({});
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [acking, setAcking] = useState(false);
      const noticeTimer = useRef(null);
      const requestSeq = useRef(0);
      const rootRef = useRef(null);

      const openTab = useCallback((next, params) => {
        const target = next === 'manual' ? 'memories' : next;
        setMemoryFilter(target === 'memories' && params && typeof params === 'object' ? { ...params } : {});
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
        } catch (err) {
          flash('恢复调用失败：' + ((err && err.message) || String(err)), 'bad');
        } finally {
          setAcking(false);
        }
      }, [flash, load]);
      if (!data) {
        return h('div', { className: 'tluo-mem' },
          h('div', { className: 'tluo-mem-panel-head' },
            h('div', null,
              h('h3', { className: 'tluo-mem-title' }, '长期记忆 · 人工与整理'),
              h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '人工记忆、置顶、合并审批、整理与遗忘的统一入口'))),
          error ? h(ErrorBox, { message: '读取面板总览失败：' + error, onRetry: load }) : h('div', { className: 'tluo-mem-muted' }, loading ? '正在连接宿主…' : '暂无数据'));
      }

      const counts = data.proposals || {};
      const usageGuard = data.s2 && data.s2.state && data.s2.state.usageGuard;
      const guardBanner = usageGuard && usageGuard.paused
        ? h('div', { className: 'tluo-mem-banner tluo-mem-banner-warn', role: 'alert' },
            h('strong', null, '记忆模型调用因花费异常已暂停'),
            h('div', null, usageGuard.reason || '折算用量明显高于事前预期。'),
            h('div', { className: 'tluo-mem-muted tluo-mem-small' },
              '自动整理与对话旁挂调用保持暂停；你仍可点此按钮确认，或到「整理运行」页手动继续本次整理。这个确认会接受当前实际用量为新基线并解除全局暂停；若自动触发已开启，它也会恢复。不会中断正在生成的主对话。' +
              (usageGuard.at ? '触发时间：' + fmtDate(usageGuard.at) + '。' : '')),
            h('span', { className: 'tluo-mem-muted tluo-mem-small' },
              '请先核对用量或模型账单；确认接受本次花费后，再恢复记忆调用。'),
            h(Btn, { size: 'sm', tone: 'primary', disabled: acking, onClick: acknowledgeUsage },
              acking ? '正在恢复…' : '已核对，恢复调用'))
        : null;
      const tabs = TABS.map((t) => {
        const badge = t.id === 'proposals' && counts.pending ? String(counts.pending) : '';
        return h('button', { key: t.id, type: 'button', className: 'tluo-mem-tab' + (tab === t.id ? ' tluo-mem-tab-active' : ''), onClick: () => openTab(t.id), 'aria-current': tab === t.id ? 'page' : undefined },
          t.label, badge ? h('span', { className: 'tluo-mem-tab-badge' }, badge) : null);
      });
      const props = { data, refresh, flash, openTab };
      let body = null;
      if (tab === 'overview') body = h(OverviewTab, props);
      else if (tab === 'memories') body = h(MemoriesTab, { data, refresh, flash, openTab, initialFilter: memoryFilter });
      else if (tab === 'pins') body = h(PinsTab, props);
      else if (tab === 'proposals') body = h(ProposalsTab, props);
      else if (tab === 'feedback') body = h(FeedbackTab, props);
      else if (tab === 'runs') body = h(RunsTab, props);
      else if (tab === 'forget') body = h(ForgetTab, props);
      else if (tab === 'config') body = h(ConfigTab, props);
      return h('div', { className: 'tluo-mem', ref: rootRef },
        h('div', { className: 'tluo-mem-panel-head' },
          h('div', null,
            h('h3', { className: 'tluo-mem-title' }, '长期记忆 · 人工与整理'),
            h('div', { className: 'tluo-mem-muted tluo-mem-small' }, '人工记忆、置顶、合并审批、整理与遗忘的统一入口')),
          h('div', { className: 'tluo-mem-actions' },
            h('span', { className: 'tluo-mem-muted tluo-mem-small' }, loading ? '同步中…' : '已同步 · 8 秒自动刷新'),
            h(Btn, { size: 'sm', onClick: () => load(), disabled: loading }, '刷新'))),
        error ? h(ErrorBox, { message: '刷新总览失败：' + error, onRetry: load }) : null,
        guardBanner,
        notice ? h('div', { className: 'tluo-mem-toast tluo-mem-toast-' + notice.tone, role: 'status' },
          h('span', null, notice.message),
          h('button', { type: 'button', className: 'tluo-mem-toast-close', onClick: () => setNotice(null), 'aria-label': '关闭提示' }, '×')) : null,
        h('div', { className: 'tluo-mem-tabs', role: 'tablist' }, tabs),
        h('div', { className: 'tluo-mem-body', role: 'tabpanel' }, body),
        h(BackToTop, { anchorRef: rootRef, resetKey: tab }));
    }

    function MemorySummary() {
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
.tluo-mem-modal-body { display: flex; flex-direction: column; gap: 14px; padding: 16px 20px 20px; overflow-y: auto; min-height: 0; }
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
`;

    const inject = ['slots'];

    function apply(ctx) {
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

      const disposers = { sidebar: [], settings: [] };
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
            { name: 'sidebar.panellist', id: ENTRY_PANEL_ID, order: 40, label: () => ENTRY_LABEL },
            MemorySidebarIcon,
          ),
        ));
      }

      function registerSettings() {
        if (disposers.settings.length) return;
        disposers.settings.push(ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: ENTRY_PANEL_ID, order: 40, label: () => ENTRY_LABEL },
            MemorySettingsPage,
          ),
        ));
      }

      function applyEntryState(state) {
        if (disposed || !state || typeof state !== 'object') return;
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
      void syncEntryState();

      if (typeof ctx.effect === 'function') {
        ctx.effect(() => {
          const timer = setInterval(() => {
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void syncEntryState();
          }, ENTRY_POLL_MS);
          return () => {
            disposed = true;
            clearInterval(timer);
            disposeGroup('sidebar');
            disposeGroup('settings');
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
