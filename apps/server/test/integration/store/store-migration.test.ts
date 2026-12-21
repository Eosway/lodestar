import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { openRuntimeStore, RUNTIME_SCHEMA_VERSION } from '../../../src/store/index.js'
import { RUNTIME_INDEXES, RUNTIME_TABLES, RUNTIME_TRIGGERS } from '../../../src/store/runtime/schema.js'
import { createLegacySchema } from '../../support/integration/legacy-db.js'
import { createV040RuntimeSchema } from '../../support/integration/runtime-legacy-schema.js'

const ACTOR = 'actor_migration'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:10:00.000Z'
const LEGACY_TABLES = ['runs', 'run_events', 'conversations', 'tool_invocations', 'items'] as const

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

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name)
}

function captureRowsWithColumns(db: DatabaseSync, tables: readonly string[]): Record<string, { columns: string[]; rows: Record<string, unknown>[] }> {
  const captured: Record<string, { columns: string[]; rows: Record<string, unknown>[] }> = {}
  for (const table of tables) {
    const columns = tableColumns(db, table)
    const order = (RUNTIME_PRIMARY_KEYS[table] ?? ['rowid']).join(', ')
    captured[table] = {
      columns,
      rows: db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${order}`).all() as unknown as Record<string, unknown>[],
    }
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
  const rows: Record<string, unknown>[] = []
  for (const table of LEGACY_TABLES) {
    const columns = tableColumns(db, table)
    rows.push({ table, rows: db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid`).all() })
  }
  return { objects: objects as unknown[], rows, journal: db.prepare('PRAGMA journal_mode').get() }
}

