import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import pino from 'pino'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { resolveTerminalOutcome } from '../src/run/terminal.js'
import { MemoryRunStore, SqliteRunStore, type RunEventRecord, type RunStore } from '../src/store/index.js'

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

/**
 * 一个「真的会停在确认上」的服务：hub 装配了最小 wiring（铸牌只回一个桩串），
 * 任务发出 `run.start` 之后就 `beginConfirmation` 并等裁决——不经模型、不联网、不靠时序。
 *
 * 这条路径存在，是为了让 HTTP 层能拿到一条**有真实确认 id 且仍在等待**的记录：
 * 只有这种记录，才能把「别人裁决」与「记录不存在」区分开。
 *
 * 它**不覆盖**什么（要测这些请去 `confirmation.test.ts`）：
 * - 真令牌与验签（`signConfirmation`/`verifyConfirmation`）：这里 `mint` 是常量桩；
 * - `confirmationArgsDigest` 的规范化（`argsHash: 'args-hash-1'` 是编造值，桩 `mint` 忽略参数）；
 * - 生产 ttl 与过期（这里走 hub 默认 120 秒，没有加速）。
 * 特别注意：常量 `mint` 意味着「两张卡的令牌不同」这类断言在这里会**假绿**。
 */
/**
 * 第一次 `create` 慢 25ms 的 store：用来把「撞唯一键 → 回读」那条分支从概率变成必然。
 * 见 `并发提交同一个键 > reads back the winner …`。
 */
class RacingStore extends MemoryRunStore {
  #delayed = false

