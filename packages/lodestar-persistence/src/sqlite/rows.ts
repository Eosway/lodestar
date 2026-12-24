/** Explicit SQLite column lists for the frozen v1 runtime schema. */
export const RUN_COLS =
  'id, conversation_id, actor_id, status, failure_code, failure_message, failure_retryable, cancel_requested_at, last_event_seq, answer, started_at, ended_at, created_at, updated_at'
export const OP_COLS =
  'id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, args_summary, outcome_kind, outcome_outbound, outcome_code, outcome_reason, outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_result_summary, outcome_result_chart, outcome_elapsed_ms, outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, tool_call_id, created_at, updated_at'
export const WAIT_COLS =
  'id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id'
export const DECISION_COLS = 'id, wait_id, operation_id, input_version, action, actor_id, actor_name, decided_at'
export const SUBMISSION_COLS = 'id, wait_id, operation_id, input_version, operation_status, missing_json, validation_errors_json, submitted_at, submitted_by'
export const AUDIT_COLS =
  'id, run_id, operation_id, input_version, decision_id, attempt, actor_id, actor_name, decided_by, tool_name, tool_kind, risk_level, outbound, ok, code, reason, http_status, input_hash, input_json, output_json, details_json, elapsed_ms, wait_ms, capset, capset_version, provider_call_id, created_at, at'
export const EVIDENCE_COLS =
  'id, run_id, operation_id, input_version, kind, ok, outbound, code, reason, summary, truncated, chart_json, elapsed_ms, wait_ms, audit_id, created_at'
export const CONVERSATION_SELECT_COLS = 'id, actor_id, created_at, title, archived_at, origin'
export const ENTRY_VISIBLE_FIELDS = [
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
export const ENTRY_INTERNAL_FIELDS = ['assistant_attempt', 'private_state', 'summary_attempt', 'summary_budget', 'summary_text'] as const
export const ENTRY_VISIBLE_COLS = ENTRY_VISIBLE_FIELDS.join(', ')
export const ENTRY_JOINED_COLS = ENTRY_VISIBLE_FIELDS.map((field) => `e.${field}`).join(', ')
export const ENTRY_JOINED_INTERNAL_COLS = ENTRY_INTERNAL_FIELDS.map((field) => `i.${field}`).join(', ')

/** Neutral storage row values: persistence never exposes driver connections or SQL text. */
export type StorageValue = string | number | bigint | null | Uint8Array
export type StorageRow = Record<string, StorageValue>
