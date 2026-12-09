import { describe, expect, it } from 'vitest'

import { LOG_LEVEL, readEnum, requireEnum, SCOPE_POLICY, WRITE_TOOLS } from '../src/env/index.js'
import { EnvError, HISTORY_INJECTION } from '../src/env/index.js'

/**
 * 三个枚举变量共用一个解析器之后，这里钉两件对外契约：
 * 缺省值不变，非法值文案逐字不变（运维照着报错改配置，改字等于改契约）。
 */
describe('one parser for the three enum settings', () => {
  it('an unset variable falls back to the documented default', () => {
    expect(readEnum({}, SCOPE_POLICY)).toBe('require')
    expect(readEnum({}, LOG_LEVEL)).toBe('info')
    expect(readEnum({}, WRITE_TOOLS)).toBe('off')
    // 历史注入默认必须是 `on`：面板按多轮实现，缺省不给历史等于把多轮做成「问一答一」。
    // 要回到单轮语义得显式写 `off`（真机 A/B 对照见 `.local/inbox/e2e-multiturn-rc1.md`）。
    expect(readEnum({}, HISTORY_INJECTION)).toBe('on')
  })

  it('an illegal value is reported with the exact wording each variable has always used', () => {
    expect(() => requireEnum({ LODESTAR_SCOPE_POLICY: 'enforce' }, SCOPE_POLICY, 'enforce')).toThrow('LODESTAR_SCOPE_POLICY 只能是 require 或 off：enforce')
    expect(() => requireEnum({ LOG_LEVEL: 'nonsense' }, LOG_LEVEL, 'nonsense')).toThrow(
      '环境变量 LOG_LEVEL 只能是 fatal / error / warn / info / debug / trace / silent：nonsense'
    )
    expect(() => requireEnum({ LODESTAR_WRITE_TOOLS: 'yes' }, WRITE_TOOLS, 'yes')).toThrow('环境变量 LODESTAR_WRITE_TOOLS 只能是 off 或 on：yes')
    expect(() => requireEnum({ LODESTAR_HISTORY_INJECTION: 'true' }, HISTORY_INJECTION, 'true')).toThrow(
      '环境变量 LODESTAR_HISTORY_INJECTION 只能是 off 或 on：true'
    )
  })

  it('the history switch and the write-tool switch are independent', () => {
    // 两者取值同形，但一个开不代表另一个开：混用会让「注入」变成写工具的副作用。
    expect(readEnum({ LODESTAR_HISTORY_INJECTION: 'on' }, WRITE_TOOLS)).toBe('off')
    expect(readEnum({ LODESTAR_WRITE_TOOLS: 'on' }, HISTORY_INJECTION)).toBe('on')
  })

  it('carries the value the operator actually typed into the structured fields', () => {
    // `fields` 由 `requireEnum` 自己拼：调用点忘了传原值时，这里拿到的是 `undefined`。
    // 键名跟着变量走（数据范围策略一直是 `policy`），但原值不许缺。
    try {
      requireEnum({ LODESTAR_SCOPE_POLICY: 'enforce' }, SCOPE_POLICY, 'enforce')
      expect.unreachable('非法取值必须抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(EnvError)
      expect((error as EnvError).fields).toMatchObject({ variable: 'LODESTAR_SCOPE_POLICY', policy: 'enforce' })
    }

    try {
      requireEnum({ LOG_LEVEL: 'nonsense' }, LOG_LEVEL, 'nonsense')
      expect.unreachable('非法取值必须抛错')
    } catch (error) {
      expect((error as EnvError).fields).toMatchObject({ variable: 'LOG_LEVEL', value: 'nonsense' })
    }
  })
})
