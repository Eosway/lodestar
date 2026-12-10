import { describeError, type RunEndReason, type RunEndStatus } from '@eosway/lodestar-spec'

/** 有工具调用且全部失败时，任务没有产出可验证的业务结果。 */
export function resolveRunStatus(attempted: number, succeeded: number): 'completed' | 'failed' {
  return attempted > 0 && succeeded === 0 ? 'failed' : 'completed'
}

/** `run.end` 的终态；`error` 有值时要先发一条 `error` 事件再发 `run.end`。 */
export interface TerminalOutcome {
  /** 词表由 spec 的 `RUN_END_STATUSES` 推导：这里再写一遍就是第二个真相。 */
  readonly status: RunEndStatus
  /**
   * 中止的细分原因；只有「同一终态、不同来由」的路径才带（`cancelled` 的三个来由）。
   * 词表由 spec 的 `RUN_END_REASONS` 推导，同样不在这里另写一份。
   */
  readonly reason?: RunEndReason
  readonly error?: { readonly code: 'TIMEOUT' | 'INTERNAL'; readonly message: string }
}

export interface TerminalInput {
  readonly aborted: boolean
  readonly reason?: unknown
  readonly attempted: number
  readonly succeeded: number
  /** `agent.prompt()` 抛出来的错误；正常 resolve 时为 undefined。 */
  readonly error?: unknown
}

function abortMessage(reason: unknown): string {
  return typeof reason === 'string' && reason.length > 0 ? `运行被中止：${reason}` : '运行被中止'
}

/**
 * 决定一个 run 的终态：**中止原因优先于调用统计**（decision 31）。
 *
 * `agent.abort()` 之后 `agent.prompt()` 是正常 resolve 的，只看调用统计会把取消与
 * 超时都记成 `completed`——一个说成功的即时视图比没有视图更糟。正常路径与异常路径
 * 共用这一个判断，避免两条路径再次分叉。
 */
export function resolveTerminalOutcome(input: TerminalInput): TerminalOutcome {
  if (input.aborted) {
    // 三个来由同落 `cancelled`，靠 `reason` 区分：客户端据此说清「你取消了 / 你驳回了 / 确认到期」。
    // 除这三个词以外（含 `timeout`）一个字都不改：别的 abort 仍是「失败」，没有第二套语义。
    if (input.reason === 'cancelled') return { status: 'cancelled', reason: 'user_cancelled' }
    if (input.reason === 'user_rejected') return { status: 'cancelled', reason: 'user_rejected' }
    if (input.reason === 'confirmation_expired') return { status: 'cancelled', reason: 'confirmation_expired' }
    // 挂起不是中止：工具没执行、条目里留了一条待批的调用，这一轮就是**正常结束**。
    // 它不带 `reason`（`reason` 是 `cancelled` 的细分，这里不是 cancelled），也不发 `error`。
    if (input.reason === 'approval_pending') return { status: 'completed' }
    if (input.reason === 'timeout') return { status: 'failed', error: { code: 'TIMEOUT', message: '运行超时，已终止' } }
    return { status: 'failed', error: { code: 'INTERNAL', message: abortMessage(input.reason) } }
  }

  if (input.error !== undefined) {
    return { status: 'failed', error: { code: 'INTERNAL', message: describeError(input.error) } }
  }

  return { status: resolveRunStatus(input.attempted, input.succeeded) }
}
