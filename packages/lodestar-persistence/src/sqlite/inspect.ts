import { DatabaseSync } from 'node:sqlite'

import {
  GOVERNANCE_INDEX_DDL,
  GOVERNANCE_INDEXES,
  GOVERNANCE_TABLE_DDL,
  GOVERNANCE_TABLES,
  GOVERNANCE_TRIGGER_DDL,
  GOVERNANCE_TRIGGERS,
} from './governance-schema.js'
import { LIFECYCLE_INDEXES, LIFECYCLE_TABLES, LIFECYCLE_TRIGGERS, lifecycleSchemaStatements } from './lifecycle-schema.js'
import { parsePlannedAssistantSnapshot, parseVerificationPrivateReceipt, verificationReceiptRequestDigest, isoAt } from './lifecycle-transactions.js'
import { ensureRuntimeSchemaInternal } from './migrate.js'
import { RUNTIME_INDEXES, RUNTIME_TABLES, RUNTIME_TRIGGERS } from './schema.js'
import { PersistenceError } from './transactions.js'
import { assertSecretInputReceipts } from './wait-input-secret-receipt.js'

/** Internal test comparator identifier only; never persisted as an INTEGER marker and never exported by /sqlite. */
export const INTERNAL_FIXTURE_GOVERNANCE_ID = 'fixture-governance'

export interface SchemaObject {
  readonly type: string
  readonly name: string
  readonly tblName: string
  readonly sql: string | null
}

interface TableInfo {
  readonly name: string
  readonly type: string
  readonly notnull: number
  readonly dflt: string | null
  readonly pk: number
}

interface ForeignKeyInfo {
  readonly table: string
  readonly from: string
  readonly to: string
  readonly onDelete: string
}

interface IndexListInfo {
  readonly name: string
  readonly unique: boolean
  readonly origin: string
  readonly partial: boolean
}

interface IndexKeyInfo {
  readonly name: string
  readonly desc: boolean
  readonly collation: string
}

const AUTH_META = 'runtime_auth_meta'
const AUTH_SCOPES = 'runtime_auth_conversation_scopes'
const AUTH_RUN_STATE = 'runtime_auth_run_state'
const AUTH_REAUTH = 'runtime_auth_reauth_requests'
const AUTH_AUDIT = 'runtime_auth_audit'
const AUTH_INDEXES = ['idx_runtime_auth_run_state_deadline', 'idx_runtime_auth_audit_run_at'] as const
const AUTH_TRIGGER_TABLES: ReadonlyArray<readonly [string, string]> = [
  ['runtime_auth_meta', 'runtime_auth_meta'],
  ['runtime_auth_conversation_scopes', 'runtime_auth_conversation_scopes'],
  ['runtime_auth_reauth_requests', 'runtime_auth_reauth_requests'],
  ['runtime_auth_audit', 'runtime_auth_audit'],
]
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
const authSqlList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(', ')

/** Exact A04-3 archived DDL shapes (including CHECKs); only synthetic fixtures are ever compared. */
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
  state TEXT NOT NULL CHECK (state IN (${authSqlList(AUTH_STATES)})),
  reason TEXT CHECK (reason IS NULL OR reason IN (${authSqlList(AUTH_REASONS)})),
  deadline_at TEXT,
  next_phase TEXT CHECK (next_phase IS NULL OR next_phase IN (${authSqlList(AUTH_NEXT_PHASES)})),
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
  source TEXT NOT NULL CHECK (source IN (${authSqlList(AUTH_AUDIT_SOURCES)})),
  revision INTEGER CHECK (revision IS NULL OR revision >= 0),
  action TEXT NOT NULL CHECK (action IN (${authSqlList(AUTH_AUDIT_ACTIONS)})),
  reason TEXT NOT NULL CHECK (reason IN (${authSqlList(AUTH_REASONS)})),
  operation_id TEXT REFERENCES runtime_operations(id) ON DELETE RESTRICT,
  decision_id TEXT REFERENCES runtime_decisions(id) ON DELETE RESTRICT,
  at TEXT NOT NULL,
  policy_at TEXT,
  CHECK (source <> 'actor' OR actor_id IS NOT NULL),
  CHECK (run_id IS NULL OR domain_id IS NOT NULL),
  CHECK (run_id IS NULL OR revision IS NOT NULL),
  CHECK (run_id IS NOT NULL OR (action = 'denied' AND revision IS NULL AND operation_id IS NULL AND decision_id IS NULL))
)`

/** Frozen 0.3.x legacy objects; allowed untouched in managed/governance comparison. */
export const FROZEN_LEGACY_TABLE_NAMES = ['runs', 'run_events', 'conversations', 'tool_invocations', 'items'] as const
export const FROZEN_LEGACY_INDEX_NAMES = [
  'idx_runs_actor_created',
  'idx_runs_status_created',
  'idx_runs_idempotency',
  'idx_runs_conversation_active',
  'idx_conversations_actor_created',
  'idx_invocations_run_created',
  'idx_items_conversation_seq',
  'idx_items_call_output',
  'idx_items_approval_pending',
  'idx_items_source',
] as const

function lowerName(name: string): string {
  return name.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function schemaObjects(db: DatabaseSync): SchemaObject[] {
  const rows = db
    .prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE type IN ('table','index','trigger','view') ORDER BY type, name")
    .all() as unknown as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>
  return rows.map((row) => ({ type: row.type, name: row.name, tblName: row.tbl_name, sql: row.sql }))
}

function tableInfo(db: DatabaseSync, table: string): TableInfo[] {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as unknown as Array<{
    name: string
    type: string
    notnull: number
    dflt_value: string | null
    pk: number
  }>
  return rows.map((row) => ({ name: row.name, type: row.type, notnull: Number(row.notnull), dflt: row.dflt_value, pk: Number(row.pk) }))
}

function foreignKeys(db: DatabaseSync, table: string): ForeignKeyInfo[] {
  const rows = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(table)})`).all() as unknown as Array<{
    table: string
    from: string
    to: string
    on_delete: string
  }>
  return rows
    .map((row) => ({ table: row.table, from: row.from, to: row.to, onDelete: row.on_delete.toUpperCase() }))
    .sort((a, b) => `${a.from}|${a.table}|${a.to}`.localeCompare(`${b.from}|${b.table}|${b.to}`))
}

function indexList(db: DatabaseSync, table: string): IndexListInfo[] {
  const rows = db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all() as unknown as Array<{
    name: string
    unique: number
    origin: string
    partial: number
  }>
  return rows.map((row) => ({
    name: row.name,
    unique: Number(row.unique) === 1,
    origin: row.origin,
    partial: Number(row.partial) === 1,
  }))
}

function indexInfo(db: DatabaseSync, index: string): string[] {
  const rows = db.prepare(`PRAGMA index_info(${quoteIdent(index)})`).all() as unknown as Array<{ name: string | null }>
  return rows.map((row) => row.name ?? '')
}

function indexKeyInfo(db: DatabaseSync, index: string): IndexKeyInfo[] {
  const rows = db.prepare(`PRAGMA index_xinfo(${quoteIdent(index)})`).all() as unknown as Array<{
    seqno: number
    name: string | null
    desc: number
    coll: string | null
    key: number
  }>
  return rows
    .filter((row) => Number(row.key) === 1)
    .sort((a, b) => Number(a.seqno) - Number(b.seqno))
    .map((row) => ({
      name: lowerName(row.name ?? ''),
      desc: Number(row.desc) === 1,
      collation: String(row.coll ?? 'BINARY').toUpperCase(),
    }))
}

