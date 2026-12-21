import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

/** 键是否存在（含可选键）；若期望 absent 而实际存在，`const x: false = ...` 会在 tsc 阶段报错。 */
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

/** 结构相等（含可选性）；类型漂移时 `const x: true = ...` 编译失败。 */
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false

const runView: spec.RunView = {
  id: 'run_1',
  conversationId: 'conv_1',
  actorId: 'u1',
  status: 'running',
  createdAt: AT,
  updatedAt: AT,
  startedAt: AT,
  waitingCount: 0,
  lastEventSeq: 0,
}

const operation: spec.OperationView = {
  id: 'op_1',
  runId: 'run_1',
  toolName: 'alarm.close',
  toolKind: 'business.command',
  riskLevel: 'R2',
  status: 'awaiting_approval',
  inputVersion: 1,
  argsSummary: { alarmId: 'A1' },
  createdAt: AT,
  updatedAt: AT,
  waitId: 'wait_1',
}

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
  form: {
    missing: ['reason'],
    fields: [
      { path: 'reason', label: '原因', required: true, schema: { type: 'string' } },
      { path: 'token', required: true, schema: { type: 'string' }, secret: true },
    ],
  },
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

describe('RunView / RunSnapshot DTOs', () => {
  it('RunView carries read-only lastEventSeq, waitingCount and optional cancelRequestedAt; no status inventing', () => {
    expect(runView.lastEventSeq).toBe(0)
    expect(runView.waitingCount).toBe(0)
    const cancellingDisplay: spec.RunView = { ...runView, status: 'waiting', waitingCount: 1, cancelRequestedAt: AT }
    expect(cancellingDisplay.status).toBe('waiting')
    expect(cancellingDisplay.cancelRequestedAt).toBe(AT)
    expect(spec.isRunTerminal(cancellingDisplay.status)).toBe(false)
  })

  it('type-level: RunView rejects cancelling and null conversationId, and embeds no waits/operations/entries arrays', () => {
    // @ts-expect-error cancelling 不是第七态
    const cancelling: spec.RunView = { ...runView, status: 'cancelling' }
    // @ts-expect-error conversationId 缺键而非 null
    const nullConversation: spec.RunView = { ...runView, conversationId: null }
    // @ts-expect-error RunView 不内嵌 waits
    const withWaits: spec.RunView = { ...runView, waits: [] }
    // @ts-expect-error RunView 不内嵌 operations
    const withOperations: spec.RunView = { ...runView, operations: [] }
    // @ts-expect-error RunView 不内嵌 entries
    const withEntries: spec.RunView = { ...runView, entries: [] }
    expect([cancelling.status, nullConversation.conversationId, withWaits.id, withOperations.id, withEntries.id]).toEqual([
      'cancelling',
      null,
      'run_1',
      'run_1',
      'run_1',
    ])
  })

  it('RunSnapshot is exactly {run,waits,operations,lastEventSeq} and never carries entries', () => {
    const snapshot: spec.RunSnapshot = { run: runView, waits: [inputWait, approvalWait], operations: [operation], lastEventSeq: 0 }
    expect(Object.keys(snapshot).sort()).toEqual(['lastEventSeq', 'operations', 'run', 'waits'])
    const noEntries: HasKey<spec.RunSnapshot, 'entries'> = false
    expect(noEntries).toBe(false)
    expect(snapshot.run.lastEventSeq).toBe(snapshot.lastEventSeq)
    // @ts-expect-error R-b：RunSnapshot 保持紧凑，不加 entries
    const withEntries: spec.RunSnapshot = { ...snapshot, entries: [] }
    expect('entries' in withEntries).toBe(true)
  })

  it('RunFailure is an ErrorCode-based task-level failure with retryable flag', () => {
    const failure: spec.RunFailure = { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'write outcome unknown', retryable: false }
    expect(failure.code).toBe('OPERATION_OUTCOME_UNKNOWN')
    expect(failure.retryable).toBe(false)
    // @ts-expect-error RunFailure.code 是任务级 ErrorCode，不是 wire 小写码
    const wireCode: spec.RunFailure = { code: 'run_finished', message: 'x', retryable: false }
    expect(wireCode.message).toBe('x')
  })
})

