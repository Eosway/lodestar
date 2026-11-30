import { defineComponent, h, type PropType } from 'vue'

import type { LodestarToolState } from './types.js'

export const LodestarToolCard = defineComponent({
  name: 'LodestarToolCard',
  props: {
    tool: { type: Object as PropType<LodestarToolState>, required: true },
  },
  setup(props) {
    return () =>
      h('div', { class: 'lodestar-tool-card', 'data-status': props.tool.status }, [
        h('div', { class: 'lodestar-tool-card-header' }, [
          h('span', { class: 'lodestar-tool-card-name' }, props.tool.name),
          h('span', { class: 'lodestar-tool-card-status' }, props.tool.status),
        ]),
        props.tool.elapsedMs === undefined ? null : h('div', { class: 'lodestar-tool-card-elapsed' }, `${props.tool.elapsedMs}ms`),
        props.tool.resultSummary ? h('div', { class: 'lodestar-tool-card-result' }, props.tool.resultSummary) : null,
      ])
  },
})
