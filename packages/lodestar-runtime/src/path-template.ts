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

/** 单个占位片段：只接受字符串、有限数字、boolean，其余一律视为缺值。 */
function segmentOf(name: string, value: unknown): string {
  if (typeof value === 'string') {
    if (value.length === 0) throw new PathParamMissError(name)
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  throw new PathParamMissError(name)
}

/** 逐占位替换并做 URL 编码：值里的 `/` 不能把一段拆成两段。 */
export function fillPath(path: string, values: Record<string, unknown>): string {
  return path.replace(PLACEHOLDER, (_match, name: string) => encodeURIComponent(segmentOf(name, values[name])))
}
