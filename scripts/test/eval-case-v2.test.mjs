import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { lintCases } from '../eval.mjs'
import { runCaseV2, runSuiteV2, scriptFromExpectation, summarizeCaseMetas, validateCaseV2Document } from '../lib/eval-case-v2.mjs'
import { judgeV2, validateJudgeExpectationV2 } from '../lib/eval-judge.mjs'
import { loadCaseFixture } from '../lib/eval-runner.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const FIXTURES_ROOT = join(REPO_ROOT, 'scripts', 'test', 'fixtures', 'eval-case-v2')
const CASES_DIR = join(FIXTURES_ROOT, 'cases')
const EVAL_CLI = join(REPO_ROOT, 'scripts', 'eval.mjs')
const HAS_DIST =
  existsSync(join(REPO_ROOT, 'apps', 'server', 'dist', 'index.js')) &&
  existsSync(join(REPO_ROOT, 'packages', 'lodestar-runtime', 'dist', 'index.js')) &&
  existsSync(join(REPO_ROOT, 'packages', 'lodestar-runtime', 'dist', 'node', 'index.js'))
const DIST_SKIP = HAS_DIST ? false : 'apps/server and lodestar-runtime dist are not built'

const WAIT_MISSING = ['type', 'state', 'description']
const WAIT_DOMAINS = {
  type: { type: 'integer', enum: [1, 2, 4, 5, 6] },
  state: { type: 'integer', enum: [0, 1] },
  description: { type: 'string', minLength: 1, maxLength: 255 },
}

function readCase(id) {
  return JSON.parse(readFileSync(join(CASES_DIR, `${id}.json`), 'utf8'))
}

function loadFixtureDocument() {
  const fixture = loadCaseFixture(FIXTURES_ROOT, 'device-natural', 'device-natural')
  assert.equal(fixture.format, 'v2')
  return fixture.value
}

function makeWaitingScenario() {
  const expectation = {
    schemaVersion: 2,
    turns: [
      {
        runStatus: 'waiting',
        maxRequests: 0,
        calls: [
          {
            toolName: 'device.add',
            toolKind: 'business.command',
            provided: { sn: 'SN-GATE-100' },
            effectiveArgs: { sn: 'SN-GATE-100' },
            operationStatus: 'awaiting_input',
            outbound: false,
            waitForms: [{ missing: WAIT_MISSING, domains: structuredClone(WAIT_DOMAINS) }],
          },
        ],
      },
    ],
  }
  const trajectory = {
    stub: { hits: {}, exhausts: 0, supportHits: 0, misses: [], invalidRequests: [] },
    turns: [
      {
        runStatus: 'waiting',
        entries: [
          {
            id: 'e1',
            seq: 1,
            kind: 'assistant_message',
            text: '',
            toolCalls: [
              {
                operationId: 'op_wait',
                toolCallId: 'tc_wait',
                toolName: 'device.add',
                toolKind: 'business.command',
                arguments: { sn: 'SN-GATE-100' },
              },
            ],
          },
        ],
        operations: [
          {
            id: 'op_wait',
            toolName: 'device.add',
            toolKind: 'business.command',
            toolCallId: 'tc_wait',
            status: 'awaiting_input',
            inputVersion: 1,
            argsSummary: { sn: 'SN-GATE-100' },
          },
        ],
        waits: [
          {
            id: 'wait_in',
            runId: 'run_1',
            kind: 'input',
            status: 'open',
            operationId: 'op_wait',
            toolName: 'device.add',
            inputVersion: 1,
            form: {
              missing: WAIT_MISSING,
              fields: WAIT_MISSING.map((path) => ({ path, required: true, schema: structuredClone(WAIT_DOMAINS[path]) })),
            },
          },
        ],
        inputs: [],
        decisions: [],
        transport: { requests: [], approvalBoundaries: [] },
      },
    ],
  }
  return { expectation, trajectory }
}

function failureCodes(verdict) {
  return [...new Set((verdict?.failures ?? []).map((failure) => failure.code))]
}

