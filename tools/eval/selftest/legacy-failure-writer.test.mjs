import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'

import { LEGACY_FAILURE_DUMP_ENV, isLegacyFailureDumpEnabled } from '../legacy/v1/failure-dump-gate.mjs'
import { FAILURE_REDACTED } from '../legacy/v1/failure-sanitizer.mjs'
import {
  DEFAULT_FAILURE_DUMP_LIMITS,
  FAILURE_DUMP_FILES,
  FAILURE_DUMP_SEGMENTS,
  MAX_FAILURE_DUMP_FILES,
  createLegacyFailureWriter,
  createLegacyFailureWriterForTest,
} from '../legacy/v1/failure-writer.mjs'

const SHA = 'abcdef1'
const CANARY = {
  CASE_INPUT: 'CANARY-CASE-INPUT-001',
  ACTION_VALUE: 'CANARY-ACTION-VALUE-002',
  ACTION_PIN: 'CANARY-ACTION-PIN-003',
  EXPECT: 'CANARY-EXPECT-RAW-004',
  ENTRY_USER_TEXT: 'CANARY-ENTRY-USER-TEXT-005',
  ENTRY_USER_ARG: 'CANARY-ENTRY-USER-ARG-006',
  ENTRY_REPLY: 'CANARY-ENTRY-REPLY-007',
  TOOL_ARG: 'CANARY-TOOL-ARG-008',
  RESULT_TEXT: 'CANARY-RESULT-TEXT-009',
  RESULT_PRIVATE: 'CANARY-RESULT-PRIVATE-010',
  HIDDEN_ENTRY: 'CANARY-HIDDEN-ENTRY-011',
  TURN_INPUT: 'CANARY-TURN-INPUT-012',
  TURN_REPLY: 'CANARY-TURN-REPLY-013',
  TURN_ERROR: 'CANARY-TURN-ERROR-014',
  TURN_ACTION_ERROR: 'CANARY-TURN-ACTION-ERROR-015',
  APPROVAL_BODY: 'CANARY-APPROVAL-BODY-016',
  APPROVAL_ERROR: 'CANARY-APPROVAL-ERROR-017',
  APPROVAL_TOKEN: 'CANARY-APPROVAL-TOKEN-018',
  INPUT_VALUES: 'CANARY-INPUT-VALUES-019',
  INPUT_BODY: 'CANARY-INPUT-BODY-020',
  INPUT_IDEM: 'CANARY-INPUT-IDEM-021',
  INPUT_ERROR: 'CANARY-INPUT-ERROR-022',
  STUB_HIT_KEY: 'CANARY-STUB-HIT-KEY-023',
  STUB_HIT_PATH: 'CANARY-STUB-HIT-PATH-024',
  STUB_MISS: 'CANARY-STUB-MISS-025',
  STUB_INVALID: 'CANARY-STUB-INVALID-026',
  STUB_REASON: 'CANARY-STUB-REASON-027',
  SERVER_BEARER: 'CANARY-SERVER-BEARER-028',
  SERVER_PASSWORD: 'CANARY-SERVER-PASSWORD-029',
  SERVER_EXPLICIT: 'CANARY-SERVER-EXPLICIT-030',
  ENV_SECRET: 'CANARY-ENV-SECRET-031',
  CHINESE_TOKEN: 'CANARY-SERVER-CHINESE-TOKEN-032',
  SERVER_PIN: 'CANARY-SERVER-PIN-033',
  SERVER_OTP: 'CANARY-SERVER-OTP-034',
  SERVER_ACCESS: 'CANARY-SERVER-ACCESS-035',
  SERVER_THINK_SIG: 'CANARY-SERVER-THINKING-SIGNATURE-036',
  SERVER_ENC: 'CANARY-SERVER-ENCRYPTED-037',
  SERVER_JWT: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJDQU5BUlktV1JJVEVSLUpXVCJ9.WRITER-SIGNATURE-0123456789',
  SERVER_PHONE: '13900001111',
  SERVER_ID: '11010519920304123X',
  SERVER_SK: 'sk-WRITER1234567890abcdef',
}

function localGate() {
  return isLegacyFailureDumpEnabled({ env: { [LEGACY_FAILURE_DUMP_ENV]: '1' } })
}

function makeSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), 'lodestar-eval-safe-writer-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  return sandbox
}

function safeRoot(sandbox) {
  return join(sandbox, ...FAILURE_DUMP_SEGMENTS)
}

function writeCanary(sandbox, name = 'outside-canary.txt', content = 'OUTSIDE-CANARY-UNCHANGED') {
  const path = join(sandbox, name)
  writeFileSync(path, content, 'utf8')
  return { path, content }
}

function expectCanaryUnchanged(canary) {
  assert.equal(readFileSync(canary.path, 'utf8'), canary.content)
}

function makeSpyFs(hooks = {}) {
  const calls = []
  const real = {
    lstat(path) {
      return lstatSync(path)
    },
    realpath(path) {
      return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path)
    },
    mkdir(path, mode) {
      mkdirSync(path, { mode })
    },
    writeFileExclusive(path, text, mode) {
      writeFileSync(path, text, { encoding: 'utf8', flag: 'wx', mode })
    },
    unlink(path) {
      unlinkSync(path)
    },
    rmdir(path) {
      rmdirSync(path)
    },
  }
  const fsImpl = {}
  for (const name of Object.keys(real)) {
    fsImpl[name] = (...args) => {
      calls.push({ op: name, args })
      const count = calls.filter((item) => item.op === name).length
      if (typeof hooks[name] === 'function') return hooks[name]({ args, real, count, calls })
      return real[name](...args)
    }
  }
  return { calls, fsImpl }
}

