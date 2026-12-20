/**
 * Fixture v2 的状态化假后端。
 *
 * 它不再「按 method + path 回放第 N 条响应」，而是把资源状态放在内存里：
 * 查询从当前记录算结果，写操作先完成全部校验与唯一性检查，再一次性提交状态迁移，最后才把成功响应写回。
 * 因此「写前不存在 / 写后存在」以及「写后 verify GET 与写入一致」是同一份状态的自然结果，不靠两条静态响应伪装。
 *
 * 错误约定同样是契约的一部分：
 * - 畸形夹具在 createStatefulStub 时同步抛 FixtureValidationError，不会起监听；
 * - 未知路由 / 畸形请求 / 业务冲突 / 未找到各自有稳定的 HTTP 状态与 JSON error；
 * - 没有任何 times 队列、support 或 wildcard 兜底，v2 的快照里 exhausts/supportHits 恒为 0。
 */

import { createServer } from 'node:http'
import { isDeepStrictEqual } from 'node:util'

import { FixtureValidationError, coerceFixtureScalar, isPlainObject, normalizeFixtureV2 } from './eval-fixture.mjs'

const JSON_CONTENT_TYPE = 'application/json'
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE })
  res.end(JSON.stringify(body))
}

function readRequestText(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function applyProjection(record, projection) {
  if (projection === null || projection === undefined) return clone(record)
  const include = projection.include === null ? null : new Set(projection.include)
  const omit = new Set(projection.omit)
  const result = {}
  for (const [key, value] of Object.entries(record)) {
    if (include !== null && !include.has(key)) continue
    if (omit.has(key)) continue
    const outputKey = hasOwn(projection.rename, key) ? projection.rename[key] : key
    Object.defineProperty(result, outputKey, { value: clone(value), enumerable: true, configurable: true, writable: true })
  }
  return result
}

function isAggregateScalar(value) {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function matchesFilter(record, descriptor, value) {
  if (!hasOwn(record, descriptor.field)) return false
  const actual = record[descriptor.field]
  switch (descriptor.op) {
    case 'eq':
      return isDeepStrictEqual(actual, value)
    case 'contains':
      return typeof actual === 'string' && typeof value === 'string' && actual.includes(value)
    case 'lte':
    case 'gte': {
      const ordered =
        descriptor.type === 'string'
          ? typeof actual === 'string'
          : descriptor.type === 'integer'
            ? Number.isSafeInteger(actual)
            : descriptor.type === 'number' && typeof actual === 'number' && Number.isFinite(actual)
      if (!ordered) return false
      return descriptor.op === 'lte' ? actual <= value : actual >= value
    }
    default:
      throw new Error(`unsupported filter operator ${JSON.stringify(descriptor.op)}`)
  }
}

function computeAggregate(spec, records) {
  if (spec.op === 'count') return records.length
  if (spec.op === 'groupCount') {
    const groups = new Map()
    for (const record of records) {
      if (!hasOwn(record, spec.field) || !isAggregateScalar(record[spec.field])) {
        throw new Error(`aggregate ${JSON.stringify(spec.name)} field ${JSON.stringify(spec.field)} must exist and be a JSON scalar on every filtered record`)
      }
      const value = record[spec.field]
      let bucket = groups.get(value)
      if (bucket === undefined) {
        bucket = {}
        Object.defineProperty(bucket, spec.as, { value: clone(value), enumerable: true, configurable: true, writable: true })
        bucket.count = 0
        groups.set(value, bucket)
      }
      bucket.count += 1
    }
    return [...groups.values()]
  }
  throw new Error(`unsupported aggregate operator ${JSON.stringify(spec.op)}`)
}

function cloneCounters(counters) {
  return {
    hits: { ...counters.hits },
    exhausts: counters.exhausts,
    supportHits: counters.supportHits,
    misses: counters.misses.map((miss) => ({ ...miss })),
    invalidRequests: counters.invalidRequests.map((item) => ({ ...item })),
  }
}

/**
 * 起一个 v2 状态化 stub。
 *
 * @param {unknown} document fixture v2 文档
 * @param {{record?: unknown}} [options] 只用于显式拒绝 v2 录制模式
 */
export function createStatefulStub(document, options = {}) {
  if (options?.record) {
    throw new Error('fixture v2 does not support record mode; recording is a v1-only workflow')
  }
  const fixture = normalizeFixtureV2(document)
  const generators = new Map()
  const counters = { hits: {}, exhausts: 0, supportHits: 0, misses: [], invalidRequests: [] }
  const hits = []
  let sequence = 0

  /**
   * 入站 pathname 逐段安全解码。调用方必须传原始 pathname（不能用 new URL(...).pathname，
   * WHATWG URL 会把 . / .. 段归一化，从而把 /device/../device/list 误当成合法 /device/list）。
   */
  function decodeRequestPathname(pathname) {
    if (pathname === '/') return { ok: true, segments: [] }
    if (!pathname.startsWith('/')) return { ok: false, reason: 'request path must start with /' }
    if (pathname.endsWith('/')) return { ok: false, reason: 'request path must not end with /' }
    const segments = []
    for (const part of pathname.slice(1).split('/')) {
      if (part.length === 0) return { ok: false, reason: 'request path must not contain empty segments' }
      let decoded
      try {
        decoded = decodeURIComponent(part)
      } catch {
        return { ok: false, reason: `invalid percent-encoding in path segment ${JSON.stringify(part)}` }
      }
      if (decoded === '.' || decoded === '..') return { ok: false, reason: `dot path segment ${JSON.stringify(decoded)} is not allowed` }
      if (/[\\/]/.test(decoded)) return { ok: false, reason: `decoded path segment ${JSON.stringify(part)} must not contain path separators` }
      segments.push(decoded)
    }
    return { ok: true, segments }
  }

  function findRouteMatches(method, parts) {
    const matches = []
    for (const route of fixture.routes) {
      if (route.method !== method || route.segments.length !== parts.length) continue
      const params = {}
      let matched = true
      for (let index = 0; index < route.segments.length; index += 1) {
        const segment = route.segments[index]
        if (segment.kind === 'static') {
          if (segment.value !== parts[index]) {
            matched = false
            break
          }
          continue
        }
        params[segment.name] = parts[index]
      }
      if (matched) matches.push({ route, params })
    }
    return matches
  }

  function parseQuery(searchParams, allowedNames, requiredNames) {
    const values = new Map()
    for (const name of searchParams.keys()) {
      if (!allowedNames.has(name)) return { ok: false, reason: `unexpected query parameter ${JSON.stringify(name)}` }
      if (searchParams.getAll(name).length > 1) return { ok: false, reason: `duplicate query parameter ${JSON.stringify(name)}` }
      values.set(name, searchParams.get(name))
    }
    for (const name of requiredNames) {
      if (!values.has(name)) return { ok: false, reason: `missing required query parameter ${JSON.stringify(name)}` }
    }
    return { ok: true, values }
  }

  function expandTemplate(node, context) {
    if (Array.isArray(node)) return node.map((item) => expandTemplate(item, context))
    if (!isPlainObject(node)) return node
    const keys = Object.keys(node)
    if (keys.length === 1 && keys[0].startsWith('$')) {
      switch (keys[0]) {
        case '$items':
          return clone(context.items)
        case '$total':
          return context.total
        case '$page':
          return context.page
        case '$pageSize':
          return context.pageSize
        case '$clock':
          return fixture.clock.now
        case '$record':
          return clone(context.record)
        case '$deleted':
          return clone(context.deleted)
        case '$snapshot':
          if (!hasOwn(context, 'snapshot')) throw new Error('$snapshot is only available on snapshot routes')
          return clone(context.snapshot)
        case '$aggregate': {
          const name = node[keys[0]]
          if (!isPlainObject(context.aggregates) || !hasOwn(context.aggregates, name)) {
            throw new Error(`unsupported aggregate placeholder ${JSON.stringify(name)}`)
          }
          return clone(context.aggregates[name])
        }
        default:
          throw new Error(`unsupported response placeholder ${keys[0]}`)
      }
    }
    const result = {}
    for (const [key, value] of Object.entries(node)) {
      Object.defineProperty(result, key, { value: expandTemplate(value, context), enumerable: true, configurable: true, writable: true })
    }
    return result
  }

  function ok(route, context) {
    return {
      status: route.response.status,
      body: expandTemplate(route.response.body, { clock: fixture.clock.now, ...context }),
      outcome: 'ok',
      routeId: route.id,
      operation: route.operation,
    }
  }

  function invalid(route, reason) {
    return {
      status: 400,
      body: { error: 'fixture_invalid_request', routeId: route.id, reason },
      outcome: 'invalid_request',
      routeId: route.id,
      operation: route.operation,
      invalidReason: reason,
    }
  }

  function handleQuery(route, searchParams) {
    const records = fixture.resources.get(route.resource)
    if (route.snapshot) {
      const query = parseQuery(searchParams, new Set(), [])
      if (!query.ok) return invalid(route, query.reason)
      if (records.length !== 1) {
        throw new Error(`snapshot resource ${JSON.stringify(route.resource)} must contain exactly one record, got ${records.length}`)
      }
      return ok(route, { snapshot: applyProjection(records[0], route.projection) })
    }
    const allowed = new Set(route.filter.map((item) => item.name))
    const required = route.filter.filter((item) => item.required).map((item) => item.name)
    if (route.pagination !== null) {
      allowed.add(route.pagination.pageParam)
      allowed.add(route.pagination.sizeParam)
    }
    for (const param of route.fixedParams) {
      allowed.add(param.name)
      if (param.required) required.push(param.name)
    }
    const query = parseQuery(searchParams, allowed, required)
    if (!query.ok) return invalid(route, query.reason)

    for (const param of route.fixedParams) {
      if (!query.values.has(param.name)) continue
      const coerced = coerceFixtureScalar(query.values.get(param.name), param.type, 'query')
      if (!coerced.ok) return invalid(route, `query parameter ${JSON.stringify(param.name)} must be ${param.type}`)
      if (param.kind === 'const' && !isDeepStrictEqual(coerced.value, param.value)) {
        return invalid(route, `query parameter ${JSON.stringify(param.name)} must equal ${JSON.stringify(param.value)}`)
      }
    }

    const comparisons = []
    for (const descriptor of route.filter) {
      if (!query.values.has(descriptor.name)) continue
      const coerced = coerceFixtureScalar(query.values.get(descriptor.name), descriptor.type, 'query')
      if (!coerced.ok) return invalid(route, `query parameter ${JSON.stringify(descriptor.name)} must be ${descriptor.type}`)
      comparisons.push({ descriptor, value: coerced.value })
    }

    let page
    let pageSize
    if (route.pagination !== null) {
      const pageRaw = query.values.get(route.pagination.pageParam)
      const sizeRaw = query.values.get(route.pagination.sizeParam)
      if (pageRaw === undefined) page = route.pagination.defaultPage
      else {
        const coerced = coerceFixtureScalar(pageRaw, 'integer', 'query')
        if (!coerced.ok || coerced.value < 1) return invalid(route, `query parameter ${JSON.stringify(route.pagination.pageParam)} must be a positive integer`)
        page = coerced.value
      }
      if (sizeRaw === undefined) pageSize = route.pagination.defaultSize
      else {
        const coerced = coerceFixtureScalar(sizeRaw, 'integer', 'query')
        if (!coerced.ok || coerced.value < 1) return invalid(route, `query parameter ${JSON.stringify(route.pagination.sizeParam)} must be a positive integer`)
        if (coerced.value > route.pagination.maxSize) {
          return invalid(route, `query parameter ${JSON.stringify(route.pagination.sizeParam)} must not exceed ${route.pagination.maxSize}`)
        }
        pageSize = coerced.value
      }
    }

    const filtered = records.filter((record) => comparisons.every(({ descriptor, value }) => matchesFilter(record, descriptor, value)))
    const items = route.pagination === null ? filtered : filtered.slice((page - 1) * pageSize, page * pageSize)
    const aggregates = {}
    for (const spec of route.aggregate) aggregates[spec.name] = computeAggregate(spec, filtered)
    return ok(route, {
      items: route.projection === null ? clone(items) : items.map((record) => applyProjection(record, route.projection)),
      total: filtered.length,
      page,
      pageSize,
      aggregates,
    })
  }

  async function handleInsert(route, searchParams, req) {
    const query = parseQuery(searchParams, new Set(), [])
    if (!query.ok) return invalid(route, query.reason)

    let raw
    try {
      raw = await readRequestText(req)
    } catch {
      return invalid(route, 'request body could not be read')
    }
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return invalid(route, 'request body must be valid JSON')
    }
    if (!isPlainObject(body)) return invalid(route, 'request body must be a JSON object')

    const allowedBodyNames = new Set(route.record.filter((spec) => spec.source === 'body').map((spec) => spec.name))
    for (const key of Object.keys(body)) {
      if (!allowedBodyNames.has(key)) return invalid(route, `unexpected body field ${JSON.stringify(key)}`)
    }

    const record = {}
    const pendingGenerators = new Map()
    for (const spec of route.record) {
      if (spec.source === 'body') {
        if (!hasOwn(body, spec.name)) {
          if (spec.required) return invalid(route, `missing required body field ${JSON.stringify(spec.name)}`)
          continue
        }
        const coerced = coerceFixtureScalar(body[spec.name], spec.type, 'body')
        if (!coerced.ok) return invalid(route, `body field ${JSON.stringify(spec.name)} must be ${spec.type}`)
        record[spec.field] = coerced.value
      } else if (spec.source === 'clock') {
        record[spec.field] = fixture.clock.now
      } else if (spec.source === 'const') {
        record[spec.field] = clone(spec.value)
      } else {
        const key = `${route.id}\u0000${spec.field}`
        const next = generators.get(key) ?? spec.start
        pendingGenerators.set(key, next)
        record[spec.field] = next
      }
    }

    const records = fixture.resources.get(route.resource)
    const conflicts = route.unique.filter((field) => records.some((existing) => hasOwn(existing, field) && isDeepStrictEqual(existing[field], record[field])))
    if (conflicts.length > 0) {
      return {
        status: 409,
        body: { error: 'fixture_conflict', routeId: route.id, reason: 'unique_conflict', fields: conflicts },
        outcome: 'business_error',
        routeId: route.id,
        operation: route.operation,
      }
    }

    // 先算出成功响应（模板已在校验期固定），再提交生成器与记录；任何失败路径都不会走到这里。
    const response = ok(route, { record: applyProjection(record, route.projection) })
    for (const [key, value] of pendingGenerators) generators.set(key, value + 1)
    records.push(record)
    return response
  }

  function handleDelete(route, searchParams, params) {
    const allowed = new Set(route.match.filter((item) => item.from === 'query').map((item) => item.name))
    const query = parseQuery(searchParams, allowed, [...allowed])
    if (!query.ok) return invalid(route, query.reason)

    const comparisons = []
    for (const selector of route.match) {
      const raw = selector.from === 'path' ? params[selector.name] : query.values.get(selector.name)
      const coerced = coerceFixtureScalar(raw, selector.type, selector.from)
      if (!coerced.ok) {
        const label = selector.from === 'path' ? 'path parameter' : 'query parameter'
        return invalid(route, `${label} ${JSON.stringify(selector.name)} must be ${selector.type}`)
      }
      comparisons.push({ field: selector.field, value: coerced.value })
    }

    const records = fixture.resources.get(route.resource)
    const matchedIndexes = []
    records.forEach((record, index) => {
      if (comparisons.every(({ field, value }) => hasOwn(record, field) && isDeepStrictEqual(record[field], value))) matchedIndexes.push(index)
    })
    if (matchedIndexes.length === 0) {
      return {
        status: 404,
        body: { error: 'fixture_not_found', routeId: route.id },
        outcome: 'business_error',
        routeId: route.id,
        operation: route.operation,
      }
    }
    if (matchedIndexes.length > 1) {
      return {
        status: 409,
        body: { error: 'fixture_conflict', routeId: route.id, reason: 'ambiguous_match', fields: [] },
        outcome: 'business_error',
        routeId: route.id,
        operation: route.operation,
      }
    }

    const [removed] = records.splice(matchedIndexes[0], 1)
    return ok(route, { deleted: applyProjection(removed, route.projection) })
  }

  const server = createServer(async (req, res) => {
    const method = String(req.method ?? 'GET').toUpperCase()
    const rawPath = req.url ?? '/'
    let result
    try {
      const rawPathname = rawPath.split('?')[0] || '/'
      const decodedPath = decodeRequestPathname(rawPathname)
      if (!decodedPath.ok) {
        result = {
          status: 400,
          body: { error: 'fixture_invalid_request', reason: decodedPath.reason },
          outcome: 'invalid_request',
          invalidReason: decodedPath.reason,
        }
      } else {
        const url = new URL(rawPath, 'http://stub.invalid')
        const matches = findRouteMatches(method, decodedPath.segments)
        if (matches.length === 0) {
          result = {
            status: 404,
            body: { error: 'fixture_unknown_route', method, path: rawPath },
            outcome: 'missing',
            miss: true,
          }
        } else if (matches.length > 1) {
          result = {
            status: 500,
            body: { error: 'fixture_ambiguous_route', method, path: rawPath },
            outcome: 'ambiguous_route',
            invalidReason: `ambiguous route match: ${matches.map((item) => item.route.id).join(', ')}`,
          }
        } else {
          const { route, params } = matches[0]
          if (route.operation === 'query') result = handleQuery(route, url.searchParams)
          else if (route.operation === 'insert') result = await handleInsert(route, url.searchParams, req)
          else result = handleDelete(route, url.searchParams, params)
        }
      }
    } catch (error) {
      result = {
        status: 500,
        body: { error: 'fixture_internal_error', message: String(error?.message ?? error) },
        outcome: 'internal_error',
        invalidReason: String(error?.message ?? error),
      }
    }

    const key = `${method} ${rawPath}`
    counters.hits[key] = (counters.hits[key] ?? 0) + 1
    sequence += 1
    const hit = { seq: sequence, method, path: rawPath, status: result.status, outcome: result.outcome }
    if (result.routeId !== undefined) hit.routeId = result.routeId
    if (result.operation !== undefined) hit.operation = result.operation
    hits.push(hit)
    if (result.miss === true) counters.misses.push({ method, path: rawPath })
    if (result.invalidReason !== undefined) {
      counters.invalidRequests.push({
        method,
        path: rawPath,
        ...(result.routeId === undefined ? {} : { routeId: result.routeId }),
        reason: result.invalidReason,
      })
    }
    writeJson(res, result.status, result.body)
  })

  const listening = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address()))
  })

  return {
    get url() {
      const address = server.address()
      return address === null || typeof address === 'string' ? '' : `http://127.0.0.1:${address.port}`
    },
    get ready() {
      return listening
    },
    fixtureId: fixture.fixtureId,
    get clock() {
      return { ...fixture.clock }
    },
    counters,
    hits,
    /** 当前资源状态与固定时钟的深拷贝，供写前后断言使用。 */
    state() {
      return {
        clock: { ...fixture.clock },
        resources: Object.fromEntries([...fixture.resources.entries()].map(([name, records]) => [name, clone(records)])),
      }
    },
    snapshot() {
      return cloneCounters(counters)
    },
    exportRecording() {
      throw new Error('fixture v2 does not support recording')
    },
    serializeRecording() {
      throw new Error('fixture v2 does not support recording')
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections?.()
      })
    },
  }
}

export { FixtureValidationError }
export { WRITE_METHODS }
