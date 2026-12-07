import type { Transport, TransportRequest, TransportResponse } from './transport.js'

export interface FetchTransportOptions {
  /** 后端基地址，例如 http://127.0.0.1:8080 */
  readonly baseUrl: string
  /** 每次请求解析完整 Authorization Header 值；原样转发，不补 Bearer。 */
  readonly authorization?: () => string | undefined | Promise<string | undefined>
  readonly timeoutMs?: number
  readonly headers?: Record<string, string>
}

function buildUrl(baseUrl: string, request: TransportRequest): string {
  const root = baseUrl.replace(/\/+$/, '')
  const path = request.path.startsWith('/') ? request.path : `/${request.path}`
  const url = new URL(`${root}${path}`)

  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item))
      continue
    }
    url.searchParams.set(key, String(value))
  }

  return url.toString()
}

/**
 * 基于 fetch 的出站实现。
 *
 * 非 2xx 不抛错，原样返回，由 `successWhen` 判定业务成败；
 * 网络层异常才抛出，由运行时归类为 UPSTREAM_UNAVAILABLE。
 */
export function createFetchTransport(options: FetchTransportOptions): Transport {
  const timeoutMs = options.timeoutMs ?? 30000

  return {
    async request(request: TransportRequest): Promise<TransportResponse> {
      const headers = new Headers({ accept: 'application/json' })
      for (const [key, value] of Object.entries({ ...options.headers, ...request.headers })) headers.set(key, value)

      const authorization = await options.authorization?.()
      if (authorization) headers.set('authorization', authorization)

      const body = request.body === undefined ? undefined : JSON.stringify(request.body)
      if (body !== undefined) headers.set('content-type', 'application/json')

      const response = await fetch(buildUrl(options.baseUrl, request), {
        method: request.method,
        headers,
        body,
        signal: request.signal
          ? request.timeoutMs === undefined
            ? request.signal
            : AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)])
          : AbortSignal.timeout(request.timeoutMs ?? timeoutMs),
      })

      const text = await response.text()
      const contentType = response.headers.get('content-type') ?? ''
      let data: unknown = text
      if (text && contentType.includes('json')) {
        try {
          data = JSON.parse(text)
        } catch {
          data = text
        }
      }

      return { status: response.status, data, contentType: contentType.length > 0 ? contentType : undefined }
    },
  }
}
