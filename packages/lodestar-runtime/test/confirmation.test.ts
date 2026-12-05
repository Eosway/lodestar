import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { hashInput } from '../src/audit.js'
import {
  confirmationArgsDigest,
  confirmationExpiry,
  confirmationSecretProblem,
  confirmationSecretState,
  CONFIRMATION_SECRET_MAX_BYTES,
  normalizeConfirmationSecret,
  signConfirmation,
  verifyConfirmation,
  type ConfirmationBinding,
  type ConfirmationPayload,
} from '../src/confirmation.js'

const SECRET = 'unit-test-secret'

const payload: ConfirmationPayload = {
  runId: 'run-1',
  stepIndex: 3,
  toolName: 'alarm.close',
  argsHash: 'deadbeef',
  actorId: 'u1',
  exp: 100,
}

const binding: ConfirmationBinding = {
  runId: 'run-1',
  stepIndex: 3,
  toolName: 'alarm.close',
  argsHash: 'deadbeef',
  actorId: 'u1',
}

describe('signConfirmation / verifyConfirmation', () => {
  it('verifies with the same payload and secret, and reads the payload back unchanged', () => {
    const verdict = verifyConfirmation(signConfirmation(payload, SECRET), binding, SECRET, 99)

    expect(verdict.ok).toBe(true)
    if (verdict.ok) expect(verdict.payload).toEqual(payload)
  })

  it('the token shape is fixed: base64url payload and base64url signature, two segments', () => {
    const parts = signConfirmation(payload, SECRET).split('.')

    expect(parts).toHaveLength(2)
    for (const part of parts) expect(part).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('the same payload always signs to the same token: pure function, no clock and no randomness', () => {
    expect(signConfirmation(payload, SECRET)).toBe(signConfirmation(payload, SECRET))
  })

  it('changing a single byte of argsHash fails verification', () => {
    const token = signConfirmation(payload, SECRET)
    const verdict = verifyConfirmation(token, { ...binding, argsHash: 'deadbeee' }, SECRET, 99)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('ARGS')
  })

  it('an expired token fails, distinguishably from a mismatch', () => {
    const token = signConfirmation(payload, SECRET)
    const verdict = verifyConfirmation(token, binding, SECRET, 100)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.kind).toBe('expired')
      if (verdict.kind === 'expired') expect(verdict.exp).toBe(100)
    }
  })

  it('still valid one minute before expiry', () => {
    expect(verifyConfirmation(signConfirmation(payload, SECRET), binding, SECRET, 99).ok).toBe(true)
  })

  it('a token for another actorId fails', () => {
    const verdict = verifyConfirmation(signConfirmation(payload, SECRET), { ...binding, actorId: 'u2' }, SECRET, 99)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('BINDING')
  })

  it('any mismatch in runId / stepIndex / toolName counts as a binding mismatch', () => {
    const token = signConfirmation(payload, SECRET)

    for (const patch of [{ runId: 'run-2' }, { stepIndex: 4 }, { toolName: 'alarm.dispatch' }] as const) {
      const verdict = verifyConfirmation(token, { ...binding, ...patch }, SECRET, 99)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('BINDING')
    }
  })

  it('a wrong secret fails and is classified as a signature mismatch, not an expiry', () => {
    // 密钥不对时连「令牌是否过期」都不该采信：先判签名。
    const token = signConfirmation({ ...payload, exp: 0 }, SECRET)
    const verdict = verifyConfirmation(token, binding, 'another-secret', 999)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.kind).toBe('invalid')
      if (verdict.kind === 'invalid') expect(verdict.reason).toBe('SIGNATURE')
    }
  })

  it('a token whose payload was altered fails', () => {
    const [encoded, signature] = signConfirmation(payload, SECRET).split('.')
    const forged = Buffer.from(JSON.stringify({ v: 1, ...payload, exp: 9_999 }), 'utf8').toString('base64url')

    const verdict = verifyConfirmation(`${forged}.${signature}`, binding, SECRET, 99)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('SIGNATURE')
    // 顺带钉住：原载荷本身没被动过。
    expect(verifyConfirmation(`${encoded}.${signature}`, binding, SECRET, 99).ok).toBe(true)
  })

  it('a token with the wrong shape is always MALFORMED', () => {
    for (const token of ['', 'no-dot', 'a.b.c', 'onlypayload.', '.onlysignature', 'eyJ2IjoyfQ.AAAA']) {
      const verdict = verifyConfirmation(token, binding, SECRET, 0)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('MALFORMED')
    }
  })

  it('an over-long token is rejected without running HMAC', () => {
    const verdict = verifyConfirmation('a'.repeat(2049), binding, SECRET, 0)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('MALFORMED')
  })
})

