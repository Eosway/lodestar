/** v2 runtime 只读辅助：仓库标识、构建新鲜度与 v2 夹具加载。 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { prepareFixtureDocument } from '../domain/fixture-v2.mjs'

/** 取仓库短 sha；不是 git 工作树时回 `unknown`（不抛：跑批不该因为取不到 sha 而停下）。 */
export function headSha(root) {
  const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' })
  const sha = (result.stdout ?? '').trim()
  return sha.length > 0 ? sha : 'unknown'
}

/** Server 的两个公开入口产物；testing 与 governed 各自需要独立检查存在与新鲜度。 */
export const SERVER_DUAL_ENTRY_DIST_FILES = Object.freeze(['apps/server/dist/testing.js', 'apps/server/dist/governed.js'])

/** persistence 公开 sqlite 入口的产物；D2 活跃迁移必须独立检查存在与新鲜度。 */
export const PERSISTENCE_DIST_ENTRY = 'packages/lodestar-persistence/dist/index.js'
export const PERSISTENCE_SOURCE_DIR = 'packages/lodestar-persistence/src'

/**
 * dist 是否比 src 旧。判据是「有 src 文件的 mtime 严格晚于入口文件」——
 * 只比目录 mtime 会漏掉「改了文件但目录没动」的情况。
 */
export function needsBuild({ root, entry = 'apps/server/dist/main.js', srcDir = 'apps/server/src' }) {
  const entryPath = resolve(root, entry)
  if (!existsSync(entryPath)) return true
  const entryMtime = statSync(entryPath).mtimeMs
  const srcPath = resolve(root, srcDir)
  if (!existsSync(srcPath)) return false
  const stack = [srcPath]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const name of readdirSync(current)) {
      const path = join(current, name)
      const stats = statSync(path)
      if (stats.isDirectory()) {
        stack.push(path)
        continue
      }
      if (stats.mtimeMs > entryMtime) return true
    }
  }
  return false
}

/**
 * 读一条 case 的夹具：先看 `<fixtures>/routes.json`（一 case 一份），再退到 `<fixtures>/<caseId>/routes.json`。
 * v2 文档经共享加载器校验后交给 v2 stub 状态引擎；缺少夹具返回既有缺口 marker（format:'v1'、空 value、routeCount:0），
 * 由调用方按“非 v2 夹具”fail-closed，不伪造可用 v2 夹具。
 */
export function loadCaseFixture(fixturesDir, caseId, fixtureRef) {
  const candidates = [join(fixturesDir, 'routes.json'), join(fixturesDir, String(fixtureRef ?? caseId), 'routes.json')]
  const routesPath = candidates.find((candidate) => existsSync(candidate))
  if (routesPath === undefined) return { format: 'v1', value: [], routeCount: 0 }
  const parsed = JSON.parse(readFileSync(routesPath, 'utf8'))
  const prepared = prepareFixtureDocument(parsed)
  if (prepared.format === 'invalid') throw new Error(`routes.json 形状不对：${routesPath}`)
  return prepared
}
