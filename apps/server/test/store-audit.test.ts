import { describe, expect, it } from 'vitest'

import { RunStoreAuditSink } from '../src/store-audit.js'
import { MemoryRunStore } from '../src/store/index.js'

const run = {
  id: 'run-1',
  ownerId: 'u1',
  status: 'Running' as const,
  input: '查报警',
  createdAt: '2026-11-30T00:00:00.000Z',
}

describe('RunStoreAuditSink', () => {
  it('把审计事件写入工具调用表', async () => {
    const store = new MemoryRunStore()
    await store.create(run)
    const sink = new RunStoreAuditSink(store)

    await sink.write({
      id: 'audit-1',
      at: '2026-11-30T00:00:01.000Z',
      actorId: 'u1',
      actorName: 'alice',
      taskId: 'run-1',
      tool: 'alarm.query',
      riskLevel: 'R0',
      ok: true,
      inputHash: 'abcd',
      elapsedMs: 12,
      stepIndex: 1,
      purpose: 'unknown',
    })

    expect(await store.toolInvocations('run-1')).toEqual([
      {
        id: 'audit-1',
        runId: 'run-1',
        taskId: 'run-1',
        stepIndex: 1,
        purpose: 'unknown',
        capset: undefined,
        capsetVersion: undefined,
        tool: 'alarm.query',
        argsHash: 'abcd',
        ok: true,
        code: undefined,
        actorId: 'u1',
        actorName: 'alice',
        riskLevel: 'R0',
        reason: undefined,
        httpStatus: undefined,
        elapsedMs: 12,
        createdAt: '2026-11-30T00:00:01.000Z',
      },
    ])
  })
})