describe('confirmationSecretProblem', () => {
  it('an unset or blank secret is a problem, and the message says it will never pass silently', () => {
    expect(confirmationSecretProblem(undefined)).toContain('一律按验签失败处理')
    expect(confirmationSecretProblem('   ')).toContain('一律按验签失败处理')
    expect(confirmationSecretProblem('')).toContain('一律按验签失败处理')
  })

  it('a secret of normal length is fine', () => {
    expect(confirmationSecretProblem(SECRET)).toBeUndefined()
    expect(confirmationSecretProblem('x'.repeat(64))).toBeUndefined()
  })

  it('a secret over 64 bytes reports a length problem', () => {
    expect(confirmationSecretProblem('x'.repeat(65))).toContain('超过上限 64 字节')
  })

  it('counts bytes rather than characters: 32 CJK characters are 96 bytes', () => {
    expect(confirmationSecretProblem('密'.repeat(32))).toContain('超过上限 64 字节')
  })

  it('the startup log has only two states, configured or not; length is not judged at that layer', () => {
    expect(CONFIRMATION_SECRET_MAX_BYTES).toBe(64)
    expect(confirmationSecretState(undefined)).toBe('missing-or-invalid')
    expect(confirmationSecretState('   ')).toBe('missing-or-invalid')
    expect(confirmationSecretState(SECRET)).toBe('configured')
    expect(confirmationSecretState('x'.repeat(CONFIRMATION_SECRET_MAX_BYTES))).toBe('configured')
    // 超长是解析期的事（`readSettings` 直接抛 `EnvError`），到不了打日志这一步：
    // 这里如实返回「配了」，不伪造一个真实路径不可达的分类。
    expect(confirmationSecretState('x'.repeat(CONFIRMATION_SECRET_MAX_BYTES + 1))).toBe('configured')
    expect(confirmationSecretState('密'.repeat(32))).toBe('configured')
  })

  it('blank secrets normalize: an empty string and pure whitespace both mean unset, and trimming makes both sides the same key', () => {
    expect(normalizeConfirmationSecret('')).toBeUndefined()
    expect(normalizeConfirmationSecret('   ')).toBeUndefined()
    expect(normalizeConfirmationSecret(undefined)).toBeUndefined()
    expect(normalizeConfirmationSecret(' abc ')).toBe('abc')
  })

  it('a blank secret neither signs nor verifies: it never mints a token anyone could mint', () => {
    expect(() => signConfirmation(payload, '')).toThrow('确认密钥为空')
    expect(() => signConfirmation(payload, '   ')).toThrow('确认密钥为空')
    expect(() => verifyConfirmation(signConfirmation(payload, SECRET), binding, '', 99)).toThrow('确认密钥为空')
  })

  it('a token signed with a padded secret verifies with the trimmed one', () => {
    const token = signConfirmation(payload, '  spaced-secret  ')

    expect(verifyConfirmation(token, binding, 'spaced-secret', 99).ok).toBe(true)
  })
})

describe('confirmationExpiry: exp at the moment of minting', () => {
  // 令牌的有效期判据是 `nowMinutes < exp`（分钟级）。铸牌若按 `floor(now/60_000) + ttl`
  // 算，在分钟末尾铸出的牌只剩「当前分钟剩下的那点时间」，可能一出生就过期。
  const MINUTE = 60_000

  it('a token minted at the end of a minute is not born expired: a 1-minute token minted at 59.9s still verifies 10ms later', () => {
    const now = 10 * MINUTE + 59_900
    const exp = confirmationExpiry(now, 1)
    const token = signConfirmation({ ...payload, exp }, SECRET)

    const atMint = verifyConfirmation(token, binding, SECRET, Math.floor(now / MINUTE))
    expect(atMint.ok).toBe(true)
    // 老公式在这里会红：`floor(now/MINUTE) + 1` 只到下一分钟，100ms 后就越界。
    const justAfter = verifyConfirmation(token, binding, SECRET, Math.floor((now + 100) / MINUTE))
    expect(justAfter.ok).toBe(true)
  })

  it('valid for at least ttlMinutes: it verifies 1ms before expiry and is expired a full minute after', () => {
    for (const ttlMinutes of [1, 2, 3]) {
      for (const offset of [0, 1, 30_000, 59_999]) {
        const now = 7 * MINUTE + offset
        const exp = confirmationExpiry(now, ttlMinutes)
        const token = signConfirmation({ ...payload, exp }, SECRET)

        const lastMoment = verifyConfirmation(token, binding, SECRET, Math.floor((now + ttlMinutes * MINUTE - 1) / MINUTE))
        expect(lastMoment.ok).toBe(true)

        const tooLate = verifyConfirmation(token, binding, SECRET, Math.floor((now + ttlMinutes * MINUTE + MINUTE) / MINUTE))
        expect(tooLate).toMatchObject({ ok: false, kind: 'expired' })
      }
    }
  })

  it('never gives away more than a minute: exp exceeds the minute holding now + ttl by at most one', () => {
    for (const offset of [0, 1, 30_000, 59_999]) {
      const now = 3 * MINUTE + offset
      const exp = confirmationExpiry(now, 2)

      expect(exp).toBeLessThanOrEqual(Math.floor((now + 2 * MINUTE) / MINUTE) + 1)
      expect(exp).toBeGreaterThanOrEqual(Math.ceil((now + 2 * MINUTE) / MINUTE))
    }
  })
})

