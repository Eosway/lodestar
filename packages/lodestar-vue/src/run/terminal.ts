import type { LodestarClient, RunDetail } from '@eosway/lodestar-client/contract'
import { describeError, isTerminal, type TerminalStatus } from '@eosway/lodestar-spec'

import type { LodestarRunStatus, LodestarTerminalDivergence, LodestarTerminalStatus, LodestarTerminalUnverifiedReason, LodestarUiError } from '../types.js'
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

/** 库里的终态到 UI 终态的映射；用 `Record<TerminalStatus, …>` 让新终态在编译期报缺。 */
const UI_TERMINAL_OF: Record<TerminalStatus, LodestarTerminalStatus> = {
  Completed: 'completed',
  Failed: 'failed',
  Cancelled: 'cancelled',
  Expired: 'expired',
}

/**
 * 终态校正组所需的注入面：**只有从 `run` 之外来的东西**。
 *
 * 状态与 ref 一律从 `run` 上取（`const { status, terminal, … } = run`）：它们是同一个对象的字段，
 * 另开一份 deps 字段只会让「传进来的 `status` 是不是 `run.status`」变成类型不拦的合法错误。
 */
interface TerminalDeps {
  run: RunState
  client: LodestarClient
  onDivergence?: (divergence: LodestarTerminalDivergence) => void
}

export function createTerminalCorrection(deps: TerminalDeps) {
  const { run, client, onDivergence } = deps
  const { status, terminal, error, messages, tools, runId } = run

  function finalize(next: LodestarRunStatus, failure?: LodestarUiError): void {
    if (failure && !error.value) error.value = failure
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
    // `needsInput` 是事件视图的一部分（与 `provisionalStatus` 同源）：`run.end` 说缺参、
    // 权威读取还没回来时，面板要能显示「补齐参数就能继续」。只在 `true` 时设键。
    const needsInput = run.eventNeedsInput === true
    terminal.value =
      readError === undefined
        ? { authoritative: false, source: 'event', provisionalStatus: next, reason, ...(needsInput ? { needsInput: true } : {}) }
        : { authoritative: false, source: 'event', provisionalStatus: next, reason, readError, ...(needsInput ? { needsInput: true } : {}) }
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
    // 缺参标记**只从记录来**：`run.needsInput === true` 才设键。
    // 事件里的 `eventNeedsInput` 一律不参与——记录落库可能晚于 `run.end`，以事件的值抄进权威形态
    // 等于把一个库还没承认的说法当成事实（V4/M4 钉的就是这个）。
    const needsInput = record.run.needsInput === true
    terminal.value = {
      authoritative: true,
      source: 'record',
      status: settled,
      recordedStatus: recordStatus,
      divergence,
      ...(needsInput ? { needsInput: true } : {}),
    }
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
   * **不动待审批项**：审批的提交是 `POST /conversations/:cid/items/:itemId/approval`，和 SSE 是两条独立通道。
   * 流断了，服务端那条调用还在 `pending` 里等，POST 照样能成功、run 照样往下走；清掉它等于把一个
   * 本来还能用的动作抹掉。它是否还有效由 POST 回来自证（202 收到 / 409 已裁决 / 404 找不到），
   * 不需要客户端先猜。
   */
  function markStreamLost(myGeneration: number, failure: LodestarUiError): void {
    if (myGeneration !== run.generation) return
    // 已经有权威结论时，连接断掉不改变它：这是本函数的契约，不是当前调用图的巧合。
    // 今天它不可达（`use-lodestar-task-run.ts` 的两个调用点同一次 `start()` 里互斥），
    // 但 `markStreamLost` 经 barrel 导出，且多轮历史回放会引入第三个调用点——那时缺这条守卫
    // 会把已定论的终态退回 `verifying`。保留并在这里写明前提，不按死代码删。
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

  return { finalize, markProvisional, startReconcile, markStreamLost }
}
