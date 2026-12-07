export type {
  CancelOutcome,
  ConfirmationRequestView,
  ConfirmationSession,
  ConfirmationWiring,
  DecideOutcome,
  DecideResult,
  RunHubLogger,
  RunHubOptions,
  RunOwner,
  RunStartOptions,
  RunSubscription,
  RunTask,
} from './contracts.js'
export { RunHub } from './hub.js'
export type { ReconcileReport } from './reconcile.js'
// 终态判定是纯函数，住在 `run/terminal.ts`；从 `agent-runner.ts` 挪走时这里必须同时转出，
// 否则服务器包根的公开面会少两个值（`apps/server/src/index.ts` 的 `export *` 依赖这条链）。
export { resolveRunStatus, resolveTerminalOutcome } from './terminal.js'
export type { TerminalInput, TerminalOutcome } from './terminal.js'
