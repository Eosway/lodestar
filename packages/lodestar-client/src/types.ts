import type { ConfirmationRequiredPayload, ErrorCode, RouteHint, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'

/**
 * `GET /capabilities` 的响应形状（含诊断）。
 *
 * 形状定义在 spec：它过线、服务端与 client 必须说的是同一份。这里只做转出，不给第二份定义——
 * 两份定义迟早会漂移，而漂移的表现是「面板拿到的字段永远不出现」，没有任何测试会红。
 */
export type { CapabilitiesView, CapabilityToolView, CapsetDiagnosticView, WithheldCapabilityView } from '@eosway/lodestar-spec'

export interface RunSummary {
  readonly id: string
  readonly taskId?: string
  readonly ownerId: string
  readonly ownerName?: string
  readonly status: TaskStatus
  readonly input: string
  readonly createdAt: string
  readonly startedAt?: string
  readonly endedAt?: string
  readonly errorCode?: ErrorCode
  /**
   * 归档时间（ISO 字符串）。
   *
   * **未归档时服务端会省略该键**：库里是 `archived_at TEXT` 且映射成 `string | undefined`，
   * JSON 序列化把 `undefined` 整个丢掉，所以线上拿到的对象里根本没有 `archivedAt`（不是 `null`）。
   * 判归档请写 `archivedAt !== undefined`，不要写 `=== null`。
   */
  readonly archivedAt?: string
}

export interface ToolInvocationSummary {
  readonly id: string
  readonly runId: string
  readonly taskId?: string
  readonly stepIndex?: number
  readonly capset?: string
  readonly capsetVersion?: string
  readonly tool: string
  readonly argsHash: string
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly elapsedMs: number
  readonly createdAt: string
  /** 脱敏后的工具入参；只有工具声明了 `audit.logInput: true` 才有。`truncated` 表示已退化成 JSON 字符串。 */
  readonly inputPayload?: { readonly value: unknown; readonly truncated: boolean }
  /**
   * 输出载荷：`summary` 是 `{ keys, bytes, keysTruncated }`，`full` 是脱敏值；只有声明了
   * `audit.logOutput` 才有。`keys` 最多 32 个、`keysTruncated` 表示被截过、`bytes` 恒为原文体积。
   * 新写入的行总是带 `keysTruncated`；本字段引入之前落库的老行没有它，按「未截断」读。
   */
  readonly outputPayload?: { readonly mode: 'summary' | 'full'; readonly value: unknown; readonly truncated: boolean }
}

export interface RunDetail {
  readonly run: RunSummary
  /**
   * 该 run 已归档：`runs.archived_at` 有值，事件已被清理。
   *
   * 服务端 `GET /runs/:runId` 对归档 run **仍返回 200**（刻意保留，供客户端校正终态），但
   * `GET /runs/:runId/events`（含 `/events/history`）会返回 404 `run_archived`。
   *
   * 必填：该端点**总是**返回这个布尔（`archived: run.archivedAt !== undefined`），标可选等于撒谎。
   */
  readonly archived: boolean
  readonly invocations: readonly ToolInvocationSummary[]
}

export interface EventQuery {
  readonly after?: number
  readonly limit?: number
}

/**
 * 历史事件（`GET /runs/:runId/events/history` 的 `items`）。
 *
 * 字段与 SSE 帧同源（都从 spec 的 `SseEnvelope` 派生），但历史记录**没有**协议版本 `v`，
 * 也没有 SSE 帧里可选的 `taskId`：服务端返回的是持久化记录，`v` 只在实时流上补齐。
 */
export type RunEventItem = Pick<SseEnvelope, 'runId' | 'seq' | 'type' | 'at' | 'payload'>

export interface EventPage {
  readonly items: readonly RunEventItem[]
  readonly nextAfter: number | null
  /**
   * run 的权威状态（库里 `runs.status`）。
   *
   * `nextAfter === null && isTerminal(status)` → 不会再有新事件；
   * `nextAfter === null && !isTerminal(status)` → 当前页已到最新，后续事件仍会产生。
   */
  readonly status: TaskStatus
}

export interface InvocationQuery {
  readonly tool?: string
  readonly ok?: boolean
  readonly limit?: number
  readonly offset?: number
}

export interface InvocationPage {
  readonly items: readonly ToolInvocationSummary[]
  readonly total: number
}

export interface RunListFilter {
  readonly status?: TaskStatus
  readonly limit?: number
  /**
   * 是否连已归档的 run 一起列出。服务端默认**不含**归档行；不传与传 `false` 等价（向后兼容）。
   * 线上参数是 `?includeArchived=true|false`。
   */
  readonly includeArchived?: boolean
}

export interface RunListResponse {
  readonly items: readonly RunSummary[]
}

export interface CreateRunResponse {
  readonly runId: string
  /** 命中提交层幂等键时返回 true，此时 runId 是已有任务。 */
  readonly replayed?: boolean
}

/**
 * 按提交键查回一条 run 的结果。
 *
 * 只含「哪条 run、它现在什么状态」——足以让丢了 runId 的客户端决定「还要不要停」，
 * 不足以当发现接口用（服务端按 actor 限定，别人的 run 一律当未命中）。
 */
export interface IdempotencyLookup {
  readonly runId: string
  readonly status: TaskStatus
}

/**
 * 待确认请求。
 *
 * 直接复用 spec 的 `ConfirmationRequiredPayload`（即 `confirmation.required` 事件的载荷），不复制字段：
 * 事件与确认端点共用同一个 `confirmationId`，两处各抄一份迟早会漂移成「弹窗显示 A、提交 B」。
 * `argsRedacted` 是服务端 `redact()` 的产物，类型上只能是 `unknown`——客户端不得二次脱敏或拼装。
 */
export type ConfirmationRequest = ConfirmationRequiredPayload

/** 人的三个选择，与端点 `body.decision` 同值。 */
export type ConfirmationDecision = 'confirm' | 'comment' | 'cancel'

/**
 * 服务端记录下来的结论：三个选择之一，或等待超时。
 *
 * 409 `confirmation_already_decided` 的 body 会带 `decision`，可能是 `expired`——
 * UI 必须能把「已经确认过」与「已经过期」分开显示，所以这里不把它们合并成一个布尔。
 */
export type ConfirmationOutcome = ConfirmationDecision | 'expired'

export interface ConfirmRunInput {
  readonly decision: ConfirmationDecision
  /** 仅 `decision === 'comment'` 时上行（服务端要求它非空且 ≤500 字符）；其余决策即便传了也不发。 */
  readonly comment?: string
}

export interface ConfirmRunResponse {
  readonly confirmationId: string
  readonly decision: ConfirmationDecision
  /** 令牌/等待的到期时刻，ISO 字符串；倒计时只用它，客户端不自行推算 TTL。 */
  readonly expiresAt: string
}

export type HeaderProvider = () => HeadersInit | Promise<HeadersInit>

/**
 * 接入方的身份：令牌与身份头需要的信息。
 *
 * 它不描述「哪个 run」，只描述「以谁的身份调」——所以放在 client 层，与 `LodestarClient` 同包：
 * 拼三个请求头是 client 装配的一部分，不是 Vue 绑定的事。
 */
export interface LodestarIdentity {
  /** 裸令牌，原样进 `Authorization`；**不要**自己加 `Bearer `。 */
  readonly token: string
  readonly id: string
  readonly name: string
  /** 缺省或空数组表示「不声明权限」，此时不发 `X-Lodestar-Permissions`。 */
  readonly permissions?: readonly string[]
}

export interface RequestOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface CreateRunOptions extends RequestOptions {
  readonly idempotencyKey?: string
  /**
   * 客户端声明的可跳转页面：服务端拿它拼 system prompt，并在执行时当白名单。
   * 不传就不随 body 发送——与今天的行为完全一致。
   */
  readonly routes?: readonly RouteHint[]
}

export interface LodestarClientOptions {
  readonly baseUrl: string
  readonly headers?: HeaderProvider
  /**
   * 收到 401 时的通知（仅回调：不跳页、不抛、不改写响应）。
   *
   * HTTP 与 SSE 的 401 都会走到这里。回调抛错不影响这次请求——401 仍然按原样抛给调用方，
   * 否则「登录过期」会被报成「网络断了」。401 的真源头是响应，所以它属于 client，不属于 `headers`。
   */
  readonly onUnauthorized?: () => void
  readonly fetch?: typeof fetch
}

export interface ReconnectOptions {
  readonly maxAttempts?: number
  readonly initialDelayMs?: number
  readonly maxDelayMs?: number
}

export interface SubscribeEventsOptions {
  readonly signal?: AbortSignal
  readonly lastEventId?: string | number
  readonly onEvent: (event: SseEnvelope) => void
  readonly onEnd?: () => void
  /** 默认关闭；开启后在可重试错误/提前 EOF 时携带 Last-Event-ID 重连。 */
  readonly reconnect?: boolean | ReconnectOptions
}
