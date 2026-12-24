import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import {
  DatabaseLockedError,
  PersistenceError,
  RUNTIME_INDEXES,
  RUNTIME_SCHEMA_VERSION,
  RUNTIME_TABLES,
  RUNTIME_TRIGGERS,
  createSqliteStore,
  ensureRuntimeSchema,
  openSqliteStore,
} from '../../src/sqlite/index.js'
import { FROZEN_LEGACY_TABLE_NAMES, INTERNAL_FIXTURE_GOVERNANCE_ID, validateManagedSchema, type ManagedFixtureSpec } from '../../src/sqlite/inspect.js'

const T0 = '2026-12-24T00:00:00.000Z'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-10b-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const LEGACY_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, conversation_id TEXT, actor_id TEXT NOT NULL, status TEXT NOT NULL,
    error_code TEXT, trigger_item_id TEXT, previous_run_id TEXT, idempotency_key TEXT, model TEXT,
    created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, archived_at TEXT,
    usage_input INTEGER, usage_output INTEGER, usage_cache_read INTEGER, usage_cache_write INTEGER,
    model_calls INTEGER, needs_input INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_runs_actor_created ON runs(actor_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(actor_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_conversation_active ON runs(conversation_id)
    WHERE conversation_id IS NOT NULL AND status NOT IN ('Completed', 'Failed', 'Cancelled', 'Expired');
  CREATE TABLE IF NOT EXISTS run_events (
    run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (run_id, seq), FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, title TEXT, created_at TEXT NOT NULL, archived_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_conversations_actor_created ON conversations(actor_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS tool_invocations (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool TEXT NOT NULL, args_hash TEXT NOT NULL, ok INTEGER NOT NULL, code TEXT,
    actor_id TEXT, actor_name TEXT, risk_level TEXT, reason TEXT, http_status INTEGER, elapsed_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL, input_payload TEXT, output_payload TEXT, provider_call_id TEXT,
    model_visible_text TEXT, model_visible_bytes INTEGER, model_visible_truncated INTEGER, result_projection TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_invocations_run_created ON tool_invocations(run_id, created_at, id);
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, run_id TEXT, seq INTEGER NOT NULL, type TEXT NOT NULL, role TEXT,
    call_id TEXT, payload TEXT NOT NULL, created_at INTEGER NOT NULL, completed_at INTEGER, approval_status TEXT,
    approval_expires_at INTEGER, approval_decided_at INTEGER, approval_decided_by TEXT, source_item_id TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_conversation_seq ON items(conversation_id, seq);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_call_output ON items(conversation_id, call_id) WHERE type = 'function_call_output';
  CREATE INDEX IF NOT EXISTS idx_items_approval_pending ON items(conversation_id, seq) WHERE approval_status = 'pending';
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_source ON items(conversation_id, source_item_id) WHERE source_item_id IS NOT NULL;
`

function createLegacySchema(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(LEGACY_SCHEMA_SQL)
}

interface LogicalSnapshot {
  readonly objects: readonly { type: string; name: string; tbl: string; sql: string | null }[]
  readonly version: number
  readonly journal: string
  readonly rows: Record<string, unknown[]>
}

function snapshot(db: DatabaseSync, tableNames: readonly string[]): LogicalSnapshot {
  const objects = (
    db
      .prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE type IN ('table','index','trigger','view') ORDER BY type, name")
      .all() as unknown as Array<{
      type: string
      name: string
      tbl_name: string
      sql: string | null
    }>
  ).map((row) => ({ type: row.type, name: row.name, tbl: row.tbl_name, sql: row.sql }))
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  const journal = String((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode)
  const rows: Record<string, unknown[]> = {}
  for (const table of tableNames) {
    rows[table] =
      db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().length === 0
        ? []
        : (db.prepare(`SELECT * FROM "${table.replace(/"/g, '""')}" ORDER BY rowid`).all() as unknown[])
  }
  return { objects, version, journal, rows }
}

function fileSnapshot(path: string, tableNames: readonly string[]): LogicalSnapshot {
  const db = new DatabaseSync(path)
  try {
    return snapshot(db, tableNames)
  } finally {
    db.close()
  }
}

describe('P02-10b normal entry compatibility', () => {
  it('opens empty and legacy 0.3.x databases, preserving frozen legacy objects/rows/journal', () => {
    const emptyPath = tempDbPath('empty')
    const empty = openSqliteStore(emptyPath)
    empty.close()
    const emptyDb = new DatabaseSync(emptyPath)
    try {
      expect(Number((emptyDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(RUNTIME_SCHEMA_VERSION)
      const names = (emptyDb.prepare("SELECT name FROM main.sqlite_schema WHERE type='table'").all() as { name: string }[]).map((row) => row.name)
      expect(names).toEqual(expect.arrayContaining([...RUNTIME_TABLES]))
      for (const index of RUNTIME_INDEXES) expect(names).not.toContain(index)
      const allNames = (emptyDb.prepare('SELECT name FROM main.sqlite_schema').all() as { name: string }[]).map((row) => row.name)
      for (const index of RUNTIME_INDEXES) expect(allNames).toContain(index)
      for (const trigger of RUNTIME_TRIGGERS) expect(allNames).toContain(trigger)
    } finally {
      emptyDb.close()
    }

    const legacyPath = tempDbPath('legacy')
    const legacy = new DatabaseSync(legacyPath)
    try {
      createLegacySchema(legacy)
      legacy.prepare('PRAGMA journal_mode = WAL').get()
      legacy
        .prepare('INSERT INTO runs (id, conversation_id, actor_id, status, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('run_old', 'conv_old', 'actor_x', 'Running', T0)
      legacy.prepare('INSERT INTO run_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run('run_old', 1, 'run.start', T0, '{}')
      legacy.prepare('INSERT INTO conversations (id, actor_id, title, created_at) VALUES (?, ?, ?, ?)').run('conv_old', 'actor_x', 'Old', T0)
      legacy
        .prepare('INSERT INTO tool_invocations (id, run_id, tool, args_hash, ok, elapsed_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('inv_old', 'run_old', 'alarm.query', 'hash', 1, 5, T0)
      legacy
        .prepare('INSERT INTO items (id, conversation_id, run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('item_old', 'conv_old', 'run_old', 1, 'message', '{}', 1)
    } finally {
      legacy.close()
    }
    const before = fileSnapshot(legacyPath, [...FROZEN_LEGACY_TABLE_NAMES])
    const opened = openSqliteStore(legacyPath)
    opened.close()
    const after = fileSnapshot(legacyPath, [...FROZEN_LEGACY_TABLE_NAMES])
    expect(after.version).toBe(RUNTIME_SCHEMA_VERSION)
    expect(after.journal).toBe(before.journal)
    for (const table of FROZEN_LEGACY_TABLE_NAMES) expect(after.rows[table]).toEqual(before.rows[table])
    const legacyObjects = after.objects.filter(
      (o) =>
        o.name.startsWith('idx_runs_') ||
        o.name.startsWith('idx_items_') ||
        o.name.startsWith('idx_conversations_') ||
        o.name.startsWith('idx_invocations_') ||
        FROZEN_LEGACY_TABLE_NAMES.includes(o.name as never)
    )
    expect(legacyObjects).toEqual(
      before.objects.filter(
        (o) =>
          o.name.startsWith('idx_runs_') ||
          o.name.startsWith('idx_items_') ||
          o.name.startsWith('idx_conversations_') ||
          o.name.startsWith('idx_invocations_') ||
          FROZEN_LEGACY_TABLE_NAMES.includes(o.name as never)
      )
    )
    const reopen = openSqliteStore(legacyPath)
    reopen.close()
    expect(fileSnapshot(legacyPath, [...FROZEN_LEGACY_TABLE_NAMES]).objects).toEqual(after.objects)
  })

  it('migrates a v0.4.0-shaped runtime database with legacy tables and preserves rows/old values', () => {
    const path = tempDbPath('v040')
    const seed = openSqliteStore(path)
    seed.close()
    const raw = new DatabaseSync(path)
    try {
      createLegacySchema(raw)
      raw.prepare('INSERT INTO runs (id, actor_id, status, created_at) VALUES (?, ?, ?, ?)').run('legacy_run', 'actor_v', 'Completed', T0)
      raw
        .prepare('INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, ?, NULL, ?)')
        .run('conv_v', 'actor_v', T0, 'C', 'product')
      raw
        .prepare(
          'INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at) VALUES (?, ?, ?, ?, 2, ?, 1, ?, ?)'
        )
        .run('run_v', 'conv_v', 'actor_v', 'waiting', 'reconcile', T0, T0)
      raw
        .prepare(
          `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, outcome_result_summary, tool_call_id, created_at, updated_at)
         VALUES ('op_old_ui','run_v','actor_v','ui.open','ui.navigate','R0','ready',1,'{}','旧跳转',NULL,?,?)`
        )
        .run(T0, T0)
      raw.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, 1, ?, ?, ?)').run('run_v', 'run.status', T0, '{}')
      raw.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, 2, ?, ?, ?)').run('run_v', 'ui.navigate', T0, '{"route":"/legacy"}')
      raw.exec('DROP INDEX idx_runtime_operations_run_tool_call')
      raw.exec('DROP INDEX idx_runtime_runs_checkpoint')
      raw.exec('ALTER TABLE runtime_runs DROP COLUMN checkpoint_phase')
      raw.exec('ALTER TABLE runtime_runs DROP COLUMN checkpoint_revision')
      raw.exec('ALTER TABLE runtime_operations DROP COLUMN tool_call_id')
      raw.exec('ALTER TABLE runtime_session_entries DROP COLUMN tool_user_supplied_inputs')
      raw.exec('PRAGMA user_version = 0')
    } finally {
      raw.close()
    }
    const before = fileSnapshot(path, ['runs', 'runtime_conversations', 'runtime_operations', 'runtime_events'])
    const store = openSqliteStore(path)
    store.close()
    const after = fileSnapshot(path, ['runs', 'runtime_conversations', 'runtime_operations', 'runtime_events'])
    expect(after.version).toBe(RUNTIME_SCHEMA_VERSION)
    expect(after.rows.runs).toEqual(before.rows.runs)
    const op = after.rows.runtime_operations[0] as Record<string, unknown>
    expect(op.id).toBe('op_old_ui')
    expect(op.tool_kind).toBe('ui.navigate')
    expect(op.outcome_result_summary).toBe('旧跳转')
    expect(op.tool_call_id).toBeNull()
    expect(after.rows.runtime_events).toEqual(before.rows.runtime_events)
    const db = new DatabaseSync(path)
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.prepare("SELECT COUNT(*) AS count FROM main.sqlite_schema WHERE name LIKE '%__v1_new'").get()).toEqual({ count: 0 })
      for (const table of RUNTIME_TABLES) expect(db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name=?").get(table)).toBeDefined()
      for (const index of RUNTIME_INDEXES) expect(db.prepare('SELECT name FROM main.sqlite_schema WHERE name=?').get(index)).toBeDefined()
      for (const trigger of RUNTIME_TRIGGERS) expect(db.prepare('SELECT name FROM main.sqlite_schema WHERE name=?').get(trigger)).toBeDefined()
    } finally {
      db.close()
    }
    const reopened = openSqliteStore(path)
    reopened.close()
    expect(fileSnapshot(path, ['runs', 'runtime_conversations', 'runtime_operations', 'runtime_events']).objects).toEqual(after.objects)
  })

  it('repairs legal v1 missing checkpoint/receipt columns and preserves unrelated ordinary objects', () => {
    for (const variant of ['missing-both', 'missing-phase', 'missing-index', 'missing-receipt'] as const) {
      const path = tempDbPath(`v1-${variant}`)
      const seed = openSqliteStore(path)
      seed.close()
      const raw = new DatabaseSync(path)
      try {
        raw.exec('CREATE TABLE custom_audit_notes (id TEXT PRIMARY KEY, note TEXT)')
        raw.exec('CREATE VIEW custom_notes_view AS SELECT id, note FROM custom_audit_notes')
        raw.prepare('INSERT INTO custom_audit_notes (id, note) VALUES (?, ?)').run('n1', 'keep')
        raw
          .prepare('INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, ?, NULL, ?)')
          .run('conv_r', 'actor_r', T0, 'R', 'product')
        if (variant === 'missing-both' || variant === 'missing-phase' || variant === 'missing-index') {
          raw.exec('DROP INDEX idx_runtime_runs_checkpoint')
          if (variant !== 'missing-index') raw.exec('ALTER TABLE runtime_runs DROP COLUMN checkpoint_revision')
          if (variant === 'missing-both') raw.exec('ALTER TABLE runtime_runs DROP COLUMN checkpoint_phase')
        }
        if (variant === 'missing-receipt') {
          raw.exec('ALTER TABLE runtime_session_entries DROP COLUMN tool_user_supplied_inputs')
        }
      } finally {
        raw.close()
      }
      const beforeUnrelated = fileSnapshot(path, ['custom_audit_notes'])
      const store = openSqliteStore(path)
      store.close()
      const db = new DatabaseSync(path)
      try {
        const runCols = (db.prepare('PRAGMA table_info(runtime_runs)').all() as { name: string }[]).map((row) => row.name)
        expect(runCols).toEqual(expect.arrayContaining(['checkpoint_phase', 'checkpoint_revision']))
        expect(db.prepare('PRAGMA index_list(runtime_runs)').all()).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'idx_runtime_runs_checkpoint' })])
        )
        const entryCols = (db.prepare('PRAGMA table_info(runtime_session_entries)').all() as { name: string }[]).map((row) => row.name)
        expect(entryCols).toContain('tool_user_supplied_inputs')
        expect(db.prepare('SELECT note FROM custom_audit_notes WHERE id = ?').get('n1')).toEqual({ note: 'keep' })
        expect(db.prepare("SELECT name FROM main.sqlite_schema WHERE name='custom_notes_view'").get()).toBeDefined()
        expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(RUNTIME_SCHEMA_VERSION)
      } finally {
        db.close()
      }
      expect(fileSnapshot(path, ['custom_audit_notes']).rows).toEqual(beforeUnrelated.rows)
    }
  })
})

