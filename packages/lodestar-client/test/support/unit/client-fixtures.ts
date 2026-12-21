import type { RunEventEnvelope } from '../../../src/index.js'

export const RUN_ID = 'run_1'
export const CONVERSATION_ID = 'conv_opaque_9f3'
export const T0 = '2026-12-18T00:00:00.000Z'
export const T1 = '2026-12-18T00:00:01.000Z'
export const RUN_JSON = { id: RUN_ID, status: 'running', lastEventSeq: 0, waitingCount: 0 }

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

export function event(seq: number, type: RunEventEnvelope['type'], payload: RunEventEnvelope['payload']): RunEventEnvelope {
  return { v: 2, seq, runId: RUN_ID, type, at: T0, payload } as RunEventEnvelope
}

export function frame(eventName: string, data: unknown, id?: number): string {
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
}

export function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  )
}
