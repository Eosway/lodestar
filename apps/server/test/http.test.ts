import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import pino from 'pino'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type RunEventRecord } from '../src/store/index.js'

const servers: Array<{ close: () => Promise<void> }> = []
const tempDirs: string[] = []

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

/**
 * fetch 出于安全禁用的端口（WHATWG URL Standard 的 bad port 表）。
 *
 * `app.listen({ port: 0 })` 拿的是内核分配的临时端口。这个文件里大量用 `fetch`
 * 打自己起的服务，一旦抽到表内的端口，每个请求都会抛 `TypeError: fetch failed`
 * （cause 是 `bad port`）——失败与被测代码无关，纯粹是随机端口抽签抽到了禁用号。
 */
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

/** 先探一个临时端口再关掉：只有先知道端口号，才能在真正 `listen` 之前剔除禁用号。 */
async function probeEphemeralPort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())))
  return port
}

/**
 * 让服务监听一个 `fetch` 能访问的端口，返回 base URL。
 *
 * 探针与真正监听之间还有一个极小的抢占窗口，撞上就换端口重试；连续失败照常抛出，
 * 不把错误降级成「测试通过」。耗尽时的报错要带上每次尝试的端口和原因——否则分不清
 * 「禁用表过期了」与「这台机器端口真紧张」，两种情况要做的处理完全相反。
 */
async function listenFetchable(app: FastifyInstance): Promise<string> {
  const attempts: string[] = []
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const port = await probeEphemeralPort()
    if (FETCH_BLOCKED_PORTS.has(port)) {
      attempts.push(`#${attempt} ${port} 在 fetch 禁用表内，未尝试监听`)
      continue
    }
    try {
      await app.listen({ port, host: '127.0.0.1' })
      return `http://127.0.0.1:${port}`
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EADDRINUSE') {
        attempts.push(`#${attempt} ${port} 监听失败（${code ?? String(error)}）`)
        throw new Error(`监听端口失败，且不是端口占用：${attempts.join('；')}`, { cause: error })
      }
      attempts.push(`#${attempt} ${port} 已被占用（EADDRINUSE）`)
    }
  }
  throw new Error(`连续 5 次都没拿到 fetch 可访问且可监听的端口；每次尝试：${attempts.join('；')}`)
}

/** 只实现 `listen` 的最小替身：用来把「端口耗尽」这条路径跑成确定性用例。 */
function alwaysBusyApp(code: string): FastifyInstance {
  return {
    listen: async () => {
      throw Object.assign(new Error(`listen ${code}`), { code })
    },
  } as unknown as FastifyInstance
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

  servers.push({ close: () => app.close() })

  return await listenFetchable(app)
}

