import { describe, expect, it } from 'vitest'

import { useLodestarTaskRun } from '../../src/index.js'
import { deferred } from '../support/unit/task-harness.js'
import { makeClient, runSnapshot, runView } from '../support/unit/support.js'

const runId = 'run-1'
const snapshot = runSnapshot({ run: runView({ status: 'running', waitingCount: 0 }) })
const frame = (id: number, text: string) => ({
  v: 2 as const,
  type: 'message.delta' as const,
  runId,
  messageId: `entry_00000000-0000-4000-8000-00000000000${id}`,
  attemptId: `attempt_${runId}_${id}`,
  text,
})

describe('governed model preview', () => {
  it('drops visible draft on reconnect and accepts new preview without its old prefix', async () => {
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(snapshot)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun(runId)
    const options = mock.subscribeEvents.mock.calls[0]![1]
    options.onDelta?.(frame(1, 'old preview'))
    expect(task.streamingMessages.value.map(({ text }) => text)).toEqual(['old preview'])

    options.onStreamReset?.()
    expect(task.streamingMessages.value).toEqual([])
    options.onDelta?.(frame(1, 'new preview'))
    expect(task.streamingMessages.value.map(({ text }) => text)).toEqual(['new preview'])
  })

  it('drops draft staged before reset while waiting for the authoritative snapshot', async () => {
    const mock = makeClient()
    const pending = deferred<typeof snapshot>()
    mock.getSnapshot.mockReturnValue(pending.promise)
    const task = useLodestarTaskRun(mock.client)
    const attached = task.attachRun(runId)
    const options = mock.subscribeEvents.mock.calls[0]![1]
    options.onDelta?.(frame(1, 'staged preview'))
    options.onStreamReset?.()
    pending.resolve(snapshot)
    await attached
    expect(task.streamingMessages.value).toEqual([])
  })

  it('retires the old message when the new governed attempt has a distinct message id', async () => {
    const mock = makeClient()
    mock.getSnapshot.mockResolvedValue(snapshot)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun(runId)
    const options = mock.subscribeEvents.mock.calls[0]![1]
    options.onDelta?.(frame(1, 'old preview'))
    options.onDelta?.(frame(2, 'new preview'))
    options.onDelta?.(frame(1, 'late preview'))
    expect(task.streamingMessages.value.map(({ text }) => text)).toEqual(['new preview'])
  })
})
