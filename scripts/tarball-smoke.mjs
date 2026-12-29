/**
 * `pnpm test:tarball` 的编排部分。
 *
 * 0.1.0 的发布门槛之一：把六个包打成 tarball，在**一个空目录**里只装这些 tarball（加一个 vue peer），
 * 然后 import 各包公开入口、跑一次真实 `runTool`。仓库内的测试全部走源码别名，看不到 `files`
 * 漏配、`exports` 写错、`workspace:*` 没被替换、peer 缺声明这类只在发布后才爆的问题。
 *
 * 版本号由**本脚本自己改写**，不借 `pnpm pack` 之手，理由见下面「为什么不用 pnpm pack」。
 *
 * 用法：`node scripts/tarball-smoke.mjs [--keep]`；`--keep` 保留临时目录便于排查。
 *
 * 为什么不用 `pnpm pack`：
 * 1. 本仓六个包的版本一直是「已发布过的那个号」（0.1.0 之后更是永远如此）。`pnpm pack` 会把
 *    `workspace:*` 改写成这个真实版本号，于是 tarball 里的依赖说明符指向 registry 上**同名同版本
 *    但内容更旧**的那份包——pnpm 给嵌套依赖解析时就会拿它顶替本地包：要么误报（rc.4 时就发生过，
 *    `describeError` 缺失），要么**误过**（本地树恰好向后兼容时，冒烟是绿的而发布物是坏的）。
 * 2. `pnpm.overrides` 的 `file:` **盖不住 tarball 内部的嵌套依赖**（本机实测：把 `@eosway/lodestar-spec`
 *    覆盖成 `file:<tgz>` 后，装 `lodestar-client` 的 tarball 时 pnpm 仍去 registry 解析它声明的
 *    `spec@<version>`，于是要么解析到旧包、要么 404）。pnpm 把 `file:` 依赖当作「外来的树」，
 *    不参与同名覆盖。`npm` 的 `overrides` 没有这个问题（同一组 tarball + overrides 装出来的树里
 *    六个包各只有一份，且都是本地版本），所以安装阶段用 npm。
 *
 * 因此：复制 manifest 与 dist 到暂存目录 → 版本改成不可能被发布过的合成版本 → 六包之间的
 * `workspace:*` 也改写成同一个合成版本 → `npm pack`（此时已不含 `workspace:`，不需要任何改写能力）
 * → 消费者项目全用 `file:` + npm `overrides` 装一遍。
 */
