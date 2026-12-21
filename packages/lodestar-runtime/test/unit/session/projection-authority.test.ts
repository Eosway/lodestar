import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import type { AssistantMessage, SystemMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'

import {
  createAssistantMessageEntry,
  createSystemRevisionEntry,
  createToolResultEntry,
  createUserInputEntry,
  diffSystemRevision,
  measureProjectionMessagesBytes,
  projectSessionEntries,
  toSessionEntryView,
  type AssistantMessageEntry,
  type AssistantToolCallInput,
  type ProjectionConfig,
  type SessionEntry,
  type UserInputEntry,
} from '../../../src/index.js'

const SECTION_IDENTITY = '你是 Lodestar 企业运行助手：只依据已提交事实回答。'
const SECTION_ROUTING = '当前路由：{"capset":"equipment","routes":["device.query","device.add"]}'
const SECTION_CAPABILITY = '工具使用遵循注册表声明；不执行未装载工具。'

function base(seq: number, conversationId = 'conv_1'): { id: string; conversationId: string; seq: number; createdAt: string } {
  return { id: `ent_${seq}`, conversationId, seq, createdAt: new Date(Date.UTC(2026, 11, 18, 0, 0, seq)).toISOString() }
}

function makeConfig(overrides: Partial<ProjectionConfig> = {}): ProjectionConfig {
  return {
    systemSections: [
      { id: 'capability.guidance', order: 3, content: SECTION_CAPABILITY },
      { id: 'identity.governance', order: 1, content: SECTION_IDENTITY },
      { id: 'routing.current', order: 2, content: SECTION_ROUTING },
    ],
    toolLoadout: [
      {
        name: 'device.query',
        kind: 'business.query',
        description: '查询设备',
        parameters: { type: 'object', properties: { deviceId: { type: 'string' } } },
      },
      {
        name: 'device.add',
        kind: 'business.command',
        description: '新增设备',
        parameters: { type: 'object', properties: { deviceId: { type: 'string' }, name: { type: 'string' } } },
      },
    ],
    budget: { maxContextBytes: 1_000_000 },
    model: { model: 'deepseek-chat', provider: 'deepseek', api: 'openai-completions' },
    ...overrides,
  }
}

function userEntry(seq: number, text: string): UserInputEntry {
  return createUserInputEntry({ ...base(seq), text })
}

function assistantEntry(seq: number, text: string, toolCalls: readonly AssistantToolCallInput[] = []): AssistantMessageEntry {
  return createAssistantMessageEntry({ ...base(seq), text, toolCalls, attempt: 1 })
}

function conversationFixture(): SessionEntry[] {
  return [
    userEntry(1, '请检查并新增设备 D-1'),
    createAssistantMessageEntry({
      ...base(2),
      attempt: 1,
      text: '先查询再新增。',
      toolCalls: [
        { operationId: 'op_1', toolCallId: 'call_1', toolName: 'device.query', toolKind: 'business.query', arguments: { deviceId: 'D-1' } },
        {
          operationId: 'op_2',
          toolCallId: 'call_2',
          toolName: 'device.add',
          toolKind: 'business.command',
          arguments: { deviceId: 'D-1', name: '水泵', password: 'ADD_PASSWORD_CANARY' },
        },
      ],
      privateState: {
        reasoning: 'PROJ_REASONING_CANARY',
        thinkingSignature: 'PROJ_SIGNATURE_CANARY',
        encrypted_content: 'PROJ_ENCRYPTED_CANARY',
      },
    }),
    createToolResultEntry({
      ...base(3),
      operationId: 'op_1',
      status: 'succeeded',
      text: '设备查询成功：D-1',
      chart: { kind: 'bar', title: '设备状态', x: ['D-1'], series: [{ name: '状态', y: [1] }] },
    }),
    createToolResultEntry({ ...base(4), operationId: 'op_2', status: 'succeeded', text: '新增成功' }),
    assistantEntry(5, '已新增设备 D-1。'),
    userEntry(6, '再查一次状态'),
  ]
}

describe('W1b deterministic pure projection snapshot', () => {
  it('reproduces the exact system section order, tool list and model messages byte-for-byte', () => {
    const entries = conversationFixture()
    const config = makeConfig()
    const beforeEntries = JSON.stringify(entries)
    const first = projectSessionEntries(entries, config)
    const second = projectSessionEntries(entries, config)
    expect(JSON.stringify(entries)).toBe(beforeEntries)
    expect(first.kind).toBe('complete')
    expect(second.kind).toBe('complete')
    if (first.kind !== 'complete' || second.kind !== 'complete') return
    expect(JSON.stringify(second.snapshot)).toBe(JSON.stringify(first.snapshot))
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    expect(first.signal).toBe('projected')
    expect(first.bytes).toBe(measureProjectionMessagesBytes(first.snapshot.messages))
    expect(first.bytes).toBeLessThanOrEqual(first.maxContextBytes)

    const { snapshot } = first
    expect(snapshot.systemSections).toEqual([
      { id: 'identity.governance', order: 1, content: SECTION_IDENTITY },
      { id: 'routing.current', order: 2, content: SECTION_ROUTING },
      { id: 'capability.guidance', order: 3, content: SECTION_CAPABILITY },
    ])
    expect(snapshot.system).toBe([SECTION_IDENTITY, SECTION_ROUTING, SECTION_CAPABILITY].join('\n\n'))
    expect(snapshot.tools.map((tool) => tool.name)).toEqual(['device.add', 'device.query'])
    expect(snapshot.model).toEqual({ model: 'deepseek-chat', provider: 'deepseek', api: 'openai-completions' })

    const system = snapshot.messages[0] as SystemMessage
    expect(system).toEqual({
      role: 'system',
      content: '',
      sections: {
        'identity.governance': SECTION_IDENTITY,
        'routing.current': SECTION_ROUTING,
        'capability.guidance': SECTION_CAPABILITY,
      },
      toolsAdded: snapshot.tools,
      timestamp: 0,
    })
    expect(Object.keys(system.sections ?? {})).toEqual(['identity.governance', 'routing.current', 'capability.guidance'])
    expect(system.toolsAdded?.map((tool) => tool.name)).toEqual(['device.add', 'device.query'])

    expect(snapshot.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'toolResult', 'toolResult', 'assistant', 'user'])
    const firstUser = snapshot.messages[1] as UserMessage
    expect(firstUser.content).toBe('请检查并新增设备 D-1')
    expect(firstUser.timestamp).toBe(Date.parse(base(1).createdAt))

    const assistantWithCalls = snapshot.messages[2] as AssistantMessage
    expect(assistantWithCalls.api).toBe('lodestar-projection')
    expect(assistantWithCalls.provider).toBe('lodestar')
    expect(assistantWithCalls.model).toBe('projection')
    expect(assistantWithCalls.stopReason).toBe('stop')
    expect(assistantWithCalls.usage).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })
    expect(assistantWithCalls.timestamp).toBe(Date.parse(base(2).createdAt))
    expect(assistantWithCalls.content).toEqual([
      { type: 'text', text: '先查询再新增。' },
      { type: 'toolCall', id: 'call_1', name: 'device.query', arguments: { deviceId: 'D-1' } },
      { type: 'toolCall', id: 'call_2', name: 'device.add', arguments: { deviceId: 'D-1', name: '水泵', password: '***' } },
    ])

    const queryResult = snapshot.messages[3] as ToolResultMessage
    expect(queryResult).toEqual({
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'device.query',
      content: [{ type: 'text', text: '设备查询成功：D-1' }],
      isError: false,
      timestamp: Date.parse(base(3).createdAt),
    })
    const addResult = snapshot.messages[4] as ToolResultMessage
    expect(addResult).toMatchObject({
      role: 'toolResult',
      toolCallId: 'call_2',
      toolName: 'device.add',
      content: [{ type: 'text', text: '新增成功' }],
      isError: false,
    })
    expect(Object.keys(addResult)).not.toContain('details')

    const finalAssistant = snapshot.messages[5] as AssistantMessage
    expect(finalAssistant.content).toEqual([{ type: 'text', text: '已新增设备 D-1。' }])
    const currentUser = snapshot.messages[6] as UserMessage
    expect(currentUser.content).toBe('再查一次状态')
    expect(currentUser.timestamp).toBe(Date.parse(base(6).createdAt))

    const serialized = JSON.stringify(snapshot)
    expect(serialized).not.toMatch(
      /PROJ_REASONING_CANARY|PROJ_SIGNATURE_CANARY|PROJ_ENCRYPTED_CANARY|ADD_PASSWORD_CANARY|privateState|thinkingSignature|encrypted_content/
    )
    expect(serialized).not.toContain('"chart"')
    expect(serialized).not.toContain('"details"')

    // 配置数组顺序不影响快照；同一输入逐字节可复现。
    const shuffled = makeConfig({
      systemSections: [...config.systemSections].reverse(),
      toolLoadout: [...config.toolLoadout].reverse(),
    })
    const third = projectSessionEntries(entries, shuffled)
    expect(third.kind).toBe('complete')
    if (third.kind === 'complete') {
      expect(Buffer.from(JSON.stringify(third.snapshot), 'utf8')).toEqual(Buffer.from(JSON.stringify(snapshot), 'utf8'))
    }
  })

  it('changes only rule-allowed sections/tools and records only deltas', () => {
    const entries: SessionEntry[] = [userEntry(1, '你好'), assistantEntry(2, '你好，请问需要什么帮助？'), userEntry(3, '继续')]
    const configA = makeConfig()
    const configRouteChanged = makeConfig({
      systemSections: configA.systemSections.map((section) =>
        section.id === 'routing.current' ? { ...section, content: '当前路由：{"capset":"equipment","routes":["device.add"]}' } : section
      ),
      toolLoadout: configA.toolLoadout.filter((tool) => tool.name !== 'device.query'),
    })
    const a = projectSessionEntries(entries, configA)
    const b = projectSessionEntries(entries, configRouteChanged)
    expect(a.kind).toBe('complete')
    expect(b.kind).toBe('complete')
    if (a.kind !== 'complete' || b.kind !== 'complete') return
    expect(JSON.stringify(b.snapshot.systemSections[0])).toBe(JSON.stringify(a.snapshot.systemSections[0]))
    expect(JSON.stringify(b.snapshot.systemSections[2])).toBe(JSON.stringify(a.snapshot.systemSections[2]))
    expect(a.snapshot.system.startsWith(`${SECTION_IDENTITY}\n\n`)).toBe(true)
    expect(b.snapshot.system.startsWith(`${SECTION_IDENTITY}\n\n`)).toBe(true)
    expect(b.snapshot.system).not.toBe(a.snapshot.system)
    expect(b.snapshot.system).toContain('"routes":["device.add"]')
    expect(b.snapshot.system).not.toContain('"routes":["device.query","device.add"]')
    expect(a.snapshot.systemSections.map((section) => section.id)).toEqual(['identity.governance', 'routing.current', 'capability.guidance'])
    expect(b.snapshot.systemSections.map((section) => section.id)).toEqual(['identity.governance', 'routing.current', 'capability.guidance'])
    expect(a.snapshot.tools.map((tool) => tool.name)).toEqual(['device.add', 'device.query'])
    expect(b.snapshot.tools.map((tool) => tool.name)).toEqual(['device.add'])
    expect(JSON.stringify((a.snapshot.messages as unknown[]).slice(1))).toBe(JSON.stringify((b.snapshot.messages as unknown[]).slice(1)))

    const policyA = { sections: configA.systemSections, toolNames: ['device.add', 'device.query'] }
    const policyB = { sections: configRouteChanged.systemSections, toolNames: ['device.add'] }
    expect(diffSystemRevision(policyA, policyB)).toEqual({
      changedSections: [{ id: 'routing.current', order: 2 }],
      toolsRemoved: ['device.query'],
    })
    expect(diffSystemRevision(policyA, policyA)).toEqual({ changedSections: [] })
    expect(diffSystemRevision(undefined, policyB)).toEqual({
      changedSections: [
        { id: 'identity.governance', order: 1 },
        { id: 'routing.current', order: 2 },
        { id: 'capability.guidance', order: 3 },
      ],
      toolsAdded: ['device.add'],
    })

    const configCapabilityChanged = makeConfig({
      systemSections: configA.systemSections.map((section) =>
        section.id === 'capability.guidance' ? { ...section, content: '新的能力指引：只读工具。' } : section
      ),
    })
    const c = projectSessionEntries(entries, configCapabilityChanged)
    expect(c.kind).toBe('complete')
    if (c.kind === 'complete') {
      expect(c.snapshot.system).toBe([SECTION_IDENTITY, SECTION_ROUTING, '新的能力指引：只读工具。'].join('\n\n'))
      expect(JSON.stringify(c.snapshot.messages[0])).toContain('新的能力指引：只读工具。')
      expect(c.snapshot.system).not.toContain(SECTION_CAPABILITY)
    }
    expect(
      diffSystemRevision(
        { sections: configA.systemSections, toolNames: ['device.add', 'device.query'] },
        { sections: configCapabilityChanged.systemSections, toolNames: ['device.add', 'device.query'] }
      )
    ).toEqual({ changedSections: [{ id: 'capability.guidance', order: 3 }] })

    // 工具增删只影响工具清单与 toolsAdded，system 文本不变。
    const configToolsChanged = makeConfig({
      toolLoadout: [
        ...configA.toolLoadout,
        { name: 'device.status', kind: 'business.query', description: '查询设备状态', parameters: { type: 'object', properties: {} } },
      ],
    })
    const d = projectSessionEntries(entries, configToolsChanged)
    expect(d.kind).toBe('complete')
    if (d.kind === 'complete') {
      expect(d.snapshot.system).toBe(a.snapshot.system)
      expect(d.snapshot.systemSections).toEqual(a.snapshot.systemSections)
      expect(d.snapshot.tools.map((tool) => tool.name)).toEqual(['device.add', 'device.query', 'device.status'])
    }
    expect(
      diffSystemRevision(
        { sections: configA.systemSections, toolNames: ['device.add', 'device.query'] },
        { sections: configA.systemSections, toolNames: ['device.add', 'device.query', 'device.status'] }
      )
    ).toEqual({ changedSections: [], toolsAdded: ['device.status'] })

    // 顺序变化只列受影响 section。
    expect(
      diffSystemRevision(policyA, {
        sections: configA.systemSections.map((section) => (section.id === 'identity.governance' ? { ...section, order: 4 } : section)),
        toolNames: policyA.toolNames,
      })
    ).toEqual({ changedSections: [{ id: 'identity.governance', order: 4 }] })
  })

  it('records system_revision metadata only and projection never embeds revision/prompt bodies', () => {
    const entries = conversationFixture()
    const revision = createSystemRevisionEntry({
      ...base(7),
      revision: 2,
      changedSections: [{ id: 'routing.current', order: 2 }],
      toolsAdded: ['device.add'],
      toolsRemoved: ['device.query'],
    })
    const view = toSessionEntryView(revision)
    expect(view).toEqual({
      kind: 'system_revision',
      id: 'ent_7',
      conversationId: 'conv_1',
      seq: 7,
      createdAt: base(7).createdAt,
      revision: 2,
      changedSections: [{ id: 'routing.current', order: 2 }],
      toolsAdded: ['device.add'],
      toolsRemoved: ['device.query'],
    })
    expect(JSON.stringify(view)).not.toContain(SECTION_ROUTING)
    expect(JSON.stringify(view)).not.toContain('content')
    const emptyRevision = createSystemRevisionEntry({ ...base(8), revision: 3, changedSections: [], toolsAdded: [], toolsRemoved: [] })
    expect(emptyRevision).toEqual({ ...base(8), kind: 'system_revision', revision: 3, changedSections: [] })
    expect(JSON.stringify(toSessionEntryView(emptyRevision))).not.toContain('toolsAdded')

    const without = projectSessionEntries(entries, makeConfig())
    const withRevision = projectSessionEntries([...entries, revision, emptyRevision], makeConfig())
    expect(without.kind).toBe('complete')
    expect(withRevision.kind).toBe('complete')
    if (without.kind === 'complete' && withRevision.kind === 'complete') {
      expect(JSON.stringify(withRevision.snapshot.messages)).toBe(JSON.stringify(without.snapshot.messages))
      expect(withRevision.snapshot.system).toBe(without.snapshot.system)
    }
  })

  it('strips enumLabels recursively from model-visible tool parameters without mutating config', () => {
    const enumLabelCanaries = [
      'ENUM_LABEL_CANARY_ROOT',
      'ENUM_LABEL_CANARY_TYPE',
      'ENUM_LABEL_CANARY_NESTED',
      'ENUM_LABEL_CANARY_ITEMS',
      'ENUM_LABEL_CANARY_ALLOF',
    ] as const
    const parameters: Record<string, unknown> = {
      type: 'object',
      enumLabels: { top: 'ENUM_LABEL_CANARY_ROOT' },
      required: ['type', 'nested'],
      additionalProperties: false,
      properties: {
        type: {
          type: 'string',
          enum: ['a', 'b'],
          enumLabels: { a: 'ENUM_LABEL_CANARY_TYPE', b: '另一标签' },
          description: 'type description',
        },
        nested: {
          type: 'object',
          required: ['mode'],
          additionalProperties: false,
          properties: {
            mode: { type: 'string', enum: ['x'], enumLabels: { x: 'ENUM_LABEL_CANARY_NESTED' } },
            rows: {
              type: 'array',
              items: {
                type: 'object',
                required: ['kind'],
                properties: {
                  kind: { type: 'string', enum: ['k'], enumLabels: { k: 'ENUM_LABEL_CANARY_ITEMS' } },
                },
              },
            },
          },
        },
      },
      allOf: [
        {
          type: 'object',
          properties: {
            extra: { type: 'string', enum: ['e'], enumLabels: { e: 'ENUM_LABEL_CANARY_ALLOF' } },
          },
        },
      ],
    }
    const config = makeConfig({
      toolLoadout: [{ name: 'device.query', kind: 'business.query', description: '查询设备', parameters }],
    })
    const entries = [userEntry(1, '请检查设备')]
    const beforeConfig = JSON.stringify(config)
    const beforeParameters = JSON.stringify(parameters)

    const result = projectSessionEntries(entries, config)

    expect(result.kind).toBe('complete')
    if (result.kind !== 'complete') return
    const { snapshot } = result
    const tool = snapshot.tools.find((candidate) => candidate.name === 'device.query')
    expect(tool).toBeDefined()
    const modelParameters = tool?.parameters as Record<string, unknown>
    expect(Object.hasOwn(modelParameters, 'required')).toBe(false)
    expect(modelParameters.additionalProperties).toBe(false)
    expect(modelParameters.properties).toEqual({
      type: { type: 'string', enum: ['a', 'b'], description: 'type description' },
      nested: {
        type: 'object',
        required: ['mode'],
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['x'] },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              required: ['kind'],
              properties: { kind: { type: 'string', enum: ['k'] } },
            },
          },
        },
      },
    })
    expect(modelParameters.allOf).toEqual([{ type: 'object', properties: { extra: { type: 'string', enum: ['e'] } } }])

    const serializedSnapshot = JSON.stringify(snapshot)
    expect(serializedSnapshot).not.toContain('enumLabels')
    for (const canary of enumLabelCanaries) expect(serializedSnapshot).not.toContain(canary)
    expect(snapshot.system).not.toContain('enumLabels')
    const systemMessage = snapshot.messages[0] as SystemMessage
    expect(systemMessage.toolsAdded).toEqual(snapshot.tools)
    expect(JSON.stringify(systemMessage.toolsAdded)).not.toContain('enumLabels')
    for (const canary of enumLabelCanaries) {
      expect(JSON.stringify(systemMessage.toolsAdded)).not.toContain(canary)
      expect(JSON.stringify(snapshot.messages)).not.toContain(canary)
    }
    expect(JSON.stringify(snapshot.messages)).not.toContain('enumLabels')

    expect(JSON.stringify(config)).toBe(beforeConfig)
    expect(JSON.stringify(parameters)).toBe(beforeParameters)
    expect((parameters.properties as Record<string, Record<string, unknown>>).type?.enumLabels).toEqual({
      a: 'ENUM_LABEL_CANARY_TYPE',
      b: '另一标签',
    })
  })
})
