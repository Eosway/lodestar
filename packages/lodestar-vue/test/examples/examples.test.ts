import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { LodestarComposer } from '../../examples/composer.js'
import { LodestarMessageList } from '../../examples/message-list.js'
import type { LodestarToolState } from '../../src/index.js'

const tool: LodestarToolState = { id: 'tool-1', operationId: 'tool-1', toolName: 'alarm.query', status: 'succeeded', elapsedMs: 12 }

describe('example components', () => {
  it('Composer emits a non-empty submission and clears its input', async () => {
    const wrapper = mount(LodestarComposer)
    await wrapper.find('textarea').setValue('查报警')
    await wrapper.find('form').trigger('submit')

    expect(wrapper.emitted('submit')).toEqual([['查报警']])
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('')
  })

  it('MessageList renders pending, streaming, and busy state distinctly from idle state', () => {
    const wrapper = mount(LodestarMessageList, {
      props: {
        messages: [{ id: 'user-1', role: 'user' as const, text: '查报警', pending: true }],
        streamingMessages: [{ messageId: 'msg-9', runId: 'run-1', text: '正在汇总' }],
        tools: [tool],
      },
    })

    expect(wrapper.attributes('aria-busy')).toBe('true')
    expect(wrapper.find('[data-pending="true"]').text()).toContain('查报警')
    expect(wrapper.find('[data-streaming-id="msg-9"]').text()).toContain('正在汇总')
    expect(wrapper.text()).toContain('alarm.query')
    const idle = mount(LodestarMessageList, { props: { messages: [], streamingMessages: [], tools: [] } })
    expect(idle.attributes('aria-busy')).toBe('false')
  })
})
