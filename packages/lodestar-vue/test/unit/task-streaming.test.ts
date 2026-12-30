import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import { useLodestarTaskRun } from '../../src/index.js'

import { T1, makeClient, operationView, runEvent, runSnapshot, runView } from '../support/unit/support.js'

import { controlStreams } from '../support/unit/task-harness.js'

const delta = (runId: string, messageId: string, text: string, attemptId?: string): TransientDeltaFrame => ({
  v: 2,
  type: 'message.delta',
  runId,
  messageId,
  text,
  ...(attemptId === undefined ? {} : { attemptId }),
})

const tool = (
  runId: string,
  attemptId: string,
  toolCallId: string,
  extra: Partial<Extract<TransientDeltaFrame, { type: 'tool.call.generated' }>> = {}
): TransientDeltaFrame => ({
  v: 2,
  type: 'tool.call.generated',
  runId,
  attemptId,
  messageId: 'msg_1',
  toolCallId,
  index: 0,
  toolName: 'device.get',
  ...extra,
})

const highlight = (runId: string, attemptId: string, operationId: string): TransientDeltaFrame => ({
  v: 2,
  type: 'ui.highlight.issued',
  runId,
  attemptId,
  operationId,
  target: 'latest-answer',
})

describe('task streaming and pending tools', () => {
  it('concatenates chunks by messageId, resets a new attempt, and isolates messages', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', delta('run-1', 'msg-retry', '旧尝试', 'attempt-A'))
    streams.delta('run-1', delta('run-1', 'msg-retry', '新-', 'attempt-B'))
    streams.delta('run-1', delta('run-1', 'msg-retry', '答复', 'attempt-B'))
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-retry', runId: 'run-1', text: '新-答复', attemptId: 'attempt-B' }])
    streams.delta('run-1', delta('run-1', 'msg-legacy', '片段一'))
    streams.delta('run-1', delta('run-1', 'msg-legacy', '片段二'))
    streams.delta('run-1', delta('run-1', 'msg-other', '独立', 'attempt-X'))

    const streaming = task.streamingMessages.value
    expect(streaming).toHaveLength(2)
    expect(Object.fromEntries(streaming.map((message) => [message.messageId, message]))).toEqual({
      'msg-legacy': { messageId: 'msg-legacy', runId: 'run-1', text: '片段一片段二' },
      'msg-other': { messageId: 'msg-other', runId: 'run-1', text: '独立', attemptId: 'attempt-X' },
    })
    expect(task.messages.value).toEqual([])
  })

  it('clears only the finished run streaming bubbles and leaves another run intact', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockImplementation(async (runId) => runSnapshot({ run: runView({ id: runId, status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ id: 'run-2', status: 'failed', endedAt: T1, waitingCount: 0, lastEventSeq: 1 }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    streams.delta('run-1', delta('run-1', 'msg-run-1', '第一个 run 的草稿', 'attempt-A'))
    await task.attachRun('run-2')
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(2)
    streams.delta('run-2', delta('run-2', 'msg-run-2', '第二个 run 的草稿', 'attempt-B'))
    expect(task.streamingMessages.value).toHaveLength(2)

    const failure = { code: 'INTERNAL' as const, message: 'model failed', retryable: false }
    streams.emit('run-2', runEvent(1, 'run.finished', { status: 'failed', failure }, 'run-2'))
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-run-1', runId: 'run-1', text: '第一个 run 的草稿', attemptId: 'attempt-A' }])
    await flushPromises()
    await flushPromises()

    expect(mock.getRun).toHaveBeenCalledWith('run-2')
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-run-1', runId: 'run-1', text: '第一个 run 的草稿', attemptId: 'attempt-A' }])
    expect(task.messages.value).toEqual([])
  })

  it('tracks pending tool placeholders by toolCallId in index order and removes them on authoritative takeover', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', tool('run-1', 'attempt_1', 'call_a', { messageId: 'msg_1', title: '读取设备' }))
    expect(task.pendingToolCalls.value).toEqual([
      { toolCallId: 'call_a', runId: 'run-1', attemptId: 'attempt_1', messageId: 'msg_1', index: 0, toolName: 'device.get', title: '读取设备' },
    ])
    streams.delta('run-1', tool('run-1', 'attempt_1', 'call_a', { messageId: 'msg_2', index: 1, title: '更新设备' }))
    streams.delta('run-1', tool('run-1', 'attempt_1', 'call_b', { messageId: 'msg_3', index: 0 }))
    expect(task.pendingToolCalls.value.map((call) => [call.toolCallId, call.index, call.messageId])).toEqual([
      ['call_b', 0, 'msg_3'],
      ['call_a', 1, 'msg_2'],
    ])
    expect(task.pendingToolCalls.value.find((call) => call.toolCallId === 'call_a')).toMatchObject({ title: '更新设备' })

    streams.emit('run-1', runEvent(1, 'operation.updated', { operation: operationView({ id: 'op_a', toolCallId: 'call_a' }) }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])
    streams.delta('run-1', tool('run-1', 'attempt_1', 'call_a', { messageId: 'msg_4', index: 2 }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])

    streams.emit(
      'run-1',
      runEvent(2, 'message.completed', { entryId: 'entry_e1', messageId: 'msg_b', text: '已完成', toolCalls: [{ operationId: 'op_b', toolCallId: 'call_b' }] })
    )
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', tool('run-1', 'attempt_1', 'call_b', { messageId: 'msg_5', index: 3 }))
    expect(task.pendingToolCalls.value).toEqual([])
  })

  it('retires placeholders from old attempts and resets per-attempt UI action idempotency', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const onHighlight = vi.fn()
    const task = useLodestarTaskRun(mock.client, { onHighlight })
    await task.attachRun('run-1')

    streams.delta('run-1', tool('run-1', 'attempt_1', 'call_a'))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_a'])
    streams.delta('run-1', delta('run-1', 'msg_1', '新一轮', 'attempt_2'))
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', tool('run-1', 'attempt_2', 'call_b'))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])

    streams.delta('run-1', tool('run-1', 'attempt_1', 'call_late'))
    streams.delta('run-1', highlight('run-1', 'attempt_1', 'op_h1'))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])
    expect(onHighlight).not.toHaveBeenCalled()

    streams.delta('run-1', highlight('run-1', 'attempt_2', 'op_h1'))
    streams.delta('run-1', highlight('run-1', 'attempt_2', 'op_h1'))
    expect(onHighlight).toHaveBeenCalledTimes(1)
    streams.delta('run-1', highlight('run-1', 'dispatch_3', 'op_h1'))
    expect(onHighlight).toHaveBeenCalledTimes(2)
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', tool('run-1', 'attempt_2', 'call_late_2'))
    expect(task.pendingToolCalls.value).toEqual([])
  })
})
