import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply } from 'fastify'
import { SSE_HEARTBEAT, toSseFrame } from '@eosway/lodestar-runtime'
import { TASK_STATUSES, type TaskStatus } from '@eosway/lodestar-spec'

import { IdentityError, type IdentityResolver, type RequestIdentity } from './identity.js'
import type { RunHub, RunTask } from './run-hub.js'

export interface HttpOptions {
  readonly hub: RunHub
  readonly identity: IdentityResolver
  readonly createTask: (runId: string, identity: RequestIdentity) => RunTask
  readonly heartbeatMs?: number
  /** run 墙钟上限；缺省不限制。 */
  readonly runTimeoutMs?: number
  readonly logger?: boolean | FastifyBaseLogger
  /** 能力面：`GET /capabilities` 原样回出去，让运维看得出哪些工具被开关扣下了。 */
  readonly capabilities?: CapabilitiesView
}

/** 被扣下的工具：`reason` 指向环境开关，和资产声明诊断（`diagnostics`）是两件事。 */
export interface WithheldCapability {
  readonly tool: string
  readonly kind: string
  readonly reason: string
}

export interface CapabilitiesView {
  readonly capset: string
  readonly writeTools: 'off' | 'on'
  /** 模型真正能看到的工具名。 */
  readonly tools: readonly string[]
  readonly withheld: readonly WithheldCapability[]
  /**
   * 资产层面的诊断：`missing`（声明了但能力缺失）与 `degraded`（可用但受接口限制，如超时、条数上限）。
   * 与 `withheld` 分列——「工具少了」和「查询只回 50 条」是两种不同的解释。
   */
  readonly diagnostics: ReadonlyArray<{ readonly kind: string; readonly tool?: string; readonly reason?: string; readonly source?: string }>
}

/** 提意见退回的正文上限：够说清理由，又不会把事件流撑成聊天记录。 */
const MAX_CONFIRMATION_COMMENT = 500

/** 读取提交层幂等键：缺省返回 undefined，值不合法返回 null。 */
function readIdempotencyKey(value: string | string[] | undefined): string | undefined | null {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return null
  if (value.length === 0 || value.length > 200) return null
  return value
}

/** 解析有界整数；非法值返回 undefined，由调用方回 400。 */
function boundedInt(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined
}

function requireIdentity(options: HttpOptions, request: IncomingMessage, reply: FastifyReply): RequestIdentity | undefined {
  try {
    return options.identity.resolve(request)
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error

    reply.code(401).header('www-authenticate', 'Lodestar').send({ error: error.code, message: error.message })
    return undefined
  }
}

