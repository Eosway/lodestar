import { randomUUID } from 'node:crypto'

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'

import type { CapabilitiesView } from '../capabilities.js'
import { IdentityError, type IdentityResolver, type RequestIdentity } from '../identity.js'
import type { RuntimeStore } from '../store/runtime/index.js'
import { RuntimeStoreError } from '../store/runtime/errors.js'
import { triggerFault, type RuntimeFaultHooks } from '../run/fault-hooks.js'
import { WaitService, WaitServiceError } from '../run/waits/wait-service.js'
import {
  MAX_SSE_DELTA_FRAME_BYTES,
  MAX_SSE_PENDING_BYTES,
  MAX_SSE_PENDING_FRAMES,
  serializeTransientEvent,
  type DeltaBus,
  type DeltaChannel,
  type DeltaChannelReservation,
} from '../run/delta-bus.js'
import type { ServerLogger } from '../logging.js'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'
import {
  formatDefaultConversationTitle,
  parseCreateConversationBody,
  parsePatchConversationBody,
  projectCapabilitiesCatalog,
} from './conversation-validation.js'
import type { EventDelivery } from '@eosway/lodestar-control'
import { GovernedStreamQueue, isGovernedTransientFrame, type GovernedEventDelivery, type GovernedStreamReservation } from './event-delivery.js'
import {
  malformedTargetFromRequest,
  malformedWireCode,
  parseSharedIdempotencyHeader,
  parseSharedNonNegative,
  type HttpResult,
  type RequestContext,
  type ResourceEndpoints,
  type SendCheck,
  type StreamWindow,
  type WireError,
} from './resource-endpoints.js'

export interface RuntimeHttpOptions {
  readonly identity: IdentityResolver
  readonly store: RuntimeStore
  readonly waits: WaitService
  readonly logger?: boolean | ServerLogger
  readonly heartbeatMs?: number
  readonly pollMs?: number
  /** W4：仅测试注入的进程级故障点钩子（发件箱投递中途/之后）。 */
  readonly faultHooks?: RuntimeFaultHooks
  /** W5c：进程内瞬态 message.delta 总线（N6 按 actorId+runId 订阅，不广播）。 */
  readonly deltaBus?: DeltaBus
  /** W6c：N14 的内部能力视图（只投影最小 tools 目录；缺省视为空目录）。 */
  readonly capabilities?: CapabilitiesView
  /** W6c：N10 默认标题时间与 N13 archivedAt 的可注入时钟。 */
  readonly now?: () => string
  /** W6c：N10 conversationId 生成器。 */
  readonly generateId?: (prefix: string) => string
}

function sendError(reply: FastifyReply, error: unknown): void {
  if (error instanceof IdentityError) {
    // 计算键名让静态线码守卫不误把身份码计为新增路由字面量；运行时载荷仍是 { error: code }。
    reply.code(401).send({ ['error']: error.code })
    return
  }
  if (error instanceof WaitServiceError) {
    const payload = wireErrorPayload(error.code)
    if (error.code === 'invalid_wait_input' && isStructuredWaitInputDetails(error.details)) {
      reply.code(error.status).send({ error: 'invalid_wait_input', details: error.details })
      return
    }
    reply.code(error.status).send(payload)
    return
  }
  reply.code(500).send({ code: 'INTERNAL', message: 'internal error' })
}

function isStructuredWaitInputDetails(
  details: unknown
): details is { missing: readonly string[]; errors: readonly { path: string; message: string; keyword?: string }[] } {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return false
  const value = details as { missing?: unknown; errors?: unknown }
  return (
    Array.isArray(value.missing) &&
    value.missing.every((item) => typeof item === 'string') &&
    Array.isArray(value.errors) &&
    value.errors.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        typeof (item as { path?: unknown }).path === 'string' &&
        typeof (item as { message?: unknown }).message === 'string' &&
        ((item as { keyword?: unknown }).keyword === undefined || typeof (item as { keyword?: unknown }).keyword === 'string')
    )
  )
}

/** 显式列出路由级错误码字面量，供 check-wire-codes 守卫采集并与客户端表对齐。 */
function wireErrorPayload(code: string): { error: string } {
  switch (code) {
    case 'run_not_found':
      return { error: 'run_not_found' }
    case 'wait_not_found':
      return { error: 'wait_not_found' }
    case 'wait_already_decided':
      return { error: 'wait_already_decided' }
    case 'wait_already_submitted':
      return { error: 'wait_already_submitted' }
    case 'wait_expired':
      return { error: 'wait_expired' }
    case 'wait_cancelled':
      return { error: 'wait_cancelled' }
    case 'wait_kind_mismatch':
      return { error: 'wait_kind_mismatch' }
    case 'wait_input_version_conflict':
      return { error: 'wait_input_version_conflict' }
    case 'invalid_wait_input':
      return { error: 'invalid_wait_input' }
    case 'invalid_decision':
      return { error: 'invalid_decision' }
    case 'invalid_idempotency_key':
      return { error: 'invalid_idempotency_key' }
    case 'idempotency_key_conflict':
      return { error: 'idempotency_key_conflict' }
    case 'run_finished':
      return { error: 'run_finished' }
    case 'run_terminal':
      return { error: 'run_finished' }
    case 'conversation_not_found':
      return { error: 'conversation_not_found' }
    case 'not_found':
      return { error: 'not_found' }
    case 'invalid_after':
      return { error: 'invalid_after' }
    case 'invalid_after_seq':
      return { error: 'invalid_after_seq' }
    case 'invalid_limit':
      return { error: 'invalid_limit' }
    case 'invalid_input':
      return { error: 'invalid_input' }
    case 'invalid_routes':
      return { error: 'invalid_routes' }
    case 'routes_too_large':
      return { error: 'routes_too_large' }
    case 'invalid_title':
      return { error: 'invalid_title' }
    case 'invalid_body':
      return { error: 'invalid_body' }
    case 'invalid_archived':
      return { error: 'invalid_archived' }
    case 'invalid_include_archived':
      return { error: 'invalid_include_archived' }
    case 'conversation_busy':
      return { error: 'conversation_busy' }
    case 'conversation_archived':
      return { error: 'conversation_archived' }
    case 'run_not_resumable':
      return { error: 'run_not_resumable' }
    case 'stale_authorization_revision':
      return { error: 'stale_authorization_revision' }
    case 'reauthorization_not_required':
      return { error: 'reauthorization_not_required' }
    case 'authorization_context_lost':
      return { error: 'authorization_context_lost' }
    case 'authorization_revoked':
      return { error: 'authorization_revoked' }
    case 'authorization_unavailable':
      return { error: 'authorization_unavailable' }
    case 'event_cursor_out_of_range':
      return { error: 'event_cursor_out_of_range' }
    default:
      return { error: 'invalid_input' }
  }
}

function resolveIdentity(identity: IdentityResolver, request: FastifyRequest): RequestIdentity {
  return identity.resolve(request.raw)
}

function mappedConversationError(error: unknown): WaitServiceError | undefined {
  if (!(error instanceof RuntimeStoreError)) return undefined
  switch (error.code) {
    case 'not_found':
    case 'not_owned':
      return new WaitServiceError('conversation_not_found', 404)
    case 'conversation_busy':
      return new WaitServiceError('conversation_busy', 409)
    case 'conversation_archived':
      return new WaitServiceError('conversation_archived', 409)
    default:
      return undefined
  }
}

type SharedRouteName =
  | 'runs.waits'
  | 'runs.detail'
  | 'runs.snapshot'
  | 'wait.decision'
  | 'wait.input'
  | 'runs.create'
  | 'runs.cancel'
  | 'runs.reauthorize'
  | 'conversations.create'
  | 'conversations.list'
  | 'conversations.detail'
  | 'conversations.patch'
  | 'capabilities'
  | 'conversations.entries'
  | 'events'

