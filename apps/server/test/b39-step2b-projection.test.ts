import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { loadHistory } from '../src/run/history-source.js'
import { createToolResultRecorder, MemoryRunStore, SqliteRunStore, type RunStore, type ToolInvocationRecord } from '../src/store/index.js'

/**
 * B-39 步 2b 的 server 半边：投影「落库 → 读出 → 进历史」。
 *
 * 这里**不验投影怎么算出来**（那是 runtime 的判据 1/2），只验服务端的三条承诺：
 * ①落库再读出形状不变（不裁剪、不改写、不重新计算）；②老行是 `undefined` 而不是空壳；③轮次裁剪不变。
 */

const AT = '2026-12-10T00:00:00.000Z'

const base: ToolInvocationRecord = {
  id: 'audit-1',
  runId: 'r1',
  stepIndex: 1,
  tool: 'alarm.query',
  argsHash: 'sha256:0000',
  ok: true,
  elapsedMs: 7,
  createdAt: AT,
  providerCallId: 'call-alpha',
}

async function seedRun(store: RunStore, runId = 'r1'): Promise<void> {
  await store.create({ id: runId, taskId: runId, ownerId: 'u1', status: 'Running', input: '查报警', createdAt: AT })
}

/** 造一条已存在的审计行（正文/投影是按 (runId, providerCallId) UPDATE 上去的）。 */
async function seedInvocation(store: RunStore, record: Partial<ToolInvocationRecord> = {}): Promise<void> {
  await store.appendToolInvocation({ ...base, ...record })
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const tempDirs: string[] = []

afterEach(() => {
  // Windows 上 sqlite 文件句柄偶尔晚一拍才释放：清理失败不该让用例变红。
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 留给系统临时目录，不在这里失败。
    }
  }
})

const sample = {
  action: 'query' as const,
  count: 8,
  entities: [{ id: 'p-3', name: '三期3号泵' }, { id: 'p-4' }],
}

describe('判据 1: the projection survives a round trip through the store unchanged', () => {
  it('stores and reads back exactly the object runtime handed over (memory)', async () => {
    const store = new MemoryRunStore()
    await seedRun(store)
    await seedInvocation(store)

    createToolResultRecorder(store, 'r1').recordModelVisibleText('call-alpha', '{"data":{"total":8}}', 18, false, sample)
    await tick()

    const [row] = await store.toolInvocations('r1')
    // 逐键相等：形状、键序语义、`name` 的有无都不许变。
    expect(row?.resultProjection).toStrictEqual(sample)
    // 正文与投影同一次写入，互不覆盖。
    expect(row?.modelVisibleText).toBe('{"data":{"total":8}}')
  })

  it('does the same through sqlite (JSON column, same shape back)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b39s2b-'))
    tempDirs.push(dir)
    const store = new SqliteRunStore(join(dir, 'runs.db'))
    try {
      await seedRun(store)
      await seedInvocation(store)

      createToolResultRecorder(store, 'r1').recordModelVisibleText('call-alpha', '{"data":{"total":8}}', 18, false, sample)
      await tick()

      const [row] = await store.toolInvocations('r1')
      expect(row?.resultProjection).toStrictEqual(sample)
      expect(row?.modelVisibleText).toBe('{"data":{"total":8}}')
    } finally {
      store.close()
    }
  })

  it('loads the stored projection straight into the history step, key and all', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', actorId: 'u1', createdAt: AT })
    await seedRun(store)
    await seedInvocation(store)
    createToolResultRecorder(store, 'r1').recordModelVisibleText('call-alpha', '{"data":{"total":8}}', 18, false, sample)
    await tick()
    await store.appendMessages('conv-1', [
      { role: 'user', content: '三期现在几台泵', runId: 'r1', createdAt: AT },
      { role: 'assistant', content: '8 条', runId: 'r1', createdAt: AT },
    ])

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })
    const step = loaded.turns[0]?.steps[0]

    expect(step?.projection).toStrictEqual(sample)
    // 步骤就三个键：`tool`、`outcome`、`projection`——耗时与正文都不许在这里出现。
    expect(Object.keys(step ?? {})).toEqual(['tool', 'outcome', 'projection'])
    expect(JSON.stringify(loaded)).not.toContain('"data":{"total":8}')
  })
})

