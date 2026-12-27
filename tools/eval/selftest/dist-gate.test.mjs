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
