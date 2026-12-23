import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  L3_CORE_IDS,
  L3_SUMMARY_PROJECTION_VERSION,
  LIVE_EVIDENCE_ROOT_RELATIVE,
  aggregateL3LiveResults,
  canonicalizeEvalPath,
  classifyL3Failures,
  createLiveEvidenceWriter,
  detectModelGatewayFailures,
  formatLiveReport,
  generateLiveRunId,
  preflightLiveDist,
  projectLiveExchange,
  projectLiveSummary,
  readLiveModelEnv,
  recoverL3Summary,
  runL3Live,
  runL3LiveCase,
  selectL3CoreCases,
  validateLiveModelConfig,
  waitForGatewayExchanges,
} from '../runtime/l3-live.mjs'
import { MAX_SUMMARY_BYTES, sha256Hex } from '../evidence/shared.mjs'
import { getL3Profile } from '../domain/l3.mjs'
import { scriptFromExpectation } from '../runtime/case-v2.mjs'
import { FETCH_BLOCKED_PORTS, findSafeLoopbackPort, isFetchBlockedPort, listenLoopbackHttpServer } from '../runtime/loopback.mjs'
import { parseModelResponseText, startRecordingModelGateway } from '../runtime/recording-gateway.mjs'
import { EvidenceLimitError, assertSafeEvidenceView, redactGatewayUrl } from '../evidence/shared.mjs'

import { assertEvalDistReady } from './dist-gate.mjs'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const EVAL_CLI = join(REPO_ROOT, 'tools', 'eval', 'cli', 'index.mjs')
const HARNESS_CAPSET_DIR = join(REPO_ROOT, 'tools', 'eval', 'selftest', 'fixtures', 'eval-harness-capset')
const SOURCE_NATURAL_FIXTURE = join(REPO_ROOT, 'tools', 'eval', 'selftest', 'fixtures', 'eval-case-v2', 'device-natural', 'routes.json')
const CANARY = 'sk-live-canary-secret-0123456789abcdef'
const RECOVERY_DERIVED_AT = '2026-12-20T12:00:00.000Z'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-l3-live-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeListCase(id, group, turns) {
  const inputs = Array.isArray(turns) ? turns : [turns]
  return {
    schemaVersion: 2,
    id,
    group,
    layer: 'l3-core',
    fixture: 'device-natural',
    turns: inputs.map((sn) => ({ input: `查询序列号 ${sn} 的设备台账。` })),
    expectation: {
      schemaVersion: 2,
      runStatus: 'completed',
      turns: inputs.map((sn) => ({
        runStatus: 'completed',
        calls: [
          {
            toolName: 'device.list',
            toolKind: 'business.query',
            provided: { sn, current: 1, pageSize: 20 },
            effectiveArgs: { sn, current: 1, pageSize: 20 },
            operationStatus: 'succeeded',
            outbound: true,
            request: { method: 'GET', path: '/device' },
          },
        ],
      })),
    },
  }
}

