import type { Actor } from '@eosway/lodestar-core'
import type { ToolRegistryView } from '@eosway/lodestar-capset'
import type { ErrorCode, Granularity, ToolChartPayload } from '@eosway/lodestar-spec'

import type { AuditSink } from '../audit.js'
import type { OperationProofBinding, OperationProofToken } from '../governance/proof.js'
import type { Transport } from '../transport.js'
import type { TaskStatus } from './policy.js'
import type { UiCommandSink } from './ui.js'

/**
 * @internal 每次 run 一个计数器；runTool 每次调用递增一次。不是 spec/client/vue 公开 DTO。
 */
export interface StepCounter {
  next(): number
}

/**
 * @internal 一次 run 的宿主执行缝上下文。仅由宿主分发器传给 runTool；
 * 不承载公开权限语义，不参与 operationId/inputVersion 绑定或幂等，不得进入 spec/client/vue 公开类型。
 */
export interface RuntimeContext {
  readonly registry: ToolRegistryView
  readonly transport: Transport
  readonly audit: AuditSink
  readonly actor: Actor
  readonly task: {
    readonly id: string
    readonly status: TaskStatus
    readonly granularity: Granularity
  }
  /** 补偿状态下允许调用的工具白名单。 */
  readonly compensationTools?: readonly string[]
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly steps?: StepCounter
  /** 读取任务的实时状态；缺省时使用 `task.status`。 */
  readonly statusProvider?: () => TaskStatus
  /** 单次 run 允许的工具调用次数上限；未设置表示不限制。 */
  readonly maxToolCalls?: number
  /** @internal 瞬态确认密钥；仅用于 v2 proof 验签，不落日志/事件/审计/公开投影。 */
  readonly confirmationSecret?: string
  /**
   * @internal 本次执行的规范工具调用标识；只用于内部命令/回执关联，
   * 不参与授权、幂等或 proof；缺省表示宿主内部操作未提供，绝不合成。
   */
  readonly toolCallId?: string
  /**
   * @internal UI 命令 sink：只产出待提交的内部命令，不直接外发/不写 store/SSE。
   * 缺省时 UI 工具一律确定性失败（PRECONDITION_FAILED / ui_sink_unavailable）。
   */
  readonly uiSink?: UiCommandSink
  /** 本次运行允许跳转的页面白名单（只放 path）。 */
  readonly routes?: readonly string[]
}

/**
 * @internal 宿主执行缝的单次工具调用。不是 spec/client/vue 公开 DTO。
 */
export interface ToolCall {
  readonly tool: string
  readonly args: Record<string, unknown>
  readonly toolCallId?: string
  /**
   * @internal W3a v2 治理 proof；仅宿主分发器在已校验持久 Decision/Operation 后瞬态传入，
   * 不落日志/事件/审计/公开投影。
   */
  readonly operationProof?: OperationProofToken
  /** @internal v2 proof 的期望绑定（持久 operationId/inputVersion/argsDigest/decisionId/actorId/exp）。 */
  readonly operationProofBinding?: OperationProofBinding
  /** 调用级幂等键；写工具必须提供并会透传给下游。 */
  readonly idempotencyKey?: string
}

/**
 * @internal runTool 的返回形状。不是 spec/client/vue 公开 DTO。
 */
export type ToolRunResult =
  | {
      readonly ok: true
      readonly tool: string
      readonly data: unknown
      readonly chart?: ToolChartPayload
      readonly elapsedMs: number
      readonly auditId: string
      readonly waitMs: number
    }
  | {
      readonly ok: false
      readonly code: ErrorCode
      readonly reason: string
      readonly details?: Record<string, unknown>
      readonly elapsedMs: number
      readonly waitMs: number
    }
