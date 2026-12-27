/**
 * 统一错误码与 HTTP 映射。
 */

export const ERROR_CODES = [
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'UPSTREAM_UNAUTHORIZED',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'RATE_LIMITED',
  'TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
  'CONFIRMATION_REQUIRED',
  'CONFIRMATION_EXPIRED',
  /**
   * 条目层结局码：这条待批调用被用户重新提交的新表单取代，永远不会被执行。
   *
   * 它不是「工具执行失败」——工具没有跑过；它是条目层的结果。写在被取代那条
   * `function_call_output.payload` 的顶层 `code` 上（`output` 字符串里也有同名码），
   * 让面板把这一步渲染成「已被新的提交取代」而不是笼统的「失败」。
   */
  'CONFIRMATION_SUPERSEDED',
  /** 令牌验签失败或与本次调用绑定的字段不符：被篡改、贴错调用、或用了别的密钥。 */
  'CONFIRMATION_INVALID',
  'IDEMPOTENCY_CONFLICT',
  'STREAM_GAP',
  'STEP_LIMIT',
  'OUTPUT_INVALID',
  /**
   * 上游回 2xx，但 `Content-Type` 不是 JSON（典型：`BACKEND_BASE_URL` 少了路径段，请求落到网关的 SPA 路由，
   * 网关用 200 回了一页登录 HTML）。没有这个码时内核会把它当正常响应去判 `successWhen`，
   * 六次调用全报 `PRECONDITION_FAILED / SUCCESS_ASSERTION_FAILED`，把排查方向带偏到 token 与参数上。
   */
  'UPSTREAM_NOT_JSON',
  'INTERNAL',
  /** 条目（`items` 表的一行）不存在：id 拼错、属于别的会话、或已被 prune。 */
  'ITEM_NOT_FOUND',
  /** 审批卡不存在或已不属于该会话：与「条目不存在」分开，客户端据此收起弹窗而不是刷新列表。 */
  'APPROVAL_NOT_FOUND',
  /** 审批已经有人先决定了：条件更新影响 0 行。重试同一个决策没有意义，要的是刷新后看现状。 */
  'APPROVAL_ALREADY_DECIDED',
  /**
   * 注册表里没有这个工具名：资产升级后少了它、拼错了名字、或客户端用了别的会话的资产版本。
   *
   * 与 `NOT_FOUND` 分开：那条通用的 404 在路由层表示「这个路径的对象不存在」，
   * 面板无法据此区分「链接过期了（会话/条目没了）」与「这次部署少了一个工具」——
   * 后者要提示的是「升级前后资产不一致」，处置完全不同。
   */
  'TOOL_NOT_FOUND',
  /**
   * 入参没过该工具自己声明的 `inputSchema`。
   *
   * 与 `INVALID_ARGUMENT`（条目层：某次工具调用的结局码）分开：这是**请求体被拒**，
   * wire 侧带 `details.errors`，缺必填字段时另带 `details.missing`，面板据此弹出填表卡。
   */
  'INVALID_ARGUMENTS',
  /** 组装出的上下文超过模型窗口：这一轮不发出请求，让调用方先压缩或缩减历史。 */
  'CONTEXT_OVERFLOW',
  /**
   * 一轮被中止或到期：那次工具调用的收口码，写在 `function_call_output.payload.code` 上。
   *
   * 这是**条目层**的中止标记，不是 HTTP 错误码——它不描述某次请求被拒绝，而是描述「这条结果
   * 没有拿到真正的输出」。所以 `ERROR_HTTP_STATUS` 落默认 500 那一档，没有专用响应；
   * 前端看到它就把这一步渲染成「已中止」，而不是「工具失败，可重试」。
   */
  'RUN_CANCELLED',
  /**
   * 审批人驳回：工具**没有执行**。
   *
   * 这是**条目层**的结局码，不是 HTTP 响应码：它写在 `function_call_output.payload.code` 上，
   * 描述「这一步以人的否决收场」——与 `RUN_CANCELLED` 同属「结果不是工具跑出来的」那一类，
   * 所以同样落默认 500，没有专用响应。
   *
   * 用这一个词，是因为 0.3.0 删掉「驳回要写理由」后确认只剩三种结局：批准执行、驳回不执行、
   * 到期。原来那两个 `CONFIRMATION_*` 旧词（驳回、取消）已随该机制退役——它们从 0.3.0 起
   * 零发射点，留着只会让下一个读者以为还有第二条驳回语义。
   */
  'USER_REJECTED',
  /**
   * 结果不明的写操作：调用可能已出站，但没有可证明的明确业务结果。
   *
   * 任务级结局码（RunFailure / OperationOutcome / 审计），不是 wire 码：落 500 档，
   * 不加入 RETRYABLE_ERROR_CODES、不进资产可声明的 retryableCodes；只能核验或人工处置，
   * 永不允许自动重发。run 因未解决 unknown 写操作被阻断时，RunFailure.code 取此值。
   */
  'OPERATION_OUTCOME_UNKNOWN',
  /**
   * 执行授权被明确撤销：已经派发且未确证的写优先用 OPERATION_OUTCOME_UNKNOWN，其余使用本码。
   * 任务级结局码（RunFailure / OperationOutcome / 工具条目），落 500 档、不可自动重试。
   */
  'AUTHORIZATION_REVOKED',
  /**
   * 执行授权等待在截止前未获得续权：任务级结局码，落 500 档、不可自动重试。
   */
  'AUTHORIZATION_TIMEOUT',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  PERMISSION_DENIED: 403,
  UPSTREAM_UNAUTHORIZED: 502,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  RATE_LIMITED: 429,
  TIMEOUT: 504,
  UPSTREAM_UNAVAILABLE: 502,
  CONFIRMATION_REQUIRED: 409,
  CONFIRMATION_EXPIRED: 409,
  /** 与确认组同档：待批条目已被新表单提交取代（409 冲突），重试同一个批准没有意义。 */
  CONFIRMATION_SUPERSEDED: 409,
  CONFIRMATION_INVALID: 409,
  IDEMPOTENCY_CONFLICT: 409,
  STREAM_GAP: 409,
  STEP_LIMIT: 429,
  /** 上游返回了成功响应，但交出去的工具输出不符合它自己声明的 `outputSchema`。 */
  OUTPUT_INVALID: 502,
  /** 上游地址/网关配置错误的观感：调用方拿到的是「上游不像这个接口」，不是「你的参数错了」。 */
  UPSTREAM_NOT_JSON: 502,
  INTERNAL: 500,
  ITEM_NOT_FOUND: 404,
  APPROVAL_NOT_FOUND: 404,
  APPROVAL_ALREADY_DECIDED: 409,
  /** 工具名不在注册表：调用方要换工具或确认资产版本，不是改参数。 */
  TOOL_NOT_FOUND: 404,
  /** 入参没过工具的 `inputSchema`：`details` 里带 `errors` 与（缺参时的）`missing`。 */
  INVALID_ARGUMENTS: 400,
  /**
   * 413 而不是 400：请求本身语法没错，是**装不下**。400 会让调用方以为参数该改，
   * 而正确的动作是压缩历史或减少注入——两者的处置路径不同。
   */
  CONTEXT_OVERFLOW: 413,
  /**
   * 条目层中止标记（见 `ERROR_CODES` 里的同名注释）：没有专用的 wire 响应，
   * 真要映射就落默认 500，与「内部没预料到的错误」同理——它本来就不该由 HTTP 通道表达。
   */
  RUN_CANCELLED: 500,
  /** 条目层结局码（见 `ERROR_CODES` 里的同名注释）：与 `RUN_CANCELLED` 同理，落默认 500。 */
  USER_REJECTED: 500,
  /** 任务级结局码（见 `ERROR_CODES` 里的同名注释）：无专用 wire 响应，落 500；不可自动重试。 */
  OPERATION_OUTCOME_UNKNOWN: 500,
  /** 授权被撤销的任务级结局码；无专用 wire 响应，落 500；不可自动重试。 */
  AUTHORIZATION_REVOKED: 500,
  /** 授权截止的任务级结局码；无专用 wire 响应，落 500；不可自动重试。 */
  AUTHORIZATION_TIMEOUT: 500,
}

