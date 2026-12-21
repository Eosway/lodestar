import { describe, expect, it, vi } from 'vitest'

import type { CreateRunRequest, RunSnapshot } from '../../src/index.js'
import { LodestarError, createLodestarClient } from '../../src/index.js'

import {
  CONVERSATION_ID,
  RUN_FINISHED,
  RUN_ID,
  T0,
  T1,
  decisionView,
  deltaFrame,
  frame,
  headersOf,
  inputSubmission,
  json,
  persistent,
  runView,
  snapshot,
  sseResponse,
} from '../support/unit/client-fixtures.js'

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

  it('forwards the caller AbortSignal and maps caller cancellation to ABORTED', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | null | undefined
    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          seenSignal = init?.signal
          const signal = init?.signal
          if (!signal) {
            reject(new Error('request did not receive an abort signal'))
            return
          }
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const pending = client.getRun(RUN_ID, { signal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error
    )
    await vi.waitFor(() => expect(seenSignal).toBeDefined())
    expect(seenSignal).toBe(controller.signal)
    expect(seenSignal?.aborted).toBe(false)

    controller.abort()
    const caught = await pending
    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code: 'ABORTED' })
    expect(seenSignal?.aborted).toBe(true)
  })

  it('maps a request timeout to NETWORK_ERROR rather than caller ABORTED', async () => {
    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (!signal) {
            reject(new Error('request did not receive an abort signal'))
            return
          }
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const caught = await client.getRun(RUN_ID, { timeoutMs: 20 }).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code: 'NETWORK_ERROR' })
  })

  it('lets caller cancellation win when a timeout budget is also configured', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | null | undefined
    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          seenSignal = init?.signal
          const signal = init?.signal
          if (!signal) {
            reject(new Error('request did not receive an abort signal'))
            return
          }
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const pending = client.getRun(RUN_ID, { signal: controller.signal, timeoutMs: 5000 }).then(
      () => undefined,
      (error: unknown) => error
    )
    await vi.waitFor(() => expect(seenSignal).toBeDefined())
    expect(seenSignal?.aborted).toBe(false)

    controller.abort()
    const caught = await pending
    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code: 'ABORTED' })
    expect(seenSignal?.aborted).toBe(true)
  })
})