describe('OperationOutcome / OperationView DTOs', () => {
  it('persists all six outcome kinds as a discriminated union keyed by kind', () => {
    const outcomes: readonly spec.OperationOutcome[] = [
      { kind: 'succeeded', outbound: true, auditId: 'aud_1', result: { summary: 'ok', elapsedMs: 12, waitMs: 0 } },
      { kind: 'failed', outbound: true, code: 'PRECONDITION_FAILED', reason: 'business_rejected', retryable: false, auditId: 'aud_2' },
      { kind: 'failed', outbound: false, code: 'INVALID_ARGUMENTS', reason: 'precheck_failed', retryable: false },
      { kind: 'rejected', outbound: false, decisionId: 'dec_1' },
      { kind: 'expired', outbound: false, waitId: 'wait_2' },
      { kind: 'cancelled', outbound: false },
      { kind: 'unknown', outbound: true, reason: 'transport_lost', auditId: 'aud_3' },
    ]
    expect(outcomes.map((o) => o.kind)).toEqual(['succeeded', 'failed', 'failed', 'rejected', 'expired', 'cancelled', 'unknown'])
    expect(outcomes.filter((o) => o.kind === 'unknown')).toHaveLength(1)
  })

  it('outbound literals per arm: failed is boolean (persistent), succeeded/unknown true, rejected/expired/cancelled false', () => {
    const failedOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'failed' }>['outbound'], boolean> = true
    const succeededOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'succeeded' }>['outbound'], true> = true
    const unknownOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'unknown' }>['outbound'], true> = true
    const rejectedOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'rejected' }>['outbound'], false> = true
    const expiredOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'expired' }>['outbound'], false> = true
    const cancelledOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'cancelled' }>['outbound'], false> = true
    expect([failedOutbound, succeededOutbound, unknownOutbound, rejectedOutbound, expiredOutbound, cancelledOutbound]).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ])
  })

  it('type-level: unknown never degrades into a failed-shaped outcome and only allows its three reasons', () => {
    // @ts-expect-error succeeded 臂必须 outbound:true
    const succeededOffline: spec.OperationOutcome = { kind: 'succeeded', outbound: false }
    // @ts-expect-error unknown 臂必须 outbound:true
    const unknownOffline: spec.OperationOutcome = { kind: 'unknown', outbound: false, reason: 'transport_lost' }
    // @ts-expect-error unknown 的 reason 只有 transport_lost/recovery_unconfirmed/response_unverifiable
    const unknownBadReason: spec.OperationOutcome = { kind: 'unknown', outbound: true, reason: 'business_rejected' }
    // @ts-expect-error failed 臂必须有 code/reason/retryable，不能只写 outbound
    const failedSkeleton: spec.OperationOutcome = { kind: 'failed', outbound: true }
    // 持久 failed 臂不接受 unknown 专用的任何 reason 键
    const failedAsUnknown: spec.OperationOutcome = {
      kind: 'failed',
      outbound: true,
      code: 'OPERATION_OUTCOME_UNKNOWN',
      reason: 'x',
      retryable: false,
      // @ts-expect-error unknown 臂的 reason 键结构不是 failed 臂的合法字段
      unknownReason: 'transport_lost',
    }
    expect([succeededOffline.kind, unknownOffline.kind, unknownBadReason.kind, failedSkeleton.kind, failedAsUnknown.kind]).toEqual([
      'succeeded',
      'unknown',
      'unknown',
      'failed',
      'failed',
    ])
  })

  it('OperationView carries waitId/decisionId/outcome optionally and unknown outcome is present when status is unknown', () => {
    const awaiting = operation
    expect(Object.hasOwn(awaiting, 'outcome')).toBe(false)
    const unknownOp: spec.OperationView = {
      ...awaiting,
      status: 'unknown',
      outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed', auditId: 'aud_9' },
    }
    expect(unknownOp.status).toBe('unknown')
    expect(unknownOp.outcome?.kind).toBe('unknown')
    const succeededOp: spec.OperationView = {
      id: 'op_2',
      runId: 'run_1',
      toolName: 'alarm.query',
      toolKind: 'business.query',
      status: 'succeeded',
      inputVersion: 1,
      createdAt: AT,
      updatedAt: AT,
      outcome: { kind: 'succeeded', outbound: true, result: { summary: 'ok' } },
    }
    // 未知工具缺 riskLevel 键（不是填 R0）
    expect(Object.hasOwn(succeededOp, 'riskLevel')).toBe(false)
    expect(succeededOp.outcome?.kind).toBe('succeeded')
    // @ts-expect-error riskLevel 只能是 spec RISK_LEVELS 五值
    const badRisk: spec.OperationView = { ...awaiting, riskLevel: 'R9' }
    // @ts-expect-error outcome 判别键只能是六种 kind
    const badOutcome: spec.OperationView = { ...awaiting, outcome: { kind: 'done', outbound: true } }
    expect([badRisk.riskLevel, badOutcome.status]).toEqual(['R9', 'awaiting_approval'])
  })

  it('OperationView carries canonical toolCallId optionally and never exposes provider or attempt internals', () => {
    const withToolCallId: spec.OperationView = { ...operation, toolCallId: 'tc_0123456789abcdef' }
    expect(withToolCallId.toolCallId).toBe('tc_0123456789abcdef')
    const updated: spec.OperationUpdatedView = { operation: withToolCallId }
    expect(updated.operation.toolCallId).toBe('tc_0123456789abcdef')
    const hasToolCallId: HasKey<spec.OperationView, 'toolCallId'> = true
    const hasProviderToolCallId: HasKey<spec.OperationView, 'providerToolCallId'> = false
    const hasAttemptId: HasKey<spec.OperationView, 'attemptId'> = false
    expect([hasToolCallId, hasProviderToolCallId, hasAttemptId]).toEqual([true, false, false])
    const hostInternal: spec.OperationView = { ...operation }
    expect(Object.hasOwn(hostInternal, 'toolCallId')).toBe(false)
    // @ts-expect-error toolCallId 只接受 string
    const badToolCallId: spec.OperationView = { ...operation, toolCallId: 42 }
    // @ts-expect-error provider 原始 id 属内部字段，不进 OperationView
    const withProvider: spec.OperationView = { ...operation, providerToolCallId: 'call_1' }
    expect([badToolCallId.status, withProvider.status]).toEqual(['awaiting_approval', 'awaiting_approval'])
  })
})

