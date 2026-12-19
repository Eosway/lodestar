/**
 * runner 的离线判据：判分、新鲜度、端口、就绪超时、失败探针与脱敏探针。
 *
 * 真机端到端用例（R1–R5、R7b）及其环境加载位于 eval-runner.live.mjs，只有显式
 * `pnpm eval:selftest:live` 才会运行；默认离线 glob 不匹配 `.live.mjs`，也不以本机或继承的
 * MODEL_* 决定是否执行任何真机测试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'

import {
  actorHeaders,
  DEFAULT_ACTOR_PERMISSIONS,
  driveTurn,
  judgeCase,
  needsBuild,
  freePort,
  waitForReady,
  summarize,
  startServer,
  assertIsolatedSelftestReportPath,
  buildEvalReportPath,
  createSelftestReportTag,
  removeIsolatedSelftestReport,
} from '../lib/eval-runner.mjs'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

// 默认离线集合的进程级守卫：阻止 startServer 使用真实入口/真实网络，即便外层 MODEL_* 非空。
process.env.LODESTAR_EVAL_SELFTEST_OFFLINE = '1'

function writeConfirmationSecretProbe(dir) {
  const probePath = join(dir, 'confirmation-secret-probe.mjs')
  writeFileSync(
    probePath,
    [
      "import { createHash } from 'node:crypto'",
      "import { writeFileSync } from 'node:fs'",
      "import { createServer } from 'node:http'",
      '',
      "const secret = process.env.LODESTAR_CONFIRMATION_SECRET ?? ''",
      'const probePath = process.env.EVAL_CONFIRMATION_SECRET_PROBE_PATH',
      "if (typeof probePath === 'string' && probePath.length > 0) {",
      '  writeFileSync(',
      '    probePath,',
      '    JSON.stringify({',
      '      present: secret.length > 0,',
      '      length: secret.length,',
      '      hex: /^[0-9a-f]{64}$/i.test(secret),',
      "      sha256: createHash('sha256').update(secret).digest('hex'),",
      '    }),',
      "    'utf8'",
      '  )',
      '}',
      'const server = createServer((_request, response) => {',
      "  response.writeHead(404, { 'content-type': 'application/json' })",
      "  response.end(JSON.stringify({ error: 'run_not_found' }))",
      '})',
      "server.listen(Number(process.env.PORT), '127.0.0.1')",
      'const close = () => {',
      '  server.close(() => process.exit(0))',
      '}',
      "process.on('SIGTERM', close)",
      "process.on('SIGINT', close)",
      '',
    ].join('\n'),
    'utf8'
  )
  return probePath
}

// ---------------------------------------------------------------- 判分（纯函数）

test('actorHeaders ignores dev ACTOR_PERMISSIONS and honors the dedicated eval override', (t) => {
  const previousDev = process.env.ACTOR_PERMISSIONS
  const previousEval = process.env.LODESTAR_EVAL_ACTOR_PERMISSIONS
  t.after(() => {
    if (previousDev === undefined) delete process.env.ACTOR_PERMISSIONS
    else process.env.ACTOR_PERMISSIONS = previousDev
    if (previousEval === undefined) delete process.env.LODESTAR_EVAL_ACTOR_PERMISSIONS
    else process.env.LODESTAR_EVAL_ACTOR_PERMISSIONS = previousEval
  })

  process.env.ACTOR_PERMISSIONS = 'alarm:read'
  delete process.env.LODESTAR_EVAL_ACTOR_PERMISSIONS
  const defaultHeaders = actorHeaders()
  assert.equal(defaultHeaders['x-lodestar-permissions'], DEFAULT_ACTOR_PERMISSIONS)
  assert.match(defaultHeaders['x-lodestar-permissions'], /(?:^|,)device:write(?:,|$)/)

  process.env.LODESTAR_EVAL_ACTOR_PERMISSIONS = 'eval:custom,device:read'
  const overrideHeaders = actorHeaders()
  assert.equal(overrideHeaders['x-lodestar-permissions'], 'eval:custom,device:read')
})

async function startInputVersionKernel(t, { returnedInputVersion }) {
  let runStatus = 'waiting'
  const wait = {
    id: 'wait_input_version',
    runId: 'run_input_version',
    operationId: 'op_input_version',
    kind: 'input',
    status: 'open',
    inputVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      const send = (status, payload) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }
      if (request.method === 'POST' && request.url === '/runs') return send(202, { runId: wait.runId, conversationId: 'conv_input_version' })
      if (request.method === 'GET' && request.url === `/runs/${wait.runId}`) return send(200, { id: wait.runId, status: runStatus })
      if (request.method === 'GET' && request.url === `/runs/${wait.runId}/waits`) {
        return send(200, { lastEventSeq: 1, waits: wait.status === 'open' ? [{ ...wait }] : [] })
      }
      if (request.method === 'POST' && request.url === `/runs/${wait.runId}/waits/${wait.id}/input`) {
        const parsed = JSON.parse(raw)
        assert.equal(parsed.inputVersion, 1)
        wait.status = 'submitted'
        runStatus = 'completed'
        return send(201, {
          id: 'inp_input_version',
          waitId: wait.id,
          operationId: wait.operationId,
          inputVersion: returnedInputVersion,
          operationStatus: 'ready',
          submittedAt: '2026-01-01T00:00:00.000Z',
          submittedBy: 'eval-runner',
        })
      }
      send(404, { error: 'not_found' })
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  return `http://127.0.0.1:${address.port}`
}

test('driveTurn accepts the N3 receipt inputVersion produced by the incrementing server contract', async (t) => {
  const baseUrl = await startInputVersionKernel(t, { returnedInputVersion: 2 })
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_input_version',
    turn: { input: '补齐缺参', actions: [{ on: 'pendingInput', values: { deviceId: 1 } }] },
    timeoutMs: 5000,
    intervalMs: 10,
  })
  assert.equal(driven.actionError, undefined, driven.actionError)
  assert.deepEqual(driven.statuses, ['completed'])
  assert.equal(driven.inputs[0].status, 201)
  assert.equal(driven.inputs[0].operationStatus, 'ready')
})

test('driveTurn rejects an N3 receipt that echoes the pre-submit inputVersion', async (t) => {
  const baseUrl = await startInputVersionKernel(t, { returnedInputVersion: 1 })
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_input_version',
    turn: { input: '补齐缺参', actions: [{ on: 'pendingInput', values: { deviceId: 1 } }] },
    timeoutMs: 5000,
    intervalMs: 10,
  })
  assert.match(driven.actionError ?? '', /inputVersion=1 与期望 2（提交前 1 \+ 1）不一致/)
})

const turnWith = (reply, tools, status = 'completed') => ({
  runIds: ['run_1'],
  statuses: [status],
  entries: [
    ...tools.map((name, index) => ({ seq: index, kind: 'assistant_message', text: '', toolCalls: [{ toolName: name }] })),
    { seq: tools.length, kind: 'assistant_message', text: reply, toolCalls: [] },
  ],
})

test('judge：全部满足 → 通过（夹具零漏配）', () => {
  const verdict = judgeCase({
    expect: {
      toolsMustCall: ['alarm.search'],
      toolsMustNotCall: ['device.add'],
      replyMustContain: ['三期'],
      replyMustNotContain: ['执行出错'],
      status: 'completed',
      runsInTurn: 1,
    },
    turns: [turnWith('三期泵站有 2 条报警', ['alarm.search'])],
    stubCounters: { misses: [], exhausts: 0 },
  })
  assert.equal(verdict.passed, true, JSON.stringify(verdict.failures))
})

test('judge：夹具漏配即使 run completed 也判失败，并给 fixture_missing 明细', () => {
  const verdict = judgeCase({
    expect: { status: 'completed' },
    turns: [turnWith('随便编了一段答复', [])],
    stubCounters: { misses: [{ method: 'GET', path: '/alert/data/list?current=1' }], exhausts: 0 },
  })
  assert.equal(verdict.passed, false)
  const fixture = verdict.failures.find((failure) => failure.key === 'fixture')
  assert.ok(fixture, JSON.stringify(verdict.failures))
  assert.match(fixture.reason, /fixture_missing: GET \/alert\/data\/list\?current=1/)
})

test('judge：routeHits 命中/未命中按最后一轮的 stub 命中判', () => {
  const turns = [
    {
      ...turnWith('3 号泵命中', ['pump.warnings']),
      stubHits: { hits: { 'GET /PumpWarningData?deviceCode=0012211290003': 1 }, misses: [], exhausts: 0, supportHits: 0 },
    },
    {
      ...turnWith('4 号泵命中', ['pump.warnings']),
      stubHits: { hits: { 'GET /PumpWarningData?deviceCode=0012211290004': 1 }, misses: [], exhausts: 0, supportHits: 0 },
    },
  ]
  const expect = {
    status: 'completed',
    routeHits: {
      mustHit: [{ method: 'GET', pathContains: 'deviceCode=0012211290004' }],
      mustNotHit: [{ method: 'GET', pathContains: 'deviceCode=0012211290003' }],
    },
  }

  // 正例：上一轮问过 3 号、这一轮问 4 号 → 通过（判据落在「这一轮」）。
  assert.equal(judgeCase({ expect, turns }).passed, true)

  // 反例一：这一轮仍然打 3 号 → mustNotHit 报错。
  const stayed = [
    turns[0],
    {
      ...turnWith('还是 3 号', ['pump.warnings']),
      stubHits: { hits: { 'GET /PumpWarningData?deviceCode=0012211290003': 1 }, misses: [], exhausts: 0, supportHits: 0 },
    },
  ]
  const stayedVerdict = judgeCase({ expect, turns: stayed })
  assert.equal(stayedVerdict.passed, false)
  assert.ok(
    stayedVerdict.failures.some((failure) => failure.key === 'expect.routeHits.mustNotHit'),
    JSON.stringify(stayedVerdict.failures)
  )

  // 反例二：这一轮根本没打路由 → mustHit 报错。
  const silent = [turns[0], { ...turnWith('没查', []), stubHits: { hits: {}, misses: [], exhausts: 0, supportHits: 0 } }]
  const silentVerdict = judgeCase({ expect, turns: silent })
  assert.equal(silentVerdict.passed, false)
  assert.ok(
    silentVerdict.failures.some((failure) => failure.key === 'expect.routeHits.mustHit'),
    JSON.stringify(silentVerdict.failures)
  )
})

test('judge：夹具次数用尽也算失败', () => {
  const verdict = judgeCase({ expect: {}, turns: [turnWith('答复', [])], stubCounters: { misses: [], exhausts: 2 } })
  assert.equal(verdict.passed, false)
  assert.match(verdict.failures[0].reason, /fixture_exhausted/)
})

test('judge：只看 N9 entries 与 lowercase 终态；断言键可与 lint 的键名对上', () => {
  const verdict = judgeCase({
    expect: { status: 'failed', toolsMustCall: ['device.add'], replyMustContain: ['不可能出现'], runsInTurn: 2 },
    turns: [turnWith('答复', ['alarm.search'], 'failed')],
    stubCounters: { misses: [], exhausts: 0 },
  })
  const keys = verdict.failures.map((failure) => failure.key).sort()
  assert.deepEqual(keys, ['expect.replyMustContain[不可能出现]', 'expect.runsInTurn', 'expect.toolsMustCall[device.add]'])
})

// ---------------------------------------------------------------- 起 server 的前置

test('needsBuild：入口缺失 → 要构建；src 比入口新 → 要构建；都旧 → 不用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-needsbuild-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const src = join(dir, 'src')
  mkdirSync(src)
  const entry = join(dir, 'dist/main.js')

  assert.equal(needsBuild({ root: dir, entry: 'dist/main.js', srcDir: 'src' }), true, '入口不存在时必须构建')

  mkdirSync(join(dir, 'dist'))
  writeFileSync(entry, '')
  writeFileSync(join(src, 'a.ts'), '')
  const past = new Date(Date.now() - 60_000)
  const now = new Date()
  utimesSync(join(src, 'a.ts'), past, past)
  utimesSync(entry, now, now)
  assert.equal(needsBuild({ root: dir, entry: 'dist/main.js', srcDir: 'src' }), false, '都旧时不该构建')

  utimesSync(join(src, 'a.ts'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
  assert.equal(needsBuild({ root: dir, entry: 'dist/main.js', srcDir: 'src' }), true, 'src 更新时必须构建')
})

test('freePort：连续两次给出不同端口（并发 case 不抢号）', async () => {
  const first = await freePort()
  const second = await freePort()
  assert.ok(first > 0 && second > 0)
  assert.notEqual(first, second)
})

test('waitForReady：端口没人听 → 抛错且带 stderr 尾部', async () => {
  const port = await freePort()
  await assert.rejects(
    () =>
      waitForReady({
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 700,
        intervalMs: 50,
        getStderr: () => '第一行\n致命错误：CAPSET_DIR 不存在',
      }),
    (error) => {
      assert.match(error.message, /没有就绪/)
      assert.match(error.message, /致命错误：CAPSET_DIR 不存在/)
      return true
    }
  )
})

test('waitForReady：N1 探测要求 404 且 error=run_not_found 才就绪', async (t) => {
  const seen = []
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`)
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'run_not_found' }))
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)))
  const address = server.address()
  const ready = await waitForReady({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000, intervalMs: 20 })
  assert.equal(ready.readiness, 'N1')
  assert.equal(ready.status, 404)
  assert.equal(ready.error, 'run_not_found')
  assert.deepEqual(seen, ['GET /runs/__eval_ready__/waits'])
})

test('R6 server 起不来 → 抛错且带 stderr 尾部（夹具进程，不依赖 dist）', async (t) => {
  const logDir = mkdtempSync(join(tmpdir(), 'lodestar-start-fail-'))
  t.after(() => rmSync(logDir, { recursive: true, force: true }))
  const fixture = join(ROOT, 'scripts/test/fixtures/fake-server-fails.mjs')
  // 先钉住 R6 测的是什么：入口就是夹具进程，不在 apps/server/dist 下——CI 没有 build 也成立。
  assert.equal(fixture.includes('apps/server/dist'), false)

  await assert.rejects(
    () =>
      startServer({
        root: ROOT,
        caseId: 'bad-capset',
        tempRoot: logDir,
        entry: fixture,
        capsetDir: join(logDir, 'no-such-capset'),
        stubUrl: 'http://127.0.0.1:1',
        model: { MODEL_BASE_URL: 'http://127.0.0.1:1/v1', MODEL_API_KEY: 'x', MODEL_ID: 'x' },
      }),
    (error) => {
      assert.match(error.message, /stderr/)
      assert.match(error.message, /CAPSET_DIR 不存在（夹具进程自报）/)
      return true
    }
  )
  // 起不来的那次也要清场：临时库目录不许留下，否则失败多了 temp 里全是无人认领的库。
  assert.deepEqual(readdirSync(logDir), [])
})

test('R6b 入口不存在 → 可读错误点名入口路径与构建提示，且不留临时目录', async (t) => {
  const logDir = mkdtempSync(join(tmpdir(), 'lodestar-no-entry-'))
  t.after(() => rmSync(logDir, { recursive: true, force: true }))
  const tempRoot = join(logDir, 'tmp')
  mkdirSync(tempRoot)
  const missing = join(logDir, 'no-such-dist', 'main.js')

  await assert.rejects(
    () =>
      startServer({
        root: ROOT,
        caseId: 'no-entry',
        tempRoot,
        entry: missing,
        stubUrl: 'http://127.0.0.1:1',
        model: { MODEL_BASE_URL: 'http://127.0.0.1:1/v1', MODEL_API_KEY: 'x', MODEL_ID: 'x' },
      }),
    (error) => {
      assert.match(error.message, /服务入口不存在/)
      assert.ok(error.message.includes(missing), '必须点名入口路径')
      assert.match(error.message, /pnpm --filter @eosway\/lodestar-server build/)
      assert.doesNotMatch(error.message, /Cannot find module/)
      return true
    }
  )
  // 入口缺失在造临时目录之前就判掉：tempRoot 下不该多出任何东西。
  assert.deepEqual(readdirSync(tempRoot), [])
})

test('startServer injects a fresh isolated confirmation secret per server when none is supplied', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'lodestar-secret-isolation-'))
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }))
  const previous = process.env.LODESTAR_CONFIRMATION_SECRET
  delete process.env.LODESTAR_CONFIRMATION_SECRET
  const fixture = writeConfirmationSecretProbe(tempRoot)
  const logs = []
  const startProbe = async (name) => {
    const probePath = join(tempRoot, `${name}.json`)
    const server = await startServer({
      root: ROOT,
      caseId: `secret-${name}`,
      tempRoot,
      entry: fixture,
      stubUrl: 'http://127.0.0.1:1',
      model: {},
      env: { EVAL_CONFIRMATION_SECRET_PROBE_PATH: probePath },
      onLog: (line) => logs.push(line),
    })
    try {
      return JSON.parse(readFileSync(probePath, 'utf8'))
    } finally {
      await server.stop()
      rmSync(server.dir, { recursive: true, force: true })
    }
  }
  try {
    const first = await startProbe('one')
    const second = await startProbe('two')
    for (const probe of [first, second]) {
      assert.equal(probe.present, true)
      assert.equal(probe.length, 64)
      assert.equal(probe.hex, true)
    }
    assert.notEqual(first.sha256, second.sha256, 'each spawned server must receive a different random secret')
    assert.equal(
      logs.some((line) => line.includes('LODESTAR_CONFIRMATION_SECRET')),
      false
    )
  } finally {
    if (previous === undefined) delete process.env.LODESTAR_CONFIRMATION_SECRET
    else process.env.LODESTAR_CONFIRMATION_SECRET = previous
  }
})

test('startServer preserves explicit confirmation secrets and never writes them to logs, probes, or metadata', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'lodestar-secret-explicit-'))
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }))
  const previous = process.env.LODESTAR_CONFIRMATION_SECRET
  const inherited = 'parent-confirmation-secret-4c2a'
  const explicit = 'eval-explicit-confirmation-secret-9f7e'
  process.env.LODESTAR_CONFIRMATION_SECRET = inherited
  const fixture = writeConfirmationSecretProbe(tempRoot)
  const startProbe = async (name, env) => {
    const probePath = join(tempRoot, `${name}.json`)
    const logs = []
    const server = await startServer({
      root: ROOT,
      caseId: `secret-${name}`,
      tempRoot,
      entry: fixture,
      stubUrl: 'http://127.0.0.1:1',
      model: {},
      env: { EVAL_CONFIRMATION_SECRET_PROBE_PATH: probePath, ...env },
      onLog: (line) => logs.push(line),
    })
    try {
      await server.flushLog()
      return {
        probeText: readFileSync(probePath, 'utf8'),
        probe: JSON.parse(readFileSync(probePath, 'utf8')),
        logText: readFileSync(server.logPath, 'utf8'),
        stderr: server.getStderr(),
        metadata: JSON.stringify(server),
        logs,
      }
    } finally {
      await server.stop()
      rmSync(server.dir, { recursive: true, force: true })
    }
  }
  try {
    const explicitRun = await startProbe('explicit', { LODESTAR_CONFIRMATION_SECRET: explicit })
    assert.equal(explicitRun.probe.present, true)
    assert.equal(explicitRun.probe.length, explicit.length)
    assert.equal(explicitRun.probe.sha256, createHash('sha256').update(explicit).digest('hex'))
    assert.notEqual(explicitRun.probe.sha256, createHash('sha256').update(inherited).digest('hex'))
    for (const text of [explicitRun.probeText, explicitRun.logText, explicitRun.stderr, explicitRun.metadata]) {
      assert.equal(text.includes(explicit), false)
    }
    assert.equal(
      explicitRun.logs.some((line) => line.includes(explicit)),
      false
    )

    const inheritedRun = await startProbe('inherited', {})
    assert.equal(inheritedRun.probe.sha256, createHash('sha256').update(inherited).digest('hex'))
    for (const text of [inheritedRun.probeText, inheritedRun.logText, inheritedRun.stderr, inheritedRun.metadata]) {
      assert.equal(text.includes(inherited), false)
    }
    assert.equal(
      inheritedRun.logs.some((line) => line.includes(inherited)),
      false
    )
  } finally {
    if (previous === undefined) delete process.env.LODESTAR_CONFIRMATION_SECRET
    else process.env.LODESTAR_CONFIRMATION_SECRET = previous
  }
})

test('R7 metrics 四个数都在（成功率 0/1 也算）', () => {
  const metrics = summarize([{ passed: true }, { passed: false }, { passed: true }])
  assert.deepEqual(metrics, { total: 3, passed: 2, failed: 1, passRate: 2 / 3 })
  const allFailed = summarize([{ passed: false }])
  assert.equal(allFailed.passRate, 0)
  const empty = summarize([])
  assert.equal(empty.passRate, 0)
})

test('offline selftest guard excludes live suite and forbids real server even with model env set', async (t) => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const offlineScript = pkg.scripts['eval:selftest']
  const liveScript = pkg.scripts['eval:selftest:live']
  assert.equal(typeof offlineScript, 'string')
  assert.equal(typeof liveScript, 'string')
  assert.match(offlineScript, /scripts\/test\/\*\*\/\*\.test\.mjs/)
  assert.doesNotMatch(offlineScript, /eval-runner\.live\.mjs/)
  assert.match(liveScript, /eval-runner\.live\.mjs/)
  assert.equal('scripts/test/eval-runner.live.mjs'.endsWith('.test.mjs'), false)

  const offlineSource = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const forbiddenEnvAccess = new RegExp(['env\\.ps1', ['ENV', 'FILE'].join('_'), ['load', 'Eval', 'Env'].join('')].join('|'))
  assert.doesNotMatch(offlineSource, forbiddenEnvAccess, '默认离线测试不得加载真机环境或启动真机')
  assert.equal(process.env.LODESTAR_EVAL_SELFTEST_OFFLINE, '1')

  const previousModel = { MODEL_BASE_URL: process.env.MODEL_BASE_URL, MODEL_API_KEY: process.env.MODEL_API_KEY, MODEL_ID: process.env.MODEL_ID }
  t.after(() => {
    for (const [name, value] of Object.entries(previousModel)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  process.env.MODEL_BASE_URL = 'http://127.0.0.1:1/v1'
  process.env.MODEL_API_KEY = 'dummy'
  process.env.MODEL_ID = 'dummy'
  const model = { MODEL_BASE_URL: 'http://127.0.0.1:1/v1', MODEL_API_KEY: 'dummy', MODEL_ID: 'dummy' }
  const tempRoot = mkdtempSync(join(tmpdir(), 'lodestar-offline-guard-'))
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }))

  await assert.rejects(() => startServer({ root: ROOT, caseId: 'offline-guard', tempRoot, stubUrl: 'http://127.0.0.1:1', model }), /offline selftest guard/)
  await assert.rejects(
    () =>
      startServer({
        root: ROOT,
        caseId: 'offline-guard-explicit',
        tempRoot,
        entry: 'apps/server/dist/main.js',
        stubUrl: 'http://127.0.0.1:1',
        model,
      }),
    /offline selftest guard/
  )
  assert.deepEqual(readdirSync(tempRoot), [])
})

test('isolated selftest report paths require a unique tag and cleanup never removes formal eval reports', (t) => {
  const liveSource = readFileSync(join(ROOT, 'scripts/test/eval-runner.live.mjs'), 'utf8')
  assert.match(liveSource, /'--tag',\s*tag/)
  assert.match(liveSource, /assertIsolatedSelftestReportPath\(match\[1\], \{ root: ROOT, tag \}\)/)
  assert.match(liveSource, /removeIsolatedSelftestReport\(reportPath, \{ root: ROOT, tag \}\)/)

  const tempRoot = mkdtempSync(join(tmpdir(), 'lodestar-report-isolation-'))
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }))
  const day = '2026-12-20'
  const sha = '435eef0'
  const mode = 'fast'
  const tagA = createSelftestReportTag({ pid: 4242, now: 1000, nonce: 'aa' })
  const tagB = createSelftestReportTag({ pid: 4242, now: 1000, nonce: 'bb' })
  assert.notEqual(tagA, tagB)
  assert.match(tagA, /^selftest-4242-1000-[0-9a-f]+$/)

  const formalPath = buildEvalReportPath({ root: tempRoot, day, sha, mode })
  const isolatedA = buildEvalReportPath({ root: tempRoot, day, sha, mode, tag: tagA })
  const isolatedB = buildEvalReportPath({ root: tempRoot, day, sha, mode, tag: tagB })
  assert.notEqual(isolatedA, formalPath)
  assert.notEqual(isolatedA, isolatedB)
  assert.equal(formalPath.endsWith(`${day}-${sha}-${mode}.json`), true)
  assert.equal(isolatedA.endsWith(`${day}-${sha}-${mode}-${tagA}.json`), true)
  assert.equal(isolatedB.endsWith(`${day}-${sha}-${mode}-${tagB}.json`), true)

  mkdirSync(join(tempRoot, '.local', 'task', 'evals'), { recursive: true })
  writeFileSync(formalPath, '{"formal":true}', 'utf8')
  writeFileSync(isolatedA, '{"isolated":true}', 'utf8')
  writeFileSync(isolatedB, '{"isolated":true}', 'utf8')

  assert.equal(assertIsolatedSelftestReportPath(isolatedA, { root: tempRoot, tag: tagA }), resolve(isolatedA))
  assert.throws(() => assertIsolatedSelftestReportPath(formalPath, { root: tempRoot, tag: tagA }), /refusing report path/)
  assert.throws(() => assertIsolatedSelftestReportPath(isolatedB, { root: tempRoot, tag: tagA }), /refusing report path/)
  assert.throws(() => removeIsolatedSelftestReport(formalPath, { root: tempRoot, tag: tagA }), /refusing report path/)
  assert.throws(() => removeIsolatedSelftestReport(isolatedB, { root: tempRoot, tag: tagA }), /refusing report path/)
  assert.equal(existsSync(formalPath), true, 'formal fast report must never be deleted')
  assert.equal(existsSync(isolatedB), true, 'another selftest report must never be deleted')

  removeIsolatedSelftestReport(isolatedA, { root: tempRoot, tag: tagA })
  assert.equal(existsSync(isolatedA), false)
  assert.equal(existsSync(formalPath), true)
  assert.equal(readFileSync(formalPath, 'utf8'), '{"formal":true}')
  assert.equal(existsSync(isolatedB), true)
})
