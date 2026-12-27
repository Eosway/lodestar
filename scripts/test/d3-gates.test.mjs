import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync as fsRename, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  DOCS_CHECKLIST_REL,
  MANIFEST_REL,
  ROOT,
  WORKFLOW_RELEASE_REL,
  WORKFLOW_TEST_REL,
  WRITE_TARGETS,
  checkD3Gates,
  checkScriptsAgainstManifest,
  checkTypecheckBootstrap,
  deriveExpectedScripts,
  extractDocBlock,
  loadManifest,
  renderReleaseDocBlock,
  renderReleaseWorkflow,
  renderTestWorkflow,
  renderVerifierDocBlock,
  replaceDocBlock,
  validateManifest,
  writeD3Gates,
} from '../lib/d3-gates.mjs'

const GOLDEN_TYPECHECK =
  'node scripts/check-test-projects.mjs && node scripts/check-test-layers.mjs && node scripts/check-d3-gates.mjs && node --test scripts/test/d3-gates.test.mjs && node scripts/check-module-boundaries.mjs && node --test scripts/test/module-boundaries.test.mjs && tsc -b --force && tsc -b --force packages/lodestar-spec/tsconfig.test.json packages/lodestar-core/tsconfig.test.json packages/lodestar-capset/tsconfig.test.json packages/lodestar-client/tsconfig.test.json packages/lodestar-vue/tsconfig.test.json packages/lodestar-runtime/tsconfig.test.json apps/server/tsconfig.test.json packages/lodestar-control/tsconfig.test.json packages/lodestar-persistence/tsconfig.test.json'

const GOLDEN_STEPS = [
  { id: 'typecheck', name: 'Run type check', run: 'pnpm run typecheck', verifier: 'pnpm typecheck' },
  { id: 'lint', name: 'Run lint', run: 'pnpm run lint', verifier: 'pnpm lint' },
  { id: 'format-check', name: 'Check formatting', run: 'pnpm run format:check', verifier: 'pnpm format:check' },
  { id: 'test-unit', name: 'Run unit tests', run: 'pnpm run test:unit', verifier: 'pnpm test:unit' },
  { id: 'build', name: 'Build packages', run: 'pnpm run build', verifier: 'pnpm build' },
  { id: 'test-contract', name: 'Run contract tests', run: 'pnpm run test:contract', verifier: 'pnpm test:contract' },
  { id: 'test-integration', name: 'Run integration tests', run: 'pnpm run test:integration', verifier: 'pnpm test:integration' },
  { id: 'check-wire-codes', name: 'Check wire codes', run: 'node scripts/check-wire-codes.mjs', verifier: 'node scripts/check-wire-codes.mjs' },
  { id: 'eval-selftest', name: 'Run eval harness self-tests', run: 'pnpm run eval:selftest', verifier: 'pnpm run eval:selftest' },
  { id: 'test-tarball', name: 'Smoke the packed tarballs', run: 'pnpm run test:tarball', verifier: 'pnpm run test:tarball' },
]