describe('WaitView / DecisionView / InputSubmissionView DTOs', () => {
  it('WaitView narrows by kind and each kind only allows its own statuses', () => {
    const approved: spec.ApprovalWaitView = { ...approvalWait, status: 'approved', resolvedAt: AT, decisionId: 'dec_1' }
    const label = (wait: spec.WaitView): string => (wait.kind === 'input' ? wait.form.missing.join(',') : wait.summary)
    expect(label(inputWait)).toBe('reason')
    expect(label(approved)).toBe('关闭设备 A1 的报警')
    expect(approved.decisionId).toBe('dec_1')
    expect(approved.resolvedAt).toBe(AT)
    expect(Object.hasOwn(approvalWait, 'decisionId')).toBe(false)
    // @ts-expect-error 补参等待没有 approved 结论
    const inputApproved: spec.InputWaitView = { ...inputWait, status: 'approved' }
    // @ts-expect-error 确认等待没有 submitted 状态
    const approvalSubmitted: spec.ApprovalWaitView = { ...approvalWait, status: 'submitted' }
    // @ts-expect-error approved 只属 approval 等待
    const wrongKind: spec.WaitView = { ...inputWait, status: 'approved' }
    expect([inputApproved.status, approvalSubmitted.status, wrongKind.kind]).toEqual(['approved', 'submitted', 'input'])
  })

  it('ApprovalWaitView keeps argsRedacted as a masked Record and toolCallId is optional on AssistantToolCallView', () => {
    const args: Readonly<Record<string, unknown>> = approvalWait.argsRedacted
    expect(args).toEqual({ alarmId: 'A1', token: '***' })
    const withToolCallId: spec.AssistantToolCallView = {
      operationId: 'op_1',
      toolCallId: 'call_1',
      toolName: 'alarm.close',
      toolKind: 'business.command',
      arguments: { alarmId: 'A1' },
    }
    const withoutToolCallId: spec.AssistantToolCallView = {
      operationId: 'op_1',
      toolName: 'alarm.close',
      toolKind: 'business.command',
      arguments: {},
    }
    expect(withToolCallId.toolCallId).toBe('call_1')
    expect(Object.hasOwn(withoutToolCallId, 'toolCallId')).toBe(false)
    // @ts-expect-error argsRedacted 必须是已脱敏的纯数据 Record，不是原文串
    const rawArgs: spec.ApprovalWaitView = { ...approvalWait, argsRedacted: '{"alarmId":"A1"}' }
    expect(rawArgs.kind).toBe('approval')
  })

  it('DecisionView / InputSubmissionView / request DTOs never carry runId or resumedRunId (compile-time and runtime keys)', () => {
    const decisionRunId: HasKey<spec.DecisionView, 'runId'> = false
    const decisionResumed: HasKey<spec.DecisionView, 'resumedRunId'> = false
    const submissionRunId: HasKey<spec.InputSubmissionView, 'runId'> = false
    const submissionResumed: HasKey<spec.InputSubmissionView, 'resumedRunId'> = false
    const decisionRequestRunId: HasKey<spec.DecisionRequest, 'runId'> = false
    const decisionRequestResumed: HasKey<spec.DecisionRequest, 'resumedRunId'> = false
    const inputRequestRunId: HasKey<spec.InputSubmitRequest, 'runId'> = false
    const inputRequestResumed: HasKey<spec.InputSubmitRequest, 'resumedRunId'> = false
    const recordedRunId: HasKey<spec.DecisionRecordedView['decision'], 'runId'> = false
    const submittedRunId: HasKey<spec.InputSubmittedView['submission'], 'runId'> = false
    expect([
      decisionRunId,
      decisionResumed,
      submissionRunId,
      submissionResumed,
      decisionRequestRunId,
      decisionRequestResumed,
      inputRequestRunId,
      inputRequestResumed,
      recordedRunId,
      submittedRunId,
    ]).toEqual([false, false, false, false, false, false, false, false, false, false])
    expect(Object.keys(decision)).not.toContain('runId')
    expect(Object.keys(decision)).not.toContain('resumedRunId')
    expect(Object.keys(submission)).not.toContain('runId')
    expect(Object.keys(submission)).not.toContain('resumedRunId')
    expect(decision.id).toBe('dec_1')
    expect(submission.operationStatus).toBe('awaiting_approval')
  })

  it('type-level: adding runId or resumedRunId to decision/input DTOs is rejected', () => {
    // @ts-expect-error DecisionView 不得含 runId
    const decisionWithRunId: spec.DecisionView = { ...decision, runId: 'run_1' }
    // @ts-expect-error DecisionView 不得含 resumedRunId
    const decisionWithResumed: spec.DecisionView = { ...decision, resumedRunId: 'run_1' }
    // @ts-expect-error InputSubmissionView 不得含 runId
    const submissionWithRunId: spec.InputSubmissionView = { ...submission, runId: 'run_1' }
    // @ts-expect-error InputSubmissionView 不得含 resumedRunId
    const submissionWithResumed: spec.InputSubmissionView = { ...submission, resumedRunId: 'run_1' }
    // @ts-expect-error DecisionRequest 不得含 runId
    const requestWithRunId: spec.DecisionRequest = { decision: 'approve', runId: 'run_1' }
    // @ts-expect-error InputSubmitRequest 不得含 resumedRunId
    const inputWithResumed: spec.InputSubmitRequest = { inputVersion: 1, values: {}, resumedRunId: 'run_1' }
    expect([
      decisionWithRunId.id,
      decisionWithResumed.id,
      submissionWithRunId.id,
      submissionWithResumed.id,
      requestWithRunId.decision,
      inputWithResumed.inputVersion,
    ]).toEqual(['dec_1', 'dec_1', 'inp_1', 'inp_1', 'approve', 1])
  })

  it('InputSubmissionView operationStatus only allows awaiting_input / awaiting_approval / ready', () => {
    const stillMissing: spec.InputSubmissionView = {
      ...submission,
      operationStatus: 'awaiting_input',
      missing: ['reason'],
    }
    const ready: spec.InputSubmissionView = { ...submission, operationStatus: 'ready' }
    expect(stillMissing.missing).toEqual(['reason'])
    expect(ready.operationStatus).toBe('ready')
    // @ts-expect-error 补参回执绝不返回 dispatching/succeeded 等执行态
    const executing: spec.InputSubmissionView = { ...submission, operationStatus: 'dispatching' }
    // @ts-expect-error decision 只能是 approve/reject
    const badDecision: spec.DecisionRequest = { decision: 'approved' }
    expect([executing.operationStatus, badDecision.decision]).toEqual(['dispatching', 'approved'])
  })

  it('InputSubmissionView has no validationErrors; InvalidWaitInputDetails is the only structured error shape', () => {
    const hasValidationErrors: HasKey<spec.InputSubmissionView, 'validationErrors'> = false
    expect(hasValidationErrors).toBe(false)
    expect(Object.keys(submission)).not.toContain('validationErrors')
    const details: spec.InvalidWaitInputDetails = {
      missing: ['reason'],
      errors: [
        { path: '/count', message: '类型不符', keyword: 'type' },
        { path: '', message: '根必须为对象' },
      ],
    }
    expect(Object.keys(details).sort()).toEqual(['errors', 'missing'])
    expect(details.errors[0]?.keyword).toBe('type')
    expect(Object.hasOwn(details.errors[1] ?? {}, 'keyword')).toBe(false)
    const noKeyword: spec.InvalidWaitInputDetails = { missing: [], errors: [{ path: '/a~1b', message: '字段不允许' }] }
    expect(noKeyword.errors[0]?.path).toBe('/a~1b')
    // @ts-expect-error InputSubmissionView 已删除 validationErrors
    const withErrors: spec.InputSubmissionView = { ...submission, validationErrors: ['x'] }
    // @ts-expect-error InvalidWaitInputDetails.errors[].path 必填
    const badDetails: spec.InvalidWaitInputDetails = { missing: [], errors: [{ message: 'x' }] }
    // @ts-expect-error InvalidWaitInputDetails 只含 missing 与 errors，不带 reason
    const withReason: spec.InvalidWaitInputDetails = { missing: [], errors: [], reason: 'x' }
    expect([withErrors.id, badDetails.missing, withReason.missing]).toEqual(['inp_1', [], []])
  })

  it('N1 WaitListResponse has lastEventSeq and waits only (no outer runId)', () => {
    const list: spec.WaitListResponse = { lastEventSeq: 3, waits: [inputWait, approvalWait] }
    expect(Object.keys(list).sort()).toEqual(['lastEventSeq', 'waits'])
    const outerRunId: HasKey<spec.WaitListResponse, 'runId'> = false
    expect(outerRunId).toBe(false)
    // @ts-expect-error 外层不再放 runId，run 身份来自路径或各 WaitView.runId
    const withOuterRunId: spec.WaitListResponse = { ...list, runId: 'run_1' }
    expect(withOuterRunId.lastEventSeq).toBe(3)
  })
})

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

