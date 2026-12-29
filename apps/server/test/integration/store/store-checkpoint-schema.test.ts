import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { bootstrap } from '../../support/integration/legacy-assembly/bootstrap.js'
import type { EnvSource } from '../../../src/env/index.js'
import { openRuntimeStore, RUNTIME_SCHEMA_VERSION } from '../../../src/store/index.js'
import { RUNTIME_INDEXES, RUNTIME_TABLES, RUNTIME_TRIGGERS } from '../../../src/store/runtime/schema.js'
import { createLegacySchema } from '../../support/integration/legacy-db.js'
import { createV040RuntimeSchema } from '../../support/integration/runtime-legacy-schema.js'

const ACTOR = 'actor_a04_schema'
const T0 = '2026-12-23T05:00:00.000Z'
const T1 = '2026-12-23T05:00:01.000Z'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-a04-schema-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function columns(db: DatabaseSync, table: string): Map<string, { type: string; notnull: number; dflt: string | null }> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>
  return new Map(rows.map((row) => [row.name, { type: row.type.toUpperCase(), notnull: Number(row.notnull), dflt: row.dflt_value }]))
}

function runtimeObjects(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT type || ':' || name AS item FROM sqlite_master WHERE type IN ('table','index','trigger') AND name LIKE '%runtime%' ORDER BY type, name")
      .all() as unknown as { item: string }[]
  ).map((row) => row.item)
}

function assertCheckpointShape(db: DatabaseSync): void {
  const cols = columns(db, 'runtime_runs')
  expect(cols.get('checkpoint_phase')).toEqual({ type: 'TEXT', notnull: 0, dflt: null })
  expect(cols.get('checkpoint_revision')).toEqual({ type: 'INTEGER', notnull: 1, dflt: '0' })
  const indexRow = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_runtime_runs_checkpoint'").get()
  expect(indexRow).toBeDefined()
  const listed = db.prepare('PRAGMA index_list(runtime_runs)').all() as unknown as { name: string; unique: number; partial: number }[]
  const entry = listed.find((row) => row.name === 'idx_runtime_runs_checkpoint')
  expect(entry).toMatchObject({ unique: 0, partial: 0 })
  const info = (db.prepare('PRAGMA index_info(idx_runtime_runs_checkpoint)').all() as unknown as { name: string }[]).map((row) => row.name)
  expect(info).toEqual(['checkpoint_phase', 'checkpoint_revision'])
  for (const table of RUNTIME_TABLES) expect(runtimeObjects(db)).toContain(`table:${table}`)
  for (const index of RUNTIME_INDEXES) expect(runtimeObjects(db)).toContain(`index:${index}`)
  for (const trigger of RUNTIME_TRIGGERS) expect(runtimeObjects(db)).toContain(`trigger:${trigger}`)
}

function openTwice(path: string): { first: string[]; second: string[] } {
  const store1 = openRuntimeStore(path)
  store1.close()
  const db = new DatabaseSync(path)
  let first: string[]
  try {
    assertCheckpointShape(db)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
    first = runtimeObjects(db)
  } finally {
    db.close()
  }
  const store2 = openRuntimeStore(path)
  store2.close()
  const db2 = new DatabaseSync(path)
  try {
    assertCheckpointShape(db2)
    return { first, second: runtimeObjects(db2) }
  } finally {
    db2.close()
  }
}

function makeMigratedV1WithoutCheckpoint(path: string): { runId: string; rowid: number } {
  const store = openRuntimeStore(path)
  store.createConversation(ACTOR, { id: 'conv_pre', title: 'pre', createdAt: T0 })
  store.createRun(ACTOR, { id: 'run_pre', conversationId: 'conv_pre', createdAt: T0 })
  store.updateRunStatus(ACTOR, 'run_pre', { status: 'completed', at: T1, answer: 'old answer' })
  store.close()
  const db = new DatabaseSync(path)
  try {
    const rowid = Number((db.prepare("SELECT rowid AS r FROM runtime_runs WHERE id = 'run_pre'").get() as { r: number }).r)
    db.exec('DROP INDEX idx_runtime_runs_checkpoint')
    db.exec('ALTER TABLE runtime_runs DROP COLUMN checkpoint_revision')
    db.exec('ALTER TABLE runtime_runs DROP COLUMN checkpoint_phase')
    expect(columns(db, 'runtime_runs').has('checkpoint_phase')).toBe(false)
    return { runId: 'run_pre', rowid }
  } finally {
    db.close()
  }
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://127.0.0.1:1',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://127.0.0.1:1',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: 'gpt-a04-scripted',
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: 'A04 Actor',
  ACTOR_PERMISSIONS: 'alarm:read,alarm:write',
}

