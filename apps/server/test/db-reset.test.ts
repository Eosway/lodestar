import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { readSettings } from '../src/assembly/settings.js'
import { EnvError, type EnvSource } from '../src/env/index.js'
import { LegacySchemaError, legacySchemaLines } from '../src/store/sqlite/rebuild.js'
import { SqliteRunStore } from '../src/store/index.js'

/**
 * B-42：旧库默认**拒绝启动**，只有 `LODESTAR_DB_RESET=1` 才删表重建。
 *
 * 这一组用例守的是「升级用户的数据不会被静默清空」：`0.3.0` 不迁移（decision 06 §D9），
 * 而 `latest` 上还是 `0.2.0`，所以默认路径上遇到旧库必须是硬失败，不是一次方便的删库。
 */

const tempDirs: string[] = []

async function tempDb(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-db-reset-'))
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

/** 造一个 0.3.0 之前的库：旧消息表、旧确认表、缺 `actor_id` 的 `runs` 各一份。 */
function seedLegacyDatabase(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, title TEXT, created_at TEXT NOT NULL, archived_at TEXT);
      CREATE TABLE conversation_messages (conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, run_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, seq));
      CREATE TABLE runs (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, status TEXT NOT NULL, input TEXT NOT NULL, created_at TEXT NOT NULL);

      INSERT INTO conversations (id, actor_id, title, created_at) VALUES ('c-old', 'u1', '旧会话', '2026-01-01T00:00:00.000Z');
      INSERT INTO conversation_messages (conversation_id, seq, role, content, run_id, created_at)
        VALUES ('c-old', 1, 'user', '旧消息一', 'r-old', '2026-01-01T00:00:00.000Z'),
               ('c-old', 2, 'assistant', '旧消息二', 'r-old', '2026-01-01T00:00:01.000Z');
      INSERT INTO runs (id, owner_id, status, input, created_at) VALUES ('r-old', 'u1', 'Completed', '旧输入', '2026-01-01T00:00:00.000Z');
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

function rowCount(path: string, table: string): number {
  const db = new DatabaseSync(path)
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as unknown as { n: number }
    return Number(row.n)
  } finally {
    db.close()
  }
}

describe('旧库默认拒绝启动（B-42）', () => {
  it('refuses an old database by default, keeps every row, and never pretends to rebuild', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)
    const logger = captureLogger()

    // 判据 1：**不传** allowRebuild（缺省这一档）→ 硬失败。
    const failure = (() => {
      try {
        new SqliteRunStore(path, { logger })
        return undefined
      } catch (error) {
        return error
      }
    })()

    expect(failure).toBeInstanceOf(LegacySchemaError)
    const error = failure as LegacySchemaError
    expect(error.code).toBe('LEGACY_SCHEMA')
    expect(error.dbPath).toBe(resolve(path))
    expect(error.oldFeatures).toEqual(['conversation_messages', 'runs 缺 actor_id'])
    // 拒绝时不许先喊「即将重建」：读日志的人只会记住前一句。
    expect(logger.calls).toEqual([])

    // 一行未删：两张旧表都还在，行数原样，也没有偷偷建出 items。
    const tables = tableNames(path)
    expect(tables.has('conversation_messages')).toBe(true)
    expect(tables.has('runs')).toBe(true)
    expect(tables.has('items')).toBe(false)
    expect(rowCount(path, 'conversation_messages')).toBe(2)
    expect(rowCount(path, 'conversations')).toBe(1)
  })

  it('releases the lock when it refuses, so the next open of the same path is not blocked', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)

    expect(() => new SqliteRunStore(path, { logger: captureLogger() })).toThrow(LegacySchemaError)

    // 同一进程里再构造一次能拿到锁（`SqliteRunStore` 构造失败时会 `close()` 并 `release()`）。
    const store = new SqliteRunStore(path, { allowRebuild: true, logger: captureLogger() })
    try {
      expect(await store.items('c-old')).toEqual([])
    } finally {
      store.close()
    }
  })

  it('rebuilds when LODESTAR_DB_RESET asks for it, and says what it dropped', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)
    const logger = captureLogger()

    // 判据 2：显式开关下行为与改造前一致（重建 + 一条 warn 列出被删对象）。
    const store = new SqliteRunStore(path, { allowRebuild: true, logger })
    store.close()

    expect(logger.calls).toHaveLength(1)
    expect(logger.calls[0]?.fields.droppedTables).toEqual(['conversation_messages', 'confirmations', 'run_events', 'tool_invocations', 'runs', 'conversations'])

    const tables = tableNames(path)
    expect(tables.has('items')).toBe(true)
    expect(tables.has('conversation_messages')).toBe(false)
    expect(rowCount(path, 'conversations')).toBe(0)

    // 开关不持久化、也不影响下一次启动：旧库已经没了，第二次用**缺省**打开照样成功且零日志。
    const again = captureLogger()
    const second = new SqliteRunStore(path, { logger: again })
    try {
      expect(again.calls).toEqual([])
      expect(await second.items('c-old')).toEqual([])
    } finally {
      second.close()
    }
  })

  it('opens a current database with the default exactly as before, warning nothing', async () => {
    const path = await tempDb()
    const logger = captureLogger()

    // 判据 3：新库不受这次收紧影响——「没什么可拒绝」时既不该报错也不该多话。
    const store = new SqliteRunStore(path, { logger })
    try {
      expect(await store.items('c1')).toEqual([])
    } finally {
      store.close()
    }

    expect(logger.calls).toEqual([])
    expect(tableNames(path).has('items')).toBe(true)
  })
})

