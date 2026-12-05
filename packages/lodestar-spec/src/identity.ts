/**
 * 身份与权限请求头的唯一编解码实现。
 *
 * 协议本身不提供认证能力：这两个头由可信网关注入，`Authorization` 原样透传（不假设 JWT、不加 `Bearer`）。
 * 编解码放在同一处，README 与应用仓不必再各抄一份模板串。
 */

export const USER_HEADER = 'x-lodestar-user'
export const PERMISSIONS_HEADER = 'x-lodestar-permissions'
export const AUTHORIZATION_HEADER = 'authorization'

/** `X-Lodestar-User` 整头长度上限。 */
export const USER_HEADER_LIMIT = 1024
/** `X-Lodestar-Permissions` 整头长度上限。 */
export const PERMISSIONS_HEADER_LIMIT = 2048
/** 解码后的用户 id 长度上限。 */
export const ID_LIMIT = 128
/** 解码后的用户名长度上限。 */
export const NAME_LIMIT = 128
/** 单个权限字符串长度上限。 */
export const PERMISSION_LIMIT = 128
/** 权限条目数量上限（去重后计数）。 */
export const PERMISSION_COUNT_LIMIT = 200

const PERMISSION_PATTERN = /^[A-Za-z0-9:_./-]+$/

export type IdentityFormatErrorCode = 'missing_identity' | 'missing_permissions' | 'invalid_identity'

/** 解析失败：`code` 与 HTTP 层的错误码一一对应，原样往上抛即可。 */
export class IdentityFormatError extends Error {
  readonly code: IdentityFormatErrorCode

  constructor(code: IdentityFormatErrorCode, message: string) {
    super(message)
    this.name = 'IdentityFormatError'
    this.code = code
  }
}

export type IdentityEncodingField = 'header' | 'id' | 'name' | 'permissions'

/** 编码端的结构化错误：带字段名、限额与实际长度，调用方不用解析文案。 */
export interface IdentityEncodingProblem {
  readonly field: IdentityEncodingField
  readonly limit: number
  readonly actual: number
}

export class IdentityEncodingError extends Error {
  readonly field: IdentityEncodingField
  readonly limit: number
  readonly actual: number

  constructor(message: string, problem: IdentityEncodingProblem) {
    super(message)
    this.name = 'IdentityEncodingError'
    this.field = problem.field
    this.limit = problem.limit
    this.actual = problem.actual
  }
}

function decode(value: string, field: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new IdentityFormatError('invalid_identity', `${field} 不是合法的 URL 编码`)
  }
}

/** 解析 `X-Lodestar-User`：`v1;id=<url-encoded>;u=<url-encoded>`。 */
export function parseIdentityHeader(raw: string): { id: string; name: string } {
  if (raw.length > USER_HEADER_LIMIT) throw new IdentityFormatError('invalid_identity', 'X-Lodestar-User 超过长度限制')

  const parts = raw
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  if (parts[0] !== 'v1') throw new IdentityFormatError('invalid_identity', 'X-Lodestar-User 版本必须是 v1')

  const fields = new Map<string, string>()
  for (const part of parts.slice(1)) {
    const index = part.indexOf('=')
    if (index <= 0) throw new IdentityFormatError('invalid_identity', `X-Lodestar-User 字段格式错误：${part}`)

    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (fields.has(key)) throw new IdentityFormatError('invalid_identity', `X-Lodestar-User 字段重复：${key}`)
    fields.set(key, value)
  }

  const rawId = fields.get('id')
  const rawName = fields.get('u')
  if (!rawId || !rawName) throw new IdentityFormatError('missing_identity', 'X-Lodestar-User 必须包含 id 与 u')

  const id = decode(rawId, 'id')
  const name = decode(rawName, 'u')
  if (id.length === 0 || name.length === 0) throw new IdentityFormatError('missing_identity', 'X-Lodestar-User 的 id 与 u 不能为空')
  if (id.length > ID_LIMIT) throw new IdentityFormatError('invalid_identity', '用户 id 超过长度限制')
  if (name.length > NAME_LIMIT) throw new IdentityFormatError('invalid_identity', '用户名超过长度限制')

  return { id, name }
}

/**
 * 解析 `X-Lodestar-Permissions`：逗号分隔，去重后按原序返回。
 *
 * 缺失 ≠ 无权限：前者说明网关没按约定注入身份头，必须报错；否则「少发一个头」会被静默降级成零权限。
 */
