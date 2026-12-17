import { defineComponent, h, type PropType } from 'vue'

import { LodestarToolCard } from './tool-card.js'
import type { LodestarMessage, LodestarStreamingMessage, LodestarToolState } from '../src/types.js'

export const LodestarMessageList = defineComponent({
  name: 'LodestarMessageList',
  props: {
    messages: { type: Array as PropType<LodestarMessage[]>, default: () => [] },
    streamingMessages: { type: Array as PropType<LodestarStreamingMessage[]>, default: () => [] },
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
          'aria-busy': props.streamingMessages.length > 0,
        },
        [
          ...props.messages.map((message) =>
            h(
              'div',
              {
                class: ['lodestar-message', `lodestar-message-${message.role}`],
                'data-message-id': message.id,
                'data-pending': message.pending === true ? 'true' : undefined,
              },
              [h('div', { class: 'lodestar-message-text' }, message.text)]
            )
          ),
          ...props.streamingMessages.map((message) =>
            h('div', { class: 'lodestar-message lodestar-message-assistant lodestar-message-streaming', 'data-streaming-id': message.messageId }, [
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