describe('A04-2 checkpoint schema migration (additive, same user_version)', () => {
  it('M1: opens empty, v0 legacy, v1-without-checkpoint, missing-column/index copies twice with preserved rows and rowids', () => {
    // 1) fresh empty DB
    const fresh = tempDbPath('fresh')
    const freshResult = openTwice(fresh)
    expect(freshResult.second).toEqual(freshResult.first)

    // 2) historical v0 (0.4.0 legacy schema + runtime v0 schema)
    const v0Path = tempDbPath('v0')
    const v0 = new DatabaseSync(v0Path)
    try {
      createLegacySchema(v0)
      v0.prepare('INSERT INTO runs (id, actor_id, status, created_at) VALUES (?, ?, ?, ?)').run('legacy_run', ACTOR, 'Completed', T0)
      createV040RuntimeSchema(v0)
      v0.prepare(
        `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, answer, started_at, ended_at, created_at, updated_at)
         VALUES ('run_v0_active', NULL, ?, 'running', 0, NULL, ?, NULL, ?, ?)`
      ).run(ACTOR, T0, T0, T0)
      v0.prepare(
        `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, answer, started_at, ended_at, created_at, updated_at)
         VALUES ('run_v0_done', NULL, ?, 'completed', 0, 'legacy answer', ?, ?, ?, ?)`
      ).run(ACTOR, T0, T1, T0, T1)
      expect((v0.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(0)
      const beforeRowids = v0.prepare('SELECT id, rowid AS r, status, answer FROM runtime_runs ORDER BY rowid').all() as unknown as {
        id: string
        r: number
        status: string
        answer: string | null
      }[]
      const beforeLegacy = v0.prepare('SELECT * FROM runs ORDER BY rowid').all()
      v0.close()
      const v0Result = openTwice(v0Path)
      expect(v0Result.second).toEqual(v0Result.first)
      const v0AfterDb = new DatabaseSync(v0Path)
      try {
        const after = v0AfterDb
          .prepare('SELECT id, rowid AS r, status, answer, checkpoint_phase AS phase, checkpoint_revision AS rev FROM runtime_runs ORDER BY rowid')
          .all() as unknown as Array<{ id: string; r: number; status: string; answer: string | null; phase: string | null; rev: number }>
        expect(after.map((row) => ({ id: row.id, r: Number(row.r), status: row.status, answer: row.answer }))).toEqual(beforeRowids)
        for (const row of after) {
          expect(row.phase).toBeNull()
          expect(Number(row.rev)).toBe(0)
        }
        expect(v0AfterDb.prepare('SELECT * FROM runs ORDER BY rowid').all()).toEqual(beforeLegacy)
        expect((v0AfterDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(RUNTIME_SCHEMA_VERSION)
      } finally {
        v0AfterDb.close()
      }
    } catch (error) {
      try {
        v0.close()
      } catch {
        // ignore
      }
      throw error
    }

    // 3) current v1 without checkpoint columns (derived) + old terminal row preserved
    const v1Path = tempDbPath('v1')
    const v1 = makeMigratedV1WithoutCheckpoint(v1Path)
    const v1Before = new DatabaseSync(v1Path)
    let v1Facts: unknown
    try {
      v1Facts = v1Before.prepare('SELECT id, rowid AS r, status, answer, updated_at FROM runtime_runs WHERE id = ?').get(v1.runId)
    } finally {
      v1Before.close()
    }
    const v1Result = openTwice(v1Path)
    expect(v1Result.second).toEqual(v1Result.first)
    const v1AfterDb = new DatabaseSync(v1Path)
    try {
      expect(v1AfterDb.prepare('SELECT id, rowid AS r, status, answer, updated_at FROM runtime_runs WHERE id = ?').get(v1.runId)).toEqual(v1Facts)
      expect(v1AfterDb.prepare('SELECT checkpoint_phase AS p, checkpoint_revision AS r FROM runtime_runs WHERE id = ?').get(v1.runId)).toEqual({
        p: null,
        r: 0,
      })
    } finally {
      v1AfterDb.close()
    }

    // 4) missing one column / missing index only copies
    for (const variant of ['missing-column', 'missing-index'] as const) {
      const path = tempDbPath(variant)
      makeMigratedV1WithoutCheckpoint(path)
      const db = new DatabaseSync(path)
      try {
        db.exec('ALTER TABLE runtime_runs ADD COLUMN checkpoint_phase TEXT')
        if (variant === 'missing-index') db.exec('ALTER TABLE runtime_runs ADD COLUMN checkpoint_revision INTEGER NOT NULL DEFAULT 0')
      } finally {
        db.close()
      }
      const result = openTwice(path)
      expect(result.second).toEqual(result.first)
    }
  })

  it('M2: rolls back checkpoint DDL when a dependent index fails shape verification, releases the lock, and blocks bootstrap before listen', async () => {
    const path = tempDbPath('conflict-index')
    makeMigratedV1WithoutCheckpoint(path)
    const corrupt = new DatabaseSync(path)
    try {
      corrupt.exec('CREATE INDEX idx_runtime_runs_checkpoint ON runtime_runs(id)')
    } finally {
      corrupt.close()
    }
    expect(() => openRuntimeStore(path)).toThrowError(/checkpoint index shape mismatch/)
    const afterFail = new DatabaseSync(path)
    try {
      const cols = columns(afterFail, 'runtime_runs')
      expect(cols.has('checkpoint_phase')).toBe(false)
      expect(cols.has('checkpoint_revision')).toBe(false)
      expect(afterFail.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_runtime_runs_checkpoint'").get()).toBeDefined()
    } finally {
      afterFail.close()
    }
    // 锁已释放：可再次尝试打开并得到同一结构错误（若锁未释放会报 DatabaseLockedError）
    expect(() => openRuntimeStore(path)).toThrowError(/checkpoint index shape mismatch/)
    expect(existsSync(`${path}.lock`)).toBe(false)

    // bootstrap 在 openStore 失败即抛错，不加载 capset、不监听
    let listened = false
    let loaded = false
    const logger = {
      warn() {},
      error() {},
      info() {},
      debug() {},
      fatal() {},
      silent() {},
      child() {
        return this
      },
    } as never
    await expect(
      bootstrap(
        { ...baseEnv, LODESTAR_DB_PATH: path, LODESTAR_APPROVAL_SWEEP_MS: '60000' },
        {
          logger,
          signals: false,
          loadCapset: async () => {
            loaded = true
            throw new Error('capset must not load')
          },
          listen: async () => {
            listened = true
            throw new Error('listen must not be called')
          },
        }
      )
    ).rejects.toThrow(/checkpoint index shape mismatch/)
    expect(listened).toBe(false)
    expect(loaded).toBe(false)
    expect(existsSync(`${path}.lock`)).toBe(false)

    // 纠正冲突后重复开启成功
    const fix = new DatabaseSync(path)
    try {
      fix.exec('DROP INDEX idx_runtime_runs_checkpoint')
    } finally {
      fix.close()
    }
    const fixed = openTwice(path)
    expect(fixed.second).toEqual(fixed.first)
  })

  it('M2b: rejects mismatched existing checkpoint column shape without partial index creation', () => {
    const path = tempDbPath('conflict-column')
    makeMigratedV1WithoutCheckpoint(path)
    const corrupt = new DatabaseSync(path)
    try {
      corrupt.exec('ALTER TABLE runtime_runs ADD COLUMN checkpoint_phase INTEGER')
    } finally {
      corrupt.close()
    }
    expect(() => openRuntimeStore(path)).toThrowError(/checkpoint column shape mismatch: checkpoint_phase/)
    const db = new DatabaseSync(path)
    try {
      const cols = columns(db, 'runtime_runs')
      expect(cols.has('checkpoint_revision')).toBe(false)
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_runtime_runs_checkpoint'").get()).toBeUndefined()
    } finally {
      db.close()
    }
    expect(existsSync(`${path}.lock`)).toBe(false)
  })
})
