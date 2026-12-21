// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openRuntimeStore as openRealRuntimeStore, RUNTIME_TABLES, type RuntimeStore, type SessionEntryDraft } from '../../../src/store/index.js'
import { DatabaseLockedError, acquireDatabaseLock } from '../../../src/db-lock.js'
import { createLegacySchema } from '../../support/integration/legacy-db.js'

const ACTOR = 'actor_a'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'

/** W6b 之前的旧用例默认显式 conversationId 会隐式建会话；这里仅在旧用例夹具中预建产品会话，保持其原测试焦点。 */
function ensureLegacyProductConversation(store: RuntimeStore, actorId: string, conversationId: string, createdAt: string): void {
  try {
    store.createConversation(actorId, { id: conversationId, title: conversationId, createdAt })
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'conflict') throw error
  }
}

function withLegacyConversationCompat<T extends RuntimeStore>(target: T): T {
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'createRun') {
        return (actorId: string, input: { id: string; conversationId?: string; createdAt: string }) => {
          if (input.conversationId !== undefined) ensureLegacyProductConversation(obj, actorId, input.conversationId, input.createdAt)
          return obj.createRun(actorId, input)
        }
      }
      if (prop === 'appendSessionEntry') {
        return (actorId: string, draft: SessionEntryDraft, options?: Parameters<RuntimeStore['appendSessionEntry']>[2]) => {
          if (!draft.conversationId.startsWith('conv_local_')) {
            ensureLegacyProductConversation(obj, actorId, draft.conversationId, draft.createdAt)
          }
          return obj.appendSessionEntry(actorId, draft, options)
        }
      }
      const value = Reflect.get(obj, prop, obj)
      return typeof value === 'function' ? value.bind(obj) : value
    },
  }) as T
}

