import type { SubscribeEventsOptions, TransientDeltaFrame } from '../../../src/index.js'
import { runEvent, type MockClient } from './support.js'

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

export function controlStreams(mock: MockClient) {
  const options = new Map<string, SubscribeEventsOptions>()
  mock.subscribeEvents.mockImplementation(async (runId, subscribeOptions) => {
    options.set(runId, subscribeOptions)
    const cursor = {
      cursor: 0,
      alignTo(snapshotLastEventSeq: number) {
        this.cursor = Math.max(this.cursor, snapshotLastEventSeq)
      },
    }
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
    reset(runId: string): void {
      this.options(runId).onStreamReset?.()
    },
    ready(runId: string): void {
      this.options(runId).onStreamReady?.()
    },
  }
}

export function toolFrame(overrides: Partial<Extract<TransientDeltaFrame, { type: 'tool.call.generated' }>> = {}): TransientDeltaFrame {
  return {
    v: 2,
    type: 'tool.call.generated',
    runId: 'run-1',
    attemptId: 'attempt_1',
    messageId: 'msg_1',
    toolCallId: 'call_1',
    index: 0,
    toolName: 'device.get',
    ...overrides,
  }
}

export function highlightFrame(
  operationId: string,
  overrides: Partial<Extract<TransientDeltaFrame, { type: 'ui.highlight.issued' }>> = {}
): TransientDeltaFrame {
  return {
    v: 2,
    type: 'ui.highlight.issued',
    runId: 'run-1',
    attemptId: 'attempt_1',
    operationId,
    target: 'latest-answer',
    ...overrides,
  }
}

export function toastFrame(
  operationId: string,
  text: string,
  overrides: Partial<Extract<TransientDeltaFrame, { type: 'ui.toast.issued' }>> = {}
): TransientDeltaFrame {
  return {
    v: 2,
    type: 'ui.toast.issued',
    runId: 'run-1',
    attemptId: 'attempt_1',
    operationId,
    text,
    ...overrides,
  }
}

export function navigateEvent(seq: number, operationId: string, runId = 'run-1') {
  return runEvent(seq, 'ui.navigate.issued', { operationId, route: '/devices' }, { runId })
}

export function sseFrame(event: string, data: unknown, id?: number): string {
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}
