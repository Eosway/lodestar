import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  MemoryAuditSink,
  OPERATION_PROOF_VERSION,
  ToolRegistry,
  confirmationArgsDigest,
  confirmationExpiry,
  issueOperationProofForApprovedOperation,
  runTool,
  signOperationProof,
  verifyOperationProof,
  verifyOperationProofForDispatch,
  type ApprovedOperationRecords,
  type OperationDispatchRequest,
  type OperationProofBinding,
  type RuntimeContext,
  type Transport,
  type TransportRequest,
} from '../../src/index.js'

const SECRET = 'w3a-proof-secret'
const NOW_MS = 1_700_000_000_000
const ARGS = { sn: 'SN-1', level: 'high' }
const ARGS_DIGEST = confirmationArgsDigest(ARGS)

function records(): ApprovedOperationRecords {
  return {
    operation: {
      id: 'op_a',
      runId: 'run_a',
      status: 'ready',
      inputVersion: 1,
      decisionId: 'dec_a',
      decisionActorId: 'approver_a',
      waitId: 'wait_a',
    },
    decision: {
      id: 'dec_a',
      waitId: 'wait_a',
      operationId: 'op_a',
      inputVersion: 1,
      action: 'approve',
      actorId: 'approver_a',
      decidedAt: new Date(NOW_MS - 60_000).toISOString(),
    },
    wait: {
      id: 'wait_a',
      runId: 'run_a',
      operationId: 'op_a',
      kind: 'approval',
      status: 'approved',
      inputVersion: 1,
      expiresAt: new Date(NOW_MS + 3_600_000).toISOString(),
      decisionId: 'dec_a',
    },
    run: { id: 'run_a', status: 'running' },
    argsDigest: ARGS_DIGEST,
  }
}

function binding(): OperationProofBinding {
  return {
    v: OPERATION_PROOF_VERSION,
    operationId: 'op_a',
    inputVersion: 1,
    argsDigest: ARGS_DIGEST,
    decisionId: 'dec_a',
    actorId: 'approver_a',
    exp: confirmationExpiry(NOW_MS, 10),
  }
}

const dispatchRequest = (operationId = 'op_a', inputVersion = 1): OperationDispatchRequest => ({
  operationId,
  inputVersion,
  caller: 'host_dispatch',
})