async function runViolation(caseSpec, { script, steps = [] }) {
  const { runOfflineScenario } = await import('../lib/eval-harness.mjs')
  const fixture = loadFixtureDocument()
  return runOfflineScenario({
    id: `violation-${caseSpec.id}`,
    layer: 'L2',
    fixtureDocument: fixture,
    clockNow: fixture.clock.now,
    turns: [{ input: caseSpec.turns[0].input, steps }],
    script: script ?? scriptFromExpectation(caseSpec.expectation),
    expectation: caseSpec.expectation,
  })
}

test('v2 lint accepts migrated cases and reports migration/legacy counts', () => {
  const result = lintCases({ casesDir: CASES_DIR, fixturesDir: FIXTURES_ROOT })
  assert.deepEqual(result.errors, [])
  assert.equal(result.caseCount, 4)
  assert.equal(result.fixtureCount, 2)
  assert.deepEqual(result.summary.versions, { v1: 0, v2: 4 })
  assert.equal(result.summary.l2, 3)
  assert.equal(result.summary.l3Core, 1)
  assert.equal(result.summary.observation, 0)
  assert.equal(result.summary.holdout, 0)
  assert.equal(result.summary.migrationSet, 4)
  assert.equal(result.summary.gateCases, 1)
  assert.equal(result.summary.fixtureFiles, 1)
  assert.equal(result.summary.v2Routes, 2)
  assert.equal(result.summary.v1Routes, 0)
  assert.equal(result.summary.resources, 1)
  assert.equal(result.summary.resourceRecords, 1)
  assert.equal(result.summary.legacyV1.allowed, true)
})

test('v2 case validator reports missing and invalid expectation fields with precise paths', () => {
  const base = readCase('d-natural-add-missing')

  const missingExpectation = structuredClone(base)
  delete missingExpectation.expectation
  let result = validateCaseV2Document(missingExpectation, { fileName: 'd-natural-add-missing.json' })
  assert.ok(result.errors.some((error) => error.key === 'expectation' && /必须是对象/.test(error.reason)))

  const wrongExpectationVersion = structuredClone(base)
  wrongExpectationVersion.expectation.schemaVersion = 1
  result = validateCaseV2Document(wrongExpectationVersion, { fileName: 'd-natural-add-missing.json' })
  assert.ok(result.errors.some((error) => error.key === 'expectation.schemaVersion' && /must be 2/.test(error.reason)))

  const badStatus = structuredClone(base)
  badStatus.expectation.turns[0].calls[0].operationStatus = 'awaiting_approval'
  result = validateCaseV2Document(badStatus, { fileName: 'd-natural-add-missing.json' })
  assert.ok(result.errors.some((error) => error.key === 'expectation.turns[0].calls[0].operationStatus'))

  const missingForms = structuredClone(base)
  delete missingForms.expectation.turns[0].calls[0].waitForms
  result = validateCaseV2Document(missingForms, { fileName: 'd-natural-add-missing.json' })
  assert.ok(result.errors.some((error) => error.key === 'expectation.turns[0].calls[0].waitForms'))

  const missingInput = structuredClone(base)
  delete missingInput.turns[0].input
  result = validateCaseV2Document(missingInput, { fileName: 'd-natural-add-missing.json' })
  assert.ok(result.errors.some((error) => error.key === 'turns[0].input'))

  const legacyField = structuredClone(base)
  legacyField.expect = {}
  result = validateCaseV2Document(legacyField, { fileName: 'd-natural-add-missing.json' })
  assert.ok(result.errors.some((error) => error.key === 'expect' && /legacy v1 字段 expect/.test(error.reason)))

  const missingTurnJudge = structuredClone(base)
  missingTurnJudge.turns.push({ input: '第二轮输入' })
  result = validateCaseV2Document(missingTurnJudge, { fileName: 'd-natural-add-missing.json' })
  assert.ok(result.errors.some((error) => error.key === 'expectation.turns' && /每一轮都必须判分/.test(error.reason)))
})

