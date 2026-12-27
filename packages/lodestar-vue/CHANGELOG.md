# Changelog

## Unreleased (A04-4 contract alignment)

**中文摘要**：`@eosway/lodestar-vue` 对齐 A04-4 公共契约：`RunView.authorization` / `run.status.authorization` 投影、严格五键 `stream-ready` 与 `onStreamReady/onEnd` 元数据、终局核对按 `(generation, runId)` 单飞去重；SDK 续权与授权类型由消费者直接从 client 根/spec 导入，本包不再代转出。无新增渲染组件或 composable 方法。

### BREAKING CHANGES

- **根入口不再代转出 SDK API，`@eosway/lodestar-client/contract` 子路径移除**：`@eosway/lodestar-vue` 只导出 `useLodestarTaskRun` 与 Vue 专属类型；`createLodestarClient`、`LodestarClient`、`LodestarError`、`WIRE_ERROR_CODES`、`errorForStatus`、`identityHeaders`、`formatIdentityHeader`、`formatPermissionsHeader`、`IdentityEncodingError` 及 SDK/wire 类型不再从 Vue 根导出。SDK 值/客户端专属类型改从 `@eosway/lodestar-client` 根导入，wire DTO 与 identity 编解码改从 `@eosway/lodestar-spec` 导入。
- **`stream-ready` 控制帧改为严格五键**：旧 3 键 `{v:2,type:'stream-ready',runId}` 不再被接受；缺/多/错键、水位或顺序不符记 `invalid_stream_control`，不打开实时窗口。`onStreamReady` 现在接收 `{throughSeq,terminal}`，`onEnd` 接收 `{lastEventSeq,terminal:true}` 且每订阅最多一次；缺少合法 ready 的提前 EOF 按可重试中断处理。旧零参数回调在运行时可忽略新参数，但类型与依赖旧宽松行为的面板需升级。
- **Vue 授权投影与终局收尾**：`run.authorization`（精确四字段 `state/blockId/requestRevision/deadline`）随 N5/N4 与 `run.status` 更新，`run.finished` 清空且不合成答复；`run.finished`、终局流尾 `onEnd` 与失败收尾合并为按 `(generation,runId)` 的一次 N4/N9 核对，follow 同键单飞。连接失败或建流后读取失败在 SDK 重连预算内不写业务终局；预算内从最近获准游标以 `Last-Event-ID` 恢复，持久事件与 `onEnd` 不重复；协议错误与取消立即退出。
- **SDK 错误与重试口径**：`authorization_unavailable` 503 显式 `retryable:false`；`authorization_revoked` 403 与新增授权/游标 409 不自动重试；持久帧跳号或非法帧直接判不可重试 `STREAM_ERROR`；`onEvent`/`onDelta` 回调抛错同样不重试且不提交未应用事件的游标。使用方应读取可信快照/已提交终局并显式续权，不向旧 `wire` 码回落。

### Features

- 续权相关类型不再由 Vue 根代转出：`RunAuthorizationView`、`ReauthorizeRequest`、`ReauthorizeResponse`、`StreamReadyControl` 从 `@eosway/lodestar-spec` 导入，`ReauthorizeRunOptions` 从 `@eosway/lodestar-client` 根导入；Vue 根仍提供 `useLodestarTaskRun` 与自身类型。
- 面板可通过 `client.reauthorizeRun(runId,{blockId,requestRevision},{idempotencyKey})` 触发公开续权；`task.run` 展示 `authorization.state`，终态后自动清空。

### 迁移与升级验证

- 逐项旧入口/行为、新用法、导入示例、兼容影响和升级验证见 `packages/lodestar-vue/README.md` 的「A04-4 公开续权、授权投影与五键 `stream-ready`（未发版）」章节。
- 升级后执行 `pnpm --filter @eosway/lodestar-client run build && pnpm --filter @eosway/lodestar-vue run build`，核对 `packages/lodestar-client/dist/index.d.ts` 的根导出面、`packages/lodestar-vue/dist/index.d.ts` 仅导出 `useLodestarTaskRun` 与 Vue 专属类型且无 SDK 代转出、`packages/lodestar-client/dist/contract.*` 不存在；确认旧子路径解析被拒绝，并从 client 根/spec/vue 三入口完成消费者编译与 Vue/client 的 unit/integration 测试。

## [0.4.2](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.4.1...lodestar-vue@0.4.2) (2026-12-23)

_`@eosway/lodestar-vue` has no composable or type changes in 0.4.2. The 0.4.1 UI callback surface (`onNavigate`, `onHighlight`, `onToast`, `pendingToolCalls`, form idempotency defaults) is unchanged, and the wait-form execution receipt does not add or change any Vue binding. It is republished in lockstep with the six-package patch line; the same version completes phases 1–5 of the 0.4.2 test-governance work._

