import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { SqliteRunStore } from '../src/store/index.js'

const dirs: string[] = []

async function databasePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-sqlite-'))
  dirs.push(dir)
  return join(dir, 'runs.db')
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
  it('创建、过滤与更新状态', async () => {
    const store = new SqliteRunStore(await databasePath())
    await store.create(run)
    await store.create({ ...run, id: 'run-2', ownerId: 'u2', status: 'Running' })

    expect(await store.get('run-1')).toEqual(run)
    expect((await store.list({ ownerId: 'u1' })).map((item) => item.id)).toEqual(['run-1'])
    expect((await store.list({ status: 'Running' })).map((item) => item.id)).toEqual(['run-2'])

    const next = await store.updateStatus('run-1', 'Running', { startedAt: '2026-11-30T00:00:01.000Z' })
    expect(next.status).toBe('Running')
    expect((await store.get('run-1'))?.startedAt).toBe('2026-11-30T00:00:01.000Z')

    store.close()
  })

  it('关闭后重新打开仍能读取事件与工具调用', async () => {
    const path = await databasePath()
    const first = new SqliteRunStore(path)
    await first.create(run)
    await first.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: { actor: 'u1' } })
    await first.appendToolInvocation({
      id: 'audit-1',
      runId: 'run-1',
      taskId: 'task-1',
      stepIndex: 1,
      purpose: 'unknown',
      capset: 'water-alarm',
      capsetVersion: '0.1.0',
      tool: 'alarm.query',
      argsHash: 'abcd',
      ok: true,
      elapsedMs: 12,
      createdAt: run.createdAt,
    })
    first.close()

    const second = new SqliteRunStore(path)
    expect((await second.events('run-1')).map((event) => event.seq)).toEqual([1])
    expect(await second.toolInvocations('run-1')).toHaveLength(1)
    second.close()
  })

  it('事件分页与工具调用过滤', async () => {
    const store = new SqliteRunStore(await databasePath())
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

    store.close()
  })

  it('幂等键按 owner 唯一并可回查', async () => {
    const store = new SqliteRunStore(await databasePath())
    await store.create({ ...run, id: 'run-1', taskId: 'run-1', idempotencyKey: 'idem-1' })

    expect((await store.findByIdempotencyKey('u1', 'idem-1'))?.id).toBe('run-1')
    expect(await store.findByIdempotencyKey('u2', 'idem-1')).toBeUndefined()
    expect(await store.findByIdempotencyKey('u1', 'other')).toBeUndefined()

    await expect(store.create({ ...run, id: 'run-2', taskId: 'run-2', idempotencyKey: 'idem-1' })).rejects.toThrow()

    store.close()
  })

  it('prune 删除截止时间之前的 run 与子记录', async () => {
    const store = new SqliteRunStore(await databasePath())
    await store.create({ ...run, id: 'old', taskId: 'old', createdAt: '2026-01-01T00:00:00.000Z' })
    await store.create({ ...run, id: 'new', taskId: 'new', createdAt: '2026-12-01T00:00:00.000Z' })
    await store.appendEvent({ runId: 'old', seq: 1, type: 'run.start', at: '2026-01-01T00:00:00.000Z', payload: {} })

    expect(await store.prune('2026-06-01T00:00:00.000Z')).toBe(1)
    expect(await store.get('old')).toBeUndefined()
    expect(await store.events('old')).toEqual([])
    expect(await store.get('new')).toBeDefined()

    store.close()
  })

  it('拒绝重复事件 seq', async () => {
    const store = new SqliteRunStore(await databasePath())
    await store.create(run)
    await store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })

    await expect(store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })).rejects.toThrow()
    store.close()
  })
})
