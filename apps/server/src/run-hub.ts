import { isTerminal, type ErrorCode, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'

import { assertRunTransition } from './run-state.js'
import type { RunEventRecord, RunStore } from './store/index.js'

export type RunTask = (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal) => Promise<void>

export interface RunStartOptions {
  /** 墙钟上限；缺省或非正数表示不限制。 */
  readonly timeoutMs?: number
  /** 提交层幂等键；同 owner 下唯一。 */
  readonly idempotencyKey?: string
}

export type CancelOutcome = 'accepted' | 'not_found' | 'finished'

export interface RunOwner {
  readonly id: string
  readonly name?: string
}

interface RunState {
  readonly id: string
  readonly owner: RunOwner
  readonly events: SseEnvelope[]
  readonly listeners: Set<(event: SseEnvelope) => void>
  readonly endListeners: Set<() => void>
  readonly controller: AbortController
  status: TaskStatus
  stopReason?: 'cancelled' | 'timeout'
  eventWrites: Promise<void>
  writeError?: unknown
  finished: Promise<void>
  done: boolean
}

export interface RunSubscription {
  readonly replay: readonly SseEnvelope[]
  readonly done: boolean
  attach(onEvent: (event: SseEnvelope) => void, onEnd: () => void): void
  unsubscribe(): void
}

export interface RunHubOptions {
  readonly store: RunStore
}

function toEnvelope(record: RunEventRecord): SseEnvelope {
  return {
    v: 1,
    seq: record.seq,
    runId: record.runId,
    type: record.type,
    at: record.at,
    payload: record.payload,
  }
}

/** 内存订阅 + 持久化 run 记录。 */
export class RunHub {
  readonly #runs = new Map<string, RunState>()
  readonly #store: RunStore

  constructor(options: RunHubOptions) {
    this.#store = options.store
  }

  get store(): RunStore {
    return this.#store
  }

  has(runId: string): boolean {
    return this.#runs.has(runId)
  }

  /** 当前内存中的任务状态；run 不在本进程时返回 undefined。 */
  status(runId: string): TaskStatus | undefined {
    return this.#runs.get(runId)?.status
  }

  async start(runId: string, input: string, owner: RunOwner, task: RunTask, options: RunStartOptions = {}): Promise<boolean> {
    if (this.#runs.has(runId)) return false

    await this.#store.create({
      id: runId,
      taskId: runId,
      ownerId: owner.id,
      ownerName: owner.name,
      status: 'Created',
      input,
      createdAt: new Date().toISOString(),
      idempotencyKey: options.idempotencyKey,
    })

    const state: RunState = {
      id: runId,
      owner,
      controller: new AbortController(),
      status: 'Created',
      events: [],
      listeners: new Set(),
      endListeners: new Set(),
      eventWrites: Promise.resolve(),
      finished: Promise.resolve(),
      done: false,
    }
    this.#runs.set(runId, state)

    state.finished = this.#run(state, input, task, options)
    void state.finished.catch(() => {})
    return true
  }

  async subscribe(runId: string, viewerId: string, afterSeq = 0): Promise<RunSubscription | undefined> {
    const run = await this.#store.get(runId)
    if (!run || run.ownerId !== viewerId) return undefined

    const state = this.#runs.get(runId)
    const replay = state ? state.events.filter((event) => event.seq > afterSeq) : (await this.#store.events(runId, afterSeq)).map(toEnvelope)

    if (!state || state.done || isTerminal(run.status)) {
      return { replay, done: true, attach: () => {}, unsubscribe: () => {} }
    }

    let attached = false
    let onEventRef: ((event: SseEnvelope) => void) | undefined
    let onEndRef: (() => void) | undefined

    return {
      replay,
      done: false,
      attach(onEvent, onEnd) {
        if (attached) return
        attached = true
        onEventRef = onEvent
        onEndRef = onEnd
        state.listeners.add(onEvent)
        state.endListeners.add(onEnd)

        const lastSeq = replay.at(-1)?.seq ?? afterSeq
        for (const event of state.events) {
          if (event.seq > lastSeq) onEvent(event)
        }
        if (state.done) onEnd()
      },
      unsubscribe() {
        if (onEventRef) state.listeners.delete(onEventRef)
        if (onEndRef) state.endListeners.delete(onEndRef)
      },
    }
  }

  /** 启动时对账：本进程无法恢复的非终态 run 收敛为 Failed。 */
  async reconcile(): Promise<void> {
    const runs = await this.#store.list({ limit: 200 })
    for (const run of runs) {
      if (!isTerminal(run.status)) {
        await this.#store.updateStatus(run.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })
      }
    }
  }

  /** 等待活跃 run 结束；超时后交由调用方决定是否强制退出。 */
  async shutdown(timeoutMs = 5000): Promise<void> {
    const active = [...this.#runs.values()].map((state) => state.finished)
    if (active.length === 0) return
    await Promise.race([Promise.allSettled(active).then(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
  }

  async #transition(runId: string, to: TaskStatus, patch: Parameters<RunStore['updateStatus']>[2] = {}): Promise<void> {
    const run = await this.#store.get(runId)
    if (!run) throw new Error(`run 不存在：${runId}`)
    assertRunTransition(run.status, to)
    await this.#store.updateStatus(runId, to, patch)

    const state = this.#runs.get(runId)
    if (state !== undefined) state.status = to
  }

  /** 失败终态优先采用最后一次工具调用的错误码，取不到再退回 INTERNAL。 */
  async #failureCode(runId: string): Promise<ErrorCode> {
    try {
      const invocations = await this.#store.toolInvocations(runId)
      for (let index = invocations.length - 1; index >= 0; index -= 1) {
        const invocation = invocations[index]
        if (!invocation.ok && invocation.code) return invocation.code
      }
    } catch {
      // 读不到调用记录时退回 INTERNAL
    }
    return 'INTERNAL'
  }

  /** 请求取消；只对仍在执行的 run 生效。 */
  async cancel(runId: string, viewerId: string): Promise<CancelOutcome> {
    const run = await this.#store.get(runId)
    if (!run || run.ownerId !== viewerId) return 'not_found'

    const state = this.#runs.get(runId)
    if (!state || state.done || isTerminal(run.status)) return 'finished'

    if (state.stopReason === undefined) {
      state.stopReason = 'cancelled'
      state.controller.abort('cancelled')
    }
    return 'accepted'
  }

  async #run(state: RunState, input: string, task: RunTask, options: RunStartOptions): Promise<void> {
    let failed = false

    const emit = (envelope: SseEnvelope): void => {
      state.events.push(envelope)
      state.eventWrites = state.eventWrites.then(async () => {
        try {
          await this.#store.appendEvent({
            runId: envelope.runId,
            seq: envelope.seq,
            type: envelope.type,
            at: envelope.at,
            payload: envelope.payload,
          })
        } catch (error) {
          state.writeError = error
        }
      })

      if (envelope.type === 'run.end') {
        const status = (envelope.payload as { status?: unknown } | undefined)?.status
        if (status === 'failed') failed = true
      }

      for (const listener of [...state.listeners]) {
        try {
          listener(envelope)
        } catch {
          state.listeners.delete(listener)
        }
      }
    }

    const timeoutMs = options.timeoutMs ?? 0
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            state.stopReason ??= 'timeout'
            state.controller.abort('timeout')
          }, timeoutMs)
        : undefined

    try {
      await this.#transition(state.id, 'Planning')
      await this.#transition(state.id, 'Running', { startedAt: new Date().toISOString() })
      await task(input, emit, state.controller.signal)
    } catch (error) {
      failed = true
      emit({
        v: 1,
        seq: state.events.length + 1,
        runId: state.id,
        type: 'error',
        at: new Date().toISOString(),
        payload: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error), retryable: false },
      })
      emit({ v: 1, seq: state.events.length + 1, runId: state.id, type: 'run.end', at: new Date().toISOString(), payload: { status: 'failed' } })
    } finally {
      if (timer !== undefined) clearTimeout(timer)

      try {
        await state.eventWrites
        if (state.writeError) failed = true

        try {
          if (state.stopReason === 'cancelled') {
            await this.#transition(state.id, 'Cancelled', { endedAt: new Date().toISOString() })
          } else if (state.stopReason === 'timeout') {
            await this.#transition(state.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'TIMEOUT' })
          } else if (failed) {
            await this.#transition(state.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: await this.#failureCode(state.id) })
          } else {
            await this.#transition(state.id, 'Verifying')
            await this.#transition(state.id, 'Completed', { endedAt: new Date().toISOString() })
          }
        } catch {
          // 状态迁移失败也要结束订阅；具体错误由持久化状态与调用方处理。
        }
      } finally {
        state.done = true
        for (const listener of [...state.endListeners]) {
          try {
            listener()
          } catch {
            // 单个连接异常不能阻断其他订阅者。
          }
        }
        state.listeners.clear()
        state.endListeners.clear()
        this.#runs.delete(state.id)
      }
    }
  }
}