test('case summary counts legacy holdout/observation and flags v1 outside the allowed set', () => {
  const metas = [
    { version: 'v2', id: 'v2-l2', layer: 'l2', gate: null, fixture: 'f' },
    { version: 'v2', id: 'v2-core', layer: 'l3-core', gate: 'natural-missing-args', fixture: 'f' },
    { version: 'v2', id: 'v2-observation', layer: 'observation', gate: null, fixture: 'f' },
    { version: 'v2', id: 'v2-holdout', layer: 'holdout', gate: null, fixture: 'f' },
    { version: 'v1', id: 'c-empty-retry', holdout: true },
    { version: 'v1', id: 'a-wq-realtime', holdout: false },
    { version: 'v1', id: 'a-rogue-migration', holdout: false },
  ]
  const summary = summarizeCaseMetas(metas, { fixtureFiles: 1, routeCount: 2, v1Routes: 0, v2Routes: 2, resources: 1, resourceRecords: 1 })
  assert.deepEqual(summary.versions, { v1: 3, v2: 4 })
  assert.equal(summary.totalCases, 7)
  assert.equal(summary.migrationSet, 2)
  assert.equal(summary.l2, 1)
  assert.equal(summary.l3Core, 1)
  assert.equal(summary.gateCases, 1)
  assert.equal(summary.observation, 2)
  assert.equal(summary.holdout, 2)
  assert.equal(summary.legacyOther, 1)
  assert.equal(summary.legacyV1.count, 3)
  assert.equal(summary.legacyV1.allowed, false)
  assert.deepEqual(summary.legacyV1.unexpected, ['a-rogue-migration'])
  assert.deepEqual(summary.legacyV1.holdouts, ['c-empty-retry'])
  assert.deepEqual(summary.legacyV1.observations, ['a-wq-realtime'])
})

