/**
 * 任务状态机：18 个状态、5 个策略类、状态迁移表。
 *
 * 约束：状态只能由服务端状态机写入，模型不得直接设置。
 */

/** 任务状态，共 18 个。 */
export const TASK_STATUSES = [
  'Draft',
  'Created',
  'Planning',
  'AwaitingInput',
  'AwaitingConfirmation',
  'AwaitingApproval',
  'Queued',
  'Running',
  'AwaitingExternalAction',
  'Verifying',
  'PartiallyCompleted',
  'Compensating',
  'Paused',
  'NeedsManualIntervention',
  'Completed',
  'Failed',
  'Cancelled',
  'Expired',
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]

/**
 * 词表在哪，守卫就在哪：`TASK_STATUSES` 增删时这行跟着它走。
 *
 * 曾经它住在 `matrix.ts`——那是「谁在用」而不是「谁拥有」，改词表的人不会去矩阵文件里找守卫。
 */
export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value)
}

/** 终态：不可回退，继续操作应新建任务。 */
export const TERMINAL_STATUSES = ['Completed', 'Failed', 'Cancelled', 'Expired'] as const

export type TerminalStatus = (typeof TERMINAL_STATUSES)[number]

/** 策略类：状态到允许工具形态的归并，用于实现与测试。 */
export const POLICY_CLASSES = ['READONLY', 'FROZEN', 'EXECUTING', 'COMPENSATING', 'TERMINAL'] as const

export type PolicyClass = (typeof POLICY_CLASSES)[number]

/** 状态归属的策略类，覆盖全部 18 个状态。 */
export const POLICY_CLASS_OF: Record<TaskStatus, PolicyClass> = {
  Draft: 'READONLY',
  Created: 'FROZEN',
  Planning: 'READONLY',
  AwaitingInput: 'READONLY',
  AwaitingConfirmation: 'READONLY',
  AwaitingApproval: 'READONLY',
  Queued: 'FROZEN',
  Running: 'EXECUTING',
  AwaitingExternalAction: 'READONLY',
  Verifying: 'READONLY',
  PartiallyCompleted: 'READONLY',
  Compensating: 'COMPENSATING',
  Paused: 'READONLY',
  NeedsManualIntervention: 'READONLY',
  Completed: 'TERMINAL',
  Failed: 'TERMINAL',
  Cancelled: 'TERMINAL',
  Expired: 'TERMINAL',
}

export function policyClassOf(status: TaskStatus): PolicyClass {
  return POLICY_CLASS_OF[status]
}

export function isTerminal(status: TaskStatus): status is TerminalStatus {
  return (TERMINAL_STATUSES as readonly string[]).includes(status)
}

/** 状态迁移表；空数组表示终态。 */
export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  Draft: ['Created', 'Cancelled'],
  Created: ['Planning', 'Cancelled'],
  Planning: ['AwaitingInput', 'AwaitingConfirmation', 'AwaitingApproval', 'Running', 'Queued', 'Failed', 'Cancelled'],
  AwaitingInput: ['Planning', 'Expired', 'Cancelled'],
  AwaitingConfirmation: ['Queued', 'Running', 'Expired', 'Cancelled'],
  AwaitingApproval: ['Queued', 'Failed', 'Expired', 'Cancelled'],
  Queued: ['Running', 'Cancelled'],
  Running: ['Verifying', 'AwaitingExternalAction', 'AwaitingInput', 'AwaitingConfirmation', 'Paused', 'Compensating', 'Failed', 'Cancelled'],
  AwaitingExternalAction: ['Running', 'Expired', 'Cancelled'],
  Verifying: ['Completed', 'PartiallyCompleted', 'Compensating', 'Failed', 'Cancelled'],
  PartiallyCompleted: ['Running', 'Compensating', 'NeedsManualIntervention', 'Cancelled'],
  Compensating: ['Failed', 'NeedsManualIntervention'],
  Paused: ['Running', 'Cancelled'],
  NeedsManualIntervention: ['Running', 'Cancelled'],
  Completed: [],
  Failed: [],
  Cancelled: [],
  Expired: [],
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to)
}
