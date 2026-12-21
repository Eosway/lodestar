// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createRuntimeStore as createRealRuntimeStore, openRuntimeStore as openRealRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { createLegacySchema } from '../../support/integration/legacy-db.js'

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