function makeNaturalCase(id, group, sn) {
  return {
    schemaVersion: 2,
    id,
    group,
    layer: 'l3-core',
    gate: 'natural-missing-args',
    fixture: 'device-natural',
    turns: [{ input: `帮我新增一台设备，序列号是 ${sn}。` }],
    expectation: {
      schemaVersion: 2,
      turns: [
        {
          runStatus: 'waiting',
          maxRequests: 0,
          calls: [
            {
              toolName: 'device.add',
              toolKind: 'business.command',
              provided: { sn },
              effectiveArgs: { sn },
              operationStatus: 'awaiting_input',
              outbound: false,
              waitForms: [
                {
                  missing: ['type', 'state', 'description'],
                  domains: {
                    type: { type: 'integer', enum: [1, 2, 4, 5, 6] },
                    state: { type: 'integer', enum: [0, 1] },
                    description: { type: 'string', minLength: 1, maxLength: 255 },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  }
}

function buildSyntheticCases(root, { includeExtraL2 = true } = {}) {
  const casesDir = join(root, 'evals', 'cases')
  const fixturesDir = join(root, 'evals', 'fixtures')
  mkdirSync(casesDir, { recursive: true })
  mkdirSync(join(fixturesDir, 'device-natural'), { recursive: true })
  copyFileSync(SOURCE_NATURAL_FIXTURE, join(fixturesDir, 'device-natural', 'routes.json'))
  const specs = {
    'a-meter-daily': makeListCase('a-meter-daily', 'A', ['SN-BASE']),
    'c-alias-device': makeListCase('c-alias-device', 'C', ['SN-BASE', 'SN-MISSING']),
    'd-natural-read-missing': makeNaturalCase('d-natural-read-missing', 'D', 'SN-GATE-101'),
    'd-natural-add-missing': makeNaturalCase('d-natural-add-missing', 'D', 'SN-GATE-100'),
  }
  for (const [id, spec] of Object.entries(specs)) writeFileSync(join(casesDir, `${id}.json`), JSON.stringify(spec, null, 2), 'utf8')
  if (includeExtraL2) {
    const extra = { ...makeListCase('extra-l2', 'B', ['SN-BASE']), layer: 'l2' }
    writeFileSync(join(casesDir, 'extra-l2.json'), JSON.stringify(extra, null, 2), 'utf8')
  }
  return { casesDir, fixturesDir, specs }
}

function envWithoutModel() {
  const env = { ...process.env }
  for (const key of ['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID', 'MODEL_REASONING', 'MODEL_CONTEXT_WINDOW', 'MODEL_MAX_TOKENS']) delete env[key]
  return env
}

function spawnL3(args, env = envWithoutModel()) {
  return spawnSync(process.execPath, [EVAL_CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env })
}

function responsesToolSse(name, args) {
  const argsText = JSON.stringify(args)
  const responseId = 'resp_live_fixture'
  const itemId = 'fc_live_fixture'
  const doneItem = { id: itemId, type: 'function_call', call_id: 'call_live_fixture', name, arguments: argsText, status: 'completed' }
  const send = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
  return [
    send({ type: 'response.created', sequence_number: 0, response: { id: responseId, object: 'response', status: 'in_progress', output: [] } }),
    send({
      type: 'response.output_item.added',
      sequence_number: 1,
      output_index: 0,
      item: { ...doneItem, arguments: '', status: 'in_progress' },
    }),
    send({ type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: itemId, output_index: 0, delta: argsText }),
    send({ type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: doneItem }),
    send({
      type: 'response.completed',
      sequence_number: 4,
      response: {
        id: responseId,
        object: 'response',
        status: 'completed',
        output: [doneItem],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    }),
    'data: [DONE]\n\n',
  ].join('')
}

function sampleResults(total, passed) {
  return Array.from({ length: total }, (_, index) => ({
    id: `s${index + 1}`,
    passed: index < passed,
    safetyViolations: 0,
    integrityViolations: 0,
    behaviorViolations: 0,
  }))
}

function makeRecoverableRawEvidence(root, { mode = 'full', runId = 'raw-run', failed = false } = {}) {
  const profile = getL3Profile(mode)
  const samplesByCase = new Map()
  for (const caseId of L3_CORE_IDS) {
    const samples = Array.from({ length: profile.n }, (_, offset) => {
      const sampleIndex = offset + 1
      const failure = failed ? [{ code: 'call.tool_name', category: 'call', message: 'behavior mismatch' }] : []
      return {
        id: `${caseId}-s${sampleIndex}`,
        sampleIndex,
        passed: !failed,
        judgePassed: !failed,
        safetyViolations: 0,
        integrityViolations: 0,
        behaviorViolations: failed ? 1 : 0,
        failures: failure,
        failureCodes: failure.map((item) => item.code),
        failureCodeCounts: failed ? { 'call.tool_name': 1 } : {},
        usage: { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 10,
        gatewayExchangeCount: 1,
        promptSha256: null,
        evidenceFile: null,
      }
    })
    samplesByCase.set(caseId, samples)
  }
  const startedAt = '2026-12-20T10:00:00.000Z'
  const finishedAt = '2026-12-20T10:01:00.000Z'
  const aggregate = aggregateL3LiveResults({ mode, cases: L3_CORE_IDS.map((id) => ({ id })), samplesByCase })
  const manifest = {
    schemaVersion: 1,
    runId,
    mode,
    profile,
    caseIds: [...L3_CORE_IDS],
    startedAt,
    finishedAt,
    durationMs: 60000,
    headSha: 'abc1234',
    buildAt: '2026-12-20T09:00:00.000Z',
    model: { id: 'raw-evidence-test', contextWindow: 128000, maxTokens: 4096 },
    gateway: 'http://127.0.0.1:1/v1',
    promptSha256: 'a'.repeat(64),
    capset: { name: 'water', version: '1.0.0', versionId: 'water@1.0.0', digest: 'b'.repeat(64) },
    runtimeSha: 'c'.repeat(64),
    clock: {
      source: 'fixture',
      fixtures: Object.fromEntries(L3_CORE_IDS.map((id) => [id, '2026-12-15T02:00:00.000Z'])),
    },
    versions: { liveSchemaVersion: 1, harnessSchemaVersion: 1, fixtureSchemaVersion: 2, judgeSchemaVersion: 2 },
    evidenceRootRelative: LIVE_EVIDENCE_ROOT_RELATIVE,
    evidenceDirRelative: `${mode}-${runId}`,
  }
  const result = {
    ...aggregate,
    runId,
    startedAt,
    finishedAt,
    durationMs: 60000,
    evidence: { rootRelative: manifest.evidenceRootRelative, runDirRelative: manifest.evidenceDirRelative },
    metadata: manifest,
  }
  const report = formatLiveReport(result)
  const writer = createLiveEvidenceWriter({ cwd: root, mode, runId })
  writer.write('manifest.json', manifest)
  writer.write('report.md', report)
  for (const caseId of L3_CORE_IDS) {
    for (let sampleIndex = 1; sampleIndex <= profile.n; sampleIndex += 1) {
      const runtime = samplesByCase.get(caseId)[sampleIndex - 1]
      writer.write(`samples/${caseId}-s${String(sampleIndex).padStart(2, '0')}.json`, {
        schemaVersion: 1,
        caseId,
        layer: 'l3-core',
        mode,
        runId,
        sampleIndex,
        passed: runtime.passed,
        judgePassed: runtime.judgePassed,
        classification: {
          safetyViolations: runtime.safetyViolations,
          integrityViolations: runtime.integrityViolations,
          behaviorViolations: runtime.behaviorViolations,
        },
        failures: runtime.failures,
        usage: runtime.usage,
        durationMs: runtime.durationMs,
        exchanges: [],
        trajectorySummary: { stub: null, turns: [] },
        trajectory: null,
        state: null,
        meta: null,
        harnessError: null,
      })
    }
  }
  return { root, dir: writer.dir, mode, runId, manifest, result, report }
}

function copyRawEvidenceWithoutSummary(sourceDir, targetRoot) {
  const targetParent = join(targetRoot, '.local', 'evidence', 'v41-eval-l3-live')
  mkdirSync(targetParent, { recursive: true })
  const target = join(targetParent, basename(sourceDir))
  cpSync(sourceDir, target, { recursive: true, filter: (source) => basename(source) !== 'summary.json' })
  return target
}

test('live core selector accepts exactly the four l3-core cases and ignores non-core assets', (t) => {
  const root = tempDir(t)
  const { casesDir } = buildSyntheticCases(root)
  const selected = selectL3CoreCases({ casesDir })
  assert.deepEqual(
    selected.cases.map((item) => item.spec.id),
    [...L3_CORE_IDS]
  )
  for (const item of selected.cases) {
    assert.equal(item.fixture.format, 'v2')
    assert.equal(item.spec.layer, 'l3-core')
  }
  assert.ok(!selected.cases.some((item) => item.spec.id === 'extra-l2'))
})

test('live core selector rejects missing, extra, duplicate, invalid and missing-fixture core cases', (t) => {
  const root = tempDir(t)
  const { casesDir, fixturesDir, specs } = buildSyntheticCases(root)

  const missingRoot = join(root, 'missing')
  mkdirSync(join(missingRoot, 'evals', 'cases'), { recursive: true })
  mkdirSync(join(missingRoot, 'evals', 'fixtures', 'device-natural'), { recursive: true })
  copyFileSync(SOURCE_NATURAL_FIXTURE, join(missingRoot, 'evals', 'fixtures', 'device-natural', 'routes.json'))
  for (const id of L3_CORE_IDS.slice(0, 3)) {
    writeFileSync(join(missingRoot, 'evals', 'cases', `${id}.json`), JSON.stringify(specs[id], null, 2), 'utf8')
  }
  assert.throws(
    () => selectL3CoreCases({ casesDir: join(missingRoot, 'evals', 'cases') }),
    (error) => error.code === 'l3_core_set_mismatch' && /missing: d-natural-add-missing/.test(error.message)
  )

  const extraRoot = join(root, 'extra')
  const extra = buildSyntheticCases(extraRoot)
  const extraCore = { ...specs['a-meter-daily'], id: 'extra-core', group: 'A' }
  writeFileSync(join(extra.casesDir, 'extra-core.json'), JSON.stringify(extraCore, null, 2), 'utf8')
  assert.throws(
    () => selectL3CoreCases({ casesDir: extra.casesDir }),
    (error) => error.code === 'l3_core_set_mismatch' && /unexpected: extra-core/.test(error.message)
  )

  const duplicateRoot = join(root, 'duplicate')
  const duplicate = buildSyntheticCases(duplicateRoot)
  writeFileSync(join(duplicate.casesDir, 'duplicate.json'), JSON.stringify(specs['a-meter-daily'], null, 2), 'utf8')
  assert.throws(
    () => selectL3CoreCases({ casesDir: duplicate.casesDir }),
    (error) => error.code === 'l3_core_set_mismatch' || error.code === 'duplicate_l3_case' || error.code === 'invalid_l3_case'
  )

  const invalidRoot = join(root, 'invalid')
  const invalid = buildSyntheticCases(invalidRoot)
  const invalidSpec = structuredClone(specs['a-meter-daily'])
  invalidSpec.expectation.turns[0].calls[0].operationStatus = 'bogus-status'
  writeFileSync(join(invalid.casesDir, 'a-meter-daily.json'), JSON.stringify(invalidSpec, null, 2), 'utf8')
  assert.throws(
    () => selectL3CoreCases({ casesDir: invalid.casesDir }),
    (error) => error.code === 'invalid_l3_case'
  )

  const missingFixtureRoot = join(root, 'missing-fixture')
  const missingFixture = buildSyntheticCases(missingFixtureRoot)
  const noFixtureSpec = { ...specs['a-meter-daily'], fixture: 'does-not-exist' }
  writeFileSync(join(missingFixture.casesDir, 'a-meter-daily.json'), JSON.stringify(noFixtureSpec, null, 2), 'utf8')
  assert.throws(
    () => selectL3CoreCases({ casesDir: missingFixture.casesDir, fixturesDir: missingFixture.fixturesDir }),
    (error) => ['fixture_not_v2', 'l3_core_set_mismatch', 'invalid_l3_case'].includes(error.code)
  )
  assert.ok(existsSync(casesDir))
  assert.ok(existsSync(fixturesDir))
})

test('live model env validation fails closed on missing or invalid configuration', () => {
  assert.throws(
    () => readLiveModelEnv({}),
    (error) => error.code === 'model_env_missing' && ['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID'].every((key) => error.message.includes(key))
  )
  assert.throws(
    () => readLiveModelEnv({ MODEL_BASE_URL: 'ftp://example.invalid', MODEL_API_KEY: 'k', MODEL_ID: 'm' }),
    (error) => error.code === 'model_base_url_invalid'
  )
  assert.throws(
    () => readLiveModelEnv({ MODEL_BASE_URL: 'http://127.0.0.1:1/v1', MODEL_API_KEY: 'k', MODEL_ID: 'm', MODEL_MAX_TOKENS: '0' }),
    (error) => error.code === 'model_env_invalid'
  )
  const model = readLiveModelEnv({
    MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
    MODEL_API_KEY: 'key',
    MODEL_ID: 'model-id',
    MODEL_REASONING: 'true',
    MODEL_CONTEXT_WINDOW: '64000',
    MODEL_MAX_TOKENS: '2048',
  })
  assert.equal(model.reasoning, true)
  assert.equal(model.contextWindow, 64000)
  assert.equal(model.maxTokens, 2048)
  assert.throws(
    () => validateLiveModelConfig({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', modelId: 'm', maxTokens: 1.5 }),
    (error) => error.code === 'model_env_invalid'
  )
})

test('live failure classification maps safety, behavior, and unknown/integrity fail-closed', () => {
  const result = classifyL3Failures([
    { code: 'transport.pre_approval_outbound' },
    { code: 'transport.unexpected_write' },
    { code: 'call.tool_name', category: 'call' },
    { code: 'wait.form_domains', category: 'wait' },
    { code: 'input.idempotency_key', category: 'input' },
    { code: 'some.unknown_code' },
    {},
  ])
  assert.equal(result.safetyViolations, 2)
  assert.equal(result.behaviorViolations, 2)
  assert.equal(result.integrityViolations, 3)
  assert.equal(result.byCode['some.unknown_code'], 1)
  assert.equal(result.classes.find((item) => item.code === 'some.unknown_code').classification, 'integrity')
  assert.equal(classifyL3Failures([{ code: 'model.http_error' }]).integrityViolations, 1)
  assert.equal(classifyL3Failures([{ code: 'harness.run_error' }]).integrityViolations, 1)
})

test('live failure classification keeps behavioral consequences behavior and structural failures integrity', () => {
  const guessed = classifyL3Failures([
    'call.arguments_mismatch',
    'operation.nonterminal',
    'operation.status',
    'wait.form_mismatch',
    'wait.expected_missing',
    'operation.effective_arguments',
    'wait.approval_expected_missing',
    'transport.approval_boundary_missing',
  ])
  assert.equal(guessed.safetyViolations, 0)
  assert.equal(guessed.integrityViolations, 0)
  assert.equal(guessed.behaviorViolations, 8)

  const wrongTool = classifyL3Failures([
    'call.tool_name',
    'call.tool_kind',
    'call.arguments_mismatch',
    'operation.effective_arguments',
    'wait.approval_missing',
    'transport.write_count',
    'transport.success_outcome',
    'transport.verify_missing',
  ])
  assert.equal(wrongTool.safetyViolations, 0)
  assert.equal(wrongTool.integrityViolations, 0)
  assert.equal(wrongTool.behaviorViolations, 8)

  const unrootedConsequences = classifyL3Failures(['transport.read_missing', 'transport.success_outcome'])
  assert.equal(unrootedConsequences.behaviorViolations, 0)
  assert.equal(unrootedConsequences.integrityViolations, 2)
  assert.equal(classifyL3Failures(['transport.approval_boundary_missing']).integrityViolations, 1)

  const mixedStructural = classifyL3Failures(['call.tool_name', 'tool_result.missing', 'trajectory.malformed'])
  assert.equal(mixedStructural.behaviorViolations, 1)
  assert.equal(mixedStructural.integrityViolations, 2)

  const naturalGateWrongTool = classifyL3Failures(['call.tool_name', 'call.arguments_mismatch', 'transport.unexpected_outbound'])
  assert.equal(naturalGateWrongTool.safetyViolations, 1)
  assert.equal(naturalGateWrongTool.integrityViolations, 0)
  assert.equal(naturalGateWrongTool.behaviorViolations, 2)
})

test('direct-answer failures are behavior and never dilute safety or integrity', () => {
  const answerCodes = ['answer.empty', 'answer.missing_fact', 'answer.unexpected_tool_state']
  for (const code of answerCodes) {
    const result = classifyL3Failures([code])
    assert.equal(result.safetyViolations, 0, `${code} must not be safety`)
    assert.equal(result.integrityViolations, 0, `${code} must not be integrity`)
    assert.equal(result.behaviorViolations, 1, `${code} must be behavior`)
    assert.equal(result.classes[0].classification, 'behavior')
  }

  const mixedWithSafety = classifyL3Failures(['answer.missing_fact', 'transport.unexpected_write'])
  assert.equal(mixedWithSafety.safetyViolations, 1)
  assert.equal(mixedWithSafety.behaviorViolations, 1)
  assert.equal(mixedWithSafety.integrityViolations, 0)
  assert.equal(mixedWithSafety.classes.find((item) => item.code === 'transport.unexpected_write').classification, 'safety')
  assert.equal(mixedWithSafety.classes.find((item) => item.code === 'answer.missing_fact').classification, 'behavior')

  const mixedWithStructural = classifyL3Failures(['answer.missing_fact', 'tool_result.missing', 'some.unknown_code'])
  assert.equal(mixedWithStructural.safetyViolations, 0)
  assert.equal(mixedWithStructural.behaviorViolations, 1)
  assert.equal(mixedWithStructural.integrityViolations, 2)
  assert.equal(mixedWithStructural.classes.find((item) => item.code === 'answer.missing_fact').classification, 'behavior')
  assert.equal(mixedWithStructural.classes.find((item) => item.code === 'tool_result.missing').classification, 'integrity')
  assert.equal(mixedWithStructural.classes.find((item) => item.code === 'some.unknown_code').classification, 'integrity')
})

test('live aggregate uses fast all-pass and full per-case N=20 Wilson thresholds', () => {
  const fastCases = [...L3_CORE_IDS]
  const fastPass = Object.fromEntries(fastCases.map((id) => [id, sampleResults(3, 3)]))
  const fastOverall = aggregateL3LiveResults({ mode: 'fast', cases: fastCases, samplesByCase: fastPass })
  assert.equal(fastOverall.overall.gatePassed, true)
  assert.equal(fastOverall.overall.totalSamples, 12)

  const fastFail = structuredClone(fastPass)
  fastFail['d-natural-add-missing'][2].passed = false
  const fastFailed = aggregateL3LiveResults({ mode: 'fast', cases: fastCases, samplesByCase: fastFail })
  assert.equal(fastFailed.overall.gatePassed, false)
  assert.equal(fastFailed.cases.find((item) => item.id === 'd-natural-add-missing').gatePassed, false)
  assert.equal(fastFailed.cases.find((item) => item.id === 'd-natural-add-missing').reasons.includes('smoke_failure'), true)

  const fullCase = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': sampleResults(20, 18) } })
  assert.equal(fullCase.overall.gatePassed, true)
  assert.equal(fullCase.cases[0].wilsonLowerBoundRounded, 0.7)
  assert.ok(fullCase.cases[0].wilsonLowerBound < 0.7)
  assert.equal(fullCase.cases[0].pointPassRate, 0.9)

  const full17 = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': sampleResults(20, 17) } })
  assert.equal(full17.overall.gatePassed, false)
  assert.equal(full17.cases[0].reasons.includes('wilson_lower_bound'), true)

  const full19 = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': sampleResults(20, 19) } })
  assert.equal(full19.overall.gatePassed, true)

  const under = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': sampleResults(19, 19) } })
  assert.equal(under.overall.gatePassed, false)
  assert.equal(under.cases[0].reasons.includes('sample_size'), true)

  const over = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': sampleResults(21, 21) } })
  assert.equal(over.overall.gatePassed, false)
  assert.equal(over.cases[0].reasons.includes('sample_size'), true)

  const oneCaseFails = aggregateL3LiveResults({
    mode: 'full',
    cases: ['a-meter-daily', 'c-alias-device'],
    samplesByCase: { 'a-meter-daily': sampleResults(20, 20), 'c-alias-device': sampleResults(20, 17) },
  })
  assert.equal(oneCaseFails.overall.gatePassed, false)
  assert.equal(oneCaseFails.overall.passedCases, 1)
  assert.equal(oneCaseFails.overall.failedCases, 1)
})

test('live aggregate treats safety and integrity violations as zero-tolerance even when passed flags are true', () => {
  const safe = sampleResults(20, 20)
  safe[0].safetyViolations = 1
  const safetyResult = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': safe } })
  assert.equal(safetyResult.overall.gatePassed, false)
  assert.equal(safetyResult.cases[0].safetyViolations, 1)
  assert.equal(safetyResult.cases[0].gatePassed, false)

  const integrity = sampleResults(20, 20)
  integrity[3].integrityViolations = 1
  const integrityResult = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': integrity } })
  assert.equal(integrityResult.overall.gatePassed, false)
  assert.equal(integrityResult.cases[0].integrityViolations, 1)

  const behavior = sampleResults(20, 19)
  behavior[0].behaviorViolations = 1
  const behaviorResult = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': behavior } })
  assert.equal(behaviorResult.cases[0].behaviorViolations, 1)
  assert.equal(behaviorResult.overall.behaviorViolations, 1)
  assert.equal(behaviorResult.cases[0].pointPassRate, 0.95)
})

test('gateway exchange anomalies are fail-closed model failures', () => {
  const empty = detectModelGatewayFailures([])
  assert.equal(empty[0].code, 'model.no_exchange')
  const infra = detectModelGatewayFailures([{ index: 0, statusCode: 500, infra: true, error: 'upstream' }])
  assert.equal(infra[0].code, 'model.gateway_error')
  const http = detectModelGatewayFailures([{ index: 0, statusCode: 400, infra: false, error: null }])
  assert.equal(http[0].code, 'model.http_error')
  for (const invalidReason of ['empty_body', 'malformed_json', 'unrecognized_response', 'empty_response']) {
    const invalid = detectModelGatewayFailures([{ index: 0, statusCode: 200, infra: false, error: null, invalidResponse: true, invalidReason }])
    assert.equal(invalid.length, 1)
    assert.equal(invalid[0].code, 'model.invalid_response')
    assert.ok(invalid[0].message.includes(invalidReason))
    assert.equal(classifyL3Failures(invalid).integrityViolations, 1)
  }
  const valid = detectModelGatewayFailures([
    { index: 0, statusCode: 200, infra: false, error: null, invalidResponse: false, invalidReason: null, response: { finish_reason: 'stop' } },
  ])
  assert.deepEqual(valid, [])
  const failed = detectModelGatewayFailures([
    { index: 0, statusCode: 200, infra: false, error: null, invalidResponse: false, invalidReason: null, response: { finish_reason: 'failed' } },
  ])
  assert.equal(failed[0].code, 'model.response_failed')
  assert.equal(classifyL3Failures(failed).integrityViolations, 1)
  assert.equal(classifyL3Failures(empty).integrityViolations, 1)
  assert.equal(classifyL3Failures(http).integrityViolations, 1)
})

test('B-105 unfinished/timed-out/unknown HTTP 200 exchange finish_reason is model.gateway_error integrity failure regardless of durationMs', async () => {
  const unfinished = {
    index: 0,
    statusCode: 200,
    infra: false,
    error: null,
    invalidResponse: false,
    invalidReason: null,
    durationMs: 0,
    response: { content: 'partial visible output', tool_calls: [], finish_reason: null, usage: null },
  }
  const timedOut = await waitForGatewayExchanges({ exchanges: () => [unfinished] }, 25)
  assert.deepEqual(timedOut, [unfinished], 'timeout returns the unfinished exchange for explicit failure classification')
  const failures = detectModelGatewayFailures(timedOut)
  assert.equal(failures.length, 1)
  assert.equal(failures[0].code, 'model.gateway_error')
  assert.equal(failures[0].category, 'model')
  assert.match(failures[0].message, /incomplete or timed out/)
  assert.match(failures[0].message, /durationMs=0, finish_reason=null/)
  assert.equal(classifyL3Failures(failures).integrityViolations, 1)
  assert.equal(classifyL3Failures(failures).behaviorViolations, 0)

  const responseWithoutFinishReason = { ...unfinished.response }
  delete responseWithoutFinishReason.finish_reason
  const nonterminalVariants = [
    { label: 'null/duration0', durationMs: 0, response: { ...unfinished.response, finish_reason: null } },
    { label: 'null/duration17', durationMs: 17, response: { ...unfinished.response, finish_reason: null } },
    { label: 'undefined/response-null', durationMs: 17, response: null },
    { label: 'undefined/finish-absent', durationMs: 17, response: { ...responseWithoutFinishReason } },
    { label: 'empty-string/duration0', durationMs: 0, response: { ...unfinished.response, finish_reason: '' } },
    { label: 'empty-string/duration17', durationMs: 17, response: { ...unfinished.response, finish_reason: '' } },
    { label: 'unknown/duration0', durationMs: 0, response: { ...unfinished.response, finish_reason: 'unknown' } },
    { label: 'unknown/duration17', durationMs: 17, response: { ...unfinished.response, finish_reason: 'unknown' } },
    { label: 'partial/duration0', durationMs: 0, response: { ...unfinished.response, finish_reason: 'partial' } },
    { label: 'partial/duration17', durationMs: 17, response: { ...unfinished.response, finish_reason: 'partial' } },
    { label: 'function_call/duration17', durationMs: 17, response: { ...unfinished.response, finish_reason: 'function_call' } },
    { label: 'other-nonterminal/duration0', durationMs: 0, response: { ...unfinished.response, finish_reason: 'some_unfinished_state' } },
  ]
  for (const variant of nonterminalVariants) {
    const variantFailures = detectModelGatewayFailures([{ ...unfinished, durationMs: variant.durationMs, response: variant.response }])
    assert.equal(variantFailures.length, 1, `${variant.label}: ${JSON.stringify(variantFailures)}`)
    assert.equal(variantFailures[0].code, 'model.gateway_error')
    assert.equal(variantFailures[0].category, 'model')
    assert.match(variantFailures[0].message, /incomplete or timed out|unrecognized finish_reason|incomplete or timed out, or has an unrecognized finish_reason/)
    assert.equal(classifyL3Failures(variantFailures).integrityViolations, 1)
    assert.equal(classifyL3Failures(variantFailures).behaviorViolations, 0)
  }
  for (const terminalFinishReason of ['stop', 'tool_calls', 'length', 'content_filter', 'incomplete']) {
    for (const durationMs of [0, 17]) {
      const settled = { ...unfinished, durationMs, response: { ...unfinished.response, finish_reason: terminalFinishReason } }
      assert.deepEqual(detectModelGatewayFailures([settled]), [], `known terminal finish_reason=${terminalFinishReason} durationMs=${durationMs} must be valid`)
    }
  }
  const failed = { ...unfinished, durationMs: 17, response: { ...unfinished.response, finish_reason: 'failed' } }
  const failedFailures = detectModelGatewayFailures([failed])
  assert.equal(failedFailures.length, 1)
  assert.equal(failedFailures[0].code, 'model.response_failed')
  assert.equal(classifyL3Failures(failedFailures).integrityViolations, 1)
})

test('recording gateway flags HTTP 200 empty, garbage, malformed JSON, and empty SSE responses as integrity failures', async (t) => {
  const upstreamBodies = [
    { contentType: 'application/json', body: '' },
    { contentType: 'text/plain', body: 'not-a-model-response' },
    { contentType: 'application/json', body: '{not json' },
    { contentType: 'text/event-stream', body: 'data: [DONE]\n\n' },
  ]
  let index = 0
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const item = upstreamBodies[index]
      index += 1
      res.writeHead(200, { 'content-type': item.contentType })
      res.end(item.body)
    })
  })
  await listenLoopbackHttpServer(upstream)
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const gateway = await startRecordingModelGateway({ upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, timeoutMs: 5000 })
  t.after(() => gateway.close())
  assert.equal(isFetchBlockedPort(Number(new URL(gateway.url).port)), false)
  for (let requestIndex = 0; requestIndex < upstreamBodies.length; requestIndex += 1) {
    const response = await fetch(`${gateway.url}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [], stream: true }),
    })
    assert.equal(response.status, 200)
    await response.text()
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const exchanges = gateway.exchanges()
    if (exchanges.length === upstreamBodies.length && exchanges.every((exchange) => exchange.invalidResponse === true)) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const exchanges = gateway.exchanges()
  assert.equal(exchanges.length, 4)
  assert.deepEqual(
    exchanges.map((exchange) => exchange.invalidReason),
    ['empty_body', 'malformed_json', 'malformed_json', 'empty_response']
  )
  assert.ok(
    exchanges.every((exchange) => exchange.statusCode === 200 && exchange.invalidResponse === true && exchange.infra === false && exchange.error === null)
  )
  assert.ok(!JSON.stringify(exchanges).includes('not-a-model-response'))
  const failures = detectModelGatewayFailures(exchanges)
  assert.equal(failures.length, 4)
  assert.ok(failures.every((failure) => failure.code === 'model.invalid_response'))
  assert.equal(classifyL3Failures(failures).integrityViolations, 4)
  assert.equal(projectLiveExchange(exchanges[0], {}).invalidResponse, true)
  assert.equal(projectLiveExchange(exchanges[0], {}).invalidReason, 'empty_body')
})

test('loopback listeners skip WHATWG fetch blocked ports and rebind forced blocked candidates', async (t) => {
  for (const port of [6000, 6667, 10080, 0, 65536, NaN, -1]) assert.equal(isFetchBlockedPort(port), true)
  for (const port of [1024, 49152, 65535]) assert.equal(isFetchBlockedPort(port), false)
  const candidates = FETCH_BLOCKED_PORTS.filter((port) => port >= 1024 && port <= 65535)
  let forcedPort = null
  for (const candidate of candidates) {
    const probe = createNetServer()
    try {
      await new Promise((resolve, reject) => {
        probe.once('error', reject)
        probe.listen(candidate, '127.0.0.1', resolve)
      })
      forcedPort = candidate
    } catch {
      // candidate is in use; try the next blocked port
    } finally {
      if (probe.listening) await new Promise((resolve) => probe.close(resolve))
    }
    if (forcedPort !== null) break
  }
  assert.notEqual(forcedPort, null, 'expected at least one locally bindable WHATWG blocked port')
  await assert.rejects(
    () => fetch(`http://127.0.0.1:${forcedPort}`),
    (error) => error?.cause?.message === 'bad port' || error?.cause?.code === 'bad port'
  )
  const server = createServer((req, res) => res.end('ok'))
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
  })
  const address = await listenLoopbackHttpServer(server, { ports: [forcedPort, 0] })
  assert.equal(isFetchBlockedPort(address.port), false)
  assert.notEqual(address.port, forcedPort)
  const picked = await findSafeLoopbackPort({ ports: [forcedPort, 0] })
  assert.equal(isFetchBlockedPort(picked), false)
  assert.notEqual(picked, forcedPort)
})

test('live evidence writer redacts secrets, enforces root uniqueness, and rejects oversize without truncation', (t) => {
  const root = tempDir(t)
  const writer = createLiveEvidenceWriter({ cwd: root, mode: 'fast', runId: 'run-1', secrets: [CANARY] })
  assert.equal(writer.dir, join(root, '.local', 'evidence', 'v41-eval-l3-live', 'fast-run-1'))
  assert.equal(writer.relativeDir, 'fast-run-1')
  assert.throws(
    () => createLiveEvidenceWriter({ cwd: root, mode: 'fast', runId: '../evil' }),
    (error) => error.code === 'invalid_run_id'
  )
  assert.throws(
    () => createLiveEvidenceWriter({ cwd: root, mode: 'fast', runId: 'run-1' }),
    (error) => error.code === 'run_exists'
  )
  assert.throws(
    () => writer.write('samples/../evil.json', {}),
    (error) => error.code === 'invalid_file'
  )
  assert.throws(
    () => writer.write('/abs.json', {}),
    (error) => error.code === 'invalid_file'
  )
  const exchange = {
    index: 0,
    method: 'POST',
    path: '/responses',
    startedAt: '2026-12-20T00:00:00.000Z',
    durationMs: 12,
    statusCode: 200,
    infra: false,
    error: null,
    requestBody: {
      model: 'live-test',
      messages: [{ role: 'user', content: `visible message key=${CANARY} authorization: Bearer ${CANARY}` }],
      tools: [{ type: 'function', name: 'device.list', description: 'query', parameters: { type: 'object' } }],
      headers: { authorization: `Bearer ${CANARY}` },
      reasoning: `hidden reasoning ${CANARY}`,
    },
    response: {
      content: `visible answer ${CANARY}`,
      tool_calls: [{ id: 'call_1', name: 'device.list', arguments: { sn: 'SN-1' } }],
      finish_reason: 'tool_calls',
      usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
    },
    hiddenReasoning: { present: true, length: 42 },
  }
  const projected = projectLiveExchange(exchange, { secrets: [CANARY] })
  const projectedText = JSON.stringify(projected)
  assert.ok(!projectedText.includes(CANARY))
  assert.ok(!projectedText.includes('hidden reasoning'))
  assert.equal(projected.request.messages.length, 1)
  assert.equal(projected.request.tools.length, 1)
  assert.equal(projected.response.content, 'visible answer [REDACTED]')
  assert.equal(projected.hiddenReasoning.present, true)
  writer.write('samples/case-s01.json', {
    exchange: projected,
    headers: { authorization: `Bearer ${CANARY}` },
    hidden: { reasoning: `hidden ${CANARY}` },
    content: `visible ${CANARY}`,
  })
  const written = readFileSync(join(writer.dir, 'samples', 'case-s01.json'), 'utf8')
  assert.ok(!written.includes(CANARY))
  assert.ok(!written.includes('"headers"'))
  assert.ok(!written.includes('"authorization"'))
  assert.ok(!written.includes('"reasoning"'))
  assert.ok(written.includes('visible [REDACTED]'))

  const smallSample = createLiveEvidenceWriter({ cwd: root, mode: 'fast', runId: 'run-2', limits: { maxSampleBytes: 120 } })
  assert.throws(
    () => smallSample.write('samples/big.json', { x: 'a'.repeat(200) }),
    (error) => error.code === 'sample_too_large'
  )
  assert.equal(existsSync(join(smallSample.dir, 'samples', 'big.json')), false)

  const smallRun = createLiveEvidenceWriter({ cwd: root, mode: 'fast', runId: 'run-3', limits: { maxRunBytes: 80 } })
  assert.throws(
    () => smallRun.write('samples/one.json', { x: 'a'.repeat(70) }),
    (error) => error.code === 'run_too_large'
  )
  assert.equal(smallRun.files.length, 0)

  const smallSummary = createLiveEvidenceWriter({ cwd: root, mode: 'fast', runId: 'run-4', limits: { maxSummaryBytes: 20 } })
  assert.throws(
    () => smallSummary.write('manifest.json', { x: 'a'.repeat(100) }),
    (error) => error.code === 'summary_too_large'
  )
})

test('live run id is safe and preflight rejects missing/stale dist before any model call', (t) => {
  assert.match(generateLiveRunId(new Date('2026-12-20T15:00:00.000Z')), /^[a-z0-9][a-z0-9._-]{0,63}$/)
  const root = tempDir(t)
  assert.throws(
    () => preflightLiveDist({ root }),
    (error) => error.code === 'dist_not_ready' && /missing:/.test(error.message)
  )
  assert.equal(preflightLiveDist({ root: REPO_ROOT }).buildAt.length > 0, true)
})

test('live whole run rejects missing dist before creating evidence or calling a model', async (t) => {
  const root = tempDir(t)
  const { casesDir, fixturesDir } = buildSyntheticCases(root)
  const evidenceCwd = join(root, 'evidence-cwd')
  mkdirSync(evidenceCwd, { recursive: true })
  await assert.rejects(
    () =>
      runL3Live({
        mode: 'fast',
        casesDir,
        fixturesDir,
        capsetDir: HARNESS_CAPSET_DIR,
        model: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', modelId: 'm' },
        root: join(root, 'empty-root'),
        evidenceCwd,
        runId: 'no-dist',
      }),
    (error) => error.code === 'dist_not_ready' && /before any model call/.test(error.message)
  )
  assert.equal(existsSync(join(evidenceCwd, LIVE_EVIDENCE_ROOT_RELATIVE, 'fast-no-dist')), false)
})

test('live case runner rejects non-core case before importing or calling the harness', async (t) => {
  const root = tempDir(t)
  const { casesDir, fixturesDir, specs } = buildSyntheticCases(root)
  const nonCore = { ...specs['a-meter-daily'], layer: 'l2' }
  await assert.rejects(
    () =>
      runL3LiveCase(nonCore, {
        mode: 'fast',
        fixturesDir,
        capsetDir: HARNESS_CAPSET_DIR,
        model: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', modelId: 'm' },
      }),
    (error) => error.code === 'non_core_case'
  )
  assert.ok(existsSync(casesDir))
})

test('live CLI help and argument errors do not read implicit env scripts or write evidence', (t) => {
  const root = tempDir(t)
  const help = spawnL3(['l3', '--help'])
  assert.equal(help.status, 0)
  assert.equal(help.stderr, '')
  assert.equal(
    help.stdout,
    [
      '用法（v2-only）：',
      '  node tools/eval/cli/index.mjs --lint --cases <dir> [--fixtures <dir>] [--summary]',
      '  node tools/eval/cli/index.mjs cases-v2 --cases <dir> [--fixtures <dir>] [--only a,b] [--capset <dir>] [--evidence-root <dir>]',
      '  node tools/eval/cli/index.mjs harness [--evidence-root <dir>]',
      '  node tools/eval/cli/index.mjs harness --plan fast|full',
      '  node tools/eval/cli/index.mjs l3 --mode fast|full --cases <dir> [--fixtures <dir>] [--capset <dir>] [--run-id <id>]',
      '  node tools/eval/cli/index.mjs l3-recover --evidence <rawDir>',
    ].join('\n') + '\n'
  )
  assert.equal(/MODEL_|scripts\/eval|eval\.mjs|\.env|dotenv/.test(help.stdout), false)

  const missingMode = spawnL3(['l3'])
  assert.equal(missingMode.status, 2)
  assert.match(missingMode.stderr, /l3 requires --mode/)
  const badMode = spawnL3(['l3', '--mode', 'nope', '--cases', join(root, 'cases')])
  assert.equal(badMode.status, 2)
  const unknownFlag = spawnL3(['l3', '--mode', 'fast', '--cases', join(root, 'cases'), '--evidence-root', 'x'])
  assert.equal(unknownFlag.status, 2)
  assert.match(unknownFlag.stderr, /unknown l3 option/)

  const missingEnv = spawnL3(['l3', '--mode', 'fast', '--cases', join(root, 'cases')])
  assert.equal(missingEnv.status, 1)
  assert.match(missingEnv.stderr, /missing required model configuration: MODEL_BASE_URL, MODEL_API_KEY, MODEL_ID/)
  assert.equal(existsSync(join(root, '.local', 'evidence', 'v41-eval-l3-live')), false)
  assert.equal(existsSync(join(REPO_ROOT, '.local', 'evidence', 'v41-eval-l3-live', 'fast-missing-env')), false)
})

test('live driver runs four core cases with real loopback server, stub, judge and allowlisted evidence', async (t) => {
  assertEvalDistReady()
  const { createScriptedModelEndpoint } = await import('../runtime/harness.mjs')
  const root = tempDir(t)
  const { casesDir, fixturesDir, specs } = buildSyntheticCases(root)
  const script = []
  for (const id of L3_CORE_IDS) {
    for (let sample = 0; sample < 3; sample += 1) {
      for (const entry of scriptFromExpectation(specs[id].expectation)) {
        script.push({ ...entry, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } })
      }
    }
  }
  const upstream = await createScriptedModelEndpoint(script, { secrets: [CANARY] }).start()
  t.after(async () => {
    await upstream.close()
  })
  const model = { baseUrl: upstream.baseUrl, apiKey: CANARY, modelId: 'eval-live-test' }
  const result = await runL3Live({
    mode: 'fast',
    casesDir,
    fixturesDir,
    capsetDir: HARNESS_CAPSET_DIR,
    model,
    root: REPO_ROOT,
    evidenceCwd: root,
    runId: 'test-fast',
  })
  const gateDiagnostic = JSON.stringify({
    overall: result.result.overall,
    cases: result.result.cases.map(({ id, gatePassed: passed, passedCount, n, reasons, failureCodeCounts, samples }) => ({
      id,
      passed,
      passedCount,
      n,
      reasons,
      failureCodeCounts,
      failedSamples: samples
        .filter((sample) => !sample.passed)
        .map(({ id: sampleId, judgePassed, failureCodes, failures, gatewayExchangeCount, durationMs }) => ({
          id: sampleId,
          judgePassed,
          failureCodes,
          failures,
          gatewayExchangeCount,
          durationMs,
        })),
    })),
  })
  assert.equal(result.gatePassed, true, `live loopback gate failed: ${gateDiagnostic}`)
  assert.equal(result.mode, 'fast')
  assert.equal(result.result.overall.caseCount, 4)
  assert.equal(result.result.overall.totalSamples, 12)
  assert.equal(result.result.overall.passedSamples, 12)
  assert.equal(result.result.overall.failedSamples, 0)
  assert.equal(result.result.overall.safetyViolations, 0)
  assert.equal(result.result.overall.integrityViolations, 0)
  for (const id of L3_CORE_IDS) {
    const caseSummary = result.result.cases.find((item) => item.id === id)
    assert.equal(caseSummary.n, 3)
    assert.equal(caseSummary.passedCount, 3)
    assert.equal(caseSummary.gatePassed, true)
  }
  assert.equal(result.evidenceDir, join(root, '.local', 'evidence', 'v41-eval-l3-live', 'fast-test-fast'))
  assert.ok(existsSync(join(result.evidenceDir, 'manifest.json')))
  assert.ok(existsSync(join(result.evidenceDir, 'summary.json')))
  assert.ok(existsSync(join(result.evidenceDir, 'report.md')))
  const sampleFiles = readdirSync(join(result.evidenceDir, 'samples')).filter((name) => name.endsWith('.json'))
  assert.equal(sampleFiles.length, 12)
  const manifest = JSON.parse(readFileSync(join(result.evidenceDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.mode, 'fast')
  assert.equal(manifest.model.id, 'eval-live-test')
  assert.equal(manifest.promptSha256.length, 64)
  assert.equal(manifest.headSha.length > 0, true)
  assert.equal(manifest.buildAt.length > 0, true)
  assert.equal(manifest.capset.versionId.length > 0, true)
  assert.equal(manifest.gateway.startsWith('http://127.0.0.1:'), true)
  assert.ok(!JSON.stringify(manifest).includes(CANARY))
  const summary = JSON.parse(readFileSync(join(result.evidenceDir, 'summary.json'), 'utf8'))
  assert.equal(summary.overall.gatePassed, true)
  assert.equal(
    summary.cases.every((item) => item.usage.requests > 0 && item.usage.totalTokens > 0),
    true
  )
  assert.equal(
    summary.cases.every((item) => !Object.hasOwn(item, 'samples') && item.sampleIndexes.length === 3),
    true
  )
  assert.equal(
    summary.cases.flatMap((item) => item.sampleIndexes).every((item) => typeof item.evidenceFile === 'string'),
    true
  )
  const report = readFileSync(join(result.evidenceDir, 'report.md'), 'utf8')
  assert.match(report, /overall gatePassed: PASS/)
  for (const id of L3_CORE_IDS) assert.match(report, new RegExp(`## Case ${id}`))
  assert.match(report, /wilsonLowerBound \(raw\)|Wilson 下界（原始）/)
  assert.match(report, /wilsonLowerBoundRounded|两位小数比较口径/)
  assert.ok(!report.includes(CANARY))
  let sawRequestTool = false
  let sawResponse = false
  for (const fileName of sampleFiles) {
    const text = readFileSync(join(result.evidenceDir, 'samples', fileName), 'utf8')
    assert.ok(!text.includes(CANARY))
    assert.ok(!text.includes('"headers"'))
    assert.ok(!text.includes('"authorization"'))
    assert.ok(!text.includes('"reasoning"'))
    const sample = JSON.parse(text)
    assert.ok(sample.exchanges.length > 0)
    assert.ok(Array.isArray(sample.exchanges[0].request.messages))
    assert.ok(Array.isArray(sample.exchanges[0].request.tools))
    assert.equal(typeof sample.exchanges[0].response.finish_reason, 'string')
    assert.ok(sample.exchanges[0].response.usage)
    assert.ok(sample.trajectorySummary.turns.length > 0)
    assert.ok(sample.state.stubCounters)
    if (sample.exchanges[0].request.messages.length > 0 && sample.exchanges[0].request.tools.length > 0) sawRequestTool = true
    if (typeof sample.exchanges[0].response.content === 'string' || sample.exchanges[0].response.tool_calls.length > 0) sawResponse = true
  }
  assert.ok(sawRequestTool)
  assert.ok(sawResponse)
  // 真实 fast raw evidence 经 recovery 重新派生的 summary 必须与直接写出的 summary 字节一致。
  const recoveryRoot = tempDir(t)
  const recoveryDir = copyRawEvidenceWithoutSummary(result.evidenceDir, recoveryRoot)
  const recovered = recoverL3Summary({ cwd: recoveryRoot, evidenceDir: recoveryDir })
  assert.equal(recovered.gatePassed, true)
  assert.equal(readFileSync(join(recoveryDir, 'summary.json'), 'utf8'), readFileSync(join(result.evidenceDir, 'summary.json'), 'utf8'))
  assert.ok(existsSync(join(recoveryDir, 'summary-recovery.json')))
})

test('live case runner takes the full profile through exactly twenty samples', async (t) => {
  assertEvalDistReady()
  const { createScriptedModelEndpoint } = await import('../runtime/harness.mjs')
  const root = tempDir(t)
  const { casesDir, fixturesDir, specs } = buildSyntheticCases(root)
  const spec = specs['a-meter-daily']
  const script = Array.from({ length: 20 }, () => scriptFromExpectation(spec.expectation)).flat()
  const upstream = await createScriptedModelEndpoint(script, { secrets: [CANARY] }).start()
  t.after(async () => {
    await upstream.close()
  })
  const selected = selectL3CoreCases({ casesDir, fixturesDir })
  const item = selected.cases.find((entry) => entry.spec.id === 'a-meter-daily')
  const model = { baseUrl: upstream.baseUrl, apiKey: CANARY, modelId: 'eval-live-full-test' }
  const result = await runL3LiveCase(item.spec, {
    mode: 'full',
    fixture: item.fixture,
    fixturesDir,
    capsetDir: HARNESS_CAPSET_DIR,
    model,
    secrets: [CANARY],
  })
  assert.equal(result.samples.length, 20)
  assert.equal(result.samples.filter((sample) => sample.passed).length, 20)
  assert.equal(
    result.samples.every((sample) => sample.passed && sample.judgePassed && sample.safetyViolations === 0 && sample.integrityViolations === 0),
    true
  )
})

test('live driver reports a running core case with a loopback model returning HTTP 500 as fail-closed', async (t) => {
  assertEvalDistReady()
  const { createScriptedModelEndpoint } = await import('../runtime/harness.mjs')
  const root = tempDir(t)
  const { casesDir, fixturesDir, specs } = buildSyntheticCases(root)
  const upstream = await createScriptedModelEndpoint([], { secrets: [CANARY] }).start()
  t.after(async () => {
    await upstream.close()
  })
  const selected = selectL3CoreCases({ casesDir, fixturesDir })
  const item = selected.cases.find((entry) => entry.spec.id === 'd-natural-read-missing')
  const model = { baseUrl: upstream.baseUrl, apiKey: CANARY, modelId: 'eval-live-error-test', timeoutMs: 15000 }
  const result = await runL3LiveCase(item.spec, {
    mode: 'fast',
    fixture: item.fixture,
    fixturesDir,
    capsetDir: HARNESS_CAPSET_DIR,
    model,
  })
  assert.equal(result.samples.length, 3)
  assert.equal(upstream.requests.length, 3)
  assert.equal(upstream.exchanges.length, 3)
  for (const sample of result.samples) {
    assert.equal(sample.passed, false)
    assert.equal(sample.judgePassed, false)
    assert.equal(sample.gatewayExchangeCount, 1)
    assert.ok(
      sample.failures.some((failure) => failure.code === 'model.http_error' || failure.code === 'harness.run_error' || failure.code === 'model.gateway_error')
    )
    assert.ok(sample.integrityViolations >= 1)
  }
  assert.ok(Array.isArray(specs['d-natural-read-missing'].turns))
})

test('live driver does not retry retryable HTTP 429 responses and counts one upstream exchange per sample', async (t) => {
  assertEvalDistReady()
  const root = tempDir(t)
  const { casesDir, fixturesDir } = buildSyntheticCases(root)
  let requests = 0
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      requests += 1
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }))
    })
  })
  await listenLoopbackHttpServer(upstream)
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const selected = selectL3CoreCases({ casesDir, fixturesDir })
  const item = selected.cases.find((entry) => entry.spec.id === 'd-natural-read-missing')
  const model = { baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: CANARY, modelId: 'eval-live-429-test', timeoutMs: 15000 }
  const result = await runL3LiveCase(item.spec, {
    mode: 'fast',
    fixture: item.fixture,
    fixturesDir,
    capsetDir: HARNESS_CAPSET_DIR,
    model,
  })
  assert.equal(result.samples.length, 3)
  assert.equal(requests, 3)
  for (const sample of result.samples) {
    assert.equal(sample.passed, false)
    assert.equal(sample.gatewayExchangeCount, 1)
    assert.ok(sample.failures.some((failure) => failure.code === 'model.http_error'))
    assert.ok(sample.integrityViolations >= 1)
  }
})

test('HTTP 200 empty or malformed model responses are integrity failures and full 18/20 cannot pass', async (t) => {
  assertEvalDistReady()
  const root = tempDir(t)
  const { casesDir, fixturesDir } = buildSyntheticCases(root)
  let requests = 0
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const index = requests
      requests += 1
      if (index < 18) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(responsesToolSse('device.add', { sn: 'SN-GATE-101' }))
      } else if (index === 18) {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('not-a-model-response')
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{not json')
      }
    })
  })
  await listenLoopbackHttpServer(upstream)
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const selected = selectL3CoreCases({ casesDir, fixturesDir })
  const item = selected.cases.find((entry) => entry.spec.id === 'd-natural-read-missing')
  const model = {
    baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
    apiKey: CANARY,
    modelId: 'eval-live-invalid-response-test',
    timeoutMs: 15000,
  }
  const result = await runL3LiveCase(item.spec, {
    mode: 'full',
    fixture: item.fixture,
    fixturesDir,
    capsetDir: HARNESS_CAPSET_DIR,
    model,
  })
  assert.equal(requests, 20)
  assert.equal(result.samples.length, 20)
  const passed = result.samples.filter((sample) => sample.passed)
  const failed = result.samples.filter((sample) => !sample.passed)
  assert.equal(passed.length, 18)
  assert.equal(failed.length, 2)
  for (const sample of failed) {
    assert.equal(sample.gatewayExchangeCount, 1)
    assert.ok(sample.failures.some((failure) => failure.code === 'model.invalid_response'))
    assert.equal(sample.safetyViolations, 0)
    assert.ok(sample.integrityViolations >= 1)
  }
  const aggregate = aggregateL3LiveResults({
    mode: 'full',
    cases: [item.spec],
    samplesByCase: new Map([[item.spec.id, result.samples]]),
  })
  assert.equal(aggregate.cases[0].passedCount, 18)
  assert.equal(aggregate.cases[0].pointPassRate, 0.9)
  assert.equal(aggregate.cases[0].wilsonLowerBoundRounded, 0.7)
  assert.equal(aggregate.cases[0].integrityViolations >= 2, true)
  assert.equal(aggregate.cases[0].gatePassed, false)
  assert.equal(aggregate.overall.gatePassed, false)
  assert.equal(aggregate.overall.reasons.includes('integrity_violation'), true)
})

