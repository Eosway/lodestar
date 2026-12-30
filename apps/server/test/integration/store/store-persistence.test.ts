import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { RuntimeStoreError, openRuntimeStore, RUNTIME_TABLES, type RuntimeStore } from '../../../src/store/index.js'
import { RUNTIME_TRIGGERS } from '../../../src/store/runtime/schema.js'
import { createLegacySchema } from '../../support/integration/legacy-db.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'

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

function seedRun(store: RuntimeStore, conversationId = 'conv_1', runId = 'run_1'): void {
  store.createConversation(ACTOR, { id: conversationId, title: conversationId, createdAt: T0 })
  store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
}

function claimOnRunning(store: RuntimeStore, actorId: string, runId: string, opId: string, at: string) {
  const run = store.getRun(actorId, runId)
  if (run.status === 'queued') store.updateRunStatus(actorId, runId, { status: 'running', at })
  return store.claimOperation(actorId, runId, opId, at)
}

describe('runtime store persistence and legacy isolation', () => {
  it('creates only runtime_* tables and immutable operation-input triggers on a fresh file database', () => {
    const path = tempDbPath('fresh')
    const store = openRuntimeStore(path)
    try {
      const db = new DatabaseSync(path)
      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as unknown as { name: string }[]).map(
        (row) => row.name
      )
      expect(tables.length).toBeGreaterThanOrEqual(13)
      expect(tables.every((name) => name.startsWith('runtime_'))).toBe(true)
      const triggers = new Set(
        (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as unknown as { name: string }[]).map((row) => row.name)
      )
      for (const trigger of RUNTIME_TRIGGERS) expect(triggers.has(trigger), trigger).toBe(true)
      db.exec('PRAGMA foreign_keys = OFF')
      db.prepare('INSERT INTO runtime_operation_inputs (operation_id, input_version, created_at, values_redacted, values_internal) VALUES (?, ?, ?, ?, ?)').run(
        'op_schema',
        1,
        T0,
        '{"pin":"***"}',
        '{"pin":"1"}'
      )
      const before = db.prepare('SELECT * FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = ?').get('op_schema', 1)
      expect(() => db.exec("UPDATE runtime_operation_inputs SET values_redacted = 'tampered' WHERE operation_id = 'op_schema'")).toThrow(
        /runtime_operation_inputs_immutable/
      )
      expect(() => db.exec("DELETE FROM runtime_operation_inputs WHERE operation_id = 'op_schema'")).toThrow(/runtime_operation_inputs_immutable/)
      expect(db.prepare('SELECT * FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = ?').get('op_schema', 1)).toEqual(before)
      db.close()
    } finally {
      store.close()
    }
  })

  it('creates no proof/secret/authorization/confirmationSecret columns on any runtime table', () => {
    const path = tempDbPath('columns')
    const store = openRuntimeStore(path)
    store.close()
    const db = new DatabaseSync(path)
    try {
      const forbidden = [
        'proof',
        'proof_token',
        'proofToken',
        'operation_proof',
        'operationProofBinding',
        'confirmation_secret',
        'confirmationSecret',
        'authorization',
        'Authorization',
        'secret',
        'password',
        'token',
        'credentials',
        'secret_form_values',
      ]
      for (const table of RUNTIME_TABLES) {
        const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name)
        expect(cols.length).toBeGreaterThan(0)
        for (const col of cols) expect(forbidden).not.toContain(col)
      }
      const opCols = (db.prepare(`PRAGMA table_info(runtime_operations)`).all() as unknown as { name: string }[]).map((row) => row.name)
      expect(opCols).toContain('secret_fields')
      expect(opCols).not.toContain('secret_values')
    } finally {
      db.close()
    }
  })

  it('leaves a legacy 0.3.x database byte-identical, adds no FK to legacy tables and copies no canary into runtime tables', () => {
    const path = tempDbPath('legacy')
    const LEGACY_TABLES = ['runs', 'run_events', 'tool_invocations', 'items', 'conversations']
    const CANARY = 'LegacyCanary#1'
    const OUT_CANARY = 'LegacyOutCanary#1'
    const seed = new DatabaseSync(path)
    createLegacySchema(seed)
    seed.exec(`INSERT INTO conversations (id, actor_id, title, created_at) VALUES ('legacy-conv', 'legacy-actor', '旧会话', '2025-01-01T00:00:00.000Z')`)
    seed.exec(
      `INSERT INTO runs (id, conversation_id, actor_id, status, created_at) VALUES ('legacy-run-1', 'legacy-conv', 'legacy-actor', 'running', '2025-01-01T00:00:00.000Z')`
    )
    seed.exec(
      `INSERT INTO tool_invocations (id, run_id, tool, args_hash, ok, elapsed_ms, created_at, input_payload, output_payload) VALUES ('legacy-inv-1', 'legacy-run-1', 'device.restart', 'hash1', 1, 12, '2025-01-01T00:00:02.000Z', '{"password":"${CANARY}"}', '{"text":"${OUT_CANARY}"}')`
    )
    seed.exec(
      `INSERT INTO items (id, conversation_id, run_id, seq, type, role, payload, created_at) VALUES ('legacy-item-1', 'legacy-conv', 'legacy-run-1', 1, 'function_call', 'assistant', '{"name":"device.restart","arguments":{"password":"${CANARY}"}}', 1735689600000)`
    )
    seed.close()

    const snapshot = (): Record<string, { count: number; hash: string }> => {
      const db = new DatabaseSync(path)
      const out: Record<string, { count: number; hash: string }> = {}
      for (const table of LEGACY_TABLES) {
        const rows = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
        out[table] = { count: rows.length, hash: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }
      }
      const master = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '%runtime_%' ORDER BY type, name`).all()
      out.legacy_objects = { count: master.length, hash: createHash('sha256').update(JSON.stringify(master)).digest('hex') }
      db.close()
      return out
    }
    const before = snapshot()
    const store = openRuntimeStore(path)
    try {
      expect(codeOf(() => store.getRun('legacy-actor', 'legacy-run-1'))).toBe('not_found')
      seedRun(store, 'conv_new', 'run_new')
      store.createOperation(ACTOR, {
        id: 'op_new',
        runId: 'run_new',
        toolName: 'business.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        argsRaw: {},
        createdAt: T0,
      })
      const serialized =
        JSON.stringify(store.getRunSnapshot(ACTOR, 'run_new')) +
        JSON.stringify(store.readRunEvents(ACTOR, 'run_new')) +
        JSON.stringify(store.getRun(ACTOR, 'run_new'))
      expect(serialized).not.toContain(CANARY)
      expect(serialized).not.toContain(OUT_CANARY)
      expect(serialized).not.toContain('legacy-run-1')
    } finally {
      store.close()
    }
    expect(snapshot()).toEqual(before)
    const check = new DatabaseSync(path)
    try {
      const runtimeTables = (
        check.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'runtime_%' ORDER BY name`).all() as unknown as { name: string }[]
      ).map((row) => row.name)
      expect(runtimeTables).toContain('runtime_runs')
      for (const table of runtimeTables) {
        const fks = check.prepare(`PRAGMA foreign_key_list(${table})`).all() as unknown as { table: string }[]
        for (const fk of fks) expect(LEGACY_TABLES).not.toContain(fk.table)
        const rows = check.prepare(`SELECT * FROM ${table}`).all()
        expect(JSON.stringify(rows)).not.toContain(CANARY)
        expect(JSON.stringify(rows)).not.toContain(OUT_CANARY)
      }
    } finally {
      check.close()
    }
  })
})

