import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { acquireDatabaseLock, lockPathFor } from '../src/db-lock.js'
import { SqliteRunStore } from '../src/store/index.js'
import { describeLockFailure, PRUNE_LOCKED_EXIT } from '../scripts/prune-lock.mjs'
import { main, type PruneLayout, type PruneStore } from '../scripts/prune-runs.mjs'

/**
 * `prune-runs.mjs` 的 `main()` 不 import `dist/`：CI 里 `pnpm test` 跑在 `pnpm build` 之前，
 * 直接 spawn 脚本会因缺产物而失败。所以「抢不到锁怎么退」在这里被真的调用（真 `SqliteRunStore`、
 * 真锁文件），但**两处接线单测覆盖不了**：直接执行分支的 `process.exitCode`、opener 的 stderr 输出。
 * 那两处只由构建后 e2e 证明，见报告 `.local/inbox/task-126-lock-release.md`。
 */

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const layout: PruneLayout = {
  defaultPath: '.data/lodestar.db',
  location: (configured) => ({ absolute: 'C:/db/runs.db', configured, cwd: 'D:/repo' }),
  banner: (location) => [`数据库：${location.absolute}`],
}

function capture() {
  const stdout = {
    text: '',
    write(chunk: string) {
      this.text += chunk
    },
  }
  const stderr = {
    text: '',
    write(chunk: string) {
      this.text += chunk
    },
  }
  return { stdout, stderr }
}

