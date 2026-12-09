import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import { TERMINAL_STATUSES, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createAgentRunner } from '../src/agent-runner.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import type { RequestIdentity } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * 多轮会话（mt-02）：**只存不注入**。
 *
 * 这个文件钉四件事：
 *   1. `POST /runs` 的 `conversationId`：非法 404、忙 409（并发的那个也一样）；
 *   2. 终态后历史里确实有两条消息（失败的一轮也有，带错误码）；
 *   3. 三个只读端点按 actor 限定，且不返回 routes；
 *   4. 历史存在但**绝不进 prompt**——systemPrompt 与输入逐字节相同。
 */
const servers: FastifyInstance[] = []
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

afterEach(async () => {
  for (const app of servers.splice(0)) await app.close()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Harness {
  readonly app: FastifyInstance
  readonly hub: RunHub
  readonly store: RunStore
}

/** 不起端口：这一组用例全是 JSON 请求，`inject` 比真端口确定得多（也不必绕 fetch 的禁用端口表）。 */
function serve(store: RunStore, createTask?: Parameters<typeof createHttpServer>[0]['createTask']): Harness {
  const hub = new RunHub({ store })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60000,
    logger: false,
    createTask: createTask ?? (() => async () => {}),
  })
  servers.push(app)
  return { app, hub, store }
}

async function call<T = Record<string, unknown>>(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  options: { payload?: Record<string, unknown>; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: T }> {
  const response = await app.inject({ method, url, payload: options.payload, headers: { ...alice, ...options.headers } })
  return { status: response.statusCode, body: response.json() as T }
}

const conversation = (id: string, actorId: string, createdAt = '2026-12-01T00:00:00.000Z'): ConversationRecord => ({ id, actorId, createdAt })

/** 直接把「上一轮还在跑」写进库：不靠时序，也不经过 hub（它只认自己内存里的 run）。 */
function seededRun(id: string, conversationId: string, status: TaskStatus = 'Running') {
  return {
    id,
    taskId: id,
    ownerId: 'u1',
    ownerName: 'alice',
    status,
    input: '上一轮的问题',
    createdAt: '2026-12-01T00:00:00.000Z',
    conversationId,
  }
}

/** 一个只说一句话就结束的任务：用来看历史里落下了什么。 */
function answerWith(text: string): Parameters<typeof createHttpServer>[0]['createTask'] {
  return (runId) => async (_input, emit) => {
    const at = new Date().toISOString()
    emit({ v: 1, runId, type: 'message.delta', at, payload: { text } } as SseEnvelope)
    emit({ v: 1, runId, type: 'run.end', at, payload: { status: 'completed' } } as SseEnvelope)
  }
}

describe('会话端点的可见范围', () => {
  it('GET /conversations lists only the caller owns and never leaks the page whitelist', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    await store.createConversation(conversation('conv-2', 'u2'))

    const mine = await call<{ items: ConversationRecord[] }>(app, 'GET', '/conversations')
    expect(mine.status).toBe(200)
    expect(mine.body.items.map((item) => item.id)).toEqual(['conv-1'])
    // routes 是每轮提交的运行期选项，不进会话：存下来会让会话绑死某个前端版本。
    expect(Object.keys(mine.body.items[0] ?? {})).not.toContain('routes')

    const theirs = await call<{ items: ConversationRecord[] }>(app, 'GET', '/conversations', { headers: bob })
    expect(theirs.body.items.map((item) => item.id)).toEqual(['conv-2'])
  })

  it('an unknown conversation and another actor’s conversation are the same 404', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    expect((await call(app, 'GET', '/conversations/conv-1')).status).toBe(200)
    expect(await call(app, 'GET', '/conversations/missing')).toMatchObject({ status: 404, body: { error: 'conversation_not_found' } })
    // 区分「不存在」与「不是你的」就等于告诉调用方这个 id 存在，一律同一个码。
    expect(await call(app, 'GET', '/conversations/conv-1', { headers: bob })).toMatchObject({
      status: 404,
      body: { error: 'conversation_not_found' },
    })
  })

  it('GET /conversations/:id/messages pages by afterSeq and validates its query', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    await store.appendMessages(
      'conv-1',
      [1, 2, 3].map((index) => ({ role: 'user' as const, content: `第 ${index} 句`, createdAt: `2026-12-01T00:00:0${index}.000Z` }))
    )

    const page = await call<{ items: Array<{ seq: number }> }>(app, 'GET', '/conversations/conv-1/messages?afterSeq=1&limit=1')
    expect(page.status).toBe(200)
    expect(page.body.items.map((item) => item.seq)).toEqual([2])

    expect(await call(app, 'GET', '/conversations/conv-1/messages?afterSeq=-1')).toMatchObject({ status: 400, body: { error: 'invalid_after_seq' } })
    expect(await call(app, 'GET', '/conversations/conv-1/messages?limit=0')).toMatchObject({ status: 400, body: { error: 'invalid_limit' } })
    expect((await call(app, 'GET', '/conversations/conv-1/messages', { headers: bob })).status).toBe(404)
  })
})

