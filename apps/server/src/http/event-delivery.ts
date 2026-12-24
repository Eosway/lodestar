import type { TransientDeltaFrame } from '@eosway/lodestar-spec'
import type { ProofRef, RunId, TrustedScope } from '@eosway/lodestar-control'

import { MAX_SSE_DELTA_FRAME_BYTES, MAX_SSE_PENDING_BYTES, MAX_SSE_PENDING_FRAMES, serializeTransientEvent } from '../run/delta-bus.js'

export interface GovernedDeliveryPublisher {
  offer(scope: TrustedScope, runId: RunId, attemptId: string, frame: TransientDeltaFrame): boolean
  isAttemptCurrent(scope: TrustedScope, runId: RunId, attemptId: string): boolean
}

export type GovernedQueuedChannel = 'transient' | 'persisted' | 'ready' | 'heartbeat'

export interface GovernedQueuedDelivery {
  readonly data: string
  readonly bytes: number
  readonly channel: GovernedQueuedChannel
  /** Opaque descriptor retained by the route so queued frames can be re-authorized after drain. */
  readonly descriptor: unknown
  readonly attemptId?: string
  readonly seq?: number
}

export interface GovernedDeliveryOptions {
  readonly authorityTimeoutMs?: number
  readonly isAttemptCurrent?: (scope: TrustedScope, runId: RunId, attemptId: string) => boolean
  readonly observeInvalidation?: (
    input: { readonly scope: TrustedScope; readonly proofRef: ProofRef; readonly runId?: RunId },
    listener: () => void
  ) => () => void
  readonly observeRunCommits?: (input: { readonly scope: TrustedScope; readonly runId: RunId }, listener: (lastSeq?: number) => void) => () => void
  readonly heartbeatMs?: number
}

interface Channel {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly attemptId?: string
  readonly listener: (frame: TransientDeltaFrame, attemptId: string) => void
}

function keyOf(scope: TrustedScope, runId: RunId): string {
  return `${scope.subjectId}\u0000${scope.domainId}\u0000${runId}`
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function validScope(scope: TrustedScope): boolean {
  return typeof scope === 'object' && scope !== null && nonEmpty(scope.subjectId) && nonEmpty(scope.domainId)
}

const TRANSIENT_TYPES = new Set(['message.delta', 'tool.call.generated', 'ui.highlight.issued', 'ui.toast.issued'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

/** Structural validation for governed transient frames without the wire attempt-id spelling rule. */
export function isGovernedTransientFrame(value: unknown): value is TransientDeltaFrame {
  if (!isRecord(value) || value.v !== 2 || typeof value.type !== 'string' || !nonEmpty(value.runId)) return false
  switch (value.type) {
    case 'message.delta':
      return (
        onlyKeys(value, ['v', 'type', 'runId', 'messageId', 'text', 'attemptId']) &&
        nonEmpty(value.messageId) &&
        typeof value.text === 'string' &&
        (value.attemptId === undefined || nonEmpty(value.attemptId))
      )
    case 'tool.call.generated':
      return (
        onlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'messageId', 'toolCallId', 'index', 'toolName', 'title']) &&
        nonEmpty(value.attemptId) &&
        nonEmpty(value.messageId) &&
        nonEmpty(value.toolCallId) &&
        typeof value.index === 'number' &&
        Number.isSafeInteger(value.index) &&
        value.index >= 0 &&
        nonEmpty(value.toolName) &&
        (value.title === undefined || typeof value.title === 'string')
      )
    case 'ui.highlight.issued':
      return (
        onlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'operationId', 'toolCallId', 'target']) &&
        nonEmpty(value.attemptId) &&
        nonEmpty(value.operationId) &&
        (value.toolCallId === undefined || nonEmpty(value.toolCallId)) &&
        nonEmpty(value.target)
      )
    case 'ui.toast.issued':
      return (
        onlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'operationId', 'toolCallId', 'text']) &&
        nonEmpty(value.attemptId) &&
        nonEmpty(value.operationId) &&
        (value.toolCallId === undefined || nonEmpty(value.toolCallId)) &&
        typeof value.text === 'string'
      )
    default:
      return false
  }
}

/**
 * P02-20 governed SSE delivery hub. Ordinary actor-only DeltaBus instances are
 * separate objects and never connect here. Attempts are fail-closed: without an
 * injected predicate, an attempt must be explicitly marked current.
 */