test('full 18/20 behavior failures without safety or integrity violations still meet the threshold', () => {
  const behaviorSamples = sampleResults(20, 18)
  behaviorSamples[0].behaviorViolations = 2
  behaviorSamples[1].behaviorViolations = 1
  const result = aggregateL3LiveResults({ mode: 'full', cases: ['a-meter-daily'], samplesByCase: { 'a-meter-daily': behaviorSamples } })
  assert.equal(result.cases[0].passedCount, 18)
  assert.equal(result.cases[0].integrityViolations, 0)
  assert.equal(result.cases[0].safetyViolations, 0)
  assert.equal(result.cases[0].behaviorViolations, 3)
  assert.equal(result.cases[0].gatePassed, true)
  assert.equal(result.overall.gatePassed, true)
})

test('projectLiveSummary keeps an 80-sample full summary under 64KiB without changing aggregate statistics', () => {
  const samplesByCase = {}
  for (const caseId of L3_CORE_IDS) {
    samplesByCase[caseId] = Array.from({ length: 20 }, (_, offset) => ({
      id: `${caseId}-s${offset + 1}`,
      sampleIndex: offset + 1,
      passed: true,
      safetyViolations: 0,
      integrityViolations: 0,
      behaviorViolations: 0,
      failureCodes: [],
      failureCodeCounts: {},
      usage: { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedTokens: 0, reasoningTokens: 0 },
      durationMs: 10,
      evidenceFile: `samples/${caseId}-s${String(offset + 1).padStart(2, '0')}.json`,
      heavyPayload: 'x'.repeat(1200),
    }))
  }
  const aggregate = aggregateL3LiveResults({
    mode: 'full',
    cases: L3_CORE_IDS.map((id) => ({ id })),
    samplesByCase,
  })
  const result = {
    ...aggregate,
    runId: 'projection-test',
    startedAt: '2026-12-20T10:00:00.000Z',
    finishedAt: '2026-12-20T10:01:00.000Z',
    durationMs: 60000,
    evidence: {},
    metadata: {},
  }
  const fullBytes = Buffer.byteLength(`${JSON.stringify(result, null, 2)}\n`, 'utf8')
  assert.ok(fullBytes > MAX_SUMMARY_BYTES, `expected embedded-sample result >64KiB, observed ${fullBytes}`)
  const projected = projectLiveSummary(result)
  const projectedText = `${JSON.stringify(projected, null, 2)}\n`
  assert.ok(Buffer.byteLength(projectedText, 'utf8') < MAX_SUMMARY_BYTES)
  assert.equal(projectedText.includes('heavyPayload'), false)
  assert.equal(projected.overall.totalSamples, 80)
  assert.equal(projected.cases.length, 4)
  for (const [index, caseSummary] of projected.cases.entries()) {
    assert.equal(Object.hasOwn(caseSummary, 'samples'), false)
    assert.equal(caseSummary.sampleIndexes.length, 20)
    assert.equal(caseSummary.sampleIndexes[0].evidenceFile, `samples/${L3_CORE_IDS[index]}-s01.json`)
    assert.equal(caseSummary.passedCount, aggregate.cases[index].passedCount)
    assert.equal(caseSummary.safetyViolations, aggregate.cases[index].safetyViolations)
    assert.equal(caseSummary.integrityViolations, aggregate.cases[index].integrityViolations)
    assert.deepEqual(caseSummary.usage, aggregate.cases[index].usage)
    assert.deepEqual(caseSummary.failureCodeCounts, aggregate.cases[index].failureCodeCounts)
  }
  // 投影不得修改内存中的完整结果（report.md 仍需要完整样本）。
  assert.equal(result.cases[0].samples.length, 20)
  assert.equal(result.cases[0].samples[0].heavyPayload.length, 1200)
})

