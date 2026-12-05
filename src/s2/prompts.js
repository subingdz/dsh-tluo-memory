/**
 * 提示词加载。四份 md 放在 src/prompts/ 下，随包发布（package.json 的 files 已含 src）。
 * 用 readFileSync + import.meta.url 定位，不依赖 cwd——插件的 cwd 是用户工作区。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROMPTS = join(HERE, '..', 'prompts')

const cache = new Map()

function load(name) {
  if (cache.has(name)) return cache.get(name)
  const text = readFileSync(join(PROMPTS, name), 'utf8')
  cache.set(name, text)
  return text
}

export function loadPersona() {
  return load('s2-persona.md')
}

export function loadScan() {
  return load('s2-scan.md')
}

export function loadMerge() {
  return load('s2-merge.md')
}

export function loadTidy() {
  return load('s2-tidy.md')
}
