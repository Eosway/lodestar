import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

/** 结构相等（含可选性）；类型漂移时 `const x: true = ...` 编译失败。 */
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false

describe('SessionEntryView five projections and N9 page', () => {
  const entries: readonly spec.SessionEntryView[] = [
    { id: 'entry_1', conversationId: 'conv_1', runId: 'run_1', seq: 1, createdAt: AT, kind: 'user_input', text: '关闭报警' },
    {
      id: 'entry_2',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 2,
      createdAt: AT,
      kind: 'assistant_message',
      text: '我来处理',
      toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1', toolName: 'alarm.close', toolKind: 'business.command', arguments: { alarmId: 'A1' } }],
    },
    {
      id: 'entry_3',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 3,
      createdAt: AT,
      kind: 'tool_result',
      operationId: 'op_1',
      status: 'succeeded',
      text: 'closed',
      truncated: false,
      isError: false,
    },
    {
      id: 'entry_4',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 4,
      createdAt: AT,
      kind: 'system_revision',
      revision: 1,
      changedSections: [{ id: 'base', order: 0 }],
      toolsAdded: ['alarm.close'],
    },
    {
      id: 'entry_5',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 5,
      createdAt: AT,
      kind: 'summary',
      summaryId: 'sum_1',
      fromSeq: 1,
      toSeq: 3,
      coversCount: 3,
      strategy: 'model_summary',
      generatedAt: AT,
    },
  ]

  it('SESSION_ENTRY_VIEW_KINDS is exactly five kinds and the union is discriminated by kind', () => {
    expect(spec.SESSION_ENTRY_VIEW_KINDS).toEqual(['user_input', 'assistant_message', 'tool_result', 'system_revision', 'summary'])
    const exactKinds: Equal<spec.SessionEntryView['kind'], spec.SessionEntryViewKind> = true
    expect(exactKinds).toBe(true)
    expect(entries.map((e) => e.kind)).toEqual([...spec.SESSION_ENTRY_VIEW_KINDS])
    const describeEntry = (entry: spec.SessionEntryView): string => {
      switch (entry.kind) {
        case 'user_input':
          return entry.text
        case 'assistant_message':
          return entry.toolCalls.map((c) => c.operationId).join(',')
        case 'tool_result':
          return `${entry.operationId}:${entry.status}`
        case 'system_revision':
          return entry.changedSections.map((s) => s.id).join(',')
        case 'summary':
          return `${entry.fromSeq}-${entry.toSeq}:${entry.coversCount}`
      }
    }
    expect(entries.map(describeEntry)).toEqual(['关闭报警', 'op_1', 'op_1:succeeded', 'base', '1-3:3'])
  })

  it('ToolResultEntryView.status keeps the five settled values and never unknown', () => {
    const exactStatus: Equal<spec.ToolResultEntryView['status'], 'succeeded' | 'failed' | 'rejected' | 'expired' | 'cancelled'> = true
    expect(exactStatus).toBe(true)
    // @ts-expect-error ToolResultEntryView.status 五值不含 unknown；未解决 unknown 不成条目
    const unknownStatus: spec.ToolResultEntryView['status'] = 'unknown'
    expect(unknownStatus).toBe('unknown')
  })

  it('type-level: reasoning is not a SessionEntryView kind and unknown tool results are rejected', () => {
    // @ts-expect-error reasoning/隐藏推理不属于对外五类
    const reasoning: spec.SessionEntryView = { id: 'entry_r', conversationId: 'conv_1', seq: 6, createdAt: AT, kind: 'reasoning', text: 'hidden' }
    const unknownResult: spec.ToolResultEntryView = {
      id: 'entry_u',
      conversationId: 'conv_1',
      seq: 7,
      createdAt: AT,
      kind: 'tool_result',
      operationId: 'op_9',
      // @ts-expect-error unknown 写操作不生成 ToolResultEntryView
      status: 'unknown',
      text: '',
      truncated: false,
      isError: true,
    }
    expect([reasoning.kind, unknownResult.status]).toEqual(['reasoning', 'unknown'])
  })

  it('EntriesPageResponse is {entries,nextAfterSeq: number|null}; nextAfterSeq is the only nullable public field', () => {
    const lastPage: spec.EntriesPageResponse = { entries: [], nextAfterSeq: null }
    const morePage: spec.EntriesPageResponse = { entries, nextAfterSeq: 5 }
    expect(lastPage.nextAfterSeq).toBeNull()
    expect(morePage.nextAfterSeq).toBe(5)
    // @ts-expect-error nextAfterSeq 恒在（可为 null，不可缺键）
    const missingNext: spec.EntriesPageResponse = { entries: [] }
    // @ts-expect-error nextAfterSeq 不接受 undefined
    const undefinedNext: spec.EntriesPageResponse = { entries: [], nextAfterSeq: undefined }
    // @ts-expect-error nextAfterSeq 只能是 number|null
    const stringNext: spec.EntriesPageResponse = { entries: [], nextAfterSeq: '5' }
    expect([missingNext.nextAfterSeq, undefinedNext.nextAfterSeq, stringNext.nextAfterSeq]).toEqual([undefined, undefined, '5'])
  })
})
