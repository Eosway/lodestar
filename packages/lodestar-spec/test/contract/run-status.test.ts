import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

/** 结构相等（含可选性）；类型漂移时 `const x: true = ...` 编译失败。 */
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false

describe('run status vocabulary (new RunStatus)', () => {
  it('is exactly six lowercase states in fixed order, without cancelling and without expired', () => {
    expect(spec.RUN_STATUSES).toEqual(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled'])
    const exact: Equal<spec.RunStatus, 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'> = true
    expect(exact).toBe(true)
    expect(spec.RUN_STATUSES as readonly string[]).not.toContain('cancelling')
    expect(spec.RUN_STATUSES as readonly string[]).not.toContain('expired')
    expect(spec.RUN_STATUSES as readonly string[]).not.toContain('in_progress')
  })

  it('pins the old four-value items.ts vocabulary as gone (no in_progress, new six values only)', () => {
    expect(spec.RUN_STATUSES).not.toEqual(['in_progress', 'completed', 'failed', 'cancelled'])
    for (const old of ['in_progress']) expect(spec.isRunStatus(old)).toBe(false)
  })

  it('RUN_TERMINAL_STATUSES is completed/failed/cancelled; waiting is not terminal', () => {
    expect(spec.RUN_TERMINAL_STATUSES).toEqual(['completed', 'failed', 'cancelled'])
    expect(spec.isRunTerminal('completed')).toBe(true)
    expect(spec.isRunTerminal('failed')).toBe(true)
    expect(spec.isRunTerminal('cancelled')).toBe(true)
    expect(spec.isRunTerminal('queued')).toBe(false)
    expect(spec.isRunTerminal('running')).toBe(false)
    expect(spec.isRunTerminal('waiting')).toBe(false)
  })

  it('isRunStatus accepts only the six lowercase values and does not reuse the old TaskStatus guards', () => {
    for (const status of spec.RUN_STATUSES) expect(spec.isRunStatus(status)).toBe(true)
    expect(spec.isRunStatus('Running')).toBe(false)
    expect(spec.isRunStatus('Completed')).toBe(false)
    expect(spec.isRunStatus('cancelling')).toBe(false)
    expect(spec.isRunStatus('expired')).toBe(false)
    expect(spec.isRunStatus(undefined)).toBe(false)
  })

  it('retired TaskStatus / RunEndStatus / SSE vocabularies are absent from the public spec (W5d)', () => {
    const retired = [
      'TASK_STATUSES',
      'isTaskStatus',
      'TERMINAL_STATUSES',
      'isTerminal',
      'POLICY_CLASSES',
      'PolicyClass',
      'POLICY_CLASS_OF',
      'policyClassOf',
      'TASK_TRANSITIONS',
      'canTransition',
      'TOOL_POLICIES',
      'ToolPolicy',
      'policyFor',
      'STATE_TOOL_MATRIX',
      'canInvoke',
      'RUN_END_STATUSES',
      'RunEndStatus',
      'SSE_PROTOCOL_VERSION',
      'SSE_EVENT_TYPES',
      'SseEventType',
      'SseEnvelope',
      'SsePayloadMap',
      'LodestarEvent',
      'MessageDeltaPayload',
      'ToolStartPayload',
      'ToolEndPayload',
      'TaskUpdatePayload',
      'ApprovalRequiredPayload',
      'ConfirmationRequiredPayload',
      'ConfirmationExpiredPayload',
      'ErrorPayload',
      'RunStartPayload',
      'RunEndPayload',
      'ItemAppendedPayload',
      'ITEM_TYPES',
      'ItemType',
      'ITEM_ID_PREFIX',
      'APPROVAL_STATUSES',
      'ApprovalStatus',
      'ItemPayload',
      'Item',
      'parseItem',
      'newItemId',
    ]
    for (const name of retired) expect(Object.prototype.hasOwnProperty.call(spec, name)).toBe(false)
    expect(typeof spec.CONFIRMATION_CARDS).toBe('object')
  })

  it('type-level: cancelling is not a RunStatus and waiting is not a RunTerminalStatus', () => {
    // @ts-expect-error cancelling 不是第七态
    const cancelling: spec.RunStatus = 'cancelling'
    // @ts-expect-error waiting 非终态
    const waitingTerminal: spec.RunTerminalStatus = 'waiting'
    // @ts-expect-error expired 只属 Operation/Wait，不进 RunStatus
    const expiredRun: spec.RunStatus = 'expired'
    expect([cancelling, waitingTerminal, expiredRun]).toEqual(['cancelling', 'waiting', 'expired'])
  })
})

describe('operation / wait / decision vocabularies', () => {
  it('OperationStatus is exactly ten states in fixed order; unknown is a non-terminal, non-dispatchable state', () => {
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
    const exact: Equal<
      spec.OperationStatus,
      'awaiting_input' | 'awaiting_approval' | 'ready' | 'dispatching' | 'succeeded' | 'failed' | 'rejected' | 'expired' | 'cancelled' | 'unknown'
    > = true
    expect(exact).toBe(true)
    expect(spec.OPERATION_TERMINAL_STATUSES).toEqual(['succeeded', 'failed', 'rejected', 'expired', 'cancelled'])
    expect(spec.OPERATION_TERMINAL_STATUSES as readonly string[]).not.toContain('unknown')
    expect(spec.OPERATION_DISPATCHABLE_STATUSES).toEqual(['ready'])
    expect(spec.isOperationStatus('unknown')).toBe(true)
    expect(spec.isOperationStatus('dispatching')).toBe(true)
    expect(spec.isOperationStatus('pending')).toBe(false)
    expect(spec.isOperationTerminal('unknown')).toBe(false)
    expect(spec.isOperationTerminal('dispatching')).toBe(false)
    expect(spec.isOperationTerminal('succeeded')).toBe(true)
    expect(spec.isOperationTerminal('cancelled')).toBe(true)
  })

  it('type-level: unknown is an OperationStatus but not an OperationTerminalStatus', () => {
    const status: spec.OperationStatus = 'unknown'
    // @ts-expect-error unknown 不在 OPERATION_TERMINAL_STATUSES 五值中
    const terminalUnknown: spec.OperationTerminalStatus = 'unknown'
    // @ts-expect-error dispatching 不是终态
    const terminalDispatching: spec.OperationTerminalStatus = 'dispatching'
    expect([status, terminalUnknown, terminalDispatching]).toEqual(['unknown', 'unknown', 'dispatching'])
  })

  it('WaitKind / WaitStatus / DecisionAction vocabularies and the wait terminal guard', () => {
    expect(spec.WAIT_KINDS).toEqual(['input', 'approval'])
    expect(spec.WAIT_STATUSES).toEqual(['open', 'submitted', 'approved', 'rejected', 'expired', 'cancelled'])
    expect(spec.DECISION_ACTIONS).toEqual(['approve', 'reject'])
    expect(spec.isWaitTerminal('open')).toBe(false)
    for (const status of ['submitted', 'approved', 'rejected', 'expired', 'cancelled'] as const) {
      expect(spec.isWaitTerminal(status)).toBe(true)
    }
    // @ts-expect-error approved 只属 approval 等待
    const wrongWaitStatus: spec.WaitStatus = 'approved_by_anyone'
    // @ts-expect-error 决定动作独立命名，不复用旧 APPROVAL_STATUSES 的 pending
    const wrongAction: spec.DecisionAction = 'pending'
    expect([wrongWaitStatus, wrongAction]).toEqual(['approved_by_anyone', 'pending'])
  })
})