/**
 * 可重试错误：读操作可直接重试，写操作默认不重试。
 *
 * `UPSTREAM_NOT_JSON` **故意不在这里**：它是配置/路由错误（基地址少一段、网关把请求吞成登录页），
 * 重试只会用同样的地址再撞一次；重试的价值在抖动，不在错地址。工具若确知自己的上游会间歇回 HTML，
 * 可以在 `retry.retryableCodes` 里显式声明——那是它的判断，不是默认。
 */
export const RETRYABLE_ERROR_CODES = ['CONFLICT', 'RATE_LIMITED', 'TIMEOUT', 'UPSTREAM_UNAVAILABLE'] as const

export type RetryableErrorCode = (typeof RETRYABLE_ERROR_CODES)[number]

export function isRetryable(code: ErrorCode): boolean {
  return (RETRYABLE_ERROR_CODES as readonly string[]).includes(code)
}

/** 结构化错误体，与成功信封互斥。 */
export interface ErrorBody {
  code: ErrorCode
  message: string
  retryable: boolean
  details?: Record<string, unknown>
}

export function errorBody(code: ErrorCode, message: string, details?: Record<string, unknown>): ErrorBody {
  return details === undefined ? { code, message, retryable: isRetryable(code) } : { code, message, retryable: isRetryable(code), details }
}

/**
 * 取错误的可读信息：Error 取 message，其它 String()。
 *
 * 不要在这里加堆栈或 cause，也不要加前缀或脱敏——同一个错误会在启动日志、`run.end` 载荷、
 * 校验 issue 里出现，出口之间的差别由调用方自己处理；在这里加一层，三个出口就会长得不一样。
 */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
