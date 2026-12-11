import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { TERMINAL_STATUSES, type SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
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
      payload: { title: 'A 区报警复盘', actorId: 'u2', actor_id: 'u2' },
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
    expect(await store.list({ actorId: 'u1' })).toEqual([])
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
    expect(await store.list({ actorId: 'u2' })).toEqual([])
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

    // 消息走条目流（`conversation_messages` 与 `/messages` 端点在 S11b 已删）。
    const history = await call<{ items: Array<{ type: string; role: string | null; run_id: string | null; payload: { content?: string } }> }>(
      app,
      'GET',
      '/conversations/conv-1/items'
    )
    const messages = history.body.items.filter((item) => item.type === 'message')
    expect(messages.map((item) => [item.role, item.payload.content])).toEqual([
      ['user', '查 A 区报警'],
      ['assistant', 'A 区 3 条'],
    ])
    expect(messages.every((item) => item.run_id === response.body.runId)).toBe(true)
  })

  it('a failed round leaves no assistant message at all: the status bit carries the outcome', async () => {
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

    const response = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: '确认 A 区报警', conversationId: 'conv-1' } })
    expect(response.status).toBe(202)
    await hub.shutdown(5000)

    const history = await call<{ items: Array<{ type: string; role: string | null; payload: { content?: string } }> }>(
      app,
      'GET',
      '/conversations/conv-1/items'
    )
    const messages = history.body.items.filter((item) => item.type === 'message')
    // S14 判据 2：会话只承载「用户说的 + 助手最终说的」。失败的一轮助手没说话，
    // 所以这里只剩用户那一问——「本轮未完成：执行出错（UPSTREAM_UNAUTHORIZED）。」那句
    // 是状态文案，不许伪装成助手发言；结局由 run 的状态位表达。
    expect(messages.map((item) => item.role)).toEqual(['user'])
    expect(messages[0]?.payload.content).toBe('确认 A 区报警')

    const run = await store.get(response.body.runId)
    expect(run?.status).toBe('Failed')
    expect(run?.errorCode).toBe('UPSTREAM_UNAUTHORIZED')
  })
})

describe('/conversations/:id 的读侧只剩条目流', () => {
  it('the retired message endpoint is gone while the item stream still answers', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store, answerWith('你好'))
    await store.createConversationWithSystem(conversation('conv-1', 'u1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })

    // 判据 3：`conversation_messages` 与它的端点一起退役，读侧唯一入口是 `/items`。
    const gone = await call(app, 'GET', '/conversations/conv-1/messages')
    expect(gone.status).toBe(404)

    const items = await call<{ items: Array<{ type: string }>; nextAfter: number | null }>(app, 'GET', '/conversations/conv-1/items')
    expect(items.status).toBe(200)
    // 新建会话那一条 system 就是首条源序：`seq` 从 0 起、缺省游标 -1 才能读到它。
    expect(items.body.items.map((item) => item.type)).toEqual(['system'])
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
      // 只有被接受的那一句进了条目流，被拒的那一句没有留下痕迹。
      const userMessages = (await store.items('conv-1')).filter((item) => item.type === 'message' && item.role === 'user')
      expect(userMessages).toHaveLength(1)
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

  it('an old database without actor_id is rebuilt, and a second init neither throws nor loses the new rows', async () => {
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

    const store = new SqliteRunStore(path, { logger: { warn: () => undefined }, allowRebuild: true })
    try {
      // `owner_id` 换不成 `actor_id`（SQLite 不支持改名到旧版本能读的形态），S11b 起走整库重建：
      // 旧行不迁移、也不伪造，库从空开始。
      expect(await store.get('run-old')).toBeUndefined()
      expect(await store.listConversations()).toEqual([])
      await store.createConversation(conversation('conv-1', 'u1'))
      await store.create({ id: 'run-new', actorId: 'u1', status: 'Completed', createdAt: '2026-12-01T00:00:00.000Z' })
    } finally {
      store.close()
    }

    const again = new SqliteRunStore(path, { logger: { warn: () => undefined }, allowRebuild: true })
    try {
      expect(await again.get('run-old')).toBeUndefined()
      expect((await again.list()).map((item) => item.id)).toEqual(['run-new'])
      expect((await again.listConversations()).map((item) => item.id)).toEqual(['conv-1'])
    } finally {
      again.close()
    }
  })
})
