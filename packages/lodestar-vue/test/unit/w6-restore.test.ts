import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { LodestarError, useLodestarTaskRun, type ConversationDetail, type SubscribeEventsOptions } from '../../src/index.js'

import { assistantEntry, entriesPage, makeClient, runEvent, runSnapshot, runView, userEntry } from '../support/unit/support.js'

import { attachOldScreen, controlStreams, deferred, detail, visibleScreen } from '../support/unit/w6.js'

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