describe('persistent events (exactly ten types) and transient frame', () => {
  it('RUN_EVENT_TYPES is exactly ten business events in fixed order and excludes message.delta', () => {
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
    const exact: Equal<
      spec.RunEventType,
      | 'run.status'
      | 'run.finished'
      | 'message.completed'
      | 'operation.updated'
      | 'wait.opened'
      | 'wait.closed'
      | 'decision.recorded'
      | 'input.submitted'
      | 'entry.appended'
      | 'ui.navigate.issued'
    > = true
    expect(exact).toBe(true)
    expect(spec.RUN_EVENT_TYPES).toHaveLength(10)
    expect(new Set(spec.RUN_EVENT_TYPES).size).toBe(10)
    expect(spec.RUN_EVENT_TYPES as readonly string[]).not.toContain('message.delta')
    for (const old of [
      'run.start',
      'run.end',
      'tool.start',
      'tool.end',
      'task.update',
      'approval.required',
      'confirmation.required',
      'confirmation.expired',
      'item.appended',
      'error',
      'ui.navigate',
      'ui.highlight.issued',
      'ui.toast.issued',
      'tool.call.generated',
    ]) {
      expect(spec.RUN_EVENT_TYPES as readonly string[]).not.toContain(old)
    }
  })

  it('RunEventPayloadMap covers the same ten keys and every payload view fits', () => {
    const payloadMap: { readonly [K in spec.RunEventType]: spec.RunEventPayloadMap[K] } = {
      'run.status': { status: 'waiting', waitingCount: 1, cancelRequestedAt: AT },
      'run.finished': { status: 'completed', answer: 'done' },
      'message.completed': { entryId: 'entry_2', messageId: 'msg_1', text: '我来处理' },
      'operation.updated': { operation },
      'wait.opened': { wait: approvalWait },
      'wait.closed': { wait: { ...approvalWait, status: 'approved', resolvedAt: AT, decisionId: 'dec_1' } },
      'decision.recorded': { decision },
      'input.submitted': { submission },
      'entry.appended': { entryId: 'entry_1', seq: 1, kind: 'user_input' },
      'ui.navigate.issued': { operationId: 'op_1', toolCallId: 'tc_1', route: '/alarm', query: { id: 'A1' } },
    }
    expect(Object.keys(payloadMap).sort()).toEqual([...spec.RUN_EVENT_TYPES].sort())
    const toolCallsEvent: spec.MessageCompletedView = {
      entryId: 'entry_2',
      messageId: 'msg_2',
      text: 'done',
      toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1' }, { operationId: 'op_2' }],
    }
    expect(toolCallsEvent.toolCalls?.map((c) => c.operationId)).toEqual(['op_1', 'op_2'])
    // @ts-expect-error message.completed.toolCalls 每项必须有 operationId
    const badToolCalls: spec.MessageCompletedView = { entryId: 'entry_2', messageId: 'msg_2', text: 'done', toolCalls: [{ toolCallId: 'call_1' }] }
    expect(badToolCalls.text).toBe('done')
    const navigateView: spec.UiNavigateIssuedView = { operationId: 'op_1', route: '/alarm', query: { id: 'A1' } }
    const highlightView: spec.UiHighlightIssuedView = { operationId: 'op_2', target: 'latest-answer' }
    const toastView: spec.UiToastIssuedView = { operationId: 'op_3', text: '已处理' }
    const withToolCall: spec.UiNavigateIssuedView = { ...navigateView, toolCallId: 'tc_1' }
    expect([withToolCall.toolCallId, Object.hasOwn(highlightView, 'toolCallId'), Object.hasOwn(toastView, 'toolCallId')]).toEqual(['tc_1', false, false])
    expect(Object.keys(navigateView).sort()).toEqual(['operationId', 'query', 'route'])
    expect(Object.keys(highlightView).sort()).toEqual(['operationId', 'target'])
    expect(Object.keys(toastView).sort()).toEqual(['operationId', 'text'])
    // @ts-expect-error UiNavigateIssuedView 必须带稳定关联的 operationId
    const navigateWithoutOperation: spec.UiNavigateIssuedView = { route: '/alarm' }
    // @ts-expect-error UiHighlightIssuedView 必须带 target
    const highlightWithoutTarget: spec.UiHighlightIssuedView = { operationId: 'op_2' }
    // @ts-expect-error UiToastIssuedView 必须带 text
    const toastWithoutText: spec.UiToastIssuedView = { operationId: 'op_3' }
    // @ts-expect-error 旧 UiNavigateView 已删除，无兼容别名
    const oldNavigateView: spec.UiNavigateView = { operationId: 'op_1', route: '/alarm' }
    // @ts-expect-error 旧 UiNavigatePayload 已从 spec 删除
    const oldNavigatePayload: spec.UiNavigatePayload = { toolCallId: 'tc_1', route: '/alarm' }
    expect([
      navigateWithoutOperation.route,
      highlightWithoutTarget.operationId,
      toastWithoutText.operationId,
      oldNavigateView.route,
      oldNavigatePayload.route,
    ]).toEqual(['/alarm', 'op_2', 'op_3', '/alarm', '/alarm'])
  })

  it('RunEvent is a discriminated union over envelope type and narrows payload by type', () => {
    const finished: spec.RunEvent = { v: 2, seq: 2, runId: 'run_1', type: 'run.finished', at: AT, payload: { status: 'completed', answer: 'ok' } }
    const appended: spec.RunEvent = {
      v: 2,
      seq: 3,
      runId: 'run_1',
      type: 'entry.appended',
      at: AT,
      payload: { entryId: 'entry_1', seq: 1, kind: 'user_input' },
    }
    const decisionEvent: spec.RunEvent = { v: 2, seq: 4, runId: 'run_1', type: 'decision.recorded', at: AT, payload: { decision } }
    const read = (event: spec.RunEvent): string => {
      switch (event.type) {
        case 'run.finished':
          return event.payload.status
        case 'entry.appended':
          return `${event.payload.kind}:${event.payload.seq}`
        case 'decision.recorded':
          return event.payload.decision.id
        default:
          return event.type
      }
    }
    expect([finished, appended, decisionEvent].map(read)).toEqual(['completed', 'user_input:1', 'dec_1'])
  })

  it('RunStatusPayload only expresses non-terminal statuses and carries optional cancelRequestedAt', () => {
    const queued: spec.RunStatusPayload = { status: 'queued', waitingCount: 0 }
    const cancelling: spec.RunStatusPayload = { status: 'waiting', waitingCount: 1, cancelRequestedAt: AT }
    expect(queued.status).toBe('queued')
    expect(cancelling.cancelRequestedAt).toBe(AT)
    // @ts-expect-error run.status 只表达非终态，终态只由 run.finished 表达
    const completedStatus: spec.RunStatusPayload = { status: 'completed', waitingCount: 0 }
    // @ts-expect-error expired 不进 run 词表
    const expiredStatus: spec.RunStatusPayload = { status: 'expired', waitingCount: 0 }
    // @ts-expect-error cancelling 不是第七态
    const cancellingStatus: spec.RunStatusPayload = { status: 'cancelling', waitingCount: 1, cancelRequestedAt: AT }
    expect([completedStatus.status, expiredStatus.status, cancellingStatus.status]).toEqual(['completed', 'expired', 'cancelling'])
  })

  it('RunFinishedPayload only uses terminal RunStatus values and drops needsInput/expired', () => {
    const completed: spec.RunFinishedPayload = { status: 'completed', answer: 'ok' }
    const failed: spec.RunFinishedPayload = {
      status: 'failed',
      failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'write outcome unknown', retryable: false },
      cancelRequestedAt: AT,
    }
    expect(completed.status).toBe('completed')
    expect(failed.failure?.code).toBe('OPERATION_OUTCOME_UNKNOWN')
    // @ts-expect-error waiting 非终态
    const waitingFinished: spec.RunFinishedPayload = { status: 'waiting' }
    // @ts-expect-error expired 不进 RunStatus
    const expiredFinished: spec.RunFinishedPayload = { status: 'expired' }
    // @ts-expect-error needsInput 已被等待模型取代
    const needsInputFinished: spec.RunFinishedPayload = { status: 'failed', needsInput: true }
    expect([waitingFinished.status, expiredFinished.status, needsInputFinished.status]).toEqual(['waiting', 'expired', 'failed'])
  })

  it('type-level: envelope v is 2, message.delta is not a persistent event type and no extra seq/at appears on the frame', () => {
    // @ts-expect-error 信封版本固定 2
    const v1: spec.RunEventEnvelope = { v: 1, seq: 1, runId: 'run_1', type: 'run.status', at: AT, payload: { status: 'queued', waitingCount: 0 } }
    // @ts-expect-error message.delta 不在持久事件词表
    const deltaEnvelope: spec.RunEventEnvelope = { v: 2, seq: 1, runId: 'run_1', type: 'message.delta', at: AT, payload: { text: 'x' } }
    expect([v1.v, deltaEnvelope.type]).toEqual([1, 'message.delta'])
  })

  it('TransientDeltaFrame is exactly a four-member union with precise fields and no seq/at/id/retry', () => {
    const delta: spec.TransientDeltaFrame = { v: 2, type: 'message.delta', runId: 'run_1', messageId: 'msg_1', text: '你' }
    const deltaWithAttempt: spec.TransientDeltaFrame = { ...delta, type: 'message.delta', attemptId: 'attempt_1' }
    const generated: spec.TransientDeltaFrame = {
      v: 2,
      type: 'tool.call.generated',
      runId: 'run_1',
      attemptId: 'attempt_1',
      messageId: 'msg_1',
      toolCallId: 'tc_0123456789abcdef',
      index: 0,
      toolName: 'ui.navigate',
    }
    const generatedWithTitle: spec.TransientDeltaFrame = { ...generated, type: 'tool.call.generated', title: '打开页面' }
    const highlight: spec.TransientDeltaFrame = {
      v: 2,
      type: 'ui.highlight.issued',
      runId: 'run_1',
      attemptId: 'dispatch_1',
      operationId: 'op_1',
      target: 'latest-answer',
    }
    const highlightWithCall: spec.TransientDeltaFrame = {
      ...highlight,
      type: 'ui.highlight.issued',
      toolCallId: 'tc_0123456789abcdef',
    }
    const toast: spec.TransientDeltaFrame = {
      v: 2,
      type: 'ui.toast.issued',
      runId: 'run_1',
      attemptId: 'attempt_2',
      operationId: 'op_2',
      text: '完成',
    }
    const toastWithCall: spec.TransientDeltaFrame = { ...toast, type: 'ui.toast.issued', toolCallId: 'tc_fedcba9876543210' }

    expect(Object.keys(delta).sort()).toEqual(['messageId', 'runId', 'text', 'type', 'v'])
    expect(Object.keys(generated).sort()).toEqual(['attemptId', 'index', 'messageId', 'runId', 'toolCallId', 'toolName', 'type', 'v'])
    expect(Object.keys(generatedWithTitle).sort()).toEqual(['attemptId', 'index', 'messageId', 'runId', 'title', 'toolCallId', 'toolName', 'type', 'v'])
    expect(Object.keys(highlight).sort()).toEqual(['attemptId', 'operationId', 'runId', 'target', 'type', 'v'])
    expect(Object.keys(toast).sort()).toEqual(['attemptId', 'operationId', 'runId', 'text', 'type', 'v'])
    expect([
      (deltaWithAttempt as { attemptId?: string }).attemptId,
      (generatedWithTitle as { title?: string }).title,
      (highlightWithCall as { toolCallId?: string }).toolCallId,
      (toastWithCall as { toolCallId?: string }).toolCallId,
    ]).toEqual(['attempt_1', '打开页面', 'tc_0123456789abcdef', 'tc_fedcba9876543210'])

    const exactFrameTypes: Equal<spec.TransientDeltaFrame['type'], 'message.delta' | 'tool.call.generated' | 'ui.highlight.issued' | 'ui.toast.issued'> = true
    const exactDelta: Equal<
      Extract<spec.TransientDeltaFrame, { type: 'message.delta' }>,
      {
        readonly v: 2
        readonly type: 'message.delta'
        readonly runId: string
        readonly messageId: string
        readonly text: string
        readonly attemptId?: string
      }
    > = true
    const exactGenerated: Equal<
      Extract<spec.TransientDeltaFrame, { type: 'tool.call.generated' }>,
      {
        readonly v: 2
        readonly type: 'tool.call.generated'
        readonly runId: string
        readonly attemptId: string
        readonly messageId: string
        readonly toolCallId: string
        readonly index: number
        readonly toolName: string
        readonly title?: string
      }
    > = true
    const exactHighlight: Equal<
      Extract<spec.TransientDeltaFrame, { type: 'ui.highlight.issued' }>,
      {
        readonly v: 2
        readonly type: 'ui.highlight.issued'
        readonly runId: string
        readonly attemptId: string
        readonly operationId: string
        readonly toolCallId?: string
        readonly target: string
      }
    > = true
    const exactToast: Equal<
      Extract<spec.TransientDeltaFrame, { type: 'ui.toast.issued' }>,
      {
        readonly v: 2
        readonly type: 'ui.toast.issued'
        readonly runId: string
        readonly attemptId: string
        readonly operationId: string
        readonly toolCallId?: string
        readonly text: string
      }
    > = true
    expect([exactFrameTypes, exactDelta, exactGenerated, exactHighlight, exactToast]).toEqual([true, true, true, true, true])

    const hasSeq: HasKey<spec.TransientDeltaFrame, 'seq'> = false
    const hasAt: HasKey<spec.TransientDeltaFrame, 'at'> = false
    const hasId: HasKey<spec.TransientDeltaFrame, 'id'> = false
    const hasRetry: HasKey<spec.TransientDeltaFrame, 'retry'> = false
    const generatedHasArguments: HasKey<Extract<spec.TransientDeltaFrame, { type: 'tool.call.generated' }>, 'arguments'> = false
    const generatedHasResult: HasKey<Extract<spec.TransientDeltaFrame, { type: 'tool.call.generated' }>, 'result'> = false
    expect([hasSeq, hasAt, hasId, hasRetry, generatedHasArguments, generatedHasResult]).toEqual([false, false, false, false, false, false])

    // @ts-expect-error 瞬态帧无 seq
    const frameWithSeq: spec.TransientDeltaFrame = { ...delta, seq: 1 }
    // @ts-expect-error 瞬态帧无 at
    const frameWithAt: spec.TransientDeltaFrame = { ...generated, type: 'tool.call.generated', at: AT }
    // @ts-expect-error 瞬态帧无 id
    const frameWithId: spec.TransientDeltaFrame = { ...toast, type: 'ui.toast.issued', id: 'x' }
    // @ts-expect-error tool.call.generated 必须带 attemptId
    const generatedWithoutAttempt: spec.TransientDeltaFrame = {
      v: 2,
      type: 'tool.call.generated',
      runId: 'run_1',
      messageId: 'msg_1',
      toolCallId: 'tc_1',
      index: 0,
      toolName: 'ui.navigate',
    }
    // @ts-expect-error ui.highlight.issued 必须带 attemptId
    const highlightWithoutAttempt: spec.TransientDeltaFrame = {
      v: 2,
      type: 'ui.highlight.issued',
      runId: 'run_1',
      operationId: 'op_1',
      target: 'latest-answer',
    }
    // @ts-expect-error ui.toast.issued 必须带 attemptId
    const toastWithoutAttempt: spec.TransientDeltaFrame = { v: 2, type: 'ui.toast.issued', runId: 'run_1', operationId: 'op_2', text: '完成' }
    // @ts-expect-error index 必须为非负整数类型 number
    const generatedBadIndex: spec.TransientDeltaFrame = { ...generated, type: 'tool.call.generated', index: '0' }
    // @ts-expect-error attemptId 只能 string
    const highlightBadAttempt: spec.TransientDeltaFrame = { ...highlight, type: 'ui.highlight.issued', attemptId: 1 }
    // @ts-expect-error 旧 ui.navigate 不是瞬态帧类型
    const oldUiFrame: spec.TransientDeltaFrame = { v: 2, type: 'ui.navigate', runId: 'run_1', operationId: 'op_1', route: '/alarm' }
    // @ts-expect-error 旧 ui.navigate 不是持久事件类型
    const oldUiEvent: spec.RunEventEnvelope = { v: 2, seq: 1, runId: 'run_1', type: 'ui.navigate', at: AT, payload: {} }
    expect(Object.hasOwn(frameWithSeq, 'seq')).toBe(true)
    expect(Object.hasOwn(frameWithAt, 'at')).toBe(true)
    expect(Object.hasOwn(frameWithId, 'id')).toBe(true)
    expect([
      (frameWithSeq as unknown as Record<string, unknown>).seq,
      (frameWithAt as unknown as Record<string, unknown>).at,
      (frameWithId as unknown as Record<string, unknown>).id,
    ]).toEqual([1, AT, 'x'])
    expect([
      generatedWithoutAttempt.type,
      highlightWithoutAttempt.type,
      toastWithoutAttempt.type,
      generatedBadIndex.type,
      highlightBadAttempt.type,
      oldUiFrame.type,
      oldUiEvent.type,
    ]).toEqual(['tool.call.generated', 'ui.highlight.issued', 'ui.toast.issued', 'tool.call.generated', 'ui.highlight.issued', 'ui.navigate', 'ui.navigate'])
  })
})

