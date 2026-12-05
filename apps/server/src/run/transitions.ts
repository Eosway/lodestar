import { canTransition, type TaskStatus } from '@eosway/lodestar-spec'

export class RunTransitionError extends Error {
  readonly from: TaskStatus
  readonly to: TaskStatus

  constructor(from: TaskStatus, to: TaskStatus) {
    super(`非法任务状态迁移：${from} → ${to}`)
    this.name = 'RunTransitionError'
    this.from = from
    this.to = to
  }
}

/** 使用 spec 的完整迁移表校验；状态机只由服务端调用。 */
export function assertRunTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) throw new RunTransitionError(from, to)
}
