import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { BASE_SYSTEM_PROMPT } from '../src/prompt.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type ItemDraft, type RunStore } from '../src/store/index.js'

/**
 * S4：server 写 message / system 条目、`GET /items`、`pendingApprovalCount`。
 *
 * 这个文件钉五件事：
 *   1. 草稿写入自己铸 `seq`（从 0 起）与 `id`，并发写不会撞号；
 *   2. 建会话与首条 `system` 同一事务——要么都在，要么都不在；
 *   3. 一轮跑完，条目流里是 `system(0) → user(1) → assistant(2)`；
 *   4. assistant 消息在 run 终态之前不可见（防半成品）；
 *   5. `nextAfter` 游标不重不漏，`pendingApprovalCount` 为 0 时字段仍在。
 */
const servers: FastifyInstance[] = []
const tempDirs: string[] = []
/** sqlite 的库句柄必须显式关：Windows 上没关就 `rm` 会 EBUSY。 */
const closers: Array<() => void> = []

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
  for (const close of closers.splice(0)) close()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Harness {
  readonly app: FastifyInstance
  readonly hub: RunHub
  readonly store: RunStore
}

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

/** 一个只说一句话就结束的任务。 */
function answerWith(text: string): Parameters<typeof createHttpServer>[0]['createTask'] {
  return (runId) => async (_input, emit) => {
    const at = new Date().toISOString()
    emit({ v: 1, runId, type: 'message.delta', at, payload: { text } } as SseEnvelope)
    emit({ v: 1, runId, type: 'run.end', at, payload: { status: 'completed' } } as SseEnvelope)
  }
}

const systemDraft = (conversationId: string): ItemDraft => ({
  conversationId,
  runId: null,
  type: 'system',
  payload: { content: BASE_SYSTEM_PROMPT },
})

const messageDraft = (conversationId: string, content: string, role: 'user' | 'assistant' = 'user'): ItemDraft => ({
  conversationId,
  runId: 'run-1',
  type: 'message',
  role,
  payload: { content },
})

const conversation = (id: string, actorId = 'u1'): ConversationRecord => ({ id, actorId, createdAt: '2026-12-01T00:00:00.000Z' })

interface ItemView {
  id: string
  seq: number
  type: string
  role: string | null
  call_id: string | null
  payload: { content?: string }
}

const implementations: Array<[string, () => Promise<RunStore>]> = [
  ['memory', async () => new MemoryRunStore()],
  [
    'sqlite',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lodestar-items-write-'))
      tempDirs.push(dir)
      const store = new SqliteRunStore(join(dir, 'runs.db'))
      closers.push(() => store.close())
      return store
    },
  ],
]

