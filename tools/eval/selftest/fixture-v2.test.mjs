import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FixtureValidationError, normalizeFixtureV2, validateFixtureV2 } from '../domain/fixture-v2.mjs'
import { createStatefulStub } from '../runtime/stub-v2.mjs'
import { lintCasesV2 as lintCases } from '../runtime/case-v2.mjs'

const FIXED_NOW = '2026-12-20T02:00:00.000Z'
const EVAL_CLI = fileURLToPath(new URL('../cli/index.mjs', import.meta.url))
const V2_LINT_CASE = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/eval-case-v2/cases/b-two-turns.json', import.meta.url)), 'utf8'))

function makeFixture() {
  return {
    schemaVersion: 2,
    fixtureId: 'eval-fixture-v2-min',
    clock: { now: FIXED_NOW },
    resources: {
      devices: [
        { id: 1001, sn: 'SN-1', type: 2, state: 0 },
        { id: 1002, sn: 'SN-2', type: 2, state: 1 },
        { id: 1003, sn: 'SN-3', type: 1, state: 0 },
      ],
    },
    routes: [
      {
        id: 'device.list',
        operation: 'query',
        method: 'GET',
        path: '/device/list',
        resource: 'devices',
        filter: {
          sn: { field: 'sn', type: 'string' },
          type: { field: 'type', type: 'integer', required: true },
        },
        pagination: { pageParam: 'current', sizeParam: 'pageSize', defaultPage: 1, defaultSize: 10, maxSize: 50 },
        response: {
          status: 200,
          body: {
            error: 0,
            result: { list: { $items: true }, total: { $total: true }, current: { $page: true }, pageSize: { $pageSize: true } },
            serverTime: { $clock: true },
          },
        },
      },
      {
        id: 'device.add',
        operation: 'insert',
        method: 'POST',
        path: '/device/add',
        resource: 'devices',
        record: {
          id: { generate: 'increment', start: 1004 },
          sn: { from: 'body', name: 'sn', type: 'string' },
          type: { from: 'body', name: 'type', type: 'integer' },
          state: { from: 'body', name: 'state', type: 'integer', required: false },
          createdAt: { from: 'clock' },
          source: { const: 'eval' },
        },
        unique: ['id', 'sn'],
        response: { status: 201, body: { error: 0, result: { device: { $record: true } }, serverTime: { $clock: true } } },
      },
      {
        id: 'device.delete',
        operation: 'delete',
        method: 'DELETE',
        path: '/device/:id',
        resource: 'devices',
        match: { id: { from: 'path', name: 'id', type: 'integer' } },
        response: { status: 200, body: { error: 0, result: { deleted: { $deleted: true } } } },
      },
      {
        id: 'device.delete-by-state',
        operation: 'delete',
        method: 'DELETE',
        path: '/device/state/:state',
        resource: 'devices',
        match: { state: { from: 'path', name: 'state', type: 'integer' } },
        response: { status: 200, body: { error: 0, result: { deleted: { $deleted: true } } } },
      },
    ],
  }
}

async function startV2(t, document = makeFixture()) {
  const stub = createStatefulStub(document)
  await stub.ready
  t.after(() => stub.close())
  return stub
}

async function requestJson(stub, path, init) {
  const response = await fetch(`${stub.url}${path}`, init)
  return { status: response.status, body: await response.json() }
}

function jsonBody(method, value) {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }
}

function rawRequest(stub, rawPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const target = new URL(stub.url)
    const req = httpRequest({ hostname: target.hostname, port: target.port, path: rawPath, method }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, body: text.length === 0 ? undefined : JSON.parse(text) })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

test('V2-fixture: valid document passes and normalizes into independent state', () => {
  const document = makeFixture()
  assert.deepEqual(validateFixtureV2(document), { ok: true, issues: [] })
  const normalized = normalizeFixtureV2(document)
  assert.equal(normalized.fixtureId, 'eval-fixture-v2-min')
  assert.equal(normalized.clock.now, FIXED_NOW)
  assert.equal(normalized.resources.get('devices').length, 3)
  normalized.resources.get('devices')[0].sn = 'MUTATED'
  assert.equal(document.resources.devices[0].sn, 'SN-1')
})

test('V2-fixture: legacy times/support/wildcard/query keys are rejected with explicit paths', () => {
  for (const [key, value] of [
    ['times', 1],
    ['support', true],
    ['wildcard', true],
    ['query', { sn: 'SN-1' }],
  ]) {
    const document = makeFixture()
    document.routes[0][key] = value
    const result = validateFixtureV2(document)
    assert.equal(result.ok, false)
    const issue = result.issues.find((item) => item.path === `routes[0].${key}`)
    assert.ok(issue, `expected legacy issue for ${key}`)
    assert.equal(issue.code, 'legacy_field')
    assert.match(issue.message, /forbidden|legacy|unknown/)
  }

  const topLevel = makeFixture()
  topLevel.support = true
  topLevel.times = 3
  const topIssues = validateFixtureV2(topLevel).issues
  assert.ok(topIssues.some((item) => item.path === '$.support' && item.code === 'legacy_field'))
  assert.ok(topIssues.some((item) => item.path === '$.times' && item.code === 'legacy_field'))
})

test('V2-fixture: malformed schema, clock, resources, and routes report all semantic issues', () => {
  const document = makeFixture()
  document.schemaVersion = 3
  document.fixtureId = ''
  document.clock.now = '2026-12-20 02:00:00'
  document.resources.devices[1] = 'not-an-object'
  document.routes[0].path = '/device/list?type=2'
  document.routes[0].filter.type.type = 'decimal'
  document.routes[0].pagination = { pageParam: 'sn', sizeParam: 'sn', defaultPage: 0, defaultSize: 20, maxSize: 10 }
  document.routes[0].response.body.result.list = { $unknown: true }
  document.routes[1].method = 'PUT'
  document.routes[1].record.sn = { from: 'body', name: 'sn', type: 'uuid' }
  document.routes[1].unique = ['missingField']
  document.routes[2].match = { state: { from: 'query', name: 'state', type: 'integer' } }
  const issues = validateFixtureV2(document).issues
  const paths = issues.map((item) => item.path)

  assert.ok(paths.includes('schemaVersion'))
  assert.ok(paths.includes('fixtureId'))
  assert.ok(paths.includes('clock.now'))
  assert.ok(paths.includes('resources.devices[1]'))
  assert.ok(paths.includes('routes[0].path'))
  assert.ok(paths.includes('routes[0].filter.type.type'))
  assert.ok(paths.includes('routes[0].pagination.defaultPage'))
  assert.ok(paths.includes('routes[0].response.body.result.list.$unknown'))
  assert.ok(paths.includes('routes[1].method'))
  assert.ok(paths.includes('routes[1].record.sn.type'))
  assert.ok(paths.includes('routes[1].unique[0]'))
  assert.ok(paths.includes('routes[2].path'))
})

