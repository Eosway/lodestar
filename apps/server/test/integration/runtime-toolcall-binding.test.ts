import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { RuntimeStoreError, openRuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_v41_tc'
const T0 = '2026-12-19T00:00:00.000Z'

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

describe('v41 runtime store: Operation toolCallId persistence', () => {
  it('round-trips canonical toolCallId through views, snapshots, persisted events and completed messages', () => {
    const store = openRuntimeStore(tempDbPath('v41-tc-store'))
    try {
      store.createConversation(ACTOR, { id: 'conv_tc', title: 'Tool call binding', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_tc', conversationId: 'conv_tc', createdAt: T0 })
      store.updateRunStatus(ACTOR, 'run_tc', { status: 'running', at: T0 })
      const created = store.createOperation(ACTOR, {
        id: 'op_tc_1',
        runId: 'run_tc',
        toolCallId: 'tc_store_opaque_1',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'smoke' },
        createdAt: T0,
      })
      expect(created.operation.toolCallId).toBe('tc_store_opaque_1')
      expect(created.event.payload).toMatchObject({ operation: { id: 'op_tc_1', toolCallId: 'tc_store_opaque_1' } })
      expect(store.getOperation(ACTOR, 'run_tc', 'op_tc_1').toolCallId).toBe('tc_store_opaque_1')
      expect(store.getRunSnapshot(ACTOR, 'run_tc').operations[0]?.toolCallId).toBe('tc_store_opaque_1')

      const claimed = store.claimOperation(ACTOR, 'run_tc', 'op_tc_1', T0)
      expect(claimed.operation.toolCallId).toBe('tc_store_opaque_1')
      const settled = store.settleOperation(ACTOR, 'run_tc', 'op_tc_1', {
        at: T0,
        outcome: { kind: 'succeeded', outbound: true },
        result: { summary: 'ok' },
      })
      expect(settled.operation.toolCallId).toBe('tc_store_opaque_1')
      const snapshot = store.getRunSnapshot(ACTOR, 'run_tc')
      expect(snapshot.operations[0]).toMatchObject({ id: 'op_tc_1', status: 'succeeded', toolCallId: 'tc_store_opaque_1' })

      const appended = store.appendSessionEntry(ACTOR, {
        id: 'entry_tc_a',
        conversationId: 'conv_tc',
        createdAt: T0,
        runId: 'run_tc',
        kind: 'assistant_message',
        text: 'Called alarm.query.',
        toolCalls: [
          {
            operationId: 'op_tc_1',
            toolCallId: 'tc_store_opaque_1',
            toolName: 'alarm.query',
            toolKind: 'business.query',
            arguments: { q: 'smoke' },
          },
        ],
      })
      expect(appended.events.find((event) => event.type === 'message.completed')?.payload).toMatchObject({
        toolCalls: [{ operationId: 'op_tc_1', toolCallId: 'tc_store_opaque_1' }],
      })
      const events = store.readRunEvents(ACTOR, 'run_tc').events
      const updates = events.filter(
        (event) => event.type === 'operation.updated' && (event.payload as { operation?: { id?: string } }).operation?.id === 'op_tc_1'
      )
      expect(updates.length).toBeGreaterThanOrEqual(3)
      for (const update of updates) {
        expect((update.payload as { operation?: { toolCallId?: string } }).operation?.toolCallId).toBe('tc_store_opaque_1')
      }
    } finally {
      store.close()
    }
  })

  it('allows NULL for host-internal operations without synthesizing an id', () => {
    const store = openRuntimeStore(tempDbPath('v41-tc-null'))
    try {
      store.createConversation(ACTOR, { id: 'conv_tc_null', title: 'Host internal', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_tc_null', conversationId: 'conv_tc_null', createdAt: T0 })
      const created = store.createOperation(ACTOR, {
        id: 'op_tc_host',
        runId: 'run_tc_null',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        argsRaw: { q: 'host' },
        createdAt: T0,
      })
      expect(created.operation).not.toHaveProperty('toolCallId')
      expect(created.event.payload).toMatchObject({ operation: { id: 'op_tc_host' } })
      expect((created.event.payload as { operation?: Record<string, unknown> }).operation).not.toHaveProperty('toolCallId')
      expect(store.getOperation(ACTOR, 'run_tc_null', 'op_tc_host')).not.toHaveProperty('toolCallId')
      expect(store.getRunSnapshot(ACTOR, 'run_tc_null').operations[0]).not.toHaveProperty('toolCallId')
    } finally {
      store.close()
    }
  })

  it('rejects malformed and duplicate toolCallIds fail-closed and allows reuse across runs', () => {
    const store = openRuntimeStore(tempDbPath('v41-tc-conflict'))
    try {
      store.createConversation(ACTOR, { id: 'conv_tc_a', title: 'Runs A', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_tc_a', conversationId: 'conv_tc_a', createdAt: T0 })
      const base = {
        runId: 'run_tc_a',
        toolName: 'alarm.query',
        toolKind: 'business.query' as const,
        argsRaw: { q: 'x' },
        createdAt: T0,
      }
      const invalidValues: unknown[] = ['', ' ', 'bad id', 'tc:call', 'tc.call', 'x'.repeat(129), 7, null]
      for (const [index, bad] of invalidValues.entries()) {
        let caught: unknown
        try {
          store.createOperation(ACTOR, { ...base, id: `op_tc_bad_${index}`, toolCallId: bad as string })
        } catch (error) {
          caught = error
        }
        expect(caught, JSON.stringify(bad)).toBeInstanceOf(RuntimeStoreError)
        expect((caught as RuntimeStoreError).code).toBe('invalid_input')
      }
      expect(store.listOperations(ACTOR, 'run_tc_a')).toHaveLength(0)

      store.createOperation(ACTOR, { ...base, id: 'op_tc_dup_1', toolCallId: 'tc_duplicate_1' })
      const eventsBefore = store.readRunEvents(ACTOR, 'run_tc_a').events.length
      let caught: unknown
      try {
        store.createOperation(ACTOR, { ...base, id: 'op_tc_dup_2', toolCallId: 'tc_duplicate_1' })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(RuntimeStoreError)
      expect((caught as RuntimeStoreError).code).toBe('conflict')
      expect(store.listOperations(ACTOR, 'run_tc_a').map((operation) => operation.id)).toEqual(['op_tc_dup_1'])
      expect(store.readRunEvents(ACTOR, 'run_tc_a').events).toHaveLength(eventsBefore)

      store.createConversation(ACTOR, { id: 'conv_tc_b', title: 'Runs B', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_tc_b', conversationId: 'conv_tc_b', createdAt: T0 })
      const otherRun = store.createOperation(ACTOR, {
        ...base,
        id: 'op_tc_other_run',
        runId: 'run_tc_b',
        toolCallId: 'tc_duplicate_1',
      })
      expect(otherRun.operation.toolCallId).toBe('tc_duplicate_1')
    } finally {
      store.close()
    }
  })
})
