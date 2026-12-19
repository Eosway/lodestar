/**
 * W1c：运行时聚合存储的可判别错误。
 *
 * 仓储层只抛本类（或 W1b 的 `SessionEntryError` / 既有 `StoreBusyError`）；
 * 上层（W3b）按 `code` 映射 HTTP 码，不靠匹配消息字符串。
 */
export type RuntimeStoreErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'not_owned'
  | 'conflict'
  | 'active_run_exists'
  | 'conversation_busy'
  | 'conversation_archived'
  | 'run_terminal'
  | 'run_blocked_by_unknown'
  | 'run_finished'
  | 'run_blocked_by_pending_operation'
  | 'operation_not_dispatchable'
  | 'operation_not_settleable'
  | 'operation_unknown_state'
  | 'evidence_required'
  | 'wait_already_decided'
  | 'wait_already_submitted'
  | 'wait_expired'
  | 'wait_cancelled'
  | 'wait_kind_mismatch'
  | 'wait_input_version_conflict'
  | 'wait_not_open'
  | 'invalid_decision'
  | 'invalid_idempotency_key'
  | 'idempotency_key_conflict'
  | 'invalid_wait_input'
  | 'invalid_after_seq'
  | 'invalid_limit'
  | 'event_payload_too_large'
  | 'event_payload_unserializable'
  | 'event_type_not_persistable'
  | 'event_sequence_gap'
  | 'invalid_audit_details'

/** 允许随错误携带的安全细节：只放 id / 码 / 序号，绝不放请求体、DB 行或 secret。 */
export type RuntimeStoreErrorDetails = Readonly<Record<string, string | number | boolean>>

/** 等待输入校验失败时返回给调用方的结构化细节（仅 path/message/keyword，无原值）。 */
export interface RuntimeWaitInputDetails {
  readonly missing: readonly string[]
  readonly errors: readonly {
    readonly path: string
    readonly message: string
    readonly keyword?: string
  }[]
}

export class RuntimeStoreError extends Error {
  readonly code: RuntimeStoreErrorCode
  readonly details: RuntimeStoreErrorDetails | undefined
  readonly waitInputDetails: RuntimeWaitInputDetails | undefined

  constructor(code: RuntimeStoreErrorCode, message: string, details?: RuntimeStoreErrorDetails, waitInputDetails?: RuntimeWaitInputDetails) {
    super(message)
    this.name = 'RuntimeStoreError'
    this.code = code
    this.details = details
    this.waitInputDetails = waitInputDetails
  }
}

/**
 * 存储层可判别错误：写锁等待超时（SQLITE_BUSY / SQLITE_LOCKED）。
 * 旧错误模块已退场，运行时聚合存储保留该错误供上层区分存储繁忙与业务拒绝。
 */
export class StoreBusyError extends Error {
  readonly code = 'STORE_BUSY'
  readonly operation: string

  constructor(operation: string, cause: unknown) {
    super(`存储繁忙：${operation} 在 busy_timeout 内未获得写锁`, { cause })
    this.name = 'StoreBusyError'
    this.operation = operation
  }
}
