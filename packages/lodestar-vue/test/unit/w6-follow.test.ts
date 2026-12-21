import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import { LodestarError, useLodestarTaskRun, type ConversationDetail } from '../../src/index.js'

import { T1, entriesPage, makeClient, runEvent, runSnapshot, runView, userEntry } from '../support/unit/support.js'

import { controlStreams, deferred, detail } from '../support/unit/w6.js'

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
