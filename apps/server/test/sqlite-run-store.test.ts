import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { lockPathFor } from '../src/db-lock.js'
import { runWrite, SqliteRunStore, StoreBusyError, type InvocationFilter, type SqliteRunStoreOptions } from '../src/store/index.js'

const dirs: string[] = []

/** 临时库句柄：`close()` 幂等，用例中途关过库，收尾再关一次也不会抛。 */
interface TempStore {
  readonly path: string
  readonly store: SqliteRunStore
  close(): void
}

async function openStore(options: SqliteRunStoreOptions = {}): Promise<TempStore> {
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-sqlite-'))
  dirs.push(dir)
  const path = join(dir, 'runs.db')
  const store = new SqliteRunStore(path, options)
  const close = store.close.bind(store)
  let closed = false

  return {
    path,
    store,
    close() {
      if (closed) return
      closed = true
      close()
    },
  }
}

/**
 * 建库 → 跑 → 关连接。连接必须在删临时目录之前关掉：Windows 上未释放的句柄会让
 * `afterEach` 的 `rm` 抛 EBUSY，从而把用例的真实断言失败掩盖成清理异常。
 */
async function withStore(fn: (handle: TempStore) => Promise<void>, options: SqliteRunStoreOptions = {}): Promise<void> {
  const handle = await openStore(options)
  try {
    await fn(handle)
  } finally {
    handle.close()
  }
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const run = {
  id: 'run-1',
  taskId: 'task-1',
  ownerId: 'u1',
  ownerName: 'alice',
  status: 'Created' as const,
  input: '查报警',
  createdAt: '2026-11-30T00:00:00.000Z',
}

describe('SqliteRunStore', () => {
  it('creates, filters, and updates status', async () => {
    await withStore(async ({ store }) => {
      await store.create(run)
      await store.create({ ...run, id: 'run-2', ownerId: 'u2', status: 'Running' })

      expect(await store.get('run-1')).toEqual(run)
      expect((await store.list({ ownerId: 'u1' })).map((item) => item.id)).toEqual(['run-1'])
      expect((await store.list({ status: 'Running' })).map((item) => item.id)).toEqual(['run-2'])

      await store.updateStatus('run-1', 'Running', { startedAt: '2026-11-30T00:00:01.000Z' })
      // `updateStatus` 不回读（见 `RunStore.updateStatus` 契约），需要结果就自己再读一次。
      const updated = await store.get('run-1')
      expect(updated?.status).toBe('Running')
      expect(updated?.startedAt).toBe('2026-11-30T00:00:01.000Z')
    })
  })

  it('reopens and still reads events and tool invocations', async () => {
    const first = await openStore()
    try {
      await first.store.create(run)
      await first.store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: { actor: 'u1' } })
      await first.store.appendToolInvocation({
        id: 'audit-1',
        runId: 'run-1',
        taskId: 'task-1',
        stepIndex: 1,
        capset: 'water-alarm',
        capsetVersion: '0.1.0',
        tool: 'alarm.query',
        argsHash: 'abcd',
        ok: true,
        elapsedMs: 12,
        createdAt: run.createdAt,
      })
    } finally {
      first.close()
    }

    const second = new SqliteRunStore(first.path)
    try {
      expect((await second.events('run-1')).map((event) => event.seq)).toEqual([1])
      expect(await second.toolInvocations('run-1')).toHaveLength(1)
    } finally {
      second.close()
    }
  })

  it('drops the retired purpose column from a library written by an older build', async () => {
    const first = await openStore()
    try {
      await first.store.create(run)
      await first.store.appendToolInvocation({
        id: 'audit-1',
        runId: 'run-1',
        taskId: 'task-1',
        stepIndex: 1,
        tool: 'alarm.query',
        argsHash: 'abcd',
        ok: true,
        elapsedMs: 12,
        createdAt: run.createdAt,
      })
    } finally {
      first.close()
    }

    // 旧版本的建表语句里有 `purpose`，每一行都写着那个恒定的 'unknown'。
    const legacy = new DatabaseSync(first.path)
    legacy.exec('ALTER TABLE tool_invocations ADD COLUMN purpose TEXT')
    legacy.exec("UPDATE tool_invocations SET purpose = 'unknown'")
    legacy.close()

    const second = new SqliteRunStore(first.path)
    try {
      const rows = await second.toolInvocations('run-1')
      expect(rows).toHaveLength(1)
      expect(rows[0]).not.toHaveProperty('purpose')
      await second.appendToolInvocation({
        id: 'audit-2',
        runId: 'run-1',
        taskId: 'task-1',
        stepIndex: 2,
        tool: 'alarm.search',
        argsHash: 'ef01',
        ok: false,
        elapsedMs: 3,
        createdAt: run.createdAt,
      })
      expect((await second.toolInvocations('run-1')).map((row) => row.id)).toEqual(['audit-1', 'audit-2'])
    } finally {
      second.close()
    }

    const columns = new DatabaseSync(first.path)
    try {
      const names = (columns.prepare('PRAGMA table_info(tool_invocations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
      expect(names).not.toContain('purpose')
      expect(names).toContain('step_index')
    } finally {
      columns.close()
    }
  })

  it('pages events and filters tool invocations', async () => {
    await withStore(async ({ store }) => {
      await store.create(run)

      for (let seq = 1; seq <= 3; seq += 1) {
        await store.appendEvent({ runId: 'run-1', seq, type: 'message.delta', at: run.createdAt, payload: { seq } })
      }

      const invocations = [
        { id: 'a', tool: 'alarm.search', ok: true, createdAt: '2026-11-30T00:00:01.000Z' },
        { id: 'b', tool: 'pipe.searchHistory', ok: false, createdAt: '2026-11-30T00:00:02.000Z' },
        { id: 'c', tool: 'alarm.search', ok: true, createdAt: '2026-11-30T00:00:03.000Z' },
      ]
      for (const item of invocations) {
        await store.appendToolInvocation({ ...item, runId: 'run-1', stepIndex: 1, argsHash: 'h', elapsedMs: 1 })
      }

      expect((await store.events('run-1', 0, 2)).map((event) => event.seq)).toEqual([1, 2])
      expect((await store.events('run-1', 2, 2)).map((event) => event.seq)).toEqual([3])
      expect((await store.toolInvocations('run-1', { ok: true })).map((item) => item.id)).toEqual(['a', 'c'])
      expect(await store.countInvocations('run-1', { ok: true })).toBe(2)
      expect((await store.toolInvocations('run-1', { limit: 1, offset: 1 })).map((item) => item.id)).toEqual(['b'])
      expect((await store.toolInvocations('run-1', { tool: 'alarm.search' })).map((item) => item.id)).toEqual(['a', 'c'])
    })
  })

  it('audit paging takes total and items from one snapshot, so a limit below the total still reports the full count', async () => {
    await withStore(async ({ store }) => {
      await store.create(run)
      for (const [id, ok, createdAt] of [
        ['a', true, '2026-11-30T00:00:01.000Z'],
        ['b', false, '2026-11-30T00:00:02.000Z'],
        ['c', true, '2026-11-30T00:00:03.000Z'],
      ] as const) {
        await store.appendToolInvocation({ id, runId: 'run-1', stepIndex: 1, tool: 'alarm.search', argsHash: 'h', ok, elapsedMs: 1, createdAt })
      }

      const all = await store.invocationsPage('run-1')
      expect(all.items.map((item) => item.id)).toEqual(['a', 'b', 'c'])
      expect(all.total).toBe(3)

      const paged = await store.invocationsPage('run-1', { limit: 2 })
      expect(paged.items.map((item) => item.id)).toEqual(['a', 'b'])
      expect(paged.total).toBe(all.items.length)

      const filtered = await store.invocationsPage('run-1', { ok: true, limit: 1 })
      expect(filtered.items.map((item) => item.id)).toEqual(['a'])
      expect(filtered.total).toBe(2)

      const empty = await store.invocationsPage('run-1', { tool: 'none' })
      expect(empty).toEqual({ items: [], total: 0 })

      // 翻过末页：本页没有行，但 total 仍是全量——窗口函数版本在这里会读出 0，界面显示「共 0 条」。
      const past = await store.invocationsPage('run-1', { limit: 2, offset: 5 })
      expect(past.items).toEqual([])
      expect(past.total).toBe(3)
    })
  })

  // 带过滤与不带过滤是两条不同的查询计划：只钉无过滤路径时，带 `tool`/`ok` 的过滤
  // 一旦退回「先全取再排序」，`TEMP B-TREE` 会重新出现而用例照样全绿。
  //
  // 断言的对象是**实现真正发出去的那条 SQL**（从 `prepare` 上截获），不是用例里手抄的一份：
  // 手抄的那份再怎么参数化，也不会因为实现改坏而变红。
  // 过滤要用**不参与排序**的列：`WHERE tool = ?` 会让 `ORDER BY tool` 变成常量，
  // 计划里不出现 `TEMP B-TREE`，于是「改回窗口函数」也照样绿——那不是回归保护。
  const planCases: ReadonlyArray<readonly [string, InvocationFilter]> = [
    ['无过滤', {}],
    ['带 ok 过滤', { ok: false }],
  ]
  it.each(planCases)('审计查询走 (run_id, created_at, id) 索引，不扫全表（%s）', async (_label, filter) => {
    await withStore(async ({ store, path }) => {
      await store.create(run)

      const captured: string[] = []
      const proto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown }
      const original = proto.prepare
      proto.prepare = function (this: unknown, sql: string) {
        if (sql.includes('FROM tool_invocations') && sql.includes('AS total')) captured.push(sql)
        return original.call(this, sql)
      }
      try {
        await store.invocationsPage('run-1', filter)
      } finally {
        proto.prepare = original
      }

      expect(captured).toHaveLength(1)
      const sql = captured[0]!

      // `invocationWhere` 的参数顺序：run_id，然后 tool、ok；子查询与本页各要一份。
      const params: Array<string | number> = ['run-1']
      if (filter.tool !== undefined) params.push(filter.tool)
      if (filter.ok !== undefined) params.push(filter.ok ? 1 : 0)

      const probe = new DatabaseSync(path)
      try {
        const plan = probe.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params, ...params) as unknown as Array<{ detail: string }>
        const detail = plan.map((row) => row.detail).join(' | ')

        expect(detail).toContain('idx_invocations_run_created')
        expect(detail).not.toContain('SCAN tool_invocations')
        // 标量子查询不物化本页：窗口函数版本会为每页把整个 run 的匹配行排一遍。
        expect(detail).not.toContain('TEMP B-TREE')
      } finally {
        probe.close()
      }
    })
  })

  it('idempotency keys are unique per owner and can be looked up', async () => {
    await withStore(async ({ store }) => {
      await store.create({ ...run, id: 'run-1', taskId: 'run-1', idempotencyKey: 'idem-1' })

      expect((await store.findByIdempotencyKey('u1', 'idem-1'))?.id).toBe('run-1')
      expect(await store.findByIdempotencyKey('u2', 'idem-1')).toBeUndefined()
      expect(await store.findByIdempotencyKey('u1', 'other')).toBeUndefined()

      await expect(store.create({ ...run, id: 'run-2', taskId: 'run-2', idempotencyKey: 'idem-1' })).rejects.toThrow()
    })
  })

  it('an old database missing archived_at gains the column without losing rows or data', async () => {
    const handle = await openStore()
    try {
      await handle.store.create({ ...run, id: 'old', taskId: 'old', status: 'Completed', createdAt: '2026-01-01T00:00:00.000Z' })
      await handle.store.create({ ...run, id: 'active', taskId: 'active', status: 'Running', createdAt: '2026-01-01T00:00:00.000Z' })
    } finally {
      handle.close()
    }

    // 模拟修复前的老库：删掉新增列，行数据保留。
    const legacy = new DatabaseSync(handle.path)
    try {
      legacy.exec('ALTER TABLE runs DROP COLUMN archived_at')
    } finally {
      legacy.close()
    }

    const reopened = new SqliteRunStore(handle.path)
    try {
      expect(await reopened.prune('2026-06-01T00:00:00.000Z')).toEqual({ archivedRuns: 1, deletedEvents: 0 })
      expect((await reopened.get('old'))?.archivedAt).toBeTypeOf('string')
      expect((await reopened.get('active'))?.archivedAt).toBeUndefined()
    } finally {
      reopened.close()
    }
  })

  it('a failed construction releases its lock, so a second construction succeeds after an index failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-sqlite-'))
    dirs.push(dir)
    const path = join(dir, 'runs.db')

    // 造一个「开库成功、初始化失败」的库：把 `runs` 做成视图，`CREATE INDEX ... ON runs` 会说
    // 「views may not be indexed」。这正是 R26 探针指出的窗口——`new DatabaseSync` 过了，PRAGMA/迁移没过。
    const broken = new DatabaseSync(path)
    try {
      broken.exec('CREATE VIEW runs AS SELECT 1 AS id')
    } finally {
      broken.close()
    }

    // 不匹配 SQLite 的具体措辞：那是版本的实现细节，不是我们的契约。
    expect(() => new SqliteRunStore(path)).toThrow()

    // 锁必须被还回去：否则挡住的是自己的下一次启动。
    expect(existsSync(lockPathFor(path))).toBe(false)

    // 修好这个库后再构造：若上个失败路径漏了锁，这里会被「已被进程 N 占用」挡住。
    const repair = new DatabaseSync(path)
    try {
      repair.exec('DROP VIEW runs')
    } finally {
      repair.close()
    }
    const reopened = new SqliteRunStore(path)
    try {
      expect(await reopened.get('nope')).toBeUndefined()
    } finally {
      reopened.close()
    }
  })

  it('a failure in the second prune step rolls back, leaving no archived-with-events state', async () => {
    await withStore(async ({ store, path }) => {
      await store.create({ ...run, id: 'old', taskId: 'old', status: 'Completed', createdAt: '2026-01-01T00:00:00.000Z' })
      await store.appendEvent({ runId: 'old', seq: 1, type: 'run.start', at: '2026-01-01T00:00:00.000Z', payload: {} })

      // 把事件表改名，让 prune 的第二条语句必然失败（UPDATE 已经执行过）。
      const saboteur = new DatabaseSync(path)
      try {
        saboteur.exec('ALTER TABLE run_events RENAME TO run_events_gone')
        await expect(store.prune('2026-06-01T00:00:00.000Z')).rejects.toThrow('run_events')

        // 回滚生效：archived_at 必须仍为空，否则就是「归档了但事件没删」。
        expect((await store.get('old'))?.archivedAt).toBeUndefined()
        expect((await store.list({ ownerId: 'u1' })).map((item) => item.id)).toEqual(['old'])
      } finally {
        saboteur.exec('ALTER TABLE run_events_gone RENAME TO run_events')
        saboteur.close()
      }

      // 恢复后照常能跑完。
      expect(await store.prune('2026-06-01T00:00:00.000Z')).toEqual({ archivedRuns: 1, deletedEvents: 1 })
    })
  })

  it('rejects a duplicate event seq', async () => {
    await withStore(async ({ store }) => {
      await store.create(run)
      await store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })

      await expect(store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })).rejects.toThrow()
    })
  })

  it('sets busy_timeout on connect, overridable by option', async () => {
    const fallback = await openStore()
    try {
      expect(fallback.store.busyTimeoutMs).toBe(5000)
    } finally {
      fallback.close()
    }

    const custom = await openStore({ busyTimeoutMs: 250 })
    try {
      expect(custom.store.busyTimeoutMs).toBe(250)
    } finally {
      custom.close()
    }
  })

  it('waits per busy_timeout on a held write lock and then throws a distinguishable StoreBusyError', async () => {
    await withStore(
      async ({ store, path }) => {
        await store.create(run)

        const blocker = new DatabaseSync(path)
        blocker.exec('BEGIN IMMEDIATE')
        const startedAt = Date.now()
        let failure: unknown
        try {
          await store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })
        } catch (error) {
          failure = error
        } finally {
          const waited = Date.now() - startedAt
          blocker.exec('COMMIT')
          blocker.close()
          expect(waited).toBeGreaterThanOrEqual(100)
          expect(waited).toBeLessThan(5000)
        }

        expect(failure).toBeInstanceOf(StoreBusyError)
        expect((failure as StoreBusyError).code).toBe('STORE_BUSY')
        expect((failure as StoreBusyError).operation).toBe('appendEvent')
        expect(await store.events('run-1')).toEqual([])

        // 锁释放后同一连接仍可写入，说明超时没有把连接留在半开事务里。
        await store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })
        expect((await store.events('run-1')).map((event) => event.seq)).toEqual([1])
      },
      { busyTimeoutMs: 150 }
    )
  })

  it('create, updateStatus, and prune also throw a distinguishable StoreBusyError on a held lock', async () => {
    await withStore(
      async ({ store, path }) => {
        await store.create(run)
        await store.create({ ...run, id: 'run-2', taskId: 'run-2' })

        const blocker = new DatabaseSync(path)
        blocker.exec('BEGIN IMMEDIATE')
        const failures: unknown[] = []
        try {
          await store.create({ ...run, id: 'run-3', taskId: 'run-3' }).catch((error: unknown) => failures.push(error))
          await store.updateStatus('run-1', 'Running').catch((error: unknown) => failures.push(error))
          await store.prune('2099-01-01T00:00:00.000Z').catch((error: unknown) => failures.push(error))
        } finally {
          blocker.exec('COMMIT')
          blocker.close()
        }

        expect(failures).toHaveLength(3)
        expect(failures.map((error) => (error as StoreBusyError).operation)).toEqual(['create', 'updateStatus', 'prune'])
        for (const error of failures) {
          expect(error).toBeInstanceOf(StoreBusyError)
          expect((error as StoreBusyError).code).toBe('STORE_BUSY')
        }

        // 锁释放后写路径恢复，说明失败没有留下半开状态。
        expect((await store.get('run-1'))?.status).toBe('Created')
      },
      { busyTimeoutMs: 30 }
    )
  })

  it('appendToolInvocation also throws a distinguishable StoreBusyError on a held lock', async () => {
    await withStore(
      async ({ store, path }) => {
        await store.create(run)

        const blocker = new DatabaseSync(path)
        let failure: unknown
        try {
          blocker.exec('BEGIN IMMEDIATE')
          failure = await store
            .appendToolInvocation({
              id: 'audit-1',
              runId: 'run-1',
              stepIndex: 1,
              tool: 'alarm.search',
              argsHash: 'h',
              ok: true,
              elapsedMs: 1,
              createdAt: run.createdAt,
            })
            .catch((error: unknown) => error)
        } finally {
          blocker.exec('COMMIT')
          blocker.close()
        }

        expect(failure).toBeInstanceOf(StoreBusyError)
        expect((failure as StoreBusyError).code).toBe('STORE_BUSY')
        expect((failure as StoreBusyError).operation).toBe('appendToolInvocation')
        expect(await store.toolInvocations('run-1')).toEqual([])
      },
      { busyTimeoutMs: 30 }
    )
  })

  it('the write path rejects async callbacks: a write returning a Promise or thenable fails loudly', () => {
    // TS 允许把 `() => Promise<void>` 赋给 `() => void`，事务/顺序保证会在运行时悄悄失效。
    expect(() => runWrite('create', (() => Promise.resolve()) as () => void)).toThrow('写回调必须是同步的')
    // 判定按结构看 `then`，不按 `instanceof Promise`：跨 realm 的 PromiseLike 与自造 deferred 都要拦住。
    expect(() => runWrite('create', (() => ({ then: () => {} })) as () => void)).toThrow('写回调必须是同步的')
    expect(() => runWrite('create', () => {})).not.toThrow()
  })

  it('updateStatus does not read back after writing, so a caller ignoring the result triggers no extra read', async () => {
    const handle = await openStore()
    // 同一路径同时开两个 store 会被库锁拒绝（那正是 task-123 的行为）：先关掉再开第二个。
    const { path } = handle
    handle.close()

    class CountingStore extends SqliteRunStore {
      getCalls = 0

      override async get(runId: string) {
        this.getCalls += 1
        return super.get(runId)
      }
    }

    const store = new CountingStore(path)
    try {
      await store.create(run)
      await store.updateStatus('run-1', 'Running')

      // 回读若留在写入路径里，一次写入就会多读一次库；读失败还会被上层当成迁移失败。
      expect(store.getCalls).toBe(0)
      expect((await store.get('run-1'))?.status).toBe('Running')
    } finally {
      store.close()
    }
  })

  it('a terminal state is written once: the second finalize has no effect', async () => {
    await withStore(async ({ store }) => {
      await store.create(run)

      expect(await store.finalize('run-1', 'Completed', { endedAt: run.createdAt })).toBe(true)
      expect(await store.finalize('run-1', 'Cancelled', { endedAt: run.createdAt })).toBe(false)

      const saved = await store.get('run-1')
      expect(saved?.status).toBe('Completed')
      expect(saved?.errorCode).toBeUndefined()
    })
  })
})

