import { isTerminal, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'

import { assertRunTransition } from './run-state.js'
import type { RunEventRecord, RunStore } from './store/index.js'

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
  eventWrites: Promise<void>
  done: boolean
}

export interface RunSubscription {
  readonly replay: readonly SseEnvelope[]
  readonly done: boolean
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

  async start(runId: string, input: string, owner: RunOwner, task: RunTask): Promise<boolean> {
    if (this.#runs.has(runId)) return false

    await this.#store.create({
      id: runId,
      ownerId: owner.id,
      ownerName: owner.name,
      status: 'Created',
      input,
      createdAt: new Date().toISOString(),
    })

    const state: RunState = {
      id: runId,
      owner,
      events: [],
      listeners: new Set(),
      endListeners: new Set(),
      eventWrites: Promise.resolve(),
      done: false,
    }
    this.#runs.set(runId, state)

    void this.#run(state, input, task)
    return true
  }

  async subscribe(
    runId: string,
    viewerId: string,
    onEvent: (event: SseEnvelope) => void,
    onEnd: () => void,
    afterSeq = 0
  ): Promise<RunSubscription | undefined> {
    const run = await this.#store.get(runId)
    if (!run || run.ownerId !== viewerId) return undefined

    const state = this.#runs.get(runId)
    const replay = state ? state.events.filter((event) => event.seq > afterSeq) : (await this.#store.events(runId, afterSeq)).map(toEnvelope)

    if (!state || state.done || isTerminal(run.status)) {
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

  async #transition(runId: string, to: TaskStatus, patch: Parameters<RunStore['updateStatus']>[2] = {}): Promise<void> {
    const run = await this.#store.get(runId)
    if (!run) throw new Error(`run 不存在：${runId}`)
    assertRunTransition(run.status, to)
    await this.#store.updateStatus(runId, to, patch)
  }

  async #run(state: RunState, input: string, task: RunTask): Promise<void> {
    let failed = false

    const emit = (envelope: SseEnvelope): void => {
      state.events.push(envelope)
      state.eventWrites = state.eventWrites.then(() =>
        this.#store.appendEvent({
          runId: envelope.runId,
          seq: envelope.seq,
          type: envelope.type,
          at: envelope.at,
          payload: envelope.payload,
        })
      )

      if (envelope.type === 'run.end') {
        const status = (envelope.payload as { status?: unknown } | undefined)?.status
        if (status === 'failed') failed = true
      }

      for (const listener of state.listeners) listener(envelope)
    }

    try {
      await this.#transition(state.id, 'Planning')
      await this.#transition(state.id, 'Running', { startedAt: new Date().toISOString() })
      await task(input, emit)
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
      try {
        await state.eventWrites
        if (failed) {
          await this.#transition(state.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })
        } else {
          await this.#transition(state.id, 'Verifying')
          await this.#transition(state.id, 'Completed', { endedAt: new Date().toISOString() })
        }
      } finally {
        state.done = true
        for (const listener of state.endListeners) listener()
        state.listeners.clear()
        state.endListeners.clear()
      }
    }
  }
}
