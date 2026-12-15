import { createParser } from 'eventsource-parser'
import { describeError, type SseEnvelope } from '@eosway/lodestar-spec'

import { LodestarError, errorForStatus } from './errors.js'
import type {
  ArchiveConversationResponse,
  CapabilitiesView,
  ConversationDetail,
  ConversationItemsQuery,
  ConversationItemsResponse,
  ConversationListFilter,
  ConversationListResponse,
  CreateConversationOptions,
  CreateConversationResponse,
  CreateRunOptions,
  CreateRunResponse,
  DecideApprovalOptions,
  DecideApprovalResponse,
  EventPage,
  SubmitFormOptions,
  SubmitFormResponse,
  EventQuery,
  IdempotencyLookup,
  InvocationPage,
  InvocationQuery,
  LodestarClientOptions,
  ReconnectOptions,
  RenameConversationResponse,
  RequestOptions,
  RunDetail,
  RunListFilter,
  RunListResponse,
  SubscribeEventsOptions,
} from './types.js'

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

/**
 * 列表类响应的最小形状校验：`items` 必须是数组。
 *
 * `#request` 只保证「响应是 JSON」，不保证是这份契约的形状。把 `{}` 或错误体当空列表交出去，
 * 症状是「列表永远空白」——既没有异常也没有日志，之后排查只能一处一处翻代码。
 */
function requireItems<T>(body: unknown, what: string): T {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as { items?: unknown }).items)) {
    throw new LodestarError('HTTP_ERROR', `${what}响应缺少 items 数组`, { details: body })
  }
  return body as T
}

/**
 * 会话改名的响应形状校验：`conversationId` 必须是非空字符串、`title` 必须是字符串。
 *
 * 与 `requireItems` 同一个理由：`#request` 只保证「响应是 JSON」。一个 `{}` 被当成改名成功，
 * 面板会把会话标题写成 `undefined`，而用户以为改好了。
 */
function requireRename(body: unknown): RenameConversationResponse {
  const value = (body ?? {}) as { conversationId?: unknown; title?: unknown }
  if (typeof value.conversationId !== 'string' || value.conversationId.length === 0 || typeof value.title !== 'string') {
    throw new LodestarError('HTTP_ERROR', '会话改名响应缺少 conversationId 或 title', { details: body })
  }
  return body as RenameConversationResponse
}

/**
 * 归档响应的形状校验：`conversationId` 必须是非空字符串；`archivedAt` **要么缺席、要么是字符串**。
 *
 * 不补默认值：归档时服务端一定会给 `archivedAt`，缺席就说明这次不是归档那一路的响应——
 * 把它当成「归档成功但没有时间」会掩盖一次错误的路由匹配。取消归档时缺席是**正常**的，不回填。
 */
function requireArchive(body: unknown): ArchiveConversationResponse {
  const value = (body ?? {}) as { conversationId?: unknown; archivedAt?: unknown }
  if (typeof value.conversationId !== 'string' || value.conversationId.length === 0) {
    throw new LodestarError('HTTP_ERROR', '会话归档响应缺少 conversationId', { details: body })
  }
  if (value.archivedAt !== undefined && typeof value.archivedAt !== 'string') {
    throw new LodestarError('HTTP_ERROR', '会话归档响应的 archivedAt 不是字符串', { details: body })
  }
  return body as ArchiveConversationResponse
}

export class LodestarClient {
  readonly #baseUrl: string
  readonly #headers: LodestarClientOptions['headers']
  readonly #fetch: typeof fetch

  constructor(options: LodestarClientOptions) {
    // 空白 baseUrl 是配置错误，不是「用相对路径」：`''` 拼出来的是 `/runs`，会静默打到当前页面的源上。
    const baseUrl = options.baseUrl.trim()
    if (baseUrl.length === 0) throw new LodestarError('INVALID_ARGUMENT', 'baseUrl must not be blank')
    this.#baseUrl = baseUrl.replace(/\/+$/, '')
    this.#headers = options.headers
    // 默认 fetch 必须**间接**调用：`globalThis.fetch` 是带 brand check 的内建方法，
    // 裸引用之后若以别的东西作 `this` 调用（例如被赋到某个对象上当方法用），浏览器会抛
    // `TypeError: Illegal invocation`。用箭头包装一次，调用点永远是 `globalThis.fetch(...)`，
    // 与 `fetch.bind(globalThis)` 等价，但不占一个绑定函数。
    const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
    const onUnauthorized = options.onUnauthorized
    // 只在需要通知时包一层，别让没用它的调用方也付一层闭包。
    this.#fetch =
      onUnauthorized === undefined
        ? fetchImpl
        : async (input, init) => {
            const response = await fetchImpl(input, init)
            // 401 只通知，不接管：把同一个 response 原样交回调用方，status 与正文都不动。
            if (response.status === 401) {
              // 通知失败不得改变这次请求的结果：回调抛错会让 401 变成 NETWORK_ERROR，
              // status 与正文全丢——那等于把「登录过期」报成「网络断了」。
              //
              // `Promise.resolve(...)` 是给 async 回调准备的：同步 throw 由 catch 接住，
              // 返回的 rejected promise 由 `.catch(() => {})` 接住——两条路都不能留未处理拒绝。
              try {
                void Promise.resolve(onUnauthorized()).catch(() => {
                  // 有意吞掉：这是通知，不是这次请求的一部分。
                })
              } catch {
                // 同步抛错走这里；两者的处理口径一致。
              }
            }
            return response
          }
  }

