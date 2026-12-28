import { describe, expect, it, vi } from 'vitest'

import { createLodestarClient } from '../../src/index.js'

import { CONVERSATION_ID, T0, T1, headersOf, json } from '../support/unit/client-fixtures.js'

describe('client product surface', () => {
  it('reads capabilities live and strips internal fields from the catalog and tools', async () => {
    let headerCalls = 0
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          tools: [
            {
              name: 'alarm.query',
              title: '查询报警',
              kind: 'business.query',
              internalFlag: 'must-not-leak',
              ui: { card: 'table', title: '报警卡片', anyDisplayKey: 'kept' },
            },
          ],
          capset: 'internal-capset',
          diagnostics: [{ reason: 'internal' }],
        })
      )
      .mockResolvedValueOnce(json({ tools: [{ name: 'alarm.query', title: '第二份目录', kind: 'business.query' }] }))
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: fetchMock,
      headers: async () => ({ Authorization: `token-${++headerCalls}` }),
    })

    const first = await client.capabilities()
    const second = await client.capabilities()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(headerCalls).toBe(2)
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).get('authorization')).toBe('token-1')
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('authorization')).toBe('token-2')
    expect(first).toEqual({
      tools: [{ name: 'alarm.query', title: '查询报警', kind: 'business.query', ui: { card: 'table', title: '报警卡片', anyDisplayKey: 'kept' } }],
    })
    expect(Object.keys(first.tools[0] ?? {}).sort()).toEqual(['kind', 'name', 'title', 'ui'])
    expect(second.tools[0]?.title).toBe('第二份目录')
    expect(JSON.stringify(first)).not.toMatch(/capset|diagnostics|internalFlag|must-not-leak/)
  })

  it('keeps only safe frozen enum labels for declared scalar values', async () => {
    const labels = Object.fromEntries([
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
                  enumLabels: labels,
                },
              },
            },
          },
        ],
      })
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const level = (await client.capabilities()).tools[0]?.inputSchema?.properties?.level?.enumLabels

    expect(Object.keys(level ?? {}).sort()).toEqual(['2', 'high', 'low', 'true'])
    expect(level?.low).toBe('低')
    expect(level?.high).toBe('高 <b>纯文本</b>')
    expect(level?.['2']).toBe('数字二')
    expect(level?.true).toBe('布尔真')
    expect(Object.hasOwn(level ?? {}, 'constructor')).toBe(false)
    expect(Object.hasOwn(level ?? {}, '__proto__')).toBe(false)
    expect(Object.getPrototypeOf(level)).toBeNull()
    expect(Object.isFrozen(level)).toBe(true)
  })

  it('lists and reads conversations without exposing ownership or internal rows', async () => {
    const summary = {
      id: CONVERSATION_ID,
      title: '设备巡检',
      createdAt: T0,
      updatedAt: T1,
      pendingApprovalCount: 1,
      pendingInputCount: 2,
      pendingWaitCount: 3,
      archivedAt: T1,
      origin: 'internal',
      actor_id: 'u1',
    }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ items: [summary], nextCursor: 'drop' }))
      .mockResolvedValueOnce(json({ conversation: { ...summary, activeRunId: 'run-active', origin: 'internal', actorId: 'u1' }, actorId: 'u1' }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const listed = await client.listConversations({ limit: 25, includeArchived: true })
    const detail = await client.getConversation(CONVERSATION_ID)

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.test/conversations?limit=25&includeArchived=true')
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`https://example.test/conversations/${CONVERSATION_ID}`)
    const publicSummary = {
      id: CONVERSATION_ID,
      title: '设备巡检',
      createdAt: T0,
      updatedAt: T1,
      pendingApprovalCount: 1,
      pendingInputCount: 2,
      pendingWaitCount: 3,
      archivedAt: T1,
    }
    expect(listed).toEqual({ items: [publicSummary] })
    expect(detail).toEqual({ conversation: { ...publicSummary, activeRunId: 'run-active' } })
    expect(JSON.stringify([listed, detail])).not.toMatch(/origin|actor_id|actorId|nextCursor/)
  })

  it('creates conversations with the exact optional-title payload and strips internal receipt fields', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '新会话', createdAt: T0, origin: 'internal' }, 201))
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '带标题', createdAt: T0 }, 201))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const bare = await client.createConversation()
    const titled = await client.createConversation({ title: '带标题' })

    expect(bare).toEqual({ conversationId: CONVERSATION_ID, title: '新会话', createdAt: T0 })
    expect(titled.title).toBe('带标题')
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST')
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.test/conversations')
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{}')
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ title: '带标题' }))
  })

  it('renames and archives conversations with explicit payloads and public receipts', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, title: '新名字', actorId: 'u1' }))
      .mockResolvedValueOnce(json({ conversationId: CONVERSATION_ID, archivedAt: T1, origin: 'internal' }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const renamed = await client.renameConversation(CONVERSATION_ID, '新名字')
    const archived = await client.archiveConversation(CONVERSATION_ID, true)

    expect(renamed).toEqual({ conversationId: CONVERSATION_ID, title: '新名字' })
    expect(archived).toEqual({ conversationId: CONVERSATION_ID, archivedAt: T1 })
    expect(fetchMock.mock.calls.map((call) => call[1]?.method)).toEqual(['PATCH', 'PATCH'])
    expect(fetchMock.mock.calls.map((call) => call[1]?.body)).toEqual([JSON.stringify({ title: '新名字' }), JSON.stringify({ archived: true })])
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`https://example.test/conversations/${CONVERSATION_ID}`)
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`https://example.test/conversations/${CONVERSATION_ID}`)
  })

  it('B1 resumeRunCredentials posts the narrow request with idempotency and validates its response', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ runId: 'run_cc', accepted: true }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const result = await client.resumeRunCredentials('run_cc', { idempotencyKey: 'idem-resume' })
    expect(result).toEqual({ runId: 'run_cc', accepted: true })
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.test/runs/run_cc/reauthorize')
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST')
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ kind: 'resume-credentials' })
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).get('idempotency-key')).toBe('idem-resume')
  })

  it('B1 keeps the legacy reauthorizeRun request/response contract unchanged', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      json({ runId: 'run_cc', blockId: `blk_${'a'.repeat(32)}`, requestRevision: 1, acceptedRevision: 2, deadline: T0 })
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const result = await client.reauthorizeRun('run_cc', { blockId: `blk_${'a'.repeat(32)}`, requestRevision: 1 }, { idempotencyKey: 'idem-old' })
    expect(result).toEqual({
      runId: 'run_cc',
      blockId: `blk_${'a'.repeat(32)}`,
      requestRevision: 1,
      acceptedRevision: 2,
      deadline: T0,
    })
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ blockId: `blk_${'a'.repeat(32)}`, requestRevision: 1 })
  })
})
