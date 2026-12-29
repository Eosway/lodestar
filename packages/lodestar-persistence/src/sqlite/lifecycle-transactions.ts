import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ApprovalBinding,
  AuditFact,
  AuthorizationClosureCondition,
  AuthorizationDeadlineResolution,
  AuthorizationFinalizeInput,
  AuthorizationFinalizeResult,
  AuthorizationResumeReceipt,
  AuthorizationResumeReceiptRecord,
  AuthorizationRoundFact,
  PublicAuthorizationProjection,
  ClaimRunInput,
  ClaimRunResult,
  CommandReceipt,
  CommitTurnInput,
  CommitTurnResult,
  CommittedEvent,
  ConsumeWriteDispatchInput,
  ConsumeWriteDispatchResult,
  ContentDigest,
  ExecutionOwner,
  FinalizeRunInput,
  FinalizeRunResult,
  LifecyclePersistence,
  LifecycleRunState,
  LifecycleWaitSpec,
  ModelContextBody,
  ModelContextBodyInput,
  OperationResultFact,
  PendingVerificationFact,
  PendingVerificationInput,
  PersistenceFailure,
  PersistenceResult,
  RecordAuthorizationBlockInput,
  RecordBatchPlanInput,
  RecordBatchPlanResult,
  RecordCancellationInput,
  RecordCancellationResult,
  RecordOrdinaryResultInput,
  RecordOrdinaryResultResult,
  RecordVerificationEvidenceInput,
  RecordVerificationEvidenceResult,
  RecordWaitInput,
  RecordWaitResult,
  RecordWriteOutcomeInput,
  RecordWriteOutcomeResult,
  RecoveryPage,
  RecoveryPageInput,
  ReleaseRunInput,
  ReleaseRunResult,
  ResolveAuthorizationDeadlineInput,
  ResolveWaitInput,
  ResolveWaitResult,
  ResumeAuthorizationInput,
  RunFact,
  TrustedScope,
  VerificationCleanupFact,
  WaitFact,
  WriteDispatchFact,
  WriteOutcomeFact,
} from '@eosway/lodestar-control/persistence'
import type { RecoverSecretInput } from '@eosway/lodestar-control/persistence'
import { secretInputDigest, validSecretInputGeneration, validSecretInputPaths } from './secret-input-binding.js'
import { readSecretInputReceipt } from './wait-input-secret-receipt.js'
import { PersistenceError } from './transactions.js'
import type { SqliteSessionBase } from './transactions.js'
function hashHex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function controlLocalDigest(value: string): string {
  let out = ''
  for (let seed = 0; seed < 8; seed += 1) {
    let hash = 2166136261 ^ Math.imul(seed + 1, 0x9e3779b9)
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    out += (hash >>> 0).toString(16).padStart(8, '0')
  }
  return out
}

export const ORDINARY_RECEIPT_INPUT_VERSION = 1
export const ORDINARY_RECEIPT_INPUT_MAX_BYTES = 16 * 1024

export interface LifecycleOrdinaryReceiptInput {
  readonly v: 1
  readonly valuesRedacted: Readonly<Record<string, unknown>>
}

export interface LifecycleOrdinaryReceiptCaptureInput {
  readonly operationId: string
  readonly waitId: string
  readonly inputRevision: number
  readonly fields: readonly unknown[]
  readonly secretFieldPaths: readonly string[]
  readonly values: Readonly<Record<string, unknown>>
}

export interface LifecycleOrdinaryReceiptFormatInput {
  readonly operationId: string
  readonly inputVersion: number
  readonly secretFieldPaths: readonly string[]
  readonly submissions: readonly { readonly inputVersion: number; readonly valuesRedacted: unknown }[]
}

export interface LifecycleOrdinaryReceiptCodec {
  captureSubmission(input: LifecycleOrdinaryReceiptCaptureInput): LifecycleOrdinaryReceiptInput | undefined
  formatMetadata(input: LifecycleOrdinaryReceiptFormatInput): string | undefined
}

export interface LifecycleTxContext {
  readonly db: DatabaseSync
  readonly session: SqliteSessionBase
  readonly ordinaryReceiptCodec?: LifecycleOrdinaryReceiptCodec
  healthy(): void
}

export class LifecycleRollback extends Error {
  readonly failure: PersistenceFailure
  constructor(failure: PersistenceFailure) {
    super(failure.message)
    this.failure = failure
  }
}

export function lifecycleFail(kind: PersistenceFailure['kind'], message: string): never {
  throw new LifecycleRollback({ kind, message })
}

function mapError(error: unknown): PersistenceFailure {
  if (error instanceof LifecycleRollback) return error.failure
  if (error instanceof PersistenceError) {
    switch (error.code) {
      case 'not_found':
        return { kind: 'not-found', message: error.message }
      case 'invalid_input':
        return { kind: 'invalid-precondition', message: error.message }
      case 'conflict':
      case 'store_busy':
        return { kind: 'conflict', message: error.message }
      default:
        return { kind: 'storage-failure', message: error.message }
    }
  }
  return { kind: 'storage-failure', message: error instanceof Error ? error.message : 'storage failure' }
}

function readResult<T>(ctx: LifecycleTxContext, fn: () => T): Promise<PersistenceResult<T>> {
  try {
    ctx.healthy()
    return Promise.resolve({ ok: true, value: ctx.session.read(fn) })
  } catch (error) {
    return Promise.resolve({ ok: false, failure: mapError(error) })
  }
}

function writeResult<T>(ctx: LifecycleTxContext, fn: () => T): Promise<PersistenceResult<T>> {
  try {
    ctx.healthy()
    return Promise.resolve({ ok: true, value: ctx.session.write(fn) })
  } catch (error) {
    return Promise.resolve({ ok: false, failure: mapError(error) })
  }
}

export type DbRow = Record<string, unknown>
export const LIFECYCLE_AUDIT_REASONS = new Set([
  'authority-unavailable',
  'context-lost',
  'expired',
  'revoked',
  'resumed',
  'determinate-result',
  'user-cancelled',
  'completed',
  'failed',
])
export const LIFECYCLE_AUDIT_KINDS = new Set([
  'authorization.blocked',
  'authorization.resumed',
  'authorization.deadline-expired',
  'authorization.determinate',
  'authorization.revoked',
  'run.cancelled',
  'run.finalized',
])

export function isoAt(ms: number): string {
  return new Date(ms).toISOString()
}

export function epochOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string') return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function rowOf(value: unknown): DbRow {
  return value as DbRow
}

export function textOf(row: DbRow, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') lifecycleFail('storage-failure', `missing text column ${key}`)
  return value
}

export function maybeText(row: DbRow, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' ? value : undefined
}

export function numberOf(row: DbRow, key: string): number {
  const value = row[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) lifecycleFail('storage-failure', `missing numeric column ${key}`)
  return value
}

function assertNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) lifecycleFail('invalid-precondition', `invalid ${label}`)
  return value
}

function assertDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) lifecycleFail('invalid-precondition', `invalid ${label}`)
  return value
}

function assertEpoch(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) lifecycleFail('invalid-precondition', `invalid ${label}`)
  return value
}

function assertRevision(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) lifecycleFail('invalid-precondition', `invalid ${label}`)
  return value
}

function assertOwner(owner: ExecutionOwner | undefined, label = 'owner'): void {
  if (owner === undefined) lifecycleFail('invalid-precondition', `missing ${label}`)
  assertNonEmpty(owner.instanceId, `${label}.instanceId`)
  if (!Number.isSafeInteger(owner.epoch) || owner.epoch < 1) lifecycleFail('invalid-precondition', `invalid ${label}.epoch`)
}

export interface AdmittedRun {
  readonly run: DbRow
  readonly admission: DbRow
  readonly lifecycle: DbRow
  readonly row: DbRow
  readonly conversationId: string
  readonly subjectId: string
  readonly domainId: string
  readonly actorId: string
  readonly admissionSequence: number
  readonly routesJson: string | null
  readonly owner: ExecutionOwner | null
}

export function loadAdmittedRun(db: DatabaseSync, scope: TrustedScope, runId: string): AdmittedRun {
  const row = db
    .prepare(
      `SELECT r.*,
              a.conversation_id AS logical_conversation_id,
              a.admission_sequence,
              a.subject_id AS admission_subject_id,
              a.domain_id AS admission_domain_id,
              c.actor_id AS conversation_actor_id,
              c.origin AS conversation_origin,
              l.routes_json AS lifecycle_routes_json,
              l.owner_instance AS lifecycle_owner_instance,
              l.owner_epoch AS lifecycle_owner_epoch,
              l.run_id AS lifecycle_run_id
       FROM runtime_runs r
       JOIN runtime_governance_run_admissions a ON a.run_id = r.id
       JOIN runtime_governance_conversation_scopes s
         ON s.conversation_id = a.conversation_id AND s.subject_id = a.subject_id AND s.domain_id = a.domain_id
       JOIN runtime_conversations c ON c.id = a.conversation_id
       LEFT JOIN runtime_lifecycle_runs l ON l.run_id = r.id
       WHERE r.id = ?`
    )
    .get(runId)
  if (row === undefined) lifecycleFail('not-found', 'run not found')
  const record = rowOf(row)
  if (
    record.admission_subject_id !== scope.subjectId ||
    record.admission_domain_id !== scope.domainId ||
    record.conversation_actor_id !== scope.subjectId ||
    record.conversation_origin !== 'product' ||
    record.actor_id !== scope.subjectId ||
    record.lifecycle_run_id !== runId
  ) {
    lifecycleFail('not-found', 'run not found')
  }
  if (record.conversation_id !== null && record.conversation_id !== record.logical_conversation_id) {
    lifecycleFail('storage-failure', 'lifecycle run conversation mismatch')
  }
  const ownerInstance = maybeText(record, 'lifecycle_owner_instance')
  const ownerEpoch = typeof record.lifecycle_owner_epoch === 'number' ? record.lifecycle_owner_epoch : null
  const owner = ownerInstance !== undefined && ownerEpoch !== null ? { instanceId: ownerInstance, epoch: ownerEpoch } : null
  return {
    run: record,
    admission: record,
    lifecycle: record,
    row: record,
    conversationId: textOf(record, 'logical_conversation_id'),
    subjectId: textOf(record, 'admission_subject_id'),
    domainId: textOf(record, 'admission_domain_id'),
    actorId: textOf(record, 'conversation_actor_id'),
    admissionSequence: numberOf(record, 'admission_sequence'),
    routesJson: maybeText(record, 'lifecycle_routes_json') ?? null,
    owner,
  }
}

function assertOwnerMatches(admitted: AdmittedRun, owner: ExecutionOwner): void {
  if (admitted.owner === null || admitted.owner.instanceId !== owner.instanceId || admitted.owner.epoch !== owner.epoch) {
    lifecycleFail('invalid-precondition', 'owner mismatch')
  }
}

function assertCheckpoint(admitted: AdmittedRun, expected: number): void {
  if (numberOf(admitted.run, 'checkpoint_revision') !== expected) {
    lifecycleFail('invalid-precondition', 'checkpoint revision mismatch')
  }
}

function runIsTerminal(admitted: AdmittedRun): boolean {
  const status = textOf(admitted.run, 'status')
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function assertRunOpen(admitted: AdmittedRun): void {
  if (runIsTerminal(admitted)) lifecycleFail('invalid-precondition', 'run is terminal')
  if (maybeText(admitted.run, 'cancel_requested_at') !== undefined) lifecycleFail('invalid-precondition', 'run is cancelled')
}

function openWaitCount(db: DatabaseSync, runId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'`).get(runId)
  return Number(rowOf(row).count ?? 0)
}

function nextEntrySequence(db: DatabaseSync, conversationId: string): number {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM runtime_session_entries WHERE conversation_id = ?').get(conversationId)
  return Number(rowOf(row).next)
}

function appendEvent(ctx: LifecycleTxContext, runId: string, type: string, atIso: string, payload: Record<string, unknown>): CommittedEvent {
  const { seq } = ctx.session.appendRunEvent(runId, type, atIso, payload)
  const scopeRow = rowOf(ctx.db.prepare('SELECT subject_id, domain_id, conversation_id FROM runtime_governance_run_admissions WHERE run_id = ?').get(runId))
  return {
    id: `evt_${runId}_${seq}`,
    scope: { subjectId: textOf(scopeRow, 'subject_id'), domainId: textOf(scopeRow, 'domain_id') },
    conversationId: textOf(scopeRow, 'conversation_id'),
    runId,
    sequence: seq,
    kind: type,
    committedAt: epochOf(atIso),
  }
}

function appendRunStatus(
  ctx: LifecycleTxContext,
  runId: string,
  admitted: AdmittedRun,
  status: 'queued' | 'running' | 'waiting',
  atIso: string,
  includeCancelRequested = false,
  authorizationOverride?: PublicAuthorizationProjection | null
): CommittedEvent {
  const payload: Record<string, unknown> = {
    status,
    waitingCount: openWaitCount(ctx.db, runId),
  }
  const cancelRequestedAt = maybeText(admitted.run, 'cancel_requested_at')
  if (includeCancelRequested && cancelRequestedAt !== undefined) payload.cancelRequestedAt = cancelRequestedAt
  const authorization =
    authorizationOverride === undefined ? publicAuthorizationProjection(ctx.db, runId) : authorizationOverride === null ? undefined : authorizationOverride
  if (authorization !== undefined) {
    payload.authorization = {
      state: authorization.state,
      blockId: authorization.blockId,
      requestRevision: authorization.requestRevision,
      deadline: isoAt(authorization.deadline),
    }
  }
  return appendEvent(ctx, runId, 'run.status', atIso, payload)
}

function updateRunCheckpoint(ctx: LifecycleTxContext, admitted: AdmittedRun, nextRevision: number, atIso: string, expectedCurrent?: number): void {
  const current = numberOf(admitted.run, 'checkpoint_revision')
  if (expectedCurrent !== undefined && current !== expectedCurrent) lifecycleFail('invalid-precondition', 'checkpoint revision mismatch')
  const result = ctx.db
    .prepare('UPDATE runtime_runs SET checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?')
    .run(nextRevision, atIso, textOf(admitted.run, 'id'), current)
  if (Number(result.changes) !== 1) lifecycleFail('conflict', 'concurrent run checkpoint update')
  ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextRevision
}

function statusForFact(status: string): RunFact['state'] {
  switch (status) {
    case 'queued':
      return 'accepted'
    case 'running':
      return 'running'
    case 'waiting':
      return 'waiting'
    case 'completed':
      return 'finished'
    case 'failed':
      return 'finished'
    case 'cancelled':
      return 'cancelled'
    default:
      lifecycleFail('storage-failure', `invalid persisted run status ${status}`)
  }
}

export function mapRunFact(admitted: AdmittedRun, sequence = 0): RunFact {
  const status = textOf(admitted.run, 'status')
  const factStatus = statusForFact(status)
  const answer = maybeText(admitted.run, 'answer')
  const failureCode = maybeText(admitted.run, 'failure_code')
  const failureMessage = maybeText(admitted.run, 'failure_message')
  const failureRetryable = admitted.run.failure_retryable
  const base: RunFact = {
    id: textOf(admitted.run, 'id'),
    conversationId: admitted.conversationId,
    scope: { subjectId: admitted.subjectId, domainId: admitted.domainId },
    state: factStatus,
    admissionSequence: admitted.admissionSequence,
    checkpointRevision: numberOf(admitted.run, 'checkpoint_revision'),
    createdAt: epochOf(admitted.run.created_at),
    ...(admitted.owner !== null ? { owner: admitted.owner } : {}),
    ...(status === 'completed' ? { terminalOutcome: 'completed' as const } : {}),
    ...(status === 'failed' ? { terminalOutcome: 'failed' as const } : {}),
    ...(status === 'cancelled' ? { terminalOutcome: 'cancelled' as const } : {}),
    ...(answer !== undefined ? { finalAnswer: answer } : {}),
  }
  void failureCode
  void failureMessage
  void failureRetryable
  void sequence
  return base
}

export function mapWaitFact(row: DbRow, scope: TrustedScope = { subjectId: '', domainId: '' }): WaitFact {
  const kind = textOf(row, 'kind') === 'approval' ? 'confirmation' : 'input'
  const rawStatus = textOf(row, 'status')
  const state: WaitFact['state'] = rawStatus === 'open' ? 'open' : rawStatus === 'expired' ? 'expired' : 'resolved'
  const resolvedAt = maybeText(row, 'resolved_at')
  return {
    id: textOf(row, 'id'),
    scope,
    runId: textOf(row, 'run_id'),
    operationId: textOf(row, 'operation_id'),
    kind,
    state,
    inputRevision: numberOf(row, 'input_version'),
    waitSequence: 1,
    createdAt: epochOf(row.created_at),
    deadline: epochOf(row.expires_at),
    ...(resolvedAt !== undefined ? { resolvedAt: epochOf(resolvedAt) } : {}),
  }
}

export function waitView(db: DatabaseSync, waitId: string): Record<string, unknown> {
  const row = rowOf(
    db
      .prepare(
        `SELECT id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind,
                risk_level, created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id
         FROM runtime_waits WHERE id = ?`
      )
      .get(waitId)
  )
  const base: Record<string, unknown> = {
    id: textOf(row, 'id'),
    runId: textOf(row, 'run_id'),
    operationId: textOf(row, 'operation_id'),
    toolName: textOf(row, 'tool_name'),
    inputVersion: numberOf(row, 'input_version'),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.resolved_at === null ? {} : { resolvedAt: row.resolved_at }),
  }
  if (row.kind === 'input') {
    const form = typeof row.form_json === 'string' ? (JSON.parse(row.form_json) as unknown) : { missing: [], fields: [] }
    return { ...base, kind: 'input', status: row.status, form }
  }
  const card = typeof row.card_json === 'string' ? (JSON.parse(row.card_json) as unknown) : undefined
  return {
    ...base,
    kind: 'approval',
    status: row.status,
    toolKind: row.tool_kind,
    riskLevel: row.risk_level,
    summary: row.summary ?? '',
    argsRedacted: typeof row.args_redacted === 'string' ? (JSON.parse(row.args_redacted) as unknown) : {},
    decisionRule: 'single_actor',
    ...(row.decision_id === null ? {} : { decisionId: row.decision_id }),
    ...(card === undefined ? {} : { card }),
  }
}

export function operationView(db: DatabaseSync, operationId: string): Record<string, unknown> {
  const row = rowOf(
    db
      .prepare(
        `SELECT id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, args_summary,
                args_digest, execution_args, outcome_kind, outcome_outbound, outcome_code, outcome_reason,
                outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_elapsed_ms,
                outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, tool_call_id, created_at, updated_at
         FROM runtime_operations WHERE id = ?`
      )
      .get(operationId)
  )
  let argsSummary: unknown = null
  if (typeof row.args_summary === 'string') {
    try {
      const parsed = JSON.parse(row.args_summary) as unknown
      argsSummary = parsed
    } catch {
      argsSummary = null
    }
  }
  const view: Record<string, unknown> = {
    id: textOf(row, 'id'),
    runId: textOf(row, 'run_id'),
    toolName: textOf(row, 'tool_name'),
    toolKind: textOf(row, 'tool_kind'),
    status: textOf(row, 'status'),
    inputVersion: numberOf(row, 'input_version'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (typeof row.tool_call_id === 'string') view.toolCallId = row.tool_call_id
  if (typeof row.risk_level === 'string') view.riskLevel = row.risk_level
  if (argsSummary !== null && typeof argsSummary === 'object' && !Array.isArray(argsSummary)) view.argsSummary = argsSummary
  if (typeof row.current_wait_id === 'string') view.waitId = row.current_wait_id
  if (typeof row.decision_id === 'string') view.decisionId = row.decision_id
  if (typeof row.decision_actor_id === 'string') view.decisionActorId = row.decision_actor_id
  if (typeof row.outcome_kind === 'string') {
    if (row.outcome_kind === 'succeeded') view.outcome = { kind: 'succeeded', outbound: row.outcome_outbound === 1 }
    else if (row.outcome_kind === 'failed') {
      view.outcome = {
        kind: 'failed',
        outbound: row.outcome_outbound === 1,
        code: typeof row.outcome_code === 'string' ? row.outcome_code : 'OPERATION_FAILED',
        message: typeof row.outcome_reason === 'string' ? row.outcome_reason : 'operation failed',
        retryable: row.outcome_retryable === 1,
        ...(typeof row.outcome_audit_id === 'string' ? { auditId: row.outcome_audit_id } : {}),
      }
    } else if (row.outcome_kind === 'rejected') {
      view.outcome = {
        kind: 'rejected',
        outbound: false,
        decisionId: typeof row.outcome_decision_id === 'string' ? row.outcome_decision_id : '',
      }
    } else if (row.outcome_kind === 'expired') {
      view.outcome = {
        kind: 'expired',
        outbound: false,
        waitId: typeof row.outcome_wait_id === 'string' ? row.outcome_wait_id : '',
      }
    } else if (row.outcome_kind === 'cancelled') {
      view.outcome = { kind: 'cancelled', outbound: false }
    } else if (row.outcome_kind === 'unknown') {
      view.outcome = {
        kind: 'unknown',
        outbound: true,
        reason: typeof row.outcome_reason === 'string' ? row.outcome_reason : 'recovery_unconfirmed',
        ...(typeof row.outcome_audit_id === 'string' ? { auditId: row.outcome_audit_id } : {}),
      }
    }
  }
  return view
}

function insertRunAudit(
  ctx: LifecycleTxContext,
  input: {
    runId: string
    kind: string
    source: 'subject' | 'system'
    actorRef: string
    roundId?: string | null
    roundRevision?: number | null
    reason: string
    recordedAt: number
  }
): string {
  if (!LIFECYCLE_AUDIT_KINDS.has(input.kind)) lifecycleFail('invalid-precondition', 'invalid lifecycle audit kind')
  if (!LIFECYCLE_AUDIT_REASONS.has(input.reason)) lifecycleFail('invalid-precondition', 'invalid lifecycle audit reason')
  if (input.source === 'system' && input.actorRef !== 'control') {
    lifecycleFail('invalid-precondition', 'system lifecycle audit actor must be control')
  }
  const id = `audit_${randomUUID()}`
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_run_audit
        (audit_id, run_id, round_id, round_revision, kind, source, actor_ref, reason, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, input.runId, input.roundId ?? null, input.roundRevision ?? null, input.kind, input.source, input.actorRef, input.reason, input.recordedAt)
  return id
}

function insertResultAudit(
  ctx: LifecycleTxContext,
  input: {
    id?: string
    runId: string
    operationId: string
    inputVersion: number
    actorId: string
    toolName: string
    toolKind: string
    riskLevel: string | null
    outbound: boolean
    ok: boolean
    code: string | null
    reason: string | null
    inputHash: string
    argsDigest: string | null
    output: { text: string; isError: boolean; truncated: boolean } | null
    detailsJson?: string
    at: number
  }
): string {
  const id = input.id ?? `audit_${randomUUID()}`
  const atIso = isoAt(input.at)
  ctx.db
    .prepare(
      `INSERT INTO runtime_audit_log
        (id, run_id, operation_id, input_version, decision_id, attempt, actor_id, actor_name, decided_by,
         tool_name, tool_kind, risk_level, outbound, ok, code, reason, http_status, input_hash, args_digest,
         input_json, output_json, details_json, elapsed_ms, wait_ms, capset, capset_version, provider_call_id,
         created_at, at)
       VALUES (?, ?, ?, ?, NULL, 1, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?)`
    )
    .run(
      id,
      input.runId,
      input.operationId,
      input.inputVersion,
      input.actorId,
      input.toolName,
      input.toolKind,
      input.riskLevel,
      input.outbound ? 1 : 0,
      input.ok ? 1 : 0,
      input.code,
      input.reason,
      input.inputHash,
      input.argsDigest,
      input.output === null ? null : JSON.stringify(input.output),
      input.detailsJson ?? null,
      atIso,
      atIso
    )
  return id
}

export const VERIFICATION_RECEIPT_VERSION = 1
export const VERIFICATION_RECEIPT_MAX_BYTES = 4096

export interface VerificationPrivateReceipt {
  readonly v: 1
  readonly auditId: string
  readonly eventSequence: number
  readonly checkpointRevision: number
  readonly inputConclusion: 'succeeded' | 'failed' | 'unknown'
  readonly matchedOperation: boolean
  readonly receipt: { readonly id: string; readonly commandId: string; readonly requestDigest: string }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
}

function isHexDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function hasDuplicateJsonKeys(raw: string): boolean {
  let index = 0
  const length = raw.length
  const skipWhitespace = (): void => {
    while (index < length && (raw[index] === ' ' || raw[index] === '\n' || raw[index] === '\r' || raw[index] === '\t')) index += 1
  }
  const readString = (): string => {
    index += 1
    let out = ''
    while (index < length) {
      const char = raw[index]!
      if (char === '"') {
        index += 1
        return out
      }
      if (char === '\\') {
        index += 1
        const escape = raw[index]!
        if (escape === 'u') {
          out += String.fromCharCode(Number.parseInt(raw.slice(index + 1, index + 5), 16))
          index += 5
        } else {
          out += escape
          index += 1
        }
        continue
      }
      out += char
      index += 1
    }
    return out
  }
  const readValue = (): boolean => {
    skipWhitespace()
    const char = raw[index]
    if (char === '{') {
      index += 1
      const seen = new Set<string>()
      let duplicate = false
      skipWhitespace()
      if (raw[index] === '}') {
        index += 1
        return false
      }
      while (index < length) {
        skipWhitespace()
        if (raw[index] !== '"') return duplicate
        const key = readString()
        if (seen.has(key)) duplicate = true
        seen.add(key)
        skipWhitespace()
        if (raw[index] !== ':') return duplicate
        index += 1
        if (readValue()) duplicate = true
        skipWhitespace()
        if (raw[index] === ',') {
          index += 1
          continue
        }
        if (raw[index] === '}') {
          index += 1
          break
        }
        return duplicate
      }
      return duplicate
    }
    if (char === '[') {
      index += 1
      let duplicate = false
      skipWhitespace()
      if (raw[index] === ']') {
        index += 1
        return false
      }
      while (index < length) {
        if (readValue()) duplicate = true
        skipWhitespace()
        if (raw[index] === ',') {
          index += 1
          continue
        }
        if (raw[index] === ']') index += 1
        break
      }
      return duplicate
    }
    if (char === '"') {
      readString()
      return false
    }
    while (index < length && !',}] \n\r\t'.includes(raw[index]!)) index += 1
    return false
  }
  return readValue()
}

export interface PlannedAssistantCallSnapshot {
  readonly toolCallId: string
  readonly operationId: string
  readonly toolName: string
  readonly toolKind: string
  readonly arguments: Record<string, unknown>
}

export interface PlannedAssistantSnapshot {
  readonly v: 1
  readonly createdAt: number
  readonly calls: readonly PlannedAssistantCallSnapshot[]
}

const PLANNED_ASSISTANT_MAX_CREATED_AT = 8_640_000_000_000_000
const PLANNED_CALL_KEYS = ['toolCallId', 'operationId', 'toolName', 'toolKind', 'arguments'] as const

/** Private exact parser for the immutable planned-assistant snapshot stored on one batch row. */
export function parsePlannedAssistantSnapshot(
  raw: unknown,
  callCount: number
): { readonly ok: true; readonly snapshot: PlannedAssistantSnapshot } | { readonly ok: false } {
  if (typeof raw !== 'string' || !Number.isSafeInteger(callCount) || callCount < 1 || callCount > 256) return { ok: false }
  if (hasDuplicateJsonKeys(raw)) return { ok: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false }
  }
  if (!isPlainRecord(parsed)) return { ok: false }
  if (JSON.stringify(parsed) !== raw) return { ok: false }
  if (!hasExactKeys(parsed, ['v', 'createdAt', 'calls'])) return { ok: false }
  if (parsed.v !== 1 || !Number.isSafeInteger(parsed.createdAt)) return { ok: false }
  const createdAt = parsed.createdAt as number
  if (createdAt < 0 || createdAt > PLANNED_ASSISTANT_MAX_CREATED_AT) return { ok: false }
  if (!Array.isArray(parsed.calls) || parsed.calls.length !== callCount) return { ok: false }
  const calls: PlannedAssistantCallSnapshot[] = []
  const seenCallIds = new Set<string>()
  const seenOperationIds = new Set<string>()
  for (const item of parsed.calls) {
    if (!isPlainRecord(item) || !hasExactKeys(item, PLANNED_CALL_KEYS)) return { ok: false }
    const { toolCallId, operationId, toolName, toolKind, arguments: args } = item
    if (
      typeof toolCallId !== 'string' ||
      toolCallId.trim().length === 0 ||
      typeof operationId !== 'string' ||
      operationId.trim().length === 0 ||
      typeof toolName !== 'string' ||
      toolName.trim().length === 0 ||
      typeof toolKind !== 'string' ||
      toolKind.trim().length === 0 ||
      !isPlainRecord(args)
    ) {
      return { ok: false }
    }
    if (seenCallIds.has(toolCallId) || seenOperationIds.has(operationId)) return { ok: false }
    seenCallIds.add(toolCallId)
    seenOperationIds.add(operationId)
    calls.push({ toolCallId, operationId, toolName, toolKind, arguments: args })
  }
  return { ok: true, snapshot: { v: 1, createdAt, calls } }
}

export function parseVerificationPrivateReceipt(raw: string): { readonly ok: true; readonly receipt: VerificationPrivateReceipt } | { readonly ok: false } {
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes < 1 || bytes > VERIFICATION_RECEIPT_MAX_BYTES) return { ok: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false }
  }
  if (hasDuplicateJsonKeys(raw)) return { ok: false }
  if (!isPlainRecord(parsed)) return { ok: false }
  if (
    !hasExactKeys(parsed, ['v', 'auditId', 'eventSequence', 'checkpointRevision', 'inputConclusion', 'matchedOperation', 'receipt']) ||
    parsed.v !== VERIFICATION_RECEIPT_VERSION ||
    typeof parsed.auditId !== 'string' ||
    parsed.auditId.length === 0 ||
    !Number.isSafeInteger(parsed.eventSequence) ||
    (parsed.eventSequence as number) < 1 ||
    !Number.isSafeInteger(parsed.checkpointRevision) ||
    (parsed.checkpointRevision as number) < 1 ||
    (parsed.inputConclusion !== 'succeeded' && parsed.inputConclusion !== 'failed' && parsed.inputConclusion !== 'unknown') ||
    typeof parsed.matchedOperation !== 'boolean' ||
    !isPlainRecord(parsed.receipt) ||
    !hasExactKeys(parsed.receipt, ['id', 'commandId', 'requestDigest']) ||
    typeof parsed.receipt.id !== 'string' ||
    parsed.receipt.id.length === 0 ||
    typeof parsed.receipt.commandId !== 'string' ||
    parsed.receipt.commandId.length < 1 ||
    parsed.receipt.commandId.length > 128 ||
    !isHexDigest(parsed.receipt.requestDigest)
  ) {
    return { ok: false }
  }
  return {
    ok: true,
    receipt: {
      v: 1,
      auditId: parsed.auditId,
      eventSequence: parsed.eventSequence as number,
      checkpointRevision: parsed.checkpointRevision as number,
      inputConclusion: parsed.inputConclusion,
      matchedOperation: parsed.matchedOperation,
      receipt: {
        id: parsed.receipt.id,
        commandId: parsed.receipt.commandId,
        requestDigest: parsed.receipt.requestDigest,
      },
    },
  }
}

export function verificationReceiptRequestDigest(input: {
  readonly scope: TrustedScope
  readonly runId: string
  readonly operationId: string
  readonly dispatchId: string
  readonly attemptId: string
  readonly verificationRevision: string
  readonly evidenceDigest: string
  readonly conclusion: string
  readonly matchedOperation: boolean
  readonly commandId: string
}): string {
  return hashDecision({
    v: VERIFICATION_RECEIPT_VERSION,
    scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
    runId: input.runId,
    operationId: input.operationId,
    dispatchId: input.dispatchId,
    attemptId: input.attemptId,
    verificationRevision: input.verificationRevision,
    evidenceDigest: input.evidenceDigest,
    conclusion: input.conclusion,
    matchedOperation: input.matchedOperation,
    commandId: input.commandId,
  })
}

function makeReceipt(
  id: string,
  commandId: string,
  target: CommandReceipt['target'],
  requestDigest: ContentDigest,
  committedAt: number,
  scope: TrustedScope = { subjectId: '', domainId: '' }
): CommandReceipt {
  return { id, scope, commandId, target, requestDigest, committedAt }
}

function transientReceipt(commandId: string, target: CommandReceipt['target'], payload: unknown, committedAt: number): CommandReceipt {
  const scope =
    typeof payload === 'object' && payload !== null && typeof (payload as { scope?: unknown }).scope === 'object'
      ? ((payload as { scope?: TrustedScope }).scope as TrustedScope)
      : { subjectId: '', domainId: '' }
  return makeReceipt(`receipt_${randomUUID()}`, commandId, target, hashHex(JSON.stringify(payload)), committedAt, scope)
}

function insertStoredReceipt(
  ctx: LifecycleTxContext,
  input: {
    runId: string
    kind: string
    commandId: string
    targetId: string
    digest: string
    result: Record<string, unknown>
    committedAt: number
  }
): string {
  const receiptId = `receipt_${randomUUID()}`
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_receipts
        (run_id, kind, command_id, target_id, digest, result_json, receipt_id, committed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(input.runId, input.kind, input.commandId, input.targetId, input.digest, JSON.stringify(input.result), receiptId, input.committedAt)
  return receiptId
}

function storedReceipt(ctx: LifecycleTxContext, runId: string, kind: string, commandId: string): DbRow | undefined {
  const row = ctx.db
    .prepare(
      `SELECT run_id, kind, command_id, target_id, digest, result_json, receipt_id, committed_at
       FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = ? AND command_id = ?`
    )
    .get(runId, kind, commandId)
  return row === undefined ? undefined : rowOf(row)
}

function secretPathsOf(operation: DbRow): readonly string[] | undefined {
  if (operation.secret_fields === undefined || operation.secret_fields === null) return undefined
  const paths: unknown = JSON.parse(textOf(operation, 'secret_fields'))
  if (!validSecretInputPaths(paths)) lifecycleFail('storage-failure', 'invalid secret input paths')
  return paths
}

function secretBindingOf(
  ctx: LifecycleTxContext,
  admitted: AdmittedRun,
  runId: string,
  operation: DbRow,
  call: DbRow
): { readonly paths: readonly string[]; readonly generation?: string; readonly deadline?: number } | undefined {
  const paths = secretPathsOf(operation)
  if (paths === undefined) return undefined
  const inputRevision = numberOf(operation, 'input_version')
  if (inputRevision === 1) return { paths }
  const operationId = textOf(operation, 'id')
  const receipt = readSecretInputReceipt(ctx.db, { runId, operationId, actorId: admitted.actorId, inputRevision })
  if (receipt === undefined) lifecycleFail('storage-failure', 'secret input receipt is missing')
  const args = parseExecutionArgs(operation.execution_args)
  const digest = secretInputDigest(
    {
      scope: { subjectId: admitted.actorId, domainId: admitted.domainId },
      runId,
      operationId,
      inputRevision,
      paths,
      generation: receipt.generation,
      capabilityRevision: textOf(call, 'capability_revision'),
      bindingRevision: textOf(call, 'binding_revision'),
      action: textOf(operation, 'tool_name'),
      target: typeof args._target === 'string' ? args._target : '',
    },
    args
  )
  if (digest !== operation.args_digest) lifecycleFail('storage-failure', 'secret input binding mismatch')
  return { paths, generation: receipt.generation, deadline: receipt.deadline }
}

function roundFact(row: DbRow, scope: TrustedScope, runId: string): AuthorizationRoundFact {
  const checkpointRevision = numberOf(row, 'checkpoint_revision')
  const pendingStep = textOf(row, 'pending_step')
  const acceptedRevision = typeof row.accepted_revision === 'number' ? row.accepted_revision : undefined
  const acceptedReceiptId = maybeText(row, 'accepted_receipt_id')
  const acceptanceContextRef = maybeText(row, 'context_ref')
  const closedAt = maybeText(row, 'closed_at')
  const closeReason = maybeText(row, 'close_reason')
  return {
    id: textOf(row, 'round_id'),
    scope,
    runId,
    revision: numberOf(row, 'revision'),
    status: textOf(row, 'status') as AuthorizationRoundFact['status'],
    firstBlockedAt: epochOf(row.first_blocked_at),
    deadline: epochOf(row.deadline),
    nextStep: pendingStep,
    progress: { checkpointRevision, pendingStep },
    ...(acceptedRevision !== undefined ? { acceptedRevision } : {}),
    ...(acceptedReceiptId !== undefined ? { acceptedReceiptId } : {}),
    ...(acceptanceContextRef !== undefined ? { acceptanceContextRef } : {}),
    ...(closedAt !== undefined ? { closedAt: epochOf(closedAt) } : {}),
    ...(closeReason !== undefined ? { closeReason: closeReason as AuthorizationRoundFact['closeReason'] } : {}),
  }
}

function loadRoundRow(ctx: LifecycleTxContext, runId: string, roundId: string): DbRow {
  const row = ctx.db.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND round_id = ?').get(runId, roundId)
  if (row === undefined) lifecycleFail('not-found', 'authorization round not found')
  return rowOf(row)
}

function currentOpenRound(ctx: LifecycleTxContext, runId: string): DbRow | undefined {
  const row = ctx.db
    .prepare(
      `SELECT * FROM runtime_lifecycle_authorization_rounds
       WHERE run_id = ? AND status <> 'closed'
       ORDER BY revision DESC, round_id DESC LIMIT 1`
    )
    .get(runId)
  return row === undefined ? undefined : rowOf(row)
}

function publicAuthorizationProjection(db: DatabaseSync, runId: string): PublicAuthorizationProjection | undefined {
  const present = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'runtime_authorization_blocks' LIMIT 1").get()
  if (present === undefined) return undefined
  const roundRow = db
    .prepare(
      `SELECT round_id, revision, status, accepted_revision, deadline FROM runtime_lifecycle_authorization_rounds
       WHERE run_id = ? AND status <> 'closed' ORDER BY revision DESC, round_id DESC LIMIT 1`
    )
    .get(runId) as DbRow | undefined
  if (roundRow === undefined) return undefined
  const status = textOf(roundRow, 'status')
  const roundId = textOf(roundRow, 'round_id')
  const revision = numberOf(roundRow, 'revision')
  const accepted = typeof roundRow.accepted_revision === 'number' ? roundRow.accepted_revision : undefined
  const state: 'required' | 'accepted' = status === 'open' ? 'required' : 'accepted'
  const requestRevision = status === 'open' ? revision : (accepted ?? revision)
  const openingRevision = status === 'open' ? revision : requestRevision - 1
  const block = db
    .prepare(
      `SELECT block_id FROM runtime_authorization_blocks
       WHERE run_id = ? AND round_id = ? AND opening_revision = ? LIMIT 1`
    )
    .get(runId, roundId, openingRevision) as { block_id?: unknown } | undefined
  if (block === undefined || typeof block.block_id !== 'string') return undefined
  return {
    state,
    blockId: block.block_id,
    requestRevision,
    deadline: epochOf(roundRow.deadline),
  }
}

function roundFactWithBlock(db: DatabaseSync, row: DbRow, scope: TrustedScope, runId: string): AuthorizationRoundFact {
  const fact = roundFact(row, scope, runId)
  const roundId = fact.id
  const status = fact.status
  const revision = fact.revision
  const accepted = fact.acceptedRevision
  const openingRevision = status === 'open' ? revision : (accepted ?? revision) - 1
  const block = db
    .prepare(
      `SELECT block_id FROM runtime_authorization_blocks
       WHERE run_id = ? AND round_id = ? AND opening_revision = ? LIMIT 1`
    )
    .get(runId, roundId, openingRevision) as { block_id?: unknown } | undefined
  return block !== undefined && typeof block.block_id === 'string' ? { ...fact, blockId: block.block_id } : fact
}

export function publicAuthorizationPayload(db: DatabaseSync, runId: string): Record<string, unknown> | undefined {
  const projection = publicAuthorizationProjection(db, runId)
  if (projection === undefined) return undefined
  return {
    state: projection.state,
    blockId: projection.blockId,
    requestRevision: projection.requestRevision,
    deadline: isoAt(projection.deadline),
  }
}

function closedDeadlineRoundAt(ctx: LifecycleTxContext, runId: string, checkpointRevision: number): DbRow | undefined {
  const row = ctx.db
    .prepare(
      `SELECT * FROM runtime_lifecycle_authorization_rounds
       WHERE run_id = ? AND status = 'closed' AND close_reason = 'deadline-expired'
         AND checkpoint_revision = ?
       LIMIT 1`
    )
    .get(runId, checkpointRevision)
  return row === undefined ? undefined : rowOf(row)
}

function parseExecutionArgs(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function hashDecision(value: unknown): ContentDigest {
  return hashHex(JSON.stringify(value))
}

type NormalizedEvidenceRule = { readonly kind: 'operation-result' } | { readonly kind: 'bound-read'; readonly readCapabilityRef: string }

function asciiBlankReference(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (!(code >= 9 && code <= 13) && code !== 32) return false
  }
  return true
}

function planEvidenceRule(rule: unknown): NormalizedEvidenceRule | undefined {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) return undefined
  const candidate = rule as { readonly kind?: unknown; readonly readCapabilityRef?: unknown }
  if (candidate.kind === 'operation-result') {
    return candidate.readCapabilityRef === undefined ? { kind: 'operation-result' } : undefined
  }
  if (candidate.kind !== 'bound-read') return undefined
  const ref = candidate.readCapabilityRef
  if (typeof ref !== 'string' || ref.length === 0 || asciiBlankReference(ref)) return undefined
  return { kind: 'bound-read', readCapabilityRef: ref }
}

function storedEvidenceRule(row: DbRow): NormalizedEvidenceRule | undefined {
  const kind = textOf(row, 'rule_kind')
  if (kind === 'operation-result') {
    return row.read_capability_ref === null || row.read_capability_ref === undefined ? { kind: 'operation-result' } : undefined
  }
  if (kind !== 'bound-read') return undefined
  const ref = row.read_capability_ref
  if (typeof ref !== 'string' || ref.length === 0 || asciiBlankReference(ref)) return undefined
  return { kind: 'bound-read', readCapabilityRef: ref }
}

function evidenceRuleEquals(left: NormalizedEvidenceRule, right: NormalizedEvidenceRule): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'bound-read' && right.kind === 'bound-read') return left.readCapabilityRef === right.readCapabilityRef
  return true
}

function evidenceRuleRow(ctx: LifecycleTxContext, runId: string, operationId: string, inputRevision: number): DbRow {
  const row = ctx.db
    .prepare('SELECT * FROM runtime_lifecycle_evidence_rules WHERE run_id = ? AND operation_id = ? AND input_revision = ?')
    .get(runId, operationId, inputRevision)
  if (row === undefined) lifecycleFail('invalid-precondition', 'evidence rule is missing')
  return rowOf(row)
}

function insertEvidenceRule(
  ctx: LifecycleTxContext,
  input: {
    readonly runId: string
    readonly operationId: string
    readonly inputRevision: number
    readonly inputDigest: string
    readonly capabilityRef: string
    readonly capabilityRevision: string
    readonly bindingRevision: string
    readonly rule: NormalizedEvidenceRule
  }
): void {
  const inserted = ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_evidence_rules
        (run_id, operation_id, input_revision, input_digest, capability_ref, capability_revision,
         binding_revision, rule_kind, read_capability_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.runId,
      input.operationId,
      input.inputRevision,
      input.inputDigest,
      input.capabilityRef,
      input.capabilityRevision,
      input.bindingRevision,
      input.rule.kind,
      input.rule.kind === 'bound-read' ? input.rule.readCapabilityRef : null
    )
  if (Number(inserted.changes) !== 1) lifecycleFail('conflict', 'evidence rule insert failed')
}

export function createLifecycleTransactions(ctx: LifecycleTxContext): LifecyclePersistence {
  const api: LifecyclePersistence = {
    beginCallExecution(input) {
      return readResult(ctx, () => beginCallExecution(ctx, input))
    },
    readExpiredWaits(input) {
      return readResult(ctx, () => {
        const limit = Math.max(1, Math.min(100, input.limit ?? 50))
        const atIso = isoAt(input.now)
        return ctx.db
          .prepare(
            `SELECT w.run_id, w.id AS wait_id, w.input_version
             FROM runtime_waits w
             JOIN runtime_governance_run_admissions a ON a.run_id = w.run_id
             JOIN runtime_runs r ON r.id = w.run_id
             WHERE a.subject_id = ? AND a.domain_id = ? AND w.status = 'open'
               AND w.expires_at <= ? AND r.status IN ('queued','running','waiting')
             ORDER BY w.expires_at ASC, w.id ASC LIMIT ?`
          )
          .all(input.scope.subjectId, input.scope.domainId, atIso, limit)
          .map((row) => {
            const record = rowOf(row)
            return {
              runId: textOf(record, 'run_id') as never,
              waitId: textOf(record, 'wait_id') as never,
              inputVersion: numberOf(record, 'input_version'),
            }
          })
      })
    },
    readWaitProjection(input) {
      return readResult(ctx, () => {
        loadAdmittedRun(ctx.db, input.scope, input.runId)
        const wait = waitRowById(ctx, input.waitId)
        if (textOf(wait, 'run_id') !== input.runId) lifecycleFail('not-found', 'wait not found')
        return { id: input.waitId, operationId: textOf(wait, 'operation_id') }
      })
    },
    listRecoveryScopes() {
      return readResult(ctx, () => {
        const rows = ctx.db
          .prepare(
            `SELECT DISTINCT subject_id, domain_id FROM (
               SELECT a.subject_id AS subject_id, a.domain_id AS domain_id
               FROM runtime_governance_run_admissions a
               JOIN runtime_runs r ON r.id = a.run_id
               WHERE r.status IN ('queued','running','waiting')
               UNION
               SELECT a.subject_id AS subject_id, a.domain_id AS domain_id
               FROM runtime_lifecycle_dispatches d
               JOIN runtime_governance_run_admissions a ON a.run_id = d.run_id
               JOIN runtime_operations o ON o.id = d.operation_id
               WHERE d.max_attempts > 0 AND (o.outcome_kind IS NULL OR o.outcome_kind = 'unknown')
             )
             ORDER BY subject_id ASC, domain_id ASC`
          )
          .all()
          .map((row) => {
            const record = rowOf(row)
            return { subjectId: textOf(record, 'subject_id'), domainId: textOf(record, 'domain_id') }
          })
        return rows
      })
    },
    claimRun(input: ClaimRunInput) {
      return writeResult(ctx, () => claimRun(ctx, input))
    },
    releaseRun(input: ReleaseRunInput) {
      return writeResult(ctx, () => releaseRun(ctx, input))
    },
    recordBatchPlan(input: RecordBatchPlanInput) {
      return writeResult(ctx, () => recordBatchPlan(ctx, input))
    },
    recordWait(input: RecordWaitInput) {
      return writeResult(ctx, () => recordWait(ctx, input))
    },
    resolveWait(input: ResolveWaitInput) {
      return writeResult(ctx, () => resolveWait(ctx, input))
    },
    readAuthorizationState(input) {
      return readResult(ctx, () => {
        const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
        const row = ctx.db
          .prepare(
            `SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?
             ORDER BY (status <> 'closed') DESC, COALESCE(closed_at, '') DESC, revision DESC, round_id DESC LIMIT 1`
          )
          .get(input.runId)
        return row === undefined ? null : roundFactWithBlock(ctx.db, rowOf(row), input.scope, textOf(admitted.run, 'id'))
      })
    },
    recordAuthorizationBlock(input: RecordAuthorizationBlockInput) {
      return writeResult(ctx, () => recordAuthorizationBlock(ctx, input))
    },
    resumeAuthorization(input: ResumeAuthorizationInput) {
      return writeResult(ctx, () => resumeAuthorization(ctx, input))
    },
    readAuthorizationResumeReceipt(input: { readonly scope: TrustedScope; readonly runId: string; readonly commandId: string }) {
      return readResult(ctx, (): AuthorizationResumeReceiptRecord | null => {
        loadAdmittedRun(ctx.db, input.scope, input.runId)
        const row = storedReceipt(ctx, input.runId, 'authorization.resume', input.commandId)
        if (row === undefined) return null
        let parsed: unknown
        try {
          parsed = JSON.parse(textOf(row, 'result_json'))
        } catch {
          lifecycleFail('storage-failure', 'invalid stored authorization resume receipt')
        }
        if (!isPlainRecord(parsed)) lifecycleFail('storage-failure', 'invalid stored authorization resume receipt')
        const contextRef = parsed.contextRef
        const deadline = parsed.deadline
        const requestRevision = parsed.requestRevision
        const acceptedRevision = parsed.acceptedRevision
        if (
          typeof contextRef !== 'string' ||
          contextRef.length === 0 ||
          typeof deadline !== 'number' ||
          !Number.isSafeInteger(deadline) ||
          typeof requestRevision !== 'number' ||
          !Number.isSafeInteger(requestRevision) ||
          typeof acceptedRevision !== 'number' ||
          !Number.isSafeInteger(acceptedRevision)
        ) {
          lifecycleFail('storage-failure', 'invalid stored authorization resume receipt')
        }
        let publicResume: AuthorizationResumeReceiptRecord['publicResume']
        if (parsed.publicResume !== undefined) {
          const p = parsed.publicResume
          if (
            !isPlainRecord(p) ||
            Object.keys(p).length !== 6 ||
            p.v !== 1 ||
            p.runId !== input.runId ||
            typeof p.blockId !== 'string' ||
            typeof p.requestRevision !== 'number' ||
            typeof p.acceptedRevision !== 'number' ||
            typeof p.deadline !== 'string'
          ) {
            lifecycleFail('storage-failure', 'invalid stored public resume metadata')
          }
          publicResume = {
            v: 1,
            runId: input.runId,
            blockId: p.blockId,
            requestRevision: p.requestRevision,
            acceptedRevision: p.acceptedRevision,
            deadline: p.deadline,
          }
        }
        return {
          roundId: textOf(row, 'target_id'),
          requestRevision,
          acceptedRevision,
          deadline,
          contextRef,
          ...(publicResume === undefined ? {} : { publicResume }),
        }
      })
    },
    resolveAuthorizationDeadline(input: ResolveAuthorizationDeadlineInput) {
      return writeResult(ctx, () => resolveAuthorizationDeadline(ctx, input))
    },
    recordOrdinaryResult(input: RecordOrdinaryResultInput) {
      return writeResult(ctx, () => recordOrdinaryResult(ctx, input))
    },
    consumeWriteDispatch(input: ConsumeWriteDispatchInput) {
      return writeResult(ctx, () => consumeWriteDispatch(ctx, input))
    },
    recordWriteOutcome(input: RecordWriteOutcomeInput) {
      return writeResult(ctx, () => recordWriteOutcome(ctx, input))
    },
    claimVerificationAttempt(input) {
      return writeResult(ctx, () => claimVerificationAttempt(ctx, input))
    },
    recordVerificationEvidence(input: RecordVerificationEvidenceInput) {
      return writeResult(ctx, () => recordVerificationEvidence(ctx, input))
    },
    commitTurn(input: CommitTurnInput) {
      return writeResult(ctx, () => commitTurn(ctx, input))
    },
    readTurnCommitReceiptLocation(input) {
      return readResult(ctx, () => locateTurnCommitReceipt(ctx, input))
    },
    readTurnCommitReceipt(input) {
      return readResult(ctx, () => readTurnCommitReceipt(ctx, input))
    },
    readVerificationReceiptLocation(input) {
      return readResult(ctx, () => locateVerificationReceiptImpl(ctx, input))
    },
    readVerificationReceipt(input) {
      return readResult(ctx, () => readVerificationReceiptImpl(ctx, input))
    },
    recordCancellation(input: RecordCancellationInput) {
      return writeResult(ctx, () => recordCancellation(ctx, input))
    },
    finalizeRun(input: FinalizeRunInput) {
      return writeResult(ctx, () => finalizeRun(ctx, input))
    },
    finalizeAuthorization(input: AuthorizationFinalizeInput) {
      return writeResult(ctx, () => finalizeAuthorization(ctx, input))
    },
    readModelContextBody(input: ModelContextBodyInput) {
      return readResult(ctx, () => readModelContextBodyImpl(ctx, input))
    },
    readRecoveryPage(input: RecoveryPageInput) {
      return readResult(ctx, () => readRecoveryPageImpl(ctx, input))
    },
    readPendingVerificationPage(input: PendingVerificationInput) {
      return readResult(ctx, () => readPendingVerificationPageImpl(ctx, input))
    },
    readVerificationCleanupFact(input) {
      return readResult(ctx, () => readVerificationCleanupFactImpl(ctx, input))
    },
    digestSecretInput: secretInputDigest,
    readSecretInputReplay(input) {
      return readResult(ctx, () => {
        const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
        const stored = storedReceipt(ctx, input.runId, 'wait.input', input.commandId)
        if (stored === undefined) {
          const target = ctx.db
            .prepare(
              `SELECT w.expires_at FROM runtime_waits w JOIN runtime_operations o ON o.id = w.operation_id AND o.run_id = w.run_id
             WHERE w.run_id = ? AND w.id = ? AND w.actor_id = ? AND w.kind = 'input' AND o.secret_fields IS NOT NULL`
            )
            .get(input.runId, input.waitId, admitted.actorId)
          return target === undefined ? null : { deadline: epochOf(rowOf(target).expires_at) }
        }
        const wait = waitRowById(ctx, textOf(stored, 'target_id'))
        const operationId = textOf(wait, 'operation_id')
        const raw = ctx.db
          .prepare('SELECT * FROM runtime_operations WHERE run_id = ? AND id = ? AND actor_id = ?')
          .get(input.runId, operationId, admitted.actorId)
        if (raw === undefined) lifecycleFail('not-found', 'operation not found')
        const paths = secretPathsOf(rowOf(raw))
        const marked =
          ctx.db
            .prepare("SELECT 1 FROM runtime_lifecycle_receipts WHERE receipt_id = ? AND json_type(result_json, '$.secretInput') IS NOT NULL")
            .get(textOf(stored, 'receipt_id')) !== undefined
        if (paths === undefined && !marked) return null
        if (paths === undefined || !marked) lifecycleFail('storage-failure', 'invalid secret input replay')
        const inputRevision = numberOf(wait, 'input_version') + 1
        const receipt = readSecretInputReceipt(ctx.db, { runId: input.runId, operationId, inputRevision, actorId: admitted.actorId })
        if (receipt === undefined || receipt.receiptId !== stored.receipt_id) lifecycleFail('storage-failure', 'invalid secret input replay')
        return { ...receipt, operationId, inputRevision, paths }
      })
    },
    recoverSecretInput(input) {
      return writeResult(ctx, () => recoverSecretInput(ctx, input))
    },
    readLifecycleRunState(input) {
      return readResult(ctx, () => readLifecycleRunStateImpl(ctx, input))
    },
  }
  return api
}

// The method implementations follow. They are function declarations so the
// port object above stays a thin, auditable list of named operations.

function headRunId(ctx: LifecycleTxContext, conversationId: string): string | undefined {
  const row = ctx.db
    .prepare(
      `SELECT r.id FROM runtime_runs r
       JOIN runtime_governance_run_admissions a ON a.run_id = r.id
       WHERE a.conversation_id = ? AND r.status IN ('queued','running','waiting')
       ORDER BY a.admission_sequence ASC, a.run_id ASC LIMIT 1`
    )
    .get(conversationId)
  return row === undefined ? undefined : textOf(rowOf(row), 'id')
}

function insertReceiptIfAbsent(
  ctx: LifecycleTxContext,
  input: Parameters<typeof insertStoredReceipt>[1]
): { readonly receiptId: string; readonly replayed: boolean } {
  const existing = storedReceipt(ctx, input.runId, input.kind, input.commandId)
  if (existing !== undefined) {
    if (textOf(existing, 'digest') !== input.digest || textOf(existing, 'target_id') !== input.targetId) {
      lifecycleFail('conflict', 'command id reused with different request')
    }
    return { receiptId: textOf(existing, 'receipt_id'), replayed: true }
  }
  return { receiptId: insertStoredReceipt(ctx, input), replayed: false }
}

function claimRun(ctx: LifecycleTxContext, input: ClaimRunInput): ClaimRunResult {
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertEpoch(input.now, 'now')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  if (openWaitCount(ctx.db, input.runId) > 0) lifecycleFail('invalid-precondition', 'run has an open wait')
  const head = headRunId(ctx, admitted.conversationId)
  if (head !== input.runId) lifecycleFail('invalid-precondition', 'run is not the conversation head')
  if (closedDeadlineRoundAt(ctx, input.runId, input.expectedCheckpointRevision) !== undefined) {
    lifecycleFail('invalid-precondition', 'authorization deadline expired at current checkpoint')
  }
  const round = currentOpenRound(ctx, input.runId)
  if (round !== undefined) {
    const status = textOf(round, 'status')
    if (status === 'open') lifecycleFail('invalid-precondition', 'authorization round is not resumed')
    if (status !== 'resumed' && status !== 'claimed') lifecycleFail('invalid-precondition', 'authorization round cannot be claimed')
    const accepted = round.accepted_revision
    if (typeof accepted !== 'number' || typeof round.context_ref !== 'string' || typeof round.context_valid_until !== 'number') {
      lifecycleFail('invalid-precondition', 'authorization context is missing')
    }
    if (accepted !== numberOf(round, 'revision')) lifecycleFail('invalid-precondition', 'authorization accepted revision is stale')
    if (input.now >= numberOf(round, 'deadline')) lifecycleFail('deadline-expired', 'authorization deadline expired')
    if (input.now >= round.context_valid_until) lifecycleFail('invalid-precondition', 'authorization context expired')
    if (input.authorizationGate !== undefined && input.authorizationGate !== null) {
      if (
        input.authorizationGate.roundId !== textOf(round, 'round_id') ||
        input.authorizationGate.revision !== numberOf(round, 'revision') ||
        input.authorizationGate.deadline !== numberOf(round, 'deadline')
      ) {
        lifecycleFail('invalid-precondition', 'authorization gate mismatch')
      }
    }
  } else if (input.authorizationGate !== undefined && input.authorizationGate !== null) {
    lifecycleFail('invalid-precondition', 'authorization gate without an open round')
  }
  const currentOwnerInstance = maybeText(admitted.lifecycle, 'lifecycle_owner_instance')
  const currentOwnerEpoch = typeof admitted.lifecycle.lifecycle_owner_epoch === 'number' ? admitted.lifecycle.lifecycle_owner_epoch : 0
  if (currentOwnerInstance !== undefined || admitted.owner !== null) {
    if (input.expectedOwner === undefined || input.expectedOwner === null) {
      lifecycleFail('invalid-precondition', 'expectedOwner is required for takeover')
    }
    if (admitted.owner === null || admitted.owner.instanceId !== input.expectedOwner.instanceId || admitted.owner.epoch !== input.expectedOwner.epoch) {
      lifecycleFail('invalid-precondition', 'expected owner mismatch')
    }
    if (input.previousOwnerInactive !== true) lifecycleFail('invalid-precondition', 'previous owner inactivity is not proven')
  } else if (input.expectedOwner !== undefined && input.expectedOwner !== null) {
    lifecycleFail('invalid-precondition', 'unexpected previous owner')
  }
  const newEpoch = currentOwnerEpoch + 1
  if (!Number.isSafeInteger(newEpoch) || newEpoch < 1) lifecycleFail('invalid-precondition', 'invalid owner epoch')
  const atIso = isoAt(input.now)
  const runUpdate = ctx.db
    .prepare(
      `UPDATE runtime_runs SET status = 'running', started_at = COALESCE(started_at, ?),
         updated_at = ?
       WHERE id = ? AND checkpoint_revision = ? AND status IN ('queued','running','waiting') AND cancel_requested_at IS NULL`
    )
    .run(atIso, atIso, input.runId, input.expectedCheckpointRevision)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent run claim')
  const ownerUpdate = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_runs SET owner_instance = ?, owner_epoch = ?
       WHERE run_id = ? AND owner_epoch = ? AND (owner_instance IS ?)`
    )
    .run(input.owner.instanceId, newEpoch, input.runId, currentOwnerEpoch, currentOwnerInstance ?? null)
  if (Number(ownerUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent lifecycle owner claim')
  let updatedRound: AuthorizationRoundFact | undefined
  if (round !== undefined) {
    const roundUpdate = ctx.db
      .prepare(
        `UPDATE runtime_lifecycle_authorization_rounds
         SET status = 'claimed', claimed_epoch = ?
         WHERE run_id = ? AND round_id = ? AND revision = ? AND status IN ('resumed','claimed')`
      )
      .run(newEpoch, input.runId, textOf(round, 'round_id'), numberOf(round, 'revision'))
    if (Number(roundUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization round claim')
    updatedRound = roundFact(
      rowOf(
        ctx.db
          .prepare(`SELECT r.* FROM runtime_lifecycle_authorization_rounds r WHERE r.run_id = ? AND r.round_id = ?`)
          .get(input.runId, textOf(round, 'round_id'))
      ),
      input.scope,
      input.runId
    )
  }
  const event = appendRunStatus(ctx, input.runId, admitted, 'running', atIso)
  ;(admitted.run as Record<string, unknown>).status = 'running'
  const nextAdmitted: AdmittedRun = {
    ...admitted,
    owner: { instanceId: input.owner.instanceId, epoch: newEpoch },
  }
  const receipt = transientReceipt(input.commandId, { runId: input.runId }, input, input.now)
  return {
    run: mapRunFact(nextAdmitted, event.sequence),
    progress: {
      checkpointRevision: input.expectedCheckpointRevision,
      eventSequence: event.sequence,
    },
    receipt,
    event,
    ...(updatedRound !== undefined ? { authorizationRound: updatedRound } : {}),
  }
}

function releaseRun(ctx: LifecycleTxContext, input: ReleaseRunInput): ReleaseRunResult {
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertEpoch(input.now, 'now')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  assertOwnerMatches(admitted, input.owner)
  const atIso = isoAt(input.now)
  const waits = openWaitCount(ctx.db, input.runId)
  const status = waits > 0 ? 'waiting' : 'queued'
  const nextRevision = input.expectedCheckpointRevision
  const runUpdate = ctx.db
    .prepare(
      `UPDATE runtime_runs SET status = ?, updated_at = ?
       WHERE id = ? AND checkpoint_revision = ?`
    )
    .run(status, atIso, input.runId, input.expectedCheckpointRevision)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent run release')
  const ownerUpdate = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_runs SET owner_instance = NULL
       WHERE run_id = ? AND owner_instance = ? AND owner_epoch = ?`
    )
    .run(input.runId, input.owner.instanceId, input.owner.epoch)
  if (Number(ownerUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent lifecycle owner release')
  const event = appendRunStatus(ctx, input.runId, admitted, status, atIso)
  const nextAdmitted: AdmittedRun = {
    ...admitted,
    owner: null,
    run: { ...admitted.run, status, checkpoint_revision: nextRevision },
  }
  return {
    run: mapRunFact(nextAdmitted, event.sequence),
    progress: { checkpointRevision: nextRevision, eventSequence: event.sequence },
    receipt: transientReceipt(input.commandId, { runId: input.runId }, input, input.now),
    event,
  }
}

function findCall(ctx: LifecycleTxContext, runId: string, operationId?: string, batchId?: string, toolCallId?: string): DbRow {
  let row: unknown
  if (operationId !== undefined) {
    row = ctx.db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?').get(runId, operationId)
  } else if (batchId !== undefined && toolCallId !== undefined) {
    row = ctx.db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? AND batch_id = ? AND tool_call_id = ?').get(runId, batchId, toolCallId)
  } else if (batchId !== undefined) {
    row = ctx.db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? AND batch_id = ? ORDER BY ordinal ASC LIMIT 1').get(runId, batchId)
  } else {
    lifecycleFail('invalid-precondition', 'missing call identity')
  }
  if (row === undefined) lifecycleFail('not-found', 'lifecycle call not found')
  return rowOf(row)
}

function assertPriorCallsConcluded(ctx: LifecycleTxContext, runId: string, batchId: string, ordinal: number): void {
  const row = ctx.db
    .prepare(
      `SELECT COUNT(*) AS count FROM runtime_lifecycle_calls
       WHERE run_id = ? AND batch_id = ? AND ordinal < ? AND conclusion IS NULL`
    )
    .get(runId, batchId, ordinal)
  if (Number(rowOf(row).count ?? 0) > 0) lifecycleFail('invalid-precondition', 'call order has unresolved prior calls')
}

function insertWaitRow(
  ctx: LifecycleTxContext,
  input: {
    runId: string
    actorId: string
    operationId: string
    toolName: string
    toolKind: string
    riskLevel: string
    spec: LifecycleWaitSpec
    now: number
  }
): void {
  const deadline = input.spec.deadline ?? input.now + 30 * 60 * 1000
  if (!Number.isSafeInteger(deadline) || deadline <= input.now) lifecycleFail('invalid-precondition', 'invalid wait deadline')
  const kindDb = input.spec.kind === 'confirmation' ? 'approval' : 'input'
  const form = input.spec.form ?? { missing: [], fields: [] }
  const summary = input.spec.summary ?? input.toolName
  const argsRedacted = input.spec.argsRedacted ?? {}
  const card = input.spec.card
  ctx.db
    .prepare(
      `INSERT INTO runtime_waits
        (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level,
         created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`
    )
    .run(
      input.spec.waitId,
      input.runId,
      input.operationId,
      input.actorId,
      kindDb,
      input.spec.inputRevision,
      input.toolName,
      input.toolKind,
      input.riskLevel,
      isoAt(input.now),
      isoAt(deadline),
      kindDb === 'input' ? JSON.stringify(form) : null,
      summary,
      JSON.stringify(argsRedacted),
      card !== undefined ? JSON.stringify(card) : null
    )
}

function recordBatchPlan(ctx: LifecycleTxContext, input: RecordBatchPlanInput): RecordBatchPlanResult {
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertEpoch(input.now, 'now')
  assertNonEmpty(input.batchId, 'batchId')
  assertNonEmpty(input.assistantEntryId, 'assistantEntryId')
  assertNonEmpty(input.capsetRef, 'capsetRef')
  if (input.calls.length < 1 || input.calls.length > 256) lifecycleFail('invalid-precondition', 'invalid call count')
  for (const call of input.calls) {
    if (call.inputRevision !== 1) lifecycleFail('invalid-precondition', 'new operation initial input revision must be 1')
  }
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  assertOwnerMatches(admitted, input.owner)
  if (openWaitCount(ctx.db, input.runId) > 0) lifecycleFail('invalid-precondition', 'run has an open wait')
  const unfinished = ctx.db.prepare(`SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ? AND conclusion IS NULL`).get(input.runId)
  if (Number(rowOf(unfinished).count ?? 0) > 0) lifecycleFail('invalid-precondition', 'an unfinished batch exists')
  const existingBatch = ctx.db.prepare('SELECT 1 FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?').get(input.runId, input.batchId)
  if (existingBatch !== undefined) lifecycleFail('conflict', 'batch already exists')
  const assistantExisting = ctx.db.prepare('SELECT 1 FROM runtime_session_entries WHERE id = ?').get(input.assistantEntryId)
  if (assistantExisting !== undefined) lifecycleFail('conflict', 'assistant entry already exists')
  const seenOps = new Set<string>()
  const seenCalls = new Set<string>()
  for (const call of input.calls) {
    assertNonEmpty(call.toolCallId, 'toolCallId')
    assertNonEmpty(call.operationId, 'operationId')
    assertNonEmpty(call.toolName, 'toolName')
    assertNonEmpty(call.capabilityRef, 'capabilityRef')
    assertNonEmpty(call.capabilityRevision, 'capabilityRevision')
    assertNonEmpty(call.bindingRevision, 'bindingRevision')
    assertDigest(call.argsDigest, 'argsDigest')
    if (planEvidenceRule(call.evidenceRule) === undefined) lifecycleFail('invalid-precondition', 'invalid evidence rule')
    if (seenOps.has(call.operationId) || seenCalls.has(call.toolCallId)) lifecycleFail('invalid-precondition', 'duplicate call')
    seenOps.add(call.operationId)
    seenCalls.add(call.toolCallId)
    if (ctx.db.prepare('SELECT 1 FROM runtime_operations WHERE id = ?').get(call.operationId) !== undefined) {
      lifecycleFail('conflict', 'operation already exists')
    }
    if (ctx.db.prepare('SELECT 1 FROM runtime_lifecycle_calls WHERE run_id = ? AND tool_call_id = ?').get(input.runId, call.toolCallId) !== undefined) {
      lifecycleFail('conflict', 'tool call already planned')
    }
  }
  if (input.initialWait !== undefined && input.initialWait !== null) {
    if (!input.calls.some((call) => call.operationId === input.initialWait!.operationId)) {
      lifecycleFail('invalid-precondition', 'initial wait must target a planned call')
    }
  }
  const seenWaitIds = new Set<string>()
  const callWaitSpecs: Array<LifecycleWaitSpec | undefined> = []
  for (const call of input.calls) {
    const spec =
      call.wait !== undefined && call.wait !== null
        ? call.wait
        : input.initialWait !== undefined && input.initialWait !== null && input.initialWait.operationId === call.operationId
          ? input.initialWait
          : undefined
    if (spec !== undefined) {
      assertNonEmpty(spec.waitId, 'waitId')
      if (spec.operationId !== call.operationId) lifecycleFail('invalid-precondition', 'wait operation mismatch')
      if (spec.kind !== 'input' && spec.kind !== 'confirmation') lifecycleFail('invalid-precondition', 'invalid wait kind')
      if (spec.inputRevision !== call.inputRevision) lifecycleFail('invalid-precondition', 'wait input revision mismatch')
      const deadline = spec.deadline ?? input.now + 30 * 60 * 1000
      if (!Number.isSafeInteger(deadline) || deadline <= input.now) lifecycleFail('invalid-precondition', 'invalid wait deadline')
      if (seenWaitIds.has(spec.waitId)) lifecycleFail('invalid-precondition', 'duplicate wait id')
      seenWaitIds.add(spec.waitId)
    }
    callWaitSpecs.push(spec)
  }
  const firstWaitIndex = callWaitSpecs.findIndex((spec) => spec !== undefined)
  const maxOrdinalRow = ctx.db.prepare('SELECT COALESCE(MAX(ordinal), 0) AS max FROM runtime_lifecycle_batches WHERE run_id = ?').get(input.runId)
  const ordinal = Number(rowOf(maxOrdinalRow).max) + 1
  const atIso = isoAt(input.now)
  const plannedAssistant = {
    v: 1,
    createdAt: input.now,
    calls: input.calls.map((call) => ({
      toolCallId: call.toolCallId,
      operationId: call.operationId,
      toolName: call.toolName,
      toolKind: call.toolKind,
      arguments: parseExecutionArgs(call.executionArgs),
    })),
  }
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_batches
        (run_id, batch_id, ordinal, assistant_entry_id, assistant_text, call_count, capset_ref, planned_at, planned_assistant_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.runId,
      input.batchId,
      ordinal,
      input.assistantEntryId,
      input.assistantText,
      input.calls.length,
      input.capsetRef,
      input.plannedAt,
      JSON.stringify(plannedAssistant)
    )
  const previousEventSequence = numberOf(admitted.run, 'last_event_seq')
  const events: CommittedEvent[] = []
  let initialWaitFact: WaitFact | undefined
  const pendingWaitSpec = firstWaitIndex >= 0 ? callWaitSpecs[firstWaitIndex] : undefined
  const pendingWaitCall = firstWaitIndex >= 0 ? input.calls[firstWaitIndex] : undefined
  for (let index = 0; index < input.calls.length; index += 1) {
    const call = input.calls[index]!
    const callWait = callWaitSpecs[index]
    const waitStatus = callWait === undefined ? 'ready' : callWait.kind === 'confirmation' ? 'awaiting_approval' : 'awaiting_input'
    if (
      call.secretInputPaths !== undefined &&
      (!validSecretInputPaths(call.secretInputPaths) ||
        callWait?.kind !== 'input' ||
        !call.secretInputPaths.every((path) => callWait.form?.missing.includes(path) === true) ||
        call.secretInputPaths.some((path) => Object.hasOwn(parseExecutionArgs(call.executionArgs), path)))
    )
      lifecycleFail('invalid-precondition', 'invalid secret input plan')
    const executionArgs = {
      ...parseExecutionArgs(call.executionArgs),
      _action: call.actualAction ?? call.toolName,
      _target: call.actualTarget ?? call.toolName,
    }
    ctx.db
      .prepare(
        `INSERT INTO runtime_operations
          (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, args_summary,
           args_digest, execution_args, secret_fields, outcome_kind, outcome_outbound, outcome_code,
           outcome_reason, outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id,
           outcome_result_summary, outcome_result_chart, outcome_elapsed_ms, outcome_wait_ms,
           current_wait_id, decision_id, decision_actor_id, tool_call_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                 NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, ?, ?)`
      )
      .run(
        call.operationId,
        input.runId,
        admitted.actorId,
        call.toolName,
        call.toolKind,
        call.riskLevel,
        waitStatus,
        call.inputRevision,
        JSON.stringify({ tool: call.toolName }),
        call.argsDigest,
        JSON.stringify(executionArgs),
        call.secretInputPaths === undefined ? null : JSON.stringify(call.secretInputPaths),
        index === firstWaitIndex && callWait !== undefined ? callWait.waitId : null,
        call.toolCallId,
        atIso,
        atIso
      )
    ctx.db
      .prepare(
        `INSERT INTO runtime_lifecycle_calls
          (run_id, batch_id, ordinal, tool_call_id, operation_id, capability_ref, capability_revision,
           binding_revision, verification_revision, conclusion, result_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`
      )
      .run(input.runId, input.batchId, index + 1, call.toolCallId, call.operationId, call.capabilityRef, call.capabilityRevision, call.bindingRevision)
    insertEvidenceRule(ctx, {
      runId: input.runId,
      operationId: call.operationId,
      inputRevision: call.inputRevision,
      inputDigest: call.argsDigest,
      capabilityRef: call.capabilityRef,
      capabilityRevision: call.capabilityRevision,
      bindingRevision: call.bindingRevision,
      rule: planEvidenceRule(call.evidenceRule)!,
    })
  }
  const nextRevision = input.expectedCheckpointRevision + 1
  let runStatus = 'running'
  if (pendingWaitSpec !== undefined && pendingWaitCall !== undefined) {
    insertWaitRow(ctx, {
      runId: input.runId,
      actorId: admitted.actorId,
      operationId: pendingWaitCall.operationId,
      toolName: pendingWaitCall.toolName,
      toolKind: pendingWaitCall.toolKind,
      riskLevel: pendingWaitCall.riskLevel,
      spec: pendingWaitSpec,
      now: input.now,
    })
    runStatus = 'waiting'
    const row = rowOf(ctx.db.prepare('SELECT * FROM runtime_waits WHERE id = ?').get(pendingWaitSpec.waitId))
    initialWaitFact = mapWaitFact(row, input.scope)
  }
  const runUpdate = ctx.db
    .prepare(
      `UPDATE runtime_runs SET status = ?, checkpoint_revision = ?, updated_at = ?
       WHERE id = ? AND checkpoint_revision = ?`
    )
    .run(runStatus, nextRevision, atIso, input.runId, input.expectedCheckpointRevision)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent batch plan')
  if (pendingWaitSpec !== undefined) {
    events.push(appendEvent(ctx, input.runId, 'wait.opened', atIso, { wait: waitView(ctx.db, pendingWaitSpec.waitId) }))
    events.push(appendRunStatus(ctx, input.runId, admitted, 'waiting', atIso))
  }
  const lastEventSequence = events.length > 0 ? events[events.length - 1]!.sequence : previousEventSequence
  ;(admitted.run as Record<string, unknown>).status = runStatus
  ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextRevision
  return {
    committed: true,
    batchId: input.batchId,
    assistantEntryId: input.assistantEntryId,
    progress: {
      checkpointRevision: nextRevision,
      eventSequence: lastEventSequence,
      ...(pendingWaitSpec !== undefined ? { waitSequence: 1 } : {}),
    },
    receipt: transientReceipt(input.commandId, { runId: input.runId }, input, input.now),
    ...(initialWaitFact !== undefined ? { wait: initialWaitFact } : {}),
    events,
    wakeScheduler: pendingWaitSpec === undefined,
  }
}

function recordWait(ctx: LifecycleTxContext, input: RecordWaitInput): RecordWaitResult {
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertEpoch(input.now, 'now')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  assertOwnerMatches(admitted, input.owner)
  if (openWaitCount(ctx.db, input.runId) > 0) lifecycleFail('invalid-precondition', 'run already has an open wait')
  const call = findCall(ctx, input.runId, input.operationId)
  if (call.conclusion !== null) lifecycleFail('invalid-precondition', 'call already concluded')
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(input.operationId))
  if (operation.status !== 'ready') {
    const plannedWait = operation.status === 'awaiting_input' || operation.status === 'awaiting_approval'
    if (!plannedWait || (typeof operation.current_wait_id === 'string' && operation.current_wait_id.length > 0)) {
      lifecycleFail('invalid-precondition', 'operation is not ready')
    }
    const plannedKind = operation.status === 'awaiting_approval' ? 'confirmation' : 'input'
    if (input.kind !== plannedKind) lifecycleFail('invalid-precondition', 'wait kind does not match planned operation')
    assertPriorCallsConcluded(ctx, input.runId, textOf(call, 'batch_id'), numberOf(call, 'ordinal'))
  }
  if (input.kind !== 'input' && input.kind !== 'confirmation') lifecycleFail('invalid-precondition', 'invalid wait kind')
  if (operation.input_version !== input.inputRevision) lifecycleFail('invalid-precondition', 'operation input revision mismatch')
  const waitRule = evidenceRuleRow(ctx, input.runId, input.operationId, numberOf(operation, 'input_version'))
  if (
    storedEvidenceRule(waitRule) === undefined ||
    textOf(waitRule, 'input_digest') !== textOf(operation, 'args_digest') ||
    textOf(waitRule, 'capability_ref') !== textOf(call, 'capability_ref') ||
    textOf(waitRule, 'capability_revision') !== textOf(call, 'capability_revision') ||
    textOf(waitRule, 'binding_revision') !== textOf(call, 'binding_revision')
  ) {
    lifecycleFail('invalid-precondition', 'evidence rule is missing')
  }
  const waitId = `wait_${randomUUID()}`
  const spec: LifecycleWaitSpec = {
    waitId,
    operationId: input.operationId,
    kind: input.kind,
    inputRevision: input.inputRevision,
    deadline: input.approvalDeadline ?? input.now + 30 * 60 * 1000,
    ...(input.kind === 'input'
      ? { form: input.form ?? { missing: input.formFields ?? [], fields: [] } }
      : { summary: String(operation.tool_name), argsRedacted: {} }),
  }
  insertWaitRow(ctx, {
    runId: input.runId,
    actorId: admitted.actorId,
    operationId: input.operationId,
    toolName: String(operation.tool_name),
    toolKind: String(operation.tool_kind),
    riskLevel: String(operation.risk_level ?? 'read'),
    spec,
    now: input.now,
  })
  const atIso = isoAt(input.now)
  const opStatus = input.kind === 'confirmation' ? 'awaiting_approval' : 'awaiting_input'
  ctx.db.prepare('UPDATE runtime_operations SET status = ?, current_wait_id = ?, updated_at = ? WHERE id = ?').run(opStatus, waitId, atIso, input.operationId)
  const nextRevision = input.expectedCheckpointRevision + 1
  const runUpdate = ctx.db
    .prepare(`UPDATE runtime_runs SET status = 'waiting', checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?`)
    .run(nextRevision, atIso, input.runId, input.expectedCheckpointRevision)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent wait creation')
  const waitRow = rowOf(ctx.db.prepare('SELECT * FROM runtime_waits WHERE id = ?').get(waitId))
  const waitEvent = appendEvent(ctx, input.runId, 'wait.opened', atIso, { wait: waitView(ctx.db, waitId) })
  const statusEvent = appendRunStatus(ctx, input.runId, admitted, 'waiting', atIso)
  ;(admitted.run as Record<string, unknown>).status = 'waiting'
  ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextRevision
  return {
    wait: mapWaitFact(waitRow, input.scope),
    run: mapRunFact(admitted, statusEvent.sequence),
    progress: { checkpointRevision: nextRevision, eventSequence: statusEvent.sequence, waitSequence: 1 },
    receipt: transientReceipt(input.commandId, { runId: input.runId, waitId }, input, input.now),
    event: waitEvent,
    wakeScheduler: false,
  }
}

function waitRowById(ctx: LifecycleTxContext, waitId: string): DbRow {
  const row = ctx.db.prepare('SELECT * FROM runtime_waits WHERE id = ?').get(waitId)
  if (row === undefined) lifecycleFail('not-found', 'wait not found')
  return rowOf(row)
}

function decisionView(db: DatabaseSync, decisionId: string): Record<string, unknown> {
  const row = rowOf(
    db.prepare('SELECT id, wait_id, operation_id, input_version, action, actor_id, actor_name, decided_at FROM runtime_decisions WHERE id = ?').get(decisionId)
  )
  return {
    id: row.id,
    waitId: row.wait_id,
    operationId: row.operation_id,
    inputVersion: row.input_version,
    action: row.action,
    actorId: row.actor_id,
    ...(row.actor_name === null ? {} : { actorName: row.actor_name }),
    decidedAt: row.decided_at,
  }
}

function submissionView(db: DatabaseSync, submissionId: string): Record<string, unknown> {
  const row = rowOf(
    db
      .prepare(
        `SELECT id, wait_id, operation_id, input_version, operation_status, missing_json, submitted_at, submitted_by
         FROM runtime_input_submissions WHERE id = ?`
      )
      .get(submissionId)
  )
  return {
    id: row.id,
    waitId: row.wait_id,
    operationId: row.operation_id,
    inputVersion: row.input_version,
    operationStatus: row.operation_status,
    ...(row.missing_json === null ? {} : { missing: JSON.parse(String(row.missing_json)) }),
    submittedAt: row.submitted_at,
    submittedBy: row.submitted_by,
  }
}

function currentSecretApproval(ctx: LifecycleTxContext, operation: DbRow, runId: string, waitId: string): boolean {
  if (operation.status !== 'ready' || operation.current_wait_id !== null || typeof operation.decision_id !== 'string') return false
  return (
    ctx.db
      .prepare(
        `SELECT 1 FROM runtime_decisions d
     JOIN runtime_waits w ON w.id = d.wait_id AND w.decision_id = d.id
       AND w.run_id = d.run_id AND w.operation_id = d.operation_id AND w.input_version = d.input_version
       AND w.kind = 'approval' AND w.status = 'approved'
     JOIN runtime_lifecycle_approvals a ON a.wait_id = w.id AND a.run_id = d.run_id
       AND a.operation_id = d.operation_id AND a.input_revision = d.input_version AND a.confirmed_by = d.actor_id
     WHERE d.id = ? AND d.wait_id = ? AND d.run_id = ? AND d.operation_id = ? AND d.input_version = ?
       AND d.action = 'approve' AND d.actor_id = ? AND w.actor_id = ? AND a.input_digest = ?`
      )
      .get(
        operation.decision_id,
        waitId,
        runId,
        operation.id as string,
        operation.input_version as number,
        operation.decision_actor_id as string,
        operation.actor_id as string,
        operation.args_digest as string
      ) !== undefined
  )
}

function recoverSecretInput(ctx: LifecycleTxContext, input: RecoverSecretInput): { readonly expired: boolean } {
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.checkpoint)
  assertEpoch(input.now, 'now')
  if (
    currentOpenRound(ctx, input.runId) !== undefined ||
    closedDeadlineRoundAt(ctx, input.runId, input.checkpoint) !== undefined ||
    headRunId(ctx, admitted.conversationId) !== input.runId
  )
    lifecycleFail('invalid-precondition', 'secret input recovery is not eligible')
  if (input.expectedOwner === undefined) {
    if (admitted.owner !== null) lifecycleFail('conflict', 'concurrent secret input owner')
  } else {
    assertOwnerMatches(admitted, input.expectedOwner)
  }

  const call = findCall(ctx, input.runId, input.operationId)
  const batch = ctx.db.prepare('SELECT batch_id FROM runtime_lifecycle_batches WHERE run_id = ? ORDER BY ordinal DESC LIMIT 1').get(input.runId)
  if (batch?.batch_id !== call.batch_id) lifecycleFail('conflict', 'secret input batch is no longer active')
  if (call.conclusion !== null || ctx.db.prepare('SELECT 1 FROM runtime_lifecycle_dispatches WHERE operation_id = ?').get(input.operationId) !== undefined) {
    lifecycleFail('invalid-precondition', 'secret input write already settled or consumed')
  }
  const operation = rowOf(
    ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ? AND run_id = ? AND actor_id = ?').get(input.operationId, input.runId, admitted.actorId)
  )
  if (numberOf(operation, 'input_version') !== input.inputRevision) lifecycleFail('conflict', 'concurrent secret input revision')
  const secret = secretBindingOf(ctx, admitted, input.runId, operation, call)
  if (secret?.generation === undefined || secret.deadline === undefined) lifecycleFail('invalid-precondition', 'secret input generation is missing')
  const expired = input.now >= secret.deadline
  const wasWaiting = operation.status === 'awaiting_approval'
  const approvalWaitId = wasWaiting
    ? maybeText(operation, 'current_wait_id')
    : maybeText(rowOf(ctx.db.prepare('SELECT wait_id FROM runtime_decisions WHERE id = ?').get(maybeText(operation, 'decision_id') ?? '')), 'wait_id')
  if (
    approvalWaitId === undefined ||
    (wasWaiting
      ? openWaitCount(ctx.db, input.runId) !== 1
      : openWaitCount(ctx.db, input.runId) !== 0 || !currentSecretApproval(ctx, operation, input.runId, approvalWaitId))
  )
    lifecycleFail('conflict', 'concurrent secret input approval')
  const previous = waitRowById(ctx, approvalWaitId)
  if (
    previous.operation_id !== input.operationId ||
    previous.run_id !== input.runId ||
    previous.actor_id !== admitted.actorId ||
    previous.kind !== 'approval' ||
    previous.input_version !== input.inputRevision ||
    epochOf(previous.expires_at) !== secret.deadline ||
    (wasWaiting && previous.status !== 'open')
  )
    lifecycleFail('conflict', 'concurrent secret input wait')
  const atIso = isoAt(input.now)
  if (input.previousOwnerInactive && input.expectedOwner !== undefined) {
    const ownerUpdate = ctx.db
      .prepare('UPDATE runtime_lifecycle_runs SET owner_instance = NULL WHERE run_id = ? AND owner_instance = ? AND owner_epoch = ?')
      .run(input.runId, input.expectedOwner.instanceId, input.expectedOwner.epoch)
    if (Number(ownerUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent secret input owner')
  }
  if (wasWaiting) {
    const closed = ctx.db
      .prepare("UPDATE runtime_waits SET status = ?, resolved_at = ? WHERE id = ? AND status = 'open'")
      .run(expired ? 'expired' : 'cancelled', atIso, approvalWaitId)
    if (Number(closed.changes) !== 1) lifecycleFail('conflict', 'concurrent secret input wait')
    appendEvent(ctx, input.runId, 'wait.closed', atIso, { wait: waitView(ctx.db, approvalWaitId) })
  }
  if (expired) {
    const resultAudit = insertResultAudit(ctx, {
      runId: input.runId,
      operationId: input.operationId,
      inputVersion: input.inputRevision,
      actorId: admitted.actorId,
      toolName: textOf(operation, 'tool_name'),
      toolKind: textOf(operation, 'tool_kind'),
      riskLevel: maybeText(operation, 'risk_level') ?? null,
      outbound: false,
      ok: false,
      code: 'WAIT_EXPIRED',
      reason: 'expired',
      inputHash: textOf(operation, 'args_digest'),
      argsDigest: textOf(operation, 'args_digest'),
      output: { text: '该调用未执行。', isError: true, truncated: false },
      at: input.now,
    })
    const operationUpdate = ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'expired', outcome_kind = 'expired', outcome_outbound = 0,
       outcome_audit_id = ?, outcome_wait_id = ?, decision_id = NULL, decision_actor_id = NULL, current_wait_id = NULL, updated_at = ?
       WHERE id = ? AND run_id = ? AND input_version = ? AND status = ?`
      )
      .run(resultAudit, approvalWaitId, atIso, input.operationId, input.runId, input.inputRevision, textOf(operation, 'status'))
    const callUpdate = ctx.db
      .prepare("UPDATE runtime_lifecycle_calls SET conclusion = 'not-executed', result_ref = ? WHERE run_id = ? AND operation_id = ? AND conclusion IS NULL")
      .run(resultAudit, input.runId, input.operationId)
    if (Number(operationUpdate.changes) !== 1 || Number(callUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent secret input expiration')
  } else {
    if (
      input.wait.operationId !== input.operationId ||
      input.wait.kind !== 'input' ||
      input.wait.inputRevision !== input.inputRevision ||
      input.wait.deadline !== secret.deadline ||
      JSON.stringify(input.wait.form?.missing) !== JSON.stringify(secret.paths)
    ) {
      lifecycleFail('invalid-precondition', 'invalid secret input recovery form')
    }
    insertWaitRow(ctx, {
      runId: input.runId,
      actorId: admitted.actorId,
      operationId: input.operationId,
      toolName: textOf(operation, 'tool_name'),
      toolKind: textOf(operation, 'tool_kind'),
      riskLevel: maybeText(operation, 'risk_level') ?? 'read',
      spec: input.wait,
      now: input.now,
    })
    const operationUpdate = ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'awaiting_input', decision_id = NULL, decision_actor_id = NULL, current_wait_id = ?, updated_at = ?
       WHERE id = ? AND run_id = ? AND input_version = ? AND status = ?`
      )
      .run(input.wait.waitId, atIso, input.operationId, input.runId, input.inputRevision, textOf(operation, 'status'))
    if (Number(operationUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent secret input recovery')
    appendEvent(ctx, input.runId, 'wait.opened', atIso, { wait: waitView(ctx.db, input.wait.waitId) })
  }
  appendEvent(ctx, input.runId, 'operation.updated', atIso, { operation: operationView(ctx.db, input.operationId) })
  const status = expired ? 'running' : 'waiting'
  const runUpdate = ctx.db
    .prepare('UPDATE runtime_runs SET status = ?, checkpoint_revision = checkpoint_revision + 1, updated_at = ? WHERE id = ? AND checkpoint_revision = ?')
    .run(status, atIso, input.runId, input.checkpoint)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent secret input checkpoint')
  appendRunStatus(ctx, input.runId, admitted, status, atIso)
  return { expired }
}

function resolveWait(ctx: LifecycleTxContext, input: ResolveWaitInput): ResolveWaitResult {
  assertRevision(input.expectedInputRevision, 'expectedInputRevision')
  assertEpoch(input.now, 'now')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  const wait = waitRowById(ctx, input.waitId)
  if (wait.run_id !== input.runId) lifecycleFail('not-found', 'wait not found')
  const waitKind = textOf(wait, 'kind') as 'input' | 'approval'
  const waitOperationId = textOf(wait, 'operation_id')
  const decisionDigest = hashDecision(input.decision)
  const storedKind = input.decision.kind === 'submit' ? 'wait.input' : 'wait.decision'
  const existing = storedReceipt(ctx, input.runId, storedKind, input.commandId)
  if (existing !== undefined) {
    if (
      storedKind === 'wait.input' &&
      ctx.db
        .prepare("SELECT 1 FROM runtime_lifecycle_receipts WHERE receipt_id = ? AND json_type(result_json, '$.secretInput') IS NOT NULL")
        .get(textOf(existing, 'receipt_id')) !== undefined &&
      input.secretReplayReceiptId !== existing.receipt_id
    ) {
      lifecycleFail('conflict', 'secret input replay has no current proof')
    }
    if (textOf(existing, 'digest') !== decisionDigest || textOf(existing, 'target_id') !== input.waitId) {
      lifecycleFail('conflict', 'command id reused with different request')
    }
    const currentWait = waitRowById(ctx, input.waitId)
    const currentRun = loadAdmittedRun(ctx.db, input.scope, input.runId)
    const receipt = makeReceipt(
      textOf(existing, 'receipt_id'),
      input.commandId,
      { runId: input.runId, waitId: input.waitId },
      decisionDigest,
      epochOf(existing.committed_at)
    )
    let replayOperationStatus: string | undefined
    const rawResult = maybeText(existing, 'result_json')
    if (rawResult !== undefined) {
      try {
        const parsed: unknown = JSON.parse(rawResult)
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          typeof (parsed as Record<string, unknown>).operationStatus === 'string'
        ) {
          replayOperationStatus = (parsed as Record<string, unknown>).operationStatus as string
        }
      } catch {
        replayOperationStatus = undefined
      }
    }
    return {
      wait: mapWaitFact(currentWait, input.scope),
      run: mapRunFact(currentRun),
      progress: {
        checkpointRevision: numberOf(currentRun.run, 'checkpoint_revision'),
        eventSequence: numberOf(currentRun.run, 'last_event_seq'),
      },
      receipt,
      event: {
        id: `evt_${input.runId}_${numberOf(currentRun.run, 'last_event_seq')}`,
        scope: input.scope,
        conversationId: currentRun.conversationId,
        runId: input.runId,
        sequence: numberOf(currentRun.run, 'last_event_seq'),
        kind: 'wait.closed',
        committedAt: input.now,
      },
      wakeScheduler: false,
      replayed: true,
      ...(replayOperationStatus === undefined ? {} : { operationStatus: replayOperationStatus }),
    }
  }
  assertRunOpen(admitted)
  if (wait.status !== 'open') lifecycleFail('invalid-precondition', 'wait is not open')
  if (numberOf(wait, 'input_version') !== input.expectedInputRevision) {
    lifecycleFail('invalid-precondition', 'wait input revision mismatch')
  }
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(waitOperationId))
  if (operation.run_id !== input.runId) lifecycleFail('not-found', 'operation not found')
  if (numberOf(operation, 'input_version') !== input.expectedInputRevision) {
    lifecycleFail('invalid-precondition', 'operation input revision mismatch')
  }
  const call = findCall(ctx, input.runId, waitOperationId)
  const secretPaths = secretPathsOf(operation)
  const deadline = epochOf(wait.expires_at)
  const atIso = isoAt(input.now)
  if (input.decision.kind === 'submit' && input.nextWait !== undefined && input.nextWait !== null) {
    assertNonEmpty(input.nextWait.waitId, 'waitId')
    if (input.nextWait.operationId !== waitOperationId) lifecycleFail('invalid-precondition', 'next wait must target same operation')
    if (input.nextWait.kind !== 'input' && input.nextWait.kind !== 'confirmation') lifecycleFail('invalid-precondition', 'invalid wait kind')
    if (input.nextWait.deadline !== undefined && (!Number.isSafeInteger(input.nextWait.deadline) || input.nextWait.deadline <= input.now)) {
      lifecycleFail('invalid-precondition', 'invalid wait deadline')
    }
    if (ctx.db.prepare('SELECT 1 FROM runtime_waits WHERE id = ?').get(input.nextWait.waitId) !== undefined) {
      lifecycleFail('invalid-precondition', 'duplicate wait id')
    }
  }
  if (input.decision.kind === 'expire') {
    if (input.now < deadline) lifecycleFail('deadline-expired', 'wait deadline has not expired')
  } else if (input.now >= deadline) {
    lifecycleFail('deadline-expired', 'wait deadline expired')
  }
  let event: CommittedEvent
  let receiptId: string
  const receiptCommittedAt = input.now
  let nextRevision = numberOf(operation, 'input_version')
  let nextWaitFact: WaitFact | undefined
  let operationStatus: string | undefined
  let approvalBinding: ApprovalBinding | undefined
  if (input.decision.kind === 'submit') {
    if (waitKind !== 'input') lifecycleFail('invalid-precondition', 'approval wait cannot receive input values')
    const existingArgs = parseExecutionArgs(operation.execution_args)
    const allowedKeys = new Set<string>()
    let hasProjectedFields = false
    let projectedFields: readonly unknown[] = []
    if (typeof wait.form_json === 'string') {
      try {
        const form = JSON.parse(wait.form_json) as { missing?: unknown; fields?: unknown }
        hasProjectedFields = Array.isArray(form.fields) && form.fields.length > 0
        if (Array.isArray(form.fields)) projectedFields = form.fields
        if (Array.isArray(form.missing)) {
          for (const field of form.missing) if (typeof field === 'string') allowedKeys.add(field)
        }
      } catch {
        lifecycleFail('storage-failure', 'invalid wait form')
      }
    }
    const values: Record<string, string | number | boolean> = Object.create(null) as Record<string, string | number | boolean>
    for (const [key, value] of Object.entries(input.decision.values)) {
      if (typeof value !== 'string' && !(hasProjectedFields && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))))) {
        lifecycleFail('invalid-precondition', 'submitted value must be a string')
      }
      if (key.startsWith('_') || /password|secret|token|authorization|cookie|credential|apikey/i.test(key) || !allowedKeys.has(key)) {
        lifecycleFail('invalid-precondition', 'submitted field is not allowed')
      }
      values[key] = value
    }
    const mergedArgs = { ...existingArgs, ...values }
    nextRevision = numberOf(operation, 'input_version') + 1
    const mergedJson = JSON.stringify(mergedArgs)
    const currentRuleRow = evidenceRuleRow(ctx, input.runId, waitOperationId, input.expectedInputRevision)
    const currentRule = storedEvidenceRule(currentRuleRow)
    if (currentRule === undefined) lifecycleFail('invalid-precondition', 'evidence rule is invalid')
    if (
      textOf(currentRuleRow, 'input_digest') !== textOf(operation, 'args_digest') ||
      textOf(currentRuleRow, 'capability_ref') !== textOf(call, 'capability_ref') ||
      textOf(currentRuleRow, 'capability_revision') !== textOf(call, 'capability_revision') ||
      textOf(currentRuleRow, 'binding_revision') !== textOf(call, 'binding_revision')
    ) {
      lifecycleFail('invalid-precondition', 'evidence rule binding mismatch')
    }
    const preparation = input.submitPreparation
    if (preparation === undefined || preparation === null) lifecycleFail('invalid-precondition', 'first submit preparation is required')
    if (preparation.previousInputRevision !== input.expectedInputRevision) lifecycleFail('invalid-precondition', 'submit preparation revision mismatch')
    if (preparation.previousInputDigest !== textOf(currentRuleRow, 'input_digest')) lifecycleFail('invalid-precondition', 'submit preparation digest mismatch')
    const previousRule = planEvidenceRule(preparation.previousEvidenceRule)
    if (previousRule === undefined || !evidenceRuleEquals(previousRule, currentRule)) lifecycleFail('invalid-precondition', 'submit preparation rule mismatch')
    const runProof = preparation.runProof as { readonly proofRef?: unknown; readonly validUntil?: unknown } | undefined
    const waitProof = preparation.waitProof as { readonly proofRef?: unknown; readonly validUntil?: unknown } | undefined
    if (
      typeof runProof?.proofRef !== 'string' ||
      runProof.proofRef.length === 0 ||
      typeof waitProof?.proofRef !== 'string' ||
      waitProof.proofRef.length === 0 ||
      typeof runProof.validUntil !== 'number' ||
      !Number.isSafeInteger(runProof.validUntil) ||
      typeof waitProof.validUntil !== 'number' ||
      !Number.isSafeInteger(waitProof.validUntil) ||
      input.now >= runProof.validUntil ||
      input.now >= waitProof.validUntil
    ) {
      lifecycleFail('invalid-precondition', 'submit preparation proof is not valid')
    }
    if (preparation.nextInputRevision !== nextRevision) lifecycleFail('invalid-precondition', 'submit preparation next revision mismatch')
    if (preparation.mergedJson !== mergedJson) lifecycleFail('invalid-precondition', 'submit preparation bytes mismatch')
    let inputDigest = hashHex(mergedJson)
    if (secretPaths !== undefined) {
      if (
        !validSecretInputGeneration(preparation.secretGeneration) ||
        input.decision.submittedBy !== admitted.actorId ||
        input.nextWait?.kind !== 'confirmation' ||
        input.nextWait.deadline !== deadline ||
        operation.current_wait_id !== input.waitId ||
        operation.status !== 'awaiting_input'
      ) {
        lifecycleFail('invalid-precondition', 'invalid secret input submission')
      }
      if (nextRevision > 2) secretBindingOf(ctx, admitted, input.runId, operation, call)
      inputDigest = secretInputDigest(
        {
          scope: input.scope,
          runId: input.runId,
          operationId: waitOperationId,
          inputRevision: nextRevision,
          paths: secretPaths,
          generation: preparation.secretGeneration,
          capabilityRevision: textOf(call, 'capability_revision'),
          bindingRevision: textOf(call, 'binding_revision'),
          action: textOf(operation, 'tool_name'),
          target: typeof mergedArgs._target === 'string' ? mergedArgs._target : '',
        },
        mergedArgs
      )
    } else if (preparation.secretGeneration !== undefined) {
      lifecycleFail('invalid-precondition', 'unexpected secret input preparation')
    }
    if (preparation.nextInputDigest !== inputDigest) lifecycleFail('invalid-precondition', 'submit preparation digest mismatch')
    const nextRule = planEvidenceRule(preparation.nextEvidenceRule)
    if (nextRule === undefined || !evidenceRuleEquals(nextRule, currentRule)) lifecycleFail('invalid-precondition', 'submit preparation rule change')
    const receiptInput =
      ctx.ordinaryReceiptCodec === undefined || !hasProjectedFields
        ? undefined
        : captureOrdinaryReceiptInput(ctx.ordinaryReceiptCodec, {
            operationId: waitOperationId,
            waitId: input.waitId,
            inputRevision: nextRevision,
            fields: projectedFields,
            secretFieldPaths: parseOrdinaryReceiptSecretPaths(operation.secret_fields),
            values: secretPaths === undefined ? values : { ...values, ...Object.fromEntries(secretPaths.map((path) => [path, '***'])) },
          })
    const operationStatusNext =
      input.nextWait === undefined || input.nextWait === null ? 'ready' : input.nextWait.kind === 'confirmation' ? 'awaiting_approval' : 'awaiting_input'
    const nextWaitId = input.nextWait?.waitId ?? null
    const submissionId = assertNonEmpty(input.decision.submissionId, 'submissionId')
    if (ctx.db.prepare('SELECT 1 FROM runtime_input_submissions WHERE id = ?').get(submissionId) !== undefined) {
      lifecycleFail('conflict', 'submission already exists')
    }
    const operationUpdate = ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = ?, input_version = ?, execution_args = ?, args_digest = ?, updated_at = ?,
           current_wait_id = ? WHERE id = ? AND input_version = ?`
      )
      .run(operationStatusNext, nextRevision, JSON.stringify(mergedArgs), inputDigest, atIso, nextWaitId, waitOperationId, input.expectedInputRevision)
    if (secretPaths !== undefined && Number(operationUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent secret input submission')
    insertEvidenceRule(ctx, {
      runId: input.runId,
      operationId: waitOperationId,
      inputRevision: nextRevision,
      inputDigest: preparation.nextInputDigest,
      capabilityRef: textOf(call, 'capability_ref'),
      capabilityRevision: textOf(call, 'capability_revision'),
      bindingRevision: textOf(call, 'binding_revision'),
      rule: nextRule,
    })
    ctx.db
      .prepare(
        `INSERT INTO runtime_input_submissions
          (id, wait_id, operation_id, run_id, input_version, operation_status, missing_json, validation_errors_json, submitted_at, submitted_by)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(submissionId, input.waitId, waitOperationId, input.runId, input.expectedInputRevision, operationStatusNext, atIso, input.decision.submittedBy)
    const waitUpdate = ctx.db
      .prepare(`UPDATE runtime_waits SET status = 'submitted', resolved_at = ? WHERE id = ? AND status = 'open'`)
      .run(atIso, input.waitId)
    if (secretPaths !== undefined && Number(waitUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent secret input wait submission')
    if (input.nextWait !== undefined && input.nextWait !== null) {
      if (input.nextWait.operationId !== waitOperationId) lifecycleFail('invalid-precondition', 'next wait must target same operation')
      const spec: LifecycleWaitSpec = { ...input.nextWait, inputRevision: nextRevision }
      insertWaitRow(ctx, {
        runId: input.runId,
        actorId: admitted.actorId,
        operationId: waitOperationId,
        toolName: String(operation.tool_name),
        toolKind: String(operation.tool_kind),
        riskLevel: String(operation.risk_level ?? 'read'),
        spec,
        now: input.now,
      })
      const nextRow = waitRowById(ctx, spec.waitId)
      nextWaitFact = mapWaitFact(nextRow, input.scope)
      ctx.db.prepare('UPDATE runtime_operations SET current_wait_id = ? WHERE id = ?').run(spec.waitId, waitOperationId)
    }
    const created = insertReceiptIfAbsent(ctx, {
      runId: input.runId,
      kind: 'wait.input',
      commandId: input.commandId,
      targetId: input.waitId,
      digest: decisionDigest,
      result: {
        waitId: input.waitId,
        submissionId,
        operationId: waitOperationId,
        inputRevision: nextRevision,
        operationStatus: operationStatusNext,
        ...(secretPaths === undefined ? {} : { secretInput: { v: 1, generation: preparation.secretGeneration } }),
        ...(receiptInput === undefined ? {} : { receiptInput }),
      },
      committedAt: input.now,
    })
    receiptId = created.receiptId
    const events: CommittedEvent[] = []
    events.push(appendEvent(ctx, input.runId, 'input.submitted', atIso, { submission: submissionView(ctx.db, submissionId) }))
    events.push(appendEvent(ctx, input.runId, 'wait.closed', atIso, { wait: waitView(ctx.db, input.waitId) }))
    if (nextWaitFact !== undefined) {
      events.push(appendEvent(ctx, input.runId, 'wait.opened', atIso, { wait: waitView(ctx.db, nextWaitFact.id) }))
    }
    events.push(appendEvent(ctx, input.runId, 'operation.updated', atIso, { operation: operationView(ctx.db, waitOperationId) }))
    const nextCheckpoint = numberOf(admitted.run, 'checkpoint_revision') + 1
    const status = nextWaitFact === undefined ? 'running' : 'waiting'
    const runUpdate = ctx.db
      .prepare('UPDATE runtime_runs SET status = ?, checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?')
      .run(status, nextCheckpoint, atIso, input.runId, numberOf(admitted.run, 'checkpoint_revision'))
    if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent wait resolution')
    events.push(appendRunStatus(ctx, input.runId, admitted, status === 'running' ? 'running' : 'waiting', atIso))
    event = events[events.length - 1]!
    ;(admitted.run as Record<string, unknown>).status = status
    ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextCheckpoint
    return {
      wait: mapWaitFact(waitRowById(ctx, input.waitId), input.scope),
      run: mapRunFact(admitted, event.sequence),
      progress: { checkpointRevision: nextCheckpoint, eventSequence: event.sequence },
      receipt: makeReceipt(receiptId, input.commandId, { runId: input.runId, waitId: input.waitId }, decisionDigest, receiptCommittedAt),
      event,
      ...(nextWaitFact !== undefined ? { nextWait: nextWaitFact } : {}),
      wakeScheduler: nextWaitFact === undefined,
      operationStatus: operationStatusNext,
    }
  }
  if (input.decision.kind === 'expire') {
    const waitUpdate = ctx.db.prepare(`UPDATE runtime_waits SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'open'`).run(atIso, input.waitId)
    if (Number(waitUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent wait expiration')
    const operationUpdate = ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'expired', outcome_kind = 'expired', outcome_outbound = 0,
           outcome_wait_id = ?, decision_id = NULL, decision_actor_id = NULL, current_wait_id = NULL, updated_at = ?
         WHERE id = ? AND status IN ('awaiting_input', 'awaiting_approval') AND input_version = ? AND current_wait_id = ?`
      )
      .run(input.waitId, atIso, waitOperationId, input.expectedInputRevision, input.waitId)
    if (Number(operationUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent operation expiration')
    const resultAudit = insertResultAudit(ctx, {
      runId: input.runId,
      operationId: waitOperationId,
      inputVersion: nextRevision,
      actorId: admitted.actorId,
      toolName: String(operation.tool_name),
      toolKind: String(operation.tool_kind),
      riskLevel: typeof operation.risk_level === 'string' ? operation.risk_level : null,
      outbound: false,
      ok: false,
      code: 'WAIT_EXPIRED',
      reason: 'expired',
      inputHash: String(operation.args_digest ?? hashHex(String(operation.execution_args))),
      argsDigest: typeof operation.args_digest === 'string' ? operation.args_digest : null,
      output: { text: '该调用未执行。', isError: true, truncated: false },
      at: input.now,
    })
    const callUpdate = ctx.db
      .prepare(
        `UPDATE runtime_lifecycle_calls SET conclusion = 'not-executed', result_ref = ?
         WHERE run_id = ? AND operation_id = ? AND conclusion IS NULL`
      )
      .run(resultAudit, input.runId, waitOperationId)
    if (Number(callUpdate.changes) !== 1) lifecycleFail('invalid-precondition', 'call already concluded')
    operationStatus = 'expired'
    const created = insertReceiptIfAbsent(ctx, {
      runId: input.runId,
      kind: 'wait.decision',
      commandId: input.commandId,
      targetId: input.waitId,
      digest: decisionDigest,
      result: { waitId: input.waitId, operationStatus },
      committedAt: input.now,
    })
    receiptId = created.receiptId
    const events: CommittedEvent[] = [
      appendEvent(ctx, input.runId, 'wait.closed', atIso, { wait: waitView(ctx.db, input.waitId) }),
      appendEvent(ctx, input.runId, 'operation.updated', atIso, { operation: operationView(ctx.db, waitOperationId) }),
    ]
    const nextCheckpoint = numberOf(admitted.run, 'checkpoint_revision') + 1
    const runUpdate = ctx.db
      .prepare(`UPDATE runtime_runs SET checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?`)
      .run(nextCheckpoint, atIso, input.runId, numberOf(admitted.run, 'checkpoint_revision'))
    if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent wait expiration')
    events.push(appendRunStatus(ctx, input.runId, admitted, admitted.run.status === 'waiting' ? 'waiting' : 'running', atIso))
    event = events[events.length - 1]!
    ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextCheckpoint
    return {
      wait: mapWaitFact(waitRowById(ctx, input.waitId), input.scope),
      run: mapRunFact(admitted, event.sequence),
      progress: { checkpointRevision: nextCheckpoint, eventSequence: event.sequence },
      receipt: makeReceipt(receiptId, input.commandId, { runId: input.runId, waitId: input.waitId }, decisionDigest, receiptCommittedAt),
      event,
      wakeScheduler: false,
      operationStatus,
    }
  }
  if (waitKind !== 'approval') lifecycleFail('invalid-precondition', 'input wait cannot be approved or rejected')
  const approve = input.decision.kind === 'approve'
  const actorId = approve ? input.decision.approvedBy : input.decision.rejectedBy
  const action = approve ? 'approve' : 'reject'
  const decisionId = `decision_${randomUUID()}`
  ctx.db
    .prepare(
      `INSERT INTO runtime_decisions (id, wait_id, operation_id, run_id, input_version, action, actor_id, actor_name, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .run(decisionId, input.waitId, waitOperationId, input.runId, input.expectedInputRevision, action, actorId, atIso)
  if (approve) {
    if (secretPaths !== undefined) {
      const secret = secretBindingOf(ctx, admitted, input.runId, operation, call)
      if (
        secret?.generation === undefined ||
        secret.deadline !== deadline ||
        input.approvalBinding !== undefined ||
        operation.current_wait_id !== input.waitId ||
        operation.status !== 'awaiting_approval'
      ) {
        lifecycleFail('invalid-precondition', 'secret input approval binding mismatch')
      }
    }
    const approveRuleRow = evidenceRuleRow(ctx, input.runId, waitOperationId, input.expectedInputRevision)
    if (storedEvidenceRule(approveRuleRow) === undefined) lifecycleFail('invalid-precondition', 'evidence rule is invalid')
    const persistedDigest = typeof operation.args_digest === 'string' ? operation.args_digest : undefined
    if (persistedDigest === undefined || !/^[0-9a-f]{64}$/.test(persistedDigest)) {
      lifecycleFail('invalid-precondition', 'operation input digest is missing')
    }
    if (
      textOf(approveRuleRow, 'input_digest') !== persistedDigest ||
      textOf(approveRuleRow, 'capability_ref') !== textOf(call, 'capability_ref') ||
      textOf(approveRuleRow, 'capability_revision') !== textOf(call, 'capability_revision') ||
      textOf(approveRuleRow, 'binding_revision') !== textOf(call, 'binding_revision')
    ) {
      lifecycleFail('invalid-precondition', 'evidence rule binding mismatch')
    }
    if (input.approvalBinding?.normalizedInputDigest !== undefined && input.approvalBinding.normalizedInputDigest !== persistedDigest) {
      lifecycleFail('invalid-precondition', 'approval digest mismatch')
    }
    const executionArgs = parseExecutionArgs(operation.execution_args)
    const actualAction = input.approvalBinding?.action ?? (typeof executionArgs._action === 'string' ? executionArgs._action : String(operation.tool_name))
    const actualTarget = input.approvalBinding?.target ?? (typeof executionArgs._target === 'string' ? executionArgs._target : String(operation.tool_name))
    const inputDigest = persistedDigest
    const binding: ApprovalBinding = {
      confirmedBy: actorId,
      action: actualAction,
      target: actualTarget,
      normalizedInputDigest: inputDigest,
      capabilityRevision: textOf(call, 'capability_revision') as ApprovalBinding['capabilityRevision'],
      bindingRevision: textOf(call, 'binding_revision'),
      semantics: input.approvalBinding?.semantics ?? 'confirmed-write',
      confirmedAt: input.now,
      approvalDeadline: deadline,
      waitId: input.waitId,
      inputRevision: input.expectedInputRevision,
    }
    ctx.db
      .prepare(
        `INSERT INTO runtime_lifecycle_approvals
          (wait_id, run_id, operation_id, input_revision, confirmed_by, action, target, input_digest,
           capability_revision, binding_revision, semantics, confirmed_at, deadline)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.waitId,
        input.runId,
        waitOperationId,
        input.expectedInputRevision,
        binding.confirmedBy,
        binding.action,
        binding.target,
        binding.normalizedInputDigest,
        binding.capabilityRevision,
        binding.bindingRevision,
        binding.semantics,
        input.now,
        deadline
      )
    ctx.db
      .prepare(`UPDATE runtime_waits SET status = 'approved', resolved_at = ?, decision_id = ? WHERE id = ? AND status = 'open'`)
      .run(atIso, decisionId, input.waitId)
    ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'ready', decision_id = ?, decision_actor_id = ?, current_wait_id = NULL, updated_at = ?
         WHERE id = ? AND status = 'awaiting_approval'`
      )
      .run(decisionId, actorId, atIso, waitOperationId)
    approvalBinding = binding
    operationStatus = 'ready'
  } else {
    const waitUpdate = ctx.db
      .prepare(
        `UPDATE runtime_waits SET status = 'rejected', resolved_at = ?, decision_id = ?
         WHERE id = ? AND run_id = ? AND operation_id = ? AND input_version = ? AND status = 'open'`
      )
      .run(atIso, decisionId, input.waitId, input.runId, waitOperationId, input.expectedInputRevision)
    if (Number(waitUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent rejection wait update')
    const resultAudit = insertResultAudit(ctx, {
      runId: input.runId,
      operationId: waitOperationId,
      inputVersion: nextRevision,
      actorId: admitted.actorId,
      toolName: String(operation.tool_name),
      toolKind: String(operation.tool_kind),
      riskLevel: typeof operation.risk_level === 'string' ? operation.risk_level : null,
      outbound: false,
      ok: false,
      code: 'WAIT_REJECTED',
      reason: 'rejected',
      inputHash: String(operation.args_digest ?? hashHex(String(operation.execution_args))),
      argsDigest: typeof operation.args_digest === 'string' ? operation.args_digest : null,
      output: { text: '该调用未执行。', isError: true, truncated: false },
      at: input.now,
    })
    const operationUpdate = ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'rejected', outcome_kind = 'rejected', outcome_outbound = 0,
           outcome_audit_id = ?, outcome_decision_id = ?, outcome_wait_id = ?, decision_id = ?, decision_actor_id = ?, current_wait_id = NULL, updated_at = ?
         WHERE id = ? AND run_id = ? AND input_version = ? AND current_wait_id = ? AND status = 'awaiting_approval'`
      )
      .run(resultAudit, decisionId, input.waitId, decisionId, actorId, atIso, waitOperationId, input.runId, input.expectedInputRevision, input.waitId)
    if (Number(operationUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent rejection operation update')
    const callUpdate = ctx.db
      .prepare(
        `UPDATE runtime_lifecycle_calls SET conclusion = 'not-executed', result_ref = ?
         WHERE run_id = ? AND operation_id = ? AND conclusion IS NULL`
      )
      .run(resultAudit, input.runId, waitOperationId)
    if (Number(callUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent rejection call update')
    operationStatus = 'rejected'
  }
  const created = insertReceiptIfAbsent(ctx, {
    runId: input.runId,
    kind: 'wait.decision',
    commandId: input.commandId,
    targetId: input.waitId,
    digest: decisionDigest,
    result: { waitId: input.waitId, decisionId, operationStatus, action },
    committedAt: input.now,
  })
  receiptId = created.receiptId
  const events: CommittedEvent[] = [
    appendEvent(ctx, input.runId, 'decision.recorded', atIso, { decision: decisionView(ctx.db, decisionId) }),
    appendEvent(ctx, input.runId, 'wait.closed', atIso, { wait: waitView(ctx.db, input.waitId) }),
    appendEvent(ctx, input.runId, 'operation.updated', atIso, { operation: operationView(ctx.db, waitOperationId) }),
  ]
  const nextCheckpoint = numberOf(admitted.run, 'checkpoint_revision') + 1
  const runUpdate = ctx.db
    .prepare(`UPDATE runtime_runs SET checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?`)
    .run(nextCheckpoint, atIso, input.runId, numberOf(admitted.run, 'checkpoint_revision'))
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent approval resolution')
  ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextCheckpoint
  event = events[events.length - 1]!
  return {
    wait: mapWaitFact(waitRowById(ctx, input.waitId), input.scope),
    run: mapRunFact(admitted, event.sequence),
    progress: { checkpointRevision: nextCheckpoint, eventSequence: event.sequence },
    receipt: makeReceipt(receiptId, input.commandId, { runId: input.runId, waitId: input.waitId }, decisionDigest, receiptCommittedAt),
    event,
    wakeScheduler: true,
    decisionId,
    ...(operationStatus !== undefined ? { operationStatus } : {}),
    ...(approvalBinding !== undefined ? { approval: approvalBinding } : {}),
  }
}

function parseOrdinaryReceiptSecretPaths(raw: unknown): string[] {
  if (raw === null || raw === undefined) return []
  if (typeof raw !== 'string') lifecycleFail('storage-failure', 'secret field metadata is invalid')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    lifecycleFail('storage-failure', 'secret field metadata is invalid')
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string' || item.length === 0)) {
    lifecycleFail('storage-failure', 'secret field metadata is invalid')
  }
  return [...new Set(parsed as string[])]
}

function validateOrdinaryReceiptInputShape(value: unknown): LifecycleOrdinaryReceiptInput {
  if (!isPlainRecord(value)) lifecycleFail('storage-failure', 'ordinary receipt input is invalid')
  const keys = Object.keys(value)
  if (keys.length !== 2 || keys[0] !== 'v' || keys[1] !== 'valuesRedacted') {
    lifecycleFail('storage-failure', 'ordinary receipt input is invalid')
  }
  if (value.v !== ORDINARY_RECEIPT_INPUT_VERSION) lifecycleFail('storage-failure', 'ordinary receipt input is invalid')
  if (!isPlainRecord(value.valuesRedacted)) lifecycleFail('storage-failure', 'ordinary receipt input is invalid')
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > ORDINARY_RECEIPT_INPUT_MAX_BYTES) {
    lifecycleFail('storage-failure', 'ordinary receipt input is invalid')
  }
  return { v: ORDINARY_RECEIPT_INPUT_VERSION, valuesRedacted: value.valuesRedacted }
}

function captureOrdinaryReceiptInput(
  codec: LifecycleOrdinaryReceiptCodec,
  input: LifecycleOrdinaryReceiptCaptureInput
): LifecycleOrdinaryReceiptInput | undefined {
  let captured: unknown
  try {
    captured = codec.captureSubmission(input)
  } catch {
    lifecycleFail('storage-failure', 'ordinary receipt input is invalid')
  }
  if (captured === undefined) return undefined
  return validateOrdinaryReceiptInputShape(captured)
}

function ordinaryReceiptMetadataForCall(ctx: LifecycleTxContext, runId: string, actorId: string, operation: DbRow): string | null {
  const codec = ctx.ordinaryReceiptCodec
  if (codec === undefined) return null
  if (textOf(operation, 'run_id') !== runId || textOf(operation, 'actor_id') !== actorId) {
    lifecycleFail('storage-failure', 'ordinary receipt operation binding is invalid')
  }
  const operationId = textOf(operation, 'id')
  const finalInputVersion = numberOf(operation, 'input_version')
  if (!Number.isSafeInteger(finalInputVersion) || finalInputVersion < 1) {
    lifecycleFail('storage-failure', 'ordinary receipt metadata is invalid')
  }
  const receiptRows = ctx.db
    .prepare(
      `SELECT r.command_id, r.target_id, r.result_json,
              w.id AS wait_row_id, w.run_id AS wait_run_id, w.actor_id AS wait_actor_id,
              w.operation_id AS wait_operation_id, w.kind AS wait_kind, w.status AS wait_status,
              w.input_version AS wait_input_version
       FROM runtime_lifecycle_receipts r
       LEFT JOIN runtime_waits w ON w.id = r.target_id AND w.run_id = r.run_id
       WHERE r.run_id = ? AND r.kind = 'wait.input'
       ORDER BY r.committed_at ASC, r.command_id ASC`
    )
    .all(runId)
    .map(rowOf)
  const entries: Array<{ readonly inputRevision: number; readonly receiptInput?: LifecycleOrdinaryReceiptInput }> = []
  const seenRevisions = new Set<number>()
  const seenWaits = new Set<string>()
  const seenSubmissions = new Set<string>()
  for (const row of receiptRows) {
    const rawResult = textOf(row, 'result_json')
    const relatedWaitOperation = maybeText(row, 'wait_operation_id') === operationId
    if (hasDuplicateJsonKeys(rawResult)) {
      if (relatedWaitOperation) lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawResult)
    } catch {
      if (relatedWaitOperation) lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
      continue
    }
    const related = maybeText(row, 'wait_operation_id') === operationId
    if (!isPlainRecord(parsed)) {
      if (related) lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
      continue
    }
    if (!related && parsed.operationId !== operationId) continue
    const waitId = parsed.waitId
    const submissionId = parsed.submissionId
    const inputRevision = parsed.inputRevision
    const operationStatus = parsed.operationStatus
    if (
      typeof waitId !== 'string' ||
      waitId.length === 0 ||
      typeof submissionId !== 'string' ||
      submissionId.length === 0 ||
      typeof inputRevision !== 'number' ||
      !Number.isSafeInteger(inputRevision) ||
      inputRevision < 1 ||
      typeof operationStatus !== 'string' ||
      operationStatus.length === 0 ||
      parsed.operationId !== operationId
    ) {
      lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
    }
    if (textOf(row, 'target_id') !== waitId) lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
    if (
      maybeText(row, 'wait_row_id') !== waitId ||
      maybeText(row, 'wait_run_id') !== runId ||
      maybeText(row, 'wait_actor_id') !== actorId ||
      maybeText(row, 'wait_operation_id') !== operationId ||
      maybeText(row, 'wait_kind') !== 'input' ||
      maybeText(row, 'wait_status') !== 'submitted'
    ) {
      lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
    }
    const waitInputVersion = numberOf(row, 'wait_input_version')
    if (!Number.isSafeInteger(waitInputVersion) || waitInputVersion < 1 || waitInputVersion + 1 !== inputRevision) {
      lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
    }
    const submissionRaw = ctx.db
      .prepare(
        `SELECT id, wait_id, operation_id, run_id, input_version, operation_status, submitted_by
         FROM runtime_input_submissions WHERE id = ?`
      )
      .get(submissionId)
    if (submissionRaw === undefined) lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
    const submission = rowOf(submissionRaw)
    if (
      textOf(submission, 'id') !== submissionId ||
      textOf(submission, 'wait_id') !== waitId ||
      textOf(submission, 'operation_id') !== operationId ||
      textOf(submission, 'run_id') !== runId ||
      numberOf(submission, 'input_version') !== waitInputVersion ||
      textOf(submission, 'operation_status') !== operationStatus ||
      textOf(submission, 'submitted_by') !== actorId
    ) {
      lifecycleFail('storage-failure', 'ordinary receipt binding is invalid')
    }
    if (seenRevisions.has(inputRevision) || seenWaits.has(waitId) || seenSubmissions.has(submissionId)) {
      lifecycleFail('storage-failure', 'ordinary receipt chain conflict')
    }
    if (inputRevision < 2 || inputRevision > finalInputVersion) {
      lifecycleFail('storage-failure', 'ordinary receipt chain conflict')
    }
    seenRevisions.add(inputRevision)
    seenWaits.add(waitId)
    seenSubmissions.add(submissionId)
    if (Object.prototype.hasOwnProperty.call(parsed, 'receiptInput')) {
      entries.push({ inputRevision, receiptInput: validateOrdinaryReceiptInputShape(parsed.receiptInput) })
    } else {
      entries.push({ inputRevision })
    }
  }
  if (entries.length === 0) return null
  entries.sort((left, right) => left.inputRevision - right.inputRevision)
  if (entries[entries.length - 1]!.inputRevision !== finalInputVersion) return null
  if (entries.length !== finalInputVersion - 1) return null
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index]!.inputRevision !== index + 2) return null
  }
  if (entries.some((entry) => entry.receiptInput === undefined)) return null
  const approvals = ctx.db
    .prepare('SELECT wait_id, input_revision, run_id, operation_id FROM runtime_lifecycle_approvals WHERE run_id = ? AND operation_id = ?')
    .all(runId, operationId)
    .map(rowOf)
  for (const approval of approvals) {
    const approvalRevision = numberOf(approval, 'input_revision')
    if (
      textOf(approval, 'run_id') !== runId ||
      textOf(approval, 'operation_id') !== operationId ||
      !Number.isSafeInteger(approvalRevision) ||
      approvalRevision < 1 ||
      approvalRevision > finalInputVersion
    ) {
      lifecycleFail('storage-failure', 'ordinary receipt approval binding is invalid')
    }
  }
  const dispatches = ctx.db
    .prepare(
      'SELECT dispatch_id, approval_wait_id, input_revision, run_id, operation_id FROM runtime_lifecycle_dispatches WHERE run_id = ? AND operation_id = ?'
    )
    .all(runId, operationId)
    .map(rowOf)
  if (dispatches.length > 1) lifecycleFail('storage-failure', 'ordinary receipt dispatch binding is invalid')
  if (dispatches.length === 0) {
    if (approvals.length > 0) lifecycleFail('storage-failure', 'ordinary receipt approval binding is invalid')
  } else {
    const dispatch = dispatches[0]!
    if (
      textOf(dispatch, 'run_id') !== runId ||
      textOf(dispatch, 'operation_id') !== operationId ||
      numberOf(dispatch, 'input_revision') !== finalInputVersion
    ) {
      lifecycleFail('storage-failure', 'ordinary receipt dispatch binding is invalid')
    }
    const approvalWaitId = textOf(dispatch, 'approval_wait_id')
    const matchedApproval = approvals.find((approval) => textOf(approval, 'wait_id') === approvalWaitId)
    if (matchedApproval === undefined || numberOf(matchedApproval, 'input_revision') !== finalInputVersion) {
      lifecycleFail('storage-failure', 'ordinary receipt dispatch binding is invalid')
    }
    const currentApprovals = approvals.filter((approval) => numberOf(approval, 'input_revision') === finalInputVersion)
    if (currentApprovals.length !== 1 || textOf(currentApprovals[0]!, 'wait_id') !== approvalWaitId) {
      lifecycleFail('storage-failure', 'ordinary receipt approval binding is invalid')
    }
  }
  let metadata: unknown
  try {
    metadata = codec.formatMetadata({
      operationId,
      inputVersion: finalInputVersion,
      secretFieldPaths: parseOrdinaryReceiptSecretPaths(operation.secret_fields),
      submissions: entries.map((entry) => ({
        inputVersion: entry.inputRevision,
        valuesRedacted: entry.receiptInput!.valuesRedacted,
      })),
    })
  } catch {
    lifecycleFail('storage-failure', 'ordinary receipt metadata is invalid')
  }
  if (metadata === undefined) return null
  if (typeof metadata !== 'string' || Buffer.byteLength(metadata, 'utf8') > 4096) {
    lifecycleFail('storage-failure', 'ordinary receipt metadata is invalid')
  }
  return metadata
}

function auditSource(admitted: AdmittedRun, audit: AuditFact | undefined): { source: 'subject' | 'system'; actorRef: string } {
  if (audit?.source === 'system') return { source: 'system', actorRef: 'control' }
  return { source: 'subject', actorRef: admitted.subjectId }
}

function recordAuthorizationBlock(ctx: LifecycleTxContext, input: RecordAuthorizationBlockInput): AuthorizationRoundFact {
  assertEpoch(input.blockedAt, 'blockedAt')
  assertEpoch(input.deadline, 'deadline')
  assertRevision(input.expectedProgress.checkpointRevision, 'expectedProgress.checkpointRevision')
  assertNonEmpty(input.expectedProgress.pendingStep, 'expectedProgress.pendingStep')
  if (input.deadline <= input.blockedAt) lifecycleFail('invalid-precondition', 'deadline must be after blockedAt')
  if (!LIFECYCLE_AUDIT_REASONS.has(input.reason)) lifecycleFail('invalid-precondition', 'invalid lifecycle audit reason')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.expectedProgress.checkpointRevision)
  const atIso = isoAt(input.blockedAt)
  const source = auditSource(admitted, input.audit)
  if (input.expectedRound === null) {
    if (currentOpenRound(ctx, input.runId) !== undefined) lifecycleFail('invalid-precondition', 'an authorization round is already open')
    if (closedDeadlineRoundAt(ctx, input.runId, input.expectedProgress.checkpointRevision) !== undefined) {
      lifecycleFail('invalid-precondition', 'authorization deadline expired at current checkpoint')
    }
    const roundId = `round_${randomUUID()}`
    const blockId = `blk_${randomUUID().replace(/-/g, '')}`
    ctx.db
      .prepare(
        `INSERT INTO runtime_lifecycle_authorization_rounds
          (run_id, round_id, revision, first_blocked_at, deadline, status, pending_step, checkpoint_revision,
           accepted_revision, accepted_receipt_id, context_ref, context_valid_until, claimed_epoch, closed_at, close_reason)
         VALUES (?, ?, 1, ?, ?, 'open', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`
      )
      .run(input.runId, roundId, input.blockedAt, input.deadline, input.expectedProgress.pendingStep, input.expectedProgress.checkpointRevision)
    insertRunAudit(ctx, {
      runId: input.runId,
      kind: 'authorization.blocked',
      source: source.source,
      actorRef: source.actorRef,
      roundId,
      roundRevision: 1,
      reason: input.reason,
      recordedAt: input.blockedAt,
    })
    const runUpdate = ctx.db
      .prepare(`UPDATE runtime_runs SET status = 'waiting', updated_at = ? WHERE id = ? AND status IN ('queued','running','waiting')`)
      .run(atIso, input.runId)
    if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization block')
    const opened = appendRunStatus(ctx, input.runId, admitted, 'waiting', atIso, false, {
      state: 'required',
      blockId,
      requestRevision: 1,
      deadline: input.deadline,
    })
    ctx.db
      .prepare(
        `INSERT INTO runtime_authorization_blocks
          (run_id, block_id, round_id, opening_revision, opened_event_seq)
         VALUES (?, ?, ?, 1, ?)`
      )
      .run(input.runId, blockId, roundId, opened.sequence)
    ;(admitted.run as Record<string, unknown>).status = 'waiting'
    const row = loadRoundRow(ctx, input.runId, roundId)
    return { ...roundFact(row, input.scope, input.runId), blockId }
  }
  if (input.expectedRound.roundId.trim().length === 0) lifecycleFail('invalid-precondition', 'invalid round id')
  const round = loadRoundRow(ctx, input.runId, input.expectedRound.roundId)
  if (numberOf(round, 'deadline') !== input.expectedRound.deadline) lifecycleFail('invalid-precondition', 'round deadline mismatch')
  if (numberOf(round, 'revision') !== input.expectedRound.revision) lifecycleFail('invalid-precondition', 'round revision mismatch')
  if (textOf(round, 'status') === 'closed') lifecycleFail('invalid-precondition', 'round is closed')
  if (numberOf(round, 'checkpoint_revision') !== input.expectedProgress.checkpointRevision) {
    lifecycleFail('invalid-precondition', 'round progress mismatch')
  }
  if (
    textOf(round, 'status') === 'open' &&
    numberOf(round, 'revision') === input.expectedRound.revision &&
    numberOf(round, 'deadline') === input.expectedRound.deadline &&
    textOf(round, 'pending_step') === input.expectedProgress.pendingStep
  ) {
    return roundFactWithBlock(ctx.db, round, input.scope, input.runId)
  }
  const nextRevision = numberOf(round, 'revision') + 1
  const blockId = `blk_${randomUUID().replace(/-/g, '')}`
  const update = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_authorization_rounds
       SET revision = ?, status = 'open', pending_step = ?, checkpoint_revision = ?,
           accepted_revision = NULL, accepted_receipt_id = NULL, context_ref = NULL, context_valid_until = NULL,
           claimed_epoch = NULL
       WHERE run_id = ? AND round_id = ? AND revision = ? AND status <> 'closed' AND deadline = ?`
    )
    .run(
      nextRevision,
      input.expectedProgress.pendingStep,
      input.expectedProgress.checkpointRevision,
      input.runId,
      input.expectedRound.roundId,
      input.expectedRound.revision,
      input.expectedRound.deadline
    )
  if (Number(update.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization re-block')
  insertRunAudit(ctx, {
    runId: input.runId,
    kind: 'authorization.revoked',
    source: source.source,
    actorRef: source.actorRef,
    roundId: input.expectedRound.roundId,
    roundRevision: nextRevision,
    reason: input.reason,
    recordedAt: input.blockedAt,
  })
  const runUpdate = ctx.db
    .prepare(`UPDATE runtime_runs SET status = 'waiting', updated_at = ? WHERE id = ? AND status IN ('queued','running','waiting')`)
    .run(atIso, input.runId)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization re-block run')
  const opened = appendRunStatus(ctx, input.runId, admitted, 'waiting', atIso, false, {
    state: 'required',
    blockId,
    requestRevision: nextRevision,
    deadline: input.deadline,
  })
  ctx.db
    .prepare(
      `INSERT INTO runtime_authorization_blocks
        (run_id, block_id, round_id, opening_revision, opened_event_seq)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(input.runId, blockId, input.expectedRound.roundId, nextRevision, opened.sequence)
  ;(admitted.run as Record<string, unknown>).status = 'waiting'
  return { ...roundFact(loadRoundRow(ctx, input.runId, input.expectedRound.roundId), input.scope, input.runId), blockId }
}

function resumeAuthorization(ctx: LifecycleTxContext, input: ResumeAuthorizationInput): AuthorizationResumeReceipt {
  assertRevision(input.round.revision, 'round.revision')
  assertRevision(input.acceptedRevision, 'acceptedRevision')
  assertEpoch(input.round.deadline, 'round.deadline')
  assertEpoch(input.contextValidUntil, 'contextValidUntil')
  assertEpoch(input.now, 'now')
  assertNonEmpty(input.round.roundId, 'roundId')
  assertNonEmpty(input.contextRef, 'contextRef')
  if (input.grant === null) lifecycleFail('invalid-precondition', 'authority grant is required')
  assertNonEmpty(input.grant.proofRef, 'grant.proofRef')
  assertEpoch(input.grant.validUntil, 'grant.validUntil')
  if (input.acceptedRevision !== input.round.revision + 1) lifecycleFail('invalid-precondition', 'accepted revision mismatch')
  if (input.now >= input.round.deadline) lifecycleFail('deadline-expired', 'authorization deadline expired')
  if (input.now >= input.contextValidUntil) lifecycleFail('invalid-precondition', 'authorization context expired')
  if (input.now >= input.grant.validUntil) lifecycleFail('invalid-precondition', 'authority grant expired')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  const digest = hashDecision({
    roundId: input.round.roundId,
    requestRevision: input.round.revision,
    acceptedRevision: input.acceptedRevision,
    contextRef: input.contextRef,
    deadline: input.round.deadline,
  })
  const existing = storedReceipt(ctx, input.runId, 'authorization.resume', input.commandId)
  if (existing !== undefined) {
    if (textOf(existing, 'digest') !== digest || textOf(existing, 'target_id') !== input.round.roundId) {
      lifecycleFail('conflict', 'command id reused with different request')
    }
    const round = loadRoundRow(ctx, input.runId, input.round.roundId)
    if (
      (textOf(round, 'status') !== 'resumed' && textOf(round, 'status') !== 'claimed') ||
      numberOf(round, 'accepted_revision') !== numberOf(round, 'revision') ||
      numberOf(round, 'accepted_revision') !== input.acceptedRevision ||
      textOf(round, 'context_ref') !== input.contextRef ||
      numberOf(round, 'deadline') !== input.round.deadline ||
      (typeof round.context_valid_until === 'number' && input.now >= round.context_valid_until)
    ) {
      lifecycleFail('invalid-precondition', 'authorization replay is no longer valid')
    }
    let requestRevision = input.round.revision
    let storedPublic: Record<string, unknown> | undefined
    try {
      const parsed = JSON.parse(textOf(existing, 'result_json')) as Record<string, unknown>
      if (typeof parsed.requestRevision === 'number') requestRevision = parsed.requestRevision
      if (isPlainRecord(parsed.publicResume)) storedPublic = parsed.publicResume
    } catch {
      lifecycleFail('storage-failure', 'invalid stored receipt result')
    }
    if (input.publicResume !== undefined) {
      if (
        storedPublic === undefined ||
        storedPublic.v !== 1 ||
        storedPublic.runId !== input.runId ||
        storedPublic.blockId !== input.publicResume.blockId ||
        storedPublic.requestRevision !== input.publicResume.requestRevision ||
        storedPublic.acceptedRevision !== input.acceptedRevision ||
        storedPublic.deadline !== isoAt(input.round.deadline)
      ) {
        lifecycleFail('conflict', 'public resume replay metadata mismatch')
      }
    }
    return {
      id: textOf(existing, 'receipt_id'),
      scope: input.scope,
      runId: input.runId,
      roundId: input.round.roundId,
      requestRevision,
      acceptedRevision: input.acceptedRevision,
      deadline: input.round.deadline,
      contextRef: input.contextRef,
      committedAt: epochOf(existing.committed_at),
      wakeScheduler: false,
      ...(storedPublic !== undefined && typeof storedPublic.blockId === 'string' ? { blockId: storedPublic.blockId } : {}),
      ...(storedPublic !== undefined && typeof storedPublic.requestRevision === 'number' ? { publicRequestRevision: storedPublic.requestRevision } : {}),
    }
  }
  const round = loadRoundRow(ctx, input.runId, input.round.roundId)
  if (textOf(round, 'status') !== 'open') lifecycleFail('invalid-precondition', 'authorization round is not open')
  if (numberOf(round, 'revision') !== input.round.revision) lifecycleFail('invalid-precondition', 'round revision mismatch')
  if (numberOf(round, 'deadline') !== input.round.deadline) lifecycleFail('invalid-precondition', 'round deadline mismatch')
  if (numberOf(round, 'checkpoint_revision') !== numberOf(admitted.run, 'checkpoint_revision')) {
    lifecycleFail('invalid-precondition', 'authorization checkpoint mismatch')
  }
  if (textOf(round, 'pending_step').length === 0) lifecycleFail('invalid-precondition', 'authorization pending step missing')
  const effectiveContextUntil = Math.min(input.contextValidUntil, input.grant.validUntil)
  if (input.now >= effectiveContextUntil) lifecycleFail('invalid-precondition', 'authorization context or grant expired')
  const nextRevision = input.round.revision + 1
  const atIso = isoAt(input.now)
  const source = auditSource(admitted, input.audit)
  const receiptId = `receipt_${randomUUID()}`
  let publicBlockId: string | undefined
  if (input.publicResume !== undefined) {
    if (input.publicResume.requestRevision !== input.round.revision) lifecycleFail('invalid-precondition', 'public resume revision mismatch')
    const block = ctx.db
      .prepare(
        `SELECT b.block_id FROM runtime_authorization_blocks b
         JOIN runtime_lifecycle_authorization_rounds r ON r.run_id = b.run_id AND r.round_id = b.round_id
         WHERE b.run_id = ? AND b.block_id = ? AND b.round_id = ?
           AND b.opening_revision = ? AND r.status = 'open' AND r.revision = ? AND r.deadline = ?`
      )
      .get(input.runId, input.publicResume.blockId, input.round.roundId, input.publicResume.requestRevision, input.round.revision, input.round.deadline)
    if (block === undefined) lifecycleFail('invalid-precondition', 'public authorization block does not match current round')
    publicBlockId = input.publicResume.blockId
  }
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_receipts
        (run_id, kind, command_id, target_id, digest, result_json, receipt_id, committed_at)
       VALUES (?, 'authorization.resume', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.runId,
      input.commandId,
      input.round.roundId,
      digest,
      JSON.stringify({
        requestRevision: input.round.revision,
        acceptedRevision: nextRevision,
        contextRef: input.contextRef,
        contextValidUntil: effectiveContextUntil,
        deadline: input.round.deadline,
        proofRef: input.grant.proofRef,
        grantValidUntil: input.grant.validUntil,
        ...(input.publicResume === undefined
          ? {}
          : {
              publicResume: {
                v: 1,
                runId: input.runId,
                blockId: input.publicResume.blockId,
                requestRevision: input.publicResume.requestRevision,
                acceptedRevision: nextRevision,
                deadline: isoAt(input.round.deadline),
              },
            }),
      }),
      receiptId,
      input.now
    )
  const update = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_authorization_rounds
       SET revision = ?, accepted_revision = ?, accepted_receipt_id = ?, context_ref = ?, context_valid_until = ?,
           status = 'resumed', claimed_epoch = NULL
       WHERE run_id = ? AND round_id = ? AND revision = ? AND status = 'open' AND deadline = ?`
    )
    .run(
      nextRevision,
      nextRevision,
      receiptId,
      input.contextRef,
      effectiveContextUntil,
      input.runId,
      input.round.roundId,
      input.round.revision,
      input.round.deadline
    )
  if (Number(update.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization resume')
  const runUpdate = ctx.db
    .prepare(`UPDATE runtime_runs SET status = 'queued', updated_at = ? WHERE id = ? AND status IN ('queued','running','waiting')`)
    .run(atIso, input.runId)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization resume run')
  insertRunAudit(ctx, {
    runId: input.runId,
    kind: 'authorization.resumed',
    source: source.source,
    actorRef: source.actorRef,
    roundId: input.round.roundId,
    roundRevision: nextRevision,
    reason: 'resumed',
    recordedAt: input.now,
  })
  appendRunStatus(ctx, input.runId, admitted, 'queued', atIso)
  ;(admitted.run as Record<string, unknown>).status = 'queued'
  return {
    id: receiptId,
    scope: input.scope,
    runId: input.runId,
    roundId: input.round.roundId,
    requestRevision: input.round.revision,
    acceptedRevision: nextRevision,
    deadline: input.round.deadline,
    contextRef: input.contextRef,
    committedAt: input.now,
    wakeScheduler: true,
    ...(publicBlockId === undefined ? {} : { blockId: publicBlockId, publicRequestRevision: input.round.revision }),
  }
}

function resolveAuthorizationDeadline(ctx: LifecycleTxContext, input: ResolveAuthorizationDeadlineInput): AuthorizationDeadlineResolution {
  assertEpoch(input.now, 'now')
  assertEpoch(input.round.deadline, 'round.deadline')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  const round = loadRoundRow(ctx, input.runId, input.round.roundId)
  if (numberOf(round, 'deadline') !== input.round.deadline) lifecycleFail('invalid-precondition', 'round deadline mismatch')
  const currentStatus = textOf(round, 'status')
  if (currentStatus === 'closed') {
    if (round.close_reason !== 'deadline-expired') lifecycleFail('invalid-precondition', 'round closed for another reason')
    return {
      round: roundFact(round, input.scope, input.runId),
      closed: true,
      at: input.now,
    }
  }
  if (runIsTerminal(admitted)) lifecycleFail('invalid-precondition', 'run is terminal')
  if (currentStatus !== 'open' && currentStatus !== 'resumed' && currentStatus !== 'claimed') {
    lifecycleFail('invalid-precondition', 'round cannot expire')
  }
  if (numberOf(round, 'revision') !== input.round.revision) lifecycleFail('invalid-precondition', 'round revision mismatch')
  if (currentStatus === 'claimed') {
    return { round: roundFact(round, input.scope, input.runId), closed: false, at: input.now }
  }
  if (numberOf(round, 'checkpoint_revision') !== numberOf(admitted.run, 'checkpoint_revision')) {
    lifecycleFail('invalid-precondition', 'authorization checkpoint mismatch')
  }
  if (input.now < input.round.deadline) {
    return { round: roundFact(round, input.scope, input.runId), closed: false, at: input.now }
  }
  const atIso = isoAt(input.now)
  const update = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_authorization_rounds
       SET status = 'closed', close_reason = 'deadline-expired', closed_at = ?,
           accepted_revision = NULL, accepted_receipt_id = NULL, context_ref = NULL, context_valid_until = NULL,
           claimed_epoch = NULL
       WHERE run_id = ? AND round_id = ? AND revision = ? AND status IN ('open','resumed','claimed') AND deadline = ?`
    )
    .run(input.now, input.runId, input.round.roundId, input.round.revision, input.round.deadline)
  if (Number(update.changes) !== 1) lifecycleFail('conflict', 'concurrent deadline resolution')
  const source = auditSource(admitted, input.audit)
  insertRunAudit(ctx, {
    runId: input.runId,
    kind: 'authorization.deadline-expired',
    source: source.source,
    actorRef: source.actorRef,
    roundId: input.round.roundId,
    roundRevision: numberOf(round, 'revision'),
    reason: 'expired',
    recordedAt: input.now,
  })
  const runUpdate = ctx.db
    .prepare(`UPDATE runtime_runs SET status = 'waiting', updated_at = ? WHERE id = ? AND status IN ('queued','running','waiting')`)
    .run(atIso, input.runId)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent deadline run update')
  const event = appendRunStatus(ctx, input.runId, admitted, 'waiting', atIso)
  ;(admitted.run as Record<string, unknown>).status = 'waiting'
  return {
    round: roundFact(loadRoundRow(ctx, input.runId, input.round.roundId), input.scope, input.runId),
    closed: true,
    at: input.now,
    receipt: transientReceipt(input.commandId, { runId: input.runId }, input, input.now),
    event,
  }
}

function operationResultFact(input: {
  scope: TrustedScope
  runId: string
  operationId: string
  attemptId: string
  conclusion: OperationResultFact['conclusion']
  resultRef: string
  evidenceRef?: string
  recordedAt: number
  dispatchId?: string
  resultText?: string
  isError?: boolean
  truncated?: boolean
}): OperationResultFact {
  return {
    operationId: input.operationId,
    scope: input.scope,
    runId: input.runId,
    attemptId: input.attemptId,
    conclusion: input.conclusion,
    resultRef: input.resultRef,
    ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef } : {}),
    recordedAt: input.recordedAt,
    ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
    ...(input.resultText !== undefined ? { resultText: input.resultText } : {}),
    ...(input.isError !== undefined ? { isError: input.isError } : {}),
    ...(input.truncated !== undefined ? { truncated: input.truncated } : {}),
  }
}

function beginCallExecution(
  ctx: LifecycleTxContext,
  input: {
    readonly scope: TrustedScope
    readonly runId: string
    readonly operationId: string
    readonly owner: ExecutionOwner
    readonly expectedCheckpointRevision: number
    readonly now: number
  }
): { readonly ok: true } {
  assertEpoch(input.now, 'now')
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  assertOwnerMatches(admitted, input.owner)
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(input.operationId))
  if (operation.run_id !== input.runId) lifecycleFail('not-found', 'operation not found')
  const approved = ctx.db
    .prepare('SELECT 1 AS found FROM runtime_lifecycle_approvals WHERE run_id = ? AND operation_id = ? LIMIT 1')
    .get(input.runId, input.operationId)
  if (approved !== undefined) lifecycleFail('invalid-precondition', 'approved write cannot enter ordinary execution')
  if (operation.status !== 'ready') lifecycleFail('invalid-precondition', 'operation is not ready')
  const updated = ctx.db
    .prepare(`UPDATE runtime_operations SET status = 'dispatching', updated_at = ? WHERE id = ? AND status = 'ready'`)
    .run(isoAt(input.now), input.operationId)
  if (Number(updated.changes) !== 1) lifecycleFail('conflict', 'operation execution conflict')
  return { ok: true }
}

function recordOrdinaryResult(ctx: LifecycleTxContext, input: RecordOrdinaryResultInput): RecordOrdinaryResultResult {
  assertEpoch(input.now, 'now')
  assertDigest(input.resultDigest, 'resultDigest')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  if (input.owner === undefined) lifecycleFail('invalid-precondition', 'owner is required')
  if (input.expectedCheckpointRevision === undefined) lifecycleFail('invalid-precondition', 'expected checkpoint is required')
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  assertOwnerMatches(admitted, input.owner)
  const call = findCall(ctx, input.runId, input.operationId)
  if (call.batch_id !== input.batchId) lifecycleFail('invalid-precondition', 'batch mismatch')
  if (call.conclusion !== null && call.conclusion !== undefined) lifecycleFail('conflict', 'call already concluded')
  assertPriorCallsConcluded(ctx, input.runId, input.batchId, numberOf(call, 'ordinal'))
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(input.operationId))
  if (operation.run_id !== input.runId) lifecycleFail('not-found', 'operation not found')
  const approved = ctx.db
    .prepare('SELECT 1 AS found FROM runtime_lifecycle_approvals WHERE run_id = ? AND operation_id = ? LIMIT 1')
    .get(input.runId, input.operationId)
  if (approved !== undefined) lifecycleFail('invalid-precondition', 'approved write cannot record an ordinary result')
  if (input.inputRevision !== undefined && numberOf(operation, 'input_version') !== input.inputRevision) {
    lifecycleFail('invalid-precondition', 'operation input revision mismatch')
  }
  if (input.capabilityRevision !== undefined && textOf(call, 'capability_revision') !== input.capabilityRevision) {
    lifecycleFail('invalid-precondition', 'capability revision mismatch')
  }
  if (input.bindingRevision !== undefined && textOf(call, 'binding_revision') !== input.bindingRevision) {
    lifecycleFail('invalid-precondition', 'binding revision mismatch')
  }
  if (operation.status !== 'ready' && operation.status !== 'dispatching') {
    lifecycleFail('invalid-precondition', 'operation cannot record an ordinary result')
  }
  const conclusion = input.conclusion ?? 'succeeded'
  if (conclusion !== 'succeeded' && conclusion !== 'failed' && conclusion !== 'unknown' && conclusion !== 'not-executed') {
    lifecycleFail('invalid-precondition', 'invalid ordinary result conclusion')
  }
  const atIso = isoAt(input.now)
  const text =
    input.resultText ??
    (conclusion === 'unknown' ? '操作结果不明。' : conclusion === 'failed' ? '操作失败。' : conclusion === 'not-executed' ? '该调用未执行。' : '操作完成。')
  const isError = input.isError ?? conclusion !== 'succeeded'
  const truncated = input.truncated ?? false
  if (input.resultRef !== undefined) assertNonEmpty(input.resultRef, 'resultRef')
  const resultAudit = insertResultAudit(ctx, {
    ...(input.resultRef === undefined ? {} : { id: input.resultRef }),
    runId: input.runId,
    operationId: input.operationId,
    inputVersion: numberOf(operation, 'input_version'),
    actorId: admitted.actorId,
    toolName: String(operation.tool_name),
    toolKind: String(operation.tool_kind),
    riskLevel: typeof operation.risk_level === 'string' ? operation.risk_level : null,
    outbound: conclusion !== 'not-executed',
    ok: conclusion === 'succeeded',
    code: conclusion === 'failed' ? 'OPERATION_FAILED' : conclusion === 'not-executed' ? 'OPERATION_NOT_EXECUTED' : null,
    reason:
      conclusion === 'unknown' ? 'recovery_unconfirmed' : conclusion === 'failed' ? 'operation failed' : conclusion === 'not-executed' ? 'not-executed' : null,
    inputHash: typeof operation.args_digest === 'string' ? operation.args_digest : input.resultDigest,
    argsDigest: typeof operation.args_digest === 'string' ? operation.args_digest : null,
    output: { text, isError, truncated },
    at: input.now,
  })
  const callUpdate = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_calls SET conclusion = ?, result_ref = ?
       WHERE run_id = ? AND batch_id = ? AND ordinal = ? AND conclusion IS NULL`
    )
    .run(conclusion, resultAudit, input.runId, input.batchId, numberOf(call, 'ordinal'))
  if (Number(callUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent call result')
  const status = conclusion === 'not-executed' ? 'cancelled' : conclusion
  const outbound = conclusion === 'not-executed' ? 0 : 1
  const retryable = conclusion === 'failed' || conclusion === 'unknown' ? 0 : null
  const code = conclusion === 'failed' ? 'OPERATION_FAILED' : conclusion === 'not-executed' ? 'OPERATION_NOT_EXECUTED' : null
  const reason =
    conclusion === 'unknown' ? 'recovery_unconfirmed' : conclusion === 'failed' ? 'operation failed' : conclusion === 'not-executed' ? 'not-executed' : null
  ctx.db
    .prepare(
      `UPDATE runtime_operations SET status = ?, outcome_kind = ?, outcome_outbound = ?, outcome_code = ?,
         outcome_reason = ?, outcome_retryable = ?, outcome_audit_id = ?, outcome_result_summary = ?,
         outcome_elapsed_ms = 0, updated_at = ? WHERE id = ?`
    )
    .run(status, status, outbound, code, reason, retryable, resultAudit, text, atIso, input.operationId)
  const currentCheckpoint = numberOf(admitted.run, 'checkpoint_revision')
  if (input.nextProgress !== undefined && input.nextProgress.checkpointRevision !== currentCheckpoint + 1) {
    lifecycleFail('invalid-precondition', 'next progress must advance exactly one checkpoint')
  }
  const nextCheckpoint = currentCheckpoint + 1
  updateRunCheckpoint(ctx, admitted, nextCheckpoint, atIso)
  applyAuthorizationClosure(
    ctx,
    admitted,
    input.authorizationClosure,
    {
      scope: input.scope,
      runId: input.runId,
      ...(input.audit === undefined ? {} : { audit: input.audit }),
      now: input.now,
    },
    { ...(input.nextProgress === undefined ? {} : { nextProgress: input.nextProgress }), resultRef: resultAudit }
  )
  const event = appendEvent(ctx, input.runId, 'operation.updated', atIso, {
    operation: operationView(ctx.db, input.operationId),
  })
  return {
    result: operationResultFact({
      scope: input.scope,
      runId: input.runId,
      operationId: input.operationId,
      attemptId: input.attemptId,
      conclusion,
      resultRef: resultAudit,
      ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef } : {}),
      recordedAt: input.now,
      ...(input.resultText !== undefined ? { resultText: input.resultText } : {}),
      isError,
      truncated,
    }),
    receipt: transientReceipt(input.commandId, { runId: input.runId, operationId: input.operationId }, input, input.now),
    event,
  }
}

function dispatchFact(row: DbRow, scope: TrustedScope, approval?: ApprovalBinding, settled?: WriteOutcomeFact): WriteDispatchFact {
  const base: WriteDispatchFact = {
    dispatchId: textOf(row, 'dispatch_id'),
    operationId: textOf(row, 'operation_id'),
    scope,
    runId: textOf(row, 'run_id'),
    owner: { instanceId: textOf(row, 'owner_instance'), epoch: numberOf(row, 'owner_epoch') },
    inputRevision: numberOf(row, 'input_revision'),
    capabilityRevision: textOf(row, 'capability_revision') as WriteDispatchFact['capabilityRevision'],
    bindingRevision: textOf(row, 'binding_revision'),
    requestDigest: textOf(row, 'request_digest') as ContentDigest,
    actualAction: approval?.action ?? '',
    actualTarget: approval?.target ?? '',
    approval:
      approval ??
      ({
        confirmedBy: '',
        action: '',
        target: '',
        normalizedInputDigest: textOf(row, 'request_digest') as ContentDigest,
        capabilityRevision: textOf(row, 'capability_revision') as ApprovalBinding['capabilityRevision'],
        bindingRevision: textOf(row, 'binding_revision'),
        semantics: 'confirmed-write',
        confirmedAt: epochOf(row.consumed_at),
        approvalDeadline: numberOf(row, 'permission_valid_until'),
        waitId: textOf(row, 'approval_wait_id'),
        inputRevision: numberOf(row, 'input_revision'),
      } as ApprovalBinding),
    permissionRef: textOf(row, 'permission_ref'),
    consumedAt: epochOf(row.consumed_at),
    qualificationConsumed: true,
    ...(settled !== undefined ? { settled } : {}),
  }
  return base
}

function consumeWriteDispatch(ctx: LifecycleTxContext, input: ConsumeWriteDispatchInput): ConsumeWriteDispatchResult {
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertRevision(input.expectedInputRevision, 'expectedInputRevision')
  assertDigest(input.requestDigest, 'requestDigest')
  assertEpoch(input.now, 'now')
  assertNonEmpty(input.dispatchId, 'dispatchId')
  assertNonEmpty(input.permissionRef, 'permissionRef')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  assertRunOpen(admitted)
  const existing = ctx.db
    .prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ? OR operation_id = ?')
    .get(input.dispatchId, input.operationId)
  if (existing !== undefined) {
    const row = rowOf(existing)
    if (
      textOf(row, 'dispatch_id') !== input.dispatchId ||
      textOf(row, 'operation_id') !== input.operationId ||
      textOf(row, 'run_id') !== input.runId ||
      textOf(row, 'owner_instance') !== input.owner.instanceId ||
      numberOf(row, 'owner_epoch') !== input.owner.epoch
    ) {
      lifecycleFail('conflict', 'dispatch identity conflict')
    }
    const persistedApprovalRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_approvals WHERE wait_id = ?').get(textOf(row, 'approval_wait_id'))
    if (persistedApprovalRow === undefined) lifecycleFail('storage-failure', 'persisted approval missing')
    const pa = rowOf(persistedApprovalRow)
    if (
      textOf(pa, 'run_id') !== input.runId ||
      textOf(pa, 'operation_id') !== input.operationId ||
      textOf(pa, 'confirmed_by') !== input.approval.confirmedBy ||
      textOf(pa, 'action') !== input.approval.action ||
      textOf(pa, 'target') !== input.approval.target ||
      textOf(pa, 'input_digest') !== input.approval.normalizedInputDigest ||
      numberOf(pa, 'deadline') !== input.approval.approvalDeadline ||
      numberOf(pa, 'input_revision') !== input.approval.inputRevision ||
      textOf(pa, 'semantics') !== input.approval.semantics
    ) {
      lifecycleFail('invalid-precondition', 'approval binding mismatch')
    }
    const persistedApproval = {
      confirmedBy: textOf(pa, 'confirmed_by'),
      action: textOf(pa, 'action'),
      target: textOf(pa, 'target'),
      normalizedInputDigest: textOf(pa, 'input_digest') as ApprovalBinding['normalizedInputDigest'],
      capabilityRevision: textOf(pa, 'capability_revision') as ApprovalBinding['capabilityRevision'],
      bindingRevision: textOf(pa, 'binding_revision'),
      semantics: textOf(pa, 'semantics') as ApprovalBinding['semantics'],
      confirmedAt: epochOf(pa.confirmed_at),
      approvalDeadline: numberOf(pa, 'deadline'),
      waitId: textOf(pa, 'wait_id'),
      inputRevision: numberOf(pa, 'input_revision'),
    } as ApprovalBinding
    if (
      numberOf(row, 'input_revision') !== input.expectedInputRevision ||
      textOf(row, 'capability_revision') !== input.capabilityRevision ||
      textOf(row, 'binding_revision') !== input.bindingRevision ||
      textOf(row, 'request_digest') !== input.requestDigest ||
      (input.waitId !== undefined && textOf(row, 'approval_wait_id') !== input.waitId)
    ) {
      lifecycleFail('conflict', 'dispatch input conflict')
    }
    return {
      isWinner: false,
      newlyConsumed: false,
      dispatch: dispatchFact(row, input.scope, persistedApproval),
      receipt: transientReceipt(input.commandId, { runId: input.runId, operationId: input.operationId }, input, input.now),
    }
  }
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  assertOwnerMatches(admitted, input.owner)
  const call = findCall(ctx, input.runId, input.operationId)
  if (call.conclusion !== null && call.conclusion !== undefined) lifecycleFail('conflict', 'call already concluded')
  assertPriorCallsConcluded(ctx, input.runId, textOf(call, 'batch_id'), numberOf(call, 'ordinal'))
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(input.operationId))
  if (operation.run_id !== input.runId) lifecycleFail('not-found', 'operation not found')
  if (operation.status !== 'ready') lifecycleFail('invalid-precondition', 'operation is not ready')
  if (numberOf(operation, 'input_version') !== input.expectedInputRevision) {
    lifecycleFail('invalid-precondition', 'operation input revision mismatch')
  }
  if (textOf(call, 'capability_revision') !== input.capabilityRevision) lifecycleFail('invalid-precondition', 'capability revision mismatch')
  if (textOf(call, 'binding_revision') !== input.bindingRevision) lifecycleFail('invalid-precondition', 'binding revision mismatch')
  if (input.now >= input.permissionValidUntil) lifecycleFail('invalid-precondition', 'permission expired')
  const approvalWaitId = input.waitId ?? input.approval.waitId
  if (approvalWaitId === undefined) lifecycleFail('invalid-precondition', 'approval wait id is required')
  const approval = ctx.db.prepare('SELECT * FROM runtime_lifecycle_approvals WHERE wait_id = ?').get(approvalWaitId)
  if (approval === undefined) lifecycleFail('invalid-precondition', 'approval is missing')
  const approvalRow = rowOf(approval)
  const secret = secretBindingOf(ctx, admitted, input.runId, operation, call)
  if (
    secret !== undefined &&
    (secret.generation === undefined ||
      secret.deadline !== input.approval.approvalDeadline ||
      !currentSecretApproval(ctx, operation, input.runId, approvalWaitId))
  )
    lifecycleFail('invalid-precondition', 'secret input dispatch binding mismatch')
  if (
    textOf(approvalRow, 'run_id') !== input.runId ||
    textOf(approvalRow, 'operation_id') !== input.operationId ||
    numberOf(approvalRow, 'input_revision') !== input.expectedInputRevision ||
    textOf(approvalRow, 'confirmed_by') !== input.approval.confirmedBy ||
    textOf(approvalRow, 'action') !== input.actualAction ||
    textOf(approvalRow, 'target') !== input.actualTarget ||
    textOf(approvalRow, 'input_digest') !== input.approval.normalizedInputDigest ||
    textOf(approvalRow, 'capability_revision') !== input.capabilityRevision ||
    textOf(approvalRow, 'binding_revision') !== input.bindingRevision ||
    (typeof approvalRow.semantics === 'string' && approvalRow.semantics !== input.approval.semantics) ||
    (typeof approvalRow.confirmed_at === 'string' && epochOf(approvalRow.confirmed_at) !== input.approval.confirmedAt) ||
    (input.approval.waitId !== undefined && textOf(approvalRow, 'wait_id') !== input.approval.waitId) ||
    numberOf(approvalRow, 'deadline') !== input.approval.approvalDeadline ||
    input.now >= numberOf(approvalRow, 'deadline')
  ) {
    lifecycleFail('invalid-precondition', 'approval binding mismatch')
  }
  const evidenceRule = evidenceRuleRow(ctx, input.runId, input.operationId, input.expectedInputRevision)
  const persistedRule = storedEvidenceRule(evidenceRule)
  if (persistedRule === undefined) lifecycleFail('invalid-precondition', 'evidence rule is invalid')
  const operationDigest = typeof operation.args_digest === 'string' ? operation.args_digest : undefined
  if (operationDigest === undefined || !/^[0-9a-f]{64}$/.test(operationDigest)) {
    lifecycleFail('invalid-precondition', 'operation input digest is missing')
  }
  if (
    textOf(evidenceRule, 'input_digest') !== operationDigest ||
    textOf(approvalRow, 'input_digest') !== operationDigest ||
    input.approval.normalizedInputDigest !== operationDigest ||
    input.requestDigest !== operationDigest
  ) {
    lifecycleFail('invalid-precondition', 'evidence rule digest mismatch')
  }
  if (
    textOf(call, 'capability_ref') !== textOf(evidenceRule, 'capability_ref') ||
    textOf(call, 'capability_revision') !== textOf(evidenceRule, 'capability_revision') ||
    textOf(evidenceRule, 'capability_revision') !== textOf(approvalRow, 'capability_revision') ||
    textOf(approvalRow, 'capability_revision') !== input.capabilityRevision ||
    input.approval.capabilityRevision !== input.capabilityRevision ||
    textOf(call, 'binding_revision') !== textOf(evidenceRule, 'binding_revision') ||
    textOf(evidenceRule, 'binding_revision') !== textOf(approvalRow, 'binding_revision') ||
    textOf(approvalRow, 'binding_revision') !== input.bindingRevision ||
    input.approval.bindingRevision !== input.bindingRevision
  ) {
    lifecycleFail('invalid-precondition', 'evidence rule binding mismatch')
  }
  const approvalWaitRow = ctx.db.prepare('SELECT * FROM runtime_waits WHERE id = ?').get(approvalWaitId)
  if (approvalWaitRow === undefined) lifecycleFail('invalid-precondition', 'approval wait is missing')
  const waitRecord = rowOf(approvalWaitRow)
  if (
    textOf(waitRecord, 'run_id') !== input.runId ||
    textOf(waitRecord, 'operation_id') !== input.operationId ||
    textOf(waitRecord, 'kind') !== 'approval' ||
    numberOf(waitRecord, 'input_version') !== input.expectedInputRevision ||
    textOf(waitRecord, 'status') !== 'approved'
  ) {
    lifecycleFail('invalid-precondition', 'approval wait mismatch')
  }
  const verify = input.verifyPlan
  if (persistedRule.kind === 'operation-result') {
    if (verify !== undefined && verify !== null) lifecycleFail('invalid-precondition', 'verification plan is not allowed')
  } else if (verify === undefined || verify === null) {
    lifecycleFail('invalid-precondition', 'verification plan is required')
  }
  const maxAttempts = verify?.maxAttempts ?? 0
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 0 || maxAttempts > 16) lifecycleFail('invalid-precondition', 'invalid maxAttempts')
  if (maxAttempts > 0) {
    if (
      verify?.readCapabilityRef === undefined ||
      verify.readCapabilityRef.length === 0 ||
      verify.verificationRevision === undefined ||
      verify.verificationRevision.length === 0 ||
      verify.boundReadTarget === undefined ||
      verify.boundReadTarget.length === 0 ||
      verify.verificationDeadline === undefined ||
      !Number.isSafeInteger(verify.verificationDeadline) ||
      verify.verificationDeadline < input.now
    ) {
      lifecycleFail('invalid-precondition', 'verification plan is incomplete')
    }
  }
  if (persistedRule.kind === 'bound-read') {
    if (
      maxAttempts <= 0 ||
      verify?.readCapabilityRef !== persistedRule.readCapabilityRef ||
      verify?.verificationRevision !== textOf(evidenceRule, 'binding_revision') ||
      verify?.boundReadTarget !== textOf(approvalRow, 'target')
    ) {
      lifecycleFail('invalid-precondition', 'verification plan does not match the evidence rule')
    }
  }
  const atIso = isoAt(input.now)
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_dispatches
        (dispatch_id, run_id, operation_id, approval_wait_id, owner_instance, owner_epoch, input_revision,
         capability_revision, binding_revision, request_digest, permission_ref, permission_valid_until,
         consumed_at, read_capability_ref, verification_revision, bound_read_target, max_attempts, verification_deadline)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.dispatchId,
      input.runId,
      input.operationId,
      approvalWaitId,
      input.owner.instanceId,
      input.owner.epoch,
      input.expectedInputRevision,
      input.capabilityRevision,
      input.bindingRevision,
      input.requestDigest,
      input.permissionRef,
      input.permissionValidUntil,
      input.now,
      maxAttempts > 0 ? verify!.readCapabilityRef! : null,
      maxAttempts > 0 ? verify!.verificationRevision! : null,
      maxAttempts > 0 ? verify!.boundReadTarget! : null,
      maxAttempts,
      maxAttempts > 0 ? verify!.verificationDeadline! : null
    )
  if (maxAttempts > 0) {
    ctx.db
      .prepare(`UPDATE runtime_lifecycle_calls SET verification_revision = ? WHERE run_id = ? AND operation_id = ? AND conclusion IS NULL`)
      .run(verify!.verificationRevision!, input.runId, input.operationId)
  }
  ctx.db.prepare(`UPDATE runtime_operations SET status = 'dispatching', updated_at = ? WHERE id = ? AND status = 'ready'`).run(atIso, input.operationId)
  const dispatchAudit = insertResultAudit(ctx, {
    runId: input.runId,
    operationId: input.operationId,
    inputVersion: input.expectedInputRevision,
    actorId: admitted.actorId,
    toolName: String(operation.tool_name),
    toolKind: String(operation.tool_kind),
    riskLevel: typeof operation.risk_level === 'string' ? operation.risk_level : null,
    outbound: true,
    ok: true,
    code: null,
    reason: 'dispatch',
    inputHash: input.requestDigest,
    argsDigest: typeof operation.args_digest === 'string' ? operation.args_digest : null,
    output: null,
    at: input.now,
  })
  void dispatchAudit
  const nextCheckpoint = input.expectedCheckpointRevision + 1
  const runUpdate = ctx.db
    .prepare('UPDATE runtime_runs SET checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?')
    .run(nextCheckpoint, atIso, input.runId, input.expectedCheckpointRevision)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent dispatch progress')
  const event = appendEvent(ctx, input.runId, 'operation.updated', atIso, {
    operation: operationView(ctx.db, input.operationId),
  })
  ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextCheckpoint
  const row = rowOf(ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get(input.dispatchId))
  return {
    isWinner: true,
    newlyConsumed: true,
    dispatch: dispatchFact(row, input.scope, input.approval),
    receipt: transientReceipt(input.commandId, { runId: input.runId, operationId: input.operationId }, input, input.now),
    event,
  }
}

function applyAuthorizationClosure(
  ctx: LifecycleTxContext,
  admitted: AdmittedRun,
  closure: AuthorizationClosureCondition | undefined,
  input: { scope: TrustedScope; runId: string; audit?: AuditFact; now: number },
  commit: { readonly nextProgress?: { readonly checkpointRevision: number; readonly eventSequence: number }; readonly resultRef?: string } = {}
): AuthorizationRoundFact | undefined {
  if (closure === undefined || closure.outcome !== 'determinate') return undefined
  if (commit.nextProgress === undefined) lifecycleFail('invalid-precondition', 'authorization closure requires next progress')
  if (commit.resultRef === undefined) lifecycleFail('invalid-precondition', 'authorization closure requires result ref')
  const round = loadRoundRow(ctx, input.runId, closure.round.roundId)
  if (input.now >= closure.round.deadline) lifecycleFail('invalid-precondition', 'authorization closure after deadline')
  const roundStatus = textOf(round, 'status')
  if (roundStatus === 'closed') lifecycleFail('invalid-precondition', 'authorization round is already closed')
  const latest = currentOpenRound(ctx, input.runId)
  if (latest === undefined) lifecycleFail('invalid-precondition', 'no open authorization round')
  if (
    textOf(latest, 'round_id') !== closure.round.roundId ||
    numberOf(latest, 'revision') !== closure.round.revision ||
    numberOf(latest, 'deadline') !== closure.round.deadline
  ) {
    lifecycleFail('conflict', 'authorization closure does not match the current round')
  }
  if (roundStatus !== 'resumed' && roundStatus !== 'claimed') lifecycleFail('invalid-precondition', 'round is not closable')
  if (numberOf(round, 'deadline') !== closure.round.deadline) lifecycleFail('invalid-precondition', 'closure deadline mismatch')
  if (numberOf(round, 'accepted_revision') !== closure.acceptedRevision) {
    lifecycleFail('invalid-precondition', 'closure accepted revision mismatch')
  }
  if (closure.executionAuthorizationRevision !== closure.acceptedRevision) {
    lifecycleFail('invalid-precondition', 'closure execution revision mismatch')
  }
  if (closure.authorizedStepId !== textOf(round, 'pending_step')) {
    lifecycleFail('invalid-precondition', 'closure authorized step mismatch')
  }
  if (
    closure.nextProgress.checkpointRevision !== commit.nextProgress.checkpointRevision ||
    (commit.nextProgress.eventSequence !== 0 && closure.nextProgress.eventSequence !== commit.nextProgress.eventSequence)
  ) {
    lifecycleFail('invalid-precondition', 'closure next progress mismatch')
  }
  if (closure.resultRef !== commit.resultRef) lifecycleFail('invalid-precondition', 'closure result ref mismatch')
  const settled = numberOf(
    ctx.db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ? AND conclusion IN ('succeeded','failed')").get(input.runId)!,
    'count'
  )
  const unsettled = numberOf(
    ctx.db
      .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ? AND (conclusion IS NULL OR conclusion = 'unknown')")
      .get(input.runId)!,
    'count'
  )
  if (settled === 0 || unsettled > 0) lifecycleFail('invalid-precondition', 'authorization closure requires settled results')
  const update = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_authorization_rounds
       SET status = 'closed', close_reason = 'determinate-result', closed_at = ?,
           context_ref = NULL, context_valid_until = NULL, claimed_epoch = NULL
       WHERE run_id = ? AND round_id = ? AND revision = ? AND status IN ('resumed','claimed') AND accepted_revision = ?`
    )
    .run(input.now, input.runId, closure.round.roundId, closure.round.revision, closure.acceptedRevision)
  if (Number(update.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization closure')
  const source = auditSource(admitted, input.audit)
  insertRunAudit(ctx, {
    runId: input.runId,
    kind: 'authorization.determinate',
    source: source.source,
    actorRef: source.actorRef,
    roundId: closure.round.roundId,
    roundRevision: closure.round.revision,
    reason: 'determinate-result',
    recordedAt: input.now,
  })
  return roundFact(loadRoundRow(ctx, input.runId, closure.round.roundId), input.scope, input.runId)
}

function assertSecretDispatchBinding(ctx: LifecycleTxContext, admitted: AdmittedRun, dispatch: DbRow, operation: DbRow, call: DbRow): void {
  if (secretPathsOf(operation) === undefined) return
  const secret = secretBindingOf(ctx, admitted, textOf(dispatch, 'run_id'), operation, call)
  if (
    secret?.generation === undefined ||
    operation.run_id !== dispatch.run_id ||
    operation.id !== dispatch.operation_id ||
    operation.input_version !== dispatch.input_revision ||
    operation.args_digest !== dispatch.request_digest
  ) {
    lifecycleFail('storage-failure', 'secret input dispatch binding mismatch')
  }
}

function recordWriteOutcome(ctx: LifecycleTxContext, input: RecordWriteOutcomeInput): RecordWriteOutcomeResult {
  assertEpoch(input.now, 'now')
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  if (input.outcome.status !== 'succeeded' && input.outcome.status !== 'failed' && input.outcome.status !== 'unknown') {
    lifecycleFail('invalid-precondition', 'invalid write outcome status')
  }
  if (input.outcome.conclusion !== 'succeeded' && input.outcome.conclusion !== 'failed' && input.outcome.conclusion !== 'unknown') {
    lifecycleFail('invalid-precondition', 'invalid write outcome conclusion')
  }
  if (input.outcome.status !== input.outcome.conclusion) lifecycleFail('invalid-precondition', 'write outcome status mismatch')
  const dispatchRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get(input.dispatchId)
  if (dispatchRow === undefined) lifecycleFail('not-found', 'dispatch not found')
  const dispatch = rowOf(dispatchRow)
  const runId = textOf(dispatch, 'run_id')
  const admitted = loadAdmittedRun(ctx.db, input.scope, runId)
  const operationId = textOf(dispatch, 'operation_id')
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(operationId))
  if (operation.run_id !== runId) lifecycleFail('not-found', 'operation not found')
  const call = findCall(ctx, runId, operationId)
  assertSecretDispatchBinding(ctx, admitted, dispatch, operation, call)
  if (operation.outcome_kind !== null && operation.outcome_kind !== undefined) {
    if (operation.outcome_kind === 'unknown' && input.outcome.conclusion !== 'unknown') {
      // late determination is allowed below
    } else {
      lifecycleFail('conflict', 'operation outcome already recorded')
    }
  }
  if (input.inputRevision !== undefined && numberOf(dispatch, 'input_revision') !== input.inputRevision) {
    lifecycleFail('invalid-precondition', 'dispatch input revision mismatch')
  }
  if (input.capabilityRevision !== undefined && textOf(dispatch, 'capability_revision') !== input.capabilityRevision) {
    lifecycleFail('invalid-precondition', 'dispatch capability revision mismatch')
  }
  if (input.bindingRevision !== undefined && textOf(dispatch, 'binding_revision') !== input.bindingRevision) {
    lifecycleFail('invalid-precondition', 'dispatch binding revision mismatch')
  }
  if (input.outcome.responseDigest !== undefined) assertDigest(input.outcome.responseDigest, 'responseDigest')
  if (input.evidenceDigest !== undefined) assertDigest(input.evidenceDigest, 'evidenceDigest')
  const conclusion = input.outcome.conclusion
  const atIso = isoAt(input.now)
  const resultText = conclusion === 'unknown' ? '操作结果不明。' : conclusion === 'failed' ? '操作失败。' : '操作完成。'
  if (input.resultRef !== undefined) assertNonEmpty(input.resultRef, 'resultRef')
  const resultAudit = insertResultAudit(ctx, {
    ...(input.resultRef === undefined ? {} : { id: input.resultRef }),
    runId,
    operationId,
    inputVersion: numberOf(operation, 'input_version'),
    actorId: admitted.actorId,
    toolName: String(operation.tool_name),
    toolKind: String(operation.tool_kind),
    riskLevel: typeof operation.risk_level === 'string' ? operation.risk_level : null,
    outbound: true,
    ok: conclusion === 'succeeded',
    code: conclusion === 'failed' ? 'OPERATION_FAILED' : conclusion === 'unknown' ? 'OPERATION_OUTCOME_UNKNOWN' : null,
    reason: conclusion === 'unknown' ? 'recovery_unconfirmed' : conclusion === 'failed' ? 'operation failed' : null,
    inputHash: typeof operation.args_digest === 'string' ? operation.args_digest : textOf(dispatch, 'request_digest'),
    argsDigest: typeof operation.args_digest === 'string' ? operation.args_digest : null,
    output: { text: resultText, isError: conclusion !== 'succeeded', truncated: false },
    at: input.now,
  })
  if (call.conclusion !== null && call.conclusion !== undefined && call.conclusion !== 'unknown') {
    lifecycleFail('conflict', 'call already has a determinate result')
  }
  if (call.conclusion !== null && call.conclusion !== undefined && conclusion === 'unknown') {
    lifecycleFail('conflict', 'unknown result cannot be overwritten with unknown')
  }
  const keyColumn = 'operation_id'
  const callUpdate = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_calls SET conclusion = ?, result_ref = ?
       WHERE run_id = ? AND operation_id = ? AND (conclusion IS NULL OR conclusion = 'unknown')`
    )
    .run(conclusion, resultAudit, runId, operationId)
  if (Number(callUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent write outcome')
  const status = conclusion
  const outbound = 1
  const retryable = conclusion === 'failed' || conclusion === 'unknown' ? 0 : null
  const code = conclusion === 'failed' ? 'OPERATION_FAILED' : null
  const reason = conclusion === 'unknown' ? 'recovery_unconfirmed' : conclusion === 'failed' ? 'operation failed' : null
  ctx.db
    .prepare(
      `UPDATE runtime_operations SET status = ?, outcome_kind = ?, outcome_outbound = ?, outcome_code = ?,
         outcome_reason = ?, outcome_retryable = ?, outcome_audit_id = ?, outcome_result_summary = ?,
         outcome_elapsed_ms = 0, updated_at = ? WHERE id = ?`
    )
    .run(status, status, outbound, code, reason, retryable, resultAudit, resultText, atIso, operationId)
  void keyColumn
  const ownerMatches =
    admitted.owner !== null && admitted.owner.instanceId === textOf(dispatch, 'owner_instance') && admitted.owner.epoch === numberOf(dispatch, 'owner_epoch')
  const takeoverUnknown = !ownerMatches && conclusion === 'unknown' && admitted.owner !== null && admitted.owner.epoch > numberOf(dispatch, 'owner_epoch')
  if (!ownerMatches && !takeoverUnknown) lifecycleFail('invalid-precondition', 'dispatch owner is not current')
  let progressCheckpoint = numberOf(admitted.run, 'checkpoint_revision')
  const currentRound = currentOpenRound(ctx, runId)
  const roundBlocked = currentRound !== undefined && input.now >= numberOf(currentRound, 'deadline')
  if ((ownerMatches || takeoverUnknown) && !runIsTerminal(admitted) && maybeText(admitted.run, 'cancel_requested_at') === undefined && !roundBlocked) {
    assertCheckpoint(admitted, input.expectedCheckpointRevision)
    progressCheckpoint = input.nextProgress.checkpointRevision
    updateRunCheckpoint(ctx, admitted, progressCheckpoint, atIso)
  }
  const event = appendEvent(ctx, runId, 'operation.updated', atIso, { operation: operationView(ctx.db, operationId) })
  const authorizationRound = applyAuthorizationClosure(
    ctx,
    admitted,
    input.authorizationClosure,
    {
      scope: input.scope,
      runId,
      audit: input.audit,
      now: input.now,
    },
    { nextProgress: input.nextProgress, resultRef: resultAudit }
  )
  return {
    operation: operationResultFact({
      scope: input.scope,
      runId,
      operationId,
      attemptId: `attempt_${input.dispatchId}`,
      conclusion,
      resultRef: resultAudit,
      ...(input.outcome.evidenceRef !== undefined ? { evidenceRef: input.outcome.evidenceRef } : {}),
      recordedAt: input.now,
      dispatchId: input.dispatchId,
      resultText,
      isError: conclusion !== 'succeeded',
      truncated: false,
    }),
    progress: { checkpointRevision: progressCheckpoint, eventSequence: event.sequence },
    receipt: transientReceipt(input.commandId, { runId, operationId }, input, input.now),
    event,
    ...(authorizationRound !== undefined ? { authorizationRound } : {}),
  }
}

function claimVerificationAttempt(
  ctx: LifecycleTxContext,
  input: import('@eosway/lodestar-control/persistence').ClaimVerificationAttemptInput
): import('@eosway/lodestar-control/persistence').ClaimVerificationAttemptResult {
  assertEpoch(input.now, 'now')
  assertEpoch(input.deadline, 'deadline')
  assertEpoch(input.permissionValidUntil, 'permissionValidUntil')
  assertRevision(input.expectedAttempts, 'expectedAttempts')
  assertNonEmpty(input.permissionRef, 'permissionRef')
  assertNonEmpty(input.boundReadTarget, 'boundReadTarget')
  const dispatchRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get(input.dispatchId)
  if (dispatchRow === undefined) lifecycleFail('not-found', 'dispatch not found')
  const dispatch = rowOf(dispatchRow)
  const runId = textOf(dispatch, 'run_id')
  const admitted = loadAdmittedRun(ctx.db, input.scope, runId)
  if (textOf(dispatch, 'operation_id') !== input.operationId) lifecycleFail('invalid-precondition', 'dispatch operation mismatch')
  if (textOf(dispatch, 'capability_revision') !== input.capabilityRevision) lifecycleFail('invalid-precondition', 'capability revision mismatch')
  if (numberOf(dispatch, 'max_attempts') !== input.maxAttempts) lifecycleFail('invalid-precondition', 'attempt budget mismatch')
  if (textOf(dispatch, 'verification_revision') !== input.verificationRevision) {
    lifecycleFail('invalid-precondition', 'verification revision mismatch')
  }
  if (textOf(dispatch, 'bound_read_target') !== input.boundReadTarget) lifecycleFail('invalid-precondition', 'bound read target mismatch')
  if (numberOf(dispatch, 'verification_deadline') !== input.deadline) lifecycleFail('invalid-precondition', 'verification deadline mismatch')
  const approvalRow = ctx.db.prepare('SELECT target FROM runtime_lifecycle_approvals WHERE wait_id = ?').get(textOf(dispatch, 'approval_wait_id'))
  if (approvalRow === undefined) lifecycleFail('storage-failure', 'verification approval missing')
  if (textOf(rowOf(approvalRow), 'target') !== input.boundReadTarget) {
    lifecycleFail('invalid-precondition', 'bound read target mismatch')
  }
  const call = findCall(ctx, runId, input.operationId)
  const callVerificationRevision = maybeText(call, 'verification_revision')
  if (callVerificationRevision !== undefined && callVerificationRevision !== input.verificationRevision) {
    lifecycleFail('invalid-precondition', 'verification revision mismatch')
  }
  if (input.now >= input.deadline) lifecycleFail('deadline-expired', 'verification deadline expired')
  if (input.now >= input.permissionValidUntil) lifecycleFail('deadline-expired', 'verification permission expired')
  const countRow = ctx.db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications WHERE dispatch_id = ?').get(input.dispatchId)
  const count = Number(rowOf(countRow).count ?? 0)
  if (count !== input.expectedAttempts) lifecycleFail('invalid-precondition', 'attempt count mismatch')
  if (count >= input.maxAttempts) lifecycleFail('invalid-precondition', 'verification budget exhausted')
  if (call.conclusion !== null && call.conclusion !== undefined && call.conclusion !== 'unknown') {
    lifecycleFail('invalid-precondition', 'call already has a determinate conclusion')
  }
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(input.operationId))
  assertSecretDispatchBinding(ctx, admitted, dispatch, operation, call)
  if (operation.outcome_kind === 'succeeded' || operation.outcome_kind === 'failed') {
    lifecycleFail('invalid-precondition', 'operation result already determined')
  }
  const attemptId = `attempt_${randomUUID()}`
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_verifications
        (attempt_id, dispatch_id, attempt_number, permission_ref, permission_valid_until, claimed_at, recorded_at, evidence_digest, conclusion)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`
    )
    .run(attemptId, input.dispatchId, count + 1, input.permissionRef, input.permissionValidUntil, input.now)
  return {
    attempt: {
      attemptId,
      scope: input.scope,
      operationId: input.operationId,
      dispatchId: input.dispatchId,
      verificationRevision: input.verificationRevision,
      attemptNumber: count + 1,
      boundReadTarget: input.boundReadTarget,
      permissionRef: input.permissionRef,
      deadline: input.deadline,
      permissionValidUntil: input.permissionValidUntil,
      claimedAt: input.now,
    },
    receipt: transientReceipt(input.commandId, { runId, operationId: input.operationId }, input, input.now),
  }
}

interface RecordedVerification {
  readonly runId: string
  readonly conversationId: string
  readonly scope: TrustedScope
  readonly operationId: string
  readonly dispatchId: string
  readonly attemptId: string
  readonly verificationRevision: string
  readonly conclusion: 'succeeded' | 'failed' | 'unknown'
  readonly recordedAt: number
  readonly receipt: VerificationPrivateReceipt
  readonly resultText: string
  readonly isError: boolean
  readonly truncated: boolean
}

function verificationResultText(conclusion: 'succeeded' | 'failed' | 'unknown'): string {
  return conclusion === 'unknown' ? '操作结果不明。' : conclusion === 'failed' ? '操作失败。' : '操作完成。'
}

function resolveRecordedVerification(
  ctx: LifecycleTxContext,
  input: { readonly scope: TrustedScope; readonly attemptId: string },
  malformedKind: PersistenceFailure['kind'] = 'storage-failure'
): RecordedVerification {
  const attemptRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE attempt_id = ?').get(input.attemptId)
  if (attemptRow === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const attempt = rowOf(attemptRow)
  if (attempt.recorded_at === null || attempt.recorded_at === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const dispatchRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get(textOf(attempt, 'dispatch_id'))
  if (dispatchRow === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const dispatch = rowOf(dispatchRow)
  const runId = textOf(dispatch, 'run_id')
  const admitted = loadAdmittedRun(ctx.db, input.scope, runId)
  const operationId = textOf(dispatch, 'operation_id')
  const dispatchId = textOf(attempt, 'dispatch_id')
  const verificationRevision = maybeText(dispatch, 'verification_revision')
  if (verificationRevision === undefined) lifecycleFail(malformedKind, 'verification receipt revision missing')
  const evidenceDigest = maybeText(attempt, 'evidence_digest')
  const recordedConclusion = maybeText(attempt, 'conclusion')
  const recordedAtValue = attempt.recorded_at
  if (evidenceDigest === undefined || recordedConclusion === undefined || typeof recordedAtValue !== 'number') {
    lifecycleFail(malformedKind, 'verification receipt attempt columns missing')
  }
  if (recordedConclusion !== 'succeeded' && recordedConclusion !== 'failed' && recordedConclusion !== 'unknown') {
    lifecycleFail(malformedKind, 'verification receipt conclusion malformed')
  }
  const rawReceipt = maybeText(attempt, 'receipt_json')
  if (rawReceipt === undefined) lifecycleFail(malformedKind, 'verification receipt missing')
  const parsed = parseVerificationPrivateReceipt(rawReceipt)
  if (!parsed.ok) lifecycleFail(malformedKind, 'verification receipt malformed')
  const receipt = parsed.receipt
  const actualConclusion = receipt.matchedOperation ? receipt.inputConclusion : 'unknown'
  if (actualConclusion !== recordedConclusion) lifecycleFail(malformedKind, 'verification receipt conclusion mismatch')
  const expectedDigest = verificationReceiptRequestDigest({
    scope: input.scope,
    runId,
    operationId,
    dispatchId,
    attemptId: input.attemptId,
    verificationRevision,
    evidenceDigest,
    conclusion: receipt.inputConclusion,
    matchedOperation: receipt.matchedOperation,
    commandId: receipt.receipt.commandId,
  })
  if (receipt.receipt.requestDigest !== expectedDigest) lifecycleFail(malformedKind, 'verification receipt digest mismatch')
  if (receipt.checkpointRevision > numberOf(admitted.run, 'checkpoint_revision')) {
    lifecycleFail(malformedKind, 'verification receipt checkpoint mismatch')
  }
  const auditRow = ctx.db.prepare('SELECT * FROM runtime_audit_log WHERE id = ?').get(receipt.auditId)
  if (auditRow === undefined) lifecycleFail(malformedKind, 'verification audit missing')
  const audit = rowOf(auditRow)
  if (
    textOf(audit, 'run_id') !== runId ||
    textOf(audit, 'operation_id') !== operationId ||
    numberOf(audit, 'input_version') !== numberOf(dispatch, 'input_revision') ||
    textOf(audit, 'actor_id') !== admitted.actorId ||
    epochOf(audit.at) !== recordedAtValue ||
    maybeText(audit, 'details_json') !== undefined
  ) {
    lifecycleFail(malformedKind, 'verification audit binding mismatch')
  }
  const rawOutput = maybeText(audit, 'output_json')
  let output: Record<string, unknown> | undefined
  if (rawOutput !== undefined) {
    try {
      const parsedOutput = JSON.parse(rawOutput) as unknown
      if (isPlainRecord(parsedOutput)) output = parsedOutput
    } catch {
      output = undefined
    }
  }
  if (output === undefined || typeof output.text !== 'string' || typeof output.isError !== 'boolean' || typeof output.truncated !== 'boolean') {
    lifecycleFail(malformedKind, 'verification audit output malformed')
  }
  if (output.text !== verificationResultText(recordedConclusion) || output.isError !== (recordedConclusion !== 'succeeded') || output.truncated !== false) {
    lifecycleFail(malformedKind, 'verification operation result mismatch')
  }
  const eventRow = ctx.db.prepare('SELECT seq, at, type, payload FROM runtime_events WHERE run_id = ? AND seq = ?').get(runId, receipt.eventSequence)
  if (eventRow === undefined) lifecycleFail(malformedKind, 'verification event missing')
  const event = rowOf(eventRow)
  if (textOf(event, 'type') !== 'operation.updated' || epochOf(event.at) !== recordedAtValue) {
    lifecycleFail(malformedKind, 'verification event binding mismatch')
  }
  let eventPayload: unknown
  try {
    eventPayload = JSON.parse(textOf(event, 'payload'))
  } catch {
    lifecycleFail(malformedKind, 'verification event payload malformed')
  }
  const eventOperation = isPlainRecord(eventPayload) && isPlainRecord(eventPayload.operation) ? eventPayload.operation : undefined
  const eventOutcome = eventOperation !== undefined && isPlainRecord(eventOperation.outcome) ? eventOperation.outcome : undefined
  if (
    eventOperation === undefined ||
    eventOperation.id !== operationId ||
    eventOutcome === undefined ||
    eventOutcome.kind !== recordedConclusion ||
    (eventOutcome.auditId !== undefined && eventOutcome.auditId !== receipt.auditId)
  ) {
    lifecycleFail(malformedKind, 'verification event correlation mismatch')
  }
  return {
    runId,
    conversationId: admitted.conversationId,
    scope: { subjectId: admitted.subjectId, domainId: admitted.domainId },
    operationId,
    dispatchId,
    attemptId: input.attemptId,
    verificationRevision,
    conclusion: recordedConclusion,
    recordedAt: recordedAtValue,
    receipt,
    resultText: output.text,
    isError: output.isError,
    truncated: output.truncated,
  }
}

function recordedVerificationResult(input: { readonly view: RecordedVerification; readonly commandId: string }): RecordVerificationEvidenceResult {
  const view = input.view
  return {
    operation: operationResultFact({
      scope: view.scope,
      runId: view.runId,
      operationId: view.operationId,
      attemptId: view.attemptId,
      conclusion: view.conclusion,
      resultRef: view.receipt.auditId,
      evidenceRef: view.receipt.auditId,
      recordedAt: view.recordedAt,
      dispatchId: view.dispatchId,
      resultText: view.resultText,
      isError: view.isError,
      truncated: view.truncated,
    }),
    evidenceRef: view.receipt.auditId,
    progress: { checkpointRevision: view.receipt.checkpointRevision, eventSequence: view.receipt.eventSequence },
    receipt: makeReceipt(
      view.receipt.receipt.id,
      input.commandId,
      { runId: view.runId, operationId: view.operationId },
      view.receipt.receipt.requestDigest,
      view.recordedAt,
      view.scope
    ),
    event: {
      id: `evt_${view.runId}_${view.receipt.eventSequence}`,
      scope: view.scope,
      conversationId: view.conversationId,
      runId: view.runId,
      sequence: view.receipt.eventSequence,
      kind: 'operation.updated',
      committedAt: view.recordedAt,
    },
  }
}

function recordVerificationEvidence(ctx: LifecycleTxContext, input: RecordVerificationEvidenceInput): RecordVerificationEvidenceResult {
  assertEpoch(input.now, 'now')
  assertDigest(input.evidenceDigest, 'evidenceDigest')
  const attemptRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE attempt_id = ?').get(input.attemptId)
  if (attemptRow === undefined) lifecycleFail('not-found', 'verification attempt not found')
  const attempt = rowOf(attemptRow)
  const dispatchRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get(textOf(attempt, 'dispatch_id'))
  if (dispatchRow === undefined) lifecycleFail('not-found', 'dispatch not found')
  const dispatch = rowOf(dispatchRow)
  if (textOf(attempt, 'dispatch_id') !== input.dispatchId) lifecycleFail('invalid-precondition', 'attempt dispatch mismatch')
  if (textOf(dispatch, 'operation_id') !== input.operationId) lifecycleFail('invalid-precondition', 'dispatch operation mismatch')
  if (textOf(dispatch, 'verification_revision') !== input.verificationRevision) {
    lifecycleFail('invalid-precondition', 'verification revision mismatch')
  }
  const runId = textOf(dispatch, 'run_id')
  const admitted = loadAdmittedRun(ctx.db, input.scope, runId)
  const verifiedScope: TrustedScope = { subjectId: admitted.subjectId, domainId: admitted.domainId }
  if (input.conclusion !== 'succeeded' && input.conclusion !== 'failed' && input.conclusion !== 'unknown') {
    lifecycleFail('invalid-precondition', 'invalid verification conclusion')
  }
  const finalConclusion = input.matchedOperation ? input.conclusion : 'unknown'
  if (attempt.recorded_at !== null && attempt.recorded_at !== undefined) {
    const view = resolveRecordedVerification(ctx, { scope: input.scope, attemptId: input.attemptId }, 'conflict')
    if (
      view.operationId !== input.operationId ||
      view.dispatchId !== input.dispatchId ||
      view.verificationRevision !== input.verificationRevision ||
      view.receipt.receipt.commandId !== input.commandId ||
      view.conclusion !== finalConclusion ||
      maybeText(attempt, 'evidence_digest') !== input.evidenceDigest
    ) {
      lifecycleFail('conflict', 'verification evidence conflicts with recorded attempt')
    }
    const inputDigest = verificationReceiptRequestDigest({
      scope: input.scope,
      runId: view.runId,
      operationId: input.operationId,
      dispatchId: input.dispatchId,
      attemptId: input.attemptId,
      verificationRevision: input.verificationRevision,
      evidenceDigest: input.evidenceDigest,
      conclusion: input.conclusion,
      matchedOperation: input.matchedOperation,
      commandId: input.commandId,
    })
    if (inputDigest !== view.receipt.receipt.requestDigest) {
      lifecycleFail('conflict', 'verification receipt request digest mismatch')
    }
    return recordedVerificationResult({ view, commandId: input.commandId })
  }
  const call = findCall(ctx, runId, input.operationId)
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(input.operationId))
  assertSecretDispatchBinding(ctx, admitted, dispatch, operation, call)
  if (input.now >= epochOf(attempt.permission_valid_until)) lifecycleFail('deadline-expired', 'verification attempt expired')
  if (input.now >= numberOf(dispatch, 'verification_deadline')) lifecycleFail('deadline-expired', 'verification plan expired')
  if (call.conclusion !== null && call.conclusion !== undefined && call.conclusion !== 'unknown') {
    lifecycleFail('conflict', 'call already has a determinate result')
  }
  if (operation.outcome_kind === 'succeeded' || operation.outcome_kind === 'failed') {
    lifecycleFail('conflict', 'operation result is already determined')
  }
  const currentCheckpoint = numberOf(admitted.run, 'checkpoint_revision')
  const terminalRun = runIsTerminal(admitted)
  const atIso = isoAt(input.now)
  const resultText = verificationResultText(finalConclusion)
  const resultAudit = `audit_${randomUUID()}`
  const receiptId = `receipt_${randomUUID()}`
  const requestDigest = verificationReceiptRequestDigest({
    scope: input.scope,
    runId,
    operationId: input.operationId,
    dispatchId: input.dispatchId,
    attemptId: input.attemptId,
    verificationRevision: input.verificationRevision,
    evidenceDigest: input.evidenceDigest,
    conclusion: input.conclusion,
    matchedOperation: input.matchedOperation,
    commandId: input.commandId,
  })
  insertResultAudit(ctx, {
    id: resultAudit,
    runId,
    operationId: input.operationId,
    inputVersion: numberOf(operation, 'input_version'),
    actorId: admitted.actorId,
    toolName: String(operation.tool_name),
    toolKind: String(operation.tool_kind),
    riskLevel: typeof operation.risk_level === 'string' ? operation.risk_level : null,
    outbound: true,
    ok: finalConclusion === 'succeeded',
    code: finalConclusion === 'failed' ? 'OPERATION_FAILED' : finalConclusion === 'unknown' ? 'OPERATION_OUTCOME_UNKNOWN' : null,
    reason: finalConclusion === 'unknown' ? 'recovery_unconfirmed' : finalConclusion === 'failed' ? 'operation failed' : null,
    inputHash: typeof operation.args_digest === 'string' ? operation.args_digest : input.evidenceDigest,
    argsDigest: typeof operation.args_digest === 'string' ? operation.args_digest : null,
    output: { text: resultText, isError: finalConclusion !== 'succeeded', truncated: false },
    at: input.now,
  })
  if (!terminalRun) {
    const callUpdate = ctx.db
      .prepare(
        `UPDATE runtime_lifecycle_calls SET conclusion = ?, result_ref = ?
         WHERE run_id = ? AND operation_id = ? AND (conclusion IS NULL OR conclusion = 'unknown')`
      )
      .run(finalConclusion, resultAudit, runId, input.operationId)
    if (Number(callUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent verification call update')
  }
  ctx.db
    .prepare(
      `UPDATE runtime_operations SET status = ?, outcome_kind = ?, outcome_outbound = 1, outcome_code = ?,
         outcome_reason = ?, outcome_retryable = ?, outcome_audit_id = ?, outcome_result_summary = ?,
         outcome_elapsed_ms = 0, updated_at = ? WHERE id = ?`
    )
    .run(
      finalConclusion,
      finalConclusion,
      finalConclusion === 'failed' ? 'OPERATION_FAILED' : finalConclusion === 'unknown' ? 'OPERATION_OUTCOME_UNKNOWN' : null,
      finalConclusion === 'unknown' ? 'recovery_unconfirmed' : finalConclusion === 'failed' ? 'operation failed' : null,
      finalConclusion === 'failed' || finalConclusion === 'unknown' ? 0 : null,
      resultAudit,
      resultText,
      atIso,
      input.operationId
    )
  const event = appendEvent(ctx, runId, 'operation.updated', atIso, { operation: operationView(ctx.db, input.operationId) })
  let progressCheckpoint = currentCheckpoint
  if (input.nextProgress.checkpointRevision > currentCheckpoint) {
    if (input.nextProgress.checkpointRevision !== currentCheckpoint + 1) {
      lifecycleFail('invalid-precondition', 'verification next checkpoint must advance by one')
    }
  }
  if (input.nextProgress.checkpointRevision === currentCheckpoint + 1 && !runIsTerminal(admitted)) {
    progressCheckpoint = input.nextProgress.checkpointRevision
    updateRunCheckpoint(ctx, admitted, progressCheckpoint, atIso)
  }
  const privateReceipt: VerificationPrivateReceipt = {
    v: 1,
    auditId: resultAudit,
    eventSequence: event.sequence,
    checkpointRevision: progressCheckpoint,
    inputConclusion: input.conclusion,
    matchedOperation: input.matchedOperation,
    receipt: { id: receiptId, commandId: input.commandId, requestDigest },
  }
  const receiptJson = JSON.stringify(privateReceipt)
  if (Buffer.byteLength(receiptJson, 'utf8') > VERIFICATION_RECEIPT_MAX_BYTES) {
    lifecycleFail('storage-failure', 'verification receipt too large')
  }
  const upd = ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_verifications
       SET recorded_at = ?, evidence_digest = ?, conclusion = ?, receipt_json = ?
       WHERE attempt_id = ? AND recorded_at IS NULL AND (conclusion IS NULL)`
    )
    .run(input.now, input.evidenceDigest, finalConclusion, receiptJson, input.attemptId)
  if (Number(upd.changes) !== 1) lifecycleFail('conflict', 'concurrent verification record')
  return {
    operation: operationResultFact({
      scope: verifiedScope,
      runId,
      operationId: input.operationId,
      attemptId: input.attemptId,
      conclusion: finalConclusion,
      resultRef: resultAudit,
      evidenceRef: resultAudit,
      recordedAt: input.now,
      dispatchId: input.dispatchId,
      resultText,
      isError: finalConclusion !== 'succeeded',
      truncated: false,
    }),
    evidenceRef: resultAudit,
    progress: { checkpointRevision: progressCheckpoint, eventSequence: event.sequence },
    receipt: makeReceipt(receiptId, input.commandId, { runId, operationId: input.operationId }, requestDigest, input.now, verifiedScope),
    event,
  }
}

export function locateVerificationReceiptImpl(
  ctx: LifecycleTxContext,
  input: { readonly scope: TrustedScope; readonly attemptId: string }
): { readonly runId: string; readonly operationId: string; readonly dispatchId: string; readonly verificationRevision: string } {
  const attemptRow = ctx.db
    .prepare('SELECT attempt_id, dispatch_id, recorded_at FROM runtime_lifecycle_verifications WHERE attempt_id = ?')
    .get(input.attemptId)
  if (attemptRow === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const attempt = rowOf(attemptRow)
  if (attempt.recorded_at === null || attempt.recorded_at === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const dispatchRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get(textOf(attempt, 'dispatch_id'))
  if (dispatchRow === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const dispatch = rowOf(dispatchRow)
  if (numberOf(dispatch, 'max_attempts') <= 0) lifecycleFail('not-found', 'verification receipt not found')
  const verificationRevision = maybeText(dispatch, 'verification_revision')
  if (verificationRevision === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const runId = textOf(dispatch, 'run_id')
  const admissionRow = ctx.db.prepare('SELECT subject_id, domain_id FROM runtime_governance_run_admissions WHERE run_id = ?').get(runId)
  if (admissionRow === undefined) lifecycleFail('not-found', 'verification receipt not found')
  const admission = rowOf(admissionRow)
  if (admission.subject_id !== input.scope.subjectId || admission.domain_id !== input.scope.domainId) {
    lifecycleFail('not-found', 'verification receipt not found')
  }
  return {
    runId,
    operationId: textOf(dispatch, 'operation_id'),
    dispatchId: textOf(dispatch, 'dispatch_id'),
    verificationRevision,
  }
}

export function readVerificationReceiptImpl(
  ctx: LifecycleTxContext,
  input: import('@eosway/lodestar-control/persistence').ReadVerificationReceiptInput & { readonly scope: TrustedScope }
): RecordVerificationEvidenceResult {
  assertDigest(input.evidenceDigest, 'evidenceDigest')
  if (input.conclusion !== 'succeeded' && input.conclusion !== 'failed' && input.conclusion !== 'unknown') {
    lifecycleFail('invalid-precondition', 'invalid verification conclusion')
  }
  const view = resolveRecordedVerification(ctx, { scope: input.scope, attemptId: input.attemptId })
  if (view.operationId !== input.operationId || view.dispatchId !== input.dispatchId || view.verificationRevision !== input.verificationRevision) {
    lifecycleFail('conflict', 'verification receipt identity conflict')
  }
  if (input.commandId !== view.receipt.receipt.commandId) {
    lifecycleFail('conflict', 'verification receipt request digest mismatch')
  }
  const digest = verificationReceiptRequestDigest({
    scope: input.scope,
    runId: view.runId,
    operationId: view.operationId,
    dispatchId: view.dispatchId,
    attemptId: input.attemptId,
    verificationRevision: view.verificationRevision,
    evidenceDigest: input.evidenceDigest,
    conclusion: input.conclusion,
    matchedOperation: input.matchedOperation,
    commandId: input.commandId,
  })
  if (digest !== view.receipt.receipt.requestDigest) {
    lifecycleFail('conflict', 'verification receipt request digest mismatch')
  }
  return recordedVerificationResult({ view, commandId: input.commandId })
}

function auditOutputText(ctx: LifecycleTxContext, resultRef: string): string | undefined {
  const row = ctx.db.prepare('SELECT output_json FROM runtime_audit_log WHERE id = ?').get(resultRef)
  if (row === undefined) return undefined
  const raw = rowOf(row).output_json
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return typeof parsed.text === 'string' ? parsed.text : undefined
  } catch {
    return undefined
  }
}

function commitTurnDigest(input: CommitTurnInput): string {
  return hashDecision({
    scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
    runId: input.runId,
    owner: { instanceId: input.owner.instanceId, epoch: input.owner.epoch },
    batchId: input.batchId,
    expectedCheckpointRevision: input.expectedCheckpointRevision,
    expectedProgress: input.expectedProgress,
    assistant: {
      messageId: input.assistant.messageId,
      contentDigest: input.assistant.contentDigest,
      toolCallIds: input.assistant.toolCallIds,
    },
    results: input.results.map((result) => ({
      toolCallId: result.toolCallId,
      operationId: result.operationId,
      resultRef: result.resultRef,
      conclusion: result.conclusion,
    })),
    completion: input.completion,
    nextProgress: input.nextProgress,
    waitingPlan: input.waitingPlan ?? null,
    authorizationClosure: input.authorizationClosure ?? null,
  })
}

function parseStoredTurnCommitResult(existing: DbRow): {
  readonly progress: { readonly checkpointRevision: number; readonly eventSequence: number }
  readonly continuation: 'continue' | 'stop'
} {
  const rawResult = maybeText(existing, 'result_json')
  if (rawResult === undefined) lifecycleFail('storage-failure', 'turn commit receipt historical record missing')
  let parsed: unknown
  try {
    parsed = JSON.parse(rawResult)
  } catch {
    lifecycleFail('storage-failure', 'turn commit receipt historical record malformed')
  }
  if (!isPlainRecord(parsed)) lifecycleFail('storage-failure', 'turn commit receipt historical record malformed')
  const completion = parsed.completion
  if (completion !== 'tool-turn' && completion !== 'final' && completion !== 'failed' && completion !== 'waiting') {
    lifecycleFail('storage-failure', 'turn commit receipt historical disposition missing')
  }
  const progress = parsed.progress
  if (
    !isPlainRecord(progress) ||
    !Number.isSafeInteger(progress.checkpointRevision) ||
    (progress.checkpointRevision as number) < 0 ||
    !Number.isSafeInteger(progress.eventSequence) ||
    (progress.eventSequence as number) < 0
  ) {
    lifecycleFail('storage-failure', 'turn commit receipt historical progress missing')
  }
  return {
    progress: {
      checkpointRevision: progress.checkpointRevision as number,
      eventSequence: progress.eventSequence as number,
    },
    continuation: completion === 'tool-turn' ? 'continue' : 'stop',
  }
}

function plannedAssistantCallsJson(snapshot: PlannedAssistantSnapshot): string {
  return JSON.stringify(
    snapshot.calls.map((call) => ({
      operationId: call.operationId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      toolKind: call.toolKind,
      arguments: call.arguments,
    }))
  )
}

function commitTurn(ctx: LifecycleTxContext, input: CommitTurnInput): CommitTurnResult {
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertEpoch(input.now, 'now')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  const batchRow = ctx.db.prepare('SELECT * FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?').get(input.runId, input.batchId)
  if (batchRow === undefined) lifecycleFail('not-found', 'batch not found')
  const batch = rowOf(batchRow)
  const digest = commitTurnDigest(input)
  const existing = storedReceipt(ctx, input.runId, 'turn.commit', input.commandId)
  if (existing !== undefined) {
    if (textOf(existing, 'digest') !== digest || textOf(existing, 'target_id') !== input.batchId) {
      lifecycleFail('conflict', 'command id reused with different request')
    }
    assertRunOpen(admitted)
    assertOwnerMatches(admitted, input.owner)
    const historical = parseStoredTurnCommitResult(existing)
    return {
      progress: historical.progress,
      receipt: makeReceipt(textOf(existing, 'receipt_id'), input.commandId, { runId: input.runId }, digest, epochOf(existing.committed_at), {
        subjectId: input.scope.subjectId,
        domainId: input.scope.domainId,
      }),
      events: [],
      continuation: historical.continuation,
    }
  }
  assertRunOpen(admitted)
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  assertOwnerMatches(admitted, input.owner)
  if (input.expectedProgress.checkpointRevision !== input.expectedCheckpointRevision) {
    lifecycleFail('invalid-precondition', 'expected progress checkpoint mismatch')
  }
  if (input.expectedProgress.waitSequence !== undefined || input.expectedProgress.operationSequence !== undefined) {
    lifecycleFail('invalid-precondition', 'expected progress carries unsupported sequence')
  }
  if (input.expectedProgress.eventSequence !== numberOf(admitted.run, 'last_event_seq')) {
    lifecycleFail('conflict', 'expected progress event sequence mismatch')
  }
  if (input.nextProgress.waitSequence !== undefined || input.nextProgress.operationSequence !== undefined) {
    lifecycleFail('invalid-precondition', 'next progress carries unsupported sequence')
  }
  if (input.nextProgress.checkpointRevision !== input.expectedCheckpointRevision + 1) {
    lifecycleFail('invalid-precondition', 'next progress must advance exactly one checkpoint')
  }
  if (input.nextProgress.eventSequence !== 0 && input.nextProgress.eventSequence !== numberOf(admitted.run, 'last_event_seq')) {
    lifecycleFail('invalid-precondition', 'next progress event sequence mismatch')
  }
  if (textOf(batch, 'assistant_entry_id') !== input.assistant.messageId) lifecycleFail('invalid-precondition', 'assistant entry mismatch')
  const assistantText = textOf(batch, 'assistant_text')
  if (input.assistant.contentDigest !== hashHex(assistantText) && input.assistant.contentDigest !== controlLocalDigest(assistantText)) {
    lifecycleFail('invalid-precondition', 'assistant content digest mismatch')
  }
  const planned = parsePlannedAssistantSnapshot(batch.planned_assistant_json, numberOf(batch, 'call_count'))
  if (!planned.ok) lifecycleFail('storage-failure', 'planned assistant snapshot invalid')
  const plannedSnapshot = planned.snapshot
  const callRows = ctx.db
    .prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? AND batch_id = ? ORDER BY ordinal ASC')
    .all(input.runId, input.batchId)
    .map(rowOf)
  if (callRows.length !== input.results.length) lifecycleFail('invalid-precondition', 'results must cover every planned call')
  if (numberOf(batch, 'call_count') !== callRows.length) lifecycleFail('invalid-precondition', 'batch call count mismatch')
  const plannedToolCallIds = callRows.map((call) => textOf(call, 'tool_call_id'))
  if (plannedToolCallIds.length !== input.assistant.toolCallIds.length || plannedToolCallIds.some((id, index) => id !== input.assistant.toolCallIds[index])) {
    lifecycleFail('invalid-precondition', 'assistant tool call ids mismatch')
  }
  if (plannedSnapshot.calls.length !== callRows.length) lifecycleFail('storage-failure', 'planned assistant call count mismatch')
  for (let index = 0; index < plannedSnapshot.calls.length; index += 1) {
    const plannedCall = plannedSnapshot.calls[index]!
    const call = callRows[index]!
    if (
      numberOf(call, 'ordinal') !== index + 1 ||
      textOf(call, 'tool_call_id') !== plannedCall.toolCallId ||
      textOf(call, 'operation_id') !== plannedCall.operationId
    ) {
      lifecycleFail('storage-failure', 'planned assistant call order mismatch')
    }
    const operationRow = ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(plannedCall.operationId)
    if (operationRow === undefined) lifecycleFail('storage-failure', 'planned operation missing')
    const operation = rowOf(operationRow)
    if (
      textOf(operation, 'run_id') !== input.runId ||
      textOf(operation, 'actor_id') !== admitted.actorId ||
      textOf(operation, 'tool_call_id') !== plannedCall.toolCallId ||
      textOf(operation, 'tool_name') !== plannedCall.toolName ||
      textOf(operation, 'tool_kind') !== plannedCall.toolKind
    ) {
      lifecycleFail('storage-failure', 'planned operation binding mismatch')
    }
  }
  if (input.completion === 'waiting' && input.waitingPlan === undefined) {
    lifecycleFail('invalid-precondition', 'waiting turn requires waiting plan')
  }
  if (input.waitingPlan !== undefined && input.completion !== 'waiting') {
    lifecycleFail('invalid-precondition', 'waiting plan requires waiting completion')
  }
  if (input.waitingPlan !== undefined) {
    const waitRow = ctx.db
      .prepare("SELECT id, run_id, operation_id, status FROM runtime_waits WHERE id = ? AND run_id = ? AND status = 'open'")
      .get(input.waitingPlan.waitId, input.runId)
    if (waitRow === undefined) lifecycleFail('invalid-precondition', 'waiting plan references no open wait')
    if (!input.waitingPlan.operationIds.includes(textOf(waitRow, 'operation_id') as never)) {
      lifecycleFail('invalid-precondition', 'waiting plan wait operation mismatch')
    }
    const plannedOperationIds = callRows.map((call) => textOf(call, 'operation_id'))
    if (input.waitingPlan.operationIds.length === 0) lifecycleFail('invalid-precondition', 'waiting plan has no operations')
    if (new Set(input.waitingPlan.operationIds).size !== input.waitingPlan.operationIds.length) {
      lifecycleFail('invalid-precondition', 'waiting plan has duplicate operations')
    }
    for (const operationId of input.waitingPlan.operationIds) {
      if (!plannedOperationIds.includes(operationId)) lifecycleFail('invalid-precondition', 'waiting plan operation mismatch')
    }
    const expectedCallIds = callRows
      .filter((call) => input.waitingPlan!.operationIds.includes(textOf(call, 'operation_id') as never))
      .map((call) => textOf(call, 'tool_call_id'))
    if (
      expectedCallIds.length !== input.waitingPlan.orderedToolCallIds.length ||
      expectedCallIds.some((id, index) => id !== input.waitingPlan!.orderedToolCallIds[index])
    ) {
      lifecycleFail('invalid-precondition', 'waiting plan tool call order mismatch')
    }
  }
  for (let index = 0; index < input.results.length; index += 1) {
    const result = input.results[index]!
    const call = callRows[index]!
    assertNonEmpty(result.toolCallId, 'toolCallId')
    assertNonEmpty(result.operationId, 'operationId')
    assertNonEmpty(result.resultRef, 'resultRef')
    if (result.toolCallId !== textOf(call, 'tool_call_id') || result.operationId !== textOf(call, 'operation_id')) {
      lifecycleFail('invalid-precondition', 'tool result does not match planned call order')
    }
  }
  const assistantEntryId = textOf(batch, 'assistant_entry_id')
  const assistantExisting = ctx.db.prepare('SELECT 1 FROM runtime_session_entries WHERE id = ?').get(assistantEntryId)
  if (assistantExisting !== undefined) lifecycleFail('conflict', 'assistant entry already exists')
  const publishedAssistant = ctx.db
    .prepare(
      `SELECT 1 FROM runtime_events WHERE run_id = ? AND (
         (type = 'message.completed' AND (json_extract(payload, '$.messageId') = ? OR json_extract(payload, '$.entryId') = ?))
         OR (type = 'entry.appended' AND json_extract(payload, '$.entryId') = ?)
       ) LIMIT 1`
    )
    .get(input.runId, input.assistant.messageId, input.assistant.messageId, input.assistant.messageId)
  if (publishedAssistant !== undefined) lifecycleFail('conflict', 'assistant message already published')
  const events: CommittedEvent[] = []
  const atIso = isoAt(input.now)
  const assistantSeq = nextEntrySequence(ctx.db, admitted.conversationId)
  ctx.db
    .prepare(
      `INSERT INTO runtime_session_entries
        (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
       VALUES (?, ?, ?, ?, 'assistant_message', ?, ?, ?, ?)`
    )
    .run(
      assistantEntryId,
      admitted.conversationId,
      admitted.actorId,
      assistantSeq,
      isoAt(plannedSnapshot.createdAt),
      input.runId,
      assistantText,
      plannedAssistantCallsJson(plannedSnapshot)
    )
  events.push(
    appendEvent(ctx, input.runId, 'entry.appended', atIso, {
      entryId: assistantEntryId,
      seq: assistantSeq,
      kind: 'assistant_message',
    })
  )
  let seq = assistantSeq + 1
  for (let callIndex = 0; callIndex < callRows.length; callIndex += 1) {
    const call = callRows[callIndex]!
    const result = input.results[callIndex]!
    if (call.conclusion === null || call.conclusion === undefined) {
      lifecycleFail('invalid-precondition', 'call has no persisted conclusion')
    }
    if (result.conclusion !== call.conclusion) {
      lifecycleFail('invalid-precondition', 'tool result conclusion mismatch')
    }
    if (result.resultRef !== textOf(call, 'result_ref')) {
      lifecycleFail('invalid-precondition', 'tool result reference mismatch')
    }
    const operationId = textOf(call, 'operation_id')
    if (
      ctx.db
        .prepare(`SELECT 1 FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' AND tool_operation_id = ?`)
        .get(input.runId, operationId) !== undefined
    ) {
      lifecycleFail('conflict', 'tool result entry already committed')
    }
    const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(operationId))
    if (operation.run_id !== input.runId || operation.outcome_audit_id !== result.resultRef) {
      lifecycleFail('invalid-precondition', 'tool result reference does not match original operation')
    }
    const conclusion = call.conclusion
    let toolStatus: 'succeeded' | 'failed' | 'cancelled' | 'rejected' | 'expired' = 'succeeded'
    let toolText = auditOutputText(ctx, textOf(call, 'result_ref')) ?? '操作完成。'
    let toolCode: string | null = null
    let toolIsError = 0
    const toolTruncated = 0
    if (conclusion === 'failed') {
      toolStatus = 'failed'
      toolText = auditOutputText(ctx, textOf(call, 'result_ref')) ?? '操作失败。'
      toolCode = 'OPERATION_FAILED'
      toolIsError = 1
    } else if (conclusion === 'unknown') {
      toolStatus = 'failed'
      toolCode = 'OPERATION_OUTCOME_UNKNOWN'
      toolText = '操作结果不明。'
      toolIsError = 1
    } else if (conclusion === 'not-executed') {
      const outcome = operation.outcome_kind
      toolStatus = outcome === 'rejected' ? 'rejected' : outcome === 'expired' ? 'expired' : 'cancelled'
      toolText = '该调用未执行。'
      toolIsError = 1
    }
    const userSuppliedInputs =
      conclusion === 'succeeded' || conclusion === 'failed' ? ordinaryReceiptMetadataForCall(ctx, input.runId, admitted.actorId, operation) : null
    ctx.db
      .prepare(
        `INSERT INTO runtime_session_entries
          (id, conversation_id, actor_id, seq, kind, created_at, run_id, tool_operation_id, tool_status,
           tool_text, tool_truncated, tool_is_error, tool_code, tool_user_supplied_inputs)
         VALUES (?, ?, ?, ?, 'tool_result', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `entry_${randomUUID()}`,
        admitted.conversationId,
        admitted.actorId,
        seq,
        atIso,
        input.runId,
        operationId,
        toolStatus,
        toolText,
        toolTruncated,
        toolIsError,
        toolCode,
        userSuppliedInputs
      )
    const entryIdRow = ctx.db
      .prepare('SELECT id FROM runtime_session_entries WHERE run_id = ? AND tool_operation_id = ? AND kind = ?')
      .get(input.runId, operationId, 'tool_result')
    const toolEntryId = textOf(rowOf(entryIdRow), 'id')
    events.push(
      appendEvent(ctx, input.runId, 'entry.appended', atIso, {
        entryId: toolEntryId,
        seq,
        kind: 'tool_result',
      })
    )
    seq += 1
  }
  const messageEvent = appendEvent(ctx, input.runId, 'message.completed', atIso, {
    entryId: assistantEntryId,
    messageId: input.assistant.messageId,
    text: textOf(batch, 'assistant_text'),
    toolCalls: callRows.map((call) => ({
      operationId: textOf(call, 'operation_id'),
      toolCallId: textOf(call, 'tool_call_id'),
    })),
  })
  events.push(messageEvent)
  const nextCheckpoint = input.nextProgress.checkpointRevision
  const waiting = input.waitingPlan !== undefined || input.completion === 'waiting'
  const status = waiting ? 'waiting' : 'running'
  const runUpdate = ctx.db
    .prepare('UPDATE runtime_runs SET status = ?, checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?')
    .run(status, nextCheckpoint, atIso, input.runId, input.expectedCheckpointRevision)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent turn commit progress')
  events.push(appendRunStatus(ctx, input.runId, admitted, waiting ? 'waiting' : 'running', atIso))
  ;(admitted.run as Record<string, unknown>).status = status
  ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextCheckpoint
  const committedProgress = {
    checkpointRevision: nextCheckpoint,
    eventSequence: events[events.length - 1]!.sequence,
  }
  const receiptId = insertStoredReceipt(ctx, {
    runId: input.runId,
    kind: 'turn.commit',
    commandId: input.commandId,
    targetId: input.batchId,
    digest,
    result: { batchId: input.batchId, completion: input.completion, nextProgress: input.nextProgress, progress: committedProgress },
    committedAt: input.now,
  })
  const authorizationRound = applyAuthorizationClosure(
    ctx,
    admitted,
    input.authorizationClosure,
    {
      scope: input.scope,
      runId: input.runId,
      audit: input.audit,
      now: input.now,
    },
    {
      nextProgress: input.nextProgress,
      ...(input.results.length === 0 ? {} : { resultRef: input.results[input.results.length - 1]!.resultRef }),
    }
  )
  return {
    progress: committedProgress,
    receipt: makeReceipt(receiptId, input.commandId, { runId: input.runId }, digest, input.now, {
      subjectId: input.scope.subjectId,
      domainId: input.scope.domainId,
    }),
    events,
    ...(authorizationRound !== undefined ? { authorizationRound } : {}),
    continuation: input.completion === 'tool-turn' ? 'continue' : 'stop',
  }
}

function locateTurnCommitReceipt(
  ctx: LifecycleTxContext,
  input: { readonly scope: TrustedScope; readonly runId: string; readonly commandId: string }
): { readonly runId: string; readonly batchId: string } {
  loadAdmittedRun(ctx.db, input.scope, input.runId)
  const receiptRow = ctx.db
    .prepare(
      `SELECT target_id FROM runtime_lifecycle_receipts
       WHERE run_id = ? AND kind = 'turn.commit' AND command_id = ?`
    )
    .get(input.runId, input.commandId)
  if (receiptRow === undefined) lifecycleFail('not-found', 'turn commit receipt not found')
  const batchId = textOf(rowOf(receiptRow), 'target_id')
  const batchRow = ctx.db.prepare('SELECT 1 FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?').get(input.runId, batchId)
  if (batchRow === undefined) lifecycleFail('storage-failure', 'turn commit receipt batch missing')
  return { runId: input.runId, batchId }
}

function readTurnCommitReceipt(ctx: LifecycleTxContext, input: CommitTurnInput): CommitTurnResult {
  assertOwner(input.owner)
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  loadAdmittedRun(ctx.db, input.scope, input.runId)
  const digest = commitTurnDigest(input)
  const existing = storedReceipt(ctx, input.runId, 'turn.commit', input.commandId)
  if (existing === undefined) lifecycleFail('not-found', 'turn commit receipt not found')
  if (textOf(existing, 'digest') !== digest || textOf(existing, 'target_id') !== input.batchId) {
    lifecycleFail('conflict', 'command id reused with different request')
  }
  const batchRow = ctx.db.prepare('SELECT 1 FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?').get(input.runId, input.batchId)
  if (batchRow === undefined) lifecycleFail('storage-failure', 'turn commit receipt batch missing')
  const historical = parseStoredTurnCommitResult(existing)
  return {
    progress: historical.progress,
    receipt: makeReceipt(textOf(existing, 'receipt_id'), input.commandId, { runId: input.runId }, digest, epochOf(existing.committed_at), {
      subjectId: input.scope.subjectId,
      domainId: input.scope.domainId,
    }),
    events: [],
    continuation: historical.continuation,
  }
}

function settleUnexecutedCalls(ctx: LifecycleTxContext, runId: string, admitted: AdmittedRun, atIso: string, at: number): void {
  const rows = ctx.db
    .prepare(
      `SELECT c.*, o.tool_name, o.tool_kind, o.risk_level, o.input_version, o.args_digest, o.execution_args
       FROM runtime_lifecycle_calls c
       JOIN runtime_operations o ON o.id = c.operation_id
       WHERE c.run_id = ? AND c.conclusion IS NULL AND o.status <> 'dispatching'
       AND NOT EXISTS (SELECT 1 FROM runtime_lifecycle_dispatches d WHERE d.operation_id = c.operation_id)`
    )
    .all(runId)
    .map(rowOf)
  for (const call of rows) {
    const operationId = textOf(call, 'operation_id')
    const auditId = insertResultAudit(ctx, {
      runId,
      operationId,
      inputVersion: numberOf(call, 'input_version'),
      actorId: admitted.actorId,
      toolName: String(call.tool_name),
      toolKind: String(call.tool_kind),
      riskLevel: typeof call.risk_level === 'string' ? call.risk_level : null,
      outbound: false,
      ok: false,
      code: 'OPERATION_NOT_EXECUTED',
      reason: 'not-executed',
      inputHash: typeof call.args_digest === 'string' ? call.args_digest : hashHex(String(call.execution_args)),
      argsDigest: typeof call.args_digest === 'string' ? call.args_digest : null,
      output: { text: '该调用未执行。', isError: true, truncated: false },
      at,
    })
    ctx.db
      .prepare(
        `UPDATE runtime_lifecycle_calls SET conclusion = 'not-executed', result_ref = ?
         WHERE run_id = ? AND operation_id = ? AND conclusion IS NULL`
      )
      .run(auditId, runId, operationId)
    ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'cancelled', outcome_kind = 'cancelled', outcome_outbound = 0,
           outcome_code = NULL, outcome_reason = 'not-executed', outcome_retryable = NULL, outcome_audit_id = ?,
           outcome_result_summary = '该调用未执行。', outcome_elapsed_ms = 0, current_wait_id = NULL, updated_at = ?
         WHERE id = ? AND status IN ('ready','awaiting_input','awaiting_approval')`
      )
      .run(auditId, atIso, operationId)
  }
  ctx.db.prepare(`UPDATE runtime_waits SET status = 'cancelled', resolved_at = ? WHERE run_id = ? AND status = 'open'`).run(atIso, runId)
}

function settleDispatchedUnknown(ctx: LifecycleTxContext, runId: string, admitted: AdmittedRun, atIso: string, at: number): void {
  const rows = ctx.db
    .prepare(
      `SELECT c.operation_id, o.tool_name, o.tool_kind, o.risk_level, o.input_version, o.args_digest, o.execution_args,
              d.dispatch_id, d.request_digest
       FROM runtime_lifecycle_calls c
       JOIN runtime_lifecycle_dispatches d ON d.operation_id = c.operation_id AND d.run_id = c.run_id
       JOIN runtime_operations o ON o.id = c.operation_id
       WHERE c.run_id = ? AND c.conclusion IS NULL
         AND (o.outcome_kind IS NULL OR o.outcome_kind = 'unknown')`
    )
    .all(runId)
    .map(rowOf)
  for (const row of rows) {
    const operationId = textOf(row, 'operation_id')
    const auditId = insertResultAudit(ctx, {
      runId,
      operationId,
      inputVersion: numberOf(row, 'input_version'),
      actorId: admitted.actorId,
      toolName: String(row.tool_name),
      toolKind: String(row.tool_kind),
      riskLevel: typeof row.risk_level === 'string' ? row.risk_level : null,
      outbound: true,
      ok: false,
      code: 'OPERATION_OUTCOME_UNKNOWN',
      reason: 'recovery_unconfirmed',
      inputHash: typeof row.args_digest === 'string' ? row.args_digest : textOf(row, 'request_digest'),
      argsDigest: typeof row.args_digest === 'string' ? row.args_digest : null,
      output: { text: '操作结果不明。', isError: true, truncated: false },
      at,
    })
    ctx.db
      .prepare(
        `UPDATE runtime_lifecycle_calls SET conclusion = 'unknown', result_ref = ?
         WHERE run_id = ? AND operation_id = ? AND conclusion IS NULL`
      )
      .run(auditId, runId, operationId)
    ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'unknown', outcome_kind = 'unknown', outcome_outbound = 1,
           outcome_code = NULL, outcome_reason = 'recovery_unconfirmed', outcome_retryable = 0,
           outcome_audit_id = ?, outcome_result_summary = '操作结果不明。', outcome_elapsed_ms = 0,
           current_wait_id = NULL, updated_at = ?
         WHERE id = ? AND (outcome_kind IS NULL OR outcome_kind = 'unknown')`
      )
      .run(auditId, atIso, operationId)
    appendEvent(ctx, runId, 'operation.updated', atIso, { operation: operationView(ctx.db, operationId) })
  }
}

function settleOrdinaryDispatchingUnknown(ctx: LifecycleTxContext, runId: string, admitted: AdmittedRun, atIso: string, at: number): void {
  const rows = ctx.db
    .prepare(
      `SELECT c.operation_id, o.tool_name, o.tool_kind, o.risk_level, o.input_version, o.args_digest, o.execution_args
       FROM runtime_lifecycle_calls c
       JOIN runtime_operations o ON o.id = c.operation_id
       WHERE c.run_id = ? AND c.conclusion IS NULL
         AND o.status = 'dispatching'
         AND NOT EXISTS (
           SELECT 1 FROM runtime_lifecycle_dispatches d WHERE d.operation_id = c.operation_id AND d.run_id = c.run_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM runtime_lifecycle_approvals a WHERE a.run_id = c.run_id AND a.operation_id = c.operation_id
         )
       ORDER BY c.ordinal ASC`
    )
    .all(runId)
    .map(rowOf)
  for (const row of rows) {
    const operationId = textOf(row, 'operation_id')
    const auditId = insertResultAudit(ctx, {
      runId,
      operationId,
      inputVersion: numberOf(row, 'input_version'),
      actorId: admitted.actorId,
      toolName: String(row.tool_name),
      toolKind: String(row.tool_kind),
      riskLevel: typeof row.risk_level === 'string' ? row.risk_level : null,
      outbound: true,
      ok: false,
      code: null,
      reason: 'recovery_unconfirmed',
      inputHash: typeof row.args_digest === 'string' ? row.args_digest : hashHex(String(row.execution_args)),
      argsDigest: typeof row.args_digest === 'string' ? row.args_digest : null,
      output: { text: '操作结果不明。', isError: true, truncated: false },
      at,
    })
    ctx.db
      .prepare(
        `UPDATE runtime_lifecycle_calls SET conclusion = 'unknown', result_ref = ?
         WHERE run_id = ? AND operation_id = ? AND conclusion IS NULL`
      )
      .run(auditId, runId, operationId)
    ctx.db
      .prepare(
        `UPDATE runtime_operations SET status = 'unknown', outcome_kind = 'unknown', outcome_outbound = 1,
           outcome_code = NULL, outcome_reason = 'recovery_unconfirmed', outcome_retryable = 0,
           outcome_audit_id = ?, outcome_result_summary = '操作结果不明。', outcome_elapsed_ms = 0,
           current_wait_id = NULL, updated_at = ?
         WHERE id = ? AND status = 'dispatching' AND (outcome_kind IS NULL OR outcome_kind = 'unknown')`
      )
      .run(auditId, atIso, operationId)
    appendEvent(ctx, runId, 'operation.updated', atIso, { operation: operationView(ctx.db, operationId) })
  }
}

function recordCancellation(ctx: LifecycleTxContext, input: RecordCancellationInput): RecordCancellationResult {
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertEpoch(input.now, 'now')
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  if (runIsTerminal(admitted)) lifecycleFail('invalid-precondition', 'run is terminal')
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  if (input.expectedOwner !== undefined) assertOwnerMatches(admitted, input.expectedOwner)
  const digest = hashDecision({ runId: input.runId, reason: input.reason })
  const existing = storedReceipt(ctx, input.runId, 'run.cancel', input.commandId)
  if (existing !== undefined) {
    if (textOf(existing, 'digest') !== digest || textOf(existing, 'target_id') !== input.runId) {
      lifecycleFail('conflict', 'command id reused with different request')
    }
    return {
      run: mapRunFact(admitted, numberOf(admitted.run, 'last_event_seq')),
      progress: {
        checkpointRevision: numberOf(admitted.run, 'checkpoint_revision'),
        eventSequence: numberOf(admitted.run, 'last_event_seq'),
      },
      receipt: makeReceipt(textOf(existing, 'receipt_id'), input.commandId, { runId: input.runId }, digest, epochOf(existing.committed_at)),
      event: {
        id: `evt_${input.runId}_${numberOf(admitted.run, 'last_event_seq')}`,
        scope: input.scope,
        conversationId: admitted.conversationId,
        runId: input.runId,
        sequence: numberOf(admitted.run, 'last_event_seq'),
        kind: 'run.status',
        committedAt: input.now,
      },
    }
  }
  const atIso = isoAt(input.now)
  const nextCheckpoint = numberOf(admitted.run, 'checkpoint_revision') + 1
  const runUpdate = ctx.db
    .prepare(
      `UPDATE runtime_runs SET cancel_requested_at = COALESCE(cancel_requested_at, ?), checkpoint_revision = ?, updated_at = ?
       WHERE id = ? AND checkpoint_revision = ? AND status NOT IN ('completed','failed','cancelled')`
    )
    .run(atIso, nextCheckpoint, atIso, input.runId, input.expectedCheckpointRevision)
  if (Number(runUpdate.changes) !== 1) lifecycleFail('conflict', 'concurrent cancellation')
  settleOrdinaryDispatchingUnknown(ctx, input.runId, admitted, atIso, input.now)
  settleUnexecutedCalls(ctx, input.runId, admitted, atIso, input.now)
  const receiptId = insertStoredReceipt(ctx, {
    runId: input.runId,
    kind: 'run.cancel',
    commandId: input.commandId,
    targetId: input.runId,
    digest,
    result: { reason: input.reason },
    committedAt: input.now,
  })
  const source = auditSource(admitted, input.audit)
  insertRunAudit(ctx, {
    runId: input.runId,
    kind: 'run.cancelled',
    source: source.source,
    actorRef: source.actorRef,
    reason: 'user-cancelled',
    recordedAt: input.now,
  })
  const status = textOf(admitted.run, 'status')
  const publicStatus = status === 'waiting' ? 'waiting' : status === 'running' ? 'running' : 'queued'
  const event = appendRunStatus(ctx, input.runId, admitted, publicStatus, atIso, true)
  ;(admitted.run as Record<string, unknown>).cancel_requested_at = atIso
  ;(admitted.run as Record<string, unknown>).checkpoint_revision = nextCheckpoint
  return {
    run: mapRunFact(admitted, event.sequence),
    progress: { checkpointRevision: nextCheckpoint, eventSequence: event.sequence },
    receipt: makeReceipt(receiptId, input.commandId, { runId: input.runId }, digest, input.now),
    event,
  }
}

function localUnknownFinalizeCondition(input: FinalizeRunInput) {
  const condition = input.localUnknownFinalize
  if (condition === undefined) return undefined
  if (!isPlainRecord(condition) || Reflect.ownKeys(condition).length !== 3 || !hasExactKeys(condition, ['batchId', 'dispatchId', 'expectedEventSequence'])) {
    lifecycleFail('invalid-precondition', 'invalid local unknown finalization condition')
  }
  if (
    input.localOnly !== true ||
    input.outcome !== 'failed' ||
    input.failure?.code !== 'OPERATION_OUTCOME_UNKNOWN' ||
    input.failure.retryable !== false ||
    input.expectedOwner !== undefined ||
    input.cancelRequested !== undefined ||
    input.finalAnswer !== undefined
  ) {
    lifecycleFail('invalid-precondition', 'invalid local unknown finalization request')
  }
  return {
    batchId: assertNonEmpty(condition.batchId, 'batchId'),
    dispatchId: assertNonEmpty(condition.dispatchId, 'dispatchId'),
    expectedEventSequence: assertRevision(condition.expectedEventSequence, 'expectedEventSequence'),
  }
}

type LocalUnknownFinalizeCondition = NonNullable<ReturnType<typeof localUnknownFinalizeCondition>>

function assertUnknownTurnCommitted(ctx: LifecycleTxContext, admitted: AdmittedRun, runId: string, batch: DbRow, calls: readonly DbRow[]): void {
  const batchId = textOf(batch, 'batch_id')
  const receipts = ctx.db
    .prepare("SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit' AND target_id = ? ORDER BY command_id LIMIT 2")
    .all(runId, batchId)
    .map(rowOf)
  if (receipts.length !== 1) lifecycleFail('storage-failure', 'expected one original turn.commit receipt')
  const receipt = receipts[0]!
  const payload = parseContextObject(receipt.result_json, 'invalid original turn.commit result')
  const { progress, continuation } = parseStoredTurnCommitResult(receipt)
  if (
    payload.batchId !== batchId ||
    continuation !== 'continue' ||
    progress.checkpointRevision > numberOf(admitted.run, 'checkpoint_revision') ||
    progress.eventSequence > numberOf(admitted.run, 'last_event_seq')
  ) {
    lifecycleFail('storage-failure', 'original turn.commit binding mismatch')
  }

  const plan = parsePlannedAssistantSnapshot(batch.planned_assistant_json, numberOf(batch, 'call_count'))
  if (!plan.ok || plan.snapshot.calls.length !== calls.length) lifecycleFail('storage-failure', 'invalid original turn plan')
  const assistantId = textOf(batch, 'assistant_entry_id')
  const assistant = rowOf(ctx.db.prepare('SELECT * FROM runtime_session_entries WHERE id = ?').get(assistantId))
  const entries = [assistant]
  if (
    assistant === undefined ||
    assistant.kind !== 'assistant_message' ||
    assistant.assistant_text !== batch.assistant_text ||
    assistant.created_at !== isoAt(plan.snapshot.createdAt) ||
    assistant.assistant_tool_calls !== plannedAssistantCallsJson(plan.snapshot)
  ) {
    lifecycleFail('storage-failure', 'original turn assistant mismatch')
  }
  for (const [index, call] of calls.entries()) {
    const planned = plan.snapshot.calls[index]!
    if (call.ordinal !== index + 1 || call.tool_call_id !== planned.toolCallId || call.operation_id !== planned.operationId) {
      lifecycleFail('storage-failure', 'original turn call order mismatch')
    }
    const results = ctx.db
      .prepare("SELECT * FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' AND tool_operation_id = ? LIMIT 2")
      .all(runId, planned.operationId)
      .map(rowOf)
    if (results.length !== 1) lifecycleFail('storage-failure', 'original turn result cardinality mismatch')
    const result = results[0]!
    const unknownResult =
      result.tool_code === 'OPERATION_OUTCOME_UNKNOWN' && result.tool_status === 'failed' && result.tool_is_error === 1 && result.tool_text === '操作结果不明。'
    const skippedResult =
      result.tool_code === null &&
      result.tool_is_error === 1 &&
      result.tool_text === '该调用未执行。' &&
      (result.tool_status === 'cancelled' || result.tool_status === 'rejected' || result.tool_status === 'expired')
    if (
      result.tool_truncated !== 0 ||
      (call.conclusion === 'unknown' && !unknownResult) ||
      (call.conclusion === 'not-executed' && !skippedResult) ||
      (call.conclusion === 'succeeded' && (result.tool_status !== 'succeeded' || result.tool_is_error !== 0 || result.tool_code !== null)) ||
      (call.conclusion === 'failed' && (result.tool_status !== 'failed' || result.tool_is_error !== 1 || result.tool_code !== 'OPERATION_FAILED'))
    ) {
      lifecycleFail('storage-failure', 'original turn result outcome mismatch')
    }
    entries.push(result)
  }

  const end = progress.eventSequence
  const start = end - entries.length - 1
  const events = ctx.db.prepare('SELECT * FROM runtime_events WHERE run_id = ? AND seq BETWEEN ? AND ? ORDER BY seq').all(runId, start, end).map(rowOf)
  const committedAt = isoAt(numberOf(receipt, 'committed_at'))
  if (start < 1 || events.length !== entries.length + 2 || events.some((event, i) => event.seq !== start + i || event.at !== committedAt)) {
    lifecycleFail('storage-failure', 'original turn event range mismatch')
  }
  for (const [index, entry] of entries.entries()) {
    const event = events[index]!
    const entryId = textOf(entry, 'id')
    const reference = parseContextObject(event.payload, 'invalid original entry event')
    const references = ctx.db
      .prepare(
        `SELECT COUNT(*) AS count FROM runtime_events
       WHERE run_id = ? AND type = 'entry.appended' AND json_extract(payload, '$.entryId') = ?`
      )
      .get(runId, entryId)
    if (
      entry.run_id !== runId ||
      entry.conversation_id !== admitted.conversationId ||
      entry.actor_id !== admitted.actorId ||
      entry.seq !== numberOf(assistant, 'seq') + index ||
      (index > 0 && entry.created_at !== committedAt) ||
      event.type !== 'entry.appended' ||
      reference.entryId !== entryId ||
      reference.seq !== entry.seq ||
      reference.kind !== entry.kind ||
      numberOf(rowOf(references), 'count') !== 1
    ) {
      lifecycleFail('storage-failure', 'original turn entry binding mismatch')
    }
  }
  const message = events[entries.length]!
  const messagePayload = parseContextObject(message.payload, 'invalid original message event')
  const status = events[entries.length + 1]!
  const statusPayload = parseContextObject(status.payload, 'invalid original run status')
  const messageReferences = ctx.db
    .prepare(
      `SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'message.completed'
     AND (json_extract(payload, '$.entryId') = ? OR json_extract(payload, '$.messageId') = ?)`
    )
    .get(runId, assistantId, assistantId)
  if (
    message.type !== 'message.completed' ||
    messagePayload.entryId !== assistantId ||
    messagePayload.messageId !== assistantId ||
    messagePayload.text !== batch.assistant_text ||
    JSON.stringify(messagePayload.toolCalls) !== JSON.stringify(calls.map((call) => ({ operationId: call.operation_id, toolCallId: call.tool_call_id }))) ||
    numberOf(rowOf(messageReferences), 'count') !== 1 ||
    status.type !== 'run.status' ||
    statusPayload.status !== 'running' ||
    statusPayload.waitingCount !== 0
  ) {
    lifecycleFail('storage-failure', 'original turn completion event mismatch')
  }
}

function assertLocalUnknownFinalize(ctx: LifecycleTxContext, admitted: AdmittedRun, input: FinalizeRunInput, condition: LocalUnknownFinalizeCondition): void {
  const { runId } = input
  if (admitted.run.last_event_seq !== condition.expectedEventSequence) lifecycleFail('conflict', 'local unknown event sequence mismatch')
  if (
    openWaitCount(ctx.db, runId) !== 0 ||
    ctx.db.prepare("SELECT 1 FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND status <> 'closed'").get(runId) !== undefined
  ) {
    lifecycleFail('invalid-precondition', 'local unknown finalization has pending interaction')
  }

  const batch = rowOf(ctx.db.prepare('SELECT * FROM runtime_lifecycle_batches WHERE run_id = ? ORDER BY ordinal DESC LIMIT 1').get(runId))
  const dispatch = rowOf(ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE run_id = ? AND dispatch_id = ?').get(runId, condition.dispatchId))
  if (batch?.batch_id !== condition.batchId || dispatch === undefined) {
    lifecycleFail('invalid-precondition', 'local unknown batch or dispatch mismatch')
  }
  const operationId = textOf(dispatch, 'operation_id')
  const calls = ctx.db
    .prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? AND batch_id = ? ORDER BY ordinal')
    .all(runId, condition.batchId)
    .map(rowOf)
  const unknown = calls.find((call) => call.operation_id === operationId)
  const operation = rowOf(ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ? AND run_id = ?').get(operationId, runId))
  if (
    unknown?.conclusion !== 'unknown' ||
    operation?.outcome_kind !== 'unknown' ||
    operation.status !== 'unknown' ||
    operation.outcome_outbound !== 1 ||
    operation.outcome_retryable !== 0 ||
    operation.actor_id !== admitted.actorId ||
    operation.tool_call_id !== unknown.tool_call_id ||
    operation.outcome_audit_id !== unknown.result_ref ||
    typeof unknown.result_ref !== 'string'
  ) {
    lifecycleFail('invalid-precondition', 'local unknown operation is no longer eligible')
  }
  const unfinished = ctx.db
    .prepare(
      `SELECT 1 FROM runtime_lifecycle_calls c JOIN runtime_operations o ON o.id = c.operation_id
     WHERE c.run_id = ? AND c.operation_id <> ? AND
       (c.conclusion IS NULL OR c.conclusion = 'unknown' OR o.status IN ('dispatching', 'unknown')
       OR (c.batch_id = ? AND c.ordinal > ? AND (c.conclusion <> 'not-executed' OR o.outcome_outbound IS NOT 0))) LIMIT 1`
    )
    .get(runId, operationId, condition.batchId, numberOf(unknown, 'ordinal'))
  if (unfinished !== undefined) lifecycleFail('invalid-precondition', 'local unknown finalization has unsettled calls')
  assertUnknownTurnCommitted(ctx, admitted, runId, batch, calls)

  const revision = numberOf(dispatch, 'input_revision')
  const waitId = textOf(dispatch, 'approval_wait_id')
  const approval = rowOf(
    ctx.db.prepare('SELECT * FROM runtime_lifecycle_approvals WHERE wait_id = ? AND run_id = ? AND operation_id = ?').get(waitId, runId, operationId)
  )
  const wait = rowOf(
    ctx.db
      .prepare("SELECT * FROM runtime_waits WHERE id = ? AND run_id = ? AND operation_id = ? AND kind = 'approval' AND status = 'approved'")
      .get(waitId, runId, operationId)
  )
  const rule = evidenceRuleRow(ctx, runId, operationId, revision)
  const evidence = storedEvidenceRule(rule)
  const consumedAt = numberOf(dispatch, 'consumed_at')
  if (
    evidence?.kind !== 'bound-read' ||
    approval === undefined ||
    wait === undefined ||
    approval.input_revision !== revision ||
    wait.input_version !== revision ||
    operation.input_version !== revision ||
    epochOf(approval.confirmed_at) > consumedAt ||
    consumedAt >= numberOf(approval, 'deadline') ||
    consumedAt >= numberOf(dispatch, 'permission_valid_until') ||
    dispatch.bound_read_target !== approval.target ||
    dispatch.read_capability_ref !== evidence.readCapabilityRef ||
    dispatch.verification_revision !== dispatch.binding_revision ||
    dispatch.capability_revision !== approval.capability_revision ||
    dispatch.capability_revision !== rule.capability_revision ||
    dispatch.capability_revision !== unknown.capability_revision ||
    dispatch.binding_revision !== approval.binding_revision ||
    dispatch.binding_revision !== rule.binding_revision ||
    dispatch.binding_revision !== unknown.binding_revision ||
    unknown.capability_ref !== rule.capability_ref ||
    dispatch.request_digest !== approval.input_digest ||
    dispatch.request_digest !== rule.input_digest ||
    dispatch.request_digest !== operation.args_digest
  ) {
    lifecycleFail('storage-failure', 'local unknown original approval mismatch')
  }
  validateDispatchEvidence(ctx.db, runId, operation, dispatch)
  const maxAttempts = numberOf(dispatch, 'max_attempts')
  const deadline = numberOf(dispatch, 'verification_deadline')
  const attempts = ctx.db
    .prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number')
    .all(condition.dispatchId)
    .map(rowOf)
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 16 || attempts.length > maxAttempts || deadline < consumedAt) {
    lifecycleFail('storage-failure', 'local unknown verification plan mismatch')
  }
  let canRecord = false
  let latestRecorded: RecordedVerification | undefined
  const recordedSequences = new Set<number>()
  for (const [index, attempt] of attempts.entries()) {
    const permissionUntil = numberOf(attempt, 'permission_valid_until')
    const end = Math.min(deadline, permissionUntil)
    if (attempt.attempt_number !== index + 1 || numberOf(attempt, 'claimed_at') >= end) {
      lifecycleFail('storage-failure', 'local unknown verification claim mismatch')
    }
    if (attempt.recorded_at === null) {
      if (attempt.evidence_digest !== null || attempt.conclusion !== null || attempt.receipt_json !== null) {
        lifecycleFail('storage-failure', 'local unknown unrecorded attempt mismatch')
      }
      if (input.now < end) canRecord = true
      continue
    }
    if (numberOf(attempt, 'recorded_at') >= end) lifecycleFail('storage-failure', 'local unknown recorded outside verification window')
    const recorded = resolveRecordedVerification(ctx, { scope: input.scope, attemptId: textOf(attempt, 'attempt_id') })
    if (
      recorded.runId !== runId ||
      recorded.operationId !== operationId ||
      recorded.dispatchId !== condition.dispatchId ||
      recorded.conclusion !== 'unknown' ||
      recordedSequences.has(recorded.receipt.eventSequence) ||
      recorded.receipt.eventSequence > condition.expectedEventSequence
    ) {
      lifecycleFail('storage-failure', 'local unknown verification attribution mismatch')
    }
    recordedSequences.add(recorded.receipt.eventSequence)
    if (latestRecorded === undefined || recorded.receipt.eventSequence > latestRecorded.receipt.eventSequence) latestRecorded = recorded
  }

  if (latestRecorded !== undefined && operation.outcome_audit_id !== latestRecorded.receipt.auditId) {
    lifecycleFail('storage-failure', 'local unknown latest verification mismatch')
  }
  managedAuditBinding(ctx.db, unknown.result_ref, { runId, operationId, inputVersion: revision, actorId: admitted.actorId }, MANAGED_AUDIT_UNKNOWN, {
    text: '操作结果不明。',
    isError: true,
  })
  if (input.now < deadline && (attempts.length !== maxAttempts || canRecord)) {
    lifecycleFail('invalid-precondition', 'local unknown verification window still open')
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) lifecycleFail('invalid-precondition', 'invalid canonical number')
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  lifecycleFail('invalid-precondition', 'invalid canonical value')
}

const AUTHORIZATION_FINALIZE_PREFIX = 'a04-4:authorization-finalize:v1:'

function authorizationFinalizeFailure(
  trigger: 'revoked' | 'deadline',
  possibleUnknown: boolean
): {
  readonly code: 'AUTHORIZATION_REVOKED' | 'AUTHORIZATION_TIMEOUT' | 'OPERATION_OUTCOME_UNKNOWN'
  readonly message: string
  readonly retryable: false
} {
  if (possibleUnknown) return { code: 'OPERATION_OUTCOME_UNKNOWN', message: '操作结果不明。', retryable: false }
  if (trigger === 'revoked') return { code: 'AUTHORIZATION_REVOKED', message: '执行授权已撤销。', retryable: false }
  return { code: 'AUTHORIZATION_TIMEOUT', message: '执行授权已超时。', retryable: false }
}

function hasPossibleUnknownWrite(ctx: LifecycleTxContext, runId: string): boolean {
  const call = ctx.db
    .prepare(
      `SELECT 1 FROM runtime_lifecycle_calls c
       LEFT JOIN runtime_operations o ON o.id = c.operation_id
       WHERE c.run_id = ? AND (c.conclusion = 'unknown' OR c.conclusion IS NULL
         OR o.status IN ('dispatching','unknown') OR o.outcome_kind = 'unknown') LIMIT 1`
    )
    .get(runId)
  return call !== undefined
}

function deriveReturnedPendingStep(ctx: LifecycleTxContext, runId: string): string | undefined {
  if (openWaitCount(ctx.db, runId) > 0) return 'wait.resolve'
  const batchRow = ctx.db
    .prepare(
      `SELECT b.batch_id,
              EXISTS(SELECT 1 FROM runtime_lifecycle_receipts r
                WHERE r.run_id = b.run_id AND r.kind = 'turn.commit' AND r.target_id = b.batch_id) AS committed
       FROM runtime_lifecycle_batches b
       WHERE b.run_id = ? ORDER BY b.ordinal DESC LIMIT 1`
    )
    .get(runId)
  if (batchRow !== undefined) {
    const row = rowOf(batchRow)
    if (Number(row.committed ?? 0) === 0) {
      const callRow = ctx.db
        .prepare(
          `SELECT o.status AS operation_status
           FROM runtime_lifecycle_calls c
           JOIN runtime_operations o ON o.id = c.operation_id
           WHERE c.run_id = ? AND c.batch_id = ? AND c.conclusion IS NULL
           ORDER BY c.ordinal ASC LIMIT 1`
        )
        .get(runId, textOf(row, 'batch_id'))
      if (callRow === undefined) return 'turn.commit'
      const operationStatus = textOf(rowOf(callRow), 'operation_status')
      if (operationStatus === 'dispatching') return 'operation.reconcile'
      if (operationStatus === 'ready') return 'operation.execute'
      return undefined
    }
  }
  return 'model.request'
}

function finalizeAuthorization(ctx: LifecycleTxContext, input: AuthorizationFinalizeInput): AuthorizationFinalizeResult {
  assertEpoch(input.now, 'now')
  assertRevision(input.expectedProgress.checkpointRevision, 'expectedProgress.checkpointRevision')
  assertRevision(input.expectedProgress.eventSequence, 'expectedProgress.eventSequence')
  assertRevision(input.ownerEpoch, 'ownerEpoch')
  if (input.round !== null) assertNonEmpty(input.pendingStep, 'pendingStep')
  if (input.round !== null && input.noRound !== undefined) lifecycleFail('invalid-precondition', 'unexpected no-round fact')
  if (input.round === null && input.noRound === undefined) lifecycleFail('invalid-precondition', 'no-round fact is required')
  if (input.round === null && input.pendingStep !== undefined && input.pendingStep !== input.noRound?.pendingStep) {
    lifecycleFail('invalid-precondition', 'no-round pending step mismatch')
  }
  if (input.trigger === 'revoked') {
    assertNonEmpty(input.proofRef, 'proofRef')
    if (typeof input.proofValidUntil !== 'number' || !Number.isSafeInteger(input.proofValidUntil) || input.proofValidUntil <= 0) {
      lifecycleFail('invalid-precondition', 'valid proofValidUntil is required for revoked finalization')
    }
  }
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  if (runIsTerminal(admitted)) return { kind: 'already-terminal', run: mapRunFact(admitted, numberOf(admitted.run, 'last_event_seq')) }
  if (admitted.run.cancel_requested_at !== null && admitted.run.cancel_requested_at !== undefined) return { kind: 'cancelled-pending' }
  if (admitted.owner !== null) return { kind: 'owner-active' }
  if (numberOf(admitted.run, 'checkpoint_revision') !== input.expectedProgress.checkpointRevision) return { kind: 'stale', reason: 'checkpoint' }
  if (numberOf(admitted.run, 'last_event_seq') !== input.expectedProgress.eventSequence) return { kind: 'stale', reason: 'event' }
  const storedEpoch = typeof admitted.lifecycle.lifecycle_owner_epoch === 'number' ? admitted.lifecycle.lifecycle_owner_epoch : 0
  if (storedEpoch !== input.ownerEpoch) return { kind: 'stale', reason: 'owner-epoch' }
  if (input.trigger === 'revoked' && input.proofValidUntil !== undefined && input.now >= input.proofValidUntil) {
    return { kind: 'stale', reason: 'proof-expired' }
  }
  const actualTrigger: 'revoked' | 'deadline' = input.trigger
  const roundRow = input.round === null ? undefined : loadRoundRow(ctx, input.runId, input.round.roundId)
  if (input.round !== null) {
    if (roundRow === undefined) return { kind: 'stale', reason: 'round-missing' }
    if (numberOf(roundRow, 'deadline') !== input.round.deadline) return { kind: 'stale', reason: 'round-deadline' }
    if (numberOf(roundRow, 'revision') !== input.round.revision) return { kind: 'stale', reason: 'round-revision' }
    if (textOf(roundRow, 'pending_step') !== input.pendingStep) return { kind: 'stale', reason: 'round-step' }
    if (numberOf(roundRow, 'checkpoint_revision') !== input.expectedProgress.checkpointRevision) return { kind: 'stale', reason: 'round-checkpoint' }
  } else if (currentOpenRound(ctx, input.runId) !== undefined) {
    return { kind: 'stale', reason: 'open-round' }
  }
  if (input.round !== null && roundRow !== undefined) {
    const status = textOf(roundRow, 'status')
    if (status === 'closed') {
      if (roundRow.close_reason !== 'deadline-expired') return { kind: 'stale', reason: 'round-closed' }
      if (input.now < numberOf(roundRow, 'deadline')) return { kind: 'stale', reason: 'round-closed-early' }
    } else if (status === 'claimed') {
      const claimedEpoch = typeof roundRow.claimed_epoch === 'number' ? roundRow.claimed_epoch : -1
      if (claimedEpoch !== input.ownerEpoch) return { kind: 'stale', reason: 'claimed-epoch' }
      if (input.now < numberOf(roundRow, 'deadline') && actualTrigger === 'deadline') return { kind: 'stale', reason: 'deadline-not-due' }
    } else if (status === 'open' || status === 'resumed') {
      if (actualTrigger === 'deadline' && input.now < numberOf(roundRow, 'deadline')) return { kind: 'stale', reason: 'deadline-not-due' }
    } else {
      return { kind: 'stale', reason: 'round-status' }
    }
  } else if (actualTrigger === 'deadline') {
    return { kind: 'stale', reason: 'deadline-round-missing' }
  }
  if (input.round === null && input.noRound !== undefined) {
    const noRound = input.noRound
    if (input.trigger !== 'revoked') return { kind: 'stale', reason: 'no-round-trigger' }
    if (!Number.isSafeInteger(noRound.admissionSequence) || noRound.admissionSequence !== admitted.admissionSequence) {
      return { kind: 'stale', reason: 'no-round-admission' }
    }
    const currentHead = headRunId(ctx, admitted.conversationId) ?? null
    if ((noRound.queueHeadRunId ?? null) !== currentHead) return { kind: 'stale', reason: 'no-round-queue' }
    if (noRound.ownerEpoch !== storedEpoch || noRound.ownerEpoch !== input.ownerEpoch) {
      return { kind: 'stale', reason: 'no-round-owner-epoch' }
    }
    const status = textOf(admitted.run, 'status')
    const startedAt = maybeText(admitted.run, 'started_at')
    if (noRound.disposition === 'queued') {
      if (storedEpoch !== 0 || admitted.owner !== null) return { kind: 'stale', reason: 'no-round-queued-owner' }
      if (status !== 'queued' || startedAt !== undefined) return { kind: 'stale', reason: 'no-round-queued-state' }
      if (openWaitCount(ctx.db, input.runId) !== 0 || noRound.openWaitCount !== 0) {
        return { kind: 'stale', reason: 'no-round-queued-wait' }
      }
      const batch = ctx.db.prepare('SELECT 1 AS found FROM runtime_lifecycle_batches WHERE run_id = ? LIMIT 1').get(input.runId)
      if (batch !== undefined) return { kind: 'stale', reason: 'no-round-queued-batch' }
      if (noRound.pendingStep !== undefined || noRound.startedAt !== undefined) {
        return { kind: 'stale', reason: 'no-round-queued-facts' }
      }
    } else if (noRound.disposition === 'returned') {
      // The frozen lifecycle schema persists owner_epoch and runtime_runs.started_at but
      // clears owner_instance on the owner-conditioned release. D4-1 §2.3 therefore rebuilds
      // the restart binding from that committed release state, epoch, full P and recovery
      // facts; the original instance string is not a durable post-release column.
      if (storedEpoch <= 0 || input.ownerEpoch <= 0) return { kind: 'stale', reason: 'no-round-returned-epoch' }
      if (startedAt === undefined || noRound.startedAt !== startedAt) return { kind: 'stale', reason: 'no-round-returned-start' }
      if (status !== 'queued' && status !== 'waiting') return { kind: 'stale', reason: 'no-round-returned-state' }
      if (openWaitCount(ctx.db, input.runId) !== noRound.openWaitCount) {
        return { kind: 'stale', reason: 'no-round-returned-wait' }
      }
      const derivedStep = deriveReturnedPendingStep(ctx, input.runId)
      if (derivedStep === undefined || noRound.pendingStep !== derivedStep) {
        return { kind: 'stale', reason: 'no-round-returned-step' }
      }
    } else {
      return { kind: 'stale', reason: 'no-round-disposition' }
    }
  }
  const atIso = isoAt(input.now)
  const nextCheckpoint = input.expectedProgress.checkpointRevision + 1
  let effectiveTrigger: 'revoked' | 'deadline' = actualTrigger
  if (input.round !== null && roundRow !== undefined) {
    const status = textOf(roundRow, 'status')
    const deadline = numberOf(roundRow, 'deadline')
    if (status === 'closed' && roundRow.close_reason === 'deadline-expired') effectiveTrigger = 'deadline'
    else if (input.now >= deadline) effectiveTrigger = 'deadline'
  }
  const roundKey = input.round === null ? null : { roundId: input.round.roundId, roundRevision: input.round.revision, deadline: input.round.deadline }
  const commandId = `${AUTHORIZATION_FINALIZE_PREFIX}${hashHex(canonicalJson({ subjectId: input.scope.subjectId, domainId: input.scope.domainId, runId: input.runId }))}`
  const existing = storedReceipt(ctx, input.runId, 'run.finalize', commandId)
  if (existing !== undefined) {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(textOf(existing, 'result_json')) as Record<string, unknown>
      if (!isPlainRecord(parsed)) lifecycleFail('storage-failure', 'invalid authorization finalize receipt')
    } catch {
      lifecycleFail('storage-failure', 'invalid authorization finalize receipt')
    }
    const auth = isPlainRecord(parsed.authorization) ? parsed.authorization : undefined
    const failure = auth !== undefined && isPlainRecord(auth.failure) ? auth.failure : undefined
    if (
      auth === undefined ||
      failure === undefined ||
      auth.v !== 1 ||
      failure.retryable !== false ||
      typeof failure.code !== 'string' ||
      typeof failure.message !== 'string' ||
      auth.trigger !== effectiveTrigger ||
      !isPlainRecord(auth.expectedProgress) ||
      auth.expectedProgress.checkpointRevision !== input.expectedProgress.checkpointRevision ||
      auth.expectedProgress.eventSequence !== input.expectedProgress.eventSequence ||
      auth.ownerEpoch !== input.ownerEpoch ||
      JSON.stringify(auth.round) !== JSON.stringify(roundKey)
    ) {
      lifecycleFail('conflict', 'authorization finalize receipt mismatch')
    }
    const terminal = ctx.db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').get(input.runId)
    if (
      terminal === undefined ||
      terminal.outcome !== 'failed' ||
      failure.code === undefined ||
      admitted.run.failure_code !== failure.code ||
      admitted.run.failure_message !== failure.message ||
      admitted.run.failure_retryable !== 0
    ) {
      lifecycleFail('storage-failure', 'authorization finalize receipt terminal mismatch')
    }
    const cp = numberOf(rowOf(terminal), 'checkpoint_revision')
    const ev = numberOf(rowOf(terminal), 'event_seq')
    const finalAdmitted: AdmittedRun = { ...admitted, owner: null, run: { ...admitted.run, checkpoint_revision: cp, last_event_seq: ev } }
    return {
      kind: 'finalized',
      run: mapRunFact(finalAdmitted, ev),
      progress: { checkpointRevision: cp, eventSequence: ev },
      receipt: makeReceipt(
        textOf(existing, 'receipt_id'),
        commandId,
        { runId: input.runId },
        textOf(existing, 'digest'),
        epochOf(existing.committed_at),
        input.scope
      ),
      events: [],
      wakeScheduler: false,
      failureCode: failure.code as 'AUTHORIZATION_REVOKED' | 'AUTHORIZATION_TIMEOUT' | 'OPERATION_OUTCOME_UNKNOWN',
      causeAuditId: typeof auth.causeAuditId === 'string' ? auth.causeAuditId : typeof parsed.revocationAuditId === 'string' ? parsed.revocationAuditId : '',
    }
  }
  const openWaitRows = ctx.db
    .prepare("SELECT id FROM runtime_waits WHERE run_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC")
    .all(input.runId)
    .map((row) => textOf(rowOf(row), 'id'))
  let causeAuditId: string | undefined
  let removalAuditId: string | undefined
  if (input.round !== null && roundRow !== undefined) {
    const status = textOf(roundRow, 'status')
    const revision = numberOf(roundRow, 'revision')
    if (effectiveTrigger === 'deadline') {
      if (status === 'closed' && roundRow.close_reason === 'deadline-expired') {
        const existingAudit = ctx.db
          .prepare(
            `SELECT audit_id FROM runtime_lifecycle_run_audit
             WHERE run_id = ? AND round_id = ? AND kind = 'authorization.deadline-expired' AND round_revision = ?
             ORDER BY recorded_at DESC, audit_id DESC LIMIT 1`
          )
          .get(input.runId, input.round.roundId, revision)
        if (existingAudit === undefined) lifecycleFail('storage-failure', 'authorization deadline audit missing')
        causeAuditId = textOf(rowOf(existingAudit), 'audit_id')
      } else {
        const update = ctx.db
          .prepare(
            `UPDATE runtime_lifecycle_authorization_rounds
             SET status = 'closed', close_reason = 'deadline-expired', closed_at = ?,
                 accepted_revision = NULL, accepted_receipt_id = NULL, context_ref = NULL, context_valid_until = NULL,
                 claimed_epoch = NULL
             WHERE run_id = ? AND round_id = ? AND revision = ? AND status IN ('open','resumed','claimed') AND deadline = ?`
          )
          .run(input.now, input.runId, input.round.roundId, revision, input.round.deadline)
        if (Number(update.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization deadline finalize')
        causeAuditId = insertRunAudit(ctx, {
          runId: input.runId,
          kind: 'authorization.deadline-expired',
          source: 'system',
          actorRef: 'control',
          roundId: input.round.roundId,
          roundRevision: revision,
          reason: 'expired',
          recordedAt: input.now,
        })
      }
    } else {
      const update = ctx.db
        .prepare(
          `UPDATE runtime_lifecycle_authorization_rounds
           SET status = 'closed', close_reason = 'run-ended', closed_at = ?,
               accepted_revision = NULL, accepted_receipt_id = NULL, context_ref = NULL, context_valid_until = NULL,
               claimed_epoch = NULL
           WHERE run_id = ? AND round_id = ? AND revision = ? AND status IN ('open','resumed','claimed') AND deadline = ?`
        )
        .run(input.now, input.runId, input.round.roundId, revision, input.round.deadline)
      if (Number(update.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization revoke finalize')
      causeAuditId = insertRunAudit(ctx, {
        runId: input.runId,
        kind: 'authorization.revoked',
        source: 'system',
        actorRef: 'control',
        roundId: input.round.roundId,
        roundRevision: revision,
        reason: 'revoked',
        recordedAt: input.now,
      })
    }
  }
  settleDispatchedUnknown(ctx, input.runId, admitted, atIso, input.now)
  settleOrdinaryDispatchingUnknown(ctx, input.runId, admitted, atIso, input.now)
  settleUnexecutedCalls(ctx, input.runId, admitted, atIso, input.now)
  const possibleUnknown = hasPossibleUnknownWrite(ctx, input.runId)
  const failure = authorizationFinalizeFailure(effectiveTrigger, possibleUnknown)
  const digest = hashHex(
    canonicalJson({
      v: 1,
      kind: 'a04-4.authorization-finalize',
      subjectId: input.scope.subjectId,
      domainId: input.scope.domainId,
      runId: input.runId,
      trigger: effectiveTrigger,
      expectedProgress: {
        checkpointRevision: input.expectedProgress.checkpointRevision,
        eventSequence: input.expectedProgress.eventSequence,
      },
      ownerEpoch: input.ownerEpoch,
      round: roundKey,
      outcome: 'failed',
      answerEntryId: null,
      failure: { code: failure.code, message: failure.message, retryable: false },
    })
  )
  const events: CommittedEvent[] = []
  for (const waitId of openWaitRows) {
    const waitRow = ctx.db.prepare('SELECT status FROM runtime_waits WHERE id = ?').get(waitId)
    if (waitRow !== undefined && textOf(rowOf(waitRow), 'status') !== 'open') {
      events.push(appendEvent(ctx, input.runId, 'wait.closed', atIso, { wait: waitView(ctx.db, waitId) }))
    }
  }
  const updated = ctx.db
    .prepare(
      `UPDATE runtime_runs SET status = 'failed', answer = NULL, failure_code = ?, failure_message = ?, failure_retryable = 0,
         ended_at = ?, checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?
         AND status NOT IN ('completed','failed','cancelled') AND cancel_requested_at IS NULL`
    )
    .run(failure.code, failure.message, atIso, nextCheckpoint, atIso, input.runId, input.expectedProgress.checkpointRevision)
  if (Number(updated.changes) !== 1) lifecycleFail('conflict', 'concurrent authorization finalization')
  const finishedEvent = appendEvent(ctx, input.runId, 'run.finished', atIso, {
    status: 'failed',
    failure: { code: failure.code, message: failure.message, retryable: false },
  })
  events.push(finishedEvent)
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_terminals
        (run_id, outcome, answer_entry_id, event_seq, checkpoint_revision, committed_at)
       VALUES (?, 'failed', NULL, ?, ?, ?)`
    )
    .run(input.runId, finishedEvent.sequence, nextCheckpoint, input.now)
  if (input.round === null) {
    removalAuditId = insertRunAudit(ctx, {
      runId: input.runId,
      kind: 'run.finalized',
      source: 'system',
      actorRef: 'control',
      roundId: null,
      roundRevision: null,
      reason: 'revoked',
      recordedAt: input.now,
    })
  } else {
    insertRunAudit(ctx, {
      runId: input.runId,
      kind: 'run.finalized',
      source: 'system',
      actorRef: 'control',
      roundId: null,
      roundRevision: null,
      reason: 'failed',
      recordedAt: input.now,
    })
  }
  const receiptResult: Record<string, unknown> = {
    outcome: 'failed',
    answerEntryId: null,
    eventSeq: finishedEvent.sequence,
    checkpointRevision: nextCheckpoint,
    authorization: {
      v: 1,
      trigger: effectiveTrigger,
      expectedProgress: {
        checkpointRevision: input.expectedProgress.checkpointRevision,
        eventSequence: input.expectedProgress.eventSequence,
      },
      ownerEpoch: input.ownerEpoch,
      round: roundKey,
      failure,
      ...(causeAuditId === undefined ? {} : { causeAuditId }),
    },
    ...(removalAuditId === undefined ? {} : { revocationAuditId: removalAuditId }),
  }
  const receiptId = insertStoredReceipt(ctx, {
    runId: input.runId,
    kind: 'run.finalize',
    commandId,
    targetId: input.runId,
    digest,
    result: receiptResult,
    committedAt: input.now,
  })
  const finalAdmitted: AdmittedRun = {
    ...admitted,
    owner: null,
    run: {
      ...admitted.run,
      status: 'failed',
      answer: null,
      failure_code: failure.code,
      failure_message: failure.message,
      failure_retryable: 0,
      checkpoint_revision: nextCheckpoint,
      ended_at: atIso,
    },
  }
  return {
    kind: 'finalized',
    run: mapRunFact(finalAdmitted, finishedEvent.sequence),
    progress: { checkpointRevision: nextCheckpoint, eventSequence: finishedEvent.sequence },
    receipt: makeReceipt(receiptId, commandId, { runId: input.runId }, digest, input.now, input.scope),
    events,
    wakeScheduler: true,
    failureCode: failure.code,
    causeAuditId: removalAuditId ?? causeAuditId ?? '',
  }
}

function finalizeRun(ctx: LifecycleTxContext, input: FinalizeRunInput): FinalizeRunResult {
  assertRevision(input.expectedCheckpointRevision, 'expectedCheckpointRevision')
  assertEpoch(input.now, 'now')
  if (input.outcome !== 'completed' && input.outcome !== 'failed' && input.outcome !== 'cancelled') {
    lifecycleFail('invalid-precondition', 'invalid final outcome')
  }
  if (input.outcome === 'completed' && input.finalAnswer !== undefined) {
    if (typeof input.finalAnswer !== 'string') lifecycleFail('invalid-precondition', 'invalid final answer')
  }
  if (input.outcome === 'failed') {
    if (input.failure === undefined || input.failure.code.length === 0 || input.failure.message.length === 0 || typeof input.failure.retryable !== 'boolean') {
      lifecycleFail('invalid-precondition', 'failed finalization requires a failure')
    }
  }
  const localUnknown = localUnknownFinalizeCondition(input)
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  const digest = hashDecision({
    outcome: input.outcome,
    finalAnswer: input.finalAnswer ?? null,
    failure: input.failure ?? null,
    expectedCheckpointRevision: input.expectedCheckpointRevision,
    cancelRequested: input.cancelRequested ?? false,
    ...(localUnknown === undefined ? {} : { localUnknownFinalize: { v: 1, ...localUnknown } }),
  })
  const existing = storedReceipt(ctx, input.runId, 'run.finalize', input.commandId)
  if (existing !== undefined) {
    if (textOf(existing, 'digest') !== digest || textOf(existing, 'target_id') !== input.runId) {
      lifecycleFail('conflict', 'command id reused with different request')
    }
    if (!runIsTerminal(admitted)) lifecycleFail('storage-failure', 'finalize receipt without terminal')
    if (localUnknown !== undefined) {
      const result = parseContextObject(existing.result_json, 'invalid local unknown finalize receipt')
      const terminal = ctx.db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').get(input.runId)
      if (
        terminal === undefined ||
        terminal.outcome !== 'failed' ||
        terminal.answer_entry_id !== null ||
        result.outcome !== terminal.outcome ||
        result.answerEntryId !== terminal.answer_entry_id ||
        result.eventSeq !== terminal.event_seq ||
        result.checkpointRevision !== terminal.checkpoint_revision ||
        terminal.checkpoint_revision !== input.expectedCheckpointRevision + 1 ||
        terminal.event_seq !== localUnknown.expectedEventSequence + 1 ||
        terminal.committed_at !== existing.committed_at ||
        admitted.run.status !== 'failed' ||
        admitted.run.failure_code !== input.failure?.code ||
        admitted.run.failure_message !== input.failure?.message ||
        admitted.run.failure_retryable !== 0 ||
        admitted.run.answer !== null
      ) {
        lifecycleFail('storage-failure', 'local unknown finalize receipt terminal mismatch')
      }
      const checkpointRevision = numberOf(rowOf(terminal), 'checkpoint_revision')
      const eventSequence = numberOf(rowOf(terminal), 'event_seq')
      return {
        run: mapRunFact({ ...admitted, run: { ...admitted.run, checkpoint_revision: checkpointRevision } }, eventSequence),
        progress: { checkpointRevision, eventSequence },
        receipt: makeReceipt(textOf(existing, 'receipt_id'), input.commandId, { runId: input.runId }, digest, epochOf(existing.committed_at)),
        events: [],
      }
    }
    return {
      run: mapRunFact(admitted, numberOf(admitted.run, 'last_event_seq')),
      progress: {
        checkpointRevision: numberOf(admitted.run, 'checkpoint_revision'),
        eventSequence: numberOf(admitted.run, 'last_event_seq'),
      },
      receipt: makeReceipt(textOf(existing, 'receipt_id'), input.commandId, { runId: input.runId }, digest, epochOf(existing.committed_at)),
      events: [],
    }
  }
  if (runIsTerminal(admitted)) lifecycleFail('conflict', 'run already has a terminal fact')
  assertCheckpoint(admitted, input.expectedCheckpointRevision)
  if (input.expectedOwner !== undefined) assertOwnerMatches(admitted, input.expectedOwner)
  else if (admitted.owner !== null) lifecycleFail('invalid-precondition', 'expectedOwner is required while owner is set')
  const cancelRequestedAt = typeof admitted.run.cancel_requested_at === 'string' ? admitted.run.cancel_requested_at : null
  if (input.outcome !== 'cancelled' && cancelRequestedAt !== null) {
    lifecycleFail('invalid-precondition', 'cannot finalize a run after cancellation was requested')
  }
  if (input.outcome === 'cancelled' && cancelRequestedAt === null && input.cancelRequested !== true) {
    lifecycleFail('invalid-precondition', 'cancellation was not requested')
  }
  if (localUnknown !== undefined) assertLocalUnknownFinalize(ctx, admitted, input, localUnknown)
  else if (input.outcome === 'completed' || input.outcome === 'failed') {
    const unpairedUnknown = numberOf(
      ctx.db
        .prepare(
          `SELECT COUNT(*) AS count FROM runtime_lifecycle_calls c
           WHERE c.run_id = ? AND c.conclusion = 'unknown'
             AND NOT EXISTS (
               SELECT 1 FROM runtime_lifecycle_receipts r
               WHERE r.run_id = c.run_id AND r.kind = 'turn.commit' AND r.target_id = c.batch_id
             )`
        )
        .get(input.runId)!,
      'count'
    )
    if (unpairedUnknown > 0) lifecycleFail('invalid-precondition', 'cannot finalize with an unpaired unknown operation result')
  }
  const atIso = isoAt(input.now)
  const nextCheckpoint = input.expectedCheckpointRevision + 1
  if (input.outcome === 'cancelled') settleDispatchedUnknown(ctx, input.runId, admitted, atIso, input.now)
  if (localUnknown === undefined) {
    settleOrdinaryDispatchingUnknown(ctx, input.runId, admitted, atIso, input.now)
    settleUnexecutedCalls(ctx, input.runId, admitted, atIso, input.now)
  }
  let answerEntryId: string | null = null
  const events: CommittedEvent[] = []
  const failure = input.outcome === 'failed' ? input.failure! : null
  const updated = ctx.db
    .prepare(
      `UPDATE runtime_runs SET status = ?, answer = ?, failure_code = ?, failure_message = ?, failure_retryable = ?,
         cancel_requested_at = CASE WHEN ? = 'cancelled' THEN COALESCE(cancel_requested_at, ?) ELSE cancel_requested_at END,
         ended_at = ?, checkpoint_revision = ?, updated_at = ? WHERE id = ? AND checkpoint_revision = ?
         AND (? IS NULL OR last_event_seq = ?)`
    )
    .run(
      input.outcome,
      input.outcome === 'completed' && input.finalAnswer !== undefined ? input.finalAnswer : null,
      failure?.code ?? null,
      failure?.message ?? null,
      failure === null ? null : failure.retryable ? 1 : 0,
      input.outcome,
      atIso,
      atIso,
      nextCheckpoint,
      atIso,
      input.runId,
      input.expectedCheckpointRevision,
      localUnknown?.expectedEventSequence ?? null,
      localUnknown?.expectedEventSequence ?? null
    )
  if (localUnknown !== undefined && Number(updated.changes) !== 1) lifecycleFail('conflict', 'concurrent local unknown finalization')
  ctx.db
    .prepare(
      `UPDATE runtime_lifecycle_authorization_rounds
       SET status = 'closed', close_reason = 'run-ended', closed_at = ?,
           context_ref = NULL, context_valid_until = NULL, claimed_epoch = NULL
       WHERE run_id = ? AND status <> 'closed'`
    )
    .run(input.now, input.runId)
  if (input.outcome === 'completed' && input.finalAnswer !== undefined) {
    answerEntryId = `entry_${randomUUID()}`
    const seq = nextEntrySequence(ctx.db, admitted.conversationId)
    ctx.db
      .prepare(
        `INSERT INTO runtime_session_entries
          (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
         VALUES (?, ?, ?, ?, 'assistant_message', ?, ?, ?, '[]')`
      )
      .run(answerEntryId, admitted.conversationId, admitted.actorId, seq, atIso, input.runId, input.finalAnswer)
    events.push(
      appendEvent(ctx, input.runId, 'message.completed', atIso, {
        entryId: answerEntryId,
        messageId: answerEntryId,
        text: input.finalAnswer,
      })
    )
    events.push(appendEvent(ctx, input.runId, 'entry.appended', atIso, { entryId: answerEntryId, seq, kind: 'assistant_message' }))
  }
  const ownerUpdate = ctx.db
    .prepare(`UPDATE runtime_lifecycle_runs SET owner_instance = NULL WHERE run_id = ? AND (owner_instance IS NOT NULL)`)
    .run(input.runId)
  void ownerUpdate
  const finishedEvent = appendEvent(ctx, input.runId, 'run.finished', atIso, {
    status: input.outcome,
    ...(input.outcome === 'completed' && input.finalAnswer !== undefined ? { answer: input.finalAnswer } : {}),
    ...(failure !== null ? { failure: { code: failure.code, message: failure.message, retryable: failure.retryable } } : {}),
    ...(input.outcome === 'cancelled' ? { cancelRequestedAt: atIso } : {}),
  })
  events.push(finishedEvent)
  ctx.db
    .prepare(
      `INSERT INTO runtime_lifecycle_terminals
        (run_id, outcome, answer_entry_id, event_seq, checkpoint_revision, committed_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(input.runId, input.outcome, answerEntryId, finishedEvent.sequence, nextCheckpoint, input.now)
  insertStoredReceipt(ctx, {
    runId: input.runId,
    kind: 'run.finalize',
    commandId: input.commandId,
    targetId: input.runId,
    digest,
    result: { outcome: input.outcome, answerEntryId, eventSeq: finishedEvent.sequence, checkpointRevision: nextCheckpoint },
    committedAt: input.now,
  })
  const source = auditSource(admitted, input.audit)
  insertRunAudit(ctx, {
    runId: input.runId,
    kind: 'run.finalized',
    source: source.source,
    actorRef: source.actorRef,
    reason: input.outcome === 'completed' ? 'completed' : input.outcome === 'failed' ? 'failed' : 'user-cancelled',
    recordedAt: input.now,
  })
  const finalAdmitted: AdmittedRun = {
    ...admitted,
    owner: null,
    run: {
      ...admitted.run,
      status: input.outcome,
      answer: input.outcome === 'completed' ? (input.finalAnswer ?? null) : null,
      failure_code: failure?.code ?? null,
      failure_message: failure?.message ?? null,
      failure_retryable: failure === null ? null : failure.retryable ? 1 : 0,
      checkpoint_revision: nextCheckpoint,
    },
  }
  return {
    run: mapRunFact(finalAdmitted, finishedEvent.sequence),
    progress: { checkpointRevision: nextCheckpoint, eventSequence: finishedEvent.sequence },
    receipt: makeReceipt(
      textOf(
        ctx.db
          .prepare('SELECT receipt_id FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = ? AND command_id = ?')
          .get(input.runId, 'run.finalize', input.commandId) as DbRow,
        'receipt_id'
      ),
      input.commandId,
      { runId: input.runId },
      digest,
      input.now
    ),
    events,
  }
}

interface ContextRunInfo {
  readonly runId: string
  readonly actorId: string
  readonly admissionSequence: number
  readonly status: string
  readonly runtimeConversationId: string | null
}

function contextStorageFail(message: string): never {
  lifecycleFail('storage-failure', message)
}

function parseContextJson(value: unknown, message: string): unknown {
  if (typeof value !== 'string') contextStorageFail(message)
  try {
    return JSON.parse(value) as unknown
  } catch {
    contextStorageFail(message)
  }
}

function parseContextObject(value: unknown, message: string): Record<string, unknown> {
  const parsed = parseContextJson(value, message)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) contextStorageFail(message)
  return parsed as Record<string, unknown>
}

function contextNonEmptyText(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.length === 0) contextStorageFail(message)
  return value
}

function validateContextBoundedJson(value: unknown, state: { nodes: number }, depth: number): void {
  state.nodes += 1
  if (state.nodes > 4096 || depth > 32) contextStorageFail('invalid tool user-supplied inputs metadata')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) contextStorageFail('invalid tool user-supplied inputs metadata')
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      state.nodes += 1
      validateContextBoundedJson(item, state, depth + 1)
    }
    return
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      state.nodes += 1
      validateContextBoundedJson(value[key], state, depth + 1)
    }
    return
  }
  contextStorageFail('invalid tool user-supplied inputs metadata')
}

function validateContextToolUserSuppliedInputs(raw: string): string {
  const message = 'invalid tool user-supplied inputs metadata'
  if (Buffer.byteLength(raw, 'utf8') > 4096) contextStorageFail(message)
  if (hasDuplicateJsonKeys(raw)) contextStorageFail(message)
  const parsed = parseContextJson(raw, message)
  if (!isPlainRecord(parsed)) contextStorageFail(message)
  const keys = Object.keys(parsed)
  const normal = keys.length === 4 && keys[0] === 'via' && keys[1] === 'inputVersion' && keys[2] === 'fields' && keys[3] === 'truncated'
  const skeleton =
    keys.length === 7 &&
    keys[0] === 'via' &&
    keys[1] === 'inputVersion' &&
    keys[2] === 'fields' &&
    keys[3] === 'truncated' &&
    keys[4] === 'fieldsComplete' &&
    keys[5] === 'fieldPathsTruncated' &&
    keys[6] === 'omittedFieldCount'
  if (!normal && !skeleton) contextStorageFail(message)
  if (parsed.via !== 'lodestar_wait_form') contextStorageFail(message)
  if (typeof parsed.inputVersion !== 'number' || !Number.isSafeInteger(parsed.inputVersion) || parsed.inputVersion < 1) {
    contextStorageFail(message)
  }
  if (typeof parsed.truncated !== 'boolean') contextStorageFail(message)
  if (!Array.isArray(parsed.fields)) contextStorageFail(message)
  if (skeleton) {
    if (
      parsed.fields.length !== 0 ||
      parsed.truncated !== true ||
      parsed.fieldsComplete !== false ||
      parsed.fieldPathsTruncated !== true ||
      typeof parsed.omittedFieldCount !== 'number' ||
      !Number.isSafeInteger(parsed.omittedFieldCount) ||
      parsed.omittedFieldCount < 1 ||
      parsed.omittedFieldCount > 256
    ) {
      contextStorageFail(message)
    }
    return raw
  }
  if (parsed.fields.length < 1 || parsed.fields.length > 256) contextStorageFail(message)
  const seenPaths = new Set<string>()
  for (const field of parsed.fields) {
    if (!isPlainRecord(field)) contextStorageFail(message)
    const fieldKeys = Object.keys(field)
    const masked = fieldKeys.length === 3 && fieldKeys[0] === 'path' && fieldKeys[1] === 'masked' && fieldKeys[2] === 'value'
    const plain = fieldKeys.length === 2 && fieldKeys[0] === 'path' && fieldKeys[1] === 'value'
    if (!masked && !plain) contextStorageFail(message)
    if (typeof field.path !== 'string' || field.path.length === 0 || seenPaths.has(field.path)) contextStorageFail(message)
    seenPaths.add(field.path)
    if (masked) {
      if (field.masked !== true || field.value !== '***') contextStorageFail(message)
    } else {
      if (field.value === '***') contextStorageFail(message)
      validateContextBoundedJson(field.value, { nodes: 0 }, 0)
    }
  }
  return raw
}

function contextToolUserSuppliedInputs(row: DbRow): string | undefined {
  const raw = row.tool_user_supplied_inputs
  if (raw === null || raw === undefined) return undefined
  if (
    typeof raw !== 'string' ||
    textOf(row, 'kind') !== 'tool_result' ||
    maybeText(row, 'tool_code') === 'OPERATION_OUTCOME_UNKNOWN' ||
    !['succeeded', 'failed', 'rejected', 'expired', 'cancelled'].includes(textOf(row, 'tool_status'))
  ) {
    return undefined
  }
  try {
    return validateContextToolUserSuppliedInputs(raw)
  } catch {
    // Historical or malformed metadata is conservatively omitted; the formal business result stays intact.
    return undefined
  }
}

function loadContextConversationRuns(db: DatabaseSync, input: ModelContextBodyInput): ContextRunInfo[] {
  return db
    .prepare(
      `SELECT a.run_id, a.admission_sequence, r.actor_id, r.status,
              r.conversation_id AS runtime_conversation_id
       FROM runtime_governance_run_admissions a
       JOIN runtime_runs r ON r.id = a.run_id
       WHERE a.conversation_id = ? AND a.subject_id = ? AND a.domain_id = ?
       ORDER BY a.admission_sequence ASC, a.run_id ASC`
    )
    .all(input.conversationId, input.scope.subjectId, input.scope.domainId)
    .map((row) => {
      const record = rowOf(row)
      return {
        runId: textOf(record, 'run_id'),
        actorId: textOf(record, 'actor_id'),
        admissionSequence: numberOf(record, 'admission_sequence'),
        status: textOf(record, 'status'),
        runtimeConversationId: maybeText(record, 'runtime_conversation_id') ?? null,
      }
    })
}

function validateContextOriginalUserInput(db: DatabaseSync, run: ContextRunInfo, conversationId: string): string {
  const events = db
    .prepare("SELECT seq, type, payload FROM runtime_events WHERE run_id = ? AND type = 'entry.appended' ORDER BY seq ASC")
    .all(run.runId)
    .map(rowOf)
  let anchor: { readonly entryId: string; readonly seq: number } | undefined
  for (const event of events) {
    const payload = parseContextObject(event.payload, 'invalid entry.appended payload')
    if (payload.kind !== 'user_input') continue
    if (anchor !== undefined) contextStorageFail('duplicate user_input anchor')
    const entryId = payload.entryId
    const seq = payload.seq
    if (typeof entryId !== 'string' || entryId.length === 0 || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      contextStorageFail('invalid user_input anchor')
    }
    anchor = { entryId, seq }
  }
  if (anchor === undefined) contextStorageFail('missing user_input anchor')
  const entryRow = db.prepare('SELECT * FROM runtime_session_entries WHERE id = ?').get(anchor.entryId)
  if (entryRow === undefined) contextStorageFail('missing user_input entry')
  const entry = rowOf(entryRow)
  if (
    textOf(entry, 'kind') !== 'user_input' ||
    textOf(entry, 'run_id') !== run.runId ||
    textOf(entry, 'conversation_id') !== conversationId ||
    textOf(entry, 'actor_id') !== run.actorId ||
    numberOf(entry, 'seq') !== anchor.seq ||
    typeof entry.user_text !== 'string' ||
    entry.user_text.length === 0
  ) {
    contextStorageFail('invalid user_input binding')
  }
  return anchor.entryId
}

function validateContextFormalBatches(db: DatabaseSync, runs: readonly ContextRunInfo[], conversationId: string): ReadonlySet<string> {
  const formalAssistantIds = new Set<string>()
  for (const run of runs) {
    const receiptTargets = db
      .prepare("SELECT target_id FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'")
      .all(run.runId)
      .map((row) => textOf(rowOf(row), 'target_id'))
    if (receiptTargets.length === 0) continue
    const batches = db
      .prepare(
        `SELECT b.* FROM runtime_lifecycle_batches b
         WHERE b.run_id = ?
           AND EXISTS (
             SELECT 1 FROM runtime_lifecycle_receipts r
             WHERE r.run_id = b.run_id AND r.kind = 'turn.commit' AND r.target_id = b.batch_id
           )
         ORDER BY b.ordinal ASC, b.batch_id ASC`
      )
      .all(run.runId)
      .map(rowOf)
    const batchIds = new Set(batches.map((batch) => textOf(batch, 'batch_id')))
    for (const targetId of receiptTargets) {
      if (!batchIds.has(targetId)) contextStorageFail('formal batch missing')
    }
    for (const batch of batches) {
      const batchId = textOf(batch, 'batch_id')
      const assistantEntryId = contextNonEmptyText(batch.assistant_entry_id, 'invalid formal assistant entry')
      const assistantText = textOf(batch, 'assistant_text')
      const callCount = numberOf(batch, 'call_count')
      const assistantRow = db.prepare('SELECT * FROM runtime_session_entries WHERE id = ?').get(assistantEntryId)
      if (assistantRow === undefined) contextStorageFail('formal assistant missing')
      const assistant = rowOf(assistantRow)
      if (
        textOf(assistant, 'kind') !== 'assistant_message' ||
        textOf(assistant, 'run_id') !== run.runId ||
        textOf(assistant, 'conversation_id') !== conversationId ||
        textOf(assistant, 'actor_id') !== run.actorId ||
        assistant.assistant_text !== assistantText ||
        typeof assistant.assistant_tool_calls !== 'string'
      ) {
        contextStorageFail('formal assistant binding mismatch')
      }
      const callRows = db
        .prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? AND batch_id = ? ORDER BY ordinal ASC')
        .all(run.runId, batchId)
        .map(rowOf)
      if (callRows.length !== callCount || callRows.length < 1) contextStorageFail('formal batch call count mismatch')
      const assistantCalls = parseContextJson(assistant.assistant_tool_calls, 'invalid assistant tool calls')
      if (!Array.isArray(assistantCalls) || assistantCalls.length !== callRows.length) {
        contextStorageFail('assistant tool call count mismatch')
      }
      const assistantSeq = numberOf(assistant, 'seq')
      let previousResultSeq = assistantSeq
      for (let index = 0; index < callRows.length; index += 1) {
        const call = callRows[index]!
        if (numberOf(call, 'ordinal') !== index + 1) contextStorageFail('formal call ordinal mismatch')
        const toolCallId = contextNonEmptyText(call.tool_call_id, 'invalid formal tool call id')
        const operationId = contextNonEmptyText(call.operation_id, 'invalid formal operation id')
        if (typeof call.conclusion !== 'string' || call.conclusion.length === 0 || typeof call.result_ref !== 'string' || call.result_ref.length === 0) {
          contextStorageFail('formal call result binding missing')
        }
        const assistantCall = assistantCalls[index]
        if (typeof assistantCall !== 'object' || assistantCall === null || Array.isArray(assistantCall)) {
          contextStorageFail('invalid assistant tool call')
        }
        const assistantCallRecord = assistantCall as Record<string, unknown>
        if (assistantCallRecord.toolCallId !== toolCallId || assistantCallRecord.operationId !== operationId) {
          contextStorageFail('assistant tool call mismatch')
        }
        const operationRow = db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(operationId)
        if (operationRow === undefined) contextStorageFail('formal operation missing')
        const operation = rowOf(operationRow)
        if (textOf(operation, 'run_id') !== run.runId || textOf(operation, 'actor_id') !== run.actorId || textOf(operation, 'tool_call_id') !== toolCallId) {
          contextStorageFail('formal operation binding mismatch')
        }
        const resultRows = db
          .prepare("SELECT * FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' AND tool_operation_id = ? ORDER BY seq ASC, id ASC")
          .all(run.runId, operationId)
          .map(rowOf)
        if (resultRows.length !== 1) contextStorageFail('formal result cardinality mismatch')
        const result = resultRows[0]!
        if (
          textOf(result, 'kind') !== 'tool_result' ||
          textOf(result, 'conversation_id') !== conversationId ||
          textOf(result, 'actor_id') !== run.actorId ||
          textOf(result, 'tool_operation_id') !== operationId
        ) {
          contextStorageFail('formal result binding mismatch')
        }
        const resultSeq = numberOf(result, 'seq')
        if (resultSeq <= previousResultSeq) contextStorageFail('formal result sequence order mismatch')
        previousResultSeq = resultSeq
      }
      formalAssistantIds.add(assistantEntryId)
    }
  }
  return formalAssistantIds
}

function validateContextTerminals(db: DatabaseSync, runs: readonly ContextRunInfo[], conversationId: string, formalAssistantIds: ReadonlySet<string>): void {
  for (const run of runs) {
    const terminalRow = db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').get(run.runId)
    if (terminalRow === undefined) {
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
        contextStorageFail('missing terminal fact')
      }
      continue
    }
    const terminal = rowOf(terminalRow)
    const outcome = textOf(terminal, 'outcome')
    if (run.status !== outcome) contextStorageFail('terminal status mismatch')
    const eventRow = db.prepare('SELECT type, payload FROM runtime_events WHERE run_id = ? AND seq = ?').get(run.runId, numberOf(terminal, 'event_seq'))
    if (eventRow === undefined) contextStorageFail('missing run.finished event')
    const event = rowOf(eventRow)
    if (textOf(event, 'type') !== 'run.finished') contextStorageFail('terminal event mismatch')
    const payload = parseContextObject(event.payload, 'invalid run.finished payload')
    if (payload.status !== outcome) contextStorageFail('run.finished status mismatch')
    const answerEntryId = terminal.answer_entry_id
    if (answerEntryId === null || answerEntryId === undefined) {
      if (payload.answer !== undefined && payload.answer !== null) contextStorageFail('terminal answer conflict')
      continue
    }
    if (typeof answerEntryId !== 'string' || answerEntryId.length === 0) contextStorageFail('invalid terminal answer reference')
    if (formalAssistantIds.has(answerEntryId)) contextStorageFail('terminal answer is formal assistant')
    const answerRow = db.prepare('SELECT * FROM runtime_session_entries WHERE id = ?').get(answerEntryId)
    if (answerRow === undefined) contextStorageFail('terminal answer missing')
    const answer = rowOf(answerRow)
    if (
      textOf(answer, 'kind') !== 'assistant_message' ||
      textOf(answer, 'run_id') !== run.runId ||
      textOf(answer, 'conversation_id') !== conversationId ||
      textOf(answer, 'actor_id') !== run.actorId
    ) {
      contextStorageFail('terminal answer binding mismatch')
    }
    const answerCalls = parseContextJson(answer.assistant_tool_calls, 'invalid terminal answer calls')
    if (!Array.isArray(answerCalls) || answerCalls.length !== 0) contextStorageFail('terminal answer has tool calls')
    if (typeof answer.assistant_text !== 'string') contextStorageFail('invalid terminal answer text')
    if (typeof payload.answer !== 'string' || payload.answer !== answer.assistant_text) {
      contextStorageFail('terminal answer conflict')
    }
    const messageEvents = db
      .prepare("SELECT payload FROM runtime_events WHERE run_id = ? AND type = 'message.completed' ORDER BY seq ASC")
      .all(run.runId)
      .map(rowOf)
    let matchedMessage = false
    for (const messageEvent of messageEvents) {
      const messagePayload = parseContextObject(messageEvent.payload, 'invalid message.completed payload')
      if (messagePayload.entryId === answerEntryId) {
        if (messagePayload.messageId !== answerEntryId || messagePayload.text !== answer.assistant_text) {
          contextStorageFail('terminal answer message mismatch')
        }
        matchedMessage = true
      }
    }
    if (!matchedMessage) contextStorageFail('terminal answer message missing')
    const appendedEvents = db
      .prepare("SELECT payload FROM runtime_events WHERE run_id = ? AND type = 'entry.appended' ORDER BY seq ASC")
      .all(run.runId)
      .map(rowOf)
    let matchedAppended = false
    for (const appendedEvent of appendedEvents) {
      const appendedPayload = parseContextObject(appendedEvent.payload, 'invalid entry.appended payload')
      if (appendedPayload.entryId === answerEntryId) {
        if (appendedPayload.kind !== 'assistant_message' || appendedPayload.seq !== numberOf(answer, 'seq')) {
          contextStorageFail('terminal answer append mismatch')
        }
        matchedAppended = true
      }
    }
    if (!matchedAppended) contextStorageFail('terminal answer append missing')
  }
}

function validateContextPrefixState(db: DatabaseSync, runs: readonly ContextRunInfo[], conversationId: string): ReadonlySet<string> {
  for (const run of runs) {
    if (run.runtimeConversationId !== null && run.runtimeConversationId !== conversationId) {
      contextStorageFail('run conversation mismatch')
    }
  }
  const userInputIds = new Set<string>()
  for (const run of runs) {
    userInputIds.add(validateContextOriginalUserInput(db, run, conversationId))
  }
  const formalAssistantIds = validateContextFormalBatches(db, runs, conversationId)
  validateContextTerminals(db, runs, conversationId, formalAssistantIds)
  return userInputIds
}

const MANAGED_CONTEXT_PROPERTY = '__lodestarManagedContextV1'
type ManagedSourceOutcome = 'unknown' | 'verified-succeeded' | 'verified-failed' | 'unattributed-succeeded' | 'unattributed-failed'

interface ManagedSourcePair {
  readonly sourceRunId: string
  readonly sourceTerminal: boolean
  readonly batchId: string
  readonly assistantEntryId: string
  readonly resultEntryId: string
  readonly ordinal: number
  readonly toolCallId: string
  readonly operationId: string
  readonly dispatchId: string | null
  readonly outcomeAuditId: string | null
  readonly outcome: ManagedSourceOutcome
}

interface ManagedSourceDescriptor {
  readonly v: 1
  readonly kind: 'source'
  readonly scope: { readonly subjectId: string; readonly domainId: string }
  readonly requestRunId: string
  readonly conversationId: string
  readonly owner: { readonly instanceId: string; readonly epoch: number }
  readonly position: { readonly checkpointRevision: number; readonly eventSequence: number }
  readonly throughSequence: number
  readonly pairs: readonly ManagedSourcePair[]
}

function redactContextText(value: string): string {
  return value
    .replace(/(sk-[A-Za-z0-9_-]{4,}|Bearer\s+[A-Za-z0-9._-]{4,})/gi, '[redacted]')
    .replace(/(SECRET[:_-][A-Za-z0-9_{}:.-]+|CRED[:_-][A-Za-z0-9_{}:.-]+)/g, '[redacted]')
}

function redactContextStructured(value: unknown): unknown {
  if (typeof value === 'string') return redactContextText(value)
  if (Array.isArray(value)) return value.map(redactContextStructured)
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value)) {
      if (key.startsWith('_') || /password|secret|token|authorization|cookie|credential|apikey/i.test(key)) continue
      out[key] = redactContextStructured(nested)
    }
    return out
  }
  return value
}

function redactContextJson(value: string): string {
  try {
    return JSON.stringify(redactContextStructured(JSON.parse(value)))
  } catch {
    return redactContextText(value)
  }
}

function freezeManagedValue(value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  if (Array.isArray(value)) {
    for (const item of value) freezeManagedValue(item)
    Object.freeze(value)
    return
  }
  for (const nested of Object.values(value as Record<string, unknown>)) freezeManagedValue(nested)
  Object.freeze(value)
}

interface ManagedAuditSemantics {
  readonly outbound: 0 | 1
  readonly ok: 0 | 1
  readonly code: string | null
  readonly reason: string | null
}

const MANAGED_AUDIT_ORDINARY_UNKNOWN: ManagedAuditSemantics = { outbound: 1, ok: 0, code: null, reason: 'recovery_unconfirmed' }
const MANAGED_AUDIT_UNKNOWN: ManagedAuditSemantics = { outbound: 1, ok: 0, code: 'OPERATION_OUTCOME_UNKNOWN', reason: 'recovery_unconfirmed' }
const MANAGED_AUDIT_SUCCEEDED: ManagedAuditSemantics = { outbound: 1, ok: 1, code: null, reason: null }
const MANAGED_AUDIT_FAILED: ManagedAuditSemantics = { outbound: 1, ok: 0, code: 'OPERATION_FAILED', reason: 'operation failed' }

const MANAGED_OUTCOME_UNKNOWN_WRITE = { outbound: 1, retryable: 0, code: null, reason: 'recovery_unconfirmed' } as const
const MANAGED_OUTCOME_UNKNOWN_RECORDED = { outbound: 1, retryable: 0, code: 'OPERATION_OUTCOME_UNKNOWN', reason: 'recovery_unconfirmed' } as const
const MANAGED_OUTCOME_SUCCEEDED = { outbound: 1, retryable: null, code: null, reason: null } as const
const MANAGED_OUTCOME_FAILED = { outbound: 1, retryable: 0, code: 'OPERATION_FAILED', reason: 'operation failed' } as const

function managedOutcomeBinding(
  operation: DbRow,
  expected: { readonly outbound: number; readonly retryable: number | null; readonly code: string | null; readonly reason: string | null }
): void {
  const retryable = operation.outcome_retryable === null || operation.outcome_retryable === undefined ? null : numberOf(operation, 'outcome_retryable')
  if (
    numberOf(operation, 'outcome_outbound') !== expected.outbound ||
    retryable !== expected.retryable ||
    (maybeText(operation, 'outcome_code') ?? null) !== expected.code ||
    (maybeText(operation, 'outcome_reason') ?? null) !== expected.reason
  ) {
    contextStorageFail('managed operation outcome semantics mismatch')
  }
}

function managedAuditBinding(
  db: DatabaseSync,
  auditId: string | null,
  expected: { readonly runId: string; readonly operationId: string; readonly inputVersion: number; readonly actorId: string },
  semantics: ManagedAuditSemantics,
  expectedOutput: { readonly text: string; readonly isError: boolean }
): DbRow {
  if (auditId === null) contextStorageFail('managed source audit missing')
  const raw = db.prepare('SELECT * FROM runtime_audit_log WHERE id = ?').get(auditId)
  if (raw === undefined) contextStorageFail('managed source audit missing')
  const row = rowOf(raw)
  if (
    textOf(row, 'run_id') !== expected.runId ||
    textOf(row, 'operation_id') !== expected.operationId ||
    numberOf(row, 'input_version') !== expected.inputVersion ||
    textOf(row, 'actor_id') !== expected.actorId
  ) {
    contextStorageFail('managed source audit attribution mismatch')
  }
  if (
    numberOf(row, 'outbound') !== semantics.outbound ||
    numberOf(row, 'ok') !== semantics.ok ||
    (maybeText(row, 'code') ?? null) !== semantics.code ||
    (maybeText(row, 'reason') ?? null) !== semantics.reason
  ) {
    contextStorageFail('managed source audit semantics mismatch')
  }
  const output = parseContextObject(row.output_json, 'managed source audit output malformed')
  if (output.text !== expectedOutput.text || output.isError !== expectedOutput.isError || output.truncated !== false) {
    contextStorageFail('managed source audit output mismatch')
  }
  return row
}

function operationUpdatedEvents(db: DatabaseSync, runId: string): Array<Record<string, unknown>> {
  const rows = db.prepare("SELECT payload FROM runtime_events WHERE run_id = ? AND type = 'operation.updated' ORDER BY seq ASC").all(runId).map(rowOf)
  const parsed: Array<Record<string, unknown>> = []
  for (const row of rows) parsed.push(parseContextObject(row.payload, 'operation.updated payload malformed'))
  return parsed
}

function validateDispatchEvidence(db: DatabaseSync, runId: string, operation: DbRow, dispatch: DbRow): void {
  const operationId = textOf(operation, 'id')
  const consumedAt = numberOf(dispatch, 'consumed_at')
  const auditRows = db
    .prepare("SELECT * FROM runtime_audit_log WHERE run_id = ? AND operation_id = ? AND reason = 'dispatch' ORDER BY id ASC")
    .all(runId, operationId)
    .map(rowOf)
  if (auditRows.length !== 1) contextStorageFail('managed dispatch audit cardinality mismatch')
  const audit = auditRows[0]!
  if (
    textOf(audit, 'reason') !== 'dispatch' ||
    (maybeText(audit, 'code') ?? null) !== null ||
    textOf(audit, 'actor_id') !== textOf(operation, 'actor_id') ||
    numberOf(audit, 'input_version') !== numberOf(dispatch, 'input_revision') ||
    numberOf(audit, 'outbound') !== 1 ||
    numberOf(audit, 'ok') !== 1 ||
    textOf(audit, 'input_hash') !== textOf(dispatch, 'request_digest') ||
    maybeText(audit, 'args_digest') !== maybeText(operation, 'args_digest') ||
    audit.output_json !== null ||
    epochOf(audit.at) !== consumedAt
  ) {
    contextStorageFail('managed dispatch audit mismatch')
  }
  const eventRows = db
    .prepare("SELECT seq, at, payload FROM runtime_events WHERE run_id = ? AND type = 'operation.updated' ORDER BY seq ASC")
    .all(runId)
    .map(rowOf)
  const dispatching = eventRows.filter((row) => {
    const payload = parseContextObject(row.payload, 'managed dispatch event payload malformed')
    const op = payload.operation
    return isPlainRecord(op) && op.id === operationId && op.runId === runId && op.status === 'dispatching'
  })
  if (dispatching.length !== 1) contextStorageFail('managed dispatch operation update missing')
  if (epochOf(dispatching[0]!.at) !== consumedAt) contextStorageFail('managed dispatch operation update time mismatch')
}

function validateDispatchAttribution(facts: DbRow, operation: DbRow): void {
  const dispatchId = maybeText(facts, 'dispatch_id')
  if (dispatchId === undefined) return
  const approvalWaitId = maybeText(facts, 'approval_wait_id')
  const dispatchApprovalWaitId = maybeText(facts, 'dispatch_approval_wait_id')
  if (approvalWaitId === undefined || dispatchApprovalWaitId === undefined || approvalWaitId !== dispatchApprovalWaitId) {
    contextStorageFail('managed approval attribution mismatch')
  }
  const dispatchRunId = textOf(facts, 'dispatch_run_id')
  const dispatchOperationId = textOf(facts, 'dispatch_operation_id')
  if (dispatchRunId !== textOf(facts, 'run_id') || dispatchOperationId !== textOf(operation, 'id')) {
    contextStorageFail('managed dispatch attribution mismatch')
  }
  const approvalRunId = maybeText(facts, 'approval_run_id')
  const approvalOperationId = maybeText(facts, 'approval_operation_id')
  const expectedWaitId = maybeText(facts, 'approval_wait_id')
  if (expectedWaitId === undefined || approvalWaitId !== expectedWaitId || approvalRunId !== dispatchRunId || approvalOperationId !== dispatchOperationId) {
    contextStorageFail('managed approval attribution mismatch')
  }
  const inputVersion = numberOf(operation, 'input_version')
  if (
    numberOf(facts, 'approval_input_revision') !== inputVersion ||
    numberOf(facts, 'dispatch_input_revision') !== inputVersion ||
    numberOf(facts, 'rule_input_revision') !== inputVersion
  ) {
    contextStorageFail('managed revision attribution mismatch')
  }
  const capabilityRevision = textOf(facts, 'dispatch_capability_revision')
  const bindingRevision = textOf(facts, 'dispatch_binding_revision')
  if (
    textOf(facts, 'approval_capability_revision') !== capabilityRevision ||
    textOf(facts, 'rule_capability_revision') !== capabilityRevision ||
    textOf(facts, 'approval_binding_revision') !== bindingRevision ||
    textOf(facts, 'rule_binding_revision') !== bindingRevision ||
    textOf(facts, 'rule_input_digest') !== textOf(facts, 'dispatch_request_digest') ||
    textOf(facts, 'approval_input_digest') !== textOf(facts, 'dispatch_request_digest') ||
    textOf(facts, 'approval_wait_id') !== maybeText(facts, 'dispatch_approval_wait_id')
  ) {
    contextStorageFail('managed approval rule binding mismatch')
  }
  const ruleKind = textOf(facts, 'rule_kind')
  const maxAttempts = numberOf(facts, 'max_attempts')
  if (maxAttempts === 0) {
    if (
      ruleKind !== 'operation-result' ||
      maybeText(facts, 'dispatch_read_capability_ref') !== undefined ||
      maybeText(facts, 'dispatch_verification_revision') !== undefined ||
      maybeText(facts, 'bound_read_target') !== undefined ||
      facts.verification_deadline !== null
    ) {
      contextStorageFail('managed operation-result rule mismatch')
    }
  } else {
    if (
      ruleKind !== 'bound-read' ||
      maybeText(facts, 'dispatch_read_capability_ref') !== textOf(facts, 'rule_read_capability_ref') ||
      maybeText(facts, 'dispatch_verification_revision') !== bindingRevision ||
      maybeText(facts, 'bound_read_target') !== maybeText(facts, 'approval_target') ||
      facts.verification_deadline === null
    ) {
      contextStorageFail('managed bound-read rule mismatch')
    }
  }
}

function classifyAssistedPair(
  ctx: LifecycleTxContext,
  input: ModelContextBodyInput,
  admitted: AdmittedRun,
  rawRow: DbRow,
  resultEntryId: string,
  events: readonly Record<string, unknown>[]
): ManagedSourcePair {
  const sourceRunId = maybeText(rawRow, 'run_id')
  const operationId = maybeText(rawRow, 'tool_operation_id')
  if (sourceRunId === undefined || operationId === undefined) contextStorageFail('managed L28 tuple missing')
  if (rawRow.tool_chart !== null || rawRow.tool_user_supplied_inputs !== null) contextStorageFail('managed L28 hidden columns present')
  const factRows = ctx.db
    .prepare(
      `SELECT b.run_id, b.batch_id, b.ordinal AS batch_ordinal, b.assistant_entry_id,
              c.ordinal AS call_ordinal, c.tool_call_id, c.operation_id, c.capability_ref AS call_capability_ref,
              c.capability_revision AS call_capability_revision, c.binding_revision AS call_binding_revision,
              c.conclusion AS call_conclusion, c.result_ref AS call_result_ref,
              o.id AS operation_row_id, o.run_id AS operation_run_id, o.actor_id AS operation_actor_id,
              o.tool_call_id AS operation_tool_call_id, o.tool_name AS operation_tool_name,
              o.tool_kind AS operation_tool_kind, o.input_version AS operation_input_version,
              o.status AS operation_status, o.args_digest AS operation_args_digest,
              o.outcome_kind AS operation_outcome_kind, o.outcome_outbound AS operation_outcome_outbound,
              o.outcome_retryable AS operation_outcome_retryable, o.outcome_audit_id AS operation_outcome_audit_id,
              d.dispatch_id, d.run_id AS dispatch_run_id, d.operation_id AS dispatch_operation_id,
              d.approval_wait_id AS dispatch_approval_wait_id, d.input_revision AS dispatch_input_revision,
              d.capability_revision AS dispatch_capability_revision, d.binding_revision AS dispatch_binding_revision,
              d.max_attempts, d.read_capability_ref AS dispatch_read_capability_ref,
              d.verification_revision AS dispatch_verification_revision, d.bound_read_target, d.verification_deadline,
              d.consumed_at, d.request_digest AS dispatch_request_digest,
              d.permission_valid_until AS dispatch_permission_valid_until,
              a.wait_id AS approval_wait_id, a.run_id AS approval_run_id, a.operation_id AS approval_operation_id,
              a.input_revision AS approval_input_revision, a.target AS approval_target,
              a.input_digest AS approval_input_digest, a.capability_revision AS approval_capability_revision,
              a.binding_revision AS approval_binding_revision,
              er.input_revision AS rule_input_revision, er.rule_kind,
              er.read_capability_ref AS rule_read_capability_ref, er.capability_ref AS rule_capability_ref,
              er.capability_revision AS rule_capability_revision, er.binding_revision AS rule_binding_revision,
              er.input_digest AS rule_input_digest,
              (SELECT COUNT(*) FROM runtime_lifecycle_receipts r
                WHERE r.run_id = b.run_id AND r.kind = 'turn.commit' AND r.target_id = b.batch_id) AS turn_commit_count,
              (SELECT COUNT(*) FROM runtime_session_entries e
                WHERE e.run_id = b.run_id AND e.id = b.assistant_entry_id AND e.kind = 'assistant_message') AS assistant_count,
              (SELECT COUNT(*) FROM runtime_session_entries e
                WHERE e.run_id = c.run_id AND e.tool_operation_id = c.operation_id AND e.kind = 'tool_result') AS result_count
       FROM runtime_lifecycle_calls c
       JOIN runtime_lifecycle_batches b ON b.run_id = c.run_id AND b.batch_id = c.batch_id
       JOIN runtime_operations o ON o.id = c.operation_id
       LEFT JOIN runtime_lifecycle_dispatches d ON d.run_id = c.run_id AND d.operation_id = c.operation_id
       LEFT JOIN runtime_lifecycle_approvals a ON a.wait_id = d.approval_wait_id
       LEFT JOIN runtime_lifecycle_evidence_rules er
         ON er.run_id = c.run_id AND er.operation_id = c.operation_id AND er.input_revision = o.input_version
       WHERE c.run_id = ? AND c.operation_id = ?`
    )
    .all(sourceRunId, operationId)
    .map(rowOf)
  if (factRows.length !== 1) contextStorageFail('managed L28 pair cardinality mismatch')
  const facts = factRows[0]!
  if (
    numberOf(facts, 'turn_commit_count') !== 1 ||
    numberOf(facts, 'assistant_count') !== 1 ||
    numberOf(facts, 'result_count') !== 1 ||
    numberOf(facts, 'batch_ordinal') < 1 ||
    numberOf(facts, 'call_ordinal') < 1
  ) {
    contextStorageFail('managed L28 turn/pair cardinality mismatch')
  }
  if (
    textOf(facts, 'run_id') !== sourceRunId ||
    textOf(facts, 'operation_id') !== operationId ||
    textOf(facts, 'operation_run_id') !== sourceRunId ||
    textOf(facts, 'operation_actor_id') !== admitted.actorId ||
    textOf(facts, 'operation_tool_call_id') !== textOf(facts, 'tool_call_id')
  ) {
    contextStorageFail('managed L28 operation attribution mismatch')
  }
  const assistantRowRaw = ctx.db.prepare('SELECT * FROM runtime_session_entries WHERE id = ?').get(textOf(facts, 'assistant_entry_id'))
  if (assistantRowRaw === undefined) contextStorageFail('managed L28 assistant missing')
  const assistantRow = rowOf(assistantRowRaw)
  if (
    textOf(assistantRow, 'kind') !== 'assistant_message' ||
    textOf(assistantRow, 'run_id') !== sourceRunId ||
    textOf(assistantRow, 'conversation_id') !== input.conversationId ||
    textOf(assistantRow, 'actor_id') !== admitted.actorId
  ) {
    contextStorageFail('managed L28 assistant binding mismatch')
  }
  const assistantCallsText = contextNonEmptyText(assistantRow.assistant_tool_calls, 'managed L28 assistant calls malformed')
  const assistantCallsRaw = parseContextJson(assistantCallsText, 'managed L28 assistant calls malformed')
  if (!Array.isArray(assistantCallsRaw)) contextStorageFail('managed L28 assistant calls malformed')
  const callOrdinal = numberOf(facts, 'call_ordinal')
  if (callOrdinal > assistantCallsRaw.length) contextStorageFail('managed L28 call ordinal mismatch')
  const assistantCall = assistantCallsRaw[callOrdinal - 1]
  if (!isPlainRecord(assistantCall)) contextStorageFail('managed L28 assistant call malformed')
  const toolCallId = textOf(facts, 'tool_call_id')
  if (
    assistantCall.toolCallId !== toolCallId ||
    assistantCall.operationId !== operationId ||
    assistantCall.toolName !== textOf(facts, 'operation_tool_name') ||
    assistantCall.toolKind !== textOf(facts, 'operation_tool_kind')
  ) {
    contextStorageFail('managed L28 redacted pair alignment mismatch')
  }
  const redactedAssistantCalls = parseContextJson(redactContextJson(assistantCallsText), 'managed L28 redacted calls malformed')
  if (!Array.isArray(redactedAssistantCalls) || redactedAssistantCalls.length !== assistantCallsRaw.length) {
    contextStorageFail('managed L28 redacted pair shape mismatch')
  }
  const redactedCall = redactedAssistantCalls[callOrdinal - 1]
  if (
    !isPlainRecord(redactedCall) ||
    redactedCall.toolCallId !== toolCallId ||
    redactedCall.operationId !== operationId ||
    redactedCall.toolName !== assistantCall.toolName ||
    redactedCall.toolKind !== assistantCall.toolKind
  ) {
    contextStorageFail('managed L28 redacted pair alignment mismatch')
  }
  const operationRaw = ctx.db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(operationId)
  if (operationRaw === undefined) contextStorageFail('managed L28 operation missing')
  const operation = rowOf(operationRaw)
  const sourceRunRaw = ctx.db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(sourceRunId)
  if (sourceRunRaw === undefined) contextStorageFail('managed L28 source run missing')
  const sourceRowStatus = textOf(rowOf(sourceRunRaw), 'status')
  const sourceTerminal = sourceRowStatus === 'completed' || sourceRowStatus === 'failed' || sourceRowStatus === 'cancelled'
  const dispatchId = maybeText(facts, 'dispatch_id') ?? null
  const outcomeAuditId = maybeText(operation, 'outcome_audit_id') ?? null
  if (dispatchId === null) {
    const approvals = ctx.db
      .prepare('SELECT wait_id FROM runtime_lifecycle_approvals WHERE run_id = ? AND operation_id = ? ORDER BY wait_id ASC')
      .all(sourceRunId, operationId)
    if (approvals.length !== 0) contextStorageFail('managed ordinary approval conflict')
    const dispatchAudits = ctx.db
      .prepare("SELECT id FROM runtime_audit_log WHERE run_id = ? AND operation_id = ? AND reason = 'dispatch' ORDER BY id ASC")
      .all(sourceRunId, operationId)
    if (dispatchAudits.length !== 0) contextStorageFail('managed ordinary dispatch audit conflict')
    const dispatchingEvents = events.filter((payload) => {
      const op = payload.operation
      return isPlainRecord(op) && op.id === operationId && op.runId === sourceRunId && op.status === 'dispatching'
    })
    if (dispatchingEvents.length !== 0) contextStorageFail('managed ordinary consume event conflict')
    if (
      textOf(facts, 'call_conclusion') !== 'unknown' ||
      textOf(operation, 'outcome_kind') !== 'unknown' ||
      textOf(operation, 'status') !== 'unknown' ||
      outcomeAuditId === null ||
      textOf(facts, 'call_result_ref') !== outcomeAuditId
    ) {
      contextStorageFail('managed ordinary unknown attribution mismatch')
    }
    managedOutcomeBinding(operation, MANAGED_OUTCOME_UNKNOWN_WRITE)
    managedAuditBinding(
      ctx.db,
      outcomeAuditId,
      {
        runId: sourceRunId,
        operationId,
        inputVersion: numberOf(operation, 'input_version'),
        actorId: admitted.actorId,
      },
      MANAGED_AUDIT_ORDINARY_UNKNOWN,
      { text: '操作结果不明。', isError: true }
    )
    return {
      sourceRunId,
      sourceTerminal,
      batchId: textOf(facts, 'batch_id'),
      assistantEntryId: textOf(facts, 'assistant_entry_id'),
      resultEntryId,
      ordinal: callOrdinal,
      toolCallId,
      operationId,
      dispatchId: null,
      outcomeAuditId,
      outcome: 'unknown',
    }
  }
  if (textOf(facts, 'rule_kind') === undefined || facts.rule_kind === null) contextStorageFail('managed evidence rule missing')
  validateDispatchAttribution(facts, operation)
  const dispatchRaw = ctx.db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get(dispatchId)
  if (dispatchRaw === undefined) contextStorageFail('managed dispatch missing')
  const dispatch = rowOf(dispatchRaw)
  validateDispatchEvidence(ctx.db, sourceRunId, operation, dispatch)
  const maxAttempts = numberOf(dispatch, 'max_attempts')
  let outcome: ManagedSourceOutcome
  if (maxAttempts === 0) {
    const verificationCount = dbCount(ctx.db, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications WHERE dispatch_id = ?', dispatchId)
    if (verificationCount !== 0) contextStorageFail('managed operation-result verification conflict')
    const operationKind = maybeText(operation, 'outcome_kind')
    if (operationKind === 'succeeded' || operationKind === 'failed') {
      if (
        textOf(operation, 'status') !== operationKind ||
        textOf(facts, 'call_conclusion') !== operationKind ||
        outcomeAuditId === null ||
        textOf(facts, 'call_result_ref') !== outcomeAuditId
      ) {
        contextStorageFail('managed unattributed call attribution mismatch')
      }
      managedOutcomeBinding(operation, operationKind === 'succeeded' ? MANAGED_OUTCOME_SUCCEEDED : MANAGED_OUTCOME_FAILED)
      managedAuditBinding(
        ctx.db,
        outcomeAuditId,
        { runId: sourceRunId, operationId, inputVersion: numberOf(operation, 'input_version'), actorId: admitted.actorId },
        operationKind === 'succeeded' ? MANAGED_AUDIT_SUCCEEDED : MANAGED_AUDIT_FAILED,
        { text: operationKind === 'succeeded' ? '操作完成。' : '操作失败。', isError: operationKind !== 'succeeded' }
      )
      const lateEvents = events.filter((payload) => {
        const op = payload.operation
        const outcomePayload = isPlainRecord(op) && isPlainRecord(op.outcome) ? op.outcome : undefined
        return isPlainRecord(op) && op.id === operationId && op.runId === sourceRunId && outcomePayload?.kind === operationKind
      })
      if (lateEvents.length !== 1) contextStorageFail('managed unattributed operation update missing')
      outcome = operationKind === 'succeeded' ? 'unattributed-succeeded' : 'unattributed-failed'
    } else if (operationKind === 'unknown') {
      if (
        textOf(operation, 'status') !== 'unknown' ||
        textOf(facts, 'call_conclusion') !== 'unknown' ||
        outcomeAuditId === null ||
        textOf(facts, 'call_result_ref') !== outcomeAuditId
      ) {
        contextStorageFail('managed operation-result unknown call attribution mismatch')
      }
      managedOutcomeBinding(operation, MANAGED_OUTCOME_UNKNOWN_WRITE)
      managedAuditBinding(
        ctx.db,
        outcomeAuditId,
        { runId: sourceRunId, operationId, inputVersion: numberOf(operation, 'input_version'), actorId: admitted.actorId },
        MANAGED_AUDIT_UNKNOWN,
        { text: '操作结果不明。', isError: true }
      )
      outcome = 'unknown'
    } else {
      contextStorageFail('managed operation-result outcome conflict')
    }
  } else {
    const runScopeRow = ctx.db.prepare('SELECT subject_id, domain_id FROM runtime_governance_run_admissions WHERE run_id = ?').get(sourceRunId)
    if (runScopeRow === undefined) contextStorageFail('managed source run scope missing')
    const runScope = rowOf(runScopeRow)
    const runTrustedScope: TrustedScope = { subjectId: textOf(runScope, 'subject_id'), domainId: textOf(runScope, 'domain_id') }
    const verificationRows = ctx.db
      .prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number ASC, attempt_id ASC')
      .all(dispatchId)
      .map(rowOf)
    if (verificationRows.length > maxAttempts) contextStorageFail('managed attempt budget exceeded')
    const dispatchDeadline = numberOf(dispatch, 'verification_deadline')
    let determinate: { readonly conclusion: 'succeeded' | 'failed'; readonly auditId: string } | undefined
    for (let index = 0; index < verificationRows.length; index += 1) {
      const row = verificationRows[index]!
      if (numberOf(row, 'attempt_number') !== index + 1) contextStorageFail('managed attempt sequence mismatch')
      const attemptId = textOf(row, 'attempt_id')
      const claimedAt = numberOf(row, 'claimed_at')
      const permissionValidUntil = numberOf(row, 'permission_valid_until')
      if (claimedAt >= permissionValidUntil || claimedAt >= dispatchDeadline) contextStorageFail('managed claimed after window')
      if (row.recorded_at === null || row.recorded_at === undefined) {
        if (row.evidence_digest !== null || row.conclusion !== null || row.receipt_json !== null) {
          contextStorageFail('managed unrecorded attempt malformed')
        }
        continue
      }
      const recordedAt = numberOf(row, 'recorded_at')
      if (recordedAt < claimedAt || recordedAt >= Math.min(permissionValidUntil, dispatchDeadline)) {
        contextStorageFail('managed recorded outside window')
      }
      let view: ReturnType<typeof resolveRecordedVerification>
      try {
        view = resolveRecordedVerification(ctx, { scope: runTrustedScope, attemptId }, 'storage-failure')
      } catch {
        contextStorageFail('managed recorded verification resolution failed')
      }
      if (view.operationId !== operationId || view.dispatchId !== dispatchId) contextStorageFail('managed recorded verification attribution mismatch')
      managedAuditBinding(
        ctx.db,
        view.receipt.auditId,
        { runId: sourceRunId, operationId, inputVersion: numberOf(operation, 'input_version'), actorId: admitted.actorId },
        view.conclusion === 'succeeded' ? MANAGED_AUDIT_SUCCEEDED : view.conclusion === 'failed' ? MANAGED_AUDIT_FAILED : MANAGED_AUDIT_UNKNOWN,
        view.conclusion === 'succeeded'
          ? { text: '操作完成。', isError: false }
          : view.conclusion === 'failed'
            ? { text: '操作失败。', isError: true }
            : { text: '操作结果不明。', isError: true }
      )
      if (view.conclusion === 'succeeded' || view.conclusion === 'failed') {
        if (determinate !== undefined) contextStorageFail('managed multiple determinate verifications')
        determinate = { conclusion: view.conclusion, auditId: view.receipt.auditId }
      }
    }
    if (determinate !== undefined) {
      if (
        textOf(operation, 'status') !== determinate.conclusion ||
        outcomeAuditId === null ||
        determinate.auditId !== outcomeAuditId ||
        maybeText(operation, 'outcome_kind') !== determinate.conclusion
      ) {
        contextStorageFail('managed verification operation attribution mismatch')
      }
      managedOutcomeBinding(operation, determinate.conclusion === 'succeeded' ? MANAGED_OUTCOME_SUCCEEDED : MANAGED_OUTCOME_FAILED)
      const callConclusion = textOf(facts, 'call_conclusion')
      const callResultRef = textOf(facts, 'call_result_ref')
      if (sourceTerminal) {
        if (!((callConclusion === determinate.conclusion && callResultRef === outcomeAuditId) || callConclusion === 'unknown')) {
          contextStorageFail('managed terminal verification call attribution mismatch')
        }
      } else if (callConclusion !== determinate.conclusion || callResultRef !== outcomeAuditId) {
        contextStorageFail('managed current verification call attribution mismatch')
      }
      outcome = determinate.conclusion === 'succeeded' ? 'verified-succeeded' : 'verified-failed'
    } else {
      const operationKind = maybeText(operation, 'outcome_kind')
      if (operationKind === 'succeeded' || operationKind === 'failed') {
        if (
          textOf(operation, 'status') !== operationKind ||
          textOf(facts, 'call_conclusion') !== operationKind ||
          outcomeAuditId === null ||
          textOf(facts, 'call_result_ref') !== outcomeAuditId
        ) {
          contextStorageFail('managed unattributed call attribution mismatch')
        }
        managedOutcomeBinding(operation, operationKind === 'succeeded' ? MANAGED_OUTCOME_SUCCEEDED : MANAGED_OUTCOME_FAILED)
        managedAuditBinding(
          ctx.db,
          outcomeAuditId,
          { runId: sourceRunId, operationId, inputVersion: numberOf(operation, 'input_version'), actorId: admitted.actorId },
          operationKind === 'succeeded' ? MANAGED_AUDIT_SUCCEEDED : MANAGED_AUDIT_FAILED,
          { text: operationKind === 'succeeded' ? '操作完成。' : '操作失败。', isError: operationKind !== 'succeeded' }
        )
        const lateEvents = events.filter((payload) => {
          const op = payload.operation
          const outcomePayload = isPlainRecord(op) && isPlainRecord(op.outcome) ? op.outcome : undefined
          return isPlainRecord(op) && op.id === operationId && op.runId === sourceRunId && outcomePayload?.kind === operationKind
        })
        if (lateEvents.length !== 1) contextStorageFail('managed unattributed operation update missing')
        outcome = operationKind === 'succeeded' ? 'unattributed-succeeded' : 'unattributed-failed'
      } else if (operationKind === 'unknown') {
        const hasRecordedAttempt = verificationRows.some((row) => row.recorded_at !== null && row.recorded_at !== undefined)
        if (
          textOf(operation, 'status') !== 'unknown' ||
          textOf(facts, 'call_conclusion') !== 'unknown' ||
          outcomeAuditId === null ||
          textOf(facts, 'call_result_ref') !== outcomeAuditId
        ) {
          contextStorageFail('managed bound-read unknown call mismatch')
        }
        managedOutcomeBinding(operation, hasRecordedAttempt ? MANAGED_OUTCOME_UNKNOWN_RECORDED : MANAGED_OUTCOME_UNKNOWN_WRITE)
        managedAuditBinding(
          ctx.db,
          outcomeAuditId,
          { runId: sourceRunId, operationId, inputVersion: numberOf(operation, 'input_version'), actorId: admitted.actorId },
          MANAGED_AUDIT_UNKNOWN,
          { text: '操作结果不明。', isError: true }
        )
        outcome = 'unknown'
      } else {
        contextStorageFail('managed bound-read outcome conflict')
      }
    }
  }
  return {
    sourceRunId,
    sourceTerminal,
    batchId: textOf(facts, 'batch_id'),
    assistantEntryId: textOf(facts, 'assistant_entry_id'),
    resultEntryId,
    ordinal: callOrdinal,
    toolCallId,
    operationId,
    dispatchId,
    outcomeAuditId,
    outcome,
  }
}

function dbCount(db: DatabaseSync, sql: string, parameter: string): number {
  const row = db.prepare(sql).get(parameter)
  return row === undefined ? 0 : numberOf(rowOf(row), 'count')
}

function buildManagedSourceDescriptor(
  ctx: LifecycleTxContext,
  input: ModelContextBodyInput,
  admitted: AdmittedRun,
  rawRows: readonly DbRow[],
  throughSequence: number
): ManagedSourceDescriptor {
  const l28Rows = rawRows.filter((raw) => {
    if (textOf(raw, 'kind') !== 'tool_result') return false
    if (maybeText(raw, 'tool_code') !== 'OPERATION_OUTCOME_UNKNOWN') return false
    if (textOf(raw, 'tool_text') !== '操作结果不明。' || numberOf(raw, 'tool_is_error') !== 1 || numberOf(raw, 'tool_truncated') !== 0) {
      contextStorageFail('managed L28 shape mismatch')
    }
    return true
  })
  const pairs: ManagedSourcePair[] = []
  for (const raw of l28Rows) {
    const runId = maybeText(raw, 'run_id')
    if (runId === undefined) contextStorageFail('managed L28 tuple missing')
    pairs.push(classifyAssistedPair(ctx, input, admitted, raw, textOf(raw, 'id'), operationUpdatedEvents(ctx.db, runId)))
  }
  const order = new Map<string, number>()
  const entryRows = ctx.db.prepare('SELECT id, seq FROM runtime_session_entries WHERE conversation_id = ?').all(input.conversationId).map(rowOf)
  for (const row of entryRows) order.set(textOf(row, 'id'), numberOf(row, 'seq'))
  pairs.sort((left, right) => {
    const lSeq = order.get(left.assistantEntryId) ?? 0
    const rSeq = order.get(right.assistantEntryId) ?? 0
    return lSeq !== rSeq ? lSeq - rSeq : left.ordinal - right.ordinal
  })
  const descriptor: ManagedSourceDescriptor = {
    v: 1,
    kind: 'source',
    scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
    requestRunId: input.runId,
    conversationId: input.conversationId,
    owner: { instanceId: input.owner!.instanceId, epoch: input.owner!.epoch },
    position: {
      checkpointRevision: numberOf(admitted.run, 'checkpoint_revision'),
      eventSequence: numberOf(admitted.run, 'last_event_seq'),
    },
    throughSequence,
    pairs,
  }
  freezeManagedValue(descriptor)
  return descriptor
}

export function readModelContextBodyImpl(ctx: LifecycleTxContext, input: ModelContextBodyInput): ModelContextBody {
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  if (admitted.conversationId !== input.conversationId) lifecycleFail('not-found', 'run not found')
  if (input.owner === undefined) lifecycleFail('invalid-precondition', 'context owner required')
  if (input.checkpointRevision === undefined) lifecycleFail('invalid-precondition', 'context checkpoint required')
  if (admitted.owner === null || admitted.owner.instanceId !== input.owner.instanceId || admitted.owner.epoch !== input.owner.epoch) {
    lifecycleFail('invalid-precondition', 'context owner mismatch')
  }
  if (numberOf(admitted.run, 'checkpoint_revision') !== input.checkpointRevision) {
    lifecycleFail('invalid-precondition', 'context checkpoint mismatch')
  }
  const conversationRuns = loadContextConversationRuns(ctx.db, input)
  const prefixRuns = conversationRuns.filter((run) => run.admissionSequence <= admitted.admissionSequence && run.actorId === admitted.actorId)
  const admittedRunIds = new Set(prefixRuns.map((run) => run.runId))
  if (!admittedRunIds.has(input.runId)) contextStorageFail('current run missing from prefix')
  const scopeRows = (sql: string): DbRow[] =>
    ctx.db.prepare(sql).all(input.conversationId, input.scope.subjectId, input.scope.domainId, admitted.admissionSequence, admitted.actorId).map(rowOf)
  const committedAssistantIds = new Set(
    scopeRows(
      `SELECT b.assistant_entry_id
       FROM runtime_lifecycle_batches b
       JOIN runtime_lifecycle_receipts rc ON rc.run_id = b.run_id AND rc.kind = 'turn.commit' AND rc.target_id = b.batch_id
       JOIN runtime_governance_run_admissions a ON a.run_id = b.run_id
       JOIN runtime_runs r ON r.id = b.run_id
       WHERE a.conversation_id = ? AND a.subject_id = ? AND a.domain_id = ?
         AND a.admission_sequence <= ? AND r.actor_id = ?`
    ).map((row) => textOf(row, 'assistant_entry_id'))
  )
  const terminalAnswerIds = new Set(
    scopeRows(
      `SELECT t.answer_entry_id
       FROM runtime_lifecycle_terminals t
       JOIN runtime_governance_run_admissions a ON a.run_id = t.run_id
       JOIN runtime_runs r ON r.id = t.run_id
       WHERE t.answer_entry_id IS NOT NULL
         AND a.conversation_id = ? AND a.subject_id = ? AND a.domain_id = ?
         AND a.admission_sequence <= ? AND r.actor_id = ?`
    ).map((row) => textOf(row, 'answer_entry_id'))
  )
  const committedCalls = new Set(
    scopeRows(
      `SELECT c.run_id, c.operation_id
       FROM runtime_lifecycle_calls c
       JOIN runtime_lifecycle_batches b ON b.run_id = c.run_id AND b.batch_id = c.batch_id
       JOIN runtime_lifecycle_receipts rc ON rc.run_id = b.run_id AND rc.kind = 'turn.commit' AND rc.target_id = b.batch_id
       JOIN runtime_governance_run_admissions a ON a.run_id = c.run_id
       JOIN runtime_runs r ON r.id = c.run_id
       WHERE a.conversation_id = ? AND a.subject_id = ? AND a.domain_id = ?
         AND a.admission_sequence <= ? AND r.actor_id = ?`
    ).map((row) => `${textOf(row, 'run_id')}\u0000${textOf(row, 'operation_id')}`)
  )
  const visibleUserInputIds = validateContextPrefixState(ctx.db, prefixRuns, input.conversationId)
  const rows = ctx.db
    .prepare(
      `SELECT id, seq, kind, created_at, run_id, actor_id, user_text, assistant_text, assistant_tool_calls,
              tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error, tool_code,
              tool_chart, tool_user_supplied_inputs
       FROM runtime_session_entries WHERE conversation_id = ? ORDER BY seq ASC, id ASC`
    )
    .all(input.conversationId)
    .map(rowOf)
    .filter((row) => {
      if (textOf(row, 'actor_id') !== admitted.actorId) return false
      const kind = textOf(row, 'kind')
      const entryId = textOf(row, 'id')
      const runId = maybeText(row, 'run_id')
      if (kind === 'user_input') {
        return visibleUserInputIds.has(entryId)
      }
      if (kind === 'assistant_message') {
        return committedAssistantIds.has(entryId) || terminalAnswerIds.has(entryId)
      }
      if (kind === 'tool_result') {
        if (runId === undefined) return false
        const key = `${runId}\u0000${textOf(row, 'tool_operation_id')}`
        return committedCalls.has(key)
      }
      return false
    })
  const entries = rows.map((row) => {
    const toolUserSuppliedInputs = contextToolUserSuppliedInputs(row)
    return {
      id: textOf(row, 'id'),
      seq: numberOf(row, 'seq'),
      kind: textOf(row, 'kind'),
      createdAt: textOf(row, 'created_at'),
      ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}),
      ...(typeof row.user_text === 'string' ? { userText: redactContextText(row.user_text) } : {}),
      ...(typeof row.assistant_text === 'string' ? { assistantText: redactContextText(row.assistant_text) } : {}),
      ...(typeof row.assistant_tool_calls === 'string' ? { assistantToolCalls: redactContextJson(row.assistant_tool_calls) } : {}),
      ...(typeof row.tool_operation_id === 'string' ? { toolOperationId: row.tool_operation_id } : {}),
      ...(typeof row.tool_status === 'string' ? { toolStatus: row.tool_status } : {}),
      ...(typeof row.tool_text === 'string' ? { toolText: redactContextText(row.tool_text) } : {}),
      ...(typeof row.tool_truncated === 'number' ? { toolTruncated: row.tool_truncated } : {}),
      ...(typeof row.tool_is_error === 'number' ? { toolIsError: row.tool_is_error } : {}),
      ...(typeof row.tool_code === 'string' ? { toolCode: row.tool_code } : {}),
      ...(toolUserSuppliedInputs === undefined ? {} : { toolUserSuppliedInputs }),
    }
  })
  const throughSequence = entries.length === 0 ? 0 : entries[entries.length - 1]!.seq
  const body: ModelContextBody = {
    runId: input.runId,
    conversationId: input.conversationId,
    scope: input.scope,
    throughSequence,
    ...(admitted.routesJson === null ? {} : { routes: JSON.parse(admitted.routesJson) as readonly unknown[] }),
    entries,
    lastSequence: throughSequence,
  }
  const descriptor = buildManagedSourceDescriptor(ctx, input, admitted, rows, throughSequence)
  Object.defineProperty(body, MANAGED_CONTEXT_PROPERTY, {
    value: descriptor,
    writable: false,
    enumerable: false,
    configurable: false,
  })
  return body
}

export function readRecoveryPageImpl(ctx: LifecycleTxContext, input: RecoveryPageInput): RecoveryPage {
  const limit = input.limit ?? 100
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) lifecycleFail('invalid-precondition', 'invalid recovery page limit')
  let afterSequence = 0
  let afterRowId = 0
  if (input.afterRunId !== undefined) {
    const row = ctx.db
      .prepare(
        `SELECT a.admission_sequence, a.rowid AS admission_rowid FROM runtime_governance_run_admissions a
       WHERE a.run_id = ? AND a.subject_id = ? AND a.domain_id = ?`
      )
      .get(input.afterRunId, input.scope.subjectId, input.scope.domainId)
    if (row === undefined) lifecycleFail('not-found', 'recovery cursor not found')
    afterSequence = numberOf(rowOf(row), 'admission_sequence')
    afterRowId = Number(rowOf(row).admission_rowid ?? 0)
  }
  const rows = ctx.db
    .prepare(
      `SELECT r.id AS run_id, r.status, r.checkpoint_revision,
              a.admission_sequence, a.conversation_id, a.subject_id, a.domain_id,
              l.owner_instance, l.owner_epoch
       FROM runtime_runs r
       JOIN runtime_governance_run_admissions a ON a.run_id = r.id
       JOIN runtime_lifecycle_runs l ON l.run_id = r.id
       WHERE a.subject_id = ? AND a.domain_id = ?
         AND (a.admission_sequence > ? OR (a.admission_sequence = ? AND a.rowid > ?))
         AND r.status IN ('queued','running','waiting')
       ORDER BY a.admission_sequence ASC, a.rowid ASC LIMIT ?`
    )
    .all(input.scope.subjectId, input.scope.domainId, afterSequence, afterSequence, afterRowId, limit + 1)
    .map(rowOf)
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const runs = page.map((row) => {
    const runId = textOf(row, 'run_id')
    const ownerInstance = maybeText(row, 'owner_instance')
    const ownerEpoch = typeof row.owner_epoch === 'number' && row.owner_epoch > 0 ? row.owner_epoch : undefined
    const roundRow = ctx.db
      .prepare(
        `SELECT * FROM runtime_lifecycle_authorization_rounds
         WHERE run_id = ? AND status <> 'closed' ORDER BY revision DESC, round_id DESC LIMIT 1`
      )
      .get(runId)
    const waitRow = ctx.db.prepare(`SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'`).get(runId)
    return {
      runId,
      admissionSequence: numberOf(row, 'admission_sequence'),
      status: textOf(row, 'status'),
      checkpointRevision: numberOf(row, 'checkpoint_revision'),
      ...(ownerInstance !== undefined && ownerEpoch !== undefined ? { owner: { instanceId: ownerInstance, epoch: ownerEpoch } } : {}),
      openWaitCount: Number(rowOf(waitRow).count ?? 0),
      ...(roundRow !== undefined ? { openRound: roundFact(rowOf(roundRow), input.scope, runId) } : {}),
    }
  })
  return {
    runs,
    nextAfterRunId: hasMore ? runs[runs.length - 1]!.runId : null,
  }
}

export function readPendingVerificationPageImpl(ctx: LifecycleTxContext, input: PendingVerificationInput): readonly PendingVerificationFact[] {
  const limit = input.limit ?? 100
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) lifecycleFail('invalid-precondition', 'invalid verification page limit')
  let afterConsumedAt = -1
  let afterDispatchId = ''
  if (input.afterDispatchId !== undefined) {
    const cursor = ctx.db
      .prepare(
        `SELECT d.consumed_at, d.dispatch_id FROM runtime_lifecycle_dispatches d
         JOIN runtime_governance_run_admissions a ON a.run_id = d.run_id
         WHERE d.dispatch_id = ? AND a.subject_id = ? AND a.domain_id = ?`
      )
      .get(input.afterDispatchId, input.scope.subjectId, input.scope.domainId)
    if (cursor === undefined) lifecycleFail('not-found', 'verification cursor not found')
    afterConsumedAt = numberOf(rowOf(cursor), 'consumed_at')
    afterDispatchId = input.afterDispatchId
  }
  const rows = ctx.db
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM runtime_lifecycle_verifications v WHERE v.dispatch_id = d.dispatch_id) AS attempts,
              o.outcome_kind
       FROM runtime_lifecycle_dispatches d
       JOIN runtime_governance_run_admissions a ON a.run_id = d.run_id
       JOIN runtime_operations o ON o.id = d.operation_id
       WHERE a.subject_id = ? AND a.domain_id = ? AND d.max_attempts > 0
         AND (SELECT COUNT(*) FROM runtime_lifecycle_verifications v WHERE v.dispatch_id = d.dispatch_id) < d.max_attempts
         AND (d.consumed_at > ? OR (d.consumed_at = ? AND d.dispatch_id > ?))
         AND (o.outcome_kind IS NULL OR o.outcome_kind = 'unknown')
       ORDER BY d.consumed_at ASC, d.dispatch_id ASC LIMIT ?`
    )
    .all(input.scope.subjectId, input.scope.domainId, afterConsumedAt, afterConsumedAt, afterDispatchId, limit)
    .map(rowOf)
  return rows.map((row) => ({
    dispatchId: textOf(row, 'dispatch_id'),
    runId: textOf(row, 'run_id'),
    operationId: textOf(row, 'operation_id'),
    inputRevision: numberOf(row, 'input_revision'),
    capabilityRevision: textOf(row, 'capability_revision') as PendingVerificationFact['capabilityRevision'],
    bindingRevision: textOf(row, 'binding_revision'),
    ...(typeof row.verification_revision === 'string' ? { verificationRevision: row.verification_revision } : {}),
    ...(typeof row.bound_read_target === 'string' ? { boundReadTarget: row.bound_read_target } : {}),
    ...(typeof row.read_capability_ref === 'string'
      ? { readCapabilityRef: row.read_capability_ref as PendingVerificationFact['readCapabilityRef'] & string }
      : {}),
    maxAttempts: numberOf(row, 'max_attempts'),
    attempts: Number(row.attempts ?? 0),
    ...(typeof row.verification_deadline === 'number' ? { verificationDeadline: row.verification_deadline } : {}),
    ...(typeof row.outcome_kind === 'string' ? { conclusion: row.outcome_kind as PendingVerificationFact['conclusion'] } : {}),
  }))
}

export function readVerificationCleanupFactImpl(
  ctx: LifecycleTxContext,
  input: { readonly scope: TrustedScope; readonly runId: string; readonly dispatchId: string }
): VerificationCleanupFact | null {
  const row = ctx.db
    .prepare(
      `SELECT d.dispatch_id,
              d.run_id,
              d.operation_id,
              d.verification_revision,
              d.read_capability_ref,
              d.bound_read_target,
              d.max_attempts,
              d.verification_deadline,
              (SELECT COUNT(*) FROM runtime_lifecycle_verifications v
                WHERE v.dispatch_id = d.dispatch_id) AS attempts,
              c.conclusion AS call_conclusion,
              o.outcome_kind AS operation_outcome_kind
       FROM runtime_lifecycle_dispatches d
       JOIN runtime_governance_run_admissions a ON a.run_id = d.run_id
       JOIN runtime_lifecycle_calls c
         ON c.run_id = d.run_id AND c.operation_id = d.operation_id
       JOIN runtime_operations o ON o.id = d.operation_id
       WHERE d.dispatch_id = ?
         AND d.run_id = ?
         AND a.subject_id = ?
         AND a.domain_id = ?
         AND d.max_attempts > 0
         AND d.verification_revision IS NOT NULL
         AND d.read_capability_ref IS NOT NULL
         AND d.bound_read_target IS NOT NULL
       LIMIT 1`
    )
    .get(input.dispatchId, input.runId, input.scope.subjectId, input.scope.domainId)
  if (row === undefined) return null
  const fact = rowOf(row)
  return {
    dispatchId: textOf(fact, 'dispatch_id') as VerificationCleanupFact['dispatchId'],
    runId: textOf(fact, 'run_id') as VerificationCleanupFact['runId'],
    operationId: textOf(fact, 'operation_id') as VerificationCleanupFact['operationId'],
    verificationRevision: textOf(fact, 'verification_revision'),
    readCapabilityRef: textOf(fact, 'read_capability_ref') as VerificationCleanupFact['readCapabilityRef'],
    boundReadTarget: textOf(fact, 'bound_read_target'),
    maxAttempts: numberOf(fact, 'max_attempts'),
    attempts: Number(fact.attempts ?? 0),
    verificationDeadline: numberOf(fact, 'verification_deadline'),
    ...(typeof fact.call_conclusion === 'string' ? { callConclusion: fact.call_conclusion as VerificationCleanupFact['callConclusion'] & string } : {}),
    ...(typeof fact.operation_outcome_kind === 'string'
      ? { operationOutcomeKind: fact.operation_outcome_kind as VerificationCleanupFact['operationOutcomeKind'] & string }
      : {}),
  }
}

export function readLifecycleRunStateImpl(ctx: LifecycleTxContext, input: { readonly scope: TrustedScope; readonly runId: string }): LifecycleRunState {
  const admitted = loadAdmittedRun(ctx.db, input.scope, input.runId)
  const routes = admitted.routesJson === null ? undefined : (JSON.parse(admitted.routesJson) as LifecycleRunState['routes'])
  const waitRows = ctx.db
    .prepare(
      `SELECT id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level,
              created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id
       FROM runtime_waits WHERE run_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC`
    )
    .all(input.runId)
    .map(rowOf)
  const openWaits = waitRows.map((row) => ({
    ...mapWaitFact(row, input.scope),
    toolName: textOf(row, 'tool_name'),
    toolKind: textOf(row, 'tool_kind'),
    riskLevel: typeof row.risk_level === 'string' ? row.risk_level : null,
    ...(typeof row.form_json === 'string' ? { formJson: row.form_json } : {}),
    ...(typeof row.summary === 'string' ? { summary: row.summary } : {}),
    ...(typeof row.args_redacted === 'string' ? { argsRedacted: row.args_redacted } : {}),
    ...(typeof row.card_json === 'string' ? { cardJson: row.card_json } : {}),
    deadline: epochOf(row.expires_at),
    rawStatus: textOf(row, 'status'),
  }))
  const roundRow = ctx.db
    .prepare(
      `SELECT * FROM runtime_lifecycle_authorization_rounds
       WHERE run_id = ? AND status <> 'closed' ORDER BY revision DESC, round_id DESC LIMIT 1`
    )
    .get(input.runId)
  const openRound = roundRow === undefined ? undefined : roundFactWithBlock(ctx.db, rowOf(roundRow), input.scope, input.runId)
  const callRows = ctx.db
    .prepare(
      `SELECT c.batch_id, c.ordinal, c.tool_call_id, c.operation_id, c.capability_ref, c.capability_revision,
              c.binding_revision, c.conclusion, c.result_ref,
              o.tool_name, o.tool_kind, o.risk_level, o.input_version, o.args_summary, o.args_digest,
              o.execution_args, o.secret_fields, o.id, o.current_wait_id, o.decision_id, o.decision_actor_id, o.status AS operation_status,
              a.wait_id AS approval_wait_id, a.confirmed_by AS approval_confirmed_by, a.action AS approval_action,
              a.target AS approval_target, a.input_digest AS approval_input_digest,
              a.capability_revision AS approval_capability_revision, a.binding_revision AS approval_binding_revision,
              a.semantics AS approval_semantics, a.confirmed_at AS approval_confirmed_at,
              a.deadline AS approval_deadline, a.input_revision AS approval_input_revision,
              d.dispatch_id AS dispatch_id,
              er.rule_kind AS evidence_rule_kind, er.read_capability_ref AS evidence_read_capability_ref,
         EXISTS(SELECT 1 FROM runtime_lifecycle_verifications v
               WHERE v.dispatch_id = d.dispatch_id AND v.recorded_at IS NOT NULL
                 AND (
                   (v.conclusion IS NOT NULL AND v.conclusion <> 'unknown')
                   OR (SELECT COUNT(*) FROM runtime_lifecycle_verifications v2
                       WHERE v2.dispatch_id = d.dispatch_id AND v2.recorded_at IS NOT NULL) >= d.max_attempts
                 )) AS verified_late
       FROM runtime_lifecycle_calls c
       JOIN runtime_operations o ON o.id = c.operation_id
       JOIN runtime_lifecycle_batches b ON b.run_id = c.run_id AND b.batch_id = c.batch_id
        LEFT JOIN runtime_lifecycle_dispatches d ON d.run_id = c.run_id AND d.operation_id = c.operation_id
        LEFT JOIN runtime_decisions dec ON o.secret_fields IS NOT NULL AND dec.id = o.decision_id AND dec.action = 'approve'
          AND dec.run_id = c.run_id AND dec.operation_id = c.operation_id AND dec.input_version = o.input_version
          AND dec.actor_id = o.decision_actor_id
        LEFT JOIN runtime_waits aw ON aw.id = dec.wait_id AND aw.decision_id = dec.id AND aw.kind = 'approval'
          AND aw.status = 'approved' AND aw.run_id = c.run_id AND aw.operation_id = c.operation_id
          AND aw.input_version = o.input_version AND aw.actor_id = o.actor_id
        LEFT JOIN runtime_lifecycle_approvals a ON a.run_id = c.run_id AND a.operation_id = c.operation_id AND (
          (d.dispatch_id IS NOT NULL AND a.wait_id = d.approval_wait_id AND a.input_revision = d.input_revision)
          OR (d.dispatch_id IS NULL AND (o.secret_fields IS NULL OR (o.status = 'ready' AND o.current_wait_id IS NULL
            AND a.wait_id = aw.id AND a.confirmed_by = dec.actor_id AND a.input_revision = o.input_version)))
        )
       LEFT JOIN runtime_lifecycle_evidence_rules er
         ON er.run_id = c.run_id AND er.operation_id = c.operation_id AND er.input_revision = o.input_version
       WHERE c.run_id = ? AND b.ordinal = (SELECT MAX(ordinal) FROM runtime_lifecycle_batches WHERE run_id = ?)
       ORDER BY c.ordinal ASC`
    )
    .all(input.runId, input.runId)
    .map(rowOf)
  const latestBatchRow = ctx.db
    .prepare(
      `SELECT batch_id, assistant_entry_id, assistant_text,
              EXISTS(SELECT 1 FROM runtime_lifecycle_receipts r
                WHERE r.run_id = runtime_lifecycle_batches.run_id AND r.kind = 'turn.commit'
                  AND r.target_id = runtime_lifecycle_batches.batch_id) AS committed
       FROM runtime_lifecycle_batches
       WHERE run_id = ? ORDER BY ordinal DESC LIMIT 1`
    )
    .get(input.runId)
  const calls = callRows.map((row) => {
    const secret = secretBindingOf(ctx, admitted, input.runId, row, row)
    return {
      ...(secret === undefined
        ? {}
        : {
            secretInput: { paths: secret.paths, generation: secret.generation, deadline: secret.deadline },
          }),
      batchId: textOf(row, 'batch_id'),
      ordinal: numberOf(row, 'ordinal'),
      toolCallId: textOf(row, 'tool_call_id'),
      operationId: textOf(row, 'operation_id'),
      toolName: textOf(row, 'tool_name'),
      toolKind: textOf(row, 'tool_kind'),
      riskLevel: typeof row.risk_level === 'string' ? row.risk_level : null,
      inputRevision: numberOf(row, 'input_version'),
      ...(typeof row.args_summary === 'string' ? { argsSummary: row.args_summary } : {}),
      ...(typeof row.args_digest === 'string' ? { argsDigest: row.args_digest } : {}),
      ...(typeof row.execution_args === 'string' ? { executionArgs: row.execution_args } : {}),
      capabilityRef: textOf(row, 'capability_ref'),
      capabilityRevision: textOf(row, 'capability_revision'),
      bindingRevision: textOf(row, 'binding_revision'),
      ...(row.evidence_rule_kind === 'operation-result' || row.evidence_rule_kind === 'bound-read'
        ? {
            evidenceRule: {
              kind: row.evidence_rule_kind as 'operation-result' | 'bound-read',
              ...(typeof row.evidence_read_capability_ref === 'string' ? { readCapabilityRef: row.evidence_read_capability_ref as never } : {}),
            },
          }
        : {}),
      ...(typeof row.conclusion === 'string' ? { conclusion: row.conclusion as LifecycleRunState['calls'][number]['conclusion'] & string } : {}),
      ...(typeof row.result_ref === 'string' ? { resultRef: row.result_ref } : {}),
      operationStatus: textOf(row, 'operation_status'),
      ...(typeof row.approval_wait_id === 'string'
        ? {
            approval: {
              confirmedBy: textOf(row, 'approval_confirmed_by'),
              action: textOf(row, 'approval_action'),
              target: textOf(row, 'approval_target'),
              normalizedInputDigest: textOf(row, 'approval_input_digest') as ApprovalBinding['normalizedInputDigest'],
              capabilityRevision: textOf(row, 'approval_capability_revision') as ApprovalBinding['capabilityRevision'],
              bindingRevision: textOf(row, 'approval_binding_revision'),
              semantics: textOf(row, 'approval_semantics') as ApprovalBinding['semantics'],
              confirmedAt: epochOf(row.approval_confirmed_at),
              approvalDeadline: numberOf(row, 'approval_deadline'),
              waitId: textOf(row, 'approval_wait_id'),
              inputRevision: numberOf(row, 'approval_input_revision'),
            } as ApprovalBinding,
          }
        : {}),
      ...(typeof row.dispatch_id === 'string' ? { dispatchId: row.dispatch_id as LifecycleRunState['calls'][number]['dispatchId'] & string } : {}),
      ...(Number(row.verified_late ?? 0) === 1 ? { verifiedLate: true } : {}),
    }
  })
  return {
    scope: input.scope,
    runId: input.runId,
    conversationId: admitted.conversationId,
    status: textOf(admitted.run, 'status'),
    checkpointRevision: numberOf(admitted.run, 'checkpoint_revision'),
    eventSequence: numberOf(admitted.run, 'last_event_seq'),
    admissionSequence: admitted.admissionSequence,
    queueHeadRunId: headRunId(ctx, admitted.conversationId) ?? null,
    ...(typeof admitted.run.started_at === 'string' ? { startedAt: admitted.run.started_at } : {}),
    ...(admitted.owner !== null ? { owner: admitted.owner } : {}),
    ...(typeof admitted.lifecycle.lifecycle_owner_epoch === 'number' ? { ownerEpoch: admitted.lifecycle.lifecycle_owner_epoch } : {}),
    ...(typeof admitted.run.cancel_requested_at === 'string' ? { cancelRequestedAt: admitted.run.cancel_requested_at } : {}),
    ...(routes !== undefined ? { routes } : {}),
    openWaits,
    ...(openRound !== undefined ? { openRound } : {}),
    calls,
    ...(latestBatchRow !== undefined
      ? {
          batch: {
            batchId: textOf(rowOf(latestBatchRow), 'batch_id'),
            assistantEntryId: textOf(rowOf(latestBatchRow), 'assistant_entry_id'),
            assistantText: textOf(rowOf(latestBatchRow), 'assistant_text'),
            committed: Number(rowOf(latestBatchRow).committed ?? 0) === 1,
          },
        }
      : {}),
  }
}
