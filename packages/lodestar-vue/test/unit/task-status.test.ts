import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { useLodestarTaskRun, type RunStatus, type RunTerminalStatus } from '../../src/index.js'

import { T1, approvalWait, operationView, runEvent, runSnapshot, runView, makeClient } from '../support/unit/support.js'

import { controlStream } from '../support/unit/stream.js'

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
