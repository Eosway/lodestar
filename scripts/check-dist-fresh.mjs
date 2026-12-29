#!/usr/bin/env node
/**
 * 守卫：artifact contract 运行前的 dist 新鲜度检查（只读；不自动构建、不 skip、不删除文件）。
 *
 * 用法：`node scripts/check-dist-fresh.mjs <package-name-or-dir> [...]`
 *   - `<package-name>` 可为 workspace 包名（如 @eosway/lodestar-runtime）或包目录（如 packages/lodestar-runtime）。
 *   - 收集 `package.json` 的 `main`、`types` 与 `exports` 的**全部字符串目标**（含 import/default/require/types 等条件、
 *     子路径与通配目标，递归遍历嵌套条件对象）。另要求根条目 `dist/index.js` 存在。Server 仅导出 governed 子路径，并检查无宿主的 `dist/main.js`。
 *   - dist 下的具体目标逐个验证：存在，且 mtime ≥ 该包 `src/**`、`package.json`、`tsdown.config.ts` 的最新 mtime。
 *     非 dist 目标（如 `./package.json`）只验证存在。
 *   - 通配目标（如 spec `./schemas/*` → `./dist/schemas/*`）按对应 `src/schemas/**` 的每个文件验证镜像产物存在且新鲜；
 *     不能只凭 dist 里某个最新文件整体放过。镜像产物（tsdown `copy` 会保留源 mtime）逐个与其自己的源镜像文件比较：
 *     必须存在、mtime ≥ 对应源文件 mtime、且字节内容一致（比"不早于 package.json"更准确地判定"该镜像是否跟上源文件"）。
 *   - 任何缺失/陈旧/越界/无法映射的通配目标 → exit 1 并提示先执行 `pnpm build`。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const toPosix = (path) => path.split(sep).join('/')
const iso = (ms) => new Date(ms).toISOString()

function walkFiles(dir, accept = () => true) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(path, accept))
    else if (entry.isFile() && accept(path)) out.push(path)
  }
  return out
}

function workspacePackages() {
  const packages = new Map()
  for (const parent of ['packages', 'apps']) {
    const parentDir = join(root, parent)
    if (!existsSync(parentDir)) continue
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(parentDir, entry.name)
      const manifestPath = join(dir, 'package.json')
      if (!existsSync(manifestPath)) continue
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (typeof manifest.name === 'string') packages.set(manifest.name, dir)
    }
  }
  return packages
}

function resolveTarget(arg, packages) {
  if (packages.has(arg)) return { name: arg, dir: packages.get(arg) }
  const candidate = isAbsolute(arg) ? arg : resolve(process.cwd(), arg)
  const manifestPath = join(candidate, 'package.json')
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      return { name: typeof manifest.name === 'string' ? manifest.name : toPosix(relative(root, candidate)), dir: candidate }
    } catch {
      return null
    }
  }
  return null
}

/** 递归收集 exports（或任意嵌套条件对象/数组）里的全部字符串目标。 */
function collectStringTargets(value, out = []) {
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringTargets(item, out)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStringTargets(item, out)
  }
  return out
}

/**
 * 从 package.json 收集全部导出目标（按相对包根的 POSIX 路径去重）。
 * 返回 `{ concrete: [{rel, source}], wildcard: [{rel, source}] }`。
 */
function collectPackageTargets(pkgDir, manifest) {
  const collected = new Map()
  const add = (rawValue, source) => {
    if (typeof rawValue !== 'string' || rawValue.trim() === '') return
    const abs = resolve(pkgDir, rawValue)
    const rel = toPosix(relative(pkgDir, abs))
    if (!collected.has(rel)) collected.set(rel, { rel, source })
  }
  if (manifest.name === '@eosway/lodestar-server') {
    add('dist/main.js', 'required no-host process entry')
  } else {
    add('dist/index.js', 'required root export')
  }
  if (typeof manifest.main === 'string') add(manifest.main, 'main')
  if (typeof manifest.types === 'string') add(manifest.types, 'types')
  if (manifest.exports !== undefined) {
    for (const target of collectStringTargets(manifest.exports)) add(target, 'exports')
  }
  const concrete = []
  const wildcard = []
  for (const item of collected.values()) {
    if (item.rel.includes('*')) wildcard.push(item)
    else concrete.push(item)
  }
  return { concrete, wildcard }
}

