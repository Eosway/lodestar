import { SqliteSessionBase } from './transactions.js'
import {
  RUN_COLS,
  OP_COLS,
  WAIT_COLS,
  DECISION_COLS,
  CONVERSATION_SELECT_COLS,
  SUBMISSION_COLS,
  AUDIT_COLS,
  EVIDENCE_COLS,
  ENTRY_VISIBLE_COLS,
  ENTRY_JOINED_COLS,
  ENTRY_JOINED_INTERNAL_COLS,
} from './rows.js'

export class SqliteBackend extends SqliteSessionBase {
  // --- Manual dynamic/structured queries (SQLite-owned; server passes structured values only). ---
  findEarliestActiveRunId(conversationId: string, actorId: string, excludeRunId?: string): { readonly id: string } | undefined {
    const exclude = excludeRunId === undefined ? '' : 'AND r.id <> ?'
    const params: string[] = [conversationId, actorId]
    if (excludeRunId !== undefined) params.push(excludeRunId)
    return this.prepare(
      `SELECT r.id AS id FROM runtime_conversations c
       JOIN runtime_runs r ON r.actor_id = c.actor_id
       LEFT JOIN runtime_run_submissions s ON s.run_id = r.id AND s.actor_id = r.actor_id
       WHERE c.id = ? AND c.actor_id = ? AND c.origin = 'product'
         AND (r.conversation_id = c.id OR (r.conversation_id IS NULL AND s.conversation_id = c.id)) AND r.actor_id = c.actor_id AND (s.actor_id IS NULL OR s.actor_id = r.actor_id)
         AND r.status NOT IN ('completed', 'failed', 'cancelled') ${exclude}
       ORDER BY r.created_at ASC, r.rowid ASC LIMIT 1`
    ).get(...params) as { readonly id: string } | undefined
  }

  queryConversationSummaries(actorId: string, includeArchived: boolean, conversationId: string | undefined, limit: number): unknown[] {
    const archivedFilter = includeArchived ? '' : 'AND c.archived_at IS NULL'
    const idFilter = conversationId === undefined ? '' : 'AND c.id = ?'
    const params: (string | number)[] = [actorId]
    if (conversationId !== undefined) params.push(conversationId)
    params.push(limit)
    return this.prepare(
      `WITH owned AS (
         SELECT c.id AS id, c.actor_id AS actor_id, c.title AS title, c.created_at AS created_at, c.archived_at AS archived_at
         FROM runtime_conversations c
         WHERE c.actor_id = ? AND c.origin = 'product' ${archivedFilter} ${idFilter}
       ),
       effective_runs AS (
         SELECT DISTINCT c.id AS conversation_id, r.id AS run_id
         FROM owned c
         JOIN runtime_runs r ON r.actor_id = c.actor_id
         LEFT JOIN runtime_run_submissions s ON s.run_id = r.id AND s.actor_id = r.actor_id
         WHERE (r.conversation_id = c.id OR (r.conversation_id IS NULL AND s.conversation_id = c.id)) AND r.actor_id = c.actor_id AND (s.actor_id IS NULL OR s.actor_id = r.actor_id)
       ),
       wait_counts AS (
         SELECT w.run_id AS run_id,
           SUM(CASE WHEN w.kind = 'approval' THEN 1 ELSE 0 END) AS approval_count,
           SUM(CASE WHEN w.kind = 'input' THEN 1 ELSE 0 END) AS input_count
         FROM runtime_waits w
         WHERE w.status = 'open'
         GROUP BY w.run_id
       )
       SELECT c.id AS id, c.title AS title, c.created_at AS created_at, c.archived_at AS archived_at,
         COALESCE((SELECT e.created_at FROM runtime_session_entries e WHERE e.conversation_id = c.id AND e.actor_id = c.actor_id ORDER BY e.seq DESC LIMIT 1), c.created_at) AS updated_at,
         COALESCE(SUM(wc.approval_count), 0) AS pending_approval_count,
         COALESCE(SUM(wc.input_count), 0) AS pending_input_count
       FROM owned c
       LEFT JOIN effective_runs er ON er.conversation_id = c.id
       LEFT JOIN wait_counts wc ON wc.run_id = er.run_id
       GROUP BY c.id, c.title, c.created_at, c.archived_at, c.actor_id
       ORDER BY updated_at DESC, c.created_at DESC, c.id DESC
       LIMIT ?`
    ).all(...params) as unknown[]
  }

