import { defineComponent, h, type PropType } from 'vue'

import { LodestarToolCard } from './tool-card.js'
import type { LodestarMessage, LodestarToolState } from './types.js'

export const LodestarMessageList = defineComponent({
  name: 'LodestarMessageList',
  props: {
    messages: { type: Array as PropType<LodestarMessage[]>, default: () => [] },
    tools: { type: Array as PropType<LodestarToolState[]>, default: () => [] },
  },
  setup(props, { slots }) {
    return () =>
      h('div', { class: 'lodestar-message-list' }, [
        ...props.messages.map((message) =>
          h('div', { class: ['lodestar-message', `lodestar-message-${message.role}`], key: message.id }, [
            h('div', { class: 'lodestar-message-text' }, message.text),
          ])
        ),
        ...props.tools.map((tool) =>
          h('div', { class: 'lodestar-tool-item', key: tool.id }, slots.tool ? slots.tool({ tool }) : [h(LodestarToolCard, { tool })])
        ),
      ])
  },
})
