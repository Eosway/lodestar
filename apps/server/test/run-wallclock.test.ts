import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { confirmationArgsDigest, confirmationExpiry, redact, signConfirmation, type ConfirmationDecision } from '@eosway/lodestar-runtime'

import { RunHub } from '../src/run/index.js'
import { MemoryRunStore } from '../src/store/index.js'

const SECRET = 'confirmation-test-secret'
const RUN_ID = 'run-1'

/** 只带确认、不带工具调用的参数：本文件测的是墙钟，不是工具执行。 */
const ARGS = { items: [{ alarmId: 'A001' }] } as Record<string, unknown>

function createHub(store: MemoryRunStore): RunHub {
  return new RunHub({
    store,
    confirmations: {
      ttlMs: 60_000,
      mint: (binding, ttlMinutes) => signConfirmation({ ...binding, exp: confirmationExpiry(Date.now(), ttlMinutes) }, SECRET),
      redactArgs: (args) => redact(args).value,
    },
  })
}

function startEvent(): SseEnvelope {
  return {
    v: 1,
    seq: 1,
    runId: RUN_ID,
    type: 'run.start',
    at: new Date().toISOString(),
    payload: { conversationId: RUN_ID, actor: { id: 'u1', name: 'alice' } },
  } as SseEnvelope
}

function requiredEvent(session: {
  readonly confirmationId: string
  readonly stepIndex: number
  readonly tool: string
  readonly riskLevel: string
  readonly argsRedacted: unknown
  readonly summary: string
  readonly expiresAt: string
}): SseEnvelope {
  return {
    v: 1,
    seq: 1,
    runId: RUN_ID,
    type: 'confirmation.required',
    at: new Date().toISOString(),
    payload: {
      confirmationId: session.confirmationId,
      stepIndex: session.stepIndex,
      tool: session.tool,
      riskLevel: session.riskLevel,
      argsRedacted: session.argsRedacted,
      summary: session.summary,
      expiresAt: session.expiresAt,
    },
  } as SseEnvelope
}

/** 等一次确认，把决定交给调用方；返回值决定任务之后做什么。 */
async function askConfirmation(hub: RunHub, emit: (event: SseEnvelope) => void): Promise<ConfirmationDecision> {
  const session = await hub.beginConfirmation({
    runId: RUN_ID,
    stepIndex: 1,
    tool: 'alarm.close',
    riskLevel: 'R2',
    args: ARGS,
    argsHash: confirmationArgsDigest(ARGS),
    actorId: 'u1',
  })
  if (session === undefined) return { kind: 'cancelled' }

  emit(requiredEvent(session))
  return session.wait
}