const GOLDEN_VERIFIER = ['typecheck', 'lint', 'format-check', 'test-unit', 'build', 'test-contract', 'test-integration', 'check-wire-codes', 'eval-selftest']
const GOLDEN_RELEASE = ['typecheck', 'lint', 'format-check', 'test-unit', 'build', 'test-contract', 'test-integration', 'check-wire-codes', 'test-tarball']
const GOLDEN_MATRIX = [
  { os: 'ubuntu-latest', node: 22 },
  { os: 'ubuntu-latest', node: 24 },
  { os: 'windows-latest', node: 24 },
  { os: 'macos-latest', node: 24 },
]
const GOLDEN_ROOT_SCRIPTS = {
  typecheck: GOLDEN_TYPECHECK,
  lint: 'eslint . --cache',
  'format:check': 'prettier --check .',
  build: 'pnpm -r --if-present build',
  test: 'pnpm run test:unit && pnpm run build && pnpm run test:contract && pnpm run test:integration',
  'test:contract': 'pnpm run test:contract:source && pnpm run test:contract:dist',
  'eval:selftest': 'node --test "tools/eval/selftest/**/*.test.mjs"',
  'check:wire-codes': 'node scripts/check-wire-codes.mjs',
  'test:tarball': 'node scripts/tarball-smoke.mjs',
}
const GOLDEN_ROOT_LAYER_SCRIPTS = {
  'test:unit':
    'pnpm --filter @eosway/lodestar-server run test:unit && pnpm --filter @eosway/lodestar-spec run test:unit && pnpm --filter @eosway/lodestar-core run test:unit && pnpm --filter @eosway/lodestar-capset run test:unit && pnpm --filter @eosway/lodestar-runtime run test:unit && pnpm --filter @eosway/lodestar-client run test:unit && pnpm --filter @eosway/lodestar-vue run test:unit && pnpm --filter @eosway/lodestar-control run test:unit',
  'test:contract:source':
    'pnpm --filter @eosway/lodestar-server run test:contract:source && pnpm --filter @eosway/lodestar-spec run test:contract:source && pnpm --filter @eosway/lodestar-runtime run test:contract:source && pnpm --filter @eosway/lodestar-client run test:contract:source && pnpm --filter @eosway/lodestar-vue run test:contract:source',
  'test:contract:dist': 'pnpm --filter @eosway/lodestar-runtime run test:contract:dist && pnpm --filter @eosway/lodestar-server run test:contract:dist',
  'test:integration':
    'pnpm --filter @eosway/lodestar-server run test:integration && pnpm --filter @eosway/lodestar-capset run test:integration && pnpm --filter @eosway/lodestar-runtime run test:integration && pnpm --filter @eosway/lodestar-vue run test:integration && pnpm --filter @eosway/lodestar-persistence run test:integration',
  'test:examples': 'pnpm --filter @eosway/lodestar-vue run test:examples',
}
const GOLDEN_PACKAGE_SCRIPTS = {
  'apps/server': {
    'test:unit': 'vitest run --project unit',
    'test:contract:source': 'vitest run --project contract-source',
    'test:contract:dist': 'node ../../scripts/check-dist-fresh.mjs @eosway/lodestar-server && vitest run --project contract-artifact',
    'test:integration': 'vitest run --project integration',
  },
  'packages/lodestar-spec': { 'test:unit': 'vitest run --project unit', 'test:contract:source': 'vitest run --project contract' },
  'packages/lodestar-core': { 'test:unit': 'vitest run --project unit' },
  'packages/lodestar-capset': { 'test:unit': 'vitest run --project unit', 'test:integration': 'vitest run --project integration' },
  'packages/lodestar-runtime': {
    'test:unit': 'vitest run --project unit',
    'test:contract:source': 'vitest run --project contract-source',
    'test:contract:dist':
      'node ../../scripts/check-dist-fresh.mjs @eosway/lodestar-runtime @eosway/lodestar-spec @eosway/lodestar-client && vitest run --project contract-artifact',
    'test:integration': 'vitest run --project integration',
  },
  'packages/lodestar-client': { 'test:unit': 'vitest run --project unit', 'test:contract:source': 'vitest run --project contract' },
  'packages/lodestar-vue': {
    'test:unit': 'vitest run --project unit',
    'test:contract:source': 'vitest run --project contract',
    'test:integration': 'vitest run --project integration',
    'test:examples': 'vitest run --project examples',
  },
  'packages/lodestar-control': { 'test:unit': 'vitest run --project unit' },
  'packages/lodestar-persistence': { 'test:integration': 'vitest run --project integration' },
}
const GOLDEN_LAYERS = [
  { key: 'unit', script: 'test:unit' },
  { key: 'contractSource', script: 'test:contract:source' },
  { key: 'contractArtifact', script: 'test:contract:dist' },
  { key: 'integration', script: 'test:integration' },
  { key: 'examples', script: 'test:examples' },
]
const GOLDEN_PACKAGES = [
  {
    dir: 'apps/server',
    name: '@eosway/lodestar-server',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
      contractSource: { name: 'contract-source', include: ['test/contract/**/*.test.ts'], exclude: ['test/contract/artifact/**'] },
      contractArtifact: {
        name: 'contract-artifact',
        include: ['test/contract/artifact/**/*.test.ts'],
        exclude: [],
        distDeps: ['@eosway/lodestar-server'],
      },
      integration: { name: 'integration', include: ['test/integration/**/*.test.ts'], exclude: ['test/integration/external/**'] },
    },
    notApplicable: {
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
      integration: { name: 'integration', include: ['test/integration/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      contractSource: '无独立 contract 测试；SDK 类型正/负例随 capset.test.ts 在 tsc 测试项目生效',
      contractArtifact: '无构建产物契约',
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
  {
    dir: 'packages/lodestar-control',
    name: '@eosway/lodestar-control',
    projects: {
      unit: { name: 'unit', include: ['test/unit/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      contractSource: '无独立源码契约项目（10a 仅端口与内存替身）',
      contractArtifact: '无对外人工产物契约（10a 不产出对外产物契约测试）',
      integration: '纯端口包无 I/O 集成（10a 不做真实 SQLite/HTTP）',
      examples: '无示例',
    },
  },
  {
    dir: 'packages/lodestar-persistence',
    name: '@eosway/lodestar-persistence',
    projects: {
      integration: { name: 'integration', include: ['test/integration/**/*.test.ts'], exclude: [] },
    },
    notApplicable: {
      unit: 'SQLite 实库行为归 integration',
      contractSource: '无独立源码协议契约',
      contractArtifact: '经 server 产物契约消费并独立校验 dist',
      examples: '无示例',
    },
  },
]
const GOLDEN_ROOT_LAYER_ORDER = {
  contractArtifact: ['@eosway/lodestar-runtime', '@eosway/lodestar-server'],
}
const GOLDEN_TEST_WORKFLOW_SHA256 = '52bbd8046e795c0e5edeba12eb2d6206d1373555de72b818d7241bc71b587986'
const GOLDEN_RELEASE_WORKFLOW_SHA256 = 'f023dabcb3b490f93ced112fa69edaad6df76455f64c5d887d74f7a4aa1dd1f0'

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const clone = (value) => structuredClone(value)

function goldenDocBlock(ids, key) {
  const byId = new Map(GOLDEN_STEPS.map((step) => [step.id, step]))
  return `\n${ids.map((id, index) => `${index + 1}. \`${byId.get(id)[key]}\``).join('\n')}\n`
}

function assertGolden(manifest) {
  assert.deepStrictEqual(manifest.layers, GOLDEN_LAYERS)
  assert.deepStrictEqual(manifest.packages, GOLDEN_PACKAGES)
  assert.deepStrictEqual(manifest.rootLayerOrder, GOLDEN_ROOT_LAYER_ORDER)
  assert.deepStrictEqual(manifest.forbiddenPackageScripts, ['test', 'test:contract'])
  assert.deepStrictEqual(manifest.steps, GOLDEN_STEPS)
  assert.deepStrictEqual(manifest.profiles, { verifier: GOLDEN_VERIFIER, ci: GOLDEN_VERIFIER, release: GOLDEN_RELEASE })
  assert.deepStrictEqual(manifest.workflows.test.matrix, GOLDEN_MATRIX)
  const derived = deriveExpectedScripts(manifest)
  assert.deepStrictEqual(derived.rootScripts, GOLDEN_ROOT_SCRIPTS)
  assert.deepStrictEqual(derived.rootLayerScripts, GOLDEN_ROOT_LAYER_SCRIPTS)
  assert.deepStrictEqual(derived.packageScriptsByDir, GOLDEN_PACKAGE_SCRIPTS)
  const testWorkflow = renderTestWorkflow(manifest)
  const releaseWorkflow = renderReleaseWorkflow(manifest)
  assert.equal(sha256(testWorkflow), GOLDEN_TEST_WORKFLOW_SHA256)
  assert.equal(sha256(releaseWorkflow), GOLDEN_RELEASE_WORKFLOW_SHA256)
  assert.equal(renderVerifierDocBlock(manifest), goldenDocBlock(GOLDEN_VERIFIER, 'verifier'))
  assert.equal(renderReleaseDocBlock(manifest), goldenDocBlock(GOLDEN_RELEASE, 'run'))
  assert.equal((releaseWorkflow.match(/- id: test-tarball/g) ?? []).length, 1)
  assert.equal((releaseWorkflow.match(/^ {8}name: Smoke the packed tarballs$/gm) ?? []).length, 1)
  assert.ok(!/^\s+if:/m.test(testWorkflow))
  assert.ok(!/^\s+if:/m.test(releaseWorkflow))
  assert.ok(!/\bexclude\b/.test(testWorkflow))
  for (const expectedLine of [
    "    branches: ['main']",
    '  contents: read',
    '  cancel-in-progress: true',
    '    timeout-minutes: 15',
    '      fail-fast: false',
    '          - os: ubuntu-latest',
    '            node: 22',
    '          - os: windows-latest',
    '            node: 24',
    '          - os: macos-latest',
    '            node: 24',
    '        uses: actions/checkout@v6',
    '        uses: pnpm/action-setup@v6',
    '        uses: actions/setup-node@v6',
    '        run: pnpm ci',
  ]) {
    assert.ok(testWorkflow.includes(expectedLine), `test workflow missing golden line ${expectedLine}`)
  }
  for (const expectedLine of [
    "    tags: ['*@*.*.*']",
    '  id-token: write',
    '  contents: write',
    '    timeout-minutes: 20',
    '      - name: Resolve package from tag',
    '      - name: Pack release artifact',
    '      - name: Validate release artifact',
    '      - name: Publish package',
    '      - name: Create release for tag',
    '        uses: softprops/action-gh-release@v3',
    '        run: pnpm ci',
  ]) {
    assert.ok(releaseWorkflow.includes(expectedLine), `release workflow missing golden line ${expectedLine}`)
  }
}

function copyRepoToTemp(t) {
  const temp = mkdtempSync(join(tmpdir(), 'd3-gates-test-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const manifest = loadManifest(ROOT)
  const files = [
    MANIFEST_REL,
    'package.json',
    ...manifest.packages.map((pkg) => `${pkg.dir}/package.json`),
    WORKFLOW_TEST_REL,
    WORKFLOW_RELEASE_REL,
    DOCS_CHECKLIST_REL,
  ]
  for (const rel of files) {
    const target = join(temp, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(join(ROOT, rel)))
  }
  return temp
}

function readRepoPackageScripts() {
  const rootPackage = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const manifest = loadManifest(ROOT)
  const byDir = {}
  for (const pkg of manifest.packages) byDir[pkg.dir] = JSON.parse(readFileSync(join(ROOT, pkg.dir, 'package.json'), 'utf8'))
  return { rootPackage, byDir }
}

const targetBytes = (root) => Object.fromEntries(WRITE_TARGETS.map((rel) => [rel, readFileSync(join(root, rel))]))

test('manifest passes structural invariants and independent golden', () => {
  const manifest = loadManifest(ROOT)
  assert.deepStrictEqual(validateManifest(manifest), [])
  assertGolden(manifest)
})

test('real repository check is GREEN and read-only', () => {
  const before = targetBytes(ROOT)
  const result = checkD3Gates(ROOT)
  assert.equal(result.ok, true, result.problems.join('\n'))
  assert.deepStrictEqual(result.problems, [])
  assert.deepStrictEqual(targetBytes(ROOT), before)
})

test('single-line manifest weakening fails golden even when --write keeps artifacts self-consistent', (t) => {
  const manifest = loadManifest(ROOT)
  const removeIntegration = clone(manifest)
  removeIntegration.profiles.verifier = removeIntegration.profiles.verifier.filter((id) => id !== 'test-integration')
  removeIntegration.profiles.ci = [...removeIntegration.profiles.verifier]
  assert.ok(validateManifest(removeIntegration).length > 0)
  assert.throws(() => assertGolden(removeIntegration))

  const swapOrder = clone(manifest)
  for (const name of ['verifier', 'ci', 'release']) {
    const profile = [...swapOrder.profiles[name]]
    ;[profile[3], profile[4]] = [profile[4], profile[3]]
    swapOrder.profiles[name] = profile
  }
  assert.deepStrictEqual(validateManifest(swapOrder), [])
  assert.throws(() => assertGolden(swapOrder))
  const temp = copyRepoToTemp(t)
  writeFileSync(join(temp, MANIFEST_REL), `${JSON.stringify(swapOrder, null, 2)}\n`)
  writeD3Gates(temp)
  assert.equal(checkD3Gates(temp).ok, true)
  assert.throws(() => assertGolden(loadManifest(temp)))

  const aliasRun = clone(manifest)
  aliasRun.steps.find((step) => step.id === 'test-unit').run = 'pnpm --silent test:unit'
  assert.ok(validateManifest(aliasRun).length > 0)
  assert.throws(() => assertGolden(aliasRun))
})

test('validateManifest rejects structural invariant violations', () => {
  const manifest = loadManifest(ROOT)
  const mutations = {
    'extra profile': (m) => (m.profiles.extra = []),
    'missing release profile': (m) => delete m.profiles.release,
    'ci differs from verifier': (m) => (m.profiles.ci = [...m.profiles.ci].reverse()),
    'release wrong tail': (m) => (m.profiles.release[8] = 'eval-selftest'),
    'duplicate profile id': (m) => (m.profiles.verifier[1] = m.profiles.verifier[0]),
    'unknown profile id': (m) => (m.profiles.verifier[8] = 'unknown-step'),
    'duplicate step id': (m) => (m.steps[1].id = m.steps[0].id),
    'invalid step id': (m) => (m.steps[0].id = 'Type Check'),
    'empty run': (m) => (m.steps[0].run = ''),
    'true run': (m) => (m.steps[0].run = 'true'),
    'unknown root script run': (m) => (m.steps[0].run = 'pnpm run nope'),
    'matrix 3 legs': (m) => m.workflows.test.matrix.pop(),
    'matrix duplicate leg': (m) => (m.workflows.test.matrix[3] = { ...m.workflows.test.matrix[0] }),
    'matrix wrong node': (m) => (m.workflows.test.matrix[0].node = 20),
    'matrix exclude field': (m) => (m.workflows.test.matrix[0] = { ...m.workflows.test.matrix[0], exclude: [] }),
    'release matrix': (m) => (m.workflows.release.matrix = []),
    'duplicate package name': (m) => (m.packages[1].name = m.packages[0].name),
    'duplicate package dir': (m) => (m.packages[1].dir = m.packages[0].dir),
    'packages dropped to eight': (m) => m.packages.pop(),
    'packages extended to ten': (m) => m.packages.push({ ...m.packages[0], dir: 'packages/lodestar-extra', name: '@eosway/lodestar-extra' }),
    'parent traversal package dir': (m) => (m.packages[0].dir = '../apps/server'),
    'absolute package dir': (m) => (m.packages[0].dir = '/apps/server'),
    'drive package dir': (m) => (m.packages[0].dir = 'C:/apps/server'),
    'backslash package dir': (m) => (m.packages[0].dir = 'apps\\server'),
    'empty segment package dir': (m) => (m.packages[0].dir = 'apps//server'),
    'dot segment package dir': (m) => (m.packages[0].dir = 'apps/./server'),
    'trailing slash package dir': (m) => (m.packages[0].dir = 'apps/server/'),
    'empty package dir': (m) => (m.packages[0].dir = ''),
    'unsafe package name': (m) => (m.packages[0].name = '@eosway/../bad'),
    'whitespace package name': (m) => (m.packages[0].name = '@eosway/lodestar server'),
    'empty package name': (m) => (m.packages[0].name = ''),
    'duplicate project name': (m) => (m.packages[0].projects.contractSource.name = m.packages[0].projects.unit.name),
    'missing layer project': (m) => delete m.packages[0].projects.unit,
    'layer script renamed': (m) => (m.layers[0].script = 'test:unit2'),
    'duplicate layer': (m) => (m.layers[1].key = m.layers[0].key),
    'rootScripts duplicate key': (m) => (m.rootScripts[1].key = m.rootScripts[0].key),
    'rootScripts extra key': (m) => m.rootScripts.push({ key: 'extra', value: 'true' }),
    'rootScripts conflicts with layer': (m) => (m.rootScripts[0].key = 'test:unit'),
    'rootLayerOrder missing package': (m) => (m.rootLayerOrder.contractArtifact = ['@eosway/lodestar-runtime']),
    'rootLayerOrder duplicate': (m) => (m.rootLayerOrder.contractArtifact = ['@eosway/lodestar-runtime', '@eosway/lodestar-runtime']),
    'rootLayerOrder unknown package': (m) => (m.rootLayerOrder.contractArtifact = ['@eosway/lodestar-runtime', '@eosway/nope']),
    'wrong workflow path': (m) => (m.workflows.test.path = '.github/workflows/other.yml'),
    'wrong docs path': (m) => (m.docs.checklist = '../docs/quality-gates.md'),
    'forbidden scripts altered': (m) => (m.forbiddenPackageScripts = ['test']),
    'release eval step': (m) => {
      m.steps.push({ id: 'eval-full', name: 'Eval full', run: 'pnpm run eval:full', verifier: 'pnpm run eval:full' })
      m.profiles.release[8] = 'eval-full'
    },
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const copy = clone(manifest)
    mutate(copy)
    assert.ok(validateManifest(copy).length > 0, `mutation should be rejected: ${name}`)
  }
})

test('golden deep-locks the complete package matrix against synchronized weakening (L1)', () => {
  const manifest = loadManifest(ROOT)
  assert.deepStrictEqual(manifest.packages, GOLDEN_PACKAGES)
  const mutations = {
    'include weakened': (m) => (m.packages[0].projects.unit.include[0] = 'test/unit/**/*.spec.ts'),
    'exclude weakened': (m) => (m.packages[0].projects.contractSource.exclude = []),
    'distDeps weakened': (m) => m.packages[4].projects.contractArtifact.distDeps.pop(),
    'distDeps reordered': (m) => m.packages[4].projects.contractArtifact.distDeps.reverse(),
    'notApplicable reason changed': (m) => (m.packages[0].notApplicable.examples = 'weakened'),
    'rootLayerOrder reversed': (m) => m.rootLayerOrder.contractArtifact.reverse(),
    'control include weakened': (m) => (m.packages[7].projects.unit.include[0] = 'test/unit/**/*.spec.ts'),
    'control notApplicable changed': (m) => (m.packages[7].notApplicable.contractSource = 'weakened'),
    'control package dropped': (m) => m.packages.splice(7, 1),
    'persistence include weakened': (m) => (m.packages[8].projects.integration.include[0] = 'test/integration/**/*.spec.ts'),
    'persistence notApplicable changed': (m) => (m.packages[8].notApplicable.unit = 'weakened'),
    'persistence package dropped': (m) => m.packages.pop(),
    'persistence integration project dropped': (m) => delete m.packages[8].projects.integration,
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const copy = clone(manifest)
    mutate(copy)
    assert.throws(() => assertGolden(copy), undefined, `golden should reject: ${name}`)
  }
})

test('script assertions R1-R9 reject mutations and allow unrelated scripts', () => {
  const manifest = loadManifest(ROOT)
  const base = readRepoPackageScripts()
  const run = (rootPackage, byDir) => checkScriptsAgainstManifest(manifest, rootPackage, byDir)
  assert.deepStrictEqual(run(base.rootPackage, base.byDir), [])

  const rootMutations = {
    'typecheck missing layers': (root) => (root.scripts.typecheck = root.scripts.typecheck.replace('node scripts/check-test-layers.mjs && ', '')),
    'typecheck missing module-boundary guard': (root) =>
      (root.scripts.typecheck = root.scripts.typecheck.replace('node scripts/check-module-boundaries.mjs && ', '')),
    'typecheck missing module-boundary selftest': (root) =>
      (root.scripts.typecheck = root.scripts.typecheck.replace('node --test scripts/test/module-boundaries.test.mjs && ', '')),
    'typecheck missing control test project': (root) =>
      (root.scripts.typecheck = root.scripts.typecheck.replace(' packages/lodestar-control/tsconfig.test.json', '')),
    'typecheck missing persistence test project': (root) =>
      (root.scripts.typecheck = root.scripts.typecheck.replace(' packages/lodestar-persistence/tsconfig.test.json', '')),
    'typecheck append command': (root) => (root.scripts.typecheck += ' && echo extra'),
    'typecheck includes wire': (root) => (root.scripts.typecheck += ' && node scripts/check-wire-codes.mjs'),
    'typecheck layers before projects': (root) => {
      root.scripts.typecheck = root.scripts.typecheck.replace(
        'node scripts/check-test-projects.mjs && node scripts/check-test-layers.mjs',
        'node scripts/check-test-layers.mjs && node scripts/check-test-projects.mjs'
      )
    },
    'test misses build': (root) => (root.scripts.test = root.scripts.test.replace('pnpm run build && ', '')),
    'test swaps steps': (root) =>
      (root.scripts.test = root.scripts.test.replace('pnpm run test:unit && pnpm run build', 'pnpm run build && pnpm run test:unit')),
    'test adds eval': (root) => (root.scripts.test += ' && pnpm run eval:selftest'),
    'contract swaps layers': (root) => (root.scripts['test:contract'] = 'pnpm run test:contract:dist && pnpm run test:contract:source'),
    'dist reverses P0': (root) =>
      (root.scripts['test:contract:dist'] =
        'pnpm --filter @eosway/lodestar-server run test:contract:dist && pnpm --filter @eosway/lodestar-runtime run test:contract:dist'),
    'unit misses package': (root) =>
      (root.scripts['test:unit'] = root.scripts['test:unit'].replace(' && pnpm --filter @eosway/lodestar-vue run test:unit', '')),
    'unit misses control': (root) =>
      (root.scripts['test:unit'] = root.scripts['test:unit'].replace(' && pnpm --filter @eosway/lodestar-control run test:unit', '')),
    'unit extra flag': (root) => (root.scripts['test:unit'] += ' --passWithNoTests'),
    'integration misses persistence': (root) =>
      (root.scripts['test:integration'] = root.scripts['test:integration'].replace(' && pnpm --filter @eosway/lodestar-persistence run test:integration', '')),
    'build becomes true': (root) => (root.scripts.build = 'true'),
    'lint value changed': (root) => (root.scripts.lint = 'eslint .'),
    'format:check value changed': (root) => (root.scripts['format:check'] = 'prettier --check'),
    'eval selftest entry changed': (root) => (root.scripts['eval:selftest'] = 'node --test tools/eval/selftest/*.test.mjs'),
    'check wire script path changed': (root) => (root.scripts['check:wire-codes'] = 'node scripts/other.mjs'),
    'tarball script changed': (root) => (root.scripts['test:tarball'] = 'true'),
    'root passWithNoTests': (root) => (root.scripts.format = 'prettier --passWithNoTests .'),
  }
  for (const [name, mutate] of Object.entries(rootMutations)) {
    const rootPackage = clone(base.rootPackage)
    const byDir = clone(base.byDir)
    mutate(rootPackage)
    assert.ok(run(rootPackage, byDir).length > 0, `root mutation should be rejected: ${name}`)
  }

  const packageMutations = {
    'package-level test added': (byDir) => (byDir['apps/server'].scripts.test = 'vitest run'),
    'package-level test:contract added': (byDir) => (byDir['packages/lodestar-core'].scripts['test:contract'] = 'vitest run'),
    'notApplicable layer script added': (byDir) => (byDir['packages/lodestar-spec'].scripts['test:integration'] = 'vitest run --project integration'),
    'layer script value changed': (byDir) => (byDir['packages/lodestar-runtime'].scripts['test:contract:source'] = 'vitest run --project contract'),
    'layer script removed': (byDir) => delete byDir['packages/lodestar-vue'].scripts['test:examples'],
    'package layer flag added': (byDir) => (byDir['apps/server'].scripts['test:unit'] += ' --passWithNoTests'),
    'package test if-present': (byDir) => (byDir['packages/lodestar-client'].scripts['test:unit'] += ' --if-present'),
    'control notApplicable script added': (byDir) => (byDir['packages/lodestar-control'].scripts['test:integration'] = 'vitest run --project integration'),
    'control unit script changed': (byDir) => (byDir['packages/lodestar-control'].scripts['test:unit'] = 'vitest run --project unit --passWithNoTests'),
    'control unit if-present': (byDir) => (byDir['packages/lodestar-control'].scripts['test:unit'] += ' --if-present'),
    'control forbidden test script added': (byDir) => (byDir['packages/lodestar-control'].scripts.test = 'vitest run --project unit'),
    'persistence integration script changed': (byDir) =>
      (byDir['packages/lodestar-persistence'].scripts['test:integration'] = 'vitest run --project integration --passWithNoTests'),
    'persistence integration if-present': (byDir) => (byDir['packages/lodestar-persistence'].scripts['test:integration'] += ' --if-present'),
    'persistence forbidden test script added': (byDir) => (byDir['packages/lodestar-persistence'].scripts.test = 'vitest run --project integration'),
    'persistence extra unit script added': (byDir) => (byDir['packages/lodestar-persistence'].scripts['test:unit'] = 'vitest run --project unit'),
  }
  for (const [name, mutate] of Object.entries(packageMutations)) {
    const rootPackage = clone(base.rootPackage)
    const byDir = clone(base.byDir)
    mutate(byDir)
    assert.ok(run(rootPackage, byDir).length > 0, `package mutation should be rejected: ${name}`)
  }

  const unrelatedRoot = clone(base.rootPackage)
  unrelatedRoot.scripts['eval:selftest:tools'] = 'node --test "tools/eval/selftest/**/*.test.mjs" --test-name-pattern tools'
  unrelatedRoot.scripts['eval:selftest:live'] = 'node --test "tools/eval/selftest/**/*.test.mjs" tools/eval/selftest/runner.live.mjs'
  unrelatedRoot.scripts.sweep = 'pnpm -r --if-present sweep'
  const unrelatedPackages = clone(base.byDir)
  unrelatedPackages['packages/lodestar-core'].scripts.build = 'tsdown --custom'
  unrelatedPackages['packages/lodestar-core'].scripts.release = 'commit-and-tag-version --path .'
  assert.deepStrictEqual(run(unrelatedRoot, unrelatedPackages), [])
})

test('typecheck bootstrap rejects missing/reordered validator or selftest (E3/E4)', () => {
  assert.deepStrictEqual(checkTypecheckBootstrap(GOLDEN_TYPECHECK), [])
  const layersSource = readFileSync(join(ROOT, 'scripts/check-test-layers.mjs'), 'utf8')
  assert.ok(layersSource.includes('checkTypecheckBootstrap(typecheck)'))
  const cases = {
    'missing validator': GOLDEN_TYPECHECK.replace('node scripts/check-d3-gates.mjs && ', ''),
    'missing selftest': GOLDEN_TYPECHECK.replace('node --test scripts/test/d3-gates.test.mjs && ', ''),
    'validator after selftest': GOLDEN_TYPECHECK.replace(
      'node scripts/check-d3-gates.mjs && node --test scripts/test/d3-gates.test.mjs',
      'node --test scripts/test/d3-gates.test.mjs && node scripts/check-d3-gates.mjs'
    ),
    'validator before layers': GOLDEN_TYPECHECK.replace(
      'node scripts/check-test-layers.mjs && node scripts/check-d3-gates.mjs',
      'node scripts/check-d3-gates.mjs && node scripts/check-test-layers.mjs'
    ),
    'selftest after tsc': GOLDEN_TYPECHECK.replace(' && node --test scripts/test/d3-gates.test.mjs', '').replace(
      'tsc -b --force',
      'tsc -b --force && node --test scripts/test/d3-gates.test.mjs'
    ),
    'wire reintroduced': `${GOLDEN_TYPECHECK} && node scripts/check-wire-codes.mjs`,
  }
  for (const [name, value] of Object.entries(cases)) {
    assert.ok(checkTypecheckBootstrap(value).length > 0, `bootstrap mutation should be rejected: ${name}`)
  }
  const rootPackage = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(rootPackage.scripts.typecheck, GOLDEN_TYPECHECK)
  assert.equal(rootPackage.scripts['check:d3-gates'], 'node scripts/check-d3-gates.mjs')
  assert.equal(rootPackage.scripts['test:d3-gates'], 'node --test scripts/test/d3-gates.test.mjs')
})

test('workflow full-file comparison catches out-of-block edits (E1/W1-W3)', (t) => {
  const temp = copyRepoToTemp(t)
  const cases = [
    {
      file: WORKFLOW_TEST_REL,
      name: 'job if false',
      mutate: (text) => text.replace('  ci-test:\n', '  ci-test:\n    if: ${{ false }}\n'),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'matrix exclude added',
      mutate: (text) =>
        text.replace('      matrix:\n        include:\n', '      matrix:\n        exclude:\n          - os: windows-latest\n        include:\n'),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'extra job and alias command',
      mutate: (text) => `${text}\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm --silent test:unit\n`,
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'shell alias command',
      mutate: (text) => text.replace('        run: pnpm run test:unit\n', '        run: pnpm --silent test:unit\n'),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'trigger changed',
      mutate: (text) => text.replace("  push:\n    branches: ['main']\n", "  push:\n    branches: ['master']\n"),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'permissions changed',
      mutate: (text) => text.replace('  contents: read\n', '  contents: write\n'),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'action version changed',
      mutate: (text) => text.replace('uses: actions/checkout@v6', 'uses: actions/checkout@v5'),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'gate step removed',
      mutate: (text) => text.replace('      - id: build\n        name: Build packages\n        run: pnpm run build\n\n', ''),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'matrix leg removed',
      mutate: (text) => text.replace('          - os: macos-latest\n            node: 24\n', ''),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'matrix node changed',
      mutate: (text) => text.replace('          - os: ubuntu-latest\n            node: 22\n', '          - os: ubuntu-latest\n            node: 20\n'),
    },
    {
      file: WORKFLOW_TEST_REL,
      name: 'comment changed',
      mutate: (text) => `${text}# extra comment\n`,
    },
    {
      file: WORKFLOW_RELEASE_REL,
      name: 'release adds eval',
      mutate: (text) =>
        text.replace(
          '      - id: test-tarball\n',
          '      - id: extra-eval\n        name: Extra eval\n        run: pnpm run eval:selftest\n\n      - id: test-tarball\n'
        ),
    },
    {
      file: WORKFLOW_RELEASE_REL,
      name: 'release misses integration',
      mutate: (text) => text.replace('      - id: test-integration\n        name: Run integration tests\n        run: pnpm run test:integration\n\n', ''),
    },
    {
      file: WORKFLOW_RELEASE_REL,
      name: 'release misses tarball',
      mutate: (text) => text.replace('      - id: test-tarball\n        name: Smoke the packed tarballs\n        run: pnpm run test:tarball\n', ''),
    },
    {
      file: WORKFLOW_RELEASE_REL,
      name: 'release tag trigger changed',
      mutate: (text) => text.replace("    tags: ['*@*.*.*']", "    tags: ['v*']"),
    },
    {
      file: WORKFLOW_RELEASE_REL,
      name: 'release action version changed',
      mutate: (text) => text.replace('uses: softprops/action-gh-release@v3', 'uses: softprops/action-gh-release@v4'),
    },
    {
      file: WORKFLOW_RELEASE_REL,
      name: 'release publish script changed',
      mutate: (text) => text.replace('          set -Eeuo pipefail\n', '          set -e\n', 1),
    },
  ]
  for (const item of cases) {
    const abs = join(temp, item.file)
    const original = readFileSync(abs, 'utf8')
    const mutated = item.mutate(original)
    assert.notEqual(mutated, original, `mutation did not change file: ${item.name}`)
    writeFileSync(abs, mutated)
    const result = checkD3Gates(temp)
    assert.equal(result.ok, false, `workflow mutation should be rejected: ${item.name}`)
    assert.ok(
      result.problems.some((problem) => problem.includes(item.file)),
      `diagnostic should name ${item.file}: ${item.name}`
    )
    writeFileSync(abs, original)
  }
})

