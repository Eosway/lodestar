import type { DecisionAction, InputSubmitRequest, RunEvent, TransientDeltaFrame } from '@eosway/lodestar-spec'

/**
 * 公开 DTO 一律转出 spec 新契约（`packages/lodestar-spec/src/run.ts`），client 不另写第二份形状。
 */
export type {
  ArchiveConversationResponse,
  ApprovalWaitView,
  AssistantToolCallView,
  AssistantMessageEntryView,
  CancelRunResponse,
  CapabilitiesCatalogView,
  CapabilityToolView,
  ConversationDetail,
  ConversationListResponse,
  ConversationSummary,
  CreateConversationOptions,
  CreateConversationResponse,
  CreateRunRequest,
  CreateRunResponse,
  DecisionAction,
  DecisionRecordedView,
  DecisionRequest,
  DecisionView,
  EntriesPageResponse,
  EntryAppendedView,
  InvalidWaitInputDetails,
  InputSubmissionView,
  InputSubmitRequest,
  InputSubmittedView,
  InputWaitView,
  MessageCompletedView,
  OperationOutcome,
  OperationStatus,
  OperationUpdatedView,
  OperationView,
  RenameConversationResponse,
  ReauthorizeRequest,
  ReauthorizeResponse,
  ResumeCredentialsRequest,
  ResumeCredentialsResponse,
  RunAuthorizationView,
  RunEvent,
  RunEventEnvelope,
  RunEventType,
  RunFailure,
  RunFinishedPayload,
  RunSnapshot,
  RunStatus,
  RunStatusPayload,
  RunTerminalStatus,
  RunView,
  SessionEntryView,
  StreamReadyControl,
  SessionEntryViewKind,
  SummaryEntryView,
  SystemRevisionEntryView,
  ToolResultEntryView,
  TransientDeltaFrame,
  UiHighlightIssuedView,
  UiNavigateIssuedView,
  UiToastIssuedView,
  UserInputEntryView,
  WaitClosedView,
  WaitFormFieldView,
  WaitFormView,
  WaitKind,
  WaitListResponse,
  WaitOpenedView,
  WaitStatus,
  WaitView,
} from '@eosway/lodestar-spec'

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
  /**
   * @deprecated B1 兼容字段，已忽略；SDK 仍可能为旧服务端发送权限头，新治理链不读取。
   * 缺省或空数组表示「不声明权限」，此时不发 `X-Lodestar-Permissions`。
   */
  readonly permissions?: readonly string[]
}

export interface RequestOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/** N7 的可选请求头/传输控制；请求体就是 spec 的 `CreateRunRequest`。 */
export interface CreateRunOptions extends RequestOptions {
  readonly idempotencyKey?: string
}

/** N3 的请求体（乐观版本 + 补参值）与可选幂等键。 */
export interface SubmitFormOptions extends InputSubmitRequest {
  readonly idempotencyKey?: string
}

/** N2 的请求体只表达裁决本身；`DecisionRequest` 是唯一形状。 */
export type DecideApprovalOptions = { readonly decision: DecisionAction }

/** N9 的续读游标：`afterSeq` 是会话条目序，和 run 事件 `seq` 是两套序号。 */
export interface ConversationEntriesQuery {
  readonly afterSeq?: number
  readonly limit?: number
}

/** `getRunEvents` 经 N6 `after` 重放持久事件时的订阅选项。 */
export interface RunEventsQuery extends RequestOptions {
  readonly after?: number
  readonly lastEventId?: string | number
  readonly reconnect?: boolean | ReconnectOptions
}

/** N6 的 `Last-Event-ID` / `after` 游标只能是非负安全整数。 */
export type EventCursor = number | string

export interface ReconnectOptions {
  readonly maxAttempts?: number
  readonly initialDelayMs?: number
  readonly maxDelayMs?: number
}

/**
 * N6 持久事件游标句柄。
 *
 * `alignTo(snapshotLastEventSeq)` 把 N5 快照已经覆盖的进度并入去重下限：
 * 此后再收到 `seq <= snapshot.lastEventSeq` 的持久帧一律丢弃；游标只前进不后退。
 */
export interface EventStreamCursor {
  /** 当前去重游标（只增不减）。 */
  readonly cursor: number
  alignTo(snapshotLastEventSeq: number): void
}

export interface SubscribeEventsOptions {
  readonly signal?: AbortSignal
  /** 优先于 `after`：首连即用 `Last-Event-ID`。 */
  readonly lastEventId?: string | number
  /** 无 `lastEventId` 时作为首连 query `after` 发出；缺省 0。 */
  readonly after?: number
  /** 已知的 N5 快照进度：首连前即把游标抬到该值。 */
  readonly snapshotLastEventSeq?: number
  readonly reconnect?: boolean | ReconnectOptions
  /** 每次只收持久事件（`event: run-event`）；重复/已被快照覆盖的帧不会走到这里。 */
  readonly onEvent: (event: RunEvent) => void
  /** 只收 `message.delta` / `tool.call.generated` / `ui.highlight.issued` / `ui.toast.issued` 瞬态帧；它不推进游标。 */
  readonly onDelta?: (frame: TransientDeltaFrame) => void
  /** 每次建立连接（首连或重连）读流前调用：实时窗口复位，直到收到合法 `stream-ready`。 */
  readonly onStreamReset?: () => void
  /** 只在收到合法无 id 五键控制标记 `stream-ready` 后调用；参数是本次固定窗口元数据。 */
  readonly onStreamReady?: (ready: { readonly throughSeq: number; readonly terminal: boolean }) => void
  /** 已知瞬态帧或控制标记畸形时报告诊断；不中断持久流，也不推进游标。 */
  readonly onDiagnostic?: (diagnostic: StreamDiagnostic) => void
  /** 流建立前收到游标句柄；快照晚到时可调用 `alignTo(snapshot.lastEventSeq)`。 */
  readonly onCursorReady?: (cursor: EventStreamCursor) => void
  /** 正常终局结束每订阅最多一次；lastEventSeq 为最后接收或已应用同 Run 快照对齐的游标。 */
  readonly onEnd?: (end: { readonly lastEventSeq: number; readonly terminal: true }) => void
}

/** SSE 已知非持久帧的诊断；未知事件名安全忽略，不产生诊断。 */
export interface StreamDiagnostic {
  readonly code: 'invalid_transient_frame' | 'invalid_stream_control'
  readonly event: string
  readonly reason: string
}

export interface ReauthorizeRunOptions extends RequestOptions {
  /** 必需且非空，最长 128 字符。 */
  readonly idempotencyKey: string
}

export interface LodestarClientOptions {
  readonly baseUrl: string
  readonly headers?: HeaderProvider
  /**
   * 收到 401 时的通知（仅回调：不跳页、不抛、不改写响应）。
   *
   * HTTP 与 SSE 的 401 都会走到这里。回调抛错不影响这次请求——401 仍然按原样抛给调用方。
   */
  readonly onUnauthorized?: () => void
  readonly fetch?: typeof fetch
}
