# @eosway/lodestar-vue

Vue 3 headless 绑定：只提供 `useLodestarTaskRun` 组合函数与类型面，不提供渲染组件，也不绑定 Pinia、Router、业务 store 或组件库。仓库内 `examples/` 是复制用的最小源码示例，不随包发布（`files: ["dist"]`）。

> 口径：本文件对齐当前主仓 v41-bindings-core 绑定面（0.4.1 开发线）。**完整面板接入用法仍留到后续 v0.4.1 文档**，本版只记录已落地的公开 API、状态语义与迁移边界；不要参考旧版 README 的 `LodestarRunStatus` / `pendingApproval` / `terminal` 示例。

## 公开面

- 根入口只导出 `useLodestarTaskRun` 与下列 Vue 专属类型，不再代转出任何 SDK 运行时或 SDK 专属类型。SDK 运行时/客户端专属类型从 `@eosway/lodestar-client` 根导入，wire DTO 与身份头编解码从 `@eosway/lodestar-spec` 导入。
- 本包自有类型（11 个）：`AttachRunOptions`、`LodestarMessage`、`LodestarPendingToolCall`、`LodestarStreamingMessage`、`LodestarToolState`、`LodestarUiError`、`RestoreConversationOptions`、`StartRunOptions`、`SubmitFormOptions`、`UseLodestarTaskRun`、`UseLodestarTaskRunOptions`。
- `@eosway/lodestar-client/contract` 子路径已移除；`RunStatus` / `RunTerminalStatus`、`ApprovalWaitView`、`DecisionView`、`InputSubmissionView`、`Ui*IssuedView` 与 `InvalidWaitInputDetails` / `TransientDeltaFrame` 等 wire 类型从 `@eosway/lodestar-spec` 直接导入，不在本包重复定义或再导出。`RunStatus` / `RunTerminalStatus` 直接取自 spec。
- `useLodestarTaskRun(client: LodestarClient, options?: UseLodestarTaskRunOptions): UseLodestarTaskRun`；`UseLodestarTaskRunOptions` 为 `onNavigate?: (view: UiNavigateIssuedView) => void`、`onHighlight?: (view: UiHighlightIssuedView) => void`、`onToast?: (view: UiToastIssuedView) => void`。

### 返回状态

| 字段                                     | 类型                                                                                   | 来源与约束                                                                                                        |
| ---------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `client`                                 | `LodestarClient`                                                                       | 构造时传入的 client                                                                                               |
| `status`                                 | `ComputedRef<RunStatus \| undefined>`                                                  | 只取六态；`undefined` 表示尚未接入任何 run，不是第七态                                                            |
| `terminalStatus`                         | `ComputedRef<RunTerminalStatus \| undefined>`                                          | 仅 `completed` / `failed` / `cancelled`，由 `isRunTerminal(status)` 推导                                          |
| `isTerminal`                             | `ComputedRef<boolean>`                                                                 | `terminalStatus !== undefined`                                                                                    |
| `run`                                    | `ShallowRef<RunView \| undefined>`                                                     | 服务端 `RunView`（N4/N5/N6 更新）                                                                                 |
| `runId` / `conversationId`               | `Ref<string \| undefined>`                                                             | 会话 id 只使用服务端 N7 返回的不透明 id，本包不生成                                                               |
| `cancelling`                             | `ComputedRef<boolean>`                                                                 | `run.cancelRequestedAt !== undefined && status !== undefined && !isRunTerminal(status)`；不是第七个 `RunStatus`   |
| `failure`                                | `ComputedRef<RunFailure \| undefined>`                                                 | `run.failure`                                                                                                     |
| `lastEventSeq`                           | `ComputedRef<number>`                                                                  | `run.lastEventSeq ?? 0`，只随持久事件推进                                                                         |
| `messages`                               | `Ref<LodestarMessage[]>`                                                               | 只放持久消息：N9 条目与 `message.completed`（另有本地 `pending` 用户回显）                                        |
| `streamingMessages`                      | `ComputedRef<LodestarStreamingMessage[]>`                                              | 只放按 `messageId` 键控的瞬态 delta 气泡                                                                          |
| `tools`                                  | `ComputedRef<LodestarToolState[]>`                                                     | `operations`、`waits` 与 N9 `tool_result` 正文的合并视图                                                          |
| `pendingToolCalls`                       | `ComputedRef<LodestarPendingToolCall[]>`                                               | 只放 `tool.call.generated` 建立、尚未被同 `toolCallId` 的权威 Operation/历史接管的临时占位                        |
| `waits` / `approvalWaits` / `inputWaits` | `Ref<WaitView[]>` / `ComputedRef<ApprovalWaitView[]>` / `ComputedRef<InputWaitView[]>` | 来自 N1/N5 与 `wait.opened` / `wait.closed`                                                                       |
| `operations`                             | `Ref<OperationView[]>`                                                                 | 来自 N5 与 `operation.updated`；工具执行状态权威                                                                  |
| `decisions` / `submissions`              | `Ref<Record<string, DecisionView>>` / `Ref<Record<string, InputSubmissionView>>`       | 以 `waitId` 为键的 N2/N3 回执及事件回执                                                                           |
| `waitErrors`                             | `Ref<Record<string, LodestarUiError>>`                                                 | 以 `waitId` 为键的失败详情                                                                                        |
| `error`                                  | `Ref<LodestarUiError \| undefined>`                                                    | 最近一次操作/流失败；`LodestarUiError` 为 `{ code?: string; message: string; details?: InvalidWaitInputDetails }` |

