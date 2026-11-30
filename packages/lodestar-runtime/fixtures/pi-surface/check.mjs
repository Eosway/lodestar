#!/usr/bin/env node
/**
 * pi 使用台账校验（包内自管）。
 *
 * 在工作目录为 packages/lodestar-runtime 时运行：
 *   pnpm --filter @eosway/lodestar-runtime run check:pi
 *
 * 检查项：
 *   1. 本包内 pi 只允许出现在 allowedFiles / allowedTestFiles
 *   2. 其他包不得 import pi
 *   3. forbidden 符号不得出现在本包源码里
 *   4. used 符号必须在声明的落点文件中出现
 *   5. 上游运行时导出与台账快照对比；版本变化必须同步更新台账
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

const pkgRoot = process.cwd()
const workspaceRoot = join(pkgRoot, '..', '..')
const manifest = JSON.parse(readFileSync(join(pkgRoot, 'fixtures', 'pi-surface', 'pi-surface.json'), 'utf8'))

const problems = []
const notes = []

const toPosix = (path) => path.replaceAll('\\', '/')

function collectSources(dir) {
  const files = []
  if (!existsSync(dir)) return files

  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name !== 'node_modules' && name !== 'dist' && name !== 'fixtures') files.push(...collectSources(full))
      continue
    }
    if (name.endsWith('.ts') || name.endsWith('.mts')) files.push(full)
  }

  return files
}

// 1 + 3 + 4：包内检查
const localSources = [...collectSources(join(pkgRoot, 'src')), ...collectSources(join(pkgRoot, 'test'))]
const localText = new Map(localSources.map((file) => [file, readFileSync(file, 'utf8')]))
const allowed = new Set([...(manifest.boundary.allowedFiles ?? []), ...(manifest.boundary.allowedTestFiles ?? [])])

for (const [file, text] of localText) {
  const rel = toPosix(relative(pkgRoot, file))
  if (text.includes('@earendil-works/') && !allowed.has(rel)) {
    problems.push(`越界引用 pi：${rel}`)
  }
}

for (const item of manifest.symbols.filter((entry) => entry.status === 'forbidden')) {
  for (const [file, text] of localText) {
    if (text.includes(item.symbol)) {
      problems.push(`出现禁止符号 ${item.symbol}：${toPosix(relative(pkgRoot, file))}`)
    }
  }
}

for (const item of manifest.symbols.filter((entry) => entry.status === 'used')) {
  if (!item.usedAt?.length) {
    problems.push(`used 符号缺少落点：${item.symbol}`)
    continue
  }
  for (const used of item.usedAt) {
    const full = join(pkgRoot, used)
    if (!existsSync(full)) {
      problems.push(`落点文件不存在：${used}`)
      continue
    }
    if (!localText.get(full)?.includes(item.symbol)) {
      problems.push(`落点未出现 ${item.symbol}：${used}`)
    }
  }
}

// 2：其他包不得引入 pi
const packagesDir = join(workspaceRoot, 'packages')
for (const name of readdirSync(packagesDir)) {
  if (name === 'lodestar-runtime') continue
  const dir = join(packagesDir, name)
  if (!statSync(dir).isDirectory()) continue

  for (const file of collectSources(dir)) {
    if (readFileSync(file, 'utf8').includes('@earendil-works/')) {
      problems.push(`其他包引入了 pi：${toPosix(relative(workspaceRoot, file))}`)
    }
  }
}

// 5：导出与版本对比
for (const [name, meta] of Object.entries(manifest.packages)) {
  const dir = join(pkgRoot, 'node_modules', name)
  if (!existsSync(dir)) {
    notes.push(`未安装 ${name}，跳过导出对比`)
    continue
  }

  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const entry = pkg.exports?.['.']
  const rel = (typeof entry === 'string' ? entry : (entry?.import ?? entry?.default)) ?? pkg.main
  const module = await import(pathToFileURL(join(dir, String(rel).replace(/^\.\//, ''))).href)
  const actual = Object.keys(module).sort()

  const known = new Set(meta.knownRuntimeExports)
  const added = actual.filter((symbol) => !known.has(symbol))
  const removed = meta.knownRuntimeExports.filter((symbol) => !actual.includes(symbol))

  if (added.length) notes.push(`${name} 新增运行时导出：${added.join(', ')}`)
  if (removed.length) problems.push(`${name} 移除运行时导出：${removed.join(', ')}`)
  if (pkg.version !== meta.version) problems.push(`${name} 版本 ${meta.version} → ${pkg.version}，请更新台账`)
}

if (notes.length) {
  console.log('提示：')
  for (const note of notes) console.log(`  · ${note}`)
}

if (problems.length) {
  console.error('失败：')
  for (const problem of problems) console.error(`  × ${problem}`)
  process.exit(1)
}

console.log('pi 使用台账校验通过')