function makeCanaryFacts() {
  const facts = {
    caseSpec: {
      id: 'case-safe',
      group: 'A',
      gate: 'natural-missing-args',
      timeoutMs: 120000,
      approvalWaitMs: 5000,
      rawSecret: CANARY.CASE_INPUT,
      turns: [
        {
          input: CANARY.CASE_INPUT,
          actions: [{ on: 'pendingInput', values: { password: CANARY.ACTION_VALUE, pinCode: CANARY.ACTION_PIN } }],
        },
      ],
      expect: { replyMustContain: [CANARY.EXPECT] },
    },
    entries: [
      { kind: 'user_input', text: CANARY.ENTRY_USER_TEXT, arguments: CANARY.ENTRY_USER_ARG },
      {
        kind: 'assistant_message',
        text: CANARY.ENTRY_REPLY,
        privateState: { token: CANARY.RESULT_PRIVATE },
        toolCalls: [{ name: 'device.list', toolName: 'device.list', toolKind: 'business.query', arguments: { token: CANARY.TOOL_ARG } }],
      },
      {
        kind: 'tool_result',
        status: 'failed',
        isError: true,
        truncated: false,
        code: 'PERMISSION_DENIED',
        text: CANARY.RESULT_TEXT,
        arguments: CANARY.TOOL_ARG,
      },
      { kind: 'thinking', type: 'thinking', text: CANARY.HIDDEN_ENTRY },
    ],
    turns: [
      {
        index: 0,
        input: CANARY.TURN_INPUT,
        reply: CANARY.TURN_REPLY,
        statuses: ['failed'],
        elapsedMs: 12,
        waitedMs: 3,
        runIds: ['run_123'],
        tools: ['device.list'],
        entries: [{ kind: 'user_input', text: CANARY.ENTRY_USER_TEXT }],
        approvals: [
          {
            waitId: 'wait_1',
            operationId: 'op_1',
            decision: 'approve',
            status: 201,
            bodyHead: CANARY.APPROVAL_BODY,
            error: CANARY.APPROVAL_ERROR,
            accessToken: CANARY.APPROVAL_TOKEN,
            toolKind: 'business.command',
            riskLevel: 'R2',
          },
        ],
        inputs: [],
        error: `boom ${CANARY.TURN_ERROR}`,
        actionError: `action ${CANARY.TURN_ACTION_ERROR}`,
        extraRaw: CANARY.CASE_INPUT,
      },
    ],
    approvals: [
      {
        waitId: 'wait_3',
        operationId: 'op_3',
        decision: 'approve',
        status: 201,
        bodyHead: CANARY.APPROVAL_BODY,
        error: CANARY.APPROVAL_ERROR,
        accessToken: CANARY.APPROVAL_TOKEN,
        toolKind: 'business.command',
        riskLevel: 'R2',
      },
    ],
    inputs: [
      {
        waitId: 'wait_4',
        operationId: 'op_4',
        inputVersion: 1,
        status: 200,
        submitted: true,
        replayed: false,
        bodyHead: CANARY.INPUT_BODY,
        values: { password: CANARY.INPUT_VALUES, pin: CANARY.ACTION_PIN },
        idempotencyKey: CANARY.INPUT_IDEM,
        error: CANARY.INPUT_ERROR,
      },
    ],
    stub: {
      counters: {
        hits: { [`GET /device?token=${CANARY.STUB_HIT_KEY}`]: 2 },
        exhausts: 0,
        supportHits: 0,
        misses: [{ method: 'GET', path: `/missing?password=${CANARY.STUB_MISS}` }],
        invalidRequests: [{ method: 'POST', path: `/bad?otp=${CANARY.STUB_INVALID}`, reason: CANARY.STUB_REASON }],
      },
      hits: [{ method: 'GET', path: `/device?secret=${CANARY.STUB_HIT_PATH}`, status: 200, outcome: 'ok' }],
    },
    serverLog: [
      'INFO boot',
      `Authorization: Bearer ${CANARY.SERVER_BEARER}`,
      `password=${CANARY.SERVER_PASSWORD}`,
      `pinCode=${CANARY.SERVER_PIN}`,
      `otp=${CANARY.SERVER_OTP}`,
      `accessToken=${CANARY.SERVER_ACCESS}`,
      `thinkingSignature=${CANARY.SERVER_THINK_SIG}`,
      `encrypted_content=${CANARY.SERVER_ENC}`,
      `upstream echoed ${CANARY.ENV_SECRET}`,
      `Chinese 口令：${CANARY.CHINESE_TOKEN}`,
      `secret=${CANARY.SERVER_EXPLICIT}`,
      `jwt ${CANARY.SERVER_JWT}`,
      `phone=${CANARY.SERVER_PHONE} id=${CANARY.SERVER_ID} sk=${CANARY.SERVER_SK}`,
    ].join('\n'),
  }
  return { facts, canaries: Object.values(CANARY), secrets: [CANARY.ENV_SECRET, CANARY.SERVER_EXPLICIT] }
}

function parsedDump(caseDir, fileName) {
  return JSON.parse(readFileSync(join(caseDir, fileName), 'utf8'))
}

function assertNoSecretFragments(haystack, secret, minLength = 4) {
  assert.equal(haystack.includes(secret), false, 'full secret leaked')
  const chars = Array.from(secret)
  for (let length = minLength; length < chars.length; length += 1) {
    assert.equal(haystack.includes(chars.slice(0, length).join('')), false, `secret prefix ${length} leaked`)
    assert.equal(haystack.includes(chars.slice(-length).join('')), false, `secret suffix ${length} leaked`)
  }
}

test('R1/R9.1 default and non-exact switches do not write, probe fs, or alter the failed result', (t) => {
  const sandbox = makeSandbox(t)
  const { facts } = makeCanaryFacts()
  const failedResult = { passed: false, failures: [{ key: 'assert', reason: 'expected failure' }], statuses: ['failed'] }
  const before = JSON.stringify(failedResult)
  const values = [undefined, '', '0', 'false', 'true', 'yes', ' 1', 'unknown']
  for (const value of values) {
    const spy = makeSpyFs()
    const env = value === undefined ? {} : { [LEGACY_FAILURE_DUMP_ENV]: value }
    const gate = isLegacyFailureDumpEnabled({ env, argvFlag: false })
    const writer = createLegacyFailureWriterForTest({ sandboxRoot: sandbox, gate, fsImpl: spy.fsImpl })
    assert.deepEqual(writer.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: 'default_disabled' })
    assert.equal(spy.calls.length, 0)
  }
  assert.equal(existsSync(safeRoot(sandbox)), false)
  assert.deepEqual(readdirSync(sandbox), [])
  assert.equal(JSON.stringify(failedResult), before)
  assert.equal(Object.prototype.hasOwnProperty.call(failedResult, 'evidenceDir'), false)
  const missingGateCases = [
    { options: { repoRoot: sandbox, env: { [LEGACY_FAILURE_DUMP_ENV]: '1' }, argvFlag: true }, code: 'default_disabled' },
    { options: { repoRoot: sandbox, gate: isLegacyFailureDumpEnabled({ env: { CI: 'true', [LEGACY_FAILURE_DUMP_ENV]: '1' } }) }, code: 'disabled_ci' },
    { options: { repoRoot: sandbox, gate: isLegacyFailureDumpEnabled({ env: { [LEGACY_FAILURE_DUMP_ENV]: 'false' } }) }, code: 'default_disabled' },
    { options: { sandboxRoot: sandbox }, code: 'default_disabled' },
  ]
  for (const item of missingGateCases) {
    const spy = makeSpyFs()
    const writer =
      item.options.sandboxRoot === undefined
        ? createLegacyFailureWriter({ ...item.options, fsImpl: spy.fsImpl })
        : createLegacyFailureWriterForTest({ ...item.options, fsImpl: spy.fsImpl })
    assert.deepEqual(writer.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: item.code })
    assert.equal(spy.calls.length, 0)
  }
})

