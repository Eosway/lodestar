import type { ServerLogger } from './logging.js'
import type { ReconcileReport } from './run/index.js'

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
 * 连续跳过多少次就把日志升到 `error`。
 *
 * 一轮正常是毫秒级（list + N 次 finalize，`node:sqlite` 全同步）。连续跳过 3 次意味着
 * 上一轮已经卡了 3 个周期——`warn` 在这时会被当成常态噪声滤掉，需要一条能触发告警的。
 */
const SKIP_ESCALATION_THRESHOLD = 3

/**
 * 升级还要求「已经卡了这么久」：次数是不够的判据。
 *
 * 周期配成 10ms 时，一次**健康但慢**的 100ms 轮次也会连续跳过 3 次、累计 30ms——
 * 按次数升级就会在「什么都没卡住」的时候喊「需要人工介入」。告警一旦这样喊，
 * 「没人知道」只是换成了「没人看」。所以再加一条绝对时间下限。
 */
const SKIP_ESCALATION_MIN_STALL_MS = 1_000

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
  /** 连续跳过次数：一轮正常是毫秒级，连续跳过说明上一轮真的卡住了。 */
  let consecutiveSkips = 0
  /** 本轮 `startedAt`（ISO）：告警要说清「卡了多久」，而不是只报次数。 */
  let runningSince: string | undefined
  /** 第一次跳过的时间（ISO）：连续跳过的起点，升级成 `error` 时要一起带出。 */
  let firstSkippedAt: string | undefined

  const clearSkipState = (): void => {
    consecutiveSkips = 0
    runningSince = undefined
    firstSkippedAt = undefined
  }

  const tick = (): void => {
    if (stopped) return
    if (inFlight) {
      consecutiveSkips += 1
      const now = new Date()
      firstSkippedAt ??= now.toISOString()
      const details = {
        dimension: 'reconcile',
        intervalMs,
        skipped: true,
        consecutiveSkips,
        firstSkippedAt,
        // 真实值优先：`runningSince` 是本轮起跑时间；缺失时退化成「跳过次数 × 周期」。
        runningForMs: runningSince === undefined ? consecutiveSkips * intervalMs : Math.max(0, now.getTime() - Date.parse(runningSince)),
        // 估算的「已卡时长」：周期 × 跳过次数。周期极短时它才是能反映时间的那一列。
        stalledForMs: consecutiveSkips * intervalMs,
      }
      // 次数与时长都要过线：10ms 周期下连跳 3 次只有 30ms，那不是「卡住」，是「正常在跑」。
      if (consecutiveSkips >= SKIP_ESCALATION_THRESHOLD && details.stalledForMs >= SKIP_ESCALATION_MIN_STALL_MS) {
        logger.error(details, '周期对账连续跳过：上一轮已卡住多个周期，需要人工介入')
      } else {
        // 跳过也要留痕：否则「周期在跑，但一条都没收口」会被读成「没有孤儿」。
        logger.warn(details, '上一轮对账还没跑完，这一轮跳过')
      }
      return
    }

    // 同步抛错（例如 `reconcile` 不是 async 或参数炸了）不许逃出 `tick`：
    // 逃出去会让 `inFlight` 永久为真、后续 tick 全部走「跳过」分支且零日志。
    // 统一走 Promise 链，`finally` 一定把闸门放开。
    inFlight = true
    runningSince = new Date().toISOString()
    void Promise.resolve()
      .then(() => options.reconcile())
      .then((report) => {
        if (stopped) return
        clearSkipState()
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
        // 这一轮确实跑了，只是失败了：跳过计数从头算，失败本身由 `warn` 留痕。
        clearSkipState()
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
      clearSkipState()
      scheduler.clearInterval(handle)
    },
  }
}