### 返回方法

| 方法                  | 签名                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `start`               | `(input: string, options?: StartRunOptions) => Promise<void>`                                                                           |
| `attachRun`           | `(runId: string, options?: AttachRunOptions) => Promise<void>`                                                                          |
| `restoreConversation` | `(conversationId: string, options?: RestoreConversationOptions) => Promise<void>`                                                       |
| `newConversation`     | `() => Promise<string \| undefined>`                                                                                                    |
| `renameConversation`  | `(conversationId: string, title: string) => Promise<RenameConversationResponse \| undefined>`                                           |
| `archiveConversation` | `(conversationId: string, archived: boolean) => Promise<ArchiveConversationResponse \| undefined>`                                      |
| `decideApproval`      | `(waitId: string, decision: DecisionAction) => Promise<DecisionView \| undefined>`                                                      |
| `submitForm`          | `(waitId: string, values: Readonly<Record<string, unknown>>, options?: SubmitFormOptions) => Promise<InputSubmissionView \| undefined>` |
| `cancel`              | `() => Promise<CancelRunResponse \| undefined>`                                                                                         |
| `stop`                | `() => void`（只触发 `cancel()`，不伪造终态）                                                                                           |
| `reset`               | `() => void`（中止当前订阅并清空本地状态）                                                                                              |
| `reconcile`           | `() => Promise<void>`                                                                                                                   |

## 六态、终态与取消中

- `RunStatus` 只有六个值：`queued`、`running`、`waiting`、`completed`、`failed`、`cancelled`。`completed` / `failed` / `cancelled` 是终态；`queued` / `running` / `waiting` 都是非终态，等待中不得显示为完成。
- `status` 为 `undefined` 表示尚未接入 run；`terminalStatus` / `isTerminal` 只依据 `isRunTerminal(status)`。终态只来自持久事件 `run.finished` 的载荷或 `RunView.status`（N4 核对 / N5 快照）；不凭 `tool.start` / `tool.end`、delta 或本地超时猜终态。
- 收到 `run.finished` 后更新当前 run 的终态字段，并触发 N4 `getRun` 权威核对与 N9 同步；N4 返回终态时以 N4 的 `RunView` 为准，但不允许更旧的非终态 `RunView` 把已终态降回非终态。未收到终态就断流时只写 `error` 并触发核对，不把 run 判为 `failed`。
- **取消中**由 `cancelling` 布尔值表达：`cancel()` 成功（N8）后只把 `CancelRunResponse.cancelRequestedAt` 写入当前 run，`cancelling` 随即为 true（若 run 仍非终态）；不新增 `cancelling` 状态值。N8 返回 HTTP 200 双码错误（如 `11470/run_finished`）不会被吞掉：写入 `error`，并触发 N4 核对，不伪造 `cancelled`。`stop()` 只是触发 `cancel()` 的同步入口，不会立即在本地落下终态。
- **`unknown` 可见且不是普通失败/不是成功**：`tools[].status` 保留 `OperationStatus` 的 `unknown`（来自 `OperationView.status === 'unknown'` 或 `outcome.kind === 'unknown'`，不映射为 `failed`）；`run.failure?.code === 'OPERATION_OUTCOME_UNKNOWN'` 经 `failure` 暴露。`unknown` 不是六个 `RunStatus` 之一，不会让 `isTerminal` 变 true，也不会被当作成功结果。没有对应 Operation/工具结果的纯历史工具调用在 `tools` 中默认 `unknown`，不猜成 `running`。

