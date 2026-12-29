import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { checkModuleBoundaries } from '../check-module-boundaries.mjs'

const CONTROL_EXPORTS = {
  '.': { types: './dist/index.d.ts', import: './dist/index.js' },
  './persistence': { types: './dist/persistence.d.ts', import: './dist/persistence.js' },
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

function createFixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-module-boundaries-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - apps/*\n  - tools/*\n')
  const controlDir = join(root, 'packages', 'lodestar-control')
  writeJson(join(controlDir, 'package.json'), {
    name: '@eosway/lodestar-control',
    version: '0.0.0',
    private: true,
    type: 'module',
    exports: options.controlExports ?? CONTROL_EXPORTS,
    ...(options.controlManifest ?? {}),
  })
  const controlFiles = {
    'src/facts.ts': 'export interface Id { readonly value: string }\n',
    'src/persistence.ts': "export type * from './facts.js'\n",
    'src/ports.ts': "import type { Id } from './facts.js'\nexport interface Port { readonly id: Id }\n",
    'src/index.ts': "export type * from './facts.js'\nexport type * from './ports.js'\nexport type * from './persistence.js'\n",
    ...(options.controlFiles ?? {}),
  }
  for (const [rel, text] of Object.entries(controlFiles)) writeFile(join(controlDir, rel), text)
  if (options.controlTsconfig !== undefined) {
    writeJson(join(controlDir, 'tsconfig.json'), options.controlTsconfig)
  }
  return root
}

function addPackage(root, dir, name, files = {}, options = {}) {
  const packageDir = join(root, dir)
  writeJson(join(packageDir, 'package.json'), {
    name,
    private: true,
    type: 'module',
    ...(options.manifest ?? {}),
  })
  for (const [rel, text] of Object.entries(files)) writeFile(join(packageDir, rel), text)
  if (options.tsconfig !== undefined) writeJson(join(packageDir, 'tsconfig.json'), options.tsconfig)
  return packageDir
}

function resultProblems(result) {
  return result.problems.join('\n')
}

function addPersistenceFixture(root, options = {}) {
  return addPackage(
    root,
    'packages/lodestar-persistence',
    '@eosway/lodestar-persistence',
    options.files ?? {
      'src/sqlite/index.ts': "import type { Id } from '@eosway/lodestar-control/persistence'\nexport type PersistedId = Id\n",
    },
    {
      manifest: {
        exports: options.exports ?? { './sqlite': { types: './dist/index.d.ts', import: './dist/index.js' } },
        dependencies: options.dependencies ?? { '@eosway/lodestar-control': 'workspace:*' },
        ...(options.manifest ?? {}),
      },
      tsconfig: options.tsconfig ?? { references: [{ path: '../lodestar-control' }] },
    }
  )
}

function addServerWithPersistence(root, options = {}) {
  return addPackage(
    root,
    'apps/server',
    '@eosway/lodestar-server',
    options.files ?? {
      'src/index.ts': "import { openSqliteStore } from '@eosway/lodestar-persistence/sqlite'\nexport const open = openSqliteStore\n",
    },
    {
      manifest: {
        dependencies: options.dependencies ?? {
          '@eosway/lodestar-control': 'workspace:*',
          '@eosway/lodestar-persistence': 'workspace:*',
        },
      },
      tsconfig: options.tsconfig ?? {
        references: [{ path: '../../packages/lodestar-control' }, { path: '../../packages/lodestar-persistence' }],
      },
    }
  )
}

test('allows control package-internal relative imports plus server root and persistence subpath edges', (t) => {
  const root = createFixture(t)
  addPackage(
    root,
    'apps/server',
    '@eosway/lodestar-server',
    {
      'src/index.ts': "import type { Id } from '@eosway/lodestar-control'\nexport type ServerId = Id\n",
    },
    {
      manifest: {
        dependencies: {
          '@eosway/lodestar-control': 'workspace:*',
          '@eosway/lodestar-persistence': 'workspace:*',
        },
      },
      tsconfig: { references: [{ path: '../../packages/lodestar-control' }, { path: '../../packages/lodestar-persistence' }] },
    }
  )
  addPackage(
    root,
    'packages/lodestar-persistence',
    '@eosway/lodestar-persistence',
    {
      'src/sqlite/index.ts': "import type { Id } from '@eosway/lodestar-control/persistence'\nexport type PersistedId = Id\n",
    },
    {
      manifest: {
        exports: { './sqlite': { types: './dist/index.d.ts', import: './dist/index.js' } },
        dependencies: { '@eosway/lodestar-control': 'workspace:*' },
      },
      tsconfig: { references: [{ path: '../lodestar-control' }] },
    }
  )
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, true, resultProblems(result))
  assert.ok(result.edges.includes('apps/server->packages/lodestar-control'))
  assert.ok(result.edges.includes('packages/lodestar-persistence->packages/lodestar-control'))
})

test('rejects reverse imports, wrong entrypoints, and deep control imports from any workspace package', (t) => {
  const root = createFixture(t)
  addPackage(root, 'packages/lodestar-runtime', '@eosway/lodestar-runtime', {
    'src/index.ts': "import type { Id } from '@eosway/lodestar-control'\nexport type RuntimeId = Id\n",
  })
  addPackage(root, 'packages/lodestar-capset', '@eosway/lodestar-capset', {
    'src/index.ts': "export type { Id } from '@eosway/lodestar-control/persistence'\n",
  })
  addPackage(root, 'apps/server', '@eosway/lodestar-server', {
    'src/index.ts': [
      "import type { Id } from '@eosway/lodestar-control/persistence'",
      "import type { Port } from '@eosway/lodestar-control/src/ports.js'",
      'export type ServerTypes = [Id, Port]',
      '',
    ].join('\n'),
  })
  addPackage(root, 'packages/lodestar-persistence', '@eosway/lodestar-persistence', {
    'src/sqlite.ts': "import type { Id } from '@eosway/lodestar-control'\nexport type PersistedId = Id\n",
  })
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /packages\/lodestar-runtime\/src\/index\.ts -> @eosway\/lodestar-control\/src\/index\.ts: forbidden-reverse-import/)
  assert.match(text, /packages\/lodestar-capset\/src\/index\.ts -> @eosway\/lodestar-control\/src\/persistence\.ts: forbidden-reverse-import/)
  assert.match(text, /apps\/server\/src\/index\.ts -> @eosway\/lodestar-control\/src\/persistence\.ts: forbidden-deep-import/)
  assert.match(text, /apps\/server\/src\/index\.ts -> @eosway\/lodestar-control\/src\/ports\.js: forbidden-deep-import/)
  assert.match(text, /packages\/lodestar-persistence\/src\/sqlite\.ts -> @eosway\/lodestar-control\/src\/index\.ts: forbidden-deep-import/)
})

test('rejects control external, Node builtin, environment/network/timer globals', (t) => {
  const root = createFixture(t, {
    controlFiles: {
      'src/bad.ts': [
        "import { readFileSync } from 'node:fs'",
        "import fastify from 'fastify'",
        'export async function bad(): Promise<string> {',
        '  const token = process.env.TOKEN',
        "  await fetch('https://example.invalid')",
        '  setTimeout(() => undefined, 1)',
        '  return token ?? String(readFileSync) + String(fastify)',
        '}',
        '',
      ].join('\n'),
    },
  })
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /src\/bad\.ts -> node:fs: forbidden-node-builtin/)
  assert.match(text, /src\/bad\.ts -> fastify: forbidden-external-import/)
  assert.match(text, /src\/bad\.ts -> @eosway\/lodestar-control: forbidden-global-or-io/)
  assert.match(text, /process/)
  assert.match(text, /fetch/)
  assert.match(text, /setTimeout/)
})

test('rejects control internal barrel imports, cross-package relative paths, and internal cycles', (t) => {
  const root = createFixture(t, {
    controlFiles: {
      'src/other.ts': "export type { Id } from './index.js'\n",
      'src/cycle-a.ts': "export type { Port } from './cycle-b.js'\n",
      'src/cycle-b.ts': "export type { Id } from './cycle-a.js'\n",
    },
  })
  addPackage(root, 'apps/server', '@eosway/lodestar-server', {
    'src/index.ts': 'export const server = 1\n',
  })
  writeFile(
    join(root, 'packages', 'lodestar-control', 'src', 'outside.ts'),
    "import type { ServerId } from '../../../apps/server/src/index.js'\nexport type Bad = ServerId\n"
  )
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /src\/other\.ts -> @eosway\/lodestar-control\/src\/index\.ts: internal-barrel-import/)
  assert.match(text, /src\/outside\.ts -> apps\/server\/src\/index\.ts: forbidden-cross-package-relative/)
  assert.match(text, /internal-cycle/)
  assert.match(text, /cycle-a\.ts/)
  assert.match(text, /cycle-b\.ts/)
})

test('checks type-only imports, re-exports, dynamic literal imports, and fails closed on non-literal dynamic imports', (t) => {
  const root = createFixture(t, {
    controlFiles: {
      'src/dynamic.ts': 'export async function load(target: string): Promise<unknown> { return import(target) }\n',
    },
  })
  addPackage(root, 'packages/lodestar-runtime', '@eosway/lodestar-runtime', {
    'src/edges.ts': [
      "import type { Id } from '@eosway/lodestar-control'",
      "export type { Port } from '@eosway/lodestar-control/persistence'",
      "export type * from '@eosway/lodestar-control'",
      "export const loadControl = async () => import('@eosway/lodestar-control')",
      'export const loadOther = async (target: string) => import(target)',
      'export type Uses = [Id]',
      '',
    ].join('\n'),
  })
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /src\/dynamic\.ts -> @eosway\/lodestar-control: non-literal-dynamic-import/)
  assert.match(text, /packages\/lodestar-runtime\/src\/edges\.ts -> @eosway\/lodestar-control\/src\/index\.ts: forbidden-reverse-import/)
  assert.match(text, /packages\/lodestar-runtime\/src\/edges\.ts -> @eosway\/lodestar-control\/src\/persistence\.ts: forbidden-reverse-import/)
  assert.match(text, /packages\/lodestar-runtime\/src\/edges\.ts -> @eosway\/lodestar-control: non-literal-dynamic-import/)
})

test('resolves relative deep paths, TS path aliases, exports, and fails closed on missing targets', (t) => {
  const root = createFixture(t)
  addPackage(
    root,
    'packages/lodestar-runtime',
    '@eosway/lodestar-runtime',
    {
      'src/relative.ts': "export type { Id } from '../../lodestar-control/src/index.js'\n",
      'src/alias.ts': "export type { Port } from '@control-internal/ports.js'\n",
    },
    {
      tsconfig: {
        compilerOptions: {
          paths: {
            '@control-internal/*': ['../lodestar-control/src/*'],
            '@control-broken/*': ['../lodestar-control/src/missing/*'],
          },
        },
      },
    }
  )
  writeFile(join(root, 'packages', 'lodestar-runtime', 'src', 'broken.ts'), "export type { T } from '@control-broken/x.js'\n")
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /relative\.ts -> @eosway\/lodestar-control\/src\/index\.ts: forbidden-cross-package-relative/)
  assert.match(text, /alias\.ts -> @eosway\/lodestar-control\/src\/ports\.ts: forbidden-deep-import .*tsconfig path @control-internal\/\*/)
  assert.match(text, /broken\.ts -> @eosway\/lodestar-control\/src\/missing\/x\.js: forbidden-deep-import/)
})

