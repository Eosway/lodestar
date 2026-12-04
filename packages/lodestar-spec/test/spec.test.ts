import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import * as spec from '../src/index.js'

describe('枚举契约', () => {
  it('数量与设计基线一致', () => {
    expect(spec.TASK_STATUSES).toHaveLength(18)
    expect(spec.TOOL_KINDS).toHaveLength(6)
    expect(spec.POLICY_CLASSES).toHaveLength(5)
    expect(spec.GRANULARITIES).toHaveLength(3)
    expect(spec.RISK_LEVELS).toHaveLength(5)
    expect(spec.EXECUTION_PLANES).toHaveLength(3)
    expect(spec.ERROR_CODES).toHaveLength(19)
    expect(spec.SSE_EVENT_TYPES).toHaveLength(12)
  })
})

describe('状态—形态矩阵', () => {
  it('覆盖 18 × 6，分布为 allow 39 / deny 66 / conditional 3', () => {
    const rows = Object.keys(spec.STATE_TOOL_MATRIX)
    expect(rows).toHaveLength(18)

    const cells = spec.TASK_STATUSES.flatMap((status) => Object.values(spec.STATE_TOOL_MATRIX[status]))
    expect(cells).toHaveLength(108)

    const tally = cells.reduce<Record<string, number>>((acc, value) => {
      acc[value] = (acc[value] ?? 0) + 1
      return acc
    }, {})
    expect(tally).toEqual({ allow: 39, deny: 66, conditional: 3 })
  })

  it('每个状态都有策略类', () => {
    for (const status of spec.TASK_STATUSES) {
      expect(spec.POLICY_CLASS_OF[status]).toBeTruthy()
    }
  })

  it('与受控 108 格真值表一致', () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'state-tool-matrix.json'), 'utf8')) as unknown
    expect(spec.STATE_TOOL_MATRIX).toEqual(fixture)
  })

  it('终态不允许任何工具', () => {
    expect(spec.TERMINAL_STATUSES).toHaveLength(4)
    for (const status of spec.TERMINAL_STATUSES) {
      for (const kind of spec.TOOL_KINDS) {
        expect(spec.STATE_TOOL_MATRIX[status][kind]).toBe('deny')
      }
    }
  })

  it('关键状态判定', () => {
    expect(spec.policyFor('Running', 'business.command')).toBe('allow')
    expect(spec.policyFor('Queued', 'business.query')).toBe('deny')
    expect(spec.policyFor('Verifying', 'business.command')).toBe('deny')
    expect(spec.policyFor('PartiallyCompleted', 'business.command')).toBe('deny')
    expect(spec.policyFor('Compensating', 'business.query')).toBe('allow')
    expect(spec.policyFor('Compensating', 'business.command')).toBe('conditional')
  })
})

describe('状态迁移', () => {
  it('允许的迁移', () => {
    expect(spec.canTransition('Running', 'Verifying')).toBe(true)
    expect(spec.canTransition('AwaitingApproval', 'Queued')).toBe(true)
    expect(spec.canTransition('PartiallyCompleted', 'Running')).toBe(true)
  })

  it('禁止的迁移', () => {
    expect(spec.canTransition('Completed', 'Running')).toBe(false)
    expect(spec.canTransition('Queued', 'Planning')).toBe(false)
    expect(spec.canTransition('AwaitingConfirmation', 'Completed')).toBe(false)
  })

  it('确认闸门的两条边：Running 进得去、AwaitingConfirmation 出得来', () => {
    // decision 36：确认发生在会话内，run 从 Running 进入等待，用户答复后回到同一个 run。
    expect(spec.canTransition('Running', 'AwaitingConfirmation')).toBe(true)
    expect(spec.canTransition('AwaitingConfirmation', 'Running')).toBe(true)
  })

  it('确认闸门不改变「确认不可能一步到终态」', () => {
    // 只增两条边：确认本身不是终态迁移，Completed/Failed 仍不得从 AwaitingConfirmation 直达。
    expect(spec.canTransition('AwaitingConfirmation', 'Completed')).toBe(false)
    expect(spec.canTransition('AwaitingConfirmation', 'Failed')).toBe(false)
    expect(spec.canTransition('Verifying', 'AwaitingConfirmation')).toBe(false)
  })

  it('终态没有任何出边', () => {
    for (const status of spec.TERMINAL_STATUSES) {
      expect(spec.TASK_TRANSITIONS[status]).toEqual([])
    }
  })
})

