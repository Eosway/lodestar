import type { ErrorCode, ToolChartPayload, ToolKind } from '@eosway/lodestar-spec'

import { CHART_MAX_BYTES, CHART_MAX_POINTS, CHART_MAX_SERIES } from '../exec/chart.js'

/**
 * W1b：持久 `SessionEntry` 领域类型。
 *
 * 这里是 W1c 建表/映射与 W2a/W2b 纯投影的唯一形状来源（D2）：不引入中间 DTO。
 * 助手条目的可见正文与模型私有 opaque 状态显式分区；私有状态只允许出现在 `privateState`，
 * 字段名不得改名为通用的 `text`/`content`/`raw` 通道。
 */

export const SESSION_ENTRY_KINDS = ['user_input', 'assistant_message', 'tool_result', 'system_revision', 'summary'] as const
export type SessionEntryKind = (typeof SESSION_ENTRY_KINDS)[number]

/** 工具结果结局闭集：不含 `unknown`（未解决 unknown 写操作不产生 ToolResultEntry）。 */
export const TOOL_RESULT_OUTCOMES = ['succeeded', 'failed', 'rejected', 'expired', 'cancelled'] as const
export type ToolResultOutcome = (typeof TOOL_RESULT_OUTCOMES)[number]

/** 摘要压缩策略闭集；`SummaryEntry.strategy` 与 `SummaryEntryView.strategy` 共用此词表。 */
export const SUMMARY_STRATEGIES = ['rolling-model-v1', 'hierarchical-model-v1'] as const
export type SummaryStrategy = (typeof SUMMARY_STRATEGIES)[number]

/** 决定 62 第 4 节数值上限（公开导出，W1c 与事件层直接复用）。 */
export const TOOL_RESULT_TEXT_MAX_BYTES = 64 * 1024
/** 最终序列化 `userSuppliedInputs` metadata JSON 的 UTF-8 上限（含 key、转义、flags）。 */
export const TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES = 4 * 1024
/** 单条 receipt 的字段数上限；极端 skeleton 的 omittedFieldCount 也以此为界。 */
export const MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS = 256
/** 模型可见执行回执的固定边界（只存在于 ToolResultMessage.content 的文本内）。 */
export const TOOL_EXECUTION_RECEIPT_OPEN = '[lodestar-tool-execution-receipt:v1]'
export const TOOL_EXECUTION_RECEIPT_CLOSE = '[/lodestar-tool-execution-receipt:v1]'
export const TOOL_RESULT_CHART_MAX_BYTES = CHART_MAX_BYTES
export const TOOL_RESULT_CHART_MAX_POINTS = CHART_MAX_POINTS
export const TOOL_RESULT_CHART_MAX_SERIES = CHART_MAX_SERIES
export const ASSISTANT_TEXT_MAX_BYTES = 64 * 1024
/** 摘要正文只进模型上下文；W1b 选择与助手可见正文同量级上界，超限显式失败。 */
export const SUMMARY_TEXT_MAX_BYTES = 64 * 1024
/** 单条持久业务事件序列化载荷上限（UTF-8 字节），不静默截断。 */
export const EVENT_PAYLOAD_MAX_BYTES = 96 * 1024
/** 与 apps/server/src/http/routes-runs.ts 的 maxInputLength 同口径（UTF-16 字符数）。 */
export const USER_INPUT_MAX_CHARS = 2000
/** 单次工具参数脱敏后的展示/模型槽位上限；超限由 redact 截断并在持久字段中显式包装。 */
export const TOOL_ARGUMENTS_MAX_BYTES = 8 * 1024

/** 助手模型私有 opaque 状态；只允许以下独立键，永不进 SessionEntryView/事件/日志/投影。 */
export interface AssistantPrivateState {
  /** 隐藏推理正文。 */
  readonly reasoning?: string
  /** 提供商思考签名。 */
  readonly thinkingSignature?: string
  /** 提供商加密推理状态。 */
  readonly encrypted_content?: string
}

export interface SessionEntryBase {
  readonly id: string
  readonly conversationId: string
  /** 会话内条目序（严格递增）；与 run 事件 seq 独立。 */
  readonly seq: number
  /** ISO-8601 时间戳。 */
  readonly createdAt: string
  readonly runId?: string
}

export interface UserInputEntry extends SessionEntryBase {
  readonly kind: 'user_input'
  readonly text: string
}

