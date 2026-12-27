import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import type { EventDelivery } from '@eosway/lodestar-control'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import type { ServerLogger } from '../logging.js'
import { triggerFault, type RuntimeFaultHooks } from '../run/fault-hooks.js'
import { parsePatchConversationBody } from './conversation-validation.js'
import { GovernedStreamQueue, isGovernedTransientFrame, type GovernedEventDelivery, type GovernedStreamReservation } from './event-delivery.js'
import { httpErrorToReply, sendEndpointError, sendHttpResult, resolveContext } from './http-protocol.js'
import { malformedTargetFromRequest, malformedWireCode } from './resource-endpoints.js'
import type { RequestContext, ResourceEndpoints, StreamWindow } from './resource-endpoints.js'
import { registerSharedRoutes, type SharedRouteInput, type SharedRouteName } from './shared-routes.js'
import { MAX_SSE_DELTA_FRAME_BYTES, serializeTransientEvent } from './stream-frame.js'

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
