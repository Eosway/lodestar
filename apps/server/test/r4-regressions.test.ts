import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { RunHub, type RunTask } from '../src/run/index.js'
import { MemoryRunStore, StoreBusyError, type ConversationMessageRecord, type RunRecord } from '../src/store/index.js'

const AT = new Date().toISOString()
const identity = { id: 'u1', name: 'alice' }

function event(type: SseEnvelope['type'], payload: unknown): SseEnvelope {
  return { v: 1, runId: 'run-1', type, at: AT, payload } as SseEnvelope
}

async function openConversation(store: MemoryRunStore, id = 'conv-1'): Promise<void> {
  await store.createConversation({ id, actorId: 'u1', createdAt: AT })
}

/**
 * N1 · 同一轮只写一次。
 *
 * `#finish` 抛错（`finalize` 撞锁）时 `#settle` 会走 `#recoverTerminalWrite`，那里还会为同一轮
 * 再写一次消息。没有守卫的结果是历史 4 行：真答复 + `执行出错（INTERNAL）。` 各一份，
 * 下一轮注入时读成两轮、两个互相矛盾的结论。
 */
describe('N1: a round whose terminal write had to be retried is still recorded once', () => {
  it('a finalize that trips StoreBusyError leaves exactly two messages, and the assistant line is the real answer', async () => {
    class BusyOnceStore extends MemoryRunStore {
      #tripped = false
      finalizeCalls = 0

      override async finalize(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<boolean> {
        this.finalizeCalls += 1
        if (!this.#tripped) {
          this.#tripped = true
          throw new StoreBusyError('finalize', new Error('database is locked'))
        }
        return super.finalize(runId, status, patch)
      }
    }

    const store = new BusyOnceStore()
    await openConversation(store)
    const hub = new RunHub({ store })

    const task: RunTask = async (_input, emit) => {
      emit(event('run.start', { conversationId: 'conv-1', actor: identity }))
      emit(event('message.delta', { text: '答完了' }))
      emit(event('run.end', { status: 'completed' }))
    }

    await hub.start('run-1', '问一句', identity, task, { conversationId: 'conv-1' })
    await hub.shutdown(2000)

    const rows: readonly ConversationMessageRecord[] = await store.conversationMessages('conv-1')
    // 兜底确实跑了：终态最终是 Failed（第一次 finalize 撞锁）。
    expect((await store.get('run-1'))?.status).toBe('Failed')
    expect(store.finalizeCalls).toBe(2)
    expect(rows).toHaveLength(2)
    expect(rows[0]?.content).toBe('问一句')
    expect(rows[1]?.content).toBe('答完了')
  })
})

/**
 * N2 · 首帧回放不能越过放行点。
 *
 * 窗口：`run.end` 已生成（被 `state.terminalEvent` 压住），这一轮的两条消息还没落库。
 * 此刻新连上来的订阅者（含 `Last-Event-ID` 重连）拿到的 `replay` 里不能有 `run.end`——
 * 否则它一边「已经看到终点」，一边读历史还是 0 条。
 */
describe('N2: a subscriber that arrives inside the window does not get run.end in its replay', () => {
  it('replay carries the earlier frames but holds run.end until the messages are written', async () => {
    class HoldMessagesStore extends MemoryRunStore {
      readonly appendStarted: Promise<void>
      #markAppendStarted: () => void = () => {}
      #release: () => void = () => {}
      readonly #gate: Promise<void>

      constructor() {
        super()
        this.appendStarted = new Promise<void>((resolve) => {
          this.#markAppendStarted = resolve
        })
        this.#gate = new Promise<void>((resolve) => {
          this.#release = resolve
        })
      }

      releaseAppend(): void {
        this.#release()
      }

      override async appendMessages(...args: Parameters<MemoryRunStore['appendMessages']>) {
        this.#markAppendStarted()
        await this.#gate
        return super.appendMessages(...args)
      }
    }

    const store = new HoldMessagesStore()
    await openConversation(store)
    const hub = new RunHub({ store })

    const task: RunTask = async (_input, emit) => {
      emit(event('run.start', { conversationId: 'conv-1', actor: identity }))
      emit(event('message.delta', { text: '答完了' }))
      emit(event('run.end', { status: 'completed' }))
    }

    await hub.start('run-1', '问一句', identity, task, { conversationId: 'conv-1' })
    // 等到写库这一步挂住：这一瞬间正是「run.end 已生成、消息还没落库」的窗口。
    await store.appendStarted

    const late = await hub.subscribe('run-1', 'u1')
    expect(late).toBeDefined()
    const replayed = (late?.replay ?? []).map((envelope) => envelope.type)
    expect(replayed).toContain('run.start')
    expect(replayed).not.toContain('run.end')

    const seen: SseEnvelope['type'][] = []
    late?.attach(
      (envelope) => {
        seen.push(envelope.type)
      },
      () => {}
    )

    store.releaseAppend()
    await hub.shutdown(2000)

    // 放行之后它照样收得到终点——只是晚一步，不是丢了。
    expect(seen).toContain('run.end')
    expect(await store.conversationMessages('conv-1')).toHaveLength(2)
  })
})
