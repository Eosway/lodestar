import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { PersistenceError } from '@eosway/lodestar-persistence/sqlite'
import { ToolRegistry } from '@eosway/lodestar-capset'
import { bootstrap, type LoadedCapset, type ServerLogger } from '../../support/integration/legacy-assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const ACTOR = 'actor_10b'

const READ_TOOL = {
  manifest: {
    name: 'alarm.query',
    version: '1.0.0',
    title: '查询告警',
    description: '查询告警列表。',
    domain: 'alarm',
    kind: 'business.query',
    granularity: 'C2',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'alarm.query',
    request: { type: 'http', method: 'POST', path: '/api/alert/data/list' },
  } as unknown as Binding,
}

function fakeCapset(): LoadedCapset {
  const registry = new ToolRegistry().register(READ_TOOL)
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry,
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 1 }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

class TestLogger {
  level = 'info'
  trace(): void {}
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
  fatal(): void {}
  silent(): void {}
  child(): TestLogger {
    return this
  }
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://127.0.0.1:1',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://127.0.0.1:1',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: 'gpt-10b-scripted',
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: '10b Actor',
  ACTOR_PERMISSIONS: 'alarm:read,alarm:write',
}

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-10b-server-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function dbSnapshot(path: string): unknown {
  const db = new DatabaseSync(path)
  try {
    return {
      objects: db
        .prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE type IN ('table','index','trigger','view') ORDER BY type, name")
        .all(),
      version: db.prepare('PRAGMA user_version').get(),
    }
  } finally {
    db.close()
  }
}

function seedGovernanceMarker(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE runtime_governance_meta (
      id INTEGER PRIMARY KEY NOT NULL CHECK(id = 1),
      schema_version INTEGER NOT NULL CHECK(schema_version >= 1)
    )`)
    db.exec('INSERT INTO runtime_governance_meta (id, schema_version) VALUES (1, 1)')
    db.exec('PRAGMA user_version = 1')
  } finally {
    db.close()
  }
}

function seedKnownAuthResidue(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE runtime_auth_meta (id INTEGER PRIMARY KEY, schema_version INTEGER)')
    db.exec('PRAGMA user_version = 0')
  } finally {
    db.close()
  }
}

function seedKnownNonMetaAuthResidue(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE runtime_auth_run_state (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_runs(id) ON DELETE RESTRICT,
      actor_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 0),
      state TEXT NOT NULL CHECK (state IN ('active', 'blocked', 'accepted', 'timed_out', 'revoked', 'closed')),
      reason TEXT CHECK (reason IS NULL OR reason IN ('context_missing', 'context_expired', 'authority_unavailable', 'permission_revoked', 'domain_mismatch', 'deadline_elapsed', 'reauthorized', 'actor_cancelled', 'ownership_unconfirmed')),
      deadline_at TEXT,
      next_phase TEXT CHECK (next_phase IS NULL OR next_phase IN ('reconcile', 'wait', 'model', 'dispatch', 'finalize')),
      operation_id TEXT REFERENCES runtime_operations(id) ON DELETE RESTRICT,
      updated_at TEXT NOT NULL,
      CHECK ((state IN ('blocked', 'accepted', 'timed_out', 'revoked')) = (reason IS NOT NULL)),
      CHECK ((state IN ('blocked', 'accepted', 'timed_out', 'revoked')) = (next_phase IS NOT NULL)),
      CHECK (state NOT IN ('blocked', 'accepted', 'timed_out') OR deadline_at IS NOT NULL)
    )`)
    db.exec('PRAGMA user_version = 0')
  } finally {
    db.close()
  }
}

describe('P02-10b server assembly SQLite open boundary', () => {
  it('default bootstrap refuses governance/A04-3 databases before loadCapset/recover/listen and releases the lock with zero writes', async () => {
    for (const scenario of [
      { label: 'governance marker', setup: seedGovernanceMarker, code: 'governance_residue' },
      { label: 'known A04-3 residue', setup: seedKnownAuthResidue, code: 'known_residue' },
      { label: 'known A04-3 non-meta run_state residue', setup: seedKnownNonMetaAuthResidue, code: 'known_residue' },
    ] as const) {
      const path = tempDbPath('refuse')
      scenario.setup(path)
      const before = dbSnapshot(path)
      let loadCapsetCalls = 0
      let listenCalls = 0
      let caught: unknown
      try {
        await bootstrap(
          { ...baseEnv, LODESTAR_DB_PATH: path, LODESTAR_APPROVAL_SWEEP_MS: '60000' },
          {
            logger: new TestLogger() as unknown as ServerLogger,
            loadCapset: async () => {
              loadCapsetCalls += 1
              return fakeCapset()
            },
            signals: false,
            listen: async () => {
              listenCalls += 1
              throw new Error('listen must not be reached')
            },
          }
        )
      } catch (error) {
        caught = error
      }
      expect(caught, scenario.label).toBeInstanceOf(PersistenceError)
      expect((caught as PersistenceError).code, scenario.label).toBe(scenario.code)
      expect(loadCapsetCalls, scenario.label).toBe(0)
      expect(listenCalls, scenario.label).toBe(0)
      expect(existsSync(`${path}.lock`), scenario.label).toBe(false)
      expect(dbSnapshot(path), scenario.label).toEqual(before)
    }
  })

  it('default bootstrap opens a matched ordinary database and serves the current API', async () => {
    const path = tempDbPath('ordinary')
    const booted = await bootstrap(
      { ...baseEnv, LODESTAR_DB_PATH: path, LODESTAR_APPROVAL_SWEEP_MS: '60000' },
      {
        logger: new TestLogger() as unknown as ServerLogger,
        loadCapset: async () => fakeCapset(),
        signals: false,
        listen: async (app) => app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' }),
      }
    )
    try {
      const response = await fetch(`${booted.address}/capabilities`)
      expect(response.status).toBe(200)
      expect(existsSync(`${path}.lock`)).toBe(true)
      const db = new DatabaseSync(path)
      try {
        expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(1)
        expect(db.prepare("SELECT name FROM main.sqlite_schema WHERE name='runtime_runs'").get()).toBeDefined()
      } finally {
        db.close()
      }
    } finally {
      await booted.close()
    }
    expect(existsSync(`${path}.lock`)).toBe(false)
  })
})
