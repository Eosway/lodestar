import type { DatabaseSync } from 'node:sqlite'

import {
  CONFIRMATION_CARDS,
  DECISION_ACTIONS,
  RUN_EVENT_TYPES,
  RUN_STATUSES,
  RISK_LEVELS,
  TOOL_KINDS,
  WAIT_KINDS,
  WAIT_STATUSES,
  OPERATION_STATUSES,
  SESSION_ENTRY_VIEW_KINDS,
} from '@eosway/lodestar-spec'
import { RUN_TERMINAL_STATUSES } from '@eosway/lodestar-spec'
import { SUMMARY_STRATEGIES, TOOL_RESULT_OUTCOMES } from '@eosway/lodestar-runtime'

import { TOOL_EVIDENCE_KINDS } from './types.js'

/**
 * v0.4.1：运行时聚合存储的版本化迁移与建表。
 *
 * 新库直接建当前 CHECK；0.4.0 旧库按 `PRAGMA user_version` 在单事务内重建
 * runtime_operations / runtime_waits / runtime_audit_log / runtime_events 四表，
 * 新 CHECK 同时接受历史 `ui.navigate` 旧值以保留旧行，旧行绝不重写为新语义。
 * 不调用旧 0.3.x 建表/补列/重建路径，也不触碰旧五表。
 */

function sqlList(values: readonly string[]): string {
  return values.map((value) => `'${value.replace(/'/g, "''")}'`).join(', ')
}

/** 非终态 run 词表（部分唯一索引：同会话同一时刻仅一个非终态 run）。 */
const ACTIVE_RUN_STATUSES = RUN_STATUSES.filter((status) => !(RUN_TERMINAL_STATUSES as readonly string[]).includes(status))

/** 持久事件闭集：恰 10 类，不含瞬态 `message.delta`。 */
const PERSISTED_EVENT_TYPES = RUN_EVENT_TYPES.filter((type) => type !== ('message.delta' as unknown as (typeof RUN_EVENT_TYPES)[number]))

if (PERSISTED_EVENT_TYPES.length !== 10 || (PERSISTED_EVENT_TYPES as readonly string[]).includes('message.delta')) {
  throw new Error('W1c runtime schema expects exactly 10 persisted event types without message.delta')
}

/** v0.4.1 当前 schema 版本（由 `PRAGMA user_version` 记录）。 */
export const RUNTIME_SCHEMA_VERSION = 1

/**
 * SQL CHECK 同时接受历史旧值（0.4.0 的 ui.navigate）与当前值；旧值仅用于读取旧行，
 * 新代码只写当前 TOOL_KINDS / RUN_EVENT_TYPES（旧值不会由当前公开类型接受）。
 */
const ACCEPTED_TOOL_KINDS = [...new Set([...TOOL_KINDS, 'ui.navigate'])]
const ACCEPTED_EVENT_TYPES = [...new Set([...PERSISTED_EVENT_TYPES, 'ui.navigate'])]

export const RUNTIME_TABLES = [
  'runtime_conversations',
  'runtime_runs',
  'runtime_operations',
  'runtime_operation_inputs',
  'runtime_waits',
  'runtime_decisions',
  'runtime_input_submissions',
  'runtime_idempotency',
  'runtime_run_submissions',
  'runtime_events',
  'runtime_session_entries',
  'runtime_session_entry_internal',
  'runtime_audit_log',
  'runtime_tool_evidence',
] as const

export const RUNTIME_INDEXES = [
  'idx_runtime_runs_actor_created',
  'idx_runtime_runs_conversation',
  'idx_runtime_runs_conversation_active',
  'idx_runtime_runs_checkpoint',
  'idx_runtime_operations_run_created',
  'idx_runtime_operations_run_tool_call',
  'idx_runtime_waits_run_created',
  'idx_runtime_waits_operation_open',
  'idx_runtime_decisions_wait',
  'idx_runtime_decisions_operation',
  'idx_runtime_input_submissions_wait',
  'idx_runtime_run_submissions_run',
  'idx_runtime_session_entries_conversation_seq',
  'idx_runtime_audit_operation',
  'idx_runtime_audit_run',
  'idx_runtime_tool_evidence_operation',
  'idx_runtime_tool_evidence_run',
] as const

