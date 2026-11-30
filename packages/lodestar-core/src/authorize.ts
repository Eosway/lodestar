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

/** 资源范围检查结果，由调用方根据业务数据解析后传入。 */
export interface ScopeCheck {
  readonly ok: boolean
  readonly reason?: string
}

export interface ToolAuthzRef {
  readonly name: string
  readonly permissions: readonly string[]
  readonly riskLevel: RiskLevel
}

export interface AuthorizationInput {
  readonly actor: Actor
  readonly tool: ToolAuthzRef
  readonly scope?: ScopeCheck
}

/**
 * 授权判定：功能权限 ∩ 资源范围 ∩ 风险策略。
 *
 * 只回答「能不能碰这个资源」，不判断「这个计划允不允许这样组合」——后者由 compose 负责。
 */
export function authorize(input: AuthorizationInput): Decision {
  const missing = input.tool.permissions.filter((permission) => !input.actor.permissions.includes(permission))
  if (missing.length > 0) {
    return deny('PERMISSION_DENIED', 'MISSING_PERMISSION', { missing })
  }

  if (input.scope && !input.scope.ok) {
    return deny('PERMISSION_DENIED', input.scope.reason ?? 'OUT_OF_SCOPE')
  }

  if (input.tool.riskLevel === 'R4' && input.actor.allowR4 !== true) {
    return deny('PRECONDITION_FAILED', 'R4_REQUIRES_STRONG_AUTH', { tool: input.tool.name })
  }

  return { ok: true }
}
