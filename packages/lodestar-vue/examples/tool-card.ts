import { defineComponent, h, type PropType } from 'vue'

import type { LodestarToolState } from '../src/types.js'

/**
 * 显示层的状态文案。`unknown` 是「我们不知道」，不是失败：写清「状态未知」而不是画成红叉，
 * 未解决的 unknown 操作不得伪装为普通失败工具结果。
 */
const STATUS_LABELS: Record<LodestarToolState['status'], string> = {
  awaiting_input: '等待补充参数',
  awaiting_approval: '等待批准',
  ready: '待执行',
  dispatching: '执行中',
  succeeded: '已完成',
  failed: '失败',
  rejected: '已拒绝',
  expired: '已过期',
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
          h('span', { class: 'lodestar-tool-card-name' }, props.tool.toolName),
          h('span', { class: 'lodestar-tool-card-status' }, STATUS_LABELS[props.tool.status] ?? props.tool.status),
        ]),
        props.tool.summary === undefined ? null : h('div', { class: 'lodestar-tool-card-summary' }, props.tool.summary),
        props.tool.resultText === undefined ? null : h('div', { class: 'lodestar-tool-card-result' }, props.tool.resultText),
        props.tool.elapsedMs === undefined ? null : h('div', { class: 'lodestar-tool-card-elapsed' }, `${props.tool.elapsedMs}ms`),
      ])
  },
})
