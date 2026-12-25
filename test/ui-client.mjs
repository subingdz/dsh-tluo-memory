/**
 * Zero-dependency behavioral tests for the browser client bundle.
 *
 * The bundle only requires('react') and is normally loaded by DSH's browser
 * module loader. Here we evaluate it in a vm with a tiny React-compatible
 * runtime (hooks + effects + rerender), so the slot registration, real
 * component event handlers and the fetch bridge contract are exercised
 * without adding React/jsdom to the plugin's dependencies.
 */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FIELDS, CONFIG_GROUPS, configSnapshot } from '../src/config-meta.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..');
const clientSource = readFileSync(path.join(rootDir, 'client.js'), 'utf8');
const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const NOW = Date.UTC(2026, 11, 18, 4, 0, 0);
let passed = 0;
const failures = [];

async function ta(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok - ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.error('FAIL - ' + name + '\n' + (err && err.stack || err));
  }
}

function createHarness(fetchImpl) {
  const requests = [];
  const confirmations = [];
  const timers = new Map();
  let confirmAnswer = true;
  let timerSeq = 0;
  let currentInst = null;
  let rootVNode = null;
  let tree = null;
  let instances = new Map();
  let pendingEffects = [];
  let inPass = false;
  let dirty = false;
  let generation = 0;
  let loaded = null;
  const styleElements = [];
  const scrollRequests = [];
  const windowListeners = new Map();
  const scrollHosts = new Set();
  let windowScrollTop = 0;

  function equalDeps(a, b) {
    return !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  function createElement(type, props, ...children) {
    const copy = { ...(props || {}) };
    if (children.length === 1) copy.children = children[0];
    else if (children.length > 1) copy.children = children;
    return { type, props: copy };
  }
  function nextHook() {
    if (!currentInst) throw new Error('hook called outside component render');
    const i = currentInst.cursor++;
    return { inst: currentInst, i };
  }
  function useState(initial) {
    const { inst, i } = nextHook();
    if (!(i in inst.hooks)) {
      inst.hooks[i] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
    }
    const hook = inst.hooks[i];
    const set = (action) => {
      const next = typeof action === 'function' ? action(hook.value) : action;
      if (Object.is(next, hook.value)) return;
      hook.value = next;
      scheduleRender();
    };
    return [hook.value, set];
  }
  function useRef(initial) {
    const { inst, i } = nextHook();
    if (!(i in inst.hooks)) inst.hooks[i] = { kind: 'ref', current: initial };
    return inst.hooks[i];
  }
  function useCallback(fn, deps) {
    const { inst, i } = nextHook();
    const hook = inst.hooks[i];
    if (!hook || !equalDeps(hook.deps, deps)) {
      inst.hooks[i] = { kind: 'callback', value: fn, deps };
      return fn;
    }
    return hook.value;
  }
  function useEffect(fn, deps) {
    const { inst, i } = nextHook();
    let hook = inst.hooks[i];
    const changed = !hook || !equalDeps(hook.deps, deps);
    if (!hook) {
      hook = { kind: 'effect', deps, cleanup: null };
      inst.hooks[i] = hook;
    } else if (deps !== undefined) {
      hook.deps = deps;
    }
    if (changed) pendingEffects.push({ hook, fn });
  }

  function expand(vnode, pathKey, gen, parentElement = null) {
    if (vnode === null || vnode === undefined || vnode === true || vnode === false) return null;
    if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode);
    if (Array.isArray(vnode)) {
      const out = [];
      vnode.forEach((v, i) => {
        const c = expand(v, pathKey + '/' + i, gen, parentElement);
        if (Array.isArray(c)) out.push(...c);
        else if (c !== null) out.push(c);
      });
      return out;
    }
    const type = vnode.type;
    const props = vnode.props || {};
    if (typeof type === 'function') {
      const instKey = pathKey + '|' + (type.name || 'Anonymous');
      let inst = instances.get(instKey);
      if (!inst) {
        inst = { hooks: [] };
        instances.set(instKey, inst);
      }
      inst.lastSeen = gen;
      const prev = currentInst;
      currentInst = inst;
      inst.cursor = 0;
      let rendered;
      try {
        rendered = type(props);
      } finally {
        currentInst = prev;
      }
      return expand(rendered, pathKey + '.r', gen, parentElement);
    }
    if (typeof type === 'string') {
      const clean = { ...props };
      delete clean.children;
      const listeners = new Map();
      const node = { type, props: clean, children: [] };
      Object.defineProperty(node, 'parentElement', { value: parentElement, writable: true, configurable: true });
      node.addEventListener = (event, fn) => {
        const list = listeners.get(event) || [];
        list.push(fn);
        listeners.set(event, list);
        if (event === 'scroll') scrollHosts.add(node);
      };
      node.removeEventListener = (event, fn) => {
        const list = listeners.get(event) || [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
        if (event === 'scroll' && list.length === 0) scrollHosts.delete(node);
      };
      node.dispatch = (event, payload) => {
        for (const fn of [...(listeners.get(event) || [])]) fn(payload);
      };
      node.scrollTo = (options) => {
        const top = options && typeof options === 'object' ? Number(options.top) || 0 : Number(options) || 0;
        scrollRequests.push({ target: node, top, behavior: options && options.behavior });
        node.scrollTop = top;
      };
      node.scrollTop = 0;
      const children = node.children;
      // React keeps positional slots stable when a conditional child becomes null.
      // Flattened arrays that lost their null placeholders would renumber later
      // siblings, remounting stateful components (e.g. ConfigTab) whenever a
      // toast replaces null. Keep the outer index even for empty slots; only
      // nested arrays (map results) get their own keyed/indexed path.
      const addChild = (v, basePath, fallbackIndex) => {
        if (v === null || v === undefined || typeof v === 'boolean') return;
        if (Array.isArray(v)) {
          v.forEach((c, i) => addChild(c, basePath, i));
          return;
        }
        const k = v && typeof v === 'object' && v.props && v.props.key !== undefined ? ':' + v.props.key : ':' + fallbackIndex;
        const out = expand(v, basePath + '/' + fallbackIndex + k, gen, node);
        if (Array.isArray(out)) children.push(...out);
        else if (out !== null) children.push(out);
      };
      if (Array.isArray(props.children)) {
        props.children.forEach((c, i) => {
          if (Array.isArray(c)) addChild(c, pathKey + '/' + i + '[]', 0);
          else addChild(c, pathKey, i);
        });
      } else {
        addChild(props.children, pathKey, 0);
      }
      const ref = props.ref;
      if (typeof ref === 'function') ref(node);
      else if (ref && typeof ref === 'object') ref.current = node;
      return node;
    }
    return null;
  }

  function scheduleRender() {
    if (inPass) { dirty = true; return; }
    rerender();
  }

  function rerender() {
    let loops = 0;
    for (;;) {
      dirty = false;
      pendingEffects = [];
      const gen = ++generation;
      inPass = true;
      try {
        tree = expand(rootVNode, 'root', gen);
        for (const [key, inst] of [...instances]) {
          if (inst.lastSeen === gen) continue;
          for (const hook of inst.hooks) {
            if (hook && typeof hook.cleanup === 'function') {
              try { hook.cleanup(); } catch { /* cleanup must not break the next render */ }
            }
          }
          instances.delete(key);
        }
      } finally {
        inPass = false;
      }
      let effectLoops = 0;
      while (pendingEffects.length) {
        if (++effectLoops > 100) throw new Error('effect loop did not converge');
        const list = pendingEffects;
        pendingEffects = [];
        inPass = true;
        try {
          for (const item of list) {
            if (typeof item.hook.cleanup === 'function') {
              const cleanup = item.hook.cleanup;
              item.hook.cleanup = null;
              cleanup();
            }
            const out = item.fn();
            item.hook.cleanup = typeof out === 'function' ? out : null;
          }
        } finally {
          inPass = false;
        }
      }
      if (!dirty) break;
      if (++loops > 30) throw new Error('render loop did not converge');
    }
    return tree;
  }

  const ReactStub = {
    createElement,
    useState,
    useRef,
    useCallback,
    useEffect,
  };

  async function fetchBridge(url, init = {}) {
    const body = JSON.parse((init && init.body) || '{}');
    const req = {
      url, method: init.method || 'GET', credentials: init.credentials, headers: init.headers || {},
      action: body.action, payload: body.payload || {},
    };
    requests.push(req);
    try {
      const value = await fetchImpl(req.action, req.payload, req);
      return { ok: true, status: 200, json: async () => ({ ok: true, value }) };
    } catch (err) {
      return { ok: true, status: 200, json: async () => ({ ok: false, error: (err && err.message) || String(err) }) };
    }
  }

  const documentStub = {
    visibilityState: 'visible',
    head: {
      appendChild(el) { el.parentNode = documentStub.head; styleElements.push(el); },
      removeChild(el) {
        const i = styleElements.indexOf(el);
        if (i >= 0) styleElements.splice(i, 1);
        el.parentNode = null;
      },
    },
    getElementById(id) { return styleElements.find((el) => el.id === id) || null; },
    createElement(tag) {
      const el = { tagName: tag, id: '', textContent: '', parentNode: null };
      el.remove = () => {
        const i = styleElements.indexOf(el);
        if (i >= 0) styleElements.splice(i, 1);
        el.parentNode = null;
      };
      return el;
    },
  };

  const windowStub = {
    __ModuleLoader__: { load(def) { loaded = def; } },
    confirm(message) { confirmations.push(message); return confirmAnswer; },
    get scrollY() { return windowScrollTop; },
    get pageYOffset() { return windowScrollTop; },
    addEventListener(type, fn) {
      const list = windowListeners.get(type) || [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type) || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    getComputedStyle(el) {
      const classes = String((el && el.props && el.props.className) || '').split(/\s+/);
      return { overflowY: classes.includes('tluo-mem-page') ? 'auto' : 'visible' };
    },
    scrollTo(options) {
      const top = options && typeof options === 'object' ? Number(options.top) || 0 : Number(options) || 0;
      scrollRequests.push({ target: null, top, behavior: options && options.behavior });
      windowScrollTop = top;
    },
  };
  const sandbox = {
    console,
    document: documentStub,
    fetch: fetchBridge,
    setTimeout(fn, ms) {
      timerSeq += 1;
      timers.set(timerSeq, { kind: 'timeout', fn, ms });
      return timerSeq;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) {
      timerSeq += 1;
      timers.set(timerSeq, { kind: 'interval', fn, ms });
      return timerSeq;
    },
    clearInterval(id) { timers.delete(id); },
    window: windowStub,
  };
  vm.createContext(sandbox);
  new vm.Script(clientSource, { filename: 'client.js' }).runInContext(sandbox);
  assert.ok(loaded && loaded.id === 'dsh-tluo-memory', 'bundle must register under dsh-tluo-memory');
  const clientExports = loaded.factory((name) => {
    assert.equal(name, 'react', 'bundle may only require react');
    return ReactStub;
  });

  const slotCalls = [];
  const registered = [];
  const effectCleanups = [];
  let registrationSeq = 0;
  const fakeCtx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return cleanup;
    },
    slots: {
      inject(name, fn) {
        slotCalls.push(['inject', name]);
        let active = true;
        let inner = null;
        const run = () => {
          if (!active) return;
          inner = fn();
        };
        run();
        return () => {
          if (!active) return;
          active = false;
          if (typeof inner === 'function') inner();
          else if (inner && typeof inner.dispose === 'function') inner.dispose();
        };
      },
      register(meta, renderer) {
        const entry = { meta, renderer, id: ++registrationSeq, active: true };
        registered.push(entry);
        return () => {
          entry.active = false;
          const i = registered.indexOf(entry);
          if (i >= 0) registered.splice(i, 1);
        };
      },
    },
  };
  clientExports.apply(fakeCtx);

  function mount(vnode) {
    instances = new Map();
    pendingEffects = [];
    dirty = false;
    rootVNode = vnode;
    rerender();
  }

  async function flush(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  function simulateWindowScroll(top) {
    windowScrollTop = top;
    for (const fn of [...(windowListeners.get('scroll') || [])]) fn({ type: 'scroll', target: windowStub });
  }
  function simulateNodeScroll(node, top) {
    assert.ok(node && typeof node.dispatch === 'function', 'expected a rendered host node');
    node.scrollTop = top;
    node.dispatch('scroll', { type: 'scroll', target: node });
  }

  return {
    exports: clientExports, loaded, registered, slotCalls, styleElements, requests, confirmations, timers, document: documentStub,
    scrollRequests, simulateWindowScroll, simulateNodeScroll,
    scrollTargets: () => [...scrollHosts],
    getTree: () => tree,
    mount,
    mountView(view) {
      const fallback = registered.find((e) => e.meta.name === 'plugins.row.config' && e.meta.key === 'dsh-tluo-memory#tluo-memory');
      assert.ok(fallback, 'fallback plugins.row.config registration must always exist');
      mount(createElement(fallback.renderer, { view }));
      return tree;
    },
    flush,
    setConfirm(value) { confirmAnswer = value; },
    dispose() {
      while (effectCleanups.length) {
        const cleanup = effectCleanups.pop();
        cleanup();
      }
    },
    h: createElement,
  };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node === 'string') return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) findAll(child, pred, out);
  return out;
}
function nodeText(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  return (node.children || []).map(nodeText).join('');
}
function hasClass(node, name) {
  return String((node && node.props && node.props.className) || '').split(/\s+/).includes(name);
}
function button(harness, label, { exact = false } = {}) {
  const matches = findAll(harness.getTree(), (n) => n.type === 'button' && (exact ? nodeText(n) === label : nodeText(n).includes(label)));
  assert.ok(matches.length > 0, 'button not found: ' + label);
  return matches[0];
}
function clickButton(harness, label, opts = {}) {
  const btn = button(harness, label, opts);
  assert.notEqual(btn.props.disabled, true, 'button is disabled: ' + label);
  btn.props.onClick();
}
function hasButton(harness, label, opts = {}) {
  const matches = findAll(harness.getTree(), (n) => n.type === 'button' && (opts.exact ? nodeText(n) === label : nodeText(n).includes(label)));
  return matches.length > 0;
}
function openTab(harness, label) {
  const tabs = findAll(harness.getTree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-tab') && nodeText(n).includes(label));
  assert.equal(tabs.length, 1, 'tab not uniquely found: ' + label);
  tabs[0].props.onClick();
}
function setValue(node, value) {
  assert.equal(typeof node.props.onChange, 'function', 'control has no onChange');
  node.props.onChange({ target: { value } });
}
function setChecked(node, checked) {
  assert.equal(typeof node.props.onChange, 'function', 'checkbox has no onChange');
  node.props.onChange({ target: { checked } });
}
function toastText(harness) {
  const toasts = findAll(harness.getTree(), (n) => hasClass(n, 'tluo-mem-toast'));
  return toasts.map(nodeText).join('\n');
}
function configControl(tree, key) {
  const fields = findAll(tree, (n) => n.type === 'div'
    && hasClass(n, 'tluo-mem-config-field')
    && findAll(n, (c) => c.type === 'code' && nodeText(c) === key).length === 1);
  assert.equal(fields.length, 1, 'config field not found: ' + key);
  const controls = findAll(fields[0], (n) => ['input', 'select', 'textarea'].includes(n.type));
  assert.equal(controls.length, 1, 'expected one control in config field ' + key);
  return controls[0];
}
function configFieldText(tree, key) {
  const fields = findAll(tree, (n) => n.type === 'div'
    && hasClass(n, 'tluo-mem-config-field')
    && findAll(n, (c) => c.type === 'code' && nodeText(c) === key).length === 1);
  return nodeText(fields[0]);
}
function requestsOf(harness, action) {
  return harness.requests.filter((r) => r.action === action);
}

function makeDashboard(configOverrides, counts = {}) {
  const cfg = configSnapshot(configOverrides);
  return {
    version: 8,
    stats: { memories: 7, candidates: 3, pending: 2 },
    ownerManual: { total: counts.ownerTotal ?? 1, active: counts.ownerTotal ?? 1 },
    pins: { total: counts.pinsTotal ?? 1 },
    proposals: counts.proposals || { pending: 1, approved: 0, rejected: 1 },
    forget: {
      preview: counts.preview || { count: 1, ids: ['m-old'], retentionDays: 30 },
      logCount: counts.logCount ?? 1,
      timer: {
        enabled: true, intervalMs: 86400000, initialDelayMs: 15000, scheduled: true, running: false,
        sweeps: 3, lastAttemptAt: NOW - 1000, lastSweepAt: NOW - 2000, lastError: null, lastForgotten: 0, lastEligible: 1,
      },
      retentionDays: 30,
    },
    feedback: counts.feedback || {
      total: 9, byKind: { exposed: 4, judged: 5 }, judgedCount: 5, scoredJudgedCount: 1,
      scoredJudged: [{ memoryId: 'mem-1', score: 0.8, note: '真的帮到了', createdAt: NOW - 1000 }],
      recentJudged: [
        { memoryId: 'mem-1', score: 0.8, note: '真的帮到了', createdAt: NOW - 1000 },
        { memoryId: 'mem-2', score: null, note: '判断不了', createdAt: NOW - 2000 },
      ],
    },
    flagged: [],
    s2: {
      enabled: cfg.s2Enabled, autoTriggers: cfg.s2AutoTriggers,
      state: { lastFullScanAt: NOW - 10000, lastBacklogScanAt: null, lastIdleScanAt: null, lastCollectError: null },
      running: counts.running ?? null, snapshot: counts.snapshot ?? null, lastRun: null,
      ...(counts.lastFinishedByRole !== undefined ? { lastFinishedByRole: counts.lastFinishedByRole } : {}),
      ...(counts.usage !== undefined ? { usage: counts.usage } : {}),
    },
    config: cfg,
    configFields: CONFIG_FIELDS,
    configGroups: CONFIG_GROUPS,
    configEditable: counts.configEditable !== false,
    configEditReason: counts.configEditReason || '',
    workspaces: [{ path: 'D:\\proj', name: 'proj' }],
    recentRuns: counts.runs || [],
    maintenanceAvailable: true,
    errors: counts.errors || [],
  };
}

function terminalByRole(runs) {
  const result = { idle: null, backlog: null, timer: null };
  for (const run of runs || []) {
    if (!['completed', 'partial', 'failed', 'skipped'].includes(run.status)) continue;
    const role = run.role || run.trigger;
    if (!result[role]) result[role] = run;
    else if (run.startedAt > result[role].startedAt || (run.startedAt === result[role].startedAt && (run.endedAt || 0) > (result[role].endedAt || 0))) result[role] = run;
  }
  return result;
}

function createBackendHarness() {
  const manualA = {
    id: 'm-owner-1', origin: 'owner', domain: 'project', domainKey: 'D:\\proj',
    content: '用户原话：发布前必须亲自确认。', summary: '发布前人工确认', keywords: ['发布'],
    confidence: 0.7, salience: 0.5, recall: 'unlisted', validity: 'valid',
    createdAt: NOW - 10000, updatedAt: NOW - 1000, version: 1,
  };
  const victim = {
    id: 'm-derived-1', origin: 'derived', domain: 'project', domainKey: 'D:\\proj',
    content: '系统提炼：上线前应确认。', summary: '上线前确认', keywords: [], confidence: 0.8, salience: 0.4,
    recall: 'unlisted', validity: 'valid', createdAt: NOW - 5000, updatedAt: NOW - 2000, version: 1,
  };
  const keep = { ...manualA, content: '用户人工原话：发布前必须由我本人确认。' };
  const pendingProposal = {
    id: 'mp-1', keepId: keep.id, mergeIds: [victim.id], keep, merge: [victim],
    content: keep.content + '\n' + victim.content, summary: '发布前人工确认（合并稿）',
    reason: '整理流程认为这些记忆应合并', requestedBy: 's2-merge', status: 'pending', createdAt: NOW - 500, applicable: true,
  };
  const historyProposal = {
    id: 'mp-0', keepId: 'm-old-keep', mergeIds: ['m-old-merge'],
    keep: { ...victim, id: 'm-old-keep', content: '旧保留条目内容', summary: '旧保留条目' },
    merge: [{ ...victim, id: 'm-old-merge', content: '旧并入条目内容', summary: '旧并入条目' }],
    content: '历史合并稿', summary: '历史合并', reason: '以前申请过', requestedBy: 's2-merge',
    status: 'rejected', createdAt: NOW - 100000, decidedAt: NOW - 90000, decidedBy: 'owner', decideNote: '两条不是同一件事', applicable: false,
  };
  const state = {
    config: {
      ...Object.fromEntries(CONFIG_FIELDS.map((f) => [f.key, f.default])),
      s2AutoTriggers: true,
    },
    manualItems: [manualA],
    pins: [{ id: 'pin-1', scope: 'global', scopeKey: '', content: '回答先给结论。', createdAt: NOW, updatedAt: NOW }],
    proposals: [pendingProposal, historyProposal],
    runs: [{ id: 'run-1', runId: 'r-1', role: 'timer', status: 'completed', startedAt: NOW - 60000, endedAt: NOW - 30000, changes: 2, findings: 1 }],
    log: [{ id: 'del-1', memoryId: 'm-old', mode: 'auto', origin: 'derived', reason: 'retention-old', deletedAt: NOW - 3600000, cleaned: { candidates: 2, feedback: 1 } }],
    preview: { count: 1, ids: ['m-old'], retentionDays: 30 },
    logCount: 1,
    configEditable: true,
    configEditReason: '',
    failRunStart: false,
    failProposalDelete: false,
    s2Running: false,
    s2Snapshot: {
      idle: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
      timer: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
    },
  };
  const calls = {
    manualSave: [], manualDelete: [], pinSet: [], pinRemove: [], proposalApprove: [], proposalReject: [], proposalDelete: [],
    runStart: [], sweep: 0, configSave: [], ownerReview: [], ownerEdit: [], ownerDelete: [],
  };

  function buildDashboard() {
    const proposals = { pending: 0, approved: 0, rejected: 0 };
    for (const p of state.proposals) proposals[p.status] += 1;
    const finishedByRole = state.lastFinishedByRole !== undefined ? state.lastFinishedByRole : terminalByRole(state.runs);
    return makeDashboard(state.config, {
      proposals, ownerTotal: state.manualItems.length, pinsTotal: state.pins.length,
      preview: state.preview, logCount: state.logCount, runs: state.runs,
      lastFinishedByRole: finishedByRole,
      configEditable: state.configEditable, configEditReason: state.configEditReason,
      running: state.s2Running, snapshot: state.s2Snapshot,
      ...(state.s2Usage !== undefined ? { usage: state.s2Usage } : {}),
    });
  }
  const handlers = {
    dashboard: () => buildDashboard(),
    'ui.entryState': () => ({
      sidebarEntry: state.config.uiSidebarEntry !== false,
      settingsEntry: state.config.uiSettingsEntry === true,
    }),
    'models.list': () => ({
      available: true,
      providers: [
        {
          id: 'opencode-go', name: 'OpenCode Go', error: null,
          models: [
            { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', description: '快速模型', inputModalities: ['text'] },
            { id: 'deepseek-v4.1', name: 'DeepSeek V4.1', description: '主力模型', inputModalities: ['text', 'image'] },
          ],
        },
        { id: 'openai', name: 'OpenAI', error: null, models: [{ id: 'gpt-5', name: 'GPT-5', description: '', inputModalities: ['text'] }] },
        { id: 'broken', name: 'Broken', error: '模型列表超时', models: [] },
      ],
      embedding: { available: false, reason: 'DSH llm 目录只提供对话模型；本插件当前不使用向量模型或向量检索。' },
    }),
    'manual.list': () => state.manualItems.map((m) => ({ ...m })),
    'memory.list': () => (state.memoryItems || state.manualItems).map((m) => ({ ...m, keywords: [...(m.keywords || [])] })),
    'manual.save': (p) => {
      calls.manualSave.push(p);
      if (p.id) {
        const i = state.manualItems.findIndex((m) => m.id === p.id);
        const old = state.manualItems[i];
        state.manualItems[i] = {
          ...old, ...p, origin: 'owner', updatedAt: NOW + 1000,
          summary: p.summary ?? (p.content || '').slice(0, 120),
        };
        return state.manualItems[i];
      }
      const next = {
        ...manualA, id: 'm-owner-new', content: p.content, keywords: p.keywords || [], confidence: p.confidence,
        domain: p.scope === 'workspace' ? 'project' : (p.scope === 'session' ? 'task' : 'owner'),
        domainKey: p.scopeKey || '', summary: p.summary ?? p.content.slice(0, 120),
        createdAt: NOW + 1, updatedAt: NOW + 1, version: 1,
      };
      state.manualItems.unshift(next);
      return next;
    },
    'manual.delete': (p) => {
      calls.manualDelete.push(p);
      state.manualItems = state.manualItems.filter((m) => m.id !== p.id);
      return { forgotten: true, memoryId: p.id };
    },
    'memory.owner.review': (p) => {
      calls.ownerReview.push(p);
      const list = state.memoryItems || state.manualItems;
      const i = list.findIndex((m) => m.id === p.id);
      if (i < 0) throw new Error('memory not found: ' + p.id);
      const old = list[i];
      if (old.version !== p.expectVersion) throw new Error('memory ' + p.id + ' version conflict: expected ' + p.expectVersion + ' but found ' + old.version);
      if (!['approve', 'untrusted'].includes(p.decision)) throw new Error('invalid owner review decision');
      const next = {
        ...old, version: old.version + 1, updatedAt: NOW + 5000,
        confidence: Number.isFinite(p.confidence) ? p.confidence : old.confidence,
        ...(p.decision === 'approve'
          ? { needsReview: false, questioned: false, questionedBy: null, questionedNote: null, questionedAt: null }
          : { needsReview: false, questioned: true, questionedBy: 'owner', questionedNote: String(p.note || '').trim() || 'owner 标记该条记忆不可信', questionedAt: NOW + 5000 }),
      };
      list[i] = next;
      return { ...next, keywords: [...(next.keywords || [])] };
    },
    'memory.owner.edit': (p) => {
      calls.ownerEdit.push(p);
      const list = state.memoryItems || state.manualItems;
      const i = list.findIndex((m) => m.id === p.id);
      if (i < 0) throw new Error('memory not found: ' + p.id);
      const old = list[i];
      if (old.version !== p.expectVersion) throw new Error('memory ' + p.id + ' version conflict: expected ' + p.expectVersion + ' but found ' + old.version);
      const next = {
        ...old, content: p.content, summary: p.summary || p.content.slice(0, 120), keywords: [...p.keywords],
        confidence: p.confidence, version: old.version + 1, updatedAt: NOW + 6000,
      };
      list[i] = next;
      return { ...next, keywords: [...next.keywords] };
    },
    'memory.owner.delete': (p) => {
      calls.ownerDelete.push(p);
      if (p.confirm !== true) throw new Error('owner delete requires explicit confirmation');
      const list = state.memoryItems || state.manualItems;
      const i = list.findIndex((m) => m.id === p.id);
      if (i < 0) throw new Error('memory not found: ' + p.id);
      const old = list[i];
      if (old.version !== p.expectVersion) throw new Error('memory ' + p.id + ' version conflict: expected ' + p.expectVersion + ' but found ' + old.version);
      list.splice(i, 1);
      if (state.memoryItems) state.manualItems = state.manualItems.filter((m) => m.id !== p.id);
      return { id: p.id, forgotten: true, cleaned: { findings: 1 } };
    },
    'pinned.list': () => state.pins.map((p) => ({ ...p })),
    'pinned.set': (p) => {
      calls.pinSet.push(p);
      if (p.id) {
        const i = state.pins.findIndex((x) => x.id === p.id);
        state.pins[i] = { ...state.pins[i], ...p, updatedAt: NOW + 1000 };
        return state.pins[i];
      }
      const next = { id: 'pin-new', ...p, createdAt: NOW + 1, updatedAt: NOW + 1 };
      state.pins.push(next);
      return next;
    },
    'pinned.remove': (p) => {
      calls.pinRemove.push(p);
      const before = state.pins.length;
      state.pins = state.pins.filter((x) => x.id !== p.id);
      return { removed: state.pins.length < before };
    },
    'proposals.list': () => state.proposals.map((p) => ({ ...p, applicable: p.status === 'pending' })),
    'proposals.approve': (p) => {
      calls.proposalApprove.push(p);
      const i = state.proposals.findIndex((x) => x.id === p.id);
      const old = state.proposals[i];
      state.proposals[i] = {
        ...old, status: 'approved', content: p.content, summary: p.summary,
        decidedAt: NOW + 2000, decidedBy: 'owner', decideNote: p.note, resultMemoryId: old.keepId,
      };
      return { memoryId: old.keepId, origin: 'owner', ok: true };
    },
    'proposals.reject': (p) => {
      calls.proposalReject.push(p);
      const i = state.proposals.findIndex((x) => x.id === p.id);
      const old = state.proposals[i];
      state.proposals[i] = { ...old, status: 'rejected', decidedAt: NOW + 2000, decidedBy: 'owner', decideNote: p.note };
      return { rejected: true };
    },
    'proposals.delete': (p) => {
      calls.proposalDelete.push(p);
      if (state.failProposalDelete) throw new Error('删除申请记录失败');
      const old = state.proposals.find((x) => x.id === p.id);
      if (!old) throw new Error('merge proposal not found: ' + p.id);
      if (old.status === 'pending') throw new Error('pending merge proposal must be rejected before removal: ' + p.id);
      state.proposals = state.proposals.filter((x) => x.id !== p.id);
      return { id: p.id, removed: true };
    },
    'runs.list': () => state.runs.slice(),
    'run.start': (p) => {
      calls.runStart.push(p);
      if (state.failRunStart) throw new Error('宿主维护接口不可用');
      return { accepted: true, status: 'queued', detail: 'queued' };
    },
    'forget.log': () => state.log.slice(),
    'forget.sweep': () => {
      calls.sweep += 1;
      const ids = state.preview.ids.slice();
      state.preview = { ...state.preview, ids: [], count: 0 };
      state.logCount += 1;
      state.log.unshift({ id: 'del-2', memoryId: ids[0] || 'none', mode: 'auto', origin: 'derived', reason: 'owner-panel-sweep', deletedAt: NOW + 3000, cleaned: { candidates: 1 } });
      return { forgotten: ids.length, eligible: ids.length, ids, retentionDays: 30, cleaned: {} };
    },
    'config.save': (p) => {
      calls.configSave.push(p);
      // A real save restarts the plugin asynchronously: the dashboard keeps
      // serving the old config until the host has actually reloaded it.
      state.pendingConfig = { ...p.patch };
      return { status: 'saved', changed: Object.keys(p.patch) };
    },
  };
  const harness = createHarness(async (action, payload) => {
    if (!handlers[action]) throw new Error('unknown action in test stub: ' + action);
    return handlers[action](payload);
  });
  return { harness, state, calls, handlers };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

await ta('客户端模块清单与 slot 注册：声明 ./client、只依赖 react、保留详情行兜底并默认注册侧栏入口', async () => {
  assert.equal(pkg.exports['./client'], './client.js');
  assert.ok(pkg.files.includes('client.js'));
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-renderer'));

  const harness = createHarness(async () => { throw new Error('summary view must not call fetch'); });
  assert.equal(harness.loaded.id, 'dsh-tluo-memory');
  assert.deepEqual([...harness.exports.inject], ['slots']);
  assert.equal(harness.styleElements.length, 1);
  assert.equal(harness.styleElements[0].id, 'tluo-mem-settings-style');
  assert.match(harness.styleElements[0].textContent, /\.tluo-mem-config-bar/);
  assert.match(harness.styleElements[0].textContent, /--dsw-alias-label-primary/);
  assert.match(harness.styleElements[0].textContent, /\.tluo-mem-page \{[^}]*overflow-y: auto/, '侧栏主面板容器必须自己纵向滚动');
  assert.deepEqual(harness.slotCalls, [
    ['inject', 'plugins.row.config'],
    ['inject', 'main'],
    ['inject', 'sidebar.panellist'],
  ]);
  const fallback = harness.registered.find((e) => e.meta.name === 'plugins.row.config');
  assert.ok(fallback, '插件详情页兜底入口必须始终注册');
  assert.equal(fallback.meta.key, 'dsh-tluo-memory#tluo-memory');
  const sidebarMain = harness.registered.find((e) => e.meta.name === 'main');
  assert.ok(sidebarMain, '侧栏默认开启：应注册 main 面板');
  assert.equal(sidebarMain.meta.key, 'dsh-tluo-memory');
  const sidebarEntry = harness.registered.find((e) => e.meta.name === 'sidebar.panellist');
  assert.ok(sidebarEntry, '侧栏默认开启：应注册 sidebar.panellist');
  assert.equal(sidebarEntry.meta.id, 'dsh-tluo-memory');
  assert.equal(sidebarEntry.meta.order, 40);
  assert.equal(sidebarEntry.meta.label(), '长期记忆');
  assert.equal(typeof sidebarEntry.renderer, 'function');
  assert.equal(harness.registered.some((e) => e.meta.name === 'settings.section'), false, '设置入口默认关闭');
  await harness.flush();
  assert.equal(requestsOf(harness, 'dashboard').length, 0, 'apply/摘要视图不应拉取业务总览');
  assert.equal(requestsOf(harness, 'ui.entryState').length, 1, 'apply 应拉取一次入口状态');

  harness.mountView('summary');
  const text = nodeText(harness.getTree());
  assert.match(text, /长期记忆 · 人工与整理/);
  assert.match(text, /人工原文不可被 agent 修改/);
  assert.match(text, /合并需 owner 审批/);
  assert.match(text, /每日自动遗忘/);
  assert.equal(requestsOf(harness, 'dashboard').length, 0);
});

await ta('面板入口开关：兜底常驻、侧栏默认开/设置默认关，状态变化动态显隐，轮询与卸载清理', async () => {
  const flags = { sidebarEntry: true, settingsEntry: false };
  let failEntryState = false;
  const harness = createHarness(async (action) => {
    if (action === 'ui.entryState') {
      if (failEntryState) throw new Error('宿主桥暂时不可用');
      return { ...flags };
    }
    throw new Error('unexpected action in entry-state test: ' + action);
  });
  await harness.flush();
  const names = () => harness.registered.map((e) => `${e.meta.name}:${e.meta.id || e.meta.key || ''}`).sort();
  assert.deepEqual(names(), [
    'main:dsh-tluo-memory',
    'plugins.row.config:dsh-tluo-memory#tluo-memory',
    'sidebar.panellist:dsh-tluo-memory',
  ]);
  const poll = [...harness.timers.values()].find((t) => t.kind === 'interval' && t.ms === 4000);
  assert.ok(poll, '客户端应注册 4 秒入口状态轮询');

  // 只开设置入口：侧栏 main + sidebar.panellist 一起注销，设置页入口注册。
  flags.sidebarEntry = false;
  flags.settingsEntry = true;
  poll.fn();
  await harness.flush();
  assert.deepEqual(names(), [
    'plugins.row.config:dsh-tluo-memory#tluo-memory',
    'settings.section:dsh-tluo-memory',
  ]);
  const settings = harness.registered.find((e) => e.meta.name === 'settings.section');
  assert.equal(settings.meta.order, 40);
  assert.equal(settings.meta.label(), '长期记忆');

  // 两个都开：三个入口并存。
  flags.sidebarEntry = true;
  flags.settingsEntry = true;
  poll.fn();
  await harness.flush();
  assert.equal(names().length, 4);

  // 页面隐藏时跳过轮询；恢复可见后继续同步。
  harness.document.visibilityState = 'hidden';
  const callsBeforeHidden = requestsOf(harness, 'ui.entryState').length;
  poll.fn();
  await harness.flush();
  assert.equal(requestsOf(harness, 'ui.entryState').length, callsBeforeHidden, 'hidden 页面不应轮询');
  harness.document.visibilityState = 'visible';

  // 宿主桥暂时失败：保留上次成功的入口状态，不因网络错误误删入口。
  failEntryState = true;
  const beforeFailure = names();
  poll.fn();
  await harness.flush();
  assert.deepEqual(names(), beforeFailure, '桥失败时必须保留上次状态');
  failEntryState = false;

  // 两个都关：只剩兜底入口。
  flags.sidebarEntry = false;
  flags.settingsEntry = false;
  poll.fn();
  await harness.flush();
  assert.deepEqual(names(), ['plugins.row.config:dsh-tluo-memory#tluo-memory']);

  // 重新开启，确认动态注册可用；随后模拟插件卸载，所有新增入口、样式与轮询定时器都应清理。
  flags.sidebarEntry = true;
  flags.settingsEntry = true;
  poll.fn();
  await harness.flush();
  assert.equal(names().length, 4);
  harness.dispose();
  assert.deepEqual(names(), ['plugins.row.config:dsh-tluo-memory#tluo-memory'], '卸载后兜底外的入口都应注销');
  assert.equal(harness.styleElements.length, 0, '卸载时移除注入的样式');
  assert.equal([...harness.timers.values()].some((t) => t.kind === 'interval' && t.ms === 4000), false, '卸载时清理轮询定时器');

  // 侧栏图标：18x18 使用 currentColor 的 SVG；主面板/设置页容器直接渲染同一套 MemoryPanel。
  const iconHarness = createHarness(async (action) => {
    if (action === 'ui.entryState') return { sidebarEntry: true, settingsEntry: true };
    throw new Error('not used');
  });
  await iconHarness.flush();
  const iconEntry = iconHarness.registered.find((e) => e.meta.name === 'sidebar.panellist');
  const mainEntry = iconHarness.registered.find((e) => e.meta.name === 'main');
  const settingsEntry = iconHarness.registered.find((e) => e.meta.name === 'settings.section');
  iconHarness.mount(iconHarness.h(iconEntry.renderer, {}));
  const iconTree = iconHarness.getTree();
  assert.equal(iconTree.type, 'svg');
  assert.equal(iconTree.props.width, 18);
  assert.equal(iconTree.props.height, 18);
  assert.equal(iconTree.props['aria-hidden'], 'true');
  iconHarness.mount(iconHarness.h(mainEntry.renderer, {}));
  assert.match(nodeText(iconHarness.getTree()), /长期记忆 · 人工与整理/);
  assert.ok(findAll(iconHarness.getTree(), (n) => hasClass(n, 'tluo-mem-page')).length >= 1, 'main 入口应有页面容器');
  iconHarness.mount(iconHarness.h(settingsEntry.renderer, {}));
  assert.match(nodeText(iconHarness.getTree()), /长期记忆 · 人工与整理/);
  assert.ok(findAll(iconHarness.getTree(), (n) => hasClass(n, 'tluo-mem-settings-page')).length >= 1, '设置入口应有设置页容器');
  iconHarness.dispose();
});

await ta('设置面板全链路：总览、记忆总表与人工记忆 CRUD、置顶、合并审批、反馈、整理运行、遗忘清理', async () => {
  const { harness, state, calls } = createBackendHarness();

  // First page load shows a loading state, then loads the dashboard via same-origin POST RPC.
  harness.mountView('page');
  assert.match(nodeText(harness.getTree()), /正在连接宿主/);
  await harness.flush();
  const firstDashboard = requestsOf(harness, 'dashboard')[0];
  assert.equal(firstDashboard.action, 'dashboard');
  assert.equal(firstDashboard.url, '/api/tluo-memory/rpc');
  assert.equal(firstDashboard.method, 'POST');
  assert.equal(firstDashboard.credentials, 'same-origin');
  assert.equal(firstDashboard.headers['content-type'], 'application/json');
  assert.deepEqual(firstDashboard.payload, {});

  let tree = harness.getTree();
  assert.match(nodeText(tree), /已同步 · 8 秒自动刷新/);
  const tabs = findAll(tree, (n) => hasClass(n, 'tluo-mem-tab'));
  assert.deepEqual(tabs.map((t) => nodeText(t).replace(/\d+$/, '')), ['总览', '记忆', '置顶', '合并申请', '反馈观察', '整理运行', '遗忘清理', '运行配置']);
  assert.match(nodeText(tree), /有 1 条合并申请等待你审批/);
  assert.match(nodeText(tree), /查看合并申请/);
  assert.match(nodeText(tree), /自动遗忘定时器/);
  assert.match(nodeText(tree), /等待下次/);
  assert.doesNotMatch(nodeText(tree), /自动整理当前未完全开启/);
  assert.match(nodeText(tree), /仍可处理的举旗/);
  assert.match(nodeText(tree), /当前没有仍可处理的待复核\/被举旗记忆/);

  // ---- Memory tab: full catalog list with single-line rows; owner CRUD stays available for origin=owner.
  openTab(harness, '记忆');
  await harness.flush();
  tree = harness.getTree();
  assert.equal(requestsOf(harness, 'memory.list').length, 1);
  assert.match(nodeText(tree), /全部记忆都在这里，按来源分级保护/);
  assert.match(nodeText(tree), /共 1 条记忆 · 当前显示 1 条/);
  assert.match(nodeText(tree), /发布前人工确认/);
  assert.match(nodeText(tree), /人工录入/);
  assert.match(nodeText(tree), /owner/);

  clickButton(harness, '+ 新建人工记忆', { exact: true });
  tree = harness.getTree();
  assert.match(nodeText(tree), /新建人工记忆/);
  let textareas = findAll(tree, (n) => n.type === 'textarea');
  assert.equal(textareas.length, 1);
  setValue(textareas[0], '  新人工约定：回答先给结论  ');
  const summaryInput = findAll(harness.getTree(), (n) => n.type === 'input' && n.props.placeholder === '可选，一句话摘要')[0];
  assert.ok(summaryInput, 'summary input expected');
  setValue(summaryInput, '   ');
  setValue(findAll(harness.getTree(), (n) => n.type === 'input' && n.props.placeholder === '可选')[0], '结论，格式, 结论');
  setValue(findAll(harness.getTree(), (n) => n.type === 'input' && n.props.type === 'number')[0], '0.85');
  clickButton(harness, '创建', { exact: true });
  await harness.flush();
  assert.equal(calls.manualSave.length, 1);
  assert.deepEqual(calls.manualSave[0], {
    scope: 'workspace', scopeKey: 'D:\\proj', content: '新人工约定：回答先给结论',
    keywords: ['结论', '格式'], confidence: 0.85,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(calls.manualSave[0], 'summary'), false, 'blank summary must be omitted');
  assert.equal(Object.prototype.hasOwnProperty.call(calls.manualSave[0], 'id'), false, 'new manual memory must not send id');
  assert.match(toastText(harness), /人工记忆已创建/);
  assert.match(nodeText(harness.getTree()), /共 2 条记忆 · 当前显示 2 条/);

  // Edit the original owner memory and clear its summary -> omit summary so the host re-derives it.
  const editButtons = findAll(harness.getTree(), (n) => n.type === 'button' && nodeText(n) === '编辑');
  assert.equal(editButtons.length, 2);
  editButtons[1].props.onClick(); // manualA is second (new item was unshifted)
  tree = harness.getTree();
  assert.match(nodeText(tree), /编辑人工记忆/);
  const editSummary = findAll(tree, (n) => n.type === 'input' && n.props.placeholder === '可选，一句话摘要')[0];
  assert.equal(editSummary.props.value, '发布前人工确认');
  setValue(editSummary, '');
  const editContent = findAll(harness.getTree(), (n) => n.type === 'textarea')[0];
  setValue(editContent, '用户原话：发布前必须由我本人确认。');
  clickButton(harness, '保存修改', { exact: true });
  await harness.flush();
  assert.equal(calls.manualSave.length, 2);
  assert.equal(calls.manualSave[1].id, 'm-owner-1');
  assert.equal(calls.manualSave[1].content, '用户原话：发布前必须由我本人确认。');
  assert.equal(Object.prototype.hasOwnProperty.call(calls.manualSave[1], 'summary'), false, 'cleared summary must be omitted on edit');
  assert.match(toastText(harness), /人工记忆已更新/);

  // Client-side validation: blank content never reaches the host bridge.
  clickButton(harness, '+ 新建人工记忆', { exact: true });
  clickButton(harness, '创建', { exact: true });
  await harness.flush();
  assert.equal(calls.manualSave.length, 2, 'invalid form must not call manual.save');
  assert.match(toastText(harness), /正文不能为空/);
  clickButton(harness, '取消', { exact: true });

  // Destructive delete requires an explicit confirm, then refreshes list and dashboard.
  harness.setConfirm(false);
  let deleteButtons = findAll(harness.getTree(), (n) => n.type === 'button' && nodeText(n) === '永久删除');
  assert.equal(deleteButtons.length, 2);
  deleteButtons[1].props.onClick();
  await harness.flush();
  assert.equal(calls.manualDelete.length, 0);
  assert.match(harness.confirmations.at(-1), /永久删除这条人工记忆/);
  harness.setConfirm(true);
  deleteButtons = findAll(harness.getTree(), (n) => n.type === 'button' && nodeText(n) === '永久删除');
  deleteButtons[1].props.onClick();
  await harness.flush();
  assert.equal(calls.manualDelete.length, 1);
  assert.deepEqual(calls.manualDelete[0], { id: 'm-owner-1', confirm: true });
  assert.match(toastText(harness), /人工记忆已永久删除/);
  assert.match(nodeText(harness.getTree()), /共 1 条记忆 · 当前显示 1 条/);

  // ---- Pins: list, create, client-side length guard, no network on invalid.
  const dashboardCallsBeforePins = requestsOf(harness, 'dashboard').length;
  openTab(harness, '置顶');
  await harness.flush();
  tree = harness.getTree();
  assert.equal(requestsOf(harness, 'pinned.list').length, 1);
  assert.match(nodeText(tree), /置顶是独立于记忆表的固定提示/);
  assert.match(nodeText(tree), /共 1 条置顶/);
  assert.match(nodeText(tree), /回答先给结论。/);
  clickButton(harness, '+ 新建置顶', { exact: true });
  tree = harness.getTree();
  assert.match(nodeText(tree), /新建置顶/);
  setValue(findAll(tree, (n) => n.type === 'textarea')[0], '始终用中文回答');
  clickButton(harness, '添加置顶', { exact: true });
  await harness.flush();
  assert.equal(calls.pinSet.length, 1);
  assert.deepEqual(calls.pinSet[0], { scope: 'global', scopeKey: '', content: '始终用中文回答' });
  assert.match(toastText(harness), /置顶已添加/);
  assert.match(nodeText(harness.getTree()), /共 2 条置顶/);

  clickButton(harness, '+ 新建置顶', { exact: true });
  setValue(findAll(harness.getTree(), (n) => n.type === 'textarea')[0], 'x'.repeat(1001));
  clickButton(harness, '添加置顶', { exact: true });
  await harness.flush();
  assert.equal(calls.pinSet.length, 1, 'too-long pin must not call pinned.set');
  assert.match(toastText(harness), /置顶内容最多 1000 个字符/);
  clickButton(harness, '取消', { exact: true });

  // ---- Proposals: both original texts visible, owner can adjust, confirm mentions owner protection.
  openTab(harness, '合并申请');
  await harness.flush();
  tree = harness.getTree();
  assert.equal(requestsOf(harness, 'proposals.list').length, 1);
  assert.match(nodeText(tree), /人工记忆与系统记忆的合并，只由你决定/);
  assert.match(nodeText(tree), /待审批 1 条 · 历史 1 条/);
  assert.match(nodeText(tree), /用户人工原话：发布前必须由我本人确认。/);
  assert.match(nodeText(tree), /系统提炼：上线前应确认。/);
  assert.match(nodeText(tree), /涉及人工记忆/);
  assert.match(nodeText(tree), /申请人 s2-merge/);
  assert.match(nodeText(tree), /两条不是同一件事/);
  const proposalTextarea = findAll(tree, (n) => n.type === 'textarea')[0];
  setValue(proposalTextarea, '人工与系统合并后，由 owner 确认的正文');
  const proposalSummary = findAll(tree, (n) => n.type === 'input' && n.props.value === '发布前人工确认（合并稿）')[0];
  assert.ok(proposalSummary, 'proposal summary input expected');
  setValue(proposalSummary, 'owner 裁定后的摘要');
  const proposalNote = findAll(harness.getTree(), (n) => n.type === 'input' && String(n.props.placeholder || '').includes('驳回时建议写明原因'))[0];
  setValue(proposalNote, '同意，保留人工原文核心');
  harness.setConfirm(false);
  clickButton(harness, '批准合并', { exact: true });
  await harness.flush();
  assert.equal(calls.proposalApprove.length, 0);
  assert.match(harness.confirmations.at(-1), /其中包含人工记忆/);
  assert.match(harness.confirmations.at(-1), /origin = owner/);
  assert.match(harness.confirmations.at(-1), /不是物理删除/);
  harness.setConfirm(true);
  clickButton(harness, '批准合并', { exact: true });
  await harness.flush();
  assert.equal(calls.proposalApprove.length, 1);
  assert.deepEqual(calls.proposalApprove[0], {
    id: 'mp-1', content: '人工与系统合并后，由 owner 确认的正文',
    summary: 'owner 裁定后的摘要', note: '同意，保留人工原文核心',
  });
  assert.match(toastText(harness), /合并已批准，保留条目 m-owner-1（来源：owner）/);
  tree = harness.getTree();
  assert.match(nodeText(tree), /待审批 0 条 · 历史 2 条/);
  assert.match(nodeText(tree), /已批准/);
  assert.match(nodeText(tree), /同意，保留人工原文核心/);
  // Approved record keeps its stored merged body (not just the approval note) and is deletable.
  assert.match(nodeText(tree), /批准的合并正文（保存在申请记录）/);
  assert.match(nodeText(tree), /人工与系统合并后，由 owner 确认的正文/);
  assert.match(nodeText(tree), /历史合并稿/);
  assert.equal(findAll(tree, (n) => n.type === 'button' && nodeText(n) === '删除记录').length, 2);

  // Even when participants were forgotten/archived and the bridge can only send missing sentinels,
  // the decided body still renders and the record stays deletable.
  state.proposals = state.proposals.map((p) => (p.id === 'mp-1'
    ? { ...p, keep: { id: 'm-owner-1', missing: true }, merge: [{ id: 'm-derived-1', missing: true }] }
    : p));
  openTab(harness, '总览');
  await harness.flush();
  openTab(harness, '合并申请');
  await harness.flush();
  tree = harness.getTree();
  assert.match(nodeText(tree), /参与记忆已不存在/);
  assert.match(nodeText(tree), /记忆已不存在或已被遗忘/);
  assert.match(nodeText(tree), /批准的合并正文（保存在申请记录）/);
  assert.match(nodeText(tree), /人工与系统合并后，由 owner 确认的正文/);
  assert.match(nodeText(tree), /已批准/);

  // Delete decided record: confirm false sends nothing; failure surfaces; success removes via RPC.
  harness.setConfirm(false);
  const confirmsBeforeDelete = harness.confirmations.length;
  clickButton(harness, '删除记录');
  await harness.flush();
  assert.equal(calls.proposalDelete.length, 0);
  assert.equal(harness.confirmations.length, confirmsBeforeDelete + 1);
  assert.match(harness.confirmations.at(-1), /只会从记录中移除这条申请/);
  assert.match(harness.confirmations.at(-1), /不会删除或改动任何记忆条目/);
  assert.match(nodeText(harness.getTree()), /人工与系统合并后，由 owner 确认的正文/);

  state.failProposalDelete = true;
  harness.setConfirm(true);
  clickButton(harness, '删除记录');
  await harness.flush();
  assert.equal(calls.proposalDelete.length, 1);
  assert.deepEqual(calls.proposalDelete[0], { id: 'mp-1' });
  assert.match(toastText(harness), /删除申请记录失败/);
  assert.match(nodeText(harness.getTree()), /人工与系统合并后，由 owner 确认的正文/);
  state.failProposalDelete = false;

  clickButton(harness, '删除记录');
  await harness.flush();
  assert.equal(calls.proposalDelete.length, 2);
  assert.deepEqual(calls.proposalDelete[1], { id: 'mp-1' });
  assert.match(toastText(harness), /合并申请记录已删除/);
  tree = harness.getTree();
  assert.match(nodeText(tree), /待审批 0 条 · 历史 1 条/);
  assert.match(nodeText(tree), /历史合并稿/);
  assert.doesNotMatch(nodeText(tree), /人工与系统合并后，由 owner 确认的正文/);
  assert.equal(findAll(tree, (n) => n.type === 'button' && nodeText(n) === '删除记录').length, 1);

  // ---- Feedback observation tab: numbers and observation banners only.
  openTab(harness, '反馈观察');
  await harness.flush();
  tree = harness.getTree();
  assert.match(nodeText(tree), /反馈与 judged 是观察数据/);
  assert.match(nodeText(tree), /只有带分数的才参与后续观察折算/);
  assert.match(nodeText(tree), /反馈事件总数9/);
  assert.match(nodeText(tree), /judged 事件5/);
  assert.match(nodeText(tree), /已打分的 judged1/);
  assert.match(nodeText(tree), /score 0.8/);
  assert.match(nodeText(tree), /真的帮到了/);
  assert.match(nodeText(tree), /未知/);
  assert.match(nodeText(tree), /判断不了/);

  // ---- Runs tab: load history, manual trigger confirm, payload, failure surfaces.
  openTab(harness, '整理运行');
  await harness.flush();
  tree = harness.getTree();
  assert.equal(requestsOf(harness, 'runs.list').length, 1);
  assert.match(nodeText(tree), /S2 主流程整理 · 自动触发已开启/);
  assert.match(nodeText(tree), /run-1/);
  assert.match(nodeText(tree), /已完成/);
  // Idle snapshot object is NOT truthiness-"running": indicator says 无, details still render.
  assert.match(nodeText(tree), /运行中无/);
  assert.match(nodeText(tree), /当前没有运行中的整理任务/);
  assert.match(nodeText(tree), /"idle"/);
  assert.match(nodeText(tree), /"busy": false/);
  // Running true only when backend explicitly reports a busy/queued slot.
  state.s2Running = true;
  state.s2Snapshot = { idle: { busy: true, queued: 0, runs: 3, taskCount: 1, lastRun: null, lastError: null } };
  clickButton(harness, '刷新');
  await harness.flush();
  tree = harness.getTree();
  assert.match(nodeText(tree), /运行中有/);
  assert.match(nodeText(tree), /"busy": true/);
  state.s2Running = false;
  state.s2Snapshot = { idle: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null } };
  clickButton(harness, '刷新');
  await harness.flush();
  assert.match(nodeText(harness.getTree()), /运行中无/);
  harness.setConfirm(false);
  clickButton(harness, '开始整理…', { exact: true });
  await harness.flush();
  assert.equal(calls.runStart.length, 0);
  assert.match(harness.confirmations.at(-1), /将立即调用模型执行整理任务/);
  assert.match(harness.confirmations.at(-1), /工作区 · D:\\proj/);
  harness.setConfirm(true);
  clickButton(harness, '开始整理…', { exact: true });
  await harness.flush();
  assert.equal(calls.runStart.length, 1);
  assert.deepEqual(calls.runStart[0], { scope: 'workspace', sessionId: '', cwd: 'D:\\proj' });
  assert.match(toastText(harness), /整理请求已提交：queued/);
  assert.match(nodeText(harness.getTree()), /最近一次手动请求回执/);

  state.failRunStart = true;
  clickButton(harness, '开始整理…', { exact: true });
  await harness.flush();
  assert.equal(calls.runStart.length, 2);
  assert.match(toastText(harness), /宿主维护接口不可用/);
  assert.match(nodeText(harness.getTree()), /宿主维护接口不可用/);
  state.failRunStart = false;

  // ---- Forget tab: preview visible, irreversible sweep requires confirm, log + dashboard refresh.
  const dashboardsBeforeForget = requestsOf(harness, 'dashboard').length;
  openTab(harness, '遗忘清理');
  await harness.flush();
  tree = harness.getTree();
  assert.equal(requestsOf(harness, 'forget.log').length, 1);
  assert.match(nodeText(tree), /物理遗忘是克制、不可逆的最终清理/);
  assert.match(nodeText(tree), /当前符合条件的记忆 ID（1）/);
  assert.match(nodeText(tree), /retention-old/);
  assert.match(nodeText(tree), /自动清理/);
  harness.setConfirm(false);
  clickButton(harness, '立即检查并清理', { exact: true });
  await harness.flush();
  assert.equal(calls.sweep, 0);
  assert.match(harness.confirmations.at(-1), /立即物理删除所有当前符合自动清理条件的已退场系统记忆/);
  assert.match(harness.confirmations.at(-1), /保留期：30 天/);
  assert.match(harness.confirmations.at(-1), /当前符合：1 条/);
  harness.setConfirm(true);
  clickButton(harness, '立即检查并清理', { exact: true });
  await harness.flush();
  assert.equal(calls.sweep, 1);
  assert.match(toastText(harness), /自动清理完成：本次删除 1 条/);
  tree = harness.getTree();
  assert.doesNotMatch(nodeText(tree), /当前符合条件的记忆 ID（1）/);
  assert.ok(requestsOf(harness, 'dashboard').length > dashboardsBeforeForget, 'sweep refreshes dashboard');
  assert.match(nodeText(tree), /owner-panel-sweep/);
  console.log('  (checked ' + harness.requests.length + ' RPC calls in main workflow; ' + harness.confirmations.length + ' confirmations)');
});

await ta('设置面板配置编辑：57 个可见控件/61 个配置键全部管理、校验、风险确认、保存等待宿主重启、刷新恢复一致', async () => {
  const { harness, state, calls } = createBackendHarness();
  harness.mountView('page');
  await harness.flush();
  openTab(harness, '运行配置');
  await harness.flush();
  let tree = harness.getTree();
  assert.match(nodeText(tree), /运行配置（可编辑）· 共 57 项，8 组统一管理/);
  assert.match(nodeText(tree), /经济/);
  assert.match(nodeText(tree), /默认/);
  assert.match(nodeText(tree), /增强/);
  assert.match(nodeText(tree), /常驻块预算/);
  assert.match(nodeText(tree), /10,000 tokens/);
  assert.match(nodeText(tree), /当前草稿与生效配置一致/);
  assert.match(nodeText(tree), /模型路由（DSH 模型目录）/);
  assert.match(nodeText(tree), /DSH llm 目录只提供对话模型；本插件当前不使用向量模型或向量检索/);

  const controls = findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type));
  const visibleConfigFields = CONFIG_FIELDS.filter((f) => f.control !== 'hidden' && f.hidden !== true);
  assert.equal(controls.length, visibleConfigFields.length, 'every visible config field should have exactly one control');
  assert.equal(controls.length, 57);
  const readOnlyControls = controls.filter((c) => c.props.disabled === true);
  assert.equal(readOnlyControls.length, 1, 'only enabled is read-only');
  assert.equal(configControl(tree, 'enabled').props.disabled, true);
  for (const f of visibleConfigFields.filter((x) => x.editable !== false)) {
    assert.notEqual(configControl(tree, f.key).props.disabled, true, 'config field must be editable: ' + f.key);
  }

  // Change enum + number; draft reflects human-readable converted values and dirty count.
  setValue(configControl(harness.getTree(), 'mode'), 'eco');
  tree = harness.getTree();
  assert.equal(configControl(tree, 'mode').props.value, 'eco');
  assert.match(nodeText(tree), /已修改 1 项，尚未保存/);
  assert.match(nodeText(tree), /当前选项：最省 Token/);

  setValue(configControl(tree, 's2ResidentBudgetTokens'), '9000');
  tree = harness.getTree();
  assert.match(nodeText(tree), /已修改s2ResidentBudgetTokens9,000 tokens/);
  assert.match(nodeText(tree), /已修改 2 项，尚未保存/);
  assert.equal(button(harness, '保存并重启插件', { exact: true }).props.disabled, false);

  // Invalid numeric input: error shown, save triggers a toast and never calls confirm/RPC.
  setValue(configControl(tree, 's2IdleDelayMs'), '100');
  tree = harness.getTree();
  assert.match(configFieldText(tree, 's2IdleDelayMs'), /输入无效：不能小于 1000/);
  assert.match(nodeText(tree), /已修改 3 项，其中 1 处输入无效，修正后才能保存/);
  const confirmsBeforeInvalid = harness.confirmations.length;
  clickButton(harness, '保存并重启插件', { exact: true });
  await harness.flush();
  assert.equal(harness.confirmations.length, confirmsBeforeInvalid, 'invalid input must not reach confirm');
  assert.equal(calls.configSave.length, 0);
  assert.match(toastText(harness), /有 1 处输入无效，尚未保存/);
  assert.match(toastText(harness), /会话整理空闲等待/);

  // Fix it to a valid changed value. Also test other client validators through real UI events.
  setValue(configControl(harness.getTree(), 's2IdleDelayMs'), '300000');
  tree = harness.getTree();
  assert.match(nodeText(tree), /5 分 0 秒（300,000 ms）/);
  assert.match(nodeText(tree), /已修改 3 项，尚未保存/);

  setValue(configControl(tree, 's2IdleDelayMs'), 'abc');
  tree = harness.getTree();
  assert.match(configFieldText(tree, 's2IdleDelayMs'), /输入无效：必须是数字/);
  setValue(configControl(harness.getTree(), 's2IdleDelayMs'), '300000.5');
  tree = harness.getTree();
  assert.match(configFieldText(tree, 's2IdleDelayMs'), /输入无效：必须是整数/);
  setValue(configControl(harness.getTree(), 's2IdleDelayMs'), '300000');
  tree = harness.getTree();
  assert.match(nodeText(tree), /已修改 3 项，尚未保存/);

  // Undo restores the host config and clears dirty state.
  clickButton(harness, '撤销修改', { exact: true });
  tree = harness.getTree();
  assert.match(nodeText(tree), /当前草稿与生效配置一致/);
  assert.equal(configControl(tree, 'mode').props.value, 'default');
  assert.equal(configControl(tree, 's2ResidentBudgetTokens').props.value, 10000);

  // Make the three valid edits again.
  setValue(configControl(harness.getTree(), 'mode'), 'enhance');
  setValue(configControl(harness.getTree(), 's2ResidentBudgetTokens'), '12000');
  setValue(configControl(harness.getTree(), 's2IdleDelayMs'), '300000');
  tree = harness.getTree();
  assert.match(nodeText(tree), /已修改 3 项，尚未保存/);

  // Confirmation gate: declining must not call config.save.
  harness.setConfirm(false);
  clickButton(harness, '保存并重启插件', { exact: true });
  await harness.flush();
  assert.equal(calls.configSave.length, 0);
  assert.match(harness.confirmations.at(-1), /保存 3 项配置并重启插件/);
  assert.match(harness.confirmations.at(-1), /正在运行的整理任务会被中断/);
  assert.match(nodeText(harness.getTree()), /已修改 3 项，尚未保存/);

  // Accept: exact patch only, toast, saved-pending lock, retry timers.
  harness.setConfirm(true);
  const timersBeforeSave = new Map(harness.timers);
  clickButton(harness, '保存并重启插件', { exact: true });
  await harness.flush();
  assert.equal(calls.configSave.length, 1);
  assert.deepEqual(calls.configSave[0], { patch: { mode: 'enhance', s2ResidentBudgetTokens: 12000, s2IdleDelayMs: 300000 } });
  assert.match(toastText(harness), /已保存 3 项配置，等待插件重启并加载新参数/);
  tree = harness.getTree();
  assert.match(nodeText(tree), /已保存；等待宿主重启插件并重新连接/);
  const newTimers = [...harness.timers.entries()].filter(([id]) => !timersBeforeSave.has(id));
  // The success toast uses one 4500 ms timer too; the other five are the progressive reconnect probes.
  assert.deepEqual(newTimers.map(([, t]) => t.ms).sort((a, b) => a - b), [800, 2000, 4500, 4500, 9000, 15000], 'after save, schedule progressive refresh');
  assert.equal(button(harness, '重新连接并刷新', { exact: true }).props.disabled, false);
  assert.equal(button(harness, '等待重启…', { exact: true }).props.disabled, true);
  assert.equal(configControl(tree, 'mode').props.disabled, true, 'controls lock while waiting for restart');

  // Before the host has picked up the new config, a refresh still shows the old host values but keeps the waiting lock.
  clickButton(harness, '重新连接并刷新', { exact: true });
  await harness.flush();
  tree = harness.getTree();
  assert.match(nodeText(tree), /已保存；等待宿主重启插件并重新连接/);
  assert.equal(configControl(tree, 'mode').props.disabled, true);

  // Host restarts and returns the saved config on the next dashboard refresh.
  Object.assign(state.config, state.pendingConfig || {});
  state.pendingConfig = null;
  clickButton(harness, '重新连接并刷新', { exact: true });
  await harness.flush();
  tree = harness.getTree();
  assert.doesNotMatch(nodeText(tree), /等待宿主重启插件并重新连接/);
  assert.match(nodeText(tree), /当前草稿与生效配置一致/);
  assert.equal(configControl(tree, 'mode').props.value, 'enhance');
  assert.equal(configControl(tree, 's2ResidentBudgetTokens').props.value, 12000);
  assert.equal(configControl(tree, 's2IdleDelayMs').props.value, 300000);
  assert.equal(configControl(tree, 'mode').props.disabled, false);
});

await ta('设置面板模型路由：DSH 目录成对写入/清空、手输校验、目录失败降级并可刷新恢复', async () => {
  const backend = createBackendHarness();
  const { harness, state, calls } = backend;
  harness.mountView('page');
  await harness.flush();
  openTab(harness, '运行配置');
  await harness.flush();
  let tree = harness.getTree();
  assert.match(nodeText(tree), /模型路由（DSH 模型目录）/);
  assert.equal(findAll(tree, (n) => n.type === 'code' && nodeText(n) === 'llmModel').length, 0, 'hidden Model key must not occupy its own row');
  let select = configControl(tree, 'llmProvider');
  assert.equal(select.type, 'select');
  assert.equal(select.props.value, '');
  assert.equal(select.props['data-model-slot'], 'global');
  assert.equal(findAll(select, (n) => n.type === 'optgroup').length, 2);
  assert.ok(findAll(select, (n) => n.type === 'optgroup').some((n) => n.props.label === 'OpenCode Go（opencode-go）'));
  const catalogOptions = findAll(select, (n) => n.type === 'option');
  assert.ok(catalogOptions.some((n) => nodeText(n).includes('Broken（broken） · 目录不可用：模型列表超时') && n.props.disabled === true));
  assert.ok(catalogOptions.some((n) => n.props.value === '__manual__'));
  assert.deepEqual(
    findAll(tree, (n) => n.type === 'select' && hasClass(n, 'tluo-mem-model-select')).map((n) => n.props['data-model-slot']),
    ['global', 's2.idle', 's2.backlog', 's2.timer'],
    'only the global fallback and three resident roles have model selectors',
  );

  // 目录选择一次写两个键：Provider 与 Model 成对进入 patch。
  const flash = JSON.stringify(['opencode-go', 'deepseek-v4.1-flash']);
  setValue(select, flash);
  tree = harness.getTree();
  assert.equal(configControl(tree, 'llmProvider').props.value, flash);
  assert.match(configFieldText(tree, 'llmProvider'), /opencode-go \/ deepseek-v4\.1-flash/);
  assert.match(nodeText(tree), /已修改 2 项，尚未保存/);
  harness.setConfirm(true);
  clickButton(harness, '保存并重启插件', { exact: true });
  await harness.flush();
  assert.equal(calls.configSave.length, 1);
  assert.deepEqual(calls.configSave[0], { patch: { llmProvider: 'opencode-go', llmModel: 'deepseek-v4.1-flash' } });

  Object.assign(state.config, state.pendingConfig || {});
  state.pendingConfig = null;
  clickButton(harness, '重新连接并刷新', { exact: true });
  await harness.flush();
  tree = harness.getTree();
  assert.match(nodeText(tree), /当前草稿与生效配置一致/);
  assert.equal(configControl(tree, 'llmProvider').props.value, flash);

  // 清空也成对提交，避免留下半截路由。
  setValue(configControl(tree, 'llmProvider'), '');
  tree = harness.getTree();
  assert.equal(configControl(tree, 'llmProvider').props.value, '');
  assert.match(configFieldText(tree, 'llmProvider'), /留空（跟随默认路由）/);
  assert.match(nodeText(tree), /已修改 2 项，尚未保存/);
  clickButton(harness, '保存并重启插件', { exact: true });
  await harness.flush();
  assert.equal(calls.configSave.length, 2);
  assert.deepEqual(calls.configSave[1], { patch: { llmProvider: '', llmModel: '' } });
  Object.assign(state.config, state.pendingConfig || {});
  state.pendingConfig = null;
  clickButton(harness, '重新连接并刷新', { exact: true });
  await harness.flush();
  tree = harness.getTree();
  assert.equal(configControl(tree, 'llmProvider').props.value, '');

  // 目录里没有的目标可切到手动输入；只填一边时前端拦住保存。
  setValue(configControl(tree, 'llmProvider'), '__manual__');
  tree = harness.getTree();
  let providerInput = findAll(tree, (n) => hasClass(n, 'tluo-mem-model-provider'))[0];
  assert.ok(providerInput, 'manual Provider input should appear');
  assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-mem-model-manual')).length, 1);
  setValue(providerInput, 'custom-provider');
  tree = harness.getTree();
  assert.match(nodeText(tree), /Provider 与 Model 必须同时选择，或同时留空/);
  assert.match(nodeText(tree), /已修改 1 项，其中 1 处输入无效/);
  const savesBeforeInvalid = calls.configSave.length;
  clickButton(harness, '保存并重启插件', { exact: true });
  await harness.flush();
  assert.equal(calls.configSave.length, savesBeforeInvalid, 'half-filled manual route must not reach config.save');
  assert.match(toastText(harness), /有 1 处输入无效，尚未保存/);

  const modelInput = findAll(tree, (n) => hasClass(n, 'tluo-mem-model-id'))[0];
  assert.ok(modelInput, 'manual Model input should appear');
  setValue(modelInput, 'custom-model');
  tree = harness.getTree();
  assert.doesNotMatch(configFieldText(tree, 'llmProvider'), /Provider 与 Model 必须同时选择/);
  assert.match(configFieldText(tree, 'llmProvider'), /custom-provider \/ custom-model/);
  assert.match(nodeText(tree), /已修改 2 项，尚未保存/);
  clickButton(harness, '保存并重启插件', { exact: true });
  await harness.flush();
  assert.equal(calls.configSave.length, 3);
  assert.deepEqual(calls.configSave[2], { patch: { llmProvider: 'custom-provider', llmModel: 'custom-model' } });

  Object.assign(state.config, state.pendingConfig || {});
  state.pendingConfig = null;
  clickButton(harness, '重新连接并刷新', { exact: true });
  await harness.flush();
  tree = harness.getTree();
  clickButton(harness, '从 DSH 目录选择', { exact: true });
  tree = harness.getTree();
  select = configControl(tree, 'llmProvider');
  assert.equal(select.type, 'select');
  assert.equal(select.props.value, JSON.stringify(['custom-provider', 'custom-model']));
  assert.ok(findAll(select, (n) => n.type === 'option').some((n) => nodeText(n).includes('当前值：custom-provider / custom-model（不在 DSH 目录中）')));

  // 目录 RPC 失败：退回手动输入、不阻塞页面；宿主恢复后可刷新回目录选择器。
  const down = createBackendHarness();
  down.handlers['models.list'] = () => { throw new Error('模型目录不可用'); };
  down.harness.mountView('page');
  await down.harness.flush();
  openTab(down.harness, '运行配置');
  await down.harness.flush();
  tree = down.harness.getTree();
  assert.match(nodeText(tree), /读取 DSH 模型目录失败：模型目录不可用 已切换为手动输入/);
  assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-mem-model-manual')).length, 4);
  assert.equal(findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type)).length, 61);
  down.handlers['models.list'] = backend.handlers['models.list'];
  clickButton(down.harness, '刷新模型目录', { exact: true });
  await down.harness.flush();
  tree = down.harness.getTree();
  assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-mem-model-manual')).length, 0);
  assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-mem-model-select')).length, 4);
  assert.equal(findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type)).length, 57);
});