function rowCount(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdent(table)}`).get() as unknown as { count: number }
  return Number(row.count)
}

interface SqlToken {
  readonly kind: 'word' | 'string' | 'symbol'
  readonly value: string
}

/** Canonicalize SQLite DDL for fingerprint comparison: whitespace/comments/identifier case/quotes ignored; string literals preserved. */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === "'") {
      let value = "'"
      i += 1
      while (i < sql.length) {
        const current = sql[i]!
        value += current
        if (current === "'") {
          if (sql[i + 1] === "'") {
            value += "'"
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      tokens.push({ kind: 'string', value })
      continue
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const closing = ch === '[' ? ']' : ch
      let value = ''
      i += 1
      while (i < sql.length) {
        const current = sql[i]!
        if (current === closing) {
          if (closing !== ']' && sql[i + 1] === closing) {
            value += closing
            i += 2
            continue
          }
          i += 1
          break
        }
        value += current
        i += 1
      }
      tokens.push({ kind: 'word', value: lowerName(value) })
      continue
    }
    if (/[A-Za-z0-9_$.]/.test(ch)) {
      let value = ''
      while (i < sql.length && /[A-Za-z0-9_$.]/.test(sql[i]!)) {
        value += sql[i]
        i += 1
      }
      tokens.push({ kind: 'word', value: lowerName(value) })
      continue
    }
    tokens.push({ kind: 'symbol', value: ch })
    i += 1
  }
  return tokens
}

function canonicalSql(sql: string): string {
  const tokens = tokenizeSql(sql)
  const values = tokens.map((token) => token.value)
  while (values.at(-1) === ';') values.pop()
  return values.join(' ').replace(/\s+/g, ' ').trim()
}

const AUTH_TRIGGER_SPECS: ReadonlyArray<{ readonly name: string; readonly table: string; readonly event: 'UPDATE' | 'DELETE' }> = AUTH_TRIGGER_TABLES.flatMap(
  ([name, table]) => [
    { name: `trg_${name}_no_update`, table, event: 'UPDATE' as const },
    { name: `trg_${name}_no_delete`, table, event: 'DELETE' as const },
  ]
)

function expectedAuthTriggerSql(spec: { readonly name: string; readonly table: string; readonly event: 'UPDATE' | 'DELETE' }): string {
  return `CREATE TRIGGER ${spec.name} BEFORE ${spec.event} ON ${spec.table} BEGIN SELECT RAISE(ABORT, '${spec.table} is immutable'); END`
}

function matchesExpectedColumns(
  actual: readonly TableInfo[],
  expected: ReadonlyArray<{ readonly name: string; readonly type: string; readonly notnull: 0 | 1; readonly pk: number; readonly dflt?: string | null }>
): boolean {
  if (actual.length !== expected.length) return false
  return expected.every((column, index) => {
    const row = actual[index]!
    return (
      lowerName(row.name) === column.name &&
      row.type.toUpperCase() === column.type &&
      row.notnull === column.notnull &&
      row.pk === column.pk &&
      (row.dflt ?? null) === (column.dflt ?? null)
    )
  })
}

function normalizedUniqueSets(db: DatabaseSync, table: string): string[] {
  const result: string[] = []
  for (const index of indexList(db, table)) {
    if (!index.unique || (index.origin !== 'pk' && index.origin !== 'u')) continue
    result.push(indexInfo(db, index.name).map(lowerName).join(','))
  }
  return result.sort()
}

function matchesUniqueConstraints(db: DatabaseSync, table: string, expected: readonly string[]): boolean {
  return JSON.stringify(normalizedUniqueSets(db, table)) === JSON.stringify([...expected].sort())
}

function matchesForeignKeys(
  db: DatabaseSync,
  table: string,
  expected: ReadonlyArray<{ readonly from: string; readonly to: string; readonly table: string; readonly onDelete: string }>
): boolean {
  const signature = (fk: { readonly from: string; readonly to: string; readonly table: string; readonly onDelete: string }): string =>
    [lowerName(fk.from), lowerName(fk.to), lowerName(fk.table), fk.onDelete.toUpperCase()].join('\u0000')
  const actual = foreignKeys(db, table).map(signature).sort()
  const wanted = expected.map(signature).sort()
  return actual.length === wanted.length && actual.every((value, index) => value === wanted[index])
}

function matchesCanonicalTableSql(object: SchemaObject, expectedSql: string): boolean {
  return object.sql !== null && canonicalSql(object.sql) === canonicalSql(expectedSql)
}

function matchesAuthMetaTable(db: DatabaseSync, object: SchemaObject): boolean {
  if (matchesCanonicalTableSql(object, AUTH_META_FULL_DDL)) return true
  // Known minimal from the archived empty marker fixture.
  return matchesCanonicalTableSql(object, AUTH_META_MINIMAL_DDL) && rowCount(db, object.name) === 0
}

function matchesAuthTable(db: DatabaseSync, object: SchemaObject): boolean {
  const name = lowerName(object.name)
  if (name === AUTH_META) return matchesAuthMetaTable(db, object)
  if (name === AUTH_SCOPES) {
    return (
      matchesExpectedColumns(tableInfo(db, object.name), [
        { name: 'conversation_id', type: 'TEXT', notnull: 1, pk: 1 },
        { name: 'actor_id', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'domain_id', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'bound_at', type: 'TEXT', notnull: 1, pk: 0 },
      ]) &&
      matchesUniqueConstraints(db, object.name, ['conversation_id']) &&
      matchesForeignKeys(db, object.name, [{ from: 'conversation_id', to: 'id', table: 'runtime_conversations', onDelete: 'RESTRICT' }]) &&
      matchesCanonicalTableSql(object, AUTH_SCOPES_DDL)
    )
  }
  if (name === AUTH_RUN_STATE) {
    return (
      matchesExpectedColumns(tableInfo(db, object.name), [
        { name: 'run_id', type: 'TEXT', notnull: 1, pk: 1 },
        { name: 'actor_id', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'domain_id', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'revision', type: 'INTEGER', notnull: 1, pk: 0 },
        { name: 'state', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'reason', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'deadline_at', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'next_phase', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'operation_id', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'updated_at', type: 'TEXT', notnull: 1, pk: 0 },
      ]) &&
      matchesUniqueConstraints(db, object.name, ['run_id']) &&
      matchesForeignKeys(db, object.name, [
        { from: 'run_id', to: 'id', table: 'runtime_runs', onDelete: 'RESTRICT' },
        { from: 'operation_id', to: 'id', table: 'runtime_operations', onDelete: 'RESTRICT' },
      ]) &&
      matchesCanonicalTableSql(object, AUTH_RUN_STATE_DDL)
    )
  }
  if (name === AUTH_REAUTH) {
    return (
      matchesExpectedColumns(tableInfo(db, object.name), [
        { name: 'actor_id', type: 'TEXT', notnull: 1, pk: 1 },
        { name: 'domain_id', type: 'TEXT', notnull: 1, pk: 2 },
        { name: 'run_id', type: 'TEXT', notnull: 1, pk: 3 },
        { name: 'idempotency_key', type: 'TEXT', notnull: 1, pk: 4 },
        { name: 'request_fingerprint', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'blocked_revision', type: 'INTEGER', notnull: 1, pk: 0 },
        { name: 'accepted_revision', type: 'INTEGER', notnull: 1, pk: 0 },
        { name: 'accepted_at', type: 'TEXT', notnull: 1, pk: 0 },
      ]) &&
      matchesUniqueConstraints(db, object.name, ['actor_id,domain_id,run_id,idempotency_key', 'run_id,accepted_revision']) &&
      matchesForeignKeys(db, object.name, [{ from: 'run_id', to: 'run_id', table: 'runtime_auth_run_state', onDelete: 'RESTRICT' }]) &&
      matchesCanonicalTableSql(object, AUTH_REAUTH_DDL)
    )
  }
  if (name === AUTH_AUDIT) {
    return (
      matchesExpectedColumns(tableInfo(db, object.name), [
        { name: 'id', type: 'TEXT', notnull: 1, pk: 1 },
        { name: 'run_id', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'actor_id', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'domain_id', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'source', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'revision', type: 'INTEGER', notnull: 0, pk: 0 },
        { name: 'action', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'reason', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'operation_id', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'decision_id', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'at', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'policy_at', type: 'TEXT', notnull: 0, pk: 0 },
      ]) &&
      matchesUniqueConstraints(db, object.name, ['id']) &&
      matchesForeignKeys(db, object.name, [
        { from: 'run_id', to: 'id', table: 'runtime_runs', onDelete: 'RESTRICT' },
        { from: 'operation_id', to: 'id', table: 'runtime_operations', onDelete: 'RESTRICT' },
        { from: 'decision_id', to: 'id', table: 'runtime_decisions', onDelete: 'RESTRICT' },
      ]) &&
      matchesCanonicalTableSql(object, AUTH_AUDIT_DDL)
    )
  }
  return false
}

function matchesAuthIndex(db: DatabaseSync, object: SchemaObject): boolean {
  const name = lowerName(object.name)
  const expected =
    name === AUTH_INDEXES[0]
      ? {
          table: AUTH_RUN_STATE,
          keys: [
            { name: 'state', desc: false, collation: 'BINARY' },
            { name: 'deadline_at', desc: false, collation: 'BINARY' },
            { name: 'run_id', desc: false, collation: 'BINARY' },
          ],
        }
      : name === AUTH_INDEXES[1]
        ? {
            table: AUTH_AUDIT,
            keys: [
              { name: 'run_id', desc: false, collation: 'BINARY' },
              { name: 'at', desc: false, collation: 'BINARY' },
              { name: 'id', desc: false, collation: 'BINARY' },
            ],
          }
        : undefined
  if (expected === undefined) return false
  if (lowerName(object.tblName) !== expected.table) return false
  if (object.sql === null) return false
  const entry = indexList(db, object.tblName).find((row) => lowerName(row.name) === name)
  if (entry === undefined || entry.unique || entry.partial || entry.origin !== 'c') return false
  const keys = indexKeyInfo(db, object.name)
  return (
    keys.length === expected.keys.length &&
    keys.every((key, index) => {
      const wanted = expected.keys[index]!
      return key.name === wanted.name && key.desc === wanted.desc && key.collation === wanted.collation
    })
  )
}

function matchesAuthTrigger(object: SchemaObject): boolean {
  const name = lowerName(object.name)
  const spec = AUTH_TRIGGER_SPECS.find((candidate) => candidate.name === name)
  if (spec === undefined) return false
  if (lowerName(object.tblName) !== spec.table) return false
  if (object.sql === null) return false
  return canonicalSql(object.sql) === canonicalSql(expectedAuthTriggerSql(spec))
}

function matchesKnownAuthResidue(db: DatabaseSync, objects: readonly SchemaObject[]): boolean {
  const tables = new Set<string>([AUTH_META, AUTH_SCOPES, AUTH_RUN_STATE, AUTH_REAUTH, AUTH_AUDIT])
  const indexes = new Set<string>(AUTH_INDEXES.map(lowerName))
  const triggers = new Set<string>(AUTH_TRIGGER_SPECS.map((spec) => spec.name))
  for (const object of objects) {
    const name = lowerName(object.name)
    if (object.type === 'table' && tables.has(name)) {
      if (matchesAuthTable(db, object)) return true
    } else if (object.type === 'index' && indexes.has(name)) {
      if (matchesAuthIndex(db, object)) return true
    } else if (object.type === 'trigger' && triggers.has(name)) {
      if (matchesAuthTrigger(object)) return true
    }
  }
  return false
}

/**
 * Normal production entry read-only precheck. Ordinary v0/v1 shapes, missing compatible
 * columns/indexes, and unrelated objects remain acceptable; only explicit governance
 * names/versions and known sourced A04-3 fragments are refused.
 */
export function assertNormalEntryAllowed(db: DatabaseSync): void {
  const versionRow = db.prepare('PRAGMA user_version').get() as unknown as { user_version?: unknown } | undefined
  const version = typeof versionRow?.user_version === 'number' ? versionRow.user_version : 0
  if (version > 2) {
    throw new PersistenceError('unsupported_version', `unsupported runtime schema version ${version}`, { version })
  }
  const objects = schemaObjects(db)
  const governanceObjects = objects.filter((object) => lowerName(object.name).startsWith('runtime_governance_'))
  const lifecycleObjects = objects.filter((object) => lowerName(object.name).startsWith('runtime_lifecycle_'))
  const marker = governanceObjects.find((object) => object.type === 'table' && lowerName(object.name) === 'runtime_governance_meta')
  if (version === 2) {
    if (marker === undefined) {
      throw new PersistenceError('governance_residue', 'governance physical version has no registered marker', { version })
    }
    throw new PersistenceError('governance_required', 'governance format requires explicit governance entry', { version })
  }
  if (governanceObjects.length > 0 || lifecycleObjects.length > 0) {
    throw new PersistenceError('governance_residue', 'governance objects are not allowed on the ordinary entry', { version })
  }
  if (matchesKnownAuthResidue(db, objects)) {
    throw new PersistenceError('known_residue', 'known legacy authorization residue detected', { version })
  }
}

export interface ManagedColumnSpec {
  readonly name: string
  readonly type: string
  readonly notnull: 0 | 1
  readonly pk: number
  readonly dflt?: string | null
}

export interface ManagedForeignKeySpec {
  readonly from: string
  readonly to: string
  readonly table: string
  readonly onDelete: string
}

export interface ManagedTableSpec {
  readonly name: string
  readonly columns: readonly ManagedColumnSpec[]
  readonly unique?: readonly string[]
  readonly foreignKeys?: readonly ManagedForeignKeySpec[]
  readonly ddl?: string
}

export interface ManagedIndexSpec {
  readonly name: string
  readonly table: string
  readonly columns: readonly string[]
  readonly unique: boolean
  readonly partial: boolean
  readonly desc?: readonly boolean[]
  readonly collations?: readonly string[]
}

export interface ManagedTriggerSpec {
  readonly name: string
  readonly table: string
  readonly sql: string
}

export interface ManagedFixtureSpec {
  readonly id: typeof INTERNAL_FIXTURE_GOVERNANCE_ID
  readonly tables: readonly ManagedTableSpec[]
  readonly indexes: readonly ManagedIndexSpec[]
  readonly triggers: readonly ManagedTriggerSpec[]
  readonly views?: readonly string[]
  readonly allowFrozenLegacy?: boolean
}

export interface ManagedValidationResult {
  readonly ok: boolean
  readonly issues: readonly string[]
}

function expectedPrimaryUniqueSet(columns: readonly ManagedColumnSpec[]): string | undefined {
  const pk = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk)
  if (pk.length === 0) return undefined
  // A single INTEGER PRIMARY KEY is a SQLite rowid alias and creates no autoindex.
  if (pk.length === 1 && pk[0]!.type.toUpperCase() === 'INTEGER') return undefined
  return pk.map((column) => lowerName(column.name)).join(',')
}

/** Internal object comparator used only by synthetic fixtures; not exported from /sqlite. */
export function validateManagedSchema(db: DatabaseSync, fixture: ManagedFixtureSpec): ManagedValidationResult {
  if (fixture.id !== INTERNAL_FIXTURE_GOVERNANCE_ID) return { ok: false, issues: ['fixture-id'] }
  const issues: string[] = []
  const objects = schemaObjects(db)
  const byKey = new Map(objects.map((object) => [`${object.type}:${lowerName(object.name)}`, object] as const))
  const expectedViews = new Set((fixture.views ?? []).map(lowerName))
  const legacyTables = new Set<string>(FROZEN_LEGACY_TABLE_NAMES)
  const legacyIndexes = new Set<string>(FROZEN_LEGACY_INDEX_NAMES)

  for (const table of fixture.tables) {
    const object = byKey.get(`table:${lowerName(table.name)}`)
    if (object === undefined) {
      issues.push(`missing-table:${table.name}`)
      continue
    }
    const actualCols = tableInfo(db, table.name)
    if (
      actualCols.length !== table.columns.length ||
      !table.columns.every((col, index) => {
        const row = actualCols[index]!
        return (
          lowerName(row.name) === lowerName(col.name) &&
          row.type.toUpperCase() === col.type.toUpperCase() &&
          row.notnull === col.notnull &&
          row.pk === col.pk &&
          (row.dflt ?? null) === (col.dflt ?? null)
        )
      })
    ) {
      issues.push(`column-mismatch:${table.name}`)
    }
    const primaryUnique = expectedPrimaryUniqueSet(table.columns)
    const expectedUnique = table.unique ?? (primaryUnique === undefined ? [] : [primaryUnique])
    if (!matchesUniqueConstraints(db, table.name, expectedUnique)) {
      issues.push(`unique-mismatch:${table.name}`)
    }
    if (!matchesForeignKeys(db, table.name, table.foreignKeys ?? [])) issues.push(`foreign-key-mismatch:${table.name}`)
    if (table.ddl !== undefined && !matchesCanonicalTableSql(object, table.ddl)) {
      issues.push(`table-shape-mismatch:${table.name}`)
    }
  }
  for (const index of fixture.indexes) {
    const object = byKey.get(`index:${lowerName(index.name)}`)
    if (object === undefined) {
      issues.push(`missing-index:${index.name}`)
      continue
    }
    if (lowerName(object.tblName) !== lowerName(index.table)) issues.push(`index-table-mismatch:${index.name}`)
    const entry = indexList(db, index.table).find((row) => lowerName(row.name) === lowerName(index.name))
    if (entry === undefined || entry.origin !== 'c' || entry.unique !== index.unique || entry.partial !== index.partial) {
      issues.push(`index-shape-mismatch:${index.name}`)
    }
    const expectedColumns = index.columns.map(lowerName)
    const keys = indexKeyInfo(db, index.name)
    if (JSON.stringify(keys.map((key) => key.name)) !== JSON.stringify(expectedColumns)) {
      issues.push(`index-columns-mismatch:${index.name}`)
    }
    const expectedDesc = index.desc ?? expectedColumns.map(() => false)
    const expectedCollations = index.collations ?? expectedColumns.map(() => 'BINARY')
    if (
      keys.length !== expectedColumns.length ||
      keys.some((key, keyIndex) => key.desc !== expectedDesc[keyIndex] || key.collation !== String(expectedCollations[keyIndex] ?? 'BINARY').toUpperCase())
    ) {
      issues.push(`index-key-mismatch:${index.name}`)
    }
  }
  for (const trigger of fixture.triggers) {
    const object = byKey.get(`trigger:${lowerName(trigger.name)}`)
    if (object === undefined) {
      issues.push(`missing-trigger:${trigger.name}`)
      continue
    }
    if (lowerName(object.tblName) !== lowerName(trigger.table)) issues.push(`trigger-table-mismatch:${trigger.name}`)
    if (object.sql === null || canonicalSql(object.sql) !== canonicalSql(trigger.sql)) issues.push(`trigger-shape-mismatch:${trigger.name}`)
  }
  for (const view of expectedViews) {
    if (!byKey.has(`view:${view}`)) issues.push(`missing-view:${view}`)
  }

  const allowedExplicit = new Set<string>([
    ...fixture.indexes.map((index) => `index:${lowerName(index.name)}`),
    ...fixture.triggers.map((trigger) => `trigger:${lowerName(trigger.name)}`),
    ...fixture.tables.map((table) => `table:${lowerName(table.name)}`),
    ...[...expectedViews].map((view) => `view:${view}`),
  ])
  if (fixture.allowFrozenLegacy === true) {
    for (const table of legacyTables) allowedExplicit.add(`table:${table}`)
    for (const index of legacyIndexes) allowedExplicit.add(`index:${index}`)
  }
  for (const object of objects) {
    const name = lowerName(object.name)
    if (name.startsWith('sqlite_')) continue
    const key = `${object.type}:${name}`
    if (allowedExplicit.has(key)) continue
    issues.push(`unexpected-${object.type}:${object.name}`)
  }
  // Validate implicit PK/UNIQUE indexes by ownership and expected constraints.
  for (const table of fixture.tables) {
    const tableName = lowerName(table.name)
    const object = byKey.get(`table:${tableName}`)
    if (object === undefined) continue
    for (const entry of indexList(db, table.name)) {
      if (entry.origin === 'c') continue
      if (entry.origin !== 'pk' && entry.origin !== 'u') {
        issues.push(`implicit-index-origin:${entry.name}`)
        continue
      }
      const cols = indexInfo(db, entry.name).map(lowerName).join(',')
      const primaryUnique = expectedPrimaryUniqueSet(table.columns)
      const uniqueSets = new Set<string>([...(table.unique ?? []), ...(primaryUnique === undefined ? [] : [primaryUnique])])
      if (!uniqueSets.has(cols)) issues.push(`implicit-index-source:${entry.name}`)
    }
  }
  if (fixture.allowFrozenLegacy === true) {
    for (const tableName of legacyTables) {
      const object = byKey.get(`table:${tableName}`)
      if (object === undefined) continue
      for (const entry of indexList(db, tableName)) {
        if (entry.origin === 'c' && !legacyIndexes.has(lowerName(entry.name))) issues.push(`unexpected-index:${entry.name}`)
        if (entry.origin === 'c') {
          const key = `index:${lowerName(entry.name)}`
          if (!allowedExplicit.has(key)) issues.push(`unexpected-index:${entry.name}`)
        }
      }
    }
  }
  return { ok: issues.length === 0, issues }
}

// ---------------------------------------------------------------------------
// P02-20 production governance-v1 validation (internal, never exported from /sqlite)
// ---------------------------------------------------------------------------

const GOVERNANCE_UNIQUE_SETS: Readonly<Record<string, readonly string[]>> = {
  runtime_governance_meta: [],
  runtime_governance_conversation_scopes: ['conversation_id', 'conversation_id,subject_id,domain_id'],
  runtime_governance_run_admissions: ['run_id', 'conversation_id,admission_sequence', 'run_id,conversation_id,subject_id,domain_id'],
  runtime_governance_command_receipts: ['receipt_id', 'subject_id,domain_id,command_kind,command_id', 'command_kind,run_id'],
  runtime_governance_conversation_events: ['event_id', 'conversation_id,sequence'],
}

const GOVERNANCE_FOREIGN_KEYS: Readonly<
  Record<string, ReadonlyArray<{ readonly from: string; readonly to: string; readonly table: string; readonly onDelete: string }>>
> = {
  runtime_governance_meta: [],
  runtime_governance_conversation_scopes: [{ from: 'conversation_id', to: 'id', table: 'runtime_conversations', onDelete: 'RESTRICT' }],
  runtime_governance_run_admissions: [
    { from: 'run_id', to: 'id', table: 'runtime_runs', onDelete: 'RESTRICT' },
    { from: 'conversation_id', to: 'conversation_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
    { from: 'subject_id', to: 'subject_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
    { from: 'domain_id', to: 'domain_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
  ],
  runtime_governance_command_receipts: [
    { from: 'conversation_id', to: 'conversation_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
    { from: 'subject_id', to: 'subject_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
    { from: 'domain_id', to: 'domain_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
    { from: 'run_id', to: 'run_id', table: 'runtime_governance_run_admissions', onDelete: 'RESTRICT' },
    { from: 'conversation_id', to: 'conversation_id', table: 'runtime_governance_run_admissions', onDelete: 'RESTRICT' },
    { from: 'subject_id', to: 'subject_id', table: 'runtime_governance_run_admissions', onDelete: 'RESTRICT' },
    { from: 'domain_id', to: 'domain_id', table: 'runtime_governance_run_admissions', onDelete: 'RESTRICT' },
  ],
  runtime_governance_conversation_events: [
    { from: 'conversation_id', to: 'conversation_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
    { from: 'subject_id', to: 'subject_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
    { from: 'domain_id', to: 'domain_id', table: 'runtime_governance_conversation_scopes', onDelete: 'RESTRICT' },
  ],
}

function schemaConflict(message: string): never {
  throw new PersistenceError('schema_conflict', message)
}

interface BaseTableShape {
  readonly columns: readonly TableInfo[]
  readonly sql: string
  readonly unique: readonly string[]
  readonly foreignKeys: readonly string[]
}

interface BaseIndexShape {
  readonly name: string
  readonly table: string
  readonly sql: string
  readonly unique: boolean
  readonly partial: boolean
  readonly keys: readonly IndexKeyInfo[]
}

interface BaseTriggerShape {
  readonly name: string
  readonly table: string
  readonly sql: string
}

interface BaseCatalog {
  readonly runtimeShapes: ReadonlyMap<string, BaseTableShape>
  readonly runtimeIndexes: ReadonlyMap<string, BaseIndexShape>
  readonly runtimeTriggers: ReadonlyMap<string, BaseTriggerShape>
  readonly allowedAutoIndexes: ReadonlySet<string>
}

function canonicalBaseSql(sql: string): string {
  return canonicalSql(sql)
    .replace(/^create table if not exists /, 'create table ')
    .replace(/^create unique index if not exists /, 'create unique index ')
    .replace(/^create index if not exists /, 'create index ')
}

function fullForeignKeySignature(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(table)})`).all() as unknown as Array<{
    id: number
    seq: number
    table: string
    from: string
    to: string
    on_update: string
    on_delete: string
    match: string
  }>
  return rows
    .map((row) =>
      [
        lowerName(row.table),
        lowerName(row.from),
        lowerName(row.to),
        String(row.on_update).toUpperCase(),
        String(row.on_delete).toUpperCase(),
        String(row.match).toUpperCase(),
        `seq${Number(row.seq)}`,
      ].join('\u0000')
    )
    .sort()
}