test('R1/R9.1 CI and vendor environments hard-disable even with env=1 and boolean flag', (t) => {
  const sandbox = makeSandbox(t)
  const { facts } = makeCanaryFacts()
  const environments = [
    { CI: 'true' },
    { CI: '1' },
    { GITHUB_ACTIONS: 'true' },
    { GITLAB_CI: 'true' },
    { TF_BUILD: 'True' },
    { BUILDKITE: '1' },
    { JENKINS_URL: 'https://jenkins.invalid/' },
    { TEAMCITY_VERSION: '2025.1' },
  ]
  for (const ciEnv of environments) {
    const spy = makeSpyFs()
    const gate = isLegacyFailureDumpEnabled({ env: { ...ciEnv, [LEGACY_FAILURE_DUMP_ENV]: '1' }, argvFlag: true, isCI: false })
    assert.deepEqual(gate, { enabled: false, reason: 'disabled_ci' })
    const writer = createLegacyFailureWriterForTest({
      sandboxRoot: sandbox,
      gate,
      fsImpl: spy.fsImpl,
    })
    assert.deepEqual(writer.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: 'disabled_ci' })
    assert.equal(spy.calls.length, 0)
  }
  const productionSpy = makeSpyFs()
  const productionGate = isLegacyFailureDumpEnabled({ env: { [LEGACY_FAILURE_DUMP_ENV]: '1', CI: 'true' }, argvFlag: true, isCI: false })
  assert.equal(productionGate.reason, 'disabled_ci')
  const production = createLegacyFailureWriter({
    repoRoot: sandbox,
    gate: productionGate,
    fsImpl: productionSpy.fsImpl,
  })
  assert.deepEqual(production.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: 'disabled_ci' })
  assert.equal(productionSpy.calls.length, 0)
  assert.equal(existsSync(safeRoot(sandbox)), false)
})

test('R3 production entry uses only repoRoot/.local/task/evals/failures and ignores unrelated sandboxRoot/cwd options', (t) => {
  const sandbox = makeSandbox(t)
  const ignoredSandbox = join(sandbox, 'ignored-sandbox')
  mkdirSync(ignoredSandbox)
  const writer = createLegacyFailureWriter({
    repoRoot: sandbox,
    sandboxRoot: ignoredSandbox,
    gate: localGate(),
  })
  const nestedOnly = {
    turns: [
      {
        index: 0,
        runIds: ['run_nested'],
        approvals: [{ waitId: 'wait_nested', operationId: 'op_nested', decision: 'reject', status: 201, bodyHead: CANARY.APPROVAL_BODY }],
        inputs: [
          {
            waitId: 'wait_input',
            operationId: 'op_input',
            inputVersion: 1,
            status: 201,
            values: { password: CANARY.INPUT_VALUES },
            idempotencyKey: CANARY.INPUT_IDEM,
          },
        ],
      },
    ],
    serverLog: '',
  }
  const outcome = writer.capture({ sha: SHA, caseId: 'production-case', facts: nestedOnly })
  assert.equal(outcome.written, true)
  const caseDir = join(safeRoot(sandbox), ...outcome.relativeDir.split('/'))
  assert.equal(existsSync(caseDir), true)
  assert.deepEqual(readdirSync(ignoredSandbox), [])
  const approvals = parsedDump(caseDir, 'approvals.json')
  const inputs = parsedDump(caseDir, 'inputs.json')
  assert.equal(approvals.approvals.length, 1)
  assert.equal(approvals.approvals[0].decision, 'reject')
  assert.equal(approvals.approvals[0].hasBody, true)
  assert.equal(inputs.inputs.length, 1)
  assert.equal(inputs.inputs[0].hasValues, true)
  assert.equal(inputs.inputs[0].hasIdempotencyKey, true)
  const text = readdirSync(caseDir)
    .map((file) => readFileSync(join(caseDir, file), 'utf8'))
    .join('\n')
  assert.equal(text.includes(CANARY.APPROVAL_BODY), false)
  assert.equal(text.includes(CANARY.INPUT_VALUES), false)
  assert.equal(text.includes(CANARY.INPUT_IDEM), false)
})

