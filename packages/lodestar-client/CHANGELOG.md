# Changelog

## Unreleased (A04-4 authorization and stream control)

- **Breaking**: 移除 `./contract` 子路径与构建入口（不再生成 `dist/contract.js` / `dist/contract.d.ts`）。旧导入去向：`LodestarClient`、`createLodestarClient`、`LodestarError`、`WIRE_ERROR_CODES`、`errorForStatus`、`identityHeaders` 与 client 专属类型（如 `ReauthorizeRunOptions`、`EventStreamCursor`、`SubscribeEventsOptions`）改从 `@eosway/lodestar-client` 根导入；`formatIdentityHeader`、`formatPermissionsHeader`、`IdentityEncodingError` 与 `Identity*` 类型改从 `@eosway/lodestar-spec` 导入；wire DTO（`RunAuthorizationView`、`ReauthorizeRequest`、`ReauthorizeResponse`、`StreamReadyControl` 等）从 client 根或 `@eosway/lodestar-spec` 导入。升级核对：从 client 根导入 SDK、从 spec 导入身份头编解码，并确认旧子路径解析抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`。
- **Breaking**: `stream-ready` 必须为精确五键并携带 `throughSeq`/`terminal`；`onStreamReady` 接收该元数据，`onEnd` 接收 `{lastEventSeq,terminal:true}` 且每订阅最多一次。缺合法 ready 的提前 EOF 与建流后 `reader.read` 失败在启用重连时按同一预算从最近获准游标以 `Last-Event-ID` 恢复（已提交事件不重复、`onEnd` 至多一次；预算耗尽抛可重试 `STREAM_ERROR`）；持久 seq 跳号/错 Run/非法帧等协议错误及取消立即退出。
- 新增 `reauthorizeRun(runId,{blockId,requestRevision},{idempotencyKey})`，并导出 `RunAuthorizationView`、`ReauthorizeRequest`、`ReauthorizeResponse`、`ReauthorizeRunOptions`、`StreamReadyControl`；`requireRunView` 校验可选 `authorization` 精确四字段。
- 503 `authorization_unavailable`、403 `authorization_revoked` 与新增授权/游标 409 为 `retryable:false`；旧 `wire` 错误码保持可读但不再接受新增非法形状。
- 用户回调 `onEvent`/`onDelta` 抛错与传输失败分离：连接尝试仍为 1，不重试，拒绝为 `retryable:false` 的 `STREAM_ERROR`；`onEvent` 未成功应用的事件不推进已提交游标。真实 `reader.read` 失败仍按上述重连预算恢复。
- 升级核对：运行 client unit/contract 与集成验证，确认 3 键 ready 不再被接受、`onEnd` 只在合法终局后一次触发、续权失败保留原等待态而非本地终局。

## [0.4.2](https://github.com/Eosway/lodestar/compare/lodestar-client@0.4.1...lodestar-client@0.4.2) (2026-12-23)

_`@eosway/lodestar-client` has no public API or implementation changes in 0.4.2. The 0.4.1 issued-view stream contract is unchanged: the wait-form execution receipt is rendered by the runtime inside the existing `tool_result` entry and does not add client DTOs, SSE frames or parser branches. It is republished in lockstep with the six-package patch line; the same version completes phases 1–5 of the 0.4.2 test-governance work._

**中文摘要**：`@eosway/lodestar-client` 0.4.2 无公共 API 或实现变更：0.4.1 的 issued 视图流契约不变，wait-form 执行回执由 runtime 在现有 `tool_result` 条目内呈现，不新增客户端 DTO、SSE 帧或解析分支；本包仅随六包补丁版本线同步重发。同版本完成 0.4.2 测试治理 Phase 1–5，改造的是测试分层与门禁，不改变客户端行为。

### Release notes and test governance

- **No package behaviour change**: the framework-agnostic HTTP/SSE client ships unchanged; the bump keeps lockstep versions across the six packages.
- **Phase 1–3, product tests**: client suites were reorganized into explicit unit (SSE cursor/stream state, identity headers) and contract (HTTP errors, SSE frames, capabilities, product surface, export surface) layers, split by scenario, and trimmed to essential contract and safety anchors; client has no integration layer.
- **Phase 4, internal eval toolchain**: the offline eval CLI/runner moved to the private, unpublished `tools/eval` workspace package; `eval:selftest` runs its self-tests and is not part of the release gates.
- **Phase 5, D3 and CI gates**: `scripts/d3-gates.manifest.json` is the validated machine source for the fixed D3 nine steps, the four-leg test workflow (Ubuntu Node 22/24, Windows Node 24, macOS Node 24) and the nine-step release gate (build before contract/integration, no eval/L3). `test:examples` and external `capset-water` asset suites stay explicit and outside D3.

### Known limitations in 0.4.2

- Legacy eval cleanup and slimming of the `tools/eval` self-test suite are not part of 0.4.2; they are deferred to a later release.

## [0.4.1](https://github.com/Eosway/lodestar/compare/lodestar-client@0.4.0...lodestar-client@0.4.1) (2026-12-20)

_`@eosway/lodestar-client` 0.4.1 adopts the runtime v0.4.1 streams and UI command callbacks: it replaces the legacy navigation DTOs with issued views, strictly parses the four-member transient delta union and stream control markers, exposes validated display-only enum labels, and requires idempotency keys for conversation-scoped run submission. It ships in the lockstep six-package release and requires matching spec and runtime packages._

**中文摘要**：`@eosway/lodestar-client` 0.4.1 采用运行时 v0.4.1 流与 UI 命令回调：以 issued 视图替换旧导航 DTO，严格解析四成员瞬态增量并分离 stream-ready 控制标记，校验仅用于展示的枚举标签，并要求带会话的 run 提交提供幂等键。本包随六包同步发布，需与 spec、runtime 配套升级。

### ⚠ BREAKING CHANGES

- **replace the legacy navigation surface with v0.4.1 UI issued events**: `UiNavigateView` and `UiNavigatePayload` are removed from every entry point; use `UiNavigateIssuedView`, `UiHighlightIssuedView` and `UiToastIssuedView`. `subscribeEvents.onDelta` receives the four-member transient union `TransientDeltaFrame`, and durable `ui.navigate.issued` arrives through `onEvent`; legacy durable `ui.navigate` is rejected. See the README migration and stream-control notes for the required caller changes ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))
- **drop `InputSubmissionView.validationErrors`**: 201 input receipts only carry `missing`; field errors arrive as HTTP 400 `invalid_wait_input` with structured `details` inside the response body retained by `LodestarError.details` ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))
- **require an idempotency key for conversation-scoped run submission**: a run request carrying `conversationId` must include an idempotency key; otherwise the server rejects it with HTTP 400 `invalid_idempotency_key` before any write or enqueue. An independent run without `conversationId` may still omit the key ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))

### Features

- parse and strictly guard `message.delta`, `tool.call.generated`, `ui.highlight.issued` and `ui.toast.issued`; malformed known transient frames are diagnosed and dropped without killing the durable stream, unknown event names are ignored, and transient frames never advance cursors ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))
- deliver the non-persistent `stream-ready` control marker through `onStreamReset` / `onStreamReady` so callers can separate catch-up from live commands ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))
- preserve and validate N14 `inputSchema.enumLabels` with own scalar keys, safe prototype-free objects and bounded text; keep N3 default guidance on the exact wait `operationId` ([d21a25d](https://github.com/Eosway/lodestar/commit/d21a25d8ea9833eace51aef8613d2deb20d0c00c))

### Bug Fixes

- ignore blank enum labels while preserving valid labels for display ([5d2c5e9](https://github.com/Eosway/lodestar/commit/5d2c5e9b7b608c58ac7c4afe367ec2bf2cbd42fb))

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

## [0.4.0](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.8...lodestar-client@0.4.0) (2026-12-18)

_`@eosway/lodestar-client` 0.4.0 migrates the HTTP/SSE binding to the runtime v0.4 contract, restores the W6 conversation and capability methods, and replaces legacy run/event DTOs with typed snapshots, waits, decisions, input submissions and durable run events. It ships as part of the lockstep v0.4.0 release (runtime refactor W0–W5e, W6 product conversation surface and B-69 redacted-delta chunking)._

**中文摘要**：`@eosway/lodestar-client` 0.4.0 将 HTTP/SSE 绑定迁移到运行时 v0.4 契约，恢复 W6 会话与能力目录方法，并以新的快照、等待、裁决、补参提交与持久事件类型替换旧运行接口。本包随六包同步发布，整条版本线包含 W0–W5e 运行层重构、W6 产品面与 B-69 分块修复。

### ⚠ BREAKING CHANGES

- **migrate the client API to runtime v0.4**: `createRun` now takes a `CreateRunRequest` instead of a bare string and accepts `idempotencyKey`; `cancelRun` returns `CancelRunResponse`; `getRun` returns `RunView`; `findRunByIdempotencyKey` returns `CreateRunResponse`; `getRunInvocations` returns operation views; `getRunEvents` returns `RunEvent[]`; `listRuns` is removed; and `capabilities()` returns the minimal `CapabilitiesCatalogView` ([f55cb42](https://github.com/Eosway/lodestar/commit/f55cb42d059a50d8fd41b701b92052d07f89b22e))
- **key approvals and forms by run and wait**: `decideApproval(runId, waitId, { decision })` and `submitForm(runId, waitId, { inputVersion, values, idempotencyKey? })` replace the conversation-scoped form submission; `subscribeEvents` now exposes v2 cursors (`EventCursor`, `snapshotLastEventSeq`, `alignTo`), persistent `onEvent`, transient `onDelta` and `onEnd`. Legacy run/event/terminal DTOs and v1 SSE shapes are removed ([f55cb42](https://github.com/Eosway/lodestar/commit/f55cb42d059a50d8fd41b701b92052d07f89b22e))
- **replace the wire error vocabulary**: `WIRE_ERROR_CODES` now carries the 30-code v0.4 set, including wait/decision/input errors and conversation lifecycle/conflict errors; legacy wire codes are removed ([67167d7](https://github.com/Eosway/lodestar/commit/67167d7c0bd731bd1cf2fcb1f44c0fd14cdd6ad0), [c966b1c](https://github.com/Eosway/lodestar/commit/c966b1ce990f8394339b91c7caea668bb538561f), [881976c](https://github.com/Eosway/lodestar/commit/881976c0015fea200e5e53fc29f87b5c5b900234))

### Features

- add typed v0.4 HTTP and SSE bindings for runs, snapshots, waits, decisions, input submissions and durable run events, including reconnect and snapshot-cursor deduplication ([f55cb42](https://github.com/Eosway/lodestar/commit/f55cb42d059a50d8fd41b701b92052d07f89b22e))
- expose wait/decision/input wire error codes for the v0.4 boundary ([67167d7](https://github.com/Eosway/lodestar/commit/67167d7c0bd731bd1cf2fcb1f44c0fd14cdd6ad0))
- restore W6 product conversation and capability bindings: `capabilities()`, create/list/get/rename/archive conversation, `listConversationItems` backed by the N9 entries page, and `{ limit, includeArchived }` list options ([03352db](https://github.com/Eosway/lodestar/commit/03352db41e46c2dfa1b1587de74f4139a2edb38c))
- add conversation lifecycle and conflict wire error codes (`invalid_title`, `invalid_body`, `invalid_archived`, `invalid_include_archived`, `conversation_busy`, `conversation_archived`) ([881976c](https://github.com/Eosway/lodestar/commit/881976c0015fea200e5e53fc29f87b5c5b900234), [c966b1c](https://github.com/Eosway/lodestar/commit/c966b1ce990f8394339b91c7caea668bb538561f))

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

## [0.3.8](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.7...lodestar-client@0.3.8) (2026-12-17)

_No public changes this cycle: client's source is identical to 0.3.7, and it is republished at 0.3.8 simply to keep all six packages on one version line._

## [0.3.7](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.6...lodestar-client@0.3.7) (2026-12-16)

_Partial release: only `@eosway/lodestar-client` and `@eosway/lodestar-vue` move to 0.3.7; spec, core, capset and runtime stay at 0.3.6._

### Features

- `RunSummary` gains optional `needsInput`, present only when the run ended waiting for missing arguments ([2b83049](https://github.com/Eosway/lodestar/commit/2b83049475fe0476f1be1b22d6a6fbdb102aa090))

## [0.3.6](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.5...lodestar-client@0.3.6) (2026-12-16)

_`LodestarClient` gains `submitForm(conversationId, { tool, values, idempotencyKey? })`, posting to `/conversations/:id/forms` and returning `{ formItemId, itemId, seq }`; the new `tool_not_found` and `invalid_arguments` wire codes join the error vocabulary. Nothing else on the client surface changed._

### Features

- let a filled form become a pending call without passing through the model ([4221f9b](https://github.com/Eosway/lodestar/commit/4221f9b67405c04bf444550e027a563e2d7f6292))

## [0.3.5](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.4...lodestar-client@0.3.5) (2026-12-14)

_`archiveConversation(id, archived)` returns `ArchiveConversationResponse` — `archivedAt` on archive, the key absent on unarchive — and `invalid_body` / `invalid_archived` join `WIRE_ERROR_CODES`._

### Features

- archive a conversation instead of deleting it ([681eafc](https://github.com/Eosway/lodestar/commit/681eafc4d7cee42c43829d46cf43c6517d97a08b))

## [0.3.4](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.3...lodestar-client@0.3.4) (2026-12-13)

_No public changes in this patch: the chart projection and its bounds are runtime and spec concerns, and the client republishes so `@eosway/lodestar-vue` can pin the matching 0.3.4 build._

## [0.3.3](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.2...lodestar-client@0.3.3) (2026-12-11)

_`ConversationSummary` gains `pendingApprovalCount` and `updatedAt`, so a list row can badge waiting approvals and last activity without reading items._

### Features

- anchor tool cards to their item and load the whole history ([ea4ddbf](https://github.com/Eosway/lodestar/commit/ea4ddbf7734af284a77c38089a27b8eb055a5939))

## [0.3.2](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.1...lodestar-client@0.3.2) (2026-12-11)

_No wire or type changes: the client is republished so `@eosway/lodestar-vue` can pin the matching 0.3.2 build._

## [0.3.1](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.0...lodestar-client@0.3.1) (2026-12-11)

_Rename and the two conversation fields are the client side of the 0.3.1 server work; no other client code changed._

### Features

- `renameConversation` sends `PATCH /conversations/:id` and checks the response shape ([c30d4ca](https://github.com/Eosway/lodestar/commit/c30d4cad1b9467758ef2186e6d96f387f4697fed))
- `ConversationDetail` declares `activeRunId`, absent when no round is running ([cc1925f](https://github.com/Eosway/lodestar/commit/cc1925fe2be57407dd5bbc6e198fd14078abf61a))

### Bug Fixes

- `RunSummary` declares `conversationId`, which the server already returned ([e84d715](https://github.com/Eosway/lodestar/commit/e84d7151123075822ccb34140a1007674b5e146d))

## [0.3.0](https://github.com/Eosway/lodestar/compare/lodestar-client@0.2.0...lodestar-client@0.3.0) (2026-12-10)

### ⚠ BREAKING CHANGES

- **decide approvals by item and resume in a new run**
- **drop the message and confirmation tables and read history from items alone**
- **narrow the confirmation call to confirm/reject**
- **remove the confirmation call and the confirmation state**

### Features

- narrow the confirmation call to confirm/reject ([0b59c0d](https://github.com/Eosway/lodestar/commit/0b59c0d75bc50b346d876b03cdff8d01f6fd544d))
- give the conversation endpoints a typed surface ([d443943](https://github.com/Eosway/lodestar/commit/d44394350fdc41725d496ca5606c1fa457a970e2))
- name every wire error code, and guard the list structurally ([8582943](https://github.com/Eosway/lodestar/commit/8582943443506270fd892c5de309cc9eee7580bd))
- read conversation items and decide approvals ([6bed971](https://github.com/Eosway/lodestar/commit/6bed9710dbe82c1319b511a709b0d597155f031f))
- decide approvals by item and resume in a new run ([0e12585](https://github.com/Eosway/lodestar/commit/0e1258578cf5fbfb065db2b571e0a69c0bd60efc))

### Bug Fixes

- answer an overflow with the lowercase wire code ([026bdcb](https://github.com/Eosway/lodestar/commit/026bdcb5cf2470a1bb0b01071c90cbb35565d78f))

### Code Refactoring

- remove the confirmation call and the confirmation state ([8dc0f3a](https://github.com/Eosway/lodestar/commit/8dc0f3a9e176e0b4920ea325c658d17f93502d3b))
- drop the message and confirmation tables and read history from items alone ([f5db8ab](https://github.com/Eosway/lodestar/commit/f5db8abb7b653320b32d92e141b707e9c92d5ce2))

## [0.3.0-rc.3](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.0-rc.2...lodestar-client@0.3.0-rc.3) (2026-12-10)

_No public API changes in this cycle: the client contract is untouched; republished to keep the six packages on one version._

## [0.3.0-rc.2](https://github.com/Eosway/lodestar/compare/lodestar-client@0.3.0-rc.1...lodestar-client@0.3.0-rc.2) (2026-12-10)

### ⚠ BREAKING CHANGES

- **decide approvals by item and resume in a new run**
- **drop the message and confirmation tables and read history from items alone**
- **remove the confirmation call and the confirmation state**

### Features

- read conversation items and decide approvals ([6bed971](https://github.com/Eosway/lodestar/commit/6bed9710dbe82c1319b511a709b0d597155f031f))
- decide approvals by item and resume in a new run ([0e12585](https://github.com/Eosway/lodestar/commit/0e1258578cf5fbfb065db2b571e0a69c0bd60efc))

### Bug Fixes

- answer an overflow with the lowercase wire code ([026bdcb](https://github.com/Eosway/lodestar/commit/026bdcb5cf2470a1bb0b01071c90cbb35565d78f))

### Code Refactoring

- remove the confirmation call and the confirmation state ([8dc0f3a](https://github.com/Eosway/lodestar/commit/8dc0f3a9e176e0b4920ea325c658d17f93502d3b))
- drop the message and confirmation tables and read history from items alone ([f5db8ab](https://github.com/Eosway/lodestar/commit/f5db8abb7b653320b32d92e141b707e9c92d5ce2))

## [0.3.0-rc.1](https://github.com/Eosway/lodestar/compare/lodestar-client@0.2.0...lodestar-client@0.3.0-rc.1) (2026-12-09)

_The client speaks the narrowed confirmation call — `confirm`/`reject` instead of `comment` — gains a typed surface for the conversation endpoints, and names every wire error code._

### ⚠ BREAKING CHANGES

- **narrow the confirmation call to confirm/reject**

### Features

- narrow the confirmation call to confirm/reject ([0b59c0d](https://github.com/eosway/lodestar/commit/0b59c0d75bc50b346d876b03cdff8d01f6fd544d))
- give the conversation endpoints a typed surface ([d443943](https://github.com/eosway/lodestar/commit/d44394350fdc41725d496ca5606c1fa457a970e2))
- name every wire error code, and guard the list structurally ([8582943](https://github.com/eosway/lodestar/commit/8582943443506270fd892c5de309cc9eee7580bd))

## [0.2.0](https://github.com/eosway/lodestar/compare/lodestar-client@0.1.0...lodestar-client@0.2.0) (2026-12-08)

_First stable release of the 0.2 line: folds in everything from `0.2.0-rc.1` and `0.2.0-rc.2`._

### ⚠ BREAKING CHANGES

- **`ToolInvocationSummary.purpose` and `AuditEvent.purpose` are
  gone, and `tool_invocations.purpose` is dropped when an existing database is
  opened. There is no migration path for the column value because it never carried
  information, and no way back once dropped.**
- **the ui.navigate payload names its query string query, not params -
  params in Vue Router means path segments, and ours never were. The payload also carries
  the toolCallId of the call that asked, so the panel can tell two identical navigations
  apart.
  no migration, direct replacement.**

### Features

- assemble identity headers in the client and rename the composable ([eb86bc4](https://github.com/eosway/lodestar/commit/eb86bc4cdbe955b3f9f944dc5066dbd65b81a966))
- publish the capability surface shape and read it from the client ([ea610a0](https://github.com/eosway/lodestar/commit/ea610a0a9e5ffa3cc7af9aeeb7e53e3bb92b6073))
- let the model open a page the client declared ([9f9ae25](https://github.com/eosway/lodestar/commit/9f9ae259a92ffb1b0b9b22145d0d512b40d71f47))

## [0.2.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-client@0.2.0-rc.1...lodestar-client@0.2.0-rc.2) (2026-12-08)

### Features

- publish the capability surface shape and read it from the client ([ea610a0](https://github.com/eosway/lodestar/commit/ea610a0a9e5ffa3cc7af9aeeb7e53e3bb92b6073))

## [0.2.0-rc.1](https://github.com/eosway/lodestar/compare/lodestar-client@0.1.0...lodestar-client@0.2.0-rc.1) (2026-12-07)

### ⚠ BREAKING CHANGES

- **`ToolInvocationSummary.purpose` and `AuditEvent.purpose` are
  gone, and `tool_invocations.purpose` is dropped when an existing database is
  opened. There is no migration path for the column value because it never carried
  information, and no way back once dropped.**
- **the ui.navigate payload names its query string query, not params -
  params in Vue Router means path segments, and ours never were. The payload also carries
  the toolCallId of the call that asked, so the panel can tell two identical navigations
  apart.
  no migration, direct replacement.**

### Features

- assemble identity headers in the client and rename the composable ([eb86bc4](https://github.com/eosway/lodestar/commit/eb86bc4cdbe955b3f9f944dc5066dbd65b81a966))
- let the model open a page the client declared ([9f9ae25](https://github.com/eosway/lodestar/commit/9f9ae259a92ffb1b0b9b22145d0d512b40d71f47))

### Code Refactoring

- drop the purpose column that never had a source ([ef97aa9](https://github.com/eosway/lodestar/commit/ef97aa9796622061e15de25d638d9f49acc32bd3))

## 0.1.0 (2026-12-06)

> The first stable release. 0.1.0 is the baseline we commit to; the entries below aggregate the whole project history, and the per-release notes for 0.1.0-rc.1 through rc.4 follow.

### Features

- answer an in-session confirmation from the client side ([69df265](https://github.com/eosway/lodestar/commit/69df265ee60e065f6df81db17c9906d12edb2c38))
- publish a contract entry so one package is enough ([df5fdb7](https://github.com/eosway/lodestar/commit/df5fdb722f5f31ed59f56428aa20554145564ce7))
- add protocol client for runs and SSE ([98a7b33](https://github.com/eosway/lodestar/commit/98a7b3364713c8c473613f46aea0d55510e059d0))
- carry archive state and route-level error codes ([57c773f](https://github.com/eosway/lodestar/commit/57c773f2fce48753950931b0ea32fb4cc1d4e673))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- let stop reach a run the client can no longer name ([86a807c](https://github.com/eosway/lodestar/commit/86a807cf9c092fc071823725992c5b1c7443eb16))
- cancel and time-bound a run ([23797b1](https://github.com/eosway/lodestar/commit/23797b13a16721b21b5b774e88fb685bc0dcdb64))
- make POST /runs idempotent on Idempotency-Key ([98c1331](https://github.com/eosway/lodestar/commit/98c133115f97e9f90ae893322ebe086c60160d55))
- paginate events and query invocations ([5fe9d8b](https://github.com/eosway/lodestar/commit/5fe9d8b920c6192674fd66c684bbc812541eb449))
- record task, step and capset provenance ([4b717d3](https://github.com/eosway/lodestar/commit/4b717d3cd795235aaeb4dbcda08711574e4dd74a))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))

### Bug Fixes

- harden SSE lifecycle and error mapping ([f9a437b](https://github.com/eosway/lodestar/commit/f9a437b0f7009eb6cb34d0967552410f1e89a2c2))
- keep the audit row when a summary cannot be computed ([5cc6393](https://github.com/eosway/lodestar/commit/5cc63933094988a02e1de162a563225dc41bbbba))
- serve run history from the live buffer and page invocations atomically ([720342f](https://github.com/eosway/lodestar/commit/720342f966b6cbd0acdbe272e75077edb1fba09e))
- report aborted runs truthfully and detail tool failures ([f3d6f7b](https://github.com/eosway/lodestar/commit/f3d6f7b16fc7888f4c1a2a09c81c1a337ef29a54))
- report what reconcile and prune actually left behind ([881b6bf](https://github.com/eosway/lodestar/commit/881b6bf568f866ab2c8314b4aa2f5ac18e5f76e1))
- let stop reach a run that is still being created ([96d1521](https://github.com/eosway/lodestar/commit/96d1521c6dde7f8e32330ca28aacf738b79737e3))

### Documentation

- remove README artifact ([84f14ed](https://github.com/eosway/lodestar/commit/84f14ed60e073879b0745c9fd8d0611a6f0139e8))

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-client@0.1.0-rc.3...lodestar-client@0.1.0-rc.4) (2026-12-05)

### Features

- publish a contract entry so one package is enough ([df5fdb7](https://github.com/eosway/lodestar/commit/df5fdb722f5f31ed59f56428aa20554145564ce7))
- let stop reach a run the client can no longer name ([86a807c](https://github.com/eosway/lodestar/commit/86a807cf9c092fc071823725992c5b1c7443eb16))

## [0.1.0-rc.3](https://github.com/eosway/lodestar/compare/lodestar-client@0.1.0-rc.2...lodestar-client@0.1.0-rc.3) (2026-12-04)

### ⚠ BREAKING CHANGES

- `EventPage.items` is typed as `RunEventRecord`, not `SseEnvelope`: history records carry no `v`.
- `RunDetail.archived` is required and `RunSummary.archivedAt` appears only for archived runs.

### Features

- answer an in-session confirmation from the client side ([69df265](https://github.com/eosway/lodestar/commit/69df265ee60e065f6df81db17c9906d12edb2c38))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))
- carry archive state and route-level error codes ([57c773f](https://github.com/eosway/lodestar/commit/57c773f2fce48753950931b0ea32fb4cc1d4e673))
- make POST /runs idempotent on Idempotency-Key ([98c1331](https://github.com/eosway/lodestar/commit/98c133115f97e9f90ae893322ebe086c60160d55))
- paginate events and query invocations ([5fe9d8b](https://github.com/eosway/lodestar/commit/5fe9d8b920c6192674fd66c684bbc812541eb449))

### Bug Fixes

- report aborted runs truthfully and detail tool failures ([f3d6f7b](https://github.com/eosway/lodestar/commit/f3d6f7b16fc7888f4c1a2a09c81c1a337ef29a54))
- report what reconcile and prune actually left behind ([881b6bf](https://github.com/eosway/lodestar/commit/881b6bf568f866ab2c8314b4aa2f5ac18e5f76e1))
- serve run history from the live buffer and page invocations atomically ([720342f](https://github.com/eosway/lodestar/commit/720342f966b6cbd0acdbe272e75077edb1fba09e))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-client@0.1.0-rc.1...lodestar-client@0.1.0-rc.2) (2026-12-01)

## 0.1.0-rc.1 (2026-12-01)

### Features

- add protocol client for runs and SSE ([98a7b33](https://github.com/eosway/lodestar/commit/98a7b3364713c8c473613f46aea0d55510e059d0))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- cancel and time-bound a run ([23797b1](https://github.com/eosway/lodestar/commit/23797b13a16721b21b5b774e88fb685bc0dcdb64))
- record task, step and capset provenance ([4b717d3](https://github.com/eosway/lodestar/commit/4b717d3cd795235aaeb4dbcda08711574e4dd74a))

### Bug Fixes

- harden SSE lifecycle and error mapping ([f9a437b](https://github.com/eosway/lodestar/commit/f9a437b0f7009eb6cb34d0967552410f1e89a2c2))

### Documentation

- remove README artifact ([84f14ed](https://github.com/eosway/lodestar/commit/84f14ed60e073879b0745c9fd8d0611a6f0139e8))

## P02-50 B1

- 新增 `resumeRunCredentials` 与 `ResumeCredentialsRequest` / `ResumeCredentialsResponse` 类型；旧 `reauthorizeRun` 与根导出集合保持不变。
- `LodestarIdentity.permissions` 标记为 deprecated 兼容字段；governed 解析器忽略权限头。
