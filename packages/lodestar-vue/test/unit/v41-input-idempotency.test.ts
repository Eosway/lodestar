import { describe, expect, it } from 'vitest'

import { useLodestarTaskRun } from '../../src/index.js'

import { inputWait, makeClient, runSnapshot, runView } from '../support/unit/support.js'

import { controlStreams } from '../support/unit/v41.js'

describe('v41 input idempotency and real SSE integration', () => {
  it('defaults N3 idempotencyKey to wait.operationId while preserving explicit and unknown-wait behavior', async () => {
    const mock = makeClient()
    controlStreams(mock)
    const wait = inputWait()
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'waiting', waitingCount: 1 }),
        waits: [wait],
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    await task.submitForm(wait.id, { deviceId: 42 })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', wait.id, {
      inputVersion: 1,
      values: { deviceId: 42 },
      idempotencyKey: 'op-i1',
    })

    await task.submitForm(wait.id, { deviceId: 43 }, { idempotencyKey: 'op_explicit' })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', wait.id, {
      inputVersion: 1,
      values: { deviceId: 43 },
      idempotencyKey: 'op_explicit',
    })

    await task.submitForm('wait-unknown', { deviceId: 44 }, { inputVersion: 7 })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', 'wait-unknown', {
      inputVersion: 7,
      values: { deviceId: 44 },
    })
  })
})
