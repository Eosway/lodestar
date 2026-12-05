import { describe, expect, it } from 'vitest'

import { startReconcileLoop, type ReconcileScheduler } from '../src/reconcile-loop.js'
import type { ServerLogger } from '../src/logging.js'
import type { ReconcileReport } from '../src/run/index.js'

/** 假日志：周期对账的价值全在「这轮发生了什么」这几行里，所以要能断言字段。 */
class FakeLogger {
  readonly entries: Array<{ readonly level: string; readonly fields: Record<string, unknown> | undefined; readonly message: string }> = []

  record(level: string, first: unknown, second?: unknown): void {
    const fields = typeof first === 'object' && first !== null ? (first as Record<string, unknown>) : undefined
    const message = typeof first === 'string' ? first : typeof second === 'string' ? second : ''
    this.entries.push({ level, fields, message })
  }

  trace(first: unknown, second?: unknown): void {
    this.record('trace', first, second)
  }
  debug(first: unknown, second?: unknown): void {
    this.record('debug', first, second)
  }
  info(first: unknown, second?: unknown): void {
    this.record('info', first, second)
  }
  warn(first: unknown, second?: unknown): void {
    this.record('warn', first, second)
  }
  error(first: unknown, second?: unknown): void {
    this.record('error', first, second)
  }
  fatal(first: unknown, second?: unknown): void {
    this.record('fatal', first, second)
  }
  silent(): void {}
  child(): FakeLogger {
    return new FakeLogger()
  }

  find(message: string): { readonly level: string; readonly fields: Record<string, unknown> | undefined } | undefined {
    return this.entries.find((entry) => entry.message === message)
  }
}

/** 假定时器：不推进真实时钟，tick 由测试手动触发。 */
class FakeScheduler implements ReconcileScheduler {
  readonly handlers: Array<() => void> = []
  readonly intervals: number[] = []
  readonly cleared: Array<ReturnType<typeof setInterval>> = []

  setInterval(handler: () => void, intervalMs: number): ReturnType<typeof setInterval> {
    this.handlers.push(handler)
    this.intervals.push(intervalMs)
    return this.handlers.length as unknown as ReturnType<typeof setInterval>
  }

  clearInterval(handle: ReturnType<typeof setInterval>): void {
    this.cleared.push(handle)
  }

  fire(index = 0): void {
    this.handlers[index]?.()
  }
}

