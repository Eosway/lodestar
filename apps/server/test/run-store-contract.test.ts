import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { Item } from '@eosway/lodestar-spec'

import { MemoryRunStore, RunAlreadyTerminalError, SqliteRunStore, type RunStore } from '../src/store/index.js'

interface StoreHandle {
  readonly store: RunStore
  close(): void
}

const tempDirs: string[] = []

async function sqliteHandle(): Promise<StoreHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-contract-'))
  tempDirs.push(dir)
  const store = new SqliteRunStore(join(dir, 'runs.db'))
  return { store, close: () => store.close() }
}

/** 同一组断言跑两个实现：语义分裂会立刻暴露。 */
const implementations: ReadonlyArray<readonly [string, () => Promise<StoreHandle>]> = [
  ['MemoryRunStore', () => Promise.resolve({ store: new MemoryRunStore(), close: () => {} })],
  ['SqliteRunStore', sqliteHandle],
]

const base = {
  id: 'run-1',
  taskId: 'run-1',
  ownerId: 'u1',
  ownerName: 'alice',
  input: '查报警',
  createdAt: '2026-11-30T00:00:00.000Z',
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe.each(implementations)('%s 的 updateStatus 契约', (_name, make) => {
  it('a terminal run cannot roll back: it throws a distinguishable RunAlreadyTerminalError and the stored status is untouched', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      expect(await store.finalize('run-1', 'Completed', { endedAt: 'KEEP', errorCode: 'UPSTREAM_UNAUTHORIZED' })).toBe(true)

      const failure = await store.updateStatus('run-1', 'Running').catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(RunAlreadyTerminalError)
      expect((failure as RunAlreadyTerminalError).code).toBe('RUN_ALREADY_TERMINAL')

      const saved = await store.get('run-1')
      expect(saved?.status).toBe('Completed')
      expect(saved?.endedAt).toBe('KEEP')
      expect(saved?.errorCode).toBe('UPSTREAM_UNAUTHORIZED')
    } finally {
      close()
    }
  })

  it('a missing run throws run-not-found, distinguishably from already-terminal', async () => {
    const { store, close } = await make()
    try {
      await expect(store.updateStatus('missing', 'Running')).rejects.toThrow('run 不存在')
    } finally {
      close()
    }
  })

  it('non-terminal transitions work as before and omitted patch fields keep their values', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Created' })

      // `updateStatus` 返回 void：写入成功后由用例自己再读一次来断言结果。
      await store.updateStatus('run-1', 'Running', { startedAt: '2026-11-30T00:00:01.000Z' })
      const updated = await store.get('run-1')
      expect(updated?.status).toBe('Running')
      expect(updated?.startedAt).toBe('2026-11-30T00:00:01.000Z')

      await store.updateStatus('run-1', 'Verifying')
      expect((await store.get('run-1'))?.startedAt).toBe('2026-11-30T00:00:01.000Z')
    } finally {
      close()
    }
  })
})

describe.each(implementations)('%s 的 finalize 契约', (_name, make) => {
  it('omitted patch fields keep their values instead of being cleared', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running', endedAt: 'KEEP', errorCode: 'UPSTREAM_UNAUTHORIZED' })

      expect(await store.finalize('run-1', 'Completed', {})).toBe(true)

      const saved = await store.get('run-1')
      expect(saved?.status).toBe('Completed')
      expect(saved?.endedAt).toBe('KEEP')
      expect(saved?.errorCode).toBe('UPSTREAM_UNAUTHORIZED')
    } finally {
      close()
    }
  })

  it('an already-written terminal state returns false while a missing run throws', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })

      expect(await store.finalize('run-1', 'Completed', { endedAt: base.createdAt })).toBe(true)
      expect(await store.finalize('run-1', 'Cancelled', { endedAt: base.createdAt })).toBe(false)
      await expect(store.finalize('missing', 'Failed', {})).rejects.toThrow('run 不存在')
    } finally {
      close()
    }
  })

  it('audit paging returns total and items from one snapshot, where total is the unpaged count', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Completed' })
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

      const filtered = await store.invocationsPage('run-1', { ok: true, offset: 1 })
      expect(filtered.items.map((item) => item.id)).toEqual(['c'])
      expect(filtered.total).toBe(2)

      expect(await store.invocationsPage('run-1', { tool: 'none' })).toEqual({ items: [], total: 0 })
    } finally {
      close()
    }
  })
})

