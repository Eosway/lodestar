import { closeSync, constants, copyFileSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'

/** 锁文件内容：够回答「谁在写」，不多一个字段。 */
export interface DbLockInfo {
  readonly pid: number
  readonly hostname: string
  readonly startedAt: string
}

/** 只用到 `warn`：接管陈旧锁是「发生了但不该静默」的事。 */
export interface DbLockLogger {
  warn(fields: Record<string, unknown>, message: string): void
}

export interface DbLock {
  readonly path: string
  /** 幂等；只删「我们创的那把锁」。 */
  release(): void
}

/**
 * 抢不到库锁：启动必须失败，而不是带着「另一个实例也在写」继续跑。
 *
 * 它不是 `EnvError`（与配置无关），但和它走同一条启动失败通道：打完日志、非零码退出。
 */
export class DatabaseLockedError extends Error {
  readonly code = 'DATABASE_LOCKED'
  readonly lockPath: string
  readonly pid: number | undefined
  readonly holder: string | undefined

  constructor(message: string, details: { readonly lockPath: string; readonly pid?: number; readonly holder?: string }) {
    super(message)
    this.name = 'DatabaseLockedError'
    this.lockPath = details.lockPath
    this.pid = details.pid
    this.holder = details.holder
  }
}

export interface AcquireDbLockOptions {
  readonly logger?: DbLockLogger
  /** 测试注入：不用真的跨机器判断。 */
  readonly hostname?: string
  /** 测试注入：`process.kill(pid, 0)` 的替身。 */
  readonly isAlive?: (pid: number) => boolean
}

export function lockPathFor(databasePath: string): string {
  return `${databasePath}.lock`
}

/**
 * 锁文件的读结果，三态。不能把「读不懂」和「不存在」混成一个 `undefined`：
 * - 不存在 → 没人写，可以建；
 * - 读不懂 → 可能是别的机器/别的工具写的，**不能替它判断**（既不能接管，也不能删）；
 * - 可解析 → 按里面的 pid/hostname 判断。
 */
type LockState = { readonly kind: 'missing' } | { readonly kind: 'corrupt' } | { readonly kind: 'parsed'; readonly info: DbLockInfo }

function readLockState(path: string): LockState {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    // 只有「文件不在」是 missing；权限之类的错误也不能当成「没人写」。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'corrupt' }
  }

  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return { kind: 'corrupt' }
    const info = parsed as Partial<Record<keyof DbLockInfo, unknown>>
    if (typeof info.pid !== 'number' || typeof info.hostname !== 'string') return { kind: 'corrupt' }
    return {
      kind: 'parsed',
      info: { pid: info.pid, hostname: info.hostname, startedAt: typeof info.startedAt === 'string' ? info.startedAt : 'unknown' },
    }
  } catch {
    return { kind: 'corrupt' }
  }
}

const CORRUPT_HINT = '确认没有其他实例（或另一台机器）在写这个库后，手动删除该文件再启动。'

