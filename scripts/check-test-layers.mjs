#!/usr/bin/env node
/**
 * 守卫：七包测试分层矩阵（package × layer）与 unit 传递依赖纯性。
 *
 * 只读静态检查，不运行 Vitest、不构建、不修改文件；由根 `pnpm typecheck` 在
 * `check-test-projects.mjs` 之后调用。失败时列出包/层/文件与修法并以非零退出。
 *
 * 规则：
 *   1. 矩阵显式列出七包每个层（unit / contract-source / contract-artifact / integration / examples）
 *      是「有测试 + project + include/exclude + 脚本」还是「不适用 + 理由」，缺键即失败。
 *   2. 递归枚举每包 `test/**`：`*.test.ts` 必须恰属一个可执行 project，或落进显式
 *      external / legacy 清单；`*.typecheck.ts` 必须在 typecheck-only 清单；
 *      support / 非运行 fixture 必须在显式清单；未登记文件、legacy/external 被 project
 *      命中、top-level 旧路径、`test/contract/dist` 残留全部失败。
 *   3. 实际 `vitest.config.ts` 的 project 名/include/exclude 与矩阵逐项一致，且没有任何 include
 *      能收顶层 `test/*.test.ts` 或 legacy/external 文件。
 *   4. 非空层在包 `package.json` 有对应脚本且命令精确指向该 project；根 `package.json`
 *      的层脚本显式列出每个非空包（`pnpm --filter <pkg> run <layer-script>`），
 *      禁止 `--passWithNoTests` 与在层脚本里用 `--if-present` 吞缺失。
 *   5. 必需测试文件禁止 `.skip/.only/.todo/.skipIf/realCapsetTest`；仅显式 external 清单允许。
 *   6. unit 测试与 `test/support/unit/**` 的传递依赖闭包禁止真实 I/O 与外部资产；
 *      工作区包名/子路径 bare import 按与 Vitest/tsconfig 源码 alias 一致的映射解析到源码入口并继续递归，
 *      无法解析的 `@eosway/lodestar-*` bare import 直接失败；没有任何边级例外白名单。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('..', import.meta.url))
const toPosix = (path) => path.split(sep).join('/')

const LAYER_ORDER = ['unit', 'contractSource', 'contractArtifact', 'integration', 'examples']
const LAYER_SCRIPTS = {
  unit: 'test:unit',
  contractSource: 'test:contract:source',
  contractArtifact: 'test:contract:dist',
  integration: 'test:integration',
  examples: 'test:examples',
}

/** package × layer 矩阵：每个层要么在 projects（非空），要么在 notApplicable（显式理由）。 */
const PACKAGES = [
  {
    dir: 'apps/server',
    name: '@eosway/lodestar-server',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
      contractSource: { name: 'contract-source', include: ['test/contract/**/*.test.ts'], exclude: ['test/contract/dist/**'] },
      integration: { name: 'integration', include: ['test/integration/**/*.test.ts'], exclude: ['test/integration/external/**'] },
    },
    notApplicable: {
      contractArtifact: 'Phase 1 无构建产物契约；D2 批 @eosway/lodestar-server/testing 与 test/contract/artifact/** 落地后新增',
      examples: 'server 无仓库内复制示例（src/dev 是开发脚本；smoke-cost 纯辅助归 unit）',
    },
  },
  {
    dir: 'packages/lodestar-spec',
    name: '@eosway/lodestar-spec',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
      contractSource: { name: 'contract', include: ['test/contract/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      contractArtifact: 'spec 无消费自身构建产物的契约测试；发布面由使用方/tarball 级覆盖',
      integration: '无纯运行时集成测试；原 input-schema 含真实外部资产组，归 external 非必需套件',
      examples: '无 examples',
    },
  },
  {
    dir: 'packages/lodestar-core',
    name: '@eosway/lodestar-core',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      contractSource: 'core 无跨包 wire/schema/pi 契约文件；类型依赖由 spec + tsc 检查',
      contractArtifact: '无构建产物契约',
      integration: '纯无状态规则，无 I/O/装配边界',
      examples: '无 examples',
    },
  },
  {
    dir: 'packages/lodestar-capset',
    name: '@eosway/lodestar-capset',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      contractSource: '无独立 contract 测试；SDK 类型正/负例随 capset.test.ts 在 tsc 测试项目生效',
      contractArtifact: '无构建产物契约',
      integration: '无 I/O/装配',
      examples: '无 examples',
    },
  },
  {
    dir: 'packages/lodestar-runtime',
    name: '@eosway/lodestar-runtime',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
      contractSource: { name: 'contract-source', include: ['test/contract/**/*.test.ts'], exclude: ['test/contract/artifact/**'] },
      contractArtifact: {
        name: 'contract-artifact',
        include: ['test/contract/artifact/**/*.test.ts'],
        exclude: [],
        distDeps: ['@eosway/lodestar-runtime', '@eosway/lodestar-spec', '@eosway/lodestar-client'],
      },
      integration: { name: 'integration', include: ['test/integration/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      examples: '无 examples',
    },
  },
  {
    dir: 'packages/lodestar-client',
    name: '@eosway/lodestar-client',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
      contractSource: { name: 'contract', include: ['test/contract/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      contractArtifact: 'binding 两包无消费构建产物的契约测试',
      integration: 'client 现有测试全部假 fetch/内存流，无真实 server/HTTP/多包组合',
      examples: '无 examples',
    },
  },
  {
    dir: 'packages/lodestar-vue',
    name: '@eosway/lodestar-vue',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
      contractSource: { name: 'contract', include: ['test/contract/**/*.test.ts'], exclude: [] },
      integration: { name: 'integration', include: ['test/integration/**/*.test.ts'], exclude: [] },
      examples: { name: 'examples', include: ['test/examples/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      contractArtifact: 'binding 两包无消费构建产物的契约测试',
    },
  },
]

/** 显式 external（非必需，不属任何 project、不计覆盖；允许条件 skip/realCapsetTest 仅在此清单内）。 */
const EXTERNAL_FILES = [
  {
    path: 'apps/server/test/integration/external/runtime-enum-labels-assets.test.ts',
    reason: '包含 2 条 realCapsetTest + 3 条静态闭包经 I/O barrel 的纯逻辑测试，非必需 external，后续 Phase 3/src 清理再回迁',
  },
  {
    path: 'packages/lodestar-spec/test/integration/external/input-schema-assets.test.ts',
    reason: '真实 capset-water 外部资产条件 skip 组，纯函数 11 tests 已回 unit，资产组留 external/后续 eval',
  },
]

/** 显式 legacy 非运行（不属任何 project、不计通过数；Phase 3 再裁）。 */
const LEGACY_FILES = [
  {
    path: 'packages/lodestar-runtime/test/legacy/assemble-retired.test.ts',
    reason: 'node:fs 扫描 runtime/src 旧路径/退役符号（E12）；Phase 3 删除并附 A 锚点依据',
  },
  {
    path: 'packages/lodestar-vue/test/legacy/run-boundary.test.ts',
    reason: 'node:fs 扫描内部目录布局/import 形状；Phase 3 改 lint 或删除并附 A 锚点依据',
  },
]

/** 显式 typecheck-only（仅 tsc 编译 @ts-expect-error 探针，不被 Vitest 收集）。 */
const TYPECHECK_ONLY = [
  {
    path: 'packages/lodestar-spec/test/contract/run-contract.typecheck.ts',
    reason: '12 条 @ts-expect-error 负向类型探针；必须在 tsconfig.test.json include 范围内',
  },
]

/** 非运行 fixture（不属任何 project，不删除）。 */
const NON_RUNNING_FIXTURES = [
  {
    path: 'packages/lodestar-spec/test/legacy/state-tool-matrix.json',
    reason: '未被引用的旧矩阵 fixture；Phase 3 确认仓外引用后处置',
  },
]

/** support 文件（不匹配 *.test.ts；逐条列出，新增必须登记）。 */
const SUPPORT_FILES = [
  { path: 'apps/server/test/support/integration/legacy-db.ts', layer: 'integration' },
  { path: 'apps/server/test/support/integration/runtime-v040-db.ts', layer: 'integration' },
  { path: 'apps/server/test/support/integration/w4-crash-runner.ts', layer: 'integration' },
  { path: 'apps/server/test/support/integration/w4-crash-child.mjs', layer: 'integration' },
  { path: 'apps/server/test/support/integration/safe-loopback.ts', layer: 'integration' },
  { path: 'packages/lodestar-client/test/support/unit/client-fixtures.ts', layer: 'unit' },
  { path: 'packages/lodestar-runtime/test/support/unit/schemas.ts', layer: 'unit' },
  { path: 'packages/lodestar-runtime/test/support/contract/schemas.ts', layer: 'contract/integration' },
  { path: 'packages/lodestar-vue/test/support/unit/stream.ts', layer: 'unit' },
  { path: 'packages/lodestar-vue/test/support/unit/support.ts', layer: 'unit' },
  { path: 'packages/lodestar-vue/test/support/unit/v41.ts', layer: 'unit' },
  { path: 'packages/lodestar-vue/test/support/unit/w6.ts', layer: 'unit' },
]

/**
 * 工作区包名/子路径 → 源码入口（与七包 vitest.config.ts / tsconfig.test.json 的源码 alias 一致；最长前缀优先）。
 * unit 传递闭包遇到这些 bare import 时解析到对应源码入口继续递归；映射不到或源码入口不存在直接失败。
 * 这里没有任何边级例外：公开 barrel 若把真实 I/O 模块带入闭包，必须由测试改为直接导入纯模块来消除。
 */
const WORKSPACE_SOURCE_ALIASES = [
  ['@eosway/lodestar-runtime/node', 'packages/lodestar-runtime/src/node/index.ts'],
  ['@eosway/lodestar-client/contract', 'packages/lodestar-client/src/contract.ts'],
  ['@eosway/lodestar-runtime', 'packages/lodestar-runtime/src/index.ts'],
  ['@eosway/lodestar-spec', 'packages/lodestar-spec/src/index.ts'],
  ['@eosway/lodestar-core', 'packages/lodestar-core/src/index.ts'],
  ['@eosway/lodestar-capset', 'packages/lodestar-capset/src/index.ts'],
  ['@eosway/lodestar-client', 'packages/lodestar-client/src/index.ts'],
].sort((left, right) => right[0].length - left[0].length)

/** 解析工作区 bare import；命中返回源码入口（绝对路径与仓库相对路径），否则返回 undefined。 */
function resolveWorkspaceSourceEntry(specifier) {
  for (const [prefix, target] of WORKSPACE_SOURCE_ALIASES) {
    if (specifier === prefix) return { abs: join(root, target), rel: target }
  }
  return undefined
}

const FORBIDDEN_BUILTINS = new Set(['fs', 'fs/promises', 'http', 'https', 'net', 'dns', 'child_process', 'sqlite'])
const FORBIDDEN_PACKAGES = new Set(['sqlite', 'sqlite3', 'better-sqlite3'])
const SKIP_PATTERNS = [
  { pattern: /\b(?:describe|it|test|suite|bench)\.(?:skip|only|todo|skipIf)\b/, label: '.skip/.only/.todo/.skipIf' },
  { pattern: /\b(?:xdescribe|xit|xtest|fdescribe|fit|ftest)\s*\(/, label: 'focused/skipped suite 调用' },
  { pattern: /\brealCapsetTest\s*\(/, label: 'realCapsetTest（仅允许显式 external 清单）' },
]

/** glob → 正则；支持双星通配、星号、问号（仅用于这里用到的 include/exclude/tsconfig include 形状）。 */
function globToRegExp(glob) {
  let out = '^'
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        if (glob[index + 2] === '/') {
          out += '(?:.*/)?'
          index += 2
        } else {
          out += '.*'
          index += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${out}$`)
}

const matchesAny = (relPath, globs) => globs.some((glob) => globToRegExp(glob).test(relPath))

function walkFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** 从 vitest.config.ts 文本抽取每个 project 的 name/include/exclude（当前七包均为内联数组）。 */
function extractConfigProjects(text, where) {
  const nameMatches = [...text.matchAll(/\bname:\s*['"]([^'"]+)['"]/g)]
  const includeMatches = [...text.matchAll(/\binclude:\s*\[([^\]]*)\]/g)]
  const projects = []
  for (let index = 0; index < nameMatches.length; index += 1) {
    const start = nameMatches[index].index
    const end = index + 1 < nameMatches.length ? nameMatches[index + 1].index : text.length
    const slice = text.slice(start, end)
    const includeMatch = /\binclude:\s*\[([^\]]*)\]/.exec(slice)
    const excludeMatch = /\bexclude:\s*\[([^\]]*)\]/.exec(slice)
    const strings = (inside) => [...inside.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1])
    projects.push({
      name: nameMatches[index][1],
      include: includeMatch ? strings(includeMatch[1]) : null,
      exclude: excludeMatch ? strings(excludeMatch[1]) : [],
    })
  }
  return { projects, includeCount: includeMatches.length, where }
}

/** 期望脚本值：普通层 = `vitest run --project <name>`；产物层 = 先验 dist 新鲜再跑 artifact project。 */
function expectedScript(layer, project) {
  if (layer === 'contractArtifact') {
    return `node ../../scripts/check-dist-fresh.mjs ${project.distDeps.join(' ')} && vitest run --project ${project.name}`
  }
  return `vitest run --project ${project.name}`
}

/** 解析 TS/JS 文件的运行时 import/export/动态 import 边（忽略 import type / export type / 全 type specifier）。 */
function runtimeImports(file) {
  const text = readFileSync(file, 'utf8')
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  const specs = new Set()
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      if (!clause) {
        specs.add(node.moduleSpecifier.text)
      } else if (!clause.isTypeOnly) {
        const bindings = clause.namedBindings
        const allTypeOnly =
          !clause.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly)
        if (!allTypeOnly) specs.add(node.moduleSpecifier.text)
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly) {
        const clause = node.exportClause
        const allTypeOnly = clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly)
        if (!allTypeOnly) specs.add(node.moduleSpecifier.text)
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression) specs.add(node.moduleReference.expression.text)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const first = node.arguments[0]
      if (first && ts.isStringLiteralLike(first)) specs.add(first.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return [...specs]
}

function resolveRelativeImport(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [base]
  if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`)
  candidates.push(`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'))
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile())
}

function forbiddenBareSpecifier(specifier) {
  if (specifier.includes('capset-water')) return true
  // 只拦工作区相对/本地 dist 路径；第三方包自己的子路径（如 ajv/dist/2020.js）是正常依赖导出。
  if (specifier.startsWith('dist/') || specifier.startsWith('./dist/') || (specifier.startsWith('../') && specifier.includes('/dist/'))) return true
  const bare = specifier.replace(/^node:/, '')
  if (FORBIDDEN_BUILTINS.has(bare)) return true
  if (bare === 'fastify' || bare.startsWith('fastify/')) return true
  if (FORBIDDEN_PACKAGES.has(bare)) return true
  return false
}

/** 去掉注释、保留字符串与代码文本：文本级命中不把注释里的说明当真实 I/O。 */
function codeTextWithoutComments(file) {
  const text = readFileSync(file, 'utf8')
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(sourceFile)
}

function main() {
  const problems = []
  const fail = (message) => problems.push(message)
  const relRoot = (abs) => toPosix(relative(root, abs))
  const summaries = []
  // 0. 矩阵自检：每包五个层必须恰好出现在 projects / notApplicable 之一；project 名包内唯一。
  for (const pkg of PACKAGES) {
    const seenNames = new Set()
    for (const layer of LAYER_ORDER) {
      const inProjects = Object.hasOwn(pkg.projects, layer)
      const inNotApplicable = Object.hasOwn(pkg.notApplicable, layer)
      if (inProjects === inNotApplicable) {
        fail(`[矩阵自检] ${pkg.dir} 的层 ${layer} 必须且只能出现在 projects 或 notApplicable 之一（→ 修 scripts/check-test-layers.mjs 的 PACKAGES）`)
      }
      if (inProjects) {
        const project = pkg.projects[layer]
        if (seenNames.has(project.name)) fail(`[矩阵自检] ${pkg.dir} project 名 ${project.name} 重复`)
        seenNames.add(project.name)
        if (layer === 'contractArtifact' && (!Array.isArray(project.distDeps) || project.distDeps.length === 0)) {
          fail(`[矩阵自检] ${pkg.dir} contractArtifact 需要非空 distDeps`)
        }
      }
    }
    for (const layer of Object.keys(pkg.projects)) {
      if (!LAYER_ORDER.includes(layer)) fail(`[矩阵自检] ${pkg.dir} 未知层 ${layer}`)
    }
    for (const layer of Object.keys(pkg.notApplicable)) {
      if (!LAYER_ORDER.includes(layer)) fail(`[矩阵自检] ${pkg.dir} 未知层 ${layer}`)
    }
  }

  // 1. 根 package.json：typecheck 接入顺序、禁止空跑标志、层脚本显式列包。
  const rootManifest = readJson(join(root, 'package.json'))
  const rootScripts = rootManifest.scripts ?? {}
  for (const [name, command] of Object.entries(rootScripts)) {
    if (typeof command === 'string' && command.includes('--passWithNoTests')) {
      fail(`[root] 脚本 ${name} 含 --passWithNoTests（→ 删除该标志；空层由矩阵 notApplicable 显式声明）`)
    }
  }
  const typecheck = rootScripts.typecheck ?? ''
  const iProjects = typecheck.indexOf('node scripts/check-test-projects.mjs')
  const iLayers = typecheck.indexOf('node scripts/check-test-layers.mjs')
  const iWire = typecheck.indexOf('node scripts/check-wire-codes.mjs')
  const iTsc = typecheck.indexOf('tsc -b')
  if (iProjects < 0) fail('[root] typecheck 缺少 node scripts/check-test-projects.mjs（→ 保留原测试项目守卫）')
  if (iLayers < 0) fail('[root] typecheck 未接入 node scripts/check-test-layers.mjs（→ 加在 check-test-projects.mjs 之后、tsc 之前）')
  if (iLayers >= 0 && iProjects >= 0 && iLayers < iProjects)
    fail('[root] typecheck 中 check-test-layers.mjs 必须排在 check-test-projects.mjs 之后（→ 调整顺序）')
  if (iLayers >= 0 && iTsc >= 0 && iLayers > iTsc) fail('[root] typecheck 中 check-test-layers.mjs 必须在 tsc -b 之前运行（→ 调整顺序）')
  if (iWire < 0) fail('[root] typecheck 缺少 node scripts/check-wire-codes.mjs（→ 保留既有线码守卫）')

  for (const layer of LAYER_ORDER) {
    const rootScriptName = LAYER_SCRIPTS[layer]
    const expectedPackages = PACKAGES.filter((pkg) => pkg.projects[layer]).map((pkg) => pkg.name)
    if (expectedPackages.length === 0) continue
    const command = rootScripts[rootScriptName]
    if (typeof command !== 'string' || command.trim() === '') {
      fail(`[root] [${layer}] 缺少根脚本 ${rootScriptName}（→ 显式调用 ${expectedPackages.join('、')} 的 ${rootScriptName}）`)
      continue
    }
    if (command.includes('--passWithNoTests')) fail(`[root] [${layer}] ${rootScriptName} 含 --passWithNoTests（→ 删除）`)
    if (command.includes('--if-present')) {
      fail(`[root] [${layer}] ${rootScriptName} 不得用 --if-present 静默吞缺失包（→ 改为显式 pnpm --filter <pkg> run ${rootScriptName} 列表）`)
    }
    const calls = [...command.matchAll(/pnpm\s+--filter\s+(\S+)\s+run\s+([\w:.-]+)/g)].map((match) => ({ packageName: match[1], script: match[2] }))
    for (const expected of expectedPackages) {
      const hits = calls.filter((call) => call.packageName === expected)
      if (hits.length === 0) {
        fail(`[root] [${layer}] ${rootScriptName} 未显式调用 ${expected}（→ 增加 pnpm --filter ${expected} run ${rootScriptName}）`)
      } else if (hits.length > 1) {
        fail(`[root] [${layer}] ${rootScriptName} 重复调用 ${expected}`)
      } else if (hits[0].script !== rootScriptName) {
        fail(`[root] [${layer}] ${rootScriptName} 对 ${expected} 调用了 ${hits[0].script}（→ 应为 ${rootScriptName}）`)
      }
    }
    for (const call of calls) {
      if (!expectedPackages.includes(call.packageName)) {
        fail(`[root] [${layer}] ${rootScriptName} 调用了无该层的包 ${call.packageName}（→ 该层在矩阵中不适用；删除该调用或更新矩阵）`)
      }
    }
    if (calls.length !== expectedPackages.length) {
      fail(
        `[root] [${layer}] ${rootScriptName} 调用项数 ${calls.length} 与矩阵非空包数 ${expectedPackages.length} 不一致（→ 显式列表要与矩阵一致，且每包仅一次）`
      )
    }
  }
  // 迁移期别名：根 test / test:contract 暂保留递归 --if-present，只验证存在且无空跑标志。
  for (const legacyRoot of ['test', 'test:contract']) {
    const command = rootScripts[legacyRoot]
    if (typeof command !== 'string' || command.trim() === '') {
      fail(`[root] 迁移期脚本 ${legacyRoot} 缺失（→ Phase 5 前保留旧门禁可用；Phase 5 统一切换）`)
    } else if (!command.includes('--if-present')) {
      fail(`[root] 迁移期脚本 ${legacyRoot} 应保留旧递归语义（当前预期含 --if-present；→ 若已进入 Phase 5 切换请同步更新守卫）`)
    }
  }

  // 2. 逐包：脚本、配置、文件归属、skip 扫描。
  const normalized = new Set()
  for (const pkg of PACKAGES) {
    const pkgDir = join(root, pkg.dir)
    const manifest = readJson(join(pkgDir, 'package.json'))
    const scripts = manifest.scripts ?? {}

    for (const [name, command] of Object.entries(scripts)) {
      if (typeof command === 'string' && command.includes('--passWithNoTests')) {
        fail(`[${pkg.dir}] 包脚本 ${name} 含 --passWithNoTests（→ 删除；空层不建 project/脚本）`)
      }
      if (name.startsWith('test') && typeof command === 'string' && command.includes('--if-present')) {
        fail(`[${pkg.dir}] 包测试脚本 ${name} 含 --if-present（→ 包内脚本不得靠 --if-present 吞缺失）`)
      }
    }
    for (const [layer, project] of Object.entries(pkg.projects)) {
      const scriptName = LAYER_SCRIPTS[layer]
      const expected = expectedScript(layer, project)
      const actual = scripts[scriptName]
      if (typeof actual !== 'string' || actual.trim() === '') {
        fail(`[${pkg.dir}] [${layer}] 缺少包脚本 ${scriptName}（→ package.json scripts 增加 "${scriptName}": "${expected}"）`)
      } else if (actual !== expected) {
        fail(`[${pkg.dir}] [${layer}] 包脚本 ${scriptName} 与 project 不一致：实际 "${actual}"，期望 "${expected}"（→ 同步 scripts 或矩阵 project 名/include）`)
      }
    }
    for (const [layer, reason] of Object.entries(pkg.notApplicable)) {
      const scriptName = LAYER_SCRIPTS[layer]
      if (scripts[scriptName] !== undefined) {
        fail(`[${pkg.dir}] [${layer}] 矩阵为不适用（${reason}），却存在脚本 ${scriptName}（→ 删除脚本，或若确需该层则更新矩阵）`)
      }
    }
    if (scripts['test:contract'] !== undefined) {
      if (!pkg.projects.contractSource) {
        fail(`[${pkg.dir}] 存在 test:contract 但矩阵无 contractSource（→ 删除脚本或更新矩阵）`)
      } else if (scripts['test:contract'] !== 'pnpm run test:contract:source') {
        fail(
          `[${pkg.dir}] test:contract 必须是迁移期 source-only 别名 "pnpm run test:contract:source"（实际 "${scripts['test:contract']}"；→ 不得包含 test:contract:dist/contract-artifact）`
        )
      }
    }
    if (pkg.projects.unit) {
      const aggregate = scripts.test
      if (typeof aggregate !== 'string' || aggregate.trim() === '') {
        fail(`[${pkg.dir}] 迁移期聚合脚本 test 缺失（→ 恢复非产物层聚合，例如 pnpm run test:unit && …）`)
      } else {
        if (aggregate.includes('contract-artifact') || aggregate.includes('test:contract:dist')) {
          fail(`[${pkg.dir}] 迁移期 test 聚合不得包含产物层 test:contract:dist/contract-artifact（→ 保持非产物层聚合）`)
        }
        if (pkg.projects.contractArtifact || pkg.projects.integration || pkg.projects.examples) {
          for (const layer of ['contractSource', 'integration', 'examples']) {
            const scriptName = LAYER_SCRIPTS[layer]
            if (pkg.projects[layer] && !aggregate.includes(`pnpm run ${scriptName}`)) {
              fail(`[${pkg.dir}] 迁移期 test 聚合漏掉非空层脚本 ${scriptName}（→ 加入聚合，避免迁移期隐身漏收）`)
            }
          }
        }
      }
    }

    // 2.1 vitest.config.ts 实际 project 与矩阵逐项一致
    const configPath = join(pkgDir, 'vitest.config.ts')
    if (!existsSync(configPath)) {
      fail(`[${pkg.dir}] 缺少 vitest.config.ts（→ 建显式 projects；不允许依赖默认顶层 test/** 收集）`)
      continue
    }
    const configText = readFileSync(configPath, 'utf8')
    if (!/\bprojects\s*:/.test(configText)) fail(`[${pkg.dir}] vitest.config.ts 没有显式 projects 数组（→ 按矩阵配置 unit/contract/... project）`)
    const extracted = extractConfigProjects(configText, `${pkg.dir}/vitest.config.ts`)
    if (extracted.includeCount !== extracted.projects.length) {
      fail(
        `[${pkg.dir}] vitest.config.ts 存在 project 之外的 include（共 ${extracted.includeCount} 处 / ${extracted.projects.length} 个 project）→ 移除顶层 include，改用显式 project`
      )
    }
    const expectedProjects = Object.entries(pkg.projects).map(([layer, project]) => ({ layer, ...project }))
    for (const expected of expectedProjects) {
      const actual = extracted.projects.find((project) => project.name === expected.name)
      if (!actual) {
        fail(`[${pkg.dir}] vitest.config.ts 缺少 project "${expected.name}"（→ 增加 include ${expected.include.join('、')}）`)
        continue
      }
      if (actual.include === null) fail(`[${pkg.dir}] project "${expected.name}" 缺少显式 include 数组`)
      else if (JSON.stringify(actual.include) !== JSON.stringify(expected.include)) {
        fail(
          `[${pkg.dir}] project "${expected.name}" include 不符：实际 ${JSON.stringify(actual.include)}，期望 ${JSON.stringify(expected.include)}（→ 同步配置与矩阵）`
        )
      }
      if (JSON.stringify(actual.exclude) !== JSON.stringify(expected.exclude)) {
        fail(
          `[${pkg.dir}] project "${expected.name}" exclude 不符：实际 ${JSON.stringify(actual.exclude)}，期望 ${JSON.stringify(expected.exclude)}（→ 同步配置与矩阵）`
        )
      }
    }
    for (const actual of extracted.projects) {
      if (!expectedProjects.some((project) => project.name === actual.name)) {
        fail(`[${pkg.dir}] vitest.config.ts 存在矩阵未登记的 project "${actual.name}"（→ 删除，或更新矩阵并说明非空层）`)
      }
    }
    for (const actual of extracted.projects) {
      for (const pattern of actual.include ?? []) {
        if (globToRegExp(pattern).test('test/__top_level_probe__.test.ts')) {
          fail(`[${pkg.dir}] project "${actual.name}" 的 include "${pattern}" 会收顶层 test/*.test.ts（→ 只允许显式层目录，如 test/unit/**/*.test.ts）`)
        }
        if (/legacy|external/.test(pattern)) {
          fail(`[${pkg.dir}] project "${actual.name}" 的 include "${pattern}" 指向 legacy/external（→ external/legacy 非必需，不进任何 project）`)
        }
        if (
          /contract\/dist/.test(pattern) ||
          (/contract\/artifact/.test(pattern) && expectedProjects.find((project) => project.name === actual.name)?.layer !== 'contractArtifact')
        ) {
          fail(
            `[${pkg.dir}] project "${actual.name}" 的 include "${pattern}" 指向旧 contract/dist 或把 artifact 收进非 artifact project（→ 按 decision 117 用 test/contract/artifact/** 且只给 contract-artifact）`
          )
        }
      }
    }
    if (existsSync(join(pkgDir, 'test', 'contract', 'dist'))) {
      fail(`[${pkg.dir}] 存在旧目录 test/contract/dist（→ decision 117：artifact contract 统一放 test/contract/artifact/，用普通 mv 迁移并移除旧目录）`)
    }
    if (existsSync(join(pkgDir, 'test', 'contract', 'artifact')) && !pkg.projects.contractArtifact) {
      const artifactFiles = walkFiles(join(pkgDir, 'test', 'contract', 'artifact')).filter((file) => file.endsWith('.test.ts'))
      if (artifactFiles.length > 0) {
        fail(
          `[${pkg.dir}] test/contract/artifact 下已有 ${artifactFiles.length} 个产物契约文件但矩阵无 contractArtifact（→ 增加 contract-artifact project/脚本或移走文件）`
        )
      }
    }

    // 2.2 递归枚举 test/** 并逐项归类
    const testDir = join(pkgDir, 'test')
    const allFiles = walkFiles(testDir).map((abs) => ({ abs, rel: toPosix(relative(pkgDir, abs)) }))
    const layerFiles = Object.fromEntries(LAYER_ORDER.map((layer) => [layer, []]))
    for (const file of allFiles) {
      const globalPath = `${pkg.dir}/${file.rel}`
      const isTest = file.rel.endsWith('.test.ts')
      const isTypecheck = file.rel.endsWith('.typecheck.ts')
      const external = EXTERNAL_FILES.find((item) => item.path === globalPath)
      const legacy = LEGACY_FILES.find((item) => item.path === globalPath)
      const typecheckOnly = TYPECHECK_ONLY.find((item) => item.path === globalPath)
      const support = SUPPORT_FILES.find((item) => item.path === globalPath)
      const fixture = NON_RUNNING_FIXTURES.find((item) => item.path === globalPath)
      if (isTest) {
        const matchedProjects = expectedProjects.filter(
          (project) => matchesAny(file.rel, project.include) && !(project.exclude.length > 0 && matchesAny(file.rel, project.exclude))
        )
        if (legacy) {
          if (matchedProjects.length > 0) {
            fail(
              `[${pkg.dir}] legacy 文件 ${file.rel} 被 project ${matchedProjects.map((project) => project.name).join('、')} include 命中（→ legacy 非运行，不得被任何 project 收集）`
            )
          }
        } else if (external) {
          if (matchedProjects.length > 0) {
            fail(
              `[${pkg.dir}] external 文件 ${file.rel} 被 project ${matchedProjects.map((project) => project.name).join('、')} include 命中（→ external 非必需，不得计入任何 project 覆盖）`
            )
          }
        } else if (matchedProjects.length === 0) {
          const inLegacyDir = file.rel.startsWith('test/legacy/') || file.rel.startsWith('test/integration/external/')
          fail(
            `[${pkg.dir}] 测试文件未归属任何 project：${file.rel}（→ ${
              inLegacyDir
                ? 'legacy/external 目录下的文件必须登记进显式清单，且不计入层覆盖'
                : '移到对应层目录（unit/contract/integration/examples），顶层旧路径不再被 include'
            }）`
          )
        } else if (matchedProjects.length > 1) {
          fail(
            `[${pkg.dir}] 测试文件 ${file.rel} 被多个 project 命中：${matchedProjects.map((project) => project.name).join('、')}（→ 让 include/exclude 互斥，每项恰属一层）`
          )
        } else {
          layerFiles[matchedProjects[0].layer].push(file.rel)
        }
        continue
      }
      if (isTypecheck) {
        if (!typecheckOnly) {
          fail(`[${pkg.dir}] 发现未登记的 *.typecheck.ts：${file.rel}（→ 登记进 TYPECHECK_ONLY 并确认被 tsconfig.test.json include 覆盖；不得被当作运行测试）`)
        }
        continue
      }
      if (support) {
        if (file.rel.startsWith('test/unit/') || file.rel.startsWith('test/support/unit/') || file.rel.startsWith('test/support/integration/')) {
          const expectedLayer = file.rel.startsWith('test/support/unit/')
            ? 'unit'
            : file.rel.startsWith('test/support/integration/')
              ? 'integration'
              : support.layer
          if (support.layer !== expectedLayer) {
            fail(`[${pkg.dir}] support 登记层不符：${file.rel} 登记为 ${support.layer}，按目录应为 ${expectedLayer}（→ 修 SUPPORT_FILES）`)
          }
        }
        continue
      }
      if (fixture) continue
      fail(`[${pkg.dir}] test/** 下发现未登记文件：${file.rel}（→ 运行测试归入对应层目录；helper/fixture 登记进 SUPPORT_FILES 或 NON_RUNNING_FIXTURES）`)
    }
    for (const listName of ['EXTERNAL_FILES', 'LEGACY_FILES', 'TYPECHECK_ONLY', 'NON_RUNNING_FIXTURES', 'SUPPORT_FILES']) {
      const list = { EXTERNAL_FILES, LEGACY_FILES, TYPECHECK_ONLY, NON_RUNNING_FIXTURES, SUPPORT_FILES }[listName]
      for (const item of list) {
        if (!item.path.startsWith(`${pkg.dir}/`)) continue
        const rel = item.path.slice(pkg.dir.length + 1)
        if (!existsSync(join(pkgDir, rel))) fail(`[${pkg.dir}] ${listName} 登记的 ${item.path} 不存在（→ 删除过期登记或恢复文件）`)
      }
    }

    // 非空 project 必须实际命中至少一个测试文件
    for (const project of expectedProjects) {
      if (layerFiles[project.layer].length === 0) {
        fail(
          `[${pkg.dir}] [${project.layer}] project "${project.name}" 未命中任何测试文件（→ 空层不得跑 project/脚本：补文件或标 notApplicable + 理由并删除空 project/脚本）`
        )
      }
    }

    // 2.3 必需测试文件禁止 skip/only/todo；external/legacy/fixture 不在扫描面
    const exemptPaths = new Set([...EXTERNAL_FILES, ...LEGACY_FILES, ...NON_RUNNING_FIXTURES].map((item) => item.path))
    for (const file of allFiles) {
      const globalPath = `${pkg.dir}/${file.rel}`
      if (exemptPaths.has(globalPath)) continue
      const text = readFileSync(file.abs, 'utf8')
      for (const { pattern, label } of SKIP_PATTERNS) {
        const match = pattern.exec(text)
        if (match) {
          const line = text.slice(0, match.index).split(/\r?\n/).length
          fail(`[${pkg.dir}] 必需文件 ${file.rel}:${line} 出现 ${label}（→ 必需测试不得 skip/only/todo；外部资产条件组只能放显式 external 清单）`)
        }
      }
    }
    normalized.add(pkg.dir)
    summaries.push({ pkg, layerFiles, allFilesCount: allFiles.length })
  }

  // 3. typecheck-only 必须在 tsconfig.test.json include 范围（且未被 exclude）
  for (const item of TYPECHECK_ONLY) {
    const pkgDirMatch = PACKAGES.find((pkg) => item.path.startsWith(`${pkg.dir}/`))
    if (!pkgDirMatch) {
      fail(`[typecheck-only] ${item.path} 不属于七包矩阵（→ 更新矩阵或路径）`)
      continue
    }
    const pkgDir = join(root, pkgDirMatch.dir)
    const relFromPkg = item.path.slice(pkgDirMatch.dir.length + 1)
    const configPath = join(pkgDir, 'tsconfig.test.json')
    if (!existsSync(configPath)) {
      fail(`[${pkgDirMatch.dir}] [typecheck-only] 缺少 tsconfig.test.json（→ 补配置）`)
      continue
    }
    let config
    try {
      config = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch (error) {
      fail(`[${pkgDirMatch.dir}] tsconfig.test.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const includes = Array.isArray(config.include) ? config.include : []
    const excludes = Array.isArray(config.exclude) ? config.exclude : []
    if (!matchesAny(relFromPkg, includes) || (excludes.length > 0 && matchesAny(relFromPkg, excludes))) {
      fail(
        `[${pkgDirMatch.dir}] [typecheck-only] ${relFromPkg} 不在 tsconfig.test.json 的 include 范围内（或被 exclude）（→ include 必须覆盖 test/**/*.ts，否则 @ts-expect-error 探针静默失效）`
      )
    }
  }

  // 4. unit 传递依赖闭包（每个 entry 单独求闭包；工作区别名解析到源码入口继续递归；禁用命中一律失败，无例外）
  for (const { pkg, layerFiles } of summaries) {
    const pkgDir = join(root, pkg.dir)
    const unitFiles = layerFiles.unit
    const supportUnitFiles = SUPPORT_FILES.filter((item) => item.path.startsWith(`${pkg.dir}/test/support/unit/`) && item.layer === 'unit').map((item) =>
      toPosix(item.path.slice(pkg.dir.length + 1))
    )
    const entries = [...new Set([...unitFiles, ...supportUnitFiles])].sort()
    const forbiddenScans = []
    for (const relEntry of entries) {
      const entryAbs = join(pkgDir, relEntry)
      const seen = new Set()
      const queue = [entryAbs]
      const hits = []
      while (queue.length > 0) {
        const file = queue.shift()
        if (seen.has(file)) continue
        seen.add(file)
        let specs
        try {
          specs = runtimeImports(file)
        } catch (error) {
          fail(`[${pkg.dir}] [unit-closure] 无法解析 ${relRoot(file)}：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        for (const spec of specs) {
          if (spec.startsWith('.')) {
            const target = resolveRelativeImport(file, spec)
            if (!target) {
              fail(`[${pkg.dir}] [unit-closure] ${relRoot(file)} 的相对 import "${spec}" 解析不到文件（→ 修路径或确认为运行时动态路径）`)
              continue
            }
            const targetRel = toPosix(relative(root, target))
            if (/\/support\/(integration|contract)\//.test(`/${targetRel}`) || /(?:^|\/)dist\//.test(targetRel) || targetRel.includes('capset-water')) {
              hits.push({ file: relRoot(file), spec: `relative→${targetRel}` })
              continue
            }
            if (!seen.has(target)) queue.push(target)
          } else if (spec.startsWith('@eosway/lodestar-')) {
            const mapped = resolveWorkspaceSourceEntry(spec)
            if (!mapped) {
              fail(
                `[${pkg.dir}] [unit-closure] ${relRoot(file)} 的工作区 bare import "${spec}" 无法解析（→ 在 WORKSPACE_SOURCE_ALIASES 补充与 Vitest/tsconfig 源码 alias 一致的入口映射，或改为相对 import；不得留未解析的工作区包导入）`
              )
              continue
            }
            if (!existsSync(mapped.abs) || !statSync(mapped.abs).isFile()) {
              fail(`[${pkg.dir}] [unit-closure] 工作区别名 "${spec}" 映射的源码入口不存在：${mapped.rel}（→ 同步 WORKSPACE_SOURCE_ALIASES 与实际源码布局）`)
              continue
            }
            if (/\/support\/(integration|contract)\//.test(`/${mapped.rel}`) || /(?:^|\/)dist\//.test(mapped.rel) || mapped.rel.includes('capset-water')) {
              hits.push({ file: relRoot(file), spec: `workspace→${mapped.rel}` })
              continue
            }
            if (!seen.has(mapped.abs)) queue.push(mapped.abs)
          } else if (forbiddenBareSpecifier(spec)) {
            hits.push({ file: relRoot(file), spec })
          }
        }
        // 文本层补充：DatabaseSync 实例化与 capset-water 字面量（去注释后检查；type-only import 不触发导入检查，但 new/字面量仍要拦）
        const text = codeTextWithoutComments(file)
        if (/\bnew\s+DatabaseSync\b/.test(text)) hits.push({ file: relRoot(file), spec: 'identifier:new DatabaseSync' })
        if (/capset-water/.test(text)) hits.push({ file: relRoot(file), spec: 'literal:capset-water' })
      }
      for (const hit of hits) {
        fail(
          `[${pkg.dir}] [unit-closure] ${relEntry} 的传递依赖命中禁用项：${hit.file} → ${hit.spec}（→ 让 unit 只依赖纯内存模块；直接从纯模块导入，不要经会把 I/O 模块带入闭包的公开 barrel；真实外部资产/fs/SQLite/HTTP 测试移入 integration 或 external）`
        )
      }
      forbiddenScans.push({ entry: relEntry, files: seen.size })
    }

    // 4.1 runtime unit support 纯内存文件显式文本检查
    if (pkg.dir === 'packages/lodestar-runtime') {
      const supportPath = join(pkgDir, 'test/support/unit/schemas.ts')
      if (!existsSync(supportPath)) {
        fail('[packages/lodestar-runtime] 缺少 test/support/unit/schemas.ts（纯内存 schema 快照；compile-capset unit 依赖它切断 fs）')
      } else {
        const text = readFileSync(supportPath, 'utf8')
        for (const token of [
          'node:fs',
          'readFileSync',
          'writeFileSync',
          'existsSync',
          'readdirSync',
          'new URL',
          'fetch(',
          'child_process',
          'node:http',
          'node:sqlite',
          'DatabaseSync',
          'fastify',
          'capset-water',
          'LODESTAR_CAPSET_DIR',
        ]) {
          if (text.includes(token)) {
            fail(
              `[packages/lodestar-runtime] test/support/unit/schemas.ts 含禁用的读盘/外部/IO 迹象 "${token}"（→ unit support 必须是纯内存字面量；真实 schema 读取归 support/contract 或 contract 测试）`
            )
          }
        }
      }

      // 4.2 support/contract/schemas.ts 只允许被 contract / integration 使用
      const contractSupportAbs = join(pkgDir, 'test/support/contract/schemas.ts')
      if (!existsSync(contractSupportAbs)) {
        fail('[packages/lodestar-runtime] 缺少 test/support/contract/schemas.ts（fs 版 schema helper 应留 contract/integration）')
      } else {
        const users = []
        const testFiles = walkFiles(join(pkgDir, 'test')).filter((file) => file.endsWith('.test.ts'))
        for (const testFile of testFiles) {
          for (const spec of runtimeImports(testFile)) {
            if (!spec.startsWith('.')) continue
            const target = resolveRelativeImport(testFile, spec)
            if (target === contractSupportAbs) users.push(toPosix(relative(pkgDir, testFile)))
          }
        }
        for (const user of users) {
          if (!(user.startsWith('test/contract/') || user.startsWith('test/integration/'))) {
            fail(
              `[packages/lodestar-runtime] test/support/contract/schemas.ts 被非 contract/integration 文件使用：${user}（→ unit/examples 不得导入 fs 版 support；unit 用 test/support/unit/schemas.ts）`
            )
          }
        }
        if (users.length === 0) {
          fail('[packages/lodestar-runtime] test/support/contract/schemas.ts 无任何 contract/integration 使用（→ 确认是否已漂移并移除/合并）')
        }
      }
    }
  }
  // 5. 输出
  if (problems.length > 0) {
    console.error(`测试分层守卫失败（${problems.length} 项；仅静态读取，未运行测试/未改文件）：`)
    for (const problem of problems) console.error(`  - ${problem}`)
    console.error('修法：按每条括号内提示修正矩阵/配置/脚本/文件位置；不要用 --passWithNoTests、--if-present 或放宽为 unit 导入真实 I/O。')
    process.exitCode = 1
    return
  }

  console.log('测试分层守卫通过（七包矩阵 / projects / 脚本 / 文件归属 / unit 传递闭包 / skip 扫描）：')
  for (const { pkg, layerFiles, allFilesCount } of summaries) {
    const parts = LAYER_ORDER.map((layer) => (pkg.projects[layer] ? `${layer}=${layerFiles[layer].length}` : `${layer}=不适用`)).join('，')
    console.log(`  - ${pkg.dir}: ${parts}；test/** 文件共 ${allFilesCount}`)
  }
  console.log(
    `  - 显式 external 非必需文件：${EXTERNAL_FILES.length}；legacy 非运行：${LEGACY_FILES.length}；typecheck-only：${TYPECHECK_ONLY.length}；非运行 fixture：${NON_RUNNING_FIXTURES.length}；support：${SUPPORT_FILES.length}`
  )
  console.log('  - unit 传递闭包（含工作区包名/子路径解析到源码入口继续递归）：无禁用命中')
}

main()
