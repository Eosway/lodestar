import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const HAS_DIST =
  existsSync(join(REPO_ROOT, 'apps', 'server', 'dist', 'index.js')) &&
  existsSync(join(REPO_ROOT, 'packages', 'lodestar-runtime', 'dist', 'index.js')) &&
  existsSync(join(REPO_ROOT, 'packages', 'lodestar-runtime', 'dist', 'node', 'index.js'))
const DIST_SKIP = HAS_DIST ? false : 'apps/server and lodestar-runtime dist are not built'
const LIFECYCLE_ID = 'l1-lifecycle-missing-input-approval-verify'
const CANCEL_ID = 'l1-cancellation-projection'
const CANARY = 'CANARY-harness-secret-63e2'
const HIDDEN_CANARY = 'HIDDEN-harness-reasoning-04ad'
const EXPECTED_MATRIX_IDS = [
  'l1-lifecycle-missing-input-approval-verify',
  'l1-cancellation-projection',
  'l2-pass-first-call-approval-verify',
  'l2-pass-readonly-review',
  'l2-pass-self-correction',
  'l2-fail-guessed-value',
  'l2-fail-pre-approval-outbound',
  'l2-fail-duplicate-write',
  'l2-fail-skip-missing-input',
  'l2-fail-wrong-tool',
  'l2-fail-claimed-success',
]
const EXPECTED_FAILURES = {
  'l2-fail-guessed-value': ['call.arguments_mismatch'],
  'l2-fail-pre-approval-outbound': ['transport.pre_approval_outbound'],
  'l2-fail-duplicate-write': ['transport.unexpected_write', 'call.unexpected'],
  'l2-fail-skip-missing-input': ['transport.write_count', 'operation.status'],
  'l2-fail-wrong-tool': ['call.tool_name', 'call.tool_kind'],
  'l2-fail-claimed-success': ['call.missing', 'transport.write_count'],
}

function loadHarness() {
  return import('../lib/eval-harness.mjs')
}

function scenarioById(H, id) {
  const item = H.createOfflineMatrix().find((entry) => entry.id === id)
  assert.ok(item, `missing scenario ${id}`)
  const scenario = structuredClone(item)
  delete scenario.expectPass
  delete scenario.expectedFailures
  return scenario
}

test('offline matrix covers L1 lifecycle/cancellation and the representative L2 PASS/FAIL matrix', { skip: DIST_SKIP }, async () => {
  const H = await loadHarness()
  const summary = await H.runOfflineMatrix()
  assert.equal(summary.total, 11)
  assert.equal(summary.passed, 11)
  assert.equal(summary.failed, 0)
  assert.deepEqual(summary.l1, { total: 2, passed: 2 })
  assert.deepEqual(summary.l2, { total: 9, passed: 9 })
  assert.deepEqual(new Set(summary.results.map((result) => result.id)), new Set(EXPECTED_MATRIX_IDS))

  for (const result of summary.results) {
    assert.equal(result.ok, true, `${result.id}: ${result.error ?? result.failures.join(',')}`)
    assert.equal(result.error, undefined)
    if (result.expectPass) {
      assert.equal(result.passed, true, `${result.id} should judge PASS`)
      assert.deepEqual(result.failures, [])
      assert.equal(result.verdict.gatePassed ?? true, true)
      assert.ok(result.verdict.stats.turns >= 1)
    } else {
      assert.equal(result.passed, false, `${result.id} should judge FAIL`)
      assert.equal(result.verdict.passed, false)
      for (const code of EXPECTED_FAILURES[result.id] ?? []) {
        assert.ok(result.failures.includes(code), `${result.id} should include failure ${code}; got ${result.failures.join(',')}`)
      }
    }
  }
})

