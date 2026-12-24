import { DatabaseSync } from 'node:sqlite'

/**
 * The single sealed governance-v1 object manifest. No host-supplied manifest,
 * comparator or arbitrary DDL is accepted by the public persistence entry.
 */
export const GOVERNANCE_TABLES = [
  'runtime_governance_meta',
  'runtime_governance_conversation_scopes',
  'runtime_governance_run_admissions',
  'runtime_governance_command_receipts',
  'runtime_governance_conversation_events',
] as const

export const GOVERNANCE_INDEXES = ['runtime_governance_conversation_scopes_by_scope'] as const

export const GOVERNANCE_TRIGGERS = [
  'runtime_governance_meta_no_update',
  'runtime_governance_meta_no_delete',
  'runtime_governance_conversation_scopes_no_update',
  'runtime_governance_conversation_scopes_no_delete',
  'runtime_governance_run_admissions_no_update',
  'runtime_governance_run_admissions_no_delete',
  'runtime_governance_command_receipts_no_update',
  'runtime_governance_command_receipts_no_delete',
  'runtime_governance_conversation_events_no_update',
  'runtime_governance_conversation_events_no_delete',
] as const

export const GOVERNANCE_TABLE_DDL = [
  `CREATE TABLE runtime_governance_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL CHECK (typeof(schema_version) = 'integer' AND schema_version >= 1)
)`,
  `CREATE TABLE runtime_governance_conversation_scopes (
  conversation_id TEXT NOT NULL PRIMARY KEY CHECK (length(conversation_id) > 0),
  subject_id TEXT NOT NULL CHECK (length(subject_id) > 0),
  domain_id TEXT NOT NULL CHECK (length(domain_id) > 0),
  bound_at INTEGER NOT NULL CHECK (typeof(bound_at) = 'integer' AND bound_at >= 0),
  FOREIGN KEY (conversation_id) REFERENCES runtime_conversations(id) ON DELETE RESTRICT,
  UNIQUE (conversation_id, subject_id, domain_id)
)`,
  `CREATE TABLE runtime_governance_run_admissions (
  run_id TEXT NOT NULL PRIMARY KEY CHECK (length(run_id) > 0),
  conversation_id TEXT NOT NULL CHECK (length(conversation_id) > 0),
  subject_id TEXT NOT NULL CHECK (length(subject_id) > 0),
  domain_id TEXT NOT NULL CHECK (length(domain_id) > 0),
  admission_sequence INTEGER NOT NULL CHECK (typeof(admission_sequence) = 'integer' AND admission_sequence >= 1),
  admitted_at INTEGER NOT NULL CHECK (typeof(admitted_at) = 'integer' AND admitted_at >= 0),
  FOREIGN KEY (run_id) REFERENCES runtime_runs(id) ON DELETE RESTRICT,
  FOREIGN KEY (conversation_id, subject_id, domain_id)
    REFERENCES runtime_governance_conversation_scopes(conversation_id, subject_id, domain_id) ON DELETE RESTRICT,
  UNIQUE (conversation_id, admission_sequence),
  UNIQUE (run_id, conversation_id, subject_id, domain_id)
)`,
  `CREATE TABLE runtime_governance_command_receipts (
  receipt_id TEXT NOT NULL PRIMARY KEY CHECK (length(receipt_id) > 0),
  subject_id TEXT NOT NULL CHECK (length(subject_id) > 0),
  domain_id TEXT NOT NULL CHECK (length(domain_id) > 0),
  command_kind TEXT NOT NULL CHECK (command_kind IN ('conversation.create', 'run.accept')),
  command_id TEXT NOT NULL CHECK (length(command_id) > 0),
  request_digest TEXT NOT NULL CHECK (length(CAST(request_digest AS BLOB)) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  conversation_id TEXT NOT NULL CHECK (length(conversation_id) > 0),
  run_id TEXT CHECK (run_id IS NULL OR length(run_id) > 0),
  committed_at INTEGER NOT NULL CHECK (typeof(committed_at) = 'integer' AND committed_at >= 0),
  CHECK ((command_kind = 'run.accept') = (run_id IS NOT NULL)),
  UNIQUE (subject_id, domain_id, command_kind, command_id),
  UNIQUE (command_kind, run_id),
  FOREIGN KEY (conversation_id, subject_id, domain_id)
    REFERENCES runtime_governance_conversation_scopes(conversation_id, subject_id, domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, conversation_id, subject_id, domain_id)
    REFERENCES runtime_governance_run_admissions(run_id, conversation_id, subject_id, domain_id) ON DELETE RESTRICT
)`,
  `CREATE TABLE runtime_governance_conversation_events (
  event_id TEXT NOT NULL PRIMARY KEY CHECK (length(event_id) > 0),
  conversation_id TEXT NOT NULL CHECK (length(conversation_id) > 0),
  subject_id TEXT NOT NULL CHECK (length(subject_id) > 0),
  domain_id TEXT NOT NULL CHECK (length(domain_id) > 0),
  sequence INTEGER NOT NULL CHECK (typeof(sequence) = 'integer' AND sequence = 1),
  kind TEXT NOT NULL CHECK (kind = 'conversation.created'),
  title_at_creation TEXT NOT NULL CHECK (length(title_at_creation) BETWEEN 1 AND 100),
  committed_at INTEGER NOT NULL CHECK (typeof(committed_at) = 'integer' AND committed_at >= 0),
  UNIQUE (conversation_id, sequence),
  FOREIGN KEY (conversation_id, subject_id, domain_id)
    REFERENCES runtime_governance_conversation_scopes(conversation_id, subject_id, domain_id) ON DELETE RESTRICT
)`,
] as const

