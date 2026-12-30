import { HTTP_ERROR_NUMBERS, isHttpErrorCode } from '@eosway/lodestar-spec'
import type { FastifyReply, FastifyRequest } from 'fastify'

import { IdentityError } from '../identity.js'
import { WaitServiceError } from './wire-errors.js'
import type { HttpResult, RequestContext, ResourceEndpoints, SendCheck, WireError } from './resource-endpoints.js'

export function isStructuredWaitInputDetails(
  details: unknown
): details is { missing: readonly string[]; errors: readonly { path: string; message: string; keyword?: string }[] } {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return false
  const value = details as { missing?: unknown; errors?: unknown }
  return (
    Array.isArray(value.missing) &&
    value.missing.every((item) => typeof item === 'string') &&
    Array.isArray(value.errors) &&
    value.errors.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        typeof (item as { path?: unknown }).path === 'string' &&
        typeof (item as { message?: unknown }).message === 'string' &&
        ((item as { keyword?: unknown }).keyword === undefined || typeof (item as { keyword?: unknown }).keyword === 'string')
    )
  )
}

export function wireErrorPayload(code: string): { error: string } {
  switch (code) {
    case 'run_not_found':
      return { error: 'run_not_found' }
    case 'wait_not_found':
      return { error: 'wait_not_found' }
    case 'wait_already_decided':
      return { error: 'wait_already_decided' }
    case 'wait_already_submitted':
      return { error: 'wait_already_submitted' }
    case 'wait_expired':
      return { error: 'wait_expired' }
    case 'wait_cancelled':
      return { error: 'wait_cancelled' }
    case 'wait_kind_mismatch':
      return { error: 'wait_kind_mismatch' }
    case 'wait_input_version_conflict':
      return { error: 'wait_input_version_conflict' }
    case 'invalid_wait_input':
      return { error: 'invalid_wait_input' }
    case 'invalid_decision':
      return { error: 'invalid_decision' }
    case 'invalid_idempotency_key':
      return { error: 'invalid_idempotency_key' }
    case 'idempotency_key_conflict':
      return { error: 'idempotency_key_conflict' }
    case 'run_finished':
      return { error: 'run_finished' }
    case 'run_terminal':
      return { error: 'run_finished' }
    case 'conversation_not_found':
      return { error: 'conversation_not_found' }
    case 'not_found':
      return { error: 'not_found' }
    case 'invalid_after':
      return { error: 'invalid_after' }
    case 'invalid_after_seq':
      return { error: 'invalid_after_seq' }
    case 'invalid_limit':
      return { error: 'invalid_limit' }
    case 'invalid_input':
      return { error: 'invalid_input' }
    case 'invalid_routes':
      return { error: 'invalid_routes' }
    case 'routes_too_large':
      return { error: 'routes_too_large' }
    case 'invalid_title':
      return { error: 'invalid_title' }
    case 'invalid_body':
      return { error: 'invalid_body' }
    case 'invalid_archived':
      return { error: 'invalid_archived' }
    case 'invalid_include_archived':
      return { error: 'invalid_include_archived' }
    case 'conversation_busy':
      return { error: 'conversation_busy' }
    case 'conversation_archived':
      return { error: 'conversation_archived' }
    case 'run_not_resumable':
      return { error: 'run_not_resumable' }
    case 'stale_authorization_revision':
      return { error: 'stale_authorization_revision' }
    case 'reauthorization_not_required':
      return { error: 'reauthorization_not_required' }
    case 'authorization_context_lost':
      return { error: 'authorization_context_lost' }
    case 'authorization_revoked':
      return { error: 'authorization_revoked' }
    case 'authorization_unavailable':
      return { error: 'authorization_unavailable' }
    case 'event_cursor_out_of_range':
      return { error: 'event_cursor_out_of_range' }
    default:
      return { error: 'invalid_input' }
  }
}

export function sendProtocolError(reply: FastifyReply, rawCode: string, details?: unknown): void {
  const code = rawCode === 'run_terminal' ? 'run_finished' : isHttpErrorCode(rawCode) ? rawCode : 'INTERNAL'
  const error = HTTP_ERROR_NUMBERS[code]
  if (code === 'invalid_wait_input' && isStructuredWaitInputDetails(details)) {
    const { missing, errors } = details
    const publicDetails = {
      missing,
      errors: errors.map(({ path, message, keyword }) => ({ path, message, ...(keyword === undefined ? {} : { keyword }) })),
    }
    reply.code(200).send({ error, code, details: publicDetails })
    return
  }
  reply.code(200).send({ error, code, ...(code === 'INTERNAL' ? { message: 'internal error' } : {}) })
}

export function httpErrorToReply(reply: FastifyReply, { body }: WireError): void {
  if ('code' in body) sendProtocolError(reply, body.code)
  else sendProtocolError(reply, body.error, 'details' in body ? body.details : undefined)
}

export function sendEndpointError(reply: FastifyReply, error: unknown): void {
  if (error instanceof IdentityError) {
    sendProtocolError(reply, error.code)
  } else if (error instanceof WaitServiceError) {
    sendProtocolError(reply, error.code, error.details)
  } else {
    sendProtocolError(reply, 'INTERNAL')
  }
}

export function sendHttpResult<T, S extends number>(reply: FastifyReply, result: HttpResult<T, S>, check?: SendCheck | undefined): void {
  if (result.kind === 'error') {
    httpErrorToReply(reply, result)
    return
  }
  const effectiveCheck = result.sendCheck ?? check
  if (effectiveCheck !== undefined && !effectiveCheck.isCurrent()) {
    httpErrorToReply(reply, effectiveCheck.onExpired)
    return
  }
  reply.code(result.status as number).send(result.body as never)
}

export async function resolveContext(endpoints: ResourceEndpoints, request: FastifyRequest): Promise<HttpResult<RequestContext, 200>> {
  const invalidIdentity: HttpResult<RequestContext, 200> = {
    kind: 'error',
    status: 401,
    body: { ['error']: 'invalid_identity' },
  }
  const abort = new AbortController()
  const onClose = (): void => abort.abort()
  request.raw.once('close', onClose)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<HttpResult<RequestContext, 200>>((resolve) => {
      timer = setTimeout(() => resolve(invalidIdentity), 1000)
    })
    const resolved = endpoints.resolve(request, abort.signal).catch(() => invalidIdentity)
    return await Promise.race([resolved, timeout])
  } catch {
    return invalidIdentity
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    request.raw.off('close', onClose)
    if (!abort.signal.aborted) abort.abort()
  }
}