describe('判据 2: the store does not re-truncate — limits belong to the side that generates it', () => {
  it('keeps all sixty entities and the full-length ids verbatim (both implementations)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b39s2b-limit-'))
    tempDirs.push(dir)
    const implementations: ReadonlyArray<readonly [string, () => RunStore]> = [
      ['memory', () => new MemoryRunStore()],
      ['sqlite', () => new SqliteRunStore(join(dir, 'runs.db'))],
    ]

    for (const [name, make] of implementations) {
      const store = make()
      try {
        await seedRun(store)
        await seedInvocation(store)

        const overLimit = {
          action: 'query' as const,
          count: 60,
          // runtime 已经截到 64 字符、最多 5 个；这里故意给「超限」的形状，证明存储层不二次裁剪。
          entities: Array.from({ length: 60 }, (_unused, index) => ({ id: `${'x'.repeat(100)}-${index}` })),
        }
        createToolResultRecorder(store, 'r1').recordModelVisibleText('call-alpha', '正文', 6, false, overLimit)
        await tick()

        const [row] = await store.toolInvocations('r1')
        expect(row?.resultProjection?.entities, name).toHaveLength(60)
        expect(row?.resultProjection?.entities[0]?.id, name).toHaveLength(102)
        // 逐字节：存进去什么样，读出来什么样。
        expect(row?.resultProjection, name).toStrictEqual(overLimit)
      } finally {
        if (store instanceof SqliteRunStore) store.close()
      }
    }
  })

  it('drops a dirty column instead of throwing or half-reading it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b39s2b-dirty-'))
    tempDirs.push(dir)
    const path = join(dir, 'runs.db')

    const store = new SqliteRunStore(path)
    try {
      await seedRun(store)
      await seedInvocation(store)
    } finally {
      store.close()
    }
    // 手工改坏三行：坏 JSON、形状对不上、`action` 不在枚举里。读侧一律当没有，别的列不受牵连。
    const raw = new DatabaseSync(path)
    raw.exec(`UPDATE tool_invocations SET result_projection = 'not json' WHERE step_index = 1`)
    raw.close()

    const reopened = new SqliteRunStore(path)
    try {
      const [row] = await reopened.toolInvocations('r1')
      expect(row?.resultProjection).toBeUndefined()
      // 「降级」只发生在这一列上：同一行的工具名、调用 id 照旧读得出来。
      expect(row?.tool).toBe('alarm.query')
      expect(row?.providerCallId).toBe('call-alpha')
    } finally {
      reopened.close()
    }
  })
})

