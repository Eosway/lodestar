import type { ConfirmationOutcome, LodestarClient, RunDetail } from '@eosway/lodestar-client/contract'
import { describeError, isTerminal, type TerminalStatus } from '@eosway/lodestar-spec'
import { type Ref, type ShallowRef } from 'vue'

import type {
  LodestarMessage,
  LodestarRunStatus,
  LodestarTerminal,
  LodestarTerminalDivergence,
  LodestarTerminalStatus,
  LodestarTerminalUnverifiedReason,
  LodestarToolState,
  LodestarUiError,
} from '../types.js'
import { uiError } from './errors.js'
import type { RunState } from './state.js'

/** 终态校正的看门狗：一次即可，超时按「读不到权威记录」处理，不重试。 */
const RECONCILE_TIMEOUT_MS = 5000

/** 竞态重试的退避间隔：只重试一次，200–400ms 区间取值，不做轮询。 */
const RECONCILE_RETRY_DELAY_MS = 300

function warnDefault(message: string): void {
  // eslint-disable-next-line no-console -- 缺省观测通道；调用方可用 onDivergence 覆盖
  console.warn(`[lodestar-vue] ${message}`)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 服务端可能记录下来的四种结论；409 的 body 里带的 `decision` 只会是其中之一。 */
const CONFIRMATION_OUTCOMES: readonly ConfirmationOutcome[] = ['confirm', 'comment', 'cancel', 'expired']

/** 从 409 的 body 里取服务端既有结论；拿不到就返回 `undefined`（服务端个别竞态确实不给）。 */
export function outcomeOf(details: unknown): ConfirmationOutcome | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const decision = (details as { decision?: unknown }).decision
  return typeof decision === 'string' && (CONFIRMATION_OUTCOMES as readonly string[]).includes(decision) ? (decision as ConfirmationOutcome) : undefined
}

/** 解析 `expiresAt`；缺失或非法返回 `null`——不抛错，界面自行决定不显示倒计时。 */
export function parseExpiry(expiresAt: unknown): number | null {
  if (typeof expiresAt !== 'string') return null
  const at = Date.parse(expiresAt)
  return Number.isFinite(at) ? at : null
}

/**
 * 仅用于渲染：取终态的展示值，不区分权威性。
 *
 * 硬性禁止用它判断「是否已确认」——它把权威与未权威压成同一个字符串，正是那个信息的销毁点。
 * 任何据此行动的判断（关面板、上报成功、通知用户、写业务状态）都必须先窄化 `terminal.authoritative`。
 */
export function terminalStatusOf(terminal: LodestarTerminal | undefined): LodestarTerminalStatus | undefined {
  if (terminal === undefined) return undefined
  return terminal.authoritative ? terminal.status : terminal.provisionalStatus
}

/** 库里的终态到 UI 终态的映射；用 `Record<TerminalStatus, …>` 让新终态在编译期报缺。 */
const UI_TERMINAL_OF: Record<TerminalStatus, LodestarTerminalStatus> = {
  Completed: 'completed',
  Failed: 'failed',
  Cancelled: 'cancelled',
  Expired: 'expired',
}

/** 终态校正组所需的一切：状态对象、客户端，以及它读写的那几个 ref 与两个回调。 */
export interface TerminalDeps {
  run: RunState
  client: LodestarClient
  status: Ref<LodestarRunStatus>
  terminal: ShallowRef<LodestarTerminal | undefined>
  error: ShallowRef<LodestarUiError | undefined>
  messages: Ref<LodestarMessage[]>
  tools: Ref<LodestarToolState[]>
  runId: Ref<string | undefined>
  onDivergence?: (divergence: LodestarTerminalDivergence) => void
  clearPendingConfirmation: () => void
}

