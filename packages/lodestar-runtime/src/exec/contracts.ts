import type { Actor } from '@eosway/lodestar-core'
import type { ErrorCode, Granularity, RiskLevel, TaskStatus } from '@eosway/lodestar-spec'

import type { AuditSink } from '../audit.js'
import type { ToolRegistry } from '../registry.js'
import type { Transport } from '../transport.js'

export interface RuntimeTask {
  /**
   * 必须在一个 run 内唯一：循环侧合成的幂等键是 `run:<id>:<n>`，撞 id 就会撞键。
   * 服务端传的是 runId，别改成会话级或用户级 id。
   */
  readonly id: string
  readonly status: TaskStatus
  readonly granularity: Granularity
}

/** 每次 run 一个计数器；runTool 每次调用递增一次。 */
export interface StepCounter {
  next(): number
}

/** 第一阶段没有步骤规划，目的统一记为 unknown。 */
export const DEFAULT_STEP_PURPOSE = 'unknown'

export interface RuntimeContext {
  readonly registry: ToolRegistry
  readonly transport: Transport
  readonly audit: AuditSink
  readonly actor: Actor
  readonly task: RuntimeTask
  /** 补偿状态下允许调用的工具白名单。 */
  readonly compensationTools?: readonly string[]
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly steps?: StepCounter
  /** 读取任务的实时状态；缺省时使用 `task.status`。 */
  readonly statusProvider?: () => TaskStatus
  /** 单次 run 允许的工具调用次数上限；未设置表示不限制。 */
  readonly maxToolCalls?: number
  /**
   * 确认令牌的 HMAC 密钥。未配置时写工具的令牌一律按验签失败处理（`CONFIRMATION_INVALID`），
   * 不静默放行——见 `decision-log/35`。
   */
  readonly confirmationSecret?: string
  /**
   * 确认接缝。未提供时「需确认且无令牌」仍然立刻返回 `CONFIRMATION_REQUIRED`（向后兼容）；
   * 提供后该情形改为把请求交给 gate，等它带回令牌或人的结论。
   */
  readonly confirmation?: ConfirmationGate
}

/** 交给上层去请人确认的那一份材料（decision 36：确认发生在会话内）。 */
export interface ConfirmationRequest {
  readonly runId: string
  /** 调用序号：令牌与确认记录都绑它，一次确认只对一次调用有效。 */
  readonly stepIndex: number
  readonly tool: string
  readonly riskLevel: RiskLevel
  /**
   * 模型给出的**原始**入参。脱敏不在这里做：runtime 只负责把东西递过去，
   * 「给人看什么样」属于呈现层（服务端 gate 用 `redact()`）。
   */
  readonly args: Record<string, unknown>
  /** 与审计同源的入参指纹；服务端据此校验「确认的还是不是这一份参数」。 */
  readonly argsHash: string
  readonly actorId: string
  /**
   * 取消信号：与这次 runtime 调用同源。gate **必须**在它中止时尽快给出答复（通常直接返回 `cancelled`），
   * 而不是继续挂着等一个不会来的答案。
   */
  readonly signal: AbortSignal
  /**
   * 这次等待的截止时刻（由 manifest 的 `confirmation.ttlSeconds` 推来，缺省按运行期默认 120 秒）。
   * 它既是给界面的倒计时提示，也是 runtime 侧兜底的锚：到点还没答复就按 `expired` 收口。
   */
  readonly expiresAt: string
}

/** 上层请人确认后的答复。只有 `token` 能让调用继续。 */
export type ConfirmationReply =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'rejected'; readonly comment?: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'expired' }

/**
 * 确认接缝：实现方负责发事件、等人答复、铸牌；runtime 只等一个决定。
 *
 * 实现方的义务（两条至少做到一条）：在 `expiresAt` 之前 resolve，或响应 `input.signal`。
 * runtime 侧还有一层兜底（中止即 `cancelled`、到点即 `expired`），但那是防线不是许可——
 * 靠兜底收口意味着界面上那张卡永远没人来关。
 */
export interface ConfirmationGate {
  request(input: ConfirmationRequest): Promise<ConfirmationReply>
}

/**
 * 确认等待的上限（毫秒）：资产没写 `confirmation.ttlSeconds` 时用它。
 *
 * 唯一来源：服务端的确认 TTL 也引用本常量（`apps/server/src/run/confirmations.ts` 直接 import），
 * 所以「默认 120 秒」全仓只有这一处字面量。
 */
export const DEFAULT_CONFIRMATION_WAIT_MS = 120_000

export interface ToolCall {
  readonly tool: string
  readonly args: Record<string, unknown>
  /** 已获得的确认凭据；R2 起写工具必须提供。 */
  readonly confirmationToken?: string
  /** 调用级幂等键；写工具必须提供并会透传给下游。 */
  readonly idempotencyKey?: string
}

export type ToolRunResult =
  | {
      readonly ok: true
      readonly tool: string
      readonly data: unknown
      readonly elapsedMs: number
      readonly auditId: string
      /** 确认等待时长（毫秒）：没有确认的调用恒为 0。 */
      readonly waitMs: number
    }
  | {
      readonly ok: false
      readonly code: ErrorCode
      readonly reason: string
      readonly details?: Record<string, unknown>
      readonly elapsedMs: number
      /** 确认等待时长（毫秒）：没走到确认、或确认前就失败时为 0。 */
      readonly waitMs: number
    }