describe('operation proof v2 (E5/E12)', () => {
  it('signs and verifies the exact v2 binding and rejects every mismatched arm', () => {
    const payload = binding()
    const token = signOperationProof(payload, SECRET)
    expect(verifyOperationProof(token, payload, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({ ok: true })

    expect(verifyOperationProof('', payload, SECRET)).toEqual({ ok: false, reason: 'malformed' })
    expect(verifyOperationProof('not-a-token', payload, SECRET)).toEqual({ ok: false, reason: 'malformed' })
    expect(verifyOperationProof('a.b.c', payload, SECRET)).toEqual({ ok: false, reason: 'malformed' })
    expect(verifyOperationProof(`${token}.x`, payload, SECRET)).toEqual({ ok: false, reason: 'malformed' })
    expect(verifyOperationProof(token, payload, `${SECRET}-wrong`, Math.floor(NOW_MS / 60_000))).toEqual({
      ok: false,
      reason: 'signature',
    })
    expect(verifyOperationProof(token, payload, SECRET, payload.exp)).toEqual({ ok: false, reason: 'expired' })
    expect(verifyOperationProof(token, { ...payload, operationId: 'op_b' }, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({
      ok: false,
      reason: 'binding',
    })
    expect(verifyOperationProof(token, { ...payload, inputVersion: 2 }, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({
      ok: false,
      reason: 'binding',
    })
    expect(verifyOperationProof(token, { ...payload, decisionId: 'dec_b' }, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({
      ok: false,
      reason: 'binding',
    })
    expect(verifyOperationProof(token, { ...payload, actorId: 'owner' }, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({
      ok: false,
      reason: 'binding',
    })
    expect(verifyOperationProof(token, { ...payload, exp: payload.exp + 1 }, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({
      ok: false,
      reason: 'binding',
    })
    expect(verifyOperationProof(token, { ...payload, argsDigest: '0'.repeat(64) }, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({
      ok: false,
      reason: 'args',
    })
  })

  it('rejects tampered payload bytes before checking binding, and refuses empty/oversized secrets', () => {
    const payload = binding()
    const token = signOperationProof(payload, SECRET)
    const [encoded, signature] = token.split('.') as [string, string]
    const tampered = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>
    tampered.operationId = 'op_other'
    const forged = `${Buffer.from(JSON.stringify(tampered), 'utf8').toString('base64url')}.${signature}`
    expect(verifyOperationProof(forged, payload, SECRET)).toEqual({ ok: false, reason: 'signature' })

    expect(() => signOperationProof(payload, '')).toThrow()
    expect(() => signOperationProof(payload, '   ')).toThrow()
    expect(() => signOperationProof(payload, 's'.repeat(65))).toThrow()
    expect(() => verifyOperationProof(token, payload, '')).toThrow()
    expect(() => signOperationProof({ ...payload, inputVersion: 0 }, SECRET)).toThrow()
    expect(() => signOperationProof({ ...payload, argsDigest: 'not-hex' }, SECRET)).toThrow()
  })

  it('issues a fresh proof for an approved persistent operation without creating a run', () => {
    const input = records()
    const snapshot = JSON.stringify(input)
    const issued = issueOperationProofForApprovedOperation({ ...input, secret: SECRET, nowMs: NOW_MS, ttlMinutes: 10 })
    expect(issued.ok).toBe(true)
    if (!issued.ok) throw new Error('unreachable')
    expect(issued.binding).toEqual(binding())
    expect(verifyOperationProof(issued.token, issued.binding, SECRET, Math.floor(NOW_MS / 60_000))).toEqual({ ok: true })
    // 纯函数：不写任何持久记录、不新建 run。
    expect(JSON.stringify(input)).toBe(snapshot)
  })

  it('denies issuance after expiry, cancellation, rejection, terminal run, or mismatched actor/binding', () => {
    const base = records()
    const issue = (override: Partial<ApprovedOperationRecords>, nowMs = NOW_MS) =>
      issueOperationProofForApprovedOperation({ ...base, ...override, secret: SECRET, nowMs, ttlMinutes: 10 })

    expect(issue({})).toMatchObject({ ok: true })
    expect(issue({}, Date.parse(base.wait.expiresAt))).toEqual({ ok: false, reason: 'wait_expired' })
    expect(issue({ wait: { ...base.wait, status: 'expired', decisionId: undefined } })).toEqual({ ok: false, reason: 'wait_expired' })
    expect(issue({ wait: { ...base.wait, status: 'cancelled', decisionId: undefined } })).toEqual({
      ok: false,
      reason: 'wait_cancelled',
    })
    expect(issue({ wait: { ...base.wait, status: 'open', decisionId: undefined } })).toEqual({
      ok: false,
      reason: 'wait_not_approved',
    })
    expect(issue({ decision: { ...base.decision, action: 'reject' } })).toEqual({
      ok: false,
      reason: 'decision_not_approve',
    })
    expect(issue({ run: { ...base.run, status: 'completed' } })).toEqual({ ok: false, reason: 'run_terminal' })
    expect(issue({ run: { ...base.run, status: 'failed' } })).toEqual({ ok: false, reason: 'run_terminal' })
    expect(issue({ run: { ...base.run, status: 'queued' } })).toEqual({ ok: false, reason: 'run_terminal' })
    expect(issue({ run: { ...base.run, status: 'waiting' } })).toEqual({ ok: false, reason: 'run_terminal' })
    expect(issue({ run: { ...base.run, status: 'cancelled' } })).toEqual({ ok: false, reason: 'run_cancelled' })
    // 取消请求被接受（cancelRequestedAt 置位）后，即使 run.status 仍为非终态，也必须立即拒绝资格。
    expect(issue({ run: { ...base.run, status: 'running', cancelRequestedAt: new Date(NOW_MS - 1_000).toISOString() } })).toEqual({
      ok: false,
      reason: 'run_cancelled',
    })
    expect(issue({ run: { ...base.run, status: 'waiting', cancelRequestedAt: new Date(NOW_MS - 1_000).toISOString() } })).toEqual({
      ok: false,
      reason: 'run_cancelled',
    })
    expect(issue({ operation: { ...base.operation, status: 'dispatching' } })).toEqual({
      ok: false,
      reason: 'operation_not_ready',
    })
    expect(issue({ operation: { ...base.operation, decisionActorId: 'someone_else' } })).toEqual({
      ok: false,
      reason: 'operation_actor_mismatch',
    })
    expect(issue({ operation: { ...base.operation, inputVersion: 2 } })).toEqual({
      ok: false,
      reason: 'decision_input_version_mismatch',
    })
    expect(issue({ wait: { ...base.wait, inputVersion: 2 } })).toEqual({
      ok: false,
      reason: 'wait_input_version_mismatch',
    })
    expect(issue({ argsDigest: 'bad' })).toEqual({ ok: false, reason: 'invalid_args_digest' })
    expect(issue({}, Number.NaN)).toEqual({ ok: false, reason: 'invalid_clock' })
    expect(issueOperationProofForApprovedOperation({ ...base, secret: '', nowMs: NOW_MS, ttlMinutes: 10 })).toEqual({ ok: false, reason: 'invalid_secret' })
    expect(issueOperationProofForApprovedOperation({ ...base, secret: SECRET, nowMs: NOW_MS, ttlMinutes: 0 })).toEqual({ ok: false, reason: 'invalid_ttl' })
  })
})

describe('host dispatch qualification (D.3)', () => {
  function issued(base = records()) {
    const result = issueOperationProofForApprovedOperation({ ...base, secret: SECRET, nowMs: NOW_MS, ttlMinutes: 10 })
    if (!result.ok) throw new Error(`issuance failed: ${result.reason}`)
    return result
  }

  it('accepts only the exact persistent operation/version and a valid proof', () => {
    const base = records()
    const { token } = issued(base)
    expect(
      verifyOperationProofForDispatch({
        ...base,
        request: dispatchRequest(),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: true, binding: binding() })
    expect(
      verifyOperationProofForDispatch({
        ...base,
        request: dispatchRequest('op_other'),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'request_operation_mismatch' })
    expect(
      verifyOperationProofForDispatch({
        ...base,
        request: dispatchRequest('op_a', 2),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'request_version_mismatch' })
    expect(verifyOperationProofForDispatch({ ...base, request: dispatchRequest(), token: undefined, secret: SECRET, nowMs: NOW_MS })).toEqual({
      ok: false,
      reason: 'proof_required',
    })
  })

  it('rejects reusing the first proof for a second same-tool same-args operation in the same run', () => {
    const first = records()
    const firstProof = issued(first)
    const second: ApprovedOperationRecords = {
      ...first,
      operation: { ...first.operation, id: 'op_b', decisionId: 'dec_b', waitId: 'wait_b' },
      decision: { ...first.decision, id: 'dec_b', operationId: 'op_b', waitId: 'wait_b' },
      wait: { ...first.wait, id: 'wait_b', operationId: 'op_b', decisionId: 'dec_b' },
    }
    expect(
      verifyOperationProofForDispatch({
        ...second,
        request: dispatchRequest('op_b'),
        token: firstProof.token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'proof_binding' })
  })

  it('rejects a proof after its input version is replaced, even with the same tool and args digest', () => {
    const first = records()
    const firstProof = issued(first)
    const replaced: ApprovedOperationRecords = {
      ...first,
      operation: { ...first.operation, inputVersion: 2 },
      decision: { ...first.decision, inputVersion: 2 },
      wait: { ...first.wait, inputVersion: 2 },
    }
    expect(
      verifyOperationProofForDispatch({
        ...replaced,
        request: dispatchRequest('op_a', 2),
        token: firstProof.token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'proof_binding' })

    // 新决定绑定了新版本但旧 proof 仍必须拒绝。
    const newProof = issued(replaced)
    expect(newProof.binding.inputVersion).toBe(2)
    expect(
      verifyOperationProofForDispatch({
        ...replaced,
        request: dispatchRequest('op_a', 2),
        token: newProof.token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toMatchObject({ ok: true })
    expect(
      verifyOperationProofForDispatch({
        ...replaced,
        request: dispatchRequest('op_a', 2),
        token: firstProof.token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'proof_binding' })
  })

  it('rejects proof after wait expiry/cancellation or once the operation has been claimed', () => {
    const base = records()
    const { token } = issued(base)
    expect(
      verifyOperationProofForDispatch({
        ...base,
        wait: { ...base.wait, status: 'expired', decisionId: undefined },
        request: dispatchRequest(),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'wait_expired' })
    expect(
      verifyOperationProofForDispatch({
        ...base,
        wait: { ...base.wait, status: 'cancelled', decisionId: undefined },
        request: dispatchRequest(),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'wait_cancelled' })
    expect(
      verifyOperationProofForDispatch({
        ...base,
        request: dispatchRequest(),
        token,
        secret: SECRET,
        nowMs: Date.parse(base.wait.expiresAt),
      })
    ).toEqual({ ok: false, reason: 'wait_expired' })
    expect(
      verifyOperationProofForDispatch({
        ...base,
        operation: { ...base.operation, status: 'dispatching' },
        request: dispatchRequest(),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'operation_not_ready' })
    // 评审 60：取消请求被接受后，即使 proof 本身尚未过期且签名正确，也必须拒绝签发与校验。
    const cancelRequested = { ...base.run, status: 'running' as const, cancelRequestedAt: new Date(NOW_MS - 500).toISOString() }
    expect(
      verifyOperationProofForDispatch({
        ...base,
        run: cancelRequested,
        request: dispatchRequest(),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'run_cancelled' })
    expect(issueOperationProofForApprovedOperation({ ...base, run: cancelRequested, secret: SECRET, nowMs: NOW_MS, ttlMinutes: 10 })).toEqual({
      ok: false,
      reason: 'run_cancelled',
    })
    expect(
      verifyOperationProofForDispatch({
        ...base,
        run: { ...base.run, status: 'cancelled' },
        request: dispatchRequest(),
        token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'run_cancelled' })
    // 断言无副作用：eligible 校验不修改记录。
    expect(verifyOperationProofForDispatch({ ...base, request: dispatchRequest(), token, secret: SECRET, nowMs: NOW_MS })).toMatchObject({
      ok: true,
    })
  })
})

describe('runTool v2 proof gate and actor/decidedBy separation', () => {
  const manifest = {
    name: 'device.command',
    version: '1.0.0',
    title: 'Governed device command',
    description: 'Run a governed device command.',
    domain: 'device',
    kind: 'business.command',
    granularity: 'C3',
    riskLevel: 'R3',
    executionPlane: 'backend',
    reversibility: 'compensatable',
    permissions: ['device:command'],
    inputSchema: { type: 'object', required: ['sn', 'level'], properties: { sn: { type: 'string' }, level: { type: 'string' } } },
    outputSchema: { type: 'object' },
    semantics: { effect: 'run command' },
    confirmation: { required: true, ttlSeconds: 120 },
    idempotency: { required: true },
    timeoutMs: 15000,
    retry: { maxAttempts: 0 },
    audit: { logInput: false },
  } as unknown as ToolManifest
  const bindingSpec: Binding = {
    tool: 'device.command',
    request: { type: 'http', method: 'POST', path: '/api/device/command', body: { sn: '$.sn', level: '$.level' } },
  }

  function context(
    actorId: string,
    requests: TransportRequest[],
    audit = new MemoryAuditSink(),
    options: { secret?: string | undefined } = {}
  ): RuntimeContext {
    const transport: Transport = {
      async request(request) {
        requests.push(request)
        return { status: 200, data: { ok: true } }
      },
    }
    return {
      registry: new ToolRegistry().register({ manifest, binding: bindingSpec }),
      transport,
      audit,
      actor: { id: actorId, name: actorId, permissions: ['device:command'] },
      task: { id: 'run_a', status: 'Running', granularity: 'C3' },
      now: () => NOW_MS,
      ...('secret' in options ? (options.secret === undefined ? {} : { confirmationSecret: options.secret }) : { confirmationSecret: SECRET }),
    }
  }

  it('accepts a v2 proof only for the decision actor and original args digest, and never logs token/secret', async () => {
    const base = records()
    const issued = issueOperationProofForApprovedOperation({
      ...base,
      secret: SECRET,
      nowMs: NOW_MS,
      ttlMinutes: 10,
    })
    if (!issued.ok) throw new Error('unreachable')
    const { token, binding: proofBinding } = issued
    const requests: TransportRequest[] = []
    const audit = new MemoryAuditSink()
    const call = { tool: 'device.command', args: ARGS, idempotencyKey: 'op_a', operationProof: token, operationProofBinding: proofBinding }
    const ok = await runTool(context('approver_a', requests, audit), call)
    expect(ok.ok).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.headers?.['idempotency-key']).toBe('op_a')
    expect(audit.all().every((entry) => entry.actorId === 'approver_a' && entry.taskId === 'run_a')).toBe(true)
    const auditText = JSON.stringify(audit.all())
    expect(auditText).not.toContain(token)
    expect(auditText).not.toContain(SECRET)

    const wrongActor = await runTool(context('owner_a', requests), call)
    expect(wrongActor.ok).toBe(false)
    if (wrongActor.ok) throw new Error('unreachable')
    expect(wrongActor.code).toBe('CONFIRMATION_INVALID')
    expect(wrongActor.reason).toBe('CONFIRMATION_PROOF_ACTOR_MISMATCH')

    const wrongArgs = await runTool(context('approver_a', requests), { ...call, args: { sn: 'SN-2', level: 'high' } })
    expect(wrongArgs.ok).toBe(false)
    if (wrongArgs.ok) throw new Error('unreachable')
    expect(wrongArgs.reason).toBe('CONFIRMATION_PROOF_ARGS')
  })

  it('fails closed with explicit codes when proof pieces/secret are missing or the proof is expired', async () => {
    const base = records()
    const issued = issueOperationProofForApprovedOperation({ ...base, secret: SECRET, nowMs: NOW_MS, ttlMinutes: 10 })
    if (!issued.ok) throw new Error('unreachable')
    const requests: TransportRequest[] = []
    const call = {
      tool: 'device.command',
      args: ARGS,
      idempotencyKey: 'op_a',
      operationProof: issued.token,
      operationProofBinding: issued.binding,
    }

    const missingToken = await runTool(context('approver_a', requests), { ...call, operationProof: undefined })
    expect(missingToken).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED', reason: 'CONFIRMATION_PROOF_REQUIRED' })
    const missingBinding = await runTool(context('approver_a', requests), { ...call, operationProofBinding: undefined })
    expect(missingBinding).toMatchObject({ ok: false, code: 'CONFIRMATION_INVALID', reason: 'CONFIRMATION_PROOF_BINDING_MISSING' })
    const missingSecret = await runTool(context('approver_a', requests, new MemoryAuditSink(), { secret: '' }), call)
    expect(missingSecret).toMatchObject({ ok: false, code: 'CONFIRMATION_INVALID', reason: 'CONFIRMATION_SECRET_MISSING' })
    const expiredToken = signOperationProof({ ...issued.binding, exp: Math.floor(NOW_MS / 60_000) }, SECRET)
    const expired = await runTool(context('approver_a', requests), {
      ...call,
      operationProof: expiredToken,
      operationProofBinding: { ...issued.binding, exp: Math.floor(NOW_MS / 60_000) },
    })
    expect(expired).toMatchObject({ ok: false, code: 'CONFIRMATION_EXPIRED', reason: 'CONFIRMATION_PROOF_EXPIRED' })
    expect(requests).toHaveLength(0)

    // 旧 v1 路径保持原样（未提供任何 v2 字段）；已有 confirmation-gate.test.ts 覆盖完整矩阵。
    const legacySecret = await runTool(context('approver_a', requests), { tool: 'device.command', args: ARGS, idempotencyKey: 'op_a' })
    expect(legacySecret).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED', reason: 'CONFIRMATION_TOKEN_REQUIRED' })
  })
})
