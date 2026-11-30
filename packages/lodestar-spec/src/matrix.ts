import { isWriteKind, TOOL_KINDS, type ToolKind } from './kind.js'
import { POLICY_CLASS_OF, TASK_STATUSES, type PolicyClass, type TaskStatus } from './status.js'

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value)
}

export function isToolKind(value: unknown): value is ToolKind {
  return typeof value === 'string' && (TOOL_KINDS as readonly string[]).includes(value)
}

/**
 * 状态—形态策略矩阵。
 *
 * 由策略类推导，避免手写 18 × 6 的重复配置；矩阵本身可物化后作为测试真值表。
 */

export const TOOL_POLICIES = ['allow', 'conditional', 'deny'] as const

export type ToolPolicy = (typeof TOOL_POLICIES)[number]

const READONLY_KINDS: readonly ToolKind[] = ['business.query', 'knowledge.retrieve', 'ui.navigate']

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