/** 归档候选集：两个终态各一条（含事件）、一条更晚的终态、一条非终态。 */
async function seedPruneFixtures(store: RunStore): Promise<void> {
  await store.create({ ...base, id: 'done', taskId: 'done', status: 'Completed', createdAt: '2026-01-01T00:00:00.000Z' })
  await store.create({ ...base, id: 'failed', taskId: 'failed', status: 'Failed', createdAt: '2026-02-01T00:00:00.000Z' })
  await store.create({ ...base, id: 'running', taskId: 'running', status: 'Running', createdAt: '2026-01-01T00:00:00.000Z' })
  await store.create({ ...base, id: 'fresh', taskId: 'fresh', status: 'Completed', createdAt: '2026-12-01T00:00:00.000Z' })

  for (const [id, count] of [
    ['done', 2],
    ['failed', 1],
    ['running', 1],
    ['fresh', 1],
  ] as const) {
    for (let seq = 1; seq <= count; seq += 1) {
      await store.appendEvent({ runId: id, seq, type: 'run.start', at: '2026-01-01T00:00:00.000Z', payload: {} })
    }
  }

  await store.appendToolInvocation({
    id: 'inv-done',
    runId: 'done',
    stepIndex: 1,
    tool: 'alarm.search',
    argsHash: 'h',
    ok: true,
    elapsedMs: 1,
    createdAt: '2026-01-01T00:00:01.000Z',
  })
}

