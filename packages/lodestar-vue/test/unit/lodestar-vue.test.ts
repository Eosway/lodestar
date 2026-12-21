import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import {
  LodestarError,
  useLodestarTaskRun,
  type EventStreamCursor,
  type RunSnapshot,
  type RunStatus,
  type RunTerminalStatus,
  type SubscribeEventsOptions,
  type TransientDeltaFrame,
} from '../../src/index.js'
import {
  T1,
  approvalWait,
  assistantEntry,
  cancelReceipt,
  decisionFor,
  entriesPage,
  inputWait,
  operationView,
  runEvent,
  runSnapshot,
  runView,
  submissionFor,
  toolResultEntry,
  userEntry,
  makeClient,
  type MockClient,
} from '../support/unit/support.js'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function controlStream(mock: MockClient) {
  const state: { options?: SubscribeEventsOptions; alignments: number[]; cursor: number } = {
    options: undefined,
    alignments: [],
    cursor: 0,
  }
  const cursor: EventStreamCursor = {
    get cursor() {
      return state.cursor
    },
    alignTo(snapshotLastEventSeq: number) {
      state.alignments.push(snapshotLastEventSeq)
      state.cursor = Math.max(state.cursor, snapshotLastEventSeq)
    },
  }
  mock.subscribeEvents.mockImplementation(async (_runId, options) => {
    state.options = options
    options.onCursorReady?.(cursor)
  })
  return {
    state,
    options(): SubscribeEventsOptions {
      if (state.options === undefined) throw new Error('subscribeEvents was not called')
      return state.options
    },
    emit(event: Parameters<SubscribeEventsOptions['onEvent']>[0]) {
      this.options().onEvent(event)
    },
    delta(frame: TransientDeltaFrame) {
      this.options().onDelta?.(frame)
    },
  }
}

describe('run status and derived UI state', () => {
  it.each<[RunStatus, boolean]>([
    ['queued', false],
    ['running', false],
    ['waiting', false],
    ['completed', true],
    ['failed', true],
    ['cancelled', true],
  ])('maps %s from the six-value run vocabulary (terminal=%s)', async (status, terminal) => {
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status, ...(terminal ? { endedAt: T1 } : {}) }),
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    expect(task.status.value).toBe(status)
    expect(task.isTerminal.value).toBe(terminal)
    expect(task.terminalStatus.value).toBe(terminal ? (status as RunTerminalStatus) : undefined)
    expect(task.cancelling.value).toBe(false)
  })

  it('keeps waiting as non-terminal and shows cancel-requested as a derived boolean, not a seventh status', async () => {
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'waiting', waitingCount: 1, cancelRequestedAt: T1 }),
        waits: [approvalWait()],
        operations: [operationView({ id: 'op-a1', toolName: 'alarm.ack', toolKind: 'business.command', status: 'awaiting_approval' })],
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    expect(task.status.value).toBe('waiting')
    expect(task.isTerminal.value).toBe(false)
    expect(task.terminalStatus.value).toBeUndefined()
    expect(task.cancelling.value).toBe(true)
    expect(task.tools.value[0]).toMatchObject({ operationId: 'op-a1', status: 'awaiting_approval' })
  })

  it('surfaces unresolved unknown operation and run failure separately from ordinary tool failure', async () => {
    const failure = { code: 'OPERATION_OUTCOME_UNKNOWN' as const, message: 'write outcome could not be confirmed', retryable: false }
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'failed', endedAt: T1, failure }),
        operations: [
          operationView({
            id: 'op-write',
            toolName: 'alarm.ack',
            toolKind: 'business.command',
            status: 'unknown',
            outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
          }),
          operationView({
            id: 'op-read',
            toolName: 'alarm.query',
            status: 'failed',
            outcome: { kind: 'failed', outbound: true, code: 'INTERNAL', reason: 'boom', retryable: false },
          }),
        ],
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    expect(task.failure.value).toEqual(failure)
    expect(task.isTerminal.value).toBe(true)
    const write = task.tools.value.find((tool) => tool.operationId === 'op-write')
    const read = task.tools.value.find((tool) => tool.operationId === 'op-read')
    expect(write).toMatchObject({ status: 'unknown' })
    expect(write?.outcome?.kind).toBe('unknown')
    expect(write?.resultStatus).toBeUndefined()
    expect(read).toMatchObject({ status: 'failed', code: 'INTERNAL' })
  })

  it('merges a run.finished failure into terminal status without mistaking it for a transport error', async () => {
    const failure = { code: 'OPERATION_OUTCOME_UNKNOWN' as const, message: 'write outcome could not be confirmed', retryable: false }
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'running', waitingCount: 0 }),
        operations: [
          operationView({
            id: 'op-write',
            toolName: 'alarm.ack',
            toolKind: 'business.command',
            status: 'unknown',
            outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' },
          }),
        ],
      })
    )
    mock.getRun.mockResolvedValue(runView({ status: 'failed', endedAt: T1, failure, lastEventSeq: 1 }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.emit(runEvent(1, 'run.finished', { status: 'failed', failure }))
    await flushPromises()
    await flushPromises()

    expect(task.status.value).toBe('failed')
    expect(task.terminalStatus.value).toBe('failed')
    expect(task.isTerminal.value).toBe(true)
    expect(task.failure.value).toEqual(failure)
    expect(task.error.value).toBeUndefined()
    expect(task.tools.value.find((tool) => tool.operationId === 'op-write')?.status).toBe('unknown')
  })
})