test('V2-fixture: ambiguous paths, duplicate ids, bad placeholders and bad insert/delete specs fail', () => {
  const document = makeFixture()
  document.routes.push({
    id: 'device.add',
    operation: 'insert',
    method: 'POST',
    path: '/device/add',
    resource: 'devices',
    record: { id: { generate: 'increment', start: 1 } },
    unique: ['id'],
    response: { status: 200, body: {} },
  })
  document.routes[0].response.body = { error: 0 }
  document.routes[1].response.body = { error: 0, result: { total: { $total: true } } }
  document.routes[2].match = { id: { from: 'query', name: 'id', type: 'integer' } }
  document.routes[2].path = '/device/:id/:unused'
  document.routes[3].path = '/device/state/:state/'
  const issues = validateFixtureV2(document).issues
  const byPath = (path) => issues.find((item) => item.path === path)

  assert.ok(byPath('routes[4].id'))
  assert.ok(byPath('routes[4].path'))
  assert.ok(byPath('routes[0].response.body'))
  assert.ok(byPath('routes[1].response.body.result.total.$total'))
  assert.ok(byPath('routes[2].path'))
  assert.ok(byPath('routes[3].path'))
})

test('V2-fixture: createStatefulStub rejects malformed v2, unsupported version, and record mode before listening', async (t) => {
  const invalid = makeFixture()
  invalid.routes[0].times = 1
  assert.throws(
    () => createStatefulStub(invalid),
    (error) => error instanceof FixtureValidationError && error.issues.some((item) => item.path === 'routes[0].times')
  )
  assert.throws(
    () => createStatefulStub({ schemaVersion: 1, routes: [] }),
    (error) => error instanceof FixtureValidationError && error.issues.some((item) => item.code === 'unsupported_version')
  )
  assert.throws(() => createStatefulStub(makeFixture(), { record: 'http://127.0.0.1:1' }), /does not support record mode/)
  const stub = createStatefulStub(makeFixture())
  await stub.ready
  t.after(() => stub.close())
  assert.throws(() => stub.exportRecording(), /does not support recording/)
  assert.throws(() => stub.serializeRecording(), /does not support recording/)
})

test('V2-stub: query filters, pagination and fixed clock answer from initial state', async (t) => {
  const stub = await startV2(t)

  const page1 = await requestJson(stub, '/device/list?type=2&current=1&pageSize=1')
  assert.equal(page1.status, 200)
  assert.deepEqual(page1.body, {
    error: 0,
    result: { list: [{ id: 1001, sn: 'SN-1', type: 2, state: 0 }], total: 2, current: 1, pageSize: 1 },
    serverTime: FIXED_NOW,
  })

  const page2 = await requestJson(stub, '/device/list?type=2&current=2&pageSize=1')
  assert.deepEqual(page2.body.result.list, [{ id: 1002, sn: 'SN-2', type: 2, state: 1 }])
  assert.equal(page2.body.result.total, 2)
  assert.equal(page2.body.result.current, 2)

  const filtered = await requestJson(stub, '/device/list?type=2&sn=SN-2')
  assert.deepEqual(filtered.body.result.list, [{ id: 1002, sn: 'SN-2', type: 2, state: 1 }])
  assert.equal(filtered.body.result.total, 1)

  const empty = await requestJson(stub, '/device/list?type=9')
  assert.deepEqual(empty.body.result.list, [])
  assert.equal(empty.body.result.total, 0)
  assert.equal(stub.clock.now, FIXED_NOW)
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1002, 1003]
  )
})

test('V2-stub: query rejects unexpected, duplicate, missing, or ill-typed parameters and bad pagination', async (t) => {
  const stub = await startV2(t)
  const cases = [
    ['/device/list?type=2&bogus=1', /unexpected query parameter "bogus"/],
    ['/device/list?type=2&type=2', /duplicate query parameter "type"/],
    ['/device/list?sn=SN-1', /missing required query parameter "type"/],
    ['/device/list?type=abc', /must be integer/],
    ['/device/list?type=2&current=0', /positive integer/],
    ['/device/list?type=2&pageSize=51', /must not exceed 50/],
  ]
  for (const [path, pattern] of cases) {
    const response = await requestJson(stub, path)
    assert.equal(response.status, 400, path)
    assert.equal(response.body.error, 'fixture_invalid_request', path)
    assert.equal(response.body.routeId, 'device.list')
    assert.match(response.body.reason, pattern)
  }
  assert.equal(stub.snapshot().invalidRequests.length, cases.length)
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1002, 1003]
  )
})

test('V2-stub: insert commits only on success, stamps fixed clock, and is immediately query-visible', async (t) => {
  const stub = await startV2(t)

  const missing = await requestJson(stub, '/device/add', jsonBody('POST', { sn: 'SN-4' }))
  assert.equal(missing.status, 400)
  assert.match(missing.body.reason, /missing required body field "type"/)
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1002, 1003]
  )

  const badType = await requestJson(stub, '/device/add', jsonBody('POST', { sn: 'SN-4', type: '2' }))
  assert.equal(badType.status, 400)
  assert.match(badType.body.reason, /body field "type" must be integer/)

  const extra = await requestJson(stub, '/device/add', jsonBody('POST', { sn: 'SN-4', type: 2, extra: true }))
  assert.equal(extra.status, 400)
  assert.match(extra.body.reason, /unexpected body field "extra"/)

  const created = await requestJson(stub, '/device/add', jsonBody('POST', { sn: 'SN-4', type: 2, state: 0 }))
  assert.equal(created.status, 201)
  assert.deepEqual(created.body, {
    error: 0,
    result: { device: { id: 1004, sn: 'SN-4', type: 2, state: 0, createdAt: FIXED_NOW, source: 'eval' } },
    serverTime: FIXED_NOW,
  })
  assert.equal(stub.state().resources.devices.length, 4)

  const readBack = await requestJson(stub, '/device/list?type=2&sn=SN-4')
  assert.equal(readBack.status, 200)
  assert.deepEqual(readBack.body.result.list, [{ id: 1004, sn: 'SN-4', type: 2, state: 0, createdAt: FIXED_NOW, source: 'eval' }])
  assert.equal(readBack.body.result.total, 1)

  const second = await requestJson(stub, '/device/add', jsonBody('POST', { sn: 'SN-5', type: 2 }))
  assert.equal(second.status, 201)
  assert.equal(second.body.result.device.id, 1005)
  assert.equal(second.body.result.device.createdAt, FIXED_NOW)
  assert.equal(second.body.result.device.state, undefined)
})

