import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { assertEvalDistReady, REPO_ROOT, REQUIRED_EVAL_DIST_FILES } from './dist-gate.mjs'

function createBuiltRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-dist-gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const relativePath of REQUIRED_EVAL_DIST_FILES) {
    const full = join(root, ...relativePath.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, '// built fixture\n', 'utf8')
  }
  return root
}

test('P3 dist gate hard-fails missing artifacts with explicit build hint instead of skipping', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-dist-missing-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(
    () => assertEvalDistReady({ root }),
    (error) =>
      /requires built dist files: missing/.test(error.message) &&
      error.message.includes('apps/server/dist/testing.js') &&
      /请先运行 pnpm build/.test(error.message)
  )
})

test('P3 dist gate hard-fails stale server/runtime/capset/spec artifacts instead of skipping', (t) => {
  const root = createBuiltRoot(t)
  assert.doesNotThrow(() => assertEvalDistReady({ root }))
  for (const [srcDir, relative] of [
    ['apps/server/src', 'apps/server/dist/main.js'],
    ['packages/lodestar-runtime/src', 'packages/lodestar-runtime/dist/index.js'],
    ['packages/lodestar-capset/src', 'packages/lodestar-capset/dist/index.js'],
    ['packages/lodestar-capset/src', 'packages/lodestar-capset/dist/node/index.js'],
    ['packages/lodestar-spec/src', 'packages/lodestar-spec/dist/index.js'],
  ]) {
    const fresh = createBuiltRoot(t)
    // 先写 dist 再写更新的 src，模拟修改源码后未 build；不能靠 sleep，直接设置显式更晚 mtime。
    const srcFile = join(fresh, ...srcDir.split('/'), 'newer-than-dist.ts')
    mkdirSync(dirname(srcFile), { recursive: true })
    writeFileSync(srcFile, 'export {}\n', 'utf8')
    const future = new Date(Date.now() + 60_000)
    utimesSync(srcFile, future, future)
    assert.throws(
      () => assertEvalDistReady({ root: fresh }),
      (error) => /requires fresh dist artifacts; stale/.test(error.message) && error.message.includes(relative) && /请先运行 pnpm build/.test(error.message)
    )
  }
})

test('P3 repository dist after pnpm build satisfies the hard gate with zero skip', () => {
  assert.doesNotThrow(() => assertEvalDistReady({ root: REPO_ROOT }))
})

const SERVER_DUAL_ENTRY_FILES = ['apps/server/dist/testing.js', 'apps/server/dist/governed.js']
const PERSISTENCE_DIST_FILE = 'packages/lodestar-persistence/dist/index.js'
const ALL_SERVER_ENTRY_FILES = ['apps/server/dist/index.js', 'apps/server/dist/main.js', ...SERVER_DUAL_ENTRY_FILES]

function setBuiltFileMtime(root, relativePath, mtime) {
  utimesSync(join(root, ...relativePath.split('/')), mtime, mtime)
}

test('eval dist gate reports a missing testing or governed server artifact from its own build root', (t) => {
  for (const relativePath of SERVER_DUAL_ENTRY_FILES) {
    const root = createBuiltRoot(t)
    rmSync(join(root, ...relativePath.split('/')), { force: true })
    assert.throws(
      () => assertEvalDistReady({ root }),
      (error) =>
        /requires built dist files: missing/.test(error.message) &&
        error.message.includes(`missing ${relativePath}；`) &&
        /请先运行 pnpm build/.test(error.message),
      relativePath
    )
  }
})

test('eval dist gate reports the persistence sqlite artifact missing or stale independently', (t) => {
  const missingRoot = createBuiltRoot(t)
  rmSync(join(missingRoot, ...PERSISTENCE_DIST_FILE.split('/')), { force: true })
  assert.throws(
    () => assertEvalDistReady({ root: missingRoot }),
    (error) =>
      /requires built dist files: missing/.test(error.message) &&
      error.message.includes(`missing ${PERSISTENCE_DIST_FILE}；`) &&
      /请先运行 pnpm build/.test(error.message)
  )

  const staleRoot = createBuiltRoot(t)
  const sourceMtime = new Date('2026-01-01T12:00:00.000Z')
  const newerMtime = new Date(sourceMtime.getTime() + 60_000)
  const olderMtime = new Date(sourceMtime.getTime() - 60_000)
  for (const relativePath of [...ALL_SERVER_ENTRY_FILES, PERSISTENCE_DIST_FILE]) {
    setBuiltFileMtime(staleRoot, relativePath, newerMtime)
  }
  const srcFile = join(staleRoot, 'packages', 'lodestar-persistence', 'src', 'newer-than-target.ts')
  mkdirSync(dirname(srcFile), { recursive: true })
  writeFileSync(srcFile, 'export {}\n', 'utf8')
  utimesSync(srcFile, sourceMtime, sourceMtime)
  setBuiltFileMtime(staleRoot, PERSISTENCE_DIST_FILE, olderMtime)
  assert.throws(
    () => assertEvalDistReady({ root: staleRoot }),
    (error) =>
      /requires fresh dist artifacts; stale/.test(error.message) &&
      error.message.includes(`stale ${PERSISTENCE_DIST_FILE}；`) &&
      /请先运行 pnpm build/.test(error.message)
  )
})

test('eval dist gate reports only the stale testing or governed server artifact when other server entries are newer than source', (t) => {
  const sourceMtime = new Date('2026-01-01T12:00:00.000Z')
  const newerMtime = new Date(sourceMtime.getTime() + 60_000)
  const olderMtime = new Date(sourceMtime.getTime() - 60_000)
  for (const relativePath of SERVER_DUAL_ENTRY_FILES) {
    const root = createBuiltRoot(t)
    for (const serverPath of ALL_SERVER_ENTRY_FILES) {
      const full = join(root, ...serverPath.split('/'))
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, '// built fixture\n', 'utf8')
      setBuiltFileMtime(root, serverPath, newerMtime)
    }
    const srcFile = join(root, 'apps', 'server', 'src', 'newer-than-target.ts')
    mkdirSync(dirname(srcFile), { recursive: true })
    writeFileSync(srcFile, 'export {}\n', 'utf8')
    utimesSync(srcFile, sourceMtime, sourceMtime)
    setBuiltFileMtime(root, relativePath, olderMtime)
    assert.throws(
      () => assertEvalDistReady({ root }),
      (error) =>
        /requires fresh dist artifacts; stale/.test(error.message) &&
        error.message.includes(`stale ${relativePath}；`) &&
        /请先运行 pnpm build/.test(error.message),
      relativePath
    )
  }
})
