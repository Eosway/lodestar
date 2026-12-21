// 由 runtime-progress-server.test.ts 按 SSE 场景拆分（Phase 2H：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'
import { DeltaBus } from '../../../src/run/delta-bus.js'
import { openRuntimeStore } from '../../../src/store/index.js'

const ACTOR = 'actor_progress'

const OTHER = 'actor_progress_other'

const T0 = '2026-12-19T00:00:00.000Z'

const T1 = '2026-12-19T00:00:01.000Z'

const tempDirs: string[] = []

function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('v41-progress-server: real progress frames, host dispatch attempts, wake and backpressure', () => {
  it('notifies only after outer COMMIT, ignores ROLLBACK, and never loses a pre-wait event notification', async () => {
    const path = tempDbPath('v41-progress-wake')
    const committed: Array<{ actorId: string; runId: string; lastSeq: number }> = []
    const subscribed: Array<{ actorId: string; runId: string; lastSeq: number }> = []
    const store = openRuntimeStore(path, {
      onEventsCommitted: (actorId, runId, lastSeq) => committed.push({ actorId, runId, lastSeq }),
    })
    try {
      const unsubscribe = store.subscribeEventsCommitted?.((actorId, runId, lastSeq) => {
        subscribed.push({ actorId, runId, lastSeq })
      })
      store.createConversation(ACTOR, { id: 'conv_wake', title: '唤醒', createdAt: T0 })
      const created = store.createRun(ACTOR, { id: 'run_wake', conversationId: 'conv_wake', createdAt: T0 })
      expect(created.run.status).toBe('queued')
      expect(committed).toEqual([{ actorId: ACTOR, runId: 'run_wake', lastSeq: 1 }])
      expect(subscribed).toEqual([{ actorId: ACTOR, runId: 'run_wake', lastSeq: 1 }])
      const before = store.readRunEvents(ACTOR, 'run_wake', { afterSeq: 0, limit: 100 })
      expect(() =>
        store.applyToolBatch(ACTOR, 'run_wake', {
          operations: [
            {
              id: 'op_roll',
              runId: 'run_wake',
              toolName: 'ui.toast',
              toolKind: 'ui.notice',
              riskLevel: 'R0',
              status: 'ready',
              argsRaw: { text: '回滚' },
              createdAt: T0,
            },
          ],
          entries: [
            {
              draft: {
                id: 'entry_bad',
                conversationId: 'conv_wake',
                createdAt: T0,
                runId: 'run_wake',
                kind: 'tool_result',
                operationId: 'op_missing',
                status: 'succeeded',
                text: 'x',
                isError: false,
              },
            },
          ],
        })
      ).toThrow()
      expect(committed).toEqual([{ actorId: ACTOR, runId: 'run_wake', lastSeq: 1 }])
      expect(subscribed).toEqual([{ actorId: ACTOR, runId: 'run_wake', lastSeq: 1 }])
      const after = store.readRunEvents(ACTOR, 'run_wake', { afterSeq: 0, limit: 100 })
      expect(after.events).toEqual(before.events)
      expect(after.lastEventSeq).toBe(before.lastEventSeq)
      expect(store.listOperations(ACTOR, 'run_wake')).toHaveLength(0)
      store.updateRunStatus(ACTOR, 'run_wake', { status: 'running', at: T1 })
      expect(committed).toEqual([
        { actorId: ACTOR, runId: 'run_wake', lastSeq: 1 },
        { actorId: ACTOR, runId: 'run_wake', lastSeq: 2 },
      ])
      expect(subscribed).toEqual(committed)
      unsubscribe?.()

      const bus = new DeltaBus()
      const version = bus.eventVersion(ACTOR, 'run_wake')
      bus.notifyEventsCommitted(ACTOR, 'run_wake', 1)
      const start = Date.now()
      await bus.waitForEvents(ACTOR, 'run_wake', version, 1000)
      expect(Date.now() - start).toBeLessThan(50)
      const current = bus.eventVersion(ACTOR, 'run_wake')
      const waitingStart = Date.now()
      const waiting = bus.waitForEvents(ACTOR, 'run_wake', current, 1000)
      setTimeout(() => bus.notifyEventsCommitted(ACTOR, 'run_wake', 2), 25)
      await waiting
      expect(Date.now() - waitingStart).toBeGreaterThanOrEqual(10)
      const otherVersion = bus.eventVersion(ACTOR, 'run_wake')
      const otherStart = Date.now()
      const otherWait = bus.waitForEvents(ACTOR, 'run_wake', otherVersion, 45)
      bus.notifyEventsCommitted(OTHER, 'run_wake', 3)
      await otherWait
      expect(Date.now() - otherStart).toBeGreaterThanOrEqual(30)

      const delivered: TransientDeltaFrame[] = []
      const otherActorFrames: TransientDeltaFrame[] = []
      const otherRunFrames: TransientDeltaFrame[] = []
      const unsubscribeActor = bus.subscribe(ACTOR, 'run_attempt', (frame) => delivered.push(frame))
      bus.subscribe(OTHER, 'run_attempt', (frame) => otherActorFrames.push(frame))
      bus.subscribe(ACTOR, 'run_other', (frame) => otherRunFrames.push(frame))
      expect(bus.beginAttempt(ACTOR, 'run_attempt', 'dispatch_t1')).toBe(true)
      const toastFrame: TransientDeltaFrame = {
        v: 2,
        type: 'ui.toast.issued',
        runId: 'run_attempt',
        attemptId: 'dispatch_t1',
        operationId: 'op_attempt',
        text: '提示',
      }
      bus.publish(ACTOR, 'run_attempt', toastFrame)
      expect(delivered).toHaveLength(1)
      expect(otherActorFrames).toEqual([])
      expect(otherRunFrames).toEqual([])
      expect(
        bus.reserveTransient(ACTOR, 'run_attempt', {
          ...toastFrame,
          attemptId: 'dispatch_unknown',
          text: '未激活',
        })
      ).toBeUndefined()
      bus.clearAttempt(ACTOR, 'run_attempt', 'dispatch_t1')
      bus.publish(ACTOR, 'run_attempt', toastFrame)
      expect(delivered).toHaveLength(1)
      expect(bus.reserveTransient(ACTOR, 'run_attempt', toastFrame)).toBeUndefined()
      unsubscribeActor()
    } finally {
      store.close()
    }
  })
})
