import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { useLodestarTaskRun } from '../../src/index.js'

import { T1, assistantEntry, entriesPage, makeClient, runEvent, runSnapshot, runView, userEntry } from '../support/unit/support.js'

import { controlStreams, deltaFrame } from '../support/unit/w6.js'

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
    const streaming = task.streamingMessages.value
    expect(streaming).toHaveLength(2)
    expect(Object.fromEntries(streaming.map((message) => [`${message.runId}/${message.messageId}`, message]))).toEqual({
      'run-1/msg-a': { messageId: 'msg-a', runId: 'run-1', text: 'hello', attemptId: 'attempt-A' },
      'run-1/msg-b': { messageId: 'msg-b', runId: 'run-1', text: 'other', attemptId: 'attempt-A' },
    })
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
