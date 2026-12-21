import { describe, expect, it, vi } from 'vitest'

import type {
  CreateRunRequest,
  DecisionView,
  InputSubmissionView,
  RunEventEnvelope,
  RunSnapshot,
  RunView,
  TransientDeltaFrame,
  WaitView,
} from '../../src/index.js'
import { LodestarError, createLodestarClient } from '../../src/index.js'

const T0 = '2026-12-18T00:00:00.000Z'
const T1 = '2026-12-18T00:00:01.000Z'
const RUN_ID = 'run_1'
const CONVERSATION_ID = 'conv_opaque_9f3'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

function runView(overrides: Partial<RunView> = {}): RunView {
  return {
    id: RUN_ID,
    actorId: 'u1',
    status: 'running',
    createdAt: T0,
    updatedAt: T0,
    waitingCount: 0,
    lastEventSeq: 0,
    ...overrides,
  }
}

function inputWait(overrides: Partial<Extract<WaitView, { kind: 'input' }>> = {}): Extract<WaitView, { kind: 'input' }> {
  return {
    id: 'wait_input',
    runId: RUN_ID,
    operationId: 'op_input',
    kind: 'input',
    toolName: 'device.reboot',
    status: 'open',
    inputVersion: 1,
    createdAt: T0,
    expiresAt: T1,
    form: {
      missing: ['params.host'],
      fields: [{ path: 'params.host', label: '主机', required: true, schema: { type: 'string' } }],
    },
    ...overrides,
  }
}

function approvalWait(overrides: Partial<Extract<WaitView, { kind: 'approval' }>> = {}): Extract<WaitView, { kind: 'approval' }> {
  return {
    id: 'wait_approval',
    runId: RUN_ID,
    operationId: 'op_approval',
    kind: 'approval',
    toolName: 'alarm.ack',
    status: 'open',
    inputVersion: 1,
    createdAt: T0,
    expiresAt: T1,
    toolKind: 'business.command',
    riskLevel: 'R2',
    summary: '确认报警',
    argsRedacted: { alarmId: 'a1' },
    decisionRule: 'single_actor',
    ...overrides,
  }
}

function snapshot(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    run: runView({ waitingCount: 2, lastEventSeq: 5 }),
    waits: [approvalWait(), inputWait()],
    operations: [],
    lastEventSeq: 5,
    ...overrides,
  }
}

function decisionView(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec_1',
    waitId: 'wait_approval',
    operationId: 'op_approval',
    inputVersion: 1,
    action: 'approve',
    actorId: 'u1',
    actorName: '张三',
    decidedAt: T1,
    ...overrides,
  }
}

function inputSubmission(overrides: Partial<InputSubmissionView> = {}): InputSubmissionView {
  return {
    id: 'sub_1',
    waitId: 'wait_input',
    operationId: 'op_input',
    inputVersion: 2,
    operationStatus: 'ready',
    submittedAt: T1,
    submittedBy: 'u1',
    ...overrides,
  }
}

function persistent(seq: number, type: RunEventEnvelope['type'], payload: RunEventEnvelope['payload']): RunEventEnvelope {
  return { v: 2, seq, runId: RUN_ID, type, at: T0, payload } as RunEventEnvelope
}

function deltaFrame(text: string, messageId = 'msg_tmp'): TransientDeltaFrame {
  return { v: 2, type: 'message.delta', runId: RUN_ID, messageId, text, attemptId: 'attempt_1' }
}

function toolCallGenerated(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    type: 'tool.call.generated',
    runId: RUN_ID,
    attemptId: 'attempt_1',
    messageId: 'msg_tmp',
    toolCallId: 'call_1',
    index: 0,
    toolName: 'alarm.query',
    title: '查询报警',
    ...overrides,
  }
}

function highlightIssued(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    type: 'ui.highlight.issued',
    runId: RUN_ID,
    attemptId: 'attempt_1',
    operationId: 'op_highlight',
    toolCallId: 'call_1',
    target: 'latest-answer',
    ...overrides,
  }
}

function toastIssued(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    type: 'ui.toast.issued',
    runId: RUN_ID,
    attemptId: 'attempt_1',
    operationId: 'op_toast',
    toolCallId: 'call_1',
    text: '查询完成',
    ...overrides,
  }
}

function streamReady(runId = RUN_ID): Record<string, unknown> {
  return { v: 2, type: 'stream-ready', runId }
}

function deltaText(frame: TransientDeltaFrame): string {
  return frame.type === 'message.delta' ? frame.text : ''
}

