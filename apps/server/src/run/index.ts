export type { CancelOutcome, RunHubLogger, RunHubOptions, RunOwner, RunStartOptions, RunSubscription, RunTask } from './contracts.js'
export { RunHub } from './hub.js'
// 会话标题的三条规则（默认形态 / 判定 / 截取）与 hub 一起住在 `run/hub.ts`：
// `http/routes-conversations.ts` 铸默认标题、hub 首轮输入改标题，两边必须是同一份。
export { conversationTitleFromInput, defaultConversationTitle, isDefaultConversationTitle } from './hub.js'
export type { ReconcileReport } from './reconcile.js'
// 终态判定是纯函数，住在 `run/terminal.ts`；从 `agent-runner.ts` 挪走时这里必须同时转出，
// 否则服务器包根的公开面会少两个值（`apps/server/src/index.ts` 的 `export *` 依赖这条链）。
export { resolveRunStatus, resolveTerminalOutcome } from './terminal.js'
export type { TerminalInput, TerminalOutcome } from './terminal.js'
