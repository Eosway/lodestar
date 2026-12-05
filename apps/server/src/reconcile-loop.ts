import type { ServerLogger } from './logging.js'
import type { ReconcileReport } from './run-hub.js'

/** 定时器的最上位：只剩两个入口，测试可以整组替换成假实现。 */
export interface ReconcileScheduler {
  setInterval(handler: () => void, intervalMs: number): ReturnType<typeof setInterval>
  clearInterval(handle: ReturnType<typeof setInterval>): void
}

/** 周期对账的句柄：`stop()` 幂等，`running` 表示当前是否有一轮在跑。 */
export interface ReconcileLoop {
  /** 当前是否有一轮还在跑（正在取页 / 正在写终态）。 */
  readonly running: boolean
  /** 停掉周期定时器。已经在飞的那一轮允许跑完，但之后不再排下一轮、也不再打日志。 */
  stop(): void
}

export interface ReconcileLoopOptions {
  /** 跑一轮的入口：与启动时那次调用是同一个函数，语义保持完全一致。 */
  readonly reconcile: () => Promise<ReconcileReport>
  /** 周期毫秒数；`0` 表示只跑启动那一次（不排定时器）。 */
  readonly intervalMs: number
  readonly logger: ServerLogger
  /** 测试注入假定时器；缺省走 Node 全局 `setInterval`/`clearInterval`。 */
  readonly scheduler?: ReconcileScheduler
}

const DEFAULT_SCHEDULER: ReconcileScheduler = {
  setInterval: (handler, intervalMs) => setInterval(handler, intervalMs),
  clearInterval: (handle) => clearInterval(handle),
}

/**
 * 把 `reconcile` 从「启动一次」变成周期性。
 *
 * 为什么在服务端做：客户端在「POST 已到达、响应没回来」时中止，本地连 runId 都没有，
 * 服务端却已经建出 run 并开始执行；只有服务端能收掉这类孤儿 run。
 *
 * 三条约束（与卡面一致）：
 * - **不叠加**：上一轮还没跑完时，下一个 tick 直接跳过并记 `skipped`，不排队、不并发；
 * - **不另立语义**：每轮调的就是启动时那个 `reconcile`，只收口非终态、含归档、分页取尽；
 * - **不拖住进程**：定时器 `unref()`，`stop()` 在关停链路里被调用。
 */
export function startReconcileLoop(options: ReconcileLoopOptions): ReconcileLoop {
  const { intervalMs, logger } = options
  if (intervalMs <= 0) {
    // `0` = 保留旧行为：只有启动那一次。这里不排定时器，也不打日志。
    return { running: false, stop: () => {} }
  }

  const scheduler = options.scheduler ?? DEFAULT_SCHEDULER
  let stopped = false
  let inFlight = false

  const tick = (): void => {
    if (stopped) return
    if (inFlight) {
      // 跳过也要留痕：否则「周期在跑，但一条都没收口」会被读成「没有孤儿」。
      logger.warn({ dimension: 'reconcile', intervalMs, skipped: true }, '上一轮对账还没跑完，这一轮跳过')
      return
    }

    inFlight = true
    void options
      .reconcile()
      .then((report) => {
        if (stopped) return
        logger.info(
          {
            dimension: 'reconcile',
            trigger: 'interval',
            settled: report.settled,
            // 与启动告警同一口径：这是下限，> 0 表示「至少还剩这么多」。
            remainingAtLeast: report.remainingAtLeast,
            rounds: report.rounds,
          },
          '周期对账完成'
        )
      })
      .catch((error: unknown) => {
        if (stopped) return
        // 周期对账失败不该杀掉进程：下一轮再试，且下一轮不会因为这次失败而叠加。
        logger.warn({ err: error, dimension: 'reconcile', trigger: 'interval' }, '周期对账失败，等下一个周期再试')
      })
      .finally(() => {
        inFlight = false
      })
  }

  const handle = scheduler.setInterval(tick, intervalMs)
  // 不拖住进程退出：定时器不是「还有活要干」的理由。
  ;(handle as unknown as { unref?: () => void }).unref?.()

  return {
    get running() {
      return inFlight
    },
    stop() {
      if (stopped) return
      stopped = true
      scheduler.clearInterval(handle)
    },
  }
}