test('validates strict control exports shape and private/no-production-dependency manifest', (t) => {
  const badExports = createFixture(t, {
    controlExports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './persistence': { types: './dist/persistence.d.ts', import: './dist/persistence.js' },
      './internal/*': './dist/*',
    },
    controlManifest: { private: false, dependencies: { fastify: '^5.0.0' }, exports: undefined },
  })
  const exportsResult = checkModuleBoundaries(badExports)
  assert.equal(exportsResult.ok, false)
  assert.match(resultProblems(exportsResult), /invalid-control-exports/)
  // remove the undefined key from JSON serialization if it survived; ensure a bad target is explicit
  const badTarget = createFixture(t, {
    controlExports: {
      '.': { types: './dist/index.d.ts', import: './dist/wrong.js' },
      './persistence': { types: './dist/persistence.d.ts', import: './dist/persistence.js' },
    },
    controlManifest: { private: true, dependencies: { fastify: '^5.0.0' } },
  })
  const targetResult = checkModuleBoundaries(badTarget)
  assert.equal(targetResult.ok, false)
  const targetText = resultProblems(targetResult)
  assert.match(targetText, /invalid-control-exports/)
  assert.match(targetText, /forbidden-control-dependency/)
})

test('checks declared workspace dependencies and TS project references in both directions', (t) => {
  const root = createFixture(t, {
    controlTsconfig: { references: [{ path: '../lodestar-runtime' }] },
  })
  addPackage(
    root,
    'packages/lodestar-runtime',
    '@eosway/lodestar-runtime',
    {
      'src/index.ts': 'export const runtime = 1\n',
    },
    {
      manifest: { dependencies: { '@eosway/lodestar-control': 'workspace:*' } },
      tsconfig: { references: [{ path: '../lodestar-control' }] },
    }
  )
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /packages\/lodestar-runtime\/package\.json -> @eosway\/lodestar-control: forbidden-declared-dependency/)
  assert.match(text, /packages\/lodestar-runtime\/tsconfig\.json -> packages\/lodestar-control: forbidden-reverse-reference/)
  assert.match(text, /packages\/lodestar-control\/tsconfig\.json -> packages\/lodestar-runtime: forbidden-control-reference/)
})

