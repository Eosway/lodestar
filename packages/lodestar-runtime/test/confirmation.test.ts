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
    expect(confirmationSecretProblem('')).toContain('一律按验签失败处理')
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

  it('启动日志的状态分类只有两种：配了 / 没配；超长与否不在这一层判断', () => {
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

  it('空密钥归一化：空串与纯空白等同未配置，两侧 trim 后是同一把钥匙', () => {
    expect(normalizeConfirmationSecret('')).toBeUndefined()
    expect(normalizeConfirmationSecret('   ')).toBeUndefined()
    expect(normalizeConfirmationSecret(undefined)).toBeUndefined()
    expect(normalizeConfirmationSecret(' abc ')).toBe('abc')
  })

  it('空密钥既不签也不验：不会悄悄铸出一枚人人可铸的令牌', () => {
    expect(() => signConfirmation(payload, '')).toThrow('确认密钥为空')
    expect(() => signConfirmation(payload, '   ')).toThrow('确认密钥为空')
    expect(() => verifyConfirmation(signConfirmation(payload, SECRET), binding, '', 99)).toThrow('确认密钥为空')
  })

  it('带空格的密钥签出的牌，用去掉空格的那把也能验过', () => {
    const token = signConfirmation(payload, '  spaced-secret  ')

    expect(verifyConfirmation(token, binding, 'spaced-secret', 99).ok).toBe(true)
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

describe('confirmationArgsDigest：令牌绑定的参数摘要', () => {
  // 补评在 42,497 个样本、约 1 秒内撞出的这一对（审计指纹均为 7468d7ae）。
  const minted = { items: [{ alarmId: 'A001' }], handleResult: 'fixed', note: 'cwyo6jtyw4j' }
  const smuggled = { items: [{ alarmId: 'A001' }], handleResult: 'fixed', note: '4m3e13rs76m' }

  it('键序不影响摘要，数组顺序影响摘要，undefined 值等同于不存在', () => {
    expect(confirmationArgsDigest({ a: 1, b: { c: 2, d: [3, 4] } })).toBe(confirmationArgsDigest({ b: { d: [3, 4], c: 2 }, a: 1 }))
    expect(confirmationArgsDigest([1, 2])).not.toBe(confirmationArgsDigest([2, 1]))
    expect(confirmationArgsDigest({ a: undefined, b: 1 })).toBe(confirmationArgsDigest({ b: 1 }))
  })

  it('H1 回归：审计指纹撞成同一字节的一对参数，确认摘要必须不同', () => {
    // decision 44 的 H1：FNV-1a 32 位在模型可控入参上约 1 秒就能撞出一对。
    expect(hashInput(minted)).toBe(hashInput(smuggled))
    expect(confirmationArgsDigest(minted)).not.toBe(confirmationArgsDigest(smuggled))
  })

  it('H1 回归：用 A 铸的牌不能拿去调用 B——即使两者的审计指纹相同', () => {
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

describe('verifyConfirmation：结构守卫必须真的拦住', () => {
  it('长度上限：结构完全合法但超过 2048 字符的令牌仍按 MALFORMED 拒绝', () => {
    const longActor = 'u'.repeat(1500)
    const token = signConfirmation({ ...payload, actorId: longActor }, SECRET)

    expect(token.length).toBeGreaterThan(2048)
    expect(verifyConfirmation(token, { ...binding, actorId: longActor }, SECRET, 99)).toEqual({
      ok: false,
      kind: 'invalid',
      reason: 'MALFORMED',
    })
  })

  it('载荷版本不是 1 时按 MALFORMED 拒绝（签名本身是对的）', () => {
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