describe.each(implementations)('%s 的 prune 契约', (_name, make) => {
  it('prunePlan counts only terminal, unarchived runs and their events', async () => {
    const { store, close } = await make()
    try {
      await seedPruneFixtures(store)

      expect(await store.prunePlan('2026-06-01T00:00:00.000Z')).toEqual({
        runs: 2,
        events: 3,
        byStatus: { Completed: 1, Failed: 1 },
        activeRuns: [],
      })
    } finally {
      close()
    }
  })

  it('the default prune archives only terminal runs, keeping the run row and invocation records while clearing events', async () => {
    const { store, close } = await make()
    try {
      await seedPruneFixtures(store)

      expect(await store.prune('2026-06-01T00:00:00.000Z')).toEqual({ archivedRuns: 2, deletedEvents: 3 })

      expect((await store.get('done'))?.archivedAt).toBeTypeOf('string')
      expect((await store.get('fresh'))?.archivedAt).toBeUndefined()
      // 非终态 run 默认不动：它可能还在跑。
      expect((await store.get('running'))?.archivedAt).toBeUndefined()

      expect(await store.events('done')).toEqual([])
      expect(await store.countInvocations('done')).toBe(1)
      expect((await store.list({ ownerId: 'u1' })).map((item) => item.id).sort()).toEqual(['fresh', 'running'])
      expect((await store.list({ ownerId: 'u1', includeArchived: true })).map((item) => item.id).sort()).toEqual(['done', 'failed', 'fresh', 'running'])

      // 幂等：已经归档的不再进候选集。
      expect(await store.prune('2026-06-01T00:00:00.000Z')).toEqual({ archivedRuns: 0, deletedEvents: 0 })
    } finally {
      close()
    }
  })

  it('includeActive archives non-terminal runs too, and the plan lists them by id', async () => {
    const { store, close } = await make()
    try {
      await seedPruneFixtures(store)

      const plan = await store.prunePlan('2026-06-01T00:00:00.000Z', { includeActive: true })
      expect(plan.runs).toBe(3)
      expect(plan.events).toBe(4)
      expect(plan.byStatus).toEqual({ Completed: 1, Failed: 1, Running: 1 })
      expect(plan.activeRuns).toEqual([{ id: 'running', status: 'Running' }])

      expect(await store.prune('2026-06-01T00:00:00.000Z', { includeActive: true })).toEqual({ archivedRuns: 3, deletedEvents: 4 })
      expect((await store.get('running'))?.archivedAt).toBeTypeOf('string')
    } finally {
      close()
    }
  })

  it('the default prune leaves non-terminal run events alone, and the dry run count equals the real deletion count', async () => {
    const { store, close } = await make()
    try {
      await seedPruneFixtures(store)

      // 先来一次 include-active 清理：`running` 被归档，此时它是非终态。
      expect(await store.prune('2026-06-01T00:00:00.000Z', { includeActive: true })).toEqual({ archivedRuns: 3, deletedEvents: 4 })
      expect((await store.get('running'))?.archivedAt).toBeTypeOf('string')

      // 归档之后 hub 仍会写事件（`appendEvent` 不看 `archivedAt`）；`done` 又被补了两条残事件。
      await store.appendEvent({ runId: 'running', seq: 2, type: 'message.delta', at: '2026-01-01T00:00:01.000Z', payload: {} })
      await store.appendEvent({ runId: 'running', seq: 3, type: 'message.delta', at: '2026-01-01T00:00:02.000Z', payload: {} })
      await store.appendEvent({ runId: 'done', seq: 3, type: 'message.delta', at: '2026-01-01T00:00:01.000Z', payload: {} })
      await store.appendEvent({ runId: 'done', seq: 4, type: 'message.delta', at: '2026-01-01T00:00:02.000Z', payload: {} })

      // 默认 dry-run：非终态 run 的事件不计入，所以只看见 `done` 的 2 条残事件。
      const plan = await store.prunePlan('2026-06-01T00:00:00.000Z')
      expect(plan.runs).toBe(0)
      expect(plan.events).toBe(2)

      const result = await store.prune('2026-06-01T00:00:00.000Z')
      expect(result).toEqual({ archivedRuns: 0, deletedEvents: plan.events })

      // `done` 的残事件被补删，`running` 的 2 条事件原样留着。
      expect(await store.events('done')).toEqual([])
      expect((await store.events('running')).map((event) => event.seq)).toEqual([2, 3])
    } finally {
      close()
    }
  })

  it('nonTerminal lists only runs not yet settled, archived ones included', async () => {
    const { store, close } = await make()
    try {
      await seedPruneFixtures(store)
      expect((await store.list({ nonTerminal: true, includeArchived: true })).map((item) => item.id)).toEqual(['running'])

      // 归档后默认列表看不到它，但 reconcile 要的正是「已归档且没收口」这一批。
      expect(await store.prune('2026-06-01T00:00:00.000Z', { includeActive: true })).toEqual({ archivedRuns: 3, deletedEvents: 4 })
      expect(await store.list({ nonTerminal: true })).toEqual([])
      expect((await store.list({ nonTerminal: true, includeArchived: true })).map((item) => item.id)).toEqual(['running'])
    } finally {
      close()
    }
  })

  it('excludeIds filters in the query, so excluded runs do not consume the page window', async () => {
    const { store, close } = await make()
    try {
      // 三条非终态，按创建时间从新到旧排：newest、middle、oldest。
      await store.create({ ...base, id: 'newest', taskId: 'newest', status: 'Running', createdAt: '2026-11-30T00:00:03.000Z' })
      await store.create({ ...base, id: 'middle', taskId: 'middle', status: 'Running', createdAt: '2026-11-30T00:00:02.000Z' })
      await store.create({ ...base, id: 'oldest', taskId: 'oldest', status: 'Running', createdAt: '2026-11-30T00:00:01.000Z' })

      expect((await store.list({ nonTerminal: true })).map((item) => item.id)).toEqual(['newest', 'middle', 'oldest'])

      // 排除走 WHERE：limit=1 时拿到的是「排除之后的第一条」，而不是「第一条被跳过、这页空着」。
      expect((await store.list({ nonTerminal: true, excludeIds: ['newest', 'middle'], limit: 1 })).map((item) => item.id)).toEqual(['oldest'])
      // 排除空数组 = 不排除（与缺省同义），免得调用方为「这一轮没有在飞的 run」写特例。
      expect((await store.list({ nonTerminal: true, excludeIds: [] })).map((item) => item.id)).toEqual(['newest', 'middle', 'oldest'])
      // 全排除就是空列表：这是 reconcile「只剩自己在跑」时的正常返回。
      expect(await store.list({ nonTerminal: true, excludeIds: ['newest', 'middle', 'oldest'] })).toEqual([])
    } finally {
      close()
    }
  })
})