## 等待、批准、驳回与补参

- 当前 run 可同时有多个等待：`waits` 是全量，`approvalWaits` / `inputWaits` 按 `kind` 过滤。批准/驳回/补参/到期/取消都只更新匹配的等待与反馈，**全程保持同一个 `runId` 与当前 run**；N2/N3 回执类型 `DecisionView` / `InputSubmissionView` 不含 `runId` / `resumedRunId`，本包不会因回执切换 run 或清空当前屏。
- `decideApproval(waitId, decision)`：`decision` 为 `'approve' | 'reject'`。成功时把回执写入 `decisions[waitId]`，并把匹配的 open approval wait 标为 `approved` / `rejected`、补 `decisionId` / `resolvedAt`；返回 `DecisionView`。失败时写 `error` 与 `waitErrors[waitId]`，不把等待假装已决，返回 `undefined`。
- `submitForm(waitId, values, options?)`：`SubmitFormOptions` 为 `{ inputVersion?: number; idempotencyKey?: string }`；`inputVersion` 缺省取当前 `waits` 中的版本，若仍缺失则写 `INVALID_ARGUMENT` 到 `error` 并返回 `undefined`。`idempotencyKey` 显式优先；缺省取当前匹配等待的 `operationId` 并逐字符原样发送（不改写、不做 UUID/URL 编码），未知 wait 且无显式 key 时不补字段。201 回执写入 `submissions[waitId]`，不再含 `validationErrors`；`missing` 非空时保留等待为 open，否则把匹配的 open input wait 标为 `submitted`。返回 `InputSubmissionView`。
- N3 字段非法返回 HTTP 200 双码 `11453/invalid_wait_input` 时，`LodestarError.details` 仍保留整包响应体；本包 `uiError` 仅在该错误码且内层形状合法时，把 `details.details` 的 `{ missing, errors }` 复制到 `error.value.details` 与 `waitErrors[waitId].details`。`invalid_idempotency_key` 等其它错误只保留 `{ code, message }`，不伪装成可字段标注的 details；等待保持 open。
- 失败（包括 N3 的 HTTP 200 双码 `11409/idempotency_key_conflict` 与 N2/N3 的 `11470/run_finished`）写入 `error` 与 `waitErrors[waitId]`，返回 `undefined`；冲突不会被当作已提交成功，也不写 `submissions`。多个等待按 `waitId` 独立：可以乱序批准/驳回/补参，互不覆盖；`decisions`、`submissions`、`waitErrors` 都以 `waitId` 为键。N2/N3 不再有 `runId` 返回值，也没有 `followRun`。
- `expiresAt` / `waitStatus` 来自等待快照与事件（含到期/取消）；等待到期或取消后仍是同一 run，不触发换 run。

## 历史恢复、N9 分页与流式气泡

- **`restoreConversation(conversationId, options?)`**：`conversationId` 必须是非空字符串；`RestoreConversationOptions` 为 `{ resume?: boolean }`。默认 `resume !== false`：
  1. 先读 N12 `getConversation`；若返回 `activeRunId`，在私有 staging 中取 N5 `getSnapshot`、建立 N6 `subscribeEvents`、按 N9 分页读该会话历史，全部就绪后同步 commit，自动 attach 该活跃 run。
  2. 若首读没有活跃 run，先读 N9 全量历史，再读一次 N12；此时若出现新的 `activeRunId`，attach 并 commit 一次；若仍空闲且最后条目 seq 已知，则按该 seq 做一次增量 N9。
  3. 显式 `{ resume: false }`：只读 N12 元数据与 N9 分页历史并 commit，不调用 `getSnapshot`、不建立订阅、不 follow；之后 `runId` / `status` 为 `undefined`。
  - 所有阶段先进入私有 staging，不触碰公开屏幕；读历史、快照或 N12 失败，或调用被更新的操作取代时，丢弃 staging、中止新订阅，保留旧 `conversationId` / `runId` / `messages` / `waits` / `cancelling` / `streamingMessages` 等公开字段，并把失败（非主动中止/过期）写入 `error`。后发起的切换胜出，迟到响应不得覆盖新状态。
