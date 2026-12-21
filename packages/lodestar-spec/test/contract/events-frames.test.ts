import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

/** 键是否存在（含可选键）；若期望 absent 而实际存在，`const x: false = ...` 会在 tsc 阶段报错。 */
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

/** 结构相等（含可选性）；类型漂移时 `const x: true = ...` 编译失败。 */
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false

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
