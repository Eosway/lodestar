import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  CONFIRMATION_CARDS,
  DECISION_ACTIONS,
  ERROR_CODES,
  OPERATION_STATUSES,
  RISK_LEVELS,
  RUN_EVENT_TYPES,
  RUN_EVENT_VERSION,
  RUN_STATUSES,
  RUN_TERMINAL_STATUSES,
  TOOL_KINDS,
  WAIT_KINDS,
  WAIT_STATUSES,
  isRunStatus,
  isRunTerminal,
  type ConfirmationCard,
  type ConversationDetail,
  type ConversationListResponse,
  type ConversationSummary,
  type DecisionAction,
  type DecisionView,
  type ErrorCode,
  type InputSubmissionView,
  type OperationOutcome,
  type OperationResultView,
  type OperationStatus,
  type OperationView,
  type RiskLevel,
  type RunEvent,
  type RunEventType,
  type RunFailure,
  type RunSnapshot,
  type RunStatus,
  type RunView,
  type SessionEntryView,
  type ToolChartPayload,
  type ToolKind,
  type WaitView,
} from '@eosway/lodestar-spec'
import {
  SessionEntryError,
  confirmationArgsDigest,
  createAssistantMessageEntry,
  createSummaryEntry,
  createSystemRevisionEntry,
  createToolResultEntry,
  createUserInputEntry,
  redactApprovalSummary,
  redactArguments,
  serializeToolUserSuppliedInputs,
  summarizeOutput,
  toSessionEntryViews,
  validateEventPayload,
  validateSummaryCoverage,
  type AssistantPrivateState,
  type RedactionMaskOptions,
  type SessionEntry,
  type SummaryEntry,
  type ToolUserSuppliedInputs,
} from '@eosway/lodestar-runtime'

import { acquireDatabaseLock, type DbLock } from '../../db-lock.js'
import { StoreBusyError } from './errors.js'
import { RuntimeStoreError, type RuntimeStoreErrorDetails } from './errors.js'
import {
  assertNoForbiddenKeys,
  composeRedaction,
  deriveArgsSummary,
  isPlainObject,
  keyOnlyRedaction,
  maskAssistantToolCalls,
  maskChartDisplayFields,
  mergeOperationArgs,
  normalizeSecretPaths,
  parseJsonColumn,
  parseSecretFields,
  redactArgumentsSafe,
  redactFull,
  redactText,
  redactValue,
  requestBodyDigest,
  requireNonEmptyString,
  requireNonNegativeInteger,
  requirePositiveInteger,
  sanitizeAuditDetails,
  sanitizeMaskedChart,
  sanitizeMaskedSummary,
  sanitizeWaitForm,
} from './helpers.js'
import { ensureRuntimeSchema } from './schema.js'
import { formatToolUserSuppliedInputs, validateToolUserSuppliedInputs, type ToolReceiptInputSubmission } from './tool-receipt.js'
import type {
  AppendAuditInput,
  AppendSessionEntryOptions,
  AppendSessionEntryResult,
  ApplyToolBatchInput,
  ApplyToolBatchResult,
  ApprovedOperationSnapshot,
  CancelRunResult,
  CheckpointRunView,
  ClaimCheckpointResult,
  CloseWaitInput,
  CreateConversationInput,
  CreateOperationInput,
  CreateRunInput,
  CreateRuntimeStoreOptions,
  DecideWaitInput,
  DecideWaitResult,
  EntriesPage,
  EntriesPageQuery,
  InternalEntriesPage,
  ListConversationsQuery,
  OpenWaitInput,
  OpenRuntimeStoreOptions,
  ReadRunEventsOptions,
  ReadRunEventsResult,
  ReadRunEventsSnapshotResult,
  RecordRunSubmissionInput,
  RecordToolEvidenceInput,
  ResolveUnknownOperationInput,
  RunCheckpointView,
  RuntimeAuditView,
  RuntimeEventsCommittedListener,
  RuntimeRunSubmission,
  RuntimeStore,
  RuntimeStoreLogger,
  RuntimeToolEvidenceView,
  AcceptRunSubmissionInput,
  AcceptRunSubmissionResult,
  SessionEntryDraft,
  SettleOperationInput,
  SubmitWaitInputInput,
  SubmitWaitInputResult,
  UpdateRunStatusInput,
  UpdateRunStatusResult,
  WaitMutationResult,
} from './types.js'

const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const DEFAULT_BUSY_TIMEOUT_MS = 5000
const ENTRIES_LIMIT_DEFAULT = 50
const ENTRIES_LIMIT_MAX = 200
const EVENTS_LIMIT_DEFAULT = 200
const EVENTS_LIMIT_MAX = 1000
const ID_MAX_CHARS = 128
const TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

/** W3W4 fix-2：WaitService 在工具/入参校验之前读取不可变幂等记录与 wait 状态所需的最小入参。 */
export interface WaitInputPreflightRequest {
  readonly inputVersion: number
  readonly values: Record<string, unknown>
  readonly idempotencyKey?: string
  readonly at: string
}

/** 幂等命中返回原回执；未命中则状态机前置条件已通过，可继续服务端校验后走 submitWaitInput。 */
export type WaitInputPreflightResult =
  | { readonly kind: 'replay'; readonly submission: InputSubmissionView; readonly wait: WaitView; readonly operation: OperationView }
  | { readonly kind: 'proceed'; readonly wait: WaitView; readonly operation: OperationView }

/** M-07：重放补建 wait 的事务入参；wait 缺省表示输入侧无法重算，交给协调器 fail-closed。 */
export interface ReplayWaitRepairRequest {
  readonly wait?: OpenWaitInput
  readonly at: string
}

export interface ReplayWaitRepairResult {
  readonly waitOpened?: WaitView
  readonly operation: OperationView
}

/** InternalStore 的 replay 辅助方法；仅 run/waits 层使用，不进入公开包根导出面。 */
export interface WaitInputReplayStore {
  preflightWaitInput(actorId: string, runId: string, waitId: string, request: WaitInputPreflightRequest): WaitInputPreflightResult
  repairReplayedWaitInput(actorId: string, runId: string, waitId: string, request: ReplayWaitRepairRequest): ReplayWaitRepairResult
}

const PERSISTED_EVENT_TYPES = RUN_EVENT_TYPES.filter((type) => type !== ('message.delta' as unknown as RunEventType))

// 显式列清单：永不 SELECT *，内部列只在专用查询里出现。
const RUN_COLS =
  'id, conversation_id, actor_id, status, failure_code, failure_message, failure_retryable, cancel_requested_at, last_event_seq, answer, started_at, ended_at, created_at, updated_at'
const OP_COLS =
  'id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, args_summary, outcome_kind, outcome_outbound, outcome_code, outcome_reason, outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_result_summary, outcome_result_chart, outcome_elapsed_ms, outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, tool_call_id, created_at, updated_at'
const WAIT_COLS =
  'id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id'
const DECISION_COLS = 'id, wait_id, operation_id, input_version, action, actor_id, actor_name, decided_at'
const SUBMISSION_COLS = 'id, wait_id, operation_id, input_version, operation_status, missing_json, validation_errors_json, submitted_at, submitted_by'
const AUDIT_COLS =
  'id, run_id, operation_id, input_version, decision_id, attempt, actor_id, actor_name, decided_by, tool_name, tool_kind, risk_level, outbound, ok, code, reason, http_status, input_hash, input_json, output_json, details_json, elapsed_ms, wait_ms, capset, capset_version, provider_call_id, created_at, at'
const EVIDENCE_COLS =
  'id, run_id, operation_id, input_version, kind, ok, outbound, code, reason, summary, truncated, chart_json, elapsed_ms, wait_ms, audit_id, created_at'

const ENTRY_VISIBLE_FIELDS = [
  'id',
  'conversation_id',
  'actor_id',
  'seq',
  'kind',
  'created_at',
  'run_id',
  'user_text',
  'assistant_text',
  'assistant_tool_calls',
  'tool_operation_id',
  'tool_status',
  'tool_text',
  'tool_truncated',
  'tool_is_error',
  'tool_code',
  'tool_chart',
  'tool_user_supplied_inputs',
  'system_revision',
  'system_changed_sections',
  'system_tools_added',
  'system_tools_removed',
  'summary_id',
  'summary_from_seq',
  'summary_to_seq',
  'summary_covers_count',
  'summary_strategy',
  'summary_generated_at',
  'summary_model',
] as const
const ENTRY_INTERNAL_FIELDS = ['assistant_attempt', 'private_state', 'summary_attempt', 'summary_budget', 'summary_text'] as const

const ENTRY_VISIBLE_COLS = ENTRY_VISIBLE_FIELDS.join(', ')
const ENTRY_JOINED_COLS = ENTRY_VISIBLE_FIELDS.map((field) => `e.${field}`).join(', ')
const ENTRY_JOINED_INTERNAL_COLS = ENTRY_INTERNAL_FIELDS.map((field) => `i.${field}`).join(', ')

// ---------------------------------------------------------------------------
// 行类型（显式列）
// ---------------------------------------------------------------------------

interface RunRow {
  id: string
  conversation_id: string | null
  actor_id: string
  status: string
  failure_code: string | null
  failure_message: string | null
  failure_retryable: number | null
  cancel_requested_at: string | null
  last_event_seq: number
  answer: string | null
  started_at: string | null
  ended_at: string | null
  created_at: string
  updated_at: string
}

interface OperationRow {
  id: string
  run_id: string
  actor_id: string
  tool_name: string
  tool_kind: string
  risk_level: string | null
  status: string
  input_version: number
  args_summary: string | null
  outcome_kind: string | null
  outcome_outbound: number | null
  outcome_code: string | null
  outcome_reason: string | null
  outcome_retryable: number | null
  outcome_audit_id: string | null
  outcome_decision_id: string | null
  outcome_wait_id: string | null
  outcome_result_summary: string | null
  outcome_result_chart: string | null
  outcome_elapsed_ms: number | null
  outcome_wait_ms: number | null
  current_wait_id: string | null
  decision_id: string | null
  decision_actor_id: string | null
  tool_call_id: string | null
  created_at: string
  updated_at: string
}

interface WaitRow {
  id: string
  run_id: string
  operation_id: string
  actor_id: string
  kind: string
  status: string
  input_version: number
  tool_name: string
  tool_kind: string
  risk_level: string | null
  created_at: string
  expires_at: string
  resolved_at: string | null
  form_json: string | null
  summary: string | null
  args_redacted: string | null
  card_json: string | null
  decision_id: string | null
}

interface DecisionRow {
  id: string
  wait_id: string
  operation_id: string
  input_version: number
  action: string
  actor_id: string
  actor_name: string | null
  decided_at: string
}

interface SubmissionRow {
  id: string
  wait_id: string
  operation_id: string
  input_version: number
  operation_status: string
  missing_json: string | null
  validation_errors_json: string | null
  submitted_at: string
  submitted_by: string
}

interface RunSubmissionRow {
  actor_id: string
  idempotency_key: string
  body_digest: string
  run_id: string
  conversation_id: string | null
  input_text: string | null
  entry_id: string | null
  created_at: string
}

interface EventRow {
  seq: number
  type: string
  at: string
  payload: string
}

interface AuditRow {
  id: string
  run_id: string
  operation_id: string
  input_version: number
  decision_id: string | null
  attempt: number | null
  actor_id: string
  actor_name: string | null
  decided_by: string | null
  tool_name: string
  tool_kind: string
  risk_level: string | null
  outbound: number
  ok: number
  code: string | null
  reason: string | null
  http_status: number | null
  input_hash: string
  input_json: string | null
  output_json: string | null
  details_json: string | null
  elapsed_ms: number
  wait_ms: number | null
  capset: string | null
  capset_version: string | null
  provider_call_id: string | null
  created_at: string
  at: string
}

interface EvidenceRow {
  id: string
  run_id: string
  operation_id: string
  input_version: number
  kind: string
  ok: number
  outbound: number
  code: string | null
  reason: string | null
  summary: string | null
  truncated: number | null
  chart_json: string | null
  elapsed_ms: number | null
  wait_ms: number | null
  audit_id: string | null
  created_at: string
}

interface EntryRow {
  id: string
  conversation_id: string
  actor_id: string
  seq: number
  kind: string
  created_at: string
  run_id: string | null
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
  system_revision: number | null
  system_changed_sections: string | null
  system_tools_added: string | null
  system_tools_removed: string | null
  summary_id: string | null
  summary_from_seq: number | null
  summary_to_seq: number | null
  summary_covers_count: number | null
  summary_strategy: string | null
  summary_generated_at: string | null
  summary_model: string | null
}

interface EntryInternalFields {
  assistant_attempt?: number | null
  private_state?: string | null
  summary_attempt?: number | null
  summary_budget?: number | null
  summary_text?: string | null
}

type EntryJoinedRow = EntryRow & EntryInternalFields

// ---------------------------------------------------------------------------
// 错误/约束辅助
// ---------------------------------------------------------------------------

function isSqliteBusy(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown }).errcode
  return errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED
}

function isUniqueViolation(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown }).errcode
  const message = String((error as { message?: unknown }).message ?? '')
  return errcode === 2067 || errcode === 1555 || message.startsWith('UNIQUE constraint failed')
}

function changesOf(result: { changes: number | bigint }): number {
  return Number(result.changes)
}

function requireId(value: unknown, field: string): string {
  const id = requireNonEmptyString(value, field)
  if (id.length > ID_MAX_CHARS) throw new RuntimeStoreError('invalid_input', `${field} exceeds ${ID_MAX_CHARS} characters`)
  return id
}

function requireTimestamp(value: unknown, field: string): string {
  const text = requireNonEmptyString(value, field)
  if (Number.isNaN(Date.parse(text))) throw new RuntimeStoreError('invalid_input', `${field} must be an ISO timestamp`)
  return text
}

/** 规范 toolCallId：服务端签发的受限不透明串；不接受 provider 原串拼接或外部注入。 */
function requireToolCallId(value: unknown): string {
  if (typeof value !== 'string' || !TOOL_CALL_ID_PATTERN.test(value)) {
    throw new RuntimeStoreError('invalid_input', 'toolCallId must match ^[A-Za-z0-9_-]{1,128}$')
  }
  return value
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[], field: string, code: 'invalid_input' | 'invalid_decision' = 'invalid_input'): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new RuntimeStoreError(code, `${field} must be one of ${allowed.join('|')}`)
  }
  return value as T
}

function runEvent<K extends RunEventType>(runId: string, seq: number, type: K, at: string, payload: unknown): RunEvent {
  return { v: RUN_EVENT_VERSION, seq, runId, type, at, payload } as RunEvent
}

// ---------------------------------------------------------------------------
// 行 → 公开 DTO 的白名单映射（全部显式构造，禁止展开行对象）
// ---------------------------------------------------------------------------

function runView(row: RunRow, waitingCount: number): RunView {
  if (!isRunStatus(row.status)) throw new RuntimeStoreError('invalid_input', `stored run status is invalid: ${row.status}`)
  const status: RunStatus = row.status
  const failure: RunFailure | undefined =
    row.failure_code !== null && row.failure_message !== null && row.failure_retryable !== null
      ? { code: row.failure_code as ErrorCode, message: row.failure_message, retryable: row.failure_retryable === 1 }
      : undefined
  return {
    id: row.id,
    ...(row.conversation_id === null ? {} : { conversationId: row.conversation_id }),
    actorId: row.actor_id,
    status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    waitingCount,
    lastEventSeq: Number(row.last_event_seq),
    ...(status === 'completed' && row.answer !== null ? { answer: row.answer } : {}),
    ...(failure === undefined ? {} : { failure }),
    ...(row.cancel_requested_at === null ? {} : { cancelRequestedAt: row.cancel_requested_at }),
  }
}

function outcomeFromRow(row: OperationRow): OperationOutcome | undefined {
  if (row.outcome_kind === null) return undefined
  switch (row.outcome_kind) {
    case 'succeeded': {
      const result: {
        summary?: string
        chart?: ToolChartPayload
        elapsedMs?: number
        waitMs?: number
      } = {}
      if (row.outcome_result_summary !== null) result.summary = row.outcome_result_summary
      if (row.outcome_result_chart !== null) result.chart = JSON.parse(row.outcome_result_chart) as ToolChartPayload
      if (row.outcome_elapsed_ms !== null) result.elapsedMs = row.outcome_elapsed_ms
      if (row.outcome_wait_ms !== null) result.waitMs = row.outcome_wait_ms
      return {
        kind: 'succeeded',
        outbound: true,
        ...(row.outcome_audit_id === null ? {} : { auditId: row.outcome_audit_id }),
        ...(Object.keys(result).length === 0 ? {} : { result }),
      }
    }
    case 'failed':
      return {
        kind: 'failed',
        outbound: row.outcome_outbound === 1,
        code: row.outcome_code as ErrorCode,
        reason: row.outcome_reason ?? '',
        retryable: row.outcome_retryable === 1,
        ...(row.outcome_audit_id === null ? {} : { auditId: row.outcome_audit_id }),
      }
    case 'rejected':
      return { kind: 'rejected', outbound: false, decisionId: row.outcome_decision_id ?? row.decision_id ?? '' }
    case 'expired':
      return { kind: 'expired', outbound: false, waitId: row.outcome_wait_id ?? '' }
    case 'cancelled':
      return { kind: 'cancelled', outbound: false }
    case 'unknown': {
      const reason = row.outcome_reason
      if (reason !== 'transport_lost' && reason !== 'recovery_unconfirmed' && reason !== 'response_unverifiable') {
        throw new RuntimeStoreError('invalid_input', 'stored unknown outcome reason is invalid')
      }
      return {
        kind: 'unknown',
        outbound: true,
        reason,
        ...(row.outcome_audit_id === null ? {} : { auditId: row.outcome_audit_id }),
      }
    }
    default:
      throw new RuntimeStoreError('invalid_input', `stored outcome kind is invalid: ${row.outcome_kind}`)
  }
}

function operationView(row: OperationRow): OperationView {
  if (!(OPERATION_STATUSES as readonly string[]).includes(row.status)) {
    throw new RuntimeStoreError('invalid_input', `stored operation status is invalid: ${row.status}`)
  }
  const status = row.status as OperationStatus
  const argsSummaryParsed = parseJsonColumn<Record<string, unknown>>(row.args_summary)
  const argsSummary = argsSummaryParsed === undefined ? undefined : redactArguments(argsSummaryParsed)
  const outcome = outcomeFromRow(row)
  const awaiting = status === 'awaiting_input' || status === 'awaiting_approval'
  return {
    id: row.id,
    runId: row.run_id,
    toolName: row.tool_name,
    toolKind: row.tool_kind as ToolKind,
    ...(row.tool_call_id === null ? {} : { toolCallId: row.tool_call_id }),
    ...(row.risk_level === null ? {} : { riskLevel: row.risk_level as RiskLevel }),
    status,
    inputVersion: Number(row.input_version),
    ...(argsSummary === undefined ? {} : { argsSummary }),
    // C6：公开 OperationView.argsDigest 永不填充（仅内部列存在）。
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(awaiting && row.current_wait_id !== null ? { waitId: row.current_wait_id } : {}),
    ...(row.decision_id === null ? {} : { decisionId: row.decision_id }),
    ...(row.decision_actor_id === null ? {} : { decisionActorId: row.decision_actor_id }),
    ...(outcome === undefined ? {} : { outcome }),
  }
}

function waitView(row: WaitRow): WaitView {
  if (!(WAIT_KINDS as readonly string[]).includes(row.kind)) throw new RuntimeStoreError('invalid_input', 'stored wait kind is invalid')
  if (!(WAIT_STATUSES as readonly string[]).includes(row.status)) throw new RuntimeStoreError('invalid_input', 'stored wait status is invalid')
  const base = {
    id: row.id,
    runId: row.run_id,
    operationId: row.operation_id,
    toolName: row.tool_name,
    inputVersion: Number(row.input_version),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.resolved_at === null ? {} : { resolvedAt: row.resolved_at }),
  }
  if (row.kind === 'input') {
    const form = parseJsonColumn<{ missing: string[]; fields: never[] }>(row.form_json)
    if (form === undefined) throw new RuntimeStoreError('invalid_input', 'stored input wait is missing its form')
    return {
      ...base,
      kind: 'input',
      status: row.status as 'open' | 'submitted' | 'expired' | 'cancelled',
      form,
    }
  }
  if (row.risk_level === null) throw new RuntimeStoreError('invalid_input', 'stored approval wait is missing riskLevel')
  const argsParsed = parseJsonColumn<Record<string, unknown>>(row.args_redacted) ?? {}
  const card = parseJsonColumn<ConfirmationCard>(row.card_json)
  return {
    ...base,
    kind: 'approval',
    status: row.status as 'open' | 'approved' | 'rejected' | 'expired' | 'cancelled',
    toolKind: row.tool_kind as ToolKind,
    riskLevel: row.risk_level as RiskLevel,
    summary: row.summary === null ? '' : redactApprovalSummary(row.summary),
    argsRedacted: redactArguments(argsParsed),
    decisionRule: 'single_actor' as const,
    ...(row.decision_id === null ? {} : { decisionId: row.decision_id }),
    ...(card === undefined ? {} : { card }),
  }
}

/** 白名单 DecisionView：不含 runId / resumedRunId（不展开行对象）。 */
function decisionView(row: DecisionRow): DecisionView {
  return {
    id: row.id,
    waitId: row.wait_id,
    operationId: row.operation_id,
    inputVersion: Number(row.input_version),
    action: row.action as DecisionAction,
    actorId: row.actor_id,
    ...(row.actor_name === null ? {} : { actorName: row.actor_name }),
    decidedAt: row.decided_at,
  }
}

/** 白名单 InputSubmissionView：不含 runId。 */
function submissionView(row: SubmissionRow): InputSubmissionView {
  const missing = parseJsonColumn<readonly string[]>(row.missing_json)
  return {
    id: row.id,
    waitId: row.wait_id,
    operationId: row.operation_id,
    inputVersion: Number(row.input_version),
    operationStatus: row.operation_status as 'awaiting_input' | 'awaiting_approval' | 'ready',
    ...(missing === undefined ? {} : { missing }),
    submittedAt: row.submitted_at,
    submittedBy: row.submitted_by,
  }
}

function mergeRedactionOptions(base: RedactionMaskOptions, extra: RedactionMaskOptions | undefined): RedactionMaskOptions {
  if (extra === undefined) return base
  return {
    secretValues: [...(base.secretValues ?? []), ...(extra.secretValues ?? [])],
    secretKeys: [...(base.secretKeys ?? []), ...(extra.secretKeys ?? [])],
  }
}

function auditView(row: AuditRow, redaction?: RedactionMaskOptions): RuntimeAuditView {
  const inputParsed = parseJsonColumn<{ value: unknown; truncated: boolean }>(row.input_json)
  const outputParsed = parseJsonColumn<{ mode: 'summary' | 'full'; value: unknown; truncated: boolean }>(row.output_json)
  const detailsParsed = parseJsonColumn<Record<string, unknown>>(row.details_json)
  return {
    id: row.id,
    at: row.at,
    createdAt: row.created_at,
    runId: row.run_id,
    operationId: row.operation_id,
    inputVersion: Number(row.input_version),
    ...(row.decision_id === null ? {} : { decisionId: row.decision_id }),
    ...(row.attempt === null ? {} : { attempt: row.attempt }),
    actorId: row.actor_id,
    ...(row.actor_name === null ? {} : { actorName: row.actor_name }),
    ...(row.decided_by === null ? {} : { decidedBy: row.decided_by }),
    tool: row.tool_name,
    toolKind: row.tool_kind as ToolKind,
    ...(row.risk_level === null ? {} : { riskLevel: row.risk_level as RiskLevel }),
    outbound: row.outbound === 1,
    ok: row.ok === 1,
    ...(row.code === null ? {} : { code: row.code as ErrorCode }),
    ...(row.reason === null ? {} : { reason: redactText(row.reason, redaction) }),
    ...(detailsParsed === undefined ? {} : { details: redactValue(detailsParsed, redaction) as Record<string, unknown> }),
    ...(row.http_status === null ? {} : { httpStatus: row.http_status }),
    inputHash: row.input_hash,
    elapsedMs: row.elapsed_ms,
    ...(row.wait_ms === null ? {} : { waitMs: row.wait_ms }),
    ...(row.capset === null ? {} : { capset: row.capset }),
    ...(row.capset_version === null ? {} : { capsetVersion: row.capset_version }),
    ...(row.provider_call_id === null ? {} : { providerCallId: row.provider_call_id }),
    ...(inputParsed === undefined ? {} : { input: { value: redactValue(inputParsed.value, redaction), truncated: inputParsed.truncated } }),
    ...(outputParsed === undefined
      ? {}
      : {
          output: {
            mode: outputParsed.mode,
            value: outputParsed.mode === 'summary' ? outputParsed.value : redactValue(outputParsed.value, redaction),
            truncated: outputParsed.truncated,
          },
        }),
  }
}