**中文摘要**：`@eosway/lodestar-vue` 0.4.2 无 composable 或类型变更：0.4.1 的 UI 回调面（`onNavigate`、`onHighlight`、`onToast`、`pendingToolCalls`、表单幂等键默认值）保持不变，wait-form 执行回执不新增或修改任何 Vue 绑定；本包仅随六包补丁版本线同步重发。同版本完成 0.4.2 测试治理 Phase 1–5，改造的是测试分层与门禁，不改变本包运行行为。

### Release notes and test governance

- **No package behaviour change**: the headless Vue 3 bindings ship unchanged; the bump keeps lockstep versions across the six packages.
- **Phase 1–3, product tests**: vue suites were organized into explicit unit (run lifecycle/projection, task state and waits, streaming placeholders), contract (export surface), integration (streaming UI) and examples layers; bindings suites were split by scenario and trimmed to essential contract and safety anchors. `test:examples` remains an explicit script and is not part of D3 or the release gates.
- **Phase 4, internal eval toolchain**: the offline eval CLI/runner moved to the private, unpublished `tools/eval` workspace package; `eval:selftest` runs its self-tests and is not part of the release gates.
- **Phase 5, D3 and CI gates**: `scripts/d3-gates.manifest.json` is the validated machine source for the fixed D3 nine steps, the four-leg test workflow (Ubuntu Node 22/24, Windows Node 24, macOS Node 24) and the nine-step release gate (build before contract/integration, no eval/L3). External `capset-water` asset suites stay explicit and outside D3.

### Known limitations in 0.4.2

- Legacy eval cleanup and slimming of the `tools/eval` self-test suite are not part of 0.4.2; they are deferred to a later release.

## [0.4.1](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.4.0...lodestar-vue@0.4.1) (2026-12-20)

_`@eosway/lodestar-vue` 0.4.1 adopts the runtime v0.4.1 UI callback surface: `onNavigate` receives `UiNavigateIssuedView` only for live commands after `stream-ready`, `onHighlight` and `onToast` are added, form submission defaults its idempotency key to the wait `operationId`, and read-only pending tool-call placeholders are keyed by the canonical `toolCallId`. It ships in the lockstep six-package release and requires a matching client and runtime._

**中文摘要**：`@eosway/lodestar-vue` 0.4.1 采用运行时 v0.4.1 的 UI 回调面：`onNavigate` 仅在 `stream-ready` 后接收实时 `UiNavigateIssuedView`，新增 `onHighlight`/`onToast`，表单提交默认以等待的 `operationId` 作为幂等键，并以规范 `toolCallId` 关联只读的工具调用占位。本包随六包同步发布，需与 client、runtime 配套升级。

### ⚠ BREAKING CHANGES

- **replace the legacy navigation callback surface**: `UiNavigateView` and `UiNavigatePayload` are removed; `onNavigate` now receives `UiNavigateIssuedView` and fires only for live `ui.navigate.issued` after `stream-ready`. Add the new `onHighlight(view: UiHighlightIssuedView)` and `onToast(view: UiToastIssuedView)` callbacks; callers migrating from 0.4.0 must switch their view types and stop expecting replay to navigate ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))
- **remove `validationErrors` form handling**: 201 receipts are judged by `missing`, and HTTP 400 `invalid_wait_input` details are exposed through `LodestarUiError.details`. `submitForm` now defaults its idempotency key to the matching wait `operationId` instead of a random UUID (explicit keys still win; unknown waits receive no key) ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))

### Features

- add read-only `pendingToolCalls` placeholders keyed by `toolCallId`, taken over by authoritative Operations / completed tool calls, cleared on new attempt, terminal state, snapshot/reconnect, reset or run switch ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))
- make `onNavigate` / `onHighlight` / `onToast` idempotent per `operationId` within a live subscription and isolate callback failures from stream projection ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))

### Release notes and migration

- **Mixed 0.4.0 / 0.4.1 clients are not compatible**: the 0.4.1 runtime retires the legacy durable `ui.navigate` event and its DTO/callback surface. Upgrade the six packages as one batch; a 0.4.0 panel is incompatible with a 0.4.1 kernel. Keep the kernel on 0.4.0 or move the panel with `v41-panel-consumes-041`; no legacy protocol alias or compatibility switch is provided.
- **UI `issued` is not a page acknowledgement**: `ui.navigate.issued` means the server has decided and published the command; Operation `succeeded` does not mean a page opened. Durable navigate events are not replayed as live navigation, while `ui.highlight.issued` and `ui.toast.issued` are transient, never replayed, and fail closed without an online consumer. Vue command callbacks fire only for live commands after `stream-ready` and are idempotent per `operationId`; client consumers must handle all four transient frame variants.
- **N7 conversation-scoped runs require an idempotency key**: a run-submission request carrying `conversationId` must include `Idempotency-Key`; a missing key is rejected with HTTP 400 `invalid_idempotency_key` before any write or enqueue. Replaying the same key and body returns the original receipt, a different body conflicts, and an independent run without `conversationId` may still omit the key.
- **N3 and wait-input errors are atomic**: the N3 `Idempotency-Key` must equal the bound `operationId`, and a same-key replay returns the original receipt. Any field validation error returns HTTP 400 `invalid_wait_input` with structured `details` (`missing` plus `errors`) without advancing the wait/input version or creating an empty wait; only valid values with missing fields receive a 201 receipt and a new input wait. Error details never echo submitted values.
- **Database migration**: an existing 0.4.0 SQLite database receives a versioned in-transaction migration on upgrade. The `runtime_operations`, `runtime_waits`, `runtime_audit_log` and `runtime_events` CHECK constraints are rebuilt while preserving old row content and sequence numbers, and `runtime_operations` gains nullable `tool_call_id` plus a partial unique index; historical `ui.navigate` values remain readable but are never written by new code. Back up the database, including `-wal`/`-shm` or a `VACUUM INTO` copy, before upgrading; rollback means stopping the service, reverting the whole batch and restoring that backup.

