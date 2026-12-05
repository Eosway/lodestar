import type { RunFilter } from '../store/index.js'
import type { RunHubContext, RunState } from './contracts.js'

/**
 * `reconcile` 的翻页安全上限：正常情况下每轮都会把上轮取到的非终态 run 收口掉，
 * 一轮或多轮后即取空；只有 `finalize` 静默失效（写了不落库）时才会一直取到同一批，
 * 这时宁可留下未收口的 run 并告警，也不要卡死在启动路径上。
 *
 * 容量：`RECONCILE_MAX_ROUNDS(100) × limit(200)` = 单次启动最多收口 2 万条。
 * 真到这个量说明积压异常，或者 `finalize` 正在失效——两种情况都不该靠加大上限解决。
 */
const RECONCILE_MAX_ROUNDS = 100

/** `reconcile` 每轮取的条数；与上面的上限一起决定单次启动的收口容量。 */
const RECONCILE_PAGE_SIZE = 200

/** 达上限告警里带多少个 run id 做样本（够定位，又不至于把日志灌满）。 */
const RECONCILE_SAMPLE_SIZE = 5

/**
 * 一次 `reconcile`（一次「取尽」）的产物：收口了多少条、还剩多少条。
 *
 * `remainingAtLeast` 与告警字段同名同义：受 `RECONCILE_PAGE_SIZE` 限制，`> 0` 时只说「至少这么多」，
 * 是下限而不是精确值；`0` 表示这一次确实取空了。
 */
export interface ReconcileReport {
  /** 按 `finalize` 的回报记为「已收口」的 run 数（库谎报时这个数也会跟着谎报——它记的不是事后普查）。 */
  readonly settled: number
  /** 收口后仍为非终态的条数（下限口径，见上）。 */
  readonly remainingAtLeast: number
  /** 本次分页跑了几轮：正常收尽时是实际轮数，达到安全上限时等于 `RECONCILE_MAX_ROUNDS`。 */
  readonly rounds: number
}

/**
 * 对账的取数条件：非终态、含归档、排除本进程在飞的 run。
 *
 * 排除列表每轮现取（不是开头取一次）：轮间可能有 run 起跑或收口，取快照会让
 * 「刚刚启动的 run」漏出排除名单、被当成孤儿判死。整段同步执行，两次取之间没有
 * 让出点，所以同一个 tick 内「取名单」与「查库」之间不会插入新的 run。
 */
export function reconcileFilter(runs: ReadonlyMap<string, RunState>): RunFilter {
  return {
    limit: RECONCILE_PAGE_SIZE,
    includeArchived: true,
    nonTerminal: true,
    excludeIds: [...runs.keys()],
  }
}

/**
 * 启动时对账：本进程无法恢复的非终态 run 收敛为 Failed。
 *
 * 写终态一律走 `finalize`（终态写入的唯一入口）：返回 `false` 说明列表与写入之间有
 * 别人先写了终态，这属于「已收敛」，不是错误。
 *
 * 用 `nonTerminal` 过滤而不是「最新 200 条」：归档只打标记、行只增不减，
 * 靠时间窗口翻页永远够不到最早卡住的那条 run。过滤后每轮取到的都是「还没收口的」，
 * 收口后自然掉出集合，循环必然收敛；安全上限只用来防 `finalize` 失效导致的死循环。
 *
 * 隐式契约：这里依赖 `RunStore` 实现支持 `RunFilter.nonTerminal`。第三方实现若忽略该过滤，
 * 每轮都会拿回同一批（已收口但仍在窗口里的）run，于是跑满上限后安全降级——
 * 收不了口，但不会死循环，且会留下带 run id 采样的告警供人工处理。
 *
 * 只收「本进程管不到」的 run：`#runs` 里在飞的 run 有自己的 `AbortController` 与收口路径，
 * 对账把它们判死会让库里 Failed、内存 Running、一条 `run.end` 都不落。排除走查询过滤
 * （`excludeIds`），不是取回后跳过——后者仍占 `nonTerminal` 页，会跑满上限并打假告警。
 */
export async function reconcile(ctx: RunHubContext): Promise<ReconcileReport> {
  let settled = 0

  for (let round = 0; round < RECONCILE_MAX_ROUNDS; round += 1) {
    const runs = await ctx.store.list(reconcileFilter(ctx.runs))
    if (runs.length === 0) return { settled, remainingAtLeast: 0, rounds: round }

    for (const run of runs) {
      const written = await ctx.store.finalize(run.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })
      if (written) settled += 1
    }
  }

  // 轮数用尽后再看一次「实际还剩谁」：每轮取批次都在 finalize 之前，直接拿最后一批当
  // 余量会把刚收口的 run 也报进去（全部收口了照样告警，采样全指向已收口 run）。
  // 这里必须重新查库，告警才能指向真正需要人工介入的那几条。
  const left = await ctx.store.list(reconcileFilter(ctx.runs))
  if (left.length === 0) return { settled, remainingAtLeast: 0, rounds: RECONCILE_MAX_ROUNDS }

  ctx.logger?.warn(
    {
      rounds: RECONCILE_MAX_ROUNDS,
      // 受 page size 限制：真实余量超过 200 时这里只报「至少 200」，是下限而不是精确值。
      // 要精确值需要另做计数查询，这里刻意不做——告警的作用是「让人去查」，不是出报表。
      remainingAtLeast: left.length,
      // 只取样本：告警要能指向「查哪几条」，不需要把 200 个 id 全打出来。
      sample: left.slice(0, RECONCILE_SAMPLE_SIZE).map((run) => run.id),
    },
    'reconcile 达到安全上限仍未取尽非终态 run：可能有 finalize 未生效的 run，需要人工介入'
  )

  return { settled, remainingAtLeast: left.length, rounds: RECONCILE_MAX_ROUNDS }
}
