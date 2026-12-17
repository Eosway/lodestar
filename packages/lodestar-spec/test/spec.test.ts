import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import * as spec from '../src/index.js'

describe('enum contract', () => {
  it('counts match the design baseline', () => {
    expect(spec.TASK_STATUSES).toHaveLength(18)
    expect(spec.TOOL_KINDS).toHaveLength(6)
    expect(spec.POLICY_CLASSES).toHaveLength(5)
    expect(spec.GRANULARITIES).toHaveLength(3)
    expect(spec.RISK_LEVELS).toHaveLength(5)
    expect(spec.EXECUTION_PLANES).toHaveLength(3)
    // 24 = 20 个原码 + items/审批/上下文四个（`06` §2：ITEM_NOT_FOUND、APPROVAL_NOT_FOUND、
    // APPROVAL_ALREADY_DECIDED、CONTEXT_OVERFLOW）+ `RUN_CANCELLED` 与 `USER_REJECTED`（两个条目层
    // 结局码）− 两个 `CONFIRMATION_*` 旧词（0.3.0 起零发射点，已退役）。
    // 这个数故意写成字面量：它逼人每次加码抬头看一眼这份清单，而不是拿导出常量自己跟自己比。
    // 26 = 上一条清单（24）+ TOOL_NOT_FOUND 与 INVALID_ARGUMENTS（表单提交端点的两个 wire 码，S6）。
    // 27 = 26 + CONFIRMATION_SUPERSEDED（条目层结局码：待批调用被新的表单提交取代，s9a）。
    // 28 = 27 + OPERATION_OUTCOME_UNKNOWN（0.4.0 W1a：结果不明写操作的任务级结局码，非 wire 码，不可自动重试）。
    expect(spec.ERROR_CODES).toHaveLength(28)
    // 13 = 12 + `item.appended`（同上，字面量）。
    expect(spec.SSE_EVENT_TYPES).toHaveLength(13)
  })
})

describe('run start payload', () => {
  it('conversationId is optional: a run without a conversation carries no such key', () => {
    // 一轮一跑（没有会话）时这个键必须**缺席**，不是 `null`、不是 `''`、更不是 `runId`。
    // 类型标在变量上，是为了让「字段改回必填」在编译期咬在这行字面量上——不用 `toEqual`
    // 的宽松匹配：它连多余的键一起放过。
    const payload: spec.RunStartPayload = { actor: { id: 'u1', name: 'alice' } }

    expect(Object.hasOwn(payload, 'conversationId')).toBe(false)
    expect(JSON.stringify(payload)).not.toContain('conversationId')
  })

  it('history is optional: a bare run.start still satisfies the payload', () => {
    const bare: spec.RunStartPayload = { conversationId: 'c-1' }
    // 没注入历史时连键都不能有（不是 `0`、不是 `{}`）：把 `history` 改必填，这一行就编译失败。
    expect(bare.history).toBeUndefined()
  })

  it('history carries turns and dropped when a conversation was injected', () => {
    const injected: spec.RunStartPayload = { conversationId: 'c-1', history: { turns: 3, dropped: 1 } }
    expect(injected.history).toEqual({ turns: 3, dropped: 1 })
  })

  it('history.turns and history.dropped are numbers, not strings', () => {
    // @ts-expect-error `turns` 是数字（服务端写 `history.turns.length`）
    const wrongTurns: spec.RunStartPayload = { conversationId: 'c-1', history: { turns: '3', dropped: 0 } }
    // @ts-expect-error `dropped` 是数字（服务端写 `history.dropped`）；把它改成 string 这里就红
    const wrongDropped: spec.RunStartPayload = { conversationId: 'c-1', history: { turns: 1, dropped: '1' } }

    expect(wrongTurns.history).toBeDefined()
    expect(wrongDropped.history).toBeDefined()
  })
})

describe('item appended payload', () => {
  it('a message says who said it', () => {
    const payload: spec.ItemAppendedPayload = { conversationId: 'c-1', id: 'msg_1', seq: 7, type: 'message', role: 'assistant' }
    expect(payload.role).toBe('assistant')
  })

  it('a non-message item carries no role key at all', () => {
    const payload: spec.ItemAppendedPayload = { conversationId: 'c-1', id: 'fc_1', seq: 8, type: 'function_call' }
    // 不是 `role: null`，是根本没有这个键：服务端只在 message 条目上写它。
    expect(Object.hasOwn(payload, 'role')).toBe(false)
    expect(JSON.stringify(payload)).not.toContain('role')
  })

  it('role is one of exactly two words', () => {
    // @ts-expect-error `system` 不是 role：会话里只有 user/assistant 两种说话人
    const wrong: spec.ItemAppendedPayload = { conversationId: 'c-1', id: 'msg_2', seq: 9, type: 'message', role: 'system' }
    expect(wrong.role).toBe('system')
  })
})