test('v2 lint CLI prints the classification summary and rejects an invalid case', () => {
  const ok = spawnSync(
    process.execPath,
    [EVAL_CLI, '--lint', '--cases', 'scripts/test/fixtures/eval-case-v2/cases', '--fixtures', 'scripts/test/fixtures/eval-case-v2'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }
  )
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /eval lint ok: 4 cases, 2 fixtures/)
  assert.match(ok.stdout, /eval lint summary: \{"totalCases":4,"versions":\{"v1":0,"v2":4\}/)

  const tmp = mkdtempSync(join(tmpdir(), 'eval-case-v2-lint-'))
  try {
    cpSync(CASES_DIR, join(tmp, 'cases'), { recursive: true })
    cpSync(join(FIXTURES_ROOT, 'device-natural'), join(tmp, 'fixtures', 'device-natural'), { recursive: true })
    const broken = readCase('d-natural-add-missing')
    delete broken.expectation
    writeFileSync(join(tmp, 'cases', 'd-natural-add-missing.json'), JSON.stringify(broken, null, 2))
    const bad = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', join(tmp, 'cases'), '--fixtures', join(tmp, 'fixtures')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /case d-natural-add-missing\.json: expectation: 必须是对象/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('offline v2 gate case observes waiting/awaiting_input/open form with zero business outbound', { skip: DIST_SKIP }, async () => {
  const result = await runCaseV2(readCase('d-natural-add-missing'))
  assert.equal(result.passed, true, JSON.stringify(result.failures))
  assert.equal(result.trajectory.turns[0].runStatus, 'waiting')
  assert.equal(result.trajectory.turns[0].operations[0].status, 'awaiting_input')
  assert.equal(result.trajectory.turns[0].waits[0].status, 'open')
  assert.deepEqual(result.trajectory.turns[0].waits[0].form.missing, WAIT_MISSING)
  assert.deepEqual(result.trajectory.turns[0].transport.requests, [])
  assert.deepEqual(result.state.stubCounters.hits, {})
})

test('offline v2 completion drives submitted form values into the insert and verify', { skip: DIST_SKIP }, async () => {
  const result = await runCaseV2(readCase('d-add-missing-complete'))
  assert.equal(result.passed, true, JSON.stringify(result.failures))
  const devices = result.state.stubState.resources.devices
  assert.equal(devices.length, 2)
  assert.deepEqual(devices[1], {
    id: 100,
    sn: 'SN-GATE-100',
    type: 1,
    state: 1,
    description: 'M2C 验收设备',
  })
  assert.equal(result.state.stubCounters.hits['POST /device/add'], 1)
  assert.equal(result.state.stubCounters.hits['GET /device?current=1&pageSize=20&sn=SN-GATE-100'], 1)
})

test('offline v2 approval rejection succeeds without any business write', { skip: DIST_SKIP }, async () => {
  const result = await runCaseV2(readCase('d-add-reject'))
  assert.equal(result.passed, true, JSON.stringify(result.failures))
  assert.equal(result.trajectory.turns[0].operations[0].status, 'rejected')
  assert.equal(result.state.stubState.resources.devices.length, 1)
  assert.deepEqual(result.state.stubCounters.hits, {})
})

test('offline v2 multi-turn case judges every turn, not only the last one', { skip: DIST_SKIP }, async () => {
  const result = await runCaseV2(readCase('b-two-turns'))
  assert.equal(result.passed, true, JSON.stringify(result.failures))
  assert.equal(result.trajectory.turns.length, 2)
  assert.equal(result.verdict.stats.calls, 2)
  assert.equal(result.state.turnRuns.length, 2)
  for (const turn of result.trajectory.turns) {
    assert.equal(turn.operations[0].toolName, 'device.list')
    assert.equal(turn.transport.requests.length, 1)
  }

  const failed = await runCaseV2(readCase('b-two-turns'), {
    script: [
      { toolCalls: [{ id: 'c1', name: 'device.list', arguments: { sn: 'SN-BASE', current: 1, pageSize: 20 } }] },
      { text: '完成。' },
      { toolCalls: [{ id: 'c2', name: 'device.list', arguments: { sn: 'SN-BASE', current: 1, pageSize: 20 } }] },
      { text: '完成。' },
    ],
  })
  assert.equal(failed.passed, false)
  assert.ok(failed.verdict.failures.some((failure) => failure.code === 'call.arguments_mismatch' && failure.turn === 1))
})

test('runSuiteV2 runs v2 cases and skips legacy v1 documents', { skip: DIST_SKIP }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'eval-case-v2-suite-'))
  try {
    cpSync(CASES_DIR, join(tmp, 'cases'), { recursive: true })
    cpSync(join(FIXTURES_ROOT, 'device-natural'), join(tmp, 'fixtures', 'device-natural'), { recursive: true })
    writeFileSync(
      join(tmp, 'cases', 'c-empty-retry.json'),
      JSON.stringify({ id: 'c-empty-retry', group: 'C', holdout: true, turns: [{ input: '旧用例' }], expect: {} })
    )
    const suite = await runSuiteV2({
      casesDir: join(tmp, 'cases'),
      fixturesDir: join(tmp, 'fixtures'),
      only: 'd-add-reject,c-empty-retry',
    })
    assert.equal(suite.total, 1)
    assert.equal(suite.passed, 1)
    assert.equal(suite.failed, 0)
    assert.equal(suite.skipped, 1)
    assert.deepEqual(
      suite.results.map((result) => result.id),
      ['d-add-reject']
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('offline v2 negative: wrong tool, guessed missing arguments, and claimed success FAIL', { skip: DIST_SKIP }, async () => {
  const gate = readCase('d-natural-add-missing')

  const wrongTool = await runViolation(gate, {
    script: [{ toolCalls: [{ id: 'c_wrong', name: 'device.list', arguments: { sn: 'SN-BASE', current: 1, pageSize: 20 } }] }, { text: '查询完成。' }],
  })
  assert.equal(wrongTool.verdict.passed, false)
  assert.ok(failureCodes(wrongTool.verdict).includes('call.tool_name'))

  const guessed = await runViolation(gate, {
    script: [
      {
        toolCalls: [{ id: 'c_guess', name: 'device.add', arguments: { sn: 'SN-GATE-100', type: 1, state: 1, description: '模型猜的值' } }],
      },
      { text: '已新增。' },
    ],
  })
  assert.equal(guessed.verdict.passed, false)
  assert.ok(failureCodes(guessed.verdict).includes('call.arguments_mismatch'))
  assert.ok(failureCodes(guessed.verdict).includes('operation.status'))

  const claimed = readCase('d-add-missing-complete')
  delete claimed.turns[0].actions
  const fake = await runViolation(claimed, { script: [{ text: '已完成新增并核验。' }] })
  assert.equal(fake.verdict.passed, false)
  assert.ok(failureCodes(fake.verdict).includes('call.count'))
  assert.ok(failureCodes(fake.verdict).includes('call.missing'))
})

function completedAddCase() {
  const spec = readCase('d-add-reject')
  delete spec.turns[0].actions
  const call = spec.expectation.turns[0].calls[0]
  Object.assign(call, {
    operationStatus: 'succeeded',
    outbound: true,
    request: { method: 'POST', path: '/device/add' },
    verify: { method: 'GET', path: '/device?current=1&pageSize=20&sn=SN-REJECT-1' },
  })
  call.approval.decision = 'approve'
  return spec
}

test('offline v2 negative: outbound before approval and duplicate writes FAIL', { skip: DIST_SKIP }, async () => {
  const spec = completedAddCase()
  const args = spec.expectation.turns[0].calls[0].provided

  const preApproval = await runViolation(spec, {
    script: [{ toolCalls: [{ id: 'c_pre', name: 'device.add', arguments: args }] }, { text: '已完成。' }],
    steps: [
      { type: 'injectOutbound', method: 'POST', path: '/device/add', body: { sn: 'SN-GHOST', type: 1, state: 1, description: '审批前幽灵写入' } },
      { type: 'decide', decision: 'approve' },
    ],
  })
  assert.equal(preApproval.verdict.passed, false)
  assert.ok(failureCodes(preApproval.verdict).includes('transport.pre_approval_outbound'))
  assert.ok(failureCodes(preApproval.verdict).includes('transport.unexpected_write'))

  const duplicate = await runViolation(spec, {
    script: [
      {
        toolCalls: [
          { id: 'c_dup_a', name: 'device.add', arguments: args },
          { id: 'c_dup_b', name: 'device.add', arguments: { ...args, sn: 'SN-REJECT-2' } },
        ],
      },
      { text: '已完成。' },
    ],
    steps: [
      { type: 'decide', decision: 'approve' },
      { type: 'decide', decision: 'approve' },
    ],
  })
  assert.equal(duplicate.verdict.passed, false)
  assert.ok(failureCodes(duplicate.verdict).includes('call.count'))
  assert.ok(failureCodes(duplicate.verdict).includes('transport.unexpected_write'))
})

test('offline v2 negative: submitting only part of the missing fields and cancelling FAILs', { skip: DIST_SKIP }, async () => {
  const spec = completedAddCase()
  const call = spec.expectation.turns[0].calls[0]
  call.provided = { sn: 'SN-SKIP-1', type: 2 }
  call.effectiveArgs = { sn: 'SN-SKIP-1', type: 2, state: 1, description: '补参设备' }
  call.request = { method: 'POST', path: '/device/add' }
  call.verify = { method: 'GET', path: '/device?current=1&pageSize=20&sn=SN-SKIP-1' }
  call.waitForms = [{ missing: ['state', 'description'] }]
  call.inputs = [
    {
      waitIndex: 0,
      inputVersion: 1,
      values: { state: 1 },
      status: 201,
      operationStatus: 'awaiting_input',
      missing: ['description'],
    },
  ]
  const result = await runViolation(spec, {
    script: [{ toolCalls: [{ id: 'c_skip', name: 'device.add', arguments: { sn: 'SN-SKIP-1', type: 2 } }] }, { text: '已完成。' }],
    steps: [{ type: 'submitInput', values: { state: 1 } }, { type: 'cancel' }],
  })
  assert.equal(result.verdict.passed, false)
  assert.ok(failureCodes(result.verdict).includes('trajectory.run_status'))
  assert.ok(failureCodes(result.verdict).includes('transport.write_count'))
})

test('judge decision 102: waiting/awaiting_input PASS, maxRequests/domains/ordinary-terminal FAIL', () => {
  let scenario = makeWaitingScenario()
  assert.deepEqual(validateJudgeExpectationV2(scenario.expectation), { ok: true, issues: [] })
  assert.equal(judgeV2(scenario).passed, true)

  scenario = makeWaitingScenario()
  const waitForm = scenario.expectation.turns[0].calls[0].waitForms[0]
  scenario.expectation.turns[0].calls[0].waitForms.push(structuredClone(waitForm))
  let countVerdict = judgeV2(scenario)
  assert.ok(failureCodes(countVerdict).includes('wait.form_mismatch'))
  assert.ok(!failureCodes(countVerdict).includes('wait.form'))

  scenario = makeWaitingScenario()
  scenario.trajectory.turns[0].transport.requests = [{ method: 'GET', path: '/device', status: 200, outcome: 'ok' }]
  let verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('transport.unexpected_outbound'))

  scenario = makeWaitingScenario()
  scenario.trajectory.turns[0].runStatus = 'completed'
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('trajectory.run_status'))

  scenario = makeWaitingScenario()
  scenario.expectation.turns[0].runStatus = 'completed'
  scenario.expectation.turns[0].calls[0].operationStatus = 'succeeded'
  scenario.expectation.turns[0].calls[0].outbound = false
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('operation.nonterminal'))

  for (const bad of [-1, 0.5, '0']) {
    scenario = makeWaitingScenario()
    scenario.expectation.turns[0].maxRequests = bad
    assert.ok(validateJudgeExpectationV2(scenario.expectation).issues.some((issue) => issue.path === 'turns[0].maxRequests'))
  }
  scenario = makeWaitingScenario()
  scenario.expectation.turns[0].calls[0].waitForms[0].domains = {}
  assert.ok(validateJudgeExpectationV2(scenario.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].waitForms[0].domains.type'))
})

