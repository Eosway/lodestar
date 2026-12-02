/**
 * 存储层可判别错误：写锁等待超时（SQLITE_BUSY / SQLITE_LOCKED）。
 *
 * 抛这个错误而不是静默丢写，调用方才能区分「这条记录没写进去」与「写进去但内容不对」。
 */
export class StoreBusyError extends Error {
  readonly code = 'STORE_BUSY'
  readonly operation: string

  constructor(operation: string, cause: unknown) {
    super(`存储繁忙：${operation} 在 busy_timeout 内未获得写锁`, { cause })
    this.name = 'StoreBusyError'
    this.operation = operation
  }
}

/**
 * 存储层可判别错误：对已终态的 run 做状态迁移。
 *
 * `updateStatus` 命中 0 行且 run 存在即此错：这是业务上的正常拒绝，
 * 与「run 不存在」（抛普通 Error）和「存储繁忙」（`StoreBusyError`）分开，调用方无需匹配字符串。
 */
export class RunAlreadyTerminalError extends Error {
  readonly code = 'RUN_ALREADY_TERMINAL'
  readonly runId: string

  constructor(runId: string) {
    super(`run 已是终态，不能再改状态：${runId}`)
    this.name = 'RunAlreadyTerminalError'
    this.runId = runId
  }
}
