/**
 * runner 的判据 R1–R7。分两层：
 *
 * - **不依赖模型的**（判分、新鲜度、端口、就绪超时）：永远跑，任何机器上都能给结论。
 * - **真机端到端**（R1–R7 的主体）：需要 `MODEL_BASE_URL`/`MODEL_API_KEY`/`MODEL_ID`。
 *   缺失时**跳过并写明原因**，不伪装成通过——`node --test` 的输出里 skip 与 pass 是两件事。
 *
 * 真机用例的最小输入刻意选「零工具」的短句：R1 验的是流水线跑通，不是模型水平；
 * 让它调用工具只会把 5 秒的用例拖成 15 秒，并且引入「模型今天想调什么」的不可控。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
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
  runCase,
  runSuite,
  summarize,
  startServer,
} from '../lib/eval-runner.mjs'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const ENV_FILE = 'D:/Code/hrkj/capset-water/.local/env.ps1'

// selftest 只验证 runner 与已装配产物，不触发 ensureBuilt 重建 apps/server/dist；
// R7b 子进程继承该环境变量。构建新鲜度由 eval 的 needsBuild 分支单独负责。
process.env.LODESTAR_EVAL_SKIP_BUILD = '1'

/** 从 env.ps1 里读模型三件套与 capset；已经设了的不覆盖（外部显式设置优先）。 */
function loadEvalEnv() {
  if (!existsSync(ENV_FILE)) return
  for (const match of readFileSync(ENV_FILE, 'utf8').matchAll(/^\s*\$env:([A-Za-z0-9_]+)\s*=\s*(.+)$/gm)) {
    const key = match[1]
    if ((process.env[key] ?? '').length === 0) process.env[key] = match[2].trim().replace(/^'(.*)'$/, '$1')
  }
}
loadEvalEnv()

const MODEL_READY = ['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID'].every((name) => (process.env[name] ?? '').length > 0)
const SKIP_MODEL = MODEL_READY ? false : '缺少 MODEL_BASE_URL/MODEL_API_KEY/MODEL_ID：真机判据未跑'

/** 造一个 case 目录 + 夹具目录（都在临时根下）。 */
function makeCaseTree(t, { cases, routes }) {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-run-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const casesDir = join(root, 'cases')
  const fixturesDir = join(root, 'fixtures')
  mkdirSync(casesDir)
  mkdirSync(fixturesDir)
  writeFileSync(join(fixturesDir, 'routes.json'), JSON.stringify({ routes }, null, 2))
  for (const spec of cases) writeFileSync(join(casesDir, `${spec.id}.json`), JSON.stringify(spec, null, 2))
  return { root, casesDir, fixturesDir, tempRoot: join(root, 'db') }
}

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

const MINIMAL = { id: 'r-min', group: 'A', turns: [{ input: '只回答两个字：收到' }], expect: { status: 'completed', runsInTurn: 1 } }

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

// ---------------------------------------------------------------- 真机端到端

test('R1 单 case 端到端绿（最小 case + 空夹具）', { skip: SKIP_MODEL }, async (t) => {
  const tree = makeCaseTree(t, { cases: [MINIMAL], routes: [] })
  const logs = []
  const result = await runCase(MINIMAL, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot, onLog: (line) => logs.push(line) })

  assert.equal(result.passed, true, JSON.stringify(result.failures))
  assert.deepEqual(result.statuses, ['completed'])
  assert.equal(result.freshDb, true)
  assert.match(result.conversationId, /^conv_/, 'conversationId 必须由 N10 创建并返回')
  assert.ok(
    logs.some((line) => line.includes('fresh db')),
    '必须记 fresh db'
  )
  assert.ok(
    logs.some((line) => line.includes('N10')),
    '必须经 N10 创建产品会话'
  )
})

