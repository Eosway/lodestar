import { DatabaseSync } from 'node:sqlite'

/** Sealed P02-30 lifecycle v2 schema addition. Embedded fixed DDL; never loaded from disk. */
export const LIFECYCLE_TABLES = [
  'runtime_lifecycle_runs',
  'runtime_lifecycle_batches',
  'runtime_lifecycle_calls',
  'runtime_lifecycle_evidence_rules',
  'runtime_lifecycle_approvals',
  'runtime_lifecycle_authorization_rounds',
  'runtime_authorization_blocks',
  'runtime_lifecycle_receipts',
  'runtime_lifecycle_dispatches',
  'runtime_lifecycle_verifications',
  'runtime_lifecycle_terminals',
  'runtime_lifecycle_run_audit',
] as const

export const LIFECYCLE_INDEXES = ['runtime_lifecycle_one_open_round', 'runtime_lifecycle_dispatches_by_run', 'runtime_lifecycle_run_audit_by_run'] as const

export const LIFECYCLE_TRIGGERS = [
  'runtime_lifecycle_runs_fixed',
  'runtime_lifecycle_rounds_fixed',
  'runtime_lifecycle_calls_fixed',
  'runtime_lifecycle_verifications_fixed',
  'runtime_lifecycle_runs_no_delete',
  'runtime_lifecycle_batches_no_update',
  'runtime_lifecycle_batches_no_delete',
  'runtime_lifecycle_calls_no_delete',
  'runtime_lifecycle_evidence_rules_no_update',
  'runtime_lifecycle_evidence_rules_no_delete',
  'runtime_lifecycle_approvals_no_update',
  'runtime_lifecycle_approvals_no_delete',
  'runtime_lifecycle_authorization_rounds_no_delete',
  'runtime_lifecycle_receipts_no_update',
  'runtime_lifecycle_receipts_no_delete',
  'runtime_lifecycle_dispatches_no_update',
  'runtime_lifecycle_dispatches_no_delete',
  'runtime_lifecycle_verifications_no_delete',
  'runtime_lifecycle_terminals_no_update',
  'runtime_lifecycle_terminals_no_delete',
  'runtime_lifecycle_run_audit_no_update',
  'runtime_lifecycle_run_audit_no_delete',
  'runtime_authorization_blocks_no_update',
  'runtime_authorization_blocks_no_delete',
] as const

