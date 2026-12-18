import { deny, type Decision } from '@eosway/lodestar-core'
import { GRANULARITIES, isToolKind, isWriteKind, type Granularity, type ToolKind } from '@eosway/lodestar-spec'

import { isTaskStatus, policyFor, type TaskStatus } from './policy.js'

/** @internal 旧计划上下文，仅由 runTool 内部使用；不是公开运行契约。 */
export interface PlanContext {
  readonly status: TaskStatus
  readonly granularity: Granularity
  readonly compensationTools?: readonly string[]
}

/** @internal 旧工具引用，仅由 runTool 内部使用。 */
export interface ToolRef {
  readonly name: string
  readonly kind: ToolKind
  readonly granularity: Granularity
}

/**
 * @internal 组合合法性：粒度白名单 ∩ 状态策略。仅供 runTool 旧策略判定。
 */
export function compose(plan: PlanContext, tool: ToolRef): Decision {
  if (
    !isTaskStatus(plan.status) ||
    !isToolKind(tool.kind) ||
    !(GRANULARITIES as readonly string[]).includes(plan.granularity) ||
    !(GRANULARITIES as readonly string[]).includes(tool.granularity)
  ) {
    return deny('INVALID_ARGUMENT', 'INVALID_COMPOSITION_INPUT', { status: plan.status, kind: tool.kind })
  }

  const policy = policyFor(plan.status, tool.kind)
  if (policy === 'deny') {
    return deny('PRECONDITION_FAILED', 'STATE_NOT_ALLOWED', { status: plan.status, kind: tool.kind })
  }

  if (policy === 'conditional' && !(plan.compensationTools ?? []).includes(tool.name)) {
    return deny('PRECONDITION_FAILED', 'COMPENSATION_TOOL_REQUIRED', { tool: tool.name, status: plan.status })
  }

  if (isWriteKind(tool.kind) && tool.granularity === 'C1') {
    return deny('PRECONDITION_FAILED', 'C1_WRITE_FORBIDDEN', { tool: tool.name, granularity: tool.granularity })
  }

  return { ok: true }
}
