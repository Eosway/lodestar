import { defineComponent, h, type PropType } from 'vue'

import type { LodestarToolState } from '../src/types.js'

/**
 * 显示层的状态文案。`unknown` 是「我们不知道」，不是失败：写清「状态未知」而不是画成红叉，
 * 避免一次成功收口因为一张没等到 `tool.end` 的卡看起来像出事了。
 */
const STATUS_LABELS: Record<LodestarToolState['status'], string> = {
  running: '执行中',
  ok: '已完成',
  error: '失败',
  cancelled: '已取消',
  unknown: '状态未知',
}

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
          h('span', { class: 'lodestar-tool-card-status' }, STATUS_LABELS[props.tool.status] ?? props.tool.status),
        ]),
        props.tool.elapsedMs === undefined ? null : h('div', { class: 'lodestar-tool-card-elapsed' }, `${props.tool.elapsedMs}ms`),
      ])
  },
})