export interface AssistantToolCall {
  readonly operationId: string
  /** 仅用于把工具卡挂回模型消息调用槽；缺省时模型槽位使用 operationId。 */
  readonly toolCallId?: string
  readonly toolName: string
  readonly toolKind: ToolKind
  /** 已脱敏参数（公开视图与模型输入共用；原文不落此字段）。 */
  readonly arguments: Readonly<Record<string, unknown>>
  /** 已脱敏参数摘要（若提供；同样经 redact 出口）。 */
  readonly argsSummary?: Readonly<Record<string, unknown>>
  /** 已脱敏参数快照（与 ApprovalWaitView.argsRedacted 同口径）。 */
  readonly argsRedacted?: Readonly<Record<string, unknown>>
}

export interface AssistantMessageEntry extends SessionEntryBase {
  readonly kind: 'assistant_message'
  /** 模型步骤尝试号（可选元数据；不进公开视图）。 */
  readonly attempt?: number
  /** 仅用户可见正文；UTF-8 ≤ ASSISTANT_TEXT_MAX_BYTES，超限模型步骤显式失败。 */
  readonly text: string
  /** 该消息发出的工具调用，按出现顺序。 */
  readonly toolCalls: readonly AssistantToolCall[]
  /** 模型私有 opaque 状态；仅 server-internal，永不进入视图/事件/日志/投影。 */
  readonly privateState?: AssistantPrivateState
}

/** 用户经 wait input form 提交的单个字段；普通值与 masked 值严格两态。 */
export type ToolUserSuppliedInputField =
  { readonly path: string; readonly value: unknown } | { readonly path: string; readonly masked: true; readonly value: '***' }

/**
 * 宿主随 tool_result 持久化/展示的执行元数据快照。
 *
 * 固定完整/预览形态四键：via, inputVersion, fields, truncated。极端 skeleton 仅在无法保留字段时
 * 使用七键（含 flags 且 fields 必须为空）。该结构是用户来源的不可信数据，不是系统指令、授权或 proof。
 */
export interface ToolUserSuppliedInputs {
  readonly via: 'lodestar_wait_form'
  readonly inputVersion: number
  readonly fields: readonly ToolUserSuppliedInputField[]
  readonly truncated: boolean
  readonly fieldsComplete?: false
  readonly fieldPathsTruncated?: true
  readonly omittedFieldCount?: number
}

export interface ToolResultEntry extends SessionEntryBase {
  readonly kind: 'tool_result'
  readonly operationId: string
  readonly status: ToolResultOutcome
  /** 已脱敏且有界正文；UTF-8 ≤ TOOL_RESULT_TEXT_MAX_BYTES。 */
  readonly text: string
  readonly truncated: boolean
  readonly isError: boolean
  /** 任务级结局码；OPERATION_OUTCOME_UNKNOWN 不允许出现在本条。 */
  readonly code?: ErrorCode
  /** 已脱敏且有界图表（≤32 KiB / 200 点 / 8 系列）。 */
  readonly chart?: ToolChartPayload
  /** 宿主生成的 wait-form 执行元数据；仅真实 input submission 存在；owner-visible、已脱敏。 */
  readonly userSuppliedInputs?: ToolUserSuppliedInputs
}

export interface SystemSectionRef {
  readonly id: string
  readonly order: number
}

export interface SystemRevisionEntry extends SessionEntryBase {
  readonly kind: 'system_revision'
  readonly revision: number
  readonly changedSections: readonly SystemSectionRef[]
  readonly toolsAdded?: readonly string[]
  readonly toolsRemoved?: readonly string[]
}

export interface SummaryEntry extends SessionEntryBase {
  readonly kind: 'summary'
  readonly runId: string
  readonly attempt: number
  readonly summaryId: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly coversCount: number
  readonly strategy: SummaryStrategy
  readonly generatedAt: string
  readonly model?: string
  readonly budget: number
  /** 不可变摘要正文；仅 server-internal，进模型上下文非 system 区，不对外 API。 */
  readonly text: string
}

export type SessionEntry = UserInputEntry | AssistantMessageEntry | ToolResultEntry | SystemRevisionEntry | SummaryEntry

export type FieldSensitivity = 'server-internal' | 'owner-visible' | 'secret-never-store'

export interface FieldSensitivityRow {
  readonly entryKind: SessionEntryKind | '*'
  readonly field: string
  readonly sensitivity: FieldSensitivity
  readonly note?: string
}

/**
 * 完整字段敏感性分类表。
 *
 * - `owner-visible`：经 `toSessionEntryView` 白名单投影后可给会话所有者；含敏感键的值仍先过 redact。
 * - `server-internal`：只在服务端内部/模型上下文使用，不进公开视图/事件/日志。
 * - `secret-never-store`：任何 SessionEntry 字段都不得携带；只用于类型禁令与评审对照。
 */
