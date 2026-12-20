/**
 * Fixture v2 的静态契约校验与规范化。
 *
 * v2 不是 v1 的宽松小改：它没有回放队列、没有 support/wildcard，只有「资源初始状态 + 路由操作」。
 * 所以这里对未知键全部报错，尤其是 v1 的 `times`/`support`/`wildcard`/`query`：
 * 留着它们会让夹具看起来还在按次数回放，实际却由状态引擎回答，是最危险的一类假绿。
 *
 * 校验一次报全，便于 lint 与测试直接引用 structured `issues`。
 */

export const FIXTURE_V2_SCHEMA_VERSION = 2
export const FIXTURE_SCALAR_TYPES = ['string', 'integer', 'number', 'boolean']
export const FIXTURE_ROUTE_OPERATIONS = ['query', 'insert', 'delete']
export const FIXTURE_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
const FIXTURE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const CLOCK_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]*$/
const QUERY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const RESOURCE_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 兼容旧调用方：凡带 schemaVersion 的文档都走 v2 校验分支，不再当 v1 routes 数组。 */
export function looksLikeFixtureDocument(value) {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, 'schemaVersion')
}

export class FixtureValidationError extends Error {
  constructor(issues) {
    const text = issues.map((item) => `${item.path}: ${item.message}`).join('; ')
    super(`fixture v2 validation failed (${issues.length}): ${text}`)
    this.name = 'FixtureValidationError'
    this.issues = issues
  }
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/**
 * 校验 fixture v2 文档。
 *
 * @param {unknown} document 解析后的 JSON 值
 * @returns {{ok: boolean, issues: Array<{path: string, code: string, message: string}>}}
 */
export function validateFixtureV2(document) {
  const issues = []
  const add = (path, message, code = 'invalid') => issues.push({ path, code, message })
  const warnUnknown = (value, allowed, path, legacy = []) => {
    if (!isPlainObject(value)) return
    for (const key of Object.keys(value)) {
      if (allowed.includes(key)) continue
      if (legacy.includes(key)) {
        add(`${path}.${key}`, `legacy fixture v1 field "${key}" is forbidden in fixture v2`, 'legacy_field')
      } else {
        add(`${path}.${key}`, `unknown field "${key}" (allowed: ${allowed.join(', ')})`, 'unknown_field')
      }
    }
  }

  if (!isPlainObject(document)) {
    add('$', 'fixture v2 document must be a JSON object')
    return { ok: false, issues }
  }

  warnUnknown(document, ['schemaVersion', 'fixtureId', 'clock', 'resources', 'routes'], '$', ['times', 'support', 'wildcard'])
  if (document.schemaVersion !== FIXTURE_V2_SCHEMA_VERSION) {
    add('schemaVersion', `must be ${FIXTURE_V2_SCHEMA_VERSION}, got ${JSON.stringify(document.schemaVersion)}`, 'unsupported_version')
  }
  if (typeof document.fixtureId !== 'string' || !FIXTURE_ID.test(document.fixtureId)) {
    add('fixtureId', 'must be a non-empty identifier matching [A-Za-z0-9][A-Za-z0-9._-]*')
  }

  // 固定时钟：要求带时区，防止某份夹具偷偷依赖宿主本地时区。
  if (!isPlainObject(document.clock)) {
    add('clock', 'must be an object with a fixed "now" timestamp')
  } else {
    warnUnknown(document.clock, ['now'], 'clock')
    if (typeof document.clock.now !== 'string' || !CLOCK_PATTERN.test(document.clock.now) || !Number.isFinite(Date.parse(document.clock.now))) {
      add('clock.now', 'must be an ISO-8601 timestamp with an explicit timezone (Z or ±HH:MM)')
    }
  }

  const resourceNames = new Set()
  if (!isPlainObject(document.resources)) {
    add('resources', 'must be an object mapping resource name to an initial record array')
  } else {
    for (const [name, records] of Object.entries(document.resources)) {
      if (!IDENTIFIER.test(name)) {
        add(`resources.${name}`, 'resource name must match [A-Za-z_][A-Za-z0-9_]*')
        continue
      }
      resourceNames.add(name)
      if (!Array.isArray(records)) {
        add(`resources.${name}`, 'must be an array of initial records')
        continue
      }
      records.forEach((record, recordIndex) => {
        if (!isPlainObject(record)) add(`resources.${name}[${recordIndex}]`, 'each initial record must be an object')
      })
    }
  }

  if (!Array.isArray(document.routes) || document.routes.length === 0) {
    add('routes', 'must be a non-empty array of state-backed routes')
    return { ok: issues.length === 0, issues }
  }

  const routeIds = new Map()
  const patterns = []
  document.routes.forEach((route, index) => {
    const path = `routes[${index}]`
    if (!isPlainObject(route)) {
      add(path, 'route must be an object')
      return
    }
    const operation = route.operation
    const allowed = ['id', 'operation', 'method', 'path', 'resource', 'response']
    if (operation === 'query') allowed.push('filter', 'pagination')
    else if (operation === 'insert') allowed.push('record', 'unique')
    else if (operation === 'delete') allowed.push('match')
    warnUnknown(route, allowed, path, ['times', 'support', 'wildcard', 'query'])

    if (!FIXTURE_ROUTE_OPERATIONS.includes(operation)) {
      add(`${path}.operation`, `must be one of ${FIXTURE_ROUTE_OPERATIONS.join('/')}, got ${JSON.stringify(operation)}`)
    }
    const expectedMethod = operation === 'query' ? 'GET' : operation === 'insert' ? 'POST' : operation === 'delete' ? 'DELETE' : undefined
    if (expectedMethod !== undefined && route.method !== expectedMethod) {
      add(`${path}.method`, `operation "${operation}" requires method ${expectedMethod}, got ${JSON.stringify(route.method)}`)
    }

    if (typeof route.id !== 'string' || !FIXTURE_ID.test(route.id)) {
      add(`${path}.id`, 'must be a non-empty id matching [A-Za-z0-9][A-Za-z0-9._-]*')
    } else if (routeIds.has(route.id)) {
      add(`${path}.id`, `duplicate route id "${route.id}" (already declared at routes[${routeIds.get(route.id)}])`)
    } else {
      routeIds.set(route.id, index)
    }

    const parsedPath = parsePathPattern(route.path)
    if (parsedPath.problem !== undefined) {
      add(`${path}.path`, parsedPath.problem)
    } else {
      if (operation !== 'delete' && parsedPath.params.length > 0) {
        add(`${path}.path`, `only delete routes may contain :params; operation "${operation}" paths must be static`)
      }
      const pattern = { method: route.method, segments: parsedPath.segments, index, id: String(route.id ?? index), pathText: route.path }
      for (const earlier of patterns) {
        if (earlier.method === route.method && patternsOverlap(earlier.segments, pattern.segments)) {
          add(`${path}.path`, `route pattern overlaps routes[${earlier.index}] (${earlier.method} ${earlier.pathText}); fixture v2 routes must be unambiguous`)
          break
        }
      }
      patterns.push(pattern)
    }

    if (!resourceNames.has(route.resource)) {
      add(`${path}.resource`, `must name an existing resources entry, got ${JSON.stringify(route.resource)}`)
    }

    if (operation === 'query') {
      const filterNames = new Set()
      if (route.filter !== undefined) {
        if (!isPlainObject(route.filter)) {
          add(`${path}.filter`, 'must be an object mapping query parameter name to {field, type, required?}')
        } else {
          for (const [name, descriptor] of Object.entries(route.filter)) {
            const at = `${path}.filter.${name}`
            if (!QUERY_NAME.test(name)) add(at, 'query parameter name has an unsupported character')
            filterNames.add(name)
            if (!isPlainObject(descriptor)) {
              add(at, 'filter descriptor must be an object')
              continue
            }
            warnUnknown(descriptor, ['field', 'type', 'required'], at)
            if (typeof descriptor.field !== 'string' || !RESOURCE_FIELD.test(descriptor.field)) {
              add(`${at}.field`, 'must be a record field name')
            }
            if (!FIXTURE_SCALAR_TYPES.includes(descriptor.type)) {
              add(`${at}.type`, `must be one of ${FIXTURE_SCALAR_TYPES.join('/')}`)
            }
            if (descriptor.required !== undefined && typeof descriptor.required !== 'boolean') {
              add(`${at}.required`, 'must be a boolean')
            }
          }
        }
      }

      let hasPagination = false
      if (route.pagination !== undefined) {
        const at = `${path}.pagination`
        if (!isPlainObject(route.pagination)) {
          add(at, 'must be an object')
        } else {
          hasPagination = true
          warnUnknown(route.pagination, ['pageParam', 'sizeParam', 'defaultPage', 'defaultSize', 'maxSize'], at)
          const { pageParam, sizeParam, defaultPage, defaultSize, maxSize } = route.pagination
          if (typeof pageParam !== 'string' || !QUERY_NAME.test(pageParam)) add(`${at}.pageParam`, 'must be a valid query parameter name')
          if (typeof sizeParam !== 'string' || !QUERY_NAME.test(sizeParam)) add(`${at}.sizeParam`, 'must be a valid query parameter name')
          if (pageParam === sizeParam) add(`${at}.sizeParam`, 'must differ from pageParam')
          if (filterNames.has(pageParam)) add(`${at}.pageParam`, `collides with filter parameter "${pageParam}"`)
          if (filterNames.has(sizeParam)) add(`${at}.sizeParam`, `collides with filter parameter "${sizeParam}"`)
          if (!isPositiveInteger(defaultPage)) add(`${at}.defaultPage`, 'must be a positive integer')
          if (!isPositiveInteger(defaultSize)) add(`${at}.defaultSize`, 'must be a positive integer')
          if (!isPositiveInteger(maxSize)) add(`${at}.maxSize`, 'must be a positive integer')
          if (isPositiveInteger(defaultSize) && isPositiveInteger(maxSize) && defaultSize > maxSize) {
            add(`${at}.defaultSize`, 'must not exceed maxSize')
          }
        }
      }

      if (!isPlainObject(route.response)) {
        add(`${path}.response`, 'must be an object with status and body')
      } else {
        warnUnknown(route.response, ['status', 'body'], `${path}.response`)
        if (!Number.isInteger(route.response.status) || route.response.status < 200 || route.response.status > 299) {
          add(`${path}.response.status`, 'must be an integer in 200–299; v2 errors are produced by the state engine, not by decoy success routes')
        }
        if (!hasOwn(route.response, 'body')) {
          add(`${path}.response.body`, 'is required')
        } else {
          const counts = validateResponseTemplate(route.response.body, 'query', hasPagination, `${path}.response.body`, add)
          if (counts.items < 1) add(`${path}.response.body`, 'query response must contain at least one {"$items": true} placeholder so reads expose live state')
        }
      }
      return
    }

    if (operation === 'insert') {
      if (!isPlainObject(route.record) || Object.keys(route.record).length === 0) {
        add(`${path}.record`, 'must be a non-empty object mapping record field to a value source')
      } else {
        const bodyNames = new Set()
        for (const [field, spec] of Object.entries(route.record)) {
          const at = `${path}.record.${field}`
          if (!RESOURCE_FIELD.test(field)) {
            add(at, 'record field name must match [A-Za-z_][A-Za-z0-9_]*')
            continue
          }
          validateRecordFieldSpec(spec, at, bodyNames, add)
        }
      }
      if (!Array.isArray(route.unique) || route.unique.length === 0) {
        add(`${path}.unique`, 'must be a non-empty array of record field names forming the unique key')
      } else {
        const seen = new Set()
        route.unique.forEach((field, fieldIndex) => {
          if (typeof field !== 'string' || !isPlainObject(route.record) || !hasOwn(route.record, field)) {
            add(`${path}.unique[${fieldIndex}]`, `must name a field declared in routes[${index}].record`)
          } else if (seen.has(field)) {
            add(`${path}.unique[${fieldIndex}]`, `duplicate unique field "${field}"`)
          } else {
            seen.add(field)
          }
        })
      }
      if (!isPlainObject(route.response)) {
        add(`${path}.response`, 'must be an object with status and body')
      } else {
        warnUnknown(route.response, ['status', 'body'], `${path}.response`)
        if (!Number.isInteger(route.response.status) || route.response.status < 200 || route.response.status > 299) {
          add(`${path}.response.status`, 'must be an integer in 200–299; insert success is emitted only after the record is appended')
        }
        if (!hasOwn(route.response, 'body')) add(`${path}.response.body`, 'is required')
        else validateResponseTemplate(route.response.body, 'insert', false, `${path}.response.body`, add)
      }
      return
    }

    if (operation === 'delete') {
      const pathParams = new Set(parsedPath.params ?? [])
      const referencedPathParams = new Set()
      if (!isPlainObject(route.match) || Object.keys(route.match).length === 0) {
        add(`${path}.match`, 'must be a non-empty object mapping record field to a selector')
      } else {
        for (const [field, selector] of Object.entries(route.match)) {
          const at = `${path}.match.${field}`
          if (!RESOURCE_FIELD.test(field)) {
            add(at, 'match field name must match [A-Za-z_][A-Za-z0-9_]*')
            continue
          }
          if (!isPlainObject(selector)) {
            add(at, 'match selector must be an object')
            continue
          }
          warnUnknown(selector, ['from', 'name', 'type'], at)
          if (selector.from !== 'path' && selector.from !== 'query') {
            add(`${at}.from`, 'must be "path" or "query"')
          }
          if (typeof selector.name !== 'string' || selector.name.length === 0) {
            add(`${at}.name`, 'must be a non-empty parameter name')
          } else if (selector.from === 'path') {
            referencedPathParams.add(selector.name)
            if (!PARAM_NAME.test(selector.name) || !pathParams.has(selector.name)) {
              add(`${at}.name`, `path parameters declared by the route are: ${[...pathParams].join(', ') || '(none)'}`)
            }
          } else if (selector.from === 'query' && !QUERY_NAME.test(selector.name)) {
            add(`${at}.name`, 'query parameter name has an unsupported character')
          }
          if (!FIXTURE_SCALAR_TYPES.includes(selector.type)) {
            add(`${at}.type`, `must be one of ${FIXTURE_SCALAR_TYPES.join('/')}`)
          }
        }
      }
      for (const name of pathParams) {
        if (!referencedPathParams.has(name)) add(`${path}.path`, `path parameter ":${name}" is not used by any match selector`)
      }
      if (!isPlainObject(route.response)) {
        add(`${path}.response`, 'must be an object with status and body')
      } else {
        warnUnknown(route.response, ['status', 'body'], `${path}.response`)
        if (!Number.isInteger(route.response.status) || route.response.status < 200 || route.response.status > 299) {
          add(`${path}.response.status`, 'must be an integer in 200–299; delete success is emitted only after the record is removed')
        }
        if (!hasOwn(route.response, 'body')) add(`${path}.response.body`, 'is required')
        else validateResponseTemplate(route.response.body, 'delete', false, `${path}.response.body`, add)
      }
    }
  })

  return { ok: issues.length === 0, issues }
}

export function assertFixtureV2(document) {
  const result = validateFixtureV2(document)
  if (!result.ok) throw new FixtureValidationError(result.issues)
  return document
}

/**
 * 校验通过后构造 stub 使用的规范化模型；调用方必须先校验或直接调用本函数（会再校验一次）。
 * 这里返回的 resources 是独立拷贝，stub 的后续写不会回写调用方文档。
 */
export function normalizeFixtureV2(document) {
  assertFixtureV2(document)
  const resources = new Map()
  for (const [name, records] of Object.entries(document.resources)) {
    resources.set(name, structuredClone(records))
  }
  const routes = document.routes.map((route) => normalizeRoute(route))
  return {
    fixtureId: document.fixtureId,
    clock: { now: document.clock.now },
    resources,
    routes,
  }
}

/**
 * 共享的 fixture 文件值加载器：根据文档形状选择 v2 校验或 v1 路由数组。
 * - v2：`looksLikeFixtureDocument(parsed)` 后立即 assertFixtureV2，返回原文档供 createStub 状态引擎消费；
 * - v1：数组或 `{routes: []}`，原样返回路由数组；
 * - invalid：其余形状由调用方按各自的旧错误码/文案拒绝，避免 runner/gate 各自复制 v2 分支。
 */
export function prepareFixtureDocument(parsed) {
  if (looksLikeFixtureDocument(parsed)) {
    assertFixtureV2(parsed)
    return { format: 'v2', value: parsed, routeCount: parsed.routes.length }
  }
  const routes = Array.isArray(parsed) ? parsed : parsed?.routes
  if (!Array.isArray(routes)) return { format: 'invalid', value: undefined, routeCount: 0 }
  return { format: 'v1', value: routes, routeCount: routes.length }
}

function normalizeRoute(route) {
  const parsed = parsePathPattern(route.path)
  const base = {
    id: route.id,
    operation: route.operation,
    method: route.method,
    path: route.path,
    segments: parsed.segments,
    params: parsed.params,
    resource: route.resource,
    response: { status: route.response.status, body: structuredClone(route.response.body) },
  }
  if (route.operation === 'query') {
    const filter = Object.entries(route.filter ?? {}).map(([name, descriptor]) => ({
      name,
      field: descriptor.field,
      type: descriptor.type,
      required: descriptor.required === true,
    }))
    const pagination =
      route.pagination === undefined
        ? null
        : {
            pageParam: route.pagination.pageParam,
            sizeParam: route.pagination.sizeParam,
            defaultPage: route.pagination.defaultPage,
            defaultSize: route.pagination.defaultSize,
            maxSize: route.pagination.maxSize,
          }
    return { ...base, filter, pagination }
  }
  if (route.operation === 'insert') {
    return {
      ...base,
      record: Object.entries(route.record).map(([field, spec]) => ({
        field,
        source: spec.from === 'clock' ? 'clock' : hasOwn(spec, 'generate') ? 'generate' : hasOwn(spec, 'const') ? 'const' : 'body',
        ...(spec.from === 'body' ? { name: spec.name, type: spec.type, required: spec.required !== false } : {}),
        ...(hasOwn(spec, 'generate') ? { start: spec.start } : {}),
        ...(hasOwn(spec, 'const') ? { value: structuredClone(spec.const) } : {}),
      })),
      unique: [...route.unique],
    }
  }
  return {
    ...base,
    match: Object.entries(route.match).map(([field, selector]) => ({
      field,
      from: selector.from,
      name: selector.name,
      type: selector.type,
    })),
  }
}

function validateRecordFieldSpec(spec, at, bodyNames, add) {
  if (!isPlainObject(spec)) {
    add(at, 'field source must be an object')
    return
  }
  if (hasOwn(spec, 'generate')) {
    if (spec.generate !== 'increment') add(`${at}.generate`, 'only "increment" is supported')
    if (!Number.isSafeInteger(spec.start)) add(`${at}.start`, 'must be a safe integer')
    for (const key of Object.keys(spec)) if (key !== 'generate' && key !== 'start') add(`${at}.${key}`, `unknown field "${key}"`)
    return
  }
  if (hasOwn(spec, 'const')) {
    for (const key of Object.keys(spec)) if (key !== 'const') add(`${at}.${key}`, `unknown field "${key}"`)
    return
  }
  if (spec.from === 'clock') {
    for (const key of Object.keys(spec)) if (key !== 'from') add(`${at}.${key}`, `unknown field "${key}"`)
    return
  }
  if (spec.from !== 'body') {
    add(`${at}.from`, 'must be "body" or "clock"')
    return
  }
  const allowed = ['from', 'name', 'type', 'required']
  for (const key of Object.keys(spec)) if (!allowed.includes(key)) add(`${at}.${key}`, `unknown field "${key}"`)
  if (typeof spec.name !== 'string' || spec.name.length === 0) {
    add(`${at}.name`, 'must be a non-empty request body field name')
  } else if (bodyNames.has(spec.name)) {
    add(`${at}.name`, `body field "${spec.name}" is mapped more than once`)
  } else {
    bodyNames.add(spec.name)
  }
  if (!FIXTURE_SCALAR_TYPES.includes(spec.type)) add(`${at}.type`, `must be one of ${FIXTURE_SCALAR_TYPES.join('/')}`)
  if (spec.required !== undefined && typeof spec.required !== 'boolean') add(`${at}.required`, 'must be a boolean')
}

const PLACEHOLDERS_BY_OPERATION = {
  query: ['$items', '$total', '$page', '$pageSize', '$clock'],
  insert: ['$record', '$clock'],
  delete: ['$deleted', '$clock'],
}

function validateResponseTemplate(body, operation, hasPagination, at, add) {
  const counts = { items: 0 }
  const allowed = PLACEHOLDERS_BY_OPERATION[operation]
  const visit = (value, path) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    if (!isPlainObject(value)) return
    const keys = Object.keys(value)
    const dollarKeys = keys.filter((key) => key.startsWith('$'))
    if (dollarKeys.length > 0) {
      if (keys.length !== 1 || dollarKeys.length !== 1) {
        add(path, 'placeholder object must contain exactly one "$..." key and nothing else')
        return
      }
      const key = dollarKeys[0]
      if (!allowed.includes(key)) {
        add(`${path}.${key}`, `placeholder not allowed for ${operation} response (allowed: ${allowed.join(', ')})`)
        return
      }
      if (key === '$page' || key === '$pageSize') {
        if (!hasPagination) add(`${path}.${key}`, 'pagination placeholder requires a pagination declaration')
      }
      if (value[key] !== true) add(`${path}.${key}`, 'placeholder value must be true')
      if (key === '$items') counts.items += 1
      return
    }
    for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
  }
  visit(body, at)
  return counts
}

