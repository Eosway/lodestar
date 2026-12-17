import { ERROR_CODES, isRetryable, type ErrorCode } from '@eosway/lodestar-spec'

/**
 * 服务端**路由级**错误码（含身份头校验、审批端点与会话端点的错误码）。
 *
 * 这些码不在 spec 的 `ERROR_CODES` 里（那是任务错误码，配套 `ERROR_HTTP_STATUS` / `ErrorBody` 语义），
 * 线上来自 `apps/server/src/http.ts` 的 `reply.send({ error: '…' })`：
 *
 * - `run_archived`：归档 run 的事件端点 404；
 * - `run_finished` / `run_not_found`：run 级拒绝（run 已终态、不存在或不属于本身份）；
 * - `missing_*` / `invalid_identity`：`identity.ts` 的身份头校验 401；
 * - `approval_*` / `invalid_decision`：审批端点的 404 / 409 / 400；
 * - `conversation_*` / `invalid_title` / `invalid_limit` / `invalid_include_archived` / `invalid_after_seq` /
 *   `invalid_body` / `invalid_archived`
 *   / `invalid_conversation_id`：会话端点的单路由错误，与审批端点同层；
 * - `invalid_status` / `invalid_after` / `invalid_offset` / `invalid_ok`：runs/events 查询与取消端点的参数错误；
 * - `invalid_routes` / `routes_too_large` / `invalid_input` / `input_too_large` / `invalid_idempotency_key`：
 *   `POST /runs` 的请求体校验；
 * - `capabilities_unavailable`：`GET /capabilities` 拿不到能力快照。
 *
 * 这张表**有守卫**：`scripts/check-wire-codes.mjs`（挂在根 `typecheck` 上）会扫服务端的三个采集源
 * （`error: '…'` 字面量、`IdentityErrorCode` 联合类型、`send({ error: <标识符> })` 调用点），
 * 服务端发得出而这里没有的码会让门禁红——加码时不用记着改哪张表。
 *
 * 客户端必须能判别它们，否则 `run_archived` 会退化成 `NOT_FOUND`、`missing_permissions` 会退化成
 * `UNAUTHENTICATED`、`approval_already_decided` 会退化成 `CONFLICT`——调用方就分不清
 * 「run 不存在」与「事件已被归档清理」、「凭证无效」与「网关漏发权限头」、「已经拍过板」与「提交撞车」。
 *
 * 为什么不塞进 spec：spec 是跨包共享的公开契约，往里加码要配套 HTTP 映射与 `ErrorBody` 语义；
 * 而这些都是单端点、单状态码的路由错误，不是任务生命周期错误。它们只在 client 侧判别，不进公开错误码表。
 */
export const WIRE_ERROR_CODES = [
  // ── run 级 ──
  // 归档 run 的事件端点 404：提示「事件已归档」，不要当成任务失败。
  'run_archived',
  // 确认端点遇到已终态的 run：调用方应改用查询（getRun）校正状态，重发确认只会再撞一次。
  'run_finished',
  // run 不存在或不属于当前身份（服务端对两者同一个 404，不泄漏存在性）：提示「任务不存在」。
  'run_not_found',

  // ── 身份头 ──
  'missing_identity',
  'missing_credential',
  'missing_permissions',
  'invalid_identity',

  // ── 审批（`POST /conversations/:cid/items/:itemId/approval` 的三段守卫）──
  // 404：条目不存在、不是本会话的、或不是 `function_call`——三者共用，不泄漏存在性。
  'approval_not_found',
  // 409：这条调用已经有人拍过板。不要再重发同一个决定，去读会话条目看结果。
  'approval_already_decided',
  // 400：`body.decision` 不是 `approve` / `reject`。调用方拼错了值，重发同一个 body 只会再撞一次。
  'invalid_decision',

  // ── 会话 ──
  'conversation_not_found',
  'conversation_busy',
  // ── 表单提交（`POST /conversations/:cid/forms`）──
  // 404：注册表里没有这个工具名。资产升级后少了它，或客户端用了别的版本的名字——
  // 与「会话/链接过期」（`conversation_not_found`）分开，两者要提示的动作不同。
  'tool_not_found',
  // 400：入参没过该工具的 `inputSchema`，`details` 带 `errors`（缺必填字段时另带 `missing`）。
  // 重发同一个 body 只会再撞一次：要么补字段，要么改值。
  'invalid_arguments',
  // 413：这一轮的上下文超过模型窗口。服务端一个上游请求都没发，提示「先压缩或缩减历史再提交」，
  // 原样重试只会再撞一次。（与 spec 的领域码 `CONTEXT_OVERFLOW` 是两套词表，别混用。）
  'context_overflow',
  'invalid_conversation_id',
  'invalid_title',
  // 400：一次 `PATCH /conversations/:id` 里 `title` 与 `archived` **必须且只能给一个**（都不给 =
  // 什么都不改；都给 = 半成功）。是调用方拼错了 body，重发同一个 body 只会再撞一次。
  'invalid_body',
  // 400：`body.archived` 不是布尔（`"yes"` / `1` / `null` 都不收）。换成 `true` / `false` 再发。
  'invalid_archived',
  'invalid_limit',
  'invalid_include_archived',
  'invalid_after_seq',

  // ── 请求体级（runs / events 的查询参数与取消体）──
  // `after` 游标不是非负整数：调用方重新从头取，别重试同一个游标。
  'invalid_after',
  // `offset` 不是非负整数：同上，按第一页重取。
  'invalid_offset',
  // 取消体的 `ok` 不是布尔：修请求体，重试同一个 body 没有意义。
  'invalid_ok',
  // 批量改的状态不是合法词表项：把状态名换成 spec 的 `TaskStatus`。
  'invalid_status',

  // ── 路由声明 ──
  // `routes` 结构不合法（不是数组、缺 path/title）：修清单再发。
  'invalid_routes',
  // 清单超过服务端字节上限：裁剪后重发，不要把同一个清单原样重试。
  'routes_too_large',

  // ── 通用入参 ──
  // 输入超长（含请求体总长）：裁剪后重发。
  'input_too_large',
  // 幂等键形态不合规：换一个键重发；复用同一个键会一直 400。
  'invalid_idempotency_key',
  // `input` 缺失或空白：补上正文，这是调用方的编程错误。
  'invalid_input',

  // ── 能力 ──
  // 服务端拿不到能力快照：提示「能力暂不可用」并允许稍后重试（5xx，可重试）。
  'capabilities_unavailable',
  // ── W3b 等待/决定/补参（N1–N9）──
  'wait_not_found',
  'wait_already_decided',
  'wait_already_submitted',
  'wait_expired',
  'wait_cancelled',
  'wait_kind_mismatch',
  'wait_input_version_conflict',
  'invalid_wait_input',
  'idempotency_key_conflict',
] as const