function openRuntimeStore(...args: Parameters<typeof openRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(openRealRuntimeStore(...args))
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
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

describe('runtime store: schema isolation, lock and reopen', () => {
  it('creates only runtime_* tables on a fresh file database and never creates legacy tables', () => {
    const path = tempDbPath('fresh')
    const store = openRuntimeStore(path)
    try {
      const db = new DatabaseSync(path)
      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as unknown as { name: string }[]).map(
        (row) => row.name
      )
      expect(tables.length).toBeGreaterThanOrEqual(13)
      expect(tables.every((name) => name.startsWith('runtime_'))).toBe(true)
      for (const legacy of ['runs', 'run_events', 'tool_invocations', 'items', 'conversations']) {
        expect(tables).not.toContain(legacy)
      }
      db.close()
    } finally {
      store.close()
    }
  })

  it('creates no proof/secret/authorization/confirmationSecret columns on any runtime table', () => {
    const path = tempDbPath('columns')
    const store = openRuntimeStore(path)
    store.close()
    const db = new DatabaseSync(path)
    try {
      const forbidden = [
        'proof',
        'proof_token',
        'proofToken',
        'operation_proof',
        'operationProofBinding',
        'confirmation_secret',
        'confirmationSecret',
        'authorization',
        'Authorization',
        'secret',
        'password',
        'token',
        'credentials',
        'secret_form_values',
      ]
      for (const table of RUNTIME_TABLES) {
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name)
        expect(cols.length).toBeGreaterThan(0)
        for (const col of cols) expect(forbidden).not.toContain(col)
      }
      // `secret_fields` 只存 secret:true 字段路径清单（非值）；值只在 execution_args / values_internal 两个内部列
      const opCols = (db.prepare(`PRAGMA table_info(runtime_operations)`).all() as unknown as { name: string }[]).map((row) => row.name)
      expect(opCols).toContain('secret_fields')
      expect(opCols).not.toContain('secret_values')
    } finally {
      db.close()
    }
  })

  it('leaves a full legacy 0.3.x database byte-identical, adds no legacy FK and never exposes old canary rows', () => {
    const path = tempDbPath('legacy')
    const LEGACY_TABLES = ['runs', 'run_events', 'tool_invocations', 'items', 'conversations']
    const CANARY = 'LegacyCanary#1'
    const OUT_CANARY = 'LegacyOutCanary#1'

    // 用测试内旧 DDL 夹具构造 0.3.x 形状旧库并灌入数据（含 items.payload.arguments 原文金丝雀）
    const seed = new DatabaseSync(path)
    createLegacySchema(seed)
    seed.exec(`INSERT INTO conversations (id, actor_id, title, created_at) VALUES ('legacy-conv', 'legacy-actor', '旧会话', '2025-01-01T00:00:00.000Z')`)
    seed.exec(
      `INSERT INTO runs (id, conversation_id, actor_id, status, created_at) VALUES ('legacy-run-1', 'legacy-conv', 'legacy-actor', 'running', '2025-01-01T00:00:00.000Z')`
    )
    seed.exec(
      `INSERT INTO run_events (run_id, seq, type, at, payload) VALUES ('legacy-run-1', 1, 'run.status', '2025-01-01T00:00:01.000Z', '{"status":"running"}')`
    )
    seed.exec(
      `INSERT INTO tool_invocations (id, run_id, tool, args_hash, ok, elapsed_ms, created_at, input_payload, output_payload) VALUES ('legacy-inv-1', 'legacy-run-1', 'device.restart', 'hash1', 1, 12, '2025-01-01T00:00:02.000Z', '{"password":"${CANARY}"}', '{"text":"${OUT_CANARY}"}')`
    )
    seed.exec(
      `INSERT INTO items (id, conversation_id, run_id, seq, type, role, payload, created_at) VALUES ('legacy-item-1', 'legacy-conv', 'legacy-run-1', 1, 'function_call', 'assistant', '{"name":"device.restart","arguments":{"password":"${CANARY}"}}', 1735689600000)`
    )
    seed.close()

    // 旧表逐行 hash + 行数 + 旧 sqlite_master 对象（不含 runtime_* 新对象）快照
    const snapshot = (): Record<string, { count: number; hash: string }> => {
      const db = new DatabaseSync(path)
      const out: Record<string, { count: number; hash: string }> = {}
      for (const table of LEGACY_TABLES) {
        const rows = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
        out[table] = { count: rows.length, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }
      }
      const master = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '%runtime_%' ORDER BY type, name`).all()
      out['legacy_objects'] = { count: master.length, hash: createHash('sha256').update(JSON.stringify(master)).digest('hex') }
      db.close()
      return out
    }

    const before = snapshot()
    const store = openRuntimeStore(path)
    try {
      expect(codeOf(() => store.getRun(ACTOR, 'run_new'))).toBe('not_found')
      // 旧 run 不可被新 API 读到（not_found 而非 not_owned，说明新仓储只查新表）
      expect(codeOf(() => store.getRun('legacy-actor', 'legacy-run-1'))).toBe('not_found')
      // 新路径写新 run + 事件 + operation + 审计
      store.createRun(ACTOR, { id: 'run_new', conversationId: 'conv_new', createdAt: T0 })
      store.createOperation(ACTOR, {
        id: 'op_new',
        runId: 'run_new',
        toolName: 'business.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        argsRaw: {},
        createdAt: T0,
      })
      store.appendAudit(ACTOR, {
        id: 'aud_new',
        runId: 'run_new',
        operationId: 'op_new',
        inputVersion: 1,
        createdAt: T0,
        at: T0,
        outbound: false,
        ok: true,
        inputHash: 'h-new',
        elapsedMs: 1,
      })
      const snapshotView = store.getRunSnapshot(ACTOR, 'run_new')
      const replay = store.readRunEvents(ACTOR, 'run_new')
      expect(replay.events.length).toBeGreaterThan(0)
      const serialized = JSON.stringify(snapshotView) + JSON.stringify(replay) + JSON.stringify(store.getRun(ACTOR, 'run_new'))
      expect(serialized).not.toContain(CANARY)
      expect(serialized).not.toContain(OUT_CANARY)
      // 旧敏感原文也没有被复制进新表
      expect(serialized).not.toContain('legacy-run-1')
    } finally {
      store.close()
    }

    // 旧表逐行/行数/旧对象与写入前完全一致
    expect(snapshot()).toEqual(before)

    const check = new DatabaseSync(path)
    try {
      const runtimeTables = (
        check.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'runtime_%' ORDER BY name`).all() as unknown as { name: string }[]
      ).map((row) => row.name)
      expect(runtimeTables).toContain('runtime_runs')
      // 新表 FK 全部指向新表，无一指向旧表
      for (const table of runtimeTables) {
        const fks = check.prepare(`PRAGMA foreign_key_list(${table})`).all() as unknown as { table: string }[]
        for (const fk of fks) expect(LEGACY_TABLES).not.toContain(fk.table)
      }
      // 新表里也没有旧金丝雀原文
      for (const table of runtimeTables) {
        const rows = check.prepare(`SELECT * FROM ${table}`).all()
        expect(JSON.stringify(rows)).not.toContain(CANARY)
        expect(JSON.stringify(rows)).not.toContain(OUT_CANARY)
      }
    } finally {
      check.close()
    }
  })

  it('holds the single-instance <db>.lock for the store lifetime and releases it on close', () => {
    const path = tempDbPath('lock')
    const first = openRuntimeStore(path)
    expect(existsSync(`${path}.lock`)).toBe(true)
    try {
      expect(codeOf(() => openRuntimeStore(path))).toBe('DATABASE_LOCKED')
      let caught: unknown
      try {
        acquireDatabaseLock(path)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DatabaseLockedError)
    } finally {
      first.close()
    }
    expect(existsSync(`${path}.lock`)).toBe(false)
    const second = openRuntimeStore(path)
    second.close()
  })

  it('persists data across close/reopen and keeps default busy_timeout on the connection', () => {
    const path = tempDbPath('persist')
    const first = openRuntimeStore(path)
    first.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    first.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
    first.close()
    const second = openRuntimeStore(path)
    try {
      const run = second.getRun(ACTOR, 'run_1')
      expect(run.status).toBe('running')
      expect(run.startedAt).toBe(T1)
      expect(run.lastEventSeq).toBe(2)
    } finally {
      second.close()
    }
    const raw = new DatabaseSync(path)
    const journal = raw.prepare('PRAGMA journal_mode').get() as unknown as { journal_mode: string }
    // store 从不设置/改写 journal_mode（不把旧库切到 WAL）
    expect(String(journal.journal_mode).toLowerCase()).toBe('delete')
    raw.close()
  })
})
