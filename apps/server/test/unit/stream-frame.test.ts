import { describe, expect, it } from 'vitest'

import {
  MAX_SSE_DELTA_FRAME_BYTES,
  MAX_SSE_PENDING_BYTES,
  MAX_SSE_PENDING_FRAMES,
  measureMessageDeltaEventBytes,
  measureTransientEventBytes,
  serializeMessageDeltaEvent,
  serializeTransientEvent,
} from '../../src/http/stream-frame.js'

describe('http/stream-frame SSE framing', () => {
  it('exports the exact transient SSE budgets', () => {
    expect(MAX_SSE_DELTA_FRAME_BYTES).toBe(64 * 1024)
    expect(MAX_SSE_PENDING_BYTES).toBe(256 * 1024)
    expect(MAX_SSE_PENDING_FRAMES).toBe(256)
  })

  it('serializes one event frame with a single data line and trailing blank line', () => {
    const frame = { v: 2, type: 'message.delta', runId: 'run_1', messageId: 'msg_1', text: 'hi', attemptId: 'attempt_1' } as const
    const serialized = serializeTransientEvent(frame)
    expect(serialized).toBe(`event: message.delta\ndata: ${JSON.stringify(frame)}\n\n`)
    expect(serialized.endsWith('\n\n')).toBe(true)
    expect(serialized.slice(0, -2).split('\n')).toHaveLength(2)
    expect(measureTransientEventBytes(frame)).toBe(new TextEncoder().encode(serialized).length)
  })

  it('escapes newlines and measures UTF-8 bytes reproducibly', () => {
    const frame = { v: 2, type: 'message.delta', runId: 'run_1', messageId: 'msg_1', text: '第一行\n第二行', attemptId: 'attempt_1' } as const
    const serialized = serializeTransientEvent(frame)
    expect(serialized.slice(0, -2).split('\n')).toHaveLength(2)
    expect(serialized).toContain('\\n')
    expect(measureTransientEventBytes(frame)).toBe(new TextEncoder().encode(serialized).length)
  })

  it('keeps both compatibility aliases behaviorally identical', () => {
    const frame = { v: 2, type: 'message.delta', runId: 'run_2', messageId: 'msg_2', text: 'hello', attemptId: 'attempt_2' } as const
    expect(serializeMessageDeltaEvent(frame)).toBe(serializeTransientEvent(frame))
    expect(measureMessageDeltaEventBytes(frame)).toBe(measureTransientEventBytes(frame))
  })
})
