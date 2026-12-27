/**
 * 给上层封装层（如 `@eosway/lodestar-vue`）的稳定面。
 *
 * 这是 `@eosway/lodestar-client` 的**第二个入口**，与 `index.ts` 并列而非替代：`index.ts`
 * 的导出面保持原样，既有使用者的导入路径不变。上层封装包从这里一次性拿到「造 client 需要
 * 的一切」——构造函数、请求/响应类型、错误类型与错误码、身份头编解码——从而只依赖一个包，
 * 不必再让使用者自己装 client（pnpm 隔离的 node_modules 下那是幽灵依赖）。
 *
 * 身份头编解码**转出**自 `@eosway/lodestar-spec`，实现留在 spec：主仓已在 spec 落了
 * format/parse 双向实现，这里再写一份就会和线上协议漂移。
 */

export {
  formatIdentityHeader,
  formatPermissionsHeader,
  IdentityEncodingError,
  type IdentityEncodingField,
  type IdentityEncodingProblem,
  type IdentityHeaderInput,
} from '@eosway/lodestar-spec'

export { LodestarClient, createLodestarClient } from './client.js'

/** 身份头装配：把 `identity()` 变成 `LodestarClientOptions.headers` 能用的头提供者。 */
export { identityHeaders } from './identity-headers.js'

export { LodestarError, WIRE_ERROR_CODES, errorForStatus, type LodestarErrorCode, type LodestarErrorOptions, type WireErrorCode } from './errors.js'

export type {
  ArchiveConversationResponse,
  ApprovalWaitView,
  AssistantToolCallView,
  AssistantMessageEntryView,
  CancelRunResponse,
  CapabilitiesCatalogView,
  CapabilityToolView,
  ConversationEntriesQuery,
  ConversationDetail,
  ConversationListResponse,
  ConversationSummary,
  CreateConversationOptions,
  CreateConversationResponse,
  CreateRunRequest,
  CreateRunOptions,
  CreateRunResponse,
  DecideApprovalOptions,
  DecisionAction,
  DecisionRecordedView,
  DecisionRequest,
  DecisionView,
  EntriesPageResponse,
  EntryAppendedView,
  EventCursor,
  EventStreamCursor,
  HeaderProvider,
  InvalidWaitInputDetails,
  InputSubmissionView,
  InputSubmitRequest,
  InputSubmittedView,
  InputWaitView,
  LodestarClientOptions,
  LodestarIdentity,
  MessageCompletedView,
  OperationOutcome,
  OperationStatus,
  OperationUpdatedView,
  OperationView,
  ReconnectOptions,
  ReauthorizeRequest,
  ReauthorizeResponse,
  ReauthorizeRunOptions,
  RenameConversationResponse,
  RequestOptions,
  RunAuthorizationView,
  RunEvent,
  RunEventEnvelope,
  RunEventType,
  RunEventsQuery,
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
  SubmitFormOptions,
  SubscribeEventsOptions,
  StreamDiagnostic,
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
} from './types.js'
