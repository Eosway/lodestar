import { AUTHORIZATION_HEADER, PERMISSIONS_HEADER, USER_HEADER, formatIdentityHeader, formatPermissionsHeader } from '@eosway/lodestar-spec'

import { LodestarError } from './errors.js'
import type { HeaderProvider, LodestarIdentity } from './types.js'

function unauthenticated(message: string): LodestarError {
  return new LodestarError('UNAUTHENTICATED', message)
}

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim().length === 0
}

/**
 * 把 `identity()` 的返回值收成一个可用的身份。
 *
 * 这一步不是防御式编程：`identity` 是调用方提供的函数，返回 `undefined` 或漏字段都是它那边的 bug，
 * 但让那个 bug 变成 `TypeError: Cannot read properties of undefined` 等于把「没登录」伪装成
 * 「库里崩了」——调用方据此要么重试要么报错，两条路都不对。统一成 `UNAUTHENTICATED`，
 * 面板的「请重新登录」才有落点。
 *
 * **`id`/`name` 的空判断比服务端严一档**：服务端的 `parseIdentityHeader`（`packages/lodestar-spec/src/identity.ts`）
 * 只判长度不 trim，所以 `u=' '` 在服务端是合法的；这里把纯空白当缺失。理由是这个头由库拼，
 * 拼之前就知道它没意义——与其发一个服务端一定认不出来、或者认出来也无法区分的身份，
 * 不如在本地说清「没登录」。严格只落在「纯空白」这一档，非空但含空格的合法名字不受影响。
 */
function requireIdentity(value: LodestarIdentity | undefined): LodestarIdentity {
  if (value === undefined || value === null || typeof value !== 'object') {
    throw unauthenticated('identity() must return a LodestarIdentity object')
  }
  if (isBlank(value.token)) throw unauthenticated('the access token is missing or blank')
  if (isBlank(value.id) || isBlank(value.name)) throw unauthenticated('the identity is missing an id or a name')
  return value
}

/**
 * 造一个 `HeaderProvider`：每次请求前读一次身份，拼出 `Authorization`、`X-Lodestar-User`，
 * 有权限时再加 `X-Lodestar-Permissions`。
 *
 * 每次请求重读，不缓存：令牌会变、权限会变，缓存一个头对象等于缓存了一次登录态。
 *
 * 为什么这么简单的东西要出现在库里：接入方各自拼这三个头时，`formatIdentityHeader` 的编码规则、
 * 「空权限不发头」与「缺令牌必须早失败」三件事会被各写一遍，其中至少一件会被写错。
 *
 * ```ts
 * const client = createLodestarClient({
 *   baseUrl: '/agent-api',
 *   headers: identityHeaders(() => session.value),
 * })
 * ```
 */
export function identityHeaders(identity: () => LodestarIdentity | Promise<LodestarIdentity>): HeaderProvider {
  return async () => {
    const resolved = requireIdentity(await identity())

    const headers: Record<string, string> = {
      [AUTHORIZATION_HEADER]: resolved.token,
      [USER_HEADER]: formatIdentityHeader({ id: resolved.id, name: resolved.name }),
    }
    // 空数组合法与缺省同义：都不声明权限。发一个空头等于声明「没有任何权限」，
    // 服务端会按缺权限拒绝——那不是调用方的意思。
    const permissions = resolved.permissions ?? []
    if (permissions.length > 0) headers[PERMISSIONS_HEADER] = formatPermissionsHeader(permissions)
    return headers
  }
}
