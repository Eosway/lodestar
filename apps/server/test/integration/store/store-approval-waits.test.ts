// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openRuntimeStore as openRealRuntimeStore, type RuntimeStore, type SessionEntryDraft } from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'
const EXPIRES = '2026-01-01T00:10:00.000Z'

/** W6b 之前的旧用例默认显式 conversationId 会隐式建会话；这里仅在旧用例夹具中预建产品会话，保持其原测试焦点。 */
function ensureLegacyProductConversation(store: RuntimeStore, actorId: string, conversationId: string, createdAt: string): void {
  try {
    store.createConversation(actorId, { id: conversationId, title: conversationId, createdAt })
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'conflict') throw error
  }
}

function withLegacyConversationCompat<T extends RuntimeStore>(target: T): T {
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'createRun') {
        return (actorId: string, input: { id: string; conversationId?: string; createdAt: string }) => {
          if (input.conversationId !== undefined) ensureLegacyProductConversation(obj, actorId, input.conversationId, input.createdAt)
          return obj.createRun(actorId, input)
        }
      }
      if (prop === 'appendSessionEntry') {
        return (actorId: string, draft: SessionEntryDraft, options?: Parameters<RuntimeStore['appendSessionEntry']>[2]) => {
          if (!draft.conversationId.startsWith('conv_local_')) {
            ensureLegacyProductConversation(obj, actorId, draft.conversationId, draft.createdAt)
          }
          return obj.appendSessionEntry(actorId, draft, options)
        }
      }
      const value = Reflect.get(obj, prop, obj)
      return typeof value === 'function' ? value.bind(obj) : value
    },
  }) as T
}

function openRuntimeStore(...args: Parameters<typeof openRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(openRealRuntimeStore(...args))
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
}

function claimOnRunning(s: RuntimeStore, actorId: string, runId: string, opId: string, at: string) {
  const run = s.getRun(actorId, runId)
  if (run.status === 'queued') s.updateRunStatus(actorId, runId, { status: 'running', at })
  return s.claimOperation(actorId, runId, opId, at)
}