test('reports direct and indirect package cycles that include control', (t) => {
  const root = createFixture(t, {
    controlTsconfig: { references: [{ path: '../../apps/server' }] },
  })
  addPackage(
    root,
    'apps/server',
    '@eosway/lodestar-server',
    {
      'src/index.ts': "import type { Id } from '@eosway/lodestar-control'\nexport type ServerId = Id\n",
    },
    {
      manifest: { dependencies: { '@eosway/lodestar-control': 'workspace:*' } },
      tsconfig: { references: [{ path: '../../packages/lodestar-control' }] },
    }
  )
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /package-cycle/)
  assert.match(text, /packages\/lodestar-control -> apps\/server -> packages\/lodestar-control|packages\/lodestar-control -> packages\/lodestar-control/)
})

test('real repository passes the control boundary guard', () => {
  const result = checkModuleBoundaries()
  assert.equal(result.ok, true, resultProblems(result))
  assert.ok(result.packages.includes('packages/lodestar-control'))
  assert.ok(result.files.includes('packages/lodestar-control/src/index.ts'))
})

test('allows server persistence sqlite edge and persistence control persistence type edge', (t) => {
  const root = createFixture(t)
  addPersistenceFixture(root)
  addServerWithPersistence(root)
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, true, resultProblems(result))
  assert.ok(result.edges.includes('apps/server->packages/lodestar-persistence'))
  assert.ok(result.edges.includes('packages/lodestar-persistence->packages/lodestar-control'))
})

