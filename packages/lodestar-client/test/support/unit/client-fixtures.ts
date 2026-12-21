import type { DecisionView, InputSubmissionView, RunEventEnvelope, RunSnapshot, RunView, TransientDeltaFrame, WaitView } from '../../../src/index.js'
export const T0 = '2026-12-18T00:00:00.000Z'
export const T1 = '2026-12-18T00:00:01.000Z'
export const RUN_ID = 'run_1'
export const CONVERSATION_ID = 'conv_opaque_9f3'

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

export function runView(overrides: Partial<RunView> = {}): RunView {
  return {
    id: RUN_ID,
    actorId: 'u1',
    status: 'running',
    createdAt: T0,
    updatedAt: T0,
    waitingCount: 0,
    lastEventSeq: 0,
    ...overrides,
  }
}

export function inputWait(overrides: Partial<Extract<WaitView, { kind: 'input' }>> = {}): Extract<WaitView, { kind: 'input' }> {
  return {
    id: 'wait_input',
    runId: RUN_ID,
    operationId: 'op_input',
    kind: 'input',
    toolName: 'device.reboot',
    status: 'open',
    inputVersion: 1,
    createdAt: T0,
    expiresAt: T1,
    form: {
      missing: ['params.host'],
      fields: [{ path: 'params.host', label: '主机', required: true, schema: { type: 'string' } }],
    },
    ...overrides,
  }
}

export function approvalWait(overrides: Partial<Extract<WaitView, { kind: 'approval' }>> = {}): Extract<WaitView, { kind: 'approval' }> {
  return {
    id: 'wait_approval',
    runId: RUN_ID,
    operationId: 'op_approval',
    kind: 'approval',
    toolName: 'alarm.ack',
    status: 'open',
    inputVersion: 1,
    createdAt: T0,
    expiresAt: T1,
    toolKind: 'business.command',
    riskLevel: 'R2',
    summary: '确认报警',
    argsRedacted: { alarmId: 'a1' },
    decisionRule: 'single_actor',
    ...overrides,
  }
}

export function snapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    run: runView({ waitingCount: 2, lastEventSeq: 5 }),
    waits: [approvalWait(), inputWait()],
    operations: [],
    lastEventSeq: 5,
    ...overrides,
  }
}

export function decisionView(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec_1',
    waitId: 'wait_approval',
    operationId: 'op_approval',
    inputVersion: 1,
    action: 'approve',
    actorId: 'u1',
    actorName: '张三',
    decidedAt: T1,
    ...overrides,
  }
}

export function inputSubmission(overrides: Partial<InputSubmissionView> = {}): InputSubmissionView {
  return {
    id: 'sub_1',
    waitId: 'wait_input',
    operationId: 'op_input',
    inputVersion: 2,
    operationStatus: 'ready',
    submittedAt: T1,
    submittedBy: 'u1',
    ...overrides,
  }
}

export function persistent(seq: number, type: RunEventEnvelope['type'], payload: RunEventEnvelope['payload']): RunEventEnvelope {
  return { v: 2, seq, runId: RUN_ID, type, at: T0, payload } as RunEventEnvelope
}

export function deltaFrame(text: string, messageId = 'msg_tmp'): TransientDeltaFrame {
  return { v: 2, type: 'message.delta', runId: RUN_ID, messageId, text, attemptId: 'attempt_1' }
}

export function toolCallGenerated(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    type: 'tool.call.generated',
    runId: RUN_ID,
    attemptId: 'attempt_1',
    messageId: 'msg_tmp',
    toolCallId: 'call_1',
    index: 0,
    toolName: 'alarm.query',
    title: '查询报警',
    ...overrides,
  }
}

export function highlightIssued(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    type: 'ui.highlight.issued',
    runId: RUN_ID,
    attemptId: 'attempt_1',
    operationId: 'op_highlight',
    toolCallId: 'call_1',
    target: 'latest-answer',
    ...overrides,
  }
}

export function toastIssued(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    type: 'ui.toast.issued',
    runId: RUN_ID,
    attemptId: 'attempt_1',
    operationId: 'op_toast',
    toolCallId: 'call_1',
    text: '查询完成',
    ...overrides,
  }
}

export function streamReady(runId = RUN_ID): Record<string, unknown> {
  return { v: 2, type: 'stream-ready', runId }
}

export function deltaText(frame: TransientDeltaFrame): string {
  return frame.type === 'message.delta' ? frame.text : ''
}

export function frame(event: string, data: unknown, id?: number, rawData?: string): string {
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${rawData ?? JSON.stringify(data)}\n\n`
}

export function sseResponse(chunks: string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' }, ...init }
  )
}

export const RUN_FINISHED = persistent(2, 'run.finished', {
  status: 'completed',
  answer: '完成',
  endedAt: T1,
})

export const W6_CONVERSATION_ID = 'conv_opaque_w6'

export function summary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: W6_CONVERSATION_ID,
    title: '设备巡检',
    createdAt: T0,
    updatedAt: T1,
    pendingApprovalCount: 1,
    pendingInputCount: 2,
    pendingWaitCount: 3,
    ...overrides,
  }
}

export function catalog(toolTitle = '查询报警'): Record<string, unknown> {
  return {
    capset: 'internal-capset-must-not-leak',
    writeTools: 'on',
    withheld: [{ tool: 'secret.tool', reason: 'internal' }],
    diagnostics: [{ kind: 'degraded', reason: 'internal' }],
    tools: [
      {
        name: 'alarm.query',
        title: toolTitle,
        kind: 'business.query',
        internalFlag: 'must-not-leak',
        ui: { card: 'table', title: '报警卡片', anyDisplayKey: 'kept-by-ui-contract' },
        inputSchema: {
          type: 'object',
          title: 'root-unknown-field',
          evilRoot: true,
          properties: {
            alarmId: {
              type: 'string',
              title: '报警编号',
              secretField: 'must-not-leak',
              enum: ['A-1', 'B-2'],
              default: 'A-1',
              additionalProperties: false,
              required: ['nested'],
              properties: { nested: { type: 'string', extraNested: 'drop' } },
            },
          },
          required: ['alarmId'],
          additionalProperties: false,
        },
      },
    ],
  }
}
