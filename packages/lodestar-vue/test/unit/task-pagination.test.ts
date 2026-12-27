import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { useLodestarTaskRun } from '../../src/index.js'

import { T1, assistantEntry, entriesPage, makeClient, runEvent, runSnapshot, runView, userEntry } from '../support/unit/support.js'

import { attachOldScreen, controlStreams, visibleScreen } from '../support/unit/task-harness.js'

describe('task pagination and cursor reconciliation', () => {
  it('stops on a non-advancing paged-entry cursor with HTTP_ERROR and preserves the old screen', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    mock.listConversationItems.mockClear()
    mock.listConversationItems.mockResolvedValue(entriesPage([], 1))

    await task.restoreConversation('conv-loop', { resume: false })

    expect(task.error.value).toMatchObject({ code: 'HTTP_ERROR' })
    expect(mock.listConversationItems).toHaveBeenCalledTimes(2)
    expect(visibleScreen(task)).toEqual(before)
  })

  it('stops after 50 pages of conversation history with HTTP_ERROR and preserves the old screen', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    mock.listConversationItems.mockClear()
    mock.listConversationItems.mockImplementation(async (_conversationId, query = {}) => entriesPage([], (query.afterSeq ?? 0) + 1))

    await task.restoreConversation('conv-long', { resume: false })

    expect(task.error.value).toMatchObject({ code: 'HTTP_ERROR' })
    expect(mock.listConversationItems).toHaveBeenCalledTimes(50)
    expect(mock.listConversationItems.mock.calls.at(-1)?.[1]).toEqual({ afterSeq: 49, limit: 100 })
    expect(visibleScreen(task)).toEqual(before)
  })

  it('keeps delta frames out of persisted messages and cursors and settles on message.completed or history reconciliation', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-1', conversationId: 'conv-1', status: 'running', waitingCount: 0, lastEventSeq: 0 }),
        lastEventSeq: 0,
      })
    )
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, '问', { conversationId: 'conv-1', runId: 'run-1' })]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    const n9Calls = mock.listConversationItems.mock.calls.length

    streams.delta('run-1', { v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-a', text: 'he', attemptId: 'attempt-A' })
    streams.delta('run-1', { v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-a', text: 'llo', attemptId: 'attempt-A' })
    streams.delta('run-1', { v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-b', text: 'other', attemptId: 'attempt-A' })
    expect(task.lastEventSeq.value).toBe(0)
    expect(task.messages.value.map((message) => message.text)).toEqual(['问'])
    expect(Object.fromEntries(task.streamingMessages.value.map((message) => [message.messageId, message]))).toEqual({
      'msg-a': { messageId: 'msg-a', runId: 'run-1', text: 'hello', attemptId: 'attempt-A' },
      'msg-b': { messageId: 'msg-b', runId: 'run-1', text: 'other', attemptId: 'attempt-A' },
    })
    expect(mock.listConversationItems).toHaveBeenCalledTimes(n9Calls)
    expect(streams.alignments('run-1')).toEqual([0])

    streams.emit('run-1', runEvent(3, 'run.status', { status: 'running', waitingCount: 1, cancelRequestedAt: T1 }))
    expect(task.lastEventSeq.value).toBe(3)
    expect(task.messages.value.map((message) => message.text)).toEqual(['问'])
    expect(task.streamingMessages.value).toHaveLength(2)
    expect(mock.listConversationItems).toHaveBeenCalledTimes(n9Calls)
    expect(streams.alignments('run-1')).toEqual([0])

    streams.delta('run-1', { v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-a', text: ' world', attemptId: 'attempt-A' })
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

  it('reconciles a finished run once and ignores a duplicate terminal event', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'completed', endedAt: T1, answer: 'done', waitingCount: 0, lastEventSeq: 1 }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    const finished = runEvent(1, 'run.finished', { status: 'completed', answer: 'done' })

    streams.emit('run-1', finished)
    await flushPromises()
    await flushPromises()
    expect(task.status.value).toBe('completed')
    expect(task.isTerminal.value).toBe(true)
    expect(mock.getRun).toHaveBeenCalledTimes(1)

    streams.emit('run-1', finished)
    await flushPromises()
    expect(mock.getRun).toHaveBeenCalledTimes(1)
    expect(task.status.value).toBe('completed')
  })
  it('projects run.status authorization and clears it on terminal run.finished', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const blockId = `blk_${'a'.repeat(32)}`
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({
          id: 'run-1',
          conversationId: 'conv-1',
          status: 'waiting',
          waitingCount: 0,
          lastEventSeq: 0,
          authorization: { state: 'required', blockId, requestRevision: 1, deadline: T1 },
        }),
        lastEventSeq: 0,
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    expect(task.run.value?.authorization).toEqual({ state: 'required', blockId, requestRevision: 1, deadline: T1 })
    streams.emit(
      'run-1',
      runEvent(1, 'run.status', {
        status: 'waiting',
        waitingCount: 0,
        authorization: { state: 'accepted', blockId, requestRevision: 2, deadline: T1 },
      })
    )
    expect(task.run.value?.authorization).toEqual({ state: 'accepted', blockId, requestRevision: 2, deadline: T1 })
    streams.emit(
      'run-1',
      runEvent(2, 'run.finished', {
        status: 'failed',
        failure: { code: 'AUTHORIZATION_REVOKED', message: '执行授权已撤销。', retryable: false },
      })
    )
    expect(task.run.value?.authorization).toBeUndefined()
    expect(task.failure.value).toEqual({ code: 'AUTHORIZATION_REVOKED', message: '执行授权已撤销。', retryable: false })
  })
})