describe.each(implementations)('%s 的审计载荷契约', (_name, make) => {
  it('input and output payloads round-trip unchanged and an undeclared payload stays undefined', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Completed' })

      const inputPayload = { value: { payload: { account: 'alice', access_token: '***' } }, truncated: false }
      const outputPayload = { mode: 'summary' as const, value: { keys: ['code', 'data'], bytes: 42 }, truncated: false }

      await store.appendToolInvocation({
        id: 'audit-with',
        runId: 'run-1',
        stepIndex: 1,
        tool: 'alarm.query',
        argsHash: 'abcd',
        ok: true,
        elapsedMs: 1,
        createdAt: base.createdAt,
        inputPayload,
        outputPayload,
      })
      await store.appendToolInvocation({
        id: 'audit-without',
        runId: 'run-1',
        stepIndex: 2,
        tool: 'alarm.query',
        argsHash: 'ef01',
        ok: true,
        elapsedMs: 1,
        createdAt: '2026-11-30T00:00:02.000Z',
      })

      const rows = await store.toolInvocations('run-1')
      expect(rows.map((row) => row.inputPayload)).toEqual([inputPayload, undefined])
      expect(rows.map((row) => row.outputPayload)).toEqual([outputPayload, undefined])

      const page = await store.invocationsPage('run-1')
      expect(page.items.map((row) => row.inputPayload)).toEqual([inputPayload, undefined])
      expect(page.total).toBe(2)
    } finally {
      close()
    }
  })
})

describe.each(implementations)('%s 的审计次序契约', (_name, make) => {
  it('two rows in the same millisecond order by id, so paging with limit=1 yields the same entries', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Completed' })

      // 故意先插 audit-b 再插 audit-a，两行 createdAt 完全相同：
      // 只按 createdAt 排序时，内存实现的稳定排序会保持插入序（b 在前），
      // sqlite 按 (created_at, id) 排（a 在前）——差的不只是边界，而是返回的条目本身。
      for (const id of ['audit-b', 'audit-a']) {
        await store.appendToolInvocation({
          id,
          runId: 'run-1',
          stepIndex: 1,
          tool: 'alarm.query',
          argsHash: 'aaaa',
          ok: true,
          elapsedMs: 1,
          createdAt: base.createdAt,
        })
      }

      const first = await store.invocationsPage('run-1', { limit: 1 })
      const second = await store.invocationsPage('run-1', { limit: 1, offset: 1 })

      expect(first.items.map((item) => item.id)).toEqual(['audit-a'])
      expect(second.items.map((item) => item.id)).toEqual(['audit-b'])
      expect(first.total).toBe(2)
      expect(second.total).toBe(2)
      // 不分页的读法必须与分页拼出来的次序一致，否则「翻页」会重排。
      expect((await store.toolInvocations('run-1')).map((item) => item.id)).toEqual(['audit-a', 'audit-b'])
    } finally {
      close()
    }
  })
})

