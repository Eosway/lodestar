import type { IncomingMessage } from 'node:http'

import type { Actor } from '@eosway/lodestar-runtime'

export const USER_HEADER = 'x-lodestar-user'
export const PERMISSIONS_HEADER = 'x-lodestar-permissions'
export const AUTHORIZATION_HEADER = 'authorization'

const USER_HEADER_LIMIT = 1024
const PERMISSIONS_HEADER_LIMIT = 2048
const ID_LIMIT = 128
const NAME_LIMIT = 128
const PERMISSION_LIMIT = 128
const PERMISSION_COUNT_LIMIT = 200
const PERMISSION_PATTERN = /^[A-Za-z0-9:_./-]+$/
const CREDENTIAL_LIMIT = 8192

export type IdentityErrorCode = 'missing_identity' | 'missing_credential' | 'missing_permissions' | 'invalid_identity'

export class IdentityError extends Error {
  readonly code: IdentityErrorCode

  constructor(code: IdentityErrorCode, message: string) {
    super(message)
    this.name = 'IdentityError'
    this.code = code
  }
}

export interface RequestIdentity {
  readonly actor: Actor
  /** 完整 Authorization Header 值；Lodestar 不解析、不改写，只原样透传。 */
  readonly authorization?: string
}

export interface IdentityResolver {
  resolve(request: IncomingMessage): RequestIdentity
}

function readHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  if (Array.isArray(value)) throw new IdentityError('invalid_identity', `${name} 只能出现一次`)
  return value
}

function decode(value: string, field: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new IdentityError('invalid_identity', `${field} 不是合法的 URL 编码`)
  }
}

function parseUser(raw: string): { id: string; name: string } {
  if (raw.length > USER_HEADER_LIMIT) throw new IdentityError('invalid_identity', 'X-Lodestar-User 超过长度限制')

  const parts = raw
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  if (parts[0] !== 'v1') throw new IdentityError('invalid_identity', 'X-Lodestar-User 版本必须是 v1')

  const fields = new Map<string, string>()
  for (const part of parts.slice(1)) {
    const index = part.indexOf('=')
    if (index <= 0) throw new IdentityError('invalid_identity', `X-Lodestar-User 字段格式错误：${part}`)

    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (fields.has(key)) throw new IdentityError('invalid_identity', `X-Lodestar-User 字段重复：${key}`)
    fields.set(key, value)
  }

  const rawId = fields.get('id')
  const rawName = fields.get('u')
  if (!rawId || !rawName) throw new IdentityError('missing_identity', 'X-Lodestar-User 必须包含 id 与 u')

  const id = decode(rawId, 'id')
  const name = decode(rawName, 'u')
  if (id.length === 0 || name.length === 0) throw new IdentityError('missing_identity', 'X-Lodestar-User 的 id 与 u 不能为空')
  if (id.length > ID_LIMIT) throw new IdentityError('invalid_identity', '用户 id 超过长度限制')
  if (name.length > NAME_LIMIT) throw new IdentityError('invalid_identity', '用户名超过长度限制')

  return { id, name }
}

function parseAuthorization(request: IncomingMessage): string {
  const raw = readHeader(request, AUTHORIZATION_HEADER)
  if (raw === undefined || raw.length === 0) {
    throw new IdentityError('missing_credential', '缺少 Authorization 请求头')
  }
  if (raw.length > CREDENTIAL_LIMIT) {
    throw new IdentityError('invalid_identity', 'Authorization 超过长度限制')
  }
  return raw
}

function parsePermissions(raw: string | undefined): string[] {
  // 缺失 ≠ 无权限：前者说明网关没按约定注入身份头，必须报错；否则「少发一个头」会被静默降级成零权限。
  if (raw === undefined || raw.trim().length === 0) {
    throw new IdentityError('missing_permissions', `缺少 ${PERMISSIONS_HEADER} 请求头`)
  }
  if (raw.length > PERMISSIONS_HEADER_LIMIT) throw new IdentityError('invalid_identity', 'X-Lodestar-Permissions 超过长度限制')

  const permissions = [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    ),
  ]
  if (permissions.length > PERMISSION_COUNT_LIMIT) throw new IdentityError('invalid_identity', '权限数量超过限制')

  for (const permission of permissions) {
    if (permission.length > PERMISSION_LIMIT) throw new IdentityError('invalid_identity', `权限字符串过长：${permission}`)
    if (!PERMISSION_PATTERN.test(permission)) throw new IdentityError('invalid_identity', `权限字符串格式非法：${permission}`)
  }

  return permissions
}

/** 从可信请求头解析身份；Header 本身不提供认证能力。 */
export function createHeaderIdentityResolver(): IdentityResolver {
  return {
    resolve(request) {
      const rawUser = readHeader(request, USER_HEADER)
      if (rawUser === undefined || rawUser.trim().length === 0) {
        throw new IdentityError('missing_identity', `缺少 ${USER_HEADER} 请求头`)
      }

      const user = parseUser(rawUser)
      // 顺序是「身份 → 凭证 → 权限」：先确认来路可验证，再看它被授予了什么。
      // 两者都缺时报 missing_credential，而不是先抱怨缺权限——后者会让「网关没注入凭证」被当成权限问题排查。
      const authorization = parseAuthorization(request)
      return {
        actor: {
          id: user.id,
          name: user.name,
          permissions: parsePermissions(readHeader(request, PERMISSIONS_HEADER)),
        },
        authorization,
      }
    },
  }
}

export interface DevIdentityOptions {
  readonly id: string
  readonly name?: string
  readonly permissions: readonly string[]
  readonly authorization?: string
}

/** 仅用于本地开发；生产环境不得启用。 */
export function createDevIdentityResolver(options: DevIdentityOptions): IdentityResolver {
  return {
    resolve: () => ({
      actor: { id: options.id, name: options.name ?? options.id, permissions: [...options.permissions] },
      authorization: options.authorization,
    }),
  }
}
