import { GRANULARITIES, isTaskStatus, isToolKind, isWriteKind, policyFor, type Granularity, type TaskStatus, type ToolKind } from '@eosway/lodestar-spec'

import { deny, type Decision } from './decision.js'

/** 任务级上下文：当前状态与计划粒度。 */
export interface PlanContext {
  readonly status: TaskStatus
  readonly granularity: Granularity
  /** 补偿状态下允许调用的工具白名单。 */
  readonly compensationTools?: readonly string[]
}

/** 被调用的工具。 */
export interface ToolRef {
  readonly name: string
  readonly kind: ToolKind
  readonly granularity: Granularity
}

/**
 * 组合合法性：粒度白名单 ∩ 状态策略。
 *
 * 只回答「这个计划允不允许这样组合工具」，不判断「用户有没有权限」——后者由 authorize 负责。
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

  // 通用写禁止暴露给 Agent：C1 只能读。
  if (isWriteKind(tool.kind) && tool.granularity === 'C1') {
    return deny('PRECONDITION_FAILED', 'C1_WRITE_FORBIDDEN', { tool: tool.name, granularity: tool.granularity })
  }

  return { ok: true }
}
