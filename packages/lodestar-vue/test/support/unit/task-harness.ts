import type { ConversationDetail, TransientDeltaFrame } from '@eosway/lodestar-spec'
import type { EventStreamCursor, SubscribeEventsOptions } from '@eosway/lodestar-client'

import { useLodestarTaskRun } from '../../../src/index.js'
import { approvalWait, entriesPage, operationView, runSnapshot, runView, userEntry, type MockClient } from './support.js'

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

export function detail(conversationId: string, activeRunId?: string): ConversationDetail {
  return { conversation: { id: conversationId, ...(activeRunId === undefined ? {} : { activeRunId }) } } as ConversationDetail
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
    emit(runId: string, event: Parameters<SubscribeEventsOptions['onEvent']>[0]): void {
      const value = options.get(runId)
      if (value === undefined) throw new Error(`subscribeEvents was not called for ${runId}`)
      value.onEvent(event)
    },
    delta(runId: string, frame: TransientDeltaFrame): void {
      const value = options.get(runId)
      if (value === undefined) throw new Error(`subscribeEvents was not called for ${runId}`)
      value.onDelta?.(frame)
    },
    signal(runId: string): AbortSignal | undefined {
      return options.get(runId)?.signal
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
    })
  )
  mock.listConversationItems.mockResolvedValueOnce(entriesPage([userEntry(1, '旧历史', { conversationId: 'conv-1', runId: 'run-1' })]))
  const task = useLodestarTaskRun(mock.client)
  await task.attachRun('run-1')
  streams.delta('run-1', { v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-old', text: '旧草稿' })
  return task
}