export const LIFECYCLE_TABLE_DDL = [
  `CREATE TABLE runtime_lifecycle_runs (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_governance_run_admissions(run_id) ON DELETE RESTRICT,
  routes_json TEXT CHECK (routes_json IS NULL OR
    (json_valid(routes_json) AND json_type(routes_json) = 'array'
      AND json_array_length(routes_json) <= 512 AND length(CAST(routes_json AS BLOB)) <= 65536)),
  owner_instance TEXT CHECK (owner_instance IS NULL OR length(owner_instance) > 0),
  owner_epoch INTEGER NOT NULL DEFAULT 0 CHECK (owner_epoch >= 0),
  CHECK (owner_instance IS NULL OR owner_epoch > 0)
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_batches (
  run_id TEXT NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  batch_id TEXT NOT NULL CHECK (length(batch_id) > 0),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  assistant_entry_id TEXT NOT NULL UNIQUE CHECK (length(assistant_entry_id) > 0),
  assistant_text TEXT NOT NULL,
  call_count INTEGER NOT NULL CHECK (call_count BETWEEN 1 AND 256),
  capset_ref TEXT NOT NULL CHECK (length(capset_ref) > 0),
  planned_at INTEGER NOT NULL CHECK (planned_at >= 0),
  planned_assistant_json TEXT NOT NULL CHECK (
    CASE
      WHEN json_valid(planned_assistant_json) IS NOT 1 THEN 0
      WHEN json_type(planned_assistant_json) IS NOT 'object' THEN 0
      WHEN json_type(planned_assistant_json, '$.v') IS NOT 'integer' THEN 0
      WHEN json_extract(planned_assistant_json, '$.v') IS NOT 1 THEN 0
      WHEN json_type(planned_assistant_json, '$.createdAt') IS NOT 'integer' THEN 0
      WHEN json_extract(planned_assistant_json, '$.createdAt') NOT BETWEEN 0 AND 8640000000000000 THEN 0
      WHEN json_type(planned_assistant_json, '$.calls') IS NOT 'array' THEN 0
      WHEN json_array_length(planned_assistant_json, '$.calls') = call_count THEN 1
      ELSE 0
    END
  ),
  PRIMARY KEY (run_id, batch_id),
  UNIQUE (run_id, ordinal)
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_calls (
  run_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 256),
  tool_call_id TEXT NOT NULL CHECK (length(tool_call_id) > 0),
  operation_id TEXT NOT NULL UNIQUE REFERENCES runtime_operations(id) ON DELETE RESTRICT,
  capability_ref TEXT NOT NULL CHECK (length(capability_ref) > 0),
  capability_revision TEXT NOT NULL CHECK (length(capability_revision) > 0),
  binding_revision TEXT NOT NULL CHECK (length(binding_revision) > 0),
  verification_revision TEXT CHECK (verification_revision IS NULL OR length(verification_revision) > 0),
  conclusion TEXT CHECK (conclusion IN ('succeeded','failed','unknown','not-executed')),
  result_ref TEXT CHECK (result_ref IS NULL OR length(result_ref) > 0),
  CHECK ((conclusion IS NULL) = (result_ref IS NULL)),
  PRIMARY KEY (run_id, batch_id, ordinal),
  UNIQUE (run_id, tool_call_id),
  UNIQUE (run_id, operation_id),
  FOREIGN KEY (run_id, batch_id) REFERENCES runtime_lifecycle_batches(run_id, batch_id) ON DELETE RESTRICT
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_evidence_rules (
  run_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  input_revision INTEGER NOT NULL CHECK (input_revision BETWEEN 1 AND 9007199254740991),
  input_digest TEXT NOT NULL CHECK (length(CAST(input_digest AS BLOB)) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  capability_ref TEXT NOT NULL CHECK (length(capability_ref) > 0),
  capability_revision TEXT NOT NULL CHECK (length(capability_revision) > 0),
  binding_revision TEXT NOT NULL CHECK (length(binding_revision) > 0),
  rule_kind TEXT NOT NULL CHECK (rule_kind IN ('operation-result','bound-read')),
  read_capability_ref TEXT,
  CHECK (
    (rule_kind = 'operation-result' AND read_capability_ref IS NULL)
    OR (rule_kind = 'bound-read' AND read_capability_ref IS NOT NULL
      AND length(trim(read_capability_ref, char(9,10,11,12,13,32))) > 0)
  ),
  PRIMARY KEY (run_id, operation_id, input_revision),
  FOREIGN KEY (run_id, operation_id) REFERENCES runtime_lifecycle_calls(run_id, operation_id) ON DELETE RESTRICT
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_approvals (
  wait_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_waits(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  input_revision INTEGER NOT NULL CHECK (input_revision >= 1),
  confirmed_by TEXT NOT NULL CHECK (length(confirmed_by) > 0),
  action TEXT NOT NULL CHECK (length(action) > 0),
  target TEXT NOT NULL CHECK (length(target) > 0),
  input_digest TEXT NOT NULL CHECK (length(CAST(input_digest AS BLOB)) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  capability_revision TEXT NOT NULL CHECK (length(capability_revision) > 0),
  binding_revision TEXT NOT NULL CHECK (length(binding_revision) > 0),
  semantics TEXT NOT NULL CHECK (length(semantics) > 0),
  confirmed_at INTEGER NOT NULL CHECK (confirmed_at >= 0),
  deadline INTEGER NOT NULL CHECK (deadline > confirmed_at),
  FOREIGN KEY (run_id, operation_id) REFERENCES runtime_lifecycle_calls(run_id, operation_id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, operation_id, input_revision) REFERENCES runtime_lifecycle_evidence_rules(run_id, operation_id, input_revision) ON DELETE RESTRICT
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_authorization_rounds (
  run_id TEXT NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  round_id TEXT NOT NULL CHECK (length(round_id) > 0),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  first_blocked_at INTEGER NOT NULL CHECK (first_blocked_at >= 0),
  deadline INTEGER NOT NULL CHECK (deadline > first_blocked_at),
  status TEXT NOT NULL CHECK (status IN ('open','resumed','claimed','closed')),
  pending_step TEXT NOT NULL CHECK (length(pending_step) > 0),
  checkpoint_revision INTEGER NOT NULL CHECK (checkpoint_revision >= 1),
  accepted_revision INTEGER CHECK (accepted_revision >= 1 AND accepted_revision <= revision),
  accepted_receipt_id TEXT CHECK (accepted_receipt_id IS NULL OR length(accepted_receipt_id) > 0),
  context_ref TEXT CHECK (context_ref IS NULL OR length(context_ref) > 0),
  context_valid_until INTEGER CHECK (context_valid_until >= 0),
  claimed_epoch INTEGER CHECK (claimed_epoch >= 1),
  closed_at INTEGER CHECK (closed_at >= first_blocked_at),
  close_reason TEXT CHECK (close_reason IN ('deadline-expired','determinate-result','run-ended')),
  PRIMARY KEY (run_id, round_id),
  CHECK ((accepted_revision IS NULL) = (accepted_receipt_id IS NULL)),
  CHECK ((context_ref IS NULL) = (context_valid_until IS NULL)),
  CHECK ((status = 'closed') = (close_reason IS NOT NULL)),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  CHECK (status NOT IN ('resumed','claimed') OR (accepted_revision IS NOT NULL AND context_ref IS NOT NULL)),
  CHECK (status <> 'claimed' OR claimed_epoch IS NOT NULL)
) STRICT;`,
  `CREATE TABLE runtime_authorization_blocks (
  run_id TEXT NOT NULL,
  block_id TEXT NOT NULL CHECK (
    length(block_id) = 36 AND length(CAST(block_id AS BLOB)) = 36
    AND substr(block_id, 1, 4) = 'blk_'
    AND substr(block_id, 5) NOT GLOB '*[^0-9a-f]*'
  ),
  round_id TEXT NOT NULL CHECK (length(round_id) > 0),
  opening_revision INTEGER NOT NULL CHECK (opening_revision BETWEEN 1 AND 9007199254740991),
  opened_event_seq INTEGER NOT NULL CHECK (opened_event_seq BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (run_id, block_id),
  UNIQUE (run_id, round_id, opening_revision),
  UNIQUE (run_id, opened_event_seq),
  FOREIGN KEY (run_id, round_id) REFERENCES runtime_lifecycle_authorization_rounds(run_id, round_id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, opened_event_seq) REFERENCES runtime_events(run_id, seq) ON DELETE RESTRICT
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_receipts (
  run_id TEXT NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('wait.input','wait.decision','run.cancel','authorization.resume','turn.commit','run.finalize')),
  command_id TEXT NOT NULL CHECK (length(command_id) BETWEEN 1 AND 128),
  target_id TEXT NOT NULL CHECK (length(target_id) > 0),
  digest TEXT NOT NULL CHECK (length(CAST(digest AS BLOB)) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  receipt_id TEXT NOT NULL UNIQUE CHECK (length(receipt_id) > 0),
  result_json TEXT NOT NULL CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
  committed_at INTEGER NOT NULL CHECK (committed_at >= 0),
  PRIMARY KEY (run_id, kind, command_id)
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_dispatches (
  dispatch_id TEXT PRIMARY KEY NOT NULL CHECK (length(dispatch_id) > 0),
  run_id TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  approval_wait_id TEXT NOT NULL REFERENCES runtime_lifecycle_approvals(wait_id) ON DELETE RESTRICT,
  owner_instance TEXT NOT NULL CHECK (length(owner_instance) > 0),
  owner_epoch INTEGER NOT NULL CHECK (owner_epoch >= 1),
  input_revision INTEGER NOT NULL CHECK (input_revision >= 1),
  capability_revision TEXT NOT NULL CHECK (length(capability_revision) > 0),
  binding_revision TEXT NOT NULL CHECK (length(binding_revision) > 0),
  request_digest TEXT NOT NULL CHECK (length(CAST(request_digest AS BLOB)) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  permission_ref TEXT NOT NULL CHECK (length(permission_ref) > 0),
  permission_valid_until INTEGER NOT NULL,
  consumed_at INTEGER NOT NULL CHECK (consumed_at >= 0 AND consumed_at < permission_valid_until),
  read_capability_ref TEXT CHECK (read_capability_ref IS NULL OR length(read_capability_ref) > 0),
  verification_revision TEXT CHECK (verification_revision IS NULL OR length(verification_revision) > 0),
  bound_read_target TEXT CHECK (bound_read_target IS NULL OR length(bound_read_target) > 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 0 AND 16),
  verification_deadline INTEGER CHECK (verification_deadline >= consumed_at),
  CHECK ((max_attempts > 0) = (read_capability_ref IS NOT NULL)),
  CHECK ((max_attempts > 0) = (verification_revision IS NOT NULL)),
  CHECK ((max_attempts > 0) = (bound_read_target IS NOT NULL)),
  CHECK ((max_attempts > 0) = (verification_deadline IS NOT NULL)),
  UNIQUE (dispatch_id, run_id, operation_id),
  FOREIGN KEY (run_id, operation_id) REFERENCES runtime_lifecycle_calls(run_id, operation_id) ON DELETE RESTRICT
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_verifications (
  attempt_id TEXT PRIMARY KEY NOT NULL CHECK (length(attempt_id) > 0),
  dispatch_id TEXT NOT NULL REFERENCES runtime_lifecycle_dispatches(dispatch_id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number BETWEEN 1 AND 16),
  permission_ref TEXT NOT NULL CHECK (length(permission_ref) > 0),
  permission_valid_until INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL CHECK (claimed_at >= 0 AND claimed_at < permission_valid_until),
  recorded_at INTEGER CHECK (recorded_at >= claimed_at),
  evidence_digest TEXT CHECK (length(CAST(evidence_digest AS BLOB)) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  conclusion TEXT CHECK (conclusion IN ('succeeded','failed','unknown')),
  receipt_json TEXT CHECK (receipt_json IS NULL OR CASE
    WHEN length(CAST(receipt_json AS BLOB)) BETWEEN 1 AND 4096 AND json_valid(receipt_json)
    THEN json_type(receipt_json) = 'object'
    ELSE 0
  END),
  CHECK ((recorded_at IS NULL) = (evidence_digest IS NULL)),
  CHECK ((recorded_at IS NULL) = (conclusion IS NULL)),
  CHECK ((recorded_at IS NULL) = (receipt_json IS NULL)),
  UNIQUE (dispatch_id, attempt_number)
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_terminals (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed','failed','cancelled')),
  answer_entry_id TEXT UNIQUE REFERENCES runtime_session_entries(id) ON DELETE RESTRICT,
  event_seq INTEGER NOT NULL CHECK (event_seq >= 1),
  checkpoint_revision INTEGER NOT NULL CHECK (checkpoint_revision >= 1),
  committed_at INTEGER NOT NULL CHECK (committed_at >= 0),
  CHECK (outcome = 'completed' OR answer_entry_id IS NULL),
  FOREIGN KEY (run_id, event_seq) REFERENCES runtime_events(run_id, seq) ON DELETE RESTRICT
) STRICT;`,
  `CREATE TABLE runtime_lifecycle_run_audit (
  audit_id TEXT PRIMARY KEY NOT NULL CHECK (length(audit_id) > 0),
  run_id TEXT NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('authorization.blocked','authorization.resumed','authorization.deadline-expired','authorization.determinate','authorization.revoked','run.cancelled','run.finalized')),
  source TEXT NOT NULL CHECK (source IN ('subject','system')),
  actor_ref TEXT NOT NULL CHECK (length(actor_ref) > 0),
  round_id TEXT,
  round_revision INTEGER CHECK (round_revision >= 1),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 128),
  recorded_at INTEGER NOT NULL CHECK (recorded_at >= 0),
  CHECK ((round_id IS NULL) = (round_revision IS NULL)),
  CHECK (kind NOT GLOB 'authorization.*' OR round_id IS NOT NULL),
  FOREIGN KEY (run_id, round_id) REFERENCES runtime_lifecycle_authorization_rounds(run_id, round_id) ON DELETE RESTRICT
) STRICT;`,
] as const