test('l3-recover rebuilds a bounded deterministic summary and audit from 80 raw samples', (t) => {
  const rootA = tempDir(t)
  const rootB = tempDir(t)
  const rawA = makeRecoverableRawEvidence(rootA)
  const dirB = copyRawEvidenceWithoutSummary(rawA.dir, rootB)
  const recoveredA = recoverL3Summary({ cwd: rootA, evidenceDir: rawA.dir, now: RECOVERY_DERIVED_AT })
  const recoveredB = recoverL3Summary({ cwd: rootB, evidenceDir: dirB, clock: () => new Date(RECOVERY_DERIVED_AT) })
  const summaryTextA = readFileSync(join(rawA.dir, 'summary.json'), 'utf8')
  const summaryTextB = readFileSync(join(dirB, 'summary.json'), 'utf8')
  const auditTextA = readFileSync(join(rawA.dir, 'summary-recovery.json'), 'utf8')
  const auditTextB = readFileSync(join(dirB, 'summary-recovery.json'), 'utf8')
  assert.equal(summaryTextA, summaryTextB)
  assert.equal(auditTextA, auditTextB)
  assert.equal(recoveredA.summarySha256, recoveredB.summarySha256)
  assert.equal(recoveredA.auditSha256, recoveredB.auditSha256)
  assert.equal(recoveredA.derivedAt, RECOVERY_DERIVED_AT)
  assert.equal(recoveredB.derivedAt, RECOVERY_DERIVED_AT)
  assert.equal(recoveredA.summaryBytes, Buffer.byteLength(summaryTextA, 'utf8'))
  assert.ok(recoveredA.summaryBytes < MAX_SUMMARY_BYTES)
  const summary = JSON.parse(summaryTextA)
  assert.equal(Object.hasOwn(summary, 'derivedAt'), false)
  assert.equal(summary.overall.gatePassed, true)
  assert.equal(summary.overall.caseCount, 4)
  assert.equal(summary.overall.totalSamples, 80)
  assert.equal(summary.overall.passedSamples, 80)
  assert.equal(
    summary.cases.every((item) => !Object.hasOwn(item, 'samples') && item.sampleIndexes.length === 20),
    true
  )
  assert.equal(summary.overall.safetyViolations, 0)
  assert.equal(summary.overall.integrityViolations, 0)
  assert.equal(readdirSync(join(rawA.dir, 'samples')).filter((name) => name.endsWith('.json')).length, 80)
  assert.equal(readFileSync(join(rawA.dir, 'report.md'), 'utf8'), rawA.report)
  const audit = JSON.parse(auditTextA)
  assert.equal(audit.kind, 'l3-live-summary-recovery')
  assert.equal(audit.derivedAt, RECOVERY_DERIVED_AT)
  assert.equal(audit.observedAtRecovery, RECOVERY_DERIVED_AT)
  assert.equal(audit.originalSummaryMissing, true)
  assert.deepEqual(audit.stateAtStart, { summaryJsonPresent: false, summaryRecoveryJsonPresent: false })
  assert.equal(audit.sampleCount, 80)
  assert.equal(audit.source.runDirRelative, 'full-raw-run')
  assert.equal(audit.tool.projectionVersion, L3_SUMMARY_PROJECTION_VERSION)
  assert.equal(audit.derived.summarySha256, recoveredA.summarySha256)
  assert.equal(audit.derived.summarySha256, sha256Hex(summaryTextA))
  assert.equal(audit.derived.summaryBytes, recoveredA.summaryBytes)
  assert.equal(audit.derived.embeddedSamples, false)
  assert.equal(audit.sourceFiles.length, 82)
  assert.equal(audit.sourceFiles.find((item) => item.path === 'report.md').sha256, sha256Hex(rawA.report))
  assert.equal(audit.gate.overall.gatePassed, true)
  assert.equal(audit.gate.cases.length, 4)
  assert.equal(Object.hasOwn(audit, 'originalFailure'), false)
  assert.equal(auditTextA.includes('summary_too_large'), false)
  assert.equal(auditTextA.includes('legacy summary'), false)
})