  async createRun(input: string, options: CreateRunOptions = {}): Promise<CreateRunResponse> {
    const headers: Record<string, string> = {}
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey
    // 可选键一律「不传就不带」：`routes` 与 `conversationId` 都是后加的，没指定时 body 里不该留一个
    // 假字段——日志、幂等比对、会话归属排查都要靠 body 原话说话，多出来的键会让人以为调用方指定过。
    const body = {
      input,
      ...(options.routes === undefined ? {} : { routes: options.routes }),
      ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
    }
    return this.#request<CreateRunResponse>('/runs', { method: 'POST', body: JSON.stringify(body), headers }, options)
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

  /**
   * 能力面：模型当前能看到的工具清单、被扣下的工具，以及资产诊断。
   *
   * 面板此前只能自己手写 `fetch(`${baseUrl}/capabilities`)`，于是又多一份身份头与错误映射；
   * 这个方法只是把既有请求路径（身份头、超时、非 2xx → `LodestarError`、非 JSON → `HTTP_ERROR`）
   * 接到契约里的 `CapabilitiesView` 上。**不**顺带暴露通用 `request()`：那会让 client 的每个
   * 端点都能被绕过，错误映射也就没有了唯一出口。
   */
  async capabilities(options: RequestOptions = {}): Promise<CapabilitiesView> {
    return this.#request<CapabilitiesView>('/capabilities', {}, options)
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
   * 新建会话（多轮的第一步）。
   *
   * body 恒为 `{}` 或 `{ title }`：身份头已经决定了归属，body 里**没有**任何能指定归属的键。
   * 不传标题就由服务端起名（带服务端本地时间），client 不补默认值——两处各拼一个名字，
   * 用户看到的就会是「同一个会话两个标题」。
   */
  async createConversation(options: CreateConversationOptions = {}, requestOptions: RequestOptions = {}): Promise<CreateConversationResponse> {
    // 恒发 `{}`：声明了 application/json 却给空 body 会被服务端判成非法 JSON（与 cancelRun 同理）。
    const body = options.title === undefined ? {} : { title: options.title }
    return this.#request<CreateConversationResponse>('/conversations', { method: 'POST', body: JSON.stringify(body) }, requestOptions)
  }

  /**
   * 列本人的会话，新的在前。默认不含已归档；`limit` 缺省由服务端取 50（上限 200）。
   */
  async listConversations(filter: ConversationListFilter = {}, requestOptions: RequestOptions = {}): Promise<ConversationListResponse> {
    const search = new URLSearchParams()
    if (filter.limit !== undefined) search.set('limit', String(filter.limit))
    if (filter.includeArchived !== undefined) search.set('includeArchived', String(filter.includeArchived))
    const suffix = search.toString()
    const body = await this.#request<unknown>(`/conversations${suffix.length > 0 ? `?${suffix}` : ''}`, {}, requestOptions)
    return requireItems<ConversationListResponse>(body, '会话列表')
  }

  /**
   * 读一个会话的摘要。
   *
   * 不存在与「不是本人的」都是 404 `conversation_not_found`：服务端刻意不区分，
   * 否则这个端点就成了「某个会话 id 存不存在」的探测器。
   */
  async getConversation(conversationId: string, requestOptions: RequestOptions = {}): Promise<ConversationDetail> {
    return this.#request<ConversationDetail>(`/conversations/${encodeURIComponent(conversationId)}`, {}, requestOptions)
  }

  /**
   * 改会话标题，返回服务端落库后的那一个。
   *
   * body 恒为 `{"title": "..."}`：`PATCH` 是局部更新，`title` 是这里唯一允许改的字段——
   * 条件展开（`title` 为 `undefined` 时发 `{}`）会让一次「改标题」变成一次空 PATCH，
   * 服务端判 400 `invalid_title`，而调用方以为自己发了。
   *
   * 400 `invalid_title`（空串 / 超 100 字符）与 404 `conversation_not_found`（不存在与不是本人的
   * 同一个码）都按既有映射抛 `LodestarError`，不在这里另造码。
   */
  async renameConversation(conversationId: string, title: string, requestOptions: RequestOptions = {}): Promise<RenameConversationResponse> {
    const body = await this.#request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}`,
      { method: 'PATCH', body: JSON.stringify({ title }) },
      requestOptions
    )
    return requireRename(body)
  }

  /**
   * 归档 / 取消归档一个会话（**软删**：列表默认看不到，`includeArchived: true` 仍在）。
   *
   * body 恒为 `{"archived":true}` 或 `{"archived":false}`：`archived` 是布尔，不是字符串、不是省略。
   * 同一条 `PATCH` 上一次**只改一件事**：`title` 与 `archived` 必须且只能给一个——两个都不给是
   * 「这次 PATCH 什么都不改」，两个都给是「半成功」（标题改了归档没改），服务端一律 400 `invalid_body`。
   * `archived` 不是布尔是 400 `invalid_archived`。两个码都按既有映射抛 `LodestarError`。
   *
   * 响应形状见 `ArchiveConversationResponse`：取消归档时**没有** `archivedAt` 键。
   */
  async archiveConversation(conversationId: string, archived: boolean, requestOptions: RequestOptions = {}): Promise<ArchiveConversationResponse> {
    const body = await this.#request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}`,
      { method: 'PATCH', body: JSON.stringify({ archived }) },
      requestOptions
    )
    return requireArchive(body)
  }