test('R2 指向未录路由 → 失败且留证含 fixture_missing', { skip: SKIP_MODEL }, async (t) => {
  const spec = { id: 'r-miss', group: 'A', turns: [{ input: '查一下 3 号泵站的报警' }], expect: { toolsMustCall: ['alarm.search'] } }
  // 只录一条永远对不上的路由：模型必然发出别的 query，于是必然 miss。
  const tree = makeCaseTree(t, {
    cases: [spec],
    routes: [{ method: 'GET', path: '/device?current=1&pageSize=1', times: 1, response: { status: 200, body: { error: 0 } } }],
  })
  const result = await runCase(spec, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot })

  assert.equal(result.passed, false, '夹具漏配不许判绿')
  const fixtureFailures = result.failures.filter((failure) => failure.key === 'fixture')
  assert.ok(fixtureFailures.length > 0, JSON.stringify(result.failures))
  assert.match(fixtureFailures[0].reason, /fixture_missing: GET /)

  assert.ok(result.evidenceDir !== undefined, '失败必须留证')
  for (const name of ['case.json', 'entries.json', 'turns.json', 'stub.json', 'approvals.json', 'inputs.json', 'server.log']) {
    assert.ok(existsSync(join(result.evidenceDir, name)), `证据缺 ${name}`)
  }
  assert.equal(existsSync(join(result.evidenceDir, 'items.json')), false, '不再写旧 items.json')
  const stub = JSON.parse(readFileSync(join(result.evidenceDir, 'stub.json'), 'utf8'))
  assert.ok(stub.misses.length > 0)
})

test('R3 timeoutMs: 1 → 失败原因是轮询超时，不是断言失败', { skip: SKIP_MODEL }, async (t) => {
  const spec = { ...MINIMAL, id: 'r-timeout', timeoutMs: 1 }
  const tree = makeCaseTree(t, { cases: [spec], routes: [] })
  const [result] = await runSuite([spec], { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot, concurrency: 1 })

  assert.equal(result.passed, false)
  const failure = result.failures[0]
  assert.equal(failure.key, 'run', `超时必须是 run 级失败，实际 ${JSON.stringify(result.failures)}`)
  assert.match(failure.reason, /poll timeout after \d+ms, last status=/)
  assert.doesNotMatch(failure.reason, /expect\./)
})

test('R4 同一 case 连跑 2 次：两次都是 fresh db，库路径不同', { skip: SKIP_MODEL }, async (t) => {
  const tree = makeCaseTree(t, { cases: [MINIMAL], routes: [] })
  const logs = []
  const first = await runCase(MINIMAL, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot, onLog: (line) => logs.push(line) })
  const second = await runCase(MINIMAL, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot, onLog: (line) => logs.push(line) })

  assert.notEqual(first.dbPath, second.dbPath)
  assert.notEqual(first.conversationId, second.conversationId, '两次运行各自经 N10 新建产品会话')
  assert.equal(logs.filter((line) => line.includes('fresh db')).length, 2)
  assert.equal(first.freshDb && second.freshDb, true)
  // keepTemp=false 时临时目录已删：下一次绝不会读到上一次的库。
  assert.equal(existsSync(dirname(first.dbPath)), false, 'keepTemp=false 时临时库目录必须删掉')
})

test('R5 --concurrency 2 与 1 的结果集一致', { skip: SKIP_MODEL }, async (t) => {
  const specs = [MINIMAL, { ...MINIMAL, id: 'r-min-2' }]
  const tree = makeCaseTree(t, { cases: specs, routes: [] })
  const serial = await runSuite(specs, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot, concurrency: 1 })
  const parallel = await runSuite(specs, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: join(tree.tempRoot, 'p'), concurrency: 2 })

  const shape = (results) => results.map((result) => `${result.id}:${result.passed}`).sort()
  assert.deepEqual(shape(parallel), shape(serial))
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

test('R7b CLI --fast 写出含 metrics 与 cases 的报告 JSON，exit 0', { skip: SKIP_MODEL }, async (t) => {
  const tree = makeCaseTree(t, { cases: [MINIMAL], routes: [] })
  const cli = spawnSync(process.execPath, [join(ROOT, 'scripts/eval.mjs'), '--fast', '--cases', tree.casesDir, '--only', 'r-min', '--concurrency', '1'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env },
    timeout: 240_000,
  })
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`)

  const match = /汇总已写入 (.+\.json)/.exec(cli.stdout)
  assert.ok(match, cli.stdout)
  t.after(() => rmSync(match[1], { force: true }))
  const report = JSON.parse(readFileSync(match[1], 'utf8'))
  assert.equal(report.headSha.length > 0, true)
  assert.equal(typeof report.buildAt, 'string')
  assert.equal(report.metrics.total, 1)
  assert.equal(report.metrics.passed, 1)
  assert.equal(report.metrics.failed, 0)
  assert.equal(report.metrics.passRate, 1)
  assert.equal(report.cases[0].passed, true)
  assert.equal(statSync(match[1]).size > 100, true)
})
