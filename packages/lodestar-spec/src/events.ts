import type { UiChartKind } from './ui.js'

/**
 * 保留的事件载荷类型：图表投影。
 *
 * 页面跳转指令已改为 `ui.navigate.issued`（payload 见 `run.ts` 的 `UiNavigateIssuedView`）。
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
