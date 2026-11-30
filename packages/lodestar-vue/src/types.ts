import type { LodestarClient } from '@eosway/lodestar-client'
import type { SseEnvelope, UiNavigatePayload } from '@eosway/lodestar-spec'
import type { Ref, ShallowRef } from 'vue'

export type LodestarRunStatus = 'idle' | 'creating' | 'streaming' | 'completed' | 'failed' | 'stopped' | 'cancelled' | 'expired'

export interface LodestarMessage {
  readonly id: string
  readonly role: 'user' | 'assistant'
  text: string
  streaming?: boolean
}

export interface LodestarToolState {
  readonly id: string
  readonly toolCallId?: string
  readonly name: string
  readonly kind?: string
  status: 'running' | 'ok' | 'error' | 'cancelled'
  readonly argsSummary?: Record<string, unknown>
  elapsedMs?: number
  resultSummary?: string
}

export interface LodestarUiError {
  readonly code?: string
  readonly message: string
}

export interface UseLodestarRunOptions {
  readonly onNavigate?: (payload: UiNavigatePayload) => void
  readonly onEvent?: (event: SseEnvelope) => void
}

export type UseLodestarRun = (
  client: LodestarClient,
  options?: UseLodestarRunOptions
) => {
  readonly status: Ref<LodestarRunStatus>
  readonly runId: Ref<string | undefined>
  readonly lastEventId: Ref<string | undefined>
  readonly messages: Ref<LodestarMessage[]>
  readonly tools: Ref<LodestarToolState[]>
  readonly error: ShallowRef<LodestarUiError | undefined>
  readonly start: (input: string) => Promise<void>
  readonly stop: () => void
  readonly reset: () => void
}