test('rejects persistence exports shape, private, dependency and declaration/reference violations', (t) => {
  const badExports = createFixture(t)
  addPersistenceFixture(badExports, {
    exports: {
      './sqlite': { types: './dist/index.d.ts', import: './dist/wrong.js' },
      './extra': { types: './dist/extra.d.ts', import: './dist/extra.js' },
    },
    manifest: { private: false, main: './dist/index.js', types: './dist/index.d.ts' },
  })
  addServerWithPersistence(badExports)
  const result = checkModuleBoundaries(badExports)
  assert.equal(result.ok, false)
  assert.match(resultProblems(result), /invalid-persistence-exports/)
  assert.match(resultProblems(result), /invalid-persistence-package/)

  const badDeps = createFixture(t)
  addPersistenceFixture(badDeps, {
    dependencies: {
      '@eosway/lodestar-control': 'workspace:*',
      '@eosway/lodestar-runtime': 'workspace:*',
    },
  })
  addServerWithPersistence(badDeps, {
    dependencies: { '@eosway/lodestar-control': 'workspace:*' },
    tsconfig: { references: [{ path: '../../packages/lodestar-control' }] },
  })
  const depsResult = checkModuleBoundaries(badDeps)
  assert.equal(depsResult.ok, false)
  const depsText = resultProblems(depsResult)
  assert.match(depsText, /invalid-persistence-dependency/)
  assert.match(depsText, /missing-persistence-dependency/)
  assert.match(depsText, /missing-persistence-reference/)
})

