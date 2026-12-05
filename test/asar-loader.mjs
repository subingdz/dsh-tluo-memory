/**
 * ESM 解析钩子：把宿主包（@deepseek-ai/* 与 zod）解析到 app.asar 里的真实安装位置，
 * 从而在仓库内直接跑插件单测，而不必把 300MB 宿主依赖复制进 node_modules。
 * 用法：node --import ./test/asar-loader.mjs test/plugin-smoke.mjs
 * 必须在 Electron 的 node 下运行（ELECTRON_RUN_AS_NODE=1），因为只有它认识 asar 路径。
 */
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

const ASAR_ROOT = pathToFileURL('D:/software/DeepSeek Harness/resources/app.asar/dsh/').href

export async function resolve(specifier, context, nextResolve) {
  const isHost = specifier.startsWith('@deepseek-ai/') || specifier === 'zod' || specifier.startsWith('zod/')
  if (isHost) {
    // 把父模块伪造到 asar/dsh/ 下，Node 就会在那里找到 dsh/node_modules
    return nextResolve(specifier, { ...context, parentURL: ASAR_ROOT + '__host-parent__.js' })
  }
  return nextResolve(specifier, context)
}

register(import.meta.url, import.meta.url)
