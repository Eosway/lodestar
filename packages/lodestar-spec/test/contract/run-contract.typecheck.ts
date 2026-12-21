/** Negative type probes for the public spec surface: only tsc checks these imports. */

// @ts-expect-error persisted SessionEntry belongs to runtime, spec exposes SessionEntryView
export type _NoPersistedSessionEntry = import('../../src/index.js').SessionEntry

// @ts-expect-error RunState is not part of the public spec vocabulary
export type _NoRunState = import('../../src/index.js').RunState

// @ts-expect-error proof binding belongs to runtime governance internals
export type _NoOperationProofBinding = import('../../src/index.js').OperationProofBinding

// @ts-expect-error pi types must not leak into the spec public surface
export type _NoAgentEvent = import('../../src/index.js').AgentEvent