test('R6/R9.2 explicit local switch writes only seven allowlisted sanitized files and no raw canary', (t) => {
  const sandbox = makeSandbox(t)
  const { facts, canaries, secrets } = makeCanaryFacts()
  const spy = makeSpyFs()
  const writer = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox,
    gate: localGate(),
    secrets,
    fsImpl: spy.fsImpl,
  })
  const failedResult = { passed: false, failures: [{ key: 'assert', reason: 'expected failure' }] }
  const before = JSON.stringify(failedResult)
  const outcome = writer.capture({ sha: SHA, caseId: 'case-safe', facts })
  assert.equal(outcome.written, true)
  assert.equal(outcome.files.length, 7)
  assert.deepEqual(outcome.files, FAILURE_DUMP_FILES)
  assert.equal(MAX_FAILURE_DUMP_FILES, 7)
  assert.match(outcome.relativeDir, new RegExp(`^${SHA}/case-safe-[0-9a-f]{16}$`))
  assert.equal(JSON.stringify(failedResult), before)
  const writeCalls = spy.calls.filter((call) => call.op === 'writeFileExclusive')
  assert.equal(writeCalls.length, 7)
  for (const call of writeCalls) assert.equal(call.args[2], 0o600)

  const caseDir = join(safeRoot(sandbox), ...outcome.relativeDir.split('/'))
  assert.deepEqual(readdirSync(caseDir).sort(), [...FAILURE_DUMP_FILES].sort())
  const allText = []
  for (const fileName of FAILURE_DUMP_FILES) {
    const full = join(caseDir, fileName)
    if (process.platform !== 'win32') assert.equal(statSync(full).mode & 0o777, 0o600, fileName)
    allText.push(readFileSync(full, 'utf8'))
  }
  const combined = allText.join('\n')
  for (const canary of canaries) assert.equal(combined.includes(canary), false, canary)
  assert.equal(combined.includes('CANARY'), false)
  const meta = parsedDump(caseDir, 'meta.json')
  const entries = parsedDump(caseDir, 'entries.json')
  const turns = parsedDump(caseDir, 'turns.json')
  const stats = parsedDump(caseDir, 'stats.json')
  const approvals = parsedDump(caseDir, 'approvals.json')
  const inputs = parsedDump(caseDir, 'inputs.json')
  assert.equal(meta.kind, 'legacy-failure-dump')
  assert.equal(meta.redacted, true)
  assert.equal(meta.file, 'meta')
  assert.equal(meta.case.id, 'case-safe')
  assert.equal(meta.case.group, 'A')
  assert.equal(meta.case.turnCount, 1)
  assert.equal(entries.entries.length, 4)
  assert.equal(entries.entries[1].toolCalls[0].toolName, 'device.list')
  assert.equal(entries.entries[2].status, 'failed')
  assert.equal(entries.entries[3].kind, 'other')
  assert.equal(turns.turns[0].error, true)
  assert.deepEqual(turns.turns[0].tools, ['device.list'])
  assert.equal(approvals.approvals[0].decision, 'approve')
  assert.equal(approvals.approvals[0].hasBody, true)
  assert.equal(Object.prototype.hasOwnProperty.call(approvals.approvals[0], 'bodyHead'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(entries.entries[0], 'text'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(turns.turns[0], 'input'), false)
  assert.equal(inputs.inputs[0].hasValues, true)
  assert.equal(inputs.inputs[0].hasIdempotencyKey, true)
  assert.equal(inputs.inputs[0].hasBody, true)
  assert.equal(Object.prototype.hasOwnProperty.call(inputs.inputs[0], 'values'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(inputs.inputs[0], 'idempotencyKey'), false)
  assert.equal(stats.stub.counters.hits.length, 1)
  assert.ok(JSON.stringify(stats.stub).includes(FAILURE_REDACTED))
  assert.ok(inputs.entries === undefined && inputs.inputs.length === 1)
  const serverLog = readFileSync(join(caseDir, 'server.log'), 'utf8')
  assert.ok(serverLog.includes('INFO boot'))
  assert.ok(serverLog.includes(FAILURE_REDACTED))
  assert.ok(serverLog.includes('Chinese'))
})

test('R6 legacy flat stub snapshot shape is projected without raw keys or bodies', (t) => {
  const sandbox = makeSandbox(t)
  const writer = createLegacyFailureWriterForTest({ sandboxRoot: sandbox, gate: localGate() })
  const outcome = writer.capture({
    sha: SHA,
    caseId: 'flat-stub',
    facts: {
      stub: {
        hits: { [`GET /dev?token=${CANARY.STUB_HIT_KEY}`]: 1 },
        exhausts: 2,
        supportHits: 1,
        misses: [{ method: 'GET', path: `/no?password=${CANARY.STUB_MISS}` }],
        invalidRequests: [],
      },
    },
  })
  assert.equal(outcome.written, true)
  const caseDir = join(safeRoot(sandbox), ...outcome.relativeDir.split('/'))
  const stats = parsedDump(caseDir, 'stats.json')
  assert.equal(stats.stub.counters.exhausts, 2)
  assert.equal(stats.stub.counters.supportHits, 1)
  assert.equal(stats.stub.counters.hits.length, 1)
  assert.equal(stats.stub.misses.length, 1)
  const text = JSON.stringify(stats)
  assert.equal(text.includes(CANARY.STUB_HIT_KEY), false)
  assert.equal(text.includes(CANARY.STUB_MISS), false)
  assert.ok(text.includes(FAILURE_REDACTED))
})

test('R7/R9.3 per-file, UTF-8, per-case and cumulative run limits cap/omit/truncate before writing', (t) => {
  const { facts } = makeCanaryFacts()
  const sandbox1 = makeSandbox(t)
  const manyEntries = Array.from({ length: 30 }, (_, index) => ({ kind: 'user_input', text: `entry-${index}`, arguments: { token: `entry-token-${index}` } }))
  const writer1 = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox1,
    gate: localGate(),
    limits: { maxEntries: 4, maxJsonFileBytes: 1800, maxCaseBytes: 100000 },
  })
  const outcome1 = writer1.capture({ sha: SHA, caseId: 'limited-entries', facts: { ...facts, entries: manyEntries } })
  assert.equal(outcome1.written, true)
  assert.ok(outcome1.bytes <= 100000)
  const caseDir1 = join(safeRoot(sandbox1), ...outcome1.relativeDir.split('/'))
  const entries1 = parsedDump(caseDir1, 'entries.json')
  assert.equal(entries1.truncated, true)
  assert.ok(entries1.omitted.includes('entries.json.tail'))
  assert.equal(entries1.entries.length, 4)
  for (const file of outcome1.files) {
    assert.ok(statSync(join(caseDir1, file)).size <= (file === 'server.log' ? DEFAULT_FAILURE_DUMP_LIMITS.maxServerLogBytes : 1800), file)
  }

  const sandbox2 = makeSandbox(t)
  const longLog = `${'日志😀abc'.repeat(200)}${CANARY.SERVER_PASSWORD}tail-marker-尾部`
  const writer2 = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox2,
    gate: localGate(),
    secrets: [CANARY.SERVER_PASSWORD],
    limits: { maxServerLogBytes: 180 },
  })
  const outcome2 = writer2.capture({ sha: SHA, caseId: 'utf8-log', facts: { ...facts, serverLog: longLog } })
  assert.equal(outcome2.written, true)
  const caseDir2 = join(safeRoot(sandbox2), ...outcome2.relativeDir.split('/'))
  const logBuffer = readFileSync(join(caseDir2, 'server.log'))
  assert.ok(logBuffer.length <= 180)
  const logText = logBuffer.toString('utf8')
  assert.ok(logText.includes('[TRUNCATED]'))
  assert.equal(logText.includes('\uFFFD'), false)
  assert.equal(logText.includes(CANARY.SERVER_PASSWORD), false)
  assert.ok(logText.includes('tail-marker'))

  const sandbox3 = makeSandbox(t)
  const writer3 = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox3,
    gate: localGate(),
    limits: { maxJsonFileBytes: 2000, maxServerLogBytes: 1200, maxCaseBytes: 2400 },
  })
  const outcome3 = writer3.capture({ sha: SHA, caseId: 'case-budget', facts: { ...facts, serverLog: 'x'.repeat(4000) } })
  assert.equal(outcome3.written, true)
  assert.ok(outcome3.bytes <= 2400)
  assert.ok(outcome3.files.length < 7)
  assert.ok(outcome3.files.includes('meta.json'))
  assert.ok(outcome3.files.includes('server.log'))
  const caseDir3 = join(safeRoot(sandbox3), ...outcome3.relativeDir.split('/'))
  assert.deepEqual(readdirSync(caseDir3).sort(), [...outcome3.files].sort())
  const meta3 = parsedDump(caseDir3, 'meta.json')
  assert.equal(meta3.truncated, true)
  assert.ok(meta3.omitted.some((item) => item.endsWith('.omitted')))
  assert.ok(readdirSync(caseDir3).reduce((sum, file) => sum + statSync(join(caseDir3, file)).size, 0) <= 2400)

  const probeSandbox = makeSandbox(t)
  const probe = createLegacyFailureWriterForTest({ sandboxRoot: probeSandbox, gate: localGate() }).capture({ sha: SHA, caseId: 'budget-probe', facts })
  assert.equal(probe.written, true)
  assert.ok(probe.bytes > 0)
  const sandbox4 = makeSandbox(t)
  const budgetWriter = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox4,
    gate: localGate(),
    limits: { maxRunBytes: probe.bytes + Math.floor(probe.bytes / 2) },
  })
  const first = budgetWriter.capture({ sha: SHA, caseId: 'run-budget', facts })
  assert.equal(first.written, true)
  const second = budgetWriter.capture({ sha: SHA, caseId: 'run-budget', facts })
  assert.deepEqual(second, { written: false, code: 'skipped_total_limit' })
  assert.equal(readdirSync(join(safeRoot(sandbox4), SHA)).length, 1)

  const sandbox5 = makeSandbox(t)
  const dumpLimited = createLegacyFailureWriterForTest({ sandboxRoot: sandbox5, gate: localGate(), limits: { maxDumpsPerRun: 2 } })
  assert.equal(dumpLimited.capture({ sha: SHA, caseId: 'dump-one', facts }).written, true)
  assert.equal(dumpLimited.capture({ sha: SHA, caseId: 'dump-two', facts }).written, true)
  assert.deepEqual(dumpLimited.capture({ sha: SHA, caseId: 'dump-three', facts }), { written: false, code: 'skipped_dump_limit' })
  assert.equal(readdirSync(join(safeRoot(sandbox5), SHA)).length, 2)

  const sandbox6 = makeSandbox(t)
  const impossible = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox6,
    gate: localGate(),
    limits: { maxJsonFileBytes: 80, maxServerLogBytes: 80, maxCaseBytes: 80 },
  })
  assert.deepEqual(impossible.capture({ sha: SHA, caseId: 'too-small', facts }), { written: false, code: 'limit_exceeded' })
  assert.equal(existsSync(safeRoot(sandbox6)), false)
})

