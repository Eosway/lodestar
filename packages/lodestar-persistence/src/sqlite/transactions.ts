import type { DatabaseSync } from 'node:sqlite'

export interface PersistenceLogger {
  warn(fields: never, message: string): void
}

export interface PersistenceOpenOptions {
  readonly logger?: PersistenceLogger
  readonly ensureSchema?: boolean
  readonly onEventsCommitted?: EventsCommittedListener
}

export interface OpenSqliteOptions extends PersistenceOpenOptions {
  readonly busyTimeoutMs?: number
  readonly lock?: false
}

export type EventsCommittedListener = (actorId: string, runId: string, lastSeq: number) => void

export type PersistenceErrorCode =
  | 'invalid_input'
  | 'conflict'
  | 'not_found'
  | 'event_sequence_gap'
  | 'store_busy'
  | 'governance_required'
  | 'governance_residue'
  | 'known_residue'
  | 'unsupported_version'
  | 'schema_conflict'

export class PersistenceError extends Error {
  readonly code: PersistenceErrorCode
  readonly details: Readonly<Record<string, string | number | boolean>> | undefined

  constructor(code: PersistenceErrorCode, message: string, details?: Readonly<Record<string, string | number | boolean>>) {
    super(message)
    this.name = 'PersistenceError'
    this.code = code
    this.details = details
  }
}

const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

export function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { errcode?: unknown; code?: unknown; message?: unknown }
  const code = typeof candidate.errcode === 'number' ? candidate.errcode & 0xff : undefined
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return true
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message)
}

export function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { errcode?: unknown; message?: unknown }
  const code = typeof candidate.errcode === 'number' ? candidate.errcode & 0xff : undefined
  if (code === 19) return true
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(message)
}

interface TouchedRun {
  readonly actorId: string
  readonly lastSeq: number
}

export class SqliteSessionBase {
  protected readonly db: DatabaseSync
  readonly #close: () => void
  readonly #onEventsCommitted: EventsCommittedListener | undefined
  readonly #listeners = new Set<EventsCommittedListener>()
  #writeDepth = 0
  #readDepth = 0
  #closed = false
  #txTouchedRuns: Map<string, TouchedRun> | undefined

  constructor(db: DatabaseSync, close: () => void, onEventsCommitted?: EventsCommittedListener) {
    this.db = db
    this.#close = close
    this.#onEventsCommitted = onEventsCommitted
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#close()
  }

  subscribeEventsCommitted(listener: EventsCommittedListener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** Physical write transaction: outermost BEGIN IMMEDIATE/COMMIT; nested calls join the outer transaction. */
  write<T>(fn: () => T): T {
    if (this.#writeDepth > 0) {
      this.#writeDepth += 1
      try {
        return fn()
      } finally {
        this.#writeDepth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.#writeDepth = 1
    const touched = new Map<string, TouchedRun>()
    this.#txTouchedRuns = touched
    try {
      const result = fn()
      this.db.exec('COMMIT')
      this.#notifyEventsCommitted(touched)
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Keep the original failure.
      }
      throw error
    } finally {
      this.#writeDepth = 0
      this.#txTouchedRuns = undefined
    }
  }

  /** Physical read transaction: joins an active write transaction; otherwise BEGIN/COMMIT snapshot. */
  read<T>(fn: () => T): T {
    if (this.#writeDepth > 0 || this.#readDepth > 0) return fn()
    this.db.exec('BEGIN')
    this.#readDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Keep the original failure.
      }
      throw error
    } finally {
      this.#readDepth = 0
    }
  }

  protected prepare(sql: string) {
    return this.db.prepare(sql)
  }

  protected tieEventToTransaction(runId: string, actorId: string, lastSeq: number): void {
    this.#txTouchedRuns?.set(runId, { actorId, lastSeq })
  }

  /**
   * Append a validated run event using the same sequence-gap check and touch notification
   * semantics as the baseline store. Callers validate event type/payload before invoking.
   */
  appendRunEvent(runId: string, type: string, at: string, payload: unknown): { readonly seq: number } {
    const row = this.db.prepare('SELECT actor_id, last_event_seq FROM runtime_runs WHERE id = ?').get(runId) as unknown as
      { readonly actor_id: string; readonly last_event_seq: number } | undefined
    if (row === undefined) throw new PersistenceError('not_found', 'run not found', { runId })
    const last = Number(row.last_event_seq)
    const maxRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM runtime_events WHERE run_id = ?').get(runId) as unknown as {
      readonly max_seq: number
    }
    if (Number(maxRow.max_seq) !== last) {
      throw new PersistenceError('event_sequence_gap', 'run last_event_seq does not match committed events', { runId })
    }
    const seq = last + 1
    this.db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(runId, seq, type, at, JSON.stringify(payload))
    this.db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(seq, runId)
    this.tieEventToTransaction(runId, row.actor_id, seq)
    return { seq }
  }

  #notifyEventsCommitted(touched: ReadonlyMap<string, TouchedRun>): void {
    for (const [runId, info] of touched) {
      const listeners: EventsCommittedListener[] = []
      if (this.#onEventsCommitted !== undefined) listeners.push(this.#onEventsCommitted)
      for (const listener of this.#listeners) listeners.push(listener)
      for (const listener of listeners) {
        try {
          listener(info.actorId, runId, info.lastSeq)
        } catch {
          // Observer failures never affect a committed transaction.
        }
      }
    }
  }
}
