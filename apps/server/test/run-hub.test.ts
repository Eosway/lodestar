import type { SseEnvelope } from '@eosway/lodestar-spec'
import { isTerminal } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, StoreBusyError, type RunEventRecord, type RunRecord } from '../src/store/index.js'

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

/**
 * 等到任意终态就返回——不预设是哪一个。
 *
 * 「按预期终态去等」会让断言变成「等到为止」，看不出实际写成了什么；这条按终态收口、
 * 再由调用方断具体值，才能把「写成了 Completed」和「写成了 Expired」区分开。
 */
async function waitForTerminal(store: MemoryRunStore, runId: string): Promise<RunRecord> {
  const deadline = Date.now() + 1000
  while (Date.now() < deadline) {
    const run = await store.get(runId)
    if (run !== undefined && isTerminal(run.status)) return run
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('等待终态超时')
}

describe('RunHub persistence', () => {
  it('a run.end that says expired settles as Expired, not Completed', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'expired' }))
    })

    const run = await waitForTerminal(store, 'run-1')
    // `expired` 是「等超时了」，不是「跑成功了」，也不是「失败了」：它有自己的终态。
    expect(run.status).toBe('Expired')
    expect(run.errorCode).toBeUndefined()
    expect(run.endedAt).toBeTypeOf('string')
  })
  it('persists the run and its events through the status transitions', async () => {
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

  it('on failure it adopts the error code of the last failed tool call', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async (_input, emit) => {
      await store.appendToolInvocation({
        id: 'audit-1',
        runId: 'run-1',
        stepIndex: 1,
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

  it('without tool invocation records the error code falls back to INTERNAL', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async () => {
      throw new Error('boom')
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('INTERNAL')
  })

  it('replays a finished run that lives in the store rather than this process', async () => {
    const store = new MemoryRunStore()
    await store.create({
      id: 'run-1',

      taskId: 'run-1',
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

  it('a task that throws writes a failed status and an error event', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async () => {
      throw new Error('boom')
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('INTERNAL')
    expect((await store.events('run-1')).map((event) => event.type)).toEqual(['error', 'run.end'])
  })

  it('the error event carries the plain error message: no String() prefix, no redaction', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    const message = 'upstream said no: Authorization: Bearer abc123, password=hunter2'

    await hub.start('run-1', '查报警', owner, async () => {
      throw new Error(message)
    })

    await waitForStatus(store, 'run-1', 'Failed')
    const errorEvent = (await store.events('run-1')).find((event) => event.type === 'error')
    // 断言字面量而不是再调一次 describeError：两侧都跟着实现变，就锁不住「处处不变」。
    expect(errorEvent?.payload).toEqual({ code: 'INTERNAL', message, retryable: false })
  })

  it('a failed event write still lands Failed without leaving an unhandled rejection', async () => {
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

  it('exposes the live status while running and clears it when done', async () => {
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

  it('cancelling a running run settles as Cancelled', async () => {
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

  it('another user cannot cancel, and a finished run returns finished', async () => {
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

  it('exceeding the wall clock settles as Failed with TIMEOUT', async () => {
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

  it('the startup reconcile settles leftover non-terminal runs as Failed', async () => {
    const store = new MemoryRunStore()
    await store.create({
      id: 'run-1',

      taskId: 'run-1',
      ownerId: 'u1',
      status: 'Running',
      input: '查报警',
      createdAt: '2026-11-30T00:00:00.000Z',
    })

    const hub = new RunHub({ store })
    await hub.reconcile()

    expect((await store.get('run-1'))?.status).toBe('Failed')
  })

  it('the startup reconcile also settles archived non-terminal runs', async () => {
    const store = new MemoryRunStore()
    await store.create({
      id: 'run-1',

      taskId: 'run-1',
      ownerId: 'u1',
      status: 'Running',
      input: '查报警',
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    // 被 `--include-active` 归档：列表里已经看不到它，但状态还停在 Running。
    expect(await store.prune('2026-06-01T00:00:00.000Z', { includeActive: true })).toEqual({ archivedRuns: 1, deletedEvents: 0 })
    expect((await store.get('run-1'))?.archivedAt).toBeTypeOf('string')
    expect(await store.list({ limit: 200 })).toEqual([])

    await new RunHub({ store }).reconcile()

    const saved = await store.get('run-1')
    expect(saved?.status).toBe('Failed')
    expect(saved?.errorCode).toBe('INTERNAL')
  })

  it('reconcile drains non-terminal runs, including older ones outside the first window', async () => {
    const store = new MemoryRunStore()
    // 最早卡住的那条：位次远在「最新 200 条」之外。
    await store.create({ id: 'stuck', taskId: 'stuck', ownerId: 'u1', status: 'Running', input: '查报警', createdAt: '2020-01-01T00:00:00.000Z' })
    for (let index = 0; index < 250; index += 1) {
      await store.create({
        id: `done-${index}`,
        taskId: `done-${index}`,
        ownerId: 'u1',
        status: 'Completed',
        input: '查报警',
        createdAt: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
      })
    }

    // 前置：按「最新 200 条」的口径它确实不可见——这正是旧实现对账漏掉它的原因。
    const window = await store.list({ limit: 200, includeArchived: true })
    expect(window.map((run) => run.id)).not.toContain('stuck')

    await new RunHub({ store }).reconcile()

    expect((await store.get('stuck'))?.status).toBe('Failed')
  })

  it('once a round settles everything reconcile issues no extra writes', async () => {
    class CountingStore extends MemoryRunStore {
      finalizeCalls: string[] = []

      override async finalize(runId: string, status: RunRecord['status'], patch: Parameters<MemoryRunStore['finalize']>[2] = {}): Promise<boolean> {
        this.finalizeCalls.push(runId)
        return super.finalize(runId, status, patch)
      }
    }

    const store = new CountingStore()
    for (const id of ['a', 'b', 'c']) {
      await store.create({ id, taskId: id, ownerId: 'u1', status: 'Running', input: '查报警', createdAt: '2026-11-30T00:00:00.000Z' })
    }

    const hub = new RunHub({ store })
    await hub.reconcile()
    expect(store.finalizeCalls.sort()).toEqual(['a', 'b', 'c'])

    await hub.reconcile()
    expect(store.finalizeCalls.sort()).toEqual(['a', 'b', 'c'])
  })

  it('a finalize that never takes effect stops at the cap with a warning instead of looping forever', async () => {
    class StubbornStore extends MemoryRunStore {
      listCalls = 0

      override async list(filter: Parameters<MemoryRunStore['list']>[0] = {}): Promise<readonly RunRecord[]> {
        this.listCalls += 1
        if (this.listCalls > 105) throw new Error('reconcile 没有在安全上限前停下')
        return super.list(filter)
      }

      /** 静默失效：报告写成功，实际一行没写。 */
      override async finalize(): Promise<boolean> {
        return true
      }
    }

    const store = new StubbornStore()
    await store.create({ id: 'stuck', taskId: 'stuck', ownerId: 'u1', status: 'Running', input: '查报警', createdAt: '2026-11-30T00:00:00.000Z' })
    const logs: Array<{ context: Record<string, unknown>; message: string }> = []

    await expect(
      new RunHub({
        store,
        logger: {
          error: () => {},
          warn: (context, message) => {
            logs.push({ context, message })
          },
        },
      }).reconcile()
      // 上限用尽时的报告：每轮那条 `finalize` 都「报告成功」（这个替身就是撒谎的），
      // 所以 settled 是 100——它记的是「库说写成功了」的次数，不是最终库里真有几条终态；
      // 收尾复查仍然看到 1 条非终态，余量按下限口径报 1。
    ).resolves.toMatchObject({ settled: 100, remainingAtLeast: 1, rounds: 100 })

    // 100 轮各 list 一次，轮数用尽后再 list 一次看「实际还剩谁」。
    expect(store.listCalls).toBe(101)
    expect(logs).toHaveLength(1)
    // 告警要能指向「查哪几条」：带最后一轮之后的真实余量与 id 采样。
    expect(logs[0]?.context).toMatchObject({ rounds: 100, remainingAtLeast: 1, sample: ['stuck'] })
  })

  it('the closing check excludes in-flight runs too, so the remainder and the sample cover real leftovers only', async () => {
    /** 撒谎的库：报告写成功、实际一行没写，于是每轮都收不尽，必然跑到收尾复查。 */
    class LyingStore extends MemoryRunStore {
      override async finalize(): Promise<boolean> {
        return true
      }
    }

    const store = new LyingStore()
    await store.create({ id: 'stuck', taskId: 'stuck', ownerId: 'u1', status: 'Running', input: '查报警', createdAt: '2026-11-30T00:00:00.000Z' })
    const logs: Array<{ context: Record<string, unknown>; message: string }> = []

    const hub = new RunHub({
      store,
      logger: {
        error: () => {},
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    })

    // 本进程还有一条在飞的 run：它不属于「残留」，不该出现在余量里。
    await hub.start('live', '查报警', owner, async (_input, emit, signal) => {
      emit(envelope(1, 'run.start', { conversationId: 'live' }))
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 150)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true }
        )
      })
    })
    await waitForStatus(store, 'live', 'Running')

    const report = await hub.reconcile()
    expect(report).toMatchObject({ rounds: 100, remainingAtLeast: 1 })
    // 收尾复查若退回「不排除在飞 run」，这里会变成 2 条、采样里多出 `live`。
    expect(logs[0]?.context).toMatchObject({ remainingAtLeast: 1, sample: ['stuck'] })

    // 让在飞的 run 跑完再结束：这条用例的库是撒谎的（finalize 恒说成功但库里不动），
    // 所以不能拿库里的状态当收口判据——只等任务自己结束，别把悬挂的定时器留给下一个用例。
    await new Promise((resolve) => setTimeout(resolve, 200))
  })

  it('exhausting the rounds after a full drain raises no warning, since the remainder is read after finalize', async () => {
    class DripStore extends MemoryRunStore {
      listCalls = 0

      /** 前 100 轮每轮只给一条（各轮不同），第 101 轮（收尾复查）取空。 */
      override async list(): Promise<readonly RunRecord[]> {
        this.listCalls += 1
        if (this.listCalls > 100) return []
        return [
          {
            id: `drip-${this.listCalls}`,
            taskId: `drip-${this.listCalls}`,
            ownerId: 'u1',
            status: 'Running',
            input: '查报警',
            createdAt: '2026-11-30T00:00:00.000Z',
          },
        ]
      }

      /** 批次是合成的、库里没有对应行，收口直接报成功（本用例只关心告警判据）。 */
      override async finalize(): Promise<boolean> {
        return true
      }
    }

    const store = new DripStore()
    const logs: Array<{ context: Record<string, unknown>; message: string }> = []

    await new RunHub({
      store,
      logger: {
        error: () => {},
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    }).reconcile()

    expect(store.listCalls).toBe(101)
    // 删掉 reconcile 里 `if (left.length === 0) return` 这行 → 全部收口了仍然告警，logs.length 变 1，此断言红。
    expect(logs).toHaveLength(0)
  })

  it('with a partial drain remainingAtLeast reports the real count of the second half and every sampled id belongs to it', async () => {
    class HalfStore extends MemoryRunStore {
      /** 只有 run-0…run-99 会真的写终态，后一半永远「写成功但没生效」。 */
      override async finalize(runId: string, status: RunRecord['status'], patch: Parameters<MemoryRunStore['finalize']>[2] = {}): Promise<boolean> {
        if (Number(runId.split('-')[1]) < 100) return super.finalize(runId, status, patch)
        return true
      }
    }

    const store = new HalfStore()
    for (let index = 0; index < 200; index += 1) {
      await store.create({
        id: `run-${index}`,
        taskId: `run-${index}`,
        ownerId: 'u1',
        status: 'Running',
        input: '查报警',
        createdAt: '2026-11-30T00:00:00.000Z',
      })
    }

    const logs: Array<{ context: Record<string, unknown>; message: string }> = []
    await new RunHub({
      store,
      logger: {
        error: () => {},
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    }).reconcile()

    expect(logs).toHaveLength(1)
    // 直接拿最后一批（收口前取的 100 条）当余量也对不上：这里断言的是「后一半」这个真实余量。
    expect(logs[0]?.context).toMatchObject({ rounds: 100, remainingAtLeast: 100 })
    expect(logs[0]?.context.sample).toEqual(['run-100', 'run-101', 'run-102', 'run-103', 'run-104'])
  })

  it('reconcile goes through finalize, so a run settled by someone else between list and write counts as converged instead of throwing RunAlreadyTerminalError', async () => {
    class StaleListStore extends MemoryRunStore {
      updateStatusCalls = 0

      /** 列表时刻还是非终态，等真正写终态时这里已经是 Completed。 */
      override async list(): Promise<readonly RunRecord[]> {
        return [{ id: 'run-1', taskId: 'run-1', ownerId: 'u1', status: 'Running', input: '查报警', createdAt: '2026-11-30T00:00:00.000Z' }]
      }

      override async updateStatus(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<void> {
        this.updateStatusCalls += 1
        await super.updateStatus(runId, status, patch)
      }
    }

    const store = new StaleListStore()
    await store.create({ id: 'run-1', taskId: 'run-1', ownerId: 'u1', status: 'Running', input: '查报警', createdAt: '2026-11-30T00:00:00.000Z' })
    expect(await store.finalize('run-1', 'Completed', { endedAt: '2026-11-30T00:00:01.000Z' })).toBe(true)

    // finalize 命中 0 行说明「已有终态」，这是已收敛，不是错误。
    // 列表是陈旧的（永远回同一条），所以会跑满上限：报告说「收口 0 条、至少还剩 1 条」。
    await expect(new RunHub({ store }).reconcile()).resolves.toMatchObject({ settled: 0, remainingAtLeast: 1 })
    expect((await store.get('run-1'))?.status).toBe('Completed')
    expect(store.updateStatusCalls).toBe(0)
  })

  it('reconcile leaves runs of this process alone: both the store and the hub stay Running and no run.end lands', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, async (_input, emit, signal) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      // 跑到一半被对账撞上：真实 run 要跑几十秒，这里只需要一个能被撞到的窗口。
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 150)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true }
        )
      })
      emit(envelope(2, 'run.end', { status: 'completed' }))
    })

    await waitForStatus(store, 'run-1', 'Running')

    // 这一轮对账正撞在本进程自己的 run 上：它有 AbortController、有自己的收口路径，不是孤儿。
    const during = await hub.reconcile()
    expect(during).toMatchObject({ settled: 0, remainingAtLeast: 0 })
    expect(hub.status('run-1')).toBe('Running')
    expect((await store.get('run-1'))?.status).toBe('Running')
    // 被误判的特征正是「库里 Failed、内存 Running、run.end 一条都没有」。
    expect((await store.events('run-1')).map((event) => event.type)).toEqual(['run.start'])

    // 跑完照样正常收口：排除只影响「谁来收」，不改变这条 run 自己的结局。
    await waitForStatus(store, 'run-1', 'Completed')
    expect((await store.events('run-1')).map((event) => event.type)).toEqual(['run.start', 'run.end'])
  })

  it('a cancel after run.end but before settling returns finished and leaves the event stream untouched', async () => {
    class GatedAppendStore extends MemoryRunStore {
      #release: (() => void) | undefined
      readonly gate = new Promise<void>((resolve) => {
        this.#release = resolve
      })

      release(): void {
        this.#release?.()
      }

      override async appendEvent(event: RunEventRecord): Promise<void> {
        await this.gate
        return super.appendEvent(event)
      }
    }

    const store = new GatedAppendStore()
    const hub = new RunHub({ store })
    let emitted: () => void = () => {}
    const emittedOnce = new Promise<void>((resolve) => {
      emitted = resolve
    })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
      emitted()
      return Promise.resolve()
    })
    await emittedOnce

    // 事件写入被闸门挡住：run.end 已发出，收口还卡在等待 eventWrites，finalizing 未置。
    expect(hub.status('run-1')).toBe('Running')
    expect(await hub.cancel('run-1', 'u1')).toBe('finished')

    store.release()
    expect((await waitForStatus(store, 'run-1', 'Completed')).status).toBe('Completed')
    const events = await store.events('run-1')
    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    expect((events.at(-1)?.payload as { status: string }).status).toBe('completed')
  })

  it('a cancel while the terminal write is in flight, with run.end not yet sent, returns finished', async () => {
    class GatedFinalizeStore extends MemoryRunStore {
      readonly finalizes: string[] = []
      #release: (() => void) | undefined
      readonly gate = new Promise<void>((resolve) => {
        this.#release = resolve
      })

      release(): void {
        this.#release?.()
      }

      override async finalize(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<boolean> {
        this.finalizes.push(status)
        await this.gate
        return super.finalize(runId, status, patch)
      }
    }

    const store = new GatedFinalizeStore()
    const hub = new RunHub({ store })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      return Promise.resolve()
    })

    const deadline = Date.now() + 1000
    while (Date.now() < deadline && store.finalizes.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(store.finalizes).toEqual(['Completed'])
    expect((await store.get('run-1'))?.status).toBe('Verifying')

    expect(await hub.cancel('run-1', 'u1')).toBe('finished')
    store.release()

    expect((await waitForStatus(store, 'run-1', 'Completed')).status).toBe('Completed')
    expect(store.finalizes).toEqual(['Completed'])
  })

  it('settling after a cancel writes one terminal state and the run.end sent at abort is not rewritten', async () => {
    class CountingStore extends MemoryRunStore {
      readonly finalizes: string[] = []

      override async finalize(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<boolean> {
        this.finalizes.push(status)
        return super.finalize(runId, status, patch)
      }
    }

    const store = new CountingStore()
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
    // run.end{status:'cancelled'} 已在 abort 时同步发出，重复取消视为已结束。
    expect(await hub.cancel('run-1', 'u1')).toBe('finished')

    expect((await waitForStatus(store, 'run-1', 'Cancelled')).status).toBe('Cancelled')
    expect(store.finalizes).toEqual(['Cancelled'])
  })

  it('a locked terminal write logs the runId, target status, and STORE_BUSY and falls back to Failed', async () => {
    class BusyOnceStore extends MemoryRunStore {
      #tripped = false

      override async finalize(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<boolean> {
        if (!this.#tripped) {
          this.#tripped = true
          throw new StoreBusyError('finalize', new Error('database is locked'))
        }
        return super.finalize(runId, status, patch)
      }
    }

    const logs: Array<{ context: Record<string, unknown>; message: string }> = []
    const store = new BusyOnceStore()
    const hub = new RunHub({
      store,
      logger: {
        error: (context, message) => {
          logs.push({ context, message })
        },
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
      return Promise.resolve()
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('INTERNAL')
    expect(logs).toHaveLength(1)
    expect(logs[0]?.context).toMatchObject({ runId: 'run-1', target: 'Completed', errorType: 'STORE_BUSY' })
    expect(logs[0]?.context.err).toBeInstanceOf(StoreBusyError)
  })

  it('a finalize that hits zero rows, because the store already holds a terminal state, neither reads back nor logs a write failure', async () => {
    // 模拟「别的写入者已经落了终态」，且此后一切读取都失败：
    // 若 #finish 还去回读，这个失败会被升级成「终态写入失败」并触发多余的兜底写。
    class ReadBackBrokenStore extends MemoryRunStore {
      readonly finalizeCalls: string[] = []
      #blockReadBack = false

      override async finalize(
        _runId: string,
        status: RunRecord['status'],
        _patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<boolean> {
        this.finalizeCalls.push(status)
        this.#blockReadBack = true
        return false
      }

      override async get(runId: string): Promise<RunRecord | undefined> {
        if (this.#blockReadBack) throw new Error('read-back failed')
        return super.get(runId)
      }
    }

    const logs: Array<{ context: Record<string, unknown>; message: string }> = []
    const store = new ReadBackBrokenStore()
    const hub = new RunHub({
      store,
      logger: {
        error: (context, message) => {
          logs.push({ context, message })
        },
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
      return Promise.resolve()
    })
    await hub.shutdown(2000)

    // 只写一次终态：没有回读，也就没有兜底写；日志里不能出现「写入失败」。
    expect(store.finalizeCalls).toEqual(['Completed'])
    expect(logs).toEqual([])
  })

  it('when the Verifying transition itself fails the reported target is Completed rather than the fallback', async () => {
    class VerifyingBusyStore extends MemoryRunStore {
      override async updateStatus(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<void> {
        if (status === 'Verifying') throw new StoreBusyError('updateStatus', new Error('database is locked'))
        await super.updateStatus(runId, status, patch)
      }
    }

    const logs: Array<{ context: Record<string, unknown>; message: string }> = []
    const store = new VerifyingBusyStore()
    const hub = new RunHub({
      store,
      logger: {
        error: (context, message) => {
          logs.push({ context, message })
        },
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
      return Promise.resolve()
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('INTERNAL')
    expect(logs).toHaveLength(1)
    expect(logs[0]?.context).toMatchObject({ runId: 'run-1', target: 'Completed', errorType: 'STORE_BUSY' })
  })

  it('a read failure after a successful Verifying transition does not settle a successful run as Failed', async () => {
    class ReadBackBrokenStore extends MemoryRunStore {
      #broken = false

      override async updateStatus(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<void> {
        // 先让读库坏掉，再写状态：这样「写成功后回读」若真的存在，会立刻撞上失败。
        if (status === 'Verifying') this.#broken = true
        await super.updateStatus(runId, status, patch)
      }

      override async get(runId: string): Promise<RunRecord | undefined> {
        if (this.#broken) throw new Error('read-back failed')
        return super.get(runId)
      }

      /** 绕过上面的失败注入，供用例断言库里的权威值。 */
      snapshot(runId: string): Promise<RunRecord | undefined> {
        return MemoryRunStore.prototype.get.call(this, runId)
      }
    }

    const logs: Array<{ context: Record<string, unknown>; message: string }> = []
    const store = new ReadBackBrokenStore()
    const hub = new RunHub({
      store,
      logger: {
        error: (context, message) => {
          logs.push({ context, message })
        },
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
      return Promise.resolve()
    })
    await hub.shutdown(2000)

    // 写完不回读：读库失败不会让「写成功」被降级成「写失败」，更不会兜底改判 Failed。
    const saved = await store.snapshot('run-1')
    expect(saved?.status).toBe('Completed')
    expect(saved?.errorCode).toBeUndefined()
    expect(logs).toEqual([])
  })

  it('a read failure before the Verifying transition does not settle a successful run as Failed', async () => {
    // 评审探针：写前那次读失败时，旧实现会跳过写入、直接兜底 Failed/INTERNAL，
    // 报「终态写入失败」——但写入路径根本没被调用。读失败要单独标成 readError。
    class ReadBeforeWriteBrokenStore extends MemoryRunStore {
      readonly finalizeCalls: string[] = []
      #broken = false

      override async updateStatus(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<void> {
        // Running 之后才让读坏掉：Planning/Running 的读照常，Verifying 的写前读会抛。
        if (status === 'Running') this.#broken = true
        await super.updateStatus(runId, status, patch)
      }

      override async get(runId: string): Promise<RunRecord | undefined> {
        if (this.#broken) throw new Error('read before write failed')
        return super.get(runId)
      }

      override async finalize(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<boolean> {
        this.finalizeCalls.push(status)
        return super.finalize(runId, status, patch)
      }

      /** 绕过上面的失败注入，供用例断言库里的权威值。 */
      snapshot(runId: string): Promise<RunRecord | undefined> {
        return MemoryRunStore.prototype.get.call(this, runId)
      }
    }

    const logs: Array<{ context: Record<string, unknown>; message: string }> = []
    const store = new ReadBeforeWriteBrokenStore()
    const hub = new RunHub({
      store,
      logger: {
        error: (context, message) => {
          logs.push({ context, message })
        },
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
      return Promise.resolve()
    })
    await hub.shutdown(2000)

    // 读失败不推出「写不进去」：终态照写，run 仍是 Completed，只有一次写入、没有兜底。
    const saved = await store.snapshot('run-1')
    expect(saved?.status).toBe('Completed')
    expect(saved?.errorCode).toBeUndefined()
    expect(store.finalizeCalls).toEqual(['Completed'])
    // 日志要说清是读失败，不能再叫「终态写入失败」。
    expect(logs).toHaveLength(1)
    expect(logs[0]?.context).toMatchObject({ runId: 'run-1', to: 'Verifying', failure: 'readError' })
    expect(logs[0]?.message).toContain('读取失败')
  })

  it('a terminal write that throws a plain error also falls back to Failed, labelled OTHER', async () => {
    class BrokenOnceStore extends MemoryRunStore {
      #tripped = false

      override async finalize(
        runId: string,
        status: RunRecord['status'],
        patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
      ): Promise<boolean> {
        if (!this.#tripped) {
          this.#tripped = true
          throw new Error('disk full')
        }
        return super.finalize(runId, status, patch)
      }
    }

    const logs: Array<{ context: Record<string, unknown>; message: string }> = []
    const store = new BrokenOnceStore()
    const hub = new RunHub({
      store,
      logger: {
        error: (context, message) => {
          logs.push({ context, message })
        },
        warn: (context, message) => {
          logs.push({ context, message })
        },
      },
    })

    await hub.start('run-1', '查报警', owner, (_input, emit) => {
      emit(envelope(1, 'run.start', { conversationId: 'run-1' }))
      emit(envelope(2, 'run.end', { status: 'completed' }))
      return Promise.resolve()
    })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('INTERNAL')
    expect(logs[0]?.context).toMatchObject({ runId: 'run-1', target: 'Completed', failure: 'writeError', errorType: 'OTHER' })
  })
})
