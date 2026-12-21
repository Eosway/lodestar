import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { LodestarError, useLodestarTaskRun, type EventStreamCursor, type RunSnapshot, type SubscribeEventsOptions } from '../../src/index.js'

import { T1, entriesPage, runEvent, runSnapshot, runView, makeClient } from '../support/unit/support.js'

import { controlStream, deferred } from '../support/unit/stream.js'

describe('N6 stream alignment, transient deltas, and idempotency', () => {
  it('resets a retried messageId to only the new attempt while keeping missing-attempt chunks compatible and messageIds isolated', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '旧尝试甲', attemptId: 'attempt-A' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '旧尝试乙', attemptId: 'attempt-A' })
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-retry', runId: 'run-1', text: '旧尝试甲旧尝试乙', attemptId: 'attempt-A' }])

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '重试成功-', attemptId: 'attempt-B' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '完整答复', attemptId: 'attempt-B' })
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-retry', runId: 'run-1', text: '重试成功-完整答复', attemptId: 'attempt-B' }])
    expect(task.messages.value).toEqual([])

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-legacy', text: '片段一' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-legacy', text: '片段二' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-other', text: '互不串流', attemptId: 'attempt-X' })
    const streaming = task.streamingMessages.value
    expect(streaming).toHaveLength(3)
    expect(Object.fromEntries(streaming.map((message) => [`${message.runId}/${message.messageId}`, message]))).toEqual({
      'run-1/msg-retry': { messageId: 'msg-retry', runId: 'run-1', text: '重试成功-完整答复', attemptId: 'attempt-B' },
      'run-1/msg-legacy': { messageId: 'msg-legacy', runId: 'run-1', text: '片段一片段二' },
      'run-1/msg-other': { messageId: 'msg-other', runId: 'run-1', text: '互不串流', attemptId: 'attempt-X' },
    })
  })

  it('drops every incomplete streaming bubble for the run when run.finished reports failure', async () => {
    const failure = { code: 'INTERNAL' as const, message: 'model failed', retryable: false }
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'failed', endedAt: T1, failure, waitingCount: 0, lastEventSeq: 1 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-failed-a', text: '失败前半截', attemptId: 'attempt-A' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-failed-b', text: '另一个未完成草稿', attemptId: 'attempt-B' })
    expect(task.streamingMessages.value).toHaveLength(2)

    stream.emit(runEvent(1, 'run.finished', { status: 'failed', failure }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
    expect(task.status.value).toBe('failed')
    expect(task.terminalStatus.value).toBe('failed')

    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
    expect(task.failure.value).toEqual(failure)
  })

  it('drops incomplete streaming bubbles when run.finished reports cancellation', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'cancelled', endedAt: T1, cancelRequestedAt: T1, waitingCount: 0, lastEventSeq: 1 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-cancel-a', text: '取消前半截', attemptId: 'attempt-A' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-cancel-b', text: '取消前另一条', attemptId: 'attempt-B' })
    expect(task.streamingMessages.value).toHaveLength(2)

    stream.emit(runEvent(1, 'run.finished', { status: 'cancelled', cancelRequestedAt: T1 }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
    expect(task.status.value).toBe('cancelled')
    expect(task.cancelling.value).toBe(false)

    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
  })

  it('clears only the finished run streaming bubbles and leaves another run unaffected', async () => {
    const failure = { code: 'INTERNAL' as const, message: 'model failed', retryable: false }
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot
      .mockResolvedValueOnce(runSnapshot({ run: runView({ id: 'run-1', conversationId: 'conv-shared', status: 'running', waitingCount: 0 }) }))
      .mockResolvedValueOnce(runSnapshot({ run: runView({ id: 'run-2', conversationId: 'conv-shared', status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-2', conversationId: 'conv-shared', status: 'failed', endedAt: T1, failure, waitingCount: 0, lastEventSeq: 1 })
    )
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)

    await task.attachRun('run-1')
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' })
    await task.attachRun('run-2')
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(2)
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-2', messageId: 'msg-run-2', text: '当前 run 的草稿', attemptId: 'attempt-B' })
    const streaming = task.streamingMessages.value
    expect(streaming).toHaveLength(2)
    expect(Object.fromEntries(streaming.map((message) => [`${message.runId}/${message.messageId}`, message]))).toEqual({
      'run-1/msg-run-1': { messageId: 'msg-run-1', runId: 'run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' },
      'run-2/msg-run-2': { messageId: 'msg-run-2', runId: 'run-2', text: '当前 run 的草稿', attemptId: 'attempt-B' },
    })

    stream.emit(runEvent(1, 'run.finished', { status: 'failed', failure }, { runId: 'run-2' }))
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-run-1', runId: 'run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' }])

    await flushPromises()
    await flushPromises()
    expect(mock.getRun).toHaveBeenCalledWith('run-2')
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-run-1', runId: 'run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' }])
    expect(task.messages.value).toEqual([])
  })

  it('clears the matching transient bubble through the normal successful message.completed path', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-success', text: '成功前草稿', attemptId: 'attempt-A' })
    expect(task.streamingMessages.value).toHaveLength(1)

    stream.emit(runEvent(1, 'message.completed', { entryId: 'entry_success', messageId: 'msg-success', text: '最终完整答复' }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-success')).toEqual([
      expect.objectContaining({ id: 'entry_success', role: 'assistant', text: '最终完整答复' }),
    ])

    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-success')).toHaveLength(1)
    expect(task.messages.value.some((message) => message.text.includes('成功前草稿'))).toBe(false)
  })

  it('drops stale incomplete bubbles on a completed run.finished without disturbing the settled answer', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'completed', endedAt: T1, waitingCount: 0, lastEventSeq: 2 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-failed-attempt', text: '旧失败尝试草稿', attemptId: 'attempt-A' })
    stream.emit(runEvent(1, 'message.completed', { entryId: 'entry_ok', messageId: 'msg-ok', text: '最终答复' }))
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-failed-attempt', runId: 'run-1', text: '旧失败尝试草稿', attemptId: 'attempt-A' }])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-ok')).toHaveLength(1)

    stream.emit(runEvent(2, 'run.finished', { status: 'completed', answer: '最终答复' }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.status.value).toBe('completed')
    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-ok')).toEqual([
      expect.objectContaining({ id: 'entry_ok', role: 'assistant', text: '最终答复' }),
    ])
    expect(task.messages.value.some((message) => message.text.includes('旧失败尝试草稿'))).toBe(false)
  })

  it('drops an early transient bubble when the late N5 snapshot is already terminal', async () => {
    const mock = makeClient()
    const snapshot = deferred<RunSnapshot>()
    let options: SubscribeEventsOptions | undefined
    const cursor: EventStreamCursor = { cursor: 0, alignTo() {} }
    mock.subscribeEvents.mockImplementation(async (_runId, subscribeOptions) => {
      options = subscribeOptions
      subscribeOptions.onCursorReady?.(cursor)
    })
    mock.getSnapshot.mockReturnValue(snapshot.promise)
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    const attaching = task.attachRun('run-1')
    await flushPromises()

    options?.onDelta?.({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-early', text: '快照前的半截', attemptId: 'attempt-A' })
    // staging 阶段只缓冲，快照未提交前公开气泡必须保持为空。
    expect(task.streamingMessages.value).toHaveLength(0)

    snapshot.resolve(runSnapshot({ run: runView({ status: 'failed', endedAt: T1, waitingCount: 0, lastEventSeq: 3 }), lastEventSeq: 3 }))
    await attaching
    await flushPromises()

    expect(task.streamingMessages.value).toEqual([])
    expect(task.status.value).toBe('failed')
    expect(task.messages.value).toEqual([])
  })

  it('drops transient bubbles when authoritative N4 reports a terminal run after a cancel conflict', async () => {
    const failure = { code: 'INTERNAL' as const, message: 'model failed', retryable: false }
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'failed', endedAt: T1, failure, waitingCount: 0, lastEventSeq: 2 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    mock.cancelRun.mockRejectedValueOnce(new LodestarError('run_finished', 'run already finished', { status: 409 }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-n4', text: 'N4 校正前的半截', attemptId: 'attempt-A' })
    expect(task.streamingMessages.value).toHaveLength(1)

    await task.cancel()
    expect(task.error.value).toMatchObject({ code: 'run_finished' })
    await flushPromises()
    await flushPromises()

    expect(mock.getRun).toHaveBeenCalledWith('run-1')
    expect(task.streamingMessages.value).toEqual([])
    expect(task.status.value).toBe('failed')
    expect(task.messages.value).toEqual([])
  })
})
