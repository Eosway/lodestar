import { createHash } from 'node:crypto'

import type { OutboundPermissionBinding, OutboundPurpose, OutboundRequest } from '@eosway/lodestar-control'

export interface OutboundHttpRequest {
  readonly method: string
  readonly path: string
  readonly query?: Record<string, unknown>
  readonly headers?: Record<string, string>
  readonly body?: unknown
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface OutboundAuthorizationInput {
  readonly scope: OutboundPermissionBinding['scope']
  readonly purpose: OutboundPermissionBinding['purpose']
  readonly operationId?: string
  readonly runId?: string
  readonly attemptId: string
  readonly target: string
}

export interface ControlledHttpSendInput {
  readonly permission: OutboundPermissionBinding
  readonly request: OutboundRequest
  readonly http: OutboundHttpRequest
  readonly expectedTarget?: string
  readonly signal?: AbortSignal
  readonly authorizationContext?: { readonly operationId?: string; readonly runId?: string }
  readonly preSendCheck?: () => boolean | Promise<boolean>
}

export interface ControlledHttpExchange {
  readonly status: number
  readonly headers: Headers
  readonly text: string
  readonly data: unknown
  readonly bodyIsJson: boolean
  readonly contentType: string | undefined
  readonly responseDigest: string
  readonly evidenceRef: string
  readonly receivedAt: number
}

export type OutboundBlockedReason =
  | 'origin-mismatch'
  | 'purpose-mismatch'
  | 'target-mismatch'
  | 'request-digest-mismatch'
  | 'permission-expired'
  | 'credential-unavailable'
  | 'invalid-permission'
  | 'invalid-request'
  | 'aborted'
  | 'reuse'
  | 'network'

export class OutboundHttpError extends Error {
  readonly reason: OutboundBlockedReason
  readonly outbound: boolean
  readonly status: number | undefined

  constructor(reason: OutboundBlockedReason, message: string, options: { readonly outbound: boolean; readonly status?: number } = { outbound: false }) {
    super(message)
    this.name = 'OutboundHttpError'
    this.reason = reason
    this.outbound = options.outbound
    this.status = options.status
  }
}

export interface ControlledHttpEgressOptions {
  readonly baseUrl: string
  readonly authorization?: (input: OutboundAuthorizationInput) => string | undefined | Promise<string | undefined>
  readonly clock: { now(): number }
  readonly fetchImpl?: typeof fetch
  readonly defaultTimeoutMs?: number
}

export interface ControlledHttpEgress {
  send(input: ControlledHttpSendInput): Promise<ControlledHttpExchange>
  fetchFor(input: {
    readonly permission: OutboundPermissionBinding
    readonly request: OutboundRequest
    readonly expectedTarget?: string
    readonly signal?: AbortSignal
  }): typeof fetch
}

function sha256HexText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (!isPlainRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const nested = value[key]
    if (nested !== undefined) out[key] = sortValue(nested)
  }
  return out
}

/** Stable JSON used only for local digest/revision calculations, never for wire payloads. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

export function sha256Canonical(value: unknown): string {
  return sha256HexText(canonicalJson(value))
}

export function sha256Text(text: string): string {
  return sha256HexText(text)
}

/** Parity copy of control's localDigest for binding control-issued request digests at the outbound edge. */
export function localControlDigest(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  let out = ''
  for (let seed = 0; seed < 8; seed += 1) {
    let hash = 2166136261 ^ Math.imul(seed + 1, 0x9e3779b9)
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    out += (hash >>> 0).toString(16).padStart(8, '0')
  }
  return out
}

