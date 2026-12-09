import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { loadHistory } from '../src/run/history-source.js'
import { RunHub, type RunTask } from '../src/run/index.js'
import { MemoryRunStore, StoreBusyError, type ConversationMessageRecord } from '../src/store/index.js'

const AT = new Date().toISOString()
const identity = { id: 'u1', name: 'alice' }

function startEvent(): SseEnvelope {
  return { v: 1, runId: 'run-1', type: 'run.start', at: AT, payload: { conversationId: 'conv-1', actor: identity } } as SseEnvelope
}

function delta(text: string): SseEnvelope {
  return { v: 1, runId: 'run-1', type: 'message.delta', at: AT, payload: { text } } as SseEnvelope
}

function endEvent(status: string): SseEnvelope {
  return { v: 1, runId: 'run-1', type: 'run.end', at: AT, payload: { status } } as SseEnvelope
}

function message(role: 'user' | 'assistant', content: string, runId: string | undefined): ConversationMessageRecord {
  return { role, content, runId, createdAt: AT } as ConversationMessageRecord
}

describe('A3: a turn is defined by run_id, not by adjacency', () => {
  it('skips a neighbouring pair whose two messages come from different runs', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', title: '会话', createdAt: AT, updatedAt: AT } as never)
    await store.appendMessages('conv-1', [
      message('user', '第一问', 'r1'),
      message('assistant', '别的 run 的答复', 'r2'),
      message('user', '第二问', 'r3'),
      message('assistant', '第二答', 'r3'),
    ])

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })
    expect(loaded.turns.map((turn) => turn.userText)).toEqual(['第二问'])
  })

  it('keeps the adjacency fallback only when both sides carry no run_id at all', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', title: '会话', createdAt: AT, updatedAt: AT } as never)
    await store.appendMessages('conv-1', [message('user', '老问题', undefined), message('assistant', '老答复', undefined)])

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })
    expect(loaded.turns).toHaveLength(1)
  })

  it('skips a pair where only one side carries run_id', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', title: '会话', createdAt: AT, updatedAt: AT } as never)
    await store.appendMessages('conv-1', [message('user', '半截', 'r1'), message('assistant', '半截答复', undefined)])

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })
    expect(loaded.turns).toEqual([])
  })
})

describe('F1: once run.end is visible the turn is already readable', () => {
  it('a subscriber that sees run.end can read exactly the two messages of this run', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', title: '会话', createdAt: AT, updatedAt: AT } as never)
    const hub = new RunHub({ store })

    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const task: RunTask = async (_input, emit) => {
      emit(startEvent())
      await gate
      emit(delta('答完了'))
      emit(endEvent('completed'))
    }

    await hub.start('run-1', '问一句', identity, task, { conversationId: 'conv-1' })
    const subscription = await hub.subscribe('run-1', 'u1')
    expect(subscription).toBeDefined()

    let captured: ConversationMessageRecord[] = []
    let sawEnd = false
    const observed = new Promise<void>((resolve) => {
      subscription?.attach(
        (event) => {
          if (event.type !== 'run.end') return
          sawEnd = true
          void store.conversationMessages('conv-1').then((rows) => {
            captured = [...rows]
            resolve()
          })
        },
        () => {}
      )
    })

    release()
    await observed
    await hub.shutdown(2000)

    expect(sawEnd).toBe(true)
    expect(captured).toHaveLength(2)
    expect(captured.map((row) => row.runId)).toEqual(['run-1', 'run-1'])
  })
})

describe('F6: an empty answer is written as a record sentence, not a bare conclusion shell', () => {
  it('a turn with no message.delta writes the fixed record sentence instead of an empty string', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', title: '会话', createdAt: AT, updatedAt: AT } as never)
    const hub = new RunHub({ store })
    const task: RunTask = async (_input, emit) => {
      emit(startEvent())
      emit(endEvent('completed'))
    }

    await hub.start('run-1', '只调工具', identity, task, { conversationId: 'conv-1' })
    await hub.shutdown(2000)

    const rows = await store.conversationMessages('conv-1')
    expect(rows).toHaveLength(2)
    expect(rows[1]?.content).toBe('本轮没有文字答复。')
  })
})

/**
 * 裁决落库与到期定时器抢同一张卡：到期路径的写库失败（撞锁），于是它照样结掉等待；
 * 人的驳回随后写进库。
 *
 * 库里是 `reject`，`run.end.reason` 与历史句子也必须说「用户驳回」——不然界面把一个
 * 明确的人为动作显示成「等到超时」。两条路都走真的 hub：受控时钟推进到期、store 的
 * `decideConfirmation` 一半挂起一半抛错，没有任何真实 sleep。
 */
