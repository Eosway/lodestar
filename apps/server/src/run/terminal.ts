import { describeError, type ErrorCode, type RunEndStatus } from '@eosway/lodestar-spec'

/**
 * 有工具调用且全部失败时，任务没有产出可验证的业务结果——**除非每一次失败都只是「缺参数」**。
 *
 * 缺参不是需求没被满足，而是这次请求还没写完整：模型该做的是把缺的字段列给用户、停下等补齐
 * （`BASE_SYSTEM_PROMPT` 里那条规矩）。把它记成 `failed`，面板上就是一条红叉，用户会以为系统坏了。
 *
 * 判据只用「缺参失败数 === 失败总数」：只要有一次不是缺参（类型错、上游错、真失败），
 * 这一轮就仍是 `failed`——那才是需要人看一眼的事故。`missingFailures` 缺省 0，旧调用点行为不变。
 */
export function resolveRunStatus(attempted: number, succeeded: number, missingFailures = 0): 'completed' | 'failed' {
  if (attempted === 0 || succeeded > 0) return 'completed'
  return missingFailures > 0 && missingFailures === attempted ? 'completed' : 'failed'
}

/** `run.end` 的终态；`error` 有值时要先发一条 `error` 事件再发 `run.end`。 */
export interface TerminalOutcome {
  /** 词表由 spec 的 `RUN_END_STATUSES` 推导：这里再写一遍就是第二个真相。 */
  readonly status: RunEndStatus
  readonly error?: { readonly code: ErrorCode; readonly message: string }
  /**
   * 这一轮是「缺参数、等用户补」收的口——**只在那一支为 true**，别的收口不带这个键。
   *
   * 终态仍是 `completed`：补参数再来是正常流程的一部分，不是失败；但面板要能把这句
   * 「等你补参数」与「答完了」分开说，所以另给一个布尔位，而不是新造一个终态词。
   */
  readonly needsInput?: boolean
}

/**
 * 把上游（模型网关）给的错误文本归类成错误码。
 *
 * 只认**状态码与连接类错误**，不解析业务语义：401/403 是凭据问题，429 是限流，
 * 5xx 与连接层失败是「上游现在不可用」，其余归 INTERNAL。
 *
 * 为什么必须归类而不是恒 INTERNAL：上游挂了是运维要能在监控上区分的状态
 * （凭据错 vs 限流 vs 宕机），全压成 INTERNAL 等于把三种处置方式不同的事故记成一种。
 *
 * 认的是**文本里的状态码**（provider 把 HTTP 状态编进了 `errorMessage`，
 * 例如 `401 Unauthorized: invalid api key`）：这里拿不到 response 对象，
 * 而 `describeError` 保留的就是这段原文。
 */
export function classifyUpstreamError(message: string): ErrorCode {
  if (/\b(401|403)\b/.test(message)) return 'UPSTREAM_UNAUTHORIZED'
  if (/\b429\b/.test(message)) return 'RATE_LIMITED'
  // 5xx 与连接层失败：上游现在不可用，值得重试。
  if (/\b5\d{2}\b/.test(message)) return 'UPSTREAM_UNAVAILABLE'
  if (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network error|Connection (closed|refused|reset|error|aborted|dropped)/i.test(
      message
    )
  ) {
    return 'UPSTREAM_UNAVAILABLE'
  }
  return 'INTERNAL'
}

export interface TerminalInput {
  readonly aborted: boolean
  readonly reason?: unknown
  readonly attempted: number
  readonly succeeded: number
  /**
   * 其中「因为缺必填参数失败」的次数；缺省 0。
   *
   * 只由 runner 从 `tool.end` 的结构化 `missing` 数出来（**不解析错误文案**）：
   * 文案是给人看的，改一次措辞就会让判定漂移。
   */
  readonly missingFailures?: number
  /** `agent.prompt()` 抛出来的错误；正常 resolve 时为 undefined。 */
  readonly error?: unknown
}

function abortMessage(reason: unknown): string {
  return typeof reason === 'string' && reason.length > 0 ? `运行被中止：${reason}` : '运行被中止'
}

/**
 * 决定一个 run 的终态：**中止原因优先于调用统计**（decision 31）。
 *
 * `agent.abort()` 之后 `agent.prompt()` 是正常 resolve 的，只看调用统计会把取消与
 * 超时都记成 `completed`——一个说成功的即时视图比没有视图更糟。正常路径与异常路径
 * 共用这一个判断，避免两条路径再次分叉。
 */
export function resolveTerminalOutcome(input: TerminalInput): TerminalOutcome {
  if (input.aborted) {
    // 只有两个 run 级来由：人取消落 `cancelled`，墙钟超时落 `failed`/TIMEOUT。
    // 别的 abort 仍是「失败」，没有第二套语义。
    if (input.reason === 'cancelled') return { status: 'cancelled' }
    // 挂起不是中止：工具没执行、条目里留了一条待批的调用，这一轮就是**正常结束**。
    // 它不带 `reason`（`reason` 是 `cancelled` 的细分，这里不是 cancelled），也不发 `error`。
    if (input.reason === 'approval_pending') return { status: 'completed' }
    if (input.reason === 'timeout') return { status: 'failed', error: { code: 'TIMEOUT', message: '运行超时，已终止' } }
    return { status: 'failed', error: { code: 'INTERNAL', message: abortMessage(input.reason) } }
  }

  if (input.error !== undefined) {
    // `error` 可能是 `prompt()` 抛的异常，也可能是 provider 记在 assistant 消息上的
    // `errorMessage` 原文（pi 在上游失败时不抛错）。两种都只有一段文本可用，归类看文本。
    const message = describeError(input.error)
    return { status: 'failed', error: { code: classifyUpstreamError(message), message } }
  }

  const missingFailures = input.missingFailures ?? 0
  const status = resolveRunStatus(input.attempted, input.succeeded, missingFailures)
  // 「缺参收口」的三个条件同时成立才算：走了工具、全失败、且失败的每一条都是缺参。
  const needsInput = status === 'completed' && input.attempted > 0 && input.succeeded === 0 && missingFailures === input.attempted
  return needsInput ? { status, needsInput: true } : { status }
}