test('docs block, missing files, BOM, CRLF and marker negatives', (t) => {
  const temp = copyRepoToTemp(t)
  const docsPath = join(temp, DOCS_CHECKLIST_REL)
  const originalDocs = readFileSync(docsPath, 'utf8')
  const docsMutations = [
    ['missing integration', (text) => text.replace('7. `pnpm test:integration`\n', '')],
    ['swapped build/unit', (text) => text.replace('4. `pnpm test:unit`\n5. `pnpm build`\n', '4. `pnpm build`\n5. `pnpm test:unit`\n')],
    ['old command in release', (text) => text.replace('9. `pnpm run test:tarball`', '9. `pnpm run eval:selftest`')],
    ['missing end marker', (text) => text.replace('<!-- d3-gates:release:end -->\n', '')],
    ['duplicate marker', (text) => `${text}\n<!-- d3-gates:verifier:start -->\n`],
  ]
  for (const [name, mutate] of docsMutations) {
    const mutated = mutate(originalDocs)
    assert.notEqual(mutated, originalDocs)
    writeFileSync(docsPath, mutated)
    const result = checkD3Gates(temp)
    assert.equal(result.ok, false, `docs mutation should be rejected: ${name}`)
    assert.ok(result.problems.some((problem) => problem.includes(DOCS_CHECKLIST_REL)))
    writeFileSync(docsPath, originalDocs)
  }
  const proseChanged = originalDocs.replace('## 本地聚合与修改', '## 本地聚合（prose 可改）与修改')
  writeFileSync(docsPath, proseChanged)
  assert.equal(checkD3Gates(temp).ok, true, 'prose outside controlled blocks must be allowed')
  writeFileSync(docsPath, originalDocs)

  writeFileSync(docsPath, `\ufeff${originalDocs}`)
  assert.equal(checkD3Gates(temp).ok, false, 'BOM in docs must be rejected')
  writeFileSync(docsPath, originalDocs)

  writeFileSync(docsPath, originalDocs.replace(/\n/g, '\r\n'))
  assert.equal(checkD3Gates(temp).ok, true, 'CRLF must normalize to LF')
  writeFileSync(docsPath, originalDocs)

  const testPath = join(temp, WORKFLOW_TEST_REL)
  const originalTest = readFileSync(testPath, 'utf8')
  writeFileSync(testPath, originalTest.replace(/\n/g, '\r\n'))
  assert.equal(checkD3Gates(temp).ok, true, 'workflow CRLF normalizes')
  writeFileSync(testPath, `\ufeff${originalTest}`)
  assert.equal(checkD3Gates(temp).ok, false, 'BOM in workflow must be rejected')
  writeFileSync(testPath, originalTest)

  const releasePath = join(temp, WORKFLOW_RELEASE_REL)
  const originalRelease = readFileSync(releasePath, 'utf8')
  rmSync(releasePath)
  assert.equal(checkD3Gates(temp).ok, false, 'missing workflow must fail closed')
  writeFileSync(releasePath, originalRelease)
  rmSync(docsPath)
  assert.equal(checkD3Gates(temp).ok, false, 'missing docs must fail closed')
  writeFileSync(docsPath, originalDocs)
  assert.equal(checkD3Gates(temp).ok, true)
})

