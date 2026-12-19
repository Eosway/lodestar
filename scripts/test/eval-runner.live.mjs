/**
 * 真机端到端判据 R1–R5、R7b：仅在显式 `pnpm eval:selftest:live` 时加载并运行。
 *
 * 默认离线 selftest 的 glob 只匹配 `*.test.mjs`，不会加载本文件；本文件顶层的 env 加载与
 * 真实 server/模型调用不属于离线集合。缺少模型三件套时用例明确 skip，不伪装成通过。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { assertIsolatedSelftestReportPath, createSelftestReportTag, removeIsolatedSelftestReport, runCase, runSuite } from '../lib/eval-runner.mjs'

if (process.env.LODESTAR_EVAL_SELFTEST_OFFLINE === '1') {
  throw new Error('live selftest cannot run under the offline selftest guard')
}
delete process.env.LODESTAR_EVAL_SELFTEST_OFFLINE

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const ENV_FILE = 'D:/Code/hrkj/capset-water/.local/env.ps1'

// selftest:live 只验证 runner 与已装配产物，不触发 ensureBuilt 重建 apps/server/dist；
// R7b 子进程继承该环境变量。构建新鲜度由 eval 的 needsBuild 分支单独负责。
process.env.LODESTAR_EVAL_SKIP_BUILD = '1'

/** 从 env 文件里读模型三件套与 capset；已经设了的不覆盖（外部显式设置优先）。 */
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
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-run-live-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const casesDir = join(root, 'cases')
  const fixturesDir = join(root, 'fixtures')
  mkdirSync(casesDir)
  mkdirSync(fixturesDir)
  writeFileSync(join(fixturesDir, 'routes.json'), JSON.stringify({ routes }, null, 2))
  for (const spec of cases) writeFileSync(join(casesDir, `${spec.id}.json`), JSON.stringify(spec, null, 2))
  return { root, casesDir, fixturesDir, tempRoot: join(root, 'db') }
}

const MINIMAL = { id: 'r-min', group: 'A', turns: [{ input: '只回答两个字：收到' }], expect: { status: 'completed', runsInTurn: 1 } }

// ---------------------------------------------------------------- 真机端到端

test('R1 single case passes end to end with a fresh conversation and server', { skip: SKIP_MODEL }, async (t) => {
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

test('R2 hitting an unrecorded route fails with fixture_missing evidence', { skip: SKIP_MODEL }, async (t) => {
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

test('R3 timeoutMs 1 fails by poll timeout rather than assertion failure', { skip: SKIP_MODEL }, async (t) => {
  const spec = { ...MINIMAL, id: 'r-timeout', timeoutMs: 1 }
  const tree = makeCaseTree(t, { cases: [spec], routes: [] })
  const [result] = await runSuite([spec], { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot, concurrency: 1 })

  assert.equal(result.passed, false)
  const failure = result.failures[0]
  assert.equal(failure.key, 'run', `超时必须是 run 级失败，实际 ${JSON.stringify(result.failures)}`)
  assert.match(failure.reason, /poll timeout after \d+ms, last status=/)
  assert.doesNotMatch(failure.reason, /expect\./)
})

test('R4 running the same case twice gets two fresh databases', { skip: SKIP_MODEL }, async (t) => {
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

test('R5 concurrency 2 and 1 produce the same result set', { skip: SKIP_MODEL }, async (t) => {
  const specs = [MINIMAL, { ...MINIMAL, id: 'r-min-2' }]
  const tree = makeCaseTree(t, { cases: specs, routes: [] })
  const serial = await runSuite(specs, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: tree.tempRoot, concurrency: 1 })
  const parallel = await runSuite(specs, { root: ROOT, fixturesDir: tree.fixturesDir, tempRoot: join(tree.tempRoot, 'p'), concurrency: 2 })

  const shape = (results) => results.map((result) => `${result.id}:${result.passed}`).sort()
  assert.deepEqual(shape(parallel), shape(serial))
})

test('R7b CLI fast writes isolated tagged report JSON with metrics and cases, exit 0', { skip: SKIP_MODEL }, async (t) => {
  const tree = makeCaseTree(t, { cases: [MINIMAL], routes: [] })
  const tag = createSelftestReportTag()
  const cli = spawnSync(
    process.execPath,
    [join(ROOT, 'scripts/eval.mjs'), '--fast', '--cases', tree.casesDir, '--only', 'r-min', '--concurrency', '1', '--tag', tag],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env },
      timeout: 240_000,
    }
  )

  const match = /汇总已写入 (.+\.json)/.exec(cli.stdout)
  assert.ok(match, `${cli.stdout}\n${cli.stderr}`)
  const reportPath = assertIsolatedSelftestReportPath(match[1], { root: ROOT, tag })
  t.after(() => removeIsolatedSelftestReport(reportPath, { root: ROOT, tag }))
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`)
  assert.match(reportPath, new RegExp(`-${tag}\\.json$`))
  const formalPath = reportPath.slice(0, -`-${tag}.json`.length) + '.json'
  assert.notEqual(resolve(reportPath), resolve(formalPath), 'selftest R7b 报告不能是未带 tag 的正式 fast 报告')

  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  assert.equal(report.headSha.length > 0, true)
  assert.equal(typeof report.buildAt, 'string')
  assert.equal(report.metrics.total, 1)
  assert.equal(report.metrics.passed, 1)
  assert.equal(report.metrics.failed, 0)
  assert.equal(report.metrics.passRate, 1)
  assert.equal(report.cases[0].passed, true)
  assert.equal(statSync(reportPath).size > 100, true)
})