  /**
   * 分页读会话条目（`seq` 升序，会话内**从 0 起**——首条 `system` 就是 `seq=0`）。
   *
   * 这是读会话历史的唯一入口（`/messages` 端点已随确认机制一起删除）：消息只是条目里的一类，
   * 工具卡与审批状态都只在条目上，读两次会得出两份互相矛盾的「历史」。
   *
   * `afterSeq: 0` 是有效游标，必须如实发出；服务端缺省是「第一条之前」，不发就是从头读。
   * 负值不是游标，是调用方算错了：不发它，也不替调用方改成 0——改成 0 会把「传错了」伪装成
   * 「读到了第一页」。
   *
   * 翻页用响应里的 `nextAfter`（不是最后一条可见条目的 `seq`）：`null` 即到头。
   */
  async listConversationItems(
    conversationId: string,
    query: ConversationItemsQuery = {},
    requestOptions: RequestOptions = {}
  ): Promise<ConversationItemsResponse> {
    const search = new URLSearchParams()
    if (query.afterSeq !== undefined && query.afterSeq >= 0) search.set('afterSeq', String(query.afterSeq))
    if (query.limit !== undefined) search.set('limit', String(query.limit))
    const suffix = search.toString()
    const body = await this.#request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/items${suffix.length > 0 ? `?${suffix}` : ''}`,
      {},
      requestOptions
    )
    return requireItems<ConversationItemsResponse>(body, '会话条目')
  }

  /**
   * 对一条等着的工具调用做出裁决（放行 / 拒绝）。
   *
   * body 恒为 `{ decision }` 一个键：裁决只表达取舍，理由不随这里上行（与确认卡同一口径）。
   * 404 `approval_not_found`（条目不存在、或不属于这个会话）与 409 `approval_already_decided`
   * （已有人决过、或已到期）都抛 code 可判别的 `LodestarError`，由调用方静默收敛。
   */
  async decideApproval(
    conversationId: string,
    itemId: string,
    input: DecideApprovalOptions,
    requestOptions: RequestOptions = {}
  ): Promise<DecideApprovalResponse> {
    return this.#request<DecideApprovalResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/items/${encodeURIComponent(itemId)}/approval`,
      { method: 'POST', body: JSON.stringify({ decision: input.decision }) },
      requestOptions
    )
  }

  /**
   * 提交一张填好的表：落成「提交条目 + 一条等着的工具调用」，不建 run。
   *
   * 幂等键走 `Idempotency-Key` 头（与 `POST /runs` 同一口径）：同一次提交被重发时服务端回
   * 201（首次）或 200（命中既有），两份体的 id 相同——调用方不必自己判重。
   * 400 `invalid_body`（body 带了多余的键，例如自己指定 `callId`）与 400 `invalid_arguments`
   * （`values` 没过资产 schema，`details.errors`／`missing` 指出缺什么）都是**不可重试**的错。
   */
  async submitForm(conversationId: string, input: SubmitFormOptions, requestOptions: RequestOptions = {}): Promise<SubmitFormResponse> {
    return this.#request<SubmitFormResponse>(
      `/conversations/${encodeURIComponent(conversationId)}/forms`,
      {
        method: 'POST',
        body: JSON.stringify({ tool: input.tool, values: input.values }),
        ...(input.idempotencyKey === undefined ? {} : { headers: { 'idempotency-key': input.idempotencyKey } }),
      },
      requestOptions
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
        throw new LodestarError('NETWORK_ERROR', `SSE 连接失败：${describeError(error)}`, { cause: error })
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
        throw new LodestarError('STREAM_ERROR', `SSE 读取失败：${describeError(error)}`, { cause: error, retryable: true })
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
      throw new LodestarError('NETWORK_ERROR', `请求失败：${describeError(error)}`, { cause: error })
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
