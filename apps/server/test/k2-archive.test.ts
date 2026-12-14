import type { FastifyInstance } from 'fastify'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * K2（服务端半）：会话归档写入口 `PATCH /conversations/:id {archived}`。
 *
 * 产品决策是**软删**：`archived_at` 有值即视为已删，列表默认过滤；硬删会连带删条目、
 * 审批与运行记录且不可恢复。这个文件钉五件事：归档后列表消失、取消归档后回来、
 * 三种非法 body、别人的会话改不动、以及 `{title}` 那条老路径逐字节不变。
 */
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

const servers: FastifyInstance[] = []
const tempDirs: string[] = []
const stores: SqliteRunStore[] = []

afterEach(async () => {
  for (const app of servers.splice(0)) await app.close()
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 上偶发 EPERM：目录留给系统临时目录清理，不因为删不掉临时目录而让用例变红。
    }
  }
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

async function call<T = Record<string, unknown>>(
  app: FastifyInstance,
  method: 'GET' | 'PATCH',
  url: string,
  options: { payload?: Record<string, unknown>; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: T }> {
  const response = await app.inject({ method, url, payload: options.payload, headers: { ...alice, ...options.headers } })
  return { status: response.statusCode, body: response.json() as T }
}

const conversation = (id: string, actorId: string): ConversationRecord => ({ id, actorId, createdAt: '2026-12-01T00:00:00.000Z' })

interface ListBody {
  readonly items: ConversationRecord[]
}

/** 两个实现共用同一串断言：memory 与 sqlite 的归档语义必须逐条对齐。 */
const implementations: readonly [string, () => Promise<RunStore>][] = [
  ['memory', async () => new MemoryRunStore()],
  [
    'sqlite',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lodestar-k2-'))
      tempDirs.push(dir)
      const store = new SqliteRunStore(join(dir, 'k2.db'))
      stores.push(store)
      return store
    },
  ],
]

describe.each(implementations)('会话归档（%s）', (_name, createStore) => {
  it('J1: archiving hides it from the default list and keeps it under includeArchived with archivedAt', async () => {
    const store = await createStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const patched = await call<{ conversationId: string; archivedAt?: string }>(app, 'PATCH', '/conversations/conv-1', { payload: { archived: true } })
    expect(patched.status).toBe(200)
    expect(patched.body.conversationId).toBe('conv-1')
    // 归档时刻必须真的回来：客户端要靠它显示「已于某时归档」。
    expect(typeof patched.body.archivedAt).toBe('string')

    const hidden = await call<ListBody>(app, 'GET', '/conversations')
    expect(hidden.body.items.map((item) => item.id)).toEqual([])

    const shown = await call<ListBody>(app, 'GET', '/conversations?includeArchived=true')
    expect(shown.body.items.map((item) => item.id)).toEqual(['conv-1'])
    expect(typeof shown.body.items[0]?.archivedAt).toBe('string')
    // 响应里的时刻与库里那个是同一个值，不是各取一次 now。
    expect(shown.body.items[0]?.archivedAt).toBe(patched.body.archivedAt)
  })

  it('J2: unarchiving drops the key from the response and brings it back to the default list', async () => {
    const store = await createStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    await call(app, 'PATCH', '/conversations/conv-1', { payload: { archived: true } })

    const restored = await call<Record<string, unknown>>(app, 'PATCH', '/conversations/conv-1', { payload: { archived: false } })
    expect(restored.status).toBe(200)
    expect(restored.body.conversationId).toBe('conv-1')
    // 缺席而不是 null：`null` 是一个「叫 null 的值」，客户端会以为它还归档着。
    expect(Object.hasOwn(restored.body, 'archivedAt')).toBe(false)

    const listed = await call<ListBody>(app, 'GET', '/conversations')
    expect(listed.body.items.map((item) => item.id)).toEqual(['conv-1'])
    expect((await store.getConversation('conv-1'))?.archivedAt).toBeUndefined()
  })

  it('J4b: the store itself refuses another actor — the route guard alone would hide a missing WHERE', async () => {
    // 为什么要量到存储层：HTTP 那条路先过 `requireOwnedConversation`，SQL 少写 `AND actor_id = ?`
    // 在端到端上根本看不见（404 是路由给的）。归属必须在**最后一层**也成立——否则任何内嵌方
    // 直接调 store、或者将来有第二条调用路径时，拿到 id 就能删别人的会话。
    const store = await createStore()
    await store.createConversation(conversation('conv-1', 'u1'))

    expect(await store.archiveConversation('conv-1', 'u2', true)).toBe(false)
    expect((await store.getConversation('conv-1'))?.archivedAt).toBeUndefined()
    expect(await store.archiveConversation('conv-1', 'u1', true)).toBe(true)
    expect(typeof (await store.getConversation('conv-1'))?.archivedAt).toBe('string')
  })

  it('J4: another actor cannot archive it, and nothing is written', async () => {
    const store = await createStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const denied = await call(app, 'PATCH', '/conversations/conv-1', { payload: { archived: true }, headers: bob })
    expect(denied.status).toBe(404)
    expect(denied.body).toEqual({ error: 'conversation_not_found' })
    expect((await store.getConversation('conv-1'))?.archivedAt).toBeUndefined()
  })
})

describe('PATCH 的 body 形状', () => {
  it('J3: rejects an empty body, a non-boolean archived, and both keys at once', async () => {
    const store = new MemoryRunStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const empty = await call(app, 'PATCH', '/conversations/conv-1', { payload: {} })
    expect(empty.status).toBe(400)
    expect(empty.body).toMatchObject({ error: 'invalid_body' })

    const notBoolean = await call(app, 'PATCH', '/conversations/conv-1', { payload: { archived: 'yes' } })
    expect(notBoolean.status).toBe(400)
    expect(notBoolean.body).toMatchObject({ error: 'invalid_archived' })

    const both = await call(app, 'PATCH', '/conversations/conv-1', { payload: { title: 'x', archived: true } })
    expect(both.status).toBe(400)
    expect(both.body).toMatchObject({ error: 'invalid_body' })

    // 三种非法都没有落到库里。
    expect((await store.getConversation('conv-1'))?.title).toBeUndefined()
    expect((await store.getConversation('conv-1'))?.archivedAt).toBeUndefined()
  })

  it('J5: the title path is byte-for-byte what it was', async () => {
    const store = new MemoryRunStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const renamed = await call(app, 'PATCH', '/conversations/conv-1', { payload: { title: '泵站复盘' } })
    expect(renamed.status).toBe(200)
    expect(renamed.body).toEqual({ conversationId: 'conv-1', title: '泵站复盘' })

    const blank = await call(app, 'PATCH', '/conversations/conv-1', { payload: { title: '   ' } })
    expect(blank.status).toBe(400)
    expect(blank.body).toMatchObject({ error: 'invalid_title' })
  })

  it('J1b: the detail endpoint exposes archivedAt once archived', async () => {
    const store = new MemoryRunStore()
    const app = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))
    const before = await call<{ conversation: Record<string, unknown> }>(app, 'GET', '/conversations/conv-1')
    expect(Object.hasOwn(before.body.conversation, 'archivedAt')).toBe(false)

    await call(app, 'PATCH', '/conversations/conv-1', { payload: { archived: true } })

    const after = await call<{ conversation: { archivedAt?: string } }>(app, 'GET', '/conversations/conv-1')
    expect(typeof after.body.conversation.archivedAt).toBe('string')
  })
})
