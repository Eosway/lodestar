#!/usr/bin/env node
/**
 * 守卫：`pnpm typecheck` 的测试项目清单不能静默过期。
 *
 * 每个含 `test/` 的包都需要一个 `tsconfig.test.json`，测试代码才会进类型检查。而
 * `tsc -b` 不接受 glob（TS 6.0.3 对通配路径报 TS5083），只能把路径一条条写进根脚本。
 * 手写清单一旦漏项，那个包的测试就永不进类型检查，门禁照样全绿——恰好是这套门禁要防
 * 的事，所以让清单本身被校验。
 *
 * 规则：workspace 里每个含 `test/` 的包必须
 *   ① 有 `tsconfig.test.json`；
 *   ② 该路径出现在根 `package.json` 的 `typecheck` 命令里。
 * 反向也查：命令里列出的路径必须真实存在，避免删包后留下死路径。
 *
 * 用法：`node scripts/check-test-projects.mjs`（由根 `typecheck` 脚本首先调用）。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const TEST_CONFIG = 'tsconfig.test.json'

const toPosix = (path) => path.split(sep).join('/')

/** 支持 `dir/*`（扫子目录）与 `dir/name`（单个包）两种写法；其他模式宁可报错，也不要少检查。 */
function expandPattern(pattern) {
  const negated = pattern.startsWith('!')
  const value = (negated ? pattern.slice(1) : pattern).replace(/\/+$/, '')
  if (value.includes('*')) {
    const match = /^([^*]+)\/\*$/.exec(value)
    if (!match) {
      throw new Error(`无法解析 workspace 模式「${pattern}」：通配只支持形如 dir/* 的写法`)
    }
    return { kind: 'children', dir: match[1], negated }
  }
  return { kind: 'exact', dir: value, negated }
}

async function readWorkspacePatterns() {
  const text = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const patterns = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s+-\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    patterns.push(match[1].replace(/^'(.*)'$/, '$1'))
  }
  return patterns.map(expandPattern)
}

async function listWorkspacePackages() {
  const patterns = await readWorkspacePatterns()
  const excluded = new Set(patterns.filter((pattern) => pattern.negated).map((pattern) => pattern.dir))

  const packages = new Map()
  for (const pattern of patterns) {
    if (pattern.negated) continue
    const packageDirs =
      pattern.kind === 'exact'
        ? [pattern.dir]
        : await readdir(join(root, pattern.dir), { withFileTypes: true }).then(
            (entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => toPosix(join(pattern.dir, entry.name))),
            () => []
          )
    for (const packageDir of packageDirs) {
      if (excluded.has(packageDir)) continue
      const isPackage = await stat(join(root, packageDir, 'package.json')).then(
        () => true,
        () => false
      )
      if (isPackage) packages.set(packageDir, join(root, packageDir))
    }
  }
  return [...packages.entries()].sort(([left], [right]) => left.localeCompare(right))
}

/** 目录或文件存在且不是空目录。 */
async function existsWithContent(path) {
  try {
    const info = await stat(path)
    if (info.isFile()) return true
    const entries = await readdir(path, { recursive: true, withFileTypes: true })
    return entries.some((entry) => entry.isFile())
  } catch {
    return false
  }
}

async function main() {
  const { typecheck } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).scripts ?? {}
  if (typeof typecheck !== 'string') {
    console.error('根 package.json 里没有 typecheck 脚本，守卫无法校验测试项目清单。')
    process.exitCode = 1
    return
  }

  const packages = await listWorkspacePackages()
  const problems = []
  const covered = []

  for (const [relPackage, absPackage] of packages) {
    const hasTests = await existsWithContent(join(absPackage, 'test'))
    const configPath = `${relPackage}/${TEST_CONFIG}`
    const hasConfig = await existsWithContent(join(absPackage, TEST_CONFIG))
    const listed = typecheck.includes(configPath)

    if (hasTests && !hasConfig) problems.push(`${relPackage} 有 test/ 但没有 ${TEST_CONFIG}`)
    if (hasTests && !listed) problems.push(`${relPackage} 有 test/ 却没登记进 typecheck（应是 ${configPath}）`)
    if (listed && !hasConfig) problems.push(`${relPackage} 在 typecheck 里登记了 ${configPath}，但文件不存在`)
    if (hasTests && hasConfig && listed) covered.push(relPackage)
  }

  for (const match of typecheck.matchAll(/((?:packages|apps)\/[^\s"']+\/tsconfig\.test\.json)/g)) {
    const listedPath = match[1]
    const packageDir = listedPath.slice(0, -`/${TEST_CONFIG}`.length)
    if (!packages.some(([relPackage]) => relPackage === packageDir)) {
      problems.push(`typecheck 里的 ${listedPath} 指向不存在的 workspace 包`)
    }
  }

  if (problems.length > 0) {
    console.error('测试门禁清单不一致：')
    for (const problem of problems) console.error(`  - ${problem}`)
    console.error('修法：给缺的包补 tsconfig.test.json，并把它登记进 package.json 的 typecheck 命令。')
    process.exitCode = 1
    return
  }

  console.log(`测试门禁覆盖 ${covered.length} 个带 test/ 的包：${covered.join('、')}`)
}

await main()
