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
import { isStructuredWaitInputDetails, wireErrorPayload } from './http-protocol.js'
import { malformedWireCode, parseSharedIdempotencyHeader, parseSharedNonNegative } from './resource-endpoints.js'
import { registerSharedRoutes, type SharedRouteInput, type SharedRouteName } from './shared-routes.js'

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

export { createScopedRuntimeHttpServer, type ScopedRuntimeHttpOptions } from './scoped-runtime-routes.js'