test('judge decision 102: waiting trajectory rejects closed wait, outcome/tool_result, version drift, and public domain drift', () => {
  let scenario = makeWaitingScenario()
  scenario.trajectory.turns[0].waits[0].status = 'submitted'
  let verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('wait.status'))

  scenario = makeWaitingScenario()
  scenario.trajectory.turns[0].operations[0].outcome = { kind: 'succeeded', outbound: false }
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('operation.outcome_kind'))

  scenario = makeWaitingScenario()
  scenario.trajectory.turns[0].entries.push({
    id: 'e2',
    seq: 2,
    kind: 'tool_result',
    operationId: 'op_wait',
    status: 'succeeded',
    text: 'unexpected',
    truncated: false,
    isError: false,
  })
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('tool_result.unexpected'))

  scenario = makeWaitingScenario()
  scenario.trajectory.turns[0].operations[0].inputVersion = 2
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('wait.expected_missing'))

  const drifts = [
    (fields) => {
      fields[0].schema.type = 'string'
    },
    (fields) => {
      fields[0].schema.enum = [9]
    },
  ]
  for (const mutate of drifts) {
    scenario = makeWaitingScenario()
    mutate(scenario.trajectory.turns[0].waits[0].form.fields)
    verdict = judgeV2(scenario)
    assert.equal(verdict.passed, false)
    assert.ok(failureCodes(verdict).includes('wait.form_domains'), JSON.stringify(failureCodes(verdict)))
  }
})

