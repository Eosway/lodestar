import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

/** 键是否存在（含可选键）；若期望 absent 而实际存在，`const x: false = ...` 会在 tsc 阶段报错。 */
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

const runView: spec.RunView = {
  id: 'run_1',
  conversationId: 'conv_1',
  actorId: 'u1',
  status: 'running',
  createdAt: AT,
  updatedAt: AT,
  startedAt: AT,
  waitingCount: 0,
  lastEventSeq: 0,
}

const operation: spec.OperationView = {
  id: 'op_1',
  runId: 'run_1',
  toolName: 'alarm.close',
  toolKind: 'business.command',
  riskLevel: 'R2',
  status: 'awaiting_approval',
  inputVersion: 1,
  argsSummary: { alarmId: 'A1' },
  createdAt: AT,
  updatedAt: AT,
  waitId: 'wait_1',
}

const inputWait: spec.InputWaitView = {
  id: 'wait_1',
  runId: 'run_1',
  operationId: 'op_1',
  toolName: 'alarm.close',
  status: 'open',
  inputVersion: 1,
  createdAt: AT,
  expiresAt: AT,
  kind: 'input',
  form: {
    missing: ['reason'],
    fields: [
      { path: 'reason', label: '原因', required: true, schema: { type: 'string' } },
      { path: 'token', required: true, schema: { type: 'string' }, secret: true },
    ],
  },
}

const approvalWait: spec.ApprovalWaitView = {
  id: 'wait_2',
  runId: 'run_1',
  operationId: 'op_1',
  toolName: 'alarm.close',
  status: 'open',
  inputVersion: 2,
  createdAt: AT,
  expiresAt: AT,
  kind: 'approval',
  toolKind: 'business.command',
  riskLevel: 'R2',
  summary: '关闭设备 A1 的报警',
  argsRedacted: { alarmId: 'A1', token: '***' },
  decisionRule: 'single_actor',
  card: 'update',
}

describe('RunView / RunSnapshot DTOs', () => {
  it('RunView carries read-only lastEventSeq, waitingCount and optional cancelRequestedAt; no status inventing', () => {
    expect(runView.lastEventSeq).toBe(0)
    expect(runView.waitingCount).toBe(0)
    const cancellingDisplay: spec.RunView = { ...runView, status: 'waiting', waitingCount: 1, cancelRequestedAt: AT }
    expect(cancellingDisplay.status).toBe('waiting')
    expect(cancellingDisplay.cancelRequestedAt).toBe(AT)
    expect(spec.isRunTerminal(cancellingDisplay.status)).toBe(false)
  })

  it('type-level: RunView rejects cancelling and null conversationId, and embeds no waits/operations/entries arrays', () => {
    // @ts-expect-error cancelling 不是第七态
    const cancelling: spec.RunView = { ...runView, status: 'cancelling' }
    // @ts-expect-error conversationId 缺键而非 null
    const nullConversation: spec.RunView = { ...runView, conversationId: null }
    // @ts-expect-error RunView 不内嵌 waits
    const withWaits: spec.RunView = { ...runView, waits: [] }
    // @ts-expect-error RunView 不内嵌 operations
    const withOperations: spec.RunView = { ...runView, operations: [] }
    // @ts-expect-error RunView 不内嵌 entries
    const withEntries: spec.RunView = { ...runView, entries: [] }
    expect([cancelling.status, nullConversation.conversationId, withWaits.id, withOperations.id, withEntries.id]).toEqual([
      'cancelling',
      null,
      'run_1',
      'run_1',
      'run_1',
    ])
  })

  it('RunSnapshot is exactly {run,waits,operations,lastEventSeq} and never carries entries', () => {
    const snapshot: spec.RunSnapshot = { run: runView, waits: [inputWait, approvalWait], operations: [operation], lastEventSeq: 0 }
    expect(Object.keys(snapshot).sort()).toEqual(['lastEventSeq', 'operations', 'run', 'waits'])
    const noEntries: HasKey<spec.RunSnapshot, 'entries'> = false
    expect(noEntries).toBe(false)
    expect(snapshot.run.lastEventSeq).toBe(snapshot.lastEventSeq)
    // @ts-expect-error R-b：RunSnapshot 保持紧凑，不加 entries
    const withEntries: spec.RunSnapshot = { ...snapshot, entries: [] }
    expect('entries' in withEntries).toBe(true)
  })

  it('RunFailure is an ErrorCode-based task-level failure with retryable flag', () => {
    const failure: spec.RunFailure = { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'write outcome unknown', retryable: false }
    expect(failure.code).toBe('OPERATION_OUTCOME_UNKNOWN')
    expect(failure.retryable).toBe(false)
    // @ts-expect-error RunFailure.code 是任务级 ErrorCode，不是 wire 小写码
    const wireCode: spec.RunFailure = { code: 'run_finished', message: 'x', retryable: false }
    expect(wireCode.message).toBe('x')
  })
})