describe('形态派生', () => {
  it('写类形态', () => {
    expect(spec.isWriteKind('business.command')).toBe(true)
    expect(spec.isWriteKind('device.command')).toBe(true)
    expect(spec.isWriteKind('external.notify')).toBe(true)
    expect(spec.isWriteKind('business.query')).toBe(false)
    expect(spec.isWriteKind('ui.navigate')).toBe(false)
  })

  it('语义通道', () => {
    expect(spec.channelOf('business.query')).toBe('query')
    expect(spec.channelOf('knowledge.retrieve')).toBe('knowledge')
    expect(spec.channelOf('device.command')).toBe('action')
    expect(spec.channelOf('ui.navigate')).toBe('action')
  })

  it('执行平面', () => {
    expect(spec.DEFAULT_EXECUTION_PLANE['ui.navigate']).toBe('frontend')
    expect(spec.DEFAULT_EXECUTION_PLANE['device.command']).toBe('device_gateway')
    expect(spec.DEFAULT_EXECUTION_PLANE['business.query']).toBe('backend')
  })
})

describe('错误码', () => {
  it('可重试判定', () => {
    expect(spec.isRetryable('TIMEOUT')).toBe(true)
    expect(spec.isRetryable('RATE_LIMITED')).toBe(true)
    expect(spec.isRetryable('PERMISSION_DENIED')).toBe(false)
    expect(spec.isRetryable('UPSTREAM_UNAUTHORIZED')).toBe(false)
    expect(spec.isRetryable('INVALID_ARGUMENT')).toBe(false)
  })

  it('HTTP 映射', () => {
    expect(spec.ERROR_HTTP_STATUS.PERMISSION_DENIED).toBe(403)
    expect(spec.ERROR_HTTP_STATUS.UPSTREAM_UNAUTHORIZED).toBe(502)
    expect(spec.ERROR_HTTP_STATUS.CONFLICT).toBe(409)
    expect(spec.ERROR_HTTP_STATUS.OUTPUT_INVALID).toBe(502)
  })

  it('OUTPUT_INVALID 不可重试：输出不合契约不是重试能解决的', () => {
    expect(spec.isRetryable('OUTPUT_INVALID')).toBe(false)
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('OUTPUT_INVALID')
  })

  it('确认被拒/被取消映射 409，且都不可重试', () => {
    // decision 36：重试同一个被拒绝的确认没有意义，模型该带着意见重新规划。
    expect(spec.ERROR_HTTP_STATUS.CONFIRMATION_REJECTED).toBe(409)
    expect(spec.ERROR_HTTP_STATUS.CONFIRMATION_CANCELLED).toBe(409)
    expect(spec.isRetryable('CONFIRMATION_REJECTED')).toBe(false)
    expect(spec.isRetryable('CONFIRMATION_CANCELLED')).toBe(false)
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('CONFIRMATION_REJECTED')
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('CONFIRMATION_CANCELLED')
  })

  it('错误体从码表推导 retryable', () => {
    expect(spec.errorBody('TIMEOUT', 'timeout')).toEqual({ code: 'TIMEOUT', message: 'timeout', retryable: true })
    expect(spec.errorBody('INVALID_ARGUMENT', 'bad', { field: 'input' })).toEqual({
      code: 'INVALID_ARGUMENT',
      message: 'bad',
      retryable: false,
      details: { field: 'input' },
    })
  })
})
