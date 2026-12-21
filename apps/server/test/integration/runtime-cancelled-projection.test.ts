import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { createRuntimeStore, openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import type { RunEvent, SessionEntryView } from '@eosway/lodestar-spec'

const ACTOR = 'actor_cancel'
const OTHER = 'actor_other'
const CONV = 'conv_cancel'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'
const EXPIRES = '2026-01-01T00:10:00.000Z'
const CANCEL_TEXT = '已取消，未执行'
const CANCEL_CODE = 'RUN_CANCELLED'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
}

function seedRun(store: RuntimeStore, runId: string, conversationId: string): void {
  store.createConversation(ACTOR, { id: conversationId, title: '取消投影测试', createdAt: T0 })
  store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
  store.appendSessionEntry(ACTOR, {
    id: 'entry_user',
    conversationId,
    createdAt: T0,
    runId,
    kind: 'user_input',
    text: '请执行这些设备操作',
  })
  store.updateRunStatus(ACTOR, runId, { status: 'running', at: T1 })
}

function appendAnchor(
  store: RuntimeStore,
  runId: string,
  conversationId: string,
  calls: ReadonlyArray<{ operationId: string; toolCallId: string; toolName: string; arguments: Record<string, unknown> }>
): void {
  store.appendSessionEntry(ACTOR, {
    id: 'entry_anchor',
    conversationId,
    createdAt: T2,
    runId,
    kind: 'assistant_message',
    text: '开始执行工具',
    toolCalls: calls.map((call) => ({ ...call, toolKind: 'device.command' as const })),
  })
}

function toolResults(entries: readonly SessionEntryView[]): Extract<SessionEntryView, { kind: 'tool_result' }>[] {
  return entries.filter((entry): entry is Extract<SessionEntryView, { kind: 'tool_result' }> => entry.kind === 'tool_result')
}

function readAllEntries(store: RuntimeStore, conversationId: string): readonly SessionEntryView[] {
  const page = store.listConversationEntriesForActor(ACTOR, conversationId, 0, 100)
  return page.entries
}

