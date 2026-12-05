import { describe, expect, it } from 'vitest'

import { RunTransitionError, assertRunTransition } from '../src/run/transitions.js'

describe('run state machine', () => {
  it('allows the single-step main path', () => {
    expect(() => assertRunTransition('Created', 'Planning')).not.toThrow()
    expect(() => assertRunTransition('Planning', 'Running')).not.toThrow()
    expect(() => assertRunTransition('Running', 'Verifying')).not.toThrow()
    expect(() => assertRunTransition('Verifying', 'Completed')).not.toThrow()
    expect(() => assertRunTransition('Verifying', 'Failed')).not.toThrow()
    expect(() => assertRunTransition('Running', 'Failed')).not.toThrow()
  })

  it('rejects skipping the planning stage', () => {
    expect(() => assertRunTransition('Created', 'Completed')).toThrow(RunTransitionError)
  })

  it('a terminal state cannot roll back', () => {
    expect(() => assertRunTransition('Completed', 'Running')).toThrow(RunTransitionError)
    expect(() => assertRunTransition('Failed', 'Running')).toThrow(RunTransitionError)
  })
})
