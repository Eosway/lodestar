import { readFileSync, readdirSync } from 'node:fs'

import { join } from 'node:path'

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

  it('spec source contains no proof internals, no RunState, no bare SessionEntry, no pi imports', () => {
    const srcDir = join(import.meta.dirname, '..', '..', 'src')
    const sources = readdirSync(srcDir)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => ({ file, text: readFileSync(join(srcDir, file), 'utf8') }))
    const forbidden: readonly { label: string; pattern: RegExp }[] = [
      { label: 'RunState', pattern: /\bRunState\b/ },
      { label: 'bare SessionEntry', pattern: /\bSessionEntry\b/ },
      {
        label: 'proof internals',
        pattern: /\b(OperationProofToken|OperationProofBinding|OPERATION_PROOF_VERSION|confirmationSecret|signOperationProof|verifyOperationProof)\b/,
      },
      { label: 'pi types/packages', pattern: /@earendil-works\/pi-|\bAgentEvent\b/ },
    ]
    const hits: string[] = []
    for (const { file, text } of sources) {
      for (const { label, pattern } of forbidden) {
        if (pattern.test(text)) hits.push(`${file}: ${label}`)
      }
    }
    expect(hits).toEqual([])
    expect(sources.map((s) => s.file)).toContain('run.ts')
    expect(sources.map((s) => s.file)).toContain('index.ts')
  })
})
