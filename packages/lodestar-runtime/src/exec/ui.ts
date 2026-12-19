import type { ToolKind } from '@eosway/lodestar-spec'

/**
 * @internal UI 工具 kind / 内部待提交命令模型（v41-ui-runtime）。
 *
 * 这里只定义宿主执行缝内部形状：命令由服务器 sink 在 `runTool` 内准备（prepared），
 * 结算后由 server 持久化 `ui.navigate.issued` 或发布瞬态帧；runtime 不写 store/SSE，也不直接发布。
 */

export const UI_TOOL_KINDS = ['ui.location', 'ui.target', 'ui.notice'] as const
export type UiToolKind = (typeof UI_TOOL_KINDS)[number]

export function isUiToolKind(kind: ToolKind): kind is UiToolKind {
  return (UI_TOOL_KINDS as readonly ToolKind[]).includes(kind)
}

/** 模型可见的成功措辞：命令已发出不代表页面/目标/提示已生效（无 ACK）。 */
export const UI_COMMAND_ISSUED_TEXT = '命令已发出，实际页面效果未确认'

interface UiCommandIdentity {
  readonly operationId: string
  readonly toolCallId?: string
}

/** @internal 服务器可保存/发布的内部 UI 命令；`data` 原样来自 runTool 成功臂。 */
export type UiCommand =
  | (UiCommandIdentity & {
      readonly command: 'navigate'
      readonly route: string
      readonly query?: Readonly<Record<string, string | number>>
    })
  | (UiCommandIdentity & {
      readonly command: 'highlight'
      readonly target: string
    })
  | (UiCommandIdentity & {
      readonly command: 'toast'
      readonly text: string
    })

/** @internal 送给 UI sink 的草稿：操作身份由 server sink 在 prepared 回执中补全。 */
export type UiCommandDraft =
  | {
      readonly command: 'navigate'
      readonly toolCallId?: string
      readonly route: string
      readonly query?: Readonly<Record<string, string | number>>
    }
  | {
      readonly command: 'highlight'
      readonly toolCallId?: string
      readonly target: string
    }
  | {
      readonly command: 'toast'
      readonly toolCallId?: string
      readonly text: string
    }

export type UiCommandSinkUnavailableReason = 'ui_consumer_unavailable' | 'ui_attempt_unavailable'

/**
 * @internal UI sink 回执：
 * - `prepared`：已为本次结算预留发布容量并返回持久 operationId（navigate 不要求在线订阅者）；
 *   服务器须在 `runTool` 返回成功后结算事务并提交该命令；失败则丢弃，不得发布。
 * - `unavailable`：确定性未派发；runtime 转成 PRECONDITION_FAILED 失败（outbound:false）。
 *   highlight/toast 无在线可接收订阅者 → ui_consumer_unavailable；无真实执行尝试 → ui_attempt_unavailable。
 */
export type UiCommandSinkResult =
  | { readonly status: 'prepared'; readonly operationId: string; readonly toolCallId?: string }
  | { readonly status: 'unavailable'; readonly reason: UiCommandSinkUnavailableReason }

/** @internal server 注入的受治理 sink；只收集待提交命令，不直接 publish。 */
export type UiCommandSink = (draft: UiCommandDraft) => UiCommandSinkResult

export type UiDraftValidation =
  | { readonly ok: true; readonly draft: UiCommandDraft }
  | { readonly ok: false; readonly code: 'INVALID_ARGUMENT' | 'PRECONDITION_FAILED'; readonly reason: string }

const MAX_ROUTE_CODE_POINTS = 512
const MAX_QUERY_ENTRIES = 32
const MAX_QUERY_VALUE_CODE_POINTS = 512
const MAX_QUERY_SERIALIZED_BYTES = 4096
const MAX_TOAST_CODE_POINTS = 200
const MAX_HIGHLIGHT_TARGET_CODE_POINTS = 64

const ROUTE_PATTERN = /^\/\S*$/
const QUERY_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/
const HIGHLIGHT_TARGET_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/
const FORBIDDEN_QUERY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 文本禁止码点（与 spec enumLabels / W6 标题同一全集，含服务端安全区间）：
 * C0/C1 控制、换行/段落分隔、双向控制、零宽、软连字符、变体选择符、标签区。
 */
function isForbiddenUiCodePoint(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0000 && code <= 0xe007f)
  )
}