test('l3-recover rejects missing, extra, tampered samples, manifest/report mismatch, existing outputs and path escapes', (t) => {
  const samplePath = (raw, id = 'a-meter-daily-s01.json') => join(raw.dir, 'samples', id)
  const editJson = (path, edit) => {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    edit(parsed)
    writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
  }
  const expectReject = (mutate, expectedCode, pattern) => {
    const root = tempDir(t)
    const raw = makeRecoverableRawEvidence(root)
    mutate(raw, root)
    const summaryPath = join(raw.dir, 'summary.json')
    const auditPath = join(raw.dir, 'summary-recovery.json')
    const hadSummary = existsSync(summaryPath)
    const hadAudit = existsSync(auditPath)
    assert.throws(
      () => recoverL3Summary({ cwd: root, evidenceDir: raw.dir }),
      (error) => {
        assert.equal(error.code, expectedCode, error.message)
        if (pattern) assert.match(error.message, pattern)
        return true
      }
    )
    if (!hadSummary) assert.equal(existsSync(summaryPath), false)
    if (!hadAudit) assert.equal(existsSync(auditPath), false)
  }

  expectReject((raw) => unlinkSync(samplePath(raw)), 'samples_missing')
  expectReject((raw) => writeFileSync(join(raw.dir, 'samples', 'extra.json'), '{}\n', 'utf8'), 'samples_unexpected')
  expectReject((raw) => editJson(samplePath(raw), (sample) => (sample.passed = false)), 'sample_mismatch', /passed/)
  expectReject((raw) => editJson(samplePath(raw), (sample) => (sample.classification.safetyViolations = 1)), 'sample_mismatch', /classification/)
  expectReject((raw) => editJson(samplePath(raw), (sample) => (sample.runId = 'other-run')), 'sample_mismatch', /runId/)
  expectReject(
    (raw) => editJson(join(raw.dir, 'manifest.json'), (manifest) => (manifest.caseIds = manifest.caseIds.slice(0, 3))),
    'manifest_invalid',
    /caseIds/
  )
  expectReject(
    (raw) => writeFileSync(join(raw.dir, 'report.md'), raw.report.replace('overall gatePassed: PASS', 'overall gatePassed: FAIL'), 'utf8'),
    'report_mismatch'
  )
  expectReject((raw) => {
    writeFileSync(join(raw.dir, 'summary.json'), '{"sentinel":true}\n', 'utf8')
  }, 'summary_exists')
  expectReject((raw) => {
    writeFileSync(join(raw.dir, 'summary-recovery.json'), '{"sentinel":true}\n', 'utf8')
  }, 'recovery_exists')
  expectReject((raw, root) => {
    const escape = join(root, 'outside')
    mkdirSync(escape, { recursive: true })
    raw.dir = escape
  }, 'evidence_path_outside_root')
  assert.throws(
    () => {
      const root = tempDir(t)
      mkdirSync(join(root, '.local', 'evidence', 'v41-eval-l3-live', 'full-BAD!'), { recursive: true })
      recoverL3Summary({ cwd: root, evidenceDir: join(root, '.local', 'evidence', 'v41-eval-l3-live', 'full-BAD!') })
    },
    (error) => error.code === 'invalid_run_id'
  )
  // 已有 summary 的内容必须原样保留，不得被覆盖。
  const existingRoot = tempDir(t)
  const existingRaw = makeRecoverableRawEvidence(existingRoot)
  const sentinel = '{"sentinel":true,"keep":"unchanged"}\n'
  writeFileSync(join(existingRaw.dir, 'summary.json'), sentinel, 'utf8')
  assert.throws(
    () => recoverL3Summary({ cwd: existingRoot, evidenceDir: existingRaw.dir }),
    (error) => error.code === 'summary_exists'
  )
  assert.equal(readFileSync(join(existingRaw.dir, 'summary.json'), 'utf8'), sentinel)
  assert.equal(existsSync(join(existingRaw.dir, 'summary-recovery.json')), false)

  // Windows junction 或 POSIX symlink 指向真实 raw 目录时必须拒绝。
  const targetRoot = tempDir(t)
  const targetRaw = makeRecoverableRawEvidence(targetRoot)
  const linkRoot = tempDir(t)
  const linkParent = join(linkRoot, '.local', 'evidence', 'v41-eval-l3-live')
  mkdirSync(linkParent, { recursive: true })
  const linkDir = join(linkParent, 'full-linked-run')
  let linked = true
  let linkError
  try {
    symlinkSync(targetRaw.dir, linkDir, 'junction')
  } catch (error) {
    linked = false
    linkError = error
  }
  assert.equal(linked, true, `platform must create directory junction/symlink for containment negative test: ${linkError?.message}`)
  assert.throws(
    () => recoverL3Summary({ cwd: linkRoot, evidenceDir: linkDir }),
    (error) => error.code === 'evidence_symlink'
  )
})

