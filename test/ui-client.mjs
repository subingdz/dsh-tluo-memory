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

  function expand(vnode, pathKey, gen) {
    if (vnode === null || vnode === undefined || vnode === true || vnode === false) return null;
    if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode);
    if (Array.isArray(vnode)) {
      const out = [];
      vnode.forEach((v, i) => {
        const c = expand(v, pathKey + '/' + i, gen);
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
      return expand(rendered, pathKey + '.r', gen);
    }
    if (typeof type === 'string') {
      const children = [];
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
        const out = expand(v, basePath + '/' + fallbackIndex + k, gen);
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
      const clean = { ...props };
      delete clean.children;
      return { type, props: clean, children };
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
    window: {
      __ModuleLoader__: { load(def) { loaded = def; } },
      confirm(message) { confirmations.push(message); return confirmAnswer; },
    },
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

  return {
    exports: clientExports, loaded, registered, slotCalls, styleElements, requests, confirmations, timers, document: documentStub,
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
  const calls = { manualSave: [], manualDelete: [], pinSet: [], pinRemove: [], proposalApprove: [], proposalReject: [], proposalDelete: [], runStart: [], sweep: 0, configSave: [] };

  function buildDashboard() {
    const proposals = { pending: 0, approved: 0, rejected: 0 };
    for (const p of state.proposals) proposals[p.status] += 1;
    return makeDashboard(state.config, {
      proposals, ownerTotal: state.manualItems.length, pinsTotal: state.pins.length,
      preview: state.preview, logCount: state.logCount, runs: state.runs,
      configEditable: state.configEditable, configEditReason: state.configEditReason,
      running: state.s2Running, snapshot: state.s2Snapshot,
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

await ta('设置面板全链路：总览、人工记忆 CRUD、置顶、合并审批、反馈、整理运行、遗忘清理', async () => {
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
  assert.deepEqual(tabs.map((t) => nodeText(t).replace(/\d+$/, '')), ['总览', '人工记忆', '置顶', '合并申请', '反馈观察', '整理运行', '遗忘清理', '运行配置']);
  assert.match(nodeText(tree), /有 1 条合并申请等待你审批/);
  assert.match(nodeText(tree), /查看合并申请/);
  assert.match(nodeText(tree), /自动遗忘定时器/);
  assert.match(nodeText(tree), /等待下次/);
  assert.doesNotMatch(nodeText(tree), /自动整理当前未完全开启/);
  assert.match(nodeText(tree), /仍可处理的举旗/);
  assert.match(nodeText(tree), /当前没有仍可处理的待复核\/被举旗记忆/);

  // ---- Manual memories: list, create with empty summary, edit with cleared summary, validation, delete confirm.
  openTab(harness, '人工记忆');
  await harness.flush();
  tree = harness.getTree();
  assert.equal(requestsOf(harness, 'manual.list').length, 1);
  assert.match(nodeText(tree), /人工记忆受硬保护/);
  assert.match(nodeText(tree), /共 1 条人工记忆/);
  assert.match(nodeText(tree), /用户原话：发布前必须亲自确认。/);
  assert.match(nodeText(tree), /人工录入/);
  assert.match(nodeText(tree), /未列入索引/);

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
  assert.match(nodeText(harness.getTree()), /共 2 条人工记忆/);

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
  assert.match(nodeText(harness.getTree()), /共 1 条人工记忆/);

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
  assert.match(toastText(harness), /idle 空闲等待/);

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
  assert.match(msg, /打开自动整理总闸后，idle \/ 积压 \/ 定时会真实调用 LLM 并产生费用/);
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

if (failures.length > 0) {
  console.error('\n' + failures.length + ' UI test(s) failed; ' + passed + ' passed.');
  process.exit(1);
}
console.log('\nUI CLIENT TESTS OK — ' + passed + ' test groups passed.');
