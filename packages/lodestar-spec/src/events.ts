import type { UiChartKind } from './ui.js'

/**
 * 保留的事件载荷类型：图表投影与页面跳转指令。
 *
 * 旧 v1 SSE 事件协议/信封已随 W5d 退场；事件契约见 `run.ts` 的 `RunEvent`。
 */

export interface ToolChartPayload {
  readonly kind: UiChartKind
  readonly title?: string
  readonly x: readonly (string | number)[]
  readonly series: readonly { readonly name: string; readonly y: readonly (number | null)[] }[]
  readonly xLabel?: string
  readonly yLabel?: string
  readonly truncated?: true
}

/** 页面跳转指令；由前端执行，运行时只下发。 */
export interface UiNavigatePayload {
  toolCallId: string
  route: string
  query?: Record<string, string | number>
}