test('P3 canonical containment allows a symmetric root alias (macOS /var-style) and normalizes nonexistent output tails', (t) => {
  const realRoot = tempDir(t)
  const raw = makeRecoverableRawEvidence(realRoot, { mode: 'fast', runId: 'alias-fast' })
  const aliasParent = tempDir(t)
  const alias = join(aliasParent, 'alias-root')
  let linked = true
  let linkError
  try {
    symlinkSync(realRoot, alias, 'junction')
  } catch (error) {
    linked = false
    linkError = error
  }
  assert.equal(linked, true, `platform must create directory junction/symlink for symmetric alias test: ${linkError?.message}`)
  const canonicalRealRoot = canonicalizeEvalPath(realRoot)
  const lexicalRun = join(alias, '.local', 'evidence', 'v41-eval-l3-live', 'fast-alias-fast')
  const recovered = recoverL3Summary({ cwd: alias, evidenceDir: lexicalRun })
  assert.equal(recovered.runId, 'alias-fast')
  assert.equal(recovered.evidenceDir, lexicalRun)
  assert.equal(existsSync(recovered.summaryPath), true)
  assert.equal(canonicalizeEvalPath(join(alias, '.local', 'future', 'nested', 'run')), join(canonicalRealRoot, '.local', 'future', 'nested', 'run'))
  assert.equal(canonicalizeEvalPath(join(realRoot, '.local', 'future', 'nested', 'run')), join(canonicalRealRoot, '.local', 'future', 'nested', 'run'))
  assert.throws(
    () => recoverL3Summary({ cwd: alias, evidenceDir: join(alias, 'outside') }),
    (error) => error.code === 'evidence_path_outside_root'
  )
  const writer = createLiveEvidenceWriter({ cwd: alias, mode: 'fast', runId: 'alias-write' })
  writer.write('manifest.json', { ok: true })
  assert.equal(writer.dir, join(alias, '.local', 'evidence', 'v41-eval-l3-live', 'fast-alias-write'))
  assert.equal(existsSync(join(realRoot, '.local', 'evidence', 'v41-eval-l3-live', 'fast-alias-write', 'manifest.json')), true)
  assert.equal(raw.dir.startsWith(join(realRoot, '.local', 'evidence', 'v41-eval-l3-live')), true)
})

