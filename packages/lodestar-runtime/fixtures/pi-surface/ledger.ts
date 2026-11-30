import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

interface PiSymbol {
  readonly symbol: string
  readonly status: string
  readonly usedAt?: readonly string[]
}

interface PiPackage {
  readonly version: string
  readonly knownRuntimeExports: readonly string[]
}

interface PiManifest {
  readonly boundary: {
    readonly allowedFiles?: readonly string[]
    readonly allowedTestFiles?: readonly string[]
  }
  readonly symbols: readonly PiSymbol[]
  readonly packages: Readonly<Record<string, PiPackage>>
}

interface PackageJson {
  readonly version: string
  readonly main?: string
  readonly exports?: Readonly<Record<string, string | { readonly import?: string; readonly default?: string }>>
}

export interface PiCheckOptions {
  readonly packageRoot: string
  readonly includeTestSources: boolean
  readonly checkOtherPackages: boolean
}

export interface PiCheckResult {
  readonly problems: readonly string[]
  readonly notes: readonly string[]
}

const toPosix = (path: string): string => path.replaceAll('\\', '/')

function collectSources(dir: string): string[] {
  const files: string[] = []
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

function loadManifest(packageRoot: string): PiManifest {
  return JSON.parse(readFileSync(join(packageRoot, 'fixtures', 'pi-surface', 'pi-surface.json'), 'utf8')) as PiManifest
}

function entryPath(pkg: PackageJson): string {
  const entry = pkg.exports?.['.']
  if (typeof entry === 'string') return entry
  return entry?.import ?? entry?.default ?? pkg.main ?? ''
}

/**
 * 校验 runtime 包的 pi 使用台账。
 *
 * 这是第三方依赖契约检查，不读取/写入运行时状态。
 */
export async function checkPiSurface(options: PiCheckOptions): Promise<PiCheckResult> {
  const { packageRoot } = options
  const workspaceRoot = join(packageRoot, '..', '..')
  const manifest = loadManifest(packageRoot)
  const problems: string[] = []
  const notes: string[] = []

  const localSources = collectSources(join(packageRoot, 'src'))
  if (options.includeTestSources) localSources.push(...collectSources(join(packageRoot, 'test')))

  const localText = new Map(localSources.map((file) => [file, readFileSync(file, 'utf8')]))
  const allowed = new Set([...(manifest.boundary.allowedFiles ?? []), ...(manifest.boundary.allowedTestFiles ?? [])])

  for (const [file, text] of localText) {
    const rel = toPosix(relative(packageRoot, file))
    if (text.includes('@earendil-works/') && !allowed.has(rel)) problems.push(`越界引用 pi：${rel}`)
  }

  for (const item of manifest.symbols.filter((entry) => entry.status === 'forbidden')) {
    for (const [file, text] of localText) {
      if (text.includes(item.symbol)) problems.push(`出现禁止符号 ${item.symbol}：${toPosix(relative(packageRoot, file))}`)
    }
  }

  for (const item of manifest.symbols.filter((entry) => entry.status === 'used')) {
    if (!item.usedAt?.length) {
      problems.push(`used 符号缺少落点：${item.symbol}`)
      continue
    }
    for (const used of item.usedAt) {
      const full = join(packageRoot, used)
      if (!existsSync(full)) {
        problems.push(`落点文件不存在：${used}`)
        continue
      }
      if (!localText.get(full)?.includes(item.symbol)) problems.push(`落点未出现 ${item.symbol}：${used}`)
    }
  }

  if (options.checkOtherPackages) {
    const packagesDir = join(workspaceRoot, 'packages')
    if (existsSync(packagesDir)) {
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
    }
  }

  for (const [name, meta] of Object.entries(manifest.packages)) {
    const dir = join(packageRoot, 'node_modules', name)
    if (!existsSync(dir)) {
      notes.push(`未安装 ${name}，跳过导出对比`)
      continue
    }

    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageJson
    const rel = entryPath(pkg)
    const module = await import(pathToFileURL(join(dir, rel.replace(/^\.\//, ''))).href)
    const actual = Object.keys(module).sort()
    const known = new Set(meta.knownRuntimeExports)
    const added = actual.filter((symbol) => !known.has(symbol))
    const removed = meta.knownRuntimeExports.filter((symbol) => !actual.includes(symbol))

    if (added.length) notes.push(`${name} 新增运行时导出：${added.join(', ')}`)
    if (removed.length) problems.push(`${name} 移除运行时导出：${removed.join(', ')}`)
    if (pkg.version !== meta.version) problems.push(`${name} 版本 ${meta.version} → ${pkg.version}，请更新台账`)
  }

  return { problems, notes }
}
