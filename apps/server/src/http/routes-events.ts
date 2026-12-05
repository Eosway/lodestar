import type { ServerResponse } from 'node:http'

import type { FastifyInstance } from 'fastify'
import { SSE_HEARTBEAT, toSseFrame } from '@eosway/lodestar-runtime'

import { requireIdentity, requireOwnedRun } from './guard.js'
import type { HttpOptions } from './contracts.js'
import { boundedInt } from './parse.js'

export interface EventRouteOptions {
  readonly heartbeatMs: number
  readonly sseClients: Set<ServerResponse>
}

export function registerEventRoutes(app: FastifyInstance, options: HttpOptions, events: EventRouteOptions): void {
  const { heartbeatMs, sseClients } = events

  app.get('/runs/:runId/events/history', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const run = await requireOwnedRun(options.hub, identity, runId, reply)
    if (!run) return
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
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    const run = await requireOwnedRun(options.hub, identity, runId, reply)
    if (!run) return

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
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const { runId } = request.params as { runId: string }
    // 先判归属与归档再升级成 SSE：404 要比「已 hijack 的流」好处理得多。
    const run = await requireOwnedRun(options.hub, identity, runId, reply)
    if (!run) return
    if (run.archivedAt !== undefined) return reply.code(404).send({ error: 'run_archived' })

    const lastEventId = request.headers['last-event-id']
    const parsedLastEventId = typeof lastEventId === 'string' && /^\d+$/.test(lastEventId) ? Number(lastEventId) : 0
    const afterSeq = Number.isSafeInteger(parsedLastEventId) ? parsedLastEventId : 0
    const subscription = await options.hub.subscribe(runId, identity.actor.id, afterSeq)

    // 在 HTTP 这条路径上这里是死代码：上面 `requireOwnedRun` 与 `subscribe` 用同一谓词、读同一行，
    // 而全仓没有任何删除 run 的路径，所以「刚才还是自己的、现在没了」不会发生。
    // 留着是因为 `hub.subscribe` 是导出面（`run/index.ts`），别处可以直接调用它，那条路需要这个出口。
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
}
