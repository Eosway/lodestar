import { describe, expect, it, vi } from 'vitest'

import { LodestarError, createLodestarClient } from '../../src/index.js'

const T0 = '2026-12-18T00:00:00.000Z'
const T1 = '2026-12-18T00:00:01.000Z'
const CONVERSATION_ID = 'conv_opaque_w6'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

function summary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CONVERSATION_ID,
    title: '设备巡检',
    createdAt: T0,
    updatedAt: T1,
    pendingApprovalCount: 1,
    pendingInputCount: 2,
    pendingWaitCount: 3,
    ...overrides,
  }
}

function catalog(toolTitle = '查询报警'): Record<string, unknown> {
  return {
    capset: 'internal-capset-must-not-leak',
    writeTools: 'on',
    withheld: [{ tool: 'secret.tool', reason: 'internal' }],
    diagnostics: [{ kind: 'degraded', reason: 'internal' }],
    tools: [
      {
        name: 'alarm.query',
        title: toolTitle,
        kind: 'business.query',
        internalFlag: 'must-not-leak',
        ui: { card: 'table', title: '报警卡片', anyDisplayKey: 'kept-by-ui-contract' },
        inputSchema: {
          type: 'object',
          title: 'root-unknown-field',
          evilRoot: true,
          properties: {
            alarmId: {
              type: 'string',
              title: '报警编号',
              secretField: 'must-not-leak',
              enum: ['A-1', 'B-2'],
              default: 'A-1',
              additionalProperties: false,
              required: ['nested'],
              properties: { nested: { type: 'string', extraNested: 'drop' } },
            },
          },
          required: ['alarmId'],
          additionalProperties: false,
        },
      },
    ],
  }
}