- **N9 分页**：内部 `fetchAllEntries` 调 `client.listConversationItems(id, { limit: 100, afterSeq? })`，按 `nextAfterSeq` 翻到 `null` 为止，最多 50 页；游标不前进或超过页数上限抛 `LodestarError('HTTP_ERROR', ...)`，由当前操作写入 `error`，不替换旧屏。历史投影按 `seq` 排序：`user_input` / `assistant_message` 进入持久 `messages`，`tool_result` 进入 `tools` 的持久正文；`system_revision` / `summary` 不显示为聊天消息。`entry.appended`、`message.completed`、终态核对等按当前代触发 N9 重新同步，不依赖 SSE 缓存来重建历史。
- **持久 `messages` vs 瞬态 `streamingMessages`**：`message.completed` 落为持久消息并清除同 `messageId` 的 delta 气泡；N9 已包含该消息时也会清理临时气泡并去重，竞态下不会丢失或重复追加。delta 只按 `messageId` 累加/更新 `streamingMessages`，同 `messageId` 的 `attemptId` 改变时从头开始该尝试文本；`message.delta` 不读写 `lastEventSeq` / 期间游标 / history token / `messages`。run 终态时清除该 run 尚未落定的临时气泡。最终答复只来自 `message.completed` 或 N9。
- **持久事件游标**：`subscribeEvents` 的持久事件 `run-event` 带 `seq`，只有它能推进 `lastAppliedSeq` 与 `lastEventSeq`；重连 `Last-Event-ID` 使用最后持久 seq。重复/被快照覆盖的持久事件（`seq <= snapshot.lastEventSeq` 或 `seq <= lastAppliedSeq`）被丢弃，不重复追加消息或二次结算；delta 不参与游标比较。

## UI 回调、stream-ready 门控与临时占位

- `onHighlight(view: UiHighlightIssuedView)` 与 `onToast(view: UiToastIssuedView)` 只来自对应瞬态帧；`onNavigate(view: UiNavigateIssuedView)` 只来自持久 `ui.navigate.issued`，且必须是当前连接收到 `stream-ready` 后新到达的事件。`stream-ready` 之前（含首轮 catch-up、重连回放、staging 缓冲）的导航只更新历史/Operation，不调用回调；旧 `ui.navigate` 不再解析。
- 三个回调按 `operationId` 分动作幂等：同 run 的重复帧或重连回放至多触发一次；新订阅 commit、新 attempt 或新 run 会复位幂等集合。回调同步抛错被吞掉，不影响订阅与投影；`issued` 只代表服务端已发布命令，不代表页面完成或业务动作成功。
- `tool.call.generated` 按 `toolCallId` 建立或更新 `pendingToolCalls` 占位，`index` / `messageId` 只用于展示排序与归属，不用于绑定 Operation。新 `attemptId` 会清掉本 run 旧 attempt 的占位并忽略其迟到帧；`OperationView`（快照、N9 历史、`operation.updated`）与 `MessageCompletedView.toolCalls[]` 以同 `toolCallId` 接管并移除占位，之后迟到帧不会重建。run 终态、快照/重连、`reset`、切换 run 或切换订阅都会清理占位。
- `pendingToolCalls` 是新增的独立只读字段，不并入 `tools` / `operations`（后者仍是执行状态权威），既有字段合同不变。`LodestarStreamingMessage` / `messages` / `operations` 等字段名与语义保持。

## `attachRun`、`start`、`reconcile` 与 follow

