import { describe, expect, it, vi } from 'vitest'

import { createLodestarClient } from '../../src/index.js'

import { T0, T1, W6_CONVERSATION_ID as CONVERSATION_ID, catalog, headersOf, json, summary } from '../support/unit/client-fixtures.js'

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
    expect(Object.keys(first.tools[0] ?? {}).sort()).toEqual(['inputSchema', 'kind', 'name', 'title', 'ui'])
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
})