describe('启动装配确实把开关传到了库（B-42 判据 1/2 的装配路径）', () => {
  const startupEnv = (databasePath: string, reset?: string): EnvSource => ({
    BACKEND_BASE_URL: 'http://backend.test',
    CAPSET_DIR: '/tmp/capset',
    MODEL_BASE_URL: 'http://model.test',
    MODEL_API_KEY: 'model-key',
    MODEL_ID: 'demo-model',
    LODESTAR_SCOPE_POLICY: 'off',
    LODESTAR_DB_PATH: databasePath,
    ...(reset === undefined ? {} : { LODESTAR_DB_RESET: reset }),
  })

  /** 装载一定失败：只关心「库那一步发生了什么」，capset 之后的事与本案无关。 */
  const failingCapset = async (): Promise<never> => {
    throw new Error('capset-marker')
  }

  /**
   * 本文件把 `assembly/index.js` mock 掉了（见文末：`main.ts` 一 import 就跑 `bootstrap`）。
   * 这里要的恰恰是**真**装配，所以显式取实际模块，而不是那个替身。
   */
  const realBootstrap = async (source: EnvSource, deps: Parameters<typeof import('../src/assembly/index.js').bootstrap>[1]) => {
    const actual = await vi.importActual<typeof import('../src/assembly/index.js')>('../src/assembly/index.js')
    return actual.bootstrap(source, deps)
  }

  it('refuses before it ever reads the capset when the switch is off', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)

    await expect(realBootstrap(startupEnv(path), { loadCapset: failingCapset, listen: async () => 'http://127.0.0.1:1', signals: false })).rejects.toThrow(
      LegacySchemaError
    )

    // 拒绝发生在建表之前，所以旧库一行未删。
    expect(tableNames(path).has('conversation_messages')).toBe(true)
    expect(rowCount(path, 'conversation_messages')).toBe(2)
  })

  it('does rebuild when the switch is on, so the flag reached the store', async () => {
    const path = await tempDb()
    seedLegacyDatabase(path)

    // 走到 capset 装载说明「建库那一步已经让道」；再查库即可确认它确实按开关重建了。
    await expect(realBootstrap(startupEnv(path, '1'), { loadCapset: failingCapset, listen: async () => 'http://127.0.0.1:1', signals: false })).rejects.toThrow(
      'capset-marker'
    )

    const tables = tableNames(path)
    expect(tables.has('items')).toBe(true)
    expect(tables.has('conversation_messages')).toBe(false)
  })
})

