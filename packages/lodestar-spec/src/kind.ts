/**
 * 工具形态、能力粒度、风险等级与执行平面。
 */

/** 六类工具形态：执行契约的原型，不是语义分类。 */
export const TOOL_KINDS = ['business.query', 'business.command', 'device.command', 'knowledge.retrieve', 'ui.navigate', 'external.notify'] as const

export type ToolKind = (typeof TOOL_KINDS)[number]

/** 写类形态：必须幂等与审计，R2 起需确认。 */
export const WRITE_TOOL_KINDS = ['business.command', 'device.command', 'external.notify'] as const

export type WriteToolKind = (typeof WRITE_TOOL_KINDS)[number]

export function isWriteKind(kind: ToolKind): kind is WriteToolKind {
  return (WRITE_TOOL_KINDS as readonly string[]).includes(kind)
}

/** 能力粒度：与工具形态正交。C1 不得搭配写类形态。 */
export const GRANULARITIES = ['C1', 'C2', 'C3'] as const

export type Granularity = (typeof GRANULARITIES)[number]

/** 风险等级：多因子判定的结果，不是单一标签。 */
export const RISK_LEVELS = ['R0', 'R1', 'R2', 'R3', 'R4'] as const

export type RiskLevel = (typeof RISK_LEVELS)[number]

/** 需要人工确认的最低风险等级。 */
export const CONFIRMATION_MIN_RISK: RiskLevel = 'R2'

/** 执行平面：同一份工具清单，执行位置不同。 */
export const EXECUTION_PLANES = ['backend', 'device_gateway', 'frontend'] as const

export type ExecutionPlane = (typeof EXECUTION_PLANES)[number]

export const DEFAULT_EXECUTION_PLANE: Record<ToolKind, ExecutionPlane> = {
  'business.query': 'backend',
  'business.command': 'backend',
  'device.command': 'device_gateway',
  'knowledge.retrieve': 'backend',
  'ui.navigate': 'frontend',
  'external.notify': 'backend',
}

/** 语义通道：由形态推导，仅用于提示词分组、卡片渲染与统计，不参与授权。 */
export const CHANNELS = ['knowledge', 'query', 'action'] as const

export type Channel = (typeof CHANNELS)[number]

export const CHANNEL_OF: Record<ToolKind, Channel> = {
  'business.query': 'query',
  'business.command': 'action',
  'device.command': 'action',
  'knowledge.retrieve': 'knowledge',
  'ui.navigate': 'action',
  'external.notify': 'action',
}

export function channelOf(kind: ToolKind): Channel {
  return CHANNEL_OF[kind]
}

/** 步骤状态：包含执行子态。 */
export const STEP_STATUSES = ['pending', 'running', 'retry_waiting', 'awaiting_callback', 'completed', 'failed', 'skipped'] as const

export type StepStatus = (typeof STEP_STATUSES)[number]

/** 批量项结果。 */
export const BATCH_ITEM_STATUSES = ['succeeded', 'failed', 'skipped'] as const

export type BatchItemStatus = (typeof BATCH_ITEM_STATUSES)[number]

/** 确认与审批是两个不同对象：前者是发起人动作，后者是业务授权。 */
export const APPROVAL_KINDS = ['confirmation', 'approval'] as const

export type ApprovalKind = (typeof APPROVAL_KINDS)[number]

export const APPROVAL_DECISIONS = ['approved', 'rejected', 'expired'] as const

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]

export const CONFIRMATION_STRATEGIES = ['single', 'dual', 'stepUp'] as const

export type ConfirmationStrategy = (typeof CONFIRMATION_STRATEGIES)[number]

/** 可逆性：不可从形态推导。 */
export const REVERSIBILITIES = ['reversible', 'compensatable', 'irreversible'] as const

export type Reversibility = (typeof REVERSIBILITIES)[number]

/** 审计级别。 */
export const AUDIT_LEVELS = ['none', 'basic', 'full'] as const

export type AuditLevel = (typeof AUDIT_LEVELS)[number]

/** 绑定层允许的 HTTP 方法。 */
export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

export type HttpMethod = (typeof HTTP_METHODS)[number]