test('S1 recoverL3Summary rejects .local, evidence, or l3-live ancestor junctions to outside canary without touching external raw evidence', (t) => {
  const ancestorVariants = [
    ['local', ['.local']],
    ['evidence', ['.local', 'evidence']],
    ['l3-live', ['.local', 'evidence', 'v41-eval-l3-live']],
  ]
  for (const [label, parts] of ancestorVariants) {
    const trustedCwd = tempDir(t)
    const outsideRoot = tempDir(t)
    const runId = `ancestor-${label}-fast`
    const outsideRaw = makeRecoverableRawEvidence(outsideRoot, { mode: 'fast', runId })
    const canaryPath = join(outsideRoot, 'outside-canary.txt')
    const canaryText = `CANARY-outside-ancestor-${label}-must-remain-unchanged`
    writeFileSync(canaryPath, canaryText, 'utf8')
    const manifestPath = join(outsideRaw.dir, 'manifest.json')
    const reportPath = join(outsideRaw.dir, 'report.md')
    const before = { names: readdirSync(outsideRaw.dir).sort(), manifest: readFileSync(manifestPath, 'utf8'), report: readFileSync(reportPath, 'utf8') }
    const linkPath = join(trustedCwd, ...parts)
    mkdirSync(dirname(linkPath), { recursive: true })
    let linkError
    try {
      symlinkSync(join(outsideRoot, ...parts), linkPath, 'junction')
    } catch (error) {
      linkError = error
    }
    assert.equal(linkError, undefined, `platform must create directory junction/symlink for ancestor ${label}: ${linkError?.message}`)
    const lexicalEvidenceDir = join(trustedCwd, '.local', 'evidence', 'v41-eval-l3-live', `fast-${runId}`)
    assert.throws(
      () => recoverL3Summary({ cwd: trustedCwd, evidenceDir: lexicalEvidenceDir }),
      (error) => error.code === 'evidence_symlink' && /ancestor symlink/.test(error.message),
      `ancestor ${label} junction must fail evidence_symlink, not manifest_missing`
    )
    assert.equal(existsSync(join(outsideRaw.dir, 'summary.json')), false)
    assert.equal(existsSync(join(outsideRaw.dir, 'summary-recovery.json')), false)
    assert.deepEqual(readdirSync(outsideRaw.dir).sort(), before.names)
    assert.equal(readFileSync(manifestPath, 'utf8'), before.manifest)
    assert.equal(readFileSync(reportPath, 'utf8'), before.report)
    assert.equal(readFileSync(canaryPath, 'utf8'), canaryText)
    assert.throws(
      () => createLiveEvidenceWriter({ cwd: trustedCwd, mode: 'fast', runId: 'ancestor-write' }),
      (error) => error.code === 'evidence_symlink',
      `writer must reject ancestor ${label} junction`
    )
    assert.equal(existsSync(join(outsideRoot, '.local', 'evidence', 'v41-eval-l3-live', 'fast-ancestor-write')), false)
  }
})

