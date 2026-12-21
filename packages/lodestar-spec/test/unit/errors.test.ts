import { describe, expect, it } from 'vitest'

import { describeError } from '../../src/errors.js'

describe('describeError', () => {
  it('describes an Error by its message and anything else by its string form', () => {
    expect(describeError(new Error('boom'))).toBe('boom')
    expect(describeError('plain')).toBe('plain')
    expect(describeError(42)).toBe('42')
  })

  it('returns the message verbatim: no prefix and no redaction', () => {
    // 这条是 `errors.ts` 那句禁令的机器版：同一个错误会在启动日志、run.end 载荷、校验 issue
    // 三个出口出现，谁在这里加前缀或做脱敏，三个出口就长得不一样了。
    const message = 'upstream said no: Authorization: Bearer abc123, password=hunter2'
    expect(describeError(new Error(message))).toBe(message)
  })
})
