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

import { lintCases } from '../eval.mjs'
import {
  NATURAL_MISSING_ARGS_GATE,
  checkNaturalGateEnvironment,
  createEvidenceRunId,
  evaluateNaturalGateAssertions,
  gateAttemptsForMode,
  parseModelResponseText,
  pickRequestView,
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
import { runSuite } from '../lib/eval-runner.mjs'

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
  // 不提供模型环境：每个样本在环境检查处快速 FAIL，不发生真实调用；仍能验证 runSuite 的 3/5 采样与 summary 写出。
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