describe.each(implementations)('%s 的幂等键契约', (_name, make) => {
  it('two runs with the same owner and key cannot both be created: the second create rejects', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Created', idempotencyKey: 'key-1' })
      // 唯一性是 `(ownerId, idempotencyKey)`，不是 `idempotencyKey` 本身：换个人用同一个键应当允许。
      await expect(store.create({ ...base, id: 'run-2', taskId: 'run-2', status: 'Created', idempotencyKey: 'key-1' })).rejects.toThrow()

      await store.create({ ...base, id: 'run-3', taskId: 'run-3', ownerId: 'u2', ownerName: 'bob', status: 'Created', idempotencyKey: 'key-1' })
      expect((await store.findByIdempotencyKey('u1', 'key-1'))?.id).toBe('run-1')
      expect((await store.findByIdempotencyKey('u2', 'key-1'))?.id).toBe('run-3')
    } finally {
      close()
    }
  })

  it('a rejected second create leaves the first run intact', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Created', idempotencyKey: 'key-1' })
      await expect(store.create({ ...base, id: 'run-2', taskId: 'run-2', status: 'Created', idempotencyKey: 'key-1' })).rejects.toThrow()

      // 撞键那次不能把已有 run 的状态或归属改掉。
      expect(await store.get('run-1')).toMatchObject({ id: 'run-1', ownerId: 'u1', status: 'Created' })
      expect(await store.get('run-2')).toBeUndefined()
      expect((await store.findByIdempotencyKey('u1', 'key-1'))?.id).toBe('run-1')
    } finally {
      close()
    }
  })
})

describe.each(implementations)('%s 的确认记录契约', (_name, make) => {
  const record = (id: string, requestedAt: string) => ({
    id,
    runId: 'run-1',
    stepIndex: 1,
    tool: 'alarm.close',
    argsHash: 'aa01',
    actorId: 'u1',
    riskLevel: 'R2',
    summary: '关闭报警',
    requestedAt,
    expiresAt: '2026-11-30T00:02:00.000Z',
  })

  it('a new record is readable and stops being pending once decided', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))

      expect((await store.pendingConfirmationById('c-1'))?.stepIndex).toBe(1)
      expect(await store.listPendingConfirmations('run-1')).toHaveLength(1)

      const first = await store.decideConfirmation('c-1', 'confirm', '2026-11-30T00:00:05.000Z')
      expect(first.applied).toBe(true)
      expect(first.record?.decision).toBe('confirm')

      expect(await store.pendingConfirmationById('c-1')).toBeUndefined()
      expect(await store.listPendingConfirmations('run-1')).toEqual([])
    } finally {
      close()
    }
  })

  it('a confirmation is decided once: the second attempt returns applied=false with the first decision and no comment', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))
      // 第一次裁决落库后，第二次必须原样把第一次的结论带回来，而不是被新词覆盖。
      await store.decideConfirmation('c-1', 'reject', '2026-11-30T00:00:05.000Z')

      const second = await store.decideConfirmation('c-1', 'confirm', '2026-11-30T00:00:06.000Z')
      expect(second.applied).toBe(false)
      expect(second.record?.decision).toBe('reject')
      expect(Object.hasOwn(second.record ?? {}, 'comment')).toBe(false)
      expect(second.record?.decidedAt).toBe('2026-11-30T00:00:05.000Z')
    } finally {
      close()
    }
  })

  it('an unknown confirmation returns an empty record instead of silently succeeding', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      const result = await store.decideConfirmation('missing', 'confirm', '2026-11-30T00:00:05.000Z')
      expect(result.applied).toBe(false)
      expect(result.record).toBeUndefined()
    } finally {
      close()
    }
  })

  it('the list holds only undecided records, oldest request first', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation(record('c-2', '2026-11-30T00:00:03.000Z'))
      await store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))
      await store.decideConfirmation('c-2', 'expired', '2026-11-30T00:00:04.000Z')

      const pending = await store.listPendingConfirmations('run-1')
      expect(pending.map((item) => item.id)).toEqual(['c-1'])
    } finally {
      close()
    }
  })

  it('a token can be consumed once', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))
      await store.decideConfirmation('c-1', 'confirm', '2026-11-30T00:00:05.000Z')

      expect(await store.consumeConfirmation('c-1', '2026-11-30T00:00:06.000Z')).toBe(true)
      expect(await store.consumeConfirmation('c-1', '2026-11-30T00:00:07.000Z')).toBe(false)
    } finally {
      close()
    }
  })

  it('a confirmation cannot be attached to a missing run: both implementations throw', async () => {
    const { store, close } = await make()
    try {
      await expect(store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))).rejects.toThrow()
    } finally {
      close()
    }
  })

  it('the redacted args persist with the record and read back unchanged in both implementations', async () => {
    const { store, close } = await make()
    const argsRedacted = { items: [{ alarmId: 'A001' }], token: '***', nested: { deep: [1, 'two', null] } }
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation({ ...record('c-1', '2026-11-30T00:00:01.000Z'), argsRedacted })

      expect((await store.pendingConfirmationById('c-1'))?.argsRedacted).toEqual(argsRedacted)
      // 裁决后仍能读回来：崩溃恢复靠的是这条记录，不是内存里的 pending。
      await store.decideConfirmation('c-1', 'expired', '2026-11-30T00:00:09.000Z')
      const after = await store.decideConfirmation('c-1', 'confirm', '2026-11-30T00:00:10.000Z')
      expect(after.record?.argsRedacted).toEqual(argsRedacted)
    } finally {
      close()
    }
  })

  it('without redacted args the read-back is undefined, never a fabricated empty object', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))
      expect((await store.pendingConfirmationById('c-1'))?.argsRedacted).toBeUndefined()
    } finally {
      close()
    }
  })
})