function defaultIsAlive(pid: number): boolean {
  try {
    // 信号 0：只探测存在性，不真的发信号。EPERM 说明进程在、只是不归我们管，也算活着。
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 启动即抢占 `${databasePath}.lock`。
 *
 * 存在的理由：库是单写者模型。误启动第二个实例时，它会安静地把第一个实例在跑的 run
 * 收成 `Failed`/`INTERNAL`（周期对账收孤儿），而第一个实例的流还在宣布 `completed`。
 * 这种情形只有一个正确答案——启动就被拒绝。
 *
 * 三种抢不到的处理（按「误用该被拒绝」判据）：
 * - 同主机、pid 活着 → 拒绝启动，消息点名 pid 与锁文件；
 * - 同主机、pid 已死 → 接管（陈旧锁），留一条 warn；
 * - 异主机或锁读不懂 → 拒绝，绝不自动接管（可能是共享盘上另一台机器在写）。
 */
function sameLockInfo(a: DbLockInfo, b: DbLockInfo): boolean {
  return a.pid === b.pid && a.hostname === b.hostname && a.startedAt === b.startedAt
}

export function acquireDatabaseLock(databasePath: string, options: AcquireDbLockOptions = {}): DbLock {
  const path = lockPathFor(databasePath)

  // 内存库不落盘，也就没有「同一个库」可争。
  if (databasePath === ':memory:') return { path, release: () => {} }

  const host = options.hostname ?? osHostname()
  const isAlive = options.isAlive ?? defaultIsAlive
  const info: DbLockInfo = { pid: process.pid, hostname: host, startedAt: new Date().toISOString() }

  const create = (): boolean => {
    let fd: number
    try {
      // `wx` 是唯一原子的一步：O_CREAT|O_EXCL。写成 `w` 会覆盖别人的锁，等于没有锁。
      fd = openSync(path, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
    try {
      writeSync(fd, JSON.stringify(info))
    } finally {
      closeSync(fd)
    }
    return true
  }

  // 只在这里判一次「建成功没有」，之后每个分支各自把 created 更新到最新结果：
  // 曾经在分支里建成功、末尾又无条件 create() 一次，结果是拿自己刚写的文件撞 EEXIST、
  // 抛「刚被另一个进程抢走」并留下一把没人释放的锁。
  let created = create()
  if (!created) {
    const existing = readLockState(path)
    if (existing.kind === 'corrupt') {
      throw new DatabaseLockedError(`锁文件 ${path} 读不懂：可能属于共享盘上的另一台机器，也可能是上次写入中断留下的。${CORRUPT_HINT}`, {
        lockPath: path,
      })
    }
    if (existing.kind === 'missing') {
      // `wx` 说存在、读却说不存在：刚被别人删掉。重试一次就够了，不循环到赢为止。
      created = create()
    } else {
      const stale = existing.info
      if (stale.hostname !== host) {
        throw new DatabaseLockedError(
          `锁文件 ${path} 属于另一台机器 ${stale.hostname}（pid ${stale.pid}）：共享同一块盘时不允许两个实例同时写。确认无人使用后手动删除该文件再启动。`,
          { lockPath: path, pid: stale.pid, holder: stale.hostname }
        )
      }
      if (isAlive(stale.pid)) {
        throw new DatabaseLockedError(`数据库 ${databasePath} 已被进程 ${stale.pid} 占用：同一时间只允许一个实例写这个库（锁文件 ${path}）。`, {
          lockPath: path,
          pid: stale.pid,
          holder: stale.hostname,
        })
      }

      takeOverStale(stale)
      created = create()
    }

    if (!created) {
      // 接管与建之间被第三个实例抢先：仍然按「有人在写」拒绝，不重试到自己赢为止。
      throw new DatabaseLockedError(`数据库 ${databasePath} 刚被另一个进程抢走（锁文件 ${path}）：同一时间只允许一个实例写这个库。`, { lockPath: path })
    }
  }

  /**
   * 陈旧锁的原子接管：`rename` 是「把这份文件从原路径拿走」的原子操作，只有一个进程能成功。
   *
   * 为什么不能「读 → unlink → create」：崩溃后两个 supervisor 同时拉起时，两边都可能先读到同一把
   * 陈旧锁、都 unlink 成功（其中一次是删掉对方刚建的新锁）、最后双双 create 成功——两个写者。
   *
   * 拿走之后按「失败后锁文件还在不在正常位置」决定：
   * - 拿走的就是刚才判死的那把（或已被别人换成新的、我们拿走的是他的）→ 分辨后处理；
   * - 若拿走的是别人的新锁，尽力 `rename` 回原位（原路径已被第三人占住时不能覆盖，只能留在 `.stale` 路径上并 warn）。
   */
  function takeOverStale(stale: DbLockInfo): void {
    const parking = `${path}.stale.${process.pid}`
    try {
      renameSync(path, parking)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // 文件已经不在（别人先拿走了）：让 create() 去判谁赢。
      if (code === 'ENOENT') return
      throw error
    }

    const moved = readLockState(parking)
    const stillTheStale = moved.kind === 'parsed' && sameLockInfo(moved.info, stale)
    if (moved.kind === 'corrupt' || stillTheStale) {
      // 我们拿走的确实是那把没人认领的（或读不懂的残留）：删掉，位置腾出来给 create()。
      // corrupt 也能删：放回去只会把一次瞬时竞态变成永久的「读不懂→拒绝」，而 canonical 路径已经腾空。
      try {
        unlinkSync(parking)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      // 两支的措辞不能共用：损坏的内容里没有可信的 pid，说「pid N 已不在」是谎报。
      if (moved.kind === 'corrupt') {
        options.logger?.warn(
          { dimension: 'database-lock', lockPath: path, judgedPid: stale.pid },
          '接管陈旧锁时发现内容已损坏：判死的是 pid 已不在的那把，但文件已不是它写的样子'
        )
      } else {
        options.logger?.warn({ dimension: 'database-lock', lockPath: path, pid: stale.pid }, `接管陈旧锁（pid ${stale.pid} 已不在）`)
      }
      return
    }

    // 拿错了：这是别人在「我们读锁」与「我们 rename」之间建的新锁。把文件放回去（不覆盖别人）。
    //
    // 不能用 `existsSync` 判空再 `rename`：两者之间又有一个窗口，而且 rename 在两个平台上都会**覆盖**
    // 已存在的目标（实测 Windows 也覆盖、不报错），于是第三人刚建的锁会被静默吞掉，它还以为自己持锁。
    // `COPYFILE_EXCL` 是内核级的「目标存在就失败」，没有这个窗口。
    const restored = ((): boolean => {
      try {
        copyFileSync(parking, path, constants.COPYFILE_EXCL)
      } catch {
        return false
      }
      // 复制成功只是「放回去了」，临时副本要删掉，否则同一把锁会留在两个路径上。
      try {
        unlinkSync(parking)
      } catch {
        // 删不掉不影响判断：canonical 路径上已经是这份内容，warn 里带路径。
      }
      return true
    })()
    options.logger?.warn(
      { dimension: 'database-lock', lockPath: path, pid: moved.kind === 'parsed' ? moved.info.pid : undefined, restored },
      restored
        ? '接管陈旧锁时发现锁已被另一个进程换成新的：已放回原位，按「刚被抢走」拒绝'
        : `接管陈旧锁时发现锁已被另一个进程换成新的，且原路径已被占用：新锁留在了 ${parking}，请人工确认`
    )
    throw new DatabaseLockedError(`数据库 ${databasePath} 刚被另一个进程抢走（锁文件 ${path}）：同一时间只允许一个实例写这个库。`, { lockPath: path })
  }

  let held = true
  // 我们写进锁文件的那份内容：释放时据此判断「文件还是不是我的」。
  const mine = info
  return {
    path,
    release() {
      if (!held) return
      held = false
      // 一个「我持过锁」的布尔不足以决定能不能删：文件可能已经被人删掉、又被另一个实例重建，
      // 也可能内容已损坏。只删「确实还是我写的那份」；其余一律留着。
      const current = readLockState(path)
      if (current.kind === 'corrupt') {
        // 与 acquire 侧同一口径：读不懂的东西不替它做判断，更不删。
        options.logger?.warn(
          { dimension: 'database-lock', lockPath: path },
          `释放库锁时发现锁文件读不懂：可能属于另一台机器或上次写入中断。${CORRUPT_HINT}保留不删`
        )
        return
      }
      if (current.kind === 'parsed' && !sameLockInfo(current.info, mine)) {
        options.logger?.warn(
          { dimension: 'database-lock', lockPath: path, pid: current.info.pid },
          `释放库锁时发现锁已被另一个进程接管（pid ${current.info.pid}），保留不删`
        )
        return
      }
      try {
        unlinkSync(path)
      } catch (error) {
        // 已经被删掉不算错；其他错误（权限、只读盘）留给调用方从启动失败里看到。
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    },
  }
}
