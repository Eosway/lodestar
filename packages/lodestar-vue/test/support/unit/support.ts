import { vi } from 'vitest'

import {
  createLodestarClient,
  type ApprovalWaitView,
  type AssistantMessageEntryView,
  type CancelRunResponse,
  type DecisionAction,
  type DecisionView,
  type EntriesPageResponse,
  type InputSubmissionView,
  type InputWaitView,
  type OperationView,
  type RunEvent,
  type RunSnapshot,
  type RunView,
  type SessionEntryView,
  type ToolResultEntryView,
  type UserInputEntryView,
} from '../../../src/index.js'

export const T0 = '2026-12-18T00:00:00.000Z'
export const T1 = '2026-12-18T00:00:01.000Z'

export function runView(overrides: Partial<RunView> = {}): RunView {
  return {
    id: 'run-1',
    conversationId: 'conv-1',
    actorId: 'actor-1',
    status: 'waiting',
    createdAt: T0,
    updatedAt: T0,
    waitingCount: 0,
    lastEventSeq: 0,
    ...overrides,
  }
}

export function approvalWait(overrides: Partial<ApprovalWaitView> = {}): ApprovalWaitView {
  return {
    id: 'wait-a1',
    runId: 'run-1',
    operationId: 'op-a1',
    toolName: 'alarm.ack',
    toolKind: 'business.command',
    status: 'open',
    inputVersion: 1,
    createdAt: T0,
    expiresAt: '2026-12-18T00:10:00.000Z',
    kind: 'approval',
    riskLevel: 'R2',
    summary: '确认处置报警',
    argsRedacted: { alarmId: 'A-1' },
    decisionRule: 'single_actor',
    ...overrides,
  }
}

export function inputWait(overrides: Partial<InputWaitView> = {}): InputWaitView {
  return {
    id: 'wait-i1',
    runId: 'run-1',
    operationId: 'op-i1',
    toolName: 'device.command',
    status: 'open',
    inputVersion: 1,
    createdAt: T0,
    expiresAt: '2026-12-18T00:10:00.000Z',
    kind: 'input',
    form: {
      missing: ['deviceId'],
      fields: [{ path: 'deviceId', label: '设备编号', required: true, schema: { type: 'string' } }],
    },
    ...overrides,
  }
}

export function operationView(overrides: Partial<OperationView> = {}): OperationView {
  return {
    id: 'op-1',
    runId: 'run-1',
    toolName: 'alarm.query',
    toolKind: 'business.query',
    riskLevel: 'R1',
    status: 'dispatching',
    inputVersion: 1,
    argsSummary: { alarmId: 'A-1' },
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  }
}

export function runSnapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    run: runView(),
    waits: [],
    operations: [],
    lastEventSeq: 0,
    ...overrides,
  }
}

export function decisionFor(wait: ApprovalWaitView, action: DecisionAction = 'approve', overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: `dec_${wait.id}`,
    waitId: wait.id,
    operationId: wait.operationId,
    inputVersion: wait.inputVersion,
    action,
    actorId: 'actor-1',
    decidedAt: T1,
    ...overrides,
  }
}

export function submissionFor(wait: InputWaitView, overrides: Partial<InputSubmissionView> = {}): InputSubmissionView {
  return {
    id: `inp_${wait.id}`,
    waitId: wait.id,
    operationId: wait.operationId,
    inputVersion: wait.inputVersion + 1,
    operationStatus: 'ready',
    submittedAt: T1,
    submittedBy: 'actor-1',
    ...overrides,
  }
}

export function cancelReceipt(runId = 'run-1', overrides: Partial<CancelRunResponse> = {}): CancelRunResponse {
  return { runId, accepted: true, cancelRequestedAt: T1, ...overrides }
}

export function runEvent<T extends RunEvent['type']>(
  seq: number,
  type: T,
  payload: Extract<RunEvent, { type: T }>['payload'],
  overrides: { runId?: string; at?: string } = {}
): RunEvent {
  return { v: 2, seq, runId: overrides.runId ?? 'run-1', type, at: overrides.at ?? T0, payload } as RunEvent
}