function evidenceView(row: EvidenceRow, redaction?: RedactionMaskOptions): RuntimeToolEvidenceView {
  const chart = parseJsonColumn<ToolChartPayload>(row.chart_json)
  return {
    id: row.id,
    runId: row.run_id,
    operationId: row.operation_id,
    inputVersion: Number(row.input_version),
    kind: row.kind as RuntimeToolEvidenceView['kind'],
    ok: row.ok === 1,
    outbound: row.outbound === 1,
    ...(row.code === null ? {} : { code: row.code as ErrorCode }),
    ...(row.reason === null ? {} : { reason: redactText(row.reason, redaction) }),
    ...(row.summary === null ? {} : { summary: row.summary }),
    ...(row.truncated === null ? {} : { truncated: row.truncated === 1 }),
    ...(chart === undefined ? {} : { chart }),
    ...(row.elapsed_ms === null ? {} : { elapsedMs: row.elapsed_ms }),
    ...(row.wait_ms === null ? {} : { waitMs: row.wait_ms }),
    ...(row.audit_id === null ? {} : { auditId: row.audit_id }),
    createdAt: row.created_at,
  }
}

// ---------------------------------------------------------------------------
// 行 ↔ SessionEntry（显式字段映射；私有/内部字段只在内部读路径出现）
// ---------------------------------------------------------------------------

function entryBase(row: EntryRow): { id: string; conversationId: string; seq: number; createdAt: string; runId?: string } {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: Number(row.seq),
    createdAt: row.created_at,
    ...(row.run_id === null ? {} : { runId: row.run_id }),
  }
}

/** Stored receipt columns are immutable, already-redacted snapshots; malformed JSON/shape fails closed without raw echoes. */
function parseStoredToolUserSuppliedInputs(raw: string): ToolUserSuppliedInputs {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!validateToolUserSuppliedInputs(parsed)) throw new Error('invalid receipt')
    return parsed
  } catch {
    throw new RuntimeStoreError('invalid_input', 'stored tool user-supplied inputs are invalid')
  }
}

/** 公开视图路径使用的条目对象：永不读取内部表的任何列；summary/assistant 的私有字段缺省。 */
function entryFromVisibleRow(row: EntryRow): SessionEntry {
  const base = entryBase(row)
  switch (row.kind) {
    case 'user_input':
      return { ...base, kind: 'user_input', text: row.user_text ?? '' }
    case 'assistant_message': {
      const toolCalls = parseJsonColumn<readonly never[]>(row.assistant_tool_calls) ?? []
      return { ...base, kind: 'assistant_message', text: row.assistant_text ?? '', toolCalls }
    }
    case 'tool_result':
      return {
        ...base,
        kind: 'tool_result',
        operationId: row.tool_operation_id ?? '',
        status: (row.tool_status ?? 'failed') as never,
        text: row.tool_text ?? '',
        truncated: row.tool_truncated === 1,
        isError: row.tool_is_error === 1,
        ...(row.tool_code === null ? {} : { code: row.tool_code as ErrorCode }),
        ...(row.tool_chart === null ? {} : { chart: JSON.parse(row.tool_chart) as ToolChartPayload }),
        ...(row.tool_user_supplied_inputs === null ? {} : { userSuppliedInputs: parseStoredToolUserSuppliedInputs(row.tool_user_supplied_inputs) }),
      }
    case 'system_revision': {
      const changedSections = parseJsonColumn<readonly { id: string; order: number }[]>(row.system_changed_sections) ?? []
      const toolsAdded = parseJsonColumn<readonly string[]>(row.system_tools_added)
      const toolsRemoved = parseJsonColumn<readonly string[]>(row.system_tools_removed)
      return {
        ...base,
        kind: 'system_revision',
        revision: Number(row.system_revision ?? 0),
        changedSections,
        ...(toolsAdded === undefined ? {} : { toolsAdded }),
        ...(toolsRemoved === undefined ? {} : { toolsRemoved }),
      }
    }
    case 'summary':
      // 公开投影只用白名单字段；正文/预算/attempt 从不进入该对象。
      return {
        ...base,
        kind: 'summary',
        runId: row.run_id ?? '',
        attempt: 0,
        summaryId: row.summary_id ?? '',
        fromSeq: Number(row.summary_from_seq ?? 0),
        toSeq: Number(row.summary_to_seq ?? 0),
        coversCount: Number(row.summary_covers_count ?? 0),
        strategy: (row.summary_strategy ?? 'rolling-model-v1') as never,
        generatedAt: row.summary_generated_at ?? '',
        ...(row.summary_model === null ? {} : { model: row.summary_model }),
        budget: 0,
        text: '',
      }
    default:
      throw new RuntimeStoreError('invalid_input', `stored session entry kind is invalid: ${row.kind}`)
  }
}

/** 内部读路径：可见列 + 内部列（attempt / privateState / summary 正文与预算）显式拼装。 */
function entryFromJoinedRow(row: EntryJoinedRow): SessionEntry {
  const base = entryBase(row)
  switch (row.kind) {
    case 'user_input':
      return { ...base, kind: 'user_input', text: row.user_text ?? '' }
    case 'assistant_message': {
      const toolCalls = parseJsonColumn<readonly never[]>(row.assistant_tool_calls) ?? []
      const attempt = row.assistant_attempt ?? undefined
      const privateState = parseJsonColumn<AssistantPrivateState>(row.private_state)
      return {
        ...base,
        kind: 'assistant_message',
        ...(attempt === undefined ? {} : { attempt }),
        text: row.assistant_text ?? '',
        toolCalls,
        ...(privateState === undefined ? {} : { privateState }),
      }
    }
    case 'tool_result':
      return entryFromVisibleRow(row)
    case 'system_revision':
      return entryFromVisibleRow(row)
    case 'summary':
      return {
        ...base,
        kind: 'summary',
        runId: row.run_id ?? '',
        attempt: Number(row.summary_attempt ?? 0),
        summaryId: row.summary_id ?? '',
        fromSeq: Number(row.summary_from_seq ?? 0),
        toSeq: Number(row.summary_to_seq ?? 0),
        coversCount: Number(row.summary_covers_count ?? 0),
        strategy: (row.summary_strategy ?? 'rolling-model-v1') as never,
        generatedAt: row.summary_generated_at ?? '',
        ...(row.summary_model === null ? {} : { model: row.summary_model }),
        budget: Number(row.summary_budget ?? 0),
        text: row.summary_text ?? '',
      }
    default:
      throw new RuntimeStoreError('invalid_input', `stored session entry kind is invalid: ${row.kind}`)
  }
}

interface ConversationRow {
  readonly id: string
  readonly actor_id: string
  readonly created_at: string
  readonly title: string | null
  readonly archived_at: string | null
  readonly origin: string
}

interface ConversationSummaryRow {
  readonly id: string
  readonly title: string | null
  readonly created_at: string
  readonly archived_at: string | null
  readonly updated_at: string
  readonly pending_approval_count: number
  readonly pending_input_count: number
}

function conversationSummaryView(row: ConversationSummaryRow): ConversationSummary {
  const pendingApprovalCount = Number(row.pending_approval_count)
  const pendingInputCount = Number(row.pending_input_count)
  return {
    id: row.id,
    title: row.title ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pendingApprovalCount,
    pendingInputCount,
    pendingWaitCount: pendingApprovalCount + pendingInputCount,
    ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
  }
}

const CONVERSATION_SELECT_COLS = 'id, actor_id, created_at, title, archived_at, origin'

// ---------------------------------------------------------------------------
// store 实现
// ---------------------------------------------------------------------------

class InternalStore implements RuntimeStore {
  readonly #db: DatabaseSync
  readonly #logger: RuntimeStoreLogger | undefined
  readonly #close: () => void
  readonly #onEventsCommitted: RuntimeEventsCommittedListener | undefined
  readonly #eventsCommittedListeners = new Set<RuntimeEventsCommittedListener>()
  /** 嵌套事务深度：最外层持 BEGIN/COMMIT，内部公共方法直接复用同一事务。 */
  #writeDepth = 0
  #readDepth = 0
  #closed = false
  /** 当前最外层写事务涉及且有持久事件提交的 run（commit 成功后一次性通知）。 */
  #txTouchedRuns: Map<string, { readonly actorId: string; lastSeq: number }> | undefined

  constructor(db: DatabaseSync, logger: RuntimeStoreLogger | undefined, close: () => void, onEventsCommitted?: RuntimeEventsCommittedListener) {
    this.#db = db
    this.#logger = logger
    this.#close = close
    this.#onEventsCommitted = onEventsCommitted
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#close()
  }

  subscribeEventsCommitted(listener: RuntimeEventsCommittedListener): () => void {
    this.#eventsCommittedListeners.add(listener)
    return () => {
      this.#eventsCommittedListeners.delete(listener)
    }
  }

