import type { HttpMethod } from '@eosway/lodestar-spec'

export interface TransportRequest {
  readonly method: HttpMethod
  readonly path: string
  readonly headers?: Record<string, string>
  readonly query?: Record<string, unknown>
  readonly body?: Record<string, unknown>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface TransportResponse {
  readonly status: number
  readonly data: unknown
}

/** 出站传输：运行时只发声明过的请求，具体实现由调用方注入。 */
export interface Transport {
  request(request: TransportRequest): Promise<TransportResponse>
}