### Known limitations in 0.4.1

- **Automatic context compression is not wired (B-70)**: the persistent compression model, coverage validation and projection exist, but the executor is not included in 0.4.1, so long context returns `CONTEXT_OVERFLOW` instead of being auto-summarized. Do not claim the context-compression goal is complete.
- **Usage is not included (B-67)**: usage DTOs, accumulation and queries are not implemented in 0.4.1 and are deferred to follow-up work; usage statistics must not be presented as available.
- **Test-suite governance is deferred (B-76)**: the broad Windows/Node 24 test-suite reliability and test-governance work remains planned for 0.4.2. Only a narrow, test-only timeout stabilization for the final gate is included; B-76 is not claimed fixed.
- **The real-model L3 gate is partial**: live `fast` passed 12/12 and `full` passed 80/80, but the natural-missing read/add samples prove only the initial natural missing-argument → correct tool → `waiting`/`awaiting_input` with zero transport requests. They do not re-verify N3 input supplementation → N2 approval → successful write; that generic downstream lifecycle is covered by the offline `eval:harness` (including L1), not by new live evidence.
- **One c-alias branch is not live-covered**: in `c-alias-device`, live `fast` 3/3 and `full` 20/20 all took the zero-call direct-answer branch; no sample took the second-turn `device.list` branch, so its real-model stability cannot be judged from this gate.
- **No real business backend or full UI validation**: the L3 gate ran only the four `l3-core` cases against a controlled stub/recording gateway, not a real business backend, and does not prove real backend data side effects. Legacy `eval:fast`/`eval:full`, real browser/Vue panel behavior and other case families were not run in this gate.

## [0.4.0](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.8...lodestar-vue@0.4.0) (2026-12-18)

_`@eosway/lodestar-vue` 0.4.0 migrates `useLodestarTaskRun` to the runtime v0.4 contract and restores the W6 conversation lifecycle, restore and follow capabilities. It exposes durable messages and transient streaming messages separately, merges real operations with session tool entries, and lets a caller attach to or resume the active run of a conversation. It ships as part of the lockstep v0.4.0 release (runtime refactor W0–W5e, W6 product conversation surface and B-69 redacted-delta chunking)._

**中文摘要**：`@eosway/lodestar-vue` 0.4.0 将 `useLodestarTaskRun` 迁移到运行时 v0.4 契约，恢复 W6 会话新建、改名、归档、恢复与跟随能力；持久消息与瞬态流式消息分离，工具状态合并真实 Operation 与会话条目。本包随六包同步发布，整条版本线包含 W0–W5e 运行层重构、W6 产品面与 B-69 分块修复。

### ⚠ BREAKING CHANGES

