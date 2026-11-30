import { LodestarError, type LodestarClient } from '@eosway/lodestar-client'
import type { SseEnvelope, ToolEndPayload, ToolStartPayload, UiNavigatePayload } from '@eosway/lodestar-spec'
import { onScopeDispose, ref, shallowRef } from 'vue'

import type { LodestarMessage, LodestarToolState, LodestarUiError, UseLodestarRunOptions } from './types.js'

function uiError(error: unknown): LodestarUiError {
  if (error instanceof LodestarError) return { code: error.code, message: error.message }
  return { message: error instanceof Error ? error.message : String(error) }
}

export function useLodestarRun(client: LodestarClient, options: UseLodestarRunOptions = {}) {
  const status = ref<'idle' | 'creating' | 'streaming' | 'completed' | 'failed' | 'stopped'>('idle')
  const runId = ref<string>()
  const lastEventId = ref<string>()
  const messages = ref<LodestarMessage[]>([])
  const tools = ref<LodestarToolState[]>([])
  const error = shallowRef<LodestarUiError>()
  let controller: AbortController | undefined

  function resetState(): void {
    runId.value = undefined
    lastEventId.value = undefined
    messages.value = []
    tools.value = []
    error.value = undefined
  }

  function handleEvent(event: SseEnvelope): void {
    lastEventId.value = String(event.seq)
    options.onEvent?.(event)

    switch (event.type) {
      case 'message.delta': {
        const text = (event.payload as { text?: unknown }).text
        if (typeof text !== 'string' || text.length === 0) return

        const last = messages.value[messages.value.length - 1]
        if (last?.role === 'assistant' && last.streaming) {
          last.text += text
        } else {
          messages.value.push({ id: `assistant-${event.seq}`, role: 'assistant', text, streaming: true })
        }
        return
      }
      case 'message.end': {
        const last = messages.value[messages.value.length - 1]
        if (last?.role === 'assistant') last.streaming = false
        return
      }
      case 'tool.start': {
        const payload = event.payload as ToolStartPayload
        tools.value.push({
          id: `tool-${event.seq}`,
          name: payload.toolName,
          kind: payload.kind,
          status: 'running',
          argsSummary: payload.argsSummary,
        })
        return
      }
      case 'tool.end': {
        const payload = event.payload as ToolEndPayload
        const tool = [...tools.value].reverse().find((item) => item.name === payload.toolName && item.status === 'running')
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
        const payload = event.payload as { status?: string }
        status.value = payload.status === 'failed' ? 'failed' : 'completed'
        for (const message of messages.value) message.streaming = false
        return
      }
      default:
        return
    }
  }

  async function start(input: string): Promise<void> {
    const text = input.trim()
    if (text.length === 0) return

    stop()
    resetState()
    status.value = 'creating'
    messages.value.push({ id: `user-${Date.now()}`, role: 'user', text })

    try {
      const created = await client.createRun(text)
      runId.value = created.runId
      status.value = 'streaming'
      controller = new AbortController()

      await client.subscribeEvents(created.runId, {
        signal: controller.signal,
        onEvent: handleEvent,
      })

      if (status.value === 'streaming') status.value = 'completed'
    } catch (caught) {
      if (caught instanceof LodestarError && caught.code === 'ABORTED') {
        status.value = 'stopped'
        return
      }
      error.value = uiError(caught)
      status.value = 'failed'
    }
  }

  function stop(): void {
    controller?.abort()
    controller = undefined
  }

  function reset(): void {
    stop()
    resetState()
    status.value = 'idle'
  }

  onScopeDispose(stop)

  return { status, runId, lastEventId, messages, tools, error, start, stop, reset }
}
