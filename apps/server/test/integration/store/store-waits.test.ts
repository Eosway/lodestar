import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'
const EXPIRES = '2026-01-01T00:10:00.000Z'

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
}

function claimOnRunning(store: RuntimeStore, actorId: string, runId: string, opId: string, at: string) {
  const run = store.getRun(actorId, runId)
  if (run.status === 'queued') store.updateRunStatus(actorId, runId, { status: 'running', at })
  return store.claimOperation(actorId, runId, opId, at)
}

describe('runtime store waits and decisions', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedInputOperation(runId = 'run_1', operationId = 'op_1'): void {
    store.createConversation(ACTOR, { id: `conv_${runId}`, title: runId, createdAt: T0 })
    store.createRun(ACTOR, { id: runId, conversationId: `conv_${runId}`, createdAt: T0 })
    store.createOperation(ACTOR, {
      id: operationId,
      runId,
      toolName: 'device.configure',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_input',
      argsRaw: { deviceId: 'd1' },
      secretFieldPaths: ['password'],
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: `wait_${runId}`,
      runId,
      operationId,
      kind: 'input',
      createdAt: T1,
      expiresAt: EXPIRES,
      form: {
        missing: ['reportId'],
        fields: [
          { path: 'reportId', required: true, schema: { type: 'string' } },
          { path: 'password', secret: true, schema: { type: 'string' } },
          { path: 'note', schema: { type: 'string' } },
        ],
      },
    })
  }

  function seedApprovalOp(): void {
    store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_1',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_approval',
      argsRaw: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: 'wait_1',
      runId: 'run_1',
      operationId: 'op_1',
      kind: 'approval',
      createdAt: T1,
      expiresAt: EXPIRES,
      summary: '将重启设备 d1，请联系 13800138000 确认',
      argsRedacted: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      card: 'transition',
    })
  }

  it('submits an input and opens the next wait in one transaction, rolling back both on an invalid next wait', () => {
    seedInputOperation()
    const before = store.readRunEvents(ACTOR, 'run_1').events.length
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'awaiting_input',
          missing: ['password'],
          submissionId: 'inp_bad',
          idempotencyKey: 'op_1',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T2,
          nextWait: {
            id: 'wait_bad',
            runId: 'run_1',
            operationId: 'op_1',
            kind: 'input',
            createdAt: T2,
            expiresAt: T1,
            form: { missing: ['password'], fields: [{ path: 'password', required: true, schema: { type: 'string' } }] },
          },
        })
      )
    ).toBe('invalid_input')
    expect(store.getWait(ACTOR, 'run_1', 'wait_run_1')).toMatchObject({ status: 'open', inputVersion: 1 })
    expect(store.listWaits(ACTOR, 'run_1')).toHaveLength(1)
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 1, waitId: 'wait_run_1' })
    expect(store.readRunEvents(ACTOR, 'run_1').events).toHaveLength(before)

    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
      operationStatus: 'awaiting_input',
      missing: ['password'],
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
      nextWait: {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['password'], fields: [{ path: 'password', required: true, schema: { type: 'string' } }] },
      },
    })
    expect(submitted.replayed).toBe(false)
    expect(submitted.waitOpened).toMatchObject({ id: 'wait_2', status: 'open', inputVersion: 2 })
    expect(store.getWait(ACTOR, 'run_1', 'wait_run_1').status).toBe('submitted')
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 2, waitId: 'wait_2' })
    expect(store.listWaits(ACTOR, 'run_1').map((wait) => `${wait.id}:${wait.status}`)).toEqual(['wait_run_1:submitted', 'wait_2:open'])
    expect(store.readRunEvents(ACTOR, 'run_1').events.map((event) => event.type)).toEqual(expect.arrayContaining(['input.submitted', 'wait.opened']))
  })

  it('commits operations, assistant entry and waits in one applyToolBatch transaction, rolling back all on an invalid wait', () => {
    store.createConversation(ACTOR, { id: 'conv_b', title: 'conv_b', createdAt: T0 })
    store.createRun(ACTOR, { id: 'run_b', conversationId: 'conv_b', createdAt: T0 })
    store.updateRunStatus(ACTOR, 'run_b', { status: 'running', at: T1 })
    const operation = {
      id: 'op_a',
      runId: 'run_b',
      toolName: 'device.configure',
      toolKind: 'device.command' as const,
      riskLevel: 'R2' as const,
      status: 'awaiting_input' as const,
      argsRaw: {},
      createdAt: T1,
    }
    const applied = store.applyToolBatch(ACTOR, 'run_b', {
      operations: [operation],
      entries: [
        {
          draft: {
            id: 'entry_a',
            conversationId: 'conv_b',
            createdAt: T1,
            runId: 'run_b',
            kind: 'assistant_message' as const,
            text: '',
            toolCalls: [{ operationId: 'op_a', toolName: 'device.configure', toolKind: 'device.command' as const, arguments: {} }],
          },
        },
      ],
      waits: [
        {
          id: 'wait_a',
          runId: 'run_b',
          operationId: 'op_a',
          kind: 'input' as const,
          createdAt: T1,
          expiresAt: EXPIRES,
          form: { missing: ['token'], fields: [{ path: 'token', required: true as const, schema: { type: 'string' } }] },
        },
      ],
    })
    expect(applied.waits).toMatchObject([{ id: 'wait_a', status: 'open' }])
    expect(applied.operations).toMatchObject([{ id: 'op_a', waitId: 'wait_a' }])
    expect(applied.entries).toMatchObject([{ id: 'entry_a', kind: 'assistant_message' }])
    const eventsBefore = store.readRunEvents(ACTOR, 'run_b').events.length
    expect(
      codeOf(() =>
        store.applyToolBatch(ACTOR, 'run_b', {
          operations: [{ ...operation, id: 'op_b', argsRaw: {} }],
          entries: [
            {
              draft: {
                id: 'entry_b',
                conversationId: 'conv_b',
                createdAt: T1,
                runId: 'run_b',
                kind: 'assistant_message',
                text: 'partial',
                toolCalls: [{ operationId: 'op_b', toolName: 'device.configure', toolKind: 'device.command', arguments: {} }],
              },
            },
          ],
          waits: [
            {
              id: 'wait_b',
              runId: 'run_b',
              operationId: 'op_b',
              kind: 'input',
              createdAt: T1,
              expiresAt: T0,
              form: { missing: ['token'], fields: [{ path: 'token', required: true, schema: { type: 'string' } }] },
            },
          ],
        })
      )
    ).toBe('invalid_input')
    expect(store.listOperations(ACTOR, 'run_b').map((item) => item.id)).toEqual(['op_a'])
    expect(store.listWaits(ACTOR, 'run_b').map((item) => item.id)).toEqual(['wait_a'])
    expect(store.listConversationEntriesInternalForActor(ACTOR, 'conv_b', { limit: 100 }).entries.map((entry) => entry.id)).toEqual(['entry_a'])
    expect(store.readRunEvents(ACTOR, 'run_b').events).toHaveLength(eventsBefore)
  })

  it('records an immutable approve decision, releases the operation to ready and replays idempotently', () => {
    seedApprovalOp()
    expect(codeOf(() => store.decideWait(OTHER, 'run_1', 'wait_1', { decisionId: 'dec_x', action: 'approve', decidedAt: T2 }))).toBe('not_owned')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_bad', action: 'maybe' as never, decidedAt: T2 }))).toBe(
      'invalid_decision'
    )
    const decided = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_1', action: 'approve', actorName: '张三', decidedAt: T2 })
    expect(decided.replayed).toBe(false)
    expect(decided.decision).toEqual({
      id: 'dec_1',
      waitId: 'wait_1',
      operationId: 'op_1',
      inputVersion: 1,
      action: 'approve',
      actorId: ACTOR,
      actorName: '张三',
      decidedAt: T2,
    })
    expect(decided.wait.status).toBe('approved')
    if (decided.wait.kind === 'approval') expect(decided.wait.decisionId).toBe('dec_1')
    expect(decided.operation).toMatchObject({ status: 'ready', decisionId: 'dec_1', decisionActorId: ACTOR })
    expect(decided.operation.waitId).toBeUndefined()
    expect(decided.events.map((event) => event.type)).toEqual(['decision.recorded', 'wait.closed', 'operation.updated'])
    expect(decided.events.map((event) => event.seq)).toEqual([5, 6, 7])
    expect(store.getRun(ACTOR, 'run_1').waitingCount).toBe(0)
    const replay = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_1', action: 'approve', decidedAt: T3 })
    expect(replay).toMatchObject({ replayed: true, decision: decided.decision, events: [] })
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(7)
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_2', action: 'reject', decidedAt: T3 }))).toBe('wait_already_decided')
    expect(claimOnRunning(store, ACTOR, 'run_1', 'op_1', T4).operation.status).toBe('dispatching')
  })

  it('opens an approval wait bound to operation version with redacted summary/args and rejects a duplicate open', () => {
    store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_1',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_approval',
      argsRaw: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      createdAt: T1,
    })
    const opened = store.openWait(ACTOR, {
      id: 'wait_1',
      runId: 'run_1',
      operationId: 'op_1',
      kind: 'approval',
      createdAt: T1,
      expiresAt: EXPIRES,
      summary: '将重启设备 d1，请联系 13800138000 确认',
      argsRedacted: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      card: 'transition',
    })
    expect(opened.wait).toMatchObject({ kind: 'approval', status: 'open', inputVersion: 1, decisionRule: 'single_actor', card: 'transition' })
    if (opened.wait.kind === 'approval') {
      expect(opened.wait.summary).not.toContain('13800138000')
      expect(opened.wait.argsRedacted.password).toBe('***')
    }
    expect(opened.operation).toMatchObject({ status: 'awaiting_approval', waitId: 'wait_1' })
    expect(opened.events.map((event) => event.type)).toEqual(['wait.opened', 'operation.updated'])
    expect(opened.events.map((event) => event.seq)).toEqual([3, 4])
    expect(store.getRun(ACTOR, 'run_1').waitingCount).toBe(1)
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_2',
          runId: 'run_1',
          operationId: 'op_1',
          kind: 'approval',
          createdAt: T1,
          expiresAt: EXPIRES,
          summary: '重复确认',
          argsRedacted: {},
        })
      )
    ).toBe('conflict')
  })

  it('rejects approval wait opening without riskLevel and rejects kind mismatches or invalid wait bounds', () => {
    store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_unknown_risk',
      runId: 'run_1',
      toolName: 'custom.thing',
      toolKind: 'business.command',
      status: 'awaiting_approval',
      argsRaw: {},
      createdAt: T1,
    })
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_x',
          runId: 'run_1',
          operationId: 'op_unknown_risk',
          kind: 'approval',
          createdAt: T1,
          expiresAt: EXPIRES,
          summary: '需确认',
          argsRedacted: {},
        })
      )
    ).toBe('invalid_input')
    store.createOperation(ACTOR, {
      id: 'op_input',
      runId: 'run_1',
      toolName: 'device.configure',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_input',
      argsRaw: {},
      createdAt: T1,
    })
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_i',
          runId: 'run_1',
          operationId: 'op_input',
          kind: 'approval',
          createdAt: T1,
          expiresAt: EXPIRES,
          summary: '错配',
          argsRedacted: {},
        })
      )
    ).toBe('wait_kind_mismatch')
    store.createOperation(ACTOR, {
      id: 'op_approve',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_approval',
      argsRaw: {},
      createdAt: T1,
    })
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_bad',
          runId: 'run_1',
          operationId: 'op_approve',
          kind: 'approval',
          createdAt: T1,
          expiresAt: T1,
          summary: 'x',
          argsRedacted: {},
        })
      )
    ).toBe('invalid_input')
    store.openWait(ACTOR, {
      id: 'wait_approve',
      runId: 'run_1',
      operationId: 'op_approve',
      kind: 'approval',
      createdAt: T1,
      expiresAt: EXPIRES,
      summary: '确认',
      argsRedacted: {},
    })
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_approve', {
          operationStatus: 'ready',
          submissionId: 'inp_x',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
        })
      )
    ).toBe('wait_kind_mismatch')
  })

  it('maps reject decisions to a rejected operation outcome carrying decisionId and keeps it non-dispatchable', () => {
    seedApprovalOp()
    const decided = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_rej', action: 'reject', decidedAt: T2 })
    expect(decided.wait.status).toBe('rejected')
    expect(decided.operation.outcome).toEqual({ kind: 'rejected', outbound: false, decisionId: 'dec_rej' })
    expect(decided.operation).toMatchObject({ decisionId: 'dec_rej', decisionActorId: ACTOR })
    expect(decided.operation.waitId).toBeUndefined()
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T3))).toBe('operation_not_dispatchable')
    expect(store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_rej', action: 'reject', decidedAt: T4 })).toMatchObject({
      replayed: true,
      events: [],
    })
  })

  it('closes waits as expired/cancelled with CAS, maps operation outcomes and rejects late decisions', () => {
    seedApprovalOp()
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_late', action: 'approve', decidedAt: EXPIRES }))).toBe('wait_expired')
    const expired = store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: EXPIRES })
    expect(expired.wait).toMatchObject({ status: 'expired', resolvedAt: EXPIRES })
    expect(expired.operation.status).toBe('expired')
    expect(expired.operation.outcome).toEqual({ kind: 'expired', outbound: false, waitId: 'wait_1' })
    expect(expired.events.map((event) => event.type)).toEqual(['wait.closed', 'operation.updated'])
    expect(store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: T4 }).events).toEqual([])
    expect(codeOf(() => store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'cancelled', at: T4 }))).toBe('wait_expired')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_late', action: 'approve', decidedAt: T4 }))).toBe('wait_expired')
    store.createOperation(ACTOR, {
      id: 'op_2',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_approval',
      argsRaw: {},
      createdAt: T2,
    })
    store.openWait(ACTOR, {
      id: 'wait_2',
      runId: 'run_1',
      operationId: 'op_2',
      kind: 'approval',
      createdAt: T2,
      expiresAt: EXPIRES,
      summary: '二次确认',
      argsRedacted: {},
    })
    const cancelled = store.closeWait(ACTOR, 'run_1', 'wait_2', { status: 'cancelled', at: T3 })
    expect(cancelled.operation.status).toBe('cancelled')
    expect(cancelled.operation.outcome).toEqual({ kind: 'cancelled', outbound: false })
  })

  it('submits input once, bumps inputVersion, redacts public values and replays immutable idempotent requests', () => {
    seedInputOperation()
    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1', password: 'TopSecret#9', note: 'Bearer abcdefghijklmnop' },
      submittedAt: T2,
    })
    expect(submitted.replayed).toBe(false)
    expect(submitted.submission).toEqual({
      id: 'inp_1',
      waitId: 'wait_run_1',
      operationId: 'op_1',
      inputVersion: 2,
      operationStatus: 'ready',
      submittedAt: T2,
      submittedBy: ACTOR,
    })
    expect('runId' in submitted.submission).toBe(false)
    expect(submitted.wait.status).toBe('submitted')
    expect(submitted.operation).toMatchObject({ status: 'ready', inputVersion: 2 })
    expect(submitted.operation.waitId).toBeUndefined()
    expect(submitted.events.map((event) => event.type)).toEqual(['input.submitted', 'wait.closed', 'operation.updated'])
    expect(submitted.events.map((event) => event.seq)).toEqual([5, 6, 7])
    const publicJson = JSON.stringify([submitted, store.readRunEvents(ACTOR, 'run_1'), store.getRunSnapshot(ACTOR, 'run_1')])
    expect(publicJson).not.toContain('TopSecret#9')
    expect(publicJson).not.toContain('abcdefghijklmnop')
    const replay = store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
      operationStatus: 'ready',
      submissionId: 'inp_other',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { note: 'Bearer abcdefghijklmnop', password: 'TopSecret#9', reportId: 'r1' },
      submittedAt: T3,
    })
    expect(replay).toMatchObject({ replayed: true, submission: submitted.submission, events: [] })
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(7)
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'ready',
          submissionId: 'inp_2',
          idempotencyKey: 'op_1',
          inputVersion: 1,
          values: { reportId: 'r2', password: 'TopSecret#9' },
          submittedAt: T3,
        })
      )
    ).toBe('idempotency_key_conflict')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'ready',
          submissionId: 'inp_3',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T3,
        })
      )
    ).toBe('wait_input_version_conflict')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'ready',
          submissionId: 'inp_4',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T3,
        })
      )
    ).toBe('wait_already_submitted')
  })

  it('replays an immutable input submission before validating server-generated fields', () => {
    seedInputOperation('run_in', 'op_in')
    const submitted = store.submitWaitInput(ACTOR, 'run_in', 'wait_run_in', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_in',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
    })
    expect(submitted.replayed).toBe(false)
    const replay = store.submitWaitInput(ACTOR, 'run_in', 'wait_run_in', {
      submissionId: '',
      idempotencyKey: 'op_in',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: 'not-a-time',
    })
    expect(replay).toMatchObject({ replayed: true, submission: submitted.submission, events: [] })
  })

  it('rejects structured schema errors atomically and advances version only for missing-only revalidation', () => {
    seedInputOperation()
    const eventsBefore = store.readRunEvents(ACTOR, 'run_1', { limit: 100 }).lastEventSeq
    let failed: unknown
    try {
      store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
        submissionId: 'inp_bad',
        inputVersion: 1,
        values: { reportId: 'r1' },
        submittedAt: T2,
        operationStatus: 'awaiting_input',
        missing: ['password'],
        schemaErrors: [{ path: '/password', message: '长度低于允许下限', keyword: 'minLength' }],
      })
    } catch (error) {
      failed = error
    }
    expect(failed).toMatchObject({
      code: 'invalid_wait_input',
      waitInputDetails: { missing: ['password'], errors: [{ path: '/password', message: '长度低于允许下限', keyword: 'minLength' }] },
    })
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 1 })
    expect(store.getWait(ACTOR, 'run_1', 'wait_run_1')).toMatchObject({ status: 'open', inputVersion: 1 })
    expect(store.readRunEvents(ACTOR, 'run_1', { limit: 100 }).lastEventSeq).toBe(eventsBefore)
    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
      submissionId: 'inp_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
      operationStatus: 'awaiting_input',
      missing: ['password'],
    })
    expect(submitted.submission).toMatchObject({ operationStatus: 'awaiting_input', missing: ['password'] })
    expect(submitted.submission).not.toHaveProperty('validationErrors')
    expect(submitted.operation).toMatchObject({ status: 'awaiting_input', inputVersion: 2 })
    const reopened = store.openWait(ACTOR, {
      id: 'wait_2',
      runId: 'run_1',
      operationId: 'op_1',
      kind: 'input',
      createdAt: T2,
      expiresAt: EXPIRES,
      form: { missing: ['password'], fields: [{ path: 'password', secret: true, schema: { type: 'string' } }] },
    })
    expect(reopened.wait.inputVersion).toBe(2)
  })

  it('rejects submissions after expiry and closes an expired input wait together with its operation', () => {
    seedInputOperation()
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: EXPIRES,
        })
      )
    ).toBe('wait_expired')
    const closed = store.closeWait(ACTOR, 'run_1', 'wait_run_1', { status: 'expired', at: EXPIRES })
    expect(closed.operation.status).toBe('expired')
    expect(closed.operation.outcome).toEqual({ kind: 'expired', outbound: false, waitId: 'wait_run_1' })
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late_2',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_expired')
  })
})