test('R6/R9 S1 server.log redacts explicit secrets before tail truncation across ASCII and multibyte boundaries', (t) => {
  const asciiSecret = 'abcdefghijklmnopqrstuvwxyzabcdefghij'
  const asciiSandbox = makeSandbox(t)
  const asciiWriter = createLegacyFailureWriterForTest({
    sandboxRoot: asciiSandbox,
    gate: localGate(),
    secrets: [asciiSecret],
    limits: { maxServerLogBytes: 120 },
  })
  const asciiOutcome = asciiWriter.capture({
    sha: SHA,
    caseId: 'log-boundary-ascii',
    facts: { serverLog: `${'x'.repeat(50)}${asciiSecret}${'y'.repeat(93)}` },
  })
  assert.equal(asciiOutcome.written, true)
  const asciiDir = join(safeRoot(asciiSandbox), ...asciiOutcome.relativeDir.split('/'))
  const asciiBuffer = readFileSync(join(asciiDir, 'server.log'))
  assert.ok(asciiBuffer.length <= 120)
  const asciiLog = asciiBuffer.toString('utf8')
  assertNoSecretFragments(asciiLog, asciiSecret)
  assert.ok(asciiLog.includes(FAILURE_REDACTED))
  assert.ok(asciiLog.includes('[TRUNCATED]'))
  assert.equal(asciiLog.includes('\uFFFD'), false)

  const cnSecret = '边界秘密甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥'
  const cnSandbox = makeSandbox(t)
  const cnWriter = createLegacyFailureWriterForTest({
    sandboxRoot: cnSandbox,
    gate: localGate(),
    secrets: [cnSecret],
    limits: { maxServerLogBytes: 160 },
  })
  const cnOutcome = cnWriter.capture({
    sha: SHA,
    caseId: 'log-boundary-cn',
    facts: { serverLog: `${'日'.repeat(120)}${cnSecret}${'月'.repeat(20)}` },
  })
  assert.equal(cnOutcome.written, true)
  const cnDir = join(safeRoot(cnSandbox), ...cnOutcome.relativeDir.split('/'))
  const cnBuffer = readFileSync(join(cnDir, 'server.log'))
  assert.ok(cnBuffer.length <= 160)
  const cnLog = cnBuffer.toString('utf8')
  assert.equal(cnBuffer.toString('utf8'), cnLog)
  assertNoSecretFragments(cnLog, cnSecret, 2)
  assert.ok(cnLog.includes(FAILURE_REDACTED))
  assert.ok(cnLog.includes('[TRUNCATED]'))
  assert.equal(cnLog.includes('\uFFFD'), false)
})

