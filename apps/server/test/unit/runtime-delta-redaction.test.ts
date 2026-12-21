import { describe, expect, it } from 'vitest'
import type { RedactionMaskOptions } from '@eosway/lodestar-runtime'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import {
  DeltaBus,
  MAX_SSE_DELTA_FRAME_BYTES,
  createRedactingDeltaObserver,
  measureMessageDeltaEventBytes,
  serializeMessageDeltaEvent,
} from '../../src/run/delta-bus.js'
import { redactText } from '../../src/store/runtime/helpers.js'

const ACTOR = 'actor_h02'
const RUN = 'run_h02'
const MESSAGE = 'entry_assistant_h02'
const LONG_PIN = 'A1B2C3D4E5F6G7H8I9J0KLMNOPQRSTUVWXYZ'

interface Harness {
  readonly frames: Array<Extract<TransientDeltaFrame, { type: 'message.delta' }>>
  readonly bus: DeltaBus
  readonly feed: (text: string) => void
  readonly flush: () => void
  readonly emitted: () => string
}

function harness(redaction?: RedactionMaskOptions | (() => RedactionMaskOptions)): Harness {
  const bus = new DeltaBus()
  const frames: Array<Extract<TransientDeltaFrame, { type: 'message.delta' }>> = []
  bus.subscribe(ACTOR, RUN, (frame) => {
    if (frame.type === 'message.delta') frames.push(frame)
  })
  const observer = createRedactingDeltaObserver(bus, ACTOR, RUN, redaction)
  return {
    frames,
    bus,
    feed(text) {
      observer.observer.onDelta({ v: 2, type: 'message.delta', runId: RUN, messageId: MESSAGE, text })
    },
    flush() {
      observer.flush()
    },
    emitted() {
      return frames.map((frame) => frame.text).join('')
    },
  }
}

function expectNoSecretPrefix(emitted: string, secret: string, arrived: number): void {
  // 前缀必须由大写字母/数字组成，前缀普通文本为小写，避免把无关字符误当成本 secret 的前缀。
  for (let size = 1; size <= arrived; size += 1) {
    expect(emitted).not.toContain(secret.slice(0, size))
  }
}

