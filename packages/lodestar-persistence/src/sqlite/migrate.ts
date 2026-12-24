import type { DatabaseSync } from 'node:sqlite'

import {
  AUDIT_OPERATION_INDEX_SQL,
  AUDIT_RUN_INDEX_SQL,
  OPERATIONS_NO_REQUEUE_TRIGGER_SQL,
  OPERATIONS_RUN_CREATED_INDEX_SQL,
  OPERATIONS_RUN_TOOL_CALL_INDEX_SQL,
  RUNTIME_SCHEMA_SQL,
  RUNTIME_SCHEMA_VERSION,
  WAITS_OPERATION_OPEN_INDEX_SQL,
  WAITS_RUN_CREATED_INDEX_SQL,
  auditLogTableSql,
  eventsTableSql,
  immutableTriggers,
  operationsTableSql,
  waitsTableSql,
} from './schema.js'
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
export function ensureRuntimeSchemaInternal(db: DatabaseSync): void {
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
