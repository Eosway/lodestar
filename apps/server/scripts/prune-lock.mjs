/**
 * 把「库锁抢不到」翻译成脚本的退出码与一行 stderr。
 *
 * 为什么单独一个模块：脚本要 import `../dist/index.js`，而测试跑的是源码（`pnpm test` 在 `pnpm build`
 * 之前）。把判据放在这里，测试就能真的调用它，而不是只对脚本文本做 `toContain`。
 *
 * 判据是 `code === 'DATABASE_LOCKED'`（`apps/server/src/db-lock.ts` 的 `DatabaseLockedError`），
 * 不 import 那个类：dist 里没有独立 chunk，而 `apps/server/src` 不在本卡写域。
 */

/** 与「参数错」(1)、「有非终态 run 未确认」(2) 区分开：这是「现在不能清理」。 */
export const PRUNE_LOCKED_EXIT = 3

/**
 * @param {unknown} error `new SqliteRunStore()` 抛出的错误
 * @returns {{ exitCode: number, message: string } | undefined} 不是库锁错误时返回 `undefined`，调用方应原样再抛
 */
export function describeLockFailure(error) {
  if (typeof error !== 'object' || error === null || error.code !== 'DATABASE_LOCKED') return undefined

  const pid = typeof error.pid === 'number' ? error.pid : undefined
  const lockPath = typeof error.lockPath === 'string' ? error.lockPath : undefined
  const holder = pid === undefined ? '另一个进程' : `进程 ${pid}`

  // 一行、点名谁在写、告诉人下一步做什么；不自动接管活着的锁（那是启动路径对「同机 pid 已死」才做的事）。
  const message = `服务或另一个进程正在写这个库（${holder}）：先停服再清理。${lockPath === undefined ? '' : `锁文件 ${lockPath}`}`
  return { exitCode: PRUNE_LOCKED_EXIT, message: message.trimEnd() }
}