describe('confirmationArgsDigest: the argument digest a token binds to', () => {
  // 补评在 42,497 个样本、约 1 秒内撞出的这一对（审计指纹均为 7468d7ae）。
  const minted = { items: [{ alarmId: 'A001' }], handleResult: 'fixed', note: 'cwyo6jtyw4j' }
  const smuggled = { items: [{ alarmId: 'A001' }], handleResult: 'fixed', note: '4m3e13rs76m' }

  it('key order does not change the digest, array order does, and an undefined value counts as absent', () => {
    expect(confirmationArgsDigest({ a: 1, b: { c: 2, d: [3, 4] } })).toBe(confirmationArgsDigest({ b: { d: [3, 4], c: 2 }, a: 1 }))
    expect(confirmationArgsDigest([1, 2])).not.toBe(confirmationArgsDigest([2, 1]))
    expect(confirmationArgsDigest({ a: undefined, b: 1 })).toBe(confirmationArgsDigest({ b: 1 }))
  })

  it('H1 regression: two argument sets whose audit fingerprints collide must still digest differently', () => {
    // decision 44 的 H1：FNV-1a 32 位在模型可控入参上约 1 秒就能撞出一对。
    expect(hashInput(minted)).toBe(hashInput(smuggled))
    expect(confirmationArgsDigest(minted)).not.toBe(confirmationArgsDigest(smuggled))
  })

  it('H1 regression: a token minted for A cannot authorize B even when both audit fingerprints match', () => {
    const digest = (args: unknown): ConfirmationBinding => ({
      runId: 'run-1',
      stepIndex: 3,
      toolName: 'alarm.close',
      argsHash: confirmationArgsDigest(args),
      actorId: 'u1',
    })
    const token = signConfirmation({ ...digest(minted), exp: 100 }, SECRET)

    expect(verifyConfirmation(token, digest(minted), SECRET, 99).ok).toBe(true)
    expect(verifyConfirmation(token, digest(smuggled), SECRET, 99)).toEqual({
      ok: false,
      kind: 'invalid',
      reason: 'ARGS',
    })
  })
})

describe('verifyConfirmation: the structural guards must actually block', () => {
  it('length limit: a structurally valid token over 2048 characters is still rejected as MALFORMED', () => {
    const longActor = 'u'.repeat(1500)
    const token = signConfirmation({ ...payload, actorId: longActor }, SECRET)

    expect(token.length).toBeGreaterThan(2048)
    expect(verifyConfirmation(token, { ...binding, actorId: longActor }, SECRET, 99)).toEqual({
      ok: false,
      kind: 'invalid',
      reason: 'MALFORMED',
    })
  })

  it('a payload version other than 1 is rejected as MALFORMED even though the signature is valid', () => {
    const text = JSON.stringify({
      v: 2,
      runId: 'run-1',
      stepIndex: 3,
      toolName: 'alarm.close',
      argsHash: 'deadbeef',
      actorId: 'u1',
      exp: 100,
    })
    const signature = createHmac('sha256', SECRET).update(text, 'utf8').digest('base64url')
    const token = `${Buffer.from(text, 'utf8').toString('base64url')}.${signature}`

    expect(verifyConfirmation(token, binding, SECRET, 99)).toEqual({ ok: false, kind: 'invalid', reason: 'MALFORMED' })
  })
})
