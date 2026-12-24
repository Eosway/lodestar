import type { RouteHint } from '@eosway/lodestar-spec'

export type RouteHintErrorFactory = (code: 'invalid_routes' | 'routes_too_large', status: 400 | 413) => Error

function defaultRouteHintError(code: 'invalid_routes' | 'routes_too_large', status: 400 | 413): Error {
  const error = new Error(code) as Error & { code: string; status: number }
  error.code = code
  error.status = status
  return error
}

export const MAX_CONVERSATION_ID = 128
export const MAX_ROUTES = 512
export const MAX_ROUTES_BYTES = 65_536
export const MAX_ROUTE_PATH = 120
export const MAX_ROUTE_TITLE = 40
export const MAX_ROUTE_QUERY_KEYS = 8
export const MAX_ROUTE_QUERY_KEY = 40
// eslint-disable-next-line no-control-regex -- 控制字符正是这里要拒掉的东西
const ROUTE_PATH_PATTERN = /^\/[^\s\u0000-\u001F\u007F-\u009F\u2028\u2029（）()]*$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 解析并规范化本轮运行期页面白名单；多余字段、错误类型/超限一律明确拒绝。 */
export function parseRouteHints(value: unknown, createError: RouteHintErrorFactory = defaultRouteHintError): readonly RouteHint[] | undefined {
  if (value === undefined) return undefined
  let items: readonly unknown[]
  if (Array.isArray(value)) items = value
  else if (isPlainObject(value) && Object.keys(value).length === 0) items = []
  else throw createError('invalid_routes', 400)
  if (items.length > MAX_ROUTES) throw createError('routes_too_large', 413)
  const routes: RouteHint[] = []
  for (const item of items) {
    if (!isPlainObject(item)) throw createError('invalid_routes', 400)
    for (const key of Object.keys(item)) {
      if (key !== 'path' && key !== 'title' && key !== 'query') throw createError('invalid_routes', 400)
    }
    const path = item.path
    if (typeof path !== 'string' || path.length > MAX_ROUTE_PATH || !ROUTE_PATH_PATTERN.test(path)) {
      throw createError('invalid_routes', 400)
    }
    const title = item.title
    if (title !== undefined && (typeof title !== 'string' || title.length > MAX_ROUTE_TITLE)) {
      throw createError('invalid_routes', 400)
    }
    let query: string[] | undefined
    if (item.query !== undefined) {
      if (!Array.isArray(item.query) || item.query.length > MAX_ROUTE_QUERY_KEYS) {
        throw createError('invalid_routes', 400)
      }
      query = []
      for (const key of item.query) {
        if (typeof key !== 'string' || key.length > MAX_ROUTE_QUERY_KEY) throw createError('invalid_routes', 400)
        query.push(key)
      }
    }
    routes.push({
      path,
      ...(title === undefined ? {} : { title }),
      ...(query === undefined ? {} : { query }),
    })
  }
  if (Buffer.byteLength(JSON.stringify(routes), 'utf8') > MAX_ROUTES_BYTES) {
    throw createError('routes_too_large', 413)
  }
  return routes
}
