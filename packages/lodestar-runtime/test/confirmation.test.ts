import { describe, expect, it } from 'vitest'

import {
  confirmationExpiry,
  confirmationSecretProblem,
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
  it('同一份载荷与密钥验得过，且回读的载荷与原载荷一致', () => {
    const verdict = verifyConfirmation(signConfirmation(payload, SECRET), binding, SECRET, 99)

    expect(verdict.ok).toBe(true)
    if (verdict.ok) expect(verdict.payload).toEqual(payload)
  })

  it('令牌形状固定为 base64url.载荷 + base64url.签名 两段', () => {
    const parts = signConfirmation(payload, SECRET).split('.')

    expect(parts).toHaveLength(2)
    for (const part of parts) expect(part).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('同样载荷每次签出同一令牌（纯函数，不掺时钟与随机数）', () => {
    expect(signConfirmation(payload, SECRET)).toBe(signConfirmation(payload, SECRET))
  })

  it('argsHash 改一个字节即失败', () => {
    const token = signConfirmation(payload, SECRET)
    const verdict = verifyConfirmation(token, { ...binding, argsHash: 'deadbeee' }, SECRET, 99)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('ARGS')
  })

  it('过期失败，且与「不匹配」可区分', () => {
    const token = signConfirmation(payload, SECRET)
    const verdict = verifyConfirmation(token, binding, SECRET, 100)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.kind).toBe('expired')
      if (verdict.kind === 'expired') expect(verdict.exp).toBe(100)
    }
  })

  it('过期前一分钟仍然有效', () => {
    expect(verifyConfirmation(signConfirmation(payload, SECRET), binding, SECRET, 99).ok).toBe(true)
  })

  it('别人 actorId 的令牌失败', () => {
    const verdict = verifyConfirmation(signConfirmation(payload, SECRET), { ...binding, actorId: 'u2' }, SECRET, 99)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('BINDING')
  })

  it('runId / stepIndex / toolName 任一不符都算不匹配', () => {
    const token = signConfirmation(payload, SECRET)

    for (const patch of [{ runId: 'run-2' }, { stepIndex: 4 }, { toolName: 'alarm.dispatch' }] as const) {
      const verdict = verifyConfirmation(token, { ...binding, ...patch }, SECRET, 99)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('BINDING')
    }
  })

  it('错误密钥失败，并归到签名不符（不是过期）', () => {
    // 密钥不对时连「令牌是否过期」都不该采信：先判签名。
    const token = signConfirmation({ ...payload, exp: 0 }, SECRET)
    const verdict = verifyConfirmation(token, binding, 'another-secret', 999)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.kind).toBe('invalid')
      if (verdict.kind === 'invalid') expect(verdict.reason).toBe('SIGNATURE')
    }
  })

  it('改过载荷的令牌失败', () => {
    const [encoded, signature] = signConfirmation(payload, SECRET).split('.')
    const forged = Buffer.from(JSON.stringify({ v: 1, ...payload, exp: 9_999 }), 'utf8').toString('base64url')

    const verdict = verifyConfirmation(`${forged}.${signature}`, binding, SECRET, 99)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('SIGNATURE')
    // 顺带钉住：原载荷本身没被动过。
    expect(verifyConfirmation(`${encoded}.${signature}`, binding, SECRET, 99).ok).toBe(true)
  })

  it('形状不对的令牌一律 MALFORMED', () => {
    for (const token of ['', 'no-dot', 'a.b.c', 'onlypayload.', '.onlysignature', 'eyJ2IjoyfQ.AAAA']) {
      const verdict = verifyConfirmation(token, binding, SECRET, 0)
      expect(verdict.ok).toBe(false)
      if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('MALFORMED')
    }
  })

  it('超长令牌直接拒，不做 HMAC', () => {
    const verdict = verifyConfirmation('a'.repeat(2049), binding, SECRET, 0)

    expect(verdict.ok).toBe(false)
    if (!verdict.ok && verdict.kind === 'invalid') expect(verdict.reason).toBe('MALFORMED')
  })
})

describe('confirmationSecretProblem', () => {
  it('未配置或空白视为问题，且文案说明不会静默放行', () => {
    expect(confirmationSecretProblem(undefined)).toContain('一律按验签失败处理')
    expect(confirmationSecretProblem('   ')).toContain('一律按验签失败处理')
  })

  it('正常长度的密钥没有问题', () => {
    expect(confirmationSecretProblem(SECRET)).toBeUndefined()
    expect(confirmationSecretProblem('x'.repeat(64))).toBeUndefined()
  })

  it('超过 64 字节报长度问题', () => {
    expect(confirmationSecretProblem('x'.repeat(65))).toContain('超过上限 64 字节')
  })

  it('按字节算而不是按字符算：32 个中文字符是 96 字节', () => {
    expect(confirmationSecretProblem('密'.repeat(32))).toContain('超过上限 64 字节')
  })
})

describe('confirmationExpiry：铸牌时刻的 exp', () => {
  // 令牌的有效期判据是 `nowMinutes < exp`（分钟级）。铸牌若按 `floor(now/60_000) + ttl`
  // 算，在分钟末尾铸出的牌只剩「当前分钟剩下的那点时间」，可能一出生就过期。
  const MINUTE = 60_000

  it('分钟末尾铸牌不会一出生就过期：59.9 秒处铸的 1 分钟牌，10 毫秒后仍验得过', () => {
    const now = 10 * MINUTE + 59_900
    const exp = confirmationExpiry(now, 1)
    const token = signConfirmation({ ...payload, exp }, SECRET)

    const atMint = verifyConfirmation(token, binding, SECRET, Math.floor(now / MINUTE))
    expect(atMint.ok).toBe(true)
    // 老公式在这里会红：`floor(now/MINUTE) + 1` 只到下一分钟，100ms 后就越界。
    const justAfter = verifyConfirmation(token, binding, SECRET, Math.floor((now + 100) / MINUTE))
    expect(justAfter.ok).toBe(true)
  })

  it('至少在 ttlMinutes 内有效：到期前 1 毫秒仍验得过，超出整整一分钟后必过期', () => {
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

  it('不会白送超过一分钟：exp 最多比「now + ttl」所在的那一分钟大 1', () => {
    for (const offset of [0, 1, 30_000, 59_999]) {
      const now = 3 * MINUTE + offset
      const exp = confirmationExpiry(now, 2)

      expect(exp).toBeLessThanOrEqual(Math.floor((now + 2 * MINUTE) / MINUTE) + 1)
      expect(exp).toBeGreaterThanOrEqual(Math.ceil((now + 2 * MINUTE) / MINUTE))
    }
  })
})