export type WireErrorCode = (typeof WIRE_ERROR_CODES)[number]

export type LodestarErrorCode = ErrorCode | WireErrorCode | 'UNAUTHENTICATED' | 'NETWORK_ERROR' | 'STREAM_ERROR' | 'ABORTED' | 'HTTP_ERROR'

export interface LodestarErrorOptions {
  readonly status?: number
  readonly retryable?: boolean
  readonly details?: unknown
  readonly cause?: unknown
}

export class LodestarError extends Error {
  readonly code: LodestarErrorCode
  readonly status?: number
  readonly retryable: boolean
  readonly details?: unknown

  constructor(code: LodestarErrorCode, message: string, options: LodestarErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LodestarError'
    this.code = code
    this.status = options.status
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

/**
 * 从错误体里取错误码，两种线上一并认：
 * 任务级错误体用 `code`（spec `ErrorBody`），路由级错误体用 `error`（`apps/server/src/http.ts`）。
 */
function bodyCode(details: unknown): LodestarErrorCode | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const body = details as { code?: unknown; error?: unknown }
  // 逐个试「第一个能识别的」，而不是「有 `code` 就用 `code`」：
  // 否则未知的 `code` 会把已知的 `error`（例如 404 的 `run_archived`）吞掉，
  // 退化成按状态码猜一个错误码。
  for (const candidate of [body.code, body.error]) {
    if (typeof candidate !== 'string') continue
    if ((ERROR_CODES as readonly string[]).includes(candidate)) return candidate as ErrorCode
    if ((WIRE_ERROR_CODES as readonly string[]).includes(candidate)) return candidate as WireErrorCode
  }
  return undefined
}

function bodyRetryable(details: unknown): boolean | undefined {
  if (typeof details !== 'object' || details === null || !('retryable' in details)) return undefined
  const retryable = (details as { retryable?: unknown }).retryable
  return typeof retryable === 'boolean' ? retryable : undefined
}

export function errorForStatus(status: number, message: string, details?: unknown): LodestarError {
  const code =
    bodyCode(details) ??
    (status === 401
      ? 'UNAUTHENTICATED'
      : status === 403
        ? 'PERMISSION_DENIED'
        : status === 404
          ? 'NOT_FOUND'
          : status === 409
            ? 'CONFLICT'
            : status === 412
              ? 'PRECONDITION_FAILED'
              : status === 429
                ? 'RATE_LIMITED'
                : status === 504
                  ? 'TIMEOUT'
                  : status >= 500
                    ? 'UPSTREAM_UNAVAILABLE'
                    : status === 400 || status === 422
                      ? 'INVALID_ARGUMENT'
                      : 'HTTP_ERROR')
  const specCode = (ERROR_CODES as readonly string[]).includes(code) ? (code as ErrorCode) : undefined
  const retryable = bodyRetryable(details) ?? (specCode ? isRetryable(specCode) : status === 429 || status >= 500)
  return new LodestarError(code, message, { status, retryable, details })
}