test('write is idempotent, check never writes, and bad inputs/transaction failures leave all targets unchanged', (t) => {
  const temp = copyRepoToTemp(t)
  const original = targetBytes(temp)
  assert.equal(checkD3Gates(temp).ok, true)
  assert.deepStrictEqual(targetBytes(temp), original)

  writeD3Gates(temp)
  const once = targetBytes(temp)
  assert.equal(once[WORKFLOW_TEST_REL].toString('utf8'), renderTestWorkflow(loadManifest(temp)))
  assert.equal(once[WORKFLOW_RELEASE_REL].toString('utf8'), renderReleaseWorkflow(loadManifest(temp)))
  assert.ok(once[DOCS_CHECKLIST_REL].toString('utf8').includes(renderVerifierDocBlock(loadManifest(temp))))
  assert.ok(once[DOCS_CHECKLIST_REL].toString('utf8').includes(renderReleaseDocBlock(loadManifest(temp))))
  writeD3Gates(temp)
  assert.deepStrictEqual(targetBytes(temp), once)

  const badManifest = loadManifest(temp)
  badManifest.profiles.ci = [...badManifest.profiles.ci].reverse()
  const manifestPath = join(temp, MANIFEST_REL)
  const originalManifest = readFileSync(manifestPath, 'utf8')
  writeFileSync(manifestPath, `${JSON.stringify(badManifest, null, 2)}\n`)
  assert.throws(() => writeD3Gates(temp))
  assert.deepStrictEqual(targetBytes(temp), once)
  writeFileSync(manifestPath, originalManifest)

  const docsPath = join(temp, DOCS_CHECKLIST_REL)
  const originalDocs = readFileSync(docsPath, 'utf8')
  writeFileSync(docsPath, originalDocs.replace('<!-- d3-gates:release:end -->\n', ''))
  const badDocsTree = targetBytes(temp)
  assert.throws(() => writeD3Gates(temp))
  assert.deepStrictEqual(targetBytes(temp), badDocsTree)
  writeFileSync(docsPath, originalDocs)

  let renameCount = 0
  assert.throws(
    () =>
      writeD3Gates(temp, {
        renameSync(from, to) {
          renameCount += 1
          if (renameCount === 2) throw new Error('injected rename failure')
          fsRename(from, to)
        },
      }),
    /--write failed without partial commit/
  )
  assert.deepStrictEqual(targetBytes(temp), once)
  const leftovers = readdirSync(join(temp, '.github', 'workflows')).filter((name) => name.includes('d3-gates-'))
  assert.deepStrictEqual(leftovers, [])
})