await ta('设置面板风险确认与只读降级：打开自动整理/回退提示额外风险，不支持编辑时全部禁用', async () => {
  // Risk gates on a fixture with s2AutoTriggers off.
  const backend = createBackendHarness();
  backend.state.config.s2AutoTriggers = false;
  backend.harness.mountView('page');
  await backend.harness.flush();
  openTab(backend.harness, '运行配置');
  let tree = backend.harness.getTree();
  const auto = configControl(tree, 's2AutoTriggers');
  assert.equal(auto.props.checked, false);
  setChecked(auto, true);
  tree = backend.harness.getTree();
  const revert = configControl(tree, 's2AllowRevert');
  assert.equal(revert.props.checked, false);
  setChecked(revert, true);
  tree = backend.harness.getTree();
  assert.match(nodeText(tree), /已修改 2 项，尚未保存/);
  backend.harness.setConfirm(false);
  clickButton(backend.harness, '保存并重启插件', { exact: true });
  assert.equal(backend.calls.configSave.length, 0);
  const msg = backend.harness.confirmations.at(-1);
  assert.match(msg, /打开自动整理总闸后，会话整理、工作区整理和全库整理会真实调用 LLM 并产生费用/);
  assert.match(msg, /允许撤销迁移仅用于调测，会改动用户数据的归属/);
  assert.match(msg, /需要额外确认/);

  // Read-only host (missing configEditor / entry): banner explains why, every control disabled, no save bar.
  const roBackend = createBackendHarness();
  roBackend.state.configEditable = false;
  roBackend.state.configEditReason = '宿主未提供 configEditor 或插件配置入口，请通过 profile 修改。';
  roBackend.harness.mountView('page');
  await roBackend.harness.flush();
  openTab(roBackend.harness, '运行配置');
  await roBackend.harness.flush();
  tree = roBackend.harness.getTree();
  assert.match(nodeText(tree), /运行配置（当前只读）/);
  assert.match(nodeText(tree), /宿主未提供 configEditor 或插件配置入口/);
  const roControls = findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type));
  assert.equal(roControls.length, 57);
  assert.ok(roControls.every((c) => c.props.disabled === true), 'all controls disabled in read-only mode');
  assert.equal(hasButton(roBackend.harness, '保存并重启插件'), false, 'no save button in read-only mode');
  assert.match(nodeText(tree), /常驻块预算/);
});

