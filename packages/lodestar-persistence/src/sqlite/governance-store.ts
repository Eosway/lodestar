import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import type {
  AcceptRunResult,
  AdmissionWrite,
  ArchivedConversation,
  BoundConversation,
  CommandReceipt,
  CommittedContextInputs,
  CommittedEntry,
  ConversationDetailProjection,
  ConversationFact,
  ConversationId,
  ConversationProjection,
  CreateConversationResult,
  EntryProjectionRow,
  EntryWindow,
  EventProjectionRow,
  GovernedAccessPersistence,
  GovernedAdmissionPersistence,
  GovernedConversationPersistence,
  GovernedCreateConversationInput,
  GovernedInternalReadPersistence,
  GovernedResourceFacts,
  GovernedResourceQuery,
  GovernedRunReadPersistence,
  LifecyclePersistence,
  ReceiptKey,
  ReceiptRecord,
  ReceiptTarget,
  RecoveryFact,
  RenamedConversation,
  RunAdmissionWrite,
  RunDetailProjection,
  RunFact,
  RunProjectionRow,
  ScopedEventWindow,
  ScopedRunSnapshot,
  ScopedWaitList,
  TrustedScope,
  WaitProjectionRow,
} from '@eosway/lodestar-control/persistence'
import { ENTRY_VISIBLE_FIELDS, OP_COLS, RUN_COLS, WAIT_COLS } from './rows.js'
import { PersistenceError, SqliteSessionBase, type EventsCommittedListener } from './transactions.js'
import type { PersistenceFailure, PersistenceResult } from '@eosway/lodestar-control/persistence'
import { createLifecycleTransactions, publicAuthorizationPayload, type LifecycleOrdinaryReceiptCodec } from './lifecycle-transactions.js'

type Listener = (lastEventSeq: number) => void
const PERSISTED_EVENT_TYPES = new Set([
  'run.status',
  'run.finished',
  'message.completed',
  'operation.updated',
  'wait.opened',
  'wait.closed',
  'decision.recorded',
  'input.submitted',
  'entry.appended',
  'ui.navigate.issued',
])
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled'])

function quoteList(columns: string, alias: string): string {
  return columns
    .split(',')
    .map((column) => `${alias}.${column.trim()}`)
    .join(', ')
}

function iso(epochMs: number): string {
  return new Date(epochMs).toISOString()
}

function epoch(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function normalizeRow(row: unknown): Readonly<Record<string, string | number | null>> {
  const output: Record<string, string | number | null> = {}
  if (typeof row !== 'object' || row === null) return output
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    if (value === null || typeof value === 'string') output[key] = value
    else if (typeof value === 'number') output[key] = value
    else if (typeof value === 'bigint') output[key] = Number(value)
    else if (value === undefined) output[key] = null
    else output[key] = String(value)
  }
  return output
}

function failFromError(error: unknown): PersistenceResult<never> {
  if (error instanceof PersistenceError) {
    const kind: PersistenceFailure['kind'] =
      error.code === 'not_found'
        ? 'not-found'
        : error.code === 'conflict'
          ? 'conflict'
          : error.code === 'invalid_input'
            ? 'invalid-precondition'
            : error.code === 'store_busy'
              ? 'conflict'
              : 'storage-failure'
    return { ok: false, failure: { kind, message: error.message } }
  }
  return { ok: false, failure: { kind: 'storage-failure', message: 'governance storage operation failed' } }
}

