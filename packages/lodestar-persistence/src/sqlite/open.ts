import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { assertNormalEntryAllowed } from './inspect.js'
import { acquireDatabaseLock } from './lock.js'
import { SqliteBackend } from './queries.js'
import { ensureRuntimeSchemaInternal } from './migrate.js'
import type { OpenSqliteOptions, PersistenceOpenOptions } from './transactions.js'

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
    lock?.release()
    throw error
  }
  try {
    const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS))
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    assertNormalEntryAllowed(db)
    if (options.ensureSchema !== false) ensureRuntimeSchemaInternal(db)
  } catch (error) {
    closeDbQuietly(db)
    lock?.release()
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