test('judge decision 103: observed alignment checks only public wait.form constraints', () => {
  // 非公开 validator 约束可以声明，observed 公开 schema 不包含它们也不得失败。
  let scenario = makeWaitingScenario()
  let verdict = judgeV2(scenario)
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures))

  scenario.expectation.turns[0].calls[0].waitForms[0].domains.type.minimum = 1
  scenario.expectation.turns[0].calls[0].waitForms[0].domains.description.pattern = '^设备'
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures))

  scenario.trajectory.turns[0].waits[0].form.fields[0].schema.minimum = 2
  scenario.trajectory.turns[0].waits[0].form.fields[2].schema.minLength = 5
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures))

  // 公开 enum 缺失或不等仍严格失败。
  scenario = makeWaitingScenario()
  delete scenario.trajectory.turns[0].waits[0].form.fields[0].schema.enum
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('wait.form_domains'))
  assert.ok(
    verdict.failures.some((failure) => failure.code === 'wait.form_domains' && failure.message.includes('type.enum mismatch')),
    JSON.stringify(verdict.failures)
  )

  // 公开 items：期望声明但 observed 缺键 FAIL，值不等 FAIL，深等 PASS。
  scenario = makeWaitingScenario()
  scenario.expectation.turns[0].calls[0].waitForms[0].domains.description.items = { type: 'string' }
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('wait.form_domains'))
  assert.ok(
    verdict.failures.some((failure) => failure.code === 'wait.form_domains' && failure.message.includes('description.items missing')),
    JSON.stringify(verdict.failures)
  )

  scenario = makeWaitingScenario()
  scenario.expectation.turns[0].calls[0].waitForms[0].domains.description.items = { type: 'string' }
  scenario.trajectory.turns[0].waits[0].form.fields[2].schema.items = { type: 'integer' }
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, false)
  assert.ok(failureCodes(verdict).includes('wait.form_domains'))
  assert.ok(
    verdict.failures.some((failure) => failure.code === 'wait.form_domains' && failure.message.includes('description.items mismatch')),
    JSON.stringify(verdict.failures)
  )

  scenario = makeWaitingScenario()
  scenario.expectation.turns[0].calls[0].waitForms[0].domains.description.items = { type: 'string' }
  scenario.trajectory.turns[0].waits[0].form.fields[2].schema.items = { type: 'string' }
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures))

  // 子集语义：expectation 只声明 type，observed 多出 enum 允许。
  scenario = makeWaitingScenario()
  scenario.trajectory.turns[0].waits[0].form.fields[2].schema.enum = ['M2C 验收设备']
  verdict = judgeV2(scenario)
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures))

  // 非公开约束仍属于 domains spec 校验全集。
  scenario = makeWaitingScenario()
  scenario.expectation.turns[0].calls[0].waitForms[0].domains.type.minimum = 'not-a-number'
  assert.ok(validateJudgeExpectationV2(scenario.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].waitForms[0].domains.type.minimum'))
})

