import { lstatSync, mkdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { assertGovernanceBaseSchema, assertGovernanceV1Schema, assertLifecycleGovernanceV2Schema, assertNormalEntryAllowed } from './inspect.js'
import { applyGovernanceSchema, governanceSchemaStatements } from './governance-schema.js'
import { GovernanceSqliteStore, type GovernedSqliteStore, type LifecycleGovernedSqliteStore } from './governance-store.js'
import { applyLifecycleSchemaDdl } from './lifecycle-schema.js'
import { acquireDatabaseLock } from './lock.js'
import { SqliteBackend } from './queries.js'
import type { LifecycleOrdinaryReceiptCodec } from './lifecycle-transactions.js'
import { ensureRuntimeSchemaInternal } from './migrate.js'
import { PersistenceError, type OpenSqliteOptions, type PersistenceOpenOptions } from './transactions.js'

const DEFAULT_BUSY_TIMEOUT_MS = 5000

function ensureParent(path: string): void {
  if (path === ':memory:') return
  mkdirSync(dirname(path), { recursive: true })
}

function closeDbQuietly(db: DatabaseSync): void {
  try {
    db.close()
  } catch {
    // close failure never hides the original startup error
  }
}

/**
 * Wrap an existing DatabaseSync handle. The normal-entry precheck always runs before
 * initialization; schema initialization is skipped only when ensureSchema is false.
 * Failures during precheck/initialization leave the caller's handle ownership intact.
 */
export function createSqliteStore(db: DatabaseSync, options: PersistenceOpenOptions = {}): SqliteBackend {
  assertNormalEntryAllowed(db)
  if (options.ensureSchema !== false) ensureRuntimeSchemaInternal(db)
  return new SqliteBackend(db, () => closeDbQuietly(db), options.onEventsCommitted)
}

/**
 * Open or create a SQLite runtime store. Order: parent dir, single-writer lock,
 * DatabaseSync, busy_timeout, read-only normal-entry precheck, compatible schema init.
 */
export function openSqliteStore(path: string, options: OpenSqliteOptions = {}): SqliteBackend {
  ensureParent(path)
  const lock = options.lock === false || path === ':memory:' ? undefined : acquireDatabaseLock(path)
  let db: DatabaseSync
  try {
    db = new DatabaseSync(path)
  } catch (error) {
    if (lock !== undefined) releaseQuietly(lock)
    throw error
  }
  try {
    const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS))
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    assertNormalEntryAllowed(db)
    if (options.ensureSchema !== false) ensureRuntimeSchemaInternal(db)
  } catch (error) {
    closeDbQuietly(db)
    if (lock !== undefined) releaseQuietly(lock)
    throw error
  }
  return new SqliteBackend(
    db,
    () => {
      closeDbQuietly(db)
      lock?.release()
    },
    options.onEventsCommitted
  )
}

/** Independent schema-forwarding entry; precheck is mandatory before any generic DDL. */
export function ensureRuntimeSchema(db: DatabaseSync): void {
  assertNormalEntryAllowed(db)
  ensureRuntimeSchemaInternal(db)
}

const governedStores = new WeakSet<object>()

interface GovernanceFileIdentity {
  readonly absolute: string
  readonly dev: number
  readonly ino: number
}

function verifyGovernanceFile(absolute: string, expected?: { readonly dev: number; readonly ino: number }): void {
  let info
  try {
    info = lstatSync(absolute)
  } catch {
    throw new PersistenceError('invalid_input', 'governance source file does not exist')
  }
  if (info.isSymbolicLink()) throw new PersistenceError('invalid_input', 'governance path must not be a symbolic link')
  if (!info.isFile()) throw new PersistenceError('invalid_input', 'governance path must be a regular file')
  let stat
  try {
    stat = statSync(absolute)
  } catch {
    throw new PersistenceError('invalid_input', 'governance source file does not exist')
  }
  if (!stat.isFile()) throw new PersistenceError('invalid_input', 'governance path must be a regular file')
  if (expected !== undefined && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
    throw new PersistenceError('invalid_input', 'governance source file changed while acquiring lock')
  }
}