import { execFileSync, execSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES = ['spec', 'core', 'capset', 'client', 'vue', 'runtime']
const keep = process.argv.includes('--keep')
const scope = '@eosway/'

/**
 * 合成版本：`0.0.0-smoke.<时间戳>`。`0.0.0` 永远不该被发布，`-smoke.` 前缀让人在 registry 上
 * 一眼看出这不是真版本。每次运行不同，所以「本地版本恰好等于已发布版本」再也不会发生。
 */
const SYNTHETIC_VERSION = `0.0.0-smoke.${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`

/**
 * 反证二（临时把某包的改写关掉）用的开关：正常运行恒为空集。
 * 关掉改写后，本脚本自己的断言必须报「暂存目录里仍有 workspace 协议」，不许靠 pnpm 兜底。
 */
const SKIP_REWRITE = new Set([])

const step = (message) => process.stdout.write(`${message}\n`)

/** Windows 上 `pnpm`/`npm` 是 `.cmd` 包壳，`execFile` 不带 shell 会报 EINVAL；走 shell 就要自己加引号。 */
function run(command, args, options = {}) {
  return execSync([command, ...args.map((arg) => `"${arg}"`)].join(' '), {
    stdio: 'pipe',
    encoding: 'utf8',
    ...options,
  })
}

const packageDir = (name) => join(root, 'packages', `lodestar-${name}`)
const manifestOf = (name) => JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8'))
const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies']

/** 把 manifest 改成可发布形态：合成版本 + 六包之间指向同一个合成版本，并丢掉 devDependencies。 */
function syntheticManifest(manifest) {
  const next = { ...manifest, version: SYNTHETIC_VERSION }
  delete next.devDependencies
  for (const field of DEPENDENCY_FIELDS) {
    if (!next[field]) continue
    next[field] = Object.fromEntries(
      Object.entries(next[field]).map(([name, spec]) => [name, name.startsWith(scope) && String(spec).startsWith('workspace:') ? SYNTHETIC_VERSION : spec])
    )
  }
  return next
}

/** 「tarball（或待打包的 manifest）里不许有 workspace:」——这是本脚本自己必须能证伪的那条。 */
function assertRewritten(name, manifest, label) {
  const offenders = DEPENDENCY_FIELDS.flatMap((field) =>
    Object.entries(manifest[field] ?? {})
      .filter(([, spec]) => String(spec).startsWith('workspace:'))
      .map(([dependency, spec]) => `${field}.${dependency}=${spec}`)
  )
  if (offenders.length > 0) {
    throw new Error(`lodestar-${name} 的 ${label} 仍有 workspace 协议：${offenders.join(', ')}——版本必须由脚本自己改写，不能指望 pnpm pack`)
  }
  if (manifest.version !== SYNTHETIC_VERSION) {
    throw new Error(`lodestar-${name} 的 ${label} 版本是 ${manifest.version}，期望合成版本 ${SYNTHETIC_VERSION}`)
  }
}

/** 从 tarball 里读 manifest：验的是「真正会被发布出去的那份」，不是暂存目录。 */
function tarballManifest(tgz) {
  return JSON.parse(
    execFileSync('tar', ['-xzOf', basename(tgz), 'package/package.json'], {
      cwd: dirname(tgz),
      encoding: 'utf8',
      stdio: 'pipe',
    })
  )
}

/** 扫安装树里所有 `@eosway/lodestar-*` 的 package.json，用来抓「嵌套依赖被解析到了别处」。 */
function installedEoswayVersions(project) {
  const found = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (!entry.isDirectory()) continue
      if (dir.endsWith(join('@eosway')) && entry.name.startsWith('lodestar-')) {
        const manifestPath = join(full, 'package.json')
        if (existsSync(manifestPath)) {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
          found.push({ path: full.slice(project.length + 1), name: `lodestar-${entry.name.slice('lodestar-'.length)}`, version: manifest.version })
        }
        continue
      }
      if (entry.name === 'node_modules' || dir.endsWith('node_modules') || dir.endsWith(join('@eosway'))) walk(full)
    }
  }
  walk(join(project, 'node_modules'))
  return found
}

step('tarball smoke: 检查 dist 是否就绪')
const serverDir = join(root, 'apps/server')
const serverManifest = JSON.parse(readFileSync(join(serverDir, 'package.json'), 'utf8'))
const serverExports = serverManifest.exports ?? {}
if (Object.keys(serverExports).length !== 1 || serverExports['./governed']?.import !== './dist/governed.js') {
  step('  server: 唯一导出必须为 ./governed')
  process.exit(1)
}
for (const artifact of ['dist/main.js', 'dist/governed.js']) {
  if (!existsSync(join(serverDir, artifact))) {
    step(`  server: 缺少 ${artifact}，先跑 pnpm build`)
    process.exit(1)
  }
}
for (const artifact of ['dist/index.js', 'dist/testing.js']) {
  if (existsSync(join(serverDir, artifact))) {
    step(`  server: 发现已退场的产物 ${artifact}`)
    process.exit(1)
  }
}
for (const name of PACKAGES) {
  const dist = join(packageDir(name), 'dist', 'index.js')
  if (!existsSync(dist)) {
    step(`  ${name}: 缺少 ${dist}——先跑 \`pnpm build\``)
    process.exit(1)
  }
}

const work = mkdtempSync(join(tmpdir(), 'lodestar-tarball-'))
const staged = join(work, 'staged')
const tarballs = join(work, 'tarballs')
const project = join(work, 'project')
for (const dir of [staged, tarballs, project]) mkdirSync(dir, { recursive: true })

