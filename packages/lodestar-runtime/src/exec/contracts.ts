import type { Actor } from '@eosway/lodestar-core'
import type { ErrorCode, Granularity, RiskLevel, TaskStatus, ToolChartPayload, UiNavigatePayload } from '@eosway/lodestar-spec'

import type { AuditSink } from '../audit.js'
import type { OperationProofBinding, OperationProofToken } from '../governance/proof.js'
import type { ToolResultProjection } from '../loop/tool-projection.js'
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

/**
 * 模型可见文本的落库接缝。
 *
 * 正文既不在事件流里（`tool.end` 只带结构投影，正文进去会突破既有边界），也不在审计事件里
 * （审计写在 clamp 之前，看不到模型实际收到的那份文本），所以只能由这里单独交出去。
 * 实现方只负责存；回放怎么渲染由读侧决定。
 */
export interface ToolResultRecorder {
  /**
   * 记录模型当轮看到的工具结果正文。同一 toolCallId 只记一次；后到者覆盖。
   * `bytes` 是文本的真实 UTF-8 字节数（不是字符数）；`truncated` 沿用 clamp 的判定；
   * `projection` 是同一次调用产出的保结构投影，供历史注入使用（回放只渲染它，不回灌正文）。
   * `timing` 与 SSE `tool.end` 的 `elapsedMs`/`waitMs` 同源（同一份 `runTool` 结果，不另算），
   * 供宿主把它落进 `function_call_output`，历史过程块才能显示「每个工具耗时 / 其中多少在等人」。
   */
  recordModelVisibleText(
    toolCallId: string,
    text: string,
    bytes: number,
    truncated: boolean,
    projection?: ToolResultProjection,
    timing?: { readonly elapsedMs: number; readonly waitMs: number },
    /**
     * 给界面画的投影，与 `tool.end.chart` 同源。条目是历史重建的唯一来源：
     * 它不在这里交出去，重放就永远画不出这张图。失败臂没有它。
     */
    chart?: ToolChartPayload,
    /**
     * 这次调用缺了哪些必填参数（`tool.end.missing` 的落库副本）。只在入参校验失败
     * （`INPUT_SCHEMA_VIOLATION`）且有 `required` 缺项时传：成功臂、类型错、权限拒、其它失败臂
     * **一律不传**（不是 `[]`：空数组会被读成「查过了，没缺」）。刷新后缺参表单靠它重建。
     */
    missing?: readonly string[]
  ): void
}

/**
 * 工具调用的落库接缝。
 *
 * 一次工具调用在存储里是两条事实：`function_call`（模型要了什么）与 `function_call_output`
 * （工具给了什么）。正文有 `ToolResultRecorder` 管，调用本身没有别的出口——审计事件带的是
 * 裁决与指纹，不是模型的原始入参。所以调用参数只能由这里单独交出去。
 */
export interface ToolCallRecorder {
  /**
   * 模型发出一次工具调用时同步交给宿主。**必须在工具执行前调用**：`function_call` 条目
   * 一定早于它的 output 落库，否则重放出来的条目序与模型当时看到的序对不上。
   *
   * `argumentsJson` 是唯一一次序列化的结果（`JSON.stringify(params)`），与交给工具的是同一个
   * 对象；实现方原样存，不要二次 stringify。
   */
  recordToolCall(toolCallId: string, toolName: string, argumentsJson: string): void
}