async function waitForConfirmation(hub: RunHub): Promise<string> {
  const deadline = Date.now() + 3000
  for (;;) {
    const event = hub.readHistory(RUN_ID)?.find((item) => item.type === 'confirmation.required')
    if (event !== undefined) return (event.payload as { confirmationId: string }).confirmationId
    if (Date.now() > deadline) throw new Error('等待超时：confirmation.required 未出现')
    await sleep(5)
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('the wall clock budget while a confirmation is pending', () => {
  it('case A: the clock pauses while waiting for a human, so passing the original deadline does not cut the run', async () => {
    const store = new MemoryRunStore()
    const hub = createHub(store)

    const task = async (_input: string, emit: (event: SseEnvelope) => void): Promise<void> => {
      emit(startEvent())
      const decision = await askConfirmation(hub, emit)
      const status = decision.kind === 'token' ? 'completed' : 'failed'
      emit({ v: 1, seq: 1, runId: RUN_ID, type: 'run.end', at: new Date().toISOString(), payload: { status } } as SseEnvelope)
    }

    await hub.start(RUN_ID, '关闭报警', { id: 'u1', name: 'alice' }, task, { timeoutMs: 300 })
    const confirmationId = await waitForConfirmation(hub)

    // 等过原截止时间（300ms）：等待期间墙钟暂停，run 不该被 abort。
    await sleep(600)
    expect((await store.get(RUN_ID))?.status).toBe('AwaitingConfirmation')
    expect((await store.events(RUN_ID)).filter((event) => event.type === 'error')).toEqual([])

    expect((await hub.decideConfirmation(RUN_ID, confirmationId, 'confirm', 'u1')).outcome).toBe('accepted')
    await hub.shutdown(3000)

    expect((await store.get(RUN_ID))?.status).toBe('Completed')
  })

  it('case B: after the wait the remaining budget resumes instead of restarting from zero', async () => {
    const store = new MemoryRunStore()
    const hub = createHub(store)
    const decisions: ConfirmationDecision[] = []
    let resumedAt = 0

    const task = async (_input: string, emit: (event: SseEnvelope) => void, signal: AbortSignal): Promise<void> => {
      emit(startEvent())
      // 先烧掉一部分预算（700ms），暂停时剩下的才是 500ms——重启整份预算会变成 1200ms。
      await sleep(700)
      decisions.push(await askConfirmation(hub, emit))
      resumedAt = Date.now()
      // 裁决之后故意不动：只有恢复的墙钟能把这条 run 收掉。
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
    }

    await hub.start(RUN_ID, '关闭报警', { id: 'u1', name: 'alice' }, task, { timeoutMs: 1200 })
    const confirmationId = await waitForConfirmation(hub)

    await sleep(1500)
    expect((await store.get(RUN_ID))?.status).toBe('AwaitingConfirmation')

    await hub.decideConfirmation(RUN_ID, confirmationId, 'confirm', 'u1')
    // 刚恢复时还没到期：剩余预算约 500ms。
    await sleep(150)
    expect((await store.get(RUN_ID))?.status).toBe('Running')

    await hub.shutdown(3000)

    // 剩余预算仍在：恢复后约 500ms 就到期；若从零重算会是 1200ms。
    expect(Date.now() - resumedAt).toBeLessThan(1000)
    expect(decisions).toHaveLength(1)
    const done = await store.get(RUN_ID)
    expect(done?.status).toBe('Failed')
    expect(done?.errorCode).toBe('TIMEOUT')
  })

  it('case C: a cancel during the wait still ends the run immediately and is not swallowed by the pause', async () => {
    const store = new MemoryRunStore()
    const hub = createHub(store)
    const decisions: ConfirmationDecision[] = []

    const task = async (_input: string, emit: (event: SseEnvelope) => void, signal: AbortSignal): Promise<void> => {
      emit(startEvent())
      const decision = await askConfirmation(hub, emit)
      decisions.push(decision)
      emit({
        v: 1,
        seq: 1,
        runId: RUN_ID,
        type: 'run.end',
        at: new Date().toISOString(),
        payload: { status: signal.aborted ? 'cancelled' : 'completed' },
      } as SseEnvelope)
    }

    await hub.start(RUN_ID, '关闭报警', { id: 'u1', name: 'alice' }, task, { timeoutMs: 300 })
    await waitForConfirmation(hub)

    expect(await hub.cancel(RUN_ID, 'u1')).toBe('accepted')
    await hub.shutdown(3000)

    expect(decisions).toEqual([{ kind: 'cancelled' }])
    const saved = await store.get(RUN_ID)
    expect(saved?.status).toBe('Cancelled')
    expect(saved?.errorCode).toBeUndefined()

    // 取消之后不许再被「恢复的墙钟」补一刀。
    await sleep(400)
    const later = await store.get(RUN_ID)
    expect(later?.status).toBe('Cancelled')
    expect((await store.events(RUN_ID)).filter((event) => event.type === 'error')).toEqual([])
  })

  it('case D: run.end is emitted once during the pause and the store holds exactly one terminal state', async () => {
    const store = new MemoryRunStore()
    const hub = createHub(store)

    const task = async (_input: string, emit: (event: SseEnvelope) => void): Promise<void> => {
      emit(startEvent())
      await askConfirmation(hub, emit)
      emit({ v: 1, seq: 1, runId: RUN_ID, type: 'run.end', at: new Date().toISOString(), payload: { status: 'completed' } } as SseEnvelope)
    }

    await hub.start(RUN_ID, '关闭报警', { id: 'u1', name: 'alice' }, task, { timeoutMs: 300 })
    const confirmationId = await waitForConfirmation(hub)
    await sleep(600)

    await hub.decideConfirmation(RUN_ID, confirmationId, 'confirm', 'u1')
    await hub.shutdown(3000)

    // 收口后既有取消路径必须认为「已经结束」，不能改写终态。
    expect(await hub.cancel(RUN_ID, 'u1')).toBe('finished')

    // 再等一段时间：若暂停/恢复给已结束的 run 重新武装了定时器，这里会多出一次 abort。
    await sleep(400)
    const events = await store.events(RUN_ID)
    expect(events.filter((event) => event.type === 'run.end')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect((await store.get(RUN_ID))?.status).toBe('Completed')
  })
})