describe('draft writes allocate seq and id themselves', () => {
  it.each(implementations)('%s: seq starts at 0, ids carry the type prefix', async (_name, make) => {
    const store = await make()
    await store.createConversation(conversation('conv-1'))

    const system = await store.appendItemDraft(systemDraft('conv-1'))
    const user = await store.appendItemDraft(messageDraft('conv-1', '第一问'))
    const assistant = await store.appendItemDraft(messageDraft('conv-1', '第一答', 'assistant'))

    expect([system.seq, user.seq, assistant.seq]).toEqual([0, 1, 2])
    expect([system.id.startsWith('sys_'), user.id.startsWith('msg_'), assistant.id.startsWith('msg_')]).toEqual([true, true, true])
    // 行上的列：system 没有 role / call_id，message 有 role 没有 call_id。
    expect([system.role, system.call_id, system.run_id]).toEqual([null, null, null])
    expect([user.role, user.call_id, user.run_id]).toEqual(['user', null, 'run-1'])
  })

  it.each(implementations)('%s: concurrent drafts never share a seq', async (_name, make) => {
    const store = await make()
    await store.createConversation(conversation('conv-1'))

    const written = await Promise.all(['一', '二', '三', '四', '五', '六'].map((text) => store.appendItemDraft(messageDraft('conv-1', text))))

    // 分配与插入是同一件事：六个并发写拿到的 seq 必须是 0..5 的一个排列，不能有重号。
    expect(written.map((item) => item.seq).sort((left, right) => left - right)).toEqual([0, 1, 2, 3, 4, 5])
    expect((await store.items('conv-1')).map((item) => item.seq)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it.each(implementations)('%s: the next seq follows the highest one, not the row count', async (_name, make) => {
    const store = await make()
    await store.createConversation(conversation('conv-1'))

    // 别人（S5 的补写，或人工修复）已经写进了 seq 0 与 seq 7：下一条必须是 8。
    // 用 `COUNT(*)` 分配的实现会给出 2——重号或撞唯一索引，都等于历史被写坏。
    const base = {
      conversation_id: 'conv-1',
      run_id: null,
      type: 'system' as const,
      role: null,
      call_id: null,
      created_at: 1,
      completed_at: null,
      approval_status: null,
      approval_expires_at: null,
      approval_decided_at: null,
      approval_decided_by: null,
    }
    expect(await store.appendItem({ ...base, id: 'sys_a', seq: 0, payload: { content: '首条' } })).toBe(true)
    expect(await store.appendItem({ ...base, id: 'sys_b', seq: 7, payload: { content: '补写' } })).toBe(true)

    expect((await store.appendItemDraft(messageDraft('conv-1', '接着写'))).seq).toBe(8)
  })
})

describe('createConversationWithSystem writes both or neither', () => {
  it.each(implementations)('%s: the conversation and its seq=0 system land together', async (_name, make) => {
    const store = await make()

    const system = await store.createConversationWithSystem(conversation('conv-1'), systemDraft('conv-1'))

    expect(system).toMatchObject({ seq: 0, type: 'system', role: null, run_id: null })
    expect(await store.getConversation('conv-1')).toMatchObject({ id: 'conv-1', actorId: 'u1' })
    expect((await store.items('conv-1')).map((item) => [item.seq, item.type])).toEqual([[0, 'system']])
  })

  it.each(implementations)('%s: a refused draft leaves no conversation and no item behind', async (_name, make) => {
    const store = await make()

    // 类型不对：首条必须是 system（`06` §2.5 不变式 1）。
    await expect(store.createConversationWithSystem(conversation('conv-1'), messageDraft('conv-1', '抢跑'))).rejects.toThrow('首条条目必须是 system')
    // 草稿指向别的会话：程序错，不是数据错。
    await expect(store.createConversationWithSystem(conversation('conv-2'), systemDraft('conv-3'))).rejects.toThrow('草稿指向的会话不符')

    expect(await store.getConversation('conv-1')).toBeUndefined()
    expect(await store.getConversation('conv-2')).toBeUndefined()
    expect(await store.items('conv-1')).toEqual([])

    // 会话已存在时要拒绝，而且不能把 system 落进去——半条会话比没有更难查。
    await store.createConversationWithSystem(conversation('conv-4'), systemDraft('conv-4'))
    await expect(store.createConversationWithSystem(conversation('conv-4'), systemDraft('conv-4'))).rejects.toThrow()
    expect((await store.items('conv-4')).map((item) => item.seq)).toEqual([0])
  })
})

describe('GET /conversations/:id/items', () => {
  it('a new conversation starts at system seq=0, and the list endpoint grows no new field', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)

    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')
    expect(created.status).toBe(201)

    const page = await call<{ items: ItemView[]; nextAfter: number | null }>(app, 'GET', `/conversations/${created.body.conversationId}/items`)
    expect(page.status).toBe(200)
    expect(page.body.items).toHaveLength(1)
    expect(page.body.items[0]).toMatchObject({ type: 'system', seq: 0, role: null, call_id: null })
    expect(page.body.items[0]?.payload.content).toBe(BASE_SYSTEM_PROMPT)
    expect(page.body.nextAfter).toBe(0)

    // 判据 3 的后半句：会话列表不多出字段（`availableItems` 之类只属于详情）。
    const list = await call<{ items: Array<Record<string, unknown>> }>(app, 'GET', '/conversations')
    expect(Object.keys(list.body.items[0] ?? {}).sort()).toEqual(['actorId', 'createdAt', 'id', 'title'])
  })

  it('one round appends user(1) then assistant(2)', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('A 区 3 条'))
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')

    const response = await call<{ runId: string }>(app, 'POST', '/runs', {
      payload: { input: '查 A 区报警', conversationId: created.body.conversationId },
    })
    expect(response.status).toBe(202)
    // 读己之写屏障：条目在终态之后、run 离开内存之前写完。
    await hub.shutdown(5000)

    const page = await call<{ items: ItemView[] }>(app, 'GET', `/conversations/${created.body.conversationId}/items`)
    expect(page.body.items.map((item) => [item.seq, item.type, item.role, item.payload.content])).toEqual([
      [0, 'system', null, BASE_SYSTEM_PROMPT],
      [1, 'message', 'user', '查 A 区报警'],
      [2, 'message', 'assistant', 'A 区 3 条'],
    ])
  })

  it('an assistant message stays invisible while its run is still running', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')
    const conversationId = created.body.conversationId

    // 直接把「这一轮还在跑、助手那句已经躺在库里」造出来：`#finish` 是先写消息再落终态，
    // 那个窗口里库里就是这种形状。不靠 sleep 等时序，读口的判据才可复现。
    await store.create({
      id: 'run-half',
      taskId: 'run-half',
      ownerId: 'u1',
      ownerName: 'alice',
      status: 'Running',
      input: '第一问',
      createdAt: '2026-12-01T00:00:00.000Z',
      conversationId,
    })
    expect(await store.appendItemDraft(messageDraft(conversationId, '第一问'))).toMatchObject({ seq: 1, role: 'user', run_id: 'run-1' })
    const draft = { conversationId, runId: 'run-half', type: 'message' as const, role: 'assistant' as const, payload: { content: '半成品' } }
    expect((await store.appendItemDraft(draft)).seq).toBe(2)

    const running = await call<{ items: ItemView[] }>(app, 'GET', `/conversations/${conversationId}/items`)
    // 正在执行的那一轮还没有结论：`system(0)` 与 `user(1)` 可见，`assistant(2)` 不出现。
    expect(running.body.items.map((item) => [item.seq, item.role])).toEqual([
      [0, null],
      [1, 'user'],
    ])

    await store.updateStatus('run-half', 'Completed', { endedAt: '2026-12-01T00:00:05.000Z' })

    const settled = await call<{ items: ItemView[] }>(app, 'GET', `/conversations/${conversationId}/items`)
    expect(settled.body.items.map((item) => [item.seq, item.role])).toEqual([
      [0, null],
      [1, 'user'],
      [2, 'assistant'],
    ])
  })

  it('pages with nextAfter without repeating or skipping a seq', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')
    const conversationId = created.body.conversationId
    await store.appendItemDraft(messageDraft(conversationId, '一'))
    await store.appendItemDraft(messageDraft(conversationId, '二', 'assistant'))

    const seen: number[] = []
    const cursors: Array<number | null> = []
    let url = `/conversations/${conversationId}/items?limit=1`
    for (let page = 0; page < 5; page += 1) {
      const response = await call<{ items: ItemView[]; nextAfter: number | null }>(app, 'GET', url)
      seen.push(...response.body.items.map((item) => item.seq))
      cursors.push(response.body.nextAfter)
      if (response.body.nextAfter === null) break
      url = `/conversations/${conversationId}/items?limit=1&afterSeq=${response.body.nextAfter}`
    }

    expect(seen).toEqual([0, 1, 2])
    expect(cursors).toEqual([0, 1, 2, null])

    // 空页的 `nextAfter` 是 null（没有「下一页」这一说），而不是 0 或上一页的游标。
    const empty = await call<{ items: ItemView[]; nextAfter: number | null }>(app, 'GET', `/conversations/${conversationId}/items?afterSeq=2`)
    expect(empty.body).toEqual({ items: [], nextAfter: null })
  })

  it('validates its query and hides another actor’s conversation behind the same 404', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')
    const conversationId = created.body.conversationId

    expect(await call(app, 'GET', `/conversations/${conversationId}/items?afterSeq=-1`)).toMatchObject({
      status: 400,
      body: { error: 'invalid_after_seq' },
    })
    expect(await call(app, 'GET', `/conversations/${conversationId}/items?limit=0`)).toMatchObject({ status: 400, body: { error: 'invalid_limit' } })
    expect(await call(app, 'GET', `/conversations/${conversationId}/items?limit=201`)).toMatchObject({ status: 400, body: { error: 'invalid_limit' } })

    // 不存在与不是本人的一律同一个码：区分它们就等于告诉调用方这个 id 存在。
    expect(await call(app, 'GET', `/conversations/${conversationId}/items`, { headers: bob })).toMatchObject({
      status: 404,
      body: { error: 'conversation_not_found' },
    })
    expect(await call(app, 'GET', '/conversations/missing/items')).toMatchObject({ status: 404, body: { error: 'conversation_not_found' } })
  })
})

describe('GET /conversations/:id exposes pendingApprovalCount', () => {
  it('reports 0 rather than omitting the field', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')

    const detail = await call<{ conversation: Record<string, unknown> }>(app, 'GET', `/conversations/${created.body.conversationId}`)
    expect(detail.status).toBe(200)
    expect(Object.hasOwn(detail.body.conversation, 'pendingApprovalCount')).toBe(true)
    expect(detail.body.conversation.pendingApprovalCount).toBe(0)
  })

  it('counts the items waiting for an approval decision', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')
    const conversationId = created.body.conversationId

    await store.appendItem({
      id: 'fc_1',
      conversation_id: conversationId,
      run_id: 'run-1',
      seq: 5,
      type: 'function_call',
      role: null,
      call_id: 'call-1',
      payload: { name: 'alarm.ack', arguments: '{}' },
      created_at: 1,
      completed_at: null,
      approval_status: 'pending',
      approval_expires_at: 2,
      approval_decided_at: null,
      approval_decided_by: null,
    })

    const detail = await call<{ conversation: { pendingApprovalCount?: number } }>(app, 'GET', `/conversations/${conversationId}`)
    expect(detail.body.conversation.pendingApprovalCount).toBe(1)
  })
})
