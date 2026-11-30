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

export type IdentityErrorCode = 'missing_identity' | 'missing_credential' | 'invalid_identity'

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
  /** 下游 Java 接口使用的 Bearer token；Lodestar 不验签，只透传。 */
  readonly accessToken?: string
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

function parseAccessToken(request: IncomingMessage): string {
  const raw = readHeader(request, AUTHORIZATION_HEADER)
  if (raw === undefined || raw.trim().length === 0) {
    throw new IdentityError('missing_credential', '缺少 Authorization: Bearer 凭证')
  }

  const parts = raw.trim().split(/\s+/)
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    throw new IdentityError('invalid_identity', 'Authorization 必须是 Bearer 方案')
  }

  const token = parts[1]
  if (token.length === 0 || token.length > CREDENTIAL_LIMIT) {
    throw new IdentityError('invalid_identity', 'Bearer token 长度非法')
  }
  return token
}

function parsePermissions(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return []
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
      return {
        actor: {
          id: user.id,
          name: user.name,
          permissions: parsePermissions(readHeader(request, PERMISSIONS_HEADER)),
        },
        accessToken: parseAccessToken(request),
      }
    },
  }
}

export interface DevIdentityOptions {
  readonly id: string
  readonly name?: string
  readonly permissions: readonly string[]
  readonly accessToken?: string
}

/** 仅用于本地开发；生产环境不得启用。 */
export function createDevIdentityResolver(options: DevIdentityOptions): IdentityResolver {
  return {
    resolve: () => ({
      actor: { id: options.id, name: options.name ?? options.id, permissions: [...options.permissions] },
      accessToken: options.accessToken,
    }),
  }
}