describe('POST /conversations', () => {
  it('creates a conversation with a server-generated title, visible to its creator and to nobody else', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)

    const created = await call<{ conversationId: string; title: string; createdAt: string }>(app, 'POST', '/conversations')
    // 新建资源用 201：客户端据此区分「这次真的建了一行」与「回读到一个已有会话」。
    expect(created.status).toBe(201)
    expect(created.body.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(created.body.title.startsWith('新会话 ')).toBe(true)
    expect(Number.isNaN(Date.parse(created.body.createdAt))).toBe(false)

    const mine = await call<{ items: ConversationRecord[] }>(app, 'GET', '/conversations')
    expect(mine.body.items.map((item) => item.id)).toEqual([created.body.conversationId])
    expect(mine.body.items[0]?.title).toBe(created.body.title)

    const theirs = await call<{ items: ConversationRecord[] }>(app, 'GET', '/conversations', { headers: bob })
    expect(theirs.body.items).toEqual([])
  })

  it('takes ownership from the identity, never from actor fields in the body', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)

    // body 里显式塞了别人的归属字段：这些字段没有读取点，会话仍归请求者（alice / u1）。
    const created = await call<{ conversationId: string; title: string }>(app, 'POST', '/conversations', {
      payload: { title: 'A 区报警复盘', actorId: 'u2', actor_id: 'u2', ownerId: 'u2' },
    })
    expect(created.status).toBe(201)
    expect(created.body.title).toBe('A 区报警复盘')
    expect((await store.getConversation(created.body.conversationId))?.actorId).toBe('u1')

    const theirs = await call<{ items: ConversationRecord[] }>(app, 'GET', '/conversations', { headers: bob })
    expect(theirs.body.items).toEqual([])
  })

  it('rejects an empty, blank, over-long or non-string title with 400 invalid_title', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)

    for (const title of ['', '   ', 'x'.repeat(101), 42, { text: '标题' }, ['标题']]) {
      expect(await call(app, 'POST', '/conversations', { payload: { title } })).toMatchObject({
        status: 400,
        body: { error: 'invalid_title' },
      })
    }
    // 被拒的请求没有留下任何会话行：校验发生在建行之前。
    expect(await store.listConversations()).toEqual([])

    // 边界是「不超过 100」：正好 100 字符合法。
    const atLimit = await call<{ title: string }>(app, 'POST', '/conversations', { payload: { title: 'x'.repeat(100) } })
    expect(atLimit.status).toBe(201)
    expect(atLimit.body.title).toBe('x'.repeat(100))
    expect(await store.listConversations()).toHaveLength(1)
  })
})