test('V2-stub: duplicate insert fails with conflict and rolls back both record and id generator', async (t) => {
  const stub = await startV2(t)
  const conflict = await requestJson(stub, '/device/add', jsonBody('POST', { sn: 'SN-2', type: 2 }))
  assert.equal(conflict.status, 409)
  assert.deepEqual(conflict.body, {
    error: 'fixture_conflict',
    routeId: 'device.add',
    reason: 'unique_conflict',
    fields: ['sn'],
  })
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1002, 1003]
  )

  const created = await requestJson(stub, '/device/add', jsonBody('POST', { sn: 'SN-9', type: 2 }))
  assert.equal(created.status, 201)
  assert.equal(created.body.result.device.id, 1004, 'failed write must not advance the id generator')
  assert.equal(stub.snapshot().invalidRequests.length, 0)
})

test('V2-stub: delete removes exactly one record and repeating it returns not-found', async (t) => {
  const stub = await startV2(t)
  const removed = await requestJson(stub, '/device/1002', { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.body, { error: 0, result: { deleted: { id: 1002, sn: 'SN-2', type: 2, state: 1 } } })
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1003]
  )

  const missing = await requestJson(stub, '/device/1002', { method: 'DELETE' })
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.body, { error: 'fixture_not_found', routeId: 'device.delete' })

  const badPath = await requestJson(stub, '/device/not-an-int', { method: 'DELETE' })
  assert.equal(badPath.status, 400)
  assert.match(badPath.body.reason, /path parameter "id" must be integer/)
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1003]
  )
})

test('V2-stub: ambiguous delete match is rejected without mutation', async (t) => {
  const stub = await startV2(t)
  const ambiguous = await requestJson(stub, '/device/state/0', { method: 'DELETE' })
  assert.equal(ambiguous.status, 409)
  assert.deepEqual(ambiguous.body, { error: 'fixture_conflict', routeId: 'device.delete-by-state', reason: 'ambiguous_match', fields: [] })
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1002, 1003]
  )
})

test('V2-stub: unknown routes and malformed requests fail explicitly and stay counted separately', async (t) => {
  const stub = await startV2(t)
  const unknown = await requestJson(stub, '/not/declared?x=1', { method: 'OPTIONS' })
  assert.equal(unknown.status, 404)
  assert.deepEqual(unknown.body, { error: 'fixture_unknown_route', method: 'OPTIONS', path: '/not/declared?x=1' })

  const malformed = await requestJson(stub, '/device/add', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad-json' })
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.error, 'fixture_invalid_request')
  assert.equal(malformed.body.routeId, 'device.add')
  assert.match(malformed.body.reason, /valid JSON/)

  const arrayBody = await requestJson(stub, '/device/add', jsonBody('POST', []))
  assert.equal(arrayBody.status, 400)
  assert.match(arrayBody.body.reason, /JSON object/)

  const unexpectedOnAdd = await requestJson(stub, '/device/add?force=1', jsonBody('POST', { sn: 'SN-4', type: 2 }))
  assert.equal(unexpectedOnAdd.status, 400)
  assert.match(unexpectedOnAdd.body.reason, /unexpected query parameter "force"/)

  const snapshot = stub.snapshot()
  assert.deepEqual(snapshot.misses, [{ method: 'OPTIONS', path: '/not/declared?x=1' }])
  assert.equal(snapshot.invalidRequests.length, 3)
  assert.equal(snapshot.exhausts, 0)
  assert.equal(snapshot.supportHits, 0)
  assert.equal(snapshot.hits['OPTIONS /not/declared?x=1'], 1)
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.id),
    [1001, 1002, 1003]
  )
})

test('V2-stub: v2 has no replay queues or support fallback even under repeated and concurrent traffic', async (t) => {
  const stub = await startV2(t)
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) => requestJson(stub, '/device/add', jsonBody('POST', { sn: `SN-CONCURRENT-${index}`, type: 2 })))
  )
  assert.deepEqual(
    results.map((item) => item.status),
    [201, 201, 201, 201, 201]
  )
  assert.deepEqual(
    results.map((item) => item.body.result.device.id).sort((a, b) => a - b),
    [1004, 1005, 1006, 1007, 1008]
  )
  const snapshot = stub.snapshot()
  assert.equal(snapshot.exhausts, 0)
  assert.equal(snapshot.supportHits, 0)
  assert.deepEqual(snapshot.misses, [])
  assert.equal(snapshot.hits['POST /device/add'], 5)
  assert.equal(stub.state().resources.devices.length, 8)
  assert.equal(stub.state().clock.now, FIXED_NOW)
  assert.equal(stub.clock.now, FIXED_NOW)
})

function makeLintTree(t, routes) {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-v2-lint-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'cases'))
  mkdirSync(join(root, 'fixtures'))
  writeFileSync(join(root, 'cases', 'v2-case.json'), JSON.stringify({ ...V2_LINT_CASE, id: 'v2-case' }, null, 2))
  writeFileSync(join(root, 'fixtures', 'routes.json'), JSON.stringify(routes, null, 2))
  return { casesDir: join(root, 'cases'), fixturesDir: join(root, 'fixtures') }
}

test('V2-lint: fixture v2 document is accepted by lintCases and the real CLI', (t) => {
  const document = makeFixture()
  const { casesDir, fixturesDir } = makeLintTree(t, document)
  const result = lintCases({ casesDir, fixturesDir })
  assert.deepEqual(result.errors, [])
  assert.equal(result.caseCount, 1)
  assert.equal(result.fixtureCount, document.routes.length)

  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(
    cli.stdout,
    `eval lint ok: 1 cases, ${document.routes.length} fixtures\n` +
      `eval lint summary: {"totalCases":1,"versions":{"v2":1},"l2":1,"l3Core":0,"observation":0,"holdout":0,"migrationSet":1,"gateCases":0,"fixtureFiles":1,"routes":${document.routes.length},"v2Routes":${document.routes.length},"resources":1,"resourceRecords":3}\n`
  )
})

test('V2-lint: fixture v1 legacy fields inside a v2 document are hard errors, never silently routed to legacy rules', (t) => {
  const document = makeFixture()
  Object.assign(document.routes[0], { times: 1, support: true, wildcard: true, query: { sn: 'SN-1' } })
  const { casesDir, fixturesDir } = makeLintTree(t, document)
  const result = lintCases({ casesDir, fixturesDir })
  const keys = result.errors.map((error) => error.key).sort()
  assert.deepEqual(keys, ['routes[0].query', 'routes[0].support', 'routes[0].times', 'routes[0].wildcard'])
  for (const error of result.errors) assert.match(error.reason, /legacy fixture v1 field/)
  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir, '--fixtures', fixturesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /routes\[0\]\.times: legacy fixture v1 field "times" is forbidden/)
})