function validDigest(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function validScope(scope: TrustedScope): boolean {
  return nonEmpty(scope.subjectId) && nonEmpty(scope.domainId)
}

function parsePayload(payload: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(payload)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export interface GovernedSqliteStore {
  readonly access: GovernedAccessPersistence
  readonly admission: GovernedAdmissionPersistence
  readonly conversations: GovernedConversationPersistence
  readonly runs: GovernedRunReadPersistence
  readonly internal: GovernedInternalReadPersistence
  subscribeRunCommits(input: { readonly scope: TrustedScope; readonly runId: string }, listener: Listener): () => void
  close(): void
}

export interface LifecycleGovernedSqliteStore extends GovernedSqliteStore {
  readonly lifecycle: LifecyclePersistence
}

/**
 * Installed on the returned instance in open.ts using a private WeakSet. The
 * symbol marker is type-only, matching contract §4.5.
 */
export const GOVERNED_SQLITE_STORE_BRAND: unique symbol = Symbol('lodestar.governed-sqlite-store')

interface StoredListener {
  readonly scope: TrustedScope
  readonly runId: string
  readonly listener: Listener
}

class RollbackResult {
  readonly result: unknown
  constructor(result: unknown) {
    this.result = result
  }
}

function isReceiptUniqueConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { errcode?: unknown; message?: unknown }
  if (candidate.errcode !== 2067) return false
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  return (
    message ===
    'UNIQUE constraint failed: runtime_governance_command_receipts.subject_id, runtime_governance_command_receipts.domain_id, runtime_governance_command_receipts.command_kind, runtime_governance_command_receipts.command_id'
  )
}

export class GovernanceSqliteStore implements GovernedSqliteStore {
  readonly [GOVERNED_SQLITE_STORE_BRAND] = true as const
  readonly access: GovernedAccessPersistence
  readonly admission: GovernedAdmissionPersistence
  readonly conversations: GovernedConversationPersistence
  readonly runs: GovernedRunReadPersistence
  readonly internal: GovernedInternalReadPersistence
  readonly lifecycle?: LifecyclePersistence
  readonly #db: DatabaseSync
  readonly #session: SqliteSessionBase
  readonly #lifecycleMode: boolean
  #closed = false
  readonly #listeners = new Map<string, Set<StoredListener>>()

  constructor(
    db: DatabaseSync,
    close: () => void,
    options: {
      readonly onEventsCommitted?: EventsCommittedListener
      readonly lifecycle?: boolean
      readonly ordinaryReceiptCodec?: LifecycleOrdinaryReceiptCodec
    } = {}
  ) {
    this.#db = db
    this.#lifecycleMode = options.lifecycle === true
    this.#session = new SqliteSessionBase(
      db,
      () => {
        this.#listeners.clear()
        close()
      },
      options.onEventsCommitted ??
        ((_actorId, runId, lastSeq) => {
          this.#dispatchCommit(runId, lastSeq)
        })
    )
    this.access = {
      readResourceAccess: (input) => this.readResourceAccess(input),
      findReceiptTarget: (input) => this.findReceiptTarget(input),
      readReceipt: (input) => this.readReceipt(input),
    }
    this.admission = {
      createConversation: (input) => this.createConversation(input),
      acceptRun: (input) => this.acceptRun(input),
    }
    this.conversations = {
      listConversations: (input) => this.listConversations(input),
      readConversationDetail: (input) => this.readConversationDetail(input),
      renameConversation: (input) => this.renameConversation(input),
      archiveConversation: (input) => this.archiveConversation(input),
      readEntries: (input) => this.readEntries(input),
    }
    this.runs = {
      readRunDetail: (input) => this.readRunDetail(input),
      listRunWaits: (input) => this.listRunWaits(input),
      readRunSnapshot: (input) => this.readRunSnapshot(input),
      readRunEvents: (input) => this.readRunEvents(input),
      checkTransientOperation: (input) => this.checkTransientOperation(input),
    }
    this.internal = {
      readCommittedContextInputs: (input) => this.readCommittedContextInputs(input),
      inspectRecovery: (input) => this.inspectRecovery(input),
    }
    if (options.lifecycle === true) {
      this.lifecycle = createLifecycleTransactions({
        db: this.#db,
        session: this.#session,
        healthy: () => this.#healthy(),
        ...(options.ordinaryReceiptCodec === undefined ? {} : { ordinaryReceiptCodec: options.ordinaryReceiptCodec }),
      })
    }
  }

  #dispatchCommit(runId: string, lastSeq: number): void {
    const set = this.#listeners.get(runId)
    if (set === undefined) return
    for (const entry of [...set]) {
      try {
        const matched = this.#prepare(
          `SELECT 1 FROM runtime_governance_run_admissions a
           JOIN runtime_governance_conversation_scopes s
             ON s.conversation_id = a.conversation_id AND s.subject_id = a.subject_id AND s.domain_id = a.domain_id
           WHERE a.run_id = ? AND a.subject_id = ? AND a.domain_id = ?`
        ).get(runId, entry.scope.subjectId, entry.scope.domainId)
        if (matched === undefined) continue
        entry.listener(lastSeq)
      } catch {
        // Observer failures never affect a committed transaction.
      }
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#listeners.clear()
    this.#session.close()
  }

  get closed(): boolean {
    return this.#closed
  }

  #healthy(): void {
    if (this.#closed) {
      throw new PersistenceError('schema_conflict', 'governance store is closed')
    }
    let row: { foreign_keys?: unknown } | undefined
    try {
      row = this.#db.prepare('PRAGMA foreign_keys').get() as unknown as { foreign_keys?: unknown } | undefined
    } catch {
      this.close()
      throw new PersistenceError('schema_conflict', 'governance connection foreign_keys read failed')
    }
    if (typeof row?.foreign_keys !== 'number' || row.foreign_keys !== 1) {
      this.close()
      throw new PersistenceError('schema_conflict', 'governance connection foreign_keys is not 1')
    }
  }

  #prepare(sql: string) {
    return this.#db.prepare(sql)
  }

  #txRead<T>(fn: () => T): PersistenceResult<T> {
    try {
      this.#healthy()
      return this.#session.read(fn) as PersistenceResult<T>
    } catch (error) {
      return failFromError(error)
    }
  }

  #txWrite<T>(fn: () => T): PersistenceResult<T> {
    try {
      this.#healthy()
      return { ok: true, value: this.#session.write(fn) }
    } catch (error) {
      if (error instanceof RollbackResult) return error.result as PersistenceResult<T>
      return failFromError(error)
    }
  }

  #boundConversation(conversationId: string, scope: TrustedScope): BoundConversation | undefined {
    const row = this.#prepare(
      `SELECT c.id, c.created_at, c.title, c.archived_at, c.origin
       FROM runtime_conversations c
       JOIN runtime_governance_conversation_scopes s ON s.conversation_id = c.id
       WHERE c.id = ? AND s.subject_id = ? AND s.domain_id = ? AND c.actor_id = s.subject_id AND c.origin = 'product'`
    ).get(conversationId, scope.subjectId, scope.domainId) as
      { id: string; created_at: string; title: string | null; archived_at: string | null; origin: string } | undefined
    if (row === undefined) return undefined
    const seqRow = this.#prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM runtime_session_entries WHERE conversation_id = ? AND actor_id = ?').get(
      conversationId,
      scope.subjectId
    ) as { seq: number } | undefined
    return {
      id: row.id,
      binding: { state: 'bound', scope },
      createdAt: epoch(row.created_at),
      sequence: Number(seqRow?.seq ?? 0),
    }
  }

  #admittedRun(
    runId: string,
    scope: TrustedScope
  ):
    | {
        run: RunFact
        row: RunProjectionRow
        conversation: BoundConversation
        admissionSequence: number
      }
    | undefined {
    const meta = this.#prepare(
      `SELECT a.conversation_id AS logical_conversation_id, a.admission_sequence, r.checkpoint_revision
       FROM runtime_runs r
       JOIN runtime_governance_run_admissions a
         ON a.run_id = r.id AND a.subject_id = ? AND a.domain_id = ?
       JOIN runtime_governance_conversation_scopes s
         ON s.conversation_id = a.conversation_id AND s.subject_id = a.subject_id AND s.domain_id = a.domain_id
       JOIN runtime_conversations c
         ON c.id = a.conversation_id AND c.actor_id = s.subject_id AND c.origin = 'product'
       WHERE r.id = ? AND r.actor_id = a.subject_id
         AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)`
    ).get(scope.subjectId, scope.domainId, runId) as
      { logical_conversation_id: string; admission_sequence: number; checkpoint_revision: number | null } | undefined
    if (meta === undefined) return undefined
    const row = this.#prepare(`SELECT ${quoteList(RUN_COLS, 'r')} FROM runtime_runs r WHERE r.id = ?`).get(runId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const normalized = normalizeRow(row)
    const conversation = this.#boundConversation(String(meta.logical_conversation_id), scope)
    if (conversation === undefined) return undefined
    const stateMap: Record<string, RunFact['state']> = {
      queued: 'accepted',
      running: 'running',
      waiting: 'waiting',
      cancelled: 'cancelled',
      completed: 'finished',
      failed: 'finished',
    }
    const rawStatus = String(row.status)
    const run: RunFact = {
      id: String(row.id),
      conversationId: conversation.id,
      scope,
      state: stateMap[rawStatus] ?? 'accepted',
      admissionSequence: Number(meta.admission_sequence),
      checkpointRevision: Number(meta.checkpoint_revision ?? 0),
      createdAt: epoch(row.created_at),
      ...(row.failure_code !== null && row.failure_code !== undefined ? { terminalOutcome: 'failed' as const } : {}),
      ...(row.status === 'completed' ? { terminalOutcome: 'completed' as const } : {}),
      ...(typeof row.answer === 'string' ? { finalAnswer: row.answer } : {}),
    }
    return { run, row: normalized, conversation, admissionSequence: Number(meta.admission_sequence) }
  }

  async readResourceAccess(input: GovernedResourceQuery): Promise<PersistenceResult<GovernedResourceFacts>> {
    if (!validScope(input.scope)) return { ok: false, failure: { kind: 'not-authorized', message: 'invalid scope' } }
    return this.#txRead(() => {
      if (input.target.kind === 'conversation') {
        const conversation = this.#boundConversation(input.target.conversationId, input.scope)
        if (conversation === undefined) return failFromError(new PersistenceError('not_found', 'conversation not found'))
        return {
          ok: true as const,
          value: { scope: input.scope, admitted: true, kind: 'conversation' as const, conversation },
        }
      }
      if (input.target.kind === 'run') {
        const admitted = this.#admittedRun(input.target.runId, input.scope)
        if (admitted === undefined) return failFromError(new PersistenceError('not_found', 'run not found'))
        return {
          ok: true as const,
          value: {
            scope: input.scope,
            admitted: true,
            kind: 'run' as const,
            admittedRun: true as const,
            conversation: admitted.conversation,
            run: admitted.run,
          },
        }
      }
      const admitted = this.#admittedRun(input.target.runId, input.scope)
      if (admitted === undefined) return failFromError(new PersistenceError('not_found', 'run not found'))
      const wait = this.#prepare(
        `SELECT w.id, w.operation_id
         FROM runtime_waits w
         JOIN runtime_operations o
           ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
         WHERE w.id = ? AND w.run_id = ? AND w.actor_id = ?`
      ).get(input.target.waitId, input.target.runId, input.scope.subjectId) as { id: string; operation_id: string } | undefined
      if (wait === undefined) return failFromError(new PersistenceError('not_found', 'wait not found'))
      return {
        ok: true as const,
        value: {
          scope: input.scope,
          admitted: true,
          kind: 'wait' as const,
          admittedRun: true as const,
          conversation: admitted.conversation,
          run: admitted.run,
          waitId: wait.id,
          operationId: wait.operation_id,
        },
      }
    }) as PersistenceResult<GovernedResourceFacts>
  }

  async findReceiptTarget(input: ReceiptKey): Promise<PersistenceResult<ReceiptTarget | null>> {
    if (!validScope(input.scope) || !nonEmpty(input.commandId)) return { ok: false, failure: { kind: 'not-found', message: 'receipt target not found' } }
    return this.#txRead(() => {
      const row = this.#prepare(
        `SELECT command_kind, conversation_id, run_id
         FROM runtime_governance_command_receipts
         WHERE subject_id = ? AND domain_id = ? AND command_kind = ? AND command_id = ?`
      ).get(input.scope.subjectId, input.scope.domainId, input.kind, input.commandId) as
        { command_kind: string; conversation_id: string; run_id: string | null } | undefined
      if (row === undefined) return { ok: true as const, value: null }
      if (row.command_kind === 'conversation.create') {
        return { ok: true as const, value: { kind: 'conversation.create' as const, conversationId: row.conversation_id } }
      }
      if (row.command_kind === 'run.accept' && row.run_id !== null) {
        return {
          ok: true as const,
          value: { kind: 'run.accept' as const, conversationId: row.conversation_id, runId: row.run_id },
        }
      }
      return { ok: false as const, failure: { kind: 'storage-failure' as const, message: 'malformed receipt target' } }
    }) as PersistenceResult<ReceiptTarget | null>
  }

  async readReceipt(input: ReceiptKey & { readonly expectedTarget: ReceiptTarget }): Promise<PersistenceResult<ReceiptRecord>> {
    return this.#txRead(() => {
      const row = this.#prepare(
        `SELECT receipt_id, subject_id, domain_id, command_kind, command_id, request_digest, conversation_id, run_id, committed_at
         FROM runtime_governance_command_receipts
         WHERE subject_id = ? AND domain_id = ? AND command_kind = ? AND command_id = ?`
      ).get(input.scope.subjectId, input.scope.domainId, input.kind, input.commandId) as
        | {
            receipt_id: string
            subject_id: string
            domain_id: string
            command_kind: string
            command_id: string
            request_digest: string
            conversation_id: string
            run_id: string | null
            committed_at: number
          }
        | undefined
      if (row === undefined) throw new PersistenceError('not_found', 'receipt not found')
      if (row.command_kind !== input.expectedTarget.kind || row.conversation_id !== input.expectedTarget.conversationId) {
        throw new PersistenceError('not_found', 'receipt target mismatch')
      }
      if (input.expectedTarget.kind === 'run.accept') {
        if (row.run_id !== input.expectedTarget.runId || row.run_id === null) throw new PersistenceError('not_found', 'receipt run mismatch')
        const admitted = this.#admittedRun(row.run_id, input.scope)
        if (admitted === undefined || admitted.conversation.id !== row.conversation_id) {
          throw new PersistenceError('not_found', 'receipt admission mismatch')
        }
      } else {
        const bound = this.#boundConversation(row.conversation_id, input.scope)
        if (bound === undefined) throw new PersistenceError('not_found', 'receipt conversation mismatch')
      }
      const baseReceipt: CommandReceipt = {
        id: row.receipt_id,
        scope: input.scope,
        commandId: row.command_id,
        target:
          input.expectedTarget.kind === 'run.accept' ? { conversationId: row.conversation_id, runId: row.run_id! } : { conversationId: row.conversation_id },
        requestDigest: row.request_digest,
        committedAt: Number(row.committed_at),
      }
      if (input.expectedTarget.kind === 'run.accept') {
        return {
          ok: true as const,
          value: {
            target: input.expectedTarget,
            receipt: baseReceipt,
          } satisfies ReceiptRecord,
        }
      }
      const event = this.#prepare(
        `SELECT title_at_creation, committed_at FROM runtime_governance_conversation_events
         WHERE conversation_id = ? AND sequence = 1`
      ).get(row.conversation_id) as { title_at_creation: string; committed_at: number } | undefined
      if (event === undefined) throw new PersistenceError('not_found', 'creation event not found')
      return {
        ok: true as const,
        value: {
          target: input.expectedTarget,
          receipt: baseReceipt,
          title: event.title_at_creation,
          createdAt: Number(event.committed_at),
        } satisfies ReceiptRecord,
      }
    }) as PersistenceResult<ReceiptRecord>
  }

  async createConversation(input: GovernedCreateConversationInput): Promise<PersistenceResult<AdmissionWrite<CreateConversationResult>>> {
    if (!validScope(input.scope) || !nonEmpty(input.commandId) || !nonEmpty(input.title) || input.title.length > 100 || !validDigest(input.requestDigest)) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid conversation create input' } }
    }
    if (!Number.isInteger(input.now) || input.now < 0) return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid now' } }
    return this.#txWrite(() => {
      const existing = this.#prepare(
        `SELECT 1 FROM runtime_governance_command_receipts
         WHERE subject_id = ? AND domain_id = ? AND command_kind = 'conversation.create' AND command_id = ?`
      ).get(input.scope.subjectId, input.scope.domainId, input.commandId)
      if (existing !== undefined) {
        throw new RollbackResult({ ok: true, value: { kind: 'receipt-exists' as const } })
      }
      const conversationId = `conv_${randomUUID()}`
      const eventId = `evt_${randomUUID()}`
      const receiptId = `rcpt_${randomUUID()}`
      const createdAt = iso(input.now)
      this.#prepare(
        `INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin)
         VALUES (?, ?, ?, ?, NULL, 'product')`
      ).run(conversationId, input.scope.subjectId, createdAt, input.title)
      this.#prepare(
        `INSERT INTO runtime_governance_conversation_scopes (conversation_id, subject_id, domain_id, bound_at)
         VALUES (?, ?, ?, ?)`
      ).run(conversationId, input.scope.subjectId, input.scope.domainId, input.now)
      this.#prepare(
        `INSERT INTO runtime_governance_conversation_events
           (event_id, conversation_id, subject_id, domain_id, sequence, kind, title_at_creation, committed_at)
         VALUES (?, ?, ?, ?, 1, 'conversation.created', ?, ?)`
      ).run(eventId, conversationId, input.scope.subjectId, input.scope.domainId, input.title, input.now)
      try {
        this.#prepare(
          `INSERT INTO runtime_governance_command_receipts
             (receipt_id, subject_id, domain_id, command_kind, command_id, request_digest, conversation_id, run_id, committed_at)
           VALUES (?, ?, ?, 'conversation.create', ?, ?, ?, NULL, ?)`
        ).run(receiptId, input.scope.subjectId, input.scope.domainId, input.commandId, input.requestDigest, conversationId, input.now)
      } catch (error) {
        if (isReceiptUniqueConflict(error)) {
          throw new RollbackResult({ ok: true, value: { kind: 'receipt-exists' as const } })
        }
        throw error
      }
      const conversation: ConversationFact = {
        id: conversationId,
        binding: { state: 'bound', scope: input.scope },
        createdAt: input.now,
        sequence: 0,
      }
      const receipt: CommandReceipt = {
        id: receiptId,
        scope: input.scope,
        commandId: input.commandId,
        target: { conversationId },
        requestDigest: input.requestDigest,
        committedAt: input.now,
      }
      return {
        kind: 'committed' as const,
        value: {
          conversation,
          receipt,
          event: {
            id: eventId,
            scope: input.scope,
            conversationId,
            sequence: 1,
            kind: 'conversation.created',
            committedAt: input.now,
          },
          wakeScheduler: false,
        } satisfies CreateConversationResult,
      }
    }) as PersistenceResult<AdmissionWrite<CreateConversationResult>>
  }

  async acceptRun(input: import('@eosway/lodestar-control/persistence').GovernedAcceptRunInput): Promise<PersistenceResult<RunAdmissionWrite>> {
    if (
      !validScope(input.scope) ||
      !nonEmpty(input.commandId) ||
      !nonEmpty(input.text) ||
      !validDigest(input.request?.requestDigest) ||
      !Number.isInteger(input.now) ||
      input.now < 0
    ) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid run admission input' } }
    }
    if (input.target.kind === 'new-conversation' && (!nonEmpty(input.target.title) || input.target.title.length > 100)) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid implicit title' } }
    }
    if (input.target.kind === 'existing-conversation' && !nonEmpty(input.target.conversationId)) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid conversation target' } }
    }
    return this.#txWrite(() => {
      const existing = this.#prepare(
        `SELECT 1 FROM runtime_governance_command_receipts
         WHERE subject_id = ? AND domain_id = ? AND command_kind = 'run.accept' AND command_id = ?`
      ).get(input.scope.subjectId, input.scope.domainId, input.commandId)
      if (existing !== undefined) {
        throw new RollbackResult({ ok: true, value: { kind: 'receipt-exists' as const } })
      }
      const now = input.now
      const createdAt = iso(now)
      let conversationId: string
      let createdConversation = false
      let conversationTitle: string | null = null
      if (input.target.kind === 'existing-conversation') {
        const bound = this.#boundConversation(input.target.conversationId, input.scope)
        if (bound === undefined) throw new PersistenceError('not_found', 'conversation not found')
        const conversationRow = this.#prepare('SELECT archived_at FROM runtime_conversations WHERE id = ?').get(bound.id) as
          { archived_at: string | null } | undefined
        if (conversationRow?.archived_at !== null && conversationRow?.archived_at !== undefined) return { kind: 'archived' as const }
        conversationId = bound.id
      } else {
        conversationId = `conv_${randomUUID()}`
        conversationTitle = input.target.title
        createdConversation = true
      }
      const runId = `run_${randomUUID()}`
      const receiptId = `rcpt_${randomUUID()}`
      const entryId = `entry_${randomUUID()}`
      const admissionEventId = `evt_${randomUUID()}`
      const nextSequence = this.#prepare(
        'SELECT COALESCE(MAX(admission_sequence), 0) + 1 AS seq FROM runtime_governance_run_admissions WHERE conversation_id = ?'
      ).get(conversationId) as { seq: number }
      const admissionSequence = Number(nextSequence.seq)
      const nextEntrySeq = this.#prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(
        conversationId
      ) as { seq: number }
      const entrySeq = Number(nextEntrySeq.seq)
      if (createdConversation) {
        this.#prepare(
          `INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin)
           VALUES (?, ?, ?, ?, NULL, 'product')`
        ).run(conversationId, input.scope.subjectId, createdAt, conversationTitle)
        this.#prepare(
          `INSERT INTO runtime_governance_conversation_scopes (conversation_id, subject_id, domain_id, bound_at)
           VALUES (?, ?, ?, ?)`
        ).run(conversationId, input.scope.subjectId, input.scope.domainId, now)
        this.#prepare(
          `INSERT INTO runtime_governance_conversation_events
             (event_id, conversation_id, subject_id, domain_id, sequence, kind, title_at_creation, committed_at)
           VALUES (?, ?, ?, ?, 1, 'conversation.created', ?, ?)`
        ).run(admissionEventId, conversationId, input.scope.subjectId, input.scope.domainId, conversationTitle, now)
      }
      this.#prepare(
        `INSERT INTO runtime_runs
           (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at)
         VALUES (?, NULL, ?, 'queued', 0, 'reconcile', 1, ?, ?)`
      ).run(runId, input.scope.subjectId, createdAt, createdAt)
      this.#prepare(
        `INSERT INTO runtime_governance_run_admissions
           (run_id, conversation_id, subject_id, domain_id, admission_sequence, admitted_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(runId, conversationId, input.scope.subjectId, input.scope.domainId, admissionSequence, now)
      if (this.#lifecycleMode) {
        let routesJson: string | null = null
        if (input.routes !== undefined && input.routes !== null) {
          if (!Array.isArray(input.routes) || input.routes.length > 512) {
            throw new PersistenceError('invalid_input', 'invalid route hints')
          }
          const normalized = (input.routes as readonly unknown[]).map((rawRoute) => {
            if (typeof rawRoute !== 'object' || rawRoute === null) {
              throw new PersistenceError('invalid_input', 'invalid route hint shape')
            }
            const route = rawRoute as { readonly path?: unknown; readonly title?: unknown; readonly query?: unknown }
            if (
              typeof route.path !== 'string' ||
              route.path.length === 0 ||
              route.path.length > 120 ||
              (route.title !== undefined && (typeof route.title !== 'string' || route.title.length > 40)) ||
              (route.query !== undefined &&
                (!Array.isArray(route.query) || route.query.length > 8 || route.query.some((item) => typeof item !== 'string' || item.length > 40)))
            ) {
              throw new PersistenceError('invalid_input', 'invalid route hint shape')
            }
            return {
              path: route.path as string,
              ...(route.title !== undefined ? { title: route.title as string } : {}),
              ...(route.query !== undefined ? { query: [...(route.query as readonly string[])] } : {}),
            }
          })
          routesJson = JSON.stringify(normalized)
          if (Buffer.byteLength(routesJson, 'utf8') > 65536) {
            throw new PersistenceError('invalid_input', 'route hints too large')
          }
        }
        this.#prepare(`INSERT INTO runtime_lifecycle_runs (run_id, routes_json, owner_instance, owner_epoch) VALUES (?, ?, NULL, 0)`).run(runId, routesJson)
      }
      try {
        this.#prepare(
          `INSERT INTO runtime_governance_command_receipts
             (receipt_id, subject_id, domain_id, command_kind, command_id, request_digest, conversation_id, run_id, committed_at)
           VALUES (?, ?, ?, 'run.accept', ?, ?, ?, ?, ?)`
        ).run(receiptId, input.scope.subjectId, input.scope.domainId, input.commandId, input.request.requestDigest, conversationId, runId, now)
      } catch (error) {
        if (isReceiptUniqueConflict(error)) {
          throw new RollbackResult({ ok: true, value: { kind: 'receipt-exists' as const } })
        }
        throw error
      }
      this.#prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
         VALUES (?, ?, ?, ?, 'user_input', ?, ?, ?)`
      ).run(entryId, conversationId, input.scope.subjectId, entrySeq, createdAt, runId, input.text)
      this.#session.appendRunEvent(runId, 'run.status', createdAt, { status: 'queued', waitingCount: 0 })
      this.#session.appendRunEvent(runId, 'entry.appended', createdAt, { entryId, seq: entrySeq, kind: 'user_input' })
      const conversation: ConversationFact = {
        id: conversationId,
        binding: { state: 'bound', scope: input.scope },
        createdAt: createdConversation
          ? now
          : epoch((this.#prepare('SELECT created_at FROM runtime_conversations WHERE id = ?').get(conversationId) as { created_at: string }).created_at),
        sequence: entrySeq,
      }
      const run: RunFact = {
        id: runId,
        conversationId,
        scope: input.scope,
        state: 'accepted',
        admissionSequence,
        checkpointRevision: 1,
        createdAt: now,
      }
      const receipt: CommandReceipt = {
        id: receiptId,
        scope: input.scope,
        commandId: input.commandId,
        target: { conversationId, runId },
        requestDigest: input.request.requestDigest,
        committedAt: now,
      }
      return {
        kind: 'committed' as const,
        value: {
          conversation,
          run,
          progress: { checkpointRevision: 1, eventSequence: 2 },
          receipt,
          events: [
            {
              id: `evt_status_${runId}`,
              scope: input.scope,
              conversationId,
              runId,
              sequence: 1,
              kind: 'run.status',
              committedAt: now,
            },
            {
              id: `evt_entry_${runId}`,
              scope: input.scope,
              conversationId,
              runId,
              sequence: 2,
              kind: 'entry.appended',
              committedAt: now,
            },
          ],
          wakeScheduler: false,
        } satisfies AcceptRunResult,
      }
    }) as PersistenceResult<RunAdmissionWrite>
  }

  #conversationCounts(
    conversationId: string,
    scope: TrustedScope,
    nowIso?: string
  ): {
    updatedAt: string
    pendingApprovalCount: number
    pendingInputCount: number
  } {
    const row = this.#prepare('SELECT created_at FROM runtime_conversations WHERE id = ?').get(conversationId) as { created_at: string } | undefined
    const fallback = row?.created_at ?? nowIso ?? iso(0)
    const entry = this.#prepare(
      `SELECT e.created_at
       FROM runtime_session_entries e
       JOIN runtime_governance_run_admissions a
         ON a.run_id = e.run_id AND a.conversation_id = e.conversation_id
        AND a.subject_id = ? AND a.domain_id = ?
       JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
         AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
       WHERE e.conversation_id = ? AND e.run_id IS NOT NULL AND e.actor_id = a.subject_id AND r.actor_id = ?
       ORDER BY e.seq DESC LIMIT 1`
    ).get(scope.subjectId, scope.domainId, conversationId, scope.subjectId) as { created_at: string } | undefined
    const counts = this.#prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN w.kind = 'approval' THEN 1 ELSE 0 END), 0) AS approvals,
         COALESCE(SUM(CASE WHEN w.kind = 'input' THEN 1 ELSE 0 END), 0) AS inputs
       FROM runtime_waits w
       JOIN runtime_operations o
         ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
       JOIN runtime_governance_run_admissions a
         ON a.run_id = w.run_id AND a.conversation_id = ? AND a.subject_id = ? AND a.domain_id = ?
       JOIN runtime_runs r
         ON r.id = a.run_id AND r.actor_id = a.subject_id AND r.status IN ('queued','running','waiting')
         AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
       WHERE w.status = 'open' AND w.actor_id = ? AND o.input_version = w.input_version`
    ).get(conversationId, scope.subjectId, scope.domainId, scope.subjectId) as { approvals: number; inputs: number }
    return {
      updatedAt: entry?.created_at ?? fallback,
      pendingApprovalCount: Number(counts.approvals),
      pendingInputCount: Number(counts.inputs),
    }
  }

  #conversationProjection(conversationId: string, scope: TrustedScope): ConversationProjection | undefined {
    const row = this.#prepare(
      `SELECT c.id, c.title, c.created_at, c.archived_at
       FROM runtime_conversations c
       JOIN runtime_governance_conversation_scopes s ON s.conversation_id = c.id
       WHERE c.id = ? AND s.subject_id = ? AND s.domain_id = ?
         AND c.actor_id = s.subject_id AND c.origin = 'product'`
    ).get(conversationId, scope.subjectId, scope.domainId) as { id: string; title: string | null; created_at: string; archived_at: string | null } | undefined
    if (row === undefined) return undefined
    const counts = this.#conversationCounts(conversationId, scope)
    return {
      id: row.id,
      title: row.title ?? '',
      createdAt: row.created_at,
      updatedAt: counts.updatedAt,
      archivedAt: row.archived_at,
      pendingApprovalCount: counts.pendingApprovalCount,
      pendingInputCount: counts.pendingInputCount,
    }
  }

  async listConversations(input: {
    readonly scope: TrustedScope
    readonly includeArchived: boolean
    readonly limit: number
  }): Promise<PersistenceResult<readonly ConversationProjection[]>> {
    if (!validScope(input.scope) || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid conversation query' } }
    }
    return this.#txRead(() => {
      const rows = this.#prepare(
        `SELECT c.id, c.title, c.created_at, c.archived_at,
                COALESCE((
                  SELECT e.created_at FROM runtime_session_entries e
                  JOIN runtime_governance_run_admissions a
                    ON a.run_id = e.run_id AND a.conversation_id = e.conversation_id
                   AND a.subject_id = ? AND a.domain_id = ?
                  JOIN runtime_runs r
                    ON r.id = a.run_id AND r.actor_id = a.subject_id
                   AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
                  WHERE e.conversation_id = c.id AND e.run_id IS NOT NULL AND e.actor_id = a.subject_id
                  ORDER BY e.seq DESC LIMIT 1
                ), c.created_at) AS updated_at,
                (SELECT COUNT(*) FROM runtime_waits w
                 JOIN runtime_operations o
                   ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
                 JOIN runtime_governance_run_admissions a
                   ON a.run_id = w.run_id AND a.conversation_id = c.id AND a.subject_id = ? AND a.domain_id = ?
                 JOIN runtime_runs r
                   ON r.id = a.run_id AND r.actor_id = a.subject_id AND r.status IN ('queued','running','waiting')
                  AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
                 WHERE w.status = 'open' AND w.kind = 'approval' AND w.actor_id = ? AND o.input_version = w.input_version
                ) AS pendingApprovalCount,
                (SELECT COUNT(*) FROM runtime_waits w
                 JOIN runtime_operations o
                   ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
                 JOIN runtime_governance_run_admissions a
                   ON a.run_id = w.run_id AND a.conversation_id = c.id AND a.subject_id = ? AND a.domain_id = ?
                 JOIN runtime_runs r
                   ON r.id = a.run_id AND r.actor_id = a.subject_id AND r.status IN ('queued','running','waiting')
                  AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
                 WHERE w.status = 'open' AND w.kind = 'input' AND w.actor_id = ? AND o.input_version = w.input_version
                ) AS pendingInputCount
         FROM runtime_conversations c
         JOIN runtime_governance_conversation_scopes s ON s.conversation_id = c.id
         WHERE s.subject_id = ? AND s.domain_id = ?
           AND c.actor_id = s.subject_id AND c.origin = 'product'
           AND (? = 1 OR c.archived_at IS NULL)
         ORDER BY updated_at DESC, c.created_at DESC, c.id DESC
         LIMIT ?`
      ).all(
        input.scope.subjectId,
        input.scope.domainId,
        input.scope.subjectId,
        input.scope.domainId,
        input.scope.subjectId,
        input.scope.subjectId,
        input.scope.domainId,
        input.scope.subjectId,
        input.scope.subjectId,
        input.scope.domainId,
        input.includeArchived ? 1 : 0,
        input.limit
      ) as Array<{
        id: string
        title: string | null
        created_at: string
        archived_at: string | null
        updated_at: string
        pendingApprovalCount: number
        pendingInputCount: number
      }>
      return {
        ok: true as const,
        value: rows.map((row) => ({
          id: row.id,
          title: row.title ?? '',
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          archivedAt: row.archived_at,
          pendingApprovalCount: Number(row.pendingApprovalCount),
          pendingInputCount: Number(row.pendingInputCount),
        })),
      }
    }) as PersistenceResult<readonly ConversationProjection[]>
  }

  async readConversationDetail(input: {
    readonly scope: TrustedScope
    readonly conversationId: ConversationId
  }): Promise<PersistenceResult<ConversationDetailProjection>> {
    if (!validScope(input.scope) || !nonEmpty(input.conversationId))
      return failFromError(new PersistenceError('not_found', 'conversation not found')) as PersistenceResult<ConversationDetailProjection>
    return this.#txRead(() => {
      const projection = this.#conversationProjection(input.conversationId, input.scope)
      if (projection === undefined) throw new PersistenceError('not_found', 'conversation not found')
      const active = this.#prepare(
        `SELECT a.run_id
         FROM runtime_governance_run_admissions a
         JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
            AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
         WHERE a.conversation_id = ? AND a.subject_id = ? AND a.domain_id = ?
           AND r.status IN ('queued','running','waiting')
         ORDER BY a.admission_sequence ASC LIMIT 1`
      ).get(input.conversationId, input.scope.subjectId, input.scope.domainId) as { run_id: string } | undefined
      return { ok: true as const, value: { ...projection, activeRunId: active?.run_id ?? null } }
    }) as PersistenceResult<ConversationDetailProjection>
  }

  async renameConversation(input: {
    readonly scope: TrustedScope
    readonly conversationId: ConversationId
    readonly title: string
  }): Promise<PersistenceResult<RenamedConversation>> {
    if (!validScope(input.scope) || !nonEmpty(input.conversationId) || !nonEmpty(input.title) || input.title.length > 100) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid rename input' } }
    }
    return this.#txWrite(() => {
      const bound = this.#boundConversation(input.conversationId, input.scope)
      if (bound === undefined) throw new PersistenceError('not_found', 'conversation not found')
      this.#prepare('UPDATE runtime_conversations SET title = ? WHERE id = ?').run(input.title, input.conversationId)
      return { conversationId: input.conversationId, title: input.title }
    }) as PersistenceResult<RenamedConversation>
  }

  async archiveConversation(input: {
    readonly scope: TrustedScope
    readonly conversationId: ConversationId
    readonly archived: boolean
    readonly now: number
  }): Promise<PersistenceResult<{ readonly kind: 'updated'; readonly value: ArchivedConversation } | { readonly kind: 'busy' }>> {
    if (!validScope(input.scope) || !nonEmpty(input.conversationId) || !Number.isInteger(input.now) || input.now < 0) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid archive input' } }
    }
    return this.#txWrite(() => {
      const bound = this.#boundConversation(input.conversationId, input.scope)
      if (bound === undefined) throw new PersistenceError('not_found', 'conversation not found')
      if (input.archived) {
        const active = this.#prepare(
          `SELECT 1 FROM runtime_governance_run_admissions a
           JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
             AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
           WHERE a.conversation_id = ? AND a.subject_id = ? AND a.domain_id = ?
             AND r.status IN ('queued','running','waiting') LIMIT 1`
        ).get(input.conversationId, input.scope.subjectId, input.scope.domainId)
        if (active !== undefined) return { kind: 'busy' as const }
      }
      const current = this.#prepare('SELECT archived_at FROM runtime_conversations WHERE id = ?').get(input.conversationId) as
        { archived_at: string | null } | undefined
      const archivedAt = input.archived ? (current?.archived_at ?? iso(input.now)) : null
      this.#prepare('UPDATE runtime_conversations SET archived_at = CASE WHEN ? = 1 THEN COALESCE(archived_at, ?) ELSE NULL END WHERE id = ?').run(
        input.archived ? 1 : 0,
        archivedAt,
        input.conversationId
      )
      return { kind: 'updated' as const, value: { conversationId: input.conversationId, archivedAt } }
    }) as PersistenceResult<{ readonly kind: 'updated'; readonly value: ArchivedConversation } | { readonly kind: 'busy' }>
  }

  async readEntries(input: {
    readonly scope: TrustedScope
    readonly conversationId: ConversationId
    readonly afterSeq: number
    readonly limit: number
    readonly purpose: 'user-history'
  }): Promise<PersistenceResult<EntryWindow>> {
    if (
      !validScope(input.scope) ||
      !nonEmpty(input.conversationId) ||
      !Number.isInteger(input.afterSeq) ||
      input.afterSeq < 0 ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 200 ||
      input.purpose !== 'user-history'
    ) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid entries query' } }
    }
    return this.#txRead(() => {
      if (this.#boundConversation(input.conversationId, input.scope) === undefined) throw new PersistenceError('not_found', 'conversation not found')
      const hasLifecycle =
        this.#prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'runtime_lifecycle_batches' LIMIT 1").get() !== undefined
      const lifecycleFilter = hasLifecycle
        ? `AND NOT (
             e.kind = 'assistant_message'
             AND EXISTS (SELECT 1 FROM runtime_lifecycle_batches b WHERE b.assistant_entry_id = e.id)
             AND NOT EXISTS (
               SELECT 1 FROM runtime_lifecycle_receipts rc
               JOIN runtime_lifecycle_batches b2 ON b2.batch_id = rc.target_id AND b2.run_id = rc.run_id
               WHERE rc.run_id = e.run_id AND rc.kind = 'turn.commit' AND b2.assistant_entry_id = e.id
             )
             AND NOT EXISTS (SELECT 1 FROM runtime_lifecycle_terminals t WHERE t.answer_entry_id = e.id)
           )`
        : ''
      const rows = this.#prepare(
        `SELECT ${ENTRY_VISIBLE_FIELDS.map((field) => `e.${field}`).join(', ')}
         FROM runtime_session_entries e
         JOIN runtime_governance_run_admissions a
           ON a.run_id = e.run_id AND a.conversation_id = e.conversation_id
          AND a.subject_id = ? AND a.domain_id = ?
         JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
           AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
         WHERE e.conversation_id = ? AND e.seq > ? AND e.actor_id = a.subject_id AND r.actor_id = ?
           ${lifecycleFilter}
         ORDER BY e.seq ASC LIMIT ?`
      ).all(input.scope.subjectId, input.scope.domainId, input.conversationId, input.afterSeq, input.scope.subjectId, input.limit + 1) as unknown as Array<
        Record<string, unknown>
      >
      const hasMore = rows.length > input.limit
      const page = rows.slice(0, input.limit).map((row) => normalizeRow(row) as EntryProjectionRow)
      const last = page[page.length - 1]
      return {
        ok: true as const,
        value: {
          entries: page,
          nextAfterSeq: hasMore && last !== undefined ? Number(last.seq) : null,
        },
      }
    }) as PersistenceResult<EntryWindow>
  }

  #waitingCount(runId: string, scope: TrustedScope): number {
    const row = this.#prepare(
      `SELECT COUNT(DISTINCT w.id) AS count
       FROM runtime_waits w
       JOIN runtime_operations o
         ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
       JOIN runtime_governance_run_admissions a
         ON a.run_id = w.run_id AND a.subject_id = ? AND a.domain_id = ?
       JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
         AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
       WHERE w.run_id = ? AND w.actor_id = ? AND w.status = 'open' AND o.input_version = w.input_version`
    ).get(scope.subjectId, scope.domainId, runId, scope.subjectId) as { count: number }
    return Number(row.count)
  }

  async readRunDetail(input: { readonly scope: TrustedScope; readonly runId: string }): Promise<PersistenceResult<RunDetailProjection>> {
    if (!validScope(input.scope) || !nonEmpty(input.runId))
      return failFromError(new PersistenceError('not_found', 'run not found')) as PersistenceResult<RunDetailProjection>
    return this.#txRead(() => {
      const admitted = this.#admittedRun(input.runId, input.scope)
      if (admitted === undefined) throw new PersistenceError('not_found', 'run not found')
      const authorization = publicAuthorizationPayload(this.#db, input.runId)
      return {
        ok: true as const,
        value: {
          run: { ...admitted.row, ...(authorization === undefined ? {} : { authorization_json: JSON.stringify(authorization) }) },
          conversationId: admitted.conversation.id,
          waitingCount: this.#waitingCount(input.runId, input.scope),
        },
      }
    }) as PersistenceResult<RunDetailProjection>
  }

  #runWaitsData(runId: string, scope: TrustedScope): { waits: WaitProjectionRow[]; lastEventSeq: number } {
    const admitted = this.#admittedRun(runId, scope)
    if (admitted === undefined) throw new PersistenceError('not_found', 'run not found')
    const rows = this.#prepare(
      `SELECT ${WAIT_COLS.split(',')
        .map((col) => `w.${col.trim()}`)
        .join(', ')}
       FROM runtime_waits w
       JOIN runtime_operations o
         ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
       WHERE w.run_id = ? AND w.actor_id = ? AND o.actor_id = ?
       ORDER BY w.created_at ASC, w.id ASC`
    ).all(runId, scope.subjectId, scope.subjectId) as unknown as Array<Record<string, unknown>>
    return {
      waits: rows.map((row) => normalizeRow(row) as WaitProjectionRow),
      lastEventSeq: Number(admitted.row.last_event_seq ?? 0),
    }
  }

  async listRunWaits(input: { readonly scope: TrustedScope; readonly runId: string }): Promise<PersistenceResult<ScopedWaitList>> {
    if (!validScope(input.scope) || !nonEmpty(input.runId))
      return failFromError(new PersistenceError('not_found', 'run not found')) as PersistenceResult<ScopedWaitList>
    return this.#txRead(() => ({ ok: true as const, value: this.#runWaitsData(input.runId, input.scope) })) as PersistenceResult<ScopedWaitList>
  }

  async readRunSnapshot(input: { readonly scope: TrustedScope; readonly runId: string }): Promise<PersistenceResult<ScopedRunSnapshot>> {
    if (!validScope(input.scope) || !nonEmpty(input.runId))
      return failFromError(new PersistenceError('not_found', 'run not found')) as PersistenceResult<ScopedRunSnapshot>
    return this.#txRead(() => {
      const admitted = this.#admittedRun(input.runId, input.scope)
      if (admitted === undefined) throw new PersistenceError('not_found', 'run not found')
      const waitsData = this.#runWaitsData(input.runId, input.scope)
      const ops = this.#prepare(
        `SELECT ${OP_COLS.split(',')
          .map((col) => `o.${col.trim()}`)
          .join(', ')}
         FROM runtime_operations o
         WHERE o.run_id = ? AND o.actor_id = ?
         ORDER BY o.created_at ASC, o.id ASC`
      ).all(input.runId, input.scope.subjectId) as unknown as Array<Record<string, unknown>>
      const authorization = publicAuthorizationPayload(this.#db, input.runId)
      return {
        ok: true as const,
        value: {
          run: { ...admitted.row, ...(authorization === undefined ? {} : { authorization_json: JSON.stringify(authorization) }) },
          conversationId: admitted.conversation.id,
          waitingCount: this.#waitingCount(input.runId, input.scope),
          waits: waitsData.waits,
          lastEventSeq: waitsData.lastEventSeq,
          operations: ops.map((row) => normalizeRow(row)),
        },
      }
    }) as PersistenceResult<ScopedRunSnapshot>
  }

  #validateEventReference(event: EventProjectionRow, runId: string, conversationId: string, scope: TrustedScope): boolean {
    if (!PERSISTED_EVENT_TYPES.has(event.type)) return false
    const payload = parsePayload(event.payload)
    if (payload === undefined) return false
    const isObj = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
    const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key))
    const operationRow = (
      id: unknown
    ):
      | {
          tool_call_id: string | null
          tool_name: string
          tool_kind: string
          created_at: string
        }
      | undefined => {
      if (!nonEmpty(id)) return undefined
      return this.#prepare('SELECT tool_call_id, tool_name, tool_kind, created_at FROM runtime_operations WHERE id = ? AND run_id = ? AND actor_id = ?').get(
        id,
        runId,
        scope.subjectId
      ) as
        | {
            tool_call_id: string | null
            tool_name: string
            tool_kind: string
            created_at: string
          }
        | undefined
    }
    const entryExists = (id: unknown): boolean => {
      if (!nonEmpty(id)) return false
      const row = this.#prepare(
        `SELECT 1 FROM runtime_session_entries e
         JOIN runtime_governance_run_admissions a
           ON a.run_id = e.run_id AND a.conversation_id = e.conversation_id AND a.subject_id = ? AND a.domain_id = ?
         JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
           AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
         WHERE e.id = ? AND e.run_id = ? AND e.conversation_id = ? AND e.actor_id = a.subject_id`
      ).get(scope.subjectId, scope.domainId, id, runId, conversationId)
      return row !== undefined
    }
    const OPERATION_KEYS = [
      'id',
      'runId',
      'toolName',
      'toolKind',
      'toolCallId',
      'riskLevel',
      'status',
      'inputVersion',
      'argsSummary',
      'argsDigest',
      'createdAt',
      'updatedAt',
      'waitId',
      'decisionId',
      'decisionActorId',
      'outcome',
    ] as const
    const WAIT_KEYS = [
      'id',
      'runId',
      'operationId',
      'toolName',
      'kind',
      'status',
      'inputVersion',
      'createdAt',
      'expiresAt',
      'resolvedAt',
      'form',
      'toolKind',
      'riskLevel',
      'summary',
      'argsRedacted',
      'decisionRule',
      'decisionId',
      'card',
    ] as const
    const DECISION_KEYS = ['id', 'waitId', 'operationId', 'inputVersion', 'action', 'actorId', 'actorName', 'decidedAt'] as const
    const SUBMISSION_KEYS = ['id', 'waitId', 'operationId', 'inputVersion', 'operationStatus', 'missing', 'submittedAt', 'submittedBy'] as const
    switch (event.type) {
      case 'run.status': {
        if (!onlyKeys(payload, ['status', 'waitingCount', 'cancelRequestedAt', 'authorization'])) return false
        if (payload.status !== 'queued' && payload.status !== 'running' && payload.status !== 'waiting') return false
        if (typeof payload.waitingCount !== 'number' || !Number.isSafeInteger(payload.waitingCount) || payload.waitingCount < 0) return false
        if (payload.cancelRequestedAt !== undefined && !nonEmpty(payload.cancelRequestedAt)) return false
        if (payload.authorization !== undefined) {
          const auth = payload.authorization
          if (
            !isObj(auth) ||
            !onlyKeys(auth, ['state', 'blockId', 'requestRevision', 'deadline']) ||
            (auth.state !== 'required' && auth.state !== 'accepted') ||
            typeof auth.blockId !== 'string' ||
            !/^blk_[0-9a-f]{32}$/.test(auth.blockId) ||
            typeof auth.requestRevision !== 'number' ||
            !Number.isSafeInteger(auth.requestRevision) ||
            auth.requestRevision < 1 ||
            typeof auth.deadline !== 'string' ||
            Number.isNaN(Date.parse(auth.deadline))
          ) {
            return false
          }
        }
        return true
      }
      case 'run.finished': {
        if (!onlyKeys(payload, ['status', 'answer', 'failure', 'cancelRequestedAt'])) return false
        if (payload.status !== 'completed' && payload.status !== 'failed' && payload.status !== 'cancelled') return false
        if (payload.answer !== undefined && typeof payload.answer !== 'string') return false
        if (payload.cancelRequestedAt !== undefined && !nonEmpty(payload.cancelRequestedAt)) return false
        if (payload.failure !== undefined) {
          if (!isObj(payload.failure) || !onlyKeys(payload.failure, ['code', 'message', 'retryable'])) return false
          if (!nonEmpty(payload.failure.code) || !nonEmpty(payload.failure.message) || typeof payload.failure.retryable !== 'boolean') return false
        }
        return true
      }
      case 'message.completed': {
        if (!onlyKeys(payload, ['entryId', 'messageId', 'text', 'toolCalls'])) return false
        if (!nonEmpty(payload.entryId) || !nonEmpty(payload.messageId) || typeof payload.text !== 'string') return false
        if (!entryExists(payload.entryId)) return false
        if (payload.toolCalls === undefined) return true
        if (!Array.isArray(payload.toolCalls)) return false
        return payload.toolCalls.every((item) => {
          if (!isObj(item) || !onlyKeys(item, ['operationId', 'toolCallId']) || !nonEmpty(item.operationId)) return false
          const row = operationRow(item.operationId)
          if (row === undefined) return false
          return item.toolCallId === undefined || (nonEmpty(item.toolCallId) && row.tool_call_id === item.toolCallId)
        })
      }
      case 'operation.updated': {
        if (!onlyKeys(payload, ['operation']) || !isObj(payload.operation)) return false
        const operation = payload.operation
        if (!onlyKeys(operation, OPERATION_KEYS)) return false
        if (
          !nonEmpty(operation.id) ||
          !nonEmpty(operation.runId) ||
          !nonEmpty(operation.toolName) ||
          !nonEmpty(operation.toolKind) ||
          !nonEmpty(operation.status) ||
          typeof operation.inputVersion !== 'number' ||
          !Number.isSafeInteger(operation.inputVersion) ||
          !nonEmpty(operation.createdAt) ||
          !nonEmpty(operation.updatedAt) ||
          operation.runId !== runId
        ) {
          return false
        }
        const row = operationRow(operation.id)
        if (row === undefined) return false
        if (row.tool_name !== operation.toolName || row.tool_kind !== operation.toolKind || row.created_at !== operation.createdAt) {
          return false
        }
        if (row.tool_call_id !== null && operation.toolCallId !== row.tool_call_id) return false
        if (operation.toolCallId !== undefined && (!nonEmpty(operation.toolCallId) || row.tool_call_id !== operation.toolCallId)) return false
        return true
      }
      case 'wait.opened':
      case 'wait.closed': {
        if (!onlyKeys(payload, ['wait']) || !isObj(payload.wait)) return false
        const wait = payload.wait
        if (!onlyKeys(wait, WAIT_KEYS)) return false
        if (
          !nonEmpty(wait.id) ||
          !nonEmpty(wait.runId) ||
          !nonEmpty(wait.operationId) ||
          !nonEmpty(wait.toolName) ||
          !nonEmpty(wait.status) ||
          !nonEmpty(wait.createdAt) ||
          !nonEmpty(wait.expiresAt) ||
          typeof wait.inputVersion !== 'number' ||
          !Number.isSafeInteger(wait.inputVersion) ||
          (wait.kind !== 'input' && wait.kind !== 'approval') ||
          wait.runId !== runId
        ) {
          return false
        }
        const row = this.#prepare(
          `SELECT w.operation_id, w.run_id, w.tool_name, w.kind, o.tool_call_id, o.actor_id
           FROM runtime_waits w JOIN runtime_operations o
             ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
           WHERE w.id = ? AND w.run_id = ? AND w.actor_id = ?`
        ).get(wait.id, runId, scope.subjectId) as
          | {
              operation_id: string
              run_id: string
              tool_name: string
              kind: string
              tool_call_id: string | null
              actor_id: string
            }
          | undefined
        if (row === undefined) return false
        if (row.operation_id !== wait.operationId || row.run_id !== wait.runId || row.tool_name !== wait.toolName || row.kind !== wait.kind) {
          return false
        }
        return event.type === 'wait.opened' ? wait.status === 'open' : wait.status !== 'open'
      }
      case 'decision.recorded': {
        if (!onlyKeys(payload, ['decision']) || !isObj(payload.decision)) return false
        const decision = payload.decision
        if (!onlyKeys(decision, DECISION_KEYS)) return false
        if (
          !nonEmpty(decision.id) ||
          !nonEmpty(decision.waitId) ||
          !nonEmpty(decision.operationId) ||
          !nonEmpty(decision.actorId) ||
          !nonEmpty(decision.decidedAt) ||
          typeof decision.inputVersion !== 'number' ||
          !Number.isSafeInteger(decision.inputVersion) ||
          (decision.action !== 'approve' && decision.action !== 'reject')
        ) {
          return false
        }
        if (decision.actorName !== undefined && !nonEmpty(decision.actorName)) return false
        const row = this.#prepare(
          `SELECT w.id AS wait_id, w.operation_id, w.input_version, d.action, d.actor_id
           FROM runtime_decisions d
           JOIN runtime_waits w ON w.id = d.wait_id AND w.run_id = d.run_id
           JOIN runtime_operations o ON o.id = w.operation_id AND o.run_id = w.run_id AND o.actor_id = w.actor_id
           WHERE d.id = ? AND d.run_id = ? AND w.actor_id = ?`
        ).get(decision.id, runId, scope.subjectId) as
          { wait_id: string; operation_id: string; input_version: number; action: string; actor_id: string } | undefined
        return (
          row !== undefined &&
          row.wait_id === decision.waitId &&
          row.operation_id === decision.operationId &&
          row.input_version === decision.inputVersion &&
          row.action === decision.action &&
          row.actor_id === decision.actorId
        )
      }
      case 'input.submitted': {
        if (!onlyKeys(payload, ['submission']) || !isObj(payload.submission)) return false
        const submission = payload.submission
        if (!onlyKeys(submission, SUBMISSION_KEYS)) return false
        if (
          !nonEmpty(submission.id) ||
          !nonEmpty(submission.waitId) ||
          !nonEmpty(submission.operationId) ||
          !nonEmpty(submission.submittedAt) ||
          !nonEmpty(submission.submittedBy) ||
          typeof submission.inputVersion !== 'number' ||
          !Number.isSafeInteger(submission.inputVersion) ||
          (submission.operationStatus !== 'awaiting_input' && submission.operationStatus !== 'awaiting_approval' && submission.operationStatus !== 'ready')
        ) {
          return false
        }
        if (submission.missing !== undefined) {
          if (!Array.isArray(submission.missing) || !submission.missing.every((item) => nonEmpty(item))) return false
        }
        const row = this.#prepare(
          `SELECT s.wait_id, s.operation_id, s.input_version, s.operation_status, s.submitted_by
           FROM runtime_input_submissions s
           JOIN runtime_waits w ON w.id = s.wait_id AND w.run_id = s.run_id AND w.operation_id = s.operation_id
           JOIN runtime_operations o ON o.id = s.operation_id AND o.run_id = s.run_id AND o.actor_id = w.actor_id
           WHERE s.id = ? AND s.run_id = ? AND w.actor_id = ?`
        ).get(submission.id, runId, scope.subjectId) as
          { wait_id: string; operation_id: string; input_version: number; operation_status: string; submitted_by: string } | undefined
        return (
          row !== undefined &&
          row.wait_id === submission.waitId &&
          row.operation_id === submission.operationId &&
          row.input_version === submission.inputVersion &&
          row.operation_status === submission.operationStatus &&
          row.submitted_by === submission.submittedBy
        )
      }
      case 'entry.appended': {
        if (!onlyKeys(payload, ['entryId', 'seq', 'kind'])) return false
        if (!nonEmpty(payload.entryId) || typeof payload.seq !== 'number' || !Number.isSafeInteger(payload.seq) || payload.seq < 1) return false
        if (
          payload.kind !== 'user_input' &&
          payload.kind !== 'assistant_message' &&
          payload.kind !== 'tool_result' &&
          payload.kind !== 'system_revision' &&
          payload.kind !== 'summary'
        ) {
          return false
        }
        const row = this.#prepare(
          `SELECT e.seq, e.kind FROM runtime_session_entries e
           JOIN runtime_governance_run_admissions a
             ON a.run_id = e.run_id AND a.conversation_id = e.conversation_id AND a.subject_id = ? AND a.domain_id = ?
           JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
             AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
           WHERE e.id = ? AND e.run_id = ? AND e.conversation_id = ? AND e.actor_id = a.subject_id`
        ).get(scope.subjectId, scope.domainId, payload.entryId, runId, conversationId) as { seq: number; kind: string } | undefined
        return row !== undefined && Number(row.seq) === payload.seq && row.kind === payload.kind
      }
      case 'ui.navigate.issued': {
        if (!onlyKeys(payload, ['operationId', 'toolCallId', 'route', 'query'])) return false
        if (!nonEmpty(payload.operationId) || !nonEmpty(payload.route)) return false
        const row = operationRow(payload.operationId)
        if (row === undefined) return false
        if (payload.toolCallId !== undefined && (!nonEmpty(payload.toolCallId) || row.tool_call_id !== payload.toolCallId)) return false
        if (payload.query !== undefined) {
          if (!isObj(payload.query)) return false
          return Object.values(payload.query).every((value) => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
        }
        return true
      }
      default:
        return false
    }
  }

  async readRunEvents(input: {
    readonly scope: TrustedScope
    readonly runId: string
    readonly afterSequence: number
    readonly limit: number
    readonly throughSequence?: number
  }): Promise<PersistenceResult<ScopedEventWindow>> {
    if (
      !validScope(input.scope) ||
      !nonEmpty(input.runId) ||
      !Number.isInteger(input.afterSequence) ||
      input.afterSequence < 0 ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 200
    ) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid events query' } }
    }
    if (input.throughSequence !== undefined && (!Number.isInteger(input.throughSequence) || input.throughSequence < 0)) {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid throughSequence' } }
    }
    return this.#txRead(() => {
      const admitted = this.#admittedRun(input.runId, input.scope)
      if (admitted === undefined) throw new PersistenceError('not_found', 'run not found')
      const lastEventSeq = Number(admitted.row.last_event_seq ?? 0)
      const upper = input.throughSequence === undefined ? lastEventSeq : Math.min(input.throughSequence, lastEventSeq)
      const rows = this.#prepare(
        `SELECT seq, type, at, payload FROM runtime_events
         WHERE run_id = ? AND seq > ? AND seq <= ?
         ORDER BY seq ASC LIMIT ?`
      ).all(input.runId, input.afterSequence, upper, input.limit) as unknown as Array<{ seq: number; type: string; at: string; payload: string }>
      const events: EventProjectionRow[] = rows.map((row) => ({ seq: Number(row.seq), type: row.type, at: row.at, payload: row.payload }))
      let expected = input.afterSequence + 1
      for (const event of events) {
        if (event.seq !== expected) throw new PersistenceError('schema_conflict', 'event sequence gap')
        if (!this.#validateEventReference(event, input.runId, admitted.conversation.id, input.scope)) {
          throw new PersistenceError('schema_conflict', 'invalid event reference')
        }
        expected += 1
      }
      if (events.length < input.limit && upper >= expected) throw new PersistenceError('schema_conflict', 'event sequence gap')
      const status = String(admitted.row.status ?? '')
      return {
        ok: true as const,
        value: {
          events,
          lastEventSeq,
          terminal: TERMINAL_RUN_STATUSES.has(status),
        },
      }
    }) as PersistenceResult<ScopedEventWindow>
  }

  async checkTransientOperation(input: {
    readonly scope: TrustedScope
    readonly runId: string
    readonly operationId: string
    readonly toolCallId: string
  }): Promise<PersistenceResult<true>> {
    if (!validScope(input.scope) || !nonEmpty(input.operationId) || !nonEmpty(input.toolCallId))
      return failFromError(new PersistenceError('not_found', 'operation not found')) as PersistenceResult<true>
    return this.#txRead(() => {
      const admitted = this.#admittedRun(input.runId, input.scope)
      if (admitted === undefined) throw new PersistenceError('not_found', 'run not found')
      const row = this.#prepare(
        `SELECT 1 FROM runtime_operations
         WHERE id = ? AND run_id = ? AND actor_id = ? AND tool_call_id = ?`
      ).get(input.operationId, input.runId, input.scope.subjectId, input.toolCallId)
      if (row === undefined) throw new PersistenceError('not_found', 'operation not found')
      return { ok: true as const, value: true as const }
    }) as PersistenceResult<true>
  }

  async readCommittedContextInputs(input: {
    readonly scope: TrustedScope
    readonly runId: string
    readonly conversationId: ConversationId
    readonly purpose: 'model-context'
  }): Promise<PersistenceResult<CommittedContextInputs>> {
    if (!validScope(input.scope) || !nonEmpty(input.runId) || !nonEmpty(input.conversationId) || input.purpose !== 'model-context') {
      return { ok: false, failure: { kind: 'invalid-precondition', message: 'invalid context query' } }
    }
    return this.#txRead(() => {
      const admitted = this.#admittedRun(input.runId, input.scope)
      if (admitted === undefined || admitted.conversation.id !== input.conversationId) throw new PersistenceError('not_found', 'run not found')
      const rows = this.#prepare(
        `SELECT e.id, e.seq, e.kind, e.run_id, e.created_at,
                e.user_text, e.assistant_text, e.assistant_tool_calls,
                e.tool_operation_id, e.tool_status, e.tool_text, e.tool_truncated, e.tool_is_error,
                e.tool_code, e.tool_chart, e.tool_user_supplied_inputs
         FROM runtime_session_entries e
         JOIN runtime_governance_run_admissions a
           ON a.run_id = e.run_id AND a.conversation_id = e.conversation_id
          AND a.subject_id = ? AND a.domain_id = ?
         JOIN runtime_runs r ON r.id = a.run_id AND r.actor_id = a.subject_id
           AND (r.conversation_id IS NULL OR r.conversation_id = a.conversation_id)
         WHERE e.conversation_id = ? AND e.run_id IS NOT NULL AND e.actor_id = a.subject_id
           AND a.admission_sequence <= ?
         ORDER BY e.seq ASC, e.id ASC`
      ).all(input.scope.subjectId, input.scope.domainId, input.conversationId, admitted.admissionSequence) as unknown as Array<{
        id: string
        seq: number
        kind: string
        run_id: string
        created_at: string
        user_text: string | null
        assistant_text: string | null
        assistant_tool_calls: string | null
        tool_operation_id: string | null
        tool_status: string | null
        tool_text: string | null
        tool_truncated: number | null
        tool_is_error: number | null
        tool_code: string | null
        tool_chart: string | null
        tool_user_supplied_inputs: string | null
      }>
      const entries: CommittedEntry[] = []
      for (const row of rows) {
        if (row.kind !== 'assistant_message' && row.kind !== 'tool_result' && row.kind !== 'user_input') continue
        let toolCallId: string | undefined
        if (row.kind === 'tool_result') {
          const operation = this.#prepare(
            `SELECT o.tool_call_id FROM runtime_session_entries e
             JOIN runtime_operations o
               ON o.id = e.tool_operation_id AND o.run_id = e.run_id AND o.actor_id = e.actor_id
             WHERE e.id = ? AND e.actor_id = ?`
          ).get(row.id, input.scope.subjectId) as { tool_call_id: string | null } | undefined
          if (operation?.tool_call_id !== null && operation?.tool_call_id !== undefined) toolCallId = operation.tool_call_id
        }
        const digest = createHash('sha256')
          .update(
            JSON.stringify([
              row.id,
              row.kind,
              row.seq,
              row.run_id,
              row.created_at,
              row.user_text,
              row.assistant_text,
              row.assistant_tool_calls,
              row.tool_operation_id,
              row.tool_status,
              row.tool_text,
              row.tool_truncated,
              row.tool_is_error,
              row.tool_code,
              row.tool_chart,
              row.tool_user_supplied_inputs,
            ])
          )
          .digest('hex')
        entries.push({
          sequence: Number(row.seq),
          kind: row.kind === 'assistant_message' ? 'assistant' : row.kind === 'tool_result' ? 'tool-result' : 'answer',
          digest,
          runId: row.run_id,
          ...(toolCallId === undefined ? {} : { toolCallId }),
        })
      }
      const lastSequence = entries.length > 0 ? entries[entries.length - 1]!.sequence : 0
      return {
        ok: true as const,
        value: {
          runId: input.runId,
          scope: input.scope,
          committedEntries: entries,
          lastSequence,
        } satisfies CommittedContextInputs,
      }
    }) as PersistenceResult<CommittedContextInputs>
  }

  async inspectRecovery(input: { readonly scope: TrustedScope; readonly runId: string }): Promise<PersistenceResult<RecoveryFact>> {
    if (!validScope(input.scope) || !nonEmpty(input.runId))
      return failFromError(new PersistenceError('not_found', 'run not found')) as PersistenceResult<RecoveryFact>
    return this.#txRead(() => {
      const admitted = this.#admittedRun(input.runId, input.scope)
      if (admitted === undefined) throw new PersistenceError('not_found', 'run not found')
      return { ok: true as const, value: { runId: input.runId, admitted: true as const } }
    }) as PersistenceResult<RecoveryFact>
  }

  subscribeRunCommits(input: { readonly scope: TrustedScope; readonly runId: string }, listener: Listener): () => void {
    if (this.#closed) throw new PersistenceError('schema_conflict', 'governance store is closed')
    if (typeof input !== 'object' || input === null || !validScope(input.scope) || !nonEmpty(input.runId) || typeof listener !== 'function') {
      throw new PersistenceError('invalid_input', 'invalid commit subscription')
    }
    this.#healthy()
    const admitted = this.#session.read(() => this.#admittedRun(input.runId, input.scope))
    if (admitted === undefined) throw new PersistenceError('not_found', 'run not found')
    const stored: StoredListener = { scope: input.scope, runId: input.runId, listener }
    let set = this.#listeners.get(input.runId)
    if (set === undefined) {
      set = new Set()
      this.#listeners.set(input.runId, set)
    }
    set.add(stored)
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.#listeners.get(input.runId)
      if (current === undefined) return
      current.delete(stored)
      if (current.size === 0) this.#listeners.delete(input.runId)
    }
  }
}