function checkPackage({ name, dir }) {
  const issues = []
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) {
    issues.push(`${name}: 缺少 package.json（${toPosix(relative(root, dir))}）`)
    return { name, dir, issues, summary: null }
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const srcDir = join(dir, 'src')
  if (!existsSync(srcDir)) {
    issues.push(`${name}: 缺少 src/ 目录（${toPosix(relative(root, srcDir))}）→ 无法判断新鲜度；确认包结构`)
    return { name, dir, issues, summary: null }
  }

  const inputFiles = [...walkFiles(srcDir), manifestPath]
  const tsdownConfig = join(dir, 'tsdown.config.ts')
  if (existsSync(tsdownConfig)) inputFiles.push(tsdownConfig)
  let newestInputMs = -Infinity
  let newestInputFile = ''
  for (const file of inputFiles) {
    const info = statSync(file)
    if (info.mtimeMs > newestInputMs) {
      newestInputMs = info.mtimeMs
      newestInputFile = file
    }
  }
  const newestInputRel = toPosix(relative(dir, newestInputFile))
  const distDir = join(dir, 'dist')
  const distFiles = walkFiles(distDir)
  const artifactStatus = []
  const seenStatus = new Set()

  /** 通配镜像产物：与自己的源镜像文件逐一比较（存在、mtime ≥ 源文件、内容逐字节一致）。 */
  const checkMirrorArtifact = (rel, srcMirrorAbs, srcMirrorRel, sourceLabel) => {
    if (seenStatus.has(rel)) return
    seenStatus.add(rel)
    const abs = join(dir, ...rel.split('/'))
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      issues.push(`${name}: 缺少构建产物 ${rel}（镜像自 ${srcMirrorRel}；来源：${sourceLabel}；→ 先执行 pnpm build）`)
      artifactStatus.push({ rel, state: 'missing', source: sourceLabel })
      return
    }
    const info = statSync(abs)
    const srcInfo = statSync(srcMirrorAbs)
    if (info.mtimeMs < srcInfo.mtimeMs) {
      issues.push(
        `${name}: 镜像产物 ${rel} 陈旧（产物 mtime ${iso(info.mtimeMs)} < 源镜像 ${srcMirrorRel} mtime ${iso(srcInfo.mtimeMs)}；来源：${sourceLabel}）→ 先执行 pnpm build`
      )
      artifactStatus.push({ rel, state: 'stale', mtimeMs: info.mtimeMs, source: sourceLabel })
      return
    }
    if (!readFileSync(abs).equals(readFileSync(srcMirrorAbs))) {
      issues.push(`${name}: 镜像产物 ${rel} 与源镜像 ${srcMirrorRel} 内容不一致（来源：${sourceLabel}）→ 先执行 pnpm build`)
      artifactStatus.push({ rel, state: 'content-mismatch', mtimeMs: info.mtimeMs, source: sourceLabel })
      return
    }
    artifactStatus.push({ rel, state: 'fresh', mtimeMs: info.mtimeMs, source: sourceLabel })
  }

  /** 单个目标：存在；dist 下目标还要求 mtime ≥ newestInputMs；非 dist 目标仅验存在。 */
  const checkArtifact = (rel, sourceLabel) => {
    if (seenStatus.has(rel)) return
    seenStatus.add(rel)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      issues.push(`${name}: ${sourceLabel} 目标 ${rel} 越出包目录（→ 修 package.json 目标路径）`)
      artifactStatus.push({ rel, state: 'out-of-package', source: sourceLabel })
      return
    }
    const abs = join(dir, ...rel.split('/'))
    const isDist = rel === 'dist' || rel.startsWith('dist/')
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      issues.push(`${name}: 缺少构建产物 ${rel}（来源：${sourceLabel}；→ 先执行 pnpm build）`)
      artifactStatus.push({ rel, state: 'missing', source: sourceLabel })
      return
    }
    const info = statSync(abs)
    if (isDist) {
      if (info.mtimeMs < newestInputMs) {
        issues.push(
          `${name}: 产物 ${rel} 陈旧（产物 mtime ${iso(info.mtimeMs)} < 最新输入 ${iso(newestInputMs)} ${newestInputRel}；来源：${sourceLabel}）→ 先执行 pnpm build`
        )
        artifactStatus.push({ rel, state: 'stale', mtimeMs: info.mtimeMs, source: sourceLabel })
      } else {
        artifactStatus.push({ rel, state: 'fresh', mtimeMs: info.mtimeMs, source: sourceLabel })
      }
    } else {
      artifactStatus.push({ rel, state: 'exists', mtimeMs: info.mtimeMs, source: sourceLabel })
    }
  }

  const { concrete, wildcard } = collectPackageTargets(dir, manifest)
  for (const item of concrete) checkArtifact(item.rel, item.source)

  for (const item of wildcard) {
    const starIndex = item.rel.indexOf('*')
    const prefix = item.rel.slice(0, starIndex)
    const suffix = item.rel.slice(starIndex + 1)
    if (!prefix.startsWith('dist/')) {
      issues.push(
        `${name}: 通配导出目标 ${item.rel}（来源：${item.source}）不在 dist/ 下，无法对应 src 镜像校验（→ 若属产物镜像，目标应位于 dist/；否则显式扩展守卫）`
      )
      continue
    }
    // 例：./schemas/* → dist/schemas/* 对应源镜像 src/schemas/**（每个文件按相对路径镜像到目标）。
    const srcMirrorRel = `src/${prefix.slice('dist/'.length)}`.replace(/\/+$/, '')
    const srcMirrorDir = join(dir, ...srcMirrorRel.split('/'))
    const srcMirrorFiles = walkFiles(srcMirrorDir)
    if (srcMirrorFiles.length === 0) {
      issues.push(`${name}: 通配导出目标 ${item.rel}（来源：${item.source}）的源镜像目录 ${srcMirrorRel} 不存在或为空（→ 无插值来源，不能静默放过）`)
      continue
    }
    for (const srcFile of srcMirrorFiles) {
      const relFromMirror = toPosix(relative(srcMirrorDir, srcFile))
      const mirroredTarget = `${prefix}${relFromMirror}${suffix}`
      checkMirrorArtifact(mirroredTarget, srcFile, `${srcMirrorRel}/${relFromMirror}`, `${item.source} wildcard ${item.rel}`)
    }
  }

  if (distFiles.length === 0) {
    issues.push(`${name}: dist/ 为空或不存在（→ 先执行 pnpm build）`)
  }

  return {
    name,
    dir,
    issues,
    summary: {
      name,
      newestInputMs,
      newestInputFile: newestInputRel,
      artifacts: artifactStatus,
      wildcardCount: wildcard.length,
      distFileCount: distFiles.length,
    },
  }
}