function normalizeGovernancePath(path: string): GovernanceFileIdentity {
  if (typeof path !== 'string' || path.length === 0 || path === ':memory:' || !isAbsolute(path)) {
    throw new PersistenceError('invalid_input', 'governance path must be a non-empty absolute file path')
  }
  const absolute = resolve(path)
  verifyGovernanceFile(absolute)
  const stat = statSync(absolute)
  return { absolute, dev: stat.dev, ino: stat.ino }
}

function releaseQuietly(lock: { release(): void }): void {
  try {
    lock.release()
  } catch {
    // cleanup failure must not mask the original failure
  }
}

function openGovernanceDatabase(absolute: string): DatabaseSync {
  const url = pathToFileURL(absolute)
  url.searchParams.set('mode', 'rw')
  const db = new DatabaseSync(url)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA foreign_keys = ON')
    const readback = db.prepare('PRAGMA foreign_keys').get() as unknown as { foreign_keys?: unknown } | undefined
    if (typeof readback?.foreign_keys !== 'number' || readback.foreign_keys !== 1) {
      throw new PersistenceError('schema_conflict', 'unable to enable foreign_keys on governance connection')
    }
    return db
  } catch (error) {
    closeDbQuietly(db)
    throw error
  }
}

/**
 * Explicitly enable governance v1 on an existing ordinary v1 database.
 * The connection and lock created by this call are always released before
 * returning, on both success and failure.
 */
export function enableGovernance(path: string): void {
  const file = normalizeGovernancePath(path)
  const absolute = file.absolute
  const lock = acquireDatabaseLock(absolute)
  let db: DatabaseSync | undefined
  try {
    verifyGovernanceFile(absolute, file)
    db = openGovernanceDatabase(absolute)
    verifyGovernanceFile(absolute, file)
    assertGovernanceBaseSchema(db)
    const before = db.prepare('PRAGMA user_version').get() as unknown as { user_version?: unknown } | undefined
    if (typeof before?.user_version !== 'number' || before.user_version !== 1) {
      throw new PersistenceError('governance_residue', 'governance enable requires ordinary physical version 1')
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      assertGovernanceBaseSchema(db)
      applyGovernanceSchema(db)
      const check = db.prepare('PRAGMA foreign_key_check').all() as unknown as Array<Record<string, unknown>>
      if (check.length > 0) throw new PersistenceError('schema_conflict', 'governance foreign_key_check is not empty')
      assertGovernanceV1Schema(db)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // preserve original failure
      }
      throw error
    }
  } finally {
    if (db !== undefined) closeDbQuietly(db)
    releaseQuietly(lock)
  }
}

/**
 * Reopen a complete governance v1 database on the matching private assembly.
 * Returns the original brand-recognized instance; close responsibility passes
 * to the caller/assembly after success.
 */
export function openGovernedSqliteStore(path: string): GovernedSqliteStore {
  const file = normalizeGovernancePath(path)
  const absolute = file.absolute
  const lock = acquireDatabaseLock(absolute)
  let db: DatabaseSync | undefined
  try {
    verifyGovernanceFile(absolute, file)
    db = openGovernanceDatabase(absolute)
    verifyGovernanceFile(absolute, file)
    const version = db.prepare('PRAGMA user_version').get() as unknown as { user_version?: unknown } | undefined
    if (typeof version?.user_version !== 'number' || version.user_version !== 2) {
      throw new PersistenceError('governance_required', 'governance store requires physical version 2')
    }
    assertGovernanceV1Schema(db)
    const handle = db
    const store = new GovernanceSqliteStore(handle, () => {
      closeDbQuietly(handle)
      releaseQuietly(lock)
    })
    governedStores.add(store)
    db = undefined
    return store
  } catch (error) {
    if (db !== undefined) closeDbQuietly(db)
    releaseQuietly(lock)
    throw error
  }
}