await ta('设置面板错误与空态：dashboard 失败可重试，保存失败不进入等待状态并可再次保存', async () => {
  // Dashboard first fails, then succeeds on retry.
  let failDashboard = true;
  const backend = createBackendHarness();
  const okHandlers = typeof backend.handlers === 'object' ? backend.handlers : null;
  // Build a small custom harness by wrapping fetchImpl: easiest is to monkey-patch the handler table used by the harness.
  // createBackendHarness already bound fetchImpl to its handlers object, so wrap the dashboard handler.
  const originalDashboard = backend.handlers.dashboard;
  backend.handlers.dashboard = () => {
    if (failDashboard) throw new Error('连接被拒绝');
    return originalDashboard();
  };
  backend.harness.mountView('page');
  await backend.harness.flush();
  let tree = backend.harness.getTree();
  assert.match(nodeText(tree), /读取面板总览失败：连接被拒绝/);
  assert.match(nodeText(tree), /重试/);
  failDashboard = false;
  clickButton(backend.harness, '重试', { exact: true });
  await backend.harness.flush();
  tree = backend.harness.getTree();
  assert.match(nodeText(tree), /长期记忆 · 人工与整理/);
  assert.doesNotMatch(nodeText(tree), /读取面板总览失败/);

  // config.save fails: error toast, dirty edits preserved, no waiting lock.
  openTab(backend.harness, '运行配置');
  setValue(configControl(backend.harness.getTree(), 's2IdleDelayMs'), '310000');
  backend.harness.setConfirm(true);
  const originalSave = backend.handlers['config.save'];
  backend.handlers['config.save'] = () => { throw new Error('宿主校验失败：s2IdleDelayMs 不允许'); };
  clickButton(backend.harness, '保存并重启插件', { exact: true });
  await backend.harness.flush();
  tree = backend.harness.getTree();
  assert.match(toastText(backend.harness), /保存配置失败：宿主校验失败/);
  assert.match(nodeText(tree), /已修改 1 项，尚未保存/);
  assert.doesNotMatch(nodeText(tree), /等待宿主重启插件并重新连接/);
  assert.equal(configControl(tree, 's2IdleDelayMs').props.disabled, false);
  assert.equal(button(backend.harness, '保存并重启插件', { exact: true }).props.disabled, false);

  // Restore working save; retry succeeds with the same draft.
  backend.handlers['config.save'] = originalSave;
  clickButton(backend.harness, '保存并重启插件', { exact: true });
  await backend.harness.flush();
  assert.equal(backend.calls.configSave.length, 1);
  assert.deepEqual(backend.calls.configSave[0], { patch: { s2IdleDelayMs: 310000 } });
  assert.match(toastText(backend.harness), /已保存 1 项配置/);
  assert.match(nodeText(backend.harness.getTree()), /已保存；等待宿主重启插件并重新连接/);
});

