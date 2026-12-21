import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import {
  LodestarError,
  useLodestarTaskRun,
  type ConversationDetail,
  type CreateConversationResponse,
  type EventStreamCursor,
  type SubscribeEventsOptions,
  type TransientDeltaFrame,
} from '../../src/index.js'
import {
  T1,
  approvalWait,
  assistantEntry,
  entriesPage,
  makeClient,
  operationView,
  runEvent,
  runSnapshot,
  runView,
  userEntry,
  type MockClient,
} from '../support/unit/support.js'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function detail(conversationId: string, activeRunId?: string): ConversationDetail {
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

function deltaFrame(runId: string, messageId: string, text: string, attemptId?: string): TransientDeltaFrame {
  return { v: 2, type: 'message.delta', runId, messageId, text, ...(attemptId === undefined ? {} : { attemptId }) }
}

function controlStreams(mock: MockClient) {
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

function visibleScreen(task: ReturnType<typeof useLodestarTaskRun>): unknown {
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

async function attachOldScreen(mock: MockClient, streams: ReturnType<typeof controlStreams>) {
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

describe('W6 restore staging, generation ownership, and rollback', () => {
  it('gives ownership to the latest restore, aborts old subscriptions immediately, and ignores a late earlier response', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)

    const lateA = deferred<ConversationDetail>()
    mock.getConversation.mockImplementation(async (conversationId) => {
      if (conversationId === 'conv-a') return lateA.promise
      if (conversationId === 'conv-b') return detail('conv-b', 'run-b')
      throw new Error(`unexpected conversation ${conversationId}`)
    })
    mock.getSnapshot.mockImplementation(async (runId) => {
      if (runId === 'run-b') {
        return runSnapshot({
          run: runView({ id: 'run-b', conversationId: 'conv-b', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
        })
      }
      throw new Error(`unexpected snapshot for ${runId}`)
    })
    mock.listConversationItems.mockImplementation(async (conversationId) => {
      if (conversationId === 'conv-b') {
        return entriesPage([assistantEntry(1, 'B 历史', [], { conversationId: 'conv-b', runId: 'run-b' })])
      }
      return entriesPage([userEntry(1, 'A 历史', { conversationId: 'conv-a', runId: 'run-a' })])
    })

    const restoringA = task.restoreConversation('conv-a')
    // restore 入口先领代并中止上一轮订阅，不等待 N12 返回。
    expect(streams.signal('run-1')?.aborted).toBe(true)
    streams.emit('run-1', runEvent(1, 'run.status', { status: 'running', waitingCount: 9 }))
    expect(task.runId.value).toBe('run-1')

    const restoringB = task.restoreConversation('conv-b')
    await restoringB
    await flushPromises()
    expect(task.conversationId.value).toBe('conv-b')
    expect(task.runId.value).toBe('run-b')
    expect(task.messages.value.map((message) => message.text)).toEqual(['B 历史'])

    lateA.resolve(detail('conv-a', 'run-a'))
    await restoringA
    await flushPromises()

    expect(task.conversationId.value).toBe('conv-b')
    expect(task.runId.value).toBe('run-b')
    expect(task.messages.value.map((message) => message.text)).toEqual(['B 历史'])
    expect(task.error.value).toBeUndefined()
    expect(mock.getSnapshot.mock.calls.map((call) => call[0])).not.toContain('run-a')
    expect(mock.subscribeEvents.mock.calls.map((call) => call[0])).toEqual(['run-1', 'run-b'])
    expect(streams.signal('run-b')?.aborted).toBe(false)
  })

  it('keeps the old screen intact when a staged snapshot fails and aborts the new subscription', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    let stagedOptions: SubscribeEventsOptions | undefined
    mock.getConversation.mockResolvedValueOnce(detail('conv-fail', 'run-fail'))
    mock.subscribeEvents.mockImplementation(async (runId, subscribeOptions) => {
      if (runId !== 'run-fail') return
      stagedOptions = subscribeOptions
      return new Promise<void>(() => {})
    })
    mock.getSnapshot.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'snapshot unavailable'))

    await task.restoreConversation('conv-fail')
    await flushPromises()

    expect(task.error.value).toMatchObject({ code: 'NETWORK_ERROR' })
    expect(stagedOptions?.signal?.aborted).toBe(true)
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(visibleScreen(task)).toEqual(before)
  })

  it('keeps the old screen intact when staged history fails and aborts the new subscription', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    let stagedOptions: SubscribeEventsOptions | undefined
    mock.getConversation.mockResolvedValueOnce(detail('conv-fail', 'run-fail'))
    mock.subscribeEvents.mockImplementation(async (runId, subscribeOptions) => {
      if (runId !== 'run-fail') return
      stagedOptions = subscribeOptions
      return new Promise<void>(() => {})
    })
    mock.getSnapshot.mockResolvedValueOnce(
      runSnapshot({
        run: runView({ id: 'run-fail', conversationId: 'conv-fail', status: 'waiting', waitingCount: 1 }),
        lastEventSeq: 2,
      })
    )
    mock.listConversationItems.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'history unavailable'))

    await task.restoreConversation('conv-fail')
    await flushPromises()

    expect(task.error.value).toMatchObject({ code: 'NETWORK_ERROR' })
    expect(stagedOptions?.signal?.aborted).toBe(true)
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(mock.getSnapshot).toHaveBeenCalledWith('run-fail')
    expect(visibleScreen(task)).toEqual(before)
  })

  it('does not clear the old screen when the first N12 read fails', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    mock.getConversation.mockRejectedValueOnce(new LodestarError('NOT_FOUND', 'conversation missing', { status: 404 }))

    await task.restoreConversation('conv-missing')
    await flushPromises()

    expect(task.error.value).toMatchObject({ code: 'NOT_FOUND' })
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(1)
    expect(visibleScreen(task)).toEqual(before)
  })

  it('restores metadata and paginated history with resume:false without snapshot, subscription, or follow', async () => {
    const mock = makeClient()
    controlStreams(mock)
    mock.getConversation.mockResolvedValue(detail('conv-resume', 'run-resume'))
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, 'resume history', { conversationId: 'conv-resume', runId: 'run-resume' })]))
    const task = useLodestarTaskRun(mock.client)

    await task.restoreConversation('conv-resume', { resume: false })
    await flushPromises()

    expect(mock.getConversation).toHaveBeenCalledTimes(1)
    expect(mock.getConversation).toHaveBeenCalledWith('conv-resume')
    expect(mock.getSnapshot).not.toHaveBeenCalled()
    expect(mock.subscribeEvents).not.toHaveBeenCalled()
    expect(mock.getRun).not.toHaveBeenCalled()
    expect(mock.createRun).not.toHaveBeenCalled()
    expect(task.conversationId.value).toBe('conv-resume')
    expect(task.runId.value).toBeUndefined()
    expect(task.run.value).toBeUndefined()
    expect(task.status.value).toBeUndefined()
    expect(task.messages.value.map((message) => message.text)).toEqual(['resume history'])
    expect(mock.capabilities).not.toHaveBeenCalled()
  })

  it('restores an active run with resume:true using exactly one snapshot and one subscription', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getConversation.mockResolvedValue(detail('conv-resume', 'run-resume'))
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-resume', conversationId: 'conv-resume', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    )
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, 'resume history', { conversationId: 'conv-resume', runId: 'run-resume' })]))
    const task = useLodestarTaskRun(mock.client)

    await task.restoreConversation('conv-resume', { resume: true })
    await flushPromises()

    expect(mock.getConversation).toHaveBeenCalledTimes(1)
    expect(mock.getSnapshot).toHaveBeenCalledTimes(1)
    expect(mock.getSnapshot).toHaveBeenCalledWith('run-resume')
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(1)
    expect(mock.subscribeEvents.mock.calls[0]?.[0]).toBe('run-resume')
    expect(mock.listConversationItems.mock.calls).toEqual([['conv-resume', { limit: 100 }]])
    expect(task.conversationId.value).toBe('conv-resume')
    expect(task.runId.value).toBe('run-resume')
    expect(task.status.value).toBe('running')
    expect(task.messages.value.map((message) => message.text)).toEqual(['resume history'])
    expect(streams.signal('run-resume')?.aborted).toBe(false)
    expect(mock.capabilities).not.toHaveBeenCalled()
  })

  it('re-reads N12 after idle history and attaches exactly once when a run became active during N9', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getConversation.mockResolvedValueOnce(detail('conv-idle')).mockResolvedValueOnce(detail('conv-idle', 'run-2'))
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-2', conversationId: 'conv-idle', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    )
    mock.listConversationItems.mockImplementation(async (_conversationId, query = {}) => {
      if (query.afterSeq === undefined) {
        return entriesPage([userEntry(1, 'idle history', { conversationId: 'conv-idle', runId: 'run-2' })])
      }
      return entriesPage([])
    })
    const task = useLodestarTaskRun(mock.client)

    await task.restoreConversation('conv-idle')
    await flushPromises()

    expect(mock.getConversation.mock.calls).toEqual([['conv-idle'], ['conv-idle']])
    expect(mock.getSnapshot).toHaveBeenCalledTimes(1)
    expect(mock.getSnapshot).toHaveBeenCalledWith('run-2')
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(1)
    expect(mock.subscribeEvents.mock.calls[0]?.[0]).toBe('run-2')
    expect(mock.listConversationItems.mock.calls).toEqual([
      ['conv-idle', { limit: 100 }],
      ['conv-idle', { afterSeq: 1, limit: 100 }],
    ])
    expect(mock.createRun).not.toHaveBeenCalled()
    expect(task.conversationId.value).toBe('conv-idle')
    expect(task.runId.value).toBe('run-2')
    expect(task.status.value).toBe('running')
    expect(task.messages.value.map((message) => message.text)).toEqual(['idle history'])
    expect(streams.signal('run-2')?.aborted).toBe(false)
  })

  it('fetches one incremental N9 slice when idle restore observes new entries after the second N12', async () => {
    const mock = makeClient()
    controlStreams(mock)
    mock.getConversation.mockResolvedValue(detail('conv-idle'))
    mock.listConversationItems.mockImplementation(async (_conversationId, query = {}) => {
      if (query.afterSeq === undefined) return entriesPage([userEntry(1, 'first', { conversationId: 'conv-idle' })])
      if (query.afterSeq === 1) return entriesPage([userEntry(2, 'second', { conversationId: 'conv-idle' })])
      return entriesPage([])
    })
    const task = useLodestarTaskRun(mock.client)

    await task.restoreConversation('conv-idle')
    await flushPromises()

    expect(mock.getConversation).toHaveBeenCalledTimes(2)
    expect(mock.getSnapshot).not.toHaveBeenCalled()
    expect(mock.subscribeEvents).not.toHaveBeenCalled()
    expect(mock.listConversationItems.mock.calls).toEqual([
      ['conv-idle', { limit: 100 }],
      ['conv-idle', { afterSeq: 1, limit: 100 }],
    ])
    expect(task.messages.value.map((message) => message.text)).toEqual(['first', 'second'])
    expect(task.runId.value).toBeUndefined()
  })
})

