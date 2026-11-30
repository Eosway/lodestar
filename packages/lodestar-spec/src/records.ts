import type { BatchItemStatus, Channel, StepStatus } from './kind.js'
import type { TaskStatus } from './status.js'

/** 任务进度：批量场景下的逐项统计。 */
export interface TaskProgress {
  total: number
  done: number
  failed: number
  skipped: number
}

/** 任务意图：观测字段，不参与授权。 */
export interface TaskIntent {
  primary: Channel
}

/** 任务记录：产品资产，优先级高于聊天记录。 */
export interface TaskRecord {
  taskId: string
  goal: string
  intent: TaskIntent
  status: TaskStatus
  statusReason?: string
  planVersion: number
  progress: TaskProgress
  parentTaskId?: string
  compensationOf?: string
  createdBy: string
  createdAt: string
  startedAt?: string
  endedAt?: string
  traceId?: string
}

/** 步骤记录：purpose 说明业务角色，status 说明执行到哪。 */
export interface TaskStepRecord {
  stepId: string
  purpose: string
  status: StepStatus
  toolName?: string
  attempt: number
  startedAt?: string
  endedAt?: string
}

/** 单次工具调用：重试与超时后的幂等判断依赖这一层。 */
export interface ToolInvocationRecord {
  invocationId: string
  stepId: string
  retryIndex: number
  toolName: string
  inputHash: string
  responseCode?: string
  elapsedMs?: number
  startedAt: string
  endedAt?: string
}

/** 批量中的一条业务记录结果。 */
export interface BatchItemRecord {
  itemId: string
  status: BatchItemStatus
  reason?: string
}
