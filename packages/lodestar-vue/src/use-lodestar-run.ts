import {
  LodestarError,
  type ConfirmationDecision,
  type ConfirmationOutcome,
  type ConfirmationRequest,
  type IdempotencyLookup,
  type LodestarClient,
  type RunDetail,
} from '@eosway/lodestar-client/contract'
import {
  isTerminal,
  type ConfirmationExpiredPayload,
  type MessageDeltaPayload,
  type RunEndPayload,
  type SseEnvelope,
  type TerminalStatus,
  type ToolEndPayload,
  type ToolStartPayload,
  type UiNavigatePayload,
} from '@eosway/lodestar-spec'
import { onScopeDispose, ref, shallowRef } from 'vue'

import type {
  LodestarConfirmationResult,
  LodestarMessage,
  LodestarRunStatus,
  LodestarTerminal,
  LodestarTerminalDivergence,
  LodestarTerminalStatus,
  LodestarTerminalUnverifiedReason,
  LodestarToolState,
  LodestarUiError,
  UseLodestarRunOptions,
} from './types.js'

/** 终态校正的看门狗：一次即可，超时按「读不到权威记录」处理，不重试。 */
const RECONCILE_TIMEOUT_MS = 5000

/** 竞态重试的退避间隔：只重试一次，200–400ms 区间取值，不做轮询。 */
const RECONCILE_RETRY_DELAY_MS = 300

/** 确认倒计时的刷新间隔：界面显示到秒，1s 足够；不引入定时库。 */
const CONFIRMATION_TICK_MS = 1000

/** 提交一次 run 的总预算：首发 + 至多一次重试合计，重试用剩下的量。 */
const CREATE_RUN_BUDGET_MS = 20_000

/**
 * 重试门槛：剩余预算低于此值就不再发第二次。
 *
 * 一个注定超时的重试不会让它更可能成功，只会多留一条失败记录、多占一次连接。
 */
const CREATE_RUN_RETRY_FLOOR_MS = 500

/**
 * 中止后那次「这条提交落地了吗」的探测预算。
 *
 * 它只发一次、必须快速失败：探测是收尾的附加动作，不许把 stop() 变成一次等待。
 */
const ABORT_RECOVERY_BUDGET_MS = 5_000

/**
 * 一次提交一个键，本轮的至多一次重试复用同一个。
 *
 * 跨轮复用另有规则（见 `replayableSubmission`）：只有「上一轮没拿到响应」且「文本完全相同」才复用。
 *
 * `crypto.randomUUID` 只在安全上下文（https / localhost）里存在；非安全上下文退化成
 * 时间戳 + 随机串，仍满足「同一轮内唯一、跨轮不同」的用途——服务端只拿它做去重，不验强度。
 */
function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/**
 * 只有「没拿到任何 HTTP 响应」才值得重试。
 *
 * 请求可能已经到达服务端（写进去了、响应丢了），用同一个提交键重放由服务端去重；
 * 有 HTTP 状态码的错误（4xx/5xx）说明服务端已经表态，重试只会把同一个拒绝再演一遍。
 */
function withoutResponse(caught: unknown): boolean {
  return caught instanceof LodestarError && caught.code === 'NETWORK_ERROR'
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

function uiError(error: unknown): LodestarUiError {
  if (error instanceof LodestarError) return { code: error.code, message: error.message }
  return { message: error instanceof Error ? error.message : String(error) }
}

function warnDefault(message: string): void {
  // eslint-disable-next-line no-console -- 缺省观测通道；调用方可用 onDivergence 覆盖
  console.warn(`[lodestar-vue] ${message}`)
}

/** 服务端可能记录下来的四种结论；409 的 body 里带的 `decision` 只会是其中之一。 */
const CONFIRMATION_OUTCOMES: readonly ConfirmationOutcome[] = ['confirm', 'comment', 'cancel', 'expired']

/** 从 409 的 body 里取服务端既有结论；拿不到就返回 `undefined`（服务端个别竞态确实不给）。 */
function outcomeOf(details: unknown): ConfirmationOutcome | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const decision = (details as { decision?: unknown }).decision
  return typeof decision === 'string' && (CONFIRMATION_OUTCOMES as readonly string[]).includes(decision) ? (decision as ConfirmationOutcome) : undefined
}