- **`attachRun(runId, options?)`**：`AttachRunOptions` 为 `{ lastEventId?: string | number; after?: number; reconnect?: boolean | ReconnectOptions }`；空 `runId` 写 `INVALID_ARGUMENT` 到 `error`。不要求先有会话：通过 N6 订阅 + N5 快照（目标 run 的 `conversationId`）+ N9 历史 staging 后 commit；若目标属于另一个会话会在 commit 时替换会话视图，同会话内切换则保留会话消息、替换当前 run 作用域。失败保留旧屏并写 `error`。不隐式 `resume`。
- **`start(input, options?)`**：入口先领代并中止旧订阅；`StartRunOptions` 为 `{ routes?: CreateRunRequest['routes']; conversationId?: string; idempotencyKey?: string }`；目标会话取 `options.conversationId ?? conversationId`。会提交 N7 `createRun`，只有 `NETWORK_ERROR` 才用同一 `idempotencyKey` 与同一请求体调用 `findRunByIdempotencyKey` 重放；HTTP 冲突等错误直接写 `error`、不重放。成功后才按 N5/N6/N9 staging commit，并显示本地 `pending: true` 的用户回显，N9 确认后移除 pending 回显；`conversationId` 只取 N7 响应的不透明值，N7 未返回时保持无会话（不生成 id，不做 N9 同步）。失败时旧屏字段保持不变并写 `error`。
- **`reconcile()`**：按 N5 快照→N9 同步→N4 `getRun` 核对当前 run；若 N5 返回的 `lastEventSeq` 小于本地当前会话已应用的持久游标，则直接返回，不倒退快照与状态。错误写 `error`。N4 确认当前 run 已终态时，会按 follow 规则检查是否已有后继 run。SSE `run.finished` 自动触发同一权威核对路径；即使 `run.finished` 丢失，手动 `reconcile()` 仍可确认终态并触发 follow。
- **follow 后继 run**：对 `resume !== false` 的恢复以及 `attachRun` / `start` 建立的跟踪，在当前 run 经 N4 确认终态后重读 N12 `getConversation`；若 `conversation.activeRunId` 存在且不等于刚结束的 run，则经 staging attach 后继 run。同一 `(generation, finishedRunId)` 最多一次 N12 重读、至多一次后继 attach（`followInFlight` 单飞），不因 `run.finished` 与 `reconcile` 双重触发而重复跟随；成功跟随后是新一代状态。N12 读取失败会写 `error`、停止本次 follow 并保留终态屏幕，不清空当前会话；过期响应不写新会话状态、不 attach。

## 会话生命周期

- **`newConversation(): Promise<string | undefined>`**：入口先领代并中止当前订阅；随后调用 client N10 `createConversation()`（不创建 run，也不传标题）。N10 成功后仅本地清空当前会话屏与 run 作用域，把 `conversationId` 设为 N10 返回的 id 并返回它；**不调用 `cancelRun`、不隐藏/终止服务端旧 run**，旧 run 继续在服务端运行，旧会话仍可在服务端找回。失败写入 `error` 并返回 `undefined`，旧 `conversationId` 与旧屏字段保持不变（已中止的旧订阅不会恢复）；如果响应晚于后续 `restoreConversation` 等新一代操作到达，直接忽略。
- **`renameConversation(conversationId, title): Promise<RenameConversationResponse | undefined>`**：只转发 client N13；成功返回 `{ conversationId, title }`，失败写入 `error` 并返回 `undefined`。不修改当前 `run`、订阅、`conversationId` 或 generation。
- **`archiveConversation(conversationId, archived): Promise<ArchiveConversationResponse | undefined>`**：只转发 client N13；成功返回 `{ conversationId, archivedAt? }`（取消归档时可能没有 `archivedAt`），失败写入 `error` 并返回 `undefined`。不修改当前 `run`、订阅、`conversationId` 或 generation。归档/取消归档不是删除，也不取消服务端 run。
- 本包不维护会话列表或会话管理界面状态；会话列表/详情/能力目录的客户端方法在 `LodestarClient` 上（由 `client` 暴露），面板自行管理列表与标题回写。`reset()` 是纯本地复位：中止订阅并清空 run、会话 id、消息、工具卡、等待、反馈与 `error`；**不调用服务端 `cancelRun`**。要请求取消服务端 run，先调用 `cancel()` / `stop()`。

## 工具卡与工具标题边界

- `tools` 是真实 `Operation`（执行状态权威）、等待 `waits` 与 N9 `assistant_message.toolCalls` / `tool_result` 的合并视图。`OperationView.status` 覆盖等待、执行、成功、失败、拒绝、取消、到期与 `unknown`；`tool_result` 只为卡片补持久正文 `resultText` 及其状态/截断/错误码/图表等字段，历史工具调用没有对应 Operation/结果时为 `unknown`。不以 pi 原始事件或 `tool.start`/`tool.end` 猜测执行状态。
- **本批 Vue 不调用 `capabilities()`，不新增 `toolTitle?`，不缓存/渲染中文工具标题，也不维护硬编码工具名称字典**；`tools[].toolName` 保持服务端/条目中的原名。工具目录（N14）归 client/server 所有，面板接入与标题渲染留到 `v40-post-panel`。

## 迁移（从 0.3.8 到当前 W6 公开面）

本次有破坏性变更，接入方必须调整调用：