describe('sqlite audit payloads', () => {
  it('input_payload and output_payload read back unchanged after writing', async () => {
    await withStore(async ({ store }) => {
      await store.create(run)
      const inputPayload = { value: { payload: { account: 'alice', access_token: '***', phone: '138****5678' } }, truncated: false }
      const outputPayload = { mode: 'summary' as const, value: { keys: ['code', 'data'], bytes: 42 }, truncated: false }

      await store.appendToolInvocation({
        id: 'audit-1',
        runId: 'run-1',
        taskId: 'task-1',
        stepIndex: 1,
        tool: 'alarm.query',
        argsHash: 'abcd',
        ok: true,
        elapsedMs: 12,
        createdAt: run.createdAt,
        inputPayload,
        outputPayload,
      })

      const [row] = await store.toolInvocations('run-1')
      expect(row?.inputPayload).toEqual(inputPayload)
      expect(row?.outputPayload).toEqual(outputPayload)
      // 分页那条 SELECT（带 COUNT(*) OVER ()）也必须带出载荷
      const page = await store.invocationsPage('run-1')
      expect(page.items[0]?.inputPayload).toEqual(inputPayload)
      expect(page.items[0]?.outputPayload).toEqual(outputPayload)
    })
  })

  it('broken JSON or an empty string degrades to undefined instead of throwing', async () => {
    await withStore(async ({ store, path }) => {
      await store.create(run)
      for (const id of ['bad', 'empty', 'badout']) {
        await store.appendToolInvocation({
          id,
          runId: 'run-1',
          stepIndex: 1,
          tool: 'alarm.query',
          argsHash: 'abcd',
          ok: true,
          elapsedMs: 1,
          createdAt: run.createdAt,
        })
      }

      // 模拟脏数据：手工把列改坏（写入路径本身不会产生这种值）
      const raw = new DatabaseSync(path)
      raw.exec("UPDATE tool_invocations SET input_payload = '{bad' WHERE id = 'bad'")
      raw.exec("UPDATE tool_invocations SET input_payload = '' WHERE id = 'empty'")
      raw.exec('UPDATE tool_invocations SET output_payload = \'{"mode":"weird"}\' WHERE id = \'badout\'')
      raw.close()

      const rows = await store.toolInvocations('run-1')
      expect(rows.map((row) => row.inputPayload)).toEqual([undefined, undefined, undefined])
      // 形状对不上的输出载荷同样当没有
      expect(rows.find((row) => row.id === 'badout')?.outputPayload).toBeUndefined()
      expect(rows).toHaveLength(3)
    })
  })

  it('payload shape checks bite: without the value or mode check a half payload reads back as valid', async () => {
    // review 19 的 L4：原有用例只覆盖「坏 JSON」，删掉 `parseInputPayload` 的 value 检查
    // 与 `parseOutputPayload` 的 mode 检查后全绿——这两道守卫是「库被手工改过」时唯一的防线。
    await withStore(async ({ store, path }) => {
      await store.create(run)
      for (const id of ['no-value', 'bad-mode']) {
        await store.appendToolInvocation({
          id,
          runId: 'run-1',
          stepIndex: 1,
          tool: 'alarm.query',
          argsHash: 'abcd',
          ok: true,
          elapsedMs: 1,
          createdAt: run.createdAt,
        })
      }

      const raw = new DatabaseSync(path)
      // 入参载荷缺 `value`：形状必须是 `{ value, truncated? }`，缺了就不该被当成合法载荷。
      raw.exec(`UPDATE tool_invocations SET input_payload = '{"truncated":false}' WHERE id = 'no-value'`)
      // 输出载荷的 `mode` 既不是 summary 也不是 full：有 value 也不收。
      raw.exec(`UPDATE tool_invocations SET output_payload = '{"mode":"weird","value":1}' WHERE id = 'bad-mode'`)
      raw.close()

      const rows = await store.toolInvocations('run-1')
      expect(rows.find((row) => row.id === 'no-value')?.inputPayload).toBeUndefined()
      expect(rows.find((row) => row.id === 'bad-mode')?.outputPayload).toBeUndefined()
    })
  })

  it('truncated is a real column: an old row lacking it reads false, and an explicit true reads back as true', async () => {
    await withStore(async ({ store, path }) => {
      await store.create(run)
      for (const id of ['legacy', 'cut']) {
        await store.appendToolInvocation({
          id,
          runId: 'run-1',
          stepIndex: 1,
          tool: 'alarm.query',
          argsHash: 'abcd',
          ok: true,
          elapsedMs: 1,
          createdAt: run.createdAt,
        })
      }

      // 模拟老版本写下的行：载荷有 value，但没有 truncated 字段
      const raw = new DatabaseSync(path)
      raw.exec(`UPDATE tool_invocations SET input_payload = '{"value":{"a":1}}' WHERE id = 'legacy'`)
      raw.exec(`UPDATE tool_invocations SET input_payload = '{"value":"{\\"a\\":1}…（截断）","truncated":true}' WHERE id = 'cut'`)
      raw.close()

      const rows = await store.toolInvocations('run-1')
      const legacy = rows.find((row) => row.id === 'legacy')?.inputPayload
      const cut = rows.find((row) => row.id === 'cut')?.inputPayload

      // 缺字段按未截断处理，而不是把整条载荷丢掉
      expect(legacy).toEqual({ value: { a: 1 }, truncated: false })
      expect(cut?.truncated).toBe(true)
      expect(String(cut?.value)).toMatch(/…（截断）$/)
    })
  })
})

