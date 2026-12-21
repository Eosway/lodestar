import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { LodestarComposer } from '../../examples/composer.js'
import { LodestarMessageList } from '../../examples/message-list.js'
import { LodestarToolCard } from '../../examples/tool-card.js'
import type { LodestarToolState } from '../../src/index.js'

const tool: LodestarToolState = {
  id: 'tool-1',
  operationId: 'tool-1',
  toolName: 'alarm.query',
  status: 'succeeded',
  elapsedMs: 12,
}

describe('Lodestar components in examples', () => {
  it('Composer clears after submitting non-empty input', async () => {
    const wrapper = mount(LodestarComposer)
    await wrapper.find('textarea').setValue('查报警')
    await wrapper.find('form').trigger('submit')

    expect(wrapper.emitted('submit')).toEqual([['查报警']])
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('')
  })

  it('MessageList separates persisted messages from transient streaming bubbles', () => {
    const wrapper = mount(LodestarMessageList, {
      props: {
        messages: [{ id: 'user-1', role: 'user' as const, text: '查报警', pending: true }],
        streamingMessages: [{ messageId: 'msg-9', runId: 'run-1', text: '正在汇总' }],
        tools: [tool],
      },
    })

    expect(wrapper.text()).toContain('查报警')
    expect(wrapper.text()).toContain('正在汇总')
    expect(wrapper.text()).toContain('alarm.query')
    expect(wrapper.attributes('aria-busy')).toBe('true')
    expect(wrapper.find('[data-pending="true"]').text()).toContain('查报警')
    expect(wrapper.find('[data-streaming-id="msg-9"]').text()).toContain('正在汇总')

    const idle = mount(LodestarMessageList, { props: { messages: [], streamingMessages: [], tools: [] } })
    expect(idle.attributes('aria-busy')).toBe('false')
  })

  it.each([
    ['awaiting_input', '等待补充参数'],
    ['awaiting_approval', '等待批准'],
    ['ready', '待执行'],
    ['dispatching', '执行中'],
    ['succeeded', '已完成'],
    ['failed', '失败'],
    ['rejected', '已拒绝'],
    ['expired', '已过期'],
    ['cancelled', '已取消'],
    ['unknown', '状态未知'],
  ] as const)('ToolCard renders neutral labels for %s', (status, label) => {
    const wrapper = mount(LodestarToolCard, { props: { tool: { ...tool, status } } })
    expect(wrapper.text()).toContain('alarm.query')
    expect(wrapper.text()).toContain(label)
    expect(wrapper.attributes('data-status')).toBe(status)
  })

  it('ToolCard renders unknown as neutral uncertainty rather than a failed result', () => {
    const wrapper = mount(LodestarToolCard, { props: { tool: { ...tool, status: 'unknown', resultText: '未确认是否执行' } } })
    expect(wrapper.text()).toContain('状态未知')
    expect(wrapper.text()).toContain('未确认是否执行')
    expect(wrapper.attributes('data-status')).toBe('unknown')
    expect(wrapper.find('.lodestar-tool-card-status').text()).not.toContain('失败')
  })
})