describe('runtime store operations CAS and unknown outcomes', () => {
  it('allows only one active run per conversation, enforces ownership and starts a new run after terminal', () => {
    const store = openRuntimeStore(':memory:')
    try {
      store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
      store.createConversation(ACTOR, { id: 'conv_2', title: 'conv_2', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      expect(codeOf(() => store.getRun(OTHER, 'run_1'))).toBe('not_owned')
      expect(codeOf(() => store.getRun(ACTOR, 'run_missing'))).toBe('not_found')
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_1', createdAt: T1 }))).toBe('active_run_exists')
      store.createRun(ACTOR, { id: 'run_3', conversationId: 'conv_2', createdAt: T1 })
      expect(codeOf(() => store.createRun(OTHER, { id: 'run_x', conversationId: 'conv_1', createdAt: T1 }))).toBe('not_owned')
      expect(codeOf(() => store.createRun(ACTOR, { id: 'run_same', conversationId: 'conv_2', createdAt: T2 }))).toBe('active_run_exists')
      store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '完成', at: T2 })
      const next = store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_1', createdAt: T3 })
      expect(next.run.status).toBe('queued')
      expect(next.event.seq).toBe(1)
    } finally {
      store.close()
    }
  })

  it('transitions non-terminal run statuses, emits run.finished once and rejects terminal rewrites or invalid failure shape', () => {
    const store = openRuntimeStore(':memory:')
    try {
      seedRun(store)
      const running = store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
      expect(running.run.startedAt).toBe(T1)
      expect(running.event.type).toBe('run.status')
      const waiting = store.updateRunStatus(ACTOR, 'run_1', { status: 'waiting', at: T2, cancelRequestedAt: T2 })
      expect(waiting.run.cancelRequestedAt).toBe(T2)
      expect(waiting.event.payload).toEqual({ status: 'waiting', waitingCount: 0, cancelRequestedAt: T2 })
      const completed = store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '最终答复', at: T3 })
      expect(completed.run).toMatchObject({ status: 'completed', answer: '最终答复', endedAt: T3, cancelRequestedAt: T2 })
      expect(completed.event).toMatchObject({
        type: 'run.finished',
        payload: { status: 'completed', answer: '最终答复', cancelRequestedAt: T2 },
      })
      expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'cancelled', at: T4 }))).toBe('run_terminal')
      expect(completed.run.lastEventSeq).toBe(4)
      expect(store.readRunEvents(ACTOR, 'run_1').events.map((event) => event.seq)).toEqual([1, 2, 3, 4])

      seedRun(store, 'conv_fail', 'run_fail')
      expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_fail', { status: 'failed', at: T1 }))).toBe('invalid_input')
      expect(
        codeOf(() => store.updateRunStatus(ACTOR, 'run_fail', { status: 'completed', failure: { code: 'INTERNAL', message: 'x', retryable: false }, at: T1 }))
      ).toBe('invalid_input')
      const failed = store.updateRunStatus(ACTOR, 'run_fail', {
        status: 'failed',
        at: T2,
        cancelRequestedAt: T1,
        failure: { code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true },
      })
      expect(failed.run.failure).toEqual({ code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true })
      expect(failed.event.payload).toMatchObject({
        status: 'failed',
        failure: { code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true },
        cancelRequestedAt: T1,
      })
    } finally {
      store.close()
    }
  })

  it('keeps raw args internal while public views, summaries, events and other actors stay redacted or denied', () => {
    const store = openRuntimeStore(':memory:')
    try {
      seedRun(store)
      const created = store.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { deviceId: 'd1', password: 'RawSecret#1', note: 'call 13800138000' },
        argsDigest: 'a'.repeat(64),
        createdAt: T1,
      })
      expect(created.operation).toMatchObject({ status: 'ready', inputVersion: 1 })
      expect(created.operation.argsDigest).toBeUndefined()
      expect(JSON.stringify(created.operation)).not.toContain('RawSecret#1')
      expect(JSON.stringify(created.event)).not.toContain('RawSecret#1')
      expect(JSON.stringify(created.event)).not.toContain('13800138000')
      expect(created.operation.argsSummary?.password).toBe('***')
      expect(String(created.operation.argsSummary?.note)).not.toContain('13800138000')
      expect(store.readOperationExecutionArgs(ACTOR, 'run_1', 'op_1')).toEqual({
        deviceId: 'd1',
        password: 'RawSecret#1',
        note: 'call 13800138000',
      })
      expect(codeOf(() => store.readOperationExecutionArgs(OTHER, 'run_1', 'op_1'))).toBe('not_owned')
      expect(
        codeOf(() =>
          store.createOperation(ACTOR, { id: 'op_bad', runId: 'run_1', toolName: 'x', toolKind: 'business.query', argsRaw: { proof: 'p' }, createdAt: T1 })
        )
      ).toBe('invalid_input')
      expect(
        codeOf(() =>
          store.createOperation(ACTOR, {
            id: 'op_bad2',
            runId: 'run_1',
            toolName: 'x',
            toolKind: 'business.query',
            argsRaw: { nested: { Authorization: 'Bearer z' } },
            createdAt: T1,
          })
        )
      ).toBe('invalid_input')
    } finally {
      store.close()
    }
  })

  it('claims ready -> dispatching atomically once and never re-queues dispatching or settled operations', () => {
    const store = openRuntimeStore(':memory:')
    try {
      seedRun(store)
      store.createOperation(ACTOR, { id: 'op_1', runId: 'run_1', toolName: 't', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
      const claimed = claimOnRunning(store, ACTOR, 'run_1', 'op_1', T1)
      expect(claimed.operation.status).toBe('dispatching')
      expect(claimed.event.type).toBe('operation.updated')
      expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T2))).toBe('operation_not_dispatchable')
      const settled = store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
      expect(settled.operation.status).toBe('succeeded')
      expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T3))).toBe('operation_not_dispatchable')
    } finally {
      store.close()
    }
  })

  it('keeps dispatching and unknown operations untouched across close/reopen and resolves unknown only with matching evidence', () => {
    const path = tempDbPath('reopen-ops')
    const first = openRuntimeStore(path)
    first.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
    first.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    first.createOperation(ACTOR, { id: 'op_d', runId: 'run_1', toolName: 't1', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
    claimOnRunning(first, ACTOR, 'run_1', 'op_d', T1)
    first.createOperation(ACTOR, {
      id: 'op_u',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R3',
      argsRaw: {},
      createdAt: T1,
    })
    claimOnRunning(first, ACTOR, 'run_1', 'op_u', T1)
    first.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
    const seqBefore = first.getRun(ACTOR, 'run_1').lastEventSeq
    first.close()

    const second = openRuntimeStore(path)
    try {
      expect(second.getOperation(ACTOR, 'run_1', 'op_d').status).toBe('dispatching')
      expect(second.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
      expect(second.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
      expect(codeOf(() => claimOnRunning(second, ACTOR, 'run_1', 'op_d', T3))).toBe('operation_not_dispatchable')
      expect(codeOf(() => claimOnRunning(second, ACTOR, 'run_1', 'op_u', T3))).toBe('operation_not_dispatchable')
      expect(second.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
      expect(codeOf(() => second.settleOperation(ACTOR, 'run_1', 'op_u', { at: T3, outcome: { kind: 'succeeded', outbound: true } }))).toBe(
        'operation_unknown_state'
      )
      expect(codeOf(() => second.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T3 }))).toBe('run_blocked_by_unknown')
      const settled = second.settleOperation(ACTOR, 'run_1', 'op_d', { at: T3, outcome: { kind: 'succeeded', outbound: true } })
      expect(settled.operation.status).toBe('succeeded')
      const evidence = second.recordToolEvidence(ACTOR, {
        id: 'ev_reopen',
        runId: 'run_1',
        operationId: 'op_u',
        inputVersion: 1,
        kind: 'recovery',
        ok: true,
        outbound: true,
        summary: '人工核验：设备重启已完成',
        createdAt: T3,
      })
      const resolved = second.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
        at: T4,
        evidenceId: evidence.id,
        outcome: { kind: 'succeeded', outbound: true },
      })
      expect(resolved.operation.status).toBe('succeeded')
    } finally {
      second.close()
    }
  })

  it('settles dispatching operations with sanitized bounded results and rejects invalid outcomes', () => {
    const store = openRuntimeStore(':memory:')
    try {
      seedRun(store)
      store.createOperation(ACTOR, { id: 'op_1', runId: 'run_1', toolName: 't', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
      expect(codeOf(() => store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } }))).toBe(
        'operation_not_settleable'
      )
      claimOnRunning(store, ACTOR, 'run_1', 'op_1', T1)
      expect(
        codeOf(() =>
          store.settleOperation(ACTOR, 'run_1', 'op_1', {
            at: T2,
            outcome: { kind: 'failed', outbound: true, code: 'OPERATION_OUTCOME_UNKNOWN', reason: 'x', retryable: false },
          })
        )
      ).toBe('invalid_input')
      expect(codeOf(() => store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: false } as never }))).toBe(
        'invalid_input'
      )
      const settled = store.settleOperation(ACTOR, 'run_1', 'op_1', {
        at: T2,
        outcome: { kind: 'succeeded', outbound: true, auditId: 'aud_1' },
        result: { summary: `13800138000 ${'A'.repeat(70_000)}`, elapsedMs: 15, waitMs: 3 },
      })
      expect(settled.operation.status).toBe('succeeded')
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('succeeded')
      if (outcome?.kind === 'succeeded') {
        expect(outcome.auditId).toBe('aud_1')
        expect(Buffer.byteLength(outcome.result?.summary ?? '', 'utf8')).toBeLessThanOrEqual(64 * 1024)
        expect(outcome.result?.summary?.endsWith('…（截断）')).toBe(true)
        expect(outcome.result?.summary).toContain('138****8000')
        expect(outcome.result?.summary).not.toContain('13800138000')
        expect(outcome.result?.elapsedMs).toBe(15)
      }
      expect(codeOf(() => store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T3, outcome: { kind: 'cancelled', outbound: false } }))).toBe(
        'operation_not_settleable'
      )
    } finally {
      store.close()
    }
  })

  it('blocks run completion while unknown is unresolved and accepts only evidence-backed compatible terminal outcomes', () => {
    const store = openRuntimeStore(':memory:')
    try {
      seedRun(store)
      store.createOperation(ACTOR, {
        id: 'op_u',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R3',
        argsRaw: { deviceId: 'd1' },
        createdAt: T1,
      })
      claimOnRunning(store, ACTOR, 'run_1', 'op_u', T1)
      const unknown = store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
      expect(unknown.operation.status).toBe('unknown')
      expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_u', T3))).toBe('operation_not_dispatchable')
      expect(
        codeOf(() =>
          store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T3, outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false } })
        )
      ).toBe('operation_unknown_state')
      expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T3 }))).toBe('run_blocked_by_unknown')
      expect(
        codeOf(() =>
          store.updateRunStatus(ACTOR, 'run_1', { status: 'failed', failure: { code: 'UPSTREAM_UNAVAILABLE', message: 'x', retryable: true }, at: T3 })
        )
      ).toBe('run_blocked_by_unknown')
      expect(
        codeOf(() =>
          store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T3, evidenceId: 'ev_missing', outcome: { kind: 'succeeded', outbound: true } })
        )
      ).toBe('evidence_required')
      store.createOperation(ACTOR, { id: 'op_other', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T1 })
      const otherEvidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_other',
        runId: 'run_1',
        operationId: 'op_other',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        createdAt: T3,
      })
      expect(
        codeOf(() =>
          store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T3, evidenceId: otherEvidence.id, outcome: { kind: 'succeeded', outbound: true } })
        )
      ).toBe('evidence_required')
      const evidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_1',
        runId: 'run_1',
        operationId: 'op_u',
        inputVersion: 1,
        kind: 'recovery',
        ok: true,
        outbound: true,
        summary: '人工核验：设备重启已完成',
        createdAt: T3,
      })
      expect(evidence.truncated).toBe(false)
      expect(
        codeOf(() =>
          store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
            at: T4,
            evidenceId: 'ev_1',
            outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: '核验为超时', retryable: false },
          })
        )
      ).toBe('evidence_required')
      expect(store.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
      const failureEvidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_2',
        runId: 'run_1',
        operationId: 'op_u',
        inputVersion: 1,
        kind: 'recovery',
        ok: false,
        outbound: true,
        code: 'TIMEOUT',
        reason: '核验为超时',
        createdAt: T3,
      })
      const resolved = store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
        at: T4,
        evidenceId: failureEvidence.id,
        outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: '核验为超时', retryable: false },
      })
      expect(resolved.operation.status).toBe('failed')
      expect(
        codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_1', outcome: { kind: 'cancelled', outbound: false } }))
      ).toBe('operation_not_settleable')
      claimOnRunning(store, ACTOR, 'run_1', 'op_other', T4)
      store.settleOperation(ACTOR, 'run_1', 'op_other', { at: T4, outcome: { kind: 'succeeded', outbound: true }, result: { summary: 'ok' } })
      expect(store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '已核验', at: T4 }).run.status).toBe('completed')
    } finally {
      store.close()
    }
  })

  it('permits OPERATION_OUTCOME_UNKNOWN terminal failure while the operation itself stays unknown', () => {
    const store = openRuntimeStore(':memory:')
    try {
      seedRun(store)
      store.createOperation(ACTOR, {
        id: 'op_u',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R3',
        argsRaw: {},
        createdAt: T1,
      })
      claimOnRunning(store, ACTOR, 'run_1', 'op_u', T1)
      store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'response_unverifiable' } })
      const failed = store.updateRunStatus(ACTOR, 'run_1', {
        status: 'failed',
        at: T3,
        failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: '无法核验写操作结果', retryable: false },
      })
      expect(failed.run.failure).toEqual({ code: 'OPERATION_OUTCOME_UNKNOWN', message: '无法核验写操作结果', retryable: false })
      expect(store.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
    } finally {
      store.close()
    }
  })
})

