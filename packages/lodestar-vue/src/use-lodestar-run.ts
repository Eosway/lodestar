import { LodestarError, type LodestarClient, type RunDetail } from '@eosway/lodestar-client'
import {
  isTerminal,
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

export function useLodestarRun(client: LodestarClient, options: UseLodestarRunOptions = {}) {
  const status = ref<LodestarRunStatus>('idle')
  const terminal = shallowRef<LodestarTerminal>()
  const runId = ref<string>()
  const lastEventId = ref<string>()
  const messages = ref<LodestarMessage[]>([])
  const tools = ref<LodestarToolState[]>([])
  const error = shallowRef<LodestarUiError>()
  let controller: AbortController | undefined
  let generation = 0
  let sawRunEnd = false
  /** 事件流给出的终态；校正与再校正都以它为「事件视图」。 */
  let eventTerminal: LodestarTerminalStatus | undefined
  /** 在飞的校正请求；同一时刻最多一个，避免补发把请求叠起来。 */
  let reconcileInFlight: Promise<void> | undefined

  function resetState(): void {
    runId.value = undefined
    lastEventId.value = undefined
    messages.value = []
    tools.value = []
    error.value = undefined
    terminal.value = undefined
    eventTerminal = undefined
    reconcileInFlight = undefined
    sawRunEnd = false
  }

  function finalize(next: LodestarRunStatus, failure?: LodestarUiError): void {
    if (failure && !error.value) error.value = failure
    for (const message of messages.value) message.streaming = false
    for (const tool of tools.value) {
      if (tool.status !== 'running') continue
      tool.status = next === 'completed' ? 'error' : 'cancelled'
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
   * 用库记录校正事件终态。一次请求、不重试；失败与「库里还没落终态」都只降级为非权威态，
   * 由重连补发的 `run.end` 或调用方 `reconcile()` 再次校正。
   */
  async function reconcileTerminal(myGeneration: number, targetRunId: string, eventStatus: LodestarTerminalStatus): Promise<void> {
    let detail: RunDetail
    try {
      detail = await client.getRun(targetRunId, { timeoutMs: RECONCILE_TIMEOUT_MS })
    } catch (caught) {
      if (myGeneration !== generation) return
      markProvisional(eventStatus, 'record-unavailable', uiError(caught))
      return
    }
    if (myGeneration !== generation) return

    const recordStatus = detail.run.status
    if (!isTerminal(recordStatus)) {
      // 库里既不是成功也不是失败：终态写入还没落地。此时宣称任何一侧都是编造。
      reportDivergence({ runId: targetRunId, eventStatus, recordStatus })
      markProvisional(eventStatus, 'record-pending')
      return
    }

    const settled = UI_TERMINAL_OF[recordStatus]
    const divergence = settled === eventStatus ? undefined : { runId: targetRunId, eventStatus, recordStatus }
    if (divergence) reportDivergence(divergence)
    terminal.value = { authoritative: true, source: 'record', status: settled, recordedStatus: recordStatus, divergence }

    if (settled !== status.value) finalize(settled)
    // 错误同样以库为准：库说 Completed 时事件流里那条 error 就是过期信息，必须清掉；
    // 其余终态优先用库的 errorCode，库里没给则保留事件流已有的错误（此时它确实是真错）。
    if (settled === 'completed') {
      error.value = undefined
    } else if (detail.run.errorCode !== undefined) {
      error.value = { code: detail.run.errorCode, message: `终态以服务端记录为准（事件流报告 ${eventStatus}）` }
    }
  }

  function startReconcile(myGeneration: number, targetRunId: string, eventStatus: LodestarTerminalStatus): Promise<void> {
    const tracked = reconcileTerminal(myGeneration, targetRunId, eventStatus).finally(() => {
      if (reconcileInFlight === tracked) reconcileInFlight = undefined
    })
    reconcileInFlight = tracked
    return tracked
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
        const payload = event.payload as ToolEndPayload
        const tool = payload.toolCallId
          ? tools.value.find((item) => item.toolCallId === payload.toolCallId)
          : [...tools.value].reverse().find((item) => item.name === payload.toolName && item.status === 'running')
        if (!tool) return
        tool.status = payload.ok ? 'ok' : 'error'
        tool.elapsedMs = payload.elapsedMs
        tool.resultSummary = payload.resultSummary
        return
      }
      case 'ui.navigate': {
        options.onNavigate?.(event.payload as UiNavigatePayload)
        return
      }
      case 'error': {
        const payload = event.payload as { code?: string; message?: string }
        error.value = { code: payload.code, message: payload.message ?? '任务执行失败' }
        return
      }
      case 'run.end': {
        const payload = event.payload as RunEndPayload
        sawRunEnd = true
        if (payload.answer && !messages.value.some((message) => message.role === 'assistant' && message.text.length > 0)) {
          messages.value.push({ id: `assistant-${event.seq}`, role: 'assistant', text: payload.answer })
        }
        eventTerminal = payload.status
        // 展示不等校正：先用事件视图收口，权威性由随后的读取补齐。
        if (terminal.value?.authoritative !== true) markProvisional(payload.status, 'read-in-flight')
        finalize(
          payload.status === 'completed' ? 'completed' : payload.status === 'failed' ? 'failed' : payload.status === 'cancelled' ? 'cancelled' : 'expired'
        )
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

    const myGeneration = abortActive()
    resetState()
    status.value = 'creating'
    messages.value.push({ id: `user-${Date.now()}`, role: 'user', text })
    controller = new AbortController()

    try {
      const created = await client.createRun(text)
      if (myGeneration !== generation) return

      runId.value = created.runId
      status.value = 'streaming'
      await client.subscribeEvents(created.runId, {
        signal: controller.signal,
        onEvent: (event) => handleEvent(event, myGeneration, created.runId),
      })

      if (myGeneration !== generation) return
      if (!sawRunEnd) finalize('failed', { code: 'STREAM_ERROR', message: '事件流在 run.end 前结束' })
      // 校正自行发射、结果落在 terminal 上：start() 的语义是「提交并开始跟踪」，
      // 不为一网络请求延长它的生命周期；需要确定结果的调用方走 reconcile()。
    } catch (caught) {
      if (myGeneration !== generation) return
      if (caught instanceof LodestarError && caught.code === 'ABORTED') {
        finalize('stopped')
        return
      }
      finalize('failed', uiError(caught))
    }
  }

  /** 主动再校正：重连补发同一条 `run.end` 走的是同一条路径，这里供 UI 手动重试。 */
  async function reconcile(): Promise<LodestarTerminal | undefined> {
    const targetRunId = runId.value
    const eventStatus = eventTerminal
    if (targetRunId === undefined || eventStatus === undefined) return terminal.value
    if (reconcileInFlight !== undefined) {
      await reconcileInFlight
      return terminal.value
    }
    if (terminal.value?.authoritative === true) return terminal.value
    await startReconcile(generation, targetRunId, eventStatus)
    return terminal.value
  }

  function stop(): void {
    const wasActive = status.value === 'creating' || status.value === 'streaming'
    const activeRunId = runId.value
    abortActive()
    // 本地断流只停止订阅；服务端还需要显式取消，否则 run 会继续执行并计费。
    if (wasActive && activeRunId !== undefined) void client.cancelRun(activeRunId).catch(() => {})
    if (wasActive) finalize('stopped')
  }

  function reset(): void {
    abortActive()
    resetState()
    status.value = 'idle'
  }

  onScopeDispose(() => {
    abortActive()
  })

  return { status, terminal, runId, lastEventId, messages, tools, error, start, stop, reset, reconcile }
}

/**
 * 仅用于渲染：取终态的展示值，不区分权威性。
 * 任何「据此行动」（关面板、上报成功、通知用户）的判断都必须先窄化 `terminal.authoritative`。
 */
export function terminalStatusOf(terminal: LodestarTerminal | undefined): LodestarTerminalStatus | undefined {
  if (terminal === undefined) return undefined
  return terminal.authoritative ? terminal.status : terminal.provisionalStatus
}