  updateRunTerminalRow(
    status: string,
    answer: string | null,
    failureCode: string | null,
    failureMessage: string | null,
    failureRetryable: number | null,
    cancelAt: string | null,
    at: string,
    runId: string,
    actorId: string
  ): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_runs SET status = ?, answer = ?, failure_code = ?, failure_message = ?, failure_retryable = ?, cancel_requested_at = ?, ended_at = ?, updated_at = ?
       WHERE id = ? AND actor_id = ? AND status NOT IN ('completed', 'failed', 'cancelled')`
    ).run(status, answer, failureCode, failureMessage, failureRetryable, cancelAt, at, at, runId, actorId) as { changes: number | bigint }
  }

  updateRunNonTerminalRow(status: string, at: string, cancelAt: string | null, runId: string, actorId: string): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_runs SET status = ?, updated_at = ?, cancel_requested_at = ?,
         started_at = CASE WHEN started_at IS NULL AND ? = 'running' THEN ? ELSE started_at END
       WHERE id = ? AND actor_id = ? AND status NOT IN ('completed', 'failed', 'cancelled')`
    ).run(status, at, cancelAt, status, at, runId, actorId) as { changes: number | bigint }
  }

  listActiveRunRows(): unknown[] {
    return this.prepare(
      `SELECT ${RUN_COLS} FROM runtime_runs WHERE status NOT IN ('completed', 'failed', 'cancelled') ORDER BY created_at ASC, rowid ASC`
    ).all() as unknown[]
  }

  listCheckpointRunRows(): unknown[] {
    return this.prepare(
      `SELECT r.id AS run_id, r.actor_id AS actor_id, r.status AS status, r.checkpoint_phase AS checkpoint_phase,
              r.checkpoint_revision AS checkpoint_revision, r.created_at AS created_at,
              COALESCE(
                r.conversation_id,
                (SELECT s.conversation_id FROM runtime_run_submissions s
                  WHERE s.run_id = r.id AND s.actor_id = r.actor_id AND s.conversation_id IS NOT NULL
                  ORDER BY s.created_at ASC, s.rowid ASC LIMIT 1)
              ) AS effective_conversation_id
       FROM runtime_runs r
       WHERE r.status NOT IN ('completed', 'failed', 'cancelled')
       ORDER BY r.created_at ASC, r.rowid ASC`
    ).all() as unknown[]
  }

  claimCheckpointRow(id: string, actorId: string, expected: number): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_runs SET checkpoint_revision = checkpoint_revision + 1
       WHERE id = ? AND actor_id = ? AND checkpoint_revision = ? AND checkpoint_phase IS NOT NULL
         AND checkpoint_phase <> 'terminal' AND status NOT IN ('completed', 'failed', 'cancelled')`
    ).run(id, actorId, expected) as { changes: number | bigint }
  }

  loadJoinedEntries(conversationId: string, afterSeq: number | null): unknown[] {
    const sql = `SELECT ${ENTRY_JOINED_COLS}, ${ENTRY_JOINED_INTERNAL_COLS} FROM runtime_session_entries e LEFT JOIN runtime_session_entry_internal i ON i.entry_id = e.id
      WHERE e.conversation_id = ?${afterSeq === null ? '' : ' AND e.seq > ?'} ORDER BY e.seq ASC`
    const stmt = this.prepare(sql)
    return (afterSeq === null ? stmt.all(conversationId) : stmt.all(conversationId, afterSeq)) as unknown[]
  }

  getToolEvidenceJoined(evidenceId: string): unknown {
    return this.prepare(
      `SELECT ${EVIDENCE_COLS.split(', ')
        .map((column) => `e.${column}`)
        .join(', ')}, r.actor_id AS runner_actor_id
       FROM runtime_tool_evidence e JOIN runtime_runs r ON r.id = e.run_id WHERE e.id = ?`
    ).get(evidenceId)
  }

  sessionEntryToolResultExists(actorId: string, runId: string, operationId: string): unknown {
    return this.prepare(
      `SELECT 1 AS found FROM runtime_session_entries
       WHERE actor_id = ? AND run_id = ? AND kind = 'tool_result' AND tool_operation_id = ? LIMIT 1`
    ).get(actorId, runId, operationId)
  }
  sql_rawOwnedRun_1075_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${RUN_COLS} FROM runtime_runs WHERE id = ?`).get(...(args as never[]))
  }

  sql_effectiveConversationIdForRun_1086_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      `SELECT COALESCE(
           r.conversation_id,
           (SELECT s.conversation_id FROM runtime_run_submissions s
             WHERE s.run_id = r.id AND s.actor_id = r.actor_id AND s.conversation_id IS NOT NULL
             ORDER BY s.created_at ASC, s.rowid ASC LIMIT 1)
         ) AS conversation_id
         FROM runtime_runs r WHERE r.id = ? AND r.actor_id = ?`
    ).get(...(args as never[]))
  }

  sql_ownedOperation_1111_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE id = ? AND run_id = ?`).get(...(args as never[]))
  }

  sql_waitingCount_1119_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'`).get(...(args as never[]))
  }

  sql_runViewById_1124_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${RUN_COLS} FROM runtime_runs WHERE id = ?`).get(...(args as never[]))
  }

  sql_operationViewById_1137_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE id = ?`).get(...(args as never[]))
  }

  sql_waitViewById_1143_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE id = ?`).get(...(args as never[]))
  }

  sql_ownedWait_1152_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE id = ? AND run_id = ?`).get(...(args as never[]))
  }

  sql_emitEvent_1176_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT actor_id, last_event_seq FROM runtime_runs WHERE id = ?').get(...(args as never[]))
  }

  sql_emitEvent_1180_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM runtime_events WHERE run_id = ?').get(...(args as never[]))
  }

  sql_emitEvent_1185_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(...(args as never[])) as {
      changes: number | bigint
    }
  }

  sql_emitEvent_1188_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(...(args as never[])) as { changes: number | bigint }
  }

  sql_assertProductConversation_1213_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${CONVERSATION_SELECT_COLS} FROM runtime_conversations WHERE id = ?`).get(...(args as never[]))
  }

  sql_ensureInternalConversation_1232_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT OR IGNORE INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, NULL, NULL, 'internal')`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_ensureInternalConversation_1235_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT actor_id FROM runtime_conversations WHERE id = ?').get(...(args as never[]))
  }

  sql_createConversation_1327_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(`INSERT INTO runtime_conversations (id, actor_id, created_at, title, archived_at, origin) VALUES (?, ?, ?, ?, NULL, 'product')`).run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_renameConversation_1377_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare("UPDATE runtime_conversations SET title = ? WHERE id = ? AND actor_id = ? AND origin = 'product'").run(...(args as never[])) as {
      changes: number | bigint
    }
  }

  sql_archiveConversation_1395_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare("UPDATE runtime_conversations SET archived_at = COALESCE(archived_at, ?) WHERE id = ? AND actor_id = ? AND origin = 'product'").run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_archiveConversation_1400_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare("UPDATE runtime_conversations SET archived_at = NULL WHERE id = ? AND actor_id = ? AND origin = 'product'").run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_createRun_1419_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT id FROM runtime_runs WHERE id = ?').get(...(args as never[]))
  }

  sql_createRun_1426_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at) VALUES (?, ?, ?, 'queued', 0, 'reconcile', 1, ?, ?)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_createRun_1434_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT id FROM runtime_runs WHERE id = ?').get(...(args as never[]))
  }

  sql_bindRunConversation_1468_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare('UPDATE runtime_runs SET conversation_id = ?, updated_at = ? WHERE id = ? AND actor_id = ? AND conversation_id IS NULL').run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_acceptRunSubmission_1507_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT id FROM runtime_runs WHERE id = ?').get(...(args as never[]))
  }

  sql_acceptRunSubmission_1517_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at) VALUES (?, ?, ?, 'queued', 0, 'reconcile', 1, ?, ?)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_updateRunStatus_1590_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND status = 'unknown'`).get(...(args as never[]))
  }

  sql_updateRunStatus_1606_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      `SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND status IN ('ready','dispatching','awaiting_input','awaiting_approval')`
    ).get(...(args as never[]))
  }

  sql_updateRunStatus_1611_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'`).get(...(args as never[]))
  }

  sql_updateRunStatus_1621_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND status = 'dispatching'`).get(...(args as never[]))
  }

  sql_requestCancel_1695_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE run_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_requestCancel_1699_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(`UPDATE runtime_waits SET status = 'cancelled', resolved_at = ? WHERE id = ? AND run_id = ? AND status = 'open'`).run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_requestCancel_1707_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_requestCancel_1713_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(
      `SELECT id, conversation_id, assistant_tool_calls FROM runtime_session_entries
           WHERE actor_id = ? AND run_id = ? AND kind = 'assistant_message' AND assistant_tool_calls IS NOT NULL
           ORDER BY seq ASC`
    ).all(...(args as never[])) as unknown[]
  }

  sql_requestCancel_1725_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = 'cancelled', outcome_kind = 'cancelled', outcome_outbound = 0, outcome_code = NULL, outcome_reason = NULL,
               outcome_retryable = NULL, outcome_audit_id = NULL, outcome_decision_id = NULL, outcome_wait_id = NULL, outcome_result_summary = NULL,
               outcome_result_chart = NULL, outcome_elapsed_ms = NULL, outcome_wait_ms = NULL, current_wait_id = NULL, updated_at = ?
             WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ?`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_requestCancel_1867_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(`UPDATE runtime_runs SET cancel_requested_at = ?, updated_at = ? WHERE id = ? AND actor_id = ? AND cancel_requested_at IS NULL`).run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_readCheckpointRow_1958_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT checkpoint_phase, checkpoint_revision FROM runtime_runs WHERE id = ?').get(...(args as never[]))
  }

  sql_checkpointPhaseRaw_1966_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT checkpoint_phase FROM runtime_runs WHERE id = ?').get(...(args as never[]))
  }

  sql_advanceCheckpointInWrite_1985_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(...(args as never[]))
  }

  sql_advanceCheckpointInWrite_1990_get(...args: readonly unknown[]): unknown {
    return this.prepare("SELECT 1 AS found FROM runtime_waits WHERE run_id = ? AND status = 'open' LIMIT 1").get(...(args as never[]))
  }

  sql_advanceCheckpointInWrite_1991_get(...args: readonly unknown[]): unknown {
    return this.prepare("SELECT 1 AS found FROM runtime_operations WHERE run_id = ? AND status IN ('awaiting_input','awaiting_approval') LIMIT 1").get(
      ...(args as never[])
    )
  }

  sql_advanceCheckpointInWrite_1996_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      'UPDATE runtime_runs SET checkpoint_phase = ?, checkpoint_revision = checkpoint_revision + 1 WHERE id = ? AND checkpoint_phase IS NOT NULL'
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_getRunSnapshot_2005_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_getRunSnapshot_2008_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_listWaits_2023_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_listOperations_2033_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${OP_COLS} FROM runtime_operations WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_createOperationInWrite_2069_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, args_summary, args_digest, execution_args, secret_fields, tool_call_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_readOperationExecutionArgs_2116_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT execution_args FROM runtime_operations WHERE id = ? AND run_id = ? AND actor_id = ?').get(...(args as never[]))
  }

  sql_claimOperation_2153_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_runs SET status = 'running', updated_at = ?, started_at = COALESCE(started_at, ?)
                   WHERE id = ? AND actor_id = ? AND status = 'waiting' AND cancel_requested_at IS NULL`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_claimOperation_2165_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = 'dispatching', updated_at = ?
           WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'ready'
             AND EXISTS (SELECT 1 FROM runtime_runs r WHERE r.id = runtime_operations.run_id AND r.actor_id = ? AND r.status = 'running' AND r.cancel_requested_at IS NULL)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_writeOutcome_2307_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = ?, outcome_kind = ?, outcome_outbound = ?, outcome_code = ?, outcome_reason = ?, outcome_retryable = ?,
           outcome_audit_id = ?, outcome_decision_id = ?, outcome_wait_id = ?, outcome_result_summary = ?, outcome_result_chart = ?,
           outcome_elapsed_ms = ?, outcome_wait_ms = ?, current_wait_id = CASE WHEN ? IN ('succeeded','failed','rejected','expired','cancelled','unknown') THEN NULL ELSE current_wait_id END,
           updated_at = ?
         WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ?`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_settleOperation_2377_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      `SELECT 1 AS found FROM runtime_tool_evidence WHERE run_id = ? AND operation_id = ? AND input_version = ? AND kind = 'recovery' LIMIT 1`
    ).get(...(args as never[]))
  }

  sql_resolveUnknownOperation_2457_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      'SELECT id, run_id, operation_id, input_version, kind, ok, outbound, summary, chart_json, elapsed_ms, wait_ms, created_at FROM runtime_tool_evidence WHERE id = ?'
    ).get(...(args as never[]))
  }

  sql_openWaitInWrite_2556_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT id FROM runtime_waits WHERE operation_id = ? AND status = 'open'`).get(...(args as never[]))
  }

  sql_openWaitInWrite_2586_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
             VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_openWaitInWrite_2612_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare('UPDATE runtime_operations SET current_wait_id = ?, updated_at = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ?').run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_decideWait_2633_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${DECISION_COLS} FROM runtime_decisions WHERE wait_id = ?`).get(...(args as never[]))
  }

  sql_decideWait_2667_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      'INSERT INTO runtime_decisions (id, wait_id, operation_id, run_id, input_version, action, actor_id, actor_name, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_decideWait_2673_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_waits SET status = ?, resolved_at = ?, decision_id = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'open'`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_decideWait_2678_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = 'ready', decision_id = ?, decision_actor_id = ?, current_wait_id = NULL, updated_at = ?
             WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'awaiting_approval' AND input_version = ?`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_decideWait_2686_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = 'rejected', decision_id = ?, decision_actor_id = ?, current_wait_id = NULL,
               outcome_kind = 'rejected', outcome_outbound = 0, outcome_decision_id = ?, updated_at = ?
             WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'awaiting_approval' AND input_version = ?`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_decideWait_2695_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${DECISION_COLS} FROM runtime_decisions WHERE id = ?`).get(...(args as never[]))
  }

  sql_closeWait_2722_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(`UPDATE runtime_waits SET status = ?, resolved_at = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'open'`).run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_closeWait_2740_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = 'expired', outcome_kind = 'expired', outcome_outbound = 0, outcome_wait_id = ?, current_wait_id = NULL, updated_at = ?
               WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ? AND current_wait_id = ?`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_closeWait_2748_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = 'cancelled', outcome_kind = 'cancelled', outcome_outbound = 0, current_wait_id = NULL, updated_at = ?
               WHERE id = ? AND run_id = ? AND actor_id = ? AND status = ? AND current_wait_id = ?`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_preflightWaitInput_2838_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      'SELECT wait_id, idempotency_key, run_id, actor_id, body_digest, submission_id FROM runtime_idempotency WHERE wait_id = ? AND idempotency_key = ?'
    ).get(...(args as never[]))
  }

  sql_preflightWaitInput_2849_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${SUBMISSION_COLS} FROM runtime_input_submissions WHERE id = ?`).get(...(args as never[]))
  }

  sql_repairReplayedWaitInput_2898_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT id FROM runtime_waits WHERE operation_id = ? AND status = 'open'`).get(...(args as never[]))
  }

  sql_submitWaitInput_2928_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      'SELECT wait_id, idempotency_key, run_id, actor_id, body_digest, submission_id FROM runtime_idempotency WHERE wait_id = ? AND idempotency_key = ?'
    ).get(...(args as never[]))
  }

  sql_submitWaitInput_2939_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${SUBMISSION_COLS} FROM runtime_input_submissions WHERE id = ?`).get(...(args as never[]))
  }

  sql_submitWaitInput_3029_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT execution_args, secret_fields FROM runtime_operations WHERE id = ?').get(...(args as never[]))
  }

  sql_submitWaitInput_3040_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      'INSERT INTO runtime_operation_inputs (operation_id, input_version, created_at, values_redacted, values_internal) VALUES (?, ?, ?, ?, ?)'
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_submitWaitInput_3043_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      'INSERT INTO runtime_input_submissions (id, wait_id, operation_id, run_id, input_version, operation_status, missing_json, validation_errors_json, submitted_at, submitted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_submitWaitInput_3060_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      'INSERT INTO runtime_idempotency (wait_id, idempotency_key, run_id, actor_id, body_digest, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_submitWaitInput_3066_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(`UPDATE runtime_waits SET status = 'submitted', resolved_at = ? WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'open'`).run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_submitWaitInput_3070_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `UPDATE runtime_operations SET status = ?, input_version = ?, execution_args = ?, args_digest = ?, secret_fields = ?, args_summary = ?,
             current_wait_id = NULL, updated_at = ?
           WHERE id = ? AND run_id = ? AND actor_id = ? AND status = 'awaiting_input' AND input_version = ?`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_submitWaitInput_3090_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${SUBMISSION_COLS} FROM runtime_input_submissions WHERE id = ?`).get(...(args as never[]))
  }

  sql_readApprovedOperation_3126_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${DECISION_COLS} FROM runtime_decisions WHERE id = ? AND run_id = ? AND operation_id = ?`).get(...(args as never[]))
  }

  sql_readApprovedOperation_3130_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${WAIT_COLS} FROM runtime_waits WHERE id = ? AND run_id = ? AND operation_id = ?`).get(...(args as never[]))
  }

  sql_readApprovedOperation_3134_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT args_digest FROM runtime_operations WHERE id = ?').get(...(args as never[]))
  }

  sql_findRunSubmission_3211_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      `SELECT actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at
           FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?`
    ).get(...(args as never[]))
  }

  sql_findRunSubmissionByRunId_3225_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      `SELECT actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at
           FROM runtime_run_submissions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1`
    ).get(...(args as never[]))
  }

  sql_recordRunSubmission_3261_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      `SELECT actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at
           FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?`
    ).get(...(args as never[]))
  }

  sql_recordRunSubmission_3273_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_run_submissions (actor_id, idempotency_key, body_digest, run_id, conversation_id, input_text, entry_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_operationRedaction_3297_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT secret_fields, execution_args FROM runtime_operations WHERE id = ?').get(...(args as never[]))
  }

  sql_operationRedaction_3308_all(...args: readonly unknown[]): unknown[] {
    return this.prepare('SELECT values_internal FROM runtime_operation_inputs WHERE operation_id = ? ORDER BY input_version ASC').all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_runRedaction_3329_all(...args: readonly unknown[]): unknown[] {
    return this.prepare('SELECT id FROM runtime_operations WHERE run_id = ? ORDER BY created_at ASC, id ASC').all(...(args as never[])) as unknown[]
  }

  sql_readToolUserSuppliedInputsInWrite_3345_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT run_id, actor_id, input_version, secret_fields FROM runtime_operations WHERE id = ?').get(...(args as never[]))
  }

  sql_readToolUserSuppliedInputsInWrite_3357_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(
      `SELECT s.input_version AS input_version, i.values_redacted AS values_redacted
           FROM runtime_input_submissions s
           JOIN runtime_waits w ON w.id = s.wait_id AND w.kind = 'input'
           JOIN runtime_operation_inputs i ON i.operation_id = s.operation_id AND i.input_version = s.input_version
           WHERE s.run_id = ? AND s.operation_id = ?
           ORDER BY s.input_version ASC`
    ).all(...(args as never[])) as unknown[]
  }

  sql_appendEntryInWrite_3422_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT id, run_id, actor_id, status FROM runtime_operations WHERE id = ?').get(...(args as never[]))
  }

  sql_appendEntryInWrite_3440_get(...args: readonly unknown[]): unknown {
    return this.prepare("SELECT 1 AS found FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' AND tool_operation_id = ? LIMIT 1").get(
      ...(args as never[])
    )
  }

  sql_appendEntryInWrite_3451_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM runtime_session_entries WHERE conversation_id = ?').get(...(args as never[]))
  }

  sql_appendEntryInWrite_3602_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text, assistant_text, assistant_tool_calls, tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error, tool_code, tool_chart, tool_user_supplied_inputs, system_revision, system_changed_sections, system_tools_added, system_tools_removed, summary_id, summary_from_seq, summary_to_seq, summary_covers_count, summary_strategy, summary_generated_at, summary_model)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_appendEntryInWrite_3648_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare('INSERT INTO runtime_session_entry_internal (entry_id, assistant_attempt, private_state) VALUES (?, ?, ?)').run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_appendEntryInWrite_3653_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare('INSERT INTO runtime_session_entry_internal (entry_id, summary_attempt, summary_budget, summary_text) VALUES (?, ?, ?, ?)').run(
      ...(args as never[])
    ) as { changes: number | bigint }
  }

  sql_assertConversationOwned_3702_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT actor_id FROM runtime_conversations WHERE id = ?').get(...(args as never[]))
  }

  sql_loadEntriesPage_3708_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(
      `SELECT ${ENTRY_VISIBLE_COLS} FROM runtime_session_entries WHERE conversation_id = ? AND actor_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
    ).all(...(args as never[])) as unknown[]
  }

  sql_getSessionEntryInternalForActor_3753_get(...args: readonly unknown[]): unknown {
    return this.prepare(
      `SELECT ${ENTRY_JOINED_COLS}, ${ENTRY_JOINED_INTERNAL_COLS} FROM runtime_session_entries e LEFT JOIN runtime_session_entry_internal i ON i.entry_id = e.id
           WHERE e.id = ? AND e.conversation_id = ?`
    ).get(...(args as never[]))
  }

  sql_readRunEvents_3779_all(...args: readonly unknown[]): unknown[] {
    return this.prepare('SELECT seq, type, at, payload FROM runtime_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?').all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_appendAudit_3877_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_audit_log (id, run_id, operation_id, input_version, decision_id, attempt, actor_id, actor_name, decided_by, tool_name, tool_kind, risk_level, outbound, ok, code, reason, http_status, input_hash, args_digest, input_json, output_json, details_json, elapsed_ms, wait_ms, capset, capset_version, provider_call_id, created_at, at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_appendAudit_3912_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${AUDIT_COLS} FROM runtime_audit_log WHERE id = ?`).get(...(args as never[]))
  }

  sql_getAudit_3921_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${AUDIT_COLS} FROM runtime_audit_log WHERE id = ?`).get(...(args as never[]))
  }

  sql_listAudits_3931_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${AUDIT_COLS} FROM runtime_audit_log WHERE run_id = ? AND actor_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_recordToolEvidence_3973_get(...args: readonly unknown[]): unknown {
    return this.prepare('SELECT run_id, operation_id FROM runtime_audit_log WHERE id = ?').get(...(args as never[]))
  }

  sql_recordToolEvidence_3979_run(...args: readonly unknown[]): { changes: number | bigint } {
    return this.prepare(
      `INSERT INTO runtime_tool_evidence (id, run_id, operation_id, input_version, kind, ok, outbound, code, reason, summary, truncated, chart_json, elapsed_ms, wait_ms, audit_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(...(args as never[])) as { changes: number | bigint }
  }

  sql_recordToolEvidence_4002_get(...args: readonly unknown[]): unknown {
    return this.prepare(`SELECT ${EVIDENCE_COLS} FROM runtime_tool_evidence WHERE id = ?`).get(...(args as never[]))
  }

  sql_listToolEvidence_4029_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${EVIDENCE_COLS} FROM runtime_tool_evidence WHERE run_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }

  sql_listToolEvidence_4030_all(...args: readonly unknown[]): unknown[] {
    return this.prepare(`SELECT ${EVIDENCE_COLS} FROM runtime_tool_evidence WHERE run_id = ? AND operation_id = ? ORDER BY created_at ASC, id ASC`).all(
      ...(args as never[])
    ) as unknown[]
  }
}