describe('W6 authoritative follow and single-flight idempotency', () => {
  it('follows a successor run when run.finished triggers authoritative N4 confirmation', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockImplementation(async (runId) => {
      if (runId === 'run-1') {
        return runSnapshot({
          run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
        })
      }
      return runSnapshot({
        run: runView({ id: 'run-2', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    })
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-1', conversationId: 'conv-1', status: 'completed', endedAt: T1, answer: 'done', lastEventSeq: 1, waitingCount: 0 })
    )
    mock.getConversation.mockResolvedValue(detail('conv-1', 'run-2'))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.emit('run-1', runEvent(1, 'run.finished', { status: 'completed', answer: 'done' }))
    await vi.waitFor(() => expect(task.runId.value).toBe('run-2'))
    await flushPromises()

    expect(mock.getConversation.mock.calls).toEqual([['conv-1']])
    expect(mock.getRun.mock.calls).toEqual([['run-1']])
    expect(mock.getSnapshot.mock.calls.map((call) => call[0])).toEqual(['run-1', 'run-2'])
    expect(mock.subscribeEvents.mock.calls.map((call) => call[0])).toEqual(['run-1', 'run-2'])
    expect(mock.createRun).not.toHaveBeenCalled()
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(streams.signal('run-2')?.aborted).toBe(false)
    expect(task.conversationId.value).toBe('conv-1')
    expect(task.status.value).toBe('running')
  })

  it('follows a successor run when only reconcile confirms the terminal run', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    let reconcileSnapshot = false
    mock.getSnapshot.mockImplementation(async (runId) => {
      if (runId === 'run-2') {
        return runSnapshot({
          run: runView({ id: 'run-2', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
        })
      }
      if (reconcileSnapshot) {
        return runSnapshot({
          run: runView({
            id: 'run-1',
            conversationId: 'conv-1',
            status: 'completed',
            endedAt: T1,
            answer: 'done',
            lastEventSeq: 1,
            waitingCount: 0,
          }),
          lastEventSeq: 1,
        })
      }
      return runSnapshot({
        run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    })
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-1', conversationId: 'conv-1', status: 'completed', endedAt: T1, answer: 'done', lastEventSeq: 1, waitingCount: 0 })
    )
    mock.getConversation.mockResolvedValue(detail('conv-1', 'run-2'))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    reconcileSnapshot = true

    await task.reconcile()
    await vi.waitFor(() => expect(task.runId.value).toBe('run-2'))
    await flushPromises()

    expect(mock.getConversation.mock.calls).toEqual([['conv-1']])
    expect(mock.getRun.mock.calls).toEqual([['run-1']])
    expect(mock.getSnapshot.mock.calls.map((call) => call[0])).toEqual(['run-1', 'run-1', 'run-2'])
    expect(mock.subscribeEvents.mock.calls.map((call) => call[0])).toEqual(['run-1', 'run-2'])
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(task.status.value).toBe('running')
    expect(task.runId.value).toBe('run-2')
  })

  it('coalesces run.finished and reconcile triggers into one N12 read and one successor attach', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    let reconcileSnapshot = false
    mock.getSnapshot.mockImplementation(async (runId) => {
      if (runId === 'run-2') {
        return runSnapshot({
          run: runView({ id: 'run-2', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
        })
      }
      if (reconcileSnapshot) {
        return runSnapshot({
          run: runView({
            id: 'run-1',
            conversationId: 'conv-1',
            status: 'completed',
            endedAt: T1,
            answer: 'done',
            lastEventSeq: 1,
            waitingCount: 0,
          }),
          lastEventSeq: 1,
        })
      }
      return runSnapshot({
        run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    })
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-1', conversationId: 'conv-1', status: 'completed', endedAt: T1, answer: 'done', lastEventSeq: 1, waitingCount: 0 })
    )
    const followRead = deferred<ConversationDetail>()
    mock.getConversation.mockReturnValue(followRead.promise)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    reconcileSnapshot = true

    streams.emit('run-1', runEvent(1, 'run.finished', { status: 'completed', answer: 'done' }))
    const reconciling = task.reconcile()
    await vi.waitFor(() => expect(mock.getConversation).toHaveBeenCalledTimes(1))
    await flushPromises()
    expect(mock.getConversation).toHaveBeenCalledTimes(1)

    followRead.resolve(detail('conv-1', 'run-2'))
    await reconciling
    await vi.waitFor(() => expect(task.runId.value).toBe('run-2'))
    await flushPromises()

    expect(mock.getConversation).toHaveBeenCalledTimes(1)
    expect(mock.getSnapshot.mock.calls.filter((call) => call[0] === 'run-2')).toHaveLength(1)
    expect(mock.subscribeEvents.mock.calls.map((call) => call[0])).toEqual(['run-1', 'run-2'])
    expect(task.status.value).toBe('running')
    expect(task.error.value).toBeUndefined()
  })

  it('reads N12 at most once for a terminal run without a successor across later reconcile triggers', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockImplementation(async (runId) => {
      if (runId === 'run-1' && mock.getConversation.mock.calls.length > 0) {
        return runSnapshot({
          run: runView({
            id: 'run-1',
            conversationId: 'conv-1',
            status: 'completed',
            endedAt: T1,
            answer: 'done',
            lastEventSeq: 1,
            waitingCount: 0,
          }),
          lastEventSeq: 1,
        })
      }
      return runSnapshot({
        run: runView({ id: runId, conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    })
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-1', conversationId: 'conv-1', status: 'completed', endedAt: T1, answer: 'done', lastEventSeq: 1, waitingCount: 0 })
    )
    mock.getConversation.mockResolvedValue(detail('conv-1'))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.emit('run-1', runEvent(1, 'run.finished', { status: 'completed', answer: 'done' }))
    await vi.waitFor(() => expect(mock.getConversation).toHaveBeenCalledTimes(1))
    await flushPromises()
    await flushPromises()
    expect(task.status.value).toBe('completed')
    expect(task.runId.value).toBe('run-1')

    await task.reconcile()
    await flushPromises()
    await flushPromises()

    expect(mock.getConversation).toHaveBeenCalledTimes(1)
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(1)
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('completed')
  })

  it('ignores a late follow N12 response after the generation changes and aborts the old SSE stream', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    )
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-1', conversationId: 'conv-1', status: 'completed', endedAt: T1, answer: 'done', lastEventSeq: 1, waitingCount: 0 })
    )
    const followRead = deferred<ConversationDetail>()
    mock.getConversation.mockReturnValueOnce(followRead.promise)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.emit('run-1', runEvent(1, 'run.finished', { status: 'completed', answer: 'done' }))
    await vi.waitFor(() => expect(mock.getConversation).toHaveBeenCalledTimes(1))
    const newId = await task.newConversation()
    expect(newId).toBe('conv-created')
    expect(streams.signal('run-1')?.aborted).toBe(true)

    followRead.resolve(detail('conv-1', 'run-2'))
    await flushPromises()
    await flushPromises()
    await flushPromises()

    expect(mock.subscribeEvents).toHaveBeenCalledTimes(1)
    expect(mock.getSnapshot.mock.calls.map((call) => call[0])).toEqual(['run-1'])
    expect(task.conversationId.value).toBe('conv-created')
    expect(task.runId.value).toBeUndefined()
    expect(task.status.value).toBeUndefined()
    expect(task.messages.value).toEqual([])
    expect(task.streamingMessages.value).toEqual([])
    expect(task.error.value).toBeUndefined()
  })

  it('stops following and preserves the terminal screen when the follow N12 read fails', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    )
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, '旧回答', { conversationId: 'conv-1', runId: 'run-1' })]))
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-1', conversationId: 'conv-1', status: 'completed', endedAt: T1, answer: 'done', lastEventSeq: 1, waitingCount: 0 })
    )
    mock.getConversation.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'conversation read failed'))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.emit('run-1', runEvent(1, 'run.finished', { status: 'completed', answer: 'done' }))
    await vi.waitFor(() => expect(task.error.value).toMatchObject({ code: 'NETWORK_ERROR' }))
    await flushPromises()

    expect(mock.getConversation).toHaveBeenCalledTimes(1)
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(1)
    expect(task.conversationId.value).toBe('conv-1')
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('completed')
    expect(task.messages.value.map((message) => message.text)).toEqual(['旧回答'])
  })
})