/**
 * 契约要跑在两个实现上才有意义：只写一个，语义分裂不会有人发现。
 * 上面 `describe.each` 的名单是唯一的实现清单，少一行就少跑一半用例——这条守着它。
 */
describe('契约覆盖范围', () => {
  it('both store implementations are covered, so a divergence cannot hide in the untested one', () => {
    expect(implementations.map(([name]) => name)).toEqual(['MemoryRunStore', 'SqliteRunStore'])
  })
})

describe.each(implementations)('%s 的会话契约', (_name, make) => {
  const conversation = { id: 'conv-1', actorId: 'u1', title: '查报警', createdAt: '2026-11-30T00:00:00.000Z' }

  it('a conversation round-trips from create to get, and an unknown id reads back as undefined', async () => {
    const { store, close } = await make()
    try {
      await store.createConversation(conversation)
      expect(await store.getConversation('conv-1')).toEqual(conversation)
      expect(await store.getConversation('missing')).toBeUndefined()
    } finally {
      close()
    }
  })

  it('an optional title absent from the record stays undefined on read-back', async () => {
    const { store, close } = await make()
    try {
      await store.createConversation({ id: 'conv-1', actorId: 'u1', createdAt: '2026-11-30T00:00:00.000Z' })
      expect((await store.getConversation('conv-1'))?.title).toBeUndefined()
    } finally {
      close()
    }
  })

  it('a duplicate conversation id is rejected instead of silently overwritten', async () => {
    const { store, close } = await make()
    try {
      await store.createConversation(conversation)
      await expect(store.createConversation({ ...conversation, title: '另一个标题' })).rejects.toThrow()
      expect((await store.getConversation('conv-1'))?.title).toBe('查报警')
    } finally {
      close()
    }
  })

  it('listConversations filters by actor, orders newest first, and hides archived ones unless asked', async () => {
    const { store, close } = await make()
    try {
      await store.createConversation({ id: 'conv-1', actorId: 'u1', createdAt: '2026-11-30T00:00:00.000Z' })
      await store.createConversation({ id: 'conv-2', actorId: 'u2', createdAt: '2026-11-30T00:00:01.000Z' })
      await store.createConversation({ id: 'conv-3', actorId: 'u1', createdAt: '2026-11-30T00:00:02.000Z', archivedAt: '2026-11-30T00:00:03.000Z' })

      expect((await store.listConversations({ actorId: 'u1' })).map((item) => item.id)).toEqual(['conv-1'])
      expect((await store.listConversations({ actorId: 'u1', includeArchived: true })).map((item) => item.id)).toEqual(['conv-3', 'conv-1'])
      expect((await store.listConversations({ actorId: 'u2' })).map((item) => item.id)).toEqual(['conv-2'])
      // limit 从过滤之后算：别人的会话不能占掉本人的窗口。
      expect(await store.listConversations({ limit: 1 })).toHaveLength(1)
    } finally {
      close()
    }
  })

  it('appendMessages assigns consecutive seq from 1 and returns exactly what was written', async () => {
    const { store, close } = await make()
    try {
      await store.createConversation(conversation)

      const first = await store.appendMessages('conv-1', [
        { role: 'user', content: '查 A 区报警', runId: 'run-1', createdAt: '2026-11-30T00:00:01.000Z' },
        { role: 'assistant', content: 'A 区 3 条', runId: 'run-1', createdAt: '2026-11-30T00:00:02.000Z' },
      ])
      expect(first.map((message) => message.seq)).toEqual([1, 2])

      const second = await store.appendMessages('conv-1', [{ role: 'user', content: '只看严重', runId: 'run-2', createdAt: '2026-11-30T00:00:03.000Z' }])
      // 跨调用连续：第二轮从 3 接上，不是又从 1 开始。
      expect(second.map((message) => message.seq)).toEqual([3])

      expect((await store.conversationMessages('conv-1')).map((message) => message.content)).toEqual(['查 A 区报警', 'A 区 3 条', '只看严重'])
    } finally {
      close()
    }
  })

  it('messages cannot be attached to a missing conversation', async () => {
    const { store, close } = await make()
    try {
      await expect(store.appendMessages('conv-missing', [{ role: 'user', content: 'hi', createdAt: '2026-11-30T00:00:00.000Z' }])).rejects.toThrow('会话不存在')
    } finally {
      close()
    }
  })

  it('conversationMessages honors afterSeq and limit', async () => {
    const { store, close } = await make()
    try {
      await store.createConversation(conversation)
      await store.appendMessages(
        'conv-1',
        [1, 2, 3].map((index) => ({ role: 'user' as const, content: `第 ${index} 句`, createdAt: `2026-11-30T00:00:0${index}.000Z` }))
      )

      expect((await store.conversationMessages('conv-1', 1)).map((message) => message.seq)).toEqual([2, 3])
      expect((await store.conversationMessages('conv-1', 0, 2)).map((message) => message.seq)).toEqual([1, 2])
      expect(await store.conversationMessages('conv-1', 3)).toEqual([])
    } finally {
      close()
    }
  })

  it('a conversation holds at most one non-terminal run, and the slot frees up once it is finalized', async () => {
    const { store, close } = await make()
    try {
      await store.createConversation(conversation)
      await store.create({ ...base, id: 'run-1', taskId: 'run-1', status: 'Running', conversationId: 'conv-1' })

      // 判定与写入必须在同一条语句（或同一段同步代码）里：两次并发创建只会成一个。
      await expect(store.create({ ...base, id: 'run-2', taskId: 'run-2', status: 'Created', conversationId: 'conv-1' })).rejects.toThrow()
      expect((await store.findActiveRunByConversation('conv-1'))?.id).toBe('run-1')

      await store.finalize('run-1', 'Completed', { endedAt: '2026-11-30T00:00:05.000Z' })
      expect(await store.findActiveRunByConversation('conv-1')).toBeUndefined()

      await store.create({ ...base, id: 'run-3', taskId: 'run-3', status: 'Created', conversationId: 'conv-1' })
      expect((await store.findActiveRunByConversation('conv-1'))?.id).toBe('run-3')
      // run 侧也记着会话：`POST /runs` 之后要能从这里读出它属于哪一轮对话。
      expect((await store.get('run-3'))?.conversationId).toBe('conv-1')
    } finally {
      close()
    }
  })

  it('a run without a conversation neither occupies a slot nor creates a conversation row', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, id: 'run-1', taskId: 'run-1', status: 'Running' })
      await store.create({ ...base, id: 'run-2', taskId: 'run-2', status: 'Running' })

      expect((await store.get('run-1'))?.conversationId).toBeUndefined()
      expect(await store.listConversations()).toEqual([])
      expect(await store.findActiveRunByConversation('conv-1')).toBeUndefined()
    } finally {
      close()
    }
  })
})