function insertRuntimeFixture(db: DatabaseSync): void {
  db.prepare('INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv_mig',
    ACTOR,
    T0,
    'conv_mig',
    null,
    'product'
  )
  db.prepare(
    `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, failure_code, failure_message, failure_retryable,
      cancel_requested_at, last_event_seq, answer, started_at, ended_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, ?, NULL, ?, ?)`
  ).run('run_mig', 'conv_mig', ACTOR, 'running', 3, T0, T0, T0)
  db.prepare(
    `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version,
      args_summary, args_digest, execution_args, secret_fields, outcome_kind, outcome_outbound, outcome_code, outcome_reason,
      outcome_retryable, outcome_audit_id, outcome_decision_id, outcome_wait_id, outcome_result_summary, outcome_result_chart,
      outcome_elapsed_ms, outcome_wait_ms, current_wait_id, decision_id, decision_actor_id, created_at, updated_at)
     VALUES ('op_old_ui', 'run_mig', ?, 'page.navigate', 'ui.navigate', 'R0', 'succeeded', 1, NULL, NULL, '{"route":"/legacy"}', NULL,
      'succeeded', 1, NULL, NULL, NULL, NULL, NULL, NULL, '旧跳转', NULL, 9, NULL, NULL, NULL, NULL, ?, ?)`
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
  db.prepare(
    `INSERT INTO runtime_audit_log (id, run_id, operation_id, input_version, decision_id, attempt, actor_id, actor_name, decided_by,
      tool_name, tool_kind, risk_level, outbound, ok, code, reason, http_status, input_hash, args_digest, input_json, output_json,
      details_json, elapsed_ms, wait_ms, capset, capset_version, provider_call_id, created_at, at)
     VALUES ('audit_old', 'run_mig', 'op_old_ui', 1, NULL, 1, ?, '迁移审计人', NULL, 'audit.tool', 'ui.navigate', 'R0', 1, 1, NULL,
      'legacy audit', NULL, 'hash_legacy', NULL, NULL, NULL, NULL, 9, NULL, NULL, NULL, NULL, ?, ?)`
  ).run(ACTOR, T0, T0)
  for (const [seq, type, payload] of [
    [1, 'run.status', '{"status":"running","waitingCount":0}'],
    [2, 'ui.navigate', '{"route":"/legacy"}'],
    [3, 'operation.updated', '{"operationId":"op_old_ui"}'],
  ] as const) {
    db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run('run_mig', seq, type, T0, payload)
  }
  db.prepare(
    `INSERT INTO runtime_tool_evidence (id, run_id, operation_id, input_version, kind, ok, outbound, code, reason, summary,
      truncated, chart_json, elapsed_ms, wait_ms, audit_id, created_at)
     VALUES ('evidence_old', 'run_mig', 'op_old_ui', 1, 'result', 1, 1, NULL, NULL, '旧证据', 0, NULL, 9, NULL, 'audit_old', ?)`
  ).run(T0)
  db.prepare(
    `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
     VALUES ('entry_old', 'conv_mig', ?, 1, 'user_input', ?, 'run_mig', '旧输入')`
  ).run(ACTOR, T0)
}

describe('runtime store legacy migration', () => {
  it('migrates a real 0.4.0 database preserving rows, sequence, columns, triggers, foreign keys and legacy tables', () => {
    const path = tempDbPath('migrate')
    const old = new DatabaseSync(path)
    let before: {
      legacy: { objects: unknown[]; rows: Record<string, unknown>[]; journal: unknown }
      oldColumns: Record<string, { columns: string[]; rows: Record<string, unknown>[] }>
    }
    try {
      createLegacySchema(old)
      old.prepare('INSERT INTO runs (id, actor_id, status, created_at) VALUES (?, ?, ?, ?)').run('run_legacy', ACTOR, 'Completed', T0)
      createV040RuntimeSchema(old)
      insertRuntimeFixture(old)
      expect((old.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(0)
      expect(tableColumns(old, 'runtime_operations')).not.toContain('tool_call_id')
      before = { legacy: legacySnapshot(old), oldColumns: captureRowsWithColumns(old, RUNTIME_TABLES) }
    } finally {
      old.close()
    }

    const store = openRuntimeStore(path)
    store.close()
    const db = new DatabaseSync(path)
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
      expect(tableColumns(db, 'runtime_operations')).toContain('tool_call_id')
      const afterRows = rowsForColumns(db, before.oldColumns)
      expect(afterRows).toEqual(
        Object.fromEntries(Object.entries(before.oldColumns).map(([table, snapshot]) => [table, snapshot.rows])) as Record<string, Record<string, unknown>[]>
      )
      expect(db.prepare("SELECT tool_kind, tool_call_id, outcome_result_summary FROM runtime_operations WHERE id = 'op_old_ui'").get()).toEqual({
        tool_kind: 'ui.navigate',
        tool_call_id: null,
        outcome_result_summary: '旧跳转',
      })
      expect(db.prepare("SELECT type, payload FROM runtime_events WHERE run_id = 'run_mig' AND seq = 2").get()).toEqual({
        type: 'ui.navigate',
        payload: '{"route":"/legacy"}',
      })
      expect((db.prepare("SELECT last_event_seq FROM runtime_runs WHERE id = 'run_mig'").get() as { last_event_seq: number }).last_event_seq).toBe(3)
      expect((db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = 'run_mig'").get() as { count: number }).count).toBe(3)
      expect((db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE '%__v%_new'").get() as { count: number }).count).toBe(
        0
      )
      const objects = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')").all() as unknown as { name: string }[]).map((row) => row.name)
      )
      for (const table of RUNTIME_TABLES) expect(objects.has(table), table).toBe(true)
      for (const index of RUNTIME_INDEXES) expect(objects.has(index), index).toBe(true)
      for (const trigger of RUNTIME_TRIGGERS) expect(objects.has(trigger), trigger).toBe(true)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      for (const table of RUNTIME_TABLES) {
        for (const fk of db.prepare(`PRAGMA foreign_key_list(${table})`).all() as unknown as { table: string; on_delete: string }[]) {
          expect(fk.table.startsWith('runtime_'), `${table} -> ${fk.table}`).toBe(true)
          expect(fk.on_delete, `${table} -> ${fk.table}`).toBe('RESTRICT')
        }
      }
      expect(legacySnapshot(db)).toEqual(before.legacy)
      expect(() => db.exec("UPDATE runtime_events SET payload = '{}' WHERE run_id = 'run_mig' AND seq = 1")).toThrow(/runtime_runtime_events_immutable/)
      expect(() => db.exec("DELETE FROM runtime_events WHERE run_id = 'run_mig' AND seq = 1")).toThrow(/runtime_runtime_events_immutable/)
      expect(() => db.exec("UPDATE runtime_audit_log SET reason = 'changed' WHERE id = 'audit_old'")).toThrow(/runtime_runtime_audit_log_immutable/)
      expect(() => db.exec("DELETE FROM runtime_audit_log WHERE id = 'audit_old'")).toThrow(/runtime_runtime_audit_log_immutable/)
      expect(() => db.exec("DELETE FROM runtime_operations WHERE id = 'op_old_ui'")).toThrow(/FOREIGN KEY constraint failed/)
      const objectsAfter = snapshotRuntimeObjects(db)
      const rowsAfter = captureRowsWithColumns(db, RUNTIME_TABLES)
      db.close()
      const reopened = openRuntimeStore(path)
      reopened.close()
      const again = new DatabaseSync(path)
      try {
        expect(snapshotRuntimeObjects(again)).toEqual(objectsAfter)
        expect(captureRowsWithColumns(again, RUNTIME_TABLES)).toEqual(rowsAfter)
      } finally {
        again.close()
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
})