export const RUNTIME_TRIGGERS = [
  'trg_runtime_decisions_no_update',
  'trg_runtime_decisions_no_delete',
  'trg_runtime_idempotency_no_update',
  'trg_runtime_idempotency_no_delete',
  'trg_runtime_run_submissions_no_update',
  'trg_runtime_run_submissions_no_delete',
  'trg_runtime_input_submissions_no_update',
  'trg_runtime_input_submissions_no_delete',
  'trg_runtime_session_entries_no_update',
  'trg_runtime_session_entries_no_delete',
  'trg_runtime_session_entry_internal_no_update',
  'trg_runtime_session_entry_internal_no_delete',
  'trg_runtime_events_no_update',
  'trg_runtime_events_no_delete',
  'trg_runtime_audit_log_no_update',
  'trg_runtime_audit_log_no_delete',
  'trg_runtime_tool_evidence_no_update',
  'trg_runtime_tool_evidence_no_delete',
  'trg_runtime_operation_inputs_no_update',
  'trg_runtime_operation_inputs_no_delete',
  'trg_runtime_operations_no_requeue',
] as const

/** 旧库表名（只读冻结）；用于报告与测试断言新表外键不指向它们。 */
export const LEGACY_STORE_TABLES = ['runs', 'run_events', 'conversations', 'tool_invocations', 'items'] as const

function immutableTriggers(table: string): string {
  return `
    CREATE TRIGGER IF NOT EXISTS trg_${table}_no_update BEFORE UPDATE ON ${table}
    BEGIN SELECT RAISE(ABORT, 'runtime_${table}_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS trg_${table}_no_delete BEFORE DELETE ON ${table}
    BEGIN SELECT RAISE(ABORT, 'runtime_${table}_immutable'); END;
  `
}

