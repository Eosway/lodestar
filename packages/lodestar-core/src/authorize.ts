import type { RiskLevel } from '@eosway/lodestar-spec'

import { deny, type Decision } from './decision.js'

/** 调用主体：始终是真实用户，不是 Agent 自己的服务身份。 */
export interface Actor {
  readonly id: string
  /** 展示名，仅用于审计与界面，不参与授权。 */
  readonly name?: string
  readonly permissions: readonly string[]
  /** 是否已获得 R4 强授权 */
  readonly allowR4?: boolean
}

export interface ToolAuthzRef {
  readonly name: string
  readonly permissions: readonly string[]
  readonly riskLevel: RiskLevel
}

export interface AuthorizationInput {
  readonly actor: Actor
  readonly tool: ToolAuthzRef
}

/**
 * 授权判定：功能权限 ∩ 风险策略。
 *
 * 只回答「这个身份能不能调这个工具」，不判断「这个计划允不允许这样组合」——后者由 compose 负责。
 * 结果集是否按调用者收窄由业务后端自己判定（见 decision-log/34），这里不做范围比对。
 */
export function authorize(input: AuthorizationInput): Decision {
  const missing = input.tool.permissions.filter((permission) => !input.actor.permissions.includes(permission))
  if (missing.length > 0) {
    return deny('PERMISSION_DENIED', 'MISSING_PERMISSION', { missing })
  }

  if (input.tool.riskLevel === 'R4' && input.actor.allowR4 !== true) {
    return deny('PRECONDITION_FAILED', 'R4_REQUIRES_STRONG_AUTH', { tool: input.tool.name })
  }

  return { ok: true }
}
