import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

export type SharedRouteName =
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

export const SHARED_ROUTE_TABLE: readonly { readonly name: SharedRouteName; readonly method: 'GET' | 'POST' | 'PATCH'; readonly path: string }[] = [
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

export interface SharedRouteInput {
  readonly params: Readonly<Record<string, string | undefined>>
  readonly query: unknown
  readonly body: unknown
  readonly idempotencyHeader: unknown
}

export interface SharedRouteAdapter {
  handleRoute(name: SharedRouteName, input: SharedRouteInput, request: FastifyRequest, reply: FastifyReply): Promise<void> | void
  handleNotFound?(reply: FastifyReply): void
  handleMalformed(input: { request: FastifyRequest; reply: FastifyReply; bodyTooLarge: boolean }): Promise<void> | void
  handleInternalError(error: unknown, request: FastifyRequest, reply: FastifyReply): Promise<void> | void
}

export function sharedRouteInput(name: SharedRouteName, request: FastifyRequest): SharedRouteInput {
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

export function registerSharedRoutes(app: FastifyInstance, adapter: SharedRouteAdapter): void {
  app.setNotFoundHandler((_request, reply) => {
    if (adapter.handleNotFound !== undefined) adapter.handleNotFound(reply)
    else reply.code(404).send({ error: 'not_found' })
  })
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