async function startServerWithStore(store: MemoryRunStore, createTask?: Parameters<typeof createHttpServer>[0]['createTask']): Promise<string> {
  const app = createHttpServer({
    hub: new RunHub({ store }),
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60000,
    logger: false,
    createTask: createTask ?? (() => async () => {}),
  })
  servers.push({ close: () => app.close() })
  return await listenFetchable(app)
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
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('POST /runs', () => {
  it('accepts input and returns a runId', async () => {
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

  it('a missing identity header returns 401', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: '你好' }),
    })

    expect(response.status).toBe(401)
  })

  it('a missing Bearer credential returns 401', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lodestar-user': 'v1;id=u1;u=alice' },
      body: JSON.stringify({ input: '你好' }),
    })

    expect(response.status).toBe(401)
  })

  it('rejects empty input', async () => {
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
  it('returns only the caller runs and supports status filtering', async () => {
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

  it('rejects an illegal status and limit', async () => {
    const base = await startServer()

    expect((await fetch(`${base}/runs?status=Nope`, { headers: alice })).status).toBe(400)
    expect((await fetch(`${base}/runs?limit=0`, { headers: alice })).status).toBe(400)
  })
})

describe('GET /runs/:id', () => {
  it('returns the owner run with its tool invocation summaries', async () => {
    const base = await startServer()
    const runId = await createRun(base, alice)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const response = await fetch(`${base}/runs/${runId}`, { headers: alice })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { run: { id: string; status: string; ownerId: string }; invocations: unknown[] }
    expect(body.run).toMatchObject({ id: runId, status: 'Completed', ownerId: 'u1' })
    expect(body.invocations).toEqual([])
  })

  it('another user reading the run gets 404', async () => {
    const base = await startServer()
    const runId = await createRun(base, alice)

    const response = await fetch(`${base}/runs/${runId}`, { headers: bob })
    expect(response.status).toBe(404)
  })
})

describe('GET /runs/:id/events', () => {
  it('replays every event of a finished run', async () => {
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

  it('Last-Event-ID replays only the events after it', async () => {
    const base = await startServer()
    const runId = await createRun(base)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const events = await fetch(`${base}/runs/${runId}/events`, { headers: { ...alice, 'last-event-id': '1' } })
    const text = await events.text()
    expect(parseFrames(text).map((item) => item.type)).toEqual(['message.delta', 'run.end'])
  })

  it('another user cannot subscribe to the run', async () => {
    const base = await startServer()
    const runId = await createRun(base, alice)

    const response = await fetch(`${base}/runs/${runId}/events`, { headers: bob })
    expect(response.status).toBe(404)
  })

  it('an unknown run returns 404', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs/not-exist/events`, { headers: alice })
    expect(response.status).toBe(404)
  })

  it('a missing identity header returns 401', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs/not-exist/events`)
    expect(response.status).toBe(401)
  })
})

describe('submission-level idempotency', () => {
  it('the same idempotency-key returns the same runId', async () => {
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

  it('an over-long idempotency-key returns 400', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'x'.repeat(201), ...alice },
      body: JSON.stringify({ input: '查报警' }),
    })

    expect(response.status).toBe(400)
  })
})

describe('GET /runs/by-idempotency-key/:key', () => {
  /** 发一对 run.start / run.end 的任务：`waitForEvents` 与状态断言都要有事件可等。 */
  const emittingTask: Parameters<typeof createHttpServer>[0]['createTask'] = (runId) => async (_input, emit) => {
    const at = new Date().toISOString()
    emit({ v: 1, runId, type: 'run.start', at, payload: { conversationId: 'conv-1' } } as SseEnvelope)
    emit({ v: 1, runId, type: 'run.end', at, payload: { status: 'completed' } } as SseEnvelope)
  }

  /** 等到 run 收口。 */
  async function settled(base: string, runId: string): Promise<void> {
    await waitForEvents(base, runId, 2)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  /** 用同一个 store 建一条带键的 run，返回它的 runId。 */
  async function seed(base: string, key: string, headers = alice): Promise<string> {
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, ...headers },
      body: JSON.stringify({ input: '查报警' }),
    })
    return ((await response.json()) as { runId: string }).runId
  }

  it('looks up the runId and status by submission key', async () => {
    const store = new MemoryRunStore()
    const base = await startServerWithStore(store, emittingTask)
    const runId = await seed(base, 'probe-key')
    await settled(base, runId)

    const response = await fetch(`${base}/runs/by-idempotency-key/probe-key`, { headers: alice })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ runId, status: 'Completed' })
  })

  it('a miss returns 404 run_not_found', async () => {
    const base = await startServerWithStore(new MemoryRunStore())
    const response = await fetch(`${base}/runs/by-idempotency-key/nothing-here`, { headers: alice })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'run_not_found' })
  })

  it('another user run counts as a miss, so knowing the key reveals nothing', async () => {
    const base = await startServerWithStore(new MemoryRunStore())
    const runId = await seed(base, 'alice-only')

    const asAlice = await fetch(`${base}/runs/by-idempotency-key/alice-only`, { headers: alice })
    const asBob = await fetch(`${base}/runs/by-idempotency-key/alice-only`, { headers: bob })

    expect(asAlice.status).toBe(200)
    expect(((await asAlice.json()) as { runId: string }).runId).toBe(runId)
    // 同一个键、不同 actor：不是 403，而是和「没有这条记录」完全一样——连存在性都不泄漏。
    expect(asBob.status).toBe(404)
    await expect(asBob.json()).resolves.toEqual({ error: 'run_not_found' })
  })

  it('the endpoint blocks another user run even when the store returns it past the owner check', async () => {
    // 上面那条用例靠的是存储层的 `WHERE owner_id = ?`，所以它咬不住端点里的 owner 判据：
    // 把 `found.ownerId !== identity.actor.id` 删掉，那条用例仍然全绿（已实测）。
    // 这里让存储层故意越过 owner 返回 bob 的 run，检验端点自身的不变式。
    const store = new MemoryRunStore()
    const base = await startServerWithStore(store, emittingTask)
    const bobRun = await store.get(await seed(base, 'bob-key', bob))

    store.findByIdempotencyKey = async () => bobRun

    const response = await fetch(`${base}/runs/by-idempotency-key/bob-key`, { headers: alice })

    expect(bobRun?.ownerId).toBe('u2')
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'run_not_found' })
  })

  it('read-only: a lookup changes no status and writes no event', async () => {
    const store = new MemoryRunStore()
    const base = await startServerWithStore(store, emittingTask)
    const runId = await seed(base, 'read-only-key')
    await settled(base, runId)

    const before = await store.get(runId)
    const eventsBefore = (await store.events(runId, 0)).length
    const invocationsBefore = (await store.toolInvocations(runId)).length

    await fetch(`${base}/runs/by-idempotency-key/read-only-key`, { headers: alice })

    expect(await store.get(runId)).toEqual(before)
    expect((await store.events(runId, 0)).length).toBe(eventsBefore)
    expect((await store.toolInvocations(runId)).length).toBe(invocationsBefore)
  })

  it('a key containing characters that need escaping is looked up verbatim', async () => {
    const base = await startServerWithStore(new MemoryRunStore())
    const runId = await seed(base, 'a/b c')

    const response = await fetch(`${base}/runs/by-idempotency-key/${encodeURIComponent('a/b c')}`, { headers: alice })

    expect(response.status).toBe(200)
    expect(((await response.json()) as { runId: string }).runId).toBe(runId)
  })
})