describe('tool.end missing arguments', () => {
  it('carries the field names the call left out, and only on that kind of failure', () => {
    const missing: spec.ToolEndPayload = { toolName: 'device.add', ok: false, missing: ['type', 'description'] }
    const typeError: spec.ToolEndPayload = { toolName: 'device.add', ok: false, code: 'INVALID_ARGUMENT' }

    expect(missing.missing).toStrictEqual(['type', 'description'])
    // 类型错那条根本没有这个键：缺键与空数组是两件事。
    expect(Object.hasOwn(typeError, 'missing')).toBe(false)
  })

  it('a field name is a string, not a boolean or a count', () => {
    // @ts-expect-error `missing` 是字段名的清单，不是「缺了几个」也不是「有没有缺」
    const wrong: spec.ToolEndPayload = { toolName: 'device.add', ok: false, missing: true }
    expect(wrong.ok).toBe(false)
  })

  it('run.end says "this round needs input" with a boolean, not a status word', () => {
    const needsInput: spec.RunEndPayload = { status: 'failed', needsInput: true }
    expect(needsInput.needsInput).toBe(true)
    // @ts-expect-error 终态没有 `needs_input` 这种码值：语义由布尔位表达，状态词表保持四个
    const wrong: spec.RunEndPayload = { status: 'needs_input' }
    expect(wrong.status).toBe('needs_input')
  })
})

describe('state to tool-kind matrix', () => {
  it('covers 18 × 6 cells, split into allow 39 / deny 66 / conditional 3', () => {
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

  it('every status has a policy class', () => {
    for (const status of spec.TASK_STATUSES) {
      expect(spec.POLICY_CLASS_OF[status]).toBeTruthy()
    }
  })

  it('matches the checked-in 108-cell truth table', () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'state-tool-matrix.json'), 'utf8')) as unknown
    expect(spec.STATE_TOOL_MATRIX).toEqual(fixture)
  })

  it('terminal states allow no tool', () => {
    expect(spec.TERMINAL_STATUSES).toHaveLength(4)
    for (const status of spec.TERMINAL_STATUSES) {
      for (const kind of spec.TOOL_KINDS) {
        expect(spec.STATE_TOOL_MATRIX[status][kind]).toBe('deny')
      }
    }
  })

  it('key state decisions', () => {
    expect(spec.policyFor('Running', 'business.command')).toBe('allow')
    expect(spec.policyFor('Queued', 'business.query')).toBe('deny')
    expect(spec.policyFor('Verifying', 'business.command')).toBe('deny')
    expect(spec.policyFor('PartiallyCompleted', 'business.command')).toBe('deny')
    expect(spec.policyFor('Compensating', 'business.query')).toBe('allow')
    expect(spec.policyFor('Compensating', 'business.command')).toBe('conditional')
  })
})

describe('state transitions', () => {
  it('allowed transitions', () => {
    expect(spec.canTransition('Running', 'Verifying')).toBe(true)
    expect(spec.canTransition('AwaitingApproval', 'Queued')).toBe(true)
    expect(spec.canTransition('PartiallyCompleted', 'Running')).toBe(true)
  })

  it('forbidden transitions', () => {
    expect(spec.canTransition('Completed', 'Running')).toBe(false)
    expect(spec.canTransition('Queued', 'Planning')).toBe(false)
    expect(spec.canTransition('AwaitingConfirmation', 'Completed')).toBe(false)
  })

  it('the confirmation gate adds two edges: into AwaitingConfirmation and back out', () => {
    // decision 36：确认发生在会话内，run 从 Running 进入等待，用户答复后回到同一个 run。
    expect(spec.canTransition('Running', 'AwaitingConfirmation')).toBe(true)
    expect(spec.canTransition('AwaitingConfirmation', 'Running')).toBe(true)
  })

  it('the confirmation gate still forbids reaching a terminal state in one step', () => {
    // 只增两条边：确认本身不是终态迁移，Completed/Failed 仍不得从 AwaitingConfirmation 直达。
    expect(spec.canTransition('AwaitingConfirmation', 'Completed')).toBe(false)
    expect(spec.canTransition('AwaitingConfirmation', 'Failed')).toBe(false)
    expect(spec.canTransition('Verifying', 'AwaitingConfirmation')).toBe(false)
  })

  it('terminal states have no outgoing edges', () => {
    for (const status of spec.TERMINAL_STATUSES) {
      expect(spec.TASK_TRANSITIONS[status]).toEqual([])
    }
  })
})

describe('kind derivations', () => {
  it('write kinds', () => {
    expect(spec.isWriteKind('business.command')).toBe(true)
    expect(spec.isWriteKind('device.command')).toBe(true)
    expect(spec.isWriteKind('external.notify')).toBe(true)
    expect(spec.isWriteKind('business.query')).toBe(false)
    expect(spec.isWriteKind('ui.navigate')).toBe(false)
  })

  it('semantic channel', () => {
    expect(spec.channelOf('business.query')).toBe('query')
    expect(spec.channelOf('knowledge.retrieve')).toBe('knowledge')
    expect(spec.channelOf('device.command')).toBe('action')
    expect(spec.channelOf('ui.navigate')).toBe('action')
  })

  it('execution plane', () => {
    expect(spec.DEFAULT_EXECUTION_PLANE['ui.navigate']).toBe('frontend')
    expect(spec.DEFAULT_EXECUTION_PLANE['device.command']).toBe('device_gateway')
    expect(spec.DEFAULT_EXECUTION_PLANE['business.query']).toBe('backend')
  })
})