describe('LODESTAR_DB_RESET 的取值（B-42 判据 4）', () => {
  const baseEnv: EnvSource = {
    BACKEND_BASE_URL: 'http://backend.test',
    CAPSET_DIR: '/tmp/capset',
    MODEL_BASE_URL: 'http://model.test',
    MODEL_API_KEY: 'model-key',
    MODEL_ID: 'demo-model',
    LODESTAR_SCOPE_POLICY: 'off',
  }

  const parse = (value: string | undefined): boolean => {
    const env: EnvSource = value === undefined ? baseEnv : { ...baseEnv, LODESTAR_DB_RESET: value }
    return readSettings(env).settings.dbReset
  }

  it.each([
    ['1', true],
    ['true', true],
    ['TRUE', true],
    ['  1  ', true],
    ['0', false],
    ['false', false],
    ['', false],
  ])('%s → %s', (raw, expected) => {
    expect(parse(raw)).toBe(expected)
  })

  it('is off when the variable is not set at all', () => {
    expect(parse(undefined)).toBe(false)
  })

  it.each(['yes', 'on', '2', 'truthy'])('refuses %s instead of guessing a truthiness', (raw) => {
    // 猜错了就是「以为重置了、其实没有」或反过来——比报错更糟，所以非法值一律死在解析期。
    expect(() => parse(raw)).toThrow(EnvError)
    expect(() => parse(raw)).toThrow('LODESTAR_DB_RESET')
  })
})

describe('只读脚本永远不重建（B-42 判据 5）', () => {
  it('prune-runs.mjs still constructs the store with allowRebuild: false', async () => {
    const source = await readFile(join(import.meta.dirname, '..', 'scripts', 'prune-runs.mjs'), 'utf8')
    // 源码断言而不是行为断言：这个脚本开库是为了**看**数据，顺手清空再打印「未做任何修改」是最坏的一种结局。
    expect(source).toContain('allowRebuild: false')
  })
})

const hoisted = vi.hoisted(() => ({ failure: undefined as unknown }))

// `main.ts` 一 import 就跑 `bootstrap`：这里把装配层换成「抛出旧库错误」，测的正是 main 的收口。
vi.mock('../src/assembly/index.js', () => ({
  bootstrap: () => Promise.reject(hoisted.failure),
  reportStartupFailure: () => {
    throw new Error('旧库不该走 reportStartupFailure：它不是配置错误')
  },
}))

describe('进程入口的旧库出口（B-42 判据 1 的 main 路径）', () => {
  it('prints the three lines to stderr and exits 1', async () => {
    const lines: string[] = []
    const codes: number[] = []
    class ExitSignal extends Error {}

    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk))
      return true
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      codes.push(code ?? 0)
      throw new ExitSignal(`exit ${code}`)
    }) as never)

    try {
      const error = new LegacySchemaError(resolve('/tmp/lodestar-legacy.db'), ['conversation_messages', 'runs 缺 actor_id'])
      expect(legacySchemaLines(error)).toHaveLength(3)
      hoisted.failure = error

      await expect(import('../src/main.js')).rejects.toThrow(ExitSignal)

      expect(codes).toEqual([1])
      const written = lines.join('').trimEnd().split('\n')
      expect(written).toHaveLength(3)
      expect(written[0]).toBe(`Lodestar 拒绝在旧库上启动：${resolve('/tmp/lodestar-legacy.db')}`)
      expect(written[1]).toBe('旧特征：conversation_messages、runs 缺 actor_id')
      expect(written[2]).toBe('两条出路：备份后手工删库，或以 LODESTAR_DB_RESET=1 启动一次（会清空该库）')
    } finally {
      stderr.mockRestore()
      exit.mockRestore()
    }
  })
})