describe('event history and audit queries', () => {
  it('event history supports incremental paging', async () => {
    const base = await startServer()
    const runId = await createRun(base)
    await waitForEvents(base, runId, 3)

    const first = (await (await fetch(`${base}/runs/${runId}/events/history?limit=2`, { headers: alice })).json()) as {
      items: Array<{ seq: number } & Record<string, unknown>>
      nextAfter: number | null
      status: string
    }
    expect(first.items.map((item) => item.seq)).toEqual([1, 2])
    expect(first.nextAfter).toBe(2)

    const second = (await (await fetch(`${base}/runs/${runId}/events/history?after=2&limit=2`, { headers: alice })).json()) as {
      items: Array<{ seq: number }>
      nextAfter: number | null
    }
    expect(second.items.map((item) => item.seq)).toEqual([3])
    expect(second.nextAfter).toBeNull()
    // 历史记录与 SSE 帧形状不同：没有协议版本 v（见 client 的 RunEventItem）。
    expect(Object.keys(first.items[0] ?? {}).sort()).toEqual(['at', 'payload', 'runId', 'seq', 'type'])
    expect((first.items[0] as { v?: unknown }).v).toBeUndefined()
    expect(first.status).toBe('Completed')
  })

  it('a live run history does not lag the SSE events already sent and reports the authoritative status', async () => {
    class BlockedWriteStore extends MemoryRunStore {
      #release: (() => void) | undefined
      readonly gate = new Promise<void>((resolve) => {
        this.#release = resolve
      })

      release(): void {
        this.#release?.()
      }

      override async appendEvent(event: RunEventRecord): Promise<void> {
        await this.gate
        return super.appendEvent(event)
      }
    }

    const store = new BlockedWriteStore()
    const app = createHttpServer({
      hub: new RunHub({ store }),
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60000,
      logger: false,
      createTask: (runId) => async (_input, emit, signal) => {
        const at = new Date().toISOString()
        emit({ v: 1, runId, seq: 1, at, type: 'run.start', payload: { conversationId: runId } })
        emit({ v: 1, runId, seq: 2, at, type: 'message.delta', payload: { text: '你好' } })
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    })
    servers.push({ close: () => app.close() })
    const base = await listenFetchable(app)

    const runId = await createRun(base)

    // 落库被闸门挡住：库里的 run_events 还是空的，但 SSE 已经发出了两条。
    const page = (await (await fetch(`${base}/runs/${runId}/events/history?limit=100`, { headers: alice })).json()) as {
      items: Array<Record<string, unknown> & { seq: number }>
      nextAfter: number | null
      status: string
    }
    expect(await store.events(runId)).toEqual([])
    expect(page.items.map((item) => item.seq)).toEqual([1, 2])
    expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(['at', 'payload', 'runId', 'seq', 'type'])
    expect(page.nextAfter).toBeNull()
    expect(page.status).toBe('Running')

    // after 超过缓冲区最大 seq：空页 + nextAfter null + 非终态 status，不是 404。
    const beyond = (await (await fetch(`${base}/runs/${runId}/events/history?after=99`, { headers: alice })).json()) as {
      items: unknown[]
      nextAfter: number | null
      status: string
    }
    expect(beyond).toMatchObject({ items: [], nextAfter: null, status: 'Running' })

    store.release()
    expect((await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers: alice })).status).toBe(202)
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      const detail = (await (await fetch(`${base}/runs/${runId}`, { headers: alice })).json()) as { run: { status: string } }
      if (detail.run.status === 'Cancelled') break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })

  it('a run outside this process is served from the store with the same shape as the in-memory path', async () => {
    const store = new MemoryRunStore()
    await store.create({
      id: 'run-1',
      taskId: 'run-1',
      ownerId: 'u1',
      ownerName: 'alice',
      status: 'Completed',
      input: '查报警',
      createdAt: '2026-11-30T00:00:00.000Z',
      endedAt: '2026-11-30T00:00:03.000Z',
    })
    for (const [seq, type] of [
      [1, 'run.start'],
      [2, 'message.delta'],
      [3, 'run.end'],
    ] as const) {
      await store.appendEvent({ runId: 'run-1', seq, type, at: '2026-11-30T00:00:00.000Z', payload: {} })
    }

    const app = createHttpServer({
      hub: new RunHub({ store }),
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60000,
      logger: false,
      createTask: () => async () => {},
    })
    servers.push({ close: () => app.close() })
    const base = await listenFetchable(app)

    const page = (await (await fetch(`${base}/runs/run-1/events/history?limit=100`, { headers: alice })).json()) as {
      items: Array<Record<string, unknown> & { seq: number }>
      nextAfter: number | null
      status: string
    }
    expect(page.items.map((item) => item.seq)).toEqual([1, 2, 3])
    expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(['at', 'payload', 'runId', 'seq', 'type'])
    expect(page.nextAfter).toBeNull()
    expect(page.status).toBe('Completed')
  })

  it('audit queries filter by tool and result and return the total', async () => {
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

  it('audit paging returns total and items from one snapshot, since two queries would be torn by concurrent inserts', async () => {
    class InterleavingStore extends MemoryRunStore {
      /** 模拟「查 items 与查 count 之间别人插了一条」——只有在分两次查时才会被触发。 */
      override async countInvocations(runId: string, filter: Parameters<MemoryRunStore['countInvocations']>[1]): Promise<number> {
        await this.appendToolInvocation({
          id: 'late',
          runId,
          stepIndex: 9,
          tool: 'alarm.search',
          argsHash: 'h',
          ok: true,
          elapsedMs: 1,
          createdAt: '2026-11-30T00:00:09.000Z',
        })
        return super.countInvocations(runId, filter)
      }
    }

    const store = new InterleavingStore()
    await store.create({
      id: 'run-1',
      taskId: 'run-1',
      ownerId: 'u1',
      ownerName: 'alice',
      status: 'Completed',
      input: '查报警',
      createdAt: '2026-11-30T00:00:00.000Z',
    })
    for (const [id, createdAt] of [
      ['a', '2026-11-30T00:00:01.000Z'],
      ['b', '2026-11-30T00:00:02.000Z'],
    ] as const) {
      await store.appendToolInvocation({ id, runId: 'run-1', stepIndex: 1, tool: 'alarm.search', argsHash: 'h', ok: true, elapsedMs: 1, createdAt })
    }

    const app = createHttpServer({
      hub: new RunHub({ store }),
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60000,
      logger: false,
      createTask: () => async () => {},
    })
    servers.push({ close: () => app.close() })
    const base = await listenFetchable(app)

    const page = (await (await fetch(`${base}/runs/run-1/invocations?limit=10`, { headers: alice })).json()) as {
      items: Array<{ id: string }>
      total: number
    }
    expect(page.items.map((item) => item.id)).toEqual(['a', 'b'])
    expect(page.total).toBe(page.items.length)
  })
})

describe('createHttpServer logger', () => {
  it('accepts a pino instance as the logger', async () => {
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

describe('cancelling a run', () => {
  it('the owner gets 202 and the run settles as Cancelled while another user gets 404', async () => {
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

    servers.push({ close: () => app.close() })
    const base = await listenFetchable(app)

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

describe('read semantics after archiving', () => {
  async function seedArchivedRun(): Promise<string> {
    const store = new MemoryRunStore()
    await store.create({
      id: 'run-old',
      taskId: 'run-old',
      ownerId: 'u1',
      ownerName: 'alice',
      status: 'Completed',
      input: '查报警',
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    await store.create({
      id: 'run-new',
      taskId: 'run-new',
      ownerId: 'u1',
      ownerName: 'alice',
      status: 'Completed',
      input: '查报警',
      createdAt: '2026-12-01T00:00:00.000Z',
    })
    await store.appendEvent({ runId: 'run-old', seq: 1, type: 'run.start', at: '2026-01-01T00:00:00.000Z', payload: {} })
    await store.appendToolInvocation({
      id: 'inv-old',
      runId: 'run-old',
      stepIndex: 1,
      tool: 'alarm.search',
      argsHash: 'h',
      ok: true,
      elapsedMs: 1,
      createdAt: '2026-01-01T00:00:01.000Z',
    })
    expect(await store.prune('2026-06-01T00:00:00.000Z')).toEqual({ archivedRuns: 1, deletedEvents: 1 })

    return startServerWithStore(store)
  }

  it('the list hides archived runs unless includeArchived=true', async () => {
    const base = await seedArchivedRun()

    const hidden = (await (await fetch(`${base}/runs?limit=10`, { headers: alice })).json()) as { items: Array<{ id: string }> }
    expect(hidden.items.map((item) => item.id)).toEqual(['run-new'])

    const shown = (await (await fetch(`${base}/runs?limit=10&includeArchived=true`, { headers: alice })).json()) as {
      items: Array<{ id: string }>
    }
    expect(shown.items.map((item) => item.id).sort()).toEqual(['run-new', 'run-old'])

    expect((await fetch(`${base}/runs?includeArchived=maybe`, { headers: alice })).status).toBe(400)
  })

  it('the detail stays 200 and reports archived, the event endpoints return 404 run_archived, and the audit stays readable', async () => {
    const base = await seedArchivedRun()

    const detail = await fetch(`${base}/runs/run-old`, { headers: alice })
    expect(detail.status).toBe(200)
    const body = (await detail.json()) as { archived: boolean; run: { id: string }; invocations: Array<{ id: string }> }
    expect(body.archived).toBe(true)
    expect(body.run.id).toBe('run-old')
    expect(body.invocations.map((item) => item.id)).toEqual(['inv-old'])

    const live = (await (await fetch(`${base}/runs/run-new`, { headers: alice })).json()) as { archived: boolean }
    expect(live.archived).toBe(false)

    const history = await fetch(`${base}/runs/run-old/events/history`, { headers: alice })
    expect(history.status).toBe(404)
    expect(await history.json()).toEqual({ error: 'run_archived' })

    const stream = await fetch(`${base}/runs/run-old/events`, { headers: alice })
    expect(stream.status).toBe(404)
    expect(await stream.json()).toEqual({ error: 'run_archived' })

    // 与「run 不存在」区分开
    const missing = await fetch(`${base}/runs/nope/events/history`, { headers: alice })
    expect(await missing.json()).toEqual({ error: 'run_not_found' })

    const audit = await fetch(`${base}/runs/run-old/invocations?limit=10`, { headers: alice })
    expect(audit.status).toBe(200)
    expect(((await audit.json()) as { total: number }).total).toBe(1)
  })
})

describe('the permissions header is required', () => {
  it('a missing permissions header returns 401 missing_permissions instead of zero permissions', async () => {
    const base = await startServer()
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice' },
      body: JSON.stringify({ input: '你好' }),
    })

    expect(response.status).toBe(401)
    expect(((await response.json()) as { error: string }).error).toBe('missing_permissions')
  })
})

describe('tolerant reads of audit payloads', () => {
  it('malformed JSON in the store still leaves /runs/:id and /runs/:runId/invocations at 200', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-http-'))
    tempDirs.push(dir)
    const store = new SqliteRunStore(join(dir, 'runs.db'))
    try {
      await store.create({
        id: 'run-bad',
        taskId: 'run-bad',
        ownerId: 'u1',
        ownerName: 'alice',
        status: 'Completed',
        input: '查报警',
        createdAt: '2026-11-30T00:00:00.000Z',
      })
      await store.appendToolInvocation({
        id: 'audit-bad',
        runId: 'run-bad',
        stepIndex: 1,
        tool: 'alarm.query',
        argsHash: 'abcd',
        ok: true,
        elapsedMs: 1,
        createdAt: '2026-11-30T00:00:01.000Z',
        inputPayload: { value: { ok: 1 }, truncated: false },
      })

      // 手工制造脏数据：一行坏 JSON、一行空串
      const raw = new DatabaseSync(join(dir, 'runs.db'))
      raw.exec("UPDATE tool_invocations SET input_payload = '{bad', output_payload = 'not json' WHERE id = 'audit-bad'")
      raw.close()

      const app = createHttpServer({
        hub: new RunHub({ store }),
        identity: createHeaderIdentityResolver(),
        heartbeatMs: 60000,
        logger: false,
        createTask: () => async () => {},
      })
      servers.push({ close: () => app.close() })
      const base = await listenFetchable(app)

      const detail = await fetch(`${base}/runs/run-bad`, { headers: alice })
      expect(detail.status).toBe(200)
      const detailBody = (await detail.json()) as { invocations: Array<{ inputPayload?: unknown; outputPayload?: unknown }> }
      expect(detailBody.invocations).toHaveLength(1)
      expect(detailBody.invocations[0]?.inputPayload).toBeUndefined()
      expect(detailBody.invocations[0]?.outputPayload).toBeUndefined()

      const page = await fetch(`${base}/runs/run-bad/invocations`, { headers: alice })
      expect(page.status).toBe(200)
      const pageBody = (await page.json()) as { total: number; items: Array<{ inputPayload?: unknown }> }
      expect(pageBody.total).toBe(1)
      expect(pageBody.items[0]?.inputPayload).toBeUndefined()
    } finally {
      store.close()
    }
  })
})
describe('failure diagnostics of the port probe', () => {
  it('when the port stays busy the error lists every attempted port with its reason', async () => {
    const error = await listenFetchable(alwaysBusyApp('EADDRINUSE')).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('连续 5 次都没拿到 fetch 可访问且可监听的端口')
    // 每次尝试都留一条记录（无论命中禁用表还是撞上占用），5 次就是 5 条
    expect(message.match(/#\d+\s/g) ?? []).toHaveLength(5)
    expect(message).toMatch(/#\d+ \d+ /)
  })

  it('a listen error unrelated to the port is thrown at once with the original error as its cause', async () => {
    const error = await listenFetchable(alwaysBusyApp('EACCES')).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('监听端口失败，且不是端口占用')
    expect((error as Error).message).toContain('EACCES')
    expect((error as Error).cause).toBeInstanceOf(Error)
  })
})