test('R6/R7/R9 M3 bounded tail window handles huge single-line strings and line arrays without joining/copying all input', (t) => {
  const secret = 'bounded-window-secret-0123456789-lowercase'
  const huge = `${'a'.repeat(1000000)}${secret}${'b'.repeat(100)}`
  const cases = [
    { caseId: 'huge-string', serverLog: huge },
    { caseId: 'huge-array', serverLog: ['HEAD-NOT-KEPT', huge, 'tail-line'] },
  ]
  for (const item of cases) {
    const sandbox = makeSandbox(t)
    const writer = createLegacyFailureWriterForTest({
      sandboxRoot: sandbox,
      gate: localGate(),
      secrets: [secret],
      limits: { maxServerLogBytes: 180 },
    })
    const outcome = writer.capture({ sha: SHA, caseId: item.caseId, facts: { serverLog: item.serverLog } })
    assert.equal(outcome.written, true, item.caseId)
    const dir = join(safeRoot(sandbox), ...outcome.relativeDir.split('/'))
    const buffer = readFileSync(join(dir, 'server.log'))
    assert.ok(buffer.length <= 180, item.caseId)
    const text = buffer.toString('utf8')
    assertNoSecretFragments(text, secret)
    assert.ok(text.includes(FAILURE_REDACTED), item.caseId)
    assert.ok(text.includes('[TRUNCATED]'), item.caseId)
    assert.equal(text.includes('\uFFFD'), false, item.caseId)
    assert.equal(text.includes('HEAD-NOT-KEPT'), false, item.caseId)
  }
})

test('R6/R9 S1 stub path/key are sanitized before maxPathChars trimming and never leak boundary fragments', (t) => {
  const secret = 'q9xv7k2m8p4w6z3t5r1n0yb9h7j2c4f6'
  const sandbox = makeSandbox(t)
  const writer = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox,
    gate: localGate(),
    secrets: [secret],
    limits: { maxPathChars: 256 },
  })
  const outcome = writer.capture({
    sha: SHA,
    caseId: 'stub-boundary',
    facts: {
      stub: {
        counters: {
          hits: {
            [`${'x'.repeat(250)}${secret}`]: 1,
            [`${'k'.repeat(240)}${secret}`]: 2,
          },
          misses: [
            { method: 'GET', path: `/miss/${'m'.repeat(300)}${secret}` },
            { method: 'GET', path: `/m/${'m'.repeat(240)}${secret}` },
          ],
        },
        hits: [{ method: 'GET', path: `/hit/${'h'.repeat(240)}${secret}`, status: 200, outcome: 'ok' }],
      },
    },
  })
  assert.equal(outcome.written, true)
  const dir = join(safeRoot(sandbox), ...outcome.relativeDir.split('/'))
  const rawStats = readFileSync(join(dir, 'stats.json'), 'utf8')
  assertNoSecretFragments(rawStats, secret)
  const stats = JSON.parse(rawStats)
  const first = stats.stub.counters.hits.find((item) => item.key.startsWith('x'))
  const second = stats.stub.counters.hits.find((item) => item.key.startsWith('k'))
  assert.equal(Array.from(first.key).length, 256)
  assert.equal(first.key.includes(FAILURE_REDACTED), false)
  assert.equal(Array.from(second.key).length, 250)
  assert.ok(second.key.includes(FAILURE_REDACTED))
  assert.ok(Array.from(stats.stub.hits[0].path).length <= 256)
  assert.ok(Array.from(stats.stub.misses[0].path).length <= 256)
  assert.ok(stats.stub.hits[0].path.includes(FAILURE_REDACTED))
  assert.equal(stats.stub.misses[0].path.includes(FAILURE_REDACTED), false)
  assert.ok(stats.stub.misses[1].path.includes(FAILURE_REDACTED))
  assert.equal(stats.truncated, true)
  assert.ok(stats.omitted.includes('stats.json.path_tail'))
})

test('R4/R9.4 sink rejects traversal, absolute, reserved, control and overlong caseIds/shas without fs writes', (t) => {
  const sandbox = makeSandbox(t)
  const canary = writeCanary(sandbox)
  const { facts } = makeCanaryFacts()
  const badCaseIds = [
    '../x',
    '..\\x',
    '/abs',
    'C:\\x',
    '..',
    '.',
    'CON',
    'aux.txt',
    'NUL',
    'COM1',
    'LPT9',
    'a.',
    'a ',
    'a\nb',
    'a\0b',
    '',
    'x'.repeat(65),
    123,
    null,
    {},
    'a/b',
    'a\\b',
    'a:b',
    'a*b',
    'a?b',
    'a"b',
    'a<b',
    'a>b',
    'a|b',
    'COM1.json',
    'con.txt',
    'LPT1.log',
    'a\tb',
    '\u0085',
  ]
  for (const caseId of badCaseIds) {
    const spy = makeSpyFs()
    const writer = createLegacyFailureWriterForTest({ sandboxRoot: sandbox, gate: localGate(), fsImpl: spy.fsImpl })
    assert.deepEqual(writer.capture({ sha: SHA, caseId, facts }), { written: false, code: 'invalid_case_id' }, String(caseId))
    assert.equal(spy.calls.length, 0)
  }
  const dotDotRegression = { facts: { ...facts, caseSpec: { ...facts.caseSpec, id: '..' } } }
  const regressionWriter = createLegacyFailureWriterForTest({ sandboxRoot: sandbox, gate: localGate() })
  assert.deepEqual(regressionWriter.capture({ sha: SHA, caseId: '..', ...dotDotRegression }), { written: false, code: 'invalid_case_id' })
  const badShas = ['', '../x', 'abc', 'ABCDEF1234', 'g123456', 'abc/def', '123456', 123, null, 'a'.repeat(65)]
  for (const sha of badShas) {
    const spy = makeSpyFs()
    const writer = createLegacyFailureWriterForTest({ sandboxRoot: sandbox, gate: localGate(), fsImpl: spy.fsImpl })
    assert.deepEqual(writer.capture({ sha, caseId: 'case-safe', facts }), { written: false, code: 'invalid_sha' }, String(sha))
    assert.equal(spy.calls.length, 0)
  }
  assert.equal(existsSync(safeRoot(sandbox)), false)
  assert.deepEqual(readdirSync(sandbox), [basename(canary.path)])
  expectCanaryUnchanged(canary)
})

