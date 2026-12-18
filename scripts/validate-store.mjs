/**
 * 存储全量校验（ARCHITECTURE 8.1.1 迁移纪律 F3）。
 *
 * 用途：任何改 schema / 升 DOMAIN_VERSION 之前，先拿真实存储文件跑一遍，
 * 失败数必须是 0 才能上线。因为 domain 声明了 `invalidRecords: 'backup-and-skip'`，
 * 一条过不了校验的记录会被备份并跳过——看起来像"数据丢了"，排查起来极贵。
 *
 * 用法（必须用 Electron 的 node，系统 node 解析不到 asar 里的 zod）：
 *   $env:ELECTRON_RUN_AS_NODE=1
 *   & "D:\software\DeepSeek Harness\DeepSeek Harness.exe" --import ./test/asar-loader.mjs scripts/validate-store.mjs
 *
 * 不改任何文件，只读 + 打印。
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { TABLES } from '../src/schema.js'

const file = process.argv[2] || join(homedir(), '.dsh', 'storages', 'tluo_memory.json')
const raw = JSON.parse(await readFile(file, 'utf8'))
const tables = raw?.tables ?? raw

let failedTotal = 0
let recordTotal = 0

console.log(`file: ${file}`)
for (const [name, spec] of Object.entries(TABLES)) {
  const bucket = tables[name]
  if (!bucket) {
    console.log(`${name.padEnd(10)} (missing)`)
    continue
  }
  const entries = Object.entries(bucket)
  recordTotal += entries.length
  let failed = 0
  for (const [key, value] of entries) {
    const parsed = spec.valueSchema.safeParse(value)
    if (parsed.success) continue
    failed++
    if (failed <= 3) {
      const issue = parsed.error.issues[0]
      console.log(`  ! ${name}/${key}: ${issue?.path?.join('.') || '?'} ${issue?.message || 'invalid'}`)
    }
  }
  failedTotal += failed
  console.log(`${name.padEnd(10)} ${String(entries.length).padStart(6)} records  ${failed === 0 ? 'ok' : `${failed} FAILED`}`)
}

console.log(`total: ${recordTotal} records, ${failedTotal} failed`)
process.exit(failedTotal === 0 ? 0 : 1)