- **replace the legacy Vue terminal and run-state surface**: the staged terminal types (`LodestarAuthoritativeTerminal`, `LodestarProvisionalTerminal`, `LodestarTerminal`, `LodestarTerminalDivergence`, `LodestarTerminalStatus`, `LodestarTerminalUnverifiedReason`, `LodestarRunStatus`) and the old run helpers (`createRunState`, `createTerminalCorrection`, `projectItems`) are removed. `useLodestarTaskRun` now exposes six-state run refs (`status`, `terminalStatus`, `isTerminal`, `cancelling`, `failure`), durable `messages` plus separate `streamingMessages`, `tools`, `waits`/`approvalWaits`/`inputWaits`, `operations`, `decisions`, `submissions`, `waitErrors`, `error` and `reconcile`; `projectEntries` and `buildToolStates` replace the old projection helpers ([f55cb42](https://github.com/Eosway/lodestar/commit/f55cb42d059a50d8fd41b701b92052d07f89b22e))
- **use the v0.4 wait and conversation APIs**: `decideApproval(waitId, decision)` and `submitForm(waitId, values, { inputVersion, idempotencyKey })` operate on wait ids; `start(input, { routes, conversationId, idempotencyKey })` and `cancel()` follow the v0.4 run contract. Old 0.3.8 panel integration and terminal views are incompatible ([f55cb42](https://github.com/Eosway/lodestar/commit/f55cb42d059a50d8fd41b701b92052d07f89b22e))

### Features

- restore the W6 conversation surface and follow flow: `newConversation`, `restoreConversation(conversationId, { resume })`, `renameConversation`, `archiveConversation`, `attachRun(runId, { lastEventId, after, reconnect })`, `projectEntries`, `buildToolStates` and `uiError` ([03352db](https://github.com/Eosway/lodestar/commit/03352db41e46c2dfa1b1587de74f4139a2edb38c))

### Bug Fixes

- clear unfinished streaming state on retry and on terminal runs ([2865442](https://github.com/Eosway/lodestar/commit/286544270aed37d2277bf538f5387efbc3922f47))

### Release notes and migration

- **Database**: v0.4 runtime state lives in new `runtime_*` tables. The five legacy 0.3.8 tables are frozen read-only: not written, not migrated and not deleted. Pre-W6 runtime conversation rows have `origin='internal'`; they are hidden but retained. `runtime_conversations` only adds three columns — `title`, `archived_at` and `origin` — idempotently, without rebuilding the table, `UPDATE`-ing old rows or changing `journal_mode`.
- **HTTP and clients**: only N1–N14 are served; the legacy `/capabilities`, legacy conversation/run/approval/form routes and old runIds are no longer served and return 404. `/capabilities` returns the N14 minimal catalog. `@eosway/lodestar-client` and `@eosway/lodestar-vue` must be upgraded with the kernel in the same batch; the old 0.3.8 panel and old runtime state are incompatible. Panel migration is tracked separately in `v40-post-panel`.
- **Rollback**: stop the service and back up the database (including `-wal` and `-shm`, or use `VACUUM INTO`) before upgrading; to roll back, revert the whole batch and restore the backup. Legacy 0.3.8 data is not modified by the upgrade.
- **B-69 SSE fix (private `apps/server` host, included in the v0.4.0 line)**: after assistant deltas are fully redacted, large redacted messages are split into `message.delta` frames within `MAX_DELTA_BYTES` instead of losing streaming ([a080af9](https://github.com/Eosway/lodestar/commit/a080af9cac5eb21a28ae6705486d8a609720f387)). The complete text remains available through `message.completed`/N9. There is no token-level real-time streaming. This host package is private and is not part of any publishable tarball.

### Known limitations in 0.4.0

- **Automatic context compression is not wired**: the persistent compression model, coverage validation and projection exist, but long context explicitly returns `CONTEXT_OVERFLOW` and is not auto-summarized. Do not claim the context-compression goal is complete.
- **Capabilities consumption is not closed**: the N14 minimal tool catalog and `client.capabilities()` are restored, but `lodestar-vue` does not consume it and the panel repo still pins 0.3.8. The original missing authoritative Chinese tool names and form schema issue closes only after `v40-post-panel`; it is a follow-up delivery, not solved here.
- **Keyless queued runs are memory-bound**: a queued run with `conversationId` but no idempotency key is only bound in coordinator memory. Before activation it does not appear in N12/`activeRunId`, and it may become undiscoverable or unowned after a refresh or crash. Follow-up work will require idempotency keys or persistent bindings for all queued runs.
- **Real environments are unverified**: acceptance is sandboxed and scripted (scripted model, fake business backend, temporary SQLite, real HTTP/client; Vue is Node-driven hooks without a real browser DOM). Real models, real business backends and real browser DOM are not verified. The v0.4.0 conclusion is only "sandboxed/scripted acceptance passed", not "production behavior verified".
- **Usage is deferred**: usage DTOs, accumulation and queries are not implemented in 0.4.0 and are deferred to v0.4.1; do not claim usage statistics are available.
- **Legacy conversations and panel**: old 0.3.8 conversations are not displayed, migrated or deleted; the panel repo still pins 0.3.8 and migration is tracked in `v40-post-panel`, not blocking 0.4.0.

## [0.3.8](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.7...lodestar-vue@0.3.8) (2026-12-17)

_The item projection now carries `LodestarToolState.arguments` from the `function_call` payload and `missing` from a `function_call_output` payload that holds a non-empty list of field names, so refreshing a conversation rebuilds the same missing-arguments form the live `tool.end` event produced._

### Features

- carry the raw call arguments in the item projection ([6188ca4](https://github.com/Eosway/lodestar/commit/6188ca4766376e16920ee525e2c8c03b1dae8684))
- rebuild a missing-arguments form from the stored tool output ([442c2dc](https://github.com/Eosway/lodestar/commit/442c2dc283ac3080595a837c70088241afe625db))

## [0.3.7](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.6...lodestar-vue@0.3.7) (2026-12-16)

_Partial release: only `@eosway/lodestar-client` and `@eosway/lodestar-vue` move to 0.3.7; spec, core, capset and runtime stay at 0.3.6._

### Features

- project `ApprovalView.summary` and `ApprovalView.card`, `LodestarToolState.missing`, and `needsInput` on both `LodestarTerminal` shapes ([2aee29e](https://github.com/Eosway/lodestar/commit/2aee29e27021b9eaaf931d11ece72fb4e2e797ad))

## [0.3.6](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.5...lodestar-vue@0.3.6) (2026-12-16)

_No public changes this cycle: the Vue layer (`packages/lodestar-vue/src/`) was not modified since 0.3.5, so it ships the same code as 0.3.5 to stay on the shared version line._

## [0.3.5](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.4...lodestar-vue@0.3.5) (2026-12-14)

_`archiveConversation` forwards to the client like `renameConversation`: on failure it writes `error` and returns `undefined`, and it never touches `conversationId`._

### Features

- archive a conversation instead of deleting it ([681eafc](https://github.com/Eosway/lodestar/commit/681eafc4d7cee42c43829d46cf43c6517d97a08b))

## [0.3.4](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.3...lodestar-vue@0.3.4) (2026-12-13)

_No public changes in this patch: the recorder fix and the chart bounds land below the panel, so vue republishes on the 0.3.4 line without changing its public surface._

## [0.3.3](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.2...lodestar-vue@0.3.3) (2026-12-11)

_Tool cards expose their item id, draw a RUN_-closed call as cancelled, carry `elapsedMs`/`waitMs`/`chart` from the stored payload, and `restoreConversation` now follows `nextAfter` to the end instead of truncating at one page._

### Features

- anchor tool cards to their item and load the whole history ([ea4ddbf](https://github.com/Eosway/lodestar/commit/ea4ddbf7734af284a77c38089a27b8eb055a5939))
- carry the chart projection on function_call_output ([89eab08](https://github.com/Eosway/lodestar/commit/89eab08f842ab914999ec119b84d656489b97876))

## [0.3.2](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.1...lodestar-vue@0.3.2) (2026-12-11)

### Features

- carry the run and source order into the projected conversation ([d89b463](https://github.com/Eosway/lodestar/commit/d89b463b53dcad079b14a588249352453524ba68))

## [0.3.1](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.0...lodestar-vue@0.3.1) (2026-12-11)

_`restoreConversation(id, { resume: true })` and `attachRun` re-subscribe from the last event seq the composable remembers, and an attach to a run that already finished settles through reconcile instead of sitting in streaming._

### Features

- rename a conversation through PATCH, forwarded from the run composable ([c30d4ca](https://github.com/Eosway/lodestar/commit/c30d4cad1b9467758ef2186e6d96f387f4697fed))
- attach to a running round from the seq it was left at ([cc1925f](https://github.com/Eosway/lodestar/commit/cc1925fe2be57407dd5bbc6e198fd14078abf61a))

### Bug Fixes

- replay without doubling tool cards or hijacking the conversation ([e84d715](https://github.com/Eosway/lodestar/commit/e84d7151123075822ccb34140a1007674b5e146d))

## [0.3.0](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.2.0...lodestar-vue@0.3.0) (2026-12-10)

### ⚠ BREAKING CHANGES

- **drop the message and confirmation tables and read history from items alone**
- **narrow the confirmation call to confirm/reject**
- **rebuild a conversation from items and decide approvals by item**
- **remove the confirmation call and the confirmation state**

### Features

- narrow the confirmation call to confirm/reject ([0b59c0d](https://github.com/Eosway/lodestar/commit/0b59c0d75bc50b346d876b03cdff8d01f6fd544d))
- continue the current conversation and open a new one explicitly ([580e07a](https://github.com/Eosway/lodestar/commit/580e07a8ccef88b61c0dc93e2b26dc43a556f76c))
- keep a conversation across turns and rebuild one on demand ([3aa7088](https://github.com/Eosway/lodestar/commit/3aa70883ce02e87e460ddd2185ae24b9252ee8c6))
- rebuild a conversation from items and decide approvals by item ([e03a8eb](https://github.com/Eosway/lodestar/commit/e03a8eb86bc3a7b5a8eab78abd245d3010ba427e))

### Bug Fixes

- close the seven review debts on the run composable ([fbe4eed](https://github.com/Eosway/lodestar/commit/fbe4eed5e9ffd048c17cc8217780566df1118f1d))
- collapse the segments of one answer into the stored message ([e74c0da](https://github.com/Eosway/lodestar/commit/e74c0da985b1a1b84d0ec084a1cac4dcb550ae3e))
- keep the approval entry, guard a late decision, and switch conversations cleanly ([4cf2ac2](https://github.com/Eosway/lodestar/commit/4cf2ac29517439d2744ca84ffa5c6f374f9b0601))
- retry the item read, claim local bubbles, and guard a late conversation ([8ddc475](https://github.com/Eosway/lodestar/commit/8ddc4756532c1ca516870e844a0ff2d65b2b0ecb))
- settle the resumed run and clear the awaiting flag ([4e14372](https://github.com/Eosway/lodestar/commit/4e143724d29c532b0c03fbcc82e15620490f1a20))

### Code Refactoring

- remove the confirmation call and the confirmation state ([8dc0f3a](https://github.com/Eosway/lodestar/commit/8dc0f3a9e176e0b4920ea325c658d17f93502d3b))
- drop the message and confirmation tables and read history from items alone ([f5db8ab](https://github.com/Eosway/lodestar/commit/f5db8abb7b653320b32d92e141b707e9c92d5ce2))

## [0.3.0-rc.3](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.0-rc.2...lodestar-vue@0.3.0-rc.3) (2026-12-10)

### Bug Fixes

- close the seven review debts on the run composable ([fbe4eed](https://github.com/Eosway/lodestar/commit/fbe4eed5e9ffd048c17cc8217780566df1118f1d))
- keep the approval entry, guard a late decision, and switch conversations cleanly ([4cf2ac2](https://github.com/Eosway/lodestar/commit/4cf2ac29517439d2744ca84ffa5c6f374f9b0601))
- retry the item read, claim local bubbles, and guard a late conversation ([8ddc475](https://github.com/Eosway/lodestar/commit/8ddc4756532c1ca516870e844a0ff2d65b2b0ecb))
- settle the resumed run and clear the awaiting flag ([4e14372](https://github.com/Eosway/lodestar/commit/4e143724d29c532b0c03fbcc82e15620490f1a20))

## [0.3.0-rc.2](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.3.0-rc.1...lodestar-vue@0.3.0-rc.2) (2026-12-10)

### ⚠ BREAKING CHANGES

- **drop the message and confirmation tables and read history from items alone**
- **rebuild a conversation from items and decide approvals by item**
- **remove the confirmation call and the confirmation state**

### Features

- rebuild a conversation from items and decide approvals by item ([e03a8eb](https://github.com/Eosway/lodestar/commit/e03a8eb86bc3a7b5a8eab78abd245d3010ba427e))

### Code Refactoring

- remove the confirmation call and the confirmation state ([8dc0f3a](https://github.com/Eosway/lodestar/commit/8dc0f3a9e176e0b4920ea325c658d17f93502d3b))
- drop the message and confirmation tables and read history from items alone ([f5db8ab](https://github.com/Eosway/lodestar/commit/f5db8abb7b653320b32d92e141b707e9c92d5ce2))

## [0.3.0-rc.1](https://github.com/Eosway/lodestar/compare/lodestar-vue@0.2.0...lodestar-vue@0.3.0-rc.1) (2026-12-09)

_The panel keeps a conversation across turns and can start a new one explicitly, and its confirmation helper follows the narrowed `confirm`/`reject` call._

### ⚠ BREAKING CHANGES

- **narrow the confirmation call to confirm/reject**

### Features

- narrow the confirmation call to confirm/reject ([0b59c0d](https://github.com/eosway/lodestar/commit/0b59c0d75bc50b346d876b03cdff8d01f6fd544d))
- continue the current conversation and open a new one explicitly ([580e07a](https://github.com/eosway/lodestar/commit/580e07a8ccef88b61c0dc93e2b26dc43a556f76c))
- keep a conversation across turns and rebuild one on demand ([3aa7088](https://github.com/eosway/lodestar/commit/3aa70883ce02e87e460ddd2185ae24b9252ee8c6))

## [0.2.0](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0...lodestar-vue@0.2.0) (2026-12-08)

_First stable release of the 0.2 line: folds in everything from `0.2.0-rc.1` and `0.2.0-rc.2`._

### ⚠ BREAKING CHANGES

- **`UseLodestarTaskRunOptions.onEvent` is removed, and the
  `confirm` / `reject` / `cancel` methods are replaced by `decide(kind, comment?)`.
  `onEvent` fails silently rather than loudly: a consumer that kept a shadow copy
  of tool failures must read `tool.code`, `error.value.code` and
  `confirmationResult.origin === 'abandoned'` instead.**
- **the ui.navigate payload names its query string query, not params -
  params in Vue Router means path segments, and ours never were. The payload also carries
  the toolCallId of the call that asked, so the panel can tell two identical navigations
  apart.
  no migration, direct replacement.**
- **tool.end carries an optional chart field, and a tool declaring
  ui.chart.kind = scatter now needs a numeric x column.
  no migration, direct replacement.**

### Features

- assemble identity headers in the client and rename the composable ([eb86bc4](https://github.com/eosway/lodestar/commit/eb86bc4cdbe955b3f9f944dc5066dbd65b81a966))
- let the model open a page the client declared ([9f9ae25](https://github.com/eosway/lodestar/commit/9f9ae259a92ffb1b0b9b22145d0d512b40d71f47))
- carry a bounded chart projection on the tool result ([eae5eca](https://github.com/eosway/lodestar/commit/eae5eca35d830d1326f3d0f750063b4910c622c2))
- project the tool failure code and the confirmation wait onto the tool state ([5c26bf0](https://github.com/eosway/lodestar/commit/5c26bf05bfe02fa19fccb108dd3d059239e27bc2))

## [0.2.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-vue@0.2.0-rc.1...lodestar-vue@0.2.0-rc.2) (2026-12-08)

_No public changes since 0.2.0-rc.1._

## [0.2.0-rc.1](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0...lodestar-vue@0.2.0-rc.1) (2026-12-07)

### ⚠ BREAKING CHANGES

- **`UseLodestarTaskRunOptions.onEvent` is removed, and the
  `confirm` / `reject` / `cancel` methods are replaced by `decide(kind, comment?)`.
  `onEvent` fails silently rather than loudly: a consumer that kept a shadow copy
  of tool failures must read `tool.code`, `error.value.code` and
  `confirmationResult.origin === 'abandoned'` instead.**
- **the ui.navigate payload names its query string query, not params -
  params in Vue Router means path segments, and ours never were. The payload also carries
  the toolCallId of the call that asked, so the panel can tell two identical navigations
  apart.
  no migration, direct replacement.**
- **tool.end carries an optional chart field, and a tool declaring
  ui.chart.kind = scatter now needs a numeric x column.
  no migration, direct replacement.**

### Features

- assemble identity headers in the client and rename the composable ([eb86bc4](https://github.com/eosway/lodestar/commit/eb86bc4cdbe955b3f9f944dc5066dbd65b81a966))
- let the model open a page the client declared ([9f9ae25](https://github.com/eosway/lodestar/commit/9f9ae259a92ffb1b0b9b22145d0d512b40d71f47))
- carry a bounded chart projection on the tool result ([eae5eca](https://github.com/eosway/lodestar/commit/eae5eca35d830d1326f3d0f750063b4910c622c2))
- project the tool failure code and the confirmation wait onto the tool state ([5c26bf0](https://github.com/eosway/lodestar/commit/5c26bf05bfe02fa19fccb108dd3d059239e27bc2))

### Code Refactoring

- answer a confirmation with one decide call and drop the onEvent hatch ([4e7cc32](https://github.com/eosway/lodestar/commit/4e7cc32eff491c58b645690d9af40d779e884274))
- drop three handles nobody reads ([b305b32](https://github.com/eosway/lodestar/commit/b305b32701aed6dcf95abd859c08306ec6d4073d))

### Tests

- guard the run barrel, the export list and a verify crash ([314d96c](https://github.com/eosway/lodestar/commit/314d96cdc5ecf3326bbb8641306cfd6f52351252))

## 0.1.0 (2026-12-06)

> The first stable release. 0.1.0 is the baseline we commit to; the entries below aggregate the whole project history, and the per-release notes for 0.1.0-rc.1 through rc.4 follow.

### Features

- answer an in-session confirmation from the client side ([69df265](https://github.com/eosway/lodestar/commit/69df265ee60e065f6df81db17c9906d12edb2c38))
- publish a contract entry so one package is enough ([df5fdb7](https://github.com/eosway/lodestar/commit/df5fdb722f5f31ed59f56428aa20554145564ce7))
- carry archive state and route-level error codes ([57c773f](https://github.com/eosway/lodestar/commit/57c773f2fce48753950931b0ea32fb4cc1d4e673))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- let stop reach a run the client can no longer name ([86a807c](https://github.com/eosway/lodestar/commit/86a807cf9c092fc071823725992c5b1c7443eb16))
- cancel and time-bound a run ([23797b1](https://github.com/eosway/lodestar/commit/23797b13a16721b21b5b774e88fb685bc0dcdb64))
- add headless run composable and components ([9b5a579](https://github.com/eosway/lodestar/commit/9b5a5790f4860bdb9a6d47aa6186441a702c28cf))
- hold status at verifying until the record confirms a terminal state ([2fe89ce](https://github.com/eosway/lodestar/commit/2fe89cef6240ed34e47e0217796d56399e86a67e))
- reconcile the terminal status against the authoritative record ([5dff65e](https://github.com/eosway/lodestar/commit/5dff65ee7193de88a016529dde7b327f4b9c0af1))
- send one idempotency key per message and retry once without a response ([1503278](https://github.com/eosway/lodestar/commit/1503278e5b34ce64d6fda6293c33001871d2861f))

### Bug Fixes

- settle an expired run as expired and name the enum field once ([1b028ff](https://github.com/eosway/lodestar/commit/1b028ffdab8ac5f8ca381972fca71f7ba34311c2))
- report expired confirmations and keep their redacted args ([6cc0267](https://github.com/eosway/lodestar/commit/6cc0267a4a2b15d1ad00a1f0dee215691e91d7bd))
- judge an async result by the turn that asked, not by now ([49a4847](https://github.com/eosway/lodestar/commit/49a484778bc34aa7e0b6738ef7dbd36817cea037))
- clear the countdown when the round is reset ([46a82d1](https://github.com/eosway/lodestar/commit/46a82d1e07c6003deab1d2d9a2749bb8f0acf040))
- guard run lifecycle and terminal state ([ced39d1](https://github.com/eosway/lodestar/commit/ced39d18026e7e91d5552947ce58c20f3cb5ebc0))
- keep a confirmation answerable after the stream dies ([df683e9](https://github.com/eosway/lodestar/commit/df683e906f311baab98da6b83dbbb662b2a2d363))
- keep a lost stream from announcing a failure ([1d45ec9](https://github.com/eosway/lodestar/commit/1d45ec954d3f0eb23d57d105378ecd0f65ebd5e8))
- let stop reach a run that is still being created ([96d1521](https://github.com/eosway/lodestar/commit/96d1521c6dde7f8e32330ca28aacf738b79737e3))
- reuse the submission key when the same message comes back ([0a4a2cb](https://github.com/eosway/lodestar/commit/0a4a2cb2873bde7987a1bbe5752687919150615b))

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0-rc.3...lodestar-vue@0.1.0-rc.4) (2026-12-05)

### ⚠ BREAKING CHANGES

- `ToolCard.status` gains `'unknown'`: the run completed, but the card never saw `tool.end`. Exhaustive switches over the old four values need a fifth branch.

### Features

- send one idempotency key per message and retry once without a response ([1503278](https://github.com/eosway/lodestar/commit/1503278e5b34ce64d6fda6293c33001871d2861f))
- publish a contract entry so one package is enough ([df5fdb7](https://github.com/eosway/lodestar/commit/df5fdb722f5f31ed59f56428aa20554145564ce7))
- let stop reach a run the client can no longer name ([86a807c](https://github.com/eosway/lodestar/commit/86a807cf9c092fc071823725992c5b1c7443eb16))

### Bug Fixes

- reuse the submission key when the same message comes back ([0a4a2cb](https://github.com/eosway/lodestar/commit/0a4a2cb2873bde7987a1bbe5752687919150615b))
- keep a lost stream from announcing a failure ([1d45ec9](https://github.com/eosway/lodestar/commit/1d45ec954d3f0eb23d57d105378ecd0f65ebd5e8))
- keep a confirmation answerable after the stream dies ([df683e9](https://github.com/eosway/lodestar/commit/df683e906f311baab98da6b83dbbb662b2a2d363))
- let stop reach a run that is still being created ([96d1521](https://github.com/eosway/lodestar/commit/96d1521c6dde7f8e32330ca28aacf738b79737e3))
- judge an async result by the turn that asked, not by now ([49a4847](https://github.com/eosway/lodestar/commit/49a484778bc34aa7e0b6738ef7dbd36817cea037))

## [0.1.0-rc.3](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0-rc.2...lodestar-vue@0.1.0-rc.3) (2026-12-04)

### ⚠ BREAKING CHANGES

- `terminal` is a discriminated union: read `status` only when `authoritative` is true, otherwise use `provisionalStatus` and wait for the correction.
- `LodestarRunStatus` gains `'verifying'`, the state a run reports when `run.end` arrives and the authoritative record has not been read yet.

### Features

- answer an in-session confirmation from the client side ([69df265](https://github.com/eosway/lodestar/commit/69df265ee60e065f6df81db17c9906d12edb2c38))
- carry archive state and route-level error codes ([57c773f](https://github.com/eosway/lodestar/commit/57c773f2fce48753950931b0ea32fb4cc1d4e673))
- hold status at verifying until the record confirms a terminal state ([2fe89ce](https://github.com/eosway/lodestar/commit/2fe89cef6240ed34e47e0217796d56399e86a67e))
- reconcile the terminal status against the authoritative record ([5dff65e](https://github.com/eosway/lodestar/commit/5dff65ee7193de88a016529dde7b327f4b9c0af1))

### Bug Fixes

- report expired confirmations and keep their redacted args ([6cc0267](https://github.com/eosway/lodestar/commit/6cc0267a4a2b15d1ad00a1f0dee215691e91d7bd))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0-rc.1...lodestar-vue@0.1.0-rc.2) (2026-12-01)

## 0.1.0-rc.1 (2026-12-01)

### Features

- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- cancel and time-bound a run ([23797b1](https://github.com/eosway/lodestar/commit/23797b13a16721b21b5b774e88fb685bc0dcdb64))
- add headless run composable and components ([9b5a579](https://github.com/eosway/lodestar/commit/9b5a5790f4860bdb9a6d47aa6186441a702c28cf))

### Bug Fixes

- guard run lifecycle and terminal state ([ced39d1](https://github.com/eosway/lodestar/commit/ced39d18026e7e91d5552947ce58c20f3cb5ebc0))