type SpiedStore = PruneStore & {
  prunePlan: ReturnType<typeof vi.fn>
  prune: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

function fakeStore(overrides: Partial<PruneStore> = {}): SpiedStore {
  return {
    prunePlan: vi.fn(async () => ({ runs: 2, events: 3, byStatus: { Completed: 1, Failed: 1 }, activeRuns: [] })),
    prune: vi.fn(async () => ({ archivedRuns: 2, deletedEvents: 3 })),
    close: vi.fn(),
    ...overrides,
  } as SpiedStore
}

describe('the prune script meets the database lock', () => {
  it('a live holder on this host yields exit 3 without reading the plan or cleaning, and the database is never opened', async () => {
    const { stdout, stderr } = capture()
    const store = fakeStore()
    const code = await main({
      argv: ['node', 'prune-runs.mjs'],
      env: {},
      layout,
      stdout,
      stderr,
      openStore: () => {
        throw Object.assign(new Error('数据库 C:/db/runs.db 已被进程 4242 占用：同一时间只允许一个实例写这个库'), {
          code: 'DATABASE_LOCKED',
          pid: 4242,
          lockPath: 'C:/db/runs.db.lock',
        })
      },
    })

    expect(code).toBe(PRUNE_LOCKED_EXIT)
    // 一行、点名 pid、给出下一步；不是把启动失败那段原话照搬。
    expect(stderr.text.trim().split('\n')).toHaveLength(1)
    expect(stderr.text).toContain('进程 4242')
    expect(stderr.text).toContain('先停服再清理')
    // 关键：抢锁失败时一个读/写方法都不能被调用。
    expect(store.prunePlan).not.toHaveBeenCalled()
    expect(store.prune).not.toHaveBeenCalled()
    expect(store.close).not.toHaveBeenCalled()
    // dry-run 的说明先打出来了，人能看到「只想看看也得排队」。
    expect(stdout.text).toContain('dry-run 也抢占库锁')
  })

  it('an error that is not a lock failure is rethrown for the caller to keep the stack', async () => {
    await expect(
      main({
        argv: ['node', 'prune-runs.mjs'],
        env: {},
        layout,
        openStore: () => {
          throw new Error('磁盘满了')
        },
      })
    ).rejects.toThrow('磁盘满了')
  })

  it('the default dry run reads the plan without cleaning and closes the store to release the lock', async () => {
    const { stdout, stderr } = capture()
    const store = fakeStore()
    const code = await main({ argv: ['node', 'prune-runs.mjs'], env: {}, layout, stdout, stderr, openStore: () => store })

    expect(code).toBe(0)
    expect(store.prunePlan).toHaveBeenCalledTimes(1)
    expect(store.prune).not.toHaveBeenCalled()
    expect(store.close).toHaveBeenCalledTimes(1)
    expect(stdout.text).toContain('将归档 run：2 个')
    expect(stderr.text).toBe('')
  })

  it('with --yes it really cleans and close still runs in finally', async () => {
    const { stdout } = capture()
    const store = fakeStore()
    const code = await main({
      argv: ['node', 'prune-runs.mjs', '--yes'],
      env: {},
      layout,
      stdout,
      openStore: () => store,
    })

    expect(code).toBe(0)
    expect(store.prune).toHaveBeenCalledTimes(1)
    expect(store.close).toHaveBeenCalledTimes(1)
    expect(stdout.text).toContain('已归档 2 个 run')
  })

  it('stopping the service is no excuse: close still runs when cleaning fails, so the lock never leaks', async () => {
    const store = fakeStore({
      prune: vi.fn(async () => {
        throw new Error('提交失败')
      }),
    })
    const { stderr } = capture()

    await expect(main({ argv: ['node', 'prune-runs.mjs', '--yes'], env: {}, layout, stdout: { write() {} }, stderr, openStore: () => store })).rejects.toThrow(
      '提交失败'
    )
    expect(store.close).toHaveBeenCalledTimes(1)
  })

  it('with a real holder the real SqliteRunStore is refused: exit 3, one line, no plan, the database unchanged, and exit 0 after release', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-prune-lock-'))
    dirs.push(dir)
    const dbPath = join(dir, 'runs.db')

    // 一个像样的库：一条足够老、可被清理的终态 run + 一条事件。
    const seeded = new SqliteRunStore(dbPath, { lock: false })
    try {
      await seeded.create({
        id: 'old-1',
        taskId: 'old-1',
        ownerId: 'u1',
        status: 'Completed',
        input: 'hello',
        createdAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:00.000Z',
      })
      await seeded.appendEvent({ runId: 'old-1', seq: 1, type: 'run.start', at: '2026-01-01T00:00:00.000Z', payload: {} })
    } finally {
      seeded.close()
    }

    // 「服务正在跑」：同一进程持锁（`process.kill(pid, 0)` 对自己返回成功，与真服务同一条判据）。
    const held = acquireDatabaseLock(dbPath)
    const realLayout: PruneLayout = {
      ...layout,
      defaultPath: dbPath,
    }
    const echoStderr = {
      text: '',
      write(chunk: string) {
        this.text += chunk
      },
    }

    try {
      const { stdout, stderr } = capture()
      const code = await main({
        argv: ['node', 'prune-runs.mjs', '--yes', '--days', '3650'],
        env: {},
        layout: realLayout,
        stdout,
        stderr,
        // 这里就是脚本在生产里的那一行：默认装配，会先抢锁再开库。
        openStore: (path) => new SqliteRunStore(path),
      })

      expect(code).toBe(PRUNE_LOCKED_EXIT)
      expect(stderr.text.trim().split('\n')).toHaveLength(1)
      expect(stderr.text).toContain(`进程 ${process.pid}`)
      expect(stderr.text).toContain('先停服再清理')
      // 抢锁失败时连计划都不该读：stdout 里没有「将归档」。
      expect(stdout.text).not.toContain('将归档 run')
      expect(stdout.text).not.toContain('已归档')
    } finally {
      held.release()
    }

    // 库里一切照旧：run 未归档、事件还在。
    const after = new SqliteRunStore(dbPath, { lock: false })
    try {
      expect((await after.get('old-1'))?.archivedAt).toBeUndefined()
      expect(await after.events('old-1')).toHaveLength(1)
    } finally {
      after.close()
    }

    // 释放之后再跑（dry-run）：这次能读到计划、exit 0，结束后锁文件不残留。
    const again = await main({
      argv: ['node', 'prune-runs.mjs', '--days', '3650'],
      env: {},
      layout: realLayout,
      stdout: { write() {} },
      stderr: echoStderr,
      openStore: (path) => new SqliteRunStore(path),
    })
    expect(again).toBe(0)
    expect(existsSync(lockPathFor(dbPath))).toBe(false)
  })

  it('the classifier itself: DATABASE_LOCKED yields exit 3 and one line, anything else yields undefined', () => {
    expect(describeLockFailure({ code: 'DATABASE_LOCKED', pid: 7, lockPath: '/x/runs.db.lock' })).toEqual({
      exitCode: 3,
      message: '服务或另一个进程正在写这个库（进程 7）：先停服再清理。锁文件 /x/runs.db.lock',
    })
    expect(describeLockFailure(new Error('磁盘满了'))).toBeUndefined()
  })
})