await ta('总览：三角色状态常驻顶部、记忆气泡分组、每日用量按职责堆叠并保留历史', async () => {
  const backend = createBackendHarness();
  const now = Date.now();
  backend.state.s2Snapshot = {
    idle: { busy: true, queued: 2, runs: 1, taskCount: 0, lastRun: { startedAt: now - 90000, endedAt: now - 60000 }, lastError: null },
    backlog: { busy: false, queued: 0, runs: 1, taskCount: 0, lastRun: null, lastError: '模型请求超时' },
    timer: { busy: false, queued: 0, runs: 1, taskCount: 0, lastRun: null, lastError: null },
  };
  backend.state.lastFinishedByRole = {
    idle: { id: 'run-idle-1', role: 'idle', status: 'completed', startedAt: now - 90000, endedAt: now - 60000, detail: '完成' },
    backlog: { id: 'run-backlog-1', role: 'backlog', status: 'failed', startedAt: now - 120000, endedAt: now - 110000, detail: '模型请求超时' },
    timer: { id: 'run-timer-1', role: 'timer', status: 'partial', startedAt: now - 180000, endedAt: now - 150000, detail: '部分完成' },
  };
  backend.state.s2Usage = {
    day: '2026-12-25', month: '2026-12', calls: 4, tokens: 12000000,
    byDuty: {
      s1: { calls: 2, tokens: 9000000 }, idle: { calls: 1, tokens: 1500000 },
      backlog: { calls: 1, tokens: 1000000 }, timer: { calls: 0, tokens: 500000 }, other: { calls: 0, tokens: 0 },
    },
    history: {
      '2026-12-24': {
        total: { calls: 2, tokens: 2000000 },
        byDuty: { s1: { calls: 1, tokens: 500000 }, idle: { calls: 1, tokens: 1500000 } },
        byKind: { 's1.audit': { calls: 1, tokens: 500000 }, scan: { calls: 1, tokens: 1500000 } },
      },
      '2026-12-20': {
        total: { calls: 4, tokens: 4000000 },
        byDuty: { timer: { calls: 4, tokens: 4000000 } }, byKind: { scan: { calls: 4, tokens: 4000000 } },
      },
      // 今天永远以活账为准，忽略历史里同名的陈旧副本。
      '2026-12-25': { total: { calls: 99, tokens: 99000000 }, byDuty: { other: { calls: 99, tokens: 99000000 } }, byKind: {} },
    },
  };
  backend.harness.mountView('page');
  await backend.harness.flush();
  const tree = backend.harness.getTree();

  const strips = findAll(tree, (n) => hasClass(n, 'tluo-mem-status-strip'));
  assert.equal(strips.length, 1);
  const roles = findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-role'));
  assert.equal(roles.length, 3, 'idle, backlog and timer resident roles are all visible');
  assert.match(nodeText(roles[0]), /会话整理.*运行中 · 排队 2.*上次运行 成功/);
  assert.doesNotMatch(nodeText(roles[0]), /从未/);
  assert.match(nodeText(roles[1]), /工作区整理.*空闲.*上次运行 失败/);
  assert.match(nodeText(roles[2]), /全库整理.*空闲.*上次运行 部分完成/);
  assert.doesNotMatch(nodeText(roles[2]), /从未/);
  assert.match(roles[2].props.title, /上次运行部分完成；开始 \d{4}\/\d{2}\/\d{2}/);
  assert.match(roles[2].props.title, /结束 \d{4}\/\d{2}\/\d{2}/);
  assert.match(roles[1].props.title, /模型请求超时/);
  assert.match(roles[0].props.title, /上次运行/);
  assert.equal(findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-busy')).length, 1);
  assert.equal(findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-outcome-failed')).length, 1);
  assert.equal(findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-idle')).length, 2);

  const bubbles = findAll(tree, (n) => hasClass(n, 'tluo-mem-memory-bubbles'));
  assert.equal(bubbles.length, 1, 'the memory summary metrics are wrapped together in a bubble group');
  assert.equal(findAll(bubbles[0], (n) => hasClass(n, 'tluo-mem-stat')).length, 8);
  for (const label of ['记忆总数', '候选总数', '待审候选', '人工记忆', '置顶提示', '待审批合并', '可自动清理', '待处理举旗/复核']) {
    assert.ok(nodeText(bubbles[0]).includes(label), 'memory bubble missing: ' + label);
  }

  const cards = findAll(tree, (n) => hasClass(n, 'tluo-mem-card'));
  const usageIdx = cards.findIndex((n) => nodeText(n).includes('模型用量'));
  assert.ok(usageIdx >= 0, 'model usage card exists');
  assert.doesNotMatch(nodeText(tree), /最近一次整理|模型用量（按环节）|每日 Token 消耗/, 'overview uses the concise headings and no longer repeats the latest run');
  assert.equal(cards.filter((n) => nodeText(n).includes('模型用量')).length, 1);
  const chartCards = findAll(tree, (n) => hasClass(n, 'tluo-mem-chart'));
  assert.equal(chartCards.length, 1);
  const chartCard = cards[usageIdx];
  const chart = findAll(chartCard, (n) => hasClass(n, 'tluo-mem-usage-chart'));
  assert.equal(chart.length, 1, 'daily chart is embedded in the model usage card as a second row');
  assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-mem-usage-chart')).length, 1);
  assert.ok(nodeText(chartCard).indexOf('token用量') < nodeText(chartCard).indexOf('各环节用量'), 'chart sits above the by-stage usage list');
  assert.match(nodeText(chart[0]), /最近 7 天按整理任务堆叠，只统计记忆插件的模型调用；主对话自己的模型调用不在其中/);
  const rows = findAll(chartCard, (n) => hasClass(n, 'tluo-mem-chart-day'));
  assert.equal(rows.length, 7, 'seven calendar days ending at today');
  assert.deepEqual(rows.map((r) => nodeText(r)), ['012-19', '4M12-20', '012-21', '012-22', '012-23', '2M12-24', '12M今天']);
  assert.equal(findAll(chartCard, (n) => hasClass(n, 'tluo-mem-chart-today')).length, 1);
  assert.equal(nodeText(findAll(chartCard, (n) => hasClass(n, 'tluo-mem-chart-today'))[0]), '12M今天');
  assert.deepEqual(rows.map((r) => findAll(r, (n) => hasClass(n, 'tluo-mem-chart-seg')).length), [0, 1, 0, 0, 0, 2, 4]);
  assert.match(clientSource, /\.tluo-mem-chart \{ display: grid; grid-template-columns: repeat\(7, minmax\(0, 1fr\)\); gap: 0;[^}]*border: 1px solid var\(--tm-border\);[^}]*border-radius: 14px;[^}]*background: color-mix\(in srgb, var\(--tm-fg3\) 5%, transparent\);[^}]*box-shadow: inset 0 1px 3px/, '七根柱子共用一块连续圆角灰底绘图区，不再按天分隔成七个灰框');
  assert.match(clientSource, /\.tluo-mem-chart-track \{ position: relative;[^}]*height: 132px; background: transparent; \}/, '每日轨道本身透明，条形由统一绘图区承载');
  assert.match(clientSource, /\.tluo-mem-chart-track::before \{[^}]*pointer-events: none;[^}]*linear-gradient\(to top, color-mix\(in srgb, var\(--tm-fg3\) 16%, transparent\) 1px, transparent 1px\);[^}]*background-size: 100% 25%;/, '统一绘图区绘制贯穿各日的四等分水平网格线');
  assert.match(clientSource, /\.tluo-mem-chart-bar \{[^}]*position: relative; z-index: 1;[^}]*width: 62%; max-width: 82px; min-width: 14px;[^}]*border-radius: 7px 7px 2px 2px;/, '柱体占轨道约六成并设上限，居中、圆角顶部并叠在网格线上方');
  assert.match(clientSource, /\.tluo-mem-chart-today \{[^}]*background: color-mix\(in srgb, var\(--tm-accent\) 8%, transparent\);[^}]*box-shadow: inset 0 0 0 1px/, '今天仅以柔和强调色高亮所在列，不增加外框');
  assert.doesNotMatch(clientSource, /\.tluo-mem-chart-track \{[^}]*background: color-mix/, '旧版逐日灰色轨道底已移除');

  const todaySegs = findAll(rows[6], (n) => hasClass(n, 'tluo-mem-chart-seg'));
  assert.deepEqual(todaySegs.map((n) => n.props.className.match(/tluo-mem-duty-(\w+)/)[1]), ['s1', 'idle', 'backlog', 'timer']);
  const heights = todaySegs.map((n) => parseFloat(n.props.style.height));
  assert.ok(Math.abs(heights[0] - 75) < 1e-9 && Math.abs(heights[1] - 12.5) < 1e-9 && Math.abs(heights[2] - 8.333333333333332) < 1e-9);
  assert.ok(Math.abs(heights.reduce((a, b) => a + b, 0) - 100) < 1e-9, 'today stack is 100% of the bar');
  assert.doesNotMatch(rows[6].props.title, /其他（未归类）/);
  assert.match(rows[6].props.title, /2026-12-25：12M tokens，4 次模型调用/);
  assert.match(rows[6].props.title, /S1 主对话旁挂 9M tokens（2 次）/);
  assert.match(rows[6].props.title, /会话整理 1.5M tokens（1 次）/);
  assert.match(rows[6].props.title, /工作区整理 1M tokens（1 次）/);
  assert.match(rows[6].props.title, /全库整理 500k tokens（0 次）/);
  assert.equal(todaySegs[0].props.title, '2026-12-25 · S1 主对话旁挂：9M tokens（2 次）');
  assert.equal(todaySegs[1].props.title, '2026-12-25 · 会话整理：1.5M tokens（1 次）');
  assert.equal(todaySegs[1].props['aria-label'], '2026-12-25 · 会话整理：1.5M tokens（1 次）');
  assert.equal(todaySegs[2].props.title, '2026-12-25 · 工作区整理：1M tokens（1 次）');
  assert.equal(todaySegs[3].props.title, '2026-12-25 · 全库整理：500k tokens（0 次）');

  const yesterdaySegs = findAll(rows[5], (n) => hasClass(n, 'tluo-mem-chart-seg'));
  assert.deepEqual(yesterdaySegs.map((n) => n.props.className.match(/tluo-mem-duty-(\w+)/)[1]), ['s1', 'idle']);
  assert.deepEqual(yesterdaySegs.map((n) => parseFloat(n.props.style.height)), [25, 75], 'history uses its own persisted duty mix, not today\'s');
  const legend = findAll(chartCard, (n) => hasClass(n, 'tluo-mem-chart-legend-item'));
  assert.deepEqual(legend.map(nodeText), ['S1 主对话旁挂（检测/审计/核验）', 'S2 · 会话整理', 'S2 · 工作区整理', 'S2 · 全库整理']);

  // Empty ledger still renders the chart shell and a clear empty state.
  const empty = createBackendHarness();
  empty.state.s2Snapshot = undefined;
  empty.harness.mountView('page');
  await empty.harness.flush();
  const emptyTree = empty.harness.getTree();
  assert.match(nodeText(emptyTree), /最近 7 天尚无记忆模型调用/);
  assert.equal(findAll(emptyTree, (n) => hasClass(n, 'tluo-mem-chart-seg')).length, 0);
  assert.equal(findAll(emptyTree, (n) => hasClass(n, 'tluo-mem-status-unknown')).length, 3, 'a missing role snapshot reads as unknown, not busy');
  assert.match(nodeText(findAll(emptyTree, (n) => hasClass(n, 'tluo-mem-status-role'))[2]), /全库整理.*未知.*上次运行/);
  assert.match(findAll(emptyTree, (n) => hasClass(n, 'tluo-mem-status-role'))[2].props.title, /当前进程未提供该任务状态/);
});