function createTablePrefix(tableName: string, ifNotExists: boolean): string {
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName}`
}

function operationsTableSql(tableName: string, ifNotExists: boolean): string {
  return `${createTablePrefix(tableName, ifNotExists)} (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tool_kind TEXT NOT NULL CHECK (tool_kind IN (${sqlList(ACCEPTED_TOOL_KINDS)})),
    risk_level TEXT CHECK (risk_level IS NULL OR risk_level IN (${sqlList(RISK_LEVELS)})),
    status TEXT NOT NULL CHECK (status IN (${sqlList(OPERATION_STATUSES)})),
    input_version INTEGER NOT NULL CHECK (input_version >= 1),
    args_summary TEXT,
    args_digest TEXT,
    execution_args TEXT NOT NULL,
    secret_fields TEXT,
    outcome_kind TEXT CHECK (outcome_kind IS NULL OR outcome_kind IN ('succeeded', 'failed', 'rejected', 'expired', 'cancelled', 'unknown')),
    outcome_outbound INTEGER CHECK (outcome_outbound IS NULL OR outcome_outbound IN (0, 1)),
    outcome_code TEXT,
    outcome_reason TEXT,
    outcome_retryable INTEGER CHECK (outcome_retryable IS NULL OR outcome_retryable IN (0, 1)),
    outcome_audit_id TEXT,
    outcome_decision_id TEXT,
    outcome_wait_id TEXT,
    outcome_result_summary TEXT,
    outcome_result_chart TEXT,
    outcome_elapsed_ms INTEGER,
    outcome_wait_ms INTEGER,
    current_wait_id TEXT,
    decision_id TEXT,
    decision_actor_id TEXT,
    tool_call_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((status IN ('succeeded', 'failed', 'rejected', 'expired', 'cancelled', 'unknown')) = (outcome_kind IS NOT NULL)),
    CHECK (outcome_kind IS NULL OR outcome_kind = status)
  )`
}

function waitsTableSql(tableName: string, ifNotExists: boolean): string {
  return `${createTablePrefix(tableName, ifNotExists)} (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    operation_id TEXT NOT NULL REFERENCES runtime_operations(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(WAIT_KINDS)})),
    status TEXT NOT NULL CHECK (status IN (${sqlList(WAIT_STATUSES)})),
    input_version INTEGER NOT NULL CHECK (input_version >= 1),
    tool_name TEXT NOT NULL,
    tool_kind TEXT NOT NULL CHECK (tool_kind IN (${sqlList(ACCEPTED_TOOL_KINDS)})),
    risk_level TEXT CHECK (risk_level IS NULL OR risk_level IN (${sqlList(RISK_LEVELS)})),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    resolved_at TEXT,
    form_json TEXT,
    summary TEXT,
    args_redacted TEXT,
    card_json TEXT CHECK (card_json IS NULL OR card_json IN (${sqlList(CONFIRMATION_CARDS.map((card) => JSON.stringify(card)))})),
    decision_id TEXT,
    CHECK ((status = 'open') = (resolved_at IS NULL)),
    CHECK (
      (kind = 'input' AND status IN ('open', 'submitted', 'expired', 'cancelled'))
      OR (kind = 'approval' AND status IN ('open', 'approved', 'rejected', 'expired', 'cancelled'))
    )
  )`
}

function eventsTableSql(tableName: string, ifNotExists: boolean): string {
  return `${createTablePrefix(tableName, ifNotExists)} (
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    type TEXT NOT NULL CHECK (type IN (${sqlList(ACCEPTED_EVENT_TYPES)})),
    at TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  )`
}

function auditLogTableSql(tableName: string, ifNotExists: boolean): string {
  return `${createTablePrefix(tableName, ifNotExists)} (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    operation_id TEXT NOT NULL REFERENCES runtime_operations(id) ON DELETE RESTRICT,
    input_version INTEGER NOT NULL CHECK (input_version >= 1),
    decision_id TEXT,
    attempt INTEGER,
    actor_id TEXT NOT NULL,
    actor_name TEXT,
    decided_by TEXT,
    tool_name TEXT NOT NULL,
    tool_kind TEXT NOT NULL CHECK (tool_kind IN (${sqlList(ACCEPTED_TOOL_KINDS)})),
    risk_level TEXT CHECK (risk_level IS NULL OR risk_level IN (${sqlList(RISK_LEVELS)})),
    outbound INTEGER NOT NULL CHECK (outbound IN (0, 1)),
    ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
    code TEXT,
    reason TEXT,
    http_status INTEGER,
    input_hash TEXT NOT NULL,
    args_digest TEXT,
    input_json TEXT,
    output_json TEXT,
    details_json TEXT,
    elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms >= 0),
    wait_ms INTEGER CHECK (wait_ms IS NULL OR wait_ms >= 0),
    capset TEXT,
    capset_version TEXT,
    provider_call_id TEXT,
    created_at TEXT NOT NULL,
    at TEXT NOT NULL
  )`
}

const OPERATIONS_RUN_CREATED_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_runtime_operations_run_created ON runtime_operations(run_id, created_at, id)`
const OPERATIONS_RUN_TOOL_CALL_INDEX_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_operations_run_tool_call ON runtime_operations(run_id, tool_call_id) WHERE tool_call_id IS NOT NULL`
const WAITS_RUN_CREATED_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_runtime_waits_run_created ON runtime_waits(run_id, created_at, id)`
const WAITS_OPERATION_OPEN_INDEX_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_waits_operation_open ON runtime_waits(operation_id) WHERE status = 'open'`
const AUDIT_OPERATION_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_runtime_audit_operation ON runtime_audit_log(operation_id, created_at, id)`
const AUDIT_RUN_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_runtime_audit_run ON runtime_audit_log(run_id, created_at, id)`
const OPERATIONS_NO_REQUEUE_TRIGGER_SQL = `
  CREATE TRIGGER IF NOT EXISTS trg_runtime_operations_no_requeue BEFORE UPDATE OF status ON runtime_operations
  WHEN (OLD.status = 'dispatching' AND NEW.status NOT IN ('dispatching', 'succeeded', 'failed', 'unknown'))
    OR (OLD.status = 'unknown' AND NEW.status NOT IN ('unknown', 'succeeded', 'failed'))
  BEGIN SELECT RAISE(ABORT, 'runtime_operation_no_requeue'); END;
