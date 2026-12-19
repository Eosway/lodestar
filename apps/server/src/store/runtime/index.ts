/**
 * W1c：运行时聚合存储（独立新迁移 + 仓储/事务/发件箱/审计/工具证据）。
 *
 * 只做持久化与查询；run 状态机/调度器/HTTP/SSE/pi 调用属 W2b/W3b/W5。
 * 仅经 `store/index.ts` 增量导出；包根导出面（export-surface.test.ts）保持不变。
 */
export { RuntimeStoreError } from './errors.js'
export type { RuntimeStoreErrorCode, RuntimeStoreErrorDetails, RuntimeWaitInputDetails } from './errors.js'
export { createRuntimeStore, openRuntimeStore } from './store.js'
export type { WaitInputReplayStore } from './store.js'
export {
  ensureRuntimeSchema,
  RUNTIME_SCHEMA_VERSION,
  RUNTIME_TABLES,
  RUNTIME_INDEXES,
  RUNTIME_TRIGGERS,
  LEGACY_STORE_TABLES,
  RUNTIME_SCHEMA_SQL,
} from './schema.js'
export {
  HARD_FORBIDDEN_KEYS,
  AUDIT_DETAILS_ALLOWED_KEYS,
  FORM_LABEL_MAX_CHARS,
  canonicalJson,
  requestBodyDigest,
  sanitizeWaitForm,
  sanitizeAuditDetails,
  deriveSecretFieldPaths,
  mergeOperationArgs,
  composeRedaction,
  redactText,
} from './helpers.js'
export type {
  AcceptRunSubmissionInput,
  AcceptRunSubmissionResult,
  AppendAuditInput,
  AppendSessionEntryOptions,
  AppendSessionEntryResult,
  ApplyToolBatchEntry,
  ApplyToolBatchInput,
  ApplyToolBatchResult,
  ApprovedOperationSnapshot,
  AuditInputCapture,
  AuditOutputCapture,
  CancelRunResult,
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
  OpenRuntimeStoreOptions,
  OpenWaitInput,
  OperationMutationResult,
  ReadRunEventsOptions,
  ReadRunEventsResult,
  ReadRunEventsSnapshotResult,
  RecordRunSubmissionInput,
  RecordToolEvidenceInput,
  ResolveUnknownOperationInput,
  ResolvedOperationOutcome,
  RunMutationResult,
  RuntimeAuditView,
  RuntimeEventsCommittedListener,
  RuntimeLogFields,
  RuntimeRunSubmission,
  RuntimeStore,
  RuntimeStoreOptions,
  RuntimeStoreLogger,
  RuntimeToolEvidenceView,
  SessionEntryDraft,
  SessionEntryDraftBase,
  SettleOperationInput,
  SubmitWaitInputInput,
  SubmitWaitInputResult,
  ToolEvidenceKind,
  UpdateRunStatusInput,
  UpdateRunStatusResult,
  WaitFormFieldInput,
  WaitFormInput,
  WaitMutationResult,
} from './types.js'
export { TOOL_EVIDENCE_KINDS } from './types.js'
