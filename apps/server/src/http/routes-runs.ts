import { randomUUID } from 'node:crypto'

import type { FastifyInstance } from 'fastify'
import { TASK_STATUSES, type TaskStatus } from '@eosway/lodestar-spec'

import { ownsRun, requireIdentity, requireOwnedRun } from './guard.js'
import type { HttpOptions } from './contracts.js'
import { MAX_CONVERSATION_ID, readConversationId, readIdempotencyKey, readRoutes } from './parse.js'
import type { RunStore } from '../store/index.js'
import { conversationOverflows } from '../run/items-source.js'

const maxInputLength = 2000

export function registerRunRoutes(app: FastifyInstance, options: HttpOptions): void {
  app.post('/runs', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const body = request.body as { input?: unknown; routes?: unknown; conversationId?: unknown } | undefined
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

    // 会话 id 只在这里校形状：存在性与归属放到幂等回放之后——重放一条已经成功的提交
    // 不该被「会话此刻正忙」挡住，那条 run 就是它自己。
    const conversationId = readConversationId(body?.conversationId)
    if (conversationId === null) {
      return reply.code(400).send({
        error: 'invalid_conversation_id',
        message: `body.conversationId 必须是 1-${MAX_CONVERSATION_ID} 字符的字符串`,
      })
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

    if (conversationId !== undefined) {
      const conversation = await options.hub.store.getConversation(conversationId)
      // 不存在与「不是本人的」一律 404：能探出「这个 id 存在，但归别人」本身就是信息泄露。
      if (conversation === undefined || conversation.actorId !== actor.id) {
        return reply.code(404).send({ error: 'conversation_not_found' })
      }

      // 装不下就别开工：组装是纯投影，现在算出来的结论与 runner 里那次组装用的是同一个函数、
      // 同一批条目，所以这里回 413 不会与随后的 run 结局打架。载重超过模型窗口时**不发上游**——
      // 让调用方先压缩历史，而不是让这一轮跑到一半失败。
      if (await conversationOverflows(options.hub.store, conversationId)) {
        return reply.code(413).send({
          error: 'CONTEXT_OVERFLOW',
          message: '这一轮的上下文超过模型窗口：先压缩或缩减历史，再重新提交',
        })
      }

      const busy = await conversationBusy(options.hub.store, conversationId)
      if (busy !== undefined) return reply.code(409).send(busy)
    }

    const runId = randomUUID()
    const submit = async (): Promise<void> => {
      await options.hub.start(
        runId,
        input,
        { id: actor.id, name: actor.name },
        options.createTask(runId, identity, { routes: routes.routes, conversationId }),
        {
          timeoutMs: options.runTimeoutMs,
          idempotencyKey,
          conversationId,
        }
      )
    }

    // 「同会话最多一个非终态 run」的真正判据是库里的部分唯一索引 `idx_runs_conversation_active`：
    // 上面那次预检只负责给出一份可读的 409 体，SELECT 与 INSERT 之间仍有窗口，两个并发请求
    // 都会看到「空闲」——那时由 INSERT 撞索引拒绝，这里把它翻译成同一个 409。
    for (let attempt = 1; ; attempt += 1) {
      try {
        await submit()
        break
      } catch (error) {
        // 并发提交同一键时唯一索引会拒绝，回读已有 run 即可。
        if (idempotencyKey !== undefined) {
          const existing = await options.hub.store.findByIdempotencyKey(actor.id, idempotencyKey)
          if (existing !== undefined) return reply.code(202).send({ runId: existing.id, replayed: true })
        }
        if (conversationId !== undefined) {
          const busy = await conversationBusy(options.hub.store, conversationId)
          if (busy !== undefined) return reply.code(409).send(busy)
          // 撞上索引的那一轮恰在此刻收口（终态已写、索引项已删）时，重试一次就能放行。
          // 只重试一次：再失败就是真故障，要原样抛出去，而不是在这里原地打转。
          if (attempt < 2) continue
        }
        throw error
      }
    }

    // 有会话才加这个键：它是「这一轮挂在哪个会话下」，不是 run 的别名——独立提交没有它。
    return reply.code(202).send({ runId, ...(conversationId === undefined ? {} : { conversationId }) })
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
    const body = request.body as { decision?: unknown } | undefined
    const decision = body?.decision
    // 纯两键：放行或驳回。0.3.0 起确认接口没有任何理由字段——驳回之后想说的话，用户在下一轮
    // 对话里直接说（随历史注入模型），这里只收一个裁决词。
    // 取消走 `POST /runs/:id/cancel`，不从确认端点进。
    if (decision !== 'confirm' && decision !== 'reject') {
      return reply.code(400).send({
        error: 'invalid_decision',
        message: 'body.decision 只能是 confirm 或 reject；拒绝的理由请在对话里继续说，结束整轮请用 POST /runs/:id/cancel',
      })
    }
    const kind: 'confirm' | 'reject' = decision

    // 多余的字段（例如老客户端还在发的 `comment`）一律忽略：不报错，也不产生任何效果。
    const result = await options.hub.decideConfirmation(runId, confirmationId, kind, identity.actor.id)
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

/**
 * 该会话是否还有未收口的一轮：有就给出 409 的 body，没有返回 `undefined`。
 *
 * 顺带把「它在等哪张确认卡」带上：客户端能据此把用户直接领到那张卡上，
 * 而不是先看到一句「会话忙」，再自己去翻是哪个 run 在等。
 */
async function conversationBusy(store: RunStore, conversationId: string): Promise<Record<string, unknown> | undefined> {
  const active = await store.findActiveRunByConversation(conversationId)
  if (active === undefined) {
    // 挂起的那一轮**已经结束**（终态 completed），但它留下了一条待批的调用：这时再开一轮，
    // 同一段对话里就会有一轮「跑到一半等人批」和一轮「正在跑」，模型读历史会读到半截。
    // 所以忙线不再只看「有没有非终态 run」，也看「有没有还没批的调用」。
    const pendingApprovalCount = await store.pendingApprovalCount(conversationId)
    if (pendingApprovalCount <= 0) return undefined
    return {
      error: 'conversation_busy',
      message: '该会话还有一条调用在等审批：请先批准或驳回它，再开新的一轮',
      pendingApprovalCount,
    }
  }

  const body: Record<string, unknown> = {
    error: 'conversation_busy',
    message: '该会话还有一轮没有结束：请等它结束、取消它，或先处理它在等的确认卡',
    activeRunId: active.id,
  }

  const [card] = await store.listPendingConfirmations(active.id)
  if (card !== undefined) {
    body.confirmationId = card.id
    body.tool = card.tool
    if (card.summary !== undefined) body.summary = card.summary
  }
  return body
}
