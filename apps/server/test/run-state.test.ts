import { describe, expect, it } from 'vitest'

import { RunTransitionError, assertRunTransition } from '../src/run-state.js'

describe('run state machine', () => {
  it('允许单步主路径', () => {
    expect(() => assertRunTransition('Created', 'Planning')).not.toThrow()
    expect(() => assertRunTransition('Planning', 'Running')).not.toThrow()
    expect(() => assertRunTransition('Running', 'Verifying')).not.toThrow()
    expect(() => assertRunTransition('Verifying', 'Completed')).not.toThrow()
    expect(() => assertRunTransition('Verifying', 'Failed')).not.toThrow()
    expect(() => assertRunTransition('Running', 'Failed')).not.toThrow()
  })

  it('拒绝跳过规划阶段', () => {
    expect(() => assertRunTransition('Created', 'Completed')).toThrow(RunTransitionError)
  })

  it('终态不可回退', () => {
    expect(() => assertRunTransition('Completed', 'Running')).toThrow(RunTransitionError)
    expect(() => assertRunTransition('Failed', 'Running')).toThrow(RunTransitionError)
  })
})
