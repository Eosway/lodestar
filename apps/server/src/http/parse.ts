import type { RouteHint } from '@eosway/lodestar-spec'

/** 提意见退回的正文上限：够说清理由，又不会把事件流撑成聊天记录。 */
export const MAX_CONFIRMATION_COMMENT = 500

/** 读取提交层幂等键：缺省返回 undefined，值不合法返回 null。 */
export function readIdempotencyKey(value: string | string[] | undefined): string | undefined | null {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return null
  if (value.length === 0 || value.length > 200) return null
  return value
}

/** 解析有界整数；非法值返回 undefined，由调用方回 400。 */
export function boundedInt(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined
}

/** 会话 id 的长度上限：与幂等键同口径，够放 UUID，又不至于让调用方拿它当存储用。 */
export const MAX_CONVERSATION_ID = 200

/** 会话标题上限：够写一句摘要，又不至于把会话列表的一行撑成一段正文。 */
export const MAX_CONVERSATION_TITLE = 100

/**
 * 读取新建会话的标题：缺省返回 `undefined`（由服务端起名），形状不合法返回 `null`。
 *
 * 只判形状——非空、不超过上限。纯空白也算空：一个全空格的标题在列表里就是一行空白，
 * 调用方要的结果与「没给标题」没有区别，让它走缺省比落库更诚实。
 */
export function readConversationTitle(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return null
  if (value.length > MAX_CONVERSATION_TITLE) return null
  if (value.trim().length === 0) return null
  return value
}

/**
 * 读取提交层会话 id：缺省返回 `undefined`（独立提交），形状不合法返回 `null`。
 *
 * 只收字符串、且**不接受空串**：`''` 会被当成「有会话但空 id」，那种请求除了让
 * 数据库里多一个空 id 行、或者让用户看见 404，没有任何正解。
 */
export function readConversationId(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > MAX_CONVERSATION_ID) return null
  return value
}

/**
 * `body.routes` 的条数与序列化体积上限。
 *
 * 实测口径（2026-12-07，真机面板）：`router.getRoutes()` 184 条，过滤掉常量路由、带参路由
 * 与非法路径后 **174 条、序列化 11.2 KB**——按「菜单叶子数 86」估是错的方向，真实路由表
 * 含子路由。这两个数是**防护值，不是契约**：目的是挡住「拿它当存储用」的调用方，
 * 不是告诉面板「最多只能有这么多页」。再涨就调这两个常量，不要靠调用方裁剪菜单。
 */
export const MAX_ROUTES = 512
export const MAX_ROUTES_BYTES = 65_536
const MAX_ROUTE_PATH = 120
const MAX_ROUTE_TITLE = 40
const MAX_ROUTE_QUERY_KEYS = 8
const MAX_ROUTE_QUERY_KEY = 40

/**
 * 合法路径：必须以 `/` 开头，且不含任何空白、控制字符与括号。
 *
 * 空白与控制字符的理由是「能写进 URL 的才配进白名单」——`/a b` 这种路径页面上根本不存在，
 * 放进来只会让模型永远跳不过去。括号被一并禁掉是因为 prompt 段用 `（…）` 承载标题：
 * 路径里带括号能凭空伪造出结构（见 `apps/server/src/prompt.ts` 的 `routeLine`）。
 * 这比把路径在 prompt 里改写安全——改写会让「显示的路径」与「白名单里的路径」不是同一个字符串。
 */
// eslint-disable-next-line no-control-regex -- 控制字符正是这里要拒掉的东西
const PATH_PATTERN = /^\/[^\s\u0000-\u001F\u007F-\u009F\u2028\u2029（）()]*$/

/** `body.routes` 的解析结果：要么得到一张规范化的白名单，要么带上该回的错误。 */
export type RoutesInput =
  | { readonly ok: true; readonly routes: readonly RouteHint[] | undefined }
  | { readonly ok: false; readonly status: 400; readonly error: string; readonly message: string }