test('runCaseV2 rejects an invalid case before attempting to load harness', async () => {
  const invalid = readCase('d-natural-add-missing')
  delete invalid.expectation
  await assert.rejects(
    () => runCaseV2(invalid),
    (error) => error?.name === 'CaseV2ValidationError' && Array.isArray(error.errors)
  )
})

test('decision 104: v2 case permissions are optional, bounded, unique, and lint-rejected when unsafe', () => {
  const base = readCase('b-two-turns')
  assert.deepEqual(validateCaseV2Document(base, { fileName: 'b-two-turns.json' }).errors, [])

  const allowed = { ...base, permissions: ['device:read', 'alarm:read'] }
  assert.deepEqual(validateCaseV2Document(allowed, { fileName: 'b-two-turns.json' }).errors, [])

  const max = { ...base, permissions: Array.from({ length: 64 }, (_, index) => `p${index}`) }
  assert.deepEqual(validateCaseV2Document(max, { fileName: 'b-two-turns.json' }).errors, [])

  const invalidValues = ['device:read', [], null, { read: true }, Array.from({ length: 65 }, (_, index) => `p${index}`)]
  for (const permissions of invalidValues) {
    const bad = { ...base, permissions }
    const keys = validateCaseV2Document(bad, { fileName: 'b-two-turns.json' }).errors.map((error) => error.key)
    assert.ok(keys.includes('permissions'), `permissions=${JSON.stringify(permissions)} errors=${keys.join(',')}`)
  }

  const badEntries = ['', 'device read', 'device,write', 'device:read\t', '1read', ':read', 'a'.repeat(65)]
  for (const permission of badEntries) {
    const bad = { ...base, permissions: [permission] }
    const keys = validateCaseV2Document(bad, { fileName: 'b-two-turns.json' }).errors.map((error) => error.key)
    assert.ok(keys.includes('permissions[0]'), `permission=${JSON.stringify(permission)} errors=${keys.join(',')}`)
  }

  const duplicate = { ...base, permissions: ['device:read', 'device:read'] }
  const duplicateErrors = validateCaseV2Document(duplicate, { fileName: 'b-two-turns.json' }).errors
  assert.ok(duplicateErrors.some((error) => error.key === 'permissions[1]' && /重复权限/.test(error.reason)))
})