export function parsePermissionsHeader(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) {
    throw new IdentityFormatError('missing_permissions', `缺少 ${PERMISSIONS_HEADER} 请求头`)
  }
  if (raw.length > PERMISSIONS_HEADER_LIMIT) throw new IdentityFormatError('invalid_identity', 'X-Lodestar-Permissions 超过长度限制')

  const permissions = [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    ),
  ]
  if (permissions.length > PERMISSION_COUNT_LIMIT) throw new IdentityFormatError('invalid_identity', '权限数量超过限制')

  for (const permission of permissions) {
    if (permission.length > PERMISSION_LIMIT) throw new IdentityFormatError('invalid_identity', `权限字符串过长：${permission}`)
    if (!PERMISSION_PATTERN.test(permission)) throw new IdentityFormatError('invalid_identity', `权限字符串格式非法：${permission}`)
  }

  return permissions
}

export interface IdentityHeaderInput {
  readonly id: string
  readonly name: string
}

function requireField(field: 'id' | 'name', value: string, limit: number): string {
  if (value.length === 0) {
    throw new IdentityEncodingError(`用户 ${field} 不能为空`, { field, limit, actual: 0 })
  }
  if (value.length > limit) {
    throw new IdentityEncodingError(`用户 ${field} 长度 ${value.length} 超过上限 ${limit}`, { field, limit, actual: value.length })
  }
  return value
}

/**
 * 编码 `X-Lodestar-User`。
 *
 * 两个字段都过 `encodeURIComponent`，上限按**编码后**的整头长度判：中文名编码后每字 9 字符，
 * 按原串长度算会放过超限值，服务端解析时再 401。超限抛错、不截断——截断会让两个不同用户撞成同一个。
 */
export function formatIdentityHeader(user: IdentityHeaderInput): string {
  const id = requireField('id', user.id, ID_LIMIT)
  const name = requireField('name', user.name, NAME_LIMIT)
  const header = `v1;id=${encodeURIComponent(id)};u=${encodeURIComponent(name)}`

  if (header.length > USER_HEADER_LIMIT) {
    throw new IdentityEncodingError(`X-Lodestar-User 编码后长度 ${header.length} 超过上限 ${USER_HEADER_LIMIT}`, {
      field: 'header',
      limit: USER_HEADER_LIMIT,
      actual: header.length,
    })
  }

  return header
}

/**
 * 编码 `X-Lodestar-Permissions`：与 `parsePermissionsHeader` 同一套归一化（去空白、去空项、去重）。
 *
 * 权限串只允许 `PERMISSION_PATTERN` 里的字符，因此这里不做 URL 编码——编码后的 `%3A` 解析端不会还原。
 * 空列表返回空串；空权限本身不可表达（服务端会按 `missing_permissions` 拒绝），这是既有语义。
 */
export function formatPermissionsHeader(permissions: readonly string[]): string {
  const normalized = [...new Set(permissions.map((permission) => permission.trim()).filter((permission) => permission.length > 0))]

  if (normalized.length > PERMISSION_COUNT_LIMIT) {
    throw new IdentityEncodingError(`权限数量 ${normalized.length} 超过上限 ${PERMISSION_COUNT_LIMIT}`, {
      field: 'permissions',
      limit: PERMISSION_COUNT_LIMIT,
      actual: normalized.length,
    })
  }

  for (const permission of normalized) {
    if (permission.length > PERMISSION_LIMIT) {
      throw new IdentityEncodingError(`权限字符串长度 ${permission.length} 超过上限 ${PERMISSION_LIMIT}：${permission}`, {
        field: 'permissions',
        limit: PERMISSION_LIMIT,
        actual: permission.length,
      })
    }
    if (!PERMISSION_PATTERN.test(permission)) {
      throw new IdentityEncodingError(`权限字符串格式非法：${permission}`, { field: 'permissions', limit: PERMISSION_LIMIT, actual: permission.length })
    }
  }

  const header = normalized.join(',')
  if (header.length > PERMISSIONS_HEADER_LIMIT) {
    throw new IdentityEncodingError(`${PERMISSIONS_HEADER} 编码后长度 ${header.length} 超过上限 ${PERMISSIONS_HEADER_LIMIT}`, {
      field: 'header',
      limit: PERMISSIONS_HEADER_LIMIT,
      actual: header.length,
    })
  }

  return header
}
