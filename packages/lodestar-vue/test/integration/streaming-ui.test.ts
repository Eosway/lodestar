import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import { createLodestarClient } from '@eosway/lodestar-client'
import type { RunSnapshot } from '@eosway/lodestar-spec'

import { useLodestarTaskRun } from '../../src/index.js'

import { T0, entriesPage, runSnapshot, runView } from '../support/unit/support.js'

import { deferred } from '../support/unit/task-harness.js'

const sseFrame = (event: string, data: unknown, id?: number): string =>
  `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

describe('real SSE UI action delivery', () => {
  it('delivers live UI actions once after stream-ready and isolates callback failures', async () => {
    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next
      },
    })
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })
    const snapshotGate = deferred<RunSnapshot>()
    vi.spyOn(client, 'getSnapshot').mockImplementation(() => snapshotGate.promise)
    vi.spyOn(client, 'listConversationItems').mockResolvedValue(entriesPage([]))
    const navigates: string[] = []
    const highlights: string[] = []
    const toasts: string[] = []
    const task = useLodestarTaskRun(client, {
      onNavigate: (view) => navigates.push(view.operationId),
      onHighlight: (view) => {
        highlights.push(view.operationId)
        throw new Error('application callback failed')
      },
      onToast: (view) => toasts.push(view.operationId),
    })
    const push = (chunk: string) => controller.enqueue(encoder.encode(chunk))
    const nav = (seq: number, operationId: string) =>
      sseFrame('run-event', { v: 2, seq, runId: 'run_1', type: 'ui.navigate.issued', at: T0, payload: { operationId, route: '/devices' } }, seq)

    const attaching = task.attachRun('run_1')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    push(nav(1, 'op_nav_live'))
    push(sseFrame('stream-ready', { v: 2, type: 'stream-ready', runId: 'run_1', throughSeq: 1, terminal: false }))
    push(nav(2, 'op_nav_live'))
    await flushPromises()
    expect(navigates).toEqual([])

    snapshotGate.resolve(runSnapshot({ run: runView({ id: 'run_1', status: 'running', waitingCount: 0 }) }))
    await attaching
    await flushPromises()
    expect(navigates).toEqual(['op_nav_live'])
    expect(task.lastEventSeq.value).toBe(2)

    push(nav(3, 'op_nav_live'))
    await flushPromises()
    expect(navigates).toEqual(['op_nav_live'])
    const toast = (operationId: string, text: string) =>
      sseFrame('ui.toast.issued', { v: 2, type: 'ui.toast.issued', runId: 'run_1', attemptId: 'attempt_1', operationId, text })
    push(toast('op_toast_1', '已保存'))
    push(toast('op_toast_1', '已保存'))
    push(
      sseFrame('ui.highlight.issued', {
        v: 2,
        type: 'ui.highlight.issued',
        runId: 'run_1',
        attemptId: 'attempt_1',
        operationId: 'op_hl_1',
        target: 'latest-answer',
      })
    )
    push(toast('op_toast_1', '已保存'))
    await vi.waitFor(() => expect(toasts).toEqual(['op_toast_1']))
    await vi.waitFor(() => expect(highlights).toEqual(['op_hl_1']))
    expect(navigates).toEqual(['op_nav_live'])
    expect(task.error.value).toBeUndefined()

    controller.close()
    await flushPromises()
  })
})
