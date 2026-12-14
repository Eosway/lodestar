import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { conversationTitleFromInput, defaultConversationTitle, isDefaultConversationTitle, RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * S14（`0.3.1`）服务端三项：
 *
 * 1. **条目语义**：会话只承载「用户说的 + 助手最终说的」——空答复与未完成都不写 assistant 条目，
 *    一轮的成败由 run 的状态位表达，不许伪装成助手发言（判据 1/2/3）。
 * 2. **标题截取**：首轮输入把「新会话 …」换成一句人话，只改一次（判据 4/5）。
 * 3. **`PATCH /conversations/:id`**：400 `invalid_title` / 404 `conversation_not_found` / 200（判据 6）。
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

function serve(store: RunStore, createTask?: Parameters<typeof createHttpServer>[0]['createTask']): Harness {
  const hub = new RunHub({ store })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: createTask ?? (() => async () => {}),
  })
  servers.push(app)
  return { app, hub, store }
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

const conversation = (id: string, actorId: string): ConversationRecord => ({ id, actorId, createdAt: '2026-12-01T00:00:00.000Z' })

/** 只说一句话（或一句话都不说）就收口的任务。 */
function answerWith(text: string | undefined): Parameters<typeof createHttpServer>[0]['createTask'] {
  return (runId) => async (_input, emit) => {
    const at = new Date().toISOString()
    if (text !== undefined) emit({ v: 1, runId, type: 'message.delta', at, payload: { text } } as SseEnvelope)
    emit({ v: 1, runId, type: 'run.end', at, payload: { status: 'completed' } } as SseEnvelope)
  }
}

interface ItemView {
  readonly type: string
  readonly role: string | null
  readonly payload: { content?: string }
}

async function itemsOf(app: FastifyInstance, conversationId: string): Promise<readonly ItemView[]> {
  const response = await call<{ items: ItemView[] }>(app, 'GET', `/conversations/${conversationId}/items`)
  expect(response.status).toBe(200)
  return response.body.items
}

describe('一条没说话的轮次不落 assistant 条目（S14 判据 1）', () => {
  it('a completed round that never spoke leaves the user turn only, and still ends normally', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith(undefined))
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: '查报警', conversationId: 'conv-1' } })
    expect(response.status).toBe(202)
    await hub.shutdown(5000)

    const messages = (await itemsOf(app, 'conv-1')).filter((item) => item.type === 'message')
    // 只调工具、没吐一个字：不许编一句「本轮没有文字答复。」冒充助手的发言。
    expect(messages.map((item) => [item.role, item.payload.content])).toEqual([['user', '查报警']])

    const run = await store.get(response.body.runId)
    expect(run?.status).toBe('Completed')
    // 收口照常：事件流里 `run.end` 还在。
    const events = await store.events(response.body.runId)
    expect(events.filter((event) => event.type === 'run.end')).toHaveLength(1)
  })

  it('a whitespace-only answer counts as no answer', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('   \n  '))
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: '查报警', conversationId: 'conv-1' } })
    expect(response.status).toBe(202)
    await hub.shutdown(5000)

    const messages = (await itemsOf(app, 'conv-1')).filter((item) => item.type === 'message')
    // 空白答复与「没说话」是同一件事：落一条空 message 只会让下一轮读到一条没人说过的发言。
    expect(messages.map((item) => item.role)).toEqual(['user'])
  })
})

describe('未完成的一轮同样不落 assistant 条目（S14 判据 2）', () => {
  it('a timed-out run leaves no assistant message and keeps Failed/TIMEOUT on the row', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    await store.createConversation(conversation('conv-1', 'u1'))

    // 真的等到墙钟：任务故意比预算慢，断言的是「超时之后库里与条目流里各是什么」。
    const started = await hub.start(
      'run-timeout',
      '查报警',
      { id: 'u1' },
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
      },
      { conversationId: 'conv-1', timeoutMs: 20 }
    )
    expect(started).toBe(true)
    await hub.shutdown(5000)

    const items = await store.items('conv-1')
    const messages = items.filter((item) => item.type === 'message')
    // 那句「本轮未完成：执行出错（TIMEOUT）。」是状态文案，不是助手说的话。
    expect(messages.map((item) => item.role)).toEqual(['user'])

    const run = await store.get('run-timeout')
    expect(run?.status).toBe('Failed')
    expect(run?.errorCode).toBe('TIMEOUT')
  })
})