export class GovernedEventDelivery implements GovernedDeliveryPublisher {
  readonly authorityTimeoutMs: number
  readonly heartbeatMs: number
  readonly #channels = new Map<string, Set<Channel>>()
  readonly #attemptOverrides = new Map<string, boolean>()
  readonly #isAttemptCurrent: ((scope: TrustedScope, runId: RunId, attemptId: string) => boolean) | undefined
  readonly #observeInvalidation: GovernedDeliveryOptions['observeInvalidation']
  readonly #observeStoreCommits: GovernedDeliveryOptions['observeRunCommits']
  readonly #commitVersions = new Map<string, number>()
  readonly #commitListeners = new Map<string, Set<() => void>>()
  readonly #commitUnsubscribers = new Map<string, () => void>()

  constructor(options: GovernedDeliveryOptions = {}) {
    this.authorityTimeoutMs = Math.min(1000, Math.max(0, Math.trunc(options.authorityTimeoutMs ?? 1000)))
    this.heartbeatMs = Math.max(1, Math.trunc(options.heartbeatMs ?? 15_000))
    this.#isAttemptCurrent = options.isAttemptCurrent
    this.#observeInvalidation = options.observeInvalidation
    this.#observeStoreCommits = options.observeRunCommits
  }

  setAttemptCurrent(scope: TrustedScope, runId: RunId, attemptId: string, current: boolean): void {
    if (!validScope(scope) || !nonEmpty(runId) || !nonEmpty(attemptId)) return
    this.#attemptOverrides.set(`${keyOf(scope, runId)}\u0000${attemptId}`, current)
  }

  isAttemptCurrent(scope: TrustedScope, runId: RunId, attemptId: string): boolean {
    if (!validScope(scope) || !nonEmpty(runId) || !nonEmpty(attemptId)) return false
    if (this.#isAttemptCurrent !== undefined) return this.#isAttemptCurrent(scope, runId, attemptId)
    return this.#attemptOverrides.get(`${keyOf(scope, runId)}\u0000${attemptId}`) === true
  }

  subscribe(scope: TrustedScope, runId: RunId, listener: (frame: TransientDeltaFrame, attemptId: string) => void, attemptId?: string): () => void {
    if (!validScope(scope) || !nonEmpty(runId) || typeof listener !== 'function') return () => {}
    const key = keyOf(scope, runId)
    const channel: Channel = { scope, runId, ...(attemptId === undefined ? {} : { attemptId }), listener }
    let set = this.#channels.get(key)
    if (set === undefined) {
      set = new Set()
      this.#channels.set(key, set)
    }
    set.add(channel)
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.#channels.get(key)
      if (current === undefined) return
      current.delete(channel)
      if (current.size === 0) this.#channels.delete(key)
    }
  }

  offer(scope: TrustedScope, runId: RunId, attemptId: string, frame: TransientDeltaFrame): boolean {
    if (!validScope(scope) || !nonEmpty(runId) || !nonEmpty(attemptId)) return false
    if (!this.isAttemptCurrent(scope, runId, attemptId)) return false
    if (!isGovernedTransientFrame(frame)) return false
    if (!TRANSIENT_TYPES.has(frame.type)) return false
    if (frame.runId !== runId) return false
    const envelopeAttempt = (frame as { readonly attemptId?: unknown }).attemptId
    if (envelopeAttempt !== undefined && envelopeAttempt !== attemptId) return false
    const set = this.#channels.get(keyOf(scope, runId))
    if (set === undefined || set.size === 0) return false
    let delivered = false
    for (const channel of [...set]) {
      if (channel.attemptId !== undefined && channel.attemptId !== attemptId) continue
      try {
        channel.listener(frame, attemptId)
        delivered = true
      } catch {
        // A failing channel must not prevent other scoped subscribers or break the publisher.
      }
    }
    return delivered
  }