`

export const RUNTIME_SCHEMA_SQL = `
  -- 会话归属（仅新运行态的会话；旧 conversations 表保持只读不复制）。
  CREATE TABLE IF NOT EXISTS runtime_conversations (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    title TEXT,
    archived_at TEXT,
    origin TEXT NOT NULL DEFAULT 'internal' CHECK (origin IN ('product', 'internal'))
  );

  -- 逻辑 runs：六态（无 cancelling）；failure 仅 failed；ended_at 仅终态；answer 仅 completed。
  CREATE TABLE IF NOT EXISTS runtime_runs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT REFERENCES runtime_conversations(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (${sqlList(RUN_STATUSES)})),
    failure_code TEXT,
    failure_message TEXT,
    failure_retryable INTEGER CHECK (failure_retryable IS NULL OR failure_retryable IN (0, 1)),
    cancel_requested_at TEXT,
    last_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
    answer TEXT,
    started_at TEXT,
    ended_at TEXT,
    checkpoint_phase TEXT,
    checkpoint_revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (failure_code IS NULL AND failure_message IS NULL AND failure_retryable IS NULL)
      OR (failure_code IS NOT NULL AND failure_message IS NOT NULL AND failure_retryable IS NOT NULL)
    ),
    CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
    CHECK (status = 'completed' OR answer IS NULL),
    CHECK ((status IN (${sqlList(RUN_TERMINAL_STATUSES)})) = (ended_at IS NOT NULL))
  );

  CREATE INDEX IF NOT EXISTS idx_runtime_runs_actor_created ON runtime_runs(actor_id, created_at, id);
  CREATE INDEX IF NOT EXISTS idx_runtime_runs_conversation ON runtime_runs(conversation_id, created_at);
  -- 同会话同一时刻仅一个非终态 run（queued|running|waiting）。
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_runs_conversation_active ON runtime_runs(conversation_id)
    WHERE conversation_id IS NOT NULL AND status IN (${sqlList(ACTIVE_RUN_STATUSES)});

  -- 操作：原始执行参数只放内部 execution_args / secret_fields；公开列只有已脱敏 args_summary。
  ${operationsTableSql('runtime_operations', true)};

  ${OPERATIONS_RUN_CREATED_INDEX_SQL};
  ${OPERATIONS_RUN_TOOL_CALL_INDEX_SQL};

  -- 每个操作输入版本唯一：operationId + inputVersion 主键（等价于“版本不重复”，与 run 无关）。
  CREATE TABLE IF NOT EXISTS runtime_operation_inputs (
    operation_id TEXT NOT NULL REFERENCES runtime_operations(id) ON DELETE RESTRICT,
    input_version INTEGER NOT NULL CHECK (input_version >= 1),
    created_at TEXT NOT NULL,
    values_redacted TEXT NOT NULL,
    values_internal TEXT NOT NULL,
    PRIMARY KEY (operation_id, input_version)
  );

  -- 等待：表单 schema 白名单裁剪后落库；secret 表单值绝不进此表。
  ${waitsTableSql('runtime_waits', true)};

  ${WAITS_RUN_CREATED_INDEX_SQL};
  -- 同一操作同一时刻至多一个 open 等待。
  ${WAITS_OPERATION_OPEN_INDEX_SQL};

  -- 不可变决定：每 wait 唯一（显式唯一索引，去掉即测试红）。
  CREATE TABLE IF NOT EXISTS runtime_decisions (
    id TEXT PRIMARY KEY,
    wait_id TEXT NOT NULL REFERENCES runtime_waits(id) ON DELETE RESTRICT,
    operation_id TEXT NOT NULL REFERENCES runtime_operations(id) ON DELETE RESTRICT,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    input_version INTEGER NOT NULL CHECK (input_version >= 1),
    action TEXT NOT NULL CHECK (action IN (${sqlList(DECISION_ACTIONS)})),
    actor_id TEXT NOT NULL,
    actor_name TEXT,
    decided_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_decisions_wait ON runtime_decisions(wait_id);
  CREATE INDEX IF NOT EXISTS idx_runtime_decisions_operation ON runtime_decisions(operation_id);

  -- 不可变补参回执（不含 runId 的公开视图；列上的 run_id 仅供归属过滤）。
  CREATE TABLE IF NOT EXISTS runtime_input_submissions (
    id TEXT PRIMARY KEY,
    wait_id TEXT NOT NULL REFERENCES runtime_waits(id) ON DELETE RESTRICT,
    operation_id TEXT NOT NULL REFERENCES runtime_operations(id) ON DELETE RESTRICT,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    input_version INTEGER NOT NULL CHECK (input_version >= 1),
    operation_status TEXT NOT NULL CHECK (operation_status IN ('awaiting_input', 'awaiting_approval', 'ready')),
    missing_json TEXT,
    validation_errors_json TEXT,
    submitted_at TEXT NOT NULL,
    submitted_by TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_runtime_input_submissions_wait ON runtime_input_submissions(wait_id);

  -- 不可变幂等记录：主键 (wait_id, idempotency_key)，键=规范化 operationId，保存规范化请求体摘要。
  CREATE TABLE IF NOT EXISTS runtime_idempotency (
    wait_id TEXT NOT NULL REFERENCES runtime_waits(id) ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL,
    body_digest TEXT NOT NULL,
    submission_id TEXT NOT NULL REFERENCES runtime_input_submissions(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (wait_id, idempotency_key)
  );

  -- W4：N7 提交幂等跨重启持久化；键为 (actor_id, idempotency_key)，同体摘要重放原 run。
  CREATE TABLE IF NOT EXISTS runtime_run_submissions (
    actor_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    body_digest TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    conversation_id TEXT,
    input_text TEXT,
    entry_id TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (actor_id, idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS idx_runtime_run_submissions_run ON runtime_run_submissions(run_id);

  -- 持久事件/发件箱：PK(run_id, seq)；type 含当前 10 类与历史 ui.navigate（无 message.delta）；payload 写前 redact + 96KiB 校验。
  ${eventsTableSql('runtime_events', true)};

  -- 会话条目可见列（只放 W1b 敏感性表 owner-visible 字段）；私有/内部字段在 runtime_session_entry_internal。
  CREATE TABLE IF NOT EXISTS runtime_session_entries (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES runtime_conversations(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(SESSION_ENTRY_VIEW_KINDS)})),
    created_at TEXT NOT NULL,
    run_id TEXT REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    user_text TEXT,
    assistant_text TEXT,
    assistant_tool_calls TEXT,
    tool_operation_id TEXT,
    tool_status TEXT CHECK (tool_status IS NULL OR tool_status IN (${sqlList(TOOL_RESULT_OUTCOMES)})),
    tool_text TEXT,
    tool_truncated INTEGER CHECK (tool_truncated IS NULL OR tool_truncated IN (0, 1)),
    tool_is_error INTEGER CHECK (tool_is_error IS NULL OR tool_is_error IN (0, 1)),
    tool_code TEXT,
    tool_chart TEXT,
    tool_user_supplied_inputs TEXT,
    system_revision INTEGER,
    system_changed_sections TEXT,
    system_tools_added TEXT,
    system_tools_removed TEXT,
    summary_id TEXT,
    summary_from_seq INTEGER,
    summary_to_seq INTEGER,
    summary_covers_count INTEGER,
    summary_strategy TEXT CHECK (summary_strategy IS NULL OR summary_strategy IN (${sqlList(SUMMARY_STRATEGIES)})),
    summary_generated_at TEXT,
    summary_model TEXT,
    CHECK (
      (kind = 'user_input' AND user_text IS NOT NULL)
      OR (kind = 'assistant_message' AND assistant_text IS NOT NULL AND assistant_tool_calls IS NOT NULL)
      OR (kind = 'tool_result' AND tool_operation_id IS NOT NULL AND tool_status IS NOT NULL AND tool_text IS NOT NULL)
      OR (kind = 'system_revision' AND system_revision IS NOT NULL AND system_changed_sections IS NOT NULL)
      OR (kind = 'summary' AND run_id IS NOT NULL AND summary_id IS NOT NULL AND summary_from_seq IS NOT NULL AND summary_to_seq IS NOT NULL AND summary_covers_count IS NOT NULL AND summary_strategy IS NOT NULL AND summary_generated_at IS NOT NULL)
    )
  );
  -- 唯一约束兼 (conversation_id, seq) 索引（N9 分页游标）。
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_session_entries_conversation_seq ON runtime_session_entries(conversation_id, seq);

  -- 模型私有/服务端内部字段：attempt / privateState / summary 正文与预算；公开/事件查询永不 SELECT 此表。
  CREATE TABLE IF NOT EXISTS runtime_session_entry_internal (
    entry_id TEXT PRIMARY KEY REFERENCES runtime_session_entries(id) ON DELETE RESTRICT,
    assistant_attempt INTEGER,
    private_state TEXT,
    summary_attempt INTEGER,
    summary_budget INTEGER,
    summary_text TEXT
  );

  -- 新审计：全部只指向新 run/operation 表；RESTRICT 保留。
  ${auditLogTableSql('runtime_audit_log', true)};
  ${AUDIT_OPERATION_INDEX_SQL};
  ${AUDIT_RUN_INDEX_SQL};

  -- 新工具证据：只存脱敏有界的 summary/chart，不存上游原始响应体；RESTRICT 保留。
  CREATE TABLE IF NOT EXISTS runtime_tool_evidence (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
    operation_id TEXT NOT NULL REFERENCES runtime_operations(id) ON DELETE RESTRICT,
    input_version INTEGER NOT NULL CHECK (input_version >= 1),
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(TOOL_EVIDENCE_KINDS)})),
    ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
    outbound INTEGER NOT NULL CHECK (outbound IN (0, 1)),
    code TEXT,
    reason TEXT,
    summary TEXT,
    truncated INTEGER CHECK (truncated IS NULL OR truncated IN (0, 1)),
    chart_json TEXT,
    elapsed_ms INTEGER,
    wait_ms INTEGER,
    audit_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_runtime_tool_evidence_operation ON runtime_tool_evidence(operation_id, created_at, id);
  CREATE INDEX IF NOT EXISTS idx_runtime_tool_evidence_run ON runtime_tool_evidence(run_id, created_at, id);

  ${immutableTriggers('runtime_decisions')}
  ${immutableTriggers('runtime_idempotency')}
  ${immutableTriggers('runtime_run_submissions')}
  ${immutableTriggers('runtime_input_submissions')}
  ${immutableTriggers('runtime_session_entries')}
  ${immutableTriggers('runtime_session_entry_internal')}
  ${immutableTriggers('runtime_events')}
  ${immutableTriggers('runtime_audit_log')}
  ${immutableTriggers('runtime_tool_evidence')}
  ${immutableTriggers('runtime_operation_inputs')}

  -- B6：dispatching 只能落到 succeeded/failed/unknown；unknown 只能由证据补记为 succeeded/failed（无回收器、无自动重投）。
  ${OPERATIONS_NO_REQUEUE_TRIGGER_SQL}
`

const RUNTIME_MIGRATION_TABLES = ['runtime_operations', 'runtime_waits', 'runtime_audit_log', 'runtime_events'] as const
type RuntimeMigrationTable = (typeof RUNTIME_MIGRATION_TABLES)[number]

const RUNTIME_MIGRATION_COLUMNS: Record<RuntimeMigrationTable, readonly string[]> = {
  runtime_operations: [
    'id',
    'run_id',
    'actor_id',
    'tool_name',
    'tool_kind',
    'risk_level',
    'status',
    'input_version',
    'args_summary',
    'args_digest',
    'execution_args',
    'secret_fields',
    'outcome_kind',
    'outcome_outbound',
    'outcome_code',
    'outcome_reason',
    'outcome_retryable',
    'outcome_audit_id',
    'outcome_decision_id',
    'outcome_wait_id',
    'outcome_result_summary',
    'outcome_result_chart',
    'outcome_elapsed_ms',
    'outcome_wait_ms',
    'current_wait_id',
    'decision_id',
    'decision_actor_id',
    'created_at',
    'updated_at',
  ],
  runtime_waits: [
    'id',
    'run_id',
    'operation_id',
    'actor_id',
    'kind',
    'status',
    'input_version',
    'tool_name',
    'tool_kind',
    'risk_level',
    'created_at',
    'expires_at',
    'resolved_at',
    'form_json',
    'summary',
    'args_redacted',
    'card_json',
    'decision_id',
  ],
  runtime_audit_log: [
    'id',
    'run_id',
    'operation_id',
    'input_version',
    'decision_id',
    'attempt',
    'actor_id',
    'actor_name',
    'decided_by',
    'tool_name',
    'tool_kind',
    'risk_level',
    'outbound',
    'ok',
    'code',
    'reason',
    'http_status',
    'input_hash',
    'args_digest',
    'input_json',
    'output_json',
    'details_json',
    'elapsed_ms',
    'wait_ms',
    'capset',
    'capset_version',
    'provider_call_id',
    'created_at',
    'at',
  ],
  runtime_events: ['run_id', 'seq', 'type', 'at', 'payload'],
}

function migrationTableSql(table: RuntimeMigrationTable, tempName: string): string {
  switch (table) {
    case 'runtime_operations':
      return operationsTableSql(tempName, false)
    case 'runtime_waits':
      return waitsTableSql(tempName, false)
    case 'runtime_audit_log':
      return auditLogTableSql(tempName, false)
    case 'runtime_events':
      return eventsTableSql(tempName, false)
  }
}

const RUNTIME_MIGRATION_OBJECTS_SQL: Record<RuntimeMigrationTable, string> = {
  runtime_operations: `${OPERATIONS_RUN_CREATED_INDEX_SQL};
${OPERATIONS_RUN_TOOL_CALL_INDEX_SQL};
${OPERATIONS_NO_REQUEUE_TRIGGER_SQL}`,
  runtime_waits: `${WAITS_RUN_CREATED_INDEX_SQL};
${WAITS_OPERATION_OPEN_INDEX_SQL}`,
  runtime_audit_log: `${AUDIT_OPERATION_INDEX_SQL};
${AUDIT_RUN_INDEX_SQL};
${immutableTriggers('runtime_audit_log')}`,
  runtime_events: immutableTriggers('runtime_events'),
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined
  return typeof row?.user_version === 'number' ? row.user_version : 0
}

function existingRuntimeTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'runtime_%'").all() as unknown as {
    name: string
  }[]
  return new Set(rows.map((row) => row.name))
}

function rebuildRuntimeTable(db: DatabaseSync, table: RuntimeMigrationTable, tempName: string): void {
  db.exec(migrationTableSql(table, tempName))
  const columns = RUNTIME_MIGRATION_COLUMNS[table].join(', ')
  db.exec(`INSERT INTO ${tempName} (${columns}) SELECT ${columns} FROM ${table}`)
  db.exec(`DROP TABLE ${table}`)
  db.exec(`ALTER TABLE ${tempName} RENAME TO ${table}`)
  db.exec(RUNTIME_MIGRATION_OBJECTS_SQL[table])
}

function migrateRuntimeSchema(db: DatabaseSync, existingTables: Set<string>): void {
  // SQLite 推荐的外键表重建流程：关闭外键校验（只能在事务外切换），事务内重建，
  // 提交前用 PRAGMA foreign_key_check 验证所有引用表；任何失败 ROLLBACK 并恢复 foreign_keys。
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of RUNTIME_MIGRATION_TABLES) {
        if (!existingTables.has(table)) continue
        rebuildRuntimeTable(db, table, `${table}__v${RUNTIME_SCHEMA_VERSION}_new`)
      }
      const violations = db.prepare('PRAGMA foreign_key_check').all()
      if (violations.length > 0) {
        throw new Error(`runtime schema migration failed foreign_key_check (${violations.length} violation(s))`)
      }
      db.exec(`PRAGMA user_version = ${RUNTIME_SCHEMA_VERSION}`)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 保留原始迁移失败
      }
      throw error
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

/**
 * 幂等建立/迁移运行时聚合表/索引/触发器。新库直接建当前 schema；0.4.0 旧库按
 * `PRAGMA user_version` 单事务重建带 CHECK 的四张表并补 `runtime_operations.tool_call_id`。
 * 不触碰旧 0.3.x 五表，不设置/改写 journal_mode（调用方可自行设置 busy_timeout）。
 */
export function ensureRuntimeSchema(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON')
  const version = readUserVersion(db)
  if (version > RUNTIME_SCHEMA_VERSION) {
    throw new Error(`unsupported runtime schema version ${version} (expected <= ${RUNTIME_SCHEMA_VERSION})`)
  }
  if (version < RUNTIME_SCHEMA_VERSION) {
    const existingTables = existingRuntimeTables(db)
    const hasCoreTable = RUNTIME_MIGRATION_TABLES.some((table) => existingTables.has(table))
    if (hasCoreTable) migrateRuntimeSchema(db, existingTables)
  }
  db.exec(RUNTIME_SCHEMA_SQL)
  // M-01：排队中的 keyed run 需要把尚未写入会话的用户输入暂存在内部 submission 行，
  // 兼容 W4 初版已建库：只在缺失时补列（不改旧表/既有列）。
  const columns = new Set((db.prepare('PRAGMA table_info(runtime_run_submissions)').all() as unknown as { name: string }[]).map((row) => row.name))
  if (!columns.has('input_text')) db.exec('ALTER TABLE runtime_run_submissions ADD COLUMN input_text TEXT')
  if (!columns.has('entry_id')) db.exec('ALTER TABLE runtime_run_submissions ADD COLUMN entry_id TEXT')
  // W6b：产品会话元数据只增量补列；旧行保持 title/archived_at NULL、origin='internal'，绝不 UPDATE/重建。
  const conversationColumns = new Set((db.prepare('PRAGMA table_info(runtime_conversations)').all() as unknown as { name: string }[]).map((row) => row.name))
  if (!conversationColumns.has('title')) db.exec('ALTER TABLE runtime_conversations ADD COLUMN title TEXT')
  if (!conversationColumns.has('archived_at')) db.exec('ALTER TABLE runtime_conversations ADD COLUMN archived_at TEXT')
  if (!conversationColumns.has('origin')) {
    db.exec("ALTER TABLE runtime_conversations ADD COLUMN origin TEXT NOT NULL DEFAULT 'internal' CHECK (origin IN ('product', 'internal'))")
  }
  // v43b: additive nullable tool_result host metadata; old rows stay NULL (no backfill/recreate/bump).
  const entryColumns = new Set((db.prepare('PRAGMA table_info(runtime_session_entries)').all() as unknown as { name: string }[]).map((row) => row.name))
  if (!entryColumns.has('tool_user_supplied_inputs')) db.exec('ALTER TABLE runtime_session_entries ADD COLUMN tool_user_supplied_inputs TEXT')
  ensureCheckpointSchema(db)
  if (version < RUNTIME_SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${RUNTIME_SCHEMA_VERSION}`)
}