/**
 * 解析客户端声明的可跳转页面。
 *
 * 这里只做「形状与体积」把关，**不判断路径是否真实存在**——服务端没有前端路由表，
 * 判不了。真正的约束是运行期白名单：不在表里就 `NAVIGATE_ROUTE_UNKNOWN`。
 *
 * 只回填 `path`/`title`/`query` 三个已知字段：多余字段原样透传会把客户端可控的任意
 * JSON 带进 system prompt，白名单只需要这三样。
 *
 * 空数组与「没传」**不是一回事**：没传 = 这套部署没有可跳页面的概念，运行期不校验；
 * 传了 `[]` = 声明了「一个页面都没有」，运行期任何跳转都会被 `NAVIGATE_ROUTE_UNKNOWN` 拒掉
 * （fail closed）。前端菜单异步加载完发现为空时正好走后者——那时若当成「没声明」，
 * 模型就能随便编路径。
 */
export function readRoutes(value: unknown): RoutesInput {
  if (value === undefined) return { ok: true, routes: undefined }
  if (!Array.isArray(value)) {
    return { ok: false, status: 400, error: 'invalid_routes', message: 'body.routes 必须是数组' }
  }
  if (value.length > MAX_ROUTES) {
    return {
      ok: false,
      status: 400,
      error: 'routes_too_large',
      message: `body.routes 过多：当前 ${value.length} 条，上限 ${MAX_ROUTES} 条`,
    }
  }

  const routes: RouteHint[] = []
  for (const [index, item] of value.entries()) {
    const route = readRoute(item)
    if (route === undefined) return routeFailure(index)
    routes.push(route)
  }

  // 体积按 UTF-8 字节算：`length` 数的是 UTF-16 码元，CJK 一个汉字 3 字节，
  // 按码元算的「16 KiB」实际能放到 36 KB 的 prompt 里去。
  if (Buffer.byteLength(JSON.stringify(routes), 'utf8') > MAX_ROUTES_BYTES) {
    return {
      ok: false,
      status: 400,
      error: 'routes_too_large',
      message: `body.routes 序列化后过大：当前 ${Buffer.byteLength(JSON.stringify(routes), 'utf8')} 字节，上限 ${MAX_ROUTES_BYTES} 字节`,
    }
  }
  return { ok: true, routes }
}

function routeFailure(index: number): Extract<RoutesInput, { ok: false }> {
  return {
    ok: false,
    status: 400,
    error: 'invalid_routes',
    message: `body.routes[${index}] 形状不合法：path 必须以 / 开头、不超过 ${MAX_ROUTE_PATH} 字符且不含空白、控制字符或括号，title 不超过 ${MAX_ROUTE_TITLE} 字符，query 是最多 ${MAX_ROUTE_QUERY_KEYS} 个不超过 ${MAX_ROUTE_QUERY_KEY} 字符的字符串`,
  }
}

function readRoute(item: unknown): RouteHint | undefined {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
  const raw = item as { path?: unknown; title?: unknown; query?: unknown }

  const path = raw.path
  if (typeof path !== 'string' || path.length > MAX_ROUTE_PATH || !PATH_PATTERN.test(path)) return undefined

  const title = raw.title
  if (title !== undefined && (typeof title !== 'string' || title.length > MAX_ROUTE_TITLE)) return undefined

  const query = raw.query
  let keys: string[] | undefined
  if (query !== undefined) {
    if (!Array.isArray(query) || query.length > MAX_ROUTE_QUERY_KEYS) return undefined
    keys = []
    for (const key of query) {
      if (typeof key !== 'string' || key.length > MAX_ROUTE_QUERY_KEY) return undefined
      keys.push(key)
    }
  }

  return keys === undefined ? { path, ...(title === undefined ? {} : { title }) } : { path, ...(title === undefined ? {} : { title }), query: keys }
}
