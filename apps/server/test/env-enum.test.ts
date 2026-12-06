import { describe, expect, it } from 'vitest'

import { LOG_LEVEL, readEnum, requireEnum, SCOPE_POLICY, WRITE_TOOLS } from '../src/env/index.js'

/**
 * 三个枚举变量共用一个解析器之后，这里钉两件对外契约：
 * 缺省值不变，非法值文案逐字不变（运维照着报错改配置，改字等于改契约）。
 */
describe('one parser for the three enum settings', () => {
  it('an unset variable falls back to the documented default', () => {
    expect(readEnum({}, SCOPE_POLICY)).toBe('require')
    expect(readEnum({}, LOG_LEVEL)).toBe('info')
    expect(readEnum({}, WRITE_TOOLS)).toBe('off')
  })

  it('an illegal value is reported with the exact wording each variable has always used', () => {
    expect(() => requireEnum({ LODESTAR_SCOPE_POLICY: 'enforce' }, SCOPE_POLICY)).toThrow('LODESTAR_SCOPE_POLICY 只能是 require 或 off：enforce')
    expect(() => requireEnum({ LOG_LEVEL: 'nonsense' }, LOG_LEVEL)).toThrow(
      '环境变量 LOG_LEVEL 只能是 fatal / error / warn / info / debug / trace / silent：nonsense'
    )
    expect(() => requireEnum({ LODESTAR_WRITE_TOOLS: 'yes' }, WRITE_TOOLS)).toThrow('环境变量 LODESTAR_WRITE_TOOLS 只能是 off 或 on：yes')
  })
})