function parseBase(baseUrl: string): { readonly origin: string; readonly basePath: string } {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new OutboundHttpError('origin-mismatch', '受控出站 baseUrl 非法')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new OutboundHttpError('origin-mismatch', '受控出站只允许 http/https')
  return { origin: url.origin, basePath: url.pathname.replace(/\/+$/, '') }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function validatePermission(input: {
  readonly permission: OutboundPermissionBinding
  readonly request: OutboundRequest
  readonly purpose: OutboundPurpose
  readonly expectedTarget: string | undefined
  readonly now: number
}): void {
  const { permission, request } = input
  if (!isPlainRecord(permission) || !isPlainRecord(request)) {
    throw new OutboundHttpError('invalid-permission', '受控出站许可缺失')
  }
  if (permission.purpose !== input.purpose) {
    throw new OutboundHttpError('purpose-mismatch', `受控出站用途不匹配：${String(permission.purpose)}`)
  }
  if (
    !isNonEmptyString(permission.permissionRef) ||
    !isNonEmptyString(permission.attemptId) ||
    !isNonEmptyString(permission.target) ||
    !isNonEmptyString(permission.requestDigest) ||
    !isNonEmptyString(permission.scope?.subjectId) ||
    !isNonEmptyString(permission.scope?.domainId)
  ) {
    throw new OutboundHttpError('invalid-permission', '受控出站许可字段不完整')
  }
  if (input.expectedTarget !== undefined && permission.target !== input.expectedTarget) {
    throw new OutboundHttpError('target-mismatch', '受控出站目标与已发放许可不一致')
  }
  if (permission.requestDigest !== request.payloadDigest) {
    throw new OutboundHttpError('request-digest-mismatch', '受控出站请求摘要与已发放许可不一致')
  }
  if (!Number.isSafeInteger(permission.validUntil) || input.now >= permission.validUntil || request.now >= permission.validUntil) {
    throw new OutboundHttpError('permission-expired', '受控出站许可已过期')
  }
  if (!Number.isFinite(request.now) || !Number.isFinite(input.now)) {
    throw new OutboundHttpError('permission-expired', '受控出站时钟非法')
  }
}

function resolveUrl(base: { readonly origin: string; readonly basePath: string }, path: string): URL {
  if (!path.startsWith('/')) throw new OutboundHttpError('target-mismatch', '受控出站只允许绝对路径')
  const url = new URL(`${base.basePath}${path}`, base.origin)
  if (url.origin !== base.origin) throw new OutboundHttpError('origin-mismatch', '受控出站目标越过配置 origin')
  if (base.basePath !== '' && !(url.pathname === base.basePath || url.pathname.startsWith(`${base.basePath}/`))) {
    throw new OutboundHttpError('target-mismatch', '受控出站目标越过配置 basePath')
  }
  return url
}

function attachQuery(url: URL, query: Record<string, unknown> | undefined): void {
  if (query === undefined) return
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) if (item !== undefined) url.searchParams.append(key, String(item))
      continue
    }
    url.searchParams.append(key, String(value))
  }
}

function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers !== undefined) {
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === 'string') out[key] = value
    }
  }
  return out
}

function abortError(signal: AbortSignal): OutboundHttpError {
  return new OutboundHttpError('aborted', signal.reason instanceof Error ? signal.reason.message : '受控出站已取消')
}