function makeDirectoryLink(target, link) {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

test('R5/R9.5 root, ancestor, sha, case and file symlink/junction/realpath attacks are rejected without touching outside canary', (t) => {
  const { facts } = makeCanaryFacts()

  const ancestorSandbox = makeSandbox(t)
  const ancestorOutside = join(ancestorSandbox, 'outside')
  mkdirSync(ancestorOutside)
  const ancestorCanary = writeCanary(ancestorOutside)
  makeDirectoryLink(ancestorOutside, join(ancestorSandbox, '.local'))
  const ancestorWriter = createLegacyFailureWriterForTest({ sandboxRoot: ancestorSandbox, gate: localGate() })
  assert.deepEqual(ancestorWriter.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: 'symlink_rejected' })
  expectCanaryUnchanged(ancestorCanary)
  assert.deepEqual(readdirSync(ancestorOutside), [basename(ancestorCanary.path)])

  const rootSandbox = makeSandbox(t)
  const rootOutside = join(rootSandbox, 'outside')
  mkdirSync(rootOutside)
  const rootCanary = writeCanary(rootOutside)
  mkdirSync(join(rootSandbox, '.local', 'task', 'evals'), { recursive: true })
  makeDirectoryLink(rootOutside, join(rootSandbox, ...FAILURE_DUMP_SEGMENTS))
  const rootWriter = createLegacyFailureWriterForTest({ sandboxRoot: rootSandbox, gate: localGate() })
  assert.deepEqual(rootWriter.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: 'symlink_rejected' })
  expectCanaryUnchanged(rootCanary)

  const shaSandbox = makeSandbox(t)
  const shaOutside = join(shaSandbox, 'outside')
  mkdirSync(shaOutside)
  const shaCanary = writeCanary(shaOutside)
  const shaFailures = safeRoot(shaSandbox)
  mkdirSync(shaFailures, { recursive: true })
  makeDirectoryLink(shaOutside, join(shaFailures, SHA))
  const shaWriter = createLegacyFailureWriterForTest({ sandboxRoot: shaSandbox, gate: localGate() })
  assert.deepEqual(shaWriter.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: 'symlink_rejected' })
  expectCanaryUnchanged(shaCanary)
  assert.deepEqual(readdirSync(shaOutside), [basename(shaCanary.path)])

  const caseSandbox = makeSandbox(t)
  const caseOutside = join(caseSandbox, 'outside')
  mkdirSync(caseOutside)
  const caseCanary = writeCanary(caseOutside)
  const caseSpy = makeSpyFs({
    mkdir({ args, real }) {
      const [path, mode] = args
      if (basename(path).startsWith('case-safe-')) {
        makeDirectoryLink(caseOutside, path)
        return
      }
      return real.mkdir(path, mode)
    },
  })
  const caseWriter = createLegacyFailureWriterForTest({ sandboxRoot: caseSandbox, gate: localGate(), fsImpl: caseSpy.fsImpl })
  const caseOutcome = caseWriter.capture({ sha: SHA, caseId: 'case-safe', facts })
  assert.equal(caseOutcome.written, false)
  assert.ok(caseOutcome.code.startsWith('symlink_rejected'), caseOutcome.code)
  expectCanaryUnchanged(caseCanary)
  assert.deepEqual(readdirSync(caseOutside), [basename(caseCanary.path)])

  const fileSandbox = makeSandbox(t)
  const fileOutside = join(fileSandbox, 'outside')
  mkdirSync(fileOutside)
  const fileCanary = writeCanary(fileOutside)
  const fileSpy = makeSpyFs({
    lstat({ args, real }) {
      if (basename(args[0]) === 'entries.json') {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }
      }
      return real.lstat(...args)
    },
  })
  const fileWriter = createLegacyFailureWriterForTest({ sandboxRoot: fileSandbox, gate: localGate(), fsImpl: fileSpy.fsImpl })
  assert.deepEqual(fileWriter.capture({ sha: SHA, caseId: 'case-safe', facts }), { written: false, code: 'symlink_rejected' })
  expectCanaryUnchanged(fileCanary)
  assert.equal(existsSync(safeRoot(fileSandbox)), false)

  const realpathSandbox = makeSandbox(t)
  const realpathOutside = join(realpathSandbox, 'outside')
  mkdirSync(realpathOutside)
  const realpathCanary = writeCanary(realpathOutside)
  const realpathSpy = makeSpyFs({
    realpath({ args, real }) {
      if (basename(args[0]).startsWith('case-safe-')) return realpathOutside
      return real.realpath(...args)
    },
  })
  const realpathWriter = createLegacyFailureWriterForTest({ sandboxRoot: realpathSandbox, gate: localGate(), fsImpl: realpathSpy.fsImpl })
  const realpathOutcome = realpathWriter.capture({ sha: SHA, caseId: 'case-safe', facts })
  assert.equal(realpathOutcome.written, false)
  assert.ok(realpathOutcome.code.startsWith('containment_failed'), realpathOutcome.code)
  expectCanaryUnchanged(realpathCanary)
})

