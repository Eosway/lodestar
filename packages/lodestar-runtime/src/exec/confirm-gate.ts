import type { ErrorCode } from '@eosway/lodestar-spec'

import { normalizeConfirmationSecret, verifyConfirmation, type ConfirmationVerdict } from '../confirmation.js'
import type { RegisteredTool } from '../registry.js'
import type { RuntimeContext, ToolCall, ToolRunResult } from './contracts.js'

/**
 * 「为什么没拿到令牌」——错误码、短码与 `details` 三件套。
 *
 * 不直接造 `ToolRunResult`：那条路要经过 `recordFailure`，而它需要调用开始时间与原始入参，
 * 只有 `runTool` 手上才有。这里只把判定交出去，落记录仍由 `runTool` 一处完成。
 */
/** `ToolRunResult` 的失败臂：`code`/`reason` 的类型取自它，防止两处各说各话。 */
type FailureArm = Extract<ToolRunResult, { ok: false }>

interface ConfirmFailure {
  readonly code: FailureArm['code']
  readonly reason: FailureArm['reason']
  readonly details: Record<string, unknown>
}

/** 确认接缝的结局：拿到令牌，或一条失败依据。 */
type ConfirmOutcome = { readonly ok: true; readonly waitMs: number } | { readonly ok: false; readonly failure: ConfirmFailure; readonly waitMs: number }

const failed = (code: ErrorCode, reason: string, details: Record<string, unknown>): ConfirmOutcome => ({
  ok: false,
  failure: { code, reason, details },
  waitMs: 0,
})

/** ① 没有令牌：立刻失败，不许多问一句——「等人」那一段已经不在这里了（挂起接缝见 `approval.ts`）。 */
function requiredOutcome(tool: RegisteredTool): ConfirmOutcome {
  return failed('CONFIRMATION_REQUIRED', 'CONFIRMATION_TOKEN_REQUIRED', { tool: tool.manifest.name })
}

/** ② 缺密钥不是「跳过验签」。 */
function secretOutcome(tool: RegisteredTool): ConfirmOutcome {
  // 取 CONFIRMATION_INVALID 而不是 CONFIRMATION_REQUIRED —— 后者会说「请提供令牌」，
  // 而调用方已经提供了；真实原因是服务端没配密钥，属于配置问题，不该让模型反复重试同一件事。
  return failed('CONFIRMATION_INVALID', 'CONFIRMATION_SECRET_MISSING', { tool: tool.manifest.name })
}

/** ③ 令牌没通过验签：过期与不合法是两种不同的处置。 */
function tokenOutcome(tool: RegisteredTool, verdict: Extract<ConfirmationVerdict, { ok: false }>): ConfirmOutcome {
  if (verdict.kind === 'expired') {
    return failed('CONFIRMATION_EXPIRED', 'CONFIRMATION_TOKEN_EXPIRED', {
      tool: tool.manifest.name,
      exp: verdict.exp,
    })
  }
  return failed('CONFIRMATION_INVALID', `CONFIRMATION_TOKEN_${verdict.reason}`, { tool: tool.manifest.name })
}

/**
 * 确认闸门：验令牌，任何一步不通就交回一条失败依据。
 *
 * 调用方只在 manifest 声明了 `confirmation.required === true` 时进来，所以这里不再重复判那件事。
 * **这里不再等人**：需要人批的调用由 `tool-adapter` 的挂起接缝结束本轮（`exec/approval.ts`），
 * 人批准后另起一轮、带着令牌重放同一次调用；令牌由这一处验签。
 */
export function confirmGate(ctx: RuntimeContext, tool: RegisteredTool, call: ToolCall, stepIndex: number, argsDigest: string): ConfirmOutcome {
  const token = call.confirmationToken
  if (token === undefined) return requiredOutcome(tool)

  // 缺密钥不是「跳过验签」：调用方明明给了令牌却无法验证，只能按失败处理。
  // 空串与纯空白同样算未配置：空密钥等于公开密钥，任何人都能铸牌（decision 44）。
  const secret = normalizeConfirmationSecret(ctx.confirmationSecret)
  if (secret === undefined) return secretOutcome(tool)

  const verdict = verifyConfirmation(
    token,
    {
      runId: ctx.task.id,
      stepIndex,
      toolName: tool.manifest.name,
      argsHash: argsDigest,
      actorId: ctx.actor.id,
    },
    secret,
    Math.floor((ctx.now?.() ?? Date.now()) / 60_000)
  )
  if (!verdict.ok) return tokenOutcome(tool, verdict)

  return { ok: true, waitMs: 0 }
}
