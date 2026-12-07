import { LodestarError, type ConfirmationDecision, type ConfirmationOutcome, type LodestarClient } from '@eosway/lodestar-client/contract'

import type { LodestarConfirmationResult, LodestarTerminalStatus } from '../types.js'
import { uiError } from './errors.js'
import type { RunState } from './state.js'

/** 确认倒计时的刷新间隔：界面显示到秒，1s 足够；不引入定时库。 */
const CONFIRMATION_TICK_MS = 1000

/** 服务端可能记录下来的四种结论；409 的 body 里带的 `decision` 只会是其中之一。 */
const CONFIRMATION_OUTCOMES: readonly ConfirmationOutcome[] = ['confirm', 'comment', 'cancel', 'expired']

/** 从 409 的 body 里取服务端既有结论；拿不到就返回 `undefined`（服务端个别竞态确实不给）。 */
function outcomeOf(details: unknown): ConfirmationOutcome | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const decision = (details as { decision?: unknown }).decision
  return typeof decision === 'string' && (CONFIRMATION_OUTCOMES as readonly string[]).includes(decision) ? (decision as ConfirmationOutcome) : undefined
}

/** 解析 `expiresAt`；缺失或非法返回 `null`——不抛错，界面自行决定不显示倒计时。 */
function parseExpiry(expiresAt: unknown): number | null {
  if (typeof expiresAt !== 'string') return null
  const at = Date.parse(expiresAt)
  return Number.isFinite(at) ? at : null
}

/**
 * 确认组所需的注入面：**只有从 `run` 之外来的东西**。
 *
 * 状态与 ref 一律从 `run` 上取，理由同 `TerminalDeps`：同一份状态被拆成两个名字传进来，
 * 传错一个 ref 是类型系统拦不住的合法错误。
 */
interface ConfirmationDeps {
  run: RunState
  client: LodestarClient
  startReconcile: (myGeneration: number, targetRunId: string, eventStatus: LodestarTerminalStatus | undefined) => Promise<void>
}

