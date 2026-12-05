import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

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
  it('已终态的 run 不能被回退：抛可判别的 RunAlreadyTerminalError，库里状态不动', async () => {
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

  it('run 不存在时抛 run 不存在，与「已是终态」区分开', async () => {
    const { store, close } = await make()
    try {
      await expect(store.updateStatus('missing', 'Running')).rejects.toThrow('run 不存在')
    } finally {
      close()
    }
  })

  it('非终态之间照常迁移，未传的 patch 字段保持原值', async () => {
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
  it('未传的 patch 字段保持原值，不被清空', async () => {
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

  it('已写终态返回 false，run 不存在时抛错', async () => {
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

  it('审计分页的 total 与 items 同快照：total 是不分页时的条数', async () => {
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
  it('prunePlan 只统计终态且未归档的 run 与它们的事件', async () => {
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

  it('默认 prune 只归档终态：run 行与调用记录保留，事件清空', async () => {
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

  it('includeActive 才归档非终态 run，且计划里点名列出它们', async () => {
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

  it('默认 prune 不碰非终态 run 的事件，且 dry-run 报数等于实删数', async () => {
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

  it('nonTerminal 只列还没收口的 run，已归档的也算在内', async () => {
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

  it('excludeIds 在查询里就排除掉：被排除的 run 不占分页窗口', async () => {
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
  it('入参与输出载荷往返后形状一致，未声明的载荷保持 undefined', async () => {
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
  it('同一毫秒的两行按 id 定序，limit=1 逐页取出的条目本身一致', async () => {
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

  it('新建后取得到；裁决之后不再是「在等」', async () => {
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

  it('同一确认只裁决一次：第二次返回 applied=false，并带回第一次的结论与意见', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))
      await store.decideConfirmation('c-1', 'comment', '2026-11-30T00:00:05.000Z', '要同时派单')

      const second = await store.decideConfirmation('c-1', 'cancel', '2026-11-30T00:00:06.000Z')
      expect(second.applied).toBe(false)
      expect(second.record?.decision).toBe('comment')
      expect(second.record?.comment).toBe('要同时派单')
      expect(second.record?.decidedAt).toBe('2026-11-30T00:00:05.000Z')
    } finally {
      close()
    }
  })

  it('不存在的确认：裁决返回空记录，而不是静默成功', async () => {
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

  it('列表只列未裁决的，并按请求时间升序', async () => {
    const { store, close } = await make()
    try {
      await store.create({ ...base, status: 'Running' })
      await store.createConfirmation(record('c-2', '2026-11-30T00:00:03.000Z'))
      await store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))
      await store.decideConfirmation('c-2', 'cancel', '2026-11-30T00:00:04.000Z')

      const pending = await store.listPendingConfirmations('run-1')
      expect(pending.map((item) => item.id)).toEqual(['c-1'])
    } finally {
      close()
    }
  })

  it('令牌只能被消费一次', async () => {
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

  it('run 不存在时不能挂确认：两个实现都抛错', async () => {
    const { store, close } = await make()
    try {
      await expect(store.createConfirmation(record('c-1', '2026-11-30T00:00:01.000Z'))).rejects.toThrow()
    } finally {
      close()
    }
  })

  it('脱敏入参随记录落库并原样读回，两个实现同口径', async () => {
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

  it('没给脱敏入参时读回 undefined，不伪造空对象', async () => {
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