test('--write pre-validates docs markers: duplicate/reversed/out-of-order fails before touching workflows (M1)', (t) => {
  const temp = copyRepoToTemp(t)
  const manifestPath = join(temp, MANIFEST_REL)
  const manifest = loadManifest(temp)
  manifest.steps[0].name = 'Run type check changed'
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const docsPath = join(temp, DOCS_CHECKLIST_REL)
  const originalDocs = readFileSync(docsPath, 'utf8')
  const baselineTargets = targetBytes(temp)
  assert.notEqual(renderTestWorkflow(manifest), baselineTargets[WORKFLOW_TEST_REL].toString('utf8'), 'test workflow must differ before bad-docs write check')
  const vStart = '<!-- d3-gates:verifier:start -->'
  const vEnd = '<!-- d3-gates:verifier:end -->'
  const rEnd = '<!-- d3-gates:release:end -->'
  const vStartIndex = originalDocs.indexOf(vStart)
  const vEndIndex = originalDocs.indexOf(vEnd) + vEnd.length
  const verifierBlock = originalDocs.slice(vStartIndex, vEndIndex)
  const withoutVerifier = originalDocs.slice(0, vStartIndex) + originalDocs.slice(vEndIndex)
  const releaseEndIndex = withoutVerifier.indexOf(rEnd) + rEnd.length
  const outOfOrder = `${withoutVerifier.slice(0, releaseEndIndex)}\n\n${verifierBlock}${withoutVerifier.slice(releaseEndIndex)}`
  const mutations = {
    'duplicate verifier start': `${originalDocs}\n${vStart}\n`,
    'duplicate release end': `${originalDocs}\n${rEnd}\n`,
    'reversed verifier markers': originalDocs.replace(vStart, '__D3_END__').replace(vEnd, vStart).replace('__D3_END__', vEnd),
    'release block before verifier block': outOfOrder,
  }
  for (const [name, mutated] of Object.entries(mutations)) {
    assert.notEqual(mutated, originalDocs, `mutation should change docs: ${name}`)
    writeFileSync(docsPath, mutated)
    const before = targetBytes(temp)
    assert.throws(() => writeD3Gates(temp), undefined, `--write should fail: ${name}`)
    const after = targetBytes(temp)
    assert.deepStrictEqual(after, before, `all targets must stay unchanged: ${name}`)
    assert.deepStrictEqual(after[WORKFLOW_TEST_REL], baselineTargets[WORKFLOW_TEST_REL], `test workflow must not be rewritten: ${name}`)
    assert.deepStrictEqual(after[WORKFLOW_RELEASE_REL], baselineTargets[WORKFLOW_RELEASE_REL], `release workflow must not be rewritten: ${name}`)
    writeFileSync(docsPath, originalDocs)
  }
})

