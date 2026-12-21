import { describe, expect, it } from 'vitest'

import type { ToolResultMessage } from '@earendil-works/pi-ai'

import {
  createAssistantMessageEntry,
  createSummaryEntry,
  createUserInputEntry,
  projectSessionEntries,
  type AssistantMessageEntry,
  type AssistantToolCallInput,
  type ProjectionConfig,
  type SessionEntry,
  type ToolResultEntry,
  type UserInputEntry,
} from '../../../src/index.js'

const SECTION_IDENTITY = '你是 Lodestar 企业运行助手：只依据已提交事实回答。'
const SECTION_ROUTING = '当前路由：{"capset":"equipment","routes":["device.query","device.add"]}'
const SECTION_CAPABILITY = '工具使用遵循注册表声明；不执行未装载工具。'

const AT = '2026-12-18T00:00:00.000Z'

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

describe('W1b tool pairing invariants and unknown outcome isolation', () => {
  it('fails explicitly on dangling tool_call / orphan / duplicate / out-of-order results without fabricating a pair', () => {
    const assistantCall = (seq: number, calls: readonly { operationId: string; toolCallId?: string }[]): SessionEntry =>
      ({
        ...base(seq),
        kind: 'assistant_message',
        text: '',
        toolCalls: calls.map((call) => ({
          operationId: call.operationId,
          ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
          toolName: 'device.add',
          toolKind: 'business.command',
          arguments: { deviceId: 'D-1' },
        })),
      }) as AssistantMessageEntry
    const toolResult = (seq: number, operationId: string): SessionEntry => ({
      ...base(seq),
      kind: 'tool_result',
      operationId,
      status: 'failed',
      text: 'err',
      truncated: false,
      isError: true,
    })

    const dangling: SessionEntry[] = [userEntry(1, '新增设备'), assistantCall(2, [{ operationId: 'op_unknown', toolCallId: 'call_unknown' }])]
    const danglingResult = projectSessionEntries(dangling, makeConfig())
    expect(danglingResult.kind).toBe('failed')
    if (danglingResult.kind === 'failed') {
      expect(danglingResult.signal).toBe('tool_pairing_violation')
      expect(danglingResult.detail).toContain('dangling tool_call op_unknown')
    }
    expect(danglingResult).not.toHaveProperty('snapshot')
    expect(JSON.stringify(danglingResult)).not.toContain('toolResult')

    const orphan: SessionEntry[] = [userEntry(1, 'hi'), toolResult(2, 'op_orphan')]
    expect(projectSessionEntries(orphan, makeConfig())).toMatchObject({ kind: 'failed', signal: 'tool_pairing_violation' })

    const duplicate: SessionEntry[] = [
      userEntry(1, 'hi'),
      assistantCall(2, [{ operationId: 'op_1', toolCallId: 'call_1' }]),
      toolResult(3, 'op_1'),
      toolResult(4, 'op_1'),
      userEntry(5, 'next'),
    ]
    expect(projectSessionEntries(duplicate, makeConfig())).toMatchObject({ kind: 'failed', signal: 'tool_pairing_violation' })

    const outOfOrder: SessionEntry[] = [
      userEntry(1, 'hi'),
      assistantCall(2, [
        { operationId: 'op_1', toolCallId: 'call_1' },
        { operationId: 'op_2', toolCallId: 'call_2' },
      ]),
      toolResult(3, 'op_2'),
      toolResult(4, 'op_1'),
      userEntry(5, 'next'),
    ]
    const outOfOrderResult = projectSessionEntries(outOfOrder, makeConfig())
    expect(outOfOrderResult).toMatchObject({ kind: 'failed', signal: 'tool_pairing_violation' })
    if (outOfOrderResult.kind === 'failed') expect(outOfOrderResult.detail).toContain('order mismatch')

    const duplicateOperation: SessionEntry[] = [
      userEntry(1, 'hi'),
      assistantCall(2, [
        { operationId: 'op_dup', toolCallId: 'call_1' },
        { operationId: 'op_dup', toolCallId: 'call_2' },
      ]),
      toolResult(3, 'op_dup'),
      toolResult(4, 'op_dup'),
    ]
    expect(projectSessionEntries(duplicateOperation, makeConfig())).toMatchObject({ kind: 'failed', signal: 'tool_pairing_violation' })
  })

  it('rejects raw unknown tool_result statuses and never counts them in pairing', () => {
    const assistant: SessionEntry = {
      ...base(2),
      kind: 'assistant_message',
      text: '',
      toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1', toolName: 'device.add', toolKind: 'business.command', arguments: {} }],
    } as AssistantMessageEntry
    for (const rawResult of [
      { ...base(3), kind: 'tool_result', operationId: 'op_1', status: 'unknown', text: 'x', truncated: false, isError: true },
      { ...base(3), kind: 'tool_result', operationId: 'op_1', status: 'failed', code: 'OPERATION_OUTCOME_UNKNOWN', text: 'x', truncated: false, isError: true },
    ]) {
      const result = projectSessionEntries([userEntry(1, 'hi'), assistant, rawResult as unknown as SessionEntry], makeConfig())
      expect(result).toMatchObject({ kind: 'failed', signal: 'invalid_entry' })
      expect(result).not.toHaveProperty('snapshot')
    }
  })

  it('accepts all five declared tool result outcomes in valid pairs', () => {
    const entries: SessionEntry[] = [userEntry(1, '执行并回报')]
    for (const [index, status] of (['succeeded', 'failed', 'rejected', 'expired', 'cancelled'] as const).entries()) {
      const seq = 2 + index * 2
      entries.push({
        ...base(seq),
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ operationId: `op_${status}`, toolCallId: `call_${index}`, toolName: 'device.add', toolKind: 'business.command', arguments: {} }],
      } as AssistantMessageEntry)
      entries.push({
        ...base(seq + 1),
        kind: 'tool_result',
        operationId: `op_${status}`,
        status,
        text: `outcome ${status}`,
        truncated: false,
        isError: status !== 'succeeded',
        ...(status === 'rejected' ? { code: 'USER_REJECTED' as const } : {}),
      } as ToolResultEntry)
    }
    entries.push(userEntry(12, '继续'))
    const result = projectSessionEntries(entries, makeConfig())
    expect(result.kind).toBe('complete')
    if (result.kind !== 'complete') return
    const toolMessages = result.snapshot.messages.filter((message): message is ToolResultMessage => message.role === 'toolResult')
    expect(toolMessages.map((message) => message.toolCallId)).toEqual(['call_0', 'call_1', 'call_2', 'call_3', 'call_4'])
    expect(toolMessages.map((message) => message.isError)).toEqual([false, true, true, true, true])
    expect(toolMessages[2]!.content).toEqual([{ type: 'text', text: 'outcome rejected' }])
  })
})

