# Changelog

## [0.4.3](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.4.2...lodestar-spec@0.4.3) (2026-12-30)

**中文摘要**：公开治理 HTTP 双码错误表、Run 授权状态和续权契约，并扩展绑定默认值和显式补交业务凭据的类型。

**English summary.** Adds the governed HTTP error table, run authorization and reauthorization contracts, plus types for binding defaults and explicit credential resubmission.

### ⚠ BREAKING CHANGES

- 治理协议错误统一返回 HTTP 200 JSON，使用数字 `error` 与字符串 `code` 的固定配对，并携带 `Cache-Control: no-store`。直接调用方应在 HTTP 200 中识别并严格校验双码，可使用 `HTTP_ERROR_NUMBERS` 和 `ProtocolErrorResponse`。网关应保留状态、错误体和缓存头。已打开的 SSE 流继续遵循流协议。
- `stream-ready` 现在要求 `v`、`type`、`runId`、`throughSeq` 和 `terminal` 五个字段。

### 公开契约

- `RunView` 与 `run.status` 可投影当前授权块四字段 `state`、`blockId`、`requestRevision`、`deadline`。新增 `ReauthorizeRequest`、`ReauthorizeResponse` 及授权撤销、超时错误码。
- 绑定 schema 增加 `queryDefaults`。新增 `ResumeCredentialsRequest` 与 `ResumeCredentialsResponse`，用于显式补交业务凭据。

## [0.4.2](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.4.1...lodestar-spec@0.4.2) (2026-12-23)

_`@eosway/lodestar-spec` 0.4.2 extends the session view contract for wait-form execution receipts: `ToolResultEntryView` accepts optional owner-visible `userSuppliedInputs` (via `lodestar_wait_form`, `inputVersion`, bounded `fields`, `truncated` and degradation flags), described by the new `ToolUserSuppliedInputsView` and `ToolUserSuppliedInputFieldView` types. No existing field is removed or reshaped. The same version completes phases 1–5 of the 0.4.2 test-governance work, which changes how the spec contract suite is organized and gated, not the wire behaviour beyond this feature._

**中文摘要**：`@eosway/lodestar-spec` 0.4.2 扩展 wait-form 执行回执的会话视图契约：`ToolResultEntryView` 新增可选的宿主生成、仅 owner 可见且已脱敏的 `userSuppliedInputs`（`lodestar_wait_form` 来源、`inputVersion`、有界 `fields`、`truncated` 及降级标记），并新增 `ToolUserSuppliedInputsView`、`ToolUserSuppliedInputFieldView` 类型；不删除或改写既有字段。同版本完成 0.4.2 测试治理 Phase 1–5，改变的是 spec 契约测试的分层与门禁，除本特性外不改 wire 行为。

### Features

