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

function createHarness(fetchImpl, options = {}) {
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

  const storageValues = new Map(Object.entries(options.storage || {}));
  const localStorageStub = {
    getItem(key) { return storageValues.has(String(key)) ? storageValues.get(String(key)) : null; },
    setItem(key, value) { storageValues.set(String(key), String(value)); },
    removeItem(key) { storageValues.delete(String(key)); },
  };
  const windowStub = {
    __ModuleLoader__: { load(def) { loaded = def; } },
    localStorage: localStorageStub,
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
    localStorage: localStorageStub,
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
  if (options.navigator) {
    windowStub.navigator = options.navigator;
    sandbox.navigator = options.navigator;
  }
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
  const selectedPanels = [];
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
  if (options.locale) fakeCtx.locale = options.locale;
  fakeCtx.layout = options.layout || {
    selectPanel(panelId) { selectedPanels.push(panelId); },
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
    storage: localStorageStub, fakeCtx, selectedPanels,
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
    splitProposals: counts.splitProposals || { pending: 0, approved: 0, rejected: 0 },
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
      state: {
        lastFullScanAt: NOW - 10000, lastBacklogScanAt: null, lastIdleScanAt: null, lastCollectError: null,
        ...(counts.usageGuard !== undefined ? { usageGuard: counts.usageGuard } : {}),
      },
      running: counts.running ?? null, snapshot: counts.snapshot ?? null, lastRun: null,
      ...(counts.lastFinishedByRole !== undefined ? { lastFinishedByRole: counts.lastFinishedByRole } : {}),
      ...(counts.usage !== undefined ? { usage: counts.usage } : {}),
      ...(counts.resumeSummary !== undefined ? { resumeSummary: counts.resumeSummary } : {}),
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

function createBackendHarness(options = {}) {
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
    splits: [],
    runs: [{ id: 'run-1', runId: 'r-1', role: 'timer', status: 'completed', startedAt: NOW - 60000, endedAt: NOW - 30000, changes: 2, findings: 1 }],
    log: [{ id: 'del-1', memoryId: 'm-old', mode: 'auto', origin: 'derived', reason: 'retention-old', deletedAt: NOW - 3600000, cleaned: { candidates: 2, feedback: 1 } }],
    preview: { count: 1, ids: ['m-old'], retentionDays: 30 },
    logCount: 1,
    configEditable: true,
    configEditReason: '',
    failRunStart: false,
    failProposalDelete: false,
    usageGuard: null,
    s2Running: false,
    s2Snapshot: {
      idle: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
      timer: { busy: false, queued: 0, runs: 0, taskCount: 0, lastRun: null, lastError: null },
    },
  };
  const calls = {
    manualSave: [], manualDelete: [], pinSet: [], pinRemove: [], proposalApprove: [], proposalReject: [], proposalDelete: [],
    runStart: [], sweep: 0, configSave: [], ownerReview: [], ownerEdit: [], ownerDelete: [], ownerFeedback: [],
    splitApprove: [], splitReject: [], splitDelete: [],
    usageAck: [], runResume: [], runRecheck: [], runAbandon: [],
  };

  function buildDashboard() {
    const proposals = { pending: 0, approved: 0, rejected: 0 };
    for (const p of state.proposals) proposals[p.status] += 1;
    const finishedByRole = state.lastFinishedByRole !== undefined ? state.lastFinishedByRole : terminalByRole(state.runs);
    return makeDashboard(state.config, {
      proposals, ownerTotal: state.manualItems.length, pinsTotal: state.pins.length,
      splitProposals: {
        pending: state.splits.filter((p) => p.status === 'pending').length,
        approved: state.splits.filter((p) => p.status === 'approved').length,
        rejected: state.splits.filter((p) => p.status === 'rejected').length,
      },
      preview: state.preview, logCount: state.logCount, runs: state.runs,
      lastFinishedByRole: finishedByRole,
      configEditable: state.configEditable, configEditReason: state.configEditReason,
      running: state.s2Running, snapshot: state.s2Snapshot,
      ...(state.s2Usage !== undefined ? { usage: state.s2Usage } : {}),
      ...(state.usageGuard ? { usageGuard: state.usageGuard } : {}),
      resumeSummary: (() => {
        const out = { interrupted: 0, resumable: 0, canResume: 0, guardBlocked: 0, needsReview: 0, reviewable: 0 };
        for (const r of state.runs || []) {
          if (!r || r.status !== 'interrupted') continue;
          out.interrupted += 1;
          if (r.resumable) out.resumable += 1;
          if (r.canResume) out.canResume += 1;
          if (r.guardBlocked || (r.resume && r.resume.blockedBy === 'usage-guard')) out.guardBlocked += 1;
          if (r.reviewable || (r.resume && r.resume.blockedBy === 'needs-review')) { out.needsReview += 1; out.reviewable += 1; }
        }
        return out;
      })(),
    });
  }
  const handlers = {
    dashboard: () => buildDashboard(),
    'ui.entryState': () => ({
      sidebarEntry: state.config.uiSidebarEntry !== false,
      settingsEntry: state.config.uiSettingsEntry === true,
    }),
    'approvalNotices.list': () => {
      const pending = [];
      for (const p of state.proposals) {
        if (p.status === 'pending') pending.push({ key: 'merge:' + p.id, kind: 'merge', id: p.id, createdAt: p.createdAt ?? null });
      }
      for (const p of state.splits) {
        if (p.status === 'pending') pending.push({ key: 'split:' + p.id, kind: 'split', id: p.id, createdAt: p.createdAt ?? null });
      }
      pending.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      return { enabled: state.config.uiApprovalNotify !== false, total: pending.length, pending };
    },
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
    'memory.owner.feedback': (p) => {
      calls.ownerFeedback.push(p);
      const list = state.memoryItems || state.manualItems;
      const memory = list.find((m) => m.id === p.id);
      if (!memory) throw new Error('memory not found: ' + p.id);
      if (p.rating !== 'useful' && p.rating !== 'unhelpful') throw new Error('rating must be useful or unhelpful');
      const unchanged = !!memory.ownerFeedback && memory.ownerFeedback.rating === p.rating;
      if (!unchanged) memory.ownerFeedback = { rating: p.rating, updatedAt: NOW + 7000 };
      return { id: p.id, rating: p.rating, ownerFeedback: { ...memory.ownerFeedback }, updated: !unchanged, unchanged };
    },
    'splitProposals.list': () => state.splits.map((p) => ({ ...p, parts: (p.parts || []).map((x) => ({ ...x })) })),
    'splitProposals.approve': (p) => {
      calls.splitApprove.push(p);
      const proposal = state.splits.find((x) => x.id === p.id);
      if (!proposal) throw new Error('split proposal not found: ' + p.id);
      if (proposal.status !== 'pending' || !proposal.applicable) throw new Error('split proposal is not applicable');
      proposal.status = 'approved';
      proposal.decidedAt = NOW + 8000;
      proposal.decidedBy = 'owner';
      return { sourceId: proposal.sourceId, created: ['split-new-a', 'split-new-b'], origin: 'owner', proposal: { ...proposal } };
    },
    'splitProposals.reject': (p) => {
      calls.splitReject.push(p);
      const proposal = state.splits.find((x) => x.id === p.id);
      if (!proposal) throw new Error('split proposal not found: ' + p.id);
      if (proposal.status !== 'pending') throw new Error('split proposal is not pending');
      proposal.status = 'rejected';
      proposal.decidedAt = NOW + 8100;
      proposal.decidedBy = 'owner';
      return { ...proposal };
    },
    'splitProposals.delete': (p) => {
      calls.splitDelete.push(p);
      const proposal = state.splits.find((x) => x.id === p.id);
      if (!proposal) throw new Error('split proposal not found: ' + p.id);
      if (proposal.status === 'pending') throw new Error('pending split proposal must be decided before removal');
      state.splits = state.splits.filter((x) => x.id !== p.id);
      return { id: p.id, removed: true };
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
    'usage.ack': () => {
      calls.usageAck.push({ at: NOW });
      if (!state.usageGuard || !state.usageGuard.paused) throw new Error('usage guard is not active');
      state.usageGuard = { ...state.usageGuard, paused: false, acknowledgedAt: NOW };
      // 与真实 publicRun 一致：确认后护栏阻断消失，可续的记录立刻变为可继续；needs-review 不受影响。
      for (const r of state.runs) {
        if (!r || r.status !== 'interrupted' || !r.resume || r.resume.blockedBy !== 'usage-guard') continue;
        r.resume = { ...r.resume, blockedBy: null };
        r.guardBlocked = false;
        r.canResume = r.resumable === true && !r.reviewable;
      }
      return { acknowledgedAt: NOW, guard: state.usageGuard };
    },
    'run.resume': (p) => {
      calls.runResume.push({ runId: p.runId });
      const run = (state.runs || []).find((r) => r && r.id === p.runId);
      if (!run) return { accepted: false, status: 'rejected', reason: 'not-found', detail: null, attempt: null };
      if (state.resumeReject) return { accepted: false, status: 'rejected', reason: state.resumeReject, detail: state.resumeDetail || null, attempt: null };
      if (run.status !== 'interrupted' || run.canResume !== true) {
        const reason = state.usageGuard && state.usageGuard.paused && run.resume && run.resume.blockedBy === 'usage-guard'
          ? 'usage-guard'
          : run.reviewable ? 'needs-review' : 'not-resumable';
        return { accepted: false, status: 'rejected', reason, detail: null, attempt: null };
      }
      const attempt = (run.resume && Number(run.resume.attempts) > 0 ? Number(run.resume.attempts) : 1) + 1;
      // 服务端只负责排队：这里用 running 表示“已受理、正在进行”，不假定已完成。
      run.status = 'running';
      run.startedAt = NOW;
      run.endedAt = null;
      run.resumable = false;
      run.canResume = false;
      run.abandonable = false;
      run.reviewable = false;
      run.recheckAvailable = false;
      run.resume = { ...(run.resume || {}), attempts: attempt, blockedBy: null };
      return { accepted: true, status: 'queued', reason: null, detail: 'queued', attempt };
    },
    'run.recheck': (p) => {
      calls.runRecheck.push({ runId: p.runId });
      const run = (state.runs || []).find((r) => r && r.id === p.runId);
      if (!run) return { accepted: false, status: 'rejected', reason: 'not-found', detail: null, review: null };
      if (run.status !== 'interrupted') return { accepted: false, status: 'rejected', reason: 'not-interrupted', detail: null, review: null };
      const remaining = Math.max(0, Number(state.recheckRemaining) || 0);
      if (remaining > 0) {
        const pending = Array.isArray(run.resume && run.resume.pendingIntents)
          ? run.resume.pendingIntents.slice(0, remaining)
          : [];
        if (run.resume) run.resume = { ...run.resume, pendingIntents: pending, reviewCount: Math.max(remaining, pending.length) };
        return { accepted: true, status: 'reviewed', reason: null, detail: null, review: { remaining, unknown: pending } };
      }
      run.reviewable = false;
      run.recheckAvailable = false;
      run.reviewBlocked = false;
      if (run.resume) {
        run.resume = {
          ...run.resume,
          blockedBy: run.resume.blockedBy === 'needs-review' ? null : run.resume.blockedBy,
          pendingIntents: [],
          reviewCount: 0,
        };
      }
      run.resumable = run.resume && run.resume.blockedBy !== 'needs-review';
      run.canResume = run.resumable === true && !(state.usageGuard && state.usageGuard.paused);
      return { accepted: true, status: 'reviewed', reason: null, detail: null, review: { remaining: 0, unknown: [] } };
    },
    'run.abandon': (p) => {
      calls.runAbandon.push({ runId: p.runId });
      const run = (state.runs || []).find((r) => r && r.id === p.runId);
      if (!run) return { accepted: false, status: 'rejected', reason: 'not-found', detail: null };
      if (run.status !== 'interrupted') return { accepted: false, status: 'rejected', reason: 'not-interrupted', detail: null };
      run.status = 'failed';
      run.endedAt = NOW;
      run.detail = 'abandoned by owner';
      run.resumable = false;
      run.canResume = false;
      run.abandonable = false;
      run.reviewable = false;
      run.recheckAvailable = false;
      run.reviewBlocked = false;
      run.guardBlocked = false;
      if (run.resume) run.resume = { ...run.resume, blockedBy: null, stopReason: 'abandoned' };
      return { accepted: true, status: 'failed', reason: null, detail: null };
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
  }, options);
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
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'));

  const harness = createHarness(async () => { throw new Error('summary view must not call fetch'); });
  assert.equal(harness.loaded.id, 'dsh-tluo-memory');
  assert.deepEqual([...harness.exports.inject], ['slots', 'locale', 'layout']);
  assert.equal(harness.styleElements.length, 1);
  assert.equal(harness.styleElements[0].id, 'tluo-mem-settings-style');
  assert.match(harness.styleElements[0].textContent, /\.tluo-mem-config-bar/);
  assert.match(harness.styleElements[0].textContent, /--dsw-alias-label-primary/);
  assert.match(harness.styleElements[0].textContent, /\.tluo-mem-page \{[^}]*overflow-y: auto/, '侧栏主面板容器必须自己纵向滚动');
  assert.deepEqual(harness.slotCalls, [
    ['inject', 'plugins.row.config'],
    ['inject', 'main'],
    ['inject', 'sidebar.panellist'],
    ['inject', 'shell.overlay'],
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
  const overlayEntry = harness.registered.find((e) => e.meta.name === 'shell.overlay');
  assert.ok(overlayEntry, 'DSH 内审批轻提示必须注册到全局浮层');
  assert.equal(overlayEntry.meta.id, 'tluo-memory.approval-notices');
  assert.equal(overlayEntry.meta.order, 40);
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
    'shell.overlay:tluo-memory.approval-notices',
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
    'shell.overlay:tluo-memory.approval-notices',
  ]);
  const settings = harness.registered.find((e) => e.meta.name === 'settings.section');
  assert.equal(settings.meta.order, 40);
  assert.equal(settings.meta.label(), '长期记忆');

  // 两个都开：三个入口并存。
  flags.sidebarEntry = true;
  flags.settingsEntry = true;
  poll.fn();
  await harness.flush();
  assert.equal(names().length, 5);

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
  assert.deepEqual(names(), ['plugins.row.config:dsh-tluo-memory#tluo-memory', 'shell.overlay:tluo-memory.approval-notices']);

  // 重新开启，确认动态注册可用；随后模拟插件卸载，所有新增入口、样式与轮询定时器都应清理。
  flags.sidebarEntry = true;
  flags.settingsEntry = true;
  poll.fn();
  await harness.flush();
  assert.equal(names().length, 5);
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
  assert.deepEqual(tabs.map((t) => nodeText(t).replace(/\d+$/, '')), ['总览', '记忆', '置顶', '申请审批', '反馈观察', '整理运行', '遗忘清理', '运行配置']);
  assert.match(nodeText(tree), /有 1 条申请等待你审批（合并 1 条 · 拆分 0 条）/);
  assert.match(nodeText(tree), /查看申请/);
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
  openTab(harness, '申请审批');
  await harness.flush();
  tree = harness.getTree();
  assert.equal(requestsOf(harness, 'proposals.list').length, 1);
  assert.match(nodeText(tree), /人工记忆的合并与拆分，由你决定/);
  assert.match(nodeText(tree), /合并 · 2/);
  assert.match(nodeText(tree), /拆分 · 0/);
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
  openTab(harness, '申请审批');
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

await ta('设置面板配置编辑：58 个可见控件/62 个配置键全部管理、校验、风险确认、保存等待宿主重启、刷新恢复一致', async () => {
  const { harness, state, calls } = createBackendHarness();
  harness.mountView('page');
  await harness.flush();
  openTab(harness, '运行配置');
  await harness.flush();
  let tree = harness.getTree();
  assert.match(nodeText(tree), /运行配置（可编辑）· 共 58 项，8 组统一管理/);
  assert.match(nodeText(tree), /经济/);
  assert.match(nodeText(tree), /默认/);
  assert.match(nodeText(tree), /增强/);
  assert.match(nodeText(tree), /常驻块预算/);
  assert.match(nodeText(tree), /10,000 tokens/);
  assert.match(nodeText(tree), /当前草稿与生效配置一致/);
  assert.match(nodeText(tree), /模型路由（DSH 模型目录）/);
  assert.match(nodeText(tree), /DSH llm 目录只提供对话模型；本插件当前不使用向量模型或向量检索/);

  const controls = findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type) && n.props.className !== 'tluo-mem-lang-select');
  const visibleConfigFields = CONFIG_FIELDS.filter((f) => f.control !== 'hidden' && f.hidden !== true);
  assert.equal(controls.length, visibleConfigFields.length, 'every visible config field should have exactly one control');
  assert.equal(controls.length, visibleConfigFields.length);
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
  assert.equal(findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type) && n.props.className !== 'tluo-mem-lang-select').length, CONFIG_FIELDS.length);
  down.handlers['models.list'] = backend.handlers['models.list'];
  clickButton(down.harness, '刷新模型目录', { exact: true });
  await down.harness.flush();
  tree = down.harness.getTree();
  assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-mem-model-manual')).length, 0);
  assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-mem-model-select')).length, 4);
  assert.equal(findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type) && n.props.className !== 'tluo-mem-lang-select').length, CONFIG_FIELDS.filter((f) => f.control !== 'hidden' && f.hidden !== true).length);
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
  const roControls = findAll(tree, (n) => ['input', 'select', 'textarea'].includes(n.type) && n.props.className !== 'tluo-mem-lang-select');
  assert.equal(roControls.length, CONFIG_FIELDS.filter((f) => f.control !== 'hidden' && f.hidden !== true).length);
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
  for (const label of ['记忆总数', '候选总数', '待审候选', '人工记忆', '置顶提示', '待审批申请', '可自动清理', '待处理举旗/复核']) {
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
  assert.deepEqual(findAll(tree(), (n) => hasClass(n, 'tluo-mem-tab')).map((n) => nodeText(n).replace(/\d+$/, '')), ['总览', '记忆', '置顶', '申请审批', '反馈观察', '整理运行', '遗忘清理', '运行配置']);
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

  for (const [label, expectedTab] of [['候选总数', '整理运行'], ['待审候选', '整理运行'], ['待审批申请', '申请审批']]) {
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
  assert.equal(findAll(panel, (n) => hasClass(n, 'tluo-mem-btn')).length, 6, '有用、没用、认可、不可信、保存、删除六个操作');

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
await ta('A1 owner 有用/没用反馈：详情内两态标记、可改评、不删除且不推进记忆版本', async () => {
  const backend = createBackendHarness();
  const owner = {
    id: 'm-owner-rate', origin: 'owner', domain: 'project', domainKey: 'D:\\proj',
    content: '人工原文：只做必要修改。', summary: '反馈测试：人工发布规则', keywords: ['发布'],
    confidence: 0.8, salience: 0.5, recall: 'unlisted', validity: 'valid',
    createdAt: NOW - 10000, updatedAt: NOW - 1000, version: 5, ownerFeedback: null,
  };
  const derived = {
    id: 'm-derived-rate', origin: 'derived', domain: 'project', domainKey: 'D:\\proj',
    content: '系统提炼：先写测试。', summary: '反馈测试：系统提炼', keywords: ['测试'], confidence: 0.7,
    salience: 0.4, recall: 'unlisted', validity: 'valid', createdAt: NOW - 9000, updatedAt: NOW - 9000, version: 2,
  };
  backend.state.memoryItems = [owner, derived];
  backend.state.manualItems = [owner];
  backend.state.proposals = [];
  backend.harness.mountView('panel');
  await backend.harness.flush();
  openTab(backend.harness, '记忆');
  await backend.harness.flush();
  const tree = () => backend.harness.getTree();
  const dialog = () => findAll(tree(), (n) => n.type === 'div' && n.props.role === 'dialog')[0];
  const openMemory = (summary) => {
    const row = findAll(tree(), (n) => hasClass(n, 'tluo-mem-query-row')).find((r) => nodeText(r).includes(summary));
    assert.ok(row, '找不到记忆行：' + summary);
    const view = findAll(row, (n) => n.type === 'button' && nodeText(n) === '查看详情');
    assert.equal(view.length, 1);
    view[0].props.onClick();
  };
  const feedbackButton = (label) => {
    const found = findAll(dialog(), (n) => n.type === 'button' && n.props['aria-label'] === label);
    assert.equal(found.length, 1, '反馈按钮应唯一：' + label);
    return found[0];
  };
  const feedbackText = () => nodeText(findAll(dialog(), (n) => hasClass(n, 'tluo-mem-owner-feedback'))[0]);

  openMemory('反馈测试：人工发布规则');
  await backend.harness.flush();
  assert.ok(dialog(), '详情已打开');
  assert.equal(feedbackButton('有用').props['aria-pressed'], 'false');
  assert.equal(feedbackButton('没用').props['aria-pressed'], 'false');
  assert.match(feedbackText(), /这条记忆对你有帮助吗/);
  assert.match(feedbackText(), /不会删除或自动修改记忆/);
  const before = { content: owner.content, version: owner.version };

  feedbackButton('有用').props.onClick();
  await backend.harness.flush();
  assert.deepEqual(backend.calls.ownerFeedback[0], { id: 'm-owner-rate', rating: 'useful' });
  assert.equal(backend.state.memoryItems[0].ownerFeedback.rating, 'useful');
  assert.equal(feedbackButton('有用').props['aria-pressed'], 'true');
  assert.equal(feedbackButton('没用').props['aria-pressed'], 'false');
  assert.match(feedbackText(), /你标记为：有用。这不是删除，可随时改评。/);
  assert.match(feedbackText(), /✓ 有用/);
  assert.match(toastText(backend.harness), /已标记为有用。/);
  assert.equal(backend.state.memoryItems.length, 2);
  assert.equal(backend.state.memoryItems[0].content, before.content);
  assert.equal(backend.state.memoryItems[0].version, before.version, '有用反馈不推进内容版本');
  assert.ok(dialog(), '标记后详情保持打开，可立即改评');

  feedbackButton('没用').props.onClick();
  await backend.harness.flush();
  assert.deepEqual(backend.calls.ownerFeedback[1], { id: 'm-owner-rate', rating: 'unhelpful' });
  assert.equal(backend.state.memoryItems[0].ownerFeedback.rating, 'unhelpful');
  assert.equal(feedbackButton('有用').props['aria-pressed'], 'false');
  assert.equal(feedbackButton('没用').props['aria-pressed'], 'true');
  assert.match(feedbackText(), /你标记为：没用。这不是删除，可随时改评。/);
  assert.match(feedbackText(), /✓ 没用/);
  assert.match(toastText(backend.harness), /已标记为没用。这不等于删除。/);
  assert.equal(backend.state.memoryItems.length, 2, '没用标记不删除记忆');
  assert.equal(backend.state.memoryItems[0].content, before.content);
  assert.equal(backend.state.memoryItems[0].version, before.version, '没用反馈也不推进内容版本');
  assert.equal(backend.state.memoryItems[1].ownerFeedback, undefined, '反馈只落在我点开的记忆上');

  feedbackButton('没用').props.onClick();
  await backend.harness.flush();
  assert.deepEqual(backend.calls.ownerFeedback[2], { id: 'm-owner-rate', rating: 'unhelpful' });
  assert.equal(backend.state.memoryItems[0].version, before.version, '重复标记同一态保持幂等，不触发版本冲突');
  assert.ok(dialog(), '重复标记成功');
});

await ta('拆分申请：原条目与各拆分稿可见、过期申请禁批、批准/驳回/删历史均需确认并刷新', async () => {
  const source = {
    id: 'm-owner-split', origin: 'owner', domain: 'project', domainKey: 'D:\\proj',
    content: '先发版再写总结；周报固定在周五发送。', summary: '发版顺序与周报时间', keywords: ['发版', '周报'],
    confidence: 0.8, salience: 0.5, recall: 'unlisted', validity: 'valid',
    createdAt: NOW - 30000, updatedAt: NOW - 2000, version: 4,
  };
  const parts = [
    { content: '先发版再写总结。', summary: '发版顺序', domain: 'project', domainKey: 'D:\\proj' },
    { content: '周报固定在周五发送。', summary: '周报时间', domain: 'project', domainKey: 'D:\\proj' },
  ];
  const pending = {
    id: 'sp-1', sourceId: source.id, sourceVersion: 4, parts, requestedBy: 's2-split',
    reason: '一条人工记忆包含两件独立的事', status: 'pending', createdAt: NOW - 1000,
    applicable: true, source,
  };
  const stale = {
    id: 'sp-2', sourceId: source.id, sourceVersion: 2, parts: [{ content: '旧拆分稿', summary: '旧稿' }],
    requestedBy: 's2-split', reason: '基于旧版本提出', status: 'pending', createdAt: NOW - 2000,
    applicable: false, staleReason: '原记忆在申请后发生了变化，请重新申请。', source,
  };
  const old = {
    id: 'sp-0', sourceId: 'm-owner-old', sourceVersion: 1, parts: [{ content: '历史拆出内容', summary: '历史拆出' }],
    requestedBy: 's2-split', reason: '历史申请', status: 'approved', createdAt: NOW - 50000,
    decidedAt: NOW - 40000, decidedBy: 'owner', decideNote: '已人工确认拆分', systemDecided: true,
    applicable: false, source: { id: 'm-owner-old', origin: 'owner', content: '历史原文', summary: '历史原文', version: 1 },
  };
  const backend = createBackendHarness();
  const { harness, state, calls } = backend;
  state.memoryItems = [source];
  state.manualItems = [source];
  state.proposals = [];
  state.splits = [pending, stale, old];
  harness.mountView('panel');
  await harness.flush();
  const tree = () => harness.getTree();
  const tab = (label) => findAll(tree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-tab') && nodeText(n).startsWith(label));
  assert.equal(tab('申请审批')[0].children.some((c) => typeof c !== 'string' && hasClass(c, 'tluo-mem-tab-badge') && nodeText(c) === '2'), true, '申请审批页签显示两份待审批');

  openTab(harness, '申请审批');
  await harness.flush();
  assert.ok(harness.requests.some((r) => r.action === 'splitProposals.list'), '打开页签读取申请列表');
  assert.ok(harness.requests.some((r) => r.action === 'proposals.list'), '统一审批页同时读取合并申请列表');
  assert.match(nodeText(tree()), /人工记忆的合并与拆分，由你决定/);
  assert.match(nodeText(tree()), /原记忆（版本 4）/);
  assert.match(nodeText(tree()), /批准后拆成 2 条/);
  assert.match(nodeText(tree()), /先发版再写总结。/);
  assert.match(nodeText(tree()), /周报固定在周五发送。/);
  assert.match(nodeText(tree()), /原记忆在申请后发生了变化，请重新申请。/);
  assert.match(nodeText(tree()), /已人工确认拆分/);
  const buttons = (label) => findAll(tree(), (n) => n.type === 'button' && nodeText(n) === label);
  assert.equal(buttons('批准并拆分').length, 2, '两份待审批各有一个批准按钮');
  assert.notEqual(buttons('批准并拆分')[0].props.disabled, true, '仍适用的申请可批准');
  assert.equal(buttons('批准并拆分')[1].props.disabled, true, '过期申请禁止批准');
  assert.equal(buttons('驳回').length, 2);
  assert.equal(buttons('删除记录').length, 1, '历史决定可移除记录');

  harness.setConfirm(false);
  buttons('批准并拆分')[0].props.onClick();
  await harness.flush();
  assert.equal(calls.splitApprove.length, 0, '取消确认不会批准或改写记忆');
  assert.equal(state.splits[0].status, 'pending');
  assert.equal(source.version, 4);

  harness.setConfirm(true);
  buttons('批准并拆分')[0].props.onClick();
  await harness.flush();
  assert.deepEqual(calls.splitApprove, [{ id: 'sp-1' }]);
  assert.equal(state.splits.find((p) => p.id === 'sp-1').status, 'approved');
  assert.equal(source.content, '先发版再写总结；周报固定在周五发送。', '批准拆分不改写原记忆正文');
  assert.equal(source.version, 4);
  assert.ok(state.manualItems.some((m) => m.id === source.id), '原人工条目保留为拆分记录');
  assert.match(toastText(harness), /拆分已批准，已生成 2 条记忆。/);
  assert.match(harness.confirmations.at(-1), /批准后将原记忆拆成 2 条独立记忆/);
  assert.match(harness.confirmations.at(-1), /此操作不会删除原文，但会改变召回内容/);
  assert.equal(tab('申请审批')[0].children.some((c) => typeof c !== 'string' && hasClass(c, 'tluo-mem-tab-badge') && nodeText(c) === '1'), true, '批准后待审批徽标减一');
  assert.equal(buttons('批准并拆分').length, 1, '只剩过期申请仍待决定');

  harness.setConfirm(false);
  buttons('驳回')[0].props.onClick();
  await harness.flush();
  assert.equal(calls.splitReject.length, 0, '取消确认不会驳回');
  assert.equal(state.splits.find((p) => p.id === 'sp-2').status, 'pending');
  harness.setConfirm(true);
  buttons('驳回')[0].props.onClick();
  await harness.flush();
  assert.deepEqual(calls.splitReject, [{ id: 'sp-2' }]);
  assert.equal(state.splits.find((p) => p.id === 'sp-2').status, 'rejected');
  assert.match(harness.confirmations.at(-1), /驳回这条拆分申请？原记忆不会改变。/);
  assert.match(toastText(harness), /拆分申请已驳回。/);
  assert.equal(buttons('批准并拆分').length, 0);
  assert.equal(tab('申请审批')[0].children.some((c) => typeof c !== 'string' && hasClass(c, 'tluo-mem-tab-badge')), false, '全部决定后不再显示待审批徽标');

  assert.equal(buttons('删除记录').length, 3, '两条已决定的新记录与原有历史都可单独移除');
  harness.setConfirm(false);
  buttons('删除记录')[0].props.onClick();
  await harness.flush();
  assert.equal(calls.splitDelete.length, 0, '取消确认不会删历史');
  assert.equal(state.splits.length, 3);
  harness.setConfirm(true);
  buttons('删除记录')[0].props.onClick();
  await harness.flush();
  assert.deepEqual(calls.splitDelete, [{ id: 'sp-2' }], '统一历史按最近决定时间排序，先删最近驳回的记录');
  assert.equal(state.splits.some((p) => p.id === 'sp-2'), false);
  assert.equal(source.version, 4, '删除申请记录不改动原记忆或人工条目');
  assert.equal(state.manualItems.some((m) => m.id === source.id), true);
  assert.match(harness.confirmations.at(-1), /不会恢复或删除原记忆/);
});

await ta('面板语言：跟随宿主 locale，缺失或不支持时随系统，可手动覆盖且不改宿主全局语言', async () => {
  let active = 'en-US';
  const localeListeners = [];
  const setLocaleCalls = [];
  const hostLocale = {
    getLocale: () => active,
    getSnapshot: () => ({ active, locales: ['zh-CN', 'en-US'], revision: 1 }),
    subscribe(fn) { localeListeners.push(fn); return () => {}; },
    setLocale(id) { setLocaleCalls.push(id); active = id; },
  };
  const backend = createBackendHarness({ locale: hostLocale, navigator: { language: 'zh-CN', languages: ['zh-CN'] } });
  const { harness, state } = backend;
  state.proposals = [];
  harness.mountView('panel');
  await harness.flush();
  const tree = () => harness.getTree();
  const title = () => nodeText(findAll(tree(), (n) => n.type === 'h3' && hasClass(n, 'tluo-mem-title'))[0]);
  const tabs = () => findAll(tree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-tab')).map(nodeText);
  const entryLabels = () => harness.registered.filter((e) => e.meta && typeof e.meta.label === 'function').map((e) => e.meta.label());
  const languageSelect = () => findAll(tree(), (n) => n.type === 'select' && hasClass(n, 'tluo-mem-lang-select'))[0];
  assert.equal(title(), 'Long-term memory · Manual & tidying', '宿主英文优先于中文系统语言');
  assert.deepEqual(tabs(), ['Overview', 'Memories', 'Pinned notes', 'Approval requests', 'Feedback & observations', 'Tidying runs', 'Forgetting & cleanup', 'Runtime settings']);
  assert.deepEqual(entryLabels(), ['Long-term memory']);
  assert.equal(findAll(tree(), (n) => hasClass(n, 'tluo-mem-lang-label'))[0] && nodeText(findAll(tree(), (n) => hasClass(n, 'tluo-mem-lang-label'))[0]), 'Panel language');
  active = 'zh-CN';
  for (const fn of [...localeListeners]) fn({ active, locales: ['zh-CN', 'en-US'], revision: 2 });
  await harness.flush();
  assert.equal(title(), '长期记忆 · 人工与整理', '宿主切换中文后整页即时重绘');
  assert.deepEqual(tabs(), ['总览', '记忆', '置顶', '申请审批', '反馈观察', '整理运行', '遗忘清理', '运行配置']);
  assert.deepEqual(entryLabels(), ['长期记忆'], '侧栏标签函数返回中文');

  active = 'en-US';
  for (const fn of [...localeListeners]) fn({ active, locales: ['zh-CN', 'en-US'], revision: 3 });
  await harness.flush();
  setValue(languageSelect(), 'zh');
  await harness.flush();
  assert.equal(harness.storage.getItem('tluo-memory.ui-language'), 'zh');
  assert.equal(title(), '长期记忆 · 人工与整理', '手动选择中文覆盖宿主英文');
  assert.deepEqual(entryLabels(), ['长期记忆']);
  assert.deepEqual(setLocaleCalls, [], '面板只改自己的偏好，不调用宿主 setLocale');

  active = 'en-GB';
  for (const fn of [...localeListeners]) fn({ active, locales: ['zh-CN', 'en-US'], revision: 4 });
  await harness.flush();
  assert.equal(title(), '长期记忆 · 人工与整理', '手动选项优先于后来变化的宿主语言');
  setValue(languageSelect(), 'auto');
  await harness.flush();
  assert.equal(harness.storage.getItem('tluo-memory.ui-language'), 'auto');
  assert.equal(title(), 'Long-term memory · Manual & tidying', '恢复自动后重新跟随当前宿主');
  assert.deepEqual(entryLabels(), ['Long-term memory']);
  assert.deepEqual(setLocaleCalls, []);

  // 兜底摘要也可独立挂载，必须同样响应宿主语言切换。
  harness.mountView('summary');
  await harness.flush();
  assert.match(nodeText(tree()), /Long-term memory · Manual & tidying/);
  active = 'zh-CN';
  for (const fn of [...localeListeners]) fn({ active, locales: ['zh-CN', 'en-US'], revision: 5 });
  await harness.flush();
  assert.match(nodeText(tree()), /长期记忆 · 人工与整理/);
  assert.match(nodeText(tree()), /管理人工记忆与置顶/);
  harness.dispose();

  const systemBackend = createBackendHarness({
    locale: { getLocale: () => 'fr-FR' },
    navigator: { language: 'en-US', languages: ['en-US'] },
  });
  systemBackend.harness.mountView('panel');
  await systemBackend.harness.flush();
  assert.equal(nodeText(findAll(systemBackend.harness.getTree(), (n) => n.type === 'h3' && hasClass(n, 'tluo-mem-title'))[0]), 'Long-term memory · Manual & tidying', '宿主语言暂不支持时退到英文系统语言');
  systemBackend.harness.dispose();
});

await ta('英文动态路径：花费护栏、加载错误、确认句、合并/拆分审批、owner 反馈与手动整理不残留中文', async () => {
  const backend = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  const { harness, state, calls, handlers } = backend;
  const baseDashboard = handlers.dashboard;
  let failDashboard = false;
  handlers.dashboard = () => {
    if (failDashboard) throw new Error('dashboard offline');
    const data = baseDashboard();
    data.s2.state.usageGuard = {
      paused: true, code: 'usage-deviation', scope: 'day',
      reason: '中文原因不应出现在英文界面', actualUnits: 490000, plannedUnits: 100000,
      ratio: 4.9, actualTokens: 300000, at: NOW - 60000,
    };
    return data;
  };
  harness.mountView('panel');
  await harness.flush();
  const tree = () => harness.getTree();

  // 花费暂停横幅：数字与说明按结构化字段生成英文，不把中文 reason 直接漏给英文用户。
  const guardBanner = () => findAll(tree(), (n) => hasClass(n, 'tluo-mem-banner') && n.props.role === 'alert')[0];
  assert.ok(guardBanner(), '暂停花费时需要醒目的顶部提示');
  assert.match(nodeText(guardBanner()), /Memory calls paused: usage well above forecast/);
  assert.match(nodeText(guardBanner()), /today’s equivalent memory-model usage is well above the forecast:/);
  assert.match(nodeText(guardBanner()), /\(4\.9×\)/);
  assert.match(nodeText(guardBanner()), /not your provider’s actual bill/);
  assert.equal(/[\u3400-\u9fff]/.test(nodeText(guardBanner())), false, '英文暂停横幅应完全英文，不泄漏中文 reason');

  // 恢复失败、刷新失败都是动态错误前缀，不能被静态子文本翻译机制偶然覆盖。
  handlers['usage.ack'] = () => { throw new Error('ack offline'); };
  clickButton(harness, 'Usage checked — resume calls', { exact: true });
  await harness.flush();
  assert.match(toastText(harness), /Could not resume memory calls: ack offline/);
  failDashboard = true;
  clickButton(harness, 'Refresh', { exact: true });
  await harness.flush();
  assert.match(nodeText(tree()), /Could not refresh the overview: dashboard offline/);
  failDashboard = false;
  clickButton(harness, 'Refresh', { exact: true });
  await harness.flush();
  assert.equal(/Could not refresh the overview:/.test(nodeText(tree())), false, '刷新成功应清除旧错误');

  // 合并申请：驳回与删记录都有本地化的确认和结果，取消确认不得发请求。
  openTab(harness, 'Approval requests');
  await harness.flush();
  harness.setConfirm(false);
  clickButton(harness, 'Reject request', { exact: true });
  await harness.flush();
  assert.equal(calls.proposalReject.length, 0, '取消驳回不发请求');
  assert.match(harness.confirmations.at(-1), /Reject this merge request\? The original memories stay as they are\./);
  harness.setConfirm(true);
  clickButton(harness, 'Reject request', { exact: true });
  await harness.flush();
  assert.equal(calls.proposalReject.length, 1);
  assert.match(toastText(harness), /Merge request rejected\./);
  harness.setConfirm(false);
  clickButton(harness, 'Delete record', { exact: true });
  await harness.flush();
  assert.equal(calls.proposalDelete.length, 0, '取消删除记录不发请求');
  assert.match(harness.confirmations.at(-1), /Remove this merge-request record\?/);
  assert.match(harness.confirmations.at(-1), /This only removes the request from the history\./);
  harness.setConfirm(true);
  clickButton(harness, 'Delete record', { exact: true });
  await harness.flush();
  assert.equal(calls.proposalDelete.length, 1);
  assert.match(toastText(harness), /Merge-request record removed\./);

  // 拆分申请：按钮、批准/驳回确认与结果都必须本地化；这是默认 fixture 容易漏掉的非空页签。
  const source = { ...state.manualItems[0] };
  const parts = [
    { content: 'First independent rule.', summary: 'First rule', domain: 'project', domainKey: 'D:\\proj' },
    { content: 'Second independent rule.', summary: 'Second rule', domain: 'project', domainKey: 'D:\\proj' },
  ];
  const split = (id) => ({
    id, sourceId: source.id, sourceVersion: source.version, source, parts,
    reason: 'Two independent rules', requestedBy: 's2-split', status: 'pending', createdAt: NOW - 1000, applicable: true,
  });
  state.splits = [split('sp-en-1'), split('sp-en-2')];
  openTab(harness, 'Memories');
  await harness.flush();
  openTab(harness, 'Approval requests');
  await harness.flush();
  assert.match(nodeText(tree()), /Pending: 2 · History: 1/);
  assert.match(nodeText(tree()), /Merge · 1/);
  assert.match(nodeText(tree()), /Split · 2/);
  assert.equal(findAll(tree(), (n) => hasClass(n, 'tluo-mem-chip-info') && nodeText(n) === 'Merge').length, 1);
  assert.equal(findAll(tree(), (n) => hasClass(n, 'tluo-mem-chip-info') && nodeText(n) === 'Split').length, 2);
  const exactButtons = (label) => findAll(tree(), (n) => n.type === 'button' && nodeText(n) === label);
  assert.equal(exactButtons('Approve and split').length, 2, '待审批拆分按钮不能用英文界面漏成中文');
  assert.equal(exactButtons('Reject').length, 2);
  harness.setConfirm(false);
  exactButtons('Approve and split')[0].props.onClick();
  await harness.flush();
  assert.equal(calls.splitApprove.length, 0, '取消批准不发请求');
  assert.match(harness.confirmations.at(-1), /Approving replaces the recalled entry with 2 separate memories and keeps the original only as a split record\./);
  assert.match(harness.confirmations.at(-1), /No text is deleted, but recall will change\. Approve\?/);
  harness.setConfirm(true);
  exactButtons('Approve and split')[0].props.onClick();
  await harness.flush();
  assert.equal(calls.splitApprove.length, 1);
  assert.equal(state.splits.find((p) => p.id === 'sp-en-1').status, 'approved');
  assert.match(toastText(harness), /Split approved: 2 memories created\./);
  harness.setConfirm(false);
  exactButtons('Reject')[0].props.onClick();
  await harness.flush();
  assert.equal(calls.splitReject.length, 0, '取消驳回拆分不发请求');
  assert.match(harness.confirmations.at(-1), /Reject this split request\? The original memory will stay unchanged\./);
  harness.setConfirm(true);
  exactButtons('Reject')[0].props.onClick();
  await harness.flush();
  assert.equal(calls.splitReject.length, 1);
  assert.equal(state.splits.find((p) => p.id === 'sp-en-2').status, 'rejected');
  assert.match(toastText(harness), /Split request rejected\./);

  // A1 owner 有用/没用：英文按钮、可访问名称、反馈结果与改评动态文案。
  openTab(harness, 'Memories');
  await harness.flush();
  const row = findAll(tree(), (n) => hasClass(n, 'tluo-mem-query-row')).find((r) => nodeText(r).includes('发布前人工确认'));
  assert.ok(row, '应能看到人工记忆行');
  const view = findAll(row, (n) => n.type === 'button' && nodeText(n) === 'View details');
  assert.equal(view.length, 1, '英文详情按钮应翻译');
  view[0].props.onClick();
  await harness.flush();
  const dialog = () => findAll(tree(), (n) => n.type === 'div' && n.props.role === 'dialog')[0];
  assert.ok(dialog(), '英文详情弹窗已打开');
  const feedbackButton = (label) => {
    const ownerFeedback = findAll(dialog(), (n) => hasClass(n, 'tluo-mem-owner-feedback'))[0];
    assert.ok(ownerFeedback, '详情应有 owner 两态反馈区');
    return findAll(ownerFeedback, (n) => n.type === 'button' && nodeText(n) === label);
  };
  assert.equal(feedbackButton('Useful').length, 1);
  assert.equal(feedbackButton('Not useful').length, 1);
  assert.equal(feedbackButton('Useful')[0].props['aria-label'], 'Useful');
  assert.equal(feedbackButton('Not useful')[0].props['aria-label'], 'Not useful');
  feedbackButton('Useful')[0].props.onClick();
  await harness.flush();
  assert.deepEqual(calls.ownerFeedback[0], { id: 'm-owner-1', rating: 'useful' });
  assert.match(toastText(harness), /Marked as useful\./);
  assert.equal(feedbackButton('✓ Useful').length, 1);
  feedbackButton('Not useful')[0].props.onClick();
  await harness.flush();
  assert.deepEqual(calls.ownerFeedback[1], { id: 'm-owner-1', rating: 'unhelpful' });
  assert.match(toastText(harness), /Marked as not useful\. This is not a deletion\./);
  assert.equal(feedbackButton('✓ Not useful').length, 1);

  // 整理运行：花费暂停时的提示、手动继续确认、提交结果和失败原样呈现。
  openTab(harness, 'Tidying runs');
  await harness.flush();
  assert.match(nodeText(tree()), /Usage safety pause is active; you can still continue manually from this page/);
  assert.ok(hasButton(harness, 'Review usage and continue tidying…', { exact: true }));
  harness.setConfirm(false);
  clickButton(harness, 'Review usage and continue tidying…', { exact: true });
  await harness.flush();
  assert.equal(calls.runStart.length, 0, '取消手动继续不发请求');
  assert.match(harness.confirmations.at(-1), /Memory calls are paused because equivalent usage is well above the forecast\./);
  assert.match(harness.confirmations.at(-1), /Scope: Workspace · D:\\proj/);
  assert.match(harness.confirmations.at(-1), /Submit\?/);
  harness.setConfirm(true);
  clickButton(harness, 'Review usage and continue tidying…', { exact: true });
  await harness.flush();
  assert.equal(calls.runStart.length, 1);
  assert.deepEqual(calls.runStart[0], { scope: 'workspace', sessionId: '', cwd: 'D:\\proj' });
  assert.match(toastText(harness), /Tidying request submitted: queued/);
  handlers['run.start'] = () => { throw new Error('maintenance offline'); };
  clickButton(harness, 'Review usage and continue tidying…', { exact: true });
  await harness.flush();
  assert.match(toastText(harness), /maintenance offline/);
  assert.match(nodeText(tree()), /maintenance offline/);
  harness.dispose();
});

await ta('数据边界：正文、标题、标识、备注与动态错误恰好是界面词条时仍原样显示', async () => {
  const collision = {
    id: '置顶', origin: 'owner', domain: 'owner', domainKey: '总览',
    content: '取消', summary: '记忆', keywords: ['编辑', '删除'],
    confidence: 0.7, salience: 0.5, recall: 'unlisted', validity: 'valid',
    createdAt: NOW - 10000, updatedAt: NOW - 1000, version: 1,
    questioned: true, questionedAt: NOW - 9000, questionedBy: '刷新', questionedNote: '记忆',
    salienceNote: '取消', archivedReason: '删除',
  };
  const pin = { id: '取消', scope: 'global', scopeKey: '', content: '复制', createdAt: NOW, updatedAt: NOW };
  const backend = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  const { harness, state, handlers } = backend;
  state.memoryItems = [collision];
  state.manualItems = [collision];
  state.pins = [pin];
  harness.mountView('panel');
  await harness.flush();
  const tree = () => harness.getTree();
  openTab(harness, 'Memories');
  await harness.flush();
  const projectOption = findAll(tree(), (n) => n.type === 'option' && n.props.value === '总览')[0];
  assert.ok(projectOption, '项目范围键筛选项存在');
  assert.equal(nodeText(projectOption), '总览', '项目范围键确实是“总览”时不能被译成 Overview');
  const row = findAll(tree(), (n) => hasClass(n, 'tluo-mem-query-row'))[0];
  assert.ok(row, '人工记忆行已加载');
  assert.match(nodeText(row), /记忆/, '列表摘要保留原文，不替换成 Memories');
  const view = findAll(row, (n) => n.type === 'button' && nodeText(n) === 'View details');
  assert.equal(view.length, 1, '按钮本身是界面文案，仍应翻译');
  view[0].props.onClick();
  await harness.flush();
  const dialog = () => findAll(tree(), (n) => n.type === 'div' && n.props.role === 'dialog')[0];
  const title = findAll(dialog(), (n) => hasClass(n, 'tluo-mem-modal-title'))[0];
  const body = findAll(dialog(), (n) => hasClass(n, 'tluo-mem-detail-content'))[0];
  assert.equal(nodeText(title), '记忆', '摘要等于界面词条时不能被翻译成 Memories');
  assert.equal(nodeText(body), '取消', '正文等于界面词条时不能被翻译成 Cancel');
  assert.match(nodeText(dialog()), /置顶/, '记忆 ID 原样显示');
  const values = findAll(dialog(), (n) => n.type === 'dd').map(nodeText);
  assert.ok(values.includes('总览'), '范围键原样显示');
  assert.ok(values.some((s) => s.includes('编辑、删除')), '关键词原样显示');
  assert.ok(values.some((s) => s.includes('Flagged by: 刷新')), '举旗人与固定标签一样不参与词条翻译');
  assert.ok(values.some((v) => /^Yes · Flagged by: 刷新 · .*\nNote: 记忆$/s.test(v)), '举旗说明原样显示');
  assert.ok(values.includes('取消'), '显著性说明原样显示');
  assert.ok(values.includes('删除'), '归档原因原样显示');

  handlers['memory.owner.feedback'] = async () => { throw new Error('取消'); };
  const useful = findAll(dialog(), (n) => n.type === 'button' && nodeText(n) === 'Useful')[0];
  assert.ok(useful, 'owner 反馈按钮仍为英文界面文案');
  useful.props.onClick();
  await harness.flush();
  const ownerError = findAll(dialog(), (n) => hasClass(n, 'tluo-mem-owner-error'))[0];
  assert.ok(ownerError, '反馈失败应显示在详情 owner 区');
  assert.match(nodeText(ownerError), /^取消$/, '动态错误即使等于词条也不能译成 Cancel');
  const close = findAll(dialog(), (n) => hasClass(n, 'tluo-mem-modal-close'))[0];
  close.props.onClick();
  await harness.flush();

  openTab(harness, 'Pinned notes');
  await harness.flush();
  const pinnedContent = findAll(tree(), (n) => hasClass(n, 'tluo-mem-item-content'))[0];
  assert.equal(nodeText(pinnedContent), '复制', '置顶正文原样显示');
  assert.match(nodeText(findAll(tree(), (n) => hasClass(n, 'tluo-mem-meta-line'))[0]), /^取消 · updated /, '置顶 ID 原样显示，相邻界面标签仍翻译');
  handlers['pinned.remove'] = async () => { throw new Error('取消'); };
  const remove = findAll(tree(), (n) => n.type === 'button' && nodeText(n) === 'Remove');
  assert.equal(remove.length, 1);
  remove[0].props.onClick();
  await harness.flush();
  assert.match(toastText(harness), /^取消/, '动态错误提示不能被译成 Cancel');
  assert.doesNotMatch(toastText(harness), /Cancel/);
  harness.dispose();

  const failed = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  failed.handlers['memory.list'] = async () => { throw new Error('取消'); };
  failed.harness.mountView('panel');
  await failed.harness.flush();
  openTab(failed.harness, 'Memories');
  await failed.harness.flush();
  const box = findAll(failed.harness.getTree(), (n) => hasClass(n, 'tluo-mem-errorbox'))[0];
  assert.ok(box, '加载失败应显示错误框');
  assert.match(nodeText(box), /^取消Retry$/, '错误框保留诊断原文，只翻译旁边的 Retry 按钮');
  failed.harness.dispose();
});

await ta('拆分原因的稳定码按当前语言显示；未知诊断与 owner 自写备注不猜语言', async () => {
  const source = {
    id: 'm-split-code', origin: 'owner', domain: 'project', domainKey: 'D:\\proj',
    content: '原始人工条目正文。', summary: '人工条目', keywords: [],
    confidence: 0.8, salience: 0.5, recall: 'unlisted', validity: 'valid',
    createdAt: NOW - 10000, updatedAt: NOW - 1000, version: 3,
  };
  const base = {
    sourceId: source.id, sourceVersion: 3, parts: [{ content: '拆分正文', summary: '拆分摘要', domain: 'project', domainKey: 'D:\\proj' }],
    requestedBy: 's2-split', reason: '拆成两件', createdAt: NOW - 5000, source,
  };
  const stale = {
    ...base, id: 'sp-code-stale', sourceVersion: 2, status: 'pending', applicable: false, stale: true,
    staleCode: 'source-content-changed', staleReason: '后端过期诊断：不应出现在英文面板',
  };
  const conflict = {
    ...base, id: 'sp-code-conflict', status: 'rejected', applicable: false, stale: false,
    decidedAt: NOW - 3000, decidedBy: 'system', systemDecided: true, decideCode: 'source-conflict',
    decideNote: '源记忆已被另一条拆分申请处理', resultPartIds: null,
  };
  const failed = {
    ...base, id: 'sp-code-failed', status: 'rejected', applicable: false, stale: false,
    decidedAt: NOW - 2000, decidedBy: 'system', systemDecided: true, decideCode: 'recovery-failed',
    decideNote: 'split could not be completed: source memory changed', resultPartIds: null,
  };
  const ownerNote = {
    ...base, id: 'sp-code-owner', status: 'rejected', applicable: false, stale: false,
    decidedAt: NOW - 1000, decidedBy: 'owner', systemDecided: false, decideCode: null,
    decideNote: '取消', resultPartIds: null,
  };
  const options = { storage: { 'tluo-memory.ui-language': 'en' } };
  const english = createBackendHarness(options);
  english.state.memoryItems = [source];
  english.state.manualItems = [source];
  english.state.splits = [stale, conflict, failed, ownerNote];
  english.harness.mountView('panel');
  await english.harness.flush();
  openTab(english.harness, 'Approval requests');
  await english.harness.flush();
  let text = nodeText(english.harness.getTree());
  assert.match(text, /The source text changed after the request; the proposed split is out of date\./);
  assert.doesNotMatch(text, /后端过期诊断/, '有稳定码时不展示服务端自由诊断');
  assert.match(text, /The source memory was already handled by another split request\./);
  assert.match(text, /The split could not be completed\. The system rejected this request; the source memory was not changed\./);
  assert.match(text, /Decision note: 取消/, 'owner 自己写的备注原样显示，包括恰好等于词条的文字');
  assert.doesNotMatch(text, /Decision note: Cancel/);
  assert.doesNotMatch(text, /split could not be completed:/, '旧系统诊断不覆盖稳定码的本地化结果');
  english.harness.dispose();

  const chinese = createBackendHarness();
  chinese.state.memoryItems = [source];
  chinese.state.manualItems = [source];
  chinese.state.splits = [stale, conflict, failed, ownerNote];
  chinese.harness.mountView('panel');
  await chinese.harness.flush();
  openTab(chinese.harness, '申请审批');
  await chinese.harness.flush();
  text = nodeText(chinese.harness.getTree());
  assert.match(text, /源记忆的正文在申请后发生变化，拆分草稿已过期。/);
  assert.doesNotMatch(text, /后端过期诊断/);
  assert.match(text, /源记忆已被另一条拆分申请处理。/);
  assert.match(text, /拆分未能完成，系统已驳回这条申请；原记忆未被改动。/);
  assert.match(text, /决定备注：取消/);
  assert.doesNotMatch(text, /split could not be completed:/);
  chinese.harness.dispose();
});

await ta('渲染边界补充：工作区、反馈 ID、遗忘 ID 与模型/设置值不被当作界面词条', async () => {
  const backend = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  const { harness, handlers } = backend;
  const dashboard = handlers.dashboard;
  handlers.dashboard = () => {
    const data = dashboard();
    data.workspaces = [{ path: '取消', name: '记忆' }];
    data.feedback = {
      ...data.feedback,
      scoredJudged: [{ memoryId: '取消', score: 0.8, note: '放在下一条', createdAt: NOW - 1000 }],
      recentJudged: [{ memoryId: '记忆', score: null, note: '取消', createdAt: NOW - 2000 }],
    };
    data.forget = { ...data.forget, preview: { count: 2, ids: ['取消', '记忆'], retentionDays: 30 } };
    return data;
  };
  harness.mountView('panel');
  await harness.flush();
  const tree = () => harness.getTree();

  // 置顶表单里的工作区快速选择来自宿主，标题和按钮名都必须原样显示。
  openTab(harness, 'Pinned notes');
  await harness.flush();
  clickButton(harness, '+ New pinned note', { exact: true });
  await harness.flush();
  const scopeSelect = findAll(tree(), (n) => n.type === 'select'
    && findAll(n, (c) => c.type === 'option' && nodeText(c) === 'Workspace').length === 1)[0];
  assert.ok(scopeSelect, '置顶作用范围选择器可找到');
  setValue(scopeSelect, 'workspace');
  await harness.flush();
  const quick = findAll(tree(), (n) => hasClass(n, 'tluo-mem-quick'));
  assert.equal(quick.length, 1);
  assert.equal(nodeText(quick[0]), '记忆', '工作区名称不被译成 Memories');
  assert.equal(quick[0].props.title, '取消', '工作区路径标题不被译成 Cancel');

  openTab(harness, 'Feedback & observations');
  await harness.flush();
  const feedbackIds = findAll(tree(), (n) => hasClass(n, 'tluo-mem-list-item'))
    .flatMap((item) => findAll(item, (n) => hasClass(n, 'tluo-mem-mono')).map(nodeText));
  assert.deepEqual(feedbackIds.sort(), ['取消', '记忆'].sort(), '反馈记忆 ID 原样显示');

  openTab(harness, 'Forgetting & cleanup');
  await harness.flush();
  const eligible = findAll(tree(), (n) => n.type === 'section' && nodeText(n).includes('Memory IDs currently eligible'))[0];
  assert.ok(eligible, '显示当前可清理记忆卡片');
  const ids = findAll(eligible, (n) => hasClass(n, 'tluo-mem-chip')).map(nodeText);
  assert.deepEqual(ids.sort(), ['取消', '记忆'].sort(), '遗忘预览 ID 不被 Chip 二次翻译');
  harness.dispose();

  // 可编辑配置：键、草稿值、模型目录名称/描述等数据保持原样；字段元数据与校验提示仍本地化。
  const settings = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  settings.state.config.s2IdleProvider = '取消';
  settings.state.config.s2IdleModel = '记忆';
  settings.state.config.s2TimerProvider = '取消';
  settings.state.config.s2TimerModel = '';
  settings.handlers['models.list'] = () => ({
    available: true,
    providers: [{
      id: '取消', name: '取消', error: null,
      models: [{ id: '删除', name: '删除', description: '刷新', inputModalities: ['text'] }],
    }],
    embedding: { available: false, reason: '取消' },
  });
  settings.harness.mountView('panel');
  await settings.harness.flush();
  openTab(settings.harness, 'Runtime settings');
  await settings.harness.flush();
  const settingsTree = settings.harness.getTree();
  const fieldNode = (key) => findAll(settingsTree, (n) => n.type === 'div' && hasClass(n, 'tluo-mem-config-field')
    && findAll(n, (c) => c.type === 'code' && nodeText(c) === key).length === 1)[0];
  const idleField = fieldNode('s2IdleProvider');
  assert.ok(idleField, '会话整理模型字段存在');
  assert.match(nodeText(findAll(idleField, (n) => hasClass(n, 'tluo-mem-meta-line'))[0]), /^取消 \/ 记忆$/, '草稿路由值未被译成界面词条');
  const idleSelect = findAll(idleField, (n) => n.type === 'select')[0];
  const providerGroup = findAll(idleSelect, (n) => n.type === 'optgroup')[0];
  assert.ok(providerGroup, '模型目录 optgroup 已渲染');
  assert.equal(providerGroup.props.label, '取消', 'Provider 名称不被译成 Cancel');
  const modelOption = findAll(providerGroup, (n) => n.type === 'option' && nodeText(n) === '删除')[0];
  assert.ok(modelOption, 'Model 名称不被译成 Delete');
  assert.equal(modelOption.props.title, '刷新', 'Model 描述不被译成 Refresh');
  const modelNote = findAll(settingsTree, (n) => hasClass(n, 'tluo-mem-model-note'))[0];
  assert.ok(modelNote, '模型目录说明存在');
  assert.match(nodeText(modelNote), /取消/, '宿主的向量目录诊断原样显示');
  assert.doesNotMatch(nodeText(modelNote), /Cancel/, '宿主诊断不能被译成界面词条');
  const timerField = fieldNode('s2TimerProvider');
  assert.ok(timerField, '全库整理模型字段存在');
  assert.match(nodeText(timerField), /Invalid input: Provider and Model must both be selected or both left blank/);
  assert.doesNotMatch(nodeText(timerField), /必须同时选择/);
  settings.harness.dispose();

  // 只读配置快照：配置键、值和宿主诊断也属于数据边界。
  const snapshot = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  const snapshotDashboard = snapshot.handlers.dashboard;
  snapshot.handlers.dashboard = () => ({
    ...snapshotDashboard(),
    config: { '取消': '记忆' },
    configFields: [],
    configGroups: [],
    configEditable: false,
    configEditReason: '删除',
  });
  snapshot.harness.mountView('panel');
  await snapshot.harness.flush();
  openTab(snapshot.harness, 'Runtime settings');
  await snapshot.harness.flush();
  const snapshotTree = snapshot.harness.getTree();
  const rows = findAll(snapshotTree, (n) => hasClass(n, 'tluo-mem-config-row'));
  assert.equal(rows.length, 1);
  assert.match(nodeText(rows[0]), /^取消记忆$/, '配置键与 String 值均原样显示');
  const readOnlyNote = findAll(snapshotTree, (n) => n.type === 'div' && hasClass(n, 'tluo-mem-banner-warn'))[0];
  assert.match(nodeText(readOnlyNote), /删除/, '只读原因是宿主诊断，不参与词条翻译');
  assert.doesNotMatch(nodeText(readOnlyNote), /Delete/);
  snapshot.harness.dispose();

  // 置顶表的作用范围键来自用户数据，与功能页里的编辑表单一样必须原样显示。
  const pinScope = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  pinScope.state.pins = [
    { id: 'pin-word', scope: 'session', scopeKey: '记忆', content: '取消', createdAt: NOW, updatedAt: NOW },
    { id: 'pin-global', scope: 'global', scopeKey: '总览', content: '取消', createdAt: NOW, updatedAt: NOW },
  ];
  pinScope.harness.mountView('panel');
  await pinScope.harness.flush();
  openTab(pinScope.harness, 'Memories');
  await pinScope.harness.flush();
  clickButton(pinScope.harness, 'Pinned notes only');
  await pinScope.harness.flush();
  const pinRows = findAll(pinScope.harness.getTree(), (n) => hasClass(n, 'tluo-mem-query-row-pinned'));
  assert.equal(pinRows.length, 2, '可切换到置顶只读表');
  const pinRange = findAll(pinRows[0], (n) => hasClass(n, 'tluo-mem-cell-ellipsis') && nodeText(n) === '记忆');
  assert.equal(pinRange.length, 1, '置顶表的用户范围键不被译成 Memories');
  assert.equal(pinRange[0].props.title, '记忆', '置顶表范围键的悬停标题同样原样显示');
  const globalRange = findAll(pinRows[1], (n) => hasClass(n, 'tluo-mem-cell-ellipsis') && nodeText(n) === 'All sessions');
  assert.equal(globalRange.length, 1, '全局置顶的固定范围名称仍随界面语言显示');
  assert.equal(globalRange[0].props.title, 'All sessions', '全局范围标题同样随界面语言显示');
  pinScope.harness.dispose();
});
await ta('统一申请审批：合并与拆分同页、类型标签、合计徽标、筛选与中英双语', async () => {
  const backend = createBackendHarness();
  const { harness, state } = backend;
  const source = state.manualItems[0];
  state.splits = [{
    id: 'sp-combined', sourceId: source.id, sourceVersion: source.version, source,
    parts: [
      { content: '拆分正文一。', summary: '拆分摘要一', domain: 'project', domainKey: 'D:\\proj' },
      { content: '拆分正文二。', summary: '拆分摘要二', domain: 'project', domainKey: 'D:\\proj' },
    ],
    reason: '一条人工记忆包含两件事', requestedBy: 's2-split', status: 'pending',
    createdAt: NOW - 300, applicable: true,
  }];
  harness.mountView('panel');
  await harness.flush();
  const tree = () => harness.getTree();
  const tab = (label) => findAll(tree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-tab') && nodeText(n).startsWith(label));
  assert.equal(tab('申请审批').length, 1, '合并与拆分共用唯一的申请审批页签');
  assert.equal(tab('合并申请').length, 0);
  assert.equal(tab('拆分申请').length, 0);
  assert.equal(tab('申请审批')[0].children.some((c) => typeof c !== 'string' && hasClass(c, 'tluo-mem-tab-badge') && nodeText(c) === '2'), true, '徽标合计两类待审批');
  assert.match(nodeText(tree()), /有 2 条申请等待你审批（合并 1 条 · 拆分 1 条）/);
  assert.match(nodeText(tree()), /待审批申请/);
  clickButton(harness, '查看申请', { exact: true });
  await harness.flush();
  assert.match(nodeText(tree()), /人工记忆的合并与拆分，由你决定/);
  assert.match(nodeText(tree()), /待审批 2 条 · 历史 1 条/);
  const cards = () => findAll(tree(), (n) => hasClass(n, 'tluo-mem-approval-card'));
  assert.deepEqual(cards().map((n) => hasClass(n, 'tluo-mem-approval-card-split') ? 'split' : 'merge'), ['split', 'merge', 'merge'], '待审批按时间合并排序，历史在其后');
  assert.equal(findAll(cards()[0], (n) => hasClass(n, 'tluo-mem-chip-info') && nodeText(n) === '拆分').length, 1, '拆分卡有类型气泡');
  assert.equal(findAll(cards()[1], (n) => hasClass(n, 'tluo-mem-chip-info') && nodeText(n) === '合并').length, 1, '合并卡有类型气泡');
  const filter = (prefix) => findAll(tree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-approval-filter') && nodeText(n).startsWith(prefix + ' ·'))[0];
  assert.equal(nodeText(filter('全部')), '全部 · 3');
  assert.equal(nodeText(filter('合并')), '合并 · 2');
  assert.equal(nodeText(filter('拆分')), '拆分 · 1');
  assert.equal(filter('全部').props['aria-pressed'], 'true');
  assert.equal(filter('合并').props['aria-pressed'], 'false');

  filter('拆分').props.onClick();
  await harness.flush();
  assert.equal(filter('拆分').props['aria-pressed'], 'true');
  assert.match(nodeText(tree()), /待审批 1 条 · 历史 0 条/);
  assert.deepEqual(cards().map((n) => hasClass(n, 'tluo-mem-approval-card-split') ? 'split' : 'merge'), ['split']);
  assert.match(nodeText(cards()[0]), /原记忆（版本 1）/);
  assert.match(nodeText(cards()[0]), /拆分正文一。/);
  assert.equal(hasButton(harness, '批准并拆分', { exact: true }), true);

  filter('合并').props.onClick();
  await harness.flush();
  assert.match(nodeText(tree()), /待审批 1 条 · 历史 1 条/);
  assert.deepEqual(cards().map((n) => hasClass(n, 'tluo-mem-approval-card-split') ? 'split' : 'merge'), ['merge', 'merge']);
  assert.equal(hasButton(harness, '批准合并', { exact: true }), true);
  assert.equal(hasButton(harness, '批准并拆分', { exact: true }), false);
  assert.equal(findAll(tree(), (n) => hasClass(n, 'tluo-mem-approval-card-split')).length, 0);
  filter('全部').props.onClick();
  await harness.flush();
  assert.equal(cards().length, 3);
  assert.match(nodeText(tree()), /待审批 2 条 · 历史 1 条/);
  harness.dispose();

  const english = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  english.state.splits = state.splits.map((p) => ({ ...p, parts: p.parts.map((part) => ({ ...part })) }));
  english.harness.mountView('panel');
  await english.harness.flush();
  openTab(english.harness, 'Approval requests');
  await english.harness.flush();
  const enTree = english.harness.getTree();
  const enText = nodeText(enTree);
  assert.match(enText, /Approval requests/);
  assert.match(enText, /Pending: 2 · History: 1/);
  assert.match(enText, /All · 3/);
  assert.doesNotMatch(enText, /全部 · 3/, '筛选标签随界面语言显示');
  assert.match(enText, /Merge · 2/);
  assert.match(enText, /Split · 1/);
  assert.equal(findAll(enTree, (n) => hasClass(n, 'tluo-mem-chip-info') && nodeText(n) === 'Merge').length, 2);
  assert.equal(findAll(enTree, (n) => hasClass(n, 'tluo-mem-chip-info') && nodeText(n) === 'Split').length, 1);
  assert.equal(hasButton(english.harness, 'Approve and split', { exact: true }), true);
  english.harness.dispose();
});

await ta('记忆详情弹窗：正文区可收缩滚动，非活跃人工记忆不显示有用/没用', async () => {
  const backend = createBackendHarness();
  const { harness, state } = backend;
  const base = {
    origin: 'owner', domain: 'project', domainKey: 'D:\\proj', keywords: ['发布'],
    confidence: 0.8, salience: 0.5, recall: 'unlisted', validity: 'valid',
    createdAt: NOW - 5000, updatedAt: NOW - 1000, version: 3,
  };
  const active = { ...base, id: 'm-active-fb', summary: '活跃人工记忆', content: '人工原文', ownerFeedback: null };
  state.memoryItems = [
    active,
    { ...base, id: 'm-merged-fb', summary: '已合并人工记忆', content: '已合并原文', mergedInto: 'm-active-fb' },
    { ...base, id: 'm-archived-fb', summary: '已归档人工记忆', content: '已归档原文', archivedAt: NOW - 1000 },
    { ...base, id: 'm-invalid-fb', summary: '已失效人工记忆', content: '已失效原文', validity: 'invalid' },
    { ...base, id: 'm-stale-fb', summary: '已过时人工记忆', content: '已过时原文', validity: 'stale' },
  ];
  state.manualItems = [active];
  state.proposals = [];
  state.splits = [];
  harness.mountView('panel');
  await harness.flush();
  openTab(harness, '记忆');
  await harness.flush();
  const tree = () => harness.getTree();
  const dialog = () => findAll(tree(), (n) => n.type === 'div' && n.props.role === 'dialog')[0];
  const css = harness.styleElements.map((node) => node.textContent).join('\n');
  assert.match(css, /\.tluo-mem-modal \{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*max-height:\s*calc\(100vh - 48px\);[^}]*overflow:\s*hidden;/);
  assert.match(css, /\.tluo-mem-modal-body \{[^}]*overflow-y:\s*auto;[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;/);
  const openDetail = async (summary) => {
    const row = findAll(tree(), (n) => hasClass(n, 'tluo-mem-query-row')).find((r) => nodeText(r).includes(summary));
    assert.ok(row, '找不到记忆行：' + summary);
    const view = findAll(row, (n) => n.type === 'button' && nodeText(n) === '查看详情');
    assert.equal(view.length, 1);
    view[0].props.onClick();
    await harness.flush();
    const current = dialog();
    assert.ok(current, '详情应打开：' + summary);
    return current;
  };
  const closeDetail = async () => {
    const close = findAll(dialog(), (n) => hasClass(n, 'tluo-mem-modal-close'))[0];
    assert.ok(close);
    close.props.onClick();
    await harness.flush();
    assert.equal(dialog(), undefined);
  };

  let current = await openDetail('活跃人工记忆');
  let body = findAll(current, (n) => hasClass(n, 'tluo-mem-modal-body'))[0];
  assert.ok(body, '详情弹窗应有独立的滚动正文区');
  assert.equal(findAll(current, (n) => hasClass(n, 'tluo-mem-modal-body')).length, 1);
  assert.equal(findAll(body, (n) => hasClass(n, 'tluo-mem-owner-panel')).length, 1, 'owner 编辑面板位于滚动正文区内');
  assert.equal(findAll(body, (n) => hasClass(n, 'tluo-mem-owner-feedback')).length, 1, '活跃人工记忆仍显示反馈区');
  assert.equal(findAll(body, (n) => n.type === 'button' && ['有用', '没用'].includes(n.props['aria-label'])).length, 2);
  await closeDetail();

  for (const summary of ['已合并人工记忆', '已归档人工记忆', '已失效人工记忆', '已过时人工记忆']) {
    current = await openDetail(summary);
    body = findAll(current, (n) => hasClass(n, 'tluo-mem-modal-body'))[0];
    assert.ok(body);
    assert.equal(findAll(body, (n) => hasClass(n, 'tluo-mem-owner-panel')).length, 1, '非活跃记录仍可查看 owner 信息区，但位于滚动正文内');
    assert.equal(findAll(current, (n) => hasClass(n, 'tluo-mem-owner-feedback')).length, 0, '非活跃记录不显示有用/没用：' + summary);
    assert.equal(findAll(current, (n) => n.type === 'button' && ['有用', '没用'].includes(n.props['aria-label'])).length, 0);
    await closeDetail();
  }
  assert.equal(backend.calls.ownerFeedback.length, 0);
  harness.dispose();
});

await ta('面板头部：标题区可收缩换行，语言/同步/刷新作为右对齐动作组', async () => {
  const backend = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  const { harness } = backend;
  harness.mountView('panel');
  await harness.flush();
  const tree = harness.getTree();
  const header = findAll(tree, (n) => hasClass(n, 'tluo-mem-panel-head'))[0];
  assert.ok(header);
  const main = findAll(header, (n) => hasClass(n, 'tluo-mem-panel-head-main'))[0];
  const actions = findAll(header, (n) => hasClass(n, 'tluo-mem-panel-head-actions'))[0];
  assert.ok(main, '标题说明必须使用可收缩的独立块');
  assert.ok(actions, '语言/同步/刷新应使用同一个动作组');
  assert.equal(findAll(main, (n) => hasClass(n, 'tluo-mem-title')).length, 1);
  assert.equal(findAll(main, (n) => n.type === 'button').length, 0, '操作控件不属于标题文本块');
  assert.equal(findAll(actions, (n) => hasClass(n, 'tluo-mem-lang-select')).length, 1);
  assert.match(nodeText(actions), /Panel language/);
  assert.match(nodeText(actions), /Synced/);
  assert.equal(findAll(actions, (n) => n.type === 'button' && nodeText(n) === 'Refresh').length, 1);
  const css = harness.styleElements.map((node) => node.textContent).join('\n');
  assert.match(css, /\.tluo-mem-panel-head-main \{\s*flex:\s*1 1 360px;\s*min-width:\s*0;\s*\}/);
  assert.match(css, /\.tluo-mem-panel-head-actions \{\s*flex:\s*0 0 auto;\s*margin-left:\s*auto;\s*justify-content:\s*flex-end;\s*flex-wrap:\s*nowrap;\s*max-width:\s*100%;\s*\}/);
  assert.match(css, /@media \(max-width: 640px\) \{\s*\.tluo-mem-panel-head-actions \{\s*flex-wrap:\s*wrap;\s*justify-content:\s*flex-start;\s*margin-left:\s*0;\s*\}\s*\}/);
  harness.dispose();
});

await ta('DSH 内审批轻提示：倒计时弹框、渐隐状态条、全部已读持久化、新条目再现与配置关闭', async () => {
  const backend = createBackendHarness();
  const { harness, state } = backend;
  state.splits = [{ id: 'sp-1', status: 'pending', createdAt: NOW - 100 }];
  const overlayEntry = harness.registered.find((e) => e.meta.name === 'shell.overlay');
  assert.ok(overlayEntry);
  const notice = () => findAll(harness.getTree(), (n) => hasClass(n, 'tluo-approval-notice'))[0];
  const tickTimeout = async (ms) => {
    const due = [...harness.timers.entries()].filter(([, t]) => t.kind === 'timeout' && t.ms === ms);
    assert.ok(due.length > 0, 'expected a pending ' + ms + 'ms timeout');
    for (const [id, timer] of due) {
      harness.timers.delete(id);
      timer.fn();
    }
    await harness.flush();
  };
  const pollNotices = async () => {
    const polls = [...harness.timers.values()].filter((t) => t.kind === 'interval' && t.ms === 4000);
    assert.ok(polls.length > 0, 'expected the approval polling interval');
    for (const timer of polls) timer.fn();
    await harness.flush();
  };
  harness.mount(harness.h(overlayEntry.renderer, {}));
  await harness.flush();
  assert.ok(requestsOf(harness, 'approvalNotices.list').length >= 1);
  let card = notice();
  assert.ok(card, '有未读申请时应显示轻提示');
  assert.equal(card.props['data-phase'], 'toast');
  assert.equal(card.props.role, 'status');
  assert.equal(card.props['aria-live'], 'polite');
  assert.match(nodeText(card), /有 2 条申请待审批/);
  assert.match(nodeText(card), /合并 1 · 拆分 1/);
  assert.match(nodeText(card), /8 秒后收起/);
  assert.match(nodeText(card), /全部已读/);
  assert.match(nodeText(findAll(card, (n) => hasClass(n, 'tluo-approval-notice-main'))[0]), /有 2 条申请待审批/);
  assert.equal(findAll(card, (n) => hasClass(n, 'tluo-approval-notice-main'))[0].props.title, '查看待审批申请');
  const css = harness.styleElements.map((node) => node.textContent).join('\n');
  assert.match(css, /\.tluo-approval-notice-layer \{[^}]*position:\s*fixed;[^}]*right:\s*20px;[^}]*bottom:\s*calc\(68px \+ env\(safe-area-inset-bottom, 0px\)\);[^}]*pointer-events:\s*none;/);
  assert.match(css, /\.tluo-approval-notice \{[^}]*pointer-events:\s*auto;[^}]*transition:\s*opacity \.2s ease, transform \.2s ease;/);
  assert.match(css, /\.tluo-approval-notice\[data-phase="collapsing"\] \{[^}]*opacity:\s*0;[^}]*transform:\s*translateY\(6px\) scale\(\.975\);/);
  assert.match(css, /prefers-reduced-motion: reduce/);

  await tickTimeout(1000);
  card = notice();
  assert.equal(card.props['data-phase'], 'toast');
  assert.match(nodeText(card), /7 秒后收起/);
  for (let i = 0; i < 6; i += 1) await tickTimeout(1000);
  card = notice();
  assert.equal(card.props['data-phase'], 'toast', '倒计时结束前保持完整弹框');
  assert.match(nodeText(card), /1 秒后收起/);
  await tickTimeout(1000);
  card = notice();
  assert.equal(card.props['data-phase'], 'collapsing');
  assert.equal(findAll(card, (n) => n.type === 'button').every((b) => b.props.disabled === true), true, '收起动画期间按钮不再接受点击');
  await tickTimeout(240);
  card = notice();
  assert.ok(card, '渐隐后保留为可操作的小状态条');
  assert.equal(card.props['data-phase'], 'bar');
  assert.match(nodeText(card), /有 2 条申请待审批/);
  assert.doesNotMatch(nodeText(card), /秒后收起/);
  assert.equal(findAll(card, (n) => hasClass(n, 'tluo-approval-notice-main'))[0].props.disabled, false);
  clickButton(harness, '全部已读', { exact: true });
  await harness.flush();
  assert.equal(notice(), undefined, '全部已读后隐藏，不修改服务端申请');
  assert.equal(state.proposals.filter((p) => p.status === 'pending').length, 1);
  assert.equal(state.splits.filter((p) => p.status === 'pending').length, 1);
  const savedRead = new Set(JSON.parse(harness.storage.getItem('tluo-memory.approval-read')));
  assert.deepEqual([...savedRead].sort(), ['merge:mp-1', 'split:sp-1']);
  assert.equal(harness.selectedPanels.length, 0, '全部已读只隐藏提示，不跳转');

  // 重新挂载仍保持已读隐藏；后续新申请只会在倒计时弹框再次提示。
  harness.mount(harness.h(overlayEntry.renderer, {}));
  await harness.flush();
  assert.equal(notice(), undefined);
  state.splits.push({ id: 'sp-2', status: 'pending', createdAt: NOW + 50 });
  await pollNotices();
  card = notice();
  assert.ok(card, '新申请应再次提示');
  assert.equal(card.props['data-phase'], 'toast');
  assert.match(nodeText(card), /有 1 条申请待审批/);
  assert.match(nodeText(card), /8 秒后收起/);
  assert.doesNotMatch(nodeText(card), /合并 1/);
  assert.equal(JSON.parse(harness.storage.getItem('tluo-memory.approval-read')).includes('split:sp-2'), false);
  state.config.uiApprovalNotify = false;
  await pollNotices();
  assert.equal(notice(), undefined, '设置关闭后不显示轻提示');
  harness.dispose();

  // 英文界面与主面板未注册时点击仍能安全处理：不抛错，并记录为已读。
  const en = createBackendHarness({
    storage: { 'tluo-memory.ui-language': 'en' },
    layout: { selectPanel() { throw new Error('main panel is not registered'); } },
  });
  en.state.splits = [];
  const enOverlay = en.harness.registered.find((e) => e.meta.name === 'shell.overlay');
  en.harness.mount(en.harness.h(enOverlay.renderer, {}));
  await en.harness.flush();
  const enCard = findAll(en.harness.getTree(), (n) => hasClass(n, 'tluo-approval-notice'))[0];
  assert.ok(enCard);
  assert.equal(enCard.props['data-phase'], 'toast');
  assert.match(nodeText(enCard), /1 request is awaiting approval/);
  assert.match(nodeText(enCard), /Collapses in 8s/);
  assert.match(nodeText(enCard), /Mark all read/);
  assert.doesNotMatch(nodeText(enCard), /[\u3400-\u9fff]/);
  const enMain = findAll(enCard, (n) => hasClass(n, 'tluo-approval-notice-main'))[0];
  enMain.props.onClick();
  await en.harness.flush();
  assert.equal(findAll(en.harness.getTree(), (n) => hasClass(n, 'tluo-approval-notice')).length, 0);
  assert.deepEqual(JSON.parse(en.harness.storage.getItem('tluo-memory.approval-read')), ['merge:mp-1']);
  en.harness.dispose();
});

await ta('审批轻提示导航：点击小结切换到统一审批页，面板未挂载时排队、已挂载时实时联动', async () => {
  const overlayOf = (h) => h.registered.find((e) => e.meta.name === 'shell.overlay');
  const fallbackOf = (h) => h.registered.find((e) => e.meta.name === 'plugins.row.config');
  const assertApprovalsOpen = (harness) => {
    const tree = harness.getTree();
    const activeTabs = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'tluo-mem-tab') && n.props['aria-current'] === 'page');
    assert.equal(activeTabs.length, 1);
    assert.match(nodeText(activeTabs[0]), /申请审批/);
    const activeFilters = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'tluo-mem-approval-filter') && hasClass(n, 'tluo-mem-approval-filter-active'));
    assert.equal(activeFilters.length, 1);
    assert.match(nodeText(activeFilters[0]), /^全部 · \d+$/, '浮层入口进入申请审批并显示全部待审批类型');
    assert.equal(findAll(tree, (n) => hasClass(n, 'tluo-approval-notice')).length, 0, '点击查看后轻提示消失');
  };

  // 面板尚未挂载：模块级排队，稍后打开记忆面板时自动切到申请审批。
  const late = createBackendHarness();
  const lateOverlay = overlayOf(late.harness);
  late.harness.mount(late.harness.h(lateOverlay.renderer, {}));
  await late.harness.flush();
  const lateMain = findAll(late.harness.getTree(), (n) => hasClass(n, 'tluo-approval-notice-main'))[0];
  assert.ok(lateMain);
  lateMain.props.onClick();
  await late.harness.flush();
  assert.deepEqual(late.harness.selectedPanels, ['dsh-tluo-memory']);
  assert.equal(findAll(late.harness.getTree(), (n) => hasClass(n, 'tluo-approval-notice')).length, 0);
  late.harness.mount(late.harness.h(fallbackOf(late.harness).renderer, { view: 'panel' }));
  await late.harness.flush();
  assertApprovalsOpen(late.harness);
  late.harness.dispose();

  // 面板已挂载：倒计时仍在进行时点击主按钮也应立即隐藏提示、记录已读并切换页签。
  const live = createBackendHarness();
  live.state.splits = [];
  const liveOverlay = overlayOf(live.harness);
  const livePanel = fallbackOf(live.harness);
  const Both = () => live.harness.h('div', null,
    live.harness.h(liveOverlay.renderer, { key: 'notice' }),
    live.harness.h(livePanel.renderer, { key: 'panel', view: 'panel' }));
  live.harness.mount(live.harness.h(Both));
  await live.harness.flush();
  const liveCard = findAll(live.harness.getTree(), (n) => hasClass(n, 'tluo-approval-notice'))[0];
  assert.ok(liveCard);
  assert.equal(liveCard.props['data-phase'], 'toast');
  const activeBefore = findAll(live.harness.getTree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-tab') && n.props['aria-current'] === 'page');
  assert.match(nodeText(activeBefore[0]), /总览/);
  findAll(liveCard, (n) => hasClass(n, 'tluo-approval-notice-main'))[0].props.onClick();
  await live.harness.flush();
  assert.deepEqual(live.harness.selectedPanels, ['dsh-tluo-memory']);
  assertApprovalsOpen(live.harness);
  assert.deepEqual(JSON.parse(live.harness.storage.getItem('tluo-memory.approval-read')), ['merge:mp-1']);
  assert.equal(live.state.proposals.find((p) => p.id === 'mp-1').status, 'pending', '点击查看不会自动批准/拒绝申请');
  live.harness.dispose();
});