function hasForbiddenUiCodePoint(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0)
    if (code !== undefined && isForbiddenUiCodePoint(code)) return true
  }
  return false
}

function codePointLength(text: string): number {
  return Array.from(text).length
}

function reject(code: 'INVALID_ARGUMENT' | 'PRECONDITION_FAILED', reason: string): UiDraftValidation {
  return { ok: false, code, reason }
}

function ownQuery(value: unknown): Readonly<Record<string, string | number>> | undefined {
  if (!isRecord(value)) return undefined
  const prototype = Object.getPrototypeOf(value) as unknown
  if (prototype !== Object.prototype && prototype !== null) return undefined
  if (Object.getOwnPropertySymbols(value).length > 0) return undefined

  let keys: string[]
  try {
    keys = Object.keys(value)
  } catch {
    return undefined
  }
  if (keys.length > MAX_QUERY_ENTRIES) return undefined

  const query = Object.create(null) as Record<string, string | number>
  for (const key of keys) {
    if (!QUERY_KEY_PATTERN.test(key) || FORBIDDEN_QUERY_KEYS.has(key)) return undefined
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      return undefined
    }
    // 只接受 own data 属性；getter/代理陷阱一律失败关闭。
    if (descriptor === undefined || !('value' in descriptor)) return undefined
    const item: unknown = descriptor.value
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return undefined
      Object.defineProperty(query, key, { value: item, enumerable: true, writable: false, configurable: false })
    } else if (typeof item === 'string') {
      if (codePointLength(item) > MAX_QUERY_VALUE_CODE_POINTS || hasForbiddenUiCodePoint(item)) return undefined
      Object.defineProperty(query, key, { value: item, enumerable: true, writable: false, configurable: false })
    } else {
      return undefined
    }
  }

  let serialized: string
  try {
    serialized = JSON.stringify(query)
  } catch {
    return undefined
  }
  if (new TextEncoder().encode(serialized).byteLength > MAX_QUERY_SERIALIZED_BYTES) return undefined
  Object.freeze(query)
  return query
}

function validateNavigateArgs(args: Record<string, unknown>, routes: readonly string[] | undefined, toolCallId?: string): UiDraftValidation {
  if (!isRecord(args)) return reject('INVALID_ARGUMENT', 'NAVIGATE_ARGS_INVALID')
  for (const key of Object.keys(args)) {
    if (key !== 'route' && key !== 'query') return reject('INVALID_ARGUMENT', 'NAVIGATE_ARGS_INVALID')
  }

  const route = args.route
  if (typeof route !== 'string' || route.length === 0) return reject('INVALID_ARGUMENT', 'NAVIGATE_ROUTE_MISSING')
  if (
    codePointLength(route) > MAX_ROUTE_CODE_POINTS ||
    !ROUTE_PATTERN.test(route) ||
    hasForbiddenUiCodePoint(route) ||
    route.startsWith('//') ||
    route.includes('\\') ||
    route.includes('?') ||
    route.includes('#')
  ) {
    return reject('INVALID_ARGUMENT', 'NAVIGATE_ROUTE_INVALID')
  }

  // 未声明/空/非数组一律失败关闭；不因未声明放行，也不做 trim/decode/大小写折叠。
  if (!Array.isArray(routes) || routes.length === 0 || !routes.every((item): item is string => typeof item === 'string')) {
    return reject('PRECONDITION_FAILED', 'NAVIGATE_ROUTE_UNKNOWN')
  }
  if (!routes.includes(route)) return reject('INVALID_ARGUMENT', 'NAVIGATE_ROUTE_UNKNOWN')

  let query: Readonly<Record<string, string | number>> | undefined
  if (args.query !== undefined) {
    query = ownQuery(args.query)
    if (query === undefined) return reject('INVALID_ARGUMENT', 'NAVIGATE_QUERY_INVALID')
  }

  return {
    ok: true,
    draft: {
      command: 'navigate',
      ...(toolCallId === undefined ? {} : { toolCallId }),
      route,
      ...(query === undefined ? {} : { query }),
    },
  }
}

function declaredHighlightTargets(tool: { readonly manifest: { readonly inputSchema: Record<string, unknown> } }): readonly string[] | undefined {
  const schema = tool.manifest.inputSchema as unknown
  if (!isRecord(schema)) return undefined
  const properties = schema.properties
  if (!isRecord(properties)) return undefined
  const target = properties.target
  if (!isRecord(target)) return undefined
  const values = target.enum
  if (!Array.isArray(values) || values.length === 0) return undefined
  if (!values.every((value): value is string => typeof value === 'string')) return undefined
  for (const value of values) {
    if (codePointLength(value) > MAX_HIGHLIGHT_TARGET_CODE_POINTS || !HIGHLIGHT_TARGET_PATTERN.test(value)) return undefined
  }
  return values as readonly string[]
}

