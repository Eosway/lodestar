import { describe, expect, it, vi } from 'vitest'

import { LodestarError, createLodestarClient } from '../../src/index.js'

import { T0, T1, W6_CONVERSATION_ID as CONVERSATION_ID, headersOf, json, summary } from '../support/unit/client-fixtures.js'

describe('LodestarClient W6 product surface N10-N14', () => {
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
    expect(Object.keys(bare).sort()).toEqual(['conversationId', 'createdAt', 'title'])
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
    expect(Object.keys(archived).sort()).toEqual(['archivedAt', 'conversationId'])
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
