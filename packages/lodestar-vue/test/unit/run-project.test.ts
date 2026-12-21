import { describe, expect, it } from 'vitest'

import { LodestarError } from '../../src/index.js'
import type { SummaryEntryView, SystemRevisionEntryView } from '../../src/index.js'
import { buildToolStates, projectEntries, uiError } from '../../src/run/index.js'
import { T0, approvalWait, assistantEntry, inputWait, operationView, toolResultEntry, userEntry } from '../support/unit/support.js'

describe('conversation projection', () => {
  it('projects only persistent user/assistant messages, ordered by conversation seq', () => {
    const revision: SystemRevisionEntryView = {
      id: 'entry_rev_1',
      conversationId: 'conv-1',
      seq: 4,
      createdAt: T0,
      kind: 'system_revision',
      revision: 2,
      changedSections: [{ id: 'tools', order: 1 }],
      toolsAdded: ['alarm.query'],
    }
    const summary: SummaryEntryView = {
      id: 'entry_sum_1',
      conversationId: 'conv-1',
      seq: 5,
      createdAt: T0,
      kind: 'summary',
      summaryId: 'sum-1',
      fromSeq: 1,
      toSeq: 4,
      coversCount: 4,
      strategy: 'rolling',
      generatedAt: T0,
    }
    const projection = projectEntries([
      summary,
      assistantEntry(3, '共 3 条', [
        { operationId: 'op-q1', toolCallId: 'call-1', toolName: 'alarm.query', toolKind: 'business.query', arguments: { area: 'A' } },
      ]),
      revision,
      toolResultEntry(2, { operationId: 'op-q1', text: '{"count":3}' }),
      userEntry(1, '查报警'),
    ])

    expect(projection.messages.map((message) => ({ id: message.id, role: message.role, text: message.text }))).toEqual([
      { id: 'entry_u_1', role: 'user', text: '查报警' },
      { id: 'entry_a_3', role: 'assistant', text: '共 3 条' },
    ])
    expect(projection.messages[1]?.toolCalls?.[0]?.operationId).toBe('op-q1')
    expect(projection.calls).toEqual([
      { operationId: 'op-q1', toolCallId: 'call-1', toolName: 'alarm.query', toolKind: 'business.query', arguments: { area: 'A' } },
    ])
    expect(projection.results).toEqual([
      {
        operationId: 'op-q1',
        status: 'succeeded',
        text: '{"count":3}',
        truncated: false,
        isError: false,
      },
    ])
  })

  it('maps UI errors and extracts inner invalid_wait_input details only when their shape is valid', () => {
    expect(uiError(new LodestarError('HTTP_ERROR', '请求失败', { status: 500 }))).toEqual({ code: 'HTTP_ERROR', message: '请求失败' })
    const details = {
      missing: ['params.host'],
      errors: [
        { path: 'params.host', message: '必填', keyword: 'required' },
        { path: 'params.port', message: '应为整数' },
      ],
    }
    expect(
      uiError(
        new LodestarError('invalid_wait_input', '补参校验失败', {
          status: 400,
          details: { error: 'invalid_wait_input', details: { ...details, diagnostic: 'drop me' } },
        })
      )
    ).toEqual({ code: 'invalid_wait_input', message: '补参校验失败', details })
    expect(
      uiError(
        new LodestarError('invalid_wait_input', '补参校验失败', {
          status: 400,
          details: { error: 'invalid_wait_input', details: { missing: 'params.host', errors: [] } },
        })
      )
    ).toEqual({ code: 'invalid_wait_input', message: '补参校验失败' })
    expect(
      uiError(
        new LodestarError('invalid_wait_input', '补参校验失败', {
          status: 400,
          details: { error: 'invalid_wait_input', details: { missing: [], errors: [{ path: 'x', message: 'bad', keyword: 1 }] } },
        })
      )
    ).toEqual({ code: 'invalid_wait_input', message: '补参校验失败' })
    expect(
      uiError(
        new LodestarError('invalid_idempotency_key', 'invalid key', {
          status: 400,
          details: { error: 'invalid_idempotency_key', details },
        })
      )
    ).toEqual({ code: 'invalid_idempotency_key', message: 'invalid key' })
    expect(uiError(new Error('boom'))).toEqual({ message: 'boom' })
    expect(uiError('plain')).toEqual({ message: 'plain' })
  })
})