  /**
   * 生命周期模块专用：将多个已校验存储原语组合为一个 SQLite 写事务。
   * 仅同步回调；任一步抛错整批回滚（含事件与 last_event_seq）；事件只在 COMMIT 成功后通知。
   */
  transaction<T>(fn: () => T): T {
    if (typeof fn !== 'function') throw new RuntimeStoreError('invalid_input', 'transaction callback must be a function')
    return this.#write('transaction', {}, () => {
      const result = fn()
      if (typeof result === 'object' && result !== null && typeof (result as { then?: unknown }).then === 'function') {
        throw new RuntimeStoreError('invalid_input', 'transaction callback must be synchronous')
      }
      return result
    })
  }

  #notifyEventsCommitted(touched: ReadonlyMap<string, { readonly actorId: string; lastSeq: number }>): void {
    for (const [runId, info] of touched) {
      const listeners: RuntimeEventsCommittedListener[] = []
      if (this.#onEventsCommitted !== undefined) listeners.push(this.#onEventsCommitted)
      for (const listener of this.#eventsCommittedListeners) listeners.push(listener)
      for (const listener of listeners) {
        try {
          listener(info.actorId, runId, info.lastSeq)
        } catch {
          // 唤醒/观察者异常不能影响已提交事务的返回值。
        }
      }
    }
  }

  // ------------------------------------------------------------------ infra

  #log(op: string, ids: { runId?: string; operationId?: string; waitId?: string; decisionId?: string; seq?: number }, code: string): void {
    if (this.#logger === undefined) return
    try {
      this.#logger.warn(
        {
          dimension: 'runtime-store',
          op,
          code,
          ...(ids.runId === undefined ? {} : { runId: ids.runId }),
          ...(ids.operationId === undefined ? {} : { operationId: ids.operationId }),
          ...(ids.waitId === undefined ? {} : { waitId: ids.waitId }),
          ...(ids.decisionId === undefined ? {} : { decisionId: ids.decisionId }),
          ...(ids.seq === undefined ? {} : { seq: ids.seq }),
        },
        'runtime store rejected'
      )
    } catch {
      // 日志器失败不能顶掉原始存储错误
    }
  }

  #errorCode(error: unknown): string {
    if (error instanceof RuntimeStoreError || error instanceof SessionEntryError || error instanceof StoreBusyError) {
      return error.code
    }
    if (isSqliteBusy(error)) return 'STORE_BUSY'
    if (isUniqueViolation(error)) return 'CONSTRAINT'
    return 'INTERNAL'
  }

  #write<T>(op: string, ids: { runId?: string; operationId?: string; waitId?: string; decisionId?: string; seq?: number }, fn: () => T): T {
    const db = this.#db
    if (this.#writeDepth > 0) {
      this.#writeDepth += 1
      try {
        return fn()
      } finally {
        this.#writeDepth -= 1
      }
    }
    try {
      db.exec('BEGIN IMMEDIATE')
    } catch (error) {
      if (isSqliteBusy(error)) throw new StoreBusyError(op, error)
      throw error
    }
    this.#writeDepth = 1
    const touched = new Map<string, { readonly actorId: string; lastSeq: number }>()
    this.#txTouchedRuns = touched
    try {
      const result = fn()
      db.exec('COMMIT')
      // B-7：只有最外层事务 COMMIT 成功后才通知（ROLLBACK/嵌套内层不通知）。
      this.#notifyEventsCommitted(touched)
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 回滚失败不覆盖原始错误
      }
      const code = this.#errorCode(error)
      this.#log(op, ids, code)
      if (isSqliteBusy(error)) throw new StoreBusyError(op, error)
      throw error
    } finally {
      this.#writeDepth = 0
      this.#txTouchedRuns = undefined
    }
  }

  #read<T>(fn: () => T): T {
    if (this.#writeDepth > 0 || this.#readDepth > 0) return fn()
    const db = this.#db
    db.exec('BEGIN')
    this.#readDepth = 1
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore
      }
      if (isSqliteBusy(error)) throw new StoreBusyError('runtime-store-read', error)
      throw error
    } finally {
      this.#readDepth = 0
    }
  }

  // ------------------------------------------------------------------ ownership

  #rawOwnedRun(actorId: string, runId: string): RunRow {
    requireNonEmptyString(actorId, 'actorId')
    requireId(runId, 'runId')
    const row = this.#db.prepare(`SELECT ${RUN_COLS} FROM runtime_runs WHERE id = ?`).get(runId) as unknown as RunRow | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'run not found', { runId })
    if (row.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'run not owned', { runId })
    return row
  }

  /**
   * B-9：run 的有效会话归属唯一来源——活跃执行槽优先，其次同 actor 的 submission 持久映射。
   * 任何产品归属、视图与恢复路径都经此 helper，禁止在别处裸用 runtime_runs.conversation_id 推断会话。
   */
  #effectiveConversationIdForRun(actorId: string, runId: string): string | undefined {
    const row = this.#db
      .prepare(
        `SELECT COALESCE(
           r.conversation_id,
           (SELECT s.conversation_id FROM runtime_run_submissions s
             WHERE s.run_id = r.id AND s.actor_id = r.actor_id AND s.conversation_id IS NOT NULL
             ORDER BY s.created_at ASC, s.rowid ASC LIMIT 1)
         ) AS conversation_id
         FROM runtime_runs r WHERE r.id = ? AND r.actor_id = ?`
      )
      .get(runId, actorId) as unknown as { conversation_id: string | null } | undefined
    return row?.conversation_id ?? undefined
  }

  #ownedRun(actorId: string, runId: string): RunRow {
    const raw = this.#rawOwnedRun(actorId, runId)
    if (raw.conversation_id !== null) return raw
    const effective = this.#effectiveConversationIdForRun(actorId, runId)
    return effective === undefined ? raw : { ...raw, conversation_id: effective }
  }

  #ownedOperation(actorId: string, runId: string, operationId: string): OperationRow {
    requireNonEmptyString(actorId, 'actorId')
    requireId(runId, 'runId')
    requireId(operationId, 'operationId')
    const row = this.#db.prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE id = ? AND run_id = ?`).get(operationId, runId) as unknown as
      OperationRow | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'operation not found', { runId, operationId })
    if (row.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'operation not owned', { runId, operationId })
    return row
  }

  #waitingCount(runId: string): number {
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'`).get(runId) as unknown as { count: number }
    return Number(row.count)
  }

  #runViewById(runId: string): RunView {
    const row = this.#db.prepare(`SELECT ${RUN_COLS} FROM runtime_runs WHERE id = ?`).get(runId) as unknown as RunRow | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'run not found', { runId })
    return this.#runViewFromRow(row)
  }

  /** keyed 排队 run 的 conversation_id 暂存为 NULL（避免同会话活动唯一索引），公开视图经统一有效归属 helper 回填。 */
  #runViewFromRow(row: RunRow): RunView {
    const effectiveConversationId = row.conversation_id ?? this.#effectiveConversationIdForRun(row.actor_id, row.id)
    const effective = effectiveConversationId === undefined ? row : { ...row, conversation_id: effectiveConversationId }
    return runView(effective, this.#waitingCount(row.id))
  }

  #operationViewById(operationId: string): OperationView {
    const row = this.#db.prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE id = ?`).get(operationId) as unknown as OperationRow | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'operation not found', { operationId })
    return operationView(row)
  }

  #waitViewById(waitId: string): WaitView {
    const row = this.#db.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE id = ?`).get(waitId) as unknown as WaitRow | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'wait not found', { waitId })
    return waitView(row)
  }

  #ownedWait(actorId: string, runId: string, waitId: string): WaitRow {
    requireNonEmptyString(actorId, 'actorId')
    requireId(runId, 'runId')
    requireId(waitId, 'waitId')
    const row = this.#db.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE id = ? AND run_id = ?`).get(waitId, runId) as unknown as WaitRow | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'wait not found', { runId, waitId })
    if (row.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'wait not owned', { runId, waitId })
    return row
  }

  // ------------------------------------------------------------------ events

  #emitEvent<K extends RunEventType>(runId: string, type: K, at: string, payload: unknown): RunEvent {
    if (!(PERSISTED_EVENT_TYPES as readonly string[]).includes(type)) {
      throw new RuntimeStoreError('event_type_not_persistable', `event type is not persistable: ${String(type)}`)
    }
    // N-01：事件载荷只做默认结构/手机号级校验脱敏，绝不下传 secretValues 做整包字面量替换；
    // 载荷内所有视图字段在写入/构造前已按字段级（key 级/边界安全）掩码。
    const validated = validateEventPayload(payload)
    if (!validated.ok) {
      if (validated.signal === 'event_payload_too_large') {
        throw new RuntimeStoreError('event_payload_too_large', `event payload exceeds ${validated.maxBytes} bytes`, {
          ...(validated.bytes === undefined ? {} : { bytes: validated.bytes }),
          maxBytes: validated.maxBytes,
        })
      }
      throw new RuntimeStoreError('event_payload_unserializable', 'event payload is not serializable')
    }
    const row = this.#db.prepare('SELECT actor_id, last_event_seq FROM runtime_runs WHERE id = ?').get(runId) as unknown as
      { readonly actor_id: string; readonly last_event_seq: number } | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'run not found', { runId })
    const last = Number(row.last_event_seq)
    const maxRow = this.#db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM runtime_events WHERE run_id = ?').get(runId) as unknown as { max_seq: number }
    if (Number(maxRow.max_seq) !== last) {
      throw new RuntimeStoreError('event_sequence_gap', 'run last_event_seq does not match committed events', { runId })
    }
    const seq = last + 1
    this.#db
      .prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
      .run(runId, seq, type, at, JSON.stringify(validated.payload))
    this.#db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(seq, runId)
    this.#txTouchedRuns?.set(runId, { actorId: row.actor_id, lastSeq: seq })
    return runEvent(runId, seq, type, at, validated.payload)
  }

  // ------------------------------------------------------------------ conversations

  /** B-8：会话有效 run 归属谓词单源（含 keyed 排队 submission 映射与同 actor 约束）。 */
  #effectiveRunPredicate(rAlias = 'r', cAlias = 'c', sAlias = 's'): string {
    return `(${rAlias}.conversation_id = ${cAlias}.id OR (${rAlias}.conversation_id IS NULL AND ${sAlias}.conversation_id = ${cAlias}.id)) AND ${rAlias}.actor_id = ${cAlias}.actor_id AND (${sAlias}.actor_id IS NULL OR ${sAlias}.actor_id = ${rAlias}.actor_id)`
  }

  /** M-1：公共产品会话 id 的空/超长/非法形态统一归为 not_found，不泄出 invalid_input/500。 */
  #normalizePublicConversationId(conversationId: unknown): string {
    try {
      return requireId(conversationId, 'conversationId')
    } catch {
      throw new RuntimeStoreError('not_found', 'conversation not found')
    }
  }

  /** 产品面断言：只查不建；非本人 / internal / 不存在一律 not_found，防枚举且不碰旧行。 */
  #assertProductConversation(actorId: string, conversationId: unknown): ConversationRow {
    requireNonEmptyString(actorId, 'actorId')
    const id = this.#normalizePublicConversationId(conversationId)
    const row = this.#db.prepare(`SELECT ${CONVERSATION_SELECT_COLS} FROM runtime_conversations WHERE id = ?`).get(id) as unknown as ConversationRow | undefined
    if (row === undefined || row.origin !== 'product') throw new RuntimeStoreError('not_found', 'conversation not found')
    if (row.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'conversation not owned')
    return row
  }

  #assertSubmittable(actorId: string, conversationId: unknown): ConversationRow {
    const row = this.#assertProductConversation(actorId, conversationId)
    if (row.archived_at !== null) {
      throw new RuntimeStoreError('conversation_archived', 'conversation is archived', { conversationId: row.id })
    }
    return row
  }

  /** 内部路径专用：无键 conv_local_* 与内部条目追加可隐式建 internal 会话；绝不对已存在行 UPDATE。 */
  #ensureInternalConversation(actorId: string, conversationId: string, createdAt: string): void {
    requireNonEmptyString(actorId, 'actorId')
    requireId(conversationId, 'conversationId')
    requireTimestamp(createdAt, 'createdAt')
    this.#db
      .prepare(`INSERT OR IGNORE INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, NULL, NULL, 'internal')`)
      .run(conversationId, actorId, createdAt)
    const row = this.#db.prepare('SELECT actor_id FROM runtime_conversations WHERE id = ?').get(conversationId) as unknown as { actor_id: string } | undefined
    if (row === undefined || row.actor_id !== actorId) {
      throw new RuntimeStoreError('not_owned', 'conversation not owned', { conversationId } as RuntimeStoreErrorDetails)
    }
  }

  /** 有效归属谓词命中的最早非终态 run（created_at ASC, id ASC）；keyed 排队 run 经 submission 映射。 */
  #findEarliestActiveRunId(actorId: string, conversationId: string, excludeRunId?: string): string | undefined {
    const predicate = this.#effectiveRunPredicate('r', 'c', 's')
    const terminalList = RUN_TERMINAL_STATUSES.map((value) => `'${value}'`).join(', ')
    const exclude = excludeRunId === undefined ? '' : 'AND r.id <> ?'
    const params: string[] = [conversationId, actorId]
    if (excludeRunId !== undefined) params.push(excludeRunId)
    const row = this.#db
      .prepare(
        `SELECT r.id AS id FROM runtime_conversations c
         JOIN runtime_runs r ON r.actor_id = c.actor_id
         LEFT JOIN runtime_run_submissions s ON s.run_id = r.id AND s.actor_id = r.actor_id
         WHERE c.id = ? AND c.actor_id = ? AND c.origin = 'product'
           AND ${predicate}
           AND r.status NOT IN (${terminalList}) ${exclude}
         ORDER BY r.created_at ASC, r.rowid ASC LIMIT 1`
      )
      .get(...params) as unknown as { id: string } | undefined
    return row?.id
  }

  /** 单读语句/单快照聚合：会话摘要 + 最后条目录入时间 + 三类 pending 计数（共享归属谓词）。 */
  #queryConversationSummaries(actorId: string, includeArchived: boolean, conversationId: string | undefined, limit: number): readonly ConversationSummary[] {
    const predicate = this.#effectiveRunPredicate('r', 'c', 's')
    const archivedFilter = includeArchived ? '' : 'AND c.archived_at IS NULL'
    const idFilter = conversationId === undefined ? '' : 'AND c.id = ?'
    const params: (string | number)[] = [actorId]
    if (conversationId !== undefined) params.push(conversationId)
    params.push(limit)
    const rows = this.#db
      .prepare(
        `WITH owned AS (
           SELECT c.id AS id, c.actor_id AS actor_id, c.title AS title, c.created_at AS created_at, c.archived_at AS archived_at
           FROM runtime_conversations c
           WHERE c.actor_id = ? AND c.origin = 'product' ${archivedFilter} ${idFilter}
         ),
         effective_runs AS (
           SELECT DISTINCT c.id AS conversation_id, r.id AS run_id
           FROM owned c
           JOIN runtime_runs r ON r.actor_id = c.actor_id
           LEFT JOIN runtime_run_submissions s ON s.run_id = r.id AND s.actor_id = r.actor_id
           WHERE ${predicate}
         ),
         wait_counts AS (
           SELECT w.run_id AS run_id,
             SUM(CASE WHEN w.kind = 'approval' THEN 1 ELSE 0 END) AS approval_count,
             SUM(CASE WHEN w.kind = 'input' THEN 1 ELSE 0 END) AS input_count
           FROM runtime_waits w
           WHERE w.status = 'open'
           GROUP BY w.run_id
         )
         SELECT c.id AS id, c.title AS title, c.created_at AS created_at, c.archived_at AS archived_at,
           COALESCE((SELECT e.created_at FROM runtime_session_entries e WHERE e.conversation_id = c.id AND e.actor_id = c.actor_id ORDER BY e.seq DESC LIMIT 1), c.created_at) AS updated_at,
           COALESCE(SUM(wc.approval_count), 0) AS pending_approval_count,
           COALESCE(SUM(wc.input_count), 0) AS pending_input_count
         FROM owned c
         LEFT JOIN effective_runs er ON er.conversation_id = c.id
         LEFT JOIN wait_counts wc ON wc.run_id = er.run_id
         GROUP BY c.id, c.title, c.created_at, c.archived_at, c.actor_id
         ORDER BY updated_at DESC, c.created_at DESC, c.id DESC
         LIMIT ?`
      )
      .all(...params) as unknown as ConversationSummaryRow[]
    return rows.map(conversationSummaryView)
  }

  #loadConversationSummary(actorId: string, conversationId: string): ConversationSummary {
    const summary = this.#queryConversationSummaries(actorId, true, conversationId, 1)[0]
    if (summary === undefined) throw new RuntimeStoreError('not_found', 'conversation not found')
    return summary
  }

  createConversation(actorId: string, input: CreateConversationInput): ConversationSummary {
    const rawInput: unknown = input
    if (!isPlainObject(rawInput)) throw new RuntimeStoreError('invalid_input', 'conversation input must be an object')
    for (const key of Object.keys(rawInput)) {
      if (key !== 'id' && key !== 'title' && key !== 'createdAt') {
        throw new RuntimeStoreError('invalid_input', 'unsupported conversation input field')
      }
    }
    const actor = requireNonEmptyString(actorId, 'actorId')
    const id = requireId(rawInput.id, 'conversation.id')
    if (typeof rawInput.title !== 'string') throw new RuntimeStoreError('invalid_input', 'conversation.title must be a string')
    const createdAt = requireTimestamp(rawInput.createdAt, 'conversation.createdAt')
    return this.#write('createConversation', {}, () => {
      try {
        this.#db
          .prepare(`INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, ?, NULL, 'product')`)
          .run(id, actor, createdAt, rawInput.title as string)
      } catch (error) {
        if (isUniqueViolation(error)) throw new RuntimeStoreError('conflict', 'conversation id already exists', { conversationId: id })
        throw error
      }
      return this.#loadConversationSummary(actor, id)
    })
  }

  listConversations(actorId: string, query?: ListConversationsQuery): ConversationListResponse {
    const actor = requireNonEmptyString(actorId, 'actorId')
    if (query !== undefined && !isPlainObject(query)) throw new RuntimeStoreError('invalid_input', 'conversation query must be an object')
    const limit = query?.limit ?? ENTRIES_LIMIT_DEFAULT
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > ENTRIES_LIMIT_MAX) {
      throw new RuntimeStoreError('invalid_limit', `limit must be an integer between 1 and ${ENTRIES_LIMIT_MAX}`)
    }
    const includeArchived = query?.includeArchived ?? false
    if (typeof includeArchived !== 'boolean') throw new RuntimeStoreError('invalid_input', 'includeArchived must be a boolean')
    return this.#read(() => ({ items: this.#queryConversationSummaries(actor, includeArchived, undefined, limit) }))
  }

  getConversationDetail(actorId: string, conversationId: string): ConversationDetail {
    const actor = requireNonEmptyString(actorId, 'actorId')
    return this.#read(() => {
      const row = this.#assertProductConversation(actor, conversationId)
      const summary = this.#loadConversationSummary(actor, row.id)
      const activeRunId = this.#findEarliestActiveRunId(actor, row.id)
      const conversation: ConversationSummary & { activeRunId?: string } = {
        id: summary.id,
        title: summary.title,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
        pendingApprovalCount: summary.pendingApprovalCount,
        pendingInputCount: summary.pendingInputCount,
        pendingWaitCount: summary.pendingWaitCount,
        ...(summary.archivedAt === undefined ? {} : { archivedAt: summary.archivedAt }),
        ...(activeRunId === undefined ? {} : { activeRunId }),
      }
      return { conversation }
    })
  }

  renameConversation(actorId: string, conversationId: string, title: string): ConversationSummary {
    const actor = requireNonEmptyString(actorId, 'actorId')
    if (typeof title !== 'string') throw new RuntimeStoreError('invalid_input', 'conversation.title must be a string')
    return this.#write('renameConversation', {}, () => {
      const row = this.#assertProductConversation(actor, conversationId)
      if (row.title !== title) {
        this.#db.prepare("UPDATE runtime_conversations SET title = ? WHERE id = ? AND actor_id = ? AND origin = 'product'").run(title, row.id, actor)
      }
      return this.#loadConversationSummary(actor, row.id)
    })
  }

  archiveConversation(actorId: string, conversationId: string, archived: boolean, at?: string): ConversationSummary {
    const actor = requireNonEmptyString(actorId, 'actorId')
    if (typeof archived !== 'boolean') throw new RuntimeStoreError('invalid_input', 'archived must be a boolean')
    const archivedAt = at === undefined ? new Date().toISOString() : requireTimestamp(at, 'at')
    return this.#write('archiveConversation', {}, () => {
      const row = this.#assertProductConversation(actor, conversationId)
      if (archived) {
        const activeRunId = this.#findEarliestActiveRunId(actor, row.id)
        if (activeRunId !== undefined) {
          throw new RuntimeStoreError('conversation_busy', 'conversation has an active run', { conversationId: row.id })
        }
        if (row.archived_at === null) {
          this.#db
            .prepare("UPDATE runtime_conversations SET archived_at = COALESCE(archived_at, ?) WHERE id = ? AND actor_id = ? AND origin = 'product'")
            .run(archivedAt, row.id, actor)
        }
      } else {
        this.#db.prepare("UPDATE runtime_conversations SET archived_at = NULL WHERE id = ? AND actor_id = ? AND origin = 'product'").run(row.id, actor)
      }
      return this.#loadConversationSummary(actor, row.id)
    })
  }

  setConversationArchived(actorId: string, conversationId: string, archived: boolean, at?: string): ConversationSummary {
    return this.archiveConversation(actorId, conversationId, archived, at)
  }

  // ------------------------------------------------------------------ runs

  createRun(actorId: string, input: CreateRunInput): { run: RunView; event: RunEvent } {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(input.id, 'run.id')
    const createdAt = requireTimestamp(input.createdAt, 'createdAt')
    return this.#write('createRun', { runId: id }, () => {
      if (input.conversationId !== undefined) {
        this.#assertSubmittable(actorId, input.conversationId)
        const existingId = this.#db.prepare('SELECT id FROM runtime_runs WHERE id = ?').get(id) as unknown as { id: string } | undefined
        if (existingId !== undefined) throw new RuntimeStoreError('conflict', 'run id already exists', { runId: id })
        const active = this.#findEarliestActiveRunId(actorId, input.conversationId)
        if (active !== undefined)
          throw new RuntimeStoreError('active_run_exists', 'conversation already has an active run', { conversationId: input.conversationId })
      }
      try {
        this.#db
          .prepare(
            `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at) VALUES (?, ?, ?, 'queued', 0, 'reconcile', 1, ?, ?)`
          )
          .run(id, input.conversationId ?? null, actorId, createdAt, createdAt)
      } catch (error) {
        if (isUniqueViolation(error)) {
          // A-04：同 id 冲突与「会话已有活动 run」区分，避免把重复 runId 误报为 active_run_exists。
          const sameId = this.#db.prepare('SELECT id FROM runtime_runs WHERE id = ?').get(id) as unknown as { id: string } | undefined
          if (sameId !== undefined) throw new RuntimeStoreError('conflict', 'run id already exists', { runId: id })
          throw new RuntimeStoreError('active_run_exists', 'conversation already has an active run', { conversationId: input.conversationId ?? '' })
        }
        throw error
      }
      const event = this.#emitEvent(id, 'run.status', createdAt, { status: 'queued', waitingCount: 0 })
      return { run: this.#runViewById(id), event }
    })
  }

  bindRunConversation(actorId: string, runId: string, conversationId: string, at: string): RunView {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(runId, 'runId')
    const updatedAt = requireTimestamp(at, 'at')
    return this.#write('bindRunConversation', { runId: id }, () => {
      const row = this.#rawOwnedRun(actorId, id)
      if (isRunTerminal(row.status as RunStatus)) throw new RuntimeStoreError('run_terminal', 'run is already terminal', { runId: id })
      const product = this.#assertSubmittable(actorId, conversationId)
      const conversation = product.id
      if (row.conversation_id === conversation) return this.#runViewFromRow(row)
      this.#rejectLegacyInWrite(id, 'bindRunConversation')
      const effectiveConversationId = row.conversation_id ?? this.#effectiveConversationIdForRun(actorId, id)
      if (effectiveConversationId !== undefined && effectiveConversationId !== conversation) {
        throw new RuntimeStoreError('invalid_input', 'run already belongs to a different conversation', { runId: id })
      }
      // H-01/B-9：绑定冲突走统一有效归属谓词；本 run 由 submission 映射时若为最早活动 run 则允许绑定，
      // 后续排队 run 不得反过来阻塞它激活。
      const earliestActive = this.#findEarliestActiveRunId(actorId, conversation)
      if (earliestActive !== undefined && earliestActive !== id) {
        throw new RuntimeStoreError('active_run_exists', 'conversation already has an active run', { conversationId: conversation })
      }
      let changed: { changes: number | bigint }
      try {
        changed = this.#db
          .prepare('UPDATE runtime_runs SET conversation_id = ?, updated_at = ? WHERE id = ? AND actor_id = ? AND conversation_id IS NULL')
          .run(conversation, updatedAt, id, actorId) as unknown as { changes: number | bigint }
      } catch (error) {
        if (isUniqueViolation(error))
          throw new RuntimeStoreError('active_run_exists', 'conversation already has an active run', { conversationId: conversation })
        throw error
      }
      if (changesOf(changed) !== 1) throw new RuntimeStoreError('conflict', 'run changed before conversation binding', { runId: id })
      return this.#runViewById(id)
    })
  }

  /**
   * M-01：带幂等键的提交受理。同事务完成 queued run 落库、用户输入条目与 submission 幂等记录；
   * 同会话已有活动 run 时 run 行的 conversation_id 暂存 NULL（绕过活动唯一索引），激活时再绑定。
   */
  acceptRunSubmission(input: AcceptRunSubmissionInput): AcceptRunSubmissionResult {
    const rawInput: unknown = input
    if (!isPlainObject(rawInput)) throw new RuntimeStoreError('invalid_input', 'run submission must be an object')
    const actorId = requireNonEmptyString(input.actorId, 'runSubmission.actorId')
    const idempotencyKey = requireNonEmptyString(input.idempotencyKey, 'runSubmission.idempotencyKey')
    const bodyDigest = requireNonEmptyString(input.bodyDigest, 'runSubmission.bodyDigest')
    const createdAt = requireTimestamp(input.createdAt, 'runSubmission.createdAt')
    return this.#write('acceptRunSubmission', {}, () => {
      const existing = this.findRunSubmission(actorId, idempotencyKey)
      if (existing !== undefined) {
        if (existing.bodyDigest !== bodyDigest) {
          throw new RuntimeStoreError('idempotency_key_conflict', 'idempotency key already used with a different body', { idempotencyKey })
        }
        return { replayed: true, submission: existing, run: this.getRun(actorId, existing.runId) }
      }
      const runId = requireId(input.runId, 'runId')
      const entryId = requireId(input.entryId, 'entry.id')
      if (typeof input.text !== 'string' || input.text.trim().length === 0) {
        throw new RuntimeStoreError('invalid_input', 'run submission text must be a non-empty string')
      }
      const conversationId = input.conversationId
      if (conversationId !== undefined) this.#assertSubmittable(actorId, conversationId)
      const sameId = this.#db.prepare('SELECT id FROM runtime_runs WHERE id = ?').get(runId) as unknown as { id: string } | undefined
      if (sameId !== undefined) throw new RuntimeStoreError('conflict', 'run id already exists', { runId })
      let storedConversationId: string | null = null
      let queuedBehindActive = false
      if (conversationId !== undefined) {
        const active = this.#findEarliestActiveRunId(actorId, conversationId)
        queuedBehindActive = active !== undefined
        storedConversationId = queuedBehindActive ? null : conversationId
      }
      try {
        this.#db
          .prepare(
            `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at) VALUES (?, ?, ?, 'queued', 0, 'reconcile', 1, ?, ?)`
          )
          .run(runId, storedConversationId, actorId, createdAt, createdAt)
      } catch (error) {
        if (isUniqueViolation(error))
          throw new RuntimeStoreError('active_run_exists', 'conversation already has an active run', { conversationId: conversationId ?? '' })
        throw error
      }
      this.#emitEvent(runId, 'run.status', createdAt, { status: 'queued', waitingCount: 0 })
      if (!queuedBehindActive) {
        const projectionConversationId = conversationId ?? `conv_local_${runId}`
        this.appendSessionEntry(actorId, {
          id: entryId,
          conversationId: projectionConversationId,
          createdAt,
          runId,
          kind: 'user_input',
          text: input.text,
        })
      }
      const submission = this.recordRunSubmission({
        actorId,
        idempotencyKey,
        bodyDigest,
        runId,
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(queuedBehindActive ? { inputText: input.text, entryId } : {}),
        createdAt,
      })
      return { replayed: false, submission, run: this.getRun(actorId, runId) }
    })
  }

  updateRunStatus(actorId: string, runId: string, input: UpdateRunStatusInput): UpdateRunStatusResult {
    const at = requireTimestamp(input.at, 'at')
    return this.#write('updateRunStatus', { runId }, () => {
      const current = this.#ownedRun(actorId, runId)
      if (!isRunStatus(input.status)) throw new RuntimeStoreError('invalid_input', 'run.status is invalid')
      const status: RunStatus = input.status
      if (!RUN_STATUSES.includes(status)) throw new RuntimeStoreError('invalid_input', 'run.status is invalid')
      if (isRunTerminal(current.status as RunStatus)) throw new RuntimeStoreError('run_terminal', 'run is already terminal', { runId })
      this.#rejectLegacyInWrite(runId, 'updateRunStatus')
      if (input.cancelRequestedAt !== undefined) requireTimestamp(input.cancelRequestedAt, 'cancelRequestedAt')
      const cancelAt = input.cancelRequestedAt ?? current.cancel_requested_at

      if (isRunTerminal(status)) {
        if (status !== 'failed' && input.failure !== undefined) {
          throw new RuntimeStoreError('invalid_input', 'failure is only allowed when status is failed')
        }
        if (status !== 'completed' && input.answer !== undefined) {
          throw new RuntimeStoreError('invalid_input', 'answer is only allowed when status is completed')
        }
        let failure: RunFailure | undefined
        if (status === 'failed') {
          if (!isPlainObject(input.failure)) throw new RuntimeStoreError('invalid_input', 'failed run requires failure{code,message,retryable}')
          const raw = input.failure
          const code = assertEnum(raw.code, ERROR_CODES, 'failure.code')
          if (typeof raw.message !== 'string' || raw.message.trim().length === 0) {
            throw new RuntimeStoreError('invalid_input', 'failure.message must be a non-empty string')
          }
          if (typeof raw.retryable !== 'boolean') throw new RuntimeStoreError('invalid_input', 'failure.retryable must be a boolean')
          if (code === 'OPERATION_OUTCOME_UNKNOWN' && raw.retryable !== false) {
            throw new RuntimeStoreError('invalid_input', 'OPERATION_OUTCOME_UNKNOWN failure must be retryable:false')
          }
          failure = { code, message: redactText(raw.message, this.#runRedaction(runId)), retryable: raw.retryable }
        }
        let answer: string | undefined
        if (status === 'completed' && input.answer !== undefined) {
          if (typeof input.answer !== 'string') throw new RuntimeStoreError('invalid_input', 'answer must be a string')
          answer = redactText(input.answer, this.#runRedaction(runId))
        }
        const unknownRow = this.#db
          .prepare(`SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND status = 'unknown'`)
          .get(runId) as unknown as { count: number }
        if (Number(unknownRow.count) > 0) {
          if (status === 'completed') {
            throw new RuntimeStoreError('run_blocked_by_unknown', 'run with unresolved unknown operation cannot complete', { runId })
          }
          if (status === 'failed' && (failure?.code !== 'OPERATION_OUTCOME_UNKNOWN' || failure.retryable !== false)) {
            throw new RuntimeStoreError(
              'run_blocked_by_unknown',
              'run with unresolved unknown operation can only fail as OPERATION_OUTCOME_UNKNOWN retryable:false',
              { runId }
            )
          }
        }
        if (status === 'completed') {
          const pendingOps = this.#db
            .prepare(
              `SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND status IN ('ready','dispatching','awaiting_input','awaiting_approval')`
            )
            .get(runId) as unknown as { count: number }
          const openWaits = this.#db.prepare(`SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'`).get(runId) as unknown as {
            count: number
          }
          if (Number(pendingOps.count) > 0 || Number(openWaits.count) > 0) {
            throw new RuntimeStoreError('run_blocked_by_pending_operation', 'run with pending operations or open waits cannot complete', { runId })
          }
        }
        if (status === 'cancelled') {
          const unknownCount = Number((unknownRow as { count: number }).count)
          if (unknownCount > 0) throw new RuntimeStoreError('run_blocked_by_unknown', 'run with unresolved unknown operation cannot be cancelled', { runId })
          const dispatching = this.#db
            .prepare(`SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND status = 'dispatching'`)
            .get(runId) as unknown as { count: number }
          if (Number(dispatching.count) > 0) {
            throw new RuntimeStoreError('run_blocked_by_pending_operation', 'run with a dispatching operation cannot be cancelled directly', { runId })
          }
        }
        const update = this.#db
          .prepare(
            `UPDATE runtime_runs SET status = ?, answer = ?, failure_code = ?, failure_message = ?, failure_retryable = ?, cancel_requested_at = ?, ended_at = ?, updated_at = ?
             WHERE id = ? AND actor_id = ? AND status NOT IN (${RUN_TERMINAL_STATUSES.map((value) => `'${value}'`).join(', ')})`
          )
          .run(
            status,
            answer ?? null,
            failure?.code ?? null,
            failure?.message ?? null,
            failure === undefined ? null : failure.retryable ? 1 : 0,
            cancelAt,
            at,
            at,
            runId,
            actorId
          )
        if (changesOf(update) !== 1) throw new RuntimeStoreError('run_terminal', 'run is already terminal', { runId })
        const payload: Record<string, unknown> = { status }
        if (status === 'completed' && answer !== undefined) payload.answer = answer
        if (failure !== undefined) payload.failure = failure
        if (cancelAt !== null) payload.cancelRequestedAt = cancelAt
        const event = this.#emitEvent(runId, 'run.finished', at, payload)
        this.#advanceCheckpointInWrite(runId, 'reconcile')
        return { run: this.#runViewById(runId), event }
      }

      if (input.failure !== undefined) throw new RuntimeStoreError('invalid_input', 'failure is only allowed when status is failed')
      if (input.answer !== undefined) throw new RuntimeStoreError('invalid_input', 'answer is only allowed when status is completed')
      const update = this.#db
        .prepare(
          `UPDATE runtime_runs SET status = ?, updated_at = ?, cancel_requested_at = ?,
             started_at = CASE WHEN started_at IS NULL AND ? = 'running' THEN ? ELSE started_at END
           WHERE id = ? AND actor_id = ? AND status NOT IN (${RUN_TERMINAL_STATUSES.map((value) => `'${value}'`).join(', ')})`
        )
        .run(status, at, cancelAt, status, at, runId, actorId)
      if (changesOf(update) !== 1) throw new RuntimeStoreError('run_terminal', 'run is already terminal', { runId })
      const waitingCount = this.#waitingCount(runId)
      const payload: Record<string, unknown> = { status, waitingCount }
      if (cancelAt !== null) payload.cancelRequestedAt = cancelAt
      const event = this.#emitEvent(runId, 'run.status', at, payload)
      this.#advanceCheckpointInWrite(runId, status === 'waiting' ? 'wait' : 'reconcile')
      return { run: this.#runViewById(runId), event }
    })
  }

  getRun(actorId: string, runId: string): RunView {
    return this.#read(() => {
      const row = this.#ownedRun(actorId, runId)
      return this.#runViewFromRow(row)
    })
  }

  requestCancel(actorId: string, runId: string, at: string): CancelRunResult {
    const atText = requireTimestamp(at, 'at')
    return this.#write('requestCancel', { runId }, () => {
      const run = this.#ownedRun(actorId, runId)
      if (isRunTerminal(run.status as RunStatus)) throw new RuntimeStoreError('run_finished', 'run is already finished', { runId })
      const alreadyRequested = run.cancel_requested_at !== null
      const effectiveAt = alreadyRequested ? (run.cancel_requested_at as string) : atText
      if (this.#checkpointPhaseRaw(runId) === null) {
        if (alreadyRequested) {
          return { run: this.#runViewById(runId), accepted: true as const, cancelRequestedAt: effectiveAt, events: [] }
        }
        throw new RuntimeStoreError('run_finished', 'legacy run is frozen for local reconciliation only', { runId })
      }
      const events: RunEvent[] = []
      const openWaits = this.#db
        .prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE run_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC`)
        .all(runId) as unknown as WaitRow[]
      for (const wait of openWaits) {
        const closed = this.#db
          .prepare(`UPDATE runtime_waits SET status = 'cancelled', resolved_at = ? WHERE id = ? AND run_id = ? AND status = 'open'`)
          .run(effectiveAt, wait.id, runId)
        if (changesOf(closed) !== 1) throw new RuntimeStoreError('conflict', 'wait changed before cancellation', { runId, waitId: wait.id })
        events.push(this.#emitEvent(runId, 'wait.closed', effectiveAt, { wait: this.#waitViewById(wait.id) }))
      }
      const cancelableStatuses = new Set(['awaiting_input', 'awaiting_approval', 'ready'])
      const terminalResultStatuses = new Set(['succeeded', 'failed', 'rejected', 'expired', 'cancelled'])
      const allOps = this.#db
        .prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`)
        .all(runId, actorId) as unknown as OperationRow[]
      const opsById = new Map(allOps.map((op) => [op.id, op]))
      // B-10/H-01/H-02：取消投影只认同一 run 已持久化的 assistant 工具调用锚点（operationId + 规范 toolCallId 同值绑定），
      // 并按 assistant anchor 的 toolCalls 原序配对；终态但缺结果的已成对调用补写对应真实结果。
      const assistantAnchors = this.#db
        .prepare(
          `SELECT id, conversation_id, assistant_tool_calls FROM runtime_session_entries
           WHERE actor_id = ? AND run_id = ? AND kind = 'assistant_message' AND assistant_tool_calls IS NOT NULL
           ORDER BY seq ASC`
        )
        .all(actorId, runId) as unknown as Array<{ id: string; conversation_id: string; assistant_tool_calls: string }>
      const existingResultStatement = this.#db.prepare(
        `SELECT 1 AS found FROM runtime_session_entries
         WHERE actor_id = ? AND run_id = ? AND kind = 'tool_result' AND tool_operation_id = ? LIMIT 1`
      )
      const cancelOperation = (op: OperationRow): void => {
        const updated = this.#db
          .prepare(
            `UPDATE runtime_operations SET status = 'cancelled', outcome_kind = 'cancelled', outcome_outbound = 0, outcome_code = NULL, outcome_reason = NULL,
               outcome_retryable = NULL, outcome_audit_id = NULL, outcome_decision_id = NULL, outcome_wait_id = NULL, outcome_result_summary = NULL,
               outcome_result_chart = NULL, outcome_elapsed_ms = NULL, outcome_wait_ms = NULL, current_wait_id = NULL, updated_at = ?
             WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ?`
          )
          .run(effectiveAt, op.id, runId, actorId, op.status)
        if (changesOf(updated) !== 1) throw new RuntimeStoreError('conflict', 'operation changed before cancellation', { runId, operationId: op.id })
        opsById.set(op.id, { ...op, status: 'cancelled', outcome_kind: 'cancelled', outcome_outbound: 0 })
        events.push(this.#emitEvent(runId, 'operation.updated', effectiveAt, { operation: this.#operationViewById(op.id) }))
      }
      const appendResultIfMissing = (op: OperationRow, conversationId: string): void => {
        if (op.tool_call_id === null) return
        const existingResult = existingResultStatement.get(actorId, runId, op.id) as unknown as { found: number } | undefined
        if (existingResult !== undefined) return
        let draft: SessionEntryDraft
        if (op.status === 'cancelled') {
          draft = {
            id: `entry_cancel_${randomUUID()}`,
            conversationId,
            createdAt: effectiveAt,
            runId,
            kind: 'tool_result',
            operationId: op.id,
            status: 'cancelled',
            text: '已取消，未执行',
            truncated: false,
            isError: true,
            code: 'RUN_CANCELLED',
          }
        } else if (op.status === 'rejected') {
          draft = {
            id: `entry_cancel_${randomUUID()}`,
            conversationId,
            createdAt: effectiveAt,
            runId,
            kind: 'tool_result',
            operationId: op.id,
            status: 'rejected',
            text: JSON.stringify({ outcome: 'rejected', outbound: false, reason: 'USER_REJECTED' }),
            truncated: false,
            isError: true,
            code: 'USER_REJECTED',
          }
        } else if (op.status === 'expired') {
          draft = {
            id: `entry_cancel_${randomUUID()}`,
            conversationId,
            createdAt: effectiveAt,
            runId,
            kind: 'tool_result',
            operationId: op.id,
            status: 'expired',
            text: JSON.stringify({ outcome: 'expired', outbound: false, reason: 'WAIT_EXPIRED' }),
            truncated: false,
            isError: true,
          }
        } else if (op.status === 'succeeded') {
          const outcome = outcomeFromRow(op)
          const summary = outcome?.kind === 'succeeded' ? outcome.result?.summary : undefined
          const chart = outcome?.kind === 'succeeded' ? outcome.result?.chart : undefined
          draft = {
            id: `entry_terminal_${randomUUID()}`,
            conversationId,
            createdAt: effectiveAt,
            runId,
            kind: 'tool_result',
            operationId: op.id,
            status: 'succeeded',
            text: summary ?? JSON.stringify({ outcome: 'succeeded', outbound: true }),
            truncated: false,
            isError: false,
            ...(chart === undefined ? {} : { chart }),
          }
        } else if (op.status === 'failed') {
          const outcome = outcomeFromRow(op)
          if (outcome?.kind === 'failed') {
            draft = {
              id: `entry_terminal_${randomUUID()}`,
              conversationId,
              createdAt: effectiveAt,
              runId,
              kind: 'tool_result',
              operationId: op.id,
              status: 'failed',
              text: JSON.stringify({ outcome: 'failed', outbound: outcome.outbound, reason: outcome.reason, code: outcome.code }),
              truncated: false,
              isError: true,
              code: outcome.code,
            }
          } else {
            draft = {
              id: `entry_terminal_${randomUUID()}`,
              conversationId,
              createdAt: effectiveAt,
              runId,
              kind: 'tool_result',
              operationId: op.id,
              status: 'failed',
              text: JSON.stringify({ outcome: 'failed', outbound: false }),
              truncated: false,
              isError: true,
            }
          }
        } else {
          return
        }
        const appended = this.#appendEntryInWrite(actorId, draft)
        events.push(...appended.events)
      }
      const handledOpIds = new Set<string>()
      for (const row of assistantAnchors) {
        if (run.conversation_id !== null && row.conversation_id !== run.conversation_id) continue
        let toolCalls: unknown
        try {
          toolCalls = JSON.parse(row.assistant_tool_calls) as unknown
        } catch {
          continue
        }
        if (!Array.isArray(toolCalls)) continue
        for (const call of toolCalls) {
          if (!isPlainObject(call) || typeof call.operationId !== 'string' || typeof call.toolCallId !== 'string') continue
          const op = opsById.get(call.operationId)
          if (op === undefined || handledOpIds.has(op.id)) continue
          if (op.tool_call_id === null || op.tool_call_id !== call.toolCallId) continue
          handledOpIds.add(op.id)
          if (cancelableStatuses.has(op.status)) {
            cancelOperation(op)
            appendResultIfMissing(opsById.get(op.id) ?? op, row.conversation_id)
          } else if (terminalResultStatuses.has(op.status)) {
            appendResultIfMissing(op, row.conversation_id)
          }
        }
      }
      for (const op of allOps) {
        if (handledOpIds.has(op.id) || !cancelableStatuses.has(op.status)) continue
        cancelOperation(op)
      }
      if (alreadyRequested) {
        return { run: this.#runViewById(runId), accepted: true as const, cancelRequestedAt: effectiveAt, events }
      }
      const update = this.#db
        .prepare(`UPDATE runtime_runs SET cancel_requested_at = ?, updated_at = ? WHERE id = ? AND actor_id = ? AND cancel_requested_at IS NULL`)
        .run(effectiveAt, effectiveAt, runId, actorId)
      if (changesOf(update) !== 1) throw new RuntimeStoreError('conflict', 'run changed before cancellation', { runId })
      const waitingCount = this.#waitingCount(runId)
      const runAfter = this.#runViewById(runId)
      events.push(this.#emitEvent(runId, 'run.status', effectiveAt, { status: runAfter.status, waitingCount, cancelRequestedAt: effectiveAt }))
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      return { run: runAfter, accepted: true as const, cancelRequestedAt: effectiveAt, events }
    })
  }

  listActiveRuns(): readonly RunView[] {
    return this.#read(() => {
      const rows = this.#db
        .prepare(
          `SELECT ${RUN_COLS} FROM runtime_runs WHERE status NOT IN (${RUN_TERMINAL_STATUSES.map((value) => `'${value}'`).join(', ')}) ORDER BY created_at ASC, rowid ASC`
        )
        .all() as unknown as RunRow[]
      return rows.map((row) => this.#runViewFromRow(row))
    })
  }

  /** A04-2：读取 Run 检查点（内部；旧 NULL-phase 行 phase=null）。 */
  getCheckpoint(actorId: string, runId: string): RunCheckpointView {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(runId, 'runId')
    return this.#read(() => {
      this.#ownedRun(actorId, id)
      return this.#readCheckpointRow(id)
    })
  }

  /** A04-2：按持久受理顺序（created_at ASC, rowid ASC）列出全部非终态 Run 的检查点与有效会话。 */
  listCheckpointRuns(): readonly CheckpointRunView[] {
    return this.#read(() => {
      const rows = this.#db
        .prepare(
          `SELECT r.id AS run_id, r.actor_id AS actor_id, r.status AS status, r.checkpoint_phase AS checkpoint_phase,
                  r.checkpoint_revision AS checkpoint_revision, r.created_at AS created_at,
                  COALESCE(
                    r.conversation_id,
                    (SELECT s.conversation_id FROM runtime_run_submissions s
                      WHERE s.run_id = r.id AND s.actor_id = r.actor_id AND s.conversation_id IS NOT NULL
                      ORDER BY s.created_at ASC, s.rowid ASC LIMIT 1)
                  ) AS effective_conversation_id
           FROM runtime_runs r
           WHERE r.status NOT IN (${RUN_TERMINAL_STATUSES.map((value) => `'${value}'`).join(', ')})
           ORDER BY r.created_at ASC, r.rowid ASC`
        )
        .all() as unknown as Array<{
        run_id: string
        actor_id: string
        status: RunStatus
        checkpoint_phase: string | null
        checkpoint_revision: number
        created_at: string
        effective_conversation_id: string | null
      }>
      return rows.map((row) => ({
        runId: row.run_id,
        actorId: row.actor_id,
        status: row.status,
        phase: row.checkpoint_phase,
        revision: Number(row.checkpoint_revision),
        ...(row.effective_conversation_id === null ? {} : { effectiveConversationId: row.effective_conversation_id }),
        createdAt: row.created_at,
      }))
    })
  }

  /** A04-2：以 revision 为条件的持久领取 CAS；成功时 revision+1（不改变 phase，不改旧 NULL-phase 行）。 */
  claimCheckpoint(actorId: string, runId: string, expectedRevision: number): ClaimCheckpointResult {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(runId, 'runId')
    const expected = requireNonNegativeInteger(expectedRevision, 'expectedRevision')
    return this.#write('claimCheckpoint', { runId: id }, () => {
      this.#ownedRun(actorId, id)
      const terminalList = RUN_TERMINAL_STATUSES.map((value) => `'${value}'`).join(', ')
      const update = this.#db
        .prepare(
          `UPDATE runtime_runs SET checkpoint_revision = checkpoint_revision + 1
           WHERE id = ? AND actor_id = ? AND checkpoint_revision = ? AND checkpoint_phase IS NOT NULL
             AND checkpoint_phase <> 'terminal' AND status NOT IN (${terminalList})`
        )
        .run(id, actorId, expected)
      return { claimed: changesOf(update) === 1, checkpoint: this.#readCheckpointRow(id) }
    })
  }

  #readCheckpointRow(runId: string): RunCheckpointView {
    const row = this.#db.prepare('SELECT checkpoint_phase, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId) as unknown as
      { checkpoint_phase: string | null; checkpoint_revision: number } | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'run not found', { runId })
    return { phase: row.checkpoint_phase, revision: Number(row.checkpoint_revision) }
  }

  /** 旧 NULL-phase 行（phase===null）在 A04-2 中只允许受限本地对账写入。 */
  #checkpointPhaseRaw(runId: string): string | null {
    const row = this.#db.prepare('SELECT checkpoint_phase FROM runtime_runs WHERE id = ?').get(runId) as unknown as
      { checkpoint_phase: string | null } | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'run not found', { runId })
    return row.checkpoint_phase
  }

  #rejectLegacyInWrite(runId: string, context: string): void {
    if (this.#checkpointPhaseRaw(runId) === null) {
      throw new RuntimeStoreError('run_finished', `legacy run is frozen for local reconciliation only (${context})`, { runId })
    }
  }

  /**
   * 与触发事实同事务推进检查点：按事务后事实统一计算（终态→terminal；存在 open wait/awaiting 操作→wait；否则 fallback）。
   * 仅作用于 checkpoint_phase 非 NULL 的新生命周期行；旧 NULL-phase 行永不晋升。revision 每次实际变化单调 +1。
   */
  #advanceCheckpointInWrite(runId: string, fallback: 'reconcile' | 'wait' | 'dispatch'): void {
    const current = this.#readCheckpointRow(runId)
    if (current.phase === null) return
    const run = this.#db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as unknown as { status: string }
    let next: string
    if (isRunTerminal(run.status as RunStatus)) {
      next = 'terminal'
    } else {
      const openWait = this.#db.prepare("SELECT 1 AS found FROM runtime_waits WHERE run_id = ? AND status = 'open' LIMIT 1").get(runId)
      const awaitingOp = this.#db
        .prepare("SELECT 1 AS found FROM runtime_operations WHERE run_id = ? AND status IN ('awaiting_input','awaiting_approval') LIMIT 1")
        .get(runId)
      next = openWait !== undefined || awaitingOp !== undefined ? 'wait' : fallback
    }
    this.#db
      .prepare('UPDATE runtime_runs SET checkpoint_phase = ?, checkpoint_revision = checkpoint_revision + 1 WHERE id = ? AND checkpoint_phase IS NOT NULL')
      .run(next, runId)
  }

  getRunSnapshot(actorId: string, runId: string): RunSnapshot {
    return this.#read(() => {
      const row = this.#ownedRun(actorId, runId)
      const run = this.#runViewFromRow(row)
      const waitRows = this.#db
        .prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`)
        .all(runId, actorId) as unknown as WaitRow[]
      const opRows = this.#db
        .prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`)
        .all(runId, actorId) as unknown as OperationRow[]
      return {
        run,
        waits: waitRows.map(waitView),
        operations: opRows.map(operationView),
        lastEventSeq: run.lastEventSeq,
      }
    })
  }

  listWaits(actorId: string, runId: string): readonly WaitView[] {
    return this.#read(() => {
      this.#ownedRun(actorId, runId)
      const rows = this.#db
        .prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`)
        .all(runId, actorId) as unknown as WaitRow[]
      return rows.map(waitView)
    })
  }

  listOperations(actorId: string, runId: string): readonly OperationView[] {
    return this.#read(() => {
      this.#ownedRun(actorId, runId)
      const rows = this.#db
        .prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`)
        .all(runId, actorId) as unknown as OperationRow[]
      return rows.map(operationView)
    })
  }

  // ------------------------------------------------------------------ operations

  #createOperationInWrite(actorId: string, input: CreateOperationInput): { operation: OperationView; event: RunEvent } {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(input.id, 'operation.id')
    const runId = requireId(input.runId, 'runId')
    const createdAt = requireTimestamp(input.createdAt, 'createdAt')
    const toolName = requireNonEmptyString(input.toolName, 'toolName')
    const toolKind = assertEnum(input.toolKind, TOOL_KINDS, 'toolKind')
    const toolCallId = input.toolCallId === undefined ? null : requireToolCallId(input.toolCallId)
    const riskLevel = input.riskLevel === undefined ? undefined : assertEnum(input.riskLevel, RISK_LEVELS, 'riskLevel')
    const status = input.status ?? 'ready'
    if (status !== 'ready' && status !== 'awaiting_input' && status !== 'awaiting_approval') {
      throw new RuntimeStoreError('invalid_input', 'initial operation status must be ready|awaiting_input|awaiting_approval')
    }
    if (!isPlainObject(input.argsRaw)) throw new RuntimeStoreError('invalid_input', 'argsRaw must be a plain object')
    assertNoForbiddenKeys(input.argsRaw, 'argsRaw')
    if (input.argsSummary !== undefined) {
      if (!isPlainObject(input.argsSummary)) throw new RuntimeStoreError('invalid_input', 'argsSummary must be a plain object')
      assertNoForbiddenKeys(input.argsSummary, 'argsSummary')
    }
    const secretPaths = normalizeSecretPaths(input.secretFieldPaths)
    const redaction = composeRedaction(input.redaction, secretPaths, [input.argsRaw, input.argsSummary])
    const argsSummary = input.argsSummary === undefined ? deriveArgsSummary(input.argsRaw, redaction) : deriveArgsSummary(input.argsSummary, redaction)
    const argsDigest = input.argsDigest === undefined ? null : requireNonEmptyString(input.argsDigest, 'argsDigest')
    const run = this.#ownedRun(actorId, runId)
    if (isRunTerminal(run.status as RunStatus)) throw new RuntimeStoreError('run_terminal', 'cannot add operation to a terminal run', { runId })
    this.#rejectLegacyInWrite(runId, 'createOperation')
    try {
      this.#db
        .prepare(
          `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, args_summary, args_digest, execution_args, secret_fields, tool_call_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          runId,
          actorId,
          toolName,
          toolKind,
          riskLevel ?? null,
          status,
          JSON.stringify(argsSummary),
          argsDigest,
          JSON.stringify(input.argsRaw),
          JSON.stringify(secretPaths),
          toolCallId,
          createdAt,
          createdAt
        )
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new RuntimeStoreError('conflict', 'operation id or toolCallId already exists in this run', {
          runId,
          ...(toolCallId === null ? {} : { toolCallId }),
        })
      }
      throw error
    }
    const operation = this.#operationViewById(id)
    const event = this.#emitEvent(runId, 'operation.updated', createdAt, { operation })
    return { operation, event }
  }

  createOperation(actorId: string, input: CreateOperationInput): { operation: OperationView; event: RunEvent } {
    return this.#write('createOperation', { runId: input.runId, operationId: input.id }, () => this.#createOperationInWrite(actorId, input))
  }

  getOperation(actorId: string, runId: string, operationId: string): OperationView {
    return this.#read(() => operationView(this.#ownedOperation(actorId, runId, operationId)))
  }

  /** 内部专用：原始执行入参（可能含 secret 表单值）。永不进 DTO/事件/审计/日志。 */
  readOperationExecutionArgs(actorId: string, runId: string, operationId: string): Record<string, unknown> {
    return this.#read(() => {
      this.#ownedOperation(actorId, runId, operationId)
      const row = this.#db
        .prepare('SELECT execution_args FROM runtime_operations WHERE id = ? AND run_id = ? AND actor_id = ?')
        .get(operationId, runId, actorId) as unknown as { execution_args: string } | undefined
      if (row === undefined) throw new RuntimeStoreError('not_found', 'operation not found', { runId, operationId })
      const parsed = JSON.parse(row.execution_args) as unknown
      if (!isPlainObject(parsed)) throw new RuntimeStoreError('invalid_input', 'stored execution args are invalid')
      return parsed
    })
  }

  /** 内部安全：汇总该 run 全部操作的脱敏选项（仅返回掩码键/值，不返回原始入参）。 */
  readRunRedaction(actorId: string, runId: string): RedactionMaskOptions {
    return this.#read(() => {
      this.#ownedRun(actorId, runId)
      return this.#runRedaction(runId)
    })
  }

  claimOperation(actorId: string, runId: string, operationId: string, at: string): { operation: OperationView; event: RunEvent } {
    const atText = requireTimestamp(at, 'at')
    return this.#write('claimOperation', { runId, operationId }, () => {
      const run = this.#ownedRun(actorId, runId)
      this.#rejectLegacyInWrite(runId, 'claimOperation')
      const op = this.#ownedOperation(actorId, runId, operationId)
      if (op.status !== 'ready') {
        throw new RuntimeStoreError('operation_not_dispatchable', 'operation is not ready to claim', { runId, operationId })
      }
      if (run.cancel_requested_at !== null) {
        throw new RuntimeStoreError('operation_not_dispatchable', 'run cancellation was accepted; operation cannot be claimed', { runId, operationId })
      }
      if (run.status !== 'running' && run.status !== 'waiting') {
        throw new RuntimeStoreError('operation_not_dispatchable', 'run is not executable for claiming an operation', { runId, operationId })
      }
      // B1：领取执行把 run 置 running 与 op→dispatching 放在同一个 #write 事务里。
      const runEvent =
        run.status === 'waiting'
          ? (() => {
              const updateRun = this.#db
                .prepare(
                  `UPDATE runtime_runs SET status = 'running', updated_at = ?, started_at = COALESCE(started_at, ?)
                   WHERE id = ? AND actor_id = ? AND status = 'waiting' AND cancel_requested_at IS NULL`
                )
                .run(atText, atText, runId, actorId)
              if (changesOf(updateRun) !== 1)
                throw new RuntimeStoreError('operation_not_dispatchable', 'run state changed before claim', { runId, operationId })
              return this.#emitEvent(runId, 'run.status', atText, { status: 'running', waitingCount: this.#waitingCount(runId) })
            })()
          : undefined
      // 原子 CAS：只命中 ready，且 run 仍非终态；dispatching/unknown 永不可回到 ready。
      const update = this.#db
        .prepare(
          `UPDATE runtime_operations SET status = 'dispatching', updated_at = ?
           WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'ready'
             AND EXISTS (SELECT 1 FROM runtime_runs r WHERE r.id = runtime_operations.run_id AND r.actor_id = ? AND r.status = 'running' AND r.cancel_requested_at IS NULL)`
        )
        .run(atText, operationId, runId, actorId, actorId)
      if (changesOf(update) !== 1) {
        throw new RuntimeStoreError('operation_not_dispatchable', 'operation was not claimed', { runId, operationId })
      }
      const operation = this.#operationViewById(operationId)
      const event = this.#emitEvent(runId, 'operation.updated', atText, { operation })
      void runEvent
      this.#advanceCheckpointInWrite(runId, 'dispatch')
      return { operation, event }
    })
  }

  #outcomeColumns(
    outcome: OperationOutcome,
    result?: OperationResultView,
    redaction?: RedactionMaskOptions
  ): {
    kind: string
    outbound: number
    code: string | null
    reason: string | null
    retryable: number | null
    auditId: string | null
    decisionId: string | null
    waitId: string | null
    resultSummary: string | null
    resultChart: string | null
    elapsedMs: number | null
    waitMs: number | null
  } {
    if (!isPlainObject(outcome) || typeof outcome.kind !== 'string') throw new RuntimeStoreError('invalid_input', 'outcome must be an object with kind')
    const empty = {
      code: null as string | null,
      reason: null as string | null,
      retryable: null as number | null,
      auditId: null as string | null,
      decisionId: null as string | null,
      waitId: null as string | null,
      resultSummary: null as string | null,
      resultChart: null as string | null,
      elapsedMs: null as number | null,
      waitMs: null as number | null,
    }
    if (outcome.kind !== 'succeeded' && result !== undefined) {
      throw new RuntimeStoreError('invalid_input', 'result is only allowed for succeeded outcomes')
    }
    switch (outcome.kind) {
      case 'succeeded': {
        if (outcome.outbound !== true) throw new RuntimeStoreError('invalid_input', 'succeeded outcome requires outbound:true')
        let resultSummary: string | null = null
        let resultChart: string | null = null
        let elapsedMs: number | null = null
        let waitMs: number | null = null
        if (result !== undefined) {
          if (!isPlainObject(result)) throw new RuntimeStoreError('invalid_input', 'result must be an object')
          if (result.summary !== undefined) {
            if (typeof result.summary !== 'string') throw new RuntimeStoreError('invalid_input', 'result.summary must be a string')
            resultSummary = sanitizeMaskedSummary(result.summary, redaction).text
          }
          if (result.chart !== undefined) {
            const chart = sanitizeMaskedChart(result.chart as ToolChartPayload, redaction)
            resultChart = chart === undefined ? null : JSON.stringify(chart)
          }
          if (result.elapsedMs !== undefined) elapsedMs = requireNonNegativeInteger(result.elapsedMs, 'result.elapsedMs')
          if (result.waitMs !== undefined) waitMs = requireNonNegativeInteger(result.waitMs, 'result.waitMs')
        }
        return {
          ...empty,
          kind: 'succeeded',
          outbound: 1,
          auditId: outcome.auditId === undefined ? null : requireNonEmptyString(outcome.auditId, 'outcome.auditId'),
          resultSummary,
          resultChart,
          elapsedMs,
          waitMs,
        }
      }
      case 'failed': {
        if (typeof outcome.outbound !== 'boolean') throw new RuntimeStoreError('invalid_input', 'failed outcome requires outbound boolean')
        const code = assertEnum(outcome.code, ERROR_CODES, 'outcome.code')
        if (code === 'OPERATION_OUTCOME_UNKNOWN') {
          throw new RuntimeStoreError('invalid_input', 'OPERATION_OUTCOME_UNKNOWN cannot be recorded as a failed operation outcome')
        }
        const reason = requireNonEmptyString(outcome.reason, 'outcome.reason')
        if (typeof outcome.retryable !== 'boolean') throw new RuntimeStoreError('invalid_input', 'failed outcome requires retryable boolean')
        return {
          ...empty,
          kind: 'failed',
          outbound: outcome.outbound ? 1 : 0,
          code,
          reason: redactText(reason, redaction),
          retryable: outcome.retryable ? 1 : 0,
          auditId: outcome.auditId === undefined ? null : requireNonEmptyString(outcome.auditId, 'outcome.auditId'),
        }
      }
      case 'rejected': {
        if (outcome.outbound !== false) throw new RuntimeStoreError('invalid_input', 'rejected outcome requires outbound:false')
        return { ...empty, kind: 'rejected', outbound: 0, decisionId: requireNonEmptyString(outcome.decisionId, 'outcome.decisionId') }
      }
      case 'expired': {
        if (outcome.outbound !== false) throw new RuntimeStoreError('invalid_input', 'expired outcome requires outbound:false')
        return { ...empty, kind: 'expired', outbound: 0, waitId: requireNonEmptyString(outcome.waitId, 'outcome.waitId') }
      }
      case 'cancelled': {
        if (outcome.outbound !== false) throw new RuntimeStoreError('invalid_input', 'cancelled outcome requires outbound:false')
        return { ...empty, kind: 'cancelled', outbound: 0 }
      }
      case 'unknown': {
        if (outcome.outbound !== true) throw new RuntimeStoreError('invalid_input', 'unknown outcome requires outbound:true')
        if (outcome.reason !== 'transport_lost' && outcome.reason !== 'recovery_unconfirmed' && outcome.reason !== 'response_unverifiable') {
          throw new RuntimeStoreError('invalid_input', 'unknown outcome reason is invalid')
        }
        return {
          ...empty,
          kind: 'unknown',
          outbound: 1,
          reason: outcome.reason,
          auditId: outcome.auditId === undefined ? null : requireNonEmptyString(outcome.auditId, 'outcome.auditId'),
        }
      }
      default:
        throw new RuntimeStoreError('invalid_input', `unsupported outcome kind: ${String((outcome as { kind?: unknown }).kind)}`)
    }
  }

  #writeOutcome(
    operationId: string,
    runId: string,
    actorId: string,
    expectedStatus: string,
    outcome: OperationOutcome,
    result: OperationResultView | undefined,
    at: string,
    redaction?: RedactionMaskOptions
  ): void {
    const cols = this.#outcomeColumns(outcome, result, redaction)
    const update = this.#db
      .prepare(
        `UPDATE runtime_operations SET status = ?, outcome_kind = ?, outcome_outbound = ?, outcome_code = ?, outcome_reason = ?, outcome_retryable = ?,
           outcome_audit_id = ?, outcome_decision_id = ?, outcome_wait_id = ?, outcome_result_summary = ?, outcome_result_chart = ?,
           outcome_elapsed_ms = ?, outcome_wait_ms = ?, current_wait_id = CASE WHEN ? IN ('succeeded','failed','rejected','expired','cancelled','unknown') THEN NULL ELSE current_wait_id END,
           updated_at = ?
         WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ?`
      )
      .run(
        cols.kind,
        cols.kind,
        cols.outbound,
        cols.code,
        cols.reason,
        cols.retryable,
        cols.auditId,
        cols.decisionId,
        cols.waitId,
        cols.resultSummary,
        cols.resultChart,
        cols.elapsedMs,
        cols.waitMs,
        cols.kind,
        at,
        operationId,
        runId,
        actorId,
        expectedStatus
      )
    if (changesOf(update) !== 1) {
      throw new RuntimeStoreError('operation_not_settleable', 'operation state changed before settlement', { runId, operationId })
    }
  }

  settleOperation(actorId: string, runId: string, operationId: string, input: SettleOperationInput): { operation: OperationView; event: RunEvent } {
    const at = requireTimestamp(input.at, 'at')
    return this.#write('settleOperation', { runId, operationId }, () => {
      const run = this.#ownedRun(actorId, runId)
      if (isRunTerminal(run.status as RunStatus)) {
        throw new RuntimeStoreError('run_terminal', 'cannot settle an operation on a terminal run', { runId, operationId })
      }
      const op = this.#ownedOperation(actorId, runId, operationId)
      if (op.status === 'unknown') {
        throw new RuntimeStoreError('operation_unknown_state', 'unknown operation can only be resolved from recorded evidence', { runId, operationId })
      }
      if (op.status !== 'dispatching') {
        throw new RuntimeStoreError('operation_not_settleable', 'only a dispatching operation can be settled', { runId, operationId })
      }
      if (this.#checkpointPhaseRaw(runId) === null) {
        const legacyOutcome = input.outcome as unknown as {
          readonly kind?: unknown
          readonly outbound?: unknown
          readonly reason?: unknown
          readonly code?: unknown
        }
        const allowed =
          (legacyOutcome.kind === 'succeeded' && legacyOutcome.outbound === true) ||
          (legacyOutcome.kind === 'failed' && legacyOutcome.outbound === true && legacyOutcome.code !== 'OPERATION_OUTCOME_UNKNOWN') ||
          (legacyOutcome.kind === 'unknown' && legacyOutcome.outbound === true && legacyOutcome.reason === 'recovery_unconfirmed')
        if (!allowed || input.followUpEvent !== undefined) {
          throw new RuntimeStoreError(
            'invalid_input',
            'legacy dispatching settlement only accepts evidence-based succeeded/failed or recovery_unconfirmed unknown',
            {
              runId,
              operationId,
            }
          )
        }
        if (legacyOutcome.kind !== 'unknown') {
          const evidence = this.#db
            .prepare(`SELECT 1 AS found FROM runtime_tool_evidence WHERE run_id = ? AND operation_id = ? AND input_version = ? AND kind = 'recovery' LIMIT 1`)
            .get(runId, operationId, op.input_version)
          if (evidence === undefined) {
            throw new RuntimeStoreError('evidence_required', 'legacy dispatching settlement requires persisted recovery evidence', { runId, operationId })
          }
        }
      }
      const redaction = this.#operationRedaction(operationId, input.redaction, [input.outcome, input.result])
      this.#writeOutcome(operationId, runId, actorId, 'dispatching', input.outcome, input.result, at, redaction)
      const operation = this.#operationViewById(operationId)
      const event = this.#emitEvent(runId, 'operation.updated', at, { operation })
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      let followUpEvent: RunEvent | undefined
      if (input.followUpEvent !== undefined) {
        if (input.followUpEvent.type !== 'ui.navigate.issued' || input.outcome.kind !== 'succeeded' || op.tool_kind !== 'ui.location') {
          throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued is only valid for a succeeded ui.location operation')
        }
        const payload = input.followUpEvent.payload as unknown
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
          throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued payload must be an object')
        }
        const record = payload as Record<string, unknown>
        const allowedKeys = new Set(['operationId', 'toolCallId', 'route', 'query'])
        for (const key of Object.keys(record)) {
          if (!allowedKeys.has(key)) throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued payload contains an unexpected field')
        }
        if (record.operationId !== operationId) {
          throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued payload operationId does not match the settled operation')
        }
        const expectedToolCallId = op.tool_call_id ?? undefined
        if (record.toolCallId !== expectedToolCallId) {
          throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued payload toolCallId does not match the settled operation')
        }
        if (typeof record.route !== 'string' || record.route.length === 0) {
          throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued payload requires a route')
        }
        if (record.query !== undefined) {
          if (typeof record.query !== 'object' || record.query === null || Array.isArray(record.query)) {
            throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued payload query must be a plain object')
          }
          for (const [key, value] of Object.entries(record.query as Record<string, unknown>)) {
            if (key.length === 0 || !(typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) {
              throw new RuntimeStoreError('invalid_input', 'ui.navigate.issued payload query values must be strings or finite numbers')
            }
          }
        }
        followUpEvent = this.#emitEvent(runId, 'ui.navigate.issued', at, payload)
      }
      return followUpEvent === undefined ? { operation, event } : { operation, event, followUpEvent }
    })
  }

  resolveUnknownOperation(
    actorId: string,
    runId: string,
    operationId: string,
    input: ResolveUnknownOperationInput
  ): { operation: OperationView; event: RunEvent } {
    const at = requireTimestamp(input.at, 'at')
    const evidenceId = requireId(input.evidenceId, 'evidenceId')
    return this.#write('resolveUnknownOperation', { runId, operationId }, () => {
      this.#ownedRun(actorId, runId)
      this.#rejectLegacyInWrite(runId, 'resolveUnknownOperation')
      const op = this.#ownedOperation(actorId, runId, operationId)
      if (op.status !== 'unknown') {
        throw new RuntimeStoreError('operation_not_settleable', 'only an unknown operation can be resolved from evidence', { runId, operationId })
      }
      // §5.5 #4：unknown 只能凭确定证据补记为 succeeded(outbound:true) 或 failed(outbound:true)（非 OPERATION_OUTCOME_UNKNOWN）。
      const candidate = input.outcome as { readonly kind?: unknown; readonly outbound?: unknown; readonly code?: unknown } | undefined
      const kind = candidate?.kind
      if (kind !== 'succeeded' && kind !== 'failed') {
        throw new RuntimeStoreError('invalid_input', 'evidence resolution only accepts succeeded or failed(outbound:true) outcomes')
      }
      if (candidate?.outbound !== true) {
        throw new RuntimeStoreError('invalid_input', 'evidence resolution requires an outbound:true outcome')
      }
      if (kind === 'failed' && candidate.code === 'OPERATION_OUTCOME_UNKNOWN') {
        throw new RuntimeStoreError('invalid_input', 'OPERATION_OUTCOME_UNKNOWN cannot be recorded as a failed operation outcome')
      }
      const evidence = this.#db
        .prepare(
          'SELECT id, run_id, operation_id, input_version, kind, ok, outbound, summary, chart_json, elapsed_ms, wait_ms, created_at FROM runtime_tool_evidence WHERE id = ?'
        )
        .get(evidenceId) as unknown as
        | {
            id: string
            run_id: string
            operation_id: string
            input_version: number
            kind: string
            ok: number
            outbound: number
            summary: string | null
            chart_json: string | null
            elapsed_ms: number | null
            wait_ms: number | null
            created_at: string
          }
        | undefined
      if (
        evidence === undefined ||
        evidence.run_id !== runId ||
        evidence.operation_id !== operationId ||
        Number(evidence.input_version) !== Number(op.input_version) ||
        evidence.kind !== 'recovery' ||
        Date.parse(evidence.created_at) < Date.parse(op.updated_at)
      ) {
        throw new RuntimeStoreError(
          'evidence_required',
          'resolution requires recorded recovery evidence for the same operation at the current inputVersion created after the operation became unknown',
          {
            runId,
            operationId,
          }
        )
      }
      const compatible =
        kind === 'succeeded'
          ? evidence.ok === 1 && evidence.outbound === 1 && typeof evidence.summary === 'string' && evidence.summary.length > 0
          : evidence.ok === 0 && evidence.outbound === 1
      if (!compatible) {
        throw new RuntimeStoreError('evidence_required', 'recorded recovery evidence is incomplete or incompatible with the resolved outcome', {
          runId,
          operationId,
        })
      }
      let resolvedResult: OperationResultView | undefined
      if (kind === 'succeeded') {
        const provided = (input.outcome as { readonly result?: OperationResultView }).result
        if (provided !== undefined) {
          resolvedResult = provided
        } else {
          const chart = parseJsonColumn<ToolChartPayload>(evidence.chart_json)
          resolvedResult = {
            summary: evidence.summary as string,
            ...(chart === undefined ? {} : { chart }),
            ...(evidence.elapsed_ms === null ? {} : { elapsedMs: Number(evidence.elapsed_ms) }),
            ...(evidence.wait_ms === null ? {} : { waitMs: Number(evidence.wait_ms) }),
          }
        }
      }
      const redaction = this.#operationRedaction(operationId, input.redaction, [input.outcome, evidence.summary])
      this.#writeOutcome(operationId, runId, actorId, 'unknown', input.outcome, resolvedResult, at, redaction)
      const operation = this.#operationViewById(operationId)
      const event = this.#emitEvent(runId, 'operation.updated', at, { operation })
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      return { operation, event }
    })
  }

  // ------------------------------------------------------------------ waits

  openWait(actorId: string, input: OpenWaitInput): WaitMutationResult {
    return this.#write('openWait', { runId: input.runId, operationId: input.operationId, waitId: input.id }, () => {
      const result = this.#openWaitInWrite(actorId, input)
      this.#advanceCheckpointInWrite(input.runId, 'reconcile')
      return result
    })
  }

  /** 等待创建事务内核：openWait / applyToolBatch / submitWaitInput 复用，调用方负责事务边界。 */
  #openWaitInWrite(actorId: string, input: OpenWaitInput): WaitMutationResult {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(input.id, 'wait.id')
    const runId = requireId(input.runId, 'runId')
    const operationId = requireId(input.operationId, 'operationId')
    const kind = assertEnum(input.kind, WAIT_KINDS, 'kind')
    const createdAt = requireTimestamp(input.createdAt, 'createdAt')
    const expiresAt = requireTimestamp(input.expiresAt, 'expiresAt')
    if (Date.parse(expiresAt) <= Date.parse(createdAt)) throw new RuntimeStoreError('invalid_input', 'expiresAt must be after createdAt')
    const run = this.#ownedRun(actorId, runId)
    if (isRunTerminal(run.status as RunStatus)) throw new RuntimeStoreError('run_terminal', 'cannot open wait on a terminal run', { runId })
    this.#rejectLegacyInWrite(runId, 'openWait')
    const op = this.#ownedOperation(actorId, runId, operationId)
    const expectedOpStatus = kind === 'input' ? 'awaiting_input' : 'awaiting_approval'
    if (op.status !== expectedOpStatus) {
      throw new RuntimeStoreError('wait_kind_mismatch', 'operation status does not accept this wait kind', { runId, operationId })
    }
    const existingOpen = this.#db.prepare(`SELECT id FROM runtime_waits WHERE operation_id = ? AND status = 'open'`).get(operationId) as unknown as
      { id: string } | undefined
    if (existingOpen !== undefined)
      throw new RuntimeStoreError('conflict', 'operation already has an open wait', { runId, operationId, waitId: existingOpen.id })

    const redaction = this.#operationRedaction(op.id, input.redaction)
    let formJson: string | null = null
    let summary: string | null = null
    let argsRedactedJson: string | null = null
    let cardJson: string | null = null
    if (kind === 'input') {
      if (input.form === undefined) throw new RuntimeStoreError('invalid_input', 'input wait requires a form')
      if (input.summary !== undefined || input.argsRedacted !== undefined || input.card !== undefined) {
        throw new RuntimeStoreError('invalid_input', 'input wait does not accept approval metadata')
      }
      formJson = JSON.stringify(sanitizeWaitForm(input.form, redaction))
    } else {
      if (input.form !== undefined) throw new RuntimeStoreError('invalid_input', 'approval wait does not accept a form')
      if (typeof input.summary !== 'string' || input.summary.trim().length === 0) {
        throw new RuntimeStoreError('invalid_input', 'approval wait requires a non-empty summary')
      }
      if (!isPlainObject(input.argsRedacted)) throw new RuntimeStoreError('invalid_input', 'approval wait requires argsRedacted')
      if (op.risk_level === null) throw new RuntimeStoreError('invalid_input', 'approval wait requires the operation riskLevel')
      assertNoForbiddenKeys(input.argsRedacted, 'argsRedacted')
      summary = redactText(input.summary, redaction)
      argsRedactedJson = JSON.stringify(redactArgumentsSafe(input.argsRedacted, redaction))
      if (input.card !== undefined) cardJson = JSON.stringify(assertEnum(input.card, CONFIRMATION_CARDS, 'card'))
    }

    try {
      this.#db
        .prepare(
          `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
             VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`
        )
        .run(
          id,
          runId,
          operationId,
          actorId,
          kind,
          op.input_version,
          op.tool_name,
          op.tool_kind,
          op.risk_level,
          createdAt,
          expiresAt,
          formJson,
          summary,
          argsRedactedJson,
          cardJson
        )
    } catch (error) {
      if (isUniqueViolation(error)) throw new RuntimeStoreError('conflict', 'wait id or open-wait constraint conflicted', { runId, operationId, waitId: id })
      throw error
    }
    const bind = this.#db
      .prepare('UPDATE runtime_operations SET current_wait_id = ?, updated_at = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ?')
      .run(id, createdAt, operationId, runId, actorId, expectedOpStatus)
    if (changesOf(bind) !== 1) throw new RuntimeStoreError('conflict', 'operation changed before wait binding', { runId, operationId })
    const wait = this.#waitViewById(id)
    const operation = this.#operationViewById(operationId)
    const events: RunEvent[] = []
    events.push(this.#emitEvent(runId, 'wait.opened', createdAt, { wait }))
    events.push(this.#emitEvent(runId, 'operation.updated', createdAt, { operation }))
    return { wait, operation, events }
  }

  getWait(actorId: string, runId: string, waitId: string): WaitView {
    return this.#read(() => waitView(this.#ownedWait(actorId, runId, waitId)))
  }

  decideWait(actorId: string, runId: string, waitId: string, input: DecideWaitInput): DecideWaitResult {
    return this.#write('decideWait', { runId, waitId }, () => {
      // N2 优先级：身份 → run 归属 → wait 归属 → body 形态 → 不可变决定记录 → run 终态/wait 状态。
      const run = this.#ownedRun(actorId, runId)
      const wait = this.#ownedWait(actorId, runId, waitId)
      const existing = this.#db.prepare(`SELECT ${DECISION_COLS} FROM runtime_decisions WHERE wait_id = ?`).get(waitId) as unknown as DecisionRow | undefined
      if (existing !== undefined) {
        if (typeof input.action === 'string' && existing.action === input.action) {
          return {
            decision: decisionView(existing),
            wait: this.#waitViewById(waitId),
            operation: this.#operationViewById(existing.operation_id),
            events: [],
            replayed: true,
          }
        }
        throw new RuntimeStoreError('wait_already_decided', 'wait already decided with a different action', { runId, waitId })
      }
      // A-03：不可变决定重放先查记录；仅新建决定校验服务器生成字段。
      const decisionId = requireId(input.decisionId, 'decision.id')
      const decidedAt = requireTimestamp(input.decidedAt, 'decidedAt')
      if (input.actorName !== undefined && typeof input.actorName !== 'string') throw new RuntimeStoreError('invalid_input', 'actorName must be a string')
      if (typeof input.action !== 'string') throw new RuntimeStoreError('invalid_decision', 'action must be approve|reject')
      const action = assertEnum(input.action, DECISION_ACTIONS, 'action', 'invalid_decision')
      const redaction = this.#operationRedaction(wait.operation_id, input.redaction)
      if (isRunTerminal(run.status as RunStatus)) throw new RuntimeStoreError('run_finished', 'run is already finished', { runId, waitId })
      if (wait.kind !== 'approval') throw new RuntimeStoreError('wait_kind_mismatch', 'wait is not an approval wait', { runId, waitId })
      if (wait.status === 'expired') throw new RuntimeStoreError('wait_expired', 'wait has expired', { runId, waitId })
      if (wait.status === 'cancelled') throw new RuntimeStoreError('wait_cancelled', 'wait was cancelled', { runId, waitId })
      if (run.cancel_requested_at !== null) throw new RuntimeStoreError('wait_cancelled', 'run cancellation was accepted', { runId, waitId })
      if (wait.status !== 'open') throw new RuntimeStoreError('wait_not_open', 'wait is not open', { runId, waitId })
      if (Date.parse(decidedAt) >= Date.parse(wait.expires_at)) throw new RuntimeStoreError('wait_expired', 'wait has expired', { runId, waitId })
      const op = this.#ownedOperation(actorId, runId, wait.operation_id)
      if (op.status !== 'awaiting_approval') throw new RuntimeStoreError('wait_kind_mismatch', 'operation is not awaiting approval', { runId, waitId })
      if (Number(op.input_version) !== Number(wait.input_version)) {
        throw new RuntimeStoreError('wait_input_version_conflict', 'wait input version no longer matches operation', { runId, waitId })
      }
      const actorName = input.actorName === undefined ? null : redactText(input.actorName, redaction)
      this.#rejectLegacyInWrite(runId, 'decideWait')
      this.#db
        .prepare(
          'INSERT INTO runtime_decisions (id, wait_id, operation_id, run_id, input_version, action, actor_id, actor_name, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(decisionId, waitId, wait.operation_id, runId, wait.input_version, action, actorId, actorName, decidedAt)
      const nextWaitStatus = action === 'approve' ? 'approved' : 'rejected'
      const close = this.#db
        .prepare(`UPDATE runtime_waits SET status = ?, resolved_at = ?, decision_id = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'open'`)
        .run(nextWaitStatus, decidedAt, decisionId, waitId, runId, actorId)
      if (changesOf(close) !== 1) throw new RuntimeStoreError('wait_not_open', 'wait state changed before decision', { runId, waitId })
      if (action === 'approve') {
        const opUpdate = this.#db
          .prepare(
            `UPDATE runtime_operations SET status = 'ready', decision_id = ?, decision_actor_id = ?, current_wait_id = NULL, updated_at = ?
             WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'awaiting_approval' AND input_version = ?`
          )
          .run(decisionId, actorId, decidedAt, wait.operation_id, runId, actorId, wait.input_version)
        if (changesOf(opUpdate) !== 1) throw new RuntimeStoreError('wait_input_version_conflict', 'operation changed before decision', { runId, waitId })
      } else {
        const opUpdate = this.#db
          .prepare(
            `UPDATE runtime_operations SET status = 'rejected', decision_id = ?, decision_actor_id = ?, current_wait_id = NULL,
               outcome_kind = 'rejected', outcome_outbound = 0, outcome_decision_id = ?, updated_at = ?
             WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'awaiting_approval' AND input_version = ?`
          )
          .run(decisionId, actorId, decisionId, decidedAt, wait.operation_id, runId, actorId, wait.input_version)
        if (changesOf(opUpdate) !== 1) throw new RuntimeStoreError('wait_input_version_conflict', 'operation changed before decision', { runId, waitId })
      }
      const decisionRow = this.#db.prepare(`SELECT ${DECISION_COLS} FROM runtime_decisions WHERE id = ?`).get(decisionId) as unknown as DecisionRow
      const decision = decisionView(decisionRow)
      const waitAfter = this.#waitViewById(waitId)
      const operation = this.#operationViewById(wait.operation_id)
      const events: RunEvent[] = []
      events.push(this.#emitEvent(runId, 'decision.recorded', decidedAt, { decision }))
      events.push(this.#emitEvent(runId, 'wait.closed', decidedAt, { wait: waitAfter }))
      events.push(this.#emitEvent(runId, 'operation.updated', decidedAt, { operation }))
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      return { decision, wait: waitAfter, operation, events, replayed: false }
    })
  }

  closeWait(actorId: string, runId: string, waitId: string, input: CloseWaitInput): WaitMutationResult {
    const at = requireTimestamp(input.at, 'at')
    if (input.status !== 'expired' && input.status !== 'cancelled') {
      throw new RuntimeStoreError('invalid_input', 'closeWait status must be expired|cancelled')
    }
    const nextStatus = input.status
    return this.#write('closeWait', { runId, waitId }, () => {
      const wait = this.#ownedWait(actorId, runId, waitId)
      if (nextStatus === 'expired' && wait.status === 'open' && Date.parse(at) < Date.parse(wait.expires_at)) {
        throw new RuntimeStoreError('invalid_input', 'wait cannot expire before expiresAt', { runId, waitId })
      }
      if (this.#checkpointPhaseRaw(runId) === null && wait.status === 'open') {
        throw new RuntimeStoreError('wait_not_open', 'legacy wait is frozen for local reconciliation only', { runId, waitId })
      }
      const update = this.#db
        .prepare(`UPDATE runtime_waits SET status = ?, resolved_at = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'open'`)
        .run(nextStatus, at, waitId, runId, actorId)
      if (changesOf(update) !== 1) {
        if (wait.status === nextStatus) {
          return { wait: this.#waitViewById(waitId), operation: this.#operationViewById(wait.operation_id), events: [] }
        }
        if (wait.status === 'expired') throw new RuntimeStoreError('wait_expired', 'wait has expired', { runId, waitId })
        if (wait.status === 'cancelled') throw new RuntimeStoreError('wait_cancelled', 'wait was cancelled', { runId, waitId })
        throw new RuntimeStoreError('wait_not_open', 'wait is no longer open', { runId, waitId })
      }
      const op = this.#ownedOperation(actorId, runId, wait.operation_id)
      const events: RunEvent[] = []
      const waitAfter = this.#waitViewById(waitId)
      events.push(this.#emitEvent(runId, 'wait.closed', at, { wait: waitAfter }))
      let operation = operationView(op)
      if ((op.status === 'awaiting_input' || op.status === 'awaiting_approval') && op.current_wait_id === waitId) {
        if (nextStatus === 'expired') {
          const opUpdate = this.#db
            .prepare(
              `UPDATE runtime_operations SET status = 'expired', outcome_kind = 'expired', outcome_outbound = 0, outcome_wait_id = ?, current_wait_id = NULL, updated_at = ?
               WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ? AND current_wait_id = ?`
            )
            .run(waitId, at, wait.operation_id, runId, actorId, op.status, waitId)
          if (changesOf(opUpdate) !== 1) throw new RuntimeStoreError('conflict', 'operation changed before wait closure', { runId, waitId })
        } else {
          const opUpdate = this.#db
            .prepare(
              `UPDATE runtime_operations SET status = 'cancelled', outcome_kind = 'cancelled', outcome_outbound = 0, current_wait_id = NULL, updated_at = ?
               WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ? AND current_wait_id = ?`
            )
            .run(at, wait.operation_id, runId, actorId, op.status, waitId)
          if (changesOf(opUpdate) !== 1) throw new RuntimeStoreError('conflict', 'operation changed before wait closure', { runId, waitId })
        }
        operation = this.#operationViewById(wait.operation_id)
        events.push(this.#emitEvent(runId, 'operation.updated', at, { operation }))
      }
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      return { wait: waitAfter, operation, events }
    })
  }

  /** N3 body/header 形态校验（输入版本、values 形态、幂等键形态与归属），返回规范化 body 摘要；字段白名单延后到状态检查之后。 */
  #validateWaitInputBody(_wait: WaitRow, inputVersion: unknown, values: unknown, idempotencyKey: string | undefined, operationId: string): string {
    if (typeof inputVersion !== 'number' || !Number.isSafeInteger(inputVersion) || inputVersion < 1) {
      throw new RuntimeStoreError('invalid_wait_input', 'inputVersion must be a positive safe integer')
    }
    if (!isPlainObject(values)) throw new RuntimeStoreError('invalid_wait_input', 'values must be a plain object')
    try {
      assertNoForbiddenKeys(values, 'values')
    } catch {
      throw new RuntimeStoreError('invalid_wait_input', 'values contain a forbidden key')
    }
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > ID_MAX_CHARS) {
        throw new RuntimeStoreError('invalid_idempotency_key', 'idempotency key must be a non-empty string of at most 128 characters')
      }
    }
    const digest = requestBodyDigest(inputVersion, values)
    if (idempotencyKey !== undefined && idempotencyKey !== operationId) {
      throw new RuntimeStoreError('invalid_idempotency_key', 'idempotency key must equal the wait-bound operationId')
    }
    return digest
  }

  /** 字段级白名单校验：在幂等记录与状态/版本检查之后执行，故不影响重放或状态机错误优先级。 */
  #validateWaitInputFields(wait: WaitRow, values: Readonly<Record<string, unknown>>): void {
    if (wait.kind === 'input') {
      // B3：表单值键白名单 = wait.form 的 missing + fields[].path（支持点分路径与嵌套对象写法）。
      const form = parseJsonColumn<{ missing?: unknown; fields?: unknown }>(wait.form_json)
      const allowed = new Set<string>()
      if (form !== undefined) {
        if (Array.isArray(form.missing)) {
          for (const item of form.missing) if (typeof item === 'string') allowed.add(item)
        }
        if (Array.isArray(form.fields)) {
          for (const field of form.fields) {
            if (isPlainObject(field) && typeof field.path === 'string') allowed.add(field.path)
          }
        }
      }
      const leafPaths = (value: unknown, prefix: string, out: string[]): void => {
        if (isPlainObject(value)) {
          const entries = Object.entries(value)
          if (entries.length === 0) {
            out.push(prefix)
            return
          }
          for (const [key, child] of entries) leafPaths(child, prefix.length === 0 ? key : `${prefix}.${key}`, out)
          return
        }
        out.push(prefix)
      }
      for (const [key, value] of Object.entries(values)) {
        if (allowed.has(key)) continue
        const leaves: string[] = []
        leafPaths(value, key, leaves)
        if (leaves.length > 0 && leaves.every((leaf) => allowed.has(leaf))) continue
        throw new RuntimeStoreError('invalid_wait_input', `unknown form field: ${key}`, { runId: wait.run_id, waitId: wait.id })
      }
    }
  }

  /**
   * M-08：在 WaitService 运行工具/入参校验之前，统一完成不可变幂等记录查找与 wait 状态机前置检查。
   * 只读；命中同 digest 返回原回执，命中异 digest 抛 idempotency_key_conflict，无记录则返回 proceed。
   */
  preflightWaitInput(actorId: string, runId: string, waitId: string, request: WaitInputPreflightRequest): WaitInputPreflightResult {
    requireNonEmptyString(actorId, 'actorId')
    return this.#read(() => {
      const run = this.#ownedRun(actorId, runId)
      const wait = this.#ownedWait(actorId, runId, waitId)
      const operation = this.#ownedOperation(actorId, runId, wait.operation_id)
      const at = requireTimestamp(request.at, 'at')
      const digest = this.#validateWaitInputBody(wait, request.inputVersion, request.values, request.idempotencyKey, operation.id)
      if (request.idempotencyKey !== undefined) {
        const record = this.#db
          .prepare(
            'SELECT wait_id, idempotency_key, run_id, actor_id, body_digest, submission_id FROM runtime_idempotency WHERE wait_id = ? AND idempotency_key = ?'
          )
          .get(waitId, request.idempotencyKey) as unknown as
          { wait_id: string; idempotency_key: string; run_id: string; actor_id: string; body_digest: string; submission_id: string } | undefined
        if (record !== undefined) {
          if (record.run_id !== runId || record.actor_id !== actorId)
            throw new RuntimeStoreError('not_owned', 'idempotency record not owned', { runId, waitId })
          if (record.body_digest !== digest)
            throw new RuntimeStoreError('idempotency_key_conflict', 'same idempotency key with a different request body', { runId, waitId })
          const existing = this.#db
            .prepare(`SELECT ${SUBMISSION_COLS} FROM runtime_input_submissions WHERE id = ?`)
            .get(record.submission_id) as unknown as SubmissionRow
          return {
            kind: 'replay',
            submission: submissionView(existing),
            wait: this.#waitViewById(waitId),
            operation: this.#operationViewById(operation.id),
          }
        }
      }
      // N3：无不可变记录后的确定性状态前置检查，顺序与 submitWaitInput 一致（generated 字段除外）。
      if (isRunTerminal(run.status as RunStatus)) throw new RuntimeStoreError('run_finished', 'run is already finished', { runId, waitId })
      if (wait.kind !== 'input') throw new RuntimeStoreError('wait_kind_mismatch', 'wait is not an input wait', { runId, waitId })
      if (wait.status === 'expired') throw new RuntimeStoreError('wait_expired', 'wait has expired', { runId, waitId })
      if (wait.status === 'cancelled') throw new RuntimeStoreError('wait_cancelled', 'wait was cancelled', { runId, waitId })
      if (wait.status === 'open' && Date.parse(at) >= Date.parse(wait.expires_at)) {
        throw new RuntimeStoreError('wait_expired', 'wait has expired', { runId, waitId })
      }
      if (run.cancel_requested_at !== null) throw new RuntimeStoreError('wait_cancelled', 'run cancellation was accepted', { runId, waitId })
      if (request.inputVersion !== Number(wait.input_version)) {
        throw new RuntimeStoreError('wait_input_version_conflict', 'inputVersion does not match the wait-bound operation version', { runId, waitId })
      }
      if (wait.status !== 'open') throw new RuntimeStoreError('wait_already_submitted', 'wait was already submitted', { runId, waitId })
      if (Number(operation.input_version) !== Number(wait.input_version)) {
        throw new RuntimeStoreError('wait_input_version_conflict', 'operation no longer matches the wait-bound input version', { runId, waitId })
      }
      if (operation.status !== 'awaiting_input') {
        throw new RuntimeStoreError('wait_kind_mismatch', 'operation is not awaiting input', { runId, waitId })
      }
      this.#validateWaitInputFields(wait, request.values)
      return { kind: 'proceed', wait: this.#waitViewById(waitId), operation: this.#operationViewById(operation.id) }
    })
  }

  /**
   * M-07：重放命中后，在同一事务内检查 open wait 并按需补建；approval 统一从持久 argsSummary 脱敏补齐 argsRedacted。
   * 无法安全补建时保持无 wait 返回，由协调器恢复路径按 65 fail-closed 收口，而不是把内部错误暴露成客户端 400。
   */
  repairReplayedWaitInput(actorId: string, runId: string, waitId: string, request: ReplayWaitRepairRequest): ReplayWaitRepairResult {
    requireNonEmptyString(actorId, 'actorId')
    return this.#write('repairReplayedWaitInput', { runId, waitId }, () => {
      const run = this.#ownedRun(actorId, runId)
      const wait = this.#ownedWait(actorId, runId, waitId)
      const operation = this.#ownedOperation(actorId, runId, wait.operation_id)
      const current = this.#operationViewById(operation.id)
      if (this.#checkpointPhaseRaw(runId) === null) return { operation: current }
      if (isRunTerminal(run.status as RunStatus)) return { operation: current }
      if (operation.status !== 'awaiting_input' && operation.status !== 'awaiting_approval') return { operation: current }
      const existingOpen = this.#db.prepare(`SELECT id FROM runtime_waits WHERE operation_id = ? AND status = 'open'`).get(operation.id) as unknown as
        { id: string } | undefined
      if (existingOpen !== undefined) return { operation: current }
      const candidate = request.wait
      if (candidate === undefined) return { operation: current }
      if (candidate.runId !== runId || candidate.operationId !== operation.id) {
        throw new RuntimeStoreError('invalid_input', 'replay wait must belong to the replayed run operation', { runId, waitId: candidate.id })
      }
      const expectedKind = operation.status === 'awaiting_input' ? 'input' : 'approval'
      if (candidate.kind !== expectedKind) {
        throw new RuntimeStoreError('wait_kind_mismatch', 'replay wait kind does not match the awaiting operation', { runId, operationId: operation.id })
      }
      const effective: OpenWaitInput =
        candidate.kind === 'approval' && candidate.argsRedacted === undefined ? { ...candidate, argsRedacted: current.argsSummary ?? {} } : candidate
      const opened = this.#openWaitInWrite(actorId, effective)
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      return { waitOpened: opened.wait, operation: opened.operation }
    })
  }

  submitWaitInput(actorId: string, runId: string, waitId: string, input: SubmitWaitInputInput): SubmitWaitInputResult {
    requireNonEmptyString(actorId, 'actorId')
    return this.#write('submitWaitInput', { runId, waitId }, () => {
      // N3 优先级：身份 → run 归属 → wait 归属/操作归属 → body/header 400 → 不可变幂等记录 → run 终态/种类/到期/取消 → 版本 → 已闭合 → 操作状态。
      const run = this.#ownedRun(actorId, runId)
      const wait = this.#ownedWait(actorId, runId, waitId)
      const opForCheck = this.#ownedOperation(actorId, runId, wait.operation_id)
      const digest = this.#validateWaitInputBody(wait, input.inputVersion, input.values, input.idempotencyKey, opForCheck.id)
      // 不可变幂等记录优先于终态/闭合/版本检查（N3）。
      if (input.idempotencyKey !== undefined) {
        const record = this.#db
          .prepare(
            'SELECT wait_id, idempotency_key, run_id, actor_id, body_digest, submission_id FROM runtime_idempotency WHERE wait_id = ? AND idempotency_key = ?'
          )
          .get(waitId, input.idempotencyKey) as unknown as
          { wait_id: string; idempotency_key: string; run_id: string; actor_id: string; body_digest: string; submission_id: string } | undefined
        if (record !== undefined) {
          if (record.run_id !== runId || record.actor_id !== actorId)
            throw new RuntimeStoreError('not_owned', 'idempotency record not owned', { runId, waitId })
          if (record.body_digest !== digest)
            throw new RuntimeStoreError('idempotency_key_conflict', 'same idempotency key with a different request body', { runId, waitId })
          const existing = this.#db
            .prepare(`SELECT ${SUBMISSION_COLS} FROM runtime_input_submissions WHERE id = ?`)
            .get(record.submission_id) as unknown as SubmissionRow
          return {
            submission: submissionView(existing),
            wait: this.#waitViewById(waitId),
            operation: this.#operationViewById(wait.operation_id),
            events: [],
            replayed: true,
          }
        }
      }
      // A-03：以上幂等重放先于生成字段校验；首次提交才校验生成值与确定性校验结论。
      const submissionId = requireId(input.submissionId, 'submission.id')
      const submittedAt = requireTimestamp(input.submittedAt, 'submittedAt')
      if (isRunTerminal(run.status as RunStatus)) throw new RuntimeStoreError('run_finished', 'run is already finished', { runId, waitId })
      if (wait.kind !== 'input') throw new RuntimeStoreError('wait_kind_mismatch', 'wait is not an input wait', { runId, waitId })
      if (wait.status === 'expired') throw new RuntimeStoreError('wait_expired', 'wait has expired', { runId, waitId })
      if (wait.status === 'cancelled') throw new RuntimeStoreError('wait_cancelled', 'wait was cancelled', { runId, waitId })
      if (wait.status === 'open' && Date.parse(submittedAt) >= Date.parse(wait.expires_at)) {
        throw new RuntimeStoreError('wait_expired', 'wait has expired', { runId, waitId })
      }
      if (run.cancel_requested_at !== null) throw new RuntimeStoreError('wait_cancelled', 'run cancellation was accepted', { runId, waitId })
      // N3 顺序：版本检查先于「已闭合」。
      if (input.inputVersion !== Number(wait.input_version)) {
        throw new RuntimeStoreError('wait_input_version_conflict', 'inputVersion does not match the wait-bound operation version', { runId, waitId })
      }
      if (wait.status !== 'open') throw new RuntimeStoreError('wait_already_submitted', 'wait was already submitted', { runId, waitId })
      if (Number(opForCheck.input_version) !== Number(wait.input_version)) {
        throw new RuntimeStoreError('wait_input_version_conflict', 'operation no longer matches the wait-bound input version', { runId, waitId })
      }
      const op = opForCheck
      const opStatusNow = op.status
      if (opStatusNow !== 'awaiting_input') throw new RuntimeStoreError('wait_kind_mismatch', 'operation is not awaiting input', { runId, waitId })
      this.#validateWaitInputFields(wait, input.values)
      if (input.missing !== undefined && (!Array.isArray(input.missing) || !input.missing.every((item) => typeof item === 'string'))) {
        throw new RuntimeStoreError('invalid_wait_input', 'missing must be a string array')
      }
      if (
        input.schemaErrors !== undefined &&
        (!Array.isArray(input.schemaErrors) ||
          !input.schemaErrors.every(
            (item) =>
              isPlainObject(item) &&
              typeof item.path === 'string' &&
              typeof item.message === 'string' &&
              (item.keyword === undefined || typeof item.keyword === 'string')
          ))
      ) {
        throw new RuntimeStoreError('invalid_wait_input', 'schemaErrors must be structured field errors')
      }
      if ((input.schemaErrors?.length ?? 0) > 0) {
        const errors = input.schemaErrors!.slice(0, 100).map((item) => ({
          path: item.path.slice(0, 256),
          message: item.message.slice(0, 500),
          ...(item.keyword === undefined ? {} : { keyword: item.keyword }),
        }))
        throw new RuntimeStoreError('invalid_wait_input', 'wait input failed schema validation', undefined, {
          missing: input.missing ?? [],
          errors,
        })
      }
      // M-05：首次写入前必须看到服务端明确给出的确定性校验结论；无结论默认 ready 一律 fail-closed。
      if (input.operationStatus === undefined) {
        throw new RuntimeStoreError('invalid_wait_input', 'operationStatus is required from server-side validation')
      }
      if (input.operationStatus !== 'awaiting_input' && input.operationStatus !== 'awaiting_approval' && input.operationStatus !== 'ready') {
        throw new RuntimeStoreError('invalid_wait_input', 'operationStatus is invalid')
      }
      if (input.needsApproval !== undefined && typeof input.needsApproval !== 'boolean') {
        throw new RuntimeStoreError('invalid_wait_input', 'needsApproval must be a boolean')
      }
      if (input.secretFieldPaths !== undefined && !Array.isArray(input.secretFieldPaths)) {
        throw new RuntimeStoreError('invalid_wait_input', 'secretFieldPaths must be a string array')
      }
      if (input.nextWait !== undefined && !isPlainObject(input.nextWait)) {
        throw new RuntimeStoreError('invalid_input', 'nextWait must be an object')
      }
      const newVersion = Number(wait.input_version) + 1
      const stillInvalid = (input.missing?.length ?? 0) > 0
      if (!stillInvalid && input.operationStatus === 'awaiting_input') {
        throw new RuntimeStoreError('invalid_wait_input', 'awaiting_input requires at least one missing field')
      }
      const requestedStatus: 'awaiting_input' | 'awaiting_approval' | 'ready' = stillInvalid
        ? 'awaiting_input'
        : input.needsApproval === true
          ? 'awaiting_approval'
          : input.operationStatus
      const nextOperationStatus: 'awaiting_input' | 'awaiting_approval' | 'ready' =
        requestedStatus === 'ready' && input.needsApproval === true ? 'awaiting_approval' : requestedStatus
      const opRaw = this.#db.prepare('SELECT execution_args, secret_fields FROM runtime_operations WHERE id = ?').get(op.id) as unknown as
        { execution_args: string; secret_fields: string | null } | undefined
      const mergedArgs = mergeOperationArgs(parseJsonColumn<Record<string, unknown>>(opRaw?.execution_args) ?? {}, input.values)
      const secretPaths = [...new Set<string>([...parseSecretFields(opRaw?.secret_fields), ...normalizeSecretPaths(input.secretFieldPaths)])]
      const redaction = composeRedaction(this.#operationRedaction(op.id, input.redaction, [input.values, mergedArgs]), secretPaths, [mergedArgs])
      const missing = nextOperationStatus === 'awaiting_input' ? (input.missing ?? []).map((item) => redactText(item, redaction)) : undefined
      const valuesRedacted = redactArgumentsSafe(input.values, redaction)
      const argsSummary = redactArgumentsSafe(mergedArgs, redaction)
      const argsDigest = confirmationArgsDigest(mergedArgs)
      const secretFieldsJson = secretPaths.length === 0 ? null : JSON.stringify(secretPaths)
      this.#rejectLegacyInWrite(runId, 'submitWaitInput')
      this.#db
        .prepare('INSERT INTO runtime_operation_inputs (operation_id, input_version, created_at, values_redacted, values_internal) VALUES (?, ?, ?, ?, ?)')
        .run(op.id, newVersion, submittedAt, JSON.stringify(valuesRedacted), JSON.stringify(input.values))
      this.#db
        .prepare(
          'INSERT INTO runtime_input_submissions (id, wait_id, operation_id, run_id, input_version, operation_status, missing_json, validation_errors_json, submitted_at, submitted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          submissionId,
          waitId,
          op.id,
          runId,
          newVersion,
          nextOperationStatus,
          missing === undefined ? null : JSON.stringify(missing),
          null,
          submittedAt,
          actorId
        )
      if (input.idempotencyKey !== undefined) {
        this.#db
          .prepare(
            'INSERT INTO runtime_idempotency (wait_id, idempotency_key, run_id, actor_id, body_digest, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          )
          .run(waitId, input.idempotencyKey, runId, actorId, digest, submissionId, submittedAt)
      }
      const close = this.#db
        .prepare(`UPDATE runtime_waits SET status = 'submitted', resolved_at = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'open'`)
        .run(submittedAt, waitId, runId, actorId)
      if (changesOf(close) !== 1) throw new RuntimeStoreError('wait_already_submitted', 'wait was already submitted', { runId, waitId })
      const opUpdate = this.#db
        .prepare(
          `UPDATE runtime_operations SET status = ?, input_version = ?, execution_args = ?, args_digest = ?, secret_fields = ?, args_summary = ?,
             current_wait_id = NULL, updated_at = ?
           WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'awaiting_input' AND input_version = ?`
        )
        .run(
          nextOperationStatus,
          newVersion,
          JSON.stringify(mergedArgs),
          argsDigest,
          secretFieldsJson,
          JSON.stringify(argsSummary),
          submittedAt,
          op.id,
          runId,
          actorId,
          wait.input_version
        )
      if (changesOf(opUpdate) !== 1) throw new RuntimeStoreError('wait_input_version_conflict', 'operation changed before input submission', { runId, waitId })
      const submissionRow = this.#db
        .prepare(`SELECT ${SUBMISSION_COLS} FROM runtime_input_submissions WHERE id = ?`)
        .get(submissionId) as unknown as SubmissionRow
      const submission = submissionView(submissionRow)
      const waitAfter = this.#waitViewById(waitId)
      let operation = this.#operationViewById(op.id)
      const events: RunEvent[] = []
      events.push(this.#emitEvent(runId, 'input.submitted', submittedAt, { submission }))
      events.push(this.#emitEvent(runId, 'wait.closed', submittedAt, { wait: waitAfter }))
      events.push(this.#emitEvent(runId, 'operation.updated', submittedAt, { operation }))
      let waitOpened: WaitView | undefined
      if (input.nextWait !== undefined) {
        const next = input.nextWait
        if (next.runId !== runId || next.operationId !== op.id) {
          throw new RuntimeStoreError('invalid_input', 'nextWait must belong to the submitted run operation', { runId, waitId: next.id })
        }
        const effective = next.kind === 'approval' && next.argsRedacted === undefined ? { ...next, argsRedacted: argsSummary } : next
        const opened = this.#openWaitInWrite(actorId, effective)
        waitOpened = opened.wait
        operation = opened.operation
        events.push(...opened.events)
      }
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      return { submission, wait: waitAfter, operation, events, replayed: false, ...(waitOpened === undefined ? {} : { waitOpened }) }
    })
  }

  /**
   * 读取已批准、可签发 proof 的操作所需的一致持久快照（决策、等待、运行、操作、argsDigest）。
   * 无决定或未批准时返回 undefined；由调用方按 fail-closed 处理。
   */
  readApprovedOperation(actorId: string, runId: string, operationId: string): ApprovedOperationSnapshot | undefined {
    return this.#read(() => {
      const run = this.#ownedRun(actorId, runId)
      const op = this.#ownedOperation(actorId, runId, operationId)
      if (op.decision_id === null) return undefined
      const decision = this.#db
        .prepare(`SELECT ${DECISION_COLS} FROM runtime_decisions WHERE id = ? AND run_id = ? AND operation_id = ?`)
        .get(op.decision_id, runId, operationId) as unknown as DecisionRow | undefined
      if (decision === undefined || decision.action !== 'approve' || decision.actor_id !== op.decision_actor_id) return undefined
      const wait = this.#db
        .prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE id = ? AND run_id = ? AND operation_id = ?`)
        .get(decision.wait_id, runId, operationId) as unknown as WaitRow | undefined
      if (wait === undefined || wait.status !== 'approved' || wait.decision_id !== decision.id) return undefined
      const digestRow = this.#db.prepare('SELECT args_digest FROM runtime_operations WHERE id = ?').get(operationId) as unknown as
        { args_digest: string | null } | undefined
      if (digestRow === undefined || typeof digestRow.args_digest !== 'string' || digestRow.args_digest.length === 0) {
        throw new RuntimeStoreError('conflict', 'approved operation is missing its persisted argsDigest', { runId, operationId })
      }
      return {
        operation: this.#operationViewById(operationId),
        decision: decisionView(decision),
        wait: waitView(wait),
        run: this.#runViewFromRow(run),
        argsDigest: digestRow.args_digest,
      }
    })
  }

  /**
   * M5：同一事务内批量创建操作与追加会话条目，消除 orphan ready op / dangling assistant。
   * 任一步失败整体回滚。
   */
  applyToolBatch(actorId: string, runId: string, input: ApplyToolBatchInput): ApplyToolBatchResult {
    requireNonEmptyString(actorId, 'actorId')
    requireId(runId, 'runId')
    const rawInput: unknown = input
    if (!isPlainObject(rawInput)) throw new RuntimeStoreError('invalid_input', 'tool batch must be an object')
    if (input.operations !== undefined && !Array.isArray(input.operations)) {
      throw new RuntimeStoreError('invalid_input', 'tool batch operations must be an array')
    }
    if (input.entries !== undefined && !Array.isArray(input.entries)) {
      throw new RuntimeStoreError('invalid_input', 'tool batch entries must be an array')
    }
    if (input.waits !== undefined && !Array.isArray(input.waits)) {
      throw new RuntimeStoreError('invalid_input', 'tool batch waits must be an array')
    }
    return this.#write('applyToolBatch', { runId }, () => {
      this.#ownedRun(actorId, runId)
      this.#rejectLegacyInWrite(runId, 'applyToolBatch')
      const operations: OperationView[] = []
      const entries: SessionEntry[] = []
      const waits: WaitView[] = []
      const events: RunEvent[] = []
      for (const operationInput of input.operations ?? []) {
        if (operationInput.runId !== runId) {
          throw new RuntimeStoreError('invalid_input', 'tool batch operation must belong to the batch run', { runId, operationId: operationInput.id })
        }
        const created = this.#createOperationInWrite(actorId, operationInput)
        operations.push(created.operation)
        events.push(created.event)
      }
      for (const item of input.entries ?? []) {
        const appended = this.#appendEntryInWrite(actorId, item.draft, item.options)
        entries.push(appended.entry)
        events.push(...appended.events)
      }
      const byOperation = new Map(operations.map((operation) => [operation.id, operation]))
      for (const waitInput of input.waits ?? []) {
        if (waitInput.runId !== runId) {
          throw new RuntimeStoreError('invalid_input', 'tool batch wait must belong to the batch run', { runId, waitId: waitInput.id })
        }
        const target = byOperation.get(waitInput.operationId)
        const effective: OpenWaitInput =
          waitInput.kind === 'approval' && waitInput.argsRedacted === undefined && target !== undefined
            ? { ...waitInput, argsRedacted: target.argsSummary ?? {} }
            : waitInput
        const opened = this.#openWaitInWrite(actorId, effective)
        waits.push(opened.wait)
        events.push(...opened.events)
      }
      // 等待绑定后重新读取操作视图，保证返回值反映 current_wait_id，而不是建批时的旧快照。
      this.#advanceCheckpointInWrite(runId, 'reconcile')
      return { operations: operations.map((operation) => this.#operationViewById(operation.id)), entries, waits, events }
    })
  }

  findRunSubmission(actorId: string, idempotencyKey: string): RuntimeRunSubmission | undefined {
    requireNonEmptyString(actorId, 'actorId')
    requireNonEmptyString(idempotencyKey, 'idempotencyKey')
    return this.#read(() => {
      const row = this.#db
        .prepare(
          `SELECT actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at
           FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?`
        )
        .get(actorId, idempotencyKey) as unknown as RunSubmissionRow | undefined
      if (row === undefined) return undefined
      return this.#runSubmissionView(row)
    })
  }

  findRunSubmissionByRunId(runId: string): RuntimeRunSubmission | undefined {
    const id = requireId(runId, 'runId')
    return this.#read(() => {
      const row = this.#db
        .prepare(
          `SELECT actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at
           FROM runtime_run_submissions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1`
        )
        .get(id) as unknown as RunSubmissionRow | undefined
      return row === undefined ? undefined : this.#runSubmissionView(row)
    })
  }

  #runSubmissionView(row: RunSubmissionRow): RuntimeRunSubmission {
    return {
      actorId: row.actor_id,
      idempotencyKey: row.idempotency_key,
      bodyDigest: row.body_digest,
      runId: row.run_id,
      ...(row.conversation_id !== null ? { conversationId: row.conversation_id } : {}),
      ...(row.input_text !== null && row.input_text !== undefined ? { inputText: row.input_text } : {}),
      ...(row.entry_id !== null && row.entry_id !== undefined ? { entryId: row.entry_id } : {}),
      createdAt: row.created_at,
    }
  }

  recordRunSubmission(input: RecordRunSubmissionInput): RuntimeRunSubmission {
    const rawInput: unknown = input
    if (!isPlainObject(rawInput)) throw new RuntimeStoreError('invalid_input', 'run submission must be an object')
    const actorId = requireNonEmptyString(input.actorId, 'runSubmission.actorId')
    const idempotencyKey = requireNonEmptyString(input.idempotencyKey, 'runSubmission.idempotencyKey')
    const bodyDigest = requireNonEmptyString(input.bodyDigest, 'runSubmission.bodyDigest')
    const runId = requireNonEmptyString(input.runId, 'runSubmission.runId')
    const createdAt = requireTimestamp(input.createdAt, 'runSubmission.createdAt')
    const conversationId = input.conversationId === undefined ? undefined : requireNonEmptyString(input.conversationId, 'runSubmission.conversationId')
    const inputText = input.inputText === undefined ? undefined : requireNonEmptyString(input.inputText, 'runSubmission.inputText')
    const entryId = input.entryId === undefined ? undefined : requireId(input.entryId, 'runSubmission.entryId')
    return this.#write('recordRunSubmission', { runId }, () => {
      this.#ownedRun(actorId, runId)
      const existing = this.#db
        .prepare(
          `SELECT actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at
           FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?`
        )
        .get(actorId, idempotencyKey) as unknown as RunSubmissionRow | undefined
      if (existing !== undefined) {
        if (existing.body_digest !== bodyDigest) {
          throw new RuntimeStoreError('idempotency_key_conflict', 'idempotency key already used with a different body', { idempotencyKey })
        }
        return this.#runSubmissionView(existing)
      }
      this.#db
        .prepare(
          `INSERT INTO runtime_run_submissions (actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(actorId, idempotencyKey, bodyDigest, runId, conversationId ?? null, inputText ?? null, entryId ?? null, createdAt)
      return {
        actorId,
        idempotencyKey,
        bodyDigest,
        runId,
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(inputText !== undefined ? { inputText } : {}),
        ...(entryId !== undefined ? { entryId } : {}),
        createdAt,
      }
    })
  }

  /**
   * 由操作携带的 secretFieldPaths + 执行参数 + 全部已提交内部输入组合脱敏选项：
   * 掩码键名（完整路径与各段）并提取点分路径的字面值，确保摘要/事件/审计/证据/等待视图均不含明文。
   */
  #operationRedaction(operationId: string, base?: RedactionMaskOptions, extraSources: readonly unknown[] = []): RedactionMaskOptions {
    const row = this.#db.prepare('SELECT secret_fields, execution_args FROM runtime_operations WHERE id = ?').get(operationId) as unknown as
      { secret_fields: string | null; execution_args: string } | undefined
    const paths = parseSecretFields(row?.secret_fields)
    const sources: unknown[] = [...extraSources]
    if (row !== undefined) {
      try {
        sources.push(JSON.parse(row.execution_args) as unknown)
      } catch {
        // 损坏的执行参数列不阻止脱敏；仅少了字面值提取来源
      }
    }
    const inputRows = this.#db
      .prepare('SELECT values_internal FROM runtime_operation_inputs WHERE operation_id = ? ORDER BY input_version ASC')
      .all(operationId) as unknown as {
      values_internal: string
    }[]
    for (const inputRow of inputRows) {
      try {
        sources.push(JSON.parse(inputRow.values_internal) as unknown)
      } catch {
        // 同上
      }
    }
    return composeRedaction(base, paths, sources)
  }

  /**
   * M-01：run 级脱敏选项 = 该 run 全部 Operation 的 secretFieldPaths/执行参数/已提交内部输入之和。
   * 仅以掩码选项形式在内部流转，不暴露原始值，不写日志/DTO/事件。
   */
  #runRedaction(runId: string): RedactionMaskOptions {
    let merged = composeRedaction()
    const rows = this.#db.prepare('SELECT id FROM runtime_operations WHERE run_id = ? ORDER BY created_at ASC, id ASC').all(runId) as unknown as {
      id: string
    }[]
    for (const row of rows) {
      merged = mergeRedactionOptions(merged, this.#operationRedaction(row.id))
    }
    return merged
  }

  /**
   * Whitelist-only receipt snapshot for one newly written tool_result. Runs inside the caller's write transaction.
   * Reads only redacted input submissions + operation metadata; never reads values_internal/execution_args/
   * args_summary/args_digest and never invokes a raw-redaction helper. Existing result text redaction is separate.
   */
  #readToolUserSuppliedInputsInWrite(actorId: string, runId: string, operationId: string): ToolUserSuppliedInputs | undefined {
    try {
      const op = this.#db.prepare('SELECT run_id, actor_id, input_version, secret_fields FROM runtime_operations WHERE id = ?').get(operationId) as unknown as
        { run_id: string; actor_id: string; input_version: number; secret_fields: string | null } | undefined
      if (op === undefined || op.run_id !== runId || op.actor_id !== actorId) throw new Error('invalid operation')
      const inputVersion = Number(op.input_version)
      if (!Number.isInteger(inputVersion) || inputVersion < 1) throw new Error('invalid version')
      let secretPaths: string[] = []
      if (op.secret_fields !== null) {
        const rawSecret = JSON.parse(op.secret_fields) as unknown
        if (!Array.isArray(rawSecret) || rawSecret.some((item) => typeof item !== 'string' || item.trim().length === 0))
          throw new Error('invalid secret fields')
        secretPaths = normalizeSecretPaths(rawSecret as string[])
      }
      const rows = this.#db
        .prepare(
          `SELECT s.input_version AS input_version, i.values_redacted AS values_redacted
           FROM runtime_input_submissions s
           JOIN runtime_waits w ON w.id = s.wait_id AND w.kind = 'input'
           JOIN runtime_operation_inputs i ON i.operation_id = s.operation_id AND i.input_version = s.input_version
           WHERE s.run_id = ? AND s.operation_id = ?
           ORDER BY s.input_version ASC`
        )
        .all(runId, operationId) as unknown as Array<{ input_version: number; values_redacted: string }>
      if (rows.length === 0) return undefined
      const submissions: ToolReceiptInputSubmission[] = []
      for (const row of rows) {
        const version = Number(row.input_version)
        if (!Number.isInteger(version) || version < 1 || typeof row.values_redacted !== 'string') throw new Error('invalid submission')
        const valuesRedacted = JSON.parse(row.values_redacted) as unknown
        if (!isPlainObject(valuesRedacted)) throw new Error('invalid redacted values')
        submissions.push({ inputVersion: version, valuesRedacted })
      }
      const receipt = formatToolUserSuppliedInputs({ operationId, inputVersion, secretFieldPaths: secretPaths, submissions })
      if (receipt === undefined || !validateToolUserSuppliedInputs(receipt)) throw new Error('invalid receipt')
      return receipt
    } catch {
      throw new RuntimeStoreError('invalid_input', 'tool user-supplied inputs are invalid')
    }
  }

  // ------------------------------------------------------------------ session entries

  #appendEntryInWrite(actorId: string, draft: SessionEntryDraft, options?: AppendSessionEntryOptions): AppendSessionEntryResult {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(draft.id, 'entry.id')
    const conversationId = requireId(draft.conversationId, 'conversationId')
    const createdAt = requireTimestamp(draft.createdAt, 'createdAt')
    if (draft.kind === 'summary' && (draft.runId === undefined || draft.runId === '')) {
      throw new RuntimeStoreError('invalid_input', 'summary entry requires runId')
    }
    if (draft.runId !== undefined) requireId(draft.runId, 'runId')
    const runRedaction = draft.runId === undefined ? undefined : this.#runRedaction(draft.runId)
    const redaction = mergeRedactionOptions(composeRedaction(options?.redaction), runRedaction)
    if (draft.runId !== undefined) {
      const run = this.#ownedRun(actorId, draft.runId)
      if (run.conversation_id !== null && run.conversation_id !== conversationId) {
        throw new RuntimeStoreError('invalid_input', 'run belongs to a different conversation', { runId: draft.runId })
      }
      this.#rejectLegacyInWrite(draft.runId, 'appendSessionEntry')
    }
    this.#ensureInternalConversation(actorId, conversationId, createdAt)
    // A-03：tool_result 条目必须关联到存在、同 run、同归属且已处于五个确定终态的操作，且状态一致；
    // unknown / ready / dispatching / awaiting_* 一律拒绝（§5.5 #3：unknown 不生成 ToolResultEntryView）。
    let toolRedaction: RedactionMaskOptions | undefined
    let userSuppliedInputs: ToolUserSuppliedInputs | undefined
    if (draft.kind === 'tool_result') {
      requireId(draft.operationId, 'operationId')
      if (draft.syntheticFailure === true) {
        if (
          draft.runId === undefined ||
          draft.status !== 'failed' ||
          draft.isError !== true ||
          draft.chart !== undefined ||
          (draft.code !== 'INVALID_ARGUMENT' && draft.code !== 'PRECONDITION_FAILED')
        ) {
          throw new RuntimeStoreError('invalid_input', 'syntheticFailure tool_result must be a failed run-bound argument rejection')
        }
      } else {
        const ownerOp = this.#db.prepare('SELECT id, run_id, actor_id, status FROM runtime_operations WHERE id = ?').get(draft.operationId) as unknown as
          { id: string; run_id: string; actor_id: string; status: string } | undefined
        if (ownerOp === undefined) {
          throw new RuntimeStoreError('invalid_input', 'tool_result.operationId must reference an existing operation', { operationId: draft.operationId })
        }
        if (ownerOp.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'operation not owned', { operationId: draft.operationId })
        if (draft.runId === undefined || ownerOp.run_id !== draft.runId) {
          throw new RuntimeStoreError('invalid_input', 'tool_result.runId must match the operation run', { operationId: draft.operationId })
        }
        const determinedStatuses: readonly string[] = ['succeeded', 'failed', 'rejected', 'expired', 'cancelled']
        if (!determinedStatuses.includes(ownerOp.status)) {
          throw new RuntimeStoreError('invalid_input', 'tool_result requires an operation in a determined terminal status', {
            operationId: draft.operationId,
          })
        }
        if (ownerOp.status !== draft.status) {
          throw new RuntimeStoreError('invalid_input', 'tool_result.status must match the operation status', { operationId: draft.operationId })
        }
        const existingResult = this.#db
          .prepare("SELECT 1 AS found FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' AND tool_operation_id = ? LIMIT 1")
          .get(ownerOp.run_id, draft.operationId) as unknown as { found: number } | undefined
        if (existingResult !== undefined) {
          throw new RuntimeStoreError('conflict', 'tool_result already exists for operation', { operationId: draft.operationId })
        }
        toolRedaction = this.#operationRedaction(draft.operationId, options?.redaction, [draft.text, draft.chart])
        // Receipt source is a separate whitelist read after ownership/terminal/status validation (not toolRedaction/raw).
        userSuppliedInputs = this.#readToolUserSuppliedInputsInWrite(actorId, ownerOp.run_id, draft.operationId)
      }
    }
    const maxRow = this.#db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM runtime_session_entries WHERE conversation_id = ?')
      .get(conversationId) as unknown as { max_seq: number }
    const seq = Number(maxRow.max_seq) + 1
    const base = { id, conversationId, seq, createdAt, ...(draft.runId === undefined ? {} : { runId: draft.runId }) }

    let entry: SessionEntry
    switch (draft.kind) {
      case 'user_input':
        entry = createUserInputEntry({ ...base, text: draft.text })
        break
      case 'assistant_message': {
        // N-01：正文与参数先做边界安全字面量掩码，构造器只接收 key 级选项，避免短 secret 破坏 ID/时间戳/普通文本。
        const assistantText = redactText(draft.text, redaction)
        const assistantToolCalls = maskAssistantToolCalls(draft.toolCalls, redaction.secretValues)
        entry = createAssistantMessageEntry(
          {
            ...base,
            ...(draft.attempt === undefined ? {} : { attempt: draft.attempt }),
            text: assistantText,
            toolCalls: assistantToolCalls,
            ...(draft.privateState === undefined ? {} : { privateState: draft.privateState }),
          },
          keyOnlyRedaction(redaction)
        )
        break
      }
      case 'tool_result': {
        const effectiveRedaction = toolRedaction ?? redaction
        const toolText = redactText(draft.text, effectiveRedaction)
        const toolChart = draft.chart === undefined ? undefined : maskChartDisplayFields(draft.chart, effectiveRedaction.secretValues)
        entry = createToolResultEntry(
          {
            ...base,
            operationId: draft.operationId,
            status: draft.status,
            text: toolText,
            ...(draft.truncated === undefined ? {} : { truncated: draft.truncated }),
            ...(draft.isError === undefined ? {} : { isError: draft.isError }),
            ...(draft.code === undefined ? {} : { code: draft.code }),
            ...(toolChart === undefined ? {} : { chart: toolChart }),
            ...(userSuppliedInputs === undefined ? {} : { userSuppliedInputs }),
          },
          keyOnlyRedaction(effectiveRedaction)
        )
        break
      }
      case 'system_revision':
        entry = createSystemRevisionEntry({
          ...base,
          revision: draft.revision,
          changedSections: draft.changedSections,
          ...(draft.toolsAdded === undefined ? {} : { toolsAdded: draft.toolsAdded }),
          ...(draft.toolsRemoved === undefined ? {} : { toolsRemoved: draft.toolsRemoved }),
        })
        break
      case 'summary': {
        const existingRows = this.#loadJoinedEntries(conversationId, null)
        const existing = existingRows.map(entryFromJoinedRow)
        const summaryText = redactText(draft.text, redaction)
        const candidate = createSummaryEntry(
          {
            ...base,
            runId: draft.runId as string,
            attempt: draft.attempt,
            summaryId: draft.summaryId,
            fromSeq: draft.fromSeq,
            toSeq: draft.toSeq,
            coversCount: draft.coversCount,
            strategy: draft.strategy,
            generatedAt: draft.generatedAt,
            ...(draft.model === undefined ? {} : { model: draft.model }),
            budget: draft.budget,
            text: summaryText,
          },
          existing,
          keyOnlyRedaction(redaction)
        )
        // 落库事务内再次用 W1b 校验器复核覆盖范围（不信任构造器之外的任何环节）。
        const coverage = validateSummaryCoverage(candidate as SummaryEntry, existing)
        if (!coverage.ok) {
          throw new SessionEntryError('summary_coverage_invalid', `${coverage.reason}: ${coverage.detail}`)
        }
        entry = candidate
        break
      }
      default:
        throw new RuntimeStoreError('invalid_input', 'unsupported session entry kind')
    }
    assertNoForbiddenKeys(entry, 'entry')

    const nullAll = {
      user_text: null as string | null,
      assistant_text: null as string | null,
      assistant_tool_calls: null as string | null,
      tool_operation_id: null as string | null,
      tool_status: null as string | null,
      tool_text: null as string | null,
      tool_truncated: null as number | null,
      tool_is_error: null as number | null,
      tool_code: null as string | null,
      tool_chart: null as string | null,
      tool_user_supplied_inputs: null as string | null,
      system_revision: null as number | null,
      system_changed_sections: null as string | null,
      system_tools_added: null as string | null,
      system_tools_removed: null as string | null,
      summary_id: null as string | null,
      summary_from_seq: null as number | null,
      summary_to_seq: null as number | null,
      summary_covers_count: null as number | null,
      summary_strategy: null as string | null,
      summary_generated_at: null as string | null,
      summary_model: null as string | null,
    }
    const cols = { ...nullAll }
    switch (entry.kind) {
      case 'user_input':
        cols.user_text = entry.text
        break
      case 'assistant_message':
        cols.assistant_text = entry.text
        cols.assistant_tool_calls = JSON.stringify(entry.toolCalls)
        break
      case 'tool_result':
        cols.tool_operation_id = entry.operationId
        cols.tool_status = entry.status
        cols.tool_text = entry.text
        cols.tool_truncated = entry.truncated ? 1 : 0
        cols.tool_is_error = entry.isError ? 1 : 0
        cols.tool_code = entry.code ?? null
        cols.tool_chart = entry.chart === undefined ? null : JSON.stringify(entry.chart)
        cols.tool_user_supplied_inputs = entry.userSuppliedInputs === undefined ? null : serializeToolUserSuppliedInputs(entry.userSuppliedInputs)
        break
      case 'system_revision':
        cols.system_revision = entry.revision
        cols.system_changed_sections = JSON.stringify(entry.changedSections)
        cols.system_tools_added = entry.toolsAdded === undefined ? null : JSON.stringify(entry.toolsAdded)
        cols.system_tools_removed = entry.toolsRemoved === undefined ? null : JSON.stringify(entry.toolsRemoved)
        break
      case 'summary':
        cols.summary_id = entry.summaryId
        cols.summary_from_seq = entry.fromSeq
        cols.summary_to_seq = entry.toSeq
        cols.summary_covers_count = entry.coversCount
        cols.summary_strategy = entry.strategy
        cols.summary_generated_at = entry.generatedAt
        cols.summary_model = entry.model ?? null
        break
    }
    try {
      this.#db
        .prepare(
          `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text, assistant_text, assistant_tool_calls, tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error, tool_code, tool_chart, tool_user_supplied_inputs, system_revision, system_changed_sections, system_tools_added, system_tools_removed, summary_id, summary_from_seq, summary_to_seq, summary_covers_count, summary_strategy, summary_generated_at, summary_model)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.id,
          entry.conversationId,
          actorId,
          entry.seq,
          entry.kind,
          entry.createdAt,
          entry.runId ?? null,
          cols.user_text,
          cols.assistant_text,
          cols.assistant_tool_calls,
          cols.tool_operation_id,
          cols.tool_status,
          cols.tool_text,
          cols.tool_truncated,
          cols.tool_is_error,
          cols.tool_code,
          cols.tool_chart,
          cols.tool_user_supplied_inputs,
          cols.system_revision,
          cols.system_changed_sections,
          cols.system_tools_added,
          cols.system_tools_removed,
          cols.summary_id,
          cols.summary_from_seq,
          cols.summary_to_seq,
          cols.summary_covers_count,
          cols.summary_strategy,
          cols.summary_generated_at,
          cols.summary_model
        )
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new RuntimeStoreError('conflict', 'session entry id or conversation seq conflicted', {
          ...(draft.runId === undefined ? {} : { runId: draft.runId }),
        })
      }
      throw error
    }
    if (entry.kind === 'assistant_message') {
      if (entry.attempt !== undefined || entry.privateState !== undefined) {
        this.#db
          .prepare('INSERT INTO runtime_session_entry_internal (entry_id, assistant_attempt, private_state) VALUES (?, ?, ?)')
          .run(entry.id, entry.attempt ?? null, entry.privateState === undefined ? null : JSON.stringify(entry.privateState))
      }
    } else if (entry.kind === 'summary') {
      this.#db
        .prepare('INSERT INTO runtime_session_entry_internal (entry_id, summary_attempt, summary_budget, summary_text) VALUES (?, ?, ?, ?)')
        .run(entry.id, entry.attempt, entry.budget, entry.text)
    }

    const events: RunEvent[] = []
    if (entry.runId !== undefined) {
      if (entry.kind === 'assistant_message') {
        const toolCalls = entry.toolCalls.map((call) => ({
          operationId: call.operationId,
          ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
        }))
        events.push(
          this.#emitEvent(entry.runId, 'message.completed', createdAt, {
            entryId: entry.id,
            messageId: entry.id,
            text: entry.text,
            ...(toolCalls.length === 0 ? {} : { toolCalls }),
          })
        )
      }
      events.push(this.#emitEvent(entry.runId, 'entry.appended', createdAt, { entryId: entry.id, seq: entry.seq, kind: entry.kind }))
    }
    return { entry, events }
  }

  appendSessionEntry(actorId: string, draft: SessionEntryDraft, options?: AppendSessionEntryOptions): AppendSessionEntryResult {
    return this.#write(
      'appendSessionEntry',
      { runId: draft.runId, operationId: draft.kind === 'tool_result' ? draft.operationId : undefined, seq: undefined },
      () => this.#appendEntryInWrite(actorId, draft, options)
    )
  }

  #normalizeEntriesQuery(query?: EntriesPageQuery): { afterSeq: number; limit: number } {
    const afterSeq = query?.afterSeq ?? 0
    if (typeof afterSeq !== 'number' || !Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new RuntimeStoreError('invalid_after_seq', 'afterSeq must be a non-negative integer')
    }
    const limit = query?.limit ?? ENTRIES_LIMIT_DEFAULT
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > ENTRIES_LIMIT_MAX) {
      throw new RuntimeStoreError('invalid_limit', `limit must be an integer between 1 and ${ENTRIES_LIMIT_MAX}`)
    }
    return { afterSeq, limit }
  }

  #assertConversationOwned(actorId: string, conversationId: string): void {
    requireNonEmptyString(actorId, 'actorId')
    requireId(conversationId, 'conversationId')
    const row = this.#db.prepare('SELECT actor_id FROM runtime_conversations WHERE id = ?').get(conversationId) as unknown as { actor_id: string } | undefined
    if (row === undefined) throw new RuntimeStoreError('not_found', 'conversation not found', { conversationId } as RuntimeStoreErrorDetails)
    if (row.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'conversation not owned', { conversationId } as RuntimeStoreErrorDetails)
  }

  #loadEntriesPage(actorId: string, conversationId: string, afterSeq: number, limit: number): EntryRow[] {
    return this.#db
      .prepare(`SELECT ${ENTRY_VISIBLE_COLS} FROM runtime_session_entries WHERE conversation_id = ? AND actor_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(conversationId, actorId, afterSeq, limit + 1) as unknown as EntryRow[]
  }

  #loadJoinedEntries(conversationId: string, afterSeq: number | null): EntryJoinedRow[] {
    const sql = `SELECT ${ENTRY_JOINED_COLS}, ${ENTRY_JOINED_INTERNAL_COLS} FROM runtime_session_entries e LEFT JOIN runtime_session_entry_internal i ON i.entry_id = e.id
      WHERE e.conversation_id = ?${afterSeq === null ? '' : ' AND e.seq > ?'} ORDER BY e.seq ASC`
    const stmt = this.#db.prepare(sql)
    const rows = afterSeq === null ? stmt.all(conversationId) : stmt.all(conversationId, afterSeq)
    return rows as unknown as EntryJoinedRow[]
  }

  listConversationEntriesForActor(actorId: string, conversationId: string, afterSeq?: number, limit?: number): EntriesPage {
    return this.#read(() => {
      this.#assertProductConversation(actorId, conversationId)
      // 归属断言先于 query 形态校验：非本人/不存在的会话不因畸形 query 泄漏形态错误（N9 防枚举）。
      const query = this.#normalizeEntriesQuery({ ...(afterSeq === undefined ? {} : { afterSeq }), ...(limit === undefined ? {} : { limit }) })
      const rows = this.#loadEntriesPage(actorId, conversationId, query.afterSeq, query.limit)
      const hasMore = rows.length > query.limit
      const pageRows = hasMore ? rows.slice(0, query.limit) : rows
      const entries: SessionEntryView[] = toSessionEntryViews(pageRows.map(entryFromVisibleRow))
      const nextAfterSeq = hasMore ? entries[entries.length - 1].seq : null
      return { entries, nextAfterSeq }
    })
  }

  listConversationEntriesInternalForActor(actorId: string, conversationId: string, query?: EntriesPageQuery): InternalEntriesPage {
    return this.#read(() => {
      this.#assertConversationOwned(actorId, conversationId)
      const normalized = this.#normalizeEntriesQuery(query)
      const rows = this.#loadJoinedEntries(conversationId, normalized.afterSeq)
      const visibleRows = rows.slice(0, normalized.limit + 1)
      const hasMore = visibleRows.length > normalized.limit
      const pageRows = hasMore ? visibleRows.slice(0, normalized.limit) : visibleRows
      const entries = pageRows.map(entryFromJoinedRow)
      const nextAfterSeq = hasMore ? entries[entries.length - 1].seq : null
      return { entries, nextAfterSeq }
    })
  }

  getSessionEntryInternalForActor(actorId: string, conversationId: string, entryId: string): SessionEntry {
    return this.#read(() => {
      this.#assertConversationOwned(actorId, conversationId)
      requireId(entryId, 'entryId')
      const row = this.#db
        .prepare(
          `SELECT ${ENTRY_JOINED_COLS}, ${ENTRY_JOINED_INTERNAL_COLS} FROM runtime_session_entries e LEFT JOIN runtime_session_entry_internal i ON i.entry_id = e.id
           WHERE e.id = ? AND e.conversation_id = ?`
        )
        .get(entryId, conversationId) as unknown as EntryJoinedRow | undefined
      if (row === undefined) throw new RuntimeStoreError('not_found', 'session entry not found', { conversationId })
      if (row.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'session entry not owned', { conversationId })
      return entryFromJoinedRow(row)
    })
  }

  // ------------------------------------------------------------------ events read

  readRunEvents(actorId: string, runId: string, options?: ReadRunEventsOptions): ReadRunEventsResult {
    return this.#read(() => {
      const run = this.#ownedRun(actorId, runId)
      // 归属断言先于 query 形态校验（防枚举）。
      const afterSeq = options?.afterSeq ?? 0
      if (typeof afterSeq !== 'number' || !Number.isInteger(afterSeq) || afterSeq < 0) {
        throw new RuntimeStoreError('invalid_after_seq', 'afterSeq must be a non-negative integer')
      }
      const limit = options?.limit ?? EVENTS_LIMIT_DEFAULT
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > EVENTS_LIMIT_MAX) {
        throw new RuntimeStoreError('invalid_limit', `limit must be an integer between 1 and ${EVENTS_LIMIT_MAX}`)
      }
      const rows = this.#db
        .prepare('SELECT seq, type, at, payload FROM runtime_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(runId, afterSeq, limit) as unknown as EventRow[]
      const events = rows.map((row) => {
        if (!(PERSISTED_EVENT_TYPES as readonly string[]).includes(row.type)) {
          throw new RuntimeStoreError('event_type_not_persistable', `stored event type is invalid: ${row.type}`)
        }
        return runEvent(runId, Number(row.seq), row.type as RunEventType, row.at, JSON.parse(row.payload))
      })
      return { events, lastEventSeq: Number(run.last_event_seq) }
    })
  }

  readRunEventsSnapshot(actorId: string, runId: string, options?: ReadRunEventsOptions): ReadRunEventsSnapshotResult {
    return this.#read(() => {
      const run = this.getRun(actorId, runId)
      const page = this.readRunEvents(actorId, runId, options)
      return { ...page, run }
    })
  }

  // ------------------------------------------------------------------ audit

  appendAudit(actorId: string, input: AppendAuditInput): RuntimeAuditView {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(input.id, 'audit.id')
    const runId = requireId(input.runId, 'runId')
    const operationId = requireId(input.operationId, 'operationId')
    const inputVersion = requirePositiveInteger(input.inputVersion, 'inputVersion')
    const createdAt = requireTimestamp(input.createdAt, 'createdAt')
    const at = requireTimestamp(input.at, 'at')
    const inputHash = requireNonEmptyString(input.inputHash, 'inputHash')
    const elapsedMs = requireNonNegativeInteger(input.elapsedMs, 'elapsedMs')
    if (input.waitMs !== undefined) requireNonNegativeInteger(input.waitMs, 'waitMs')
    if (input.attempt !== undefined) requirePositiveInteger(input.attempt, 'attempt')
    if (input.httpStatus !== undefined && (!Number.isInteger(input.httpStatus) || input.httpStatus < 100 || input.httpStatus > 599)) {
      throw new RuntimeStoreError('invalid_input', 'httpStatus must be an HTTP status code')
    }
    if (input.code !== undefined) assertEnum(input.code, ERROR_CODES, 'audit.code')
    if (input.toolKind !== undefined) assertEnum(input.toolKind, TOOL_KINDS, 'audit.toolKind')
    if (input.riskLevel !== undefined) assertEnum(input.riskLevel, RISK_LEVELS, 'audit.riskLevel')
    if (input.logInput !== undefined && typeof input.logInput !== 'boolean') throw new RuntimeStoreError('invalid_input', 'logInput must be boolean')
    if (input.logOutput !== undefined && input.logOutput !== false && input.logOutput !== 'summary' && input.logOutput !== true) {
      throw new RuntimeStoreError('invalid_input', 'logOutput must be false|summary|true')
    }
    return this.#write('appendAudit', { runId, operationId }, () => {
      this.#ownedRun(actorId, runId)
      const op = this.#ownedOperation(actorId, runId, operationId)
      if (Number(input.inputVersion) !== Number(op.input_version)) {
        throw new RuntimeStoreError('invalid_input', 'audit inputVersion must match the operation current inputVersion')
      }
      // M-01：审计所有可读出口（reason/actorName/decidedBy/details/input/output）统一使用操作级脱敏（含 secret 路径字面值）。
      const redaction = this.#operationRedaction(operationId, input.redaction, [
        input.rawInput,
        input.rawOutput,
        input.reason,
        input.actorName,
        input.decidedBy,
        input.details,
      ])
      const details = sanitizeAuditDetails(input.details, redaction)
      if (details !== undefined) assertNoForbiddenKeys(details, 'details')
      const toolName = input.toolName ?? op.tool_name
      const toolKind = input.toolKind ?? (op.tool_kind as ToolKind)
      assertEnum(toolKind, TOOL_KINDS, 'audit.toolKind')
      const riskLevel = input.riskLevel ?? (op.risk_level === null ? null : (op.risk_level as RiskLevel))
      if (riskLevel !== null) assertEnum(riskLevel, RISK_LEVELS, 'audit.riskLevel')
      let reason = input.reason === undefined ? null : redactText(requireNonEmptyString(input.reason, 'reason'), redaction)

      // logInput / logOutput 语义与 exec/samples 同一出口；redact 失败时省略字段并在 reason 追加 redact_failed。
      let inputCapture: { value: unknown; truncated: boolean } | undefined
      if (input.logInput === true && input.rawInput !== undefined) {
        try {
          const redacted = redactFull(input.rawInput, redaction)
          inputCapture = { value: redacted.value, truncated: redacted.truncated }
        } catch {
          reason = reason === null ? 'redact_failed' : `${reason},redact_failed`
        }
      }
      let outputCapture: { mode: 'summary' | 'full'; value: unknown; truncated: boolean } | undefined
      if (input.logOutput === 'summary' && input.rawOutput !== undefined) {
        try {
          const summary = summarizeOutput(input.rawOutput)
          outputCapture = { mode: 'summary', value: summary, truncated: summary.keysTruncated }
        } catch {
          reason = reason === null ? 'redact_failed' : `${reason},redact_failed`
        }
      } else if (input.logOutput === true && input.rawOutput !== undefined) {
        try {
          const redacted = redactFull(input.rawOutput, redaction)
          outputCapture = { mode: 'full', value: redacted.value, truncated: redacted.truncated }
        } catch {
          reason = reason === null ? 'redact_failed' : `${reason},redact_failed`
        }
      }
      const actorName = input.actorName === undefined ? null : redactText(requireNonEmptyString(input.actorName, 'actorName'), redaction)
      const decidedBy = input.decidedBy === undefined ? null : redactText(requireNonEmptyString(input.decidedBy, 'decidedBy'), redaction)
      const argsDigest = input.argsDigest === undefined ? null : requireNonEmptyString(input.argsDigest, 'argsDigest')
      this.#db
        .prepare(
          `INSERT INTO runtime_audit_log (id, run_id, operation_id, input_version, decision_id, attempt, actor_id, actor_name, decided_by, tool_name, tool_kind, risk_level, outbound, ok, code, reason, http_status, input_hash, args_digest, input_json, output_json, details_json, elapsed_ms, wait_ms, capset, capset_version, provider_call_id, created_at, at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          runId,
          operationId,
          inputVersion,
          input.attempt ?? null,
          actorId,
          actorName,
          decidedBy,
          toolName,
          toolKind,
          riskLevel,
          input.outbound ? 1 : 0,
          input.ok ? 1 : 0,
          input.code ?? null,
          reason,
          input.httpStatus ?? null,
          inputHash,
          argsDigest,
          inputCapture === undefined ? null : JSON.stringify(inputCapture),
          outputCapture === undefined ? null : JSON.stringify(outputCapture),
          details === undefined ? null : JSON.stringify(details),
          elapsedMs,
          input.waitMs ?? null,
          input.capset === undefined ? null : requireNonEmptyString(input.capset, 'capset'),
          input.capsetVersion === undefined ? null : requireNonEmptyString(input.capsetVersion, 'capsetVersion'),
          input.providerCallId === undefined ? null : requireNonEmptyString(input.providerCallId, 'providerCallId'),
          createdAt,
          at
        )
      const row = this.#db.prepare(`SELECT ${AUDIT_COLS} FROM runtime_audit_log WHERE id = ?`).get(id) as unknown as AuditRow
      return auditView(row, redaction)
    })
  }

  getAudit(actorId: string, auditId: string): RuntimeAuditView {
    return this.#read(() => {
      requireNonEmptyString(actorId, 'actorId')
      requireId(auditId, 'auditId')
      const row = this.#db.prepare(`SELECT ${AUDIT_COLS} FROM runtime_audit_log WHERE id = ?`).get(auditId) as unknown as AuditRow | undefined
      if (row === undefined) throw new RuntimeStoreError('not_found', 'audit record not found')
      if (row.actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'audit record not owned')
      return auditView(row, this.#operationRedaction(row.operation_id))
    })
  }

  listAudits(actorId: string, runId: string): readonly RuntimeAuditView[] {
    return this.#read(() => {
      this.#ownedRun(actorId, runId)
      const rows = this.#db
        .prepare(`SELECT ${AUDIT_COLS} FROM runtime_audit_log WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`)
        .all(runId, actorId) as unknown as AuditRow[]
      return rows.map((row) => auditView(row, this.#operationRedaction(row.operation_id)))
    })
  }

  // ------------------------------------------------------------------ tool evidence

  recordToolEvidence(actorId: string, input: RecordToolEvidenceInput): RuntimeToolEvidenceView {
    requireNonEmptyString(actorId, 'actorId')
    const id = requireId(input.id, 'evidence.id')
    const runId = requireId(input.runId, 'runId')
    const operationId = requireId(input.operationId, 'operationId')
    const inputVersion = requirePositiveInteger(input.inputVersion, 'inputVersion')
    const createdAt = requireTimestamp(input.createdAt, 'createdAt')
    if (!(['result', 'failure', 'unknown', 'recovery'] as readonly string[]).includes(input.kind)) {
      throw new RuntimeStoreError('invalid_input', 'evidence kind is invalid')
    }
    if (typeof input.ok !== 'boolean' || typeof input.outbound !== 'boolean') {
      throw new RuntimeStoreError('invalid_input', 'evidence ok/outbound must be booleans')
    }
    if (input.code !== undefined) assertEnum(input.code, ERROR_CODES, 'evidence.code')
    if (input.elapsedMs !== undefined) requireNonNegativeInteger(input.elapsedMs, 'elapsedMs')
    if (input.waitMs !== undefined) requireNonNegativeInteger(input.waitMs, 'waitMs')
    if (input.summary !== undefined && typeof input.summary !== 'string') throw new RuntimeStoreError('invalid_input', 'evidence summary must be a string')
    return this.#write('recordToolEvidence', { runId, operationId }, () => {
      this.#ownedRun(actorId, runId)
      this.#rejectLegacyInWrite(runId, 'recordToolEvidence')
      const op = this.#ownedOperation(actorId, runId, operationId)
      if (Number(input.inputVersion) !== Number(op.input_version)) {
        throw new RuntimeStoreError('invalid_input', 'evidence inputVersion must match the operation current inputVersion')
      }
      // M-01：证据 summary/chart/reason 与视图二次脱敏均使用操作级脱敏（含 secret 路径字面值）。
      const redaction = this.#operationRedaction(operationId, input.redaction, [input.summary, input.chart, input.reason])
      const sanitizedSummary = input.summary === undefined ? undefined : sanitizeMaskedSummary(input.summary, redaction)
      const sanitizedChart = input.chart === undefined ? undefined : sanitizeMaskedChart(input.chart, redaction)
      const chartDropped = input.chart !== undefined && sanitizedChart === undefined
      const truncated = sanitizedSummary?.truncated === true || chartDropped
      const reason = input.reason === undefined ? null : redactText(requireNonEmptyString(input.reason, 'reason'), redaction)
      if (input.auditId !== undefined) {
        requireId(input.auditId, 'auditId')
        const audit = this.#db.prepare('SELECT run_id, operation_id FROM runtime_audit_log WHERE id = ?').get(input.auditId) as unknown as
          { run_id: string; operation_id: string } | undefined
        if (audit === undefined || audit.run_id !== runId || audit.operation_id !== operationId) {
          throw new RuntimeStoreError('invalid_input', 'evidence auditId must reference an audit record of the same operation')
        }
      }
      this.#db
        .prepare(
          `INSERT INTO runtime_tool_evidence (id, run_id, operation_id, input_version, kind, ok, outbound, code, reason, summary, truncated, chart_json, elapsed_ms, wait_ms, audit_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          runId,
          operationId,
          inputVersion,
          input.kind,
          input.ok ? 1 : 0,
          input.outbound ? 1 : 0,
          input.code ?? null,
          reason,
          sanitizedSummary?.text ?? null,
          input.summary === undefined && input.chart === undefined ? null : truncated ? 1 : 0,
          sanitizedChart === undefined ? null : JSON.stringify(sanitizedChart),
          input.elapsedMs ?? null,
          input.waitMs ?? null,
          input.auditId ?? null,
          createdAt
        )
      const row = this.#db.prepare(`SELECT ${EVIDENCE_COLS} FROM runtime_tool_evidence WHERE id = ?`).get(id) as unknown as EvidenceRow
      return evidenceView(row, redaction)
    })
  }

  getToolEvidence(actorId: string, evidenceId: string): RuntimeToolEvidenceView {
    return this.#read(() => {
      requireNonEmptyString(actorId, 'actorId')
      requireId(evidenceId, 'evidenceId')
      const joined = this.#db
        .prepare(
          `SELECT ${EVIDENCE_COLS.split(', ')
            .map((column) => `e.${column}`)
            .join(', ')}, r.actor_id AS runner_actor_id
           FROM runtime_tool_evidence e JOIN runtime_runs r ON r.id = e.run_id WHERE e.id = ?`
        )
        .get(evidenceId) as unknown as (EvidenceRow & { runner_actor_id: string }) | undefined
      if (joined === undefined) throw new RuntimeStoreError('not_found', 'tool evidence not found')
      if (joined.runner_actor_id !== actorId) throw new RuntimeStoreError('not_owned', 'tool evidence not owned')
      return evidenceView(joined, this.#operationRedaction(joined.operation_id))
    })
  }

  listToolEvidence(actorId: string, runId: string, operationId?: string): readonly RuntimeToolEvidenceView[] {
    return this.#read(() => {
      this.#ownedRun(actorId, runId)
      const rows = (operationId === undefined
        ? this.#db.prepare(`SELECT ${EVIDENCE_COLS} FROM runtime_tool_evidence WHERE run_id = ? ORDER BY created_at ASC, id ASC`).all(runId)
        : this.#db
            .prepare(`SELECT ${EVIDENCE_COLS} FROM runtime_tool_evidence WHERE run_id = ? AND operation_id = ? ORDER BY created_at ASC, id ASC`)
            .all(runId, requireId(operationId, 'operationId'))) as unknown as EvidenceRow[]
      return rows.map((row) => evidenceView(row, this.#operationRedaction(row.operation_id)))
    })
  }
}

// ---------------------------------------------------------------------------
// 公开构造器
// ---------------------------------------------------------------------------

function ensureParent(path: string): void {
  if (path === ':memory:') return
  mkdirSync(dirname(path), { recursive: true })
}

function closeDbQuietly(db: DatabaseSync): void {
  try {
    db.close()
  } catch {
    // close 失败不掩盖上层错误
  }
}

/**
 * 包装一个已打开的 SQLite 连接（不抢锁、不建锁文件）；`close()` 会关闭该连接。
 * 缺省在包装时幂等执行 `ensureRuntimeSchema`（只发 CREATE ... IF NOT EXISTS，不触碰旧表）。
 */
export function createRuntimeStore(db: DatabaseSync, options: CreateRuntimeStoreOptions = {}): RuntimeStore & WaitInputReplayStore {
  if (options.ensureSchema !== false) ensureRuntimeSchema(db)
  return new InternalStore(db, options.logger, () => closeDbQuietly(db), options.onEventsCommitted)
}

/**
 * 打开（或创建）一个运行时聚合库：先抢 `<db>.lock` 单写锁（除非 `lock:false` 或 `:memory:`），
 * 再设 busy_timeout、幂等建立新表（只建新表，绝不调用旧建表/重建路径），不设置/改写 journal_mode。
 */
export function openRuntimeStore(path: string, options: OpenRuntimeStoreOptions = {}): RuntimeStore & WaitInputReplayStore {
  ensureParent(path)
  const lock: DbLock | undefined = options.lock === false || path === ':memory:' ? undefined : acquireDatabaseLock(path)
  let db: DatabaseSync
  try {
    db = new DatabaseSync(path)
  } catch (error) {
    lock?.release()
    throw error
  }
  try {
    const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS))
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    if (options.ensureSchema !== false) ensureRuntimeSchema(db)
  } catch (error) {
    closeDbQuietly(db)
    lock?.release()
    throw error
  }
  return new InternalStore(
    db,
    options.logger,
    () => {
      closeDbQuietly(db)
      lock?.release()
    },
    options.onEventsCommitted
  )
}
