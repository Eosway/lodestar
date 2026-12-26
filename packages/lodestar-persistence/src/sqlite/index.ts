/// <reference types="node" />

export {
  createSqliteStore,
  enableGovernance,
  enableLifecycleGovernance,
  ensureRuntimeSchema,
  isGovernedSqliteStore,
  openGovernedSqliteStore,
  openLifecycleGovernedSqliteStore,
  openSqliteStore,
} from './open.js'
export type { GovernedSqliteStore, LifecycleGovernedSqliteStore } from './governance-store.js'
export { DatabaseLockedError, acquireDatabaseLock, lockPathFor } from './lock.js'
export type { AcquireDbLockOptions, DbLock, DbLockInfo, DbLockLogger } from './lock.js'
export { isSqliteBusy, isUniqueViolation, PersistenceError } from './transactions.js'
export type { EventsCommittedListener, OpenSqliteOptions, PersistenceErrorCode, PersistenceLogger, PersistenceOpenOptions } from './transactions.js'
export { SqliteBackend } from './queries.js'
export { LEGACY_STORE_TABLES, RUNTIME_INDEXES, RUNTIME_SCHEMA_SQL, RUNTIME_SCHEMA_VERSION, RUNTIME_TABLES, RUNTIME_TRIGGERS } from './schema.js'
export type { StorageRow, StorageValue } from './rows.js'