describe('HTTP DTOs and type-level wire-code list', () => {
  it('CancelRunResponse is {runId,accepted:true,cancelRequestedAt} with no seventh status', () => {
    const accepted: spec.CancelRunResponse = { runId: 'run_1', accepted: true, cancelRequestedAt: AT }
    expect(Object.keys(accepted).sort()).toEqual(['accepted', 'cancelRequestedAt', 'runId'])
    const statusKey: HasKey<spec.CancelRunResponse, 'status'> = false
    expect(statusKey).toBe(false)
    // @ts-expect-error 取消响应不得带 status:'cancelling'
    const withStatus: spec.CancelRunResponse = { ...accepted, status: 'cancelling' }
    // @ts-expect-error accepted 只能是字面量 true
    const rejectedAccepted: spec.CancelRunResponse = { runId: 'run_1', accepted: false, cancelRequestedAt: AT }
    // @ts-expect-error cancelRequestedAt 必在
    const missingTime: spec.CancelRunResponse = { runId: 'run_1', accepted: true }
    expect('status' in withStatus).toBe(true)
    expect((withStatus as unknown as Record<string, unknown>).status).toBe('cancelling')
    expect([rejectedAccepted.accepted, missingTime.accepted]).toEqual([false, true])
  })

  it('CreateRunRequest / CreateRunResponse are the N7 logical-run entry shapes', () => {
    const request: spec.CreateRunRequest = { input: '关闭报警', routes: [{ path: '/alarm', title: '报警' }], conversationId: 'conv_1' }
    const created: spec.CreateRunResponse = { runId: 'run_1', conversationId: 'conv_1' }
    const replayed: spec.CreateRunResponse = { runId: 'run_1', replayed: true }
    expect(request.input).toBe('关闭报警')
    expect(created.runId.startsWith('run_')).toBe(true)
    expect(replayed.replayed).toBe(true)
    // @ts-expect-error replayed 只能是字面量 true（幂等重放）
    const falseReplay: spec.CreateRunResponse = { runId: 'run_1', replayed: false }
    // @ts-expect-error CreateRunResponse 不再返回 resumedRunId
    const resumed: spec.CreateRunResponse = { runId: 'run_1', resumedRunId: 'run_1' }
    expect([falseReplay.replayed, resumed.runId]).toEqual([false, 'run_1'])
  })

  it('the nine new wire codes are a type-only list (no runtime wire table in spec)', () => {
    const code: spec.WaitWireErrorCode = 'idempotency_key_conflict'
    const codes: readonly spec.WaitWireErrorCode[] = [
      'wait_not_found',
      'wait_already_decided',
      'wait_already_submitted',
      'wait_expired',
      'wait_cancelled',
      'wait_kind_mismatch',
      'wait_input_version_conflict',
      'invalid_wait_input',
      'idempotency_key_conflict',
    ]
    expect(new Set(codes).size).toBe(9)
    expect(code).toBe('idempotency_key_conflict')
    // @ts-expect-error 复用码 run_finished 不在 9 个新码清单里
    const reused: spec.WaitWireErrorCode = 'run_finished'
    expect(reused).toBe('run_finished')
    expect(Object.keys(spec)).not.toContain('WIRE_ERROR_CODES')
    expect(Object.keys(spec)).not.toContain('WAIT_WIRE_ERROR_CODES')
  })
})

