import type { IncomingMessage } from 'node:http'

import type { Actor } from '@eosway/lodestar-runtime'
import { IdentityFormatError, parseIdentityHeader, parsePermissionsHeader } from '@eosway/lodestar-spec'
import type {
  AuthorityPort,
  ClockPort,
  OutboundPurpose,
  ProofRef,
  RunExecutionAuthorizationBinding,
  RunExecutionAuthorizationDecision,
  RunId,
  TrustedResourceRequest,
  TrustedScope,
} from '@eosway/lodestar-control'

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

export interface GovernanceHostInvocation {
  readonly request: IncomingMessage
  readonly signal: AbortSignal
}

/** Private optional business-egress credential seam; never persisted, logged, or exported. */
export interface OutboundAuthorizationInput {
  readonly scope: TrustedScope
  readonly purpose: OutboundPurpose
  readonly operationId?: string
  readonly runId?: string
  readonly attemptId: string
  readonly target: string
}

/** Private host seam for P02-20 governed assemblies. Never exported from the server root. */
export interface GovernanceHost {
  /** Optional private egress credential provider (scope/purpose/operation/target scoped). */
  readonly outboundAuthorization?: (input: OutboundAuthorizationInput) => string | undefined | Promise<string | undefined>
  resolveTrustedRequest(
    request: import('fastify').FastifyRequest,
    signal: AbortSignal
  ): Promise<{ readonly kind: 'trusted'; readonly context: TrustedResourceRequest } | { readonly kind: 'identity-error'; readonly code: IdentityErrorCode }>
  /** Optional private A04-4 execution authority; never exposed to clients. */
  readonly authorizeRunExecution?: (input: RunExecutionAuthorizationBinding & { readonly now: number }) => Promise<RunExecutionAuthorizationDecision>
  readonly authority: AuthorityPort
  readonly clock: ClockPort
  observeInvalidation(input: { readonly scope: TrustedScope; readonly proofRef: ProofRef; readonly runId?: RunId }, listener: () => void): () => void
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

export interface GovernedHost {
  readonly authority: AuthorityPort
  readonly clock: ClockPort
  readonly observeInvalidation?: (
    input: { readonly scope: TrustedScope; readonly proofRef: ProofRef; readonly runId?: RunId },
    listener: () => void
  ) => () => void
  readonly authorizeRunExecution?: (input: RunExecutionAuthorizationBinding & { readonly now: number }) => Promise<RunExecutionAuthorizationDecision>
}

export type GovernanceHostErrorCode = 'governance_host_required' | 'governance_host_invalid'

export class GovernanceHostError extends Error {
  readonly code: GovernanceHostErrorCode

  constructor(code: GovernanceHostErrorCode, message: string) {
    super(message)
    this.name = 'GovernanceHostError'
    this.code = code
  }
}

export function assertGovernedHost(host: unknown): asserts host is GovernedHost {
  if (host === undefined || host === null) {
    throw new GovernanceHostError('governance_host_required', 'governance host is required')
  }
  if (typeof host !== 'object') {
    throw new GovernanceHostError('governance_host_invalid', 'governance host must be an object')
  }
  const candidate = host as {
    readonly authority?: { readonly authorize?: unknown }
    readonly clock?: { readonly now?: unknown }
    readonly observeInvalidation?: unknown
    readonly authorizeRunExecution?: unknown
  }
  if (candidate.authority === undefined || candidate.authority === null || typeof candidate.authority.authorize !== 'function') {
    throw new GovernanceHostError('governance_host_invalid', 'governance host authority.authorize is required')
  }
  if (candidate.clock === undefined || candidate.clock === null || typeof candidate.clock.now !== 'function') {
    throw new GovernanceHostError('governance_host_invalid', 'governance host clock.now is required')
  }
  if (candidate.observeInvalidation !== undefined && typeof candidate.observeInvalidation !== 'function') {
    throw new GovernanceHostError('governance_host_invalid', 'governance host observeInvalidation must be a function')
  }
  if (candidate.authorizeRunExecution !== undefined && typeof candidate.authorizeRunExecution !== 'function') {
    throw new GovernanceHostError('governance_host_invalid', 'governance host authorizeRunExecution must be a function')
  }
}

/** Governed inbound identity: x-lodestar-user + Authorization; permissions header is ignored. */
export function createGovernedIdentityResolver(): IdentityResolver {
  return {
    resolve(request) {
      const rawUser = readHeader(request, 'x-lodestar-user')
      if (rawUser === undefined || rawUser.trim().length === 0) {
        throw new IdentityError('missing_identity', '缺少 x-lodestar-user 请求头')
      }
      const user = adapt(() => parseIdentityHeader(rawUser))
      const authorization = parseAuthorization(request)
      return {
        actor: { id: user.id, name: user.name, permissions: [] },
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

/**
 * 仅用于本地开发；生产环境不得启用。
 *
 * 这里的取值在构造时就校验：dev 模式的配置写错（`id` 缺失、`permissions` 不是数组）如果放过去，
 * 会得到一个 `actor.id === undefined` 的解析器，错误要到每个请求的 500 里才现身。
 */
export function createDevIdentityResolver(options: DevIdentityOptions): IdentityResolver {
  const id = typeof options.id === 'string' ? options.id.trim() : ''
  if (id.length === 0) {
    throw new IdentityError('invalid_identity', 'ACTOR_ID 不能为空：dev 身份需要一个非空的 actor id')
  }
  if (!Array.isArray(options.permissions)) {
    throw new IdentityError('invalid_identity', 'ACTOR_PERMISSIONS 必须是权限名数组')
  }

  return {
    resolve: () => ({
      actor: { id, name: options.name ?? id, permissions: [...options.permissions] },
      authorization: options.authorization,
    }),
  }
}