describe('runtime store: approval waits and decisions', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedApprovalOp(opId = 'op_1', risk: 'R2' | undefined = 'R2'): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: opId,
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      ...(risk === undefined ? {} : { riskLevel: risk }),
      status: 'awaiting_approval',
      argsRaw: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      createdAt: T1,
    })
  }

  function openApproval(waitId = 'wait_1', opId = 'op_1') {
    return store.openWait(ACTOR, {
      id: waitId,
      runId: 'run_1',
      operationId: opId,
      kind: 'approval',
      createdAt: T1,
      expiresAt: EXPIRES,
      summary: '将重启设备 d1，请联系 13800138000 确认',
      argsRedacted: { deviceId: 'd1', password: 'ApprovalSecret#1' },
      card: 'transition',
    })
  }

  it('opens an approval wait bound to the operation version with redacted summary/args and emits wait.opened + operation.updated', () => {
    seedApprovalOp()
    const opened = openApproval()
    expect(opened.wait.kind).toBe('approval')
    if (opened.wait.kind === 'approval') {
      expect(opened.wait.status).toBe('open')
      expect(opened.wait.inputVersion).toBe(1)
      expect(opened.wait.decisionRule).toBe('single_actor')
      expect(opened.wait.card).toBe('transition')
      expect(opened.wait.summary).not.toContain('13800138000')
      expect(opened.wait.argsRedacted.password).toBe('***')
      expect(JSON.stringify(opened.wait)).not.toContain('ApprovalSecret#1')
    }
    expect(opened.operation.status).toBe('awaiting_approval')
    expect(opened.operation.waitId).toBe('wait_1')
    expect(opened.events.map((event) => event.type)).toEqual(['wait.opened', 'operation.updated'])
    expect(opened.events.map((event) => event.seq)).toEqual([3, 4])
    expect(store.getRun(ACTOR, 'run_1').waitingCount).toBe(1)
    expect(JSON.stringify(store.readRunEvents(ACTOR, 'run_1').events)).not.toContain('ApprovalSecret#1')
    // 同 operation 第二个 open wait 拒绝
    expect(codeOf(() => openApproval('wait_2'))).toBe('conflict')
  })

  it('rejects approval wait opening when the operation has no riskLevel', () => {
    seedApprovalOp('op_1')
    store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_2', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_unknown_risk',
      runId: 'run_2',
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
          runId: 'run_2',
          operationId: 'op_unknown_risk',
          kind: 'approval',
          createdAt: T1,
          expiresAt: EXPIRES,
          summary: '需确认',
          argsRedacted: {},
        })
      )
    ).toBe('invalid_input')
  })

  it('records an immutable approve decision, releases the operation to ready and replays idempotently', () => {
    seedApprovalOp()
    openApproval()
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
    expect('runId' in decided.decision).toBe(false)
    expect('resumedRunId' in decided.decision).toBe(false)
    expect(decided.wait.status).toBe('approved')
    if (decided.wait.kind === 'approval') expect(decided.wait.decisionId).toBe('dec_1')
    expect(decided.operation.status).toBe('ready')
    expect(decided.operation.decisionId).toBe('dec_1')
    expect(decided.operation.decisionActorId).toBe(ACTOR)
    expect(decided.operation.waitId).toBeUndefined()
    expect(decided.events.map((event) => event.type)).toEqual(['decision.recorded', 'wait.closed', 'operation.updated'])
    expect(decided.events.map((event) => event.seq)).toEqual([5, 6, 7])
    expect(store.getRun(ACTOR, 'run_1').waitingCount).toBe(0)

    // 同决定重放：不追加事件、不重复落账
    const replay = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_1', action: 'approve', decidedAt: T3 })
    expect(replay.replayed).toBe(true)
    expect(replay.decision).toEqual(decided.decision)
    expect(replay.events).toEqual([])
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(7)
    // 不同动作：不可变拒绝
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_2', action: 'reject', decidedAt: T3 }))).toBe('wait_already_decided')
    // 已放行的 ready 操作可领取
    expect(claimOnRunning(store, ACTOR, 'run_1', 'op_1', T4).operation.status).toBe('dispatching')
  })

  it('maps reject decisions to operation rejected outcome carrying decisionId', () => {
    seedApprovalOp()
    openApproval()
    const decided = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_rej', action: 'reject', decidedAt: T2 })
    expect(decided.wait.status).toBe('rejected')
    expect(decided.operation.status).toBe('rejected')
    expect(decided.operation.outcome).toEqual({ kind: 'rejected', outbound: false, decisionId: 'dec_rej' })
    expect(decided.operation.decisionId).toBe('dec_rej')
    expect(decided.operation.decisionActorId).toBe(ACTOR)
    expect(decided.operation.waitId).toBeUndefined()
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T3))).toBe('operation_not_dispatchable')
    const replay = store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_rej', action: 'reject', decidedAt: T4 })
    expect(replay.replayed).toBe(true)
    expect(replay.events).toEqual([])
  })

  it('closes waits as expired/cancelled with CAS, maps operation outcomes and rejects late decisions', () => {
    seedApprovalOp()
    openApproval()
    const expired = store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: EXPIRES })
    expect(expired.wait.status).toBe('expired')
    expect(expired.wait.resolvedAt).toBe(EXPIRES)
    expect(expired.operation.status).toBe('expired')
    expect(expired.operation.outcome).toEqual({ kind: 'expired', outbound: false, waitId: 'wait_1' })
    expect(expired.events.map((event) => event.type)).toEqual(['wait.closed', 'operation.updated'])
    // 同终态重复 close：幂等无新事件
    const again = store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: T4 })
    expect(again.events).toEqual([])
    expect(codeOf(() => store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'cancelled', at: T4 }))).toBe('wait_expired')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_late', action: 'approve', decidedAt: T4 }))).toBe('wait_expired')

    // cancelled 路径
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

  it('expires approval decisions whose decidedAt is at or after expiresAt', () => {
    seedApprovalOp()
    openApproval()
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_late', action: 'approve', decidedAt: EXPIRES }))).toBe('wait_expired')
  })

  it('rejects kind mismatches and invalid wait inputs', () => {
    seedApprovalOp()
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_i',
          runId: 'run_1',
          operationId: 'op_1',
          kind: 'input',
          createdAt: T1,
          expiresAt: EXPIRES,
          form: { missing: [], fields: [] },
        })
      )
    ).toBe('wait_kind_mismatch')
    expect(
      codeOf(() =>
        store.openWait(ACTOR, {
          id: 'wait_bad',
          runId: 'run_1',
          operationId: 'op_1',
          kind: 'approval',
          createdAt: T1,
          expiresAt: T1,
          summary: 'x',
          argsRedacted: {},
        })
      )
    ).toBe('invalid_input')
    openApproval()
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', { operationStatus: 'ready', submissionId: 'inp_x', inputVersion: 1, values: {}, submittedAt: T2 })
      )
    ).toBe('wait_kind_mismatch')
  })

  it('checks run and wait ownership before validating the decision body (anti-enumeration)', () => {
    seedApprovalOp()
    openApproval()
    const malformed = { decisionId: '', decidedAt: 'not-a-time', action: 'maybe' as never, actorName: 5 as never }
    // OTHER actor / 不存在的资源 + 畸形 body → not_owned / not_found，而不是 invalid_decision / invalid_input
    expect(codeOf(() => store.decideWait(OTHER, 'run_1', 'wait_1', malformed))).toBe('not_owned')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_missing', 'wait_1', malformed))).toBe('not_found')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_missing', malformed))).toBe('not_found')
    expect(codeOf(() => store.decideWait(OTHER, 'run_1', 'wait_1', { decisionId: 'dec_x', decidedAt: T2, action: 'approve' }))).toBe('not_owned')
    // 合法归属 + 畸形 body → body 形态错误
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_x', decidedAt: T2, action: 'maybe' as never }))).toBe('invalid_decision')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', malformed))).toBe('invalid_input')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: '', decidedAt: T2, action: 'approve' }))).toBe('invalid_input')
    expect(codeOf(() => store.decideWait(ACTOR, 'run_1', 'wait_1', { decisionId: 'dec_x', decidedAt: 'bad', action: 'approve' }))).toBe('invalid_input')
    // 畸形 body 不改变等待状态
    expect(store.getWait(ACTOR, 'run_1', 'wait_1').status).toBe('open')
  })
})
