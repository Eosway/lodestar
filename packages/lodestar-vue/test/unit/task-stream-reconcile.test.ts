import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { useLodestarTaskRun, type EventStreamCursor, type RunSnapshot, type SubscribeEventsOptions } from '../../src/index.js'

import { T1, assistantEntry, entriesPage, runEvent, runSnapshot, runView, userEntry, makeClient } from '../support/unit/support.js'

import { controlStream, deferred } from '../support/unit/stream.js'

describe('N6 stream alignment, transient deltas, and idempotency', () => {
  it('snapshot→subscribe: drops frames covered by the snapshot, isolates deltas, and settles duplicates once', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0, lastEventSeq: 2 }), lastEventSeq: 2 }))
    mock.getRun.mockResolvedValue(runView({ status: 'completed', endedAt: T1, waitingCount: 0, lastEventSeq: 5 }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    expect(stream.state.alignments).toContain(2)
    expect(task.status.value).toBe('running')
    expect(task.lastEventSeq.value).toBe(2)

    // 已被 N5 快照覆盖（等于或小于游标）的持久事件不得生效。
    stream.emit(runEvent(1, 'run.status', { status: 'queued', waitingCount: 0 }))
    stream.emit(runEvent(2, 'message.completed', { entryId: 'entry_a_2', messageId: 'msg-2', text: 'covered by snapshot' }))
    await flushPromises()
    expect(task.status.value).toBe('running')
    expect(task.messages.value).toEqual([])
    expect(task.lastEventSeq.value).toBe(2)

    stream.emit(runEvent(3, 'message.completed', { entryId: 'entry_a_3', messageId: 'msg-3', text: 'persisted answer' }))
    await flushPromises()
    await flushPromises()
    expect(task.lastEventSeq.value).toBe(3)
    expect(task.messages.value.filter((message) => message.messageId === 'msg-3')).toHaveLength(1)
    const historyCallsAfterSeq3 = mock.listConversationItems.mock.calls.length

    // 两条 delta 汇入同一个按 messageId 键控的临时气泡；不进入 messages、不推进游标。
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-4', text: '正在' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-4', text: '汇总', attemptId: 'attempt-1' })
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-4', runId: 'run-1', text: '正在汇总', attemptId: 'attempt-1' }])
    expect(task.messages.value.some((message) => message.messageId === 'msg-4')).toBe(false)
    expect(task.lastEventSeq.value).toBe(3)

    // message.completed 才把完整正文落为持久消息并认领临时气泡；N9 暂未追平时也不得把刚落定的消息抹掉。
    stream.emit(runEvent(4, 'message.completed', { entryId: 'entry_a_4', messageId: 'msg-4', text: '正在汇总的完整答复' }))
    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.lastEventSeq.value).toBe(4)
    expect(task.messages.value.filter((message) => message.messageId === 'msg-4')).toEqual([
      expect.objectContaining({ id: 'entry_a_4', role: 'assistant', text: '正在汇总的完整答复' }),
    ])
    const historyCallsAfterSeq4 = mock.listConversationItems.mock.calls.length
    expect(historyCallsAfterSeq4).toBeGreaterThan(historyCallsAfterSeq3)

    // 重复的持久事件（同 seq）不能再追加或再触发一次结算。
    stream.emit(runEvent(4, 'message.completed', { entryId: 'entry_a_4', messageId: 'msg-4', text: '正在汇总的完整答复' }))
    await flushPromises()
    expect(task.messages.value.filter((message) => message.messageId === 'msg-4')).toHaveLength(1)
    expect(mock.listConversationItems.mock.calls.length).toBe(historyCallsAfterSeq4)

    stream.emit(runEvent(5, 'run.finished', { status: 'completed', answer: 'done' }))
    await flushPromises()
    await flushPromises()
    expect(mock.getRun).toHaveBeenCalledTimes(1)
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('completed')
    expect(task.terminalStatus.value).toBe('completed')
    expect(task.isTerminal.value).toBe(true)
    expect(task.lastEventSeq.value).toBe(5)
    expect(task.messages.value.some((message) => message.messageId === 'msg-4')).toBe(true)

    stream.emit(runEvent(5, 'run.finished', { status: 'completed', answer: 'done' }))
    await flushPromises()
    expect(mock.getRun).toHaveBeenCalledTimes(1)
    expect(task.messages.value.filter((message) => message.messageId === 'msg-4')).toHaveLength(1)
  })

  it('subscribe→snapshot: buffers early frames and drops only seq <= the late snapshot cursor', async () => {
    const mock = makeClient()
    const snapshot = deferred<RunSnapshot>()
    mock.getSnapshot.mockReturnValue(snapshot.promise)
    const state: { alignments: number[]; cursor: number; options?: SubscribeEventsOptions } = { alignments: [], cursor: 0 }
    const cursor: EventStreamCursor = {
      get cursor() {
        return state.cursor
      },
      alignTo(value: number) {
        state.alignments.push(value)
        state.cursor = Math.max(state.cursor, value)
      },
    }
    mock.subscribeEvents.mockImplementation(async (_runId, options) => {
      state.options = options
      options.onCursorReady?.(cursor)
      options.onEvent(runEvent(1, 'message.completed', { entryId: 'entry_a_1', messageId: 'm1', text: 'covered one' }))
      options.onEvent(runEvent(2, 'message.completed', { entryId: 'entry_a_2', messageId: 'm2', text: 'covered two' }))
      options.onEvent(runEvent(3, 'message.completed', { entryId: 'entry_a_3', messageId: 'm3', text: 'new three' }))
      options.onEvent(runEvent(3, 'message.completed', { entryId: 'entry_a_3', messageId: 'm3', text: 'duplicate three' }))
    })
    const task = useLodestarTaskRun(mock.client)
    const attaching = task.attachRun('run-1')
    await flushPromises()

    // 快照尚未返回：持久事件只缓冲，不提前写视图。
    expect(mock.getSnapshot).toHaveBeenCalledTimes(1)
    expect(task.status.value).toBeUndefined()
    expect(task.messages.value).toEqual([])

    snapshot.resolve(runSnapshot({ run: runView({ status: 'running', waitingCount: 0, lastEventSeq: 2 }), lastEventSeq: 2 }))
    await attaching
    await flushPromises()

    expect(state.alignments).toEqual([2])
    expect(state.cursor).toBe(2)
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(task.lastEventSeq.value).toBe(3)
    expect(task.messages.value.map((message) => [message.id, message.text])).toEqual([['entry_a_3', 'new three']])
    expect(task.messages.value.filter((message) => message.id === 'entry_a_3')).toHaveLength(1)
  })

  it('reconciles a delta bubble with message.completed and later N9 history without losing or duplicating the message', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0, lastEventSeq: 0 }) }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-7', text: '临时草稿' })
    stream.emit(runEvent(1, 'message.completed', { entryId: 'entry_a_7', messageId: 'msg-7', text: '完整答复' }))
    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-7')).toHaveLength(1)

    mock.listConversationItems.mockResolvedValueOnce(entriesPage([userEntry(1, '问报警'), assistantEntry(2, '完整答复', [], { id: 'entry_a_7' })]))
    stream.emit(runEvent(2, 'entry.appended', { entryId: 'entry_a_7', seq: 2, kind: 'assistant_message' }))
    await flushPromises()
    await flushPromises()

    expect(task.lastEventSeq.value).toBe(2)
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.map((message) => [message.id, message.messageId, message.text])).toEqual([
      ['entry_u_1', undefined, '问报警'],
      ['entry_a_7', 'msg-7', '完整答复'],
    ])
  })
})