test('V2-lint: malformed fixture v2 reports every issue with stable paths instead of crashing', (t) => {
  const document = makeFixture()
  delete document.fixtureId
  document.clock.now = '2026-12-20 10:00:00'
  document.unexpectedRoot = true
  document.routes[0].times = 1
  document.routes[1].response.status = 500
  const { casesDir, fixturesDir } = makeLintTree(t, document)
  const result = lintCases({ casesDir, fixturesDir })
  const keys = result.errors.map((error) => error.key).sort()
  assert.ok(keys.includes('fixtureId'), JSON.stringify(keys))
  assert.ok(keys.includes('clock.now'), JSON.stringify(keys))
  assert.ok(keys.includes('unexpectedRoot'), JSON.stringify(keys))
  assert.ok(keys.includes('routes[0].times'), JSON.stringify(keys))
  assert.ok(
    keys.some((key) => key.startsWith('routes[1].response.status')),
    JSON.stringify(keys)
  )
  const cli = spawnSync(process.execPath, [EVAL_CLI, '--lint', '--cases', casesDir, '--fixtures', fixturesDir], { encoding: 'utf8' })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /unexpectedRoot: unknown field/)
})

test('V2-path: encoded/Unicode static paths normalize consistently, while dot segments and bad percent are rejected as malformed requests', async (t) => {
  for (const badPath of ['/device/%ZZ', '/device/../list', '/device/%2e%2e/list', '/device/.']) {
    const document = makeFixture()
    document.routes[0].path = badPath
    const validated = validateFixtureV2(document)
    assert.equal(validated.ok, false, badPath)
    assert.ok(
      validated.issues.some((issue) => issue.path === 'routes[0].path'),
      `expected routes[0].path issue for ${badPath}: ${JSON.stringify(validated.issues)}`
    )
  }

  const document = makeFixture()
  const cnRoute = structuredClone(document.routes[0])
  cnRoute.id = 'device.list.cn'
  cnRoute.path = '/设备/list'
  const encodedRoute = structuredClone(document.routes[0])
  encodedRoute.id = 'device.list.encoded'
  encodedRoute.path = '/devices/%6cist'
  document.routes.push(cnRoute, encodedRoute)
  assert.deepEqual(validateFixtureV2(document), { ok: true, issues: [] })

  const stub = await startV2(t, document)
  const validPaths = [`/${encodeURIComponent('设备')}/list?type=2`, `/${encodeURI('设备')}/list?type=2`, '/设备/list?type=2', '/devices/list?type=2']
  for (const path of validPaths) {
    const response = await requestJson(stub, path)
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.error, 0, path)
    assert.equal(response.body.result.list.length, 2, path)
  }

  const malformedPaths = ['/device/../device/list?type=2', '/device/.', '/device/%2e%2e/device/list', '/device/%ZZ/list']
  for (const rawPath of malformedPaths) {
    const response = await rawRequest(stub, rawPath)
    assert.equal(response.status, 400, rawPath)
    assert.equal(response.body.error, 'fixture_invalid_request', rawPath)
    assert.equal(typeof response.body.reason, 'string', rawPath)
    assert.ok(response.body.reason.length > 0, rawPath)
  }
  const snapshot = stub.snapshot()
  assert.equal(snapshot.invalidRequests.length, malformedPaths.length)
  assert.deepEqual(snapshot.misses, [])
})

function makeProjectionFixture() {
  return {
    schemaVersion: 2,
    fixtureId: 'eval-fixture-v2-projection',
    clock: { now: FIXED_NOW },
    resources: {
      devices: [
        { id: 1001, sn: 'SN-1', type: 2, state: 0, secretKey: 'internal-1', description: '一期1号泵' },
        { id: 1002, sn: 'SN-2', type: 2, state: 1, secretKey: 'internal-2', description: '二期2号泵' },
      ],
    },
    routes: [
      {
        id: 'projection.omit-list',
        operation: 'query',
        method: 'GET',
        path: '/projection/list',
        resource: 'devices',
        filter: { key: { field: 'secretKey', type: 'string', required: true } },
        projection: { omit: ['secretKey'] },
        response: { status: 200, body: { error: 0, result: { list: { $items: true }, total: { $total: true } } } },
      },
      {
        id: 'projection.rename-list',
        operation: 'query',
        method: 'GET',
        path: '/projection/renamed',
        resource: 'devices',
        projection: { include: ['id', 'sn', 'type'], omit: ['type'], rename: { sn: 'serial' } },
        response: { status: 200, body: { error: 0, result: { list: { $items: true } } } },
      },
      {
        id: 'projection.insert',
        operation: 'insert',
        method: 'POST',
        path: '/projection/add',
        resource: 'devices',
        record: {
          id: { generate: 'increment', start: 1003 },
          sn: { from: 'body', name: 'sn', type: 'string' },
          type: { from: 'body', name: 'type', type: 'integer' },
          state: { from: 'body', name: 'state', type: 'integer' },
          secretKey: { from: 'body', name: 'secretKey', type: 'string' },
          createdAt: { from: 'clock' },
        },
        unique: ['id', 'sn'],
        projection: { omit: ['secretKey', 'createdAt'] },
        response: { status: 201, body: { error: 0, result: { device: { $record: true }, serverTime: { $clock: true } } } },
      },
      {
        id: 'projection.delete',
        operation: 'delete',
        method: 'DELETE',
        path: '/projection/:id',
        resource: 'devices',
        match: { id: { from: 'path', name: 'id', type: 'integer' } },
        projection: { omit: ['secretKey'] },
        response: { status: 200, body: { error: 0, result: { deleted: { $deleted: true } } } },
      },
    ],
  }
}

