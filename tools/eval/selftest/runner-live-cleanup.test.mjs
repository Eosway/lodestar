import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { cleanupLiveFailureEvidence } from './live-failure-cleanup.mjs'

const CASE_ID = 'r-miss'
const SHA = 'abcdef0123456789'
const SUFFIX = '0123456789abcdef'
const ALT_SUFFIX = 'fedcba9876543210'

function tempDir(t, prefix = 'lodestar-live-cleanup-', autoCleanup = true) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  if (autoCleanup) t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function failuresRoot(root) {
  return join(root, '.local', 'task', 'evals', 'failures')
}

function makeGenerated(root, { caseId = CASE_ID, suffix = SUFFIX, sha = SHA, canary = '{"canary":"inside"}\n', base = failuresRoot(root) } = {}) {
  const dir = join(base, sha, `${caseId}-${suffix}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), canary, 'utf8')
  return dir
}

function makeJunction(target, link) {
  mkdirSync(dirname(link), { recursive: true })
  let error
  try {
    symlinkSync(target, link, 'junction')
  } catch (caught) {
    error = caught
  }
  assert.equal(error, undefined, `platform must create directory junction/symlink for cleanup containment test: ${error?.message}`)
}

function spyRm() {
  const calls = []
  return {
    calls,
    rm(target, options) {
      calls.push([target, options])
      return rmSync(target, options)
    },
  }
}

function assertRejected(result, spy, code) {
  assert.equal(result.removed, false)
  assert.equal(result.code, code)
  assert.equal(spy.calls.length, 0, 'dangerous rm must not be called on rejected cleanup target')
}

function cleanupLinksAndRoots(t, links, roots) {
  t.after(() => {
    for (const link of links) {
      try {
        unlinkSync(link)
      } catch {
        /* junction/symlink may already be removed by its test */
      }
    }
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })
}

test('P4 S1 cleanup removes only the exact runCase-generated sandbox directory and preserves sibling evidence', (t) => {
  const root = tempDir(t)
  const target = makeGenerated(root)
  const sibling = makeGenerated(root, { suffix: ALT_SUFFIX, canary: '{"canary":"sibling"}\n' })
  const spy = spyRm()
  const result = cleanupLiveFailureEvidence({ root, evidenceDir: target, caseId: CASE_ID, rm: spy.rm })
  assert.deepEqual(result, { removed: true, code: 'removed' })
  assert.equal(spy.calls.length, 1)
  assert.equal(existsSync(target), false)
  assert.equal(existsSync(join(target, 'meta.json')), false)
  assert.equal(existsSync(sibling), true)
  assert.equal(readFileSync(join(sibling, 'meta.json'), 'utf8'), '{"canary":"sibling"}\n')
})

test('P4 S1 cleanup rejects failures-evil prefix and non-writer directory shapes without any rm call', (t) => {
  const root = tempDir(t)
  const spy = spyRm()
  const evil = makeGenerated(root, { base: join(root, '.local', 'task', 'evals', 'failures-evil'), canary: '{"canary":"failures-evil"}\n' })
  const wrongCase = makeGenerated(root, { caseId: 'other-case', canary: '{"canary":"wrong-case"}\n' })
  const shortSuffix = makeGenerated(root, { suffix: 'abc', canary: '{"canary":"short-suffix"}\n' })
  const nonHex = makeGenerated(root, { suffix: 'zzzzzzzzzzzzzzzz', canary: '{"canary":"non-hex"}\n' })
  const nested = join(makeGenerated(root, { suffix: ALT_SUFFIX }), 'nested')
  mkdirSync(nested, { recursive: true })
  writeFileSync(join(nested, 'canary.txt'), 'nested-canary', 'utf8')
  for (const target of [evil, wrongCase, shortSuffix, nonHex, nested]) {
    assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: target, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_invalid_target')
    assert.equal(existsSync(join(target, 'meta.json')) || existsSync(join(target, 'canary.txt')), true)
  }
  const regularFile = join(failuresRoot(root), SHA, `${CASE_ID}-${SUFFIX}`)
  mkdirSync(dirname(regularFile), { recursive: true })
  writeFileSync(regularFile, 'regular-file-canary', 'utf8')
  assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: regularFile, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_not_directory')
  assert.equal(readFileSync(regularFile, 'utf8'), 'regular-file-canary')
})

test('P4 S1 cleanup rejects traversal and absolute external targets with outside canary unchanged', (t) => {
  const root = tempDir(t)
  const outside = tempDir(t)
  const spy = spyRm()
  const traversalVictim = join(root, '.local', 'task', 'evals', 'victims', `${CASE_ID}-${SUFFIX}`)
  mkdirSync(traversalVictim, { recursive: true })
  writeFileSync(join(traversalVictim, 'canary.txt'), 'traversal-victim', 'utf8')
  const traversal = join(failuresRoot(root), SHA, '..', '..', 'victims', `${CASE_ID}-${SUFFIX}`)
  const rawTraversal = `${failuresRoot(root)}${'/'}..${'/'}..${'/'}victims${'/'}${CASE_ID}-${SUFFIX}`
  const external = makeGenerated(outside, { base: join(outside, 'external') })
  const externalCanary = join(outside, 'outside-canary.txt')
  writeFileSync(externalCanary, 'outside-canary-must-survive', 'utf8')
  for (const target of [traversal, rawTraversal, external]) {
    assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: target, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_invalid_target')
  }
  assert.equal(readFileSync(join(traversalVictim, 'canary.txt'), 'utf8'), 'traversal-victim')
  assert.equal(existsSync(join(external, 'meta.json')), true)
  assert.equal(readFileSync(externalCanary, 'utf8'), 'outside-canary-must-survive')
})

test('P4 S1 cleanup rejects a different-drive target on Windows and an absolute external target on every platform', (t) => {
  const root = tempDir(t)
  const outside = tempDir(t)
  const spy = spyRm()
  const external = makeGenerated(outside, { base: join(outside, 'external') })
  assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: external, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_invalid_target')
  if (process.platform === 'win32') {
    const differentDrive = `Z:\\lodestar-cleanup-different-drive\\${SHA}\\${CASE_ID}-${SUFFIX}`
    assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: differentDrive, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_invalid_target')
  }
  assert.equal(existsSync(join(external, 'meta.json')), true)
})

test('P4 S1 cleanup rejects failures root junction pointing outside with zero rm calls and intact outside canary', (t) => {
  const root = tempDir(t, 'lodestar-live-cleanup-', false)
  const outside = tempDir(t, 'lodestar-live-cleanup-', false)
  const outsideFailures = join(outside, 'outside-failures')
  const outsideTarget = makeGenerated(outside, { base: outsideFailures, canary: '{"canary":"outside-root-junction"}\n' })
  const link = failuresRoot(root)
  makeJunction(outsideFailures, link)
  cleanupLinksAndRoots(t, [link], [root, outside])
  const spy = spyRm()
  const target = join(link, SHA, `${CASE_ID}-${SUFFIX}`)
  assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: target, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_symlink_rejected')
  assert.equal(existsSync(join(outsideTarget, 'meta.json')), true)
  assert.equal(readFileSync(join(outsideTarget, 'meta.json'), 'utf8'), '{"canary":"outside-root-junction"}\n')
})

test('P4 S1 cleanup rejects an injected sandbox root that is itself a junction to outside', (t) => {
  const realRoot = tempDir(t, 'lodestar-live-cleanup-', false)
  const aliasParent = tempDir(t, 'lodestar-live-cleanup-', false)
  const outsideTarget = makeGenerated(realRoot, { canary: '{"canary":"root-alias-outside"}\n' })
  const alias = join(aliasParent, 'alias-root')
  makeJunction(realRoot, alias)
  cleanupLinksAndRoots(t, [alias], [realRoot, aliasParent])
  const spy = spyRm()
  const target = join(alias, '.local', 'task', 'evals', 'failures', SHA, `${CASE_ID}-${SUFFIX}`)
  assertRejected(cleanupLiveFailureEvidence({ root: alias, evidenceDir: target, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_symlink_rejected')
  assert.equal(existsSync(join(outsideTarget, 'meta.json')), true)
  assert.equal(readFileSync(join(outsideTarget, 'meta.json'), 'utf8'), '{"canary":"root-alias-outside"}\n')
})

test('P4 S1 cleanup rejects an intermediate sha directory junction to outside', (t) => {
  const root = tempDir(t, 'lodestar-live-cleanup-', false)
  const outside = tempDir(t, 'lodestar-live-cleanup-', false)
  const outsideSha = join(outside, 'outside-sha')
  const outsideTarget = makeGenerated(outside, { base: outsideSha, canary: '{"canary":"outside-sha-junction"}\n' })
  const failures = failuresRoot(root)
  mkdirSync(failures, { recursive: true })
  const shaLink = join(failures, SHA)
  makeJunction(outsideSha, shaLink)
  cleanupLinksAndRoots(t, [shaLink], [root, outside])
  const spy = spyRm()
  assertRejected(
    cleanupLiveFailureEvidence({ root, evidenceDir: join(shaLink, `${CASE_ID}-${SUFFIX}`), caseId: CASE_ID, rm: spy.rm }),
    spy,
    'cleanup_symlink_rejected'
  )
  assert.equal(existsSync(join(outsideTarget, 'meta.json')), true)
  assert.equal(readFileSync(join(outsideTarget, 'meta.json'), 'utf8'), '{"canary":"outside-sha-junction"}\n')
})

test('P4 S1 cleanup rejects a target leaf junction pointing outside with intact outside canary', (t) => {
  const root = tempDir(t, 'lodestar-live-cleanup-', false)
  const outside = tempDir(t, 'lodestar-live-cleanup-', false)
  const outsideLeaf = join(outside, 'outside-leaf')
  mkdirSync(outsideLeaf, { recursive: true })
  writeFileSync(join(outsideLeaf, 'canary.txt'), 'outside-leaf-canary', 'utf8')
  const shaDir = join(failuresRoot(root), SHA)
  mkdirSync(shaDir, { recursive: true })
  const leafLink = join(shaDir, `${CASE_ID}-${SUFFIX}`)
  makeJunction(outsideLeaf, leafLink)
  cleanupLinksAndRoots(t, [leafLink], [root, outside])
  const spy = spyRm()
  assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: leafLink, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_symlink_rejected')
  assert.equal(existsSync(join(outsideLeaf, 'canary.txt')), true)
  assert.equal(readFileSync(join(outsideLeaf, 'canary.txt'), 'utf8'), 'outside-leaf-canary')
})

test('P4 S1 cleanup rejects a target junction even when its destination stays inside the trusted failures root (lstat guard)', (t) => {
  const root = tempDir(t, 'lodestar-live-cleanup-', false)
  const sibling = makeGenerated(root, { sha: '1234567890abcdef', suffix: ALT_SUFFIX, canary: '{"canary":"inside-sibling-junction"}\n' })
  const shaDir = join(failuresRoot(root), SHA)
  mkdirSync(shaDir, { recursive: true })
  const leafLink = join(shaDir, `${CASE_ID}-${SUFFIX}`)
  makeJunction(sibling, leafLink)
  cleanupLinksAndRoots(t, [leafLink], [root])
  const spy = spyRm()
  assertRejected(cleanupLiveFailureEvidence({ root, evidenceDir: leafLink, caseId: CASE_ID, rm: spy.rm }), spy, 'cleanup_symlink_rejected')
  assert.equal(existsSync(join(sibling, 'meta.json')), true)
  assert.equal(readFileSync(join(sibling, 'meta.json'), 'utf8'), '{"canary":"inside-sibling-junction"}\n')
})

test('P4 S1 cleanup requires realpath containment after lexical checks (injected realpath escape never calls rm)', (t) => {
  const root = tempDir(t)
  const outside = tempDir(t)
  const target = makeGenerated(root)
  const outsideCanary = join(outside, 'outside-realpath-canary.txt')
  writeFileSync(outsideCanary, 'realpath-canary', 'utf8')
  const spy = spyRm()
  assertRejected(
    cleanupLiveFailureEvidence({ root, evidenceDir: target, caseId: CASE_ID, rm: spy.rm, realpath: () => outside }),
    spy,
    'cleanup_containment_failed'
  )
  assert.equal(existsSync(target), true)
  assert.equal(existsSync(join(target, 'meta.json')), true)
  assert.equal(readFileSync(outsideCanary, 'utf8'), 'realpath-canary')
})