/** 让 `reconcile()` 的 Promise 链跑完：一轮里有多层 await，单个 tick 不够。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function report(overrides: Partial<ReconcileReport> = {}): ReconcileReport {
  return { settled: 0, remainingAtLeast: 0, rounds: 1, ...overrides }
}

describe('periodic reconcile: no stacking, no separate semantics, no holding the process', () => {
  it('one round per tick with a log of how many settled and how many remain, and no next round after stop()', async () => {
    const logger = new FakeLogger()
    const scheduler = new FakeScheduler()
    const calls: number[] = []
    let index = 0
    const loop = startReconcileLoop({
      reconcile: async () => {
        index += 1
        calls.push(index)
        return report({ settled: 2, rounds: 1 })
      },
      intervalMs: 50,
      logger: logger as unknown as ServerLogger,
      scheduler,
    })

    expect(scheduler.intervals).toEqual([50])
    scheduler.fire()
    await flush()

    expect(calls).toHaveLength(1)
    const done = logger.find('周期对账完成')
    expect(done?.level).toBe('info')
    // 字段名与启动告警同一口径：`remainingAtLeast` 是下限，不是精确值。
    expect(done?.fields).toMatchObject({ dimension: 'reconcile', trigger: 'interval', settled: 2, remainingAtLeast: 0 })

    loop.stop()
    expect(scheduler.cleared).toHaveLength(1)

    // 停掉之后再 tick：既不再跑，也不再打日志（关闭链路里库已经关了，跑一轮只会拿到坏句柄）。
    scheduler.fire()
    await flush()
    expect(calls).toHaveLength(1)
    expect(logger.entries.filter((entry) => entry.message === '周期对账完成')).toHaveLength(1)
  })

  it('a tick that arrives before the previous round finishes is skipped and leaves a skipped trace', async () => {
    const logger = new FakeLogger()
    const scheduler = new FakeScheduler()
    let release: ((value: ReconcileReport) => void) | undefined
    let calls = 0
    const loop = startReconcileLoop({
      reconcile: () => {
        calls += 1
        return new Promise<ReconcileReport>((resolve) => {
          release = resolve
        })
      },
      intervalMs: 10,
      logger: logger as unknown as ServerLogger,
      scheduler,
    })

    scheduler.fire()
    await flush()
    expect(loop.running).toBe(true)

    // 第二轮不排队、不并发：直接跳过。
    scheduler.fire()
    await flush()
    expect(calls).toBe(1)

    const skipped = logger.find('上一轮对账还没跑完，这一轮跳过')
    expect(skipped?.level).toBe('warn')
    expect(skipped?.fields).toMatchObject({ dimension: 'reconcile', skipped: true, intervalMs: 10 })

    release?.(report())
    await flush()
    expect(loop.running).toBe(false)
    loop.stop()
  })

  it('intervalMs=0 schedules no timer, keeping the startup-only behavior', () => {
    const logger = new FakeLogger()
    const scheduler = new FakeScheduler()
    const loop = startReconcileLoop({
      reconcile: async () => report(),
      intervalMs: 0,
      logger: logger as unknown as ServerLogger,
      scheduler,
    })

    expect(scheduler.intervals).toEqual([])
    expect(loop.running).toBe(false)
    loop.stop()
    expect(scheduler.cleared).toEqual([])
  })

  it('consecutive skips past the threshold escalate to error with the first skip time and how long it has been stuck, and the counter resets after a round settles', async () => {
    const logger = new FakeLogger()
    const scheduler = new FakeScheduler()
    let release: ((value: ReconcileReport) => void) | undefined
    let calls = 0
    const loop = startReconcileLoop({
      reconcile: () => {
        calls += 1
        return new Promise<ReconcileReport>((resolve) => {
          release = resolve
        })
      },
      intervalMs: 400,
      logger: logger as unknown as ServerLogger,
      scheduler,
    })

    scheduler.fire()
    await flush()
    expect(calls).toBe(1)

    // 前两次跳过还只是 warn：偶发一次说明不了「卡住」。
    for (let index = 0; index < 2; index += 1) {
      scheduler.fire()
      await flush()
    }
    expect(logger.entries.filter((entry) => entry.level === 'error')).toEqual([])
    expect(logger.entries.filter((entry) => entry.level === 'warn')).toHaveLength(2)

    // 第三次跳过：上一轮已经卡了三个周期，warn 会被当噪声滤掉，要能触发告警。
    scheduler.fire()
    await flush()
    const escalated = logger.find('周期对账连续跳过：上一轮已卡住多个周期，需要人工介入')
    expect(escalated?.level).toBe('error')
    expect(escalated?.fields).toMatchObject({ dimension: 'reconcile', intervalMs: 400, skipped: true, consecutiveSkips: 3 })
    expect(escalated?.fields?.firstSkippedAt).toBeTypeOf('string')
    expect(escalated?.fields?.runningForMs).toBeGreaterThanOrEqual(0)

    // 结算成功：计数从头算，下一次卡住要重新数三轮才会升级。
    release?.(report({ settled: 1 }))
    await flush()
    expect(loop.running).toBe(false)

    // 结算成功：计数从头算。先起一轮新的（它不会结算），再补一次 tick 才是「第一次跳过」。
    scheduler.fire()
    await flush()
    scheduler.fire()
    await flush()
    const afterReset = logger.entries.filter((entry) => entry.message === '上一轮对账还没跑完，这一轮跳过').at(-1)
    expect(afterReset?.level).toBe('warn')
    expect(afterReset?.fields).toMatchObject({ consecutiveSkips: 1 })

    loop.stop()
  })

  it('with a tiny interval, consecutive skips do not escalate: 10ms × 3 is only 30ms, which is running normally rather than stuck', async () => {
    const logger = new FakeLogger()
    const scheduler = new FakeScheduler()
    let release: ((value: ReconcileReport) => void) | undefined
    const loop = startReconcileLoop({
      reconcile: () =>
        new Promise<ReconcileReport>((resolve) => {
          release = resolve
        }),
      intervalMs: 10,
      logger: logger as unknown as ServerLogger,
      scheduler,
    })

    scheduler.fire()
    await flush()
    // 连跳 5 次，累计 50ms：次数早已过线，但时长离 1 秒还远。
    for (let index = 0; index < 5; index += 1) {
      scheduler.fire()
      await flush()
    }
    expect(logger.entries.filter((entry) => entry.level === 'error')).toEqual([])
    const last = logger.entries.filter((entry) => entry.message === '上一轮对账还没跑完，这一轮跳过').at(-1)
    expect(last?.level).toBe('warn')
    expect(last?.fields).toMatchObject({ consecutiveSkips: 5, stalledForMs: 50 })

    release?.(report())
    await flush()
    loop.stop()
  })

  it('a synchronous throw does not pin inFlight: it does not bubble, it is logged, and the next tick runs as usual', async () => {
    const logger = new FakeLogger()
    const scheduler = new FakeScheduler()
    let calls = 0
    const loop = startReconcileLoop({
      reconcile: () => {
        calls += 1
        // 同步抛：不是 async 函数，异常直接从这里抛出（而不是变成 rejected promise）。
        if (calls === 1) throw new Error('同步炸了')
        return Promise.resolve(report({ settled: 1 }))
      },
      intervalMs: 10,
      logger: logger as unknown as ServerLogger,
      scheduler,
    })

    // tick 本身不许把异常抛给定时器；否则进程拿它没办法，还留下一个永久 inFlight。
    expect(() => scheduler.fire()).not.toThrow()
    await flush()
    expect(loop.running).toBe(false)
    expect(logger.find('周期对账失败，等下一个周期再试')?.level).toBe('warn')

    scheduler.fire()
    await flush()
    expect(calls).toBe(2)
    expect(logger.find('周期对账完成')?.fields).toMatchObject({ settled: 1 })

    loop.stop()
  })

  it('a failing round does not bubble as an unhandled rejection and the next round retries', async () => {
    const logger = new FakeLogger()
    const scheduler = new FakeScheduler()
    let calls = 0
    const loop = startReconcileLoop({
      reconcile: async () => {
        calls += 1
        if (calls === 1) throw new Error('库暂时锁住了')
        return report({ settled: 1 })
      },
      intervalMs: 10,
      logger: logger as unknown as ServerLogger,
      scheduler,
    })

    scheduler.fire()
    await flush()
    expect(calls).toBe(1)
    expect(loop.running).toBe(false)
    const failed = logger.find('周期对账失败，等下一个周期再试')
    expect(failed?.level).toBe('warn')

    scheduler.fire()
    await flush()
    expect(calls).toBe(2)
    expect(logger.find('周期对账完成')?.fields).toMatchObject({ settled: 1 })

    loop.stop()
  })
})