export function createHttpServer(options: HttpOptions): FastifyInstance {
  const heartbeatMs = options.heartbeatMs ?? 15000
  const maxInputLength = 2000
  const sseClients = new Set<ServerResponse>()
  const app = typeof options.logger === 'object' ? Fastify({ loggerInstance: options.logger }) : Fastify({ logger: options.logger ?? true })

  app.addHook('onClose', async () => {
    for (const client of sseClients) client.end()
    sseClients.clear()
  })

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }))

  // 运维面：只读、要身份（不是公开端点），把「工具少了」的两种原因分开列出来。
  app.get('/capabilities', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    if (options.capabilities === undefined) return reply.code(404).send({ error: 'capabilities_unavailable' })
    return reply.code(200).send(options.capabilities)
  })

  app.post('/runs', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const body = request.body as { input?: unknown } | undefined
    const input = body?.input
    if (typeof input !== 'string' || input.trim().length === 0) {
      return reply.code(400).send({ error: 'invalid_input', message: 'body.input 必须是非空字符串' })
    }
    if (input.length > maxInputLength) {
      return reply.code(413).send({ error: 'input_too_large', message: `body.input 不能超过 ${maxInputLength} 个字符` })
    }

    const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key'])
    if (idempotencyKey === null) {
      return reply.code(400).send({ error: 'invalid_idempotency_key', message: 'idempotency-key 必须是不超过 200 字符的字符串' })
    }

    const { actor } = identity
    if (idempotencyKey !== undefined) {
      const existing = await options.hub.store.findByIdempotencyKey(actor.id, idempotencyKey)
      if (existing !== undefined) return reply.code(202).send({ runId: existing.id, replayed: true })
    }

    const runId = randomUUID()
    try {
      await options.hub.start(runId, input, { id: actor.id, name: actor.name }, options.createTask(runId, identity), {
        timeoutMs: options.runTimeoutMs,
        idempotencyKey,
      })
    } catch (error) {
      // 并发提交同一键时唯一索引会拒绝，回读已有 run 即可。
      if (idempotencyKey !== undefined) {
        const existing = await options.hub.store.findByIdempotencyKey(actor.id, idempotencyKey)
        if (existing !== undefined) return reply.code(202).send({ runId: existing.id, replayed: true })
      }
      throw error
    }

    return reply.code(202).send({ runId })
  })

  app.post('/runs/:runId/cancel', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const outcome = await options.hub.cancel(runId, identity.actor.id)
    if (outcome === 'not_found') return reply.code(404).send({ error: 'run_not_found' })
    if (outcome === 'finished') return reply.code(409).send({ error: 'run_finished' })

    return reply.code(202).send({ runId, status: 'cancelling' })
  })

  app.post('/runs/:runId/confirmations/:confirmationId', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const { runId, confirmationId } = request.params as { runId: string; confirmationId: string }
    const body = request.body as { decision?: unknown; comment?: unknown } | undefined
    const decision = body?.decision
    if (decision !== 'confirm' && decision !== 'comment' && decision !== 'cancel') {
      return reply.code(400).send({ error: 'invalid_decision', message: 'body.decision 只能是 confirm、comment 或 cancel' })
    }

    const comment = body?.comment
    if (comment !== undefined && (typeof comment !== 'string' || comment.length > MAX_CONFIRMATION_COMMENT)) {
      return reply.code(400).send({ error: 'invalid_comment', message: `body.comment 必须是不超过 ${MAX_CONFIRMATION_COMMENT} 字符的字符串` })
    }
    // 提意见退回没有意见就没有信息量：客户端要把「退回」与「取消」分开，就必须带上理由。
    if (decision === 'comment' && (typeof comment !== 'string' || comment.trim().length === 0)) {
      return reply.code(400).send({ error: 'invalid_comment', message: 'decision 为 comment 时 body.comment 必须是非空字符串' })
    }

    const result = await options.hub.decideConfirmation(runId, confirmationId, decision, identity.actor.id, comment)
    switch (result.outcome) {
      case 'confirmation_not_found':
        return reply.code(404).send({ error: 'confirmation_not_found' })
      case 'already_decided':
        // 带上当时的结论：客户端据此把「已经确认过」与「已经过期」分开显示，而不是含糊地报错。
        return reply.code(409).send({ error: 'confirmation_already_decided', decision: result.decision })
      case 'unavailable':
        // 两种原因共用：密钥不可用（铸不出牌）、写裁决失败（撞锁）。共同点是「本次没完成、
        // 记录仍在等、可以重试」，所以用同一个 503，而不是让写失败变成 500。
        return reply.code(503).send({ error: 'confirmation_unavailable', message: '确认未能完成，记录仍在等待，可以重试' })
      case 'accepted':
        return reply.code(202).send({ confirmationId, decision: result.decision, expiresAt: result.expiresAt })
    }
  })

  app.get('/runs', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const query = request.query as { status?: string; limit?: string; includeArchived?: string }
    if (query.status !== undefined && !(TASK_STATUSES as readonly string[]).includes(query.status)) {
      return reply.code(400).send({ error: 'invalid_status', message: 'status 不是合法任务状态' })
    }
    if (query.includeArchived !== undefined && query.includeArchived !== 'true' && query.includeArchived !== 'false') {
      return reply.code(400).send({ error: 'invalid_include_archived', message: 'includeArchived 只能是 true 或 false' })
    }

    const limit = query.limit === undefined ? 50 : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须是 1-200 的整数' })
    }

    const items = await options.hub.store.list({
      ownerId: identity.actor.id,
      status: query.status as TaskStatus | undefined,
      limit,
      includeArchived: query.includeArchived === 'true',
    })
    return { items }
  })

  /**
   * 按提交键找回 runId：只读，只回答「我说过这句话吗」。
   *
   * 存在的**唯一**原因是「响应丢失时的停止」：`createRun` 被 abort 时响应不可达，客户端丢了 runId，
   * 而服务端的 run 在 202 发出之前就已经开始跑了（`hub.start` 与请求生命周期解耦）。
   * 没有这个查询，用户按下的停止就没有落点。
   *
   * 刻意不做成通用发现接口：按 actor 限定（知道 key 也探不到别人的 run，一律当未命中），
   * 不写状态、不写事件、不留审计行。
   */
  app.get('/runs/by-idempotency-key/:key', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const key = readIdempotencyKey((request.params as { key?: string }).key)
    if (key === undefined || key === null) {
      return reply.code(400).send({ error: 'invalid_idempotency_key', message: 'idempotency-key 必须是不超过 200 字符的字符串' })
    }

    const found = await options.hub.store.findByIdempotencyKey(identity.actor.id, key)
    // 存储层已按 owner 过滤；这里再判一次，是让「不能探别人的 run」成为端点自身的不变式。
    if (found === undefined || found.ownerId !== identity.actor.id) return reply.code(404).send({ error: 'run_not_found' })

    return { runId: found.id, status: found.status }
  })

  app.get('/runs/:runId', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const run = await options.hub.store.get(runId)
    if (!run || run.ownerId !== identity.actor.id) return reply.code(404).send({ error: 'run_not_found' })

    // 归档只清事件，run 行仍可读：客户端据此把「上下文已清理」与「run 不存在」分开处理。
    return {
      run,
      archived: run.archivedAt !== undefined,
      invocations: await options.hub.store.toolInvocations(runId),
    }
  })

  app.get('/runs/:runId/events/history', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const run = await options.hub.store.get(runId)
    if (!run || run.ownerId !== identity.actor.id) return reply.code(404).send({ error: 'run_not_found' })
    // 归档即逻辑删除：run 行还在（详情可读），但事件已在清理时删掉，补发只会给出空流。
    if (run.archivedAt !== undefined) return reply.code(404).send({ error: 'run_archived' })

    const query = request.query as { after?: string; limit?: string }
    const after = query.after === undefined ? 0 : boundedInt(query.after, 0, Number.MAX_SAFE_INTEGER)
    const limit = query.limit === undefined ? 100 : boundedInt(query.limit, 1, 500)

    if (after === undefined) return reply.code(400).send({ error: 'invalid_after', message: 'after 必须是非负整数' })
    if (limit === undefined) return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须是 1-500 的整数' })

    // 活跃 run 读内存缓冲（已发出即已可见），否则读库；判据收在 hub.readHistory 里。
    const items = options.hub.readHistory(runId, after, limit) ?? (await options.hub.store.events(runId, after, limit))
    const last = items.at(-1)

    return { items, nextAfter: items.length === limit && last !== undefined ? last.seq : null, status: run.status }
  })

  app.get('/runs/:runId/invocations', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const run = await options.hub.store.get(runId)
    if (!run || run.ownerId !== identity.actor.id) return reply.code(404).send({ error: 'run_not_found' })

    const query = request.query as { tool?: string; ok?: string; limit?: string; offset?: string }
    if (query.ok !== undefined && query.ok !== 'true' && query.ok !== 'false') {
      return reply.code(400).send({ error: 'invalid_ok', message: 'ok 只能是 true 或 false' })
    }

    const limit = query.limit === undefined ? 50 : boundedInt(query.limit, 1, 500)
    const offset = query.offset === undefined ? 0 : boundedInt(query.offset, 0, Number.MAX_SAFE_INTEGER)

    if (limit === undefined) return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须是 1-500 的整数' })
    if (offset === undefined) return reply.code(400).send({ error: 'invalid_offset', message: 'offset 必须是非负整数' })

    const filter = { tool: query.tool, ok: query.ok === undefined ? undefined : query.ok === 'true' }
    // items 与 total 走同一条语句的同一快照，不再分两次查询。
    return options.hub.store.invocationsPage(runId, { ...filter, limit, offset })
  })

  app.get('/runs/:runId/events', async (request, reply) => {
    const identity = requireIdentity(options, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    // 先判归属与归档再升级成 SSE：404 要比「已 hijack 的流」好处理得多。
    const run = await options.hub.store.get(runId)
    if (!run || run.ownerId !== identity.actor.id) return reply.code(404).send({ error: 'run_not_found' })
    if (run.archivedAt !== undefined) return reply.code(404).send({ error: 'run_archived' })

    const lastEventId = request.headers['last-event-id']
    const parsedLastEventId = typeof lastEventId === 'string' && /^\d+$/.test(lastEventId) ? Number(lastEventId) : 0
    const afterSeq = Number.isSafeInteger(parsedLastEventId) ? parsedLastEventId : 0
    const subscription = await options.hub.subscribe(runId, identity.actor.id, afterSeq)

    if (!subscription) {
      return reply.code(404).send({ error: 'run_not_found' })
    }

    reply.hijack()
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    reply.raw.flushHeaders()

    for (const envelope of subscription.replay) reply.raw.write(toSseFrame(envelope))
    if (subscription.done) {
      reply.raw.end()
      return
    }

    const heartbeat = { timer: undefined as NodeJS.Timeout | undefined }
    let ended = false
    const cleanup = (): void => {
      if (heartbeat.timer) clearInterval(heartbeat.timer)
      heartbeat.timer = undefined
      sseClients.delete(reply.raw)
      subscription.unsubscribe()
    }
    const end = (): void => {
      if (ended) return
      ended = true
      cleanup()
      reply.raw.end()
    }

    sseClients.add(reply.raw)
    request.raw.on('close', cleanup)
    subscription.attach((envelope) => reply.raw.write(toSseFrame(envelope)), end)
    if (ended) return

    heartbeat.timer = setInterval(() => reply.raw.write(SSE_HEARTBEAT), heartbeatMs)
  })

  return app
}
