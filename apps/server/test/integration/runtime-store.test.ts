import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  createRuntimeStore as createRealRuntimeStore,
  openRuntimeStore as openRealRuntimeStore,
  requestBodyDigest,
  RUNTIME_TABLES,
  type RuntimeStore,
  type RuntimeStoreLogger,
  type SessionEntryDraft,
} from '../../src/store/index.js'
import { DatabaseLockedError, acquireDatabaseLock } from '../../src/db-lock.js'
import { createLegacySchema } from '../support/integration/legacy-db.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'
const T5 = '2026-01-01T00:00:05.000Z'
const T6 = '2026-01-01T00:00:06.000Z'
const T7 = '2026-01-01T00:00:07.000Z'
const T8 = '2026-01-01T00:00:08.000Z'
const EXPIRES = '2026-01-01T00:10:00.000Z'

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

function createRuntimeStore(...args: Parameters<typeof createRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(createRealRuntimeStore(...args))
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

function claimOnRunning(s: RuntimeStore, actorId: string, runId: string, opId: string, at: string) {
  const run = s.getRun(actorId, runId)
  if (run.status === 'queued') s.updateRunStatus(actorId, runId, { status: 'running', at })
  return s.claimOperation(actorId, runId, opId, at)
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

describe('runtime store W6b: product conversations and storage primitives', () => {
  function freshRealStore(): { store: RuntimeStore; db: DatabaseSync } {
    const db = new DatabaseSync(':memory:')
    const store = createRealRuntimeStore(db)
    return { store, db }
  }

  function createProduct(store: RuntimeStore, id: string, title = `Conversation ${id}`, createdAt = T0) {
    return store.createConversation(ACTOR, { id, title, createdAt })
  }

  it('migrates legacy runtime_conversations idempotently without rewriting old rows or legacy tables', () => {
    const path = tempDbPath('w6-migrate')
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
      `INSERT INTO tool_invocations (id, run_id, tool, args_hash, ok, elapsed_ms, created_at, input_payload, output_payload) VALUES ('legacy-inv-1', 'legacy-run-1', 'device.restart', 'hash1', 1, 12, '2025-01-01T00:00:02.000Z', '{"password":"LegacyCanary#1"}', '{"text":"LegacyOut#1"}')`
    )
    seed.exec(
      `INSERT INTO items (id, conversation_id, run_id, seq, type, role, payload, created_at) VALUES ('legacy-item-1', 'legacy-conv', 'legacy-run-1', 1, 'function_call', 'assistant', '{"name":"device.restart","arguments":{"password":"LegacyCanary#1"}}', 1735689600000)`
    )
    seed.exec('CREATE TABLE runtime_conversations (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, created_at TEXT NOT NULL)')
    seed.prepare('INSERT INTO runtime_conversations (id, actor_id, created_at) VALUES (?, ?, ?)').run('conv_old', ACTOR, T0)
    seed.prepare('INSERT INTO runtime_conversations (id, actor_id, created_at) VALUES (?, ?, ?)').run('conv_local_old', ACTOR, T0)
    seed.close()

    const legacyTables = ['runs', 'run_events', 'tool_invocations', 'items', 'conversations']
    const snapshot = (): Record<string, { count: number; hash: string }> => {
      const db = new DatabaseSync(path)
      const out: Record<string, { count: number; hash: string }> = {}
      for (const table of legacyTables) {
        const rows = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
        out[table] = { count: rows.length, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }
      }
      const oldConversationRows = db.prepare('SELECT id, actor_id, created_at FROM runtime_conversations ORDER BY id').all()
      out['old_conversations'] = {
        count: oldConversationRows.length,
        hash: createHash('sha256').update(JSON.stringify(oldConversationRows)).digest('hex'),
      }
      const legacyObjects = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '%runtime_%' ORDER BY type, name`).all()
      out['legacy_objects'] = { count: legacyObjects.length, hash: createHash('sha256').update(JSON.stringify(legacyObjects)).digest('hex') }
      db.close()
      return out
    }
    const before = snapshot()
    const journalBefore = (() => {
      const db = new DatabaseSync(path)
      const row = db.prepare('PRAGMA journal_mode').get() as unknown as { journal_mode: string }
      db.close()
      return String(row.journal_mode).toLowerCase()
    })()

    let store = openRealRuntimeStore(path)
    try {
      const db = new DatabaseSync(path)
      try {
        const columns = (db.prepare('PRAGMA table_info(runtime_conversations)').all() as unknown as { name: string }[]).map((row) => row.name)
        expect(columns).toEqual(['id', 'actor_id', 'created_at', 'title', 'archived_at', 'origin'])
        const rows = db.prepare('SELECT id, actor_id, created_at, title, archived_at, origin FROM runtime_conversations ORDER BY id').all() as unknown as {
          id: string
          actor_id: string
          title: string | null
          archived_at: string | null
          origin: string
        }[]
        expect(rows).toEqual([
          { id: 'conv_local_old', actor_id: ACTOR, created_at: T0, title: null, archived_at: null, origin: 'internal' },
          { id: 'conv_old', actor_id: ACTOR, created_at: T0, title: null, archived_at: null, origin: 'internal' },
        ])
      } finally {
        db.close()
      }

      expect(store.listConversations(ACTOR, { includeArchived: true }).items).toEqual([])
      expect(codeOf(() => store.getConversationDetail(ACTOR, 'conv_old'))).toBe('not_found')
      expect(codeOf(() => store.renameConversation(ACTOR, 'conv_old', '新名字'))).toBe('not_found')
      expect(codeOf(() => store.archiveConversation(ACTOR, 'conv_old', true, T1))).toBe('not_found')
      expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_local_old'))).toBe('not_found')
      expect(store.listConversationEntriesInternalForActor(ACTOR, 'conv_local_old').entries).toEqual([])
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_old', conversationId: 'conv_old', createdAt: T0 }))).toBe('not_found')
      expect(
        codeOf(() =>
          store.acceptRunSubmission({
            actorId: ACTOR,
            idempotencyKey: 'old-conv-key',
            bodyDigest: 'digest-old',
            runId: 'run_old_sub',
            conversationId: 'conv_old',
            text: 'hello',
            entryId: 'entry_old_sub',
            createdAt: T0,
          })
        )
      ).toBe('not_found')
      const raw = new DatabaseSync(path)
      try {
        expect((raw.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as unknown as { count: number }).count).toBe(0)
        expect((raw.prepare('SELECT COUNT(*) AS count FROM runtime_run_submissions').get() as unknown as { count: number }).count).toBe(0)
      } finally {
        raw.close()
      }
      // 内部投影仍可追加到旧 internal 会话，且不重写 origin/title/archived_at。
      const appended = store.appendSessionEntry(ACTOR, {
        id: 'entry_old_internal',
        conversationId: 'conv_local_old',
        createdAt: T1,
        kind: 'user_input',
        text: 'still internal',
      })
      expect(appended.entry.kind).toBe('user_input')
      expect(store.listConversationEntriesInternalForActor(ACTOR, 'conv_local_old').entries.map((entry) => entry.id)).toEqual(['entry_old_internal'])
      expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_local_old'))).toBe('not_found')
    } finally {
      store.close()
    }

    // 第二次打开：逐列判缺为 no-op，不重复 ALTER、不改旧行/旧表。
    store = openRealRuntimeStore(path)
    try {
      const db = new DatabaseSync(path)
      try {
        const columns = (db.prepare('PRAGMA table_info(runtime_conversations)').all() as unknown as { name: string }[]).map((row) => row.name)
        expect(columns).toEqual(['id', 'actor_id', 'created_at', 'title', 'archived_at', 'origin'])
        const row = db.prepare('SELECT origin, title, archived_at FROM runtime_conversations WHERE id = ?').get('conv_old') as unknown as {
          origin: string
          title: string | null
          archived_at: string | null
        }
        expect(row).toEqual({ origin: 'internal', title: null, archived_at: null })
        const journal = db.prepare('PRAGMA journal_mode').get() as unknown as { journal_mode: string }
        expect(String(journal.journal_mode).toLowerCase()).toBe(journalBefore)
      } finally {
        db.close()
      }
      expect(store.listConversations(ACTOR, { includeArchived: true }).items).toEqual([])
    } finally {
      store.close()
    }
    expect(snapshot()).toEqual(before)
  })

  it('creates product conversations with explicit DTO fields and rejects raw internal metadata', () => {
    const { store, db } = freshRealStore()
    try {
      const summary = store.createConversation(ACTOR, { id: 'conv_p', title: '  Keep Me  ', createdAt: T0 })
      expect(summary).toEqual({
        id: 'conv_p',
        title: '  Keep Me  ',
        createdAt: T0,
        updatedAt: T0,
        pendingApprovalCount: 0,
        pendingInputCount: 0,
        pendingWaitCount: 0,
      })
      expect(Object.keys(summary).sort()).toEqual(
        ['createdAt', 'id', 'pendingApprovalCount', 'pendingInputCount', 'pendingWaitCount', 'title', 'updatedAt'].sort()
      )
      expect(codeOf(() => store.createConversation(ACTOR, { id: 'conv_raw_origin', title: 'x', createdAt: T0, origin: 'internal' } as never))).toBe(
        'invalid_input'
      )
      expect(codeOf(() => store.createConversation(ACTOR, { id: 'conv_raw_archived', title: 'x', createdAt: T0, archived_at: T1 } as never))).toBe(
        'invalid_input'
      )
      expect(codeOf(() => store.createConversation(ACTOR, { id: 'conv_bad_title', title: 7 as never, createdAt: T0 }))).toBe('invalid_input')
      expect(codeOf(() => store.createConversation(ACTOR, { id: 'conv_p', title: 'Dup', createdAt: T1 }))).toBe('conflict')
      expect(codeOf(() => store.createConversation(ACTOR, { id: '', title: 'Bad', createdAt: T0 }))).toBe('invalid_input')
      expect(codeOf(() => store.createConversation(ACTOR, { id: 'x'.repeat(129), title: 'Bad', createdAt: T0 }))).toBe('invalid_input')

      const raw = db
        .prepare('SELECT id, actor_id, created_at, title, archived_at, origin FROM runtime_conversations WHERE id = ?')
        .get('conv_p') as unknown as {
        id: string
        actor_id: string
        created_at: string
        title: string
        archived_at: string | null
        origin: string
      }
      expect(raw).toEqual({ id: 'conv_p', actor_id: ACTOR, created_at: T0, title: '  Keep Me  ', archived_at: null, origin: 'product' })

      const list = store.listConversations(ACTOR)
      expect(list).toEqual({ items: [summary] })
      const detail = store.getConversationDetail(ACTOR, 'conv_p')
      expect(detail).toEqual({ conversation: summary })
      expect(Object.keys(detail.conversation).sort()).toEqual(Object.keys(summary).sort())
      expect(codeOf(() => store.getConversationDetail(OTHER, 'conv_p'))).toBe('not_owned')
      expect(store.listConversations(OTHER)).toEqual({ items: [] })
      expect(codeOf(() => store.getConversationDetail(ACTOR, 'conv_missing'))).toBe('not_found')
    } finally {
      store.close()
    }
  })

  it('aggregates pending waits in one snapshot with shared ownership and stable ordering', () => {
    const { store } = freshRealStore()
    try {
      createProduct(store, 'conv_a', 'A', T0)
      createProduct(store, 'conv_c', 'C', T2)
      createProduct(store, 'conv_d', 'D', T4)
      createProduct(store, 'conv_b', 'B', T1)
      store.appendSessionEntry(ACTOR, { id: 'entry_a1', conversationId: 'conv_a', createdAt: T1, kind: 'user_input', text: 'first' })
      store.appendSessionEntry(ACTOR, { id: 'entry_a2', conversationId: 'conv_a', createdAt: T5, kind: 'user_input', text: 'second' })
      store.archiveConversation(ACTOR, 'conv_b', true, T6)

      store.createRun(ACTOR, { id: 'run_a', conversationId: 'conv_a', createdAt: T6 })
      store.createOperation(ACTOR, {
        id: 'op_a_approval',
        runId: 'run_a',
        toolName: 'device.add',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd1' },
        createdAt: T6,
      })
      store.openWait(ACTOR, {
        id: 'wait_a_approval',
        runId: 'run_a',
        operationId: 'op_a_approval',
        kind: 'approval',
        createdAt: T6,
        expiresAt: EXPIRES,
        summary: 'Approve device add',
        argsRedacted: { deviceId: 'd1' },
        card: 'create',
      })
      store.createOperation(ACTOR, {
        id: 'op_a_input',
        runId: 'run_a',
        toolName: 'device.configure',
        toolKind: 'device.command',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T6,
      })
      store.openWait(ACTOR, {
        id: 'wait_a_input',
        runId: 'run_a',
        operationId: 'op_a_input',
        kind: 'input',
        createdAt: T6,
        expiresAt: EXPIRES,
        form: { missing: ['note'], fields: [{ path: 'note', required: true, schema: { type: 'string' } }] },
      })

      const list = store.listConversations(ACTOR)
      expect(list.items.map((item) => item.id)).toEqual(['conv_a', 'conv_d', 'conv_c'])
      expect(list.items[0]).toMatchObject({
        id: 'conv_a',
        title: 'A',
        createdAt: T0,
        updatedAt: T5,
        pendingApprovalCount: 1,
        pendingInputCount: 1,
        pendingWaitCount: 2,
      })
      expect(list.items[1]).toMatchObject({ id: 'conv_d', createdAt: T4, updatedAt: T4, pendingWaitCount: 0 })
      expect(list.items[2]).toMatchObject({ id: 'conv_c', createdAt: T2, updatedAt: T2, pendingWaitCount: 0 })
      expect(list.items.every((item) => item.archivedAt === undefined)).toBe(true)
      expect(store.listConversations(ACTOR, { includeArchived: true }).items.map((item) => item.id)).toEqual(['conv_a', 'conv_d', 'conv_c', 'conv_b'])
      expect(store.listConversations(ACTOR, { limit: 2 }).items.map((item) => item.id)).toEqual(['conv_a', 'conv_d'])
      expect(store.listConversations(OTHER)).toEqual({ items: [] })
      expect(codeOf(() => store.listConversations(ACTOR, { limit: 0 }))).toBe('invalid_limit')
      expect(codeOf(() => store.listConversations(ACTOR, { limit: 201 }))).toBe('invalid_limit')
      expect(codeOf(() => store.listConversations(ACTOR, { limit: 1.5 }))).toBe('invalid_limit')
      expect(codeOf(() => store.listConversations(ACTOR, { includeArchived: 'yes' as never }))).toBe('invalid_input')
      expect(store.getConversationDetail(ACTOR, 'conv_a').conversation.activeRunId).toBe('run_a')
    } finally {
      store.close()
    }
  })

  it('renames and archives idempotently without touching updatedAt, counts, events or audit rows', () => {
    const { store, db } = freshRealStore()
    try {
      createProduct(store, 'conv_p', 'Before', T0)
      store.appendSessionEntry(ACTOR, { id: 'entry_p', conversationId: 'conv_p', createdAt: T2, kind: 'user_input', text: 'hello' })
      const before = store.getConversationDetail(ACTOR, 'conv_p').conversation
      store.createRun(ACTOR, { id: 'run_active', conversationId: 'conv_p', createdAt: T3 })
      expect(codeOf(() => store.archiveConversation(ACTOR, 'conv_p', true, T4))).toBe('conversation_busy')
      expect(codeOf(() => store.archiveConversation(OTHER, 'conv_p', true, T4))).toBe('not_owned')
      expect(codeOf(() => store.archiveConversation(ACTOR, 'conv_missing', true, T4))).toBe('not_found')
      expect(
        (db.prepare('SELECT archived_at FROM runtime_conversations WHERE id = ?').get('conv_p') as unknown as { archived_at: string | null }).archived_at
      ).toBeNull()

      const renamed = store.renameConversation(ACTOR, 'conv_p', 'After')
      expect(renamed).toMatchObject({
        id: 'conv_p',
        title: 'After',
        updatedAt: before.updatedAt,
        pendingApprovalCount: 0,
        pendingInputCount: 0,
        pendingWaitCount: 0,
      })
      expect(renamed.archivedAt).toBeUndefined()
      expect(codeOf(() => store.renameConversation(ACTOR, 'conv_p', 3 as never))).toBe('invalid_input')

      store.updateRunStatus(ACTOR, 'run_active', { status: 'cancelled', at: T4 })
      const eventsBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_events').get() as unknown as { count: number }).count
      const auditsBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get() as unknown as { count: number }).count
      const archived = store.archiveConversation(ACTOR, 'conv_p', true, T5)
      expect(archived.archivedAt).toBe(T5)
      expect(archived.updatedAt).toBe(before.updatedAt)
      expect(archived.pendingWaitCount).toBe(0)
      const archivedAgain = store.archiveConversation(ACTOR, 'conv_p', true, T6)
      expect(archivedAgain.archivedAt).toBe(T5)
      expect(store.listConversations(ACTOR).items).toEqual([])
      expect(store.listConversations(ACTOR, { includeArchived: true }).items.map((item) => item.id)).toEqual(['conv_p'])
      expect(store.getConversationDetail(ACTOR, 'conv_p').conversation.archivedAt).toBe(T5)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_events').get() as unknown as { count: number }).count).toBe(eventsBefore)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get() as unknown as { count: number }).count).toBe(auditsBefore)

      const runsBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as unknown as { count: number }).count
      const entriesBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries').get() as unknown as { count: number }).count
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_in_archived', conversationId: 'conv_p', createdAt: T7 }))).toBe('conversation_archived')
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as unknown as { count: number }).count).toBe(runsBefore)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries').get() as unknown as { count: number }).count).toBe(entriesBefore)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_events').get() as unknown as { count: number }).count).toBe(eventsBefore)

      store.createRun(ACTOR, { id: 'run_bind', createdAt: T7 })
      expect(codeOf(() => store.bindRunConversation(ACTOR, 'run_bind', 'conv_p', T8))).toBe('conversation_archived')
      expect(
        (db.prepare('SELECT conversation_id FROM runtime_runs WHERE id = ?').get('run_bind') as unknown as { conversation_id: string | null }).conversation_id
      ).toBeNull()

      const restored = store.setConversationArchived(ACTOR, 'conv_p', false, T8)
      expect(restored.archivedAt).toBeUndefined()
      expect(
        (db.prepare('SELECT archived_at FROM runtime_conversations WHERE id = ?').get('conv_p') as unknown as { archived_at: string | null }).archived_at
      ).toBeNull()
      expect(store.listConversations(ACTOR).items.map((item) => item.id)).toEqual(['conv_p'])
      const bound = store.bindRunConversation(ACTOR, 'run_bind', 'conv_p', T8)
      expect(bound.conversationId).toBe('conv_p')
      expect(store.getConversationDetail(ACTOR, 'conv_p').conversation.activeRunId).toBe('run_bind')
    } finally {
      store.close()
    }
  })

  it('shares the active-run predicate across keyed queued submissions, detail, busy and open-wait counts', () => {
    const { store, db } = freshRealStore()
    try {
      createProduct(store, 'conv_p', 'Shared', T0)
      store.createRun(ACTOR, { id: 'run_active', conversationId: 'conv_p', createdAt: T1 })
      store.createOperation(ACTOR, {
        id: 'op_active',
        runId: 'run_active',
        toolName: 'device.add',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd1' },
        createdAt: T1,
      })
      store.openWait(ACTOR, {
        id: 'wait_active',
        runId: 'run_active',
        operationId: 'op_active',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: 'Approve device add',
        argsRedacted: { deviceId: 'd1' },
      })

      const accepted = store.acceptRunSubmission({
        actorId: ACTOR,
        idempotencyKey: 'key-queued',
        bodyDigest: 'digest-queued',
        runId: 'run_queued',
        conversationId: 'conv_p',
        text: 'second input',
        entryId: 'entry_queued',
        createdAt: T2,
      })
      expect(accepted.replayed).toBe(false)
      expect(accepted.run).toMatchObject({ id: 'run_queued', conversationId: 'conv_p', status: 'queued' })
      const queuedRow = db.prepare('SELECT conversation_id FROM runtime_runs WHERE id = ?').get('run_queued') as unknown as { conversation_id: string | null }
      expect(queuedRow.conversation_id).toBeNull()
      const submissionRow = db
        .prepare('SELECT conversation_id, input_text, entry_id FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?')
        .get(ACTOR, 'key-queued') as unknown as {
        conversation_id: string
        input_text: string
        entry_id: string
      }
      expect(submissionRow).toEqual({ conversation_id: 'conv_p', input_text: 'second input', entry_id: 'entry_queued' })
      expect(store.getRun(ACTOR, 'run_queued').conversationId).toBe('conv_p')
      expect(store.getConversationDetail(ACTOR, 'conv_p').conversation.activeRunId).toBe('run_active')
      expect(store.listConversations(ACTOR).items[0]).toMatchObject({ pendingApprovalCount: 1, pendingInputCount: 0, pendingWaitCount: 1 })

      // 通过 submission 映射：queued run（conversation_id NULL）上的 open wait 也计入该会话。
      store.createOperation(ACTOR, {
        id: 'op_queued',
        runId: 'run_queued',
        toolName: 'device.configure',
        toolKind: 'device.command',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T2,
      })
      store.openWait(ACTOR, {
        id: 'wait_queued',
        runId: 'run_queued',
        operationId: 'op_queued',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['note'], fields: [{ path: 'note', required: true, schema: { type: 'string' } }] },
      })
      expect(store.listConversations(ACTOR).items[0]).toMatchObject({ pendingApprovalCount: 1, pendingInputCount: 1, pendingWaitCount: 2 })
      expect(codeOf(() => store.archiveConversation(ACTOR, 'conv_p', true, T3))).toBe('conversation_busy')

      // 第一个 run 终态后，排队 run 才能通过 bindRunConversation 绑定真实 conversation_id。
      store.requestCancel(ACTOR, 'run_active', T3)
      store.updateRunStatus(ACTOR, 'run_active', { status: 'cancelled', at: T3 })
      expect(store.listConversations(ACTOR).items[0]).toMatchObject({ pendingApprovalCount: 0, pendingInputCount: 1, pendingWaitCount: 1 })
      expect(store.getRun(ACTOR, 'run_queued').conversationId).toBe('conv_p')
      expect(codeOf(() => store.archiveConversation(ACTOR, 'conv_p', true, T3))).toBe('conversation_busy')
      const bound = store.bindRunConversation(ACTOR, 'run_queued', 'conv_p', T3)
      expect(bound).toMatchObject({ id: 'run_queued', conversationId: 'conv_p', status: 'queued' })
      expect(
        (db.prepare('SELECT conversation_id FROM runtime_runs WHERE id = ?').get('run_queued') as unknown as { conversation_id: string | null }).conversation_id
      ).toBe('conv_p')
      expect(store.getConversationDetail(ACTOR, 'conv_p').conversation.activeRunId).toBe('run_queued')
      expect(store.listConversations(ACTOR).items[0]).toMatchObject({ pendingApprovalCount: 0, pendingInputCount: 1, pendingWaitCount: 1 })
      expect(codeOf(() => store.bindRunConversation(ACTOR, 'run_active', 'conv_p', T4))).toBe('run_terminal')
    } finally {
      store.close()
    }
  })

  it('keeps idempotent replay ahead of archived checks and isolates internal conversations from the product surface', () => {
    const { store, db } = freshRealStore()
    try {
      createProduct(store, 'conv_p', 'Archive me', T0)
      const accepted = store.acceptRunSubmission({
        actorId: ACTOR,
        idempotencyKey: 'key-1',
        bodyDigest: 'digest-1',
        runId: 'run_1',
        conversationId: 'conv_p',
        text: 'hello',
        entryId: 'entry_1',
        createdAt: T1,
      })
      expect(accepted.replayed).toBe(false)
      store.updateRunStatus(ACTOR, 'run_1', { status: 'cancelled', at: T2 })
      store.archiveConversation(ACTOR, 'conv_p', true, T3)

      const replayed = store.acceptRunSubmission({
        actorId: ACTOR,
        idempotencyKey: 'key-1',
        bodyDigest: 'digest-1',
        runId: 'run_should_not_exist',
        conversationId: 'conv_p',
        text: 'different text but same digest',
        entryId: 'entry_should_not_exist',
        createdAt: T4,
      })
      expect(replayed.replayed).toBe(true)
      expect(replayed.run.id).toBe('run_1')
      expect(replayed.submission.runId).toBe('run_1')
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as unknown as { count: number }).count).toBe(1)
      expect(
        codeOf(() =>
          store.acceptRunSubmission({
            actorId: ACTOR,
            idempotencyKey: 'key-1',
            bodyDigest: 'digest-different',
            runId: 'run_conflict',
            conversationId: 'conv_p',
            text: 'x',
            entryId: 'entry_conflict',
            createdAt: T4,
          })
        )
      ).toBe('idempotency_key_conflict')

      const runsBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as unknown as { count: number }).count
      const eventsBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_events').get() as unknown as { count: number }).count
      const entriesBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries').get() as unknown as { count: number }).count
      expect(
        codeOf(() =>
          store.acceptRunSubmission({
            actorId: ACTOR,
            idempotencyKey: 'key-2',
            bodyDigest: 'digest-2',
            runId: 'run_archived_new',
            conversationId: 'conv_p',
            text: 'new',
            entryId: 'entry_archived_new',
            createdAt: T4,
          })
        )
      ).toBe('conversation_archived')
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as unknown as { count: number }).count).toBe(runsBefore)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_events').get() as unknown as { count: number }).count).toBe(eventsBefore)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries').get() as unknown as { count: number }).count).toBe(entriesBefore)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_run_submissions').get() as unknown as { count: number }).count).toBe(1)

      // 幂等键按 (actorId, key) 隔离，另一个 actor 不会拿到本人回执。
      store.createConversation(OTHER, { id: 'conv_other', title: 'Other', createdAt: T0 })
      const otherSubmission = store.acceptRunSubmission({
        actorId: OTHER,
        idempotencyKey: 'key-1',
        bodyDigest: 'digest-1',
        runId: 'run_other',
        conversationId: 'conv_other',
        text: 'other actor input',
        entryId: 'entry_other',
        createdAt: T4,
      })
      expect(otherSubmission.replayed).toBe(false)
      expect(otherSubmission.run).toMatchObject({ id: 'run_other', actorId: OTHER, conversationId: 'conv_other' })

      // 无 conversationId → 仅创建 internal 投影会话，产品面不可见。
      const local = store.acceptRunSubmission({
        actorId: ACTOR,
        idempotencyKey: 'key-local',
        bodyDigest: 'digest-local',
        runId: 'run_local',
        text: 'local input',
        entryId: 'entry_local',
        createdAt: T4,
      })
      expect(local.replayed).toBe(false)
      expect(local.run.conversationId).toBeUndefined()
      const localRow = db.prepare('SELECT conversation_id FROM runtime_runs WHERE id = ?').get('run_local') as unknown as { conversation_id: string | null }
      expect(localRow.conversation_id).toBeNull()
      const internalConv = db
        .prepare('SELECT origin, title, archived_at, actor_id FROM runtime_conversations WHERE id = ?')
        .get('conv_local_run_local') as unknown as { origin: string; title: string | null; archived_at: string | null; actor_id: string }
      expect(internalConv).toEqual({ origin: 'internal', title: null, archived_at: null, actor_id: ACTOR })
      expect(codeOf(() => store.getConversationDetail(ACTOR, 'conv_local_run_local'))).toBe('not_found')
      expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_local_run_local'))).toBe('not_found')
      expect(store.listConversationEntriesInternalForActor(ACTOR, 'conv_local_run_local').entries.map((entry) => entry.id)).toEqual(['entry_local'])
      expect(store.listConversations(ACTOR, { includeArchived: true }).items.map((item) => item.id)).toEqual(['conv_p'])
      expect(
        codeOf(() =>
          store.acceptRunSubmission({
            actorId: ACTOR,
            idempotencyKey: 'key-local-explicit',
            bodyDigest: 'digest-local-explicit',
            runId: 'run_local_explicit',
            conversationId: 'conv_local_run_local',
            text: 'explicit internal id',
            entryId: 'entry_local_explicit',
            createdAt: T4,
          })
        )
      ).toBe('not_found')
      expect(codeOf(() => store.createConversation(ACTOR, { id: 'conv_local_run_local', title: 'Hijack', createdAt: T5 }))).toBe('conflict')
      const afterHijack = db.prepare('SELECT origin, title FROM runtime_conversations WHERE id = ?').get('conv_local_run_local') as unknown as {
        origin: string
        title: string | null
      }
      expect(afterHijack).toEqual({ origin: 'internal', title: null })
    } finally {
      store.close()
    }
  })

  it('normalizes malformed public conversation ids to not_found and keeps DTOs free of internal fields', () => {
    const { store } = freshRealStore()
    try {
      createProduct(store, 'conv_p', 'Safe', T0)
      store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_p', createdAt: T1 })
      const ids: unknown[] = ['', '   ', 'x'.repeat(129), 42, null]
      for (const id of ids) {
        expect(codeOf(() => store.getConversationDetail(ACTOR, id as string))).toBe('not_found')
        expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, id as string))).toBe('not_found')
        expect(codeOf(() => store.renameConversation(ACTOR, id as string, 'Nope'))).toBe('not_found')
        expect(codeOf(() => store.archiveConversation(ACTOR, id as string, true, T2))).toBe('not_found')
      }
      const summary = store.getConversationDetail(ACTOR, 'conv_p').conversation
      expect(Object.keys(summary).sort()).toEqual(
        ['activeRunId', 'createdAt', 'id', 'pendingApprovalCount', 'pendingInputCount', 'pendingWaitCount', 'title', 'updatedAt'].sort()
      )
      expect(summary.activeRunId).toBe('run_1')
      store.updateRunStatus(ACTOR, 'run_1', { status: 'cancelled', at: T2 })
      const serialized = JSON.stringify({
        list: store.listConversations(ACTOR, { includeArchived: true }),
        detail: store.getConversationDetail(ACTOR, 'conv_p'),
        renamed: store.renameConversation(ACTOR, 'conv_p', 'Safe 2'),
        archived: store.archiveConversation(ACTOR, 'conv_p', true, T2),
      })
      expect(serialized).not.toContain('origin')
      expect(serialized).not.toContain('actor_id')
      expect(serialized).not.toContain('actorId')
      expect(serialized).not.toContain('snake')
    } finally {
      store.close()
    }
  })

  it('rejects explicit createRun on internal/missing/other conversations without writing runs or events', () => {
    const { store, db } = freshRealStore()
    try {
      store.createConversation(OTHER, { id: 'conv_other', title: 'Other', createdAt: T0 })
      store.appendSessionEntry(ACTOR, { id: 'entry_internal', conversationId: 'conv_internal', createdAt: T1, kind: 'user_input', text: 'internal' })
      const counts = () => ({
        runs: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as unknown as { count: number }).count),
        events: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_events').get() as unknown as { count: number }).count),
        entries: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries').get() as unknown as { count: number }).count),
      })
      const before = counts()
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_internal', conversationId: 'conv_internal', createdAt: T1 }))).toBe('not_found')
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_missing', conversationId: 'conv_missing', createdAt: T1 }))).toBe('not_found')
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_other', conversationId: 'conv_other', createdAt: T1 }))).toBe('not_owned')
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_empty_conv', conversationId: '', createdAt: T1 }))).toBe('not_found')
      expect(counts()).toEqual(before)
      // 内部会话的 owner-only 读仍可用；他人读仍拒绝。
      expect(store.listConversationEntriesInternalForActor(ACTOR, 'conv_internal').entries.map((entry) => entry.id)).toEqual(['entry_internal'])
      expect(codeOf(() => store.listConversationEntriesInternalForActor(OTHER, 'conv_internal'))).toBe('not_owned')
      // 无 conversationId 的内部原语仍可创建 run（不隐式建会话）。
      const noConv = store.createRun(ACTOR, { id: 'run_no_conv', createdAt: T2 })
      expect(noConv.run.conversationId).toBeUndefined()
      expect(noConv.event.type).toBe('run.status')
    } finally {
      store.close()
    }
  })
})

describe('runtime store: fix-3 bounded secret masking and structural field preservation', () => {
  it('keeps masked summaries, charts, args, audit captures, evidence and submissions within their UTF-8 size bounds', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { pin: '1', note: '1 '.repeat(5000) },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const argsSummary = created.operation.argsSummary ?? {}
      expect(Buffer.byteLength(JSON.stringify(argsSummary), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(argsSummary.truncated).toBe(true)
      expect(String(argsSummary.preview)).toContain('***')
      expect(String(argsSummary.preview)).not.toContain('"pin":"1"')

      claimOnRunning(s, ACTOR, 'run_1', 'op_1', T1)
      const bigX = Array.from({ length: 200 }, () => `1 ${'x'.repeat(70)}`)
      const bigChart = {
        kind: 'bar' as const,
        // 掩码后标题 28000 字节（未超过 32KiB），叠加 200 个 x 点后超限，迫使包内裁剪并置 truncated。
        title: '1 '.repeat(7000),
        x: bigX,
        series: [{ name: '1 series', y: bigX.map(() => 1) }],
      }
      const settled = s.settleOperation(ACTOR, 'run_1', 'op_1', {
        at: T2,
        outcome: { kind: 'succeeded', outbound: true },
        result: { summary: '1 '.repeat(5000), chart: bigChart },
      })
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('succeeded')
      if (outcome?.kind === 'succeeded') {
        const result = outcome.result
        expect(result?.summary?.endsWith('…（截断）')).toBe(true)
        expect(Buffer.byteLength(result?.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
        expect(result?.summary).not.toContain('1 ')
        const chart = result?.chart
        expect(chart).toBeDefined()
        expect(chart?.kind).toBe('bar')
        expect(chart?.truncated).toBe(true)
        expect(chart?.title).toMatch(/^\*\*\* /)
        expect(chart?.series[0]?.name).toBe('*** series')
        expect(chart?.x.every((item) => typeof item === 'string' && item.startsWith('*** '))).toBe(true)
        expect(Buffer.byteLength(JSON.stringify(chart), 'utf8')).toBeLessThanOrEqual(32 * 1024)
      }

      const audit = s.appendAudit(ACTOR, {
        id: 'aud_big',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        outbound: true,
        ok: true,
        httpStatus: 200,
        inputHash: 'h-big',
        elapsedMs: 1,
        reason: 'bad 1 request',
        logInput: true,
        rawInput: { note: '1 '.repeat(5000) },
        logOutput: true,
        rawOutput: { message: '1 '.repeat(5000) },
      })
      expect(audit.reason).toBe('bad *** request')
      expect(audit.input?.truncated).toBe(true)
      expect(typeof audit.input?.value).toBe('string')
      expect(Buffer.byteLength(String(audit.input?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(String(audit.input?.value).endsWith('…（截断）')).toBe(true)
      expect(String(audit.input?.value)).not.toContain('1 ')
      expect(audit.output?.truncated).toBe(true)
      expect(Buffer.byteLength(String(audit.output?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)

      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_big',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: '1 '.repeat(200),
        summary: '1 '.repeat(5000),
        chart: bigChart,
        createdAt: T2,
      })
      expect(evidence.summary?.endsWith('…（截断）')).toBe(true)
      expect(Buffer.byteLength(evidence.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(evidence.truncated).toBe(true)
      expect(evidence.chart?.kind).toBe('bar')
      expect(evidence.chart?.truncated).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(evidence.chart), 'utf8')).toBeLessThanOrEqual(32 * 1024)
      expect(evidence.reason).not.toContain('1 ')

      const entry = s.appendSessionEntry(ACTOR, {
        id: 'tr_big',
        conversationId: 'conv_1',
        runId: 'run_1',
        createdAt: T3,
        kind: 'tool_result',
        operationId: 'op_1',
        status: 'succeeded',
        text: '1 '.repeat(5000),
        chart: bigChart,
      })
      expect(entry.entry.kind).toBe('tool_result')
      if (entry.entry.kind === 'tool_result') {
        expect(entry.entry.status).toBe('succeeded')
        expect(entry.entry.truncated).toBe(true)
        expect(Buffer.byteLength(entry.entry.text, 'utf8')).toBeLessThanOrEqual(8 * 1024)
        expect(entry.entry.chart?.kind).toBe('bar')
        expect(entry.entry.chart?.truncated).toBe(true)
        expect(Buffer.byteLength(JSON.stringify(entry.entry.chart), 'utf8')).toBeLessThanOrEqual(32 * 1024)
      }

      s.createOperation(ACTOR, {
        id: 'op_submit',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { pin: '1' },
        secretFieldPaths: ['pin'],
        createdAt: T3,
      })
      s.openWait(ACTOR, {
        id: 'wait_submit',
        runId: 'run_1',
        operationId: 'op_submit',
        kind: 'input',
        createdAt: T3,
        expiresAt: EXPIRES,
        form: {
          missing: ['pin'],
          fields: [
            { path: 'pin', secret: true, schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      s.submitWaitInput(ACTOR, 'run_1', 'wait_submit', {
        operationStatus: 'ready',
        submissionId: 'inp_big',
        idempotencyKey: 'op_submit',
        inputVersion: 1,
        values: { pin: '1', note: '1 '.repeat(5000) },
        submittedAt: T4,
      })
      const valuesRow = db
        .prepare('SELECT values_redacted FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_submit') as unknown as {
        values_redacted: string
      }
      const parsedValues = JSON.parse(valuesRow.values_redacted) as { truncated?: boolean; preview?: string }
      expect(Buffer.byteLength(valuesRow.values_redacted, 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(parsedValues.truncated).toBe(true)
      expect(String(parsedValues.preview)).toContain('***')
      expect(String(parsedValues.preview)).not.toContain('"pin":"1"')
    } finally {
      s.close()
    }
  })

  it('preserves chart.kind and masks only display free text when the secret equals a structural enum value', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = s.createOperation(ACTOR, {
        id: 'op_bar',
        runId: 'run_1',
        toolName: 'device.chart',
        toolKind: 'business.command',
        riskLevel: 'R2',
        argsRaw: { pin: 'bar', note: 'bar payload' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      expect(created.operation.argsSummary).toEqual({ pin: '***', note: '*** payload' })
      claimOnRunning(s, ACTOR, 'run_1', 'op_bar', T1)
      const settled = s.settleOperation(ACTOR, 'run_1', 'op_bar', {
        at: T2,
        outcome: { kind: 'succeeded', outbound: true },
        result: {
          summary: 'bar result summary',
          chart: {
            kind: 'bar',
            title: 'bar chart title',
            x: ['bar point', 'ok'],
            xLabel: 'bar x',
            yLabel: 'bar y',
            series: [{ name: 'bar series', y: [1, 2] }],
          },
        },
      })
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('succeeded')
      if (outcome?.kind === 'succeeded') {
        expect(outcome.result?.summary).toBe('*** result summary')
        expect(outcome.result?.chart).toEqual({
          kind: 'bar',
          title: '*** chart title',
          x: ['*** point', 'ok'],
          xLabel: '*** x',
          yLabel: '*** y',
          series: [{ name: '*** series', y: [1, 2] }],
        })
      }
      if (settled.event.type === 'operation.updated') {
        expect(settled.event.payload.operation.outcome?.kind).toBe('succeeded')
      }
      const chartRow = db.prepare('SELECT outcome_result_chart FROM runtime_operations WHERE id = ?').get('op_bar') as unknown as {
        outcome_result_chart: string
      }
      expect(JSON.parse(chartRow.outcome_result_chart).kind).toBe('bar')
      expect(chartRow.outcome_result_chart).not.toContain('bar chart title')

      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_bar',
        runId: 'run_1',
        operationId: 'op_bar',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: 'bar evidence reason',
        summary: 'bar evidence summary',
        chart: { kind: 'bar', title: 'bar evidence title', x: ['bar', 'plain'], series: [{ name: 'bar name', y: [1, 2] }] },
        createdAt: T2,
      })
      expect(evidence.reason).toBe('*** evidence reason')
      expect(evidence.summary).toBe('*** evidence summary')
      expect(evidence.chart).toEqual({ kind: 'bar', title: '*** evidence title', x: ['***', 'plain'], series: [{ name: '*** name', y: [1, 2] }] })
      const evidenceRow = db.prepare('SELECT chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_bar') as unknown as { chart_json: string }
      expect(JSON.parse(evidenceRow.chart_json).kind).toBe('bar')
      expect(evidenceRow.chart_json).not.toContain('bar evidence title')

      const entry = s.appendSessionEntry(ACTOR, {
        id: 'tr_bar',
        conversationId: 'conv_1',
        runId: 'run_1',
        createdAt: T3,
        kind: 'tool_result',
        operationId: 'op_bar',
        status: 'succeeded',
        text: 'bar tool text',
        chart: { kind: 'bar', title: 'bar result title', x: ['bar'], series: [{ name: 'bar name', y: [1] }] },
      })
      expect(entry.entry.kind).toBe('tool_result')
      if (entry.entry.kind === 'tool_result') {
        expect(entry.entry.text).toBe('*** tool text')
        expect(entry.entry.chart).toEqual({ kind: 'bar', title: '*** result title', x: ['***'], series: [{ name: '*** name', y: [1] }] })
      }
      const page = s.listConversationEntriesForActor(ACTOR, 'conv_1')
      const view = page.entries.find((item) => item.id === 'tr_bar')
      expect(view?.kind).toBe('tool_result')
      if (view?.kind === 'tool_result') expect(view.chart?.kind).toBe('bar')
    } finally {
      s.close()
    }
  })

  it('preserves tool call ids, toolName and toolKind while masking argument free text for secrets such as command or op_1', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.command',
        toolKind: 'business.command',
        riskLevel: 'R2',
        argsRaw: { pin: 'op_1' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const message = s.appendSessionEntry(
        ACTOR,
        {
          id: 'msg_1',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T1,
          kind: 'assistant_message',
          attempt: 1,
          text: 'run command for op_1 now',
          toolCalls: [
            {
              operationId: 'op_1',
              toolCallId: 'call_1',
              toolName: 'device.command',
              toolKind: 'business.command',
              arguments: { kind: 'status', status: 'pending', note: 'run command for op_1 now' },
            },
          ],
        },
        { redaction: { secretValues: ['command', 'op_1'] } }
      )
      expect(message.entry.kind).toBe('assistant_message')
      if (message.entry.kind === 'assistant_message') {
        expect(message.entry.text).toBe('run *** for *** now')
        const call = message.entry.toolCalls[0]
        expect(call).toMatchObject({
          operationId: 'op_1',
          toolCallId: 'call_1',
          toolName: 'device.command',
          toolKind: 'business.command',
        })
        expect(call?.arguments).toEqual({ kind: 'status', status: 'pending', note: 'run *** for *** now' })
      }

      claimOnRunning(s, ACTOR, 'run_1', 'op_1', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
      const toolResult = s.appendSessionEntry(ACTOR, {
        id: 'tr_1',
        conversationId: 'conv_1',
        runId: 'run_1',
        createdAt: T2,
        kind: 'tool_result',
        operationId: 'op_1',
        status: 'succeeded',
        text: 'op_1 done',
      })
      expect(toolResult.entry.kind).toBe('tool_result')
      if (toolResult.entry.kind === 'tool_result') expect(toolResult.entry.text).toBe('*** done')

      const page = s.listConversationEntriesForActor(ACTOR, 'conv_1')
      const assistantView = page.entries.find((entry) => entry.id === 'msg_1')
      const toolView = page.entries.find((entry) => entry.id === 'tr_1')
      expect(assistantView?.kind).toBe('assistant_message')
      expect(toolView?.kind).toBe('tool_result')
      if (assistantView?.kind === 'assistant_message' && toolView?.kind === 'tool_result') {
        const call = assistantView.toolCalls[0]
        expect(call).toMatchObject({
          operationId: 'op_1',
          toolCallId: 'call_1',
          toolName: 'device.command',
          toolKind: 'business.command',
        })
        expect(call?.arguments).toEqual({ kind: 'status', status: 'pending', note: 'run *** for *** now' })
        expect(call?.operationId).toBe(toolView.operationId)
        expect(toolView.text).toBe('*** done')
      }
    } finally {
      s.close()
    }
  })

  it('preserves generic argument keys and field-directed wait form schema structure while masking all secret-bearing string leaves', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const rawArgs = {
        pin: 'command',
        alt: 'bar',
        kind: 'bar',
        status: 'command',
        action: 'query',
        mode: 'live',
        note: 'bar command query',
        nested: { status: 'bar', kind: 'command', note: 'bar nested command' },
      }
      const created = s.createOperation(ACTOR, {
        id: 'op_struct',
        runId: 'run_1',
        toolName: 'device.command',
        toolKind: 'business.command',
        riskLevel: 'R2',
        argsRaw: rawArgs,
        secretFieldPaths: ['pin', 'alt'],
        createdAt: T1,
      })
      const argsSummary = created.operation.argsSummary ?? {}
      expect(Object.keys(argsSummary)).toEqual(['pin', 'alt', 'kind', 'status', 'action', 'mode', 'note', 'nested'])
      expect(argsSummary).toEqual({
        pin: '***',
        alt: '***',
        kind: '***',
        status: '***',
        action: 'query',
        mode: 'live',
        note: '*** *** query',
        nested: { status: '***', kind: '***', note: '*** nested ***' },
      })
      expect(JSON.stringify(argsSummary)).not.toContain('bar')
      expect(JSON.stringify(argsSummary)).not.toContain('command')
      expect(created.operation.toolKind).toBe('business.command')
      expect(s.readOperationExecutionArgs(ACTOR, 'run_1', 'op_struct')).toEqual(rawArgs)

      s.createOperation(ACTOR, {
        id: 'op_form',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { pin: 'string' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const opened = s.openWait(ACTOR, {
        id: 'wait_form',
        runId: 'run_1',
        operationId: 'op_form',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['string field missing'],
          fields: [
            {
              path: 'string',
              label: 'string label',
              secret: true,
              schema: {
                type: 'string',
                title: 'string title',
                enum: ['bar', 'string', 'ok'],
                default: 'string',
                properties: { string: { type: 'string', default: 'string' } },
                required: ['string'],
              },
            },
          ],
        },
      })
      expect(opened.wait.kind).toBe('input')
      if (opened.wait.kind === 'input') {
        expect(opened.wait.form.missing).toEqual(['*** field missing'])
        const field = opened.wait.form.fields[0]
        expect(field?.path).toBe('string')
        expect(field?.label).toBe('*** label')
        expect(field?.schema.type).toBe('string')
        expect(field?.schema.enum).toEqual(['bar', '***', 'ok'])
        expect(field?.schema.default).toBe('***')
        expect(field?.schema.required).toEqual(['string'])
        expect(field?.schema.title).toBe('*** titl')
        const properties = field?.schema.properties as Record<string, Record<string, unknown>> | undefined
        expect(Object.keys(properties ?? {})).toEqual(['string'])
        expect(properties?.string?.type).toBe('string')
        expect(properties?.string?.default).toBe('***')
      }
    } finally {
      s.close()
    }
  })

  it('handles circular argument structures without stack overflow while masking free text', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const args: Record<string, unknown> = { kind: 'status', note: 'secret command payload', items: [{ note: 'command nested' }] }
      args.self = args
      const result = s.appendSessionEntry(
        ACTOR,
        {
          id: 'msg_cycle',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T1,
          kind: 'assistant_message',
          text: 'cycle command',
          toolCalls: [
            {
              operationId: 'op_cycle',
              toolCallId: 'call_cycle',
              toolName: 'device.command',
              toolKind: 'business.command',
              arguments: args,
            },
          ],
        },
        { redaction: { secretValues: ['command'] } }
      )
      expect(result.entry.kind).toBe('assistant_message')
      if (result.entry.kind === 'assistant_message') {
        const call = result.entry.toolCalls[0]
        expect(call?.operationId).toBe('op_cycle')
        expect(call?.arguments.self).toBe('[循环引用]')
        expect(call?.arguments.note).toBe('secret *** payload')
        expect(call?.arguments.kind).toBe('status')
        const items = call?.arguments.items as readonly { note?: unknown }[] | undefined
        expect(items?.[0]?.note).toBe('*** nested')
      }
    } finally {
      s.close()
    }
  })
})

describe('runtime store: W3W4 fix-1 atomic waits and replay order', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedInputOperation(runId = 'run_1', operationId = 'op_1'): void {
    store.createRun(ACTOR, { id: runId, conversationId: `conv_${runId}`, createdAt: T0 })
    store.createOperation(ACTOR, {
      id: operationId,
      runId,
      toolName: 'device.configure',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_input',
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: `wait_${runId}`,
      runId,
      operationId,
      kind: 'input',
      createdAt: T1,
      expiresAt: EXPIRES,
      form: { missing: ['reportId'], fields: [{ path: 'reportId', required: true, schema: { type: 'string' } }] },
    })
  }

  it('submits an input and opens the next wait in one transaction, rolling back both on an invalid next wait', () => {
    seedInputOperation()
    const before = store.readRunEvents(ACTOR, 'run_1').events.length
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'awaiting_input',
          missing: ['pin'],
          submissionId: 'inp_bad',
          idempotencyKey: 'op_1',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T2,
          nextWait: {
            id: 'wait_bad',
            runId: 'run_1',
            operationId: 'op_1',
            kind: 'input',
            createdAt: T2,
            expiresAt: T1,
            form: { missing: ['pin'], fields: [{ path: 'pin', required: true, schema: { type: 'string' } }] },
          },
        })
      )
    ).toBe('invalid_input')
    expect(store.getWait(ACTOR, 'run_1', 'wait_run_1')).toMatchObject({ status: 'open', inputVersion: 1 })
    expect(store.listWaits(ACTOR, 'run_1')).toHaveLength(1)
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 1, waitId: 'wait_run_1' })
    expect(store.readRunEvents(ACTOR, 'run_1').events).toHaveLength(before)

    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
      operationStatus: 'awaiting_input',
      missing: ['pin'],
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
      nextWait: {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['pin'], fields: [{ path: 'pin', required: true, schema: { type: 'string' } }] },
      },
    })
    expect(submitted.replayed).toBe(false)
    expect(submitted.waitOpened).toMatchObject({ id: 'wait_2', status: 'open', inputVersion: 2 })
    expect(store.getWait(ACTOR, 'run_1', 'wait_run_1').status).toBe('submitted')
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 2, waitId: 'wait_2' })
    expect(store.listWaits(ACTOR, 'run_1').map((wait) => `${wait.id}:${wait.status}`)).toEqual(['wait_run_1:submitted', 'wait_2:open'])
    expect(store.readRunEvents(ACTOR, 'run_1').events.map((event) => event.type)).toEqual(expect.arrayContaining(['input.submitted', 'wait.opened']))
  })

  it('commits operations, assistant entry and waits in one applyToolBatch transaction, rolling back everything if a wait is invalid', () => {
    store.createRun(ACTOR, { id: 'run_b', conversationId: 'conv_b', createdAt: T0 })
    store.updateRunStatus(ACTOR, 'run_b', { status: 'running', at: T1 })
    const operation = {
      id: 'op_a',
      runId: 'run_b',
      toolName: 'device.configure',
      toolKind: 'device.command' as const,
      riskLevel: 'R2' as const,
      status: 'awaiting_input' as const,
      argsRaw: {},
      createdAt: T1,
    }
    const applied = store.applyToolBatch(ACTOR, 'run_b', {
      operations: [operation],
      entries: [
        {
          draft: {
            id: 'entry_a',
            conversationId: 'conv_b',
            createdAt: T1,
            runId: 'run_b',
            kind: 'assistant_message' as const,
            text: '',
            toolCalls: [{ operationId: 'op_a', toolName: 'device.configure', toolKind: 'device.command' as const, arguments: {} }],
          },
        },
      ],
      waits: [
        {
          id: 'wait_a',
          runId: 'run_b',
          operationId: 'op_a',
          kind: 'input' as const,
          createdAt: T1,
          expiresAt: EXPIRES,
          form: { missing: ['token'], fields: [{ path: 'token', required: true as const, schema: { type: 'string' } }] },
        },
      ],
    })
    expect(applied.waits).toMatchObject([{ id: 'wait_a', status: 'open' }])
    expect(applied.operations).toMatchObject([{ id: 'op_a', waitId: 'wait_a' }])
    expect(applied.entries).toMatchObject([{ id: 'entry_a', kind: 'assistant_message' }])
    const eventsBefore = store.readRunEvents(ACTOR, 'run_b').events.length

    expect(
      codeOf(() =>
        store.applyToolBatch(ACTOR, 'run_b', {
          operations: [
            {
              ...operation,
              id: 'op_b',
              argsRaw: {},
            },
          ],
          entries: [
            {
              draft: {
                id: 'entry_b',
                conversationId: 'conv_b',
                createdAt: T1,
                runId: 'run_b',
                kind: 'assistant_message',
                text: 'partial',
                toolCalls: [{ operationId: 'op_b', toolName: 'device.configure', toolKind: 'device.command', arguments: {} }],
              },
            },
          ],
          waits: [
            {
              id: 'wait_b',
              runId: 'run_b',
              operationId: 'op_b',
              kind: 'input',
              createdAt: T1,
              expiresAt: T0,
              form: { missing: ['token'], fields: [{ path: 'token', required: true, schema: { type: 'string' } }] },
            },
          ],
        })
      )
    ).toBe('invalid_input')
    expect(store.listOperations(ACTOR, 'run_b').map((item) => item.id)).toEqual(['op_a'])
    expect(store.listWaits(ACTOR, 'run_b').map((item) => item.id)).toEqual(['wait_a'])
    const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_b', { limit: 100 }).entries
    expect(entries.map((entry) => entry.id)).toEqual(['entry_a'])
    expect(store.readRunEvents(ACTOR, 'run_b').events).toHaveLength(eventsBefore)
  })

  it('replays decideWait and submitWaitInput before validating server-generated fields', () => {
    store.createRun(ACTOR, { id: 'run_ap', conversationId: 'conv_ap', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_ap',
      runId: 'run_ap',
      toolName: 'device.add',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_approval',
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: 'wait_ap',
      runId: 'run_ap',
      operationId: 'op_ap',
      kind: 'approval',
      createdAt: T1,
      expiresAt: EXPIRES,
      summary: '确认执行工具 新增设备',
      argsRedacted: { deviceId: 'd1' },
    })
    const first = store.decideWait(ACTOR, 'run_ap', 'wait_ap', { decisionId: 'dec_1', action: 'approve', decidedAt: T2 })
    expect(first.replayed).toBe(false)
    const replay = store.decideWait(ACTOR, 'run_ap', 'wait_ap', { decisionId: '', action: 'approve', decidedAt: 'bad-time' })
    expect(replay.replayed).toBe(true)
    expect(replay.decision.id).toBe('dec_1')
    expect(replay.events).toEqual([])

    seedInputOperation('run_in', 'op_in')
    const submitted = store.submitWaitInput(ACTOR, 'run_in', 'wait_run_in', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_in',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
    })
    expect(submitted.replayed).toBe(false)
    const replayInput = store.submitWaitInput(ACTOR, 'run_in', 'wait_run_in', {
      submissionId: '',
      idempotencyKey: 'op_in',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: 'not-a-time',
    })
    expect(replayInput.replayed).toBe(true)
    expect(replayInput.submission.id).toBe('inp_1')
    expect(replayInput.events).toEqual([])
  })

  it('requires explicit server-side validation status for a new ready submission', () => {
    seedInputOperation('run_req', 'op_req')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_req', 'wait_run_req', {
          operationId: 'ignored',
          submissionId: 'inp_req',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T2,
        } as never)
      )
    ).toBe('invalid_wait_input')
    expect(store.getWait(ACTOR, 'run_req', 'wait_run_req').status).toBe('open')
    expect(store.getOperation(ACTOR, 'run_req', 'op_req').inputVersion).toBe(1)
  })
})

describe('runtime store: runs', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  it('creates a queued run with seq 1 run.status event and no null keys', () => {
    const { run, event } = store.createRun(ACTOR, { id: 'run_1', createdAt: T0 })
    expect(run).toEqual({
      id: 'run_1',
      actorId: ACTOR,
      status: 'queued',
      createdAt: T0,
      updatedAt: T0,
      waitingCount: 0,
      lastEventSeq: 1,
    })
    expect('conversationId' in run).toBe(false)
    expect('startedAt' in run).toBe(false)
    expect('endedAt' in run).toBe(false)
    expect('failure' in run).toBe(false)
    expect(event).toEqual({ v: 2, seq: 1, runId: 'run_1', type: 'run.status', at: T0, payload: { status: 'queued', waitingCount: 0 } })
  })

  it('enforces ownership with distinguishable not_found / not_owned and never leaks another actor view', () => {
    store.createRun(ACTOR, { id: 'run_1', createdAt: T0 })
    expect(codeOf(() => store.getRun(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.getRun(ACTOR, 'run_missing'))).toBe('not_found')
    expect(codeOf(() => store.getRunSnapshot(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.updateRunStatus(OTHER, 'run_1', { status: 'running', at: T1 }))).toBe('not_owned')
  })

  it('allows only one active run per conversation and permits a new one after terminal', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_1', createdAt: T1 }))).toBe('active_run_exists')
    // 不同会话互不影响
    store.createRun(ACTOR, { id: 'run_3', conversationId: 'conv_2', createdAt: T1 })
    expect(codeOf(() => store.createRun(OTHER, { id: 'run_x', conversationId: 'conv_1', createdAt: T1 }))).toBe('not_owned')
    store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '完成', at: T2 })
    const next = store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_1', createdAt: T3 })
    expect(next.run.status).toBe('queued')
    expect(next.event.seq).toBe(1)
  })

  it('reports duplicate run id as conflict instead of active_run_exists', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T1 })
    // 终态后复用同一 run id：主键冲突 → conflict
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T2 }))).toBe('conflict')
    // 无会话的同 id 冲突同样是 conflict
    store.createRun(ACTOR, { id: 'run_2', createdAt: T1 })
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_2', createdAt: T2 }))).toBe('conflict')
    // 同会话不同 id 的活动 run 冲突仍是 active_run_exists
    store.createRun(ACTOR, { id: 'run_3', conversationId: 'conv_3', createdAt: T1 })
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_4', conversationId: 'conv_3', createdAt: T2 }))).toBe('active_run_exists')
  })

  it('transitions non-terminal statuses, emits run.finished once and rejects terminal rewrites', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    const running = store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
    expect(running.run.startedAt).toBe(T1)
    expect(running.event.type).toBe('run.status')
    const waiting = store.updateRunStatus(ACTOR, 'run_1', { status: 'waiting', at: T2, cancelRequestedAt: T2 })
    expect(waiting.run.cancelRequestedAt).toBe(T2)
    expect(waiting.event.payload).toEqual({ status: 'waiting', waitingCount: 0, cancelRequestedAt: T2 })
    const completed = store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '最终答复', at: T3 })
    expect(completed.run.status).toBe('completed')
    expect(completed.run.answer).toBe('最终答复')
    expect(completed.run.endedAt).toBe(T3)
    expect(completed.run.cancelRequestedAt).toBe(T2)
    expect(completed.event.type).toBe('run.finished')
    expect(completed.event.payload).toEqual({ status: 'completed', answer: '最终答复', cancelRequestedAt: T2 })
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'cancelled', at: T4 }))).toBe('run_terminal')
    expect(completed.run.lastEventSeq).toBe(4)
    expect(store.readRunEvents(ACTOR, 'run_1').events.map((event) => event.seq)).toEqual([1, 2, 3, 4])
  })

  it('validates failure shape and keeps cancelRequestedAt through terminal states', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'failed', at: T1 }))).toBe('invalid_input')
    expect(
      codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', failure: { code: 'INTERNAL', message: 'x', retryable: false }, at: T1 }))
    ).toBe('invalid_input')
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'running', answer: 'x', at: T1 }))).toBe('invalid_input')
    const failed = store.updateRunStatus(ACTOR, 'run_1', {
      status: 'failed',
      at: T2,
      cancelRequestedAt: T1,
      failure: { code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true },
    })
    expect(failed.run.failure).toEqual({ code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true })
    expect(failed.event.payload).toEqual({
      status: 'failed',
      failure: { code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true },
      cancelRequestedAt: T1,
    })
  })
})

describe('runtime store: operations, CAS and unknown blocking', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedRun(): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
  }

  it('stores raw args only internally while argsSummary, events and logs stay redacted; argsDigest is never public', () => {
    seedRun()
    const created = store.createOperation(ACTOR, {
      id: 'op_1',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      argsRaw: { deviceId: 'd1', password: 'RawSecret#1', note: 'call 13800138000' },
      argsDigest: 'a'.repeat(64),
      createdAt: T1,
    })
    expect(created.operation.status).toBe('ready')
    expect(created.operation.inputVersion).toBe(1)
    expect(created.operation.argsDigest).toBeUndefined()
    expect(JSON.stringify(created.operation)).not.toContain('RawSecret#1')
    expect(JSON.stringify(created.event)).not.toContain('RawSecret#1')
    expect(JSON.stringify(created.event)).not.toContain('13800138000')
    expect(created.operation.argsSummary?.password).toBe('***')
    expect(String(created.operation.argsSummary?.note)).not.toContain('13800138000')
    expect(store.readOperationExecutionArgs(ACTOR, 'run_1', 'op_1')).toEqual({
      deviceId: 'd1',
      password: 'RawSecret#1',
      note: 'call 13800138000',
    })
    expect(codeOf(() => store.readOperationExecutionArgs(OTHER, 'run_1', 'op_1'))).toBe('not_owned')
    expect(
      codeOf(() =>
        store.createOperation(ACTOR, { id: 'op_bad', runId: 'run_1', toolName: 'x', toolKind: 'business.query', argsRaw: { proof: 'p' }, createdAt: T1 })
      )
    ).toBe('invalid_input')
    expect(
      codeOf(() =>
        store.createOperation(ACTOR, {
          id: 'op_bad2',
          runId: 'run_1',
          toolName: 'x',
          toolKind: 'business.query',
          argsRaw: { nested: { Authorization: 'Bearer z' } },
          createdAt: T1,
        })
      )
    ).toBe('invalid_input')
  })

  it('masks dot-path secretFieldPaths and pin/otp canaries across argsSummary, events, waits, submissions, audit, evidence and logs', () => {
    const logs: string[] = []
    const logger: RuntimeStoreLogger = { warn: (fields, message) => logs.push(JSON.stringify({ fields, message })) }
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db, { logger })
    try {
      const PIN = 'PIN-CANARY-7f3a9'
      const OTP = 'OTP-CANARY-8b2c4'
      const CALLER = 'CALLER-CANARY-9z1'
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      // 仅声明点分路径 profile.pin；otp 未声明，靠默认 pin/otp 键提示掩码与提取字面值
      const created = s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { deviceId: 'd1', profile: { pin: PIN }, otp: OTP, note: `pin=${PIN} otp=${OTP}` },
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      expect(JSON.stringify(created)).not.toContain(PIN)
      expect(JSON.stringify(created)).not.toContain(OTP)
      expect(created.operation.argsSummary).toEqual({ deviceId: 'd1', profile: { pin: '***' }, otp: '***', note: 'pin=*** otp=***' })

      // 输入等待：form.missing / schema default / form_json / wait.opened 不含 canary
      const opened = s.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: [`profile.pin (${PIN})`, `otp (${OTP})`],
          fields: [
            { path: 'profile.pin', secret: true, schema: { type: 'string', default: PIN } },
            { path: 'otp', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      expect(JSON.stringify(opened)).not.toContain(PIN)
      expect(JSON.stringify(opened)).not.toContain(OTP)
      if (opened.wait.kind === 'input') {
        expect(opened.wait.form.missing).toEqual(['profile.pin (***)', 'otp (***)'])
        expect(opened.wait.form.fields[0]?.schema.default).toBe('***')
        expect(opened.wait.form.fields[0]?.path).toBe('profile.pin')
      }
      const formRow = db.prepare('SELECT form_json FROM runtime_waits WHERE id = ?').get('wait_1') as unknown as { form_json: string }
      expect(formRow.form_json).not.toContain(PIN)
      expect(formRow.form_json).not.toContain(OTP)
      expect(JSON.stringify(s.getWait(ACTOR, 'run_1', 'wait_1'))).not.toContain(PIN)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(PIN)

      // 提交补参：回执 / values_redacted / 事件 / 快照不含 canary；点分路径与 otp 均掩码
      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { profile: { pin: PIN }, otp: OTP, note: `retry pin ${PIN}` },
        submittedAt: T2,
      })
      expect(JSON.stringify(submitted)).not.toContain(PIN)
      expect(JSON.stringify(submitted)).not.toContain(OTP)
      const redactedRow = db
        .prepare('SELECT values_redacted FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as {
        values_redacted: string
      }
      expect(redactedRow.values_redacted).not.toContain(PIN)
      expect(redactedRow.values_redacted).not.toContain(OTP)
      expect(JSON.parse(redactedRow.values_redacted)).toEqual({ profile: { pin: '***' }, otp: '***', note: 'retry pin ***' })
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(PIN)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(OTP)

      // 审批等待：summary / argsRedacted / wait.opened 不含 canary
      const approvalOp = s.createOperation(ACTOR, {
        id: 'op_2',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R3',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd2', profile: { pin: PIN }, otp: OTP },
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      expect(JSON.stringify(approvalOp)).not.toContain(PIN)
      const approval = s.openWait(ACTOR, {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_2',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: `请确认 profile.pin=${PIN} otp=${OTP}`,
        argsRedacted: { deviceId: 'd2', profile: { pin: PIN }, otp: OTP, note: `otp=${OTP}` },
        card: 'transition',
      })
      expect(JSON.stringify(approval)).not.toContain(PIN)
      expect(JSON.stringify(approval)).not.toContain(OTP)
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).not.toContain(PIN)
        expect(approval.wait.summary).not.toContain(OTP)
        expect((approval.wait.argsRedacted.profile as Record<string, unknown>).pin).toBe('***')
        expect(approval.wait.argsRedacted.otp).toBe('***')
        expect(String(approval.wait.argsRedacted.note)).not.toContain(OTP)
      }
      const snapshot = JSON.stringify(s.getRunSnapshot(ACTOR, 'run_1'))
      expect(snapshot).not.toContain(PIN)
      expect(snapshot).not.toContain(OTP)

      // 审计：reason / actorName / decidedBy / input / output / details 与调用方 secretValues 全部脱敏
      const audit = s.appendAudit(ACTOR, {
        id: 'aud_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 2,
        createdAt: T3,
        at: T3,
        actorName: `operator ${PIN}`,
        decidedBy: `approver ${OTP}`,
        outbound: true,
        ok: false,
        code: 'TIMEOUT',
        reason: `pin ${PIN} otp ${OTP} caller ${CALLER}`,
        inputHash: 'h',
        elapsedMs: 5,
        logInput: true,
        rawInput: { profile: { pin: PIN }, otp: OTP, note: CALLER },
        logOutput: true,
        rawOutput: { profile: { pin: PIN }, otp: OTP, echo: `caller ${CALLER}` },
        details: { phase: `pin=${PIN}`, keys: `otp=${OTP}`, capset: `c=${CALLER}` },
        redaction: { secretValues: [CALLER] },
      })
      for (const canary of [PIN, OTP, CALLER]) {
        expect(JSON.stringify(audit)).not.toContain(canary)
        expect(JSON.stringify(s.getAudit(ACTOR, 'aud_1'))).not.toContain(canary)
        expect(JSON.stringify(s.listAudits(ACTOR, 'run_1'))).not.toContain(canary)
      }
      const auditRow = db
        .prepare('SELECT reason, actor_name, decided_by, input_json, output_json, details_json FROM runtime_audit_log WHERE id = ?')
        .get('aud_1') as unknown as Record<string, unknown>
      for (const canary of [PIN, OTP, CALLER]) expect(JSON.stringify(auditRow)).not.toContain(canary)

      // 证据：reason / summary / chart 与调用方 secretValues 全部脱敏；读出口不还原
      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 2,
        kind: 'recovery',
        ok: false,
        outbound: true,
        reason: `核验 pin=${PIN} otp=${OTP} caller=${CALLER}`,
        summary: `结果含 ${PIN} 与 ${OTP} 与 ${CALLER}`,
        chart: { kind: 'bar', title: `pin ${PIN}`, x: [OTP], series: [{ name: `otp ${OTP}`, y: [1] }] },
        elapsedMs: 1,
        createdAt: T3,
        redaction: { secretValues: [CALLER] },
      })
      for (const canary of [PIN, OTP, CALLER]) {
        expect(JSON.stringify(evidence)).not.toContain(canary)
        expect(JSON.stringify(s.getToolEvidence(ACTOR, 'ev_1'))).not.toContain(canary)
        expect(JSON.stringify(s.listToolEvidence(ACTOR, 'run_1'))).not.toContain(canary)
      }
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_1') as unknown as Record<
        string,
        unknown
      >
      for (const canary of [PIN, OTP, CALLER]) expect(JSON.stringify(evidenceRow)).not.toContain(canary)

      // 拒绝的写入触发日志也只含白名单字段，绝无 canary
      expect(
        codeOf(() =>
          s.recordToolEvidence(ACTOR, {
            id: 'ev_bad',
            runId: 'run_1',
            operationId: 'op_1',
            inputVersion: 99,
            kind: 'recovery',
            ok: true,
            outbound: true,
            reason: PIN,
            summary: OTP,
            createdAt: T3,
          })
        )
      ).toBe('invalid_input')
      expect(logs.length).toBeGreaterThan(0)
      for (const canary of [PIN, OTP, CALLER]) expect(logs.join('\n')).not.toContain(canary)
    } finally {
      s.close()
    }
  })

  it('omits riskLevel key for unknown tools and never fills R0', () => {
    seedRun()
    const { operation } = store.createOperation(ACTOR, {
      id: 'op_u',
      runId: 'run_1',
      toolName: 'custom.thing',
      toolKind: 'business.command',
      argsRaw: {},
      createdAt: T1,
    })
    expect('riskLevel' in operation).toBe(false)
    const snap = store.getRunSnapshot(ACTOR, 'run_1')
    expect('riskLevel' in (snap.operations[0] ?? {})).toBe(false)
  })

  it('claims ready -> dispatching atomically once and never re-queues dispatching or unknown', () => {
    seedRun()
    store.createOperation(ACTOR, { id: 'op_1', runId: 'run_1', toolName: 't', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
    const claimed = claimOnRunning(store, ACTOR, 'run_1', 'op_1', T1)
    expect(claimed.operation.status).toBe('dispatching')
    expect(claimed.event.type).toBe('operation.updated')
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T2))).toBe('operation_not_dispatchable')
    const settled = store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
    expect(settled.operation.status).toBe('succeeded')
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T3))).toBe('operation_not_dispatchable')
  })

  it('keeps dispatching and unknown operations untouched across close/reopen and never re-dispatches them', () => {
    const path = tempDbPath('reopen-ops')
    const first = openRuntimeStore(path)
    first.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    first.createOperation(ACTOR, { id: 'op_d', runId: 'run_1', toolName: 't1', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
    claimOnRunning(first, ACTOR, 'run_1', 'op_d', T1)
    first.createOperation(ACTOR, {
      id: 'op_u',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R3',
      argsRaw: {},
      createdAt: T1,
    })
    claimOnRunning(first, ACTOR, 'run_1', 'op_u', T1)
    first.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
    const seqBefore = first.getRun(ACTOR, 'run_1').lastEventSeq
    first.close()

    const second = openRuntimeStore(path)
    try {
      // 重启/重复打开不改写状态：dispatching 仍是 dispatching，unknown 仍是 unknown
      expect(second.getOperation(ACTOR, 'run_1', 'op_d').status).toBe('dispatching')
      expect(second.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
      expect(second.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
      // 二者都不可被重新领取，也不产生新事件
      expect(codeOf(() => claimOnRunning(second, ACTOR, 'run_1', 'op_d', T3))).toBe('operation_not_dispatchable')
      expect(codeOf(() => claimOnRunning(second, ACTOR, 'run_1', 'op_u', T3))).toBe('operation_not_dispatchable')
      expect(second.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
      // unknown 不可直接结算为终态，也不能让 run completed
      expect(codeOf(() => second.settleOperation(ACTOR, 'run_1', 'op_u', { at: T3, outcome: { kind: 'succeeded', outbound: true } }))).toBe(
        'operation_unknown_state'
      )
      expect(codeOf(() => second.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T3 }))).toBe('run_blocked_by_unknown')
      // 仍持有证据的 dispatching 操作可在重开后经正常结算落终态（不重投）
      const settled = second.settleOperation(ACTOR, 'run_1', 'op_d', { at: T3, outcome: { kind: 'succeeded', outbound: true } })
      expect(settled.operation.status).toBe('succeeded')
      // unknown 只能凭同操作证据补记转终态
      const evidence = second.recordToolEvidence(ACTOR, {
        id: 'ev_reopen',
        runId: 'run_1',
        operationId: 'op_u',
        inputVersion: 1,
        kind: 'recovery',
        ok: true,
        outbound: true,
        summary: '人工核验：设备重启已完成',
        createdAt: T3,
      })
      const resolved = second.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
        at: T4,
        evidenceId: evidence.id,
        outcome: { kind: 'succeeded', outbound: true },
      })
      expect(resolved.operation.status).toBe('succeeded')
    } finally {
      second.close()
    }
  })

  it('settles dispatching operations with sanitized bounded results and rejects invalid outcomes', () => {
    seedRun()
    store.createOperation(ACTOR, { id: 'op_1', runId: 'run_1', toolName: 't', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
    expect(codeOf(() => store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } }))).toBe(
      'operation_not_settleable'
    )
    claimOnRunning(store, ACTOR, 'run_1', 'op_1', T1)
    expect(
      codeOf(() =>
        store.settleOperation(ACTOR, 'run_1', 'op_1', {
          at: T2,
          outcome: { kind: 'failed', outbound: true, code: 'OPERATION_OUTCOME_UNKNOWN', reason: 'x', retryable: false },
        })
      )
    ).toBe('invalid_input')
    expect(codeOf(() => store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: false } as never }))).toBe(
      'invalid_input'
    )
    const bigSummary = `${'A'.repeat(9000)} 13800138000`
    const settled = store.settleOperation(ACTOR, 'run_1', 'op_1', {
      at: T2,
      outcome: { kind: 'succeeded', outbound: true, auditId: 'aud_1' },
      result: { summary: bigSummary, elapsedMs: 15, waitMs: 3 },
    })
    expect(settled.operation.status).toBe('succeeded')
    const outcome = settled.operation.outcome
    expect(outcome?.kind).toBe('succeeded')
    if (outcome?.kind === 'succeeded') {
      expect(outcome.auditId).toBe('aud_1')
      expect(Buffer.byteLength(outcome.result?.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(outcome.result?.summary?.endsWith('…（截断）')).toBe(true)
      expect(outcome.result?.summary).not.toContain('13800138000')
      expect(outcome.result?.elapsedMs).toBe(15)
    }
    expect(codeOf(() => store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T3, outcome: { kind: 'cancelled', outbound: false } }))).toBe(
      'operation_not_settleable'
    )
  })

  it('blocks run completion while an unknown operation is unresolved and only accepts evidence-backed terminal outcomes', () => {
    seedRun()
    store.createOperation(ACTOR, {
      id: 'op_u',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R3',
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
    claimOnRunning(store, ACTOR, 'run_1', 'op_u', T1)
    const unknown = store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
    expect(unknown.operation.status).toBe('unknown')
    expect(unknown.operation.outcome).toEqual({ kind: 'unknown', outbound: true, reason: 'transport_lost' })
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_u', T3))).toBe('operation_not_dispatchable')
    expect(
      codeOf(() =>
        store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T3, outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false } })
      )
    ).toBe('operation_unknown_state')
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T3 }))).toBe('run_blocked_by_unknown')
    expect(
      codeOf(() =>
        store.updateRunStatus(ACTOR, 'run_1', { status: 'failed', failure: { code: 'UPSTREAM_UNAVAILABLE', message: 'x', retryable: true }, at: T3 })
      )
    ).toBe('run_blocked_by_unknown')
    expect(
      codeOf(() =>
        store.updateRunStatus(ACTOR, 'run_1', {
          status: 'failed',
          failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: '无法核验', retryable: true },
          at: T3,
        })
      )
    ).toBe('invalid_input')

    // 缺少证据 → 不可转终态
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T3, evidenceId: 'ev_missing', outcome: { kind: 'succeeded', outbound: true } }))
    ).toBe('evidence_required')
    // 其它操作的证据也不行
    store.createOperation(ACTOR, { id: 'op_other', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T1 })
    const otherEvidence = store.recordToolEvidence(ACTOR, {
      id: 'ev_other',
      runId: 'run_1',
      operationId: 'op_other',
      inputVersion: 1,
      kind: 'result',
      ok: true,
      outbound: true,
      createdAt: T3,
    })
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T3, evidenceId: otherEvidence.id, outcome: { kind: 'succeeded', outbound: true } })
      )
    ).toBe('evidence_required')

    const evidence = store.recordToolEvidence(ACTOR, {
      id: 'ev_1',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: true,
      outbound: true,
      summary: '人工核验：设备重启已完成',
      createdAt: T3,
    })
    expect(evidence.truncated).toBe(false)
    // 证据 ok:true 与 failed(outbound:true) 结局不相容 → 拒绝补记且操作保持 unknown
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
          at: T4,
          evidenceId: 'ev_1',
          outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: '核验为超时', retryable: false },
        })
      )
    ).toBe('evidence_required')
    expect(store.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
    // 确定性业务失败证据（ok:false / outbound:true / 非 UNKNOWN 码）→ 允许补记 failed(outbound:true)
    const failureEvidence = store.recordToolEvidence(ACTOR, {
      id: 'ev_2',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: false,
      outbound: true,
      code: 'TIMEOUT',
      reason: '核验为超时',
      createdAt: T3,
    })
    expect(failureEvidence.ok).toBe(false)
    const resolved = store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
      at: T4,
      evidenceId: 'ev_2',
      outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: '核验为超时', retryable: false },
    })
    expect(resolved.operation.status).toBe('failed')
    expect(resolved.operation.outcome).toEqual({ kind: 'failed', outbound: true, code: 'TIMEOUT', reason: '核验为超时', retryable: false })
    // 二次补记被拒绝
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_1', outcome: { kind: 'cancelled', outbound: false } }))
    ).toBe('operation_not_settleable')
    claimOnRunning(store, ACTOR, 'run_1', 'op_other', T4)
    store.settleOperation(ACTOR, 'run_1', 'op_other', { at: T4, outcome: { kind: 'succeeded', outbound: true }, result: { summary: 'ok' } })
    const completed = store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '已核验', at: T4 })
    expect(completed.run.status).toBe('completed')
  })

  it('permits the OPERATION_OUTCOME_UNKNOWN terminal failure for unresolved unknown operations', () => {
    seedRun()
    store.createOperation(ACTOR, {
      id: 'op_u',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R3',
      argsRaw: {},
      createdAt: T1,
    })
    claimOnRunning(store, ACTOR, 'run_1', 'op_u', T1)
    store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'response_unverifiable' } })
    const failed = store.updateRunStatus(ACTOR, 'run_1', {
      status: 'failed',
      at: T3,
      failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: '无法核验写操作结果', retryable: false },
    })
    expect(failed.run.status).toBe('failed')
    expect(failed.run.failure).toEqual({ code: 'OPERATION_OUTCOME_UNKNOWN', message: '无法核验写操作结果', retryable: false })
    // 未知操作本身仍保持 unknown（永不自动映射为 failed）
    expect(store.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
  })

  it('only accepts determined outbound evidence for unknown resolution and rejects whitewashing attempts', () => {
    seedRun()
    store.createOperation(ACTOR, {
      id: 'op_u',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R3',
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
    claimOnRunning(store, ACTOR, 'run_1', 'op_u', T1)
    expect(
      store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } }).operation.status
    ).toBe('unknown')
    store.recordToolEvidence(ACTOR, {
      id: 'ev_ok',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: true,
      outbound: true,
      summary: '人工核验：已完成',
      createdAt: T3,
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_fail',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: false,
      outbound: true,
      code: 'TIMEOUT',
      createdAt: T3,
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_unknown_kind',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'unknown',
      ok: true,
      outbound: true,
      createdAt: T3,
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_not_outbound',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: false,
      outbound: false,
      createdAt: T3,
    })
    const staysUnknown = (): void => {
      const current = store.getOperation(ACTOR, 'run_1', 'op_u')
      expect(current.status).toBe('unknown')
      expect(current.outcome?.kind).toBe('unknown')
    }
    // 取消/到期/驳回/未出站失败都不得洗白 unknown
    for (const outcome of [
      { kind: 'cancelled', outbound: false },
      { kind: 'expired', outbound: false },
      { kind: 'rejected', outbound: false },
      { kind: 'failed', outbound: false, code: 'TIMEOUT', reason: 'x', retryable: false },
      { kind: 'failed', outbound: true, code: 'OPERATION_OUTCOME_UNKNOWN', reason: 'x', retryable: false },
      { kind: 'succeeded', outbound: false },
      { kind: 'unknown', outbound: true },
    ] as const) {
      expect(codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_ok', outcome: outcome as never }))).toBe(
        'invalid_input'
      )
      staysUnknown()
    }
    // 证据 kind=unknown 或 ok/outbound 与结局不相容 → 拒绝
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_unknown_kind', outcome: { kind: 'succeeded', outbound: true } })
      )
    ).toBe('evidence_required')
    staysUnknown()
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
          at: T4,
          evidenceId: 'ev_not_outbound',
          outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
        })
      )
    ).toBe('evidence_required')
    staysUnknown()
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
          at: T4,
          evidenceId: 'ev_ok',
          outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
        })
      )
    ).toBe('evidence_required')
    staysUnknown()
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_fail', outcome: { kind: 'succeeded', outbound: true } }))
    ).toBe('evidence_required')
    staysUnknown()
    // 仍不能 completed
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T4 }))).toBe('run_blocked_by_unknown')
    // 确定成功证据 → 补记 succeeded 并带真实工具结果
    const resolved = store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_ok', outcome: { kind: 'succeeded', outbound: true } })
    expect(resolved.operation.status).toBe('succeeded')
    expect(resolved.operation.outcome).toMatchObject({ kind: 'succeeded', outbound: true, result: { summary: '人工核验：已完成' } })
    expect(resolved.event.type).toBe('operation.updated')
    // 终态后不再接受第二次补记
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
          at: T4,
          evidenceId: 'ev_fail',
          outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
        })
      )
    ).toBe('operation_not_settleable')
  })

  it('rejects evidence recorded for an older input version of the unknown operation', () => {
    seedRun()
    store.createOperation(ACTOR, {
      id: 'op_v',
      runId: 'run_1',
      toolName: 'report.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'awaiting_input',
      argsRaw: {},
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: 'wait_v',
      runId: 'run_1',
      operationId: 'op_v',
      kind: 'input',
      createdAt: T1,
      expiresAt: EXPIRES,
      form: { missing: ['x'], fields: [{ path: 'x', schema: { type: 'string' } }] },
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_v1',
      runId: 'run_1',
      operationId: 'op_v',
      inputVersion: 1,
      kind: 'recovery',
      ok: true,
      outbound: true,
      createdAt: T1,
    })
    store.submitWaitInput(ACTOR, 'run_1', 'wait_v', { operationStatus: 'ready', submissionId: 'inp_v', inputVersion: 1, values: { x: 'ok' }, submittedAt: T2 })
    claimOnRunning(store, ACTOR, 'run_1', 'op_v', T2)
    store.settleOperation(ACTOR, 'run_1', 'op_v', { at: T3, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_v', { at: T4, evidenceId: 'ev_v1', outcome: { kind: 'succeeded', outbound: true } }))
    ).toBe('evidence_required')
    expect(store.getOperation(ACTOR, 'run_1', 'op_v').status).toBe('unknown')
    // 当前版本（inputVersion=2）的证据才可补记
    store.recordToolEvidence(ACTOR, {
      id: 'ev_v2',
      runId: 'run_1',
      operationId: 'op_v',
      inputVersion: 2,
      kind: 'recovery',
      ok: true,
      outbound: true,
      summary: '人工核验：设备重启已完成',
      createdAt: T3,
    })
    const resolved = store.resolveUnknownOperation(ACTOR, 'run_1', 'op_v', { at: T4, evidenceId: 'ev_v2', outcome: { kind: 'succeeded', outbound: true } })
    expect(resolved.operation.status).toBe('succeeded')
  })
})

describe('runtime store: approval waits and decisions', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedApprovalOp(opId = 'op_1', risk: 'R2' | undefined = 'R2'): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: opId,
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      ...(risk === undefined ? {} : { riskLevel: risk }),
      status: 'awaiting_approval',
      argsRaw: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      createdAt: T1,
    })
  }

  function openApproval(waitId = 'wait_1', opId = 'op_1') {
    return store.openWait(ACTOR, {
      id: waitId,
      runId: 'run_1',
      operationId: opId,
      kind: 'approval',
      createdAt: T1,
      expiresAt: EXPIRES,
      summary: '将重启设备 d1，请联系 13800138000 确认',
      argsRedacted: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      card: 'transition',
    })
  }

  it('opens an approval wait bound to the operation version with redacted summary/args and emits wait.opened + operation.updated', () => {
    seedApprovalOp()
    const opened = openApproval()
    expect(opened.wait.kind).toBe('approval')
    if (opened.wait.kind === 'approval') {
      expect(opened.wait.status).toBe('open')
      expect(opened.wait.inputVersion).toBe(1)
      expect(opened.wait.decisionRule).toBe('single_actor')
      expect(opened.wait.card).toBe('transition')
      expect(opened.wait.summary).not.toContain('13800138000')
      expect(opened.wait.argsRedacted.password).toBe('***')
      expect(JSON.stringify(opened.wait)).not.toContain('ApprovalSecret#1')
    }
    expect(opened.operation.status).toBe('awaiting_approval')
    expect(opened.operation.waitId).toBe('wait_1')
    expect(opened.events.map((event) => event.type)).toEqual(['wait.opened', 'operation.updated'])
    expect(opened.events.map((event) => event.seq)).toEqual([3, 4])
    expect(store.getRun(ACTOR, 'run_1').waitingCount).toBe(1)
    expect(JSON.stringify(store.readRunEvents(ACTOR, 'run_1').events)).not.toContain('ApprovalSecret#1')
    // 同 operation 第二个 open wait 拒绝
    expect(codeOf(() => openApproval('wait_2'))).toBe('conflict')
  })

  it('rejects approval wait opening when the operation has no riskLevel', () => {
    seedApprovalOp('op_1')
    store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_2', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_unknown_risk',
      runId: 'run_2',
      toolName: 'custom.thing',
      toolKind: 'business.command',
      status: 'awaiting_approval',
      argsRaw: {},
      createdAt: T1,
    })
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_x',
          runId: 'run_2',
          operationId: 'op_unknown_risk',
          kind: 'approval',
          createdAt: T1,
          expiresAt: EXPIRES,
          summary: '需确认',
          argsRedacted: {},
        })
      )
    ).toBe('invalid_input')
  })

  it('records an immutable approve decision, releases the operation to ready and replays idempotently', () => {
    seedApprovalOp()
    openApproval()
    expect(codeOf(() => store.decideWait(OTHER, 'run_1', 'wait_1', { decisionId: 'dec_x', action: 'approve', decidedAt: T2 }))).toBe('not_owned')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_bad', action: 'maybe' as never, decidedAt: T2 }))).toBe(
      'invalid_decision'
    )
    const decided = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_1', action: 'approve', actorName: '张三', decidedAt: T2 })
    expect(decided.replayed).toBe(false)
    expect(decided.decision).toEqual({
      id: 'dec_1',
      waitId: 'wait_1',
      operationId: 'op_1',
      inputVersion: 1,
      action: 'approve',
      actorId: ACTOR,
      actorName: '张三',
      decidedAt: T2,
    })
    expect('runId' in decided.decision).toBe(false)
    expect('resumedRunId' in decided.decision).toBe(false)
    expect(decided.wait.status).toBe('approved')
    if (decided.wait.kind === 'approval') expect(decided.wait.decisionId).toBe('dec_1')
    expect(decided.operation.status).toBe('ready')
    expect(decided.operation.decisionId).toBe('dec_1')
    expect(decided.operation.decisionActorId).toBe(ACTOR)
    expect(decided.operation.waitId).toBeUndefined()
    expect(decided.events.map((event) => event.type)).toEqual(['decision.recorded', 'wait.closed', 'operation.updated'])
    expect(decided.events.map((event) => event.seq)).toEqual([5, 6, 7])
    expect(store.getRun(ACTOR, 'run_1').waitingCount).toBe(0)

    // 同决定重放：不追加事件、不重复落账
    const replay = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_1', action: 'approve', decidedAt: T3 })
    expect(replay.replayed).toBe(true)
    expect(replay.decision).toEqual(decided.decision)
    expect(replay.events).toEqual([])
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(7)
    // 不同动作：不可变拒绝
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_2', action: 'reject', decidedAt: T3 }))).toBe('wait_already_decided')
    // 已放行的 ready 操作可领取
    expect(claimOnRunning(store, ACTOR, 'run_1', 'op_1', T4).operation.status).toBe('dispatching')
  })

  it('maps reject decisions to operation rejected outcome carrying decisionId', () => {
    seedApprovalOp()
    openApproval()
    const decided = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_rej', action: 'reject', decidedAt: T2 })
    expect(decided.wait.status).toBe('rejected')
    expect(decided.operation.status).toBe('rejected')
    expect(decided.operation.outcome).toEqual({ kind: 'rejected', outbound: false, decisionId: 'dec_rej' })
    expect(decided.operation.decisionId).toBe('dec_rej')
    expect(decided.operation.decisionActorId).toBe(ACTOR)
    expect(decided.operation.waitId).toBeUndefined()
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T3))).toBe('operation_not_dispatchable')
    const replay = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_rej', action: 'reject', decidedAt: T4 })
    expect(replay.replayed).toBe(true)
    expect(replay.events).toEqual([])
  })

  it('closes waits as expired/cancelled with CAS, maps operation outcomes and rejects late decisions', () => {
    seedApprovalOp()
    openApproval()
    const expired = store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: EXPIRES })
    expect(expired.wait.status).toBe('expired')
    expect(expired.wait.resolvedAt).toBe(EXPIRES)
    expect(expired.operation.status).toBe('expired')
    expect(expired.operation.outcome).toEqual({ kind: 'expired', outbound: false, waitId: 'wait_1' })
    expect(expired.events.map((event) => event.type)).toEqual(['wait.closed', 'operation.updated'])
    // 同终态重复 close：幂等无新事件
    const again = store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: T4 })
    expect(again.events).toEqual([])
    expect(codeOf(() => store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'cancelled', at: T4 }))).toBe('wait_expired')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_late', action: 'approve', decidedAt: T4 }))).toBe('wait_expired')

    // cancelled 路径
    store.createOperation(ACTOR, {
      id: 'op_2',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_approval',
      argsRaw: {},
      createdAt: T2,
    })
    store.openWait(ACTOR, {
      id: 'wait_2',
      runId: 'run_1',
      operationId: 'op_2',
      kind: 'approval',
      createdAt: T2,
      expiresAt: EXPIRES,
      summary: '二次确认',
      argsRedacted: {},
    })
    const cancelled = store.closeWait(ACTOR, 'run_1', 'wait_2', { status: 'cancelled', at: T3 })
    expect(cancelled.operation.status).toBe('cancelled')
    expect(cancelled.operation.outcome).toEqual({ kind: 'cancelled', outbound: false })
  })

  it('expires approval decisions whose decidedAt is at or after expiresAt', () => {
    seedApprovalOp()
    openApproval()
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_late', action: 'approve', decidedAt: EXPIRES }))).toBe('wait_expired')
  })

  it('rejects kind mismatches and invalid wait inputs', () => {
    seedApprovalOp()
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_i',
          runId: 'run_1',
          operationId: 'op_1',
          kind: 'input',
          createdAt: T1,
          expiresAt: EXPIRES,
          form: { missing: [], fields: [] },
        })
      )
    ).toBe('wait_kind_mismatch')
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_bad',
          runId: 'run_1',
          operationId: 'op_1',
          kind: 'approval',
          createdAt: T1,
          expiresAt: T1,
          summary: 'x',
          argsRedacted: {},
        })
      )
    ).toBe('invalid_input')
    openApproval()
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', { operationStatus: 'ready', submissionId: 'inp_x', inputVersion: 1, values: {}, submittedAt: T2 })
      )
    ).toBe('wait_kind_mismatch')
  })

  it('checks run and wait ownership before validating the decision body (anti-enumeration)', () => {
    seedApprovalOp()
    openApproval()
    const malformed = { decisionId: '', decidedAt: 'not-a-time', action: 'maybe' as never, actorName: 5 as never }
    // OTHER actor / 不存在的资源 + 畸形 body → not_owned / not_found，而不是 invalid_decision / invalid_input
    expect(codeOf(() => store.decideWait(OTHER, 'run_1', 'wait_1', malformed))).toBe('not_owned')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_missing', 'wait_1', malformed))).toBe('not_found')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_missing', malformed))).toBe('not_found')
    expect(codeOf(() => store.decideWait(OTHER, 'run_1', 'wait_1', { decisionId: 'dec_x', decidedAt: T2, action: 'approve' }))).toBe('not_owned')
    // 合法归属 + 畸形 body → body 形态错误
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_x', decidedAt: T2, action: 'maybe' as never }))).toBe('invalid_decision')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', malformed))).toBe('invalid_input')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: '', decidedAt: T2, action: 'approve' }))).toBe('invalid_input')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_x', decidedAt: 'bad', action: 'approve' }))).toBe('invalid_input')
    // 畸形 body 不改变等待状态
    expect(store.getWait(ACTOR, 'run_1', 'wait_1').status).toBe('open')
  })
})

describe('runtime store: input waits, submissions and idempotency', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedInputOp(): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_1',
      runId: 'run_1',
      toolName: 'report.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'awaiting_input',
      argsRaw: { deviceId: 'd1' },
      secretFieldPaths: ['password'],
      createdAt: T1,
    })
  }

  function openInput(waitId = 'wait_1'): void {
    store.openWait(ACTOR, {
      id: waitId,
      runId: 'run_1',
      operationId: 'op_1',
      kind: 'input',
      createdAt: T1,
      expiresAt: EXPIRES,
      form: {
        missing: ['reportId', 'password'],
        fields: [
          {
            path: 'reportId',
            label: '报表编号',
            schema: {
              type: 'string',
              title: '一二三四五六七八九十',
              $ref: 'https://evil.example/x',
              minimum: 1,
              'x-internal': 'canary',
              enum: ['a', 'b'],
              default: 'a',
            } as Record<string, unknown>,
          },
          { path: 'password', label: '口令', secret: true, schema: { type: 'string', description: 'd' } },
          { path: 'note', label: '备注', schema: { type: 'string' } },
        ],
      },
    })
  }

  it('sanitizes the wait form through the schema subset whitelist and marks required/secret flags', () => {
    seedInputOp()
    openInput()
    const wait = store.getWait(ACTOR, 'run_1', 'wait_1')
    expect(wait.kind).toBe('input')
    if (wait.kind !== 'input') throw new Error('expected input wait')
    expect(wait.form.missing).toEqual(['reportId', 'password'])
    const first = wait.form.fields[0]
    expect(first?.required).toBe(true)
    expect(Array.from(String(first?.schema.title))).toHaveLength(8)
    expect(first?.schema).not.toHaveProperty('$ref')
    expect(first?.schema).not.toHaveProperty('minimum')
    expect(first?.schema).not.toHaveProperty('x-internal')
    expect(first?.schema).toMatchObject({ type: 'string', enum: ['a', 'b'], default: 'a' })
    expect(wait.form.fields[1]?.secret).toBe(true)
    expect(store.getOperation(ACTOR, 'run_1', 'op_1').waitId).toBe('wait_1')
    const events = store.readRunEvents(ACTOR, 'run_1').events
    expect(events.map((event) => event.type)).toEqual(['run.status', 'operation.updated', 'wait.opened', 'operation.updated'])
  })

  it('validates inputVersion, idempotency key binding and body digest rules', () => {
    seedInputOp()
    openInput()
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T2,
        })
      )
    ).toBe('wait_input_version_conflict')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          idempotencyKey: 'not-op',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          idempotencyKey: 'x'.repeat(129),
          inputVersion: 1,
          values: {},
          submittedAt: T2,
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(
      codeOf(() =>
        store.submitWaitInput(OTHER, 'run_1', 'wait_1', { operationStatus: 'ready', submissionId: 'inp_1', inputVersion: 1, values: {}, submittedAt: T2 })
      )
    ).toBe('not_owned')
    // 规范化摘要对键顺序不敏感
    expect(requestBodyDigest(1, { a: 1, b: { c: 2, d: 3 } })).toBe(requestBodyDigest(1, { b: { d: 3, c: 2 }, a: 1 }))
    expect(requestBodyDigest(1, { a: 1 })).not.toBe(requestBodyDigest(2, { a: 1 }))
  })

  it('submits once, bumps inputVersion, redacts secret values publicly and replays immutable idempotent requests', () => {
    seedInputOp()
    openInput()
    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1', password: 'TopSecret#9', note: 'Bearer abcdefghijklmnop' },
      submittedAt: T2,
    })
    expect(submitted.replayed).toBe(false)
    expect(submitted.submission).toEqual({
      id: 'inp_1',
      waitId: 'wait_1',
      operationId: 'op_1',
      inputVersion: 2,
      operationStatus: 'ready',
      submittedAt: T2,
      submittedBy: ACTOR,
    })
    expect('runId' in submitted.submission).toBe(false)
    expect(submitted.wait.status).toBe('submitted')
    expect(submitted.operation.status).toBe('ready')
    expect(submitted.operation.inputVersion).toBe(2)
    expect(submitted.operation.waitId).toBeUndefined()
    expect(submitted.events.map((event) => event.type)).toEqual(['input.submitted', 'wait.closed', 'operation.updated'])
    expect(submitted.events.map((event) => event.seq)).toEqual([5, 6, 7])
    const publicJson = JSON.stringify([submitted, store.readRunEvents(ACTOR, 'run_1'), store.getRunSnapshot(ACTOR, 'run_1')])
    expect(publicJson).not.toContain('TopSecret#9')
    expect(publicJson).not.toContain('abcdefghijklmnop')

    // 同 key 不同键顺序、同值 → 重放同一回执
    const replay = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_other',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { note: 'Bearer abcdefghijklmnop', password: 'TopSecret#9', reportId: 'r1' },
      submittedAt: T4,
    })
    expect(replay.replayed).toBe(true)
    expect(replay.submission).toEqual(submitted.submission)
    expect(replay.events).toEqual([])
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(7)
    // 同 key 不同体 → 幂等冲突
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_2',
          idempotencyKey: 'op_1',
          inputVersion: 1,
          values: { reportId: 'r2', password: 'TopSecret#9' },
          submittedAt: T4,
        })
      )
    ).toBe('idempotency_key_conflict')
    // 无幂等键 + 错误版本（≠ wait 绑定的 1）→ 版本冲突先于「已提交」闭合
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_3',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_input_version_conflict')
    // 无幂等键 + 绑定版本 1 的另一次提交 → 已提交（wait_already_submitted）
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_4',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_already_submitted')
  })

  it('does not persist plaintext secret values in the redacted copy of submitted values', () => {
    const path = tempDbPath('secret')
    const fileStore = openRuntimeStore(path)
    try {
      fileStore.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      fileStore.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'report.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'awaiting_input',
        argsRaw: { deviceId: 'd1' },
        secretFieldPaths: ['password'],
        createdAt: T1,
      })
      fileStore.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['password'],
          fields: [
            { path: 'password', secret: true, schema: { type: 'string' } },
            { path: 'reportId', schema: { type: 'string' } },
          ],
        },
      })
      fileStore.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        inputVersion: 1,
        values: { password: 'TopSecret#9', reportId: 'r1' },
        submittedAt: T2,
      })
      const reader = new DatabaseSync(path)
      const inputRow = reader
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as {
        values_redacted: string
        values_internal: string
      }
      expect(JSON.parse(inputRow.values_redacted).password).toBe('***')
      expect(inputRow.values_redacted).not.toContain('TopSecret#9')
      expect(inputRow.values_internal).toContain('TopSecret#9')
      const visibleCols = (reader.prepare('PRAGMA table_info(runtime_session_entries)').all() as unknown as { name: string }[]).map((row) => row.name)
      expect(visibleCols).not.toContain('private_state')
      expect(visibleCols).not.toContain('summary_text')
      expect(visibleCols).not.toContain('assistant_attempt')
      reader.close()
    } finally {
      fileStore.close()
    }
  })

  it('rejects structured schema errors atomically and still advances only for missing-only revalidation', () => {
    seedInputOp()
    openInput()
    const eventsBefore = store.readRunEvents(ACTOR, 'run_1', { limit: 100 }).lastEventSeq
    let failed: unknown
    try {
      store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        submissionId: 'inp_bad',
        inputVersion: 1,
        values: { reportId: 'r1' },
        submittedAt: T2,
        operationStatus: 'awaiting_input',
        missing: ['password'],
        schemaErrors: [{ path: '/password', message: '长度低于允许下限', keyword: 'minLength' }],
      })
    } catch (error) {
      failed = error
    }
    expect(failed).toMatchObject({
      code: 'invalid_wait_input',
      waitInputDetails: {
        missing: ['password'],
        errors: [{ path: '/password', message: '长度低于允许下限', keyword: 'minLength' }],
      },
    })
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 1 })
    expect(store.getWait(ACTOR, 'run_1', 'wait_1')).toMatchObject({ status: 'open', inputVersion: 1 })
    expect(store.readRunEvents(ACTOR, 'run_1', { limit: 100 }).lastEventSeq).toBe(eventsBefore)

    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      submissionId: 'inp_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
      operationStatus: 'awaiting_input',
      missing: ['password'],
    })
    expect(submitted.submission.operationStatus).toBe('awaiting_input')
    expect(submitted.submission.missing).toEqual(['password'])
    expect(submitted.submission).not.toHaveProperty('validationErrors')
    expect(submitted.operation.status).toBe('awaiting_input')
    expect(submitted.operation.inputVersion).toBe(2)
    // 新版本上重新开新等待，绑定 version 2
    const reopened = store.openWait(ACTOR, {
      id: 'wait_2',
      runId: 'run_1',
      operationId: 'op_1',
      kind: 'input',
      createdAt: T2,
      expiresAt: EXPIRES,
      form: { missing: ['password'], fields: [{ path: 'password', secret: true, schema: { type: 'string' } }] },
    })
    expect(reopened.wait.inputVersion).toBe(2)
    expect(openedInputVersion(store)).toBe(2)
  })

  function openedInputVersion(s: RuntimeStore): number {
    return s.getWait(ACTOR, 'run_1', 'wait_2').inputVersion
  }

  it('rejects submissions after expiry and lets expired input waits close the operation', () => {
    seedInputOp()
    openInput()
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: EXPIRES,
        })
      )
    ).toBe('wait_expired')
    const closed = store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: EXPIRES })
    expect(closed.operation.status).toBe('expired')
    expect(closed.operation.outcome).toEqual({ kind: 'expired', outbound: false, waitId: 'wait_1' })
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_expired')
  })

  it('checks run and wait ownership before validating submission body and idempotency key (anti-enumeration)', () => {
    seedInputOp()
    openInput()
    const malformed = {
      submissionId: '',
      submittedAt: 'not-a-time',
      inputVersion: 0,
      values: [] as never,
      idempotencyKey: '',
      operationStatus: 'bogus' as never,
      missing: 'x' as never,
    }
    expect(codeOf(() => store.submitWaitInput(OTHER, 'run_1', 'wait_1', malformed))).toBe('not_owned')
    expect(codeOf(() => store.submitWaitInput(ACTOR, 'run_missing', 'wait_1', malformed))).toBe('not_found')
    expect(codeOf(() => store.submitWaitInput(ACTOR, 'run_1', 'wait_missing', malformed))).toBe('not_found')
    // OTHER + 错误幂等键/畸形 body 仍返回 not_owned，不先抛 invalid_idempotency_key / invalid_wait_input
    expect(
      codeOf(() =>
        store.submitWaitInput(OTHER, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
          idempotencyKey: 'wrong-key',
        })
      )
    ).toBe('not_owned')
    // 合法归属 + 畸形 body/header → invalid_*
    expect(codeOf(() => store.submitWaitInput(ACTOR, 'run_1', 'wait_1', malformed))).toBe('invalid_wait_input')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
          idempotencyKey: '',
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
          idempotencyKey: 'wrong-key',
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(store.getWait(ACTOR, 'run_1', 'wait_1').status).toBe('open')
  })

  it('checks inputVersion before the already-submitted closure while replaying immutable idempotent records first', () => {
    seedInputOp()
    openInput()
    store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
    })
    // 已 submitted + 错版本（2 ≠ wait 绑定 1）→ 版本冲突，而不是 wait_already_submitted
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_2',
          inputVersion: 2,
          values: { reportId: 'r2' },
          submittedAt: T3,
        })
      )
    ).toBe('wait_input_version_conflict')
    // 已 submitted + 绑定版本 1 的另一次提交（无幂等记录命中）→ wait_already_submitted
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_3',
          inputVersion: 1,
          values: { reportId: 'r2' },
          submittedAt: T3,
        })
      )
    ).toBe('wait_already_submitted')
    // 不可变幂等记录优先于版本检查：同 key 同 body（哪怕之后又带 submittedAt/新版本）→ 200 重放；同 key 异 body → 幂等冲突
    const replay = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_4',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T4,
    })
    expect(replay.replayed).toBe(true)
    expect(replay.submission.id).toBe('inp_1')
    expect(replay.events).toEqual([])
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_5',
          idempotencyKey: 'op_1',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T3,
        })
      )
    ).toBe('idempotency_key_conflict')
  })

  it('rejects expired waits before version conflicts for both open-past-expiry and closed-expired waits', () => {
    seedInputOp()
    openInput()
    // open 但 submittedAt 已到/过 expiresAt + 错版本 → wait_expired（到期检查先于版本）
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: EXPIRES,
        })
      )
    ).toBe('wait_expired')
    expect(store.getWait(ACTOR, 'run_1', 'wait_1').status).toBe('open')
    // 已结算为 expired + 错版本 → wait_expired（expired 状态先于版本）
    store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: EXPIRES })
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late2',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_expired')
    expect(store.getOperation(ACTOR, 'run_1', 'op_1').status).toBe('expired')
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(store.readRunEvents(ACTOR, 'run_1').events.length)
  })

  it('keeps runtime_operation_inputs immutable through schema-level UPDATE/DELETE triggers', () => {
    const path = tempDbPath('immutable-inputs')
    const fileStore = openRuntimeStore(path)
    const reader = new DatabaseSync(path)
    try {
      fileStore.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      fileStore.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'report.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'awaiting_input',
        argsRaw: { deviceId: 'd1' },
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      fileStore.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['profile.pin'],
          fields: [
            { path: 'profile.pin', secret: true, schema: { type: 'string' } },
            { path: 'reportId', schema: { type: 'string' } },
          ],
        },
      })
      const submitted = fileStore.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { profile: { pin: 'PinSecret#5' }, reportId: 'r1' },
        submittedAt: T2,
      })
      expect(() => reader.prepare("UPDATE runtime_operation_inputs SET values_redacted = '{}' WHERE operation_id = 'op_1'").run()).toThrow(
        /runtime_operation_inputs_immutable/
      )
      expect(() => reader.prepare("DELETE FROM runtime_operation_inputs WHERE operation_id = 'op_1'").run()).toThrow(/runtime_operation_inputs_immutable/)
      const row = reader
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as {
        values_redacted: string
        values_internal: string
      }
      expect(JSON.parse(row.values_redacted)).toEqual({ profile: { pin: '***' }, reportId: 'r1' })
      expect(row.values_redacted).not.toContain('PinSecret#5')
      // 插入/幂等重放不受触发器影响
      const replay = fileStore.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_other',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { reportId: 'r1', profile: { pin: 'PinSecret#5' } },
        submittedAt: T4,
      })
      expect(replay.replayed).toBe(true)
      expect(replay.submission).toEqual(submitted.submission)
    } finally {
      reader.close()
      fileStore.close()
    }
  })
})

describe('runtime store: session entries', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedConversationRun(): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
  }

  it('appends user input and assistant messages with seq, internal/private separation and message.completed + entry.appended events', () => {
    seedConversationRun()
    const user = store.appendSessionEntry(ACTOR, {
      id: 'entry_1',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T1,
      kind: 'user_input',
      text: '请帮我重启设备',
    })
    expect(user.entry).toEqual({ id: 'entry_1', conversationId: 'conv_1', runId: 'run_1', seq: 1, createdAt: T1, kind: 'user_input', text: '请帮我重启设备' })
    expect(user.events.map((event) => event.type)).toEqual(['entry.appended'])
    expect(user.events[0]?.seq).toBe(2)

    const assistant = store.appendSessionEntry(ACTOR, {
      id: 'entry_2',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T2,
      kind: 'assistant_message',
      attempt: 2,
      text: '正在重启，手机 13800138000 请确认',
      toolCalls: [
        {
          operationId: 'op_1',
          toolCallId: 'tc_1',
          toolName: 'device.restart',
          toolKind: 'device.command',
          arguments: { deviceId: 'd1', password: 'ToolSecret#3' },
        },
      ],
      privateState: { reasoning: '隐藏推理-canary-1', thinkingSignature: 'sig', encrypted_content: 'enc' },
    })
    expect(assistant.entry.kind).toBe('assistant_message')
    if (assistant.entry.kind === 'assistant_message') {
      expect(assistant.entry.attempt).toBe(2)
      expect(assistant.entry.privateState).toEqual({ reasoning: '隐藏推理-canary-1', thinkingSignature: 'sig', encrypted_content: 'enc' })
      expect(assistant.entry.text).not.toContain('13800138000')
      expect(assistant.entry.toolCalls[0]?.arguments.password).toBe('***')
    }
    expect(assistant.events.map((event) => event.type)).toEqual(['message.completed', 'entry.appended'])
    expect(assistant.events[0]?.seq).toBe(3)
    expect(assistant.events[1]?.seq).toBe(4)

    // 公开读：无私有字段、无隐藏推理，投影重新脱敏
    const page = store.listConversationEntriesForActor(ACTOR, 'conv_1')
    expect(page.entries).toHaveLength(2)
    expect(page.nextAfterSeq).toBeNull()
    const pageJson = JSON.stringify(page)
    expect(pageJson).not.toContain('隐藏推理-canary-1')
    expect(pageJson).not.toContain('ToolSecret#3')
    expect(pageJson).not.toContain('13800138000')
    const assistantView = page.entries[1]
    expect(assistantView?.kind).toBe('assistant_message')
    if (assistantView?.kind === 'assistant_message') {
      expect('attempt' in assistantView).toBe(false)
      expect('privateState' in assistantView).toBe(false)
      expect(assistantView.toolCalls[0]?.toolCallId).toBe('tc_1')
    }

    // 内部读：原样复原（含私有状态/attempt/脱敏后正文）
    const internal = store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_2')
    expect(internal).toEqual(assistant.entry)
    const internalPage = store.listConversationEntriesInternalForActor(ACTOR, 'conv_1')
    expect(internalPage.entries[1]).toEqual(assistant.entry)
    expect(codeOf(() => store.getSessionEntryInternalForActor(OTHER, 'conv_1', 'entry_2'))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesForActor(OTHER, 'conv_1'))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_missing'))).toBe('not_found')
  })

  it('appends tool_result, system_revision and summary entries with whitelist views and internal roundtrip', () => {
    seedConversationRun()
    store.createOperation(ACTOR, {
      id: 'op_1',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      argsRaw: {},
      createdAt: T1,
    })
    // A-03-r1：tool_result 只能绑定到已确定终态且状态一致的操作。
    claimOnRunning(store, ACTOR, 'run_1', 'op_1', T1)
    store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
    store.appendSessionEntry(ACTOR, { id: 'entry_1', conversationId: 'conv_1', runId: 'run_1', createdAt: T1, kind: 'user_input', text: 'u1' })
    store.appendSessionEntry(ACTOR, { id: 'entry_2', conversationId: 'conv_1', runId: 'run_1', createdAt: T1, kind: 'user_input', text: 'u2' })
    store.appendSessionEntry(ACTOR, { id: 'entry_3', conversationId: 'conv_1', runId: 'run_1', createdAt: T1, kind: 'user_input', text: 'u3' })

    const longText = `${'B'.repeat(9000)} 13800138000`
    const toolResult = store.appendSessionEntry(ACTOR, {
      id: 'entry_4',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T2,
      kind: 'tool_result',
      operationId: 'op_1',
      status: 'succeeded',
      text: longText,
      chart: { kind: 'line', title: 't', x: ['a', 'b'], series: [{ name: 's', y: [1, 2] }] },
    })
    expect(toolResult.entry.kind).toBe('tool_result')
    if (toolResult.entry.kind === 'tool_result') {
      expect(toolResult.entry.truncated).toBe(true)
      expect(toolResult.entry.isError).toBe(false)
      expect(toolResult.entry.text).not.toContain('13800138000')
      expect(Buffer.byteLength(toolResult.entry.text, 'utf8')).toBeLessThanOrEqual(8 * 1024)
    }
    expect(toolResult.events.map((event) => event.type)).toEqual(['entry.appended'])
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_bad',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'succeeded',
          text: 'x',
          code: 'OPERATION_OUTCOME_UNKNOWN',
        })
      )
    ).toBe('unknown_outcome_not_allowed')
    // A-03：tool_result 必须关联存在、同 run、同归属的操作
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_missing_op',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_missing',
          status: 'succeeded',
          text: 'x',
        })
      )
    ).toBe('invalid_input')
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_no_run',
          conversationId: 'conv_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'succeeded',
          text: 'x',
        })
      )
    ).toBe('invalid_input')
    store.createRun(OTHER, { id: 'run_b', conversationId: 'conv_b', createdAt: T0 })
    expect(
      codeOf(() =>
        store.appendSessionEntry(OTHER, {
          id: 'entry_other_op',
          conversationId: 'conv_b',
          runId: 'run_b',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'succeeded',
          text: 'x',
        })
      )
    ).toBe('not_owned')
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_bad2',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'unknown' as never,
          text: 'x',
        })
      )
    ).toBe('invalid_input')

    const revision = store.appendSessionEntry(ACTOR, {
      id: 'entry_5',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T2,
      kind: 'system_revision',
      revision: 3,
      changedSections: [
        { id: 'core', order: 1 },
        { id: 'tools', order: 2 },
      ],
      toolsAdded: ['device.restart'],
      toolsRemoved: [],
    })
    expect(revision.entry.kind).toBe('system_revision')
    if (revision.entry.kind === 'system_revision') {
      expect(revision.entry.toolsAdded).toEqual(['device.restart'])
      expect('toolsRemoved' in revision.entry).toBe(false)
    }
    expect(store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_5')).toEqual(revision.entry)

    const summary = store.appendSessionEntry(ACTOR, {
      id: 'entry_6',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T3,
      kind: 'summary',
      attempt: 1,
      summaryId: 'sum_1',
      fromSeq: 1,
      toSeq: 3,
      coversCount: 3,
      strategy: 'rolling-model-v1',
      generatedAt: T3,
      model: 'm1',
      budget: 2048,
      text: '内部摘要正文-canary-2',
    })
    expect(summary.entry.kind).toBe('summary')
    if (summary.entry.kind === 'summary') {
      expect(summary.entry.attempt).toBe(1)
      expect(summary.entry.budget).toBe(2048)
      expect(summary.entry.text).toBe('内部摘要正文-canary-2')
    }
    const page = store.listConversationEntriesForActor(ACTOR, 'conv_1')
    const summaryView = page.entries[5]
    expect(summaryView).toEqual({
      id: 'entry_6',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 6,
      createdAt: T3,
      kind: 'summary',
      summaryId: 'sum_1',
      fromSeq: 1,
      toSeq: 3,
      coversCount: 3,
      strategy: 'rolling-model-v1',
      generatedAt: T3,
      model: 'm1',
    })
    expect(JSON.stringify(page)).not.toContain('内部摘要正文-canary-2')
    expect(JSON.stringify(page)).not.toContain('"budget"')
    expect(store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_6')).toEqual(summary.entry)
    expect(store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_4')).toEqual(toolResult.entry)

    // 覆盖范围非法 → 拒绝，不消耗 seq、不推进 lastEventSeq
    const seqBefore = store.getRun(ACTOR, 'run_1').lastEventSeq
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_bad_sum',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T4,
          kind: 'summary',
          attempt: 1,
          summaryId: 'sum_bad',
          fromSeq: 1,
          toSeq: 3,
          coversCount: 2,
          strategy: 'rolling-model-v1',
          generatedAt: T4,
          budget: 100,
          text: 'x',
        })
      )
    ).toBe('summary_coverage_invalid')
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_overlap',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T4,
          kind: 'summary',
          attempt: 1,
          summaryId: 'sum_overlap',
          fromSeq: 2,
          toSeq: 4,
          coversCount: 3,
          strategy: 'rolling-model-v1',
          generatedAt: T4,
          budget: 100,
          text: 'x',
        })
      )
    ).toBe('summary_coverage_invalid')
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toHaveLength(6)
  })

  it('rolls back the entry and seq when the message.completed event payload exceeds 96KiB', () => {
    seedConversationRun()
    const bigToolCalls = Array.from({ length: 6000 }, (_, index) => ({
      operationId: `op_${index}`,
      toolName: 'business.query',
      toolKind: 'business.query' as const,
      arguments: {},
    }))
    const before = store.getRun(ACTOR, 'run_1').lastEventSeq
    const draft: SessionEntryDraft = {
      id: 'entry_big',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T1,
      kind: 'assistant_message',
      text: '你好',
      toolCalls: bigToolCalls,
    }
    expect(codeOf(() => store.appendSessionEntry(ACTOR, draft))).toBe('event_payload_too_large')
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(before)
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toEqual([])
    // seq 未被占用：下一次合法写入仍得到 seq 1
    const ok = store.appendSessionEntry(ACTOR, { id: 'entry_ok', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: '第一条' })
    expect(ok.entry.seq).toBe(1)
  })

  it('rejects assistant text over 64KiB with SessionEntryError and writes nothing', () => {
    seedConversationRun()
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_big',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T1,
          kind: 'assistant_message',
          text: 'x'.repeat(70 * 1024),
          toolCalls: [],
        })
      )
    ).toBe('assistant_text_too_large')
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toEqual([])
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(1)
    expect(codeOf(() => store.appendSessionEntry(ACTOR, { id: 'entry_empty', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: '   ' }))).toBe(
      'invalid_entry'
    )
    expect(
      codeOf(() => store.appendSessionEntry(ACTOR, { id: 'entry_big2', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: 'x'.repeat(2001) }))
    ).toBe('user_input_too_large')
  })

  it('paginates entries with afterSeq/limit, computes nextAfterSeq and validates query bounds', () => {
    seedConversationRun()
    for (let i = 1; i <= 5; i += 1) {
      store.appendSessionEntry(ACTOR, { id: `entry_${i}`, conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: `m${i}` })
    }
    const first = store.listConversationEntriesForActor(ACTOR, 'conv_1', undefined, 2)
    expect(first.entries.map((entry) => entry.seq)).toEqual([1, 2])
    expect(first.nextAfterSeq).toBe(2)
    const second = store.listConversationEntriesForActor(ACTOR, 'conv_1', first.nextAfterSeq ?? 0, 2)
    expect(second.entries.map((entry) => entry.seq)).toEqual([3, 4])
    const third = store.listConversationEntriesForActor(ACTOR, 'conv_1', second.nextAfterSeq ?? 0, 2)
    expect(third.entries.map((entry) => entry.seq)).toEqual([5])
    expect(third.nextAfterSeq).toBeNull()
    const none = store.listConversationEntriesForActor(ACTOR, 'conv_1', 5, 10)
    expect(none.entries).toEqual([])
    expect(none.nextAfterSeq).toBeNull()
    for (const bad of [-1, 1.5, Number.NaN, '1' as never]) {
      expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', bad, 10))).toBe('invalid_after_seq')
      expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { afterSeq: bad }))).toBe('invalid_after_seq')
    }
    for (const bad of [0, -1, 1.5, 201, '5' as never]) {
      expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', 0, bad))).toBe('invalid_limit')
      expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { limit: bad }))).toBe('invalid_limit')
    }
  })

  it('derives conversation seq in the write transaction with COALESCE(MAX(seq),0)+1 per conversation', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_2', createdAt: T0 })
    store.appendSessionEntry(ACTOR, { id: 'e1', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: 'a' })
    store.appendSessionEntry(ACTOR, { id: 'e2', conversationId: 'conv_2', createdAt: T1, kind: 'user_input', text: 'b' })
    store.appendSessionEntry(ACTOR, { id: 'e3', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: 'c' })
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries.map((entry) => entry.seq)).toEqual([1, 2])
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_2').entries.map((entry) => entry.seq)).toEqual([1])
    // 会话条目 seq 与 run 事件 seq 是两套独立序号
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(1)
    // 其它 actor 不可在同一会话里追加
    expect(codeOf(() => store.appendSessionEntry(OTHER, { id: 'e4', conversationId: 'conv_2', createdAt: T1, kind: 'user_input', text: 'x' }))).toBe(
      'not_owned'
    )
  })

  it('checks conversation ownership before validating entries query bounds (anti-enumeration)', () => {
    seedConversationRun()
    expect(codeOf(() => store.listConversationEntriesForActor(OTHER, 'conv_1', -5, 0))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_missing', -5, 0))).toBe('not_found')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(OTHER, 'conv_1', { afterSeq: -1, limit: 999999 }))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_missing', { afterSeq: -1, limit: 0 }))).toBe('not_found')
    // 合法归属 + 畸形 query → 形态错误
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', -5, 0))).toBe('invalid_after_seq')
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', 0, 0))).toBe('invalid_limit')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { afterSeq: 0.5 }))).toBe('invalid_after_seq')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { limit: 1001 }))).toBe('invalid_limit')
  })
})

describe('runtime store: audit log, tool evidence and logging whitelist', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedOp(opId = 'op_1', withRisk = true): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: opId,
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      ...(withRisk ? { riskLevel: 'R2' as const } : {}),
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
  }

  it('captures redacted input/full output and bounded summary output through the shared redact exit', () => {
    seedOp()
    const audit = store.appendAudit(ACTOR, {
      id: 'aud_1',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T2,
      at: T2,
      actorName: '李四',
      outbound: true,
      ok: true,
      httpStatus: 200,
      inputHash: 'h-input',
      argsDigest: 'a'.repeat(64),
      elapsedMs: 23,
      waitMs: 4,
      capset: 'cap_1',
      capsetVersion: '1.2.0',
      providerCallId: 'call_1',
      logInput: true,
      rawInput: { deviceId: 'd1', password: 'AuditSecret#1', contact: '13800138000' },
      logOutput: 'summary',
      rawOutput: { ok: true, nested: { a: 1 }, Authorization: 'Bearer zzz' },
      details: { phase: 'dispatch', outbound: true, attempt: 1, waitMs: 4, keys: 'ok,nested' },
    })
    expect(audit.actorId).toBe(ACTOR)
    expect(audit.actorName).toBe('李四')
    expect(audit.tool).toBe('device.restart')
    expect(audit.toolKind).toBe('device.command')
    expect(audit.riskLevel).toBe('R2')
    expect(audit.outbound).toBe(true)
    expect(audit.ok).toBe(true)
    expect(audit.httpStatus).toBe(200)
    expect(audit.inputHash).toBe('h-input')
    expect(audit.elapsedMs).toBe(23)
    expect(audit.waitMs).toBe(4)
    expect(audit.capset).toBe('cap_1')
    expect(audit.capsetVersion).toBe('1.2.0')
    expect(audit.providerCallId).toBe('call_1')
    expect('argsDigest' in audit).toBe(false)
    expect(JSON.stringify(audit)).not.toContain('a'.repeat(64))
    expect(audit.input?.value).toEqual({ deviceId: 'd1', password: '***', contact: '138****8000' })
    expect(JSON.stringify(audit)).not.toContain('AuditSecret#1')
    expect(JSON.stringify(audit)).not.toContain('13800138000')
    expect(audit.output?.mode).toBe('summary')
    expect(audit.output?.value).toEqual({
      keys: ['ok', 'nested', 'Authorization'],
      bytes: Buffer.byteLength(JSON.stringify({ ok: true, nested: { a: 1 }, Authorization: 'Bearer zzz' })),
      keysTruncated: false,
    })
    expect(audit.details).toEqual({ phase: 'dispatch', outbound: true, attempt: 1, waitMs: 4, keys: 'ok,nested' })

    const full = store.appendAudit(ACTOR, {
      id: 'aud_2',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T3,
      at: T3,
      outbound: false,
      ok: false,
      reason: 'not_dispatched',
      inputHash: 'h-2',
      elapsedMs: 0,
      logOutput: true,
      rawOutput: { error: 'Bearer supersecrettoken', password: 'OutSecret#2' },
    })
    expect(full.output?.mode).toBe('full')
    expect(JSON.stringify(full)).not.toContain('supersecrettoken')
    expect(JSON.stringify(full)).not.toContain('OutSecret#2')
    expect(full.actorId).toBe(ACTOR)

    const listed = store.listAudits(ACTOR, 'run_1')
    expect(listed.map((item) => item.id)).toEqual(['aud_1', 'aud_2'])
    expect(store.getAudit(ACTOR, 'aud_1')).toEqual(audit)
    expect(codeOf(() => store.getAudit(OTHER, 'aud_1'))).toBe('not_owned')
    expect(codeOf(() => store.listAudits(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.getAudit(ACTOR, 'aud_missing'))).toBe('not_found')
  })

  it('rejects non-whitelisted or non-scalar audit details and requires actorId/outbound/operationId/inputVersion', () => {
    seedOp()
    const base = {
      id: 'aud_x',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T2,
      at: T2,
      ok: true,
      outbound: true,
      inputHash: 'h',
      elapsedMs: 1,
    }
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, details: { responseBody: { secret: 'x' } } }))).toBe('invalid_audit_details')
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, details: { phase: { nested: true } } }))).toBe('invalid_audit_details')
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, details: { phase: ['x', { nested: true }] } }))).toBe('invalid_audit_details')
    // 白名单键 + 超长字符串 → 截断到 512 字符并脱敏
    const trimmed = store.appendAudit(ACTOR, { ...base, id: 'aud_y', details: { route: `${'r'.repeat(600)} 13800138000` } })
    expect(String(trimmed.details?.route).length).toBeLessThanOrEqual(512)
    expect(String(trimmed.details?.route)).not.toContain('13800138000')
    // 版本不匹配拒绝
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, id: 'aud_v', inputVersion: 2 }))).toBe('invalid_input')
    // 未知工具审计风险级别缺键（绝不填 R0）
    store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_2', createdAt: T0 })
    store.createOperation(ACTOR, { id: 'op_nr', runId: 'run_2', toolName: 'custom', toolKind: 'business.command', argsRaw: {}, createdAt: T1 })
    const audit = store.appendAudit(ACTOR, { ...base, id: 'aud_nr', runId: 'run_2', operationId: 'op_nr', toolName: undefined, toolKind: undefined })
    expect('riskLevel' in audit).toBe(false)
    expect(audit.tool).toBe('custom')
    expect(audit.toolKind).toBe('business.command')
  })

  it('stores evidence summaries bounded to 8KiB, sanitizes charts, enforces ownership and audit references', () => {
    seedOp()
    const evidence = store.recordToolEvidence(ACTOR, {
      id: 'ev_1',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      kind: 'result',
      ok: true,
      outbound: true,
      summary: `${'S'.repeat(10000)} 13800138000`,
      chart: { kind: 'bar', title: '标题', x: ['a', 'b'], series: [{ name: 's', y: [1, 2] }] },
      elapsedMs: 12,
      createdAt: T2,
    })
    expect(evidence.truncated).toBe(true)
    expect(Buffer.byteLength(evidence.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
    expect(evidence.summary?.endsWith('…（截断）')).toBe(true)
    expect(evidence.summary).not.toContain('13800138000')
    expect(evidence.chart?.kind).toBe('bar')
    expect(store.getToolEvidence(ACTOR, 'ev_1')).toEqual(evidence)
    expect(codeOf(() => store.getToolEvidence(OTHER, 'ev_1'))).toBe('not_owned')
    expect(codeOf(() => store.getToolEvidence(ACTOR, 'ev_missing'))).toBe('not_found')
    expect(codeOf(() => store.listToolEvidence(OTHER, 'run_1'))).toBe('not_owned')

    const second = store.recordToolEvidence(ACTOR, {
      id: 'ev_2',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      kind: 'failure',
      ok: false,
      outbound: true,
      code: 'TIMEOUT',
      reason: '上游超时',
      summary: '短摘要',
      createdAt: T3,
    })
    expect(second.truncated).toBe(false)
    expect(second.code).toBe('TIMEOUT')
    expect(store.listToolEvidence(ACTOR, 'run_1', 'op_1').map((item) => item.id)).toEqual(['ev_1', 'ev_2'])
    expect(store.listToolEvidence(ACTOR, 'run_1', 'op_other')).toEqual([])

    // auditId 必须指向同操作审计
    store.appendAudit(ACTOR, {
      id: 'aud_ref',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T2,
      at: T2,
      outbound: true,
      ok: true,
      inputHash: 'h',
      elapsedMs: 1,
    })
    const linked = store.recordToolEvidence(ACTOR, {
      id: 'ev_3',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      kind: 'result',
      ok: true,
      outbound: true,
      auditId: 'aud_ref',
      createdAt: T3,
    })
    expect(linked.auditId).toBe('aud_ref')
    expect(
      codeOf(() =>
        store.recordToolEvidence(ACTOR, {
          id: 'ev_4',
          runId: 'run_1',
          operationId: 'op_1',
          inputVersion: 1,
          kind: 'result',
          ok: true,
          outbound: true,
          auditId: 'aud_missing',
          createdAt: T3,
        })
      )
    ).toBe('invalid_input')
    expect(
      codeOf(() =>
        store.recordToolEvidence(ACTOR, {
          id: 'ev_5',
          runId: 'run_1',
          operationId: 'op_1',
          inputVersion: 2,
          kind: 'result',
          ok: true,
          outbound: true,
          createdAt: T3,
        })
      )
    ).toBe('invalid_input')
  })

  it('emits only whitelisted log fields on rejected writes and never leaks args into logs', () => {
    const calls: { fields: Record<string, unknown>; message: string }[] = []
    const logger: RuntimeStoreLogger = {
      warn(fields, message) {
        calls.push({ fields: fields as unknown as Record<string, unknown>, message })
      },
    }
    const logged = openRuntimeStore(':memory:', { logger })
    try {
      logged.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      logged.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { password: 'LogCanary#1' },
        createdAt: T1,
      })
      claimOnRunning(logged, ACTOR, 'run_1', 'op_1', T1)
      expect(codeOf(() => claimOnRunning(logged, ACTOR, 'run_1', 'op_1', T2))).toBe('operation_not_dispatchable')
      expect(calls.length).toBe(1)
      const allowedKeys = new Set(['dimension', 'op', 'code', 'runId', 'operationId', 'waitId', 'decisionId', 'seq'])
      for (const key of Object.keys(calls[0]?.fields ?? {})) expect(allowedKeys.has(key)).toBe(true)
      expect(calls[0]?.fields).toMatchObject({
        dimension: 'runtime-store',
        op: 'claimOperation',
        code: 'operation_not_dispatchable',
        runId: 'run_1',
        operationId: 'op_1',
      })
      expect(JSON.stringify(calls)).not.toContain('LogCanary#1')
    } finally {
      logged.close()
    }
  })
})

describe('runtime store: event replay', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  it('returns strictly increasing +1 events, supports afterSeq/limit replay and validates bounds', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T2 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T3 })
    const all = store.readRunEvents(ACTOR, 'run_1')
    expect(all.events.map((event) => event.seq)).toEqual([1, 2, 3, 4])
    expect(all.lastEventSeq).toBe(4)
    expect(all.events.every((event) => event.runId === 'run_1' && event.v === 2)).toBe(true)
    const after = store.readRunEvents(ACTOR, 'run_1', { afterSeq: 2, limit: 1 })
    expect(after.events.map((event) => event.seq)).toEqual([3])
    expect(after.lastEventSeq).toBe(4)
    expect(store.readRunEvents(ACTOR, 'run_1', { afterSeq: 4 }).events).toEqual([])
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { afterSeq: -1 }))).toBe('invalid_after_seq')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { afterSeq: 0.5 }))).toBe('invalid_after_seq')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { limit: 0 }))).toBe('invalid_limit')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { limit: 1001 }))).toBe('invalid_limit')
    expect(codeOf(() => store.readRunEvents(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_missing'))).toBe('not_found')
  })

  it('checks run ownership before validating event replay bounds (anti-enumeration)', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    expect(codeOf(() => store.readRunEvents(OTHER, 'run_1', { afterSeq: -1, limit: 0 }))).toBe('not_owned')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_missing', { afterSeq: -1, limit: 100000 }))).toBe('not_found')
  })

  it('snapshot returns waits and operations ordered by createdAt then id with matching lastEventSeq', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, { id: 'op_b', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T2 })
    store.createOperation(ACTOR, { id: 'op_a', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T2 })
    store.createOperation(ACTOR, { id: 'op_c', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T1 })
    const snapshot = store.getRunSnapshot(ACTOR, 'run_1')
    expect(snapshot.operations.map((op) => op.id)).toEqual(['op_c', 'op_a', 'op_b'])
    expect(snapshot.lastEventSeq).toBe(store.getRun(ACTOR, 'run_1').lastEventSeq)
    expect(snapshot.lastEventSeq).toBe(4)
    expect(snapshot.waits).toEqual([])
  })

  it('wraps an existing connection via createRuntimeStore without touching schema when ensureSchema is false', () => {
    const db = new DatabaseSync(':memory:')
    const bare = createRuntimeStore(db, { ensureSchema: false })
    expect(() => bare.getRun(ACTOR, 'run_1')).toThrow()
    // ensureSchema 缺省 true 时同一连接可用
    db.close()
    const db2 = new DatabaseSync(':memory:')
    const wrapped = createRuntimeStore(db2)
    wrapped.createRun(ACTOR, { id: 'run_1', createdAt: T0 })
    expect(wrapped.getRun(ACTOR, 'run_1').id).toBe('run_1')
    wrapped.close()
    expect(() => wrapped.getRun(ACTOR, 'run_1')).toThrow()
  })
})

describe('runtime store: fix-2 short/numeric secret masking and tool_result status binding', () => {
  it('keeps ids, timestamps, statuses and non-secret fields intact for a one-character pin while still masking sensitive summaries and reasons', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: {
          device: 'd1',
          deviceId: 'd1',
          pin: '1',
          note: 'pin=1 please check step 1',
          issuedAt: '2026-01-01T00:00:01.000Z',
        },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const expectedArgs = {
        device: 'd1',
        deviceId: 'd1',
        pin: '***',
        note: 'pin=*** please check step ***',
        issuedAt: '2026-01-01T00:00:01.000Z',
      }
      expect(created.operation.id).toBe('op_1')
      expect(created.operation.runId).toBe('run_1')
      expect(created.operation.status).toBe('awaiting_input')
      expect(created.operation.toolKind).toBe('device.command')
      expect(created.operation.createdAt).toBe(T1)
      expect(created.operation.updatedAt).toBe(T1)
      expect(created.operation.argsSummary).toEqual(expectedArgs)
      expect(created.event.type).toBe('operation.updated')
      expect(created.event.at).toBe(T1)
      if (created.event.type === 'operation.updated') {
        const payloadOp = created.event.payload.operation
        expect(payloadOp.id).toBe('op_1')
        expect(payloadOp.runId).toBe('run_1')
        expect(payloadOp.createdAt).toBe(T1)
        expect(payloadOp.updatedAt).toBe(T1)
        expect(payloadOp.status).toBe('awaiting_input')
        expect(payloadOp.toolKind).toBe('device.command')
        expect(payloadOp.argsSummary).toEqual(expectedArgs)
        expect(JSON.stringify(created.event.payload)).not.toContain('"pin":"1"')
      }
      const storedOpEvent = s.readRunEvents(ACTOR, 'run_1').events.find((event) => event.type === 'operation.updated')
      expect(storedOpEvent?.at).toBe(T1)
      if (storedOpEvent?.type === 'operation.updated') {
        expect(storedOpEvent.payload.operation.id).toBe('op_1')
        expect(storedOpEvent.payload.operation.createdAt).toBe(T1)
        expect(storedOpEvent.payload.operation.argsSummary).toEqual(expectedArgs)
      }

      const opened = s.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['pin (1)'],
          fields: [
            { path: 'pin', secret: true, schema: { type: 'string', default: '1' } },
            { path: 'device', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      expect(opened.wait.id).toBe('wait_1')
      expect(opened.wait.runId).toBe('run_1')
      expect(opened.wait.operationId).toBe('op_1')
      expect(opened.wait.createdAt).toBe(T1)
      expect(opened.wait.expiresAt).toBe(EXPIRES)
      expect(opened.wait.status).toBe('open')
      if (opened.wait.kind === 'input') {
        expect(opened.wait.form.missing).toEqual(['pin (***)'])
        expect(opened.wait.form.fields[0]?.path).toBe('pin')
        expect(opened.wait.form.fields[0]?.schema.default).toBe('***')
      }
      expect(opened.events.map((event) => event.type)).toEqual(['wait.opened', 'operation.updated'])
      if (opened.events[0]?.type === 'wait.opened') {
        expect(opened.events[0].at).toBe(T1)
        expect(opened.events[0].payload.wait.id).toBe('wait_1')
        expect(opened.events[0].payload.wait.runId).toBe('run_1')
        expect(opened.events[0].payload.wait.operationId).toBe('op_1')
        expect(opened.events[0].payload.wait.expiresAt).toBe(EXPIRES)
      }
      if (opened.events[1]?.type === 'operation.updated') {
        expect(opened.events[1].payload.operation.id).toBe('op_1')
        expect(opened.events[1].payload.operation.waitId).toBe('wait_1')
      }

      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { pin: '1', device: 'd1', note: 'retry pin 1 now' },
        submittedAt: T2,
      })
      expect(submitted.submission.id).toBe('inp_1')
      expect(submitted.submission.waitId).toBe('wait_1')
      expect(submitted.submission.operationId).toBe('op_1')
      expect(submitted.submission.inputVersion).toBe(2)
      expect(submitted.submission.submittedAt).toBe(T2)
      expect(submitted.submission.operationStatus).toBe('ready')
      expect(submitted.wait.id).toBe('wait_1')
      expect(submitted.wait.status).toBe('submitted')
      expect(submitted.wait.resolvedAt).toBe(T2)
      expect(submitted.operation.id).toBe('op_1')
      expect(submitted.operation.status).toBe('ready')
      expect(submitted.operation.inputVersion).toBe(2)
      expect(submitted.operation.updatedAt).toBe(T2)
      expect(submitted.events.map((event) => event.type)).toEqual(['input.submitted', 'wait.closed', 'operation.updated'])
      if (submitted.events[0]?.type === 'input.submitted') {
        expect(submitted.events[0].at).toBe(T2)
        expect(submitted.events[0].payload.submission.id).toBe('inp_1')
        expect(submitted.events[0].payload.submission.submittedAt).toBe(T2)
        expect(submitted.events[0].payload.submission.inputVersion).toBe(2)
      }
      if (submitted.events[1]?.type === 'wait.closed') {
        expect(submitted.events[1].payload.wait.id).toBe('wait_1')
        expect(submitted.events[1].payload.wait.resolvedAt).toBe(T2)
        expect(submitted.events[1].payload.wait.status).toBe('submitted')
      }
      if (submitted.events[2]?.type === 'operation.updated') {
        expect(submitted.events[2].payload.operation.id).toBe('op_1')
        expect(submitted.events[2].payload.operation.status).toBe('ready')
        expect(submitted.events[2].payload.operation.updatedAt).toBe(T2)
      }
      const inputRow = db
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as { values_redacted: string; values_internal: string }
      expect(JSON.parse(inputRow.values_redacted)).toEqual({ pin: '***', device: 'd1', note: 'retry pin *** now' })
      expect(JSON.parse(inputRow.values_internal)).toEqual({ pin: '1', device: 'd1', note: 'retry pin 1 now' })

      // 审批等待：短 secret 下 summary/argsRedacted 仍按字段与边界掩码，id/时间戳完整。
      s.createOperation(ACTOR, {
        id: 'op_2',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { pin: '1', device: 'd1', note: 'pin=1' },
        secretFieldPaths: ['pin'],
        createdAt: T2,
      })
      const approval = s.openWait(ACTOR, {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_2',
        kind: 'approval',
        createdAt: T2,
        expiresAt: EXPIRES,
        summary: '重启设备 d1 需 PIN 1 于 2026-01-01T00:00:02.000Z 前确认',
        argsRedacted: { pin: '1', device: 'd1', note: 'pin=1' },
      })
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toBe('重启设备 d1 需 PIN *** 于 2026-01-01T00:00:02.000Z 前确认')
        expect(approval.wait.argsRedacted).toEqual({ pin: '***', device: 'd1', note: 'pin=***' })
      }
      expect(approval.wait.id).toBe('wait_2')
      expect(approval.wait.expiresAt).toBe(EXPIRES)
      expect(approval.wait.operationId).toBe('op_2')
      expect(approval.operation.id).toBe('op_2')
      expect(approval.events[0]?.at).toBe(T2)
      const decided = s.decideWait(ACTOR, 'run_1', 'wait_2', { decisionId: 'dec_1', action: 'approve', actorName: '审批人 1 号', decidedAt: T3 })
      expect(decided.decision.id).toBe('dec_1')
      expect(decided.decision.waitId).toBe('wait_2')
      expect(decided.decision.operationId).toBe('op_2')
      expect(decided.decision.decidedAt).toBe(T3)
      expect(decided.decision.actorName).toBe('审批人 *** 号')
      expect(decided.wait.id).toBe('wait_2')
      expect(decided.wait.status).toBe('approved')
      expect(decided.wait.resolvedAt).toBe(T3)
      expect(decided.operation.id).toBe('op_2')
      expect(decided.operation.status).toBe('ready')
      expect(decided.operation.updatedAt).toBe(T3)
      expect(decided.events.map((event) => event.type)).toEqual(['decision.recorded', 'wait.closed', 'operation.updated'])
      if (decided.events[0]?.type === 'decision.recorded') {
        expect(decided.events[0].at).toBe(T3)
        expect(decided.events[0].payload.decision.id).toBe('dec_1')
        expect(decided.events[0].payload.decision.decidedAt).toBe(T3)
      }
      if (decided.events[1]?.type === 'wait.closed') {
        expect(decided.events[1].payload.wait.id).toBe('wait_2')
        expect(decided.events[1].payload.wait.resolvedAt).toBe(T3)
      }
      if (decided.events[2]?.type === 'operation.updated') {
        expect(decided.events[2].payload.operation.id).toBe('op_2')
        expect(decided.events[2].payload.operation.updatedAt).toBe(T3)
      }
      const storedEvents = s.readRunEvents(ACTOR, 'run_1').events
      const replayedOp = storedEvents.filter((event) => event.type === 'operation.updated').at(-1)
      if (replayedOp?.type === 'operation.updated') {
        expect(replayedOp.payload.operation.id).toBe('op_2')
        expect(replayedOp.payload.operation.status).toBe('ready')
      }
    } finally {
      s.close()
    }
  })

  it('collects numeric, boolean and array secret leaves for free-text masking while keeping structured fields and internal values intact', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const rawArgs = {
        device: 'd1',
        profile: { pin: 1234, note: 'bad pin 1234 at 2026-01-01T00:00:01.000Z' },
        otp: [123456, 654321],
        flag: true,
        codes: [77, 88],
      }
      const created = s.createOperation(ACTOR, {
        id: 'op_f',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: rawArgs,
        secretFieldPaths: ['profile.pin', 'otp', 'flag', 'codes'],
        createdAt: T1,
      })
      const expectedArgs = {
        device: 'd1',
        profile: { pin: '***', note: 'bad pin *** at 2026-01-01T00:00:01.000Z' },
        otp: '***',
        flag: '***',
        codes: '***',
      }
      expect(created.operation.argsSummary).toEqual(expectedArgs)
      const createdJson = JSON.stringify(created)
      for (const canary of ['1234', '123456', '654321', '77', '88']) expect(createdJson).not.toContain(canary)
      if (created.event.type === 'operation.updated') {
        expect(created.event.payload.operation.id).toBe('op_f')
        expect(created.event.payload.operation.argsSummary).toEqual(expectedArgs)
      }
      // 内部列保留数值/布尔原类型，公开摘要为掩码。
      const opRow = db.prepare('SELECT execution_args, secret_fields FROM runtime_operations WHERE id = ?').get('op_f') as unknown as {
        execution_args: string
        secret_fields: string
      }
      expect(JSON.parse(opRow.execution_args)).toEqual(rawArgs)
      expect(JSON.parse(opRow.secret_fields)).toEqual(['profile.pin', 'otp', 'flag', 'codes'])
      expect(s.readOperationExecutionArgs(ACTOR, 'run_1', 'op_f')).toEqual(rawArgs)

      claimOnRunning(s, ACTOR, 'run_1', 'op_f', T1)
      const reason = 'bad pin 1234 otp 123456 flag true codes 77 88 at 2026-01-01T00:00:01.000Z'
      const settled = s.settleOperation(ACTOR, 'run_1', 'op_f', {
        at: T2,
        outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason, retryable: false },
      })
      const expectedReason = 'bad pin *** otp *** flag *** codes *** *** at 2026-01-01T00:00:01.000Z'
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('failed')
      if (outcome?.kind === 'failed') expect(outcome.reason).toBe(expectedReason)
      if (settled.event.type === 'operation.updated') {
        const payloadOutcome = settled.event.payload.operation.outcome
        expect(payloadOutcome?.kind).toBe('failed')
        if (payloadOutcome?.kind === 'failed') expect(payloadOutcome.reason).toBe(expectedReason)
        expect(settled.event.at).toBe(T2)
      }
      const outcomeRow = db.prepare('SELECT outcome_reason FROM runtime_operations WHERE id = ?').get('op_f') as unknown as { outcome_reason: string }
      expect(outcomeRow.outcome_reason).toBe(expectedReason)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1').events)).not.toMatch(/1234|123456|654321/)

      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_f',
        runId: 'run_1',
        operationId: 'op_f',
        inputVersion: 1,
        kind: 'failure',
        ok: false,
        outbound: true,
        code: 'TIMEOUT',
        reason: 'pin 1234 flag true reason',
        summary: 'device d1 pin 1234 otp 123456 at 2026-01-01T00:00:01.000Z',
        chart: { kind: 'bar', title: 'pin 1234', x: ['d1', '1234'], series: [{ name: 'flag true', y: [1, 2] }] },
        createdAt: T2,
      })
      expect(evidence.reason).toBe('pin *** flag *** reason')
      expect(evidence.summary).toBe('device d1 pin *** otp *** at 2026-01-01T00:00:01.000Z')
      expect(evidence.chart?.title).toBe('pin ***')
      expect(evidence.chart?.x).toEqual(['d1', '***'])
      expect(evidence.chart?.series[0]?.name).toBe('flag ***')
      expect(JSON.stringify(s.getToolEvidence(ACTOR, 'ev_f'))).toBe(JSON.stringify(evidence))
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_f') as unknown as {
        reason: string
        summary: string
        chart_json: string
      }
      expect(evidenceRow.reason).toBe('pin *** flag *** reason')
      expect(evidenceRow.summary).not.toMatch(/1234|123456/)
      expect(evidenceRow.chart_json).not.toMatch(/1234|123456/)

      const audit = s.appendAudit(ACTOR, {
        id: 'aud_f',
        runId: 'run_1',
        operationId: 'op_f',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        outbound: true,
        ok: true,
        httpStatus: 200,
        inputHash: 'h-fix2',
        elapsedMs: 1,
        reason: 'audit pin 1234',
        logInput: true,
        rawInput: {
          device: 'd1',
          profile: { pin: 1234 },
          otp: 123456,
          flag: true,
          note: 'pin 1234 otp 123456 flag true at 2026-01-01T00:00:01.000Z',
        },
        logOutput: true,
        rawOutput: { ok: true, pin: 1234, message: 'bad pin 1234' },
        details: { phase: 'dispatch', operationId: 'op_f' },
      })
      expect(audit.reason).toBe('audit pin ***')
      expect(audit.input?.value).toEqual({
        device: 'd1',
        profile: { pin: '***' },
        otp: '***',
        flag: '***',
        note: 'pin *** otp *** flag *** at 2026-01-01T00:00:01.000Z',
      })
      // 非敏感布尔/数字字段（ok:true）不得被布尔/数值 secret 字面量误伤。
      expect(audit.output?.value).toEqual({ ok: true, pin: '***', message: 'bad pin ***' })
      expect(audit.details).toEqual({ phase: 'dispatch', operationId: 'op_f' })
      expect(JSON.stringify(s.getAudit(ACTOR, 'aud_f'))).not.toMatch(/1234|123456/)
      const auditRow = db.prepare('SELECT reason, input_json, output_json FROM runtime_audit_log WHERE id = ?').get('aud_f') as unknown as {
        reason: string
        input_json: string
        output_json: string
      }
      expect(auditRow.reason).toBe('audit pin ***')
      expect(auditRow.input_json).not.toMatch(/1234|123456/)
      expect(auditRow.output_json).not.toMatch(/1234/)

      // 审批等待与输入提交：数值/布尔/嵌套数组 secret 在自由文本与结构化出口均掩码，时间戳与 d1 保留。
      const approvalOpArgs = { device: 'd1', profile: { pin: 4321 }, otp: [555555, 777777], flag: false, codes: [91, 92] }
      s.createOperation(ACTOR, {
        id: 'op_a',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: approvalOpArgs,
        secretFieldPaths: ['profile.pin', 'otp', 'flag', 'codes'],
        createdAt: T2,
      })
      const approval = s.openWait(ACTOR, {
        id: 'wait_a',
        runId: 'run_1',
        operationId: 'op_a',
        kind: 'approval',
        createdAt: T2,
        expiresAt: EXPIRES,
        summary: '请确认 d1 的 pin 4321 otp 555555 标志 false 时间 2026-01-01T00:00:01.000Z',
        argsRedacted: {
          device: 'd1',
          profile: { pin: 4321 },
          otp: [555555, 777777],
          flag: false,
          codes: [91, 92],
          note: 'pin 4321 otp 555555 flag false codes 91 92',
        },
      })
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toBe('请确认 d1 的 pin *** otp *** 标志 *** 时间 2026-01-01T00:00:01.000Z')
        expect(approval.wait.argsRedacted).toEqual({
          device: 'd1',
          profile: { pin: '***' },
          otp: '***',
          flag: '***',
          codes: '***',
          note: 'pin *** otp *** flag *** codes *** ***',
        })
      }
      expect(approval.wait.id).toBe('wait_a')
      expect(approval.wait.createdAt).toBe(T2)
      expect(approval.wait.expiresAt).toBe(EXPIRES)
      const waitRow = db.prepare('SELECT summary, args_redacted FROM runtime_waits WHERE id = ?').get('wait_a') as unknown as {
        summary: string
        args_redacted: string
      }
      expect(waitRow.summary).not.toMatch(/4321|555555/)
      expect(waitRow.args_redacted).not.toMatch(/4321|555555|777777/)
      expect(JSON.stringify(approval)).not.toMatch(/4321|555555|777777/)

      s.createOperation(ACTOR, {
        id: 'op_i',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: approvalOpArgs,
        secretFieldPaths: ['profile.pin', 'otp', 'flag', 'codes'],
        createdAt: T2,
      })
      const inputWait = s.openWait(ACTOR, {
        id: 'wait_i',
        runId: 'run_1',
        operationId: 'op_i',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: {
          missing: ['profile.pin (4321)'],
          fields: [
            { path: 'profile.pin', secret: true, schema: { type: 'number' } },
            { path: 'otp', schema: { type: 'array' } },
            { path: 'flag', schema: { type: 'boolean' } },
            { path: 'codes', schema: { type: 'array' } },
            { path: 'device', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      if (inputWait.wait.kind === 'input') {
        expect(inputWait.wait.form.missing).toEqual(['profile.pin (***)'])
        expect(inputWait.wait.form.fields[0]?.path).toBe('profile.pin')
      }
      const submittedValues = {
        profile: { pin: 2468 },
        otp: [666666],
        flag: false,
        codes: [93, 94],
        device: 'd1',
        note: 'retry pin 2468 otp 666666 flag false codes 93 94 at 2026-01-01T00:00:01.000Z',
      }
      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_i', {
        operationStatus: 'ready',
        submissionId: 'inp_i',
        idempotencyKey: 'op_i',
        inputVersion: 1,
        values: submittedValues,
        submittedAt: T3,
      })
      expect(submitted.submission.id).toBe('inp_i')
      expect(submitted.submission.operationId).toBe('op_i')
      expect(submitted.submission.operationStatus).toBe('ready')
      expect(submitted.submission.inputVersion).toBe(2)
      expect(submitted.submission.submittedAt).toBe(T3)
      expect(submitted.wait.status).toBe('submitted')
      expect(submitted.operation.status).toBe('ready')
      expect(submitted.operation.inputVersion).toBe(2)
      const valuesRow = db
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_i') as unknown as { values_redacted: string; values_internal: string }
      const expectedRedactedValues = {
        profile: { pin: '***' },
        otp: '***',
        flag: '***',
        codes: '***',
        device: 'd1',
        note: 'retry pin *** otp *** flag *** codes *** *** at 2026-01-01T00:00:01.000Z',
      }
      expect(JSON.parse(valuesRow.values_redacted)).toEqual(expectedRedactedValues)
      expect(JSON.parse(valuesRow.values_internal)).toEqual(submittedValues)
      expect(JSON.stringify(submitted.submission)).not.toMatch(/2468|666666|93|94/)
      const submittedEvent = submitted.events.find((event) => event.type === 'input.submitted')
      expect(submittedEvent?.at).toBe(T3)
      if (submittedEvent?.type === 'input.submitted') {
        expect(submittedEvent.payload.submission.id).toBe('inp_i')
        expect(submittedEvent.payload.submission.submittedAt).toBe(T3)
        expect(JSON.stringify(submittedEvent.payload)).not.toMatch(/2468|666666|93|94/)
      }
    } finally {
      s.close()
    }
  })

  it('rejects tool_result entries unless the bound operation is in the same determined terminal status', () => {
    const s = openRuntimeStore(':memory:')
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const appendToolResult = (id: string, operationId: string, status: string) =>
        s.appendSessionEntry(ACTOR, {
          id,
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId,
          status: status as never,
          text: 'tool result text',
        })
      const codeOfToolResult = (id: string, operationId: string, status: string) => codeOf(() => appendToolResult(id, operationId, status))

      // unknown：任何已确定终态 draft 均拒绝，且不写条目、不产生 entry.appended。
      s.createOperation(ACTOR, { id: 'op_unknown', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R3', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_unknown', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_unknown', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
      expect(codeOfToolResult('tr_u1', 'op_unknown', 'succeeded')).toBe('invalid_input')
      expect(codeOfToolResult('tr_u2', 'op_unknown', 'failed')).toBe('invalid_input')
      expect(codeOfToolResult('tr_u3', 'op_unknown', 'cancelled')).toBe('invalid_input')
      expect(s.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toEqual([])
      expect(s.readRunEvents(ACTOR, 'run_1').events.some((event) => event.type === 'entry.appended')).toBe(false)

      // ready / dispatching / awaiting_input / awaiting_approval 均不是已确定终态。
      s.createOperation(ACTOR, { id: 'op_ready', runId: 'run_1', toolName: 't', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
      expect(codeOfToolResult('tr_ready', 'op_ready', 'succeeded')).toBe('invalid_input')
      s.createOperation(ACTOR, { id: 'op_disp', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R2', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_disp', T1)
      expect(codeOfToolResult('tr_disp', 'op_disp', 'succeeded')).toBe('invalid_input')
      s.createOperation(ACTOR, {
        id: 'op_aw_input',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T1,
      })
      expect(codeOfToolResult('tr_aw_input', 'op_aw_input', 'succeeded')).toBe('invalid_input')
      s.createOperation(ACTOR, {
        id: 'op_aw_approval',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      expect(codeOfToolResult('tr_aw_approval', 'op_aw_approval', 'succeeded')).toBe('invalid_input')

      // succeeded：状态不匹配拒绝，匹配允许。
      s.createOperation(ACTOR, { id: 'op_succ', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R1', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_succ', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_succ', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
      expect(codeOfToolResult('tr_succ_bad', 'op_succ', 'failed')).toBe('invalid_input')
      const succEntry = appendToolResult('tr_succ_ok', 'op_succ', 'succeeded')
      expect(succEntry.entry.kind).toBe('tool_result')
      if (succEntry.entry.kind === 'tool_result') expect(succEntry.entry.status).toBe('succeeded')

      // failed：状态不匹配拒绝，匹配允许。
      s.createOperation(ACTOR, { id: 'op_fail', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R1', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_fail', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_fail', {
        at: T2,
        outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
      })
      expect(codeOfToolResult('tr_fail_bad', 'op_fail', 'succeeded')).toBe('invalid_input')
      const failEntry = appendToolResult('tr_fail_ok', 'op_fail', 'failed')
      if (failEntry.entry.kind === 'tool_result') expect(failEntry.entry.status).toBe('failed')

      // rejected：等待审批拒绝后只允许 rejected 条目。
      s.createOperation(ACTOR, {
        id: 'op_rej',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      s.openWait(ACTOR, {
        id: 'wait_rej',
        runId: 'run_1',
        operationId: 'op_rej',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: 's',
        argsRedacted: {},
      })
      s.decideWait(ACTOR, 'run_1', 'wait_rej', { decisionId: 'dec_rej', action: 'reject', decidedAt: T2 })
      expect(s.getOperation(ACTOR, 'run_1', 'op_rej').status).toBe('rejected')
      expect(codeOfToolResult('tr_rej_bad', 'op_rej', 'expired')).toBe('invalid_input')
      const rejEntry = appendToolResult('tr_rej_ok', 'op_rej', 'rejected')
      if (rejEntry.entry.kind === 'tool_result') expect(rejEntry.entry.status).toBe('rejected')

      // expired / cancelled：等待关闭后只允许同状态条目。
      s.createOperation(ACTOR, {
        id: 'op_exp',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      s.openWait(ACTOR, {
        id: 'wait_exp',
        runId: 'run_1',
        operationId: 'op_exp',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: 's',
        argsRedacted: {},
      })
      s.closeWait(ACTOR, 'run_1', 'wait_exp', { status: 'expired', at: EXPIRES })
      expect(codeOfToolResult('tr_exp_bad', 'op_exp', 'cancelled')).toBe('invalid_input')
      const expEntry = appendToolResult('tr_exp_ok', 'op_exp', 'expired')
      if (expEntry.entry.kind === 'tool_result') expect(expEntry.entry.status).toBe('expired')
      s.createOperation(ACTOR, {
        id: 'op_cancel',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      s.openWait(ACTOR, {
        id: 'wait_cancel',
        runId: 'run_1',
        operationId: 'op_cancel',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: 's',
        argsRedacted: {},
      })
      s.closeWait(ACTOR, 'run_1', 'wait_cancel', { status: 'cancelled', at: T2 })
      expect(codeOfToolResult('tr_cancel_bad', 'op_cancel', 'expired')).toBe('invalid_input')
      const cancelEntry = appendToolResult('tr_cancel_ok', 'op_cancel', 'cancelled')
      if (cancelEntry.entry.kind === 'tool_result') expect(cancelEntry.entry.status).toBe('cancelled')

      // 只落库了 5 条匹配终态的条目；所有被拒尝试均未写入。
      const ids = s.listConversationEntriesForActor(ACTOR, 'conv_1').entries.map((entry) => entry.id)
      expect(ids).toEqual(['tr_succ_ok', 'tr_fail_ok', 'tr_rej_ok', 'tr_exp_ok', 'tr_cancel_ok'])
    } finally {
      s.close()
    }
  })
})

describe('runtime store: fix-4 literal masking coverage and form masking order', () => {
  it('masks secret literals in every generic argument, wait, audit, evidence and session payload while preserving structural keys', () => {
    const logs: string[] = []
    const logger: RuntimeStoreLogger = { warn: (fields, message) => logs.push(JSON.stringify({ fields, message })) }
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db, { logger })
    try {
      const SECRET = 'S3cr3t-Token-7f3a9'
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const argsRaw = {
        token: SECRET,
        path: `/api/v1/${SECRET}/refresh`,
        device: `sensor ${SECRET}`,
        status: SECRET,
        action: SECRET,
        mode: SECRET,
        code: SECRET,
        kind: 'provider_error',
        note: `note ${SECRET}`,
      }
      const created = s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw,
        secretFieldPaths: ['token'],
        createdAt: T1,
      })
      const argsSummary = created.operation.argsSummary ?? {}
      expect(Object.keys(argsSummary)).toEqual(['token', 'path', 'device', 'status', 'action', 'mode', 'code', 'kind', 'note'])
      expect(argsSummary).toEqual({
        token: '***',
        path: '/api/v1/***/refresh',
        device: 'sensor ***',
        status: '***',
        action: '***',
        mode: '***',
        code: '***',
        kind: 'provider_error',
        note: 'note ***',
      })
      expect(JSON.stringify(created)).not.toContain(SECRET)
      expect(JSON.stringify(created.event.payload)).not.toContain(SECRET)
      if (created.event.type === 'operation.updated') {
        expect(created.event.payload.operation.id).toBe('op_1')
        expect(created.event.payload.operation.status).toBe('ready')
        expect(created.event.payload.operation.toolKind).toBe('device.command')
        expect(created.event.payload.operation.argsSummary).toEqual(argsSummary)
      }
      expect(JSON.stringify(s.getOperation(ACTOR, 'run_1', 'op_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listOperations(ACTOR, 'run_1'))).not.toContain(SECRET)
      const operationRow = db.prepare('SELECT args_summary FROM runtime_operations WHERE id = ?').get('op_1') as unknown as {
        args_summary: string
      }
      expect(operationRow.args_summary).not.toContain(SECRET)

      // 审批等待：summary 与 argsRedacted 的自由文本全部掩码，等待结构字段保持原值
      s.createOperation(ACTOR, {
        id: 'op_2',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R3',
        status: 'awaiting_approval',
        argsRaw,
        secretFieldPaths: ['token'],
        createdAt: T1,
      })
      const approval = s.openWait(ACTOR, {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_2',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: `confirm ${SECRET}`,
        argsRedacted: {
          path: `/dialog/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          note: `note ${SECRET}`,
          kind: 'provider_error',
        },
        card: 'transition',
      })
      expect(JSON.stringify(approval)).not.toContain(SECRET)
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toBe('confirm ***')
        expect(approval.wait.card).toBe('transition')
        expect(approval.wait.argsRedacted).toEqual({
          path: '/dialog/***',
          device: 'sensor ***',
          status: '***',
          note: 'note ***',
          kind: 'provider_error',
        })
      }
      const waitRow = db.prepare('SELECT summary, args_redacted FROM runtime_waits WHERE id = ?').get('wait_2') as unknown as {
        summary: string
        args_redacted: string
      }
      expect(JSON.stringify(waitRow)).not.toContain(SECRET)

      // 输入提交：values_redacted 的通用字段全部掩码，结构化状态/操作快照不受短/长 secret 影响
      s.createOperation(ACTOR, {
        id: 'op_3',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { token: SECRET },
        secretFieldPaths: ['token'],
        createdAt: T1,
      })
      s.openWait(ACTOR, {
        id: 'wait_3',
        runId: 'run_1',
        operationId: 'op_3',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['token'],
          fields: [
            { path: 'token', label: 'token', secret: true, schema: { type: 'string' } },
            { path: 'path', schema: { type: 'string' } },
            { path: 'device', schema: { type: 'string' } },
            { path: 'status', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
            { path: 'kind', schema: { type: 'string' } },
          ],
        },
      })
      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_3', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_3',
        inputVersion: 1,
        values: {
          token: SECRET,
          path: `/val/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          note: `note ${SECRET}`,
          kind: 'provider_error',
        },
        submittedAt: T2,
      })
      expect(JSON.stringify(submitted)).not.toContain(SECRET)
      if (submitted.wait.kind === 'input') expect(submitted.wait.status).toBe('submitted')
      expect(submitted.submission.operationStatus).toBe('ready')
      expect(submitted.operation.status).toBe('ready')
      const inputRow = db
        .prepare('SELECT values_redacted FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_3') as unknown as { values_redacted: string }
      expect(inputRow.values_redacted).not.toContain(SECRET)
      expect(JSON.parse(inputRow.values_redacted)).toEqual({
        token: '***',
        path: '/val/***',
        device: 'sensor ***',
        status: '***',
        note: 'note ***',
        kind: 'provider_error',
      })

      // 审计：reason/actorName/decidedBy/input/output/details 的通用值全部掩码，白名单键名与结构字段保持
      const audit = s.appendAudit(ACTOR, {
        id: 'aud_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        actorName: `operator ${SECRET}`,
        decidedBy: `approver ${SECRET}`,
        outbound: true,
        ok: true,
        httpStatus: 200,
        reason: `reason ${SECRET}`,
        inputHash: 'h',
        elapsedMs: 1,
        logInput: true,
        rawInput: {
          path: `/callbacks/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          note: `note ${SECRET}`,
          kind: 'provider_error',
        },
        logOutput: true,
        rawOutput: {
          message: `echo ${SECRET}`,
          path: `/out/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          kind: 'provider_error',
        },
        details: { phase: `phase ${SECRET}`, keys: `keys ${SECRET}`, capset: `cap ${SECRET}` },
      })
      expect(JSON.stringify(audit)).not.toContain(SECRET)
      expect(audit.reason).toBe('reason ***')
      expect(audit.actorName).toBe('operator ***')
      expect(audit.decidedBy).toBe('approver ***')
      expect(audit.ok).toBe(true)
      expect(audit.httpStatus).toBe(200)
      expect(audit.input).toEqual({
        value: {
          path: '/callbacks/***',
          device: 'sensor ***',
          status: '***',
          note: 'note ***',
          kind: 'provider_error',
        },
        truncated: false,
      })
      expect(audit.output).toEqual({
        mode: 'full',
        value: {
          message: 'echo ***',
          path: '/out/***',
          device: 'sensor ***',
          status: '***',
          kind: 'provider_error',
        },
        truncated: false,
      })
      expect(audit.details).toEqual({ phase: 'phase ***', keys: 'keys ***', capset: 'cap ***' })
      expect(JSON.stringify(s.getAudit(ACTOR, 'aud_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listAudits(ACTOR, 'run_1'))).not.toContain(SECRET)
      const auditRow = db
        .prepare('SELECT reason, actor_name, decided_by, input_json, output_json, details_json FROM runtime_audit_log WHERE id = ?')
        .get('aud_1') as unknown as Record<string, unknown>
      expect(JSON.stringify(auditRow)).not.toContain(SECRET)

      // 证据：summary 自由文本全部掩码，reason 与图表展示字段掩码，chart.kind 保持原值
      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: `evidence reason ${SECRET}`,
        summary: `evidence summary ${SECRET}`,
        chart: {
          kind: 'bar',
          title: `chart ${SECRET}`,
          x: [`x ${SECRET}`, 'plain'],
          series: [{ name: `series ${SECRET}`, y: [1, 2] }],
        },
        elapsedMs: 1,
        createdAt: T3,
      })
      expect(JSON.stringify(evidence)).not.toContain(SECRET)
      expect(evidence.reason).toBe('evidence reason ***')
      expect(evidence.summary).toBe('evidence summary ***')
      expect(evidence.chart).toEqual({
        kind: 'bar',
        title: 'chart ***',
        x: ['x ***', 'plain'],
        series: [{ name: 'series ***', y: [1, 2] }],
      })
      expect(JSON.stringify(s.getToolEvidence(ACTOR, 'ev_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listToolEvidence(ACTOR, 'run_1'))).not.toContain(SECRET)
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_1') as unknown as Record<
        string,
        unknown
      >
      expect(JSON.stringify(evidenceRow)).not.toContain(SECRET)

      // 助手消息：arguments 中的通用字段全部掩码，operationId/toolCallId/toolName/toolKind 配对字段保持原值
      const message = s.appendSessionEntry(
        ACTOR,
        {
          id: 'msg_1',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T3,
          kind: 'assistant_message',
          attempt: 1,
          text: `assistant ${SECRET}`,
          toolCalls: [
            {
              operationId: 'op_1',
              toolCallId: 'call_1',
              toolName: 'device.restart',
              toolKind: 'device.command',
              arguments: {
                path: `/asst/${SECRET}`,
                device: `sensor ${SECRET}`,
                status: SECRET,
                note: `note ${SECRET}`,
                kind: 'provider_error',
              },
            },
          ],
        },
        { redaction: { secretValues: [SECRET] } }
      )
      expect(JSON.stringify(message)).not.toContain(SECRET)
      expect(message.events.map((event) => event.type)).toEqual(['message.completed', 'entry.appended'])
      if (message.entry.kind === 'assistant_message') {
        const call = message.entry.toolCalls[0]
        expect(call?.operationId).toBe('op_1')
        expect(call?.toolCallId).toBe('call_1')
        expect(call?.toolName).toBe('device.restart')
        expect(call?.toolKind).toBe('device.command')
        expect(call?.arguments).toEqual({
          path: '/asst/***',
          device: 'sensor ***',
          status: '***',
          note: 'note ***',
          kind: 'provider_error',
        })
      }
      expect(JSON.stringify(s.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'msg_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listConversationEntriesForActor(ACTOR, 'conv_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.getRunSnapshot(ACTOR, 'run_1'))).not.toContain(SECRET)

      // 被拒绝的写入只触发白名单日志，日志中同样不含 secret
      expect(
        codeOf(() =>
          s.recordToolEvidence(ACTOR, {
            id: 'ev_bad',
            runId: 'run_1',
            operationId: 'op_1',
            inputVersion: 99,
            kind: 'result',
            ok: true,
            outbound: true,
            reason: SECRET,
            summary: `summary ${SECRET}`,
            createdAt: T3,
          })
        )
      ).toBe('invalid_input')
      expect(logs.length).toBeGreaterThan(0)
      expect(logs.join('\n')).not.toContain(SECRET)
    } finally {
      s.close()
    }
  })

  it('redacts long secrets before clipping wait form title and description so no prefix leaks at the clip boundary', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      const SECRET = 'S3cr3t-Token-4d9e1'
      const PREFIX = 'S3cr3t-'
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { pin: SECRET },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      // description 中 secret 从第 116 个字符开始，跨过 120 字符裁剪边界；旧实现先裁剪会泄漏 secret 前缀 'S3cr3'。
      const description = `${'D'.repeat(115)}${SECRET} tail`
      const opened = s.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['pin'],
          fields: [
            {
              path: 'pin',
              label: `label ${SECRET}`,
              secret: true,
              schema: { type: 'string', title: `${SECRET} title`, description },
            },
          ],
        },
      })
      const viewJson = JSON.stringify(opened)
      expect(viewJson).not.toContain(SECRET)
      expect(viewJson).not.toContain(PREFIX)
      expect(viewJson).not.toContain('S3cr3')
      if (opened.wait.kind === 'input') {
        const field = opened.wait.form.fields[0]
        expect(field?.path).toBe('pin')
        expect(field?.label).toBe('label ***')
        expect(field?.schema.type).toBe('string')
        expect(field?.schema.title).toBe('*** titl')
        expect(field?.schema.description).toBe(`${'D'.repeat(115)}*** t`)
        expect(String(field?.schema.description).length).toBe(120)
      }
      const formRow = db.prepare('SELECT form_json FROM runtime_waits WHERE id = ?').get('wait_1') as unknown as { form_json: string }
      expect(formRow.form_json).not.toContain(SECRET)
      expect(formRow.form_json).not.toContain(PREFIX)
      expect(JSON.stringify(s.getWait(ACTOR, 'run_1', 'wait_1'))).not.toContain(PREFIX)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(PREFIX)
      expect(JSON.stringify(s.getRunSnapshot(ACTOR, 'run_1'))).not.toContain(PREFIX)
    } finally {
      s.close()
    }
  })

  it('bounds the whole audit capture JSON column for quote-heavy truncated values', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { pin: '1' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const quoteHeavy = '"\\\\'.repeat(3000)
      const audit = s.appendAudit(ACTOR, {
        id: 'aud_q',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        outbound: true,
        ok: true,
        inputHash: 'h',
        elapsedMs: 1,
        logInput: true,
        rawInput: { pin: '1', q: quoteHeavy },
        logOutput: true,
        rawOutput: { pin: '1', q: quoteHeavy },
      })
      expect(audit.input?.truncated).toBe(true)
      expect(Buffer.byteLength(String(audit.input?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(String(audit.input?.value)).not.toContain('"pin":"1"')
      expect(JSON.stringify(audit)).not.toContain('"pin":"1"')
      expect(JSON.stringify(s.getAudit(ACTOR, 'aud_q'))).not.toContain('"pin":"1"')
      const row = db.prepare('SELECT input_json, output_json FROM runtime_audit_log WHERE id = ?').get('aud_q') as unknown as {
        input_json: string
        output_json: string
      }
      for (const column of [row.input_json, row.output_json]) {
        expect(Buffer.byteLength(column, 'utf8')).toBeLessThanOrEqual(8 * 1024)
        const parsed = JSON.parse(column) as { value: string; truncated: boolean }
        expect(parsed.truncated).toBe(true)
        expect(typeof parsed.value).toBe('string')
        expect(parsed.value.endsWith('…（截断）')).toBe(true)
        expect(parsed.value).not.toContain('"pin":"1"')
      }
    } finally {
      s.close()
    }
  })
})
