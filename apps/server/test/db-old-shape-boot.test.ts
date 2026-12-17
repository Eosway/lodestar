import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { SqliteRunStore } from '../src/store/index.js'

/**
 * 旧库开机回归：0.3.4 / 0.3.5 形状的库（`items` 还没有 `source_item_id` 列、`runs` 还没有用量五列与
 * `needs_input`）用当前 store 打开必须成功——`ensureItemColumns` 先补列，再建 `idx_items_source`。
 *
 * 曾经的事故：`initSchema` 的大 `db.exec` 里也抄了一份 `CREATE UNIQUE INDEX … idx_items_source …`，
 * 而它排在 `ensureItemColumns` 之前；旧 `items` 没有那一列，SQLite 当场 `no such column:
 * source_item_id`，0.3.4/0.3.5 的库连启动都过不去（既不是重建也不是补列）。
 */

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const RUNS_NEW_COLUMNS = ['usage_input', 'usage_output', 'usage_cache_read', 'usage_cache_write', 'model_calls', 'needs_input'] as const

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>).map((column) => column.name)
}

interface OldShape {
  readonly revisions: number
  readonly systemContent: string
  readonly userContent: string
}

/**
 * 造一个「列都还在、只是形状更老」的库：先用当前 store 建库并写入两行真实数据，再用 SQLite 的
 * `DROP COLUMN` 把区间内新增的列与索引真的去掉（不是 ALTER 补列；打开时旧列确实不存在）。
 * `dropRunsColumns` 由用例决定：0.3.4 形状全缺（含用量五列），0.3.5 形状只缺 `needs_input` 与 `source_item_id`。
 */
async function makeOldShapeDb(dropRunsColumns: readonly string[]): Promise<{ path: string; seeded: OldShape }> {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-old-shape-'))
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Windows 上偶发 EPERM：临时目录留着不影响结论。
    }
  })
  const path = join(dir, 'old.db')
  const seeded: OldShape = { revisions: 0, systemContent: '旧库的 system 条目', userContent: '旧库留下的一问' }

  const first = new SqliteRunStore(path)
  try {
    await first.createConversationWithSystem(
      { id: 'conv-old', actorId: 'u1', title: '旧会话', createdAt: '2026-12-01T00:00:00.000Z' },
      { conversationId: 'conv-old', runId: null, type: 'system', payload: { content: seeded.systemContent } }
    )
    await first.create({ id: 'run-old', actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:01.000Z', conversationId: 'conv-old' })
    await first.appendItemDraft({ conversationId: 'conv-old', runId: 'run-old', type: 'message', role: 'user', payload: { content: seeded.userContent } })
    await first.recordUsage('run-old', { input: 11, output: 2, cacheRead: null, cacheWrite: null, modelCalls: 1 })
    await first.finalize('run-old', 'Completed', { endedAt: '2026-12-01T00:00:02.000Z', needsInput: true })
  } finally {
    first.close()
  }

  const raw = new DatabaseSync(path)
  try {
    raw.exec('DROP INDEX idx_items_source')
    raw.exec('ALTER TABLE items DROP COLUMN source_item_id')
    for (const column of dropRunsColumns) raw.exec(`ALTER TABLE runs DROP COLUMN ${column}`)

    // 造出来的库必须真的缺列、且带着既有数据，否则这条用例测不到旧库开机那条路。
    expect(columnsOf(raw, 'items')).not.toContain('source_item_id')
    for (const column of dropRunsColumns) expect(columnsOf(raw, 'runs')).not.toContain(column)
    expect(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_items_source'").get()).toEqual({ n: 0 })
    expect((raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n).toBe(2)
    expect((raw.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n).toBe(1)
  } finally {
    raw.close()
  }
  return { path, seeded }
}

interface OldUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead: number | null
  readonly cacheWrite: number | null
  readonly modelCalls: number
}

async function expectOpensAndUpgrades(path: string, seeded: OldShape, expectRunsAdded: readonly string[], expectOldUsage: OldUsage | undefined): Promise<void> {
  const reopened = new SqliteRunStore(path)
  cleanups.push(() => reopened.close())

  const raw = new DatabaseSync(path)
  cleanups.push(() => raw.close())

  // 补列：items 得到 source_item_id；runs 得到全部缺失列（0.3.4 形状是六列）。
  expect(columnsOf(raw, 'items')).toContain('source_item_id')
  for (const column of expectRunsAdded) expect(columnsOf(raw, 'runs')).toContain(column)

  // 索引必须在补列之后建出来（且是那条部分唯一索引）。
  const index = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_items_source'").get() as { sql?: string } | undefined
  expect(index?.sql).toBeDefined()
  expect(index?.sql).toMatch(
    /UNIQUE\s+INDEX\s+idx_items_source\s+ON\s+items\s*\(\s*conversation_id\s*,\s*source_item_id\s*\)\s+WHERE\s+source_item_id\s+IS\s+NOT\s+NULL/i
  )

  // 原有数据一行不少、内容不变（行数 + 逐条内容）。
  expect((raw.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n).toBe(1)
  expect((raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n).toBe(2)
  expect((await reopened.get('run-old'))?.status).toBe('Completed')
  expect((await reopened.get('run-old'))?.conversationId).toBe('conv-old')
  const items = await reopened.items('conv-old')
  expect(items.map((item) => ({ seq: item.seq, type: item.type, content: (item.payload as { content?: string }).content }))).toEqual([
    { seq: 0, type: 'system', content: seeded.systemContent },
    { seq: 1, type: 'message', content: seeded.userContent },
  ])
  // 0.3.4 形状的老库没有用量列也没有可回填的数据：补出来的列是 NULL ⇒ usage 读回 undefined（不是 0）。
  // 0.3.5 形状本来就有用量五列，旧行的用量原样可读。
  const oldUsage = await reopened.usage('run-old')
  if (expectOldUsage === undefined) expect(oldUsage).toBeUndefined()
  else expect(oldUsage).toEqual(expectOldUsage)
  // 补出来的列真的可写：再写一条带用量收口的运行不撞列。
  await reopened.create({ id: 'run-new', actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:03.000Z', conversationId: 'conv-old' })
  await reopened.recordUsage('run-new', { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, modelCalls: 1 })
  expect(await reopened.usage('run-new')).toEqual({ input: 5, output: 1, cacheRead: 0, cacheWrite: 0, modelCalls: 1 })
}

describe('0.3.4-shaped database boots on the current store', () => {
  it('adds items.source_item_id and the six run columns in place, builds idx_items_source after the ALTER, and keeps the old rows', async () => {
    const { path, seeded } = await makeOldShapeDb(RUNS_NEW_COLUMNS)
    await expectOpensAndUpgrades(path, seeded, RUNS_NEW_COLUMNS, undefined)
  })
})

describe('0.3.5-shaped database boots on the current store', () => {
  it('adds items.source_item_id on a database that already has the usage columns and keeps the old rows', async () => {
    // 0.3.5 已把用量五列带上，但仍没有 source_item_id（与 needs_input）。只缺这两处列。
    const { path, seeded } = await makeOldShapeDb(['needs_input'])
    await expectOpensAndUpgrades(path, seeded, ['needs_input'], { input: 11, output: 2, cacheRead: null, cacheWrite: null, modelCalls: 1 })
  })
})
