/** 路径占位：`{name}`，名字以字母开头，只含字母与数字。 */
export const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9]*)\}/g

/**
 * 占位缺值必须失败：静默拼出空段会打到别的资源上（`/api/device/{id}` 变成 `/api/device/`）。
 */
export class PathParamMissError extends Error {
  /** 缺值的占位名。 */
  readonly param: string

  constructor(param: string) {
    super(`路径占位缺少可用值：${param}`)
    this.param = param
    this.name = 'PathParamMissError'
  }
}

/** 按出现顺序去重的占位名；`{}`、`{1}`、`{a-b}` 这类非法写法不算占位。 */
export function placeholdersOf(path: string): string[] {
  const seen = new Set<string>()
  for (const match of path.matchAll(PLACEHOLDER)) {
    const name = match[1]
    if (name !== undefined) seen.add(name)
  }
  return [...seen]
}

/**
 * 点段不是资源标识，不能当占位值。
 *
 * `encodeURIComponent` 不改写 `.` 与 `..`，而 WHATWG URL 解析会把它们归一掉：
 * `new URL('http://h/api/device/..')` 的 pathname 是 `/api/`。声明路径 `/api/device/{id}`
 * 与真实出站路径于是分叉，按声明串做的覆盖判定（方法 + 路径）根本看不见这次分叉。
 *
 * 不去编码点来绕：`%2E%2E` 编码一次后是 `%252E%252E`，本来就不会被归一；反过来说，
 * 任何「把点编码掉」的写法都得先解码再拼，等于自己把归一又请回来。
 */
const DOT_SEGMENTS = new Set(['.', '..'])

/** 单个占位片段：只接受字符串、有限数字、boolean，其余一律视为缺值。 */
function segmentOf(name: string, value: unknown): string {
  if (typeof value === 'string') {
    if (value.length === 0 || DOT_SEGMENTS.has(value)) throw new PathParamMissError(name)
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  throw new PathParamMissError(name)
}

/**
 * 逐占位替换并做 URL 编码：值里的 `/` 不能把一段拆成两段。
 *
 * 值的形态由装载期 schema 收紧为 `$…` / `{{ctx.…}}` 表达式，常量请直接写进 `path`
 * （写成占位再给常量只是把同一个字符串拆成两处）；这里不重复那条判定，只兜住
 * 「拼出来的段不能是点段」这条运行期才看得见的事。
 */
export function fillPath(path: string, values: Record<string, unknown>): string {
  return path.replace(PLACEHOLDER, (_match, name: string) => encodeURIComponent(segmentOf(name, values[name])))
}