/**
 * 一次 run 的执行上下文。
 *
 * **同一个 run 的所有调用必须传同一个 ctx 对象**：写槽（`exec/write-slot.ts`）以对象身份记账，
 * `{ ...ctx }` 得到的是另一把锁——并行写检查会静默失效，而所有只看结果的测试仍是绿的。
 */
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
   * 挂起接缝。提供后，「需要确认且还没有令牌」的调用把审批交给宿主并结束本轮；
   * 缺省时该情形直接以 `CONFIRMATION_REQUIRED` 失败——runtime 里已经没有「等人」这条路了。
   */
  readonly approvalRequester?: ApprovalRequester
  /**
   * 前端平面的出口：`ui.navigate` 这类工具不访问后端，它的产出是一条要由界面执行的指令。
   *
   * 由调用方（`agent-runner`）接到事件流上。缺省时 `ui.navigate` 调用以
   * `INTERNAL/NAVIGATE_SINK_MISSING` 失败——「审计说成功、界面没动」比一次明确的失败更糟。
   */
  readonly navigate?: (payload: UiNavigatePayload) => void
  /**
   * 本次运行允许跳转的页面白名单（只放 path）。
   *
   * 缺省表示「没声明」——`ui.navigate` 照旧只校验 route 非空，行为与今天一致；
   * 声明后路由不在表里即 `INVALID_ARGUMENT/NAVIGATE_ROUTE_UNKNOWN`。
   * prompt 里的页面清单是建议，这里才是约束：只把白名单写进 prompt 等于没有白名单。
   */
  readonly routes?: readonly string[]
  /**
   * 模型可见文本的落库接缝。缺省时什么都不做：事件流、审计与返回形状与今天逐字节相同。
   */
  readonly toolResultRecorder?: ToolResultRecorder
  /**
   * 工具调用的落库接缝。缺省时什么都不做：入参序列化不会发生，事件流与返回形状与今天逐字节相同。
   */
  readonly toolCallRecorder?: ToolCallRecorder
}

/**
 * 一次「需要人批」的调用在被挂起时交给宿主的材料。
 *
 * 只是「告诉宿主有人要批，我要停了」——不是「等人给答复」：runtime 不再阻塞等人。
 * 宿主要用它落一条 `function_call` 条目（`approval_status='pending'`），
 * 批准后另起一轮带着令牌重放同一次调用。
 */
export interface ApprovalDraft {
  /** pi 的调用 id；与本轮写入的 `function_call` 条目同一个值。 */
  readonly toolCallId: string
  readonly tool: string
  readonly riskLevel: RiskLevel
  /** 与 `function_call.payload.arguments` 逐字节相同的那一份。 */
  readonly argumentsJson: string
  /** 入参摘要（`confirmationArgsDigest` 的结果），批准时铸令牌要用同一个值。 */
  readonly argsDigest: string
  /** 绝对时刻（epoch ms）。 */
  readonly expiresAt: number
}

/**
 * 挂起接缝：到确认处结束本轮，把审批交给宿主。
 *
 * pi 的循环没有暂停原语——工具里抛错只会变成一条 `isError` 结果继续跑，只有 abort signal
 * 能让循环停。所以实现方的义务是：把 draft 落成待审批条目，然后 abort 本轮自己的 controller。
 * `request` resolve 意味着 abort 已经交出，runtime 才返回。
 */
export interface ApprovalRequester {
  request(draft: ApprovalDraft): Promise<void>
}

export interface ToolCall {
  readonly tool: string
  readonly args: Record<string, unknown>
  /**
   * 产生这次调用的工具调用 id（pi 的 `toolCallId`，同一 run 内唯一）。
   *
   * 缺省是给直接调 `runTool` 的嵌入方留的：他们没有 pi 的调用 id，也还没有工具卡可挂。
   * `ui.navigate` 的载荷要求它必填，`runTool` 在缺省时用步号合成一个同 run 内唯一的值。
   */
  readonly toolCallId?: string
  /** 已获得的确认凭据；R2 起写工具必须提供。 */
  readonly confirmationToken?: string
  /**
   * @internal W3a v2 治理 proof；仅宿主分发器在已校验持久 Decision/Operation 后瞬态传入，
   * 不落日志/事件/审计/公开投影。提供时替代旧 v1 confirmationToken 走 verifyOperationProof。
   */
  readonly operationProof?: OperationProofToken
  /** @internal v2 proof 的期望绑定（持久 operationId/inputVersion/argsDigest/decisionId/actorId/exp）。 */
  readonly operationProofBinding?: OperationProofBinding
  /** 调用级幂等键；写工具必须提供并会透传给下游。 */
  readonly idempotencyKey?: string
}

export type ToolRunResult =
  | {
      readonly ok: true
      readonly tool: string
      readonly data: unknown
      /**
       * 图表投影（只有资产声明了 `ui.chart` 且响应里取得到全部点时才出现）。
       *
       * 它是「给界面画的」，不是审计载荷：不进审计、不落库，只随 `tool.end` 走一次。
       */
      readonly chart?: ToolChartPayload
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