function validateHighlightArgs(
  tool: { readonly manifest: { readonly inputSchema: Record<string, unknown> } },
  args: Record<string, unknown>,
  toolCallId?: string
): UiDraftValidation {
  if (!isRecord(args)) return reject('INVALID_ARGUMENT', 'HIGHLIGHT_ARGS_INVALID')
  const keys = Object.keys(args)
  if (keys.length !== 1 || keys[0] !== 'target') return reject('INVALID_ARGUMENT', 'HIGHLIGHT_ARGS_INVALID')
  const target = args.target
  if (typeof target !== 'string' || codePointLength(target) > MAX_HIGHLIGHT_TARGET_CODE_POINTS || !HIGHLIGHT_TARGET_PATTERN.test(target)) {
    return reject('INVALID_ARGUMENT', 'HIGHLIGHT_TARGET_INVALID')
  }
  const targets = declaredHighlightTargets(tool)
  if (targets === undefined || !targets.includes(target)) return reject('INVALID_ARGUMENT', 'HIGHLIGHT_TARGET_UNKNOWN')
  return { ok: true, draft: { command: 'highlight', ...(toolCallId === undefined ? {} : { toolCallId }), target } }
}

function validateToastArgs(args: Record<string, unknown>, toolCallId?: string): UiDraftValidation {
  if (!isRecord(args)) return reject('INVALID_ARGUMENT', 'TOAST_ARGS_INVALID')
  const keys = Object.keys(args)
  if (keys.length !== 1 || keys[0] !== 'text') return reject('INVALID_ARGUMENT', 'TOAST_ARGS_INVALID')
  const raw = args.text
  if (typeof raw !== 'string') return reject('INVALID_ARGUMENT', 'TOAST_TEXT_INVALID')
  const text = raw.trim()
  const length = codePointLength(text)
  if (length < 1 || length > MAX_TOAST_CODE_POINTS || hasForbiddenUiCodePoint(text)) {
    return reject('INVALID_ARGUMENT', 'TOAST_TEXT_INVALID')
  }
  return { ok: true, draft: { command: 'toast', ...(toolCallId === undefined ? {} : { toolCallId }), text } }
}

/**
 * @internal runTool 的 UI 参数语义唯一入口。按调用方的 kind 分派到对应校验器；
 * 返回的草稿只含校验后的动作字段（navigate 的 query 为 null 原型冻结对象）。
 */
export function validateUiDraft(
  tool: { readonly manifest: { readonly kind: ToolKind; readonly inputSchema: Record<string, unknown> } },
  args: Record<string, unknown>,
  routes: readonly string[] | undefined,
  toolCallId?: string
): UiDraftValidation {
  switch (tool.manifest.kind) {
    case 'ui.location':
      return validateNavigateArgs(args, routes, toolCallId)
    case 'ui.target':
      return validateHighlightArgs(tool, args, toolCallId)
    case 'ui.notice':
      return validateToastArgs(args, toolCallId)
    default:
      return reject('PRECONDITION_FAILED', 'EXECUTION_PLANE_NOT_SUPPORTED')
  }
}

/** @internal 判断一个未知值是否是 runTool 产出的内部 UI 命令（供 driver / server 共用）。 */
export function isUiCommand(value: unknown): value is UiCommand {
  if (!isRecord(value)) return false
  if (typeof value.operationId !== 'string' || value.operationId.length === 0) return false
  if (value.toolCallId !== undefined && (typeof value.toolCallId !== 'string' || value.toolCallId.length === 0)) return false
  switch (value.command) {
    case 'navigate':
      return typeof value.route === 'string' && (value.query === undefined || isQueryShape(value.query))
    case 'highlight':
      return typeof value.target === 'string'
    case 'toast':
      return typeof value.text === 'string'
    default:
      return false
  }
}

function isQueryShape(value: unknown): boolean {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  if (prototype !== Object.prototype && prototype !== null) return false
  for (const key of Object.keys(value)) {
    const item: unknown = value[key]
    if (!(typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item)))) return false
  }
  return true
}