function frame(event: string, data: unknown, id?: number, rawData?: string): string {
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${rawData ?? JSON.stringify(data)}\n\n`
}

function sseResponse(chunks: string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' }, ...init }
  )
}

const RUN_FINISHED = persistent(2, 'run.finished', {
  status: 'completed',
  answer: '完成',
  endedAt: T1,
})

describe('LodestarClient N1-N9 HTTP surface', () => {
  it('creates a run through N7 and keeps only CreateRunResponse fields', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      json({ runId: RUN_ID, conversationId: CONVERSATION_ID, replayed: true, extra: 'drop', resumedRunId: 'never' }, 202)
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test/', fetch: fetchMock as unknown as typeof fetch })
    const request: CreateRunRequest = {
      input: '查报警',
      routes: [{ path: '/alarm/all', title: '报警' }],
      conversationId: CONVERSATION_ID,
    }

    const created = await client.createRun(request, { idempotencyKey: 'idem-1' })

    expect(created).toEqual({ runId: RUN_ID, conversationId: CONVERSATION_ID, replayed: true })
    expect(Object.keys(created).sort()).toEqual(['conversationId', 'replayed', 'runId'])
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://example.test/runs')
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST')
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual(request)
    expect(headersOf(fetchMock.mock.calls[0][1] as RequestInit).get('idempotency-key')).toBe('idem-1')
  })

  it('omits absent optional fields from the N7 request body', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ runId: RUN_ID }, 202))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.createRun({ input: '你好' })).resolves.toEqual({ runId: RUN_ID })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ input: '你好' })
    expect(headersOf(fetchMock.mock.calls[0][1]).has('idempotency-key')).toBe(false)
  })

  it('keeps N7 conversationId without a generated key and surfaces invalid_idempotency_key as pure error', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: 'invalid_idempotency_key' }, 400))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const error = await client.createRun({ input: '继续', conversationId: CONVERSATION_ID }).then(
      () => undefined,
      (caught: unknown) => caught
    )

    expect(error).toBeInstanceOf(LodestarError)
    expect(error).toMatchObject({ code: 'invalid_idempotency_key', status: 400 })
    expect((error as LodestarError).details).toEqual({ error: 'invalid_idempotency_key' })
    expect(headersOf(fetchMock.mock.calls[0][1]).has('idempotency-key')).toBe(false)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ input: '继续', conversationId: CONVERSATION_ID })
  })

  it('replays same-key N7 via POST /runs and surfaces same-key-different-body conflicts', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ runId: RUN_ID, conversationId: CONVERSATION_ID, replayed: true }, 202))
      .mockResolvedValueOnce(json({ error: 'idempotency_key_conflict' }, 409))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const original: CreateRunRequest = { input: '查报警', conversationId: CONVERSATION_ID }

    await expect(client.findRunByIdempotencyKey('idem-1', original)).resolves.toMatchObject({ runId: RUN_ID, replayed: true })
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://example.test/runs')
    expect(headersOf(fetchMock.mock.calls[0][1]).get('idempotency-key')).toBe('idem-1')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual(original)

    await expect(client.findRunByIdempotencyKey('idem-1', { input: '换了 body', conversationId: CONVERSATION_ID })).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
      status: 409,
    })
    expect(String(fetchMock.mock.calls[1][0])).toBe('https://example.test/runs')
  })

  it('cancels through N8 and returns CancelRunResponse without swallowing 409 run_finished', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ runId: RUN_ID, accepted: true, cancelRequestedAt: T1 }, 202))
      .mockResolvedValueOnce(json({ error: 'run_finished' }, 409))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.cancelRun(RUN_ID)).resolves.toEqual({ runId: RUN_ID, accepted: true, cancelRequestedAt: T1 })
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/cancel`)
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST')

    const error = await client.cancelRun(RUN_ID).then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(LodestarError)
    expect(error).toMatchObject({ code: 'run_finished', status: 409 })
  })

  it('reads run, snapshot, and waits through N4/N5/N1', async () => {
    const view = runView({ status: 'waiting', waitingCount: 2, lastEventSeq: 5 })
    const snap = snapshot({ run: view })
    const waits = { lastEventSeq: 5, waits: snap.waits }
    const fetchMock = vi.fn().mockResolvedValueOnce(json(view)).mockResolvedValueOnce(json(snap)).mockResolvedValueOnce(json(waits))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.getRun(RUN_ID)).resolves.toMatchObject({ id: RUN_ID, status: 'waiting' })
    await expect(client.getSnapshot(RUN_ID)).resolves.toEqual(snap)
    await expect(client.listWaits(RUN_ID)).resolves.toEqual(waits)
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      `https://example.test/runs/${RUN_ID}`,
      `https://example.test/runs/${RUN_ID}/snapshot`,
      `https://example.test/runs/${RUN_ID}/waits`,
    ])
  })

  it('uses N2 DecisionView as-is and never exposes legacy run switching keys', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      json({ ...decisionView(), runId: 'run_new_should_be_dropped', resumedRunId: 'run_new_should_be_dropped' }, 201)
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    const receipt = await client.decideApproval(RUN_ID, 'wait_approval', { decision: 'approve' })

    expect(receipt).toEqual(decisionView())
    expect(receipt).not.toHaveProperty('runId')
    expect(receipt).not.toHaveProperty('resumedRunId')
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/waits/wait_approval/decision`)
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST')
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({ decision: 'approve' })
  })

  it('uses N3 InputSubmissionView without legacy validationErrors and surfaces structured 400 details', async () => {
    const receipt = inputSubmission({ operationStatus: 'awaiting_input', missing: ['params.host'] })
    const waitDetails = {
      missing: ['params.host'],
      errors: [{ path: 'params.host', message: '必填', keyword: 'required' }],
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({ ...receipt, validationErrors: ['legacy must drop'], runId: 'run_new_should_be_dropped', resumedRunId: 'run_new_should_be_dropped' }, 201)
      )
      .mockResolvedValueOnce(json({ error: 'invalid_idempotency_key' }, 400))
      .mockResolvedValueOnce(json({ error: 'invalid_wait_input', details: waitDetails }, 400))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    const result = await client.submitForm(
      RUN_ID,
      'wait_input',
      { inputVersion: 2, values: { host: '10.0.0.1' }, idempotencyKey: 'idem-input' },
      { timeoutMs: 5000 }
    )

    expect(result).toEqual(receipt)
    expect(result).not.toHaveProperty('runId')
    expect(result).not.toHaveProperty('resumedRunId')
    expect(result).not.toHaveProperty('validationErrors')
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/waits/wait_input/input`)
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST')
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({ inputVersion: 2, values: { host: '10.0.0.1' } })
    expect(headersOf(fetchMock.mock.calls[0][1] as RequestInit).get('idempotency-key')).toBe('idem-input')

    const missingKey = await client.submitForm(RUN_ID, 'wait_input', { inputVersion: 2, values: { host: '10.0.0.2' } }).then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(missingKey).toBeInstanceOf(LodestarError)
    expect(missingKey).toMatchObject({ code: 'invalid_idempotency_key', status: 400, details: { error: 'invalid_idempotency_key' } })
    expect((missingKey as LodestarError).details).toEqual({ error: 'invalid_idempotency_key' })
    expect(headersOf(fetchMock.mock.calls[1][1]).has('idempotency-key')).toBe(false)

    const invalidInput = await client.submitForm(RUN_ID, 'wait_input', { inputVersion: 2, values: { host: '' }, idempotencyKey: 'idem-input' }).then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(invalidInput).toBeInstanceOf(LodestarError)
    expect(invalidInput).toMatchObject({ code: 'invalid_wait_input', status: 400 })
    expect((invalidInput as LodestarError).details).toEqual({ error: 'invalid_wait_input', details: waitDetails })
  })

  it('pages conversation entries through N9 and returns EntriesPageResponse untouched', async () => {
    const page = {
      entries: [
        { id: 'entry_1', conversationId: CONVERSATION_ID, runId: RUN_ID, seq: 1, createdAt: T0, kind: 'user_input', text: '查报警' },
        { id: 'entry_2', conversationId: CONVERSATION_ID, runId: RUN_ID, seq: 2, createdAt: T1, kind: 'assistant_message', text: '完成' },
      ],
      nextAfterSeq: null,
    }
    const fetchMock = vi.fn<typeof fetch>(async () => json(page))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.listConversationItems(CONVERSATION_ID, { afterSeq: 2, limit: 2 })).resolves.toEqual(page)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/conversations/${CONVERSATION_ID}/entries?afterSeq=2&limit=2`)
  })

  it('keeps operation toolCallId and message toolCalls references in snapshot and N9 views', async () => {
    const operation = {
      id: 'op_1',
      runId: RUN_ID,
      toolName: 'alarm.query',
      toolKind: 'business.query',
      toolCallId: 'call_1',
      status: 'running',
      inputVersion: 1,
      createdAt: T0,
      updatedAt: T1,
    }
    const snapshotView = snapshot({ operations: [operation] as unknown as RunSnapshot['operations'] })
    const page = {
      entries: [
        {
          id: 'entry_1',
          conversationId: CONVERSATION_ID,
          runId: RUN_ID,
          seq: 2,
          createdAt: T1,
          kind: 'assistant_message',
          messageId: 'msg_1',
          text: '完成',
          toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1' }],
        },
      ],
      nextAfterSeq: null,
    }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(json(snapshotView)).mockResolvedValueOnce(json(page))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const snap = await client.getSnapshot(RUN_ID)
    const entries = await client.listConversationItems(CONVERSATION_ID, { afterSeq: 1 })

    expect(snap.operations[0]?.toolCallId).toBe('call_1')
    expect(entries).toEqual(page)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/snapshot`)
    expect(String(fetchMock.mock.calls[1][0])).toBe(`https://example.test/conversations/${CONVERSATION_ID}/entries?afterSeq=1`)
  })

  it('omits the N9 query string when no paging cursor is supplied', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ entries: [], nextAfterSeq: null }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.listConversationItems(CONVERSATION_ID)).resolves.toEqual({ entries: [], nextAfterSeq: null })
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/conversations/${CONVERSATION_ID}/entries`)
  })

  it('projects getRunInvocations from N5 operations instead of calling the removed invocations route', async () => {
    const operation: RunSnapshot['operations'][number] = {
      id: 'op_1',
      runId: RUN_ID,
      toolName: 'alarm.search',
      toolKind: 'business.query',
      status: 'unknown' as const,
      inputVersion: 1,
      outcome: { kind: 'unknown' as const, outbound: true as const, reason: 'transport_lost' as const },
      createdAt: T0,
      updatedAt: T1,
    }
    const fetchMock = vi.fn<typeof fetch>(async () => json(snapshot({ operations: [operation] })))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    const operations = await client.getRunInvocations(RUN_ID)
    expect(operations).toEqual([operation])
    expect(operations[0]?.status).toBe('unknown')
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/snapshot`)
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('/invocations')
  })

  it('replays getRunEvents through N6 after and returns only persistent events', async () => {
    const first = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const stream = [frame('run-event', first, 1), ': ping\n\n', frame('message.delta', deltaFrame('临时增量')), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    const events = await client.getRunEvents(RUN_ID, { after: 0 })
    expect(events.map((event) => [event.seq, event.type])).toEqual([
      [1, 'run.status'],
      [2, 'run.finished'],
    ])
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/events?after=0`)
    expect(headersOf(fetchMock.mock.calls[0][1]).get('accept')).toBe('text/event-stream')
  })

  it('maps a non-JSON success response to HTTP_ERROR and keeps non-2xx wire codes', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(json({ error: 'missing_permissions' }, 401))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ code: 'HTTP_ERROR' })
    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ code: 'missing_permissions', status: 401 })
  })
})

describe('LodestarClient N6 framing, cursor, and reconnect', () => {
  it('prefers Last-Event-ID over after and sends snapshot alignment as Last-Event-ID', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', RUN_FINISHED, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.subscribeEvents(RUN_ID, { lastEventId: 7, after: 2, snapshotLastEventSeq: 5, onEvent: () => {} })
    expect(headersOf(fetchMock.mock.calls[0][1]).get('last-event-id')).toBe('7')
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/events?after=2`)

    fetchMock.mockClear()
    await client.subscribeEvents(RUN_ID, { after: 2, snapshotLastEventSeq: 5, onEvent: () => {} })
    expect(headersOf(fetchMock.mock.calls[0][1]).get('last-event-id')).toBe('5')

    fetchMock.mockClear()
    await client.subscribeEvents(RUN_ID, { after: 2, onEvent: () => {} })
    expect(headersOf(fetchMock.mock.calls[0][1]).has('last-event-id')).toBe(false)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/events?after=2`)
  })

  it('drops persistent events covered by the snapshot cursor and advances monotonically', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const e2 = persistent(2, 'run.status', { status: 'waiting', waitingCount: 1 })
    const e3 = persistent(3, 'run.status', { status: 'running', waitingCount: 0 })
    const finished = persistent(4, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    // 重复的 3、终态之后的 5 都不能再交付。
    const stream = [e1, e2, e3, e3, finished, persistent(5, 'run.status', { status: 'running', waitingCount: 0 })]
      .map((event) => frame('run-event', event, event.seq))
      .join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const received: number[] = []
    let handle: { readonly cursor: number } | undefined
    let ends = 0

    await client.subscribeEvents(RUN_ID, {
      snapshotLastEventSeq: 2,
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onEnd: () => {
        ends += 1
      },
      onEvent: (event) => {
        received.push(event.seq)
      },
    })

    expect(received).toEqual([3, 4])
    expect(handle?.cursor).toBe(4)
    expect(ends).toBe(1)
  })

  it('drops the boundary seq equal to snapshot.lastEventSeq rather than only seq below it', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', RUN_FINISHED, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const seen: number[] = []

    await client.subscribeEvents(RUN_ID, {
      snapshotLastEventSeq: 2,
      onEvent: (event) => seen.push(event.seq),
    })
    expect(seen).toEqual([])
  })

  it('delivers message.delta only to onDelta without advancing the cursor or deduplicating persistent events', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const stream = [
      frame('message.delta', deltaFrame('你')),
      frame('message.delta', deltaFrame('好')),
      frame('run-event', e1, 1),
      frame('run-event', RUN_FINISHED, 2),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const deltas: string[] = []
    const persistentSeqs: number[] = []
    let cursorAtFirstDelta: number | undefined
    let handleCursor: (() => number) | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (handle) => {
        handleCursor = () => handle.cursor
      },
      onDelta: (delta) => {
        if (cursorAtFirstDelta === undefined) cursorAtFirstDelta = handleCursor?.()
        deltas.push(deltaText(delta))
      },
      onEvent: (event) => {
        persistentSeqs.push(event.seq)
      },
    })

    expect(deltas).toEqual(['你', '好'])
    expect(persistentSeqs).toEqual([1, 2])
    expect(cursorAtFirstDelta).toBe(0)
    expect(handleCursor?.()).toBe(2)
  })

  it('ignores delta frames after run.finished and ignores deltas from another run', async () => {
    const foreign = { ...deltaFrame('别人的'), runId: 'run_other' }
    const stream = [frame('run-event', RUN_FINISHED, 2), frame('message.delta', deltaFrame('迟到')), frame('message.delta', foreign)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const deltas: string[] = []

    await client.subscribeEvents(RUN_ID, { onDelta: (delta) => deltas.push(deltaText(delta)), onEvent: () => {} })
    expect(deltas).toEqual([])
  })

  it('aligns a late N5 snapshot through the cursor handle and drops buffered frames at or below it', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const e2 = persistent(2, 'run.status', { status: 'waiting', waitingCount: 1 })
    const e3 = persistent(3, 'run.status', { status: 'running', waitingCount: 0 })
    const e4 = persistent(4, 'run.finished', { status: 'cancelled', endedAt: T1 })
    // 第一个块只到 seq 3，测试在流还开着时对齐到 2；剩下的块由 timers 推进。
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
        controller.enqueue(encoder.encode(frame('run-event', e1, 1) + frame('run-event', e2, 2) + frame('run-event', e3, 3)))
      },
    })
    // 预先把 e4 写入并在结束时关闭流，避免依赖真实网络时序。
    queueMicrotask(() => {
      setTimeout(() => {
        streamController?.enqueue(encoder.encode(frame('run-event', e4, 4)))
        streamController?.close()
      }, 0)
    })
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: RunEventEnvelope[] = []
    let handle: Parameters<NonNullable<Parameters<typeof client.subscribeEvents>[1]['onCursorReady']>>[0] | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onEvent: (event) => {
        events.push(event)
        // 收到 seq 1 时 N5 快照才到：alignTo(2) 让同块里随后到达的 seq 2 被去重丢弃，3、4 继续交付。
        if (event.seq === 1) handle?.alignTo(2)
      },
    })

    expect(handle?.cursor).toBe(4)
    expect(events.map((event) => event.seq)).toEqual([1, 3, 4])
  })

  it('reconnects after a non-terminal EOF with Last-Event-ID and does not double-apply duplicates', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const firstChunk = frame('run-event', e1, 1)
    const secondChunk = [frame('run-event', e1, 1), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([firstChunk]))
      .mockResolvedValueOnce(sseResponse([secondChunk]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onEvent: (event) => events.push(event.seq),
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(headersOf(fetchMock.mock.calls[0][1]).has('last-event-id')).toBe(false)
    expect(headersOf(fetchMock.mock.calls[1][1]).get('last-event-id')).toBe('1')
    expect(String(fetchMock.mock.calls[1][0])).toBe(`https://example.test/runs/${RUN_ID}/events`)
    expect(events).toEqual([1, 2])
  })

  it('reconnects with Last-Event-ID equal to the last persistent seq even after transient deltas', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const firstChunk = [frame('run-event', e1, 1), frame('message.delta', deltaFrame('临时甲')), frame('message.delta', deltaFrame('临时乙'))].join('')
    const secondChunk = [frame('run-event', e1, 1), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([firstChunk]))
      .mockResolvedValueOnce(sseResponse([secondChunk]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []
    const deltas: string[] = []

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onEvent: (event) => events.push(event.seq),
      onDelta: (delta) => deltas.push(deltaText(delta)),
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(headersOf(fetchMock.mock.calls[0][1]).has('last-event-id')).toBe(false)
    expect(headersOf(fetchMock.mock.calls[1][1]).get('last-event-id')).toBe('1')
    expect(events).toEqual([1, 2])
    expect(deltas).toEqual(['临时甲', '临时乙'])
  })

  it('does not report a non-terminal EOF as a run failure and throws retryable STREAM_ERROR without reconnect', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', e1, 1)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []

    await expect(client.subscribeEvents(RUN_ID, { onEvent: (event) => events.push(event.seq) })).rejects.toMatchObject({
      code: 'STREAM_ERROR',
      retryable: true,
    })
    expect(events).toEqual([1])
  })

  it('rejects malformed persistent frames and runId mismatches as STREAM_ERROR', async () => {
    const badShape = frame('run-event', { v: 2, seq: 1, runId: RUN_ID, type: 'not.a.real.event', at: T0, payload: {} }, 1)
    const mismatched = frame('run-event', { ...RUN_FINISHED, runId: 'run_other' }, 2)
    const legacyNavigate = frame('run-event', { v: 2, seq: 1, runId: RUN_ID, type: 'ui.navigate', at: T0, payload: { target: '/old' } }, 1)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([badShape]))
      .mockResolvedValueOnce(sseResponse([mismatched]))
      .mockResolvedValueOnce(sseResponse([legacyNavigate]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.subscribeEvents(RUN_ID, { onEvent: () => {} })).rejects.toMatchObject({ code: 'STREAM_ERROR' })
    await expect(client.subscribeEvents(RUN_ID, { onEvent: () => {} })).rejects.toMatchObject({ code: 'STREAM_ERROR' })
    await expect(client.subscribeEvents(RUN_ID, { onEvent: () => {} })).rejects.toMatchObject({ code: 'STREAM_ERROR' })
  })

  it('rejects invalid cursor values locally before opening a stream', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', RUN_FINISHED, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.subscribeEvents(RUN_ID, { lastEventId: 'abc', onEvent: () => {} })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(client.subscribeEvents(RUN_ID, { after: -1, onEvent: () => {} })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('maps an aborted subscription to ABORTED', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn<typeof fetch>(async (_input: RequestInfo | URL, init?: RequestInit) => {
      controller.abort()
      const error = new Error('aborted')
      error.name = 'AbortError'
      void init
      return Promise.reject(error)
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.subscribeEvents(RUN_ID, { signal: controller.signal, onEvent: () => {} })).rejects.toMatchObject({ code: 'ABORTED' })
  })
})

