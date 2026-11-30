import { createParser } from 'eventsource-parser'
import type { SseEnvelope } from '@eosway/lodestar-spec'

import { LodestarError, errorForStatus } from './errors.js'
import type { CreateRunResponse, LodestarClientOptions, RunDetail, RunListFilter, RunListResponse, SubscribeEventsOptions } from './types.js'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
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

export class LodestarClient {
  readonly #baseUrl: string
  readonly #headers: LodestarClientOptions['headers']
  readonly #fetch: typeof fetch

  constructor(options: LodestarClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.#headers = options.headers
    this.#fetch = options.fetch ?? fetch
  }

  async createRun(input: string): Promise<CreateRunResponse> {
    return this.#request<CreateRunResponse>('/runs', {
      method: 'POST',
      body: JSON.stringify({ input }),
    })
  }

  async getRun(runId: string): Promise<RunDetail> {
    return this.#request<RunDetail>(`/runs/${encodeURIComponent(runId)}`)
  }

  async listRuns(filter: RunListFilter = {}): Promise<RunListResponse> {
    const query = new URLSearchParams()
    if (filter.status !== undefined) query.set('status', filter.status)
    if (filter.limit !== undefined) query.set('limit', String(filter.limit))
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return this.#request<RunListResponse>(`/runs${suffix}`)
  }

  async subscribeEvents(runId: string, options: SubscribeEventsOptions): Promise<void> {
    const headers = new Headers(await this.#headers?.())
    headers.set('accept', 'text/event-stream')
    if (options.lastEventId !== undefined) headers.set('last-event-id', String(options.lastEventId))

    let response: Response
    try {
      response = await this.#fetch(`${this.#baseUrl}/runs/${encodeURIComponent(runId)}/events`, {
        method: 'GET',
        headers,
        signal: options.signal,
      })
    } catch (error) {
      if (isAbort(error)) throw new LodestarError('ABORTED', 'SSE 订阅已取消', { cause: error })
      throw new LodestarError('NETWORK_ERROR', `SSE 连接失败：${errorMessage(error)}`, { cause: error })
    }

    if (!response.ok) throw await readError(response)
    if (!response.body) throw new LodestarError('STREAM_ERROR', 'SSE 响应没有可读流')

    let parseError: LodestarError | undefined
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
        options.onEvent(envelope)
      },
      onError(error) {
        parseError = new LodestarError('STREAM_ERROR', `SSE 解析失败：${error.message}`, { cause: error })
      },
    })

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        parser.feed(decoder.decode(value, { stream: true }))
      }
      parser.feed(decoder.decode())
      if (parseError) throw parseError
      options.onEnd?.()
    } catch (error) {
      if (isAbort(error)) throw new LodestarError('ABORTED', 'SSE 订阅已取消', { cause: error })
      if (error instanceof LodestarError) throw error
      throw new LodestarError('STREAM_ERROR', `SSE 读取失败：${errorMessage(error)}`, { cause: error })
    } finally {
      reader.releaseLock()
    }
  }

  async #request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(await this.#headers?.())
    headers.set('accept', 'application/json')
    if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json')

    let response: Response
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, { ...init, headers })
    } catch (error) {
      if (isAbort(error)) throw new LodestarError('ABORTED', '请求已取消', { cause: error })
      throw new LodestarError('NETWORK_ERROR', `请求失败：${errorMessage(error)}`, { cause: error })
    }

    if (!response.ok) throw await readError(response)
    return (await response.json()) as T
  }
}

export function createLodestarClient(options: LodestarClientOptions): LodestarClient {
  return new LodestarClient(options)
}