/** 条目夹具：契约层只关心「同一夹具两个实现给同一个答案」。 */
function itemFixture(overrides: Partial<Item> = {}): Item {
  return {
    id: 'msg_1',
    conversation_id: 'conv-1',
    run_id: 'run-1',
    seq: 1,
    type: 'message',
    role: 'user',
    call_id: null,
    payload: { content: '查报警' },
    created_at: 1_700_000_000_000,
    completed_at: null,
    approval_status: null,
    approval_expires_at: null,
    approval_decided_at: null,
    approval_decided_by: null,
    ...overrides,
  }
}

describe.each(implementations)('%s 的 items 契约', (_name, make) => {
  it('appendItem is idempotent on the call_id uniqueness: the second output with the same call_id returns false', async () => {
    const { store, close } = await make()
    try {
      const first = itemFixture({ id: 'fco_1', type: 'function_call_output', role: null, call_id: 'call-1', payload: { output: '{}', is_error: false } })
      const second = itemFixture({
        id: 'fco_2',
        type: 'function_call_output',
        role: null,
        call_id: 'call-1',
        seq: 2,
        payload: { output: '{}', is_error: false },
      })

      expect(await store.appendItem(first)).toBe(true)
      expect(await store.appendItem(second)).toBe(false)
      expect((await store.items('conv-1')).map((item) => item.id)).toEqual(['fco_1'])
      // 不同 call_id 当然要能进。
      expect(await store.appendItem({ ...second, call_id: 'call-2' })).toBe(true)
      expect(await store.items('conv-1')).toHaveLength(2)
    } finally {
      close()
    }
  })

  it('appendItem also refuses a duplicate id (the primary key), returning false instead of throwing', async () => {
    const { store, close } = await make()
    try {
      expect(await store.appendItem(itemFixture())).toBe(true)
      expect(await store.appendItem(itemFixture({ seq: 2, payload: { content: '另一句' } }))).toBe(false)
      expect(await store.items('conv-1')).toHaveLength(1)
    } finally {
      close()
    }
  })

  it('reads back in seq order with cursor, type filter and page size, and itemById stays inside the conversation', async () => {
    const { store, close } = await make()
    try {
      await store.appendItem(itemFixture({ id: 'msg_1', seq: 1 }))
      await store.appendItem(
        itemFixture({ id: 'fc_1', seq: 2, type: 'function_call', role: null, call_id: 'call-1', payload: { name: 'alarm.query', arguments: '{"level":"高"}' } })
      )
      await store.appendItem(itemFixture({ id: 'msg_3', seq: 3, role: 'assistant', payload: { content: '好了' } }))

      expect((await store.items('conv-1')).map((item) => item.id)).toEqual(['msg_1', 'fc_1', 'msg_3'])
      expect((await store.items('conv-1', { afterSeq: 1 })).map((item) => item.id)).toEqual(['fc_1', 'msg_3'])
      expect((await store.items('conv-1', { types: ['function_call'] })).map((item) => item.id)).toEqual(['fc_1'])
      expect((await store.items('conv-1', { limit: 1 })).map((item) => item.id)).toEqual(['msg_1'])

      const call = await store.itemById('conv-1', 'fc_1')
      expect(call?.payload).toEqual({ name: 'alarm.query', arguments: '{"level":"高"}' })
      expect(await store.itemById('conv-2', 'fc_1')).toBeUndefined()
    } finally {
      close()
    }
  })

  it('pendingApprovalCount counts only the pending approval rows', async () => {
    const { store, close } = await make()
    try {
      await store.appendItem(
        itemFixture({ id: 'fc_1', type: 'function_call', role: null, call_id: 'call-1', payload: { name: 'a', arguments: '{}' }, approval_status: 'pending' })
      )
      await store.appendItem(
        itemFixture({
          id: 'fc_2',
          type: 'function_call',
          role: null,
          call_id: 'call-2',
          seq: 2,
          payload: { name: 'b', arguments: '{}' },
          approval_status: 'rejected',
        })
      )

      expect(await store.pendingApprovalCount('conv-1')).toBe(1)
      expect(await store.pendingApprovalCount('conv-2')).toBe(0)
    } finally {
      close()
    }
  })
})
