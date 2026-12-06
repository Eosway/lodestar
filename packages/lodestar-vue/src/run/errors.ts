import { LodestarError } from '@eosway/lodestar-client/contract'
import { describeError } from '@eosway/lodestar-spec'

import type { LodestarUiError } from '../types.js'

export function uiError(error: unknown): LodestarUiError {
  if (error instanceof LodestarError) return { code: error.code, message: error.message }
  return { message: describeError(error) }
}