describe('error codes', () => {
  it('retryability', () => {
    expect(spec.isRetryable('TIMEOUT')).toBe(true)
    expect(spec.isRetryable('RATE_LIMITED')).toBe(true)
    expect(spec.isRetryable('PERMISSION_DENIED')).toBe(false)
    expect(spec.isRetryable('UPSTREAM_UNAUTHORIZED')).toBe(false)
    expect(spec.isRetryable('INVALID_ARGUMENT')).toBe(false)
  })

  it('HTTP status mapping', () => {
    expect(spec.ERROR_HTTP_STATUS.PERMISSION_DENIED).toBe(403)
    expect(spec.ERROR_HTTP_STATUS.UPSTREAM_UNAUTHORIZED).toBe(502)
    expect(spec.ERROR_HTTP_STATUS.CONFLICT).toBe(409)
    expect(spec.ERROR_HTTP_STATUS.OUTPUT_INVALID).toBe(502)
  })

  it('UPSTREAM_NOT_JSON maps to 502 and is not retryable by default', () => {
    // 配置错误（基地址少一段、网关把请求吞成登录页）重试没有价值：同样的地址会再撞一次。
    expect(spec.ERROR_HTTP_STATUS.UPSTREAM_NOT_JSON).toBe(502)
    expect(spec.isRetryable('UPSTREAM_NOT_JSON')).toBe(false)
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('UPSTREAM_NOT_JSON')
  })

  it('OUTPUT_INVALID is not retryable: a contract violation is not fixed by retrying', () => {
    expect(spec.isRetryable('OUTPUT_INVALID')).toBe(false)
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('OUTPUT_INVALID')
  })

  it('USER_REJECTED is an item-level verdict: 500, never retryable', () => {
    // 与 `RUN_CANCELLED` 同一档：它描述「这一步以人的否决收场」，不是某次请求被拒。
    // 重试同一个被驳回的调用没有意义——人已经说了不。
    expect(spec.ERROR_HTTP_STATUS.USER_REJECTED).toBe(500)
    expect(spec.isRetryable('USER_REJECTED')).toBe(false)
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('USER_REJECTED')
  })

  it('CONFIRMATION_SUPERSEDED is an item-level verdict: 409, never retryable', () => {
    // 它不是「工具执行失败」：待批调用被用户重新提交的新表单取代、永远不会执行；面板靠条目 payload 顶层的
    // `code` 把它渲染成「已被新的提交取代」。重试一个已被取代的调用没有意义。
    expect(spec.ERROR_CODES).toContain('CONFIRMATION_SUPERSEDED')
    expect(spec.ERROR_HTTP_STATUS.CONFIRMATION_SUPERSEDED).toBe(409)
    expect(spec.isRetryable('CONFIRMATION_SUPERSEDED')).toBe(false)
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('CONFIRMATION_SUPERSEDED')
  })

  it('OPERATION_OUTCOME_UNKNOWN is a task-level verdict: 500, never retryable', () => {
    // 任务级结局码（RunFailure/OperationOutcome/审计），不是 wire 码：只落 500 档，不进默认重试集。
    expect(spec.ERROR_CODES).toContain('OPERATION_OUTCOME_UNKNOWN')
    expect(spec.ERROR_HTTP_STATUS.OPERATION_OUTCOME_UNKNOWN).toBe(500)
    expect(spec.isRetryable('OPERATION_OUTCOME_UNKNOWN')).toBe(false)
    expect(spec.RETRYABLE_ERROR_CODES).not.toContain('OPERATION_OUTCOME_UNKNOWN')
  })

  it('the error body derives retryable from the code table', () => {
    expect(spec.errorBody('TIMEOUT', 'timeout')).toEqual({ code: 'TIMEOUT', message: 'timeout', retryable: true })
    expect(spec.errorBody('INVALID_ARGUMENT', 'bad', { field: 'input' })).toEqual({
      code: 'INVALID_ARGUMENT',
      message: 'bad',
      retryable: false,
      details: { field: 'input' },
    })
  })
})

describe('UiNavigatePayload', () => {
  it('carries a query string, not route params: the field name is the only thing that keeps the panel honest', () => {
    const payload: spec.UiNavigatePayload = { toolCallId: 'call-1', route: 'alarm-detail', query: { id: 'A1' } }
    // Vue Router 的 `params` 专指路径段参数；我们只下发 query。改名回去会让这条编译失败。
    // @ts-expect-error `params` 不是这个载荷的字段
    const wrong: spec.UiNavigatePayload = { toolCallId: 'call-1', route: 'alarm-detail', params: { id: 'A1' } }

    expect(payload.query).toEqual({ id: 'A1' })
    expect(wrong).toBeDefined()
  })
})