export function userEntry(seq: number, text: string, overrides: Partial<UserInputEntryView> = {}): UserInputEntryView {
  return { id: `entry_u_${seq}`, conversationId: 'conv-1', runId: 'run-1', seq, createdAt: T0, kind: 'user_input', text, ...overrides }
}

export function assistantEntry(
  seq: number,
  text: string,
  toolCalls: AssistantMessageEntryView['toolCalls'] = [],
  overrides: Partial<AssistantMessageEntryView> = {}
): AssistantMessageEntryView {
  return { id: `entry_a_${seq}`, conversationId: 'conv-1', runId: 'run-1', seq, createdAt: T0, kind: 'assistant_message', text, toolCalls, ...overrides }
}

export function toolResultEntry(seq: number, overrides: Partial<ToolResultEntryView> = {}): ToolResultEntryView {
  return {
    id: `entry_t_${seq}`,
    conversationId: 'conv-1',
    runId: 'run-1',
    seq,
    createdAt: T0,
    kind: 'tool_result',
    operationId: 'op-1',
    status: 'succeeded',
    text: '{"count":3}',
    truncated: false,
    isError: false,
    ...overrides,
  }
}

export function entriesPage(entries: SessionEntryView[], nextAfterSeq: number | null = null): EntriesPageResponse {
  return { entries, nextAfterSeq }
}

export function makeClient() {
  const fetchMock = vi.fn<typeof fetch>(async () => {
    throw new Error('unexpected real fetch')
  })
  const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })
  const subscribeEvents = vi.spyOn(client, 'subscribeEvents').mockResolvedValue()
  const getSnapshot = vi.spyOn(client, 'getSnapshot').mockResolvedValue(runSnapshot())
  const getRun = vi.spyOn(client, 'getRun').mockResolvedValue(runView())
  const listConversationItems = vi.spyOn(client, 'listConversationItems').mockResolvedValue(entriesPage([]))
  const createRun = vi.spyOn(client, 'createRun').mockResolvedValue({ runId: 'run-1', conversationId: 'conv-1' })
  const findRunByIdempotencyKey = vi.spyOn(client, 'findRunByIdempotencyKey').mockResolvedValue({ runId: 'run-1', conversationId: 'conv-1', replayed: true })
  const decideApproval = vi
    .spyOn(client, 'decideApproval')
    .mockImplementation(async (_runId, waitId, input) => decisionFor(approvalWait({ id: waitId }), input.decision))
  const submitForm = vi
    .spyOn(client, 'submitForm')
    .mockImplementation(async (_runId, waitId, input) => submissionFor(inputWait({ id: waitId, inputVersion: input.inputVersion })))
  const cancelRun = vi.spyOn(client, 'cancelRun').mockImplementation(async (runId) => cancelReceipt(runId))
  const createConversation = vi.spyOn(client, 'createConversation').mockResolvedValue({ conversationId: 'conv-created', title: '新会话', createdAt: T1 })
  const listConversations = vi.spyOn(client, 'listConversations').mockResolvedValue({ items: [] })
  const getConversation = vi.spyOn(client, 'getConversation').mockImplementation(async (conversationId) => ({
    conversation: {
      id: conversationId,
      title: '测试会话',
      createdAt: T0,
      updatedAt: T1,
      pendingApprovalCount: 0,
      pendingInputCount: 0,
      pendingWaitCount: 0,
    },
  }))
  const renameConversation = vi.spyOn(client, 'renameConversation').mockImplementation(async (conversationId, title) => ({ conversationId, title }))
  const archiveConversation = vi
    .spyOn(client, 'archiveConversation')
    .mockImplementation(async (conversationId, archived) => ({ conversationId, ...(archived ? { archivedAt: T1 } : {}) }))
  const capabilities = vi.spyOn(client, 'capabilities').mockResolvedValue({ tools: [] })

  return {
    client,
    fetchMock,
    subscribeEvents,
    getSnapshot,
    getRun,
    listConversationItems,
    createRun,
    findRunByIdempotencyKey,
    decideApproval,
    submitForm,
    cancelRun,
    createConversation,
    listConversations,
    getConversation,
    renameConversation,
    archiveConversation,
    capabilities,
  }
}

export type MockClient = ReturnType<typeof makeClient>