function parsePathPattern(pathValue) {
  if (typeof pathValue !== 'string' || pathValue.length === 0 || !pathValue.startsWith('/')) {
    return { problem: 'must be a string starting with /' }
  }
  if (/[?#*\s]/.test(pathValue)) return { problem: 'must not contain ?, #, *, or whitespace' }
  if (pathValue === '/') return { segments: [], params: [] }
  if (pathValue.endsWith('/')) return { problem: 'must not end with /' }
  const segments = []
  const params = []
  for (const part of pathValue.slice(1).split('/')) {
    if (part.length === 0) return { problem: 'must not contain empty path segments' }
    if (part.startsWith(':')) {
      const name = part.slice(1)
      if (!PARAM_NAME.test(name)) return { problem: `invalid path parameter ${JSON.stringify(part)}` }
      if (params.includes(name)) return { problem: `duplicate path parameter ":${name}"` }
      params.push(name)
      segments.push({ kind: 'param', name })
    } else {
      if (part.includes(':')) return { problem: '":" is only allowed as the first character of a whole path segment' }
      let decoded
      try {
        decoded = decodeURIComponent(part)
      } catch {
        return { problem: `static path segment ${JSON.stringify(part)} has invalid percent-encoding` }
      }
      if (decoded.length === 0) return { problem: 'must not contain empty path segments' }
      if (decoded === '.' || decoded === '..') return { problem: `static path segment ${JSON.stringify(part)} must not be . or ..` }
      if (/[\\/]/.test(decoded)) return { problem: `static path segment ${JSON.stringify(part)} must not contain path separators` }
      if (/[?#*\s]/.test(decoded)) return { problem: 'must not contain ?, #, *, or whitespace' }
      if (decoded.includes(':')) return { problem: '":" is only allowed as the first character of a whole path segment' }
      segments.push({ kind: 'static', value: decoded })
    }
  }
  return { segments, params }
}

function patternsOverlap(left, right) {
  if (left.length !== right.length) return false
  return left.every((segment, index) => {
    const other = right[index]
    if (segment.kind === 'static' && other.kind === 'static') return segment.value === other.value
    return true
  })
}

/** 供 stub 做严格标量转换；失败返回 undefined，由调用方区分「缺字段」与「类型错」。 */
export function coerceFixtureScalar(value, type, source = 'body') {
  if (source === 'body') {
    if (type === 'string') return typeof value === 'string' ? { ok: true, value } : { ok: false }
    if (type === 'boolean') return typeof value === 'boolean' ? { ok: true, value } : { ok: false }
    if (type === 'integer') return Number.isSafeInteger(value) ? { ok: true, value } : { ok: false }
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value) ? { ok: true, value } : { ok: false }
    return { ok: false }
  }
  if (typeof value !== 'string') return { ok: false }
  if (type === 'string') return { ok: true, value }
  if (type === 'integer') {
    if (!/^-?(?:0|[1-9]\d*)$/.test(value)) return { ok: false }
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? { ok: true, value: parsed } : { ok: false }
  }
  if (type === 'number') {
    if (value.trim().length === 0) return { ok: false }
    const parsed = Number(value)
    return Number.isFinite(parsed) ? { ok: true, value: parsed } : { ok: false }
  }
  if (type === 'boolean') {
    if (value === 'true') return { ok: true, value: true }
    if (value === 'false') return { ok: true, value: false }
    return { ok: false }
  }
  return { ok: false }
}

export { isStringArray }