describe('有文字的一轮与今天一致（S14 判据 3）', () => {
  it('records the answer verbatim: no prefix, no rewriting', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('A 区 3 条'))
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: '查 A 区报警', conversationId: 'conv-1' } })
    expect(response.status).toBe(202)
    await hub.shutdown(5000)

    const messages = (await itemsOf(app, 'conv-1')).filter((item) => item.type === 'message')
    expect(messages.map((item) => [item.role, item.payload.content])).toEqual([
      ['user', '查 A 区报警'],
      ['assistant', 'A 区 3 条'],
    ])
  })
})

describe('首轮输入派生标题（S14 判据 4/5）', () => {
  it('names the conversation from the first input, once', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('好'))
    const created = await call<{ conversationId: string; title: string }>(app, 'POST', '/conversations', {})
    expect(created.status).toBe(201)
    expect(isDefaultConversationTitle(created.body.title)).toBe(true)

    const first = await call<{ runId: string }>(app, 'POST', '/runs', {
      payload: { input: '  查一下 3 号泵站 最近的报警记录  ', conversationId: created.body.conversationId },
    })
    expect(first.status).toBe(202)
    await hub.shutdown(5000)

    const after = await call<{ conversation: { title: string } }>(app, 'GET', `/conversations/${created.body.conversationId}`)
    // 折叠后 17 字，一个字符都没切掉，所以**不带**省略号（省略号只表示真的有内容被切掉）。
    expect(after.body.conversation.title).toBe('查一下 3 号泵站 最近的报警记录')

    // 第二轮不再改：标题跟着对话内容跳动，列表就没法用来找东西了。
    const second = await call<{ runId: string }>(app, 'POST', '/runs', {
      payload: { input: '那 A 区呢', conversationId: created.body.conversationId },
    })
    expect(second.status).toBe(202)
    await hub.shutdown(5000)

    const again = await call<{ conversation: { title: string } }>(app, 'GET', `/conversations/${created.body.conversationId}`)
    expect(again.body.conversation.title).toBe('查一下 3 号泵站 最近的报警记录')
  })

  it('cuts a genuinely long first input at 20 characters and appends exactly one ellipsis', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('好'))
    const created = await call<{ conversationId: string }>(app, 'POST', '/conversations', {})

    const long = '三号泵站昨天夜间的报警记录里有一条一直没有被确认的重复报警'
    const run = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: long, conversationId: created.body.conversationId } })
    expect(run.status).toBe(202)
    await hub.shutdown(5000)

    const after = await call<{ conversation: { title: string } }>(app, 'GET', `/conversations/${created.body.conversationId}`)
    const title = after.body.conversation.title
    // 真被切掉的才补省略号：前 20 字 + `…`，总数 21。
    expect(title).toBe(`${long.slice(0, 20)}…`)
    expect(title).toHaveLength(21)
  })

  it('never overwrites a title the user set', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('好'))
    await store.createConversation(conversation('conv-1', 'u1'))

    const renamed = await call<{ title: string }>(app, 'PATCH', '/conversations/conv-1', { payload: { title: '泵站复盘' } })
    expect(renamed.status).toBe(200)

    const run = await call<{ runId: string }>(app, 'POST', '/runs', { payload: { input: '查一下 3 号泵站 最近的报警记录', conversationId: 'conv-1' } })
    expect(run.status).toBe(202)
    await hub.shutdown(5000)

    const after = await call<{ conversation: { title: string } }>(app, 'GET', '/conversations/conv-1')
    // 判据 5：用户改过的名字是用户的，后续输入不许覆盖。
    expect(after.body.conversation.title).toBe('泵站复盘')
  })

  it('derives nothing from a blank input, and keeps what it cannot classify', async () => {
    const store = new MemoryRunStore()
    const { app, hub } = serve(store, answerWith('好'))
    const created = await call<{ conversationId: string; title: string }>(app, 'POST', '/conversations', {})

    const run = await call<{ runId: string }>(app, 'POST', '/runs', {
      payload: { input: '。。。', conversationId: created.body.conversationId },
    })
    expect(run.status).toBe(202)
    await hub.shutdown(5000)

    const after = await call<{ conversation: { title: string } }>(app, 'GET', `/conversations/${created.body.conversationId}`)
    // 全是标点：抹掉末尾标点后一个字也不剩，此时保持创建时的默认值，而不是把会话改成一个空名字。
    expect(isDefaultConversationTitle(after.body.conversation.title)).toBe(true)
  })
})

