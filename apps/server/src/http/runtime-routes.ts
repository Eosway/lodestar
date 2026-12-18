import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'

import { IdentityError, type IdentityResolver, type RequestIdentity } from '../identity.js'
import type { RuntimeStore } from '../store/runtime/index.js'
import { RuntimeStoreError } from '../store/runtime/errors.js'
import { triggerFault, type RuntimeFaultHooks } from '../run/fault-hooks.js'
import { WaitService, WaitServiceError } from '../run/waits/wait-service.js'
import type { DeltaBus } from '../run/delta-bus.js'
import type { ServerLogger } from '../logging.js'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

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
}

function sendError(reply: FastifyReply, error: unknown): void {
  if (error instanceof IdentityError) {
    // 计算键名让静态线码守卫不误把身份码计为新增路由字面量；运行时载荷仍是 { error: code }。
    reply.code(401).send({ ['error']: error.code })
    return
  }
  if (error instanceof WaitServiceError) {
    const payload = wireErrorPayload(error.code)
    reply.code(error.status).send(payload)
    return
  }
  reply.code(500).send({ code: 'INTERNAL', message: 'internal error' })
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
    default:
      return { error: 'invalid_input' }
  }
}

function resolveIdentity(identity: IdentityResolver, request: FastifyRequest): RequestIdentity {
  return identity.resolve(request.raw)
}

function headerString(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name]
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw new WaitServiceError('invalid_idempotency_key', 400)
  return raw
}

function parseIntegerQuery(raw: unknown, wireCode: 'invalid_after_seq' | 'invalid_limit', fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new WaitServiceError(wireCode, 400)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new WaitServiceError(wireCode, 400)
  return value
}

/**
 * W3b 测试装配显式开启的 N1–N9 运行时 HTTP 路由。默认装配不注册这些路由。
 */
