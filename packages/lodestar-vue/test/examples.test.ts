import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { LodestarComposer } from '../examples/composer.js'
import { LodestarMessageList } from '../examples/message-list.js'
import { LodestarToolCard } from '../examples/tool-card.js'

/**
 * 三个示例组件的回归：它们不在包根，也不再随包发布（`files: ["dist"]`），
 * 但仓库里仍要有人证明「照着写是能跑的」——示例烂掉比没有示例更坏。
 */
describe('Lodestar components in examples', () => {
  it('Composer clears after submitting non-empty input', async () => {
    const wrapper = mount(LodestarComposer)
    await wrapper.find('textarea').setValue('查报警')
    await wrapper.find('form').trigger('submit')

    expect(wrapper.emitted('submit')).toEqual([['查报警']])
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('')
  })

  it('ToolCard and MessageList render an unstyled structure', () => {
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

    // 状态未知不是失败：文案要中性，`data-status` 也不能被写成 error。
    const unknownWrapper = mount(LodestarToolCard, { props: { tool: { ...tool, status: 'unknown' as const } } })
    expect(unknownWrapper.text()).toContain('状态未知')
    expect(unknownWrapper.attributes('data-status')).toBe('unknown')
  })
})
