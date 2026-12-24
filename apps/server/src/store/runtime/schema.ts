/**
 * Compatibility forwarding only: the sole v1 DDL/migration implementation lives in
 * `@eosway/lodestar-persistence/sqlite`. The independent schema entry still runs the
 * normal-entry precheck before any generic DDL.
 */
export {
  LEGACY_STORE_TABLES,
  RUNTIME_INDEXES,
  RUNTIME_SCHEMA_SQL,
  RUNTIME_SCHEMA_VERSION,
  RUNTIME_TABLES,
  RUNTIME_TRIGGERS,
  ensureRuntimeSchema,
} from '@eosway/lodestar-persistence/sqlite'