/** Runtime brand check: only the original store instance returned by openGovernedSqliteStore is recognized, including after close. */
export function isGovernedSqliteStore(value: unknown): value is GovernedSqliteStore {
  return typeof value === 'object' && value !== null && governedStores.has(value as object)
}

/**
 * Explicitly enable lifecycle governance v2 on an existing standard ordinary
 * v1 database. The connection and lock created by this call are always
 * released before returning, on both success and failure.
 */
export function enableLifecycleGovernance(path: string): void {
  const file = normalizeGovernancePath(path)
  const absolute = file.absolute
  const lock = acquireDatabaseLock(absolute)
  let db: DatabaseSync | undefined
  try {
    verifyGovernanceFile(absolute, file)
    db = openGovernanceDatabase(absolute)
    verifyGovernanceFile(absolute, file)
    assertGovernanceBaseSchema(db)
    const before = db.prepare('PRAGMA user_version').get() as unknown as { user_version?: unknown } | undefined
    if (typeof before?.user_version !== 'number' || before.user_version !== 1) {
      throw new PersistenceError('governance_residue', 'lifecycle governance enable requires ordinary physical version 1')
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      assertGovernanceBaseSchema(db)
      for (const statement of governanceSchemaStatements()) db.exec(statement)
      applyLifecycleSchemaDdl(db)
      // Fault hook 1: all new triggers are complete and no marker exists yet.
      db.exec('INSERT INTO runtime_governance_meta (id, schema_version) VALUES (1, 2)')
      db.exec('PRAGMA user_version = 3')
      const check = db.prepare('PRAGMA foreign_key_check').all() as unknown as Array<Record<string, unknown>>
      if (check.length > 0) throw new PersistenceError('schema_conflict', 'lifecycle foreign_key_check is not empty')
      assertLifecycleGovernanceV2Schema(db)
      // Fault hook 2: marker, physical version and full catalog/data validation are complete, before COMMIT.
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // preserve original failure
      }
      throw error
    }
  } finally {
    if (db !== undefined) closeDbQuietly(db)
    releaseQuietly(lock)
  }
}

/**
 * Reopen a complete lifecycle governance v2 database on the matching private
 * assembly. Returns the original brand-recognized instance; close
 * responsibility passes to the caller/assembly after success.
 */
export interface OpenLifecycleGovernedSqliteStoreOptions {
  readonly ordinaryReceiptCodec?: LifecycleOrdinaryReceiptCodec
}

export function openLifecycleGovernedSqliteStore(path: string, options: OpenLifecycleGovernedSqliteStoreOptions = {}): LifecycleGovernedSqliteStore {
  const file = normalizeGovernancePath(path)
  const absolute = file.absolute
  const lock = acquireDatabaseLock(absolute)
  let db: DatabaseSync | undefined
  try {
    verifyGovernanceFile(absolute, file)
    db = openGovernanceDatabase(absolute)
    verifyGovernanceFile(absolute, file)
    const version = db.prepare('PRAGMA user_version').get() as unknown as { user_version?: unknown } | undefined
    if (typeof version?.user_version !== 'number' || version.user_version !== 3) {
      throw new PersistenceError('governance_required', 'lifecycle governance store requires physical version 3')
    }
    assertLifecycleGovernanceV2Schema(db)
    const handle = db
    const store = new GovernanceSqliteStore(
      handle,
      () => {
        closeDbQuietly(handle)
        releaseQuietly(lock)
      },
      {
        lifecycle: true,
        ...(options.ordinaryReceiptCodec === undefined ? {} : { ordinaryReceiptCodec: options.ordinaryReceiptCodec }),
      }
    )
    governedStores.add(store)
    db = undefined
    return store as LifecycleGovernedSqliteStore
  } catch (error) {
    if (db !== undefined) closeDbQuietly(db)
    releaseQuietly(lock)
    throw error
  }
}