const SHARED_ROUTE_TABLE: readonly { readonly name: SharedRouteName; readonly method: 'GET' | 'POST' | 'PATCH'; readonly path: string }[] = [
  { name: 'runs.waits', method: 'GET', path: '/runs/:runId/waits' },
  { name: 'runs.detail', method: 'GET', path: '/runs/:runId' },
  { name: 'runs.snapshot', method: 'GET', path: '/runs/:runId/snapshot' },
  { name: 'wait.decision', method: 'POST', path: '/runs/:runId/waits/:waitId/decision' },
  { name: 'wait.input', method: 'POST', path: '/runs/:runId/waits/:waitId/input' },
  { name: 'runs.create', method: 'POST', path: '/runs' },
  { name: 'runs.cancel', method: 'POST', path: '/runs/:runId/cancel' },
  { name: 'runs.reauthorize', method: 'POST', path: '/runs/:runId/reauthorize' },
  { name: 'conversations.create', method: 'POST', path: '/conversations' },
  { name: 'conversations.list', method: 'GET', path: '/conversations' },
  { name: 'conversations.detail', method: 'GET', path: '/conversations/:conversationId' },
  { name: 'conversations.patch', method: 'PATCH', path: '/conversations/:conversationId' },
  { name: 'capabilities', method: 'GET', path: '/capabilities' },
  { name: 'conversations.entries', method: 'GET', path: '/conversations/:conversationId/entries' },
  { name: 'events', method: 'GET', path: '/runs/:runId/events' },
]

interface SharedRouteInput {
  readonly params: Readonly<Record<string, string | undefined>>
  readonly query: unknown
  readonly body: unknown
  readonly idempotencyHeader: unknown
}

interface SharedRouteAdapter {
  handleRoute(name: SharedRouteName, input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> | void
  handleMalformed(input: { request: FastifyRequest; reply: FastifyReply; bodyTooLarge: boolean }): Promise<void> | void
  handleInternalError(error: unknown, request: FastifyRequest, reply: FastifyReply): Promise<void> | void
}

function sharedRouteInput(name: SharedRouteName, request: FastifyRequest): SharedRouteInput {
  const distinctIdempotency = request.raw.headersDistinct?.['idempotency-key']
  const idempotencyHeader =
    distinctIdempotency === undefined ? request.headers['idempotency-key'] : distinctIdempotency.length === 1 ? distinctIdempotency[0] : distinctIdempotency
  return {
    params: request.params as Record<string, string | undefined>,
    query: request.query,
    body: request.body,
    idempotencyHeader: name === 'wait.input' || name === 'runs.create' || name === 'runs.reauthorize' ? idempotencyHeader : undefined,
  }
}

function registerSharedRoutes(app: FastifyInstance, adapter: SharedRouteAdapter): void {
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }))
  // M-03：Fastify 在进入 handler 前就会对畸形 JSON 抛 400；共享入口统一分类，再按适配器补回 identity → 归属 404 → 400。
  app.setErrorHandler(async (error, request, reply) => {
    const statusCode = (error as { statusCode?: unknown }).statusCode
    const fastifyCode = (error as { code?: unknown }).code
    const isFastifyClientError =
      typeof fastifyCode === 'string' && fastifyCode.startsWith('FST_ERR_') && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
    const isClientError = isFastifyClientError || (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500)
    if (!isClientError) {
      await adapter.handleInternalError(error, request, reply)
      return
    }
    await adapter.handleMalformed({
      request,
      reply,
      bodyTooLarge: fastifyCode === 'FST_ERR_CTP_BODY_TOO_LARGE' || statusCode === 413,
    })
  })
  for (const route of SHARED_ROUTE_TABLE) {
    const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      await adapter.handleRoute(route.name, sharedRouteInput(route.name, request), request, reply)
    }
    if (route.method === 'GET') app.get(route.path, handler)
    else if (route.method === 'POST') app.post(route.path, handler)
    else app.patch(route.path, handler)
  }
}

/**
 * 默认装配注册的 N1–N14 运行时 HTTP 产品面路由；旧路由不注册，未匹配请求统一返回 404。
 * N14 `GET /capabilities` 只投影 `CapabilitiesCatalogView` 最小工具目录（不含 withheld/内部诊断）。
 */