describe('PATCH /conversations/:id 的三段（S14 判据 6）', () => {
  it('refuses an empty title and an over-long one with invalid_title', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const empty = await call(app, 'PATCH', '/conversations/conv-1', { payload: { title: '   ' } })
    expect(empty.status).toBe(400)
    expect(empty.body).toMatchObject({ error: 'invalid_title' })

    const long = await call(app, 'PATCH', '/conversations/conv-1', { payload: { title: 'x'.repeat(101) } })
    expect(long.status).toBe(400)
    expect(long.body).toMatchObject({ error: 'invalid_title' })

    // K2 起 `{}` 归 `invalid_body`（body 必须且只能给 title 或 archived 之一）：
    // 「什么都没给」与「给了但不是合法标题」是两种调用方错误，值得分开报。
    const missing = await call(app, 'PATCH', '/conversations/conv-1', { payload: {} })
    expect(missing.status).toBe(400)
    expect(missing.body).toMatchObject({ error: 'invalid_body' })
  })

  it('answers 404 for someone else s conversation, with the same code as the detail endpoint', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call(app, 'PATCH', '/conversations/conv-1', { payload: { title: '偷改' }, headers: bob })
    // 不区分「没有这个会话」与「不归你」：区分就等于告诉调用方这个 id 存在。
    expect(response.status).toBe(404)
    expect(response.body).toEqual({ error: 'conversation_not_found' })
    expect((await store.getConversation('conv-1'))?.title).toBeUndefined()
  })

  it('renames on success and the detail endpoint shows the new title', async () => {
    const store = new MemoryRunStore()
    const { app } = serve(store)
    await store.createConversation(conversation('conv-1', 'u1'))

    const response = await call<{ conversationId: string; title: string }>(app, 'PATCH', '/conversations/conv-1', {
      payload: { title: '  3 号泵站复盘  ' },
    })
    expect(response.status).toBe(200)
    // 回的是落库后那一份（去空白之后），不是请求里的原文。
    expect(response.body).toEqual({ conversationId: 'conv-1', title: '3 号泵站复盘' })

    const detail = await call<{ conversation: { title: string } }>(app, 'GET', '/conversations/conv-1')
    expect(detail.body.conversation.title).toBe('3 号泵站复盘')
  })
})

