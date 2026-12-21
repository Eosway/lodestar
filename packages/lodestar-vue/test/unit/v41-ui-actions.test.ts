import { describe, expect, it, vi } from 'vitest'

import { useLodestarTaskRun, type UiHighlightIssuedView } from '../../src/index.js'

import { makeClient } from '../support/unit/support.js'

import { controlStreams, highlightFrame, navigateEvent, toastFrame } from '../support/unit/v41.js'

describe('v41 live UI callbacks', () => {
  it('gates navigation on stream-ready and emits live navigation once per operationId across reconnects', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const navigates: string[] = []
    const task = useLodestarTaskRun(mock.client, { onNavigate: (view) => navigates.push(view.operationId) })
    await task.attachRun('run-1')

    streams.emit('run-1', navigateEvent(1, 'op_nav_1'))
    expect(navigates).toEqual([])
    expect(task.lastEventSeq.value).toBe(1)

    streams.reset('run-1')
    streams.emit('run-1', navigateEvent(2, 'op_nav_2'))
    expect(navigates).toEqual([])

    streams.ready('run-1')
    streams.emit('run-1', navigateEvent(3, 'op_nav_2'))
    streams.emit('run-1', navigateEvent(4, 'op_nav_2'))
    streams.emit('run-1', navigateEvent(5, 'op_nav_3'))
    expect(navigates).toEqual(['op_nav_2', 'op_nav_3'])

    streams.reset('run-1')
    streams.emit('run-1', navigateEvent(6, 'op_nav_4'))
    expect(navigates).toEqual(['op_nav_2', 'op_nav_3'])
    streams.ready('run-1')
    streams.emit('run-1', navigateEvent(7, 'op_nav_4'))
    streams.emit('run-1', navigateEvent(8, 'op_nav_4'))
    expect(navigates).toEqual(['op_nav_2', 'op_nav_3', 'op_nav_4'])
  })

  it('delivers highlight and toast only from transient frames once per operationId and isolates callback failures', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const onNavigate = vi.fn()
    const onHighlight = vi.fn((view: UiHighlightIssuedView) => {
      if (view.operationId === 'op_h1') throw new Error('application callback failed')
    })
    const onToast = vi.fn()
    const task = useLodestarTaskRun(mock.client, { onNavigate, onHighlight, onToast })
    await task.attachRun('run-1')

    streams.delta('run-1', highlightFrame('op_h1'))
    streams.delta('run-1', highlightFrame('op_h1'))
    expect(onHighlight).toHaveBeenCalledTimes(1)

    streams.delta('run-1', highlightFrame('op_h2'))
    expect(onHighlight).toHaveBeenCalledTimes(2)

    streams.delta('run-1', toastFrame('op_h1', '已保存'))
    streams.delta('run-1', toastFrame('op_h1', '已保存'))
    streams.delta('run-1', toastFrame('op_t2', '已刷新'))
    expect(onToast).toHaveBeenCalledTimes(2)
    expect(onToast.mock.calls[0]?.[0]).toMatchObject({ operationId: 'op_h1', text: '已保存' })
    expect(onToast.mock.calls[1]?.[0]).toMatchObject({ operationId: 'op_t2', text: '已刷新' })
    expect(onNavigate).not.toHaveBeenCalled()
    expect(task.error.value).toBeUndefined()
  })
})
