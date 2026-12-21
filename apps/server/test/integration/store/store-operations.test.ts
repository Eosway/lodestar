// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createRuntimeStore as createRealRuntimeStore,
  openRuntimeStore as openRealRuntimeStore,
  type RuntimeStore,
  type RuntimeStoreLogger,
  type SessionEntryDraft,
} from '../../../src/store/index.js'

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

function createRuntimeStore(...args: Parameters<typeof createRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(createRealRuntimeStore(...args))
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

describe('runtime store: operations, CAS and unknown blocking', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedRun(): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
  }

  it('stores raw args only internally while argsSummary, events and logs stay redacted; argsDigest is never public', () => {
    seedRun()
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
    expect(created.operation.status).toBe('ready')
    expect(created.operation.inputVersion).toBe(1)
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
  })

  it('masks dot-path secretFieldPaths and pin/otp canaries across argsSummary, events, waits, submissions, audit, evidence and logs', () => {
    const logs: string[] = []
    const logger: RuntimeStoreLogger = { warn: (fields, message) => logs.push(JSON.stringify({ fields, message })) }
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db, { logger })
    try {
      const PIN = 'PIN-CANARY-7f3a9'
      const OTP = 'OTP-CANARY-8b2c4'
      const CALLER = 'CALLER-CANARY-9z1'
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      // 仅声明点分路径 profile.pin；otp 未声明，靠默认 pin/otp 键提示掩码与提取字面值
      const created = s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { deviceId: 'd1', profile: { pin: PIN }, otp: OTP, note: `pin=${PIN} otp=${OTP}` },
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      expect(JSON.stringify(created)).not.toContain(PIN)
      expect(JSON.stringify(created)).not.toContain(OTP)
      expect(created.operation.argsSummary).toEqual({ deviceId: 'd1', profile: { pin: '***' }, otp: '***', note: 'pin=*** otp=***' })

      // 输入等待：form.missing / schema default / form_json / wait.opened 不含 canary
      const opened = s.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: [`profile.pin (${PIN})`, `otp (${OTP})`],
          fields: [
            { path: 'profile.pin', secret: true, schema: { type: 'string', default: PIN } },
            { path: 'otp', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      expect(JSON.stringify(opened)).not.toContain(PIN)
      expect(JSON.stringify(opened)).not.toContain(OTP)
      if (opened.wait.kind === 'input') {
        expect(opened.wait.form.missing).toEqual(['profile.pin (***)', 'otp (***)'])
        expect(opened.wait.form.fields[0]?.schema.default).toBe('***')
        expect(opened.wait.form.fields[0]?.path).toBe('profile.pin')
      }
      const formRow = db.prepare('SELECT form_json FROM runtime_waits WHERE id = ?').get('wait_1') as unknown as { form_json: string }
      expect(formRow.form_json).not.toContain(PIN)
      expect(formRow.form_json).not.toContain(OTP)
      expect(JSON.stringify(s.getWait(ACTOR, 'run_1', 'wait_1'))).not.toContain(PIN)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(PIN)

      // 提交补参：回执 / values_redacted / 事件 / 快照不含 canary；点分路径与 otp 均掩码
      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { profile: { pin: PIN }, otp: OTP, note: `retry pin ${PIN}` },
        submittedAt: T2,
      })
      expect(JSON.stringify(submitted)).not.toContain(PIN)
      expect(JSON.stringify(submitted)).not.toContain(OTP)
      const redactedRow = db
        .prepare('SELECT values_redacted FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as {
        values_redacted: string
      }
      expect(redactedRow.values_redacted).not.toContain(PIN)
      expect(redactedRow.values_redacted).not.toContain(OTP)
      expect(JSON.parse(redactedRow.values_redacted)).toEqual({ profile: { pin: '***' }, otp: '***', note: 'retry pin ***' })
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(PIN)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(OTP)

      // 审批等待：summary / argsRedacted / wait.opened 不含 canary
      const approvalOp = s.createOperation(ACTOR, {
        id: 'op_2',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R3',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd2', profile: { pin: PIN }, otp: OTP },
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      expect(JSON.stringify(approvalOp)).not.toContain(PIN)
      const approval = s.openWait(ACTOR, {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_2',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: `请确认 profile.pin=${PIN} otp=${OTP}`,
        argsRedacted: { deviceId: 'd2', profile: { pin: PIN }, otp: OTP, note: `otp=${OTP}` },
        card: 'transition',
      })
      expect(JSON.stringify(approval)).not.toContain(PIN)
      expect(JSON.stringify(approval)).not.toContain(OTP)
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).not.toContain(PIN)
        expect(approval.wait.summary).not.toContain(OTP)
        expect((approval.wait.argsRedacted.profile as Record<string, unknown>).pin).toBe('***')
        expect(approval.wait.argsRedacted.otp).toBe('***')
        expect(String(approval.wait.argsRedacted.note)).not.toContain(OTP)
      }
      const snapshot = JSON.stringify(s.getRunSnapshot(ACTOR, 'run_1'))
      expect(snapshot).not.toContain(PIN)
      expect(snapshot).not.toContain(OTP)

      // 审计：reason / actorName / decidedBy / input / output / details 与调用方 secretValues 全部脱敏
      const audit = s.appendAudit(ACTOR, {
        id: 'aud_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 2,
        createdAt: T3,
        at: T3,
        actorName: `operator ${PIN}`,
        decidedBy: `approver ${OTP}`,
        outbound: true,
        ok: false,
        code: 'TIMEOUT',
        reason: `pin ${PIN} otp ${OTP} caller ${CALLER}`,
        inputHash: 'h',
        elapsedMs: 5,
        logInput: true,
        rawInput: { profile: { pin: PIN }, otp: OTP, note: CALLER },
        logOutput: true,
        rawOutput: { profile: { pin: PIN }, otp: OTP, echo: `caller ${CALLER}` },
        details: { phase: `pin=${PIN}`, keys: `otp=${OTP}`, capset: `c=${CALLER}` },
        redaction: { secretValues: [CALLER] },
      })
      for (const canary of [PIN, OTP, CALLER]) {
        expect(JSON.stringify(audit)).not.toContain(canary)
        expect(JSON.stringify(s.getAudit(ACTOR, 'aud_1'))).not.toContain(canary)
        expect(JSON.stringify(s.listAudits(ACTOR, 'run_1'))).not.toContain(canary)
      }
      const auditRow = db
        .prepare('SELECT reason, actor_name, decided_by, input_json, output_json, details_json FROM runtime_audit_log WHERE id = ?')
        .get('aud_1') as unknown as Record<string, unknown>
      for (const canary of [PIN, OTP, CALLER]) expect(JSON.stringify(auditRow)).not.toContain(canary)

      // 证据：reason / summary / chart 与调用方 secretValues 全部脱敏；读出口不还原
      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 2,
        kind: 'recovery',
        ok: false,
        outbound: true,
        reason: `核验 pin=${PIN} otp=${OTP} caller=${CALLER}`,
        summary: `结果含 ${PIN} 与 ${OTP} 与 ${CALLER}`,
        chart: { kind: 'bar', title: `pin ${PIN}`, x: [OTP], series: [{ name: `otp ${OTP}`, y: [1] }] },
        elapsedMs: 1,
        createdAt: T3,
        redaction: { secretValues: [CALLER] },
      })
      for (const canary of [PIN, OTP, CALLER]) {
        expect(JSON.stringify(evidence)).not.toContain(canary)
        expect(JSON.stringify(s.getToolEvidence(ACTOR, 'ev_1'))).not.toContain(canary)
        expect(JSON.stringify(s.listToolEvidence(ACTOR, 'run_1'))).not.toContain(canary)
      }
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_1') as unknown as Record<
        string,
        unknown
      >
      for (const canary of [PIN, OTP, CALLER]) expect(JSON.stringify(evidenceRow)).not.toContain(canary)

      // 拒绝的写入触发日志也只含白名单字段，绝无 canary
      expect(
        codeOf(() =>
          s.recordToolEvidence(ACTOR, {
            id: 'ev_bad',
            runId: 'run_1',
            operationId: 'op_1',
            inputVersion: 99,
            kind: 'recovery',
            ok: true,
            outbound: true,
            reason: PIN,
            summary: OTP,
            createdAt: T3,
          })
        )
      ).toBe('invalid_input')
      expect(logs.length).toBeGreaterThan(0)
      for (const canary of [PIN, OTP, CALLER]) expect(logs.join('\n')).not.toContain(canary)
    } finally {
      s.close()
    }
  })

  it('omits riskLevel key for unknown tools and never fills R0', () => {
    seedRun()
    const { operation } = store.createOperation(ACTOR, {
      id: 'op_u',
      runId: 'run_1',
      toolName: 'custom.thing',
      toolKind: 'business.command',
      argsRaw: {},
      createdAt: T1,
    })
    expect('riskLevel' in operation).toBe(false)
    const snap = store.getRunSnapshot(ACTOR, 'run_1')
    expect('riskLevel' in (snap.operations[0] ?? {})).toBe(false)
  })

  it('claims ready -> dispatching atomically once and never re-queues dispatching or unknown', () => {
    seedRun()
    store.createOperation(ACTOR, { id: 'op_1', runId: 'run_1', toolName: 't', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
    const claimed = claimOnRunning(store, ACTOR, 'run_1', 'op_1', T1)
    expect(claimed.operation.status).toBe('dispatching')
    expect(claimed.event.type).toBe('operation.updated')
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T2))).toBe('operation_not_dispatchable')
    const settled = store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
    expect(settled.operation.status).toBe('succeeded')
    expect(codeOf(() => claimOnRunning(store, ACTOR, 'run_1', 'op_1', T3))).toBe('operation_not_dispatchable')
  })

  it('keeps dispatching and unknown operations untouched across close/reopen and never re-dispatches them', () => {
    const path = tempDbPath('reopen-ops')
    const first = openRuntimeStore(path)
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
      // 重启/重复打开不改写状态：dispatching 仍是 dispatching，unknown 仍是 unknown
      expect(second.getOperation(ACTOR, 'run_1', 'op_d').status).toBe('dispatching')
      expect(second.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
      expect(second.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
      // 二者都不可被重新领取，也不产生新事件
      expect(codeOf(() => claimOnRunning(second, ACTOR, 'run_1', 'op_d', T3))).toBe('operation_not_dispatchable')
      expect(codeOf(() => claimOnRunning(second, ACTOR, 'run_1', 'op_u', T3))).toBe('operation_not_dispatchable')
      expect(second.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
      // unknown 不可直接结算为终态，也不能让 run completed
      expect(codeOf(() => second.settleOperation(ACTOR, 'run_1', 'op_u', { at: T3, outcome: { kind: 'succeeded', outbound: true } }))).toBe(
        'operation_unknown_state'
      )
      expect(codeOf(() => second.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T3 }))).toBe('run_blocked_by_unknown')
      // 仍持有证据的 dispatching 操作可在重开后经正常结算落终态（不重投）
      const settled = second.settleOperation(ACTOR, 'run_1', 'op_d', { at: T3, outcome: { kind: 'succeeded', outbound: true } })
      expect(settled.operation.status).toBe('succeeded')
      // unknown 只能凭同操作证据补记转终态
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
    seedRun()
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
    const bigSummary = `${'A'.repeat(9000)} 13800138000`
    const settled = store.settleOperation(ACTOR, 'run_1', 'op_1', {
      at: T2,
      outcome: { kind: 'succeeded', outbound: true, auditId: 'aud_1' },
      result: { summary: bigSummary, elapsedMs: 15, waitMs: 3 },
    })
    expect(settled.operation.status).toBe('succeeded')
    const outcome = settled.operation.outcome
    expect(outcome?.kind).toBe('succeeded')
    if (outcome?.kind === 'succeeded') {
      expect(outcome.auditId).toBe('aud_1')
      expect(Buffer.byteLength(outcome.result?.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(outcome.result?.summary?.endsWith('…（截断）')).toBe(true)
      expect(outcome.result?.summary).not.toContain('13800138000')
      expect(outcome.result?.elapsedMs).toBe(15)
    }
    expect(codeOf(() => store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T3, outcome: { kind: 'cancelled', outbound: false } }))).toBe(
      'operation_not_settleable'
    )
  })

  it('blocks run completion while an unknown operation is unresolved and only accepts evidence-backed terminal outcomes', () => {
    seedRun()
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
    expect(unknown.operation.outcome).toEqual({ kind: 'unknown', outbound: true, reason: 'transport_lost' })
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
        store.updateRunStatus(ACTOR, 'run_1', {
          status: 'failed',
          failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: '无法核验', retryable: true },
          at: T3,
        })
      )
    ).toBe('invalid_input')

    // 缺少证据 → 不可转终态
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T3, evidenceId: 'ev_missing', outcome: { kind: 'succeeded', outbound: true } }))
    ).toBe('evidence_required')
    // 其它操作的证据也不行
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
    // 证据 ok:true 与 failed(outbound:true) 结局不相容 → 拒绝补记且操作保持 unknown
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
    // 确定性业务失败证据（ok:false / outbound:true / 非 UNKNOWN 码）→ 允许补记 failed(outbound:true)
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
    expect(failureEvidence.ok).toBe(false)
    const resolved = store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
      at: T4,
      evidenceId: 'ev_2',
      outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: '核验为超时', retryable: false },
    })
    expect(resolved.operation.status).toBe('failed')
    expect(resolved.operation.outcome).toEqual({ kind: 'failed', outbound: true, code: 'TIMEOUT', reason: '核验为超时', retryable: false })
    // 二次补记被拒绝
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_1', outcome: { kind: 'cancelled', outbound: false } }))
    ).toBe('operation_not_settleable')
    claimOnRunning(store, ACTOR, 'run_1', 'op_other', T4)
    store.settleOperation(ACTOR, 'run_1', 'op_other', { at: T4, outcome: { kind: 'succeeded', outbound: true }, result: { summary: 'ok' } })
    const completed = store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '已核验', at: T4 })
    expect(completed.run.status).toBe('completed')
  })

  it('permits the OPERATION_OUTCOME_UNKNOWN terminal failure for unresolved unknown operations', () => {
    seedRun()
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
    expect(failed.run.status).toBe('failed')
    expect(failed.run.failure).toEqual({ code: 'OPERATION_OUTCOME_UNKNOWN', message: '无法核验写操作结果', retryable: false })
    // 未知操作本身仍保持 unknown（永不自动映射为 failed）
    expect(store.getOperation(ACTOR, 'run_1', 'op_u').status).toBe('unknown')
  })

  it('only accepts determined outbound evidence for unknown resolution and rejects whitewashing attempts', () => {
    seedRun()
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
    expect(
      store.settleOperation(ACTOR, 'run_1', 'op_u', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } }).operation.status
    ).toBe('unknown')
    store.recordToolEvidence(ACTOR, {
      id: 'ev_ok',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: true,
      outbound: true,
      summary: '人工核验：已完成',
      createdAt: T3,
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_fail',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: false,
      outbound: true,
      code: 'TIMEOUT',
      createdAt: T3,
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_unknown_kind',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'unknown',
      ok: true,
      outbound: true,
      createdAt: T3,
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_not_outbound',
      runId: 'run_1',
      operationId: 'op_u',
      inputVersion: 1,
      kind: 'recovery',
      ok: false,
      outbound: false,
      createdAt: T3,
    })
    const staysUnknown = (): void => {
      const current = store.getOperation(ACTOR, 'run_1', 'op_u')
      expect(current.status).toBe('unknown')
      expect(current.outcome?.kind).toBe('unknown')
    }
    // 取消/到期/驳回/未出站失败都不得洗白 unknown
    for (const outcome of [
      { kind: 'cancelled', outbound: false },
      { kind: 'expired', outbound: false },
      { kind: 'rejected', outbound: false },
      { kind: 'failed', outbound: false, code: 'TIMEOUT', reason: 'x', retryable: false },
      { kind: 'failed', outbound: true, code: 'OPERATION_OUTCOME_UNKNOWN', reason: 'x', retryable: false },
      { kind: 'succeeded', outbound: false },
      { kind: 'unknown', outbound: true },
    ] as const) {
      expect(codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_ok', outcome: outcome as never }))).toBe(
        'invalid_input'
      )
      staysUnknown()
    }
    // 证据 kind=unknown 或 ok/outbound 与结局不相容 → 拒绝
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_unknown_kind', outcome: { kind: 'succeeded', outbound: true } })
      )
    ).toBe('evidence_required')
    staysUnknown()
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
          at: T4,
          evidenceId: 'ev_not_outbound',
          outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
        })
      )
    ).toBe('evidence_required')
    staysUnknown()
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
          at: T4,
          evidenceId: 'ev_ok',
          outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
        })
      )
    ).toBe('evidence_required')
    staysUnknown()
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_fail', outcome: { kind: 'succeeded', outbound: true } }))
    ).toBe('evidence_required')
    staysUnknown()
    // 仍不能 completed
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T4 }))).toBe('run_blocked_by_unknown')
    // 确定成功证据 → 补记 succeeded 并带真实工具结果
    const resolved = store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', { at: T4, evidenceId: 'ev_ok', outcome: { kind: 'succeeded', outbound: true } })
    expect(resolved.operation.status).toBe('succeeded')
    expect(resolved.operation.outcome).toMatchObject({ kind: 'succeeded', outbound: true, result: { summary: '人工核验：已完成' } })
    expect(resolved.event.type).toBe('operation.updated')
    // 终态后不再接受第二次补记
    expect(
      codeOf(() =>
        store.resolveUnknownOperation(ACTOR, 'run_1', 'op_u', {
          at: T4,
          evidenceId: 'ev_fail',
          outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
        })
      )
    ).toBe('operation_not_settleable')
  })

  it('rejects evidence recorded for an older input version of the unknown operation', () => {
    seedRun()
    store.createOperation(ACTOR, {
      id: 'op_v',
      runId: 'run_1',
      toolName: 'report.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'awaiting_input',
      argsRaw: {},
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: 'wait_v',
      runId: 'run_1',
      operationId: 'op_v',
      kind: 'input',
      createdAt: T1,
      expiresAt: EXPIRES,
      form: { missing: ['x'], fields: [{ path: 'x', schema: { type: 'string' } }] },
    })
    store.recordToolEvidence(ACTOR, {
      id: 'ev_v1',
      runId: 'run_1',
      operationId: 'op_v',
      inputVersion: 1,
      kind: 'recovery',
      ok: true,
      outbound: true,
      createdAt: T1,
    })
    store.submitWaitInput(ACTOR, 'run_1', 'wait_v', { operationStatus: 'ready', submissionId: 'inp_v', inputVersion: 1, values: { x: 'ok' }, submittedAt: T2 })
    claimOnRunning(store, ACTOR, 'run_1', 'op_v', T2)
    store.settleOperation(ACTOR, 'run_1', 'op_v', { at: T3, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
    expect(
      codeOf(() => store.resolveUnknownOperation(ACTOR, 'run_1', 'op_v', { at: T4, evidenceId: 'ev_v1', outcome: { kind: 'succeeded', outbound: true } }))
    ).toBe('evidence_required')
    expect(store.getOperation(ACTOR, 'run_1', 'op_v').status).toBe('unknown')
    // 当前版本（inputVersion=2）的证据才可补记
    store.recordToolEvidence(ACTOR, {
      id: 'ev_v2',
      runId: 'run_1',
      operationId: 'op_v',
      inputVersion: 2,
      kind: 'recovery',
      ok: true,
      outbound: true,
      summary: '人工核验：设备重启已完成',
      createdAt: T3,
    })
    const resolved = store.resolveUnknownOperation(ACTOR, 'run_1', 'op_v', { at: T4, evidenceId: 'ev_v2', outcome: { kind: 'succeeded', outbound: true } })
    expect(resolved.operation.status).toBe('succeeded')
  })
})
