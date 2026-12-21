import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { openRuntimeStore, RUNTIME_SCHEMA_VERSION } from '../../src/store/index.js'
import { RUNTIME_INDEXES, RUNTIME_TABLES, RUNTIME_TRIGGERS } from '../../src/store/runtime/schema.js'
import { createLegacySchema } from '../support/integration/legacy-db.js'
import { createV040RuntimeSchema } from '../support/integration/runtime-v040-db.js'

const ACTOR = 'actor_migration'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:10:00.000Z'

const RUNTIME_PRIMARY_KEYS: Record<string, readonly string[]> = {
  runtime_conversations: ['id'],
  runtime_runs: ['id'],
  runtime_operations: ['id'],
  runtime_operation_inputs: ['operation_id', 'input_version'],
  runtime_waits: ['id'],
  runtime_decisions: ['id'],
  runtime_input_submissions: ['id'],
  runtime_idempotency: ['wait_id', 'idempotency_key'],
  runtime_run_submissions: ['actor_id', 'idempotency_key'],
  runtime_events: ['run_id', 'seq'],
  runtime_session_entries: ['id'],
  runtime_session_entry_internal: ['entry_id'],
  runtime_audit_log: ['id'],
  runtime_tool_evidence: ['id'],
}

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name)
}

function captureRowsWithColumns(db: DatabaseSync, tables: readonly string[]): Record<string, { columns: string[]; rows: Record<string, unknown>[] }> {
  const captured: Record<string, { columns: string[]; rows: Record<string, unknown>[] }> = {}
  for (const table of tables) {
    const columns = tableColumns(db, table)
    const order = (RUNTIME_PRIMARY_KEYS[table] ?? ['rowid']).join(', ')
    const rows = db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${order}`).all() as unknown as Record<string, unknown>[]
    captured[table] = { columns, rows }
  }
  return captured
}

function rowsForColumns(
  db: DatabaseSync,
  snapshots: Record<string, { columns: string[]; rows: Record<string, unknown>[] }>
): Record<string, Record<string, unknown>[]> {
  const result: Record<string, Record<string, unknown>[]> = {}
  for (const [table, snapshot] of Object.entries(snapshots)) {
    const order = (RUNTIME_PRIMARY_KEYS[table] ?? ['rowid']).join(', ')
    result[table] = db.prepare(`SELECT ${snapshot.columns.join(', ')} FROM ${table} ORDER BY ${order}`).all() as unknown as Record<string, unknown>[]
  }
  return result
}

function snapshotRuntimeObjects(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name LIKE 'runtime_%' ORDER BY type, name").all()
  return (rows as unknown as Record<string, unknown>[]).map((row) => `${String(row.type)}|${String(row.name)}|${String(row.tbl_name)}|${String(row.sql)}`)
}

function legacySnapshot(db: DatabaseSync): { objects: unknown[]; rows: Record<string, unknown>[]; journal: unknown } {
  const objects = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '%runtime_%' AND tbl_name NOT LIKE 'runtime_%' AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
    )
    .all()
  const legacyTables = ['runs', 'run_events', 'conversations', 'tool_invocations', 'items']
  const rows: Record<string, unknown>[] = []
  for (const table of legacyTables) {
    const columns = tableColumns(db, table)
    const tableRows = db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid`).all() as unknown as Record<string, unknown>[]
    rows.push({ table, rows: tableRows })
  }
  const journal = db.prepare('PRAGMA journal_mode').get()
  return { objects: objects as unknown[], rows, journal }
}

function insertConversation(db: DatabaseSync, id: string, origin: 'product' | 'internal' = 'product'): void {
  db.prepare('INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    ACTOR,
    T0,
    id,
    null,
    origin
  )
}