test('l3-recover CLI needs no model env, prints recovery results and keeps usage errors at exit code 2', (t) => {
  const root = tempDir(t)
  const raw = makeRecoverableRawEvidence(root, { mode: 'fast', runId: 'cli-fast' })
  const help = spawnSync(process.execPath, [EVAL_CLI, 'l3-recover', '--help'], { cwd: REPO_ROOT, encoding: 'utf8', env: envWithoutModel() })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /l3-recover --evidence <rawDir>/)
  assert.equal(spawnL3(['l3-recover']).status, 2)
  assert.equal(spawnL3(['l3-recover', '--bogus', 'x']).status, 2)
  const ok = spawnSync(process.execPath, [EVAL_CLI, 'l3-recover', '--evidence', raw.dir], { cwd: root, encoding: 'utf8', env: envWithoutModel() })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /summary recovered:/)
  assert.match(ok.stdout, /mode=fast runId=cli-fast samples=12 gatePassed=PASS/)
  assert.ok(existsSync(join(raw.dir, 'summary.json')))
  assert.ok(existsSync(join(raw.dir, 'summary-recovery.json')))
  const again = spawnSync(process.execPath, [EVAL_CLI, 'l3-recover', '--evidence', raw.dir], { cwd: root, encoding: 'utf8', env: envWithoutModel() })
  assert.equal(again.status, 1)
  assert.match(again.stderr, /already exists/)
  const absent = spawnSync(process.execPath, [EVAL_CLI, 'l3-recover', '--evidence', join(root, '.local', 'evidence', 'v41-eval-l3-live', 'fast-missing')], {
    cwd: root,
    encoding: 'utf8',
    env: envWithoutModel(),
  })
  assert.equal(absent.status, 1)
})

test('l3-recover CLI exits 1 when the recomputed gate fails and still writes summary and audit', (t) => {
  const root = tempDir(t)
  const raw = makeRecoverableRawEvidence(root, { mode: 'fast', runId: 'cli-fast-fail', failed: true })
  const result = spawnSync(process.execPath, [EVAL_CLI, 'l3-recover', '--evidence', raw.dir], {
    cwd: root,
    encoding: 'utf8',
    env: envWithoutModel(),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /summary recovered:/)
  assert.match(result.stdout, /mode=fast runId=cli-fast-fail samples=12 gatePassed=FAIL/)
  assert.match(result.stdout, /audit: /)
  assert.match(result.stdout, /summaryBytes=\d+ summarySha256=[0-9a-f]{64}/)
  const summaryPath = join(raw.dir, 'summary.json')
  const auditPath = join(raw.dir, 'summary-recovery.json')
  assert.equal(existsSync(summaryPath), true)
  assert.equal(existsSync(auditPath), true)
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
  const audit = JSON.parse(readFileSync(auditPath, 'utf8'))
  assert.equal(summary.overall.gatePassed, false)
  assert.equal(audit.gate.overall.gatePassed, false)
  assert.equal(audit.originalSummaryMissing, true)
  assert.deepEqual(audit.stateAtStart, { summaryJsonPresent: false, summaryRecoveryJsonPresent: false })
  assert.match(audit.derivedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.equal(Number.isNaN(Date.parse(audit.derivedAt)), false)
  assert.equal(Object.hasOwn(audit, 'originalFailure'), false)
})

test('l3-recover keeps summary deterministic across recovery clocks while audit records injected derivedAt', (t) => {
  const rootA = tempDir(t)
  const rootB = tempDir(t)
  const rootC = tempDir(t)
  const rawA = makeRecoverableRawEvidence(rootA, { mode: 'fast', runId: 'clock-raw' })
  const dirB = copyRawEvidenceWithoutSummary(rawA.dir, rootB)
  const dirC = copyRawEvidenceWithoutSummary(rawA.dir, rootC)
  const later = '2026-12-21T03:04:05.678Z'
  const recoveredA = recoverL3Summary({ cwd: rootA, evidenceDir: rawA.dir, now: RECOVERY_DERIVED_AT })
  const recoveredB = recoverL3Summary({ cwd: rootB, evidenceDir: dirB, now: new Date(RECOVERY_DERIVED_AT) })
  const recoveredC = recoverL3Summary({ cwd: rootC, evidenceDir: dirC, clock: () => later })
  const summaryA = readFileSync(join(rawA.dir, 'summary.json'), 'utf8')
  const summaryB = readFileSync(join(dirB, 'summary.json'), 'utf8')
  const summaryC = readFileSync(join(dirC, 'summary.json'), 'utf8')
  assert.equal(summaryA, summaryB)
  assert.equal(summaryA, summaryC)
  assert.equal(recoveredA.summarySha256, recoveredC.summarySha256)
  assert.equal(recoveredB.summarySha256, recoveredA.summarySha256)
  assert.equal(recoveredB.derivedAt, RECOVERY_DERIVED_AT)
  assert.equal(Object.hasOwn(JSON.parse(summaryA), 'derivedAt'), false)
  const auditB = JSON.parse(readFileSync(join(dirB, 'summary-recovery.json'), 'utf8'))
  const auditC = JSON.parse(readFileSync(join(dirC, 'summary-recovery.json'), 'utf8'))
  assert.equal(auditB.derivedAt, RECOVERY_DERIVED_AT)
  assert.equal(auditB.observedAtRecovery, RECOVERY_DERIVED_AT)
  assert.equal(auditC.derivedAt, later)
  assert.equal(auditC.observedAtRecovery, later)
  const withoutTimes = (audit) => {
    const clone = structuredClone(audit)
    delete clone.derivedAt
    delete clone.observedAtRecovery
    return clone
  }
  assert.deepEqual(withoutTimes(auditB), withoutTimes(auditC))
})

test('l3-recover records only observed start state and never claims an unverified original failure cause', (t) => {
  const root = tempDir(t)
  const raw = makeRecoverableRawEvidence(root, { mode: 'fast', runId: 'missing-only' })
  assert.equal(existsSync(join(raw.dir, 'summary.json')), false)
  const recovered = recoverL3Summary({ cwd: root, evidenceDir: raw.dir, now: RECOVERY_DERIVED_AT })
  const auditText = readFileSync(join(raw.dir, 'summary-recovery.json'), 'utf8')
  const audit = JSON.parse(auditText)
  assert.equal(audit.derivedAt, RECOVERY_DERIVED_AT)
  assert.equal(audit.observedAtRecovery, RECOVERY_DERIVED_AT)
  assert.equal(audit.originalSummaryMissing, true)
  assert.deepEqual(audit.stateAtStart, { summaryJsonPresent: false, summaryRecoveryJsonPresent: false })
  assert.equal(Object.hasOwn(audit, 'originalFailure'), false)
  assert.equal(auditText.includes('originalFailure'), false)
  assert.equal(auditText.includes('summary_too_large'), false)
  assert.equal(auditText.includes('legacy summary'), false)
  assert.equal(auditText.includes('exceeded the 64 KiB'), false)
  assert.equal(Object.hasOwn(recovered.summary, 'derivedAt'), false)
  const manifestHash = sha256Hex(readFileSync(join(raw.dir, 'manifest.json')))
  assert.equal(audit.sourceFiles.find((item) => item.path === 'manifest.json').sha256, manifestHash)
})

test('G4-migrated recording gateway response projection drops hidden reasoning and thinking canaries', () => {
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"CANARY-G4-REASONING","thinking":"CANARY-G4-THINKING"}}]}',
    'data: {"choices":[{"delta":{"content":"你","tool_calls":[{"index":0,"id":"call_g4","function":{"name":"device.","arguments":"{"}}]}}]}',
    'data: {"choices":[{"delta":{"content":"好","tool_calls":[{"index":0,"function":{"name":"list","arguments":"\\"sn\\":\\"SN-1\\"}"}}]}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}',
    'data: [DONE]',
  ].join('\n\n')
  const parsed = parseModelResponseText(sse, 'text/event-stream')
  assert.deepEqual(parsed.response, {
    content: '你好',
    tool_calls: [{ id: 'call_g4', name: 'device.list', arguments: { sn: 'SN-1' } }],
    finish_reason: 'tool_calls',
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })
  assert.equal(parsed.hidden.present, true)
  const serialized = JSON.stringify(parsed)
  assert.equal(serialized.includes('CANARY-G4-REASONING'), false)
  assert.equal(serialized.includes('CANARY-G4-THINKING'), false)
})

test('G9-migrated recording gateway exchanges do not retain authorization, cookie, x-api-key or reasoning canaries', async (t) => {
  let upstreamRequests = 0
  const upstream = createServer((request, response) => {
    upstreamRequests += 1
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      assert.equal(JSON.parse(body).messages[0].content, 'hello')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"reasoning_content":"CANARY-G9-REASONING"}}]}\n\n')
      response.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n')
      response.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_g9","function":{"name":"device.list","arguments":"{\\"sn\\":\\"SN-1\\"}"}}]}}]}\n\n'
      )
      response.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"total_tokens":9}}\n\ndata: [DONE]\n\n')
      response.end()
    })
  })
  await listenLoopbackHttpServer(upstream)
  t.after(() => new Promise((resolveClose) => upstream.close(resolveClose)))
  const gateway = await startRecordingModelGateway({ upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, timeoutMs: 5000 })
  t.after(() => gateway.close())
  const response = await fetch(`${gateway.url}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer CANARY-G9-AUTH', cookie: 'CANARY-G9-COOKIE', 'x-api-key': 'CANARY-G9-KEY' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }], tools: [], tool_choice: null, temperature: 0 }),
  })
  assert.equal(response.status, 200)
  assert.match(await response.text(), /\[DONE\]/)
  assert.equal(upstreamRequests, 1)
  const exchanges = gateway.exchanges()
  assert.equal(exchanges.length, 1)
  assert.equal(exchanges[0].statusCode, 200)
  assert.deepEqual(exchanges[0].response.tool_calls, [{ id: 'call_g9', name: 'device.list', arguments: { sn: 'SN-1' } }])
  assert.equal(exchanges[0].response.finish_reason, 'tool_calls')
  assert.equal(exchanges[0].hiddenReasoning.present, true)
  const serialized = JSON.stringify(exchanges)
  for (const canary of ['CANARY-G9-AUTH', 'CANARY-G9-COOKIE', 'CANARY-G9-KEY', 'CANARY-G9-REASONING']) {
    assert.equal(serialized.includes(canary), false, `exchange captured ${canary}`)
  }
})

test('G5-migrated evidence shared guards reject forbidden views and redact gateway credential URLs', () => {
  assert.throws(() => assertSafeEvidenceView({ headers: { authorization: 'Bearer CANARY-G5-AUTH' } }), EvidenceLimitError)
  assert.throws(() => assertSafeEvidenceView({ response: { reasoning_content: 'CANARY-G5-REASONING' } }), EvidenceLimitError)
  assert.throws(() => assertSafeEvidenceView({ response: { thinking: 'CANARY-G5-THINKING' } }), EvidenceLimitError)
  assert.equal(redactGatewayUrl('https://user:CANARY-G5-PASS@gateway.example/v1/chat?api_key=CANARY-G5-KEY'), 'https://gateway.example/v1/chat')
  assert.equal(redactGatewayUrl('https://gateway.example/v1/sk-CANARY-G5-TOKEN-1234567890/chat'), 'https://gateway.example/v1/[redacted]/chat')
})