describe('W1b budget signals, summary untrusted isolation and retention', () => {
  function oldConversation(): SessionEntry[] {
    return [
      userEntry(1, `旧问题一：${'甲'.repeat(300)}`),
      assistantEntry(2, `旧回答一：${'乙'.repeat(400)}`),
      userEntry(3, `旧问题二：${'丙'.repeat(200)}`),
      assistantEntry(4, `旧回答二：${'丁'.repeat(400)}`),
      userEntry(5, `CURRENT_USER_CANARY 当前输入必须保留：${'戊'.repeat(50)}`),
    ]
  }

  it('returns explicit needs_summary without mutation/truncation and preserves current user input', () => {
    const entries = oldConversation()
    const before = JSON.stringify(entries)
    const generous = projectSessionEntries(entries, makeConfig())
    expect(generous.kind).toBe('complete')
    if (generous.kind !== 'complete') return
    const fullBytes = generous.bytes

    const exact = projectSessionEntries(entries, makeConfig({ budget: { maxContextBytes: fullBytes } }))
    expect(exact.kind).toBe('complete')
    if (exact.kind === 'complete') expect(exact.bytes).toBe(fullBytes)

    const tightConfig = makeConfig({ budget: { maxContextBytes: fullBytes - 1 } })
    const tight = projectSessionEntries(entries, tightConfig)
    expect(JSON.stringify(entries)).toBe(before)
    expect(tight.kind).toBe('needs_summary')
    if (tight.kind !== 'needs_summary') return
    expect(tight.signal).toBe('needs_summary')
    expect(tight.bytes).toBe(fullBytes)
    expect(tight.maxContextBytes).toBe(fullBytes - 1)
    expect(tight.candidate).toEqual({
      conversationId: 'conv_1',
      fromSeq: 1,
      toSeq: 4,
      coversCount: 4,
      strategy: 'rolling-model-v1',
    })
    expect(tight.candidate.toSeq).toBeLessThan(5)
    expect(tight).not.toHaveProperty('snapshot')
    expect(entries.some((entry) => entry.kind === 'summary')).toBe(false)
    expect(JSON.stringify(tight)).not.toContain('CURRENT_USER_CANARY')

    // 超预算时返回 failed 而非静默丢旧交换/截断。
    const tiny = projectSessionEntries(entries, makeConfig({ budget: { maxContextBytes: 10 } }))
    expect(tiny.kind).toBe('needs_summary')
    if (tiny.kind === 'needs_summary') expect(tiny.candidate.toSeq).toBe(4)
  })

  it('fails with context_budget_exhausted when no further summarizable span remains (no loop)', () => {
    const entries = oldConversation()
    const summary = createSummaryEntry(
      {
        ...base(6),
        runId: 'run_sum',
        attempt: 1,
        summaryId: 'sum_1',
        fromSeq: 1,
        toSeq: 4,
        coversCount: 4,
        strategy: 'rolling-model-v1',
        generatedAt: AT,
        budget: 1000,
        text: '压缩后的旧对话',
      },
      entries
    )
    const withSummary = [...entries, summary]
    const tiny = projectSessionEntries(withSummary, makeConfig({ budget: { maxContextBytes: 10 } }))
    expect(tiny.kind).toBe('failed')
    if (tiny.kind === 'failed') {
      expect(tiny.signal).toBe('context_budget_exhausted')
      expect(tiny.bytes).toBeGreaterThan(10)
    }
    expect(tiny).not.toHaveProperty('snapshot')
    expect(tiny).not.toHaveProperty('candidate')
    expect(withSummary).toHaveLength(6)
  })

  it('fails explicitly when there is no current user input', () => {
    const entries: SessionEntry[] = [assistantEntry(1, '孤立的回答')]
    expect(projectSessionEntries(entries, makeConfig())).toMatchObject({ kind: 'failed', signal: 'missing_current_user_input' })
    expect(projectSessionEntries([], makeConfig())).toMatchObject({ kind: 'failed', signal: 'missing_current_user_input' })
  })
})
