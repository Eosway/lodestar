import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Item } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { BASE_SYSTEM_PROMPT } from '../src/prompt.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type ItemDraft, type RunStore } from '../src/store/index.js'

/**
 * T2 第三件：`GET /conversations` 的列表项带 `pendingApprovalCount` 与 `updatedAt`。
 *
 * 钉三件事：
 *   1. 两个数来自一次聚合（`conversationActivity`），不是逐行回查——存储层方法本身是对外契约，
 *      两个实现必须给出同一个答案（含「没有条目的会话不出现」这条）；
 *   2. HTTP 层在 0 时也写 `pendingApprovalCount`，且 `updatedAt` 等于该会话最后一条条目的
 *      `created_at`（ISO），不是「最后一条的 seq」——并行工具下两者会分叉；
 *   3. 一条条目都没有的会话回落到它自己的 `createdAt`。
 */
const servers: FastifyInstance[] = []
const tempDirs: string[] = []
const closers: Array<() => void> = []

const alice = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'alarm:read',
}

afterEach(async () => {
  for (const app of servers.splice(0)) await app.close()
  for (const close of closers.splice(0)) close()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function serve(store: RunStore): { app: FastifyInstance; hub: RunHub } {
  const hub = new RunHub({ store })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60000,
    logger: false,
    createTask: () => async () => {},
  })
  servers.push(app)
  return { app, hub }
}

async function call<T>(app: FastifyInstance, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>): Promise<{ status: number; body: T }> {
  const response = await app.inject({ method, url, payload, headers: alice })
  return { status: response.statusCode, body: response.json() as T }
}

const conversation = (id: string, createdAt = '2026-12-01T00:00:00.000Z'): ConversationRecord => ({ id, actorId: 'u1', createdAt })

const systemDraft = (conversationId: string): ItemDraft => ({
  conversationId,
  runId: null,
  type: 'system',
  payload: { content: BASE_SYSTEM_PROMPT },
})

const messageDraft = (conversationId: string, content: string, runId = 'run-1'): ItemDraft => ({
  conversationId,
  runId,
  type: 'message',
  role: 'user',
  payload: { content },
})

interface ListItem {
  id: string
  actorId: string
  title?: string
  createdAt: string
  pendingApprovalCount: number
  updatedAt: string
}

const implementations: Array<[string, () => Promise<RunStore>]> = [
  ['memory', async () => new MemoryRunStore()],
  [
    'sqlite',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lodestar-t2-list-'))
      tempDirs.push(dir)
      const store = new SqliteRunStore(join(dir, 'runs.db'))
      closers.push(() => store.close())
      return store
    },
  ],
]

describe('conversationActivity aggregates the whole page in one go', () => {
  it.each(implementations)('%s: counts pending approvals and reports the newest created_at', async (_name, make) => {
    const store = await make()
    await store.createConversation(conversation('conv-1'))
    await store.createConversation(conversation('conv-2'))
    await store.createConversation(conversation('conv-empty'))

    const system = await store.appendItemDraft(systemDraft('conv-1'))
    const user = await store.appendItemDraft(messageDraft('conv-1', '查 A 区'))
    // 待批条目走真实路径：`requestApproval` 才置 `approval_status='pending'`。
    const approval = await store.requestApproval({
      conversationId: 'conv-1',
      runId: 'run-1',
      callId: 'call-1',
      payload: { name: 'alarm.close', arguments: '{"items":[]}' },
      expiresAt: Date.now() + 120_000,
    })

    // conv-2 只有一条，用来证明「按会话分组」而不是整表求和。
    const other = await store.appendItemDraft(messageDraft('conv-2', '另一问', 'run-2'))

    const activity = await store.conversationActivity(['conv-1', 'conv-2', 'conv-empty', 'conv-missing'])

    expect(activity.get('conv-1')?.pendingApprovalCount).toBe(1)
    expect(activity.get('conv-1')?.lastItemAt).toBe(Math.max(system.created_at, user.created_at, approval.created_at))
    expect(activity.get('conv-2')?.pendingApprovalCount).toBe(0)
    expect(activity.get('conv-2')?.lastItemAt).toBe(other.created_at)
    // 没有条目的会话不出现：调用方据此回落到 `createdAt`，存储层不替它编时间。
    expect(activity.has('conv-empty')).toBe(false)
    expect(activity.has('conv-missing')).toBe(false)
  })

  it.each(implementations)('%s: an empty id list costs nothing and returns nothing', async (_name, make) => {
    const store = await make()
    expect((await store.conversationActivity([])).size).toBe(0)
  })
})

describe('GET /conversations carries pendingApprovalCount and updatedAt', () => {
  it('a conversation with no items falls back to its own createdAt', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-bare', '2026-12-01T00:00:00.000Z'))

    const list = await call<{ items: ListItem[] }>(app, 'GET', '/conversations')
    expect(list.status).toBe(200)
    expect(list.body.items[0]).toMatchObject({ id: 'conv-bare', pendingApprovalCount: 0, updatedAt: '2026-12-01T00:00:00.000Z' })
  })

  it('updatedAt is the newest item created_at, and a pending approval is counted', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')
    const conversationId = created.body.conversationId

    // 一轮真跑起来才写条目：这样 `created_at` 是真实时钟，断言能落在同一条上。
    const page = await call<{ items: Item[] }>(app, 'GET', `/conversations/${conversationId}/items`)
    const system = page.body.items.at(-1)
    expect(system?.type).toBe('system')

    const approval = await store.requestApproval({
      conversationId,
      runId: 'run-1',
      callId: 'call-1',
      payload: { name: 'alarm.close', arguments: '{"items":[]}' },
      expiresAt: Date.now() + 120_000,
    })

    const list = await call<{ items: ListItem[] }>(app, 'GET', '/conversations')
    const row = list.body.items.find((item) => item.id === conversationId)
    expect(row?.pendingApprovalCount).toBe(1)
    // 判据 4 的后半句：等于该会话最后一条条目的 `created_at`，而不是 `createdAt`。
    expect(row?.updatedAt).toBe(new Date(approval.created_at).toISOString())
    expect(row?.updatedAt).not.toBe(row?.createdAt)
    expect(system?.created_at).toBeLessThanOrEqual(approval.created_at)
  })

  it('the count drops back to zero once the approval is decided', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations')
    const conversationId = created.body.conversationId

    await store.requestApproval({
      conversationId,
      runId: 'run-1',
      callId: 'call-1',
      payload: { name: 'alarm.close', arguments: '{"items":[]}' },
      expiresAt: Date.now() + 120_000,
    })
    await store.decideApprovalAndCreateRun({
      conversationId,
      itemId: (await store.items(conversationId)).find((item) => item.type === 'function_call')!.id,
      decision: 'reject',
      actorId: 'u1',
      runId: 'run-2',
      now: '2026-12-02T00:00:00.000Z',
    })

    const list = await call<{ items: ListItem[] }>(app, 'GET', '/conversations')
    expect(list.body.items.find((item) => item.id === conversationId)?.pendingApprovalCount).toBe(0)
  })
})