describe('waits and run identity', () => {
  it('keeps the same run through approve, reject, form input, expiry and cancellation', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    const a1 = approvalWait({ id: 'wait-a1', operationId: 'op-a1' })
    const a2 = approvalWait({ id: 'wait-a2', operationId: 'op-a2', summary: '确认关闭阀门' })
    const a3 = approvalWait({ id: 'wait-a3', operationId: 'op-a3', summary: '确认派单' })
    const i1 = inputWait({ id: 'wait-i1', operationId: 'op-i1', inputVersion: 4 })
    const waits = [a1, a2, a3, i1]
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'waiting', waitingCount: waits.length }),
        waits,
        operations: [
          operationView({ id: 'op-a1', toolName: 'alarm.ack', toolKind: 'business.command', status: 'awaiting_approval', waitId: 'wait-a1' }),
          operationView({ id: 'op-i1', toolName: 'device.command', toolKind: 'device.command', status: 'awaiting_input', waitId: 'wait-i1', inputVersion: 4 }),
        ],
      })
    )
    mock.decideApproval.mockImplementation(async (runId, waitId, input) => {
      expect(runId).toBe('run-1')
      const wait = waits.find((candidate) => candidate.id === waitId)
      if (wait?.kind !== 'approval') throw new Error('unexpected wait')
      return decisionFor(wait, input.decision)
    })
    mock.submitForm.mockImplementation(async (runId, waitId, input) => {
      expect(runId).toBe('run-1')
      if (waitId !== i1.id) throw new Error('unexpected wait')
      return submissionFor(i1, { inputVersion: input.inputVersion + 1, submittedAt: T1 })
    })
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    const runBefore = task.run.value
    expect(runBefore?.id).toBe('run-1')

    const approved = await task.decideApproval('wait-a1', 'approve')
    expect(approved).toEqual(decisionFor(a1, 'approve'))
    expect(approved).not.toHaveProperty('runId')
    expect(approved).not.toHaveProperty('resumedRunId')
    expect(task.runId.value).toBe('run-1')
    expect(task.run.value).toBe(runBefore)
    expect(task.status.value).toBe('waiting')
    expect(task.waits.value.find((wait) => wait.id === 'wait-a1')?.status).toBe('approved')
    expect(task.waits.value.find((wait) => wait.id === 'wait-a2')?.status).toBe('open')

    const rejected = await task.decideApproval('wait-a2', 'reject')
    expect(rejected).toEqual(decisionFor(a2, 'reject'))
    expect(rejected).not.toHaveProperty('runId')
    expect(rejected).not.toHaveProperty('resumedRunId')
    expect(task.runId.value).toBe('run-1')
    expect(task.run.value).toBe(runBefore)
    expect(task.waits.value.find((wait) => wait.id === 'wait-a1')?.status).toBe('approved')
    expect(task.waits.value.find((wait) => wait.id === 'wait-a2')?.status).toBe('rejected')

    const submitted = await task.submitForm('wait-i1', { deviceId: 'D-1' }, { idempotencyKey: 'form-key-1' })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', 'wait-i1', {
      inputVersion: 4,
      values: { deviceId: 'D-1' },
      idempotencyKey: 'form-key-1',
    })
    expect(submitted).toMatchObject({ waitId: 'wait-i1', operationId: 'op-i1', inputVersion: 5, submittedBy: 'actor-1' })
    expect(submitted).not.toHaveProperty('runId')
    expect(submitted).not.toHaveProperty('resumedRunId')
    expect(task.runId.value).toBe('run-1')
    expect(task.run.value).toBe(runBefore)
    expect(task.waits.value.find((wait) => wait.id === 'wait-i1')?.status).toBe('submitted')
    expect(task.submissions.value['wait-i1']).toEqual(submitted)

    stream.emit(
      runEvent(1, 'wait.closed', {
        wait: approvalWait({ id: 'wait-a3', operationId: 'op-a3', status: 'expired', resolvedAt: T1 }),
      })
    )
    await flushPromises()
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('waiting')
    expect(task.waits.value.find((wait) => wait.id === 'wait-a3')?.status).toBe('expired')

    mock.cancelRun.mockResolvedValue(cancelReceipt('run-1'))
    const cancelled = await task.cancel()
    expect(cancelled).toEqual(cancelReceipt('run-1'))
    expect(task.runId.value).toBe('run-1')
    expect(task.run.value?.id).toBe('run-1')
    expect(task.status.value).toBe('waiting')
    expect(task.cancelling.value).toBe(true)
    expect(task.isTerminal.value).toBe(false)

    mock.getRun.mockResolvedValue(runView({ status: 'cancelled', cancelRequestedAt: T1, endedAt: T1, lastEventSeq: 2 }))
    stream.emit(runEvent(2, 'run.finished', { status: 'cancelled', cancelRequestedAt: T1 }))
    await flushPromises()
    await flushPromises()
    expect(task.runId.value).toBe('run-1')
    expect(task.run.value?.id).toBe('run-1')
    expect(task.status.value).toBe('cancelled')
    expect(task.terminalStatus.value).toBe('cancelled')
    expect(task.isTerminal.value).toBe(true)
    expect(task.cancelling.value).toBe(false)
    expect(task.messages.value).toEqual([])
  })

  it('handles multiple waits of the same run out of order and independently', async () => {
    const a1 = approvalWait({ id: 'wait-a1', operationId: 'op-a1', inputVersion: 2 })
    const a2 = approvalWait({ id: 'wait-a2', operationId: 'op-a2', inputVersion: 3, summary: '确认关闭阀门' })
    const i1 = inputWait({ id: 'wait-i1', operationId: 'op-i1', inputVersion: 5 })
    const i2 = inputWait({ id: 'wait-i2', operationId: 'op-i2', inputVersion: 8 })
    const waits = [a1, a2, i1, i2]
    const waitById = (waitId: string) => {
      const wait = waits.find((candidate) => candidate.id === waitId)
      if (wait === undefined) throw new Error(`missing wait ${waitId}`)
      return wait
    }
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'waiting', waitingCount: 4 }), waits }))
    mock.decideApproval.mockImplementation(async (_runId, waitId, input) => {
      const wait = waitById(waitId)
      if (wait.kind !== 'approval') throw new Error('not an approval wait')
      return decisionFor(wait, input.decision)
    })
    mock.submitForm.mockImplementation(async (_runId, waitId, input) => {
      const wait = waitById(waitId)
      if (wait.kind !== 'input') throw new Error('not an input wait')
      return submissionFor(wait, { inputVersion: input.inputVersion + 1 })
    })
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    expect(await task.decideApproval('wait-a2', 'reject')).toMatchObject({ waitId: 'wait-a2', action: 'reject', inputVersion: 3 })
    expect(await task.submitForm('wait-i2', { deviceId: 'D-2' })).toMatchObject({ waitId: 'wait-i2', inputVersion: 9 })
    expect(await task.decideApproval('wait-a1', 'approve')).toMatchObject({ waitId: 'wait-a1', action: 'approve', inputVersion: 2 })
    expect(await task.submitForm('wait-i1', { deviceId: 'D-1' })).toMatchObject({ waitId: 'wait-i1', inputVersion: 6 })

    expect(mock.decideApproval.mock.calls.map((call) => [call[1], call[2].decision])).toEqual([
      ['wait-a2', 'reject'],
      ['wait-a1', 'approve'],
    ])
    expect(mock.submitForm.mock.calls.map((call) => [call[1], call[2].inputVersion])).toEqual([
      ['wait-i2', 8],
      ['wait-i1', 5],
    ])
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('waiting')
    expect(Object.fromEntries(task.waits.value.map((wait) => [wait.id, wait.status]))).toEqual({
      'wait-a1': 'approved',
      'wait-a2': 'rejected',
      'wait-i1': 'submitted',
      'wait-i2': 'submitted',
    })
    expect(task.decisions.value['wait-a2']?.action).toBe('reject')
    expect(task.decisions.value['wait-a1']?.action).toBe('approve')
    expect(task.decisions.value['wait-a1']?.waitId).toBe('wait-a1')
    expect(task.submissions.value['wait-i2']?.inputVersion).toBe(9)
    expect(task.submissions.value['wait-i1']?.inputVersion).toBe(6)
  })

  it('keeps missing feedback on the open form and exposes structured invalid_wait_input details', async () => {
    const input = inputWait({ id: 'wait-i1', operationId: 'op-i1', inputVersion: 1 })
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'waiting', waitingCount: 1 }), waits: [input] }))
    const validationReceipt = submissionFor(input, {
      operationStatus: 'awaiting_input',
      inputVersion: 2,
      missing: ['deviceId'],
    })
    mock.submitForm.mockResolvedValueOnce(validationReceipt)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    const first = await task.submitForm('wait-i1', { deviceId: 42 })
    expect(first).toEqual(validationReceipt)
    expect(task.error.value).toBeUndefined()
    expect(task.runId.value).toBe('run-1')
    expect(task.waits.value[0]?.status).toBe('open')
    expect(task.submissions.value['wait-i1']).not.toHaveProperty('validationErrors')
    expect(task.submissions.value['wait-i1']?.missing).toEqual(['deviceId'])

    mock.submitForm.mockRejectedValueOnce(new LodestarError('idempotency_key_conflict', 'same key with a different body', { status: 409 }))
    const conflict = await task.submitForm('wait-i1', { deviceId: 'D-2' }, { idempotencyKey: 'key-1' })
    expect(conflict).toBeUndefined()
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', 'wait-i1', {
      inputVersion: 1,
      values: { deviceId: 'D-2' },
      idempotencyKey: 'key-1',
    })
    expect(task.error.value).toMatchObject({ code: 'idempotency_key_conflict' })
    expect(task.waitErrors.value['wait-i1']?.code).toBe('idempotency_key_conflict')
    expect(task.waits.value[0]?.status).toBe('open')
    expect(task.submissions.value['wait-i1']).toEqual(validationReceipt)
    expect(task.runId.value).toBe('run-1')

    const waitDetails = { missing: ['deviceId'], errors: [{ path: 'deviceId', message: '必须为字符串', keyword: 'type' }] }
    mock.submitForm.mockRejectedValueOnce(
      new LodestarError('invalid_wait_input', '补参校验失败', {
        status: 400,
        details: { error: 'invalid_wait_input', details: waitDetails },
      })
    )
    expect(await task.submitForm('wait-i1', { deviceId: 42 })).toBeUndefined()
    expect(task.error.value).toEqual({ code: 'invalid_wait_input', message: '补参校验失败', details: waitDetails })
    expect(task.waitErrors.value['wait-i1']).toEqual({ code: 'invalid_wait_input', message: '补参校验失败', details: waitDetails })
    expect(task.waits.value[0]?.status).toBe('open')
  })

  it('does not swallow a 409 run_finished decision conflict or switch the active run', async () => {
    const wait = approvalWait({ id: 'wait-a1', operationId: 'op-a1' })
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'waiting', waitingCount: 1 }), waits: [wait] }))
    mock.decideApproval.mockRejectedValueOnce(new LodestarError('run_finished', 'run already finished', { status: 409 }))
    mock.getRun.mockResolvedValue(runView({ status: 'completed', endedAt: T1, waitingCount: 0, lastEventSeq: 2 }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    const result = await task.decideApproval('wait-a1', 'approve')
    await flushPromises()
    expect(result).toBeUndefined()
    expect(task.error.value).toMatchObject({ code: 'run_finished' })
    expect(task.waitErrors.value['wait-a1']?.code).toBe('run_finished')
    expect(task.decisions.value).toEqual({})
    expect(task.waits.value[0]?.status).toBe('open')
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('completed')
    expect(mock.decideApproval).toHaveBeenCalledWith('run-1', 'wait-a1', { decision: 'approve' })
  })

  it('stop only requests cancellation and never fabricates a local terminal state', async () => {
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    task.stop()
    await flushPromises()
    expect(mock.cancelRun).toHaveBeenCalledWith('run-1')
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(task.cancelling.value).toBe(true)
    expect(task.isTerminal.value).toBe(false)
  })
})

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
    expect(task.error.value).toEqual({ code: 'INVALID_ARGUMENT', message: 'conversationId must not be blank' })
    expect(task.runId.value).toBe('run-1')
  })
})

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

  it('resets a retried messageId to only the new attempt while keeping missing-attempt chunks compatible and messageIds isolated', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '旧尝试甲', attemptId: 'attempt-A' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '旧尝试乙', attemptId: 'attempt-A' })
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-retry', runId: 'run-1', text: '旧尝试甲旧尝试乙', attemptId: 'attempt-A' }])

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '重试成功-', attemptId: 'attempt-B' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-retry', text: '完整答复', attemptId: 'attempt-B' })
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-retry', runId: 'run-1', text: '重试成功-完整答复', attemptId: 'attempt-B' }])
    expect(task.messages.value).toEqual([])

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-legacy', text: '片段一' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-legacy', text: '片段二' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-other', text: '互不串流', attemptId: 'attempt-X' })
    expect(task.streamingMessages.value).toEqual([
      { messageId: 'msg-retry', runId: 'run-1', text: '重试成功-完整答复', attemptId: 'attempt-B' },
      { messageId: 'msg-legacy', runId: 'run-1', text: '片段一片段二' },
      { messageId: 'msg-other', runId: 'run-1', text: '互不串流', attemptId: 'attempt-X' },
    ])
  })

  it('drops every incomplete streaming bubble for the run when run.finished reports failure', async () => {
    const failure = { code: 'INTERNAL' as const, message: 'model failed', retryable: false }
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'failed', endedAt: T1, failure, waitingCount: 0, lastEventSeq: 1 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-failed-a', text: '失败前半截', attemptId: 'attempt-A' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-failed-b', text: '另一个未完成草稿', attemptId: 'attempt-B' })
    expect(task.streamingMessages.value).toHaveLength(2)

    stream.emit(runEvent(1, 'run.finished', { status: 'failed', failure }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
    expect(task.status.value).toBe('failed')
    expect(task.terminalStatus.value).toBe('failed')

    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
    expect(task.failure.value).toEqual(failure)
  })

  it('drops incomplete streaming bubbles when run.finished reports cancellation', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'cancelled', endedAt: T1, cancelRequestedAt: T1, waitingCount: 0, lastEventSeq: 1 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-cancel-a', text: '取消前半截', attemptId: 'attempt-A' })
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-cancel-b', text: '取消前另一条', attemptId: 'attempt-B' })
    expect(task.streamingMessages.value).toHaveLength(2)

    stream.emit(runEvent(1, 'run.finished', { status: 'cancelled', cancelRequestedAt: T1 }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
    expect(task.status.value).toBe('cancelled')
    expect(task.cancelling.value).toBe(false)

    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value).toEqual([])
  })

  it('clears only the finished run streaming bubbles and leaves another run unaffected', async () => {
    const failure = { code: 'INTERNAL' as const, message: 'model failed', retryable: false }
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot
      .mockResolvedValueOnce(runSnapshot({ run: runView({ id: 'run-1', conversationId: 'conv-shared', status: 'running', waitingCount: 0 }) }))
      .mockResolvedValueOnce(runSnapshot({ run: runView({ id: 'run-2', conversationId: 'conv-shared', status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(
      runView({ id: 'run-2', conversationId: 'conv-shared', status: 'failed', endedAt: T1, failure, waitingCount: 0, lastEventSeq: 1 })
    )
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)

    await task.attachRun('run-1')
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' })
    await task.attachRun('run-2')
    expect(mock.subscribeEvents).toHaveBeenCalledTimes(2)
    stream.delta({ v: 2, type: 'message.delta', runId: 'run-2', messageId: 'msg-run-2', text: '当前 run 的草稿', attemptId: 'attempt-B' })
    expect(task.streamingMessages.value).toEqual([
      { messageId: 'msg-run-1', runId: 'run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' },
      { messageId: 'msg-run-2', runId: 'run-2', text: '当前 run 的草稿', attemptId: 'attempt-B' },
    ])

    stream.emit(runEvent(1, 'run.finished', { status: 'failed', failure }, { runId: 'run-2' }))
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-run-1', runId: 'run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' }])

    await flushPromises()
    await flushPromises()
    expect(mock.getRun).toHaveBeenCalledWith('run-2')
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-run-1', runId: 'run-1', text: '另一个 run 的草稿', attemptId: 'attempt-A' }])
    expect(task.messages.value).toEqual([])
  })

  it('clears the matching transient bubble through the normal successful message.completed path', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-success', text: '成功前草稿', attemptId: 'attempt-A' })
    expect(task.streamingMessages.value).toHaveLength(1)

    stream.emit(runEvent(1, 'message.completed', { entryId: 'entry_success', messageId: 'msg-success', text: '最终完整答复' }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-success')).toEqual([
      expect.objectContaining({ id: 'entry_success', role: 'assistant', text: '最终完整答复' }),
    ])

    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-success')).toHaveLength(1)
    expect(task.messages.value.some((message) => message.text.includes('成功前草稿'))).toBe(false)
  })

  it('drops stale incomplete bubbles on a completed run.finished without disturbing the settled answer', async () => {
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'completed', endedAt: T1, waitingCount: 0, lastEventSeq: 2 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-failed-attempt', text: '旧失败尝试草稿', attemptId: 'attempt-A' })
    stream.emit(runEvent(1, 'message.completed', { entryId: 'entry_ok', messageId: 'msg-ok', text: '最终答复' }))
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([{ messageId: 'msg-failed-attempt', runId: 'run-1', text: '旧失败尝试草稿', attemptId: 'attempt-A' }])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-ok')).toHaveLength(1)

    stream.emit(runEvent(2, 'run.finished', { status: 'completed', answer: '最终答复' }))
    expect(task.streamingMessages.value).toEqual([])
    expect(task.status.value).toBe('completed')
    await flushPromises()
    await flushPromises()
    expect(task.streamingMessages.value).toEqual([])
    expect(task.messages.value.filter((message) => message.messageId === 'msg-ok')).toEqual([
      expect.objectContaining({ id: 'entry_ok', role: 'assistant', text: '最终答复' }),
    ])
    expect(task.messages.value.some((message) => message.text.includes('旧失败尝试草稿'))).toBe(false)
  })

  it('drops an early transient bubble when the late N5 snapshot is already terminal', async () => {
    const mock = makeClient()
    const snapshot = deferred<RunSnapshot>()
    let options: SubscribeEventsOptions | undefined
    const cursor: EventStreamCursor = { cursor: 0, alignTo() {} }
    mock.subscribeEvents.mockImplementation(async (_runId, subscribeOptions) => {
      options = subscribeOptions
      subscribeOptions.onCursorReady?.(cursor)
    })
    mock.getSnapshot.mockReturnValue(snapshot.promise)
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    const task = useLodestarTaskRun(mock.client)
    const attaching = task.attachRun('run-1')
    await flushPromises()

    options?.onDelta?.({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-early', text: '快照前的半截', attemptId: 'attempt-A' })
    // staging 阶段只缓冲，快照未提交前公开气泡必须保持为空。
    expect(task.streamingMessages.value).toHaveLength(0)

    snapshot.resolve(runSnapshot({ run: runView({ status: 'failed', endedAt: T1, waitingCount: 0, lastEventSeq: 3 }), lastEventSeq: 3 }))
    await attaching
    await flushPromises()

    expect(task.streamingMessages.value).toEqual([])
    expect(task.status.value).toBe('failed')
    expect(task.messages.value).toEqual([])
  })

  it('drops transient bubbles when authoritative N4 reports a terminal run after a cancel conflict', async () => {
    const failure = { code: 'INTERNAL' as const, message: 'model failed', retryable: false }
    const mock = makeClient()
    const stream = controlStream(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) }))
    mock.getRun.mockResolvedValue(runView({ status: 'failed', endedAt: T1, failure, waitingCount: 0, lastEventSeq: 2 }))
    mock.listConversationItems.mockResolvedValue(entriesPage([]))
    mock.cancelRun.mockRejectedValueOnce(new LodestarError('run_finished', 'run already finished', { status: 409 }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    stream.delta({ v: 2, type: 'message.delta', runId: 'run-1', messageId: 'msg-n4', text: 'N4 校正前的半截', attemptId: 'attempt-A' })
    expect(task.streamingMessages.value).toHaveLength(1)

    await task.cancel()
    expect(task.error.value).toMatchObject({ code: 'run_finished' })
    await flushPromises()
    await flushPromises()

    expect(mock.getRun).toHaveBeenCalledWith('run-1')
    expect(task.streamingMessages.value).toEqual([])
    expect(task.status.value).toBe('failed')
    expect(task.messages.value).toEqual([])
  })
})
