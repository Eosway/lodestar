/**
 * stub 的判据 S1–S6。每个用例都走**真实 `node:http` 请求**（`fetch` 打随机端口），不 mock fetch：
 * 这条接缝的价值就在于「真的会收包、真的会回包」，用 mock 测等于测了自己的 if 分支。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createStub } from '../legacy/v1/stub.mjs'
import { listenLoopbackHttpServer } from '../runtime/loopback.mjs'

/** 起 stub 并保证用完后关掉；返回 `{ stub, base }`。 */
async function startStub(t, routes, options) {
  const stub = createStub(routes, options)
  await stub.ready
  t.after(async () => {
    await stub.close()
  })
  return { stub, base: stub.url }
}

test('S1 命中返回体正确：status + JSON body 原样回放', async (t) => {
  const { base } = await startStub(t, [
    { method: 'GET', path: '/alert/data/list?current=1&pageSize=2', times: 1, response: { status: 200, body: { error: 0, result: { total: 152 } } } },
  ])

  const response = await fetch(`${base}/alert/data/list?current=1&pageSize=2`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.deepEqual(await response.json(), { error: 0, result: { total: 152 } })
})

test('S2 同路由两次返回不同体：按声明顺序消费', async (t) => {
  const { base } = await startStub(t, [
    { method: 'GET', path: '/device?current=1', times: 1, response: { status: 200, body: { page: 1 } } },
    { method: 'GET', path: '/device?current=1', times: 1, response: { status: 200, body: { page: 2 } } },
  ])

  assert.deepEqual(await (await fetch(`${base}/device?current=1`)).json(), { page: 1 })
  assert.deepEqual(await (await fetch(`${base}/device?current=1`)).json(), { page: 2 })
})

test('S2b 只差 query 的两条路由必须分开命中（匹配含 query 全串）', async (t) => {
  const { stub, base } = await startStub(t, [
    { method: 'GET', path: '/device?current=1&pageSize=2', times: 1, response: { status: 200, body: { page: 1 } } },
    { method: 'GET', path: '/device?current=2&pageSize=2', times: 1, response: { status: 200, body: { page: 2 } } },
  ])

  // 先打第二条：忽略 query 的实现会把第一条的 body 发给它，这一步立刻能看出来。
  assert.deepEqual(await (await fetch(`${base}/device?current=2&pageSize=2`)).json(), { page: 2 })
  assert.deepEqual(await (await fetch(`${base}/device?current=1&pageSize=2`)).json(), { page: 1 })
  assert.deepEqual(stub.snapshot().misses, [])
  assert.deepEqual(stub.snapshot().hits, {
    'GET /device?current=2&pageSize=2': 1,
    'GET /device?current=1&pageSize=2': 1,
  })
})

test('S3 次数用尽第三次命中返回 409 且 exhausts 只加一次', async (t) => {
  const { stub, base } = await startStub(t, [{ method: 'POST', path: '/device/add', times: 2, response: { status: 200, body: { error: 0 } } }])

  assert.equal((await fetch(`${base}/device/add`, { method: 'POST' })).status, 200)
  assert.equal((await fetch(`${base}/device/add`, { method: 'POST' })).status, 200)

  const third = await fetch(`${base}/device/add`, { method: 'POST' })
  assert.equal(third.status, 409)
  assert.deepEqual(await third.json(), { error: 'fixture_exhausted', method: 'POST', path: '/device/add' })
  assert.equal(stub.snapshot().exhausts, 1)
})

test('S4 未命中返回 404 且 misses 记下 method 与 path', async (t) => {
  const { stub, base } = await startStub(t, [{ method: 'GET', path: '/known', times: 1, response: { status: 200, body: {} } }])

  const response = await fetch(`${base}/unknown?x=1`, { method: 'DELETE' })
  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), { error: 'fixture_missing', method: 'DELETE', path: '/unknown?x=1' })
  assert.deepEqual(stub.snapshot().misses, [{ method: 'DELETE', path: '/unknown?x=1' }])
})

test('S5 并发 5 个请求计数准确（不丢不多）', async (t) => {
  const { stub, base } = await startStub(t, [{ method: 'GET', path: '/pump/list', times: 5, response: { status: 200, body: { error: 0 } } }])

  const responses = await Promise.all(Array.from({ length: 5 }, () => fetch(`${base}/pump/list`)))
  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200, 200, 200, 200]
  )
  const view = stub.snapshot()
  assert.equal(view.hits['GET /pump/list'], 5)
  assert.equal(view.exhausts, 0)
  assert.deepEqual(view.misses, [])
})