export const GOVERNANCE_INDEX_DDL = `CREATE INDEX runtime_governance_conversation_scopes_by_scope
  ON runtime_governance_conversation_scopes(subject_id COLLATE BINARY ASC, domain_id COLLATE BINARY ASC, conversation_id COLLATE BINARY ASC)`

function triggerSql(table: string, event: 'UPDATE' | 'DELETE'): string {
  return `CREATE TRIGGER runtime_governance_${table}_no_${event.toLowerCase()} BEFORE ${event} ON runtime_governance_${table}
BEGIN SELECT RAISE(ABORT, 'governance facts are immutable'); END`
}

export const GOVERNANCE_TRIGGER_DDL = [
  triggerSql('meta', 'UPDATE'),
  triggerSql('meta', 'DELETE'),
  triggerSql('conversation_scopes', 'UPDATE'),
  triggerSql('conversation_scopes', 'DELETE'),
  triggerSql('run_admissions', 'UPDATE'),
  triggerSql('run_admissions', 'DELETE'),
  triggerSql('command_receipts', 'UPDATE'),
  triggerSql('command_receipts', 'DELETE'),
  triggerSql('conversation_events', 'UPDATE'),
  triggerSql('conversation_events', 'DELETE'),
] as const

export function governanceSchemaStatements(): readonly string[] {
  return [...GOVERNANCE_TABLE_DDL, GOVERNANCE_INDEX_DDL, ...GOVERNANCE_TRIGGER_DDL]
}

export function applyGovernanceSchema(db: DatabaseSync): void {
  for (const statement of governanceSchemaStatements()) db.exec(statement)
  db.exec('INSERT INTO runtime_governance_meta (id, schema_version) VALUES (1, 1)')
  db.exec('PRAGMA user_version = 2')
}

/** Read-only existence check used by ordinary entries to reject governance residue. */
export function hasGovernanceObjects(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT COUNT(*) AS count FROM main.sqlite_schema WHERE lower(name) LIKE 'runtime_governance_%'").get() as unknown as {
    readonly count: number
  }
  return Number(row.count) > 0
}
