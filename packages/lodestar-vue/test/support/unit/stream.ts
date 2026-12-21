import type { EventStreamCursor, SubscribeEventsOptions, TransientDeltaFrame } from '../../../src/index.js'
import type { MockClient } from './support.js'

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function controlStream(mock: MockClient) {
  const state: { options?: SubscribeEventsOptions; alignments: number[]; cursor: number } = {
    options: undefined,
    alignments: [],
    cursor: 0,
  }
  const cursor: EventStreamCursor = {
    get cursor() {
      return state.cursor
    },
    alignTo(snapshotLastEventSeq: number) {
      state.alignments.push(snapshotLastEventSeq)
      state.cursor = Math.max(state.cursor, snapshotLastEventSeq)
    },
  }
  mock.subscribeEvents.mockImplementation(async (_runId, options) => {
    state.options = options
    options.onCursorReady?.(cursor)
  })
  return {
    state,
    options(): SubscribeEventsOptions {
      if (state.options === undefined) throw new Error('subscribeEvents was not called')
      return state.options
    },
    emit(event: Parameters<SubscribeEventsOptions['onEvent']>[0]) {
      this.options().onEvent(event)
    },
    delta(frame: TransientDeltaFrame) {
      this.options().onDelta?.(frame)
    },
  }
}
