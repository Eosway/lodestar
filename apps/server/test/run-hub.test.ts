import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { RunHub } from '../src/run-hub.js'
import { MemoryRunStore, type RunRecord } from '../src/store/index.js'

const owner = { id: 'u1', name: 'alice' }

function envelope(seq: number, type: SseEnvelope['type'], payload: unknown): SseEnvelope {
  return { v: 1, runId: 'run-1', seq, type, at: new Date().toISOString(), payload }
}

async function waitForStatus(store: MemoryRunStore, runId: string, status: RunRecord['status']): Promise<RunRecord> {
  const deadline = Date.now() + 1000
  while (Date.now() < deadline) {
    const run = await store.get(runId)
    if (run?.status === status) return run
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待状态超时：${status}`)
}

describe('RunHub persistence', () => {
  it('持久化 run、事件并完成状态迁移', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
    })

    const run = await waitForStatus(store, 'run-1', 'Completed')
    expect(run.ownerId).toBe('u1')
    expect(run.ownerName).toBe('alice')
    expect(run.startedAt).toBeTypeOf('string')
    expect(run.endedAt).toBeTypeOf('string')
    expect((await store.events('run-1')).map((event) => event.seq)).toEqual([1, 2])
    expect(hub.has('run-1')).toBe(false)
  })

  it('失败时采用最后一次失败工具调用的错误码', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async (_input, emit) => {
      await store.appendToolInvocation({
        id: 'audit-1',
        runId: 'run-1',
        tool: 'alarm.search',
        argsHash: 'hash',
        ok: false,
        code: 'UPSTREAM_UNAUTHORIZED',
        elapsedMs: 10,
        createdAt: new Date().toISOString(),
      })
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'failed' }))
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('UPSTREAM_UNAUTHORIZED')
  })

  it('没有工具调用记录时错误码退回 INTERNAL', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async () => {
      throw new Error('boom')
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('INTERNAL')
  })

  it('从 RunStore 补发不在本进程的已完成 run', async () => {
    const store = new MemoryRunStore()
    await store.create({
      id: 'run-1',
      ownerId: 'u1',
      ownerName: 'alice',
      status: 'Completed',
      input: '查报警',
      createdAt: '2026-11-30T00:00:00.000Z',
      endedAt: '2026-11-30T00:00:01.000Z',
    })
    await store.appendEvent({ runId: 'run-1', seq: 1, type: 'run.start', at: '2026-11-30T00:00:00.000Z', payload: {} })
    await store.appendEvent({ runId: 'run-1', seq: 2, type: 'run.end', at: '2026-11-30T00:00:01.000Z', payload: { status: 'completed' } })

    const hub = new RunHub({ store })
    const subscription = await hub.subscribe('run-1', 'u1', 1)

    expect(subscription?.done).toBe(true)
    expect(subscription?.replay.map((event) => event.seq)).toEqual([2])
  })

  it('任务抛错时写入失败状态和错误事件', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async () => {
      throw new Error('boom')
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('INTERNAL')
    expect((await store.events('run-1')).map((event) => event.type)).toEqual(['error', 'run.end'])
  })

  it('事件写入失败也落 Failed，且不产生未处理异常', async () => {
    class FailingStore extends MemoryRunStore {
      override async appendEvent(): Promise<void> {
        throw new Error('disk full')
      }
    }

    const store = new FailingStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async (_input, emit) => {
      emit(envelope(1, 'run.start', {}))
      emit(envelope(2, 'run.end', { status: 'completed' }))
    })

    expect((await waitForStatus(store, 'run-1', 'Failed')).errorCode).toBe('INTERNAL')
  })

  it('暴露运行中的实时状态，结束后清空', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    let seen: string | undefined

    await hub.start('run-1', '查报警', owner, async (_input, emit) => {
      seen = hub.status('run-1')
      emit(envelope(1, 'run.end', { status: 'completed' }))
    })

    const started = Date.now() + 1000
    while (Date.now() < started && seen === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(seen).toBe('Running')

    await waitForStatus(store, 'run-1', 'Completed')

    const deadline = Date.now() + 1000
    while (Date.now() < deadline && hub.status('run-1') !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(hub.status('run-1')).toBeUndefined()
  })

  it('取消运行中的 run 落到 Cancelled', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start(
      'run-1',
      '查报警',
      owner,
      (_input, emit, signal) =>
        new Promise<void>((resolve) => {
          emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
          signal.addEventListener(
            'abort',
            () => {
              emit(envelope(2, 'run.end', { status: 'cancelled' }))
              resolve()
            },
            { once: true }
          )
        })
    )

    await waitForStatus(store, 'run-1', 'Running')
    expect(await hub.cancel('run-1', 'u1')).toBe('accepted')

    const run = await waitForStatus(store, 'run-1', 'Cancelled')
    expect(run.status).toBe('Cancelled')
    expect((await store.events('run-1')).map((event) => event.type)).toEqual(['run.start', 'run.end'])
  })

  it('他人不能取消，已结束的 run 返回 finished', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.end', { status: 'completed' }))
      return Promise.resolve()
    })
    await waitForStatus(store, 'run-1', 'Completed')

    expect(await hub.cancel('run-1', 'u2')).toBe('not_found')
    expect(await hub.cancel('run-1', 'u1')).toBe('finished')
  })

  it('超过墙钟上限后落到 Failed 且错误码为 TIMEOUT', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start(
      'run-1',
      '查报警',
      owner,
      (_input, _emit, signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
      {
        timeoutMs: 20,
      }
    )

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('TIMEOUT')
  })

  it('启动对账把遗留非终态 run 收敛为 Failed', async () => {
    const store = new MemoryRunStore()
    await store.create({
      id: 'run-1',
      ownerId: 'u1',
      status: 'Running',
      input: '查报警',
      createdAt: '2026-11-30T00:00:00.000Z',
    })

    const hub = new RunHub({ store })
    await hub.reconcile()

    expect((await store.get('run-1'))?.status).toBe('Failed')
  })
})
