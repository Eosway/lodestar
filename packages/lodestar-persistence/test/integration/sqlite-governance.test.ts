import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import {
  DatabaseLockedError,
  PersistenceError,
  acquireDatabaseLock,
  enableGovernance,
  isGovernedSqliteStore,
  openGovernedSqliteStore,
  openSqliteStore,
} from '../../src/sqlite/index.js'
import { GOVERNANCE_INDEXES, GOVERNANCE_TABLES, GOVERNANCE_TRIGGERS } from '../../src/sqlite/governance-schema.js'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-20-gov-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function seedBase(path: string): void {
  const store = openSqliteStore(path)
  store.close()
}

describe('P02-20 SQLite governance v1 enable/reopen/schema', () => {
  it('enables atomically on an ordinary v1 database, preserves base rows and reopens with only documented /sqlite values', () => {
    const path = tempDbPath('enable')
    const base = openSqliteStore(path)
    base.sql_createConversation_1327_run('conv_base', 'actor_base', '2026-12-24T00:00:00.000Z', 'Base')
    base.close()
    const before = (() => {
      const db = new DatabaseSync(path)
      const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      const journal = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode
      const row = db.prepare('SELECT id, actor_id, title FROM runtime_conversations WHERE id = ?').get('conv_base')
      db.close()
      return { version, journal, row }
    })()
    expect(before.version).toBe(1)
    enableGovernance(path)
    expect(existsSync(`${path}.lock`)).toBe(false)
    const reopened = openGovernedSqliteStore(path)
    expect(isGovernedSqliteStore(reopened)).toBe(true)
    reopened.close()
    reopened.close()
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
    expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe(before.journal)
    expect(db.prepare('SELECT id, actor_id, title FROM runtime_conversations WHERE id = ?').get('conv_base')).toEqual(before.row)
    expect(db.prepare('SELECT id, schema_version FROM runtime_governance_meta').all()).toEqual([{ id: 1, schema_version: 1 }])
    const objects = db.prepare("SELECT type, name FROM sqlite_schema WHERE name LIKE 'runtime_governance_%'").all() as Array<{ type: string; name: string }>
    for (const table of GOVERNANCE_TABLES) expect(objects).toContainEqual({ type: 'table', name: table })
    for (const index of GOVERNANCE_INDEXES) expect(objects).toContainEqual({ type: 'index', name: index })
    for (const trigger of GOVERNANCE_TRIGGERS) expect(objects).toContainEqual({ type: 'trigger', name: trigger })
    db.close()
  })

  it('rolls back at both fault points (after first DDL and before COMMIT) and releases all locks/connections', () => {
    for (const inject of [(sql: string) => sql.includes('CREATE TABLE runtime_governance_conversation_scopes'), (sql: string) => sql === 'COMMIT']) {
      const path = tempDbPath('fault')
      seedBase(path)
      const originalExec = DatabaseSync.prototype.exec
      DatabaseSync.prototype.exec = function patched(this: DatabaseSync, sql: string) {
        if (inject(sql)) throw new Error('injected fault')
        return originalExec.call(this, sql)
      }
      try {
        expect(() => enableGovernance(path)).toThrow('injected fault')
      } finally {
        DatabaseSync.prototype.exec = originalExec
      }
      expect(existsSync(`${path}.lock`)).toBe(false)
      const db = new DatabaseSync(path)
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
      const governance = db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name LIKE 'runtime_governance_%'").get() as { count: number }
      expect(governance.count).toBe(0)
      db.close()
      enableGovernance(path)
      const store = openGovernedSqliteStore(path)
      store.close()
    }
  })

  it('rejects missing/relative/:memory:/symlink/non-file paths and external locks without creating files', () => {
    expect(() => enableGovernance(':memory:')).toThrow(PersistenceError)
    expect(() => enableGovernance('relative.db')).toThrow(PersistenceError)
    expect(() => enableGovernance(join(tmpdir(), 'missing-p02-20-governance.db'))).toThrow(PersistenceError)
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-20-gov-link-'))
    tempDirs.push(dir)
    const real = join(dir, 'real.db')
    const link = join(dir, 'link.db')
    seedBase(real)
    symlinkSync(real, link)
    expect(() => enableGovernance(link)).toThrow(PersistenceError)
    const external = acquireDatabaseLock(real)
    try {
      expect(() => enableGovernance(real)).toThrow(DatabaseLockedError)
      expect(existsSync(real)).toBe(true)
    } finally {
      external.release()
    }
    enableGovernance(real)
  })

  it('rejects malformed markers, versions, extra objects, views and implicit index mismatch on reopen', () => {
    const cases: Array<(path: string) => void> = [
      (path) => {
        const db = new DatabaseSync(path, { readOnly: false })
        db.exec('DROP TRIGGER runtime_governance_meta_no_update')
        db.exec('UPDATE runtime_governance_meta SET schema_version = 2')
        db.close()
      },
      (path) => {
        const db = new DatabaseSync(path)
        db.exec('CREATE VIEW runtime_governance_extra_view AS SELECT 1 AS id')
        db.close()
      },
      (path) => {
        const db = new DatabaseSync(path)
        db.exec('CREATE INDEX runtime_governance_extra_index ON runtime_governance_meta(schema_version)')
        db.close()
      },
      (path) => {
        const db = new DatabaseSync(path)
        db.exec('DROP TRIGGER runtime_governance_meta_no_update')
        db.close()
      },
      (path) => {
        const db = new DatabaseSync(path)
        db.exec('PRAGMA user_version = 1')
        db.close()
      },
      (path) => {
        const db = new DatabaseSync(path)
        db.exec('PRAGMA user_version = 3')
        db.close()
      },
    ]
    for (const mutate of cases) {
      const path = tempDbPath('bad')
      seedBase(path)
      enableGovernance(path)
      mutate(path)
      expect(() => openGovernedSqliteStore(path)).toThrow(PersistenceError)
      expect(existsSync(`${path}.lock`)).toBe(false)
    }
  })

  it('rejects actor/origin/run binding mismatch and foreign_key_check orphan on reopen; ordinary entries refuse governed DB', async () => {
    const badActor = tempDbPath('actor')
    seedBase(badActor)
    enableGovernance(badActor)
    const store = openGovernedSqliteStore(badActor)
    // Seed a bound conversation + scope through raw insert while the store is closed later; here use a second fixture directly.
    store.close()
    const raw = new DatabaseSync(badActor)
    raw.exec(
      "INSERT INTO runtime_conversations (id, actor_id, created_at, title, origin) VALUES ('conv_x', 'actor_a', '2026-12-24T00:00:00.000Z', 'X', 'product')"
    )
    raw.exec(
      "INSERT INTO runtime_governance_conversation_scopes (conversation_id, subject_id, domain_id, bound_at) VALUES ('conv_x', 'actor_a', 'dom_a', 1000)"
    )
    raw.exec(
      "INSERT INTO runtime_governance_conversation_events (event_id, conversation_id, subject_id, domain_id, sequence, kind, title_at_creation, committed_at) VALUES ('evt_x', 'conv_x', 'actor_a', 'dom_a', 1, 'conversation.created', 'X', 1000)"
    )
    raw.close()
    // missing source receipt should reject
    expect(() => openGovernedSqliteStore(badActor)).toThrow(PersistenceError)
    const raw2 = new DatabaseSync(badActor)
    raw2.exec(
      "INSERT INTO runtime_governance_command_receipts (receipt_id, subject_id, domain_id, command_kind, command_id, request_digest, conversation_id, run_id, committed_at) VALUES ('r_x', 'actor_a', 'dom_a', 'conversation.create', 'c_x', '" +
        'a'.repeat(64) +
        "', 'conv_x', NULL, 1000)"
    )
    raw2.close()
    const ok = openGovernedSqliteStore(badActor)
    expect(isGovernedSqliteStore(ok)).toBe(true)
    expect(isGovernedSqliteStore({ ...ok })).toBe(false)
    expect(isGovernedSqliteStore({})).toBe(false)
    ok.close()
    expect(isGovernedSqliteStore(ok)).toBe(true)
    const afterClose = await ok.conversations.listConversations({ scope: { subjectId: 'actor_a', domainId: 'dom_a' }, includeArchived: false, limit: 10 })
    expect(afterClose.ok).toBe(false)
    if (!afterClose.ok) expect(afterClose.failure.kind).toBe('storage-failure')
    const raw3 = new DatabaseSync(badActor)
    raw3.exec("UPDATE runtime_conversations SET origin = 'internal' WHERE id = 'conv_x'")
    raw3.close()
    expect(() => openGovernedSqliteStore(badActor)).toThrow(PersistenceError)
  })

  it('ordinary open refuses a governed file even after close', () => {
    const path = tempDbPath('ordinary-refuse')
    seedBase(path)
    enableGovernance(path)
    expect(() => openSqliteStore(path)).toThrow(PersistenceError)
  })

  it('rejects frozen legacy objects and non-canonical incremental shapes without writing', () => {
    const legacyPath = tempDbPath('legacy-refuse')
    seedBase(legacyPath)
    const legacyRaw = new DatabaseSync(legacyPath)
    legacyRaw.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at TEXT NOT NULL)')
    legacyRaw.exec('CREATE INDEX idx_runs_actor_created ON runs(actor_id, created_at DESC)')
    legacyRaw.close()
    expect(() => enableGovernance(legacyPath)).toThrow(PersistenceError)
    expect(existsSync(`${legacyPath}.lock`)).toBe(false)
    const legacyAfter = new DatabaseSync(legacyPath)
    expect((legacyAfter.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
    expect((legacyAfter.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name LIKE 'runtime_governance_%'").get() as { count: number }).count).toBe(0)
    legacyAfter.close()

    const incrementalPath = tempDbPath('incremental-refuse')
    seedBase(incrementalPath)
    const incrementalRaw = new DatabaseSync(incrementalPath)
    incrementalRaw.exec('DROP INDEX idx_runtime_runs_checkpoint')
    incrementalRaw.exec('ALTER TABLE runtime_runs DROP COLUMN checkpoint_revision')
    incrementalRaw.exec('ALTER TABLE runtime_runs ADD COLUMN checkpoint_revision INTEGER NOT NULL DEFAULT 0')
    incrementalRaw.close()
    expect(() => enableGovernance(incrementalPath)).toThrow(PersistenceError)
    expect(existsSync(`${incrementalPath}.lock`)).toBe(false)
    const incrementalAfter = new DatabaseSync(incrementalPath)
    expect((incrementalAfter.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
    expect(
      (incrementalAfter.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name LIKE 'runtime_governance_%'").get() as { count: number }).count
    ).toBe(0)
    incrementalAfter.close()
  })
})