function insertRun(db: DatabaseSync, id: string, conversationId: string | null, status = 'completed', lastEventSeq = 0): void {
  const terminal = ['completed', 'failed', 'cancelled'].includes(status)
  const failureCode = status === 'failed' ? 'INTERNAL' : null
  const failureMessage = status === 'failed' ? 'legacy failed' : null
  const failureRetryable = status === 'failed' ? 0 : null
  db.prepare(
    `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, failure_code, failure_message, failure_retryable,
      cancel_requested_at, last_event_seq, answer, started_at, ended_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    conversationId,
    ACTOR,
    status,
    failureCode,
    failureMessage,
    failureRetryable,
    lastEventSeq,
    status === 'completed' ? 'legacy answer' : null,
    T0,
    terminal ? T1 : null,
    T0,
    T0
  )
}

function insertFreshOperation(
  db: DatabaseSync,
  input: {
    id: string
    runId: string
    toolKind: string
    toolName?: string
    status?: string
    outcomeKind?: string | null
    outcomeOutbound?: number | null
    toolCallId?: string | null
  }
): void {
  const status = input.status ?? 'ready'
  const outcomeKind = input.outcomeKind ?? null
  const outcomeOutbound = input.outcomeOutbound ?? null
  db.prepare(
    `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version,
      args_summary, args_digest, execution_args, secret_fields, outcome_kind, outcome_outbound, outcome_code, outcome_reason,
      outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_result_summary, outcome_result_chart,
      outcome_elapsed_ms, outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, tool_call_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'R0', ?, 1, NULL, NULL, '{}', NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`
  ).run(input.id, input.runId, ACTOR, input.toolName ?? 'tool', input.toolKind, status, outcomeKind, outcomeOutbound, input.toolCallId ?? null, T0, T0)
}

function insertAuditRow(db: DatabaseSync, id: string, runId: string, operationId: string, toolKind: string): void {
  db.prepare(
    `INSERT INTO runtime_audit_log (id, run_id, operation_id, input_version, decision_id, attempt, actor_id, actor_name, decided_by,
      tool_name, tool_kind, risk_level, outbound, ok, code, reason, http_status, input_hash, args_digest, input_json, output_json,
      details_json, elapsed_ms, wait_ms, capset, capset_version, provider_call_id, created_at, at)
     VALUES (?, ?, ?, 1, NULL, 1, ?, '迁移审计人', NULL, 'audit.tool', ?, 'R0', 1, 1, NULL, 'legacy audit', NULL, 'hash_legacy', NULL,
      NULL, NULL, NULL, 9, NULL, NULL, NULL, NULL, ?, ?)`
  ).run(id, runId, operationId, ACTOR, toolKind, T0, T0)
}

function insertEventRow(db: DatabaseSync, runId: string, seq: number, type: string, payload: string): void {
  db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(runId, seq, type, T0, payload)
}

interface V040Snapshot {
  legacy: { objects: unknown[]; rows: Record<string, unknown>[]; journal: unknown }
  oldColumns: string[]
  oldCoreSql: Record<string, string>
  runtimeRows: Record<string, Record<string, unknown>[]>
}

function createV040Fixture(path: string): V040Snapshot {
  const db = new DatabaseSync(path)
  try {
    createLegacySchema(db)
    db.prepare('INSERT INTO runs (id, actor_id, status, created_at) VALUES (?, ?, ?, ?)').run('run_legacy', ACTOR, 'Completed', T0)
    createV040RuntimeSchema(db)
    insertConversation(db, 'conv_mig')
    insertRun(db, 'run_mig', 'conv_mig', 'running', 3)
    insertRun(db, 'run_mig_other', null, 'completed')
    db.prepare(
      `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version,
        args_summary, args_digest, execution_args, secret_fields, outcome_kind, outcome_outbound, outcome_code, outcome_reason,
        outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_result_summary, outcome_result_chart,
        outcome_elapsed_ms, outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, created_at, updated_at)
       VALUES ('op_old_ui', 'run_mig', ?, 'page.navigate', 'ui.navigate', 'R0', 'succeeded', 1, NULL, NULL, '{"route":"/legacy"}', NULL,
        'succeeded', 1, NULL, NULL, NULL, NULL, NULL, NULL, '旧跳转', NULL, 9, NULL, NULL, NULL, NULL, ?, ?)`
    ).run(ACTOR, T0, T0)
    db.prepare(
      `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version,
        args_summary, args_digest, execution_args, secret_fields, outcome_kind, outcome_outbound, outcome_code, outcome_reason,
        outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_result_summary, outcome_result_chart,
        outcome_elapsed_ms, outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, created_at, updated_at)
       VALUES ('op_old_query', 'run_mig', ?, 'query.alarm', 'business.query', 'R0', 'succeeded', 1, NULL, NULL, '{"deviceId":"d1"}', NULL,
        'succeeded', 1, NULL, NULL, NULL, NULL, NULL, NULL, '旧查询', NULL, 4, NULL, NULL, NULL, NULL, ?, ?)`
    ).run(ACTOR, T0, T0)
    db.prepare(
      `INSERT INTO runtime_operation_inputs (operation_id, input_version, created_at, values_redacted, values_internal)
       VALUES ('op_old_ui', 1, ?, '{}', '{}')`
    ).run(T0)
    db.prepare(
      `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level,
        created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
       VALUES ('wait_old', 'run_mig', 'op_old_ui', ?, 'approval', 'approved', 1, 'page.navigate', 'ui.navigate', 'R0', ?, ?, ?, NULL,
        '旧等待摘要', '{}', NULL, 'dec_old')`
    ).run(ACTOR, T0, T1, T1)
    db.prepare(
      `INSERT INTO runtime_decisions (id, wait_id, operation_id, run_id, input_version, action, actor_id, actor_name, decided_at)
       VALUES ('dec_old', 'wait_old', 'op_old_ui', 'run_mig', 1, 'approve', ?, '旧审批人', ?)`
    ).run(ACTOR, T1)
    insertAuditRow(db, 'audit_old', 'run_mig', 'op_old_ui', 'ui.navigate')
    insertEventRow(db, 'run_mig', 1, 'run.status', '{"status":"running","waitingCount":0}')
    insertEventRow(db, 'run_mig', 2, 'ui.navigate', '{"route":"/legacy"}')
    insertEventRow(db, 'run_mig', 3, 'operation.updated', '{"operationId":"op_old_ui"}')
    db.prepare(
      `INSERT INTO runtime_tool_evidence (id, run_id, operation_id, input_version, kind, ok, outbound, code, reason, summary,
        truncated, chart_json, elapsed_ms, wait_ms, audit_id, created_at)
       VALUES ('evidence_old', 'run_mig', 'op_old_ui', 1, 'result', 1, 1, NULL, NULL, '旧证据', 0, NULL, 9, NULL, 'audit_old', ?)`
    ).run(T0)
    db.prepare(
      `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
       VALUES ('entry_old', 'conv_mig', ?, 1, 'user_input', ?, 'run_mig', '旧输入')`
    ).run(ACTOR, T0)
    const legacy = legacySnapshot(db)
    const captured = captureRowsWithColumns(db, RUNTIME_TABLES)
    const oldColumns = captured.runtime_operations.columns
    const oldCoreSql: Record<string, string> = {}
    for (const table of ['runtime_operations', 'runtime_waits', 'runtime_audit_log', 'runtime_events']) {
      oldCoreSql[table] = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql
    }
    const runtimeRows: Record<string, Record<string, unknown>[]> = {}
    for (const [table, snapshot] of Object.entries(captured)) runtimeRows[table] = snapshot.rows
    return { legacy, oldColumns, oldCoreSql, runtimeRows }
  } finally {
    db.close()
  }
}

function expectRuntimeSchemaObjects(db: DatabaseSync): void {
  const objectNames = (type: string) =>
    new Set((db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type) as unknown as { name: string }[]).map((row) => row.name))
  const indexes = objectNames('index')
  const triggers = objectNames('trigger')
  for (const index of RUNTIME_INDEXES) expect(indexes.has(index), `index ${index}`).toBe(true)
  for (const trigger of RUNTIME_TRIGGERS) expect(triggers.has(trigger), `trigger ${trigger}`).toBe(true)
  const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
  expect(fkViolations).toEqual([])
  for (const table of RUNTIME_TABLES) {
    const fks = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as unknown as { table: string; on_delete: string }[]
    for (const fk of fks) {
      expect(fk.table.startsWith('runtime_'), `${table} -> ${fk.table}`).toBe(true)
      expect(fk.on_delete, `${table} -> ${fk.table} on_delete`).toBe('RESTRICT')
    }
  }
}

function expectNewKindRowsAccepted(db: DatabaseSync, runId: string, prefix: string): void {
  insertFreshOperation(db, { id: `${prefix}_op_loc`, runId, toolKind: 'ui.location', toolName: 'ui.navigate', status: 'ready' })
  insertFreshOperation(db, { id: `${prefix}_op_target`, runId, toolKind: 'ui.target', toolName: 'ui.highlight', status: 'ready' })
  insertFreshOperation(db, { id: `${prefix}_op_notice`, runId, toolKind: 'ui.notice', toolName: 'ui.toast', status: 'ready' })
  db.prepare(
    `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level,
      created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
     VALUES (?, ?, ?, ?, 'input', 'open', 1, 'ui.highlight', 'ui.target', 'R0', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL)`
  ).run(`${prefix}_wait_target`, runId, `${prefix}_op_target`, ACTOR, T0, T1)
  insertAuditRow(db, `${prefix}_audit_notice`, runId, `${prefix}_op_notice`, 'ui.notice')
  const maxSeqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM runtime_events WHERE run_id = ?').get(runId) as { maxSeq: number }
  insertEventRow(db, runId, Number(maxSeqRow.maxSeq) + 1, 'ui.navigate.issued', '{"operationId":"op_new"}')
}

function expectInvalidKindsRejected(db: DatabaseSync, runId: string, operationId: string): void {
  expect(() => insertFreshOperation(db, { id: 'op_bad_kind', runId, toolKind: 'ui.unknown' })).toThrow(/CHECK constraint failed/)
  expect(() =>
    db
      .prepare(
        `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level,
          created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
         VALUES ('wait_bad_kind', ?, ?, ?, 'input', 'open', 1, 'bad', 'ui.unknown', 'R0', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL)`
      )
      .run(runId, operationId, ACTOR, T0, T1)
  ).toThrow(/CHECK constraint failed/)
  expect(() => insertAuditRow(db, 'audit_bad_kind', runId, operationId, 'ui.unknown')).toThrow(/CHECK constraint failed/)
  const maxSeqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM runtime_events WHERE run_id = ?').get(runId) as { maxSeq: number }
  expect(() => insertEventRow(db, runId, Number(maxSeqRow.maxSeq) + 1, 'run.unknown', '{}')).toThrow(/CHECK constraint failed/)
}

function exerciseToolCallIdIndex(db: DatabaseSync, runId: string, otherRunId: string): void {
  insertFreshOperation(db, { id: 'op_tc_a', runId, toolKind: 'business.query', toolCallId: 'tc_shared' })
  insertFreshOperation(db, { id: 'op_tc_b', runId, toolKind: 'business.query', toolCallId: null })
  insertFreshOperation(db, { id: 'op_tc_c', runId, toolKind: 'business.query', toolCallId: null })
  insertFreshOperation(db, { id: 'op_tc_d', runId, toolKind: 'business.query', toolCallId: 'tc_other' })
  insertFreshOperation(db, { id: 'op_tc_e', runId: otherRunId, toolKind: 'business.query', toolCallId: 'tc_shared' })
  expect(() => insertFreshOperation(db, { id: 'op_tc_dup', runId, toolKind: 'business.query', toolCallId: 'tc_shared' })).toThrow(/UNIQUE constraint failed/)
}

describe('v41 runtime schema migration', () => {
  it('creates the current CHECK schema on a fresh database, sets user_version and exposes tool_call_id', () => {
    const path = tempDbPath('v41-fresh')
    const store = openRuntimeStore(path)
    try {
      store.createConversation(ACTOR, { id: 'conv_store', title: 'store', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_store', conversationId: 'conv_store', createdAt: T0 })
      const op = store.createOperation(ACTOR, {
        id: 'op_store_new',
        runId: 'run_store',
        toolName: 'locate',
        toolKind: 'ui.location',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: {},
        createdAt: T0,
      })
      expect(op.operation.toolKind).toBe('ui.location')
      expect(
        codeOf(() =>
          store.createOperation(ACTOR, {
            id: 'op_store_old',
            runId: 'run_store',
            toolName: 'page.navigate',
            toolKind: 'ui.navigate' as never,
            riskLevel: 'R0',
            status: 'ready',
            argsRaw: {},
            createdAt: T0,
          })
        )
      ).toBe('invalid_input')
    } finally {
      store.close()
    }

    const db = new DatabaseSync(path)
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
      expect(tableColumns(db, 'runtime_operations')).toContain('tool_call_id')
      const coreSql = Object.fromEntries(
        (['runtime_operations', 'runtime_waits', 'runtime_audit_log', 'runtime_events'] as const).map((table) => [
          table,
          (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql,
        ])
      ) as Record<string, string>
      for (const table of ['runtime_operations', 'runtime_waits', 'runtime_audit_log']) {
        for (const kind of ['ui.navigate', 'ui.location', 'ui.target', 'ui.notice']) expect(coreSql[table]).toContain(`'${kind}'`)
        expect(coreSql[table]).not.toContain("'ui.unknown'")
      }
      expect(coreSql.runtime_events).toContain("'ui.navigate'")
      expect(coreSql.runtime_events).toContain("'ui.navigate.issued'")
      const uniqueIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_runtime_operations_run_tool_call'").get() as {
        sql: string
      }
      expect(uniqueIndex.sql).toContain('UNIQUE INDEX')
      expect(uniqueIndex.sql).toContain('(run_id, tool_call_id)')
      expect(uniqueIndex.sql).toContain('WHERE tool_call_id IS NOT NULL')
      expectRuntimeSchemaObjects(db)

      insertConversation(db, 'conv_fresh')
      insertRun(db, 'run_fresh', 'conv_fresh')
      insertRun(db, 'run_fresh_other', null)
      expectNewKindRowsAccepted(db, 'run_fresh', 'fresh')
      expectInvalidKindsRejected(db, 'run_fresh', 'fresh_op_loc')
      exerciseToolCallIdIndex(db, 'run_fresh', 'run_fresh_other')

      // The fresh CHECK deliberately accepts the historical literal so old rows remain readable;
      // current application writes are rejected by the store's enum validation (checked above).
      insertFreshOperation(db, { id: 'op_fresh_legacy_literal', runId: 'run_fresh', toolKind: 'ui.navigate' })
      const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM runtime_events WHERE run_id = ?').get('run_fresh') as {
        maxSeq: number
      }
      insertEventRow(db, 'run_fresh', Number(seqRow.maxSeq) + 1, 'ui.navigate', '{}')
    } finally {
      db.close()
    }

    // Reopening a fresh v1 database must not re-run any migration or drop rows.
    const storeAgain = openRuntimeStore(path)
    storeAgain.close()
    const dbAgain = new DatabaseSync(path)
    try {
      expect((dbAgain.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
      expect((dbAgain.prepare("SELECT COUNT(*) AS count FROM runtime_operations WHERE id LIKE 'op_tc_%'").get() as { count: number }).count).toBe(5)
    } finally {
      dbAgain.close()
    }
  })

  it('migrates a real 0.4.0 database in one transaction, preserving rows, seq, triggers, foreign keys and legacy tables', () => {
    const path = tempDbPath('v41-migrate')
    const before = createV040Fixture(path)
    const preOpen = new DatabaseSync(path)
    try {
      expect((preOpen.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(0)
      expect(tableColumns(preOpen, 'runtime_operations')).not.toContain('tool_call_id')
      expect(before.oldCoreSql.runtime_operations).toContain("'ui.navigate'")
      expect(before.oldCoreSql.runtime_operations).not.toContain("'ui.location'")
      expect(before.oldCoreSql.runtime_events).toContain("'ui.navigate'")
      expect(before.oldCoreSql.runtime_events).not.toContain("'ui.navigate.issued'")
    } finally {
      preOpen.close()
    }

    const store = openRuntimeStore(path)
    store.close()

    const db = new DatabaseSync(path)
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
      expect(tableColumns(db, 'runtime_operations')).toContain('tool_call_id')
      const coreSql = Object.fromEntries(
        (['runtime_operations', 'runtime_waits', 'runtime_audit_log', 'runtime_events'] as const).map((table) => [
          table,
          (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql,
        ])
      ) as Record<string, string>
      for (const table of ['runtime_operations', 'runtime_waits', 'runtime_audit_log']) {
        for (const kind of ['ui.navigate', 'ui.location', 'ui.target', 'ui.notice']) expect(coreSql[table]).toContain(`'${kind}'`)
      }
      for (const type of ['ui.navigate', 'ui.navigate.issued']) expect(coreSql.runtime_events).toContain(`'${type}'`)

      // Old rows were copied column-for-column (old columns did not include tool_call_id).
      const snapshots: Record<string, { columns: string[]; rows: Record<string, unknown>[] }> = {}
      for (const table of RUNTIME_TABLES) {
        snapshots[table] = {
          columns: table === 'runtime_operations' ? before.oldColumns : tableColumns(db, table),
          rows: [],
        }
      }
      const oldTables = Object.keys(before.runtimeRows)
      const afterRows = rowsForColumns(db, snapshots)
      for (const table of oldTables) expect(afterRows[table], table).toEqual(before.runtimeRows[table])
      const oldOp = db.prepare("SELECT tool_kind, tool_call_id, outcome_result_summary FROM runtime_operations WHERE id = 'op_old_ui'").get() as {
        tool_kind: string
        tool_call_id: string | null
        outcome_result_summary: string
      }
      expect(oldOp).toEqual({ tool_kind: 'ui.navigate', tool_call_id: null, outcome_result_summary: '旧跳转' })
      const oldEvent = db.prepare("SELECT type, payload FROM runtime_events WHERE run_id = 'run_mig' AND seq = 2").get() as {
        type: string
        payload: string
      }
      expect(oldEvent).toEqual({ type: 'ui.navigate', payload: '{"route":"/legacy"}' })
      expect((db.prepare("SELECT last_event_seq FROM runtime_runs WHERE id = 'run_mig'").get() as { last_event_seq: number }).last_event_seq).toBe(3)
      expect((db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = 'run_mig'").get() as { count: number }).count).toBe(3)
      expect((db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE '%__v1_new'").get() as { count: number }).count).toBe(
        0
      )
      expectRuntimeSchemaObjects(db)

      // Legacy 0.3.x five tables and journal mode remain byte-for-byte untouched.
      expect(legacySnapshot(db)).toEqual(before.legacy)

      // New kinds and the new persistent event type insert fine; illegal values still fail CHECK.
      insertRun(db, 'run_new_kinds', null)
      expectNewKindRowsAccepted(db, 'run_new_kinds', 'post')
      expectInvalidKindsRejected(db, 'run_new_kinds', 'post_op_loc')
      exerciseToolCallIdIndex(db, 'run_new_kinds', 'run_mig_other')

      // Recreated triggers still guard events/audit immutability and operation no-requeue.
      expect(() => db.exec("UPDATE runtime_events SET payload = '{}' WHERE run_id = 'run_mig' AND seq = 1")).toThrow(/runtime_runtime_events_immutable/)
      expect(() => db.exec("DELETE FROM runtime_events WHERE run_id = 'run_mig' AND seq = 1")).toThrow(/runtime_runtime_events_immutable/)
      expect(() => db.exec("UPDATE runtime_audit_log SET reason = 'changed' WHERE id = 'audit_old'")).toThrow(/runtime_runtime_audit_log_immutable/)
      expect(() => db.exec("DELETE FROM runtime_audit_log WHERE id = 'audit_old'")).toThrow(/runtime_runtime_audit_log_immutable/)
      insertFreshOperation(db, { id: 'op_dispatching', runId: 'run_mig', toolKind: 'business.query', status: 'dispatching' })
      expect(() => db.exec("UPDATE runtime_operations SET status = 'ready' WHERE id = 'op_dispatching'")).toThrow(/runtime_operation_no_requeue/)
      db.exec("UPDATE runtime_operations SET status = 'succeeded', outcome_kind = 'succeeded', outcome_outbound = 1 WHERE id = 'op_dispatching'")
      expect(() => db.exec("DELETE FROM runtime_operations WHERE id = 'op_old_ui'")).toThrow(/FOREIGN KEY constraint failed/)
      expect(() => db.exec("DELETE FROM runtime_runs WHERE id = 'run_mig'")).toThrow(/FOREIGN KEY constraint failed/)

      // Reopening an already-migrated database is idempotent and does not rewrite objects/rows.
      const objectsAfterFirstOpen = snapshotRuntimeObjects(db)
      const rowsAfterFirstOpen = captureRowsWithColumns(db, RUNTIME_TABLES)
      db.close()
      const storeAgain = openRuntimeStore(path)
      storeAgain.close()
      const dbAgain = new DatabaseSync(path)
      try {
        expect((dbAgain.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
        expect(snapshotRuntimeObjects(dbAgain)).toEqual(objectsAfterFirstOpen)
        expect(captureRowsWithColumns(dbAgain, RUNTIME_TABLES)).toEqual(rowsAfterFirstOpen)
      } finally {
        dbAgain.close()
      }
    } catch (error) {
      try {
        db.close()
      } catch {
        // ignore double-close
      }
      throw error
    }
  })

  it('rolls back the whole migration when one rebuilt table fails, leaving the 0.4.0 database usable', () => {
    const path = tempDbPath('v41-rollback-conflict')
    const before = createV040Fixture(path)
    const pre = new DatabaseSync(path)
    const conflictTable = `runtime_events__v${RUNTIME_SCHEMA_VERSION}_new`
    try {
      pre.exec(`CREATE TABLE ${conflictTable} (marker TEXT)`)
    } finally {
      pre.close()
    }

    expect(() => openRuntimeStore(path)).toThrow()
    const db = new DatabaseSync(path)
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(0)
      expect(tableColumns(db, 'runtime_operations')).not.toContain('tool_call_id')
      for (const table of ['runtime_operations', 'runtime_waits', 'runtime_audit_log', 'runtime_events']) {
        const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql
        expect(sql, table).toBe(before.oldCoreSql[table])
      }
      for (const table of Object.keys(before.runtimeRows)) {
        const columns = table === 'runtime_operations' ? before.oldColumns : tableColumns(db, table)
        const order = (RUNTIME_PRIMARY_KEYS[table] ?? ['rowid']).join(', ')
        const rows = db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${order}`).all() as unknown as Record<string, unknown>[]
        expect(rows, table).toEqual(before.runtimeRows[table])
      }
      expect(legacySnapshot(db)).toEqual(before.legacy)
      const leftovers = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%__v1_new' AND name <> ? ORDER BY name")
        .all(conflictTable) as unknown as { name: string }[]
      expect(leftovers).toEqual([])
      const newIndex = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_runtime_operations_run_tool_call'").get()
      expect(newIndex).toBeUndefined()
      db.exec(`DROP TABLE ${conflictTable}`)
    } finally {
      db.close()
    }

    const store = openRuntimeStore(path)
    store.close()
    const migrated = new DatabaseSync(path)
    try {
      expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
      expect(tableColumns(migrated, 'runtime_operations')).toContain('tool_call_id')
      expect(migrated.prepare("SELECT id FROM runtime_operations WHERE id = 'op_old_ui'").get()).toBeDefined()
    } finally {
      migrated.close()
    }
  })

  it('rolls back when PRAGMA foreign_key_check finds an orphan row during migration', () => {
    const path = tempDbPath('v41-rollback-fk')
    const before = createV040Fixture(path)
    const seed = new DatabaseSync(path)
    try {
      seed.exec('PRAGMA foreign_keys = OFF')
      seed
        .prepare(
          `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version,
            args_summary, args_digest, execution_args, secret_fields, outcome_kind, outcome_outbound, outcome_code, outcome_reason,
            outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_result_summary, outcome_result_chart,
            outcome_elapsed_ms, outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, created_at, updated_at)
           VALUES ('op_orphan', 'run_missing', ?, 'query.orphan', 'business.query', 'R0', 'ready', 1, NULL, NULL, '{}', NULL,
            NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`
        )
        .run(ACTOR, T0, T0)
      seed.exec('PRAGMA foreign_keys = ON')
    } finally {
      seed.close()
    }

    expect(() => openRuntimeStore(path)).toThrow(/foreign_key_check/)
    const db = new DatabaseSync(path)
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(0)
      expect(tableColumns(db, 'runtime_operations')).not.toContain('tool_call_id')
      expect((db.prepare("SELECT COUNT(*) AS count FROM runtime_operations WHERE id = 'op_orphan'").get() as { count: number }).count).toBe(1)
      expect((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runtime_operations'").get() as { sql: string }).sql).toBe(
        before.oldCoreSql.runtime_operations
      )
      expect((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runtime_audit_log'").get() as { sql: string }).sql).toBe(
        before.oldCoreSql.runtime_audit_log
      )
      db.exec("DELETE FROM runtime_operations WHERE id = 'op_orphan'")
    } finally {
      db.close()
    }

    const store = openRuntimeStore(path)
    store.close()
    const migrated = new DatabaseSync(path)
    try {
      expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
      expect(migrated.prepare("SELECT id FROM runtime_operations WHERE id = 'op_old_ui'").get()).toBeDefined()
    } finally {
      migrated.close()
    }
  })
})