describe('POST /runs 带 conversationId', () => {
  it('an unknown conversation is 404 and creates no run', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)

    const response = await call(app, 'POST', '/runs', { payload: { input: '查报警', conversationId: 'conv-missing' } })
    expect(response).toMatchObject({ status: 404, body: { error: 'conversation_not_found' } })
    expect(await store.list({ ownerId: 'u1' })).toEqual([])
  })

  it('a malformed conversationId is rejected with 400 instead of being coerced', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)

    // 空串会被当成「有会话但空 id」：库里多一个空 id 行，或者用户看见一个莫名其妙的 404。
    expect(await call(app, 'POST', '/runs', { payload: { input: '查报警', conversationId: '' } })).toMatchObject({
      status: 400,
      body: { error: 'invalid_conversation_id' },
    })
    expect(await call(app, 'POST', '/runs', { payload: { input: '查报警', conversationId: 42 } })).toMatchObject({
      status: 400,
      body: { error: 'invalid_conversation_id' },
    })
  })

  it('another actor’s conversation is 404 for the submitter, and no run is created', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call(app, 'POST', '/runs', { payload: { input: '查报警', conversationId: 'conv-1' }, headers: bob })
    expect(response).toMatchObject({ status: 404, body: { error: 'conversation_not_found' } })
    expect(await store.list({ ownerId: 'u2' })).toEqual([])
  })

  it('a busy conversation is 409 with the active run, and the pending confirmation comes along', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    await store.create(seededRun('run-active', 'conv-1'))
    await store.createConfirmation({
      id: 'c-1',
      runId: 'run-active',
      stepIndex: 1,
      tool: 'alarm.ack',
      argsHash: 'hash-1',
      actorId: 'u1',
      riskLevel: 'medium',
      summary: '确认 A 区 3 条报警',
      requestedAt: '2026-12-01T00:00:01.000Z',
      expiresAt: '2026-12-01T00:02:01.000Z',
    })

    const response = await call(app, 'POST', '/runs', { payload: { input: '继续问', conversationId: 'conv-1' } })
    expect(response.status).toBe(409)
    expect(response.body).toMatchObject({
      error: 'conversation_busy',
      activeRunId: 'run-active',
      // 带上「在等哪张卡」：客户端能据此把用户直接领过去，而不是先看一句「会话忙」。
      confirmationId: 'c-1',
      tool: 'alarm.ack',
      summary: '确认 A 区 3 条报警',
    })
    expect(await store.list({ ownerId: 'u1' })).toHaveLength(1)
  })

  it('without a conversationId the run stays independent: no conversation row, no conversation_id', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('你好'))

    const response = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: '查报警' } })
    expect(response.status).toBe(202)
    await hub.shutdown(5000)

    // 判定 5：不传就不建会话，也不自动把 run 塞进某个会话。
    expect(await store.listConversations()).toEqual([])
    expect((await store.get(response.body.runId))?.conversationId).toBeUndefined()
  })

  it('with a conversationId the run is filed under it and the round lands in the history', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('A 区 3 条'))
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: '查 A 区报警', conversationId: 'conv-1' } })
    expect(response.status).toBe(202)
    // `await hub.shutdown()` 是读己之写屏障：消息在终态之后、run 离开内存之前写入。
    await hub.shutdown(5000)

    expect((await store.get(response.body.runId))?.conversationId).toBe('conv-1')

    const history = await call<{ items: Array<{ role: string; content: string; runId?: string }> }>(app, 'GET', '/conversations/conv-1/messages')
    expect(history.body.items.map((item) => [item.role, item.content])).toEqual([
      ['user', '查 A 区报警'],
      ['assistant', 'A 区 3 条'],
    ])
    expect(history.body.items.every((item) => item.runId === response.body.runId)).toBe(true)
  })

  it('a failed round still leaves an assistant message that says why, with the error code', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, (runId) => async (_input, emit) => {
      // 失败码取自最后一次失败的调用记录：让这条路径可确定，不靠随机异常。
      await store.appendToolInvocation({
        id: `inv-${runId}`,
        runId,
        stepIndex: 1,
        tool: 'alarm.ack',
        argsHash: 'hash-1',
        ok: false,
        code: 'UPSTREAM_UNAUTHORIZED',
        elapsedMs: 1,
        createdAt: new Date().toISOString(),
      })
      emit({ v: 1, runId, type: 'run.end', at: new Date().toISOString(), payload: { status: 'failed' } } as SseEnvelope)
    })
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call(app, 'POST', '/runs', { payload: { input: '确认 A 区报警', conversationId: 'conv-1' } })
    expect(response.status).toBe(202)
    await hub.shutdown(5000)

    const history = await call<{ items: Array<{ role: string; content: string }> }>(app, 'GET', '/conversations/conv-1/messages')
    expect(history.body.items.map((item) => item.role)).toEqual(['user', 'assistant'])
    // 判定 7：失败的一轮也要有交代，且交代里带着可定位的错误码，不是一句空的「失败了」。
    // 句式只由 `RunHub#incompleteSentence` 产出，这里钉成分而不是整句：措辞可变，码不能丢。
    expect(history.body.items[1]?.content).toContain('执行出错')
    expect(history.body.items[1]?.content).toContain('（UPSTREAM_UNAUTHORIZED）')
  })
})

const stores: ReadonlyArray<readonly [string, () => Promise<{ store: RunStore; close: () => void }>]> = [
  ['MemoryRunStore', () => Promise.resolve({ store: new MemoryRunStore(), close: () => {} })],
  [
    'SqliteRunStore',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lodestar-conversations-'))
      tempDirs.push(dir)
      const store = new SqliteRunStore(join(dir, 'runs.db'))
      return { store, close: () => store.close() }
    },
  ],
]