test('S6 record() 产物可 JSON.parse 且含 recordedAt/backendBaseUrl/routes', async (t) => {
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 0, echo: request.url, method: request.method }))
  })
  await listenLoopbackHttpServer(upstream)
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`
  t.after(async () => {
    await new Promise((resolve) => upstream.close(resolve))
  })

  const stub = createStub([], { record: { baseUrl: upstreamUrl, capsetVersion: 'water@1.0.0' } })
  await stub.ready
  t.after(async () => {
    await stub.close()
  })

  const live = await fetch(`${stub.url}/region/tree?current=1`)
  assert.equal(live.status, 200)
  assert.deepEqual(await live.json(), { error: 0, echo: '/region/tree?current=1', method: 'GET' })

  const document = JSON.parse(stub.serializeRecording())
  assert.equal(typeof document.recordedAt, 'string')
  assert.match(document.recordedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(document.backendBaseUrl, upstreamUrl)
  assert.equal(document.capsetVersion, 'water@1.0.0')
  assert.equal(document.routes.length, 1)
  assert.equal(document.routes[0].path, '/region/tree?current=1')
  assert.equal(document.routes[0].response.status, 200)
  assert.deepEqual(document.routes[0].response.body, { error: 0, echo: '/region/tree?current=1', method: 'GET' })
})

test('S6b 录制出的 routes 可直接喂回 createStub（回放与录制同一形状）', async (t) => {
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 0, echo: request.url }))
  })
  await listenLoopbackHttpServer(upstream)
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`
  t.after(async () => {
    await new Promise((resolve) => upstream.close(resolve))
  })

  const recording = createStub([], { record: upstreamUrl })
  await recording.ready
  t.after(async () => {
    await recording.close()
  })
  await fetch(`${recording.url}/device?current=1`)
  const recordedRoutes = JSON.parse(recording.serializeRecording()).routes

  const replay = createStub(recordedRoutes)
  await replay.ready
  t.after(async () => {
    await replay.close()
  })
  assert.deepEqual(await (await fetch(`${replay.url}/device?current=1`)).json(), { error: 0, echo: '/device?current=1' })
  assert.equal(replay.snapshot().misses.length, 0)
})

test('S7 声明 query 的路由按参数子集匹配：多余参数忽略，只差一个参数的两条分得开', async (t) => {
  const { stub, base } = await startStub(t, [
    { method: 'GET', path: '/PumpWarningData', query: { deviceCode: 'SN-3' }, times: 1, response: { status: 200, body: { who: 'pump-3' } } },
    { method: 'GET', path: '/PumpWarningData', query: { deviceCode: 'SN-4' }, times: 1, response: { status: 200, body: { who: 'pump-4' } } },
  ])

  // 真实请求会带 pageSize/current 这类模型或绑定的默认值：它们必须被忽略。
  assert.deepEqual(await (await fetch(`${base}/PumpWarningData?deviceCode=SN-4&pageSize=10&current=1`)).json(), { who: 'pump-4' })
  assert.deepEqual(await (await fetch(`${base}/PumpWarningData?deviceCode=SN-3&pageSize=20`)).json(), { who: 'pump-3' })
  assert.deepEqual(stub.snapshot().misses, [])

  // 没声明过的参数值仍然是 miss：子集匹配不等于「这个 path 什么都接」。
  assert.equal((await fetch(`${base}/PumpWarningData?deviceCode=SN-9`)).status, 404)
})

test('S8 整串精确的路由优先于子集路由（显式压过宽松）', async (t) => {
  const { base } = await startStub(t, [
    { method: 'GET', path: '/device', wildcard: true, times: 1, response: { status: 200, body: { from: 'wildcard' } } },
    { method: 'GET', path: '/device?sn=EXACT', times: 1, response: { status: 200, body: { from: 'exact' } } },
  ])

  assert.deepEqual(await (await fetch(`${base}/device?sn=EXACT`)).json(), { from: 'exact' })
  assert.deepEqual(await (await fetch(`${base}/device?sn=OTHER&pageSize=5`)).json(), { from: 'wildcard' })
})

test('S9 wildcard 匹配任意参数；支撑路由的命中单独计入 supportHits', async (t) => {
  const { stub, base } = await startStub(t, [
    { method: 'GET', path: '/PumpWarningData', query: { deviceCode: 'SN-4' }, times: 1, response: { status: 200, body: { who: 'pump-4' } } },
    { method: 'GET', path: '/regions/tree', wildcard: true, support: true, times: 3, response: { status: 200, body: { tree: true } } },
    { method: 'GET', path: '/alert/data/list', wildcard: true, times: 2, response: { status: 200, body: { rows: [] } } },
  ])

  assert.deepEqual(await (await fetch(`${base}/PumpWarningData?deviceCode=SN-4`)).json(), { who: 'pump-4' })
  assert.deepEqual(await (await fetch(`${base}/regions/tree?level=2&x=1`)).json(), { tree: true })
  assert.deepEqual(await (await fetch(`${base}/regions/tree`)).json(), { tree: true })
  assert.deepEqual(await (await fetch(`${base}/alert/data/list?deviceName=%E4%B8%80%E6%9C%9F`)).json(), { rows: [] })

  const snapshot = stub.snapshot()
  assert.equal(snapshot.supportHits, 2, '只有 support:true 的路由算支撑命中')
  assert.deepEqual(snapshot.misses, [])
  assert.equal(stub.hits.filter((hit) => hit.outcome === 'fixture-support').length, 2)
  assert.equal(stub.hits.filter((hit) => hit.outcome === 'fixture').length, 2, 'wildcard 但非 support 的路由算正式命中')
})
