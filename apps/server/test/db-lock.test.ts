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

describe('库锁：启动即抢占，抢不到就拒绝', () => {
  it('同一个库第二次抢占失败：消息点名占用者 pid 与锁文件；释放后可以再抢', () => {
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

  it('陈旧锁（pid 已不在）→ 接管，并留一条 warn', () => {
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

  it('锁文件读不懂 → 拒绝启动，且不删它（可能是共享盘上另一台机器的）', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    writeFileSync(lockPath, '{ this is not json')

    expect(() => acquireDatabaseLock(dbPath)).toThrow(DatabaseLockedError)
    expect(() => acquireDatabaseLock(dbPath)).toThrow(/读不懂/)
    expect(existsSync(lockPath)).toBe(true)
  })

  it('异主机的锁 → 拒绝启动，绝不自动接管', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const lockPath = lockPathFor(dbPath)
    writeFileSync(lockPath, JSON.stringify({ pid: 42, hostname: 'other-box', startedAt: '2026-01-01T00:00:00.000Z' }))

    expect(() => acquireDatabaseLock(dbPath, { hostname: 'this-box', isAlive: () => false })).toThrow(/另一台机器/)
    // 即使 pid 判死也不能接管：那台机器上的进程还可能在写。
    expect(existsSync(lockPath)).toBe(true)
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: 42, hostname: 'other-box' })
  })

  it('两个不同的库各抢各的锁，互不串台', () => {
    const dir = tempDir()
    const a = acquireDatabaseLock(join(dir, 'a.db'))
    const b = acquireDatabaseLock(join(dir, 'b.db'))

    expect(a.path).not.toBe(b.path)
    expect(existsSync(a.path)).toBe(true)
    expect(existsSync(b.path)).toBe(true)

    a.release()
    b.release()
  })

  it('只删自己创的锁：后一个持有者的锁不能被前任的 release 删掉', () => {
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

  it('锁文件被人删掉又被另一个实例重建：我们 release 时不能删别人的锁', () => {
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

  it('读不懂的锁被释放时保留（与 acquire「读不懂就拒绝」同一口径）', () => {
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

  it('抢锁失败时不动持锁者的锁文件（拒绝不是清理）', () => {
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

  it('陈旧锁接管是原子的：接管后没有 .stale 残留，锁内容是本进程', () => {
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

  it('接管时发现锁已被别人换成新的：放回原位并拒绝，不覆盖也不删', () => {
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

  it('SqliteRunStore 默认抢锁：第二个实例开同一个库被拒绝，第一个 close 后才能再开', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const first = new SqliteRunStore(dbPath)

    expect(() => new SqliteRunStore(dbPath)).toThrow(/已被进程/)
    first.close()

    const again = new SqliteRunStore(dbPath)
    again.close()
  })

  it('显式 `lock: false` 不参与：内存装配与部分测试要能并排开同一个库', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'runs.db')
    const first = new SqliteRunStore(dbPath, { lock: false })
    const second = new SqliteRunStore(dbPath, { lock: false })
    first.close()
    second.close()
    expect(existsSync(lockPathFor(dbPath))).toBe(false)
  })
})
