import {
  useLodestarTaskRun,
  type ConversationDetail,
  type EventStreamCursor,
  type SubscribeEventsOptions,
  type TransientDeltaFrame,
} from '../../../src/index.js'
import { T1, approvalWait, entriesPage, operationView, runSnapshot, runView, userEntry, type MockClient } from './support.js'

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function detail(conversationId: string, activeRunId?: string): ConversationDetail {
  return {
    conversation: {
      id: conversationId,
      title: `会话 ${conversationId}`,
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: T1,
      pendingApprovalCount: 0,
      pendingInputCount: 0,
      pendingWaitCount: 0,
      ...(activeRunId === undefined ? {} : { activeRunId }),
    },
  }
}

export function deltaFrame(runId: string, messageId: string, text: string, attemptId?: string): TransientDeltaFrame {
  return { v: 2, type: 'message.delta', runId, messageId, text, ...(attemptId === undefined ? {} : { attemptId }) }
}

export function controlStreams(mock: MockClient) {
  const options = new Map<string, SubscribeEventsOptions>()
  const alignments = new Map<string, number[]>()
  const cursorState = new Map<string, { cursor: number }>()
  mock.subscribeEvents.mockImplementation(async (runId, subscribeOptions) => {
    options.set(runId, subscribeOptions)
    const calls: number[] = []
    const cursor: EventStreamCursor = {
      get cursor() {
        return cursorState.get(runId)?.cursor ?? 0
      },
      alignTo(snapshotLastEventSeq: number) {
        calls.push(snapshotLastEventSeq)
        const state = cursorState.get(runId) ?? { cursor: 0 }
        state.cursor = Math.max(state.cursor, snapshotLastEventSeq)
        cursorState.set(runId, state)
      },
    }
    alignments.set(runId, calls)
    subscribeOptions.onCursorReady?.(cursor)
  })
  return {
    options(runId: string): SubscribeEventsOptions {
      const value = options.get(runId)
      if (value === undefined) throw new Error(`subscribeEvents was not called for ${runId}`)
      return value
    },
    emit(runId: string, event: Parameters<SubscribeEventsOptions['onEvent']>[0]): void {
      this.options(runId).onEvent(event)
    },
    delta(runId: string, frame: TransientDeltaFrame): void {
      this.options(runId).onDelta?.(frame)
    },
    signal(runId: string): AbortSignal | undefined {
      return this.options(runId).signal
    },
    alignments(runId: string): number[] {
      return alignments.get(runId) ?? []
    },
  }
}

export function visibleScreen(task: ReturnType<typeof useLodestarTaskRun>): unknown {
  return JSON.parse(
    JSON.stringify({
      conversationId: task.conversationId.value,
      runId: task.runId.value,
      status: task.status.value,
      messages: task.messages.value,
      waits: task.waits.value,
      operations: task.operations.value,
      streamingMessages: task.streamingMessages.value,
    })
  ) as unknown
}

export async function attachOldScreen(mock: MockClient, streams: ReturnType<typeof controlStreams>) {
  mock.getSnapshot.mockResolvedValueOnce(
    runSnapshot({
      run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      waits: [approvalWait({ id: 'wait-old', operationId: 'op-old', runId: 'run-1' })],
      operations: [operationView({ id: 'op-old', runId: 'run-1' })],
      lastEventSeq: 0,
    })
  )
  mock.listConversationItems.mockResolvedValueOnce(entriesPage([userEntry(1, '旧历史', { conversationId: 'conv-1', runId: 'run-1' })]))
  const task = useLodestarTaskRun(mock.client)
  await task.attachRun('run-1')
  streams.delta('run-1', deltaFrame('run-1', 'msg-old', '旧草稿'))
  return task
}
