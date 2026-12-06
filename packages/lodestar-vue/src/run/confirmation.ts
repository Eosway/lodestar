import { LodestarError, type ConfirmationDecision, type ConfirmationRequest, type LodestarClient } from '@eosway/lodestar-client/contract'
import { type Ref, type ShallowRef } from 'vue'

import type { LodestarConfirmationResult, LodestarTerminalStatus, LodestarUiError } from '../types.js'
import { uiError } from './errors.js'
import type { RunState } from './state.js'
import { outcomeOf, parseExpiry } from './terminal.js'

/** 确认倒计时的刷新间隔：界面显示到秒，1s 足够；不引入定时库。 */
const CONFIRMATION_TICK_MS = 1000

/** 确认组所需的一切：状态对象、客户端，以及它读写的那几个 ref 与终态校正的入口。 */
export interface ConfirmationDeps {
  run: RunState
  client: LodestarClient
  pendingConfirmation: Ref<ConfirmationRequest | null>
  confirmationResult: ShallowRef<LodestarConfirmationResult | undefined>
  confirmationRemainingMs: ShallowRef<number | null>
  error: ShallowRef<LodestarUiError | undefined>
  runId: Ref<string | undefined>
  startReconcile: (myGeneration: number, targetRunId: string, eventStatus: LodestarTerminalStatus | undefined) => Promise<void>
}

export function createConfirmationOps(deps: ConfirmationDeps) {
  const { run, client, pendingConfirmation, confirmationResult, confirmationRemainingMs, error, runId, startReconcile } = deps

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
   * 清掉待确认项。
   *
   * 判定「这一轮确认已经过去」只靠事件流，不看本地是否提交过：用户可能在别的标签页确认、
   * 也可能提交失败后服务端照样推进。留着不清会让弹窗在结论已定后还挂着。
   */
  function clearPendingConfirmation(): void {
    pendingConfirmation.value = null
    run.stopConfirmationTimer()
    confirmationRemainingMs.value = null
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
      if (pendingConfirmation.value?.confirmationId === confirmationId) clearPendingConfirmation()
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
        if (pendingConfirmation.value?.confirmationId === confirmationId) clearPendingConfirmation()
        return result
      }

      if (caught instanceof LodestarError && caught.code === 'confirmation_not_found') {
        if (pendingConfirmation.value?.confirmationId === confirmationId) clearPendingConfirmation()
      }
      // 这条报错属于这张卡：同一张卡重发时要留着，换了一张卡才算过期。
      run.errorConfirmationId = confirmationId
      error.value = uiError(caught)
      return undefined
    }
  }

  // 确认不带意见：wire 契约只让 `comment` 决策上行意见，留个用不上的参数等于给调用方一个谎。
  const confirm = () => submitConfirmation('confirm')

  const reject = async (comment: string): Promise<LodestarConfirmationResult | undefined> => {
    // 空理由等于没说「为什么不行」，服务端也会 400 invalid_comment；这里先拦住，省一次注定失败的往返。
    if (comment.trim().length === 0) {
      run.errorConfirmationId = pendingConfirmation.value?.confirmationId
      error.value = { code: 'invalid_comment', message: '提意见需要填写理由' }
      return undefined
    }
    return submitConfirmation('comment', comment)
  }

  const cancel = () => submitConfirmation('cancel')

  return { refreshRemaining, startConfirmationTimer, clearPendingConfirmation, submitConfirmation, confirm, reject, cancel }
}