  override async create(run: Parameters<MemoryRunStore['create']>[0]): Promise<void> {
    if (!this.#delayed) {
      this.#delayed = true
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return super.create(run)
  }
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

/**
 * run 级路由一张表：路径、要带的东西、以及「不是自己的 run」时该端点自己给出的错误码。
 *
 * 除 confirmations 之外的五条走 `requireOwnedRun`，别人的 run 一律 404 `run_not_found`。
 *
 * 两行特殊，各有理由（`apps/server/src/http/guard.ts` 头部注释列了全部五处判据）：
 * - `cancel` 经 `hub.cancel` 判归属，判完立刻要用 hub 内存里的 controller 去中止（判据与动作同处）；
 * - `confirmations` 按**确认记录**判归属（先按 id 查记录再比 owner），所以错误码是
 *   `confirmation_not_found`——同样是 404，但属于那张记录，不属于 run。
 *   这一行的 `confirmationId` 是编造的，只能撞「记录不存在」，**测不到归属**；
 *   归属由下面 `确认裁决的归属判据` 那条用例用「真的在等」的记录来钉。
 *
 * `events`（SSE）行有两道闸：`requireOwnedRun` 与 `hub.subscribe` 内部各自都会回 404。
 * 删任何一处，另一处顶上，所以**这一行不能用来证明 guard 存在**——只有两处同时缺失才会红。
 * 这是已知的、写下来的性质：保留双闸（404 在 hijack 之前比已升级的流好处理），
 * 但不要拿这一行的绿去推断「SSE 路由的守卫是必要的」。
 */
const runRoutes: ReadonlyArray<readonly [string, (runId: string) => string, () => RequestInit, string]> = [
  ['cancel', (runId) => `${runId}/cancel`, () => ({ method: 'POST' }), 'run_not_found'],
  ['detail', (runId) => runId, () => ({}), 'run_not_found'],
  ['events', (runId) => `${runId}/events`, () => ({}), 'run_not_found'],
  ['history', (runId) => `${runId}/events/history`, () => ({}), 'run_not_found'],
  ['invocations', (runId) => `${runId}/invocations`, () => ({}), 'run_not_found'],
]

describe('run 级路由的归属判据', () => {
  it('answers 404 for every run-level route when the run belongs to someone else', async () => {
    const base = await startServer()
    const runId = await createRun(base)

    // 循环体内只收集：断言写在循环外面，一行坏掉会打出整张表。
    // 断言写在循环里时，第一行失败就中止，后面的行从未被执行过——那是「表很绿」而不是「表没有洞」。
    const observed: Array<{ route: string; status: number; error: string | undefined }> = []
    for (const [route, path, init] of runRoutes) {
      const response = await fetch(`${base}/runs/${path(runId)}`, {
        ...init(),
        headers: { ...(init().headers as Record<string, string> | undefined), ...bob },
      })
      const body = (await response.json()) as { error?: string }
      observed.push({ route, status: response.status, error: body.error })
    }

    expect(observed).toEqual(runRoutes.map(([route, , , foreignError]) => ({ route, status: 404, error: foreignError })))
  })

  it('still serves every run-level route to the run owner', async () => {
    const base = await startServer()
    const runId = await createRun(base)

    const statuses: Record<string, number> = {}
    for (const [route, path, init] of runRoutes) {
      const response = await fetch(`${base}/runs/${path(runId)}`, {
        ...init(),
        headers: { ...(init().headers as Record<string, string> | undefined), ...alice },
      })
      await response.body?.cancel()
      statuses[route] = response.status
    }

    // 按路由名键控，不用下标：表的顺序变了也不该让断言跟着错位。
    // cancel 可能是 202（还在跑）或 409（已经结束）——两者都说明它穿过了归属闸门。
    const normalized = Object.fromEntries(Object.entries(statuses).map(([route, status]) => [route, status === 202 || status === 409 ? 'accepted' : status]))
    expect(normalized).toEqual({
      cancel: 'accepted',
      detail: 200,
      events: 200,
      history: 200,
      invocations: 200,
    })
  })
})

describe('事件历史的越权读取', () => {
  it('lets only the owner read a run event history', async () => {
    const base = await startServer()
    const runId = await createRun(base)
    await waitForEvents(base, runId, 3)

    const foreign = await fetch(`${base}/runs/${runId}/events/history`, { headers: bob })
    const foreignBody = (await foreign.json()) as { error?: string }
    const own = await fetch(`${base}/runs/${runId}/events/history`, { headers: alice })
    const ownBody = (await own.json()) as { items: unknown[] }

    // 一条断言同时钉住两侧：别人的 run 拿不到，自己的 run 拿得到且非空。
    expect({ foreign: { status: foreign.status, error: foreignBody.error }, own: { status: own.status, items: ownBody.items.length > 0 } }).toEqual({
      foreign: { status: 404, error: 'run_not_found' },
      own: { status: 200, items: true },
    })
  })
})

describe('审批端点的三段守卫', () => {
  /**
   * 一个「会话里已经有一条待批调用」的服务：会话与条目手造，工具不会真的执行
   * （这一层测的是路由与守卫，执行链路由 `s6b-approval-decide.test.ts` 覆盖）。
   *
   * 造好之后，`approve` 会建出一轮、跑一条空任务并收口——所以「再拍一次板」走的是
   * 真正的 `already_decided` 分支，而不是一句桩返回。
   */
  async function startServerWithPendingApproval(): Promise<{ base: string; store: MemoryRunStore; conversationId: string; itemId: string }> {
    const store = new MemoryRunStore()
    const base = await startServerWithStore(store, (runId) => async (_input, emit) => {
      const at = new Date().toISOString()
      emit({ v: 1, runId, at, seq: 1, type: 'run.start', payload: { actor: { id: 'u1', name: 'alice' } } } as SseEnvelope)
      emit({ v: 1, runId, at, seq: 2, type: 'run.end', payload: { status: 'completed' } } as SseEnvelope)
    })

    const conversationId = 'conv-approval'
    await store.createConversationWithSystem(
      { id: conversationId, actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' },
      { conversationId, runId: null, type: 'system', payload: { content: '你是航标' } }
    )
    const item = await store.requestApproval({
      conversationId,
      runId: 'run-earlier',
      callId: 'call-pending',
      payload: { name: 'alarm.close', arguments: '{"items":[]}' },
      expiresAt: Date.now() + 120_000,
    })
    return { base, store, conversationId, itemId: item.id }
  }

  const decide = async (base: string, conversationId: string, itemId: string, decision: unknown, headers: Record<string, string> = alice) => {
    const response = await fetch(`${base}/conversations/${conversationId}/items/${itemId}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ decision }),
    })
    return { status: response.status, body: (await response.json()) as { error?: string; runId?: string } }
  }

  it('a foreign actor gets 404 approval_not_found and the item stays pending', async () => {
    const { base, store, conversationId, itemId } = await startServerWithPendingApproval()

    // bob 用自己的会话 + alice 的条目 id：条目不在他的会话里，所以是「找不到」而不是「不许」。
    await store.createConversationWithSystem(
      { id: 'conv-bob', actorId: 'u2', createdAt: '2026-12-01T00:00:00.000Z' },
      { conversationId: 'conv-bob', runId: null, type: 'system', payload: { content: '你是航标' } }
    )
    const foreign = await decide(base, 'conv-bob', itemId, 'approve', bob)
    const stillPending = (await store.itemById(conversationId, itemId))?.approval_status

    expect({ foreign, stillPending }).toEqual({ foreign: { status: 404, body: { error: 'approval_not_found' } }, stillPending: 'pending' })
  })

  it('an unknown item id is the same 404, not a 500', async () => {
    const { base } = await startServerWithPendingApproval()
    const missing = await decide(base, 'conv-approval', 'fc-does-not-exist', 'approve')
    expect(missing).toEqual({ status: 404, body: { error: 'approval_not_found' } })
  })

  it('a decision word outside approve/reject is 400 invalid_decision and moves nothing', async () => {
    const { base, store, conversationId, itemId } = await startServerWithPendingApproval()

    const words = ['confirm', 'reject ', 'APPROVE', '', null]
    const observed: Array<{ word: unknown; status: number; error: string | undefined }> = []
    for (const word of words) {
      const response = await decide(base, conversationId, itemId, word)
      observed.push({ word, status: response.status, error: response.body.error })
    }
    const stillPending = (await store.itemById(conversationId, itemId))?.approval_status

    expect({ observed, stillPending }).toEqual({
      // 旧词 `confirm` 也不算了：这套语汇只有一个入口。
      observed: words.map((word) => ({ word, status: 400, error: 'invalid_decision' })),
      stillPending: 'pending',
    })
  })

  it('the second decision is 409 approval_already_decided, and only one round exists', async () => {
    const { base, store, conversationId, itemId } = await startServerWithPendingApproval()

    const first = await decide(base, conversationId, itemId, 'approve')
    const second = await decide(base, conversationId, itemId, 'approve')

    // 等那一轮收口，再看「这条条目触发过几轮」。
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const runs = await store.list({})
      if (runs.every((run) => run.status === 'Completed' || run.status === 'Failed' || run.status === 'Cancelled')) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const triggered = (await store.list({})).filter((run) => run.triggerItemId === itemId)

    expect({ first: first.status, runId: typeof first.body.runId, second, triggered: triggered.length }).toEqual({
      first: 202,
      runId: 'string',
      second: { status: 409, body: { error: 'approval_already_decided' } },
      triggered: 1,
    })
  })
})

describe('并发提交同一个键', () => {
  it('answers the same run to two concurrent submissions with the same key', async () => {
    const base = await startServer()
    const submit = async (): Promise<{ status: number; body: { runId: string; replayed?: boolean } }> => {
      const response = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'concurrent-key', ...alice },
        body: JSON.stringify({ input: '你好' }),
      })
      return { status: response.status, body: (await response.json()) as { runId: string; replayed?: boolean } }
    }

    // 两个请求同时到：一个建、一个撞唯一键后回读。撞键那条走的就是 `routes-runs.ts` 的并发回读分支。
    const [first, second] = await Promise.all([submit(), submit()])

    expect({
      statuses: [first.status, second.status],
      sameRun: first.body.runId === second.body.runId,
      replayed: [first.body, second.body].filter((body) => body.replayed === true).length >= 1,
    }).toEqual({ statuses: [202, 202], sameRun: true, replayed: true })
  })

  it('reads back the winner when the loser of the race hits the unique key', async () => {
    // 真并发不一定稳定落在「撞键」那条分支上（两个请求的顺序取决于事件循环）。
    // 这个 store 把**第一次** create 推迟 25ms：两个请求的「按键查重」都会先放行，
    // 先放行的那条被推迟、后到的先建成功，被推迟的那条回来时必然撞唯一键 —— 分支就确定了。
    const store = new RacingStore()
    const base = await startServerWithStore(store, () => async () => {})
    const submit = async (): Promise<{ status: number; body: { runId: string; replayed?: boolean } }> => {
      const response = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'raced-key', ...alice },
        body: JSON.stringify({ input: '你好' }),
      })
      return { status: response.status, body: (await response.json()) as { runId: string; replayed?: boolean } }
    }

    const [first, second] = await Promise.all([submit(), submit()])
    const runs = await store.list({ ownerId: 'u1' })

    expect({
      statuses: [first.status, second.status],
      sameRun: first.body.runId === second.body.runId,
      replayed: [first.body, second.body].filter((body) => body.replayed === true).length,
      stored: runs.length,
    }).toEqual({ statuses: [202, 202], sameRun: true, replayed: 1, stored: 1 })
  })
})
describe('身份闸门的四种失败', () => {
  const missing: ReadonlyArray<readonly [string, Record<string, string>, string]> = [
    ['missing_identity', { authorization: 'Bearer alice-token', 'x-lodestar-permissions': 'alarm:read' }, 'missing_identity'],
    ['missing_credential', { 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' }, 'missing_credential'],
    ['missing_permissions', { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice' }, 'missing_permissions'],
    // 非法身份走的是「凭证超长」那条：`fetch` 发不出重复请求头，数组头那条分支只能单测。
    [
      'invalid_identity',
      { authorization: `Bearer ${'x'.repeat(8192)}`, 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' },
      'invalid_identity',
    ],
  ]
  // 每个调了 `requireIdentity` 的端点都来一遍。少一个，那一处的 `if (!identity) return`
  // 就能整行删掉而不红（此后缺头会走 `undefined.actor` → 500）。
  const targets: ReadonlyArray<readonly [string, (base: string, runId: string) => string, () => RequestInit]> = [
    [
      'POST /runs',
      (base) => `${base}/runs`,
      () => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: '你好' }) }),
    ],
    ['GET /runs', (base) => `${base}/runs`, () => ({})],
    ['GET /runs/:runId', (base, runId) => `${base}/runs/${runId}`, () => ({})],
    ['POST /runs/:runId/cancel', (base, runId) => `${base}/runs/${runId}/cancel`, () => ({ method: 'POST' })],
    [
      'POST /conversations/:conversationId/items/:itemId/approval',
      (base) => `${base}/conversations/c-missing/items/fc-missing/approval`,
      () => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) }),
    ],
    ['GET /runs/by-idempotency-key/:key', (base) => `${base}/runs/by-idempotency-key/some-key`, () => ({})],
    ['GET /runs/:runId/events/history', (base, runId) => `${base}/runs/${runId}/events/history`, () => ({})],
    ['GET /runs/:runId/invocations', (base, runId) => `${base}/runs/${runId}/invocations`, () => ({})],
    ['GET /runs/:runId/events', (base, runId) => `${base}/runs/${runId}/events`, () => ({})],
    ['GET /capabilities', (base) => `${base}/capabilities`, () => ({})],
  ]

  it('reports the same four codes on every route that requires identity', async () => {
    const base = await startServer()
    const runId = await createRun(base)

    // 同样只收集，断言在双循环之外：40 行一次打全。
    const observed: Array<{ target: string; status: number; code: string | undefined; hint: string | undefined }> = []
    for (const [target, url, init] of targets) {
      for (const [label, headers] of missing) {
        const response = await fetch(url(base, runId), {
          ...init(),
          headers: { ...(init().headers as Record<string, string> | undefined), ...headers },
        })
        const body = (await response.json()) as { error?: string }
        observed.push({
          target: `${target}/${label}`,
          status: response.status,
          code: body.error,
          hint: response.headers.get('www-authenticate') ?? undefined,
        })
      }
    }

    // 每个端点 × 四种缺失走的是同一个守卫：401、错误码、www-authenticate 一个都不能分叉。
    expect(observed).toEqual(
      targets.flatMap(([target]) => missing.map(([label, , code]) => ({ target: `${target}/${label}`, status: 401, code, hint: 'Lodestar' })))
    )
  })
})

describe('POST /runs 的 routes 声明', () => {
  /** 提交一条 run，返回 createTask 收到的第三参（没被调用时是哨兵值）。 */
  async function submit(body: unknown): Promise<{ status: number; error?: string; message?: string; options?: { routes?: readonly unknown[] } }> {
    const seen: Array<{ routes?: readonly unknown[] } | undefined> = []
    const base = await startServerWithStore(new MemoryRunStore(), (_runId, _identity, options) => {
      seen.push(options)
      return async () => {}
    })
    const response = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...alice },
      body: JSON.stringify(body),
    })
    const payload = (await response.json()) as { error?: string; message?: string }
    return { status: response.status, error: payload.error, message: payload.message, options: seen[0] }
  }

  it('hands the declared pages to the task it creates', async () => {
    const result = await submit({ input: '打开报警查询', routes: [{ path: '/alarm/allAlarm', title: '报警查询', query: ['state'] }] })

    expect(result.status).toBe(202)
    expect(result.options).toEqual({ routes: [{ path: '/alarm/allAlarm', title: '报警查询', query: ['state'] }] })
  })

  it('keeps an empty list as an empty whitelist, not as no declaration', async () => {
    const result = await submit({ input: '你好', routes: [] })

    expect(result.status).toBe(202)
    // 前端菜单异步加载完发现为空时正是这条路径：当成「没声明」就等于放开所有跳转。
    expect(result.options).toEqual({ routes: [] })
  })

  it('accepts the 174 pages a real menu produces', async () => {
    // 真机口径（2026-12-07）：router.getRoutes() 184 条，过滤后 174 条、序列化 11.2 KB。
    const routes = Array.from({ length: 174 }, (_, index) => ({ path: `/page/${index}`, title: `页面 ${index}` }))
    const result = await submit({ input: '你好', routes })

    expect(result.status).toBe(202)
    expect(result.options?.routes).toHaveLength(174)
  })

  it('accepts the most pages the guard allows', async () => {
    const routes = Array.from({ length: 512 }, (_, index) => ({ path: `/page/${index}` }))
    const result = await submit({ input: '你好', routes })

    expect(result.status).toBe(202)
    expect(result.options?.routes).toHaveLength(512)
  })

  it('refuses one page past the guard, and says how many came', async () => {
    const routes = Array.from({ length: 513 }, (_, index) => ({ path: `/page/${index}` }))
    const result = await submit({ input: '你好', routes })

    // 400 而不是 413：413 在浏览器与面板里是「负载过大」的通用语义，会被统一映射成网络错误，
    // 用户看不出是路由超限。码仍是 routes_too_large，调用方按 error 码分流。
    expect(result.status).toBe(400)
    expect(result.error).toBe('routes_too_large')
    expect(result.message).toContain('513')
    expect(result.message).toContain('512')
    expect(result.options).toBeUndefined()
  })

  it('refuses an over-long input with the same 400 the route list uses', async () => {
    const result = await submit({ input: 'x'.repeat(2001) })

    // 与 routes_too_large 同一口径：413 会被当成网络错误，用户看不出是输入超限。
    expect(result.status).toBe(400)
    expect(result.error).toBe('input_too_large')
    expect(result.message).toContain('2000')
    expect(result.options).toBeUndefined()
  })

  it('accepts an input of exactly the limit', async () => {
    const result = await submit({ input: 'x'.repeat(2000) })

    expect(result.status).toBe(202)
  })

  it('refuses a page whose path is not absolute', async () => {
    const result = await submit({ input: '你好', routes: [{ path: 'alarm/allAlarm' }] })

    expect(result.status).toBe(400)
    expect(result.error).toBe('invalid_routes')
  })

  it('refuses a routes value that is not a list', async () => {
    const result = await submit({ input: '你好', routes: 'x' })

    expect(result.status).toBe(400)
    expect(result.error).toBe('invalid_routes')
  })

  it('refuses a path that carries whitespace, a separator or a bracket', async () => {
    const seen: Array<{ status: number; error?: string }> = []
    for (const path of ['/alarm/ all', '/alarm/\u0085x', '/alarm/\u2028x', '/alarm/x（y）']) {
      const result = await submit({ input: '你好', routes: [{ path }] })
      seen.push({ status: result.status, error: result.error })
    }

    // 循环体内只收集、断言放在循环外：一行失败不该把后面的行藏起来。
    expect(seen).toEqual(Array.from({ length: 4 }, () => ({ status: 400, error: 'invalid_routes' })))
  })

  it('accepts a declaration larger than the old 16 KiB bound', async () => {
    // 100 条 × 8 个 10 字中文键：UTF-8 约 25 KB（超过旧的 16 KiB），条数远低于 512。
    // 这条钉住上限的**数值**：单靠「超限被拒」的用例，把上限改回 16 KiB 也照样绿。
    const routes = Array.from({ length: 100 }, (_, index) => ({
      path: `/page/${index}`,
      query: Array.from({ length: 8 }, () => '查'.repeat(10)),
    }))
    const bytes = Buffer.byteLength(JSON.stringify(routes), 'utf8')
    const result = await submit({ input: '你好', routes })

    expect(bytes).toBeGreaterThan(16_384)
    expect(bytes).toBeLessThan(65_536)
    expect(result.status).toBe(202)
  })

  it('measures the serialized size in UTF-8 bytes, not in UTF-16 code units', async () => {
    // 100 条 × 8 个 40 字的中文 query 键：UTF-16 长度约 32k（旧口径会放行），UTF-8 约 96k（超 64 KiB）。
    const routes = Array.from({ length: 100 }, (_, index) => ({
      path: `/page/${index}`,
      query: Array.from({ length: 8 }, () => '查'.repeat(40)),
    }))
    const codeUnits = JSON.stringify(routes).length
    const bytes = Buffer.byteLength(JSON.stringify(routes), 'utf8')
    const result = await submit({ input: '你好', routes })

    expect(routes.length).toBeLessThan(512)
    expect(codeUnits).toBeLessThan(65_536)
    expect(bytes).toBeGreaterThan(65_536)
    expect(result.status).toBe(400)
    expect(result.error).toBe('routes_too_large')
    expect(result.message).toContain(String(bytes))
  })
})

/**
 * 判据 4 的装配：短 TTL 的确认、任务侧与生产同源（`resolveTerminalOutcome` 决定 run.end）。
 *
 * 用 `app.inject` 而不是真端口：这条用例要的是一个真实的 HTTP 入口 + 真实的库，
 * 端口留给本文件其它用例；`inject` 走的是同一套路由与校验。
 */
function startExpiryServer(store: RunStore): { hub: RunHub; app: FastifyInstance } {
  const hub = new RunHub({
    store,
    confirmations: {
      // 判据要的是「到期即拒绝」，所以 TTL 压到 30ms：等待本身由真实定时器驱动。
      ttlMs: 30,
      mint: () => 'stub-confirmation-token',
      redactArgs: (args) => args,
    },
  })

  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: (runId, identity, options) => async (_input, emit, signal) => {
      let seq = 0
      const send = (type: SseEnvelope['type'], payload: unknown): void => {
        seq += 1
        emit({ v: 1, seq, runId, type, at: new Date().toISOString(), payload } as SseEnvelope)
      }

      send('run.start', {
        // 与生产同形：会话 id 只在真有会话的请求里出现，不拿 runId 顶替。
        ...(options?.conversationId === undefined ? {} : { conversationId: options.conversationId }),
        actor: { id: identity.actor.id, name: identity.actor.name },
      })
      const session = await hub.beginConfirmation({
        runId,
        stepIndex: 1,
        tool: 'alarm.close',
        riskLevel: 'R2',
        args: { items: [] },
        argsHash: 'args-hash-1',
        actorId: identity.actor.id,
      })
      if (session !== undefined) {
        send('confirmation.required', {
          confirmationId: session.confirmationId,
          stepIndex: session.stepIndex,
          tool: session.tool,
          riskLevel: session.riskLevel,
          argsRedacted: session.argsRedacted,
          summary: session.summary,
          expiresAt: session.expiresAt,
        })
        await session.wait
      }
      // 与生产同序：工具结果先落地（失败时带 `code`/`reason`，见 runtime 的 `translate.ts`），
      // 收口钩子在 tool.end 之后才 abort——它只认这个码。这张卡只会等到到期，
      // 所以答复必然是 `expired`，工具结果的码与原因也照生产的写法给全。
      send('tool.end', {
        toolCallId: 'call-1',
        toolName: 'alarm.close',
        ok: false,
        code: 'CONFIRMATION_EXPIRED',
        reason: 'CONFIRMATION_WAIT_EXPIRED',
      })

      const outcome = resolveTerminalOutcome({ aborted: signal.aborted, reason: signal.reason, attempted: 1, succeeded: 0 })
      if (outcome.error !== undefined) send('error', { code: outcome.error.code, message: outcome.error.message, retryable: false })
      send('run.end', outcome.reason === undefined ? { status: outcome.status } : { status: outcome.status, reason: outcome.reason })
    },
  })

  return { hub, app }
}

describe('an expired confirmation ends the run and unlocks the conversation', () => {
  const stores: Array<[string, () => Promise<{ store: RunStore; close: () => Promise<void> }>]> = [
    ['MemoryRunStore', async () => ({ store: new MemoryRunStore(), close: async () => {} })],
    [
      'SqliteRunStore',
      async () => {
        const dir = await mkdtemp(join(tmpdir(), 'lodestar-expiry-unlock-'))
        const store = new SqliteRunStore(join(dir, 'runs.db'))
        return {
          store,
          close: async () => {
            store.close()
            await rm(dir, { recursive: true, force: true })
          },
        }
      },
    ],
  ]

  describe.each(stores)('%s', (_name, make) => {
    it('the card expires, GET /runs/:id turns Cancelled, the store is free, and the same conversation accepts a new run', async () => {
      const { store, close } = await make()
      try {
        const { hub, app } = startExpiryServer(store)

        const created = await app.inject({ method: 'POST', url: '/conversations', headers: alice, payload: {} })
        expect(created.statusCode).toBe(201)
        const { conversationId } = created.json() as { conversationId: string }

        const submitted = await app.inject({ method: 'POST', url: '/runs', headers: alice, payload: { input: '关闭报警', conversationId } })
        expect(submitted.statusCode).toBe(202)
        const { runId } = submitted.json() as { runId: string }

        // 等 TTL 到期、等它收口：GET /runs/:id 是客户端的唯一判据，这里也只用它。
        const deadline = Date.now() + 3000
        let status = ''
        for (;;) {
          const response = await app.inject({ method: 'GET', url: `/runs/${runId}`, headers: alice })
          const body = response.json() as { run: { status: string; errorCode?: string } }
          status = body.run.status
          if (status === 'Cancelled') break
          if (Date.now() > deadline) throw new Error(`等待 run 收口超时：${status}`)
          await new Promise((resolve) => setTimeout(resolve, 10))
        }

        await hub.shutdown(2000)

        const saved = await store.get(runId)
        expect(saved?.status).toBe('Cancelled')
        // 到期不是故障：它没有 errorCode，客户端据此不要说「系统出错」。
        expect(saved?.errorCode).toBeUndefined()

        // 直接问库（绕过 HTTP 的 409 预检）：会话真的空闲，而不是「查询说空、索引说忙」。
        expect(await store.findActiveRunByConversation(conversationId)).toBeUndefined()

        // 完整 run_events：逐条 type/payload（时间戳不参与断言）。
        const events = await store.events(runId)
        // 条目通告也在同一条流里：这一轮的 user 条目先写、assistant 条目在收口时写，
        // 所以两端各有一帧 `item.appended`（载荷只有形状，没有正文）。
        expect(events.map((event) => event.type)).toEqual([
          'item.appended',
          'run.start',
          'confirmation.required',
          'confirmation.expired',
          'tool.end',
          'run.end',
          'item.appended',
        ])
        // eslint-disable-next-line no-console -- 判据 4 要求把完整 run_events 打印出来存档
        console.log(`[判据4 ${_name} run_events]`, JSON.stringify(events.map((event) => ({ type: event.type, payload: event.payload }))))

        const [, start, required, expired, toolEnd, end] = events
        expect(start.payload).toMatchObject({ conversationId, actor: { id: 'u1', name: 'alice' } })
        expect(required.payload).toMatchObject({ stepIndex: 1, tool: 'alarm.close', riskLevel: 'R2', argsRedacted: { items: [] } })
        expect(typeof (required.payload as { expiresAt?: unknown }).expiresAt).toBe('string')
        expect(expired.payload).toEqual({
          confirmationId: (required.payload as { confirmationId: string }).confirmationId,
          stepIndex: 1,
          tool: 'alarm.close',
        })
        expect(toolEnd.payload).toMatchObject({ ok: false })
        expect(end.payload).toEqual({ status: 'cancelled', reason: 'confirmation_expired' })

        const again = await app.inject({ method: 'POST', url: '/runs', headers: alice, payload: { input: '再来一次', conversationId } })
        expect(again.statusCode).toBe(202)

        await hub.shutdown(2000)
      } finally {
        await close()
      }
    })
  })
})
