import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

describe('public surface hygiene', () => {
  it('exposes the wire vocabulary guards and no proof or internal names', () => {
    const keys = Object.keys(spec)
    for (const name of [
      'RUN_STATUSES',
      'RUN_TERMINAL_STATUSES',
      'isRunStatus',
      'OPERATION_STATUSES',
      'isOperationStatus',
      'WAIT_KINDS',
      'DECISION_ACTIONS',
      'SESSION_ENTRY_VIEW_KINDS',
      'ERROR_CODES',
      'ERROR_HTTP_STATUS',
    ]) {
      expect(keys).toContain(name)
    }
    for (const banned of ['OperationProofToken', 'confirmationSecret', 'signOperationProof', 'verifyOperationProof', 'RunState', 'SessionEntry']) {
      expect(keys).not.toContain(banned)
    }
  })
})
