import { createParser } from 'eventsource-parser'
import type { SseEnvelope } from '@eosway/lodestar-spec'

import { LodestarError, errorForStatus } from './errors.js'
import type {
  ConfirmRunInput,
  ConfirmRunResponse,
  ConfirmationDecision,
  CreateRunOptions,
  CreateRunResponse,
  EventPage,
  EventQuery,
  IdempotencyLookup,
  InvocationPage,
  InvocationQuery,
  LodestarClientOptions,
  ReconnectOptions,
  RequestOptions,
  RunDetail,
  RunListFilter,
  RunListResponse,
  SubscribeEventsOptions,
} from './types.js'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

function responseMessage(status: number, details: unknown): string {
  if (typeof details === 'object' && details !== null && 'message' in details) {
    const message = (details as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return `Lodestar 请求失败：HTTP ${status}`
}

async function readError(response: Response): Promise<LodestarError> {
  const text = await response.text()
  let details: unknown = text
  try {
    details = JSON.parse(text) as unknown
  } catch {
    // 非 JSON 错误体保留原文
  }
  return errorForStatus(response.status, responseMessage(response.status, details), details)
}

function requestSignal(options: RequestOptions): AbortSignal | undefined {
  if (!options.signal && options.timeoutMs === undefined) return undefined
  if (options.signal && options.timeoutMs === undefined) return options.signal
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30000)
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function reconnectConfig(value: SubscribeEventsOptions['reconnect']): Required<ReconnectOptions> | undefined {
  if (!value) return undefined
  if (value === true) return { maxAttempts: 3, initialDelayMs: 300, maxDelayMs: 3000 }
  return {
    maxAttempts: value.maxAttempts ?? 3,
    initialDelayMs: value.initialDelayMs ?? 300,
    maxDelayMs: value.maxDelayMs ?? 3000,
  }
}

function initialSeq(value: string | number | undefined): number {
  const parsed = Number(value ?? 0)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

export class LodestarClient {
  readonly #baseUrl: string
  readonly #headers: LodestarClientOptions['headers']
  readonly #fetch: typeof fetch

  constructor(options: LodestarClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.#headers = options.headers
    this.#fetch = options.fetch ?? fetch
  }

  async createRun(input: string, options: CreateRunOptions = {}): Promise<CreateRunResponse> {
    const headers: Record<string, string> = {}
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey
    return this.#request<CreateRunResponse>('/runs', { method: 'POST', body: JSON.stringify({ input }), headers }, options)
  }

  /** 请求服务端取消运行；已结束时静默返回。 */
  async cancelRun(runId: string, options: RequestOptions = {}): Promise<void> {
    try {
      // 恒发 `{}`：服务端按 JSON 解析请求体，声明了 application/json 却给空 body 会被判成非法 JSON。
      await this.#request<unknown>(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: JSON.stringify({}) }, options)
    } catch (error) {
      // 409 表示 run 已结束，取消是幂等的，不算失败。
      if ((error as { status?: unknown }).status === 409) return
      throw error
    }
  }

  async getRun(runId: string, options: RequestOptions = {}): Promise<RunDetail> {
    return this.#request<RunDetail>(`/runs/${encodeURIComponent(runId)}`, {}, options)
  }

  /**
   * 按提交键找回 runId：只读，只回答「我说过这句话吗」。
   *
   * 唯一用途是 `createRun` 被 abort、客户端没拿到 runId 时，找回服务端可能已经建出来的那条 run，
   * 让「停止」还有落点。未命中（含别人的 run）返回 `undefined`，不抛异常——
   * 「没提交过」是正常答案，不是错误。
   */
  async findRunByIdempotencyKey(key: string, options: RequestOptions = {}): Promise<IdempotencyLookup | undefined> {
    try {
      return await this.#request<IdempotencyLookup>(`/runs/by-idempotency-key/${encodeURIComponent(key)}`, {}, options)
    } catch (error) {
      if ((error as { status?: unknown }).status === 404) return undefined
      throw error
    }
  }

  /**
   * 回传一次确认（确认 / 提意见退回 / 取消）。
   *
   * 端点成功是 202，body 里带服务端记录的 `decision` 与 `expiresAt`。
   * 409 `confirmation_already_decided` 不是异常语义而是「已经有人决过了」：它照样抛 `LodestarError`，
   * 但 `code` 可判别、`details.decision` 带着当时的结论（可能是 `expired`），由调用方静默收敛。
   *
   * 恒发 JSON body；`comment` 只在 `decision === 'comment'` 时上行——服务端对这唯一一种决策要求它非空。
   */
  async confirmRun(runId: string, confirmationId: string, input: ConfirmRunInput, options: RequestOptions = {}): Promise<ConfirmRunResponse> {
    const body: { decision: ConfirmationDecision; comment?: string } = { decision: input.decision }
    if (input.decision === 'comment' && input.comment !== undefined) body.comment = input.comment
    return this.#request<ConfirmRunResponse>(
      `/runs/${encodeURIComponent(runId)}/confirmations/${encodeURIComponent(confirmationId)}`,
      { method: 'POST', body: JSON.stringify(body) },
      options
    )
  }

  async listRuns(filter: RunListFilter = {}, options: RequestOptions = {}): Promise<RunListResponse> {
    const query = new URLSearchParams()
    if (filter.status !== undefined) query.set('status', filter.status)
    if (filter.limit !== undefined) query.set('limit', String(filter.limit))
    if (filter.includeArchived !== undefined) query.set('includeArchived', String(filter.includeArchived))
    const search = query.toString()
    return this.#request<RunListResponse>(`/runs${search.length > 0 ? `?${search}` : ''}`, {}, options)
  }

  /**
   * 分页读取事件历史。
   *
   * 是否还有更多：`nextAfter === null && isTerminal(status)` 才是没有更多；
   * `nextAfter === null` 且 status 非终态时，后续事件仍会产生。
   */
  async getRunEvents(runId: string, query: EventQuery = {}, options: RequestOptions = {}): Promise<EventPage> {
    const search = new URLSearchParams()
    if (query.after !== undefined) search.set('after', String(query.after))
    if (query.limit !== undefined) search.set('limit', String(query.limit))

    const suffix = search.toString()
    return this.#request<EventPage>(`/runs/${encodeURIComponent(runId)}/events/history${suffix.length > 0 ? `?${suffix}` : ''}`, {}, options)
  }

  /** 审计查询：按工具与结果筛选某次 run 的工具调用。 */
  async getRunInvocations(runId: string, query: InvocationQuery = {}, options: RequestOptions = {}): Promise<InvocationPage> {
    const search = new URLSearchParams()
    if (query.tool !== undefined) search.set('tool', query.tool)
    if (query.ok !== undefined) search.set('ok', String(query.ok))
    if (query.limit !== undefined) search.set('limit', String(query.limit))
    if (query.offset !== undefined) search.set('offset', String(query.offset))

    const suffix = search.toString()
    return this.#request<InvocationPage>(`/runs/${encodeURIComponent(runId)}/invocations${suffix.length > 0 ? `?${suffix}` : ''}`, {}, options)
  }

  async subscribeEvents(runId: string, options: SubscribeEventsOptions): Promise<void> {
    const reconnect = reconnectConfig(options.reconnect)
    let lastSeq = initialSeq(options.lastEventId)
    let attempt = 0

    for (;;) {
      const headers = new Headers(await this.#headers?.())
      headers.set('accept', 'text/event-stream')
      if (lastSeq > 0) headers.set('last-event-id', String(lastSeq))

      let response: Response
      try {
        response = await this.#fetch(`${this.#baseUrl}/runs/${encodeURIComponent(runId)}/events`, {
          method: 'GET',
          headers,
          signal: options.signal,
        })
      } catch (error) {
        if (isAbort(error, options.signal)) throw new LodestarError('ABORTED', 'SSE 订阅已取消', { cause: error })
        if (reconnect && attempt < reconnect.maxAttempts) {
          await delay(Math.min(reconnect.initialDelayMs * 2 ** attempt, reconnect.maxDelayMs))
          attempt += 1
          continue
        }
        throw new LodestarError('NETWORK_ERROR', `SSE 连接失败：${errorMessage(error)}`, { cause: error })
      }

      if (!response.ok) {
        const error = await readError(response)
        if (reconnect && error.retryable && attempt < reconnect.maxAttempts) {
          await delay(Math.min(reconnect.initialDelayMs * 2 ** attempt, reconnect.maxDelayMs))
          attempt += 1
          continue
        }
        throw error
      }
      if (!response.body) throw new LodestarError('STREAM_ERROR', 'SSE 响应没有可读流')

      let parseError: LodestarError | undefined
      let terminalSeen = false
      const parser = createParser({
        onEvent(message) {
          if (message.event === 'ping' || message.data.length === 0) return

          let envelope: SseEnvelope
          try {
            envelope = JSON.parse(message.data) as SseEnvelope
          } catch (error) {
            parseError = new LodestarError('STREAM_ERROR', 'SSE 事件不是合法 JSON', { cause: error })
            return
          }
          if (!Number.isSafeInteger(envelope.seq) || envelope.seq <= lastSeq) return
          lastSeq = envelope.seq
          if (envelope.type === 'run.end') terminalSeen = true
          options.onEvent(envelope)
        },
        onError(error) {
          parseError = new LodestarError('STREAM_ERROR', `SSE 解析失败：${error.message}`, { cause: error })
        },
      })

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let done = false
      try {
        while (!done && !terminalSeen) {
          const chunk = await reader.read()
          if (chunk.done) {
            done = true
            break
          }
          parser.feed(decoder.decode(chunk.value, { stream: true }))
          if (parseError) throw parseError
        }
        if (done) parser.feed(decoder.decode())
        if (parseError) throw parseError
      } catch (error) {
        if (isAbort(error, options.signal)) throw new LodestarError('ABORTED', 'SSE 订阅已取消', { cause: error })
        if (error instanceof LodestarError) throw error
        throw new LodestarError('STREAM_ERROR', `SSE 读取失败：${errorMessage(error)}`, { cause: error, retryable: true })
      } finally {
        if (!done) await reader.cancel().catch(() => {})
        reader.releaseLock()
      }

      if (terminalSeen) {
        options.onEnd?.()
        return
      }

      const streamError = new LodestarError('STREAM_ERROR', '事件流在 run.end 前结束', { retryable: true })
      if (!reconnect || attempt >= reconnect.maxAttempts) throw streamError
      await delay(Math.min(reconnect.initialDelayMs * 2 ** attempt, reconnect.maxDelayMs))
      attempt += 1
    }
  }

  async #request<T>(path: string, init: RequestInit = {}, options: RequestOptions = {}): Promise<T> {
    const headers = new Headers(await this.#headers?.())
    for (const [key, value] of new Headers(init.headers)) headers.set(key, value)
    headers.set('accept', 'application/json')
    if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json')

    let response: Response
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, { ...init, headers, signal: requestSignal(options) })
    } catch (error) {
      if (isAbort(error, options.signal)) throw new LodestarError('ABORTED', '请求已取消', { cause: error })
      throw new LodestarError('NETWORK_ERROR', `请求失败：${errorMessage(error)}`, { cause: error })
    }

    if (!response.ok) throw await readError(response)

    const text = await response.text()
    if (text.length === 0) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch (error) {
      throw new LodestarError('HTTP_ERROR', 'Lodestar 响应不是合法 JSON', { status: response.status, details: text, cause: error })
    }
  }
}

export function createLodestarClient(options: LodestarClientOptions): LodestarClient {
  return new LodestarClient(options)
}
