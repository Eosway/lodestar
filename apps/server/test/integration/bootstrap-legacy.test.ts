// Legacy database boot preservation: startup keeps old rows and schema intact and exposes only the current API.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import { bootstrap, type LoadedCapset, type ServerLogger } from '../../src/assembly/index.js'
import type { EnvSource } from '../../src/env/index.js'
import { openRuntimeStore } from '../../src/store/index.js'
import { createLegacySchema } from '../support/integration/legacy-db.js'
import { findSafeLoopbackPort } from '../support/integration/safe-loopback.js'

const ACTOR = 'actor_w5'

const T0 = '2026-12-18T00:00:00.000Z'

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

const NAV_TOOL = {
  manifest: {
    name: 'ui.navigate',
    version: '1.0.0',
    title: '跳转页面',
    description: '让界面跳到指定路由。',
    domain: 'nav',
    kind: 'ui.location',
    granularity: 'C1',
    riskLevel: 'R0',
    executionPlane: 'frontend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object', properties: { route: { type: 'string' }, query: { type: 'object' } }, required: ['route'] },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'ui.navigate', request: { type: 'http', method: 'GET', path: '/ui/navigate' } } as unknown as Binding,
}

function fakeCapset(includeNavigate = false, extraTools: readonly (typeof READ_TOOL)[] = []): LoadedCapset {
  const registry = new ToolRegistry().register(READ_TOOL)
  if (includeNavigate) registry.register(NAV_TOOL)
  for (const tool of extraTools) registry.register(tool)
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
  MODEL_ID: 'gpt-w5-scripted',
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: 'W5 Actor',
  ACTOR_PERMISSIONS: 'alarm:read,alarm:write',
}

function env(overrides: EnvSource = {}): EnvSource {
  return { ...baseEnv, ...overrides }
}

const tempDirs: string[] = []

function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function legacySnapshot(path: string): { rows: Record<string, unknown[]>; ddl: unknown[]; journal: unknown } {
  const db = new DatabaseSync(path)
  try {
    const names = ['runs', 'run_events', 'conversations', 'tool_invocations', 'items']
    const rows: Record<string, unknown[]> = {}
    for (const name of names) rows[name] = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()
    const ddl = db
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '%runtime_%' AND name NOT LIKE 'runtime_%' AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
      )
      .all()
    const journal = db.prepare('PRAGMA journal_mode').get()
    return { rows, ddl, journal }
  } finally {
    db.close()
  }
}

function seedLegacyDatabase(path: string): void {
  const db = new DatabaseSync(path)
  try {
    createLegacySchema(db)
    db.prepare('INSERT INTO runs (id, conversation_id, actor_id, status, created_at, started_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'run_legacy_active',
      'conv_legacy',
      ACTOR,
      'Running',
      T0,
      T0
    )
    db.prepare('INSERT INTO run_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
      'run_legacy_active',
      1,
      'run.start',
      T0,
      JSON.stringify({ keep: 'yes' })
    )
    db.prepare('INSERT INTO conversations (id, actor_id, title, created_at) VALUES (?, ?, ?, ?)').run('conv_legacy', ACTOR, '旧会话', T0)
    db.prepare('INSERT INTO items (id, conversation_id, run_id, seq, type, role, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'item_legacy',
      'conv_legacy',
      'run_legacy_active',
      1,
      'message',
      'user',
      JSON.stringify({ text: '旧条目' }),
      1_700_000_000_000
    )
    db.prepare('INSERT INTO tool_invocations (id, run_id, tool, args_hash, ok, elapsed_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'inv_legacy',
      'run_legacy_active',
      'alarm.query',
      'abcd',
      1,
      5,
      T0
    )
  } finally {
    db.close()
  }
}

describe('bootstrap legacy database preservation', () => {
  it('boots on a legacy database without rebuilding it and serves only the current public run and conversation API', async () => {
    const path = tempDbPath('boot-legacy')
    seedLegacyDatabase(path)
    const before = legacySnapshot(path)
    expect(before.rows.runs).toHaveLength(1)
    expect(before.rows.items).toHaveLength(1)
    expect(before.rows.tool_invocations).toHaveLength(1)

    const booted = await bootstrap(
      env({
        LODESTAR_DB_PATH: path,
        LODESTAR_DB_RESET: 'true',
        LODESTAR_APPROVAL_SWEEP_MS: '60000',
      }),
      {
        logger: new TestLogger() as unknown as ServerLogger,
        loadCapset: async () => fakeCapset(),
        signals: false,
        listen: async (app) => app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' }),
      }
    )
    try {
      const base = booted.address
      const capabilities = await fetch(`${base}/capabilities`)
      expect(capabilities.status).toBe(200)
      const catalog = (await capabilities.json()) as { tools: Array<Record<string, unknown>> }
      expect(catalog.tools.map((tool) => tool.name)).toEqual(['alarm.query'])
      expect(Object.keys(catalog)).toEqual(['tools'])
      expect(catalog).not.toHaveProperty('withheld')
      expect(capabilities.headers.get('cache-control')).toBe('no-store')
      const expectations: Array<[string, string, number, string]> = [
        ['GET', '/conversations/conv_legacy/items', 404, 'not_found'],
        ['PATCH', '/conversations/conv_legacy', 404, 'conversation_not_found'],
        ['POST', '/conversations/conv_legacy/items/item_legacy/approval', 404, 'not_found'],
        ['GET', '/runs/run_legacy_active', 404, 'run_not_found'],
        ['GET', '/runs/run_legacy_active/events', 404, 'run_not_found'],
        ['GET', '/runs/run_legacy_active/waits', 404, 'run_not_found'],
        ['POST', '/runs/run_legacy_active/cancel', 404, 'run_not_found'],
        ['GET', '/conversations/conv_legacy/entries', 404, 'conversation_not_found'],
      ]
      for (const [method, url, status, error] of expectations) {
        const response = await fetch(`${base}${url}`, {
          method,
          ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }),
        })
        expect(response.status, `${method} ${url}`).toBe(status)
        expect(await response.json(), `${method} ${url}`).toEqual({ error })
      }
      expect(booted.composed.activePaths).toEqual(['coordinator'])
      expect(booted.composed.app.hasRoute({ method: 'GET', url: '/capabilities' })).toBe(true)
      expect(booted.composed.app.hasRoute({ method: 'GET', url: '/conversations/:conversationId/items' })).toBe(false)
    } finally {
      await booted.close()
    }
    const after = legacySnapshot(path)
    expect(after.rows).toEqual(before.rows)
    expect(after.ddl).toEqual(before.ddl)
    expect(after.journal).toEqual(before.journal)
    const reopened = openRuntimeStore(path)
    reopened.close()
  })
})