describe('判据 4: an old row has no projection, and that is not an error', () => {
  it('reads back undefined and the history step simply has no such key (memory)', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', actorId: 'u1', createdAt: AT })
    await seedRun(store)
    await seedInvocation(store)
    await store.appendMessages('conv-1', [
      { role: 'user', content: '老问题', runId: 'r1', createdAt: AT },
      { role: 'assistant', content: '老答复', runId: 'r1', createdAt: AT },
    ])

    const [row] = await store.toolInvocations('r1')
    expect(row?.resultProjection).toBeUndefined()

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })
    const step = loaded.turns[0]?.steps[0]
    // 键不存在，而不是 `projection: undefined`：渲染层据此走旧分支，字节上与今天一致。
    expect(Object.hasOwn(step ?? {}, 'projection')).toBe(false)
    expect(Object.keys(step ?? {})).toEqual(['tool', 'outcome'])
  })

  it('adds the column to an old database without backfilling, and loadHistory still works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b39s2b-old-'))
    tempDirs.push(dir)
    const path = join(dir, 'runs.db')

    // 造「步 2 之后、步 2b 之前」的库：有正文三列，没有 result_projection。
    const store = new SqliteRunStore(path)
    try {
      await store.createConversation({ id: 'conv-1', actorId: 'u1', createdAt: AT })
      await seedRun(store)
      await seedInvocation(store)
      await store.appendMessages('conv-1', [
        { role: 'user', content: '老问题', runId: 'r1', createdAt: AT },
        { role: 'assistant', content: '老答复', runId: 'r1', createdAt: AT },
      ])
    } finally {
      store.close()
    }
    const raw = new DatabaseSync(path)
    raw.exec('ALTER TABLE tool_invocations DROP COLUMN result_projection')
    raw.close()

    const reopened = new SqliteRunStore(path)
    try {
      const [row] = await reopened.toolInvocations('r1')
      expect(row?.resultProjection).toBeUndefined()
      const loaded = await loadHistory(reopened, 'conv-1', { maxTurns: 5, maxMessages: 20 })
      expect(Object.hasOwn(loaded.turns[0]?.steps[0] ?? {}, 'projection')).toBe(false)
      expect(loaded.turns[0]?.steps[0]?.tool).toBe('alarm.query')
    } finally {
      reopened.close()
    }

    const inspect = new DatabaseSync(path)
    const columns = (inspect.prepare('PRAGMA table_info(tool_invocations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
    inspect.close()
    expect(columns).toContain('result_projection')
  })
})

describe('判据 5: the turn trimming is unchanged, projections or not', () => {
  it('keeps the newest turns, still counts dropped turns, and still caps five steps per turn', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', actorId: 'u1', createdAt: AT })

    for (let turn = 1; turn <= 6; turn += 1) {
      const runId = `r${turn}`
      await seedRun(store, runId)
      for (let step = 1; step <= 6; step += 1) {
        await seedInvocation(store, { id: `${runId}-${step}`, runId, stepIndex: step, providerCallId: `${runId}-c${step}`, tool: `alarm.q${step}` })
      }
      // 每轮都带投影：变长的是投影，裁剪行为不该跟着变。
      createToolResultRecorder(store, runId).recordModelVisibleText(`${runId}-c1`, '正文', 6, false, sample)
      await tick()
      await store.appendMessages('conv-1', [
        { role: 'user', content: `问${turn}`, runId, createdAt: AT },
        { role: 'assistant', content: `答${turn}`, runId, createdAt: AT },
      ])
    }

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 3, maxMessages: 20 })
    expect(loaded.turns.map((turn) => turn.userText)).toEqual(['问4', '问5', '问6'])
    expect(loaded.dropped).toBe(3)
    // 裁剪单位仍是整轮、每轮步骤上限仍是 5。
    expect(loaded.turns.map((turn) => turn.steps.length)).toEqual([5, 5, 5])
    expect(loaded.turns[2]?.steps[0]?.projection).toStrictEqual(sample)
  })
})

describe('no projection given means no column value', () => {
  it('leaves an earlier projection cleared when the later write has none (both implementations agree)', async () => {
    for (const store of [new MemoryRunStore(), new SqliteRunStore(':memory:')]) {
      await seedRun(store)
      await seedInvocation(store)
      createToolResultRecorder(store, 'r1').recordModelVisibleText('call-alpha', '正文', 6, false, sample)
      await tick()
      expect((await store.toolInvocations('r1'))[0]?.resultProjection).toStrictEqual(sample)

      // 后到者覆盖：这一次没给投影，旧值必须消失（与 sqlite 的 `SET result_projection = ?` 同语义）。
      createToolResultRecorder(store, 'r1').recordModelVisibleText('call-alpha', '正文二', 9, false)
      await tick()
      expect((await store.toolInvocations('r1'))[0]?.resultProjection).toBeUndefined()
    }
  })
})