- emit wait-form inputs in tool result receipts ([a5380b2](https://github.com/Eosway/lodestar/commit/a5380b2934c226b53543cae8345d8efe0b710106))

### Release notes and test governance

- **Wait-form execution receipt types**: `userSuppliedInputs` is user-originated untrusted data, not a system instruction, authorization, approval, confirmation or proof. Sensitive values are masked as `{ path, masked: true, value: '***' }`. The structure is bounded (at most 256 fields and 4 KiB serialized) and degrades to a truncated preview or a field-less skeleton with `fieldsComplete`, `fieldPathsTruncated` and `omittedFieldCount` flags.
- **Phase 1–3, product tests**: spec suites live in explicit unit and contract layers (spec has no integration layer), giant suites were split by scenario, and assertions were reduced to essential contract and safety anchors. External `capset-water` asset checks remain an explicit external suite with conditional skip and are not counted as D3 coverage.
- **Phase 4, internal eval toolchain**: the offline eval CLI/runner moved to the private, unpublished `tools/eval` workspace package; `eval:selftest` runs its self-tests and is not part of the release gates.
- **Phase 5, D3 and CI gates**: `scripts/d3-gates.manifest.json` is the validated machine source for the fixed D3 nine steps, the four-leg test workflow (Ubuntu Node 22/24, Windows Node 24, macOS Node 24) and the release workflow (nine steps, build before contract/integration, no eval/L3). `test:examples` stays explicit and outside D3.

### Known limitations in 0.4.2

- Legacy eval cleanup and slimming of the `tools/eval` self-test suite are not part of 0.4.2; they are deferred to a later release.

## [0.4.1](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.4.0...lodestar-spec@0.4.1) (2026-12-20)

_`@eosway/lodestar-spec` 0.4.1 freezes the runtime v0.4.1 UI and wait contracts: it retires the legacy `ui.navigate` kinds and views in favour of three UI command kinds and issued views, extends `TransientDeltaFrame` to four variants, adds canonical `toolCallId` linkage and validated `enumLabels`, and separates missing inputs from structured validation errors. It ships in the lockstep six-package release and requires matching runtime, client and Vue upgrades; legacy protocol aliases are not provided._

**中文摘要**：`@eosway/lodestar-spec` 0.4.1 冻结运行时 v0.4.1 的 UI 与等待契约：以三类 UI 命令种类和 issued 视图替换旧 `ui.navigate` 种类与视图，将 `TransientDeltaFrame` 扩为四成员，增加规范 `toolCallId` 关联与受校验的 `enumLabels`，并区分缺失输入和结构化校验错误。本包随六包同步发布，需与 runtime、client、Vue 配套升级，不提供旧协议别名。

### ⚠ BREAKING CHANGES

- **retire the legacy navigation kinds, event and view types**: `ToolKind` no longer accepts `ui.navigate`; use `ui.location`, `ui.target` or `ui.notice`. The durable `ui.navigate` event and `UiNavigateView`/`UiNavigatePayload` exports are removed; `RUN_EVENT_TYPES` replaces them with `ui.navigate.issued` and the new issued views. `TransientDeltaFrame` now requires consumers to handle all four variants: `message.delta`, `tool.call.generated`, `ui.highlight.issued` and `ui.toast.issued` ([bb9a79c](https://github.com/Eosway/lodestar/commit/bb9a79c28ae1fe5932c8cc1ed1ebe61bd60404c9))
- **replace the input receipt and validation-error shape**: `InputSubmissionView.validationErrors` is removed. Field-level validation failures are reported as HTTP 400 `invalid_wait_input` with structured `details` described by the exported `InvalidWaitInputDetails` type; a 201 `InputSubmissionView` carries only `missing` for valid values that still need input ([bb9a79c](https://github.com/Eosway/lodestar/commit/bb9a79c28ae1fe5932c8cc1ed1ebe61bd60404c9), [32ad6fd](https://github.com/Eosway/lodestar/commit/32ad6fdc47cb375e6ba086ece52ae7006a6e91ea))

### Features

- add the typed `UiNavigateIssuedView`, `UiHighlightIssuedView` and `UiToastIssuedView` payloads, the three `ui.location`/`ui.target`/`ui.notice` kinds, and the four-member `TransientDeltaFrame` union for durable and transient runtime channels ([bb9a79c](https://github.com/Eosway/lodestar/commit/bb9a79c28ae1fe5932c8cc1ed1ebe61bd60404c9))
- add optional `toolCallId` linkage to `OperationView`, `AssistantToolCallView`, completed-message tool-call summaries and issued UI views; it identifies the canonical server tool call for display binding and does not participate in authority, idempotency or proof ([bb9a79c](https://github.com/Eosway/lodestar/commit/bb9a79c28ae1fe5932c8cc1ed1ebe61bd60404c9))
- add optional `InputSchemaFieldView.enumLabels` for validated, display-only enum labels with own scalar keys, prototype-safe copies, text bounds and a shared 6 KiB projection budget ([bb9a79c](https://github.com/Eosway/lodestar/commit/bb9a79c28ae1fe5932c8cc1ed1ebe61bd60404c9))

### Bug Fixes

- keep enum labels out of model-visible schemas while retaining them for human-facing wait and capability views ([89e809b](https://github.com/Eosway/lodestar/commit/89e809bc173ee7d77f5dd76df9cdfb845f335c71))
- report missing required inputs separately from structured validation errors, including nested-field missing paths and field errors with safe JSON Pointer paths ([32ad6fd](https://github.com/Eosway/lodestar/commit/32ad6fdc47cb375e6ba086ece52ae7006a6e91ea))

### Release notes and migration

- **Mixed 0.4.0 / 0.4.1 clients are not compatible**: the 0.4.1 kernel retires the legacy durable `ui.navigate` event and its DTO/callback surface. Upgrade `@eosway/lodestar-spec`, `@eosway/lodestar-runtime`, `@eosway/lodestar-client` and `@eosway/lodestar-vue` as one batch; a 0.4.0 panel is incompatible with a 0.4.1 kernel. Keep the kernel on 0.4.0 or move the panel with the consumer follow-up `v41-panel-consumes-041`; no legacy protocol alias or compatibility switch is provided.
- **UI `issued` is not a page acknowledgement**: `ui.navigate.issued` means the server has decided and published the command; Operation `succeeded` does not mean a page opened. Durable navigate events are not replayed as live navigation, while `ui.highlight.issued` and `ui.toast.issued` are transient, are never replayed, and fail closed when no online consumer can receive them. Vue command callbacks fire only for live commands after `stream-ready` and are idempotent per `operationId`; client consumers must handle all four transient frame variants.
- **N7 conversation-scoped runs require an idempotency key**: a run-submission request carrying `conversationId` must include `Idempotency-Key`; a missing key is rejected with HTTP 400 `invalid_idempotency_key` before any write or enqueue. Replaying the same key and body returns the original receipt, a different body conflicts, and an independent run without `conversationId` may still omit the key.
- **N3 and wait-input errors are atomic**: the N3 `Idempotency-Key` must equal the bound `operationId`, and a same-key replay returns the original receipt. Any field validation error returns HTTP 400 `invalid_wait_input` with structured `details` (`missing` plus `errors`) without advancing the wait/input version or creating an empty wait; only valid values with missing fields receive a 201 receipt and a new input wait. Error details never echo submitted values.
- **Database migration**: an existing 0.4.0 SQLite database receives a versioned in-transaction migration on upgrade. The `runtime_operations`, `runtime_waits`, `runtime_audit_log` and `runtime_events` CHECK constraints are rebuilt while preserving old row content and sequence numbers, and `runtime_operations` gains nullable `tool_call_id` plus a partial unique index; historical `ui.navigate` values remain readable but are never written by new code. Stop the service and back up the database, including `-wal`/`-shm` or a `VACUUM INTO` copy, before upgrading; rollback means stopping the service, reverting the whole batch and restoring that backup.

### Known limitations in 0.4.1

- **Automatic context compression is not wired (B-70)**: the persistent compression model, coverage validation and projection exist, but the executor is not included in 0.4.1, so long context returns `CONTEXT_OVERFLOW` instead of being auto-summarized. Do not claim the context-compression goal is complete.
- **Usage is not included (B-67)**: usage DTOs, accumulation and queries are not implemented in 0.4.1 and are deferred to follow-up work; usage statistics must not be presented as available.
- **Test-suite governance is deferred (B-76)**: the broad Windows/Node 24 test-suite reliability and test-governance work remains planned for 0.4.2. Only a narrow, test-only timeout stabilization for the final gate is included; B-76 is not claimed fixed.
- **The real-model L3 gate is partial**: live `fast` passed 12/12 and `full` passed 80/80, but the natural-missing read/add samples prove only the initial natural missing-argument → correct tool → `waiting`/`awaiting_input` with zero transport requests. They are single-turn samples and do not re-verify N3 input supplementation → N2 approval → successful write; that generic downstream lifecycle is covered by the offline `eval:harness` (including L1), not by new live evidence.
- **One c-alias branch is not live-covered**: in `c-alias-device`, live `fast` 3/3 and `full` 20/20 all took the zero-call direct-answer branch; no sample took the second-turn `device.list` branch, so its real-model stability cannot be judged from this gate.
- **No real business backend or full UI validation**: the L3 gate ran only the four `l3-core` cases against a controlled stub/recording gateway, not a real business backend, and does not prove real backend data side effects. Legacy `eval:fast`/`eval:full`, real browser/Vue panel behavior and other case families were not run in this gate.

## [0.4.0](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.8...lodestar-spec@0.4.0) (2026-12-18)

_`@eosway/lodestar-spec` 0.4.0 replaces the legacy task and SSE vocabulary with the runtime v0.4 contract: six-state runs, ten-state operations, waits, decisions, input submissions, durable session entries and v2 run events. It adds the W6 product conversation and capability-catalog DTOs, `OPERATION_OUTCOME_UNKNOWN` and the optional `businessFailure` binding declaration. It ships as part of the lockstep v0.4.0 release (runtime refactor W0–W5e, W6 product conversation surface and B-69 redacted-delta chunking)._

**中文摘要**：`@eosway/lodestar-spec` 0.4.0 用运行时 v0.4 契约替换旧任务与 SSE 词表，新增 W6 会话与能力目录 DTO、`OPERATION_OUTCOME_UNKNOWN` 与 `businessFailure` 绑定声明；六包同步发布，整条版本线包含运行层重构（W0–W5e）、W6 产品面与 B-69 分块修复。

### ⚠ BREAKING CHANGES

- **retire the legacy task, item and v1 SSE contract**: `TaskStatus`, `Item`/`ItemType`, the task-state matrix and the v1 `SseEnvelope`/`LodestarEvent` payload types are removed. `RunStatus`/`RUN_STATUSES` now carry six lowercase states (`queued`, `running`, `waiting`, `completed`, `failed`, `cancelled`), and the event contract is v2: ten durable `RunEvent` types plus the transient `message.delta` frame ([e0f04b5](https://github.com/Eosway/lodestar/commit/e0f04b516a2c8af27955262529a72668cbb50399))
- **narrow the public capability response**: N14 returns `CapabilitiesCatalogView` with only `tools`; `CapabilitiesView` remains an internal diagnostic shape and is no longer the `/capabilities` response ([0d68c69](https://github.com/Eosway/lodestar/commit/0d68c694a855310673bbe3e7f3bf2da6f1c795d1))

### Features

- add the runtime v0.4 contract types and vocabularies: run, operation, wait, decision, input and session views, v2 event payloads, HTTP DTOs and wait wire-error codes ([61c0e89](https://github.com/Eosway/lodestar/commit/61c0e8905e88688299f40d4db5c8e8c3e5c17860))
- add `OPERATION_OUTCOME_UNKNOWN` as a task-level outcome code that is never automatically retried ([61c0e89](https://github.com/Eosway/lodestar/commit/61c0e8905e88688299f40d4db5c8e8c3e5c17860))
- accept an optional `businessFailure` declaration (`httpStatuses`/`when`) on HTTP binding schemas ([61c0e89](https://github.com/Eosway/lodestar/commit/61c0e8905e88688299f40d4db5c8e8c3e5c17860))
- add W6 product conversation DTOs (summary, detail, list, create, rename and archive) and `CapabilitiesCatalogView` ([0d68c69](https://github.com/Eosway/lodestar/commit/0d68c694a855310673bbe3e7f3bf2da6f1c795d1))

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

## [0.3.8](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.6...lodestar-spec@0.3.8) (2026-12-17)

_`ERROR_CODES` grows by `CONFIRMATION_SUPERSEDED` (HTTP 409): the terminal outcome for a pending call replaced by a newer form submission. The `function_call_output` payload whitelist now accepts `missing` — the list of required arguments a schema violation left unfilled, so a refreshed conversation can rebuild the form._

### Features

- accept an optional `missing` list on the `function_call_output` payload ([ec440c6](https://github.com/Eosway/lodestar/commit/ec440c66f307ecfabd7d9f8dea34713c1de8c262))

### Bug Fixes

- add `CONFIRMATION_SUPERSEDED` to `ERROR_CODES` (HTTP 409) for a pending call replaced by a newer form submission ([48ff32b](https://github.com/Eosway/lodestar/commit/48ff32b7848c99ef6352a8a3a605048870ce91e1))

## [0.3.6](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.5...lodestar-spec@0.3.6) (2026-12-16)

_`ERROR_CODES` grows 24 → 26 with `TOOL_NOT_FOUND` (404) and `INVALID_ARGUMENTS` (400); `ITEM_TYPES` gains `form_submission` (prefix `form_`). Breaking: confirmation cards now carry a `kind` from the `CONFIRMATION_CARDS` word list, and `card: 'delete'` requires an irreversible tool in the schema. The capability view ships a trimmed `inputSchema` bounded at 6 KiB, `tool.end` may list every `missing` required argument, `run.end` may carry `needsInput`, and `retryableCodes` no longer accepts `TOOL_NOT_FOUND` or `INVALID_ARGUMENTS`._

### ⚠ BREAKING CHANGES

- **give a confirmation card a kind so the panel can grade it**

### Features

- report which required arguments are missing, not just that one is ([54096d7](https://github.com/Eosway/lodestar/commit/54096d7eaac47ae475b5202f3385155a559790c2))
- let a filled form become a pending call without passing through the model ([4221f9b](https://github.com/Eosway/lodestar/commit/4221f9b67405c04bf444550e027a563e2d7f6292))
- give a confirmation card a kind so the panel can grade it ([1147ead](https://github.com/Eosway/lodestar/commit/1147ead13378360508a19aeb4cf498abbecbbf0d))
- project a tool input schema small enough to ship to the panel ([db5a21c](https://github.com/Eosway/lodestar/commit/db5a21c29999251990b76cd60681d485388efcb6))

### Bug Fixes

- stop offering a retry for codes that can never succeed on retry ([f25507c](https://github.com/Eosway/lodestar/commit/f25507c48ddf0441e655f51e80b396864e143b3d))

## [0.3.5](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.4...lodestar-spec@0.3.5) (2026-12-14)

_`ERROR_CODES` shrinks from 25 to 24: `CONFIRMATION_REJECTED` and `CONFIRMATION_CANCELLED` are retired, and the item-level `USER_REJECTED` outcome code joins with the same 500 mapping as `RUN_CANCELLED`. The `retryableCodes` allowlist in `tool.schema.json` follows._

### ⚠ BREAKING CHANGES

- **retire two dead confirmation codes and add USER_REJECTED**

### Features

- retire two dead confirmation codes and add USER_REJECTED ([ad76b45](https://github.com/Eosway/lodestar/commit/ad76b45cdd6a020d9318368fa45df7fa083f9dcd))

## [0.3.4](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.3...lodestar-spec@0.3.4) (2026-12-13)

_The chart projection now carries three hard bounds — 8 series, labels of at most 64 code points, and 32 KiB for the whole chart — and the spec parsers enforce the same limits._

### Features

- bound the chart projection ([04b9865](https://github.com/Eosway/lodestar/commit/04b986521ffc851ec3fb77ea61e356bd23a5d539))

### Documentation

- say what happens to the chart projection now ([47e6048](https://github.com/Eosway/lodestar/commit/47e60480ef87077de303c1392d28a483b9cc8795))

## [0.3.3](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.2...lodestar-spec@0.3.3) (2026-12-11)

_The wire types grow two additive keys: `function_call_output` now carries `elapsedMs`/`waitMs`/`code` and, on a successful call, the same bounded `chart` projection the live stream shows. Old payloads parse unchanged._

### Features

- let a tool output carry its timing and an abort code ([6383766](https://github.com/Eosway/lodestar/commit/6383766d85b3029d1d213059b9e83a5b2e43e164))
- carry the chart projection on function_call_output ([89eab08](https://github.com/Eosway/lodestar/commit/89eab08f842ab914999ec119b84d656489b97876))

## [0.3.2](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.1...lodestar-spec@0.3.2) (2026-12-11)

_The published protocol shape is unchanged in this patch; it is republished so the 0.3.2 line stays in lockstep with the packages that carry it._

## [0.3.1](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.0...lodestar-spec@0.3.1) (2026-12-11)

_No public changes in this cycle: the wire types are untouched, and this release republishes `0.3.1` so the six packages stay on one version._

## [0.3.0](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.2.0...lodestar-spec@0.3.0) (2026-12-10)

### ⚠ BREAKING CHANGES

- **delete the prose history channel and the blocking confirmation gate**
- **make run.start conversationId optional and ban the runId stand-in**
- **own the confirmation decision and record vocabularies**

### Features

- type the history trace and bind payloads at the emit boundary ([69f71bc](https://github.com/Eosway/lodestar/commit/69f71bc7aab483ff8d9161346ad899e1205b0a98))
- add the item model for conversations ([852f655](https://github.com/Eosway/lodestar/commit/852f65559a4015641e7c9a11604ef2a3abd46b9d))
- let item.appended carry the role of a message ([8168d40](https://github.com/Eosway/lodestar/commit/8168d40f41468493dcc293e50404136de19d09be))
- make run.start conversationId optional and ban the runId stand-in ([42be032](https://github.com/Eosway/lodestar/commit/42be0323164d5cb5d3fa5214a7fda21fa1ce65f2))
- own the confirmation decision and record vocabularies ([bad0410](https://github.com/Eosway/lodestar/commit/bad04105c10ae422b5e02c0e785290592e861980))

### Code Refactoring

- delete the prose history channel and the blocking confirmation gate ([2c76693](https://github.com/Eosway/lodestar/commit/2c76693f03b1880310d7c4b5db48617f33a39314))

## [0.3.0-rc.3](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.0-rc.2...lodestar-spec@0.3.0-rc.3) (2026-12-10)

_No public API changes in this cycle: the fixes all landed in `lodestar-vue`, so spec republishes to keep the six packages on one version._

## [0.3.0-rc.2](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.3.0-rc.1...lodestar-spec@0.3.0-rc.2) (2026-12-10)

### ⚠ BREAKING CHANGES

- **delete the prose history channel and the blocking confirmation gate**

### Features

- add the item model for conversations ([852f655](https://github.com/Eosway/lodestar/commit/852f65559a4015641e7c9a11604ef2a3abd46b9d))
- let item.appended carry the role of a message ([8168d40](https://github.com/Eosway/lodestar/commit/8168d40f41468493dcc293e50404136de19d09be))

### Code Refactoring

- delete the prose history channel and the blocking confirmation gate ([2c76693](https://github.com/Eosway/lodestar/commit/2c76693f03b1880310d7c4b5db48617f33a39314))

## [0.3.0-rc.1](https://github.com/Eosway/lodestar/compare/lodestar-spec@0.2.0...lodestar-spec@0.3.0-rc.1) (2026-12-09)

_Settles the wire contract for conversations: `run.start.conversationId` becomes optional, the runId stand-in is banned, the confirmation decision and record vocabularies are owned here, and the history trace is typed where events are emitted._

### ⚠ BREAKING CHANGES

- **make run.start conversationId optional and ban the runId stand-in**
- **own the confirmation decision and record vocabularies**

### Features

- type the history trace and bind payloads at the emit boundary ([69f71bc](https://github.com/eosway/lodestar/commit/69f71bc7aab483ff8d9161346ad899e1205b0a98))
- make run.start conversationId optional and ban the runId stand-in ([42be032](https://github.com/eosway/lodestar/commit/42be0323164d5cb5d3fa5214a7fda21fa1ce65f2))
- own the confirmation decision and record vocabularies ([bad0410](https://github.com/eosway/lodestar/commit/bad04105c10ae422b5e02c0e785290592e861980))

## [0.2.0](https://github.com/eosway/lodestar/compare/lodestar-spec@0.1.0...lodestar-spec@0.2.0) (2026-12-08)

_First stable release of the 0.2 line: folds in everything from `0.2.0-rc.1` and `0.2.0-rc.2`._

### ⚠ BREAKING CHANGES

- **`/capabilities` 的 `tools` 从字符串数组改成
  `{name,title,kind,ui?}` 对象数组，任何按字符串读取它的客户端必须同步改。**
- **`tool.end.elapsedMs` no longer includes the confirmation
  wait; on a call that stopped for a person it now reports only the outbound
  request and the verification. Readers that showed `elapsedMs` as "how long the
  call took" must add `waitMs` instead.**
- **the ui.navigate payload names its query string query, not params -
  params in Vue Router means path segments, and ours never were. The payload also carries
  the toolCallId of the call that asked, so the panel can tell two identical navigations
  apart.
  no migration, direct replacement.**
- **tool.end carries an optional chart field, and a tool declaring
  ui.chart.kind = scatter now needs a numeric x column.
  no migration, direct replacement.**

### Features

- publish the capability surface shape and read it from the client ([ea610a0](https://github.com/eosway/lodestar/commit/ea610a0a9e5ffa3cc7af9aeeb7e53e3bb92b6073))
- let the model open a page the client declared ([9f9ae25](https://github.com/eosway/lodestar/commit/9f9ae259a92ffb1b0b9b22145d0d512b40d71f47))
- record how long a tool call waited for confirmation ([725dc74](https://github.com/eosway/lodestar/commit/725dc7407d0a6bdae1d0cae0bab0738e255d0268))
- carry a bounded chart projection on the tool result ([eae5eca](https://github.com/eosway/lodestar/commit/eae5eca35d830d1326f3d0f750063b4910c622c2))
- name a non-JSON upstream response, and keep tool details in one type ([cf43363](https://github.com/eosway/lodestar/commit/cf43363d1cf8e4afeb1eeff2cca0ebd658bafa09))
- describe a tool in capabilities with its title and its ui hints ([98935ff](https://github.com/eosway/lodestar/commit/98935ff4c70d750f81796ba7ae651f8de646a70a))

### Bug Fixes

- time a tool call from the gate, not from the request ([25466b5](https://github.com/eosway/lodestar/commit/25466b5628d3721dd9beac1d14ba048a7d3ce159))

## [0.2.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-spec@0.2.0-rc.1...lodestar-spec@0.2.0-rc.2) (2026-12-08)

### Features

- publish the capability surface shape and read it from the client ([ea610a0](https://github.com/eosway/lodestar/commit/ea610a0a9e5ffa3cc7af9aeeb7e53e3bb92b6073))
- name a non-JSON upstream response, and keep tool details in one type ([cf43363](https://github.com/eosway/lodestar/commit/cf43363d1cf8e4afeb1eeff2cca0ebd658bafa09))

## [0.2.0-rc.1](https://github.com/eosway/lodestar/compare/lodestar-spec@0.1.0...lodestar-spec@0.2.0-rc.1) (2026-12-07)

### ⚠ BREAKING CHANGES

- **`/capabilities` 的 `tools` 从字符串数组改成
  `{name,title,kind,ui?}` 对象数组，任何按字符串读取它的客户端必须同步改。**
- **`tool.end.elapsedMs` no longer includes the confirmation
  wait; on a call that stopped for a person it now reports only the outbound
  request and the verification. Readers that showed `elapsedMs` as "how long the
  call took" must add `waitMs` instead.**
- **the ui.navigate payload names its query string query, not params -
  params in Vue Router means path segments, and ours never were. The payload also carries
  the toolCallId of the call that asked, so the panel can tell two identical navigations
  apart.
  no migration, direct replacement.**
- **tool.end carries an optional chart field, and a tool declaring
  ui.chart.kind = scatter now needs a numeric x column.
  no migration, direct replacement.**

### Features

- let the model open a page the client declared ([9f9ae25](https://github.com/eosway/lodestar/commit/9f9ae259a92ffb1b0b9b22145d0d512b40d71f47))
- record how long a tool call waited for confirmation ([725dc74](https://github.com/eosway/lodestar/commit/725dc7407d0a6bdae1d0cae0bab0738e255d0268))
- carry a bounded chart projection on the tool result ([eae5eca](https://github.com/eosway/lodestar/commit/eae5eca35d830d1326f3d0f750063b4910c622c2))
- describe a tool in capabilities with its title and its ui hints ([98935ff](https://github.com/eosway/lodestar/commit/98935ff4c70d750f81796ba7ae651f8de646a70a))

### Bug Fixes

- time a tool call from the gate, not from the request ([25466b5](https://github.com/eosway/lodestar/commit/25466b5628d3721dd9beac1d14ba048a7d3ce159))

## 0.1.0 (2026-12-06)

> The first stable release. 0.1.0 is the baseline we commit to; the entries below aggregate the whole project history, and the per-release notes for 0.1.0-rc.1 through rc.4 follow.

### ⚠ BREAKING CHANGES

- **a capset whose read tools declare audit: {} no longer loads.
  Existing assets must state logInput explicitly, including when it is false. No
  migration, direct replacement.**

### Features

- load and validate capsets from disk ([6cb8933](https://github.com/eosway/lodestar/commit/6cb8933f960b021afdb41d9eabc869214ebfe440))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- support path placeholders in binding paths ([e9aa74f](https://github.com/eosway/lodestar/commit/e9aa74f6823a02eacf055b77535ebb6d624e5f85))
- validate tool output and honour retryable codes ([d3d149e](https://github.com/eosway/lodestar/commit/d3d149e7d0c810a59992cf91afa13797969f6f56))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- cap tool calls per run ([f943a8e](https://github.com/eosway/lodestar/commit/f943a8e4da585d80ebaa99fd532ae98d31ad1c50))
- pause a run for an in-session confirmation and mint the token ([46663df](https://github.com/eosway/lodestar/commit/46663df637d3d83f744f5800b1a125da0a26d5cc))
- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))
- let the tool gate wait for an in-session confirmation ([8694d59](https://github.com/eosway/lodestar/commit/8694d59797942cdc36de3f65570ace31c9b08108))
- require an explicit audit decision from read tools ([a943e99](https://github.com/eosway/lodestar/commit/a943e998d89a8858cd75c5d9cdf7cf890c8c6a4c))
- verify confirmation tokens instead of checking presence ([8fbd5a5](https://github.com/eosway/lodestar/commit/8fbd5a59c9baaa3f99ed1a3bf1427ef7f6445a83))
- own the identity header codec in one place ([9b76d97](https://github.com/eosway/lodestar/commit/9b76d975339700d516ae29d5a6a72ca84bb593fe))
- add contracts with tsdown build and vitest tests ([c6e928c](https://github.com/eosway/lodestar/commit/c6e928c721504bd40f496cce61d0d92c587a40bb))
- add json schemas for tool, binding and capset ([8c940c0](https://github.com/eosway/lodestar/commit/8c940c0d4c0cba8a4c61ca2814222ad3272f5684))
- split capset manifest into asset and index ([f379268](https://github.com/eosway/lodestar/commit/f379268d428c76926590298069c768f9f2b6b59e))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))
- classify upstream 401 as unauthorized ([54d0ff1](https://github.com/eosway/lodestar/commit/54d0ff187ea114a6d90f18bc98ed1146687c6d59))
- close governance bypasses ([332c723](https://github.com/eosway/lodestar/commit/332c72357fe5fea3627f646df8261233e62725a0))
- keep the audit row when a summary cannot be computed ([5cc6393](https://github.com/eosway/lodestar/commit/5cc63933094988a02e1de162a563225dc41bbbba))
- report aborted runs truthfully and detail tool failures ([f3d6f7b](https://github.com/eosway/lodestar/commit/f3d6f7b16fc7888f4c1a2a09c81c1a337ef29a54))
- report expired confirmations and keep their redacted args ([6cc0267](https://github.com/eosway/lodestar/commit/6cc0267a4a2b15d1ad00a1f0dee215691e91d7bd))

### Documentation

- state that a tool must declare its audit granularity ([bb2c8fd](https://github.com/eosway/lodestar/commit/bb2c8fdfe088919c946d74673a5bf35b68fe0895))

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-spec@0.1.0-rc.3...lodestar-spec@0.1.0-rc.4) (2026-12-05)

### ⚠ BREAKING CHANGES

- Read tools must now declare `audit.logInput` explicitly. A tool that leaves `audit` out, or omits `logInput`, fails to load — the default is "do not record", and "do not record" now has to be chosen.

### Features

- support path placeholders in binding paths ([e9aa74f](https://github.com/eosway/lodestar/commit/e9aa74f6823a02eacf055b77535ebb6d624e5f85))
- own the identity header codec in one place ([9b76d97](https://github.com/eosway/lodestar/commit/9b76d975339700d516ae29d5a6a72ca84bb593fe))
- require an explicit audit decision from read tools ([a943e99](https://github.com/eosway/lodestar/commit/a943e998d89a8858cd75c5d9cdf7cf890c8c6a4c))

## [0.1.0-rc.3](https://github.com/eosway/lodestar/compare/lodestar-spec@0.1.0-rc.2...lodestar-spec@0.1.0-rc.3) (2026-12-04)

### ⚠ BREAKING CHANGES

- `audit.level` is gone: declare `logInput`/`logOutput` instead, and write kinds must set both to `true`.
- `resourceScope` is gone: every source now declares `dataScope` (`actor` or `global`), and the server refuses to load a capset whose binding path has no source.
- `tool.end.resultSummary` is gone: nothing ever produced it.
- `confirmation.strategy` and `secondApprovalAbove` are gone.
- `retryableCodes` is now a closed list of the 19 error codes, and declaring it replaces the default set rather than extending it.
- New error codes: `OUTPUT_INVALID`, `CONFIRMATION_INVALID`, `CONFIRMATION_REJECTED`, `CONFIRMATION_CANCELLED`. New events: `confirmation.required`, `confirmation.expired`.

### Features

- pause a run for an in-session confirmation and mint the token ([46663df](https://github.com/eosway/lodestar/commit/46663df637d3d83f744f5800b1a125da0a26d5cc))
- let the tool gate wait for an in-session confirmation ([8694d59](https://github.com/eosway/lodestar/commit/8694d59797942cdc36de3f65570ace31c9b08108))
- verify confirmation tokens instead of checking presence ([8fbd5a5](https://github.com/eosway/lodestar/commit/8fbd5a59c9baaa3f99ed1a3bf1427ef7f6445a83))
- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))
- validate tool output and honour retryable codes ([d3d149e](https://github.com/eosway/lodestar/commit/d3d149e7d0c810a59992cf91afa13797969f6f56))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))

### Bug Fixes

- report expired confirmations and keep their redacted args ([6cc0267](https://github.com/eosway/lodestar/commit/6cc0267a4a2b15d1ad00a1f0dee215691e91d7bd))
- report aborted runs truthfully and detail tool failures ([f3d6f7b](https://github.com/eosway/lodestar/commit/f3d6f7b16fc7888f4c1a2a09c81c1a337ef29a54))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-spec@0.1.0-rc.1...lodestar-spec@0.1.0-rc.2) (2026-12-01)

### Build

- republish with type declarations emitted by tsdown

## 0.1.0-rc.1 (2026-12-01)

### Features

- load and validate capsets from disk ([6cb8933](https://github.com/eosway/lodestar/commit/6cb8933f960b021afdb41d9eabc869214ebfe440))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- cap tool calls per run ([f943a8e](https://github.com/eosway/lodestar/commit/f943a8e4da585d80ebaa99fd532ae98d31ad1c50))
- add contracts with tsdown build and vitest tests ([c6e928c](https://github.com/eosway/lodestar/commit/c6e928c721504bd40f496cce61d0d92c587a40bb))
- add json schemas for tool, binding and capset ([8c940c0](https://github.com/eosway/lodestar/commit/8c940c0d4c0cba8a4c61ca2814222ad3272f5684))
- split capset manifest into asset and index ([f379268](https://github.com/eosway/lodestar/commit/f379268d428c76926590298069c768f9f2b6b59e))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))
- classify upstream 401 as unauthorized ([54d0ff1](https://github.com/eosway/lodestar/commit/54d0ff187ea114a6d90f18bc98ed1146687c6d59))
- close governance bypasses ([332c723](https://github.com/eosway/lodestar/commit/332c72357fe5fea3627f646df8261233e62725a0))