describe.each(stores)('并发提交同一个会话（%s）', (_name, make) => {
  it('exactly one submission is accepted and the other gets 409 conversation_busy', async () => {
    const { store, close } = await make()
    try {
      // 任务要活一会儿：两个请求都在飞的时候才叫并发，收口太快会让后一个合法地重试成功。
      const { app, hub } = serve(store, (runId) => async (_input, emit) => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        emit({ v: 1, runId, type: 'run.end', at: new Date().toISOString(), payload: { status: 'completed' } } as SseEnvelope)
      })
      await store.createConversation(conversation('conv-1', 'u1'))

      const responses = await Promise.all([
        call(app, 'POST', '/runs', { payload: { input: '第一句', conversationId: 'conv-1' } }),
        call(app, 'POST', '/runs', { payload: { input: '第二句', conversationId: 'conv-1' } }),
      ])

      // 一个 202 一个 409：不接受「两个都成功」，也不接受「两个都失败」。
      expect(responses.map((response) => response.status).sort()).toEqual([202, 409])
      const rejected = responses.find((response) => response.status === 409)
      expect(rejected?.body).toMatchObject({ error: 'conversation_busy' })

      await hub.shutdown(5000)
      // 只有被接受的那一句进了历史，被拒的那一句没有留下痕迹。
      expect((await store.conversationMessages('conv-1')).filter((message) => message.role === 'user')).toHaveLength(1)
    } finally {
      close()
    }
  })
})

describe('库结构', () => {
  it('the partial unique index over runs.conversation_id exists and guards on the spec terminal list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-conversation-index-'))
    tempDirs.push(dir)
    const path = join(dir, 'runs.db')
    const store = new SqliteRunStore(path)
    try {
      // 这条索引才是「同会话最多一轮」的兜底判据；`findActiveRunByConversation` 只是预检。
      const reader = new DatabaseSync(path)
      try {
        const row = reader.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_runs_conversation_active'`).get() as
          { sql: string } | undefined
        expect(row?.sql).toBeDefined()
        expect(row?.sql).toContain('UNIQUE')
        expect(row?.sql).toContain('conversation_id IS NOT NULL')
        // 终态清单来自 spec 而不是手抄：漏掉 `Expired` 会让超时的 run 永久占着会话。
        for (const status of TERMINAL_STATUSES) expect(row?.sql).toContain(`'${status}'`)
      } finally {
        reader.close()
      }
    } finally {
      store.close()
    }
  })

  it('an old database without conversation support upgrades in place, and a second init neither throws nor loses rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-conversation-migrate-'))
    tempDirs.push(dir)
    const path = join(dir, 'runs.db')

    // 老库：没有 conversations 表，runs 也没有 conversation_id 列。
    const legacy = new DatabaseSync(path)
    legacy.exec(`CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      owner_id TEXT NOT NULL,
      owner_name TEXT,
      status TEXT NOT NULL,
      input TEXT NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      error_code TEXT,
      idempotency_key TEXT,
      archived_at TEXT
    )`)
    legacy.exec(`INSERT INTO runs (id, owner_id, status, input, created_at) VALUES ('run-old', 'u1', 'Completed', '旧一轮', '2026-11-30T00:00:00.000Z')`)
    legacy.close()

    const store = new SqliteRunStore(path)
    try {
      // 补列只补不改：历史行保持 NULL＝不属任何会话，也没有被强行造出一个会话。
      expect((await store.get('run-old'))?.conversationId).toBeUndefined()
      expect(await store.listConversations()).toEqual([])
      await store.createConversation(conversation('conv-1', 'u1'))
    } finally {
      store.close()
    }

    const again = new SqliteRunStore(path)
    try {
      expect((await again.get('run-old'))?.conversationId).toBeUndefined()
      expect((await again.list()).map((run) => run.id)).toEqual(['run-old'])
      expect((await again.listConversations()).map((item) => item.id)).toEqual(['conv-1'])
    } finally {
      again.close()
    }
  })
})

/**
 * 桩掉 `createAgent`：只关心「交给 agent 的 systemPrompt 与 prompt 实参是什么」。
 *
 * 与 `agent-runner-navigate.test.ts` 同一手法（`vi.hoisted` + 展开 actual），
 * 这里多记一项 `prompted`：历史一旦被拼进输入，第二轮就会看到两条。
 */
const captured = vi.hoisted(() => ({ agents: [] as Array<{ systemPrompt: string; prompted: string[] }> }))

