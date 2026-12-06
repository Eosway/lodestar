import { getEventListeners } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConfirmationGate, ConfirmationRequest } from '../src/index.js'

import { awaitConfirmation } from '../src/exec/confirm-gate.js'

/**
 * 这是 `awaitConfirmation` 的第一批直测。此前它只经 `runTool` 被间接覆盖，
 * 于是「中止后根本不问 gate」「超时后迟到的答复不生效」「gate 抛非 Error」这几种行为，
 * 删掉实现也不会有用例红。
 */

const NOW = 1_700_000_000_000

type Reply = Awaited<ReturnType<typeof awaitConfirmation>>

function materials(signal: AbortSignal): ConfirmationRequest {
  return {
    runId: 'run-1',
    stepIndex: 1,
    tool: 'alarm.close',
    riskLevel: 'R2',
    args: { items: [{ alarmId: 'A001' }] },
    argsHash: 'args-hash-1',
    actorId: 'u-1',
    signal,
    expiresAt: new Date(NOW + 120_000).toISOString(),
  }
}

function gateOf(ask: (input: ConfirmationRequest) => Promise<Reply>): ConfirmationGate {
  return { request: ask }
}

const clock = (): number => NOW

afterEach(() => {
  vi.useRealTimers()
})

describe('awaitConfirmation', () => {
  it('returns the gate answer as it came and asks exactly once, with the very materials it was handed', async () => {
    const input = materials(new AbortController().signal)
    const seen: ConfirmationRequest[] = []
    const gate = gateOf((asked) => {
      seen.push(asked)
      return Promise.resolve({ kind: 'token', token: 't' })
    })

    const reply = await awaitConfirmation(gate, input, input.signal, NOW + 60_000, clock)

    expect(reply).toEqual({ kind: 'token', token: 't' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(input)
  })

  it('never asks the gate when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const input = materials(controller.signal)
    const gate = gateOf(() => {
      throw new Error('the gate must not be asked once the run is already aborted')
    })

    const reply = await awaitConfirmation(gate, input, controller.signal, NOW + 60_000, clock)

    expect(reply).toEqual({ kind: 'cancelled' })
  })

  it('settles at the deadline and a late answer does not take effect', async () => {
    vi.useFakeTimers()
    let answerLater: (reply: Reply) => void = () => {}
    const gate = gateOf(
      () =>
        new Promise<Reply>((resolve) => {
          answerLater = resolve
        })
    )
    const input = materials(new AbortController().signal)
    const replies: Reply[] = []

    const waiting = awaitConfirmation(gate, input, input.signal, NOW + 100, clock)
    void waiting.then((reply) => replies.push(reply))

    await vi.advanceTimersByTimeAsync(100)
    await expect(waiting).resolves.toEqual({ kind: 'expired' })

    answerLater({ kind: 'token', token: 'late' })
    await vi.advanceTimersByTimeAsync(0)

    expect(replies).toEqual([{ kind: 'expired' }])
  })

  it('rejects with the gate error itself when it is an Error', async () => {
    const input = materials(new AbortController().signal)
    const boom = new Error('boom')
    const gate = gateOf(() => Promise.reject(boom))

    const waiting = awaitConfirmation(gate, input, input.signal, NOW + 60_000, clock)

    await expect(waiting).rejects.toBeInstanceOf(Error)
    await expect(waiting).rejects.toThrow('boom')
    await expect(waiting).rejects.toBe(boom)
  })

  it('wraps a non-Error rejection in an Error that keeps its text', async () => {
    const input = materials(new AbortController().signal)
    const gate = gateOf(() => Promise.reject('boom'))

    const waiting = awaitConfirmation(gate, input, input.signal, NOW + 60_000, clock)

    await expect(waiting).rejects.toBeInstanceOf(Error)
    await expect(waiting).rejects.toThrow(/boom/)
  })

  it('clears the abort listener and the deadline timer once the gate answers', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const input = materials(controller.signal)
    const gate = gateOf(() => Promise.resolve({ kind: 'token', token: 't' }))

    const reply = await awaitConfirmation(gate, input, input.signal, NOW + 60_000, clock)

    expect(reply).toEqual({ kind: 'token', token: 't' })
    expect(getEventListeners(input.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears both once the deadline settles the wait', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const input = materials(controller.signal)
    const gate = gateOf(() => new Promise<Reply>(() => {}))

    const waiting = awaitConfirmation(gate, input, input.signal, NOW + 100, clock)
    await vi.advanceTimersByTimeAsync(100)

    await expect(waiting).resolves.toEqual({ kind: 'expired' })
    expect(getEventListeners(input.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves no abort listener behind when it never asked the gate at all', async () => {
    const controller = new AbortController()
    const input = materials(controller.signal)
    controller.abort()
    const gate = gateOf(() => Promise.resolve({ kind: 'token', token: 't' }))

    await awaitConfirmation(gate, input, controller.signal, NOW + 60_000, clock)

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('turns a synchronous gate failure into a rejection, not a throw', async () => {
    const input = materials(new AbortController().signal)
    const gate = gateOf(() => {
      throw new Error('gate blew up')
    })

    let waiting: Promise<Reply> | undefined
    expect(() => {
      waiting = awaitConfirmation(gate, input, input.signal, NOW + 60_000, clock)
    }).not.toThrow()
    await expect(waiting).rejects.toThrow('gate blew up')
  })
})
