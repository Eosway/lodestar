import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { acquireDatabaseLock, DatabaseLockedError, lockPathFor } from '../../src/db-lock.js'
import { openRuntimeStore } from '../../src/store/index.js'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-lock-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('database lock', () => {
  it('refuses a second claim naming the holder pid and lock path, keeps the holder lock intact, and recovers after release or close', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    const first = acquireDatabaseLock(dbPath)
    let failure: unknown
    try {
      acquireDatabaseLock(dbPath)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(DatabaseLockedError)
    expect((failure as Error).message).toContain(String(process.pid))
    expect((failure as Error).message).toContain(lockPath)
    expect((failure as DatabaseLockedError).pid).toBe(process.pid)
    expect(existsSync(lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid })
    first.release()
    expect(existsSync(lockPath)).toBe(false)
    const again = acquireDatabaseLock(dbPath)
    again.release()

    const store = openRuntimeStore(dbPath)
    try {
      expect(() => openRuntimeStore(dbPath)).toThrow(DatabaseLockedError)
      expect(existsSync(lockPath)).toBe(true)
    } finally {
      store.close()
    }
    expect(existsSync(lockPath)).toBe(false)
    const reopened = openRuntimeStore(dbPath)
    reopened.close()
  })

  it('takes over a stale same-host lock with one warning but refuses unreadable or foreign-host locks without touching them', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    const stale = JSON.stringify({ pid: 999_999, hostname: 'host-a', startedAt: '2026-01-01T00:00:00.000Z' })
    writeFileSync(lockPath, stale)
    const warnings: Array<{ fields: Record<string, unknown> | undefined; message: string }> = []
    const lock = acquireDatabaseLock(dbPath, {
      hostname: 'host-a',
      isAlive: () => false,
      logger: {
        warn(fields, message) {
          warnings.push({ fields, message })
        },
      },
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.fields).toMatchObject({ pid: 999_999, lockPath })
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid, hostname: 'host-a' })
    lock.release()

    writeFileSync(lockPath, '{ this is not json')
    expect(() => acquireDatabaseLock(dbPath)).toThrow(DatabaseLockedError)
    expect(readFileSync(lockPath, 'utf8')).toBe('{ this is not json')

    const foreign = JSON.stringify({ pid: 42, hostname: 'other-box', startedAt: '2026-01-01T00:00:00.000Z' })
    writeFileSync(lockPath, foreign)
    expect(() => acquireDatabaseLock(dbPath, { hostname: 'this-box', isAlive: () => false })).toThrow(DatabaseLockedError)
    expect(readFileSync(lockPath, 'utf8')).toBe(foreign)
  })
})