describe('task-level OPERATION_OUTCOME_UNKNOWN error code', () => {
  it('is the 28th ERROR_CODE, maps to 500 and is not retryable', () => {
    expect(spec.ERROR_CODES).toHaveLength(28)
    expect(spec.ERROR_CODES.at(-1)).toBe('OPERATION_OUTCOME_UNKNOWN')
    expect(spec.ERROR_CODES as readonly string[]).not.toContain('wait_not_found')
    expect(spec.ERROR_HTTP_STATUS.OPERATION_OUTCOME_UNKNOWN).toBe(500)
    expect(spec.RETRYABLE_ERROR_CODES as readonly string[]).not.toContain('OPERATION_OUTCOME_UNKNOWN')
    expect(spec.isRetryable('OPERATION_OUTCOME_UNKNOWN')).toBe(false)
    expect(spec.errorBody('OPERATION_OUTCOME_UNKNOWN', 'write outcome unknown')).toEqual({
      code: 'OPERATION_OUTCOME_UNKNOWN',
      message: 'write outcome unknown',
      retryable: false,
    })
    const count: Equal<typeof spec.ERROR_CODES.length, 28> = true
    expect(count).toBe(true)
  })
})

describe('public surface hygiene', () => {
  it('exposes the new vocabulary guards and exposes no proof/internal/runtime names', () => {
    const keys = Object.keys(spec)
    for (const name of [
      'RUN_STATUSES',
      'RUN_TERMINAL_STATUSES',
      'isRunStatus',
      'isRunTerminal',
      'OPERATION_STATUSES',
      'OPERATION_TERMINAL_STATUSES',
      'isOperationStatus',
      'isOperationTerminal',
      'OPERATION_DISPATCHABLE_STATUSES',
      'WAIT_KINDS',
      'WAIT_STATUSES',
      'isWaitTerminal',
      'DECISION_ACTIONS',
      'SESSION_ENTRY_VIEW_KINDS',
      'RUN_EVENT_VERSION',
      'RUN_EVENT_TYPES',
      'ERROR_CODES',
      'ERROR_HTTP_STATUS',
    ]) {
      expect(keys).toContain(name)
    }
    for (const banned of [
      'OperationProofToken',
      'OperationProofBinding',
      'confirmationSecret',
      'signOperationProof',
      'verifyOperationProof',
      'RunState',
      'SessionEntry',
      'WIRE_ERROR_CODES',
      'AgentEvent',
      'UiNavigateView',
      'UiNavigatePayload',
    ]) {
      expect(keys).not.toContain(banned)
    }
  })

  it('spec source contains no proof internals, no RunState, no bare SessionEntry, no pi imports', () => {
    const srcDir = join(import.meta.dirname, '..', '..', 'src')
    const sources = readdirSync(srcDir)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => ({ file, text: readFileSync(join(srcDir, file), 'utf8') }))
    const forbidden: readonly { label: string; pattern: RegExp }[] = [
      { label: 'RunState', pattern: /\bRunState\b/ },
      { label: 'bare SessionEntry', pattern: /\bSessionEntry\b/ },
      {
        label: 'proof internals',
        pattern: /\b(OperationProofToken|OperationProofBinding|OPERATION_PROOF_VERSION|confirmationSecret|signOperationProof|verifyOperationProof)\b/,
      },
      { label: 'pi types/packages', pattern: /@earendil-works\/pi-|\bAgentEvent\b/ },
    ]
    const hits: string[] = []
    for (const { file, text } of sources) {
      for (const { label, pattern } of forbidden) {
        if (pattern.test(text)) hits.push(`${file}: ${label}`)
      }
    }
    expect(hits).toEqual([])
    expect(sources.map((s) => s.file)).toContain('run.ts')
    expect(sources.map((s) => s.file)).toContain('index.ts')
  })
})
