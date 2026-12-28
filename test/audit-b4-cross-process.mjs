/**
 * B4 跨进程耐久性验收：使用宿主真实 JsonStorageBackend + DomainFacility，
 * 在真正独立的操作系统进程之间验证 running → interrupted → 续领 → reported → boot completed。
 * 必须用 Electron-as-node 运行，以便解析 app.asar 内的宿主包：
 *   $env:ELECTRON_RUN_AS_NODE='1'
 *   & 'D:\software\DeepSeek Harness\DeepSeek Harness.exe' --import ./test/asar-loader.mjs test/audit-b4-cross-process.mjs
 * 子进程在关键持久写入后被父进程强制终止（不是优雅关闭），父进程只读回真实落盘事实。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const LOADER = pathToFileURL(fileURLToPath(new URL('./asar-loader.mjs', import.meta.url))).href
const RUN_ID = 'b4-cross-real-run'

async function openRealDomain(root) {
  const { JsonStorageBackend } = await import('@deepseek-ai/dsh-storage-json')
  const { DomainFacility } = await import('@deepseek-ai/dsh-storage-domain')
  const { domainSpec } = await import('../src/domain.js')
  const { TABLES } = await import('../src/schema.js')
  const { Store } = await import('../src/store.js')
  const { emptyLedger } = await import('../src/s2/ledger.js')
  const backend = new JsonStorageBackend(root)
  const ctx = {
    storage: { backend: new Map([['json', backend]]) },
    logger: { error: (...a) => console.error(...a), info: () => {}, warn: () => {} },
  }
  const facility = new DomainFacility(ctx, { backend: 'json' })
  const domain = await facility.open(domainSpec)
  const tables = {}
  for (const name of Object.keys(TABLES)) tables[name] = domain.table(name)
  const store = new Store(tables)
  return {
    store,
    emptyLedger,
    async close() {
      try { await domain.close() } finally { await backend.close() }
    },
  }
}

function initialRun(emptyLedger, now) {
  return {
    id: RUN_ID,
    trigger: 'timer',
    role: 'timer',
    scope: 'timer',
    status: 'running',
    detail: null,
    findings: 0,
    changes: 0,
    scan: null,
    side: null,
    usage: null,
    startedAt: now,
    endedAt: null,
    origin: 'auto',
    batch: null,
    task: {
      role: 'timer',
      scope: 'timer',
      cwd: '',
      sessionIds: [],
      revisions: {},
      pending: [],
      batch: null,
    },
    resume: {
      version: 1,
      attempts: 1,
      stopReason: null,
      interruptedAt: null,
      blockedBy: null,
      lease: { attempt: 1, owner: 'proc-seed', since: now },
      completion: null,
      finalizedAt: null,
    },
    ledger: emptyLedger({ runId: RUN_ID, taskSessionId: 'task-cross', role: 'timer' }),
  }
}

async function child(phase, root) {
  const { store, emptyLedger, close } = await openRealDomain(root)
  try {
    if (phase === 'seed') {
      const now = Date.now()
      await store.runs.put(RUN_ID, initialRun(emptyLedger, now))
      console.log('B4_READY seed')
      setInterval(() => {}, 5000)
      return
    }
    if (phase === 'interrupt-after-claim') {
      const now = Date.now()
      const boot = await store.reconcileRunsOnBoot({ now })
      assert.equal(boot.interrupted, 1, JSON.stringify(boot))
      const before = store.runs.get(RUN_ID)
      assert.equal(before.status, 'interrupted')
      assert.equal(before.resume.lease, null)
      const claimed = await store.claimRunResume(RUN_ID, { owner: 'proc-attempt-2', mode: 'manual', now })
      assert.equal(claimed.ok, true, JSON.stringify(claimed))
      assert.equal(claimed.attempt, 2)
      await assert.rejects(
        () => store.updateRunLedgerForAttempt(RUN_ID, 1, (l) => ({ ...l, changes: 99 })),
        (err) => err?.code === 'STALE_ATTEMPT',
      )
      await store.updateRunLedgerForAttempt(RUN_ID, 2, (l) => ({ ...l, changes: 1 }))
      const stopped = await store.markRunInterrupted(RUN_ID, 2, {
        reason: 'process-killed-after-write', now, blockedBy: null, detail: 'cross-process interruption',
      })
      assert.equal(stopped.ok, true, JSON.stringify(stopped))
      await close()
      console.log('B4_CROSS ' + JSON.stringify({ phase, ok: true, attempts: 2 }))
      return
    }
    if (phase === 'report-and-hang') {
      const now = Date.now()
      const boot = await store.reconcileRunsOnBoot({ now })
      assert.equal(boot.interrupted, 0, JSON.stringify(boot))
      const before = store.runs.get(RUN_ID)
      assert.equal(before.status, 'interrupted')
      assert.equal(before.resume.attempts, 2)
      assert.equal(before.ledger.changes, 1)
      const claimed = await store.claimRunResume(RUN_ID, { owner: 'proc-attempt-3', mode: 'manual', now })
      assert.equal(claimed.ok, true, JSON.stringify(claimed))
      assert.equal(claimed.attempt, 3)
      const at = Date.now()
      await store.updateRunLedgerForAttempt(RUN_ID, 3, (l) => ({
        ...l,
        phase: 'reported',
        report: { summary: 'completed in an earlier process', skipped: '', at },
        changes: 4,
        usage: {
          calls: 3, tokens: 300, inputTokens: 200, outputTokens: 100,
          cacheReadTokens: 0, cacheWriteTokens: 0,
        },
      }))
      // 持久化完成后停在这里，父进程会直接杀死进程；没有 graceful close/finishRunAttempt。
      console.log('B4_READY report')
      setInterval(() => {}, 5000)
      return
    }
    if (phase === 'verify') {
      const now = Date.now()
      const boot = await store.reconcileRunsOnBoot({ now })
      assert.equal(boot.reported, 1, JSON.stringify(boot))
      const row = store.runs.get(RUN_ID)
      assert.equal(row.status, 'completed')
      assert.equal(row.detail, 'completed in an earlier process')
      assert.equal(row.changes, 4)
      assert.equal(row.usage.calls, 3)
      assert.equal(row.usage.tokens, 300)
      assert.equal(row.resume.attempts, 3)
      assert.equal(row.resume.lease, null)
      assert.ok(row.resume.finalizedAt > 0)
      assert.equal(row.endedAt, row.ledger.report.at)
      assert.equal(row.ledger.phase, 'reported')
      const again = await store.reconcileRunsOnBoot({ now: now + 10 })
      assert.equal(again.reported, 0, JSON.stringify(again))
      assert.equal(again.interrupted, 0)
      const claim = await store.claimRunResume(RUN_ID, { owner: 'late', mode: 'manual', now })
      assert.equal(claim.ok, false)
      assert.equal(claim.reason, 'not-resumable')
      await assert.rejects(
        () => store.updateRunLedgerForAttempt(RUN_ID, 3, (l) => ({ ...l, changes: 100 })),
        (err) => err?.code === 'STALE_ATTEMPT',
      )
      const staleFinish = await store.finishRunAttempt(RUN_ID, 3, { status: 'failed' })
      assert.equal(staleFinish.ok, false)
      assert.equal(staleFinish.reason, 'stale-attempt')
      await close()
      console.log('B4_CROSS ' + JSON.stringify({ phase, ok: true, attempts: row.resume.attempts, changes: row.changes }))
      return
    }
    throw new Error('unknown phase ' + phase)
  } catch (err) {
    try { await close() } catch {}
    throw err
  }
}

function parseChild(stdout, stderr, code, label) {
  const line = stdout.split(/\r?\n/).find((s) => s.startsWith('B4_CROSS '))
  if (code !== 0 || !line) {
    throw new Error(`${label} exited ${code}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`)
  }
  return JSON.parse(line.slice('B4_CROSS '.length))
}

function runChild(phase, root) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  const r = spawnSync(process.execPath, ['--import', LOADER, SELF, '--child', phase, root], {
    env,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  })
  if (r.error) throw r.error
  return parseChild(r.stdout || '', r.stderr || '', r.status, phase)
}

function runAndKillAfterReady(phase, root) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    const cp = spawn(process.execPath, ['--import', LOADER, SELF, '--child', phase, root], {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let ready = false
    let settled = false
    const timer = setTimeout(() => fail(new Error(`${phase} did not become ready in 30s\n${out}\n${err}`)), 30000)
    const cleanup = () => { clearTimeout(timer) }
    const fail = (e) => {
      if (settled) return
      settled = true
      cleanup()
      try { cp.kill('SIGKILL') } catch {}
      reject(e)
    }
    cp.stdout.setEncoding('utf8')
    cp.stderr.setEncoding('utf8')
    cp.stdout.on('data', (d) => {
      out += d
      if (!ready && out.includes('B4_READY ')) {
        ready = true
        try { cp.kill('SIGKILL') } catch (e) { fail(e) }
      }
    })
    cp.stderr.on('data', (d) => { err += d })
    cp.on('error', fail)
    cp.on('exit', (code, signal) => {
      if (settled) return
      if (!ready) return fail(new Error(`${phase} exited before ready code=${code} sig=${signal}\n${out}\n${err}`))
      settled = true
      cleanup()
      resolve({ code, signal, ready: true })
    })
  })
}

async function parent() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tluo-b4-cross-'))
  const results = []
  try {
    let killed = await runAndKillAfterReady('seed', root)
    assert.equal(killed.ready, true)
    results.push('seed durable put → killed before close')

    let r = runChild('interrupt-after-claim', root)
    assert.equal(r.ok, true)
    results.push('new process reconciled interrupted, claimed attempt 2, stale attempt 1 fenced, persisted progress')

    killed = await runAndKillAfterReady('report-and-hang', root)
    assert.equal(killed.ready, true)
    results.push('process 3 claimed attempt 3, wrote ledger phase=reported → killed without finishRunAttempt')

    r = runChild('verify', root)
    assert.equal(r.ok, true)
    results.push('new process finalized reported run to completed without model request; idempotent boot; stale writes fenced')
    console.log('B4 CROSS-PROCESS TESTS OK — ' + results.length + ' stages')
    for (const s of results) console.log('  ok  ' + s)
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  }
}

if (process.argv.includes('--child')) {
  const i = process.argv.indexOf('--child')
  child(process.argv[i + 1], process.argv[i + 2]).catch((err) => {
    console.error(err && err.stack ? err.stack : err)
    process.exit(1)
  })
} else {
  parent().then(() => process.exit(0)).catch((err) => {
    console.error(err && err.stack ? err.stack : err)
    process.exit(1)
  })
}