// ---------------------------------------------------------------------------
// B4：跨运行断点续跑的 UI 接线（护栏确认/继续两步、人工核对、放弃）
// ---------------------------------------------------------------------------
function b4Run(id, over = {}) {
  const { resume: resumeOver, ...rest } = over;
  const resume = {
    attempts: 2, stopReason: 'usage-guard', blockedBy: 'usage-guard', interruptedAt: NOW - 30000,
    reviewCount: 0, pendingIntents: [], completionPending: false,
    ...(resumeOver || {}),
  };
  return {
    id, role: 'timer', trigger: 'timer', scope: 'global', status: 'interrupted', origin: 'auto',
    detail: 'stopped: ' + resume.stopReason, changes: 3, findings: 1,
    startedAt: NOW - 60000, endedAt: null, orphanedAt: null, scan: null, usage: null, side: null,
    resume,
    resumable: true, canResume: false, reviewable: false, recheckAvailable: false,
    abandonable: true,
    guardBlocked: resume.blockedBy === 'usage-guard',
    reviewBlocked: resume.blockedBy === 'needs-review',
    ...rest,
  };
}
function b4GuardFixture() {
  return {
    paused: true, code: 'usage-deviation', scope: 'day',
    reason: '中文护栏原因不应出现在英文界面', actualUnits: 490000, plannedUnits: 100000,
    ratio: 4.9, actualTokens: 300000, at: NOW - 60000,
  };
}
function runRow(harness, id) {
  const rows = findAll(harness.getTree(), (n) => hasClass(n, 'tluo-mem-run-row') && nodeText(n).includes(id));
  assert.equal(rows.length, 1, 'run row not uniquely found: ' + id);
  return rows[0];
}
function rowHasButton(harness, id, label) {
  return findAll(runRow(harness, id), (n) => n.type === 'button' && nodeText(n) === label).length > 0;
}
function clickRowButton(harness, id, label) {
  const btns = findAll(runRow(harness, id), (n) => n.type === 'button' && nodeText(n) === label);
  assert.equal(btns.length, 1, 'button not uniquely found in run row ' + id + ': ' + label);
  assert.notEqual(btns[0].props.disabled, true, 'button is disabled: ' + label);
  btns[0].props.onClick();
}

