import type { RunHubContext, RunState } from './contracts.js'

/**
 * 武装墙钟：从当前剩余预算起算。
 *
 * 预算只在两种情况下变化：启动时按 `timeoutMs` 设定、等待确认时暂停扣减。
 */
export function armTimeout(ctx: RunHubContext, state: RunState): void {
  if (state.budgetMs === undefined || state.timer !== undefined) return

  state.deadline = Date.now() + state.budgetMs
  const timer = setTimeout(() => {
    state.timer = undefined
    state.deadline = undefined
    state.stopReason ??= 'timeout'
    state.controller.abort('timeout')
    // 与取消同理：任务正卡在确认的 `await` 上，abort 不会替它落地。
    // 这里必须主动结掉，否则收口永远等不到那个已经中止的任务。
    void ctx.clearPending(state, { kind: 'expired' }, 'expired')
  }, state.budgetMs)
  // 定时器不该把进程留住：测试与 CLI 里一次两分钟的等待不该变成退出阻塞。
  timer.unref?.()
  state.timer = timer
}

/** 暂停墙钟：把剩余预算扣到 `budgetMs`，未武装（或已暂停）时什么也不做。 */
export function pauseTimeout(state: RunState): void {
  if (state.timer === undefined) return

  clearTimeout(state.timer)
  state.timer = undefined
  if (state.deadline !== undefined) state.budgetMs = Math.max(0, state.deadline - Date.now())
  state.deadline = undefined
}

/**
 * 恢复墙钟：按剩余预算重新起算。
 *
 * 收口与中止路径**不许**恢复——给已经结束的 run 重新武装定时器，只会在 `done` 之后再补一次
 * 超时 abort 与第二次终态。判据写在这里而不是靠调用方「记得别调」。
 */
export function resumeTimeout(ctx: RunHubContext, state: RunState): void {
  if (state.done || state.controller.signal.aborted) return
  armTimeout(ctx, state)
}
