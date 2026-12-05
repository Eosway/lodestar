import type { IncomingMessage } from 'node:http'

import type { Actor } from '@eosway/lodestar-runtime'
import { IdentityFormatError, parseIdentityHeader, parsePermissionsHeader } from '@eosway/lodestar-spec'

/** 协议常量与编解码都在 spec：这里只留 HTTP 适配（读头、错误码、解析顺序）。 */
export { AUTHORIZATION_HEADER, PERMISSIONS_HEADER, USER_HEADER } from '@eosway/lodestar-spec'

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

/** spec 的解析错误原样转成本层的 `IdentityError`：码与文案都不改，HTTP 行为保持不变。 */
function adapt<T>(parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof IdentityFormatError) throw new IdentityError(error.code, error.message)
    throw error
  }
}

function parseAuthorization(request: IncomingMessage): string {
  const raw = readHeader(request, 'authorization')
  if (raw === undefined || raw.length === 0) {
    throw new IdentityError('missing_credential', '缺少 Authorization 请求头')
  }
  if (raw.length > CREDENTIAL_LIMIT) {
    throw new IdentityError('invalid_identity', 'Authorization 超过长度限制')
  }
  return raw
}

/** 从可信请求头解析身份；Header 本身不提供认证能力。 */
export function createHeaderIdentityResolver(): IdentityResolver {
  return {
    resolve(request) {
      const rawUser = readHeader(request, 'x-lodestar-user')
      if (rawUser === undefined || rawUser.trim().length === 0) {
        throw new IdentityError('missing_identity', `缺少 x-lodestar-user 请求头`)
      }

      const user = adapt(() => parseIdentityHeader(rawUser))
      // 顺序是「身份 → 凭证 → 权限」：先确认来路可验证，再看它被授予了什么。
      // 两者都缺时报 missing_credential，而不是先抱怨缺权限——后者会让「网关没注入凭证」被当成权限问题排查。
      const authorization = parseAuthorization(request)
      return {
        actor: {
          id: user.id,
          name: user.name,
          permissions: adapt(() => parsePermissionsHeader(readHeader(request, 'x-lodestar-permissions'))),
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