1. `restoreConversation({ conversationId: id })` → **`restoreConversation(id, { resume?: boolean })`**；`RestoreConversationOptions` 从 `{ conversationId }` 变为 `{ resume?: boolean }`。
2. `resume` 缺省为 `true`（判断条件是 `resume !== false`）：只要 N12 发现该会话有 `activeRunId`，就会自动取快照并订阅跟踪，不再只是只读历史。需要「只挂 N9 历史、不自动接入 run」时显式传 `restoreConversation(id, { resume: false })`。`restoreConversation` 返回 `Promise<void>`，失败写 `error` 不向调用方抛出；它不隐式把任意旧 run 接进来。
3. `newConversation()` / `renameConversation(conversationId, title)` / `archiveConversation(conversationId, archived)` 已恢复；`newConversation` 不取消旧 run，`reset()` 当前是清空全部本地状态的本地复位（与旧 README 的 0.3.0 描述不同），需要服务端取消请用 `cancel()`/`stop()`。
4. 旧文档里的 `LodestarRunStatus`、`terminal`/`authoritative`、`pendingApproval`、`followRun`、`resumedRunId`、旧状态值 `expired`/`idle`/`streaming` 等已移除或不再是当前 API；状态以 `RunStatus` 六值、`terminalStatus`/`isTerminal`、`cancelling`、`approvalWaits`/`inputWaits` 与 `error`/`waitErrors` 为准。`restoreConversation(id, { resume: false })` 不会订阅、快照或 follow。
5. **旧 0.3.8 会话**：W6 新列表只展示新的产品会话，旧 0.3.8 会话不在新列表/本包展示；**不做迁移、不做删除**，也不提供旧表只读适配或导入入口。
6. **usage / 示例**：v0.4.0 不提供新的接入 usage，完整用法与示例留到 v0.4.1；本 README 不复制旧版渲染示例，避免把旧方式误当当前 API。仓库 `examples/` 不随包发布。

### 0.4.1 绑定面破坏性变更

1. `UiNavigateView` / `UiNavigatePayload` 零导出、类型编译失败；`onNavigate` 参数改为 `UiNavigateIssuedView`，持久事件名改为 `ui.navigate.issued`，且只在 `stream-ready` 后实时触发。接入方需把 `useLodestarTaskRun` 的 `onNavigate` 改成读取 `view.route` / `view.query` / `view.operationId`，并移除对旧事件名的判断。
2. 新增 `onHighlight` / `onToast`（参数为 `UiHighlightIssuedView` / `UiToastIssuedView`）与 `pendingToolCalls` 字段；没有新增 client 级 `onNavigate` / `onHighlight` / `onToast`，统一只有 `onDelta(frame)`。
3. `LodestarUiError` 新增可选 `details`（仅在 HTTP 200 双码 `11453/invalid_wait_input` 内层形状合法时出现）；`InputSubmissionView.validationErrors` 已从类型与读取中删除，表单错误改看 `LodestarError.details.details`，201 缺项仍看 `missing`。`submitForm` 缺省键由随机 UUID 改为绑定等待的 `operationId`，请勿再依赖旧随机键。

## 范围

- 提供：`useLodestarTaskRun`（一次跟踪一个 run、同会话恢复/接入、等待交互、历史与临时气泡投影、会话新建/改名/归档转发）及其类型面；不提供渲染组件、主题、完整聊天面板、会话列表状态管理、审批工作台或业务工具卡。
- 不依赖也不绑定 Pinia/Router/业务 store；身份来源由应用通过 client 的 headers provider 提供（每次请求重读，空权限不发权限头，不发匿名请求）。
- 本包不消费 N14 工具目录；不实现 `capabilities` / `toolTitle`，面板工具标题与目录渲染属于后续 `v40-post-panel`。完整接入用法属于 v0.4.1 的后续文档范围。

## A04-4 公开续权、授权投影与五键 `stream-ready`（未发版）

本包已对齐 A04-4 公共契约（`@eosway/lodestar-spec` / `@eosway/lodestar-client` 同批构建产物）。以下是供后续面板升级使用的逐项对照；本包本身仍不增加渲染组件，不新增 composable 方法，面板继续通过 `run`、`client` 和既有回调消费。

### 旧入口/行为 → 新用法

