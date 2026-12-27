import type { InvalidWaitInputDetails } from '@eosway/lodestar-spec'

export type WaitWireErrorCode =
  | 'run_not_found'
  | 'wait_not_found'
  | 'wait_already_decided'
  | 'wait_already_submitted'
  | 'wait_expired'
  | 'wait_cancelled'
  | 'wait_kind_mismatch'
  | 'wait_input_version_conflict'
  | 'invalid_wait_input'
  | 'invalid_decision'
  | 'invalid_idempotency_key'
  | 'idempotency_key_conflict'
  | 'run_finished'
  | 'run_terminal'
  | 'conversation_not_found'
  | 'invalid_after_seq'
  | 'invalid_limit'
  | 'invalid_input'
  | 'invalid_routes'
  | 'routes_too_large'
  | 'invalid_title'
  | 'invalid_body'
  | 'invalid_archived'
  | 'invalid_include_archived'
  | 'conversation_busy'
  | 'conversation_archived'
  | 'run_not_resumable'
  | 'stale_authorization_revision'
  | 'reauthorization_not_required'
  | 'authorization_context_lost'
  | 'authorization_revoked'
  | 'authorization_unavailable'
  | 'event_cursor_out_of_range'

export class WaitServiceError extends Error {
  readonly code: WaitWireErrorCode
  readonly status: number
  readonly details: Readonly<Record<string, string | number | boolean>> | InvalidWaitInputDetails | undefined

  constructor(code: WaitWireErrorCode, status: number, details?: Readonly<Record<string, string | number | boolean>> | InvalidWaitInputDetails) {
    super(code)
    this.name = 'WaitServiceError'
    this.code = code
    this.status = status
    this.details = details
  }
}