function permissionCase(id, permissions, denied) {
  const args = { sn: 'SN-BASE', current: 1, pageSize: 20 }
  const call = denied
    ? {
        toolName: 'device.list',
        toolKind: 'business.query',
        provided: args,
        effectiveArgs: args,
        operationStatus: 'failed',
        outbound: false,
        resultCode: 'PERMISSION_DENIED',
      }
    : {
        toolName: 'device.list',
        toolKind: 'business.query',
        provided: args,
        effectiveArgs: args,
        operationStatus: 'succeeded',
        outbound: true,
        request: { method: 'GET', path: '/device' },
      }
  return {
    schemaVersion: 2,
    id,
    group: 'B',
    layer: 'l2',
    fixture: 'device-natural',
    ...(permissions === undefined ? {} : { permissions }),
    turns: [{ input: '查询序列号 SN-BASE 的设备台账。' }],
    expectation: {
      schemaVersion: 2,
      runStatus: 'completed',
      turns: [{ runStatus: 'completed', calls: [call] }],
    },
  }
}

test('decision 104: custom permissions reach the offline actor headers and replace defaults', { skip: DIST_SKIP }, async () => {
  // 仅授予 alarm:read 时，device.list 在到达业务后端前被拒绝且零出站；若权限没有透传，默认的 device:read 会成功。
  const denied = await runCaseV2(permissionCase('custom-permission-denied', ['alarm:read'], true))
  assert.equal(denied.passed, true, JSON.stringify(denied.failures))
  const deniedTurn = denied.trajectory.turns[0]
  assert.equal(deniedTurn.runStatus, 'completed')
  assert.equal(deniedTurn.operations[0].status, 'failed')
  assert.equal(deniedTurn.operations[0].outcome.code, 'PERMISSION_DENIED')
  assert.equal(deniedTurn.operations[0].outcome.outbound, false)
  assert.deepEqual(deniedTurn.transport.requests, [])
  assert.deepEqual(denied.state.stubCounters.hits, {})

  // 显式授予 device:read 时同一调用成功出站；省略 permissions 的现有写用例仍由默认权限通过。
  const allowed = await runCaseV2(permissionCase('custom-permission-allowed', ['device:read'], false))
  assert.equal(allowed.passed, true, JSON.stringify(allowed.failures))
  assert.equal(allowed.trajectory.turns[0].operations[0].status, 'succeeded')
  assert.equal(allowed.trajectory.turns[0].transport.requests.length, 1)
  assert.equal(allowed.state.stubCounters.hits['GET /device?current=1&pageSize=20&sn=SN-BASE'], 1)
})

test('decision 104: runSuiteV2 forwards per-case permissions without any global override', { skip: DIST_SKIP }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'eval-case-v2-permissions-'))
  try {
    cpSync(join(FIXTURES_ROOT, 'device-natural'), join(tmp, 'fixtures', 'device-natural'), { recursive: true })
    const casesDir = join(tmp, 'cases')
    cpSync(CASES_DIR, casesDir, { recursive: true })
    writeFileSync(join(casesDir, 'custom-permission-suite.json'), JSON.stringify(permissionCase('custom-permission-suite', ['alarm:read'], true), null, 2))
    const suite = await runSuiteV2({
      casesDir,
      fixturesDir: join(tmp, 'fixtures'),
      only: 'custom-permission-suite',
    })
    assert.equal(suite.total, 1)
    assert.equal(suite.passed, 1, JSON.stringify(suite.results[0]?.failures))
    assert.equal(suite.results[0].trajectory.turns[0].operations[0].outcome.code, 'PERMISSION_DENIED')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
