import { randomUUID } from 'node:crypto'

import type { FastifyInstance } from 'fastify'
import { TASK_STATUSES, type TaskStatus } from '@eosway/lodestar-spec'

import { ownsRun, requireIdentity, requireOwnedRun } from './guard.js'
import type { HttpOptions } from './contracts.js'
import { MAX_CONFIRMATION_COMMENT, readIdempotencyKey, readRoutes } from './parse.js'

const maxInputLength = 2000

export function registerRunRoutes(app: FastifyInstance, options: HttpOptions): void {
  app.post('/runs', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const body = request.body as { input?: unknown; routes?: unknown } | undefined
    const input = body?.input
    if (typeof input !== 'string' || input.trim().length === 0) {
      return reply.code(400).send({ error: 'invalid_input', message: 'body.input 必须是非空字符串' })
    }
    if (input.length > maxInputLength) {
      // 400 而不是 413：413 在浏览器与面板里是「负载过大」的通用语义，会被统一映射成网络错误，
      // 用户看不出是输入超限。码仍是 input_too_large，调用方按 error 码分流。
      return reply.code(400).send({ error: 'input_too_large', message: `body.input 不能超过 ${maxInputLength} 个字符` })
    }

    const routes = readRoutes(body?.routes)
    if (!routes.ok) return reply.code(routes.status).send({ error: routes.error, message: routes.message })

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
      await options.hub.start(runId, input, { id: actor.id, name: actor.name }, options.createTask(runId, identity, { routes: routes.routes }), {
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
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const outcome = await options.hub.cancel(runId, identity.actor.id)
    if (outcome === 'not_found') return reply.code(404).send({ error: 'run_not_found' })
    if (outcome === 'finished') return reply.code(409).send({ error: 'run_finished' })

    return reply.code(202).send({ runId, status: 'cancelling' })
  })

  app.post('/runs/:runId/confirmations/:confirmationId', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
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
    const identity = requireIdentity(options.identity, request.raw, reply)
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
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const key = readIdempotencyKey((request.params as { key?: string }).key)
    if (key === undefined || key === null) {
      return reply.code(400).send({ error: 'invalid_idempotency_key', message: 'idempotency-key 必须是不超过 200 字符的字符串' })
    }

    const found = await options.hub.store.findByIdempotencyKey(identity.actor.id, key)
    // 存储层已按 owner 过滤；这里再判一次，是让「不能探别人的 run」成为端点自身的不变式。
    if (!ownsRun(found, identity)) return reply.code(404).send({ error: 'run_not_found' })

    return { runId: found.id, status: found.status }
  })

  app.get('/runs/:runId', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const run = await requireOwnedRun(options.hub, identity, runId, reply)
    if (!run) return

    // 归档只清事件，run 行仍可读：客户端据此把「上下文已清理」与「run 不存在」分开处理。
    return {
      run,
      archived: run.archivedAt !== undefined,
      invocations: await options.hub.store.toolInvocations(runId),
    }
  })
}