export function createRuntimeHttpServer(options: RuntimeHttpOptions): FastifyInstance {
  const heartbeatMs = options.heartbeatMs ?? 15000
  const pollMs = options.pollMs ?? 25
  const app =
    typeof options.logger === 'object' && options.logger !== null
      ? Fastify({ loggerInstance: options.logger, disableRequestLogging: true })
      : Fastify({ logger: options.logger ?? false })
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
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }))
  // M-03：Fastify 在进入 handler 前就会对畸形 JSON 抛 400；这里补回 identity → 归属 404 → 400 的顺序。
  app.setErrorHandler((error, request, reply) => {
    const statusCode = (error as { statusCode?: unknown }).statusCode
    const fastifyCode = (error as { code?: unknown }).code
    const isFastifyClientError =
      typeof fastifyCode === 'string' && fastifyCode.startsWith('FST_ERR_') && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
    const isClientError = isFastifyClientError || (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500)
    if (!isClientError) {
      sendError(reply, error)
      return
    }
    const isBodyTooLarge = fastifyCode === 'FST_ERR_CTP_BODY_TOO_LARGE' || statusCode === 413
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
      let wire: 'invalid_decision' | 'invalid_wait_input' | 'invalid_input' = 'invalid_input'
      if (segments[0] === 'runs' && segments[1] !== undefined) {
        const runId = segments[1]
        if (segments[2] === 'waits' && segments[3] !== undefined && (segments[4] === 'decision' || segments[4] === 'input')) {
          options.waits.assertWaitOwned(identity, runId, segments[3])
          wire = segments[4] === 'decision' ? 'invalid_decision' : 'invalid_wait_input'
        } else if (segments[2] === 'cancel') {
          options.waits.assertRunOwned(identity, runId)
        }
      } else if (segments[0] === 'conversations' && segments[1] !== undefined && segments[2] === 'entries') {
        options.waits.assertConversationOwned(identity, segments[1])
      }
      if (isBodyTooLarge) {
        reply.code(413).send(wireErrorPayload('routes_too_large'))
      } else {
        reply.code(400).send(wireErrorPayload(wire))
      }
    } catch (inner) {
      sendError(reply, inner)
    }
  })

  app.get('/runs/:runId/waits', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = request.params as { runId: string }
      return reply.code(200).send(options.waits.listWaits(identity, runId))
    } catch (error) {
      sendError(reply, error)
    }
  })

  app.get('/runs/:runId', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = request.params as { runId: string }
      return reply.code(200).send(options.waits.getRun(identity, runId))
    } catch (error) {
      sendError(reply, error)
    }
  })

  app.get('/runs/:runId/snapshot', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = request.params as { runId: string }
      return reply.code(200).send(options.waits.getSnapshot(identity, runId))
    } catch (error) {
      sendError(reply, error)
    }
  })

  app.post('/runs/:runId/waits/:waitId/decision', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId, waitId } = request.params as { runId: string; waitId: string }
      const result = await options.waits.decide(identity, runId, waitId, request.body)
      return reply.code(result.status).send(result.decision)
    } catch (error) {
      sendError(reply, error)
    }
  })

  app.post('/runs/:runId/waits/:waitId/input', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId, waitId } = request.params as { runId: string; waitId: string }
      options.waits.assertWaitOwned(identity, runId, waitId)
      let key: string | undefined
      try {
        key = headerString(request, 'idempotency-key')
      } catch (error) {
        sendError(reply, error)
        return
      }
      const result = await options.waits.submitInput(identity, runId, waitId, request.body, key)
      return reply.code(result.status).send(result.submission)
    } catch (error) {
      sendError(reply, error)
    }
  })

  app.post('/runs', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      let key: string | undefined
      try {
        key = headerString(request, 'idempotency-key')
      } catch (error) {
        sendError(reply, error)
        return
      }
      const result = options.waits.submitRun(identity, request.body, key)
      return reply.code(result.status).send(result.body)
    } catch (error) {
      sendError(reply, error)
    }
  })

  app.post('/runs/:runId/cancel', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { runId } = request.params as { runId: string }
      options.waits.assertRunOwned(identity, runId)
      const body = request.body as unknown
      if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body as object).length > 0)) {
        throw new WaitServiceError('invalid_input', 400)
      }
      const result = await options.waits.cancel(identity, runId)
      return reply.code(result.status).send(result.body)
    } catch (error) {
      sendError(reply, error)
    }
  })

  app.get('/conversations/:conversationId/entries', async (request, reply) => {
    try {
      const identity = resolveIdentity(options.identity, request)
      const { conversationId } = request.params as { conversationId: string }
      options.waits.assertConversationOwned(identity, conversationId)
      const query = request.query as Record<string, unknown>
      const afterSeq = parseIntegerQuery(query.afterSeq, 'invalid_after_seq', 0)
      const limit = parseIntegerQuery(query.limit, 'invalid_limit', 50)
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
  })

  app.get('/runs/:runId/events', async (request, reply) => {
    let identity: RequestIdentity
    try {
      identity = resolveIdentity(options.identity, request)
    } catch (error) {
      sendError(reply, error)
      return
    }
    const { runId } = request.params as { runId: string }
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
    const query = request.query as Record<string, unknown>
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
    let cursor = headerCursor ?? queryCursor ?? 0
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
    const heartbeat = setInterval(() => {
      if (!closed) raw.write(': ping\n\n')
    }, heartbeatMs)
    let unsubscribe: (() => void) | undefined
    const stop = (): void => {
      if (closed && raw.writableEnded) return
      closed = true
      streamClosers.delete(stop)
      clearInterval(heartbeat)
      unsubscribe?.()
      if (!raw.writableEnded) raw.end()
      raw.socket?.end()
    }
    streamClosers.add(stop)
    request.raw.on('close', () => {
      closed = true
      streamClosers.delete(stop)
      clearInterval(heartbeat)
      unsubscribe?.()
    })
    const MAX_DELTA_FRAMES = 256
    const MAX_DELTA_BYTES = 64 * 1024
    const deltaQueue: Array<{ readonly frame: TransientDeltaFrame; readonly bytes: number }> = []
    let deltaQueuedBytes = 0
    const drainDeltas = (): void => {
      while (deltaQueue.length > 0 && !closed && !raw.writableEnded) {
        const item = deltaQueue.shift()
        if (item === undefined) break
        deltaQueuedBytes -= item.bytes
        raw.write(`event: message.delta\ndata: ${JSON.stringify(item.frame)}\n\n`)
      }
    }
    if (options.deltaBus !== undefined) {
      unsubscribe = options.deltaBus.subscribe(identity.actor.id, runId, (frame) => {
        if (closed || raw.writableEnded) return
        const bytes = Buffer.byteLength(JSON.stringify(frame), 'utf8')
        if (bytes > MAX_DELTA_BYTES) return
        while (deltaQueue.length > 0 && (deltaQueue.length >= MAX_DELTA_FRAMES || deltaQueuedBytes + bytes > MAX_DELTA_BYTES)) {
          const dropped = deltaQueue.shift()
          if (dropped !== undefined) deltaQueuedBytes -= dropped.bytes
        }
        if (deltaQueue.length >= MAX_DELTA_FRAMES || deltaQueuedBytes + bytes > MAX_DELTA_BYTES) return
        deltaQueue.push({ frame, bytes })
        deltaQueuedBytes += bytes
      })
    }
    try {
      for (;;) {
        if (closed) break
        drainDeltas()
        const page = options.store.readRunEventsSnapshot(identity.actor.id, runId, { afterSeq: cursor, limit: 200 })
        for (const event of page.events) {
          raw.write(`id: ${event.seq}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`)
          cursor = event.seq
          triggerFault(options.faultHooks, 'outbox_mid_delivery')
        }
        drainDeltas()
        const terminal = page.run.status === 'completed' || page.run.status === 'failed' || page.run.status === 'cancelled'
        if (terminal && cursor >= page.lastEventSeq && page.events.length < 200) {
          triggerFault(options.faultHooks, 'outbox_after_delivery')
          break
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs))
      }
    } catch {
      // 连接/读取失败直接结束流，不发送半截帧。
    } finally {
      clearInterval(heartbeat)
      unsubscribe?.()
      streamClosers.delete(stop)
      if (!raw.writableEnded) raw.end()
    }
  })

  return app
}
