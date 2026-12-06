import { defineComponent, h, type PropType } from 'vue'

import { LodestarToolCard } from './tool-card.js'
import type { LodestarMessage, LodestarToolState } from '../src/types.js'

export const LodestarMessageList = defineComponent({
  name: 'LodestarMessageList',
  props: {
    messages: { type: Array as PropType<LodestarMessage[]>, default: () => [] },
    tools: { type: Array as PropType<LodestarToolState[]>, default: () => [] },
  },
  setup(props, { slots }) {
    return () =>
      h(
        'div',
        {
          class: 'lodestar-message-list',
          role: 'log',
          'aria-live': 'polite',
          'aria-busy': props.messages.some((message) => message.streaming === true),
        },
        [
          ...props.messages.map((message) =>
            h('div', { class: ['lodestar-message', `lodestar-message-${message.role}`], key: message.id }, [
              h('div', { class: 'lodestar-message-text' }, message.text),
            ])
          ),
          ...props.tools.map((tool) =>
            h('div', { class: 'lodestar-tool-item', key: tool.id }, slots.tool ? slots.tool({ tool }) : [h(LodestarToolCard, { tool })])
          ),
        ]
      )
  },
})