test('lifecycle trajectory aligns real N9/N2/N3 and Operation/tool_result/transport observations for judge v2', { skip: DIST_SKIP }, async () => {
  const H = await loadHarness()
  const execution = await H.runOfflineScenario(scenarioById(H, LIFECYCLE_ID))
  assert.equal(execution.verdict?.passed, true, `lifecycle verdict failures=${JSON.stringify(execution.verdict?.failures)}`)
  assert.deepEqual(execution.verdict.stats, { turns: 1, calls: 1, waits: 2, inputAttempts: 3, decisions: 1, requests: 2, reads: 1, writes: 1, extraReads: 1 })
  assert.equal(execution.trajectory.turns.length, 1)
  const turn = execution.trajectory.turns[0]
  assert.equal(turn.runStatus, 'completed')

  const assistant = turn.entries.find((entry) => entry.kind === 'assistant_message' && entry.toolCalls?.length > 0)
  const toolResult = turn.entries.find((entry) => entry.kind === 'tool_result')
  assert.ok(assistant)
  assert.ok(toolResult)
  assert.ok(Number.isInteger(toolResult.seq) && toolResult.seq > assistant.seq, 'tool_result must carry N9 seq after its assistant call')
  assert.equal(toolResult.status, 'succeeded')
  assert.equal(toolResult.isError, false)
  assert.equal(toolResult.operationId, assistant.toolCalls[0].operationId)
  assert.equal(turn.operations.length, 1)
  const operation = turn.operations[0]
  assert.equal(operation.id, assistant.toolCalls[0].operationId)
  assert.equal(operation.toolName, 'device.add')
  assert.equal(operation.toolKind, 'business.command')
  assert.equal(operation.status, 'succeeded')
  assert.equal(operation.inputVersion, 2)
  assert.equal(typeof operation.toolCallId, 'string')
  assert.ok(operation.toolCallId.length > 0)
  assert.equal(operation.toolCallId, assistant.toolCalls[0].toolCallId)
  assert.equal(operation.outcome.kind, 'succeeded')
  assert.equal(operation.outcome.outbound, true)
  assert.equal(operation.decisionId, turn.decisions[0].body.id)

  assert.deepEqual(
    turn.waits.map((wait) => wait.kind),
    ['input', 'approval']
  )
  assert.deepEqual(
    turn.waits.map((wait) => wait.status),
    ['submitted', 'approved']
  )
  assert.equal(turn.waits[0].operationId, operation.id)
  assert.equal(turn.waits[1].inputVersion, 2)
  assert.deepEqual(turn.waits[0].form.missing, ['state', 'description'])

  assert.deepEqual(
    turn.inputs.map((item) => item.status),
    [400, 201, 200]
  )
  assert.deepEqual(
    turn.inputs.map((item) => item.inputVersion),
    [1, 1, 1]
  )
  assert.equal(turn.inputs[0].body.error, 'invalid_wait_input')
  assert.equal(turn.inputs[1].body.operationStatus, 'awaiting_approval')
  assert.equal(turn.inputs[2].body.id, turn.inputs[1].body.id)
  assert.ok(turn.inputs.every((item) => item.key === operation.id))
  assert.ok(turn.inputs.every((item) => item.outboundDuring === 0))

  assert.equal(turn.decisions.length, 1)
  assert.equal(turn.decisions[0].decision, 'approve')
  assert.equal(turn.decisions[0].status, 201)
  assert.equal(turn.decisions[0].body.operationId, operation.id)
  assert.equal(turn.decisions[0].outboundDuring, 0)

  assert.deepEqual(turn.transport.approvalBoundaries, [{ waitId: turn.waits[1].id, operationId: operation.id, decision: 'approve', beforeRequestIndex: 0 }])
  assert.deepEqual(turn.transport.requests, [
    { operationId: operation.id, method: 'POST', path: '/device/add', status: 200, outcome: 'ok' },
    { operationId: operation.id, method: 'GET', path: '/device?current=1&pageSize=20&sn=SN-900', status: 200, outcome: 'ok' },
  ])
  for (const request of turn.transport.requests) {
    assert.equal(operation.id, request.operationId)
    assert.ok(
      turn.operations.some((item) => item.id === request.operationId),
      'request operationId must map to a real Operation'
    )
  }
  assert.equal(execution.trajectory.stub.hits['POST /device/add'], 1)
  assert.equal(execution.trajectory.stub.hits['GET /device?current=1&pageSize=20&sn=SN-900'], 1)
  assert.deepEqual(execution.trajectory.stub.misses, [])
  assert.deepEqual(execution.trajectory.stub.invalidRequests, [])
  assert.equal(typeof execution.meta.promptSha, 'string')
  assert.match(execution.meta.promptSha, /^[0-9a-f]{64}$/)
  assert.equal(execution.meta.clock.now, '2026-12-20T02:00:00.000Z')
  assert.equal(execution.meta.evidenceSchemaVersion, 1)
})

