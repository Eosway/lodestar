import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { LEGACY_FAILURE_DUMP_ENV } from '../legacy/v1/failure-dump-gate.mjs'
import { runSuite, tryLegacyFailureDump } from '../legacy/v1/runner.mjs'
import { createScriptedModelEndpoint } from '../runtime/harness.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const CAPSET_DIR = join(REPO_ROOT, 'scripts', 'test', 'fixtures', 'eval-harness-capset')
const SERVER_ENTRY = join(REPO_ROOT, 'apps', 'server', 'dist', 'main.js')
const SHA = 'abcdef1234567'
const MODEL_SECRET = 'CANARY-legacy-runner-model-api-key-p2'
const OUTSIDE_CANARY = 'CANARY-outside-safe-root-must-not-change-p2'
const EXPECTED_FAILURE_KEY = 'expect.replyMustContain[CANARY_EXPECTED_ANSWER]'
const CI_VARIABLES = [
  'CI',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'TF_BUILD',
  'BUILDKITE',
  'JENKINS_URL',
  'TEAMCITY_VERSION',
  'CIRCLECI',
  'TRAVIS',
  'APPVEYOR',
  'BITBUCKET_BUILD_NUMBER',
  'CODEBUILD_BUILD_ID',
  'DRONE',
]
const HOST_KEYS = [LEGACY_FAILURE_DUMP_ENV, ...CI_VARIABLES]
const RUNNER_HOST_KEYS = [...HOST_KEYS, 'LODESTAR_EVAL_SKIP_BUILD', 'LODESTAR_EVAL_SELFTEST_OFFLINE', 'LODESTAR_EVAL_SERVER_ENTRY', 'LODESTAR_EVAL_CAPSET']
const DUMP_FILES = ['approvals.json', 'entries.json', 'inputs.json', 'meta.json', 'server.log', 'stats.json', 'turns.json']

function prepareSandbox(t, prefix) {
  const parent = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'repo')
  const fixtures = join(root, 'fixtures')
  const outside = join(parent, 'outside')
  const tempRoot = join(parent, 'tmp-runs')
  for (const dir of [fixtures, outside, tempRoot]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(fixtures, 'routes.json'), '[]', 'utf8')
  const outsideFile = join(outside, 'canary.txt')
  writeFileSync(outsideFile, OUTSIDE_CANARY, 'utf8')
  return { parent, root, fixtures, outside, outsideFile, tempRoot }
}