export const LIFECYCLE_INDEX_DDL = [
  `CREATE UNIQUE INDEX runtime_lifecycle_one_open_round ON runtime_lifecycle_authorization_rounds(run_id) WHERE status <> 'closed';`,
  `CREATE INDEX runtime_lifecycle_dispatches_by_run ON runtime_lifecycle_dispatches(run_id, operation_id);`,
  `CREATE INDEX runtime_lifecycle_run_audit_by_run ON runtime_lifecycle_run_audit(run_id, recorded_at, audit_id);`,
] as const

export const LIFECYCLE_TRIGGER_DDL = [
  `CREATE TRIGGER runtime_lifecycle_runs_fixed BEFORE UPDATE ON runtime_lifecycle_runs
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.routes_json IS NOT OLD.routes_json
  OR NEW.owner_epoch < OLD.owner_epoch OR NEW.owner_epoch > OLD.owner_epoch + 1
  OR (NEW.owner_instance IS NOT NULL AND
    (NEW.owner_instance IS NOT OLD.owner_instance OR OLD.owner_instance IS NULL)
    AND NEW.owner_epoch <> OLD.owner_epoch + 1)
  OR (NEW.owner_instance IS NULL AND NEW.owner_epoch <> OLD.owner_epoch)
BEGIN SELECT RAISE(ABORT, 'lifecycle run identity or epoch'); END;`,
  `CREATE TRIGGER runtime_lifecycle_rounds_fixed BEFORE UPDATE ON runtime_lifecycle_authorization_rounds
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.round_id IS NOT OLD.round_id
  OR NEW.deadline IS NOT OLD.deadline OR NEW.first_blocked_at IS NOT OLD.first_blocked_at
  OR NEW.revision < OLD.revision OR NEW.revision > OLD.revision + 1 OR OLD.status = 'closed'
BEGIN SELECT RAISE(ABORT, 'lifecycle authorization round'); END;`,
  `CREATE TRIGGER runtime_lifecycle_calls_fixed BEFORE UPDATE ON runtime_lifecycle_calls
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.batch_id IS NOT OLD.batch_id OR NEW.ordinal IS NOT OLD.ordinal
  OR NEW.tool_call_id IS NOT OLD.tool_call_id OR NEW.operation_id IS NOT OLD.operation_id
  OR (OLD.conclusion IS NOT NULL AND (NEW.capability_ref IS NOT OLD.capability_ref
    OR NEW.capability_revision IS NOT OLD.capability_revision OR NEW.binding_revision IS NOT OLD.binding_revision
    OR NEW.verification_revision IS NOT OLD.verification_revision))
  OR (OLD.conclusion IS NOT NULL AND (OLD.conclusion <> 'unknown' OR NEW.conclusion NOT IN ('unknown','succeeded','failed'))
    AND (NEW.conclusion IS NOT OLD.conclusion OR NEW.result_ref IS NOT OLD.result_ref))
  OR (OLD.conclusion = 'unknown' AND NEW.conclusion IS NULL)
BEGIN SELECT RAISE(ABORT, 'lifecycle call identity or conclusion'); END;`,
  `CREATE TRIGGER runtime_lifecycle_verifications_fixed BEFORE UPDATE ON runtime_lifecycle_verifications
WHEN NEW.attempt_id IS NOT OLD.attempt_id OR NEW.dispatch_id IS NOT OLD.dispatch_id
  OR NEW.attempt_number IS NOT OLD.attempt_number OR NEW.permission_ref IS NOT OLD.permission_ref
  OR NEW.permission_valid_until IS NOT OLD.permission_valid_until OR NEW.claimed_at IS NOT OLD.claimed_at
  OR OLD.recorded_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'lifecycle verification attempt'); END;`,
  `CREATE TRIGGER runtime_lifecycle_runs_no_delete BEFORE DELETE ON runtime_lifecycle_runs BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_batches_no_update BEFORE UPDATE ON runtime_lifecycle_batches BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_batches_no_delete BEFORE DELETE ON runtime_lifecycle_batches BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_calls_no_delete BEFORE DELETE ON runtime_lifecycle_calls BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_evidence_rules_no_update BEFORE UPDATE ON runtime_lifecycle_evidence_rules BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_evidence_rules_no_delete BEFORE DELETE ON runtime_lifecycle_evidence_rules BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_approvals_no_update BEFORE UPDATE ON runtime_lifecycle_approvals BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_approvals_no_delete BEFORE DELETE ON runtime_lifecycle_approvals BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_authorization_rounds_no_delete BEFORE DELETE ON runtime_lifecycle_authorization_rounds BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_receipts_no_update BEFORE UPDATE ON runtime_lifecycle_receipts BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_receipts_no_delete BEFORE DELETE ON runtime_lifecycle_receipts BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_dispatches_no_update BEFORE UPDATE ON runtime_lifecycle_dispatches BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_dispatches_no_delete BEFORE DELETE ON runtime_lifecycle_dispatches BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_verifications_no_delete BEFORE DELETE ON runtime_lifecycle_verifications BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_terminals_no_update BEFORE UPDATE ON runtime_lifecycle_terminals BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_terminals_no_delete BEFORE DELETE ON runtime_lifecycle_terminals BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_run_audit_no_update BEFORE UPDATE ON runtime_lifecycle_run_audit BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_lifecycle_run_audit_no_delete BEFORE DELETE ON runtime_lifecycle_run_audit BEGIN SELECT RAISE(ABORT, 'lifecycle immutable'); END;`,
  `CREATE TRIGGER runtime_authorization_blocks_no_update BEFORE UPDATE ON runtime_authorization_blocks BEGIN SELECT RAISE(ABORT, 'authorization block immutable'); END;`,
  `CREATE TRIGGER runtime_authorization_blocks_no_delete BEFORE DELETE ON runtime_authorization_blocks BEGIN SELECT RAISE(ABORT, 'authorization block immutable'); END;`,
] as const

export function lifecycleSchemaStatements(): readonly string[] {
  return [...LIFECYCLE_TABLE_DDL, ...LIFECYCLE_INDEX_DDL, ...LIFECYCLE_TRIGGER_DDL]
}

/** Execute only the fixed lifecycle objects; marker/version are written by enableLifecycleGovernance. */
export function applyLifecycleSchemaDdl(db: DatabaseSync): void {
  for (const statement of lifecycleSchemaStatements()) db.exec(statement)
}