await ta('记忆总表：全量记忆按来源/领域/项目/时间/置信度/状态筛选、单行摘要、详情悬浮窗与总览跳转', async () => {
  const now = Date.now();
  const hour = 3600000;
  const day = 24 * hour;
  const memoryRows = [
    {
      id: 'm-owner-1', origin: 'owner', domain: 'project', domainKey: 'D:\\projA',
      content: '用户原话：owner-projA-content-body，发布前必须由我本人确认。', summary: 'Owner 项目A 发布前确认',
      keywords: ['发布', 'owner'], confidence: 0.9, validity: 'valid', needsReview: false, questioned: false,
      salience: 0.9, salienceNote: '人工置顶前的核心约定', recall: 'unlisted', version: 3,
      provenance: { sessionId: 'session-owner', seqStart: 3, seqEnd: 5 },
      createdAt: now - 100 * day, updatedAt: now - hour,
    },
    {
      id: 'm-system-owner', origin: 'derived', domain: 'owner', domainKey: '',
      content: '系统提炼：用户希望每次先给结论。', summary: '用户偏好：回答先给结论',
      keywords: ['偏好'], confidence: 0.72, validity: 'valid', needsReview: true, questioned: false,
      salience: 0.6, recall: 'active', createdAt: now - 2 * day, updatedAt: now - 2 * day,
    },
    {
      id: 'm-projA-build', origin: 'derived', domain: 'project', domainKey: 'D:\\projA',
      content: '旧的构建命令已经不再使用。', summary: '项目A 旧构建命令已过时',
      keywords: ['构建'], confidence: 0.55, validity: 'stale', needsReview: false, questioned: false,
      salience: 0.2, recall: 'unlisted', archivedAt: now - day, archivedReason: '超过保留期',
      createdAt: now - 20 * day, updatedAt: now - 20 * day,
    },
    {
      id: 'm-projB-rule', origin: 'derived', domain: 'project', domainKey: 'D:\\projB',
      content: '项目B 的部署必须走灰度发布。', summary: '项目B 的部署约定',
      keywords: ['部署'], confidence: 0.85, validity: 'valid', needsReview: false,
      questioned: true, questionedBy: 'review-agent', questionedAt: now - 30 * day, questionedNote: '证据不足，需要复核',
      salience: 0.7, recall: 'active', createdAt: now - day, updatedAt: now - 40 * day,
    },
    {
      id: 'm-task-1', origin: 'derived', domain: 'task', domainKey: 'session-1',
      content: '会话里说过，后来已经并入人工记忆。', summary: '会话内已被合并的约定',
      keywords: ['会话'], confidence: 0.65, validity: 'valid', needsReview: false, questioned: false,
      salience: 0.4, recall: 'passive', mergedInto: 'm-owner-1',
      createdAt: now - 4 * day, updatedAt: now - 4 * day,
    },
    {
      id: 'm-forget', origin: 'derived', domain: 'project', domainKey: 'D:\\projA',
      content: '这条过期草稿已经满足自动清理条件。', summary: '可自动清理的过期草稿',
      keywords: ['草稿'], confidence: 0.5, validity: 'valid', needsReview: false, questioned: false,
      salience: 0.1, recall: 'unlisted', archivedAt: now - 60 * day, archivedReason: '保留期届满',
      createdAt: now - 100 * day, updatedAt: now - 100 * day,
    },
    {
      id: 'm-projB-test', origin: 'derived', domain: 'project', domainKey: 'D:\\projB',
      content: '项目B 测试命令：先跑回归。', summary: '项目B 测试约定',
      keywords: ['测试'], confidence: 0.6, validity: 'valid', needsReview: false, questioned: false,
      salience: 0.5, recall: 'active', createdAt: now - 3 * day, updatedAt: now - 3 * day,
    },
  ];

  const harness = createBackendHarness();
  harness.state.memoryItems = memoryRows;
  harness.state.preview = { count: 1, ids: ['m-forget'], retentionDays: 30 };
  harness.harness.mountView('page');
  await harness.harness.flush();
  const tree = () => harness.harness.getTree();
  const rows = () => findAll(tree(), (n) => hasClass(n, 'tluo-mem-query-row'));
  const summaries = () => findAll(tree(), (n) => hasClass(n, 'tluo-mem-summary-ellipsis')).map(nodeText);
  const control = (label) => {
    const found = findAll(tree(), (n) => (n.type === 'input' || n.type === 'select') && n.props['aria-label'] === label);
    assert.equal(found.length, 1, 'expected one filter control: ' + label);
    return found[0];
  };
  const setFilter = (label, value) => setValue(control(label), value);
  const resetFilters = () => {
    const clear = findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '清除筛选');
    assert.equal(clear.length, 1);
    if (clear[0].props.disabled !== true) clear[0].props.onClick();
  };

  // The tab is titled just 记忆; the rows are single-line ellipsized summaries, while the
  // full original content is reserved for the detail dialog (no derived row is editable).
  assert.deepEqual(findAll(tree(), (n) => hasClass(n, 'tluo-mem-tab')).map((n) => nodeText(n).replace(/\d+$/, '')), ['总览', '记忆', '置顶', '合并申请', '反馈观察', '整理运行', '遗忘清理', '运行配置']);
  openTab(harness.harness, '记忆');
  await harness.harness.flush();
  assert.equal(requestsOf(harness.harness, 'memory.list').length, 1);
  assert.deepEqual(summaries(), memoryRows.map((m) => m.summary));
  assert.equal(rows().length, 7, 'the 记忆 tab shows both owner and derived memories, including retired rows');
  assert.match(nodeText(tree()), /共 7 条记忆 · 当前显示 7 条/);
  assert.equal(findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '编辑').length, 1, 'only the owner row is editable');
  assert.equal(findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '永久删除').length, 1, 'only the owner row can be deleted');
  assert.equal(findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '查看详情').length, 7);
  const ownerSummaryCell = findAll(rows()[0], (n) => hasClass(n, 'tluo-mem-summary-ellipsis'))[0];
  assert.ok(ownerSummaryCell, 'summary is rendered in its own single-line cell');
  assert.equal(ownerSummaryCell.props.title, 'Owner 项目A 发布前确认');
  assert.match(clientSource, /\.tluo-mem-cell-ellipsis \{ display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/);
  assert.match(clientSource, /\.tluo-mem-query-table td \{[^}]*white-space: nowrap; overflow: hidden; text-overflow: ellipsis;/);
  assert.doesNotMatch(nodeText(rows()[0]), /owner-projA-content-body/, 'full content is not expanded in the table row');
  assert.match(nodeText(rows()[0]), /owner/);
  assert.match(nodeText(rows()[0]), /项目（project）/);
  assert.match(nodeText(rows()[0]), /D:\\projA/);
  assert.match(nodeText(rows()[3]), /有效 · 被举旗/);
  assert.match(nodeText(rows()[4]), /已合并/);

  // Detail dialog shows the complete body and read-only metadata, then closes.
  findAll(rows()[0], (n) => n.type === 'button' && nodeText(n) === '查看详情')[0].props.onClick();
  let dialogs = findAll(tree(), (n) => n.type === 'div' && n.props.role === 'dialog');
  assert.equal(dialogs.length, 1);
  const dialogText = nodeText(dialogs[0]);
  assert.match(dialogText, /记忆详情/);
  assert.match(dialogText, /Owner 项目A 发布前确认/);
  assert.match(dialogText, /m-owner-1/);
  assert.match(dialogText, /owner-projA-content-body，发布前必须由我本人确认/);
  assert.match(dialogText, /owner · 人工录入/);
  assert.match(dialogText, /项目（project）/);
  assert.match(dialogText, /D:\\projA/);
  assert.match(dialogText, /90% · 确认正确/);
  assert.match(dialogText, /人工置顶前的核心约定/);
  assert.match(dialogText, /来源会话与序号/);
  assert.match(dialogText, /session-owner · seq 3–5/);
  assert.equal(findAll(dialogs[0], (n) => n.type === 'section' && n.props['aria-label'] === 'owner 记忆审批与修订').length, 1, 'owner 可在详情弹窗直接审批和修订');
  const closeDetail = findAll(dialogs[0], (n) => n.type === 'button' && n.props['aria-label'] === '关闭记忆详情');
  assert.equal(closeDetail.length, 1);
  closeDetail[0].props.onClick();
  assert.equal(findAll(tree(), (n) => n.props && n.props.role === 'dialog').length, 0);

  // Local keyword search covers summary, body, IDs and keywords, case-insensitively.
  setFilter('搜索记忆', 'projA-CONTENT-body');
  assert.deepEqual(summaries(), ['Owner 项目A 发布前确认']);
  resetFilters();
  assert.equal(control('搜索记忆').props.value, '');
  assert.equal(rows().length, 7);

  // Source, domain, project/scope key and confidence are independent selectors.
  setFilter('来源筛选', 'owner');
  assert.deepEqual(summaries(), ['Owner 项目A 发布前确认']);
  setFilter('来源筛选', 'derived');
  assert.equal(rows().length, 6);
  resetFilters();
  setFilter('领域筛选', 'owner');
  assert.deepEqual(summaries(), ['用户偏好：回答先给结论']);
  resetFilters();
  setFilter('项目范围键筛选', 'D:\\projA');
  assert.deepEqual(summaries(), ['Owner 项目A 发布前确认', '项目A 旧构建命令已过时', '可自动清理的过期草稿']);
  setFilter('项目范围键筛选', 'D:\\projB');
  assert.deepEqual(summaries(), ['项目B 的部署约定', '项目B 测试约定']);
  setFilter('项目范围键筛选', '__no_domain_key__');
  assert.deepEqual(summaries(), ['用户偏好：回答先给结论']);
  resetFilters();
  setFilter('置信度筛选', 'high');
  assert.deepEqual(summaries(), ['Owner 项目A 发布前确认', '项目B 的部署约定']);
  setFilter('置信度筛选', 'medium');
  assert.deepEqual(summaries(), ['用户偏好：回答先给结论', '会话内已被合并的约定', '项目B 测试约定']);
  setFilter('置信度筛选', 'low');
  assert.deepEqual(summaries(), ['项目A 旧构建命令已过时', '可自动清理的过期草稿']);
  resetFilters();

  // Time filters use the chosen timestamp; "today"/windows are relative to local now.
  setFilter('时间范围筛选', '7d');
  assert.deepEqual(summaries(), ['Owner 项目A 发布前确认', '用户偏好：回答先给结论', '会话内已被合并的约定', '项目B 测试约定']);
  setFilter('时间依据筛选', 'created');
  assert.deepEqual(summaries(), ['用户偏好：回答先给结论', '项目B 的部署约定', '会话内已被合并的约定', '项目B 测试约定']);
  setFilter('时间范围筛选', '30d');
  assert.deepEqual(summaries(), ['用户偏好：回答先给结论', '项目A 旧构建命令已过时', '项目B 的部署约定', '会话内已被合并的约定', '项目B 测试约定']);
  setFilter('时间范围筛选', 'today');
  assert.deepEqual(summaries(), []);
  assert.match(nodeText(tree()), /没有符合当前筛选条件的记忆/);
  resetFilters();

  // Lifecycle/status filters, including the special recall-preview set and flagged rows.
  setFilter('状态筛选', 'active');
  assert.deepEqual(summaries(), ['Owner 项目A 发布前确认', '用户偏好：回答先给结论', '项目B 的部署约定', '项目B 测试约定']);
  setFilter('状态筛选', 'flagged');
  assert.deepEqual(summaries(), ['用户偏好：回答先给结论', '项目B 的部署约定']);
  setFilter('状态筛选', 'forget');
  assert.deepEqual(summaries(), ['可自动清理的过期草稿']);
  setFilter('状态筛选', 'archived');
  assert.deepEqual(summaries(), ['项目A 旧构建命令已过时', '可自动清理的过期草稿']);
  setFilter('状态筛选', 'merged');
  assert.deepEqual(summaries(), ['会话内已被合并的约定']);
  setFilter('状态筛选', 'stale');
  assert.deepEqual(summaries(), ['项目A 旧构建命令已过时']);
  setFilter('状态筛选', 'invalid');
  assert.equal(rows().length, 0);
  assert.match(nodeText(tree()), /没有符合当前筛选条件的记忆/);
  resetFilters();

  // Conditions combine (AND). A flagged item also exposes the question metadata in the dialog.
  setFilter('来源筛选', 'derived');
  setFilter('状态筛选', 'flagged');
  setFilter('置信度筛选', 'medium');
  assert.deepEqual(summaries(), ['用户偏好：回答先给结论']);
  resetFilters();
  setFilter('状态筛选', 'flagged');
  const flaggedButtons = findAll(rows()[1], (n) => n.type === 'button' && nodeText(n) === '查看详情');
  flaggedButtons[0].props.onClick();
  dialogs = findAll(tree(), (n) => n.props && n.props.role === 'dialog');
  assert.equal(dialogs.length, 1);
  const flaggedText = nodeText(dialogs[0]);
  assert.match(flaggedText, /证据不足，需要复核/);
  assert.match(flaggedText, /review-agent/);
  assert.match(flaggedText, /被举旗是 · 来源：review-agent/);
  assert.match(flaggedText, /85% · 确认正确/);
  findAll(dialogs[0], (n) => n.type === 'button' && n.props['aria-label'] === '关闭记忆详情')[0].props.onClick();
  resetFilters();

  // 置顶筛选：pinned entries stay a separate store but are readable in the same table.
  harness.state.pins = [
    { id: 'pin-global', scope: 'global', scopeKey: '', content: '回答先给结论，不要铺垫。', createdAt: now - 20 * day, updatedAt: now - hour },
    { id: 'pin-projA', scope: 'workspace', scopeKey: 'D:\\projA', content: '项目A 发布前先跑全量回归。', createdAt: now - 2 * day, updatedAt: now - 2 * day },
    { id: 'pin-session', scope: 'session', scopeKey: 'session-9', content: '本会话用表格对比方案。', createdAt: now - 50 * day, updatedAt: now - 50 * day },
  ];
  const togglePin = () => findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '只看置顶提示')[0].props.onClick();
  togglePin();
  await harness.harness.flush();
  assert.equal(requestsOf(harness.harness, 'pinned.list').length, 1, 'pinned entries are fetched lazily only when the pinned filter is used');
  assert.match(nodeText(tree()), /正在查看置顶提示/);
  assert.match(nodeText(tree()), /共 3 条置顶提示 · 当前显示 3 条/);
  assert.deepEqual(summaries(), ['回答先给结论，不要铺垫。', '项目A 发布前先跑全量回归。', '本会话用表格对比方案。']);
  assert.equal(rows().length, 3);
  assert.ok(rows().every((r) => hasClass(r, 'tluo-mem-query-row-pinned')));
  assert.ok(rows().every((r) => nodeText(findAll(r, (n) => hasClass(n, 'tluo-mem-origin-pinned'))[0]) === '置顶'));
  assert.match(nodeText(rows()[0]), /全局.*所有会话.*—.*常驻/);
  assert.match(nodeText(rows()[1]), /工作区.*D:\\projA.*—.*常驻/);
  assert.match(nodeText(rows()[2]), /会话.*session-9/);
  assert.equal(findAll(tree(), (n) => n.type === 'button' && (nodeText(n) === '编辑' || nodeText(n) === '永久删除')).length, 0, 'pinned rows are read-only here; management remains on the 置顶 tab');
  assert.equal(findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '新建人工记忆').length, 0);
  for (const label of ['来源筛选', '领域筛选', '项目范围键筛选', '置信度筛选', '状态筛选']) {
    assert.equal(control(label).props.disabled, true, label + ' does not apply to pinned entries');
  }
  assert.match(nodeText(tree()), /置顶提示不是记忆表记录/);
  // Keyword and time filters work on pinned entries too.
  setFilter('搜索记忆', '全量回归');
  assert.deepEqual(summaries(), ['项目A 发布前先跑全量回归。']);
  setFilter('搜索记忆', '');
  setFilter('时间范围筛选', '7d');
  assert.deepEqual(summaries(), ['回答先给结论，不要铺垫。', '项目A 发布前先跑全量回归。']);
  setFilter('时间依据筛选', 'created');
  assert.deepEqual(summaries(), ['项目A 发布前先跑全量回归。']);
  setFilter('时间依据筛选', 'updated');
  setFilter('时间范围筛选', 'all');
  setFilter('搜索记忆', '不存在的内容');
  assert.equal(rows().length, 0);
  assert.match(nodeText(tree()), /没有符合当前筛选条件的置顶提示/);
  setFilter('搜索记忆', '');

  // The same detail dialog shows a complete pinned record and nothing from the memory-only fields.
  findAll(rows()[1], (n) => n.type === 'button' && nodeText(n) === '查看详情')[0].props.onClick();
  let pinDialogs = findAll(tree(), (n) => n.props && n.props.role === 'dialog');
  assert.equal(pinDialogs.length, 1);
  const pinDialogText = nodeText(pinDialogs[0]);
  assert.match(pinDialogText, /置顶详情/);
  assert.match(pinDialogText, /项目A 发布前先跑全量回归。/);
  assert.match(pinDialogText, /pin-projA/);
  assert.match(pinDialogText, /置顶提示.*工作区/);
  assert.match(pinDialogText, /独立于记忆表的常驻指令/);
  assert.match(pinDialogText, /项目 \/ 范围键/);
  assert.match(pinDialogText, /D:\\projA/);
  assert.doesNotMatch(pinDialogText, /置信度|显著性|召回档位/);
  assert.equal(findAll(pinDialogs[0], (n) => n.type === 'section' && n.props['aria-label'] === 'owner 记忆审批与修订').length, 0, '置顶提示独立于记忆表，仅查看、不出现记忆审批或删除');
  const closePin = findAll(pinDialogs[0], (n) => n.type === 'button' && n.props['aria-label'] === '关闭置顶详情');
  assert.equal(closePin.length, 1);
  closePin[0].props.onClick();
  assert.equal(findAll(tree(), (n) => n.props && n.props.role === 'dialog').length, 0);

  // Returning to all memories resets inapplicable filters and does not fetch pins again.
  findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '返回全部记忆')[0].props.onClick();
  await harness.harness.flush();
  assert.equal(summaries().length, 7);
  assert.match(nodeText(tree()), /共 7 条记忆 · 当前显示 7 条/);
  assert.notEqual(control('来源筛选').props.disabled, true);
  assert.equal(requestsOf(harness.harness, 'pinned.list').length, 1);

  // Overview memory bubbles are keyboard-focusable buttons. The four pure memory counters
  // land on 记忆 with their filter; counters about other stores open those dedicated pages.
  const jump = createBackendHarness();
  jump.state.memoryItems = memoryRows;
  jump.state.preview = { count: 1, ids: ['m-forget'], retentionDays: 30 };
  jump.harness.mountView('page');
  await jump.harness.flush();
  const bubble = () => findAll(jump.harness.getTree(), (n) => hasClass(n, 'tluo-mem-memory-bubbles'))[0];
  const statButton = (label) => {
    const found = findAll(bubble(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-stat')
      && findAll(n, (c) => hasClass(c, 'tluo-mem-stat-label') && nodeText(c) === label).length === 1);
    assert.equal(found.length, 1, 'memory metric should be a clickable button: ' + label);
    return found[0];
  };
  const activeTab = () => findAll(jump.harness.getTree(), (n) => hasClass(n, 'tluo-mem-tab-active')).map(nodeText).join('');
  const statButtons = findAll(bubble(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-stat'));
  assert.equal(statButtons.length, 8, 'all eight memory overview bubbles are clickable');
  assert.equal(findAll(bubble(), (n) => hasClass(n, 'tluo-mem-stat-clickable')).length, 8);
  assert.ok(statButtons.every((n) => nodeText(n).includes('→')));
  const jumpSummaries = () => findAll(jump.harness.getTree(), (n) => hasClass(n, 'tluo-mem-summary-ellipsis')).map(nodeText);
  const jumpControl = (label) => findAll(jump.harness.getTree(), (n) => n.type === 'select' && n.props['aria-label'] === label)[0];
  const backToOverview = async () => { openTab(jump.harness, '总览'); await jump.harness.flush(); };

  statButton('记忆总数').props.onClick();
  await jump.harness.flush();
  assert.equal(activeTab(), '记忆');
  assert.equal(jumpSummaries().length, 7);
  assert.equal(jumpControl('来源筛选').props.value, 'all');
  await backToOverview();

  statButton('人工记忆').props.onClick();
  await jump.harness.flush();
  assert.equal(activeTab(), '记忆');
  assert.equal(jumpControl('来源筛选').props.value, 'owner');
  assert.equal(jumpControl('状态筛选').props.value, 'active');
  assert.deepEqual(jumpSummaries(), ['Owner 项目A 发布前确认']);
  await backToOverview();

  statButton('可自动清理').props.onClick();
  await jump.harness.flush();
  assert.equal(activeTab(), '记忆');
  assert.equal(jumpControl('状态筛选').props.value, 'forget');
  assert.deepEqual(jumpSummaries(), ['可自动清理的过期草稿']);
  await backToOverview();

  statButton('待处理举旗/复核').props.onClick();
  await jump.harness.flush();
  assert.equal(activeTab(), '记忆');
  assert.equal(jumpControl('状态筛选').props.value, 'flagged');
  assert.deepEqual(jumpSummaries(), ['用户偏好：回答先给结论', '项目B 的部署约定']);
  assert.equal(requestsOf(jump.harness, 'memory.list').length, 4);
  await backToOverview();

  statButton('置顶提示').props.onClick();
  await jump.harness.flush();
  assert.equal(activeTab(), '记忆');
  assert.deepEqual(jumpSummaries(), ['回答先给结论。']);
  assert.ok(findAll(jump.harness.getTree(), (n) => hasClass(n, 'tluo-mem-query-row-pinned')).length === 1);
  assert.equal(findAll(jump.harness.getTree(), (n) => n.type === 'button' && nodeText(n) === '返回全部记忆').length, 1);
  assert.equal(requestsOf(jump.harness, 'pinned.list').length, 1);
  await backToOverview();

  for (const [label, expectedTab] of [['候选总数', '整理运行'], ['待审候选', '整理运行'], ['待审批合并', '合并申请']]) {
    statButton(label).props.onClick();
    await jump.harness.flush();
    assert.ok(activeTab().includes(expectedTab), label + ' should open ' + expectedTab + ', got ' + activeTab());
    await backToOverview();
  }
});

await ta('记忆查询分页：每页 5/10/20 条、页脚页码与总数、筛选回首页、置顶只读分页', async () => {
  const h = createBackendHarness();
  const memoryRows = Array.from({ length: 23 }, (_, i) => ({
    id: 'page-memory-' + String(i + 1).padStart(2, '0'),
    origin: i % 3 === 0 ? 'owner' : 'derived', domain: 'project',
    domainKey: i % 2 === 0 ? 'D:\\projA' : 'D:\\projB',
    content: '分页正文 ' + (i + 1), summary: '分页记忆 ' + String(i + 1).padStart(2, '0'),
    keywords: ['分页'], confidence: i % 3 === 0 ? 0.9 : 0.5,
    validity: 'valid', needsReview: false, questioned: false, salience: 0.5, recall: 'active',
    createdAt: NOW - i * 1000, updatedAt: NOW - i * 1000,
  }));
  h.state.memoryItems = memoryRows;
  h.harness.mountView('page');
  await h.harness.flush();
  openTab(h.harness, '记忆');
  await h.harness.flush();
  const tree = () => h.harness.getTree();
  const pageRows = () => findAll(tree(), (n) => hasClass(n, 'tluo-mem-query-row'));
  const summaries = () => findAll(tree(), (n) => hasClass(n, 'tluo-mem-summary-ellipsis')).map(nodeText);
  const pager = () => {
    const found = findAll(tree(), (n) => hasClass(n, 'tluo-mem-pager'));
    assert.equal(found.length, 1, 'expected one pagination footer');
    return found[0];
  };
  const pagerButton = (label) => {
    const found = findAll(pager(), (n) => n.type === 'button' && nodeText(n) === label);
    assert.equal(found.length, 1, 'expected pager button ' + label);
    return found[0];
  };
  const pageSizeControl = () => {
    const found = findAll(pager(), (n) => n.type === 'select' && n.props['aria-label'] === '每页条数');
    assert.equal(found.length, 1);
    return found[0];
  };
  const displayedPage = () => nodeText(findAll(pager(), (n) => hasClass(n, 'tluo-mem-pager-page'))[0]);
  const shownSummaries = (from, to) => memoryRows.slice(from, to).map((m) => m.summary);
  const filterControl = (label) => findAll(tree(), (n) => n.type === 'select' && n.props['aria-label'] === label)[0];

  assert.deepEqual(findAll(pager(), (n) => n.type === 'option').map(nodeText), ['5', '10', '20']);
  assert.equal(pageSizeControl().props.value, '10');
  assert.equal(pageRows().length, 10);
  assert.deepEqual(summaries(), shownSummaries(0, 10));
  assert.match(nodeText(tree()), /共 23 条记忆 · 当前显示 10 条/);
  assert.match(nodeText(pager()), /第 1 \/ 3 页 · 共 23 条/);
  assert.match(nodeText(pager()), /当前显示第 1–10 条/);
  assert.equal(displayedPage(), '1');
  assert.equal(pagerButton('上一页').props.disabled, true);
  assert.notEqual(pagerButton('下一页').props.disabled, true);

  pagerButton('下一页').props.onClick();
  assert.equal(pageRows().length, 10);
  assert.deepEqual(summaries(), shownSummaries(10, 20));
  assert.equal(displayedPage(), '2');
  assert.match(nodeText(pager()), /第 2 \/ 3 页 · 共 23 条/);
  assert.match(nodeText(pager()), /当前显示第 11–20 条/);
  pagerButton('下一页').props.onClick();
  assert.equal(pageRows().length, 3);
  assert.deepEqual(summaries(), shownSummaries(20, 23));
  assert.equal(displayedPage(), '3');
  assert.match(nodeText(pager()), /第 3 \/ 3 页 · 共 23 条/);
  assert.match(nodeText(pager()), /当前显示第 21–23 条/);
  assert.equal(pagerButton('下一页').props.disabled, true);
  assert.notEqual(pagerButton('上一页').props.disabled, true);

  setValue(pageSizeControl(), '5');
  assert.equal(pageSizeControl().props.value, '5');
  assert.equal(pageRows().length, 5);
  assert.deepEqual(summaries(), shownSummaries(0, 5));
  assert.match(nodeText(pager()), /第 1 \/ 5 页 · 共 23 条/);
  assert.match(nodeText(pager()), /当前显示第 1–5 条/);
  pagerButton('下一页').props.onClick();
  assert.deepEqual(summaries(), shownSummaries(5, 10));
  assert.match(nodeText(pager()), /第 2 \/ 5 页 · 共 23 条/);

  setValue(pageSizeControl(), '20');
  assert.equal(pageRows().length, 20);
  assert.deepEqual(summaries(), shownSummaries(0, 20));
  assert.match(nodeText(pager()), /第 1 \/ 2 页 · 共 23 条/);
  pagerButton('下一页').props.onClick();
  assert.equal(pageRows().length, 3);
  assert.match(nodeText(pager()), /第 2 \/ 2 页 · 共 23 条/);

  // Any changed filter returns to page one; clearing also restores page one.
  setValue(pageSizeControl(), '10');
  pagerButton('下一页').props.onClick();
  assert.equal(displayedPage(), '2');
  setValue(filterControl('来源筛选'), 'owner');
  assert.equal(displayedPage(), '1');
  assert.equal(pageRows().length, 8);
  assert.equal(pageRows().length, summaries().length);
  assert.match(nodeText(pager()), /第 1 \/ 1 页 · 共 8 条/);
  assert.match(nodeText(pager()), /当前显示第 1–8 条/);
  assert.equal(pagerButton('下一页').props.disabled, true);
  findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '清除筛选')[0].props.onClick();
  assert.equal(displayedPage(), '1');
  assert.equal(pageRows().length, 10);
  assert.match(nodeText(pager()), /第 1 \/ 3 页 · 共 23 条/);

  // If refresh removes rows while the current page is now out of range, it clamps
  // to the last valid page instead of showing a falsely empty table.
  setValue(pageSizeControl(), '20');
  pagerButton('下一页').props.onClick();
  assert.equal(displayedPage(), '2');
  h.state.memoryItems = memoryRows.slice(0, 7);
  const toolbar = findAll(tree(), (n) => hasClass(n, 'tluo-mem-toolbar'))[0];
  findAll(toolbar, (n) => n.type === 'button' && nodeText(n) === '刷新')[0].props.onClick();
  await h.harness.flush();
  assert.equal(pageRows().length, 7);
  assert.match(nodeText(pager()), /第 1 \/ 1 页 · 共 7 条/);
  assert.match(nodeText(pager()), /当前显示第 1–7 条/);

  // The pinned read-only view shares the same pager, page sizes and total count.
  h.state.pins = Array.from({ length: 12 }, (_, i) => ({
    id: 'page-pin-' + i, scope: 'global', scopeKey: '', content: '置顶分页 ' + (i + 1),
    createdAt: NOW - i * 1000, updatedAt: NOW - i * 1000,
  }));
  findAll(tree(), (n) => n.type === 'button' && nodeText(n) === '只看置顶提示')[0].props.onClick();
  await h.harness.flush();
  assert.equal(pageRows().length, 12, 'page size 20 from the previous view is preserved');
  assert.match(nodeText(pager()), /第 1 \/ 1 页 · 共 12 条/);
  setValue(pageSizeControl(), '5');
  assert.equal(pageRows().length, 5);
  assert.match(nodeText(pager()), /第 1 \/ 3 页 · 共 12 条/);
  assert.match(nodeText(pager()), /当前显示第 1–5 条/);
  pagerButton('下一页').props.onClick();
  assert.equal(pageRows().length, 5);
  assert.match(nodeText(pager()), /第 2 \/ 3 页 · 共 12 条/);
  pagerButton('下一页').props.onClick();
  assert.equal(pageRows().length, 2);
  assert.match(nodeText(pager()), /第 3 \/ 3 页 · 共 12 条/);
  assert.match(nodeText(pager()), /当前显示第 11–12 条/);
  assert.equal(pagerButton('下一页').props.disabled, true);
  assert.ok(pageRows().every((r) => hasClass(r, 'tluo-mem-query-row-pinned')));
});

