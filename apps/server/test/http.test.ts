import type { AddressInfo } from 'node:net'

import type { SseEnvelope } from '@eosway/lodestar-spec'
import pino from 'pino'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run-hub.js'
import { MemoryRunStore } from '../src/store/index.js'

const servers: Array<{ close: () => Promise<void> }> = []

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

async function startServer(): Promise<string> {
  const hub = new RunHub({ store: new MemoryRunStore() })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60000,
    logger: false,
    createTask: (runId, identity) => async (_input, emit) => {
      const base = { v: 1 as const, runId, at: new Date().toISOString() }
      emit({
        ...base,
        seq: 1,
        type: 'run.start',
        payload: { actor: { id: identity.actor.id, name: identity.actor.name }, hasToken: Boolean(identity.authorization) },
      } as SseEnvelope)
      emit({ ...base, seq: 2, type: 'message.delta', payload: { text: '你好' } } as SseEnvelope)
      emit({ ...base, seq: 3, type: 'run.end', payload: { status: 'completed' } } as SseEnvelope)
    },
  })

  await app.listen({ port: 0, host: '127.0.0.1' })
  servers.push({ close: () => app.close() })

  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
}

function parseFrames(text: string): SseEnvelope[] {
  return text
    .split('\n\n')
    .filter((chunk) => chunk.startsWith('data: '))
    .map((chunk) => JSON.parse(chunk.slice('data: '.length)) as SseEnvelope)
}

async function createRun(base: string, headers: Record<string, string> = alice): Promise<string> {
  const response = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ input: '你好' }),
  })
  const body = (await response.json()) as { runId: string }
  return body.runId
}

async function waitForEvents(base: string, runId: string, expected: number): Promise<void> {
  const deadline = Date.now() + 1000
  while (Date.now() < deadline) {
    const response = await fetch(`${base}/runs/${runId}/events/history?limit=100`, { headers: alice })
    const body = (await response.json()) as { items: unknown[] }
    if (body.items.length >= expected) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('事件未在预期时间内落库')
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

describe('POST /runs', () => {
  it('接受输入并返回 runId', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...alice },
      body: JSON.stringify({ input: '查一下一号泵站今天的报警' }),
    })

    expect(response.status).toBe(202)
    const body = (await response.json()) as { runId: string }
    expect(typeof body.runId).toBe('string')
    expect(body.runId.length).toBeGreaterThan(0)
  })

  it('缺少身份头返回 401', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: '你好' }),
    })

    expect(response.status).toBe(401)
  })

  it('缺少 Bearer 凭证返回 401', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lodestar-user': 'v1;id=u1;u=alice' },
      body: JSON.stringify({ input: '你好' }),
    })

    expect(response.status).toBe(401)
  })

  it('拒绝空输入', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...alice },
      body: JSON.stringify({ input: '   ' }),
    })

    expect(response.status).toBe(400)
  })
})

describe('GET /runs', () => {
  it('只返回当前用户的 run，并支持状态过滤', async () => {
    const base = await startServer()
    const aliceRun = await createRun(base, alice)
    const bobRun = await createRun(base, bob)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const response = await fetch(`${base}/runs?limit=10`, { headers: alice })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<{ id: string }> }
    const ids = body.items.map((item) => item.id)
    expect(ids).toContain(aliceRun)
    expect(ids).not.toContain(bobRun)

    const completed = await fetch(`${base}/runs?status=Completed`, { headers: alice })
    expect(((await completed.json()) as { items: unknown[] }).items).toHaveLength(1)

    const failed = await fetch(`${base}/runs?status=Failed`, { headers: alice })
    expect(((await failed.json()) as { items: unknown[] }).items).toHaveLength(0)
  })

  it('拒绝非法 status 与 limit', async () => {
    const base = await startServer()

    expect((await fetch(`${base}/runs?status=Nope`, { headers: alice })).status).toBe(400)
    expect((await fetch(`${base}/runs?limit=0`, { headers: alice })).status).toBe(400)
  })
})

describe('GET /runs/:id', () => {
  it('返回 owner 的 run 与工具调用摘要', async () => {
    const base = await startServer()
    const runId = await createRun(base, alice)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const response = await fetch(`${base}/runs/${runId}`, { headers: alice })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { run: { id: string; status: string; ownerId: string }; invocations: unknown[] }
    expect(body.run).toMatchObject({ id: runId, status: 'Completed', ownerId: 'u1' })
    expect(body.invocations).toEqual([])
  })

  it('其他用户读取 run 返回 404', async () => {
    const base = await startServer()
    const runId = await createRun(base, alice)

    const response = await fetch(`${base}/runs/${runId}`, { headers: bob })
    expect(response.status).toBe(404)
  })
})

