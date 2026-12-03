import { describe, expect, it } from 'vitest'

import { MemoryRunStore } from '../src/store/index.js'

const run = {
  id: 'run-1',
  taskId: 'run-1',
  ownerId: 'u1',
  ownerName: 'alice',
  status: 'Created' as const,
  input: '查报警',
  createdAt: '2026-11-30T00:00:00.000Z',
}

describe('MemoryRunStore', () => {
  it('创建、读取并按 owner/status 过滤', async () => {
    const store = new MemoryRunStore()
    await store.create(run)
    await store.create({ ...run, id: 'run-2', ownerId: 'u2', status: 'Running' })

    expect(await store.get('run-1')).toEqual(run)
    expect((await store.list({ ownerId: 'u1' })).map((item) => item.id)).toEqual(['run-1'])
    expect((await store.list({ status: 'Running' })).map((item) => item.id)).toEqual(['run-2'])
  })

  it('更新状态并保留 patch 字段', async () => {
    const store = new MemoryRunStore()
    await store.create(run)

    await store.updateStatus('run-1', 'Running', { startedAt: '2026-11-30T00:00:01.000Z' })

    // `updateStatus` 不回读（见 `RunStore.updateStatus` 契约），需要结果就自己再读一次。
    const next = await store.get('run-1')
    expect(next?.status).toBe('Running')
    expect(next?.startedAt).toBe('2026-11-30T00:00:01.000Z')
  })

  it('事件按 seq 过滤且拒绝重复 seq', async () => {
    const store = new MemoryRunStore()
    await store.create(run)
    await store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })
    await store.appendEvent({ runId: 'run-1', seq: 2, type: 'run.end', at: run.createdAt, payload: { status: 'completed' } })

    expect((await store.events('run-1', 1)).map((event) => event.seq)).toEqual([2])
    await expect(store.appendEvent({ runId: 'run-1', seq: 2, type: 'run.end', at: run.createdAt, payload: {} })).rejects.toThrow('事件 seq 重复')
  })

  it('保存工具调用记录', async () => {
    const store = new MemoryRunStore()
    await store.create(run)
    await store.appendToolInvocation({
      id: 'audit-1',
      runId: 'run-1',
      stepIndex: 1,
      tool: 'alarm.query',
      argsHash: 'abcd',
      ok: true,
      elapsedMs: 12,
      createdAt: run.createdAt,
    })

    expect(await store.toolInvocations('run-1')).toHaveLength(1)
  })

  it('终态只写一次，第二次 finalize 不生效', async () => {
    const store = new MemoryRunStore()
    await store.create(run)

    expect(await store.finalize('run-1', 'Completed', { endedAt: run.createdAt })).toBe(true)
    expect(await store.finalize('run-1', 'Cancelled', { endedAt: run.createdAt })).toBe(false)
    expect((await store.get('run-1'))?.status).toBe('Completed')
  })
})
