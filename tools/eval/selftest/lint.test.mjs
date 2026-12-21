/**
 * lint 的判据 L1–L5。每个用例都在 `mkdtemp` 出来的临时目录里造 case 与夹具：
 * 不往仓里塞测试数据，也不依赖任何真实 capset。
 *
 * 除了纯函数 `lintCases`，L1 还额外跑一次真实 CLI（子进程）确认 exit code 与那行 ok 文案——
 * 「函数对了但入口没接上」是这类工具最常见的假绿。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { lintCases } from '../cli/index.mjs'

const EVAL_CLI = fileURLToPath(new URL('../cli/index.mjs', import.meta.url))

/** 造一个临时根目录：`<root>/cases/*.json` + `<root>/fixtures/routes.json`。 */
function makeTree(t, { cases, routes }) {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-lint-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'cases'))
  if (routes !== undefined) {
    mkdirSync(join(root, 'fixtures'))
    writeFileSync(join(root, 'fixtures', 'routes.json'), JSON.stringify({ routes }, null, 2))
  }
  for (const [name, value] of Object.entries(cases)) {
    writeFileSync(join(root, 'cases', `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  }
  return { root, casesDir: join(root, 'cases'), fixturesDir: join(root, 'fixtures') }
}

const VALID_ROUTES = [
  // 空 query 必须显式 `wildcard: true`（见 checkRoutesFile）：这里两条都是整串路径，另加一条支撑路由覆盖两种写法。
  { method: 'GET', path: '/alert/data/list?current=1&pageSize=20', times: 1, response: { status: 200, body: { error: 0, result: { total: 0 } } } },
  { method: 'POST', path: '/device/add', times: 1, response: { status: 200, body: { error: 0 } } },
  { method: 'GET', path: '/regions/tree', wildcard: true, support: true, times: 2, response: { status: 200, body: { error: 0, result: [] } } },
]

/** 三个合法 case：单轮、多轮、带 actions。 */
const VALID_CASES = {
  'a-single': {
    id: 'a-single',
    group: 'A',
    turns: [{ input: '查一下 3 号泵站的报警' }],
    expect: { toolsMustCall: ['alarm.search'], replyMustNotContain: ['执行出错'] },
  },
  'b-multi': {
    id: 'b-multi',
    group: 'B',
    holdout: false,
    turns: [{ input: '查一下 3 号泵站的报警' }, { input: '那 4 号呢' }],
    expect: { status: 'completed', runsInTurn: 2, replyMustContain: ['4 号'] },
  },
  'c-approval': {
    id: 'c-approval',
    group: 'C',
    // `actions` 属于 turn，不是 case 顶层：写在顶层时跑批器读不到，lint 必须报（L1c 验的就是这条）。
    turns: [{ input: '新增一台设备，SN 是 LODESTAR-E2E-001', actions: [{ on: 'pendingApproval', decision: 'reject' }] }],
    expect: { toolsMustCall: ['device.add'], status: 'completed' },
  },
}

test('L1 三个合法 case（含多轮、含 actions）→ 无错误，CLI exit 0 且打印 ok 行', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, { cases: VALID_CASES, routes: VALID_ROUTES })

  const result = lintCases({ casesDir, fixturesDir })
  assert.deepEqual(result.errors, [])
  assert.equal(result.caseCount, 3)
  assert.equal(result.fixtureCount, 3)

  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(cli.stdout.trim(), 'eval lint ok: 3 cases, 3 fixtures')
})

test('L1b 夹具默认位置是 <cases>/../fixtures（不传 --fixtures 也能过）', (t) => {
  const { casesDir } = makeTree(t, { cases: VALID_CASES, routes: VALID_ROUTES })
  const result = lintCases({ casesDir })
  assert.deepEqual(result.errors, [])
  assert.equal(result.fixtureCount, 3)
})

test('L2 重复 id → exit 1 且指明文件名', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: {
      'a-single': VALID_CASES['a-single'],
      'z-dup': { ...VALID_CASES['b-multi'], id: 'a-single' },
    },
    routes: VALID_ROUTES,
  })

  const result = lintCases({ casesDir, fixturesDir })
  const idErrors = result.errors.filter((error) => error.key === 'id')
  assert.ok(idErrors.length > 0, '必须报 id 相关错误')
  assert.ok(
    idErrors.some((error) => error.file === 'z-dup.json' && error.reason.includes('a-single')),
    `重复 id 的错误应点名冲突的另一处：${JSON.stringify(idErrors)}`
  )

  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir, '--fixtures', fixturesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /case z-dup\.json: id:/)
})

test('L3 拼错键 replyMustContains → exit 1 且点名该键', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: {
      ...VALID_CASES,
      'd-typo': { id: 'd-typo', group: 'D', turns: [{ input: '查一下报警' }], expect: { replyMustContains: ['4 号'] } },
    },
    routes: VALID_ROUTES,
  })

  const result = lintCases({ casesDir, fixturesDir })
  const typo = result.errors.find((error) => error.key === 'expect.replyMustContains')
  assert.ok(typo, `必须点名拼错的键：${JSON.stringify(result.errors)}`)
  assert.equal(typo.file, 'd-typo.json')
  assert.match(typo.reason, /未知断言键/)

  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir, '--fixtures', fixturesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /expect\.replyMustContains: 未知断言键/)
})

test('L3b 一次报全：三个文件各错一处，错误条数不塌缩', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: {
      'a-single': { ...VALID_CASES['a-single'], group: 'Z' },
      'b-multi': { ...VALID_CASES['b-multi'], turns: [] },
      'c-approval': {
        ...VALID_CASES['c-approval'],
        turns: [{ ...VALID_CASES['c-approval'].turns[0], actions: [{ on: 'pendingApproval', decision: 'maybe' }] }],
      },
    },
    routes: VALID_ROUTES,
  })

  const result = lintCases({ casesDir, fixturesDir })
  assert.deepEqual(result.errors.map((error) => `${error.file}:${error.key}`).sort(), [
    'a-single.json:group',
    'b-multi.json:turns',
    'c-approval.json:turns[0].actions[0].decision',
  ])
})

test('L4 缺夹具目录 → exit 1', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, { cases: VALID_CASES })

  const result = lintCases({ casesDir, fixturesDir })
  const fixtureError = result.errors.find((error) => error.file === 'fixtures')
  assert.ok(fixtureError, '必须报夹具目录缺失')
  assert.match(fixtureError.reason, /目录不存在/)

  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /case fixtures: fixtures: 目录不存在/)
})

test('L5 times: 0 → exit 1', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: VALID_CASES,
    routes: [{ method: 'GET', path: '/alert/data/list', wildcard: true, times: 0, response: { status: 200, body: { error: 0 } } }],
  })

  const result = lintCases({ casesDir, fixturesDir })
  const timesError = result.errors.find((error) => error.key === 'routes[0].times')
  assert.ok(timesError, `必须报 times：${JSON.stringify(result.errors)}`)
  assert.match(timesError.reason, /正整数/)

  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir, '--fixtures', fixturesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
})

test('L6 其它硬约束：status 非法、runsInTurn 非正、path 不以 / 开头、status 越界', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: {
      'a-single': { ...VALID_CASES['a-single'], expect: { status: 'done', runsInTurn: 0 } },
    },
    routes: [{ method: 'GET', path: 'alert/data/list', wildcard: true, times: 1, response: { status: 700, body: {} } }],
  })

  const keys = lintCases({ casesDir, fixturesDir })
    .errors.map((error) => error.key)
    .sort()
  assert.deepEqual(keys, ['expect.runsInTurn', 'expect.status', 'routes[0].path', 'routes[0].response.status'])
})

test('L8 wildcard 硬约束：空 query 必须写、带参数不许写、支撑路由必须带', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: VALID_CASES,
    routes: [
      // ① 空 query 没写 wildcard → 必须报
      { method: 'GET', path: '/regions/tree', times: 1, response: { status: 200, body: {} } },
      // ② 带了具体参数却写 wildcard → 必须报
      { method: 'GET', path: '/PumpWarningData', query: { deviceCode: 'SN-4' }, wildcard: true, times: 1, response: { status: 200, body: {} } },
      // ③ support:true 但没写 wildcard → 必须报
      { method: 'GET', path: '/alert/rule/list', support: true, times: 1, response: { status: 200, body: {} } },
    ],
  })

  const errors = lintCases({ casesDir, fixturesDir }).errors.filter((error) => error.key.endsWith('.wildcard') || error.key.endsWith('.support'))
  const keys = errors.map((error) => error.key).sort()
  assert.deepEqual(keys, ['routes[0].wildcard', 'routes[1].wildcard', 'routes[2].support', 'routes[2].wildcard'])
  assert.match(errors.find((error) => error.key === 'routes[0].wildcard').reason, /必须显式写 "wildcard": true/)
  assert.match(errors.find((error) => error.key === 'routes[1].wildcard').reason, /只有空 query 的路由才允许 wildcard/)
})

test('L7 非法 JSON 的 case 不会中断扫描（其余文件照报）', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: { 'a-single': '{ not json', 'b-multi': { ...VALID_CASES['b-multi'], group: 'Z' } },
    routes: VALID_ROUTES,
  })

  const keys = lintCases({ casesDir, fixturesDir })
    .errors.map((error) => `${error.file}:${error.key}`)
    .sort()
  assert.deepEqual(keys, ['a-single.json:json', 'b-multi.json:group'])
})

/** A4：`actions` 的三种坏形状必须报错并 exit 1；写对位置时同一条 case 必须放行。 */
const BAD_ACTIONS = {
  'on-typo': { input: '新增一台设备', actions: [{ on: 'pendingApprovals', decision: 'reject' }] },
  'decision-out': { input: '新增一台设备', actions: [{ on: 'pendingApproval', decision: 'deny' }] },
  'empty-array': { input: '新增一台设备', actions: [] },
}

test('A4 三种坏 actions 形状 → 各报一条错，CLI exit 1 且点名 turns[0].actions', (t) => {
  for (const [name, turn] of Object.entries(BAD_ACTIONS)) {
    const { casesDir, fixturesDir } = makeTree(t, {
      cases: { [name]: { id: name, group: 'C', turns: [turn], expect: {} } },
      routes: VALID_ROUTES,
    })

    const errors = lintCases({ casesDir, fixturesDir }).errors
    assert.equal(errors.length, 1, `${name} 应恰好报一条：${JSON.stringify(errors)}`)
    assert.match(errors[0].key, /^turns\[0\]\.actions/)

    const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir, '--fixtures', fixturesDir], { encoding: 'utf8' })
    assert.equal(cli.status, 1, `${name} 必须 exit 1`)
    assert.match(cli.stderr, /turns\[0\]\.actions/)
  }
})

test('A4b actions 写在 case 顶层（踩坑形状）→ 必须报，而不是静默忽略', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: {
      'c-misplaced': {
        id: 'c-misplaced',
        group: 'C',
        turns: [{ input: '新增一台设备' }],
        actions: [{ on: 'pendingApproval', decision: 'reject' }],
        expect: {},
      },
    },
    routes: VALID_ROUTES,
  })

  const errors = lintCases({ casesDir, fixturesDir }).errors
  assert.equal(errors.length, 1, JSON.stringify(errors))
  assert.equal(errors[0].key, 'actions')
  assert.match(errors[0].reason, /turns\[\] 里/)
})

test('A4c turn 里拼错键（actons）→ 必须报', (t) => {
  const { casesDir, fixturesDir } = makeTree(t, {
    cases: { 'c-typo': { id: 'c-typo', group: 'C', turns: [{ input: '新增一台设备', actons: [] }], expect: {} } },
    routes: VALID_ROUTES,
  })

  const errors = lintCases({ casesDir, fixturesDir }).errors
  assert.equal(errors.length, 1, JSON.stringify(errors))
  assert.equal(errors[0].key, 'turns[0].actons')
})