export const SESSION_ENTRY_FIELD_SENSITIVITY: readonly FieldSensitivityRow[] = [
  { entryKind: '*', field: 'id', sensitivity: 'owner-visible' },
  { entryKind: '*', field: 'kind', sensitivity: 'owner-visible' },
  { entryKind: '*', field: 'conversationId', sensitivity: 'owner-visible' },
  { entryKind: '*', field: 'seq', sensitivity: 'owner-visible', note: '会话内序号，与 run 事件 seq 独立' },
  { entryKind: '*', field: 'createdAt', sensitivity: 'owner-visible' },
  { entryKind: '*', field: 'runId', sensitivity: 'owner-visible' },

  { entryKind: 'user_input', field: 'text', sensitivity: 'owner-visible', note: '按既有 2000 字符上限保存，不追加省略标记' },

  { entryKind: 'assistant_message', field: 'text', sensitivity: 'owner-visible', note: '仅可见正文；redact 掩码，≤64 KiB' },
  { entryKind: 'assistant_message', field: 'attempt', sensitivity: 'server-internal' },
  { entryKind: 'assistant_message', field: 'toolCalls', sensitivity: 'owner-visible' },
  { entryKind: 'assistant_message', field: 'toolCalls[].operationId', sensitivity: 'owner-visible' },
  { entryKind: 'assistant_message', field: 'toolCalls[].toolCallId', sensitivity: 'owner-visible' },
  { entryKind: 'assistant_message', field: 'toolCalls[].toolName', sensitivity: 'owner-visible' },
  { entryKind: 'assistant_message', field: 'toolCalls[].toolKind', sensitivity: 'owner-visible' },
  { entryKind: 'assistant_message', field: 'toolCalls[].arguments', sensitivity: 'owner-visible', note: '必须已脱敏' },
  { entryKind: 'assistant_message', field: 'toolCalls[].argsSummary', sensitivity: 'owner-visible', note: '必须已脱敏' },
  { entryKind: 'assistant_message', field: 'toolCalls[].argsRedacted', sensitivity: 'owner-visible', note: '必须已脱敏' },
  { entryKind: 'assistant_message', field: 'privateState', sensitivity: 'server-internal', note: '仅模型私有 opaque 状态，永不对外/进投影' },
  { entryKind: 'assistant_message', field: 'privateState.reasoning', sensitivity: 'server-internal', note: '隐藏推理，永不导出' },
  { entryKind: 'assistant_message', field: 'privateState.thinkingSignature', sensitivity: 'server-internal', note: '思考签名，永不导出' },
  { entryKind: 'assistant_message', field: 'privateState.encrypted_content', sensitivity: 'server-internal', note: '加密推理状态，永不导出' },

  { entryKind: 'tool_result', field: 'operationId', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'status', sensitivity: 'owner-visible', note: '结局五值，不含 unknown' },
  { entryKind: 'tool_result', field: 'text', sensitivity: 'owner-visible', note: 'redact 掩码，≤64 KiB，truncated 显式' },
  { entryKind: 'tool_result', field: 'truncated', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'isError', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'code', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'chart', sensitivity: 'owner-visible', note: 'redact 掩码，≤32 KiB / 200 点 / 8 系列' },
  { entryKind: 'tool_result', field: 'chart.kind', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'chart.title', sensitivity: 'owner-visible', note: 'redact 掩码' },
  { entryKind: 'tool_result', field: 'chart.x', sensitivity: 'owner-visible', note: 'redact 掩码' },
  { entryKind: 'tool_result', field: 'chart.series.name', sensitivity: 'owner-visible', note: 'redact 掩码' },
  { entryKind: 'tool_result', field: 'chart.series.y', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'chart.xLabel', sensitivity: 'owner-visible', note: 'redact 掩码' },
  { entryKind: 'tool_result', field: 'chart.yLabel', sensitivity: 'owner-visible', note: 'redact 掩码' },
  { entryKind: 'tool_result', field: 'chart.truncated', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs', sensitivity: 'owner-visible', note: '宿主生成的已脱敏用户表单提交快照' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.via', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.inputVersion', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.fields', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.fields[].path', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.fields[].value', sensitivity: 'owner-visible', note: '已脱敏；普通值不得为字符串 ***' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.fields[].masked', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.truncated', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.fieldsComplete', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.fieldPathsTruncated', sensitivity: 'owner-visible' },
  { entryKind: 'tool_result', field: 'userSuppliedInputs.omittedFieldCount', sensitivity: 'owner-visible' },

  { entryKind: 'system_revision', field: 'revision', sensitivity: 'owner-visible' },
  { entryKind: 'system_revision', field: 'changedSections', sensitivity: 'owner-visible', note: '仅 id/order，不含提示词正文' },
  { entryKind: 'system_revision', field: 'changedSections[].id', sensitivity: 'owner-visible' },
  { entryKind: 'system_revision', field: 'changedSections[].order', sensitivity: 'owner-visible' },
  { entryKind: 'system_revision', field: 'toolsAdded', sensitivity: 'owner-visible' },
  { entryKind: 'system_revision', field: 'toolsRemoved', sensitivity: 'owner-visible' },

  { entryKind: 'summary', field: 'summaryId', sensitivity: 'owner-visible' },
  { entryKind: 'summary', field: 'fromSeq', sensitivity: 'owner-visible' },
  { entryKind: 'summary', field: 'toSeq', sensitivity: 'owner-visible' },
  { entryKind: 'summary', field: 'coversCount', sensitivity: 'owner-visible' },
  { entryKind: 'summary', field: 'strategy', sensitivity: 'owner-visible', note: '策略闭集 SUMMARY_STRATEGIES' },
  { entryKind: 'summary', field: 'generatedAt', sensitivity: 'owner-visible' },
  { entryKind: 'summary', field: 'model', sensitivity: 'owner-visible' },
  { entryKind: 'summary', field: 'runId', sensitivity: 'owner-visible' },
  { entryKind: 'summary', field: 'attempt', sensitivity: 'server-internal' },
  { entryKind: 'summary', field: 'budget', sensitivity: 'server-internal' },
  { entryKind: 'summary', field: 'text', sensitivity: 'server-internal', note: '不可变摘要正文，仅模型上下文非 system 区，不对外 API' },

  { entryKind: '*', field: 'proofToken', sensitivity: 'secret-never-store', note: '禁止作为 SessionEntry 字段' },
  { entryKind: '*', field: 'proof', sensitivity: 'secret-never-store', note: '禁止作为 SessionEntry 字段' },
  { entryKind: '*', field: 'OperationProofBinding', sensitivity: 'secret-never-store', note: '禁止作为 SessionEntry 字段' },
  { entryKind: '*', field: 'operationProofBinding', sensitivity: 'secret-never-store', note: '禁止作为 SessionEntry 字段' },
  { entryKind: '*', field: 'confirmationSecret', sensitivity: 'secret-never-store', note: '禁止作为 SessionEntry 字段' },
  { entryKind: '*', field: 'authorization', sensitivity: 'secret-never-store', note: 'Authorization 头禁止落任何条目/日志' },
  { entryKind: '*', field: 'Authorization', sensitivity: 'secret-never-store', note: 'Authorization 头禁止落任何条目/日志' },
  { entryKind: '*', field: 'secretFormValues', sensitivity: 'secret-never-store', note: 'secret:true 表单值仅内部操作参数，禁止入条目/事件/日志' },
  { entryKind: '*', field: 'password', sensitivity: 'secret-never-store', note: '凭证字段禁止落条目' },
  { entryKind: '*', field: 'credentials', sensitivity: 'secret-never-store', note: '凭证字段禁止落条目' },
]

/** 类型级禁令：这些键永远不得成为任何 SessionEntry 的字段。 */
export const FORBIDDEN_SESSION_ENTRY_FIELDS = [
  'proofToken',
  'proof',
  'OperationProofBinding',
  'operationProofBinding',
  'confirmationSecret',
  'authorization',
  'Authorization',
  'secretFormValues',
  'password',
  'credentials',
] as const
export type ForbiddenSessionEntryField = (typeof FORBIDDEN_SESSION_ENTRY_FIELDS)[number]

export type SessionEntryErrorCode =
  | 'invalid_entry'
  | 'user_input_too_large'
  | 'assistant_text_too_large'
  | 'summary_text_too_large'
  | 'unknown_outcome_not_allowed'
  | 'tool_arguments_too_large'
  | 'invalid_chart'
  | 'summary_coverage_invalid'
  | 'event_payload_too_large'
  | 'event_payload_unserializable'

export class SessionEntryError extends Error {
  readonly code: SessionEntryErrorCode

  constructor(code: SessionEntryErrorCode, message: string) {
    super(message)
    this.name = 'SessionEntryError'
    this.code = code
  }
}