describe('LodestarClient W6 product surface N10-N14', () => {
  it('reads N14 capabilities on every call, drops unknown fields, and keeps live headers', async () => {
    let headerCall = 0
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(catalog('查询报警')))
      .mockResolvedValueOnce(json(catalog('第二份目录')))
    const client = createLodestarClient({
      baseUrl: 'http://lodestar.test/agent-api/',
      fetch: fetchMock,
      headers: async () => {
        headerCall += 1
        return { Authorization: `token-${headerCall}`, 'X-Lodestar-Id': 'actor-1', 'X-Lodestar-Name': 'Zhang San' }
      },
    })

    const first = await client.capabilities()
    const second = await client.capabilities()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://lodestar.test/agent-api/capabilities')
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('GET')
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).get('authorization')).toBe('token-1')
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('authorization')).toBe('token-2')
    expect(headerCall).toBe(2)
    expect(first.tools[0]?.title).toBe('查询报警')
    expect(second.tools[0]?.title).toBe('第二份目录')
    expect(first).not.toBe(second)
    expect(first).toMatchObject({
      tools: [
        {
          name: 'alarm.query',
          title: '查询报警',
          kind: 'business.query',
          ui: { card: 'table', title: '报警卡片', anyDisplayKey: 'kept-by-ui-contract' },
          inputSchema: {
            type: 'object',
            properties: {
              alarmId: {
                type: 'string',
                title: '报警编号',
                enum: ['A-1', 'B-2'],
                default: 'A-1',
                additionalProperties: false,
                required: ['nested'],
                properties: { nested: { type: 'string' } },
              },
            },
            required: ['alarmId'],
            additionalProperties: false,
          },
        },
      ],
    })
    expect(Object.keys(first)).toEqual(['tools'])
    expect(Object.keys(first.tools[0] ?? {})).toEqual(['name', 'title', 'kind', 'ui', 'inputSchema'])
    expect(JSON.stringify(first)).not.toMatch(/capset|writeTools|withheld|diagnostics|internalFlag|evilRoot|secretField/)
  })

  it('keeps valid enumLabels with safe own keys and drops invalid or unlisted labels', async () => {
    const levelLabels = Object.fromEntries([
      ['low', '低'],
      ['high', '高 <b>纯文本</b>'],
      ['2', '数字二'],
      ['true', '布尔真'],
      ['constructor', '不得写入'],
      ['__proto__', '不得写入'],
      ['prototype', '不得写入'],
      ['ghost', '不在枚举'],
      ['bad-newline', '换\n行'],
      ['bad-long', 'x'.repeat(65)],
      ['bad-zero-width', '零\u200b宽'],
    ])
    const modeLabels = Object.fromEntries([
      ['ok', '可用'],
      ['constructor', '构造器标签'],
    ])
    const fetchMock = vi.fn<typeof fetch>(async () =>
      json({
        tools: [
          {
            name: 'alarm.query',
            title: '查询报警',
            kind: 'business.query',
            inputSchema: {
              type: 'object',
              properties: {
                level: {
                  type: 'string',
                  enum: ['low', 'high', 2, true, 'constructor', '__proto__', 'prototype', 'bad-newline', 'bad-long', 'bad-zero-width'],
                  enumLabels: levelLabels,
                },
                mode: { type: 'string', enum: ['ok', 'constructor'], enumLabels: modeLabels },
                unlabelled: { type: 'string', enum: ['x'], enumLabels: { missing: '不在枚举', x: 'x'.repeat(65) } },
              },
              required: ['level'],
            },
          },
        ],
      })
    )
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    const catalogView = await client.capabilities()
    const properties = catalogView.tools[0]?.inputSchema?.properties
    const level = properties?.level?.enumLabels
    const mode = properties?.mode?.enumLabels

    expect(level).toBeDefined()
    expect(Object.keys(level ?? {}).sort()).toEqual(['2', 'high', 'low', 'true'])
    expect(level?.low).toBe('低')
    expect(level?.high).toBe('高 <b>纯文本</b>')
    expect(level?.['2']).toBe('数字二')
    expect(level?.true).toBe('布尔真')
    expect(Object.prototype.hasOwnProperty.call(level, 'constructor')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(level, '__proto__')).toBe(false)
    expect(Object.getPrototypeOf(level)).toBeNull()
    expect(Object.isFrozen(level)).toBe(true)
    expect(Object.getOwnPropertyDescriptor(level, 'low')).toMatchObject({ writable: false, configurable: false, enumerable: true })
    expect(Object.keys(mode ?? {})).toEqual(['ok'])
    expect(mode?.ok).toBe('可用')
    expect(properties?.unlabelled).not.toHaveProperty('enumLabels')
  })

  it('drops empty and whitespace-only enumLabels while preserving valid original labels', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      json({
        tools: [
          {
            name: 'alarm.query',
            title: '查询报警',
            kind: 'business.query',
            inputSchema: {
              type: 'object',
              properties: {
                level: {
                  type: 'integer',
                  enum: [1, 2, 0],
                  enumLabels: { '1': '正常', '2': '   ', '0': '' },
                },
                spaced: {
                  type: 'string',
                  enum: ['a', 'b'],
                  enumLabels: { a: '\u3000', b: '\t' },
                },
                allInvalid: {
                  type: 'string',
                  enum: ['x', 'y'],
                  enumLabels: { x: 'x'.repeat(65), y: '零\u200b宽' },
                },
                labelled: {
                  type: 'string',
                  enum: ['a', 'b'],
                  enumLabels: { a: '普通', b: '  普通  ' },
                },
              },
            },
          },
        ],
      })
    )
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    const properties = (await client.capabilities()).tools[0]?.inputSchema?.properties
    const level = properties?.level?.enumLabels
    const labelled = properties?.labelled?.enumLabels

    expect(Object.keys(level ?? {})).toEqual(['1'])
    expect(level?.['1']).toBe('正常')
    expect(properties?.spaced).not.toHaveProperty('enumLabels')
    expect(properties?.allInvalid).not.toHaveProperty('enumLabels')
    expect(Object.keys(labelled ?? {})).toEqual(['a', 'b'])
    expect(labelled?.a).toBe('普通')
    expect(labelled?.b).toBe('  普通  ')
    expect(Object.getPrototypeOf(level)).toBeNull()
    expect(Object.isFrozen(level)).toBe(true)
  })

  it('reads identity headers fresh for every product-surface method instead of caching them', async () => {
    let headerCall = 0
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ tools: [] }))
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '新会话', createdAt: T0 }, 201))
      .mockResolvedValueOnce(json({ items: [] }))
      .mockResolvedValueOnce(json({ conversation: summary() }))
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '改名' }))
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, archivedAt: T1 }))
    const client = createLodestarClient({
      baseUrl: 'http://lodestar.test',
      fetch: fetchMock,
      headers: async () => {
        headerCall += 1
        return { Authorization: `token-${headerCall}`, 'X-Lodestar-Id': 'actor-1', 'X-Lodestar-Name': 'Zhang San' }
      },
    })

    await client.capabilities()
    await client.createConversation({ title: '新会话' })
    await client.listConversations()
    await client.getConversation(CONVERSATION_ID)
    await client.renameConversation(CONVERSATION_ID, '改名')
    await client.archiveConversation(CONVERSATION_ID, true)

    expect(headerCall).toBe(6)
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(fetchMock.mock.calls.map((call) => headersOf(call[1]).get('authorization'))).toEqual([
      'token-1',
      'token-2',
      'token-3',
      'token-4',
      'token-5',
      'token-6',
    ])
    expect(fetchMock.mock.calls.every((call) => headersOf(call[1]).get('x-lodestar-id') === 'actor-1')).toBe(true)
  })

  it('creates a conversation with optional title only and sanitizes the N10 receipt', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '新会话', createdAt: T0, origin: 'internal', actor_id: 'u1' }, 201))
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '带标题', createdAt: T0 }, 201))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    const bare = await client.createConversation()
    const titled = await client.createConversation({ title: '带标题' })

    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST')
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://lodestar.test/conversations')
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{}')
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ title: '带标题' }))
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('content-type')).toBe('application/json')
    expect(bare).toEqual({ conversationId: CONVERSATION_ID, title: '新会话', createdAt: T0 })
    expect(Object.keys(bare)).toEqual(['conversationId', 'title', 'createdAt'])
    expect(titled.title).toBe('带标题')
  })

  it('lists conversations with only explicit query parameters and sanitized summary fields', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ items: [summary({ archivedAt: T1, origin: 'internal', actor_id: 'u1' })], nextCursor: 'must-drop' }))
      .mockResolvedValueOnce(json({ items: [summary({ id: 'conv_2', title: '已归档' })] }))
      .mockResolvedValueOnce(json({ items: [] }))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    const listed = await client.listConversations()
    const filtered = await client.listConversations({ limit: 25, includeArchived: true })
    const archivedOnly = await client.listConversations({ includeArchived: false })

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://lodestar.test/conversations')
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('http://lodestar.test/conversations?limit=25&includeArchived=true')
    expect(String(fetchMock.mock.calls[2]?.[0])).toBe('http://lodestar.test/conversations?includeArchived=false')
    expect(fetchMock.mock.calls.every((call) => call[1]?.method === 'GET')).toBe(true)
    expect(listed.items[0]).toEqual({
      id: CONVERSATION_ID,
      title: '设备巡检',
      createdAt: T0,
      updatedAt: T1,
      pendingApprovalCount: 1,
      pendingInputCount: 2,
      pendingWaitCount: 3,
      archivedAt: T1,
    })
    expect(Object.keys(listed)).toEqual(['items'])
    expect(JSON.stringify(listed)).not.toMatch(/origin|actor_id|nextCursor/)
    expect(filtered.items).toHaveLength(1)
    expect(archivedOnly.items).toEqual([])
  })

  it('reads N12 conversation detail and keeps activeRunId only when present', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ conversation: { ...summary(), activeRunId: 'run-active-2', origin: 'internal', actorId: 'u1' }, actorId: 'u1' }))
      .mockResolvedValueOnce(json({ conversation: { ...summary({ id: 'conv_idle' }), activeRunId: null } }))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    const active = await client.getConversation(CONVERSATION_ID)
    await expect(client.getConversation('conv_idle')).rejects.toMatchObject({ code: 'HTTP_ERROR' })
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`http://lodestar.test/conversations/${CONVERSATION_ID}`)
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('GET')
    expect(active).toEqual({
      conversation: {
        id: CONVERSATION_ID,
        title: '设备巡检',
        createdAt: T0,
        updatedAt: T1,
        pendingApprovalCount: 1,
        pendingInputCount: 2,
        pendingWaitCount: 3,
        activeRunId: 'run-active-2',
      },
    })
    expect(Object.keys(active)).toEqual(['conversation'])
    expect(Object.keys(active.conversation)).not.toContain('origin')
    expect(Object.keys(active.conversation)).not.toContain('actorId')
  })

  it('renames a conversation through PATCH with only title in the body', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '新名字', origin: 'internal', archived_at: T1 }))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    const renamed = await client.renameConversation(CONVERSATION_ID, '新名字')

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`http://lodestar.test/conversations/${CONVERSATION_ID}`)
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('PATCH')
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ title: '新名字' }))
    expect(renamed).toEqual({ conversationId: CONVERSATION_ID, title: '新名字' })
    expect(Object.keys(renamed)).toEqual(['conversationId', 'title'])
  })

  it('archives and unarchives through PATCH with only archived in the body', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, archivedAt: T1, origin: 'internal' }))
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, archivedAt: null, extra: true }))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    const archived = await client.archiveConversation(CONVERSATION_ID, true)
    await expect(client.archiveConversation(CONVERSATION_ID, false)).rejects.toMatchObject({ code: 'HTTP_ERROR' })

    expect(fetchMock.mock.calls.map((call) => call[1]?.method)).toEqual(['PATCH', 'PATCH'])
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ archived: true }))
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ archived: false }))
    expect(archived).toEqual({ conversationId: CONVERSATION_ID, archivedAt: T1 })
    expect(Object.keys(archived)).toEqual(['conversationId', 'archivedAt'])
  })

  it('passes through 401 and 404/409 errors and exposes no generic request method', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(json({ error: 'conversation_not_found' }, 404))
      .mockResolvedValueOnce(json({ error: 'w6_unknown_code', message: 'conflict' }, 409))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })

    expect('request' in client).toBe(false)
    await expect(client.capabilities()).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 })
    await expect(client.getConversation(CONVERSATION_ID)).rejects.toMatchObject({ code: 'conversation_not_found', status: 404 })
    await expect(client.renameConversation(CONVERSATION_ID, 'x')).rejects.toMatchObject({
      code: 'CONFLICT',
      status: 409,
      details: { error: 'w6_unknown_code', message: 'conflict' },
    })
    await expect(client.capabilities()).rejects.toBeInstanceOf(LodestarError)
  })

  it('fetch failures map to NETWORK_ERROR without leaking request headers or bodies', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError('socket closed with secret header')
    })
    const client = createLodestarClient({
      baseUrl: 'http://lodestar.test',
      fetch: fetchMock,
      headers: async () => ({ Authorization: 'secret-token-must-not-leak' }),
    })

    await expect(client.archiveConversation(CONVERSATION_ID, true)).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    const caught = await client.archiveConversation(CONVERSATION_ID, true).catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(LodestarError)
    expect((caught as LodestarError).message).not.toContain('secret-token-must-not-leak')
    expect((caught as LodestarError).details).toBeUndefined()
  })
})
