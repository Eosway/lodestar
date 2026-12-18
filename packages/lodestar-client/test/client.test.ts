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
} from '../src/index.js'
import { LodestarError, createLodestarClient } from '../src/index.js'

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

  it('uses N3 InputSubmissionView, keeps validation details, and rejects idempotency conflicts as errors', async () => {
    const receipt = inputSubmission({ operationStatus: 'awaiting_input', missing: ['params.host'], validationErrors: ['host required'] })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ ...receipt, runId: 'run_new_should_be_dropped', resumedRunId: 'run_new_should_be_dropped' }, 201))
      .mockResolvedValueOnce(json({ error: 'idempotency_key_conflict' }, 409))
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
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/waits/wait_input/input`)
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST')
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({ inputVersion: 2, values: { host: '10.0.0.1' } })
    expect(headersOf(fetchMock.mock.calls[0][1] as RequestInit).get('idempotency-key')).toBe('idem-input')

    const conflict = await client.submitForm(RUN_ID, 'wait_input', { inputVersion: 2, values: { host: '10.0.0.2' }, idempotencyKey: 'idem-input' }).then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(conflict).toBeInstanceOf(LodestarError)
    expect(conflict).toMatchObject({ code: 'idempotency_key_conflict', status: 409 })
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
        deltas.push(delta.text)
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

    await client.subscribeEvents(RUN_ID, { onDelta: (delta) => deltas.push(delta.text), onEvent: () => {} })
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
      onDelta: (delta) => deltas.push(delta.text),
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
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([badShape]))
      .mockResolvedValueOnce(sseResponse([mismatched]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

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
