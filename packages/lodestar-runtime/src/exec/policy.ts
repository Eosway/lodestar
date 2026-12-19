import { isToolKind, isWriteKind, TOOL_KINDS, type ToolKind } from '@eosway/lodestar-spec'

import { UI_TOOL_KINDS } from './ui.js'

/**
 * 旧任务状态词表与策略矩阵，仅供 `runTool` 内部策略判定使用。
 *
 * W5d 内部化：不再从 spec / runtime 根导出，不作为新运行契约（见 decision 66 D4）。
 */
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

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value)
}

export const TERMINAL_STATUSES = ['Completed', 'Failed', 'Cancelled', 'Expired'] as const

export type TerminalStatus = (typeof TERMINAL_STATUSES)[number]

export const POLICY_CLASSES = ['READONLY', 'FROZEN', 'EXECUTING', 'COMPENSATING', 'TERMINAL'] as const

export type PolicyClass = (typeof POLICY_CLASSES)[number]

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

export const TOOL_POLICIES = ['allow', 'conditional', 'deny'] as const

export type ToolPolicy = (typeof TOOL_POLICIES)[number]

const READONLY_KINDS: readonly ToolKind[] = ['business.query', 'knowledge.retrieve', ...UI_TOOL_KINDS]

const ALLOWED_BY_CLASS: Record<PolicyClass, readonly ToolKind[]> = {
  READONLY: READONLY_KINDS,
  FROZEN: [],
  EXECUTING: TOOL_KINDS,
  COMPENSATING: TOOL_KINDS,
  TERMINAL: [],
}

export function policyFor(status: TaskStatus, kind: ToolKind): ToolPolicy {
  if (!isTaskStatus(status) || !isToolKind(kind)) return 'deny'
  const policyClass = POLICY_CLASS_OF[status]
  if (!ALLOWED_BY_CLASS[policyClass].includes(kind)) return 'deny'
  return policyClass === 'COMPENSATING' && isWriteKind(kind) ? 'conditional' : 'allow'
}

function buildMatrix(): Record<TaskStatus, Record<ToolKind, ToolPolicy>> {
  const rows = TASK_STATUSES.map((status) => {
    const row = Object.fromEntries(TOOL_KINDS.map((kind) => [kind, policyFor(status, kind)])) as Record<ToolKind, ToolPolicy>
    return [status, row] as const
  })
  return Object.fromEntries(rows) as Record<TaskStatus, Record<ToolKind, ToolPolicy>>
}

export const STATE_TOOL_MATRIX: Record<TaskStatus, Record<ToolKind, ToolPolicy>> = buildMatrix()

export function canInvoke(status: TaskStatus, kind: ToolKind): boolean {
  return policyFor(status, kind) !== 'deny'
}