export function createTerminalCorrection(deps: TerminalDeps) {
  const { run, client, status, terminal, error, messages, tools, runId, onDivergence, clearPendingConfirmation } = deps

  function finalize(next: LodestarRunStatus, failure?: LodestarUiError): void {
    if (failure && !error.value) error.value = failure
    // 走到终态/停止，那条待确认请求都不可能再被采用：收掉它，别让弹窗挂在一轮已经结束的会话上。
    // 判据是「不可能再被采用」，不是「过期了」——过期判定仍然是服务端的事。
    clearPendingConfirmation()
    for (const message of messages.value) message.streaming = false
    for (const tool of tools.value) {
      if (tool.status !== 'running') continue
      // 成功的 run 里还挂着 `running` 的工具卡＝这一轮没等到它的结局，不是失败：
      // 「状态未知」画成红叉会让一次成功收口看起来像出事了。
      tool.status = next === 'completed' ? 'unknown' : 'cancelled'
    }
    status.value = next
    run.controller = undefined
  }

  function reportDivergence(divergence: LodestarTerminalDivergence): void {
    if (onDivergence) {
      try {
        onDivergence(divergence)
      } catch (caught) {
        warnDefault(`onDivergence 抛错，已忽略：${describeError(caught)}`)
      }
      return
    }
    warnDefault(`run ${divergence.runId} 终态不一致：事件=${divergence.eventStatus} 记录=${divergence.recordStatus}`)
  }

  function markProvisional(next: LodestarTerminalStatus, reason: LodestarTerminalUnverifiedReason, readError?: LodestarUiError): void {
    terminal.value =
      readError === undefined
        ? { authoritative: false, source: 'event', provisionalStatus: next, reason }
        : { authoritative: false, source: 'event', provisionalStatus: next, reason, readError }
  }

  /**
   * 读一次权威记录；失败即把终态降级为未权威（`record-unavailable`），返回 `undefined`。
   * 与校正主流程分开，是因为竞态重试要读第二次，而失败的处置完全相同。
   *
   * `eventStatus` 缺位（连接断掉、从未收到 `run.end`）时没有「事件视图」可降级：
   * 此时 `terminal` 保持 `undefined`，界面只说「状态待确认」，不猜。
   */
  async function readRecord(myGeneration: number, targetRunId: string, eventStatus: LodestarTerminalStatus | undefined): Promise<RunDetail | undefined> {
    try {
      return await client.getRun(targetRunId, { timeoutMs: RECONCILE_TIMEOUT_MS })
    } catch (caught) {
      if (myGeneration !== run.generation) return undefined
      if (eventStatus !== undefined) markProvisional(eventStatus, 'record-unavailable', uiError(caught))
      return undefined
    }
  }

  /**
   * 用库记录校正事件终态。库里还是非终态属**正常竞态**（终态写入略晚于 `run.end`），
   * 只做一次退避重试（`RECONCILE_RETRY_DELAY_MS`），仍非终态才降级为 `record-pending` 并停在 `Verifying`；
   * 全程不做轮询——收敛是服务端 `reconcile` 的职责，客户端只负责别撒谎。
   *
   * `eventStatus` 缺位时没有可对照的事件视图：不报 divergence，也不 `markProvisional`。
   */
  async function reconcileTerminal(myGeneration: number, targetRunId: string, eventStatus: LodestarTerminalStatus | undefined): Promise<void> {
    const first = await readRecord(myGeneration, targetRunId, eventStatus)
    if (myGeneration !== run.generation || first === undefined) return

    let record = first
    if (!isTerminal(record.run.status)) {
      await delay(RECONCILE_RETRY_DELAY_MS)
      if (myGeneration !== run.generation) return
      const retried = await readRecord(myGeneration, targetRunId, eventStatus)
      if (myGeneration !== run.generation || retried === undefined) return
      record = retried
      if (!isTerminal(record.run.status)) {
        // 读早了，不是矛盾：不报 divergence，终态仍未确认，`status` 留在 `Verifying`。
        if (eventStatus !== undefined) markProvisional(eventStatus, 'record-pending')
        return
      }
    }

    const recordStatus = record.run.status
    const settled = UI_TERMINAL_OF[recordStatus]
    // 没有事件视图时不存在「不一致」：连接断了，只说明本地没读到，不是两种说法的对撞。
    const divergence = eventStatus === undefined || settled === eventStatus ? undefined : { runId: targetRunId, eventStatus, recordStatus }
    if (divergence) reportDivergence(divergence)
    // 不变式：先落 status，再落 terminal，保证观察到 authoritative 时两者已一致。
    if (settled !== status.value) finalize(settled)
    terminal.value = { authoritative: true, source: 'record', status: settled, recordedStatus: recordStatus, divergence }
    // 错误同样以库为准：库说 Completed 时事件流里那条 error 就是过期信息，必须清掉；
    // 其余终态优先用库的 errorCode，库里没给则保留事件流已有的错误（此时它确实是真错）。
    if (settled === 'completed') {
      error.value = undefined
    } else if (record.run.errorCode !== undefined) {
      error.value = { code: record.run.errorCode, message: `终态以服务端记录为准（事件流报告 ${eventStatus ?? '未收口'}）` }
    }
  }

  function startReconcile(myGeneration: number, targetRunId: string, eventStatus: LodestarTerminalStatus | undefined): Promise<void> {
    const tracked = reconcileTerminal(myGeneration, targetRunId, eventStatus).finally(() => {
      if (run.reconcileInFlight === tracked) run.reconcileInFlight = undefined
    })
    run.reconcileInFlight = tracked
    return tracked
  }

  /**
   * 事件流提前断了（没收到 `run.end`，或订阅抛错）。
   *
   * 本地不再有事件可读，但**这一轮的结论只能由库给**（decision 26）：这里只落 `verifying`
   * ——spec 既有相位，含义是「连接中断，任务状态待确认」——再发一次校正，绝不自己宣布 failed。
   * `error` 照旧保留，消费方据此区分「为什么在确认」（`STREAM_ERROR` / 网络错误）。
   *
   * **不动待确认项**：确认的提交是 `POST /runs/:id/confirmations/:cid`，和 SSE 是两条独立通道。
   * 流断了，服务端那张卡还在 `pending` 里等，POST 照样能成功、run 照样往下走；清掉它等于把一个
   * 本来还能用的动作抹掉。它是否还有效由 POST 回来自证（202 收到 / 409 已裁决 / 404 找不到），
   * 不需要客户端先猜。
   */
  function markStreamLost(myGeneration: number, failure: LodestarUiError): void {
    if (myGeneration !== run.generation) return
    // 已经有权威结论时，连接断掉不改变它。
    if (terminal.value?.authoritative === true) return

    const targetRunId = runId.value
    if (targetRunId === undefined) {
      // 连 runId 都没有：库里没有可读的对象，这才允许直接下结论。
      finalize('failed', failure)
      return
    }

    run.streamLost = true
    if (!error.value) error.value = failure
    for (const message of messages.value) message.streaming = false
    status.value = 'verifying'
    run.controller = undefined
    if (run.reconcileInFlight === undefined) startReconcile(myGeneration, targetRunId, run.eventTerminal)
  }

  return { finalize, reportDivergence, markProvisional, readRecord, reconcileTerminal, startReconcile, markStreamLost }
}