function shapeOf(db: DatabaseSync, table: string): BaseTableShape {
  const object = schemaObjects(db).find((entry) => entry.type === 'table' && lowerName(entry.name) === lowerName(table))
  if (object === undefined || object.sql === null) schemaConflict(`missing canonical base table ${table}`)
  return {
    columns: tableInfo(db, table),
    sql: canonicalBaseSql(object.sql),
    unique: normalizedUniqueSets(db, table),
    foreignKeys: fullForeignKeySignature(db, table),
  }
}

function indexShapeOf(db: DatabaseSync, index: string): BaseIndexShape | undefined {
  const object = schemaObjects(db).find((entry) => entry.type === 'index' && lowerName(entry.name) === lowerName(index))
  if (object === undefined || object.sql === null) return undefined
  const entry = indexList(db, object.tblName).find((row) => lowerName(row.name) === lowerName(index))
  if (entry === undefined) return undefined
  return {
    name: lowerName(index),
    table: lowerName(object.tblName),
    sql: canonicalBaseSql(object.sql),
    unique: entry.unique,
    partial: entry.partial,
    keys: indexKeyInfo(db, index),
  }
}

function triggerShapeOf(db: DatabaseSync, trigger: string): BaseTriggerShape | undefined {
  const object = schemaObjects(db).find((entry) => entry.type === 'trigger' && lowerName(entry.name) === lowerName(trigger))
  if (object === undefined || object.sql === null) return undefined
  return { name: lowerName(trigger), table: lowerName(object.tblName), sql: canonicalBaseSql(object.sql) }
}

function snapshotAutoIndexes(db: DatabaseSync): string[] {
  return schemaObjects(db)
    .filter((object) => object.type === 'index' && lowerName(object.name).startsWith('sqlite_'))
    .map((object) => lowerName(object.name))
}

function canonicalTableShapesEqual(a: BaseTableShape, b: BaseTableShape): boolean {
  return (
    a.sql === b.sql &&
    JSON.stringify(a.unique) === JSON.stringify(b.unique) &&
    JSON.stringify(a.foreignKeys) === JSON.stringify(b.foreignKeys) &&
    a.columns.length === b.columns.length &&
    a.columns.every((column, index) => {
      const other = b.columns[index]!
      return (
        lowerName(column.name) === lowerName(other.name) &&
        column.type.toUpperCase() === other.type.toUpperCase() &&
        column.notnull === other.notnull &&
        column.pk === other.pk &&
        (column.dflt ?? null) === (other.dflt ?? null)
      )
    })
  )
}

let baseCatalogCache: BaseCatalog | undefined

function buildBaseCatalog(): BaseCatalog {
  if (baseCatalogCache !== undefined) return baseCatalogCache
  const runtimeShapes = new Map<string, BaseTableShape>()
  const runtimeIndexes = new Map<string, BaseIndexShape>()
  const runtimeTriggers = new Map<string, BaseTriggerShape>()
  const allowedAutoIndexes = new Set<string>()
  const fresh = new DatabaseSync(':memory:')
  try {
    ensureRuntimeSchemaInternal(fresh)
    for (const table of RUNTIME_TABLES) runtimeShapes.set(table, shapeOf(fresh, table))
    for (const index of RUNTIME_INDEXES) {
      const shape = indexShapeOf(fresh, index)
      if (shape === undefined) schemaConflict(`canonical runtime index missing ${index}`)
      runtimeIndexes.set(lowerName(index), shape)
    }
    for (const trigger of RUNTIME_TRIGGERS) {
      const shape = triggerShapeOf(fresh, trigger)
      if (shape === undefined) schemaConflict(`canonical runtime trigger missing ${trigger}`)
      runtimeTriggers.set(lowerName(trigger), shape)
    }
    for (const name of snapshotAutoIndexes(fresh)) allowedAutoIndexes.add(name)
  } finally {
    fresh.close()
  }
  const governance = new DatabaseSync(':memory:')
  try {
    governance.exec('PRAGMA foreign_keys = OFF')
    for (const statement of GOVERNANCE_TABLE_DDL) governance.exec(statement)
    governance.exec(GOVERNANCE_INDEX_DDL)
    for (const statement of GOVERNANCE_TRIGGER_DDL) governance.exec(statement)
    for (const name of snapshotAutoIndexes(governance)) allowedAutoIndexes.add(name)
  } finally {
    governance.close()
  }
  baseCatalogCache = { runtimeShapes, runtimeIndexes, runtimeTriggers, allowedAutoIndexes }
  return baseCatalogCache
}