await ta('B4 中文：护栏确认花费→出现继续运行（不自动续跑）、继续受理/拒绝、重新核对清阻断、放弃确认', async () => {
  const { harness, state, calls } = createBackendHarness();
  state.usageGuard = b4GuardFixture();
  state.runs = [
    b4Run('run-guard', {}),
    b4Run('run-review', {
      origin: 'owner', resumable: false, reviewable: true, recheckAvailable: true,
      guardBlocked: false, reviewBlocked: true,
      resume: {
        attempts: 3, stopReason: 'needs-review', blockedBy: 'needs-review', reviewCount: 2,
        pendingIntents: [{ tool: 'memory.write', at: NOW - 20000 }, { tool: 'memory.delete', at: null }],
      },
    }),
    b4Run('run-stuck', {
      origin: null, resumable: false, canResume: false, guardBlocked: false,
      resume: { attempts: 0, stopReason: 'maintenance', blockedBy: null },
    }),
  ];
  harness.mountView('panel');
  await harness.flush();

  // 总览：中断运行的总数与各阻断数来自服务端 resumeSummary；中止态不是“上次已完成”。
  let overviewText = nodeText(harness.getTree());
  assert.match(overviewText, /有 3 条被中断的整理运行等待处理。/);
  assert.match(overviewText, /现在可直接继续 0 条；被护栏暂停待确认花费 1 条；需要人工核对 1 条。/);
  assert.match(overviewText, /前往运行页处理/);
  assert.equal(hasButton(harness, '继续运行', { exact: true }), false, '总览没有可点的继续运行按钮，需前往运行页');

  openTab(harness, '整理运行');
  await harness.flush();

  // 中断态、停因、尝试次数、来源、用量与恢复信息都能看到；护栏阻断行只有「确认花费」，没有「继续运行」。
  let guardText = nodeText(runRow(harness, 'run-guard'));
  assert.match(guardText, /已中断/);
  assert.match(guardText, /第 2 次尝试/);
  assert.match(guardText, /自动触发/);
  assert.match(guardText, /护栏暂停/);
  assert.match(guardText, /恢复信息：/);
  assert.match(guardText, /护栏暂停，请先确认本次花费/);
  assert.match(guardText, /确认花费/, 'guard row must offer usage confirmation');
  assert.match(guardText, /确认成功后这里会出现「继续运行」按钮；确认花费本身不会续跑。/);
  assert.equal(rowHasButton(harness, 'run-guard', '继续运行'), false, '护栏阻断时不能点击继续');
  assert.equal(rowHasButton(harness, 'run-guard', '确认花费'), true);
  assert.equal(rowHasButton(harness, 'run-guard', '放弃本次运行'), true);
  const reviewText = nodeText(runRow(harness, 'run-review'));
  assert.match(reviewText, /需要人工核对：上次写操作结果不确定/);
  assert.match(reviewText, /待核对写操作（共 2 项，显示 2 项）：memory\.write · .*；memory\.delete/);
  assert.match(reviewText, /owner 手动/);
  assert.match(reviewText, /第 3 次尝试/);
  assert.match(reviewText, /待人工核对/);
  assert.equal(rowHasButton(harness, 'run-review', '重新核对'), true);
  assert.equal(rowHasButton(harness, 'run-review', '继续运行'), false);
  assert.equal(rowHasButton(harness, 'run-review', '放弃本次运行'), true);
  const stuckText = nodeText(runRow(harness, 'run-stuck'));
  assert.match(stuckText, /已中断/);
  assert.match(stuckText, /插件维护\/重启中断/);
  assert.match(stuckText, /该中断运行当前不能继续：恢复信息不完整或尚未达到续跑条件。/);
  assert.equal(rowHasButton(harness, 'run-stuck', '继续运行'), false);
  assert.equal(rowHasButton(harness, 'run-stuck', '放弃本次运行'), true);

  // 取消确认：既不 usage.ack，也不 run.resume。
  harness.setConfirm(false);
  clickRowButton(harness, 'run-guard', '确认花费');
  await harness.flush();
  assert.equal(calls.usageAck.length, 0, '取消确认不得调用 usage.ack');
  assert.equal(calls.runResume.length, 0);
  const ackConfirm = harness.confirmations.at(-1);
  assert.match(ackConfirm, /确认本次异常花费并恢复记忆模型调用？/);
  assert.match(ackConfirm, /这不是继续运行/);
  assert.match(ackConfirm, /仍需点击该运行记录的「继续运行」才会续跑/);
  assert.match(ackConfirm, /护栏原因：/);
  assert.match(nodeText(runRow(harness, 'run-guard')), /护栏暂停，请先确认本次花费/, '取消确认后阻断仍在');

  // 确认成功：只调用 usage.ack；该行立刻出现「继续运行」，但不会自动续跑。
  harness.setConfirm(true);
  clickRowButton(harness, 'run-guard', '确认花费');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.usageAck, [{ at: NOW }]);
  assert.equal(calls.runResume.length, 0, '确认花费绝不能隐式续跑');
  assert.equal(state.usageGuard.paused, false);
  assert.match(toastText(harness), /已确认本次花费并解除护栏暂停；请点击该运行的「继续运行」来续跑/);
  guardText = nodeText(runRow(harness, 'run-guard'));
  assert.equal(/护栏暂停，请先确认本次花费/.test(guardText), false, '确认成功后不再显示护栏阻断');
  assert.equal(rowHasButton(harness, 'run-guard', '确认花费'), false);
  assert.equal(rowHasButton(harness, 'run-guard', '继续运行'), true, '确认成功后该行必须立刻可继续');

  // 继续运行：只调用 run.resume，服务端排队；行变为运行中且不再有继续/放弃按钮。
  clickRowButton(harness, 'run-guard', '继续运行');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runResume, [{ runId: 'run-guard' }]);
  assert.equal(calls.usageAck.length, 1, '继续运行不得重复确认花费');
  assert.match(toastText(harness), /继续运行已受理：服务端会排队执行该运行，并不代表已经完成。/);
  guardText = nodeText(runRow(harness, 'run-guard'));
  assert.match(guardText, /运行中/);
  assert.equal(rowHasButton(harness, 'run-guard', '继续运行'), false);
  assert.equal(rowHasButton(harness, 'run-guard', '放弃本次运行'), false);

  // 人工核对仍不明确：保留 needs-review 并提示剩余；不能出现继续运行。
  state.recheckRemaining = 1;
  clickRowButton(harness, 'run-review', '重新核对');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runRecheck, [{ runId: 'run-review' }]);
  assert.match(toastText(harness), /核对完成，但仍有 1 个写操作结果不确定，仍需人工核对。/);
  assert.equal(rowHasButton(harness, 'run-review', '继续运行'), false, '仍有未决写操作时不能继续');
  assert.equal(rowHasButton(harness, 'run-review', '重新核对'), true);
  assert.match(nodeText(runRow(harness, 'run-review')), /需要人工核对：上次写操作结果不确定/);
  assert.match(nodeText(runRow(harness, 'run-review')), /待核对写操作（共 1 项，显示 1 项）：memory\.write/);
  assert.equal(calls.runResume.length, 1, '重新核对不得触发续跑');

  // 核对完成：阻断消失，出现「继续运行」。
  state.recheckRemaining = 0;
  clickRowButton(harness, 'run-review', '重新核对');
  await harness.flush();
  await harness.flush();
  assert.equal(calls.runRecheck.length, 2);
  assert.match(toastText(harness), /核对完成；若没有其他阻断，现在可以继续运行该记录。/);
  assert.equal(rowHasButton(harness, 'run-review', '继续运行'), true, '核对清阻断后应立即出现继续运行');
  assert.equal(rowHasButton(harness, 'run-review', '重新核对'), false);

  // 业务拒绝：accepted:false → 用双语映射 + detail 提示，并 reload 视图保留原状。
  state.resumeReject = 'already-running';
  state.resumeDetail = '另一个执行者已接手本次运行';
  clickRowButton(harness, 'run-review', '继续运行');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runResume.at(-1), { runId: 'run-review' });
  assert.match(toastText(harness), /无法继续该运行：已有整理任务正在运行：另一个执行者已接手本次运行/);
  assert.equal(state.runs.find((r) => r.id === 'run-review').status, 'interrupted', '被拒绝的运行保持中断');
  assert.equal(rowHasButton(harness, 'run-review', '继续运行'), true);
  state.resumeReject = null;
  state.resumeDetail = null;
  clickRowButton(harness, 'run-review', '继续运行');
  await harness.flush();
  await harness.flush();
  assert.equal(calls.runResume.length, 3);
  assert.match(nodeText(runRow(harness, 'run-review')), /运行中/);
  assert.equal(calls.runRecheck.length, 2, '继续运行不得触发重新核对');

  // 放弃：必须确认；取消不发请求，确认后才调 run.abandon，行变为失败且不再有继续/核对/放弃。
  harness.setConfirm(false);
  clickRowButton(harness, 'run-stuck', '放弃本次运行');
  await harness.flush();
  assert.equal(calls.runAbandon.length, 0, '取消放弃不得调用 run.abandon');
  const abandonConfirm = harness.confirmations.at(-1);
  assert.match(abandonConfirm, /放弃本次运行？/);
  assert.match(abandonConfirm, /该运行会被标记为失败/);
  assert.match(abandonConfirm, /此操作不可恢复/);
  harness.setConfirm(true);
  clickRowButton(harness, 'run-stuck', '放弃本次运行');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runAbandon, [{ runId: 'run-stuck' }]);
  assert.match(toastText(harness), /已放弃本次运行；它不会再被继续或恢复。/);
  const stuckAfter = nodeText(runRow(harness, 'run-stuck'));
  assert.match(stuckAfter, /失败/);
  assert.equal(rowHasButton(harness, 'run-stuck', '继续运行'), false);
  assert.equal(rowHasButton(harness, 'run-stuck', '重新核对'), false);
  assert.equal(rowHasButton(harness, 'run-stuck', '放弃本次运行'), false);
  assert.equal(calls.usageAck.length, 1, '整条链路中只有显式确认花费调用过一次 usage.ack');
  harness.dispose();
});