test('V2-projection: query/insert/delete project output without changing filter matching or resource state', async (t) => {
  const document = makeProjectionFixture()
  assert.deepEqual(validateFixtureV2(document), { ok: true, issues: [] })
  const stub = await startV2(t, document)

  const filtered = await requestJson(stub, '/projection/list?key=internal-1')
  assert.equal(filtered.status, 200)
  assert.deepEqual(filtered.body.result.list, [{ id: 1001, sn: 'SN-1', type: 2, state: 0, description: '一期1号泵' }])
  assert.equal(filtered.body.result.list[0].secretKey, undefined)
  assert.equal(filtered.body.result.total, 1)
  assert.equal(stub.state().resources.devices[0].secretKey, 'internal-1')

  const renamed = await requestJson(stub, '/projection/renamed')
  assert.equal(renamed.status, 200)
  assert.deepEqual(renamed.body.result.list, [
    { id: 1001, serial: 'SN-1' },
    { id: 1002, serial: 'SN-2' },
  ])
  assert.deepEqual(
    stub.state().resources.devices.map((item) => item.sn),
    ['SN-1', 'SN-2']
  )
  assert.ok(stub.state().resources.devices.every((item) => item.secretKey && item.type === 2))

  const created = await requestJson(stub, '/projection/add', jsonBody('POST', { sn: 'SN-3', type: 2, state: 0, secretKey: 'internal-3' }))
  assert.equal(created.status, 201)
  assert.deepEqual(created.body, {
    error: 0,
    result: { device: { id: 1003, sn: 'SN-3', type: 2, state: 0 }, serverTime: FIXED_NOW },
  })
  const stored = stub.state().resources.devices.find((item) => item.id === 1003)
  assert.deepEqual(stored, { id: 1003, sn: 'SN-3', type: 2, state: 0, secretKey: 'internal-3', createdAt: FIXED_NOW })

  const hiddenStillFilters = await requestJson(stub, '/projection/list?key=internal-3')
  assert.equal(hiddenStillFilters.status, 200)
  assert.deepEqual(hiddenStillFilters.body.result.list, [{ id: 1003, sn: 'SN-3', type: 2, state: 0, createdAt: FIXED_NOW }])

  const removed = await requestJson(stub, '/projection/1003', { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.body.result.deleted, { id: 1003, sn: 'SN-3', type: 2, state: 0, createdAt: FIXED_NOW })
  assert.equal(
    stub.state().resources.devices.some((item) => item.id === 1003),
    false
  )
})

test('V2-projection: unknown, conflicting, duplicated, empty, reserved, and ineffective projections are rejected', () => {
  const cases = [
    {
      name: 'unknown include field',
      mutate: (document) => {
        document.routes[0].projection = { include: ['id', 'missingField'] }
      },
      path: 'routes[0].projection.include[1]',
      pattern: /unknown field "missingField"/,
    },
    {
      name: 'duplicate rename target',
      mutate: (document) => {
        document.routes[0].projection = { include: ['sn', 'state'], rename: { sn: 'same', state: 'same' } }
      },
      path: 'routes[0].projection.rename.state',
      pattern: /duplicate rename target "same"/,
    },
    {
      name: 'rename target collides with passthrough field',
      mutate: (document) => {
        document.routes[0].projection = { rename: { sn: 'id' } }
      },
      path: 'routes[0].projection.rename.sn',
      pattern: /collides with output field "id"/,
    },
    {
      name: 'omit outside include',
      mutate: (document) => {
        document.routes[0].projection = { include: ['id'], omit: ['sn'] }
      },
      path: 'routes[0].projection.omit[0]',
      pattern: /conflicts with include/,
    },
    {
      name: 'rename omitted source',
      mutate: (document) => {
        document.routes[0].projection = { omit: ['sn'], rename: { sn: 'serial' } }
      },
      path: 'routes[0].projection.rename.sn',
      pattern: /conflicts with omit/,
    },
    {
      name: 'rename source outside include',
      mutate: (document) => {
        document.routes[0].projection = { include: ['id'], rename: { sn: 'serial' } }
      },
      path: 'routes[0].projection.rename.sn',
      pattern: /conflicts with include/,
    },
    {
      name: 'reserved placeholder target',
      mutate: (document) => {
        document.routes[0].projection = { rename: { sn: '$items' } }
      },
      path: 'routes[0].projection.rename.sn',
      pattern: /reserved\/\$ placeholder/,
    },
    {
      name: 'empty projection',
      mutate: (document) => {
        document.routes[0].projection = {}
      },
      path: 'routes[0].projection',
      pattern: /must declare at least one/,
    },
    {
      name: 'unknown projection key',
      mutate: (document) => {
        document.routes[0].projection = { hidden: ['sn'] }
      },
      path: 'routes[0].projection.hidden',
      pattern: /unknown field "hidden"/,
    },
    {
      name: 'projection without record placeholder',
      mutate: (document) => {
        document.routes[2].response.body = { error: 0 }
      },
      path: 'routes[2].projection',
      pattern: /projection has no effect/,
    },
  ]
  for (const item of cases) {
    const document = makeProjectionFixture()
    item.mutate(document)
    const result = validateFixtureV2(document)
    assert.equal(result.ok, false, item.name)
    const issue = result.issues.find((entry) => entry.path === item.path)
    assert.ok(issue, `${item.name}: expected ${item.path}, got ${JSON.stringify(result.issues)}`)
    assert.match(issue.message, item.pattern, item.name)
  }
})

function makeAggregateFixture() {
  const alarms = Array.from({ length: 10 }, (_, index) => ({
    id: 8801 + index,
    stateCode: index % 2 === 0 ? 1 : 0,
    state: index % 2 === 0 ? '已恢复' : '未恢复',
    deviceName: '一期3号泵站',
    occurTime: `2026-12-${String(13 + index).padStart(2, '0')} 00:12:31`,
    content: '报警内容',
  }))
  const lifecycle = [
    { id: 1, durability: '正常', use: '在役', region: '一期泵站' },
    { id: 2, durability: '正常', use: '在役', region: '二期泵站' },
    { id: 3, durability: '需关注', use: '停用', region: '三期泵站' },
    { id: 4, durability: '正常', use: '在役', region: '一期泵站' },
  ]
  return {
    schemaVersion: 2,
    fixtureId: 'eval-fixture-v2-aggregate',
    clock: { now: FIXED_NOW },
    resources: {
      alarms,
      lifecycle,
      deviceLifeStatistics: [
        {
          deviceCount: 4,
          deviceCountDurabilityStatusList: [
            { status: '正常', count: 3 },
            { status: '需关注', count: 1 },
          ],
          deviceCountUseStatusList: [
            { status: '在役', count: 3 },
            { status: '停用', count: 1 },
          ],
          deviceCountRegionList: [
            { regionName: '一期泵站', count: 2 },
            { regionName: '二期泵站', count: 1 },
            { regionName: '三期泵站', count: 1 },
          ],
        },
      ],
    },
    routes: [
      {
        id: 'aggregate.alarms',
        operation: 'query',
        method: 'GET',
        path: '/aggregate/alarms',
        resource: 'alarms',
        filter: { state: { field: 'stateCode', type: 'integer' } },
        pagination: { pageParam: 'current', sizeParam: 'pageSize', defaultPage: 1, defaultSize: 10, maxSize: 10 },
        projection: { omit: ['stateCode'] },
        aggregate: { totalCount: { op: 'count' } },
        response: {
          status: 200,
          body: {
            error: 0,
            result: {
              list: { $items: true },
              pagination: { current: { $page: true }, pageSize: { $pageSize: true }, total: { $total: true } },
              counted: { $aggregate: 'totalCount' },
            },
          },
        },
      },
      {
        id: 'aggregate.lifecycle',
        operation: 'query',
        method: 'GET',
        path: '/aggregate/lifecycle',
        resource: 'lifecycle',
        aggregate: {
          deviceCount: { op: 'count' },
          durability: { op: 'groupCount', field: 'durability', as: 'status' },
          use: { op: 'groupCount', field: 'use', as: 'status' },
          region: { op: 'groupCount', field: 'region', as: 'regionName' },
        },
        response: {
          status: 200,
          body: {
            error: 0,
            result: {
              deviceCount: { $aggregate: 'deviceCount' },
              deviceCountDurabilityStatusList: { $aggregate: 'durability' },
              deviceCountUseStatusList: { $aggregate: 'use' },
              deviceCountRegionList: { $aggregate: 'region' },
            },
          },
        },
      },
      {
        id: 'aggregate.lifecycle.filtered',
        operation: 'query',
        method: 'GET',
        path: '/aggregate/lifecycle/filtered',
        resource: 'lifecycle',
        filter: { durability: { field: 'durability', type: 'string', required: true } },
        aggregate: { filteredCount: { op: 'count' } },
        response: { status: 200, body: { error: 0, result: { count: { $aggregate: 'filteredCount' } } } },
      },
      {
        id: 'aggregate.lifecycle.add',
        operation: 'insert',
        method: 'POST',
        path: '/aggregate/lifecycle',
        resource: 'lifecycle',
        record: {
          id: { generate: 'increment', start: 5 },
          durability: { from: 'body', name: 'durability', type: 'string' },
          use: { from: 'body', name: 'use', type: 'string' },
          region: { from: 'body', name: 'region', type: 'string' },
        },
        unique: ['id'],
        response: { status: 201, body: { error: 0, result: { record: { $record: true } } } },
      },
      {
        id: 'aggregate.lifecycle.remove',
        operation: 'delete',
        method: 'DELETE',
        path: '/aggregate/lifecycle/:id',
        resource: 'lifecycle',
        match: { id: { from: 'path', name: 'id', type: 'integer' } },
        response: { status: 200, body: { error: 0, result: { deleted: { $deleted: true } } } },
      },
      {
        id: 'aggregate.statistics',
        operation: 'query',
        method: 'GET',
        path: '/aggregate/statistics',
        resource: 'deviceLifeStatistics',
        snapshot: true,
        response: { status: 200, body: { error: 0, result: { $snapshot: true } } },
      },
    ],
  }
}

const AGGREGATE_LIFECYCLE_EXPECTED = {
  deviceCount: 4,
  deviceCountDurabilityStatusList: [
    { status: '正常', count: 3 },
    { status: '需关注', count: 1 },
  ],
  deviceCountUseStatusList: [
    { status: '在役', count: 3 },
    { status: '停用', count: 1 },
  ],
  deviceCountRegionList: [
    { regionName: '一期泵站', count: 2 },
    { regionName: '二期泵站', count: 1 },
    { regionName: '三期泵站', count: 1 },
  ],
}

test('V2-aggregate: count/total are derived from real filtered records and snapshots read current state', async (t) => {
  const document = makeAggregateFixture()
  assert.deepEqual(validateFixtureV2(document), { ok: true, issues: [] })
  const stub = await startV2(t, document)

  const alarms = await requestJson(stub, '/aggregate/alarms')
  assert.equal(alarms.status, 200)
  assert.equal(alarms.body.result.list.length, 10)
  assert.equal(alarms.body.result.pagination.total, 10)
  assert.equal(alarms.body.result.counted, 10)
  assert.deepEqual(
    alarms.body.result.list.map((item) => item.id),
    Array.from({ length: 10 }, (_, index) => 8801 + index)
  )
  assert.ok(alarms.body.result.list.every((item) => !('stateCode' in item)))

  const pagedAlarms = await requestJson(stub, '/aggregate/alarms?pageSize=1')
  assert.equal(pagedAlarms.status, 200)
  assert.equal(pagedAlarms.body.result.list.length, 1)
  assert.equal(pagedAlarms.body.result.pagination.total, 10)
  assert.equal(pagedAlarms.body.result.counted, 10)

  const filteredAlarms = await requestJson(stub, '/aggregate/alarms?state=1')
  assert.equal(filteredAlarms.status, 200)
  assert.equal(filteredAlarms.body.result.list.length, 5)
  assert.equal(filteredAlarms.body.result.pagination.total, 5)
  assert.equal(filteredAlarms.body.result.counted, 5)
  assert.ok(filteredAlarms.body.result.list.every((item) => item.state === '已恢复' && !('stateCode' in item)))

  const lifecycle = await requestJson(stub, '/aggregate/lifecycle')
  assert.equal(lifecycle.status, 200)
  assert.deepEqual(lifecycle.body.result, AGGREGATE_LIFECYCLE_EXPECTED)

  const filteredLifecycle = await requestJson(stub, '/aggregate/lifecycle/filtered?durability=%E6%AD%A3%E5%B8%B8')
  assert.equal(filteredLifecycle.status, 200)
  assert.equal(filteredLifecycle.body.result.count, 3)

  const statistics = await requestJson(stub, '/aggregate/statistics')
  assert.equal(statistics.status, 200)
  assert.equal(statistics.body.error, 0)
  assert.deepEqual(statistics.body.result, document.resources.deviceLifeStatistics[0])
  statistics.body.result.deviceCount = 999
  statistics.body.result.deviceCountDurabilityStatusList[0].count = 999
  const statisticsAgain = await requestJson(stub, '/aggregate/statistics')
  assert.deepEqual(statisticsAgain.body.result, document.resources.deviceLifeStatistics[0])
  assert.deepEqual(stub.state().resources.deviceLifeStatistics, document.resources.deviceLifeStatistics)
})

test('V2-aggregate: write and delete immediately update derived counts and grouped snapshots', async (t) => {
  const document = makeAggregateFixture()
  const stub = await startV2(t, document)
  const read = async () => (await requestJson(stub, '/aggregate/lifecycle')).body.result

  assert.deepEqual(await read(), AGGREGATE_LIFECYCLE_EXPECTED)
  const created = await requestJson(stub, '/aggregate/lifecycle', jsonBody('POST', { durability: '正常', use: '在役', region: '一期泵站' }))
  assert.equal(created.status, 201)
  assert.equal(created.body.result.record.id, 5)
  assert.deepEqual(await read(), {
    deviceCount: 5,
    deviceCountDurabilityStatusList: [
      { status: '正常', count: 4 },
      { status: '需关注', count: 1 },
    ],
    deviceCountUseStatusList: [
      { status: '在役', count: 4 },
      { status: '停用', count: 1 },
    ],
    deviceCountRegionList: [
      { regionName: '一期泵站', count: 3 },
      { regionName: '二期泵站', count: 1 },
      { regionName: '三期泵站', count: 1 },
    ],
  })

  const removed = await requestJson(stub, '/aggregate/lifecycle/5', { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.deepEqual(await read(), AGGREGATE_LIFECYCLE_EXPECTED)
  assert.deepEqual(
    stub.state().resources.lifecycle.map((item) => item.id),
    [1, 2, 3, 4]
  )
})

test('V2-aggregate: invalid aggregate specifications, placeholders, snapshots, and non-scalar records fail closed', async (t) => {
  const cases = [
    {
      name: 'unknown aggregate operator',
      mutate: (document) => {
        document.routes[1].aggregate.deviceCount.op = 'avg'
      },
      path: 'routes[1].aggregate.deviceCount.op',
      pattern: /must be one of count\/groupCount/,
    },
    {
      name: 'unknown groupCount field',
      mutate: (document) => {
        document.routes[1].aggregate.durability.field = 'missing'
      },
      path: 'routes[1].aggregate.durability.field',
      pattern: /unknown field "missing"/,
    },
    {
      name: 'groupCount label collides with count',
      mutate: (document) => {
        document.routes[1].aggregate.durability.as = 'count'
      },
      path: 'routes[1].aggregate.durability.as',
      pattern: /must not be "count"/,
    },
    {
      name: 'unknown aggregate descriptor key',
      mutate: (document) => {
        document.routes[1].aggregate.deviceCount.where = { field: 'use', eq: '在役' }
      },
      path: 'routes[1].aggregate.deviceCount.where',
      pattern: /unknown field "where"/,
    },
    {
      name: 'undeclared aggregate reference',
      mutate: (document) => {
        document.routes[1].response.body.result.deviceCount = { $aggregate: 'missing' }
      },
      path: 'routes[1].response.body.result.deviceCount.$aggregate',
      pattern: /must name an aggregate declared/,
    },
    {
      name: 'aggregate placeholder without declaration',
      mutate: (document) => {
        delete document.routes[1].aggregate
      },
      path: 'routes[1].response.body.result.deviceCount.$aggregate',
      pattern: /must name an aggregate declared/,
    },
    {
      name: 'snapshot conflicts with filter',
      mutate: (document) => {
        document.routes[5].filter = { x: { field: 'deviceCount', type: 'integer' } }
      },
      path: 'routes[5].snapshot',
      pattern: /must not declare filter/,
    },
    {
      name: 'snapshot flag must be true',
      mutate: (document) => {
        document.routes[5].snapshot = false
      },
      path: 'routes[5].snapshot',
      pattern: /must be true when present/,
    },
    {
      name: '$snapshot requires snapshot true',
      mutate: (document) => {
        delete document.routes[5].snapshot
      },
      path: 'routes[5].response.body.result.$snapshot',
      pattern: /placeholder requires snapshot: true/,
    },
    {
      name: 'snapshot route forbids $items',
      mutate: (document) => {
        document.routes[5].response.body.result = { $items: true }
      },
      path: 'routes[5].response.body.result.$items',
      pattern: /snapshot query response may only use/,
    },
    {
      name: 'query route needs a live placeholder',
      mutate: (document) => {
        document.routes[0].response.body.result = { static: 'value' }
      },
      path: 'routes[0].response.body',
      pattern: /must contain at least one \{"\$items": true\} or \{"\$aggregate":"name"\}/,
    },
  ]
  for (const item of cases) {
    const document = makeAggregateFixture()
    item.mutate(document)
    const result = validateFixtureV2(document)
    assert.equal(result.ok, false, item.name)
    const issue = result.issues.find((entry) => entry.path === item.path)
    assert.ok(issue, `${item.name}: expected ${item.path}, got ${JSON.stringify(result.issues)}`)
    assert.match(issue.message, item.pattern, item.name)
  }

  const emptySnapshot = makeAggregateFixture()
  emptySnapshot.resources.deviceLifeStatistics = []
  const emptyStub = await startV2(t, emptySnapshot)
  const emptyResponse = await requestJson(emptyStub, '/aggregate/statistics')
  assert.equal(emptyResponse.status, 500)
  assert.equal(emptyResponse.body.error, 'fixture_internal_error')
  assert.match(emptyResponse.body.message, /must contain exactly one record, got 0/)
  assert.equal(emptyStub.snapshot().invalidRequests.length, 1)

  const multiSnapshot = makeAggregateFixture()
  multiSnapshot.resources.deviceLifeStatistics.push({ deviceCount: 1 })
  const multiStub = await startV2(t, multiSnapshot)
  const multiResponse = await requestJson(multiStub, '/aggregate/statistics')
  assert.equal(multiResponse.status, 500)
  assert.equal(multiResponse.body.error, 'fixture_internal_error')
  assert.match(multiResponse.body.message, /must contain exactly one record, got 2/)
  assert.equal(multiStub.snapshot().invalidRequests.length, 1)

  const badGroup = makeAggregateFixture()
  badGroup.resources.lifecycle.push({ id: 99, use: '在役', region: '一期泵站' })
  const badStub = await startV2(t, badGroup)
  const badResponse = await requestJson(badStub, '/aggregate/lifecycle')
  assert.equal(badResponse.status, 500)
  assert.equal(badResponse.body.error, 'fixture_internal_error')
  assert.match(badResponse.body.message, /aggregate "durability" field "durability" must exist and be a JSON scalar/)
  assert.equal(badStub.state().resources.lifecycle.length, 5)
})

function makeFilterFixture() {
  return {
    schemaVersion: 2,
    fixtureId: 'eval-fixture-v2-filters',
    clock: { now: FIXED_NOW },
    resources: {
      items: [
        { id: 1, level: 1, score: 10, occurTime: '2026-12-13 00:12:31', deviceName: '一期3号泵站', description: '泵体振动' },
        { id: 2, level: 2, score: 20, occurTime: '2026-12-14 01:12:31', deviceName: '一期3号泵站', description: '出口压力低' },
        { id: 3, level: 3, score: 30, occurTime: '2026-12-15 02:12:31', deviceName: '二期1号泵站', description: '振动值短时超限' },
        { id: 4, level: 1, score: 20, occurTime: '2026-12-16 03:12:31', deviceName: '一期3号泵站', description: null },
        { id: 5, level: 2, score: 25, occurTime: '2026-12-17 04:12:31', deviceName: '一期3号泵站' },
        { id: 6, level: 3, occurTime: '2026-12-18 05:12:31', deviceName: '三期1号泵站', description: '正常' },
      ],
    },
    routes: [
      {
        id: 'filters.items',
        operation: 'query',
        method: 'GET',
        path: '/filters/items',
        resource: 'items',
        filter: {
          minScore: { field: 'score', type: 'number', op: 'gte' },
          maxScore: { field: 'score', type: 'number', op: 'lte' },
          minLevel: { field: 'level', type: 'integer', op: 'gte' },
          maxLevel: { field: 'level', type: 'integer', op: 'lte' },
          from: { field: 'occurTime', type: 'string', op: 'gte' },
          to: { field: 'occurTime', type: 'string', op: 'lte' },
          name: { field: 'deviceName', type: 'string', op: 'contains' },
          desc: { field: 'description', type: 'string', op: 'contains' },
        },
        params: {
          isAsc: { const: 'desc' },
          orderByColumn: { const: 'id', required: true },
          ignoreCursor: { ignore: true, type: 'integer' },
          flag: { const: true },
        },
        response: { status: 200, body: { error: 0, result: { list: { $items: true }, total: { $total: true } } } },
      },
    ],
  }
}

function filterPath(query) {
  const params = new URLSearchParams({ orderByColumn: 'id', ...query })
  return `/filters/items?${params.toString()}`
}

test('V2-filters: lte/gte ranges, contains, const, and ignore behave with explicit boundaries and fail-closed types', async (t) => {
  const document = makeFilterFixture()
  assert.deepEqual(validateFixtureV2(document), { ok: true, issues: [] })
  const stub = await startV2(t, document)
  const ids = async (query) => {
    const response = await requestJson(stub, filterPath(query))
    assert.equal(response.status, 200, `${JSON.stringify(query)}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.result.total, response.body.result.list.length)
    return response.body.result.list.map((item) => item.id)
  }

  assert.deepEqual(await ids({}), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(await ids({ minScore: '15', maxScore: '30' }), [2, 3, 4, 5])
  assert.deepEqual(await ids({ minScore: '20', maxScore: '20' }), [2, 4])
  assert.deepEqual(await ids({ maxScore: '19' }), [1])
  assert.deepEqual(await ids({ minLevel: '2', maxLevel: '2' }), [2, 5])
  assert.deepEqual(await ids({ minLevel: '2' }), [2, 3, 5, 6])
  assert.deepEqual(await ids({ maxLevel: '2' }), [1, 2, 4, 5])
  assert.deepEqual(await ids({ from: '2026-12-14 00:00:00', to: '2026-12-15 23:59:59' }), [2, 3])
  assert.deepEqual(await ids({ name: '一期' }), [1, 2, 4, 5])
  assert.deepEqual(await ids({ name: '一期3号' }), [1, 2, 4, 5])
  assert.deepEqual(await ids({ name: '一期 3号' }), [])
  assert.deepEqual(await ids({ desc: '振动' }), [1, 3])
  assert.deepEqual(await ids({ desc: '' }), [1, 2, 3, 6])
  // params.const only verifies the literal; it never filters or sorts records.
  assert.deepEqual(await ids({ isAsc: 'desc', flag: 'true', ignoreCursor: '42' }), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(await ids({ minScore: '15', maxScore: '30', ignoreCursor: '999' }), [2, 3, 4, 5])

  const badRequests = [
    ['/filters/items', /missing required query parameter "orderByColumn"/],
    [filterPath({ orderByColumn: 'wrong' }), /query parameter "orderByColumn" must equal "id"/],
    [filterPath({ isAsc: 'asc' }), /query parameter "isAsc" must equal "desc"/],
    [filterPath({ flag: 'false' }), /query parameter "flag" must equal true/],
    [filterPath({ flag: '1' }), /query parameter "flag" must be boolean/],
    [filterPath({ ignoreCursor: 'abc' }), /query parameter "ignoreCursor" must be integer/],
    [filterPath({ minScore: 'abc' }), /query parameter "minScore" must be number/],
    [filterPath({ minLevel: '2.5' }), /query parameter "minLevel" must be integer/],
    [`${filterPath({})}&bogus=1`, /unexpected query parameter "bogus"/],
    [`${filterPath({})}&ignoreCursor=1&ignoreCursor=2`, /duplicate query parameter "ignoreCursor"/],
    [`${filterPath({})}&name=a&name=b`, /duplicate query parameter "name"/],
  ]
  for (const [path, pattern] of badRequests) {
    const response = await requestJson(stub, path)
    assert.equal(response.status, 400, path)
    assert.equal(response.body.error, 'fixture_invalid_request', path)
    assert.equal(response.body.routeId, 'filters.items', path)
    assert.match(response.body.reason, pattern, path)
  }
  assert.equal(stub.snapshot().invalidRequests.length, badRequests.length)
  assert.equal(stub.state().resources.items.length, 6)
})

test('V2-filters: invalid operators, field names, const/ignore shapes, and parameter collisions are rejected', () => {
  const cases = [
    {
      name: 'unknown filter operator',
      mutate: (document) => {
        document.routes[0].filter.minScore.op = 'gt'
      },
      path: 'routes[0].filter.minScore.op',
      pattern: /must be one of eq\/lte\/gte\/contains/,
    },
    {
      name: 'contains requires string type',
      mutate: (document) => {
        document.routes[0].filter.name.type = 'integer'
      },
      path: 'routes[0].filter.name.op',
      pattern: /contains requires type "string"/,
    },
    {
      name: 'range rejects boolean type',
      mutate: (document) => {
        document.routes[0].filter.maxLevel.type = 'boolean'
      },
      path: 'routes[0].filter.maxLevel.op',
      pattern: /lte requires type "string", "integer", or "number"/,
    },
    {
      name: 'unknown filter field',
      mutate: (document) => {
        document.routes[0].filter.name.field = 'missingField'
      },
      path: 'routes[0].filter.name.field',
      pattern: /unknown field "missingField"/,
    },
    {
      name: 'const and ignore are mutually exclusive',
      mutate: (document) => {
        document.routes[0].params.isAsc.ignore = true
        document.routes[0].params.isAsc.type = 'string'
      },
      path: 'routes[0].params.isAsc',
      pattern: /must declare either const or ignore, not both/,
    },
    {
      name: 'const must be scalar',
      mutate: (document) => {
        document.routes[0].params.flag = { const: null }
      },
      path: 'routes[0].params.flag.const',
      pattern: /must be a JSON scalar/,
    },
    {
      name: 'ignore must be true',
      mutate: (document) => {
        document.routes[0].params.ignoreCursor.ignore = false
      },
      path: 'routes[0].params.ignoreCursor.ignore',
      pattern: /must be true/,
    },
    {
      name: 'ignore requires scalar type',
      mutate: (document) => {
        document.routes[0].params.ignoreCursor.type = 'decimal'
      },
      path: 'routes[0].params.ignoreCursor.type',
      pattern: /must be one of string\/integer\/number\/boolean/,
    },
    {
      name: 'unknown fixed parameter key',
      mutate: (document) => {
        document.routes[0].params.ignoreCursor.bogus = 1
      },
      path: 'routes[0].params.ignoreCursor.bogus',
      pattern: /unknown field "bogus"/,
    },
    {
      name: 'empty fixed params object',
      mutate: (document) => {
        document.routes[0].params = {}
      },
      path: 'routes[0].params',
      pattern: /must be a non-empty object/,
    },
    {
      name: 'fixed parameter collides with filter',
      mutate: (document) => {
        document.routes[0].params.name = { const: 'fixed' }
      },
      path: 'routes[0].params.name',
      pattern: /collides with filter parameter "name"/,
    },
    {
      name: 'pagination parameter collides with fixed parameter',
      mutate: (document) => {
        document.routes[0].pagination = {
          pageParam: 'ignoreCursor',
          sizeParam: 'pageSize',
          defaultPage: 1,
          defaultSize: 10,
          maxSize: 20,
        }
      },
      path: 'routes[0].pagination.pageParam',
      pattern: /collides with fixed parameter "ignoreCursor"/,
    },
  ]
  for (const item of cases) {
    const document = makeFilterFixture()
    item.mutate(document)
    const result = validateFixtureV2(document)
    assert.equal(result.ok, false, item.name)
    const issue = result.issues.find((entry) => entry.path === item.path)
    assert.ok(issue, `${item.name}: expected ${item.path}, got ${JSON.stringify(result.issues)}`)
    assert.match(issue.message, item.pattern, item.name)
  }
})
