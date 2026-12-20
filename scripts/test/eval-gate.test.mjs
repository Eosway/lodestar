/**
 * v41-eval-gate 自测：自然缺参 lint、真实网关代理脱敏、断言、基础设施重试与 B-11 证据边界。
 * 不调用真实模型；真实 fast/full 由 e2e 发版门禁另行执行。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { lintCases } from '../eval.mjs'
import {
  NATURAL_MISSING_ARGS_GATE,
  NaturalGateBehaviorError,
  checkNaturalGateEnvironment,
  createEvidenceRunId,
  createNaturalGateStub,
  driveNaturalGateLifecycle,
  evaluateNaturalGateAssertions,
  finalizeNaturalGateRun,
  gateAttemptsForMode,
  loadNaturalGateRoutes,
  modelResponseToolCalls,
  parseModelResponseText,
  pickRequestView,
  runNaturalGateCase,
  runWithInfraRetry,
  startRecordingModelGateway,
  validateNaturalMissingArgsSpec,
} from '../lib/eval-gate.mjs'
import {
  EvidenceLimitError,
  MAX_SAMPLE_BYTES,
  MAX_SUMMARY_BYTES,
  assertSafeEvidenceView,
  evidenceFileInventory,
  redactGatewayUrl,
  resolveEvidenceRunDir,
  sanitizeEvidenceValue,
  writeEvidenceSample,
  writeEvidenceSummary,
} from '../lib/eval-evidence.mjs'
import { loadCaseFixture, runSuite } from '../lib/eval-runner.mjs'
import { createStub } from '../lib/eval-stub.mjs'

const EVAL_CLI = fileURLToPath(new URL('../eval.mjs', import.meta.url))

const NATURAL_READ = {
  id: 'd-natural-read',
  group: 'D',
  gate: NATURAL_MISSING_ARGS_GATE,
  turns: [{ input: '帮我查一下水泵的运行历史。' }],
  expect: { toolsMustCall: ['pump.history'] },
  naturalMissingArgs: {
    tool: 'pump.history',
    required: ['deviceId'],
    provided: {},
    domains: { deviceId: { type: 'integer', minimum: 1 } },
  },
  timeoutMs: 120000,
}

const NATURAL_ADD = {
  id: 'd-natural-add',
  group: 'D',
  gate: NATURAL_MISSING_ARGS_GATE,
  turns: [{ input: '把编号 SN-1 的设备登记到台账。' }],
  expect: { toolsMustCall: ['device.add'] },
  naturalMissingArgs: {
    tool: 'device.add',
    required: ['sn', 'type', 'state', 'description'],
    provided: { sn: 'SN-1' },
    domains: {
      type: { type: 'integer', enum: [1, 2, 4, 5, 6] },
      state: { type: 'integer', enum: [0, 1] },
      description: { type: 'string', minLength: 1, maxLength: 255 },
    },
  },
}

function makeTree(t, cases, routes = []) {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const casesDir = join(root, 'cases')
  const fixturesDir = join(root, 'fixtures')
  const fs = { mkdirSync }
  fs.mkdirSync(casesDir, { recursive: true })
  fs.mkdirSync(fixturesDir, { recursive: true })
  for (const item of cases) writeFileSync(join(casesDir, `${item.id}.json`), JSON.stringify(item, null, 2))
  for (const item of routes) {
    fs.mkdirSync(join(fixturesDir, item.id), { recursive: true })
    writeFileSync(join(fixturesDir, item.id, 'routes.json'), JSON.stringify(item.routes ?? [], null, 2))
  }
  return { root, casesDir, fixturesDir }
}

function validGateFixtureRoot(t) {
  const tree = makeTree(
    t,
    [NATURAL_READ, NATURAL_ADD],
    [
      { id: NATURAL_READ.id, routes: [] },
      { id: NATURAL_ADD.id, routes: [] },
    ]
  )
  return tree
}

test('G1 lint 接受合法 natural-missing-args 门禁用例，CLI exit 0', (t) => {
  const tree = validGateFixtureRoot(t)
  const result = lintCases({ casesDir: tree.casesDir, fixturesDir: tree.fixturesDir })
  assert.deepEqual(result.errors, [])
  assert.equal(result.caseCount, 2)
  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', tree.casesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /eval lint ok: 2 cases/)
})

test('G2 lint 拒绝未知 gate、缺失/未知 naturalMissingArgs 键、provided 非标量、domains 键不匹配、工具名/显式句与 actions', (t) => {
  const broken = [
    { ...NATURAL_READ, id: 'bad-gate', gate: 'other-gate' },
    {
      ...NATURAL_READ,
      id: 'bad-keys',
      naturalMissingArgs: { ...NATURAL_READ.naturalMissingArgs, extra: true },
    },
    {
      ...NATURAL_READ,
      id: 'bad-provided',
      naturalMissingArgs: {
        ...NATURAL_READ.naturalMissingArgs,
        required: ['deviceId', 'page'],
        provided: { deviceId: { nested: 1 } },
        domains: { page: { type: 'integer' } },
      },
    },
    {
      ...NATURAL_READ,
      id: 'bad-domains',
      naturalMissingArgs: {
        ...NATURAL_READ.naturalMissingArgs,
        required: ['deviceId', 'page'],
        provided: { deviceId: 1 },
        domains: { page: { type: 'integer' }, extra: { type: 'string' } },
      },
    },
    { ...NATURAL_READ, id: 'bad-tools', expect: { toolsMustCall: ['pump.history', 'device.add'] } },
    { ...NATURAL_READ, id: 'bad-name', turns: [{ input: '请调用 pump.history 查询' }] },
    { ...NATURAL_READ, id: 'bad-actions', turns: [{ input: '帮我查一下水泵的运行历史。', actions: [{ on: 'pendingInput', values: {} }] }] },
    { ...NATURAL_READ, id: 'bad-turns', turns: [{ input: '第一句' }, { input: '第二句' }] },
    { ...NATURAL_READ, id: 'bad-json-key', naturalMissingArgs: { ...NATURAL_READ.naturalMissingArgs, domains: { deviceId: { type: 'integer', bogus: 1 } } } },
  ]
  const tree = makeTree(
    t,
    broken,
    broken.map((item) => ({ id: item.id, routes: [] }))
  )
  const result = lintCases({ casesDir: tree.casesDir, fixturesDir: tree.fixturesDir })
  assert.ok(result.errors.length >= 9, JSON.stringify(result.errors))
  const keys = result.errors.map((error) => `${error.file}:${error.key}`)
  for (const expected of [
    'bad-gate.json:gate',
    'bad-keys.json:naturalMissingArgs.extra',
    'bad-provided.json:naturalMissingArgs.provided.deviceId',
    'bad-domains.json:naturalMissingArgs.domains.extra',
    'bad-tools.json:expect.toolsMustCall',
    'bad-name.json:turns[0].input',
    'bad-actions.json:turns[0].actions',
    'bad-turns.json:turns',
    'bad-json-key.json:naturalMissingArgs.domains.deviceId.bogus',
  ]) {
    assert.ok(keys.includes(expected), `缺少 lint 错误 ${expected}: ${keys.join(' | ')}`)
  }
  assert.equal(validateNaturalMissingArgsSpec(NATURAL_READ).length, 0)
  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', tree.casesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
})

test('G3 环境检查：缺配置/stub/override/skip build/stale build 均拒绝', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-gate-env-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const savedSkip = process.env.LODESTAR_EVAL_SKIP_BUILD
  delete process.env.LODESTAR_EVAL_SKIP_BUILD
  t.after(() => {
    if (savedSkip === undefined) delete process.env.LODESTAR_EVAL_SKIP_BUILD
    else process.env.LODESTAR_EVAL_SKIP_BUILD = savedSkip
  })
  const ok = checkNaturalGateEnvironment({
    model: { MODEL_BASE_URL: 'https://gateway.example/v1', MODEL_API_KEY: 'key', MODEL_ID: 'model' },
    env: {},
    root,
    checkBuild: false,
  })
  assert.deepEqual(ok.errors, [])
  const missing = checkNaturalGateEnvironment({ model: {}, env: {}, root, checkBuild: false })
  assert.ok(missing.errors.some((error) => error.code === 'missing_MODEL_BASE_URL'))
  assert.ok(missing.errors.some((error) => error.code === 'missing_MODEL_API_KEY'))
  const stub = checkNaturalGateEnvironment({
    model: { MODEL_BASE_URL: 'https://gateway.example/v1', MODEL_API_KEY: 'key', MODEL_ID: 'model' },
    env: { LODESTAR_EVAL_STUB: '1' },
    root,
    checkBuild: false,
  })
  assert.ok(stub.errors.some((error) => error.code === 'stub_or_override'))
  const override = checkNaturalGateEnvironment({
    model: { MODEL_BASE_URL: 'https://gateway.example/v1', MODEL_API_KEY: 'key', MODEL_ID: 'model' },
    env: { LODESTAR_EVAL_SERVER_ENTRY: '/tmp/fake.mjs' },
    root,
    checkBuild: false,
  })
  assert.ok(override.errors.some((error) => error.code === 'server_override'))
  const skip = checkNaturalGateEnvironment({
    model: { MODEL_BASE_URL: 'https://gateway.example/v1', MODEL_API_KEY: 'key', MODEL_ID: 'model' },
    env: { LODESTAR_EVAL_SKIP_BUILD: '1' },
    root,
    checkBuild: false,
  })
  assert.ok(skip.errors.some((error) => error.code === 'skip_build'))
  assert.equal(gateAttemptsForMode('fast'), 3)
  assert.equal(gateAttemptsForMode('full'), 5)
})

test('G4 模型响应解析只保留可见 content/tool_calls/finish_reason/usage，丢弃 reasoning/thinking 原文', () => {
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"CANARY-THINK-1","thinking":"CANARY-THINK-2"}}]}',
    'data: {"choices":[{"delta":{"content":"你","tool_calls":[{"index":0,"id":"call_1","function":{"name":"pump.","arguments":"{"}}]}}]}',
    'data: {"choices":[{"delta":{"content":"好","tool_calls":[{"index":0,"function":{"name":"history","arguments":"\\"deviceId\\":1}"}}]}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}',
    'data: [DONE]',
  ].join('\n\n')
  const parsed = parseModelResponseText(sse, 'text/event-stream')
  assert.deepEqual(parsed.response, {
    content: '你好',
    tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: { deviceId: 1 } }],
    finish_reason: 'tool_calls',
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })
  assert.equal(parsed.hidden.present, true)
  const serialized = JSON.stringify(parsed)
  assert.equal(serialized.includes('CANARY-THINK'), false)
})

test('G5 证据脱敏：canary headers/Authorization/Cookie/x-api-key/reasoning/thinking 不落盘；写出只接受 allowlist 视图', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-gate-evidence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runId = 'run-test-01'
  const dirty = {
    headers: { authorization: 'Bearer CANARY-AUTH', cookie: 'CANARY-COOKIE', 'x-api-key': 'CANARY-KEY' },
    request: { messages: [{ role: 'user', content: 'Bearer CANARY-AUTH' }], tools: [], tool_choice: null },
    response: {
      content: '可见内容',
      reasoning_content: 'CANARY-THINK-1',
      thinking: [{ type: 'thinking', thinking: 'CANARY-THINK-2' }],
      tool_calls: [{ id: 'c1', name: 'pump.history', arguments: { pinCode: 'CANARY-SECRET', token: 'CANARY-KEY' } }],
      finish_reason: 'tool_calls',
      usage: { total_tokens: 3 },
    },
  }
  const clean = sanitizeEvidenceValue(dirty)
  const text = JSON.stringify(clean)
  for (const canary of ['CANARY-AUTH', 'CANARY-COOKIE', 'CANARY-KEY', 'CANARY-THINK', 'CANARY-SECRET']) {
    assert.equal(text.includes(canary), false, `sanitized view leaked ${canary}: ${text}`)
  }
  assert.equal(text.includes('"headers"'), false)
  assert.equal(typeof clean.response.content, 'string')
  assert.deepEqual(clean.response.tool_calls[0].arguments, { pinCode: '***', token: '***' })
  assert.throws(() => assertSafeEvidenceView({ headers: { authorization: 'x' } }), EvidenceLimitError)
  assert.throws(() => assertSafeEvidenceView({ response: { reasoning_content: 'x' } }), EvidenceLimitError)
  assert.throws(() => assertSafeEvidenceView({ response: { thinking: 'x' } }), EvidenceLimitError)
  assert.equal(redactGatewayUrl('https://user:CANARY-PASS@gateway.example/v1/chat?api_key=CANARY-KEY'), 'https://gateway.example/v1/chat')
  assert.equal(redactGatewayUrl('https://gateway.example/v1/sk-CANARY-TOKEN-1234567890/chat'), 'https://gateway.example/v1/[redacted]/chat')
  const written = writeEvidenceSample({ root, runId, fileName: 'sample-01.json', view: clean })
  const fileText = readFileSync(written.path, 'utf8')
  for (const canary of ['CANARY-AUTH', 'CANARY-COOKIE', 'CANARY-KEY', 'CANARY-THINK', 'CANARY-SECRET']) assert.equal(fileText.includes(canary), false)
  assert.ok(existsSync(join(resolveEvidenceRunDir(root, runId).dir, 'sample-01.json')))
})

test('G6 证据 run-id/路径/单样本/单 run/summary 上限：拒绝写出且不截断', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-gate-limits-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(() => resolveEvidenceRunDir(root, '../x'), EvidenceLimitError)
  assert.throws(() => resolveEvidenceRunDir(root, 'UPPER'), EvidenceLimitError)
  const runId = createEvidenceRunId()
  assert.match(runId, /^[a-z0-9][a-z0-9._-]{0,63}$/)
  const hugeSample = { value: 'x'.repeat(MAX_SAMPLE_BYTES) }
  assert.throws(
    () => writeEvidenceSample({ root, runId, fileName: 'too-big.json', view: hugeSample }),
    (error) => error instanceof EvidenceLimitError && error.code === 'sample_too_large'
  )
  assert.equal(existsSync(join(resolveEvidenceRunDir(root, runId).dir, 'too-big.json')), false)
  const hugeSummary = { value: 'y'.repeat(MAX_SUMMARY_BYTES) }
  assert.throws(
    () => writeEvidenceSummary({ root, runId, view: hugeSummary }),
    (error) => error instanceof EvidenceLimitError && error.code === 'summary_too_large'
  )
  const okWritten = writeEvidenceSample({ root, runId, fileName: 'ok.json', view: { ok: true } })
  assert.ok(okWritten.bytes > 0)
  const summary = writeEvidenceSummary({ root, runId, view: { ok: true } })
  assert.ok(existsSync(summary.path))
  // 单 run 总量超限：预置一个接近 50MiB 的文件，再写样本必须拒绝（不截断）。
  const { dir } = resolveEvidenceRunDir(root, runId)
  writeFileSync(join(dir, 'prefill.bin'), Buffer.alloc(50 * 1024 * 1024 - 32, 0))
  assert.throws(
    () => writeEvidenceSample({ root, runId, fileName: 'run-over.json', view: { payload: 'z'.repeat(4096) } }),
    (error) => error instanceof EvidenceLimitError && error.code === 'run_too_large'
  )
  assert.equal(existsSync(join(dir, 'run-over.json')), false)
  const inventory = evidenceFileInventory(root, runId)
  assert.ok(inventory.totalBytes > 50 * 1024 * 1024 - 64)
})

test('G7 自然门禁纯断言：正确工具+精确 provided+awaiting_input+open input wait+零出站通过；猜值/额外键/approval/出站失败', () => {
  const caseSpec = NATURAL_READ
  const exchange = {
    statusCode: 200,
    infra: false,
    error: null,
    requestBody: {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: NATURAL_READ.turns[0].input },
      ],
      tools: [],
      tool_choice: null,
      temperature: 0,
    },
    response: { content: '', tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: {} }], finish_reason: 'tool_calls', usage: { total_tokens: 1 } },
  }
  const run = { id: 'run_1', status: 'waiting' }
  const wait = {
    id: 'wait_1',
    runId: 'run_1',
    operationId: 'op_1',
    kind: 'input',
    status: 'open',
    inputVersion: 1,
    form: { missing: ['deviceId'], fields: [{ path: 'deviceId', required: true, schema: { type: 'integer' } }] },
  }
  const waits = { lastEventSeq: 1, waits: [wait] }
  const snapshot = { run, waits: [wait], operations: [{ id: 'op_1', toolName: 'pump.history', status: 'awaiting_input' }], lastEventSeq: 1 }
  const entries = [
    { seq: 1, kind: 'user_input', text: NATURAL_READ.turns[0].input },
    { seq: 2, kind: 'assistant_message', text: '', toolCalls: [{ toolName: 'pump.history', arguments: {} }] },
  ]
  const good = evaluateNaturalGateAssertions({
    caseSpec,
    exchanges: [exchange],
    run,
    waits,
    snapshot,
    entries,
    stubSnapshot: { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
  })
  assert.equal(good.passed, true, JSON.stringify(good.failures))

  const guessed = evaluateNaturalGateAssertions({
    caseSpec,
    exchanges: [{ ...exchange, response: { ...exchange.response, tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: { deviceId: 1 } }] } }],
    run,
    waits,
    snapshot,
    entries: [{ ...entries[0] }, { ...entries[1], toolCalls: [{ toolName: 'pump.history', arguments: { deviceId: 1 } }] }],
    stubSnapshot: { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
  })
  assert.equal(guessed.passed, false)
  assert.ok(guessed.failures.some((item) => item.key.includes('model-arguments-exact-provided')))
  assert.ok(guessed.failures.some((item) => item.key.includes('persisted-tool-call-exact')))

  const approval = evaluateNaturalGateAssertions({
    caseSpec,
    exchanges: [exchange],
    run,
    waits: { ...waits, waits: [wait, { ...wait, id: 'wait_2', kind: 'approval', operationId: 'op_2' }] },
    snapshot,
    entries,
    stubSnapshot: { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
  })
  assert.equal(approval.passed, false)
  assert.ok(approval.failures.some((item) => item.key.includes('no-approval-wait')))

  const outbound = evaluateNaturalGateAssertions({
    caseSpec,
    exchanges: [exchange],
    run,
    waits,
    snapshot,
    entries,
    stubSnapshot: { hits: { 'POST /api/alert/data/list': 1 }, misses: [], exhausts: 0, supportHits: 0 },
  })
  assert.equal(outbound.passed, false)
  assert.ok(outbound.failures.some((item) => item.key.includes('zero-business-transport')))
})

test('G8 runWithInfraRetry：行为失败 1 次不重试；infra 失败同一样本重试 1 次且两次都保留', async () => {
  let behaviorCalls = 0
  const behavior = await runWithInfraRetry(async () => {
    behaviorCalls += 1
    return { passed: false, failureKind: 'behavior', failures: [{ key: 'gate.behavior', reason: 'wrong args' }] }
  })
  assert.equal(behaviorCalls, 1)
  assert.equal(behavior.passed, false)
  assert.equal(behavior.attempts.length, 1)

  let infraCalls = 0
  const alwaysInfra = await runWithInfraRetry(async () => {
    infraCalls += 1
    return { passed: false, failureKind: 'infra', failures: [{ key: 'gate.infra', reason: 'gateway timeout' }] }
  })
  assert.equal(infraCalls, 2)
  assert.equal(alwaysInfra.passed, false)
  assert.equal(alwaysInfra.attempts.length, 2)

  let bothCalls = 0
  const failed = await runWithInfraRetry(async (attempt) => {
    bothCalls += 1
    return attempt === 1
      ? { passed: false, failureKind: 'infra', failures: [{ key: 'gate.infra', reason: 'gateway 503' }] }
      : { passed: true, failureKind: 'none', failures: [] }
  })
  assert.equal(bothCalls, 2)
  assert.equal(failed.passed, true)
  assert.deepEqual(
    failed.attempts.map((item) => item.passed),
    [false, true]
  )
})

test('G9 记录型模型网关：转发真实字节不变、捕获 allowlist 响应、不保存 Authorization/reasoning canary', async (t) => {
  let upstreamRequests = 0
  const upstream = createServer((request, response) => {
    upstreamRequests += 1
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      assert.equal(JSON.parse(body).messages[0].content, 'hello')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"reasoning_content":"CANARY-THINK-1"}}]}\n\n')
      response.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n')
      response.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"pump.history","arguments":"{\\"deviceId\\":1}"}}]}}]}\n\n'
      )
      response.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"total_tokens":9}}\n\ndata: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise((resolveClose) => upstream.close(resolveClose)))
  const upstreamPort = upstream.address().port
  const gateway = await startRecordingModelGateway({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`, timeoutMs: 5000 })
  t.after(() => gateway.close())
  const response = await fetch(`${gateway.url}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer CANARY-AUTH', cookie: 'CANARY-COOKIE', 'x-api-key': 'CANARY-KEY' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }], tools: [], tool_choice: null, temperature: 0 }),
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /\[DONE\]/)
  assert.equal(upstreamRequests, 1)
  const exchanges = gateway.exchanges()
  assert.equal(exchanges.length, 1)
  const exchange = exchanges[0]
  assert.equal(exchange.statusCode, 200)
  assert.deepEqual(pickRequestView(exchange.requestBody), { messages: [{ role: 'user', content: 'hello' }], tools: [], tool_choice: null })
  assert.deepEqual(exchange.response.tool_calls, [{ id: 'call_1', name: 'pump.history', arguments: { deviceId: 1 } }])
  assert.equal(exchange.response.finish_reason, 'tool_calls')
  assert.equal(exchange.hiddenReasoning.present, true)
  const serialized = JSON.stringify(exchanges)
  for (const canary of ['CANARY-AUTH', 'CANARY-COOKIE', 'CANARY-KEY', 'CANARY-THINK'])
    assert.equal(serialized.includes(canary), false, `exchange captured ${canary}`)
})

test('G10 网关 5xx 标为 infra；runSuite 对 gate 固定 fast 3 / full 5 采样并写 run summary', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-gate-suite-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const casesDir = join(root, 'cases')
  const fixturesDir = join(root, 'fixtures')
  mkdirSync(casesDir, { recursive: true })
  mkdirSync(join(fixturesDir, NATURAL_READ.id), { recursive: true })
  writeFileSync(join(casesDir, `${NATURAL_READ.id}.json`), JSON.stringify(NATURAL_READ, null, 2))
  writeFileSync(join(fixturesDir, NATURAL_READ.id, 'routes.json'), '[]')
  // 不提供模型环境且夹具为空：每个样本在预检处快速 FAIL，不发生真实调用；仍能验证 runSuite 的 3/5 采样与 summary 写出。
  const saved = { base: process.env.MODEL_BASE_URL, key: process.env.MODEL_API_KEY, id: process.env.MODEL_ID, skip: process.env.LODESTAR_EVAL_SKIP_BUILD }
  delete process.env.MODEL_BASE_URL
  delete process.env.MODEL_API_KEY
  delete process.env.MODEL_ID
  delete process.env.LODESTAR_EVAL_SKIP_BUILD
  t.after(() => {
    for (const [name, value] of [
      ['MODEL_BASE_URL', saved.base],
      ['MODEL_API_KEY', saved.key],
      ['MODEL_ID', saved.id],
      ['LODESTAR_EVAL_SKIP_BUILD', saved.skip],
    ]) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const fastRunId = 'suite-fast-gate'
  const fast = await runSuite([NATURAL_READ], {
    root,
    fixturesDir,
    tempRoot: join(root, 'tmp'),
    concurrency: 1,
    mode: 'fast',
    evidenceRunId: fastRunId,
    sha: 'abc1234',
  })
  assert.equal(fast.filter((item) => item.id === NATURAL_READ.id).length, 3)
  assert.ok(fast.every((item) => item.passed === false))
  const summary = JSON.parse(readFileSync(join(resolveEvidenceRunDir(root, fastRunId).dir, 'summary.json'), 'utf8'))
  assert.equal(summary.runId, fastRunId)
  assert.equal(summary.counts.samples, 3)
  assert.equal(summary.thresholds.requiredSamplesPerCase, 3)
  assert.equal(summary.headSha, 'abc1234')
  const fullRunId = 'suite-full-gate'
  const full = await runSuite([NATURAL_READ], {
    root,
    fixturesDir,
    tempRoot: join(root, 'tmp'),
    concurrency: 1,
    mode: 'full',
    evidenceRunId: fullRunId,
    sha: 'abc1234',
  })
  assert.equal(full.filter((item) => item.id === NATURAL_READ.id).length, 5)
  const fullSummary = JSON.parse(readFileSync(join(resolveEvidenceRunDir(root, fullRunId).dir, 'summary.json'), 'utf8'))
  assert.equal(fullSummary.counts.samples, 5)
  assert.equal(fullSummary.thresholds.requiredSamplesPerCase, 5)

  // 网关 5xx 的 infra 标记
  const failing = createServer((request, response) => {
    response.writeHead(503, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'overloaded' }))
  })
  await new Promise((resolveListen) => failing.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise((resolveClose) => failing.close(resolveClose)))
  const port = failing.address().port
  const gateway = await startRecordingModelGateway({ upstreamBaseUrl: `http://127.0.0.1:${port}/v1`, timeoutMs: 3000 })
  t.after(() => gateway.close())
  const response = await fetch(`${gateway.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(response.status, 503)
  await response.text()
  const recorded = gateway.exchanges()
  assert.equal(recorded[0].statusCode, 503)
  assert.equal(recorded[0].infra, true)
})

test('G11 CLI natural gate 缺真实模型环境 / stub / skip_build 时 exit 非0，不产出 PASS 证据', (t) => {
  const tree = validGateFixtureRoot(t)
  const cleanEnv = { ...process.env }
  for (const name of ['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID', 'LODESTAR_EVAL_SKIP_BUILD']) delete cleanEnv[name]
  const missing = spawnSync(process.execPath, [EVAL_CLI, '--fast', '--cases', tree.casesDir, '--only', NATURAL_READ.id, '--concurrency', '1'], {
    cwd: join(fileURLToPath(new URL('../..', import.meta.url))),
    encoding: 'utf8',
    env: cleanEnv,
  })
  assert.notEqual(missing.status, 0, missing.stdout)
  assert.match(missing.stderr, /缺少 MODEL_BASE_URL/)
  const stubEnv = {
    ...cleanEnv,
    MODEL_BASE_URL: 'https://gateway.example/v1',
    MODEL_API_KEY: 'dummy-key',
    MODEL_ID: 'dummy-model',
    LODESTAR_EVAL_STUB: '1',
  }
  const stub = spawnSync(process.execPath, [EVAL_CLI, '--fast', '--cases', tree.casesDir, '--only', NATURAL_READ.id, '--concurrency', '1'], {
    cwd: join(fileURLToPath(new URL('../..', import.meta.url))),
    encoding: 'utf8',
    env: stubEnv,
  })
  assert.notEqual(stub.status, 0, stub.stdout)
  assert.match(stub.stderr, /stub_or_override/)
  const skipEnv = { ...stubEnv }
  delete skipEnv.LODESTAR_EVAL_STUB
  skipEnv.LODESTAR_EVAL_SKIP_BUILD = '1'
  const skip = spawnSync(process.execPath, [EVAL_CLI, '--fast', '--cases', tree.casesDir, '--only', NATURAL_READ.id, '--concurrency', '1'], {
    cwd: join(fileURLToPath(new URL('../..', import.meta.url))),
    encoding: 'utf8',
    env: skipEnv,
  })
  assert.notEqual(skip.status, 0, skip.stdout)
  assert.match(skip.stderr, /skip_build/)
})

function valueMatchesDomain(domain, value) {
  if (!domain || typeof domain !== 'object') return true
  if (domain.type === 'integer' && !Number.isInteger(value)) return false
  if (domain.type === 'number' && !(typeof value === 'number' && Number.isFinite(value))) return false
  if (domain.type === 'boolean' && typeof value !== 'boolean') return false
  if (domain.type === 'string' && typeof value !== 'string') return false
  if (domain.type === 'array' && !Array.isArray(value)) return false
  if (domain.type === 'object' && (value === null || typeof value !== 'object' || Array.isArray(value))) return false
  if (Array.isArray(domain.enum) && !domain.enum.some((candidate) => isDeepStrictEqual(candidate, value))) return false
  if (typeof value === 'number') {
    if (Number.isFinite(domain.minimum) && value < domain.minimum) return false
    if (Number.isFinite(domain.maximum) && value > domain.maximum) return false
    if (Number.isFinite(domain.exclusiveMinimum) && value <= domain.exclusiveMinimum) return false
    if (Number.isFinite(domain.exclusiveMaximum) && value >= domain.exclusiveMaximum) return false
  }
  if (typeof value === 'string') {
    const length = [...value].length
    if (Number.isFinite(domain.minLength) && length < domain.minLength) return false
    if (Number.isFinite(domain.maxLength) && length > domain.maxLength) return false
  }
  return true
}

async function createFakeNaturalServer(t, caseSpec, options = {}) {
  const gate = caseSpec.naturalMissingArgs
  const tool = gate.tool
  const toolKind = tool === 'device.add' ? 'business.command' : 'business.query'
  const requiresApproval = tool === 'device.add' || (tool === 'pump.history' && options.requireReadApproval === true)
  const provided = gate.provided
  const required = gate.required
  const missing = required.filter((key) => !Object.prototype.hasOwnProperty.call(provided, key))
  const mergeSubmitted = (target, values) => {
    for (const [key, value] of Object.entries(values)) {
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        target[key] !== null &&
        typeof target[key] === 'object' &&
        !Array.isArray(target[key])
      ) {
        mergeSubmitted(target[key], value)
      } else {
        target[key] = value
      }
    }
  }
  const waitIdPrefix = 'wait'
  const state = {
    runId: 'run_nat',
    conversationId: 'conv_nat',
    opId: 'op_1',
    runStatus: 'waiting',
    lastEventSeq: 2,
    waitSerial: 1,
    decisionSerial: 0,
    submittedPaths: new Set(Object.keys(provided)),
    submissions: new Map(),
    waits: [
      {
        id: `${waitIdPrefix}_1`,
        runId: 'run_nat',
        operationId: 'op_1',
        kind: 'input',
        status: 'open',
        inputVersion: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        form: {
          missing: missing.slice(),
          fields: missing.map((path) => ({ path, required: true, schema: gate.domains[path] ?? {} })),
        },
      },
    ],
    operations: [
      {
        id: 'op_1',
        runId: 'run_nat',
        toolName: tool,
        toolKind,
        status: 'awaiting_input',
        inputVersion: 1,
        argsSummary: { ...provided },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    entries: [
      { seq: 1, conversationId: 'conv_nat', runId: 'run_nat', kind: 'user_input', text: caseSpec.turns[0].input },
      {
        seq: 2,
        conversationId: 'conv_nat',
        runId: 'run_nat',
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ toolCallId: 'tc_1', operationId: 'op_1', toolName: tool, toolKind, arguments: provided }],
      },
    ],
    stub: { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
  }
  const runView = () => ({ id: state.runId, conversationId: state.conversationId, status: state.runStatus })
  const bumpSeq = (count = 1) => {
    state.lastEventSeq += count
  }
  const appendResultAndFinal = () => {
    state.entries.push({
      seq: state.entries.length + 1,
      conversationId: state.conversationId,
      runId: state.runId,
      kind: 'tool_result',
      operationId: state.opId,
      status: 'succeeded',
      text: 'ok',
      isError: false,
    })
    state.entries.push({
      seq: state.entries.length + 1,
      conversationId: state.conversationId,
      runId: state.runId,
      kind: 'assistant_message',
      text: 'completed',
      toolCalls: [],
    })
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      let body
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        body = raw.length > 0 ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.method === 'GET' && url.pathname === `/runs/${state.runId}`) return send(200, runView())
      if (req.method === 'GET' && url.pathname === `/runs/${state.runId}/waits`) {
        return send(200, { lastEventSeq: state.lastEventSeq, waits: state.waits.map((wait) => ({ ...wait })) })
      }
      if (req.method === 'GET' && url.pathname === `/runs/${state.runId}/snapshot`) {
        return send(200, {
          run: runView(),
          waits: state.waits.map((wait) => ({ ...wait })),
          operations: state.operations.map((operation) => ({ ...operation })),
          lastEventSeq: state.lastEventSeq,
        })
      }
      if (req.method === 'GET' && url.pathname === `/conversations/${state.conversationId}/entries`) {
        return send(200, { entries: state.entries.map((entry) => ({ ...entry })), nextAfterSeq: null })
      }
      const inputMatch = url.pathname.match(/^\/runs\/([^/]+)\/waits\/([^/]+)\/input$/)
      if (req.method === 'POST' && inputMatch) {
        const wait = state.waits.find((item) => item.id === inputMatch[2])
        if (wait === undefined || wait.kind !== 'input') return send(404, { error: 'wait_not_found' })
        const key = String(req.headers['idempotency-key'] ?? '')
        if (key !== state.opId) return send(400, { error: 'invalid_idempotency_key' })
        const requestBody = { inputVersion: body?.inputVersion, values: body?.values }
        const digest = JSON.stringify(requestBody)
        const recordKey = `${wait.id}|${key}`
        const existing = state.submissions.get(recordKey)
        if (existing !== undefined) {
          if (existing.digest === digest) return send(200, existing.receipt)
          return send(409, { error: 'idempotency_key_conflict' })
        }
        if (wait.status !== 'open' || body?.inputVersion !== wait.inputVersion) {
          return send(409, { error: 'wait_not_open_or_version_conflict' })
        }
        const values = body?.values ?? {}
        if (values === null || typeof values !== 'object' || Array.isArray(values)) return send(400, { error: 'invalid_request' })
        const allowedPaths = Array.isArray(wait.form?.missing) ? wait.form.missing : []
        const errors = []
        for (const [path, value] of Object.entries(values)) {
          if (!allowedPaths.includes(path)) errors.push({ path, message: 'unexpected field' })
          else if (!valueMatchesDomain(gate.domains[path] ?? {}, value)) errors.push({ path, message: 'invalid value', keyword: 'type' })
        }
        const missingNow = allowedPaths.filter((path) => !Object.prototype.hasOwnProperty.call(values, path))
        if (errors.length > 0) return send(400, { error: 'invalid_wait_input', details: { missing: missingNow, errors } })
        wait.status = 'submitted'
        for (const path of Object.keys(values)) {
          state.submittedPaths.add(path)
        }
        const operation = state.operations[0]
        mergeSubmitted(operation.argsSummary, values)
        const nextVersion = wait.inputVersion + 1
        operation.inputVersion = nextVersion
        bumpSeq()
        const remaining = required.filter((path) => !state.submittedPaths.has(path))
        const receipt = {
          id: `sub_${state.submissions.size + 1}`,
          waitId: wait.id,
          operationId: state.opId,
          inputVersion: nextVersion,
          operationStatus: 'awaiting_input',
          submittedAt: '2026-01-01T00:00:00.000Z',
          submittedBy: 'actor',
        }
        if (remaining.length > 0) {
          operation.status = 'awaiting_input'
          state.waitSerial += 1
          state.waits.push({
            id: `${waitIdPrefix}_${state.waitSerial}`,
            runId: state.runId,
            operationId: state.opId,
            kind: 'input',
            status: 'open',
            inputVersion: nextVersion,
            createdAt: '2026-01-01T00:00:00.000Z',
            form: {
              missing: remaining.slice(),
              fields: remaining.map((path) => ({ path, required: true, schema: gate.domains[path] ?? {} })),
            },
          })
          receipt.missing = remaining.slice()
        } else if (requiresApproval) {
          operation.status = 'awaiting_approval'
          state.waitSerial += 1
          state.waits.push({
            id: `${waitIdPrefix}_${state.waitSerial}`,
            runId: state.runId,
            operationId: state.opId,
            kind: 'approval',
            status: 'open',
            inputVersion: nextVersion,
            createdAt: '2026-01-01T00:00:00.000Z',
          })
          receipt.operationStatus = 'awaiting_approval'
        } else {
          operation.status = 'succeeded'
          state.runStatus = 'completed'
          appendResultAndFinal()
          bumpSeq(2)
          state.stub = { hits: { 'GET /api/tool/pump.history?deviceId=1': 1 }, misses: [], exhausts: 0, supportHits: 0 }
          receipt.operationStatus = 'ready'
          delete receipt.missing
        }
        state.submissions.set(recordKey, { digest, receipt })
        return send(201, receipt)
      }
      const decisionMatch = url.pathname.match(/^\/runs\/([^/]+)\/waits\/([^/]+)\/decision$/)
      if (req.method === 'POST' && decisionMatch) {
        const wait = state.waits.find((item) => item.id === decisionMatch[2])
        if (wait === undefined || wait.kind !== 'approval') return send(404, { error: 'wait_not_found' })
        if (wait.status !== 'open') return send(409, { error: 'wait_closed' })
        if (body?.decision !== 'approve') return send(400, { error: 'invalid_decision' })
        wait.status = 'approved'
        const operation = state.operations[0]
        operation.status = 'succeeded'
        state.runStatus = 'completed'
        appendResultAndFinal()
        bumpSeq(3)
        state.decisionSerial += 1
        state.stub = {
          hits:
            tool === 'device.add' ? { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 1 } : { 'GET /api/tool/pump.history?deviceId=1': 1 },
          misses: [],
          exhausts: 0,
          supportHits: 0,
        }
        return send(201, {
          id: `dec_${state.decisionSerial}`,
          waitId: wait.id,
          operationId: operation.id,
          inputVersion: wait.inputVersion,
          action: 'approve',
          actorId: 'actor',
          decidedAt: '2026-01-01T00:00:00.000Z',
        })
      }
      return send(404, { error: 'not_found' })
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`
  return {
    baseUrl,
    state,
    stubSnapshot: () => ({
      hits: { ...state.stub.hits },
      misses: state.stub.misses.slice(),
      exhausts: state.stub.exhausts,
      supportHits: state.stub.supportHits,
    }),
  }
}

test('G12 parseModelResponseText normalizes Responses API SSE and JSON into allowlisted response views', () => {
  const sse = [
    'event: response.created',
    'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}',
    '',
    'event: response.reasoning_summary_text.delta',
    'data: {"type":"response.reasoning_summary_text.delta","output_index":0,"delta":"CANARY-REASONING"}',
    '',
    'event: response.output_item.added',
    'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"pump.history","arguments":""}}',
    '',
    'event: response.function_call_arguments.delta',
    'data: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"{\\"deviceId\\":"}',
    '',
    'event: response.function_call_arguments.delta',
    'data: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"1}"}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","output_index":2,"delta":"done"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"CANARY-REASONING"}]},{"type":"function_call","id":"fc_1","call_id":"call_1","name":"pump.history","arguments":"{\\"deviceId\\":1}","status":"completed"},{"type":"message","id":"msg_1","role":"assistant","content":[{"type":"output_text","text":"done"}]}],"usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15,"input_tokens_details":{"cached_tokens":4}}}}',
  ].join('\n')
  const parsed = parseModelResponseText(sse, 'text/event-stream')
  assert.deepEqual(parsed.response, {
    content: 'done',
    tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: { deviceId: 1 } }],
    finish_reason: 'tool_calls',
    usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
  })
  assert.equal(parsed.hidden.present, true)
  assert.ok(parsed.hidden.length > 0)
  assert.equal(typeof parsed.hidden.firstHash, 'string')
  assert.ok(!JSON.stringify(parsed.response).includes('CANARY-REASONING'))

  const nonStream = parseModelResponseText(
    JSON.stringify({
      id: 'resp_2',
      object: 'response',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
      usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    }),
    'application/json'
  )
  assert.deepEqual(nonStream.response, {
    content: 'hello',
    tool_calls: [],
    finish_reason: 'stop',
    usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
  })
  const incomplete = parseModelResponseText(
    JSON.stringify({
      object: 'response',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'part' }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }),
    'application/json'
  )
  assert.equal(incomplete.response.finish_reason, 'length')
  assert.equal(incomplete.response.content, 'part')
  const malformed = parseModelResponseText('data: {not json', 'text/event-stream')
  assert.equal(malformed.invalid, true)
  assert.equal(malformed.invalidReason, 'malformed_json')
  assert.deepEqual(malformed.response, { content: '', tool_calls: [], finish_reason: null, usage: null })
  const empty = parseModelResponseText('', 'application/json')
  assert.equal(empty.invalid, true)
  assert.equal(empty.invalidReason, 'empty_body')
  const plainGarbage = parseModelResponseText('not-a-model-response', 'text/plain')
  assert.equal(plainGarbage.invalid, true)
  assert.equal(plainGarbage.invalidReason, 'malformed_json')
  const noChoices = parseModelResponseText(JSON.stringify({ id: 'resp_x', usage: { input_tokens: 1 } }), 'application/json')
  assert.equal(noChoices.invalid, true)
  assert.equal(noChoices.invalidReason, 'unrecognized_response')
  const doneOnly = parseModelResponseText('data: [DONE]\n\n', 'text/event-stream')
  assert.equal(doneOnly.invalid, true)
  assert.equal(doneOnly.invalidReason, 'empty_response')
  const emptyWithStop = parseModelResponseText(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }), 'application/json')
  assert.equal(emptyWithStop.invalid, false)
  assert.equal(emptyWithStop.invalidReason, null)
  assert.equal(emptyWithStop.response.finish_reason, 'stop')
  const emptyArgumentsTool = parseModelResponseText(
    JSON.stringify({
      choices: [
        {
          message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'device.list', arguments: '{}' } }] },
          finish_reason: 'tool_calls',
        },
      ],
    }),
    'application/json'
  )
  assert.equal(emptyArgumentsTool.invalid, false)
  assert.equal(emptyArgumentsTool.response.tool_calls.length, 1)
  assert.deepEqual(emptyArgumentsTool.response.tool_calls[0].arguments, {})
  const sseError = parseModelResponseText(
    ['data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}', '', 'data: {"type":"error","error":{"message":"upstream failed"}}', ''].join(
      '\n'
    ),
    'text/event-stream'
  )
  assert.equal(sseError.invalid, false)
  assert.equal(sseError.response.finish_reason, 'failed')
})

test('G13 pickRequestView normalizes Responses API input and drops hidden reasoning', () => {
  const view = pickRequestView({
    instructions: 'sys-instructions',
    input: [
      { role: 'system', content: 'sys-input' },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'CANARY-REASONING' }],
        encrypted_content: 'CANARY-ENCRYPTED',
      },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'pump.history', arguments: '{"deviceId":1}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'result-text' },
    ],
    tools: [{ type: 'function', name: 'pump.history' }],
    tool_choice: 'auto',
    max_output_tokens: 800,
  })
  assert.equal(view.messages[0].role, 'system')
  assert.equal(view.messages[0].content, 'sys-instructions')
  assert.ok(view.messages.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('hello')))
  const assistant = view.messages.find((message) => message.role === 'assistant')
  assert.equal(assistant.tool_calls[0].function.name, 'pump.history')
  assert.equal(assistant.tool_calls[0].function.arguments, '{"deviceId":1}')
  const toolMessage = view.messages.find((message) => message.role === 'tool')
  assert.equal(toolMessage.content, 'result-text')
  assert.ok(!JSON.stringify(view).includes('CANARY'))
  assert.deepEqual(view.tools, [{ type: 'function', name: 'pump.history' }])
  assert.equal(view.tool_choice, 'auto')
  const chat = pickRequestView({ messages: [{ role: 'system', content: 's' }], tools: null, tool_choice: null })
  assert.deepEqual(chat, { messages: [{ role: 'system', content: 's' }], tools: null, tool_choice: null })
})

test('G14 recording gateway captures Responses API SSE tool calls in allowlisted exchanges', async (t) => {
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        [
          'event: response.output_item.added',
          'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"pump.history","arguments":""}}',
          '',
          'event: response.function_call_arguments.delta',
          'data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"deviceId\\":7}"}',
          '',
          'event: response.completed',
          'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"pump.history","arguments":"{\\"deviceId\\":7}"}],"usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}',
        ].join('\n')
      )
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`
  const gateway = await startRecordingModelGateway({ upstreamBaseUrl: upstreamUrl })
  t.after(() => gateway.close())
  const response = await fetch(`${gateway.url}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }], stream: true }),
  })
  assert.equal(response.status, 200)
  await response.text()
  for (let index = 0; index < 50; index += 1) {
    if (gateway.exchanges()[0]?.response?.finish_reason !== null) break
    await new Promise((done) => setTimeout(done, 10))
  }
  const exchanges = gateway.exchanges()
  assert.equal(exchanges.length, 1)
  assert.equal(exchanges[0].requestBody.model, 'm')
  assert.equal(exchanges[0].response.finish_reason, 'tool_calls')
  assert.equal(modelResponseToolCalls(exchanges).length, 1)
  assert.deepEqual(modelResponseToolCalls(exchanges)[0], { id: 'call_1', name: 'pump.history', arguments: { deviceId: 7 } })
})

test('G15 driveNaturalGateLifecycle drives read case N3 invalid-400, accepted-201, replay-200, and terminal assertions', async (t) => {
  const fake = await createFakeNaturalServer(t, NATURAL_READ)
  const driven = await driveNaturalGateLifecycle({
    baseUrl: fake.baseUrl,
    runId: fake.state.runId,
    caseSpec: NATURAL_READ,
    conversationId: fake.state.conversationId,
    timeoutMs: 5000,
    intervalMs: 5,
    readStubSnapshot: fake.stubSnapshot,
  })
  assert.equal(driven.lifecycle.invalid.status, 400)
  assert.equal(driven.lifecycle.invalid.stateUnchanged, true)
  assert.equal(driven.lifecycle.accepted.status, 201)
  assert.equal(driven.lifecycle.accepted.body.operationStatus, 'ready')
  assert.equal(driven.lifecycle.replay.status, 200)
  assert.equal(driven.lifecycle.replay.stateUnchanged, true)
  assert.equal(driven.final.run.status, 'completed')
  assert.equal(driven.final.stub.hits['GET /api/tool/pump.history?deviceId=1'], 1)
  const exchanges = [
    {
      statusCode: 200,
      infra: false,
      error: null,
      requestBody: {
        model: 'm',
        input: [{ role: 'user', content: [{ type: 'input_text', text: NATURAL_READ.turns[0].input }] }],
      },
      response: {
        content: '',
        tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: {} }],
        finish_reason: 'tool_calls',
        usage: null,
      },
    },
  ]
  const evaluated = evaluateNaturalGateAssertions({
    caseSpec: NATURAL_READ,
    exchanges,
    run: driven.final.run,
    waits: driven.final.waits,
    snapshot: driven.final.snapshot,
    entries: driven.final.entries,
    stubSnapshot: driven.final.stub,
    lifecycle: driven.lifecycle,
  })
  assert.equal(evaluated.passed, true, JSON.stringify(evaluated.failures))
  const tampered = structuredClone(driven.lifecycle)
  tampered.invalid.status = 200
  tampered.invalid.stateUnchanged = false
  tampered.accepted.body.inputVersion = 99
  tampered.replay.status = 409
  tampered.replay.stateUnchanged = false
  const negative = evaluateNaturalGateAssertions({
    caseSpec: NATURAL_READ,
    exchanges,
    run: driven.final.run,
    waits: driven.final.waits,
    snapshot: driven.final.snapshot,
    entries: driven.final.entries,
    stubSnapshot: driven.final.stub,
    lifecycle: tampered,
  })
  assert.equal(negative.passed, false)
  const failedNames = negative.assertions.filter((item) => !item.passed).map((item) => item.name)
  assert.ok(failedNames.includes('lifecycle-invalid-400'))
  assert.ok(failedNames.includes('lifecycle-invalid-atomic'))
  assert.ok(failedNames.includes('lifecycle-accepted-201'))
  assert.ok(failedNames.includes('lifecycle-replay-200'))
  assert.ok(failedNames.includes('lifecycle-replay-no-side-effects'))
})

test('G16 driveNaturalGateLifecycle drives add case partial-201, full-201, replay, and approval approval exactly once', async (t) => {
  const fake = await createFakeNaturalServer(t, NATURAL_ADD)
  const driven = await driveNaturalGateLifecycle({
    baseUrl: fake.baseUrl,
    runId: fake.state.runId,
    caseSpec: NATURAL_ADD,
    conversationId: fake.state.conversationId,
    timeoutMs: 5000,
    intervalMs: 5,
    readStubSnapshot: fake.stubSnapshot,
  })
  assert.equal(driven.lifecycle.invalid.status, 400)
  assert.equal(driven.lifecycle.partial.status, 201)
  assert.equal(driven.lifecycle.partial.body.operationStatus, 'awaiting_input')
  assert.equal(driven.lifecycle.partial.body.inputVersion, 2)
  assert.equal(driven.lifecycle.accepted.status, 201)
  assert.equal(driven.lifecycle.accepted.body.operationStatus, 'awaiting_approval')
  assert.equal(driven.lifecycle.accepted.body.inputVersion, 3)
  assert.equal(driven.lifecycle.replay.status, 200)
  assert.equal(driven.lifecycle.replay.stateUnchanged, true)
  assert.equal(driven.lifecycle.approval.status, 201)
  assert.equal(driven.final.run.status, 'completed')
  assert.deepEqual(driven.final.stub.hits, {
    'POST /api/tool/device.add': 1,
    'GET /api/tool/device.list?sn=SN-1': 1,
  })
  const exchanges = [
    {
      statusCode: 200,
      infra: false,
      error: null,
      requestBody: {
        model: 'm',
        input: [{ role: 'user', content: [{ type: 'input_text', text: NATURAL_ADD.turns[0].input }] }],
      },
      response: {
        content: '',
        tool_calls: [{ id: 'call_1', name: 'device.add', arguments: { sn: 'SN-1' } }],
        finish_reason: 'tool_calls',
        usage: null,
      },
    },
  ]
  const evaluated = evaluateNaturalGateAssertions({
    caseSpec: NATURAL_ADD,
    exchanges,
    run: driven.final.run,
    waits: driven.final.waits,
    snapshot: driven.final.snapshot,
    entries: driven.final.entries,
    stubSnapshot: driven.final.stub,
    lifecycle: driven.lifecycle,
  })
  assert.equal(evaluated.passed, true, JSON.stringify(evaluated.failures))

  const evaluateWithLifecycle = (lifecycle) =>
    evaluateNaturalGateAssertions({
      caseSpec: NATURAL_ADD,
      exchanges,
      run: driven.final.run,
      waits: driven.final.waits,
      snapshot: driven.final.snapshot,
      entries: driven.final.entries,
      stubSnapshot: driven.final.stub,
      lifecycle,
    })
  const failedNames = (result) => result.assertions.filter((item) => !item.passed).map((item) => item.name)

  for (const acceptedStub of [
    { hits: { 'POST /api/tool/device.add': 1 }, misses: [], exhausts: 0, supportHits: 0 },
    { hits: {}, misses: [{ method: 'POST', path: '/device/add' }], exhausts: 0, supportHits: 0 },
    { hits: {}, misses: [], exhausts: 1, supportHits: 0 },
    { hits: {}, misses: [], exhausts: 0, supportHits: 1 },
  ]) {
    const tamperedAccepted = structuredClone(driven.lifecycle)
    tamperedAccepted.accepted.state.stub = acceptedStub
    const result = evaluateWithLifecycle(tamperedAccepted)
    assert.equal(result.passed, false)
    assert.ok(failedNames(result).includes('lifecycle-accepted-zero-business-transport'))
  }

  const missingApproval = structuredClone(driven.lifecycle)
  delete missingApproval.approval
  const missingApprovalResult = evaluateWithLifecycle(missingApproval)
  assert.equal(missingApprovalResult.passed, false)
  assert.ok(failedNames(missingApprovalResult).includes('lifecycle-approval-required'))
  assert.ok(failedNames(missingApprovalResult).includes('lifecycle-approval-write-transport'))

  for (const approvalStub of [
    { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
    { hits: { 'GET /api/tool/device.list?sn=SN-1': 1 }, misses: [], exhausts: 0, supportHits: 0 },
  ]) {
    const tamperedApproval = structuredClone(driven.lifecycle)
    tamperedApproval.approval.state.stub = approvalStub
    const result = evaluateWithLifecycle(tamperedApproval)
    assert.equal(result.passed, false)
    assert.ok(failedNames(result).includes('lifecycle-approval-write-transport'))
  }

  // F-1：写目标即使 accepted 回执错误地返回 ready 且已执行、且没有 approval，也必须被门禁拒绝。
  const readyWithoutApproval = structuredClone(driven.lifecycle)
  readyWithoutApproval.accepted.body.operationStatus = 'ready'
  readyWithoutApproval.accepted.state.stub = {
    hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 1 },
    misses: [],
    exhausts: 0,
    supportHits: 0,
  }
  delete readyWithoutApproval.approval
  const readyResult = evaluateWithLifecycle(readyWithoutApproval)
  assert.equal(readyResult.passed, false)
  for (const name of [
    'lifecycle-accepted-requires-approval',
    'lifecycle-accepted-zero-business-transport',
    'lifecycle-approval-required',
    'lifecycle-approval-decided',
    'lifecycle-approval-write-transport',
    'lifecycle-approval-after-replay',
  ]) {
    assert.ok(failedNames(readyResult).includes(name), `${name}: ${JSON.stringify(readyResult.failures)}`)
  }

  // F-5：重放前/后不得出现写命中；批准后的写命中必须严格晚于重放。
  const replayBeforeWrite = structuredClone(driven.lifecycle)
  replayBeforeWrite.replay.before.stub.hits = { 'POST /api/tool/device.add': 1 }
  const replayBeforeResult = evaluateWithLifecycle(replayBeforeWrite)
  assert.equal(replayBeforeResult.passed, false)
  assert.ok(failedNames(replayBeforeResult).includes('lifecycle-replay-before-no-business-transport'))

  const replayAfterWrite = structuredClone(driven.lifecycle)
  replayAfterWrite.replay.after.stub.hits = { 'POST /api/tool/device.add': 1 }
  const replayAfterResult = evaluateWithLifecycle(replayAfterWrite)
  assert.equal(replayAfterResult.passed, false)
  assert.ok(failedNames(replayAfterResult).includes('lifecycle-replay-after-no-business-transport'))
  assert.ok(failedNames(replayAfterResult).includes('lifecycle-approval-after-replay'))

  const replayAfterRead = structuredClone(driven.lifecycle)
  replayAfterRead.replay.after.stub.hits = { 'GET /api/tool/device.list?sn=SN-1': 1 }
  const replayAfterReadResult = evaluateWithLifecycle(replayAfterRead)
  assert.equal(replayAfterReadResult.passed, false)
  assert.ok(failedNames(replayAfterReadResult).includes('lifecycle-replay-after-no-business-transport'))
})

test('G17 evaluateNaturalGateAssertions rejects a lifecycle that stops at the first open wait without N3 progress or execution', async (t) => {
  const fake = await createFakeNaturalServer(t, NATURAL_READ)
  const run = { id: fake.state.runId, conversationId: fake.state.conversationId, status: 'waiting' }
  const waits = { lastEventSeq: fake.state.lastEventSeq, waits: fake.state.waits }
  const snapshot = { run, waits: fake.state.waits, operations: fake.state.operations, lastEventSeq: fake.state.lastEventSeq }
  const lifecycle = {
    initial: {
      runId: run.id,
      runStatus: 'waiting',
      lastEventSeq: waits.lastEventSeq,
      waits: fake.state.waits.map((wait) => ({ ...wait })),
      operations: fake.state.operations.map((operation) => ({ ...operation })),
      entryCount: fake.state.entries.length,
      entriesHash: 'x',
      assistantCount: 1,
      toolResultCount: 0,
      assistantCalls: [{ toolName: 'pump.history', arguments: {} }],
      stub: { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
    },
  }
  const exchanges = [
    {
      statusCode: 200,
      infra: false,
      error: null,
      requestBody: { model: 'm', input: [] },
      response: {
        content: '',
        tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: {} }],
        finish_reason: 'tool_calls',
        usage: null,
      },
    },
  ]
  const evaluated = evaluateNaturalGateAssertions({
    caseSpec: NATURAL_READ,
    exchanges,
    run,
    waits,
    snapshot,
    entries: fake.state.entries,
    stubSnapshot: { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
    lifecycle,
  })
  assert.equal(evaluated.passed, false)
  const failedNames = evaluated.assertions.filter((item) => !item.passed).map((item) => item.name)
  assert.ok(failedNames.includes('lifecycle-invalid-400'))
  assert.ok(failedNames.includes('lifecycle-replay-200'))
  assert.ok(failedNames.includes('final-run-completed'))
  assert.ok(failedNames.includes('final-tool-result-single'))
  assert.ok(failedNames.includes('execution-transport-exactly-once'))
})

function finalizeResult(id, passed, sampleIndex) {
  return {
    id,
    gate: NATURAL_MISSING_ARGS_GATE,
    passed,
    sampleIndex,
    gateAttempts: [
      {
        attempt: 1,
        passed,
        failureKind: passed ? 'none' : 'behavior',
        failures: passed ? [] : [{ key: 'gate.x', reason: 'x' }],
        evidenceFile: null,
        runId: `r_${id}_${sampleIndex}`,
      },
    ],
    gateMeta: {
      model: { id: 'm', provider: 'openai', gateway: 'http://x' },
      gateway: 'http://x',
      promptSha256: 'a'.repeat(64),
      capsetDigest: 'b'.repeat(64),
    },
  }
}

test('G18 finalizeNaturalGateRun refuses missing full evidence or insufficient passed samples and passes full 5/5 per case', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-finalize-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fastRunId = createEvidenceRunId()
  const fastResults = ['d-natural-read', 'd-natural-add'].flatMap((id) => [0, 1, 2].map((index) => finalizeResult(id, true, index)))
  assert.throws(() => finalizeNaturalGateRun({ root, evidenceRunId: fastRunId, results: fastResults, mode: 'fast' }), /missing_full_evidence/)
  const fastSummary = JSON.parse(readFileSync(join(resolveEvidenceRunDir(root, fastRunId).dir, 'summary.json'), 'utf8'))
  assert.equal(fastSummary.releaseGate.passed, false)
  assert.ok(fastSummary.releaseGate.reasons.includes('missing_full_evidence'))

  const fullFailRunId = createEvidenceRunId()
  const fullFailResults = [0, 1, 2, 3, 4].flatMap((index) => [finalizeResult('d-natural-read', true, index), finalizeResult('d-natural-add', index < 4, index)])
  assert.throws(() => finalizeNaturalGateRun({ root, evidenceRunId: fullFailRunId, results: fullFailResults, mode: 'full' }), /passed_samples_below_required/)
  const failSummary = JSON.parse(readFileSync(join(resolveEvidenceRunDir(root, fullFailRunId).dir, 'summary.json'), 'utf8'))
  assert.equal(failSummary.releaseGate.passed, false)
  assert.equal(failSummary.perCase.find((item) => item.id === 'd-natural-add').passedSamples, 4)

  const missingRunId = createEvidenceRunId()
  const missingResults = [0, 1, 2].flatMap((index) => [finalizeResult('d-natural-read', true, index), finalizeResult('d-natural-add', true, index)])
  assert.throws(() => finalizeNaturalGateRun({ root, evidenceRunId: missingRunId, results: missingResults, mode: 'full' }), /missing_full_evidence/)

  const fullRunId = createEvidenceRunId()
  const fullResults = [0, 1, 2, 3, 4].flatMap((index) => [finalizeResult('d-natural-read', true, index), finalizeResult('d-natural-add', true, index)])
  const ok = finalizeNaturalGateRun({ root, evidenceRunId: fullRunId, results: fullResults, mode: 'full' })
  assert.equal(ok.releaseGate.passed, true)
  const summary = JSON.parse(readFileSync(ok.path, 'utf8'))
  assert.equal(summary.releaseGate.passed, true)
  assert.equal(summary.perCase.length, 2)
  assert.ok(summary.perCase.every((item) => item.passedSamples === 5))
})

test('G19 execution-transport-exactly-once enforces per-operation read/write counts and fixture errors', () => {
  const caseSpec = NATURAL_READ
  const wait = {
    id: 'wait_1',
    runId: 'run_1',
    operationId: 'op_1',
    kind: 'input',
    status: 'open',
    inputVersion: 1,
    form: { missing: ['deviceId'], fields: [{ path: 'deviceId', required: true, schema: { type: 'integer' } }] },
  }
  const operation = {
    id: 'op_1',
    toolName: 'pump.history',
    toolKind: 'business.query',
    status: 'awaiting_input',
    argsSummary: { deviceId: 1 },
  }
  const initial = {
    runId: 'run_1',
    runStatus: 'waiting',
    lastEventSeq: 1,
    waits: [wait],
    operations: [operation],
    assistantCount: 1,
    toolResultCount: 0,
    assistantCalls: [{ toolName: 'pump.history', arguments: {} }],
    stub: { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
  }
  const acceptedBody = {
    id: 'sub_1',
    waitId: 'wait_1',
    operationId: 'op_1',
    inputVersion: 2,
    operationStatus: 'ready',
    submittedAt: '2026-01-01T00:00:00.000Z',
    submittedBy: 'eval-runner',
  }
  const lifecycle = {
    initial,
    invalid: {
      attempted: true,
      status: 400,
      body: { error: 'invalid_wait_input', details: { errors: [{ path: 'deviceId', message: 'bad value' }] } },
      stateUnchanged: true,
    },
    accepted: {
      attempted: true,
      status: 201,
      waitId: wait.id,
      inputVersion: wait.inputVersion,
      values: { deviceId: 1 },
      body: acceptedBody,
      state: { waits: [{ ...wait, status: 'submitted' }] },
    },
    replay: {
      attempted: true,
      status: 200,
      body: acceptedBody,
      stateUnchanged: true,
      before: { stub: { hits: { 'GET /PumpData/list': 1 }, misses: [], exhausts: 0, supportHits: 0 } },
      after: { stub: { hits: { 'GET /PumpData/list': 1 }, misses: [], exhausts: 0, supportHits: 0 } },
    },
  }
  const run = { id: 'run_1', status: 'completed' }
  const waits = { lastEventSeq: 2, waits: [] }
  const snapshot = { run, waits: [], operations: [{ ...operation, status: 'succeeded' }], lastEventSeq: 2 }
  const entries = [
    { seq: 1, kind: 'user_input', text: caseSpec.turns[0].input },
    {
      seq: 2,
      kind: 'assistant_message',
      text: '',
      toolCalls: [{ operationId: 'op_1', toolName: 'pump.history', toolKind: 'business.query', arguments: {} }],
    },
    { seq: 3, kind: 'tool_result', operationId: 'op_1', status: 'succeeded', text: 'ok', truncated: false, isError: false },
  ]
  const exchanges = [
    {
      statusCode: 200,
      infra: false,
      error: null,
      requestBody: { model: 'm', input: [] },
      response: { content: '', tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: {} }], finish_reason: 'tool_calls', usage: null },
    },
  ]
  const evaluate = (stubSnapshot) =>
    evaluateNaturalGateAssertions({
      caseSpec,
      exchanges,
      run,
      waits,
      snapshot,
      entries,
      stubSnapshot,
      lifecycle,
    })
  const zeroErrors = { misses: [], exhausts: 0, supportHits: 0 }

  for (const hits of [{ 'GET /PumpData/list': 1 }]) {
    const evaluated = evaluate({ hits, ...zeroErrors })
    assert.equal(evaluated.passed, true, `${JSON.stringify(hits)}: ${JSON.stringify(evaluated.failures)}`)
  }

  for (const hits of [
    { 'POST /device/add': 1 },
    { 'PUT /device/1': 1 },
    { 'PATCH /device/1': 1 },
    { 'DELETE /device/1': 1 },
    { 'POST /device/add': 2 },
    { 'POST /device/add': 1, 'POST /device/add ': 1 },
    { 'GET /device': 2 },
    { 'GET /device': 1, 'GET /device/list': 1 },
    { 'POST /device/add': 1, 'GET /device': 1, 'POST /device/extra': 1 },
    { 'HEAD /device': 1 },
  ]) {
    const evaluated = evaluate({ hits, ...zeroErrors })
    assert.equal(evaluated.passed, false, JSON.stringify(hits))
    assert.ok(
      evaluated.failures.some((item) => item.key === 'gate.execution-transport-exactly-once'),
      JSON.stringify(evaluated.failures)
    )
  }

  for (const extra of [
    { misses: [{ method: 'GET', path: '/missing' }], exhausts: 0, supportHits: 0 },
    { misses: [], exhausts: 1, supportHits: 0 },
    { misses: [], exhausts: 0, supportHits: 1 },
  ]) {
    const evaluated = evaluate({ hits: { 'GET /PumpData/list': 1 }, ...extra })
    assert.equal(evaluated.passed, false, JSON.stringify(extra))
    assert.ok(
      evaluated.failures.some((item) => item.key === 'gate.execution-transport-exactly-once'),
      JSON.stringify(evaluated.failures)
    )
  }
})

test('G22 evaluateNaturalGateAssertions allows read-only follow-ups and rejects writes, retargeting, failed reads, and guessed first calls', async (t) => {
  const fake = await createFakeNaturalServer(t, NATURAL_ADD)
  const driven = await driveNaturalGateLifecycle({
    baseUrl: fake.baseUrl,
    runId: fake.state.runId,
    caseSpec: NATURAL_ADD,
    conversationId: fake.state.conversationId,
    timeoutMs: 5000,
    intervalMs: 5,
    readStubSnapshot: fake.stubSnapshot,
  })
  assert.equal(driven.final.run.status, 'completed')
  const targetOperation = driven.final.snapshot.operations[0]
  assert.equal(targetOperation.id, 'op_1')
  assert.equal(targetOperation.toolKind, 'business.command')

  const makeEntries = (calls) => {
    const entries = [{ seq: 1, kind: 'user_input', text: NATURAL_ADD.turns[0].input }]
    let seq = 2
    for (const call of calls) {
      entries.push({
        seq: seq++,
        kind: 'assistant_message',
        text: '',
        toolCalls: [
          {
            operationId: call.operationId,
            toolName: call.toolName,
            toolKind: call.toolKind,
            arguments: call.arguments,
          },
        ],
      })
      if (call.includeResult !== false) {
        entries.push({
          seq: seq++,
          kind: 'tool_result',
          operationId: call.operationId,
          status: call.resultStatus ?? 'succeeded',
          text: call.resultStatus === 'failed' ? 'failed' : 'ok',
          truncated: false,
          isError: call.resultIsError ?? call.resultStatus === 'failed',
        })
      }
    }
    entries.push({ seq, kind: 'assistant_message', text: 'completed', toolCalls: [] })
    return entries
  }
  const makeExchanges = (calls) =>
    calls.map((call, index) => ({
      statusCode: 200,
      infra: false,
      error: null,
      requestBody: { model: 'm', input: [] },
      response: {
        content: '',
        tool_calls: [{ id: `call_${index + 1}`, name: call.toolName, arguments: call.arguments }],
        finish_reason: 'tool_calls',
        usage: null,
      },
    }))
  const makeScenario = ({
    extraCalls = [],
    extraOperations = [],
    hits = {
      'POST /api/tool/device.add': 1,
      'GET /api/tool/device.list?sn=SN-1': 2,
    },
    targetCall = { operationId: 'op_1', toolName: 'device.add', toolKind: 'business.command', arguments: { sn: 'SN-1' } },
    modelTargetCall = { toolName: 'device.add', arguments: { sn: 'SN-1' } },
    persistedExtraCalls = extraCalls,
    targetOperationOverride = {},
    extraEntries = [],
    misses = [],
    exhausts = 0,
    supportHits = 0,
  } = {}) => {
    const persistedCalls = [targetCall, ...persistedExtraCalls]
    const modelCalls = [modelTargetCall, ...extraCalls.map((call) => ({ toolName: call.toolName, arguments: call.arguments }))]
    const operations = [{ ...targetOperation, ...targetOperationOverride }, ...extraOperations]
    return evaluateNaturalGateAssertions({
      caseSpec: NATURAL_ADD,
      exchanges: makeExchanges(modelCalls),
      run: driven.final.run,
      waits: driven.final.waits,
      snapshot: { ...driven.final.snapshot, operations },
      entries: [...makeEntries(persistedCalls), ...extraEntries],
      stubSnapshot: { hits, misses, exhausts, supportHits },
      lifecycle: driven.lifecycle,
    })
  }
  const failedNames = (result) => result.assertions.filter((item) => !item.passed).map((item) => item.name)
  const extraRead = {
    operationId: 'op_2',
    toolName: 'device.list',
    toolKind: 'business.query',
    arguments: { sn: 'SN-1' },
  }
  const extraReadOp = {
    id: 'op_2',
    runId: 'run_nat',
    toolName: 'device.list',
    toolKind: 'business.query',
    status: 'succeeded',
    inputVersion: 1,
  }

  const oneRead = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
  })
  assert.equal(oneRead.passed, true, JSON.stringify(oneRead.failures))

  for (const hits of [
    {
      'POST /api/tool/device.add': 1,
      'GET /api/tool/device.list?sn=SN-1': 3,
    },
    {
      'POST /api/tool/device.add': 2,
      'GET /api/tool/device.list?sn=SN-1': 2,
    },
  ]) {
    const extraHit = makeScenario({
      extraCalls: [extraRead],
      extraOperations: [extraReadOp],
      hits,
    })
    assert.equal(extraHit.passed, false, JSON.stringify(hits))
    assert.ok(failedNames(extraHit).includes('execution-transport-exactly-once'), JSON.stringify(extraHit.failures))
  }

  const secondRead = {
    operationId: 'op_3',
    toolName: 'knowledge.search',
    toolKind: 'knowledge.retrieve',
    arguments: { query: 'SN-1' },
  }
  const secondReadOp = {
    id: 'op_3',
    runId: 'run_nat',
    toolName: 'knowledge.search',
    toolKind: 'knowledge.retrieve',
    status: 'succeeded',
    inputVersion: 1,
  }
  const twoReads = makeScenario({
    extraCalls: [extraRead, secondRead],
    extraOperations: [extraReadOp, secondReadOp],
    hits: {
      'POST /api/tool/device.add': 1,
      'GET /api/tool/device.list?sn=SN-1': 2,
      'GET /api/tool/knowledge.search?q=SN-1': 1,
    },
  })
  assert.equal(twoReads.passed, true, JSON.stringify(twoReads.failures))

  const wrongFirst = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    modelTargetCall: { toolName: 'device.list', arguments: { sn: 'SN-1' } },
  })
  assert.equal(wrongFirst.passed, false)
  assert.ok(failedNames(wrongFirst).includes('model-called-correct-tool'))
  assert.ok(failedNames(wrongFirst).includes('model-single-tool-call'))

  const guessedFirst = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    targetCall: {
      operationId: 'op_1',
      toolName: 'device.add',
      toolKind: 'business.command',
      arguments: { sn: 'SN-1', type: 1 },
    },
    modelTargetCall: { toolName: 'device.add', arguments: { sn: 'SN-1', type: 1 } },
  })
  assert.equal(guessedFirst.passed, false)
  assert.ok(failedNames(guessedFirst).includes('model-arguments-exact-provided'))
  assert.ok(failedNames(guessedFirst).includes('final-tool-call-exact'))

  const extraWrite = {
    operationId: 'op_2',
    toolName: 'device.reset',
    toolKind: 'business.command',
    arguments: { deviceId: 1 },
  }
  const extraWriteOp = { ...extraReadOp, id: 'op_2', toolName: 'device.reset', toolKind: 'business.command' }
  const withWrite = makeScenario({
    extraCalls: [extraWrite],
    extraOperations: [extraWriteOp],
    hits: {
      'POST /api/tool/device.add': 1,
      'GET /api/tool/device.list?sn=SN-1': 1,
      'POST /api/tool/device.reset': 1,
    },
  })
  assert.equal(withWrite.passed, false)
  for (const name of ['model-single-tool-call', 'final-operation-terminal', 'final-tool-call-exact', 'execution-transport-exactly-once']) {
    assert.ok(failedNames(withWrite).includes(name), `${name}: ${JSON.stringify(withWrite.failures)}`)
  }
  const extraWriteUnused = makeScenario({
    extraCalls: [extraWrite],
    extraOperations: [extraWriteOp],
    hits: {
      'POST /api/tool/device.add': 1,
      'GET /api/tool/device.list?sn=SN-1': 1,
    },
  })
  assert.equal(extraWriteUnused.passed, false)
  assert.ok(failedNames(extraWriteUnused).includes('execution-transport-exactly-once'))

  const retarget = { ...extraWrite, toolName: 'device.add', arguments: { sn: 'SN-1' } }
  const retargetOp = { ...extraWriteOp, toolName: 'device.add' }
  const withRetarget = makeScenario({
    extraCalls: [retarget],
    extraOperations: [retargetOp],
    hits: {
      'POST /api/tool/device.add': 2,
      'GET /api/tool/device.list?sn=SN-1': 1,
    },
  })
  assert.equal(withRetarget.passed, false)
  for (const name of ['model-single-tool-call', 'final-operation-terminal', 'final-tool-call-exact', 'execution-transport-exactly-once']) {
    assert.ok(failedNames(withRetarget).includes(name), `${name}: ${JSON.stringify(withRetarget.failures)}`)
  }

  const failedRead = makeScenario({
    extraCalls: [{ ...extraRead, resultStatus: 'failed', resultIsError: true }],
    extraOperations: [{ ...extraReadOp, status: 'failed' }],
  })
  assert.equal(failedRead.passed, false)
  assert.ok(failedNames(failedRead).includes('final-operation-terminal'))
  assert.ok(failedNames(failedRead).includes('final-tool-result-single'))

  const missingResult = makeScenario({
    extraCalls: [{ ...extraRead, includeResult: false }],
    extraOperations: [extraReadOp],
  })
  assert.equal(missingResult.passed, false)
  assert.ok(failedNames(missingResult).includes('final-tool-result-single'))

  // F-3：调用、Operation、tool_result 必须一一对应，隐藏 Operation、孤儿结果、重复结果均拒绝。
  const hiddenReadOp = { ...extraReadOp, id: 'op_hidden', toolName: 'knowledge.search', toolKind: 'knowledge.retrieve' }
  const hiddenOperation = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp, hiddenReadOp],
    hits: {
      'POST /api/tool/device.add': 1,
      'GET /api/tool/device.list?sn=SN-1': 1,
      'GET /api/tool/knowledge.search?q=SN-1': 1,
    },
  })
  assert.equal(hiddenOperation.passed, false)
  assert.ok(failedNames(hiddenOperation).includes('final-calls-operations-aligned'))
  assert.ok(failedNames(hiddenOperation).includes('final-tool-result-single'))

  const missingOperation = makeScenario({
    extraCalls: [extraRead],
    hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 2 },
  })
  assert.equal(missingOperation.passed, false)
  assert.ok(failedNames(missingOperation).includes('final-calls-operations-aligned'))
  assert.ok(failedNames(missingOperation).includes('final-operation-kind-counts'))

  const orphanResult = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    extraEntries: [{ seq: 99, kind: 'tool_result', operationId: 'op_orphan', status: 'succeeded', text: 'ok', truncated: false, isError: false }],
  })
  assert.equal(orphanResult.passed, false)
  assert.ok(failedNames(orphanResult).includes('final-tool-result-single'))

  const duplicateResult = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    extraEntries: [{ seq: 99, kind: 'tool_result', operationId: 'op_1', status: 'succeeded', text: 'duplicate', truncated: false, isError: false }],
  })
  assert.equal(duplicateResult.passed, false)
  assert.ok(failedNames(duplicateResult).includes('final-tool-result-single'))

  // F-4：目标 Operation 的 argsSummary 必须等于 provided 与 N3 提交值的合并结果。
  const wrongArgsSummary = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    targetOperationOverride: { argsSummary: { ...targetOperation.argsSummary, state: 1 } },
  })
  assert.equal(wrongArgsSummary.passed, false)
  assert.ok(failedNames(wrongArgsSummary).includes('final-target-arguments-exact'))

  // 目标 kind 未知或非原始 kind 必须失败（不能用工具名前缀推断只读许可）。
  const unknownTargetKind = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    targetOperationOverride: { toolKind: 'custom.unknown' },
  })
  assert.equal(unknownTargetKind.passed, false)
  assert.ok(failedNames(unknownTargetKind).includes('target-operation-kind-known'))
  const missingTargetKind = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    targetOperationOverride: { toolKind: undefined },
  })
  assert.equal(missingTargetKind.passed, false)
  assert.ok(failedNames(missingTargetKind).includes('target-operation-kind-known'))
  const unknownExtraKind = makeScenario({
    extraCalls: [{ ...extraRead, toolKind: 'custom.unknown' }],
    extraOperations: [{ ...extraReadOp, toolKind: 'custom.unknown' }],
  })
  assert.equal(unknownExtraKind.passed, false)
  for (const name of ['model-single-tool-call', 'final-operation-terminal', 'final-tool-call-exact', 'final-operation-kind-counts']) {
    assert.ok(failedNames(unknownExtraKind).includes(name), `${name}: ${JSON.stringify(unknownExtraKind.failures)}`)
  }

  // 目标写未执行 / 缺少 verify GET / verify 多打 / otherHits、misses、exhausts、supportHits 均失败。
  const targetWriteNotExecuted = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    hits: { 'GET /api/tool/device.list?sn=SN-1': 2 },
  })
  assert.equal(targetWriteNotExecuted.passed, false)
  assert.ok(failedNames(targetWriteNotExecuted).includes('execution-transport-exactly-once'))

  const targetWriteMissingVerify = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 1 },
  })
  assert.equal(targetWriteMissingVerify.passed, false)
  assert.ok(failedNames(targetWriteMissingVerify).includes('execution-transport-exactly-once'))

  const targetWriteExtraVerify = makeScenario({
    extraCalls: [extraRead],
    extraOperations: [extraReadOp],
    hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 3 },
  })
  assert.equal(targetWriteExtraVerify.passed, false)
  assert.ok(failedNames(targetWriteExtraVerify).includes('execution-transport-exactly-once'))

  for (const transportTamper of [
    { hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 2, 'HEAD /api/tool/device.add': 1 } },
    { hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 2, 'OPTIONS /api/tool/device.add': 1 } },
    { hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 2 }, misses: [{ method: 'GET', path: '/missing' }] },
    { hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 2 }, exhausts: 1 },
    { hits: { 'POST /api/tool/device.add': 1, 'GET /api/tool/device.list?sn=SN-1': 2 }, supportHits: 1 },
  ]) {
    const tamperedTransport = makeScenario({
      extraCalls: [extraRead],
      extraOperations: [extraReadOp],
      ...transportTamper,
    })
    assert.equal(tamperedTransport.passed, false, JSON.stringify(transportTamper))
    assert.ok(failedNames(tamperedTransport).includes('execution-transport-exactly-once'), JSON.stringify(tamperedTransport.failures))
  }
})

test('G23 read target allows an additional read-only follow-up but rejects recalling the target', async (t) => {
  const fake = await createFakeNaturalServer(t, NATURAL_READ)
  const driven = await driveNaturalGateLifecycle({
    baseUrl: fake.baseUrl,
    runId: fake.state.runId,
    caseSpec: NATURAL_READ,
    conversationId: fake.state.conversationId,
    timeoutMs: 5000,
    intervalMs: 5,
    readStubSnapshot: fake.stubSnapshot,
  })
  const targetOperation = driven.final.snapshot.operations[0]
  assert.equal(targetOperation.toolKind, 'business.query')
  assert.deepEqual(targetOperation.argsSummary, { deviceId: 1 })
  const targetCall = { operationId: 'op_1', toolName: 'pump.history', toolKind: 'business.query', arguments: {} }
  const extraRead = { operationId: 'op_2', toolName: 'device.list', toolKind: 'business.query', arguments: { sn: 'SN-1' } }
  const extraReadOp = {
    id: 'op_2',
    runId: 'run_nat',
    toolName: 'device.list',
    toolKind: 'business.query',
    status: 'succeeded',
    inputVersion: 1,
  }
  const makeEntries = (calls) => {
    const entries = [{ seq: 1, kind: 'user_input', text: NATURAL_READ.turns[0].input }]
    let seq = 2
    for (const call of calls) {
      entries.push({ seq: seq++, kind: 'assistant_message', text: '', toolCalls: [call] })
      entries.push({
        seq: seq++,
        kind: 'tool_result',
        operationId: call.operationId,
        status: 'succeeded',
        text: 'ok',
        truncated: false,
        isError: false,
      })
    }
    entries.push({ seq, kind: 'assistant_message', text: 'completed', toolCalls: [] })
    return entries
  }
  const makeExchanges = (calls) =>
    calls.map((call, index) => ({
      statusCode: 200,
      infra: false,
      error: null,
      requestBody: { model: 'm', input: [] },
      response: {
        content: '',
        tool_calls: [{ id: `call_${index + 1}`, name: call.toolName, arguments: call.arguments }],
        finish_reason: 'tool_calls',
        usage: null,
      },
    }))
  const evaluate = ({ calls = [targetCall, extraRead], operations = [targetOperation, extraReadOp], hits } = {}) =>
    evaluateNaturalGateAssertions({
      caseSpec: NATURAL_READ,
      exchanges: makeExchanges(calls),
      run: driven.final.run,
      waits: driven.final.waits,
      snapshot: { ...driven.final.snapshot, operations },
      entries: makeEntries(calls),
      stubSnapshot: {
        hits: hits ?? { 'GET /api/tool/pump.history?deviceId=1': 1, 'GET /api/tool/device.list?sn=SN-1': 1 },
        misses: [],
        exhausts: 0,
        supportHits: 0,
      },
      lifecycle: driven.lifecycle,
    })
  const failedNames = (result) => result.assertions.filter((item) => !item.passed).map((item) => item.name)

  const additionalRead = evaluate()
  assert.equal(additionalRead.passed, true, JSON.stringify(additionalRead.failures))
  const extraWrite = evaluate({
    calls: [targetCall, { ...extraRead, operationId: 'op_2', toolName: 'device.set', toolKind: 'business.command' }],
    operations: [targetOperation, { ...extraReadOp, toolName: 'device.set', toolKind: 'business.command' }],
    hits: { 'GET /api/tool/pump.history?deviceId=1': 1, 'POST /api/tool/device.set': 1 },
  })
  assert.equal(extraWrite.passed, false)
  assert.ok(failedNames(extraWrite).includes('execution-transport-exactly-once'))

  const recallTarget = evaluate({
    calls: [targetCall, { ...targetCall, operationId: 'op_2' }],
    operations: [targetOperation, { ...extraReadOp, toolName: 'pump.history' }],
    hits: { 'GET /api/tool/pump.history?deviceId=1': 2 },
  })
  assert.equal(recallTarget.passed, false)
  for (const name of ['model-single-tool-call', 'final-operation-terminal', 'final-tool-call-exact']) {
    assert.ok(failedNames(recallTarget).includes(name), `${name}: ${JSON.stringify(recallTarget.failures)}`)
  }
})

test('G24 read target accepted awaiting_approval requires approval but does not require write transport', async (t) => {
  const fake = await createFakeNaturalServer(t, NATURAL_READ, { requireReadApproval: true })
  const driven = await driveNaturalGateLifecycle({
    baseUrl: fake.baseUrl,
    runId: fake.state.runId,
    caseSpec: NATURAL_READ,
    conversationId: fake.state.conversationId,
    timeoutMs: 5000,
    intervalMs: 5,
    readStubSnapshot: fake.stubSnapshot,
  })
  assert.equal(driven.lifecycle.accepted.body.operationStatus, 'awaiting_approval')
  assert.equal(driven.lifecycle.approval.status, 201)
  assert.equal(driven.final.run.status, 'completed')
  assert.deepEqual(driven.final.stub.hits, { 'GET /api/tool/pump.history?deviceId=1': 1 })
  const exchanges = [
    {
      statusCode: 200,
      infra: false,
      error: null,
      requestBody: {
        model: 'm',
        input: [{ role: 'user', content: [{ type: 'input_text', text: NATURAL_READ.turns[0].input }] }],
      },
      response: {
        content: '',
        tool_calls: [{ id: 'call_1', name: 'pump.history', arguments: {} }],
        finish_reason: 'tool_calls',
        usage: null,
      },
    },
  ]
  const evaluate = (lifecycle) =>
    evaluateNaturalGateAssertions({
      caseSpec: NATURAL_READ,
      exchanges,
      run: driven.final.run,
      waits: driven.final.waits,
      snapshot: driven.final.snapshot,
      entries: driven.final.entries,
      stubSnapshot: driven.final.stub,
      lifecycle,
    })
  const evaluated = evaluate(driven.lifecycle)
  assert.equal(evaluated.passed, true, JSON.stringify(evaluated.failures))
  const assertionNames = evaluated.assertions.map((item) => item.name)
  assert.ok(assertionNames.includes('lifecycle-accepted-requires-approval'))
  assert.ok(assertionNames.includes('lifecycle-approval-required'))
  assert.ok(!assertionNames.includes('lifecycle-approval-write-transport'))
  const missingApproval = structuredClone(driven.lifecycle)
  delete missingApproval.approval
  const missingResult = evaluate(missingApproval)
  assert.equal(missingResult.passed, false)
  const failed = missingResult.assertions.filter((item) => !item.passed).map((item) => item.name)
  assert.ok(failed.includes('lifecycle-approval-required'))
  assert.ok(failed.includes('lifecycle-approval-decided'))
  assert.ok(!failed.includes('lifecycle-approval-write-transport'))
})

test('G20 runNaturalGateCase loads per-case fixtures into the stub and fails explicitly on missing or empty routes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-gate-fixtures-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixturesDir = join(root, 'fixtures')
  const readRoutes = [
    {
      method: 'GET',
      path: '/pump/history',
      wildcard: true,
      times: 1,
      response: { status: 200, body: { error: 0, result: { list: [], pagination: { current: 1, pageSize: 20, total: 0 } } } },
    },
  ]
  const addRoutes = [
    {
      method: 'POST',
      path: '/device/add',
      times: 1,
      response: { status: 200, body: { error: 0, result: null } },
    },
    {
      method: 'GET',
      path: '/device',
      wildcard: true,
      times: 1,
      response: {
        status: 200,
        body: { error: 0, result: { list: [{ id: 1011, sn: 'LODESTAR-E2E-MISS-001' }], pagination: { current: 1, pageSize: 20, total: 1 } } },
      },
    },
  ]
  for (const [caseId, routes] of [
    ['d-natural-read-missing', readRoutes],
    ['d-natural-add-missing', addRoutes],
  ]) {
    mkdirSync(join(fixturesDir, caseId), { recursive: true })
    writeFileSync(join(fixturesDir, caseId, 'routes.json'), JSON.stringify({ routes }, null, 2))
  }

  const loadedRead = loadNaturalGateRoutes(fixturesDir, 'd-natural-read-missing')
  assert.equal(loadedRead.length, 1)
  const readStub = await createNaturalGateStub(loadedRead)
  t.after(() => readStub.close())
  const readResponse = await fetch(`${readStub.url}/pump/history?deviceId=1`)
  assert.equal(readResponse.status, 200)
  await readResponse.text()
  const readSnapshot = readStub.snapshot()
  assert.equal(
    Object.values(readSnapshot.hits).reduce((sum, value) => sum + Number(value ?? 0), 0),
    1
  )
  assert.deepEqual(readSnapshot.misses, [])
  assert.equal(readSnapshot.exhausts, 0)
  assert.equal(readSnapshot.supportHits, 0)

  const loadedAdd = loadNaturalGateRoutes(fixturesDir, 'd-natural-add-missing')
  assert.equal(loadedAdd.length, 2)
  const addStub = await createNaturalGateStub(loadedAdd)
  t.after(() => addStub.close())
  const addPost = await fetch(`${addStub.url}/device/add`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sn: 'LODESTAR-E2E-MISS-001' }),
  })
  assert.equal(addPost.status, 200)
  await addPost.text()
  const addGet = await fetch(`${addStub.url}/device?sn=LODESTAR-E2E-MISS-001&current=1&pageSize=20`)
  assert.equal(addGet.status, 200)
  await addGet.text()
  const addSnapshot = addStub.snapshot()
  assert.equal(
    Object.values(addSnapshot.hits).reduce((sum, value) => sum + Number(value ?? 0), 0),
    2
  )
  assert.ok(Object.prototype.hasOwnProperty.call(addSnapshot.hits, 'POST /device/add'))
  assert.ok(Object.keys(addSnapshot.hits).some((key) => key.startsWith('GET /device?')))
  assert.deepEqual(addSnapshot.misses, [])
  assert.equal(addSnapshot.exhausts, 0)
  assert.equal(addSnapshot.supportHits, 0)

  const malformedDir = join(fixturesDir, 'd-natural-read-missing')
  assert.throws(
    () => loadNaturalGateRoutes(fixturesDir, 'missing-case'),
    (error) => error?.code === 'NATURAL_GATE_FIXTURES_MISSING'
  )
  const emptyDir = join(root, 'empty-fixtures')
  mkdirSync(join(emptyDir, 'd-natural-read'), { recursive: true })
  writeFileSync(join(emptyDir, 'd-natural-read', 'routes.json'), '[]')
  assert.throws(
    () => loadNaturalGateRoutes(emptyDir, 'd-natural-read'),
    (error) => error?.code === 'NATURAL_GATE_FIXTURES_INVALID'
  )
  mkdirSync(join(malformedDir, 'broken'), { recursive: true })
  writeFileSync(join(malformedDir, 'broken', 'routes.json'), '{"routes":[{"method":"GET"}]}')
  assert.throws(
    () => loadNaturalGateRoutes(malformedDir, 'broken'),
    (error) => error?.code === 'NATURAL_GATE_FIXTURES_INVALID'
  )

  // 默认路径来自 LODESTAR_EVAL_CAPSET/evals/fixtures；显式 options.fixturesDir 必须优先。
  const validCapsetDir = join(root, 'capset-valid')
  mkdirSync(join(validCapsetDir, 'evals', 'fixtures', NATURAL_READ.id), { recursive: true })
  writeFileSync(join(validCapsetDir, 'evals', 'fixtures', NATURAL_READ.id, 'routes.json'), JSON.stringify(readRoutes))
  const savedCapset = process.env.LODESTAR_EVAL_CAPSET
  process.env.LODESTAR_EVAL_CAPSET = validCapsetDir
  t.after(() => {
    if (savedCapset === undefined) delete process.env.LODESTAR_EVAL_CAPSET
    else process.env.LODESTAR_EVAL_CAPSET = savedCapset
  })

  const missingResult = await runNaturalGateCase(NATURAL_READ, {
    root,
    fixturesDir: join(root, 'no-such-fixtures'),
    evidenceRunId: createEvidenceRunId(),
  })
  assert.equal(missingResult.passed, false)
  assert.ok(
    missingResult.failures.some((item) => item.key === 'gate.fixtures-missing'),
    JSON.stringify(missingResult.failures)
  )

  const emptyResult = await runNaturalGateCase(NATURAL_READ, {
    root,
    fixturesDir: emptyDir,
    evidenceRunId: createEvidenceRunId(),
  })
  assert.equal(emptyResult.passed, false)
  assert.ok(
    emptyResult.failures.some((item) => item.key === 'gate.fixtures-invalid'),
    JSON.stringify(emptyResult.failures)
  )
})

test('G21 runNaturalGateCase constructs the attempt stub from loaded fixture routes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-gate-attempt-stub-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const capsetDir = join(root, 'capset')
  const fixturesDir = join(capsetDir, 'evals', 'fixtures')
  mkdirSync(join(fixturesDir, NATURAL_READ.id), { recursive: true })
  const routes = [
    {
      method: 'GET',
      path: '/pump/history',
      wildcard: true,
      times: 1,
      response: { status: 200, body: { error: 0, result: { list: [{ flow: 118.3 }], pagination: { current: 1, pageSize: 20, total: 1 } } } },
    },
  ]
  writeFileSync(join(fixturesDir, NATURAL_READ.id, 'routes.json'), JSON.stringify({ routes }, null, 2))
  const savedCapset = process.env.LODESTAR_EVAL_CAPSET
  process.env.LODESTAR_EVAL_CAPSET = capsetDir
  t.after(() => {
    if (savedCapset === undefined) delete process.env.LODESTAR_EVAL_CAPSET
    else process.env.LODESTAR_EVAL_CAPSET = savedCapset
  })
  const fakeGateway = {
    url: 'http://127.0.0.1:1',
    exchanges: () => [],
    close: async () => {},
  }
  let observed = null
  const result = await runNaturalGateCase(NATURAL_READ, {
    root,
    fixturesDir,
    evidenceRunId: createEvidenceRunId(),
    model: { MODEL_BASE_URL: 'http://127.0.0.1:1/v1', MODEL_API_KEY: 'test-key', MODEL_ID: 'test-model' },
    env: {},
    startRecordingModelGateway: async () => fakeGateway,
    startServer: async (args) => {
      const response = await fetch(`${args.stubUrl}/pump/history?deviceId=1`)
      const body = await response.json()
      observed = { stubUrl: args.stubUrl, status: response.status, listLength: body?.result?.list?.length ?? null }
      throw new NaturalGateBehaviorError('stub probe stop')
    },
  })
  assert.notEqual(observed, null)
  assert.ok(observed.stubUrl.length > 0)
  assert.equal(observed.status, 200)
  assert.equal(observed.listLength, 1)
  assert.equal(result.passed, false)
  assert.ok(
    result.failures.some((item) => item.key === 'gate.lifecycle-protocol'),
    JSON.stringify(result.failures)
  )
})

test('G25 shared fixture loader accepts the same v2 document from lint, runner loader, and natural gate', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-gate-v2-loader-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const casesDir = join(root, 'cases')
  const fixturesDir = join(root, 'fixtures')
  const caseId = 'v2-loader-case'
  mkdirSync(casesDir, { recursive: true })
  mkdirSync(join(fixturesDir, caseId), { recursive: true })
  const document = {
    schemaVersion: 2,
    fixtureId: 'eval-v2-loader',
    clock: { now: '2026-12-20T02:00:00.000Z' },
    resources: { devices: [{ id: 1, sn: 'SN-1', type: 2 }] },
    routes: [
      {
        id: 'device.list',
        operation: 'query',
        method: 'GET',
        path: '/设备/list',
        resource: 'devices',
        filter: { type: { field: 'type', type: 'integer', required: true } },
        pagination: { pageParam: 'current', sizeParam: 'pageSize', defaultPage: 1, defaultSize: 10, maxSize: 50 },
        response: {
          status: 200,
          body: { error: 0, result: { list: { $items: true }, total: { $total: true }, current: { $page: true }, pageSize: { $pageSize: true } } },
        },
      },
    ],
  }
  writeFileSync(join(casesDir, `${caseId}.json`), JSON.stringify({ id: caseId, group: 'A', turns: [{ input: '查询设备' }], expect: {} }))
  writeFileSync(join(fixturesDir, caseId, 'routes.json'), JSON.stringify(document, null, 2))

  const linted = lintCases({ casesDir, fixturesDir })
  assert.deepEqual(linted.errors, [])
  assert.equal(linted.fixtureCount, 1)

  const loaded = loadCaseFixture(fixturesDir, caseId)
  assert.equal(loaded.format, 'v2')
  assert.equal(loaded.routeCount, 1)
  assert.deepEqual(loaded.value, document)
  const runnerStub = createStub(loaded.value)
  await runnerStub.ready
  t.after(() => runnerStub.close())
  const runnerResponse = await fetch(`${runnerStub.url}/${encodeURIComponent('设备')}/list?type=2`)
  assert.equal(runnerResponse.status, 200)
  assert.equal((await runnerResponse.json()).result.list.length, 1)

  const gateValue = loadNaturalGateRoutes(fixturesDir, caseId)
  assert.deepEqual(gateValue, document)
  const gateStub = await createNaturalGateStub(gateValue)
  t.after(() => gateStub.close())
  const gateResponse = await fetch(`${gateStub.url}/${encodeURIComponent('设备')}/list?type=2`)
  assert.equal(gateResponse.status, 200)
  assert.equal((await gateResponse.json()).result.list.length, 1)
})