await ta('B4 中文 D4：总览护栏确认成功后出现“前往运行页继续”，一步进入运行页即可点击继续运行', async () => {
  const { harness, state, calls } = createBackendHarness();
  state.usageGuard = b4GuardFixture();
  state.runs = [b4Run('run-d4', { guardBlocked: true, canResume: false })];
  harness.mountView('panel');
  await harness.flush();
  let text = nodeText(harness.getTree());
  assert.match(text, /有 1 条被中断的整理运行等待处理。/);
  assert.match(text, /现在可直接继续 0 条；被护栏暂停待确认花费 1 条；需要人工核对 0 条。/);
  assert.match(text, /前往运行页处理/);
  assert.equal(hasButton(harness, '继续运行', { exact: true }), false, '确认花费之前不应在总览直接出现继续运行');
  assert.equal(hasButton(harness, '已核对，恢复调用', { exact: true }), true);

  // 总览顶部的护栏确认只调 usage.ack：刷新后“可继续”数量立刻变化，并给出明确的下一步按钮。
  clickButton(harness, '已核对，恢复调用', { exact: true });
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.usageAck, [{ at: NOW }]);
  assert.equal(calls.runResume.length, 0, '总览确认花费不得隐式续跑');
  assert.equal(state.usageGuard.paused, false);
  text = nodeText(harness.getTree());
  assert.match(text, /有 1 条被中断的整理运行等待处理。/);
  assert.match(text, /现在可直接继续 1 条；被护栏暂停待确认花费 0 条；需要人工核对 0 条。/);
  assert.equal(hasButton(harness, '前往运行页继续', { exact: true }), true, '确认成功后总览必须给出“前往运行页继续”');
  assert.equal(hasButton(harness, '前往运行页处理', { exact: true }), false);

  clickButton(harness, '前往运行页继续', { exact: true });
  await harness.flush();
  await harness.flush();
  const activeTabs = findAll(harness.getTree(), (n) => n.type === 'button' && hasClass(n, 'tluo-mem-tab') && n.props['aria-current'] === 'page');
  assert.equal(activeTabs.length, 1);
  assert.match(nodeText(activeTabs[0]), /整理运行/, '点击后应直接切到整理运行页签');
  assert.equal(rowHasButton(harness, 'run-d4', '继续运行'), true, '切到运行页后该行应已有可点的“继续运行”');
  assert.equal(rowHasButton(harness, 'run-d4', '确认花费'), false);
  assert.equal(calls.runResume.length, 0, '仅仅跳到运行页不得自动续跑');
  clickRowButton(harness, 'run-d4', '继续运行');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runResume, [{ runId: 'run-d4' }]);
  assert.equal(calls.usageAck.length, 1);
  assert.match(nodeText(runRow(harness, 'run-d4')), /运行中/);
  harness.dispose();
});