function withCleanHostEnv(fn) {
  const saved = new Map(HOST_KEYS.map((key) => [key, process.env[key]]))
  try {
    for (const key of HOST_KEYS) delete process.env[key]
    return fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function withRunnerHostEnv(fn) {
  const saved = new Map(RUNNER_HOST_KEYS.map((key) => [key, process.env[key]]))
  try {
    for (const key of HOST_KEYS) delete process.env[key]
    process.env.LODESTAR_EVAL_SKIP_BUILD = '1'
    delete process.env.LODESTAR_EVAL_SELFTEST_OFFLINE
    process.env.LODESTAR_EVAL_SERVER_ENTRY = SERVER_ENTRY
    process.env.LODESTAR_EVAL_CAPSET = CAPSET_DIR
    return await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function helperFacts(root, options = {}) {
  const canary = 'CANARY-legacy-helper-entry-8c21'
  return {
    root,
    sha: SHA,
    caseSpec: { id: 'case-safe', group: 'A', turns: [] },
    entries: [{ kind: 'assistant_message', text: canary, toolCalls: [{ arguments: { password: canary } }] }],
    turns: [{ index: 0, statuses: ['failed'], error: canary }],
    stub: { hits: { GET: 0 }, exhausts: 0, supportHits: 0, misses: [], invalidRequests: [] },
    server: { getStderr: () => `stderr Bearer ${MODEL_SECRET}` },
    argvFlag: false,
    env: {},
    model: {},
    ...options,
  }
}

function assertNoDumpUnder(root, sandbox) {
  assert.equal(existsSync(join(root, '.local')), false)
  assert.deepEqual(readdirSync(root), ['fixtures'])
  assert.equal(readFileSync(sandbox.outsideFile, 'utf8'), OUTSIDE_CANARY)
  assert.deepEqual(readdirSync(sandbox.outside), ['canary.txt'])
  assert.equal(existsSync(join(sandbox.outside, '.local')), false)
}

function assertSafeWrittenDump(evidenceDir, sandbox) {
  assert.equal(typeof evidenceDir, 'string')
  assert.equal(evidenceDir.startsWith(join(sandbox.root, '.local', 'task', 'evals', 'failures')), true)
  assert.deepEqual(readdirSync(evidenceDir).sort(), DUMP_FILES)
  for (const name of DUMP_FILES) {
    const text = readFileSync(join(evidenceDir, name), 'utf8')
    assert.equal(text.includes(MODEL_SECRET), false, `${name} leaked model api key canary`)
    assert.equal(text.includes('CANARY-legacy-helper-entry-8c21'), false, `${name} leaked helper canary`)
  }
  assert.equal(readFileSync(sandbox.outsideFile, 'utf8'), OUTSIDE_CANARY)
}

test('P2 H1/G1 helper default and CI reject on existing empty valid root: gate forced enabled would write and turn RED', (t) => {
  withCleanHostEnv(() => {
    const sandbox = prepareSandbox(t, 'lodestar-eval-runner-dump-off-')
    const variants = [
      ['env unset', {}],
      ['env 0', { [LEGACY_FAILURE_DUMP_ENV]: '0' }],
      ['env false', { [LEGACY_FAILURE_DUMP_ENV]: 'false' }],
      ['env true', { [LEGACY_FAILURE_DUMP_ENV]: 'true' }],
      ['env empty', { [LEGACY_FAILURE_DUMP_ENV]: '' }],
      ['env blank', { [LEGACY_FAILURE_DUMP_ENV]: '   ' }],
      ['env 01', { [LEGACY_FAILURE_DUMP_ENV]: '01' }],
      ['env unknown', { [LEGACY_FAILURE_DUMP_ENV]: 'unknown' }],
      ...CI_VARIABLES.map((name) => [`CI ${name}`, { CI: name === 'CI' ? 'true' : undefined, [name]: 'true', [LEGACY_FAILURE_DUMP_ENV]: '1' }, true]),
      ['env=1 + flag + CI=true', { [LEGACY_FAILURE_DUMP_ENV]: '1', CI: 'true' }, true],
      ['env=1 + flag + vendor', { [LEGACY_FAILURE_DUMP_ENV]: '1', GITHUB_ACTIONS: 'true' }, true],
    ]
    for (const [label, env, argvFlag = false] of variants) {
      assert.equal(
        tryLegacyFailureDump(helperFacts(sandbox.root, { env, argvFlag, isCI: false })),
        null,
        `${label} must be disabled even though root exists and is writable`
      )
      assertNoDumpUnder(sandbox.root, sandbox)
    }
    const missingRoot = join(sandbox.parent, 'does-not-exist')
    assert.equal(tryLegacyFailureDump(helperFacts(missingRoot, { env: {} })), null)
    assert.equal(existsSync(missingRoot), false)
  })
})

test('P2 H1/G1 helper explicit local env/flag/env+flag writes seven safe files only inside the test sandbox', (t) => {
  withCleanHostEnv(() => {
    const variants = [
      ['env=1', { env: { [LEGACY_FAILURE_DUMP_ENV]: '1' } }],
      ['argvFlag=true', { argvFlag: true }],
      ['env=1 + argvFlag=true', { env: { [LEGACY_FAILURE_DUMP_ENV]: '1' }, argvFlag: true }],
    ]
    for (const [label, options] of variants) {
      const sandbox = prepareSandbox(t, `lodestar-eval-runner-dump-on-${variants.findIndex((item) => item[0] === label)}-`)
      const evidenceDir = tryLegacyFailureDump(helperFacts(sandbox.root, { ...options, model: { MODEL_API_KEY: MODEL_SECRET } }))
      assert.notEqual(evidenceDir, null, label)
      assertSafeWrittenDump(evidenceDir, sandbox)
    }
  })
})

test('P2 M1 caller env/model cannot spoof off real host CI or evade merged secret redaction', (t) => {
  withCleanHostEnv(() => {
    const sandbox = prepareSandbox(t, 'lodestar-eval-runner-host-ci-')
    process.env.CI = 'true'
    const spoofed = tryLegacyFailureDump(
      helperFacts(sandbox.root, {
        env: { CI: 'false', [LEGACY_FAILURE_DUMP_ENV]: '1', MODEL_API_KEY: MODEL_SECRET },
        argvFlag: true,
        isCI: false,
      })
    )
    assert.equal(spoofed, null, 'real process.env CI must win over caller env CI=false/isCI=false')
    assertNoDumpUnder(sandbox.root, sandbox)
    delete process.env.CI
    const enabled = tryLegacyFailureDump(
      helperFacts(sandbox.root, {
        env: { [LEGACY_FAILURE_DUMP_ENV]: '1' },
        model: { MODEL_API_KEY: MODEL_SECRET },
      })
    )
    assertSafeWrittenDump(enabled, sandbox)
  })
})

async function startEndpoint(t, count = 24) {
  const endpoint = await createScriptedModelEndpoint(
    Array.from({ length: count }, () => ({ text: 'wrong reply' })),
    { secrets: [MODEL_SECRET] }
  ).start()
  t.after(async () => {
    await endpoint.close()
  })
  return endpoint
}

function failingCase(id = 'case-fail') {
  return { id, group: 'A', turns: [{ input: 'hello' }], expect: { replyMustContain: ['CANARY_EXPECTED_ANSWER'] } }
}

function runnerOptions(sandbox, endpoint, extra = {}) {
  const model = { MODEL_BASE_URL: endpoint.baseUrl, MODEL_API_KEY: MODEL_SECRET, MODEL_ID: 'eval-scripted' }
  return {
    root: sandbox.root,
    fixturesDir: sandbox.fixtures,
    tempRoot: sandbox.tempRoot,
    sha: SHA,
    model,
    onLog: () => {},
    ...extra,
  }
}

function assertFailureUnchanged(result, label) {
  assert.equal(result.passed, false, label)
  assert.equal(
    result.failures.some((item) => item.key === EXPECTED_FAILURE_KEY),
    true,
    `${label}: ${JSON.stringify(result.failures)}`
  )
  assert.equal(
    result.failures.some((item) => item.key === 'run'),
    false,
    `${label} must not throw/unhandled`
  )
  assert.equal(Array.isArray(result.statuses), true, label)
}

test('P2 G1 legacy runSuite->runCase real failure: default/CI/flag+CI write zero; explicit env/flag writes only sandbox and keeps result', async (t) => {
  const endpoint = await startEndpoint(t)
  await withRunnerHostEnv(async () => {
    const run = async (prefix, extra) => {
      const sandbox = prepareSandbox(t, prefix)
      const results = await runSuite([failingCase()], runnerOptions(sandbox, endpoint, extra))
      assert.equal(results.length, 1)
      return { sandbox, result: results[0] }
    }
    const normal = await run('lodestar-eval-runner-default-', {})
    assertFailureUnchanged(normal.result, 'default')
    assert.equal(normal.result.evidenceDir, undefined)
    assertNoDumpUnder(normal.sandbox.root, normal.sandbox)
    const baselineFailures = JSON.stringify(normal.result.failures)

    const ci = await run('lodestar-eval-runner-ci-', { env: { CI: 'true' } })
    assertFailureUnchanged(ci.result, 'CI')
    assert.equal(ci.result.evidenceDir, undefined)
    assert.equal(JSON.stringify(ci.result.failures), baselineFailures)
    assertNoDumpUnder(ci.sandbox.root, ci.sandbox)

    const ciFlag = await run('lodestar-eval-runner-ci-flag-', { env: { GITHUB_ACTIONS: 'true' }, argvFlag: true })
    assertFailureUnchanged(ciFlag.result, 'CI+flag')
    assert.equal(ciFlag.result.evidenceDir, undefined)
    assert.equal(JSON.stringify(ciFlag.result.failures), baselineFailures)
    assertNoDumpUnder(ciFlag.sandbox.root, ciFlag.sandbox)

    const ciEnvFlag = await run('lodestar-eval-runner-ci-env-flag-', { env: { [LEGACY_FAILURE_DUMP_ENV]: '1', CI: 'true' }, argvFlag: true })
    assertFailureUnchanged(ciEnvFlag.result, 'env=1+flag+CI')
    assert.equal(ciEnvFlag.result.evidenceDir, undefined)
    assertNoDumpUnder(ciEnvFlag.sandbox.root, ciEnvFlag.sandbox)

    for (const [label, extra] of [
      ['env=1', { env: { [LEGACY_FAILURE_DUMP_ENV]: '1' } }],
      ['argvFlag', { argvFlag: true }],
      ['env=1+argvFlag', { env: { [LEGACY_FAILURE_DUMP_ENV]: '1' }, argvFlag: true }],
    ]) {
      const explicit = await run(`lodestar-eval-runner-explicit-${label.replace(/[^a-z0-9]/gi, '-')}-`, extra)
      assertFailureUnchanged(explicit.result, label)
      assert.equal(JSON.stringify(explicit.result.failures), baselineFailures, label)
      assertSafeWrittenDump(explicit.result.evidenceDir, explicit.sandbox)
    }
  })
})

test('P2 G1 runner explicit writes reject traversal/absolute/reserved/control/overlong caseIds without throwing or escaping sandbox', async (t) => {
  const endpoint = await startEndpoint(t, 20)
  await withRunnerHostEnv(async () => {
    const sandbox = prepareSandbox(t, 'lodestar-eval-runner-invalid-ids-')
    const invalidIds = ['../x', '..\\x', 'C:\\evil', '/tmp/evil', 'CON', 'NUL.txt', 'bad\u0001id', '...json', '..', '.', 'aux ', 'A'.repeat(65)]
    const specs = invalidIds.map((id) => failingCase(id))
    const results = await runSuite(
      specs,
      runnerOptions(sandbox, endpoint, {
        env: { [LEGACY_FAILURE_DUMP_ENV]: '1' },
        argvFlag: true,
        concurrency: 1,
      })
    )
    assert.equal(results.length, invalidIds.length)
    let reachedWriterValidation = 0
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]
      const id = invalidIds[index]
      assert.equal(result.passed, false, id)
      assert.equal(result.evidenceDir, undefined, id)
      assert.equal(Array.isArray(result.statuses), true, id)
      if (result.failures.some((item) => item.key === EXPECTED_FAILURE_KEY)) {
        reachedWriterValidation += 1
      } else {
        // 控制字符等非法 title 由真实 server 在创建会话时 HTTP 400 拒绝；runSuite 捕获为 run failure，不 unhandled。
        assert.equal(result.failures.length, 1, id)
        assert.equal(result.failures[0].key, 'run', id)
        assert.match(result.failures[0].reason, /invalid_title|HTTP 400/, id)
      }
    }
    assert.ok(reachedWriterValidation >= 6, `expected traversal/reserved ids to reach judge/writer, reached=${reachedWriterValidation}`)
    assert.equal(existsSync(join(sandbox.root, '.local')), false)
    assert.deepEqual(readdirSync(sandbox.root), ['fixtures'])
    assert.equal(readFileSync(sandbox.outsideFile, 'utf8'), OUTSIDE_CANARY)
    assert.deepEqual(readdirSync(sandbox.outside), ['canary.txt'])
    assert.equal(existsSync(join(sandbox.parent, '.local')), false)
  })
})

test('P2 G1 writer-facing invalid caseIds through enabled helper return null without fs writes or outside changes', (t) => {
  withCleanHostEnv(() => {
    const sandbox = prepareSandbox(t, 'lodestar-eval-runner-writer-invalid-ids-')
    const invalidIds = ['../x', '..\\x', 'C:\\evil', '/tmp/evil', 'CON', 'NUL.txt', 'bad\u0001id', '...json', '..', '.', 'aux ', 'A'.repeat(65)]
    for (const caseId of invalidIds) {
      const result = tryLegacyFailureDump(
        helperFacts(sandbox.root, {
          caseSpec: { id: caseId, group: 'A', turns: [] },
          env: { [LEGACY_FAILURE_DUMP_ENV]: '1' },
          argvFlag: true,
        })
      )
      assert.equal(result, null, caseId)
      assertNoDumpUnder(sandbox.root, sandbox)
    }
  })
})
