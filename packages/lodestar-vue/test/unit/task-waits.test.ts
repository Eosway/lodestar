import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { LodestarError, useLodestarTaskRun } from '../../src/index.js'

import {
  T1,
  approvalWait,
  cancelReceipt,
  decisionFor,
  inputWait,
  operationView,
  runEvent,
  runSnapshot,
  runView,
  submissionFor,
  makeClient,
} from '../support/unit/support.js'

import { controlStream } from '../support/unit/stream.js'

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
    expect(task.run.value).toEqual(runBefore)
    expect(task.status.value).toBe('waiting')
    expect(task.waits.value.find((wait) => wait.id === 'wait-a1')?.status).toBe('approved')
    expect(task.waits.value.find((wait) => wait.id === 'wait-a2')?.status).toBe('open')

    const rejected = await task.decideApproval('wait-a2', 'reject')
    expect(rejected).toEqual(decisionFor(a2, 'reject'))
    expect(rejected).not.toHaveProperty('runId')
    expect(rejected).not.toHaveProperty('resumedRunId')
    expect(task.runId.value).toBe('run-1')
    expect(task.run.value).toEqual(runBefore)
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
    expect(task.run.value).toEqual(runBefore)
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
