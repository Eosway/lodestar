import type { Binding } from '@eosway/lodestar-capset'

import { applyMapping, type MappingContext } from '../mapping.js'
import { fillPath } from '../path-template.js'
import type { TransportRequest } from '../transport.js'

export function buildRequest(
  binding: Binding,
  mapping: MappingContext,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly idempotencyKey?: string } = {}
): TransportRequest {
  const { request } = binding
  const mappedHeaders = applyMapping(request.headers, mapping) as Record<string, string> | undefined
  const headers = options.idempotencyKey ? { ...(mappedHeaders ?? {}), 'idempotency-key': options.idempotencyKey } : mappedHeaders
  // 占位缺值时 `fillPath` 抛错：宁可整次调用失败，也不能拼出缺段的路径打到别的资源上。
  const pathParams = applyMapping(request.pathParams, mapping) ?? {}

  return {
    method: request.method,
    path: fillPath(request.path, pathParams),
    headers,
    query: applyMapping(request.query, mapping),
    body: applyMapping(request.body, mapping),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  }
}
