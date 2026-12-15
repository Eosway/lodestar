/**
 * 假后端 stub：把后端响应按 `method + path`（含 query 全串）回放，并且**会数自己漏了多少**。
 *
 * 为什么要有「数漏」这件事：一次 eval 跑完只有一条「答复不对」，分不清是模型笨还是夹具没配对。
 * 所以两种失败各有一个可断言的出口——`exhausts`（夹具用完还在被要）与 `misses`（请求了没配的路径），
 * 两者都是**结构化数据**而不是日志字符串，测试与报告都能直接引用。
 *
 * 三条硬约定：
 *
 * 1. **匹配是精确的**：`path` 连 query 一起比。`/alert/data/list?current=1` 与 `?current=2` 是两条路由，
 *    否则「分页取两页」这类用例会静默拿到同一份数据，看起来全绿其实什么都没验。
 * 2. **同键按序消费**：同一个 `method + path` 可以配多条，第 N 次命中用第 N 条（各自带 `times`）。
 *    这让「第一次返回空、第二次返回有数据」可以写成两条声明，而不是在夹具里塞状态机。
 * 3. **耗尽与未命中是两件事**：前者说明声明少了 `times`，后者说明路径根本没配——分开计数才能定位。
 */

import { createServer } from 'node:http'

const JSON_CONTENT_TYPE = 'application/json'

/** 匹配键：方法大写 + 原样路径（含 query）。 */
function keyOf(method, path) {
  return `${String(method).toUpperCase()} ${path}`
}

/** 深拷贝一份计数，调用方拿不到内部对象（避免测试之间互相污染）。 */
function cloneCounters(counters) {
  return {
    hits: { ...counters.hits },
    exhausts: counters.exhausts,
    misses: counters.misses.map((miss) => ({ ...miss })),
  }
}

function writeJson(res, status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {})
  res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE })
  res.end(text)
}

/** 读掉入站请求体；record 模式转发时原样带上。 */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => resolve(Buffer.alloc(0)))
  })
}

/** 转发用：把上游响应体尽量解析成 JSON，解析不了就留原始文本。 */
function parseMaybeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * 起一个 stub 服务。
 *
 * @param {Array<{method: string, path: string, times?: number, response: {status: number, body?: unknown}}>} routes
 *   路由声明。`times` 缺省按 1 条算；同键多条按数组顺序消费。
 * @param {{record?: string | {baseUrl: string, capsetVersion?: string}, capsetVersion?: string}} [options]
 *   `record`：转发模式。给了 baseUrl 后**未命中**的请求会被转发到真后端，响应记进 `recorded`/`routes`，
 *   供 `--record` 生成夹具。转发时不改写上游状态码与响应体。
 * @returns {{
 *   url: string,
 *   counters: {hits: Record<string, number>, exhausts: number, misses: Array<{method: string, path: string}>},
 *   hits: Array<{method: string, path: string, status: number, outcome: string}>,
 *   snapshot: () => {hits: Record<string, number>, exhausts: number, misses: Array<{method: string, path: string}>},
 *   exportRecording: () => {recordedAt: string, capsetVersion: string | null, backendBaseUrl: string, routes: Array<unknown>},
 *   serializeRecording: () => string,
 *   close: () => Promise<void>
 * }}
 */
export function createStub(routes = [], options = {}) {
  const recordOption = options.record
  const recordBaseUrl = typeof recordOption === 'string' ? recordOption : (recordOption?.baseUrl ?? undefined)
  const capsetVersion = (typeof recordOption === 'object' ? recordOption?.capsetVersion : undefined) ?? options.capsetVersion ?? null

  /** key → 该键下的声明（按声明顺序）。每条自己记已消费次数。 */
  const queue = new Map()
  for (const route of routes) {
    const entry = {
      method: String(route.method).toUpperCase(),
      path: String(route.path),
      times: Number.isInteger(route.times) ? route.times : 1,
      response: route.response ?? { status: 200, body: undefined },
      consumed: 0,
    }
    const key = keyOf(entry.method, entry.path)
    const existing = queue.get(key)
    if (existing === undefined) queue.set(key, [entry])
    else existing.push(entry)
  }

  const counters = { hits: {}, exhausts: 0, misses: [] }
  const hits = []
  const recorded = []

  async function forward(method, path, body, req) {
    const target = new URL(path, recordBaseUrl)
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (name === 'host' || name === 'content-length' || name === 'connection') continue
      headers[name] = Array.isArray(value) ? value.join(', ') : value
    }
    const upstream = await fetch(target, { method, headers, body: body.length > 0 ? body : undefined })
    const text = await upstream.text()
    const bodyValue = parseMaybeJson(text)
    recorded.push({ method, path, times: 1, response: { status: upstream.status, body: bodyValue } })
    return { status: upstream.status, body: text }
  }

  const server = createServer(async (req, res) => {
    const method = String(req.method ?? 'GET').toUpperCase()
    const path = req.url ?? '/'
    const key = keyOf(method, path)
    counters.hits[key] = (counters.hits[key] ?? 0) + 1

    const entries = queue.get(key)
    const entry = entries?.find((candidate) => candidate.consumed < candidate.times)

    if (entry !== undefined) {
      entry.consumed += 1
      hits.push({ method, path, status: entry.response.status, outcome: 'fixture' })
      writeJson(res, entry.response.status, entry.response.body)
      return
    }

    if (entries !== undefined) {
      // 声明过这个键，但次数用完了：夹具不够，不是路径写错。
      counters.exhausts += 1
      hits.push({ method, path, status: 409, outcome: 'exhausted' })
      writeJson(res, 409, { error: 'fixture_exhausted', method, path })
      return
    }

    if (recordBaseUrl !== undefined) {
      const body = await readBody(req)
      try {
        const { status, body: text } = await forward(method, path, body, req)
        hits.push({ method, path, status, outcome: 'recorded' })
        res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE })
        res.end(typeof text === 'string' ? text : JSON.stringify(text))
      } catch (error) {
        counters.misses.push({ method, path })
        hits.push({ method, path, status: 502, outcome: 'record-failed' })
        writeJson(res, 502, { error: 'record_failed', method, path, message: String(error?.message ?? error) })
      }
      return
    }

    counters.misses.push({ method, path })
    hits.push({ method, path, status: 404, outcome: 'missing' })
    writeJson(res, 404, { error: 'fixture_missing', method, path })
  })

  const listening = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address()))
  })

  return {
    // `listen(0)` 是异步的，`url` 只有在拿到端口后才有值：先 `await stub.ready`，再读 `stub.url`。
    // 返回 getter 而不是快照值，因此两个顺序都对（提前读是空串，等 ready 后读是真地址），不会拿到写死的旧端口。
    get url() {
      const address = server.address()
      return address === null || typeof address === 'string' ? '' : `http://127.0.0.1:${address.port}`
    },
    get ready() {
      return listening
    },
    counters,
    hits,
    snapshot() {
      return cloneCounters(counters)
    },
    exportRecording() {
      return {
        recordedAt: new Date().toISOString(),
        capsetVersion,
        backendBaseUrl: recordBaseUrl ?? null,
        routes: recorded.map((route) => ({ ...route, response: { ...route.response } })),
      }
    },
    serializeRecording() {
      return JSON.stringify(
        {
          recordedAt: new Date().toISOString(),
          capsetVersion,
          backendBaseUrl: recordBaseUrl ?? null,
          routes: recorded.map((route) => ({ ...route, response: { ...route.response } })),
        },
        null,
        2
      )
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections?.()
      })
    },
  }
}