function createGovernanceTable(path: string, schemaVersion = 1): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE runtime_governance_meta (
      id INTEGER PRIMARY KEY NOT NULL CHECK(id = 1),
      schema_version INTEGER NOT NULL CHECK(schema_version >= 1)
    )`)
    db.exec(`INSERT INTO runtime_governance_meta (id, schema_version) VALUES (1, ${schemaVersion})`)
    db.exec('PRAGMA user_version = 1')
  } finally {
    db.close()
  }
}

const AUTH_STATES = ['active', 'blocked', 'accepted', 'timed_out', 'revoked', 'closed'] as const
const AUTH_REASONS = [
  'context_missing',
  'context_expired',
  'authority_unavailable',
  'permission_revoked',
  'domain_mismatch',
  'deadline_elapsed',
  'reauthorized',
  'actor_cancelled',
  'ownership_unconfirmed',
] as const
const AUTH_AUDIT_ACTIONS = ['blocked', 'accepted', 'denied', 'timed_out', 'cancelled'] as const
const AUTH_AUDIT_SOURCES = ['actor', 'system'] as const
const AUTH_NEXT_PHASES = ['reconcile', 'wait', 'model', 'dispatch', 'finalize'] as const
const authList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(', ')

// Exact A04-3 archived DDL (all CHECKs preserved), copied from .local/evidence/v043-a04-3/final.diff.
const AUTH_META_FULL_DDL = `CREATE TABLE runtime_auth_meta (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1)
)`
const AUTH_META_MINIMAL_DDL = 'CREATE TABLE runtime_auth_meta (id INTEGER PRIMARY KEY, schema_version INTEGER)'
const AUTH_SCOPES_DDL = `CREATE TABLE runtime_auth_conversation_scopes (
  conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_conversations(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  bound_at TEXT NOT NULL
)`
const AUTH_RUN_STATE_DDL = `CREATE TABLE runtime_auth_run_state (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  state TEXT NOT NULL CHECK (state IN (${authList(AUTH_STATES)})),
  reason TEXT CHECK (reason IS NULL OR reason IN (${authList(AUTH_REASONS)})),
  deadline_at TEXT,
  next_phase TEXT CHECK (next_phase IS NULL OR next_phase IN (${authList(AUTH_NEXT_PHASES)})),
  operation_id TEXT REFERENCES runtime_operations(id) ON DELETE RESTRICT,
  updated_at TEXT NOT NULL,
  CHECK ((state IN ('blocked', 'accepted', 'timed_out', 'revoked')) = (reason IS NOT NULL)),
  CHECK ((state IN ('blocked', 'accepted', 'timed_out', 'revoked')) = (next_phase IS NOT NULL)),
  CHECK (state NOT IN ('blocked', 'accepted', 'timed_out') OR deadline_at IS NOT NULL)
)`
const AUTH_REAUTH_DDL = `CREATE TABLE runtime_auth_reauth_requests (
  actor_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runtime_auth_run_state(run_id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  blocked_revision INTEGER NOT NULL CHECK (blocked_revision >= 0),
  accepted_revision INTEGER NOT NULL CHECK (accepted_revision > blocked_revision),
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (actor_id, domain_id, run_id, idempotency_key),
  UNIQUE (run_id, accepted_revision)
)`
const AUTH_AUDIT_DDL = `CREATE TABLE runtime_auth_audit (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT REFERENCES runtime_runs(id) ON DELETE RESTRICT,
  actor_id TEXT,
  domain_id TEXT,
  source TEXT NOT NULL CHECK (source IN (${authList(AUTH_AUDIT_SOURCES)})),
  revision INTEGER CHECK (revision IS NULL OR revision >= 0),
  action TEXT NOT NULL CHECK (action IN (${authList(AUTH_AUDIT_ACTIONS)})),
  reason TEXT NOT NULL CHECK (reason IN (${authList(AUTH_REASONS)})),
  operation_id TEXT REFERENCES runtime_operations(id) ON DELETE RESTRICT,
  decision_id TEXT REFERENCES runtime_decisions(id) ON DELETE RESTRICT,
  at TEXT NOT NULL,
  policy_at TEXT,
  CHECK (source <> 'actor' OR actor_id IS NOT NULL),
  CHECK (run_id IS NULL OR domain_id IS NOT NULL),
  CHECK (run_id IS NULL OR revision IS NOT NULL),
  CHECK (run_id IS NOT NULL OR (action = 'denied' AND revision IS NULL AND operation_id IS NULL AND decision_id IS NULL))
)`
const AUTH_INDEX_RUN_STATE_DDL = 'CREATE INDEX idx_runtime_auth_run_state_deadline ON runtime_auth_run_state(state, deadline_at, run_id)'
const AUTH_INDEX_AUDIT_DDL = 'CREATE INDEX idx_runtime_auth_audit_run_at ON runtime_auth_audit(run_id, at, id)'
const AUTH_TRIGGER_SQL = [
  `CREATE TRIGGER trg_runtime_auth_meta_no_update BEFORE UPDATE ON runtime_auth_meta BEGIN SELECT RAISE(ABORT, 'runtime_auth_meta is immutable'); END`,
  `CREATE TRIGGER trg_runtime_auth_meta_no_delete BEFORE DELETE ON runtime_auth_meta BEGIN SELECT RAISE(ABORT, 'runtime_auth_meta is immutable'); END`,
  `CREATE TRIGGER trg_runtime_auth_conversation_scopes_no_update BEFORE UPDATE ON runtime_auth_conversation_scopes BEGIN SELECT RAISE(ABORT, 'runtime_auth_conversation_scopes is immutable'); END`,
  `CREATE TRIGGER trg_runtime_auth_conversation_scopes_no_delete BEFORE DELETE ON runtime_auth_conversation_scopes BEGIN SELECT RAISE(ABORT, 'runtime_auth_conversation_scopes is immutable'); END`,
  `CREATE TRIGGER trg_runtime_auth_reauth_requests_no_update BEFORE UPDATE ON runtime_auth_reauth_requests BEGIN SELECT RAISE(ABORT, 'runtime_auth_reauth_requests is immutable'); END`,
  `CREATE TRIGGER trg_runtime_auth_reauth_requests_no_delete BEFORE DELETE ON runtime_auth_reauth_requests BEGIN SELECT RAISE(ABORT, 'runtime_auth_reauth_requests is immutable'); END`,
  `CREATE TRIGGER trg_runtime_auth_audit_no_update BEFORE UPDATE ON runtime_auth_audit BEGIN SELECT RAISE(ABORT, 'runtime_auth_audit is immutable'); END`,
  `CREATE TRIGGER trg_runtime_auth_audit_no_delete BEFORE DELETE ON runtime_auth_audit BEGIN SELECT RAISE(ABORT, 'runtime_auth_audit is immutable'); END`,
] as const
const AUTH_SCHEMA_SQL = [
  AUTH_META_FULL_DDL,
  AUTH_SCOPES_DDL,
  AUTH_RUN_STATE_DDL,
  AUTH_REAUTH_DDL,
  AUTH_AUDIT_DDL,
  AUTH_INDEX_RUN_STATE_DDL,
  AUTH_INDEX_AUDIT_DDL,
  ...AUTH_TRIGGER_SQL,
] as const

function completeSnapshot(path: string): LogicalSnapshot {
  const db = new DatabaseSync(path)
  try {
    const tableNames = (
      db.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
        name: string
      }>
    ).map((row) => row.name)
    return snapshot(db, tableNames)
  } finally {
    db.close()
  }
}

function createSyntheticDatabase(path: string, statements: readonly string[], seed?: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA foreign_keys = OFF')
    for (const statement of statements) db.exec(statement)
    seed?.(db)
    db.exec('PRAGMA user_version = 0')
  } finally {
    db.close()
  }
}

function expectKnownResidueZeroWrite(label: string, statements: readonly string[]): void {
  const path = tempDbPath(`known-${label}`)
  createSyntheticDatabase(path, statements)
  const before = completeSnapshot(path)
  let caught: unknown
  try {
    openSqliteStore(path)
  } catch (error) {
    caught = error
  }
  expect(caught, label).toBeInstanceOf(PersistenceError)
  expect((caught as PersistenceError).code, label).toBe('known_residue')
  expect(existsSync(`${path}.lock`), label).toBe(false)
  const after = completeSnapshot(path)
  expect(after, label).toEqual(before)
  expect(
    after.objects.some((object) => RUNTIME_TABLES.includes(object.name as never)),
    label
  ).toBe(false)
}

function expectOrdinaryOpenPreserves(label: string, statements: readonly string[], seed?: (db: DatabaseSync) => void): void {
  const path = tempDbPath(`ordinary-${label}`)
  createSyntheticDatabase(path, statements, seed)
  const before = completeSnapshot(path)
  const store = openSqliteStore(path)
  store.close()
  const after = completeSnapshot(path)
  expect(after.version, label).toBe(RUNTIME_SCHEMA_VERSION)
  for (const object of before.objects) {
    const found = after.objects.find((candidate) => candidate.type === object.type && candidate.name.toLowerCase() === object.name.toLowerCase())
    expect(found, `${label}: object ${object.type}:${object.name}`).toEqual(object)
  }
  for (const [table, rows] of Object.entries(before.rows)) {
    expect(after.rows[table], `${label}: rows ${table}`).toEqual(rows)
  }
  expect(
    after.objects.some((object) => object.name === 'runtime_runs'),
    label
  ).toBe(true)
}

describe('P02-10b normal entry refusal and ownership', () => {
  it('refuses formal governance markers, reserved objects, unsupported versions and fragments with zero writes/lock release', () => {
    const cases: Array<{ label: string; setup: (path: string) => void; code: string }> = [
      {
        label: 'formal marker with user_version 1',
        setup: (path) => createGovernanceTable(path),
        code: 'governance_residue',
      },
      {
        label: 'unknown governance marker schema version',
        setup: (path) => createGovernanceTable(path, 999),
        code: 'governance_residue',
      },
      {
        label: 'higher governance marker schema version',
        setup: (path) => createGovernanceTable(path, 2),
        code: 'governance_residue',
      },
      {
        label: 'reserved object without marker',
        setup: (path) => {
          const db = new DatabaseSync(path)
          try {
            db.exec('CREATE TABLE runtime_governance_extra (id TEXT PRIMARY KEY)')
            db.exec('PRAGMA user_version = 1')
          } finally {
            db.close()
          }
        },
        code: 'governance_residue',
      },
      {
        label: 'governance physical version without marker',
        setup: (path) => {
          const db = new DatabaseSync(path)
          try {
            db.exec('PRAGMA user_version = 2')
          } finally {
            db.close()
          }
        },
        code: 'governance_residue',
      },
      {
        label: 'governance marker and physical version 2',
        setup: (path) => {
          createGovernanceTable(path)
          const db = new DatabaseSync(path)
          try {
            db.exec('PRAGMA user_version = 2')
          } finally {
            db.close()
          }
        },
        code: 'governance_required',
      },
      {
        label: 'unsupported future physical version',
        setup: (path) => {
          const db = new DatabaseSync(path)
          try {
            db.exec('PRAGMA user_version = 3')
          } finally {
            db.close()
          }
        },
        code: 'unsupported_version',
      },
      {
        label: 'reserved governance view without marker',
        setup: (path) => {
          const db = new DatabaseSync(path)
          try {
            db.exec('CREATE VIEW runtime_governance_extra_view AS SELECT 1 AS id')
            db.exec('PRAGMA user_version = 1')
          } finally {
            db.close()
          }
        },
        code: 'governance_residue',
      },
      {
        label: 'reserved governance index without marker',
        setup: (path) => {
          const db = new DatabaseSync(path)
          try {
            db.exec('CREATE TABLE custom_ordinary_table (id TEXT PRIMARY KEY, note TEXT)')
            db.exec('CREATE INDEX runtime_governance_extra_index ON custom_ordinary_table(note)')
            db.exec('PRAGMA user_version = 1')
          } finally {
            db.close()
          }
        },
        code: 'governance_residue',
      },
      {
        label: 'reserved governance trigger without marker',
        setup: (path) => {
          const db = new DatabaseSync(path)
          try {
            db.exec('CREATE TABLE custom_ordinary_table (id TEXT PRIMARY KEY, note TEXT)')
            db.exec('CREATE TRIGGER runtime_governance_extra_trigger BEFORE INSERT ON custom_ordinary_table BEGIN SELECT 1; END')
            db.exec('PRAGMA user_version = 1')
          } finally {
            db.close()
          }
        },
        code: 'governance_residue',
      },
    ]
    for (const scenario of cases) {
      const path = tempDbPath('refuse')
      scenario.setup(path)
      const before = fileSnapshot(path, ['runtime_governance_meta', 'runtime_governance_extra'])
      let caught: unknown
      try {
        openSqliteStore(path)
      } catch (error) {
        caught = error
      }
      expect(caught, scenario.label).toBeInstanceOf(PersistenceError)
      expect((caught as PersistenceError).code, scenario.label).toBe(scenario.code)
      expect(existsSync(`${path}.lock`), scenario.label).toBe(false)
      const after = fileSnapshot(path, ['runtime_governance_meta', 'runtime_governance_extra'])
      expect(after, scenario.label).toEqual(before)
      expect(
        after.objects.some((object) => RUNTIME_TABLES.includes(object.name as never)),
        scenario.label
      ).toBe(false)
    }

    const locklessPath = tempDbPath('refuse-lockless')
    createGovernanceTable(locklessPath)
    expect(() => openSqliteStore(locklessPath, { lock: false })).toThrow(PersistenceError)
    expect(existsSync(`${locklessPath}.lock`)).toBe(false)
    const noSchemaPath = tempDbPath('refuse-no-schema')
    createGovernanceTable(noSchemaPath)
    expect(() => openSqliteStore(noSchemaPath, { ensureSchema: false })).toThrow(PersistenceError)
    expect(existsSync(`${noSchemaPath}.lock`)).toBe(false)

    const externalPath = tempDbPath('refuse-external')
    const external = new DatabaseSync(externalPath)
    try {
      createGovernanceTable(externalPath)
      expect(() => createSqliteStore(external)).toThrow(PersistenceError)
      expect(() => ensureRuntimeSchema(external)).toThrow(PersistenceError)
      // external handle ownership stays with the caller after precheck refusal
      expect(external.prepare('SELECT COUNT(*) AS count FROM runtime_governance_meta').get()).toEqual({ count: 1 })
      expect((external.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
      expect(() => createSqliteStore(external, { ensureSchema: false })).toThrow(PersistenceError)
    } finally {
      external.close()
    }

    const unreadablePath = tempDbPath('refuse-unreadable')
    const originalBytes = Buffer.from('not a sqlite database')
    writeFileSync(unreadablePath, originalBytes)
    expect(() => openSqliteStore(unreadablePath)).toThrow()
    expect(existsSync(`${unreadablePath}.lock`)).toBe(false)
    expect(readFileSync(unreadablePath).equals(originalBytes)).toBe(true)
  })

  it('refuses archived A04-3 meta forms and each standalone non-meta table with zero writes and lock release', () => {
    expectKnownResidueZeroWrite('meta-full', [AUTH_META_FULL_DDL])
    expectKnownResidueZeroWrite('meta-minimal', [AUTH_META_MINIMAL_DDL])
    expectKnownResidueZeroWrite('meta-case-variant', [AUTH_META_MINIMAL_DDL.replace('runtime_auth_meta', 'RUNTIME_AUTH_META')])
    expectKnownResidueZeroWrite('conversation-scopes', [AUTH_SCOPES_DDL])
    expectKnownResidueZeroWrite('run-state', [AUTH_RUN_STATE_DDL])
    expectKnownResidueZeroWrite('reauth-requests', [AUTH_REAUTH_DDL])
    expectKnownResidueZeroWrite('audit', [AUTH_AUDIT_DDL])
    expectKnownResidueZeroWrite('run-state-case-variant', [AUTH_RUN_STATE_DDL.replaceAll('runtime_auth_run_state', 'RUNTIME_AUTH_RUN_STATE')])
    expectKnownResidueZeroWrite('full-archived-schema', AUTH_SCHEMA_SQL)
  })

  it('refuses archived A04-3 index/trigger fingerprints and accepts adjacent-name/different-owner/ordinary lookalike objects', () => {
    const lookalikeRunState = 'CREATE TABLE runtime_auth_run_state (state TEXT, deadline_at TEXT, run_id TEXT)'
    const lookalikeAudit = 'CREATE TABLE runtime_auth_audit (run_id TEXT, at TEXT, id TEXT)'
    const auditUpdateTrigger = AUTH_TRIGGER_SQL.find((statement) => statement.includes('trg_runtime_auth_audit_no_update'))!
    expectKnownResidueZeroWrite('index-exact-run-state', [lookalikeRunState, AUTH_INDEX_RUN_STATE_DDL])
    expectKnownResidueZeroWrite('index-exact-audit', [lookalikeAudit, AUTH_INDEX_AUDIT_DDL])
    expectKnownResidueZeroWrite('index-case-variant', [
      lookalikeRunState,
      AUTH_INDEX_RUN_STATE_DDL.replace('idx_runtime_auth_run_state_deadline', 'IDX_RUNTIME_AUTH_RUN_STATE_DEADLINE'),
    ])
    expectKnownResidueZeroWrite('trigger-exact-audit', [lookalikeAudit, auditUpdateTrigger])

    expectOrdinaryOpenPreserves(
      'adjacent-name-scopes',
      [AUTH_SCOPES_DDL.replace('runtime_auth_conversation_scopes', 'runtime_auth_conversation_scopes_backup')],
      (db) => {
        db.prepare('INSERT INTO runtime_auth_conversation_scopes_backup (conversation_id, actor_id, domain_id, bound_at) VALUES (?, ?, ?, ?)').run(
          'conv_backup',
          'actor_backup',
          'domain_backup',
          T0
        )
      }
    )
    expectOrdinaryOpenPreserves('same-name-view', ['CREATE VIEW runtime_auth_run_state AS SELECT 1 AS id'])
    expectOrdinaryOpenPreserves('same-name-meta-lookalike', ['CREATE TABLE runtime_auth_meta (note TEXT)'], (db) => {
      db.prepare('INSERT INTO runtime_auth_meta (note) VALUES (?)').run('ordinary')
    })
    expectOrdinaryOpenPreserves(
      'index-wrong-owner',
      [
        'CREATE TABLE runtime_auth_other (state TEXT, deadline_at TEXT, run_id TEXT)',
        'CREATE INDEX idx_runtime_auth_run_state_deadline ON runtime_auth_other(state, deadline_at, run_id)',
      ],
      (db) => {
        db.prepare('INSERT INTO runtime_auth_other (state, deadline_at, run_id) VALUES (?, ?, ?)').run('active', T0, 'run_other')
      }
    )
    expectOrdinaryOpenPreserves(
      'index-reordered',
      [lookalikeRunState, 'CREATE INDEX idx_runtime_auth_run_state_deadline ON runtime_auth_run_state(deadline_at, state, run_id)'],
      (db) => {
        db.prepare('INSERT INTO runtime_auth_run_state (state, deadline_at, run_id) VALUES (?, ?, ?)').run('active', T0, 'run_reordered')
      }
    )
    expectOrdinaryOpenPreserves('meta-minimal-nonempty', [AUTH_META_MINIMAL_DDL], (db) => {
      db.prepare('INSERT INTO runtime_auth_meta (id, schema_version) VALUES (?, ?)').run(1, 1)
    })
  })

  it('opens ordinary same-name/same-type CHECK and index sort/collation variants while preserving rows and objects', () => {
    expectOrdinaryOpenPreserves('run-state-check-mutated', [AUTH_RUN_STATE_DDL.replace('CHECK (revision >= 0)', 'CHECK (revision >= 1)')], (db) => {
      db.prepare('INSERT INTO runtime_auth_run_state (run_id, actor_id, domain_id, revision, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        'run_check',
        'actor_check',
        'domain_check',
        1,
        'active',
        T0
      )
    })
    expectOrdinaryOpenPreserves(
      'audit-check-mutated',
      [AUTH_AUDIT_DDL.replace('CHECK (revision IS NULL OR revision >= 0)', 'CHECK (revision IS NULL OR revision >= 1)')],
      (db) => {
        db.prepare('INSERT INTO runtime_auth_audit (id, source, action, reason, at) VALUES (?, ?, ?, ?, ?)').run(
          'audit_check',
          'system',
          'denied',
          'context_missing',
          T0
        )
      }
    )
    expectOrdinaryOpenPreserves('meta-check-mutated', [AUTH_META_FULL_DDL.replace('CHECK (schema_version = 1)', 'CHECK (schema_version = 2)')], (db) => {
      db.prepare('INSERT INTO runtime_auth_meta (id, schema_version) VALUES (?, ?)').run(1, 2)
    })
    const lookalikeRunState = 'CREATE TABLE runtime_auth_run_state (state TEXT, deadline_at TEXT, run_id TEXT)'
    expectOrdinaryOpenPreserves(
      'index-sort-mutated',
      [lookalikeRunState, 'CREATE INDEX idx_runtime_auth_run_state_deadline ON runtime_auth_run_state(state DESC, deadline_at, run_id)'],
      (db) => {
        db.prepare('INSERT INTO runtime_auth_run_state (state, deadline_at, run_id) VALUES (?, ?, ?)').run('active', T0, 'run_desc')
      }
    )
    expectOrdinaryOpenPreserves(
      'index-collation-mutated',
      [lookalikeRunState, 'CREATE INDEX idx_runtime_auth_run_state_deadline ON runtime_auth_run_state(state COLLATE NOCASE, deadline_at, run_id)'],
      (db) => {
        db.prepare('INSERT INTO runtime_auth_run_state (state, deadline_at, run_id) VALUES (?, ?, ?)').run('active', T0, 'run_collate')
      }
    )
  })

  it('uses the same lock and close semantics across entries and keeps SQLite handle ownership', () => {
    const path = tempDbPath('lock')
    const store = openSqliteStore(path)
    expect(existsSync(`${path}.lock`)).toBe(true)
    expect(() => openSqliteStore(path)).toThrowError(DatabaseLockedError)
    store.close()
    store.close()
    expect(existsSync(`${path}.lock`)).toBe(false)
    const reopened = openSqliteStore(path)
    reopened.close()
    expect(existsSync(`${path}.lock`)).toBe(false)

    const externalPath = tempDbPath('external')
    const external = new DatabaseSync(externalPath)
    const wrapped = createSqliteStore(external, { ensureSchema: false })
    expect(external.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name='runtime_runs'").get()).toBeUndefined()
    wrapped.close()
    expect(() => external.prepare('SELECT 1').get()).toThrowError()
  })
})

describe('P02-10b internal managed-object comparator (fixture-governance)', () => {
  function createFixtureDb(tablesSql: readonly string[], triggerSql: string, extraSql = ''): DatabaseSync {
    const db = new DatabaseSync(':memory:')
    for (const sql of tablesSql) db.exec(sql)
    db.exec(triggerSql)
    if (extraSql !== '') db.exec(extraSql)
    return db
  }
  const managedMetaDdl = `CREATE TABLE fixture_governance_meta (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    schema_version INTEGER NOT NULL CHECK (schema_version = 1)
  )`
  const managedItemsDdl = `CREATE TABLE fixture_governance_items (
    id TEXT PRIMARY KEY NOT NULL,
    meta_id TEXT NOT NULL REFERENCES fixture_governance_meta(id) ON DELETE RESTRICT,
    note TEXT NOT NULL CHECK (length(note) > 0),
    UNIQUE(note)
  )`
  const managedTables = [managedMetaDdl, managedItemsDdl]
  const managedTrigger = `CREATE TRIGGER trg_fixture_governance_items_no_delete BEFORE DELETE ON fixture_governance_items BEGIN SELECT RAISE(ABORT, 'fixture_governance_items is immutable'); END`
  const managedIndexSql = 'CREATE INDEX idx_fixture_note ON fixture_governance_items(note)'
  const managedViewSql = 'CREATE VIEW fixture_governance_view AS SELECT id FROM fixture_governance_items'
  const managedExtra = `${managedIndexSql}; ${managedViewSql}`
  const spec: ManagedFixtureSpec = {
    id: INTERNAL_FIXTURE_GOVERNANCE_ID,
    allowFrozenLegacy: true,
    tables: [
      {
        name: 'fixture_governance_meta',
        ddl: managedMetaDdl,
        columns: [
          { name: 'id', type: 'INTEGER', notnull: 1 as const, pk: 1 },
          { name: 'schema_version', type: 'INTEGER', notnull: 1 as const, pk: 0 },
        ],
      },
      {
        name: 'fixture_governance_items',
        ddl: managedItemsDdl,
        columns: [
          { name: 'id', type: 'TEXT', notnull: 1 as const, pk: 1 },
          { name: 'meta_id', type: 'TEXT', notnull: 1 as const, pk: 0 },
          { name: 'note', type: 'TEXT', notnull: 1 as const, pk: 0 },
        ],
        unique: ['id', 'note'],
        foreignKeys: [{ from: 'meta_id', to: 'id', table: 'fixture_governance_meta', onDelete: 'RESTRICT' }],
      },
    ],
    indexes: [{ name: 'idx_fixture_note', table: 'fixture_governance_items', columns: ['note'], unique: false, partial: false }],
    triggers: [{ name: 'trg_fixture_governance_items_no_delete', table: 'fixture_governance_items', sql: managedTrigger }],
    views: ['fixture_governance_view'],
  }

  it('accepts the registered fixture objects plus frozen legacy objects and rejects missing/extra/ownership mismatches', () => {
    const db = createFixtureDb(
      [...managedTables],
      managedTrigger,
      `${LEGACY_SCHEMA_SQL}
       ${managedExtra};
       CREATE TABLE fixture_governance_extra (id TEXT PRIMARY KEY)`
    )
    let result = validateManagedSchema(db, spec)
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.startsWith('unexpected-table:fixture_governance_extra'))).toBe(true)
    db.close()

    const positive = createFixtureDb([...managedTables], managedTrigger, `${LEGACY_SCHEMA_SQL}\n${managedExtra}`)
    result = validateManagedSchema(positive, spec)
    expect(result.ok, result.issues.join(',')).toBe(true)
    expect(positive.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE sql LIKE '%fixture-governance%'").get()).toEqual({ count: 0 })
    expect(positive.prepare("SELECT COUNT(*) AS count FROM fixture_governance_meta WHERE CAST(id AS TEXT) = 'fixture-governance'").get()).toEqual({ count: 0 })
    positive.close()

    const missingTrigger = createFixtureDb([...managedTables], '', managedExtra)
    expect(validateManagedSchema(missingTrigger, spec).issues).toContain('missing-trigger:trg_fixture_governance_items_no_delete')
    missingTrigger.close()

    const missingIndex = createFixtureDb([...managedTables], managedTrigger, `${managedViewSql}`)
    expect(validateManagedSchema(missingIndex, spec).issues).toContain('missing-index:idx_fixture_note')
    missingIndex.close()

    const missingView = createFixtureDb([...managedTables], managedTrigger, managedIndexSql)
    expect(validateManagedSchema(missingView, spec).issues).toContain('missing-view:fixture_governance_view')
    missingView.close()

    const missingTableDb = createFixtureDb([managedMetaDdl], '')
    expect(validateManagedSchema(missingTableDb, spec).issues).toContain('missing-table:fixture_governance_items')
    missingTableDb.close()

    const extraIndex = createFixtureDb([...managedTables], managedTrigger, `${managedExtra}; CREATE INDEX idx_extra_attached ON fixture_governance_items(note)`)
    expect(validateManagedSchema(extraIndex, spec).issues.some((issue) => issue.startsWith('unexpected-index:idx_extra_attached'))).toBe(true)
    extraIndex.close()

    const extraTrigger = createFixtureDb(
      [...managedTables],
      `${managedTrigger}; CREATE TRIGGER trg_extra_attached BEFORE UPDATE ON fixture_governance_items BEGIN SELECT 1; END`,
      managedExtra
    )
    expect(validateManagedSchema(extraTrigger, spec).issues.some((issue) => issue.startsWith('unexpected-trigger:trg_extra_attached'))).toBe(true)
    extraTrigger.close()

    const extraView = createFixtureDb(
      [...managedTables],
      managedTrigger,
      `${managedExtra}; CREATE VIEW fixture_view_extra AS SELECT id FROM fixture_governance_items`
    )
    expect(validateManagedSchema(extraView, spec).issues.some((issue) => issue.startsWith('unexpected-view:fixture_view_extra'))).toBe(true)
    extraView.close()

    const implicitMismatch = createFixtureDb(
      [
        managedMetaDdl,
        `CREATE TABLE fixture_governance_items (id TEXT PRIMARY KEY NOT NULL, meta_id TEXT NOT NULL REFERENCES fixture_governance_meta(id) ON DELETE RESTRICT, note TEXT NOT NULL CHECK (length(note) > 0), extra TEXT UNIQUE)`,
      ],
      managedTrigger,
      managedExtra
    )
    expect(validateManagedSchema(implicitMismatch, spec).issues.some((issue) => issue.startsWith('implicit-index-source:'))).toBe(true)
    implicitMismatch.close()

    const missingColumn = createFixtureDb(
      [managedMetaDdl, `CREATE TABLE fixture_governance_items (id TEXT PRIMARY KEY NOT NULL)`],
      managedTrigger,
      `CREATE VIEW fixture_governance_view AS SELECT id FROM fixture_governance_items`
    )
    expect(validateManagedSchema(missingColumn, spec).issues).toContain('column-mismatch:fixture_governance_items')
    missingColumn.close()

    const fkMismatch = createFixtureDb([managedMetaDdl, managedItemsDdl.replace('ON DELETE RESTRICT', 'ON DELETE CASCADE')], managedTrigger, managedExtra)
    expect(validateManagedSchema(fkMismatch, spec).issues).toContain('foreign-key-mismatch:fixture_governance_items')
    fkMismatch.close()

    const checkMismatch = createFixtureDb([managedMetaDdl, managedItemsDdl.replace('length(note) > 0', 'length(note) >= 0')], managedTrigger, managedExtra)
    expect(validateManagedSchema(checkMismatch, spec).issues).toContain('table-shape-mismatch:fixture_governance_items')
    checkMismatch.close()

    const indexDescMismatch = createFixtureDb(
      [...managedTables],
      managedTrigger,
      'CREATE INDEX idx_fixture_note ON fixture_governance_items(note DESC); CREATE VIEW fixture_governance_view AS SELECT id FROM fixture_governance_items'
    )
    expect(validateManagedSchema(indexDescMismatch, spec).issues).toContain('index-key-mismatch:idx_fixture_note')
    indexDescMismatch.close()

    const indexCollationMismatch = createFixtureDb(
      [...managedTables],
      managedTrigger,
      'CREATE INDEX idx_fixture_note ON fixture_governance_items(note COLLATE NOCASE); CREATE VIEW fixture_governance_view AS SELECT id FROM fixture_governance_items'
    )
    expect(validateManagedSchema(indexCollationMismatch, spec).issues).toContain('index-key-mismatch:idx_fixture_note')
    indexCollationMismatch.close()
  })

  it('keeps the internal comparator/fixture identifier out of the public /sqlite surface', async () => {
    const publicApi = (await import('../../src/sqlite/index.js')) as Record<string, unknown>
    expect(publicApi).not.toHaveProperty('INTERNAL_FIXTURE_GOVERNANCE_ID')
    expect(publicApi).not.toHaveProperty('validateManagedSchema')
    expect(publicApi).not.toHaveProperty('assertNormalEntryAllowed')
  })
})
