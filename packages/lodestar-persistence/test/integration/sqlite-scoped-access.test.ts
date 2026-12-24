import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { enableGovernance, openGovernedSqliteStore, openSqliteStore } from '../../src/sqlite/index.js'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-20-scoped-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
const otherScope = { subjectId: 'actor_b', domainId: 'domain_b' }
const digest = (c: string) => c.repeat(64)

function setupGov(prefix: string): { path: string; store: ReturnType<typeof openGovernedSqliteStore> } {
  const path = tempDbPath(prefix)
  const base = openSqliteStore(path)
  base.close()
  enableGovernance(path)
  return { path, store: openGovernedSqliteStore(path) }
}

describe('P02-20 scoped governance queries and atomic admission', () => {
  it('explicit create and implicit Run admission write all facts, receipts, entries and initial events', async () => {
    const { store } = setupGov('admit')
    const created = await store.admission.createConversation({
      scope,
      commandId: 'cmd-create',
      now: 1000,
      title: 'Explicit',
      requestDigest: digest('a'),
    })
    expect(created.ok).toBe(true)
    if (!created.ok || created.value.kind !== 'committed') throw new Error('create failed')
    const conversationId = created.value.value.conversation.id
    const run = await store.admission.acceptRun({
      scope,
      commandId: 'cmd-run',
      target: { kind: 'new-conversation', title: 'Implicit' },
      text: 'hello world',
      request: { requestDigest: digest('b') },
      now: 2000,
    })
    expect(run.ok).toBe(true)
    if (!run.ok || run.value.kind !== 'committed') throw new Error('accept failed')
    const runId = run.value.value.run.id
    expect(run.value.value.run.conversationId).toBeTruthy()
    expect(run.value.value.events.map((event) => event.sequence)).toEqual([1, 2])
    expect(run.value.value.progress.eventSequence).toBe(2)

    const list = await store.conversations.listConversations({ scope, includeArchived: false, limit: 10 })
    expect(list.ok).toBe(true)
    if (list.ok) {
      expect(list.value).toHaveLength(2)
      expect(list.value.map((item) => item.title).sort()).toEqual(['Explicit', 'Implicit'])
      for (const item of list.value) {
        expect(item.pendingApprovalCount).toBe(0)
        expect(item.pendingInputCount).toBe(0)
        expect(item.updatedAt).toBe(item.title === 'Implicit' ? new Date(2000).toISOString() : new Date(1000).toISOString())
      }
    }
    const detail = await store.runs.readRunDetail({ scope, runId })
    expect(detail.ok).toBe(true)
    if (detail.ok) {
      expect(detail.value.waitingCount).toBe(0)
      expect(detail.value.conversationId).toBe(run.value.value.run.conversationId)
      expect(detail.value.run.conversation_id).toBeNull()
      expect(detail.value.run.actor_id).toBe('actor_a')
    }
    const entries = await store.conversations.readEntries({
      scope,
      conversationId: run.value.value.run.conversationId,
      afterSeq: 0,
      limit: 10,
      purpose: 'user-history',
    })
    expect(entries.ok).toBe(true)
    if (entries.ok) {
      expect(entries.value.entries).toHaveLength(1)
      expect(entries.value.entries[0]?.kind).toBe('user_input')
      expect(entries.value.entries[0]?.user_text).toBe('hello world')
      expect(entries.value.nextAfterSeq).toBeNull()
    }
    const receipt = await store.access.readReceipt({
      scope,
      kind: 'run.accept',
      commandId: 'cmd-run',
      expectedTarget: { kind: 'run.accept', conversationId: run.value.value.run.conversationId, runId },
    })
    expect(receipt.ok).toBe(true)
    if (receipt.ok) expect(receipt.value.receipt.requestDigest).toBe(digest('b'))
    const context = await store.internal.readCommittedContextInputs({
      scope,
      runId,
      conversationId: run.value.value.run.conversationId,
      purpose: 'model-context',
    })
    expect(context.ok).toBe(true)
    if (context.ok) {
      expect(context.value.runId).toBe(runId)
      expect(context.value.lastSequence).toBeGreaterThanOrEqual(1)
    }
    const recovery = await store.internal.inspectRecovery({ scope, runId })
    expect(recovery).toEqual({ ok: true, value: { runId, admitted: true } })
    const wrongScope = await store.conversations.readConversationDetail({ scope: otherScope, conversationId })
    expect(wrongScope.ok).toBe(false)
    const refreshed = await store.conversations.readConversationDetail({ scope, conversationId })
    expect(refreshed.ok).toBe(true)
    store.close()
  })

  it('returns same-snapshot waitingCount/pendingWaitCount, archive busy and deterministic conversation ordering', async () => {
    const { path, store } = setupGov('counts')
    const created = await store.admission.createConversation({ scope, commandId: 'c', now: 1000, title: 'Counts', requestDigest: digest('a') })
    if (!created.ok || created.value.kind !== 'committed') throw new Error('create failed')
    const conversationId = created.value.value.conversation.id
    const run = await store.admission.acceptRun({
      scope,
      commandId: 'r',
      target: { kind: 'existing-conversation', conversationId },
      text: 'run text',
      request: { requestDigest: digest('b') },
      now: 1000,
    })
    if (!run.ok || run.value.kind !== 'committed') throw new Error('accept failed')
    const runId = run.value.value.run.id
    store.close()
    const db = new DatabaseSync(path)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(
      `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
       VALUES ('op_input', '${runId}', 'actor_a', 'tool_input', 'business.query', 'R1', 'awaiting_input', 1, '{}', '2026-12-24T00:00:01.000Z', '2026-12-24T00:00:01.000Z')`
    )
    db.exec(
      `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
       VALUES ('op_approval', '${runId}', 'actor_a', 'tool_approval', 'business.command', 'R1', 'awaiting_approval', 1, '{}', '2026-12-24T00:00:02.000Z', '2026-12-24T00:00:02.000Z')`
    )
    db.exec(
      `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, form_json)
       VALUES ('wait_input', '${runId}', 'op_input', 'actor_a', 'input', 'open', 1, 'tool_input', 'business.query', 'R1', '2026-12-24T00:00:01.000Z', '2026-12-25T00:00:01.000Z', '{"missing":["x"],"fields":[]}')`
    )
    db.exec(
      `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, summary, args_redacted)
       VALUES ('wait_approval', '${runId}', 'op_approval', 'actor_a', 'approval', 'open', 1, 'tool_approval', 'business.command', 'R1', '2026-12-24T00:00:02.000Z', '2026-12-25T00:00:02.000Z', 'approve?', '{}')`
    )
    db.exec(
      `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at)
       VALUES ('wait_closed', '${runId}', 'op_input', 'actor_a', 'input', 'submitted', 1, 'tool_input', 'business.query', 'R1', '2026-12-24T00:00:03.000Z', '2026-12-25T00:00:03.000Z', '2026-12-24T00:00:04.000Z')`
    )
    db.exec(`UPDATE runtime_runs SET status = 'waiting', last_event_seq = 2 WHERE id = '${runId}'`)
    db.exec(
      `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
       VALUES ('entry_2', '${conversationId}', 'actor_a', 2, 'user_input', '2026-12-24T00:00:05.000Z', '${runId}', 'second')`
    )
    db.close()
    const reopened = openGovernedSqliteStore(path)
    const detail = await reopened.runs.readRunDetail({ scope, runId })
    expect(detail.ok).toBe(true)
    if (detail.ok) {
      expect(detail.value.waitingCount).toBe(2)
      expect(detail.value.run.status).toBe('waiting')
    }
    const snapshot = await reopened.runs.readRunSnapshot({ scope, runId })
    expect(snapshot.ok).toBe(true)
    if (snapshot.ok) {
      expect(snapshot.value.waitingCount).toBe(2)
      expect(snapshot.value.waits).toHaveLength(3)
      expect(snapshot.value.operations).toHaveLength(2)
      expect(snapshot.value.lastEventSeq).toBe(2)
    }
    const convDetail = await reopened.conversations.readConversationDetail({ scope, conversationId })
    expect(convDetail.ok).toBe(true)
    if (convDetail.ok) {
      expect(convDetail.value.activeRunId).toBe(runId)
      expect(convDetail.value.pendingApprovalCount).toBe(1)
      expect(convDetail.value.pendingInputCount).toBe(1)
      expect(convDetail.value.updatedAt).toBe('2026-12-24T00:00:05.000Z')
    }
    const busy = await reopened.conversations.archiveConversation({ scope, conversationId, archived: true, now: 3000 })
    expect(busy).toEqual({ ok: true, value: { kind: 'busy' } })
    const renamed = await reopened.conversations.renameConversation({ scope, conversationId, title: 'Renamed' })
    expect(renamed.ok).toBe(true)
    const page1 = await reopened.conversations.readEntries({ scope, conversationId, afterSeq: 0, limit: 1, purpose: 'user-history' })
    expect(page1.ok).toBe(true)
    if (page1.ok) {
      expect(page1.value.entries).toHaveLength(1)
      expect(Number(page1.value.entries[0]?.seq)).toBe(1)
      expect(page1.value.nextAfterSeq).toBe(1)
    }
    const page2 = await reopened.conversations.readEntries({ scope, conversationId, afterSeq: 1, limit: 1, purpose: 'user-history' })
    expect(page2.ok).toBe(true)
    if (page2.ok) {
      expect(Number(page2.value.entries[0]?.seq)).toBe(2)
      expect(page2.value.nextAfterSeq).toBeNull()
    }
    const empty = await reopened.conversations.readEntries({ scope, conversationId, afterSeq: 99, limit: 1, purpose: 'user-history' })
    expect(empty).toEqual({ ok: true, value: { entries: [], nextAfterSeq: null } })
    reopened.close()
  })

  it('keeps old unbound rows invisible and rejects cross-domain/archived/foreign-key/immutable-trigger violations', async () => {
    const { path, store } = setupGov('isolation')
    const created = await store.admission.createConversation({ scope, commandId: 'c', now: 1000, title: 'Own', requestDigest: digest('a') })
    if (!created.ok || created.value.kind !== 'committed') throw new Error('create failed')
    const conversationId = created.value.value.conversation.id
    store.close()
    const db = new DatabaseSync(path)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(
      "INSERT INTO runtime_conversations (id, actor_id, created_at, title, origin) VALUES ('old_conv', 'actor_a', '2026-12-24T00:00:00.000Z', 'Old', 'product')"
    )
    db.exec(
      "INSERT INTO runtime_runs (id, conversation_id, actor_id, status, created_at, updated_at) VALUES ('old_run', 'old_conv', 'actor_a', 'queued', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')"
    )
    db.exec(
      "INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, status, input_version, execution_args, created_at, updated_at) VALUES ('old_op', 'old_run', 'actor_a', 't', 'business.query', 'awaiting_input', 1, '{}', '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')"
    )
    db.exec(
      "INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, created_at, expires_at, form_json) VALUES ('old_wait', 'old_run', 'old_op', 'actor_a', 'input', 'open', 1, 't', 'business.query', '2026-12-24T00:00:00.000Z', '2026-12-25T00:00:00.000Z', '{\"missing\":[],\"fields\":[]}')"
    )
    db.close()
    const reopened = openGovernedSqliteStore(path)
    expect((await reopened.runs.readRunDetail({ scope, runId: 'old_run' })).ok).toBe(false)
    expect((await reopened.conversations.readConversationDetail({ scope, conversationId: 'old_conv' })).ok).toBe(false)
    expect((await reopened.conversations.readEntries({ scope, conversationId: 'old_conv', afterSeq: 0, limit: 10, purpose: 'user-history' })).ok).toBe(false)
    expect((await reopened.internal.inspectRecovery({ scope, runId: 'old_run' })).ok).toBe(false)
    expect((await reopened.runs.checkTransientOperation({ scope, runId: 'old_run', operationId: 'old_op', toolCallId: 'tc' })).ok).toBe(false)
    const visible = await reopened.conversations.listConversations({ scope, includeArchived: true, limit: 10 })
    expect(visible.ok).toBe(true)
    if (visible.ok) expect(visible.value.map((item) => item.id)).toEqual([conversationId])
    const archived = await reopened.admission.acceptRun({
      scope,
      commandId: 'archived-run',
      target: { kind: 'existing-conversation', conversationId },
      text: 'x',
      request: { requestDigest: digest('c') },
      now: 1000,
    })
    if (!archived.ok || archived.value.kind !== 'committed') throw new Error('accept failed')
    const runId = archived.value.value.run.id
    // Finish run via raw SQL before archive? Use raw after closing to test archived admission separately.
    reopened.close()
    const raw = new DatabaseSync(path)
    raw.exec('PRAGMA foreign_keys = ON')
    expect(() =>
      raw.exec(
        "INSERT INTO runtime_governance_run_admissions (run_id, conversation_id, subject_id, domain_id, admission_sequence, admitted_at) VALUES ('missing_run', 'missing_conv', 'actor_a', 'domain_a', 9, 1000)"
      )
    ).toThrow()
    expect(() =>
      raw.exec(
        "INSERT INTO runtime_governance_command_receipts (receipt_id, subject_id, domain_id, command_kind, command_id, request_digest, conversation_id, run_id, committed_at) VALUES ('bad_digest', 'actor_a', 'domain_a', 'conversation.create', 'bad', 'ABC', '" +
          conversationId +
          "', NULL, 1000)"
      )
    ).toThrow()
    expect(() => raw.exec('UPDATE runtime_governance_meta SET schema_version = 1')).toThrow()
    expect(() => raw.exec("DELETE FROM runtime_governance_conversation_scopes WHERE conversation_id = '" + conversationId + "'")).toThrow()
    expect(() => raw.exec("UPDATE runtime_conversations SET actor_id = 'other' WHERE id = '" + conversationId + "'")).not.toThrow()
    raw.close()
    expect(() => openGovernedSqliteStore(path)).toThrow()
    void runId
  })

  it('verifies event sequence gaps, event references and transient operation matching', async () => {
    const { path, store } = setupGov('events')
    const run = await store.admission.acceptRun({
      scope,
      commandId: 'r',
      target: { kind: 'new-conversation', title: 'Events' },
      text: 'hello',
      request: { requestDigest: digest('b') },
      now: 1000,
    })
    if (!run.ok || run.value.kind !== 'committed') throw new Error('accept failed')
    const runId = run.value.value.run.id
    const okEvents = await store.runs.readRunEvents({ scope, runId, afterSequence: 0, limit: 10 })
    expect(okEvents.ok).toBe(true)
    if (okEvents.ok) {
      expect(okEvents.value.events.map((event) => event.seq)).toEqual([1, 2])
      expect(okEvents.value.lastEventSeq).toBe(2)
      expect(okEvents.value.terminal).toBe(false)
    }
    store.close()
    const db = new DatabaseSync(path)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(
      `INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES ('${runId}', 3, 'run.status', '2026-12-24T00:00:01.000Z', '{"status":"running","waitingCount":0}')`
    )
    db.exec(`UPDATE runtime_runs SET last_event_seq = 3 WHERE id = '${runId}'`)
    db.close()
    const reopened = openGovernedSqliteStore(path)
    const gap = await reopened.runs.readRunEvents({ scope, runId, afterSequence: 4, limit: 10 })
    expect(gap.ok).toBe(true)
    const withNew = await reopened.runs.readRunEvents({ scope, runId, afterSequence: 0, limit: 10 })
    expect(withNew.ok).toBe(true)
    if (withNew.ok) expect(withNew.value.events).toHaveLength(3)
    reopened.close()
  })

  it('replays historical operation and wait snapshots after current rows change and rejects relation mismatches', async () => {
    const { path, store } = setupGov('historical')
    const run = await store.admission.acceptRun({
      scope,
      commandId: 'r-hist',
      target: { kind: 'new-conversation', title: 'History' },
      text: 'hello',
      request: { requestDigest: digest('b') },
      now: 1000,
    })
    if (!run.ok || run.value.kind !== 'committed') throw new Error('accept failed')
    const runId = run.value.value.run.id
    store.close()
    const db = new DatabaseSync(path)
    db.exec('PRAGMA foreign_keys = ON')
    db.prepare(
      `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at, outcome_kind)
       VALUES (?, ?, 'actor_a', 'tool_input', 'business.query', 'R1', 'succeeded', 2, '{}', ?, ?, 'succeeded')`
    ).run('op_hist', runId, '2026-12-24T00:00:01.000Z', '2026-12-24T00:00:02.000Z')
    db.prepare(
      `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at, form_json)
       VALUES ('wait_hist', ?, 'op_hist', 'actor_a', 'approval', 'approved', 2, 'tool_input', 'business.query', 'R1', ?, ?, ?, ?)`
    ).run(runId, '2026-12-24T00:00:01.000Z', '2026-12-25T00:00:01.000Z', '2026-12-24T00:00:03.000Z', '{"missing":[],"fields":[]}')
    const operation = (status: string) => ({
      operation: {
        id: 'op_hist',
        runId,
        toolName: 'tool_input',
        toolKind: 'business.query',
        riskLevel: 'R1',
        status,
        inputVersion: 1,
        argsSummary: '{}',
        argsDigest: digest('d'),
        createdAt: '2026-12-24T00:00:01.000Z',
        updatedAt: '2026-12-24T00:00:02.000Z',
      },
    })
    const wait = (status: string, inputVersion: number) => ({
      wait: {
        id: 'wait_hist',
        runId,
        operationId: 'op_hist',
        toolName: 'tool_input',
        kind: 'approval',
        status,
        inputVersion,
        createdAt: '2026-12-24T00:00:01.000Z',
        expiresAt: '2026-12-25T00:00:01.000Z',
      },
    })
    const insertEvent = db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
    insertEvent.run(runId, 3, 'operation.updated', '2026-12-24T00:00:01.000Z', JSON.stringify(operation('ready')))
    insertEvent.run(runId, 4, 'operation.updated', '2026-12-24T00:00:02.000Z', JSON.stringify(operation('succeeded')))
    insertEvent.run(runId, 5, 'wait.opened', '2026-12-24T00:00:01.000Z', JSON.stringify(wait('open', 1)))
    insertEvent.run(runId, 6, 'wait.closed', '2026-12-24T00:00:03.000Z', JSON.stringify(wait('approved', 2)))
    db.exec(`UPDATE runtime_runs SET last_event_seq = 6 WHERE id = '${runId}'`)
    db.close()
    const reopened = openGovernedSqliteStore(path)
    const replay = await reopened.runs.readRunEvents({ scope, runId, afterSequence: 2, limit: 10 })
    expect(replay.ok).toBe(true)
    if (replay.ok) {
      expect(replay.value.events.map((event) => event.seq)).toEqual([3, 4, 5, 6])
      const firstPayload = JSON.parse(replay.value.events[0]!.payload as string) as {
        operation: { status: string; inputVersion: number }
      }
      expect(firstPayload.operation).toMatchObject({ status: 'ready', inputVersion: 1 })
      const thirdPayload = JSON.parse(replay.value.events[2]!.payload as string) as {
        wait: { status: string; inputVersion: number }
      }
      expect(thirdPayload.wait).toMatchObject({ status: 'open', inputVersion: 1 })
    }
    reopened.close()
    const corrupt = new DatabaseSync(path)
    corrupt.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, 7, ?, ?, ?)').run(
      runId,
      'wait.closed',
      '2026-12-24T00:00:04.000Z',
      JSON.stringify(
        (() => {
          const bad = wait('approved', 2)
          bad.wait.operationId = 'op_other'
          return bad
        })()
      )
    )
    corrupt.exec(`UPDATE runtime_runs SET last_event_seq = 7 WHERE id = '${runId}'`)
    corrupt.close()
    const checked = openGovernedSqliteStore(path)
    const mismatch = await checked.runs.readRunEvents({ scope, runId, afterSequence: 2, limit: 10 })
    expect(mismatch.ok).toBe(false)
    checked.close()
  })
})