class RacyConfirmationStore extends MemoryRunStore {
  readonly humanWriteReached: Promise<void>
  #markHumanReached: () => void = () => {}
  #releaseHuman: () => void = () => {}
  readonly #humanGate: Promise<void>

  constructor() {
    super()
    this.humanWriteReached = new Promise<void>((resolve) => {
      this.#markHumanReached = resolve
    })
    this.#humanGate = new Promise<void>((resolve) => {
      this.#releaseHuman = resolve
    })
  }

  /** 让人的裁决真正写进库。 */
  releaseHumanWrite(): void {
    this.#releaseHuman()
  }

  override async decideConfirmation(...args: Parameters<MemoryRunStore['decideConfirmation']>) {
    const [, decision] = args
    // 到期路径撞锁：`expirePending` 的 catch 会照样结掉等待（这正是那个竞态的入口）。
    if (decision === 'expired') throw new StoreBusyError('decideConfirmation', new Error('database is locked'))
    this.#markHumanReached()
    await this.#humanGate
    const result = await super.decideConfirmation(...args)
    if (result.applied) this.decisions.push(decision)
    return result
  }

  /** 真正写进库里的裁决（`pendingConfirmationById` 只回未决行，读不到已裁决的结论）。 */
  readonly decisions: string[] = []
}

describe('F4: what the human decided is what run.end says', () => {
  it('a reject that lands in the database outranks a gate that had already expired the wait', async () => {
    vi.useFakeTimers()
    const store = new RacyConfirmationStore()
    await store.createConversation({ id: 'conv-1', title: '会话', createdAt: AT, updatedAt: AT } as never)
    const hub = new RunHub({
      store,
      confirmations: { ttlMs: 60_000, redactArgs: () => ({ alarm: 'close' }), mint: () => 'token' },
    })

    const ends: Array<Record<string, unknown>> = []
    let confirmationId = ''
    let releaseGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let awaiting: () => void = () => {}
    const waiting = new Promise<void>((resolve) => {
      awaiting = resolve
    })

    const task: RunTask = async (_input, emit, signal) => {
      emit(startEvent())
      const session = await hub.beginConfirmation({
        runId: 'run-1',
        stepIndex: 0,
        tool: 'alarm.close',
        riskLevel: 'R2',
        args: { alarm: 'close' },
        argsHash: 'hash-1',
        actorId: 'u1',
      })
      if (session === undefined) throw new Error('确认没能开始等待')
      confirmationId = session.confirmationId
      awaiting()
      // 到期路径先结掉这次等待（工具结果会是 `CONFIRMATION_EXPIRED`）。
      const reply = await session.wait
      expect(reply.kind).toBe('expired')
      // 等到人的驳回已经落库。
      await gate
      emit({
        v: 1,
        runId: 'run-1',
        type: 'tool.end',
        at: AT,
        payload: { toolCallId: 't1', toolName: 'alarm.close', ok: false, code: 'CONFIRMATION_EXPIRED', reason: 'expired' },
      } as SseEnvelope)
      // 与生产同形：`run.end.reason` 取自 abort 的来由（`agent-runner` 用 `resolveTerminalOutcome`）。
      const reason = signal.reason as string | undefined
      emit({
        v: 1,
        runId: 'run-1',
        type: 'run.end',
        at: AT,
        payload: { status: 'cancelled', ...(reason === undefined ? {} : { reason }) },
      } as SseEnvelope)
    }

    await hub.start('run-1', '关掉告警', identity, task, { conversationId: 'conv-1', timeoutMs: 3_600_000 })
    const subscription = await hub.subscribe('run-1', 'u1')
    subscription?.attach(
      (event) => {
        if (event.type === 'run.end') ends.push(event.payload as Record<string, unknown>)
      },
      () => {}
    )

    await waiting
    // 人的裁决先出发：它已过了有效期检查，正卡在写库这一步。
    const human = hub.decideConfirmation('run-1', confirmationId, 'reject', 'u1')
    await store.humanWriteReached
    // 受控时钟推到有效期之后：到期路径的写库失败，但仍会结掉等待并写下 expired 来由。
    await vi.advanceTimersByTimeAsync(60_001)
    // 现在人的裁决落进库。
    store.releaseHumanWrite()
    expect((await human).outcome).toBe('accepted')
    releaseGate()

    vi.useRealTimers()
    await hub.shutdown(5000)

    // 库里是 reject，对外也得是「用户驳回」——不是「等到超时」。
    expect(store.decisions).toEqual(['reject'])
    expect((await store.get('run-1'))?.status).toBe('Cancelled')
    expect(ends).toHaveLength(1)
    expect(ends[0]?.reason).toBe('user_rejected')
    const messages = await store.conversationMessages('conv-1')
    expect(messages[1]?.content).toContain('用户驳回了确认')
  })
})