function main() {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error('用法：node scripts/check-dist-fresh.mjs <package-name-or-dir> [...]')
    console.error('  例：node scripts/check-dist-fresh.mjs @eosway/lodestar-runtime @eosway/lodestar-spec @eosway/lodestar-client')
    process.exitCode = 1
    return
  }
  const packages = workspacePackages()
  const targets = []
  const resolveIssues = []
  for (const arg of args) {
    const target = resolveTarget(arg, packages)
    if (!target) {
      resolveIssues.push(`未知包 "${arg}"（→ 传入 workspace 包名或含 package.json 的目录；可用包：${[...packages.keys()].join('、')}）`)
    } else if (!targets.some((item) => item.dir === target.dir)) {
      targets.push(target)
    }
  }
  if (resolveIssues.length > 0) {
    for (const issue of resolveIssues) console.error(`  - ${issue}`)
    process.exitCode = 1
    return
  }
  const results = targets.map((target) => checkPackage(target))
  const issues = results.flatMap((result) => result.issues)
  if (issues.length > 0) {
    console.error(`dist 导出产物缺失或陈旧（${issues.length} 项；只读检查，未自动构建/跳过/删除）：`)
    for (const issue of issues) console.error(`  - ${issue}`)
    console.error('修法：先执行 pnpm build（不要与 artifact contract 测试并行；tsdown clean 会重建 dist）。')
    process.exitCode = 1
    return
  }
  for (const { summary } of results) {
    const freshCount = summary.artifacts.filter((artifact) => artifact.state === 'fresh').length
    const parts = summary.artifacts.map((artifact) => `${artifact.rel}@${iso(artifact.mtimeMs)}`).join('，')
    console.log(
      `dist fresh: ${summary.name}（输入最新 ${iso(summary.newestInputMs)} ${summary.newestInputFile}；校验目标 ${summary.artifacts.length} 个（dist 新鲜 ${freshCount}，通配 ${summary.wildcardCount} 个）；产物：${parts}；dist 文件 ${summary.distFileCount} 个）`
    )
  }
}

main()
