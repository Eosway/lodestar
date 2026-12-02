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
