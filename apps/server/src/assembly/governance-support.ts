import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

import type { AuthorityPort } from '@eosway/lodestar-control'
import { lockPathFor } from '@eosway/lodestar-persistence/sqlite'

import type { GovernanceHost } from '../identity.js'

const OWNER_LIVENESS_TIMEOUT_MS = 100
export const ownerInstanceStates = new Map<string, 'active' | 'drained'>()

export interface OwnerInstanceTuple {
  readonly hostname: string
  readonly pid: number
  readonly nonce: string
}

export interface HeldDatabaseLock {
  readonly hostname: string
  readonly pid: number
  readonly startedAt: string
}

export type OwnerProbe = 'alive' | 'dead' | 'unknown'

export function parseOwnerInstanceId(value: string): OwnerInstanceTuple | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 3) return undefined
    const [hostname, pid, nonce] = parsed
    if (typeof hostname !== 'string' || hostname.length === 0) return undefined
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined
    if (typeof nonce !== 'string' || nonce.length === 0) return undefined
    return { hostname, pid, nonce }
  } catch {
    return undefined
  }
}

export function readHeldDatabaseLock(dbPath: string): HeldDatabaseLock | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPathFor(resolvePath(dbPath)), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const info = parsed as { readonly hostname?: unknown; readonly pid?: unknown; readonly startedAt?: unknown }
    if (typeof info.hostname !== 'string' || typeof info.pid !== 'number' || typeof info.startedAt !== 'string') return undefined
    return { hostname: info.hostname, pid: info.pid, startedAt: info.startedAt }
  } catch {
    return undefined
  }
}

export function sameDatabaseLock(left: HeldDatabaseLock, right: HeldDatabaseLock): boolean {
  return left.hostname === right.hostname && left.pid === right.pid && left.startedAt === right.startedAt
}

export async function probeProcess(pid: number): Promise<OwnerProbe> {
  try {
    await Promise.resolve().then(() => process.kill(pid, 0))
    return 'alive'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ESRCH') return 'dead'
    if (code === 'EPERM') return 'alive'
    return 'unknown'
  }
}

export async function probeProcessBounded(pid: number): Promise<OwnerProbe> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      probeProcess(pid),
      new Promise<OwnerProbe>((resolve) => {
        timer = setTimeout(() => resolve('unknown'), OWNER_LIVENESS_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const executionAuthorityFromHost = (host: GovernanceHost): import('@eosway/lodestar-control').RunExecutionAuthorityPort | undefined => {
  if (typeof host.authorizeRunExecution !== 'function') return undefined
  return {
    async authorizeRunExecution(input) {
      try {
        return await host.authorizeRunExecution!(input)
      } catch {
        return { outcome: 'unavailable', scope: input.scope, runId: input.runId, reason: 'authority-error' }
      }
    },
  }
}

export function boundedAuthority(authority: AuthorityPort, timeoutMs: number): AuthorityPort {
  return {
    async authorize(request) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const pending = Promise.resolve()
          .then(() => authority.authorize(request))
          .catch(() => ({ outcome: 'unverifiable' as const, reason: 'authority-failure' }))
        return await Promise.race([
          pending,
          new Promise<{ outcome: 'unverifiable'; reason: string }>((resolve) => {
            timer = setTimeout(() => resolve({ outcome: 'unverifiable', reason: 'authority-timeout' }), Math.max(1, timeoutMs))
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}
