/** Compatibility forwarding only: the single-writer lock implementation lives in persistence. */
export { DatabaseLockedError, acquireDatabaseLock, lockPathFor } from '@eosway/lodestar-persistence/sqlite'
export type { AcquireDbLockOptions, DbLock, DbLockInfo, DbLockLogger } from '@eosway/lodestar-persistence/sqlite'
