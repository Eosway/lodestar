import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { LegacySchemaError, SqliteRunStore } from '../src/store/index.js'

const tempDirs: string[] = []

async function tempDb(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-rebuild-'))
  tempDirs.push(dir)
  return join(dir, 'runs.db')
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    try {
      await rm(dir, { recursive: true, force: true })
    } catch {
      // Windows 上刚关掉的库偶尔还占着句柄；删不到不影响断言。
    }
  }
})

interface WarnCall {
  readonly fields: Record<string, unknown>
  readonly message: string
}

function captureLogger(): { readonly calls: WarnCall[]; readonly warn: (fields: Record<string, unknown>, message: string) => void } {
  const calls: WarnCall[] = []
  return { calls, warn: (fields, message) => calls.push({ fields, message }) }
}

/**
 * 造一个 items 之前的库：六张旧表各有一行。
 *
 * 列只建到「删得动」的程度——重建走的是 `DROP TABLE`，不读列；
 * 但行必须真的在，否则「旧数据被清空」这条断言证明不了任何事。
 */
function seedLegacyDatabase(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, title TEXT, created_at TEXT NOT NULL, archived_at TEXT);
      CREATE TABLE conversation_messages (conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, run_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, seq));
      CREATE TABLE runs (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, status TEXT NOT NULL, input TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE run_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (run_id, seq));
      CREATE TABLE tool_invocations (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool TEXT NOT NULL, args_hash TEXT NOT NULL, ok INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE confirmations (confirmation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_index INTEGER NOT NULL, tool TEXT NOT NULL, args_hash TEXT NOT NULL, actor_id TEXT NOT NULL, risk_level TEXT NOT NULL, requested_at TEXT NOT NULL, expires_at TEXT NOT NULL);

      INSERT INTO conversations (id, actor_id, title, created_at) VALUES ('c-old', 'u1', '旧会话', '2026-01-01T00:00:00.000Z');
      INSERT INTO conversation_messages (conversation_id, seq, role, content, run_id, created_at) VALUES ('c-old', 1, 'user', '旧消息', 'r-old', '2026-01-01T00:00:00.000Z');
      INSERT INTO runs (id, owner_id, status, input, created_at) VALUES ('r-old', 'u1', 'Completed', '旧输入', '2026-01-01T00:00:00.000Z');
      INSERT INTO confirmations (confirmation_id, run_id, step_index, tool, args_hash, actor_id, risk_level, requested_at, expires_at)
        VALUES ('cf-old', 'r-old', 1, 'alarm.close', 'h', 'u1', 'write', '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z');
    `)
  } finally {
    db.close()
  }
}

function tableNames(path: string): Set<string> {
  const db = new DatabaseSync(path)
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{ name: string }>
    return new Set(rows.map((row) => row.name))
  } finally {
    db.close()
  }
}

function itemCount(path: string): number {
  return rowCount(path, 'items')
}

function rowCount(path: string, table: string): number {
  const db = new DatabaseSync(path)
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as unknown as { n: number }
    return Number(row.n)
  } finally {
    db.close()
  }
}

describe('旧库自动重建（D9）', () => {
  it('warns once with the db path and the dropped tables, then rebuilds an empty database', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)
    expect(tableNames(path).has('conversation_messages')).toBe(true)

    const logger = captureLogger()
    const store = new SqliteRunStore(path, { logger, allowRebuild: true })
    store.close()

    expect(logger.calls).toHaveLength(1)
    expect(logger.calls[0]?.fields.dbPath).toBe(path)
    expect(logger.calls[0]?.fields.droppedTables).toEqual(['conversation_messages', 'confirmations', 'run_events', 'tool_invocations', 'runs', 'conversations'])

    const tables = tableNames(path)
    // 收缩步（S11b）之后 `conversation_messages` / `confirmations` 的 DDL 也没了：
    // 重建完它们既不重建也不存在，旧数据连「空表」都留不下。
    expect(tables.has('items')).toBe(true)
    expect(itemCount(path)).toBe(0)
    expect(tables.has('conversation_messages')).toBe(false)
    expect(tables.has('confirmations')).toBe(false)
    expect(rowCount(path, 'runs')).toBe(0)
    expect(rowCount(path, 'conversations')).toBe(0)
  })

  it('drops the old rows too, so a rebuilt store reads no stale conversation', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)

    const store = new SqliteRunStore(path, { logger: captureLogger(), allowRebuild: true })
    try {
      expect(await store.getConversation('c-old')).toBeUndefined()
      expect(await store.get('r-old')).toBeUndefined()
      expect(await store.items('c-old')).toEqual([])
    } finally {
      store.close()
    }
  })

  it('is idempotent: the second open of the rebuilt database warns nothing and keeps what was written in between', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)
    new SqliteRunStore(path, { logger: captureLogger(), allowRebuild: true }).close()

    // 重建后写一条，再开一次：第二次若又判成旧库，这条会被清掉——那才是真回归。
    const first = new SqliteRunStore(path, { logger: captureLogger(), allowRebuild: true })
    await first.appendItem({
      id: 'msg_1',
      conversation_id: 'c1',
      run_id: null,
      seq: 1,
      type: 'message',
      role: 'user',
      call_id: null,
      payload: { content: '重建之后的一句' },
      created_at: 1_700_000_000_000,
      completed_at: null,
      approval_status: null,
      approval_expires_at: null,
      approval_decided_at: null,
      approval_decided_by: null,
    })
    first.close()

    const again = captureLogger()
    const second = new SqliteRunStore(path, { logger: again, allowRebuild: true })
    try {
      expect(again.calls).toEqual([])
      expect((await second.items('c1')).map((item) => item.id)).toEqual(['msg_1'])
    } finally {
      second.close()
    }
  })

  it.each([
    [
      '只有 confirmations 表',
      `CREATE TABLE confirmations (confirmation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL); INSERT INTO confirmations VALUES ('cf-1','r-1')`,
    ],
    [
      '只有缺 actor_id 的 runs 表',
      `CREATE TABLE runs (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL); INSERT INTO runs VALUES ('r-1','u1','Completed','t')`,
    ],
  ])('catches a legacy database by any one old feature: %s', async (_label, ddl) => {
    const path = await tempDb()
    const raw = new DatabaseSync(path)
    raw.exec(ddl)
    raw.close()

    const logger = captureLogger()
    const store = new SqliteRunStore(path, { logger, allowRebuild: true })
    store.close()

    // 判定条件不是「只有 conversation_messages」：任一旧特征都要触发整库重建，否则半个旧库会被当成新库用。
    expect(logger.calls).toHaveLength(1)
    expect(tableNames(path).has('items')).toBe(true)
    expect(tableNames(path).has('confirmations')).toBe(false)
  })

  it('a brand-new database rebuilds nothing and warns nothing', async () => {
    const path = await tempDb()
    const logger = captureLogger()
    const store = new SqliteRunStore(path, { logger, allowRebuild: true })
    store.close()

    expect(logger.calls).toEqual([])
    expect(tableNames(path).has('items')).toBe(true)
  })

  it('allowRebuild: false refuses an old database, deletes nothing, and still releases the lock', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)
    const logger = captureLogger()

    const failure = (() => {
      try {
        new SqliteRunStore(path, { allowRebuild: false, logger })
        return undefined
      } catch (error) {
        return error
      }
    })()

    expect(failure).toBeInstanceOf(LegacySchemaError)
    // 消息里必须有绝对路径与「怎么办」：运维拿到的是这一句，不是一段栈。
    expect((failure as LegacySchemaError).message).toContain(resolve(path))
    expect((failure as LegacySchemaError).message).toContain('本版本不做迁移')
    expect((failure as LegacySchemaError).code).toBe('LEGACY_SCHEMA')
    // 拒绝重建时一句 warn 都不该打：先喊「即将重建」再抛错只会误导。
    expect(logger.calls).toEqual([])

    // 一行都没删：旧表与旧数据原样在，也没有偷偷建出 items。
    const tables = tableNames(path)
    expect(tables.has('conversation_messages')).toBe(true)
    expect(tables.has('items')).toBe(false)
    expect(rowCount(path, 'conversation_messages')).toBe(1)
    expect(rowCount(path, 'conversations')).toBe(1)

    // 锁已被构造函数的失败分支还回去：下一次允许重建的打开能成功。
    const store = new SqliteRunStore(path, { logger: captureLogger(), allowRebuild: true })
    try {
      expect(await store.items('c-old')).toEqual([])
    } finally {
      store.close()
    }
  })

  it('allowRebuild: false is fine on a current database: nothing to rebuild means nothing to refuse', async () => {
    const path = await tempDb()
    const store = new SqliteRunStore(path, { allowRebuild: false, logger: captureLogger() })
    try {
      expect(await store.items('c1')).toEqual([])
      expect(
        await store.appendItem({
          id: 'msg_1',
          conversation_id: 'c1',
          run_id: null,
          seq: 1,
          type: 'message',
          role: 'user',
          call_id: null,
          payload: { content: '新库照常写' },
          created_at: 1_700_000_000_000,
          completed_at: null,
          approval_status: null,
          approval_expires_at: null,
          approval_decided_at: null,
          approval_decided_by: null,
        })
      ).toBe(true)
      expect((await store.items('c1')).map((item) => item.id)).toEqual(['msg_1'])
    } finally {
      store.close()
    }
  })
})