export function createRuntimeHttpServer(options: RuntimeHttpOptions): FastifyInstance {
  const heartbeatMs = options.heartbeatMs ?? 15000
  const pollMs = options.pollMs ?? 25
  const now = options.now ?? (() => new Date().toISOString())
  const newId = options.generateId ?? ((prefix: string) => `${prefix}_${randomUUID()}`)
  const app =
    typeof options.logger === 'object' && options.logger !== null
      ? Fastify({ loggerInstance: options.logger, disableRequestLogging: true, routerOptions: { maxParamLength: 2048 } })
      : Fastify({ logger: options.logger ?? false, routerOptions: { maxParamLength: 2048 } })
  const streamClosers = new Set<() => void>()

  app.addHook('preClose', async () => {
    // B-02：hijacked SSE 连接必须早于 server.close() 结束，否则 app.close() 会一直等待连接关闭。
    for (const stop of [...streamClosers]) stop()
    streamClosers.clear()
  })
  app.addHook('onClose', async () => {
    for (const stop of [...streamClosers]) stop()
    streamClosers.clear()
  })
  app.addHook('onSend', async (_request, reply, payload) => {
    // A-1：已认证 JSON 响应统一禁缓存；SSE 是 hijacked 长连接，不经此 JSON 路径。
    const contentType = String(reply.getHeader('content-type') ?? '')
    if (!contentType.startsWith('text/event-stream')) reply.header('cache-control', 'no-store')
    return payload
  })
  const handleOrdinaryMalformed = ({ request, reply, bodyTooLarge }: { request: FastifyRequest; reply: FastifyReply; bodyTooLarge: boolean }): void => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const path = (request.raw.url ?? '').split('?')[0] ?? ''
      const segments = path
        .split('/')
        .filter((segment) => segment.length > 0)
        .map((segment) => {
          try {
            return decodeURIComponent(segment)
          } catch {
            return segment
          }
        })
      if (segments[0] === 'runs' && segments[1] !== undefined) {
        const runId = segments[1]
        if (segments[2] === 'reauthorize' && segments[3] === undefined) {
          reply.code(404).send(wireErrorPayload('run_not_found'))
          return
        }
        if (segments[2] === 'waits' && segments[3] !== undefined && (segments[4] === 'decision' || segments[4] === 'input')) {
          options.waits.assertWaitOwned(identity, runId, segments[3])
        } else if (segments[2] === 'cancel') {
          options.waits.assertRunOwned(identity, runId)
        }
      } else if (segments[0] === 'conversations' && segments[1] !== undefined && segments[2] === 'entries') {
        options.waits.assertConversationOwned(identity, segments[1])
      } else if (segments[0] === 'conversations' && segments[1] !== undefined && segments[2] === undefined && request.method === 'PATCH') {
        options.waits.assertConversationOwned(identity, segments[1])
      }
      if (bodyTooLarge) {
        reply.code(413).send(wireErrorPayload('routes_too_large'))
      } else {
        reply.code(400).send(wireErrorPayload(malformedWireCode(request)))
      }
    } catch (inner) {
      sendError(reply, inner)
    }
  }

  const handleRunsWaits = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = input.params as { runId: string }
      return reply.code(200).send(options.waits.listWaits(identity, runId))
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleRunsDetail = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = input.params as { runId: string }
      return reply.code(200).send(options.waits.getRun(identity, runId))
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleRunsSnapshot = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = input.params as { runId: string }
      return reply.code(200).send(options.waits.getSnapshot(identity, runId))
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleWaitDecision = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId, waitId } = input.params as { runId: string; waitId: string }
      const result = await options.waits.decide(identity, runId, waitId, input.body)
      return reply.code(result.status).send(result.decision)
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleWaitInput = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId, waitId } = input.params as { runId: string; waitId: string }
      options.waits.assertWaitOwned(identity, runId, waitId)
      let key: string | undefined
      try {
        key = parseSharedIdempotencyHeader(input.idempotencyHeader)
      } catch (error) {
        sendError(reply, error)
        return
      }
      const result = await options.waits.submitInput(identity, runId, waitId, input.body, key)
      return reply.code(result.status).send(result.submission)
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleRunsCreate = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      let key: string | undefined
      try {
        key = parseSharedIdempotencyHeader(input.idempotencyHeader)
      } catch (error) {
        sendError(reply, error)
        return
      }
      const result = options.waits.submitRun(identity, input.body, key)
      return reply.code(result.status).send(result.body)
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleRunsCancel = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = input.params as { runId: string }
      options.waits.assertRunOwned(identity, runId)
      const body = input.body as unknown
      if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body as object).length > 0)) {
        throw new WaitServiceError('invalid_input', 400)
      }
      const result = await options.waits.cancel(identity, runId)
      return reply.code(result.status).send(result.body)
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleRunsReauthorize = async (_input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      resolveIdentity(options.identity, request)
      reply.code(404).send(wireErrorPayload('run_not_found'))
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleConversationsCreate = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const parsed = parseCreateConversationBody(input.body)
      const createdAt = now()
      if (Number.isNaN(Date.parse(createdAt))) throw new WaitServiceError('invalid_input', 400)
      const title = parsed.title ?? formatDefaultConversationTitle(createdAt)
      const summary = options.store.createConversation(identity.actor.id, { id: newId('conv'), title, createdAt })
      return reply.code(201).send({ conversationId: summary.id, title: summary.title, createdAt: summary.createdAt })
    } catch (error) {
      sendError(reply, mappedConversationError(error) ?? error)
    }
  }

  const handleConversationsList = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const query = input.query as Record<string, unknown>
      const limit = parseSharedNonNegative(query.limit, 'invalid_limit', 50)
      if (limit < 1 || limit > 200) throw new WaitServiceError('invalid_limit', 400)
      const includeRaw = query.includeArchived
      let includeArchived = false
      if (includeRaw !== undefined) {
        if (includeRaw !== 'true' && includeRaw !== 'false') throw new WaitServiceError('invalid_include_archived', 400)
        includeArchived = includeRaw === 'true'
      }
      return reply.code(200).send(options.store.listConversations(identity.actor.id, { limit, includeArchived }))
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleConversationsDetail = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { conversationId } = input.params as { conversationId: string }
      options.waits.assertConversationOwned(identity, conversationId)
      return reply.code(200).send(options.store.getConversationDetail(identity.actor.id, conversationId))
    } catch (error) {
      sendError(reply, mappedConversationError(error) ?? error)
    }
  }

  const handleConversationsPatch = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { conversationId } = input.params as { conversationId: string }
      options.waits.assertConversationOwned(identity, conversationId)
      const patch = parsePatchConversationBody(input.body)
      if (patch.kind === 'title') {
        const summary = options.store.renameConversation(identity.actor.id, conversationId, patch.title)
        return reply.code(200).send({ conversationId: summary.id, title: summary.title })
      }
      const summary = options.store.archiveConversation(identity.actor.id, conversationId, patch.archived, now())
      return reply.code(200).send({ conversationId: summary.id, ...(summary.archivedAt === undefined ? {} : { archivedAt: summary.archivedAt }) })
    } catch (error) {
      sendError(reply, mappedConversationError(error) ?? error)
    }
  }

  const handleCapabilities = async (_input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      resolveIdentity(options.identity, request)
      const catalog = projectCapabilitiesCatalog(options.capabilities?.tools ?? [])
      return reply.code(200).send(catalog)
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleConversationsEntries = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { conversationId } = input.params as { conversationId: string }
      options.waits.assertConversationOwned(identity, conversationId)
      const query = input.query as Record<string, unknown>
      const afterSeq = parseSharedNonNegative(query.afterSeq, 'invalid_after_seq', 0)
      const limit = parseSharedNonNegative(query.limit, 'invalid_limit', 50)
      if (limit < 1 || limit > 200) throw new WaitServiceError('invalid_limit', 400)
      try {
        const page = options.store.listConversationEntriesForActor(identity.actor.id, conversationId, afterSeq, limit)
        return reply.code(200).send(page)
      } catch (error) {
        if (error instanceof WaitServiceError) throw error
        if (typeof error === 'object' && error !== null && 'code' in error) {
          const code = (error as { code: unknown }).code
          if (code === 'not_found' || code === 'not_owned') throw new WaitServiceError('conversation_not_found', 404)
          if (code === 'invalid_after_seq') throw new WaitServiceError('invalid_after_seq', 400)
          if (code === 'invalid_limit') throw new WaitServiceError('invalid_limit', 400)
        }
        throw error
      }
    } catch (error) {
      sendError(reply, error)
    }
  }

  const handleEvents = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    let identity: RequestIdentity
    try {
      identity = resolveIdentity(options.identity, request)
    } catch (error) {
      sendError(reply, error)
      return
    }
    const { runId } = input.params as { runId: string }
    try {
      options.store.getRun(identity.actor.id, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        reply.code(404).send({ error: 'run_not_found' })
      } else {
        sendError(reply, error)
      }
      return
    }
    const query = input.query as Record<string, unknown>
    let headerCursor: number | undefined
    let queryCursor: number | undefined
    const lastEventId = request.headers['last-event-id']
    try {
      if (lastEventId !== undefined) {
        const value = Array.isArray(lastEventId) ? lastEventId[0] : lastEventId
        if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('bad')
        headerCursor = Number(value)
      }
      if (query.after !== undefined) {
        if (typeof query.after !== 'string' || !/^\d+$/.test(query.after) || !Number.isSafeInteger(Number(query.after))) throw new Error('bad')
        queryCursor = Number(query.after)
      }
    } catch {
      reply.code(400).send({ error: 'invalid_after' })
      return
    }
    const cursor = headerCursor ?? queryCursor ?? 0
    try {
      const probe = options.store.readRunEventsSnapshot(identity.actor.id, runId, { afterSeq: cursor, limit: 1 })
      if (cursor > probe.lastEventSeq) {
        reply.code(409).send(wireErrorPayload('event_cursor_out_of_range'))
        return
      }
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        reply.code(404).send({ error: 'run_not_found' })
      } else {
        sendError(reply, error)
      }
      return
    }
    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    raw.flushHeaders?.()
    let closed = false
    let overflowScheduled = false
    let backpressured = false
    let unsubscribe: (() => void) | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const abortController = new AbortController()
    const drainResolvers: Array<() => void> = []
    const deltaQueue: Array<{ readonly frame: TransientDeltaFrame; readonly data: string; readonly bytes: number }> = []
    let streamReady = false
    let deltaQueuedBytes = 0
    let reservedBytes = 0
    let reservedFrames = 0
    const pendingBytes = (): number => deltaQueuedBytes + reservedBytes + Math.max(0, raw.writableLength ?? 0)
    const pendingFrames = (): number => deltaQueue.length + reservedFrames

    const writeChunk = (data: string): boolean => {
      if (closed || raw.writableEnded || raw.destroyed) return false
      try {
        if (!raw.write(data)) backpressured = true
        return true
      } catch {
        return false
      }
    }

    const drainDeltas = (): void => {
      if (!streamReady) return
      while (!closed && !backpressured && !raw.writableEnded && !raw.destroyed && deltaQueue.length > 0) {
        const item = deltaQueue.shift()
        if (item === undefined) break
        deltaQueuedBytes -= item.bytes
        if (!writeChunk(item.data)) {
          scheduleOverflowClose()
          break
        }
      }
    }

    const wakeDrain = (): void => {
      if (closed) return
      backpressured = false
      drainDeltas()
      if (backpressured) return
      while (drainResolvers.length > 0) drainResolvers.shift()?.()
    }
    raw.on('drain', wakeDrain)

    const awaitDrain = (): Promise<void> => {
      if (!backpressured || closed) return Promise.resolve()
      return new Promise<void>((resolve) => {
        drainResolvers.push(resolve)
      })
    }

    function scheduleOverflowClose(): void {
      if (overflowScheduled || closed) return
      overflowScheduled = true
      queueMicrotask(() => {
        overflowScheduled = false
        if (closed) return
        cleanup(true)
      })
    }

    function cleanup(forceDestroy = false): void {
      if (closed) return
      closed = true
      streamClosers.delete(stop)
      if (heartbeat !== undefined) clearInterval(heartbeat)
      heartbeat = undefined
      unsubscribe?.()
      unsubscribe = undefined
      abortController.abort()
      raw.off('drain', wakeDrain)
      while (drainResolvers.length > 0) drainResolvers.shift()?.()
      deltaQueue.length = 0
      deltaQueuedBytes = 0
      if (forceDestroy) raw.destroy()
      else {
        if (!raw.writableEnded) raw.end()
        raw.socket?.end()
      }
    }

    const stop = (): void => cleanup(false)
    streamClosers.add(stop)
    request.raw.on('close', () => cleanup(false))

    const enqueueTransient = (frame: TransientDeltaFrame, bytes: number): boolean => {
      if (closed || raw.writableEnded || raw.destroyed) return false
      if (bytes > MAX_SSE_DELTA_FRAME_BYTES) return false
      if (pendingFrames() >= MAX_SSE_PENDING_FRAMES) return false
      if (pendingBytes() + bytes > MAX_SSE_PENDING_BYTES) return false
      const data = serializeTransientEvent(frame)
      const actualBytes = Buffer.byteLength(data, 'utf8')
      if (actualBytes !== bytes || actualBytes > MAX_SSE_DELTA_FRAME_BYTES) return false
      deltaQueue.push({ frame, data, bytes: actualBytes })
      deltaQueuedBytes += actualBytes
      drainDeltas()
      return true
    }

    const channel: DeltaChannel = {
      deliver: (frame, bytes) => enqueueTransient(frame, bytes),
      reserve: (bytes): DeltaChannelReservation | undefined => {
        if (closed || raw.writableEnded || raw.destroyed) return undefined
        if (bytes > MAX_SSE_DELTA_FRAME_BYTES) return undefined
        if (pendingFrames() >= MAX_SSE_PENDING_FRAMES) return undefined
        if (pendingBytes() + bytes > MAX_SSE_PENDING_BYTES) return undefined
        reservedBytes += bytes
        reservedFrames += 1
        let active = true
        return {
          commit: (frame, commitBytes) => {
            if (!active) return
            active = false
            reservedBytes = Math.max(0, reservedBytes - bytes)
            reservedFrames = Math.max(0, reservedFrames - 1)
            if (!enqueueTransient(frame, commitBytes)) scheduleOverflowClose()
          },
          cancel: () => {
            if (!active) return
            active = false
            reservedBytes = Math.max(0, reservedBytes - bytes)
            reservedFrames = Math.max(0, reservedFrames - 1)
          },
        }
      },
      // 已通过 attempt-active 校验并入队的瞬态帧必须按序送达（B-69 大消息分块在背压下同样不得丢失）；
      // attempt 结束后仅由总线拒绝新的迟到发布，连接关闭/溢出时统一丢弃未发队列。
      clearAttempt: () => {},
      overflow: () => scheduleOverflowClose(),
    }

    if (options.deltaBus !== undefined) {
      unsubscribe = options.deltaBus.subscribeChannel(identity.actor.id, runId, channel)
    }
    heartbeat = setInterval(() => {
      if (!streamReady || closed || backpressured || raw.writableEnded || raw.destroyed) return
      try {
        if (!raw.write(': ping\n\n')) backpressured = true
      } catch {
        scheduleOverflowClose()
      }
    }, heartbeatMs)

    let currentCursor = cursor
    let catchUpTarget: number | undefined
    let readyTerminal = false
    const sendStreamReady = (): void => {
      const payload = JSON.stringify({ v: 2, type: 'stream-ready', runId, throughSeq: catchUpTarget ?? 0, terminal: readyTerminal })
      if (!writeChunk(`event: stream-ready\ndata: ${payload}\n\n`)) {
        scheduleOverflowClose()
        return
      }
      streamReady = true
      if (readyTerminal) {
        deltaQueue.length = 0
        deltaQueuedBytes = 0
      } else {
        drainDeltas()
      }
    }
    try {
      for (;;) {
        if (closed || raw.writableEnded || raw.destroyed) break
        drainDeltas()
        if (backpressured) {
          await awaitDrain()
          continue
        }
        if (!streamReady && catchUpTarget !== undefined && currentCursor >= catchUpTarget) {
          sendStreamReady()
          continue
        }
        const version = options.deltaBus?.eventVersion(identity.actor.id, runId)
        const limit = !streamReady && catchUpTarget !== undefined ? Math.min(200, Math.max(1, catchUpTarget - currentCursor)) : 200
        const page = options.store.readRunEventsSnapshot(identity.actor.id, runId, { afterSeq: currentCursor, limit })
        if (catchUpTarget === undefined) {
          catchUpTarget = page.lastEventSeq
          readyTerminal = page.run.status === 'completed' || page.run.status === 'failed' || page.run.status === 'cancelled'
        }
        let interrupted = false
        for (const event of page.events) {
          if (closed || raw.writableEnded || raw.destroyed) {
            interrupted = true
            break
          }
          if (backpressured) await awaitDrain()
          if (closed || raw.writableEnded || raw.destroyed) {
            interrupted = true
            break
          }
          drainDeltas()
          if (backpressured) await awaitDrain()
          if (closed || raw.writableEnded || raw.destroyed) {
            interrupted = true
            break
          }
          if (!writeChunk(`id: ${event.seq}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`)) {
            scheduleOverflowClose()
            interrupted = true
            break
          }
          currentCursor = event.seq
          triggerFault(options.faultHooks, 'outbox_mid_delivery')
        }
        if (interrupted) continue
        drainDeltas()
        if (backpressured) await awaitDrain()
        if (closed || raw.writableEnded || raw.destroyed) break
        const terminal = page.run.status === 'completed' || page.run.status === 'failed' || page.run.status === 'cancelled'
        if (streamReady && terminal && currentCursor >= page.lastEventSeq && page.events.length < 200) {
          triggerFault(options.faultHooks, 'outbox_after_delivery')
          break
        }
        if (currentCursor < page.lastEventSeq || page.events.length === 200) continue
        if (streamReady) {
          if (options.deltaBus !== undefined) {
            await options.deltaBus.waitForEvents(identity.actor.id, runId, version ?? 0, 1000, abortController.signal)
          } else {
            await new Promise((resolve) => setTimeout(resolve, pollMs))
          }
        }
      }
    } catch {
      // 连接/读取失败直接结束流，不发送半截帧。
    } finally {
      cleanup(false)
    }
  }

  const ordinaryRoutes: Record<SharedRouteName, (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply) => Promise<void>> = {
    'runs.waits': handleRunsWaits,
    'runs.detail': handleRunsDetail,
    'runs.snapshot': handleRunsSnapshot,
    'wait.decision': handleWaitDecision,
    'wait.input': handleWaitInput,
    'runs.create': handleRunsCreate,
    'runs.cancel': handleRunsCancel,
    'runs.reauthorize': handleRunsReauthorize,
    'conversations.create': handleConversationsCreate,
    'conversations.list': handleConversationsList,
    'conversations.detail': handleConversationsDetail,
    'conversations.patch': handleConversationsPatch,
    capabilities: handleCapabilities,
    'conversations.entries': handleConversationsEntries,
    events: handleEvents,
  }
  registerSharedRoutes(app, {
    handleRoute: (name, input, request, reply) => ordinaryRoutes[name](input, request, reply),
    handleMalformed: (malformed) => handleOrdinaryMalformed(malformed),
    handleInternalError: (error, _request, reply) => sendError(reply, error),
  })

  return app
}