test('R8/R9.6 write failures at later files or after partial write never throw, clean only this call and preserve result', async (t) => {
  const { facts } = makeCanaryFacts()
  const failedResult = { passed: false, failures: [{ key: 'assert', reason: 'intended' }], exitCode: 1 }
  const before = JSON.stringify(failedResult)
  for (const options of [
    { errorCode: 'ENOSPC', failAt: 2, writeFirst: false },
    { errorCode: 'EILSEQ', failAt: 4, writeFirst: true },
    { errorCode: 'EACCES', failAt: 7, writeFirst: true },
  ]) {
    const sandbox = makeSandbox(t)
    const canary = writeCanary(sandbox)
    const spy = makeSpyFs({
      writeFileExclusive({ args, real, count }) {
        if (count === options.failAt) {
          if (options.writeFirst) real.writeFileExclusive(...args)
          throw Object.assign(new Error('injected write failure'), { code: options.errorCode })
        }
        return real.writeFileExclusive(...args)
      },
    })
    const writer = createLegacyFailureWriterForTest({ sandboxRoot: sandbox, gate: localGate(), fsImpl: spy.fsImpl })
    let outcome
    assert.doesNotThrow(() => {
      outcome = writer.capture({ sha: SHA, caseId: 'case-atomic', facts })
    })
    assert.deepEqual(outcome, { written: false, code: 'write_failed' }, JSON.stringify(options))
    assert.equal(JSON.stringify(failedResult), before)
    assert.deepEqual(readdirSync(sandbox), [basename(canary.path)])
    assert.equal(existsSync(safeRoot(sandbox)), false)
    expectCanaryUnchanged(canary)
    await Promise.resolve()
  }

  const cleanupSandbox = makeSandbox(t)
  const cleanupCanary = writeCanary(cleanupSandbox)
  const cleanupSpy = makeSpyFs({
    writeFileExclusive({ args, real, count }) {
      if (count === 2) throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' })
      return real.writeFileExclusive(...args)
    },
    rmdir() {
      throw Object.assign(new Error('injected cleanup failure'), { code: 'EACCES' })
    },
  })
  const cleanupWriter = createLegacyFailureWriterForTest({ sandboxRoot: cleanupSandbox, gate: localGate(), fsImpl: cleanupSpy.fsImpl })
  const cleanupOutcome = cleanupWriter.capture({ sha: SHA, caseId: 'case-cleanup', facts })
  assert.equal(cleanupOutcome.written, false)
  assert.equal(cleanupOutcome.code, 'write_failed_cleanup_incomplete')
  const leftoverRegularFiles = []
  const collectFiles = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) collectFiles(full)
      else leftoverRegularFiles.push(full)
    }
  }
  if (existsSync(join(cleanupSandbox, '.local'))) collectFiles(join(cleanupSandbox, '.local'))
  assert.deepEqual(leftoverRegularFiles, [])
  expectCanaryUnchanged(cleanupCanary)
  assert.equal(JSON.stringify(failedResult), before)
})

test('R5/R9.7 same-target captures never overwrite, concurrent writers stay separate, pre-existing files/dirs are untouched', async (t) => {
  const { facts } = makeCanaryFacts()
  const sandbox = makeSandbox(t)
  const suffixes = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb']
  const writer = createLegacyFailureWriterForTest({
    sandboxRoot: sandbox,
    gate: localGate(),
    randomHex: () => suffixes.shift(),
  })
  const first = writer.capture({ sha: SHA, caseId: 'same-case', facts })
  assert.equal(first.written, true)
  const firstDir = join(safeRoot(sandbox), ...first.relativeDir.split('/'))
  const firstMeta = readFileSync(join(firstDir, 'meta.json'), 'utf8')
  const second = writer.capture({ sha: SHA, caseId: 'same-case', facts })
  assert.equal(second.written, true)
  assert.notEqual(second.relativeDir, first.relativeDir)
  assert.equal(readFileSync(join(firstDir, 'meta.json'), 'utf8'), firstMeta)
  assert.equal(readdirSync(join(safeRoot(sandbox), SHA)).length, 2)

  const concurrentSandbox = makeSandbox(t)
  const writerA = createLegacyFailureWriterForTest({ sandboxRoot: concurrentSandbox, gate: localGate(), randomHex: () => '1111111111111111' })
  const writerB = createLegacyFailureWriterForTest({ sandboxRoot: concurrentSandbox, gate: localGate(), randomHex: () => '2222222222222222' })
  const [resultA, resultB] = await Promise.all([
    Promise.resolve().then(() => writerA.capture({ sha: SHA, caseId: 'concurrent', facts })),
    Promise.resolve().then(() => writerB.capture({ sha: SHA, caseId: 'concurrent', facts })),
  ])
  assert.equal(resultA.written, true)
  assert.equal(resultB.written, true)
  assert.notEqual(resultA.relativeDir, resultB.relativeDir)
  assert.equal(readdirSync(join(safeRoot(concurrentSandbox), SHA)).length, 2)
  for (const result of [resultA, resultB]) {
    const dir = join(safeRoot(concurrentSandbox), ...result.relativeDir.split('/'))
    assert.deepEqual(readdirSync(dir).sort(), [...FAILURE_DUMP_FILES].sort())
  }

  const collisionSandbox = makeSandbox(t)
  const collisionRoot = join(safeRoot(collisionSandbox), SHA)
  mkdirSync(collisionRoot, { recursive: true })
  const existing = join(collisionRoot, 'same-case-cccccccccccccccc')
  writeFileSync(existing, 'EXISTING-SENTINEL', 'utf8')
  const collisionWriter = createLegacyFailureWriterForTest({ sandboxRoot: collisionSandbox, gate: localGate(), randomHex: () => 'cccccccccccccccc' })
  assert.deepEqual(collisionWriter.capture({ sha: SHA, caseId: 'same-case', facts }), { written: false, code: 'mkdir_failed' })
  assert.equal(readFileSync(existing, 'utf8'), 'EXISTING-SENTINEL')
  assert.deepEqual(readdirSync(collisionRoot), [basename(existing)])

  const shaFileSandbox = makeSandbox(t)
  const shaFileRoot = safeRoot(shaFileSandbox)
  mkdirSync(shaFileRoot, { recursive: true })
  const shaFile = join(shaFileRoot, SHA)
  writeFileSync(shaFile, 'SHA-IS-A-FILE', 'utf8')
  const shaFileWriter = createLegacyFailureWriterForTest({ sandboxRoot: shaFileSandbox, gate: localGate() })
  assert.deepEqual(shaFileWriter.capture({ sha: SHA, caseId: 'same-case', facts }), { written: false, code: 'not_directory' })
  assert.equal(readFileSync(shaFile, 'utf8'), 'SHA-IS-A-FILE')

  const failuresFileSandbox = makeSandbox(t)
  const evalsDir = join(failuresFileSandbox, '.local', 'task', 'evals')
  mkdirSync(evalsDir, { recursive: true })
  const failuresFile = join(evalsDir, 'failures')
  writeFileSync(failuresFile, 'FAILURES-IS-A-FILE', 'utf8')
  const failuresFileWriter = createLegacyFailureWriterForTest({ sandboxRoot: failuresFileSandbox, gate: localGate() })
  assert.deepEqual(failuresFileWriter.capture({ sha: SHA, caseId: 'same-case', facts }), { written: false, code: 'not_directory' })
  assert.equal(readFileSync(failuresFile, 'utf8'), 'FAILURES-IS-A-FILE')
  assert.deepEqual(readdirSync(evalsDir), ['failures'])
})