describe('W6 cursor isolation and delta reconciliation', () => {
  it('keeps delta frames out of cursors and persisted messages and settles them at message.completed/N9', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
        lastEventSeq: 0,
      })
    )
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, '问', { conversationId: 'conv-1', runId: 'run-1' })]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    const n9CallsAfterAttach = mock.listConversationItems.mock.calls.length

    streams.delta('run-1', deltaFrame('run-1', 'msg-a', 'he', 'attempt-A'))
    streams.delta('run-1', deltaFrame('run-1', 'msg-a', 'llo', 'attempt-A'))
    // v41 新 attempt 退役旧 attempt，独立消息同时保留时共用当前 attempt。
    streams.delta('run-1', deltaFrame('run-1', 'msg-b', 'other', 'attempt-A'))

    expect(task.lastEventSeq.value).toBe(0)
    expect(task.messages.value.map((message) => message.text)).toEqual(['问'])
    expect(task.streamingMessages.value.map((message) => [message.messageId, message.text])).toEqual([
      ['msg-a', 'hello'],
      ['msg-b', 'other'],
    ])
    expect(mock.listConversationItems).toHaveBeenCalledTimes(n9CallsAfterAttach)
    expect(streams.alignments('run-1')).toEqual([0])

    streams.emit('run-1', runEvent(3, 'run.status', { status: 'running', waitingCount: 1, cancelRequestedAt: T1 }))
    expect(task.lastEventSeq.value).toBe(3)
    expect(task.messages.value.map((message) => message.text)).toEqual(['问'])
    expect(task.streamingMessages.value).toHaveLength(2)
    expect(task.cancelling.value).toBe(true)
    expect(mock.listConversationItems).toHaveBeenCalledTimes(n9CallsAfterAttach)
    // delta 从不触发对齐或游标写入；游标只由持久事件驱动。
    expect(streams.alignments('run-1')).toEqual([0])

    streams.delta('run-1', deltaFrame('run-1', 'msg-a', ' world', 'attempt-A'))
    expect(task.lastEventSeq.value).toBe(3)
    expect(task.messages.value.map((message) => message.text)).toEqual(['问'])
    expect(task.streamingMessages.value.find((message) => message.messageId === 'msg-a')?.text).toBe('hello world')

    mock.listConversationItems.mockResolvedValueOnce(
      entriesPage([
        userEntry(1, '问', { conversationId: 'conv-1', runId: 'run-1' }),
        assistantEntry(2, 'hello world', [], { id: 'entry_a_1', conversationId: 'conv-1', runId: 'run-1' }),
      ])
    )
    streams.emit('run-1', runEvent(4, 'message.completed', { entryId: 'entry_a_1', messageId: 'msg-a', text: 'hello world' }))
    await flushPromises()
    await flushPromises()

    expect(task.lastEventSeq.value).toBe(4)
    expect(task.messages.value.map((message) => [message.role, message.text])).toEqual([
      ['user', '问'],
      ['assistant', 'hello world'],
    ])
    expect(task.messages.value.some((message) => message.text.includes('other'))).toBe(false)
    expect(task.streamingMessages.value.map((message) => message.messageId)).toEqual(['msg-b'])
  })
})