export function useLodestarRun(client: LodestarClient, options: UseLodestarRunOptions = {}) {
  const status = ref<LodestarRunStatus>('idle')
  const terminal = shallowRef<LodestarTerminal>()
  const runId = ref<string>()
  const lastEventId = ref<string>()
  const messages = ref<LodestarMessage[]>([])
  const tools = ref<LodestarToolState[]>([])
  const error = shallowRef<LodestarUiError>()
  /** 待确认请求：原样承载事件载荷，不在本包脱敏或拼摘要。 */
  const pendingConfirmation = shallowRef<ConfirmationRequest | null>(null)
  const confirmationResult = shallowRef<LodestarConfirmationResult>()
  /**
   * 剩余毫秒，**纯展示**：到 0 就停在 0，不清挂起项、不写结论、不调接口。
   * `expiresAt` 缺失或解析失败时为 `null`（界面自行决定不显示倒计时）。
   */
  const confirmationRemainingMs = shallowRef<number | null>(null)
  let confirmationTimer: ReturnType<typeof setInterval> | undefined
  /**
   * 同一 `confirmationId` 的在飞提交。
   *
   * 连点两次必须是**一次** POST：第二次请求到得晚，服务端会回 409 `confirmation_already_decided`，
   * 于是第一次真实结果被改写成 `already-decided`——自己抹掉自己的结论。
   * 后续调用直接复用这个 promise，不再发请求。
   */
  let confirmationInFlight: { confirmationId: string; promise: Promise<LodestarConfirmationResult | undefined> } | undefined
  /**
   * 当前 `error` 归属哪条确认（提交/校验失败才有）。
   *
   * `confirmation.required` 到达时只清「不属于这张新卡」的旧错误：上一轮的 `STREAM_ERROR` 该消失，
   * 而当前卡自己的报错不该被同一张卡的重发抹掉。
   */
  let errorConfirmationId: string | undefined
  let controller: AbortController | undefined
  let generation = 0
  /**
   * 已经发起过几轮 `start()`。
   *
   * 与 `generation` 的区别：`generation` 在**中止**时也会前进（`abortActive()` 就做这件事），
   * 所以「`myGeneration !== generation`」只说明「这一轮被中止了」，分不出「用户又发了下一句」。
   * 探测回来时要判的正是后者：新的一轮已经开始，本代不得再写 `runId`/`recoveredRunId`。
   */
  let latestStart = 0
  let sawRunEnd = false
  /** 事件流给出的终态；校正与再校正都以它为「事件视图」。连接断掉时它可能始终缺位。 */
  let eventTerminal: LodestarTerminalStatus | undefined
  /**
   * 事件流提前断了（没收到 `run.end`，或订阅抛错）。
   *
   * 它只表示「本地不再有事件可读」，不是结论：结论仍然只能由权威校正给。
   * 存在的意义是给 `reconcile()` 一个显式的进入条件——否则没有 `run.end` 时
   * `eventTerminal` 一直缺位，校正永远发不出去。
   */
  let streamLost = false
  /** 在飞的校正请求；同一时刻最多一个，避免补发把请求叠起来。 */
  let reconcileInFlight: Promise<void> | undefined
  /**
   * 上一次「请求可能已到达服务端、但本地始终没拿到结果」的提交。
   *
   * 服务端按 `(actor, idempotency-key)` 去重、**不比对 body**，所以丢掉键的代价是同一个句子变成第二个 run
   * （第一次可能已经写了）；反过来，文本不同却复用键，会把旧 run 当成新提交返回。故复用条件是：
   * 「上一轮无响应失败」且「文本完全相同」。清空时机是「**结果已知**」：拿到 runId（run 已经落地，
   * 要么继续跟踪、要么被 cancelRun 兜住），或根本没有请求在飞（还没开始、或早已收口）；
   * **用户中止本身不算结果已知**——创建阶段中止时请求可能已经到达服务端，键必须留着。
   */
  let replayableSubmission: { text: string; key: string } | undefined

  /**
   * 中止后找回的那条 run（`decision 46`）。
   *
   * 只在中止且手上没有 `runId` 时出现：说明这次提交其实已经在服务端落地。
   * 命中终态时它是唯一的痕迹——这条 run 已经跑完，界面据此告诉用户「它其实完成了」，
   * 而不是让一句被停止的任务悄悄变成幽灵记录。
   */
  const recoveredRunId = ref<string>()

  async function recoverAfterAbort(key: string, myStart: number): Promise<boolean> {
    let found: IdempotencyLookup | undefined
    try {
      // 不传这一轮已中止的 signal（传了立刻失败）；给一个小的独立预算，探测不许拖住收口。
      found = await client.findRunByIdempotencyKey(key, { timeoutMs: ABORT_RECOVERY_BUDGET_MS })
    } catch {
      // 探测本身失败（网络断）：保持既有行为，键仍留在槽位里，重发同一句还能按 key 重放回来。
      return false
    }
    if (found === undefined) return false

    // 探测是异步的：回来时用户可能已经又发了一句（新一轮先填上了 `runId`）。
    // 这时只能「按 id 收拾旧 run」，绝不能写本代状态——`runId`/`recoveredRunId` 属于新的一轮，
    // 被旧值覆写会让界面短暂展示旧 run，并把 `recoveredRunId` 粘在一条与新提交无关的记录上。
    if (myStart !== latestStart) {
      if (!isTerminal(found.status)) {
        await client.cancelRun(found.runId, { timeoutMs: ABORT_RECOVERY_BUDGET_MS }).catch(() => {})
      }
      // 结果已知（服务端确实有这条 run），键的使命结束；但这条旧 run 不归本代显示。
      return true
    }

    runId.value = found.runId
    // 已经结束的任务不取消：停止只该停「还在跑的」。把一条已完成的任务取消掉才是真错。
    if (isTerminal(found.status)) {
      recoveredRunId.value = found.runId
      return true
    }
    // 409（刚好在探测与取消之间跑完）由 client 视为已结束，不冒到 `error` 上。
    await client.cancelRun(found.runId, { timeoutMs: ABORT_RECOVERY_BUDGET_MS }).catch(() => {})
    return true
  }

  function resetState(): void {
    runId.value = undefined
    recoveredRunId.value = undefined
    lastEventId.value = undefined
    messages.value = []
    tools.value = []
    error.value = undefined
    terminal.value = undefined
    pendingConfirmation.value = null
    confirmationResult.value = undefined
    stopConfirmationTimer()
    confirmationInFlight = undefined
    errorConfirmationId = undefined
    eventTerminal = undefined
    reconcileInFlight = undefined
    sawRunEnd = false
    streamLost = false
  }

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
    controller = undefined
  }

  function abortActive(): number {
    generation += 1
    controller?.abort()
    controller = undefined
    return generation
  }

  function reportDivergence(divergence: LodestarTerminalDivergence): void {
    if (options.onDivergence) {
      try {
        options.onDivergence(divergence)
      } catch (caught) {
        warnDefault(`onDivergence 抛错，已忽略：${caught instanceof Error ? caught.message : String(caught)}`)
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
      if (myGeneration !== generation) return undefined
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
    if (myGeneration !== generation || first === undefined) return

    let record = first
    if (!isTerminal(record.run.status)) {
      await delay(RECONCILE_RETRY_DELAY_MS)
      if (myGeneration !== generation) return
      const retried = await readRecord(myGeneration, targetRunId, eventStatus)
      if (myGeneration !== generation || retried === undefined) return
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
      if (reconcileInFlight === tracked) reconcileInFlight = undefined
    })
    reconcileInFlight = tracked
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
    if (myGeneration !== generation) return
    // 已经有权威结论时，连接断掉不改变它。
    if (terminal.value?.authoritative === true) return

    const targetRunId = runId.value
    if (targetRunId === undefined) {
      // 连 runId 都没有：库里没有可读的对象，这才允许直接下结论。
      finalize('failed', failure)
      return
    }

    streamLost = true
    if (!error.value) error.value = failure
    for (const message of messages.value) message.streaming = false
    status.value = 'verifying'
    controller = undefined
    if (reconcileInFlight === undefined) startReconcile(myGeneration, targetRunId, eventTerminal)
  }

  function stopConfirmationTimer(): void {
    if (confirmationTimer === undefined) return
    clearInterval(confirmationTimer)
    confirmationTimer = undefined
  }

  /** 解析 `expiresAt`；缺失或非法返回 `null`——不抛错，界面自行决定不显示倒计时。 */
  function parseExpiry(expiresAt: unknown): number | null {
    if (typeof expiresAt !== 'string') return null
    const at = Date.parse(expiresAt)
    return Number.isFinite(at) ? at : null
  }

  /** 重算剩余毫秒；到 0 停表但**不动任何状态**：收弹窗是服务端 `confirmation.expired` 的事。 */
  function refreshRemaining(expiresAtMs: number): void {
    const remaining = Math.max(0, expiresAtMs - Date.now())
    confirmationRemainingMs.value = remaining
    if (remaining === 0) stopConfirmationTimer()
  }

  /** 每收到一条 `confirmation.required` 就重开计时：先停旧表，避免上一轮的 interval 留着继续写值。 */
  function startConfirmationTimer(expiresAt: unknown): void {
    stopConfirmationTimer()
    const expiresAtMs = parseExpiry(expiresAt)
    if (expiresAtMs === null) {
      confirmationRemainingMs.value = null
      return
    }
    refreshRemaining(expiresAtMs)
    if (confirmationRemainingMs.value === 0) return
    confirmationTimer = setInterval(() => refreshRemaining(expiresAtMs), CONFIRMATION_TICK_MS)
    // Node 的 interval 会把进程吊住；浏览器里是 number，没有 unref，故只在存在时调用。
    ;(confirmationTimer as unknown as { unref?: () => void }).unref?.()
  }

  /**
   * 清掉待确认项。
   *
   * 判定「这一轮确认已经过去」只靠事件流，不看本地是否提交过：用户可能在别的标签页确认、
   * 也可能提交失败后服务端照样推进。留着不清会让弹窗在结论已定后还挂着。
   */
  function clearPendingConfirmation(): void {
    pendingConfirmation.value = null
    stopConfirmationTimer()
    confirmationRemainingMs.value = null
  }

  function handleEvent(event: SseEnvelope, myGeneration: number, expectedRunId: string): void {
    if (myGeneration !== generation || event.runId !== expectedRunId) return

    lastEventId.value = String(event.seq)
    options.onEvent?.(event)

    switch (event.type) {
      case 'message.delta': {
        const { text } = event.payload as MessageDeltaPayload
        if (typeof text !== 'string' || text.length === 0) return

        const last = messages.value[messages.value.length - 1]
        if (last?.role === 'assistant' && last.streaming) last.text += text
        else messages.value.push({ id: `assistant-${event.seq}`, role: 'assistant', text, streaming: true })
        return
      }
      case 'message.end': {
        const payload = event.payload as MessageDeltaPayload
        const last = messages.value[messages.value.length - 1]
        if (last?.role === 'assistant') {
          if (typeof payload.text === 'string' && payload.text.length > 0) last.text = payload.text
          last.streaming = false
        } else if (typeof payload.text === 'string' && payload.text.length > 0) {
          messages.value.push({ id: `assistant-${event.seq}`, role: 'assistant', text: payload.text })
        }
        return
      }
      case 'tool.start': {
        clearPendingConfirmation()
        const payload = event.payload as ToolStartPayload
        tools.value.push({
          id: payload.toolCallId ?? `tool-${event.seq}`,
          toolCallId: payload.toolCallId,
          name: payload.toolName,
          kind: payload.kind,
          status: 'running',
          argsSummary: payload.argsSummary,
        })
        return
      }
      case 'tool.end': {
        clearPendingConfirmation()
        const payload = event.payload as ToolEndPayload
        const tool = payload.toolCallId
          ? tools.value.find((item) => item.toolCallId === payload.toolCallId)
          : [...tools.value].reverse().find((item) => item.name === payload.toolName && item.status === 'running')
        if (!tool) return
        tool.status = payload.ok ? 'ok' : 'error'
        tool.elapsedMs = payload.elapsedMs
        return
      }
      case 'confirmation.required': {
        // 原样落状态：脱敏与摘要都在服务端做过，这里再加工一遍只会让弹窗与审计记录对不上。
        const confirmation = event.payload as ConfirmationRequest
        // 上一轮遗留的错误（如断流留下的 STREAM_ERROR）不该和一张新卡并存：界面会同时说
        // 「出错了」和「请确认」。只清不属于这张卡的——当前卡自己的报错要留着。
        if (error.value !== undefined && errorConfirmationId !== confirmation.confirmationId) {
          error.value = undefined
          errorConfirmationId = undefined
        }
        pendingConfirmation.value = confirmation
        // 新的一轮确认，上一轮的结论不再代表当前弹窗；倒计时随之重开。
        confirmationResult.value = undefined
        startConfirmationTimer(confirmation.expiresAt)
        return
      }
      case 'confirmation.expired': {
        const payload = event.payload as ConfirmationExpiredPayload
        // 只认当前这一轮：上一轮残留的过期通知不该收掉刚弹出来的新弹窗。
        if (pendingConfirmation.value?.confirmationId !== payload.confirmationId) return
        clearPendingConfirmation()
        confirmationResult.value = { confirmationId: payload.confirmationId, decision: 'expired', origin: 'expired' }
        return
      }
      case 'ui.navigate': {
        options.onNavigate?.(event.payload as UiNavigatePayload)
        return
      }
      case 'error': {
        const payload = event.payload as { code?: string; message?: string }
        error.value = { code: payload.code, message: payload.message ?? '任务执行失败' }
        // 流里的错误不属于任何一条确认：下一张卡到达时应当把它清掉。
        errorConfirmationId = undefined
        return
      }
      case 'run.end': {
        clearPendingConfirmation()
        const payload = event.payload as RunEndPayload
        sawRunEnd = true
        if (payload.answer && !messages.value.some((message) => message.role === 'assistant' && message.text.length > 0)) {
          messages.value.push({ id: `assistant-${event.seq}`, role: 'assistant', text: payload.answer })
        }
        eventTerminal = payload.status
        // 展示不等校正：先给事件视图，权威性由随后的读取补齐。
        if (terminal.value?.authoritative !== true) markProvisional(payload.status, 'read-in-flight')
        // 事件流只说「结束了」，不说「成功还是失败」：status 落 Verifying（服务端 #finalizeRun 的真实相位），
        // 终态一律由权威校正 finalize（decision 26）。收口消息流但不动 status。
        status.value = 'verifying'
        for (const message of messages.value) message.streaming = false
        if (reconcileInFlight === undefined && terminal.value?.authoritative !== true) startReconcile(myGeneration, expectedRunId, payload.status)
        return
      }
      default:
        return
    }
  }

  async function start(input: string): Promise<void> {
    const text = input.trim()
    if (text.length === 0) return

    // 文本不同就作废：留着一个别的句子的键，下次比对必然失败，只会白白带着它跨轮。
    const replayKey = replayableSubmission?.text === text ? replayableSubmission.key : undefined
    if (replayKey === undefined) replayableSubmission = undefined

    const myGeneration = abortActive()
    latestStart += 1
    const myStart = latestStart
    resetState()
    status.value = 'creating'
    messages.value.push({ id: `user-${Date.now()}`, role: 'user', text })
    controller = new AbortController()
    const signal = controller.signal

    // 同步生成：`sending` 的守卫靠 `status === 'creating'`，这里不能插入 await。
    const idempotencyKey = replayKey ?? newIdempotencyKey()
    const startedAt = Date.now()
    const remainingBudget = (): number => CREATE_RUN_BUDGET_MS - (Date.now() - startedAt)
    /**
     * 本代是否已经拿到自己的 runId。
     *
     * 判它而不是 `runId.value`：`runId` 是共享状态，快速重发时新的一轮会先把它填上，
     * 于是这一支读到的「有 runId」其实是别人的——探测就不会发，停止也失去落点。
     */
    let established = false

    try {
      let created: Awaited<ReturnType<LodestarClient['createRun']>>
      try {
        created = await client.createRun(text, { idempotencyKey, timeoutMs: remainingBudget(), signal })
      } catch (caught) {
        // 只在「没有任何 HTTP 响应」且这一轮还活着、预算还有剩时重试一次，键不变。
        // 一轮作废的唯一入口是 `abortActive()`，它必定 abort 这个 signal（generation 同步前进），
        // 所以这里只判 signal：判据只留一个，删掉它就必须有用例变红。
        const remaining = remainingBudget()
        if (!withoutResponse(caught) || signal.aborted || remaining < CREATE_RUN_RETRY_FLOOR_MS) throw caught
        created = await client.createRun(text, { idempotencyKey, timeoutMs: remaining, signal })
      }
      if (myGeneration !== generation) {
        // 中止之后响应才到：run 已经在服务端落地，而这一轮没人再跟踪它。
        // 结果已知（有 runId），键的使命结束，别让它跨轮继续生效；尽力取消这个 run，
        // 不 await、也不写进 `error`——用户按下停止是明确意图，不该在界面上报错。
        replayableSubmission = undefined
        void client.cancelRun(created.runId).catch(() => {})
        return
      }

      // 拿到 runId 说明这一轮已经落地：键的使命结束，别让它跨轮继续生效。
      replayableSubmission = undefined
      established = true
      runId.value = created.runId
      status.value = 'streaming'
      await client.subscribeEvents(created.runId, {
        signal,
        onEvent: (event) => handleEvent(event, myGeneration, created.runId),
      })

      if (myGeneration !== generation) return
      // 流在 run.end 前结束：本地只是读不到事件了，这一轮到底成没成要问库。
      if (!sawRunEnd) markStreamLost(myGeneration, { code: 'STREAM_ERROR', message: '事件流在 run.end 前结束' })
      // 校正自行发射、结果落在 terminal 上：start() 的语义是「提交并开始跟踪」，
      // 不为一网络请求延长它的生命周期；需要确定结果的调用方走 reconcile()。
    } catch (caught) {
      // 这一轮已被中止时不做收尾，也不该在界面上报错：中止是用户的明确意图。
      // 但「中止」不等于「请求没到达」——没有 runId 时请求可能已经在服务端落地，
      // 所以键要留住：用户重发同一句时服务端按 (actor, key) 把既有的 run 还回来，
      // 他才能看见并取消它。这是「不留下无人认领的 run」的最后一道兜底。
      if (myGeneration !== generation) {
        // 中止且本代没有自己的 runId：请求可能已经在服务端落地（run 与 POST 请求解耦）。
        // 查一次（唯一调用点）：命中就取消或记下它，没命中才把键留在槽位里等重发。
        // `replayableSubmission` 的语义是「可能已到达服务端的提交」——查清了就不再是「可能」。
        // 判 `established` 而不是 `runId.value`：快速重发时新的一轮会先填上 `runId`，
        // 拿它当判据会让这一支永远跳过探测，旧 run 就此无人认领。
        if (!established) {
          const found = await recoverAfterAbort(idempotencyKey, myStart)
          if (!found) replayableSubmission = { text, key: idempotencyKey }
        }
        return
      }
      if (caught instanceof LodestarError && caught.code === 'ABORTED') {
        finalize('stopped')
        return
      }
      // 订阅期出错：本代已经落地（有自己的 runId），断的是「读」这一侧，结论仍然只能问库。
      // 判 `established` 而不是 `runId.value`：快速重发时后者可能已经是新的一轮的 id。
      if (established) {
        markStreamLost(myGeneration, uiError(caught))
        return
      }
      // 没拿到响应、本代也没有 runId：请求可能已经到达服务端。留住这一轮的 {text, key}，
      // 用户重发同一句时复用它，服务端按 (actor, key) 去重，把既有的那个 run 还回来。
      if (withoutResponse(caught)) replayableSubmission = { text, key: idempotencyKey }
      finalize('failed', uiError(caught))
    }
  }

  /**
   * 主动再校正：重连补发同一条 `run.end` 走的是同一条路径，这里供 UI 手动重试。
   *
   * 进入条件是「已收口 **或** 连接已断」：正常流式过程中不去打扰服务端，但连接断掉时
   * 已经没有 `eventTerminal` 可等，再不给一条路就等于把这一轮永远留在 `verifying`。
   */
  async function reconcile(): Promise<LodestarTerminal | undefined> {
    const targetRunId = runId.value
    if (targetRunId === undefined) return terminal.value
    if (eventTerminal === undefined && !streamLost) return terminal.value
    if (reconcileInFlight !== undefined) {
      await reconcileInFlight
      return terminal.value
    }
    if (terminal.value?.authoritative === true) return terminal.value
    await startReconcile(generation, targetRunId, eventTerminal)
    return terminal.value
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
    if (confirmationInFlight?.confirmationId === target.confirmationId) return confirmationInFlight.promise

    const promise = sendConfirmation(activeRunId, target.confirmationId, decision, comment).finally(() => {
      if (confirmationInFlight?.promise === promise) confirmationInFlight = undefined
    })
    confirmationInFlight = { confirmationId: target.confirmationId, promise }
    return promise
  }

  async function sendConfirmation(
    activeRunId: string,
    confirmationId: string,
    decision: ConfirmationDecision,
    comment?: string
  ): Promise<LodestarConfirmationResult | undefined> {
    const myGeneration = generation
    try {
      const response = await client.confirmRun(activeRunId, confirmationId, comment === undefined ? { decision } : { decision, comment })
      if (myGeneration !== generation) return undefined

      const result: LodestarConfirmationResult = { confirmationId, decision: response.decision, origin: 'submitted' }
      confirmationResult.value = result
      if (pendingConfirmation.value?.confirmationId === confirmationId) clearPendingConfirmation()
      error.value = undefined
      errorConfirmationId = undefined
      // 流已经断了：这一轮的终态没有事件可等，POST 被接受不等于 run 已经成功。
      // 不补这一次校正，用户点了确认、服务端也收了，界面却永远停在 `verifying`。
      if (streamLost && reconcileInFlight === undefined) void startReconcile(myGeneration, activeRunId, eventTerminal)
      return result
    } catch (caught) {
      if (myGeneration !== generation) return undefined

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
      errorConfirmationId = confirmationId
      error.value = uiError(caught)
      return undefined
    }
  }

  // 确认不带意见：wire 契约只让 `comment` 决策上行意见，留个用不上的参数等于给调用方一个谎。
  const confirm = () => submitConfirmation('confirm')

  const reject = async (comment: string): Promise<LodestarConfirmationResult | undefined> => {
    // 空理由等于没说「为什么不行」，服务端也会 400 invalid_comment；这里先拦住，省一次注定失败的往返。
    if (comment.trim().length === 0) {
      errorConfirmationId = pendingConfirmation.value?.confirmationId
      error.value = { code: 'invalid_comment', message: '提意见需要填写理由' }
      return undefined
    }
    return submitConfirmation('comment', comment)
  }

  const cancel = () => submitConfirmation('cancel')

  function stop(): void {
    const stage = status.value
    const wasActive = stage === 'creating' || stage === 'streaming'
    const activeRunId = runId.value
    // 提交键不在这里动：它的清空条件是「结果已知」，而那要到 `start()` 的收尾分支才成立
    // （创建阶段中止时请求可能已经在服务端落地，键必须留着等下一位复用来认领那个 run）。
    abortActive()
    // 不再跟踪这个 run：待确认项与倒计时一并收掉，避免弹窗挂在一个已经停掉的流上。
    clearPendingConfirmation()
    // 本地断流只停止订阅；服务端还需要显式取消，否则 run 会继续执行并计费。
    if (wasActive && activeRunId !== undefined) void client.cancelRun(activeRunId).catch(() => {})
    // 创建阶段中止：这时候还没有任何 run 属于这轮，界面回到空闲，不假装「停掉了一个 run」。
    if (stage === 'creating') status.value = 'idle'
    else if (wasActive) finalize('stopped')
  }

  function reset(): void {
    replayableSubmission = undefined
    abortActive()
    resetState()
    status.value = 'idle'
  }

  onScopeDispose(() => {
    abortActive()
    stopConfirmationTimer()
  })

  return {
    status,
    terminal,
    runId,
    recoveredRunId,
    lastEventId,
    messages,
    tools,
    error,
    pendingConfirmation,
    confirmationResult,
    confirmationRemainingMs,
    start,
    stop,
    reset,
    reconcile,
    confirm,
    reject,
    cancel,
  }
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
