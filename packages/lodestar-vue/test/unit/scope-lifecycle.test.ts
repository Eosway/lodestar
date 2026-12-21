import { flushPromises } from '@vue/test-utils'
import { effectScope } from 'vue'
import { describe, expect, it } from 'vitest'

import { useLodestarTaskRun, type RunSnapshot } from '../../src/index.js'

import { makeClient, runEvent, runSnapshot, runView } from '../support/unit/support.js'

import { controlStreams, deferred } from '../support/unit/w6.js'

describe('effect scope disposal', () => {
  it('aborts the active subscription and ignores late events when its scope is disposed', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-1', status: 'running', waitingCount: 0 }) }))
    const scope = effectScope()
    const task = scope.run(() => useLodestarTaskRun(mock.client))
    if (task === undefined) throw new Error('effect scope did not run the composable')

    await task.attachRun('run-1')
    const signal = streams.signal('run-1')
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(signal?.aborted).toBe(false)

    scope.stop()
    expect(signal?.aborted).toBe(true)

    streams.emit('run-1', runEvent(1, 'run.status', { status: 'waiting', waitingCount: 1 }))
    expect(task.runId.value).toBe('run-1')
    expect(task.status.value).toBe('running')
    expect(task.lastEventSeq.value).toBe(0)
  })

  it('aborts a staging subscription and ignores its late snapshot when the scope is disposed', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const snapshot = deferred<RunSnapshot>()
    mock.getSnapshot.mockReturnValue(snapshot.promise)
    const scope = effectScope()
    const task = scope.run(() => useLodestarTaskRun(mock.client))
    if (task === undefined) throw new Error('effect scope did not run the composable')

    const attaching = task.attachRun('run-1')
    await flushPromises()
    const signal = streams.signal('run-1')
    expect(signal?.aborted).toBe(false)
    expect(mock.getSnapshot).toHaveBeenCalledTimes(1)

    scope.stop()
    expect(signal?.aborted).toBe(true)

    snapshot.resolve(runSnapshot({ run: runView({ id: 'run-1', status: 'running', waitingCount: 0 }) }))
    await attaching
    await flushPromises()

    expect(task.runId.value).toBeUndefined()
    expect(task.status.value).toBeUndefined()
    expect(task.messages.value).toEqual([])
    expect(task.error.value).toBeUndefined()
  })

  it('aborts the active subscription on reset without cancelling the server run', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(runSnapshot({ run: runView({ id: 'run-1', status: 'running', waitingCount: 0 }) }))
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')
    const signal = streams.signal('run-1')
    expect(signal?.aborted).toBe(false)

    task.reset()

    expect(signal?.aborted).toBe(true)
    expect(mock.cancelRun).not.toHaveBeenCalled()
    expect(task.runId.value).toBeUndefined()
    expect(task.status.value).toBeUndefined()
    expect(task.messages.value).toEqual([])
  })
})