describe('runtime store: B-10 cancelled tool_result projection', () => {
  it('projects exactly one cancelled result for each anchored, unexecuted operation and keeps seq/outbox/idempotency consistent across reopen', () => {
    const path = tempDbPath('cancel-projection')
    let store = openRuntimeStore(path)
    const runId = 'run_cancel_mixed'
    try {
      seedRun(store, runId, CONV)
      const CANARY = 'CANCEL_SECRET_CANARY'
      const base = { runId, createdAt: T1, toolKind: 'device.command' as const }
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_approval',
        toolCallId: 'tc_approval',
        toolName: 'device.enroll',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'device-approval', pin: CANARY },
        secretFieldPaths: ['pin'],
        argsDigest: 'digest-approval',
      })
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_input',
        toolCallId: 'tc_input',
        toolName: 'device.configure',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { deviceId: 'device-input', pin: CANARY },
        secretFieldPaths: ['pin'],
      })
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_ready',
        toolCallId: 'tc_ready',
        toolName: 'device.restart',
        riskLevel: 'R2',
        status: 'ready',
        argsRaw: { deviceId: 'device-ready', pin: CANARY },
        secretFieldPaths: ['pin'],
      })
      appendAnchor(store, runId, CONV, [
        { operationId: 'op_approval', toolCallId: 'tc_approval', toolName: 'device.enroll', arguments: { deviceId: 'device-approval', pin: CANARY } },
        { operationId: 'op_input', toolCallId: 'tc_input', toolName: 'device.configure', arguments: { deviceId: 'device-input', pin: CANARY } },
        { operationId: 'op_ready', toolCallId: 'tc_ready', toolName: 'device.restart', arguments: { deviceId: 'device-ready', pin: CANARY } },
      ])
      store.openWait(ACTOR, {
        id: 'wait_approval',
        runId,
        operationId: 'op_approval',
        kind: 'approval',
        createdAt: T2,
        expiresAt: EXPIRES,
        summary: '确认执行设备登记',
        argsRedacted: { deviceId: 'device-approval' },
        card: 'create',
      })
      store.openWait(ACTOR, {
        id: 'wait_input',
        runId,
        operationId: 'op_input',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['pin'], fields: [{ path: 'pin', required: true, schema: { type: 'string' } }] },
      })

      const beforeEvents = store.readRunEvents(ACTOR, runId)
      expect(beforeEvents.events.map((event) => event.seq)).toEqual(Array.from({ length: beforeEvents.lastEventSeq }, (_, index) => index + 1))

      const cancelled = store.requestCancel(ACTOR, runId, T3)
      expect(cancelled.accepted).toBe(true)
      expect(cancelled.cancelRequestedAt).toBe(T3)
      expect(cancelled.run.status).toBe('running')

      // Operation 状态与等待闭合。
      for (const opId of ['op_approval', 'op_input', 'op_ready']) {
        expect(store.getOperation(ACTOR, runId, opId)).toMatchObject({ status: 'cancelled', outcome: { kind: 'cancelled', outbound: false } })
      }
      expect(store.listWaits(ACTOR, runId)).toMatchObject([
        { id: 'wait_approval', status: 'cancelled', resolvedAt: T3, expiresAt: EXPIRES },
        { id: 'wait_input', status: 'cancelled', resolvedAt: T3, expiresAt: EXPIRES },
      ])

      const entries = readAllEntries(store, CONV)
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'tool_result', 'tool_result'])
      expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5])
      const projected = toolResults(entries)
      // cancelableOps 按 created_at ASC, id ASC：op_approval、op_input、op_ready。
      expect(projected.map((entry) => entry.operationId)).toEqual(['op_approval', 'op_input', 'op_ready'])
      for (const entry of projected) {
        expect(entry).toMatchObject({
          status: 'cancelled',
          isError: true,
          code: CANCEL_CODE,
          text: CANCEL_TEXT,
          truncated: false,
        })
        expect(JSON.stringify(entry)).not.toContain(CANARY)
      }
      const entriesJson = JSON.stringify(entries)
      expect(entriesJson).not.toContain(CANARY)

      // 发件箱与返回事件一致：wait.closed×2 + operation.updated×3 + entry.appended×3 + run.status×1。
      const afterEvents = store.readRunEvents(ACTOR, runId)
      expect(afterEvents.lastEventSeq).toBe(beforeEvents.lastEventSeq + 9)
      expect(afterEvents.events.map((event) => event.seq)).toEqual(Array.from({ length: afterEvents.lastEventSeq }, (_, index) => index + 1))
      expect(cancelled.events.map((event) => event.type)).toEqual([
        'wait.closed',
        'wait.closed',
        'operation.updated',
        'entry.appended',
        'operation.updated',
        'entry.appended',
        'operation.updated',
        'entry.appended',
        'run.status',
      ])
      expect(cancelled.events).toEqual(afterEvents.events.slice(-9))
      const appendedEvents = cancelled.events.filter((event): event is RunEvent & { type: 'entry.appended' } => event.type === 'entry.appended')
      expect(appendedEvents.map((event) => event.payload as { entryId: string; seq: number; kind: string })).toEqual(
        projected.map((entry) => ({ entryId: entry.id, seq: entry.seq, kind: 'tool_result' }))
      )
      expect(JSON.stringify(afterEvents.events)).not.toContain(CANARY)

      // 重复取消：零新增条目/事件、seq 不变、cancelRequestedAt 保持首次值。
      const snapBeforeRepeat = store.getRunSnapshot(ACTOR, runId)
      const repeated = store.requestCancel(ACTOR, runId, T4)
      expect(repeated.accepted).toBe(true)
      expect(repeated.cancelRequestedAt).toBe(T3)
      expect(repeated.events).toEqual([])
      expect(readAllEntries(store, CONV)).toHaveLength(entries.length)
      expect(store.getRunSnapshot(ACTOR, runId)).toEqual(snapBeforeRepeat)

      // 非归属不改变任何投影。
      expect(codeOf(() => store.requestCancel(OTHER, runId, T4))).toBe('not_owned')
      expect(readAllEntries(store, CONV)).toHaveLength(entries.length)

      // 终态取消保持既有 run_finished 语义，零新增。
      store.updateRunStatus(ACTOR, runId, { status: 'cancelled', at: T3 })
      const terminal = store.getRun(ACTOR, runId)
      expect(terminal.status).toBe('cancelled')
      expect(terminal.endedAt).toBe(T3)
      expect(codeOf(() => store.requestCancel(ACTOR, runId, T4))).toBe('run_finished')
      expect(readAllEntries(store, CONV)).toHaveLength(entries.length)

      const finalEvents = store.readRunEvents(ACTOR, runId)
      expect(finalEvents.events.at(-1)).toMatchObject({ type: 'run.finished', payload: { status: 'cancelled', cancelRequestedAt: T3 } })
      expect(finalEvents.events.map((event) => event.seq)).toEqual(Array.from({ length: finalEvents.lastEventSeq }, (_, index) => index + 1))

      // 重开库后 N9/N1 读回一致。
      const beforeClose = store
      beforeClose.close()
      store = openRuntimeStore(path)
      const reopenedEntries = readAllEntries(store, CONV)
      expect(reopenedEntries).toEqual(entries)
      expect(toolResults(reopenedEntries).map((entry) => entry.status)).toEqual(['cancelled', 'cancelled', 'cancelled'])
      expect(store.listWaits(ACTOR, runId)).toMatchObject([
        { id: 'wait_approval', status: 'cancelled', resolvedAt: T3 },
        { id: 'wait_input', status: 'cancelled', resolvedAt: T3 },
      ])
    } finally {
      store.close()
    }
  })

  it('does not fabricate or overwrite results for anchored operations that already reached real terminal outcomes', () => {
    const store = createRuntimeStore(new DatabaseSync(':memory:'))
    const runId = 'run_cancel_terminal'
    try {
      seedRun(store, runId, 'conv_cancel_terminal')
      const base = { runId, createdAt: T1, toolKind: 'device.command' as const, riskLevel: 'R2' as const }
      // 五个既有真实终态操作（全部带 assistant 锚点与持久 tool_call_id）。
      store.createOperation(ACTOR, { ...base, id: 'op_succeeded', toolCallId: 'tc_succeeded', toolName: 'device.enroll', argsRaw: { id: 's' } })
      store.createOperation(ACTOR, { ...base, id: 'op_failed', toolCallId: 'tc_failed', toolName: 'device.enroll', argsRaw: { id: 'f' } })
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_rejected',
        toolCallId: 'tc_rejected',
        toolName: 'device.enroll',
        status: 'awaiting_approval',
        argsRaw: { id: 'r' },
        argsDigest: 'digest-r',
      })
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_expired',
        toolCallId: 'tc_expired',
        toolName: 'device.enroll',
        status: 'awaiting_input',
        argsRaw: { id: 'e' },
      })
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_cancelled',
        toolCallId: 'tc_cancelled',
        toolName: 'device.enroll',
        status: 'awaiting_input',
        argsRaw: { id: 'c' },
      })
      appendAnchor(store, runId, 'conv_cancel_terminal', [
        { operationId: 'op_succeeded', toolCallId: 'tc_succeeded', toolName: 'device.enroll', arguments: { id: 's' } },
        { operationId: 'op_failed', toolCallId: 'tc_failed', toolName: 'device.enroll', arguments: { id: 'f' } },
        { operationId: 'op_rejected', toolCallId: 'tc_rejected', toolName: 'device.enroll', arguments: { id: 'r' } },
        { operationId: 'op_expired', toolCallId: 'tc_expired', toolName: 'device.enroll', arguments: { id: 'e' } },
        { operationId: 'op_cancelled', toolCallId: 'tc_cancelled', toolName: 'device.enroll', arguments: { id: 'c' } },
      ])
      // succeeded
      store.claimOperation(ACTOR, runId, 'op_succeeded', T2)
      store.settleOperation(ACTOR, runId, 'op_succeeded', { at: T2, outcome: { kind: 'succeeded', outbound: true }, result: { summary: 'real success' } })
      store.appendSessionEntry(ACTOR, {
        id: 'entry_real_succeeded',
        conversationId: 'conv_cancel_terminal',
        createdAt: T2,
        runId,
        kind: 'tool_result',
        operationId: 'op_succeeded',
        status: 'succeeded',
        text: 'REAL_SUCCESS_TEXT',
        isError: false,
      })
      // failed
      store.claimOperation(ACTOR, runId, 'op_failed', T2)
      store.settleOperation(ACTOR, runId, 'op_failed', {
        at: T2,
        outcome: { kind: 'failed', outbound: false, code: 'PRECONDITION_FAILED', reason: 'real failure', retryable: false },
      })
      store.appendSessionEntry(ACTOR, {
        id: 'entry_real_failed',
        conversationId: 'conv_cancel_terminal',
        createdAt: T2,
        runId,
        kind: 'tool_result',
        operationId: 'op_failed',
        status: 'failed',
        text: 'REAL_FAILED_TEXT',
        isError: true,
        code: 'PRECONDITION_FAILED',
      })
      // rejected
      store.openWait(ACTOR, {
        id: 'wait_rejected',
        runId,
        operationId: 'op_rejected',
        kind: 'approval',
        createdAt: T2,
        expiresAt: EXPIRES,
        summary: '确认执行',
        argsRedacted: { id: 'r' },
      })
      store.decideWait(ACTOR, runId, 'wait_rejected', { decisionId: 'dec_rejected', action: 'reject', decidedAt: T2 })
      store.appendSessionEntry(ACTOR, {
        id: 'entry_real_rejected',
        conversationId: 'conv_cancel_terminal',
        createdAt: T2,
        runId,
        kind: 'tool_result',
        operationId: 'op_rejected',
        status: 'rejected',
        text: 'REAL_REJECTED_TEXT',
        isError: true,
      })
      // expired
      store.openWait(ACTOR, {
        id: 'wait_expired',
        runId,
        operationId: 'op_expired',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['id'], fields: [{ path: 'id', required: true, schema: { type: 'string' } }] },
      })
      store.closeWait(ACTOR, runId, 'wait_expired', { status: 'expired', at: EXPIRES })
      store.appendSessionEntry(ACTOR, {
        id: 'entry_real_expired',
        conversationId: 'conv_cancel_terminal',
        createdAt: T2,
        runId,
        kind: 'tool_result',
        operationId: 'op_expired',
        status: 'expired',
        text: 'REAL_EXPIRED_TEXT',
        isError: true,
      })
      // cancelled
      store.openWait(ACTOR, {
        id: 'wait_cancelled',
        runId,
        operationId: 'op_cancelled',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['id'], fields: [{ path: 'id', required: true, schema: { type: 'string' } }] },
      })
      store.closeWait(ACTOR, runId, 'wait_cancelled', { status: 'cancelled', at: T2 })
      store.appendSessionEntry(ACTOR, {
        id: 'entry_real_cancelled',
        conversationId: 'conv_cancel_terminal',
        createdAt: T2,
        runId,
        kind: 'tool_result',
        operationId: 'op_cancelled',
        status: 'cancelled',
        text: 'REAL_CANCELLED_TEXT',
        isError: true,
      })

      const beforeEntries = readAllEntries(store, 'conv_cancel_terminal')
      const beforeOps = store.listOperations(ACTOR, runId)
      const beforeEvents = store.readRunEvents(ACTOR, runId)
      const cancelled = store.requestCancel(ACTOR, runId, T3)
      expect(cancelled.events.map((event) => event.type)).toEqual(['run.status'])
      expect(readAllEntries(store, 'conv_cancel_terminal')).toEqual(beforeEntries)
      expect(toolResults(readAllEntries(store, 'conv_cancel_terminal')).map((entry) => entry.text)).toEqual([
        'REAL_SUCCESS_TEXT',
        'REAL_FAILED_TEXT',
        'REAL_REJECTED_TEXT',
        'REAL_EXPIRED_TEXT',
        'REAL_CANCELLED_TEXT',
      ])
      expect(store.listOperations(ACTOR, runId)).toEqual(beforeOps)
      expect(store.readRunEvents(ACTOR, runId).events.map((event) => event.seq)).toEqual(
        Array.from({ length: beforeEvents.lastEventSeq + 1 }, (_, index) => index + 1)
      )
    } finally {
      store.close()
    }
  })

  it('does not fabricate results when the assistant anchor or persistent tool_call_id binding is missing', () => {
    const store = createRuntimeStore(new DatabaseSync(':memory:'))
    const runId = 'run_cancel_no_anchor'
    const conv = 'conv_cancel_no_anchor'
    try {
      seedRun(store, runId, conv)
      const base = { runId, createdAt: T1, toolKind: 'device.command' as const }
      // 1) 无 tool_call_id（未持久绑定）
      store.createOperation(ACTOR, { ...base, id: 'op_no_call_id', toolName: 'device.enroll', argsRaw: { id: 'a' } })
      // 2) 有 tool_call_id，但无 assistant 锚点
      store.createOperation(ACTOR, { ...base, id: 'op_no_anchor', toolCallId: 'tc_no_anchor', toolName: 'device.enroll', argsRaw: { id: 'b' } })
      // 3) assistant 中有 operationId，但 toolCallId 与持久绑定不一致
      store.createOperation(ACTOR, { ...base, id: 'op_mismatch', toolCallId: 'tc_persisted', toolName: 'device.enroll', argsRaw: { id: 'c' } })
      // 4) 合法锚点（对照组，应唯一产生投影）
      store.createOperation(ACTOR, { ...base, id: 'op_valid', toolCallId: 'tc_valid', toolName: 'device.enroll', argsRaw: { id: 'd' } })
      appendAnchor(store, runId, conv, [
        { operationId: 'op_no_call_id', toolCallId: 'tc_ignored', toolName: 'device.enroll', arguments: { id: 'a' } },
        { operationId: 'op_mismatch', toolCallId: 'tc_different', toolName: 'device.enroll', arguments: { id: 'c' } },
        { operationId: 'op_valid', toolCallId: 'tc_valid', toolName: 'device.enroll', arguments: { id: 'd' } },
      ])
      const cancelled = store.requestCancel(ACTOR, runId, T3)
      const entries = readAllEntries(store, conv)
      const projected = toolResults(entries)
      expect(projected).toHaveLength(1)
      expect(projected[0]).toMatchObject({ operationId: 'op_valid', status: 'cancelled', isError: true, code: CANCEL_CODE, text: CANCEL_TEXT })
      expect(entries.filter((entry) => entry.kind === 'tool_result').map((entry) => entry.operationId)).toEqual(['op_valid'])
      // 四个 Operation 都已取消且等待/事件语义一致；只有合法的一条 entry.appended。
      expect(cancelled.events.filter((event) => event.type === 'entry.appended')).toHaveLength(1)
      expect(cancelled.events.map((event) => event.type)).toEqual([
        'operation.updated',
        'entry.appended',
        'operation.updated',
        'operation.updated',
        'operation.updated',
        'run.status',
      ])
    } finally {
      store.close()
    }
  })

  it('leaves unknown operations untouched, writes no cancelled result, and records the required unknown run failure', () => {
    const store = createRuntimeStore(new DatabaseSync(':memory:'))
    const runId = 'run_cancel_unknown'
    const conv = 'conv_cancel_unknown'
    try {
      seedRun(store, runId, conv)
      store.createOperation(ACTOR, {
        runId,
        id: 'op_unknown',
        toolCallId: 'tc_unknown',
        toolName: 'device.enroll',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { id: 'u' },
        createdAt: T1,
      })
      appendAnchor(store, runId, conv, [{ operationId: 'op_unknown', toolCallId: 'tc_unknown', toolName: 'device.enroll', arguments: { id: 'u' } }])
      store.claimOperation(ACTOR, runId, 'op_unknown', T2)
      store.settleOperation(ACTOR, runId, 'op_unknown', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })

      const beforeEntries = readAllEntries(store, conv)
      const cancelled = store.requestCancel(ACTOR, runId, T3)
      expect(cancelled.events.map((event) => event.type)).toEqual(['run.status'])
      expect(store.getOperation(ACTOR, runId, 'op_unknown')).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true } })
      expect(readAllEntries(store, conv)).toEqual(beforeEntries)
      // run 仍不能以 cancelled 收口；按未知写规则以 OPERATION_OUTCOME_UNKNOWN 结算并保留 unknown。
      expect(codeOf(() => store.updateRunStatus(ACTOR, runId, { status: 'cancelled', at: T3 }))).toBe('run_blocked_by_unknown')
      const failed = store.updateRunStatus(ACTOR, runId, {
        status: 'failed',
        at: T3,
        failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'unresolved unknown operation outcome', retryable: false },
      }).run
      expect(failed).toMatchObject({ status: 'failed', failure: { code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false } })
      expect(store.getOperation(ACTOR, runId, 'op_unknown')).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true } })
      expect(readAllEntries(store, conv)).toEqual(beforeEntries)
      expect(toolResults(beforeEntries)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('leaves dispatching operations untouched and never fabricates a cancelled result during unknown recovery', () => {
    const store = createRuntimeStore(new DatabaseSync(':memory:'))
    const runId = 'run_cancel_dispatching'
    const conv = 'conv_cancel_dispatching'
    try {
      seedRun(store, runId, conv)
      store.createOperation(ACTOR, {
        runId,
        id: 'op_dispatching',
        toolCallId: 'tc_dispatching',
        toolName: 'device.enroll',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { id: 'd' },
        createdAt: T1,
      })
      appendAnchor(store, runId, conv, [{ operationId: 'op_dispatching', toolCallId: 'tc_dispatching', toolName: 'device.enroll', arguments: { id: 'd' } }])
      store.claimOperation(ACTOR, runId, 'op_dispatching', T2)
      expect(store.getOperation(ACTOR, runId, 'op_dispatching').status).toBe('dispatching')
      const beforeEntries = readAllEntries(store, conv)
      const cancelled = store.requestCancel(ACTOR, runId, T3)
      expect(cancelled.events.map((event) => event.type)).toEqual(['run.status'])
      expect(store.getOperation(ACTOR, runId, 'op_dispatching').status).toBe('dispatching')
      expect(readAllEntries(store, conv)).toEqual(beforeEntries)
      expect(toolResults(beforeEntries)).toHaveLength(0)
      expect(codeOf(() => store.updateRunStatus(ACTOR, runId, { status: 'cancelled', at: T3 }))).toBe('run_blocked_by_pending_operation')

      // W4 未知写规则：dispatching 无确定证据只能转 unknown；仍然不写普通 tool_result。
      const settled = store.settleOperation(ACTOR, runId, 'op_dispatching', {
        at: T4,
        outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
      })
      expect(settled.operation).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' } })
      expect(readAllEntries(store, conv)).toEqual(beforeEntries)
      const failed = store.updateRunStatus(ACTOR, runId, {
        status: 'failed',
        at: T4,
        failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'unresolved unknown operation outcome', retryable: false },
      }).run
      expect(failed.failure).toEqual({ code: 'OPERATION_OUTCOME_UNKNOWN', message: 'unresolved unknown operation outcome', retryable: false })
      expect(readAllEntries(store, conv)).toEqual(beforeEntries)
      expect(toolResults(beforeEntries)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('projects cancelled results in assistant anchor toolCalls order rather than operation creation order', () => {
    const store = createRuntimeStore(new DatabaseSync(':memory:'))
    const runId = 'run_cancel_anchor_order'
    const conv = 'conv_cancel_anchor_order'
    try {
      seedRun(store, runId, conv)
      const base = { runId, createdAt: T1, toolKind: 'device.command' as const }
      store.createOperation(ACTOR, { ...base, id: 'op_a', toolCallId: 'tc_a', toolName: 'device.enroll', argsRaw: { id: 'a' } })
      store.createOperation(ACTOR, { ...base, id: 'op_b', toolCallId: 'tc_b', toolName: 'device.enroll', argsRaw: { id: 'b' } })
      store.createOperation(ACTOR, { ...base, id: 'op_c', toolCallId: 'tc_c', toolName: 'device.enroll', argsRaw: { id: 'c' } })
      appendAnchor(store, runId, conv, [
        { operationId: 'op_c', toolCallId: 'tc_c', toolName: 'device.enroll', arguments: { id: 'c' } },
        { operationId: 'op_a', toolCallId: 'tc_a', toolName: 'device.enroll', arguments: { id: 'a' } },
        { operationId: 'op_b', toolCallId: 'tc_b', toolName: 'device.enroll', arguments: { id: 'b' } },
      ])
      store.requestCancel(ACTOR, runId, T3)
      const entries = readAllEntries(store, conv)
      expect(toolResults(entries).map((entry) => entry.operationId)).toEqual(['op_c', 'op_a', 'op_b'])
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'tool_result', 'tool_result'])
    } finally {
      store.close()
    }
  })

  it('backfills missing tool_result rows for determined terminal operations when cancellation closes the run', () => {
    const store = createRuntimeStore(new DatabaseSync(':memory:'))
    const runId = 'run_cancel_backfill'
    const conv = 'conv_cancel_backfill'
    try {
      seedRun(store, runId, conv)
      const base = { runId, createdAt: T1, toolKind: 'device.command' as const, riskLevel: 'R2' as const }
      store.createOperation(ACTOR, { ...base, id: 'op_succeeded', toolCallId: 'tc_succeeded', toolName: 'device.enroll', argsRaw: { id: 's' } })
      store.createOperation(ACTOR, { ...base, id: 'op_failed', toolCallId: 'tc_failed', toolName: 'device.enroll', argsRaw: { id: 'f' } })
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_rejected',
        toolCallId: 'tc_rejected',
        toolName: 'device.enroll',
        status: 'awaiting_approval',
        argsRaw: { id: 'r' },
        argsDigest: 'digest-r',
      })
      store.createOperation(ACTOR, {
        ...base,
        id: 'op_expired',
        toolCallId: 'tc_expired',
        toolName: 'device.enroll',
        status: 'awaiting_input',
        argsRaw: { id: 'e' },
      })
      appendAnchor(store, runId, conv, [
        { operationId: 'op_rejected', toolCallId: 'tc_rejected', toolName: 'device.enroll', arguments: { id: 'r' } },
        { operationId: 'op_expired', toolCallId: 'tc_expired', toolName: 'device.enroll', arguments: { id: 'e' } },
        { operationId: 'op_succeeded', toolCallId: 'tc_succeeded', toolName: 'device.enroll', arguments: { id: 's' } },
        { operationId: 'op_failed', toolCallId: 'tc_failed', toolName: 'device.enroll', arguments: { id: 'f' } },
      ])
      store.claimOperation(ACTOR, runId, 'op_succeeded', T2)
      store.settleOperation(ACTOR, runId, 'op_succeeded', { at: T2, outcome: { kind: 'succeeded', outbound: true }, result: { summary: 'real success' } })
      store.claimOperation(ACTOR, runId, 'op_failed', T2)
      store.settleOperation(ACTOR, runId, 'op_failed', {
        at: T2,
        outcome: { kind: 'failed', outbound: false, code: 'PRECONDITION_FAILED', reason: 'real failure', retryable: false },
      })
      store.openWait(ACTOR, {
        id: 'wait_rejected',
        runId,
        operationId: 'op_rejected',
        kind: 'approval',
        createdAt: T2,
        expiresAt: EXPIRES,
        summary: '确认执行',
        argsRedacted: { id: 'r' },
      })
      store.decideWait(ACTOR, runId, 'wait_rejected', { decisionId: 'dec_rejected', action: 'reject', decidedAt: T2 })
      store.openWait(ACTOR, {
        id: 'wait_expired',
        runId,
        operationId: 'op_expired',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['id'], fields: [{ path: 'id', required: true, schema: { type: 'string' } }] },
      })
      store.closeWait(ACTOR, runId, 'wait_expired', { status: 'expired', at: EXPIRES })
      expect(readAllEntries(store, conv).filter((entry) => entry.kind === 'tool_result')).toHaveLength(0)

      const cancelled = store.requestCancel(ACTOR, runId, T3)
      const results = toolResults(readAllEntries(store, conv))
      expect(results.map((entry) => [entry.operationId, entry.status, entry.isError])).toEqual([
        ['op_rejected', 'rejected', true],
        ['op_expired', 'expired', true],
        ['op_succeeded', 'succeeded', false],
        ['op_failed', 'failed', true],
      ])
      expect(results[0]).toMatchObject({ code: 'USER_REJECTED' })
      expect(results[0]!.text).toContain('USER_REJECTED')
      expect(results[1]!.text).toContain('WAIT_EXPIRED')
      expect(results[2]).toMatchObject({ text: 'real success' })
      expect(results[3]).toMatchObject({ code: 'PRECONDITION_FAILED' })
      expect(results[3]!.text).toContain('real failure')
      expect(cancelled.events.filter((event) => event.type === 'entry.appended')).toHaveLength(4)
      expect(cancelled.events.map((event) => event.type)).toEqual(['entry.appended', 'entry.appended', 'entry.appended', 'entry.appended', 'run.status'])
      const repeat = store.requestCancel(ACTOR, runId, T4)
      expect(repeat.events).toEqual([])
      expect(toolResults(readAllEntries(store, conv))).toHaveLength(4)
    } finally {
      store.close()
    }
  })
})
