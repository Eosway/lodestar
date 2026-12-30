import { describe, expect, it, vi } from 'vitest'

import { createWaitInputSecrets } from '../../src/assembly/wait-input-secrets.js'
import { createModelPreview } from '../../src/http/model-preview.js'

const identity = { runId: 'run-1', attemptId: 'attempt-1', messageId: 'entry-1' }
const key = { scope: { subjectId: 'subject', domainId: 'domain' }, runId: identity.runId }
const publish = (vault: ReturnType<typeof createWaitInputSecrets>, value: string, operationId = 'op') =>
  vault
    .stage({
      ...key,
      operationId,
      inputRevision: 2,
      paths: ['code'],
      waitId: 'input',
      actorId: 'actor',
      commandId: 'command',
      deadline: 100,
      values: { code: value },
      ordinary: '{}',
    })
    ?.publish()

function output(vault = createWaitInputSecrets(() => 1)) {
  const offer = vi.fn()
  const preview = createModelPreview(identity, vault.preview(key), offer)
  return { ...preview, offer, visible: () => offer.mock.calls.map(([frame]) => frame.text).join('') as string }
}

describe('governed preview text boundary', () => {
  it('withholds a split secret through a sentence separator and emits the canonical masked prefix once', () => {
    const vault = createWaitInputSecrets(() => 1)
    const first = 'WireStitch! '
    const last = 'ZetaSuffix'
    expect(publish(vault, first + last)).toBe(true)
    const preview = output(vault)
    preview.push('Safe sentence. ' + first)
    expect(preview.visible() === 'Safe sentence. ').toBe(true)
    preview.push(last + '. The public step succeeded. ')
    expect(preview.visible() === 'Safe sentence. [REDACTED]. The public step succeeded. ').toBe(true)
    expect(preview.offer.mock.calls.some(([frame]) => frame.text.includes(first) || frame.text.includes(last))).toBe(false)
  })

  it('holds both potential continuations and full values crossing an earlier cut, including newlines', () => {
    const vault = createWaitInputSecrets(() => 1)
    const head = 'Internal!\n'
    const end = 'EndMark'
    expect(publish(vault, head + end)).toBe(true)
    const preview = output(vault)
    preview.push(head)
    expect(preview.offer).not.toHaveBeenCalled()
    preview.push(end + '. Public. ')
    expect(preview.visible() === '[REDACTED]. Public. ').toBe(true)
  })

  it.each(['REDACTED', 'RED', ']', '[REDACTED]', '*', '***'])('stops when the canonical projection collides with a committed literal', (value) => {
    const vault = createWaitInputSecrets(() => 1)
    expect(publish(vault, value)).toBe(true)
    const preview = output(vault)
    preview.push('Safe sentence. ')
    if (value.startsWith('*')) preview.push('Contact 13812345678. ')
    else preview.push(value + '. Public sentence. ')
    preview.push('Later sentence. ')
    expect(preview.visible() === 'Safe sentence. ').toBe(true)
    expect(preview.isOpen()).toBe(false)
  })

  it.each([
    ['Authorization: Bear', 'er ABCDEF-123. '],
    ['Basic abc.', 'DEF890. '],
    ['password=abc.def ', 'additional. '],
    ['密码：abc.def ', 'additional. '],
    ['"otp":"abc.def! ', '123". '],
    ['Bearer lowercase.', 'extraDigits9. '],
  ])('holds assignment, quote and credential context beyond punctuation', (first, last) => {
    const preview = output()
    preview.push('Safe sentence. ' + first)
    preview.push(last)
    expect(preview.visible()).toBe('Safe sentence. ')
  })

  it('matches numeric masking with observed right context and preserves split Unicode scalars', () => {
    const preview = output()
    preview.push('Call 1381234')
    expect(preview.offer).not.toHaveBeenCalled()
    preview.push('5678. Verify 123456789012345678. ')
    preview.push('\ud83d')
    preview.push('\ude80. ')
    expect(preview.visible()).toBe('Call 138****5678. Verify 123456********78. 🚀. ')
  })

  it('closes after a change or shutdown without blanking other scoped runs', () => {
    const vault = createWaitInputSecrets(() => 1)
    const preview = output(vault)
    const other = output()
    preview.push('Already published. ')
    expect(publish(vault, 'AnotherValue')).toBe(true)
    preview.push('Later sentence. ')
    expect(preview.visible()).toBe('Already published. ')
    expect(preview.isOpen()).toBe(false)
    const after = output(vault)
    vault.close()
    after.push('Another sentence. ')
    expect(after.offer).not.toHaveBeenCalled()
    other.push('Other run. ')
    expect(other.visible()).toBe('Other run. ')
  })

  it('permanently stops after exceeding the raw byte budget', () => {
    const preview = output()
    preview.push('Safe sentence. ')
    preview.push('界'.repeat(4096))
    preview.push('Later sentence. ')
    expect(preview.visible()).toBe('Safe sentence. ')
    expect(preview.isOpen()).toBe(false)
  })
})
