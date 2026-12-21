import { describe, expect, it } from 'vitest'

import { FETCH_BLOCKED_PORTS, findSafeLoopbackPort, isFetchBlockedPort, SAFE_LOOPBACK_HOST } from '../support/integration/safe-loopback.js'

describe('integration safe loopback ports', () => {
  it('classifies WHATWG fetch blocked ports and invalid port values', () => {
    expect(SAFE_LOOPBACK_HOST).toBe('127.0.0.1')
    expect(new Set(FETCH_BLOCKED_PORTS).size).toBe(FETCH_BLOCKED_PORTS.length)
    for (const port of FETCH_BLOCKED_PORTS) expect(isFetchBlockedPort(port)).toBe(true)
    for (const port of [1, 22, 6000, 6665, 6669, 10080]) expect(isFetchBlockedPort(port)).toBe(true)
    for (const port of [0, -1, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(isFetchBlockedPort(port)).toBe(true)
    for (const port of [3000, 8080, 65535]) expect(isFetchBlockedPort(port)).toBe(false)
  })

  it('returns fetch-safe loopback ports and gives different ports on consecutive calls', async () => {
    const first = await findSafeLoopbackPort()
    const second = await findSafeLoopbackPort()
    expect(Number.isInteger(first)).toBe(true)
    expect(Number.isInteger(second)).toBe(true)
    expect(first).toBeGreaterThan(0)
    expect(first).toBeLessThanOrEqual(65535)
    expect(isFetchBlockedPort(first)).toBe(false)
    expect(isFetchBlockedPort(second)).toBe(false)
    expect(second).not.toBe(first)
  })

  it('skips injected blocked candidates and throws instead of returning a blocked port when attempts are exhausted', async () => {
    const safe = await findSafeLoopbackPort({ ports: [6000, 6665] })
    expect(isFetchBlockedPort(safe)).toBe(false)
    expect(safe).not.toBe(6000)
    expect(safe).not.toBe(6665)
    await expect(findSafeLoopbackPort({ ports: [6000], maxAttempts: 1 })).rejects.toThrow(/fetch-safe 127\.0\.0\.1 loopback port/)
  })
})