test('--write rejects symlink/junction targets and manifest path mismatch without writing', (t) => {
  const temp = copyRepoToTemp(t)
  const original = targetBytes(temp)
  const manifestPath = join(temp, MANIFEST_REL)
  const originalManifest = readFileSync(manifestPath, 'utf8')
  const wrongPath = loadManifest(temp)
  wrongPath.workflows.test.path = '.github/workflows/evil.yml'
  writeFileSync(manifestPath, `${JSON.stringify(wrongPath, null, 2)}\n`)
  assert.throws(() => writeD3Gates(temp))
  assert.deepStrictEqual(targetBytes(temp), original)
  writeFileSync(manifestPath, originalManifest)

  const external = mkdtempSync(join(tmpdir(), 'd3-gates-external-'))
  t.after(() => rmSync(external, { recursive: true, force: true }))
  const externalGithub = join(external, '.github')
  const externalWorkflows = join(externalGithub, 'workflows')
  mkdirSync(externalWorkflows, { recursive: true })
  writeFileSync(join(externalWorkflows, 'test.yml'), readFileSync(join(ROOT, WORKFLOW_TEST_REL)))
  writeFileSync(join(externalWorkflows, 'release.yml'), readFileSync(join(ROOT, WORKFLOW_RELEASE_REL)))
  rmSync(join(temp, '.github'), { recursive: true, force: true })
  try {
    symlinkSync(externalGithub, join(temp, '.github'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    t.skip('symlink/junction creation is not available in this environment')
    return
  }
  assert.throws(() => writeD3Gates(temp), /symlink\/junction is not allowed/)
  assert.equal(readFileSync(join(externalWorkflows, 'test.yml'), 'utf8'), readFileSync(join(ROOT, WORKFLOW_TEST_REL), 'utf8'))
  assert.equal(readFileSync(join(externalWorkflows, 'release.yml'), 'utf8'), readFileSync(join(ROOT, WORKFLOW_RELEASE_REL), 'utf8'))
  assert.ok(existsSync(join(temp, DOCS_CHECKLIST_REL)))
  assert.deepStrictEqual(targetBytes(temp)[DOCS_CHECKLIST_REL], original[DOCS_CHECKLIST_REL])
})

test('README/docs pointers are single-source (E6) and no README D3 command list remains', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  assert.ok(readme.includes('docs/quality-gates.md'))
  assert.ok(readme.includes('pnpm run test'))
  for (const forbidden of [
    'pnpm run typecheck',
    'pnpm run lint',
    'pnpm run format:check',
    'pnpm run test:unit',
    'pnpm run build',
    'pnpm run test:contract',
    'pnpm run test:integration',
    'pnpm run eval:selftest',
    'pnpm run test:tarball',
    'pnpm run check:wire-codes',
  ]) {
    assert.ok(!readme.includes(forbidden), `README must not duplicate D3 command ${forbidden}`)
  }
  const docsReadme = readFileSync(join(ROOT, 'docs/README.md'), 'utf8')
  assert.ok(docsReadme.includes('quality-gates.md'))
})

test('doc block helpers are exact and reject malformed markers', () => {
  const manifest = loadManifest(ROOT)
  const docs = readFileSync(join(ROOT, DOCS_CHECKLIST_REL), 'utf8')
  for (const key of ['verifier', 'release']) {
    const block = extractDocBlock(docs, key)
    assert.equal(block, key === 'verifier' ? renderVerifierDocBlock(manifest) : renderReleaseDocBlock(manifest))
    const replaced = replaceDocBlock(docs, key, block)
    assert.equal(replaced, docs)
  }
  assert.throws(() => extractDocBlock(docs.replace('<!-- d3-gates:verifier:start -->\n', ''), 'verifier'))
  assert.throws(() => extractDocBlock(`${docs}\n<!-- d3-gates:release:start -->\n`, 'release'))
})
