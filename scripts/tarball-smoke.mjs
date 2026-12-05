/**
 * `pnpm test:tarball` 的编排部分。
 *
 * 0.1.0 的发布门槛之一：把六个包打成 tarball，在**一个空目录**里只装这些 tarball（加一个 vue peer），
 * 然后 import 各包公开入口、跑一次真实 `runTool`。仓库内的测试全部走源码别名，看不到 `files`
 * 漏配、`exports` 写错、`workspace:*` 没被替换、peer 缺声明这类只在发布后才爆的问题。
 *
 * 用法：`node scripts/tarball-smoke.mjs [--keep]`；`--keep` 保留临时目录便于排查。
 */
import { execSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES = ['spec', 'core', 'capset', 'client', 'vue', 'runtime']
const keep = process.argv.includes('--keep')

const step = (message) => process.stdout.write(`${message}\n`)

/**
 * Windows 上 `pnpm`/`npm` 是 `.cmd` 包壳，`execFile` 不带 shell 会报 EINVAL；走 shell 就必须自己给
 * 每个参数加引号，否则临时目录里的空格会被当成新参数。
 */
function run(command, args, options = {}) {
  return execSync([command, ...args.map((arg) => `"${arg}"`)].join(' '), {
    stdio: 'pipe',
    encoding: 'utf8',
    ...options,
  })
}

const packageDir = (name) => join(root, 'packages', `lodestar-${name}`)
const manifestOf = (name) => JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8'))

step('tarball smoke: 检查 dist 是否就绪')
for (const name of PACKAGES) {
  const dist = join(packageDir(name), 'dist', 'index.js')
  if (!existsSync(dist)) {
    step(`  ${name}: 缺少 ${dist}——先跑 \`pnpm build\``)
    process.exit(1)
  }
}

const work = mkdtempSync(join(tmpdir(), 'lodestar-tarball-'))
const tarballs = join(work, 'tarballs')
const project = join(work, 'project')
for (const dir of [tarballs, project]) mkdirSync(dir, { recursive: true })

try {
  step('tarball smoke: 打包（必须走 pnpm pack，才会把 workspace:* 换成真实版本）')
  const packed = new Map()
  for (const name of PACKAGES) {
    const before = new Set(readdirSync(tarballs))
    run('pnpm', ['pack', '--pack-destination', tarballs], { cwd: packageDir(name) })
    const fresh = readdirSync(tarballs).filter((file) => file.endsWith('.tgz') && !before.has(file))
    if (fresh.length !== 1) throw new Error(`lodestar-${name} 这次没有产出恰好一个 tarball（得到 ${fresh.join(', ') || '零个'}）`)
    packed.set(name, join(tarballs, fresh[0]))
    step(`  ${name}: ${fresh[0]}`)
  }

  // 装的时候也必须让 pnpm 用本地 tarball 满足六包之间的精确版本依赖：npm 会拿改写过后的
  // `0.1.0-rc.4` 去 registry 找，一旦这个版本还没发布（或本地 registry 没有），整棵树就装不上。
  const vuePeer = manifestOf('vue').peerDependencies.vue
  const dependencies = { vue: vuePeer }
  const overrides = {}
  for (const name of PACKAGES) {
    const id = `@eosway/lodestar-${name}`
    dependencies[id] = `file:${packed.get(name)}`
    overrides[id] = `file:${packed.get(name)}`
  }
  writeFileSync(
    join(project, 'package.json'),
    `${JSON.stringify({ name: 'lodestar-tarball-smoke', private: true, type: 'module', dependencies, pnpm: { overrides } }, null, 2)}\n`
  )

  step(`tarball smoke: 在空目录安装六个 tarball + vue@${vuePeer}`)
  run('pnpm', ['install', '--ignore-scripts', '--config.confirmModulesPurge=false'], { cwd: project })

  step('tarball smoke: 安装产物自检（版本、workspace 协议、exports 落盘）')
  for (const name of PACKAGES) {
    const manifest = JSON.parse(readFileSync(join(project, 'node_modules', '@eosway', `lodestar-${name}`, 'package.json'), 'utf8'))
    const offenders = Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })
      .filter(([, version]) => String(version).startsWith('workspace:'))
      .map(([dependency, version]) => `${dependency}=${version}`)
    if (offenders.length > 0) {
      throw new Error(`lodestar-${name} 的依赖仍是 workspace 协议：${offenders.join(', ')}；打包必须走 pnpm pack`)
    }
    // exports 的每一项要么是字符串，要么是 {types, import} 条件表；两种都要展开成路径。
    const targets = Object.values(manifest.exports ?? {}).flatMap((entry) => (typeof entry === 'string' ? [entry] : Object.values(entry)))
    const installedRoot = join(project, 'node_modules', '@eosway', `lodestar-${name}`)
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
    step(`  lodestar-${name}@${manifest.version}: 依赖与 exports 落盘正常`)
  }

  step('tarball smoke: 跑断言')
  copyFileSync(join(root, 'scripts', 'tarball-smoke-checks.mjs'), join(project, 'checks.mjs'))
  process.stdout.write(execSync('node checks.mjs', { cwd: project, encoding: 'utf8', stdio: 'pipe' }))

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