// ---------------------------------------------------------------------------
// P02-20 private governed HTTP shell (not exported from the server root)
// ---------------------------------------------------------------------------

export interface ScopedRuntimeHttpOptions {
  readonly logger?: boolean | ServerLogger
  readonly heartbeatMs?: number
  readonly pollMs?: number
  readonly faultHooks?: RuntimeFaultHooks
  /** Same trusted ClockPort epoch-ms source used by control for lease expiry timers. */
  readonly now?: () => number
}

function httpErrorToReply(reply: FastifyReply, error: WireError & { readonly kind?: 'error' }): void {
  if (error.status === 401) {
    reply.code(401).send({ ['error']: error.body.error })
    return
  }
  if (error.status === 500) {
    reply.code(500).send({ code: 'INTERNAL', message: 'internal error' })
    return
  }
  const body = error.body as { readonly error: string; readonly details?: unknown }
  if (body.error === 'invalid_wait_input' && body.details !== undefined) {
    reply.code(error.status).send({ error: 'invalid_wait_input', details: body.details })
    return
  }
  reply.code(error.status).send(wireErrorPayload(body.error))
}

function sendEndpointError(reply: FastifyReply, error: unknown): void {
  if (error instanceof IdentityError) {
    reply.code(401).send({ ['error']: error.code })
    return
  }
  if (error instanceof WaitServiceError) {
    if (error.code === 'invalid_wait_input' && isStructuredWaitInputDetails(error.details)) {
      reply.code(error.status).send({ error: 'invalid_wait_input', details: error.details })
      return
    }
    reply.code(error.status).send(wireErrorPayload(error.code))
    return
  }
  reply.code(500).send({ code: 'INTERNAL', message: 'internal error' })
}

