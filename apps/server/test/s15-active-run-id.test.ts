import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * S15：`GET /conversations/:id` 补 `activeRunId`。
 *
 * 面板要「切走断开、切回 attach 续订阅」，所以必须先知道这个会话有没有正在跑的一轮。
 * 关键在于**没有就没有这个键**（与 `archivedAt` 同一约定）：`undefined` 与 `null` 在 JSON 里
 * 一个会被抹掉、一个会明确告诉客户端「有一个 id 叫 null」，两者都不是「没有」。
 */

const servers: FastifyInstance[] = []

const alice = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'alarm:read',
}

const bob = {
  authorization: 'Bearer bob-token',
  'x-lodestar-user': 'v1;id=u2;u=bob',
  'x-lodestar-permissions': 'alarm:read',
}

afterEach(async () => {
  for (const app of servers.splice(0)) await app.close()
})

function serve(store: RunStore): FastifyInstance {
  const hub = new RunHub({ store })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: () => async () => {},
  })
  servers.push(app)
  return app
}

const conversation = (id: string, actorId: string): ConversationRecord => ({ id, actorId, createdAt: '2026-12-01T00:00:00.000Z' })

async function detail(app: FastifyInstance, id: string, headers = alice): Promise<{ status: number; body: { conversation?: Record<string, unknown> } }> {
  const response = await app.inject({ method: 'GET', url: `/conversations/${id}`, headers })
  return { status: response.statusCode, body: response.json() as { conversation?: Record<string, unknown> } }
}

describe('conversation detail carries the running round (S15)', () => {
  it('names the in-progress run and still reports the pending approval count', async () => {
    const store = new MemoryRunStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    await store.create({ id: 'run-live', actorId: 'u1', status: 'Created', createdAt: '2026-12-01T00:00:01.000Z', conversationId: 'conv-1' })

    const response = await detail(app, 'conv-1')
    expect(response.status).toBe(200)
    expect(response.body.conversation?.activeRunId).toBe('run-live')
    // `pendingApprovalCount` 的语义不动：0 也要在。
    expect(response.body.conversation?.pendingApprovalCount).toBe(0)
  })

  it('omits the key entirely once the round ends', async () => {
    const store = new MemoryRunStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    await store.create({ id: 'run-done', actorId: 'u1', status: 'Completed', createdAt: '2026-12-01T00:00:01.000Z', conversationId: 'conv-1' })

    const response = await detail(app, 'conv-1')
    const body = response.body.conversation ?? {}
    // 缺席，而不是 `undefined`/`null`：`Object.hasOwn` 能分辨，`toBeUndefined()` 不能。
    expect(Object.hasOwn(body, 'activeRunId')).toBe(false)
    expect(JSON.stringify(body)).not.toContain('activeRunId')
    expect(body.pendingApprovalCount).toBe(0)
  })

  it('a round waiting for approval is not active: it already ended', async () => {
    const store = new MemoryRunStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    await store.create({ id: 'run-parked', actorId: 'u1', status: 'Created', createdAt: '2026-12-01T00:00:01.000Z', conversationId: 'conv-1' })
    await store.requestApproval({
      conversationId: 'conv-1',
      runId: 'run-parked',
      callId: 'call-1',
      payload: { name: 'alarm.close', arguments: '{}' },
      expiresAt: 1_800_000_120_000,
    })
    // 挂起的那一轮在库里**已经收口**（审批挂起 = 这一轮 completed），所以它不再 active。
    await store.finalize('run-parked', 'Completed', { endedAt: '2026-12-01T00:00:02.000Z' })

    const response = await detail(app, 'conv-1')
    const body = response.body.conversation ?? {}
    expect(Object.hasOwn(body, 'activeRunId')).toBe(false)
    expect(body.pendingApprovalCount).toBe(1)
  })

  it('someone else s conversation is still a plain 404', async () => {
    const store = new MemoryRunStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await detail(app, 'conv-1', bob)
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: 'conversation_not_found' })
  })
})