try {
  step(`tarball smoke: 复制六个包到暂存目录，版本改写为合成版本 ${SYNTHETIC_VERSION}`)
  for (const name of PACKAGES) {
    const from = packageDir(name)
    const to = join(staged, name)
    mkdirSync(to, { recursive: true })
    cpSync(join(from, 'package.json'), join(to, 'package.json'))
    // `files: ["dist"]` 的六个包都把发布内容放在 dist 下（spec 的 schemas 也在 dist/schemas），
    // 所以只搬 dist 就够；README/LICENSE 缺了不影响 npm pack 的产物结构。
    cpSync(join(from, 'dist'), join(to, 'dist'), { recursive: true })
    const manifest = JSON.parse(readFileSync(join(to, 'package.json'), 'utf8'))
    // 暂存目录只搬 package.json + dist，所以 `files` 必须是且只是 ["dist"]。
    // 哪天某个包多发布一个目录（例如 examples/），这里会当场报出来，而不是悄悄漏掉它。
    const files = manifest.files ?? []
    if (files.length !== 1 || files[0] !== 'dist') {
      throw new Error(
        `lodestar-${name} 的 files 是 ${JSON.stringify(files)}：本脚本只搬 dist，` +
          '要让发布内容跟着变，必须同时扩大这里的暂存逻辑，否则冒烟测的就不是真正的发布物'
      )
    }
    const next = SKIP_REWRITE.has(name) ? manifest : syntheticManifest(manifest)
    writeFileSync(join(to, 'package.json'), `${JSON.stringify(next, null, 2)}\n`)
    assertRewritten(name, next, '暂存 manifest')
    step(`  ${name}: ${next.version}`)
  }

  step('tarball smoke: 打包（已不含 workspace:，所以用 npm pack，不需要任何改写能力）')
  const packed = new Map()
  for (const name of PACKAGES) {
    const before = new Set(readdirSync(tarballs))
    run('npm', ['pack', '--pack-destination', tarballs], { cwd: join(staged, name) })
    const fresh = readdirSync(tarballs).filter((file) => file.endsWith('.tgz') && !before.has(file))
    if (fresh.length !== 1) throw new Error(`lodestar-${name} 这次没有产出恰好一个 tarball（得到 ${fresh.join(', ') || '零个'}）`)
    const tgz = join(tarballs, fresh[0])
    packed.set(name, tgz)
    // 交付物自检：真正被打进 tarball 的 manifest 必须是合成版本、且不留 workspace 协议。
    assertRewritten(name, tarballManifest(tgz), 'tarball 里的 manifest')
    step(`  ${name}: ${fresh[0]}`)
  }

  const vuePeer = manifestOf('vue').peerDependencies.vue
  const dependencies = { vue: vuePeer }
  const overrides = {}
  for (const name of PACKAGES) {
    const id = `${scope}lodestar-${name}`
    dependencies[id] = `file:${packed.get(name)}`
    // 直接依赖靠 file: 就够；overrides 负责「包内部的嵌套依赖也指向本地 tarball」。
    // 这一步只有 npm 的 overrides 能做到（pnpm 对 file: 依赖的嵌套层不生效，见文件头）。
    overrides[id] = `file:${packed.get(name)}`
  }
  writeFileSync(
    join(project, 'package.json'),
    `${JSON.stringify({ name: 'lodestar-tarball-smoke', private: true, type: 'module', dependencies, overrides }, null, 2)}\n`
  )

  step(`tarball smoke: 在空目录安装六个 tarball + vue@${vuePeer}（npm）`)
  try {
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: project })
  } catch (error) {
    const output = `${error?.stdout ?? ''}${error?.stderr ?? ''}`
    if (output.includes(SYNTHETIC_VERSION) || /(ETARGET|E404|404)/.test(output)) {
      throw new Error(
        `嵌套依赖没被 file: 覆盖：安装时有东西去 registry 找 ${SYNTHETIC_VERSION} 了（该版本不存在，404）。\n` +
          '六个包的合成版本必须彼此一致，且消费者 package.json 的 overrides 要把它们指回本地 tarball；' +
          '若报的是某个非本地依赖，说明它是真依赖，应在 registry 上存在。\n' +
          `原始输出尾部：${output.trim().split('\n').slice(-5).join(' / ')}`,
        { cause: error }
      )
    }
    throw error
  }

  step('tarball smoke: 安装产物自检（版本、workspace 协议、exports 落盘）')
  for (const name of PACKAGES) {
    const installedRoot = join(project, 'node_modules', scope, `lodestar-${name}`)
    const manifest = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8'))
    const offenders = DEPENDENCY_FIELDS.flatMap((field) =>
      Object.entries(manifest[field] ?? {})
        .filter(([, version]) => String(version).startsWith('workspace:'))
        .map(([dependency, version]) => `${dependency}=${version}`)
    )
    if (offenders.length > 0) {
      throw new Error(`lodestar-${name} 的依赖仍是 workspace 协议：${offenders.join(', ')}；改写必须发生在打包之前`)
    }
    if (manifest.version !== SYNTHETIC_VERSION) {
      throw new Error(`装进来的 lodestar-${name} 版本是 ${manifest.version}，期望合成版本 ${SYNTHETIC_VERSION}——安装树里混进了别的来源`)
    }
    // exports 的每一项要么是字符串，要么是 {types, import} 条件表；两种都要展开成路径。
    const targets = Object.values(manifest.exports ?? {}).flatMap((entry) => (typeof entry === 'string' ? [entry] : Object.values(entry)))
    for (const target of targets) {
      // `./schemas/*` 这类是通配符，只能查前缀所在目录存在且非空。
      if (target.includes('*')) {
        const prefix = target.slice(0, target.indexOf('*'))
        const dir = join(installedRoot, dirname(prefix))
        if (!existsSync(dir) || readdirSync(dir).length === 0) throw new Error(`lodestar-${name} 的通配 exports ${target} 没有落盘（${dir}）`)
        continue
      }
      const file = join(installedRoot, target)
      if (!existsSync(file)) throw new Error(`lodestar-${name} 的 exports 指向不存在的 ${target}`)
    }
    if (name === 'client') {
      if (Object.hasOwn(manifest.exports ?? {}, './contract')) {
        throw new Error('lodestar-client 的 exports 仍含已退役的 ./contract 子路径')
      }
      for (const retired of ['dist/contract.js', 'dist/contract.d.ts']) {
        if (existsSync(join(installedRoot, retired))) {
          throw new Error(`lodestar-client 安装树仍含已退役入口 ${retired}`)
        }
      }
    }
    step(`  lodestar-${name}@${manifest.version}: 依赖与 exports 落盘正常`)
  }

  step('tarball smoke: 安装树里不许有第二个来源')
  const installed = installedEoswayVersions(project)
  const foreign = installed.filter((entry) => entry.version !== SYNTHETIC_VERSION)
  if (foreign.length > 0) {
    throw new Error(`安装树里混进了非合成版本的包：${foreign.map((entry) => `${entry.name}@${entry.version}（${entry.path}）`).join('、')}`)
  }
  for (const name of PACKAGES) {
    const hits = installed.filter((entry) => entry.name === `lodestar-${name}`)
    if (hits.length !== 1) throw new Error(`安装树里 lodestar-${name} 有 ${hits.length} 份：${hits.map((entry) => entry.path).join('、') || '零份'}`)
  }
  step(`  ${installed.length} 份 @eosway 包全部是 ${SYNTHETIC_VERSION}`)

  step('tarball smoke: 跑断言')
  cpSync(join(root, 'scripts', 'tarball-smoke-checks.mjs'), join(project, 'checks.mjs'))
  process.stdout.write(execSync('node checks.mjs', { cwd: project, encoding: 'utf8', stdio: 'pipe' }))

  step('tarball smoke: 编译实际打包消费正/负例（tsc --noEmit）')
  cpSync(join(root, 'scripts', 'tarball-consumer.ts'), join(project, 'tarball-consumer.ts'))
  cpSync(join(root, 'scripts', 'tarball-consumer.tsconfig.json'), join(project, 'tarball-consumer.tsconfig.json'))
  run(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(project, 'tarball-consumer.tsconfig.json'), '--noEmit'], {
    cwd: project,
  })
  step('  consumer: client 根/spec/vue 三入口可编译，旧子路径与 Vue SDK 导出按 @ts-expect-error 被拒')

  step(`\ntarball smoke: 通过${keep ? `（保留 ${work}）` : ''}`)
  if (!keep) rmSync(work, { recursive: true, force: true })
} catch (error) {
  step(`\ntarball smoke: 失败——${error instanceof Error ? error.message : String(error)}`)
  for (const stream of ['stdout', 'stderr']) {
    const text = error?.[stream]?.toString?.()
    if (text) process.stderr.write(`\n[${stream}]\n${text}\n`)
  }
  step(`保留现场：${work}`)
  process.exit(1)
}