| 位置                                                     | 旧入口或旧行为                                                                 | 新用法                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 兼容影响                                                                                                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunView`（`task.run` / `getRun` / `getSnapshot().run`） | 没有授权投影；界面无法知道当前公开阻塞块                                       | 非终态且存在公开阻塞时出现 `run.authorization`：`{ state: 'required' \| 'accepted', blockId, requestRevision, deadline }`；无当前块或终态时省略。`required` 用当前 `blockId/requestRevision` 调客户端续权；`accepted` 只读展示已接纳修订，执行前仍由服务端另验当前性                                                                                                                                                                                                                                                                      | 新增可选字段；旧快照/事件没有该字段仍合法，缺少即清旧值；不得从 `blockId` 推导内部 round/context/凭据                                                                                                          |
| `run.status` 持久事件（Vue 内部投影，也供直接消费者）    | `payload` 只有 `status`、`waitingCount`、可选 `cancelRequestedAt`              | 可带同形 `payload.authorization`（精确四字段）；Vue 收到事件后替换当前 `run.authorization`，事件省略该键时移除旧值；`run.finished` 时清空授权投影并保留 `failure`（如 `AUTHORIZATION_REVOKED` / `AUTHORIZATION_TIMEOUT` / `OPERATION_OUTCOME_UNKNOWN`）                                                                                                                                                                                                                                                                                   | 旧事件载荷仍可消费；新字段不得混入内部轮 ID、`contextRef`、`proof_*` 或授予字段                                                                                                                                |
| `stream-ready` 控制帧（`@eosway/lodestar-client`）       | 仅 3 键 `{v:2,type:'stream-ready',runId}`；`onStreamReady()` 无参数            | 严格 5 键：`{v:2,type:'stream-ready',runId,throughSeq,terminal}`；普通与治理双路在 ready 前均不发送实时持久/瞬态帧（普通路按原预算暂存至 ready 后 flush）；`onStreamReady({throughSeq,terminal})` 透传本次固定窗口元数据；缺/多/错键、顺序或水位不符记 `invalid_stream_control` 且不打开 live                                                                                                                                                                                                                                             | 旧 3 键帧会被判非法，不再触发实时导航/回调；调用方回调可写 `onStreamReady: (ready) => ...`，旧零参函数运行时仍可忽略参数，但 TypeScript 类型已更新                                                             |
| `onEnd`（`@eosway/lodestar-client`）                     | `onEnd()` 无参数；服务端 EOF 的终局判定较宽松                                  | `onEnd({lastEventSeq, terminal:true})` 每订阅最多一次；只有合法 `ready` 后见 `run.finished`，或 `terminal:true` 的 ready 且游标覆盖 `throughSeq` 才算正常结束；缺合法 ready 的提前 EOF 属可重试中断；跳号/错 Run/非法持久帧抛不可重试 `STREAM_ERROR`                                                                                                                                                                                                                                                                                      | 旧零参回调可忽略新参数；依赖「提前 EOF 当正常结束」的调用方需改为处理重连或 `reconcile()`                                                                                                                      |
| SDK 重连与错误                                           | `503` 所有分支都按可重试 5xx；持久帧跳号可能静默丢弃                           | HTTP 200 双码 `11503/authorization_unavailable` 显式 `retryable:false`；`11403/authorization_revoked`、`11471/run_not_resumable`、`11481/stale_authorization_revision`、`11482/reauthorization_not_required`、`11480/authorization_context_lost`、`11483/event_cursor_out_of_range` 均不自动重试；连接预算内才重试网络错误、提前 EOF、建流后 `reader.read` 失败与可重试 429/5xx；`onEvent`/`onDelta` 回调抛错不重试且不把未应用事件计入游标；读取失败从最近获准游标续传 `Last-Event-ID`，持久事件与 `onEnd` 不重复；协议错误/取消立即退出 | 面板应刷新可信快照后显式重连续权或读取已提交终局；Vue 在 SDK 隐式重试期间不再另开定时器                                                                                                                        |
| Vue 终局收尾与去重                                       | `run.finished` 到达即立即跑 N4/N9 核对，可能与 `onEnd`/错误收尾重复触发 follow | 应用 `run.finished` 先清预览并记终局；同一 `(generation, runId)` 的 `run.finished`、终局流尾 `onEnd` 与失败收尾合并为一次持久核对（`getRun` + N9 同步），follow 仍按原键单飞；连接失败只写 `error`/触发核对，不伪造业务终局                                                                                                                                                                                                                                                                                                               | 旧场景下 N4/N9 可能少一次重复调用，终态值不变；不要把 `ready.terminal` 当作终局来合成答复或 `RunView`                                                                                                          |
| 续权请求入口                                             | 旧 Vue 包只再导出 client contract，无公开续权方法                              | 不再代转出：`import { createLodestarClient, type ReauthorizeRunOptions } from '@eosway/lodestar-client'`、`import type { RunAuthorizationView, ReauthorizeRequest, ReauthorizeResponse, StreamReadyControl } from '@eosway/lodestar-spec'`、`import { useLodestarTaskRun } from '@eosway/lodestar-vue'`；面板用 `client.reauthorizeRun(runId, {blockId, requestRevision}, {idempotencyKey})`，或从 `task.client` 调用，必须带新幂等键                                                                                                     | 旧 Vue 再导出与 `@eosway/lodestar-client/contract` 子路径已移除（Breaking）；`reauthorizeRun` 只在服务端治理装配提供上下文/执行权威时可用，普通适配器认证后返回同形 404 `run_not_found`；不得把 202 当成已执行 |

### 导入与最小用法示例

```ts
import { createLodestarClient, type ReauthorizeRunOptions } from '@eosway/lodestar-client'
import type { ReauthorizeRequest, ReauthorizeResponse, RunAuthorizationView, StreamReadyControl } from '@eosway/lodestar-spec'
import { useLodestarTaskRun } from '@eosway/lodestar-vue'