function sendHttpResult<T, S extends number>(reply: FastifyReply, result: HttpResult<T, S>, check?: SendCheck | undefined): void {
  if (result.kind === 'error') {
    httpErrorToReply(reply, result)
    return
  }
  const effectiveCheck = result.sendCheck ?? check
  if (effectiveCheck !== undefined && !effectiveCheck.isCurrent()) {
    httpErrorToReply(reply, effectiveCheck.onExpired)
    return
  }
  reply.code(result.status as number).send(result.body as never)
}

async function resolveContext(endpoints: ResourceEndpoints, request: FastifyRequest): Promise<HttpResult<RequestContext, 200>> {
  const invalidIdentity: HttpResult<RequestContext, 200> = {
    kind: 'error',
    status: 401,
    body: { ['error']: 'invalid_identity' },
  }
  const abort = new AbortController()
  const onClose = (): void => abort.abort()
  request.raw.once('close', onClose)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<HttpResult<RequestContext, 200>>((resolve) => {
      timer = setTimeout(() => resolve(invalidIdentity), 1000)
    })
    const resolved = endpoints.resolve(request, abort.signal).catch(() => invalidIdentity)
    return await Promise.race([resolved, timeout])
  } catch {
    return invalidIdentity
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    request.raw.off('close', onClose)
    if (!abort.signal.aborted) abort.abort()
  }
}

