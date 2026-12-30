import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import { composeRedaction, redactText } from '../protocol/text-redaction.js'
import { MAX_SSE_DELTA_FRAME_BYTES, measureTransientEventBytes } from './stream-frame.js'

const MAX_PREVIEW_BYTES = 8 * 1024
const textRedaction = composeRedaction()

export interface PreviewLiterals {
  current(): boolean
  isSafe(text: string): boolean
  redactPrefix(raw: string, cut: number): string | undefined
}

export function createModelPreview(
  identity: { readonly runId: string; readonly attemptId: string; readonly messageId: string },
  literals: PreviewLiterals,
  offer: (frame: TransientDeltaFrame) => void
) {
  let raw = ''
  let published = ''
  let publishedCut = 0
  let closed = false
  const close = (): void => {
    closed = true
    raw = ''
    published = ''
  }

  return {
    close,
    isOpen: () => !closed,
    push(delta: string): void {
      if (closed) return
      if (!literals.current() || Buffer.byteLength(raw) + Buffer.byteLength(delta) > MAX_PREVIEW_BYTES) {
        close()
        return
      }
      raw += delta
      // Within plain text, sentence punctuation followed by observed whitespace breaks numeric
      // matches. Assignments, quotes and credential schemes can span whitespace, so hold
      // everything from the first such sign for the authoritative answer.
      const ambiguous = raw.search(/[:=："']|bearer|basic/i)
      const plainEnd = ambiguous === -1 ? raw.length : ambiguous
      for (const boundary of raw.slice(0, plainEnd).matchAll(/[.!?。！？]\s+/gu)) {
        const cut = boundary.index + boundary[0].length
        if (cut <= publishedCut) continue
        const prefix = literals.redactPrefix(raw, cut)
        if (prefix === undefined || /[\uD800-\uDFFF]/u.test(prefix)) continue
        const safe = redactText(prefix, textRedaction)
        if (!literals.isSafe(safe) || !safe.startsWith(published)) {
          close()
          return
        }
        const text = safe.slice(published.length)
        if (text.length > 0) {
          const frame = { v: 2, type: 'message.delta', ...identity, text } as const
          if (measureTransientEventBytes(frame) > MAX_SSE_DELTA_FRAME_BYTES) {
            close()
            return
          }
          offer(frame)
          if (closed) return
        }
        publishedCut = cut
        published = safe
      }
    },
  }
}
