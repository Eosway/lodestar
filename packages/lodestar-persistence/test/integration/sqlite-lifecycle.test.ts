import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  enableGovernance,
  enableLifecycleGovernance,
  openGovernedSqliteStore,
  openLifecycleGovernedSqliteStore,
  openSqliteStore,
} from '../../src/sqlite/index.js'
import { LIFECYCLE_INDEXES, LIFECYCLE_TRIGGER_DDL, LIFECYCLE_TRIGGERS, lifecycleSchemaStatements } from '../../src/sqlite/lifecycle-schema.js'
import type { TrustedScope } from '@eosway/lodestar-control'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-30-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const scope: TrustedScope = { subjectId: 'subject_a' as never, domainId: 'domain_a' as never }
const owner = { instanceId: 'inst_1', epoch: 1 }

function rawDispatchCount(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }).count)
  } finally {
    db.close()
  }
}

function withCommitFault<T>(mode: 'before' | 'after', action: () => Promise<T>): Promise<T> {
  const original = DatabaseSync.prototype.exec
  let armed = true
  DatabaseSync.prototype.exec = function patchedExec(this: DatabaseSync, sql: string): void {
    if (armed && sql === 'COMMIT') {
      armed = false
      if (mode === 'before') throw new Error('injected crash before commit')
      original.call(this, sql)
      throw new Error('injected crash after commit')
    }
    original.call(this, sql)
  }
  return action().finally(() => {
    DatabaseSync.prototype.exec = original
  })
}

type GovernedStore = ReturnType<typeof openLifecycleGovernedSqliteStore>
type GovernedLifecycle = NonNullable<GovernedStore['lifecycle']>

function fullDbDump(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
    const out: Record<string, unknown> = {}
    for (const { name } of tables) out[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
    return JSON.stringify(out)
  } finally {
    db.close()
  }
}

function runEventCount(path: string, runId: string): number {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { count: number }).count)
  } finally {
    db.close()
  }
}

async function prepareOpenWait(prefix: string, kind: 'input' | 'confirmation', deadline: number) {
  const path = tempDbPath(prefix)
  seedLifecycle(path)
  const store = openLifecycleGovernedSqliteStore(path)
  const lifecycle = store.lifecycle!
  const runId = await admit(store, `cmd_admit_${prefix}`)
  const claimed = await lifecycle.claimRun({
    scope,
    commandId: `cmd_claim_${prefix}` as never,
    runId: runId as never,
    expectedCheckpointRevision: 1,
    owner,
    now: 2_000,
  })
  if (!claimed.ok) throw new Error(claimed.failure.message)
  const operationId = kind === 'input' ? 'op_input_exp' : 'op_conf_exp'
  const waitId = kind === 'input' ? 'wait_input_exp' : 'wait_conf_exp'
  const planned = await lifecycle.recordBatchPlan({
    scope,
    commandId: `cmd_plan_${prefix}` as never,
    runId: runId as never,
    owner,
    expectedCheckpointRevision: 1,
    now: 2_001,
    batchId: `batch_${prefix}`,
    assistantEntryId: `entry_${prefix}`,
    assistantText: 'wait for expiry',
    capsetRef: 'lifecycle',
    plannedAt: 2_001,
    calls: [
      {
        toolCallId: `call_${prefix}`,
        operationId: operationId as never,
        toolName: kind === 'input' ? 'orders.read' : 'orders.write',
        toolKind: kind === 'input' ? 'business.query' : 'business.command',
        riskLevel: kind === 'input' ? 'R1' : 'R2',
        inputRevision: 1,
        evidenceRule: { kind: 'operation-result' },
        argsSummary: '{}',
        argsDigest: 'b'.repeat(64),
        executionArgs: '{"id":"1"}',
        capabilityRef: 'cap.read',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        actualAction: 'read',
        actualTarget: 'orders/1',
        wait:
          kind === 'input'
            ? {
                waitId: waitId as never,
                operationId: operationId as never,
                kind: 'input' as const,
                inputRevision: 1,
                deadline,
                form: { missing: ['name'], fields: [] },
              }
            : {
                waitId: waitId as never,
                operationId: operationId as never,
                kind: 'confirmation' as const,
                inputRevision: 1,
                deadline,
              },
      },
    ],
    initialWait: null,
  })
  if (!planned.ok) throw new Error(planned.failure.message)
  return { path, store, lifecycle, runId, operationId, waitId, deadline }
}

interface ApprovedWrite {
  readonly path: string
  readonly store: ReturnType<typeof openLifecycleGovernedSqliteStore>
  readonly runId: string
  readonly operationId: string
  readonly waitId: string
  readonly approval: Parameters<GovernedLifecycle['consumeWriteDispatch']>[0]['approval']
}

async function prepareApprovedWrite(prefix: string, withTail = false, ruleKind: 'bound-read' | 'operation-result' = 'bound-read'): Promise<ApprovedWrite> {
  const path = tempDbPath(prefix)
  seedLifecycle(path)
  const store = openLifecycleGovernedSqliteStore(path)
  const lifecycle = store.lifecycle!
  const runId = await admit(store, 'cmd_admit_write')
  const claimed = await lifecycle.claimRun({
    scope,
    commandId: 'cmd_claim_write' as never,
    runId: runId as never,
    expectedCheckpointRevision: 1,
    owner,
    now: 2_000,
  })
  expect(claimed.ok).toBe(true)
  const operationId = 'op_write_1'
  const waitId = 'wait_write_1'
  const planned = await lifecycle.recordBatchPlan({
    scope,
    commandId: 'cmd_plan_write' as never,
    runId: runId as never,
    owner,
    expectedCheckpointRevision: 1,
    now: 2_001,
    batchId: 'batch_write_1',
    assistantEntryId: 'entry_write_1',
    assistantText: 'confirming write',
    capsetRef: 'lifecycle',
    plannedAt: 2_001,
    calls: [
      {
        toolCallId: 'call_write_1',
        operationId: operationId as never,
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        inputRevision: 1,
        evidenceRule:
          ruleKind === 'bound-read' ? { kind: 'bound-read' as const, readCapabilityRef: 'cap.read' as never } : { kind: 'operation-result' as const },
        argsSummary: '{"tool":"orders.write"}',
        argsDigest: 'b'.repeat(64),
        executionArgs: '{"id":"7"}',
        capabilityRef: 'cap.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        actualAction: 'write',
        actualTarget: 'orders/7',
        wait: { waitId: waitId as never, operationId: operationId as never, kind: 'confirmation', inputRevision: 1, deadline: 90_000 },
      },
      ...(withTail
        ? [
            {
              toolCallId: 'call_tail_1',
              operationId: 'op_tail_1' as never,
              toolName: 'orders.read',
              toolKind: 'business.query',
              riskLevel: 'R1',
              inputRevision: 1,
              evidenceRule: { kind: 'operation-result' as const },
              argsSummary: '{"tool":"orders.read"}',
              argsDigest: 'c'.repeat(64),
              executionArgs: '{"id":"7"}',
              capabilityRef: 'cap.read',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-tail',
              actualAction: 'read',
              actualTarget: 'orders/7',
            },
          ]
        : []),
    ],
    initialWait: null,
  })
  if (!planned.ok) throw new Error(planned.failure.message)
  const resolved = await lifecycle.resolveWait({
    scope,
    commandId: 'cmd_approve_write' as never,
    runId: runId as never,
    waitId: waitId as never,
    expectedInputRevision: 1,
    decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
    now: 2_002,
  })
  if (!resolved.ok) throw new Error(resolved.failure.message)
  if (resolved.value.approval === undefined) throw new Error('missing approval binding')
  return { path, store, runId, operationId, waitId, approval: resolved.value.approval }
}

function consumeInput(path: ApprovedWrite, dispatchId: string, commandId: string, now = 2_010) {
  return {
    scope,
    commandId: commandId as never,
    runId: path.runId as never,
    owner,
    operationId: path.operationId as never,
    expectedCheckpointRevision: 3,
    expectedInputRevision: 1,
    capabilityRevision: '1' as never,
    bindingRevision: 'binding-write',
    approval: path.approval,
    permissionRef: 'perm_write_1' as never,
    permissionValidUntil: 80_000,
    actualAction: 'write',
    actualTarget: 'orders/7',
    requestDigest: 'b'.repeat(64) as never,
    dispatchId: dispatchId as never,
    now,
    batchId: 'batch_write_1' as never,
    waitId: path.waitId as never,
    verifyPlan: {
      readCapabilityRef: 'cap.read' as never,
      verificationRevision: 'binding-write',
      boundReadTarget: 'orders/7',
      maxAttempts: 2,
      verificationDeadline: 50_000,
    },
  }
}

function submitPreparation(previousDigest: string, mergedJson: string, now: number) {
  return {
    runProof: { proofRef: `proof_submit_run_${now}`, validUntil: now + 60_000 },
    waitProof: { proofRef: `proof_submit_wait_${now}`, validUntil: now + 60_000 },
    previousInputRevision: 1,
    previousInputDigest: previousDigest,
    previousEvidenceRule: { kind: 'operation-result' as const },
    nextInputRevision: 2,
    mergedJson,
    nextInputDigest: createHash('sha256').update(mergedJson).digest('hex'),
    nextEvidenceRule: { kind: 'operation-result' as const },
  }
}

async function prepareResumedOrdinary(prefix: string) {
  const path = tempDbPath(prefix)
  seedLifecycle(path)
  const store = openLifecycleGovernedSqliteStore(path)
  const lifecycle = store.lifecycle!
  const runId = await admit(store, `cmd_admit_${prefix}`)
  const firstClaim = await lifecycle.claimRun({
    scope,
    commandId: `cmd_claim_${prefix}` as never,
    runId: runId as never,
    expectedCheckpointRevision: 1,
    owner,
    now: 2_000,
  })
  if (!firstClaim.ok) throw new Error(firstClaim.failure.message)
  const planned = await lifecycle.recordBatchPlan({
    scope,
    commandId: `cmd_plan_${prefix}` as never,
    runId: runId as never,
    owner,
    expectedCheckpointRevision: 1,
    now: 2_001,
    batchId: 'batch_1',
    assistantEntryId: 'entry_1',
    assistantText: 'reading',
    capsetRef: 'lifecycle',
    plannedAt: 2_001,
    calls: [
      {
        toolCallId: 'call_1',
        operationId: 'op_1' as never,
        toolName: 'orders.read',
        toolKind: 'business.query',
        riskLevel: 'R1',
        inputRevision: 1,
        evidenceRule: { kind: 'operation-result' },
        argsSummary: '{"tool":"orders.read"}',
        argsDigest: 'b'.repeat(64),
        executionArgs: '{"id":"7"}',
        capabilityRef: 'cap.read',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        actualAction: 'read',
        actualTarget: 'orders/7',
        wait: null,
      },
    ],
    initialWait: null,
  })
  if (!planned.ok) throw new Error(planned.failure.message)
  const released = await lifecycle.releaseRun({
    scope,
    commandId: `cmd_release_${prefix}` as never,
    runId: runId as never,
    expectedCheckpointRevision: 2,
    owner,
    now: 2_002,
  })
  if (!released.ok) throw new Error(released.failure.message)
  const blocked = await lifecycle.recordAuthorizationBlock({
    scope,
    commandId: `cmd_block_${prefix}` as never,
    runId: runId as never,
    expectedRound: null,
    expectedProgress: { checkpointRevision: 2, pendingStep: 'operation.execute' },
    blockedAt: 3_000,
    deadline: 90_000,
    reason: 'authority-unavailable',
    audit: {
      action: 'authorization.block',
      actorId: scope.subjectId,
      at: 3_000,
      source: 'system',
      reason: 'authority-unavailable',
      kind: 'authorization.blocked',
      roundId: 'placeholder',
      roundRevision: 1,
    },
  })
  if (!blocked.ok) throw new Error(blocked.failure.message)
  const roundId = blocked.value.id
  const resumed = await lifecycle.resumeAuthorization({
    scope,
    commandId: `cmd_resume_${prefix}` as never,
    runId: runId as never,
    round: { roundId, revision: 1, deadline: 90_000 },
    acceptedRevision: 2,
    grant: { proofRef: 'proof_close', validUntil: 85_000 },
    contextRef: 'ctx_close',
    contextValidUntil: 80_000,
    now: 4_000,
    audit: {
      action: 'authorization.resume',
      actorId: scope.subjectId,
      at: 4_000,
      source: 'system',
      reason: 'resumed',
      kind: 'authorization.resumed',
      roundId,
      roundRevision: 2,
    },
  })
  if (!resumed.ok) throw new Error(resumed.failure.message)
  const roundOwner = { instanceId: 'inst_2', epoch: 2 }
  const claimed = await lifecycle.claimRun({
    scope,
    commandId: `cmd_claim_resumed_${prefix}` as never,
    runId: runId as never,
    expectedCheckpointRevision: 2,
    owner: roundOwner,
    now: 4_500,
    authorizationGate: { roundId, revision: 2, deadline: 90_000 },
  })
  if (!claimed.ok) throw new Error(claimed.failure.message)
  return { path, store, lifecycle, runId, roundId, deadline: 90_000, owner: roundOwner }
}

function seedLifecycle(path: string): void {
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
}

async function admit(store: ReturnType<typeof openLifecycleGovernedSqliteStore>, commandId = 'cmd_admit_1'): Promise<string> {
  const accepted = await store.admission.acceptRun({
    scope,
    commandId: commandId as never,
    target: { kind: 'new-conversation', title: 'Lifecycle' },
    text: 'hello',
    request: { requestDigest: 'a'.repeat(64) },
    now: 1000,
    routes: [{ path: '/orders' }],
  })
  expect(accepted.ok).toBe(true)
  if (!accepted.ok) throw new Error(accepted.failure.message)
  if (accepted.value.kind !== 'committed') throw new Error('expected committed admission')
  return accepted.value.value.run.id as string
}

describe('P02-30 SQLite lifecycle v2', () => {
  it('enables on standard v1, reopens at version 3, and persists a complete planned batch', async () => {
    const path = tempDbPath('enable')
    seedLifecycle(path)
    {
      const db = new DatabaseSync(path)
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(3)
      expect(db.prepare('SELECT id, schema_version FROM runtime_governance_meta').all()).toEqual([{ id: 1, schema_version: 2 }])
      db.close()
    }
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const runId = await admit(store)
      const lifecycle = store.lifecycle!
      const initial = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      expect(initial.ok).toBe(true)
      if (!initial.ok) throw new Error(initial.failure.message)
      expect(initial.value.checkpointRevision).toBe(1)
      expect(initial.value.routes).toEqual([{ path: '/orders' }])
      const owner = { instanceId: 'inst_1', epoch: 1 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2000,
      })
      expect(claimed.ok).toBe(true)
      if (!claimed.ok) throw new Error(claimed.failure.message)
      expect(claimed.value.run.owner).toEqual(owner)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2001,
        batchId: 'batch_1',
        assistantEntryId: 'entry_assistant_1',
        assistantText: 'calling tool',
        capsetRef: 'lifecycle',
        plannedAt: 2001,
        calls: [
          {
            toolCallId: 'call_1',
            operationId: 'op_1' as never,
            toolName: 'primary.query',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"primary.query"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":1}',
            capabilityRef: 'cap.query',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding:1',
            actualAction: 'query',
            actualTarget: 'orders',
            wait: null,
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      const afterPlan = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      expect(afterPlan.ok).toBe(true)
      if (!afterPlan.ok) throw new Error(afterPlan.failure.message)
      expect(afterPlan.value.calls).toHaveLength(1)
      const result = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_result' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 2,
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        operationId: 'op_1' as never,
        attemptId: 'attempt_1',
        batchId: 'batch_1',
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64),
        conclusion: 'succeeded',
        resultText: 'ok',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding:1',
        now: 2002,
      })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.failure.message)
      const afterResult = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      expect(afterResult.ok).toBe(true)
      if (!afterResult.ok) throw new Error(afterResult.failure.message)
      expect(afterResult.value.calls[0]?.conclusion).toBe('succeeded')
      expect(afterResult.value.calls[0]?.resultRef).toBeTruthy()
    } finally {
      store.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(path)
    try {
      const state = await reopened.lifecycle!.readLifecycleRunState({ scope, runId: (await admit(reopened, 'cmd_admit_2')) as never })
      expect(state.ok).toBe(true)
    } finally {
      reopened.close()
    }
  })

  it('keeps authorization round CAS, re-block clears context, and deadline closes the round', async () => {
    const path = tempDbPath('round')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const runId = await admit(store)
      const lifecycle = store.lifecycle!
      const blocked = await lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_block_1' as never,
        runId: runId as never,
        expectedRound: null,
        expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
        blockedAt: 10_000,
        deadline: 10_000 + 60_000,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 10_000,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.blocked',
          roundId: 'round_placeholder',
          roundRevision: 1,
        },
      })
      if (!blocked.ok) throw new Error(blocked.failure.message)
      expect(blocked.value.revision).toBe(1)
      expect(blocked.value.status).toBe('open')
      const roundId = blocked.value.id
      const resumed = await lifecycle.resumeAuthorization({
        scope,
        commandId: 'cmd_resume_1' as never,
        runId: runId as never,
        round: { roundId, revision: 1, deadline: 70_000 },
        acceptedRevision: 2,
        grant: { proofRef: 'proof_1', validUntil: 30_000 },
        contextRef: 'ctx_1',
        contextValidUntil: 25_000,
        now: 11_000,
        audit: {
          action: 'authorization.resume',
          actorId: scope.subjectId,
          at: 11_000,
          source: 'system',
          reason: 'resumed',
          kind: 'authorization.resumed',
          roundId,
          roundRevision: 2,
        },
      })
      expect(resumed.ok).toBe(true)
      if (!resumed.ok) throw new Error(resumed.failure.message)
      expect(resumed.value.acceptedRevision).toBe(2)
      const resumedState = await lifecycle.readAuthorizationState({ scope, runId: runId as never })
      expect(resumedState.ok).toBe(true)
      if (resumedState.ok) {
        expect(resumedState.value?.status).toBe('resumed')
        expect(resumedState.value?.acceptanceContextRef).toBe('ctx_1')
      }
      const replayed = await lifecycle.resumeAuthorization({
        scope,
        commandId: 'cmd_resume_1' as never,
        runId: runId as never,
        round: { roundId, revision: 1, deadline: 70_000 },
        acceptedRevision: 2,
        grant: { proofRef: 'proof_1', validUntil: 30_000 },
        contextRef: 'ctx_1',
        contextValidUntil: 25_000,
        now: 11_500,
        audit: {
          action: 'authorization.resume',
          actorId: scope.subjectId,
          at: 11_500,
          source: 'system',
          reason: 'resumed',
          kind: 'authorization.resumed',
          roundId,
          roundRevision: 2,
        },
      })
      expect(replayed.ok).toBe(true)
      if (replayed.ok) {
        expect(replayed.value.id).toBe(resumed.value.id)
        expect(replayed.value.wakeScheduler).toBe(false)
        expect(replayed.value.acceptedRevision).toBe(2)
      }
      const reblocked = await lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_block_2' as never,
        runId: runId as never,
        expectedRound: { roundId, revision: 2, deadline: 70_000 },
        expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
        blockedAt: 12_000,
        deadline: 70_000,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 12_000,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.revoked',
          roundId,
          roundRevision: 3,
        },
      })
      expect(reblocked.ok).toBe(true)
      if (!reblocked.ok) throw new Error(reblocked.failure.message)
      expect(reblocked.value.revision).toBe(3)
      expect(reblocked.value.status).toBe('open')
      expect(reblocked.value.acceptanceContextRef).toBeUndefined()
      const resolved = await lifecycle.resolveAuthorizationDeadline({
        scope,
        commandId: 'cmd_deadline' as never,
        runId: runId as never,
        round: { roundId, revision: 3, deadline: 70_000 },
        now: 70_000,
        audit: {
          action: 'authorization.deadline',
          actorId: scope.subjectId,
          at: 70_000,
          source: 'system',
          reason: 'expired',
          kind: 'authorization.deadline-expired',
          roundId,
          roundRevision: 3,
        },
      })
      expect(resolved.ok).toBe(true)
      if (!resolved.ok) throw new Error(resolved.failure.message)
      expect(resolved.value.round.status).toBe('closed')
      const claimAfterDeadline = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_deadline' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_2', epoch: 1 },
        now: 70_001,
      })
      expect(claimAfterDeadline.ok).toBe(false)
    } finally {
      store.close()
    }
  })

  it('closes an authorized round atomically with its determinate result and next progress, rejects tuple mismatches, and rolls back an injected post-write fault', async () => {
    const prepared = await prepareResumedOrdinary('closure-ordinary')
    const { path, store, lifecycle, runId, roundId, deadline, owner: roundOwner } = prepared
    type OrdinaryResultInput = Parameters<GovernedLifecycle['recordOrdinaryResult']>[0]
    type ClosureInput = NonNullable<OrdinaryResultInput['authorizationClosure']>
    const snapshot = (): string => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return JSON.stringify({
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId),
          lifecycle: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId),
          round: db
            .prepare(
              `SELECT round_id, revision, accepted_revision, accepted_receipt_id, context_ref, context_valid_until,
                      claimed_epoch, status, close_reason, closed_at, pending_step, checkpoint_revision, deadline, first_blocked_at
               FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?`
            )
            .get(runId),
          calls: db.prepare('SELECT ordinal, conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
          audits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get(),
          lifecycleAudits: db.prepare('SELECT kind, reason, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(runId),
        })
      } finally {
        db.close()
      }
    }
    const resultInput = (
      resultRef: string,
      closureOverrides: Partial<ClosureInput> = {},
      inputOverrides: Partial<OrdinaryResultInput> = {}
    ): OrdinaryResultInput => {
      const nextProgress = { checkpointRevision: 3, eventSequence: 0 }
      return {
        scope,
        commandId: `cmd_result_${resultRef}` as never,
        runId: runId as never,
        owner: roundOwner,
        expectedCheckpointRevision: 2,
        nextProgress,
        operationId: 'op_1' as never,
        attemptId: 'attempt_close',
        batchId: 'batch_1',
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'ok',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        now: 5_000,
        resultRef,
        authorizationClosure: {
          round: { roundId, revision: 2, deadline },
          acceptedRevision: 2,
          authorizedStepId: 'operation.execute',
          executionAuthorizationRevision: 2,
          outcome: 'determinate',
          resultRef,
          nextProgress,
          ...closureOverrides,
        },
        ...inputOverrides,
      }
    }
    try {
      const crossRunId = await admit(store, 'cmd_admit_cross')
      const crossOwner = { instanceId: 'inst_cross', epoch: 1 }
      const crossClaim = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_cross' as never,
        runId: crossRunId as never,
        expectedCheckpointRevision: 1,
        owner: crossOwner,
        now: 2_010,
      })
      if (!crossClaim.ok) throw new Error(crossClaim.failure.message)
      const crossPlan = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_cross' as never,
        runId: crossRunId as never,
        owner: crossOwner,
        expectedCheckpointRevision: 1,
        now: 2_011,
        batchId: 'batch_cross',
        assistantEntryId: 'entry_cross',
        assistantText: 'cross',
        capsetRef: 'lifecycle',
        plannedAt: 2_011,
        calls: [
          {
            toolCallId: 'call_cross',
            operationId: 'op_cross' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"8"}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-1',
            actualAction: 'read',
            actualTarget: 'orders/8',
            wait: null,
          },
        ],
        initialWait: null,
      })
      if (!crossPlan.ok) throw new Error(crossPlan.failure.message)
      const crossResult = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_result_cross' as never,
        runId: crossRunId as never,
        owner: crossOwner,
        expectedCheckpointRevision: 2,
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        operationId: 'op_cross' as never,
        attemptId: 'attempt_cross',
        batchId: 'batch_cross',
        batchAutoAllowed: true,
        resultDigest: 'f'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'cross ok',
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        now: 2_020,
        resultRef: 'audit_cross_run_other',
      })
      if (!crossResult.ok) throw new Error(crossResult.failure.message)
      const before = snapshot()
      const faulted = await withCommitFault('before', () => lifecycle.recordOrdinaryResult(resultInput('audit_close_fault')))
      expect(faulted.ok).toBe(false)
      expect(snapshot()).toBe(before)
      const mutations: Array<[string, OrdinaryResultInput]> = [
        ['roundId', resultInput('audit_mut_round', { round: { roundId: 'round_other', revision: 2, deadline } })],
        ['revision', resultInput('audit_mut_revision', { round: { roundId, revision: 1, deadline } })],
        ['deadline', resultInput('audit_mut_deadline', { round: { roundId, revision: 2, deadline: deadline + 1 } })],
        ['acceptedRevision', resultInput('audit_mut_accepted', { acceptedRevision: 1 })],
        ['authorizedStepId', resultInput('audit_mut_step', { authorizedStepId: 'model.request' })],
        ['executionAuthorizationRevision', resultInput('audit_mut_exec', { executionAuthorizationRevision: 1 })],
        ['expectedP', resultInput('audit_mut_expected', {}, { expectedCheckpointRevision: 3 })],
        ['resultRef', resultInput('audit_mut_ref', { resultRef: 'audit_other' })],
        ['nextP', resultInput('audit_mut_next', { nextProgress: { checkpointRevision: 4, eventSequence: 0 } })],
        ['missingNextP', resultInput('audit_mut_missing_next', {}, { nextProgress: undefined })],
        ['crossRunResultRef', resultInput('audit_mut_cross_ref', { resultRef: 'audit_cross_run_other' })],
        ['crossRunAuditId', resultInput('audit_cross_run_other')],
      ]
      for (const [name, input] of mutations) {
        const changed = await lifecycle.recordOrdinaryResult(input)
        expect(changed.ok, name).toBe(false)
        expect(snapshot(), name).toBe(before)
      }
      const closed = await lifecycle.recordOrdinaryResult(resultInput('audit_close_positive'))
      expect(closed.ok).toBe(true)
      if (!closed.ok) throw new Error(closed.failure.message)
      const after = JSON.parse(snapshot()) as {
        run: { status: string; checkpoint_revision: number }
        round: Record<string, unknown>
        calls: Array<{ ordinal: number; conclusion: string; result_ref: string }>
        audits: { count: number }
        lifecycleAudits: Array<{ kind: string; reason: string; round_revision: number }>
      }
      expect(after.run).toEqual({ status: 'running', checkpoint_revision: 3 })
      expect(after.round).toMatchObject({
        round_id: roundId,
        revision: 2,
        accepted_revision: 2,
        context_ref: null,
        context_valid_until: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'determinate-result',
        closed_at: 5_000,
        pending_step: 'operation.execute',
        checkpoint_revision: 2,
        deadline: 90_000,
      })
      expect(after.calls).toEqual([{ ordinal: 1, conclusion: 'succeeded', result_ref: 'audit_close_positive' }])
      expect(after.audits.count).toBe(2)
      expect(after.lifecycleAudits.filter((audit) => audit.kind === 'authorization.determinate')).toEqual([
        { kind: 'authorization.determinate', reason: 'determinate-result', round_revision: 2 },
      ])
      await store.close()
      const reopened = openLifecycleGovernedSqliteStore(path)
      try {
        const state = await reopened.lifecycle!.readLifecycleRunState({ scope, runId: runId as never })
        expect(state.ok).toBe(true)
        if (state.ok) {
          expect(state.value.openRound).toBeUndefined()
          expect(state.value.checkpointRevision).toBe(3)
          expect(state.value.calls[0]?.conclusion).toBe('succeeded')
          expect(state.value.calls[0]?.resultRef).toBe('audit_close_positive')
        }
        expect(snapshot()).toBe(JSON.stringify(after))
      } finally {
        reopened.close()
      }
    } finally {
      store.close()
    }
    const unknown = await prepareResumedOrdinary('closure-unknown')
    try {
      const unknownSnapshot = (): string => {
        const db = new DatabaseSync(unknown.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(unknown.runId),
            round: db
              .prepare('SELECT status, close_reason, revision, accepted_revision FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?')
              .get(unknown.runId),
            calls: db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(unknown.runId),
            determinateAudits: db
              .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'")
              .get(unknown.runId),
          })
        } finally {
          db.close()
        }
      }
      const unknownInput = (resultRef: string, outcome: ClosureInput['outcome'], conclusion: 'succeeded' | 'unknown'): OrdinaryResultInput => {
        const nextProgress = { checkpointRevision: 3, eventSequence: 0 }
        return {
          scope,
          commandId: `cmd_${resultRef}` as never,
          runId: unknown.runId as never,
          owner: unknown.owner,
          expectedCheckpointRevision: 2,
          nextProgress,
          operationId: 'op_1' as never,
          attemptId: 'attempt_unknown',
          batchId: 'batch_1',
          batchAutoAllowed: true,
          resultDigest: 'd'.repeat(64) as never,
          conclusion,
          resultText: 'unknown test',
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-1',
          now: 5_000,
          resultRef,
          authorizationClosure: {
            round: { roundId: unknown.roundId, revision: 2, deadline: unknown.deadline },
            acceptedRevision: 2,
            authorizedStepId: 'operation.execute',
            executionAuthorizationRevision: 2,
            outcome,
            resultRef,
            nextProgress,
          },
        }
      }
      const unknownResult = await unknown.lifecycle.recordOrdinaryResult({
        ...unknownInput('audit_unknown_result', 'determinate', 'unknown'),
      })
      expect(unknownResult.ok).toBe(false)
      const frozen = unknownSnapshot()
      const unknownOutcome = await unknown.lifecycle.recordOrdinaryResult({
        ...unknownInput('audit_unknown_outcome', 'unknown', 'succeeded'),
      })
      expect(unknownOutcome.ok).toBe(true)
      if (unknownOutcome.ok) expect(unknownOutcome.value.result.resultRef).toBe('audit_unknown_outcome')
      const observedUnknown = JSON.parse(unknownSnapshot()) as {
        run: { checkpoint_revision: number }
        round: { status: string; close_reason: string | null }
        calls: Array<{ conclusion: string; result_ref: string }>
        determinateAudits: { count: number }
      }
      expect(observedUnknown.run.checkpoint_revision).toBe(3)
      expect(observedUnknown.round).toEqual({ status: 'claimed', close_reason: null, revision: 2, accepted_revision: 2 })
      expect(observedUnknown.calls).toEqual([{ conclusion: 'succeeded', result_ref: 'audit_unknown_outcome' }])
      expect(observedUnknown.determinateAudits.count).toBe(0)
      expect(frozen).not.toBe(unknownSnapshot())
    } finally {
      unknown.store.close()
    }
  })

  it('closes authorized rounds at confirmed-write outcome and keeps run-ended closure on finalization', async () => {
    const prepared = await prepareApprovedWrite('closure-write')
    const lifecycle = prepared.store.lifecycle!
    try {
      const released = await lifecycle.releaseRun({
        scope,
        commandId: 'cmd_release_closure_write' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: 3,
        owner,
        now: 2_003,
      })
      if (!released.ok) throw new Error(released.failure.message)
      const blocked = await lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_block_closure_write' as never,
        runId: prepared.runId as never,
        expectedRound: null,
        expectedProgress: { checkpointRevision: 3, pendingStep: 'operation.execute' },
        blockedAt: 3_000,
        deadline: 90_000,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 3_000,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.blocked',
          roundId: 'placeholder',
          roundRevision: 1,
        },
      })
      if (!blocked.ok) throw new Error(blocked.failure.message)
      const roundId = blocked.value.id
      const resumed = await lifecycle.resumeAuthorization({
        scope,
        commandId: 'cmd_resume_closure_write' as never,
        runId: prepared.runId as never,
        round: { roundId, revision: 1, deadline: 90_000 },
        acceptedRevision: 2,
        grant: { proofRef: 'proof_close_write', validUntil: 85_000 },
        contextRef: 'ctx_close_write',
        contextValidUntil: 80_000,
        now: 4_000,
        audit: {
          action: 'authorization.resume',
          actorId: scope.subjectId,
          at: 4_000,
          source: 'system',
          reason: 'resumed',
          kind: 'authorization.resumed',
          roundId,
          roundRevision: 2,
        },
      })
      if (!resumed.ok) throw new Error(resumed.failure.message)
      const roundOwner = { instanceId: 'inst_closure_write', epoch: 2 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_closure_write' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: 3,
        owner: roundOwner,
        now: 4_500,
        authorizationGate: { roundId, revision: 2, deadline: 90_000 },
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...consumeInput(prepared, 'dispatch_closure_write', 'cmd_consume_closure_write', 5_000),
        owner: roundOwner,
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId),
            round: db
              .prepare(
                `SELECT round_id, revision, accepted_revision, context_ref, context_valid_until, claimed_epoch,
                        status, close_reason, closed_at, pending_step, checkpoint_revision, deadline
                 FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?`
              )
              .get(prepared.runId),
            calls: db.prepare('SELECT ordinal, conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(prepared.runId),
            operation: db
              .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE id = ?')
              .get(prepared.operationId),
            audits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get(),
            determinateAudits: db
              .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'")
              .get(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const outcomeInput = (
        resultRef: string,
        closureOverrides: Partial<NonNullable<Parameters<GovernedLifecycle['recordWriteOutcome']>[0]['authorizationClosure']>> = {},
        inputOverrides: Partial<Parameters<GovernedLifecycle['recordWriteOutcome']>[0]> = {}
      ): Parameters<GovernedLifecycle['recordWriteOutcome']>[0] => {
        const nextProgress = { checkpointRevision: 5, eventSequence: 0 }
        return {
          scope,
          commandId: `cmd_outcome_${resultRef}` as never,
          dispatchId: 'dispatch_closure_write' as never,
          outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 6_000 },
          expectedCheckpointRevision: 4,
          nextProgress,
          now: 6_000,
          resultRef,
          authorizationClosure: {
            round: { roundId, revision: 2, deadline: 90_000 },
            acceptedRevision: 2,
            authorizedStepId: 'operation.execute',
            executionAuthorizationRevision: 2,
            outcome: 'determinate',
            resultRef,
            nextProgress,
            ...closureOverrides,
          },
          ...inputOverrides,
        }
      }
      const before = snapshot()
      const mutations: Array<[string, Parameters<GovernedLifecycle['recordWriteOutcome']>[0]]> = [
        ['roundId', outcomeInput('audit_write_mut_round', { round: { roundId: 'round_other', revision: 2, deadline: 90_000 } })],
        ['acceptedRevision', outcomeInput('audit_write_mut_accepted', { acceptedRevision: 1 })],
        ['authorizedStepId', outcomeInput('audit_write_mut_step', { authorizedStepId: 'model.request' })],
        ['expectedP', outcomeInput('audit_write_mut_expected', {}, { expectedCheckpointRevision: 3 })],
        ['resultRef', outcomeInput('audit_write_mut_ref', { resultRef: 'audit_other' })],
        ['nextP', outcomeInput('audit_write_mut_next', { nextProgress: { checkpointRevision: 6, eventSequence: 0 } })],
      ]
      for (const [name, input] of mutations) {
        const changed = await lifecycle.recordWriteOutcome(input)
        expect(changed.ok, name).toBe(false)
        expect(snapshot(), name).toBe(before)
      }
      const closed = await lifecycle.recordWriteOutcome(outcomeInput('audit_close_write'))
      expect(closed.ok).toBe(true)
      if (!closed.ok) throw new Error(closed.failure.message)
      expect(closed.value.authorizationRound?.status).toBe('closed')
      expect(closed.value.authorizationRound?.closeReason).toBe('determinate-result')
      const after = JSON.parse(snapshot()) as {
        run: { status: string; checkpoint_revision: number }
        round: Record<string, unknown>
        calls: Array<{ ordinal: number; conclusion: string; result_ref: string }>
        operation: { status: string; outcome_kind: string; outcome_outbound: number; outcome_audit_id: string }
        audits: { count: number }
        determinateAudits: { count: number }
      }
      expect(after.run).toEqual({ status: 'running', checkpoint_revision: 5 })
      expect(after.round).toMatchObject({
        round_id: roundId,
        revision: 2,
        accepted_revision: 2,
        context_ref: null,
        context_valid_until: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'determinate-result',
        closed_at: 6_000,
        pending_step: 'operation.execute',
        checkpoint_revision: 3,
        deadline: 90_000,
      })
      expect(after.calls).toEqual([{ ordinal: 1, conclusion: 'succeeded', result_ref: 'audit_close_write' }])
      expect(after.operation).toEqual({
        status: 'succeeded',
        outcome_kind: 'succeeded',
        outcome_outbound: 1,
        outcome_audit_id: 'audit_close_write',
      })
      expect(after.audits.count).toBe(2)
      expect(after.determinateAudits.count).toBe(1)
      await prepared.store.close()
      const reopened = openLifecycleGovernedSqliteStore(prepared.path)
      try {
        expect(snapshot()).toBe(JSON.stringify(after))
      } finally {
        reopened.close()
      }
    } finally {
      prepared.store.close()
    }
    const open = await prepareResumedOrdinary('closure-open-unaccepted')
    try {
      const reblocked = await open.lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_reblock_unaccepted' as never,
        runId: open.runId as never,
        expectedRound: { roundId: open.roundId, revision: 2, deadline: open.deadline },
        expectedProgress: { checkpointRevision: 2, pendingStep: 'operation.execute' },
        blockedAt: 5_500,
        deadline: open.deadline,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 5_500,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.revoked',
          roundId: open.roundId,
          roundRevision: 3,
        },
      })
      if (!reblocked.ok) throw new Error(reblocked.failure.message)
      expect(reblocked.value.status).toBe('open')
      expect(reblocked.value.acceptedRevision).toBeUndefined()
      const openSnapshot = (): string => {
        const db = new DatabaseSync(open.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(open.runId),
            round: db.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(open.runId),
            calls: db.prepare('SELECT ordinal, conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(open.runId),
            determinateAudits: db
              .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'")
              .get(open.runId),
          })
        } finally {
          db.close()
        }
      }
      const beforeOpen = openSnapshot()
      const unaccepted = await open.lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_unaccepted_closure' as never,
        runId: open.runId as never,
        owner: open.owner,
        expectedCheckpointRevision: 2,
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        operationId: 'op_1' as never,
        attemptId: 'attempt_unaccepted',
        batchId: 'batch_1',
        batchAutoAllowed: true,
        resultDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        now: 5_600,
        resultRef: 'audit_unaccepted',
        authorizationClosure: {
          round: { roundId: open.roundId, revision: 3, deadline: open.deadline },
          acceptedRevision: 3,
          authorizedStepId: 'operation.execute',
          executionAuthorizationRevision: 3,
          outcome: 'determinate',
          resultRef: 'audit_unaccepted',
          nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        },
      })
      expect(unaccepted.ok).toBe(false)
      expect(openSnapshot()).toBe(beforeOpen)
      const finalized = await open.lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_finalize_run_ended' as never,
        runId: open.runId as never,
        expectedCheckpointRevision: 2,
        expectedOwner: open.owner,
        outcome: 'failed',
        failure: { code: 'INTERNAL', message: 'stopped', retryable: false },
        now: 6_000,
      })
      expect(finalized.ok).toBe(true)
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const ended = openSnapshot()
      const parsedEnded = JSON.parse(ended) as {
        run: { status: string }
        round: Record<string, unknown>
        determinateAudits: { count: number }
      }
      expect(parsedEnded.run.status).toBe('failed')
      expect(parsedEnded.round).toMatchObject({
        round_id: open.roundId,
        status: 'closed',
        close_reason: 'run-ended',
        revision: 3,
        accepted_revision: null,
        deadline: open.deadline,
      })
      expect(parsedEnded.determinateAudits.count).toBe(0)
      await open.store.close()
      const reopened = openLifecycleGovernedSqliteStore(open.path)
      try {
        expect(openSnapshot()).toBe(ended)
      } finally {
        reopened.close()
      }
    } finally {
      open.store.close()
    }
  })

  it('replays a committed turn closure with zero second close and rejects changed closure, command or owner receipts', async () => {
    const prepared = await prepareResumedOrdinary('commit-closure-replay')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = prepared.lifecycle
      const result = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_commit_closure_result' as never,
        runId: prepared.runId as never,
        owner: prepared.owner,
        expectedCheckpointRevision: 2,
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        operationId: 'op_1' as never,
        attemptId: 'attempt_commit_closure',
        batchId: 'batch_1',
        batchAutoAllowed: true,
        resultDigest: 'a'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'closure result',
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        now: 5_000,
        resultRef: 'audit_commit_closure_result',
      })
      if (!result.ok) throw new Error(result.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const call = state.calls[0]
      if (call === undefined) throw new Error('missing call')
      const nextProgress = { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence }
      const input = {
        scope,
        commandId: 'cmd_commit_closure_turn' as never,
        runId: prepared.runId as never,
        owner: prepared.owner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: 'batch_1' as never,
        assistant: {
          messageId: 'entry_1',
          toolCallIds: ['call_1'],
          contentDigest: createHash('sha256').update('reading').digest('hex') as never,
          createdAt: 5_010,
        },
        results: [
          {
            toolCallId: 'call_1',
            operationId: 'op_1' as never,
            resultRef: call.resultRef as never,
            conclusion: 'succeeded' as const,
            committedAt: 5_010,
          },
        ],
        completion: 'tool-turn' as const,
        nextProgress,
        authorizationClosure: {
          round: { roundId: prepared.roundId, revision: 2, deadline: prepared.deadline },
          acceptedRevision: 2,
          authorizedStepId: 'operation.execute',
          executionAuthorizationRevision: 2,
          outcome: 'determinate' as const,
          resultRef: call.resultRef as string,
          nextProgress,
        },
        now: 5_010,
      }
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            lifecycleRun: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(prepared.runId),
            round: db.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').all(prepared.runId),
            operations: db.prepare('SELECT * FROM runtime_operations ORDER BY id').all(),
            calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(prepared.runId),
            entries: db.prepare('SELECT * FROM runtime_session_entries ORDER BY seq').all(),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            audits: db.prepare('SELECT * FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const committed = await lifecycle.commitTurn(input)
      if (!committed.ok) throw new Error(committed.failure.message)
      const afterCommit = snapshot()
      const afterCommitFacts = JSON.parse(afterCommit) as {
        round: Array<Record<string, unknown>>
        audits: Array<{ kind: string; reason: string; round_revision: number }>
      }
      expect(afterCommitFacts.round).toEqual([
        expect.objectContaining({
          round_id: prepared.roundId,
          revision: 2,
          accepted_revision: 2,
          context_ref: null,
          context_valid_until: null,
          claimed_epoch: null,
          status: 'closed',
          close_reason: 'determinate-result',
          closed_at: 5_010,
          pending_step: 'operation.execute',
          checkpoint_revision: 2,
          deadline: prepared.deadline,
        }),
      ])
      expect(
        afterCommitFacts.audits
          .filter((audit) => audit.kind === 'authorization.determinate')
          .map(({ kind, reason, round_revision }) => ({ kind, reason, round_revision }))
      ).toEqual([{ kind: 'authorization.determinate', reason: 'determinate-result', round_revision: 2 }])
      prepared.store.close()
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const recovered = reopened.lifecycle!
      const replay = await recovered.commitTurn(input)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(committed.value.receipt.id)
      expect(replay.value.progress).toEqual(committed.value.progress)
      expect(snapshot()).toBe(afterCommit)
      const changedClosure = await recovered.commitTurn({
        ...input,
        authorizationClosure: { ...input.authorizationClosure, authorizedStepId: 'model.request' },
      })
      expect(changedClosure.ok).toBe(false)
      expect(snapshot()).toBe(afterCommit)
      const secondCommand = await recovered.commitTurn({ ...input, commandId: 'cmd_commit_closure_second' as never })
      expect(secondCommand.ok).toBe(false)
      expect(snapshot()).toBe(afterCommit)
      const newOwner = { instanceId: 'inst_3', epoch: 3 }
      const takeover = await recovered.claimRun({
        scope,
        commandId: 'cmd_commit_closure_takeover' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: committed.value.progress.checkpointRevision,
        owner: newOwner,
        expectedOwner: prepared.owner,
        previousOwnerInactive: true,
        now: 5_020,
      })
      if (!takeover.ok) throw new Error(takeover.failure.message)
      const afterTakeover = snapshot()
      const staleOwner = await recovered.commitTurn(input)
      expect(staleOwner.ok).toBe(false)
      expect(snapshot()).toBe(afterTakeover)
      const newOwnerReplay = await recovered.commitTurn({ ...input, owner: newOwner })
      expect(newOwnerReplay.ok).toBe(false)
      expect(snapshot()).toBe(afterTakeover)
      const finalFacts = JSON.parse(snapshot()) as {
        round: Array<Record<string, unknown>>
        audits: Array<{ kind: string }>
      }
      expect(finalFacts.round.some((row) => row.status === 'closed' && row.close_reason === 'determinate-result')).toBe(true)
      expect(finalFacts.audits.filter((audit) => audit.kind === 'authorization.determinate')).toHaveLength(1)
    } finally {
      if (reopened === undefined) prepared.store.close()
      else reopened.close()
    }
  })

  it('rejects reopening when an audit row has an unknown reason or wrong system actor, without modifying bytes', async () => {
    const path = tempDbPath('malformed')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    const runId = await admit(store)
    await store.lifecycle!.recordAuthorizationBlock({
      scope,
      commandId: 'cmd_block_1' as never,
      runId: runId as never,
      expectedRound: null,
      expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
      blockedAt: 10_000,
      deadline: 70_000,
      reason: 'authority-unavailable',
      audit: {
        action: 'authorization.block',
        actorId: scope.subjectId,
        at: 10_000,
        source: 'system',
        reason: 'authority-unavailable',
        kind: 'authorization.blocked',
        roundId: 'placeholder',
        roundRevision: 1,
      },
    })
    store.close()
    const noUpdateTrigger = LIFECYCLE_TRIGGER_DDL.find((sql) => sql.includes('CREATE TRIGGER runtime_lifecycle_run_audit_no_update'))!
    for (const mutation of ["UPDATE runtime_lifecycle_run_audit SET reason = 'bogus'", "UPDATE runtime_lifecycle_run_audit SET actor_ref = 'not-control'"]) {
      const before = new DatabaseSync(path)
      const original = before.prepare('SELECT audit_id, reason, actor_ref FROM runtime_lifecycle_run_audit ORDER BY audit_id').all()
      before.exec('DROP TRIGGER runtime_lifecycle_run_audit_no_update')
      before.exec(mutation)
      before.exec(noUpdateTrigger)
      before.close()
      expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
      const after = new DatabaseSync(path)
      const current = after.prepare('SELECT audit_id, reason, actor_ref FROM runtime_lifecycle_run_audit ORDER BY audit_id').all()
      expect(current.length).toBe(original.length)
      after.exec('DROP TRIGGER runtime_lifecycle_run_audit_no_update')
      after.exec("UPDATE runtime_lifecycle_run_audit SET reason = 'authority-unavailable', actor_ref = 'control'")
      after.exec(noUpdateTrigger)
      after.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(path)
    reopened.close()
  })

  it('consumes a write dispatch once and keeps verification attempts separate from the dispatch count', async () => {
    const prepared = await prepareApprovedWrite('consume')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_1', 'cmd_consume_1', 2_010))
      expect(consumed.ok).toBe(true)
      if (!consumed.ok) throw new Error(consumed.failure.message)
      expect(consumed.value.isWinner).toBe(true)
      expect(consumed.value.newlyConsumed).toBe(true)
      expect(consumed.value.dispatch.qualificationConsumed).toBe(true)
      expect(rawDispatchCount(prepared.path)).toBe(1)
      const duplicate = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_1', 'cmd_consume_2', 2_011))
      expect(duplicate.ok).toBe(true)
      if (duplicate.ok) {
        expect(duplicate.value.isWinner).toBe(false)
        expect(duplicate.value.newlyConsumed).toBe(false)
      }
      expect(rawDispatchCount(prepared.path)).toBe(1)
      const mismatched = await lifecycle.consumeWriteDispatch({
        ...consumeInput(prepared, 'dispatch_1', 'cmd_consume_3', 2_012),
        requestDigest: 'c'.repeat(64) as never,
      })
      expect(mismatched.ok).toBe(false)
      expect(rawDispatchCount(prepared.path)).toBe(1)
      const outcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_outcome_unknown' as never,
        dispatchId: 'dispatch_1' as never,
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
        expectedCheckpointRevision: 4,
        nextProgress: { checkpointRevision: 5, eventSequence: 0 },
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        now: 2_020,
      })
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) throw new Error(outcome.failure.message)
      expect(outcome.value.operation.conclusion).toBe('unknown')
      expect(outcome.value.progress.checkpointRevision).toBe(5)
      const attempt = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_attempt_1' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 0,
        maxAttempts: 2,
        permissionRef: 'perm_verify_1' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_030,
      })
      expect(attempt.ok).toBe(true)
      if (!attempt.ok) throw new Error(attempt.failure.message)
      expect(attempt.value.attempt.attemptNumber).toBe(1)
      const evidence = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_evidence_1' as never,
        attemptId: attempt.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'd'.repeat(64) as never,
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 6, eventSequence: 0 },
        now: 2_040,
      })
      expect(evidence.ok).toBe(true)
      if (!evidence.ok) throw new Error(evidence.failure.message)
      expect(evidence.value.operation.conclusion).toBe('succeeded')
      expect(evidence.value.evidenceRef).toBeTruthy()
      expect(rawDispatchCount(prepared.path)).toBe(1)
      const attempt2 = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_attempt_2' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 1,
        maxAttempts: 2,
        permissionRef: 'perm_verify_2' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_050,
      })
      expect(attempt2.ok).toBe(false)
      const exhausted = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_attempt_3' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 2,
        maxAttempts: 2,
        permissionRef: 'perm_verify_3' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_060,
      })
      expect(exhausted.ok).toBe(false)
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications').get() as { count: number }).count).toBe(1)
      expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }).count).toBe(1)
      db.close()
    } finally {
      prepared.store.close()
    }
  })

  it('keeps dispatch consumption cumulative at 0 / 1 / 1 across three crash points and reopen', async () => {
    const before = await prepareApprovedWrite('crash-before')
    try {
      const failed = await withCommitFault('before', () =>
        before.store.lifecycle!.consumeWriteDispatch(consumeInput(before, 'dispatch_before', 'cmd_before_1', 2_010))
      )
      expect(failed.ok).toBe(false)
      expect(rawDispatchCount(before.path)).toBe(0)
    } finally {
      before.store.close()
    }
    const reopenedBefore = openLifecycleGovernedSqliteStore(before.path)
    try {
      const retried = await reopenedBefore.lifecycle!.consumeWriteDispatch(consumeInput(before, 'dispatch_before', 'cmd_before_2', 2_011))
      expect(retried.ok).toBe(true)
      if (retried.ok) expect(retried.value.newlyConsumed).toBe(true)
      expect(rawDispatchCount(before.path)).toBe(1)
    } finally {
      reopenedBefore.close()
    }

    const after = await prepareApprovedWrite('crash-after')
    try {
      const failed = await withCommitFault('after', () =>
        after.store.lifecycle!.consumeWriteDispatch(consumeInput(after, 'dispatch_after', 'cmd_after_1', 2_010))
      )
      expect(failed.ok).toBe(false)
      expect(rawDispatchCount(after.path)).toBe(1)
    } finally {
      after.store.close()
    }
    const reopenedAfter = openLifecycleGovernedSqliteStore(after.path)
    try {
      const retry = await reopenedAfter.lifecycle!.consumeWriteDispatch(consumeInput(after, 'dispatch_after', 'cmd_after_2', 2_011))
      expect(retry.ok).toBe(true)
      if (retry.ok) {
        expect(retry.value.isWinner).toBe(false)
        expect(retry.value.newlyConsumed).toBe(false)
      }
      expect(rawDispatchCount(after.path)).toBe(1)
    } finally {
      reopenedAfter.close()
    }
  })

  it('keeps not-executed calls in original ordinal order with no outbound result audits', async () => {
    const path = tempDbPath('order')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const runId = await admit(store, 'cmd_admit_order')
      const lifecycle = store.lifecycle!
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_order' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2_000,
      })
      expect(claimed.ok).toBe(true)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_order' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_order',
        assistantEntryId: 'entry_order',
        assistantText: 'three calls',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: ['op_order_1', 'op_order_2', 'op_order_3'].map((operationId, index) => ({
          toolCallId: `call_order_${index + 1}`,
          operationId: operationId as never,
          toolName: 'orders.read',
          toolKind: 'business.query',
          riskLevel: 'R1',
          inputRevision: 1,
          evidenceRule: { kind: 'operation-result' },
          argsSummary: '{}',
          argsDigest: 'b'.repeat(64),
          executionArgs: '{"id":"1"}',
          capabilityRef: 'cap.read',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-1',
          actualAction: 'read',
          actualTarget: 'orders/1',
        })),
        initialWait: null,
      })
      expect(planned.ok).toBe(true)
      const cancelled = await lifecycle.recordCancellation({
        scope,
        commandId: 'cmd_cancel_order' as never,
        runId: runId as never,
        expectedCheckpointRevision: 2,
        expectedOwner: owner,
        reason: 'user-cancelled',
        now: 2_010,
        audit: {
          action: 'run.cancel',
          actorId: scope.subjectId,
          at: 2_010,
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.cancelled',
        },
      })
      expect(cancelled.ok).toBe(true)
      if (!cancelled.ok) throw new Error(cancelled.failure.message)
      const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      expect(state.ok).toBe(true)
      if (!state.ok) throw new Error(state.failure.message)
      expect(state.value.calls.map((call) => [call.toolCallId, call.conclusion])).toEqual([
        ['call_order_1', 'not-executed'],
        ['call_order_2', 'not-executed'],
        ['call_order_3', 'not-executed'],
      ])
      const db = new DatabaseSync(path, { readOnly: true })
      expect(db.prepare('SELECT status, outcome_kind, outcome_outbound FROM runtime_operations WHERE run_id = ? ORDER BY id').all(runId)).toEqual([
        { status: 'cancelled', outcome_kind: 'cancelled', outcome_outbound: 0 },
        { status: 'cancelled', outcome_kind: 'cancelled', outcome_outbound: 0 },
        { status: 'cancelled', outcome_kind: 'cancelled', outcome_outbound: 0 },
      ])
      const audits = db.prepare('SELECT code, outbound FROM runtime_audit_log WHERE run_id = ? AND operation_id IS NOT NULL ORDER BY id').all(runId) as Array<{
        code: string
        outbound: number
      }>
      expect(audits.length).toBe(3)
      expect(audits.every((audit) => audit.code === 'OPERATION_NOT_EXECUTED' && audit.outbound === 0)).toBe(true)
      db.close()
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_final_order' as never,
        runId: runId as never,
        expectedCheckpointRevision: cancelled.value.progress.checkpointRevision,
        expectedOwner: owner,
        outcome: 'cancelled',
        now: 2_020,
      })
      expect(finalized.ok).toBe(true)
    } finally {
      store.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(path)
    try {
      const db = new DatabaseSync(path, { readOnly: true })
      expect(db.prepare('SELECT outcome FROM runtime_lifecycle_terminals').all()).toEqual([{ outcome: 'cancelled' }])
      db.close()
    } finally {
      reopened.close()
    }
    const orphan = new DatabaseSync(path)
    try {
      const columns = (orphan.prepare('PRAGMA table_info(runtime_runs)').all() as Array<{ name: string }>)
        .map((column) => column.name)
        .filter((name) => name !== 'id')
      const selects = columns
        .map((name) => {
          if (name === 'status') return "'completed'"
          if (name === 'answer') return "'orphan answer'"
          return `"${name}"`
        })
        .join(', ')
      orphan.exec(
        `INSERT INTO runtime_runs (id, ${columns.map((name) => `"${name}"`).join(', ')})
         SELECT 'run_unadmitted_ordinary', ${selects} FROM runtime_runs LIMIT 1`
      )
    } finally {
      orphan.close()
    }
    const withOrphan = openLifecycleGovernedSqliteStore(path)
    withOrphan.close()
    const tamper = new DatabaseSync(path)
    try {
      const triggers = tamper
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'runtime_lifecycle_terminals' AND sql IS NOT NULL")
        .all() as Array<{ name: string; sql: string }>
      for (const trigger of triggers) tamper.exec(`DROP TRIGGER "${trigger.name}"`)
      tamper.exec('DELETE FROM runtime_lifecycle_terminals')
      for (const trigger of triggers) tamper.exec(trigger.sql)
    } finally {
      tamper.close()
    }
    const tamperedBytes = readFileSync(path)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow(/terminal run has no lifecycle terminal fact/)
    expect(readFileSync(path).equals(tamperedBytes)).toBe(true)
    const lockProbe = new DatabaseSync(path)
    try {
      lockProbe.exec('BEGIN IMMEDIATE')
      lockProbe.exec('ROLLBACK')
    } finally {
      lockProbe.close()
    }
  })

  it('keeps v1/v2 private entrypoints mutually exclusive and rolls back both enable fault points', () => {
    const v1Path = tempDbPath('entry-v1')
    {
      const base = openSqliteStore(v1Path)
      base.close()
    }
    expect(() => openLifecycleGovernedSqliteStore(v1Path)).toThrow()
    enableGovernance(v1Path)
    expect(() => enableLifecycleGovernance(v1Path)).toThrow()
    expect(() => openLifecycleGovernedSqliteStore(v1Path)).toThrow()
    expect(() => openSqliteStore(v1Path)).toThrow()
    const v1 = openGovernedSqliteStore(v1Path)
    v1.close()

    const v2Path = tempDbPath('entry-v2')
    {
      const base = openSqliteStore(v2Path)
      base.close()
    }
    enableLifecycleGovernance(v2Path)
    expect(() => enableGovernance(v2Path)).toThrow()
    expect(() => enableLifecycleGovernance(v2Path)).toThrow()
    expect(() => openGovernedSqliteStore(v2Path)).toThrow()
    expect(() => openSqliteStore(v2Path)).toThrow()
    const v2 = openLifecycleGovernedSqliteStore(v2Path)
    v2.close()

    const statements = lifecycleSchemaStatements()
    const lastTrigger = statements[statements.length - 1]!
    for (const mode of ['trigger-after', 'commit-before'] as const) {
      const path = tempDbPath(`fault-${mode}`)
      {
        const base = openSqliteStore(path)
        base.close()
      }
      const original = DatabaseSync.prototype.exec
      let fired = false
      DatabaseSync.prototype.exec = function patchedExec(this: DatabaseSync, sql: string): void {
        if (!fired && mode === 'trigger-after' && sql === lastTrigger) {
          fired = true
          original.call(this, sql)
          throw new Error('injected lifecycle trigger fault')
        }
        if (!fired && mode === 'commit-before' && sql === 'COMMIT') {
          fired = true
          throw new Error('injected lifecycle commit fault')
        }
        original.call(this, sql)
      }
      try {
        expect(() => enableLifecycleGovernance(path)).toThrow()
      } finally {
        DatabaseSync.prototype.exec = original
      }
      expect(fired).toBe(true)
      {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
          expect(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name LIKE 'runtime_lifecycle_%'").get()).toEqual({ count: 0 })
          expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {
          db.close()
        }
      }
      const reopened = openSqliteStore(path)
      reopened.close()
      enableLifecycleGovernance(path)
      const lifecycle = openLifecycleGovernedSqliteStore(path)
      lifecycle.close()
    }
  })

  it('orders recovery FIFO, enforces owner CAS and deadline boundary, rejects closed deadline reauthorization, and rolls back failed plans', async () => {
    const path = tempDbPath('fifo-owner')
    seedLifecycle(path)
    let store = openLifecycleGovernedSqliteStore(path)
    try {
      const runIds = [await admit(store, 'cmd_admit_fifo_1'), await admit(store, 'cmd_admit_fifo_2'), await admit(store, 'cmd_admit_fifo_3')]
      const firstPage = await store.lifecycle!.readRecoveryPage({ scope, limit: 10 })
      expect(firstPage.ok).toBe(true)
      if (!firstPage.ok) throw new Error(firstPage.failure.message)
      expect(firstPage.value.runs.map((run) => run.runId)).toEqual(runIds)
      store.close()
      store = openLifecycleGovernedSqliteStore(path)
      const secondPage = await store.lifecycle!.readRecoveryPage({ scope, limit: 10 })
      expect(secondPage.ok).toBe(true)
      if (!secondPage.ok) throw new Error(secondPage.failure.message)
      expect(secondPage.value.runs.map((run) => run.runId)).toEqual(runIds)

      const lifecycle = store.lifecycle!
      const first = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_fifo_1' as never,
        runId: runIds[0] as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_a', epoch: 1 },
        now: 2_000,
      })
      expect(first.ok).toBe(true)
      if (!first.ok) throw new Error(first.failure.message)
      expect(first.value.run.owner).toEqual({ instanceId: 'inst_a', epoch: 1 })
      const contested = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_fifo_2' as never,
        runId: runIds[0] as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_b', epoch: 2 },
        now: 2_001,
      })
      expect(contested.ok).toBe(false)
      const takeover = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_fifo_3' as never,
        runId: runIds[0] as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_b', epoch: 2 },
        expectedOwner: { instanceId: 'inst_a', epoch: 1 },
        previousOwnerInactive: true,
        now: 2_002,
      })
      expect(takeover.ok).toBe(true)
      if (!takeover.ok) throw new Error(takeover.failure.message)
      expect(takeover.value.run.owner).toEqual({ instanceId: 'inst_b', epoch: 2 })
      const staleRelease = await lifecycle.releaseRun({
        scope,
        commandId: 'cmd_release_stale' as never,
        runId: runIds[0] as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_a', epoch: 1 },
        now: 2_003,
      })
      expect(staleRelease.ok).toBe(false)
      const release = await lifecycle.releaseRun({
        scope,
        commandId: 'cmd_release_ok' as never,
        runId: runIds[0] as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_b', epoch: 2 },
        now: 2_004,
      })
      expect(release.ok).toBe(true)
      const thirdClaim = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_fifo_4' as never,
        runId: runIds[0] as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_c', epoch: 3 },
        now: 2_005,
      })
      expect(thirdClaim.ok).toBe(true)
      if (thirdClaim.ok) expect(thirdClaim.value.run.owner).toEqual({ instanceId: 'inst_c', epoch: 3 })

      for (const [index, roundCase] of [
        { runId: runIds[1], deadline: 20_000, attemptNow: 19_999 as number | null },
        { runId: runIds[2], deadline: 30_000, attemptNow: 30_000 as number | null },
      ].entries()) {
        const blocked = await lifecycle.recordAuthorizationBlock({
          scope,
          commandId: `cmd_block_${index}` as never,
          runId: roundCase.runId as never,
          expectedRound: null,
          expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
          blockedAt: 10_000,
          deadline: roundCase.deadline,
          reason: 'authority-unavailable',
          audit: {
            action: 'authorization.block',
            actorId: scope.subjectId,
            at: 10_000,
            source: 'system',
            reason: 'authority-unavailable',
            kind: 'authorization.blocked',
            roundId: 'placeholder',
            roundRevision: 1,
          },
        })
        expect(blocked.ok).toBe(true)
        if (!blocked.ok) throw new Error(blocked.failure.message)
        const resumed = await lifecycle.resumeAuthorization({
          scope,
          commandId: `cmd_resume_${index}` as never,
          runId: roundCase.runId as never,
          round: { roundId: blocked.value.id, revision: 1, deadline: roundCase.deadline },
          acceptedRevision: 2,
          grant: { proofRef: 'proof_round', validUntil: roundCase.deadline + 5_000 },
          contextRef: `ctx_round_${index}`,
          contextValidUntil: roundCase.deadline + 5_000,
          now: 15_000,
          audit: {
            action: 'authorization.resume',
            actorId: scope.subjectId,
            at: 15_000,
            source: 'system',
            reason: 'resumed',
            kind: 'authorization.resumed',
            roundId: blocked.value.id,
            roundRevision: 2,
          },
        })
        expect(resumed.ok).toBe(true)
        const claimed = await lifecycle.claimRun({
          scope,
          commandId: `cmd_claim_round_${index}` as never,
          runId: roundCase.runId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: `inst_round_${index}`, epoch: 1 },
          authorizationGate: { roundId: blocked.value.id, revision: 2, deadline: roundCase.deadline },
          now: roundCase.attemptNow as number,
        })
        if (roundCase.attemptNow === roundCase.deadline) {
          expect(claimed.ok).toBe(false)
          const resolved = await lifecycle.resolveAuthorizationDeadline({
            scope,
            commandId: `cmd_deadline_${index}` as never,
            runId: roundCase.runId as never,
            round: { roundId: blocked.value.id, revision: 2, deadline: roundCase.deadline },
            now: roundCase.deadline,
            audit: {
              action: 'authorization.deadline',
              actorId: scope.subjectId,
              at: roundCase.deadline,
              source: 'system',
              reason: 'expired',
              kind: 'authorization.deadline-expired',
              roundId: blocked.value.id,
              roundRevision: 2,
            },
          })
          expect(resolved.ok).toBe(true)
          const reblock = await lifecycle.recordAuthorizationBlock({
            scope,
            commandId: 'cmd_reblock_expired' as never,
            runId: roundCase.runId as never,
            expectedRound: null,
            expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
            blockedAt: roundCase.deadline + 1,
            deadline: roundCase.deadline + 10_000,
            reason: 'authority-unavailable',
            audit: {
              action: 'authorization.block',
              actorId: scope.subjectId,
              at: roundCase.deadline + 1,
              source: 'system',
              reason: 'authority-unavailable',
              kind: 'authorization.blocked',
              roundId: 'placeholder',
              roundRevision: 1,
            },
          })
          expect(reblock.ok).toBe(false)
        } else {
          expect(claimed.ok).toBe(true)
        }
      }

      const rollbackRun = await admit(store, 'cmd_admit_rollback')
      const rollbackClaim = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_rollback' as never,
        runId: rollbackRun as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_r', epoch: 1 },
        now: 3_000,
      })
      expect(rollbackClaim.ok).toBe(true)
      const failedPlan = await withCommitFault('before', () =>
        lifecycle.recordBatchPlan({
          scope,
          commandId: 'cmd_plan_rollback' as never,
          runId: rollbackRun as never,
          owner: { instanceId: 'inst_r', epoch: 1 },
          expectedCheckpointRevision: 1,
          now: 3_001,
          batchId: 'batch_rollback',
          assistantEntryId: 'entry_rollback',
          assistantText: 'will rollback',
          capsetRef: 'lifecycle',
          plannedAt: 3_001,
          calls: [
            {
              toolCallId: 'call_rollback',
              operationId: 'op_rollback' as never,
              toolName: 'orders.read',
              toolKind: 'business.query',
              riskLevel: 'R1',
              inputRevision: 1,
              evidenceRule: { kind: 'operation-result' },
              argsSummary: '{}',
              argsDigest: 'b'.repeat(64),
              executionArgs: '{}',
              capabilityRef: 'cap.read',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-1',
            },
          ],
          initialWait: null,
        })
      )
      expect(failedPlan.ok).toBe(false)
      {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_batches WHERE run_id = ?').get(rollbackRun) as { count: number }).count).toBe(0)
          expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ?').get(rollbackRun) as { count: number }).count).toBe(0)
          expect(
            (
              db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(rollbackRun) as {
                count: number
              }
            ).count
          ).toBe(0)
        } finally {
          db.close()
        }
      }
      const state = await lifecycle.readLifecycleRunState({ scope, runId: rollbackRun as never })
      expect(state.ok).toBe(true)
      if (state.ok) expect(state.value.checkpointRevision).toBe(1)
    } finally {
      if (store !== undefined) store.close()
    }
  })

  it('rejects missing, cross-operation and cross-run result audit references without modifying bytes', async () => {
    const basePath = tempDbPath('audit-ref')
    seedLifecycle(basePath)
    const store = openLifecycleGovernedSqliteStore(basePath)
    try {
      const lifecycle = store.lifecycle!
      for (const index of [1, 2]) {
        const runId = await admit(store, `cmd_admit_ref_${index}`)
        await lifecycle.claimRun({
          scope,
          commandId: `cmd_claim_ref_${index}` as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: `inst_ref_${index}`, epoch: 1 },
          now: 2_000,
        })
        const callIndexes = index === 1 ? [1, 2] : [1]
        const planned = await lifecycle.recordBatchPlan({
          scope,
          commandId: `cmd_plan_ref_${index}` as never,
          runId: runId as never,
          owner: { instanceId: `inst_ref_${index}`, epoch: 1 },
          expectedCheckpointRevision: 1,
          now: 2_001,
          batchId: `batch_ref_${index}`,
          assistantEntryId: `entry_ref_${index}`,
          assistantText: 'audit ref',
          capsetRef: 'lifecycle',
          plannedAt: 2_001,
          calls: callIndexes.map((callIndex) => ({
            toolCallId: `call_ref_${index}_${callIndex}`,
            operationId: `op_ref_${index}_${callIndex}` as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-1',
          })),
          initialWait: null,
        })
        expect(planned.ok).toBe(true)
        for (const callIndex of callIndexes) {
          const callPosition = callIndexes.indexOf(callIndex)
          const callOwner = { instanceId: `inst_ref_${index}`, epoch: 1 }
          const result = await lifecycle.recordOrdinaryResult({
            scope,
            commandId: `cmd_result_ref_${index}_${callIndex}` as never,
            runId: runId as never,
            owner: callOwner,
            expectedCheckpointRevision: 2 + callPosition,
            nextProgress: { checkpointRevision: 3 + callPosition, eventSequence: 0 },
            operationId: `op_ref_${index}_${callIndex}` as never,
            attemptId: `attempt_ref_${index}_${callIndex}`,
            batchId: `batch_ref_${index}`,
            batchAutoAllowed: true,
            resultDigest: 'c'.repeat(64) as never,
            conclusion: 'succeeded',
            resultText: 'ok',
            inputRevision: 1,
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-1',
            now: 2_002 + callIndex,
          })
          expect(result.ok).toBe(true)
        }
      }
    } finally {
      store.close()
    }
    const canonical = new DatabaseSync(basePath, { readOnly: true })
    const auditRows = canonical
      .prepare('SELECT a.id, a.run_id, c.operation_id FROM runtime_lifecycle_calls c JOIN runtime_audit_log a ON a.id = c.result_ref ORDER BY c.operation_id')
      .all() as Array<{ id: string; run_id: string; operation_id: string }>
    expect(auditRows).toHaveLength(3)
    expect(canonical.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    canonical.close()
    const firstAudit = auditRows.find((row) => row.operation_id === 'op_ref_1_1')!
    const sameRunOther = auditRows.find((row) => row.operation_id === 'op_ref_1_2')!
    const otherRun = auditRows.find((row) => row.operation_id === 'op_ref_2_1')!
    const variants = [
      {
        name: 'missing',
        mutate: (db: DatabaseSync) => {
          const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_runtime_audit_log_no_delete'").get() as {
            sql: string
          }
          db.exec('DROP TRIGGER trg_runtime_audit_log_no_delete')
          db.prepare('DELETE FROM runtime_audit_log WHERE id = ?').run(firstAudit!.id)
          db.exec(trigger.sql)
        },
      },
      {
        name: 'cross-operation',
        mutate: (db: DatabaseSync) => {
          const callsFixed = LIFECYCLE_TRIGGER_DDL.find((sql) => sql.includes('CREATE TRIGGER runtime_lifecycle_calls_fixed'))!
          db.exec('DROP TRIGGER runtime_lifecycle_calls_fixed')
          db.prepare('UPDATE runtime_lifecycle_calls SET result_ref = ? WHERE operation_id = ?').run(sameRunOther.id, firstAudit.operation_id)
          db.exec(callsFixed)
        },
      },
      {
        name: 'cross-run',
        mutate: (db: DatabaseSync) => {
          const callsFixed = LIFECYCLE_TRIGGER_DDL.find((sql) => sql.includes('CREATE TRIGGER runtime_lifecycle_calls_fixed'))!
          db.exec('DROP TRIGGER runtime_lifecycle_calls_fixed')
          db.prepare('UPDATE runtime_lifecycle_calls SET result_ref = ? WHERE operation_id = ?').run(otherRun.id, firstAudit.operation_id)
          db.exec(callsFixed)
        },
      },
    ]
    for (const variant of variants) {
      const path = tempDbPath(`audit-ref-${variant.name}`)
      copyFileSync(basePath, path)
      {
        const db = new DatabaseSync(path)
        try {
          variant.mutate(db)
        } finally {
          db.close()
        }
      }
      const before = readFileSync(path)
      expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
      expect(readFileSync(path).equals(before)).toBe(true)
    }
    const reopened = openLifecycleGovernedSqliteStore(basePath)
    reopened.close()
  })

  it('rolls back input-wait follow-up plans, rejects stale input, and never extends approval deadlines', async () => {
    const path = tempDbPath('wait-input')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const runId = await admit(store, 'cmd_admit_input')
      await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_input' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2_000,
      })
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_input' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_input',
        assistantEntryId: 'entry_input',
        assistantText: 'need input',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_input',
            operationId: 'op_input' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-1',
            wait: {
              waitId: 'wait_input' as never,
              operationId: 'op_input' as never,
              kind: 'input',
              inputRevision: 1,
              deadline: 30_000,
              form: { missing: ['name'], fields: [] },
            },
          },
        ],
        initialWait: null,
      })
      expect(planned.ok).toBe(true)
      const stale = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_stale' as never,
        runId: runId as never,
        waitId: 'wait_input' as never,
        expectedInputRevision: 2,
        decision: { kind: 'submit', submissionId: 'sub_stale', values: { name: 'x' }, submittedBy: scope.subjectId },
        submitPreparation: submitPreparation('b'.repeat(64), '{"_action":"orders.read","_target":"orders.read","name":"x"}', 2_010),
        now: 2_010,
      })
      expect(stale.ok).toBe(false)
      const invalidNext = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_bad_next' as never,
        runId: runId as never,
        waitId: 'wait_input' as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_bad', values: { name: 'x' }, submittedBy: scope.subjectId },
        nextWait: { waitId: 'wait_next' as never, operationId: 'op_other' as never, kind: 'input', inputRevision: 2, deadline: 40_000 },
        submitPreparation: submitPreparation('b'.repeat(64), '{"_action":"orders.read","_target":"orders.read","name":"x"}', 2_011),
        now: 2_011,
      })
      expect(invalidNext.ok).toBe(false)
      const afterBad = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      expect(afterBad.ok).toBe(true)
      if (afterBad.ok) {
        expect(afterBad.value.openWaits).toHaveLength(1)
        expect(afterBad.value.checkpointRevision).toBe(2)
      }
      const submitted = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_submit' as never,
        runId: runId as never,
        waitId: 'wait_input' as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_ok', values: { name: 'x' }, submittedBy: scope.subjectId },
        submitPreparation: submitPreparation('b'.repeat(64), '{"_action":"orders.read","_target":"orders.read","name":"x"}', 2_012),
        now: 2_012,
      })
      expect(submitted.ok).toBe(true)
      if (!submitted.ok) throw new Error(submitted.failure.message)
      expect(submitted.value.operationStatus).toBe('ready')
      const replayed = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_submit' as never,
        runId: runId as never,
        waitId: 'wait_input' as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_ok', values: { name: 'x' }, submittedBy: scope.subjectId },
        now: 2_013,
      })
      expect(replayed.ok).toBe(true)
      if (replayed.ok) {
        expect(replayed.value.replayed).toBe(true)
        expect(replayed.value.wakeScheduler).toBe(false)
      }

      const approvalCheck = await prepareApprovedWrite('approval-deadline')
      try {
        const db = new DatabaseSync(approvalCheck.path, { readOnly: true })
        try {
          const wait = db.prepare('SELECT expires_at FROM runtime_waits WHERE id = ?').get(approvalCheck.waitId) as { expires_at: string }
          const approval = db.prepare('SELECT deadline FROM runtime_lifecycle_approvals WHERE wait_id = ?').get(approvalCheck.waitId) as { deadline: number }
          expect(approval.deadline).toBe(Date.parse(wait.expires_at))
        } finally {
          db.close()
        }
      } finally {
        approvalCheck.store.close()
      }
    } finally {
      store.close()
    }
  })

  it('reads back the original attempt fact and event across interleaved operations of one run with zero writes', async () => {
    const prepared = await prepareApprovedWrite('replay-two-op', true)
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_two_op_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_two_op_unknown' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const claim = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_two_op_claim' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 0,
        maxAttempts: 2,
        permissionRef: 'perm_two_op' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_040,
      })
      if (!claim.ok) throw new Error(claim.failure.message)
      const recorded = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_two_op_evidence' as never,
        attemptId: claim.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 2_050,
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
      expect(recorded.value.operation.conclusion).toBe('succeeded')
      const afterVerification = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterVerification.ok) throw new Error(afterVerification.failure.message)
      expect(afterVerification.value.calls[0]?.conclusion).toBe('succeeded')
      const tail = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_two_op_tail' as never,
        runId: prepared.runId as never,
        owner,
        expectedCheckpointRevision: afterVerification.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterVerification.value.checkpointRevision + 1, eventSequence: 0 },
        operationId: 'op_tail_1' as never,
        attemptId: 'attempt_two_op_tail' as never,
        batchId: 'batch_write_1' as never,
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'tail ok',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-tail',
        now: 2_060,
      })
      if (!tail.ok) throw new Error(tail.failure.message)
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            operations: db.prepare('SELECT * FROM runtime_operations ORDER BY id').all(),
            run: db.prepare('SELECT status, answer, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId),
            terminal: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
            calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(prepared.runId),
            verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications ORDER BY attempt_number').all(),
            audits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get(),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const before = snapshot()
      const beforeDb = new DatabaseSync(prepared.path, { readOnly: true })
      let writeEventSeq = 0
      let latestRunEventSeq = 0
      try {
        const writeEvent = beforeDb
          .prepare(
            `SELECT seq FROM runtime_events WHERE run_id = ? AND type = 'operation.updated'
             AND json_extract(payload, '$.operation.id') = ? ORDER BY seq DESC LIMIT 1`
          )
          .get(prepared.runId, prepared.operationId) as { seq: number }
        writeEventSeq = writeEvent.seq
        const latestEvent = beforeDb.prepare('SELECT MAX(seq) AS seq FROM runtime_events WHERE run_id = ?').get(prepared.runId) as { seq: number }
        latestRunEventSeq = latestEvent.seq
      } finally {
        beforeDb.close()
      }
      expect(writeEventSeq).toBeLessThan(latestRunEventSeq)
      expect(recorded.value.event.sequence).toBe(writeEventSeq)
      const replay = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_two_op_evidence' as never,
        attemptId: claim.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 2_070,
      })
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.operation.operationId).toBe(prepared.operationId)
      expect(replay.value.operation.conclusion).toBe('succeeded')
      expect(replay.value.evidenceRef).toBe(recorded.value.evidenceRef)
      expect(replay.value.event.sequence).toBe(writeEventSeq)
      expect(replay.value.event.sequence).not.toBe(latestRunEventSeq)
      expect(snapshot()).toBe(before)
    } finally {
      prepared.store.close()
    }
  })

  it('commitTurn first binding rejects every mutated field with zero writes and commits ordered pairing atomically', async () => {
    const prepared = await prepareApprovedWrite('commit-13a-binding', true)
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_13a_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const writeOutcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_13a_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!writeOutcome.ok) throw new Error(writeOutcome.failure.message)
      const afterWrite = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterWrite.ok) throw new Error(afterWrite.failure.message)
      const tail = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_13a_tail' as never,
        runId: prepared.runId as never,
        owner,
        expectedCheckpointRevision: afterWrite.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterWrite.value.checkpointRevision + 1, eventSequence: 0 },
        operationId: 'op_tail_1' as never,
        attemptId: 'attempt_13a_tail' as never,
        batchId: 'batch_write_1' as never,
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'tail ok',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-tail',
        now: 2_040,
      })
      if (!tail.ok) throw new Error(tail.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const results = state.calls.map((call) => ({
        toolCallId: call.toolCallId,
        operationId: call.operationId,
        resultRef: call.resultRef as never,
        conclusion: (call.conclusion ?? 'not-executed') as never,
        committedAt: 2_060,
      }))
      const base = {
        scope,
        commandId: 'cmd_13a_ok' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: 'batch_write_1' as never,
        assistant: {
          messageId: 'entry_write_1',
          toolCallIds: ['call_write_1', 'call_tail_1'],
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_060,
        },
        results,
        completion: 'tool-turn' as const,
        nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence },
        now: 2_060,
      }
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, answer, checkpoint_revision, last_event_seq FROM runtime_runs WHERE id = ?').get(prepared.runId),
            operations: db.prepare('SELECT * FROM runtime_operations ORDER BY id').all(),
            calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(prepared.runId),
            batches: db.prepare('SELECT * FROM runtime_lifecycle_batches WHERE run_id = ?').all(prepared.runId),
            entries: db.prepare('SELECT * FROM runtime_session_entries ORDER BY seq').all(),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const initial = snapshot()
      const withResult = (index: number, patch: Record<string, unknown>) => ({
        ...base,
        results: base.results.map((result, current) => (current === index ? { ...result, ...patch } : result)),
      })
      const mutations: Array<[string, Record<string, unknown>]> = [
        ['scope', { ...base, scope: { subjectId: 'subject_b', domainId: 'domain_a' } }],
        ['batch', { ...base, batchId: 'batch_other' }],
        ['owner-instance', { ...base, owner: { instanceId: 'inst_other', epoch: 1 } }],
        ['owner-epoch', { ...base, owner: { instanceId: 'inst_1', epoch: 2 } }],
        ['expected-checkpoint', { ...base, expectedCheckpointRevision: state.checkpointRevision + 1 }],
        [
          'expected-progress-checkpoint',
          { ...base, expectedProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence } },
        ],
        ['expected-progress-event', { ...base, expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence - 1 } }],
        [
          'expected-progress-extra',
          { ...base, expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence, waitSequence: 1 } },
        ],
        ['assistant-id', { ...base, assistant: { ...base.assistant, messageId: 'entry_other' } }],
        ['assistant-digest', { ...base, assistant: { ...base.assistant, contentDigest: '0'.repeat(64) } }],
        ['assistant-order', { ...base, assistant: { ...base.assistant, toolCallIds: ['call_tail_1', 'call_write_1'] } }],
        ['assistant-short', { ...base, assistant: { ...base.assistant, toolCallIds: ['call_write_1'] } }],
        ['assistant-long', { ...base, assistant: { ...base.assistant, toolCallIds: ['call_write_1', 'call_tail_1', 'call_extra'] } }],
        ['results-short', { ...base, results: base.results.slice(0, 1) }],
        ['results-long', { ...base, results: [...base.results, { ...base.results[1], toolCallId: 'call_extra' }] }],
        ['results-order', { ...base, results: [base.results[1], base.results[0]] }],
        ['results-toolcall', withResult(0, { toolCallId: 'call_other' })],
        ['results-operation', withResult(0, { operationId: 'op_other' })],
        ['results-conclusion', withResult(0, { conclusion: 'failed' })],
        ['results-ref', withResult(0, { resultRef: 'audit_other' })],
        ['next-checkpoint', { ...base, nextProgress: { checkpointRevision: state.checkpointRevision + 2, eventSequence: state.eventSequence } }],
        ['next-event-stale', { ...base, nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence - 1 } }],
        ['next-event-future', { ...base, nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence + 100 } }],
        [
          'next-extra-wait',
          { ...base, nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence, waitSequence: 1 } },
        ],
        [
          'next-extra-operation',
          { ...base, nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence, operationSequence: 1 } },
        ],
        ['completion-waiting-no-plan', { ...base, completion: 'waiting' }],
        [
          'waiting-plan-with-tool-turn',
          {
            ...base,
            waitingPlan: { waitId: 'wait_write_1', operationIds: [prepared.operationId], orderedToolCallIds: ['call_write_1'] },
          },
        ],
        [
          'waiting-plan-bogus-wait',
          {
            ...base,
            completion: 'waiting',
            waitingPlan: { waitId: 'wait_missing', operationIds: [prepared.operationId], orderedToolCallIds: ['call_write_1'] },
          },
        ],
        [
          'waiting-plan-duplicate-operation',
          {
            ...base,
            completion: 'waiting',
            waitingPlan: {
              waitId: 'wait_write_1',
              operationIds: [prepared.operationId, prepared.operationId],
              orderedToolCallIds: ['call_write_1', 'call_write_1'],
            },
          },
        ],
      ]
      for (const [index, [name, mutated]] of mutations.entries()) {
        const committed = await lifecycle.commitTurn({ ...(mutated as typeof base), commandId: `cmd_13a_neg_${index}` as never })
        expect(committed.ok, name).toBe(false)
        expect(snapshot(), name).toBe(initial)
      }
      const committed = await lifecycle.commitTurn(base)
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(committed.value.progress.checkpointRevision).toBe(state.checkpointRevision + 1)
      expect(committed.value.events.map((event) => event.kind)).toEqual([
        'entry.appended',
        'entry.appended',
        'entry.appended',
        'message.completed',
        'run.status',
      ])
      const afterCommit = snapshot()
      expect(afterCommit).not.toBe(initial)
      const afterCommitDb = new DatabaseSync(prepared.path, { readOnly: true })
      let conversationId = ''
      try {
        const run = afterCommitDb.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId) as {
          status: string
          checkpoint_revision: number
        }
        expect(run.checkpoint_revision).toBe(state.checkpointRevision + 1)
        conversationId = (
          afterCommitDb.prepare('SELECT conversation_id FROM runtime_governance_run_admissions WHERE run_id = ?').get(prepared.runId) as {
            conversation_id: string
          }
        ).conversation_id
        const toolEntries = afterCommitDb
          .prepare("SELECT tool_operation_id, tool_status FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' ORDER BY seq")
          .all(prepared.runId) as Array<{ tool_operation_id: string; tool_status: string }>
        expect(toolEntries).toEqual([
          { tool_operation_id: prepared.operationId, tool_status: 'succeeded' },
          { tool_operation_id: 'op_tail_1', tool_status: 'succeeded' },
        ])
        const receipts = afterCommitDb
          .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'")
          .get(prepared.runId) as { count: number }
        expect(Number(receipts.count)).toBe(1)
      } finally {
        afterCommitDb.close()
      }
      const replay = await lifecycle.commitTurn(base)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(committed.value.receipt.id)
      expect(snapshot()).toBe(afterCommit)
      const duplicate = await lifecycle.commitTurn({ ...base, commandId: 'cmd_13a_duplicate' as never })
      expect(duplicate.ok).toBe(false)
      expect(snapshot()).toBe(afterCommit)
      const body = await lifecycle.readModelContextBody({
        scope,
        runId: prepared.runId as never,
        conversationId: conversationId as never,
        purpose: 'model-context',
        attemptId: 'attempt_13a_context' as never,
        owner,
        checkpointRevision: state.checkpointRevision + 1,
      })
      if (!body.ok) throw new Error(body.failure.message)
      const paired = body.value.entries.filter((entry) => entry.kind === 'tool_result')
      expect(paired.map((entry) => entry.toolOperationId)).toEqual([prepared.operationId, 'op_tail_1'])
    } finally {
      prepared.store.close()
    }
  })

  it('commitTurn rolls back a pre-commit fault and commits the same input once after reopen', async () => {
    const prepared = await prepareApprovedWrite('commit-13a-fault')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_13af_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const outcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_13af_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!outcome.ok) throw new Error(outcome.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const call = state.calls[0]
      if (call === undefined) throw new Error('missing call')
      const input = {
        scope,
        commandId: 'cmd_13af_commit' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: 'batch_write_1' as never,
        assistant: {
          messageId: 'entry_write_1',
          toolCallIds: ['call_write_1'],
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_060,
        },
        results: [
          {
            toolCallId: 'call_write_1',
            operationId: prepared.operationId as never,
            resultRef: call.resultRef as never,
            conclusion: 'succeeded' as const,
            committedAt: 2_060,
          },
        ],
        completion: 'tool-turn' as const,
        nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence },
        now: 2_060,
      }
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, checkpoint_revision, last_event_seq FROM runtime_runs WHERE id = ?').get(prepared.runId),
            entries: db.prepare('SELECT * FROM runtime_session_entries ORDER BY seq').all(),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            batches: db.prepare('SELECT * FROM runtime_lifecycle_batches WHERE run_id = ?').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const before = snapshot()
      const faulted = await withCommitFault('before', () => lifecycle.commitTurn(input))
      expect(faulted.ok).toBe(false)
      if (!faulted.ok) expect(faulted.failure.kind).toBe('storage-failure')
      expect(snapshot()).toBe(before)
      prepared.store.close()
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const recoveredLifecycle = reopened.lifecycle!
      const recovered = await recoveredLifecycle.commitTurn(input)
      if (!recovered.ok) throw new Error(recovered.failure.message)
      expect(recovered.value.events.slice(0, 2).map((event) => event.kind)).toEqual(['entry.appended', 'entry.appended'])
      const afterDb = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const toolEntries = afterDb
          .prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'")
          .get(prepared.runId) as { count: number }
        expect(Number(toolEntries.count)).toBe(1)
        const receipts = afterDb
          .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'")
          .get(prepared.runId) as { count: number }
        expect(Number(receipts.count)).toBe(1)
        expect(recovered.value.events.filter((event) => event.kind === 'message.completed' || event.kind === 'entry.appended')).toHaveLength(3)
        const run = afterDb.prepare('SELECT checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId) as {
          checkpoint_revision: number
        }
        expect(run.checkpoint_revision).toBe(state.checkpointRevision + 1)
      } finally {
        afterDb.close()
      }
      const replay = await recoveredLifecycle.commitTurn(input)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(recovered.value.receipt.id)
    } finally {
      reopened?.close()
      prepared.store.close()
    }
  })

  it('commitTurn receipt replay requires current authority, binds changed requests, and preserves original disposition', async () => {
    const prepared = await prepareApprovedWrite('commit-13b-replay')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_13b_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const outcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_13b_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!outcome.ok) throw new Error(outcome.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const call = state.calls[0]
      if (call === undefined) throw new Error('missing call')
      const input = {
        scope,
        commandId: 'cmd_13b_commit' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: 'batch_write_1' as never,
        assistant: {
          messageId: 'entry_write_1',
          toolCallIds: ['call_write_1'],
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_040,
        },
        results: [
          {
            toolCallId: 'call_write_1',
            operationId: prepared.operationId as never,
            resultRef: call.resultRef as never,
            conclusion: 'succeeded' as const,
            committedAt: 2_040,
          },
        ],
        completion: 'tool-turn' as const,
        nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence },
        now: 2_040,
      }
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            lifecycleRun: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(prepared.runId),
            operations: db.prepare('SELECT * FROM runtime_operations ORDER BY id').all(),
            calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(prepared.runId),
            batches: db.prepare('SELECT * FROM runtime_lifecycle_batches WHERE run_id = ?').all(prepared.runId),
            entries: db.prepare('SELECT * FROM runtime_session_entries ORDER BY seq').all(),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            audits: db.prepare('SELECT * FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(prepared.runId),
            terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const committed = await lifecycle.commitTurn(input)
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(committed.value.continuation).toBe('continue')
      const afterCommit = snapshot()
      prepared.store.close()
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const recoveredLifecycle = reopened.lifecycle!
      const replay = await recoveredLifecycle.commitTurn(input)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(committed.value.receipt.id)
      expect(replay.value.receipt.committedAt).toBe(committed.value.receipt.committedAt)
      expect(replay.value.progress).toEqual(committed.value.progress)
      expect(replay.value.continuation).toBe(committed.value.continuation)
      expect(snapshot()).toBe(afterCommit)
      const closure: Parameters<typeof recoveredLifecycle.commitTurn>[0]['authorizationClosure'] = {
        round: { roundId: 'round_missing', revision: 1, deadline: 99_999 },
        acceptedRevision: 1,
        authorizedStepId: 'step_missing',
        executionAuthorizationRevision: 1,
        outcome: 'determinate',
        resultRef: input.results[0]!.resultRef,
        nextProgress: input.nextProgress,
      }
      const changedInputs = [
        ['owner-instance', { ...input, owner: { instanceId: 'inst_other', epoch: 1 } }],
        ['owner-epoch', { ...input, owner: { instanceId: 'inst_1', epoch: 2 } }],
        ['expected-progress', { ...input, expectedProgress: { ...input.expectedProgress, eventSequence: input.expectedProgress.eventSequence - 1 } }],
        ['expected-checkpoint', { ...input, expectedCheckpointRevision: input.expectedCheckpointRevision + 1 }],
        ['result-ref', { ...input, results: [{ ...input.results[0]!, resultRef: 'audit_other' }] }],
        ['result-conclusion', { ...input, results: [{ ...input.results[0]!, conclusion: 'failed' as const }] }],
        ['next-progress', { ...input, nextProgress: { ...input.nextProgress, checkpointRevision: input.nextProgress.checkpointRevision + 1 } }],
        ['waiting-plan', { ...input, waitingPlan: { waitId: 'wait_write_1', operationIds: [prepared.operationId], orderedToolCallIds: ['call_write_1'] } }],
        ['authorization-closure', { ...input, authorizationClosure: closure }],
        ['scope', { ...input, scope: { subjectId: 'subject_b', domainId: 'domain_a' } }],
        ['batch', { ...input, batchId: 'batch_other' }],
      ] as const
      for (const [name, changed] of changedInputs) {
        const result = await recoveredLifecycle.commitTurn(changed as typeof input)
        expect(result.ok, name).toBe(false)
        expect(snapshot(), name).toBe(afterCommit)
      }
      const newOwner = { instanceId: 'inst_2', epoch: 2 }
      const takeover = await recoveredLifecycle.claimRun({
        scope,
        commandId: 'cmd_13b_takeover' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: committed.value.progress.checkpointRevision,
        owner: newOwner,
        expectedOwner: owner,
        previousOwnerInactive: true,
        now: 2_060,
      })
      if (!takeover.ok) throw new Error(takeover.failure.message)
      const afterTakeover = snapshot()
      const staleOwnerReplay = await recoveredLifecycle.commitTurn(input)
      expect(staleOwnerReplay.ok).toBe(false)
      expect(snapshot()).toBe(afterTakeover)
      const newOwnerReplay = await recoveredLifecycle.commitTurn({ ...input, owner: newOwner } as typeof input)
      expect(newOwnerReplay.ok).toBe(false)
      expect(snapshot()).toBe(afterTakeover)
      const cancelled = await recoveredLifecycle.recordCancellation({
        scope,
        commandId: 'cmd_13b_cancel' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: committed.value.progress.checkpointRevision,
        expectedOwner: newOwner,
        reason: 'user-cancelled',
        now: 2_070,
        audit: {
          action: 'run.cancel',
          actorId: scope.subjectId,
          at: 2_070,
          source: 'subject',
          reason: 'user-cancelled',
        },
      })
      if (!cancelled.ok) throw new Error(cancelled.failure.message)
      const afterCancel = snapshot()
      const revokedReplay = await recoveredLifecycle.commitTurn({ ...input, owner: newOwner } as typeof input)
      expect(revokedReplay.ok).toBe(false)
      expect(snapshot()).toBe(afterCancel)
      const oldOwnerAfterCancel = await recoveredLifecycle.commitTurn(input)
      expect(oldOwnerAfterCancel.ok).toBe(false)
      expect(snapshot()).toBe(afterCancel)
      const location = await recoveredLifecycle.readTurnCommitReceiptLocation({
        scope,
        runId: prepared.runId as never,
        commandId: input.commandId,
      })
      if (!location.ok) throw new Error(location.failure.message)
      expect(location.value).toEqual({ runId: prepared.runId, batchId: 'batch_write_1' })
      const historical = await recoveredLifecycle.readTurnCommitReceipt(input)
      if (!historical.ok) throw new Error(historical.failure.message)
      expect(historical.value.events).toEqual([])
      expect(historical.value.receipt).toEqual(committed.value.receipt)
      expect(historical.value.progress).toEqual(committed.value.progress)
      expect(historical.value.continuation).toBe(committed.value.continuation)
      expect(snapshot()).toBe(afterCancel)
      const changedHistorical = await recoveredLifecycle.readTurnCommitReceipt({ ...input, owner: newOwner } as typeof input)
      expect(changedHistorical.ok).toBe(false)
      if (!changedHistorical.ok) expect(changedHistorical.failure.kind).toBe('conflict')
      const missingBatchHistorical = await recoveredLifecycle.readTurnCommitReceipt({
        ...input,
        batchId: 'batch_missing' as never,
      } as typeof input)
      expect(missingBatchHistorical.ok).toBe(false)
      if (!missingBatchHistorical.ok) expect(missingBatchHistorical.failure.kind).toBe('conflict')
      expect(snapshot()).toBe(afterCancel)
      const wrongScopeHistorical = await recoveredLifecycle.readTurnCommitReceipt({
        ...input,
        scope: { subjectId: 'subject_b', domainId: 'domain_a' },
      })
      expect(wrongScopeHistorical.ok).toBe(false)
      expect(snapshot()).toBe(afterCancel)
      const rawTrigger = new DatabaseSync(prepared.path, { readOnly: true })
      let receiptTriggerSql = ''
      try {
        receiptTriggerSql = (
          rawTrigger.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'runtime_lifecycle_receipts_no_update'").get() as {
            sql: string
          }
        ).sql
      } finally {
        rawTrigger.close()
      }
      reopened.close()
      reopened = undefined
      const live = openLifecycleGovernedSqliteStore(prepared.path)
      let missingProgress: Awaited<ReturnType<NonNullable<typeof live.lifecycle>['readTurnCommitReceipt']>>
      try {
        const strip = new DatabaseSync(prepared.path)
        try {
          strip.exec('DROP TRIGGER runtime_lifecycle_receipts_no_update')
          strip
            .prepare('UPDATE runtime_lifecycle_receipts SET result_json = \'{"completion":"tool-turn"}\' WHERE run_id = ? AND command_id = ?')
            .run(prepared.runId, input.commandId)
          strip.exec(receiptTriggerSql)
        } finally {
          strip.close()
        }
        missingProgress = await live.lifecycle!.readTurnCommitReceipt(input)
      } finally {
        live.close()
      }
      expect(missingProgress.ok).toBe(false)
      if (!missingProgress.ok) expect(missingProgress.failure.message).toContain('historical progress')
      const corruptedBytes = readFileSync(prepared.path)
      expect(() => openLifecycleGovernedSqliteStore(prepared.path)).toThrow(/lifecycle batch receipt/)
      expect(readFileSync(prepared.path).equals(corruptedBytes)).toBe(true)
    } finally {
      reopened?.close()
      prepared.store.close()
    }
  })

  it('readTurnCommitReceipt keeps the original receipt across owner release, run completion and later P advance without writes', async () => {
    const prepared = await prepareApprovedWrite('read-receipt-history')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_rr_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const outcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_rr_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!outcome.ok) throw new Error(outcome.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const call = state.calls[0]
      if (call === undefined) throw new Error('missing call')
      const input = {
        scope,
        commandId: 'cmd_rr_commit' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: 'batch_write_1' as never,
        assistant: {
          messageId: 'entry_write_1',
          toolCallIds: ['call_write_1'],
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_040,
        },
        results: [
          {
            toolCallId: 'call_write_1',
            operationId: prepared.operationId as never,
            resultRef: call.resultRef as never,
            conclusion: 'succeeded' as const,
            committedAt: 2_040,
          },
        ],
        completion: 'tool-turn' as const,
        nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence },
        now: 2_040,
      }
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            lifecycleRun: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(prepared.runId),
            calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(prepared.runId),
            batches: db.prepare('SELECT * FROM runtime_lifecycle_batches WHERE run_id = ?').all(prepared.runId),
            entries: db.prepare('SELECT * FROM runtime_session_entries ORDER BY seq').all(),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
            audits: db.prepare('SELECT * FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const committed = await lifecycle.commitTurn(input)
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(committed.value.continuation).toBe('continue')
      prepared.store.close()
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const recovered = reopened.lifecycle!
      const released = await recovered.releaseRun({
        scope,
        commandId: 'cmd_rr_release' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: committed.value.progress.checkpointRevision,
        owner,
        now: 2_050,
      })
      if (!released.ok) throw new Error(released.failure.message)
      const afterRelease = snapshot()
      const afterReleaseRead = await recovered.readTurnCommitReceipt(input)
      if (!afterReleaseRead.ok) throw new Error(afterReleaseRead.failure.message)
      expect(afterReleaseRead.value.receipt).toEqual(committed.value.receipt)
      expect(afterReleaseRead.value.progress).toEqual(committed.value.progress)
      expect(afterReleaseRead.value.continuation).toBe('continue')
      expect(afterReleaseRead.value.events).toEqual([])
      expect(snapshot()).toBe(afterRelease)
      const releasedChanged = await recovered.readTurnCommitReceipt({ ...input, owner: { instanceId: 'inst_other', epoch: 2 } })
      expect(releasedChanged.ok).toBe(false)
      if (!releasedChanged.ok) expect(releasedChanged.failure.kind).toBe('conflict')
      expect(snapshot()).toBe(afterRelease)
      reopened.close()
      reopened = undefined
      const advance = new DatabaseSync(prepared.path)
      try {
        advance.prepare('UPDATE runtime_runs SET checkpoint_revision = checkpoint_revision + 10 WHERE id = ?').run(prepared.runId)
      } finally {
        advance.close()
      }
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const recoveredAfterAdvance = reopened.lifecycle!
      const beforeAdvancedRead = snapshot()
      const advancedRead = await recoveredAfterAdvance.readTurnCommitReceipt(input)
      if (!advancedRead.ok) throw new Error(advancedRead.failure.message)
      expect(advancedRead.value.progress).toEqual(committed.value.progress)
      expect(advancedRead.value.receipt).toEqual(committed.value.receipt)
      expect(snapshot()).toBe(beforeAdvancedRead)
      const advancedCheckpoint = committed.value.progress.checkpointRevision + 10
      const claimed = await recoveredAfterAdvance.claimRun({
        scope,
        commandId: 'cmd_rr_claim_after_release' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: advancedCheckpoint,
        owner: { instanceId: 'inst_after', epoch: 2 },
        now: 2_060,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const finalOwner = claimed.value.run.owner ?? { instanceId: 'inst_after', epoch: 2 }
      const finalized = await recoveredAfterAdvance.finalizeRun({
        scope,
        commandId: 'cmd_rr_finalize' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: advancedCheckpoint,
        expectedOwner: finalOwner,
        outcome: 'completed',
        finalAnswer: 'done',
        now: 2_070,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const afterFinalize = snapshot()
      const terminalRead = await recoveredAfterAdvance.readTurnCommitReceipt(input)
      if (!terminalRead.ok) throw new Error(terminalRead.failure.message)
      expect(terminalRead.value.receipt).toEqual(committed.value.receipt)
      expect(terminalRead.value.progress).toEqual(committed.value.progress)
      expect(terminalRead.value.events).toEqual([])
      expect(snapshot()).toBe(afterFinalize)
    } finally {
      reopened?.close()
      prepared.store.close()
    }
  })

  it('records two same-time unknown attempts then success and reads back each original audit, event, receipt and P after reopen', async () => {
    const prepared = await prepareApprovedWrite('4b-plan-a')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = prepared.store.lifecycle!
      const baseConsume = consumeInput(prepared, 'dispatch_write_1', 'cmd_4b_consume', 2_010)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...baseConsume,
        verifyPlan: { ...baseConsume.verifyPlan, maxAttempts: 3 },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const claim = async (expectedAttempts: number, now: number) => {
        const claimed = await lifecycle.claimVerificationAttempt({
          scope,
          commandId: `cmd_4b_claim_${expectedAttempts}` as never,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          capabilityRevision: '1' as never,
          verificationRevision: 'binding-write',
          expectedAttempts,
          maxAttempts: 3,
          permissionRef: `perm_4b_${expectedAttempts}` as never,
          boundReadTarget: 'orders/7',
          deadline: 50_000,
          permissionValidUntil: 60_000,
          now,
        })
        if (!claimed.ok) throw new Error(claimed.failure.message)
        return claimed.value.attempt.attemptId
      }
      const recordAttempt = async (attemptId: string, number: number, conclusion: 'unknown' | 'succeeded', matchedOperation: boolean) => {
        const state = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
        if (!state.ok) throw new Error(state.failure.message)
        const recorded = await lifecycle.recordVerificationEvidence({
          scope,
          commandId: `cmd_4b_evidence_${number}` as never,
          attemptId,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          verificationRevision: 'binding-write',
          evidenceDigest: String(number).repeat(64) as never,
          conclusion,
          matchedOperation,
          nextProgress: { checkpointRevision: state.value.checkpointRevision + 1, eventSequence: 0 },
          now: 2_040,
        })
        if (!recorded.ok) throw new Error(recorded.failure.message)
        return recorded.value
      }
      const attempt1 = await claim(0, 2_020)
      const recorded1 = await recordAttempt(attempt1, 1, 'unknown', false)
      const attempt2 = await claim(1, 2_021)
      const recorded2 = await recordAttempt(attempt2, 2, 'unknown', false)
      const attempt3 = await claim(2, 2_022)
      const recorded3 = await recordAttempt(attempt3, 3, 'succeeded', true)
      const recorded = [recorded1, recorded2, recorded3] as const
      expect(new Set(recorded.map((item) => item.evidenceRef)).size).toBe(3)
      expect(new Set(recorded.map((item) => item.event.sequence)).size).toBe(3)
      expect(new Set(recorded.map((item) => item.receipt.id)).size).toBe(3)
      expect(new Set(recorded.map((item) => item.progress.checkpointRevision)).size).toBe(3)
      expect(recorded1.operation.conclusion).toBe('unknown')
      expect(recorded2.operation.conclusion).toBe('unknown')
      expect(recorded3.operation.conclusion).toBe('succeeded')
      for (const item of recorded) {
        expect(item.receipt.scope).toEqual({ subjectId: scope.subjectId, domainId: scope.domainId })
        expect(item.receipt.scope).toEqual(item.operation.scope)
        expect(item.receipt.scope).toEqual(item.event.scope)
      }
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            lifecycleRun: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(prepared.runId),
            operation: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(prepared.operationId),
            calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId),
            verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number').all('dispatch_write_1'),
            audits: db.prepare('SELECT * FROM runtime_audit_log WHERE run_id = ? ORDER BY id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
            terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
            dispatches: db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE run_id = ?').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const auditDb = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const audits = auditDb
          .prepare('SELECT id, details_json FROM runtime_audit_log WHERE run_id = ? AND operation_id = ? ORDER BY id')
          .all(prepared.runId, prepared.operationId) as Array<{ id: string; details_json: string | null }>
        const evidenceAudits = [recorded1.evidenceRef, recorded2.evidenceRef, recorded3.evidenceRef]
        for (const audit of audits) {
          if (evidenceAudits.includes(audit.id)) expect(audit.details_json, audit.id).toBeNull()
        }
        const verificationRows = auditDb
          .prepare('SELECT attempt_number, receipt_json FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number')
          .all('dispatch_write_1') as Array<{ attempt_number: number; receipt_json: string }>
        expect(verificationRows).toHaveLength(3)
        for (const row of verificationRows) {
          const receipt = JSON.parse(row.receipt_json) as Record<string, unknown>
          expect(receipt).toMatchObject({ v: 1, inputConclusion: expect.stringMatching(/^(succeeded|failed|unknown)$/) })
          expect(Object.keys(receipt).sort()).toEqual(['auditId', 'checkpointRevision', 'eventSequence', 'inputConclusion', 'matchedOperation', 'receipt', 'v'])
          expect(Object.keys(receipt.receipt as Record<string, unknown>).sort()).toEqual(['commandId', 'id', 'requestDigest'])
        }
        const operation = auditDb
          .prepare('SELECT outcome_kind, outcome_audit_id, outcome_outbound, outcome_retryable FROM runtime_operations WHERE id = ?')
          .get(prepared.operationId) as { outcome_kind: string; outcome_audit_id: string; outcome_outbound: number; outcome_retryable: number | null }
        expect(operation.outcome_kind).toBe('succeeded')
        expect(operation.outcome_audit_id).toBe(recorded3.evidenceRef)
        expect(operation.outcome_outbound).toBe(1)
        const conversation = auditDb.prepare('SELECT conversation_id FROM runtime_governance_run_admissions WHERE run_id = ?').get(prepared.runId) as {
          conversation_id: string
        }
        const beforeContextState = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
        if (!beforeContextState.ok) throw new Error(beforeContextState.failure.message)
        expect(beforeContextState.value.owner).toEqual(owner)
        expect(recorded3.progress.checkpointRevision).toBe(beforeContextState.value.checkpointRevision)
        const contextReadBefore = fullDbDump(prepared.path)
        const context = await lifecycle.readModelContextBody({
          scope,
          runId: prepared.runId as never,
          conversationId: conversation.conversation_id as never,
          purpose: 'model-context',
          attemptId: 'attempt_4b_context' as never,
          owner,
          checkpointRevision: recorded3.progress.checkpointRevision,
        })
        if (!context.ok) throw new Error(context.failure.message)
        expect(fullDbDump(prepared.path)).toBe(contextReadBefore)
        const serialized = JSON.stringify(context.value.entries)
        const firstReceipt = JSON.parse(verificationRows[0]!.receipt_json) as { auditId: string; receipt: { id: string } }
        expect(serialized).not.toContain('inputConclusion')
        expect(serialized).not.toContain('matchedOperation')
        expect(serialized).not.toContain(firstReceipt.receipt.id)
        expect(serialized).not.toContain(verificationRows[0]!.receipt_json)
      } finally {
        auditDb.close()
      }
      const beforeReopen = snapshot()
      prepared.store.close()
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const reopenedLifecycle = reopened.lifecycle!
      for (const [index, expected] of recorded.entries()) {
        const replay = await reopenedLifecycle.recordVerificationEvidence({
          scope,
          commandId: `cmd_4b_evidence_${index + 1}` as never,
          attemptId: [attempt1, attempt2, attempt3][index]!,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          verificationRevision: 'binding-write',
          evidenceDigest: String(index + 1).repeat(64) as never,
          conclusion: expected.operation.conclusion === 'succeeded' ? 'succeeded' : 'unknown',
          matchedOperation: expected.operation.conclusion === 'succeeded',
          nextProgress: { checkpointRevision: 0, eventSequence: 0 },
          now: 60_000,
        })
        if (!replay.ok) throw new Error(replay.failure.message)
        expect(replay.value.operation.conclusion).toBe(expected.operation.conclusion)
        expect(replay.value.evidenceRef).toBe(expected.evidenceRef)
        expect(replay.value.event.sequence).toBe(expected.event.sequence)
        expect(replay.value.progress).toEqual(expected.progress)
        expect(replay.value.receipt).toEqual(expected.receipt)
        expect(replay.value.receipt.scope).toEqual({ subjectId: scope.subjectId, domainId: scope.domainId })
        expect(replay.value.operation.recordedAt).toBe(expected.operation.recordedAt)
        expect(snapshot()).toBe(beforeReopen)
      }
      const mismatchInputs = [
        { evidenceDigest: 'f'.repeat(64) as never },
        { commandId: 'cmd_4b_wrong_command' as never },
        { operationId: 'op_other' as never },
        { dispatchId: 'dispatch_other' as never },
        { verificationRevision: 'verify-other' },
        { scope: { subjectId: 'subject_b', domainId: 'domain_a' } },
        { conclusion: 'succeeded' as const },
        { matchedOperation: true },
        { conclusion: 'succeeded' as const, matchedOperation: true },
      ] as const
      for (const [index, mutation] of mismatchInputs.entries()) {
        const failed = await reopenedLifecycle.recordVerificationEvidence({
          scope,
          commandId: 'cmd_4b_evidence_1' as never,
          attemptId: attempt1,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          verificationRevision: 'binding-write',
          evidenceDigest: '1'.repeat(64) as never,
          conclusion: 'unknown',
          matchedOperation: false,
          nextProgress: { checkpointRevision: 0, eventSequence: 0 },
          now: 60_000,
          ...(mutation as Record<string, never>),
        })
        expect(failed.ok, `mutation ${index}`).toBe(false)
        expect(snapshot()).toBe(beforeReopen)
      }
      const rawTrigger = new DatabaseSync(prepared.path, { readOnly: true })
      const triggerRows: string[] = []
      try {
        const rows = rawTrigger
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'runtime_lifecycle_verifications'")
          .all() as Array<{ sql: string }>
        for (const row of rows) triggerRows.push(row.sql)
      } finally {
        rawTrigger.close()
      }
      reopened.close()
      reopened = undefined
      const strip = new DatabaseSync(prepared.path)
      try {
        for (const sql of triggerRows) {
          const name = /CREATE TRIGGER ([A-Za-z0-9_]+)/.exec(sql)?.[1]
          if (name !== undefined) strip.exec(`DROP TRIGGER "${name}"`)
        }
        strip.prepare('UPDATE runtime_lifecycle_verifications SET receipt_json = ? WHERE attempt_id = ?').run(
          JSON.stringify({
            v: 1,
            auditId: recorded1.evidenceRef,
            eventSequence: recorded1.event.sequence,
            checkpointRevision: recorded1.progress.checkpointRevision,
            inputConclusion: 'unknown',
            matchedOperation: false,
            receipt: { id: recorded1.receipt.id, commandId: 'cmd_4b_evidence_1', requestDigest: '0'.repeat(64) },
          }),
          attempt1
        )
        for (const sql of triggerRows) strip.exec(sql)
      } finally {
        strip.close()
      }
      const tamperedBytes = readFileSync(prepared.path)
      expect(() => openLifecycleGovernedSqliteStore(prepared.path)).toThrow()
      expect(readFileSync(prepared.path).equals(tamperedBytes)).toBe(true)
    } finally {
      reopened?.close()
      prepared.store.close()
    }
  })

  it('rolls back verification evidence audit, operation, event and bundle together on commit fault', async () => {
    const prepared = await prepareApprovedWrite('4b-rollback')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_4br_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const claim = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_4br_claim' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 0,
        maxAttempts: 2,
        permissionRef: 'perm_4br' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_020,
      })
      if (!claim.ok) throw new Error(claim.failure.message)
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            operation: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(prepared.operationId),
            call: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ?').get(prepared.runId),
            verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ?').all('dispatch_write_1'),
            audits: db.prepare('SELECT * FROM runtime_audit_log WHERE run_id = ? ORDER BY id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const before = snapshot()
      const input = {
        scope,
        commandId: 'cmd_4br_evidence' as never,
        attemptId: claim.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'a'.repeat(64) as never,
        conclusion: 'unknown' as const,
        matchedOperation: false,
        nextProgress: { checkpointRevision: 5, eventSequence: 0 },
        now: 2_040,
      }
      const failed = await withCommitFault('before', () => lifecycle.recordVerificationEvidence(input))
      expect(failed.ok).toBe(false)
      if (!failed.ok) expect(failed.failure.kind).toBe('storage-failure')
      expect(snapshot()).toBe(before)
      const retried = await lifecycle.recordVerificationEvidence(input)
      if (!retried.ok) throw new Error(retried.failure.message)
      expect(retried.value.operation.conclusion).toBe('unknown')
      const replay = await lifecycle.recordVerificationEvidence({ ...input, now: 60_000 })
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.evidenceRef).toBe(retried.value.evidenceRef)
      expect(replay.value.event.sequence).toBe(retried.value.event.sequence)
      expect(replay.value.progress).toEqual(retried.value.progress)
      expect(replay.value.receipt).toEqual(retried.value.receipt)
    } finally {
      prepared.store.close()
    }
  })
})

describe('P02-30 T5 production fulfillment chain', () => {
  const stateOf = async (lifecycle: GovernedLifecycle, runId: string) => {
    const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!state.ok) throw new Error(state.failure.message)
    return state.value
  }
  const dispatchInput = (prepared: ApprovedWrite, commandId: string, now: number) => {
    const base = consumeInput(prepared, 'dispatch_write_1', commandId, now)
    return { ...base, verifyPlan: { ...base.verifyPlan, maxAttempts: 1 } }
  }
  const consumeOnce = async (lifecycle: GovernedLifecycle, prepared: ApprovedWrite, commandId: string, now: number) => {
    const consumed = await lifecycle.consumeWriteDispatch(dispatchInput(prepared, commandId, now))
    if (!consumed.ok) throw new Error(consumed.failure.message)
    expect(consumed.value.isWinner && consumed.value.newlyConsumed).toBe(true)
    return consumed.value
  }
  const recordUnknown = async (lifecycle: GovernedLifecycle, prepared: ApprovedWrite, now: number) => {
    const state = await stateOf(lifecycle, prepared.runId)
    const recorded = await lifecycle.recordWriteOutcome({
      scope,
      commandId: `cmd_unknown_${prepared.runId}` as never,
      dispatchId: 'dispatch_write_1' as never,
      outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: now },
      expectedCheckpointRevision: state.checkpointRevision,
      nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: 0 },
      now,
      inputRevision: 1,
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write',
    })
    if (!recorded.ok) throw new Error(recorded.failure.message)
    return recorded.value
  }
  const verifyOnce = async (
    lifecycle: GovernedLifecycle,
    prepared: ApprovedWrite,
    port: { reads: number; readAllowed: boolean; readResult: { matched: boolean; text: string; attributed: boolean } },
    commandPrefix: string,
    now: number
  ) => {
    const pendingPage = await lifecycle.readPendingVerificationPage({ scope, limit: 10 })
    if (!pendingPage.ok) throw new Error(pendingPage.failure.message)
    const pending = pendingPage.value.find((item) => item.dispatchId === 'dispatch_write_1')
    if (pending === undefined || pending.attempts >= pending.maxAttempts) return undefined
    if (!port.readAllowed) return undefined
    const claim = await lifecycle.claimVerificationAttempt({
      scope,
      commandId: `${commandPrefix}_claim_${pending.attempts}` as never,
      operationId: prepared.operationId as never,
      dispatchId: 'dispatch_write_1' as never,
      capabilityRevision: '1' as never,
      verificationRevision: 'binding-write',
      expectedAttempts: pending.attempts,
      maxAttempts: pending.maxAttempts,
      permissionRef: 'perm_read_1' as never,
      boundReadTarget: 'orders/7',
      deadline: 50_000,
      permissionValidUntil: 60_000,
      now,
    })
    if (!claim.ok) throw new Error(claim.failure.message)
    port.reads += 1
    const evidence = port.readResult
    const matchedOperation = evidence.matched && evidence.attributed && evidence.text.length > 0 && evidence.text.startsWith('orders/7')
    const conclusion = matchedOperation ? 'succeeded' : 'unknown'
    const recorded = await lifecycle.recordVerificationEvidence({
      scope,
      commandId: `${commandPrefix}_ev_${pending.attempts}` as never,
      attemptId: claim.value.attempt.attemptId,
      operationId: prepared.operationId as never,
      dispatchId: 'dispatch_write_1' as never,
      verificationRevision: 'binding-write',
      evidenceDigest: 'd'.repeat(64) as never,
      conclusion,
      matchedOperation,
      nextProgress: { checkpointRevision: (await stateOf(lifecycle, prepared.runId)).checkpointRevision, eventSequence: 0 },
      now: now + 1,
    })
    if (!recorded.ok) throw new Error(recorded.failure.message)
    return recorded.value
  }
  const settleTailAndCommit = async (lifecycle: GovernedLifecycle, prepared: ApprovedWrite, withTail: boolean, commandPrefix: string, now: number) => {
    let state = await stateOf(lifecycle, prepared.runId)
    const tail = state.calls.find((call) => call.operationId === ('op_tail_1' as never))
    if (withTail && tail !== undefined && (tail.conclusion === undefined || tail.conclusion === null)) {
      const tailResult = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: `${commandPrefix}_tail` as never,
        runId: prepared.runId as never,
        owner,
        expectedCheckpointRevision: state.checkpointRevision,
        nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: 0 },
        operationId: 'op_tail_1' as never,
        attemptId: 'attempt_op_tail_1_1' as never,
        batchId: 'batch_write_1' as never,
        batchAutoAllowed: true,
        resultDigest: 'e'.repeat(64) as never,
        conclusion: 'not-executed',
        resultText: '该调用未执行。',
        isError: true,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-tail',
        now,
      })
      if (!tailResult.ok) throw new Error(tailResult.failure.message)
      expect(tailResult.value.result.conclusion).toBe('not-executed')
    }
    state = await stateOf(lifecycle, prepared.runId)
    if (state.batch?.committed === true) return
    if (!state.batch) throw new Error('missing committed batch projection')
    const results = state.calls.map((call) => ({
      toolCallId: call.toolCallId,
      operationId: call.operationId,
      resultRef: call.resultRef as never,
      conclusion: (call.conclusion ?? 'not-executed') as never,
      committedAt: now,
    }))
    const committed = await lifecycle.commitTurn({
      scope,
      commandId: `${commandPrefix}_commit` as never,
      runId: prepared.runId as never,
      owner,
      expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
      expectedCheckpointRevision: state.checkpointRevision,
      batchId: state.batch.batchId,
      assistant: {
        messageId: state.batch.assistantEntryId,
        toolCallIds: state.calls.map((call) => call.toolCallId),
        contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
        createdAt: 2_001,
      },
      results,
      completion: 'tool-turn',
      nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: 0 },
      now,
    })
    if (!committed.ok) throw new Error(committed.failure.message)
    expect(committed.value.events.length).toBeGreaterThan(0)
    return committed.value
  }

  async function prepareLocalUnknown(name: string, deadline = 50_000) {
    const prepared = await prepareApprovedWrite(name, true)
    const lifecycle = prepared.store.lifecycle!
    const runId = prepared.runId as never
    const dispatchId = 'dispatch_write_1'
    const operationId = prepared.operationId as never
    const base = consumeInput(prepared, dispatchId, 'cmd_local_consume')
    try {
      const consumed = await lifecycle.consumeWriteDispatch({ ...base, verifyPlan: { ...base.verifyPlan, maxAttempts: 3, verificationDeadline: deadline } })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      await recordUnknown(lifecycle, prepared, 2_020)
      await settleTailAndCommit(lifecycle, prepared, true, 'cmd_local_pair', 2_025)
      const state = await stateOf(lifecycle, runId)
      const release = await lifecycle.releaseRun({
        scope,
        runId,
        owner,
        commandId: 'cmd_local_release',
        expectedCheckpointRevision: state.checkpointRevision,
        now: 2_026,
      })
      if (!release.ok) throw new Error(release.failure.message)
      return {
        ...prepared,
        lifecycle,
        runId,
        async claim(n: number, permissionValidUntil: number) {
          const claim = await lifecycle.claimVerificationAttempt({
            scope,
            commandId: `cmd_local_claim_${n}`,
            operationId,
            dispatchId,
            capabilityRevision: '1' as never,
            verificationRevision: 'binding-write',
            boundReadTarget: 'orders/7',
            expectedAttempts: n - 1,
            maxAttempts: 3,
            deadline,
            permissionRef: 'perm_read',
            permissionValidUntil,
            now: 2_030 + n * 10,
          })
          if (!claim.ok) throw new Error(claim.failure.message)
          return claim.value.attempt.attemptId
        },
        async record(attemptId: string, n: number, now: number, success = false) {
          const current = await stateOf(lifecycle, runId)
          return lifecycle.recordVerificationEvidence({
            scope,
            commandId: `cmd_local_evidence_${n}`,
            attemptId,
            operationId,
            dispatchId,
            verificationRevision: 'binding-write',
            evidenceDigest: String(n).repeat(64) as never,
            conclusion: success ? 'succeeded' : 'unknown',
            matchedOperation: success,
            nextProgress: { checkpointRevision: current.checkpointRevision, eventSequence: 0 },
            now,
          })
        },
        async proposal(now: number) {
          const current = await stateOf(lifecycle, runId)
          return {
            scope,
            runId,
            commandId: 'cmd_local_unknown_finalize',
            localOnly: true,
            now,
            outcome: 'failed' as const,
            expectedCheckpointRevision: current.checkpointRevision,
            localUnknownFinalize: { batchId: 'batch_write_1', dispatchId, expectedEventSequence: current.eventSequence },
            failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'Operation outcome is unknown.', retryable: false },
          }
        },
      }
    } catch (error) {
      prepared.store.close()
      throw error
    }
  }

  it.each([
    { name: 'permission equality', deadline: 60_000, permission: 50_000, claims: 3, records: 2, boundary: 50_000, rejection: 'verification attempt expired' },
    { name: 'plan equality', deadline: 50_000, permission: 60_000, claims: 3, records: 2, boundary: 50_000, rejection: 'verification plan expired' },
    { name: 'plan expires before budget', deadline: 50_000, permission: 60_000, claims: 2, records: 2, boundary: 50_000, rejection: undefined },
    { name: 'three recorded', deadline: 50_000, permission: 60_000, claims: 3, records: 3, boundary: 2_070, rejection: undefined },
  ])('15b closes with $name using durable claims and the original turn', async ({ name, deadline, permission, claims, records, boundary, rejection }) => {
    const fixture = await prepareLocalUnknown(`15b-${name.replaceAll(' ', '-')}`, deadline)
    const { store, lifecycle, runId, path } = fixture
    let notifications = 0
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = store.subscribeRunCommits({ scope, runId }, () => {
        notifications += 1
      })
      let attemptId = ''
      for (let n = 1; n <= claims; n += 1) {
        attemptId = await fixture.claim(n, permission)
        if (n <= records) expect(await fixture.record(attemptId, n, 2_031 + n * 10)).toMatchObject({ ok: true })
      }
      const input = await fixture.proposal(boundary)
      const before = fullDbDump(path)
      const notifiedBefore = notifications
      if (records < 3) {
        expect(await lifecycle.finalizeRun({ ...input, now: boundary - 1 })).toMatchObject({
          ok: false,
          failure: { message: 'local unknown verification window still open' },
        })
        if (rejection !== undefined) {
          expect(await fixture.record(attemptId, 3, boundary)).toMatchObject({ ok: false, failure: { message: rejection } })
        }
        expect(fullDbDump(path)).toBe(before)
        expect(notifications).toBe(notifiedBefore)
      }
      const db = new DatabaseSync(path, { readOnly: true })
      const stableFacts = () => ({
        attempts: db.prepare('SELECT * FROM runtime_lifecycle_verifications ORDER BY attempt_number').all(),
        entries: db.prepare('SELECT * FROM runtime_session_entries ORDER BY seq').all(),
        operations: db.prepare('SELECT * FROM runtime_operations ORDER BY id').all(),
        owner: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId),
        audit: db.prepare('SELECT * FROM runtime_audit_log WHERE run_id = ? AND operation_id IS NOT NULL ORDER BY id').all(runId),
        events: db
          .prepare('SELECT * FROM runtime_events WHERE run_id = ? AND seq <= ? ORDER BY seq')
          .all(runId, input.localUnknownFinalize.expectedEventSequence),
        pair: db.prepare("SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").all(runId),
      })
      try {
        const stable = stableFacts()
        const finished = await lifecycle.finalizeRun(input)
        if (!finished.ok) throw new Error(finished.failure.message)
        const { events, ...original } = finished.value
        expect(events.map((event) => event.kind)).toEqual(['run.finished'])
        expect(original.progress).toEqual({
          checkpointRevision: input.expectedCheckpointRevision + 1,
          eventSequence: input.localUnknownFinalize.expectedEventSequence + 1,
        })
        expect(original.run).toMatchObject({ terminalOutcome: 'failed' })
        expect(original.run).not.toHaveProperty('finalAnswer')
        expect(stableFacts()).toEqual(stable)
        expect(notifications).toBe(notifiedBefore + 1)
        expect(
          db.prepare('SELECT outcome, answer_entry_id, event_seq, checkpoint_revision FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)
        ).toEqual({
          outcome: 'failed',
          answer_entry_id: null,
          event_seq: original.progress.eventSequence,
          checkpoint_revision: original.progress.checkpointRevision,
        })
        expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'run.finalized'").get(runId)).toEqual({
          count: 1,
        })
        const after = fullDbDump(path)
        const replay = await lifecycle.finalizeRun({ ...input, now: boundary + 100_000 })
        expect(replay).toEqual({ ok: true, value: { ...original, events: [] } })
        const { localUnknownFinalize, ...withoutCondition } = input
        for (const variant of [
          withoutCondition,
          { ...input, localUnknownFinalize: { ...localUnknownFinalize, batchId: 'another-batch' } },
          { ...input, localUnknownFinalize: { ...localUnknownFinalize, dispatchId: 'another-dispatch' } },
          { ...input, localUnknownFinalize: { ...localUnknownFinalize, expectedEventSequence: localUnknownFinalize.expectedEventSequence + 1 } },
        ]) {
          expect(await lifecycle.finalizeRun(variant)).toMatchObject({ ok: false, failure: { kind: 'conflict' } })
        }
        expect(fullDbDump(path)).toBe(after)
        expect(notifications).toBe(notifiedBefore + 1)
      } finally {
        db.close()
      }
    } finally {
      unsubscribe?.()
      store.close()
    }
  })

  type LocalUnknownFixture = Awaited<ReturnType<typeof prepareLocalUnknown>>
  type LocalUnknownInput = Awaited<ReturnType<LocalUnknownFixture['proposal']>>

  async function rejectLocalUnknown(fixture: LocalUnknownFixture, input: LocalUnknownInput, message: string) {
    const before = fullDbDump(fixture.path)
    const notify = vi.fn()
    const unsubscribe = fixture.store.subscribeRunCommits({ scope, runId: fixture.runId }, notify)
    try {
      const result = await fixture.lifecycle.finalizeRun(input)
      expect(result).toMatchObject({ ok: false, failure: { message } })
      expect(fullDbDump(fixture.path)).toBe(before)
      expect(notify).not.toHaveBeenCalled()
      return result
    } finally {
      unsubscribe()
    }
  }

  it.each([
    ['missing', "DELETE FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'", 'expected one original turn.commit receipt'],
    [
      'duplicate',
      `INSERT INTO runtime_lifecycle_receipts
      (run_id, kind, command_id, target_id, digest, result_json, receipt_id, committed_at)
      SELECT run_id, kind, 'other-key', target_id, digest, result_json, 'other-receipt', committed_at
      FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'`,
      'expected one original turn.commit receipt',
    ],
    [
      'another target',
      "UPDATE runtime_lifecycle_receipts SET target_id = 'other-batch' WHERE kind = 'turn.commit'",
      'expected one original turn.commit receipt',
    ],
    ['another run', "UPDATE runtime_lifecycle_receipts SET run_id = 'other-run' WHERE kind = 'turn.commit'", 'expected one original turn.commit receipt'],
    [
      'cross-batch payload',
      "UPDATE runtime_lifecycle_receipts SET result_json = json_set(result_json, '$.batchId', 'other-batch') WHERE kind = 'turn.commit'",
      'original turn.commit binding mismatch',
    ],
    [
      'assistant event mismatch',
      `UPDATE runtime_events SET payload = json_set(payload, '$.entryId', 'other-assistant')
      WHERE type = 'entry.appended' AND json_extract(payload, '$.kind') = 'assistant_message'`,
      'original turn entry binding mismatch',
    ],
  ])('15b rejects %s evidence in the open SQLite transaction', async (name, sql, message) => {
    const fixture = await prepareLocalUnknown(`15b-corruption-${name.replaceAll(' ', '-')}`)
    try {
      const input = await fixture.proposal(50_000)
      const db = new DatabaseSync(fixture.path)
      try {
        // Inject after the actual opener so the writer, not the inspector, must reject it.
        db.exec(`PRAGMA foreign_keys = OFF;
          DROP TRIGGER runtime_lifecycle_receipts_no_update;
          DROP TRIGGER runtime_lifecycle_receipts_no_delete;
          DROP TRIGGER trg_runtime_events_no_update;`)
        db.exec(sql)
      } finally {
        db.close()
      }
      await rejectLocalUnknown(fixture, input, message)
    } finally {
      fixture.store.close()
    }
  })

  it('15b keeps an older live unrecorded claim and rejects malformed conditions without writes', async () => {
    const fixture = await prepareLocalUnknown('15b-older-live')
    try {
      const first = await fixture.claim(1, 60_000)
      const second = await fixture.claim(2, 60_000)
      expect(await fixture.record(second, 2, 2_051)).toMatchObject({ ok: true })
      await fixture.claim(3, 3_000)
      const input = await fixture.proposal(3_000)
      await rejectLocalUnknown(fixture, input, 'local unknown verification window still open')
      expect(await fixture.record(first, 1, 3_000)).toMatchObject({ ok: true })
      const current = await fixture.proposal(3_000)
      for (const condition of [null, {}, { ...current.localUnknownFinalize, extra: true }]) {
        await rejectLocalUnknown(fixture, { ...current, localUnknownFinalize: condition as never }, 'invalid local unknown finalization condition')
      }
      for (const [condition, message] of [
        [{ ...current.localUnknownFinalize, batchId: '' }, 'invalid batchId'],
        [{ ...current.localUnknownFinalize, dispatchId: ' ' }, 'invalid dispatchId'],
        [{ ...current.localUnknownFinalize, expectedEventSequence: -1 }, 'invalid expectedEventSequence'],
        [{ ...current.localUnknownFinalize, expectedEventSequence: Number.MAX_SAFE_INTEGER + 1 }, 'invalid expectedEventSequence'],
      ] as const) {
        await rejectLocalUnknown(fixture, { ...current, localUnknownFinalize: condition }, message)
      }
      await rejectLocalUnknown(fixture, { ...current, localOnly: false }, 'invalid local unknown finalization request')
      expect(await fixture.lifecycle.finalizeRun(current)).toMatchObject({ ok: true })
    } finally {
      fixture.store.close()
    }
  })

  it.each(['owner', 'cancellation', 'event-only', 'checkpoint-only', 'matched-success'] as const)(
    '15b leaves the %s winner and makes no writes on the losing proposal',
    async (winner) => {
      const fixture = await prepareLocalUnknown(`15b-race-${winner}`)
      const { lifecycle, runId } = fixture
      try {
        const stale = await fixture.proposal(50_000)
        let proposal = stale
        let message: string
        switch (winner) {
          case 'owner': {
            const claimed = await lifecycle.claimRun({
              scope,
              runId,
              commandId: 'cmd_race_owner',
              expectedCheckpointRevision: stale.expectedCheckpointRevision,
              owner: { instanceId: 'other-owner', epoch: 2 },
              now: 2_100,
            })
            expect(claimed).toMatchObject({ ok: true })
            proposal = await fixture.proposal(50_000)
            message = 'expectedOwner is required while owner is set'
            break
          }
          case 'cancellation': {
            const cancelled = await lifecycle.recordCancellation({
              scope,
              runId,
              commandId: 'cmd_race_cancel',
              reason: 'user-cancelled',
              expectedCheckpointRevision: stale.expectedCheckpointRevision,
              now: 2_100,
              audit: { action: 'run.cancel', actorId: scope.subjectId, at: 2_100, source: 'subject', reason: 'user-cancelled', kind: 'run.cancelled' },
            })
            expect(cancelled).toMatchObject({ ok: true })
            proposal = await fixture.proposal(50_000)
            message = 'cannot finalize a run after cancellation was requested'
            break
          }
          case 'event-only': {
            const evidence = await fixture.record(await fixture.claim(1, 60_000), 1, 2_041)
            expect(evidence).toMatchObject({ ok: true, value: { operation: { conclusion: 'unknown' }, event: { kind: 'operation.updated' } } })
            const current = await fixture.proposal(50_000)
            expect(current.expectedCheckpointRevision).toBe(stale.expectedCheckpointRevision)
            expect(current.localUnknownFinalize.expectedEventSequence).toBeGreaterThan(stale.localUnknownFinalize.expectedEventSequence)
            message = 'local unknown event sequence mismatch'
            break
          }
          case 'checkpoint-only':
            proposal = { ...stale, expectedCheckpointRevision: stale.expectedCheckpointRevision - 1 }
            message = 'checkpoint revision mismatch'
            break
          case 'matched-success': {
            for (const n of [1, 2, 3]) {
              const attempt = await fixture.claim(n, 60_000)
              const evidence = await fixture.record(attempt, n, 2_031 + n * 10, n === 3)
              expect(evidence).toMatchObject({ ok: true, value: { operation: { conclusion: n === 3 ? 'succeeded' : 'unknown' } } })
            }
            proposal = await fixture.proposal(50_000)
            message = 'local unknown operation is no longer eligible'
            break
          }
        }
        await rejectLocalUnknown(fixture, proposal, message)
      } finally {
        fixture.store.close()
      }
    }
  )

  it('15b rolls back a terminal insert fault and replays original result after real reopen', async () => {
    const fixture = await prepareLocalUnknown('15b-atomic', 60_000)
    const { lifecycle, runId, path } = fixture
    let opened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined = fixture.store
    try {
      for (const n of [1, 2]) {
        expect(await fixture.record(await fixture.claim(n, 50_000), n, 2_031 + n * 10)).toMatchObject({ ok: true })
      }
      const attemptId = await fixture.claim(3, 50_000)
      // A response that acquired its timestamp before the deadline can reach the writer second.
      const delayedEvidence = {
        scope,
        commandId: 'cmd_local_delayed',
        attemptId,
        operationId: fixture.operationId as never,
        dispatchId: 'dispatch_write_1',
        verificationRevision: 'binding-write',
        evidenceDigest: 'b'.repeat(64) as never,
        conclusion: 'succeeded' as const,
        matchedOperation: true,
        nextProgress: { checkpointRevision: (await stateOf(lifecycle, runId)).checkpointRevision, eventSequence: 0 },
        now: 49_999,
      }
      const input = await fixture.proposal(50_000)
      const db = new DatabaseSync(path)
      try {
        db.exec("CREATE TRIGGER fail_local_terminal BEFORE INSERT ON runtime_lifecycle_terminals BEGIN SELECT RAISE(ABORT, '15b terminal fault'); END")
        const fault = await rejectLocalUnknown(fixture, input, '15b terminal fault')
        expect(fault).toMatchObject({ ok: false, failure: { kind: 'storage-failure' } })
        db.exec('DROP TRIGGER fail_local_terminal')
      } finally {
        db.close()
      }
      const first = await lifecycle.finalizeRun(input)
      if (!first.ok) throw new Error(first.failure.message)
      opened.close()
      opened = undefined
      opened = openLifecycleGovernedSqliteStore(path)
      const notify = vi.fn()
      const unsubscribe = opened.subscribeRunCommits({ scope, runId }, notify)
      try {
        const evidence = await opened.lifecycle!.recordVerificationEvidence(delayedEvidence)
        if (!evidence.ok) throw new Error(evidence.failure.message)
        expect(evidence.value.event.kind).toBe('operation.updated')
        expect(evidence.value.progress).toEqual({
          checkpointRevision: first.value.progress.checkpointRevision,
          eventSequence: first.value.progress.eventSequence + 1,
        })
        expect(notify).toHaveBeenCalledTimes(1)
        notify.mockClear()
        const fixed = fullDbDump(path)
        const { batchId, dispatchId, expectedEventSequence } = input.localUnknownFinalize
        const replay = await opened.lifecycle!.finalizeRun({
          ...input,
          now: 100_000,
          localUnknownFinalize: { expectedEventSequence, dispatchId, batchId },
        })
        expect(replay).toEqual({ ok: true, value: { ...first.value, events: [] } })
        expect(notify).not.toHaveBeenCalled()
        expect(fullDbDump(path)).toBe(fixed)
      } finally {
        unsubscribe()
      }
    } finally {
      opened?.close()
    }
  })

  it('records 0/1/1 synthetic writes at the three boundaries with separate bound reads and stable recovery', async () => {
    const scenarios = [
      { name: 'consumed-before-send', expectedWrites: 0, expectedReads: 1, expectedConclusion: 'unknown' },
      { name: 'processed-response-lost', expectedWrites: 1, expectedReads: 1, expectedConclusion: 'succeeded' },
      { name: 'persisted-before-answer', expectedWrites: 1, expectedReads: 0, expectedConclusion: 'succeeded' },
    ] as const
    for (const scenario of scenarios) {
      const withTail = scenario.name !== 'persisted-before-answer'
      const prepared = await prepareApprovedWrite(`t5-${scenario.name}`, withTail)
      let store = prepared.store
      let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
      try {
        let lifecycle = store.lifecycle!
        const port = {
          writes: 0,
          reads: 0,
          readAllowed: true,
          readResult: {
            matched: scenario.name === 'processed-response-lost',
            text: scenario.name === 'processed-response-lost' ? 'orders/7:processed' : '',
            attributed: scenario.name === 'processed-response-lost',
          },
        }
        await consumeOnce(lifecycle, prepared, `cmd_t5_consume_${scenario.name}`, 2_010)
        if (scenario.name !== 'consumed-before-send') port.writes += 1
        if (scenario.name === 'processed-response-lost') {
          // The synthetic backend completed the write, but the response is lost before persistence.
        }
        if (scenario.name === 'persisted-before-answer') {
          const state = await stateOf(lifecycle, prepared.runId)
          const recorded = await lifecycle.recordWriteOutcome({
            scope,
            commandId: `cmd_t5_written_${scenario.name}` as never,
            dispatchId: 'dispatch_write_1' as never,
            outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
            expectedCheckpointRevision: state.checkpointRevision,
            nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: 0 },
            now: 2_020,
            inputRevision: 1,
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
          })
          if (!recorded.ok) throw new Error(recorded.failure.message)
        }
        store.close()

        store = openLifecycleGovernedSqliteStore(prepared.path)
        reopened = store
        lifecycle = store.lifecycle!
        let state = await stateOf(lifecycle, prepared.runId)
        const writeCall = state.calls.find((call) => call.operationId === ('op_write_1' as never))
        if (scenario.name !== 'persisted-before-answer' && writeCall?.conclusion === undefined) {
          await recordUnknown(lifecycle, prepared, 2_030)
        }
        if (scenario.name !== 'persisted-before-answer') {
          await verifyOnce(lifecycle, prepared, port, `cmd_t5_verify_${scenario.name}`, 2_040)
        }
        await settleTailAndCommit(lifecycle, prepared, withTail, `cmd_t5_recover_${scenario.name}`, 2_050)
        state = await stateOf(lifecycle, prepared.runId)
        expect(port.writes).toBe(scenario.expectedWrites)
        expect(port.reads).toBe(scenario.expectedReads)
        expect(state.calls.find((call) => call.operationId === ('op_write_1' as never))?.conclusion).toBe(scenario.expectedConclusion)
        if (withTail) {
          expect(state.calls.find((call) => call.operationId === ('op_tail_1' as never))?.conclusion).toBe('not-executed')
          const db = new DatabaseSync(prepared.path, { readOnly: true })
          try {
            const tail = db.prepare('SELECT outcome_outbound, outcome_code FROM runtime_operations WHERE id = ?').get('op_tail_1') as {
              outcome_outbound: number
              outcome_code: string
            }
            expect(tail.outcome_outbound).toBe(0)
            expect(tail.outcome_code).toBe('OPERATION_NOT_EXECUTED')
            const dispatches = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }
            expect(Number(dispatches.count)).toBe(1)
          } finally {
            db.close()
          }
        }
        store.close()

        store = openLifecycleGovernedSqliteStore(prepared.path)
        reopened = store
        lifecycle = store.lifecycle!
        await settleTailAndCommit(lifecycle, prepared, withTail, `cmd_t5_recover_${scenario.name}`, 2_060)
        await verifyOnce(lifecycle, prepared, port, `cmd_t5_repeat_${scenario.name}`, 2_070)
        expect(port.writes).toBe(scenario.expectedWrites)
        expect(port.reads).toBe(scenario.expectedReads)
        const finalState = await stateOf(lifecycle, prepared.runId)
        expect(finalState.batch?.committed).toBe(true)
      } finally {
        reopened?.close()
        prepared.store.close()
      }
    }
  })

  it('lets a successor owner settle only unknown for an already consumed dispatch and keeps determinate outcomes owner-bound', async () => {
    const prepared = await prepareApprovedWrite('t5-takeover-settle')
    try {
      let lifecycle = prepared.store.lifecycle!
      await consumeOnce(lifecycle, prepared, 'cmd_takeover_consume', 2_010)
      prepared.store.close()
      const reopened = openLifecycleGovernedSqliteStore(prepared.path)
      try {
        lifecycle = reopened.lifecycle!
        const state = await stateOf(lifecycle, prepared.runId)
        const successor = { instanceId: 'inst_2', epoch: 2 }
        const takeover = await lifecycle.claimRun({
          scope,
          commandId: 'cmd_takeover_claim' as never,
          runId: prepared.runId as never,
          expectedCheckpointRevision: state.checkpointRevision,
          owner: successor,
          expectedOwner: { instanceId: 'inst_1', epoch: 1 },
          previousOwnerInactive: true,
          now: 2_020,
        })
        if (!takeover.ok) throw new Error(takeover.failure.message)
        const determinate = await lifecycle.recordWriteOutcome({
          scope,
          commandId: 'cmd_takeover_success' as never,
          dispatchId: 'dispatch_write_1' as never,
          outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_021 },
          expectedCheckpointRevision: state.checkpointRevision,
          nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: 0 },
          now: 2_021,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
        })
        expect(determinate.ok).toBe(false)
        const unknown = await lifecycle.recordWriteOutcome({
          scope,
          commandId: 'cmd_takeover_unknown' as never,
          dispatchId: 'dispatch_write_1' as never,
          outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_022 },
          expectedCheckpointRevision: state.checkpointRevision,
          nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: 0 },
          now: 2_022,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
        })
        if (!unknown.ok) throw new Error(unknown.failure.message)
        expect(unknown.value.operation.conclusion).toBe('unknown')
        expect(unknown.value.progress.checkpointRevision).toBe(state.checkpointRevision + 1)
        const after = await stateOf(lifecycle, prepared.runId)
        expect(after.calls[0]?.conclusion).toBe('unknown')
        expect(after.owner).toEqual(successor)
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get()).toEqual({ count: 1 })
        } finally {
          db.close()
        }
      } finally {
        reopened.close()
      }
    } finally {
      prepared.store.close()
    }
  })

  it('keeps read after write revocation, stops on read revocation, verifies after cancel, and bounds bad evidence', async () => {
    const portOf = (readResult: { matched: boolean; text: string; attributed: boolean }, readAllowed = true) => ({
      reads: 0,
      readAllowed,
      readResult,
    })

    const writeRevoked = await prepareApprovedWrite('t5-write-revoked')
    try {
      let lifecycle = writeRevoked.store.lifecycle!
      await consumeOnce(lifecycle, writeRevoked, 'cmd_t5_wr_consume', 2_010)
      const port = portOf({ matched: true, text: 'orders/7:ok', attributed: true })
      port.readAllowed = true
      writeRevoked.store.close()
      const reopened = openLifecycleGovernedSqliteStore(writeRevoked.path)
      try {
        lifecycle = reopened.lifecycle!
        await recordUnknown(lifecycle, writeRevoked, 2_030)
        const verified = await verifyOnce(lifecycle, writeRevoked, port, 'cmd_t5_wr_verify', 2_040)
        expect(port.reads).toBe(1)
        expect(verified?.operation.conclusion).toBe('succeeded')
        const state = await stateOf(lifecycle, writeRevoked.runId)
        expect(state.calls[0]?.conclusion).toBe('succeeded')
      } finally {
        reopened.close()
      }
    } finally {
      writeRevoked.store.close()
    }

    const readRevoked = await prepareApprovedWrite('t5-read-revoked')
    try {
      let lifecycle = readRevoked.store.lifecycle!
      await consumeOnce(lifecycle, readRevoked, 'cmd_t5_rr_consume', 2_010)
      const port = portOf({ matched: true, text: 'orders/7:ok', attributed: true }, false)
      readRevoked.store.close()
      const reopened = openLifecycleGovernedSqliteStore(readRevoked.path)
      try {
        lifecycle = reopened.lifecycle!
        await recordUnknown(lifecycle, readRevoked, 2_030)
        expect(await verifyOnce(lifecycle, readRevoked, port, 'cmd_t5_rr_verify', 2_040)).toBeUndefined()
        expect(await verifyOnce(lifecycle, readRevoked, port, 'cmd_t5_rr_verify2', 2_050)).toBeUndefined()
        expect(port.reads).toBe(0)
        const db = new DatabaseSync(readRevoked.path, { readOnly: true })
        try {
          const count = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications').get() as { count: number }
          expect(Number(count.count)).toBe(0)
        } finally {
          db.close()
        }
        const state = await stateOf(lifecycle, readRevoked.runId)
        expect(state.calls[0]?.conclusion).toBe('unknown')
      } finally {
        reopened.close()
      }
    } finally {
      readRevoked.store.close()
    }

    const cancelled = await prepareApprovedWrite('t5-cancel-verify')
    try {
      let lifecycle = cancelled.store.lifecycle!
      await consumeOnce(lifecycle, cancelled, 'cmd_t5_cv_consume', 2_010)
      const port = portOf({ matched: true, text: 'orders/7:ok', attributed: true })
      cancelled.store.close()
      const reopened = openLifecycleGovernedSqliteStore(cancelled.path)
      try {
        lifecycle = reopened.lifecycle!
        await recordUnknown(lifecycle, cancelled, 2_030)
        const stateBeforeCancel = await stateOf(lifecycle, cancelled.runId)
        const cancelResult = await lifecycle.recordCancellation({
          scope,
          commandId: 'cmd_t5_cv_cancel' as never,
          runId: cancelled.runId as never,
          expectedCheckpointRevision: stateBeforeCancel.checkpointRevision,
          expectedOwner: owner,
          reason: 'user-cancelled',
          now: 2_040,
          audit: {
            action: 'run.cancel',
            actorId: scope.subjectId,
            at: 2_040,
            source: 'subject',
            reason: 'user-cancelled',
            kind: 'run.cancelled',
          },
        })
        if (!cancelResult.ok) throw new Error(cancelResult.failure.message)
        const finalized = await lifecycle.finalizeRun({
          scope,
          commandId: 'cmd_t5_cv_final' as never,
          runId: cancelled.runId as never,
          expectedCheckpointRevision: cancelResult.value.progress.checkpointRevision,
          expectedOwner: owner,
          outcome: 'cancelled',
          now: 2_050,
        })
        if (!finalized.ok) throw new Error(finalized.failure.message)
        const beforeBytes = (() => {
          const db = new DatabaseSync(cancelled.path, { readOnly: true })
          try {
            return JSON.stringify({
              run: db.prepare('SELECT status, answer, checkpoint_revision FROM runtime_runs WHERE id = ?').get(cancelled.runId),
              terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(cancelled.runId),
              call: db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').all(cancelled.runId),
              finished: db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(cancelled.runId),
            })
          } finally {
            db.close()
          }
        })()
        const verified = await verifyOnce(lifecycle, cancelled, port, 'cmd_t5_cv_verify', 2_060)
        expect(port.reads).toBe(1)
        expect(verified?.operation.conclusion).toBe('succeeded')
        const state = await stateOf(lifecycle, cancelled.runId)
        expect(state.status).toBe('cancelled')
        expect(state.calls[0]?.conclusion).toBe('unknown')
        const db = new DatabaseSync(cancelled.path, { readOnly: true })
        try {
          const run = db.prepare('SELECT status, answer FROM runtime_runs WHERE id = ?').get(cancelled.runId) as {
            status: string
            answer: string | null
          }
          expect(run.status).toBe('cancelled')
          expect(run.answer).toBeNull()
          const op = db.prepare('SELECT outcome_kind, outcome_outbound, outcome_retryable FROM runtime_operations WHERE id = ?').get(cancelled.operationId) as {
            outcome_kind: string
            outcome_outbound: number
            outcome_retryable: number | null
          }
          expect(op).toEqual({ outcome_kind: 'succeeded', outcome_outbound: 1, outcome_retryable: null })
          const afterBytes = JSON.stringify({
            run: db.prepare('SELECT status, answer, checkpoint_revision FROM runtime_runs WHERE id = ?').get(cancelled.runId),
            terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(cancelled.runId),
            call: db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').all(cancelled.runId),
            finished: db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(cancelled.runId),
          })
          expect(afterBytes).toBe(beforeBytes)
          const updated = db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'operation.updated'").get(cancelled.runId) as {
            count: number
          }
          expect(Number(updated.count)).toBeGreaterThanOrEqual(1)
          const lateClaim = await lifecycle.claimVerificationAttempt({
            scope,
            commandId: 'cmd_t5_cv_verify_again' as never,
            operationId: cancelled.operationId as never,
            dispatchId: 'dispatch_write_1' as never,
            capabilityRevision: '1' as never,
            verificationRevision: 'binding-write',
            expectedAttempts: 1,
            maxAttempts: 2,
            permissionRef: 'perm_read_1' as never,
            boundReadTarget: 'orders/7',
            deadline: 50_000,
            permissionValidUntil: 60_000,
            now: 2_070,
          })
          expect(lateClaim.ok).toBe(false)
          expect(port.reads).toBe(1)
        } finally {
          db.close()
        }
      } finally {
        reopened.close()
      }
    } finally {
      cancelled.store.close()
    }

    const badEvidence = await prepareApprovedWrite('t5-bad-evidence')
    try {
      let lifecycle = badEvidence.store.lifecycle!
      const base = dispatchInput(badEvidence, 'cmd_t5_be_consume', 2_010)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...base,
        verifyPlan: { ...base.verifyPlan, maxAttempts: 3 },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      badEvidence.store.close()
      const reopened = openLifecycleGovernedSqliteStore(badEvidence.path)
      try {
        lifecycle = reopened.lifecycle!
        await recordUnknown(lifecycle, badEvidence, 2_030)
        const badResults = [
          { matched: true, text: 'other/9:ok', attributed: true },
          { matched: true, text: '', attributed: true },
          { matched: true, text: 'orders/7:ok', attributed: false },
        ]
        for (let index = 0; index < badResults.length; index += 1) {
          const port = portOf(badResults[index]!)
          const verified = await verifyOnce(lifecycle, badEvidence, port, `cmd_t5_be_verify_${index}`, 2_040 + index * 10)
          expect(port.reads).toBe(1)
          expect(verified?.operation.conclusion).toBe('unknown')
        }
        const exhaustedPort = portOf({ matched: true, text: 'orders/7:ok', attributed: true })
        expect(await verifyOnce(lifecycle, badEvidence, exhaustedPort, 'cmd_t5_be_exhausted', 2_100)).toBeUndefined()
        expect(exhaustedPort.reads).toBe(0)
        const state = await stateOf(lifecycle, badEvidence.runId)
        expect(state.calls[0]?.conclusion).toBe('unknown')
        const db = new DatabaseSync(badEvidence.path, { readOnly: true })
        try {
          const row = db
            .prepare('SELECT COUNT(*) AS count, SUM(CASE WHEN conclusion = ? THEN 1 ELSE 0 END) AS unknown_count FROM runtime_lifecycle_verifications')
            .get('unknown') as { count: number; unknown_count: number }
          expect(Number(row.count)).toBe(3)
          expect(Number(row.unknown_count)).toBe(3)
        } finally {
          db.close()
        }
      } finally {
        reopened.close()
      }
    } finally {
      badEvidence.store.close()
    }
  })

  it('directed mutation: relaxing the consumed qualification exposes a duplicate synthetic write', async () => {
    const strict = await prepareApprovedWrite('t5-mutation-strict')
    try {
      const lifecycle = strict.store.lifecycle!
      let writes = 0
      for (const commandId of ['cmd_t5_mut_strict_1', 'cmd_t5_mut_strict_2']) {
        const consumed = await lifecycle.consumeWriteDispatch(dispatchInput(strict, commandId, 2_010))
        if (consumed.ok && consumed.value.isWinner && consumed.value.newlyConsumed) writes += 1
      }
      expect(writes).toBe(1)
    } finally {
      strict.store.close()
    }

    const relaxed = await prepareApprovedWrite('t5-mutation-relaxed')
    try {
      const real = relaxed.store.lifecycle!
      const facade = {
        ...real,
        consumeWriteDispatch: async (input: Parameters<GovernedLifecycle['consumeWriteDispatch']>[0]) => {
          const result = await real.consumeWriteDispatch(input)
          if (!result.ok) return result
          return { ok: true as const, value: { ...result.value, isWinner: result.value.isWinner || !result.value.newlyConsumed } }
        },
      }
      let writes = 0
      for (const commandId of ['cmd_t5_mut_relaxed_1', 'cmd_t5_mut_relaxed_2']) {
        const consumed = await facade.consumeWriteDispatch(dispatchInput(relaxed, commandId, 2_010))
        if (consumed.ok && consumed.value.isWinner) writes += 1
      }
      expect(writes).toBe(2)
    } finally {
      relaxed.store.close()
    }
  })

  it('context keeps only the committed formal prefix and excludes preview, forged, cross-actor and unpaired entries', async () => {
    const prepared = await prepareApprovedWrite('t5-context')
    try {
      const lifecycle = prepared.store.lifecycle!
      await consumeOnce(lifecycle, prepared, 'cmd_ctx_consume', 2_010)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const stateAfterConsume = stateResult.value
      const recorded = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_ctx_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
        expectedCheckpointRevision: stateAfterConsume.checkpointRevision,
        nextProgress: { checkpointRevision: stateAfterConsume.checkpointRevision + 1, eventSequence: 0 },
        now: 2_020,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
      await settleTailAndCommit(lifecycle, prepared, false, 'cmd_ctx_commit', 2_030)
      const beforeFinal = await stateOf(lifecycle, prepared.runId)
      const currentBody = await lifecycle.readModelContextBody({
        scope,
        runId: prepared.runId as never,
        conversationId: beforeFinal.conversationId as never,
        purpose: 'model-context',
        owner,
        checkpointRevision: beforeFinal.checkpointRevision,
      })
      if (!currentBody.ok) throw new Error(currentBody.failure.message)
      expect(currentBody.value.throughSequence).toBe(currentBody.value.lastSequence)
      expect(Array.isArray(currentBody.value.routes)).toBe(true)
      expect(currentBody.value.routes).toEqual([{ path: '/orders' }])
      const currentSerialized = JSON.stringify(currentBody.value.entries)
      expect(currentSerialized).toContain('hello')
      expect(currentSerialized).toContain('confirming write')
      expect(currentSerialized).toContain('操作完成。')
      expect(currentSerialized).not.toContain('FINAL_ANSWER_SENTINEL')
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_ctx_final' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: beforeFinal.checkpointRevision,
        expectedOwner: owner,
        outcome: 'completed',
        finalAnswer: 'FINAL_ANSWER_SENTINEL',
        now: 2_040,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const conversation = beforeFinal.conversationId
      const successorAccepted = await prepared.store.admission.acceptRun({
        scope,
        commandId: 'cmd_ctx_successor_admit' as never,
        target: { kind: 'existing-conversation', conversationId: conversation as never },
        text: 'hello successor',
        request: { requestDigest: 'f'.repeat(64) },
        now: 2_050,
        routes: [{ path: '/bills' }],
      })
      if (!successorAccepted.ok || successorAccepted.value.kind !== 'committed') throw new Error('successor admit failed')
      const successorRunId = successorAccepted.value.value.run.id as string
      const successorStateBeforeClaim = await stateOf(lifecycle, successorRunId)
      const successorOwner = { instanceId: 'inst_2', epoch: 1 }
      const successorClaim = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_ctx_successor_claim' as never,
        runId: successorRunId as never,
        expectedCheckpointRevision: successorStateBeforeClaim.checkpointRevision,
        owner: successorOwner,
        now: 2_051,
      })
      if (!successorClaim.ok) throw new Error(successorClaim.failure.message)
      const successorState = await stateOf(lifecycle, successorRunId)
      const db = new DatabaseSync(prepared.path)
      try {
        const now = '2026-12-24T00:00:10.000Z'
        const insert = db.prepare(
          `INSERT INTO runtime_session_entries
            (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text, assistant_text,
             assistant_tool_calls, tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error,
             system_revision, system_changed_sections)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        const maxSeq = Number(
          (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(conversation) as { seq: number }).seq
        )
        insert.run(
          'sentinel_preview',
          conversation,
          'actor_a',
          maxSeq + 1,
          'assistant_message',
          now,
          prepared.runId,
          null,
          'PREVIEW_SENTINEL',
          '[]',
          null,
          null,
          null,
          null,
          null,
          null,
          null
        )
        insert.run(
          'sentinel_forged_user',
          conversation,
          'actor_a',
          maxSeq + 2,
          'user_input',
          now,
          null,
          'FORGED_USER_SENTINEL',
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null
        )
        insert.run(
          'sentinel_cross_actor',
          conversation,
          'actor_b',
          maxSeq + 3,
          'user_input',
          now,
          prepared.runId,
          'CROSS_ACTOR_SENTINEL',
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null
        )
        insert.run(
          'sentinel_unpaired_tool',
          conversation,
          'actor_a',
          maxSeq + 4,
          'tool_result',
          now,
          prepared.runId,
          null,
          null,
          null,
          'op_forged',
          'succeeded',
          'UNPAIRED_TOOL_SENTINEL',
          0,
          0,
          null,
          null
        )
        insert.run(
          'sentinel_system',
          conversation,
          'actor_a',
          maxSeq + 5,
          'system_revision',
          now,
          prepared.runId,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          1,
          '[]'
        )
      } finally {
        db.close()
      }
      const successorBody = await lifecycle.readModelContextBody({
        scope,
        runId: successorRunId as never,
        conversationId: beforeFinal.conversationId as never,
        purpose: 'model-context',
        owner: successorOwner,
        checkpointRevision: successorState.checkpointRevision,
      })
      if (!successorBody.ok) throw new Error(successorBody.failure.message)
      expect(successorBody.value.throughSequence).toBe(5)
      expect(successorBody.value.throughSequence).toBe(successorBody.value.lastSequence)
      expect(successorBody.value.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5])
      expect(successorBody.value.entries.map((entry) => entry.kind)).toEqual([
        'user_input',
        'assistant_message',
        'tool_result',
        'assistant_message',
        'user_input',
      ])
      const answerEntries = successorBody.value.entries.filter((entry) => entry.assistantText === 'FINAL_ANSWER_SENTINEL')
      expect(answerEntries).toHaveLength(1)
      expect(answerEntries[0]?.assistantToolCalls).toBe('[]')
      expect(Array.isArray(successorBody.value.routes)).toBe(true)
      expect(successorBody.value.routes).toEqual([{ path: '/bills' }])
      const wrongOwnerContext = await lifecycle.readModelContextBody({
        scope,
        runId: successorRunId as never,
        conversationId: beforeFinal.conversationId as never,
        purpose: 'model-context',
        owner: { instanceId: 'other-instance', epoch: 99 },
        checkpointRevision: successorState.checkpointRevision,
      })
      expect(wrongOwnerContext.ok).toBe(false)
      if (!wrongOwnerContext.ok) expect(wrongOwnerContext.failure.kind).toBe('invalid-precondition')
      const serialized = JSON.stringify(successorBody.value.entries)
      expect(serialized).toContain('hello')
      expect(serialized).toContain('confirming write')
      expect(serialized).toContain('操作完成。')
      expect(serialized).toContain('FINAL_ANSWER_SENTINEL')
      for (const sentinel of ['PREVIEW_SENTINEL', 'FORGED_USER_SENTINEL', 'CROSS_ACTOR_SENTINEL', 'UNPAIRED_TOOL_SENTINEL']) {
        expect(serialized).not.toContain(sentinel)
      }
      expect(successorBody.value.entries.every((entry) => ['user_input', 'assistant_message', 'tool_result'].includes(entry.kind))).toBe(true)
    } finally {
      prepared.store.close()
    }
  })

  type ContextResult = Awaited<ReturnType<GovernedLifecycle['readModelContextBody']>>
  type ContextFailureKind = 'not-found' | 'invalid-precondition' | 'storage-failure'
  type ContextOwner = { readonly instanceId: string; readonly epoch: number }

  const contextDirectTables = [
    'runtime_session_entries',
    'runtime_events',
    'runtime_lifecycle_batches',
    'runtime_lifecycle_calls',
    'runtime_lifecycle_receipts',
    'runtime_lifecycle_terminals',
    'runtime_lifecycle_runs',
    'runtime_lifecycle_evidence_rules',
    'runtime_runs',
    'runtime_governance_run_admissions',
  ] as const

  const withDirectDb = (path: string, mutate: (db: DatabaseSync) => void): void => {
    const db = new DatabaseSync(path)
    const saved = db
      .prepare(
        `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL
         AND tbl_name IN (${contextDirectTables.map(() => '?').join(',')}) ORDER BY name`
      )
      .all(...contextDirectTables) as Array<{ name: string; sql: string }>
    try {
      for (const trigger of saved) db.exec(`DROP TRIGGER "${trigger.name}"`)
      db.exec('PRAGMA foreign_keys = OFF')
      mutate(db)
    } catch (error) {
      db.close()
      throw error
    }
    try {
      for (const trigger of saved) db.exec(trigger.sql)
      db.exec('PRAGMA foreign_keys = ON')
      const restored = db
        .prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL
           AND tbl_name IN (${contextDirectTables.map(() => '?').join(',')}) ORDER BY name`
        )
        .all(...contextDirectTables) as Array<{ name: string; sql: string }>
      if (JSON.stringify(restored) !== JSON.stringify(saved)) throw new Error('context trigger restore mismatch')
    } finally {
      db.close()
    }
  }

  const conversationOf = (path: string, runId: string): string => {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return (db.prepare('SELECT conversation_id FROM runtime_governance_run_admissions WHERE run_id = ?').get(runId) as { conversation_id: string })
        .conversation_id
    } finally {
      db.close()
    }
  }

  const readContext = (
    lifecycle: GovernedLifecycle,
    runId: string,
    conversationId: string,
    ownerValue: ContextOwner,
    checkpointRevision: number
  ): Promise<ContextResult> =>
    lifecycle.readModelContextBody({
      scope,
      runId: runId as never,
      conversationId: conversationId as never,
      purpose: 'model-context',
      attemptId: 'attempt_12a_context' as never,
      owner: ownerValue,
      checkpointRevision: checkpointRevision as never,
    })

  const expectContextFailure = async (
    path: string,
    read: () => Promise<ContextResult>,
    kind: ContextFailureKind = 'storage-failure'
  ): Promise<ContextResult> => {
    const before = fullDbDump(path)
    const result = await read()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.failure.kind).toBe(kind)
    expect(fullDbDump(path)).toBe(before)
    return result
  }

  const readContextOnPath = async (
    path: string,
    runId: string,
    conversationId: string,
    ownerValue: ContextOwner,
    checkpointRevision: number
  ): Promise<ContextResult> => {
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      return await readContext(store.lifecycle!, runId, conversationId, ownerValue, checkpointRevision)
    } finally {
      store.close()
    }
  }

  const admitContextRun = async (
    store: GovernedStore,
    commandId: string,
    text: string,
    target: { readonly kind: 'new-conversation'; readonly title: string } | { readonly kind: 'existing-conversation'; readonly conversationId: string },
    routes: readonly { readonly path: string }[] = [{ path: '/orders' }]
  ): Promise<{ readonly runId: string; readonly conversationId: string }> => {
    const accepted = await store.admission.acceptRun({
      scope,
      commandId: commandId as never,
      target: target as never,
      text,
      request: { requestDigest: 'a'.repeat(64) },
      now: 1_000,
      routes: routes as never,
    })
    if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('context admit failed')
    return { runId: accepted.value.value.run.id as string, conversationId: accepted.value.value.conversation.id as string }
  }

  const claimContextRun = async (
    lifecycle: GovernedLifecycle,
    runId: string,
    ownerValue: ContextOwner,
    expectedCheckpointRevision: number,
    commandId: string,
    now = 2_000
  ) => {
    const claimed = await lifecycle.claimRun({
      scope,
      commandId: commandId as never,
      runId: runId as never,
      expectedCheckpointRevision,
      owner: ownerValue,
      now,
    })
    if (!claimed.ok) throw new Error(claimed.failure.message)
    return stateOf(lifecycle, runId)
  }

  const commitOrdinaryTurn = async (
    lifecycle: GovernedLifecycle,
    runId: string,
    ownerValue: ContextOwner,
    prefix: string,
    assistantText: string,
    resultText: string,
    now: number
  ): Promise<{
    readonly assistantEntryId: string
    readonly batchId: string
    readonly operationId: string
    readonly toolCallId: string
  }> => {
    const beforePlan = await stateOf(lifecycle, runId)
    const operationId = `op_${prefix}`
    const batchId = `batch_${prefix}`
    const toolCallId = `call_${prefix}`
    const assistantEntryId = `entry_${prefix}`
    const planned = await lifecycle.recordBatchPlan({
      scope,
      commandId: `cmd_plan_${prefix}` as never,
      runId: runId as never,
      owner: ownerValue,
      expectedCheckpointRevision: beforePlan.checkpointRevision,
      now,
      batchId: batchId as never,
      assistantEntryId,
      assistantText,
      capsetRef: 'lifecycle',
      plannedAt: now,
      calls: [
        {
          toolCallId,
          operationId: operationId as never,
          toolName: 'orders.read',
          toolKind: 'business.query',
          riskLevel: 'R1',
          inputRevision: 1,
          evidenceRule: { kind: 'operation-result' },
          argsSummary: '{"tool":"orders.read"}',
          argsDigest: 'b'.repeat(64),
          executionArgs: '{"id":"7"}',
          capabilityRef: 'cap.read',
          capabilityRevision: '1' as never,
          bindingRevision: `binding_${prefix}`,
          actualAction: 'read',
          actualTarget: 'orders/7',
          wait: null,
        },
      ],
      initialWait: null,
    })
    if (!planned.ok) throw new Error(planned.failure.message)
    const afterPlan = await stateOf(lifecycle, runId)
    const recorded = await lifecycle.recordOrdinaryResult({
      scope,
      commandId: `cmd_result_${prefix}` as never,
      runId: runId as never,
      owner: ownerValue,
      expectedCheckpointRevision: afterPlan.checkpointRevision,
      nextProgress: { checkpointRevision: afterPlan.checkpointRevision + 1, eventSequence: 0 },
      operationId: operationId as never,
      attemptId: `attempt_${prefix}` as never,
      batchId: batchId as never,
      batchAutoAllowed: true,
      resultDigest: 'c'.repeat(64) as never,
      conclusion: 'succeeded',
      resultText,
      isError: false,
      truncated: false,
      inputRevision: 1,
      capabilityRevision: '1' as never,
      bindingRevision: `binding_${prefix}`,
      now: now + 1,
    })
    if (!recorded.ok) throw new Error(recorded.failure.message)
    const afterResult = await stateOf(lifecycle, runId)
    const resultRef = afterResult.calls.find((call) => call.operationId === (operationId as never))?.resultRef
    if (resultRef === undefined) throw new Error('missing result ref')
    const committed = await lifecycle.commitTurn({
      scope,
      commandId: `cmd_commit_${prefix}` as never,
      runId: runId as never,
      owner: ownerValue,
      expectedProgress: { checkpointRevision: afterResult.checkpointRevision, eventSequence: afterResult.eventSequence },
      expectedCheckpointRevision: afterResult.checkpointRevision,
      batchId: batchId as never,
      assistant: {
        messageId: assistantEntryId,
        toolCallIds: [toolCallId],
        contentDigest: createHash('sha256').update(assistantText).digest('hex') as never,
        createdAt: now + 2,
      },
      results: [
        {
          toolCallId,
          operationId: operationId as never,
          resultRef: resultRef as never,
          conclusion: 'succeeded',
          committedAt: now + 2,
        },
      ],
      completion: 'tool-turn',
      nextProgress: { checkpointRevision: afterResult.checkpointRevision + 1, eventSequence: 0 },
      now: now + 2,
    })
    if (!committed.ok) throw new Error(committed.failure.message)
    return { assistantEntryId, batchId, operationId, toolCallId }
  }

  const makeCommittedOpenRun = async (prefix: string, assistantText = 'CONTEXT_ASSISTANT', resultText = 'CONTEXT_TOOL') => {
    const path = tempDbPath(prefix)
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    const lifecycle = store.lifecycle!
    const ownerValue = { instanceId: 'inst_1', epoch: 1 }
    const admitted = await admitContextRun(store, `cmd_admit_${prefix}`, 'hello', { kind: 'new-conversation', title: prefix })
    await claimContextRun(lifecycle, admitted.runId, ownerValue, 1, `cmd_claim_${prefix}`, 2_000)
    const turn = await commitOrdinaryTurn(lifecycle, admitted.runId, ownerValue, prefix, assistantText, resultText, 2_001)
    const state = await stateOf(lifecycle, admitted.runId)
    return {
      path,
      store,
      lifecycle,
      runId: admitted.runId,
      conversationId: admitted.conversationId,
      owner: ownerValue,
      checkpointRevision: state.checkpointRevision,
      turn,
    }
  }

  const makeTwoRunFixture = async (prefix: string) => {
    const path = tempDbPath(prefix)
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    const lifecycle = store.lifecycle!
    const first = await admitContextRun(store, `cmd_${prefix}_admit_a`, 'EARLY_RUN_INPUT', {
      kind: 'new-conversation',
      title: prefix,
    })
    const firstOwner = { instanceId: 'inst_1', epoch: 1 }
    await claimContextRun(lifecycle, first.runId, firstOwner, 1, `cmd_${prefix}_claim_a`, 2_000)
    const finalized = await lifecycle.finalizeRun({
      scope,
      commandId: `cmd_${prefix}_finalize_a` as never,
      runId: first.runId as never,
      expectedCheckpointRevision: 1,
      expectedOwner: firstOwner,
      outcome: 'completed',
      finalAnswer: 'EARLY_ANSWER',
      now: 2_001,
    })
    if (!finalized.ok) throw new Error(finalized.failure.message)
    const second = await admitContextRun(
      store,
      `cmd_${prefix}_admit_b`,
      'CURRENT_INPUT',
      { kind: 'existing-conversation', conversationId: first.conversationId },
      [{ path: '/orders' }]
    )
    const secondOwner = { instanceId: 'inst_2', epoch: 1 }
    const secondState = await claimContextRun(lifecycle, second.runId, secondOwner, 1, `cmd_${prefix}_claim_b`, 3_000)
    return {
      path,
      store,
      lifecycle,
      conversationId: first.conversationId,
      firstRunId: first.runId,
      secondRunId: second.runId,
      firstOwner,
      secondOwner,
      secondCheckpointRevision: secondState.checkpointRevision,
    }
  }

  const makeTerminalBatchFixture = async (prefix: string, finalAnswer?: string, withTail = false) => {
    const prepared = await prepareApprovedWrite(prefix, withTail)
    const lifecycle = prepared.store.lifecycle!
    await consumeOnce(lifecycle, prepared, `cmd_${prefix}_consume`, 2_010)
    const afterConsume = await stateOf(lifecycle, prepared.runId)
    const recorded = await lifecycle.recordWriteOutcome({
      scope,
      commandId: `cmd_${prefix}_outcome` as never,
      dispatchId: 'dispatch_write_1' as never,
      outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
      expectedCheckpointRevision: afterConsume.checkpointRevision,
      nextProgress: { checkpointRevision: afterConsume.checkpointRevision + 1, eventSequence: 0 },
      now: 2_020,
      inputRevision: 1,
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write',
    })
    if (!recorded.ok) throw new Error(recorded.failure.message)
    await settleTailAndCommit(lifecycle, prepared, withTail, `cmd_${prefix}_commit`, 2_030)
    const beforeFinal = await stateOf(lifecycle, prepared.runId)
    const finalized = await lifecycle.finalizeRun({
      scope,
      commandId: `cmd_${prefix}_finalize` as never,
      runId: prepared.runId as never,
      expectedCheckpointRevision: beforeFinal.checkpointRevision,
      expectedOwner: owner,
      outcome: 'completed',
      ...(finalAnswer === undefined ? {} : { finalAnswer }),
      now: 2_040,
    })
    if (!finalized.ok) throw new Error(finalized.failure.message)
    const conversationId = conversationOf(prepared.path, prepared.runId)
    const successorOwner = { instanceId: 'inst_2', epoch: 1 }
    const successor = await admitContextRun(
      prepared.store,
      `cmd_${prefix}_successor_admit`,
      'SUCCESSOR_INPUT',
      { kind: 'existing-conversation', conversationId },
      [{ path: '/orders' }]
    )
    const successorState = await claimContextRun(lifecycle, successor.runId, successorOwner, 1, `cmd_${prefix}_successor_claim`, 2_050)
    const db = new DatabaseSync(prepared.path, { readOnly: true })
    let answerEntryId: string | null
    let firstUserInputId: string
    let firstToolResultId: string
    try {
      const terminal = db.prepare('SELECT answer_entry_id FROM runtime_lifecycle_terminals WHERE run_id = ?').get(prepared.runId) as
        { answer_entry_id: string | null } | undefined
      answerEntryId = terminal?.answer_entry_id ?? null
      firstUserInputId = (
        db.prepare("SELECT id FROM runtime_session_entries WHERE run_id = ? AND kind = 'user_input' ORDER BY seq ASC LIMIT 1").get(prepared.runId) as {
          id: string
        }
      ).id
      firstToolResultId = (
        db.prepare("SELECT id FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' ORDER BY seq ASC LIMIT 1").get(prepared.runId) as {
          id: string
        }
      ).id
    } finally {
      db.close()
    }
    const info = {
      path: prepared.path,
      conversationId,
      firstRunId: prepared.runId,
      successorRunId: successor.runId,
      successorOwner,
      successorCheckpointRevision: successorState.checkpointRevision,
      answerEntryId,
      batchAssistantId: 'entry_write_1',
      batchId: 'batch_write_1',
      firstOperationId: 'op_write_1',
      firstToolResultId,
      firstUserInputId,
    }
    prepared.store.close()
    return info
  }

  const makeTailCommittedOpenRun = async (prefix: string) => {
    const prepared = await prepareApprovedWrite(prefix, true)
    const lifecycle = prepared.store.lifecycle!
    await consumeOnce(lifecycle, prepared, `cmd_${prefix}_consume`, 2_010)
    const afterConsume = await stateOf(lifecycle, prepared.runId)
    const recorded = await lifecycle.recordWriteOutcome({
      scope,
      commandId: `cmd_${prefix}_outcome` as never,
      dispatchId: 'dispatch_write_1' as never,
      outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
      expectedCheckpointRevision: afterConsume.checkpointRevision,
      nextProgress: { checkpointRevision: afterConsume.checkpointRevision + 1, eventSequence: 0 },
      now: 2_020,
      inputRevision: 1,
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write',
    })
    if (!recorded.ok) throw new Error(recorded.failure.message)
    await settleTailAndCommit(lifecycle, prepared, true, `cmd_${prefix}_commit`, 2_030)
    const state = await stateOf(lifecycle, prepared.runId)
    return {
      path: prepared.path,
      store: prepared.store,
      lifecycle,
      runId: prepared.runId,
      conversationId: conversationOf(prepared.path, prepared.runId),
      owner,
      checkpointRevision: state.checkpointRevision,
    }
  }

  const copyContextDb = (sourcePath: string, prefix: string): string => {
    const path = tempDbPath(prefix)
    copyFileSync(sourcePath, path)
    return path
  }

  const claimRunBehindActive = async (
    path: string,
    lifecycle: GovernedLifecycle,
    activeRunIds: readonly string[],
    runId: string,
    ownerValue: ContextOwner,
    expectedCheckpointRevision: number,
    commandId: string,
    now = 3_000
  ) => {
    const previousRows = activeRunIds.map((activeRunId) => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return {
          runId: activeRunId,
          row: db.prepare('SELECT status, ended_at FROM runtime_runs WHERE id = ?').get(activeRunId) as {
            status: string
            ended_at: string | null
          },
        }
      } finally {
        db.close()
      }
    })
    withDirectDb(path, (db) => {
      for (const activeRunId of activeRunIds) {
        db.prepare("UPDATE runtime_runs SET status = 'completed', ended_at = ? WHERE id = ?").run('2026-12-24T00:00:59.000Z', activeRunId)
      }
    })
    try {
      return await claimContextRun(lifecycle, runId, ownerValue, expectedCheckpointRevision, commandId, now)
    } finally {
      withDirectDb(path, (db) => {
        for (const item of previousRows) {
          db.prepare('UPDATE runtime_runs SET status = ?, ended_at = ? WHERE id = ?').run(item.row.status, item.row.ended_at, item.runId)
        }
      })
    }
  }

  const expectMutatedContextFailure = async (
    sourcePath: string,
    prefix: string | undefined,
    mutate: (db: DatabaseSync) => void,
    runId: string,
    conversationId: string,
    ownerValue: ContextOwner,
    checkpointRevision: number
  ): Promise<void> => {
    const path = prefix === undefined ? sourcePath : copyContextDb(sourcePath, prefix)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      withDirectDb(path, mutate)
      await expectContextFailure(path, () => readContext(store.lifecycle!, runId, conversationId, ownerValue, checkpointRevision))
    } finally {
      store.close()
    }
  }

  const runSingleCallCorruption = async (
    prefix: string,
    mutate: (db: DatabaseSync, fixture: Awaited<ReturnType<typeof makeCommittedOpenRun>>) => void
  ): Promise<void> => {
    const fixture = await makeCommittedOpenRun(prefix, 'T7_ASSISTANT', 'T7_TOOL')
    try {
      withDirectDb(fixture.path, (db) => mutate(db, fixture))
      await expectContextFailure(fixture.path, () =>
        readContext(fixture.lifecycle, fixture.runId, fixture.conversationId, fixture.owner, fixture.checkpointRevision)
      )
    } finally {
      fixture.store.close()
    }
  }

  it('12a context enforces owner/checkpoint lease and same-shape not-found for wrong scope or conversation', async () => {
    const prepared = await prepareApprovedWrite('12a-lease')
    try {
      const lifecycle = prepared.store.lifecycle!
      const conversationId = conversationOf(prepared.path, prepared.runId)
      const state = await stateOf(lifecycle, prepared.runId)
      const validOwner = state.owner ?? owner
      const beforeOk = fullDbDump(prepared.path)
      const okBody = await readContext(lifecycle, prepared.runId, conversationId, validOwner, state.checkpointRevision)
      expect(okBody.ok).toBe(true)
      if (okBody.ok) {
        expect(okBody.value.entries.map((entry) => entry.seq)).toEqual([1])
        expect(okBody.value.entries.map((entry) => entry.kind)).toEqual(['user_input'])
        expect(okBody.value.entries[0]?.userText).toBe('hello')
        expect(okBody.value.throughSequence).toBe(1)
        expect(okBody.value.lastSequence).toBe(1)
        expect(okBody.value.routes).toEqual([{ path: '/orders' }])
      }
      expect(fullDbDump(prepared.path)).toBe(beforeOk)
      await expectContextFailure(
        prepared.path,
        () =>
          lifecycle.readModelContextBody({
            scope,
            runId: prepared.runId as never,
            conversationId: conversationId as never,
            purpose: 'model-context',
            checkpointRevision: state.checkpointRevision,
          }),
        'invalid-precondition'
      )
      await expectContextFailure(
        prepared.path,
        () =>
          lifecycle.readModelContextBody({
            scope,
            runId: prepared.runId as never,
            conversationId: conversationId as never,
            purpose: 'model-context',
            owner: validOwner,
          }),
        'invalid-precondition'
      )
      await expectContextFailure(
        prepared.path,
        () =>
          lifecycle.readModelContextBody({
            scope,
            runId: prepared.runId as never,
            conversationId: conversationId as never,
            purpose: 'model-context',
          }),
        'invalid-precondition'
      )
      for (const badOwner of [
        { instanceId: 'other-instance', epoch: validOwner.epoch },
        { instanceId: validOwner.instanceId, epoch: validOwner.epoch + 1 },
      ]) {
        await expectContextFailure(
          prepared.path,
          () => readContext(lifecycle, prepared.runId, conversationId, badOwner, state.checkpointRevision),
          'invalid-precondition'
        )
      }
      await expectContextFailure(
        prepared.path,
        () => readContext(lifecycle, prepared.runId, conversationId, validOwner, state.checkpointRevision + 1),
        'invalid-precondition'
      )
      const other = await admitContextRun(prepared.store, 'cmd_12a_other_conv', 'other', {
        kind: 'new-conversation',
        title: 'Other',
      })
      const wrongConversation = await expectContextFailure(
        prepared.path,
        () => readContext(lifecycle, prepared.runId, 'conv_missing_12a', validOwner, state.checkpointRevision),
        'not-found'
      )
      const wrongConversationOther = await expectContextFailure(
        prepared.path,
        () => readContext(lifecycle, prepared.runId, other.conversationId, validOwner, state.checkpointRevision),
        'not-found'
      )
      const wrongScope = await expectContextFailure(
        prepared.path,
        () =>
          lifecycle.readModelContextBody({
            scope: { subjectId: 'subject_b' as never, domainId: 'domain_a' as never },
            runId: prepared.runId as never,
            conversationId: conversationId as never,
            purpose: 'model-context',
            owner: validOwner,
            checkpointRevision: state.checkpointRevision,
          }),
        'not-found'
      )
      const invisibleRun = await expectContextFailure(
        prepared.path,
        () =>
          lifecycle.readModelContextBody({
            scope,
            runId: 'run_missing_12a' as never,
            conversationId: conversationId as never,
            purpose: 'model-context',
            owner: validOwner,
            checkpointRevision: state.checkpointRevision,
          }),
        'not-found'
      )
      for (const result of [wrongConversation, wrongConversationOther, wrongScope, invisibleRun]) {
        if (!result.ok) expect(result.failure).toEqual({ kind: 'not-found', message: 'run not found' })
      }
    } finally {
      prepared.store.close()
    }
    const conflict = await prepareApprovedWrite('12a-lease-conflict')
    try {
      const conflictConversation = conversationOf(conflict.path, conflict.runId)
      const conflictState = await stateOf(conflict.store.lifecycle!, conflict.runId)
      withDirectDb(conflict.path, (db) => {
        db.prepare("UPDATE runtime_runs SET conversation_id = 'conv_conflict_12a' WHERE id = ?").run(conflict.runId)
      })
      await expectContextFailure(conflict.path, () =>
        readContext(conflict.store.lifecycle!, conflict.runId, conflictConversation, conflictState.owner ?? owner, conflictState.checkpointRevision)
      )
    } finally {
      conflict.store.close()
    }
    const oldPath = tempDbPath('12a-lease-final-old')
    seedLifecycle(oldPath)
    const oldStore = openLifecycleGovernedSqliteStore(oldPath)
    try {
      const lifecycle = oldStore.lifecycle!
      const oldOwner = { instanceId: 'inst_1', epoch: 1 }
      const oldRun = await admitContextRun(oldStore, 'cmd_12a_old_admit', 'old input', {
        kind: 'new-conversation',
        title: 'Old',
      })
      await claimContextRun(lifecycle, oldRun.runId, oldOwner, 1, 'cmd_12a_old_claim', 2_000)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_12a_old_final' as never,
        runId: oldRun.runId as never,
        expectedCheckpointRevision: 1,
        expectedOwner: oldOwner,
        outcome: 'completed',
        finalAnswer: 'OLD_ANSWER',
        now: 2_010,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const oldState = await stateOf(lifecycle, oldRun.runId)
      await expectContextFailure(
        oldPath,
        () => readContext(lifecycle, oldRun.runId, oldRun.conversationId, oldOwner, oldState.checkpointRevision),
        'invalid-precondition'
      )
    } finally {
      oldStore.close()
    }
  }, 30_000)

  it('12a context re-claim and P growth invalidate stale leases and extend the prefix without writes', async () => {
    const path = tempDbPath('12a-t2-reclaim')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const admitted = await admitContextRun(store, 'cmd_12a_t2_admit', 'hello', {
        kind: 'new-conversation',
        title: 'T2',
      })
      const ownerOne = { instanceId: 'inst_1', epoch: 1 }
      const ownerTwo = { instanceId: 'inst_2', epoch: 2 }
      await claimContextRun(lifecycle, admitted.runId, ownerOne, 1, 'cmd_12a_t2_claim_1', 2_000)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_12a_t2_plan' as never,
        runId: admitted.runId as never,
        owner: ownerOne,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_12a_t2' as never,
        assistantEntryId: 'entry_12a_t2',
        assistantText: 'reading',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_12a_t2',
            operationId: 'op_12a_t2' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"7"}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding_12a_t2',
            actualAction: 'read',
            actualTarget: 'orders/7',
            wait: null,
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      const released = await lifecycle.releaseRun({
        scope,
        commandId: 'cmd_12a_t2_release' as never,
        runId: admitted.runId as never,
        expectedCheckpointRevision: 2,
        owner: ownerOne,
        now: 2_002,
      })
      if (!released.ok) throw new Error(released.failure.message)
      await claimContextRun(lifecycle, admitted.runId, ownerTwo, 2, 'cmd_12a_t2_claim_2', 2_003)
      const recorded = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_12a_t2_result' as never,
        runId: admitted.runId as never,
        owner: ownerTwo,
        expectedCheckpointRevision: 2,
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        operationId: 'op_12a_t2' as never,
        attemptId: 'attempt_12a_t2' as never,
        batchId: 'batch_12a_t2' as never,
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'T2_TOOL',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding_12a_t2',
        now: 2_004,
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
      const afterResult = await stateOf(lifecycle, admitted.runId)
      const resultRef = afterResult.calls.find((call) => call.operationId === ('op_12a_t2' as never))?.resultRef
      if (resultRef === undefined) throw new Error('missing T2 result ref')
      const committed = await lifecycle.commitTurn({
        scope,
        commandId: 'cmd_12a_t2_commit' as never,
        runId: admitted.runId as never,
        owner: ownerTwo,
        expectedProgress: { checkpointRevision: afterResult.checkpointRevision, eventSequence: afterResult.eventSequence },
        expectedCheckpointRevision: afterResult.checkpointRevision,
        batchId: 'batch_12a_t2' as never,
        assistant: {
          messageId: 'entry_12a_t2',
          toolCallIds: ['call_12a_t2'],
          contentDigest: createHash('sha256').update('reading').digest('hex') as never,
          createdAt: 2_005,
        },
        results: [
          {
            toolCallId: 'call_12a_t2',
            operationId: 'op_12a_t2' as never,
            resultRef: resultRef as never,
            conclusion: 'succeeded',
            committedAt: 2_005,
          },
        ],
        completion: 'tool-turn',
        nextProgress: { checkpointRevision: 4, eventSequence: 0 },
        now: 2_005,
      })
      if (!committed.ok) throw new Error(committed.failure.message)
      const state = await stateOf(lifecycle, admitted.runId)
      const before = fullDbDump(path)
      const body = await readContext(lifecycle, admitted.runId, admitted.conversationId, ownerTwo, state.checkpointRevision)
      expect(body.ok).toBe(true)
      if (body.ok) {
        expect(body.value.entries.map((entry) => entry.seq)).toEqual([1, 2, 3])
        expect(body.value.entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
        expect(body.value.throughSequence).toBe(3)
        expect(body.value.lastSequence).toBe(3)
      }
      expect(fullDbDump(path)).toBe(before)
      await expectContextFailure(
        path,
        () => readContext(lifecycle, admitted.runId, admitted.conversationId, ownerOne, state.checkpointRevision),
        'invalid-precondition'
      )
      await expectContextFailure(path, () => readContext(lifecycle, admitted.runId, admitted.conversationId, ownerTwo, 2), 'invalid-precondition')
    } finally {
      store.close()
    }
  }, 30_000)

  it('12a context excludes later admitted and unadmitted runs and future bad tails for every source', async () => {
    const path = tempDbPath('12a-t3-prefix')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const current = await admitContextRun(store, 'cmd_12a_t3_current_admit', 'CURRENT_USER_INPUT', {
        kind: 'new-conversation',
        title: 'T3',
      })
      const currentOwner = { instanceId: 'inst_1', epoch: 1 }
      await claimContextRun(lifecycle, current.runId, currentOwner, 1, 'cmd_12a_t3_current_claim', 2_000)
      await commitOrdinaryTurn(lifecycle, current.runId, currentOwner, 't3_current', 'CURRENT_ASSISTANT', 'CURRENT_TOOL', 2_001)
      const laterValid = await admitContextRun(
        store,
        'cmd_12a_t3_later_valid_admit',
        'LATER_USER_INPUT',
        { kind: 'existing-conversation', conversationId: current.conversationId },
        [{ path: '/orders' }]
      )
      const laterOwner = { instanceId: 'inst_2', epoch: 1 }
      await claimRunBehindActive(path, lifecycle, [current.runId], laterValid.runId, laterOwner, 1, 'cmd_12a_t3_later_valid_claim', 3_000)
      await commitOrdinaryTurn(lifecycle, laterValid.runId, laterOwner, 't3_later', 'LATER_ASSISTANT', 'LATER_TOOL', 3_001)
      const laterBad = await admitContextRun(
        store,
        'cmd_12a_t3_later_bad_admit',
        'LATER_BAD_INPUT',
        { kind: 'existing-conversation', conversationId: current.conversationId },
        [{ path: '/orders' }]
      )
      const laterBadOwner = { instanceId: 'inst_4', epoch: 1 }
      await claimRunBehindActive(path, lifecycle, [current.runId, laterValid.runId], laterBad.runId, laterBadOwner, 1, 'cmd_12a_t3_later_bad_claim', 4_000)
      await commitOrdinaryTurn(lifecycle, laterBad.runId, laterBadOwner, 't3_later_bad', 'LATER_BAD_ASSISTANT', 'LATER_BAD_TOOL', 4_001)
      const laterBadState = await stateOf(lifecycle, laterBad.runId)
      const laterTerminal = await admitContextRun(
        store,
        'cmd_12a_t3_later_terminal_admit',
        'LATER_TERMINAL_INPUT',
        { kind: 'existing-conversation', conversationId: current.conversationId },
        [{ path: '/orders' }]
      )
      const laterTerminalOwner = { instanceId: 'inst_3', epoch: 1 }
      await claimRunBehindActive(
        path,
        lifecycle,
        [current.runId, laterValid.runId, laterBad.runId],
        laterTerminal.runId,
        laterTerminalOwner,
        1,
        'cmd_12a_t3_later_terminal_claim',
        5_000
      )
      const terminalFinalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_12a_t3_later_terminal_final' as never,
        runId: laterTerminal.runId as never,
        expectedCheckpointRevision: 1,
        expectedOwner: laterTerminalOwner,
        outcome: 'completed',
        finalAnswer: 'LATER_ANSWER',
        now: 5_001,
      })
      if (!terminalFinalized.ok) throw new Error(terminalFinalized.failure.message)
      withDirectDb(path, (db) => {
        db.prepare('DELETE FROM runtime_session_entries WHERE run_id = ? AND id = ?').run(laterBad.runId, 'entry_t3_later_bad')
        const maxSeq = Number(
          (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(current.conversationId) as { seq: number }).seq
        )
        const now = '2026-12-24T00:00:20.000Z'
        db.prepare(
          `INSERT INTO runtime_runs
             (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at)
           VALUES (?, NULL, ?, 'queued', 0, NULL, 1, ?, ?)`
        ).run('run_12a_unadmitted', 'subject_a', now, now)
        const insertEntry = db.prepare(
          `INSERT INTO runtime_session_entries
             (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text, assistant_text,
              assistant_tool_calls, tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        insertEntry.run(
          'entry_12a_unadmitted_user',
          current.conversationId,
          'subject_a',
          maxSeq + 1,
          'user_input',
          now,
          'run_12a_unadmitted',
          'UNADMITTED_USER_INPUT',
          null,
          null,
          null,
          null,
          null,
          null,
          null
        )
        insertEntry.run(
          'entry_12a_unadmitted_assistant',
          current.conversationId,
          'subject_a',
          maxSeq + 2,
          'assistant_message',
          now,
          'run_12a_unadmitted',
          null,
          'UNADMITTED_ASSISTANT',
          '[]',
          null,
          null,
          null,
          null,
          null
        )
        insertEntry.run(
          'entry_12a_unadmitted_tool',
          current.conversationId,
          'subject_a',
          maxSeq + 3,
          'tool_result',
          now,
          'run_12a_unadmitted',
          null,
          null,
          null,
          'op_unadmitted',
          'succeeded',
          'UNADMITTED_TOOL',
          0,
          0
        )
        insertEntry.run(
          'entry_12a_unadmitted_answer',
          current.conversationId,
          'subject_a',
          maxSeq + 4,
          'assistant_message',
          now,
          'run_12a_unadmitted',
          null,
          'UNADMITTED_ANSWER',
          '[]',
          null,
          null,
          null,
          null,
          null
        )
        insertEntry.run(
          'entry_12a_unattached',
          current.conversationId,
          'subject_a',
          maxSeq + 5,
          'user_input',
          now,
          null,
          'UNATTACHED_SENTINEL',
          null,
          null,
          null,
          null,
          null,
          null,
          null
        )
      })
      const currentState = await stateOf(lifecycle, current.runId)
      const before = fullDbDump(path)
      const body = await readContext(lifecycle, current.runId, current.conversationId, currentOwner, currentState.checkpointRevision)
      expect(body.ok).toBe(true)
      if (body.ok) {
        const serialized = JSON.stringify(body.value.entries)
        for (const sentinel of [
          'LATER_USER_INPUT',
          'LATER_ASSISTANT',
          'LATER_TOOL',
          'LATER_ANSWER',
          'LATER_BAD_INPUT',
          'UNADMITTED_USER_INPUT',
          'UNADMITTED_ASSISTANT',
          'UNADMITTED_TOOL',
          'UNADMITTED_ANSWER',
          'UNATTACHED_SENTINEL',
        ]) {
          expect(serialized).not.toContain(sentinel)
        }
        expect(body.value.entries.map((entry) => entry.seq)).toEqual([1, 2, 3])
        expect(body.value.entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
        expect(body.value.entries.map((entry) => entry.userText ?? entry.assistantText ?? entry.toolText)).toEqual([
          'CURRENT_USER_INPUT',
          'CURRENT_ASSISTANT',
          'CURRENT_TOOL',
        ])
        expect(body.value.throughSequence).toBe(3)
        expect(body.value.lastSequence).toBe(3)
        expect(body.value.routes).toEqual([{ path: '/orders' }])
      }
      expect(fullDbDump(path)).toBe(before)
      await expectContextFailure(path, () => readContext(lifecycle, laterBad.runId, current.conversationId, laterBadOwner, laterBadState.checkpointRevision))
    } finally {
      store.close()
    }
  }, 30_000)

  it('12a context binds every source to the admitted actor and admission prefix', async () => {
    const forwarded = await makeTerminalBatchFixture('12a-t4', 'CROSS_ACTOR_SENTINEL')
    const forwardedStore = openLifecycleGovernedSqliteStore(forwarded.path)
    try {
      withDirectDb(forwarded.path, (db) => {
        db.prepare("UPDATE runtime_runs SET actor_id = 'actor_b' WHERE id = ?").run(forwarded.firstRunId)
        db.prepare("UPDATE runtime_operations SET actor_id = 'actor_b' WHERE run_id = ?").run(forwarded.firstRunId)
        db.prepare("UPDATE runtime_session_entries SET actor_id = 'actor_b' WHERE run_id = ?").run(forwarded.firstRunId)
        db.prepare("UPDATE runtime_session_entries SET user_text = 'CROSS_ACTOR_SENTINEL' WHERE run_id = ? AND kind = 'user_input'").run(forwarded.firstRunId)
        db.prepare('DELETE FROM runtime_session_entries WHERE run_id = ? AND id = ?').run(forwarded.firstRunId, forwarded.batchAssistantId)
        const maxSeq = Number(
          (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(forwarded.conversationId) as { seq: number }).seq
        )
        db.prepare(
          `INSERT INTO runtime_runs
             (id, conversation_id, actor_id, status, last_event_seq, checkpoint_phase, checkpoint_revision, created_at, updated_at)
           VALUES (?, NULL, 'actor_b', 'queued', 0, NULL, 1, ?, ?)`
        ).run('run_12a_unadmitted_cross', '2026-12-24T00:00:30.000Z', '2026-12-24T00:00:30.000Z')
        db.prepare(
          `INSERT INTO runtime_session_entries
             (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
           VALUES (?, ?, 'actor_b', ?, 'user_input', ?, ?, ?)`
        ).run(
          'entry_12a_unadmitted_cross',
          forwarded.conversationId,
          maxSeq + 1,
          '2026-12-24T00:00:31.000Z',
          'run_12a_unadmitted_cross',
          'UNADMITTED_CROSS_ACTOR_SENTINEL'
        )
      })
      const beforeForward = fullDbDump(forwarded.path)
      const forwardedBody = await readContext(
        forwardedStore.lifecycle!,
        forwarded.successorRunId,
        forwarded.conversationId,
        forwarded.successorOwner,
        forwarded.successorCheckpointRevision
      )
      expect(forwardedBody.ok).toBe(true)
      if (forwardedBody.ok) {
        expect(forwardedBody.value.entries.map((entry) => entry.seq)).toEqual([5])
        expect(forwardedBody.value.entries.map((entry) => entry.kind)).toEqual(['user_input'])
        expect(forwardedBody.value.entries[0]?.userText).toBe('SUCCESSOR_INPUT')
        expect(forwardedBody.value.throughSequence).toBe(5)
        expect(forwardedBody.value.lastSequence).toBe(5)
        expect(forwardedBody.value.routes).toEqual([{ path: '/orders' }])
        const serialized = JSON.stringify(forwardedBody.value.entries)
        expect(serialized).not.toContain('CROSS_ACTOR_SENTINEL')
        expect(serialized).not.toContain('UNADMITTED_CROSS_ACTOR_SENTINEL')
      }
      expect(fullDbDump(forwarded.path)).toBe(beforeForward)
    } finally {
      forwardedStore.close()
    }
    await runSingleCallCorruption('12a-t4-b', (db, fixture) => {
      db.prepare("UPDATE runtime_session_entries SET actor_id = 'actor_b' WHERE id = ?").run(fixture.turn.assistantEntryId)
    })
    await runSingleCallCorruption('12a-t4-c', (db, fixture) => {
      db.prepare("UPDATE runtime_session_entries SET actor_id = 'actor_b' WHERE run_id = ? AND kind = 'tool_result'").run(fixture.runId)
    })
    await runSingleCallCorruption('12a-t4-e', (db, fixture) => {
      db.prepare("UPDATE runtime_session_entries SET actor_id = 'actor_b' WHERE run_id = ? AND kind = 'user_input'").run(fixture.runId)
    })
    const terminalActor = await makeTerminalBatchFixture('12a-t4-d', 'T4_ANSWER')
    if (terminalActor.answerEntryId === null) throw new Error('missing T4 answer entry')
    await expectMutatedContextFailure(
      terminalActor.path,
      undefined,
      (db) => {
        db.prepare("UPDATE runtime_session_entries SET actor_id = 'actor_b' WHERE id = ?").run(terminalActor.answerEntryId)
      },
      terminalActor.successorRunId,
      terminalActor.conversationId,
      terminalActor.successorOwner,
      terminalActor.successorCheckpointRevision
    )
  }, 30_000)

  it('12a context locates the original admission user_input and rejects missing, empty, foreign or forged replacements', async () => {
    const positive = await makeTwoRunFixture('12a-t5-positive')
    try {
      withDirectDb(positive.path, (db) => {
        const maxSeq = Number(
          (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(positive.conversationId) as { seq: number }).seq
        )
        db.prepare(
          `INSERT INTO runtime_session_entries
             (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
           VALUES (?, ?, 'subject_a', ?, 'user_input', ?, ?, ?)`
        ).run('entry_12a_t5_orphan', positive.conversationId, maxSeq + 1, '2026-12-24T00:00:40.000Z', positive.secondRunId, 'ISOLATED_USER_INPUT')
      })
      const beforePositive = fullDbDump(positive.path)
      const body = await readContext(positive.lifecycle, positive.secondRunId, positive.conversationId, positive.secondOwner, positive.secondCheckpointRevision)
      expect(body.ok).toBe(true)
      if (body.ok) {
        expect(JSON.stringify(body.value.entries)).not.toContain('ISOLATED_USER_INPUT')
        expect(body.value.entries.map((entry) => entry.seq)).toEqual([1, 2, 3])
        expect(body.value.entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'user_input'])
        expect(body.value.entries.map((entry) => entry.userText ?? entry.assistantText)).toEqual(['EARLY_RUN_INPUT', 'EARLY_ANSWER', 'CURRENT_INPUT'])
        expect(body.value.throughSequence).toBe(3)
        expect(body.value.lastSequence).toBe(3)
      }
      expect(fullDbDump(positive.path)).toBe(beforePositive)
    } finally {
      positive.store.close()
    }
    const expectT5Mutation = async (
      prefix: string,
      mutate: (db: DatabaseSync, fixture: Awaited<ReturnType<typeof makeTwoRunFixture>>) => void
    ): Promise<void> => {
      const fixture = await makeTwoRunFixture(prefix)
      try {
        withDirectDb(fixture.path, (db) => mutate(db, fixture))
        await expectContextFailure(fixture.path, () =>
          readContext(fixture.lifecycle, fixture.secondRunId, fixture.conversationId, fixture.secondOwner, fixture.secondCheckpointRevision)
        )
      } finally {
        fixture.store.close()
      }
    }
    await expectT5Mutation('12a-t5-a', (db, fixture) => {
      db.prepare("DELETE FROM runtime_session_entries WHERE run_id = ? AND kind = 'user_input'").run(fixture.secondRunId)
    })
    await expectT5Mutation('12a-t5-b', (db, fixture) => {
      db.prepare("UPDATE runtime_session_entries SET user_text = '' WHERE run_id = ? AND kind = 'user_input'").run(fixture.secondRunId)
    })
    await expectT5Mutation('12a-t5-c', (db, fixture) => {
      db.prepare("UPDATE runtime_session_entries SET actor_id = 'subject_b' WHERE run_id = ? AND kind = 'user_input'").run(fixture.secondRunId)
    })
    await expectT5Mutation('12a-t5-d-missing', (db, fixture) => {
      db.prepare("DELETE FROM runtime_events WHERE run_id = ? AND type = 'entry.appended' AND json_extract(payload, '$.kind') = 'user_input'").run(
        fixture.secondRunId
      )
    })
    await expectT5Mutation('12a-t5-d-duplicate', (db, fixture) => {
      const anchor = db
        .prepare(
          "SELECT seq, at, payload FROM runtime_events WHERE run_id = ? AND type = 'entry.appended' AND json_extract(payload, '$.kind') = 'user_input' LIMIT 1"
        )
        .get(fixture.secondRunId) as { seq: number; at: string; payload: string }
      const maxSeq = Number((db.prepare('SELECT MAX(seq) AS seq FROM runtime_events WHERE run_id = ?').get(fixture.secondRunId) as { seq: number }).seq)
      db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
        fixture.secondRunId,
        maxSeq + 1,
        'entry.appended',
        anchor.at,
        anchor.payload
      )
    })
    await expectT5Mutation('12a-t5-e', (db, fixture) => {
      db.prepare("DELETE FROM runtime_session_entries WHERE run_id = ? AND kind = 'user_input'").run(fixture.secondRunId)
      const maxSeq = Number(
        (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(fixture.conversationId) as { seq: number }).seq
      )
      db.prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
         VALUES (?, ?, 'subject_a', ?, 'user_input', ?, ?, ?)`
      ).run('entry_12a_t5_forged', fixture.conversationId, maxSeq + 1, '2026-12-24T00:00:41.000Z', fixture.secondRunId, 'FORGED_CURRENT_INPUT')
    })
    await expectT5Mutation('12a-t5-f-row', (db, fixture) => {
      db.prepare("DELETE FROM runtime_session_entries WHERE run_id = ? AND kind = 'user_input'").run(fixture.firstRunId)
    })
    await expectT5Mutation('12a-t5-f-anchor', (db, fixture) => {
      db.prepare("DELETE FROM runtime_events WHERE run_id = ? AND type = 'entry.appended' AND json_extract(payload, '$.kind') = 'user_input'").run(
        fixture.firstRunId
      )
    })
  }, 30_000)

  it('12a context rejects a formal duplicate committed result as storage-failure with zero writes', async () => {
    const prepared = await prepareApprovedWrite('12a-dup')
    try {
      const lifecycle = prepared.store.lifecycle!
      await consumeOnce(lifecycle, prepared, 'cmd_12a_dup_consume', 2_010)
      const afterConsume = await stateOf(lifecycle, prepared.runId)
      const recorded = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_12a_dup_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
        expectedCheckpointRevision: afterConsume.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.checkpointRevision + 1, eventSequence: 0 },
        now: 2_020,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
      await settleTailAndCommit(lifecycle, prepared, false, 'cmd_12a_dup_commit', 2_030)
      const conversationId = conversationOf(prepared.path, prepared.runId)
      const db = new DatabaseSync(prepared.path)
      try {
        const receipt = db
          .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'")
          .get(prepared.runId) as { count: number }
        expect(Number(receipt.count)).toBe(1)
        const formalResult = db
          .prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'")
          .get(prepared.runId) as { count: number }
        expect(Number(formalResult.count)).toBe(1)
        const maxSeq = Number(
          (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(conversationId) as { seq: number }).seq
        )
        db.prepare(
          `INSERT INTO runtime_session_entries
             (id, conversation_id, actor_id, seq, kind, created_at, run_id, tool_operation_id, tool_status,
              tool_text, tool_truncated, tool_is_error)
           VALUES (?, ?, 'subject_a', ?, 'tool_result', ?, ?, ?, 'succeeded', ?, 0, 0)`
        ).run(
          'sentinel_duplicate_tool',
          conversationId,
          maxSeq + 1,
          '2026-12-24T00:00:50.000Z',
          prepared.runId,
          prepared.operationId,
          'DUPLICATE_TOOL_SENTINEL'
        )
      } finally {
        db.close()
      }
      const state = await stateOf(lifecycle, prepared.runId)
      await expectContextFailure(prepared.path, () => readContext(lifecycle, prepared.runId, conversationId, state.owner ?? owner, state.checkpointRevision))
    } finally {
      prepared.store.close()
    }
  }, 30_000)

  it('12a context rejects formal batch pairing corruption in current and earlier prefix runs with storage-failure and zero writes', async () => {
    const positive = await makeTerminalBatchFixture('12a-t7-positive', 'T7_ANSWER')
    const positiveBody = await readContextOnPath(
      positive.path,
      positive.successorRunId,
      positive.conversationId,
      positive.successorOwner,
      positive.successorCheckpointRevision
    )
    expect(positiveBody.ok).toBe(true)
    if (positiveBody.ok) {
      expect(positiveBody.value.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5])
      expect(positiveBody.value.entries.map((entry) => entry.kind)).toEqual([
        'user_input',
        'assistant_message',
        'tool_result',
        'assistant_message',
        'user_input',
      ])
      expect(positiveBody.value.throughSequence).toBe(5)
      expect(positiveBody.value.lastSequence).toBe(5)
    }
    await runSingleCallCorruption('12a-t7-missing-assistant', (db, fixture) => {
      db.prepare('DELETE FROM runtime_session_entries WHERE id = ?').run(fixture.turn.assistantEntryId)
    })
    await runSingleCallCorruption('12a-t7-assistant-actor', (db, fixture) => {
      db.prepare("UPDATE runtime_session_entries SET actor_id = 'actor_b' WHERE id = ?").run(fixture.turn.assistantEntryId)
    })
    await runSingleCallCorruption('12a-t7-assistant-kind', (db, fixture) => {
      db.prepare(
        `UPDATE runtime_session_entries
         SET kind = 'tool_result', assistant_text = NULL, assistant_tool_calls = NULL,
             tool_operation_id = 'op_wrong', tool_status = 'succeeded', tool_text = 'wrong'
         WHERE id = ?`
      ).run(fixture.turn.assistantEntryId)
    })
    await runSingleCallCorruption('12a-t7-missing-result', (db, fixture) => {
      db.prepare("DELETE FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'").run(fixture.runId)
    })
    await runSingleCallCorruption('12a-t7-result-before-assistant', (db, fixture) => {
      const assistant = db.prepare('SELECT id, seq FROM runtime_session_entries WHERE id = ?').get(fixture.turn.assistantEntryId) as { id: string; seq: number }
      const result = db.prepare("SELECT id, seq FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' LIMIT 1").get(fixture.runId) as {
        id: string
        seq: number
      }
      db.prepare('UPDATE runtime_session_entries SET seq = 99999 WHERE id = ?').run(assistant.id)
      db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(assistant.seq, result.id)
      db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(result.seq, assistant.id)
    })
    await runSingleCallCorruption('12a-t7-assistant-json', (db, fixture) => {
      db.prepare('UPDATE runtime_session_entries SET assistant_tool_calls = ? WHERE id = ?').run(
        JSON.stringify([{ operationId: 'op_wrong', toolCallId: 'call_wrong' }]),
        fixture.turn.assistantEntryId
      )
    })
    await runSingleCallCorruption('12a-t7-call-count', (db, fixture) => {
      const raw = (
        db
          .prepare('SELECT planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?')
          .get(fixture.runId, fixture.turn.batchId) as {
          planned_assistant_json: string
        }
      ).planned_assistant_json
      const planned = JSON.parse(raw) as { v: number; createdAt: number; calls: Array<Record<string, unknown>> }
      planned.calls = [planned.calls[0]!, { ...planned.calls[0]!, toolCallId: 'call_second_missing_row', operationId: 'op_second_missing_row' }]
      db.prepare('UPDATE runtime_lifecycle_batches SET call_count = 2, planned_assistant_json = ? WHERE run_id = ? AND batch_id = ?').run(
        JSON.stringify(planned),
        fixture.runId,
        fixture.turn.batchId
      )
    })
    await runSingleCallCorruption('12a-t7-ordinal', (db, fixture) => {
      db.prepare('UPDATE runtime_lifecycle_calls SET ordinal = 2 WHERE run_id = ? AND batch_id = ?').run(fixture.runId, fixture.turn.batchId)
    })
    await runSingleCallCorruption('12a-t7-operation-binding', (db, fixture) => {
      db.prepare("UPDATE runtime_operations SET tool_call_id = 'call_wrong' WHERE id = ?").run(fixture.turn.operationId)
    })
    await runSingleCallCorruption('12a-t7-result-cross', (db, fixture) => {
      db.prepare("UPDATE runtime_session_entries SET tool_operation_id = 'op_wrong' WHERE run_id = ? AND kind = 'tool_result'").run(fixture.runId)
    })
    const orderFixture = await makeTailCommittedOpenRun('12a-t7-order')
    try {
      withDirectDb(orderFixture.path, (db) => {
        const rows = db
          .prepare("SELECT id, seq, tool_operation_id FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' ORDER BY seq ASC")
          .all(orderFixture.runId) as Array<{ id: string; seq: number; tool_operation_id: string }>
        expect(rows).toHaveLength(2)
        db.prepare('UPDATE runtime_session_entries SET seq = 99999 WHERE id = ?').run(rows[0]!.id)
        db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(rows[0]!.seq, rows[1]!.id)
        db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(rows[1]!.seq, rows[0]!.id)
      })
      await expectContextFailure(orderFixture.path, () =>
        readContext(orderFixture.lifecycle, orderFixture.runId, orderFixture.conversationId, orderFixture.owner, orderFixture.checkpointRevision)
      )
    } finally {
      orderFixture.store.close()
    }
    const earlyMutate = async (
      prefix: string,
      mutate: (db: DatabaseSync, info: Awaited<ReturnType<typeof makeTerminalBatchFixture>>) => void
    ): Promise<void> => {
      const info = await makeTerminalBatchFixture(prefix, 'T7_EARLY_ANSWER', true)
      await expectMutatedContextFailure(
        info.path,
        undefined,
        (db) => mutate(db, info),
        info.successorRunId,
        info.conversationId,
        info.successorOwner,
        info.successorCheckpointRevision
      )
    }
    await earlyMutate('12a-t7-early-missing-assistant', (db, info) => {
      db.prepare('DELETE FROM runtime_session_entries WHERE id = ?').run(info.batchAssistantId)
    })
    await earlyMutate('12a-t7-early-missing-result', (db, info) => {
      db.prepare("DELETE FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' AND tool_operation_id = ?").run(
        info.firstRunId,
        info.firstOperationId
      )
    })
    await earlyMutate('12a-t7-early-duplicate', (db, info) => {
      const maxSeq = Number(
        (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(info.conversationId) as { seq: number }).seq
      )
      db.prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, tool_operation_id, tool_status,
            tool_text, tool_truncated, tool_is_error)
         VALUES (?, ?, 'subject_a', ?, 'tool_result', ?, ?, ?, 'succeeded', 'EARLY_DUPLICATE', 0, 0)`
      ).run('entry_12a_t7_early_duplicate', info.conversationId, maxSeq + 1, '2026-12-24T00:00:51.000Z', info.firstRunId, info.firstOperationId)
    })
    await earlyMutate('12a-t7-early-order', (db, info) => {
      const rows = db
        .prepare("SELECT id, seq FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' ORDER BY seq ASC")
        .all(info.firstRunId) as Array<{ id: string; seq: number }>
      expect(rows).toHaveLength(2)
      db.prepare('UPDATE runtime_session_entries SET seq = 99999 WHERE id = ?').run(rows[0]!.id)
      db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(rows[0]!.seq, rows[1]!.id)
      db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(rows[1]!.seq, rows[0]!.id)
    })
    await earlyMutate('12a-t7-early-cross', (db, info) => {
      db.prepare("UPDATE runtime_session_entries SET tool_operation_id = 'op_tail_1' WHERE id = ?").run(info.firstToolResultId)
    })
  }, 30_000)

  it('12a context keeps formally committed tool results despite later verification evidence', async () => {
    const prepared = await prepareApprovedWrite('12a-t8-late')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumeBase = consumeInput(prepared, 'dispatch_write_1', 'cmd_12a_t8_consume', 2_010)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...consumeBase,
        verifyPlan: { ...consumeBase.verifyPlan, maxAttempts: 3 },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await stateOf(lifecycle, prepared.runId)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_12a_t8_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const afterUnknown = await stateOf(lifecycle, prepared.runId)
      const call = afterUnknown.calls[0]
      if (call === undefined) throw new Error('missing T8 call')
      const committed = await lifecycle.commitTurn({
        scope,
        commandId: 'cmd_12a_t8_commit' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: afterUnknown.checkpointRevision, eventSequence: afterUnknown.eventSequence },
        expectedCheckpointRevision: afterUnknown.checkpointRevision,
        batchId: 'batch_write_1' as never,
        assistant: {
          messageId: 'entry_write_1',
          toolCallIds: ['call_write_1'],
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_031,
        },
        results: [
          {
            toolCallId: 'call_write_1',
            operationId: prepared.operationId as never,
            resultRef: call.resultRef ?? '',
            conclusion: 'unknown',
            committedAt: 2_031,
          },
        ],
        completion: 'tool-turn',
        nextProgress: { checkpointRevision: afterUnknown.checkpointRevision + 1, eventSequence: afterUnknown.eventSequence },
        now: 2_031,
      })
      if (!committed.ok) throw new Error(committed.failure.message)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_12a_t8_final' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: committed.value.progress.checkpointRevision,
        expectedOwner: owner,
        outcome: 'completed',
        finalAnswer: 'T8_FINAL_ANSWER',
        now: 2_040,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const readDb = new DatabaseSync(prepared.path, { readOnly: true })
      let toolBefore = ''
      let callBefore = ''
      let operationBefore = ''
      try {
        toolBefore = JSON.stringify(
          readDb
            .prepare(
              `SELECT tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error, tool_code
               FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'`
            )
            .all(prepared.runId)
        )
        callBefore = JSON.stringify(readDb.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId))
        operationBefore = JSON.stringify(readDb.prepare('SELECT outcome_kind, outcome_audit_id FROM runtime_operations WHERE id = ?').get(prepared.operationId))
      } finally {
        readDb.close()
      }
      const claim = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_12a_t8_claim' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 0,
        maxAttempts: 3,
        permissionRef: 'perm_t8' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_050,
      })
      if (!claim.ok) throw new Error(claim.failure.message)
      const evidence = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_12a_t8_evidence' as never,
        attemptId: claim.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 2_060,
      })
      if (!evidence.ok) throw new Error(evidence.failure.message)
      const afterDb = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const toolAfter = JSON.stringify(
          afterDb
            .prepare(
              `SELECT tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error, tool_code
               FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'`
            )
            .all(prepared.runId)
        )
        const callAfter = JSON.stringify(afterDb.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId))
        const operationAfter = JSON.stringify(
          afterDb.prepare('SELECT outcome_kind, outcome_audit_id FROM runtime_operations WHERE id = ?').get(prepared.operationId)
        )
        expect(toolAfter).toBe(toolBefore)
        expect(callAfter).toBe(callBefore)
        expect(operationAfter).not.toBe(operationBefore)
        expect(JSON.parse(operationAfter).outcome_kind).toBe('succeeded')
      } finally {
        afterDb.close()
      }
      const conversationId = conversationOf(prepared.path, prepared.runId)
      const successorOwner = { instanceId: 'inst_2', epoch: 1 }
      const successor = await admitContextRun(
        prepared.store,
        'cmd_12a_t8_successor_admit',
        'T8_SUCCESSOR_INPUT',
        { kind: 'existing-conversation', conversationId },
        [{ path: '/orders' }]
      )
      const successorState = await claimContextRun(lifecycle, successor.runId, successorOwner, 1, 'cmd_12a_t8_successor_claim', 2_070)
      const beforeRead = fullDbDump(prepared.path)
      const body = await readContext(lifecycle, successor.runId, conversationId, successorOwner, successorState.checkpointRevision)
      expect(body.ok).toBe(true)
      if (body.ok) {
        const toolEntries = body.value.entries.filter((entry) => entry.kind === 'tool_result')
        expect(toolEntries).toHaveLength(1)
        expect(toolEntries[0]?.toolOperationId).toBe(prepared.operationId)
        expect(toolEntries[0]?.toolText).toBe('操作结果不明。')
        expect(toolEntries[0]?.toolCode).toBe('OPERATION_OUTCOME_UNKNOWN')
        expect(body.value.throughSequence).toBe(body.value.lastSequence)
        expect(body.value.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5])
      }
      expect(fullDbDump(prepared.path)).toBe(beforeRead)
    } finally {
      prepared.store.close()
    }
  }, 30_000)

  it('12a context projects the unique terminal answer, preserves legal no-answer, and rejects broken terminal references', async () => {
    const noAnswer = await makeTerminalBatchFixture('12a-t9-noanswer', undefined)
    const noAnswerStore = openLifecycleGovernedSqliteStore(noAnswer.path)
    try {
      withDirectDb(noAnswer.path, (db) => {
        db.prepare("UPDATE runtime_runs SET answer = 'ISOLATED_RUN_ANSWER' WHERE id = ?").run(noAnswer.firstRunId)
        const maxSeq = Number(
          (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(noAnswer.conversationId) as { seq: number }).seq
        )
        db.prepare(
          `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
         VALUES (?, ?, 'subject_a', ?, 'assistant_message', ?, ?, ?, '[]')`
        ).run('entry_12a_t9_preview', noAnswer.conversationId, maxSeq + 1, '2026-12-24T00:01:00.000Z', noAnswer.firstRunId, 'UNCOMMITTED_PREVIEW')
      })
      const beforeNoAnswer = fullDbDump(noAnswer.path)
      const noAnswerBody = await readContext(
        noAnswerStore.lifecycle!,
        noAnswer.successorRunId,
        noAnswer.conversationId,
        noAnswer.successorOwner,
        noAnswer.successorCheckpointRevision
      )
      expect(noAnswerBody.ok).toBe(true)
      if (noAnswerBody.ok) {
        const answerEntries = noAnswerBody.value.entries.filter((entry) => entry.kind === 'assistant_message' && entry.assistantToolCalls === '[]')
        expect(answerEntries).toHaveLength(0)
        const serialized = JSON.stringify(noAnswerBody.value.entries)
        expect(serialized).not.toContain('ISOLATED_RUN_ANSWER')
        expect(serialized).not.toContain('UNCOMMITTED_PREVIEW')
        expect(noAnswerBody.value.throughSequence).toBe(noAnswerBody.value.lastSequence)
      }
      expect(fullDbDump(noAnswer.path)).toBe(beforeNoAnswer)
    } finally {
      noAnswerStore.close()
    }
    const unique = await makeTerminalBatchFixture('12a-t9-unique', 'UNIQUE_ANSWER')
    const uniqueStore = openLifecycleGovernedSqliteStore(unique.path)
    try {
      withDirectDb(unique.path, (db) => {
        db.prepare("UPDATE runtime_runs SET answer = 'UNIQUE_ANSWER' WHERE id = ?").run(unique.firstRunId)
        const maxSeq = Number(
          (db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries WHERE conversation_id = ?').get(unique.conversationId) as { seq: number }).seq
        )
        db.prepare(
          `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
         VALUES (?, ?, 'subject_a', ?, 'assistant_message', ?, ?, ?, '[]')`
        ).run('entry_12a_t9_preview_unique', unique.conversationId, maxSeq + 1, '2026-12-24T00:01:01.000Z', unique.firstRunId, 'UNCOMMITTED_PREVIEW_UNIQUE')
      })
      const beforeUnique = fullDbDump(unique.path)
      const uniqueBody = await readContext(
        uniqueStore.lifecycle!,
        unique.successorRunId,
        unique.conversationId,
        unique.successorOwner,
        unique.successorCheckpointRevision
      )
      expect(uniqueBody.ok).toBe(true)
      if (uniqueBody.ok) {
        const answerEntries = uniqueBody.value.entries.filter((entry) => entry.kind === 'assistant_message' && entry.assistantToolCalls === '[]')
        expect(answerEntries).toHaveLength(1)
        expect(answerEntries[0]?.assistantText).toBe('UNIQUE_ANSWER')
        expect(JSON.stringify(uniqueBody.value.entries)).not.toContain('UNCOMMITTED_PREVIEW_UNIQUE')
        expect(uniqueBody.value.throughSequence).toBe(uniqueBody.value.lastSequence)
      }
      expect(fullDbDump(unique.path)).toBe(beforeUnique)
    } finally {
      uniqueStore.close()
    }
    const base = await makeTerminalBatchFixture('12a-t9-broken', 'T9_FINAL_ANSWER', true)
    if (base.answerEntryId === null) throw new Error('missing T9 answer entry')
    const expectBroken = async (prefix: string, mutate: (db: DatabaseSync) => void): Promise<void> => {
      await expectMutatedContextFailure(
        base.path,
        prefix,
        mutate,
        base.successorRunId,
        base.conversationId,
        base.successorOwner,
        base.successorCheckpointRevision
      )
    }
    await expectBroken('12a-t9-a-null-conflict', (db) => {
      db.prepare('UPDATE runtime_lifecycle_terminals SET answer_entry_id = NULL WHERE run_id = ?').run(base.firstRunId)
    })
    await expectBroken('12a-t9-b-missing', (db) => {
      db.prepare("UPDATE runtime_lifecycle_terminals SET answer_entry_id = 'entry_missing_12a' WHERE run_id = ?").run(base.firstRunId)
    })
    await expectBroken('12a-t9-c-wrong-run', (db) => {
      const maxSeq = Number((db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries').get() as { seq: number }).seq)
      db.prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
         VALUES ('entry_t9_wrong_run', ?, 'subject_a', ?, 'assistant_message', ?, 'run_wrong_12a', 'T9_FINAL_ANSWER', '[]')`
      ).run(base.conversationId, maxSeq + 1, '2026-12-24T00:01:02.000Z')
      db.prepare("UPDATE runtime_lifecycle_terminals SET answer_entry_id = 'entry_t9_wrong_run' WHERE run_id = ?").run(base.firstRunId)
    })
    await expectBroken('12a-t9-c-wrong-conversation', (db) => {
      const maxSeq = Number((db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries').get() as { seq: number }).seq)
      db.prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
         VALUES ('entry_t9_wrong_conv', 'conv_wrong_12a', 'subject_a', ?, 'assistant_message', ?, ?, 'T9_FINAL_ANSWER', '[]')`
      ).run(maxSeq + 1, '2026-12-24T00:01:03.000Z', base.firstRunId)
      db.prepare("UPDATE runtime_lifecycle_terminals SET answer_entry_id = 'entry_t9_wrong_conv' WHERE run_id = ?").run(base.firstRunId)
    })
    await expectBroken('12a-t9-c-wrong-actor', (db) => {
      const maxSeq = Number((db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries').get() as { seq: number }).seq)
      db.prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
         VALUES ('entry_t9_wrong_actor', ?, 'actor_b', ?, 'assistant_message', ?, ?, 'T9_FINAL_ANSWER', '[]')`
      ).run(base.conversationId, maxSeq + 1, '2026-12-24T00:01:04.000Z', base.firstRunId)
      db.prepare("UPDATE runtime_lifecycle_terminals SET answer_entry_id = 'entry_t9_wrong_actor' WHERE run_id = ?").run(base.firstRunId)
    })
    await expectBroken('12a-t9-d-wrong-kind', (db) => {
      db.prepare('UPDATE runtime_lifecycle_terminals SET answer_entry_id = ? WHERE run_id = ?').run(base.firstUserInputId, base.firstRunId)
    })
    await expectBroken('12a-t9-e-tool-calls', (db) => {
      db.prepare('UPDATE runtime_session_entries SET assistant_tool_calls = \'[{"toolCallId":"x","operationId":"op_x"}]\' WHERE id = ?').run(base.answerEntryId)
    })
    await expectBroken('12a-t9-f-batch-assistant', (db) => {
      db.prepare('UPDATE runtime_lifecycle_terminals SET answer_entry_id = ? WHERE run_id = ?').run(base.batchAssistantId, base.firstRunId)
    })
    await expectBroken('12a-t9-g-preview', (db) => {
      const maxSeq = Number((db.prepare('SELECT MAX(seq) AS seq FROM runtime_session_entries').get() as { seq: number }).seq)
      db.prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
         VALUES ('entry_t9_preview_ref', ?, 'subject_a', ?, 'assistant_message', ?, ?, 'T9_FINAL_ANSWER', '[]')`
      ).run(base.conversationId, maxSeq + 1, '2026-12-24T00:01:05.000Z', base.firstRunId)
      db.prepare("UPDATE runtime_lifecycle_terminals SET answer_entry_id = 'entry_t9_preview_ref' WHERE run_id = ?").run(base.firstRunId)
    })
  }, 30_000)

  it('12a context preserves legal FIFO interleaving in original sequence order', async () => {
    const path = tempDbPath('12a-t10-fifo')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const runA = await admitContextRun(store, 'cmd_12a_t10_admit_a', 'FIFO_A_INPUT', {
        kind: 'new-conversation',
        title: 'T10',
      })
      const ownerA = { instanceId: 'inst_1', epoch: 1 }
      await claimContextRun(lifecycle, runA.runId, ownerA, 1, 'cmd_12a_t10_claim_a', 2_000)
      const planA = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_12a_t10_plan_a' as never,
        runId: runA.runId as never,
        owner: ownerA,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_12a_t10_a' as never,
        assistantEntryId: 'entry_12a_t10_a',
        assistantText: 'FIFO_A_ASSISTANT',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_12a_t10_a',
            operationId: 'op_12a_t10_a' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"7"}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding_12a_t10_a',
            actualAction: 'read',
            actualTarget: 'orders/7',
            wait: null,
          },
        ],
        initialWait: null,
      })
      if (!planA.ok) throw new Error(planA.failure.message)
      const runB = await admitContextRun(store, 'cmd_12a_t10_admit_b', 'FIFO_B_INPUT', { kind: 'existing-conversation', conversationId: runA.conversationId }, [
        { path: '/orders' },
      ])
      const ownerB = { instanceId: 'inst_2', epoch: 1 }
      const stateB = await claimRunBehindActive(path, lifecycle, [runA.runId], runB.runId, ownerB, 1, 'cmd_12a_t10_claim_b', 3_000)
      const beforeFirst = fullDbDump(path)
      const beforeBody = await readContext(lifecycle, runB.runId, runA.conversationId, ownerB, stateB.checkpointRevision)
      expect(beforeBody.ok).toBe(true)
      if (beforeBody.ok) {
        expect(beforeBody.value.entries.map((entry) => entry.seq)).toEqual([1, 2])
        expect(beforeBody.value.entries.map((entry) => entry.kind)).toEqual(['user_input', 'user_input'])
        expect(beforeBody.value.throughSequence).toBe(2)
        expect(beforeBody.value.lastSequence).toBe(2)
        expect(JSON.stringify(beforeBody.value.entries)).not.toContain('FIFO_A_ASSISTANT')
      }
      expect(fullDbDump(path)).toBe(beforeFirst)
      const afterPlanA = await stateOf(lifecycle, runA.runId)
      const resultA = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_12a_t10_result_a' as never,
        runId: runA.runId as never,
        owner: ownerA,
        expectedCheckpointRevision: afterPlanA.checkpointRevision,
        nextProgress: { checkpointRevision: afterPlanA.checkpointRevision + 1, eventSequence: 0 },
        operationId: 'op_12a_t10_a' as never,
        attemptId: 'attempt_12a_t10_a' as never,
        batchId: 'batch_12a_t10_a' as never,
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'FIFO_A_TOOL',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding_12a_t10_a',
        now: 3_001,
      })
      if (!resultA.ok) throw new Error(resultA.failure.message)
      const afterResultA = await stateOf(lifecycle, runA.runId)
      const resultRefA = afterResultA.calls.find((call) => call.operationId === ('op_12a_t10_a' as never))?.resultRef
      if (resultRefA === undefined) throw new Error('missing FIFO result ref')
      const commitA = await lifecycle.commitTurn({
        scope,
        commandId: 'cmd_12a_t10_commit_a' as never,
        runId: runA.runId as never,
        owner: ownerA,
        expectedProgress: { checkpointRevision: afterResultA.checkpointRevision, eventSequence: afterResultA.eventSequence },
        expectedCheckpointRevision: afterResultA.checkpointRevision,
        batchId: 'batch_12a_t10_a' as never,
        assistant: {
          messageId: 'entry_12a_t10_a',
          toolCallIds: ['call_12a_t10_a'],
          contentDigest: createHash('sha256').update('FIFO_A_ASSISTANT').digest('hex') as never,
          createdAt: 3_002,
        },
        results: [
          {
            toolCallId: 'call_12a_t10_a',
            operationId: 'op_12a_t10_a' as never,
            resultRef: resultRefA as never,
            conclusion: 'succeeded',
            committedAt: 3_002,
          },
        ],
        completion: 'tool-turn',
        nextProgress: { checkpointRevision: afterResultA.checkpointRevision + 1, eventSequence: 0 },
        now: 3_002,
      })
      if (!commitA.ok) throw new Error(commitA.failure.message)
      const beforeSecond = fullDbDump(path)
      const afterBody = await readContext(lifecycle, runB.runId, runA.conversationId, ownerB, stateB.checkpointRevision)
      expect(afterBody.ok).toBe(true)
      if (afterBody.ok) {
        expect(afterBody.value.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4])
        expect(afterBody.value.entries.map((entry) => entry.kind)).toEqual(['user_input', 'user_input', 'assistant_message', 'tool_result'])
        expect(afterBody.value.throughSequence).toBe(4)
        expect(afterBody.value.lastSequence).toBe(4)
      }
      expect(fullDbDump(path)).toBe(beforeSecond)
    } finally {
      store.close()
    }
  }, 30_000)

  it('12a context preserves semantic field mapping, redaction, routes and old summary behavior', async () => {
    const path = tempDbPath('12a-t11-semantic')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const ownerA = { instanceId: 'inst_1', epoch: 1 }
      const runA = await admitContextRun(store, 'cmd_12a_t11_admit_a', 'sk-live-SECRET1234 SECRET:plain', { kind: 'new-conversation', title: 'T11' }, [
        { path: '/orders' },
      ])
      await claimContextRun(lifecycle, runA.runId, ownerA, 1, 'cmd_12a_t11_claim_a', 2_000)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_12a_t11_plan' as never,
        runId: runA.runId as never,
        owner: ownerA,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_t11' as never,
        assistantEntryId: 'entry_t11',
        assistantText: 'SECRET_ASSISTANT_LEAK',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_t11',
            operationId: 'op_t11' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: JSON.stringify({ token: 'SECRET_NESTED', password: 'PASSWORD_SENTINEL', safe: 'ok' }),
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding_t11',
            actualAction: 'read',
            actualTarget: 'orders/7',
            wait: null,
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      const afterPlan = await stateOf(lifecycle, runA.runId)
      const resultA = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_12a_t11_result' as never,
        runId: runA.runId as never,
        owner: ownerA,
        expectedCheckpointRevision: afterPlan.checkpointRevision,
        nextProgress: { checkpointRevision: afterPlan.checkpointRevision + 1, eventSequence: 0 },
        operationId: 'op_t11' as never,
        attemptId: 'attempt_t11' as never,
        batchId: 'batch_t11' as never,
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'sk-tool-SECRET5678',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding_t11',
        now: 2_002,
      })
      if (!resultA.ok) throw new Error(resultA.failure.message)
      const afterResult = await stateOf(lifecycle, runA.runId)
      const resultRef = afterResult.calls.find((call) => call.operationId === ('op_t11' as never))?.resultRef
      if (resultRef === undefined) throw new Error('missing T11 result ref')
      const committed = await lifecycle.commitTurn({
        scope,
        commandId: 'cmd_12a_t11_commit' as never,
        runId: runA.runId as never,
        owner: ownerA,
        expectedProgress: { checkpointRevision: afterResult.checkpointRevision, eventSequence: afterResult.eventSequence },
        expectedCheckpointRevision: afterResult.checkpointRevision,
        batchId: 'batch_t11' as never,
        assistant: {
          messageId: 'entry_t11',
          toolCallIds: ['call_t11'],
          contentDigest: createHash('sha256').update('SECRET_ASSISTANT_LEAK').digest('hex') as never,
          createdAt: 2_003,
        },
        results: [
          {
            toolCallId: 'call_t11',
            operationId: 'op_t11' as never,
            resultRef: resultRef as never,
            conclusion: 'succeeded',
            committedAt: 2_003,
          },
        ],
        completion: 'tool-turn',
        nextProgress: { checkpointRevision: afterResult.checkpointRevision + 1, eventSequence: 0 },
        now: 2_003,
      })
      if (!committed.ok) throw new Error(committed.failure.message)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_12a_t11_finalize' as never,
        runId: runA.runId as never,
        expectedCheckpointRevision: committed.value.progress.checkpointRevision,
        expectedOwner: ownerA,
        outcome: 'completed',
        finalAnswer: 'T11_FINAL_ANSWER',
        now: 2_004,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      withDirectDb(path, (db) => {
        db.prepare(
          "UPDATE runtime_session_entries SET tool_chart = 'TOOL_CHART_SENTINEL', tool_user_supplied_inputs = 'USER_SUPPLIED_SENTINEL' WHERE run_id = ? AND kind = 'tool_result'"
        ).run(runA.runId)
      })
      const runB = await admitContextRun(store, 'cmd_12a_t11_admit_b', 'T11_B_INPUT', { kind: 'existing-conversation', conversationId: runA.conversationId }, [
        { path: '/orders' },
        { path: '/bills' },
      ])
      const ownerB = { instanceId: 'inst_2', epoch: 1 }
      const stateB = await claimContextRun(lifecycle, runB.runId, ownerB, 1, 'cmd_12a_t11_claim_b', 2_010)
      const summaryBefore = await store.internal.readCommittedContextInputs({
        scope,
        runId: runB.runId,
        conversationId: runA.conversationId as never,
        purpose: 'model-context',
      })
      expect(summaryBefore.ok).toBe(true)
      const before = fullDbDump(path)
      const body = await readContext(lifecycle, runB.runId, runA.conversationId, ownerB, stateB.checkpointRevision)
      expect(body.ok).toBe(true)
      if (body.ok) {
        const serialized = JSON.stringify(body.value.entries)
        for (const secret of [
          'sk-live-SECRET1234',
          'sk-tool-SECRET5678',
          'SECRET:plain',
          'SECRET_ASSISTANT_LEAK',
          'SECRET_NESTED',
          'PASSWORD_SENTINEL',
          'TOOL_CHART_SENTINEL',
          'USER_SUPPLIED_SENTINEL',
          'executionArgs',
        ]) {
          expect(serialized).not.toContain(secret)
        }
        expect(serialized).toContain('[redacted]')
        expect(body.value.routes).toEqual([{ path: '/orders' }, { path: '/bills' }])
        const toolEntry = body.value.entries.find((entry) => entry.kind === 'tool_result')
        expect(toolEntry?.toolOperationId).toBe('op_t11')
        expect(toolEntry?.toolStatus).toBe('succeeded')
        expect(toolEntry?.toolText).toBe('[redacted]')
        expect(toolEntry?.toolIsError).toBe(0)
        expect(toolEntry?.toolTruncated).toBe(0)
        const assistantEntry = body.value.entries.find((entry) => entry.kind === 'assistant_message' && entry.assistantToolCalls !== '[]')
        expect(assistantEntry).toBeDefined()
        if (assistantEntry?.assistantToolCalls !== undefined) {
          const calls = JSON.parse(assistantEntry.assistantToolCalls) as Array<{
            operationId: string
            toolCallId: string
            toolName: string
            arguments: Record<string, unknown>
          }>
          expect(calls).toHaveLength(1)
          expect(calls[0]?.operationId).toBe('op_t11')
          expect(calls[0]?.toolCallId).toBe('call_t11')
          expect(calls[0]?.toolName).toBe('orders.read')
          expect(calls[0]?.arguments).toEqual({ safe: 'ok' })
        }
        const answerEntries = body.value.entries.filter((entry) => entry.kind === 'assistant_message' && entry.assistantToolCalls === '[]')
        expect(answerEntries).toHaveLength(1)
        expect(answerEntries[0]?.assistantText).toBe('T11_FINAL_ANSWER')
        expect(answerEntries[0]?.runId).toBe(runA.runId)
        expect(body.value.throughSequence).toBe(body.value.lastSequence)
      }
      expect(fullDbDump(path)).toBe(before)
      const summaryAfter = await store.internal.readCommittedContextInputs({
        scope,
        runId: runB.runId,
        conversationId: runA.conversationId as never,
        purpose: 'model-context',
      })
      expect(summaryAfter).toEqual(summaryBefore)
      if (summaryBefore.ok) {
        const summarySerialized = JSON.stringify(summaryBefore.value)
        for (const secret of ['sk-live-SECRET1234', 'sk-tool-SECRET5678', 'SECRET:plain', 'SECRET_ASSISTANT_LEAK', 'SECRET_NESTED', 'PASSWORD_SENTINEL']) {
          expect(summarySerialized).not.toContain(secret)
        }
      }
    } finally {
      store.close()
    }
  }, 30_000)
})

describe('P02-30 D1 private entry refusal matrix', () => {
  const forceMetaUpdate = (db: DatabaseSync, sql: string): void => {
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'runtime_governance_meta'").all() as Array<{
      name: string
    }>
    for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`)
    db.exec(sql)
  }
  const mutations: Array<{ name: string; mutate: (db: DatabaseSync) => void }> = [
    { name: 'extra-lifecycle-table', mutate: (db) => db.exec('CREATE TABLE runtime_lifecycle_extra (id INTEGER PRIMARY KEY)') },
    { name: 'extra-base-table', mutate: (db) => db.exec('CREATE TABLE runtime_extra_base (id INTEGER PRIMARY KEY)') },
    { name: 'extra-index', mutate: (db) => db.exec('CREATE INDEX runtime_extra_idx ON runtime_conversations(id)') },
    { name: 'extra-trigger', mutate: (db) => db.exec('CREATE TRIGGER runtime_extra_trigger AFTER INSERT ON runtime_conversations BEGIN SELECT 1; END') },
    {
      name: 'malformed-marker',
      mutate: (db) => forceMetaUpdate(db, 'UPDATE runtime_governance_meta SET schema_version = 9 WHERE id = 1'),
    },
    {
      name: 'wrong-marker-type',
      mutate: (db) => forceMetaUpdate(db, "UPDATE runtime_governance_meta SET schema_version = '2' WHERE id = 1"),
    },
    {
      name: 'missing-lifecycle-trigger',
      mutate: (db) => db.exec(`DROP TRIGGER ${LIFECYCLE_TRIGGERS[0]}`),
    },
    {
      name: 'missing-lifecycle-index',
      mutate: (db) => db.exec(`DROP INDEX ${LIFECYCLE_INDEXES[0]}`),
    },
    {
      name: 'old-base-schema-extra-column',
      mutate: (db) => db.exec('ALTER TABLE runtime_conversations ADD COLUMN legacy_note TEXT'),
    },
    {
      name: 'physical-version-mismatch',
      mutate: (db) => db.exec('PRAGMA user_version = 2'),
    },
    {
      name: 'old-batches-without-planned-column',
      mutate: (db) => {
        const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'runtime_lifecycle_batches'").all() as Array<{
          name: string
        }>
        for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`)
        db.exec(`CREATE TABLE runtime_lifecycle_batches_old (
  run_id TEXT NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  batch_id TEXT NOT NULL CHECK (length(batch_id) > 0),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  assistant_entry_id TEXT NOT NULL UNIQUE CHECK (length(assistant_entry_id) > 0),
  assistant_text TEXT NOT NULL,
  call_count INTEGER NOT NULL CHECK (call_count BETWEEN 1 AND 256),
  capset_ref TEXT NOT NULL CHECK (length(capset_ref) > 0),
  planned_at INTEGER NOT NULL CHECK (planned_at >= 0),
  PRIMARY KEY (run_id, batch_id),
  UNIQUE (run_id, ordinal)
) STRICT;`)
        db.exec(
          'INSERT INTO runtime_lifecycle_batches_old SELECT run_id, batch_id, ordinal, assistant_entry_id, assistant_text, call_count, capset_ref, planned_at FROM runtime_lifecycle_batches'
        )
        db.exec('DROP TABLE runtime_lifecycle_batches')
        db.exec('ALTER TABLE runtime_lifecycle_batches_old RENAME TO runtime_lifecycle_batches')
        for (const sql of LIFECYCLE_TRIGGER_DDL) {
          if (sql.includes('ON runtime_lifecycle_batches')) db.exec(sql)
        }
      },
    },
  ]

  it('rejects every mutated v2 shape with zero byte writes and releases the lock', () => {
    for (const entry of mutations) {
      const path = tempDbPath(`d1-matrix-${entry.name}`)
      seedLifecycle(path)
      const original = readFileSync(path)
      const db = new DatabaseSync(path)
      try {
        entry.mutate(db)
      } finally {
        db.close()
      }
      const mutatedBytes = readFileSync(path)
      expect(mutatedBytes.equals(original)).toBe(false)
      expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
      expect(readFileSync(path).equals(mutatedBytes)).toBe(true)
      const probe = new DatabaseSync(path)
      try {
        probe.exec('BEGIN IMMEDIATE')
        probe.exec('ROLLBACK')
      } finally {
        probe.close()
      }
    }
    const lockPath = tempDbPath('d1-matrix-lock')
    seedLifecycle(lockPath)
    const first = openLifecycleGovernedSqliteStore(lockPath)
    try {
      expect(() => openLifecycleGovernedSqliteStore(lockPath)).toThrow()
    } finally {
      first.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(lockPath)
    reopened.close()
  }, 30_000)

  it('rejects a pre-4b lifecycle directory without receipt_json with zero writes and releases the lock', () => {
    const path = tempDbPath('d1-old-verification-directory')
    seedLifecycle(path)
    const original = readFileSync(path)
    const db = new DatabaseSync(path)
    try {
      db.exec('DROP TRIGGER runtime_lifecycle_verifications_fixed')
      db.exec('DROP TRIGGER runtime_lifecycle_verifications_no_delete')
      db.exec('DROP TABLE runtime_lifecycle_verifications')
      db.exec(`CREATE TABLE runtime_lifecycle_verifications (
  attempt_id TEXT PRIMARY KEY NOT NULL CHECK (length(attempt_id) > 0),
  dispatch_id TEXT NOT NULL REFERENCES runtime_lifecycle_dispatches(dispatch_id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number BETWEEN 1 AND 16),
  permission_ref TEXT NOT NULL CHECK (length(permission_ref) > 0),
  permission_valid_until INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL CHECK (claimed_at >= 0 AND claimed_at < permission_valid_until),
  recorded_at INTEGER CHECK (recorded_at >= claimed_at),
  evidence_digest TEXT CHECK (length(CAST(evidence_digest AS BLOB)) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
  conclusion TEXT CHECK (conclusion IN ('succeeded','failed','unknown')),
  CHECK ((recorded_at IS NULL) = (evidence_digest IS NULL)),
  CHECK ((recorded_at IS NULL) = (conclusion IS NULL)),
  UNIQUE (dispatch_id, attempt_number)
) STRICT;`)
      for (const sql of LIFECYCLE_TRIGGER_DDL) {
        if (sql.includes('ON runtime_lifecycle_verifications')) db.exec(sql)
      }
    } finally {
      db.close()
    }
    const mutated = readFileSync(path)
    expect(mutated.equals(original)).toBe(false)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
    expect(readFileSync(path).equals(mutated)).toBe(true)
    const probe = new DatabaseSync(path)
    try {
      probe.exec('BEGIN IMMEDIATE')
      probe.exec('ROLLBACK')
    } finally {
      probe.close()
    }
  })

  it('rejects malformed, duplicated, cross-copied and audit-broken verification receipts with zero writes', async () => {
    const prepared = await prepareApprovedWrite('d1-receipt-mutants')
    let rows: Array<{ attempt_id: string; receipt_json: string }> = []
    let auditId = ''
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_d1r_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      for (const index of [0, 1]) {
        const claim = await lifecycle.claimVerificationAttempt({
          scope,
          commandId: `cmd_d1r_claim_${index}` as never,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          capabilityRevision: '1' as never,
          verificationRevision: 'binding-write',
          expectedAttempts: index,
          maxAttempts: 2,
          permissionRef: 'perm_d1r' as never,
          boundReadTarget: 'orders/7',
          deadline: 50_000,
          permissionValidUntil: 60_000,
          now: 2_020 + index,
        })
        if (!claim.ok) throw new Error(claim.failure.message)
        const recorded = await lifecycle.recordVerificationEvidence({
          scope,
          commandId: `cmd_d1r_evidence_${index}` as never,
          attemptId: claim.value.attempt.attemptId,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          verificationRevision: 'binding-write',
          evidenceDigest: 'e'.repeat(64) as never,
          conclusion: 'unknown',
          matchedOperation: false,
          nextProgress: { checkpointRevision: 0, eventSequence: 0 },
          now: 2_030 + index,
        })
        if (!recorded.ok) throw new Error(recorded.failure.message)
        auditId = recorded.value.evidenceRef
      }
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        rows = db.prepare('SELECT attempt_id, receipt_json FROM runtime_lifecycle_verifications ORDER BY attempt_number').all() as unknown as Array<{
          attempt_id: string
          receipt_json: string
        }>
      } finally {
        db.close()
      }
    } finally {
      prepared.store.close()
    }
    expect(rows).toHaveLength(2)
    const originalBytes = readFileSync(prepared.path)
    const withReceiptTriggers = (db: DatabaseSync, action: () => void): void => {
      const triggers = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'runtime_lifecycle_verifications'")
        .all() as unknown as Array<{ sql: string }>
      for (const trigger of triggers) {
        const name = /CREATE TRIGGER ([A-Za-z0-9_]+)/.exec(trigger.sql)?.[1]
        if (name !== undefined) db.exec(`DROP TRIGGER "${name}"`)
      }
      try {
        action()
      } finally {
        for (const trigger of triggers) db.exec(trigger.sql)
      }
    }
    const variants: Array<{ name: string; apply: (db: DatabaseSync) => void }> = [
      {
        name: 'malformed-package',
        apply: (db) => db.prepare('UPDATE runtime_lifecycle_verifications SET receipt_json = ? WHERE attempt_id = ?').run('{"v":1}', rows[0]!.attempt_id),
      },
      {
        name: 'duplicate-keys',
        apply: (db) =>
          db
            .prepare('UPDATE runtime_lifecycle_verifications SET receipt_json = ? WHERE attempt_id = ?')
            .run(`{"v":1,${rows[0]!.receipt_json.slice(1)}`, rows[0]!.attempt_id),
      },
      {
        name: 'copied-package',
        apply: (db) =>
          db.prepare('UPDATE runtime_lifecycle_verifications SET receipt_json = ? WHERE attempt_id = ?').run(rows[0]!.receipt_json, rows[1]!.attempt_id),
      },
      {
        name: 'cross-audit',
        apply: (db) =>
          db
            .prepare('UPDATE runtime_lifecycle_verifications SET receipt_json = ? WHERE attempt_id = ?')
            .run(rows[0]!.receipt_json.replace(/("auditId":")[^"]+(")/, '$1audit_missing$2'), rows[0]!.attempt_id),
      },
      {
        name: 'audit-details-package',
        apply: (db) => {
          const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'runtime_audit_log'").all() as unknown as Array<{
            sql: string
          }>
          for (const trigger of triggers) {
            const name = /CREATE TRIGGER ([A-Za-z0-9_]+)/.exec(trigger.sql)?.[1]
            if (name !== undefined) db.exec(`DROP TRIGGER "${name}"`)
          }
          try {
            db.prepare('UPDATE runtime_audit_log SET details_json = ? WHERE id = ?').run('{"v":1}', auditId)
          } finally {
            for (const trigger of triggers) db.exec(trigger.sql)
          }
        },
      },
    ]
    for (const variant of variants) {
      const path = tempDbPath(`d1-receipt-${variant.name}`)
      copyFileSync(prepared.path, path)
      const db = new DatabaseSync(path)
      try {
        withReceiptTriggers(db, () => variant.apply(db))
      } finally {
        db.close()
      }
      const mutated = readFileSync(path)
      expect(mutated.equals(originalBytes), variant.name).toBe(false)
      expect(() => openLifecycleGovernedSqliteStore(path), variant.name).toThrow()
      expect(readFileSync(path).equals(mutated), variant.name).toBe(true)
      const raw = new DatabaseSync(path, { readOnly: true })
      try {
        const count = raw.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications').get() as { count: number }
        expect(Number(count.count), variant.name).toBe(2)
      } finally {
        raw.close()
      }
    }
    const ddlProbe = tempDbPath('d1-receipt-ddl-check')
    copyFileSync(prepared.path, ddlProbe)
    const rawProbe = new DatabaseSync(ddlProbe)
    try {
      withReceiptTriggers(rawProbe, () => {
        expect(() =>
          rawProbe.prepare('UPDATE runtime_lifecycle_verifications SET receipt_json = ? WHERE attempt_id = ?').run('not-json', rows[0]!.attempt_id)
        ).toThrow()
        expect(() => rawProbe.prepare('UPDATE runtime_lifecycle_verifications SET receipt_json = NULL WHERE attempt_id = ?').run(rows[0]!.attempt_id)).toThrow()
      })
    } finally {
      rawProbe.close()
    }
  })

  it('rejects both private entries on the wrong physical version with zero writes and releases locks', () => {
    const ordinaryPath = tempDbPath('d1-ordinary')
    const ordinary = openSqliteStore(ordinaryPath)
    ordinary.close()
    const ordinaryBytes = readFileSync(ordinaryPath)
    expect(() => openLifecycleGovernedSqliteStore(ordinaryPath)).toThrow()
    expect(() => openGovernedSqliteStore(ordinaryPath)).toThrow()
    expect(readFileSync(ordinaryPath).equals(ordinaryBytes)).toBe(true)
    const ordinaryProbe = new DatabaseSync(ordinaryPath)
    try {
      ordinaryProbe.exec('BEGIN IMMEDIATE')
      ordinaryProbe.exec('ROLLBACK')
    } finally {
      ordinaryProbe.close()
    }

    const governancePath = tempDbPath('d1-governance-only')
    const base = openSqliteStore(governancePath)
    base.close()
    enableGovernance(governancePath)
    const governanceBytes = readFileSync(governancePath)
    expect(() => openLifecycleGovernedSqliteStore(governancePath)).toThrow()
    expect(() => enableLifecycleGovernance(governancePath)).toThrow()
    expect(readFileSync(governancePath).equals(governanceBytes)).toBe(true)
    const governanceProbe = new DatabaseSync(governancePath)
    try {
      governanceProbe.exec('BEGIN IMMEDIATE')
      governanceProbe.exec('ROLLBACK')
    } finally {
      governanceProbe.close()
    }
    const ordinaryOnGovernance = openGovernedSqliteStore(governancePath)
    ordinaryOnGovernance.close()
  })
})

describe('P02-30 D2 FIFO, parallel sessions, cancellation race and qualification negatives', () => {
  const acceptAt = async (
    store: ReturnType<typeof openLifecycleGovernedSqliteStore>,
    commandId: string,
    now: number,
    target: { kind: 'new-conversation'; title: string } = { kind: 'new-conversation', title: `T-${commandId}` }
  ): Promise<string> => {
    const accepted = await store.admission.acceptRun({
      scope,
      commandId: commandId as never,
      target,
      text: `hello ${commandId}`,
      request: { requestDigest: 'a'.repeat(64) },
      now,
      routes: [{ path: '/orders' }],
    })
    if (!accepted.ok) throw new Error(accepted.failure.message)
    if (accepted.value.kind !== 'committed') throw new Error('expected committed admission')
    return accepted.value.value.run.id as string
  }

  it('keeps admission order for same-millisecond reverse IDs, clock rollback and reopen', async () => {
    const path = tempDbPath('d2-same-ms')
    seedLifecycle(path)
    let store = openLifecycleGovernedSqliteStore(path)
    try {
      const allIds: string[] = []
      let descendingAt = -1
      for (let index = 0; index < 30; index += 1) {
        allIds.push(await acceptAt(store, `cmd_same_ms_${index}`, 1_000))
        if (allIds.length >= 3) {
          const last = allIds.length - 1
          if (allIds[last - 2]! > allIds[last - 1]! && allIds[last - 1]! > allIds[last]!) {
            descendingAt = last - 2
            break
          }
        }
      }
      expect(descendingAt).toBeGreaterThanOrEqual(0)
      const first = await store.lifecycle!.readRecoveryPage({ scope, limit: 50 })
      if (!first.ok) throw new Error(first.failure.message)
      const admittedOrder = first.value.runs.map((run) => run.runId)
      expect(admittedOrder).toEqual(allIds)
      store.close()
      store = openLifecycleGovernedSqliteStore(path)
      const rolledBack = await acceptAt(store, 'cmd_clock_rollback', 500)
      const second = await store.lifecycle!.readRecoveryPage({ scope, limit: 50 })
      if (!second.ok) throw new Error(second.failure.message)
      const orderAfter = second.value.runs.map((run) => run.runId)
      expect(orderAfter.indexOf(rolledBack)).toBe(orderAfter.length - 1)
      expect(orderAfter.filter((id) => allIds.includes(id))).toEqual(allIds)
      store.close()
      store = openLifecycleGovernedSqliteStore(path)
      const third = await store.lifecycle!.readRecoveryPage({ scope, limit: 50 })
      if (!third.ok) throw new Error(third.failure.message)
      expect(third.value.runs.map((run) => run.runId)).toEqual(orderAfter)
      const paged = await store.lifecycle!.readRecoveryPage({ scope, limit: 2 })
      if (!paged.ok) throw new Error(paged.failure.message)
      expect(paged.value.runs.length).toBe(2)
      expect(paged.value.runs.map((run) => run.runId)).toEqual(orderAfter.slice(0, 2))
    } finally {
      store.close()
    }
  })

  it('allows parallel sessions, cancels ahead of approval, and rejects stale owner/epoch/checkpoint/binding', async () => {
    const path = tempDbPath('d2-parallel-cancel')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const runA = await acceptAt(store, 'cmd_par_a', 1_000)
      const runB = await acceptAt(store, 'cmd_par_b', 1_000)
      const claimA = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_par_claim_a' as never,
        runId: runA as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_a', epoch: 1 },
        now: 2_000,
      })
      const claimB = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_par_claim_b' as never,
        runId: runB as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_b', epoch: 1 },
        now: 2_000,
      })
      expect(claimA.ok).toBe(true)
      expect(claimB.ok).toBe(true)
      if (!claimA.ok || !claimB.ok) throw new Error('parallel claims failed')

      const planA = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_par_plan_a' as never,
        runId: runA as never,
        owner: { instanceId: 'inst_a', epoch: 1 },
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_par_a',
        assistantEntryId: 'entry_par_a',
        assistantText: 'wait for confirmation',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_par_a',
            operationId: 'op_par_a' as never,
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.write"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"7"}',
            capabilityRef: 'cap.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            actualAction: 'write',
            actualTarget: 'orders/7',
            wait: {
              waitId: 'wait_par_a' as never,
              operationId: 'op_par_a' as never,
              kind: 'confirmation',
              inputRevision: 1,
              deadline: 90_000,
            },
          },
        ],
        initialWait: null,
      })
      if (!planA.ok) throw new Error(planA.failure.message)
      const cancelResult = await lifecycle.recordCancellation({
        scope,
        commandId: 'cmd_par_cancel' as never,
        runId: runA as never,
        expectedCheckpointRevision: 2,
        expectedOwner: { instanceId: 'inst_a', epoch: 1 },
        reason: 'user-cancelled',
        now: 2_005,
        audit: {
          action: 'run.cancel',
          actorId: scope.subjectId,
          at: 2_005,
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.cancelled',
        },
      })
      expect(cancelResult.ok).toBe(true)
      const lateApproval = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_par_late_approve' as never,
        runId: runA as never,
        waitId: 'wait_par_a' as never,
        expectedInputRevision: 1,
        decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
        now: 2_006,
      })
      expect(lateApproval.ok).toBe(false)
      const stateA = await lifecycle.readLifecycleRunState({ scope, runId: runA as never })
      if (!stateA.ok) throw new Error(stateA.failure.message)
      expect(stateA.value.calls[0]?.conclusion).toBe('not-executed')
      const cancelledDb = new DatabaseSync(path, { readOnly: true })
      try {
        const row = cancelledDb.prepare('SELECT status, cancel_requested_at FROM runtime_runs WHERE id = ?').get(runA) as {
          status: string
          cancel_requested_at: string | null
        }
        expect(row.status).toBe('waiting')
        expect(row.cancel_requested_at).not.toBeNull()
      } finally {
        cancelledDb.close()
      }

      const runC = await acceptAt(store, 'cmd_par_c', 1_000)
      const claimC = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_par_claim_c' as never,
        runId: runC as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_c', epoch: 1 },
        now: 2_000,
      })
      if (!claimC.ok) throw new Error(claimC.failure.message)
      const planC = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_par_plan_c' as never,
        runId: runC as never,
        owner: { instanceId: 'inst_c', epoch: 1 },
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_par_c',
        assistantEntryId: 'entry_par_c',
        assistantText: 'approved write',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_par_c',
            operationId: 'op_par_c' as never,
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.write"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"7"}',
            capabilityRef: 'cap.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            actualAction: 'write',
            actualTarget: 'orders/7',
            wait: {
              waitId: 'wait_par_c' as never,
              operationId: 'op_par_c' as never,
              kind: 'confirmation',
              inputRevision: 1,
              deadline: 90_000,
            },
          },
        ],
        initialWait: null,
      })
      if (!planC.ok) throw new Error(planC.failure.message)
      const approvalC = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_par_approve_c' as never,
        runId: runC as never,
        waitId: 'wait_par_c' as never,
        expectedInputRevision: 1,
        decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
        now: 2_002,
      })
      if (!approvalC.ok || approvalC.value.approval === undefined) throw new Error('approval C missing')
      const cancelC = await lifecycle.recordCancellation({
        scope,
        commandId: 'cmd_par_cancel_c' as never,
        runId: runC as never,
        expectedCheckpointRevision: 3,
        expectedOwner: { instanceId: 'inst_c', epoch: 1 },
        reason: 'user-cancelled',
        now: 2_005,
        audit: {
          action: 'run.cancel',
          actorId: scope.subjectId,
          at: 2_005,
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.cancelled',
        },
      })
      expect(cancelC.ok).toBe(true)
      const staleConsume = await lifecycle.consumeWriteDispatch({
        scope,
        commandId: 'cmd_par_consume_c' as never,
        runId: runC as never,
        owner: { instanceId: 'inst_c', epoch: 1 },
        operationId: 'op_par_c' as never,
        expectedCheckpointRevision: 3,
        expectedInputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        approval: approvalC.value.approval,
        permissionRef: 'perm_write_1' as never,
        permissionValidUntil: 80_000,
        actualAction: 'write',
        actualTarget: 'orders/7',
        requestDigest: 'b'.repeat(64) as never,
        dispatchId: 'dispatch_par_c' as never,
        now: 2_010,
        batchId: 'batch_par_c' as never,
        waitId: 'wait_par_c' as never,
      })
      expect(staleConsume.ok).toBe(false)

      const approved = await prepareApprovedWrite('d2-negatives')
      try {
        const l = approved.store.lifecycle!
        const wrongOwner = await l.consumeWriteDispatch({
          ...consumeInput(approved, 'dispatch_neg_1', 'cmd_neg_1', 2_010),
          owner: { instanceId: 'inst_wrong', epoch: 1 },
        })
        expect(wrongOwner.ok).toBe(false)
        const wrongEpoch = await l.consumeWriteDispatch({
          ...consumeInput(approved, 'dispatch_neg_1', 'cmd_neg_2', 2_010),
          owner: { instanceId: 'inst_1', epoch: 2 },
        })
        expect(wrongEpoch.ok).toBe(false)
        const wrongCheckpoint = await l.consumeWriteDispatch({
          ...consumeInput(approved, 'dispatch_neg_1', 'cmd_neg_3', 2_010),
          expectedCheckpointRevision: 2,
        })
        expect(wrongCheckpoint.ok).toBe(false)
        const wrongBinding = await l.consumeWriteDispatch({
          ...consumeInput(approved, 'dispatch_neg_1', 'cmd_neg_4', 2_010),
          bindingRevision: 'binding-other',
        })
        expect(wrongBinding.ok).toBe(false)
        const ordinaryBeforeConsume = await l.recordOrdinaryResult({
          scope,
          commandId: 'cmd_neg_ordinary_0' as never,
          runId: approved.runId as never,
          owner,
          expectedCheckpointRevision: 3,
          operationId: approved.operationId as never,
          attemptId: 'attempt_neg_ordinary_0' as never,
          batchId: 'batch_write_1' as never,
          batchAutoAllowed: true,
          resultDigest: 'c'.repeat(64) as never,
          conclusion: 'succeeded',
          resultText: 'approved write must not bypass dispatch',
          isError: false,
          truncated: false,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          nextProgress: { checkpointRevision: 4, eventSequence: 0 },
          now: 2_012,
        })
        expect(ordinaryBeforeConsume.ok).toBe(false)
        const valid = await l.consumeWriteDispatch(consumeInput(approved, 'dispatch_neg_1', 'cmd_neg_5', 2_010))
        if (!valid.ok) throw new Error(valid.failure.message)
        const ordinaryDuringDispatch = await l.recordOrdinaryResult({
          scope,
          commandId: 'cmd_neg_ordinary_1' as never,
          runId: approved.runId as never,
          owner,
          expectedCheckpointRevision: 4,
          operationId: approved.operationId as never,
          attemptId: 'attempt_neg_ordinary_1' as never,
          batchId: 'batch_write_1' as never,
          batchAutoAllowed: true,
          resultDigest: 'c'.repeat(64) as never,
          conclusion: 'succeeded',
          resultText: 'must be rejected',
          isError: false,
          truncated: false,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          nextProgress: { checkpointRevision: 5, eventSequence: 0 },
          now: 2_015,
        })
        expect(ordinaryDuringDispatch.ok).toBe(false)
        const ordinaryWrongOwner = await l.recordOrdinaryResult({
          scope,
          commandId: 'cmd_neg_ordinary_2' as never,
          runId: approved.runId as never,
          owner: { instanceId: 'inst_1', epoch: 2 },
          expectedCheckpointRevision: 4,
          operationId: approved.operationId as never,
          attemptId: 'attempt_neg_ordinary_2' as never,
          batchId: 'batch_write_1' as never,
          batchAutoAllowed: true,
          resultDigest: 'c'.repeat(64) as never,
          conclusion: 'succeeded',
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          nextProgress: { checkpointRevision: 5, eventSequence: 0 },
          now: 2_016,
        })
        expect(ordinaryWrongOwner.ok).toBe(false)
        const wrongOutcomeCheckpoint = await l.recordWriteOutcome({
          scope,
          commandId: 'cmd_neg_outcome_1' as never,
          dispatchId: 'dispatch_neg_1' as never,
          outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
          expectedCheckpointRevision: 3,
          nextProgress: { checkpointRevision: 5, eventSequence: 0 },
          now: 2_020,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
        })
        expect(wrongOutcomeCheckpoint.ok).toBe(false)
        const wrongCapability = await l.recordWriteOutcome({
          scope,
          commandId: 'cmd_neg_outcome_2' as never,
          dispatchId: 'dispatch_neg_1' as never,
          outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
          expectedCheckpointRevision: 4,
          nextProgress: { checkpointRevision: 5, eventSequence: 0 },
          now: 2_020,
          inputRevision: 1,
          capabilityRevision: '2' as never,
          bindingRevision: 'binding-write',
        })
        expect(wrongCapability.ok).toBe(false)
        const outcome = await l.recordWriteOutcome({
          scope,
          commandId: 'cmd_neg_outcome_3' as never,
          dispatchId: 'dispatch_neg_1' as never,
          outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
          expectedCheckpointRevision: 4,
          nextProgress: { checkpointRevision: 5, eventSequence: 0 },
          now: 2_020,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
        })
        if (!outcome.ok) throw new Error(outcome.failure.message)
        const wrongAttempts = await l.claimVerificationAttempt({
          scope,
          commandId: 'cmd_neg_verify_1' as never,
          operationId: approved.operationId as never,
          dispatchId: 'dispatch_neg_1' as never,
          capabilityRevision: '1' as never,
          verificationRevision: 'binding-write',
          expectedAttempts: 1,
          maxAttempts: 2,
          permissionRef: 'perm_read_1' as never,
          boundReadTarget: 'orders/7',
          deadline: 50_000,
          permissionValidUntil: 60_000,
          now: 2_030,
        })
        expect(wrongAttempts.ok).toBe(false)
        const wrongRevision = await l.claimVerificationAttempt({
          scope,
          commandId: 'cmd_neg_verify_2' as never,
          operationId: approved.operationId as never,
          dispatchId: 'dispatch_neg_1' as never,
          capabilityRevision: '1' as never,
          verificationRevision: 'verify-wrong',
          expectedAttempts: 0,
          maxAttempts: 2,
          permissionRef: 'perm_read_1' as never,
          boundReadTarget: 'orders/7',
          deadline: 50_000,
          permissionValidUntil: 60_000,
          now: 2_030,
        })
        expect(wrongRevision.ok).toBe(false)
        const cancelWithoutRequest = await l.finalizeRun({
          scope,
          commandId: 'cmd_neg_cancel_0' as never,
          runId: approved.runId as never,
          expectedCheckpointRevision: 5,
          expectedOwner: owner,
          outcome: 'cancelled',
          now: 2_040,
        })
        expect(cancelWithoutRequest.ok).toBe(false)
        const db = new DatabaseSync(approved.path, { readOnly: true })
        try {
          const dispatches = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }
          expect(Number(dispatches.count)).toBe(1)
          const outcomeRow = db.prepare('SELECT outcome_kind FROM runtime_operations WHERE id = ?').get(approved.operationId) as {
            outcome_kind: string
          }
          expect(outcomeRow.outcome_kind).toBe('unknown')
          const verifications = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications').get() as { count: number }
          expect(Number(verifications.count)).toBe(0)
        } finally {
          db.close()
        }
      } finally {
        approved.store.close()
      }
    } finally {
      store.close()
    }
  })
})

describe('P02-30 D3/T6 SQLite constraint fault, atomic terminal and late evidence', () => {
  const snapRows = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const run = db.prepare('SELECT status, answer, failure_code, failure_message, checkpoint_revision, updated_at FROM runtime_runs').all()
      const entries = db.prepare('SELECT id, kind, assistant_text FROM runtime_session_entries ORDER BY seq').all()
      const events = db.prepare('SELECT seq, type FROM runtime_events ORDER BY seq').all()
      const terminals = db.prepare('SELECT run_id, outcome, answer_entry_id, event_seq, checkpoint_revision FROM runtime_lifecycle_terminals').all()
      const audits = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit').get() as { count: number }
      return { run, entries, events, terminals, auditCount: Number(audits.count) }
    } finally {
      db.close()
    }
  }

  it('rolls back a real SQLite terminal insert fault with zero residue and then finalizes once', async () => {
    const path = tempDbPath('d3-terminal-fault')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const runId = await admit(store, 'cmd_terminal_admit')
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_terminal_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const before = snapRows(path)
      const db = new DatabaseSync(path)
      try {
        db.exec("CREATE TRIGGER fault_terminal_insert BEFORE INSERT ON runtime_lifecycle_terminals BEGIN SELECT RAISE(ABORT, 'injected terminal fault'); END")
      } finally {
        db.close()
      }
      const failedFinalize = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_terminal_final' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        expectedOwner: owner,
        outcome: 'completed',
        finalAnswer: 'authoritative answer',
        now: 2_010,
      })
      expect(failedFinalize.ok).toBe(false)
      const afterFault = snapRows(path)
      expect(afterFault).toEqual(before)
      const faultDb = new DatabaseSync(path)
      try {
        faultDb.exec('DROP TRIGGER fault_terminal_insert')
      } finally {
        faultDb.close()
      }
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_terminal_final' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        expectedOwner: owner,
        outcome: 'completed',
        finalAnswer: 'authoritative answer',
        now: 2_020,
      })
      expect(finalized.ok).toBe(true)
      const afterSuccess = snapRows(path)
      expect(afterSuccess.terminals).toHaveLength(1)
      const assistantEntries = afterSuccess.entries.filter((entry) => (entry as { kind: string }).kind === 'assistant_message') as Array<{
        assistant_text: string
      }>
      expect(assistantEntries).toHaveLength(1)
      expect(assistantEntries[0]?.assistant_text).toBe('authoritative answer')
      expect((afterSuccess.run[0] as { status: string; answer: string }).status).toBe('completed')
      expect((afterSuccess.run[0] as { answer: string }).answer).toBe('authoritative answer')
      const replay = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_terminal_final' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        expectedOwner: owner,
        outcome: 'completed',
        finalAnswer: 'authoritative answer',
        now: 2_030,
      })
      expect(replay.ok).toBe(true)
      if (replay.ok) expect(replay.value.events).toEqual([])
      expect(snapRows(path)).toEqual(afterSuccess)
    } finally {
      store.close()
    }
  })

  it('rejects completed finalization with an unknown operation, then preserves terminal facts on late evidence', async () => {
    const prepared = await prepareApprovedWrite('d3-late-evidence')
    try {
      let lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_late_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      prepared.store.close()
      const reopened = openLifecycleGovernedSqliteStore(prepared.path)
      try {
        lifecycle = reopened.lifecycle!
        const state = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
        if (!state.ok) throw new Error(state.failure.message)
        const unknown = await lifecycle.recordWriteOutcome({
          scope,
          commandId: 'cmd_late_unknown' as never,
          dispatchId: 'dispatch_write_1' as never,
          outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_030 },
          expectedCheckpointRevision: state.value.checkpointRevision,
          nextProgress: { checkpointRevision: state.value.checkpointRevision + 1, eventSequence: 0 },
          now: 2_030,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
        })
        if (!unknown.ok) throw new Error(unknown.failure.message)
        const afterUnknown = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
        if (!afterUnknown.ok) throw new Error(afterUnknown.failure.message)
        const completed = await lifecycle.finalizeRun({
          scope,
          commandId: 'cmd_late_complete' as never,
          runId: prepared.runId as never,
          expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
          expectedOwner: owner,
          outcome: 'completed',
          finalAnswer: 'must not be fabricated',
          now: 2_040,
        })
        expect(completed.ok).toBe(false)
        const failed = await lifecycle.finalizeRun({
          scope,
          commandId: 'cmd_late_final' as never,
          runId: prepared.runId as never,
          expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
          expectedOwner: owner,
          outcome: 'failed',
          failure: { code: 'INTERNAL', message: 'operation outcome unknown', retryable: false },
          now: 2_050,
        })
        expect(failed.ok).toBe(false)
        const afterTerminal = snapRows(prepared.path)
        expect(afterTerminal.terminals).toHaveLength(0)

        const pending = await lifecycle.readPendingVerificationPage({ scope, limit: 10 })
        if (!pending.ok) throw new Error(pending.failure.message)
        const item = pending.value.find((entry) => entry.dispatchId === 'dispatch_write_1')
        if (item === undefined) throw new Error('missing pending verification')
        const claim = await lifecycle.claimVerificationAttempt({
          scope,
          commandId: 'cmd_late_verify_claim' as never,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          capabilityRevision: '1' as never,
          verificationRevision: 'binding-write',
          expectedAttempts: item.attempts,
          maxAttempts: item.maxAttempts,
          permissionRef: 'perm_read_1' as never,
          boundReadTarget: 'orders/7',
          deadline: 50_000,
          permissionValidUntil: 60_000,
          now: 2_060,
        })
        if (!claim.ok) throw new Error(claim.failure.message)
        const evidence = await lifecycle.recordVerificationEvidence({
          scope,
          commandId: 'cmd_late_verify_evidence' as never,
          attemptId: claim.value.attempt.attemptId,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          verificationRevision: 'binding-write',
          evidenceDigest: 'd'.repeat(64) as never,
          conclusion: 'succeeded',
          matchedOperation: true,
          nextProgress: { checkpointRevision: afterUnknown.value.checkpointRevision, eventSequence: 0 },
          now: 2_061,
        })
        expect(evidence.ok).toBe(true)
        const afterEvidence = snapRows(prepared.path)
        expect(afterEvidence.terminals).toEqual(afterTerminal.terminals)
        expect(afterEvidence.entries).toEqual(afterTerminal.entries)
        expect(['completed', 'failed', 'cancelled']).not.toContain((afterEvidence.run[0] as { status: string }).status)
        expect((afterEvidence.run[0] as { answer: string | null }).answer).toBeNull()
        const finishEventsBefore = afterTerminal.events.filter((event) => (event as { type: string }).type === 'run.finished')
        const finishEventsAfter = afterEvidence.events.filter((event) => (event as { type: string }).type === 'run.finished')
        expect(finishEventsAfter).toEqual(finishEventsBefore)
        expect(afterEvidence.events.length).toBeGreaterThan(afterTerminal.events.length)
        const lateState = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
        if (!lateState.ok) throw new Error(lateState.failure.message)
        expect(['completed', 'failed', 'cancelled']).not.toContain(lateState.value.status)
        expect(lateState.value.calls[0]?.conclusion).toBe('succeeded')
      } finally {
        reopened.close()
      }
    } finally {
      prepared.store.close()
    }
  })
  it('pages recovery and pending verification with bounded limit 1-100 and composite cursors', async () => {
    const path = tempDbPath('a10-pages')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const ids: string[] = []
      for (let index = 0; index < 3; index += 1) ids.push(await admit(store, `cmd_a10_${index}`))
      const rejected = await lifecycle.readRecoveryPage({ scope, limit: 101 })
      expect(rejected.ok).toBe(false)
      const seen: string[] = []
      let afterRunId: string | undefined
      for (let page = 0; page < 3; page += 1) {
        const result = await lifecycle.readRecoveryPage({
          scope,
          ...(afterRunId === undefined ? {} : { afterRunId: afterRunId as never }),
          limit: 1,
        })
        if (!result.ok) throw new Error(result.failure.message)
        seen.push(...result.value.runs.map((run) => run.runId))
        if (result.value.nextAfterRunId === null) break
        afterRunId = result.value.nextAfterRunId
      }
      expect(seen).toEqual(ids)
      const tail = await lifecycle.readRecoveryPage({ scope, afterRunId: ids[ids.length - 1] as never, limit: 1 })
      expect(tail.ok).toBe(true)
      if (tail.ok) expect(tail.value.runs).toEqual([])
      const missingCursor = await lifecycle.readRecoveryPage({ scope, afterRunId: 'run_missing' as never, limit: 1 })
      expect(missingCursor.ok).toBe(false)
    } finally {
      store.close()
    }

    const prepared = await prepareApprovedWrite('a10-pending')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_a10_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const rejected = await lifecycle.readPendingVerificationPage({ scope, limit: 101 })
      expect(rejected.ok).toBe(false)
      const first = await lifecycle.readPendingVerificationPage({ scope, limit: 1 })
      if (!first.ok) throw new Error(first.failure.message)
      expect(first.value.map((item) => item.dispatchId)).toEqual(['dispatch_write_1'])
      const after = await lifecycle.readPendingVerificationPage({ scope, limit: 1, afterDispatchId: 'dispatch_write_1' as never })
      expect(after.ok).toBe(true)
      if (after.ok) expect(after.value).toEqual([])
      const missing = await lifecycle.readPendingVerificationPage({ scope, limit: 1, afterDispatchId: 'dispatch_missing' as never })
      expect(missing.ok).toBe(false)
    } finally {
      prepared.store.close()
    }
  })

  it('cancellation finalizes consumed dispatch as unknown outbound without dispatching residue and leaves no answer', async () => {
    const prepared = await prepareApprovedWrite('cancel-consumed-dispatch', true)
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_cancel_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_cancel_finalize' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: state.checkpointRevision,
        expectedOwner: owner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 2_020,
        audit: {
          action: 'run.finalize',
          actorId: scope.subjectId,
          at: 2_020,
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.finalized',
        },
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const calls = db
          .prepare('SELECT operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal')
          .all(prepared.runId) as Array<{
          operation_id: string
          conclusion: string
        }>
        expect(calls).toEqual([
          { operation_id: prepared.operationId, conclusion: 'unknown' },
          { operation_id: 'op_tail_1', conclusion: 'not-executed' },
        ])
        const writeOp = db
          .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_retryable FROM runtime_operations WHERE id = ?')
          .get(prepared.operationId) as { status: string; outcome_kind: string; outcome_outbound: number; outcome_retryable: number }
        expect(writeOp).toEqual({ status: 'unknown', outcome_kind: 'unknown', outcome_outbound: 1, outcome_retryable: 0 })
        const tailOp = db.prepare('SELECT status, outcome_kind, outcome_outbound FROM runtime_operations WHERE id = ?').get('op_tail_1') as {
          status: string
          outcome_kind: string
          outcome_outbound: number
        }
        expect(tailOp).toEqual({ status: 'cancelled', outcome_kind: 'cancelled', outcome_outbound: 0 })
        const openWaits = db.prepare("SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'").get(prepared.runId) as {
          count: number
        }
        expect(Number(openWaits.count)).toBe(0)
        const run = db.prepare('SELECT status, answer FROM runtime_runs WHERE id = ?').get(prepared.runId) as { status: string; answer: string | null }
        expect(run).toEqual({ status: 'cancelled', answer: null })
        const terminal = db.prepare('SELECT outcome, answer_entry_id FROM runtime_lifecycle_terminals WHERE run_id = ?').get(prepared.runId) as {
          outcome: string
          answer_entry_id: string | null
        }
        expect(terminal).toEqual({ outcome: 'cancelled', answer_entry_id: null })
        const finished = db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(prepared.runId) as {
          count: number
        }
        expect(Number(finished.count)).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      prepared.store.close()
    }
  })

  it('rejects old epoch write outcome and progress after a new owner claim', async () => {
    const prepared = await prepareApprovedWrite('old-epoch-write')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_old_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      await lifecycle.releaseRun({
        scope,
        commandId: 'cmd_old_release' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        owner,
        now: 2_020,
      })
      const afterRelease = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterRelease.ok) throw new Error(afterRelease.failure.message)
      const newOwner = { instanceId: 'inst_2', epoch: 2 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_old_claim_new' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: afterRelease.value.checkpointRevision,
        owner: newOwner,
        now: 2_030,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const before = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!before.ok) throw new Error(before.failure.message)
      const outcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_old_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_040 },
        expectedCheckpointRevision: before.value.checkpointRevision,
        nextProgress: { checkpointRevision: before.value.checkpointRevision + 1, eventSequence: 0 },
        now: 2_040,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      expect(outcome.ok).toBe(false)
      const ordinary = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_old_ordinary' as never,
        runId: prepared.runId as never,
        owner,
        expectedCheckpointRevision: before.value.checkpointRevision,
        operationId: prepared.operationId as never,
        attemptId: 'attempt_old_epoch' as never,
        batchId: 'batch_write_1' as never,
        batchAutoAllowed: true,
        resultDigest: 'c'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'stale owner progress',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        nextProgress: { checkpointRevision: before.value.checkpointRevision + 1, eventSequence: 0 },
        now: 2_050,
      })
      expect(ordinary.ok).toBe(false)
      const staleCancel = await lifecycle.recordCancellation({
        scope,
        commandId: 'cmd_old_cancel' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: before.value.checkpointRevision,
        expectedOwner: owner,
        reason: 'stale-owner-cancel',
        now: 2_060,
        audit: {
          action: 'run.cancel',
          actorId: scope.subjectId,
          at: 2_060,
          source: 'subject',
          reason: 'stale-owner-cancel',
          kind: 'run.cancelled',
        },
      })
      expect(staleCancel.ok).toBe(false)
      const after = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!after.ok) throw new Error(after.failure.message)
      expect(after.value.checkpointRevision).toBe(before.value.checkpointRevision)
      expect(after.value.owner).toEqual(newOwner)
      expect(after.value.calls[0]?.conclusion).toBeUndefined()
      expect(after.value.calls[0]?.operationStatus).toBe('dispatching')
    } finally {
      prepared.store.close()
    }
  })

  it('claimed deadline keeps claimed facts and owner without closing or erasing, and blocks reblocking', async () => {
    const path = tempDbPath('claimed-deadline')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const runId = await admit(store, 'cmd_claimed_deadline')
      const blocked = await lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_cd_block' as never,
        runId: runId as never,
        expectedRound: null,
        expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
        blockedAt: 10_000,
        deadline: 20_000,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 10_000,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.blocked',
          roundId: 'placeholder',
          roundRevision: 1,
        },
      })
      if (!blocked.ok) throw new Error(blocked.failure.message)
      const resumed = await lifecycle.resumeAuthorization({
        scope,
        commandId: 'cmd_cd_resume' as never,
        runId: runId as never,
        round: { roundId: blocked.value.id, revision: 1, deadline: 20_000 },
        acceptedRevision: 2,
        grant: { proofRef: 'proof_cd', validUntil: 25_000 },
        contextRef: 'ctx_cd',
        contextValidUntil: 25_000,
        now: 15_000,
        audit: {
          action: 'authorization.resume',
          actorId: scope.subjectId,
          at: 15_000,
          source: 'system',
          reason: 'resumed',
          kind: 'authorization.resumed',
          roundId: blocked.value.id,
          roundRevision: 2,
        },
      })
      if (!resumed.ok) throw new Error(resumed.failure.message)
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_cd_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_cd', epoch: 1 },
        authorizationGate: { roundId: blocked.value.id, revision: 2, deadline: 20_000 },
        now: 19_999,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const before = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!before.ok) throw new Error(before.failure.message)
      const beforeRunRows = new DatabaseSync(path, { readOnly: true })
      let roundBefore: unknown
      let lifecycleBefore: unknown
      try {
        roundBefore = beforeRunRows.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)
        lifecycleBefore = beforeRunRows.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)
      } finally {
        beforeRunRows.close()
      }
      const resolved = await lifecycle.resolveAuthorizationDeadline({
        scope,
        commandId: 'cmd_cd_deadline' as never,
        runId: runId as never,
        round: { roundId: blocked.value.id, revision: 2, deadline: 20_000 },
        now: 20_000,
        audit: {
          action: 'authorization.deadline',
          actorId: scope.subjectId,
          at: 20_000,
          source: 'system',
          reason: 'expired',
          kind: 'authorization.deadline-expired',
          roundId: blocked.value.id,
          roundRevision: 2,
        },
      })
      if (!resolved.ok) throw new Error(resolved.failure.message)
      expect(resolved.value.closed).toBe(false)
      const after = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!after.ok) throw new Error(after.failure.message)
      expect(after.value.openRound?.status).toBe('claimed')
      expect(after.value.owner).toEqual({ instanceId: 'inst_cd', epoch: 1 })
      const afterRows = new DatabaseSync(path, { readOnly: true })
      try {
        expect(afterRows.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual(roundBefore)
        expect(afterRows.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual(lifecycleBefore)
      } finally {
        afterRows.close()
      }
      const reblock = await lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_cd_reblock' as never,
        runId: runId as never,
        expectedRound: null,
        expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
        blockedAt: 20_001,
        deadline: 30_000,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 20_001,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.blocked',
          roundId: 'placeholder',
          roundRevision: 1,
        },
      })
      expect(reblock.ok).toBe(false)
    } finally {
      store.close()
    }
  })

  it('terminal late verification updates only the original operation, audit and event, not call, checkpoint, answer or terminal', async () => {
    const prepared = await prepareApprovedWrite('late-terminal')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumeBase = consumeInput(prepared, 'dispatch_write_1', 'cmd_lt_consume', 2_010)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...consumeBase,
        verifyPlan: { ...consumeBase.verifyPlan, maxAttempts: 3 },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_lt_unknown' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const afterUnknown = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterUnknown.ok) throw new Error(afterUnknown.failure.message)
      const call = afterUnknown.value.calls[0]
      if (call === undefined) throw new Error('missing call')
      const committed = await lifecycle.commitTurn({
        scope,
        commandId: 'cmd_lt_commit' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: afterUnknown.value.checkpointRevision, eventSequence: afterUnknown.value.eventSequence },
        expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
        batchId: 'batch_write_1' as never,
        assistant: {
          messageId: 'entry_write_1',
          toolCallIds: ['call_write_1'],
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_031,
        },
        results: [
          {
            toolCallId: 'call_write_1',
            operationId: prepared.operationId as never,
            resultRef: call.resultRef ?? '',
            conclusion: 'unknown',
            committedAt: 2_031,
          },
        ],
        completion: 'tool-turn',
        nextProgress: { checkpointRevision: afterUnknown.value.checkpointRevision + 1, eventSequence: afterUnknown.value.eventSequence },
        now: 2_031,
      })
      if (!committed.ok) throw new Error(committed.failure.message)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_lt_final' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: committed.value.progress.checkpointRevision,
        expectedOwner: owner,
        outcome: 'completed',
        finalAnswer: 'FINAL_LATE_ANSWER',
        now: 2_040,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const snapshotBefore = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, answer, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId),
            terminal: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
            call: db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId),
            entries: db
              .prepare(
                'SELECT * FROM runtime_session_entries WHERE conversation_id = (SELECT conversation_id FROM runtime_governance_run_admissions WHERE run_id = ?) ORDER BY seq'
              )
              .all(prepared.runId),
            events: db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const before = snapshotBefore()
      const claim = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_lt_claim' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 0,
        maxAttempts: 3,
        permissionRef: 'perm_late' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_050,
      })
      if (!claim.ok) throw new Error(claim.failure.message)
      const secondClaim = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_lt_claim_2' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 1,
        maxAttempts: 3,
        permissionRef: 'perm_late_2' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_055,
      })
      if (!secondClaim.ok) throw new Error(secondClaim.failure.message)
      const recorded = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_lt_evidence' as never,
        attemptId: claim.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 2_060,
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
      expect(recorded.value.operation.conclusion).toBe('succeeded')
      const afterDetermined = (() => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            op: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(prepared.operationId),
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            terminal: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
            call: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId),
            verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number').all('dispatch_write_1'),
            audits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get(),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(prepared.runId),
          })
        } finally {
          db.close()
        }
      })()
      const thirdClaim = await lifecycle.claimVerificationAttempt({
        scope,
        commandId: 'cmd_lt_claim_3' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 2,
        maxAttempts: 3,
        permissionRef: 'perm_late_3' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_065,
      })
      expect(thirdClaim.ok).toBe(false)
      if (!thirdClaim.ok) expect(thirdClaim.failure.message).toBe('operation result already determined')
      const conflicting = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_lt_conflict' as never,
        attemptId: secondClaim.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'f'.repeat(64) as never,
        conclusion: 'failed',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 2_070,
      })
      expect(conflicting.ok).toBe(false)
      if (!conflicting.ok) expect(conflicting.failure.message).toBe('operation result is already determined')
      const replay = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_lt_evidence' as never,
        attemptId: claim.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 2_075,
      })
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.operation.conclusion).toBe('succeeded')
      expect(replay.value.evidenceRef).toBe(recorded.value.evidenceRef)
      expect(replay.value.event.sequence).toBe(recorded.value.event.sequence)
      const afterNegativeAndReplay = (() => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            op: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(prepared.operationId),
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            terminal: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
            call: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId),
            verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number').all('dispatch_write_1'),
            audits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get(),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(prepared.runId),
          })
        } finally {
          db.close()
        }
      })()
      expect(afterNegativeAndReplay).toBe(afterDetermined)
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const op = db.prepare('SELECT outcome_kind, outcome_outbound FROM runtime_operations WHERE id = ?').get(prepared.operationId) as {
          outcome_kind: string
          outcome_outbound: number
        }
        expect(op).toEqual({ outcome_kind: 'succeeded', outcome_outbound: 1 })
        const opEvents = db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'operation.updated'").get(prepared.runId) as {
          count: number
        }
        expect(Number(opEvents.count)).toBeGreaterThanOrEqual(1)
      } finally {
        db.close()
      }
      expect(snapshotBefore()).toBe(before)
    } finally {
      prepared.store.close()
    }
  })

  it('keeps a dispatch without a verification plan out of pending verification with zero reads', async () => {
    const prepared = await prepareApprovedWrite('no-plan-verify', false, 'operation-result')
    try {
      const lifecycle = prepared.store.lifecycle!
      const withPlan = consumeInput(prepared, 'dispatch_write_1', 'cmd_np_consume', 2_010)
      const { verifyPlan: _ignored, ...withoutPlan } = withPlan
      const consumed = await lifecycle.consumeWriteDispatch(withoutPlan as never)
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const stateAfterConsume = stateResult.value
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_np_unknown' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: stateAfterConsume.checkpointRevision,
        nextProgress: { checkpointRevision: stateAfterConsume.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const page = await lifecycle.readPendingVerificationPage({ scope, limit: 10 })
      if (!page.ok) throw new Error(page.failure.message)
      expect(page.value.find((item) => item.dispatchId === 'dispatch_write_1')).toBeUndefined()
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const verification = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications').get() as { count: number }
        expect(Number(verification.count)).toBe(0)
        const dispatch = db.prepare('SELECT max_attempts FROM runtime_lifecycle_dispatches WHERE dispatch_id = ?').get('dispatch_write_1') as {
          max_attempts: number
        }
        expect(dispatch.max_attempts).toBe(0)
      } finally {
        db.close()
      }
    } finally {
      prepared.store.close()
    }
  })

  it('does not overwrite a determined operation on cancelled terminal and reads back identical evidence replay', async () => {
    const prepared = await prepareApprovedWrite('cancel-late-overwrite')
    try {
      const lifecycle = prepared.store.lifecycle!
      const base = consumeInput(prepared, 'dispatch_write_1', 'cmd_clo_consume', 2_010)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...base,
        verifyPlan: { ...base.verifyPlan, maxAttempts: 3 },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_clo_unknown' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const afterUnknown = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterUnknown.ok) throw new Error(afterUnknown.failure.message)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_clo_final' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
        expectedOwner: owner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 2_040,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const claim = (commandId: string, expectedAttempts: number, now: number) =>
        lifecycle.claimVerificationAttempt({
          scope,
          commandId: commandId as never,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          capabilityRevision: '1' as never,
          verificationRevision: 'binding-write',
          expectedAttempts,
          maxAttempts: 3,
          permissionRef: 'perm_clo' as never,
          boundReadTarget: 'orders/7',
          deadline: 50_000,
          permissionValidUntil: 60_000,
          now,
        })
      const firstClaim = await claim('cmd_clo_claim_1', 0, 2_050)
      if (!firstClaim.ok) throw new Error(firstClaim.failure.message)
      const secondClaim = await claim('cmd_clo_claim_2', 1, 2_055)
      if (!secondClaim.ok) throw new Error(secondClaim.failure.message)
      const record = (commandId: string, attemptId: string, evidenceDigest: string, conclusion: 'succeeded' | 'failed', now: number) =>
        lifecycle.recordVerificationEvidence({
          scope,
          commandId: commandId as never,
          attemptId: attemptId as never,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          verificationRevision: 'binding-write',
          evidenceDigest: evidenceDigest as never,
          conclusion,
          matchedOperation: true,
          nextProgress: { checkpointRevision: 0, eventSequence: 0 },
          now,
        })
      const recorded = await record('cmd_clo_evidence_1', firstClaim.value.attempt.attemptId, 'e'.repeat(64), 'succeeded', 2_060)
      if (!recorded.ok) throw new Error(recorded.failure.message)
      expect(recorded.value.operation.conclusion).toBe('succeeded')
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            op: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(prepared.operationId),
            run: db.prepare('SELECT status, answer, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId),
            terminal: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
            call: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId),
            verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number').all('dispatch_write_1'),
            audits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get(),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const before = snapshot()
      const thirdClaim = await claim('cmd_clo_claim_3', 2, 2_065)
      expect(thirdClaim.ok).toBe(false)
      if (!thirdClaim.ok) expect(thirdClaim.failure.message).toBe('operation result already determined')
      const conflict = await record('cmd_clo_conflict', secondClaim.value.attempt.attemptId, 'f'.repeat(64), 'failed', 2_070)
      expect(conflict.ok).toBe(false)
      if (!conflict.ok) expect(conflict.failure.message).toBe('operation result is already determined')
      const replay = await record('cmd_clo_evidence_1', firstClaim.value.attempt.attemptId, 'e'.repeat(64), 'succeeded', 2_075)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.operation.conclusion).toBe('succeeded')
      expect(replay.value.evidenceRef).toBe(recorded.value.evidenceRef)
      expect(replay.value.event.sequence).toBe(recorded.value.event.sequence)
      expect(snapshot()).toBe(before)
      const state = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!state.ok) throw new Error(state.failure.message)
      expect(state.value.status).toBe('cancelled')
      expect(state.value.calls[0]?.conclusion).toBe('unknown')
    } finally {
      prepared.store.close()
    }
  })

  it('discovers cancelled pending verification and rejects wrong target, revision, budget, deadline and concurrent claim losers with zero attempts', async () => {
    const prepared = await prepareApprovedWrite('4a-chain')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_4a_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_4a_unknown' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const afterUnknown = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterUnknown.ok) throw new Error(afterUnknown.failure.message)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_4a_final' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
        expectedOwner: owner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 2_040,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const page = await lifecycle.readPendingVerificationPage({ scope, limit: 10 })
      if (!page.ok) throw new Error(page.failure.message)
      expect(page.value).toContainEqual({
        dispatchId: 'dispatch_write_1',
        runId: prepared.runId,
        operationId: prepared.operationId,
        inputRevision: 1,
        capabilityRevision: '1',
        bindingRevision: 'binding-write',
        verificationRevision: 'binding-write',
        boundReadTarget: 'orders/7',
        readCapabilityRef: 'cap.read',
        maxAttempts: 2,
        attempts: 0,
        verificationDeadline: 50_000,
        conclusion: 'unknown',
      })
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(prepared.runId),
            lifecycleRun: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(prepared.runId),
            operation: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(prepared.operationId),
            call: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ?').all(prepared.runId),
            dispatches: db.prepare('SELECT * FROM runtime_lifecycle_dispatches WHERE run_id = ?').all(prepared.runId),
            verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number').all('dispatch_write_1'),
            audits: db.prepare('SELECT * FROM runtime_audit_log WHERE run_id = ? ORDER BY id').all(prepared.runId),
            events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(prepared.runId),
            receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(prepared.runId),
            terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const baseClaim = {
        scope,
        commandId: 'cmd_4a_claim' as never,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 0,
        maxAttempts: 2,
        permissionRef: 'perm_4a' as never,
        boundReadTarget: 'orders/7',
        deadline: 50_000,
        permissionValidUntil: 60_000,
        now: 2_050,
      }
      const beforeNegatives = snapshot()
      const negatives = [
        ['wrong-target', { boundReadTarget: 'orders/other' }],
        ['wrong-revision', { verificationRevision: 'verify-other' }],
        ['wrong-operation', { operationId: 'op_other' as never }],
        ['wrong-capability', { capabilityRevision: '2' as never }],
        ['wrong-budget', { maxAttempts: 1 }],
        ['wrong-deadline', { deadline: 60_000 }],
        ['expired-deadline', { now: 50_000 }],
        ['expired-permission', { permissionValidUntil: 2_050 }],
        ['wrong-expected-attempts', { expectedAttempts: 1 }],
        ['wrong-scope', { scope: { subjectId: 'subject_b', domainId: 'domain_a' } }],
      ] as const
      for (const [name, mutation] of negatives) {
        const failed = await lifecycle.claimVerificationAttempt({ ...baseClaim, ...mutation } as typeof baseClaim)
        expect(failed.ok, name).toBe(false)
        expect(snapshot(), name).toBe(beforeNegatives)
      }
      const [winner, loser] = await Promise.all([
        lifecycle.claimVerificationAttempt({ ...baseClaim, commandId: 'cmd_4a_race_a' as never }),
        lifecycle.claimVerificationAttempt({ ...baseClaim, commandId: 'cmd_4a_race_b' as never }),
      ])
      const raceResults = [winner, loser]
      expect(raceResults.filter((result) => result.ok)).toHaveLength(1)
      expect(raceResults.filter((result) => !result.ok)).toHaveLength(1)
      const afterRace = snapshot()
      const countAfterRace = await lifecycle.readPendingVerificationPage({ scope, limit: 10 })
      if (!countAfterRace.ok) throw new Error(countAfterRace.failure.message)
      expect(countAfterRace.value.find((item) => item.dispatchId === 'dispatch_write_1')?.attempts).toBe(1)
      const secondClaim = await lifecycle.claimVerificationAttempt({
        ...baseClaim,
        commandId: 'cmd_4a_claim_2' as never,
        expectedAttempts: 1,
        now: 2_055,
      })
      if (!secondClaim.ok) throw new Error(secondClaim.failure.message)
      const afterSecond = snapshot()
      const exhaustive = await lifecycle.claimVerificationAttempt({
        ...baseClaim,
        commandId: 'cmd_4a_claim_3' as never,
        expectedAttempts: 2,
        now: 2_060,
      })
      expect(exhaustive.ok).toBe(false)
      if (!exhaustive.ok) expect(exhaustive.failure.message).toBe('verification budget exhausted')
      expect(snapshot()).toBe(afterSecond)
      const exhaustedPage = await lifecycle.readPendingVerificationPage({ scope, limit: 10 })
      if (!exhaustedPage.ok) throw new Error(exhaustedPage.failure.message)
      expect(exhaustedPage.value.find((item) => item.dispatchId === 'dispatch_write_1')).toBeUndefined()
      const readDb = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const attempts = readDb
          .prepare(
            'SELECT attempt_id, attempt_number, permission_valid_until FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number'
          )
          .all('dispatch_write_1') as Array<{ attempt_id: string; attempt_number: number; permission_valid_until: number }>
        expect(attempts.map((attempt) => attempt.attempt_number)).toEqual([1, 2])
        expect(attempts.map((attempt) => attempt.permission_valid_until)).toEqual([60_000, 60_000])
        expect(new Set(attempts.map((attempt) => attempt.attempt_id)).size).toBe(2)
        const op = readDb.prepare('SELECT outcome_kind, outcome_outbound FROM runtime_operations WHERE id = ?').get(prepared.operationId) as {
          outcome_kind: string
          outcome_outbound: number
        }
        expect(op).toEqual({ outcome_kind: 'unknown', outcome_outbound: 1 })
        const terminal = readDb.prepare('SELECT outcome FROM runtime_lifecycle_terminals WHERE run_id = ?').get(prepared.runId) as {
          outcome: string
        }
        expect(terminal.outcome).toBe('cancelled')
        const eventsBefore = JSON.parse(afterRace).events as unknown[]
        const current = JSON.parse(snapshot()).events as unknown[]
        expect(current).toEqual(eventsBefore)
      } finally {
        readDb.close()
      }
    } finally {
      prepared.store.close()
    }
  })

  it('separates the verification plan deadline from the authorization permission boundary and keeps effective attempts reopenable', async () => {
    const prepared = await prepareApprovedWrite('4a-permission-boundary')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = prepared.store.lifecycle!
      const base = consumeInput(prepared, 'dispatch_write_1', 'cmd_4apb_consume', 2_010)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...base,
        verifyPlan: { ...base.verifyPlan, maxAttempts: 3, verificationDeadline: 100_000 },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_4apb_unknown' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
        now: 2_020,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const claimOn = (target: GovernedLifecycle, commandId: string, expectedAttempts: number, now: number, permissionValidUntil: number) =>
        target.claimVerificationAttempt({
          scope,
          commandId: commandId as never,
          operationId: prepared.operationId as never,
          dispatchId: 'dispatch_write_1' as never,
          capabilityRevision: '1' as never,
          verificationRevision: 'binding-write',
          expectedAttempts,
          maxAttempts: 3,
          permissionRef: 'perm_4apb' as never,
          boundReadTarget: 'orders/7',
          deadline: 100_000,
          permissionValidUntil,
          now,
        })
      const claim = (commandId: string, expectedAttempts: number, now: number, permissionValidUntil: number) =>
        claimOn(lifecycle, commandId, expectedAttempts, now, permissionValidUntil)
      const expiredPermission = await claim('cmd_4apb_claim_expired', 0, 2_050, 2_050)
      expect(expiredPermission.ok).toBe(false)
      if (!expiredPermission.ok) expect(expiredPermission.failure.message).toBe('verification permission expired')
      const first = await claim('cmd_4apb_claim_1', 0, 2_050, 60_000)
      if (!first.ok) throw new Error(first.failure.message)
      expect(first.value.attempt.deadline).toBe(100_000)
      expect(first.value.attempt.permissionValidUntil).toBe(60_000)
      const second = await claim('cmd_4apb_claim_2', 1, 2_060, 90_000)
      if (!second.ok) throw new Error(second.failure.message)
      expect(second.value.attempt.permissionValidUntil).toBe(90_000)
      const lateEvidence = await lifecycle.recordVerificationEvidence({
        scope,
        commandId: 'cmd_4apb_evidence_late' as never,
        attemptId: first.value.attempt.attemptId,
        operationId: prepared.operationId as never,
        dispatchId: 'dispatch_write_1' as never,
        verificationRevision: 'binding-write',
        evidenceDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 60_000,
      })
      expect(lateEvidence.ok).toBe(false)
      if (!lateEvidence.ok) expect(lateEvidence.failure.message).toBe('verification attempt expired')
      prepared.store.close()
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const reopenedLifecycle = reopened.lifecycle!
      const pending = await reopenedLifecycle.readPendingVerificationPage({ scope, limit: 10 })
      if (!pending.ok) throw new Error(pending.failure.message)
      expect(pending.value.find((item) => item.dispatchId === 'dispatch_write_1')?.attempts).toBe(2)
      const afterWritePermission = await claimOn(reopenedLifecycle, 'cmd_4apb_claim_3', 2, 80_000, 90_000)
      if (!afterWritePermission.ok) throw new Error(afterWritePermission.failure.message)
      expect(afterWritePermission.value.attempt.permissionValidUntil).toBe(90_000)
      const atPlanDeadline = await claimOn(reopenedLifecycle, 'cmd_4apb_claim_4', 3, 100_000, 200_000)
      expect(atPlanDeadline.ok).toBe(false)
      if (!atPlanDeadline.ok) expect(atPlanDeadline.failure.message).toBe('verification deadline expired')
      const readDb = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        const rows = readDb
          .prepare(
            'SELECT attempt_number, permission_valid_until, claimed_at FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number'
          )
          .all('dispatch_write_1')
        expect(rows).toEqual([
          { attempt_number: 1, permission_valid_until: 60_000, claimed_at: 2_050 },
          { attempt_number: 2, permission_valid_until: 90_000, claimed_at: 2_060 },
          { attempt_number: 3, permission_valid_until: 90_000, claimed_at: 80_000 },
        ])
      } finally {
        readDb.close()
      }
    } finally {
      reopened?.close()
      prepared.store.close()
    }
  })

  it('7a keeps claimed facts across repeated/wrong deadline probes and drops closure at deadline while keeping L48 late ordinary progress', async () => {
    const prepared = await prepareResumedOrdinary('7a-ordinary-deadline')
    try {
      const lifecycle = prepared.lifecycle
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId),
            round: db.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(prepared.runId),
            lifecycleRun: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(prepared.runId),
            calls: db.prepare('SELECT ordinal, conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(prepared.runId),
            operation: db
              .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE run_id = ?')
              .get(prepared.runId),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(prepared.runId),
            resultAudits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?').get(prepared.runId),
            runAudits: db.prepare('SELECT kind, reason, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(prepared.runId),
            receipts: db.prepare('SELECT kind, command_id FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY rowid').all(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const deadlineInput = (commandId: string, roundId = prepared.roundId, revision = 2, deadline = prepared.deadline, now = prepared.deadline) => ({
        scope,
        commandId: commandId as never,
        runId: prepared.runId as never,
        round: { roundId, revision, deadline },
        now,
        audit: {
          action: 'authorization.deadline',
          actorId: scope.subjectId,
          at: now,
          source: 'system' as const,
          reason: 'expired',
          kind: 'authorization.deadline-expired',
          roundId: prepared.roundId,
          roundRevision: 2,
        },
      })
      const before = snapshot()
      for (const wrong of [
        deadlineInput('cmd_7a_wrong_round', 'round_other'),
        deadlineInput('cmd_7a_wrong_revision', prepared.roundId, 1),
        deadlineInput('cmd_7a_wrong_deadline', prepared.roundId, 2, prepared.deadline + 1),
      ]) {
        const rejected = await lifecycle.resolveAuthorizationDeadline(wrong as never)
        expect(rejected.ok).toBe(false)
        expect(snapshot()).toBe(before)
      }
      for (const commandId of ['cmd_7a_deadline_repeat_1', 'cmd_7a_deadline_repeat_2']) {
        const resolved = await lifecycle.resolveAuthorizationDeadline(deadlineInput(commandId))
        expect(resolved.ok).toBe(true)
        if (resolved.ok) expect(resolved.value.closed).toBe(false)
        expect(snapshot()).toBe(before)
      }
      const competingClaim = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_7a_competing_claim' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: 2,
        owner: { instanceId: 'inst_7a_competing', epoch: 2 },
        expectedOwner: prepared.owner,
        previousOwnerInactive: true,
        authorizationGate: { roundId: prepared.roundId, revision: 2, deadline: prepared.deadline },
        now: prepared.deadline,
      })
      expect(competingClaim.ok).toBe(false)
      expect(snapshot()).toBe(before)

      if (lifecycle.beginCallExecution === undefined) throw new Error('missing beginCallExecution')
      const begun = await lifecycle.beginCallExecution({
        scope,
        runId: prepared.runId as never,
        operationId: 'op_1' as never,
        owner: prepared.owner,
        expectedCheckpointRevision: 2,
        now: 5_000,
      })
      if (!begun.ok) throw new Error(begun.failure.message)
      const afterBegin = snapshot()
      const baseResult = {
        scope,
        runId: prepared.runId as never,
        owner: prepared.owner,
        expectedCheckpointRevision: 2,
        operationId: 'op_1' as never,
        attemptId: 'attempt_op_1_1',
        batchId: 'batch_1',
        batchAutoAllowed: true,
        resultDigest: 'd'.repeat(64),
        conclusion: 'succeeded' as const,
        resultText: 'late ordinary',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        now: prepared.deadline,
      }
      const rejectedClosure = await lifecycle.recordOrdinaryResult({
        ...baseResult,
        commandId: 'cmd_7a_closure_deadline' as never,
        resultRef: 'audit_7a_closure',
        authorizationClosure: {
          round: { roundId: prepared.roundId, revision: 2, deadline: prepared.deadline },
          acceptedRevision: 2,
          authorizedStepId: 'operation.execute',
          executionAuthorizationRevision: 2,
          outcome: 'determinate',
          resultRef: 'audit_7a_closure',
          nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        },
      })
      expect(rejectedClosure.ok).toBe(false)
      if (!rejectedClosure.ok) expect(rejectedClosure.failure.message).toBe('authorization closure after deadline')
      expect(snapshot()).toBe(afterBegin)

      const late = await lifecycle.recordOrdinaryResult({
        ...baseResult,
        commandId: 'cmd_7a_ordinary_late' as never,
      })
      if (!late.ok) throw new Error(late.failure.message)
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId)).toEqual({
          status: 'running',
          checkpoint_revision: 3,
        })
        const round = db
          .prepare('SELECT status, close_reason, closed_at, revision, deadline FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?')
          .get(prepared.runId)
        expect(round).toEqual({
          status: 'claimed',
          close_reason: null,
          closed_at: null,
          revision: 2,
          deadline: prepared.deadline,
        })
        expect(db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').get(prepared.runId)).toEqual({
          conclusion: 'succeeded',
          result_ref: expect.any(String),
        })
        expect(db.prepare('SELECT status, outcome_kind, outcome_outbound FROM runtime_operations WHERE run_id = ?').get(prepared.runId)).toEqual({
          status: 'succeeded',
          outcome_kind: 'succeeded',
          outcome_outbound: 1,
        })
        expect(
          db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'").get(prepared.runId)
        ).toEqual({ count: 0 })
      } finally {
        db.close()
      }
    } finally {
      prepared.store.close()
    }
  })

  it('7a suppresses late confirmed-write progress at claimed deadline and rejects authorization closure at deadline', async () => {
    const prepared = await prepareApprovedWrite('7a-write-deadline')
    const lifecycle = prepared.store.lifecycle!
    try {
      const released = await lifecycle.releaseRun({
        scope,
        commandId: 'cmd_7a_write_release' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: 3,
        owner,
        now: 2_003,
      })
      if (!released.ok) throw new Error(released.failure.message)
      const blocked = await lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_7a_write_block' as never,
        runId: prepared.runId as never,
        expectedRound: null,
        expectedProgress: { checkpointRevision: 3, pendingStep: 'operation.execute' },
        blockedAt: 3_000,
        deadline: 90_000,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 3_000,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.blocked',
          roundId: 'placeholder',
          roundRevision: 1,
        },
      })
      if (!blocked.ok) throw new Error(blocked.failure.message)
      const roundId = blocked.value.id
      const resumed = await lifecycle.resumeAuthorization({
        scope,
        commandId: 'cmd_7a_write_resume' as never,
        runId: prepared.runId as never,
        round: { roundId, revision: 1, deadline: 90_000 },
        acceptedRevision: 2,
        grant: { proofRef: 'proof_7a_write', validUntil: 85_000 },
        contextRef: 'ctx_7a_write',
        contextValidUntil: 80_000,
        now: 4_000,
        audit: {
          action: 'authorization.resume',
          actorId: scope.subjectId,
          at: 4_000,
          source: 'system',
          reason: 'resumed',
          kind: 'authorization.resumed',
          roundId,
          roundRevision: 2,
        },
      })
      if (!resumed.ok) throw new Error(resumed.failure.message)
      const roundOwner = { instanceId: 'inst_7a_write', epoch: 2 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_7a_write_claim' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: 3,
        owner: roundOwner,
        now: 4_500,
        authorizationGate: { roundId, revision: 2, deadline: 90_000 },
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const consumed = await lifecycle.consumeWriteDispatch({
        ...consumeInput(prepared, 'dispatch_7a_write', 'cmd_7a_write_consume', 5_000),
        owner: roundOwner,
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const snapshot = (): string => {
        const db = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId),
            round: db
              .prepare(
                `SELECT round_id, revision, accepted_revision, context_ref, context_valid_until, claimed_epoch,
                        status, close_reason, closed_at, pending_step, checkpoint_revision, deadline
                 FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?`
              )
              .get(prepared.runId),
            call: db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE operation_id = ?').get(prepared.operationId),
            operation: db
              .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE id = ?')
              .get(prepared.operationId),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(prepared.runId),
            determinate: db
              .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'")
              .get(prepared.runId),
          })
        } finally {
          db.close()
        }
      }
      const before = snapshot()
      const nextProgress = { checkpointRevision: 5, eventSequence: 0 }
      const closureRef = 'audit_7a_late_closure'
      const rejectedClosure = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_7a_late_closure' as never,
        dispatchId: 'dispatch_7a_write' as never,
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 90_000 },
        expectedCheckpointRevision: 4,
        nextProgress,
        now: 90_000,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        resultRef: closureRef,
        authorizationClosure: {
          round: { roundId, revision: 2, deadline: 90_000 },
          acceptedRevision: 2,
          authorizedStepId: 'operation.execute',
          executionAuthorizationRevision: 2,
          outcome: 'determinate',
          resultRef: closureRef,
          nextProgress,
        },
      })
      expect(rejectedClosure.ok).toBe(false)
      if (!rejectedClosure.ok) expect(rejectedClosure.failure.message).toBe('authorization closure after deadline')
      expect(snapshot()).toBe(before)

      const late = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_7a_late_outcome' as never,
        dispatchId: 'dispatch_7a_write' as never,
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 90_001 },
        expectedCheckpointRevision: 4,
        nextProgress,
        now: 90_001,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!late.ok) throw new Error(late.failure.message)
      expect(late.value.progress.checkpointRevision).toBe(4)
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId)).toEqual({
          status: 'running',
          checkpoint_revision: 4,
        })
        expect(
          db
            .prepare('SELECT status, close_reason, closed_at, revision, deadline FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?')
            .get(prepared.runId)
        ).toEqual({
          status: 'claimed',
          close_reason: null,
          closed_at: null,
          revision: 2,
          deadline: 90_000,
        })
        expect(db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE operation_id = ?').get(prepared.operationId)).toEqual({
          conclusion: 'succeeded',
          result_ref: expect.any(String),
        })
        expect(db.prepare('SELECT status, outcome_kind, outcome_outbound FROM runtime_operations WHERE id = ?').get(prepared.operationId)).toEqual({
          status: 'succeeded',
          outcome_kind: 'succeeded',
          outcome_outbound: 1,
        })
        expect(
          db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'").get(prepared.runId)
        ).toEqual({ count: 0 })
      } finally {
        db.close()
      }
    } finally {
      prepared.store.close()
    }
  })

  it('card2 settles dangling ordinary dispatching as conservative unknown on cancel while preserving unentered and determined facts', async () => {
    const ready = await prepareResumedOrdinary('card2-ready')
    try {
      const finalized = await ready.lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_card2_ready_cancel' as never,
        runId: ready.runId as never,
        expectedCheckpointRevision: 2,
        expectedOwner: ready.owner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 6_000,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const db = new DatabaseSync(ready.path, { readOnly: true })
      try {
        expect(db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').get(ready.runId)).toEqual({
          conclusion: 'not-executed',
          result_ref: expect.any(String),
        })
        expect(
          db.prepare('SELECT status, outcome_kind, outcome_outbound, outcome_retryable FROM runtime_operations WHERE run_id = ?').get(ready.runId)
        ).toEqual({
          status: 'cancelled',
          outcome_kind: 'cancelled',
          outcome_outbound: 0,
          outcome_retryable: null,
        })
      } finally {
        db.close()
      }
    } finally {
      ready.store.close()
    }

    const dispatching = await prepareResumedOrdinary('card2-dispatching-reopen')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      if (dispatching.lifecycle.beginCallExecution === undefined) throw new Error('missing beginCallExecution')
      const begun = await dispatching.lifecycle.beginCallExecution({
        scope,
        runId: dispatching.runId as never,
        operationId: 'op_1' as never,
        owner: dispatching.owner,
        expectedCheckpointRevision: 2,
        now: 5_000,
      })
      if (!begun.ok) throw new Error(begun.failure.message)
      const beforeClose = new DatabaseSync(dispatching.path, { readOnly: true })
      try {
        expect(
          beforeClose
            .prepare(
              'SELECT c.conclusion, o.status, o.outcome_kind FROM runtime_lifecycle_calls c JOIN runtime_operations o ON o.id = c.operation_id WHERE c.run_id = ?'
            )
            .get(dispatching.runId)
        ).toEqual({ conclusion: null, status: 'dispatching', outcome_kind: null })
        expect(beforeClose.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get()).toEqual({ count: 0 })
      } finally {
        beforeClose.close()
      }
      await dispatching.store.close()
      reopened = openLifecycleGovernedSqliteStore(dispatching.path)
      const lifecycle = reopened.lifecycle!
      const cancelled = await lifecycle.recordCancellation({
        scope,
        commandId: 'cmd_card2_dispatching_cancel' as never,
        runId: dispatching.runId as never,
        expectedCheckpointRevision: 2,
        expectedOwner: dispatching.owner,
        reason: 'user-cancelled',
        now: 6_000,
        audit: {
          action: 'run.cancel',
          actorId: scope.subjectId,
          at: 6_000,
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.cancelled',
        },
      })
      if (!cancelled.ok) throw new Error(cancelled.failure.message)
      const afterCancel = new DatabaseSync(dispatching.path, { readOnly: true })
      try {
        const settledCall = afterCancel.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').get(dispatching.runId) as {
          conclusion: string
          result_ref: string
        }
        expect(settledCall).toEqual({ conclusion: 'unknown', result_ref: expect.any(String) })
        expect(afterCancel.prepare('SELECT code, reason, outbound, ok FROM runtime_audit_log WHERE id = ?').get(settledCall.result_ref)).toEqual({
          code: null,
          reason: 'recovery_unconfirmed',
          outbound: 1,
          ok: 0,
        })
        expect(
          afterCancel
            .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_code, outcome_reason, outcome_retryable FROM runtime_operations WHERE run_id = ?')
            .get(dispatching.runId)
        ).toEqual({
          status: 'unknown',
          outcome_kind: 'unknown',
          outcome_outbound: 1,
          outcome_code: null,
          outcome_reason: 'recovery_unconfirmed',
          outcome_retryable: 0,
        })
        expect(afterCancel.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get()).toEqual({ count: 0 })
        expect(afterCancel.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications').get()).toEqual({ count: 0 })
      } finally {
        afterCancel.close()
      }
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_card2_dispatching_finalize' as never,
        runId: dispatching.runId as never,
        expectedCheckpointRevision: 3,
        expectedOwner: dispatching.owner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 6_001,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const done = new DatabaseSync(dispatching.path, { readOnly: true })
      try {
        expect(done.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?').get(dispatching.runId)).toEqual({ count: 1 })
        expect(done.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(dispatching.runId)).toEqual({ conclusion: 'unknown' })
      } finally {
        done.close()
      }
    } finally {
      reopened?.close()
      dispatching.store.close()
    }

    const determined = await prepareResumedOrdinary('card2-determined')
    try {
      const begun = await determined.lifecycle.beginCallExecution!({
        scope,
        runId: determined.runId as never,
        operationId: 'op_1' as never,
        owner: determined.owner,
        expectedCheckpointRevision: 2,
        now: 5_000,
      })
      if (!begun.ok) throw new Error(begun.failure.message)
      const result = await determined.lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_card2_determined_result' as never,
        runId: determined.runId as never,
        owner: determined.owner,
        expectedCheckpointRevision: 2,
        operationId: 'op_1' as never,
        attemptId: 'attempt_op_1_1',
        batchId: 'batch_1',
        batchAutoAllowed: true,
        resultDigest: 'e'.repeat(64),
        conclusion: 'succeeded',
        resultText: 'determined before cancel',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        now: determined.deadline,
      })
      if (!result.ok) throw new Error(result.failure.message)
      const beforeCancel = new DatabaseSync(determined.path, { readOnly: true })
      let beforeSnapshot = ''
      try {
        beforeSnapshot = JSON.stringify({
          call: beforeCancel.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').get(determined.runId),
          operation: beforeCancel
            .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE run_id = ?')
            .get(determined.runId),
          audits: beforeCancel.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?').get(determined.runId),
        })
      } finally {
        beforeCancel.close()
      }
      const finalized = await determined.lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_card2_determined_cancel' as never,
        runId: determined.runId as never,
        expectedCheckpointRevision: 3,
        expectedOwner: determined.owner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: determined.deadline + 1,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const afterCancel = new DatabaseSync(determined.path, { readOnly: true })
      try {
        expect(
          JSON.stringify({
            call: afterCancel.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?').get(determined.runId),
            operation: afterCancel
              .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE run_id = ?')
              .get(determined.runId),
            audits: afterCancel.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?').get(determined.runId),
          })
        ).toBe(beforeSnapshot)
      } finally {
        afterCancel.close()
      }
    } finally {
      determined.store.close()
    }

    const writeCancel = await prepareApprovedWrite('card2-write-cancel-code')
    try {
      const lifecycle = writeCancel.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(writeCancel, 'dispatch_card2_code', 'cmd_card2_code_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cmd_card2_code_finalize' as never,
        runId: writeCancel.runId as never,
        expectedCheckpointRevision: 4,
        expectedOwner: owner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 2_020,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const db = new DatabaseSync(writeCancel.path, { readOnly: true })
      try {
        const settledCall = db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE operation_id = ?').get(writeCancel.operationId) as {
          conclusion: string
          result_ref: string
        }
        expect(settledCall).toEqual({ conclusion: 'unknown', result_ref: expect.any(String) })
        expect(db.prepare('SELECT code, reason, outbound, ok FROM runtime_audit_log WHERE id = ?').get(settledCall.result_ref)).toEqual({
          code: 'OPERATION_OUTCOME_UNKNOWN',
          reason: 'recovery_unconfirmed',
          outbound: 1,
          ok: 0,
        })
        expect(
          db
            .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_code, outcome_reason, outcome_retryable FROM runtime_operations WHERE id = ?')
            .get(writeCancel.operationId)
        ).toEqual({
          status: 'unknown',
          outcome_kind: 'unknown',
          outcome_outbound: 1,
          outcome_code: null,
          outcome_reason: 'recovery_unconfirmed',
          outcome_retryable: 0,
        })
      } finally {
        db.close()
      }
    } finally {
      writeCancel.store.close()
    }
  })

  it('9b enforces session-head and authorization-gate takeover CAS and rejects old ordinary callbacks', async () => {
    const fullDump = (path: string): string => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
        const out: Record<string, unknown> = {}
        for (const { name } of tables) out[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
        return JSON.stringify(out)
      } finally {
        db.close()
      }
    }
    const readState = async (lifecycle: GovernedLifecycle, runId: string) => {
      const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!state.ok) throw new Error(state.failure.message)
      return state.value
    }

    {
      const path = tempDbPath('9b-session-head')
      seedLifecycle(path)
      const store = openLifecycleGovernedSqliteStore(path)
      try {
        const first = await store.admission.acceptRun({
          scope,
          commandId: 'cmd_9b_head_first' as never,
          target: { kind: 'new-conversation', title: '9b head' },
          text: 'first',
          request: { requestDigest: 'a'.repeat(64) },
          now: 1_000,
          routes: [{ path: '/orders' }],
        })
        if (!first.ok || first.value.kind !== 'committed') throw new Error('first admission failed')
        const firstRunId = first.value.value.run.id as string
        const conversationId = first.value.value.run.conversationId
        const second = await store.admission.acceptRun({
          scope,
          commandId: 'cmd_9b_head_second' as never,
          target: { kind: 'existing-conversation', conversationId },
          text: 'second same millisecond',
          request: { requestDigest: 'b'.repeat(64) },
          now: 1_000,
          routes: [{ path: '/orders' }],
        })
        if (!second.ok || second.value.kind !== 'committed') throw new Error('second admission failed')
        const secondRunId = second.value.value.run.id as string
        const lifecycle = store.lifecycle!
        const before = fullDump(path)
        const laterClaim = await lifecycle.claimRun({
          scope,
          commandId: 'cmd_9b_later_claim' as never,
          runId: secondRunId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: 'inst_later', epoch: 1 },
          now: 2_000,
        })
        expect(laterClaim.ok).toBe(false)
        expect(fullDump(path)).toBe(before)
        const headClaim = await lifecycle.claimRun({
          scope,
          commandId: 'cmd_9b_head_claim' as never,
          runId: firstRunId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: 'inst_old_head', epoch: 1 },
          now: 2_000,
        })
        if (!headClaim.ok) throw new Error(headClaim.failure.message)
        expect(headClaim.value.run.owner).toEqual({ instanceId: 'inst_old_head', epoch: 1 })
        const takeover = await lifecycle.claimRun({
          scope,
          commandId: 'cmd_9b_head_takeover' as never,
          runId: firstRunId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: 'inst_new_head', epoch: 2 },
          expectedOwner: { instanceId: 'inst_old_head', epoch: 1 },
          previousOwnerInactive: true,
          now: 2_001,
        })
        if (!takeover.ok) throw new Error(takeover.failure.message)
        expect(takeover.value.run.owner).toEqual({ instanceId: 'inst_new_head', epoch: 2 })
        const afterTakeover = fullDump(path)
        const staleRetry = await lifecycle.claimRun({
          scope,
          commandId: 'cmd_9b_head_takeover_stale' as never,
          runId: firstRunId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: 'inst_late_head', epoch: 2 },
          expectedOwner: { instanceId: 'inst_old_head', epoch: 1 },
          previousOwnerInactive: true,
          now: 2_002,
        })
        expect(staleRetry.ok).toBe(false)
        expect(fullDump(path)).toBe(afterTakeover)
      } finally {
        store.close()
      }
    }

    {
      const prepared = await prepareResumedOrdinary('9b-gates')
      try {
        const lifecycle = prepared.lifecycle
        const base = {
          scope,
          commandId: 'cmd_9b_gate_base' as never,
          runId: prepared.runId as never,
          expectedCheckpointRevision: 2,
          owner: { instanceId: 'inst_3', epoch: 3 },
          expectedOwner: prepared.owner,
          previousOwnerInactive: true,
          authorizationGate: { roundId: prepared.roundId, revision: 2, deadline: prepared.deadline },
          now: 5_000,
        }
        const before = fullDump(prepared.path)
        const rejections: Array<[string, Record<string, unknown>]> = [
          ['scope', { scope: { subjectId: 'subject_b' as never, domainId: 'domain_a' as never } }],
          ['old-revision', { authorizationGate: { roundId: prepared.roundId, revision: 1, deadline: prepared.deadline } }],
          ['expired-context', { now: 80_000 }],
          ['deadline', { now: prepared.deadline }],
          ['wrong-owner', { expectedOwner: { instanceId: 'inst_other', epoch: 2 } }],
          ['wrong-checkpoint', { expectedCheckpointRevision: 1 }],
        ]
        for (const [label, over] of rejections) {
          const rejected = await lifecycle.claimRun({
            ...base,
            commandId: `cmd_9b_gate_${label}` as never,
            ...over,
          } as never)
          expect(rejected.ok, label).toBe(false)
          expect(fullDump(prepared.path), label).toBe(before)
        }
        const raw = new DatabaseSync(prepared.path)
        try {
          raw.prepare('UPDATE runtime_lifecycle_authorization_rounds SET accepted_revision = 1 WHERE run_id = ?').run(prepared.runId)
        } finally {
          raw.close()
        }
        const afterTamper = fullDump(prepared.path)
        const staleAccepted = await lifecycle.claimRun({
          ...base,
          commandId: 'cmd_9b_gate_accepted' as never,
        })
        expect(staleAccepted.ok).toBe(false)
        expect(fullDump(prepared.path)).toBe(afterTamper)
        const restore = new DatabaseSync(prepared.path)
        try {
          restore.prepare('UPDATE runtime_lifecycle_authorization_rounds SET accepted_revision = 2 WHERE run_id = ?').run(prepared.runId)
        } finally {
          restore.close()
        }
        const valid = await lifecycle.claimRun({
          ...base,
          commandId: 'cmd_9b_gate_valid' as never,
        })
        if (!valid.ok) throw new Error(valid.failure.message)
        expect(valid.value.run.owner).toEqual({ instanceId: 'inst_3', epoch: 3 })
        const afterValid = fullDump(prepared.path)
        const state = await readState(lifecycle, prepared.runId)
        expect(state.checkpointRevision).toBe(2)
        const round = new DatabaseSync(prepared.path, { readOnly: true })
        try {
          expect(
            round
              .prepare('SELECT status, revision, accepted_revision, claimed_epoch FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?')
              .get(prepared.runId)
          ).toEqual({ status: 'claimed', revision: 2, accepted_revision: 2, claimed_epoch: 3 })
        } finally {
          round.close()
        }
        const retry = await lifecycle.claimRun({
          ...base,
          commandId: 'cmd_9b_gate_valid_retry' as never,
        })
        expect(retry.ok).toBe(false)
        expect(fullDump(prepared.path)).toBe(afterValid)
      } finally {
        prepared.store.close()
      }
    }

    {
      const prepared = await prepareResumedOrdinary('9b-ordinary-callback')
      try {
        const lifecycle = prepared.lifecycle
        const takeover = await lifecycle.claimRun({
          scope,
          commandId: 'cmd_9b_ordinary_takeover' as never,
          runId: prepared.runId as never,
          expectedCheckpointRevision: 2,
          owner: { instanceId: 'inst_3', epoch: 3 },
          expectedOwner: prepared.owner,
          previousOwnerInactive: true,
          authorizationGate: { roundId: prepared.roundId, revision: 2, deadline: prepared.deadline },
          now: 5_000,
        })
        if (!takeover.ok) throw new Error(takeover.failure.message)
        const before = fullDump(prepared.path)
        const ordinary = async (
          ownerValue: { instanceId: string; epoch: number },
          commandId: string,
          expectedCheckpointRevision: number,
          nextCheckpoint: number
        ) =>
          lifecycle.recordOrdinaryResult({
            scope,
            commandId: commandId as never,
            runId: prepared.runId as never,
            owner: ownerValue,
            expectedCheckpointRevision,
            operationId: 'op_1' as never,
            attemptId: `attempt_${commandId}`,
            batchId: 'batch_1',
            batchAutoAllowed: true,
            resultDigest: 'd'.repeat(64),
            conclusion: 'succeeded',
            resultText: 'ordinary callback',
            isError: false,
            truncated: false,
            inputRevision: 1,
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-1',
            nextProgress: { checkpointRevision: nextCheckpoint, eventSequence: 0 },
            now: 6_000,
          })
        const oldCallback = await ordinary(prepared.owner, 'cmd_9b_old_ordinary', 2, 3)
        expect(oldCallback.ok).toBe(false)
        expect(fullDump(prepared.path)).toBe(before)
        const successorWrong = await ordinary({ instanceId: 'inst_3', epoch: 3 }, 'cmd_9b_successor_wrong_p', 1, 2)
        expect(successorWrong.ok).toBe(false)
        expect(fullDump(prepared.path)).toBe(before)
        const successor = await ordinary({ instanceId: 'inst_3', epoch: 3 }, 'cmd_9b_successor_ordinary', 2, 3)
        if (!successor.ok) throw new Error(successor.failure.message)
        const after = await readState(lifecycle, prepared.runId)
        expect(after.owner).toEqual({ instanceId: 'inst_3', epoch: 3 })
        expect(after.checkpointRevision).toBe(3)
        expect(after.calls[0]?.conclusion).toBe('succeeded')
      } finally {
        prepared.store.close()
      }
    }
  })

  it('9b attributes a late consumed-write callback to the original dispatch without advancing old owner progress', async () => {
    const fullDump = (path: string): string => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
        const out: Record<string, unknown> = {}
        for (const { name } of tables) out[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
        return JSON.stringify(out)
      } finally {
        db.close()
      }
    }
    const readState = async (lifecycle: GovernedLifecycle, runId: string) => {
      const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!state.ok) throw new Error(state.failure.message)
      return state.value
    }
    const prepared = await prepareApprovedWrite('9b-write-callback', true)
    try {
      const lifecycle = prepared.store.lifecycle!
      const dispatchId = 'dispatch_9b_write'
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, dispatchId, 'cmd_9b_write_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const takeover = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_9b_write_takeover' as never,
        runId: prepared.runId as never,
        expectedCheckpointRevision: 4,
        owner: { instanceId: 'inst_2', epoch: 2 },
        expectedOwner: owner,
        previousOwnerInactive: true,
        now: 2_020,
      })
      if (!takeover.ok) throw new Error(takeover.failure.message)
      const before = fullDump(prepared.path)
      const oldOutcome = (
        over: Partial<Parameters<GovernedLifecycle['recordWriteOutcome']>[0]> = {}
      ): Parameters<GovernedLifecycle['recordWriteOutcome']>[0] => ({
        scope,
        commandId: 'cmd_9b_old_write_success' as never,
        dispatchId: dispatchId as never,
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_030 },
        expectedCheckpointRevision: 4,
        nextProgress: { checkpointRevision: 5, eventSequence: 0 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        ...over,
      })
      const oldDeterminate = await lifecycle.recordWriteOutcome(oldOutcome())
      expect(oldDeterminate.ok).toBe(false)
      expect(fullDump(prepared.path)).toBe(before)
      const oldUnknown = await lifecycle.recordWriteOutcome(
        oldOutcome({
          commandId: 'cmd_9b_old_write_unknown' as never,
          outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_031 },
          expectedCheckpointRevision: 4,
          nextProgress: { checkpointRevision: 4, eventSequence: 0 },
          now: 2_031,
        })
      )
      if (!oldUnknown.ok) throw new Error(oldUnknown.failure.message)
      expect(oldUnknown.value.operation.conclusion).toBe('unknown')
      expect(oldUnknown.value.progress.checkpointRevision).toBe(4)
      const afterUnknown = await readState(lifecycle, prepared.runId)
      expect(afterUnknown.owner).toEqual({ instanceId: 'inst_2', epoch: 2 })
      expect(afterUnknown.checkpointRevision).toBe(4)
      expect(afterUnknown.calls.find((call) => call.operationId === 'op_write_1')?.conclusion).toBe('unknown')
      expect(afterUnknown.calls.find((call) => call.operationId === 'op_tail_1')?.conclusion).toBeUndefined()
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get()).toEqual({ count: 1 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get()).toEqual({ count: 0 })
        expect(
          db
            .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_code, outcome_reason, outcome_retryable FROM runtime_operations WHERE id = ?')
            .get('op_write_1')
        ).toEqual({
          status: 'unknown',
          outcome_kind: 'unknown',
          outcome_outbound: 1,
          outcome_code: null,
          outcome_reason: 'recovery_unconfirmed',
          outcome_retryable: 0,
        })
      } finally {
        db.close()
      }
      const afterAppend = fullDump(prepared.path)
      for (const over of [
        {
          commandId: 'cmd_9b_old_unknown_repeat' as never,
          expectedCheckpointRevision: 4,
          nextProgress: { checkpointRevision: 4, eventSequence: 0 },
        },
        {
          commandId: 'cmd_9b_old_determinate_late' as never,
          expectedCheckpointRevision: 4,
          nextProgress: { checkpointRevision: 5, eventSequence: 0 },
        },
      ]) {
        const rejected = await lifecycle.recordWriteOutcome(oldOutcome(over))
        expect(rejected.ok).toBe(false)
        expect(fullDump(prepared.path)).toBe(afterAppend)
      }
      const successor = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_9b_successor_tail' as never,
        runId: prepared.runId as never,
        owner: { instanceId: 'inst_2', epoch: 2 },
        expectedCheckpointRevision: 4,
        operationId: 'op_tail_1' as never,
        attemptId: 'attempt_successor_tail',
        batchId: 'batch_write_1',
        batchAutoAllowed: true,
        resultDigest: 'f'.repeat(64),
        conclusion: 'succeeded',
        resultText: 'successor tail',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-tail',
        nextProgress: { checkpointRevision: 5, eventSequence: 0 },
        now: 2_040,
      })
      if (!successor.ok) throw new Error(successor.failure.message)
      const afterSuccessor = await readState(lifecycle, prepared.runId)
      expect(afterSuccessor.owner).toEqual({ instanceId: 'inst_2', epoch: 2 })
      expect(afterSuccessor.checkpointRevision).toBe(5)
      expect(afterSuccessor.calls.find((call) => call.operationId === 'op_tail_1')?.conclusion).toBe('succeeded')
      const finalDump = fullDump(prepared.path)
      const oldAfterSuccessor = await lifecycle.recordWriteOutcome(
        oldOutcome({
          commandId: 'cmd_9b_old_after_successor' as never,
          outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_050 },
          expectedCheckpointRevision: 4,
          nextProgress: { checkpointRevision: 5, eventSequence: 0 },
          now: 2_050,
        })
      )
      expect(oldAfterSuccessor.ok).toBe(false)
      expect(fullDump(prepared.path)).toBe(finalDump)
    } finally {
      prepared.store.close()
    }
  })

  it('10a expires real open input and confirmation waits exactly at deadline with one CAS and no fake decision or outbound', async () => {
    const deadline = 30_000
    const deadlineIso = new Date(deadline).toISOString()
    for (const kind of ['input', 'confirmation'] as const) {
      const opened = await prepareOpenWait(`10a-expire-${kind}`, kind, deadline)
      try {
        const { path, store, lifecycle, runId, operationId, waitId } = opened
        const initial = fullDbDump(path)
        const preDb = new DatabaseSync(path, { readOnly: true })
        let beforeEventTypes: string[] = []
        let beforeLastEventSeq = 0
        try {
          beforeEventTypes = (preDb.prepare('SELECT type FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId) as Array<{ type: string }>).map(
            (event) => event.type
          )
          beforeLastEventSeq = Number(
            (preDb.prepare('SELECT last_event_seq FROM runtime_runs WHERE id = ?').get(runId) as { last_event_seq: number }).last_event_seq
          )
        } finally {
          preDb.close()
        }
        const beforeState = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
        expect(beforeState.ok).toBe(true)
        if (beforeState.ok) {
          expect(beforeState.value.checkpointRevision).toBe(2)
          expect(beforeState.value.openWaits).toHaveLength(1)
          expect(beforeState.value.openWaits[0]).toMatchObject({ id: waitId, state: 'open', deadline })
        }

        const early = await lifecycle.resolveWait({
          scope,
          commandId: `cmd_10a_early_${kind}` as never,
          runId: runId as never,
          waitId: waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline - 1 },
          now: deadline - 1,
        })
        expect(early.ok).toBe(false)
        if (!early.ok) expect(early.failure.kind).toBe('deadline-expired')
        expect(fullDbDump(path)).toBe(initial)

        const stale = await lifecycle.resolveWait({
          scope,
          commandId: `cmd_10a_stale_${kind}` as never,
          runId: runId as never,
          waitId: waitId as never,
          expectedInputRevision: 2,
          decision: { kind: 'expire', at: deadline },
          now: deadline,
        })
        expect(stale.ok).toBe(false)
        if (!stale.ok) expect(stale.failure.kind).toBe('invalid-precondition')
        expect(fullDbDump(path)).toBe(initial)

        if (kind === 'confirmation') {
          const approveAtDeadline = await lifecycle.resolveWait({
            scope,
            commandId: 'cmd_10a_approve_at_deadline' as never,
            runId: runId as never,
            waitId: waitId as never,
            expectedInputRevision: 1,
            decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
            now: deadline,
          })
          expect(approveAtDeadline.ok).toBe(false)
          if (!approveAtDeadline.ok) expect(approveAtDeadline.failure.kind).toBe('deadline-expired')
          expect(fullDbDump(path)).toBe(initial)
        }

        const commandId = `cmd_10a_expire_${kind}`
        const expired = await lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: runId as never,
          waitId: waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline,
        })
        expect(expired.ok).toBe(true)
        if (!expired.ok) throw new Error(expired.failure.message)
        expect(expired.value.wait).toMatchObject({ id: waitId, state: 'expired', resolvedAt: deadline })
        expect(expired.value.progress.checkpointRevision).toBe(3)
        expect(expired.value.operationStatus).toBe('expired')
        expect(expired.value.decisionId).toBeUndefined()
        expect(expired.value.wakeScheduler).toBe(false)

        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, resolved_at, decision_id, input_version FROM runtime_waits WHERE id = ?').get(waitId)).toEqual({
            status: 'expired',
            resolved_at: deadlineIso,
            decision_id: null,
            input_version: 1,
          })
          const operationRow = db
            .prepare(
              `SELECT status, outcome_kind, outcome_outbound, outcome_code, outcome_reason, outcome_retryable,
                      outcome_wait_id, outcome_decision_id, current_wait_id, decision_id, decision_actor_id, input_version
               FROM runtime_operations WHERE id = ?`
            )
            .get(operationId)
          expect(operationRow).toEqual({
            status: 'expired',
            outcome_kind: 'expired',
            outcome_outbound: 0,
            outcome_code: null,
            outcome_reason: null,
            outcome_retryable: null,
            outcome_wait_id: waitId,
            outcome_decision_id: null,
            current_wait_id: null,
            decision_id: null,
            decision_actor_id: null,
            input_version: 1,
          })
          const callRow = db
            .prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?')
            .get(runId, operationId) as { conclusion: string; result_ref: string }
          expect(callRow.conclusion).toBe('not-executed')
          const auditRow = db
            .prepare('SELECT operation_id, input_version, decision_id, outbound, ok, code, reason, output_json FROM runtime_audit_log WHERE id = ?')
            .get(callRow.result_ref) as {
            operation_id: string
            input_version: number
            decision_id: string | null
            outbound: number
            ok: number
            code: string
            reason: string
            output_json: string
          }
          expect(auditRow).toMatchObject({
            operation_id: operationId,
            input_version: 1,
            decision_id: null,
            outbound: 0,
            ok: 0,
            code: 'WAIT_EXPIRED',
            reason: 'expired',
          })
          expect(JSON.parse(auditRow.output_json)).toEqual({ text: '该调用未执行。', isError: true, truncated: false })
          const events = db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId) as Array<{
            seq: number
            type: string
            payload: string
          }>
          expect(events.map((event) => event.type).slice(0, beforeEventTypes.length)).toEqual(beforeEventTypes)
          expect(events.slice(beforeEventTypes.length).map((event) => event.type)).toEqual(['wait.closed', 'operation.updated', 'run.status'])
          expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
          expect(JSON.parse(events[events.length - 1]!.payload)).toEqual({ status: 'waiting', waitingCount: 0 })
          expect(events.filter((event) => event.type === 'decision.recorded')).toHaveLength(0)
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_input_submissions WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
          const receipts = db.prepare('SELECT kind, command_id, target_id, result_json FROM runtime_lifecycle_receipts WHERE run_id = ?').all(runId) as Array<{
            kind: string
            command_id: string
            target_id: string
            result_json: string
          }>
          expect(receipts).toHaveLength(1)
          expect(receipts[0]).toMatchObject({ kind: 'wait.decision', command_id: commandId, target_id: waitId })
          expect(JSON.parse(receipts[0]!.result_json)).toEqual({ waitId, operationStatus: 'expired' })
          expect(db.prepare('SELECT status, checkpoint_revision, last_event_seq FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            status: 'waiting',
            checkpoint_revision: 3,
            last_event_seq: beforeLastEventSeq + 3,
          })
        } finally {
          db.close()
        }

        const afterExpiry = fullDbDump(path)
        const replay = await lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: runId as never,
          waitId: waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline + 1,
        })
        expect(replay.ok).toBe(true)
        if (replay.ok) {
          expect(replay.value.replayed).toBe(true)
          expect(replay.value.progress.checkpointRevision).toBe(3)
        }
        expect(fullDbDump(path)).toBe(afterExpiry)

        const conflict = await lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: runId as never,
          waitId: waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline + 1 },
          now: deadline + 1,
        })
        expect(conflict.ok).toBe(false)
        if (!conflict.ok) expect(conflict.failure.kind).toBe('conflict')
        expect(fullDbDump(path)).toBe(afterExpiry)

        const second = await lifecycle.resolveWait({
          scope,
          commandId: `cmd_10a_expire_second_${kind}` as never,
          runId: runId as never,
          waitId: waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline + 1 },
          now: deadline + 1,
        })
        expect(second.ok).toBe(false)
        if (!second.ok) expect(second.failure.kind).toBe('invalid-precondition')
        expect(fullDbDump(path)).toBe(afterExpiry)
        void store
      } finally {
        opened.store.close()
      }
    }
  }, 30_000)

  it('10a rejects cancelled and submitted or decided wait losers without writes or second facts', async () => {
    const deadline = 30_000

    {
      const opened = await prepareOpenWait('10a-cancel-winner', 'confirmation', deadline)
      try {
        const cancelled = await opened.lifecycle.recordCancellation({
          scope,
          commandId: 'cmd_10a_cancel' as never,
          runId: opened.runId as never,
          expectedCheckpointRevision: 2,
          expectedOwner: owner,
          reason: 'user-cancelled',
          now: deadline - 1,
          audit: {
            action: 'run.cancel',
            actorId: scope.subjectId,
            at: deadline - 1,
            source: 'subject',
            reason: 'user-cancelled',
            kind: 'run.cancelled',
          },
        })
        expect(cancelled.ok).toBe(true)
        const afterCancel = fullDbDump(opened.path)
        const db = new DatabaseSync(opened.path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?').get(opened.waitId)).toEqual({
            status: 'cancelled',
            resolved_at: new Date(deadline - 1).toISOString(),
            decision_id: null,
          })
          expect(
            db
              .prepare('SELECT status, outcome_kind, outcome_outbound, current_wait_id, decision_id FROM runtime_operations WHERE id = ?')
              .get(opened.operationId)
          ).toEqual({
            status: 'cancelled',
            outcome_kind: 'cancelled',
            outcome_outbound: 0,
            current_wait_id: null,
            decision_id: null,
          })
          expect(
            db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?').get(opened.runId, opened.operationId)
          ).toEqual({ conclusion: 'not-executed' })
          expect(db.prepare('SELECT code FROM runtime_audit_log WHERE run_id = ?').all(opened.runId)).toEqual([{ code: 'OPERATION_NOT_EXECUTED' }])
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
        } finally {
          db.close()
        }
        const expiry = await opened.lifecycle.resolveWait({
          scope,
          commandId: 'cmd_10a_cancel_loser' as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline,
        })
        expect(expiry.ok).toBe(false)
        if (!expiry.ok) {
          expect(expiry.failure.kind).toBe('invalid-precondition')
          expect(expiry.failure.message).toBe('run is cancelled')
        }
        expect(fullDbDump(opened.path)).toBe(afterCancel)
      } finally {
        opened.store.close()
      }
    }

    {
      const opened = await prepareOpenWait('10a-submit-winner', 'input', deadline)
      try {
        const submitted = await opened.lifecycle.resolveWait({
          scope,
          commandId: 'cmd_10a_submit_winner' as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: {
            kind: 'submit',
            submissionId: 'sub_10a_winner',
            values: { name: 'x' },
            submittedBy: scope.subjectId,
          },
          submitPreparation: submitPreparation('b'.repeat(64), '{"id":"1","_action":"read","_target":"orders/1","name":"x"}', deadline - 1),
          now: deadline - 1,
        })
        expect(submitted.ok).toBe(true)
        if (!submitted.ok) throw new Error(submitted.failure.message)
        expect(submitted.value.operationStatus).toBe('ready')
        const afterSubmit = fullDbDump(opened.path)
        const db = new DatabaseSync(opened.path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?').get(opened.waitId)).toEqual({
            status: 'submitted',
            resolved_at: new Date(deadline - 1).toISOString(),
            decision_id: null,
          })
          expect(db.prepare('SELECT status, input_version, current_wait_id, decision_id FROM runtime_operations WHERE id = ?').get(opened.operationId)).toEqual(
            { status: 'ready', input_version: 2, current_wait_id: null, decision_id: null }
          )
          expect(
            db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?').get(opened.runId, opened.operationId)
          ).toEqual({ conclusion: null })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_input_submissions WHERE run_id = ?').get(opened.runId)).toEqual({ count: 1 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ?').get(opened.runId)).toEqual({ count: 1 })
          expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(opened.runId)).toEqual({
            status: 'running',
            checkpoint_revision: 3,
          })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
        } finally {
          db.close()
        }
        for (const expectedInputRevision of [1, 2]) {
          const expiry = await opened.lifecycle.resolveWait({
            scope,
            commandId: `cmd_10a_submit_loser_${expectedInputRevision}` as never,
            runId: opened.runId as never,
            waitId: opened.waitId as never,
            expectedInputRevision,
            decision: { kind: 'expire', at: deadline },
            now: deadline,
          })
          expect(expiry.ok).toBe(false)
          if (!expiry.ok) {
            expect(expiry.failure.kind).toBe('invalid-precondition')
            expect(expiry.failure.message).toBe('wait is not open')
          }
          expect(fullDbDump(opened.path)).toBe(afterSubmit)
        }
      } finally {
        opened.store.close()
      }
    }

    {
      const opened = await prepareOpenWait('10a-decision-winner', 'confirmation', deadline)
      try {
        const approved = await opened.lifecycle.resolveWait({
          scope,
          commandId: 'cmd_10a_approve_winner' as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
          now: deadline - 1,
        })
        expect(approved.ok).toBe(true)
        if (!approved.ok) throw new Error(approved.failure.message)
        expect(approved.value.operationStatus).toBe('ready')
        const afterDecision = fullDbDump(opened.path)
        const db = new DatabaseSync(opened.path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?').get(opened.waitId)).toMatchObject({
            status: 'approved',
            resolved_at: new Date(deadline - 1).toISOString(),
          })
          expect(db.prepare('SELECT status, current_wait_id, decision_id FROM runtime_operations WHERE id = ?').get(opened.operationId)).toMatchObject({
            status: 'ready',
            current_wait_id: null,
          })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?').get(opened.runId)).toEqual({ count: 1 })
          expect(db.prepare('SELECT action FROM runtime_decisions WHERE run_id = ?').all(opened.runId)).toEqual([{ action: 'approve' }])
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?').get(opened.runId)).toEqual({ count: 1 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
        } finally {
          db.close()
        }
        const expiry = await opened.lifecycle.resolveWait({
          scope,
          commandId: 'cmd_10a_decision_loser' as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline,
        })
        expect(expiry.ok).toBe(false)
        if (!expiry.ok) {
          expect(expiry.failure.kind).toBe('invalid-precondition')
          expect(expiry.failure.message).toBe('wait is not open')
        }
        expect(fullDbDump(opened.path)).toBe(afterDecision)
      } finally {
        opened.store.close()
      }
    }
  }, 30_000)

  it('10a rolls back whole expiry on commit fault and retries idempotently after reopen', async () => {
    const deadline = 30_000

    {
      const opened = await prepareOpenWait('10a-fault-before', 'confirmation', deadline)
      const initial = fullDbDump(opened.path)
      const beforeEvents = runEventCount(opened.path, opened.runId)
      const commandId = 'cmd_10a_fault_before'
      const failed = await withCommitFault('before', () =>
        opened.lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline,
        })
      )
      expect(failed.ok).toBe(false)
      if (!failed.ok) expect(failed.failure.kind).toBe('storage-failure')
      opened.store.close()
      expect(fullDbDump(opened.path)).toBe(initial)

      const reopened = openLifecycleGovernedSqliteStore(opened.path)
      try {
        const lifecycle = reopened.lifecycle!
        const beforeRetry = await lifecycle.readLifecycleRunState({ scope, runId: opened.runId as never })
        expect(beforeRetry.ok).toBe(true)
        if (beforeRetry.ok) {
          expect(beforeRetry.value.openWaits).toHaveLength(1)
          expect(beforeRetry.value.checkpointRevision).toBe(2)
        }
        const retried = await lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline + 1,
        })
        expect(retried.ok).toBe(true)
        if (retried.ok) expect(retried.value.progress.checkpointRevision).toBe(3)
        const afterRetry = fullDbDump(opened.path)
        const db = new DatabaseSync(opened.path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?').get(opened.waitId)).toEqual({
            status: 'expired',
            resolved_at: new Date(deadline + 1).toISOString(),
            decision_id: null,
          })
          expect(
            db
              .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_wait_id, current_wait_id FROM runtime_operations WHERE id = ?')
              .get(opened.operationId)
          ).toEqual({
            status: 'expired',
            outcome_kind: 'expired',
            outcome_outbound: 0,
            outcome_wait_id: opened.waitId,
            current_wait_id: null,
          })
          expect(
            db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?').get(opened.runId, opened.operationId)
          ).toEqual({
            conclusion: 'not-executed',
          })
          expect(db.prepare('SELECT code FROM runtime_audit_log WHERE run_id = ?').all(opened.runId)).toEqual([{ code: 'WAIT_EXPIRED' }])
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ?').get(opened.runId)).toEqual({ count: 1 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(opened.runId)).toEqual({ count: beforeEvents + 3 })
        } finally {
          db.close()
        }
        const replay = await lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline + 2,
        })
        expect(replay.ok).toBe(true)
        if (replay.ok) expect(replay.value.replayed).toBe(true)
        expect(fullDbDump(opened.path)).toBe(afterRetry)
      } finally {
        reopened.close()
      }
    }

    {
      const opened = await prepareOpenWait('10a-fault-after', 'input', deadline)
      const initial = fullDbDump(opened.path)
      const beforeEvents = runEventCount(opened.path, opened.runId)
      const commandId = 'cmd_10a_fault_after'
      const failed = await withCommitFault('after', () =>
        opened.lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline,
        })
      )
      expect(failed.ok).toBe(false)
      if (!failed.ok) expect(failed.failure.kind).toBe('storage-failure')
      opened.store.close()
      const afterCommit = fullDbDump(opened.path)
      expect(afterCommit).not.toBe(initial)

      const reopened = openLifecycleGovernedSqliteStore(opened.path)
      try {
        const lifecycle = reopened.lifecycle!
        const state = await lifecycle.readLifecycleRunState({ scope, runId: opened.runId as never })
        expect(state.ok).toBe(true)
        if (state.ok) {
          expect(state.value.openWaits).toHaveLength(0)
          expect(state.value.checkpointRevision).toBe(3)
        }
        const db = new DatabaseSync(opened.path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?').get(opened.waitId)).toEqual({
            status: 'expired',
            resolved_at: new Date(deadline).toISOString(),
            decision_id: null,
          })
          expect(
            db
              .prepare('SELECT status, outcome_kind, outcome_outbound, outcome_wait_id, current_wait_id FROM runtime_operations WHERE id = ?')
              .get(opened.operationId)
          ).toEqual({
            status: 'expired',
            outcome_kind: 'expired',
            outcome_outbound: 0,
            outcome_wait_id: opened.waitId,
            current_wait_id: null,
          })
          expect(
            db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?').get(opened.runId, opened.operationId)
          ).toEqual({
            conclusion: 'not-executed',
          })
          expect(db.prepare('SELECT code FROM runtime_audit_log WHERE run_id = ?').all(opened.runId)).toEqual([{ code: 'WAIT_EXPIRED' }])
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?').get(opened.runId)).toEqual({ count: 0 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ?').get(opened.runId)).toEqual({ count: 1 })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(opened.runId)).toEqual({ count: beforeEvents + 3 })
        } finally {
          db.close()
        }
        const replay = await lifecycle.resolveWait({
          scope,
          commandId: commandId as never,
          runId: opened.runId as never,
          waitId: opened.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'expire', at: deadline },
          now: deadline + 1,
        })
        expect(replay.ok).toBe(true)
        if (replay.ok) expect(replay.value.replayed).toBe(true)
        expect(fullDbDump(opened.path)).toBe(afterCommit)
      } finally {
        reopened.close()
      }
    }
  }, 30_000)

  it('11a persists a complete ordered multi-wait batch, opens only the first wait, and rolls back invalid second waits or plan faults', async () => {
    const plan = async (
      lifecycle: GovernedLifecycle,
      runId: string,
      prefix: string,
      overrides: {
        readonly secondDeadline?: number
        readonly secondOperationId?: string
        readonly secondKind?: 'input' | 'confirmation'
        readonly secondInputRevision?: number
        readonly secondWaitId?: string
      } = {}
    ) =>
      lifecycle.recordBatchPlan({
        scope,
        commandId: `cmd_plan_${prefix}` as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: `batch_${prefix}` as never,
        assistantEntryId: `entry_${prefix}`,
        assistantText: '11a multi wait batch',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: `call_${prefix}_1`,
            operationId: `op_${prefix}_1` as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"1"}',
            capabilityRef: 'cap.orders.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-read',
            actualAction: 'read',
            actualTarget: 'orders/1',
            wait: null,
          },
          {
            toolCallId: `call_${prefix}_2`,
            operationId: `op_${prefix}_2` as never,
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.write"}',
            argsDigest: 'c'.repeat(64),
            executionArgs: '{"id":"2"}',
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            actualAction: 'write',
            actualTarget: 'orders/2',
            wait: {
              waitId: `wait_${prefix}_2` as never,
              operationId: `op_${prefix}_2` as never,
              kind: 'confirmation' as const,
              inputRevision: 1,
              deadline: 90_000,
            },
          },
          {
            toolCallId: `call_${prefix}_3`,
            operationId: `op_${prefix}_3` as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'd'.repeat(64),
            executionArgs: '{"id":"3"}',
            capabilityRef: 'cap.orders.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-read',
            actualAction: 'read',
            actualTarget: 'orders/3',
            wait: {
              waitId: (overrides.secondWaitId ?? `wait_${prefix}_3`) as never,
              operationId: (overrides.secondOperationId ?? `op_${prefix}_3`) as never,
              kind: overrides.secondKind ?? ('input' as const),
              inputRevision: overrides.secondInputRevision ?? 1,
              deadline: overrides.secondDeadline ?? 90_000,
              form: { missing: ['note'], fields: [] },
            },
          },
          {
            toolCallId: `call_${prefix}_4`,
            operationId: `op_${prefix}_4` as never,
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.write"}',
            argsDigest: 'e'.repeat(64),
            executionArgs: '{"id":"4"}',
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            actualAction: 'write',
            actualTarget: 'orders/4',
            wait: {
              waitId: `wait_${prefix}_4` as never,
              operationId: `op_${prefix}_4` as never,
              kind: 'confirmation' as const,
              inputRevision: 1,
              deadline: 90_000,
            },
          },
        ],
        initialWait: null,
      })

    {
      const path = tempDbPath('11a-plan')
      seedLifecycle(path)
      const store = openLifecycleGovernedSqliteStore(path)
      try {
        const lifecycle = store.lifecycle!
        const runId = await admit(store, 'cmd_admit_11a_plan')
        expect(
          (
            await lifecycle.claimRun({
              scope,
              commandId: 'cmd_claim_11a_plan' as never,
              runId: runId as never,
              expectedCheckpointRevision: 1,
              owner,
              now: 2_000,
            })
          ).ok
        ).toBe(true)
        const planned = await plan(lifecycle, runId, '11a')
        expect(planned.ok).toBe(true)
        if (!planned.ok) throw new Error(planned.failure.message)
        expect(planned.value.batchId).toBe('batch_11a')
        expect(planned.value.wait).toMatchObject({
          id: 'wait_11a_2',
          operationId: 'op_11a_2',
          kind: 'confirmation',
          state: 'open',
        })
        expect(planned.value.progress).toMatchObject({ checkpointRevision: 2, waitSequence: 1 })
        expect(planned.value.wakeScheduler).toBe(false)
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect(db.prepare('SELECT call_count, ordinal, assistant_entry_id FROM runtime_lifecycle_batches WHERE run_id = ?').all(runId)).toEqual([
            { call_count: 4, ordinal: 1, assistant_entry_id: 'entry_11a' },
          ])
          expect(
            db.prepare('SELECT ordinal, tool_call_id, operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId)
          ).toEqual([
            { ordinal: 1, tool_call_id: 'call_11a_1', operation_id: 'op_11a_1', conclusion: null },
            { ordinal: 2, tool_call_id: 'call_11a_2', operation_id: 'op_11a_2', conclusion: null },
            { ordinal: 3, tool_call_id: 'call_11a_3', operation_id: 'op_11a_3', conclusion: null },
            { ordinal: 4, tool_call_id: 'call_11a_4', operation_id: 'op_11a_4', conclusion: null },
          ])
          expect(
            db
              .prepare(
                'SELECT operation_id, input_revision, rule_kind, input_digest FROM runtime_lifecycle_evidence_rules WHERE run_id = ? ORDER BY operation_id'
              )
              .all(runId)
          ).toEqual([
            { operation_id: 'op_11a_1', input_revision: 1, rule_kind: 'operation-result', input_digest: 'b'.repeat(64) },
            { operation_id: 'op_11a_2', input_revision: 1, rule_kind: 'operation-result', input_digest: 'c'.repeat(64) },
            { operation_id: 'op_11a_3', input_revision: 1, rule_kind: 'operation-result', input_digest: 'd'.repeat(64) },
            { operation_id: 'op_11a_4', input_revision: 1, rule_kind: 'operation-result', input_digest: 'e'.repeat(64) },
          ])
          expect(db.prepare('SELECT id, operation_id, kind, status FROM runtime_waits WHERE run_id = ?').all(runId)).toEqual([
            { id: 'wait_11a_2', operation_id: 'op_11a_2', kind: 'approval', status: 'open' },
          ])
          expect(db.prepare('SELECT id, status, current_wait_id FROM runtime_operations WHERE run_id = ? ORDER BY id').all(runId)).toEqual([
            { id: 'op_11a_1', status: 'ready', current_wait_id: null },
            { id: 'op_11a_2', status: 'awaiting_approval', current_wait_id: 'wait_11a_2' },
            { id: 'op_11a_3', status: 'awaiting_input', current_wait_id: null },
            { id: 'op_11a_4', status: 'awaiting_approval', current_wait_id: null },
          ])
          expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            status: 'waiting',
            checkpoint_revision: 2,
          })
          expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
            owner_instance: 'inst_1',
            owner_epoch: 1,
          })
          expect(
            db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type IN ('wait.opened','wait.resolved','wait.expired')").get(runId)
          ).toEqual({ count: 1 })
          expect(db.prepare('SELECT type FROM runtime_events WHERE run_id = ? ORDER BY seq DESC LIMIT 2').all(runId)).toEqual([
            { type: 'run.status' },
            { type: 'wait.opened' },
          ])
          expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(runId)).toEqual({
            count: 0,
          })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        } finally {
          db.close()
        }
        const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
        expect(state.ok).toBe(true)
        if (state.ok) {
          expect(state.value.openWaits.map((wait) => [wait.id, wait.operationId, wait.kind])).toEqual([['wait_11a_2', 'op_11a_2', 'confirmation']])
          expect(state.value.calls.map((call) => [call.ordinal, call.operationStatus])).toEqual([
            [1, 'ready'],
            [2, 'awaiting_approval'],
            [3, 'awaiting_input'],
            [4, 'awaiting_approval'],
          ])
        }
      } finally {
        store.close()
      }
    }

    {
      const path = tempDbPath('11a-invalid-second')
      seedLifecycle(path)
      const store = openLifecycleGovernedSqliteStore(path)
      try {
        const lifecycle = store.lifecycle!
        const runId = await admit(store, 'cmd_admit_11a_invalid')
        expect(
          (
            await lifecycle.claimRun({
              scope,
              commandId: 'cmd_claim_11a_invalid' as never,
              runId: runId as never,
              expectedCheckpointRevision: 1,
              owner,
              now: 2_000,
            })
          ).ok
        ).toBe(true)
        const before = fullDbDump(path)
        const variants = [
          { name: 'deadline', overrides: { secondDeadline: 2_001 } },
          { name: 'operation', overrides: { secondOperationId: 'op_other' } },
          { name: 'kind', overrides: { secondKind: 'bogus' as never } },
          { name: 'version', overrides: { secondInputRevision: 2 } },
          { name: 'duplicate-wait', overrides: { secondWaitId: 'wait_11a_bad_duplicate-wait_2' } },
        ] as const
        for (const variant of variants) {
          const failed = await plan(lifecycle, runId, `11a_bad_${variant.name}`, variant.overrides)
          expect(failed.ok).toBe(false)
          if (!failed.ok) expect(failed.failure.kind).toBe('invalid-precondition')
          expect(fullDbDump(path)).toBe(before)
        }
        const faulted = await withCommitFault('before', () => plan(lifecycle, runId, '11a_fault'))
        expect(faulted.ok).toBe(false)
        if (!faulted.ok) expect(faulted.failure.kind).toBe('storage-failure')
        expect(fullDbDump(path)).toBe(before)
        const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
        expect(state.ok).toBe(true)
        if (state.ok) {
          expect(state.value.batch).toBeUndefined()
          expect(state.value.calls).toHaveLength(0)
          expect(state.value.openWaits).toHaveLength(0)
          expect(state.value.checkpointRevision).toBe(1)
          expect(state.value.owner).toEqual(owner)
        }
      } finally {
        store.close()
      }
    }
  }, 30_000)

  it('11b hands off a planned later wait, keeps same-operation form-to-confirmation atomic, and rejects stale or premature opens', async () => {
    {
      const path = tempDbPath('11b-handoff')
      seedLifecycle(path)
      const store = openLifecycleGovernedSqliteStore(path)
      let generatedWaitId: string
      let runId: string
      try {
        const lifecycle = store.lifecycle!
        runId = await admit(store, 'cmd_admit_11b')
        expect(
          (
            await lifecycle.claimRun({
              scope,
              commandId: 'cmd_claim_11b' as never,
              runId: runId as never,
              expectedCheckpointRevision: 1,
              owner,
              now: 2_000,
            })
          ).ok
        ).toBe(true)
        const planned = await lifecycle.recordBatchPlan({
          scope,
          commandId: 'cmd_plan_11b' as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: 1,
          now: 2_001,
          batchId: 'batch_11b' as never,
          assistantEntryId: 'entry_11b',
          assistantText: '11b multi wait handoff',
          capsetRef: 'lifecycle',
          plannedAt: 2_001,
          calls: [
            {
              toolCallId: 'call_11b_1',
              operationId: 'op_11b_1' as never,
              toolName: 'orders.read',
              toolKind: 'business.query',
              riskLevel: 'R1',
              inputRevision: 1,
              evidenceRule: { kind: 'operation-result' },
              argsSummary: '{"tool":"orders.read"}',
              argsDigest: 'b'.repeat(64),
              executionArgs: '{"id":"1"}',
              capabilityRef: 'cap.orders.read',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-read',
              actualAction: 'read',
              actualTarget: 'orders/1',
              wait: {
                waitId: 'wait_11b_1' as never,
                operationId: 'op_11b_1' as never,
                kind: 'input',
                inputRevision: 1,
                deadline: 90_000,
                form: { missing: ['name'], fields: [] },
              },
            },
            {
              toolCallId: 'call_11b_2',
              operationId: 'op_11b_2' as never,
              toolName: 'orders.write',
              toolKind: 'business.command',
              riskLevel: 'R2',
              inputRevision: 1,
              evidenceRule: { kind: 'operation-result' },
              argsSummary: '{"tool":"orders.write"}',
              argsDigest: 'c'.repeat(64),
              executionArgs: '{"id":"2"}',
              capabilityRef: 'cap.orders.write',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-write',
              actualAction: 'write',
              actualTarget: 'orders/2',
              wait: {
                waitId: 'wait_11b_2' as never,
                operationId: 'op_11b_2' as never,
                kind: 'confirmation',
                inputRevision: 1,
                deadline: 90_000,
              },
            },
          ],
          initialWait: null,
        })
        expect(planned.ok).toBe(true)
        if (!planned.ok) throw new Error(planned.failure.message)
        const beforeInvalidNext = fullDbDump(path)
        const invalidNextWaits = [
          { waitId: 'wait_bad_op', operationId: 'op_other', kind: 'confirmation', inputRevision: 2, deadline: 40_000 },
          { waitId: 'wait_bad_kind', operationId: 'op_11b_2', kind: 'bogus', inputRevision: 2, deadline: 40_000 },
          { waitId: 'wait_bad_deadline', operationId: 'op_11b_2', kind: 'confirmation', inputRevision: 2, deadline: 2_000 },
          { waitId: 'wait_11b_1', operationId: 'op_11b_2', kind: 'confirmation', inputRevision: 2, deadline: 40_000 },
        ] as const
        for (const nextWait of invalidNextWaits) {
          const failed = await lifecycle.resolveWait({
            scope,
            commandId: `cmd_bad_next_${nextWait.waitId}` as never,
            runId: runId as never,
            waitId: 'wait_11b_1' as never,
            expectedInputRevision: 1,
            decision: { kind: 'submit', submissionId: `sub_bad_${nextWait.waitId}`, values: { name: 'Ada' }, submittedBy: scope.subjectId },
            nextWait: nextWait as never,
            submitPreparation: submitPreparation('b'.repeat(64), '{"id":"1","_action":"read","_target":"orders/1","name":"Ada"}', 2_005),
            now: 2_005,
          })
          expect(failed.ok).toBe(false)
          if (!failed.ok) expect(failed.failure.kind).toBe('invalid-precondition')
          expect(fullDbDump(path)).toBe(beforeInvalidNext)
        }
        const submitted = await lifecycle.resolveWait({
          scope,
          commandId: 'cmd_submit_11b' as never,
          runId: runId as never,
          waitId: 'wait_11b_1' as never,
          expectedInputRevision: 1,
          decision: { kind: 'submit', submissionId: 'sub_11b', values: { name: 'Ada' }, submittedBy: scope.subjectId },
          submitPreparation: submitPreparation('b'.repeat(64), '{"id":"1","_action":"read","_target":"orders/1","name":"Ada"}', 2_010),
          now: 2_010,
        })
        expect(submitted.ok).toBe(true)
        if (!submitted.ok) throw new Error(submitted.failure.message)
        expect(submitted.value.operationStatus).toBe('ready')
        expect(submitted.value.wakeScheduler).toBe(true)
        const afterSubmit = fullDbDump(path)
        const premature = await lifecycle.recordWait({
          scope,
          commandId: 'cmd_premature_11b' as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: 3,
          operationId: 'op_11b_2' as never,
          kind: 'confirmation',
          inputRevision: 1,
          now: 2_011,
        })
        expect(premature.ok).toBe(false)
        if (!premature.ok) expect(premature.failure.kind).toBe('invalid-precondition')
        expect(fullDbDump(path)).toBe(afterSubmit)
        const ordinary = await lifecycle.recordOrdinaryResult({
          scope,
          commandId: 'cmd_ordinary_11b' as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: 3,
          nextProgress: { checkpointRevision: 4, eventSequence: 0 },
          operationId: 'op_11b_1' as never,
          attemptId: 'attempt_11b_1',
          batchId: 'batch_11b' as never,
          batchAutoAllowed: true,
          resultDigest: 'a'.repeat(64),
          conclusion: 'succeeded',
          resultText: 'form handled',
          isError: false,
          truncated: false,
          inputRevision: 2,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-read',
          now: 2_020,
        })
        expect(ordinary.ok).toBe(true)
        const afterOrdinary = fullDbDump(path)
        const staleOwner = await lifecycle.recordWait({
          scope,
          commandId: 'cmd_stale_11b' as never,
          runId: runId as never,
          owner: { instanceId: 'inst_1', epoch: 0 },
          expectedCheckpointRevision: 4,
          operationId: 'op_11b_2' as never,
          kind: 'confirmation',
          inputRevision: 1,
          now: 2_021,
        })
        expect(staleOwner.ok).toBe(false)
        if (!staleOwner.ok) expect(staleOwner.failure.kind).toBe('invalid-precondition')
        expect(fullDbDump(path)).toBe(afterOrdinary)
        const wrongKind = await lifecycle.recordWait({
          scope,
          commandId: 'cmd_wrong_kind_11b' as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: 4,
          operationId: 'op_11b_2' as never,
          kind: 'input',
          inputRevision: 1,
          now: 2_021,
        })
        expect(wrongKind.ok).toBe(false)
        if (!wrongKind.ok) expect(wrongKind.failure.kind).toBe('invalid-precondition')
        expect(fullDbDump(path)).toBe(afterOrdinary)
        const opened = await lifecycle.recordWait({
          scope,
          commandId: 'cmd_handoff_11b' as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: 4,
          operationId: 'op_11b_2' as never,
          kind: 'confirmation',
          inputRevision: 1,
          now: 2_030,
        })
        expect(opened.ok).toBe(true)
        if (!opened.ok) throw new Error(opened.failure.message)
        generatedWaitId = opened.value.wait.id
        expect(opened.value.wait).toMatchObject({ operationId: 'op_11b_2', kind: 'confirmation', state: 'open' })
        expect(opened.value.progress).toMatchObject({ checkpointRevision: 5, waitSequence: 1 })
        expect(opened.value.wakeScheduler).toBe(false)
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect(db.prepare('SELECT id, operation_id, kind, status FROM runtime_waits WHERE run_id = ? ORDER BY rowid').all(runId)).toEqual([
            { id: 'wait_11b_1', operation_id: 'op_11b_1', kind: 'input', status: 'submitted' },
            { id: generatedWaitId, operation_id: 'op_11b_2', kind: 'approval', status: 'open' },
          ])
          expect(db.prepare('SELECT ordinal, operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId)).toEqual([
            { ordinal: 1, operation_id: 'op_11b_1', conclusion: 'succeeded' },
            { ordinal: 2, operation_id: 'op_11b_2', conclusion: null },
          ])
          expect(db.prepare('SELECT id, status, current_wait_id FROM runtime_operations WHERE run_id = ? ORDER BY id').all(runId)).toEqual([
            { id: 'op_11b_1', status: 'succeeded', current_wait_id: null },
            { id: 'op_11b_2', status: 'awaiting_approval', current_wait_id: generatedWaitId },
          ])
          expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            status: 'waiting',
            checkpoint_revision: 5,
          })
          expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
            owner_instance: 'inst_1',
            owner_epoch: 1,
          })
          expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_batches WHERE run_id = ?').get(runId)).toEqual({ count: 1 })
          expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(runId)).toEqual({
            count: 0,
          })
        } finally {
          db.close()
        }
        const beforeDuplicateOpen = fullDbDump(path)
        const duplicateOpen = await lifecycle.recordWait({
          scope,
          commandId: 'cmd_handoff_dup_11b' as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: 5,
          operationId: 'op_11b_2' as never,
          kind: 'confirmation',
          inputRevision: 1,
          now: 2_031,
        })
        expect(duplicateOpen.ok).toBe(false)
        if (!duplicateOpen.ok) expect(duplicateOpen.failure.kind).toBe('invalid-precondition')
        expect(fullDbDump(path)).toBe(beforeDuplicateOpen)
      } finally {
        store.close()
      }
      const reopened = openLifecycleGovernedSqliteStore(path)
      try {
        const lifecycle = reopened.lifecycle!
        const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
        expect(state.ok).toBe(true)
        if (!state.ok) throw new Error(state.failure.message)
        expect(state.value.openWaits.map((wait) => [wait.id, wait.operationId, wait.kind])).toEqual([[generatedWaitId, 'op_11b_2', 'confirmation']])
        expect(state.value.checkpointRevision).toBe(5)
        expect(state.value.owner).toEqual(owner)
        const approved = await lifecycle.resolveWait({
          scope,
          commandId: 'cmd_approve_11b' as never,
          runId: runId as never,
          waitId: generatedWaitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
          now: 2_040,
        })
        expect(approved.ok).toBe(true)
        if (!approved.ok) throw new Error(approved.failure.message)
        expect(approved.value.operationStatus).toBe('ready')
        expect(approved.value.wakeScheduler).toBe(true)
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, input_version, current_wait_id FROM runtime_operations WHERE id = ?').get('op_11b_2')).toEqual({
            status: 'ready',
            input_version: 1,
            current_wait_id: null,
          })
          expect(db.prepare('SELECT wait_id, input_revision FROM runtime_lifecycle_approvals WHERE operation_id = ?').get('op_11b_2')).toEqual({
            wait_id: generatedWaitId,
            input_revision: 1,
          })
          expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            status: 'waiting',
            checkpoint_revision: 6,
          })
          expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'").get(runId)).toEqual({ count: 0 })
        } finally {
          db.close()
        }
      } finally {
        reopened.close()
      }
    }

    {
      const path = tempDbPath('11b-same-op')
      seedLifecycle(path)
      const store = openLifecycleGovernedSqliteStore(path)
      try {
        const lifecycle = store.lifecycle!
        const runId = await admit(store, 'cmd_admit_same')
        expect(
          (
            await lifecycle.claimRun({
              scope,
              commandId: 'cmd_claim_same' as never,
              runId: runId as never,
              expectedCheckpointRevision: 1,
              owner,
              now: 2_000,
            })
          ).ok
        ).toBe(true)
        const planned = await lifecycle.recordBatchPlan({
          scope,
          commandId: 'cmd_plan_same' as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: 1,
          now: 2_001,
          batchId: 'batch_same' as never,
          assistantEntryId: 'entry_same',
          assistantText: 'form then confirm',
          capsetRef: 'lifecycle',
          plannedAt: 2_001,
          calls: [
            {
              toolCallId: 'call_same',
              operationId: 'op_same' as never,
              toolName: 'orders.write',
              toolKind: 'business.command',
              riskLevel: 'R2',
              inputRevision: 1,
              evidenceRule: { kind: 'operation-result' },
              argsSummary: '{"tool":"orders.write"}',
              argsDigest: 'd'.repeat(64),
              executionArgs: '{"id":"9"}',
              capabilityRef: 'cap.orders.write',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-write',
              actualAction: 'write',
              actualTarget: 'orders/9',
              wait: {
                waitId: 'wait_same_input' as never,
                operationId: 'op_same' as never,
                kind: 'input',
                inputRevision: 1,
                deadline: 30_000,
                form: { missing: ['name'], fields: [] },
              },
            },
          ],
          initialWait: null,
        })
        expect(planned.ok).toBe(true)
        if (!planned.ok) throw new Error(planned.failure.message)
        const submitted = await lifecycle.resolveWait({
          scope,
          commandId: 'cmd_submit_same' as never,
          runId: runId as never,
          waitId: 'wait_same_input' as never,
          expectedInputRevision: 1,
          decision: { kind: 'submit', submissionId: 'sub_same', values: { name: 'Ada' }, submittedBy: scope.subjectId },
          nextWait: {
            waitId: 'wait_same_next' as never,
            operationId: 'op_same' as never,
            kind: 'confirmation',
            inputRevision: 2,
            deadline: 30_000,
          },
          submitPreparation: submitPreparation('d'.repeat(64), '{"id":"9","_action":"write","_target":"orders/9","name":"Ada"}', 2_010),
          now: 2_010,
        })
        expect(submitted.ok).toBe(true)
        if (!submitted.ok) throw new Error(submitted.failure.message)
        expect(submitted.value.operationStatus).toBe('awaiting_approval')
        expect(submitted.value.wakeScheduler).toBe(false)
        expect(submitted.value.nextWait).toMatchObject({
          id: 'wait_same_next',
          operationId: 'op_same',
          kind: 'confirmation',
          inputRevision: 2,
          state: 'open',
        })
        const afterSubmit = fullDbDump(path)
        const replay = await lifecycle.resolveWait({
          scope,
          commandId: 'cmd_submit_same' as never,
          runId: runId as never,
          waitId: 'wait_same_input' as never,
          expectedInputRevision: 1,
          decision: { kind: 'submit', submissionId: 'sub_same', values: { name: 'Ada' }, submittedBy: scope.subjectId },
          now: 2_011,
        })
        expect(replay.ok).toBe(true)
        if (replay.ok) {
          expect(replay.value.replayed).toBe(true)
          expect(replay.value.wakeScheduler).toBe(false)
          expect(replay.value.operationStatus).toBe('awaiting_approval')
        }
        expect(fullDbDump(path)).toBe(afterSubmit)
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect(db.prepare('SELECT id, kind, status, input_version FROM runtime_waits WHERE run_id = ? ORDER BY rowid').all(runId)).toEqual([
            { id: 'wait_same_input', kind: 'input', status: 'submitted', input_version: 1 },
            { id: 'wait_same_next', kind: 'approval', status: 'open', input_version: 2 },
          ])
          expect(db.prepare('SELECT status, input_version, current_wait_id FROM runtime_operations WHERE id = ?').get('op_same')).toEqual({
            status: 'awaiting_approval',
            input_version: 2,
            current_wait_id: 'wait_same_next',
          })
          expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            status: 'waiting',
            checkpoint_revision: 3,
          })
        } finally {
          db.close()
        }
        const approved = await lifecycle.resolveWait({
          scope,
          commandId: 'cmd_approve_same' as never,
          runId: runId as never,
          waitId: 'wait_same_next' as never,
          expectedInputRevision: 2,
          decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
          now: 2_020,
        })
        expect(approved.ok).toBe(true)
        if (!approved.ok) throw new Error(approved.failure.message)
        expect(approved.value.operationStatus).toBe('ready')
        expect(approved.value.wakeScheduler).toBe(true)
        const afterApprove = new DatabaseSync(path, { readOnly: true })
        try {
          expect(
            afterApprove.prepare('SELECT wait_id, input_revision, confirmed_by FROM runtime_lifecycle_approvals WHERE operation_id = ?').get('op_same')
          ).toEqual({
            wait_id: 'wait_same_next',
            input_revision: 2,
            confirmed_by: scope.subjectId,
          })
          expect(afterApprove.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            status: 'waiting',
            checkpoint_revision: 4,
          })
        } finally {
          afterApprove.close()
        }
      } finally {
        store.close()
      }
    }
  }, 30_000)

  it('13a commitTurn commits a legal waiting plan atomically, keeps the open wait, and replays with zero increments', async () => {
    const path = tempDbPath('commit-13a-waiting-plan')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = store.lifecycle!
      const runId = await admit(store, 'cmd_admit_13a_wp')
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_13a_wp' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const batchId = 'batch_13a_wp'
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_13a_wp' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId,
        assistantEntryId: 'entry_13a_wp',
        assistantText: 'waiting plan turn',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_wp_1',
            operationId: 'op_wp_1' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"1"}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-wp-1',
            actualAction: 'read',
            actualTarget: 'orders/1',
            wait: null,
          },
          {
            toolCallId: 'call_wp_2',
            operationId: 'op_wp_2' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'c'.repeat(64),
            executionArgs: '{"id":"2"}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-wp-2',
            actualAction: 'read',
            actualTarget: 'orders/2',
            wait: null,
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      const first = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_13a_wp_result_1' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 2,
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        operationId: 'op_wp_1' as never,
        attemptId: 'attempt_13a_wp_1',
        batchId,
        batchAutoAllowed: true,
        resultDigest: 'd'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'first ok',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-wp-1',
        now: 2_004,
        resultRef: 'audit_13a_wp_1',
      })
      if (!first.ok) throw new Error(first.failure.message)
      const second = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_13a_wp_result_2' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 3,
        nextProgress: { checkpointRevision: 4, eventSequence: 0 },
        operationId: 'op_wp_2' as never,
        attemptId: 'attempt_13a_wp_2',
        batchId,
        batchAutoAllowed: true,
        resultDigest: 'e'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'second ok',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-wp-2',
        now: 2_006,
        resultRef: 'audit_13a_wp_2',
      })
      if (!second.ok) throw new Error(second.failure.message)
      // Independent fixture: public recordWait requires an unconcluded call, so seed one legal open Wait
      // row that coexists with the concluded calls to exercise commitTurn's waitingPlan positive path.
      const seedDb = new DatabaseSync(path)
      try {
        seedDb
          .prepare(
            `INSERT INTO runtime_waits
              (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level,
               created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
             VALUES (?, ?, ?, ?, 'approval', 'open', 1, 'orders.read', 'business.query', 'R1', ?, ?, NULL, NULL, 'orders.read', '{}', NULL, NULL)`
          )
          .run('wait_13a_wp_open', runId, 'op_wp_2', String(scope.subjectId), new Date(2_007).toISOString(), new Date(90_000).toISOString())
      } finally {
        seedDb.close()
      }
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const results = state.calls.map((call) => ({
        toolCallId: call.toolCallId,
        operationId: call.operationId,
        resultRef: call.resultRef as never,
        conclusion: (call.conclusion ?? 'not-executed') as never,
        committedAt: 2_010,
      }))
      const input = {
        scope,
        commandId: 'cmd_13a_wp_commit' as never,
        runId: runId as never,
        owner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: batchId as never,
        assistant: {
          messageId: 'entry_13a_wp',
          toolCallIds: ['call_wp_1', 'call_wp_2'],
          contentDigest: createHash('sha256').update('waiting plan turn').digest('hex') as never,
          createdAt: 2_010,
        },
        results,
        completion: 'waiting' as const,
        waitingPlan: {
          waitId: 'wait_13a_wp_open' as never,
          operationIds: ['op_wp_1' as never, 'op_wp_2' as never],
          orderedToolCallIds: ['call_wp_1', 'call_wp_2'],
        },
        nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence },
        now: 2_010,
      }
      const beforeCommit = fullDbDump(path)
      const committed = await lifecycle.commitTurn(input)
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(committed.value.continuation).toBe('stop')
      expect(committed.value.progress.checkpointRevision).toBe(state.checkpointRevision + 1)
      expect(committed.value.events.map((event) => event.kind)).toEqual([
        'entry.appended',
        'entry.appended',
        'entry.appended',
        'message.completed',
        'run.status',
      ])
      const afterCommit = fullDbDump(path)
      expect(afterCommit).not.toBe(beforeCommit)
      const committedDb = new DatabaseSync(path, { readOnly: true })
      try {
        const run = committedDb.prepare('SELECT status, checkpoint_revision, last_event_seq FROM runtime_runs WHERE id = ?').get(runId) as {
          status: string
          checkpoint_revision: number
          last_event_seq: number
        }
        expect(run.status).toBe('waiting')
        expect(run.checkpoint_revision).toBe(state.checkpointRevision + 1)
        expect(run.last_event_seq).toBe(committed.value.progress.eventSequence)
        expect(
          committedDb
            .prepare('SELECT id, run_id, operation_id, kind, status, input_version, resolved_at FROM runtime_waits WHERE id = ?')
            .get('wait_13a_wp_open')
        ).toEqual({
          id: 'wait_13a_wp_open',
          run_id: runId,
          operation_id: 'op_wp_2',
          kind: 'approval',
          status: 'open',
          input_version: 1,
          resolved_at: null,
        })
        expect(committedDb.prepare("SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = 'open'").get(runId)).toEqual({ count: 1 })
        expect(committedDb.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'wait.closed'").get(runId)).toEqual({ count: 0 })
        expect(committedDb.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(runId)).toEqual({
          count: 1,
        })
        expect(committedDb.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'").get(runId)).toEqual({
          count: 2,
        })
        expect(committedDb.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(runId)).toEqual(
          { count: 1 }
        )
        expect(committedDb.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'message.completed'").get(runId)).toEqual({
          count: 1,
        })
      } finally {
        committedDb.close()
      }
      const replay = await lifecycle.commitTurn(input)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(committed.value.receipt.id)
      expect(replay.value.progress).toEqual(committed.value.progress)
      expect(replay.value.continuation).toBe('stop')
      expect(fullDbDump(path)).toBe(afterCommit)
      const duplicate = await lifecycle.commitTurn({ ...input, commandId: 'cmd_13a_wp_duplicate' as never })
      expect(duplicate.ok).toBe(false)
      expect(fullDbDump(path)).toBe(afterCommit)
      store.close()
      reopened = openLifecycleGovernedSqliteStore(path)
      const reopenedReplay = await reopened.lifecycle!.commitTurn(input)
      if (!reopenedReplay.ok) throw new Error(reopenedReplay.failure.message)
      expect(reopenedReplay.value.events).toEqual([])
      expect(reopenedReplay.value.receipt.id).toBe(committed.value.receipt.id)
      expect(fullDbDump(path)).toBe(afterCommit)
    } finally {
      if (reopened === undefined) store.close()
      else reopened.close()
    }
  }, 30_000)

  it('13a commitTurn closes a model authorization round atomically inside the turn transaction and rolls back closure faults', async () => {
    const path = tempDbPath('commit-13a-closure')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = store.lifecycle!
      const runId = await admit(store, 'cmd_admit_13a_closure')
      const firstClaim = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_13a_closure' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2_000,
      })
      if (!firstClaim.ok) throw new Error(firstClaim.failure.message)
      const batchId = 'batch_13a_closure'
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_13a_closure' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId,
        assistantEntryId: 'entry_13a_closure',
        assistantText: 'closure turn',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_closure_1',
            operationId: 'op_closure_1' as never,
            toolName: 'orders.read',
            toolKind: 'business.query',
            riskLevel: 'R1',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{"tool":"orders.read"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"7"}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-closure',
            actualAction: 'read',
            actualTarget: 'orders/7',
            wait: null,
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      const result = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: 'cmd_13a_closure_result' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 2,
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
        operationId: 'op_closure_1' as never,
        attemptId: 'attempt_13a_closure',
        batchId,
        batchAutoAllowed: true,
        resultDigest: 'a'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: 'closure result',
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-closure',
        now: 2_005,
        resultRef: 'audit_13a_closure_result',
      })
      if (!result.ok) throw new Error(result.failure.message)
      const released = await lifecycle.releaseRun({
        scope,
        commandId: 'cmd_release_13a_closure' as never,
        runId: runId as never,
        expectedCheckpointRevision: 3,
        owner,
        now: 2_006,
      })
      if (!released.ok) throw new Error(released.failure.message)
      const blocked = await lifecycle.recordAuthorizationBlock({
        scope,
        commandId: 'cmd_block_13a_closure' as never,
        runId: runId as never,
        expectedRound: null,
        expectedProgress: { checkpointRevision: 3, pendingStep: 'model.request' },
        blockedAt: 3_000,
        deadline: 90_000,
        reason: 'authority-unavailable',
        audit: {
          action: 'authorization.block',
          actorId: scope.subjectId,
          at: 3_000,
          source: 'system',
          reason: 'authority-unavailable',
          kind: 'authorization.blocked',
          roundId: 'placeholder',
          roundRevision: 1,
        },
      })
      if (!blocked.ok) throw new Error(blocked.failure.message)
      const roundId = blocked.value.id
      const resumed = await lifecycle.resumeAuthorization({
        scope,
        commandId: 'cmd_resume_13a_closure' as never,
        runId: runId as never,
        round: { roundId, revision: 1, deadline: 90_000 },
        acceptedRevision: 2,
        grant: { proofRef: 'proof_close', validUntil: 85_000 },
        contextRef: 'ctx_close',
        contextValidUntil: 80_000,
        now: 4_000,
        audit: {
          action: 'authorization.resume',
          actorId: scope.subjectId,
          at: 4_000,
          source: 'system',
          reason: 'resumed',
          kind: 'authorization.resumed',
          roundId,
          roundRevision: 2,
        },
      })
      if (!resumed.ok) throw new Error(resumed.failure.message)
      const roundOwner = { instanceId: 'inst_2', epoch: 2 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_13a_closure_round' as never,
        runId: runId as never,
        expectedCheckpointRevision: 3,
        owner: roundOwner,
        now: 4_500,
        authorizationGate: { roundId, revision: 2, deadline: 90_000 },
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const call = state.calls[0]
      if (call === undefined) throw new Error('missing closure call')
      const nextProgress = { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence }
      const closure = {
        round: { roundId, revision: 2, deadline: 90_000 },
        acceptedRevision: 2,
        authorizedStepId: 'model.request',
        executionAuthorizationRevision: 2,
        outcome: 'determinate' as const,
        resultRef: call.resultRef as string,
        nextProgress,
      }
      const input = {
        scope,
        commandId: 'cmd_13a_closure_commit' as never,
        runId: runId as never,
        owner: roundOwner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: batchId as never,
        assistant: {
          messageId: 'entry_13a_closure',
          toolCallIds: ['call_closure_1'],
          contentDigest: createHash('sha256').update('closure turn').digest('hex') as never,
          createdAt: 5_010,
        },
        results: [
          {
            toolCallId: 'call_closure_1',
            operationId: 'op_closure_1' as never,
            resultRef: call.resultRef as never,
            conclusion: 'succeeded' as const,
            committedAt: 5_010,
          },
        ],
        completion: 'tool-turn' as const,
        nextProgress,
        authorizationClosure: closure,
        now: 5_010,
      }
      const beforeCommit = fullDbDump(path)
      const mismatches: Array<[string, Record<string, unknown>]> = [
        ['round', { ...closure, round: { ...closure.round, roundId: 'round_missing' } }],
        ['revision', { ...closure, round: { ...closure.round, revision: 1 } }],
        ['deadline', { ...closure, round: { ...closure.round, deadline: 90_001 } }],
        ['accepted-revision', { ...closure, acceptedRevision: 1 }],
        ['execution-revision', { ...closure, executionAuthorizationRevision: 1 }],
        ['authorized-step', { ...closure, authorizedStepId: 'operation.execute' }],
        [
          'next-progress',
          { ...closure, nextProgress: { checkpointRevision: closure.nextProgress.checkpointRevision + 1, eventSequence: closure.nextProgress.eventSequence } },
        ],
        ['result-ref', { ...closure, resultRef: 'audit_other' }],
      ]
      for (const [index, [name, authorizationClosure]] of mismatches.entries()) {
        const rejected = await lifecycle.commitTurn({
          ...input,
          commandId: `cmd_13a_closure_neg_${index}` as never,
          authorizationClosure: authorizationClosure as typeof closure,
        })
        expect(rejected.ok, name).toBe(false)
        expect(fullDbDump(path), name).toBe(beforeCommit)
      }
      const expired = await lifecycle.commitTurn({ ...input, commandId: 'cmd_13a_closure_expired' as never, now: 90_000 })
      expect(expired.ok).toBe(false)
      expect(fullDbDump(path)).toBe(beforeCommit)
      const faultDb = new DatabaseSync(path)
      try {
        faultDb.exec(
          "CREATE TRIGGER fault_13a_closure_audit BEFORE INSERT ON runtime_lifecycle_run_audit WHEN NEW.kind = 'authorization.determinate' BEGIN SELECT RAISE(ABORT, 'injected closure audit fault'); END"
        )
      } finally {
        faultDb.close()
      }
      const faulted = await lifecycle.commitTurn(input)
      expect(faulted.ok).toBe(false)
      expect(fullDbDump(path)).toBe(beforeCommit)
      const dropDb = new DatabaseSync(path)
      try {
        dropDb.exec('DROP TRIGGER fault_13a_closure_audit')
      } finally {
        dropDb.close()
      }
      const committed = await lifecycle.commitTurn(input)
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(committed.value.progress.checkpointRevision).toBe(state.checkpointRevision + 1)
      expect(committed.value.events.map((event) => event.kind)).toEqual(['entry.appended', 'entry.appended', 'message.completed', 'run.status'])
      expect(committed.value.authorizationRound).toMatchObject({
        id: roundId,
        revision: 2,
        status: 'closed',
        closeReason: 'determinate-result',
        nextStep: 'model.request',
      })
      const afterCommit = fullDbDump(path)
      const committedDb = new DatabaseSync(path, { readOnly: true })
      try {
        expect(committedDb.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').all(runId)).toEqual([
          expect.objectContaining({
            round_id: roundId,
            revision: 2,
            accepted_revision: 2,
            context_ref: null,
            context_valid_until: null,
            claimed_epoch: null,
            status: 'closed',
            close_reason: 'determinate-result',
            closed_at: 5_010,
            pending_step: 'model.request',
            checkpoint_revision: 3,
            deadline: 90_000,
          }),
        ])
        expect(
          committedDb
            .prepare(
              "SELECT round_id, round_revision, reason, recorded_at FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate' ORDER BY rowid"
            )
            .all(runId)
        ).toEqual([{ round_id: roundId, round_revision: 2, reason: 'determinate-result', recorded_at: 5_010 }])
        expect(
          committedDb.prepare("SELECT receipt_id, target_id, committed_at FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").all(runId)
        ).toEqual([{ receipt_id: committed.value.receipt.id, target_id: batchId, committed_at: 5_010 }])
        expect(committedDb.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
          status: 'running',
          checkpoint_revision: state.checkpointRevision + 1,
        })
        expect(committedDb.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'").get(runId)).toEqual({
          count: 1,
        })
      } finally {
        committedDb.close()
      }
      store.close()
      reopened = openLifecycleGovernedSqliteStore(path)
      const recovered = reopened.lifecycle!
      const replay = await recovered.commitTurn(input)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(committed.value.receipt.id)
      expect(replay.value.progress).toEqual(committed.value.progress)
      expect(fullDbDump(path)).toBe(afterCommit)
      const changedClosure = await recovered.commitTurn({
        ...input,
        authorizationClosure: { ...closure, authorizedStepId: 'operation.execute' },
      })
      expect(changedClosure.ok).toBe(false)
      expect(fullDbDump(path)).toBe(afterCommit)
      const secondCommand = await recovered.commitTurn({ ...input, commandId: 'cmd_13a_closure_second' as never })
      expect(secondCommand.ok).toBe(false)
      expect(fullDbDump(path)).toBe(afterCommit)
      const finalDb = new DatabaseSync(path, { readOnly: true })
      try {
        expect(
          finalDb.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'").get(runId)
        ).toEqual({ count: 1 })
      } finally {
        finalDb.close()
      }
    } finally {
      if (reopened === undefined) store.close()
      else reopened.close()
    }
  }, 30_000)

  it('13a commitTurn rolls back a mid-transaction trigger fault and commits exactly one pairing once after reopen', async () => {
    const prepared = await prepareApprovedWrite('commit-13a-midfault')
    let reopened: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_write_1', 'cmd_13am_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const outcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_13am_outcome' as never,
        dispatchId: 'dispatch_write_1' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_030 },
        now: 2_030,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!outcome.ok) throw new Error(outcome.failure.message)
      const stateResult = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!stateResult.ok) throw new Error(stateResult.failure.message)
      const state = stateResult.value
      const call = state.calls[0]
      if (call === undefined) throw new Error('missing call')
      const input = {
        scope,
        commandId: 'cmd_13am_commit' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        expectedCheckpointRevision: state.checkpointRevision,
        batchId: 'batch_write_1' as never,
        assistant: {
          messageId: 'entry_write_1',
          toolCallIds: ['call_write_1'],
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_060,
        },
        results: [
          {
            toolCallId: 'call_write_1',
            operationId: prepared.operationId as never,
            resultRef: call.resultRef as never,
            conclusion: 'succeeded' as const,
            committedAt: 2_060,
          },
        ],
        completion: 'tool-turn' as const,
        nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence },
        now: 2_060,
      }
      const before = fullDbDump(prepared.path)
      const faultDb = new DatabaseSync(prepared.path)
      try {
        faultDb.exec(
          "CREATE TRIGGER fault_13a_entry_insert BEFORE INSERT ON runtime_session_entries WHEN NEW.kind = 'tool_result' BEGIN SELECT RAISE(ABORT, 'injected mid-transaction entry fault'); END"
        )
      } finally {
        faultDb.close()
      }
      const faulted = await lifecycle.commitTurn(input)
      expect(faulted.ok).toBe(false)
      expect(fullDbDump(prepared.path)).toBe(before)
      const dropDb = new DatabaseSync(prepared.path)
      try {
        dropDb.exec('DROP TRIGGER fault_13a_entry_insert')
      } finally {
        dropDb.close()
      }
      prepared.store.close()
      reopened = openLifecycleGovernedSqliteStore(prepared.path)
      const recoveredLifecycle = reopened.lifecycle!
      const recovered = await recoveredLifecycle.commitTurn(input)
      if (!recovered.ok) throw new Error(recovered.failure.message)
      expect(recovered.value.events.map((event) => event.kind)).toEqual(['entry.appended', 'entry.appended', 'message.completed', 'run.status'])
      const afterCommit = fullDbDump(prepared.path)
      const afterDb = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        expect(afterDb.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'").get(prepared.runId)).toEqual({
          count: 1,
        })
        expect(
          afterDb.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(prepared.runId)
        ).toEqual({ count: 1 })
        expect(afterDb.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'message.completed'").get(prepared.runId)).toEqual({
          count: 1,
        })
        expect(
          afterDb.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(prepared.runId)
        ).toEqual({ count: 1 })
        expect(afterDb.prepare('SELECT checkpoint_revision FROM runtime_runs WHERE id = ?').get(prepared.runId)).toEqual({
          checkpoint_revision: state.checkpointRevision + 1,
        })
      } finally {
        afterDb.close()
      }
      const replay = await recoveredLifecycle.commitTurn(input)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(recovered.value.receipt.id)
      expect(fullDbDump(prepared.path)).toBe(afterCommit)
      const duplicate = await recoveredLifecycle.commitTurn({ ...input, commandId: 'cmd_13am_duplicate' as never })
      expect(duplicate.ok).toBe(false)
      expect(fullDbDump(prepared.path)).toBe(afterCommit)
    } finally {
      if (reopened === undefined) prepared.store.close()
      else reopened.close()
    }
  }, 30_000)
})

describe('P02-30 14b frozen evidence rule increment', () => {
  const plannedCall = (operationId: string, capabilityRef: string, bindingRevision: string, extra: Record<string, unknown> = {}) => ({
    toolCallId: `call_${operationId}`,
    operationId: operationId as never,
    toolName: 'orders.read',
    toolKind: 'business.query',
    riskLevel: 'R1',
    inputRevision: 1,
    evidenceRule: { kind: 'operation-result' as const },
    argsSummary: '{"tool":"orders.read"}',
    argsDigest: 'b'.repeat(64),
    executionArgs: '{"id":"1"}',
    capabilityRef,
    capabilityRevision: '1' as never,
    bindingRevision,
    actualAction: 'read',
    actualTarget: 'orders/1',
    wait: null,
    ...extra,
  })

  it('14b initializes each new operation at revision one and rejects an invented initial revision', async () => {
    const path = tempDbPath('14b-v10b')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const lifecycle = store.lifecycle!
      const runId = await admit(store, 'cmd_admit_14b_v10b')
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_14b_v10b' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2_000,
      })
      expect(claimed.ok).toBe(true)
      const before = fullDbDump(path)
      const invented = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_14b_v10b_bad' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_v10b_bad' as never,
        assistantEntryId: 'entry_v10b_bad',
        assistantText: 'invented revision',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          plannedCall('op_v10b_bad_1', 'cap.orders.read', 'binding-read'),
          plannedCall('op_v10b_bad_2', 'cap.orders.write', 'binding-write', {
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            inputRevision: 2,
            wait: {
              waitId: 'wait_v10b_bad_2' as never,
              operationId: 'op_v10b_bad_2' as never,
              kind: 'input',
              inputRevision: 2,
              deadline: 30_000,
              form: { missing: ['name'], fields: [] },
            },
          }),
        ],
        initialWait: null,
      })
      expect(invented.ok).toBe(false)
      if (!invented.ok) {
        expect(invented.failure.kind).toBe('invalid-precondition')
        expect(invented.failure.message).toBe('new operation initial input revision must be 1')
      }
      expect(fullDbDump(path)).toBe(before)
      const legal = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_14b_v10b_ok' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_002,
        batchId: 'batch_v10b_ok' as never,
        assistantEntryId: 'entry_v10b_ok',
        assistantText: 'legal revision one',
        capsetRef: 'lifecycle',
        plannedAt: 2_002,
        calls: [
          plannedCall('op_v10b_ok_1', 'cap.orders.read', 'binding-read', {
            wait: {
              waitId: 'wait_v10b_ok_1' as never,
              operationId: 'op_v10b_ok_1' as never,
              kind: 'input',
              inputRevision: 1,
              deadline: 30_000,
              form: { missing: ['name'], fields: [] },
            },
          }),
          plannedCall('op_v10b_ok_2', 'cap.orders.write', 'binding-write', {
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
          }),
        ],
        initialWait: null,
      })
      if (!legal.ok) throw new Error(legal.failure.message)
      expect(legal.ok).toBe(true)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT operation_id, input_revision FROM runtime_lifecycle_evidence_rules ORDER BY operation_id').all()).toEqual([
          { operation_id: 'op_v10b_ok_1', input_revision: 1 },
          { operation_id: 'op_v10b_ok_2', input_revision: 1 },
        ])
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE batch_id = ?').get('batch_v10b_bad')).toEqual({ count: 0 })
      } finally {
        db.close()
      }
    } finally {
      store.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(path)
    reopened.close()
  }, 30_000)

  it('14b rejects a verify plan that differs from the persisted evidence rule', async () => {
    const cases: ReadonlyArray<{ readonly name: string; readonly mutate: (input: Record<string, any>) => void; readonly message: string }> = [
      {
        name: 'missing-plan',
        mutate: (input) => {
          delete input.verifyPlan
        },
        message: 'verification plan is required',
      },
      {
        name: 'other-read',
        mutate: (input) => {
          input.verifyPlan.readCapabilityRef = 'cap.other'
        },
        message: 'verification plan does not match the evidence rule',
      },
      {
        name: 'stale-revision',
        mutate: (input) => {
          input.verifyPlan.verificationRevision = 'verify-1'
        },
        message: 'verification plan does not match the evidence rule',
      },
      {
        name: 'wrong-target',
        mutate: (input) => {
          input.verifyPlan.boundReadTarget = 'orders/9'
        },
        message: 'verification plan does not match the evidence rule',
      },
      {
        name: 'zero-budget',
        mutate: (input) => {
          input.verifyPlan.maxAttempts = 0
        },
        message: 'verification plan does not match the evidence rule',
      },
    ]
    for (const testCase of cases) {
      const prepared = await prepareApprovedWrite(`14b-v3-${testCase.name}`)
      try {
        const lifecycle = prepared.store.lifecycle!
        const input = consumeInput(prepared, 'dispatch_v3_1', `cmd_v3_${testCase.name}`, 2_010) as Record<string, any>
        testCase.mutate(input)
        const before = fullDbDump(prepared.path)
        const rejected = await lifecycle.consumeWriteDispatch(input as never)
        expect(rejected.ok, testCase.name).toBe(false)
        if (!rejected.ok) {
          expect(rejected.failure.kind, testCase.name).toBe('invalid-precondition')
          expect(rejected.failure.message, testCase.name).toBe(testCase.message)
        }
        expect(fullDbDump(prepared.path), testCase.name).toBe(before)
        expect(rawDispatchCount(prepared.path), testCase.name).toBe(0)
      } finally {
        prepared.store.close()
      }
    }
    const operationResult = await prepareApprovedWrite('14b-v3-or', false, 'operation-result')
    try {
      const lifecycle = operationResult.store.lifecycle!
      const withPlan = consumeInput(operationResult, 'dispatch_v3_or_1', 'cmd_v3_or_1', 2_010)
      const rejected = await lifecycle.consumeWriteDispatch(withPlan as never)
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) expect(rejected.failure.message).toBe('verification plan is not allowed')
      expect(rawDispatchCount(operationResult.path)).toBe(0)
      const { verifyPlan: _ignored, ...withoutPlan } = withPlan
      const accepted = await lifecycle.consumeWriteDispatch(withoutPlan as never)
      expect(accepted.ok).toBe(true)
      const db = new DatabaseSync(operationResult.path, { readOnly: true })
      try {
        expect(
          db
            .prepare(
              'SELECT max_attempts, read_capability_ref, verification_revision, bound_read_target, verification_deadline FROM runtime_lifecycle_dispatches'
            )
            .all()
        ).toEqual([{ max_attempts: 0, read_capability_ref: null, verification_revision: null, bound_read_target: null, verification_deadline: null }])
      } finally {
        db.close()
      }
    } finally {
      operationResult.store.close()
    }
  }, 60_000)

  it('14b rolls back supplement rule, input, next wait and receipt together', async () => {
    const prepared = await prepareOpenWait('14b-v5a', 'input', 30_000)
    try {
      const lifecycle = prepared.lifecycle
      const merged = '{"id":"1","_action":"read","_target":"orders/1","name":"x"}'
      const before = fullDbDump(prepared.path)
      const wrongNext = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v5a_next' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_14b_v5a_bad', values: { name: 'x' }, submittedBy: scope.subjectId },
        nextWait: { waitId: 'wait_v5a_next' as never, operationId: 'op_other' as never, kind: 'input', inputRevision: 2, deadline: 40_000 },
        submitPreparation: submitPreparation('b'.repeat(64), merged, 2_010),
        now: 2_010,
      })
      expect(wrongNext.ok).toBe(false)
      if (!wrongNext.ok) expect(wrongNext.failure.kind).toBe('invalid-precondition')
      expect(fullDbDump(prepared.path)).toBe(before)
      const faulted = await withCommitFault('before', () =>
        lifecycle.resolveWait({
          scope,
          commandId: 'cmd_14b_v5a_fault' as never,
          runId: prepared.runId as never,
          waitId: prepared.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'submit', submissionId: 'sub_14b_v5a_fault', values: { name: 'x' }, submittedBy: scope.subjectId },
          nextWait: { waitId: 'wait_v5a_next' as never, operationId: 'op_input_exp' as never, kind: 'input', inputRevision: 2, deadline: 40_000 },
          submitPreparation: submitPreparation('b'.repeat(64), merged, 2_011),
          now: 2_011,
        })
      )
      expect(faulted.ok).toBe(false)
      expect(fullDbDump(prepared.path)).toBe(before)
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        expect(db.prepare('SELECT input_revision FROM runtime_lifecycle_evidence_rules ORDER BY input_revision').all()).toEqual([{ input_revision: 1 }])
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_input_submissions').get()).toEqual({ count: 0 })
        expect(db.prepare('SELECT status FROM runtime_waits WHERE id = ?').get(prepared.waitId)).toEqual({ status: 'open' })
      } finally {
        db.close()
      }
      const accepted = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v5a_ok' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_14b_v5a_ok', values: { name: 'x' }, submittedBy: scope.subjectId },
        nextWait: { waitId: 'wait_v5a_next' as never, operationId: 'op_input_exp' as never, kind: 'input', inputRevision: 2, deadline: 40_000 },
        submitPreparation: submitPreparation('b'.repeat(64), merged, 2_012),
        now: 2_012,
      })
      if (!accepted.ok) throw new Error(accepted.failure.message)
      expect(accepted.ok).toBe(true)
      const after = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        expect(after.prepare('SELECT input_revision, input_digest FROM runtime_lifecycle_evidence_rules ORDER BY input_revision').all()).toEqual([
          { input_revision: 1, input_digest: 'b'.repeat(64) },
          { input_revision: 2, input_digest: createHash('sha256').update(merged).digest('hex') },
        ])
        expect(after.prepare('SELECT COUNT(*) AS count FROM runtime_input_submissions').get()).toEqual({ count: 1 })
        expect(after.prepare('SELECT status FROM runtime_waits WHERE id = ?').get(prepared.waitId)).toEqual({ status: 'submitted' })
      } finally {
        after.close()
      }
    } finally {
      prepared.store.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(prepared.path)
    reopened.close()
  }, 30_000)

  it('14b rejects unbound approval and dispatch digests before recording decisions or consumption', async () => {
    const prepared = await prepareOpenWait('14b-v5b', 'confirmation', 90_000)
    try {
      const lifecycle = prepared.lifecycle
      const before = fullDbDump(prepared.path)
      const wrongApprove = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v5b_approve' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
        approvalBinding: {
          confirmedBy: scope.subjectId,
          action: 'read',
          target: 'orders/1',
          normalizedInputDigest: 'c'.repeat(64) as never,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-1',
          semantics: 'confirmed-write',
          confirmedAt: 2_002,
          approvalDeadline: 90_000,
          waitId: prepared.waitId as never,
          inputRevision: 1,
        } as never,
        now: 2_002,
      })
      expect(wrongApprove.ok).toBe(false)
      if (!wrongApprove.ok) {
        expect(wrongApprove.failure.kind).toBe('invalid-precondition')
        expect(wrongApprove.failure.message).toBe('approval digest mismatch')
      }
      expect(fullDbDump(prepared.path)).toBe(before)
      const db = new DatabaseSync(prepared.path, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals').get()).toEqual({ count: 0 })
      } finally {
        db.close()
      }
    } finally {
      prepared.store.close()
    }
    const approved = await prepareApprovedWrite('14b-v5b-dispatch')
    try {
      const lifecycle = approved.store.lifecycle!
      const beforeConsume = fullDbDump(approved.path)
      const wrongDigest = await lifecycle.consumeWriteDispatch({
        ...consumeInput(approved, 'dispatch_v5b_1', 'cmd_14b_v5b_consume_bad', 2_010),
        requestDigest: 'c'.repeat(64) as never,
      } as never)
      expect(wrongDigest.ok).toBe(false)
      if (!wrongDigest.ok) {
        expect(wrongDigest.failure.kind).toBe('invalid-precondition')
        expect(wrongDigest.failure.message).toBe('evidence rule digest mismatch')
      }
      expect(fullDbDump(approved.path)).toBe(beforeConsume)
      expect(rawDispatchCount(approved.path)).toBe(0)
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(approved, 'dispatch_v5b_1', 'cmd_14b_v5b_consume_ok', 2_010) as never)
      if (!consumed.ok) throw new Error(consumed.failure.message)
      expect(consumed.ok).toBe(true)
      expect(rawDispatchCount(approved.path)).toBe(1)
    } finally {
      approved.store.close()
    }
  }, 30_000)

  it('14b rejects differing supplement bytes or digest with no partial write', async () => {
    const prepared = await prepareOpenWait('14b-v6', 'input', 30_000)
    try {
      const lifecycle = prepared.lifecycle
      const merged = '{"id":"1","_action":"read","_target":"orders/1","name":"x"}'
      const swapped = '{"_action":"read","_target":"orders/1","id":"1","name":"x"}'
      const before = fullDbDump(prepared.path)
      const swappedBytes = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v6_swapped' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_v6_swapped', values: { name: 'x' }, submittedBy: scope.subjectId },
        submitPreparation: submitPreparation('b'.repeat(64), swapped, 2_010),
        now: 2_010,
      })
      expect(swappedBytes.ok).toBe(false)
      if (!swappedBytes.ok) {
        expect(swappedBytes.failure.kind).toBe('invalid-precondition')
        expect(swappedBytes.failure.message).toBe('submit preparation bytes mismatch')
      }
      expect(fullDbDump(prepared.path)).toBe(before)
      const wrongDigestPreparation = { ...submitPreparation('b'.repeat(64), merged, 2_011), nextInputDigest: '0'.repeat(64) }
      const wrongDigest = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v6_digest' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_v6_digest', values: { name: 'x' }, submittedBy: scope.subjectId },
        submitPreparation: wrongDigestPreparation as never,
        now: 2_011,
      })
      expect(wrongDigest.ok).toBe(false)
      if (!wrongDigest.ok) expect(wrongDigest.failure.message).toBe('submit preparation digest mismatch')
      expect(fullDbDump(prepared.path)).toBe(before)
      const missing = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v6_missing' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_v6_missing', values: { name: 'x' }, submittedBy: scope.subjectId },
        now: 2_012,
      })
      expect(missing.ok).toBe(false)
      if (!missing.ok) expect(missing.failure.message).toBe('first submit preparation is required')
      expect(fullDbDump(prepared.path)).toBe(before)
      const accepted = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v6_ok' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_v6_ok', values: { name: 'x' }, submittedBy: scope.subjectId },
        submitPreparation: submitPreparation('b'.repeat(64), merged, 2_013),
        now: 2_013,
      })
      expect(accepted.ok).toBe(true)
      const replay = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v6_ok' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_v6_ok', values: { name: 'x' }, submittedBy: scope.subjectId },
        now: 2_014,
      })
      expect(replay.ok).toBe(true)
      if (replay.ok) expect(replay.value.replayed).toBe(true)
    } finally {
      prepared.store.close()
    }
  }, 30_000)

  it('14b verifies the exact evidence rule catalog and rolls back failed enablement', async () => {
    const path = tempDbPath('14b-v7')
    seedLifecycle(path)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'runtime_lifecycle_%' ORDER BY name").all() as Array<{ name: string }>
      ).map((row) => row.name)
      expect(tables).toHaveLength(11)
      expect(tables).toContain('runtime_lifecycle_evidence_rules')
      const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'runtime_lifecycle_%'").all() as Array<{ name: string }>)
        .length
      expect(triggers).toBe(22)
      const ruleSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='runtime_lifecycle_evidence_rules'").get() as { sql: string }).sql
      expect(ruleSql).toContain("rule_kind IN ('operation-result','bound-read')")
      expect(ruleSql).toContain('PRIMARY KEY (run_id, operation_id, input_revision)')
      expect(ruleSql).toContain('REFERENCES runtime_lifecycle_calls(run_id, operation_id)')
      const approvalFks = db.prepare('SELECT "table" FROM pragma_foreign_key_list(\'runtime_lifecycle_approvals\')').all() as Array<{ table: string }>
      expect(approvalFks.filter((row) => row.table === 'runtime_lifecycle_evidence_rules')).toHaveLength(3)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      db.close()
    }
    const broken = tempDbPath('14b-v7-broken')
    seedLifecycle(broken)
    const brokenDb = new DatabaseSync(broken)
    try {
      brokenDb.exec('DROP TRIGGER runtime_lifecycle_evidence_rules_no_delete')
    } finally {
      brokenDb.close()
    }
    const brokenBefore = readFileSync(broken)
    expect(() => openLifecycleGovernedSqliteStore(broken)).toThrow(/schema_conflict|evidence_rules/)
    expect(Buffer.compare(readFileSync(broken), brokenBefore)).toBe(0)
    const faulted = tempDbPath('14b-v7-fault')
    const base = openSqliteStore(faulted)
    base.close()
    let faultMessage = ''
    try {
      await withCommitFault('before', async () => {
        enableLifecycleGovernance(faulted)
      })
    } catch (error) {
      faultMessage = error instanceof Error ? error.message : String(error)
    }
    expect(faultMessage).toContain('injected crash before commit')
    const afterFault = new DatabaseSync(faulted, { readOnly: true })
    try {
      expect((afterFault.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
      expect(
        (afterFault.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name LIKE 'runtime_lifecycle_%'").get() as { count: number })
          .count
      ).toBe(0)
    } finally {
      afterFault.close()
    }
    enableLifecycleGovernance(faulted)
    const recovered = openLifecycleGovernedSqliteStore(faulted)
    recovered.close()
  }, 30_000)

  it('14b rejects an old v2 directory without writes and reopens the current catalog', async () => {
    const prepared = await prepareApprovedWrite('14b-v8')
    const currentPath = prepared.path
    prepared.store.close()
    const oldPath = tempDbPath('14b-v8-old')
    copyFileSync(currentPath, oldPath)
    const db = new DatabaseSync(oldPath)
    try {
      db.exec('PRAGMA foreign_keys = OFF')
      db.exec('DROP TRIGGER runtime_lifecycle_evidence_rules_no_update')
      db.exec('DROP TRIGGER runtime_lifecycle_evidence_rules_no_delete')
      for (const statement of LIFECYCLE_TRIGGER_DDL) {
        if (/ON runtime_lifecycle_approvals/.test(statement)) db.exec(`DROP TRIGGER IF EXISTS ${/CREATE TRIGGER (\w+)/.exec(statement)![1]}`)
      }
      db.exec('DROP TABLE runtime_lifecycle_evidence_rules')
      db.exec(`CREATE TABLE runtime_lifecycle_approvals_old (
        wait_id TEXT PRIMARY KEY NOT NULL REFERENCES runtime_waits(id) ON DELETE RESTRICT,
        run_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        input_revision INTEGER NOT NULL CHECK (input_revision >= 1),
        confirmed_by TEXT NOT NULL CHECK (length(confirmed_by) > 0),
        action TEXT NOT NULL CHECK (length(action) > 0),
        target TEXT NOT NULL CHECK (length(target) > 0),
        input_digest TEXT NOT NULL CHECK (length(CAST(input_digest AS BLOB)) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
        capability_revision TEXT NOT NULL CHECK (length(capability_revision) > 0),
        binding_revision TEXT NOT NULL CHECK (length(binding_revision) > 0),
        semantics TEXT NOT NULL CHECK (length(semantics) > 0),
        confirmed_at INTEGER NOT NULL CHECK (confirmed_at >= 0),
        deadline INTEGER NOT NULL CHECK (deadline > confirmed_at),
        FOREIGN KEY (run_id, operation_id) REFERENCES runtime_lifecycle_calls(run_id, operation_id) ON DELETE RESTRICT
      ) STRICT`)
      db.exec('INSERT INTO runtime_lifecycle_approvals_old SELECT * FROM runtime_lifecycle_approvals')
      db.exec('DROP TABLE runtime_lifecycle_approvals')
      db.exec('ALTER TABLE runtime_lifecycle_approvals_old RENAME TO runtime_lifecycle_approvals')
      for (const statement of LIFECYCLE_TRIGGER_DDL) {
        if (/ON runtime_lifecycle_approvals/.test(statement)) db.exec(statement)
      }
      db.exec('PRAGMA foreign_keys = ON')
    } finally {
      db.close()
    }
    const oldBefore = readFileSync(oldPath)
    expect(() => openLifecycleGovernedSqliteStore(oldPath)).toThrow(/missing canonical table runtime_lifecycle_evidence_rules/)
    expect(Buffer.compare(readFileSync(oldPath), oldBefore)).toBe(0)
    const reopened = openLifecycleGovernedSqliteStore(currentPath)
    try {
      const state = await reopened.lifecycle!.readLifecycleRunState({ scope, runId: prepared.runId as never })
      expect(state.ok).toBe(true)
    } finally {
      reopened.close()
    }
    const check = new DatabaseSync(currentPath, { readOnly: true })
    try {
      expect(check.prepare('SELECT rule_kind, read_capability_ref FROM runtime_lifecycle_evidence_rules').all()).toEqual([
        { rule_kind: 'bound-read', read_capability_ref: 'cap.read' },
      ])
    } finally {
      check.close()
    }
  }, 30_000)

  it('14b refuses reopened rule chains with a missing first revision or wrong submission edge', async () => {
    const prepared = await prepareOpenWait('14b-v10c', 'input', 30_000)
    try {
      const lifecycle = prepared.lifecycle
      const merged = '{"id":"1","_action":"read","_target":"orders/1","name":"x"}'
      const submitted = await lifecycle.resolveWait({
        scope,
        commandId: 'cmd_14b_v10c_submit' as never,
        runId: prepared.runId as never,
        waitId: prepared.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'sub_v10c_ok', values: { name: 'x' }, submittedBy: scope.subjectId },
        submitPreparation: submitPreparation('b'.repeat(64), merged, 2_010),
        now: 2_010,
      })
      expect(submitted.ok).toBe(true)
    } finally {
      prepared.store.close()
    }
    const clean = openLifecycleGovernedSqliteStore(prepared.path)
    clean.close()
    const noFirst = tempDbPath('14b-v10c-nofirst')
    copyFileSync(prepared.path, noFirst)
    const noFirstDb = new DatabaseSync(noFirst)
    try {
      noFirstDb.exec('DROP TRIGGER runtime_lifecycle_evidence_rules_no_delete')
      noFirstDb.exec('DELETE FROM runtime_lifecycle_evidence_rules WHERE input_revision = 1')
      for (const statement of LIFECYCLE_TRIGGER_DDL) {
        if (/CREATE TRIGGER runtime_lifecycle_evidence_rules_no_delete/.test(statement)) noFirstDb.exec(statement)
      }
    } finally {
      noFirstDb.close()
    }
    const noFirstBefore = readFileSync(noFirst)
    expect(() => openLifecycleGovernedSqliteStore(noFirst)).toThrow(/evidence rule/)
    expect(Buffer.compare(readFileSync(noFirst), noFirstBefore)).toBe(0)
    const wrongEdge = tempDbPath('14b-v10c-edge')
    copyFileSync(prepared.path, wrongEdge)
    const wrongDb = new DatabaseSync(wrongEdge)
    try {
      const triggerSql = (
        wrongDb.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_runtime_input_submissions_no_update'").get() as { sql: string }
      ).sql
      wrongDb.exec('DROP TRIGGER trg_runtime_input_submissions_no_update')
      wrongDb.exec('UPDATE runtime_input_submissions SET input_version = 2')
      wrongDb.exec(triggerSql)
    } finally {
      wrongDb.close()
    }
    const wrongBefore = readFileSync(wrongEdge)
    expect(() => openLifecycleGovernedSqliteStore(wrongEdge)).toThrow(/evidence rule/)
    expect(Buffer.compare(readFileSync(wrongEdge), wrongBefore)).toBe(0)
    const control = openLifecycleGovernedSqliteStore(prepared.path)
    try {
      const state = await control.lifecycle!.readLifecycleRunState({ scope, runId: prepared.runId as never })
      expect(state.ok).toBe(true)
      if (state.ok) expect(state.value.calls[0]?.inputRevision).toBe(2)
    } finally {
      control.close()
    }
  }, 30_000)
})

it('15a probe distinguishes a third claimed attempt from a recorded outcome after reopen', async () => {
  const prepared = await prepareApprovedWrite('15a-third-claim-probe')
  let store = prepared.store
  const dispatchId = 'dispatch_write_1' as never
  const operationId = prepared.operationId as never
  const runId = prepared.runId as never
  const verificationRevision = 'binding-write'
  const readFacts = () => {
    const db = new DatabaseSync(prepared.path, { readOnly: true })
    try {
      return {
        run: db.prepare('SELECT checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId),
        operation: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(operationId),
        call: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE operation_id = ?').get(operationId),
        attempts: db
          .prepare(
            'SELECT attempt_number, claimed_at, recorded_at, conclusion, evidence_digest, receipt_json FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number'
          )
          .all(dispatchId),
        events: db.prepare('SELECT seq, type FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId),
        audits: db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?').get(runId),
      }
    } finally {
      db.close()
    }
  }
  const claim = (n: number) =>
    store.lifecycle!.claimVerificationAttempt({
      scope,
      commandId: ('cmd_15a_claim_' + n) as never,
      operationId,
      dispatchId,
      capabilityRevision: '1' as never,
      verificationRevision,
      expectedAttempts: n - 1,
      maxAttempts: 3,
      permissionRef: 'perm_15a_probe' as never,
      boundReadTarget: 'orders/7',
      deadline: 100_000,
      permissionValidUntil: 90_000,
      now: 2_020 + n * 10,
    })
  const pending = async () => {
    const page = await store.lifecycle!.readPendingVerificationPage({ scope, limit: 10 })
    if (!page.ok) throw new Error(page.failure.message)
    return page.value.find((fact) => fact.dispatchId === dispatchId)?.attempts ?? null
  }
  try {
    const base = consumeInput(prepared, dispatchId, 'cmd_15a_consume', 2_010)
    const consumed = await store.lifecycle!.consumeWriteDispatch({
      ...base,
      verifyPlan: { ...base.verifyPlan, maxAttempts: 3, verificationDeadline: 100_000 },
    })
    if (!consumed.ok) throw new Error(consumed.failure.message)
    const state = await store.lifecycle!.readLifecycleRunState({ scope, runId })
    if (!state.ok) throw new Error(state.failure.message)
    const unknown = await store.lifecycle!.recordWriteOutcome({
      scope,
      commandId: 'cmd_15a_unknown' as never,
      dispatchId,
      expectedCheckpointRevision: state.value.checkpointRevision,
      nextProgress: { checkpointRevision: state.value.checkpointRevision + 1, eventSequence: 0 },
      outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
      now: 2_020,
      inputRevision: 1,
      capabilityRevision: '1' as never,
      bindingRevision: verificationRevision,
    })
    if (!unknown.ok) throw new Error(unknown.failure.message)
    const initial = readFacts()
    const initialPending = await pending()
    expect(initialPending).toBe(0)

    for (const n of [1, 2, 3]) {
      const claimed = await claim(n)
      if (!claimed.ok) throw new Error(claimed.failure.message)
      if (n === 3) {
        const beforeReopen = readFacts()
        expect(beforeReopen.attempts[2]).toMatchObject({
          attempt_number: 3,
          recorded_at: null,
          conclusion: null,
          evidence_digest: null,
          receipt_json: null,
        })
        store.close()
        store = openLifecycleGovernedSqliteStore(prepared.path)
        expect(readFacts()).toEqual(beforeReopen)
        const inFlightPage = await pending()
        expect(inFlightPage).toBeNull()
      }
      const recorded = await store.lifecycle!.recordVerificationEvidence({
        scope,
        commandId: ('cmd_15a_record_' + n) as never,
        attemptId: claimed.value.attempt.attemptId,
        operationId,
        dispatchId,
        verificationRevision,
        evidenceDigest: String(n).repeat(64) as never,
        conclusion: 'unknown',
        matchedOperation: false,
        nextProgress: { checkpointRevision: state.value.checkpointRevision + 1, eventSequence: 0 },
        now: 2_021 + n * 10,
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
      expect(recorded.value.event.kind).toBe('operation.updated')
    }

    const recordedAll = readFacts()
    const fourth = await claim(4)
    expect(fourth).toMatchObject({ ok: false, failure: { message: 'verification budget exhausted' } })
    expect(readFacts()).toEqual(recordedAll)
    store.close()
    store = openLifecycleGovernedSqliteStore(prepared.path)
    expect(readFacts()).toEqual(recordedAll)
    const exhaustedPage = await pending()
    expect(exhaustedPage).toBeNull()
    expect(
      recordedAll.attempts.map(({ attempt_number, recorded_at, conclusion }) => ({
        attempt_number,
        recorded_at,
        conclusion,
      }))
    ).toEqual([
      { attempt_number: 1, recorded_at: 2_031, conclusion: 'unknown' },
      { attempt_number: 2, recorded_at: 2_041, conclusion: 'unknown' },
      { attempt_number: 3, recorded_at: 2_051, conclusion: 'unknown' },
    ])
    expect(recordedAll.operation?.outcome_kind).toBe('unknown')
    expect(recordedAll.events.slice(initial.events.length).map((row) => row.type)).toEqual(Array(3).fill('operation.updated'))
    expect(recordedAll.run).toEqual(initial.run)
    expect(initial.audits).toEqual({ count: 2 })
    expect(recordedAll.audits).toEqual({ count: 5 })
  } finally {
    store.close()
    prepared.store.close()
  }
})

describe('P02-30 12c planned assistant isolation and inspector', () => {
  const rawMutate = (path: string, tables: readonly string[], mutate: (db: DatabaseSync) => void): void => {
    const db = new DatabaseSync(path)
    try {
      const triggers = db
        .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (${tables.map(() => '?').join(',')}) ORDER BY name`)
        .all(...tables) as Array<{ name: string; sql: string }>
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`)
      mutate(db)
      for (const trigger of triggers) db.exec(trigger.sql)
    } finally {
      db.close()
    }
  }
  const expectOpenReject = (path: string, pattern: RegExp): void => {
    const before = readFileSync(path)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow(pattern)
    expect(readFileSync(path).equals(before)).toBe(true)
    const probe = new DatabaseSync(path)
    try {
      probe.exec('BEGIN IMMEDIATE')
      probe.exec('ROLLBACK')
    } finally {
      probe.close()
    }
  }
  const callsFor = (prefix: string) => [
    {
      toolCallId: `call_${prefix}_1`,
      operationId: `op_${prefix}_1` as never,
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      inputRevision: 1,
      evidenceRule: { kind: 'operation-result' as const },
      argsSummary: '{"tool":"orders.read"}',
      argsDigest: 'b'.repeat(64),
      executionArgs: '{"id":"1"}',
      capabilityRef: 'cap.read',
      capabilityRevision: '1' as never,
      bindingRevision: `binding_${prefix}_1`,
      actualAction: 'read',
      actualTarget: 'orders/1',
      wait: null,
    },
    {
      toolCallId: `call_${prefix}_2`,
      operationId: `op_${prefix}_2` as never,
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      inputRevision: 1,
      evidenceRule: { kind: 'operation-result' as const },
      argsSummary: '{"tool":"orders.write"}',
      argsDigest: 'c'.repeat(64),
      executionArgs: '{"id":"2","name":"n"}',
      capabilityRef: 'cap.write',
      capabilityRevision: '1' as never,
      bindingRevision: `binding_${prefix}_2`,
      actualAction: 'write',
      actualTarget: 'orders/2',
      wait: null,
    },
  ]
  const planNoWait = async (prefix: string) => {
    const path = tempDbPath(prefix)
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    const lifecycle = store.lifecycle!
    const runId = await admit(store, `cmd_admit_${prefix}`)
    const claimed = await lifecycle.claimRun({
      scope,
      commandId: `cmd_claim_${prefix}` as never,
      runId: runId as never,
      expectedCheckpointRevision: 1,
      owner,
      now: 2_000,
    })
    if (!claimed.ok) throw new Error(claimed.failure.message)
    const stateBeforePlan = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!stateBeforePlan.ok) throw new Error(stateBeforePlan.failure.message)
    const batchId = `batch_${prefix}`
    const assistantEntryId = `entry_${prefix}`
    const planned = await lifecycle.recordBatchPlan({
      scope,
      commandId: `cmd_plan_${prefix}` as never,
      runId: runId as never,
      owner,
      expectedCheckpointRevision: 1,
      now: 2_001,
      batchId: batchId as never,
      assistantEntryId,
      assistantText: `ASSISTANT_${prefix}`,
      capsetRef: 'lifecycle',
      plannedAt: 2_001,
      calls: callsFor(prefix),
      initialWait: null,
    })
    if (!planned.ok) throw new Error(planned.failure.message)
    return { path, store, lifecycle, runId, batchId, assistantEntryId, planned: planned.value, stateBeforePlan: stateBeforePlan.value }
  }
  const commitNoWait = async (prefix: string) => {
    const fixture = await planNoWait(prefix)
    const { lifecycle, runId, batchId, assistantEntryId } = fixture
    const calls = callsFor(prefix)
    for (let index = 0; index < calls.length; index += 1) {
      const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!state.ok) throw new Error(state.failure.message)
      const call = calls[index]!
      const recorded = await lifecycle.recordOrdinaryResult({
        scope,
        commandId: `cmd_result_${prefix}_${index}` as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: state.value.checkpointRevision,
        nextProgress: { checkpointRevision: state.value.checkpointRevision + 1, eventSequence: 0 },
        operationId: call.operationId,
        attemptId: `attempt_${prefix}_${index}` as never,
        batchId: batchId as never,
        batchAutoAllowed: true,
        resultDigest: 'd'.repeat(64) as never,
        conclusion: 'succeeded',
        resultText: `RESULT_${prefix}_${index}`,
        isError: false,
        truncated: false,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: call.bindingRevision,
        now: 2_010 + index,
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
    }
    const beforeCommit = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!beforeCommit.ok) throw new Error(beforeCommit.failure.message)
    const state = beforeCommit.value
    const results = state.calls.map((call) => ({
      toolCallId: call.toolCallId,
      operationId: call.operationId,
      resultRef: call.resultRef as never,
      conclusion: (call.conclusion ?? 'not-executed') as never,
      committedAt: 2_020,
    }))
    const commitInput = {
      scope,
      commandId: `cmd_commit_${prefix}` as never,
      runId: runId as never,
      owner,
      expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
      expectedCheckpointRevision: state.checkpointRevision,
      batchId: batchId as never,
      assistant: {
        messageId: assistantEntryId,
        toolCallIds: calls.map((call) => call.toolCallId),
        contentDigest: createHash('sha256').update(`ASSISTANT_${prefix}`).digest('hex') as never,
        createdAt: 2_020,
      },
      results,
      completion: 'tool-turn' as const,
      nextProgress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence },
      now: 2_020,
    }
    const committed = await lifecycle.commitTurn(commitInput)
    if (!committed.ok) throw new Error(committed.failure.message)
    return { ...fixture, calls, results, commitInput, committed: committed.value, state }
  }
  const readBaseInfo = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const batch = db
        .prepare(
          `SELECT b.run_id, b.batch_id, b.assistant_entry_id, a.conversation_id, r.actor_id,
                  (SELECT COALESCE(MAX(seq), 0) FROM runtime_session_entries WHERE conversation_id = a.conversation_id) AS max_entry_seq,
                  (SELECT COALESCE(MAX(seq), 0) FROM runtime_events WHERE run_id = b.run_id) AS max_event_seq
           FROM runtime_lifecycle_batches b
           JOIN runtime_governance_run_admissions a ON a.run_id = b.run_id
           JOIN runtime_runs r ON r.id = b.run_id
           ORDER BY b.run_id LIMIT 1`
        )
        .get() as {
        run_id: string
        batch_id: string
        assistant_entry_id: string
        conversation_id: string
        actor_id: string
        max_entry_seq: number
        max_event_seq: number
      }
      return { ...batch, max_event_seq: Number(batch.max_event_seq), max_entry_seq: Number(batch.max_entry_seq) }
    } finally {
      db.close()
    }
  }

  it('12c production plan/no-Wait and Wait keep the assistant private until commit and publish ordered pairing once', async () => {
    const noWait = await planNoWait('12c-plan-nowait')
    try {
      expect('assistantEntrySeq' in noWait.planned).toBe(false)
      expect(noWait.planned.events).toEqual([])
      expect(noWait.planned.progress).toEqual({ checkpointRevision: 2, eventSequence: noWait.stateBeforePlan.eventSequence })
      const info = readBaseInfo(noWait.path)
      const db = new DatabaseSync(noWait.path, { readOnly: true })
      try {
        expect(
          db.prepare('SELECT planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?').get(noWait.runId, noWait.batchId)
        ).toEqual({
          planned_assistant_json: JSON.stringify({
            v: 1,
            createdAt: 2_001,
            calls: [
              {
                toolCallId: 'call_12c-plan-nowait_1',
                operationId: 'op_12c-plan-nowait_1',
                toolName: 'orders.read',
                toolKind: 'business.query',
                arguments: { id: '1' },
              },
              {
                toolCallId: 'call_12c-plan-nowait_2',
                operationId: 'op_12c-plan-nowait_2',
                toolName: 'orders.write',
                toolKind: 'business.command',
                arguments: { id: '2', name: 'n' },
              },
            ],
          }),
        })
        expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(noWait.runId)).toEqual({
          count: 0,
        })
        expect(
          db
            .prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'entry.appended' AND json_extract(payload, '$.entryId') = ?")
            .get(noWait.runId, noWait.assistantEntryId)
        ).toEqual({ count: 0 })
        expect(db.prepare('SELECT last_event_seq FROM runtime_runs WHERE id = ?').get(noWait.runId)).toEqual({ last_event_seq: info.max_event_seq })
      } finally {
        db.close()
      }
      noWait.store.close()
      const reopened = openLifecycleGovernedSqliteStore(noWait.path)
      reopened.close()
      const checkPath = tempDbPath('12c-plan-check')
      copyFileSync(noWait.path, checkPath)
      rawMutate(checkPath, ['runtime_lifecycle_batches'], (db) => {
        const original = (
          db.prepare('SELECT planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?').get(noWait.runId, noWait.batchId) as {
            planned_assistant_json: string
          }
        ).planned_assistant_json
        const parsed = JSON.parse(original) as { v: number; createdAt: number; calls: Array<Record<string, unknown>> }
        const invalidValues: unknown[] = [
          '{',
          null,
          JSON.stringify({ v: 2, createdAt: parsed.createdAt, calls: parsed.calls }),
          JSON.stringify({ v: 1, createdAt: parsed.createdAt, calls: parsed.calls.slice(0, 1) }),
          JSON.stringify({ v: 1, createdAt: 8640000000000001, calls: parsed.calls }),
          JSON.stringify({ v: 1, calls: parsed.calls }),
          JSON.stringify({ v: 1, createdAt: parsed.createdAt, calls: 'not-array' }),
        ]
        for (const value of invalidValues) {
          expect(() =>
            db
              .prepare('UPDATE runtime_lifecycle_batches SET planned_assistant_json = ? WHERE run_id = ? AND batch_id = ?')
              .run(value as never, noWait.runId, noWait.batchId)
          ).toThrow(/CHECK constraint failed|NOT NULL constraint failed/)
        }
        expect(
          db.prepare('SELECT planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?').get(noWait.runId, noWait.batchId)
        ).toEqual({ planned_assistant_json: original })
      })
    } finally {
      try {
        noWait.store.close()
      } catch {
        // already closed
      }
    }

    const waitPath = tempDbPath('12c-plan-wait')
    seedLifecycle(waitPath)
    const waitStore = openLifecycleGovernedSqliteStore(waitPath)
    try {
      const lifecycle = waitStore.lifecycle!
      const runId = await admit(waitStore, 'cmd_admit_12c_wait')
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cmd_claim_12c_wait' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner,
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cmd_plan_12c_wait' as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_12c_wait' as never,
        assistantEntryId: 'entry_12c_wait',
        assistantText: 'ASSISTANT_12C_WAIT',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            ...callsFor('12c_wait')[0]!,
            wait: {
              waitId: 'wait_12c_wait' as never,
              operationId: 'op_12c_wait_1' as never,
              kind: 'confirmation' as const,
              inputRevision: 1,
              deadline: 90_000,
            },
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      expect('assistantEntrySeq' in planned.value).toBe(false)
      expect(planned.value.events.map((event) => event.kind)).toEqual(['wait.opened', 'run.status'])
      expect(planned.value.progress.eventSequence).toBe(planned.value.events[1]!.sequence)
      const readyForCommit = new DatabaseSync(waitPath, { readOnly: true })
      try {
        expect(readyForCommit.prepare('SELECT last_event_seq FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
          last_event_seq: planned.value.progress.eventSequence,
        })
        expect(
          readyForCommit.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(runId)
        ).toEqual({ count: 0 })
        expect(
          readyForCommit
            .prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND json_extract(payload, '$.entryId') = 'entry_12c_wait'")
            .get(runId)
        ).toEqual({ count: 0 })
      } finally {
        readyForCommit.close()
      }
    } finally {
      waitStore.close()
    }
    const waitReopened = openLifecycleGovernedSqliteStore(waitPath)
    waitReopened.close()

    const committed = await commitNoWait('12c-commit-order')
    try {
      expect(committed.committed.events.map((event) => event.kind)).toEqual([
        'entry.appended',
        'entry.appended',
        'entry.appended',
        'message.completed',
        'run.status',
      ])
      const eventSeqs = committed.committed.events.map((event) => event.sequence)
      expect(eventSeqs).toEqual([...eventSeqs].sort((a, b) => a - b))
      expect(committed.committed.progress.eventSequence).toBe(eventSeqs[eventSeqs.length - 1])
      const db = new DatabaseSync(committed.path, { readOnly: true })
      try {
        const rows = db.prepare('SELECT seq, type FROM runtime_events WHERE run_id = ? ORDER BY seq').all(committed.runId) as Array<{
          seq: number
          type: string
        }>
        const committedRows = rows.filter((row) => eventSeqs.includes(row.seq))
        expect(committedRows.map((row) => row.type)).toEqual(['entry.appended', 'entry.appended', 'entry.appended', 'message.completed', 'run.status'])
        expect(db.prepare('SELECT created_at FROM runtime_session_entries WHERE id = ?').get(committed.assistantEntryId)).toEqual({
          created_at: new Date(2_001).toISOString(),
        })
        expect(
          db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(committed.runId)
        ).toEqual({
          count: 1,
        })
        expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'").get(committed.runId)).toEqual({
          count: 2,
        })
      } finally {
        db.close()
      }
      const replay = await committed.lifecycle.commitTurn(committed.commitInput)
      if (!replay.ok) throw new Error(replay.failure.message)
      expect(replay.value.events).toEqual([])
      expect(replay.value.receipt.id).toBe(committed.committed.receipt.id)
      expect(replay.value.progress).toEqual(committed.committed.progress)
      committed.store.close()
      const reopened = openLifecycleGovernedSqliteStore(committed.path)
      reopened.close()
    } finally {
      try {
        committed.store.close()
      } catch {
        // already closed
      }
    }
  }, 30_000)

  it('12c inspector rejects uncommitted public references and raw receipt groups with zero writes', async () => {
    const planned = await planNoWait('12c-uncommitted')
    planned.store.close()
    const info = readBaseInfo(planned.path)
    const iso = new Date(2_002).toISOString()
    const uncommittedCases: Array<{ name: string; tables: string[]; mutate: (db: DatabaseSync) => void }> = [
      {
        name: 'only-assistant-entry',
        tables: ['runtime_session_entries'],
        mutate: (db) => {
          db.prepare(
            `INSERT INTO runtime_session_entries
               (id, conversation_id, actor_id, seq, kind, created_at, run_id, assistant_text, assistant_tool_calls)
             VALUES (?, ?, ?, ?, 'assistant_message', ?, ?, 'LEAK', '[]')`
          ).run(info.assistant_entry_id, info.conversation_id, info.actor_id, info.max_entry_seq + 1, iso, info.run_id)
        },
      },
      {
        name: 'only-assistant-entry-appended',
        tables: ['runtime_events', 'runtime_runs'],
        mutate: (db) => {
          db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
            info.run_id,
            info.max_event_seq + 1,
            'entry.appended',
            iso,
            JSON.stringify({ entryId: info.assistant_entry_id, seq: info.max_entry_seq + 1, kind: 'assistant_message' })
          )
          db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(info.max_event_seq + 1, info.run_id)
        },
      },
      {
        name: 'only-message-completed',
        tables: ['runtime_events', 'runtime_runs'],
        mutate: (db) => {
          db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
            info.run_id,
            info.max_event_seq + 1,
            'message.completed',
            iso,
            JSON.stringify({ entryId: info.assistant_entry_id, messageId: info.assistant_entry_id, text: 'LEAK', toolCalls: [] })
          )
          db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(info.max_event_seq + 1, info.run_id)
        },
      },
      {
        name: 'only-result-entry',
        tables: ['runtime_session_entries'],
        mutate: (db) => {
          db.prepare(
            `INSERT INTO runtime_session_entries
               (id, conversation_id, actor_id, seq, kind, created_at, run_id, tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error)
             VALUES (?, ?, ?, ?, 'tool_result', ?, ?, ?, 'succeeded', 'LEAK', 0, 0)`
          ).run('entry_orphan_result', info.conversation_id, info.actor_id, info.max_entry_seq + 1, iso, info.run_id, `op_${'12c-uncommitted'}_1`)
        },
      },
      {
        name: 'only-result-entry-appended',
        tables: ['runtime_events', 'runtime_runs'],
        mutate: (db) => {
          db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
            info.run_id,
            info.max_event_seq + 1,
            'entry.appended',
            iso,
            JSON.stringify({ entryId: 'entry_missing_result_event', seq: info.max_entry_seq + 1, kind: 'tool_result' })
          )
          db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(info.max_event_seq + 1, info.run_id)
        },
      },
    ]
    for (const entry of uncommittedCases) {
      const copy = tempDbPath(`12c-uncommitted-${entry.name}`)
      copyFileSync(planned.path, copy)
      rawMutate(copy, entry.tables, entry.mutate)
      expectOpenReject(copy, /lifecycle batch/)
    }

    const committed = await commitNoWait('12c-receipts')
    committed.store.close()
    const positive = openLifecycleGovernedSqliteStore(committed.path)
    positive.close()
    const receiptTables = ['runtime_lifecycle_receipts']
    const setReceipt = (db: DatabaseSync, mutate: (parsed: Record<string, any>) => void): void => {
      const row = db.prepare("SELECT result_json, run_id, command_id FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit' LIMIT 1").get() as {
        result_json: string
        run_id: string
        command_id: string
      }
      const parsed = JSON.parse(row.result_json) as Record<string, any>
      mutate(parsed)
      db.prepare('UPDATE runtime_lifecycle_receipts SET result_json = ? WHERE run_id = ? AND command_id = ? AND kind = ?').run(
        JSON.stringify(parsed),
        row.run_id,
        row.command_id,
        'turn.commit'
      )
    }
    const insertReceipt = (db: DatabaseSync, batchId: string): void => {
      const source = db.prepare("SELECT * FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit' LIMIT 1").get() as Record<string, unknown>
      const parsed = JSON.parse(String(source.result_json)) as Record<string, any>
      parsed.batchId = batchId
      db.prepare(
        `INSERT INTO runtime_lifecycle_receipts (run_id, kind, command_id, target_id, digest, result_json, receipt_id, committed_at)
         VALUES (?, 'turn.commit', 'cmd_second_receipt', ?, ?, ?, 'receipt_second_12c', ?)`
      ).run(String(source.run_id), String(source.target_id), String(source.digest), JSON.stringify(parsed), Number(source.committed_at))
    }
    const receiptCases: Array<{ name: string; mutate: (db: DatabaseSync) => void; pattern: RegExp }> = [
      {
        name: 'zero-raw-receipts',
        mutate: (db) => {
          db.prepare("DELETE FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'").run()
        },
        pattern: /lifecycle batch/,
      },
      {
        name: 'one-cross-batch-payload',
        mutate: (db) => setReceipt(db, (parsed) => (parsed.batchId = 'batch_other')),
        pattern: /lifecycle batch receipt mismatch/,
      },
      {
        name: 'two-one-match-one-cross',
        mutate: (db) => insertReceipt(db, 'batch_other'),
        pattern: /lifecycle batch receipt mismatch/,
      },
      {
        name: 'two-both-cross',
        mutate: (db) => {
          setReceipt(db, (parsed) => (parsed.batchId = 'batch_wrong_a'))
          insertReceipt(db, 'batch_wrong_b')
        },
        pattern: /lifecycle batch receipt mismatch/,
      },
      {
        name: 'receipt-progress-missing',
        mutate: (db) => setReceipt(db, (parsed) => delete parsed.progress),
        pattern: /lifecycle batch receipt progress mismatch/,
      },
    ]
    for (const entry of receiptCases) {
      const copy = tempDbPath(`12c-receipt-${entry.name}`)
      copyFileSync(committed.path, copy)
      rawMutate(copy, receiptTables, entry.mutate)
      expectOpenReject(copy, entry.pattern)
    }
    const progressCopy = tempDbPath('12c-receipt-progress-beyond-run')
    copyFileSync(committed.path, progressCopy)
    rawMutate(progressCopy, receiptTables.concat(['runtime_runs']), (db) => {
      const run = db.prepare('SELECT checkpoint_revision FROM runtime_runs WHERE id = ?').get(committed.runId) as { checkpoint_revision: number }
      setReceipt(db, (parsed) => (parsed.progress.checkpointRevision = Number(run.checkpoint_revision) + 1))
    })
    expectOpenReject(progressCopy, /lifecycle batch receipt progress mismatch/)
  }, 30_000)

  it('12c inspector validates committed order, immutable entries and all paired events while allowing late verification and terminal', async () => {
    const committed = await commitNoWait('12c-committed')
    committed.store.close()
    const baseOpen = openLifecycleGovernedSqliteStore(committed.path)
    baseOpen.close()
    const info = readBaseInfo(committed.path)
    const ids = (() => {
      const db = new DatabaseSync(committed.path, { readOnly: true })
      try {
        const results = db
          .prepare("SELECT id, tool_operation_id FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' ORDER BY seq")
          .all(committed.runId) as Array<{ id: string; tool_operation_id: string }>
        const events = db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(committed.runId) as Array<{
          seq: number
          type: string
          payload: string
        }>
        const receipt = db.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(committed.runId) as {
          result_json: string
        }
        return { results, events, receipt }
      } finally {
        db.close()
      }
    })()
    const eventByEntry = (entryId: string) =>
      ids.events.find((event) => event.type === 'entry.appended' && (JSON.parse(event.payload) as { entryId?: string }).entryId === entryId)!
    const assistantEvent = eventByEntry(committed.assistantEntryId)
    const messageEvent = ids.events.find((event) => event.type === 'message.completed')!
    const tailEvent = ids.events.find(
      (event) => event.seq === (JSON.parse(ids.receipt.result_json) as { progress: { eventSequence: number } }).progress.eventSequence
    )!
    const mutation = (name: string, tables: string[], fn: (db: DatabaseSync) => void, pattern = /lifecycle batch/) => {
      const copy = tempDbPath(`12c-committed-${name}`)
      copyFileSync(committed.path, copy)
      rawMutate(copy, tables, fn)
      expectOpenReject(copy, pattern)
    }
    mutation('missing-assistant-entry', ['runtime_session_entries'], (db) => {
      db.prepare('DELETE FROM runtime_session_entries WHERE id = ?').run(committed.assistantEntryId)
    })
    mutation('assistant-text', ['runtime_session_entries'], (db) => {
      db.prepare("UPDATE runtime_session_entries SET assistant_text = 'TAMPERED' WHERE id = ?").run(committed.assistantEntryId)
    })
    mutation('assistant-created-at', ['runtime_session_entries'], (db) => {
      db.prepare("UPDATE runtime_session_entries SET created_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(committed.assistantEntryId)
    })
    mutation('assistant-tool-calls', ['runtime_session_entries'], (db) => {
      db.prepare('UPDATE runtime_session_entries SET assistant_tool_calls = ? WHERE id = ?').run(
        JSON.stringify([{ operationId: 'op_wrong', toolCallId: 'call_wrong', toolName: 'orders.read', toolKind: 'business.query', arguments: {} }]),
        committed.assistantEntryId
      )
    })
    mutation('assistant-kind', ['runtime_session_entries'], (db) => {
      db.prepare(
        `UPDATE runtime_session_entries
         SET kind = 'tool_result', assistant_text = NULL, assistant_tool_calls = NULL,
             tool_operation_id = 'op_wrong', tool_status = 'succeeded', tool_text = 'x'
         WHERE id = ?`
      ).run(committed.assistantEntryId)
    })
    mutation('result-missing', ['runtime_session_entries'], (db) => {
      db.prepare('DELETE FROM runtime_session_entries WHERE id = ?').run(ids.results[0]!.id)
    })
    mutation('result-duplicate', ['runtime_session_entries'], (db) => {
      const row = db.prepare('SELECT * FROM runtime_session_entries WHERE id = ?').get(ids.results[0]!.id) as Record<string, unknown>
      db.prepare(
        `INSERT INTO runtime_session_entries
           (id, conversation_id, actor_id, seq, kind, created_at, run_id, tool_operation_id, tool_status, tool_text, tool_truncated, tool_is_error)
         VALUES ('entry_duplicate_12c', ?, ?, ?, 'tool_result', ?, ?, ?, 'succeeded', 'dup', 0, 0)`
      ).run(
        String(row.conversation_id),
        String(row.actor_id),
        info.max_entry_seq + 1,
        String(row.created_at),
        String(row.run_id),
        String(row.tool_operation_id)
      )
    })
    mutation('result-wrong-kind', ['runtime_session_entries'], (db) => {
      db.prepare("UPDATE runtime_session_entries SET kind = 'assistant_message', assistant_text = 'wrong', assistant_tool_calls = '[]' WHERE id = ?").run(
        ids.results[0]!.id
      )
    })
    mutation('result-cross-actor', ['runtime_session_entries'], (db) => {
      db.prepare("UPDATE runtime_session_entries SET actor_id = 'actor_b' WHERE id = ?").run(ids.results[0]!.id)
    })
    mutation('result-order-swapped', ['runtime_session_entries'], (db) => {
      const seqA = Number((db.prepare('SELECT seq FROM runtime_session_entries WHERE id = ?').get(ids.results[0]!.id) as { seq: number }).seq)
      const seqB = Number((db.prepare('SELECT seq FROM runtime_session_entries WHERE id = ?').get(ids.results[1]!.id) as { seq: number }).seq)
      db.prepare('UPDATE runtime_session_entries SET seq = 99999 WHERE id = ?').run(ids.results[0]!.id)
      db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(seqA, ids.results[1]!.id)
      db.prepare('UPDATE runtime_session_entries SET seq = ? WHERE id = ?').run(seqB, ids.results[0]!.id)
    })
    mutation('assistant-event-missing', ['runtime_events'], (db) => {
      db.prepare('DELETE FROM runtime_events WHERE run_id = ? AND seq = ?').run(committed.runId, assistantEvent.seq)
    })
    mutation('result-event-missing', ['runtime_events'], (db) => {
      const resultEvent = eventByEntry(ids.results[0]!.id)
      db.prepare('DELETE FROM runtime_events WHERE run_id = ? AND seq = ?').run(committed.runId, resultEvent.seq)
    })
    mutation('assistant-event-duplicate', ['runtime_events', 'runtime_runs'], (db) => {
      const nextSeq = info.max_event_seq + 1
      db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
        committed.runId,
        nextSeq,
        'entry.appended',
        new Date(2_030).toISOString(),
        assistantEvent.payload
      )
      db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(nextSeq, committed.runId)
    })
    mutation('result-event-payload-kind', ['runtime_events'], (db) => {
      const resultEvent = eventByEntry(ids.results[0]!.id)
      const payload = JSON.parse(resultEvent.payload) as Record<string, unknown>
      payload.kind = 'assistant_message'
      db.prepare('UPDATE runtime_events SET payload = ? WHERE run_id = ? AND seq = ?').run(JSON.stringify(payload), committed.runId, resultEvent.seq)
    })
    mutation('message-event-text', ['runtime_events'], (db) => {
      const payload = JSON.parse(messageEvent.payload) as Record<string, unknown>
      payload.text = 'TAMPERED_MESSAGE'
      db.prepare('UPDATE runtime_events SET payload = ? WHERE run_id = ? AND seq = ?').run(JSON.stringify(payload), committed.runId, messageEvent.seq)
    })
    mutation('message-event-tool-calls', ['runtime_events'], (db) => {
      const payload = JSON.parse(messageEvent.payload) as Record<string, unknown>
      payload.toolCalls = [{ operationId: 'op_wrong', toolCallId: 'call_wrong' }]
      db.prepare('UPDATE runtime_events SET payload = ? WHERE run_id = ? AND seq = ?').run(JSON.stringify(payload), committed.runId, messageEvent.seq)
    })
    mutation('message-event-duplicate', ['runtime_events', 'runtime_runs'], (db) => {
      const nextSeq = info.max_event_seq + 1
      db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
        committed.runId,
        nextSeq,
        'message.completed',
        new Date(2_030).toISOString(),
        messageEvent.payload
      )
      db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(nextSeq, committed.runId)
    })
    mutation('message-event-beyond-progress', ['runtime_events', 'runtime_runs'], (db) => {
      const nextSeq = info.max_event_seq + 1
      db.prepare('DELETE FROM runtime_events WHERE run_id = ? AND seq = ?').run(committed.runId, messageEvent.seq)
      db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
        committed.runId,
        nextSeq,
        'message.completed',
        new Date(2_030).toISOString(),
        messageEvent.payload
      )
      db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(nextSeq, committed.runId)
    })
    mutation('event-order-swapped', ['runtime_events'], (db) => {
      const resultEvent = eventByEntry(ids.results[0]!.id)
      db.prepare('UPDATE runtime_events SET seq = 99999 WHERE run_id = ? AND seq = ?').run(committed.runId, assistantEvent.seq)
      db.prepare('UPDATE runtime_events SET seq = ? WHERE run_id = ? AND seq = ?').run(assistantEvent.seq, committed.runId, resultEvent.seq)
      db.prepare('UPDATE runtime_events SET seq = ? WHERE run_id = ? AND seq = 99999').run(resultEvent.seq, committed.runId)
    })
    mutation(
      'tail-not-run-status',
      ['runtime_lifecycle_receipts'],
      (db) => {
        setReceiptJson(db, committed.runId, (parsed) => (parsed.progress.eventSequence = messageEvent.seq))
      },
      /lifecycle batch tail status mismatch/
    )
    mutation(
      'tail-wrong-status',
      ['runtime_events'],
      (db) => {
        const payload = JSON.parse(tailEvent.payload) as Record<string, unknown>
        payload.status = 'waiting'
        db.prepare('UPDATE runtime_events SET payload = ? WHERE run_id = ? AND seq = ?').run(JSON.stringify(payload), committed.runId, tailEvent.seq)
      },
      /lifecycle batch tail status mismatch/
    )
    mutation(
      'planned-extra-root-key',
      ['runtime_lifecycle_batches'],
      (db) => {
        const row = db
          .prepare('SELECT planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?')
          .get(committed.runId, committed.batchId) as {
          planned_assistant_json: string
        }
        const parsed = JSON.parse(row.planned_assistant_json) as Record<string, unknown>
        parsed.extra = 1
        db.prepare('UPDATE runtime_lifecycle_batches SET planned_assistant_json = ? WHERE run_id = ? AND batch_id = ?').run(
          JSON.stringify(parsed),
          committed.runId,
          committed.batchId
        )
      },
      /lifecycle batch planned assistant mismatch/
    )
    mutation(
      'planned-non-canonical',
      ['runtime_lifecycle_batches'],
      (db) => {
        const row = db
          .prepare('SELECT planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?')
          .get(committed.runId, committed.batchId) as {
          planned_assistant_json: string
        }
        db.prepare('UPDATE runtime_lifecycle_batches SET planned_assistant_json = ? WHERE run_id = ? AND batch_id = ?').run(
          ` ${row.planned_assistant_json}`,
          committed.runId,
          committed.batchId
        )
      },
      /lifecycle batch planned assistant mismatch/
    )
    mutation(
      'planned-call-binding',
      ['runtime_lifecycle_batches'],
      (db) => {
        const row = db
          .prepare('SELECT planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? AND batch_id = ?')
          .get(committed.runId, committed.batchId) as {
          planned_assistant_json: string
        }
        const parsed = JSON.parse(row.planned_assistant_json) as { calls: Array<Record<string, unknown>> }
        parsed.calls[0]!.toolName = 'orders.write'
        db.prepare('UPDATE runtime_lifecycle_batches SET planned_assistant_json = ? WHERE run_id = ? AND batch_id = ?').run(
          JSON.stringify(parsed),
          committed.runId,
          committed.batchId
        )
      },
      /lifecycle batch call identity mismatch/
    )

    const latePath = tempDbPath('12c-late-verification')
    copyFileSync(committed.path, latePath)
    rawMutate(latePath, ['runtime_lifecycle_calls', 'runtime_operations', 'runtime_events', 'runtime_runs'], (db) => {
      const opId = committed.calls[0]!.operationId as string
      db.prepare(
        `INSERT INTO runtime_audit_log
           (id, run_id, operation_id, input_version, actor_id, tool_name, tool_kind, risk_level, outbound, ok, code, reason,
            input_hash, output_json, elapsed_ms, created_at, at)
         SELECT 'audit_late_12c', run_id, operation_id, input_version, actor_id, tool_name, tool_kind, risk_level, outbound, 0,
                'OPERATION_FAILED', 'late verification', input_hash, '{"text":"late"}', elapsed_ms, created_at, at
         FROM runtime_audit_log WHERE run_id = ? AND operation_id = ? LIMIT 1`
      ).run(committed.runId, opId)
      db.prepare('UPDATE runtime_lifecycle_calls SET conclusion = ?, result_ref = ? WHERE run_id = ? AND operation_id = ?').run(
        'failed',
        'audit_late_12c',
        committed.runId,
        opId
      )
      db.prepare(
        `UPDATE runtime_operations SET status = 'failed', outcome_kind = 'failed', outcome_outbound = 1,
           outcome_audit_id = 'audit_late_12c', outcome_result_summary = 'late'
         WHERE id = ?`
      ).run(opId)
      const nextSeq = info.max_event_seq + 1
      db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
        committed.runId,
        nextSeq,
        'operation.updated',
        new Date(2_030).toISOString(),
        JSON.stringify({ operation: { id: opId, outcome: { kind: 'failed', auditId: 'audit_late_12c' } } })
      )
      db.prepare('UPDATE runtime_runs SET last_event_seq = ?, checkpoint_revision = checkpoint_revision + 1 WHERE id = ?').run(nextSeq, committed.runId)
    })
    const lateStore = openLifecycleGovernedSqliteStore(latePath)
    try {
      const state = await lateStore.lifecycle!.readLifecycleRunState({ scope, runId: committed.runId as never })
      expect(state.ok).toBe(true)
    } finally {
      lateStore.close()
    }
    const lateNegative = tempDbPath('12c-late-verification-negative')
    copyFileSync(latePath, lateNegative)
    rawMutate(lateNegative, ['runtime_events', 'runtime_runs'], (db) => {
      const nextSeq = info.max_event_seq + 2
      db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
        committed.runId,
        nextSeq,
        'entry.appended',
        new Date(2_031).toISOString(),
        assistantEvent.payload
      )
      db.prepare('UPDATE runtime_runs SET last_event_seq = ? WHERE id = ?').run(nextSeq, committed.runId)
    })
    expectOpenReject(lateNegative, /lifecycle batch event pairing mismatch/)

    const finalPath = tempDbPath('12c-terminal-positive')
    copyFileSync(committed.path, finalPath)
    const finalStore = openLifecycleGovernedSqliteStore(finalPath)
    try {
      const state = await finalStore.lifecycle!.readLifecycleRunState({ scope, runId: committed.runId as never })
      if (!state.ok) throw new Error(state.failure.message)
      const finalized = await finalStore.lifecycle!.finalizeRun({
        scope,
        commandId: 'cmd_12c_terminal_finalize' as never,
        runId: committed.runId as never,
        expectedCheckpointRevision: state.value.checkpointRevision,
        expectedOwner: owner,
        outcome: 'completed',
        finalAnswer: 'FINAL_12C_ANSWER',
        now: 2_040,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
    } finally {
      finalStore.close()
    }
    const finalReopened = openLifecycleGovernedSqliteStore(finalPath)
    finalReopened.close()
  }, 30_000)

  it('12c real opener creates the new schema and rejects old or changed batch shapes with zero writes and lock reacquire', () => {
    const freshPath = tempDbPath('12c-opener-new')
    seedLifecycle(freshPath)
    const first = openLifecycleGovernedSqliteStore(freshPath)
    first.close()
    const second = openLifecycleGovernedSqliteStore(freshPath)
    second.close()

    const base = tempDbPath('12c-opener-old-shape-base')
    seedLifecycle(base)
    const baseStore = openLifecycleGovernedSqliteStore(base)
    baseStore.close()

    const oldShape = tempDbPath('12c-opener-old-batch-shape')
    copyFileSync(base, oldShape)
    rawMutate(oldShape, ['runtime_lifecycle_batches'], (db) => {
      db.exec(`CREATE TABLE runtime_lifecycle_batches_old (
  run_id TEXT NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  batch_id TEXT NOT NULL CHECK (length(batch_id) > 0),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  assistant_entry_id TEXT NOT NULL UNIQUE CHECK (length(assistant_entry_id) > 0),
  assistant_text TEXT NOT NULL,
  call_count INTEGER NOT NULL CHECK (call_count BETWEEN 1 AND 256),
  capset_ref TEXT NOT NULL CHECK (length(capset_ref) > 0),
  planned_at INTEGER NOT NULL CHECK (planned_at >= 0),
  PRIMARY KEY (run_id, batch_id),
  UNIQUE (run_id, ordinal)
) STRICT;`)
      db.exec(
        'INSERT INTO runtime_lifecycle_batches_old SELECT run_id, batch_id, ordinal, assistant_entry_id, assistant_text, call_count, capset_ref, planned_at FROM runtime_lifecycle_batches'
      )
      db.exec('DROP TABLE runtime_lifecycle_batches')
      db.exec('ALTER TABLE runtime_lifecycle_batches_old RENAME TO runtime_lifecycle_batches')
    })
    expectOpenReject(oldShape, /runtime_lifecycle_batches/)

    const weakCheck = tempDbPath('12c-opener-weak-batch-shape')
    copyFileSync(base, weakCheck)
    rawMutate(weakCheck, ['runtime_lifecycle_batches'], (db) => {
      db.exec(`CREATE TABLE runtime_lifecycle_batches_weak (
  run_id TEXT NOT NULL REFERENCES runtime_lifecycle_runs(run_id) ON DELETE RESTRICT,
  batch_id TEXT NOT NULL CHECK (length(batch_id) > 0),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  assistant_entry_id TEXT NOT NULL UNIQUE CHECK (length(assistant_entry_id) > 0),
  assistant_text TEXT NOT NULL,
  call_count INTEGER NOT NULL CHECK (call_count BETWEEN 1 AND 256),
  capset_ref TEXT NOT NULL CHECK (length(capset_ref) > 0),
  planned_at INTEGER NOT NULL CHECK (planned_at >= 0),
  planned_assistant_json TEXT NOT NULL,
  PRIMARY KEY (run_id, batch_id),
  UNIQUE (run_id, ordinal)
) STRICT;`)
      db.exec(
        'INSERT INTO runtime_lifecycle_batches_weak SELECT run_id, batch_id, ordinal, assistant_entry_id, assistant_text, call_count, capset_ref, planned_at, planned_assistant_json FROM runtime_lifecycle_batches'
      )
      db.exec('DROP TABLE runtime_lifecycle_batches')
      db.exec('ALTER TABLE runtime_lifecycle_batches_weak RENAME TO runtime_lifecycle_batches')
    })
    expectOpenReject(weakCheck, /runtime_lifecycle_batches/)
  })

  function setReceiptJson(db: DatabaseSync, runId: string, mutate: (parsed: Record<string, any>) => void): void {
    const row = db.prepare("SELECT result_json, command_id FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit' LIMIT 1").get(runId) as {
      result_json: string
      command_id: string
    }
    const parsed = JSON.parse(row.result_json) as Record<string, any>
    mutate(parsed)
    db.prepare("UPDATE runtime_lifecycle_receipts SET result_json = ? WHERE run_id = ? AND command_id = ? AND kind = 'turn.commit'").run(
      JSON.stringify(parsed),
      runId,
      row.command_id
    )
  }
  it('12b managed source read attaches a frozen private source descriptor for an active L28 unknown pair', async () => {
    const prepared = await prepareApprovedWrite('12b-b-managed-source')
    try {
      const lifecycle = prepared.store.lifecycle!
      const consumed = await lifecycle.consumeWriteDispatch(consumeInput(prepared, 'dispatch_1', 'cmd_12b_consume', 2_010))
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cmd_12b_unknown' as never,
        dispatchId: 'dispatch_1' as never,
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        now: 2_020,
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const beforeCommit = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!beforeCommit.ok) throw new Error(beforeCommit.failure.message)
      const committed = await lifecycle.commitTurn({
        scope,
        commandId: 'cmd_12b_commit' as never,
        runId: prepared.runId as never,
        owner,
        expectedProgress: { checkpointRevision: beforeCommit.value.checkpointRevision, eventSequence: beforeCommit.value.eventSequence },
        expectedCheckpointRevision: beforeCommit.value.checkpointRevision,
        batchId: beforeCommit.value.batch!.batchId,
        assistant: {
          messageId: beforeCommit.value.batch!.assistantEntryId,
          toolCallIds: beforeCommit.value.calls.map((call) => call.toolCallId),
          contentDigest: createHash('sha256').update('confirming write').digest('hex') as never,
          createdAt: 2_001,
        },
        results: beforeCommit.value.calls.map((call) => ({
          toolCallId: call.toolCallId,
          operationId: call.operationId,
          resultRef: call.resultRef as never,
          conclusion: (call.conclusion ?? 'unknown') as never,
          committedAt: 2_040,
        })),
        completion: 'tool-turn',
        nextProgress: { checkpointRevision: beforeCommit.value.checkpointRevision + 1, eventSequence: 0 },
        now: 2_040,
      })
      if (!committed.ok) throw new Error(committed.failure.message)
      const afterCommit = await lifecycle.readLifecycleRunState({ scope, runId: prepared.runId as never })
      if (!afterCommit.ok) throw new Error(afterCommit.failure.message)
      const body = await lifecycle.readModelContextBody({
        scope,
        runId: prepared.runId as never,
        conversationId: afterCommit.value.conversationId,
        purpose: 'model-context',
        attemptId: 'attempt_12b_context' as never,
        owner,
        checkpointRevision: afterCommit.value.checkpointRevision,
      })
      if (!body.ok) throw new Error(body.failure.message)
      const descriptor = Object.getOwnPropertyDescriptor(body.value, '__lodestarManagedContextV1')
      expect(descriptor).toMatchObject({ enumerable: false, writable: false, configurable: false })
      expect(descriptor?.value).toMatchObject({ v: 1, kind: 'source', requestRunId: prepared.runId, conversationId: afterCommit.value.conversationId })
      const source = descriptor?.value as {
        readonly pairs: readonly {
          readonly sourceRunId: string
          readonly outcome: string
          readonly dispatchId: string | null
          readonly outcomeAuditId: string | null
        }[]
      }
      expect(source.pairs).toHaveLength(1)
      expect(source.pairs[0]).toMatchObject({
        sourceRunId: prepared.runId,
        outcome: 'unknown',
        dispatchId: 'dispatch_1',
      })
      expect(source.pairs[0]?.outcomeAuditId).toEqual(expect.any(String))
      expect(Object.isFrozen(descriptor?.value)).toBe(true)
      expect(Object.isFrozen(source.pairs)).toBe(true)
      expect(Object.isFrozen(source.pairs[0])).toBe(true)
      expect(Object.keys(body.value)).not.toContain('__lodestarManagedContextV1')
      expect(body.value.entries.some((entry) => entry.kind === 'tool_result' && entry.toolCode === 'OPERATION_OUTCOME_UNKNOWN')).toBe(true)
    } finally {
      prepared.store.close()
    }
  })

  it('12b managed source covers ordinary, operation-result, bound-read classifications and rejects bad attribution rows', async () => {
    const readContext = async (path: string, info: { runId: string; conversationId: string; checkpoint: number }) => {
      let store: ReturnType<typeof openLifecycleGovernedSqliteStore>
      try {
        store = openLifecycleGovernedSqliteStore(path)
      } catch {
        return { ok: false as const, failure: { kind: 'schema-conflict', message: 'opener refused mutated rows' } }
      }
      try {
        return await store.lifecycle!.readModelContextBody({
          scope,
          runId: info.runId as never,
          conversationId: info.conversationId as never,
          purpose: 'model-context',
          attemptId: 'attempt_12b_matrix' as never,
          owner,
          checkpointRevision: info.checkpoint,
        })
      } finally {
        store.close()
      }
    }
    const sourceOf = (body: { ok: true; value: object }) => {
      const descriptor = Object.getOwnPropertyDescriptor(body.value, '__lodestarManagedContextV1')
      expect(descriptor).toMatchObject({ enumerable: false, writable: false, configurable: false })
      return descriptor?.value as {
        readonly kind: string
        readonly pairs: readonly {
          readonly sourceRunId: string
          readonly outcome: string
          readonly dispatchId: string | null
          readonly outcomeAuditId: string | null
        }[]
      }
    }
    const expectReject = async (
      basePath: string,
      name: string,
      info: { runId: string; conversationId: string; checkpoint: number },
      tables: readonly string[],
      mutate: (db: DatabaseSync) => void,
      expectedKind: 'storage-failure' | 'schema-conflict' = 'storage-failure'
    ) => {
      const path = `${basePath}.${name}.db`
      copyFileSync(basePath, path)
      rawMutate(path, tables, mutate)
      const before = readFileSync(path)
      const result = await readContext(path, info)
      expect(result.ok, name).toBe(false)
      if (!result.ok) expect(result.failure.kind, name).toBe(expectedKind)
      expect(readFileSync(path).equals(before), name).toBe(true)
    }
    const commitUnknownBatch = async (lifecycle: GovernedLifecycle, runId: string, assistantText: string, now: number) => {
      const state = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!state.ok) throw new Error(state.failure.message)
      const committed = await lifecycle.commitTurn({
        scope,
        commandId: `cmd_12b_commit_${runId}_${now}` as never,
        runId: runId as never,
        owner,
        expectedProgress: { checkpointRevision: state.value.checkpointRevision, eventSequence: state.value.eventSequence },
        expectedCheckpointRevision: state.value.checkpointRevision,
        batchId: state.value.batch!.batchId,
        assistant: {
          messageId: state.value.batch!.assistantEntryId,
          toolCallIds: state.value.calls.map((call) => call.toolCallId),
          contentDigest: createHash('sha256').update(assistantText).digest('hex') as never,
          createdAt: 2_001,
        },
        results: state.value.calls.map((call) => ({
          toolCallId: call.toolCallId,
          operationId: call.operationId,
          resultRef: call.resultRef as never,
          conclusion: (call.conclusion ?? 'unknown') as never,
          committedAt: now,
        })),
        completion: 'tool-turn',
        nextProgress: { checkpointRevision: state.value.checkpointRevision + 1, eventSequence: 0 },
        now,
      })
      if (!committed.ok) throw new Error(committed.failure.message)
    }
    const runInfo = async (path: string, runId: string) => {
      const store = openLifecycleGovernedSqliteStore(path)
      try {
        const state = await store.lifecycle!.readLifecycleRunState({ scope, runId: runId as never })
        if (!state.ok) throw new Error(state.failure.message)
        return { runId, conversationId: state.value.conversationId as string, checkpoint: state.value.checkpointRevision }
      } finally {
        store.close()
      }
    }
    // ordinary no-dispatch unknown
    const ordinaryPath = tempDbPath('12b-ordinary')
    seedLifecycle(ordinaryPath)
    let ordinaryRunId: string
    {
      const store = openLifecycleGovernedSqliteStore(ordinaryPath)
      const lifecycle = store.lifecycle!
      try {
        ordinaryRunId = await admit(store, 'cmd_12b_ordinary_admit')
        const claimed = await lifecycle.claimRun({
          scope,
          commandId: 'cmd_12b_ordinary_claim' as never,
          runId: ordinaryRunId as never,
          expectedCheckpointRevision: 1,
          owner,
          now: 2_000,
        })
        if (!claimed.ok) throw new Error(claimed.failure.message)
        const planned = await lifecycle.recordBatchPlan({
          scope,
          commandId: 'cmd_12b_ordinary_plan' as never,
          runId: ordinaryRunId as never,
          owner,
          expectedCheckpointRevision: 1,
          now: 2_001,
          batchId: 'batch_ordinary',
          assistantEntryId: 'entry_ordinary',
          assistantText: 'ordinary',
          capsetRef: 'lifecycle',
          plannedAt: 2_001,
          calls: [
            {
              toolCallId: 'call_ordinary',
              operationId: 'op_ordinary' as never,
              toolName: 'orders.read',
              toolKind: 'business.query',
              riskLevel: 'R1',
              inputRevision: 1,
              evidenceRule: { kind: 'operation-result' as const },
              argsSummary: '{"tool":"orders.read"}',
              argsDigest: 'b'.repeat(64),
              executionArgs: '{"id":"7"}',
              capabilityRef: 'cap.read',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-ordinary',
              actualAction: 'read',
              actualTarget: 'orders/7',
              wait: null,
            },
          ],
          initialWait: null,
        })
        if (!planned.ok) throw new Error(planned.failure.message)
        const ordinary = await lifecycle.recordOrdinaryResult({
          scope,
          commandId: 'cmd_12b_ordinary_unknown' as never,
          runId: ordinaryRunId as never,
          owner,
          expectedCheckpointRevision: 2,
          nextProgress: { checkpointRevision: 3, eventSequence: 0 },
          operationId: 'op_ordinary' as never,
          attemptId: 'attempt_ordinary' as never,
          batchId: 'batch_ordinary' as never,
          batchAutoAllowed: true,
          resultDigest: 'c'.repeat(64) as never,
          conclusion: 'unknown',
          resultText: '操作结果不明。',
          isError: true,
          truncated: false,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-ordinary',
          now: 2_002,
        })
        if (!ordinary.ok) throw new Error(ordinary.failure.message)
        await commitUnknownBatch(lifecycle, ordinaryRunId, 'ordinary', 2_010)
      } finally {
        store.close()
      }
    }
    const ordinaryInfo = await runInfo(ordinaryPath, ordinaryRunId)
    const ordinaryBody = await readContext(ordinaryPath, ordinaryInfo)
    if (!ordinaryBody.ok) throw new Error(ordinaryBody.failure.message)
    const ordinarySource = sourceOf(ordinaryBody)
    expect(ordinarySource.pairs).toHaveLength(1)
    expect(ordinarySource.pairs[0]).toMatchObject({ sourceRunId: ordinaryRunId, outcome: 'unknown', dispatchId: null })
    await expectReject(ordinaryPath, 'audit-code', ordinaryInfo, ['runtime_audit_log'], (db) => {
      db.prepare("UPDATE runtime_audit_log SET code = 'OPERATION_OUTCOME_UNKNOWN' WHERE reason = 'recovery_unconfirmed'").run()
    })
    await expectReject(ordinaryPath, 'audit-reason', ordinaryInfo, ['runtime_audit_log'], (db) => {
      db.prepare("UPDATE runtime_audit_log SET reason = 'wrong' WHERE reason = 'recovery_unconfirmed'").run()
    })
    await expectReject(ordinaryPath, 'audit-ok', ordinaryInfo, ['runtime_audit_log'], (db) => {
      db.prepare('UPDATE runtime_audit_log SET ok = 1 WHERE operation_id = ?').run('op_ordinary')
    })
    await expectReject(ordinaryPath, 'operation-outbound', ordinaryInfo, ['runtime_operations'], (db) => {
      db.prepare("UPDATE runtime_operations SET outcome_outbound = 0 WHERE id = 'op_ordinary'").run()
    })
    await expectReject(ordinaryPath, 'operation-retryable', ordinaryInfo, ['runtime_operations'], (db) => {
      db.prepare("UPDATE runtime_operations SET outcome_retryable = 1 WHERE id = 'op_ordinary'").run()
    })
    await expectReject(ordinaryPath, 'call-conclusion', ordinaryInfo, ['runtime_lifecycle_calls'], (db) => {
      db.prepare("UPDATE runtime_lifecycle_calls SET conclusion = 'succeeded' WHERE operation_id = 'op_ordinary'").run()
    })
    // operation-result max_attempts=0 unknown and late unattributed outcomes
    const operationResultBase = await prepareApprovedWrite('12b-opresult', false, 'operation-result')
    const operationResultPath = operationResultBase.path
    const operationResultRunId = operationResultBase.runId
    {
      const lifecycle = operationResultBase.store.lifecycle!
      try {
        const consume = consumeInput(operationResultBase, 'dispatch_1', 'cmd_12b_opresult_consume', 2_010)
        const consumed = await lifecycle.consumeWriteDispatch({ ...consume, verifyPlan: undefined } as never)
        if (!consumed.ok) throw new Error(consumed.failure.message)
        const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: operationResultRunId as never })
        if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
        const unknown = await lifecycle.recordWriteOutcome({
          scope,
          commandId: 'cmd_12b_opresult_unknown' as never,
          dispatchId: 'dispatch_1' as never,
          outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
          expectedCheckpointRevision: afterConsume.value.checkpointRevision,
          nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
          now: 2_020,
        })
        if (!unknown.ok) throw new Error(unknown.failure.message)
        await commitUnknownBatch(lifecycle, operationResultRunId, 'confirming write', 2_030)
      } finally {
        operationResultBase.store.close()
      }
    }
    const operationResultInfo = await runInfo(operationResultPath, operationResultRunId)
    const operationResultBody = await readContext(operationResultPath, operationResultInfo)
    if (!operationResultBody.ok) throw new Error(operationResultBody.failure.message)
    expect(sourceOf(operationResultBody).pairs[0]).toMatchObject({ outcome: 'unknown', dispatchId: 'dispatch_1' })
    await expectReject(operationResultPath, 'opresult-outbound', operationResultInfo, ['runtime_operations'], (db) => {
      db.prepare('UPDATE runtime_operations SET outcome_outbound = 0 WHERE id = ?').run(operationResultBase.operationId)
    })
    await expectReject(operationResultPath, 'opresult-retryable', operationResultInfo, ['runtime_operations'], (db) => {
      db.prepare('UPDATE runtime_operations SET outcome_retryable = 1 WHERE id = ?').run(operationResultBase.operationId)
    })
    await expectReject(operationResultPath, 'opresult-audit-ok', operationResultInfo, ['runtime_audit_log'], (db) => {
      db.prepare('UPDATE runtime_audit_log SET ok = 1 WHERE operation_id = ?').run(operationResultBase.operationId)
    })
    await expectReject(operationResultPath, 'opresult-audit-reason', operationResultInfo, ['runtime_audit_log'], (db) => {
      db.prepare("UPDATE runtime_audit_log SET reason = 'wrong' WHERE operation_id = ?").run(operationResultBase.operationId)
    })
    await expectReject(
      operationResultPath,
      'opresult-approval-without-dispatch',
      operationResultInfo,
      ['runtime_lifecycle_dispatches', 'runtime_audit_log', 'runtime_events'],
      (db) => {
        db.prepare("DELETE FROM runtime_lifecycle_dispatches WHERE dispatch_id = 'dispatch_1'").run()
        db.prepare("DELETE FROM runtime_audit_log WHERE operation_id = ? AND reason = 'dispatch'").run(operationResultBase.operationId)
        db.prepare("DELETE FROM runtime_events WHERE run_id = ? AND type = 'operation.updated' AND payload LIKE '%dispatching%'").run(operationResultRunId)
      }
    )
    for (const late of ['succeeded', 'failed'] as const) {
      const lateBase = await prepareApprovedWrite(`12b-opresult-${late}`, false, 'operation-result')
      const lateRunId = lateBase.runId
      {
        const lifecycle = lateBase.store.lifecycle!
        try {
          const consume = consumeInput(lateBase, 'dispatch_1', `cmd_12b_opresult_${late}_consume`, 2_010)
          const consumed = await lifecycle.consumeWriteDispatch({ ...consume, verifyPlan: undefined } as never)
          if (!consumed.ok) throw new Error(consumed.failure.message)
          const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: lateRunId as never })
          if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
          const unknown = await lifecycle.recordWriteOutcome({
            scope,
            commandId: `cmd_12b_opresult_${late}_unknown` as never,
            dispatchId: 'dispatch_1' as never,
            outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
            expectedCheckpointRevision: afterConsume.value.checkpointRevision,
            nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
            now: 2_020,
          })
          if (!unknown.ok) throw new Error(unknown.failure.message)
          await commitUnknownBatch(lifecycle, lateRunId, 'confirming write', 2_030)
          const afterCommit = await lifecycle.readLifecycleRunState({ scope, runId: lateRunId as never })
          if (!afterCommit.ok) throw new Error(afterCommit.failure.message)
          const settled = await lifecycle.recordWriteOutcome({
            scope,
            commandId: `cmd_12b_opresult_${late}_settle` as never,
            dispatchId: 'dispatch_1' as never,
            outcome: { status: late, conclusion: late, recordedAt: 2_040 },
            expectedCheckpointRevision: afterCommit.value.checkpointRevision,
            nextProgress: { checkpointRevision: afterCommit.value.checkpointRevision + 1, eventSequence: 0 },
            now: 2_040,
          })
          if (!settled.ok) throw new Error(settled.failure.message)
        } finally {
          lateBase.store.close()
        }
      }
      const info = await runInfo(lateBase.path, lateRunId)
      const body = await readContext(lateBase.path, info)
      if (!body.ok) throw new Error(body.failure.message)
      expect(sourceOf(body).pairs[0], late).toMatchObject({
        outcome: late === 'succeeded' ? 'unattributed-succeeded' : 'unattributed-failed',
        dispatchId: 'dispatch_1',
      })
      await expectReject(lateBase.path, `${late}-audit-ok`, info, ['runtime_audit_log'], (db) => {
        db.prepare('UPDATE runtime_audit_log SET ok = ? WHERE operation_id = ? AND reason IS ?').run(
          late === 'succeeded' ? 0 : 1,
          lateBase.operationId,
          late === 'succeeded' ? null : 'operation failed'
        )
      })
    }
    // bound-read valid branches: unrecorded unknown, recorded unknown, verified succeeded/failed, late unattributed
    const boundBase = await prepareApprovedWrite('12b-bound', false, 'bound-read')
    const boundRunId = boundBase.runId
    {
      const lifecycle = boundBase.store.lifecycle!
      try {
        const consumed = await lifecycle.consumeWriteDispatch(consumeInput(boundBase, 'dispatch_1', 'cmd_12b_bound_consume', 2_010))
        if (!consumed.ok) throw new Error(consumed.failure.message)
        const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: boundRunId as never })
        if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
        const unknown = await lifecycle.recordWriteOutcome({
          scope,
          commandId: 'cmd_12b_bound_unknown' as never,
          dispatchId: 'dispatch_1' as never,
          outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
          expectedCheckpointRevision: afterConsume.value.checkpointRevision,
          nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
          now: 2_020,
        })
        if (!unknown.ok) throw new Error(unknown.failure.message)
        await commitUnknownBatch(lifecycle, boundRunId, 'confirming write', 2_030)
      } finally {
        boundBase.store.close()
      }
    }
    const boundInfo = await runInfo(boundBase.path, boundRunId)
    const boundBody = await readContext(boundBase.path, boundInfo)
    if (!boundBody.ok) throw new Error(boundBody.failure.message)
    expect(sourceOf(boundBody).pairs[0]).toMatchObject({ outcome: 'unknown', dispatchId: 'dispatch_1' })
    await expectReject(boundBase.path, 'bound-outbound', boundInfo, ['runtime_operations'], (db) => {
      db.prepare('UPDATE runtime_operations SET outcome_outbound = 0 WHERE id = ?').run(boundBase.operationId)
    })
    await expectReject(boundBase.path, 'bound-retryable', boundInfo, ['runtime_operations'], (db) => {
      db.prepare('UPDATE runtime_operations SET outcome_retryable = 1 WHERE id = ?').run(boundBase.operationId)
    })
    await expectReject(boundBase.path, 'bound-audit-code', boundInfo, ['runtime_audit_log'], (db) => {
      db.prepare("UPDATE runtime_audit_log SET code = NULL WHERE operation_id = ? AND reason = 'recovery_unconfirmed'").run(boundBase.operationId)
    })
    await expectReject(boundBase.path, 'bound-dispatch-event-time', boundInfo, ['runtime_events'], (db) => {
      db.prepare("UPDATE runtime_events SET at = '2020-01-01T00:00:00.000Z' WHERE type = 'operation.updated' AND payload LIKE '%dispatching%'").run()
    })
    await expectReject(boundBase.path, 'bound-dispatch-event-duplicate', boundInfo, ['runtime_events'], (db) => {
      const row = db
        .prepare("SELECT run_id, seq, type, at, payload FROM runtime_events WHERE type = 'operation.updated' AND payload LIKE '%dispatching%' LIMIT 1")
        .get() as {
        run_id: string
        seq: number
        type: string
        at: string
        payload: string
      }
      db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
        row.run_id,
        row.seq + 10,
        row.type,
        row.at,
        row.payload
      )
    })
    await expectReject(boundBase.path, 'bound-dispatch-event-missing', boundInfo, ['runtime_events'], (db) => {
      db.prepare("DELETE FROM runtime_events WHERE type = 'operation.updated' AND payload LIKE '%dispatching%'").run()
    })
    await expectReject(boundBase.path, 'bound-dispatch-event-wrong-op', boundInfo, ['runtime_events'], (db) => {
      db.prepare(
        "UPDATE runtime_events SET payload = json_set(payload, '$.operation.id', 'op_other') WHERE type = 'operation.updated' AND payload LIKE '%dispatching%'"
      ).run()
    })
    await expectReject(boundBase.path, 'bound-dispatch-audit-missing', boundInfo, ['runtime_audit_log'], (db) => {
      db.prepare("DELETE FROM runtime_audit_log WHERE operation_id = ? AND reason = 'dispatch'").run(boundBase.operationId)
    })
    await expectReject(boundBase.path, 'bound-dispatch-audit-flags', boundInfo, ['runtime_audit_log'], (db) => {
      db.prepare("UPDATE runtime_audit_log SET outbound = 0, ok = 0 WHERE operation_id = ? AND reason = 'dispatch'").run(boundBase.operationId)
    })
    await expectReject(boundBase.path, 'bound-hidden-column', boundInfo, ['runtime_session_entries'], (db) => {
      db.prepare("UPDATE runtime_session_entries SET tool_chart = '{}' WHERE kind = 'tool_result' AND tool_code = 'OPERATION_OUTCOME_UNKNOWN'").run()
    })
    // recorded unknown and determinate/unattributed branches using real verification/write outcome writers
    for (const branch of ['recorded-unknown', 'verified-succeeded', 'verified-failed', 'late-succeeded', 'late-failed'] as const) {
      const item = await prepareApprovedWrite(`12b-bound-${branch}`, false, 'bound-read')
      const runId = item.runId
      {
        const lifecycle = item.store.lifecycle!
        try {
          const consumed = await lifecycle.consumeWriteDispatch(consumeInput(item, 'dispatch_1', `cmd_12b_${branch}_consume`, 2_010))
          if (!consumed.ok) throw new Error(consumed.failure.message)
          const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
          if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
          const unknown = await lifecycle.recordWriteOutcome({
            scope,
            commandId: `cmd_12b_${branch}_unknown` as never,
            dispatchId: 'dispatch_1' as never,
            outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
            expectedCheckpointRevision: afterConsume.value.checkpointRevision,
            nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
            now: 2_020,
          })
          if (!unknown.ok) throw new Error(unknown.failure.message)
          await commitUnknownBatch(lifecycle, runId, 'confirming write', 2_030)
          if (branch === 'recorded-unknown' || branch === 'verified-succeeded' || branch === 'verified-failed') {
            const claim = await lifecycle.claimVerificationAttempt({
              scope,
              commandId: `cmd_12b_${branch}_claim` as never,
              operationId: item.operationId as never,
              dispatchId: 'dispatch_1' as never,
              capabilityRevision: '1' as never,
              verificationRevision: 'binding-write',
              expectedAttempts: 0,
              maxAttempts: 2,
              permissionRef: 'perm_verify_12b' as never,
              boundReadTarget: 'orders/7',
              deadline: 50_000,
              permissionValidUntil: 60_000,
              now: 2_040,
            })
            if (!claim.ok) throw new Error(claim.failure.message)
            const conclusion = branch === 'recorded-unknown' ? 'unknown' : branch === 'verified-succeeded' ? 'succeeded' : 'failed'
            const beforeRecord = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
            if (!beforeRecord.ok) throw new Error(beforeRecord.failure.message)
            const recorded = await lifecycle.recordVerificationEvidence({
              scope,
              commandId: `cmd_12b_${branch}_record` as never,
              attemptId: claim.value.attempt.attemptId,
              operationId: item.operationId as never,
              dispatchId: 'dispatch_1' as never,
              verificationRevision: 'binding-write',
              evidenceDigest: 'e'.repeat(64) as never,
              conclusion,
              matchedOperation: branch !== 'recorded-unknown',
              nextProgress: {
                checkpointRevision: conclusion === 'unknown' ? beforeRecord.value.checkpointRevision : beforeRecord.value.checkpointRevision + 1,
                eventSequence: 0,
              },
              now: 2_050,
            })
            if (!recorded.ok) throw new Error(recorded.failure.message)
          } else {
            const afterCommit = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
            if (!afterCommit.ok) throw new Error(afterCommit.failure.message)
            const late = branch === 'late-succeeded' ? 'succeeded' : 'failed'
            const settled = await lifecycle.recordWriteOutcome({
              scope,
              commandId: `cmd_12b_${branch}_settle` as never,
              dispatchId: 'dispatch_1' as never,
              outcome: { status: late, conclusion: late, recordedAt: 2_050 },
              expectedCheckpointRevision: afterCommit.value.checkpointRevision,
              nextProgress: { checkpointRevision: afterCommit.value.checkpointRevision + 1, eventSequence: 0 },
              now: 2_050,
            })
            if (!settled.ok) throw new Error(settled.failure.message)
          }
        } finally {
          item.store.close()
        }
      }
      const info = await runInfo(item.path, runId)
      const body = await readContext(item.path, info)
      if (!body.ok) throw new Error(body.failure.message)
      const expectedOutcome =
        branch === 'recorded-unknown'
          ? 'unknown'
          : branch === 'verified-succeeded'
            ? 'verified-succeeded'
            : branch === 'verified-failed'
              ? 'verified-failed'
              : branch === 'late-succeeded'
                ? 'unattributed-succeeded'
                : 'unattributed-failed'
      expect(sourceOf(body).pairs[0], branch).toMatchObject({ outcome: expectedOutcome, dispatchId: 'dispatch_1' })
      if (branch === 'recorded-unknown' || branch === 'verified-succeeded' || branch === 'verified-failed') {
        await expectReject(item.path, `${branch}-attempt-sequence`, info, ['runtime_lifecycle_verifications'], (db) => {
          db.prepare("UPDATE runtime_lifecycle_verifications SET attempt_number = 2 WHERE dispatch_id = 'dispatch_1'").run()
        })
        await expectReject(
          item.path,
          `${branch}-claimed-window`,
          info,
          ['runtime_lifecycle_dispatches'],
          (db) => {
            db.prepare('UPDATE runtime_lifecycle_dispatches SET verification_deadline = 2010 WHERE dispatch_id = ?').run('dispatch_1')
          },
          'schema-conflict'
        )
        await expectReject(
          item.path,
          `${branch}-recorded-window`,
          info,
          ['runtime_lifecycle_verifications'],
          (db) => {
            db.prepare('UPDATE runtime_lifecycle_verifications SET recorded_at = 60000 WHERE dispatch_id = ?').run('dispatch_1')
          },
          'schema-conflict'
        )
      }
    }
  }, 120_000)
})

describe('A04-4 authorization finalization persistence', () => {
  it('finalizes a queued no-round revocation with one deterministic receipt and reopens cleanly', async () => {
    const path = tempDbPath('a044-none')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    const runId = await admit(store, 'cmd_a044_none')
    const before = await store.lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!before.ok) throw new Error(before.failure.message)
    expect(before.value.admissionSequence).toBeDefined()
    expect(before.value.queueHeadRunId).toBe(runId)
    const finalized = await store.lifecycle.finalizeAuthorization!({
      scope,
      runId: runId as never,
      now: 2_000,
      expectedProgress: { checkpointRevision: before.value.checkpointRevision, eventSequence: before.value.eventSequence },
      ownerEpoch: before.value.ownerEpoch ?? 0,
      round: null,
      trigger: 'revoked',
      proofRef: 'proof_a044_none',
      proofValidUntil: 10_000,
      noRound: {
        disposition: 'queued',
        admissionSequence: before.value.admissionSequence!,
        queueHeadRunId: before.value.queueHeadRunId ?? null,
        ownerEpoch: 0,
        openWaitCount: 0,
      },
    })
    if (!finalized.ok) throw new Error(finalized.failure.message)
    expect(finalized.value.kind).toBe('finalized')
    if (finalized.value.kind !== 'finalized') return
    expect(finalized.value.failureCode).toBe('AUTHORIZATION_REVOKED')
    expect(finalized.value.progress).toEqual({ checkpointRevision: before.value.checkpointRevision + 1, eventSequence: before.value.eventSequence + 1 })
    store.close()
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT status, failure_code, failure_retryable, answer FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
        status: 'failed',
        failure_code: 'AUTHORIZATION_REVOKED',
        failure_retryable: 0,
        answer: null,
      })
      expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
      expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 1 })
      const audits = db
        .prepare('SELECT kind, source, actor_ref, reason, round_id, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ?')
        .all(runId) as Array<Record<string, unknown>>
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({
        kind: 'run.finalized',
        source: 'system',
        actor_ref: 'control',
        reason: 'revoked',
        round_id: null,
        round_revision: null,
      })
      const receipt = db.prepare("SELECT command_id, result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId) as {
        command_id: string
        result_json: string
      }
      expect(receipt.command_id.startsWith('a04-4:authorization-finalize:v1:')).toBe(true)
      const result = JSON.parse(receipt.result_json) as Record<string, unknown>
      expect(Object.keys(result).sort()).toEqual(['answerEntryId', 'authorization', 'checkpointRevision', 'eventSeq', 'outcome', 'revocationAuditId'])
      expect(result.outcome).toBe('failed')
      expect(result.answerEntryId).toBeNull()
      const auth = result.authorization as Record<string, unknown>
      expect(auth).toMatchObject({ v: 1, trigger: 'revoked', ownerEpoch: 0, round: null, failure: { code: 'AUTHORIZATION_REVOKED', retryable: false } })
      expect('causeAuditId' in auth).toBe(false)
      expect(result.revocationAuditId).toEqual(expect.any(String))
      const auditId = (db.prepare('SELECT audit_id FROM runtime_lifecycle_run_audit WHERE run_id = ?').get(runId) as { audit_id: string }).audit_id
      expect(result.revocationAuditId).toBe(auditId)
    } finally {
      db.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(path)
    reopened.close()
  })

  it('revokes a matched open round atomically with run-ended round, cause audit and failed terminal', async () => {
    const path = tempDbPath('a044-round')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    const runId = await admit(store, 'cmd_a044_round')
    const initial = await store.lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!initial.ok) throw new Error(initial.failure.message)
    const blocked = await store.lifecycle.recordAuthorizationBlock({
      scope,
      commandId: 'cmd_a044_round_block' as never,
      runId: runId as never,
      expectedRound: null,
      expectedProgress: { checkpointRevision: initial.value.checkpointRevision, pendingStep: 'model.request' },
      blockedAt: 1_100,
      deadline: 90_000,
      reason: 'authority-unavailable',
      audit: {
        action: 'authorization.block',
        actorId: scope.subjectId,
        at: 1_100,
        source: 'system',
        reason: 'authority-unavailable',
        kind: 'authorization.blocked',
      },
    })
    if (!blocked.ok) throw new Error(blocked.failure.message)
    expect(blocked.value.blockId).toMatch(/^blk_[0-9a-f]{32}$/)
    const state = await store.lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!state.ok) throw new Error(state.failure.message)
    expect(state.value.openRound?.blockId).toBe(blocked.value.blockId)
    const finalized = await store.lifecycle.finalizeAuthorization!({
      scope,
      runId: runId as never,
      now: 2_000,
      expectedProgress: { checkpointRevision: state.value.checkpointRevision, eventSequence: state.value.eventSequence },
      ownerEpoch: state.value.ownerEpoch ?? 0,
      pendingStep: 'model.request',
      round: { roundId: blocked.value.id, revision: 1, deadline: 90_000 },
      trigger: 'revoked',
      proofRef: 'proof_a044_round',
      proofValidUntil: 10_000,
    })
    if (!finalized.ok) throw new Error(finalized.failure.message)
    expect(finalized.value.kind).toBe('finalized')
    if (finalized.value.kind !== 'finalized') return
    expect(finalized.value.failureCode).toBe('AUTHORIZATION_REVOKED')
    store.close()
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT status, failure_code, failure_message, failure_retryable FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
        status: 'failed',
        failure_code: 'AUTHORIZATION_REVOKED',
        failure_message: '执行授权已撤销。',
        failure_retryable: 0,
      })
      expect(db.prepare('SELECT status, close_reason, context_ref FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({
        status: 'closed',
        close_reason: 'run-ended',
        context_ref: null,
      })
      expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
      const audits = db
        .prepare('SELECT audit_id, kind, source, actor_ref, reason, round_id FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY recorded_at, rowid')
        .all(runId) as Array<Record<string, unknown>>
      expect(audits.map((audit) => [audit.kind, audit.source, audit.actor_ref, audit.reason])).toEqual([
        ['authorization.blocked', 'system', 'control', 'authority-unavailable'],
        ['authorization.revoked', 'system', 'control', 'revoked'],
        ['run.finalized', 'system', 'control', 'failed'],
      ])
      const revokedAuditId = audits[1]!.audit_id as string
      const receipt = db.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId) as {
        result_json: string
      }
      const result = JSON.parse(receipt.result_json) as { authorization: Record<string, unknown> } & Record<string, unknown>
      expect('revocationAuditId' in result).toBe(false)
      expect(result.authorization.causeAuditId).toBe(revokedAuditId)
      expect(result.authorization.round).toEqual({ roundId: blocked.value.id, roundRevision: 1, deadline: 90_000 })
      const finished = db.prepare("SELECT payload FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId) as { payload: string }
      expect(JSON.parse(finished.payload)).toMatchObject({
        status: 'failed',
        failure: { code: 'AUTHORIZATION_REVOKED', message: '执行授权已撤销。', retryable: false },
      })
      expect(JSON.parse(finished.payload).status).toBe('failed')
      const terminal = db.prepare('SELECT outcome FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { outcome: string }
      expect(terminal.outcome).toBe('failed')
    } finally {
      db.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(path)
    reopened.close()
  })
})

describe('A04-4 D4-1 no-round transaction validation', () => {
  it('requires noRound and a valid revocation proof with zero persistence side effects', async () => {
    const path = tempDbPath('a044-required')
    seedLifecycle(path)
    const store = openLifecycleGovernedSqliteStore(path)
    const runId = await admit(store, 'cmd_a044_required')
    const stateResult = await store.lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!stateResult.ok) throw new Error(stateResult.failure.message)
    const state = stateResult.value
    const noRound = {
      disposition: 'queued' as const,
      admissionSequence: state.admissionSequence!,
      queueHeadRunId: state.queueHeadRunId ?? null,
      ownerEpoch: 0,
      openWaitCount: 0,
    }
    const base = {
      scope,
      runId: runId as never,
      now: 2_000,
      expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
      ownerEpoch: 0,
      round: null,
      trigger: 'revoked' as const,
    }
    const before = fullDbDump(path)
    const missingNoRound = await store.lifecycle.finalizeAuthorization!({
      ...base,
      proofRef: 'proof_required',
      proofValidUntil: 10_000,
    })
    expect(missingNoRound.ok).toBe(false)
    expect(fullDbDump(path)).toBe(before)
    const missingProof = await store.lifecycle.finalizeAuthorization!({ ...base, noRound })
    expect(missingProof.ok).toBe(false)
    expect(fullDbDump(path)).toBe(before)
    const missingValidUntil = await store.lifecycle.finalizeAuthorization!({ ...base, noRound, proofRef: 'proof_required' })
    expect(missingValidUntil.ok).toBe(false)
    expect(fullDbDump(path)).toBe(before)
    const expiredProof = await store.lifecycle.finalizeAuthorization!({
      ...base,
      noRound,
      proofRef: 'proof_required',
      proofValidUntil: 2_000,
    })
    expect(expiredProof.ok).toBe(true)
    if (expiredProof.ok) expect(expiredProof.value.kind).toBe('stale')
    expect(fullDbDump(path)).toBe(before)
    const wrongQueue = await store.lifecycle.finalizeAuthorization!({
      ...base,
      noRound: { ...noRound, queueHeadRunId: 'run_other' },
      proofRef: 'proof_required',
      proofValidUntil: 10_000,
    })
    expect(wrongQueue.ok).toBe(true)
    if (wrongQueue.ok) expect(wrongQueue.value.kind).toBe('stale')
    expect(fullDbDump(path)).toBe(before)
    const claimed = await store.lifecycle.claimRun({
      scope,
      commandId: 'cmd_a044_required_claim' as never,
      runId: runId as never,
      expectedCheckpointRevision: state.checkpointRevision,
      owner: { instanceId: 'active_owner', epoch: 1 },
      now: 2_500,
    })
    if (!claimed.ok) throw new Error(claimed.failure.message)
    const afterClaim = fullDbDump(path)
    const activeOwner = await store.lifecycle.finalizeAuthorization!({
      ...base,
      noRound,
      proofRef: 'proof_required',
      proofValidUntil: 10_000,
    })
    expect(activeOwner.ok).toBe(true)
    if (activeOwner.ok) expect(activeOwner.value.kind).toBe('owner-active')
    expect(fullDbDump(path)).toBe(afterClaim)
    store.close()
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
        owner_instance: 'active_owner',
        owner_epoch: 1,
      })
      expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
    } finally {
      db.close()
    }
  })

  type ReturnedBranch = 'model.request' | 'wait.resolve' | 'operation.execute' | 'operation.reconcile' | 'turn.commit'

  async function prepareReturnedBranch(prefix: string, branch: ReturnedBranch) {
    const path = tempDbPath(prefix)
    seedLifecycle(path)
    let store = openLifecycleGovernedSqliteStore(path)
    const runId = await admit(store, `cmd_admit_${prefix}`)
    const lifecycle = store.lifecycle!
    const claimed = await lifecycle.claimRun({
      scope,
      commandId: `cmd_claim_${prefix}` as never,
      runId: runId as never,
      expectedCheckpointRevision: 1,
      owner,
      now: 2_000,
    })
    if (!claimed.ok) throw new Error(claimed.failure.message)
    let checkpoint = claimed.value.progress.checkpointRevision
    if (branch !== 'model.request') {
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: `cmd_plan_${prefix}` as never,
        runId: runId as never,
        owner,
        expectedCheckpointRevision: checkpoint,
        now: 2_001,
        batchId: `batch_${prefix}`,
        assistantEntryId: `entry_${prefix}`,
        assistantText: 'returned branch',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: `call_${prefix}`,
            operationId: `op_${prefix}` as never,
            toolName: branch === 'wait.resolve' ? 'orders.read' : 'orders.write',
            toolKind: branch === 'wait.resolve' ? 'business.query' : 'business.command',
            riskLevel: branch === 'wait.resolve' ? 'R1' : 'R2',
            inputRevision: 1,
            evidenceRule: { kind: 'operation-result' },
            argsSummary: '{}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"1"}',
            capabilityRef: 'cap.read',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-1',
            actualAction: 'read',
            actualTarget: 'orders/1',
            wait:
              branch === 'wait.resolve'
                ? {
                    waitId: `wait_${prefix}` as never,
                    operationId: `op_${prefix}` as never,
                    kind: 'input' as const,
                    inputRevision: 1,
                    deadline: 90_000,
                    form: { missing: ['name'], fields: [] },
                  }
                : null,
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      checkpoint = planned.value.progress.checkpointRevision
      if (branch === 'turn.commit') {
        const recorded = await lifecycle.recordOrdinaryResult({
          scope,
          commandId: `cmd_result_${prefix}` as never,
          runId: runId as never,
          owner,
          expectedCheckpointRevision: checkpoint,
          nextProgress: { checkpointRevision: checkpoint + 1, eventSequence: 0 },
          operationId: `op_${prefix}` as never,
          attemptId: `attempt_${prefix}`,
          batchId: `batch_${prefix}` as never,
          batchAutoAllowed: true,
          resultDigest: 'c'.repeat(64),
          conclusion: 'succeeded',
          resultText: 'ok',
          isError: false,
          truncated: false,
          inputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-1',
          now: 2_500,
        })
        if (!recorded.ok) throw new Error(recorded.failure.message)
        checkpoint += 1
      }
    }
    const released = await lifecycle.releaseRun({
      scope,
      commandId: `cmd_release_${prefix}` as never,
      runId: runId as never,
      expectedCheckpointRevision: checkpoint,
      owner,
      now: 3_000,
    })
    if (!released.ok) throw new Error(released.failure.message)
    store.close()
    if (branch === 'operation.reconcile') {
      const db = new DatabaseSync(path)
      try {
        db.prepare("UPDATE runtime_operations SET status = 'dispatching' WHERE id = ?").run(`op_${prefix}`)
      } finally {
        db.close()
      }
    }
    store = openLifecycleGovernedSqliteStore(path)
    const stateResult = await store.lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!stateResult.ok) throw new Error(stateResult.failure.message)
    const state = stateResult.value
    expect(state.admissionSequence).toBeDefined()
    expect(state.queueHeadRunId).toBe(runId)
    expect(state.ownerEpoch).toBe(1)
    expect(state.startedAt).toEqual(expect.any(String))
    const noRound = {
      disposition: 'returned' as const,
      admissionSequence: state.admissionSequence!,
      queueHeadRunId: state.queueHeadRunId ?? null,
      ownerEpoch: state.ownerEpoch!,
      startedAt: state.startedAt!,
      openWaitCount: state.openWaits.length,
      pendingStep: branch,
    }
    return { path, store, runId, state, noRound }
  }

  it('derives returned pendingStep from batch/call/operation/wait facts for all five branches and rejects tampering', async () => {
    for (const branch of ['model.request', 'wait.resolve', 'operation.execute', 'operation.reconcile', 'turn.commit'] as const) {
      const prepared = await prepareReturnedBranch(`d41-${branch.replace('.', '-')}`, branch)
      const { path, store, runId, state, noRound } = prepared
      const base = {
        scope,
        runId: runId as never,
        now: 4_000,
        expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
        ownerEpoch: state.ownerEpoch!,
        pendingStep: branch,
        round: null,
        trigger: 'revoked' as const,
        proofRef: `proof_${branch}`,
        proofValidUntil: 10_000,
      }
      const before = fullDbDump(path)
      const tamperedStart = await store.lifecycle.finalizeAuthorization!({
        ...base,
        noRound: { ...noRound, startedAt: '1970-01-01T00:00:00.000Z' },
      })
      expect(tamperedStart.ok).toBe(true)
      if (tamperedStart.ok) expect(tamperedStart.value.kind).toBe('stale')
      expect(fullDbDump(path)).toBe(before)
      const wrongStep = branch === 'model.request' ? 'turn.commit' : 'model.request'
      const tampered = await store.lifecycle.finalizeAuthorization!({
        ...base,
        pendingStep: wrongStep,
        noRound: { ...noRound, pendingStep: wrongStep },
      })
      expect(tampered.ok).toBe(true)
      if (tampered.ok) expect(tampered.value.kind).toBe('stale')
      expect(fullDbDump(path)).toBe(before)
      if (branch !== 'model.request') {
        expect(state.startedAt).toBeDefined()
        expect(noRound.pendingStep).toBe(branch)
      }
      const finalized = await store.lifecycle.finalizeAuthorization!({ ...base, noRound })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      expect(finalized.value.kind).toBe('finalized')
      if (finalized.value.kind !== 'finalized') {
        store.close()
        continue
      }
      expect(finalized.value.failureCode).toBe(branch === 'operation.reconcile' ? 'OPERATION_OUTCOME_UNKNOWN' : 'AUTHORIZATION_REVOKED')
      expect(finalized.value.failureCode).not.toBe('AUTHORIZATION_TIMEOUT')
      store.close()
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
          owner_instance: null,
          owner_epoch: 1,
        })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 1 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        const audits = db.prepare('SELECT audit_id, kind, reason FROM runtime_lifecycle_run_audit WHERE run_id = ?').all(runId) as Array<
          Record<string, unknown>
        >
        const revokedAudit = audits.filter((audit) => audit.kind === 'run.finalized')
        expect(revokedAudit).toHaveLength(1)
        expect(revokedAudit[0]).toMatchObject({ kind: 'run.finalized', reason: 'revoked' })
        const receipt = db.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId) as {
          result_json: string
        }
        expect((JSON.parse(receipt.result_json) as { revocationAuditId?: string }).revocationAuditId).toBe(revokedAudit[0]!.audit_id)
      } finally {
        db.close()
      }
      const reopened = openLifecycleGovernedSqliteStore(path)
      reopened.close()
    }
  })

  it('invalidates an old no-round proof when cancel or a new round wins first with zero old writes', async () => {
    const cancelPath = tempDbPath('d41-cancel-race')
    seedLifecycle(cancelPath)
    const cancelStore = openLifecycleGovernedSqliteStore(cancelPath)
    const cancelRun = await admit(cancelStore, 'cmd_d41_cancel_race')
    const queuedResult = await cancelStore.lifecycle.readLifecycleRunState({ scope, runId: cancelRun as never })
    if (!queuedResult.ok) throw new Error(queuedResult.failure.message)
    const queued = queuedResult.value
    const oldNoRound = {
      disposition: 'queued' as const,
      admissionSequence: queued.admissionSequence!,
      queueHeadRunId: queued.queueHeadRunId ?? null,
      ownerEpoch: 0,
      openWaitCount: 0,
    }
    const cancelled = await cancelStore.lifecycle.recordCancellation({
      scope,
      commandId: 'cmd_d41_cancel_race_cancel' as never,
      runId: cancelRun as never,
      expectedCheckpointRevision: queued.checkpointRevision,
      reason: 'cancel-race',
      now: 2_000,
      audit: {
        action: 'run.cancel',
        actorId: scope.subjectId,
        at: 2_000,
        source: 'subject',
        reason: 'cancel-race',
        kind: 'run.cancelled',
      },
    })
    expect(cancelled.ok).toBe(true)
    const afterCancel = fullDbDump(cancelPath)
    const staleOnCancel = await cancelStore.lifecycle.finalizeAuthorization!({
      scope,
      runId: cancelRun as never,
      now: 2_500,
      expectedProgress: { checkpointRevision: queued.checkpointRevision, eventSequence: queued.eventSequence },
      ownerEpoch: 0,
      round: null,
      trigger: 'revoked',
      proofRef: 'proof_old_before_cancel',
      proofValidUntil: 10_000,
      noRound: oldNoRound,
    })
    expect(staleOnCancel.ok).toBe(true)
    if (staleOnCancel.ok) expect(staleOnCancel.value.kind).toBe('cancelled-pending')
    expect(fullDbDump(cancelPath)).toBe(afterCancel)
    cancelStore.close()

    const roundPath = tempDbPath('d41-round-race')
    seedLifecycle(roundPath)
    const roundStore = openLifecycleGovernedSqliteStore(roundPath)
    const roundRun = await admit(roundStore, 'cmd_d41_round_race')
    const initialResult = await roundStore.lifecycle.readLifecycleRunState({ scope, runId: roundRun as never })
    if (!initialResult.ok) throw new Error(initialResult.failure.message)
    const initial = initialResult.value
    const blocked = await roundStore.lifecycle.recordAuthorizationBlock({
      scope,
      commandId: 'cmd_d41_round_race_block' as never,
      runId: roundRun as never,
      expectedRound: null,
      expectedProgress: { checkpointRevision: initial.checkpointRevision, pendingStep: 'model.request' },
      blockedAt: 1_100,
      deadline: 90_000,
      reason: 'authority-unavailable',
      audit: {
        action: 'authorization.block',
        actorId: scope.subjectId,
        at: 1_100,
        source: 'system',
        reason: 'authority-unavailable',
        kind: 'authorization.blocked',
      },
    })
    if (!blocked.ok) throw new Error(blocked.failure.message)
    const blockedStateResult = await roundStore.lifecycle.readLifecycleRunState({ scope, runId: roundRun as never })
    if (!blockedStateResult.ok) throw new Error(blockedStateResult.failure.message)
    const blockedState = blockedStateResult.value
    const beforeOldRoundProof = fullDbDump(roundPath)
    const staleOnRound = await roundStore.lifecycle.finalizeAuthorization!({
      scope,
      runId: roundRun as never,
      now: 2_000,
      expectedProgress: { checkpointRevision: blockedState.checkpointRevision, eventSequence: blockedState.eventSequence },
      ownerEpoch: 0,
      round: null,
      trigger: 'revoked',
      proofRef: 'proof_old_before_round',
      proofValidUntil: 10_000,
      noRound: {
        disposition: 'queued',
        admissionSequence: blockedState.admissionSequence!,
        queueHeadRunId: blockedState.queueHeadRunId ?? null,
        ownerEpoch: 0,
        openWaitCount: 0,
      },
    })
    expect(staleOnRound.ok).toBe(true)
    if (staleOnRound.ok) expect(staleOnRound.value).toMatchObject({ kind: 'stale', reason: 'open-round' })
    expect(fullDbDump(roundPath)).toBe(beforeOldRoundProof)
    const roundWinner = await roundStore.lifecycle.finalizeAuthorization!({
      scope,
      runId: roundRun as never,
      now: 2_100,
      expectedProgress: { checkpointRevision: blockedState.checkpointRevision, eventSequence: blockedState.eventSequence },
      ownerEpoch: 0,
      pendingStep: 'model.request',
      round: { roundId: blocked.value.id, revision: 1, deadline: 90_000 },
      trigger: 'revoked',
      proofRef: 'proof_new_round',
      proofValidUntil: 10_000,
    })
    expect(roundWinner.ok).toBe(true)
    if (roundWinner.ok) expect(roundWinner.value.kind).toBe('finalized')
    const afterWinner = fullDbDump(roundPath)
    const duplicate = await roundStore.lifecycle.finalizeAuthorization!({
      scope,
      runId: roundRun as never,
      now: 2_200,
      expectedProgress: { checkpointRevision: blockedState.checkpointRevision, eventSequence: blockedState.eventSequence },
      ownerEpoch: 0,
      pendingStep: 'model.request',
      round: { roundId: blocked.value.id, revision: 1, deadline: 90_000 },
      trigger: 'revoked',
      proofRef: 'proof_new_round_again',
      proofValidUntil: 10_000,
    })
    expect(duplicate.ok).toBe(true)
    if (duplicate.ok) expect(duplicate.value.kind).toBe('already-terminal')
    expect(fullDbDump(roundPath)).toBe(afterWinner)
    roundStore.close()
    const db = new DatabaseSync(roundPath, { readOnly: true })
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(roundRun)).toEqual({ n: 1 })
      expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(roundRun)).toEqual({ n: 1 })
      const audits = db.prepare('SELECT kind, reason FROM runtime_lifecycle_run_audit WHERE run_id = ?').all(roundRun) as Array<Record<string, unknown>>
      expect(audits.filter((audit) => audit.kind === 'run.finalized')).toHaveLength(1)
      expect(audits.filter((audit) => audit.kind === 'authorization.revoked')).toHaveLength(1)
    } finally {
      db.close()
    }
    const reopened = openLifecycleGovernedSqliteStore(roundPath)
    reopened.close()
  })

  it('rejects batch/operation drift against an old returned proof with zero writes', async () => {
    const prepared = await prepareReturnedBranch('d41-drift', 'operation.execute')
    const { path, store, runId, state, noRound } = prepared
    const beforeDrift = fullDbDump(path)
    const db = new DatabaseSync(path)
    try {
      db.prepare("UPDATE runtime_operations SET status = 'dispatching' WHERE id = 'op_d41-drift'").run()
    } finally {
      db.close()
    }
    const afterDrift = fullDbDump(path)
    expect(afterDrift).not.toBe(beforeDrift)
    const stale = await store.lifecycle.finalizeAuthorization!({
      scope,
      runId: runId as never,
      now: 4_000,
      expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
      ownerEpoch: state.ownerEpoch!,
      pendingStep: 'operation.execute',
      round: null,
      trigger: 'revoked',
      proofRef: 'proof_old_position',
      proofValidUntil: 10_000,
      noRound,
    })
    expect(stale.ok).toBe(true)
    if (stale.ok) expect(stale.value.kind).toBe('stale')
    expect(fullDbDump(path)).toBe(afterDrift)
    store.close()
    const reopened = openLifecycleGovernedSqliteStore(path)
    reopened.close()
  })
})

describe('governed ordinary receipt persistence', () => {
  type OrdinaryReceiptCodec = NonNullable<NonNullable<Parameters<typeof openLifecycleGovernedSqliteStore>[1]>['ordinaryReceiptCodec']>
  type CaptureInput = Parameters<OrdinaryReceiptCodec['captureSubmission']>[0]
  type FormatInput = Parameters<OrdinaryReceiptCodec['formatMetadata']>[0]
  type OrdinaryConclusion = 'succeeded' | 'failed' | 'unknown' | 'not-executed'

  interface ProjectedOrdinarySetup {
    readonly prefix: string
    readonly runId: string
    readonly conversationId: string
    readonly operationId: string
    readonly waitId: string
    readonly batchId: string
    readonly assistantEntryId: string
    readonly toolCallId: string
  }

  function makeReceiptCodec() {
    const captureInputs: CaptureInput[] = []
    const formatInputs: FormatInput[] = []
    const codec: OrdinaryReceiptCodec = {
      captureSubmission(input) {
        captureInputs.push(input)
        return { v: 1, valuesRedacted: { ...input.values } }
      },
      formatMetadata(input) {
        formatInputs.push(input)
        const merged: Record<string, unknown> = {}
        for (const submission of input.submissions) {
          for (const [path, value] of Object.entries(submission.valuesRedacted as Record<string, unknown>)) merged[path] = value
        }
        const fields = Object.keys(merged)
          .sort()
          .map((path) => (merged[path] === '***' ? { path, masked: true as const, value: '***' as const } : { path, value: merged[path] }))
        return JSON.stringify({ via: 'lodestar_wait_form', inputVersion: input.inputVersion, fields, truncated: false })
      },
    }
    return { codec, captureInputs, formatInputs }
  }

  function readConversationId(path: string, runId: string): string {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db.prepare('SELECT conversation_id FROM runtime_governance_run_admissions WHERE run_id = ?').get(runId) as
        { conversation_id?: unknown } | undefined
      if (typeof row?.conversation_id !== 'string') throw new Error('missing conversation id')
      return row.conversation_id
    } finally {
      db.close()
    }
  }

  async function createProjectedOrdinarySetup(
    store: ReturnType<typeof openLifecycleGovernedSqliteStore>,
    path: string,
    prefix: string
  ): Promise<ProjectedOrdinarySetup> {
    const lifecycle = store.lifecycle!
    const runId = await admit(store, `cmd_admit_${prefix}`)
    const claimed = await lifecycle.claimRun({
      scope,
      commandId: `cmd_claim_${prefix}` as never,
      runId: runId as never,
      expectedCheckpointRevision: 1,
      owner,
      now: 2_000,
    })
    if (!claimed.ok) throw new Error(claimed.failure.message)
    const operationId = `op_${prefix}`
    const waitId = `wait_${prefix}`
    const batchId = `batch_${prefix}`
    const assistantEntryId = `entry_${prefix}`
    const toolCallId = `call_${prefix}`
    const planned = await lifecycle.recordBatchPlan({
      scope,
      commandId: `cmd_plan_${prefix}` as never,
      runId: runId as never,
      owner,
      expectedCheckpointRevision: 1,
      now: 2_001,
      batchId,
      assistantEntryId,
      assistantText: `assistant ${prefix}`,
      capsetRef: 'lifecycle',
      plannedAt: 2_001,
      calls: [
        {
          toolCallId,
          operationId: operationId as never,
          toolName: 'orders.read',
          toolKind: 'business.query',
          riskLevel: 'R1',
          inputRevision: 1,
          evidenceRule: { kind: 'operation-result' },
          argsSummary: '{"tool":"orders.read"}',
          argsDigest: 'b'.repeat(64),
          executionArgs: JSON.stringify({ id: `order-${prefix}` }),
          capabilityRef: 'cap.read',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-read',
          actualAction: 'read',
          actualTarget: `orders/${prefix}`,
          wait: {
            waitId: waitId as never,
            operationId: operationId as never,
            kind: 'input',
            inputRevision: 1,
            deadline: 30_000,
            form: {
              missing: ['name', 'note'],
              fields: [
                { path: 'name', required: true, schema: { type: 'string' } },
                { path: 'note', required: true, schema: { type: 'string' } },
              ],
            },
          },
        },
      ],
      initialWait: null,
    })
    if (!planned.ok) throw new Error(planned.failure.message)
    return {
      prefix,
      runId,
      conversationId: readConversationId(path, runId),
      operationId,
      waitId,
      batchId,
      assistantEntryId,
      toolCallId,
    }
  }

  function projectedSubmitPreparation(prefix: string, values: Readonly<Record<string, string>>) {
    const mergedJson = JSON.stringify({ id: `order-${prefix}`, _action: 'read', _target: `orders/${prefix}`, ...values })
    return { mergedJson, preparation: submitPreparation('b'.repeat(64), mergedJson, 2_010) }
  }

  async function submitProjectedOrdinary(
    store: ReturnType<typeof openLifecycleGovernedSqliteStore>,
    setup: ProjectedOrdinarySetup,
    values: Readonly<Record<string, string>>
  ): Promise<string> {
    const submitCommandId = `cmd_submit_${setup.prefix}`
    const { preparation } = projectedSubmitPreparation(setup.prefix, values)
    const submitted = await store.lifecycle!.resolveWait({
      scope,
      commandId: submitCommandId as never,
      runId: setup.runId as never,
      waitId: setup.waitId as never,
      expectedInputRevision: 1,
      decision: { kind: 'submit', submissionId: `sub_${setup.prefix}`, values, submittedBy: scope.subjectId },
      submitPreparation: preparation,
      now: 2_010,
    })
    if (!submitted.ok) throw new Error(submitted.failure.message)
    expect(submitted.value.operationStatus).toBe('ready')
    return submitCommandId
  }

  async function recordProjectedResult(
    store: ReturnType<typeof openLifecycleGovernedSqliteStore>,
    setup: ProjectedOrdinarySetup,
    conclusion: OrdinaryConclusion = 'succeeded'
  ): Promise<void> {
    const recorded = await store.lifecycle!.recordOrdinaryResult({
      scope,
      commandId: `cmd_result_${setup.prefix}` as never,
      runId: setup.runId as never,
      owner,
      expectedCheckpointRevision: 3,
      nextProgress: { checkpointRevision: 4, eventSequence: 0 },
      operationId: setup.operationId as never,
      attemptId: `attempt_${setup.prefix}`,
      batchId: setup.batchId as never,
      batchAutoAllowed: true,
      resultDigest: 'd'.repeat(64) as never,
      conclusion,
      resultText: `${setup.prefix} ${conclusion}`,
      isError: conclusion !== 'succeeded',
      truncated: false,
      inputRevision: 2,
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-read',
      now: 2_020,
    })
    if (!recorded.ok) throw new Error(recorded.failure.message)
  }

  async function commitProjectedTurn(
    store: ReturnType<typeof openLifecycleGovernedSqliteStore>,
    setup: ProjectedOrdinarySetup,
    conclusion: OrdinaryConclusion = 'succeeded'
  ) {
    const stateResult = await store.lifecycle!.readLifecycleRunState({ scope, runId: setup.runId as never })
    if (!stateResult.ok) throw new Error(stateResult.failure.message)
    const state = stateResult.value
    const call = state.calls.find((candidate) => candidate.operationId === setup.operationId)
    if (call === undefined) throw new Error('missing call for receipt commit')
    const nextProgress = { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence }
    return store.lifecycle!.commitTurn({
      scope,
      commandId: `cmd_commit_${setup.prefix}` as never,
      runId: setup.runId as never,
      owner,
      expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
      expectedCheckpointRevision: state.checkpointRevision,
      batchId: setup.batchId as never,
      assistant: {
        messageId: setup.assistantEntryId,
        toolCallIds: [setup.toolCallId],
        contentDigest: createHash('sha256').update(`assistant ${setup.prefix}`).digest('hex') as never,
        createdAt: 2_020,
      },
      results: [
        {
          toolCallId: setup.toolCallId,
          operationId: setup.operationId as never,
          resultRef: call.resultRef as never,
          conclusion,
          committedAt: 2_020,
        },
      ],
      completion: 'tool-turn' as const,
      nextProgress,
      now: 2_020,
    })
  }

  function toolResultRows(path: string, runId: string): Array<Record<string, unknown>> {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db
        .prepare("SELECT tool_status, tool_text, tool_code, tool_user_supplied_inputs FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'")
        .all(runId) as Array<Record<string, unknown>>
    } finally {
      db.close()
    }
  }

  it('commits ordinary receipt metadata and preserves historical reopen, context projection and replay', async () => {
    const path = tempDbPath('ordinary-receipt')
    seedLifecycle(path)
    const fake = makeReceiptCodec()
    let store: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined = openLifecycleGovernedSqliteStore(path, {
      ordinaryReceiptCodec: fake.codec,
    })
    try {
      const setup = await createProjectedOrdinarySetup(store, path, 'one')
      const values = { name: 'Alpha', note: 'first' }
      const submitCommandId = await submitProjectedOrdinary(store, setup, values)
      const db = new DatabaseSync(path, { readOnly: true })
      let rawReceipt: Record<string, unknown>
      try {
        const row = db.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'").get(setup.runId) as {
          result_json: string
        }
        rawReceipt = JSON.parse(row.result_json) as Record<string, unknown>
      } finally {
        db.close()
      }
      expect(rawReceipt.receiptInput).toEqual({ v: 1, valuesRedacted: values })
      expect(fake.captureInputs).toHaveLength(1)
      expect(fake.captureInputs[0]).toMatchObject({
        operationId: setup.operationId,
        waitId: setup.waitId,
        inputRevision: 2,
        values,
      })

      await recordProjectedResult(store, setup, 'succeeded')
      const committed = await commitProjectedTurn(store, setup, 'succeeded')
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(fake.formatInputs).toHaveLength(1)
      expect(fake.formatInputs[0]).toMatchObject({
        operationId: setup.operationId,
        inputVersion: 2,
        secretFieldPaths: [],
        submissions: [{ inputVersion: 2, valuesRedacted: values }],
      })
      const rows = toolResultRows(path, setup.runId)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.tool_status).toBe('succeeded')
      expect(rows[0]?.tool_text).toBe('one succeeded')
      expect(rows[0]?.tool_text).not.toContain('Alpha')
      const metadata = rows[0]?.tool_user_supplied_inputs
      expect(typeof metadata).toBe('string')
      expect(JSON.parse(String(metadata))).toMatchObject({
        via: 'lodestar_wait_form',
        inputVersion: 2,
        fields: [
          { path: 'name', value: 'Alpha' },
          { path: 'note', value: 'first' },
        ],
        truncated: false,
      })
      const context = await store.lifecycle!.readModelContextBody({
        scope,
        runId: setup.runId as never,
        conversationId: setup.conversationId as never,
        purpose: 'model-context',
        owner,
        checkpointRevision: committed.value.progress.checkpointRevision,
        attemptId: `attempt_context_${setup.prefix}`,
      })
      if (!context.ok) throw new Error(context.failure.message)
      const toolEntry = context.value.entries.find((entry) => entry.kind === 'tool_result')
      expect(toolEntry?.toolUserSuppliedInputs).toBe(metadata)
      const afterCommitDump = fullDbDump(path)

      store.close()
      store = undefined
      const reopened = openLifecycleGovernedSqliteStore(path)
      try {
        const reopenedContext = await reopened.lifecycle!.readModelContextBody({
          scope,
          runId: setup.runId as never,
          conversationId: setup.conversationId as never,
          purpose: 'model-context',
          owner,
          checkpointRevision: committed.value.progress.checkpointRevision,
          attemptId: `attempt_reopen_${setup.prefix}`,
        })
        if (!reopenedContext.ok) throw new Error(reopenedContext.failure.message)
        expect(reopenedContext.value.entries.find((entry) => entry.kind === 'tool_result')?.toolUserSuppliedInputs).toBe(metadata)
        const { preparation } = projectedSubmitPreparation(setup.prefix, values)
        const replay = await reopened.lifecycle!.resolveWait({
          scope,
          commandId: submitCommandId as never,
          runId: setup.runId as never,
          waitId: setup.waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'submit', submissionId: `sub_${setup.prefix}`, values, submittedBy: scope.subjectId },
          submitPreparation: preparation,
          now: 2_030,
        })
        if (!replay.ok) throw new Error(replay.failure.message)
        expect(replay.value.replayed).toBe(true)
        expect(replay.value.operationStatus).toBe('ready')
        expect(JSON.stringify(replay.value)).not.toContain('Alpha')
        expect(fullDbDump(path)).toBe(afterCommitDump)
      } finally {
        reopened.close()
      }
    } finally {
      store?.close()
    }
  })

  it('keeps ordinary receipt metadata isolated per operation chain', async () => {
    const path = tempDbPath('ordinary-receipt-isolation')
    seedLifecycle(path)
    const fake = makeReceiptCodec()
    const store = openLifecycleGovernedSqliteStore(path, { ordinaryReceiptCodec: fake.codec })
    try {
      const first = await createProjectedOrdinarySetup(store, path, 'one')
      await submitProjectedOrdinary(store, first, { name: 'Alpha', note: 'first' })
      await recordProjectedResult(store, first, 'succeeded')
      const firstCommit = await commitProjectedTurn(store, first, 'succeeded')
      if (!firstCommit.ok) throw new Error(firstCommit.failure.message)

      const second = await createProjectedOrdinarySetup(store, path, 'two')
      await submitProjectedOrdinary(store, second, { name: 'Beta', note: 'second' })
      await recordProjectedResult(store, second, 'failed')
      const secondCommit = await commitProjectedTurn(store, second, 'failed')
      if (!secondCommit.ok) throw new Error(secondCommit.failure.message)

      const firstRows = toolResultRows(path, first.runId)
      const secondRows = toolResultRows(path, second.runId)
      expect(firstRows[0]?.tool_status).toBe('succeeded')
      expect(secondRows[0]?.tool_status).toBe('failed')
      expect(secondRows[0]?.tool_code).toBe('OPERATION_FAILED')
      const firstMetadata = String(firstRows[0]?.tool_user_supplied_inputs)
      const secondMetadata = String(secondRows[0]?.tool_user_supplied_inputs)
      expect(firstMetadata).toContain('Alpha')
      expect(firstMetadata).not.toContain('Beta')
      expect(secondMetadata).toContain('Beta')
      expect(secondMetadata).not.toContain('Alpha')
      expect(fake.formatInputs).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('omits the ordinary receipt when an older chain is missing its receiptInput fragment', async () => {
    const path = tempDbPath('ordinary-receipt-legacy')
    seedLifecycle(path)
    const oldStore = openLifecycleGovernedSqliteStore(path)
    let setup: ProjectedOrdinarySetup
    try {
      setup = await createProjectedOrdinarySetup(oldStore, path, 'legacy')
      await submitProjectedOrdinary(oldStore, setup, { name: 'Legacy', note: 'old' })
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const row = db.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'").get(setup.runId) as {
          result_json: string
        }
        expect(JSON.parse(row.result_json)).not.toHaveProperty('receiptInput')
      } finally {
        db.close()
      }
      await recordProjectedResult(oldStore, setup, 'succeeded')
    } finally {
      oldStore.close()
    }
    const fake = makeReceiptCodec()
    const store = openLifecycleGovernedSqliteStore(path, { ordinaryReceiptCodec: fake.codec })
    try {
      const committed = await commitProjectedTurn(store, setup, 'succeeded')
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(fake.formatInputs).toHaveLength(0)
      const rows = toolResultRows(path, setup.runId)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.tool_status).toBe('succeeded')
      expect(rows[0]?.tool_user_supplied_inputs).toBeNull()
      const context = await store.lifecycle!.readModelContextBody({
        scope,
        runId: setup.runId as never,
        conversationId: setup.conversationId as never,
        purpose: 'model-context',
        owner,
        checkpointRevision: committed.value.progress.checkpointRevision,
        attemptId: 'attempt_context_legacy',
      })
      if (!context.ok) throw new Error(context.failure.message)
      const toolEntry = context.value.entries.find((entry) => entry.kind === 'tool_result')
      expect(toolEntry).toBeDefined()
      expect(Object.hasOwn(toolEntry as object, 'toolUserSuppliedInputs')).toBe(false)
    } finally {
      store.close()
    }
  })

  it('rolls back projected submission atomically when receipt capture fails without leaking values', async () => {
    const path = tempDbPath('ordinary-receipt-capture-rollback')
    seedLifecycle(path)
    const canary = 'RAW-CAPTURE-CANARY'
    const canaryCodec: OrdinaryReceiptCodec = {
      captureSubmission() {
        throw new Error(canary)
      },
      formatMetadata() {
        return undefined
      },
    }
    const store = openLifecycleGovernedSqliteStore(path, { ordinaryReceiptCodec: canaryCodec })
    try {
      const setup = await createProjectedOrdinarySetup(store, path, 'capture')
      const before = fullDbDump(path)
      const { preparation } = projectedSubmitPreparation(setup.prefix, { name: 'Safe', note: canary })
      const failed = await store.lifecycle!.resolveWait({
        scope,
        commandId: `cmd_submit_${setup.prefix}` as never,
        runId: setup.runId as never,
        waitId: setup.waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: `sub_${setup.prefix}`, values: { name: 'Safe', note: canary }, submittedBy: scope.subjectId },
        submitPreparation: preparation,
        now: 2_010,
      })
      expect(failed.ok).toBe(false)
      if (!failed.ok) {
        expect(failed.failure.kind).toBe('storage-failure')
        expect(failed.failure.message).toBe('ordinary receipt input is invalid')
        expect(failed.failure.message).not.toContain(canary)
      }
      expect(fullDbDump(path)).toBe(before)
    } finally {
      store.close()
    }
  })

  it('fails closed on contradictory stored ordinary receipt metadata and rolls back turn commit', async () => {
    const path = tempDbPath('ordinary-receipt-tamper')
    seedLifecycle(path)
    const fake = makeReceiptCodec()
    const store = openLifecycleGovernedSqliteStore(path, { ordinaryReceiptCodec: fake.codec })
    try {
      const setup = await createProjectedOrdinarySetup(store, path, 'tamper')
      await submitProjectedOrdinary(store, setup, { name: 'Safe', note: 'note' })
      await recordProjectedResult(store, setup, 'succeeded')
      const tamper = new DatabaseSync(path)
      try {
        tamper.exec('DROP TRIGGER runtime_lifecycle_receipts_no_update')
        const row = tamper.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'").get(setup.runId) as {
          result_json: string
        }
        const parsed = JSON.parse(row.result_json) as { receiptInput?: { v?: number; valuesRedacted?: unknown } }
        if (parsed.receiptInput === undefined) throw new Error('missing receiptInput')
        parsed.receiptInput.v = 2
        tamper
          .prepare("UPDATE runtime_lifecycle_receipts SET result_json = ? WHERE run_id = ? AND kind = 'wait.input'")
          .run(JSON.stringify(parsed), setup.runId)
      } finally {
        tamper.close()
      }
      const afterTamper = fullDbDump(path)
      const committed = await commitProjectedTurn(store, setup, 'succeeded')
      expect(committed.ok).toBe(false)
      if (!committed.ok) {
        expect(committed.failure.kind).toBe('storage-failure')
        expect(committed.failure.message).toBe('ordinary receipt input is invalid')
        expect(committed.failure.message).not.toContain('Safe')
      }
      expect(fullDbDump(path)).toBe(afterTamper)
      expect(toolResultRows(path, setup.runId)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('rejects duplicate JSON members in stored ordinary receipt metadata', async () => {
    const path = tempDbPath('ordinary-receipt-duplicate-json')
    seedLifecycle(path)
    const fake = makeReceiptCodec()
    const store = openLifecycleGovernedSqliteStore(path, { ordinaryReceiptCodec: fake.codec })
    try {
      const setup = await createProjectedOrdinarySetup(store, path, 'duplicatejson')
      await submitProjectedOrdinary(store, setup, { name: 'Safe', note: 'note' })
      await recordProjectedResult(store, setup, 'succeeded')
      const tamper = new DatabaseSync(path)
      try {
        tamper.exec('DROP TRIGGER runtime_lifecycle_receipts_no_update')
        const row = tamper.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'").get(setup.runId) as {
          result_json: string
        }
        const tampered = row.result_json.replace('"receiptInput":{"v":1', '"receiptInput":{"v":1,"v":1')
        expect(tampered).not.toBe(row.result_json)
        tamper.prepare("UPDATE runtime_lifecycle_receipts SET result_json = ? WHERE run_id = ? AND kind = 'wait.input'").run(tampered, setup.runId)
      } finally {
        tamper.close()
      }
      const afterTamper = fullDbDump(path)
      const committed = await commitProjectedTurn(store, setup, 'succeeded')
      expect(committed.ok).toBe(false)
      if (!committed.ok) {
        expect(committed.failure.kind).toBe('storage-failure')
        expect(committed.failure.message).toBe('ordinary receipt binding is invalid')
        expect(committed.failure.message).not.toContain('Safe')
      }
      expect(fullDbDump(path)).toBe(afterTamper)
      expect(toolResultRows(path, setup.runId)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('does not attach ordinary receipt metadata to unknown or not-executed results', async () => {
    const path = tempDbPath('ordinary-receipt-boundaries')
    seedLifecycle(path)
    const fake = makeReceiptCodec()
    const store = openLifecycleGovernedSqliteStore(path, { ordinaryReceiptCodec: fake.codec })
    try {
      for (const conclusion of ['unknown', 'not-executed'] as const) {
        const setup = await createProjectedOrdinarySetup(store, path, conclusion === 'unknown' ? 'unknown' : 'notexecuted')
        await submitProjectedOrdinary(store, setup, { name: 'Safe', note: 'note' })
        await recordProjectedResult(store, setup, conclusion)
        const committed = await commitProjectedTurn(store, setup, conclusion)
        if (!committed.ok) throw new Error(committed.failure.message)
        const rows = toolResultRows(path, setup.runId)
        expect(rows).toHaveLength(1)
        expect(rows[0]?.tool_user_supplied_inputs).toBeNull()
        if (conclusion === 'unknown') {
          expect(rows[0]?.tool_status).toBe('failed')
          expect(rows[0]?.tool_code).toBe('OPERATION_OUTCOME_UNKNOWN')
        } else {
          expect(rows[0]?.tool_status).toBe('cancelled')
        }
      }
      expect(fake.formatInputs).toHaveLength(0)
    } finally {
      store.close()
    }
  })
  function insertReceiptApprovalRows(path: string, setup: ProjectedOrdinarySetup, mode: 'historical-current' | 'wrong-historical-dispatch'): void {
    const db = new DatabaseSync(path)
    try {
      const atIso = new Date(2_010).toISOString()
      const oldWaitId = `wait_old_${setup.prefix}`
      const currentWaitId = `wait_current_${setup.prefix}`
      for (const [waitId, revision] of [
        [oldWaitId, 1],
        [currentWaitId, 2],
      ] as const) {
        db.prepare(
          `INSERT INTO runtime_waits
            (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level,
             created_at, expires_at, resolved_at, form_json, summary, args_redacted, card_json, decision_id)
           VALUES (?, ?, ?, ?, 'approval', 'approved', ?, 'orders.read', 'business.query', 'R1', ?, ?, ?, NULL, 'approval', '{}', NULL, NULL)`
        ).run(waitId, setup.runId, setup.operationId, scope.subjectId, revision, atIso, atIso, atIso)
        db.prepare(
          `INSERT INTO runtime_lifecycle_approvals
            (wait_id, run_id, operation_id, input_revision, confirmed_by, action, target, input_digest,
             capability_revision, binding_revision, semantics, confirmed_at, deadline)
           VALUES (?, ?, ?, ?, ?, 'read', ?, ?, '1', 'binding-read', 'confirmed-write', 2_010, 30_000)`
        ).run(waitId, setup.runId, setup.operationId, revision, scope.subjectId, `orders/${setup.prefix}`, 'b'.repeat(64))
      }
      const approvalWaitId = mode === 'historical-current' ? currentWaitId : oldWaitId
      db.prepare(
        `INSERT INTO runtime_lifecycle_dispatches
          (dispatch_id, run_id, operation_id, approval_wait_id, owner_instance, owner_epoch, input_revision,
           capability_revision, binding_revision, request_digest, permission_ref, permission_valid_until,
           consumed_at, read_capability_ref, verification_revision, bound_read_target, max_attempts, verification_deadline)
         VALUES (?, ?, ?, ?, 'inst_1', 1, 2, '1', 'binding-read', ?, 'perm_receipt', 99_000, 2_021, NULL, NULL, NULL, 0, NULL)`
      ).run(`dispatch_${setup.prefix}`, setup.runId, setup.operationId, approvalWaitId, 'c'.repeat(64))
    } finally {
      db.close()
    }
  }

  it('binds ordinary receipt metadata to the current final approval and dispatch, ignoring historical approvals', async () => {
    const path = tempDbPath('ordinary-receipt-approval-history')
    seedLifecycle(path)
    const fake = makeReceiptCodec()
    const store = openLifecycleGovernedSqliteStore(path, { ordinaryReceiptCodec: fake.codec })
    try {
      const setup = await createProjectedOrdinarySetup(store, path, 'history')
      await submitProjectedOrdinary(store, setup, { name: 'Current', note: 'final' })
      await recordProjectedResult(store, setup, 'succeeded')
      insertReceiptApprovalRows(path, setup, 'historical-current')
      const committed = await commitProjectedTurn(store, setup, 'succeeded')
      if (!committed.ok) throw new Error(committed.failure.message)
      expect(fake.formatInputs).toHaveLength(1)
      expect(fake.formatInputs[0]).toMatchObject({
        operationId: setup.operationId,
        inputVersion: 2,
        submissions: [{ inputVersion: 2, valuesRedacted: { name: 'Current', note: 'final' } }],
      })
      const rows = toolResultRows(path, setup.runId)
      expect(rows[0]?.tool_user_supplied_inputs).not.toBeNull()
      expect(JSON.parse(String(rows[0]?.tool_user_supplied_inputs))).toMatchObject({
        via: 'lodestar_wait_form',
        inputVersion: 2,
        fields: [
          { path: 'name', value: 'Current' },
          { path: 'note', value: 'final' },
        ],
      })
    } finally {
      store.close()
    }

    const negativePath = tempDbPath('ordinary-receipt-approval-wrong-dispatch')
    seedLifecycle(negativePath)
    const negativeFake = makeReceiptCodec()
    const negativeStore = openLifecycleGovernedSqliteStore(negativePath, { ordinaryReceiptCodec: negativeFake.codec })
    try {
      const setup = await createProjectedOrdinarySetup(negativeStore, negativePath, 'wrongdispatch')
      await submitProjectedOrdinary(negativeStore, setup, { name: 'Current', note: 'final' })
      await recordProjectedResult(negativeStore, setup, 'succeeded')
      insertReceiptApprovalRows(negativePath, setup, 'wrong-historical-dispatch')
      const before = fullDbDump(negativePath)
      const committed = await commitProjectedTurn(negativeStore, setup, 'succeeded')
      expect(committed.ok).toBe(false)
      if (!committed.ok) {
        expect(committed.failure.kind).toBe('storage-failure')
        expect(committed.failure.message).toBe('ordinary receipt dispatch binding is invalid')
      }
      expect(negativeFake.formatInputs).toHaveLength(0)
      expect(fullDbDump(negativePath)).toBe(before)
    } finally {
      negativeStore.close()
    }
  })
})