await ta('B4 英文动态路径：中断/恢复/护栏确认/重新核对/放弃/拒绝映射不残留中文', async () => {
  const backend = createBackendHarness({ storage: { 'tluo-memory.ui-language': 'en' } });
  const { harness, state, calls } = backend;
  state.usageGuard = b4GuardFixture();
  state.runs = [
    b4Run('run-guard', {}),
    b4Run('run-review', {
      origin: 'owner', resumable: false, reviewable: true, recheckAvailable: true,
      guardBlocked: false, reviewBlocked: true,
      resume: {
        attempts: 3, stopReason: 'needs-review', blockedBy: 'needs-review', reviewCount: 2,
        pendingIntents: [{ tool: 'memory.write', at: NOW - 20000 }, { tool: 'memory.delete', at: null }],
      },
    }),
  ];
  harness.mountView('panel');
  await harness.flush();
  const noCjk = (t) => /[\u3400-\u9fff]/.test(t) === false;
  let overviewText = nodeText(harness.getTree());
  assert.match(overviewText, /2 interrupted tidying runs need attention\./);
  assert.match(overviewText, /Ready to resume now: 0; paused by the usage guard, awaiting usage confirmation: 1; needing manual review: 1\./);
  assert.match(overviewText, /Resuming never confirms usage automatically, and confirming usage never resumes a run automatically; both steps are on the Runs tab\./);
  assert.equal(hasButton(harness, 'Open Runs to handle', { exact: true }), true);
  const b4Banner = findAll(harness.getTree(), (n) => hasClass(n, 'tluo-mem-banner') && nodeText(n).includes('interrupted tidying runs need attention'))[0];
  assert.ok(b4Banner, 'B4 overview banner should be visible');
  assert.equal(noCjk(nodeText(b4Banner)), true, '英文总览的中断提示不应残留中文');
  const guardAlert = findAll(harness.getTree(), (n) => hasClass(n, 'tluo-mem-banner') && n.props.role === 'alert')[0];
  assert.ok(guardAlert, 'guard alert should be visible in English overview');
  assert.equal(noCjk(nodeText(guardAlert)), true, '英文护栏横幅不应残留中文');

  openTab(harness, 'Tidying runs');
  await harness.flush();
  let guardText = nodeText(runRow(harness, 'run-guard'));
  assert.match(guardText, /Interrupted/);
  assert.match(guardText, /Attempt 2/);
  assert.match(guardText, /Auto/);
  assert.match(guardText, /Usage-guard pause/);
  assert.match(guardText, /Recovery: /);
  assert.match(guardText, /Usage guard paused; confirm this usage first/);
  assert.match(guardText, /After confirming, a "Resume run" button appears here; confirming usage never resumes the run by itself\./);
  assert.equal(hasButton(harness, 'Resume run', { exact: true }), false, '护栏阻断时英文界面也不能继续');
  let reviewText = nodeText(runRow(harness, 'run-review'));
  assert.match(reviewText, /Manual review needed: the previous write result is uncertain/);
  assert.match(reviewText, /Pending writes needing review \(2 total, showing 2\): memory\.write · .*; memory\.delete/);
  assert.match(reviewText, /Owner manual/);
  assert.match(reviewText, /Attempt 3/);
  assert.match(reviewText, /Needs review/);
  assert.equal(rowHasButton(harness, 'run-review', 'Recheck'), true);
  assert.equal(rowHasButton(harness, 'run-review', 'Abandon run'), true);
  assert.equal(rowHasButton(harness, 'run-review', 'Resume run'), false);
  assert.equal(noCjk(guardText), true, '英文护栏阻断行不应残留中文');
  assert.equal(noCjk(reviewText), true, '英文待核对行不应残留中文');

  // 取消确认：英文确认句与“这不是继续运行”的说明。
  harness.setConfirm(false);
  clickRowButton(harness, 'run-guard', 'Confirm usage');
  await harness.flush();
  assert.equal(calls.usageAck.length, 0);
  const ackConfirm = harness.confirmations.at(-1);
  assert.match(ackConfirm, /Confirm this unusual usage and resume memory model calls\?/);
  assert.match(ackConfirm, /Note: this does not resume the run\./);
  assert.match(ackConfirm, /After confirming, you still need to click "Resume run" on this run to continue it\./);
  assert.equal(noCjk(ackConfirm), true, '英文确认句的护栏原因也不应漏中文');

  // 确认成功：只 usage.ack；出现 Resume run；不自动续跑。
  harness.setConfirm(true);
  clickRowButton(harness, 'run-guard', 'Confirm usage');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.usageAck, [{ at: NOW }]);
  assert.equal(calls.runResume.length, 0, '确认花费绝不能隐式续跑（英文路径）');
  assert.match(toastText(harness), /Usage confirmed and the guard pause lifted; click "Resume run" on this run to continue \(confirming usage does not resume it\)\./);
  guardText = nodeText(runRow(harness, 'run-guard'));
  assert.equal(noCjk(guardText), true, '确认后该行不应残留中文');
  assert.equal(hasButton(harness, 'Resume run', { exact: true }), true, '确认成功后该行必须立刻出现 Resume run');

  // accepted:false：映射英文原因 + 原始 detail，不展示内部 reason code。
  state.resumeReject = 'usage-guard';
  state.resumeDetail = 'guard still paused';
  clickRowButton(harness, 'run-guard', 'Resume run');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runResume, [{ runId: 'run-guard' }]);
  assert.match(toastText(harness), /Could not resume this run: Memory calls are paused by the usage guard; confirm this usage first: guard still paused/);
  assert.equal(toastText(harness).includes('usage-guard:'), false, '不应把内部 reason code 作为前缀直接展示');
  guardText = nodeText(runRow(harness, 'run-guard'));
  assert.equal(noCjk(guardText), true);
  assert.equal(rowHasButton(harness, 'run-guard', 'Resume run'), true, '被拒绝后仍是可继续的中断运行');
  state.resumeReject = null;
  state.resumeDetail = null;

  // 重新核对仍不明确：英文提示剩余数量，保持阻断。
  state.recheckRemaining = 1;
  clickRowButton(harness, 'run-review', 'Recheck');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runRecheck, [{ runId: 'run-review' }]);
  assert.match(toastText(harness), /Recheck finished, but 1 write result is still uncertain and still need review\./);
  assert.equal(noCjk(toastText(harness)), true);
  reviewText = nodeText(runRow(harness, 'run-review'));
  assert.equal(noCjk(reviewText), true);
  assert.match(reviewText, /Manual review needed: the previous write result is uncertain/);
  assert.equal(rowHasButton(harness, 'run-review', 'Resume run'), false);
  assert.equal(rowHasButton(harness, 'run-review', 'Recheck'), true);
  assert.equal(calls.runResume.length, 1, '重新核对不得触发续跑');

  // 核对完成：阻断消失并出现 Resume run。
  state.recheckRemaining = 0;
  clickRowButton(harness, 'run-review', 'Recheck');
  await harness.flush();
  await harness.flush();
  assert.equal(calls.runRecheck.length, 2);
  assert.match(toastText(harness), /Recheck finished; if nothing else blocks it, you can now resume this run\./);
  reviewText = nodeText(runRow(harness, 'run-review'));
  assert.equal(noCjk(reviewText), true);
  assert.equal(rowHasButton(harness, 'run-review', 'Resume run'), true, '核对清阻断后应立即出现 Resume run');
  assert.equal(rowHasButton(harness, 'run-review', 'Recheck'), false);

  // 放弃：先取消后确认；确认句与结果均英文。
  harness.setConfirm(false);
  clickRowButton(harness, 'run-review', 'Abandon run');
  await harness.flush();
  assert.equal(calls.runAbandon.length, 0, '取消放弃不得调用 run.abandon');
  const abandonConfirm = harness.confirmations.at(-1);
  assert.match(abandonConfirm, /Abandon this run\?/);
  assert.match(abandonConfirm, /marked as failed/);
  assert.match(abandonConfirm, /This cannot be undone\./);
  assert.equal(noCjk(abandonConfirm), true);
  harness.setConfirm(true);
  clickRowButton(harness, 'run-review', 'Abandon run');
  await harness.flush();
  await harness.flush();
  assert.deepEqual(calls.runAbandon, [{ runId: 'run-review' }]);
  assert.match(toastText(harness), /Run abandoned; it will not be continued or recovered\./);
  assert.equal(noCjk(toastText(harness)), true);
  reviewText = nodeText(runRow(harness, 'run-review'));
  assert.match(reviewText, /Failed/);
  assert.equal(noCjk(reviewText), true);
  assert.equal(rowHasButton(harness, 'run-review', 'Resume run'), false);
  assert.equal(rowHasButton(harness, 'run-review', 'Recheck'), false);
  assert.equal(rowHasButton(harness, 'run-review', 'Abandon run'), false);
  assert.equal(calls.usageAck.length, 1, '整条英文链路中只有显式确认花费调用过一次 usage.ack');
  harness.dispose();
});

if (failures.length > 0) {
  console.error('\n' + failures.length + ' UI test(s) failed; ' + passed + ' passed.');
  process.exit(1);
}
console.log('\nUI CLIENT TESTS OK — ' + passed + ' test groups passed.');