vi.mock('@eosway/lodestar-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eosway/lodestar-runtime')>()
  return {
    ...actual,
    createAgent: (options: { systemPrompt: string }) => {
      const record = { systemPrompt: options.systemPrompt, prompted: [] as string[] }
      captured.agents.push(record)
      return {
        subscribe: () => undefined,
        abort: () => undefined,
        prompt: async (input: string): Promise<void> => {
          record.prompted.push(input)
        },
      }
    },
  }
})

const { MemoryAuditSink, ToolRegistry } = await import('@eosway/lodestar-runtime')

const identity: RequestIdentity = { actor: { id: 'u1', name: 'alice', permissions: [] } }
const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

describe('只存不注入', () => {
  it('the system prompt and the prompt input are byte-identical with and without a conversation id, though history exists', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1', 'u1'))
    await store.appendMessages('conv-1', [
      { role: 'user', content: '上一轮的问题', runId: 'run-old', createdAt: '2026-12-01T00:00:01.000Z' },
      { role: 'assistant', content: '上一轮的答复', runId: 'run-old', createdAt: '2026-12-01T00:00:02.000Z' },
    ])
    // 历史确实存在——下面要比的正是「有历史」与「没历史」两种请求。
    expect(await store.conversationMessages('conv-1')).toHaveLength(2)

    const run = createAgentRunner({
      registry: new ToolRegistry(),
      createTransport: () => ({ request: async () => ({ status: 200, data: {} }) }),
      audit: new MemoryAuditSink(),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: (() => undefined) as unknown as StreamFn,
      systemPrompt: '你是航标',
    })

    const input = '报警为什么这么多'
    const events: SseEnvelope[] = []
    const collect = (envelope: SseEnvelope): void => {
      events.push(envelope)
    }
    await run('run-a', identity, { conversationId: 'conv-1' })(input, collect, new AbortController().signal)
    await run('run-b', identity)(input, collect, new AbortController().signal)

    expect(captured.agents).toHaveLength(2)
    expect(captured.agents[1]?.systemPrompt).toBe(captured.agents[0]?.systemPrompt)
    // 输入也没被拼上历史：第二轮看到的仍然只有这一句。
    expect(captured.agents[0]?.prompted).toEqual([input])
    expect(captured.agents[1]?.prompted).toEqual([input])

    // 协议字段 `run.start.conversationId` 只在真有会话时出现：一轮一跑（run-b）的载荷里没有这个键。
    const startOf = (runId: string) => events.find((event) => event.runId === runId && event.type === 'run.start')
    expect((startOf('run-a')?.payload as { conversationId?: string } | undefined)?.conversationId).toBe('conv-1')
    // 也不是 runId 的别名：两个值本来就不同，这条钉住「没被顶替」。
    expect((startOf('run-a')?.payload as { conversationId?: string } | undefined)?.conversationId).not.toBe('run-a')
    // 缺键而不是 `undefined` 值：多一个 `conversationId: undefined` 就不再是同一份协议。
    expect(Object.hasOwn(startOf('run-b')?.payload ?? {}, 'conversationId')).toBe(false)
  })

  /**
   * A1 的独立判据：`run.start.conversationId` 是「所属会话」，不是「这次运行」的别名。
   *
   * 两条断言必须同时成立——有会话时等于会话 id（且不等于 runId），没会话时键根本不存在
   * （`undefined` 值也不接受：那还是同一个键，只是没内容）。
   */
  it('run.start carries conversationId only for a run that belongs to a conversation, never the runId stand-in', async () => {
    const run = createAgentRunner({
      registry: new ToolRegistry(),
      createTransport: () => ({ request: async () => ({ status: 200, data: {} }) }),
      audit: new MemoryAuditSink(),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: (() => undefined) as unknown as StreamFn,
      systemPrompt: '你是航标',
    })

    const events: SseEnvelope[] = []
    const collect = (envelope: SseEnvelope): void => {
      events.push(envelope)
    }
    await run('run-c', identity, { conversationId: 'conv-9' })('关掉告警', collect, new AbortController().signal)
    await run('run-d', identity)('关掉告警', collect, new AbortController().signal)

    const payloadOf = (runId: string): { conversationId?: string } | undefined =>
      events.find((event) => event.runId === runId && event.type === 'run.start')?.payload as { conversationId?: string } | undefined

    expect(payloadOf('run-c')?.conversationId).toBe('conv-9')
    expect(payloadOf('run-c')?.conversationId).not.toBe('run-c')
    expect(Object.hasOwn(payloadOf('run-d') ?? {}, 'conversationId')).toBe(false)
  })
})
