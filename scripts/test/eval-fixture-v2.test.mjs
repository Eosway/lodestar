import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FixtureValidationError, normalizeFixtureV2, validateFixtureV2 } from '../lib/eval-fixture.mjs'
import { createStub, createStatefulStub } from '../lib/eval-stub.mjs'
import { lintCases } from '../eval.mjs'

const FIXED_NOW = '2026-12-20T02:00:00.000Z'
const EVAL_CLI = fileURLToPath(new URL('../eval.mjs', import.meta.url))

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
  const stub = createStub(document)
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

test('V2-fixture: createStub rejects malformed v2, unsupported version, and record mode before listening', async (t) => {
  const invalid = makeFixture()
  invalid.routes[0].times = 1
  assert.throws(
    () => createStub(invalid),
    (error) => error instanceof FixtureValidationError && error.issues.some((item) => item.path === 'routes[0].times')
  )
  assert.throws(
    () => createStub({ schemaVersion: 1, routes: [] }),
    (error) => error instanceof FixtureValidationError && error.issues.some((item) => item.code === 'unsupported_version')
  )
  assert.throws(() => createStatefulStub(makeFixture(), { record: 'http://127.0.0.1:1' }), /does not support record mode/)
  const stub = createStub(makeFixture())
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
  writeFileSync(join(root, 'cases', 'v2-case.json'), JSON.stringify({ id: 'v2-case', group: 'A', turns: [{ input: '查一下设备' }], expect: {} }, null, 2))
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
  assert.equal(cli.stdout.trim(), `eval lint ok: 1 cases, ${document.routes.length} fixtures`)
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
