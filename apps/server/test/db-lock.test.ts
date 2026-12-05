import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { acquireDatabaseLock, DatabaseLockedError, lockPathFor, type DbLockLogger } from '../src/db-lock.js'
import { SqliteRunStore } from '../src/store/index.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-lock-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 捕获 warn：接管陈旧锁必须留痕。 */
function capturingLogger(): DbLockLogger & { warnings: Array<{ fields: Record<string, unknown> | undefined; message: string }> } {
  const warnings: Array<{ fields: Record<string, unknown> | undefined; message: string }> = []
  return {
    warnings,
    warn(fields: Record<string, unknown>, message: string) {
      warnings.push({ fields, message })
    },
  }
}

describe('database lock: claim at startup and refuse when the claim fails', () => {
  it('a second claim on the same database fails, naming the holder pid and lock file, and succeeds after release', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const first = acquireDatabaseLock(dbPath)

    let failure: unknown
    try {
      acquireDatabaseLock(dbPath)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(DatabaseLockedError)
    const message = (failure as Error).message
    // 运维要能直接照着这两条信息动手：谁占着、锁文件在哪。
    expect(message).toContain(String(process.pid))
    expect(message).toContain(lockPathFor(dbPath))
    expect((failure as DatabaseLockedError).pid).toBe(process.pid)

    first.release()
    // 锁文件没了，同一路径可以重新抢。
    expect(existsSync(lockPathFor(dbPath))).toBe(false)
    const again = acquireDatabaseLock(dbPath)
    again.release()
  })

  it('a stale lock whose pid is gone is taken over with a single warning', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999, hostname: 'host-a', startedAt: '2026-01-01T00:00:00.000Z' }))

    const logger = capturingLogger()
    const lock = acquireDatabaseLock(dbPath, { hostname: 'host-a', isAlive: () => false, logger })

    expect(logger.warnings).toHaveLength(1)
    expect(logger.warnings[0]?.message).toContain('接管陈旧锁')
    expect(logger.warnings[0]?.fields).toMatchObject({ pid: 999_999, lockPath })
    // 接管之后锁归我们：内容是本进程。
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid, hostname: 'host-a' })

    lock.release()
  })

  it('an unreadable lock file refuses startup and is left in place, since it may belong to another machine on a shared disk', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    writeFileSync(lockPath, '{ this is not json')

    expect(() => acquireDatabaseLock(dbPath)).toThrow(DatabaseLockedError)
    expect(() => acquireDatabaseLock(dbPath)).toThrow(/读不懂/)
    expect(existsSync(lockPath)).toBe(true)
  })

  it('a lock from another host refuses startup and is never taken over', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    writeFileSync(lockPath, JSON.stringify({ pid: 42, hostname: 'other-box', startedAt: '2026-01-01T00:00:00.000Z' }))

    expect(() => acquireDatabaseLock(dbPath, { hostname: 'this-box', isAlive: () => false })).toThrow(/另一台机器/)
    // 即使 pid 判死也不能接管：那台机器上的进程还可能在写。
    expect(existsSync(lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: 42, hostname: 'other-box' })
  })

  it('two different databases claim their own locks without interfering', () => {
    const dir = tempDir()
    const a = acquireDatabaseLock(join(dir, 'a.db'))
    const b = acquireDatabaseLock(join(dir, 'b.db'))

    expect(a.path).not.toBe(b.path)
    expect(existsSync(a.path)).toBe(true)
    expect(existsSync(b.path)).toBe(true)

    a.release()
    b.release()
  })

  it('only the lock we created is removed, so a later holder keeps its lock when an earlier holder releases', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    const first = acquireDatabaseLock(dbPath)
    first.release()

    const second = acquireDatabaseLock(dbPath)
    // 前任再 release 一次（幂等路径）：它已经不持锁，不许动别人的文件。
    first.release()
    expect(existsSync(lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid })

    second.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  it('when the lock file was deleted and rebuilt by another instance, our release leaves the new lock alone', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    const logger = capturingLogger()
    const mine = acquireDatabaseLock(dbPath, { logger })

    // 复刻 R26 探针：照报错文案教的做法「先删锁文件」→ 另一个实例写入自己的锁。
    rmSync(lockPath)
    const theirs = { pid: 424242, hostname: process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? 'other', startedAt: '2026-12-05T00:00:00.000Z' }
    writeFileSync(lockPath, JSON.stringify(theirs))

    mine.release()

    // 我们持过锁，但文件里已经不是我们写的那份：留着，不静默清掉别人的锁。
    expect(existsSync(lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(theirs)
    expect(logger.warnings.map((entry) => entry.message).join('\n')).toContain('保留不删')
    expect(logger.warnings.at(-1)?.fields).toMatchObject({ pid: theirs.pid, lockPath })
  })

  it('releasing an unreadable lock keeps the file, matching the acquire rule that refuses to read it', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    const logger = capturingLogger()
    const lock = acquireDatabaseLock(dbPath, { logger })

    // 持锁期间文件被写坏（另一个工具、半截写入、共享盘）。
    writeFileSync(lockPath, '{ half written')
    lock.release()

    // 不能替它判断「没人用」：既不删，也要说一声。
    expect(existsSync(lockPath)).toBe(true)
    expect(readFileSync(lockPath, 'utf8')).toBe('{ half written')
    expect(logger.warnings.map((entry) => entry.message).join('\n')).toContain('读不懂')
    expect(logger.warnings.at(-1)?.message).toContain('保留不删')
  })

  it('a failed claim leaves the holder lock file untouched: refusing is not cleaning up', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    const first = acquireDatabaseLock(dbPath)
    const held = readFileSync(lockPath, 'utf8')

    expect(() => acquireDatabaseLock(dbPath)).toThrow(/已被进程/)
    // 失败分支不许「顺手把锁删了」——那等于替持锁者判死。
    expect(existsSync(lockPath)).toBe(true)
    expect(readFileSync(lockPath, 'utf8')).toBe(held)

    first.release()
  })

  it('stale takeover is atomic: no .stale file remains and the lock names this process', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999, hostname: 'host-a', startedAt: '2026-01-01T00:00:00.000Z' }))

    const logger = capturingLogger()
    const lock = acquireDatabaseLock(dbPath, { hostname: 'host-a', isAlive: () => false, logger })

    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: process.pid, hostname: 'host-a' })
    // 接管用的 parking 文件必须被清掉，不能留一堆 `.stale.<pid>`。
    expect(readdirSync(dir).filter((name) => name.includes('.stale.'))).toEqual([])
    expect(logger.warnings.map((entry) => entry.message).join('\n')).toContain('接管陈旧锁')

    lock.release()
  })

  it('when takeover finds the lock replaced by someone else it restores the file and refuses, without overwriting or deleting', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    const theirs = { pid: 4242, hostname: 'host-a', startedAt: '2026-12-05T00:00:00.000Z' }
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999, hostname: 'host-a', startedAt: '2026-01-01T00:00:00.000Z' }))

    const logger = capturingLogger()
    // `isAlive` 只是同步点：在被判定为「陈旧」之后、rename 之前，另一个实例抢先写了自己的锁。
    const isAlive = (): boolean => {
      writeFileSync(lockPath, JSON.stringify(theirs))
      return false
    }

    expect(() => acquireDatabaseLock(dbPath, { hostname: 'host-a', isAlive, logger })).toThrow(/刚被另一个进程抢走/)

    // 结果必须是「锁文件还在正常位置、内容是别人的」——否则另一个实例会以为锁还在而实际被我们拿走。
    expect(existsSync(lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(theirs)
    expect(readdirSync(dir).filter((name) => name.includes('.stale.'))).toEqual([])
    expect(logger.warnings.map((entry) => entry.message).join('\n')).toContain('放回原位')
  })

  it('SqliteRunStore claims the lock by default: a second instance is refused until the first closes', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const first = new SqliteRunStore(dbPath)

    expect(() => new SqliteRunStore(dbPath)).toThrow(/已被进程/)
    first.close()

    const again = new SqliteRunStore(dbPath)
    again.close()
  })

  it('an explicit lock: false opts out so in-memory wiring and some tests can open the same database side by side', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const first = new SqliteRunStore(dbPath, { lock: false })
    const second = new SqliteRunStore(dbPath, { lock: false })
    first.close()
    second.close()
    expect(existsSync(lockPathFor(dbPath))).toBe(false)
  })
})
