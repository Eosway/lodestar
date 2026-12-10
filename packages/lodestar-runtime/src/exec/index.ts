export type {
  ApprovalDraft,
  ApprovalRequester,
  ConfirmationReply,
  ConfirmationGate,
  ConfirmationRequest,
  RuntimeContext,
  RuntimeTask,
  StepCounter,
  ToolCall,
  ToolCallRecorder,
  ToolResultRecorder,
  ToolRunResult,
} from './contracts.js'
export { runTool } from './run.js'
export { DEFAULT_CONFIRMATION_WAIT_MS } from './contracts.js'
/**
 * 图表投影：资产声明了 `ui.chart` 时，`runTool` 用它在 `tool.end` 里带一份有界数据。
 *
 * 导出是因为它是「读这份投影」的唯一口径：面板之外的消费者（例如桌面端）要与内核算出同一张图，
 * 只能调同一个函数，而不是各抄一份路径解析。
 */
export { CHART_MAX_POINTS, chartHintOf, projectChart } from './chart.js'