describe('runtime store toolCallId binding', () => {
  it('round-trips canonical toolCallId through operation views, events and completed messages', () => {
    const store = openRuntimeStore(tempDbPath('tc-store'))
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
      claimOnRunning(store, ACTOR, 'run_tc', 'op_tc_1', T0)
      store.settleOperation(ACTOR, 'run_tc', 'op_tc_1', { at: T0, outcome: { kind: 'succeeded', outbound: true }, result: { summary: 'ok' } })
      expect(store.getRunSnapshot(ACTOR, 'run_tc').operations[0]).toMatchObject({ id: 'op_tc_1', status: 'succeeded', toolCallId: 'tc_store_opaque_1' })
      const appended = store.appendSessionEntry(ACTOR, {
        id: 'entry_tc_a',
        conversationId: 'conv_tc',
        createdAt: T0,
        runId: 'run_tc',
        kind: 'assistant_message',
        text: 'Called alarm.query.',
        toolCalls: [
          { operationId: 'op_tc_1', toolCallId: 'tc_store_opaque_1', toolName: 'alarm.query', toolKind: 'business.query', arguments: { q: 'smoke' } },
        ],
      })
      expect(appended.events.find((event) => event.type === 'message.completed')?.payload).toMatchObject({
        toolCalls: [{ operationId: 'op_tc_1', toolCallId: 'tc_store_opaque_1' }],
      })
      const updates = store
        .readRunEvents(ACTOR, 'run_tc')
        .events.filter((event) => event.type === 'operation.updated' && (event.payload as { operation?: { id?: string } }).operation?.id === 'op_tc_1')
      expect(updates.length).toBeGreaterThanOrEqual(3)
      for (const update of updates) {
        expect((update.payload as { operation?: { toolCallId?: string } }).operation?.toolCallId).toBe('tc_store_opaque_1')
      }
    } finally {
      store.close()
    }
  })

  it('leaves host-internal toolCallId absent and rejects malformed or duplicate ids while allowing cross-run reuse', () => {
    const store = openRuntimeStore(tempDbPath('tc-conflict'))
    try {
      store.createConversation(ACTOR, { id: 'conv_a', title: 'Runs A', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_a', conversationId: 'conv_a', createdAt: T0 })
      const base = { runId: 'run_a', toolName: 'alarm.query', toolKind: 'business.query' as const, argsRaw: { q: 'x' }, createdAt: T0 }
      const host = store.createOperation(ACTOR, { ...base, id: 'op_host' })
      expect(host.operation).not.toHaveProperty('toolCallId')
      expect(host.event.payload).toMatchObject({ operation: { id: 'op_host' } })
      expect((host.event.payload as { operation?: Record<string, unknown> }).operation).not.toHaveProperty('toolCallId')
      for (const [index, bad] of ['', ' ', 'bad id', 'tc:call', 'tc.call', 'x'.repeat(129)].entries()) {
        let caught: unknown
        try {
          store.createOperation(ACTOR, { ...base, id: `op_bad_${index}`, toolCallId: bad })
        } catch (error) {
          caught = error
        }
        expect(caught, JSON.stringify(bad)).toBeInstanceOf(RuntimeStoreError)
        expect((caught as RuntimeStoreError).code).toBe('invalid_input')
      }
      expect(store.listOperations(ACTOR, 'run_a')).toHaveLength(1)
      store.createOperation(ACTOR, { ...base, id: 'op_dup_1', toolCallId: 'tc_duplicate_1' })
      const eventsBefore = store.readRunEvents(ACTOR, 'run_a').events.length
      expect(codeOf(() => store.createOperation(ACTOR, { ...base, id: 'op_dup_2', toolCallId: 'tc_duplicate_1' }))).toBe('conflict')
      expect(store.listOperations(ACTOR, 'run_a').map((operation) => operation.id)).toContain('op_dup_1')
      expect(store.listOperations(ACTOR, 'run_a').map((operation) => operation.id)).not.toContain('op_dup_2')
      expect(store.readRunEvents(ACTOR, 'run_a').events).toHaveLength(eventsBefore)
      store.createConversation(ACTOR, { id: 'conv_b', title: 'Runs B', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_b', conversationId: 'conv_b', createdAt: T0 })
      expect(store.createOperation(ACTOR, { ...base, id: 'op_other_run', runId: 'run_b', toolCallId: 'tc_duplicate_1' }).operation.toolCallId).toBe(
        'tc_duplicate_1'
      )
    } finally {
      store.close()
    }
  })
})
