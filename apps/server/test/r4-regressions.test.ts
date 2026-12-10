import type { Item, SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { RunHub, type RunTask } from '../src/run/index.js'
import { MemoryRunStore, StoreBusyError, type ItemDraft, type RunRecord } from '../src/store/index.js'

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

    const rows: readonly Item[] = (await store.items('conv-1')).filter((item) => item.type === 'message')
    // 兜底确实跑了：终态最终是 Failed（第一次 finalize 撞锁）。
    expect((await store.get('run-1'))?.status).toBe('Failed')
    expect(store.finalizeCalls).toBe(2)
    expect(rows).toHaveLength(2)
    expect(rows[0]?.payload).toEqual({ content: '问一句' })
    expect(rows[1]?.payload).toEqual({ content: '答完了' })
  })
})

/**
 * N6 · 终态已提交之后，`run.end` 必须随回放出去。
 *
 * 反向窗口：`finalize` 已经落库（`isTerminal(run.status)` 为真）、`releaseTerminalEvent` 还没跑。
 * 此刻压着 `run.end` 等于让订阅者收不到终止帧——客户端只能落到「事件流在 run.end 前结束」，
 * 靠 reconcile 自愈，面板上白掉一次。F1 的顺序保证「终态提交之前消息已写」，
 * 所以这个窗口里 `run.end` 已经可以放出去。
 */
describe('N6: after the terminal state is committed the replay still carries run.end', () => {
  it('a subscribe that lands between finalize and release gets done:true with run.end in the replay', async () => {
    class HoldFinalizeStore extends MemoryRunStore {
      readonly finalizeDone: Promise<void>
      #markFinalizeDone: () => void = () => {}
      #release: () => void = () => {}
      readonly #gate: Promise<void>

      constructor() {
        super()
        this.finalizeDone = new Promise<void>((resolve) => {
          this.#markFinalizeDone = resolve
        })
        this.#gate = new Promise<void>((resolve) => {
          this.#release = resolve
        })
      }

      releaseFinalize(): void {
        this.#release()
      }

      override async finalize(...args: Parameters<MemoryRunStore['finalize']>) {
        const result = await super.finalize(...args)
        this.#markFinalizeDone()
        await this.#gate
        return result
      }
    }

    const store = new HoldFinalizeStore()
    await openConversation(store)
    const hub = new RunHub({ store })

    const task: RunTask = async (_input, emit) => {
      emit(event('run.start', { conversationId: 'conv-1', actor: identity }))
      emit(event('message.delta', { text: '答完了' }))
      emit(event('run.end', { status: 'completed' }))
    }

    await hub.start('run-1', '问一句', identity, task, { conversationId: 'conv-1' })
    // finalize 已返回（库里的终态已提交），release 还挂在我们手上。
    await store.finalizeDone
    expect((await store.get('run-1'))?.status).toBe('Completed')

    const late = await hub.subscribe('run-1', 'u1')
    expect(late?.done).toBe(true)
    const replayed = (late?.replay ?? []).map((envelope) => envelope.type)
    expect(replayed).toContain('run.end')

    store.releaseFinalize()
    await hub.shutdown(2000)
    expect((await store.items('conv-1')).filter((item) => item.type === 'message')).toHaveLength(2)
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

      override async appendItemDraft(draft: ItemDraft): Promise<Item> {
        // 只挂住助手那一条：用户那一问在 `start` 里就写了，窗口指的正是「答复还没落库」。
        if (draft.type === 'message' && draft.role === 'assistant') {
          this.#markAppendStarted()
          await this.#gate
        }
        return super.appendItemDraft(draft)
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
    expect((await store.items('conv-1')).filter((item) => item.type === 'message')).toHaveLength(2)
  })
})