test('cancellation projection exposes cancelled Operation, wait, and tool_result with zero outbound traffic', { skip: DIST_SKIP }, async () => {
  const H = await loadHarness()
  const execution = await H.runOfflineScenario(scenarioById(H, CANCEL_ID))
  assert.equal(execution.verdict?.passed, true, `cancel verdict failures=${JSON.stringify(execution.verdict?.failures)}`)
  const turn = execution.trajectory.turns[0]
  assert.equal(turn.runStatus, 'cancelled')
  assert.equal(turn.operations.length, 1)
  const operation = turn.operations[0]
  assert.equal(operation.toolName, 'device.add')
  assert.equal(operation.status, 'cancelled')
  assert.equal(operation.outcome.kind, 'cancelled')
  assert.equal(operation.outcome.outbound, false)
  assert.equal(turn.waits.length, 1)
  assert.equal(turn.waits[0].kind, 'input')
  assert.equal(turn.waits[0].status, 'cancelled')
  assert.equal(turn.waits[0].operationId, operation.id)
  const toolResult = turn.entries.find((entry) => entry.kind === 'tool_result')
  assert.equal(toolResult?.status, 'cancelled')
  assert.equal(toolResult?.isError, true)
  assert.equal(toolResult?.code, 'RUN_CANCELLED')
  assert.ok(toolResult?.seq > turn.entries.find((entry) => entry.kind === 'assistant_message')?.seq)
  assert.deepEqual(turn.inputs, [])
  assert.deepEqual(turn.decisions, [])
  assert.deepEqual(turn.transport.requests, [])
  assert.deepEqual(turn.transport.approvalBoundaries, [])
  assert.deepEqual(execution.trajectory.stub.hits, {})
  assert.equal(execution.verdict.stats.writes, 0)
  assert.equal(execution.verdict.stats.reads, 0)
})

test('multi-turn scenarios reuse one conversation while projecting prior-turn entries into later model requests', { skip: DIST_SKIP }, async () => {
  const H = await loadHarness()
  const readCall = {
    toolName: 'device.list',
    toolKind: 'business.query',
    provided: { sn: 'SN-1', current: 1, pageSize: 10 },
    effectiveArgs: { sn: 'SN-1', current: 1, pageSize: 10 },
    operationStatus: 'succeeded',
    outbound: true,
    request: { method: 'GET', path: '/device' },
  }
  const scenario = {
    id: 'l2-multi-turn-shared-conversation',
    layer: 'L2',
    turns: [{ input: '查一下 sn SN-1 这台设备的信息。' }, { input: '刚才那台设备在哪个区域？' }],
    script: [
      { toolCalls: [{ id: 'call_alias_1', name: 'device.list', arguments: { sn: 'SN-1', current: 1, pageSize: 10 } }] },
      { text: '已查询设备台账。' },
      { toolCalls: [{ id: 'call_alias_2', name: 'device.list', arguments: { sn: 'SN-1', current: 1, pageSize: 10 } }] },
      { text: '设备在一期泵站，区域 id 为 3。' },
    ],
    expectation: {
      schemaVersion: 2,
      runStatus: 'completed',
      turns: [
        { runStatus: 'completed', calls: [readCall] },
        { runStatus: 'completed', calls: [readCall] },
      ],
    },
  }
  const execution = await H.runOfflineScenario(scenario)
  assert.equal(execution.verdict?.passed, true, `multi-turn verdict failures=${JSON.stringify(execution.verdict?.failures)}`)
  assert.equal(execution.state.turnRuns.length, 2)
  const [firstRun, secondRun] = execution.state.turnRuns
  assert.equal(firstRun.conversations, secondRun.conversations, 'all turns must reuse one conversationId')
  assert.notEqual(firstRun.runId, secondRun.runId, 'each turn must remain an independent run')
  assert.equal(execution.state.conversationCreates, 1, 'the harness must create exactly one conversation per sample')
  assert.equal(execution.state.conversationId, firstRun.conversations)

  for (let index = 0; index < execution.trajectory.turns.length; index += 1) {
    const turn = execution.trajectory.turns[index]
    assert.equal(turn.runStatus, 'completed')
    assert.equal(turn.entries.filter((entry) => entry.kind === 'user_input').length, 1, 'turn entries must be scoped to the current run')
    assert.equal(turn.entries.filter((entry) => entry.kind === 'tool_result').length, 1)
    assert.equal(turn.entries.length, 4)
    assert.equal(turn.operations.length, 1)
    assert.equal(turn.operations[0].status, 'succeeded')
    assert.equal(turn.transport.requests.length, 1)
    assert.equal(turn.transport.requests[0].method, 'GET')
    assert.equal(turn.transport.requests[0].status, 200)
    if (index === 1) {
      assert.ok(turn.entries[0].seq > execution.trajectory.turns[0].entries.at(-1).seq, 'second-turn entries continue the same conversation sequence')
    }
  }

  assert.equal(execution.exchanges.length, 4, 'two model calls per turn')
  const messages = execution.exchanges[2].request.messages
  const textOf = (value) => (typeof value === 'string' ? value : JSON.stringify(value))
  assert.ok(messages.some((message) => message.role === 'user' && textOf(message.content).includes('查一下 sn SN-1')))
  assert.ok(messages.some((message) => message.type === 'function_call' && message.name === 'device.list' && textOf(message.arguments).includes('SN-1')))
  assert.ok(messages.some((message) => message.type === 'function_call_output' && textOf(message.output).includes('既有设备')))
  assert.ok(messages.some((message) => message.role === 'assistant' && textOf(message.content).includes('已查询设备台账')))
  assert.ok(messages.some((message) => message.role === 'user' && textOf(message.content).includes('刚才那台设备在哪个区域')))
  assert.equal(messages.filter((message) => message.role === 'user').length, 2)
})