describe('W6 conversation lifecycle actions', () => {
  it('creates a new conversation locally without cancelling or hiding the running server run', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)

    const created = await task.newConversation()
    await flushPromises()

    expect(created).toBe('conv-created')
    expect(mock.createConversation).toHaveBeenCalledTimes(1)
    expect(mock.createConversation).toHaveBeenCalledWith()
    expect(mock.cancelRun).not.toHaveBeenCalled()
    expect(mock.getRun).not.toHaveBeenCalled()
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(task.conversationId.value).toBe('conv-created')
    expect(task.runId.value).toBeUndefined()
    expect(task.run.value).toBeUndefined()
    expect(task.status.value).toBeUndefined()
    expect(task.messages.value).toEqual([])
    expect(task.waits.value).toEqual([])
    expect(task.operations.value).toEqual([])
    expect(task.streamingMessages.value).toEqual([])
    expect(task.error.value).toBeUndefined()
  })

  it('keeps the current conversation and screen when N10 fails', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    mock.createConversation.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'create failed'))

    const created = await task.newConversation()
    await flushPromises()

    expect(created).toBeUndefined()
    expect(task.error.value).toMatchObject({ code: 'NETWORK_ERROR' })
    expect(mock.cancelRun).not.toHaveBeenCalled()
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(visibleScreen(task)).toEqual(before)
  })

  it('ignores a late N10 response after a newer restore has committed', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const pendingCreate = deferred<CreateConversationResponse>()
    mock.createConversation.mockReturnValue(pendingCreate.promise)
    mock.getConversation.mockResolvedValue(detail('conv-b', 'run-b'))
    mock.getSnapshot.mockResolvedValueOnce(
      runSnapshot({
        run: runView({ id: 'run-b', conversationId: 'conv-b', status: 'running', lastEventSeq: 0, waitingCount: 0 }),
      })
    )
    mock.listConversationItems.mockResolvedValueOnce(entriesPage([assistantEntry(1, 'B history', [], { conversationId: 'conv-b', runId: 'run-b' })]))

    const creating = task.newConversation()
    await task.restoreConversation('conv-b')
    await flushPromises()
    expect(task.conversationId.value).toBe('conv-b')
    expect(task.runId.value).toBe('run-b')

    pendingCreate.resolve({ conversationId: 'conv-late', title: 'Late', createdAt: T1 })
    await expect(creating).resolves.toBeUndefined()
    await flushPromises()

    expect(task.conversationId.value).toBe('conv-b')
    expect(task.runId.value).toBe('run-b')
    expect(task.status.value).toBe('running')
    expect(task.messages.value.map((message) => message.text)).toEqual(['B history'])
    expect(task.error.value).toBeUndefined()
    expect(mock.cancelRun).not.toHaveBeenCalled()
  })

  it('forwards rename and archive without changing the active run or subscription and surfaces failures', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)

    const renamed = await task.renameConversation('conv-1', '新名字')
    expect(renamed).toEqual({ conversationId: 'conv-1', title: '新名字' })
    expect(mock.renameConversation).toHaveBeenCalledWith('conv-1', '新名字')
    expect(task.conversationId.value).toBe('conv-1')
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(streams.signal('run-1')?.aborted).toBe(false)
    expect(task.error.value).toBeUndefined()

    // 改名/归档不得重建订阅或换代：后续持久事件仍然落在同一个 run 上。
    streams.emit('run-1', runEvent(1, 'run.status', { status: 'running', waitingCount: 1 }))
    expect(task.lastEventSeq.value).toBe(1)
    expect(task.run.value?.waitingCount).toBe(1)

    const archived = await task.archiveConversation('conv-1', true)
    expect(archived).toEqual({ conversationId: 'conv-1', archivedAt: T1 })
    expect(mock.archiveConversation).toHaveBeenCalledWith('conv-1', true)
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(streams.signal('run-1')?.aborted).toBe(false)

    mock.renameConversation.mockRejectedValueOnce(new LodestarError('CONFLICT', 'rename rejected', { status: 409 }))
    await expect(task.renameConversation('conv-1', '失败')).resolves.toBeUndefined()
    expect(task.error.value).toMatchObject({ code: 'CONFLICT' })
    expect(task.runId.value).toBe('run-1')
    expect(task.conversationId.value).toBe('conv-1')
    expect(streams.signal('run-1')?.aborted).toBe(false)

    mock.archiveConversation.mockRejectedValueOnce(new LodestarError('NOT_FOUND', 'archive missing', { status: 404 }))
    await expect(task.archiveConversation('conv-1', false)).resolves.toBeUndefined()
    expect(task.error.value).toMatchObject({ code: 'NOT_FOUND' })
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(task.messages.value.map((message) => message.text)).toEqual(['旧历史'])
    expect(streams.signal('run-1')?.aborted).toBe(false)
    expect(mock.capabilities).not.toHaveBeenCalled()
  })
})
