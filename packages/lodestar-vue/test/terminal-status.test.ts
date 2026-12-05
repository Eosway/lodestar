import { describe, expect, it } from 'vitest'

import { terminalStatusOf, type LodestarAuthoritativeTerminal, type LodestarProvisionalTerminal, type LodestarTerminal } from '@eosway/lodestar-vue'

/**
 * `terminalStatusOf` 是**渲染辅助**，不是事实来源：它把权威与未权威压成同一个字符串。
 *
 * README「终态校正」一节的硬约束：仅渲染可用它，**禁止用于判断「是否已确认」**。
 * 这四条用例钉住它的行为——下一轮事件链重构会碰 terminal 判别联合，届时这条禁令必须由用例守着。
 */

function authoritativeTerminal(): LodestarAuthoritativeTerminal {
  return { authoritative: true, source: 'record', status: 'completed', recordedStatus: 'Completed' }
}

function provisionalTerminal(): LodestarProvisionalTerminal {
  return { authoritative: false, source: 'event', provisionalStatus: 'failed', reason: 'record-pending' }
}

describe('terminalStatusOf', () => {
  it('returns the confirmed status for an authoritative terminal', () => {
    expect(terminalStatusOf(authoritativeTerminal())).toBe('completed')
  })

  it('returns the provisional status for a terminal the record has not confirmed', () => {
    expect(terminalStatusOf(provisionalTerminal())).toBe('failed')
  })

  it('returns undefined when there is no terminal at all', () => {
    expect(terminalStatusOf(undefined)).toBeUndefined()
  })

  it('reports failed for an unconfirmed terminal instead of staying silent, so it must never decide "confirmed"', () => {
    const terminal: LodestarTerminal = provisionalTerminal()

    // 它不区分权威性：同一次「库还没校正」的输入，它会给出一个确定的字符串，而不是 `undefined`。
    expect(terminalStatusOf(terminal)).toBe('failed')
    expect(terminalStatusOf(terminal)).not.toBeUndefined()

    // 判断「是否已确认」只能窄化 `authoritative`（README: 「禁止用于判断是否已确认」）。
    expect(terminal.authoritative).toBe(false)
  })
})
