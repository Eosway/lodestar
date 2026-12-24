import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { PersistenceError, openSqliteStore } from '../../src/sqlite/index.js'

const T0 = '2026-12-24T00:00:00.000Z'
const T1 = '2026-12-24T00:01:00.000Z'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-10b-tx-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('P02-10b SQLite transaction, notification and read boundaries', () => {
  it('rolls back a real SQLite failure after an earlier write and notifies only after outermost COMMIT', () => {
    const path = tempDbPath('rollback')
    const store = openSqliteStore(path)
    const notifications: Array<{ actorId: string; runId: string; lastSeq: number }> = []
    const unsubscribe = store.subscribeEventsCommitted((actorId, runId, lastSeq) => notifications.push({ actorId, runId, lastSeq }))

    expect(() =>
      store.write(() => {
        store.sql_createConversation_1327_run('conv_fail', 'actor_tx', T0, 'Fail')
        store.sql_createRun_1426_run('run_fail', 'conv_fail', 'actor_tx', T0, T0)
        store.appendRunEvent('run_fail', 'run.status', T0, { status: 'queued', waitingCount: 0 })
        throw new Error('injected rollback')
      })
    ).toThrowError('injected rollback')
    expect(notifications).toEqual([])
    store.close()

    const raw = new DatabaseSync(path)
    try {
      expect(raw.prepare('SELECT id FROM runtime_conversations WHERE id = ?').get('conv_fail')).toBeUndefined()
      expect(raw.prepare('SELECT id FROM runtime_runs WHERE id = ?').get('run_fail')).toBeUndefined()
      expect(raw.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get('run_fail')).toEqual({ count: 0 })
    } finally {
      raw.close()
    }

    const committed = openSqliteStore(path)
    const committedNotifications: Array<{ actorId: string; runId: string; lastSeq: number }> = []
    const stop = committed.subscribeEventsCommitted((actorId, runId, lastSeq) => committedNotifications.push({ actorId, runId, lastSeq }))
    committed.write(() => {
      committed.sql_createConversation_1327_run('conv_ok', 'actor_ok', T0, 'OK')
      committed.sql_createRun_1426_run('run_ok', 'conv_ok', 'actor_ok', T0, T0)
      expect(committed.appendRunEvent('run_ok', 'run.status', T0, { status: 'queued', waitingCount: 0 }).seq).toBe(1)
      // Nested write joins the outer transaction; notification is suppressed until outer COMMIT.
      committed.write(() => {
        expect(committed.appendRunEvent('run_ok', 'run.status', T1, { status: 'running', waitingCount: 0 }).seq).toBe(2)
      })
      expect(committedNotifications).toEqual([])
    })
    expect(committedNotifications).toEqual([{ actorId: 'actor_ok', runId: 'run_ok', lastSeq: 2 }])
    stop()
    unsubscribe()
    committed.close()
    const after = new DatabaseSync(path)
    try {
      expect(after.prepare('SELECT last_event_seq FROM runtime_runs WHERE id = ?').get('run_ok')).toEqual({ last_event_seq: 2 })
      expect(after.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get('run_ok')).toEqual({ count: 2 })
    } finally {
      after.close()
    }
  })

  it('rolls back the whole batch on a real UNIQUE constraint conflict and keeps errors free of credential canaries', () => {
    const path = tempDbPath('unique')
    const store = openSqliteStore(path)
    store.write(() => {
      store.sql_createConversation_1327_run('conv_unique', 'actor_unique', T0, 'Seed')
      store.sql_createRun_1426_run('run_unique', 'conv_unique', 'actor_unique', T0, T0)
    })
    store.close()

    const canary = 'token-canary-9472'
    const raw = new DatabaseSync(path)
    try {
      raw
        .prepare(
          `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
         VALUES ('op_canary','run_unique','actor_unique','query','business.query','R0','ready',1,?,?,?)`
        )
        .run(JSON.stringify({ token: canary }), T0, T0)
    } finally {
      raw.close()
    }

    const store2 = openSqliteStore(path)
    let caught: unknown
    try {
      store2.write(() => {
        store2.sql_createConversation_1327_run('conv_new', 'actor_unique', T0, 'New')
        store2.sql_createConversation_1327_run('conv_unique', 'actor_unique', T0, 'Duplicate')
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeDefined()
    expect(String((caught as Error).message)).not.toContain(canary)
    store2.close()
    const check = new DatabaseSync(path)
    try {
      expect(check.prepare('SELECT id FROM runtime_conversations WHERE id = ?').get('conv_new')).toBeUndefined()
      expect(check.prepare('SELECT id FROM runtime_conversations WHERE id = ?').get('conv_unique')).toBeDefined()
      // The canary only exists in the internal execution_args column, never in error text.
      const op = check.prepare('SELECT execution_args FROM runtime_operations WHERE id = ?').get('op_canary') as { execution_args: string }
      expect(op.execution_args).toContain(canary)
    } finally {
      check.close()
    }
  })

  it('detects event sequence gaps, throws neutral PersistenceError and performs no partial event write', () => {
    const path = tempDbPath('gap')
    const store = openSqliteStore(path)
    store.write(() => {
      store.sql_createConversation_1327_run('conv_gap', 'actor_gap', T0, 'Gap')
      store.sql_createRun_1426_run('run_gap', 'conv_gap', 'actor_gap', T0, T0)
      store.appendRunEvent('run_gap', 'run.status', T0, { status: 'queued', waitingCount: 0 })
    })
    store.close()
    const raw = new DatabaseSync(path)
    try {
      raw.prepare('UPDATE runtime_runs SET last_event_seq = 9 WHERE id = ?').run('run_gap')
    } finally {
      raw.close()
    }
    const reopened = openSqliteStore(path)
    const notifications: number[] = []
    reopened.subscribeEventsCommitted((_actorId, _runId, lastSeq) => notifications.push(lastSeq))
    let caught: unknown
    try {
      reopened.write(() => {
        reopened.appendRunEvent('run_gap', 'run.status', T1, { status: 'running', waitingCount: 0 })
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PersistenceError)
    expect((caught as PersistenceError).code).toBe('event_sequence_gap')
    expect(notifications).toEqual([])
    reopened.close()
    const check = new DatabaseSync(path)
    try {
      expect(check.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get('run_gap')).toEqual({ count: 1 })
      expect(check.prepare('SELECT last_event_seq FROM runtime_runs WHERE id = ?').get('run_gap')).toEqual({ last_event_seq: 9 })
    } finally {
      check.close()
    }
  })

  it('provides read-page/snapshot access over the same connection and cancels subscriptions cleanly', () => {
    const path = tempDbPath('read')
    const store = openSqliteStore(path)
    store.write(() => {
      store.sql_createConversation_1327_run('conv_read', 'actor_read', T0, 'Read')
      store.sql_createRun_1426_run('run_read', 'conv_read', 'actor_read', T0, T0)
      store.appendRunEvent('run_read', 'run.status', T0, { status: 'queued', waitingCount: 0 })
    })
    const seen = store.read(() => {
      const run = store.sql_rawOwnedRun_1075_get('run_read') as { id: string; actor_id: string; status: string }
      const checkpoint = store.read(() => store.sql_readCheckpointRow_1958_get('run_read') as { checkpoint_phase: string | null; checkpoint_revision: number })
      return { run, checkpoint }
    })
    expect(seen.run).toMatchObject({ id: 'run_read', actor_id: 'actor_read', status: 'queued' })
    expect(Number(seen.checkpoint.checkpoint_revision)).toBe(1)
    let calls = 0
    const unsubscribe = store.subscribeEventsCommitted(() => {
      calls += 1
    })
    unsubscribe()
    store.write(() => {
      store.appendRunEvent('run_read', 'run.status', T1, { status: 'running', waitingCount: 0 })
    })
    expect(calls).toBe(0)
    store.close()
  })
})