export function createControlledHttpEgress(options: ControlledHttpEgressOptions): ControlledHttpEgress {
  const base = parseBase(options.baseUrl)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
  if (typeof fetchImpl !== 'function') throw new OutboundHttpError('invalid-request', '受控出站缺少 fetch 实现')

  const performRawFetch = async (input: {
    readonly permission: OutboundPermissionBinding
    readonly request: OutboundRequest
    readonly purpose: OutboundPurpose
    readonly expectedTarget: string | undefined
    readonly url: URL
    readonly init: RequestInit
    readonly timeoutMs: number | undefined
    readonly signal: AbortSignal | undefined
    readonly authorization: string | undefined
  }): Promise<Response> => {
    validatePermission({
      permission: input.permission,
      request: input.request,
      purpose: input.purpose,
      expectedTarget: input.expectedTarget,
      now: options.clock.now(),
    })
    if (signalAborted(input.signal)) throw abortError(input.signal as AbortSignal)
    const method = (input.init.method ?? 'GET').toUpperCase()
    const headers: Headers = new Headers(input.init.headers)
    if (input.authorization !== undefined && input.authorization.length > 0) headers.set('authorization', input.authorization)
    const controller = new AbortController()
    const abortOuter = (): void => controller.abort(input.signal?.reason)
    if (input.signal !== undefined) {
      if (signalAborted(input.signal)) throw abortError(input.signal as AbortSignal)
      input.signal.addEventListener('abort', abortOuter, { once: true })
    }
    const timeoutMs = Math.max(1, Math.trunc(input.timeoutMs ?? defaultTimeoutMs))
    const timer = setTimeout(() => controller.abort(new Error('outbound timeout')), timeoutMs)
    timer.unref?.()
    try {
      if (controller.signal.aborted) throw abortError(controller.signal)
      // Exactly one fetch call. Redirects are surfaced to the caller and never followed or retried.
      return await fetchImpl(input.url, {
        ...input.init,
        method,
        headers,
        redirect: 'manual',
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof OutboundHttpError) throw error
      if (controller.signal.aborted) {
        if (signalAborted(input.signal)) throw abortError(input.signal as AbortSignal)
        throw new OutboundHttpError('network', '受控出站超时', { outbound: true })
      }
      throw new OutboundHttpError('network', `受控出站网络失败：${error instanceof Error ? error.message : 'unknown'}`, { outbound: true })
    } finally {
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', abortOuter)
    }
  }

  const resolveAuthorization = async (input: {
    readonly permission: OutboundPermissionBinding
    readonly context: { readonly operationId?: string; readonly runId?: string } | undefined
  }): Promise<string> => {
    if (options.authorization === undefined) {
      throw new OutboundHttpError('credential-unavailable', '受控出站缺少业务凭据提供者')
    }
    let value: unknown
    try {
      value = await options.authorization({
        scope: { subjectId: input.permission.scope.subjectId, domainId: input.permission.scope.domainId },
        purpose: input.permission.purpose,
        ...(input.context?.operationId === undefined ? {} : { operationId: input.context.operationId }),
        ...(input.context?.runId === undefined ? {} : { runId: input.context.runId }),
        attemptId: input.permission.attemptId,
        target: input.permission.target,
      })
    } catch {
      throw new OutboundHttpError('credential-unavailable', '受控出站凭据不可用')
    }
    if (typeof value !== 'string' || value.trim().length === 0 || /[\r\n]/.test(value)) {
      throw new OutboundHttpError('credential-unavailable', '受控出站缺少业务凭据')
    }
    return value
  }

  const send: ControlledHttpEgress['send'] = async (input) => {
    if (!isPlainRecord(input.http) || !isNonEmptyString(input.http.method) || !isNonEmptyString(input.http.path)) {
      throw new OutboundHttpError('invalid-request', '受控出站请求形态非法')
    }
    if (
      input.permission.purpose !== 'model' &&
      input.permission.purpose !== 'business-read' &&
      input.permission.purpose !== 'confirmed-write' &&
      input.permission.purpose !== 'bound-read' &&
      input.permission.purpose !== 'host-action'
    ) {
      throw new OutboundHttpError('purpose-mismatch', '未知受控出站用途')
    }
    validatePermission({
      permission: input.permission,
      request: input.request,
      purpose: input.permission.purpose,
      expectedTarget: input.expectedTarget,
      now: options.clock.now(),
    })
    const url = resolveUrl(base, input.http.path)
    attachQuery(url, input.http.query)
    const headers = normalizeHeaders(input.http.headers)
    let body: string | undefined
    if (input.http.body !== undefined) {
      body = JSON.stringify(input.http.body)
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json'
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) headers['content-length'] = String(Buffer.byteLength(body))
    }
    const authorization = await resolveAuthorization({ permission: input.permission, context: input.authorizationContext })
    if (signalAborted(input.signal)) throw abortError(input.signal as AbortSignal)
    if (input.preSendCheck !== undefined) {
      let allowed: boolean
      try {
        allowed = (await input.preSendCheck()) === true
      } catch {
        allowed = false
      }
      if (!allowed) throw new OutboundHttpError('permission-expired', '受控出站发送前许可已失效')
      validatePermission({
        permission: input.permission,
        request: input.request,
        purpose: input.permission.purpose,
        expectedTarget: input.expectedTarget,
        now: options.clock.now(),
      })
    }
    const response = await performRawFetch({
      permission: input.permission,
      request: input.request,
      purpose: input.permission.purpose,
      expectedTarget: input.expectedTarget,
      url,
      init: {
        method: input.http.method,
        headers,
        ...(body === undefined ? {} : { body }),
      },
      timeoutMs: input.http.timeoutMs,
      signal: input.http.signal ?? input.signal,
      authorization,
    })
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      throw new OutboundHttpError('network', `受控出站读取响应失败：${error instanceof Error ? error.message : 'unknown'}`, {
        outbound: true,
        status: response.status,
      })
    }
    const contentType = response.headers.get('content-type') ?? undefined
    let data: unknown = text
    let bodyIsJson = false
    if (text.length > 0) {
      try {
        data = JSON.parse(text) as unknown
        bodyIsJson = true
      } catch {
        data = text
      }
    }
    const responseDigest = sha256HexText(text)
    return {
      status: response.status,
      headers: response.headers,
      text,
      data,
      bodyIsJson,
      contentType,
      responseDigest,
      evidenceRef: `outbound:${response.status}:${responseDigest.slice(0, 24)}`,
      receivedAt: options.clock.now(),
    }
  }

  const fetchFor: ControlledHttpEgress['fetchFor'] = (input) => {
    let used = false
    return async (resource, init) => {
      if (used) throw new OutboundHttpError('reuse', '受控模型请求只允许一次实际发送')
      used = true
      const rawResource = resource instanceof Request ? resource.url : resource instanceof URL ? resource.toString() : String(resource)
      const url = new URL(rawResource, base.origin)
      if (url.origin !== base.origin) throw new OutboundHttpError('origin-mismatch', '受控模型请求越过配置 origin')
      if (base.basePath !== '' && !(url.pathname === base.basePath || url.pathname.startsWith(`${base.basePath}/`))) {
        throw new OutboundHttpError('target-mismatch', '受控模型请求越过配置 basePath')
      }
      const method = (init?.method ?? (resource instanceof Request ? resource.method : 'GET')).toUpperCase()
      const response = await performRawFetch({
        permission: input.permission,
        request: input.request,
        purpose: 'model',
        expectedTarget: input.expectedTarget,
        url,
        init: {
          ...(init ?? {}),
          method,
        },
        timeoutMs: undefined,
        signal: init?.signal ?? input.signal,
        authorization: undefined,
      })
      return response
    }
  }

  return { send, fetchFor }
}
