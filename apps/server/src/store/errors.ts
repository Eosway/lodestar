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
