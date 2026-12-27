import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import { LodestarError, type SubscribeEventsOptions } from '@eosway/lodestar-client'
import type { ConversationDetail } from '@eosway/lodestar-spec'

import { useLodestarTaskRun } from '../../src/index.js'

import { T1, approvalWait, entriesPage, inputWait, makeClient, runEvent, runSnapshot, runView, userEntry } from '../support/unit/support.js'

import { attachOldScreen, controlStreams, deferred, detail, visibleScreen } from '../support/unit/task-harness.js'

describe('task run lifecycle', () => {
  it('starts a run with the server-issued conversation id and reconciles the pending echo through history', async () => {
    const mock = makeClient()
    controlStreams(mock)
    const conversationId = 'conv_server_opaque_42'
    mock.createRun.mockResolvedValue({ runId: 'run-9', conversationId })
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-9', conversationId, status: 'running', waitingCount: 0 }) }))
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, '查报警', { conversationId, runId: 'run-9' })]))
    const task = useLodestarTaskRun(mock.client)

    await task.start('查报警', { idempotencyKey: 'key-start' })

    expect(mock.createRun).toHaveBeenCalledWith({ input: '查报警' }, { idempotencyKey: 'key-start' })
    expect(task.conversationId.value).toBe(conversationId)
    expect(task.runId.value).toBe('run-9')
    expect(task.messages.value).toHaveLength(1)
    expect(task.messages.value[0]).toMatchObject({ id: 'entry_u_1', role: 'user', text: '查报警' })
    expect(task.messages.value[0]?.pending).toBeUndefined()
  })

  it('replays a network-failed run submission with the same key and body', async () => {
    const mock = makeClient()
    controlStreams(mock)
    mock.createRun.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'socket closed'))
    mock.findRunByIdempotencyKey.mockResolvedValue({ runId: 'run-replayed', conversationId: 'conv-1', replayed: true })
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-replayed', status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)

    await task.start('重试一次', { idempotencyKey: 'key-retry' })

    expect(mock.createRun).toHaveBeenCalledWith({ input: '重试一次' }, { idempotencyKey: 'key-retry' })
    expect(mock.findRunByIdempotencyKey).toHaveBeenCalledWith('key-retry', { input: '重试一次' })
    expect(task.runId.value).toBe('run-replayed')
    expect(task.error.value).toBeUndefined()
  })

  it('does not replay a run submission after an HTTP conflict', async () => {
    const mock = makeClient()
    mock.createRun.mockRejectedValueOnce(new LodestarError('idempotency_key_conflict', 'same key with a different body', { status: 409 }))
    const task = useLodestarTaskRun(mock.client)

    await task.start('冲突请求', { idempotencyKey: 'key-conflict' })

    expect(mock.findRunByIdempotencyKey).not.toHaveBeenCalled()
    expect(task.error.value).toMatchObject({ code: 'idempotency_key_conflict' })
    expect(task.runId.value).toBeUndefined()
  })

  it('restores an active run with one snapshot and one subscription before committing it', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getConversation.mockResolvedValue(detail('conv-resume', 'run-resume'))
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-resume', conversationId: 'conv-resume', status: 'running', waitingCount: 0 }) }))
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, '恢复历史', { conversationId: 'conv-resume', runId: 'run-resume' })]))
    const task = useLodestarTaskRun(mock.client)

    await task.restoreConversation('conv-resume', { resume: true })
    await flushPromises()

    expect(mock.getConversation).toHaveBeenCalledTimes(1)
    expect(mock.getSnapshot).toHaveBeenCalledTimes(1)
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(1)
    expect(mock.listConversationItems.mock.calls).toEqual([['conv-resume', { limit: 100 }]])
    expect(task.conversationId.value).toBe('conv-resume')
    expect(task.runId.value).toBe('run-resume')
    expect(task.messages.value.map((message) => message.text)).toEqual(['恢复历史'])
    expect(streams.signal('run-resume')?.aborted).toBe(false)
  })

  it('preserves the old screen and aborts the staged subscription when restore fails', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)
    const before = visibleScreen(task)
    let staged: SubscribeEventsOptions | undefined
    mock.getConversation.mockResolvedValueOnce(detail('conv-fail', 'run-fail'))
    mock.subscribeEvents.mockImplementation(async (runId, options) => {
      if (runId === 'run-fail') {
        staged = options
        return new Promise<void>(() => {})
      }
    })
    mock.getSnapshot.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'snapshot unavailable'))

    await task.restoreConversation('conv-fail')
    await flushPromises()

    expect(task.error.value).toMatchObject({ code: 'NETWORK_ERROR' })
    expect(staged?.signal?.aborted).toBe(true)
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(visibleScreen(task)).toEqual(before)
  })

  it('coalesces terminal follow triggers into one conversation read and one successor attach', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockImplementation(async (runId) => runSnapshot({ run: runView({ id: runId, status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ id: 'run-1', status: 'completed', endedAt: T1, waitingCount: 0, lastEventSeq: 1 }))
    const followRead = deferred<ConversationDetail>()
    mock.getConversation.mockReturnValue(followRead.promise)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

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
    expect(mock.getSnapshot.mock.calls.filter(([runId]) => runId === 'run-2')).toHaveLength(1)
    expect(mock.subscribeEvents.mock.calls.map(([runId]) => runId)).toEqual(['run-1', 'run-2'])
    expect(mock.createRun).not.toHaveBeenCalled()
    expect(streams.signal('run-1')?.aborted).toBe(true)
    expect(streams.signal('run-2')?.aborted).toBe(false)
  })

  it('creates a new conversation locally without cancelling or hiding the server run', async () => {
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
    expect(task.messages.value).toEqual([])
  })

  it('forwards rename and archive without disturbing the active run or subscription', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = await attachOldScreen(mock, streams)

    const renamed = await task.renameConversation('conv-1', '新名字')
    const archived = await task.archiveConversation('conv-1', true)

    expect(renamed).toEqual({ conversationId: 'conv-1', title: '新名字' })
    expect(archived).toEqual({ conversationId: 'conv-1', archivedAt: T1 })
    expect(mock.renameConversation).toHaveBeenCalledWith('conv-1', '新名字')
    expect(mock.archiveConversation).toHaveBeenCalledWith('conv-1', true)
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(streams.signal('run-1')?.aborted).toBe(false)
  })

  it('handles waits out of order by waitId, keeps the same run content, and forwards exact operations', async () => {
    const mock = makeClient()
    const a1 = approvalWait({ id: 'wait-a1', operationId: 'op-a1' })
    const a2 = approvalWait({ id: 'wait-a2', operationId: 'op-a2' })
    const i1 = inputWait({ id: 'wait-i1', operationId: 'op-i1', inputVersion: 5 })
    const i2 = inputWait({ id: 'wait-i2', operationId: 'op-i2', inputVersion: 8 })
    const waits = [a1, a2, i1, i2]
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'waiting', waitingCount: 4 }), waits }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    const before = task.run.value

    expect(await task.decideApproval('wait-a2', 'reject')).toMatchObject({ waitId: 'wait-a2', action: 'reject' })
    expect(await task.submitForm('wait-i2', { deviceId: 'D-2' })).toMatchObject({ waitId: 'wait-i2' })
    expect(await task.decideApproval('wait-a1', 'approve')).toMatchObject({ waitId: 'wait-a1', action: 'approve' })
    expect(await task.submitForm('wait-i1', { deviceId: 'D-1' })).toMatchObject({ waitId: 'wait-i1' })

    expect(mock.decideApproval).toHaveBeenCalledTimes(2)
    expect(Object.fromEntries(mock.decideApproval.mock.calls.map((call) => [call[1], call[2].decision]))).toEqual({
      'wait-a2': 'reject',
      'wait-a1': 'approve',
    })
    expect(mock.submitForm).toHaveBeenCalledTimes(2)
    expect(Object.fromEntries(mock.submitForm.mock.calls.map((call) => [call[1], call[2].inputVersion]))).toEqual({
      'wait-i2': 8,
      'wait-i1': 5,
    })
    expect(task.run.value).toEqual(before)
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('waiting')
    expect(Object.fromEntries(task.waits.value.map((wait) => [wait.id, wait.status]))).toEqual({
      'wait-a1': 'approved',
      'wait-a2': 'rejected',
      'wait-i1': 'submitted',
      'wait-i2': 'submitted',
    })
    expect(task.decisions.value['wait-a2']?.action).toBe('reject')
    expect(task.submissions.value['wait-i1']?.inputVersion).toBe(6)
  })

  it('submits input with the wait operationId key, an explicit key, or no key for an unknown wait', async () => {
    const mock = makeClient()
    controlStreams(mock)
    const wait = inputWait()
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'waiting', waitingCount: 1 }), waits: [wait] }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    await task.submitForm(wait.id, { deviceId: 42 })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', wait.id, { inputVersion: 1, values: { deviceId: 42 }, idempotencyKey: 'op-i1' })
    await task.submitForm(wait.id, { deviceId: 43 }, { idempotencyKey: 'op_explicit' })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', wait.id, { inputVersion: 1, values: { deviceId: 43 }, idempotencyKey: 'op_explicit' })
    await task.submitForm('wait-unknown', { deviceId: 44 }, { inputVersion: 7 })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', 'wait-unknown', { inputVersion: 7, values: { deviceId: 44 } })
  })

  it('uses a non-empty generated idempotency key when crypto is undefined', async () => {
    const mock = makeClient()
    controlStreams(mock)
    mock.createRun.mockResolvedValue({ runId: 'run-solo' })
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-solo', conversationId: undefined, status: 'running', waitingCount: 0 }) }))
    vi.stubGlobal('crypto', undefined)
    try {
      const task = useLodestarTaskRun(mock.client)
      await task.start('离线回退')
      expect(task.runId.value).toBe('run-solo')
    } finally {
      vi.unstubAllGlobals()
    }
    expect(mock.createRun).toHaveBeenCalledTimes(1)
    const key = mock.createRun.mock.calls[0]?.[1]?.idempotencyKey
    expect(typeof key).toBe('string')
    expect(key?.length ?? 0).toBeGreaterThan(0)
  })
})