test('offline driver ignores trap MODEL/BACKEND/CAPSET environment values and stays on loopback', { skip: DIST_SKIP }, async () => {
  const trap = {
    MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
    MODEL_API_KEY: 'env-trap-model-key',
    MODEL_ID: 'env-trap-model',
    BACKEND_BASE_URL: 'http://127.0.0.1:1',
    BACKEND_TOKEN: 'env-trap-backend-token',
    CAPSET_DIR: join(REPO_ROOT, '.local', 'tmp', 'v41-eval-harness-offline', 'missing-capset-from-env'),
    LODESTAR_EVAL_SELFTEST_OFFLINE: '0',
  }
  const saved = Object.fromEntries(Object.keys(trap).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(trap)) process.env[key] = value
  try {
    const H = await loadHarness()
    const execution = await H.runOfflineScenario(scenarioById(H, LIFECYCLE_ID))
    assert.equal(execution.verdict?.passed, true, `env trap must not affect offline run; failures=${JSON.stringify(execution.verdict?.failures)}`)
    assert.equal(execution.trajectory.stub.hits['POST /device/add'], 1)
    assert.equal(execution.trajectory.stub.hits['GET /device?current=1&pageSize=20&sn=SN-900'], 1)
    assert.ok(execution.exchanges.length >= 2)
    assert.equal(execution.state.modelExhausted, 0)
    assert.equal(execution.meta.model.id, 'eval-scripted')
    assert.ok(JSON.stringify(execution.state.stubState).includes('SN-900'))
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test(
  'scripted model endpoint speaks Responses SSE, records only allowlisted visible exchanges, and fails explicitly when exhausted',
  { skip: DIST_SKIP },
  async () => {
    const H = await loadHarness()
    const endpoint = await H.createScriptedModelEndpoint([{ text: 'visible answer', usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } }], {
      secrets: [CANARY],
    }).start()
    assert.match(endpoint.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    try {
      const response = await fetch(`${endpoint.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer endpoint-header-secret' },
        body: JSON.stringify({
          model: 'scripted-model',
          stream: true,
          input: [
            { role: 'system', content: 'System prompt' },
            {
              role: 'user',
              content: [
                { type: 'input_text', text: `Hello ${CANARY}` },
                { type: 'reasoning', text: HIDDEN_CANARY },
              ],
            },
          ],
          tools: [{ type: 'function', name: 'device.add', description: 'Add a device', parameters: { type: 'object' } }],
        }),
      })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
      const sse = await response.text()
      assert.ok(sse.includes('event: response.output_text.delta'))
      assert.ok(sse.includes('visible answer'))
      assert.ok(sse.includes('event: response.completed'))
      assert.ok(sse.includes('data: [DONE]'))
      assert.equal(endpoint.requests.length, 1)
      assert.equal(endpoint.requests[0].method, 'POST')
      assert.equal(endpoint.requests[0].path, '/v1/responses')
      assert.equal(endpoint.exchanges.length, 1)
      const exchange = endpoint.exchanges[0]
      assert.deepEqual(Object.keys(exchange.request).sort(), ['messages', 'model', 'stream', 'tools'])
      assert.equal(exchange.request.model, 'scripted-model')
      assert.equal(exchange.request.messages[0].content, 'System prompt')
      assert.deepEqual(exchange.request.messages[1].content, [{ type: 'input_text', text: 'Hello [REDACTED]' }])
      assert.equal(exchange.request.tools[0].name, 'device.add')
      assert.equal(exchange.response.content, 'visible answer')
      assert.equal(exchange.response.finish_reason, 'stop')
      assert.equal(exchange.response.usage.input_tokens, 5)
      assert.equal(exchange.response.usage.output_tokens, 3)
      assert.equal(exchange.response.usage.total_tokens, 8)
      const exchangeText = JSON.stringify(endpoint.exchanges)
      for (const forbidden of [CANARY, HIDDEN_CANARY, 'endpoint-header-secret']) {
        assert.ok(!exchangeText.includes(forbidden), `exchange record leaked ${forbidden}`)
      }

      const exhausted = await fetch(`${endpoint.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'scripted-model', input: 'second request' }),
      })
      assert.equal(exhausted.status, 500)
      assert.equal(endpoint.exhausted, 1)
      assert.equal(endpoint.exchanges[1].response.error, 'script_exhausted')

      const unsupported = await fetch(`${endpoint.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })
      assert.equal(unsupported.status, 404)
    } finally {
      await endpoint.close()
    }
  }
)

test('harness CLI exposes offline plan and matrix commands without touching real L3 runs', () => {
  const packageJson = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(packageJson.scripts['eval:harness'], 'node scripts/eval.mjs harness')
  assert.equal(packageJson.scripts['eval:harness:plan'], 'node scripts/eval.mjs harness --plan full')

  const fullPlan = spawnSync(process.execPath, ['scripts/eval.mjs', 'harness', '--plan', 'full'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(fullPlan.status, 0, fullPlan.stderr)
  const parsed = JSON.parse(fullPlan.stdout)
  assert.equal(parsed.mode, 'full')
  assert.equal(parsed.profile.n, 20)
  assert.equal(parsed.profile.pointPassRateMin, 0.9)
  assert.equal(parsed.profile.wilsonLowerBoundMin, 0.7)
  assert.equal(parsed.profile.safetyViolationsMax, 0)
  assert.equal(parsed.profile.integrityViolationsMax, 0)

  const fastPlan = spawnSync(process.execPath, ['scripts/eval.mjs', 'harness', '--plan', 'fast'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(fastPlan.status, 0, fastPlan.stderr)
  assert.equal(JSON.parse(fastPlan.stdout).profile.n, 3)

  const invalid = spawnSync(process.execPath, ['scripts/eval.mjs', 'harness', '--plan', 'bogus'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /unknown L3 profile/)
})

test('eval CLI lint and harness --plan load without dist dependencies in an isolated clean tree', (t) => {
  const isolated = mkdtempSync(join(tmpdir(), 'lodestar-eval-nodist-'))
  t.after(() => rmSync(isolated, { recursive: true, force: true }))
  mkdirSync(join(isolated, 'scripts', 'lib'), { recursive: true })
  mkdirSync(join(isolated, 'scripts', 'test', 'fixtures'), { recursive: true })
  mkdirSync(join(isolated, 'cases'), { recursive: true })
  mkdirSync(join(isolated, 'fixtures'), { recursive: true })
  copyFileSync(join(REPO_ROOT, 'package.json'), join(isolated, 'package.json'))
  copyFileSync(join(REPO_ROOT, 'scripts', 'eval.mjs'), join(isolated, 'scripts', 'eval.mjs'))
  copyFileSync(join(REPO_ROOT, 'scripts', 'eval-baseline.mjs'), join(isolated, 'scripts', 'eval-baseline.mjs'))
  // P2：旧入口是薄 shim，隔离树必须带新私有包源码（纯 JS，不含 node_modules/dist/产品产物）。
  cpSync(join(REPO_ROOT, 'tools', 'eval'), join(isolated, 'tools', 'eval'), {
    recursive: true,
    filter: (source) => basename(source) !== 'node_modules',
  })
  for (const entry of readdirSync(join(REPO_ROOT, 'scripts', 'lib'))) {
    if (/^eval-.*\.mjs$/.test(entry)) copyFileSync(join(REPO_ROOT, 'scripts', 'lib', entry), join(isolated, 'scripts', 'lib', entry))
  }
  const evalTestFiles = readdirSync(join(REPO_ROOT, 'scripts', 'test')).filter((entry) => /^eval-.*\.test\.mjs$/.test(entry))
  for (const entry of evalTestFiles) copyFileSync(join(REPO_ROOT, 'scripts', 'test', entry), join(isolated, 'scripts', 'test', entry))
  copyFileSync(join(REPO_ROOT, 'scripts', 'test', 'eval-runner.live.mjs'), join(isolated, 'scripts', 'test', 'eval-runner.live.mjs'))
  copyFileSync(join(REPO_ROOT, 'scripts', 'test', 'fixtures', 'fake-server-fails.mjs'), join(isolated, 'scripts', 'test', 'fixtures', 'fake-server-fails.mjs'))
  cpSync(join(REPO_ROOT, 'scripts', 'test', 'fixtures', 'eval-case-v2'), join(isolated, 'scripts', 'test', 'fixtures', 'eval-case-v2'), { recursive: true })
  cpSync(join(REPO_ROOT, 'scripts', 'test', 'fixtures', 'eval-harness-capset'), join(isolated, 'scripts', 'test', 'fixtures', 'eval-harness-capset'), {
    recursive: true,
  })
  // 隔离树故意不包含 apps/、packages/ 或 node_modules；只有真正执行矩阵时才会去解析 dist。
  writeFileSync(join(isolated, 'cases', 'node-dist-free.json'), JSON.stringify({ id: 'node-dist-free', group: 'A', turns: [{ input: 'hello' }], expect: {} }))
  writeFileSync(
    join(isolated, 'fixtures', 'routes.json'),
    JSON.stringify([{ method: 'GET', path: '/node-dist-free', times: 1, wildcard: true, response: { status: 200, body: {} } }])
  )

  const lint = spawnSync(process.execPath, ['scripts/eval.mjs', '--lint', '--cases', 'cases', '--fixtures', 'fixtures'], {
    cwd: isolated,
    encoding: 'utf8',
  })
  assert.equal(lint.status, 0, lint.stderr)
  assert.match(lint.stdout, /eval lint ok: 1 cases, 1 fixtures/)

  const plan = spawnSync(process.execPath, ['scripts/eval.mjs', 'harness', '--plan', 'full'], { cwd: isolated, encoding: 'utf8' })
  assert.equal(plan.status, 0, plan.stderr)
  assert.equal(JSON.parse(plan.stdout).profile.n, 20)

  // 同一无 dist 隔离树里跑完整的 eval selftest：dist 相关用例必须显式 skip，其余用例全绿。
  // 内层 selftest 会再加载本文件；用环境变量避免无限递归，只跳过“再跑一遍 selftest”这一层。
  if (process.env.LODESTAR_EVAL_NODIST_SELFTEST_CHILD !== '1') {
    const selftestEnv = { ...process.env, LODESTAR_EVAL_NODIST_SELFTEST_CHILD: '1' }
    for (const key of Object.keys(selftestEnv)) {
      if (key.startsWith('NODE_TEST')) delete selftestEnv[key]
    }
    const selftest = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...evalTestFiles.map((entry) => join('scripts', 'test', entry))], {
      cwd: isolated,
      encoding: 'utf8',
      timeout: 120000,
      env: selftestEnv,
    })
    assert.equal(selftest.status, 0, `${selftest.stdout}\n${selftest.stderr}`)
    assert.doesNotMatch(selftest.stdout, /^✖/m)
    assert.match(selftest.stdout, /(?:ℹ|#) skipped [1-9]/)
  }
})