describe('标题规则是纯函数（S14 判据 4 的可单测部分）', () => {
  it('collapses whitespace, cuts at 20 characters and appends an ellipsis only when it cut', () => {
    // 折叠后 17 字：没切掉任何东西，所以不带省略号。
    expect(conversationTitleFromInput('  查一下 3 号泵站 最近的报警记录  ')).toBe('查一下 3 号泵站 最近的报警记录')
    expect(conversationTitleFromInput('查一下')).toBe('查一下')
    expect(conversationTitleFromInput('一二三四五六七八九十一二三四五六七八九十')).toBe('一二三四五六七八九十一二三四五六七八九十')
    expect(conversationTitleFromInput('一二三四五六七八九十一二三四五六七八九十多一句')).toBe('一二三四五六七八九十一二三四五六七八九十…')
    // 折叠后才算长：首尾空白不算「被切掉的内容」。
    expect(conversationTitleFromInput('  一二三四五六七八九十一二三四五六七八九十  ')).toBe('一二三四五六七八九十一二三四五六七八九十')
    // 截断处是句读时先抹掉再补省略号：`…。` 看起来像原文本来就这么写。
    expect(conversationTitleFromInput('一二三四五六七八九十一二三四五六七八九，还有')).toBe('一二三四五六七八九十一二三四五六七八九…')
    expect(conversationTitleFromInput('   ')).toBeUndefined()
  })

  it('K3: falls back to the last break inside the cut instead of splitting a parameter in half', () => {
    // J1：切口正好落在 `sn=` 中间——按码点硬切出来的后半截是参数，对用户没有信息量。
    expect(conversationTitleFromInput('新增一台测试设备，sn=DEMO-2026-0001')).toBe('新增一台测试设备…')
    // J2：同一形状，换成动词句。
    expect(conversationTitleFromInput('把刚才那台演示设备删掉，sn=DEMO-0001')).toBe('把刚才那台演示设备删掉…')
    // 两个断点都在窗口里：取**最后**一个（「先说结论，三号泵站」是完整一句），
    // 取第一个会只剩「先说结论」——那才需要 8 码点下限兜底。
    expect(conversationTitleFromInput('先说结论，三号泵站，sn=DEMO-2026-0001')).toBe('先说结论，三号泵站…')
    // J3：没有分隔符就没有断点可回，仍按 20 码点硬切。
    expect(conversationTitleFromInput('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十')).toBe('一二三四五六七八九十一二三四五六七八九十…')
    // J4：断点在第三个字符上，回落只剩「好的」这种没有信息量的片段 → 放弃回落，回到硬截。
    expect(conversationTitleFromInput('好的，帮我查一下三号泵站最近七天的报警趋势')).toBe('好的，帮我查一下三号泵站最近七天的报警趋…')
    // J5：正好 20 码点（10 + `，` + 9）、一个字符都没切掉 → 不补省略号，也不回落（没被切就没有断点）。
    expect(conversationTitleFromInput('一二三四五六七八九十，一二三四五六七八九')).toBe('一二三四五六七八九十，一二三四五六七八九')
    // J6：全空白仍然是 undefined。
    expect(conversationTitleFromInput('   ')).toBeUndefined()
  })

  it('recognises only the shape POST /conversations mints as a default title', () => {
    expect(isDefaultConversationTitle(defaultConversationTitle(new Date('2026-12-11T03:04:05Z')))).toBe(true)
    expect(isDefaultConversationTitle('新会话 2026-12-11 03:04')).toBe(true)
    expect(isDefaultConversationTitle('新会话 2026-12-11')).toBe(false)
    expect(isDefaultConversationTitle('泵站复盘')).toBe(false)
    expect(isDefaultConversationTitle(undefined)).toBe(false)
  })
})

describe('两个 store 都会改名（S14 判据 6 的存储层）', () => {
  it('memory: hits return true, unknown ids return false', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1', 'u1'))
    expect(await store.renameConversation('conv-1', '新名字', 'u1')).toBe(true)
    expect((await store.getConversation('conv-1'))?.title).toBe('新名字')
    expect(await store.renameConversation('conv-missing', '新名字', 'u1')).toBe(false)
  })

  it('sqlite: a single UPDATE lands on disk and survives a reopen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-s14-'))
    tempDirs.push(dir)
    const path = join(dir, 'runs.db')

    const store = new SqliteRunStore(path)
    try {
      await store.createConversation(conversation('conv-1', 'u1'))
      expect(await store.renameConversation('conv-1', '3 号泵站复盘', 'u1')).toBe(true)
      expect(await store.renameConversation('conv-missing', 'x', 'u1')).toBe(false)
    } finally {
      store.close()
    }

    const reopened = new SqliteRunStore(path)
    try {
      expect((await reopened.getConversation('conv-1'))?.title).toBe('3 号泵站复盘')
    } finally {
      reopened.close()
    }
  })
})
