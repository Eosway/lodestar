import type { SseEnvelope } from '@eosway/lodestar-spec'

export type RunTask = (input: string, emit: (envelope: SseEnvelope) => void) => Promise<void>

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
  done: boolean
}

export interface RunSubscription {
  readonly replay: readonly SseEnvelope[]
  readonly done: boolean
  unsubscribe(): void
}

/**
 * 内存 run 仓：保存已发出的事件，供后连接的客户端补发。
 *
 * 暂不落库；崩溃即丢。等任务系统落地后替换。
 */
export class RunHub {
  readonly #runs = new Map<string, RunState>()

  has(runId: string): boolean {
    return this.#runs.has(runId)
  }

  start(runId: string, input: string, owner: RunOwner, task: RunTask): boolean {
    if (this.#runs.has(runId)) return false

    const state: RunState = {
      id: runId,
      owner,
      events: [],
      listeners: new Set(),
      endListeners: new Set(),
      done: false,
    }
    this.#runs.set(runId, state)

    void this.#run(state, input, task)
    return true
  }

  subscribe(runId: string, viewerId: string, onEvent: (event: SseEnvelope) => void, onEnd: () => void): RunSubscription | undefined {
    const state = this.#runs.get(runId)
    if (!state || state.owner.id !== viewerId) return undefined

    const replay = [...state.events]

    if (state.done) {
      queueMicrotask(onEnd)
      return { replay, done: true, unsubscribe: () => {} }
    }

    state.listeners.add(onEvent)
    state.endListeners.add(onEnd)

    return {
      replay,
      done: false,
      unsubscribe: () => {
        state.listeners.delete(onEvent)
        state.endListeners.delete(onEnd)
      },
    }
  }

  async #run(state: RunState, input: string, task: RunTask): Promise<void> {
    const emit = (envelope: SseEnvelope) => {
      state.events.push(envelope)
      for (const listener of state.listeners) listener(envelope)
    }

    try {
      await task(input, emit)
    } catch (error) {
      emit({
        v: 1,
        seq: state.events.length + 1,
        runId: state.id,
        type: 'error',
        at: new Date().toISOString(),
        payload: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error), retryable: false },
      })
    } finally {
      state.done = true
      for (const listener of state.endListeners) listener()
      state.listeners.clear()
      state.endListeners.clear()
    }
  }
}
