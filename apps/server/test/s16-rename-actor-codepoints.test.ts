import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { conversationTitleFromInput, defaultConversationTitle, RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * S16：三处修补的回归面。
 *
 * 1. **改名带 actor**：归属是写入判据的一部分（`WHERE id = ? AND actor_id = ?`），
 *    别人的会话不写并返回 `false`；两个调用点（HTTP PATCH、hub 标题派生）各传真实 actor。
 * 2. **标题按码点截断**：`slice(0, 20)` 会把「19 个 a + 😀」切成孤立代理项，改按 `Array.from`。
 * 3. **`#recoverTerminalWrite` 里那句 `#recordConversation(state, 'Failed')` 是死码**：
 *    该方法对非 Completed 恒早退。删除后行为不变——兜底路径里仍然一条 assistant 都不写。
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

function serve(store: RunStore): { app: FastifyInstance; hub: RunHub } {
  const hub = new RunHub({ store })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: () => async () => {},
  })
  servers.push(app)
  return { app, hub }
}

async function call<T = Record<string, unknown>>(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  options: { payload?: Record<string, unknown>; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: T }> {
  const response = await app.inject({ method, url, payload: options.payload, headers: { ...alice, ...options.headers } })
  return { status: response.statusCode, body: response.json() as T }
}

const conversation = (id: string, actorId: string, title?: string): ConversationRecord => ({ id, actorId, title, createdAt: '2026-12-01T00:00:00.000Z' })

/** 孤立代理项：高位代理后不接低位、或低位代理前不是高位。 */
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/u

describe('改名带 actor：不匹配就不写（S16 判据 1）', () => {
  it('memory: someone else s conversation returns false and keeps the old title', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1', 'u1', '原来的名字'))

    expect(await store.renameConversation('conv-1', '偷改', 'u2')).toBe(false)
    expect((await store.getConversation('conv-1'))?.title).toBe('原来的名字')

    // 归属正确时照旧落地：判据是「谁」，不是「一律拒绝」。
    expect(await store.renameConversation('conv-1', '新名字', 'u1')).toBe(true)
    expect((await store.getConversation('conv-1'))?.title).toBe('新名字')
  })

  it('sqlite: the UPDATE carries actor_id, so another actor changes zero rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-s16-'))
    tempDirs.push(dir)
    const store = new SqliteRunStore(join(dir, 'runs.db'))
    try {
      await store.createConversation(conversation('conv-1', 'u1', '原来的名字'))

      expect(await store.renameConversation('conv-1', '偷改', 'u2')).toBe(false)
      expect((await store.getConversation('conv-1'))?.title).toBe('原来的名字')

      expect(await store.renameConversation('conv-1', '新名字', 'u1')).toBe(true)
      expect((await store.getConversation('conv-1'))?.title).toBe('新名字')
    } finally {
      store.close()
    }
  })

  it('hub title derivation passes the run owner: a run in someone else s conversation cannot rename it', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    const before = defaultConversationTitle(new Date('2026-12-01T00:00:00.000Z'))
    await store.createConversation(conversation('conv-1', 'u1', before))

    // owner 是 u2，会话归 u1：派生路径的 rename 必须带 owner 并被存储层判掉。
    const started = await hub.start('run-x', '查一下昨天 A 区的报警', { id: 'u2' }, async () => {}, { conversationId: 'conv-1' })
    expect(started).toBe(true)
    await hub.shutdown(5000)

    expect((await store.getConversation('conv-1'))?.title).toBe(before)
  })

  it('PATCH by another actor still answers 404 and leaves the title untouched', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1', '原来的名字'))

    const response = await call(app, 'PATCH', '/conversations/conv-1', { payload: { title: '偷改' }, headers: bob })
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: 'conversation_not_found' })
    expect((await store.getConversation('conv-1'))?.title).toBe('原来的名字')
  })
})

describe('标题按码点截断（S16 判据 2）', () => {
  it('keeps a 20-code-point title whole: 19 a plus one emoji, no lone surrogate and no ellipsis', () => {
    const input = 'a'.repeat(19) + '😀'
    const title = conversationTitleFromInput(input)

    expect(title).toBe(input)
    expect(Array.from(title ?? '').length).toBe(20)
    expect(title?.includes('…')).toBe(false)
    expect(LONE_SURROGATE.test(title ?? '')).toBe(false)
  })

  it('cuts at 20 code points, not 20 UTF-16 units: the 21st code point is the one dropped', () => {
    const title = conversationTitleFromInput('a'.repeat(20) + '😀')

    // 20 个 a 之后再放 emoji：emoji 是第 21 个码点，被切掉，省略号对应真实截断。
    expect(title).toBe('a'.repeat(20) + '…')
    expect(Array.from(title ?? '').length).toBe(21)
    expect(LONE_SURROGATE.test(title ?? '')).toBe(false)
  })
})

describe('兜底终态路径不写 assistant 条目（S16 判据 3）', () => {
  it('when the terminal write throws, the Failed fallback still leaves only the user turn', async () => {
    /** 第一次 finalize 抛错走兜底，第二次（`#recoverTerminalWrite` 里的 Failed/INTERNAL）放行。 */
    class FirstFinalizeThrows extends MemoryRunStore {
      finalizeCalls = 0
      override async finalize(...args: Parameters<MemoryRunStore['finalize']>): Promise<boolean> {
        this.finalizeCalls += 1
        if (this.finalizeCalls === 1) throw new Error('store 写不进去')
        return super.finalize(...args)
      }
    }
    const store = new FirstFinalizeThrows()
    const hub = new RunHub({ store })
    await store.createConversation(conversation('conv-1', 'u1'))

    // 任务直接抛错：收口目标是 Failed，`#recordConversation` 本就一条不写；
    // 删除兜底里的那次调用之后，兜底路径依然不产生 assistant 条目。
    const started = await hub.start(
      'run-x',
      '查报警',
      { id: 'u1' },
      async () => {
        throw new Error('任务炸了')
      },
      { conversationId: 'conv-1' }
    )
    expect(started).toBe(true)
    await hub.shutdown(5000)

    expect(store.finalizeCalls).toBeGreaterThanOrEqual(2)
    const run = await store.get('run-x')
    expect(run?.status).toBe('Failed')
    expect(run?.errorCode).toBe('INTERNAL')

    const messages = (await store.items('conv-1')).filter((item) => item.type === 'message')
    expect(messages.map((item) => item.role)).toEqual(['user'])
  })
})
