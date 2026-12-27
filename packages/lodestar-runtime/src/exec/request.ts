import { fillPath } from '@eosway/lodestar-core'
import type { Binding } from '@eosway/lodestar-capset'

import { applyMapping, type MappingContext } from '../mapping.js'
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
    query: applyQueryDefaults(applyMapping(request.query, mapping), request.queryDefaults),
    body: applyMapping(request.body, mapping),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  }
}

function applyQueryDefaults(query: Record<string, unknown> | undefined, defaults: Binding['request']['queryDefaults']): Record<string, unknown> | undefined {
  if (query === undefined || defaults === undefined) return query
  let result = query
  for (const key of Object.keys(defaults)) {
    if (!Object.hasOwn(defaults, key)) continue
    const current = Object.hasOwn(result, key) ? result[key] : undefined
    if (current !== undefined) continue
    if (result === query) result = { ...query }
    Object.defineProperty(result, key, {
      value: defaults[key],
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return result
}