  observeInvalidation(input: { readonly scope: TrustedScope; readonly proofRef: ProofRef; readonly runId?: RunId }, listener: () => void): () => void {
    if (this.#observeInvalidation === undefined) return () => {}
    return this.#observeInvalidation(input, listener)
  }

  /**
   * Register a commit-version observer for a bound Run. Store notifications only
   * bump a local version/wake listeners; they never read or write frames.
   */
  observeRunCommits(input: { readonly scope: TrustedScope; readonly runId: RunId }, listener: () => void): () => void {
    if (typeof input !== 'object' || input === null || !validScope(input.scope) || !nonEmpty(input.runId) || typeof listener !== 'function') {
      throw new Error('invalid run commit observer')
    }
    const key = keyOf(input.scope, input.runId)
    let listeners = this.#commitListeners.get(key)
    if (listeners === undefined) listeners = new Set()
    listeners.add(listener)
    this.#commitListeners.set(key, listeners)
    if (!this.#commitUnsubscribers.has(key) && this.#observeStoreCommits !== undefined) {
      let unsubscribe: (() => void) | undefined
      try {
        unsubscribe = this.#observeStoreCommits({ scope: input.scope, runId: input.runId }, (lastSeq?: number) => {
          const previous = this.#commitVersions.get(key) ?? 0
          const next = typeof lastSeq === 'number' && Number.isFinite(lastSeq) && lastSeq > previous ? lastSeq : previous + 1
          this.#commitVersions.set(key, next)
          for (const current of [...(this.#commitListeners.get(key) ?? [])]) {
            try {
              current()
            } catch {
              // A listener cannot break other observers.
            }
          }
        })
      } catch (error) {
        listeners.delete(listener)
        if (listeners.size === 0) this.#commitListeners.delete(key)
        throw error
      }
      if (typeof unsubscribe !== 'function') {
        listeners.delete(listener)
        if (listeners.size === 0) this.#commitListeners.delete(key)
        throw new Error('run commit subscription failed')
      }
      this.#commitUnsubscribers.set(key, unsubscribe)
    }
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.#commitListeners.get(key)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) {
        this.#commitListeners.delete(key)
        const unsubscribe = this.#commitUnsubscribers.get(key)
        this.#commitUnsubscribers.delete(key)
        unsubscribe?.()
      }
    }
  }

  subscribeRunCommits(input: { readonly scope: TrustedScope; readonly runId: RunId }, listener: () => void): () => void {
    return this.observeRunCommits(input, listener)
  }

  commitVersion(scope: TrustedScope, runId: RunId): number {
    if (!validScope(scope) || !nonEmpty(runId)) return 0
    return this.#commitVersions.get(keyOf(scope, runId)) ?? 0
  }

  clear(): void {
    this.#channels.clear()
    for (const unsubscribe of [...this.#commitUnsubscribers.values()]) {
      try {
        unsubscribe()
      } catch {
        // cleanup failure is ignored
      }
    }
    this.#commitUnsubscribers.clear()
    this.#commitListeners.clear()
    this.#commitVersions.clear()
  }
}

export interface GovernedStreamReservation {
  commit(item: TransientDeltaFrame | GovernedQueuedDelivery, bytes?: number): void
  cancel(): void
}

/**
 * Per-connection governed delivery queue. It owns unified admission budgeting,
 * reservation commit/cancel-once semantics and the single ordered pending list.
 * The route owns every synchronous socket write; `drain` and timers only wake.
 */
export class GovernedStreamQueue {
  readonly #pendingSocketBytes: () => number
  readonly #onOverflow: () => void
  readonly #cleanup: () => void
  readonly #onWake: (() => void) | undefined
  readonly #queue: GovernedQueuedDelivery[] = []
  #queuedBytes = 0
  #reservedBytes = 0
  #reservedFrames = 0
  #closed = false
  #backpressured = false

  constructor(options: {
    readonly pendingSocketBytes: () => number
    readonly onOverflow: () => void
    readonly onCleanup: () => void
    readonly onWake?: () => void
  }) {
    this.#pendingSocketBytes = options.pendingSocketBytes
    this.#onOverflow = options.onOverflow
    this.#cleanup = options.onCleanup
    this.#onWake = options.onWake
  }

  get backpressured(): boolean {
    return this.#backpressured
  }

  get closed(): boolean {
    return this.#closed
  }

  get size(): number {
    return this.#queue.length
  }

  get queuedBytes(): number {
    return this.#queuedBytes
  }