describe('runtime delta secret holdback (H-02)', () => {
  it('buffers a long bare secret fed one character at a time and flushes the exact redacted text', () => {
    const redaction: RedactionMaskOptions = { secretValues: [LONG_PIN] }
    const h = harness(redaction)
    const prefix = 'naked echo: '
    for (const ch of prefix) h.feed(ch)
    let arrived = ''
    for (const ch of LONG_PIN) {
      arrived += ch
      h.feed(ch)
      expectNoSecretPrefix(h.emitted(), LONG_PIN, arrived.length - 1)
      expect(h.emitted()).not.toContain(LONG_PIN)
    }
    // 存在 secretValues 时整条消息缓冲到 flush，中途不得泄漏前缀。
    expect(h.emitted()).not.toContain(LONG_PIN)
    h.feed(' tail')
    expect(h.emitted()).not.toContain(LONG_PIN)
    h.flush()
    const expected = redactText(`${prefix}${LONG_PIN} tail`, redaction)
    expect(expected).toBe(`${prefix}*** tail`)
    expect(h.emitted()).toBe(expected)
    for (const frame of h.frames) {
      expect(Object.keys(frame).sort()).toEqual(['messageId', 'runId', 'text', 'type', 'v'])
      expect(frame.runId).toBe(RUN)
      expect(frame.messageId).toBe(MESSAGE)
      expect(frame.type).toBe('message.delta')
      expect(frame.v).toBe(2)
    }
  })

  it('never emits a prefix of a long bare secret fed in multiple chunks until the full value arrives', () => {
    const redaction: RedactionMaskOptions = { secretValues: [LONG_PIN] }
    const h = harness(redaction)
    const prefix = 'chunk echo: '
    const chunks = [prefix, LONG_PIN.slice(0, 7), LONG_PIN.slice(7, 19), LONG_PIN.slice(19, 30), LONG_PIN.slice(30)]
    let raw = ''
    for (const chunk of chunks) {
      raw += chunk
      h.feed(chunk)
      const arrivedInsideSecret = raw.includes(prefix) ? Math.min(LONG_PIN.length, Math.max(0, raw.length - prefix.length)) : 0
      expectNoSecretPrefix(h.emitted(), LONG_PIN, arrivedInsideSecret)
      if (!raw.includes(LONG_PIN)) expect(h.emitted()).not.toContain(LONG_PIN.slice(0, 4))
    }
    h.feed(' tail')
    h.flush()
    expect(h.emitted()).toBe(redactText(`${prefix}${LONG_PIN} tail`, redaction))
    expect(h.emitted()).toContain('***')
    expect(h.emitted()).not.toContain(LONG_PIN)
  })

  it('holds labeled, short, and mixed-length secrets safely and flushes the exact redacted text', () => {
    const shortSecret = 'Zx9'
    const mediumSecret = 'M3D1U4MQ7W8E2R5T9Y0U'
    const redaction: RedactionMaskOptions = { secretValues: [shortSecret, LONG_PIN, mediumSecret] }
    const labeled = harness(redaction)
    const labeledPrefix = 'password='
    for (const ch of labeledPrefix) labeled.feed(ch)
    for (const ch of LONG_PIN) {
      labeled.feed(ch)
      expect(labeled.emitted()).not.toContain(LONG_PIN.slice(0, 4))
      expect(labeled.emitted()).not.toContain(LONG_PIN)
    }
    labeled.feed(' ok')
    labeled.flush()
    const labeledExpected = redactText(`${labeledPrefix}${LONG_PIN} ok`, redaction)
    expect(labeledExpected).not.toContain(LONG_PIN)
    expect(labeledExpected).toContain('***')
    expect(labeled.emitted()).toBe(labeledExpected)

    const bare = harness(redaction)
    bare.feed('mixed: ')
    let mixedRaw = 'mixed: '
    for (let offset = 0; offset < LONG_PIN.length; offset += 1) {
      const ch = LONG_PIN[offset] ?? ''
      bare.feed(ch)
      mixedRaw += ch
      expectNoSecretPrefix(bare.emitted(), LONG_PIN, offset)
      expect(bare.emitted()).not.toContain(LONG_PIN)
    }
    bare.feed(`, ${mediumSecret}, ${shortSecret} end`)
    mixedRaw += `, ${mediumSecret}, ${shortSecret} end`
    bare.flush()
    const mixedExpected = redactText(mixedRaw, redaction)
    expect(mixedExpected).toContain('***')
    expect(mixedExpected).not.toContain(LONG_PIN)
    expect(mixedExpected).not.toContain(mediumSecret)
    expect(mixedExpected).not.toContain(shortSecret)
    expect(bare.emitted()).toBe(mixedExpected)
  })

  it('buffers an ordinary message without secretValues until flush and then emits the exact text once', () => {
    const h = harness()
    const chunks = ['hello ', 'world, ', 'this is a ', 'normal streaming ', 'answer without secrets.']
    for (const chunk of chunks) h.feed(chunk)
    expect(h.emitted()).toBe('')
    expect(h.frames).toHaveLength(0)
    h.flush()
    expect(h.emitted()).toBe(chunks.join(''))
    expect(h.frames).toHaveLength(1)
  })

  it('does not treat literal *** inside a secret prefix as a completed mask boundary', () => {
    const secret = 'ABC***DEFGHIJKLMNOPQRSTUVWXYZ'
    const redaction: RedactionMaskOptions = { secretValues: [secret] }
    const h = harness(redaction)
    h.feed('secret: ')
    let arrived = ''
    for (const ch of secret) {
      arrived += ch
      h.feed(ch)
      expectNoSecretPrefix(h.emitted(), secret, arrived.length - 1)
      expect(h.emitted()).not.toContain(secret)
      if (arrived === 'ABC***') expect(h.emitted()).not.toContain(arrived)
    }
    expect(h.emitted()).not.toContain('ABC***')
    h.feed(' done')
    h.flush()
    const expected = redactText(`secret: ${secret} done`, redaction)
    expect(expected).toBe('secret: *** done')
    expect(h.emitted()).toBe(expected)
  })

  it('does not release text past literal *** in ordinary content while a secret is incomplete', () => {
    const redaction: RedactionMaskOptions = { secretValues: [LONG_PIN] }
    const h = harness(redaction)
    h.feed('marker *** ordinary ')
    let arrived = ''
    for (const ch of LONG_PIN) {
      arrived += ch
      h.feed(ch)
      expectNoSecretPrefix(h.emitted(), LONG_PIN, arrived.length - 1)
      expect(h.emitted()).not.toContain(LONG_PIN)
      expect(h.emitted().length).toBeLessThanOrEqual('marker *** ordinary '.length)
    }
    h.feed(' end')
    h.flush()
    const expected = redactText(`marker *** ordinary ${LONG_PIN} end`, redaction)
    expect(expected).toBe('marker *** ordinary *** end')
    expect(h.emitted()).toBe(expected)
  })

  it('buffers the whole message when a one-character short secret expands a long bare secret', () => {
    const longSecret = 'AB!X!CDEFGHIJKLMNOPQRSTUVWXYZ'
    const redaction: RedactionMaskOptions = { secretValues: [longSecret, 'X'] }
    for (const mode of ['char-by-char', 'chunks'] as const) {
      const h = harness(redaction)
      const prefix = 'echo: '
      h.feed(prefix)
      expect(h.emitted()).toBe('')
      let arrived = 0
      if (mode === 'char-by-char') {
        for (const ch of longSecret) {
          arrived += ch.length
          h.feed(ch)
          expect(h.emitted()).toBe('')
          expectNoSecretPrefix(h.emitted(), longSecret, arrived - 1)
        }
      } else {
        for (const chunk of [longSecret.slice(0, 5), longSecret.slice(5, 11), longSecret.slice(11, 20), longSecret.slice(20)]) {
          arrived += chunk.length
          h.feed(chunk)
          expect(h.emitted()).toBe('')
          expectNoSecretPrefix(h.emitted(), longSecret, arrived - 1)
        }
      }
      expect(h.emitted()).toBe('')
      h.flush()
      const expected = redactText(`${prefix}${longSecret}`, redaction)
      expect(expected).toBe('echo: ***')
      expect(h.emitted()).toBe(expected)
      expect(h.emitted()).not.toContain(longSecret.slice(0, 2))
    }
  })

  it('buffers the whole message when a two-character short secret inside a spaced long secret expands text', () => {
    const longSecret = 'AB 42 CDEFGHIJKLMNOPQRSTUVWX'
    const redaction: RedactionMaskOptions = { secretValues: [longSecret, '42'] }
    for (const mode of ['char-by-char', 'chunks'] as const) {
      const h = harness(redaction)
      const prefix = 'echo: '
      h.feed(prefix)
      let arrived = 0
      if (mode === 'char-by-char') {
        for (const ch of longSecret) {
          arrived += ch.length
          h.feed(ch)
          expect(h.emitted()).toBe('')
          expectNoSecretPrefix(h.emitted(), longSecret, arrived - 1)
        }
      } else {
        for (const chunk of [longSecret.slice(0, 3), longSecret.slice(3, 9), longSecret.slice(9, 17), longSecret.slice(17)]) {
          arrived += chunk.length
          h.feed(chunk)
          expect(h.emitted()).toBe('')
          expectNoSecretPrefix(h.emitted(), longSecret, arrived - 1)
        }
      }
      expect(h.emitted()).toBe('')
      h.flush()
      const expected = redactText(`${prefix}${longSecret}`, redaction)
      expect(expected).toBe('echo: ***')
      expect(h.emitted()).toBe(expected)
      expect(h.emitted()).not.toContain(longSecret.slice(0, 2))
    }
  })

  it('buffers an empty-secretValues message until flush without emitting a partial message', () => {
    const h = harness({ secretValues: [''] })
    const chunks = ['empty secret ', 'values still ', 'stream normally.']
    for (const chunk of chunks) h.feed(chunk)
    expect(h.emitted()).toBe('')
    expect(h.frames).toHaveLength(0)
    h.flush()
    expect(h.emitted()).toBe(chunks.join(''))
  })

  it('buffers until flush when a dynamic source learns a long secret after text was streamed', () => {
    const secret = 'PIN_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    let current: RedactionMaskOptions = {}
    const h = harness(() => current)
    const prefix = 'echo: '
    h.feed(prefix)
    let arrived = ''
    for (let index = 0; index < secret.length - 1; index += 1) {
      const ch = secret[index] ?? ''
      arrived += ch
      h.feed(ch)
      expect(h.emitted()).toBe('')
      expectNoSecretPrefix(h.emitted(), secret, arrived.length)
      if (index === 34) expect(h.emitted()).toBe('')
      // 复现 reviewer：source 仍是 {} 时绝不发出前缀；中途动态升级 secretValues。
      if (index === 34) current = { secretValues: [secret] }
    }
    const lastCh = secret.at(-1) ?? ''
    h.feed(lastCh)
    expect(h.emitted()).toBe('')
    expectNoSecretPrefix(h.emitted(), secret, secret.length - 1)
    h.flush()
    const fullText = `${prefix}${secret}`
    const expected = redactText(fullText, current)
    expect(expected).toBe('echo: ***')
    expect(h.emitted()).toBe(expected)
    expect(h.emitted()).not.toContain(secret)
    expect(h.emitted()).not.toContain(secret.slice(0, 5))
  })

  it('buffers until flush when a dynamic source adds short and multiple secrets after streaming', () => {
    const shortSecret = 'Q7'
    const mediumSecret = 'M4D1U4MQ7W8E2R5T9Y0U'
    const longSecret = 'PIN_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    const text = `echo: ${longSecret} short=${shortSecret} medium=${mediumSecret}`
    let current: RedactionMaskOptions = {}
    const h = harness(() => current)
    for (const chunk of ['echo: PIN_ABCDEFG', 'HIJKLMNOPQRSTUVWXYZ01234', '56789 short=Q7 medium=M4D1U4MQ7W8E2R5T9Y0U']) {
      h.feed(chunk)
      expect(h.emitted()).toBe('')
      expect(h.frames).toHaveLength(0)
    }
    for (const secret of [shortSecret, mediumSecret, longSecret]) {
      for (let size = 1; size <= secret.length; size += 1) expect(h.emitted()).not.toContain(secret.slice(0, size))
    }
    current = { secretValues: [shortSecret, mediumSecret, longSecret] }
    h.flush()
    const expected = redactText(text, current)
    expect(expected).toBe('echo: *** short=*** medium=***')
    expect(h.emitted()).toBe(expected)
    for (const secret of [shortSecret, mediumSecret, longSecret]) expect(h.emitted()).not.toContain(secret)
  })

  it('chunks a large redacted message within the actual SSE frame byte limit without splitting code points or leaking secrets', () => {
    const secret = 'SECRET_PIN_123456'
    const redaction: RedactionMaskOptions = { secretValues: [secret] }
    const filler = '密😀'.repeat(9357)
    const fullText = `echo: ${secret} ${filler}`
    const h = harness(redaction)
    for (const chunk of [fullText.slice(0, 500), fullText.slice(500, 30000), fullText.slice(30000)]) h.feed(chunk)
    expect(h.emitted()).toBe('')
    h.flush()
    const expected = redactText(fullText, redaction)
    expect(expected).toBe(`echo: *** ${filler}`)
    expect(Buffer.byteLength(expected, 'utf8')).toBeGreaterThan(65_000)
    expect(h.emitted()).toBe(expected)
    expect(h.frames.length).toBeGreaterThan(1)
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const fullFrameBytes = measureMessageDeltaEventBytes({ v: 2, type: 'message.delta', runId: RUN, messageId: MESSAGE, text: expected })
    expect(fullFrameBytes).toBeGreaterThan(MAX_SSE_DELTA_FRAME_BYTES)
    for (const frame of h.frames) {
      expect(frame.messageId).toBe(MESSAGE)
      expect(frame.runId).toBe(RUN)
      expect(frame.v).toBe(2)
      expect(frame.type).toBe('message.delta')
      expect(measureMessageDeltaEventBytes(frame)).toBe(Buffer.byteLength(serializeMessageDeltaEvent(frame), 'utf8'))
      expect(measureMessageDeltaEventBytes(frame)).toBeLessThanOrEqual(MAX_SSE_DELTA_FRAME_BYTES)
      expect(frame.text).not.toMatch(loneSurrogate)
      expect(frame.text.length).toBeGreaterThan(0)
      for (let size = 1; size <= secret.length; size += 1) expect(frame.text).not.toContain(secret.slice(0, size))
    }
    expect(h.frames[0]?.text.startsWith('echo: *** ')).toBe(true)
    expect(h.frames.at(-1)?.text.endsWith('😀')).toBe(true)
    expect(h.emitted()).not.toContain(secret)
    expect(h.emitted().split('echo: *** ').length - 1).toBe(1)
  })

  it('emits no frames for an empty assistant message', () => {
    const h = harness()
    h.flush()
    expect(h.frames).toHaveLength(0)
    expect(h.emitted()).toBe('')
  })
})
