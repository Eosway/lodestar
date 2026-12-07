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
  /**
   * 上游返回的 `Content-Type` 原文（可缺省）。
   *
   * 内核据此判「2xx 但不是 JSON」——基地址少一段时网关会用 200 回一页 SPA 登录 HTML，
   * 没有这个信息就只能当正常响应去判 `successWhen`，报出来的码会把排查方向带偏。
   * 缺省表示传输层不提供这个信息：此时内核不做该判定（保真，而不是猜）。
   */
  readonly contentType?: string
}

/** 出站传输：运行时只发声明过的请求，具体实现由调用方注入。 */
export interface Transport {
  request(request: TransportRequest): Promise<TransportResponse>
}
