import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

const inputWait: spec.InputWaitView = {
  id: 'wait_1',
  runId: 'run_1',
  operationId: 'op_1',
  toolName: 'alarm.close',
  status: 'open',
  inputVersion: 1,
  createdAt: AT,
  expiresAt: AT,
  kind: 'input',
  form: { missing: ['reason'], fields: [{ path: 'reason', label: '原因', required: true, schema: { type: 'string' } }] },
}

const approvalWait: spec.ApprovalWaitView = {
  id: 'wait_2',
  runId: 'run_1',
  operationId: 'op_1',
  toolName: 'alarm.close',
  status: 'open',
  inputVersion: 2,
  createdAt: AT,
  expiresAt: AT,
  kind: 'approval',
  toolKind: 'business.command',
  riskLevel: 'R2',
  summary: '关闭设备 A1 的报警',
  argsRedacted: { alarmId: 'A1', token: '***' },
  decisionRule: 'single_actor',
  card: 'update',
}

describe('public wire vocabulary', () => {
  it('keeps run, operation, wait and decision vocabularies fixed with aligned guards', () => {
    expect(spec.RUN_STATUSES).toEqual(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled'])
    expect(spec.RUN_TERMINAL_STATUSES).toEqual(['completed', 'failed', 'cancelled'])
    expect(spec.isRunStatus('running')).toBe(true)
    expect(spec.isRunStatus('in_progress')).toBe(false)
    expect(spec.isRunTerminal('waiting')).toBe(false)

    expect(spec.OPERATION_STATUSES).toEqual([
      'awaiting_input',
      'awaiting_approval',
      'ready',
      'dispatching',
      'succeeded',
      'failed',
      'rejected',
      'expired',
      'cancelled',
      'unknown',
    ])
    expect(spec.OPERATION_TERMINAL_STATUSES).toEqual(['succeeded', 'failed', 'rejected', 'expired', 'cancelled'])
    expect(spec.OPERATION_DISPATCHABLE_STATUSES).toEqual(['ready'])
    expect(spec.isOperationTerminal('unknown')).toBe(false)
    expect(spec.isOperationTerminal('succeeded')).toBe(true)

    expect(spec.WAIT_KINDS).toEqual(['input', 'approval'])
    expect(spec.WAIT_STATUSES).toEqual(['open', 'submitted', 'approved', 'rejected', 'expired', 'cancelled'])
    expect(spec.DECISION_ACTIONS).toEqual(['approve', 'reject'])
    expect(spec.isWaitTerminal('open')).toBe(false)
    expect(spec.isWaitTerminal('cancelled')).toBe(true)
    expect(spec.SESSION_ENTRY_VIEW_KINDS).toEqual(['user_input', 'assistant_message', 'tool_result', 'system_revision', 'summary'])
    expect(spec.RUN_EVENT_VERSION).toBe(2)
    expect(spec.RUN_EVENT_TYPES).toEqual([
      'run.status',
      'run.finished',
      'message.completed',
      'operation.updated',
      'wait.opened',
      'wait.closed',
      'decision.recorded',
      'input.submitted',
      'entry.appended',
      'ui.navigate.issued',
    ])
  })
})

describe('wait and decision DTOs', () => {
  it('discriminates input and approval waits and keeps decisions/submissions free of run identity', () => {
    const approved: spec.ApprovalWaitView = { ...approvalWait, status: 'approved', resolvedAt: AT, decisionId: 'dec_1' }
    expect(inputWait.kind === 'input' ? inputWait.form.missing : []).toEqual(['reason'])
    expect(approved.argsRedacted).toEqual({ alarmId: 'A1', token: '***' })
    expect(approved.decisionId).toBe('dec_1')

    const decision: spec.DecisionView = {
      id: 'dec_1',
      waitId: 'wait_2',
      operationId: 'op_1',
      inputVersion: 2,
      action: 'approve',
      actorId: 'u1',
      decidedAt: AT,
    }
    const submission: spec.InputSubmissionView = {
      id: 'inp_1',
      waitId: 'wait_1',
      operationId: 'op_1',
      inputVersion: 2,
      operationStatus: 'awaiting_approval',
      submittedAt: AT,
      submittedBy: 'u1',
    }
    expect(Object.keys(decision)).not.toContain('runId')
    expect(Object.keys(submission)).not.toContain('resumedRunId')
    const details: spec.InvalidWaitInputDetails = {
      missing: ['a'],
      errors: [{ path: '/a', message: '类型不符', keyword: 'type' }],
    }
    expect(details.errors[0]?.path).toBe('/a')
    // @ts-expect-error input waits do not have an approved status
    const invalidWait: spec.InputWaitView = { ...inputWait, status: 'approved' }
    expect(invalidWait.status).toBe('approved')
  })
})

describe('run, operation and session views', () => {
  it('keeps RunView compact and represents all session entry views as public projections only', () => {
    const run: spec.RunView = {
      id: 'run_1',
      conversationId: 'conv_1',
      actorId: 'u1',
      status: 'waiting',
      createdAt: AT,
      updatedAt: AT,
      waitingCount: 1,
      lastEventSeq: 3,
      cancelRequestedAt: AT,
    }
    const snapshot: spec.RunSnapshot = { run, waits: [inputWait, approvalWait], operations: [], lastEventSeq: 3 }
    expect(Object.keys(snapshot).sort()).toEqual(['lastEventSeq', 'operations', 'run', 'waits'])
    expect(snapshot.run.cancelRequestedAt).toBe(AT)

    const entries: readonly spec.SessionEntryView[] = [
      { id: 'e1', conversationId: 'conv_1', runId: 'run_1', seq: 1, createdAt: AT, kind: 'user_input', text: '查询' },
      { id: 'e2', conversationId: 'conv_1', runId: 'run_1', seq: 2, createdAt: AT, kind: 'assistant_message', text: '处理中', toolCalls: [] },
      {
        id: 'e3',
        conversationId: 'conv_1',
        runId: 'run_1',
        seq: 3,
        createdAt: AT,
        kind: 'tool_result',
        operationId: 'op_1',
        status: 'succeeded',
        text: 'ok',
        truncated: false,
        isError: false,
      },
    ]
    expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
    expect(JSON.stringify(entries)).not.toContain('reasoning')
    const page: spec.EntriesPageResponse = { entries, nextAfterSeq: null }
    expect(page.nextAfterSeq).toBeNull()
    // @ts-expect-error hidden reasoning is not a public session entry view
    const reasoning: spec.SessionEntryView = { id: 'e4', conversationId: 'conv_1', seq: 4, createdAt: AT, kind: 'reasoning', text: 'hidden' }
    expect(reasoning.kind).toBe('reasoning')
  })

  it('keeps unknown outcomes distinct from failed outcomes and carries task-level RunFailure', () => {
    const unknown: spec.OperationOutcome = { kind: 'unknown', outbound: true, reason: 'transport_lost' }
    const failed: spec.OperationOutcome = { kind: 'failed', outbound: false, code: 'INVALID_ARGUMENTS', reason: 'precheck_failed', retryable: false }
    const rejected: spec.OperationOutcome = { kind: 'rejected', outbound: false, decisionId: 'dec_1' }
    expect([unknown.kind, failed.kind, rejected.outbound]).toEqual(['unknown', 'failed', false])
    const failure: spec.RunFailure = { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'write outcome unknown', retryable: false }
    expect(failure.retryable).toBe(false)
    // @ts-expect-error unknown outcomes only carry transport/recovery/unverifiable reasons
    const badUnknown: spec.OperationOutcome = { kind: 'unknown', outbound: true, reason: 'business_rejected' }
    expect(badUnknown.kind).toBe('unknown')
  })

  it('adds optional owner-visible userSuppliedInputs to tool_result views without adding a kind', () => {
    const inputs: spec.ToolUserSuppliedInputsView = {
      via: 'lodestar_wait_form',
      inputVersion: 2,
      fields: [
        { path: 'deviceId', value: 'd1' },
        { path: 'token', masked: true, value: '***' },
      ],
      truncated: false,
    }
    const view: spec.ToolResultEntryView = {
      id: 'e3',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 3,
      createdAt: AT,
      kind: 'tool_result',
      operationId: 'op_1',
      status: 'succeeded',
      text: '{"ok":true}',
      truncated: false,
      isError: false,
      userSuppliedInputs: inputs,
    }
    expect(view.kind).toBe('tool_result')
    expect(view.userSuppliedInputs).toEqual(inputs)
    expect(spec.SESSION_ENTRY_VIEW_KINDS).toEqual(['user_input', 'assistant_message', 'tool_result', 'system_revision', 'summary'])
    const legacy: spec.ToolResultEntryView = {
      id: 'e4',
      conversationId: 'conv_1',
      seq: 4,
      createdAt: AT,
      kind: 'tool_result',
      operationId: 'op_1',
      status: 'succeeded',
      text: 'ok',
      truncated: false,
      isError: false,
    }
    expect('userSuppliedInputs' in legacy).toBe(false)
  })
})

describe('persistent events and transient frames', () => {
  it('keeps persistent events versioned and transient delta frames free of sequence fields', () => {
    const event: spec.RunEvent = {
      v: 2,
      seq: 1,
      runId: 'run_1',
      type: 'run.status',
      at: AT,
      payload: { status: 'waiting', waitingCount: 1, cancelRequestedAt: AT },
    }
    expect(event.type).toBe('run.status')
    expect(spec.RUN_EVENT_TYPES as readonly string[]).not.toContain('message.delta')

    const delta: spec.TransientDeltaFrame = {
      v: 2,
      type: 'message.delta',
      runId: 'run_1',
      messageId: 'msg_1',
      text: '处理中',
      attemptId: 'attempt_1',
    }
    expect(Object.keys(delta).sort()).toEqual(['attemptId', 'messageId', 'runId', 'text', 'type', 'v'])
    expect('seq' in delta).toBe(false)
    expect('at' in delta).toBe(false)
  })
})