describe('GET /runs/:id/events', () => {
  it('补发已完成 run 的全部事件', async () => {
    const base = await startServer()
    const runId = await createRun(base)

    // 等 run 跑完，验证补发路径
    await new Promise((resolve) => setTimeout(resolve, 20))

    const events = await fetch(`${base}/runs/${runId}/events`, { headers: alice })
    expect(events.headers.get('content-type')).toContain('text/event-stream')

    const reader = events.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    reader.cancel()

    const envelopes = parseFrames(text)
    expect(envelopes.map((item) => item.type)).toEqual(['run.start', 'message.delta', 'run.end'])
    expect(envelopes[0].payload).toEqual({ actor: { id: 'u1', name: 'alice' }, hasToken: true })
    expect(envelopes[1].payload).toEqual({ text: '你好' })
  })

  it('Last-Event-ID 只补发之后的事件', async () => {
    const base = await startServer()
    const runId = await createRun(base)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const events = await fetch(`${base}/runs/${runId}/events`, { headers: { ...alice, 'last-event-id': '1' } })
    const text = await events.text()
    expect(parseFrames(text).map((item) => item.type)).toEqual(['message.delta', 'run.end'])
  })

  it('其他用户不能订阅该 run', async () => {
    const base = await startServer()
    const runId = await createRun(base, alice)

    const response = await fetch(`${base}/runs/${runId}/events`, { headers: bob })
    expect(response.status).toBe(404)
  })

  it('未知 run 返回 404', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs/not-exist/events`, { headers: alice })
    expect(response.status).toBe(404)
  })

  it('缺少身份头返回 401', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs/not-exist/events`)
    expect(response.status).toBe(401)
  })
})

describe('提交层幂等', () => {
  it('相同 idempotency-key 返回同一个 runId', async () => {
    const base = await startServer()
    const post = () =>
      fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'idem-1', ...alice },
        body: JSON.stringify({ input: '查报警' }),
      })

    const first = (await (await post()).json()) as { runId: string; replayed?: boolean }
    const second = (await (await post()).json()) as { runId: string; replayed?: boolean }

    expect(second.runId).toBe(first.runId)
    expect(first.replayed).toBeUndefined()
    expect(second.replayed).toBe(true)
  })

  it('超长 idempotency-key 返回 400', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'x'.repeat(201), ...alice },
      body: JSON.stringify({ input: '查报警' }),
    })

    expect(response.status).toBe(400)
  })
})

describe('事件历史与审计查询', () => {
  it('事件历史支持增量分页', async () => {
    const base = await startServer()
    const runId = await createRun(base)
    await waitForEvents(base, runId, 3)

    const first = (await (await fetch(`${base}/runs/${runId}/events/history?limit=2`, { headers: alice })).json()) as {
      items: Array<{ seq: number }>
      nextAfter: number | null
    }
    expect(first.items.map((item) => item.seq)).toEqual([1, 2])
    expect(first.nextAfter).toBe(2)

    const second = (await (await fetch(`${base}/runs/${runId}/events/history?after=2&limit=2`, { headers: alice })).json()) as {
      items: Array<{ seq: number }>
      nextAfter: number | null
    }
    expect(second.items.map((item) => item.seq)).toEqual([3])
    expect(second.nextAfter).toBeNull()
  })

  it('审计查询按工具与结果过滤并返回总数', async () => {
    const base = await startServer()
    const runId = await createRun(base)
    await waitForEvents(base, runId, 3)

    const page = (await (await fetch(`${base}/runs/${runId}/invocations?ok=true&limit=10`, { headers: alice })).json()) as {
      items: unknown[]
      total: number
    }
    expect(page.items).toEqual([])
    expect(page.total).toBe(0)

    const invalid = await fetch(`${base}/runs/${runId}/invocations?ok=maybe`, { headers: alice })
    expect(invalid.status).toBe(400)

    const denied = await fetch(`${base}/runs/${runId}/invocations`, { headers: bob })
    expect(denied.status).toBe(404)
  })
})

describe('createHttpServer logger', () => {
  it('接受 pino 实例作为 logger', async () => {
    const hub = new RunHub({ store: new MemoryRunStore() })
    const app = createHttpServer({
      hub,
      identity: createHeaderIdentityResolver(),
      logger: pino({ level: 'silent' }),
      createTask: () => async () => {},
    })

    await app.listen({ port: 0, host: '127.0.0.1' })
    await app.close()
  })
})

describe('取消 run', () => {
  it('本人返回 202 并落到 Cancelled，他人返回 404', async () => {
    const hub = new RunHub({ store: new MemoryRunStore() })
    const app = createHttpServer({
      hub,
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60000,
      logger: false,
      createTask: (runId) => async (_input, emit, signal) => {
        const at = new Date().toISOString()
        emit({ v: 1, runId, seq: 1, at, type: 'run.start', payload: {} } as SseEnvelope)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        emit({ v: 1, runId, seq: 2, at: new Date().toISOString(), type: 'run.end', payload: { status: 'cancelled' } } as SseEnvelope)
      },
    })

    await app.listen({ port: 0, host: '127.0.0.1' })
    servers.push({ close: () => app.close() })
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

    const runId = await createRun(base, alice)

    expect((await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers: bob })).status).toBe(404)
    expect((await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers: alice })).status).toBe(202)
    expect((await fetch(`${base}/runs/not-exist/cancel`, { method: 'POST', headers: alice })).status).toBe(404)

    const deadline = Date.now() + 1000
    let status = ''
    while (Date.now() < deadline) {
      const detail = (await (await fetch(`${base}/runs/${runId}`, { headers: alice })).json()) as { run: { status: string } }
      status = detail.run.status
      if (status === 'Cancelled') break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(status).toBe('Cancelled')
  })
})
