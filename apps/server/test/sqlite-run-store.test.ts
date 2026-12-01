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

  it('拒绝重复事件 seq', async () => {
    const store = new SqliteRunStore(await databasePath())
    await store.create(run)
    await store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })

    await expect(store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: run.createdAt, payload: {} })).rejects.toThrow()
    store.close()
  })
})
