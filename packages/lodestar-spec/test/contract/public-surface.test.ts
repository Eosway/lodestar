import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

describe('public surface hygiene', () => {
  it('exposes the new vocabulary guards and exposes no proof/internal/runtime names', () => {
    const keys = Object.keys(spec)
    for (const name of [
      'RUN_STATUSES',
      'RUN_TERMINAL_STATUSES',
      'isRunStatus',
      'isRunTerminal',
      'OPERATION_STATUSES',
      'OPERATION_TERMINAL_STATUSES',
      'isOperationStatus',
      'isOperationTerminal',
      'OPERATION_DISPATCHABLE_STATUSES',
      'WAIT_KINDS',
      'WAIT_STATUSES',
      'isWaitTerminal',
      'DECISION_ACTIONS',
      'SESSION_ENTRY_VIEW_KINDS',
      'RUN_EVENT_VERSION',
      'RUN_EVENT_TYPES',
      'ERROR_CODES',
      'ERROR_HTTP_STATUS',
    ]) {
      expect(keys).toContain(name)
    }
    for (const banned of [
      'OperationProofToken',
      'OperationProofBinding',
      'confirmationSecret',
      'signOperationProof',
      'verifyOperationProof',
      'RunState',
      'SessionEntry',
      'WIRE_ERROR_CODES',
      'AgentEvent',
      'UiNavigateView',
      'UiNavigatePayload',
    ]) {
      expect(keys).not.toContain(banned)
    }
  })
})
