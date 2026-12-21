import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import { useLodestarTaskRun } from '../../src/index.js'

import { assistantEntry, entriesPage, makeClient, operationView, runEvent, runSnapshot, runView, userEntry } from '../support/unit/support.js'

import { controlStreams, highlightFrame, toolFrame } from '../support/unit/v41.js'

describe('v41 live UI callbacks', () => {
  it('keys placeholders by toolCallId, updates in place, takes over from operations and completed calls, and rejects late frames', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ toolCallId: 'call_a', messageId: 'msg_1', index: 0, title: '读取设备' }))
    expect(task.pendingToolCalls.value).toEqual([
      {
        toolCallId: 'call_a',
        runId: 'run-1',
        attemptId: 'attempt_1',
        messageId: 'msg_1',
        index: 0,
        toolName: 'device.get',
        title: '读取设备',
      },
    ])

    streams.delta('run-1', toolFrame({ toolCallId: 'call_a', messageId: 'msg_2', index: 1, title: '读取设备（更新）' }))
    streams.delta('run-1', toolFrame({ toolCallId: 'call_b', messageId: 'msg_3', index: 0, toolName: 'device.get' }))
    expect(task.pendingToolCalls.value.map((call) => [call.toolCallId, call.index, call.messageId])).toEqual([
      ['call_b', 0, 'msg_3'],
      ['call_a', 1, 'msg_2'],
    ])

    streams.emit(
      'run-1',
      runEvent(1, 'operation.updated', {
        operation: operationView({ id: 'op_a', toolCallId: 'call_a' }),
      })
    )
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_a', messageId: 'msg_4', index: 2 }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])

    streams.emit(
      'run-1',
      runEvent(2, 'message.completed', {
        entryId: 'entry_e1',
        messageId: 'msg_b',
        text: '已完成',
        toolCalls: [{ operationId: 'op_b', toolCallId: 'call_b' }],
      })
    )
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_b', messageId: 'msg_5', index: 3 }))
    expect(task.pendingToolCalls.value).toEqual([])
    expect(task.messages.value).toHaveLength(1)
    expect(task.messages.value[0]).toMatchObject({ id: 'entry_e1', messageId: 'msg_b', text: '已完成' })
  })

  it('clears retired attempt frames, resets action idempotency on a new attempt, and removes old placeholders', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const onHighlight = vi.fn()
    const task = useLodestarTaskRun(mock.client, { onHighlight })
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ attemptId: 'attempt_1', toolCallId: 'call_a' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_a'])

    streams.delta('run-1', {
      v: 2,
      type: 'message.delta',
      runId: 'run-1',
      messageId: 'msg_1',
      text: '新一轮',
      attemptId: 'attempt_2',
    })
    expect(task.pendingToolCalls.value).toEqual([])

    streams.delta('run-1', toolFrame({ attemptId: 'attempt_2', toolCallId: 'call_b' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])

    streams.delta('run-1', toolFrame({ attemptId: 'attempt_1', toolCallId: 'call_late' }))
    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'attempt_1' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])
    expect(onHighlight).not.toHaveBeenCalled()

    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'attempt_2' }))
    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'attempt_2' }))
    expect(onHighlight).toHaveBeenCalledTimes(1)

    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'dispatch_3' }))
    expect(onHighlight).toHaveBeenCalledTimes(2)
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ attemptId: 'attempt_2', toolCallId: 'call_late_2' }))
    expect(task.pendingToolCalls.value).toEqual([])
  })

  it('clears placeholders on authoritative snapshot take-over, stream reset, run switch, reset, and terminal finish', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'running', waitingCount: 0 }),
        operations: [],
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ toolCallId: 'call_snap' }))
    expect(task.pendingToolCalls.value).toHaveLength(1)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'running', waitingCount: 0 }),
        operations: [operationView({ toolCallId: 'call_snap' })],
      })
    )
    await task.reconcile()
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_snap', index: 1 }))
    expect(task.pendingToolCalls.value).toEqual([])

    streams.delta('run-1', toolFrame({ toolCallId: 'call_reset' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_reset'])
    streams.reset('run-1')
    expect(task.pendingToolCalls.value).toEqual([])

    streams.delta('run-1', toolFrame({ toolCallId: 'call_reset' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_reset'])
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-2', status: 'running', waitingCount: 0 }),
        operations: [],
      })
    )
    await task.attachRun('run-2')
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-2', toolFrame({ runId: 'run-2', toolCallId: 'call_c' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_c'])
    task.reset()
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-2', toolFrame({ runId: 'run-2', toolCallId: 'call_after_reset' }))
    expect(task.pendingToolCalls.value).toEqual([])

    await task.attachRun('run-1')
    streams.delta('run-1', toolFrame({ toolCallId: 'call_terminal' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_terminal'])
    streams.emit(
      'run-1',
      runEvent(1, 'run.finished', {
        status: 'failed',
        failure: { code: 'INTERNAL', message: 'model failed', retryable: false },
      })
    )
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_too_late' }))
    await flushPromises()
    expect(task.pendingToolCalls.value).toEqual([])
    expect(task.isTerminal.value).toBe(true)
  })

  it('takes over dispatch_* placeholders through N9 history without mixing same-name, same-index calls', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_a' }))
    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_b', title: '读取设备' }))
    expect(task.pendingToolCalls.value).toEqual([
      {
        toolCallId: 'call_dispatch_a',
        runId: 'run-1',
        attemptId: 'dispatch_7',
        messageId: 'msg_1',
        index: 0,
        toolName: 'device.get',
      },
      {
        toolCallId: 'call_dispatch_b',
        runId: 'run-1',
        attemptId: 'dispatch_7',
        messageId: 'msg_1',
        index: 0,
        toolName: 'device.get',
        title: '读取设备',
      },
    ])

    mock.listConversationItems.mockResolvedValue(
      entriesPage([
        userEntry(1, '查报警'),
        assistantEntry(
          2,
          '答复',
          [{ operationId: 'op_n9', toolCallId: 'call_dispatch_a', toolName: 'device.get', toolKind: 'business.query', arguments: {} }],
          { id: 'entry_n9', runId: 'run-1' }
        ),
      ])
    )
    streams.emit('run-1', runEvent(1, 'entry.appended', { entryId: 'entry_n9', seq: 2, kind: 'assistant_message' }))
    await vi.waitFor(() => expect(mock.listConversationItems).toHaveBeenCalled())
    await flushPromises()
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_b'])

    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_a', index: 1 }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_b'])

    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_8', toolCallId: 'call_dispatch_c' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_c'])
    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_d' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_c'])
  })
})