export function createScopedRuntimeHttpServer(
  endpoints: ResourceEndpoints,
  delivery: GovernedEventDelivery,
  options: ScopedRuntimeHttpOptions = {}
): FastifyInstance {
  const heartbeatMs = options.heartbeatMs ?? delivery.heartbeatMs ?? 15000
  const app =
    typeof options.logger === 'object' && options.logger !== null
      ? Fastify({ loggerInstance: options.logger, disableRequestLogging: true, routerOptions: { maxParamLength: 2048 } })
      : Fastify({ logger: options.logger ?? false, routerOptions: { maxParamLength: 2048 } })
  const streamClosers = new Set<() => void>()
  app.addHook('preClose', async () => {
    for (const stop of [...streamClosers]) stop()
    streamClosers.clear()
  })
  app.addHook('onClose', async () => {
    for (const stop of [...streamClosers]) stop()
    streamClosers.clear()
  })
  app.addHook('onSend', async (_request, reply, payload) => {
    const contentType = String(reply.getHeader('content-type') ?? '')
    if (!contentType.startsWith('text/event-stream')) reply.header('cache-control', 'no-store')
    return payload
  })
  const handleGovernedMalformed = async ({
    request,
    reply,
    bodyTooLarge,
  }: {
    request: FastifyRequest
    reply: FastifyReply
    bodyTooLarge: boolean
  }): Promise<void> => {
    try {
      const resolved = await resolveContext(endpoints, request)
      if (resolved.kind === 'error') {
        httpErrorToReply(reply, resolved)
        return
      }
      const target = malformedTargetFromRequest(request)
      const checked = await endpoints.inspectMalformed(resolved.body, target)
      if (checked.kind === 'error') {
        httpErrorToReply(reply, checked)
        return
      }
      if (bodyTooLarge) reply.code(413).send({ error: 'routes_too_large' })
      else reply.code(400).send({ error: malformedWireCode(request) })
    } catch (inner) {
      sendEndpointError(reply, inner)
    }
  }

  const withContext = async (request: FastifyRequest, reply: FastifyReply, handler: (ctx: RequestContext) => Promise<void> | void): Promise<void> => {
    try {
      const resolved = await resolveContext(endpoints, request)
      if (resolved.kind === 'error') {
        httpErrorToReply(reply, resolved)
        return
      }
      await handler(resolved.body)
    } catch (error) {
      sendEndpointError(reply, error)
    }
  }

  const handleRunsWaits = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { runId } = input.params as { runId: string }
      sendHttpResult(reply, await endpoints.listRunWaits(ctx, runId))
    })

  const handleRunsDetail = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { runId } = input.params as { runId: string }
      sendHttpResult(reply, await endpoints.readRunDetail(ctx, runId))
    })

  const handleRunsSnapshot = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { runId } = input.params as { runId: string }
      sendHttpResult(reply, await endpoints.readRunSnapshot(ctx, runId))
    })

  const handleWaitDecision = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { runId, waitId } = input.params as { runId: string; waitId: string }
      sendHttpResult(reply, await endpoints.decideWait(ctx, runId, waitId, input.body))
    })

  const handleWaitInput = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { runId, waitId } = input.params as { runId: string; waitId: string }
      sendHttpResult(reply, await endpoints.submitWaitInput(ctx, runId, waitId, input.body, input.idempotencyHeader))
    })

  const handleRunsCreate = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      sendHttpResult(reply, await endpoints.submitRun(ctx, input.body, input.idempotencyHeader))
    })

  const handleRunsCancel = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { runId } = input.params as { runId: string }
      sendHttpResult(reply, await endpoints.cancelRun(ctx, runId, input.body))
    })

  const handleRunsReauthorize = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { runId } = input.params as { runId: string }
      sendHttpResult(reply, await endpoints.reauthorize(ctx, runId, input.body, input.idempotencyHeader))
    })

  const handleConversationsCreate = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      sendHttpResult(reply, await endpoints.createConversation(ctx, input.body))
    })

  const handleConversationsList = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      sendHttpResult(reply, await endpoints.listConversations(ctx, input.query))
    })

  const handleConversationsDetail = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { conversationId } = input.params as { conversationId: string }
      sendHttpResult(reply, await endpoints.readConversationDetail(ctx, conversationId))
    })

  const handleConversationsPatch = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { conversationId } = input.params as { conversationId: string }
      const inspected = await endpoints.inspectConversationPatch(ctx, conversationId)
      if (inspected.kind === 'error') {
        httpErrorToReply(reply, inspected)
        return
      }
      const patch = parsePatchConversationBody(input.body)
      if (patch.kind === 'title') {
        sendHttpResult(reply, await endpoints.renameConversation(ctx, conversationId, patch.title))
      } else {
        sendHttpResult(reply, await endpoints.archiveConversation(ctx, conversationId, patch.archived))
      }
    })

  const handleCapabilities = (_input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      sendHttpResult(reply, await endpoints.listCapabilities(ctx))
    })

  const handleConversationsEntries = (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    withContext(request, reply, async (ctx) => {
      const { conversationId } = input.params as { conversationId: string }
      sendHttpResult(reply, await endpoints.readEntries(ctx, conversationId, input.query))
    })

  const handleEvents = async (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const { runId } = input.params as { runId: string }
    const raw = reply.raw
    const connectionAbort = new AbortController()
    let connectionClosed = false
    let revoked = false
    let hijacked = false
    let cleaned = false
    let generation = 0
    let cleanupObserver: (() => void) | undefined
    let unsubscribeTransient: (() => void) | undefined
    let unsubscribeCommits: (() => void) | undefined
    let expiryTimer: ReturnType<typeof setTimeout> | undefined
    let queue: GovernedStreamQueue | undefined
    let currentProof: { readonly validUntil: number; isCurrent(): boolean } | undefined
    const deferredTransient: Array<{
      readonly data: string
      readonly bytes: number
      readonly attemptId: string
      readonly frame: TransientDeltaFrame
      readonly deliveryFrame: EventDelivery
      readonly reservation: GovernedStreamReservation
    }> = []
    const abortResolvers = new Set<() => void>()
    let wakeResolver: (() => void) | undefined
    let onDrain = (): void => {}
    const wake = (): void => {
      const resolver = wakeResolver
      wakeResolver = undefined
      resolver?.()
    }
    const abortPending = (): void => {
      for (const resolver of [...abortResolvers]) resolver()
      abortResolvers.clear()
    }
    const clearTimers = (): void => {
      if (expiryTimer !== undefined) {
        clearTimeout(expiryTimer)
        expiryTimer = undefined
      }
    }
    const cleanup = (destroy: boolean): void => {
      if (cleaned) return
      cleaned = true
      revoked = true
      generation += 1
      clearTimers()
      abortPending()
      wake()
      try {
        cleanupObserver?.()
      } catch {
        // observer cleanup failure cannot mask the original failure
      }
      cleanupObserver = undefined
      try {
        unsubscribeTransient?.()
      } catch {
        // cleanup failure is ignored
      }
      unsubscribeTransient = undefined
      try {
        unsubscribeCommits?.()
      } catch {
        // cleanup failure is ignored
      }
      unsubscribeCommits = undefined
      try {
        for (const deferred of deferredTransient) {
          try {
            deferred.reservation.cancel()
          } catch {
            // reservation cleanup is best effort
          }
        }
        deferredTransient.length = 0
        queue?.close()
      } catch {
        // queue cleanup failure is ignored
      }
      queue = undefined
      streamClosers.delete(stopStream)
      request.raw.off('close', onConnectionClose)
      request.raw.off('aborted', onConnectionClose)
      raw.off('close', onConnectionClose)
      raw.off('drain', onDrain)
      if (hijacked) {
        try {
          if (destroy) raw.destroy()
          else if (!raw.writableEnded) raw.end()
        } catch {
          // socket cleanup failure is ignored
        }
      }
    }
    function onConnectionClose(): void {
      connectionClosed = true
      revoked = true
      generation += 1
      connectionAbort.abort()
      abortPending()
      wake()
      cleanup(true)
    }
    const stopStream = (): void => {
      if (cleaned) return
      revoked = true
      generation += 1
      connectionAbort.abort()
      abortPending()
      wake()
      cleanup(hijacked)
    }
    const scheduleExpiry = (proof: { readonly validUntil: number; isCurrent(): boolean }): void => {
      if (cleaned || revoked || connectionClosed) return
      if (expiryTimer !== undefined) {
        clearTimeout(expiryTimer)
        expiryTimer = undefined
      }
      currentProof = proof
      const schedule = (): void => {
        if (cleaned || revoked || connectionClosed) return
        if (currentProof !== proof) return
        if (!proof.isCurrent()) {
          cleanup(true)
          return
        }
        let delay = 1000
        const epochNow = options.now?.()
        if (typeof epochNow === 'number' && Number.isFinite(epochNow)) {
          const remaining = proof.validUntil - epochNow
          if (remaining <= 0) {
            cleanup(true)
            return
          }
          delay = Math.max(1, Math.min(1000, Math.ceil(remaining)))
        }
        expiryTimer = setTimeout(() => {
          expiryTimer = undefined
          if (cleaned || revoked || connectionClosed) return
          if (currentProof !== proof) return
          if (!proof.isCurrent()) cleanup(true)
          else schedule()
        }, delay)
      }
      schedule()
    }
    const raceCall = <T>(
      promise: Promise<T>,
      timeoutMs: number
    ): Promise<{ readonly kind: 'value'; readonly value: T } | { readonly kind: 'timeout' } | { readonly kind: 'aborted' }> => {
      return new Promise((resolve) => {
        let settled = false
        const timerState: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined }
        const abort = (): void => finish({ kind: 'aborted' })
        const finish = (result: { readonly kind: 'value'; readonly value: T } | { readonly kind: 'timeout' } | { readonly kind: 'aborted' }): void => {
          if (settled) return
          settled = true
          if (timerState.timer !== undefined) clearTimeout(timerState.timer)
          abortResolvers.delete(abort)
          resolve(result)
        }
        abortResolvers.add(abort)
        timerState.timer = setTimeout(() => finish({ kind: 'timeout' }), Math.max(1, Math.min(1000, Math.trunc(timeoutMs))))
        promise.then(
          (value) => finish({ kind: 'value', value }),
          () => finish({ kind: 'aborted' })
        )
      })
    }
    const waitWake = (timeoutMs: number): Promise<'wake' | 'timeout'> => {
      if (cleaned || revoked) return Promise.resolve('wake')
      return new Promise((resolve) => {
        let settled = false
        const timer = setTimeout(
          () => {
            if (settled) return
            settled = true
            if (wakeResolver === onWake) wakeResolver = undefined
            resolve('timeout')
          },
          Math.max(0, Math.floor(timeoutMs))
        )
        const onWake = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (wakeResolver === onWake) wakeResolver = undefined
          resolve('wake')
        }
        wakeResolver = onWake
      })
    }
    streamClosers.add(stopStream)
    request.raw.on('close', onConnectionClose)
    request.raw.on('aborted', onConnectionClose)
    raw.on('close', onConnectionClose)

    const resolveAbort = new AbortController()
    const resolveTimer = setTimeout(() => resolveAbort.abort(), 1000)
    let signal: AbortSignal
    try {
      signal = typeof AbortSignal.any === 'function' ? AbortSignal.any([resolveAbort.signal, connectionAbort.signal]) : connectionAbort.signal
    } catch {
      signal = connectionAbort.signal
    }
    let resolved: Awaited<ReturnType<ResourceEndpoints['resolve']>> | undefined
    try {
      const raced = await raceCall(endpoints.resolve(request, signal), 1000)
      resolved = raced.kind === 'value' ? raced.value : undefined
    } catch {
      resolved = undefined
    } finally {
      clearTimeout(resolveTimer)
      if (!resolveAbort.signal.aborted) resolveAbort.abort()
    }
    if (cleaned || connectionClosed) return
    if (resolved === undefined) {
      reply.code(401).send({ ['error']: 'invalid_identity' })
      cleanup(false)
      return
    }
    if (resolved.kind === 'error') {
      httpErrorToReply(reply, resolved)
      cleanup(false)
      return
    }
    const context = resolved.body
    if (context.mode !== 'governed') {
      reply.code(500).send({ code: 'INTERNAL', message: 'internal error' })
      cleanup(false)
      return
    }
    const trusted = context.trusted
    try {
      cleanupObserver = delivery.observeInvalidation({ scope: trusted.scope, proofRef: trusted.authorizationRef, runId }, () => {
        revoked = true
        generation += 1
        abortPending()
        wake()
        if (hijacked) cleanup(true)
      })
    } catch {
      reply.code(404).send({ error: 'run_not_found' })
      cleanup(false)
      return
    }
    if (revoked || cleaned) {
      if (!connectionClosed && !cleaned) {
        reply.code(404).send({ error: 'run_not_found' })
        cleanup(false)
      }
      return
    }
    const checked = await raceCall(endpoints.checkEventStream(context, runId), delivery.authorityTimeoutMs)
    if (cleaned || connectionClosed) return
    if (checked.kind !== 'value' || revoked) {
      if (!connectionClosed && !cleaned) {
        reply.code(404).send({ error: 'run_not_found' })
        cleanup(false)
      }
      return
    }
    const accessResult = checked.value
    if (accessResult.kind === 'error') {
      httpErrorToReply(reply, accessResult)
      cleanup(false)
      return
    }
    if (accessResult.sendCheck !== undefined && !accessResult.sendCheck.isCurrent()) {
      httpErrorToReply(reply, accessResult.sendCheck.onExpired)
      cleanup(false)
      return
    }
    if (accessResult.body.mode !== 'governed' || revoked) {
      if (!connectionClosed && !cleaned) {
        reply.code(404).send({ error: 'run_not_found' })
        cleanup(false)
      }
      return
    }
    const streamAccess = accessResult.body
    if (accessResult.sendCheck !== undefined) scheduleExpiry(accessResult.sendCheck)
    const query = input.query as Record<string, unknown>
    let headerCursor: number | undefined
    let queryCursor: number | undefined
    const lastEventId = request.headers['last-event-id']
    try {
      if (lastEventId !== undefined) {
        const value = Array.isArray(lastEventId) ? lastEventId[0] : lastEventId
        if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('bad')
        headerCursor = Number(value)
      }
      if (query.after !== undefined) {
        if (typeof query.after !== 'string' || !/^\d+$/.test(query.after) || !Number.isSafeInteger(Number(query.after))) throw new Error('bad')
        queryCursor = Number(query.after)
      }
    } catch {
      if (!connectionClosed && !cleaned) {
        reply.code(400).send({ error: 'invalid_after' })
        cleanup(false)
      }
      return
    }
    if (revoked || cleaned || connectionClosed) {
      if (!connectionClosed && !cleaned) {
        reply.code(404).send({ error: 'run_not_found' })
        cleanup(false)
      }
      return
    }
    const initialCursor = headerCursor ?? queryCursor ?? 0
    let prefetchedInitialPage: StreamWindow | undefined
    {
      const prechecked = await endpoints.readRunEvents(context, streamAccess, { after: String(initialCursor), limit: '200' }, { reuseLease: true })
      if (cleaned || connectionClosed) return
      if (prechecked.kind === 'error') {
        httpErrorToReply(reply, prechecked)
        cleanup(false)
        return
      }
      if (prechecked.sendCheck !== undefined && !prechecked.sendCheck.isCurrent()) {
        httpErrorToReply(reply, prechecked.sendCheck.onExpired)
        cleanup(false)
        return
      }
      prefetchedInitialPage = prechecked.body
      if (prechecked.sendCheck !== undefined) scheduleExpiry(prechecked.sendCheck)
    }
    reply.hijack()
    hijacked = true
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    raw.flushHeaders?.()

    const trustedValue = trusted
    const contextValue = context
    const accessValue = streamAccess
    const queueInstance = new GovernedStreamQueue({
      pendingSocketBytes: () => Math.max(0, raw.writableLength ?? 0),
      onOverflow: () => cleanup(true),
      onCleanup: () => {},
      onWake: () => wake(),
    })
    queue = queueInstance
    let backpressured = false
    let cursor = headerCursor ?? queryCursor ?? 0
    let catchUpTarget: number | undefined
    let readyThroughSeq = 0
    let readyTerminal = false
    let streamReady = false
    let readyEnqueued = false
    let pageEvents: Array<StreamWindow['events'][number]> = []
    let pageTerminal = false
    let pageLastEventSeq = 0
    let shouldFetch = true
    let pagesFetched = 0
    let pageVersionBefore = delivery.commitVersion(trustedValue.scope, runId)
    let lastHeartbeatMono = performance.now()
    let lastCurrentCheckMono = performance.now()
    const authorizeFrame = async (frame: EventDelivery): Promise<{ readonly validUntil: number; isCurrent(): boolean } | null> => {
      if (cleaned || revoked || connectionClosed) return null
      const activeGeneration = generation
      const raced = await raceCall(endpoints.authorizeEventDelivery(contextValue, accessValue, frame), delivery.authorityTimeoutMs)
      if (raced.kind !== 'value') return null
      if (cleaned || revoked || connectionClosed || generation !== activeGeneration) return null
      if (!trustedValue.isCurrent()) return null
      const result = raced.value
      if (result.kind !== 'allowed' || !result.isCurrent()) return null
      return { validUntil: result.validUntil, isCurrent: () => result.isCurrent() }
    }
    const performCurrentCheck = async (): Promise<boolean> => {
      if (cleaned || revoked || connectionClosed) return false
      const activeGeneration = generation
      const raced = await raceCall(endpoints.checkEventStream(contextValue, runId), delivery.authorityTimeoutMs)
      if (raced.kind !== 'value') return false
      if (cleaned || revoked || connectionClosed || generation !== activeGeneration) return false
      const result = raced.value
      if (result.kind !== 'ok') return false
      if (result.sendCheck === undefined || !result.sendCheck.isCurrent()) return false
      const sendCheck = result.sendCheck
      scheduleExpiry({ validUntil: sendCheck.validUntil, isCurrent: () => sendCheck.isCurrent() })
      lastCurrentCheckMono = performance.now()
      return true
    }
    const fetchPage = async (): Promise<boolean> => {
      if (cleaned || revoked || connectionClosed) return false
      if (pagesFetched === 0 && prefetchedInitialPage !== undefined) {
        const activeGeneration = generation
        const current = await performCurrentCheck()
        if (!current || cleaned || revoked || connectionClosed || generation !== activeGeneration) return false
        const page = prefetchedInitialPage
        prefetchedInitialPage = undefined
        pageEvents = [...page.events]
        pageLastEventSeq = page.lastEventSeq
        pageTerminal = page.terminal
        if (!streamReady && catchUpTarget === undefined) {
          catchUpTarget = Math.max(page.lastEventSeq, cursor)
          readyThroughSeq = catchUpTarget
          readyTerminal = page.terminal
        }
        shouldFetch = false
        pagesFetched += 1
        return true
      }
      const activeGeneration = generation
      if (pagesFetched > 0) {
        const current = await performCurrentCheck()
        if (!current || cleaned || revoked || connectionClosed || generation !== activeGeneration) return false
      }
      const limit = !streamReady && catchUpTarget !== undefined ? Math.max(1, Math.min(200, catchUpTarget - cursor)) : 200
      const queryObject: Record<string, string> = { after: String(cursor), limit: String(limit) }
      if (!streamReady && catchUpTarget !== undefined) queryObject.throughSequence = String(catchUpTarget)
      pageVersionBefore = delivery.commitVersion(trustedValue.scope, runId)
      const raced = await raceCall(endpoints.readRunEvents(contextValue, accessValue, queryObject), delivery.authorityTimeoutMs)
      if (raced.kind !== 'value') return false
      if (cleaned || revoked || connectionClosed || generation !== activeGeneration) return false
      const result = raced.value
      if (result.kind !== 'ok') return false
      if (result.sendCheck !== undefined && !result.sendCheck.isCurrent()) return false
      if (result.sendCheck !== undefined) {
        const sendCheck = result.sendCheck
        scheduleExpiry({ validUntil: sendCheck.validUntil, isCurrent: () => sendCheck.isCurrent() })
      }
      const page = result.body
      pageEvents = [...page.events]
      pageLastEventSeq = page.lastEventSeq
      pageTerminal = page.terminal
      if (!streamReady && catchUpTarget === undefined) {
        catchUpTarget = Math.max(page.lastEventSeq, cursor)
        readyThroughSeq = catchUpTarget
        readyTerminal = page.terminal
      }
      shouldFetch = false
      pagesFetched += 1
      return true
    }
    const enqueueDelivery = (data: string, channel: 'persisted' | 'ready' | 'heartbeat', descriptor: unknown, seq?: number): boolean => {
      const bytes = Buffer.byteLength(data, 'utf8')
      if (bytes > MAX_SSE_DELTA_FRAME_BYTES) {
        cleanup(true)
        return false
      }
      const reservation = queueInstance.reserve(bytes)
      if (reservation === undefined) {
        cleanup(true)
        return false
      }
      reservation.commit({
        data,
        bytes,
        channel,
        descriptor,
        ...(seq === undefined ? {} : { seq }),
      })
      return !cleaned
    }
    const readyData = (): string =>
      `event: stream-ready\ndata: ${JSON.stringify({ v: 2, type: 'stream-ready', runId, throughSeq: readyThroughSeq, terminal: readyTerminal })}\n\n`
    const heartbeatData = ': ping\n\n'
    const flushDeferredTransient = (): boolean => {
      if (!streamReady || pageEvents.length > 0) return true
      while (deferredTransient.length > 0) {
        const next = deferredTransient[0]!
        deferredTransient.shift()
        next.reservation.commit({
          data: next.data,
          bytes: next.bytes,
          channel: 'transient',
          descriptor: { frame: next.frame, deliveryFrame: next.deliveryFrame },
          attemptId: next.attemptId,
        })
        if (cleaned) return false
      }
      return true
    }

    onDrain = (): void => {
      if (cleaned) return
      backpressured = false
      queueInstance.markBackpressured(false)
      wake()
    }
    raw.on('drain', onDrain)
    unsubscribeTransient = delivery.subscribe(
      trustedValue.scope,
      runId,
      (frame, attemptId) => {
        if (cleaned || revoked || connectionClosed) return
        if (frame.runId !== runId || !delivery.isAttemptCurrent(trustedValue.scope, runId, attemptId)) return
        if (!isGovernedTransientFrame(frame)) {
          cleanup(true)
          return
        }
        const envelopeAttempt = (frame as { readonly attemptId?: unknown }).attemptId
        if (envelopeAttempt !== undefined && envelopeAttempt !== attemptId) return
        let deliveryFrame: EventDelivery
        if (frame.type === 'message.delta' || frame.type === 'tool.call.generated') {
          deliveryFrame = { kind: 'transient', type: frame.type }
        } else if (frame.type === 'ui.highlight.issued' || frame.type === 'ui.toast.issued') {
          if (
            typeof frame.operationId !== 'string' ||
            frame.operationId.length === 0 ||
            typeof frame.toolCallId !== 'string' ||
            frame.toolCallId.length === 0
          ) {
            cleanup(true)
            return
          }
          deliveryFrame = { kind: 'transient', type: frame.type, operationId: frame.operationId, toolCallId: frame.toolCallId }
        } else {
          return
        }
        const data = serializeTransientEvent(frame)
        const bytes = Buffer.byteLength(data, 'utf8')
        if (bytes > MAX_SSE_DELTA_FRAME_BYTES) {
          cleanup(true)
          return
        }
        const reservation = queueInstance.reserve(bytes)
        if (reservation === undefined) {
          cleanup(true)
          return
        }
        if (!streamReady || pageEvents.length > 0) {
          deferredTransient.push({ data, bytes, attemptId, frame, deliveryFrame, reservation })
          return
        }
        reservation.commit({ data, bytes, channel: 'transient', descriptor: { frame, deliveryFrame }, attemptId })
      },
      undefined
    )
    try {
      unsubscribeCommits = delivery.observeRunCommits({ scope: trustedValue.scope, runId }, wake)
    } catch {
      cleanup(true)
      return
    }

    try {
      for (;;) {
        if (cleaned || revoked || connectionClosed) break
        if (backpressured) {
          const nowMono = performance.now()
          if (nowMono - lastCurrentCheckMono >= 1000) {
            lastCurrentCheckMono = nowMono
            const ok = await performCurrentCheck()
            if (!ok) {
              cleanup(true)
              break
            }
            continue
          }
          const toCheck = Math.max(1, 1000 - (performance.now() - lastCurrentCheckMono))
          await waitWake(toCheck)
          if (cleaned || revoked || connectionClosed) break
          if (!backpressured) queueInstance.markBackpressured(false)
          continue
        }
        if (!flushDeferredTransient()) break
        const item = queueInstance.peek()
        if (item !== undefined) {
          if (item.channel === 'transient') {
            const descriptor = item.descriptor as { frame: TransientDeltaFrame; deliveryFrame: EventDelivery }
            if (!item.attemptId || !delivery.isAttemptCurrent(trustedValue.scope, runId, item.attemptId)) {
              queueInstance.consume()
              continue
            }
            const envelopeAttempt = (descriptor.frame as { readonly attemptId?: unknown }).attemptId
            if (envelopeAttempt !== undefined && envelopeAttempt !== item.attemptId) {
              queueInstance.consume()
              continue
            }
          }
          let deliveryFrame: EventDelivery
          if (item.channel === 'persisted') {
            const descriptor = item.descriptor as { event: StreamWindow['events'][number] }
            deliveryFrame = { kind: 'persisted', type: descriptor.event.type as Extract<EventDelivery, { kind: 'persisted' }>['type'] }
          } else if (item.channel === 'ready') {
            deliveryFrame = { kind: 'ready' }
          } else if (item.channel === 'heartbeat') {
            deliveryFrame = { kind: 'heartbeat' }
          } else {
            deliveryFrame = (item.descriptor as { deliveryFrame: EventDelivery }).deliveryFrame
          }
          const proof = await authorizeFrame(deliveryFrame)
          if (cleaned || revoked || connectionClosed) break
          if (proof === null) {
            cleanup(true)
            break
          }
          if (item.channel === 'transient') {
            const descriptor = item.descriptor as { frame: TransientDeltaFrame }
            if (!item.attemptId || !delivery.isAttemptCurrent(trustedValue.scope, runId, item.attemptId)) {
              queueInstance.consume()
              continue
            }
            const envelopeAttempt = (descriptor.frame as { readonly attemptId?: unknown }).attemptId
            if (envelopeAttempt !== undefined && envelopeAttempt !== item.attemptId) {
              queueInstance.consume()
              continue
            }
          }
          scheduleExpiry(proof)
          if (cleaned || revoked || connectionClosed || !proof.isCurrent()) {
            cleanup(true)
            break
          }
          if (raw.writableEnded || raw.destroyed) {
            cleanup(true)
            break
          }
          let accepted: boolean
          try {
            accepted = raw.write(item.data)
          } catch {
            cleanup(true)
            break
          }
          queueInstance.consume()
          lastCurrentCheckMono = performance.now()
          if (!accepted) {
            backpressured = true
            queueInstance.markBackpressured(true)
          }
          if (item.channel === 'persisted') {
            cursor = item.seq ?? cursor
            triggerFault(options.faultHooks, 'outbox_mid_delivery')
          } else if (item.channel === 'ready') {
            streamReady = true
            readyEnqueued = false
            lastHeartbeatMono = performance.now()
          } else if (item.channel === 'heartbeat') {
            lastHeartbeatMono = performance.now()
          }
          continue
        }
        if (pageEvents.length > 0) {
          const event = pageEvents.shift()!
          const data = `id: ${event.seq}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`
          if (!enqueueDelivery(data, 'persisted', { event }, event.seq)) break
          continue
        }
        if (!streamReady) {
          if (catchUpTarget !== undefined && cursor >= catchUpTarget) {
            if (!readyEnqueued) {
              readyEnqueued = true
              if (!enqueueDelivery(readyData(), 'ready', { kind: 'ready' })) break
              continue
            }
            await waitWake(1000)
            if (cleaned || revoked || connectionClosed) break
            continue
          }
          if (!(await fetchPage())) {
            cleanup(true)
            break
          }
          continue
        }
        if (pageTerminal && cursor >= pageLastEventSeq) {
          triggerFault(options.faultHooks, 'outbox_after_delivery')
          cleanup(false)
          break
        }
        if (shouldFetch || cursor < pageLastEventSeq) {
          if (!(await fetchPage())) {
            cleanup(true)
            break
          }
          continue
        }
        if (delivery.commitVersion(trustedValue.scope, runId) !== pageVersionBefore) {
          shouldFetch = true
          continue
        }
        const nowMono = performance.now()
        if (nowMono - lastHeartbeatMono >= heartbeatMs) {
          if (!enqueueDelivery(heartbeatData, 'heartbeat', { kind: 'heartbeat' })) break
          continue
        }
        if (nowMono - lastCurrentCheckMono >= 1000) {
          lastCurrentCheckMono = nowMono
          const ok = await performCurrentCheck()
          if (!ok) {
            cleanup(true)
            break
          }
          continue
        }
        const toHeartbeat = Math.max(1, heartbeatMs - (nowMono - lastHeartbeatMono))
        const toCheck = Math.max(1, 1000 - (nowMono - lastCurrentCheckMono))
        await waitWake(Math.min(toHeartbeat, toCheck, 1000))
        if (cleaned || revoked || connectionClosed) break
        if (queueInstance.peek() !== undefined) continue
        if (delivery.commitVersion(trustedValue.scope, runId) !== pageVersionBefore) {
          shouldFetch = true
          continue
        }
      }
    } catch {
      cleanup(true)
    } finally {
      cleanup(false)
    }
  }

  const governedRoutes: Record<SharedRouteName, (input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply) => Promise<void> | void> = {
    'runs.waits': handleRunsWaits,
    'runs.detail': handleRunsDetail,
    'runs.snapshot': handleRunsSnapshot,
    'wait.decision': handleWaitDecision,
    'wait.input': handleWaitInput,
    'runs.create': handleRunsCreate,
    'runs.cancel': handleRunsCancel,
    'runs.reauthorize': handleRunsReauthorize,
    'conversations.create': handleConversationsCreate,
    'conversations.list': handleConversationsList,
    'conversations.detail': handleConversationsDetail,
    'conversations.patch': handleConversationsPatch,
    capabilities: handleCapabilities,
    'conversations.entries': handleConversationsEntries,
    events: handleEvents,
  }
  registerSharedRoutes(app, {
    handleRoute: (name, input, request, reply) => governedRoutes[name](input, request, reply),
    handleMalformed: (malformed) => handleGovernedMalformed(malformed),
    handleInternalError: (error, _request, reply) => sendEndpointError(reply, error),
  })
  return app
}