describe('LodestarClient v41 SSE transient frames and stream controls', () => {
  it('delivers all four transient kinds without advancing the cursor or counting stream-ready as data', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const parts: Array<{ event: string; payload: unknown }> = [
      { event: 'message.delta', payload: deltaFrame('你') },
      { event: 'tool.call.generated', payload: toolCallGenerated() },
      { event: 'ui.highlight.issued', payload: highlightIssued() },
      { event: 'ui.toast.issued', payload: toastIssued() },
    ]
    const stream = [
      frame('run-event', e1, 1),
      frame('stream-ready', streamReady()),
      ...parts.map((part) => frame(part.event, part.payload)),
      frame('run-event', RUN_FINISHED, 2),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const received: TransientDeltaFrame[] = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined
    let cursorAtFirstTransient: number | undefined
    let resets = 0
    let readys = 0

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onStreamReset: () => {
        resets += 1
      },
      onStreamReady: () => {
        readys += 1
      },
      onDelta: (frameValue) => {
        if (cursorAtFirstTransient === undefined) cursorAtFirstTransient = handle?.cursor
        received.push(frameValue)
      },
      onEvent: (event) => events.push(event.seq),
    })

    expect(received.map((item) => item.type)).toEqual(['message.delta', 'tool.call.generated', 'ui.highlight.issued', 'ui.toast.issued'])
    const byType = Object.fromEntries(received.map((item) => [item.type, item]))
    expect(byType['message.delta']).toMatchObject({ messageId: 'msg_tmp', text: '你', attemptId: 'attempt_1' })
    expect(byType['tool.call.generated']).toMatchObject({
      attemptId: 'attempt_1',
      messageId: 'msg_tmp',
      toolCallId: 'call_1',
      index: 0,
      toolName: 'alarm.query',
      title: '查询报警',
    })
    expect(byType['ui.highlight.issued']).toMatchObject({
      attemptId: 'attempt_1',
      operationId: 'op_highlight',
      toolCallId: 'call_1',
      target: 'latest-answer',
    })
    expect(byType['ui.toast.issued']).toMatchObject({
      attemptId: 'attempt_1',
      operationId: 'op_toast',
      toolCallId: 'call_1',
      text: '查询完成',
    })
    expect(cursorAtFirstTransient).toBe(1)
    expect(handle?.cursor).toBe(2)
    expect(events).toEqual([1, 2])
    expect(resets).toBe(1)
    expect(readys).toBe(1)
  })

  it('drops each malformed transient frame with diagnostics while keeping the persistent stream alive', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const toolWithoutTitle = toolCallGenerated()
    delete toolWithoutTitle.title
    const highlightWithoutAttempt = highlightIssued()
    delete highlightWithoutAttempt.attemptId
    const badChunks = [
      frame('message.delta', undefined, undefined, '{oops'),
      frame('message.delta', { ...deltaFrame('extra'), seq: 1 }),
      frame('message.delta', { ...deltaFrame('foreign'), runId: 'run_other' }),
      frame('message.delta', deltaFrame('with-id'), 7),
      frame('message.delta', deltaFrame('a'.repeat(64 * 1024))),
      frame('message.delta', { ...deltaFrame('control-id'), messageId: 'msg\u0007' }),
      `retry: 1000\nevent: message.delta\ndata: ${JSON.stringify(deltaFrame('with-retry'))}\n\n`,
      'event: message.delta\ndata:\n\n',
      frame('tool.call.generated', toolCallGenerated({ attemptId: 'not-an-attempt' })),
      frame('tool.call.generated', toolCallGenerated({ toolCallId: 'bad call id' })),
      frame('tool.call.generated', toolCallGenerated({ index: -1 })),
      frame('tool.call.generated', toolCallGenerated({ messageId: '' })),
      frame('tool.call.generated', toolCallGenerated({ toolName: 'Not Valid!' })),
      frame('tool.call.generated', { ...toolWithoutTitle, arguments: { secret: 'x' } }),
      frame('tool.call.generated', toolCallGenerated({ title: '标'.repeat(41) })),
      frame('tool.call.generated', toolCallGenerated({ title: '两行\n标题' })),
      frame('tool.call.generated', toolCallGenerated({ title: '   ' })),
      frame('tool.call.generated', toolCallGenerated({ title: '标\u202e题' })),
      frame('tool.call.generated', toolCallGenerated({ title: '标\u200b题' })),
      frame('ui.highlight.issued', highlightWithoutAttempt),
      frame('ui.highlight.issued', highlightIssued({ target: 'Latest' })),
      frame('ui.toast.issued', toastIssued({ text: '两行\n提示' })),
      frame('ui.toast.issued', toastIssued({ text: ` ${'x'.repeat(200)}` })),
      frame('ui.toast.issued', toastIssued({ text: '提示\u202e' })),
      frame('ui.toast.issued', toastIssued({ text: '\u200b提示' })),
      frame('ui.toast.issued', toastIssued({ text: 'x'.repeat(201) })),
      frame('ui.toast.issued', toastIssued({ text: '   ' })),
      frame('ui.toast.issued', { ...toastIssued(), probe: true }),
      frame('ui.toast.issued', undefined, undefined, '{bad'),
    ]
    const stream = [frame('run-event', e1, 1), ...badChunks, frame('message.delta', deltaFrame('仍然送达')), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const diagnostics: Array<{ code: string; event: string; reason: string }> = []
    const deltas: string[] = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined
    let cursorAtDelta: number | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onDelta: (frameValue) => {
        if (cursorAtDelta === undefined) cursorAtDelta = handle?.cursor
        deltas.push(deltaText(frameValue))
      },
      onEvent: (event) => events.push(event.seq),
    })

    expect(diagnostics).toHaveLength(badChunks.length)
    expect(diagnostics.every((item) => item.code === 'invalid_transient_frame')).toBe(true)
    expect(new Set(diagnostics.map((item) => item.event))).toEqual(new Set(['message.delta', 'tool.call.generated', 'ui.highlight.issued', 'ui.toast.issued']))
    expect(diagnostics.every((item) => item.reason.length > 0)).toBe(true)
    expect(deltas).toEqual(['仍然送达'])
    expect(cursorAtDelta).toBe(1)
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
  })

  it('keeps the persistent stream alive when the diagnostic callback throws', async () => {
    const stream = [frame('ui.toast.issued', toastIssued({ text: '' })), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: number[] = []

    await expect(
      client.subscribeEvents(RUN_ID, {
        onDiagnostic: () => {
          throw new Error('diagnostic observer failed')
        },
        onEvent: (event) => events.push(event.seq),
      })
    ).resolves.toBeUndefined()
    expect(events).toEqual([2])
  })

  it('resets before every connection and exposes stream-ready only after a strict valid control', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const badControls = [
      frame('stream-ready', { ...streamReady(), extra: true }),
      frame('stream-ready', streamReady(), 9),
      `retry: 500\nevent: stream-ready\ndata: ${JSON.stringify(streamReady())}\n\n`,
      frame('stream-ready', undefined, undefined, '{bad'),
      frame('stream-ready', streamReady('run_other')),
      'event: stream-ready\ndata:\n\n',
    ]
    const first = [frame('stream-ready', streamReady()), ...badControls, frame('run-event', e1, 1)].join('')
    const second = [frame('stream-ready', streamReady()), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([first]))
      .mockResolvedValueOnce(sseResponse([second]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const order: string[] = []
    const diagnostics: Array<{ code: string; event: string }> = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onStreamReset: () => order.push('reset'),
      onStreamReady: () => order.push('ready'),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onEvent: (event) => events.push(event.seq),
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(order).toEqual(['reset', 'ready', 'reset', 'ready'])
    expect(diagnostics).toHaveLength(badControls.length)
    expect(diagnostics.every((item) => item.code === 'invalid_stream_control' && item.event === 'stream-ready')).toBe(true)
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).get('last-event-id')).toBeNull()
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('last-event-id')).toBe('1')
  })

  it('ignores unknown SSE event names without parsing, diagnosing, or moving the cursor', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const stream = [
      frame('future.event', undefined, undefined, 'not-json'),
      frame('ui.navigate.issued', { operationId: 'op_nav', route: '/alarm' }),
      frame('ui.navigate', { target: '/legacy' }, 3),
      frame('run-event', e1, 1),
      frame('run-event', RUN_FINISHED, 2),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const diagnostics: unknown[] = []
    const deltas: unknown[] = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onDelta: (frameValue) => deltas.push(frameValue),
      onEvent: (event) => events.push(event.seq),
    })

    expect(diagnostics).toEqual([])
    expect(deltas).toEqual([])
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
  })

  it('delivers persistent ui.navigate.issued and message toolCalls references without reclassifying them as transient', async () => {
    const nav = persistent(1, 'ui.navigate.issued', {
      operationId: 'op_nav',
      toolCallId: 'call_1',
      route: '/alarm',
      query: { page: 2 },
    })
    const completed = persistent(2, 'message.completed', {
      entryId: 'entry_1',
      messageId: 'msg_1',
      text: '完成',
      toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1' }],
    })
    const finished = persistent(3, 'run.finished', { status: 'completed', answer: '完成' })
    const stream = [frame('stream-ready', streamReady()), frame('run-event', nav, 1), frame('run-event', completed, 2), frame('run-event', finished, 3)].join(
      ''
    )
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: RunEventEnvelope[] = []
    const deltas: unknown[] = []
    let handle: { readonly cursor: number } | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onDelta: (frameValue) => deltas.push(frameValue),
      onEvent: (event) => events.push(event),
    })

    expect(deltas).toEqual([])
    expect(events.map((event) => [event.seq, event.type])).toEqual([
      [1, 'ui.navigate.issued'],
      [2, 'message.completed'],
      [3, 'run.finished'],
    ])
    expect(events[0]?.payload).toEqual({ operationId: 'op_nav', toolCallId: 'call_1', route: '/alarm', query: { page: 2 } })
    expect(events[1]?.payload).toEqual({
      entryId: 'entry_1',
      messageId: 'msg_1',
      text: '完成',
      toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1' }],
    })
    expect(handle?.cursor).toBe(3)
  })
})