describe('the confirmations table', () => {
  it('an old database without the table gets it on connect, leaving existing runs untouched', async () => {
    const handle = await openStore()
    try {
      await handle.store.create({ ...run, status: 'Running' })
    } finally {
      handle.close()
    }

    // 模拟本轮改动之前的库：整张表不存在。
    const legacy = new DatabaseSync(handle.path)
    try {
      legacy.exec('DROP TABLE confirmations')
    } finally {
      legacy.close()
    }

    const reopened = new SqliteRunStore(handle.path)
    try {
      await reopened.createConfirmation({
        id: 'c-1',
        runId: run.id,
        stepIndex: 1,
        tool: 'alarm.close',
        argsHash: 'aa01',
        actorId: 'u1',
        riskLevel: 'R2',
        requestedAt: '2026-01-01T00:00:01.000Z',
        expiresAt: '2026-01-01T00:02:00.000Z',
      })
      expect((await reopened.pendingConfirmationById('c-1'))?.tool).toBe('alarm.close')
      expect((await reopened.get(run.id))?.status).toBe('Running')
    } finally {
      reopened.close()
    }
  })

  it('redacted args round-trip as data, not as a string', async () => {
    await withStore(async ({ store }) => {
      await store.create({ ...run, status: 'Running' })
      await store.createConfirmation({
        id: 'c-1',
        runId: run.id,
        stepIndex: 2,
        tool: 'alarm.close',
        argsHash: 'aa01',
        actorId: 'u1',
        riskLevel: 'R2',
        requestedAt: '2026-01-01T00:00:01.000Z',
        expiresAt: '2026-01-01T00:02:00.000Z',
        argsRedacted: { items: [{ alarmId: 'A001' }], token: '***', n: 1, ok: true },
      })

      const read = await store.pendingConfirmationById('c-1')
      expect(read?.argsRedacted).toEqual({ items: [{ alarmId: 'A001' }], token: '***', n: 1, ok: true })
    })
  })

  it('an old database without args_redacted gains the column, which then reads and writes', async () => {
    const handle = await openStore()
    try {
      await handle.store.create({ ...run, status: 'Running' })
      await handle.store.createConfirmation({
        id: 'c-old',
        runId: run.id,
        stepIndex: 1,
        tool: 'alarm.close',
        argsHash: 'aa01',
        actorId: 'u1',
        riskLevel: 'R2',
        requestedAt: '2026-01-01T00:00:01.000Z',
        expiresAt: '2026-01-01T00:02:00.000Z',
      })
    } finally {
      handle.close()
    }

    // 模拟本轮改动之前的库：表在，但没有这一列。
    const legacy = new DatabaseSync(handle.path)
    try {
      legacy.exec('ALTER TABLE confirmations DROP COLUMN args_redacted')
      const columns = (legacy.prepare('PRAGMA table_info(confirmations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
      expect(columns).not.toContain('args_redacted')
    } finally {
      legacy.close()
    }

    const reopened = new SqliteRunStore(handle.path)
    try {
      // 旧行照旧可读，`argsRedacted` 为 undefined（没有回填，也不伪造空对象）。
      expect((await reopened.pendingConfirmationById('c-old'))?.argsRedacted).toBeUndefined()

      await reopened.createConfirmation({
        id: 'c-new',
        runId: run.id,
        stepIndex: 2,
        tool: 'alarm.close',
        argsHash: 'aa02',
        actorId: 'u1',
        riskLevel: 'R2',
        requestedAt: '2026-01-01T00:00:02.000Z',
        expiresAt: '2026-01-01T00:03:00.000Z',
        argsRedacted: { token: '***' },
      })
      expect((await reopened.pendingConfirmationById('c-new'))?.argsRedacted).toEqual({ token: '***' })
    } finally {
      reopened.close()
    }
  })
  it('a fresh database never creates the retired comment column', async () => {
    await withStore(async ({ path }) => {
      const db = new DatabaseSync(path)
      try {
        const names = (db.prepare('PRAGMA table_info(confirmations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
        expect(names).not.toContain('comment')
        // 同表的其它列不受影响，确认这张表确实是按当前 DDL 建出来的。
        expect(names).toEqual(expect.arrayContaining(['confirmation_id', 'decision', 'decided_at', 'args_redacted']))
      } finally {
        db.close()
      }
    })
  })

  it('an old database written with a comment column drops it and still reads the legacy row', async () => {
    const handle = await openStore()
    try {
      await handle.store.create({ ...run, status: 'Running' })
      await handle.store.createConfirmation({
        id: 'c-legacy',
        runId: run.id,
        stepIndex: 1,
        tool: 'alarm.close',
        argsHash: 'aa01',
        actorId: 'u1',
        riskLevel: 'R2',
        summary: '关闭报警',
        requestedAt: '2026-01-01T00:00:01.000Z',
        expiresAt: '2026-01-01T00:02:00.000Z',
      })
    } finally {
      handle.close()
    }

    // 造一个 0.3.0 之前的库：列还在，那一行写着旧的裁决词与理由。
    const legacy = new DatabaseSync(handle.path)
    try {
      legacy.exec('ALTER TABLE confirmations ADD COLUMN comment TEXT')
      legacy.exec("UPDATE confirmations SET decision = 'comment', decided_at = '2026-01-01T00:00:05.000Z', comment = '要同时派单'")
      const before = (legacy.prepare('PRAGMA table_info(confirmations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
      expect(before).toContain('comment')
    } finally {
      legacy.close()
    }

    const reopened = new SqliteRunStore(handle.path)
    try {
      // 旧行照旧可读：`decision` 是取值，不是这一列，删列不影响它。
      // 已裁决的行不在 pending 里，用条件写入回读（`applied` 必为 false）。
      const record = (await reopened.decideConfirmation('c-legacy', 'confirm', '2026-01-01T00:00:09.000Z')).record
      expect(record?.decision).toBe('comment')
      expect(record?.decidedAt).toBe('2026-01-01T00:00:05.000Z')
      expect(record?.tool).toBe('alarm.close')
      expect(record?.summary).toBe('关闭报警')
    } finally {
      reopened.close()
    }

    const after = new DatabaseSync(handle.path)
    try {
      const names = (after.prepare('PRAGMA table_info(confirmations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
      expect(names).not.toContain('comment')
      // 迁移幂等：再开一次库不该因为「列已不存在」而报错。
    } finally {
      after.close()
    }
    const again = new SqliteRunStore(handle.path)
    try {
      expect((await again.decideConfirmation('c-legacy', 'confirm', '2026-01-01T00:00:10.000Z')).record?.decision).toBe('comment')
    } finally {
      again.close()
    }
  })
})