describe('tool state projection', () => {
  it('treats a historical call with no operation or result as unknown rather than running or failed', () => {
    const projection = projectEntries([
      assistantEntry(1, '调用工具', [{ operationId: 'op_hist', toolCallId: 'call-1', toolName: 'alarm.query', toolKind: 'business.query', arguments: {} }]),
    ])
    const states = buildToolStates([], [], projection)
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ operationId: 'op_hist', toolName: 'alarm.query', status: 'unknown' })
    expect(states[0]?.status).not.toBe('running')
    expect(states[0]?.status).not.toBe('failed')
  })

  it('keeps an unresolved unknown operation visibly unknown and never maps it to failed', () => {
    const operation = operationView({
      id: 'op_unknown',
      toolName: 'alarm.ack',
      toolKind: 'business.command',
      status: 'unknown',
      outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' },
    })
    const [state] = buildToolStates([operation], [], { calls: [], results: [] })
    expect(state?.status).toBe('unknown')
    expect(state?.outcome?.kind).toBe('unknown')
    expect(state?.resultStatus).toBeUndefined()
    expect(state?.code).toBeUndefined()
  })

  it('uses OperationView as authority over wait form data and preserves definite failures and success summaries', () => {
    const openWait = approvalWait({ id: 'wait-a1', operationId: 'op-dispatch' })
    const input = inputWait({ id: 'wait-i1', operationId: 'op-input' })
    const dispatching = operationView({
      id: 'op-dispatch',
      toolName: 'alarm.ack',
      toolKind: 'business.command',
      status: 'dispatching',
      inputVersion: 2,
      waitId: 'wait-a1',
    })
    const failed = operationView({
      id: 'op-failed',
      status: 'failed',
      outcome: { kind: 'failed', outbound: true, code: 'INTERNAL', reason: 'boom', retryable: false },
    })
    const succeeded = operationView({
      id: 'op-ok',
      status: 'succeeded',
      outcome: {
        kind: 'succeeded',
        outbound: true,
        result: { summary: '已确认 3 条报警', elapsedMs: 12, waitMs: 40 },
      },
    })
    const states = buildToolStates([dispatching, failed, succeeded], [openWait, input], { calls: [], results: [] })
    const byId = Object.fromEntries(states.map((state) => [state.operationId, state]))

    expect(byId['op-dispatch']).toMatchObject({ status: 'dispatching', waitId: 'wait-a1', waitStatus: 'open', inputVersion: 2 })
    expect(byId['op-input']).toMatchObject({ status: 'awaiting_input', waitId: 'wait-i1', inputVersion: 1 })
    expect(byId['op-input']?.form).toEqual(input.form)
    expect(byId['op-failed']).toMatchObject({ status: 'failed', code: 'INTERNAL' })
    expect(byId['op-ok']).toMatchObject({ status: 'succeeded', summary: '已确认 3 条报警', elapsedMs: 12, waitMs: 40 })
  })

  it('attaches persisted N9 tool result text to the operation card without treating it as a new operation', () => {
    const projection = projectEntries([
      assistantEntry(1, '正在查询', [{ operationId: 'op-q1', toolName: 'alarm.query', toolKind: 'business.query', arguments: { area: 'A' } }]),
      toolResultEntry(2, {
        operationId: 'op-q1',
        status: 'failed',
        text: '查询失败：上游超时',
        truncated: true,
        isError: true,
        code: 'TIMEOUT',
      }),
    ])
    const [state] = buildToolStates([], [], projection)
    expect(state).toMatchObject({
      operationId: 'op-q1',
      toolName: 'alarm.query',
      status: 'failed',
      resultStatus: 'failed',
      resultText: '查询失败：上游超时',
      resultIsError: true,
      resultTruncated: true,
      code: 'TIMEOUT',
    })
  })
})