  deliverable(bytes: number): boolean {
    if (this.#closed) return false
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_SSE_DELTA_FRAME_BYTES) return false
    if (this.#queue.length + this.#reservedFrames >= MAX_SSE_PENDING_FRAMES) return false
    return this.#queuedBytes + this.#reservedBytes + Math.max(0, this.#pendingSocketBytes()) + bytes <= MAX_SSE_PENDING_BYTES
  }

  /** Enqueue an already-encoded frame under the unified per-frame/connection budget. */
  enqueue(item: GovernedQueuedDelivery): boolean {
    if (!this.deliverable(item.bytes)) return false
    if (typeof item.data !== 'string' || Buffer.byteLength(item.data, 'utf8') !== item.bytes) return false
    this.#queue.push(item)
    this.#queuedBytes += item.bytes
    this.#onWake?.()
    this.drain()
    return true
  }

  /** Legacy transient publisher entry: omitting descriptor still budgets and queues the frame. */
  deliver(frame: TransientDeltaFrame, bytes: number): boolean {
    if (this.#closed || !Number.isInteger(bytes) || bytes < 0 || bytes > MAX_SSE_DELTA_FRAME_BYTES) return false
    const data = serializeTransientEvent(frame)
    const actual = Buffer.byteLength(data, 'utf8')
    if (actual !== bytes || actual > MAX_SSE_DELTA_FRAME_BYTES) return false
    return this.enqueue({ data, bytes: actual, channel: 'transient', descriptor: frame })
  }

  reserve(bytes: number): GovernedStreamReservation | undefined {
    if (!this.deliverable(bytes)) return undefined
    this.#reservedBytes += bytes
    this.#reservedFrames += 1
    let active = true
    return {
      commit: (item, commitBytes) => {
        if (!active) return
        active = false
        this.#reservedBytes = Math.max(0, this.#reservedBytes - bytes)
        this.#reservedFrames = Math.max(0, this.#reservedFrames - 1)
        if (this.#closed) return
        let queued: GovernedQueuedDelivery
        if (typeof item === 'string') {
          const actual = Buffer.byteLength(item, 'utf8')
          if (actual > MAX_SSE_DELTA_FRAME_BYTES || actual !== bytes || (commitBytes !== undefined && commitBytes !== actual)) {
            this.#onOverflow()
            return
          }
          queued = { data: item, bytes: actual, channel: 'heartbeat', descriptor: undefined }
        } else if (typeof item === 'object' && item !== null && 'data' in item && 'bytes' in item && 'channel' in item) {
          queued = item as GovernedQueuedDelivery
          const actual = typeof queued.data === 'string' ? Buffer.byteLength(queued.data, 'utf8') : -1
          if (
            actual !== queued.bytes ||
            queued.bytes !== bytes ||
            actual > MAX_SSE_DELTA_FRAME_BYTES ||
            (commitBytes !== undefined && commitBytes !== actual)
          ) {
            this.#onOverflow()
            return
          }
        } else {
          const frame = item as TransientDeltaFrame
          const data = serializeTransientEvent(frame)
          const actual = Buffer.byteLength(data, 'utf8')
          if (actual !== bytes || actual > MAX_SSE_DELTA_FRAME_BYTES || (commitBytes !== undefined && commitBytes !== actual)) {
            this.#onOverflow()
            return
          }
          queued = { data, bytes: actual, channel: 'transient', descriptor: frame }
        }
        if (!this.enqueue(queued)) this.#onOverflow()
      },
      cancel: () => {
        if (!active) return
        active = false
        this.#reservedBytes = Math.max(0, this.#reservedBytes - bytes)
        this.#reservedFrames = Math.max(0, this.#reservedFrames - 1)
      },
    }
  }

  peek(): GovernedQueuedDelivery | undefined {
    return this.#queue[0]
  }

  /** Remove the head item after the route has written it to the socket. */
  consume(): GovernedQueuedDelivery | undefined {
    const item = this.#queue.shift()
    if (item !== undefined) this.#queuedBytes = Math.max(0, this.#queuedBytes - item.bytes)
    return item
  }

  markBackpressured(value: boolean): void {
    if (this.#closed) return
    this.#backpressured = value
    if (!value) this.drain()
  }

  drain(): void {
    if (!this.#closed && !this.#backpressured && this.#queue.length > 0) this.#onWake?.()
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#queue.length = 0
    this.#queuedBytes = 0
    this.#reservedBytes = 0
    this.#reservedFrames = 0
    this.#cleanup()
  }
}
