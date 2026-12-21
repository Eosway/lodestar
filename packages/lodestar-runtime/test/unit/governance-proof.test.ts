import { describe, expect, it } from 'vitest'

import {
  OPERATION_PROOF_VERSION,
  confirmationArgsDigest,
  confirmationExpiry,
  issueOperationProofForApprovedOperation,
  signOperationProof,
  verifyOperationProof,
  verifyOperationProofForDispatch,
  type ApprovedOperationRecords,
  type OperationDispatchRequest,
  type OperationProofBinding,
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

describe('operation proof signing and verification', () => {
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
})

describe('host dispatch proof qualification', () => {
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
})