function assertBaseSchemaForGovernance(db: DatabaseSync, allowGovernance: boolean, allowLifecycle = false): void {
  const catalog = buildBaseCatalog()
  const objects = schemaObjects(db)
  const tableObjects = new Map<string, SchemaObject>()
  const indexObjects = new Map<string, SchemaObject>()
  const triggerObjects = new Map<string, SchemaObject>()
  for (const object of objects) {
    const name = lowerName(object.name)
    if (name.startsWith('sqlite_')) {
      if (
        object.type === 'index' &&
        object.sql === null &&
        (catalog.allowedAutoIndexes.has(name) ||
          (allowLifecycle && (name.startsWith('sqlite_autoindex_runtime_lifecycle_') || name.startsWith('sqlite_autoindex_runtime_authorization_blocks_'))))
      ) {
        continue
      }
      schemaConflict(`unexpected sqlite object ${object.type}:${object.name}`)
    }
    if (allowGovernance && name.startsWith('runtime_governance_')) continue
    if (allowLifecycle && (name.startsWith('runtime_lifecycle_') || name.startsWith('runtime_authorization_blocks'))) continue
    if (object.type === 'table') {
      tableObjects.set(name, object)
      const runtimeAllowed = (RUNTIME_TABLES as readonly string[]).includes(name)
      if (!runtimeAllowed) schemaConflict(`unexpected base table ${object.name}`)
    } else if (object.type === 'index') {
      indexObjects.set(name, object)
      const runtimeAllowed = catalog.runtimeIndexes.has(name)
      if (!runtimeAllowed) schemaConflict(`unexpected base index ${object.name}`)
    } else if (object.type === 'trigger') {
      triggerObjects.set(name, object)
      if (!catalog.runtimeTriggers.has(name)) schemaConflict(`unexpected base trigger ${object.name}`)
    } else {
      schemaConflict(`unexpected base object ${object.type}:${object.name}`)
    }
  }
  for (const table of RUNTIME_TABLES) {
    const object = tableObjects.get(lowerName(table))
    if (object === undefined || object.sql === null) schemaConflict(`missing base table ${table}`)
    const allowedShape = catalog.runtimeShapes.get(table)
    if (allowedShape === undefined) schemaConflict(`canonical runtime table missing ${table}`)
    const actualShape = shapeOf(db, table)
    if (!canonicalTableShapesEqual(actualShape, allowedShape)) schemaConflict(`base table shape mismatch ${table}`)
    const expectedUnique = new Set(allowedShape.unique)
    for (const entry of indexList(db, table)) {
      if (entry.origin === 'c') {
        if (!catalog.runtimeIndexes.has(lowerName(entry.name))) schemaConflict(`unexpected base index ${entry.name}`)
        continue
      }
      if (entry.origin !== 'pk' && entry.origin !== 'u') schemaConflict(`implicit-index-origin:${entry.name}`)
      const cols = indexInfo(db, entry.name).map(lowerName).join(',')
      if (!expectedUnique.has(cols)) schemaConflict(`implicit-index-source:${entry.name}`)
    }
  }
  for (const [name, expected] of catalog.runtimeIndexes) {
    const object = indexObjects.get(name)
    if (object === undefined || object.sql === null) schemaConflict(`missing base index ${expected.name}`)
    if (lowerName(object.tblName) !== expected.table) schemaConflict(`base index table mismatch ${expected.name}`)
    const entry = indexList(db, object.tblName).find((row) => lowerName(row.name) === name)
    if (entry === undefined || entry.origin !== 'c' || entry.unique !== expected.unique || entry.partial !== expected.partial) {
      schemaConflict(`base index flags mismatch ${expected.name}`)
    }
    if (canonicalBaseSql(object.sql) !== expected.sql) schemaConflict(`base index shape mismatch ${expected.name}`)
    const keys = indexKeyInfo(db, expected.name)
    if (JSON.stringify(keys) !== JSON.stringify(expected.keys)) schemaConflict(`base index keys mismatch ${expected.name}`)
  }
  for (const [name, expected] of catalog.runtimeTriggers) {
    const object = triggerObjects.get(name)
    if (object === undefined || object.sql === null) schemaConflict(`missing base trigger ${expected.name}`)
    if (lowerName(object.tblName) !== expected.table) schemaConflict(`base trigger table mismatch ${expected.name}`)
    if (canonicalBaseSql(object.sql) !== expected.sql) schemaConflict(`base trigger shape mismatch ${expected.name}`)
  }
}

function assertGovernanceConsistency(db: DatabaseSync, expectedVersion = 1): void {
  const check = db.prepare('PRAGMA foreign_key_check').all() as unknown as Array<Record<string, unknown>>
  if (check.length > 0) schemaConflict('governance foreign_key_check is not empty')
  const meta = db
    .prepare('SELECT id, schema_version, typeof(id) AS id_type, typeof(schema_version) AS version_type FROM runtime_governance_meta')
    .all() as unknown as Array<{
    id: unknown
    schema_version: unknown
    id_type: string
    version_type: string
  }>
  if (
    meta.length !== 1 ||
    meta[0]!.id !== 1 ||
    meta[0]!.schema_version !== expectedVersion ||
    meta[0]!.id_type !== 'integer' ||
    meta[0]!.version_type !== 'integer'
  ) {
    schemaConflict(`governance meta marker must be exactly (1,${expectedVersion}) integers`)
  }
  const eventless = db
    .prepare(
      `SELECT COUNT(*) AS count FROM runtime_governance_conversation_scopes s
       LEFT JOIN runtime_governance_conversation_events e
         ON e.conversation_id = s.conversation_id
       WHERE e.event_id IS NULL OR (SELECT COUNT(*) FROM runtime_governance_conversation_events x WHERE x.conversation_id = s.conversation_id) != 1`
    )
    .get() as unknown as { count: number }
  if (Number(eventless.count) > 0) schemaConflict('every governance scope must have exactly one conversation.created event')
  const sourceless = db
    .prepare(
      `SELECT COUNT(*) AS count FROM runtime_governance_conversation_scopes s
       WHERE NOT EXISTS (
         SELECT 1 FROM runtime_governance_command_receipts r
         WHERE r.conversation_id = s.conversation_id AND r.subject_id = s.subject_id AND r.domain_id = s.domain_id
           AND (r.command_kind = 'conversation.create' OR (r.command_kind = 'run.accept' AND r.run_id IS NOT NULL))
       )`
    )
    .get() as unknown as { count: number }
  if (Number(sourceless.count) > 0) schemaConflict('every governance scope needs a create or first-admission receipt')
  const admissionReceipt = db
    .prepare(
      `SELECT COUNT(*) AS count FROM runtime_governance_run_admissions a
       WHERE NOT EXISTS (
         SELECT 1 FROM runtime_governance_command_receipts r
         WHERE r.command_kind = 'run.accept' AND r.run_id = a.run_id AND r.conversation_id = a.conversation_id
           AND r.subject_id = a.subject_id AND r.domain_id = a.domain_id
       )`
    )
    .get() as unknown as { count: number }
  if (Number(admissionReceipt.count) > 0) schemaConflict('every governance admission needs exactly one run.accept receipt')
  const badRelations = db
    .prepare(
      `SELECT COUNT(*) AS count FROM runtime_governance_conversation_scopes s
       LEFT JOIN runtime_conversations c ON c.id = s.conversation_id
       WHERE c.id IS NULL OR c.actor_id != s.subject_id OR c.origin != 'product'`
    )
    .get() as unknown as { count: number }
  if (Number(badRelations.count) > 0) schemaConflict('governance conversation actor/origin mismatch')
  const badAdmissions = db
    .prepare(
      `SELECT COUNT(*) AS count FROM runtime_governance_run_admissions a
       LEFT JOIN runtime_runs r ON r.id = a.run_id
       WHERE r.id IS NULL OR r.actor_id != a.subject_id
          OR (r.conversation_id IS NOT NULL AND r.conversation_id != a.conversation_id)`
    )
    .get() as unknown as { count: number }
  if (Number(badAdmissions.count) > 0) schemaConflict('governance run actor/physical conversation mismatch')
}

function assertGovernanceV1Objects(db: DatabaseSync, allowLifecycle: boolean): void {
  const objects = schemaObjects(db)
  const expected = new Map<string, SchemaObject>()
  for (const object of objects) expected.set(`${object.type}:${lowerName(object.name)}`, object)
  const allowed = new Set<string>()
  for (let i = 0; i < GOVERNANCE_TABLES.length; i += 1) {
    const table = GOVERNANCE_TABLES[i]!
    const key = `table:${lowerName(table)}`
    const object = expected.get(key)
    if (object === undefined) schemaConflict(`missing governance table ${table}`)
    allowed.add(key)
    if (!matchesCanonicalTableSql(object, GOVERNANCE_TABLE_DDL[i]!)) schemaConflict(`governance table shape mismatch ${table}`)
    const expectedUnique = GOVERNANCE_UNIQUE_SETS[table]
    if (expectedUnique === undefined || !matchesUniqueConstraints(db, table, expectedUnique)) schemaConflict(`governance unique mismatch ${table}`)
    if (!matchesForeignKeys(db, table, GOVERNANCE_FOREIGN_KEYS[table] ?? [])) schemaConflict(`governance foreign key mismatch ${table}`)
  }
  for (let i = 0; i < GOVERNANCE_INDEXES.length; i += 1) {
    const index = GOVERNANCE_INDEXES[i]!
    const key = `index:${lowerName(index)}`
    const object = expected.get(key)
    if (object === undefined) schemaConflict(`missing governance index ${index}`)
    allowed.add(key)
    if (lowerName(object.tblName) !== 'runtime_governance_conversation_scopes') schemaConflict(`governance index table mismatch ${index}`)
    if (object.sql === null || canonicalSql(object.sql) !== canonicalSql(GOVERNANCE_INDEX_DDL)) schemaConflict(`governance index shape mismatch ${index}`)
    const entry = indexList(db, object.tblName).find((row) => lowerName(row.name) === lowerName(index))
    if (entry === undefined || entry.origin !== 'c' || entry.unique || entry.partial) schemaConflict(`governance index flags mismatch ${index}`)
    const keys = indexKeyInfo(db, index)
    if (
      keys.length !== 3 ||
      keys[0]!.name !== 'subject_id' ||
      keys[1]!.name !== 'domain_id' ||
      keys[2]!.name !== 'conversation_id' ||
      keys.some((key) => key.desc || key.collation !== 'BINARY')
    ) {
      schemaConflict(`governance index keys mismatch ${index}`)
    }
  }
  for (let i = 0; i < GOVERNANCE_TRIGGERS.length; i += 1) {
    const trigger = GOVERNANCE_TRIGGERS[i]!
    const key = `trigger:${lowerName(trigger)}`
    const object = expected.get(key)
    if (object === undefined) schemaConflict(`missing governance trigger ${trigger}`)
    allowed.add(key)
    if (object.sql === null || canonicalSql(object.sql) !== canonicalSql(GOVERNANCE_TRIGGER_DDL[i]!)) {
      schemaConflict(`governance trigger shape mismatch ${trigger}`)
    }
  }
  for (const object of objects) {
    const name = lowerName(object.name)
    if (name.startsWith('sqlite_')) continue
    if (name.startsWith('runtime_governance_')) {
      const key = `${object.type}:${name}`
      if (!allowed.has(key)) schemaConflict(`unexpected governance object ${object.type}:${object.name}`)
      continue
    }
    if (allowLifecycle && (name.startsWith('runtime_lifecycle_') || name.startsWith('runtime_authorization_blocks'))) continue
    // Other objects must belong to the sealed base manifest.
    const tableAllowed = object.type === 'table' && (RUNTIME_TABLES as readonly string[]).includes(name)
    const indexAllowed = object.type === 'index' && (RUNTIME_INDEXES as readonly string[]).includes(name)
    const triggerAllowed = object.type === 'trigger' && (RUNTIME_TRIGGERS as readonly string[]).includes(name)
    if (!tableAllowed && !indexAllowed && !triggerAllowed) {
      schemaConflict(`unexpected governance database object ${object.type}:${object.name}`)
    }
  }
}