const CHECKPOINT_INDEX_NAME = 'idx_runtime_runs_checkpoint'
const CHECKPOINT_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${CHECKPOINT_INDEX_NAME} ON runtime_runs(checkpoint_phase, checkpoint_revision)`
const CHECKPOINT_COLUMN_DEFS = [
  { name: 'checkpoint_phase', type: 'TEXT', notnull: 0, dflt: null as string | null },
  { name: 'checkpoint_revision', type: 'INTEGER', notnull: 1, dflt: '0' as string | null },
] as const

interface TableColumnInfoRow {
  readonly name: string
  readonly type: string
  readonly notnull: number
  readonly dflt_value: string | null
}

/**
 * A04-2 检查点列与依赖索引的后置阶段（锁内单事务）：先补列、核对列形态，再建/核对索引。
 * 失败整体 ROLLBACK（已补的列一并回滚），由 openRuntimeStore 关闭库并释放锁；不重建 runtime_runs、不回填旧行。
 */
function ensureCheckpointSchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = new Map((db.prepare('PRAGMA table_info(runtime_runs)').all() as unknown as TableColumnInfoRow[]).map((row) => [row.name, row] as const))
    for (const def of CHECKPOINT_COLUMN_DEFS) {
      const existing = current.get(def.name)
      if (existing === undefined) {
        db.exec(
          def.name === 'checkpoint_phase'
            ? 'ALTER TABLE runtime_runs ADD COLUMN checkpoint_phase TEXT'
            : 'ALTER TABLE runtime_runs ADD COLUMN checkpoint_revision INTEGER NOT NULL DEFAULT 0'
        )
        continue
      }
      const defaultMatches = def.dflt === null ? existing.dflt_value === null : String(existing.dflt_value ?? '').replace(/^'|'$/g, '') === def.dflt
      if (existing.type.toUpperCase() !== def.type || Number(existing.notnull) !== def.notnull || !defaultMatches) {
        throw new Error(`runtime checkpoint column shape mismatch: ${def.name}`)
      }
    }
    const indexRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(CHECKPOINT_INDEX_NAME) as unknown as
      { sql: string | null } | undefined
    if (indexRow === undefined) {
      db.exec(CHECKPOINT_INDEX_SQL)
    } else {
      const listed = db.prepare(`PRAGMA index_list(runtime_runs)`).all() as unknown as { name: string; unique: number; partial: number }[]
      const entry = listed.find((row) => row.name === CHECKPOINT_INDEX_NAME)
      const cols = (db.prepare(`PRAGMA index_info(${CHECKPOINT_INDEX_NAME})`).all() as unknown as { name: string }[]).map((row) => row.name)
      if (
        entry === undefined ||
        Number(entry.unique) !== 0 ||
        Number(entry.partial) !== 0 ||
        cols.length !== 2 ||
        cols[0] !== 'checkpoint_phase' ||
        cols[1] !== 'checkpoint_revision'
      ) {
        throw new Error('runtime checkpoint index shape mismatch: idx_runtime_runs_checkpoint')
      }
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 保留原始迁移失败
    }
    throw error
  }
}
