/**
 * S1 A/B 验证脚本（ARCHITECTURE 第 9 节）。
 *
 * 同一批会话、三种模式各跑一遍，输出成本与产出量对比表。
 * 不接真模型时用 --dry 生成"模式×轮次"的物料与估算 token，验证口径一致。
 *
 * 用法（需要 node >= 24 读多帧 zstd）：
 *   ELECTRON_RUN_AS_NODE=1 "<dsh exe>" test/ab.mjs --dry --sessions 20
 *   ELECTRON_RUN_AS_NODE=1 "<dsh exe>" test/ab.mjs --live --sessions 5
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { collectTurns, buildClean, buildRough, buildFull, clampMaterial, isEmptyTurn } from '../src/util/session-material.js'

const argv = process.argv.slice(2)
const opt = (name, def) => {
  const i = argv.indexOf('--' + name)
  if (i < 0) return def
  const v = argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}
const DRY = opt('dry', false) === true
const LIMIT = Number(opt('sessions', 20)) || 20

/** 与 p33.js 一致的 token 口径：CJK 0.62，其他 0.27。 */
function estTokens(text) {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff)) cjk++
    else other++
  }
  return Math.round(cjk * 0.62 + other * 0.27)
}

function inflate(p) {
  const b = fs.readFileSync(p)
  const out = []
  let i = 0
  while (i < b.length) {
    if (!(b[i] === 0x28 && b[i + 1] === 0xb5 && b[i + 2] === 0x2f && b[i + 3] === 0xfd)) {
      i++
      continue
    }
    let j = i + 4
    while (j + 3 < b.length) {
      if (b[j] === 0x28 && b[j + 1] === 0xb5 && b[j + 2] === 0x2f && b[j + 3] === 0xfd) break
      j++
    }
    try {
      out.push(zlib.zstdDecompressSync(b.subarray(i, j)))
    } catch {
      /* skip bad frame */
    }
    i = j
  }
  return Buffer.concat(out).toString('utf8')
}

function loadEvents(file) {
  const events = []
  for (const line of inflate(file).split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      /* skip */
    }
  }
  return events
}

const root = path.join(process.env.USERPROFILE || process.env.HOME, '.dsh', 'sessions')
if (!fs.existsSync(root)) {
  console.error('sessions root not found: ' + root)
  process.exit(1)
}
const files = []
;(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name === 'session.v4.jsonl.zstd') files.push(p)
  }
})(root)

const SYSTEM_TOK = 600
const OUT_TOK = 250

/** 三种模式的物料与调用次数（与 hooks.js 的 materialFn 一致）。 */
const MODES = {
  eco: { builds: [['②-eco', buildRough]], calls: 1, note: '② 程序粗筛不调模型，① 吃加强粗筛料' },
  default: { builds: [['②', buildClean], ['①', buildClean]], calls: 2, note: '①② 都调，干净视图' },
  enhance: { builds: [['②', buildFull], ['①', buildFull]], calls: 2, note: '①② 都调，整轮原文' },
}

const rows = []
let scanned = 0
for (const f of files) {
  if (scanned >= LIMIT) break
  let events
  try {
    events = loadEvents(f)
  } catch (e) {
    console.error('read fail ' + f + ' :: ' + e.message)
    continue
  }
  const turns = collectTurns(events)
  if (!turns.length) continue
  scanned++
  for (const t of turns) {
    const rec = { file: path.basename(path.dirname(f)), turn: t.turn, reason: t.reason }
    for (const [mode, cfg] of Object.entries(MODES)) {
      let payloadTok = 0
      for (const [, build] of cfg.builds) {
        const material = clampMaterial(build(t), 24000)
        payloadTok += estTokens(material)
      }
      rec[mode] = payloadTok + cfg.calls * (SYSTEM_TOK + OUT_TOK)
      rec[mode + '_payload'] = payloadTok
    }
    rec.hasHuman = t.events.some((e) => e.type === 'user/message' && e.data?.source?.kind === 'user')
    rec.hasWrite = t.events.some((e) => e.type === 'tool/call' && ['write', 'edit', 'apply_patch'].includes(e.data?.name))
    rec.hasError = t.events.some((e) => e.type === 'tool/result' && /error|exception|traceback|failed|失败|报错/i.test(JSON.stringify(e.data?.message ?? e.data)))
    // R2 只属于节能模式：整轮拼不出一个字才跳过。默认/增强一律交模型判，不按内容跳轮。
    rec.ecoSkip = isEmptyTurn(t)
    rows.push(rec)
  }
}

function pct(a, b) {
  return ((a - b) / b) * 100
}
function fmt(n) {
  return n.toLocaleString('en-US')
}

// 各模式的覆盖不同：eco 跳过空轮，default/enhance 一律处理（只有 R1 水位能挡）。
const totals = { eco: 0, default: 0, enhance: 0 }
const calls = { eco: 0, default: 0, enhance: 0 }
for (const r of rows) {
  for (const m of Object.keys(totals)) {
    if (m === 'eco' && r.ecoSkip) continue
    totals[m] += r[m]
    calls[m] += MODES[m].calls
  }
}
const ecoSkipped = rows.filter((r) => r.ecoSkip).length

console.log('')
console.log('=== Tluo Memory · S1 A/B（' + (DRY ? 'dry 口径' : 'live') + '） ===')
console.log('扫描会话 ' + scanned + ' 个，轮次 ' + rows.length + '，节能模式空轮跳过 ' + ecoSkipped + '（默认/增强不跳）')
console.log('')
console.log('模式        调用/轮   物料 tok    总 tok        相对 default')
for (const [m, cfg] of Object.entries(MODES)) {
  const rel = m === 'default' ? '基准' : (pct(totals[m], totals.default) >= 0 ? '+' : '') + pct(totals[m], totals.default).toFixed(1) + '%'
  console.log(
    m.padEnd(12) + String(cfg.calls).padEnd(10) + fmt(totals[m] - calls[m] * (SYSTEM_TOK + OUT_TOK)).padEnd(12) + fmt(totals[m]).padEnd(14) + rel,
  )
}
console.log('')
for (const [m, cfg] of Object.entries(MODES)) console.log('  ' + m + '：' + cfg.note)
console.log('')
console.log('口径：system ' + SYSTEM_TOK + ' tok/次调用，输出 ' + OUT_TOK + ' tok/次调用，物料上限 24000 字符。')

if (!DRY) {
  const out = path.join(process.cwd(), 'ab-result.json')
  fs.writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), scanned, turns: rows.length, ecoSkipped, totals, calls, rows }, null, 2))
  console.log('\n明细已写入 ' + out)
}
