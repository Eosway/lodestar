import { describe, expect, it } from 'vitest'

import { resolveRunStatus } from '../src/agent-runner.js'

describe('resolveRunStatus', () => {
  it('没有工具调用时视为完成', () => {
    expect(resolveRunStatus(0, 0)).toBe('completed')
  })

  it('工具调用全部失败时判为失败', () => {
    expect(resolveRunStatus(1, 0)).toBe('failed')
    expect(resolveRunStatus(3, 0)).toBe('failed')
  })

  it('有任意一次成功后视为完成', () => {
    expect(resolveRunStatus(2, 1)).toBe('completed')
    expect(resolveRunStatus(3, 3)).toBe('completed')
  })
})
