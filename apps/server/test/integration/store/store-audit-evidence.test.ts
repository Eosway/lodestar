// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openRuntimeStore as openRealRuntimeStore, type RuntimeStore, type RuntimeStoreLogger, type SessionEntryDraft } from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'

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

describe('runtime store: audit log, tool evidence and logging whitelist', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedOp(opId = 'op_1', withRisk = true): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: opId,
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      ...(withRisk ? { riskLevel: 'R2' as const } : {}),
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
  }

  it('captures redacted input/full output and bounded summary output through the shared redact exit', () => {
    seedOp()
    const audit = store.appendAudit(ACTOR, {
      id: 'aud_1',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T2,
      at: T2,
      actorName: '李四',
      outbound: true,
      ok: true,
      httpStatus: 200,
      inputHash: 'h-input',
      argsDigest: 'a'.repeat(64),
      elapsedMs: 23,
      waitMs: 4,
      capset: 'cap_1',
      capsetVersion: '1.2.0',
      providerCallId: 'call_1',
      logInput: true,
      rawInput: { deviceId: 'd1', password: 'AuditSecret#1', contact: '13800138000' },
      logOutput: 'summary',
      rawOutput: { ok: true, nested: { a: 1 }, Authorization: 'Bearer zzz' },
      details: { phase: 'dispatch', outbound: true, attempt: 1, waitMs: 4, keys: 'ok,nested' },
    })
    expect(audit.actorId).toBe(ACTOR)
    expect(audit.actorName).toBe('李四')
    expect(audit.tool).toBe('device.restart')
    expect(audit.toolKind).toBe('device.command')
    expect(audit.riskLevel).toBe('R2')
    expect(audit.outbound).toBe(true)
    expect(audit.ok).toBe(true)
    expect(audit.httpStatus).toBe(200)
    expect(audit.inputHash).toBe('h-input')
    expect(audit.elapsedMs).toBe(23)
    expect(audit.waitMs).toBe(4)
    expect(audit.capset).toBe('cap_1')
    expect(audit.capsetVersion).toBe('1.2.0')
    expect(audit.providerCallId).toBe('call_1')
    expect('argsDigest' in audit).toBe(false)
    expect(JSON.stringify(audit)).not.toContain('a'.repeat(64))
    expect(audit.input?.value).toEqual({ deviceId: 'd1', password: '***', contact: '138****8000' })
    expect(JSON.stringify(audit)).not.toContain('AuditSecret#1')
    expect(JSON.stringify(audit)).not.toContain('13800138000')
    expect(audit.output?.mode).toBe('summary')
    expect(audit.output?.value).toEqual({
      keys: ['ok', 'nested', 'Authorization'],
      bytes: Buffer.byteLength(JSON.stringify({ ok: true, nested: { a: 1 }, Authorization: 'Bearer zzz' })),
      keysTruncated: false,
    })
    expect(audit.details).toEqual({ phase: 'dispatch', outbound: true, attempt: 1, waitMs: 4, keys: 'ok,nested' })

    const full = store.appendAudit(ACTOR, {
      id: 'aud_2',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T3,
      at: T3,
      outbound: false,
      ok: false,
      reason: 'not_dispatched',
      inputHash: 'h-2',
      elapsedMs: 0,
      logOutput: true,
      rawOutput: { error: 'Bearer supersecrettoken', password: 'OutSecret#2' },
    })
    expect(full.output?.mode).toBe('full')
    expect(JSON.stringify(full)).not.toContain('supersecrettoken')
    expect(JSON.stringify(full)).not.toContain('OutSecret#2')
    expect(full.actorId).toBe(ACTOR)

    const listed = store.listAudits(ACTOR, 'run_1')
    expect(listed.map((item) => item.id)).toEqual(['aud_1', 'aud_2'])
    expect(store.getAudit(ACTOR, 'aud_1')).toEqual(audit)
    expect(codeOf(() => store.getAudit(OTHER, 'aud_1'))).toBe('not_owned')
    expect(codeOf(() => store.listAudits(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.getAudit(ACTOR, 'aud_missing'))).toBe('not_found')
  })

  it('rejects non-whitelisted or non-scalar audit details and requires actorId/outbound/operationId/inputVersion', () => {
    seedOp()
    const base = {
      id: 'aud_x',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T2,
      at: T2,
      ok: true,
      outbound: true,
      inputHash: 'h',
      elapsedMs: 1,
    }
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, details: { responseBody: { secret: 'x' } } }))).toBe('invalid_audit_details')
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, details: { phase: { nested: true } } }))).toBe('invalid_audit_details')
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, details: { phase: ['x', { nested: true }] } }))).toBe('invalid_audit_details')
    // 白名单键 + 超长字符串 → 截断到 512 字符并脱敏
    const trimmed = store.appendAudit(ACTOR, { ...base, id: 'aud_y', details: { route: `${'r'.repeat(600)} 13800138000` } })
    expect(String(trimmed.details?.route).length).toBeLessThanOrEqual(512)
    expect(String(trimmed.details?.route)).not.toContain('13800138000')
    // 版本不匹配拒绝
    expect(codeOf(() => store.appendAudit(ACTOR, { ...base, id: 'aud_v', inputVersion: 2 }))).toBe('invalid_input')
    // 未知工具审计风险级别缺键（绝不填 R0）
    store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_2', createdAt: T0 })
    store.createOperation(ACTOR, { id: 'op_nr', runId: 'run_2', toolName: 'custom', toolKind: 'business.command', argsRaw: {}, createdAt: T1 })
    const audit = store.appendAudit(ACTOR, { ...base, id: 'aud_nr', runId: 'run_2', operationId: 'op_nr', toolName: undefined, toolKind: undefined })
    expect('riskLevel' in audit).toBe(false)
    expect(audit.tool).toBe('custom')
    expect(audit.toolKind).toBe('business.command')
  })

  it('stores evidence summaries bounded to 8KiB, sanitizes charts, enforces ownership and audit references', () => {
    seedOp()
    const evidence = store.recordToolEvidence(ACTOR, {
      id: 'ev_1',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      kind: 'result',
      ok: true,
      outbound: true,
      summary: `${'S'.repeat(10000)} 13800138000`,
      chart: { kind: 'bar', title: '标题', x: ['a', 'b'], series: [{ name: 's', y: [1, 2] }] },
      elapsedMs: 12,
      createdAt: T2,
    })
    expect(evidence.truncated).toBe(true)
    expect(Buffer.byteLength(evidence.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
    expect(evidence.summary?.endsWith('…（截断）')).toBe(true)
    expect(evidence.summary).not.toContain('13800138000')
    expect(evidence.chart?.kind).toBe('bar')
    expect(store.getToolEvidence(ACTOR, 'ev_1')).toEqual(evidence)
    expect(codeOf(() => store.getToolEvidence(OTHER, 'ev_1'))).toBe('not_owned')
    expect(codeOf(() => store.getToolEvidence(ACTOR, 'ev_missing'))).toBe('not_found')
    expect(codeOf(() => store.listToolEvidence(OTHER, 'run_1'))).toBe('not_owned')

    const second = store.recordToolEvidence(ACTOR, {
      id: 'ev_2',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      kind: 'failure',
      ok: false,
      outbound: true,
      code: 'TIMEOUT',
      reason: '上游超时',
      summary: '短摘要',
      createdAt: T3,
    })
    expect(second.truncated).toBe(false)
    expect(second.code).toBe('TIMEOUT')
    expect(store.listToolEvidence(ACTOR, 'run_1', 'op_1').map((item) => item.id)).toEqual(['ev_1', 'ev_2'])
    expect(store.listToolEvidence(ACTOR, 'run_1', 'op_other')).toEqual([])

    // auditId 必须指向同操作审计
    store.appendAudit(ACTOR, {
      id: 'aud_ref',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      createdAt: T2,
      at: T2,
      outbound: true,
      ok: true,
      inputHash: 'h',
      elapsedMs: 1,
    })
    const linked = store.recordToolEvidence(ACTOR, {
      id: 'ev_3',
      runId: 'run_1',
      operationId: 'op_1',
      inputVersion: 1,
      kind: 'result',
      ok: true,
      outbound: true,
      auditId: 'aud_ref',
      createdAt: T3,
    })
    expect(linked.auditId).toBe('aud_ref')
    expect(
      codeOf(() =>
        store.recordToolEvidence(ACTOR, {
          id: 'ev_4',
          runId: 'run_1',
          operationId: 'op_1',
          inputVersion: 1,
          kind: 'result',
          ok: true,
          outbound: true,
          auditId: 'aud_missing',
          createdAt: T3,
        })
      )
    ).toBe('invalid_input')
    expect(
      codeOf(() =>
        store.recordToolEvidence(ACTOR, {
          id: 'ev_5',
          runId: 'run_1',
          operationId: 'op_1',
          inputVersion: 2,
          kind: 'result',
          ok: true,
          outbound: true,
          createdAt: T3,
        })
      )
    ).toBe('invalid_input')
  })

  it('emits only whitelisted log fields on rejected writes and never leaks args into logs', () => {
    const calls: { fields: Record<string, unknown>; message: string }[] = []
    const logger: RuntimeStoreLogger = {
      warn(fields, message) {
        calls.push({ fields: fields as unknown as Record<string, unknown>, message })
      },
    }
    const logged = openRuntimeStore(':memory:', { logger })
    try {
      logged.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      logged.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { password: 'LogCanary#1' },
        createdAt: T1,
      })
      claimOnRunning(logged, ACTOR, 'run_1', 'op_1', T1)
      expect(codeOf(() => claimOnRunning(logged, ACTOR, 'run_1', 'op_1', T2))).toBe('operation_not_dispatchable')
      expect(calls.length).toBe(1)
      const allowedKeys = new Set(['dimension', 'op', 'code', 'runId', 'operationId', 'waitId', 'decisionId', 'seq'])
      for (const key of Object.keys(calls[0]?.fields ?? {})) expect(allowedKeys.has(key)).toBe(true)
      expect(calls[0]?.fields).toMatchObject({
        dimension: 'runtime-store',
        op: 'claimOperation',
        code: 'operation_not_dispatchable',
        runId: 'run_1',
        operationId: 'op_1',
      })
      expect(JSON.stringify(calls)).not.toContain('LogCanary#1')
    } finally {
      logged.close()
    }
  })
})