await ta('返回顶部：所有页签共用滚动入口，下滚显示、回顶平滑滚动并隐藏', async () => {
  const h = createBackendHarness();
  h.harness.mountView('page');
  await h.harness.flush();
  const tree = () => h.harness.getTree();
  const topButtons = () => findAll(tree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-back-top'));
  assert.equal(topButtons().length, 0, 'top button stays hidden at the top');
  h.harness.simulateWindowScroll(120);
  assert.equal(topButtons().length, 0, 'a small scroll does not show the button');
  h.harness.simulateWindowScroll(241);
  assert.equal(topButtons().length, 1);
  assert.equal(topButtons()[0].props['aria-label'], '返回顶部');
  assert.equal(topButtons()[0].props.title, '返回页面顶部');
  assert.match(nodeText(topButtons()[0]), /返回顶部/);
  topButtons()[0].props.onClick();
  assert.deepEqual(h.harness.scrollRequests.at(-1), { target: null, top: 0, behavior: 'smooth' });
  assert.equal(topButtons().length, 0, 'scrolling to the top hides the button');
  h.harness.simulateWindowScroll(300);
  assert.equal(topButtons().length, 1);
  h.harness.simulateWindowScroll(0);
  assert.equal(topButtons().length, 0);
  assert.match(clientSource, /\.tluo-mem-back-top \{ position: fixed; right: 24px; bottom: 24px; z-index: 95000;/);
  assert.match(clientSource, /@media \(prefers-reduced-motion: reduce\) \{ \.tluo-mem-back-top \{ transition: none;/);

  // The real entry page scrolls in its own `.tluo-mem-page`, not the window.
  const sidebar = createBackendHarness();
  const main = sidebar.harness.registered.find((e) => e.meta.name === 'main');
  assert.ok(main, 'sidebar main slot is registered');
  sidebar.harness.mount(sidebar.harness.h(main.renderer));
  await sidebar.harness.flush();
  const sidebarTree = () => sidebar.harness.getTree();
  const findPageNode = () => findAll(sidebarTree(), (n) => hasClass(n, 'tluo-mem-page'))[0];
  const findTopButton = () => findAll(sidebarTree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-back-top'))[0];
  const activePageNode = () => sidebar.harness.scrollTargets().find((n) => hasClass(n, 'tluo-mem-page'));
  const pageNode = activePageNode();
  const rootNode = findAll(sidebarTree(), (n) => hasClass(n, 'tluo-mem'))[0];
  assert.ok(pageNode && rootNode);
  assert.ok(findPageNode(), 'sidebar entry uses its page wrapper as the scroll container');
  const latestRoot = findAll(sidebarTree(), (n) => hasClass(n, 'tluo-mem'))[0];
  assert.equal(latestRoot.parentElement, findPageNode(), 'panel root is inside the scrollable page wrapper');
  sidebar.harness.simulateNodeScroll(pageNode, 241);
  assert.ok(findTopButton(), 'button appears when the panel page itself scrolls down');
  findTopButton().props.onClick();
  const firstScroll = sidebar.harness.scrollRequests.at(-1);
  assert.equal(firstScroll.target, pageNode);
  assert.equal(firstScroll.top, 0);
  assert.equal(firstScroll.behavior, 'smooth');
  assert.equal(findTopButton(), undefined);

  // Switching tabs re-attaches the scroll listener to the current page node;
  // every tab shares this control through MemoryPanel.
  sidebar.harness.simulateNodeScroll(pageNode, 320);
  assert.ok(findTopButton());
  openTab(sidebar.harness, '运行配置');
  await sidebar.harness.flush();
  assert.equal(findTopButton(), undefined, 'the button re-measures when switching to another tab');
  const nextPageNode = activePageNode();
  assert.notEqual(nextPageNode, pageNode, 'the new tab re-attaches to the current page wrapper');
  sidebar.harness.simulateNodeScroll(nextPageNode, 360);
  assert.ok(findTopButton(), 'the button also appears on a long configuration page');
  findTopButton().props.onClick();
  const secondScroll = sidebar.harness.scrollRequests.at(-1);
  assert.equal(secondScroll.target, nextPageNode);
  assert.equal(secondScroll.top, 0);
  assert.equal(findTopButton(), undefined);
});

await ta('总览状态语义：当前进程状态与上次持久结果分离；上次失败不因正在运行回落为“上次异常”，中断不伪造结束时间', async () => {
  const now = Date.now();
  // 1) 新桥：本轮正在跑，持久结果仍是上一次失败；快照里的旧 lastRun / lastError 不参与上次结果。
  const backend = createBackendHarness();
  backend.state.s2Snapshot = {
    idle: { busy: true, queued: 1, runs: 9, taskCount: 0, lastRun: { startedAt: now - 500, endedAt: now - 100 }, lastError: '陈旧错误' },
    backlog: { busy: false, queued: 0, runs: 4, taskCount: 0, lastRun: null, lastError: '旧错误不应继续显示为上次异常' },
    // timer 槽位缺失：当前未知，但仍可展示持久化的上次中断记录。
  };
  backend.state.runs = [
    { id: 'idle-failed', role: 'idle', status: 'failed', detail: '模型请求超时', startedAt: now - 200000, endedAt: now - 170000 },
    { id: 'idle-running-now', role: 'idle', status: 'running', detail: '正在处理', startedAt: now - 1000, endedAt: null },
    { id: 'backlog-ok', role: 'backlog', status: 'completed', detail: '关闭 2 条候选', startedAt: now - 250000, endedAt: now - 220000 },
    { id: 'timer-orphan', role: 'timer', status: 'skipped', detail: 'orphaned: process ended before this run finished', startedAt: now - 300000, endedAt: null, orphanedAt: now - 10000 },
  ];
  backend.harness.mountView('page');
  await backend.harness.flush();
  let strips = findAll(backend.harness.getTree(), (n) => hasClass(n, 'tluo-mem-status-strip'));
  let roles = findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-role'));
  assert.match(nodeText(roles[0]), /会话整理运行中 · 排队 1上次运行 失败/);
  assert.match(roles[0].props.title, /模型请求超时/);
  assert.doesNotMatch(roles[0].props.title, /陈旧错误/);
  assert.match(nodeText(roles[1]), /工作区整理空闲上次运行 成功/);
  assert.doesNotMatch(nodeText(roles[1]), /异常/);
  assert.match(nodeText(roles[2]), /全库整理未知上次运行 已中断/);
  assert.match(roles[2].props.title, /当前进程未提供该任务状态/);
  assert.match(roles[2].props.title, /实际结束时间未知.*发现于/);
  assert.doesNotMatch(roles[2].props.title, /用时/);
  assert.equal(findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-outcome-skipped')).length, 1);
  assert.equal(findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-outcome-failed')).length, 1);
  assert.equal(findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-outcome-completed')).length, 1);

  // 2) 对不提供 lastFinishedByRole 的旧桥降级：忽略更新的 running，只挑已结束的最近一次。
  const oldBridge = createBackendHarness();
  oldBridge.state.s2Snapshot = {
    idle: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
    backlog: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
    timer: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
  };
  oldBridge.state.runs = [
    { id: 'older', role: 'idle', status: 'partial', startedAt: now - 50000, endedAt: now - 40000, detail: '部分完成' },
    { id: 'newer-running', role: 'idle', status: 'running', startedAt: now - 1000, endedAt: null },
  ];
  const oldDashboard = oldBridge.handlers.dashboard;
  oldBridge.handlers.dashboard = async () => {
    const dash = await oldDashboard();
    delete dash.s2.lastFinishedByRole;
    return dash;
  };
  oldBridge.harness.mountView('page');
  await oldBridge.harness.flush();
  strips = findAll(oldBridge.harness.getTree(), (n) => hasClass(n, 'tluo-mem-status-strip'));
  roles = findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-role'));
  assert.match(nodeText(roles[0]), /会话整理空闲上次运行 部分完成/);
  assert.match(nodeText(roles[2]), /全库整理空闲尚无已结束运行/);

  // 3) 新桥明确返回 null 时以它为权威，不拿可能截断的 recentRuns 反驳（例如最近 20 条被挤出）。
  const authoritative = createBackendHarness();
  authoritative.state.s2Snapshot = {
    idle: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
    backlog: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
    timer: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
  };
  authoritative.state.runs = [{ id: 'some-idle', role: 'idle', status: 'completed', startedAt: now - 30000, endedAt: now - 20000 }];
  authoritative.state.lastFinishedByRole = { idle: null, backlog: null, timer: null };
  authoritative.harness.mountView('page');
  await authoritative.harness.flush();
  const authoritativeRoles = findAll(authoritative.harness.getTree(), (n) => hasClass(n, 'tluo-mem-status-role'));
  assert.match(nodeText(authoritativeRoles[0]), /会话整理空闲尚无已结束运行/, '字段存在时以全量查询结果为准，不做有损的旧桥回退');
});

await ta('分批运行状态：自动分页显示第 index/total 批，单批、非运行态和坏数据不伪造批次', async () => {
  const now = Date.now();
  const backend = createBackendHarness();
  backend.state.s2Snapshot = {
    // 残留的批次在非运行态不得显示；单批也不显示。
    idle: { busy: false, queued: 0, runs: 4, taskCount: 0, batch: { index: 2, total: 3 }, lastRun: null, lastError: null },
    backlog: { busy: true, queued: 1, runs: 4, taskCount: 0, batch: { index: 2, total: 2 }, lastRun: null, lastError: '旧错误' },
    timer: { busy: true, queued: 0, runs: 8, taskCount: 0, batch: { index: 6, total: 9 }, lastRun: null, lastError: '上一次的旧错误不应冒充本轮' },
  };
  backend.state.lastFinishedByRole = {
    idle: { id: 'idle-done', role: 'idle', status: 'completed', detail: '完成', startedAt: now - 50000, endedAt: now - 40000, batch: { index: 1, total: 1 } },
    backlog: { id: 'backlog-failed', role: 'backlog', status: 'failed', detail: '上次超时', startedAt: now - 500000, endedAt: now - 480000, batch: { index: 1, total: 2 } },
    timer: { id: 'timer-page-5', role: 'timer', status: 'completed', detail: '第 5 页完成', startedAt: now - 200000, endedAt: now - 150000, batch: { index: 5, total: 9 } },
  };
  backend.harness.mountView('page');
  await backend.harness.flush();
  let strips = findAll(backend.harness.getTree(), (n) => hasClass(n, 'tluo-mem-status-strip'));
  let roles = findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-role'));
  assert.match(nodeText(roles[0]), /会话整理空闲上次运行 成功/, '会话整理是非自动分页角色');
  assert.doesNotMatch(nodeText(roles[0]), /批/);
  assert.doesNotMatch(roles[0].props.title, /第 \d+\/\d+ 批/);
  assert.equal(findAll(roles[0], (n) => hasClass(n, 'tluo-mem-status-batch')).length, 0);

  assert.match(nodeText(roles[1]), /工作区整理运行中 · 排队 1第 2\/2 批上次运行 失败 · 第 1\/2 批/);
  assert.match(nodeText(roles[2]), /全库整理运行中第 6\/9 批上次运行 成功 · 第 5\/9 批/);
  assert.match(roles[2].props.title, /第 6\/9 批；上次运行成功；.*；第 5\/9 批；/);
  assert.doesNotMatch(roles[2].props.title, /旧错误/);
  const batchNodes = findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-batch'));
  assert.deepEqual(batchNodes.map(nodeText), ['第 2/2 批', '第 6/9 批'], '当前运行态各显示一个批次徽标；上次结果的批次并入“上次运行”文案');
  assert.equal(batchNodes[0].props.title, '本轮分批运行 · 第 2/2 批');
  assert.equal(batchNodes[1].props.title, '本轮分批运行 · 第 6/9 批');
  assert.match(clientSource, /\.tluo-mem-status-batch \{[^}]*border: 1px solid #bae6fd;[^}]*background: #e0f2fe;[^}]*color: #075985;[^}]*font-variant-numeric: tabular-nums;/, '批次徽标使用清晰的浅蓝底深蓝字与等宽数字');

  // 旧桥回退与防御：只在 busy 时读当前批，且拒绝总数 1、越界、非正整数等坏数据。
  const legacy = createBackendHarness();
  legacy.state.s2Snapshot = {
    idle: { busy: true, queued: 0, runs: 1, taskCount: 0, batch: { index: 1, total: 1 }, lastRun: null, lastError: null },
    backlog: { busy: true, queued: 0, runs: 1, taskCount: 0, batch: { index: 0, total: 3 }, lastRun: null, lastError: null },
    timer: { busy: true, queued: 0, runs: 1, taskCount: 0, batch: { index: 4, total: '9' }, lastRun: null, lastError: null },
  };
  legacy.state.runs = [
    { id: 'idle-single', role: 'idle', status: 'partial', startedAt: now - 900000, endedAt: now - 880000, batch: { index: 1, total: 1 } },
    { id: 'backlog-over', role: 'backlog', status: 'failed', startedAt: now - 800000, endedAt: now - 780000, batch: { index: 3, total: 2 } },
    { id: 'timer-valid', role: 'timer', status: 'completed', startedAt: now - 700000, endedAt: now - 680000, batch: { index: 8, total: 9 } },
    { id: 'timer-running', role: 'timer', status: 'running', startedAt: now - 1000, endedAt: null, batch: { index: 9, total: 9 } },
  ];
  const legacyDashboard = legacy.handlers.dashboard;
  legacy.handlers.dashboard = async () => {
    const dash = await legacyDashboard();
    delete dash.s2.lastFinishedByRole;
    return dash;
  };
  legacy.harness.mountView('page');
  await legacy.harness.flush();
  strips = findAll(legacy.harness.getTree(), (n) => hasClass(n, 'tluo-mem-status-strip'));
  roles = findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-role'));
  const legacyBatches = findAll(strips[0], (n) => hasClass(n, 'tluo-mem-status-batch'));
  assert.deepEqual(legacyBatches.map(nodeText), [], '非法当前批、单批与非运行态均不渲染当前批次徽标');
  assert.match(nodeText(roles[2]), /全库整理运行中上次运行 成功 · 第 8\/9 批/, '较新的 running 记录不能冒充上次结果');
  assert.doesNotMatch(nodeText(roles[0]), /批/);
  assert.doesNotMatch(nodeText(roles[1]), /批/);
  assert.doesNotMatch(roles[0].props.title, /第 \d+\/\d+ 批/);
  assert.doesNotMatch(roles[1].props.title, /第 \d+\/\d+ 批/);
  assert.doesNotMatch(roles[2].props.title, /第 4\/9 批|第 9\/9 批/);
});

await ta('模型用量：各环节用量只显示环形图，悬停扇区或聚焦图表才展示今日、本月与分项', async () => {
  const backend = createBackendHarness();
  backend.state.s2Usage = {
    day: '2026-12-25', month: '2026-12',
    calls: 6, tokens: 4000000,
    byDuty: { s1: { calls: 1, tokens: 500000 }, timer: { calls: 5, tokens: 3500000 } },
    byKind: {
      scan: { calls: 2, tokens: 3000000, inputTokens: 900000, outputTokens: 600000, cacheReadTokens: 1300000, cacheWriteTokens: 200000 },
      'tool:memory_search': { calls: 4, tokens: 1000000, inputTokens: 200000, outputTokens: 150000, cacheReadTokens: 600000, cacheWriteTokens: 50000 },
    },
    monthByKind: {
      scan: { calls: 9, tokens: 12000000 },
      'tool:memory_search': { calls: 16, tokens: 5000000 },
      answer: { calls: 4, tokens: 4000000 },
      'context:compact': { calls: 3, tokens: 300000, inputTokens: 120000, outputTokens: 30000, cacheReadTokens: 140000, cacheWriteTokens: 10000 },
    },
  };
  backend.harness.mountView('page');
  await backend.harness.flush();
  const tree = backend.harness.getTree();
  const wrappers = findAll(tree, (n) => hasClass(n, 'tluo-mem-usage-kinds'));
  assert.equal(wrappers.length, 1);
  const panels = findAll(wrappers[0], (n) => hasClass(n, 'tluo-mem-kind-panel'));
  assert.equal(panels.length, 1, '各环节用量由紧凑图表面板承载');
  assert.equal(findAll(wrappers[0], (n) => hasClass(n, 'tluo-mem-list-item')).length, 0, '不再使用长列表逐项堆叠');
  assert.equal(findAll(wrappers[0], (n) => hasClass(n, 'tluo-mem-kind-annotations') || hasClass(n, 'tluo-mem-kind-note') || hasClass(n, 'tluo-mem-kind-total')).length, 0, '常驻 DOM 不再含右侧标注列表或合计行');
  assert.equal(findAll(wrappers[0], (n) => n.props && (n.props.role === 'list' || n.props.role === 'listitem' || n.props.role === 'tooltip')).length, 0, '未悬停也未聚焦时不渲染浮层');
  assert.match(nodeText(wrappers[0]), /^2026-12-25 各环节用量（本月 2026-12 对照）4M tokens6 次 · 悬停看明细$/);
  assert.match(nodeText(panels[0]), /^4M tokens6 次 · 悬停看明细$/, '图内只保留环心两行（合计与内联提示），环节数据不常驻显示');
  assert.equal(findAll(panels[0], (n) => hasClass(n, 'tluo-mem-kind-hint')).length, 0, '图下不再另起一行提示');
  assert.doesNotMatch(nodeText(panels[0]), /存量审查|memory_search|本月 12M|今日输入/, '环节名称、份额与分项默认隐藏，等待悬停显示');

  const svgs = findAll(panels[0], (n) => n.type === 'svg');
  assert.equal(svgs.length, 1);
  const svg = svgs[0];
  assert.equal(svg.props.role, 'img');
  assert.equal(svg.props.viewBox, '0 0 120 120');
  assert.equal(svg.props.tabIndex, 0, '图表可由键盘聚焦，以浮层查看全量说明');
  assert.match(svg.props['aria-label'], /今日各环节 token 分布环形图/);
  assert.match(svg.props['aria-label'], /存量审查：今日占比 75\.0%，3M tokens \/ 2 次；本月 12M tokens \/ 9 次；今日输入 900k \/ 输出 600k \/ 缓存读 1\.3M \/ 缓存写 200k/);
  assert.match(svg.props['aria-label'], /工具 · memory_search：今日占比 25\.0%，1M tokens \/ 4 次；本月 5M tokens \/ 16 次/);
  assert.match(svg.props['aria-label'], /未调用工具的回复：今日占比 0%，0 tokens \/ 0 次；本月 4M tokens \/ 4 次/);
  assert.doesNotMatch(svg.props['aria-label'], /未调用工具的回复[^；]*今日输入/, '仅本月有的记录不编造今日分项');
  assert.equal(findAll(svg, (n) => hasClass(n, 'tluo-mem-kind-track')).length, 1, '环形图保留底环');
  const slices = findAll(svg, (n) => hasClass(n, 'tluo-mem-kind-slice'));
  assert.equal(slices.length, 2, '仅为今日有正 tokens 的环节绘制扇区');
  assert.equal(slices[0].props['data-kind'], 'scan');
  assert.equal(slices[0].props.pathLength, '100');
  assert.equal(slices[0].props.strokeDasharray, '75 25');
  assert.equal(slices[0].props.strokeDashoffset, 0);
  assert.equal(slices[0].props.transform, 'rotate(-90 60 60)');
  assert.match(slices[0].props.className, /tluo-mem-kind-tone-0/);
  assert.equal(slices[1].props['data-kind'], 'tool:memory_search');
  assert.equal(slices[1].props.strokeDasharray, '25 75');
  assert.equal(slices[1].props.strokeDashoffset, -75);
  assert.match(slices[1].props.className, /tluo-mem-kind-tone-1/);
  assert.equal(nodeText(findAll(panels[0], (n) => hasClass(n, 'tluo-mem-kind-center-value'))[0]), '4M tokens', '环心第一行是今日合计 token');
  assert.equal(nodeText(findAll(panels[0], (n) => hasClass(n, 'tluo-mem-kind-center-label'))[0]), '6 次 · 悬停看明细', '环心第二行是今日调用次数与内联悬停提示');

  // 浮层绝对定位、不占布局；样式表也不再有常驻标注网格。
  assert.match(clientSource, /\.tluo-mem-kind-tooltip \{[^}]*position: absolute;[^}]*pointer-events: none;/);
  assert.match(clientSource, /\.tluo-mem-kind-svg:focus-visible \{[^}]*outline: 2px solid/);
  assert.match(clientSource, /@media \(prefers-reduced-motion: reduce\) \{ \.tluo-mem-kind-slice \{ transition: none; \} \.tluo-mem-kind-tooltip \{ animation: none; \} \}/);
  assert.match(clientSource, /\.tluo-mem-kind-donut \{ position: relative; width: 336px; height: 336px;/, '环形图直径较初版 168px 翻倍');
  assert.match(clientSource, /@media \(max-width: 760px\) \{[\s\S]*?\.tluo-mem-kind-donut \{ width: 312px; height: 312px; \}/, '窄屏环形图直径同步翻倍（156px → 312px）');
  assert.match(clientSource, /\.tluo-mem-kind-center-value \{[^}]*font-size: 32px;[^}]*white-space: nowrap;/);
  assert.match(clientSource, /\.tluo-mem-kind-center-label \{[^}]*font-size: 14px;[^}]*white-space: nowrap;/);
  assert.doesNotMatch(clientSource, /\.tluo-mem-kind-hint\s*\{/, '图下不再另起第三行提示样式');
  assert.doesNotMatch(clientSource, /\.tluo-mem-kind-annotations\s*\{/, '已移除右侧标注网格样式');

  const livePanel = () => findAll(backend.harness.getTree(), (n) => hasClass(n, 'tluo-mem-kind-panel'))[0];
  const liveSlices = () => findAll(livePanel(), (n) => hasClass(n, 'tluo-mem-kind-slice'));
  const liveSvg = () => findAll(livePanel(), (n) => n.type === 'svg')[0];
  const tooltipOf = (panel) => findAll(panel, (n) => n.props && n.props.role === 'tooltip');
  const tipItems = (tip) => findAll(tip, (n) => hasClass(n, 'tluo-mem-kind-tip-item'));

  // 鼠标悬停扇区：只弹出被指环节的说明，含今日份额、今日/本月总量与次数、今日分项。
  liveSlices()[0].props.onMouseEnter();
  await backend.harness.flush();
  let tips = tooltipOf(livePanel());
  assert.equal(tips.length, 1, '悬停第一个扇区后出现数据说明浮层');
  assert.equal(tips[0].props.id, 'tluo-mem-kind-tooltip');
  assert.match(tips[0].props.className, /tluo-mem-kind-tone-0/);
  assert.equal(findAll(tips[0], (n) => hasClass(n, 'tluo-mem-kind-tip-title')).length, 0, '单环节悬停不显示汇总标题');
  let items = tipItems(tips[0]);
  assert.equal(items.length, 1, '悬停时仅说明当前扇区，不恢复常驻列表');
  assert.equal(items[0].props['data-kind'], 'scan');
  assert.equal(nodeText(items[0]), '存量审查75.0%今日 3M tokens / 2 次本月 12M tokens / 9 次今日输入 900k · 输出 600k · 缓存读 1.3M · 缓存写 200k');
  assert.equal(findAll(items[0], (n) => hasClass(n, 'tluo-mem-kind-dot')).length, 1);

  // 移到第二个扇区后说明切换，旧环节数据不再出现在浮层。
  liveSlices()[1].props.onMouseEnter();
  await backend.harness.flush();
  tips = tooltipOf(livePanel());
  assert.equal(tips.length, 1);
  assert.match(tips[0].props.className, /tluo-mem-kind-tone-1/);
  items = tipItems(tips[0]);
  assert.equal(items.length, 1);
  assert.equal(items[0].props['data-kind'], 'tool:memory_search');
  assert.equal(nodeText(items[0]), '工具 · memory_search25.0%今日 1M tokens / 4 次本月 5M tokens / 16 次今日输入 200k · 输出 150k · 缓存读 600k · 缓存写 50k');

  // 鼠标离开扇区即收起，不留占位内容。
  liveSlices()[1].props.onMouseLeave();
  await backend.harness.flush();
  assert.equal(tooltipOf(livePanel()).length, 0, '离开扇区后浮层消失');
  assert.equal(liveSlices().length, 2);

  // 键盘聚焦整图：浮层补全所有环节（包括无今日扇区的月度环节），可从属过滤。
  liveSvg().props.onFocus();
  await backend.harness.flush();
  tips = tooltipOf(livePanel());
  assert.equal(tips.length, 1, '聚焦图表出现完整数据说明');
  assert.equal(nodeText(findAll(tips[0], (n) => hasClass(n, 'tluo-mem-kind-tip-title'))[0]), '今日合计 4M tokens · 6 次');
  items = tipItems(tips[0]);
  assert.deepEqual(items.map((n) => n.props['data-kind']), ['scan', 'tool:memory_search', 'answer', 'context:compact'], '覆盖今日与本月环节并集');
  assert.deepEqual(items.map((n) => (n.props.className.match(/tluo-mem-kind-tone-\d+/) || [''])[0]), ['tluo-mem-kind-tone-0', 'tluo-mem-kind-tone-1', 'tluo-mem-kind-tone-2', 'tluo-mem-kind-tone-3']);
  assert.equal(nodeText(items[0]), '存量审查75.0%今日 3M tokens / 2 次本月 12M tokens / 9 次今日输入 900k · 输出 600k · 缓存读 1.3M · 缓存写 200k');
  assert.equal(nodeText(items[1]), '工具 · memory_search25.0%今日 1M tokens / 4 次本月 5M tokens / 16 次今日输入 200k · 输出 150k · 缓存读 600k · 缓存写 50k');
  assert.equal(nodeText(items[2]), '未调用工具的回复0%今日 0 tokens / 0 次本月 4M tokens / 4 次', '仅本月有记录项显示为 0% 且不编造今日分项');
  assert.doesNotMatch(nodeText(items[2]), /今日输入/);
  assert.equal(findAll(items[2], (n) => hasClass(n, 'tluo-mem-kind-dot')).length, 1, '浮层用色点对应扇区色系');
  assert.equal(nodeText(items[3]), 'context:compact0%今日 0 tokens / 0 次本月 300k tokens / 3 次');
  assert.doesNotMatch(nodeText(items[3]), /今日输入/, '仅有本月分项不冒充今日数据');

  // 失焦收起；再次操作仍可独立响应。
  liveSvg().props.onBlur();
  await backend.harness.flush();
  assert.equal(tooltipOf(livePanel()).length, 0);
  liveSvg().props.onFocus();
  await backend.harness.flush();
  liveSlices()[0].props.onMouseEnter();
  await backend.harness.flush();
  assert.equal(tipItems(tooltipOf(livePanel())[0]).length, 1, '聚焦期间鼠标悬停仍只显示当前环节');
  liveSlices()[0].props.onMouseLeave();
  await backend.harness.flush();
  assert.equal(tipItems(tooltipOf(livePanel())[0]).length, 4, '鼠标移开后恢复聚焦全量说明');
  liveSvg().props.onBlur();
  await backend.harness.flush();

  // 空日汇总：不画扇区、不显示误导游标或本月提示，静默安全渲染；聚焦仍能查到零值记录。
  const emptyBackend = createBackendHarness();
  emptyBackend.state.s2Usage = {
    day: '2026-12-25', month: '2026-12', calls: 0, tokens: 0, byDuty: {},
    byKind: { scan: { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    monthByKind: {},
  };
  emptyBackend.harness.mountView('page');
  await emptyBackend.harness.flush();
  let emptyPanel = findAll(emptyBackend.harness.getTree(), (n) => hasClass(n, 'tluo-mem-kind-panel'))[0];
  assert.ok(emptyPanel, '旧数据只有空日汇总时仍显示图表结构');
  let emptySvg = findAll(emptyPanel, (n) => n.type === 'svg')[0];
  assert.equal(findAll(emptySvg, (n) => hasClass(n, 'tluo-mem-kind-slice')).length, 0, '无有效今日用量时不画误导性扇区');
  assert.match(emptySvg.props['aria-label'], /今日尚无已记账的 tokens/);
  assert.doesNotMatch(emptySvg.props['aria-label'], /本月有记录/);
  assert.equal(nodeText(findAll(emptyPanel, (n) => hasClass(n, 'tluo-mem-kind-center-value'))[0]), '0 tokens');
  assert.equal(nodeText(findAll(emptyPanel, (n) => hasClass(n, 'tluo-mem-kind-center-label'))[0]), '0 次');
  assert.equal(tooltipOf(emptyPanel).length, 0);
  assert.equal(nodeText(emptyPanel), '0 tokens0 次', '没有任何记录时环心只留两行零值');
  emptySvg.props.onFocus();
  await emptyBackend.harness.flush();
  emptyPanel = findAll(emptyBackend.harness.getTree(), (n) => hasClass(n, 'tluo-mem-kind-panel'))[0];
  const emptyTip = tooltipOf(emptyPanel)[0];
  assert.equal(nodeText(findAll(emptyTip, (n) => hasClass(n, 'tluo-mem-kind-tip-title'))[0]), '今日合计 0 tokens · 0 次');
  assert.equal(nodeText(tipItems(emptyTip)[0]), '存量审查0%今日 0 tokens / 0 次本月 0 tokens / 0 次');
  assert.doesNotMatch(nodeText(tipItems(emptyTip)[0]), /今日输入/);

  // 只有本月记录的零今日：保持不画扇区，但给出可发现的聚焦提示和无障碍数据。
  const monthOnly = createBackendHarness();
  monthOnly.state.s2Usage = {
    day: '2026-12-25', month: '2026-12', calls: 0, tokens: 0, byDuty: {},
    byKind: {}, monthByKind: { scan: { calls: 2, tokens: 500000, inputTokens: 300000, outputTokens: 200000 } },
  };
  monthOnly.harness.mountView('page');
  await monthOnly.harness.flush();
  let monthPanel = findAll(monthOnly.harness.getTree(), (n) => hasClass(n, 'tluo-mem-kind-panel'))[0];
  assert.equal(findAll(monthPanel, (n) => hasClass(n, 'tluo-mem-kind-slice')).length, 0);
  assert.equal(nodeText(findAll(monthPanel, (n) => hasClass(n, 'tluo-mem-kind-center-value'))[0]), '0 tokens');
  assert.equal(nodeText(findAll(monthPanel, (n) => hasClass(n, 'tluo-mem-kind-center-label'))[0]), '0 次 · 聚焦看本月', '仅本月有记录时在环心第二行内联提示聚焦');
  const monthSvg = findAll(monthPanel, (n) => n.type === 'svg')[0];
  assert.match(monthSvg.props['aria-label'], /今日尚无已记账的 tokens；本月有记录：存量审查：今日占比 0%，0 tokens \/ 0 次；本月 500k tokens \/ 2 次/);
  monthSvg.props.onFocus();
  await monthOnly.harness.flush();
  monthPanel = findAll(monthOnly.harness.getTree(), (n) => hasClass(n, 'tluo-mem-kind-panel'))[0];
  const monthTip = tooltipOf(monthPanel)[0];
  assert.equal(tipItems(monthTip).length, 1);
  assert.equal(nodeText(tipItems(monthTip)[0]), '存量审查0%今日 0 tokens / 0 次本月 500k tokens / 2 次');
  assert.doesNotMatch(nodeText(tipItems(monthTip)[0]), /今日输入/, '月度分项不冒充今日数据');
});

await ta('记忆详情 owner 操作：认可、标记不可信、调置信度、修订正文/摘要/关键词、冲突提示与确认后永久删除', async () => {
  // 按钮统一使用固定的浅天蓝底和深蓝墨色，不跟随宿主把 primary 染成黑色。
  const rootVars = clientSource.match(/\.tluo-mem \{ ([^\n]+?)font-family:/);
  assert.ok(rootVars, '面板根变量存在');
  for (const expected of ['--tm-btn-bg: #e0f2fe;', '--tm-btn-strong: #bae6fd;', '--tm-btn-hover: #bae6fd;', '--tm-btn-border: #7dd3fc;', '--tm-btn-ink: #0c4a6e;']) {
    assert.ok(rootVars[1].includes(expected), '缺少浅蓝按钮色变量：' + expected);
  }
  assert.match(clientSource, /\.tluo-mem-btn \{[^}]*background: var\(--tm-btn-bg\);[^}]*color: var\(--tm-btn-ink\);/);
  assert.match(clientSource, /\.tluo-mem-btn-primary \{ background: var\(--tm-btn-strong\); color: var\(--tm-btn-ink\);/);
  assert.match(clientSource, /\.tluo-mem-btn-primary:hover:not\(:disabled\) \{ background: #7dd3fc;[^}]*color: #082f49;/);
  assert.match(clientSource, /\.tluo-mem-btn-danger \{ background: var\(--tm-btn-bg\); color: #991b1b;/);
  assert.match(clientSource, /\.tluo-mem-btn-warn \{ background: var\(--tm-btn-bg\); color: #92400e;/);
  assert.match(clientSource, /\.tluo-mem-tab \{ border: 1px solid #bae6fd; background: #eff6ff; color: #075985;/);
  // 总览入口卡片属于内容气泡，沿用主题的底色与语义文字色；浅蓝底只用于操作按钮。
  assert.match(clientSource, /\.tluo-mem-stat-clickable \{ cursor: pointer; text-align: left; \}/);
  assert.doesNotMatch(clientSource, /\.tluo-mem-stat-clickable(?::hover)? \{[^}]*(?:background|border-color|color):/);
  assert.doesNotMatch(clientSource, /\.tluo-mem-stat-clickable[^{]*\.tluo-mem-stat-(?:label|value)/);
  assert.match(clientSource, /\.tluo-mem-stat-info \.tluo-mem-stat-value \{ color: var\(--tm-accent\); \}/);
  assert.match(clientSource, /\.tluo-mem-quick \{[^}]*background: #eff6ff; color: #075985;/);
  assert.match(clientSource, /\.tluo-mem-modal-close \{[^}]*background: var\(--tm-btn-bg\);[^}]*color: var\(--tm-btn-ink\);/);
  assert.match(clientSource, /\.tluo-mem-toast-close \{[^}]*background: var\(--tm-btn-bg\);[^}]*color: var\(--tm-btn-ink\);/);
  assert.match(clientSource, /\.tluo-mem-back-top \{[^}]*background: var\(--tm-btn-bg\);[^}]*color: var\(--tm-btn-ink\);/);
  assert.doesNotMatch(clientSource, /dsw-alias-button-primary-(fill|hover)/, '不再使用宿主的黑色 primary 填充与反转文字变量');
  assert.match(clientSource, /\.tluo-mem-btn:disabled, \.tluo-mem-btn-primary:disabled, \.tluo-mem-btn-danger:disabled, \.tluo-mem-btn-warn:disabled, \.tluo-mem-btn-ghost:disabled \{[^}]*opacity: 1; cursor: not-allowed;/);
  const channel = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => channel(parseInt(hex.slice(i, i + 2), 16)));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  for (const [ink, bg, usage] of [
    ['#0c4a6e', '#e0f2fe', '普通/主要按钮默认态'], ['#0c4a6e', '#bae6fd', '主要按钮/激活页签'],
    ['#082f49', '#7dd3fc', '主要按钮悬停/聚焦态'], ['#075985', '#eff6ff', '普通页签/幽灵按钮'],
    ['#991b1b', '#e0f2fe', '危险按钮默认态'], ['#991b1b', '#bae6fd', '危险按钮悬停态'],
    ['#92400e', '#e0f2fe', '不可信按钮默认态'], ['#92400e', '#bae6fd', '不可信按钮悬停态'],
    ['#475569', '#eff6ff', '禁用按钮文字'],
  ]) {
    assert.ok(contrast(ink, bg) >= 4.5, `${usage} 对比度不足：${ink} on ${bg} = ${contrast(ink, bg).toFixed(2)}`);
  }

  const owner = {
    id: 'm-owner-detail', origin: 'owner', domain: 'project', domainKey: 'D:\\proj',
    content: '人工原文：发布前必须由我本人确认。', summary: '人工摘要：发布前确认', keywords: ['发布', '确认'],
    confidence: 0.72, salience: 0.5, recall: 'unlisted', validity: 'valid', needsReview: true,
    questioned: true, questionedBy: 's2', questionedNote: '旧疑点', questionedAt: NOW - 1000,
    createdAt: NOW - 10000, updatedAt: NOW - 2000, version: 3,
  };
  const derived = {
    id: 'm-derived-detail', origin: 'derived', domain: 'project', domainKey: 'D:\\proj',
    content: '系统提炼：灰度发布。', summary: '系统摘要：灰度发布', keywords: ['部署'],
    confidence: 0.64, salience: 0.4, recall: 'passive', validity: 'valid', needsReview: true,
    questioned: false, createdAt: NOW - 8000, updatedAt: NOW - 3000, version: 2,
  };
  const backend = createBackendHarness();
  backend.state.memoryItems = [owner, derived];
  backend.state.manualItems = [owner];
  backend.harness.mountView('page');
  await backend.harness.flush();
  openTab(backend.harness, '记忆');
  await backend.harness.flush();
  const tree = () => backend.harness.getTree();
  const rows = () => findAll(tree(), (n) => hasClass(n, 'tluo-mem-query-row'));
  const dialog = () => findAll(tree(), (n) => n.type === 'div' && n.props.role === 'dialog')[0];
  const panelOf = (root) => findAll(root, (n) => n.type === 'section' && n.props['aria-label'] === 'owner 记忆审批与修订')[0];
  const control = (type, label) => {
    const found = findAll(dialog(), (n) => n.type === type && n.props['aria-label'] === label);
    assert.equal(found.length, 1, '详情控件应唯一：' + label);
    return found[0];
  };
  const action = (label) => {
    const found = findAll(dialog(), (n) => n.type === 'button' && n.props['aria-label'] === label);
    assert.equal(found.length, 1, '详情按钮应唯一：' + label);
    return found[0];
  };
  const openMemory = (summary) => {
    const row = rows().find((r) => nodeText(r).includes(summary));
    assert.ok(row, '找不到记忆行：' + summary);
    const view = findAll(row, (n) => n.type === 'button' && nodeText(n) === '查看详情');
    assert.equal(view.length, 1);
    view[0].props.onClick();
  };
  const setField = async (type, label, value) => {
    setValue(control(type, label), value);
    await backend.harness.flush();
  };
  const press = async (label) => {
    action(label).props.onClick();
    await backend.harness.flush();
  };
  const errorText = () => nodeText(findAll(dialog(), (n) => hasClass(n, 'tluo-mem-owner-error'))[0] || '');

  // 系统提炼的普通记忆也可由 owner 审批；先验证“标记不可信”及理由、置信度落库。
  openMemory('系统摘要：灰度发布');
  let panel = panelOf(dialog());
  assert.ok(panel, 'derived 记忆详情出现 owner 审批与修订区');
  assert.match(nodeText(panel), /owner 审批与修订/);
  assert.match(nodeText(panel), /系统整理角色仍然不能修改 owner 人工原文/);
  assert.equal(control('textarea', '详情正文').props.value, '系统提炼：灰度发布。');
  assert.equal(control('input', '详情置信度').props.value, '0.64');
  assert.equal(control('input', '详情置信度').props.min, '0');
  assert.equal(control('input', '详情置信度').props.max, '1');
  assert.equal(control('input', '不可信说明').props.maxLength, 300);
  assert.match(action('认可该记忆').props.className, /tluo-mem-btn-primary/);
  assert.match(action('标记不可信').props.className, /tluo-mem-btn-warn/);
  assert.match(action('保存正文修正').props.className, /tluo-mem-btn-primary/);
  assert.match(action('删除该记忆').props.className, /tluo-mem-btn-danger/);
  assert.equal(findAll(panel, (n) => hasClass(n, 'tluo-mem-btn')).length, 4, '认可、不可信、保存、删除四个操作');

  await setField('input', '详情置信度', '0.12');
  await setField('input', '不可信说明', '来源过期，仅作线索');
  await press('标记不可信');
  assert.deepEqual(backend.calls.ownerReview[0], {
    id: 'm-derived-detail', expectVersion: 2, decision: 'untrusted', confidence: 0.12, note: '来源过期，仅作线索',
  });
  const untrusted = backend.state.memoryItems.find((m) => m.id === 'm-derived-detail');
  assert.equal(untrusted.version, 3);
  assert.equal(untrusted.needsReview, false);
  assert.equal(untrusted.questioned, true);
  assert.equal(untrusted.questionedBy, 'owner');
  assert.equal(untrusted.questionedNote, '来源过期，仅作线索');
  assert.equal(untrusted.validity, 'valid', '标记不可信只举旗，不改有效性');
  assert.equal(untrusted.confidence, 0.12);
  let text = nodeText(dialog());
  assert.match(text, /12% · 较低/, '置信度降低后按既有档位展示');
  assert.match(text, /有效性\s*有效/);
  assert.match(text, /待复核\s*否/);
  assert.match(text, /被举旗\s*是 · 来源：owner/);
  assert.match(text, /说明：来源过期，仅作线索/);
  assert.match(text, /版本\s*v3/);
  assert.match(toastText(backend.harness), /已将该记忆标记为不可信/);

  // 陈旧版本：另一处更新已推进到 v4；旧弹窗提交必须被拒绝、提示原因并刷新列表，不能覆盖新摘要。
  backend.state.memoryItems[1] = { ...backend.state.memoryItems[1], version: 4, summary: '并发修订后的摘要', updatedAt: NOW + 9000 };
  await setField('input', '详情置信度', '0.51');
  await press('认可该记忆');
  assert.equal(backend.calls.ownerReview[1].expectVersion, 3);
  assert.match(errorText(), /这条记忆刚被其他操作更新或删除，列表已刷新。请关闭详情后重新打开，再执行操作。/);
  assert.ok(rows().some((r) => nodeText(r).includes('并发修订后的摘要')), '冲突后列表已重新加载到最新版本');
  assert.equal(backend.state.memoryItems[1].version, 4, '旧版提交未被写入');
  assert.equal(backend.state.memoryItems[1].confidence, 0.12);
  findAll(dialog(), (n) => n.type === 'button' && n.props['aria-label'] === '关闭记忆详情')[0].props.onClick();
  await backend.harness.flush();
  assert.equal(dialog(), undefined);
  openMemory('并发修订后的摘要');
  assert.match(nodeText(dialog()), /版本\s*v4/, '重新打开后使用刷新后的版本');
  assert.match(nodeText(dialog()), /被举旗\s*是 · 来源：owner/);

  // 人工记忆：表单校验失败不发 RPC；修正后保存修订，版本推进且原文、摘要、去重关键词、置信度均更新。
  findAll(dialog(), (n) => n.type === 'button' && n.props['aria-label'] === '关闭记忆详情')[0].props.onClick();
  await backend.harness.flush();
  openMemory('人工摘要：发布前确认');
  panel = panelOf(dialog());
  assert.ok(panel);
  assert.equal(control('textarea', '详情正文').props.value, '人工原文：发布前必须由我本人确认。');
  assert.equal(control('input', '详情摘要').props.value, '人工摘要：发布前确认');
  assert.equal(control('input', '详情关键词').props.value, '发布，确认');
  assert.equal(control('input', '详情置信度').props.value, '0.72');
  await setField('input', '详情置信度', '1.2');
  await press('认可该记忆');
  assert.equal(errorText(), '置信度必须是 0 到 1 之间的数字');
  assert.equal(backend.calls.ownerReview.length, 2, '非法置信度不发送审批请求');

  await setField('textarea', '详情正文', '   ');
  await press('保存正文修正');
  assert.equal(errorText(), '正文不能为空');
  assert.equal(backend.calls.ownerEdit.length, 0, '空正文不发送编辑请求');
  assert.equal(backend.state.memoryItems[0].version, 3);

  await setField('textarea', '详情正文', '人工修订后的正文：发布前必须由本人确认。');
  await setField('input', '详情摘要', '修订后的摘要');
  await setField('input', '详情关键词', '发布，确认, 发布 , 灰度\n上线');
  await setField('input', '详情置信度', '0.88');
  await press('保存正文修正');
  assert.deepEqual(backend.calls.ownerEdit[0], {
    id: 'm-owner-detail', expectVersion: 3, content: '人工修订后的正文：发布前必须由本人确认。',
    summary: '修订后的摘要', keywords: ['发布', '确认', '灰度', '上线'], confidence: 0.88,
  });
  const edited = backend.state.memoryItems.find((m) => m.id === 'm-owner-detail');
  assert.equal(edited.version, 4);
  assert.equal(edited.origin, 'owner');
  assert.equal(edited.content, '人工修订后的正文：发布前必须由本人确认。');
  assert.equal(edited.summary, '修订后的摘要');
  assert.deepEqual(edited.keywords, ['发布', '确认', '灰度', '上线']);
  assert.equal(edited.confidence, 0.88);
  text = nodeText(dialog());
  assert.match(text, /人工修订后的正文：发布前必须由本人确认。/);
  assert.match(text, /修订后的摘要/);
  assert.match(text, /88% · 确认正确/);
  assert.match(text, /关键词\s*发布、确认、灰度、上线/);
  assert.match(text, /版本\s*v4/);
  assert.ok(findAll(tree(), (n) => hasClass(n, 'tluo-mem-summary-ellipsis')).map(nodeText).includes('修订后的摘要'), '修订后列表回显新摘要');
  assert.match(toastText(backend.harness), /记忆正文与修订信息已保存/);
  assert.equal(control('input', '详情置信度').props.value, '0.88');
  assert.equal(control('input', '详情关键词').props.value, '发布，确认，灰度，上线');

  // 认可并更新：清待复核和旧举旗，不携带不可信说明；然后再标不可信可按最新版本切回。
  await setField('input', '详情置信度', '0.95');
  await press('认可该记忆');
  assert.deepEqual(backend.calls.ownerReview[2], { id: 'm-owner-detail', expectVersion: 4, decision: 'approve', confidence: 0.95 });
  let ownerNow = backend.state.memoryItems.find((m) => m.id === 'm-owner-detail');
  assert.equal(ownerNow.version, 5);
  assert.equal(ownerNow.confidence, 0.95);
  assert.equal(ownerNow.needsReview, false);
  assert.equal(ownerNow.questioned, false);
  assert.equal(ownerNow.questionedBy, null);
  assert.equal(ownerNow.questionedNote, null);
  text = nodeText(dialog());
  assert.match(text, /95% · 确认正确/);
  assert.match(text, /待复核\s*否/);
  assert.match(text, /被举旗\s*否/);
  assert.match(text, /版本\s*v5/);
  assert.match(toastText(backend.harness), /已认可该记忆并更新置信度/);

  await setField('input', '详情置信度', '0.25');
  await press('标记不可信');
  assert.deepEqual(backend.calls.ownerReview[3], {
    id: 'm-owner-detail', expectVersion: 5, decision: 'untrusted', confidence: 0.25, note: '',
  });
  ownerNow = backend.state.memoryItems.find((m) => m.id === 'm-owner-detail');
  assert.equal(ownerNow.version, 6);
  assert.equal(ownerNow.questioned, true);
  assert.equal(ownerNow.questionedBy, 'owner');
  assert.equal(ownerNow.questionedNote, 'owner 标记该条记忆不可信');
  assert.equal(ownerNow.validity, 'valid');
  text = nodeText(dialog());
  assert.match(text, /25% · 较低/);
  assert.match(text, /说明：owner 标记该条记忆不可信/);
  assert.match(text, /有效性\s*有效/);

  // 删除：取消确认不发请求；确认后只按最新版本物理删除所选记录并清空详情、刷新列表。
  backend.harness.setConfirm(false);
  await press('删除该记忆');
  assert.match(backend.harness.confirmations.at(-1), /永久删除这条人工记忆？/);
  assert.match(backend.harness.confirmations.at(-1), /修订后的摘要/);
  assert.match(backend.harness.confirmations.at(-1), /立即物理删除记忆正文及其关联数据/);
  assert.match(backend.harness.confirmations.at(-1), /无法恢复/);
  assert.equal(backend.calls.ownerDelete.length, 0, '取消确认不会调用删除');
  assert.ok(dialog(), '取消后详情仍打开');
  assert.ok(backend.state.memoryItems.some((m) => m.id === 'm-owner-detail'));

  backend.harness.setConfirm(true);
  await press('删除该记忆');
  assert.deepEqual(backend.calls.ownerDelete[0], { id: 'm-owner-detail', confirm: true, expectVersion: 6 });
  assert.equal(backend.state.memoryItems.some((m) => m.id === 'm-owner-detail'), false);
  assert.equal(backend.state.manualItems.some((m) => m.id === 'm-owner-detail'), false);
  assert.equal(dialog(), undefined, '删除成功后详情自动关闭');
  assert.equal(rows().length, 1);
  assert.deepEqual(findAll(tree(), (n) => hasClass(n, 'tluo-mem-summary-ellipsis')).map(nodeText), ['并发修订后的摘要']);
  assert.match(toastText(backend.harness), /记忆已永久删除/);
});
if (failures.length > 0) {
  console.error('\n' + failures.length + ' UI test(s) failed; ' + passed + ' passed.');
  process.exit(1);
}
console.log('\nUI CLIENT TESTS OK — ' + passed + ' test groups passed.');