const client = createLodestarClient({ baseUrl: 'https://lodestar.example', headers })
const task = useLodestarTaskRun(client, {
  onNavigate: (view) => router.push(view.route),
})

// 展示公开授权投影（终态或无块时 run.authorization 为 undefined）
const auth: RunAuthorizationView | undefined = task.run.value?.authorization
if (auth?.state === 'required') {
  const request: ReauthorizeRequest = { blockId: auth.blockId, requestRevision: auth.requestRevision }
  const options: ReauthorizeRunOptions = { idempotencyKey: `reauth-${auth.blockId}-${auth.requestRevision}` }
  const accepted: ReauthorizeResponse | undefined = await task.client.reauthorizeRun(task.runId.value!, request, options)
  // 之后以 N4/N5 快照和 run.status 的 authorization 投影为准，不本地重造终局
  void accepted
}

// 直接消费 SDK 时，stream-ready 元数据与结束信息形状：
const readyExample: StreamReadyControl = { v: 2, type: 'stream-ready', runId: 'run_1', throughSeq: 0, terminal: false }
void readyExample
```

### 升级验证（按实际 `source` / `dist` 核对）

1. 构建与类型：`pnpm --filter @eosway/lodestar-client run build && pnpm --filter @eosway/lodestar-vue run build`；确认 `packages/lodestar-client/dist/index.d.ts` 保留 SDK 根导出面与 `ReauthorizeRunOptions`，`packages/lodestar-vue/dist/index.d.ts` 只导出 `useLodestarTaskRun` 与 Vue 专属类型、不再代转出 SDK API/类型，且 `packages/lodestar-client/dist/contract.d.ts` 与 `dist/contract.js` 均不存在；实际消费者分别从 `@eosway/lodestar-client` 根、`@eosway/lodestar-spec` 与 `@eosway/lodestar-vue` 导入，编译通过，且旧 `@eosway/lodestar-client/contract` 子路径被 resolver 拒绝。
2. 测试：`pnpm --filter @eosway/lodestar-client run test:unit`、`pnpm --filter @eosway/lodestar-vue run test:unit`、`pnpm --filter @eosway/lodestar-vue run test:integration`；本仓库已覆盖严格五键 ready、跳号 `STREAM_ERROR`、`authorization_unavailable` 不重试、Vue `run.status` 授权投影与 `run.finished` 清空。
3. 面板升级核对：确认旧代码不再假设 3 键 ready 或 `onEnd()` 无参；所有终局展示只读 `run.status` / `run.finished` / `RunView`；`run.authorization` 只展示公开四字段，不读取内部 round、`contextRef`、凭据或 proof；`reauthorizeRun` 失败（HTTP 200 双码 `11470/11403/11503` 等）保留当前等待界面或读取已提交终局，不把失败写成成功。

## P02-50 B1

补交业务凭据使用 `client.resumeRunCredentials(runId, { idempotencyKey })`；既有 `reauthorizeRun` 调用与类型保持不变，Vue 根导出集合不新增成员。
