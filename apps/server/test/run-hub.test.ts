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
})
