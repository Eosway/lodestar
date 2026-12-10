import type { ItemsRecorderLogger, RunStore } from '../store/index.js'

/**
 * 到期扫描的定时器接缝：与 `reconcile-loop.ts` 同一个形状，测试整组替换成假实现。
 *
 * 不复用那个模块本身：对账的判据是「有活跃 run 才扫」，而审批到期恰恰在**没有**活跃 run
 * 的时候发生（那一轮早就停下来等人了）。套进那个闭包会让空窗期的卡永远不过期。
 */
export interface ApprovalSweeperScheduler {
  setInterval(handler: () => void, intervalMs: number): ReturnType<typeof setInterval>
  clearInterval(handle: ReturnType<typeof setInterval>): void
}

/** 扫描句柄：`stop()` 幂等，`running` 表示当前是否有一轮在跑。 */
export interface ApprovalSweeper {
  readonly running: boolean
  /** 立刻扫一轮（测试与关停前的收尾都走它）。返回这一轮收掉的条数。 */
  sweep(): Promise<number>
  stop(): void
}

export interface ApprovalSweeperOptions {
  readonly store: RunStore
  readonly intervalMs: number
  readonly logger?: ItemsRecorderLogger
  /** 测试注入假定时器；缺省走 Node 全局 `setInterval`/`clearInterval`。 */
  readonly scheduler?: ApprovalSweeperScheduler
  /** 注入时钟：到期判据是绝对时刻，测试要能不睡真实时间就把它推过去。 */
  readonly now?: () => number
}

const DEFAULT_SCHEDULER: ApprovalSweeperScheduler = {
  setInterval: (handler, intervalMs) => setInterval(handler, intervalMs),
  clearInterval: (handle) => clearInterval(handle),
}

/**
 * 把「待批条目会过期」落成周期动作。
 *
 * 三条约束与对账那条同源：**不叠加**（上一轮没跑完就跳过这一轮）、**不拖住进程**
 * （定时器 `unref()`）、**`stop()` 幂等**。不同的是失败处理：这里扫不到只说明「这一轮没有
 * 到期的」，不该以 `warn` 刷屏；真抛错才留痕，且下一轮照常再来。
 */
export function startApprovalSweeper(options: ApprovalSweeperOptions): ApprovalSweeper {
  const { store, intervalMs, logger } = options
  const now = options.now ?? (() => Date.now())

  let inFlight: Promise<number> | undefined
  let stopped = false

  const sweep = async (): Promise<number> => {
    if (inFlight !== undefined) return inFlight
    const round = (async (): Promise<number> => {
      try {
        const expired = await store.expireDueApprovals(now())
        if (expired > 0) logger?.warn({ dimension: 'approval', expired }, '审批到期：已把过期的待批条目收成 expired 并写回结果')
        return expired
      } catch (error) {
        // 到期是兜底动作，不是主路径：一次扫描失败不该杀掉进程，也不该影响已经收好的那些条目。
        logger?.warn({ err: error, dimension: 'approval' }, '审批到期扫描失败，等下一个周期再试')
        return 0
      }
    })()
    inFlight = round
    try {
      return await round
    } finally {
      if (inFlight === round) inFlight = undefined
    }
  }

  const scheduler = options.scheduler ?? DEFAULT_SCHEDULER
  const handle = scheduler.setInterval(() => {
    if (stopped) return
    void sweep()
  }, intervalMs)
  // 定时器不是「还有活要干」的理由：进程退出不该等它。
  ;(handle as unknown as { unref?: () => void }).unref?.()

  return {
    get running() {
      return inFlight !== undefined
    },
    sweep,
    stop() {
      if (stopped) return
      stopped = true
      scheduler.clearInterval(handle)
    },
  }
}
