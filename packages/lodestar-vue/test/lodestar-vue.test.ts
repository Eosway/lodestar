import type { LodestarClient } from '@eosway/lodestar-client'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

import { LodestarComposer, LodestarMessageList, LodestarToolCard, useLodestarRun } from '../src/index.js'

function envelope(seq: number, type: SseEnvelope['type'], payload: unknown): SseEnvelope {
  return { v: 1, seq, runId: 'run-1', type, at: '2026-11-30T00:00:00.000Z', payload }
}

describe('useLodestarRun', () => {
  it('创建 run 并合并消息、工具与导航事件', async () => {
    const onNavigate = vi.fn()
    const events = [
      envelope(1, 'message.delta', { text: '你' }),
      envelope(2, 'message.delta', { text: '好' }),
      envelope(3, 'tool.start', { toolName: 'alarm.query', kind: 'business.query' }),
      envelope(4, 'tool.end', { toolName: 'alarm.query', ok: true, elapsedMs: 12, resultSummary: '3 条' }),
      envelope(5, 'ui.navigate', { route: 'alarm-detail', params: { id: 'A1' } }),
      envelope(6, 'run.end', { status: 'completed' }),
    ]
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        for (const event of events) options.onEvent(event)
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onNavigate }))!
    await run.start('查报警')

    expect(run.status.value).toBe('completed')
    expect(run.messages.value.map((message) => message.text)).toEqual(['查报警', '你好'])
    expect(run.tools.value).toMatchObject([{ name: 'alarm.query', status: 'ok', elapsedMs: 12, resultSummary: '3 条' }])
    expect(run.lastEventId.value).toBe('6')
    expect(onNavigate).toHaveBeenCalledWith({ route: 'alarm-detail', params: { id: 'A1' } })
    scope.stop()
  })
})

describe('Lodestar components', () => {
  it('Composer 提交非空输入后清空', async () => {
    const wrapper = mount(LodestarComposer)
    await wrapper.find('textarea').setValue('查报警')
    await wrapper.find('form').trigger('submit')

    expect(wrapper.emitted('submit')).toEqual([['查报警']])
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('')
  })

  it('ToolCard 与 MessageList 渲染无样式结构', () => {
    const tool = { id: 'tool-1', name: 'alarm.query', status: 'ok' as const, elapsedMs: 12 }
    const toolWrapper = mount(LodestarToolCard, { props: { tool } })
    expect(toolWrapper.text()).toContain('alarm.query')
    expect(toolWrapper.text()).toContain('12ms')

    const listWrapper = mount(LodestarMessageList, {
      props: {
        messages: [
          { id: 'user-1', role: 'user' as const, text: '查报警' },
          { id: 'assistant-1', role: 'assistant' as const, text: '共 3 条' },
        ],
        tools: [tool],
      },
    })
    expect(listWrapper.text()).toContain('查报警')
    expect(listWrapper.text()).toContain('共 3 条')
    expect(listWrapper.text()).toContain('alarm.query')
  })
})
