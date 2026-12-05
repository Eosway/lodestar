import { LodestarError } from '@eosway/lodestar-client/contract'
import { describeError } from '@eosway/lodestar-spec'

import type { LodestarUiError } from '../types.js'

export function uiError(error: unknown): LodestarUiError {
  if (error instanceof LodestarError) return { code: error.code, message: error.message }
  return { message: describeError(error) }
}

export function warnDefault(message: string): void {
  // eslint-disable-next-line no-console -- 缺省观测通道；调用方可用 onDivergence 覆盖
  console.warn(`[lodestar-vue] ${message}`)
}