export function createConfirmationOps(deps: ConfirmationDeps) {
  const { run, client, startReconcile } = deps
  const { pendingConfirmation, confirmationResult, confirmationRemainingMs, error, runId } = run

  /** 重算剩余毫秒；到 0 停表但**不动任何状态**：收弹窗是服务端 `confirmation.expired` 的事。 */
  function refreshRemaining(expiresAtMs: number): void {
    const remaining = Math.max(0, expiresAtMs - Date.now())
    confirmationRemainingMs.value = remaining
    if (remaining === 0) run.stopConfirmationTimer()
  }

  /** 每收到一条 `confirmation.required` 就重开计时：先停旧表，避免上一轮的 interval 留着继续写值。 */
  function startConfirmationTimer(expiresAt: unknown): void {
    run.stopConfirmationTimer()
    const expiresAtMs = parseExpiry(expiresAt)
    if (expiresAtMs === null) {
      confirmationRemainingMs.value = null
      return
    }
    refreshRemaining(expiresAtMs)
    if (confirmationRemainingMs.value === 0) return
    run.confirmationTimer = setInterval(() => refreshRemaining(expiresAtMs), CONFIRMATION_TICK_MS)
    // Node 的 interval 会把进程吊住；浏览器里是 number，没有 unref，故只在存在时调用。
    ;(run.confirmationTimer as unknown as { unref?: () => void }).unref?.()
  }

  /**
   * 提交一次确认动作。
   *
   * 409 `confirmation_already_decided` 不是错误：用户连点两次、或在另一个标签页已经决过，都是常态。
   * 这里静默收敛到服务端结论（写进 `confirmationResult`），不写 `error`、不抛——否则界面会连弹两次错误。
   * 404 则说明这条确认已经不存在，弹窗没有意义：关掉它并把原因报出来。
   */
  async function submitConfirmation(decision: ConfirmationDecision, comment?: string): Promise<LodestarConfirmationResult | undefined> {
    const target = pendingConfirmation.value
    const activeRunId = runId.value
    if (target === null || activeRunId === undefined) return undefined

    // 同一张卡只允许一条在飞请求：连点两次的第二次请求会拿到 409，把第一次的真实结果改写成
    // `already-decided`。复用同一个 promise，重复点击既不重复发请求，也拿到同一份结论。
    if (run.confirmationInFlight?.confirmationId === target.confirmationId) return run.confirmationInFlight.promise

    const promise = sendConfirmation(activeRunId, target.confirmationId, decision, comment).finally(() => {
      if (run.confirmationInFlight?.promise === promise) run.confirmationInFlight = undefined
    })
    run.confirmationInFlight = { confirmationId: target.confirmationId, promise }
    return promise
  }

  async function sendConfirmation(
    activeRunId: string,
    confirmationId: string,
    decision: ConfirmationDecision,
    comment?: string
  ): Promise<LodestarConfirmationResult | undefined> {
    const myGeneration = run.generation
    try {
      const response = await client.confirmRun(activeRunId, confirmationId, comment === undefined ? { decision } : { decision, comment })
      if (myGeneration !== run.generation) return undefined

      const result: LodestarConfirmationResult = { confirmationId, decision: response.decision, origin: 'submitted' }
      confirmationResult.value = result
      if (pendingConfirmation.value?.confirmationId === confirmationId) run.clearPendingConfirmation()
      error.value = undefined
      run.errorConfirmationId = undefined
      // 流已经断了：这一轮的终态没有事件可等，POST 被接受不等于 run 已经成功。
      // 不补这一次校正，用户点了确认、服务端也收了，界面却永远停在 `verifying`。
      if (run.streamLost && run.reconcileInFlight === undefined) void startReconcile(myGeneration, activeRunId, run.eventTerminal)
      return result
    } catch (caught) {
      if (myGeneration !== run.generation) return undefined

      if (caught instanceof LodestarError && caught.code === 'confirmation_already_decided') {
        // 以服务端既有结论为准：不铸牌、不报错，`decision` 可能是 `expired`，交给 UI 分开显示。
        const result: LodestarConfirmationResult = {
          confirmationId,
          decision: outcomeOf(caught.details),
          origin: 'already-decided',
        }
        confirmationResult.value = result
        if (pendingConfirmation.value?.confirmationId === confirmationId) run.clearPendingConfirmation()
        return result
      }

      if (caught instanceof LodestarError && caught.code === 'confirmation_not_found') {
        if (pendingConfirmation.value?.confirmationId === confirmationId) run.clearPendingConfirmation()
      }
      // 这条报错属于这张卡：同一张卡重发时要留着，换了一张卡才算过期。
      run.errorConfirmationId = confirmationId
      error.value = uiError(caught)
      return undefined
    }
  }

  /** 调用方点的那一下（`reject` 要带理由）。与服务端 `decision` 三值同名，只差 `comment` 这个名字。 */
  type DecideKind = 'confirm' | 'reject' | 'cancel'

  /**
   * 一次裁决的入口。
   *
   * 三个动作此前是三个方法，各自的错误映射要各写一遍；合成一个 `decide` 之后，
   * 「409 收敛、404 关卡、空理由本地拦」只有一条路径，调用方也只有一种调用形状。
   */
  function decide(kind: 'confirm' | 'cancel'): Promise<LodestarConfirmationResult | undefined>
  function decide(kind: 'reject', comment: string): Promise<LodestarConfirmationResult | undefined>
  function decide(kind: DecideKind, comment?: string): Promise<LodestarConfirmationResult | undefined> {
    // 面板是 JS（没有 `lang="ts"` 把关）：`decide('confrim')` 会一路把 `{ decision: 'confrim' }` 发到
    // 服务端，换回一个 `invalid_decision`——用户点了确认，界面却报「决策非法」。
    // 这里**同步抛**而不是写 `error.value`：拼错是调用方的编程错误，不是用户操作失败，
    // 该在调用点就炸（与旧 API 拼错即 TypeError 同一位置），而不是伪装成一次失败的确认。
    if (kind !== 'confirm' && kind !== 'reject' && kind !== 'cancel') {
      throw new LodestarError('INVALID_ARGUMENT', `unknown confirmation decision: ${String(kind)}`)
    }
    if (kind === 'reject') {
      // 空理由等于没说「为什么不行」，服务端也会 400 invalid_comment；这里先拦住，省一次注定失败的往返。
      if (comment === undefined || comment.trim().length === 0) {
        run.errorConfirmationId = pendingConfirmation.value?.confirmationId
        error.value = { code: 'invalid_comment', message: '提意见需要填写理由' }
        // 这个分支是「用户操作不完整」，与上面的拼错不同：调用方照常 `await` 即可，
        // 但 `decide` 已不是 async（为了能同步抛），所以这里显式返回一个还是 Promise 的值。
        return Promise.resolve(undefined)
      }
      return submitConfirmation('comment', comment)
    }
    // `confirm` / `cancel` 不上行意见：wire 契约里只有 `comment` 决策带理由。
    return submitConfirmation(kind)
  }

  return { startConfirmationTimer, decide }
}
