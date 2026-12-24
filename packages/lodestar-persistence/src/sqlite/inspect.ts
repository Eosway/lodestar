import { DatabaseSync } from 'node:sqlite'

import {
  GOVERNANCE_INDEX_DDL,
  GOVERNANCE_INDEXES,
  GOVERNANCE_TABLE_DDL,
  GOVERNANCE_TABLES,
  GOVERNANCE_TRIGGER_DDL,
  GOVERNANCE_TRIGGERS,
} from './governance-schema.js'
import { ensureRuntimeSchemaInternal } from './migrate.js'
import { RUNTIME_INDEXES, RUNTIME_TABLES, RUNTIME_TRIGGERS } from './schema.js'
import { PersistenceError } from './transactions.js'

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
  const marker = governanceObjects.find((object) => object.type === 'table' && lowerName(object.name) === 'runtime_governance_meta')
  if (version === 2) {
    if (marker === undefined) {
      throw new PersistenceError('governance_residue', 'governance physical version has no registered marker', { version })
    }
    throw new PersistenceError('governance_required', 'governance format requires explicit governance entry', { version })
  }
  if (governanceObjects.length > 0) {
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

function assertBaseSchemaForGovernance(db: DatabaseSync, allowGovernance: boolean): void {
  const catalog = buildBaseCatalog()
  const objects = schemaObjects(db)
  const tableObjects = new Map<string, SchemaObject>()
  const indexObjects = new Map<string, SchemaObject>()
  const triggerObjects = new Map<string, SchemaObject>()
  for (const object of objects) {
    const name = lowerName(object.name)
    if (name.startsWith('sqlite_')) {
      if (object.type === 'index' && object.sql === null && catalog.allowedAutoIndexes.has(name)) continue
      schemaConflict(`unexpected sqlite object ${object.type}:${object.name}`)
    }
    if (allowGovernance && name.startsWith('runtime_governance_')) continue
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

function assertGovernanceConsistency(db: DatabaseSync): void {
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
  if (meta.length !== 1 || meta[0]!.id !== 1 || meta[0]!.schema_version !== 1 || meta[0]!.id_type !== 'integer' || meta[0]!.version_type !== 'integer') {
    schemaConflict('governance meta marker must be exactly (1,1) integers')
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

/** Production governance-v1 validator. Internal only; never exported by /sqlite. */
export function assertGovernanceV1Schema(db: DatabaseSync): void {
  const version = Number((db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version)
  if (version !== 2) throw new PersistenceError('governance_required', `governance schema requires user_version 2, got ${version}`)
  assertBaseSchemaForGovernance(db, true)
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
    // Other objects must belong to the sealed base manifest.
    const tableAllowed = object.type === 'table' && (RUNTIME_TABLES as readonly string[]).includes(name)
    const indexAllowed = object.type === 'index' && (RUNTIME_INDEXES as readonly string[]).includes(name)
    const triggerAllowed = object.type === 'trigger' && (RUNTIME_TRIGGERS as readonly string[]).includes(name)
    if (!tableAllowed && !indexAllowed && !triggerAllowed) {
      schemaConflict(`unexpected governance database object ${object.type}:${object.name}`)
    }
  }
  assertGovernanceConsistency(db)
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
