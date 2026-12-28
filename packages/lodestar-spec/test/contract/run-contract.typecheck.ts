/** Negative type probes for the public spec surface: only tsc checks these imports. */

// @ts-expect-error persisted SessionEntry belongs to runtime, spec exposes SessionEntryView
export type _NoPersistedSessionEntry = import('../../src/index.js').SessionEntry

// @ts-expect-error RunState is not part of the public spec vocabulary
export type _NoRunState = import('../../src/index.js').RunState

// @ts-expect-error proof binding belongs to runtime governance internals
export type _NoOperationProofBinding = import('../../src/index.js').OperationProofBinding

// @ts-expect-error pi types must not leak into the spec public surface
export type _NoAgentEvent = import('../../src/index.js').AgentEvent

import type { ReauthorizeRequest, ReauthorizeResponse, ResumeCredentialsRequest, ResumeCredentialsResponse } from '../../src/index.js'

// P02-50 B1: legacy reauthorize DTO remains exact while the resume command has its own narrow DTO.
export const _reauthorizeRequest: ReauthorizeRequest = { blockId: `blk_${'a'.repeat(32)}`, requestRevision: 1 }
export const _reauthorizeResponse: ReauthorizeResponse = {
  runId: 'run_1',
  blockId: `blk_${'a'.repeat(32)}`,
  requestRevision: 1,
  acceptedRevision: 2,
  deadline: '2026-12-28T00:00:00.000Z',
}
export const _resumeRequest: ResumeCredentialsRequest = { kind: 'resume-credentials' }
export const _resumeResponse: ResumeCredentialsResponse = { runId: 'run_1', accepted: true }

// @ts-expect-error resume-credentials body must not carry block/request revisions
export const _noMixedResumeRequest: ResumeCredentialsRequest = { kind: 'resume-credentials', blockId: `blk_${'a'.repeat(32)}` }

// @ts-expect-error resume response has no deadline/credential fields
export const _noLeakedResumeResponse: ResumeCredentialsResponse = { runId: 'run_1', accepted: true, deadline: 'x' }
