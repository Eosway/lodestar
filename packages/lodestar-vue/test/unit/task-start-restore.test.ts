import { describe, expect, it, vi } from 'vitest'

import { LodestarError, useLodestarTaskRun } from '../../src/index.js'

import { assistantEntry, entriesPage, runSnapshot, runView, toolResultEntry, userEntry, makeClient } from '../support/unit/support.js'

import { controlStream } from '../support/unit/stream.js'

describe('starting and restoring', () => {
  it('uses only the opaque conversationId returned by N7 and reconciles the pending echo with N9', async () => {
    const mock = makeClient()
    controlStream(mock)
    const serverConversationId = 'conv_server_opaque_42'
    mock.createRun.mockResolvedValue({ runId: 'run-9', conversationId: serverConversationId })
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-9', conversationId: serverConversationId, status: 'running', waitingCount: 0 }),
      })
    )
    mock.listConversationItems.mockResolvedValue(entriesPage([userEntry(1, '查报警', { conversationId: serverConversationId, runId: 'run-9' })]))
    const task = useLodestarTaskRun(mock.client)

    await task.start('查报警', { idempotencyKey: 'key-start' })

    expect(mock.createRun).toHaveBeenCalledWith({ input: '查报警' }, { idempotencyKey: 'key-start' })
    expect(task.conversationId.value).toBe(serverConversationId)
    expect(task.runId.value).toBe('run-9')
    expect(mock.subscribeEvents.mock.calls[0]?.[0]).toBe('run-9')
    expect(mock.listConversationItems).toHaveBeenCalledWith(serverConversationId, { limit: 100 })
    expect(task.messages.value).toHaveLength(1)
    expect(task.messages.value[0]).toMatchObject({ id: 'entry_u_1', role: 'user', text: '查报警' })
    expect(task.messages.value[0]?.pending).toBeUndefined()
  })

  it('never generates a conversation id when N7 omits it and keeps a single-run pending echo', async () => {
    const mock = makeClient()
    controlStream(mock)
    mock.createRun.mockResolvedValue({ runId: 'run-solo' })
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-solo', conversationId: undefined, status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)

    await task.start('单轮任务')

    expect(mock.createRun).toHaveBeenCalledWith({ input: '单轮任务' }, { idempotencyKey: expect.any(String) })
    expect(task.conversationId.value).toBeUndefined()
    expect(task.runId.value).toBe('run-solo')
    expect(mock.listConversationItems).not.toHaveBeenCalled()
    expect(task.messages.value).toHaveLength(1)
    expect(task.messages.value[0]).toMatchObject({ role: 'user', text: '单轮任务', pending: true })
  })

  it('replays N7 with the same key and body only after a transport-level failure', async () => {
    const mock = makeClient()
    controlStream(mock)
    mock.createRun.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'socket closed'))
    mock.findRunByIdempotencyKey.mockResolvedValue({ runId: 'run-replayed', conversationId: 'conv-1', replayed: true })
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-replayed', conversationId: 'conv-1', status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)

    await task.start('重试一次', { idempotencyKey: 'key-retry' })

    expect(mock.createRun).toHaveBeenCalledWith({ input: '重试一次' }, { idempotencyKey: 'key-retry' })
    expect(mock.findRunByIdempotencyKey).toHaveBeenCalledWith('key-retry', { input: '重试一次' })
    expect(task.runId.value).toBe('run-replayed')
    expect(task.error.value).toBeUndefined()
  })

  it('does not replay N7 after an explicit HTTP conflict and surfaces the error', async () => {
    const mock = makeClient()
    mock.createRun.mockRejectedValueOnce(new LodestarError('idempotency_key_conflict', 'same key with a different body', { status: 409 }))
    const task = useLodestarTaskRun(mock.client)

    await task.start('冲突请求', { idempotencyKey: 'key-conflict' })

    expect(mock.findRunByIdempotencyKey).not.toHaveBeenCalled()
    expect(task.runId.value).toBeUndefined()
    expect(task.error.value).toMatchObject({ code: 'idempotency_key_conflict' })
  })

  it('restores N9 conversation history page by page, including persisted tool result text, without attaching a run', async () => {
    const mock = makeClient()
    const conversationId = 'conv-history'
    const firstPage = entriesPage(
      [
        userEntry(1, '第一页提问', { conversationId }),
        assistantEntry(
          2,
          '第一页调用工具',
          [{ operationId: 'op-h1', toolCallId: 'call-h1', toolName: 'alarm.query', toolKind: 'business.query', arguments: { area: 'A' } }],
          { conversationId }
        ),
      ],
      2
    )
    const secondPage = entriesPage(
      [
        userEntry(3, '第二页提问', { conversationId }),
        toolResultEntry(4, { operationId: 'op-h1', conversationId, text: '历史工具正文', status: 'succeeded', truncated: false, isError: false }),
      ],
      null
    )
    mock.listConversationItems.mockImplementation(async (_conversationId, query = {}) => {
      expect(_conversationId).toBe(conversationId)
      if (query.afterSeq === 4) return entriesPage([])
      return query.afterSeq === undefined ? firstPage : secondPage
    })
    const task = useLodestarTaskRun(mock.client)

    await task.restoreConversation(conversationId)

    expect(mock.getConversation.mock.calls).toEqual([[conversationId], [conversationId]])
    expect(mock.listConversationItems.mock.calls).toEqual([
      [conversationId, { limit: 100 }],
      [conversationId, { afterSeq: 2, limit: 100 }],
      [conversationId, { afterSeq: 4, limit: 100 }],
    ])
    expect(mock.subscribeEvents).not.toHaveBeenCalled()
    expect(mock.getSnapshot).not.toHaveBeenCalled()
    expect(mock.createRun).not.toHaveBeenCalled()
    expect(task.conversationId.value).toBe(conversationId)
    expect(task.runId.value).toBeUndefined()
    expect(task.run.value).toBeUndefined()
    expect(task.status.value).toBeUndefined()
    expect(task.lastEventSeq.value).toBe(0)
    expect(task.messages.value.map((message) => [message.text, message.role])).toEqual([
      ['第一页提问', 'user'],
      ['第一页调用工具', 'assistant'],
      ['第二页提问', 'user'],
    ])
    const tool = task.tools.value.find((candidate) => candidate.operationId === 'op-h1')
    expect(tool).toMatchObject({ toolName: 'alarm.query', status: 'succeeded', resultText: '历史工具正文', resultStatus: 'succeeded' })
  })

  it('keeps the previous run and screen when restoring history fails, and rejects a blank conversation id locally', async () => {
    const mock = makeClient()
    controlStream(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'waiting', waitingCount: 0 }),
        waits: [],
        operations: [],
      })
    )
    mock.listConversationItems.mockResolvedValueOnce(entriesPage([userEntry(1, '旧会话', { conversationId: 'conv-1' })]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    expect(task.messages.value.map((message) => message.text)).toEqual(['旧会话'])

    mock.listConversationItems.mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', 'history unavailable'))
    await task.restoreConversation('conv-broken')

    expect(task.error.value).toMatchObject({ code: 'NETWORK_ERROR' })
    expect(task.conversationId.value).toBe('conv-1')
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('waiting')
    expect(task.messages.value.map((message) => message.text)).toEqual(['旧会话'])

    await task.restoreConversation('   ')
    expect(task.error.value).toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(task.runId.value).toBe('run-1')
  })

  it.each([
    ['crypto is undefined', undefined],
    ['crypto.randomUUID is unavailable', {}],
  ])('%s: uses a non-empty generated idempotency key', async (_condition, cryptoValue) => {
    const mock = makeClient()
    controlStream(mock)
    mock.createRun.mockResolvedValue({ runId: 'run-solo' })
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-solo', conversationId: undefined, status: 'running', waitingCount: 0 }) }))
    vi.stubGlobal('crypto', cryptoValue)
    try {
      const task = useLodestarTaskRun(mock.client)
      await task.start('离线回退')
      expect(task.runId.value).toBe('run-solo')
    } finally {
      vi.unstubAllGlobals()
    }

    expect(mock.createRun).toHaveBeenCalledTimes(1)
    expect(mock.createRun.mock.calls[0]?.[0]).toEqual({ input: '离线回退' })
    const key = mock.createRun.mock.calls[0]?.[1]?.idempotencyKey
    expect(typeof key).toBe('string')
    expect(key?.length ?? 0).toBeGreaterThan(0)
  })
})
