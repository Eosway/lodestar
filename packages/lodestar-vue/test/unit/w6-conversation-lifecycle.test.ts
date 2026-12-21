import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { LodestarError, type CreateConversationResponse } from '../../src/index.js'

import { T1, assistantEntry, entriesPage, makeClient, runEvent, runSnapshot, runView } from '../support/unit/support.js'

import { attachOldScreen, controlStreams, deferred, detail, visibleScreen } from '../support/unit/w6.js'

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
