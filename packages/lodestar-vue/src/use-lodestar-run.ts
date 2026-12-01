import { LodestarError, type LodestarClient } from '@eosway/lodestar-client'
import type { MessageDeltaPayload, RunEndPayload, SseEnvelope, ToolEndPayload, ToolStartPayload, UiNavigatePayload } from '@eosway/lodestar-spec'
import { onScopeDispose, ref, shallowRef } from 'vue'

import type { LodestarMessage, LodestarRunStatus, LodestarToolState, LodestarUiError, UseLodestarRunOptions } from './types.js'

function uiError(error: unknown): LodestarUiError {
  if (error instanceof LodestarError) return { code: error.code, message: error.message }
  return { message: error instanceof Error ? error.message : String(error) }
}

export function useLodestarRun(client: LodestarClient, options: UseLodestarRunOptions = {}) {
  const status = ref<LodestarRunStatus>('idle')
  const runId = ref<string>()
  const lastEventId = ref<string>()
  const messages = ref<LodestarMessage[]>([])
  const tools = ref<LodestarToolState[]>([])
  const error = shallowRef<LodestarUiError>()
  let controller: AbortController | undefined
  let generation = 0
  let sawRunEnd = false

  function resetState(): void {
    runId.value = undefined
    lastEventId.value = undefined
    messages.value = []
    tools.value = []
    error.value = undefined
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
        finalize(
          payload.status === 'completed' ? 'completed' : payload.status === 'failed' ? 'failed' : payload.status === 'cancelled' ? 'cancelled' : 'expired'
        )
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
    } catch (caught) {
      if (myGeneration !== generation) return
      if (caught instanceof LodestarError && caught.code === 'ABORTED') {
        finalize('stopped')
        return
      }
      finalize('failed', uiError(caught))
    }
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

  return { status, runId, lastEventId, messages, tools, error, start, stop, reset }
}
