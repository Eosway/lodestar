import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { needsBuild, PERSISTENCE_DIST_ENTRY, PERSISTENCE_SOURCE_DIR, SERVER_DUAL_ENTRY_DIST_FILES } from '../runtime/shared.mjs'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export const REQUIRED_EVAL_DIST_FILES = Object.freeze([
  'apps/server/dist/index.js',
  'apps/server/dist/main.js',
  ...SERVER_DUAL_ENTRY_DIST_FILES,
  'packages/lodestar-runtime/dist/index.js',
  'packages/lodestar-capset/dist/index.js',
  'packages/lodestar-capset/dist/node/index.js',
  PERSISTENCE_DIST_ENTRY,
  'packages/lodestar-spec/dist/index.js',
  'packages/lodestar-spec/dist/schemas/capset.schema.json',
  'packages/lodestar-spec/dist/schemas/tool.schema.json',
  'packages/lodestar-spec/dist/schemas/binding.schema.json',
])

/**
 * P3：默认 eval:selftest 的 dist 前置硬失败。缺文件或 src 比 dist 新都直接抛错（非 skip），
 * 明确提示先 `pnpm build`；不自动构建、不写 dist。仅供测试调用，不影响 lint/--plan。
 */
export function assertEvalDistReady({ root = REPO_ROOT } = {}) {
  const missing = REQUIRED_EVAL_DIST_FILES.filter((relativePath) => !existsSync(join(root, relativePath)))
  if (missing.length > 0) {
    throw new Error(`eval selftest requires built dist files: missing ${missing.join(', ')}；请先运行 pnpm build（不会自动构建或静默跳过）`)
  }
  const stale = []
  if (needsBuild({ root })) stale.push('apps/server/dist/main.js')
  for (const relativePath of SERVER_DUAL_ENTRY_DIST_FILES) {
    if (needsBuild({ root, entry: relativePath })) stale.push(relativePath)
  }
  if (needsBuild({ root, entry: 'packages/lodestar-runtime/dist/index.js', srcDir: 'packages/lodestar-runtime/src' })) {
    stale.push('packages/lodestar-runtime/dist/index.js')
  }
  for (const relativePath of ['packages/lodestar-capset/dist/index.js', 'packages/lodestar-capset/dist/node/index.js']) {
    if (needsBuild({ root, entry: relativePath, srcDir: 'packages/lodestar-capset/src' })) stale.push(relativePath)
  }
  if (needsBuild({ root, entry: PERSISTENCE_DIST_ENTRY, srcDir: PERSISTENCE_SOURCE_DIR })) {
    stale.push(PERSISTENCE_DIST_ENTRY)
  }
  if (needsBuild({ root, entry: 'packages/lodestar-spec/dist/index.js', srcDir: 'packages/lodestar-spec/src' })) {
    stale.push('packages/lodestar-spec/dist/index.js')
  }
  if (stale.length > 0) {
    throw new Error(`eval selftest requires fresh dist artifacts; stale ${stale.join(', ')}；请先运行 pnpm build（不会自动构建或静默跳过）`)
  }
}