test('rejects persistence direct or indirect runtime/server/spec aliases and imports', (t) => {
  const root = createFixture(t)
  addPersistenceFixture(root, {
    files: {
      'src/sqlite/index.ts': [
        "import type { Id } from '@eosway/lodestar-control/persistence'",
        "import { runtimeValue } from '@eosway/lodestar-runtime'",
        "import { serverValue } from '@eosway/lodestar-server'",
        "import { specValue } from '@eosway/lodestar-spec'",
        "import external from 'fastify'",
        'export type PersistedId = Id',
        'export const values = [runtimeValue, serverValue, specValue, external]',
        '',
      ].join('\n'),
    },
  })
  addServerWithPersistence(root)
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /forbidden-persistence-dependency/)
  assert.match(text, /forbidden-external-import/)
})

test('permits the eval workspace dependency and only the D2 adapter public SQLite import', (t) => {
  const root = createFixture(t)
  addPersistenceFixture(root)
  addServerWithPersistence(root)
  const sqliteImport = "import { openSqliteStore } from '@eosway/lodestar-persistence/sqlite'\n"
  addPackage(
    root,
    'tools/eval',
    '@eosway/lodestar-eval',
    { 'adapters/d2-runtime.mjs': sqliteImport },
    { manifest: { dependencies: { '@eosway/lodestar-persistence': 'workspace:*' } } }
  )
  const valid = checkModuleBoundaries(root)
  assert.equal(valid.ok, true, resultProblems(valid))

  writeFile(join(root, 'tools/eval/adapters/other.mjs'), sqliteImport)
  writeFile(join(root, 'tools/eval/adapters/d2-runtime.mjs'), "import { openSqliteStore } from '../../../packages/lodestar-persistence/src/sqlite/index.js'\n")
  const invalid = checkModuleBoundaries(root)
  assert.equal(invalid.ok, false)
  const problems = resultProblems(invalid)
  assert.match(problems, /adapters\/other\.mjs.*forbidden-reverse-import/)
  assert.match(problems, /adapters\/d2-runtime\.mjs.*forbidden-reverse-import/)
})

test('rejects server persistence deep or wrong subpath imports and missing references', (t) => {
  const root = createFixture(t)
  addPersistenceFixture(root)
  addServerWithPersistence(root, {
    files: {
      'src/index.ts': [
        "import { openSqliteStore } from '@eosway/lodestar-persistence'",
        "import { deep } from '@eosway/lodestar-persistence/src/sqlite/index.js'",
        "import { wrong } from '@eosway/lodestar-persistence/wrong'",
        'export const values = [openSqliteStore, deep, wrong]',
        '',
      ].join('\n'),
    },
    tsconfig: { references: [{ path: '../../packages/lodestar-control' }] },
  })
  const result = checkModuleBoundaries(root)
  assert.equal(result.ok, false)
  const text = resultProblems(result)
  assert.match(text, /forbidden-deep-import/)
  assert.match(text, /missing-persistence-reference/)

  const typeValue = createFixture(t)
  addPersistenceFixture(typeValue, {
    files: {
      'src/sqlite/index.ts': "import { Id } from '@eosway/lodestar-control/persistence'\nexport type PersistedId = Id\n",
    },
  })
  addServerWithPersistence(typeValue)
  const valueResult = checkModuleBoundaries(typeValue)
  assert.equal(valueResult.ok, false)
  assert.match(resultProblems(valueResult), /forbidden-value-import/)
})
