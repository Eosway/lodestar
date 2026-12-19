// @internal 宿主执行缝（decision 67 白名单）：不进 spec/client/vue 公开 DTO。
export type { RuntimeContext, StepCounter, ToolCall, ToolRunResult } from './contracts.js'
export { runTool } from './run.js'
export type { UiCommand, UiCommandDraft, UiCommandSink, UiCommandSinkResult, UiCommandSinkUnavailableReason, UiToolKind } from './ui.js'
export { isUiCommand, isUiToolKind, UI_COMMAND_ISSUED_TEXT, UI_TOOL_KINDS } from './ui.js'
/**
 * 图表投影：资产声明了 `ui.chart` 时，`runTool` 用它在 `tool.end` 里带一份有界数据。
 *
 * 导出是因为它是「读这份投影」的唯一口径：面板之外的消费者（例如桌面端）要与内核算出同一张图，
 * 只能调同一个函数，而不是各抄一份路径解析。
 */
export { CHART_MAX_BYTES, CHART_MAX_POINTS, CHART_MAX_POINT_CHARS, CHART_MAX_SERIES, chartHintOf, projectChart } from './chart.js'