/** Production governance-v1 validator. Internal only; never exported by /sqlite. */
export function assertGovernanceV1Schema(db: DatabaseSync): void {
  const version = Number((db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version)
  if (version !== 2) throw new PersistenceError('governance_required', `governance schema requires user_version 2, got ${version}`)
  assertBaseSchemaForGovernance(db, true, false)
  assertGovernanceV1Objects(db, false)
  assertGovernanceConsistency(db)
}

// ---------------------------------------------------------------------------
// P02-30 lifecycle governance-v2 validation (internal, never exported from /sqlite)
// ---------------------------------------------------------------------------

interface LifecycleCanonicalCatalog {
  readonly tables: ReadonlyMap<string, BaseTableShape>
  readonly indexes: ReadonlyMap<string, BaseIndexShape>
  readonly triggers: ReadonlyMap<string, BaseTriggerShape>
  readonly autoIndexes: ReadonlySet<string>
}

let lifecycleCatalogCache: LifecycleCanonicalCatalog | undefined

function buildLifecycleCatalog(): LifecycleCanonicalCatalog {
  if (lifecycleCatalogCache !== undefined) return lifecycleCatalogCache
  const tables = new Map<string, BaseTableShape>()
  const indexes = new Map<string, BaseIndexShape>()
  const triggers = new Map<string, BaseTriggerShape>()
  const autoIndexes = new Set<string>()
  const fresh = new DatabaseSync(':memory:')
  try {
    for (const name of buildBaseCatalog().allowedAutoIndexes) autoIndexes.add(name)
    fresh.exec('PRAGMA foreign_keys = OFF')
    for (const statement of GOVERNANCE_TABLE_DDL) fresh.exec(statement)
    fresh.exec(GOVERNANCE_INDEX_DDL)
    for (const statement of GOVERNANCE_TRIGGER_DDL) fresh.exec(statement)
    for (const statement of lifecycleSchemaStatements()) fresh.exec(statement)
    for (const table of [...GOVERNANCE_TABLES, ...LIFECYCLE_TABLES]) tables.set(lowerName(table), shapeOf(fresh, table))
    for (const index of [...GOVERNANCE_INDEXES, ...LIFECYCLE_INDEXES]) {
      const shape = indexShapeOf(fresh, index)
      if (shape === undefined) schemaConflict(`canonical lifecycle index missing ${index}`)
      indexes.set(lowerName(index), shape)
    }
    for (const trigger of [...GOVERNANCE_TRIGGERS, ...LIFECYCLE_TRIGGERS]) {
      const shape = triggerShapeOf(fresh, trigger)
      if (shape === undefined) schemaConflict(`canonical lifecycle trigger missing ${trigger}`)
      triggers.set(lowerName(trigger), shape)
    }
    for (const name of snapshotAutoIndexes(fresh)) autoIndexes.add(name)
  } finally {
    fresh.close()
  }
  lifecycleCatalogCache = { tables, indexes, triggers, autoIndexes }
  return lifecycleCatalogCache
}

function assertLifecycleSchemaObjects(db: DatabaseSync): void {
  const catalog = buildLifecycleCatalog()
  const objects = schemaObjects(db)
  const byKey = new Map(objects.map((object) => [`${object.type}:${lowerName(object.name)}`, object] as const))
  for (const object of objects) {
    const name = lowerName(object.name)
    if (name.startsWith('sqlite_')) {
      if (object.type === 'index' && object.sql === null && catalog.autoIndexes.has(name)) continue
      schemaConflict(`unexpected sqlite object ${object.type}:${object.name}`)
    }
    const key = `${object.type}:${name}`
    if (catalog.tables.has(name) && object.type === 'table') continue
    if (catalog.indexes.has(name) && object.type === 'index') continue
    if (catalog.triggers.has(name) && object.type === 'trigger') continue
    if (
      (object.type === 'table' && (RUNTIME_TABLES as readonly string[]).includes(name)) ||
      (object.type === 'index' && (RUNTIME_INDEXES as readonly string[]).includes(name)) ||
      (object.type === 'trigger' && (RUNTIME_TRIGGERS as readonly string[]).includes(name))
    ) {
      continue
    }
    schemaConflict(`unexpected lifecycle database object ${object.type}:${object.name} (${key})`)
  }
  for (const [name, expected] of catalog.tables) {
    const object = byKey.get(`table:${name}`)
    if (object === undefined || object.sql === null) schemaConflict(`missing canonical table ${name}`)
    const actual = shapeOf(db, object.name)
    if (!canonicalTableShapesEqual(actual, expected)) schemaConflict(`table shape mismatch ${name}`)
    const expectedUnique = new Set(expected.unique)
    for (const entry of indexList(db, object.name)) {
      if (entry.origin === 'c') {
        if (!catalog.indexes.has(lowerName(entry.name))) schemaConflict(`unexpected index ${entry.name}`)
        continue
      }
      if (entry.origin !== 'pk' && entry.origin !== 'u') schemaConflict(`implicit-index-origin:${entry.name}`)
      const cols = indexInfo(db, entry.name).map(lowerName).join(',')
      if (!expectedUnique.has(cols)) schemaConflict(`implicit-index-source:${entry.name}`)
    }
  }
  for (const [name, expected] of catalog.indexes) {
    const object = byKey.get(`index:${name}`)
    if (object === undefined || object.sql === null) schemaConflict(`missing canonical index ${name}`)
    const actual = indexShapeOf(db, name)
    if (
      actual === undefined ||
      actual.table !== expected.table ||
      actual.sql !== expected.sql ||
      actual.unique !== expected.unique ||
      actual.partial !== expected.partial ||
      JSON.stringify(actual.keys) !== JSON.stringify(expected.keys)
    ) {
      schemaConflict(`index shape mismatch ${name}`)
    }
  }
  for (const [name, expected] of catalog.triggers) {
    const object = byKey.get(`trigger:${name}`)
    if (object === undefined || object.sql === null) schemaConflict(`missing canonical trigger ${name}`)
    const actual = triggerShapeOf(db, name)
    if (actual === undefined || actual.table !== expected.table || actual.sql !== expected.sql) {
      schemaConflict(`trigger shape mismatch ${name}`)
    }
  }
}

function verificationReceiptConflict(): never {
  schemaConflict('lifecycle verification receipt mismatch')
}

function expectedVerificationResultText(conclusion: 'succeeded' | 'failed' | 'unknown'): string {
  return conclusion === 'unknown' ? '操作结果不明。' : conclusion === 'failed' ? '操作失败。' : '操作完成。'
}

function assertLifecycleVerificationReceipts(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT v.attempt_id, v.dispatch_id, v.recorded_at, v.evidence_digest, v.conclusion, v.receipt_json,
              d.run_id, d.operation_id, d.input_revision, d.verification_revision,
              a.subject_id, a.domain_id, r.checkpoint_revision AS run_checkpoint_revision,
              o.outcome_result_summary
       FROM runtime_lifecycle_verifications v
       JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id
       JOIN runtime_governance_run_admissions a ON a.run_id = d.run_id
       JOIN runtime_runs r ON r.id = d.run_id
       LEFT JOIN runtime_operations o ON o.id = d.operation_id
       WHERE v.recorded_at IS NOT NULL
       ORDER BY v.attempt_id ASC`
    )
    .all() as unknown as Array<Record<string, unknown>>
  const auditIds = new Set<string>()
  const receiptIds = new Set<string>()
  const eventKeys = new Set<string>()
  for (const row of rows) {
    const attemptId = row.attempt_id
    const dispatchId = row.dispatch_id
    const runId = row.run_id
    const operationId = row.operation_id
    const verificationRevision = row.verification_revision
    const evidenceDigest = row.evidence_digest
    const conclusion = row.conclusion
    const recordedAt = row.recorded_at
    const subjectId = row.subject_id
    const domainId = row.domain_id
    const rawReceipt = row.receipt_json
    if (
      typeof attemptId !== 'string' ||
      typeof dispatchId !== 'string' ||
      typeof runId !== 'string' ||
      typeof operationId !== 'string' ||
      typeof verificationRevision !== 'string' ||
      typeof evidenceDigest !== 'string' ||
      typeof recordedAt !== 'number' ||
      typeof subjectId !== 'string' ||
      typeof domainId !== 'string' ||
      (conclusion !== 'succeeded' && conclusion !== 'failed' && conclusion !== 'unknown') ||
      typeof rawReceipt !== 'string'
    ) {
      verificationReceiptConflict()
    }
    const parsed = parseVerificationPrivateReceipt(rawReceipt as string)
    if (!parsed.ok) verificationReceiptConflict()
    const receipt = parsed.receipt
    const actual = receipt.matchedOperation ? receipt.inputConclusion : 'unknown'
    if (actual !== conclusion) verificationReceiptConflict()
    const digest = verificationReceiptRequestDigest({
      scope: { subjectId: subjectId as string, domainId: domainId as string },
      runId: runId as string,
      operationId: operationId as string,
      dispatchId: dispatchId as string,
      attemptId: attemptId as string,
      verificationRevision: verificationRevision as string,
      evidenceDigest: evidenceDigest as string,
      conclusion: receipt.inputConclusion,
      matchedOperation: receipt.matchedOperation,
      commandId: receipt.receipt.commandId,
    })
    if (digest !== receipt.receipt.requestDigest) verificationReceiptConflict()
    if (!(typeof row.run_checkpoint_revision === 'number') || receipt.checkpointRevision > row.run_checkpoint_revision) {
      verificationReceiptConflict()
    }
    const eventKey = `${runId as string}:${receipt.eventSequence}`
    if (auditIds.has(receipt.auditId) || receiptIds.has(receipt.receipt.id) || eventKeys.has(eventKey)) {
      verificationReceiptConflict()
    }
    auditIds.add(receipt.auditId)
    receiptIds.add(receipt.receipt.id)
    eventKeys.add(eventKey)
    const auditRow = db.prepare('SELECT * FROM runtime_audit_log WHERE id = ?').get(receipt.auditId) as Record<string, unknown> | undefined
    if (auditRow === undefined) verificationReceiptConflict()
    if (
      auditRow.run_id !== runId ||
      auditRow.operation_id !== operationId ||
      Number(auditRow.input_version) !== Number(row.input_revision) ||
      auditRow.actor_id !== subjectId ||
      Date.parse(String(auditRow.at)) !== recordedAt ||
      auditRow.details_json !== null
    ) {
      verificationReceiptConflict()
    }
    let output: unknown
    try {
      output = typeof auditRow.output_json === 'string' ? (JSON.parse(auditRow.output_json) as unknown) : undefined
    } catch {
      output = undefined
    }
    if (typeof output !== 'object' || output === null || Array.isArray(output)) verificationReceiptConflict()
    const outputRecord = output as Record<string, unknown>
    if (typeof outputRecord.text !== 'string' || typeof outputRecord.isError !== 'boolean' || typeof outputRecord.truncated !== 'boolean') {
      verificationReceiptConflict()
    }
    if (
      outputRecord.text !== expectedVerificationResultText(conclusion) ||
      outputRecord.isError !== (conclusion !== 'succeeded') ||
      outputRecord.truncated !== false
    ) {
      verificationReceiptConflict()
    }
    const eventRow = db.prepare('SELECT seq, at, type, payload FROM runtime_events WHERE run_id = ? AND seq = ?').get(runId, receipt.eventSequence) as
      Record<string, unknown> | undefined
    if (eventRow === undefined) verificationReceiptConflict()
    if (eventRow.type !== 'operation.updated' || Date.parse(String(eventRow.at)) !== recordedAt) verificationReceiptConflict()
    let payload: unknown
    try {
      payload = typeof eventRow.payload === 'string' ? (JSON.parse(eventRow.payload) as unknown) : undefined
    } catch {
      payload = undefined
    }
    const payloadRecord = typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined
    const operationRecord =
      payloadRecord !== undefined && typeof payloadRecord.operation === 'object' && payloadRecord.operation !== null && !Array.isArray(payloadRecord.operation)
        ? (payloadRecord.operation as Record<string, unknown>)
        : undefined
    const outcomeRecord =
      operationRecord !== undefined &&
      typeof operationRecord.outcome === 'object' &&
      operationRecord.outcome !== null &&
      !Array.isArray(operationRecord.outcome)
        ? (operationRecord.outcome as Record<string, unknown>)
        : undefined
    if (operationRecord === undefined || operationRecord.id !== operationId) verificationReceiptConflict()
    if (outcomeRecord === undefined || outcomeRecord.kind !== conclusion) verificationReceiptConflict()
    if (outcomeRecord.auditId !== undefined && outcomeRecord.auditId !== receipt.auditId) verificationReceiptConflict()
  }
}

const LIFECYCLE_EVIDENCE_RULE_CHECKS = `WITH
  calls AS (
    SELECT c.run_id, c.operation_id, c.capability_ref, c.capability_revision,
           c.binding_revision, o.input_version, o.args_digest
      FROM runtime_lifecycle_calls c
      JOIN runtime_operations o ON o.id = c.operation_id AND o.run_id = c.run_id
  ),
  input_edges AS (
    SELECT s.run_id, s.operation_id, s.input_version AS previous_revision,
           s.input_version + 1 AS next_revision
      FROM runtime_input_submissions s
      JOIN calls c ON c.run_id = s.run_id AND c.operation_id = s.operation_id
      JOIN runtime_waits w ON w.id = s.wait_id
       AND w.run_id = s.run_id AND w.operation_id = s.operation_id
       AND w.input_version = s.input_version AND w.kind = 'input'
       AND w.status = 'submitted'
     WHERE s.input_version < c.input_version
  )
SELECT 'lifecycle current evidence rule mismatch' AS issue
 WHERE EXISTS (
   SELECT 1 FROM calls c
   LEFT JOIN runtime_lifecycle_evidence_rules r
     ON r.run_id = c.run_id AND r.operation_id = c.operation_id
    AND r.input_revision = c.input_version
   WHERE r.run_id IS NULL OR r.input_digest IS NOT c.args_digest
 )
UNION ALL
SELECT 'lifecycle historical evidence rule mismatch'
 WHERE EXISTS (
   SELECT 1 FROM runtime_lifecycle_evidence_rules r
   JOIN calls c ON c.run_id = r.run_id AND c.operation_id = r.operation_id
   WHERE r.capability_ref IS NOT c.capability_ref
      OR r.capability_revision IS NOT c.capability_revision
      OR r.binding_revision IS NOT c.binding_revision
      OR r.input_revision > c.input_version
      OR (r.input_revision > 1 AND (
        SELECT COUNT(*) FROM input_edges e
         WHERE e.run_id = r.run_id AND e.operation_id = r.operation_id
           AND e.next_revision = r.input_revision
      ) <> 1)
 )
UNION ALL
SELECT 'lifecycle evidence rule revision chain mismatch'
 WHERE EXISTS (
   SELECT 1 FROM calls c
   WHERE NOT EXISTS (
     SELECT 1 FROM runtime_lifecycle_evidence_rules first_rule
      WHERE first_rule.run_id = c.run_id AND first_rule.operation_id = c.operation_id
        AND first_rule.input_revision = 1
   ) OR c.input_version <> (
     SELECT COUNT(*) FROM runtime_lifecycle_evidence_rules r
      WHERE r.run_id = c.run_id AND r.operation_id = c.operation_id
   ) OR c.input_version - 1 <> (
     SELECT COUNT(*) FROM runtime_input_submissions s
      WHERE s.run_id = c.run_id AND s.operation_id = c.operation_id
   )
 )
 OR EXISTS (
   SELECT 1 FROM input_edges e
   LEFT JOIN runtime_lifecycle_evidence_rules before_rule
     ON before_rule.run_id = e.run_id AND before_rule.operation_id = e.operation_id
    AND before_rule.input_revision = e.previous_revision
   LEFT JOIN runtime_lifecycle_evidence_rules after_rule
     ON after_rule.run_id = e.run_id AND after_rule.operation_id = e.operation_id
    AND after_rule.input_revision = e.next_revision
   WHERE before_rule.run_id IS NULL OR after_rule.run_id IS NULL
      OR before_rule.rule_kind IS NOT after_rule.rule_kind
      OR before_rule.read_capability_ref IS NOT after_rule.read_capability_ref
 )
UNION ALL
SELECT 'lifecycle approval evidence rule mismatch'
 WHERE EXISTS (
   SELECT 1 FROM runtime_lifecycle_approvals ap
   LEFT JOIN runtime_lifecycle_evidence_rules r
     ON r.run_id = ap.run_id AND r.operation_id = ap.operation_id
    AND r.input_revision = ap.input_revision
   WHERE r.run_id IS NULL OR ap.input_digest IS NOT r.input_digest
      OR ap.capability_revision IS NOT r.capability_revision
      OR ap.binding_revision IS NOT r.binding_revision
 )
UNION ALL
SELECT 'lifecycle dispatch evidence rule mismatch'
 WHERE EXISTS (
   SELECT 1 FROM runtime_lifecycle_dispatches d
   JOIN runtime_lifecycle_approvals ap ON ap.wait_id = d.approval_wait_id
   JOIN runtime_lifecycle_calls c ON c.run_id = d.run_id AND c.operation_id = d.operation_id
   LEFT JOIN runtime_lifecycle_evidence_rules r
     ON r.run_id = d.run_id AND r.operation_id = d.operation_id
    AND r.input_revision = d.input_revision
   WHERE r.run_id IS NULL OR d.request_digest IS NOT r.input_digest
      OR d.capability_revision IS NOT r.capability_revision
      OR d.binding_revision IS NOT r.binding_revision
      OR c.verification_revision IS NOT d.verification_revision
      OR (r.rule_kind = 'operation-result' AND (
            d.max_attempts <> 0 OR d.read_capability_ref IS NOT NULL
            OR d.verification_revision IS NOT NULL OR d.bound_read_target IS NOT NULL
            OR d.verification_deadline IS NOT NULL
      ))
      OR (r.rule_kind = 'bound-read' AND (
            d.max_attempts <= 0 OR d.read_capability_ref IS NOT r.read_capability_ref
            OR d.verification_revision IS NOT r.binding_revision
            OR d.bound_read_target IS NOT ap.target
            OR d.verification_deadline IS NULL OR d.verification_deadline < d.consumed_at
      ))
 );`

function assertLifecycleEvidenceRules(db: DatabaseSync): void {
  const rows = db.prepare(LIFECYCLE_EVIDENCE_RULE_CHECKS).all() as unknown as Array<{ issue?: unknown }>
  if (rows.length > 0) {
    const first = rows[0]
    schemaConflict(typeof first?.issue === 'string' ? first.issue : 'lifecycle evidence rule mismatch')
  }
}

function parseBatchEventPayload(raw: unknown): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : undefined
  } catch {
    parsed = undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    schemaConflict('lifecycle batch event payload mismatch')
  }
  return parsed as Record<string, unknown>
}

function assertLifecycleTurnBatches(db: DatabaseSync): void {
  const batchRows = db
    .prepare(
      `SELECT b.run_id AS run_id, b.batch_id AS batch_id, b.ordinal AS batch_ordinal,
              b.assistant_entry_id AS assistant_entry_id, b.assistant_text AS assistant_text,
              b.call_count AS call_count, b.planned_assistant_json AS planned_assistant_json,
              a.conversation_id AS admission_conversation_id, a.subject_id AS admission_subject_id,
              a.domain_id AS admission_domain_id,
              r.actor_id AS run_actor_id, r.conversation_id AS run_conversation_id,
              r.checkpoint_revision AS run_checkpoint_revision, r.last_event_seq AS run_last_event_seq
       FROM runtime_lifecycle_batches b
       LEFT JOIN runtime_governance_run_admissions a ON a.run_id = b.run_id
       LEFT JOIN runtime_runs r ON r.id = b.run_id
       ORDER BY b.run_id ASC, b.ordinal ASC, b.batch_id ASC`
    )
    .all() as unknown as Array<Record<string, unknown>>
  for (const batchRow of batchRows) {
    const runId = batchRow.run_id
    const batchId = batchRow.batch_id
    const assistantEntryId = batchRow.assistant_entry_id
    const assistantText = batchRow.assistant_text
    const callCount = batchRow.call_count
    const admissionConversationId = batchRow.admission_conversation_id
    const runActorId = batchRow.run_actor_id
    const runCheckpointRevision = batchRow.run_checkpoint_revision
    const runLastEventSeq = batchRow.run_last_event_seq
    if (
      typeof runId !== 'string' ||
      typeof batchId !== 'string' ||
      typeof assistantEntryId !== 'string' ||
      typeof assistantText !== 'string' ||
      typeof callCount !== 'number' ||
      typeof admissionConversationId !== 'string' ||
      typeof runActorId !== 'string' ||
      typeof runCheckpointRevision !== 'number' ||
      typeof runLastEventSeq !== 'number' ||
      batchRow.admission_subject_id !== runActorId ||
      batchRow.run_conversation_id !== null
    ) {
      schemaConflict('lifecycle batch ownership mismatch')
    }
    const parsedSnapshot = parsePlannedAssistantSnapshot(batchRow.planned_assistant_json, callCount)
    if (!parsedSnapshot.ok) schemaConflict('lifecycle batch planned assistant mismatch')
    const snapshot = parsedSnapshot.snapshot
    const callRows = db
      .prepare(
        `SELECT c.ordinal AS ordinal, c.tool_call_id AS tool_call_id, c.operation_id AS operation_id,
                o.id AS operation_row_id, o.run_id AS operation_run_id, o.actor_id AS operation_actor_id,
                o.tool_call_id AS operation_tool_call_id, o.tool_name AS tool_name, o.tool_kind AS tool_kind
         FROM runtime_lifecycle_calls c
         LEFT JOIN runtime_operations o ON o.id = c.operation_id
         WHERE c.run_id = ? AND c.batch_id = ?
         ORDER BY c.ordinal ASC`
      )
      .all(runId, batchId) as unknown as Array<Record<string, unknown>>
    if (callRows.length !== snapshot.calls.length) schemaConflict('lifecycle batch call identity mismatch')
    for (let index = 0; index < snapshot.calls.length; index += 1) {
      const plannedCall = snapshot.calls[index]!
      const call = callRows[index]!
      if (
        call.ordinal !== index + 1 ||
        call.tool_call_id !== plannedCall.toolCallId ||
        call.operation_id !== plannedCall.operationId ||
        call.operation_row_id === null ||
        call.operation_run_id !== runId ||
        call.operation_actor_id !== runActorId ||
        call.operation_tool_call_id !== plannedCall.toolCallId ||
        call.tool_name !== plannedCall.toolName ||
        call.tool_kind !== plannedCall.toolKind
      ) {
        schemaConflict('lifecycle batch call identity mismatch')
      }
    }
    const receiptRows = db
      .prepare(
        `SELECT command_id, receipt_id, target_id, result_json, committed_at
         FROM runtime_lifecycle_receipts
         WHERE run_id = ? AND kind = 'turn.commit' AND target_id = ?
         LIMIT 2`
      )
      .all(runId, batchId) as unknown as Array<Record<string, unknown>>
    if (receiptRows.length > 1) schemaConflict('lifecycle batch receipt mismatch')
    const operationIds = snapshot.calls.map((call) => call.operationId)
    const operationPlaceholders = operationIds.map(() => '?').join(', ')
    if (receiptRows.length === 0) {
      const assistantExisting = db.prepare('SELECT 1 FROM runtime_session_entries WHERE id = ?').get(assistantEntryId)
      if (assistantExisting !== undefined) schemaConflict('lifecycle batch uncommitted public reference')
      const resultEntries = db
        .prepare(`SELECT id FROM runtime_session_entries WHERE tool_operation_id IN (${operationPlaceholders})`)
        .all(...operationIds) as unknown as Array<Record<string, unknown>>
      if (resultEntries.length > 0) schemaConflict('lifecycle batch uncommitted public reference')
      const events = db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq ASC').all(runId) as unknown as Array<
        Record<string, unknown>
      >
      for (const event of events) {
        const payload = parseBatchEventPayload(event.payload)
        if (payload.entryId === assistantEntryId || payload.messageId === assistantEntryId) {
          schemaConflict('lifecycle batch uncommitted public reference')
        }
        if (event.type === 'entry.appended') {
          if (typeof payload.entryId !== 'string' || payload.entryId.length === 0) {
            schemaConflict('lifecycle batch uncommitted public reference')
          }
          const referenced = db.prepare('SELECT run_id, kind, seq FROM runtime_session_entries WHERE id = ?').get(payload.entryId) as unknown as
            Record<string, unknown> | undefined
          if (referenced === undefined || referenced.run_id !== runId || referenced.kind !== payload.kind || referenced.seq !== payload.seq) {
            schemaConflict('lifecycle batch uncommitted public reference')
          }
        }
      }
      continue
    }
    const receipt = receiptRows[0]!
    let receiptResult: unknown
    try {
      receiptResult = typeof receipt.result_json === 'string' ? (JSON.parse(receipt.result_json) as unknown) : undefined
    } catch {
      receiptResult = undefined
    }
    if (typeof receiptResult !== 'object' || receiptResult === null || Array.isArray(receiptResult)) {
      schemaConflict('lifecycle batch receipt mismatch')
    }
    const receiptRecord = receiptResult as Record<string, unknown>
    if (receiptRecord.batchId !== batchId) schemaConflict('lifecycle batch receipt mismatch')
    const completion = receiptRecord.completion
    if (completion !== 'tool-turn' && completion !== 'final' && completion !== 'failed' && completion !== 'waiting') {
      schemaConflict('lifecycle batch receipt mismatch')
    }
    const progress = receiptRecord.progress
    if (
      typeof progress !== 'object' ||
      progress === null ||
      Array.isArray(progress) ||
      !Number.isSafeInteger((progress as Record<string, unknown>).checkpointRevision) ||
      !Number.isSafeInteger((progress as Record<string, unknown>).eventSequence)
    ) {
      schemaConflict('lifecycle batch receipt progress mismatch')
    }
    const progressRecord = progress as Record<string, unknown>
    const progressCheckpoint = progressRecord.checkpointRevision as number
    const progressEventSequence = progressRecord.eventSequence as number
    if (progressCheckpoint < 1 || progressCheckpoint > runCheckpointRevision || progressEventSequence < 1 || progressEventSequence > runLastEventSeq) {
      schemaConflict('lifecycle batch receipt progress mismatch')
    }
    const assistantEntry = db
      .prepare(
        `SELECT id, run_id, conversation_id, actor_id, seq, kind, created_at, assistant_text, assistant_tool_calls
         FROM runtime_session_entries WHERE id = ?`
      )
      .get(assistantEntryId) as unknown as Record<string, unknown> | undefined
    if (assistantEntry === undefined) schemaConflict('lifecycle batch assistant entry mismatch')
    const assistantSeq = assistantEntry.seq
    if (
      typeof assistantSeq !== 'number' ||
      !Number.isSafeInteger(assistantSeq) ||
      assistantSeq < 1 ||
      assistantEntry.run_id !== runId ||
      assistantEntry.conversation_id !== admissionConversationId ||
      assistantEntry.actor_id !== runActorId ||
      assistantEntry.kind !== 'assistant_message' ||
      assistantEntry.created_at !== isoAt(snapshot.createdAt) ||
      assistantEntry.assistant_text !== assistantText ||
      typeof assistantEntry.assistant_tool_calls !== 'string'
    ) {
      schemaConflict('lifecycle batch assistant entry mismatch')
    }
    const expectedAssistantCalls = snapshot.calls.map((call) => ({
      operationId: call.operationId,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      toolKind: call.toolKind,
      arguments: call.arguments,
    }))
    let parsedAssistantCalls: unknown
    try {
      parsedAssistantCalls = JSON.parse(assistantEntry.assistant_tool_calls as string) as unknown
    } catch {
      parsedAssistantCalls = undefined
    }
    if (!Array.isArray(parsedAssistantCalls) || JSON.stringify(parsedAssistantCalls) !== JSON.stringify(expectedAssistantCalls)) {
      schemaConflict('lifecycle batch assistant entry mismatch')
    }
    const resultRows = db
      .prepare(
        `SELECT c.ordinal AS ordinal, e.id AS id, e.run_id AS run_id, e.conversation_id AS conversation_id,
                e.actor_id AS actor_id, e.seq AS seq, e.kind AS kind, e.created_at AS created_at,
                e.tool_operation_id AS tool_operation_id, e.tool_status AS tool_status
         FROM runtime_lifecycle_calls c
         LEFT JOIN runtime_session_entries e ON e.tool_operation_id = c.operation_id
         WHERE c.run_id = ? AND c.batch_id = ?
         ORDER BY c.ordinal ASC, e.seq ASC`
      )
      .all(runId, batchId) as unknown as Array<Record<string, unknown>>
    const resultRowsByOrdinal = new Map<number, Array<Record<string, unknown>>>()
    for (const resultRow of resultRows) {
      const ordinal = resultRow.ordinal
      if (typeof ordinal !== 'number') schemaConflict('lifecycle batch result entry mismatch')
      const bucket = resultRowsByOrdinal.get(ordinal) ?? []
      bucket.push(resultRow)
      resultRowsByOrdinal.set(ordinal, bucket)
    }
    const resultEntryIds: string[] = []
    let previousResultSeq = assistantSeq
    for (let ordinal = 1; ordinal <= snapshot.calls.length; ordinal += 1) {
      const rows = resultRowsByOrdinal.get(ordinal) ?? []
      if (rows.length !== 1) schemaConflict('lifecycle batch result entry mismatch')
      const resultRow = rows[0]!
      const resultSeq = resultRow.seq
      if (
        typeof resultRow.id !== 'string' ||
        resultRow.id.length === 0 ||
        resultRow.run_id !== runId ||
        resultRow.conversation_id !== admissionConversationId ||
        resultRow.actor_id !== runActorId ||
        resultRow.kind !== 'tool_result' ||
        resultRow.tool_operation_id !== snapshot.calls[ordinal - 1]!.operationId ||
        typeof resultSeq !== 'number' ||
        !Number.isSafeInteger(resultSeq) ||
        resultSeq <= previousResultSeq
      ) {
        schemaConflict('lifecycle batch result entry mismatch')
      }
      previousResultSeq = resultSeq as number
      resultEntryIds.push(resultRow.id)
    }
    const events = db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq ASC').all(runId) as unknown as Array<
      Record<string, unknown>
    >
    const publicEntryIds = new Set<string>([assistantEntryId, ...resultEntryIds])
    const entryAppended = new Map<string, Array<{ readonly seq: number; readonly payload: Record<string, unknown> }>>()
    const messageCompleted: Array<{ readonly seq: number; readonly payload: Record<string, unknown> }> = []
    let tailEvent: { readonly seq: number; readonly type: string; readonly payload: Record<string, unknown> } | undefined
    for (const event of events) {
      const payload = parseBatchEventPayload(event.payload)
      const eventSeq = event.seq
      const eventType = event.type
      if (typeof eventSeq !== 'number' || typeof eventType !== 'string') schemaConflict('lifecycle batch event pairing mismatch')
      if (eventSeq === progressEventSequence) tailEvent = { seq: eventSeq, type: eventType, payload }
      const entryId = typeof payload.entryId === 'string' ? payload.entryId : undefined
      const messageId = typeof payload.messageId === 'string' ? payload.messageId : undefined
      if (eventType === 'entry.appended') {
        if (entryId !== undefined && publicEntryIds.has(entryId)) {
          const list = entryAppended.get(entryId) ?? []
          list.push({ seq: eventSeq, payload })
          entryAppended.set(entryId, list)
        }
      } else if (eventType === 'message.completed') {
        if ((entryId !== undefined && publicEntryIds.has(entryId)) || messageId === assistantEntryId) {
          messageCompleted.push({ seq: eventSeq, payload })
        }
      } else if ((entryId !== undefined && publicEntryIds.has(entryId)) || messageId === assistantEntryId) {
        schemaConflict('lifecycle batch event pairing mismatch')
      }
    }
    if (tailEvent === undefined || tailEvent.type !== 'run.status') schemaConflict('lifecycle batch tail status mismatch')
    const expectedStatus = completion === 'waiting' ? 'waiting' : 'running'
    if (tailEvent.payload.status !== expectedStatus) schemaConflict('lifecycle batch tail status mismatch')
    const assistantEvents = entryAppended.get(assistantEntryId) ?? []
    if (assistantEvents.length !== 1) schemaConflict('lifecycle batch event pairing mismatch')
    const assistantEvent = assistantEvents[0]!
    if (assistantEvent.payload.kind !== 'assistant_message' || assistantEvent.payload.seq !== assistantSeq || assistantEvent.seq > progressEventSequence) {
      schemaConflict('lifecycle batch event pairing mismatch')
    }
    let previousEventSeq = assistantEvent.seq
    for (let index = 0; index < resultEntryIds.length; index += 1) {
      const resultEntryId = resultEntryIds[index]!
      const resultEvents = entryAppended.get(resultEntryId) ?? []
      if (resultEvents.length !== 1) schemaConflict('lifecycle batch event pairing mismatch')
      const resultEvent = resultEvents[0]!
      const resultSeq = resultRowsByOrdinal.get(index + 1)![0]!.seq as number
      if (
        resultEvent.payload.kind !== 'tool_result' ||
        resultEvent.payload.seq !== resultSeq ||
        resultEvent.seq <= previousEventSeq ||
        resultEvent.seq > progressEventSequence
      ) {
        schemaConflict('lifecycle batch event pairing mismatch')
      }
      previousEventSeq = resultEvent.seq
    }
    if (messageCompleted.length !== 1) schemaConflict('lifecycle batch event pairing mismatch')
    const messageEvent = messageCompleted[0]!
    const expectedMessageCalls = snapshot.calls.map((call) => ({ operationId: call.operationId, toolCallId: call.toolCallId }))
    if (
      messageEvent.payload.entryId !== assistantEntryId ||
      messageEvent.payload.messageId !== assistantEntryId ||
      messageEvent.payload.text !== assistantText ||
      !Array.isArray(messageEvent.payload.toolCalls) ||
      JSON.stringify(messageEvent.payload.toolCalls) !== JSON.stringify(expectedMessageCalls) ||
      messageEvent.seq <= previousEventSeq ||
      messageEvent.seq >= progressEventSequence
    ) {
      schemaConflict('lifecycle batch event pairing mismatch')
    }
  }
}

function assertLifecycleConsistency(db: DatabaseSync): void {
  const check = db.prepare('PRAGMA foreign_key_check').all() as unknown as Array<Record<string, unknown>>
  if (check.length > 0) schemaConflict('lifecycle foreign_key_check is not empty')
  const meta = db
    .prepare('SELECT id, schema_version, typeof(id) AS id_type, typeof(schema_version) AS version_type FROM runtime_governance_meta')
    .all() as unknown as Array<{ id: unknown; schema_version: unknown; id_type: string; version_type: string }>
  if (meta.length !== 1 || meta[0]!.id !== 1 || meta[0]!.schema_version !== 2 || meta[0]!.id_type !== 'integer' || meta[0]!.version_type !== 'integer') {
    schemaConflict('lifecycle meta marker must be exactly (1,2) integers')
  }
  const count = (sql: string, message: string): void => {
    const row = db.prepare(sql).get() as unknown as { count: number } | undefined
    if (Number(row?.count ?? 0) > 0) schemaConflict(message)
  }
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_runs l
     LEFT JOIN runtime_runs r ON r.id = l.run_id
     LEFT JOIN runtime_governance_run_admissions a ON a.run_id = l.run_id
     LEFT JOIN runtime_conversations c ON c.id = a.conversation_id
     WHERE r.id IS NULL OR a.run_id IS NULL OR r.actor_id != a.subject_id
        OR c.id IS NULL OR c.actor_id != a.subject_id OR c.origin != 'product'
        OR r.conversation_id IS NOT NULL`,
    'lifecycle run admission or actor mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_governance_run_admissions a
     LEFT JOIN runtime_lifecycle_runs l ON l.run_id = a.run_id
     WHERE l.run_id IS NULL`,
    'each governance admission needs one lifecycle run'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_batches b
     WHERE (SELECT COUNT(*) FROM runtime_lifecycle_calls c WHERE c.run_id = b.run_id AND c.batch_id = b.batch_id) != b.call_count
        OR COALESCE((SELECT MIN(c.ordinal) FROM runtime_lifecycle_calls c WHERE c.run_id = b.run_id AND c.batch_id = b.batch_id), 0) != 1
        OR COALESCE((SELECT MAX(c.ordinal) FROM runtime_lifecycle_calls c WHERE c.run_id = b.run_id AND c.batch_id = b.batch_id), 0) != b.call_count`,
    'lifecycle batch call ordinal mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_calls c
     JOIN runtime_lifecycle_runs l ON l.run_id = c.run_id
     JOIN runtime_governance_run_admissions a ON a.run_id = c.run_id
     LEFT JOIN runtime_operations o ON o.id = c.operation_id
     LEFT JOIN runtime_audit_log au ON au.id = c.result_ref AND au.run_id = c.run_id AND au.operation_id = c.operation_id
     WHERE o.id IS NULL OR o.run_id != c.run_id OR o.actor_id != a.subject_id
        OR o.tool_call_id IS NULL OR o.tool_call_id != c.tool_call_id
        OR (c.result_ref IS NOT NULL AND au.id IS NULL)`,
    'lifecycle call operation/audit mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals ap
     JOIN runtime_waits w ON w.id = ap.wait_id
     JOIN runtime_operations o ON o.id = w.operation_id
     JOIN runtime_lifecycle_calls c ON c.operation_id = ap.operation_id AND c.run_id = ap.run_id
     JOIN runtime_governance_run_admissions a ON a.run_id = ap.run_id
     WHERE w.run_id != ap.run_id OR w.kind != 'approval' OR w.operation_id != ap.operation_id
        OR w.input_version != ap.input_revision OR w.actor_id != a.subject_id
        OR o.run_id != ap.run_id OR o.actor_id != a.subject_id
        OR o.input_version < ap.input_revision
        OR c.capability_revision != ap.capability_revision
        OR c.binding_revision != ap.binding_revision
        OR w.status NOT IN ('open','approved','rejected','expired','cancelled')`,
    'lifecycle approval binding mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_authorization_rounds r
     LEFT JOIN runtime_lifecycle_receipts rec
       ON rec.run_id = r.run_id AND rec.kind = 'authorization.resume' AND rec.receipt_id = r.accepted_receipt_id
     WHERE (r.accepted_revision IS NOT NULL AND rec.receipt_id IS NULL)
        OR (r.status = 'resumed' AND (r.accepted_revision IS NULL OR r.revision != r.accepted_revision))
        OR (r.status = 'claimed' AND (r.claimed_epoch IS NULL OR r.accepted_revision IS NULL OR r.revision != r.accepted_revision))
        OR (r.status = 'open' AND r.accepted_revision IS NOT NULL)
        OR (r.context_ref IS NOT NULL AND (r.context_valid_until IS NULL OR r.context_valid_until < 1))`,
    'lifecycle authorization round consistency'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts rec
     LEFT JOIN runtime_lifecycle_runs l ON l.run_id = rec.run_id
     WHERE l.run_id IS NULL
        OR (rec.kind IN ('wait.input','wait.decision') AND NOT EXISTS (
          SELECT 1 FROM runtime_waits w WHERE w.id = rec.target_id AND w.run_id = rec.run_id
        ))
        OR (rec.kind IN ('run.cancel','run.finalize') AND rec.target_id != rec.run_id)
        OR (rec.kind = 'authorization.resume' AND NOT EXISTS (
          SELECT 1 FROM runtime_lifecycle_authorization_rounds r WHERE r.run_id = rec.run_id AND r.round_id = rec.target_id
        ))
        OR (rec.kind = 'turn.commit' AND NOT EXISTS (
          SELECT 1 FROM runtime_lifecycle_batches b WHERE b.run_id = rec.run_id AND b.batch_id = rec.target_id
        ))`,
    'lifecycle receipt target mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches d
     JOIN runtime_lifecycle_approvals ap ON ap.wait_id = d.approval_wait_id
     JOIN runtime_lifecycle_calls c ON c.run_id = d.run_id AND c.operation_id = d.operation_id
     JOIN runtime_operations o ON o.id = d.operation_id
     JOIN runtime_governance_run_admissions a ON a.run_id = d.run_id
     WHERE ap.run_id != d.run_id OR ap.operation_id != d.operation_id
        OR ap.input_revision != d.input_revision
        OR ap.capability_revision != d.capability_revision OR ap.binding_revision != d.binding_revision
        OR c.capability_revision != d.capability_revision OR c.binding_revision != d.binding_revision
        OR o.input_version != d.input_revision OR o.run_id != d.run_id OR o.actor_id != a.subject_id
        OR d.consumed_at >= d.permission_valid_until`,
    'lifecycle dispatch binding mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications v
     JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id
     WHERE v.attempt_number > d.max_attempts
        OR v.claimed_at >= d.verification_deadline
        OR v.claimed_at >= v.permission_valid_until`,
    'lifecycle verification mismatch'
  )
  assertLifecycleVerificationReceipts(db)
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals t
     JOIN runtime_lifecycle_runs l ON l.run_id = t.run_id
     JOIN runtime_runs r ON r.id = t.run_id
     JOIN runtime_governance_run_admissions a ON a.run_id = t.run_id
     LEFT JOIN runtime_events e ON e.run_id = t.run_id AND e.seq = t.event_seq
     LEFT JOIN runtime_session_entries ans ON ans.id = t.answer_entry_id AND ans.run_id = t.run_id
     WHERE e.seq IS NULL OR e.type != 'run.finished'
        OR (t.outcome = 'completed' AND r.status != 'completed')
        OR (t.outcome = 'failed' AND r.status != 'failed')
        OR (t.outcome = 'cancelled' AND r.status != 'cancelled')
        OR r.checkpoint_revision != t.checkpoint_revision
        OR (r.answer IS NOT NULL AND (ans.id IS NULL OR ans.kind != 'assistant_message' OR ans.assistant_text != r.answer))
        OR (t.answer_entry_id IS NOT NULL AND (ans.id IS NULL OR ans.kind != 'assistant_message' OR r.answer != ans.assistant_text))
        OR l.owner_instance IS NOT NULL`,
    'lifecycle terminal mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit au
     JOIN runtime_governance_run_admissions a ON a.run_id = au.run_id
     LEFT JOIN runtime_lifecycle_authorization_rounds r ON r.run_id = au.run_id AND r.round_id = au.round_id
     WHERE au.reason NOT IN ('authority-unavailable','context-lost','expired','revoked','resumed','determinate-result','user-cancelled','completed','failed')
        OR (au.source = 'system' AND au.actor_ref != 'control')
        OR (au.source = 'subject' AND au.actor_ref != a.subject_id)
        OR (au.round_id IS NOT NULL AND r.round_id IS NULL)`,
    'lifecycle run audit mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_waits w
     JOIN runtime_operations o ON o.id = w.operation_id
     JOIN runtime_lifecycle_runs l ON l.run_id = w.run_id
     JOIN runtime_governance_run_admissions a ON a.run_id = w.run_id
     WHERE w.status = 'open'
       AND (w.input_version != o.input_version OR w.actor_id != a.subject_id
         OR o.run_id != w.run_id OR o.actor_id != w.actor_id)`,
    'lifecycle open wait revision mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_runs r
     JOIN runtime_governance_run_admissions a ON a.run_id = r.id
     JOIN runtime_lifecycle_runs l ON l.run_id = r.id
     WHERE r.status IN ('completed','failed','cancelled')
       AND NOT EXISTS (SELECT 1 FROM runtime_lifecycle_terminals t WHERE t.run_id = r.id)`,
    'terminal run has no lifecycle terminal fact'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit au
     WHERE au.kind = 'run.finalized' AND au.reason = 'revoked'
       AND (au.round_id IS NOT NULL OR au.round_revision IS NOT NULL OR au.source != 'system' OR au.actor_ref != 'control'
         OR (SELECT COUNT(*) FROM runtime_lifecycle_run_audit au2 WHERE au2.run_id = au.run_id AND au2.kind = 'run.finalized') != 1
         OR NOT EXISTS (
           SELECT 1 FROM runtime_lifecycle_receipts rec
           WHERE rec.run_id = au.run_id AND rec.kind = 'run.finalize'
             AND json_type(rec.result_json, '$.revocationAuditId') = 'text'
             AND json_extract(rec.result_json, '$.revocationAuditId') = au.audit_id
         )
         OR NOT EXISTS (
           SELECT 1 FROM runtime_lifecycle_terminals t WHERE t.run_id = au.run_id AND t.outcome = 'failed'
         ))`,
    'lifecycle revoked finalization audit mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts rec
     WHERE rec.kind = 'run.finalize' AND json_type(rec.result_json, '$.revocationAuditId') IS NOT NULL
       AND (
         json_extract(rec.result_json, '$.outcome') != 'failed'
         OR json_extract(rec.result_json, '$.answerEntryId') IS NOT NULL
         OR json_type(rec.result_json, '$.authorization') != 'object'
         OR json_extract(rec.result_json, '$.authorization.round') IS NOT NULL
         OR json_type(rec.result_json, '$.authorization.causeAuditId') IS NOT NULL
         OR NOT EXISTS (
           SELECT 1 FROM runtime_lifecycle_run_audit au
           WHERE au.audit_id = json_extract(rec.result_json, '$.revocationAuditId')
             AND au.run_id = rec.run_id AND au.kind = 'run.finalized' AND au.reason = 'revoked'
         )
       )`,
    'lifecycle revoked finalization receipt mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts rec
     WHERE rec.kind = 'run.finalize' AND json_type(rec.result_json, '$.authorization') = 'object'
       AND (
         json_extract(rec.result_json, '$.outcome') != 'failed'
         OR json_extract(rec.result_json, '$.answerEntryId') IS NOT NULL
         OR json_extract(rec.result_json, '$.authorization.v') != 1
         OR json_extract(rec.result_json, '$.authorization.trigger') NOT IN ('revoked', 'deadline')
         OR json_type(rec.result_json, '$.authorization.failure') != 'object'
         OR json_extract(rec.result_json, '$.authorization.failure.retryable') != 0
         OR (
           json_extract(rec.result_json, '$.authorization.round') IS NULL
           AND json_type(rec.result_json, '$.revocationAuditId') IS NULL
         )
         OR (
           json_extract(rec.result_json, '$.authorization.round') IS NOT NULL
           AND (
             json_type(rec.result_json, '$.authorization.causeAuditId') IS NULL
             OR json_type(rec.result_json, '$.revocationAuditId') IS NOT NULL
             OR NOT EXISTS (
               SELECT 1 FROM runtime_lifecycle_run_audit au
               WHERE au.audit_id = json_extract(rec.result_json, '$.authorization.causeAuditId')
                 AND au.run_id = rec.run_id
                 AND au.kind IN ('authorization.revoked', 'authorization.deadline-expired')
             )
           )
         )
       )`,
    'lifecycle authorization finalization receipt mismatch'
  )
  count(
    `SELECT COUNT(*) AS count FROM runtime_authorization_blocks b
     LEFT JOIN runtime_lifecycle_authorization_rounds r ON r.run_id = b.run_id AND r.round_id = b.round_id
     LEFT JOIN runtime_events e ON e.run_id = b.run_id AND e.seq = b.opened_event_seq
     WHERE r.round_id IS NULL OR e.seq IS NULL OR e.type != 'run.status'
        OR json_extract(e.payload, '$.authorization.blockId') IS NOT b.block_id
        OR json_extract(e.payload, '$.authorization.requestRevision') IS NOT b.opening_revision
        OR json_extract(e.payload, '$.authorization.state') IS NOT 'required'`,
    'lifecycle authorization block mismatch'
  )
  assertLifecycleTurnBatches(db)
}

/** Production governance-v2 validator. Internal only; never exported by /sqlite. */
export function assertLifecycleGovernanceV2Schema(db: DatabaseSync): void {
  const version = Number((db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version)
  if (version !== 3) throw new PersistenceError('governance_required', `lifecycle governance schema requires user_version 3, got ${version}`)
  assertBaseSchemaForGovernance(db, true, true)
  assertGovernanceV1Objects(db, true)
  assertLifecycleSchemaObjects(db)
  assertLifecycleConsistency(db)
  assertLifecycleEvidenceRules(db)
  try {
    assertSecretInputReceipts(db)
  } catch {
    schemaConflict('lifecycle secret input receipt mismatch')
  }
  assertGovernanceConsistency(db, 2)
}

/** Base validation used by explicit governance enable; internal only. */
export function assertGovernanceBaseSchema(db: DatabaseSync): void {
  assertBaseSchemaForGovernance(db, false)
  const version = Number((db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version)
  if (version !== 1) schemaConflict(`governance enable requires base user_version 1, got ${version}`)
  const check = db.prepare('PRAGMA foreign_key_check').all() as unknown as Array<Record<string, unknown>>
  if (check.length > 0) schemaConflict('base foreign_key_check is not empty')
}

/** Return a stable, value-free diagnostic string for tests and error messages. */
export function inspectGovernanceBase(db: DatabaseSync): string {
  try {
    assertGovernanceBaseSchema(db)
    return 'ok'
  } catch (error) {
    return error instanceof Error ? error.message : 'invalid'
  }
}
