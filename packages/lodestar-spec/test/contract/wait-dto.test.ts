import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

/** 键是否存在（含可选键）；若期望 absent 而实际存在，`const x: false = ...` 会在 tsc 阶段报错。 */
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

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
