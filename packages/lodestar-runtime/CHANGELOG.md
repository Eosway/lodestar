# Changelog

## Migration to Capset A1 (breaking, next release; version/release handled separately)

Capset compilation, validation, registry, labels and file loading were fully migrated to `@eosway/lodestar-capset` / `@eosway/lodestar-capset/node`. The old runtime surface is removed with no alias, re-export or compatibility shim.

### ⚠ BREAKING CHANGES

- **runtime root no longer exports Capset values**: `CapsetLoadError`, `ToolRegistry`, `bindingLabel`, `compileCapset`, `compileIndex`, `dataScopeReport`, `endpointLabel`, `validateManifest`. Import them from `@eosway/lodestar-capset`.
- **runtime root no longer exports Capset compile/validation/registry types**: `CapsetFiles`, `CapsetIssue`, `CapsetLoadErrorOptions`, `CompileCapsetOptions`, `CompiledCapset`, `CompiledLeaf`, `CompiledIndex`, `CompiledMember`, `DataScopeEndpoint`, `DataScopePolicy`, `DataScopeReport`, `MemberCompileInput`, `MissingMember`, `PendingVerify`, `SchemaSet`, `UncoveredBinding`, `CapsetDiagnostic`, `RegisteredTool`, `ToolProvenance`, `InputCheck`, `InputValidator`, `OutputCheck`, `OutputValidator`. Import them from `@eosway/lodestar-capset`; runtime execution boundaries use `ToolRegistryView` (read-only).
- **`@eosway/lodestar-runtime/node` is removed**: `loadCapset` and `LoadCapsetOptions` move to `@eosway/lodestar-capset/node`. Runtime tarballs no longer include `dist/node` and the subpath import fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- **`RuntimeContext.registry` is narrowed to `ToolRegistryView`**: `{ get, has, names, values, manifests }`; runtime can no longer call `register`. `ToolRegistry` (mutable compile/assembly registry) lives in `@eosway/lodestar-capset`.

### Unchanged by this migration

- `bindingRevision` and capability revision synthesis remain in the server assembly with byte-identical output; `capabilityRevision = manifest.version`.
- Input error paths/messages/missing order/truncation, binding/revision/schema/labels/dataScope validation, runtime capability selection and all public API/SSE/HTTP behaviour are preserved; the 15 governance routes (N1–N15) are unchanged.
- `PLACEHOLDER`, `PathParamMissError`, `placeholdersOf`, `fillPath` moved to `@eosway/lodestar-core` as shared pure rules and remain re-exported from the runtime root for existing runtime execution callers; this is not a Capset compatibility alias.
- `ajv` is no longer a runtime production dependency; it remains a devDependency for the existing governance-classification contract test. Package versions and release tags are not changed by this migration card.

## [0.4.2](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.4.1...lodestar-runtime@0.4.2) (2026-12-23)

_`@eosway/lodestar-runtime` 0.4.2 attaches wait-form user inputs to the tool result execution receipt: a `tool_result` may carry optional, bounded, redacted `userSuppliedInputs`, and the model-visible projection renders them as a delimited `[lodestar-tool-execution-receipt:v1]` JSON block inside the same `toolResult` message, before the result text, instead of a separate post-result user-input echo. Execution results, statuses and governance decisions are unchanged. The same version completes phases 1–5 of the 0.4.2 test-governance work._

**中文摘要**：`@eosway/lodestar-runtime` 0.4.2 将 wait-form 用户输入并入工具结果执行回执：`tool_result` 可携带可选、有界且已脱敏的 `userSuppliedInputs`，模型可见投影在同一 `toolResult` 消息内、结果正文之前渲染受定界符包裹的 `[lodestar-tool-execution-receipt:v1]` JSON 块，新提交不再于结果之后另发 user_input 回显；执行结果、状态与治理决策不变。同版本完成 0.4.2 测试治理 Phase 1–5，不改变本包运行行为（除本特性外）。

### Features

- emit wait-form inputs in tool result receipts ([a5380b2](https://github.com/Eosway/lodestar/commit/a5380b2934c226b53543cae8345d8efe0b710106))

### Release notes and test governance

- **Same-message execution receipt**: when a real wait-form input submission exists, the runtime validates and normalizes `userSuppliedInputs` (`via: 'lodestar_wait_form'`, `inputVersion`, `fields`, `truncated`), caps it at 256 fields and 4 KiB serialized, masks sensitive fields as `{ path, masked: true, value: '***' }`, and degrades to a truncated preview or a field-less skeleton with `fieldsComplete`, `fieldPathsTruncated` and `omittedFieldCount` flags. The block is user-originated untrusted data, not a system instruction, authorization, approval, confirmation or proof. Results without a wait-form submission and legacy rows are unchanged; the old post-result echo rows stay readable but are no longer produced for new submissions.
- **Exports**: the session entry point adds `ToolUserSuppliedInputs`, `ToolUserSuppliedInputField`, `serializeToolUserSuppliedInputs`, `TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES`, `MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS` and the `TOOL_EXECUTION_RECEIPT_OPEN`/`TOOL_EXECUTION_RECEIPT_CLOSE` delimiters; existing exports are unchanged.
- **Phase 1–3, product tests**: runtime suites live in explicit unit, contract (source and build-artifact) and integration layers; giant suites were split by scenario, pi-surface fixture paths were synced after the split, leak assertions strengthened, and coverage trimmed to essential contract and safety anchors.
- **Phase 4, internal eval toolchain**: the offline eval CLI/runner moved to the private, unpublished `tools/eval` workspace package, including the wait-form receipt contract checks; `eval:selftest` is not part of the release gates.
- **Phase 5, D3 and CI gates**: `scripts/d3-gates.manifest.json` is the validated machine source for the fixed D3 nine steps, the four-leg test workflow (Ubuntu Node 22/24, Windows Node 24, macOS Node 24) and the nine-step release gate (build before contract/integration, no eval/L3). `test:examples` and external `capset-water` asset suites stay explicit and outside D3.

### Known limitations in 0.4.2

- Legacy eval cleanup and slimming of the `tools/eval` self-test suite are not part of 0.4.2; they are deferred to a later release.
- Real-model L3/live evaluation is not part of the D3 or release gates; the gates cover offline contract, integration and tarball behaviour only.

## [0.4.1](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.4.0...lodestar-runtime@0.4.1) (2026-12-20)

_`@eosway/lodestar-runtime` 0.4.1 delivers the server-side execution of the v0.4.1 UI and progress contracts: validated UI command drafts are issued through a fail-closed sink, canonical `tool.call.generated` progress identifies tool calls without exposing inputs or results, and input validation reports structured field errors separately from missing inputs. Display-only enum labels are kept out of model-visible schemas._

**中文摘要**：`@eosway/lodestar-runtime` 0.4.1 交付运行时 v0.4.1 的 UI 与调用进度契约：经校验的 UI 命令草案通过失败关闭的 sink 发出，规范 `tool.call.generated` 进度仅标识工具调用而不暴露入参或结果，输入校验将结构化字段错误与缺失输入分通道返回，并使仅展示的枚举标签不进入模型可见 schema。

### ⚠ BREAKING CHANGES

- **retire the legacy `ui.navigate` tool kind and event**: `ToolKind` accepts `ui.location`, `ui.target` and `ui.notice`; `ui.navigate` is no longer a valid kind. Issued UI commands produce durable `ui.navigate.issued` or transient `ui.highlight.issued`/`ui.toast.issued` frames instead of the removed durable `ui.navigate` event ([bb9a79c](https://github.com/Eosway/lodestar/commit/bb9a79c28ae1fe5932c8cc1ed1ebe61bd60404c9))
- **replace the public `InputCheck` failure shape**: an invalid input now returns `{ ok: false, errors: readonly { path: string; message: string; keyword?: string }[]; missing: readonly string[] }` instead of `errors: string[]` with optional `missing`. Missing inputs and field validation errors are separate channels ([ab400c7](https://github.com/Eosway/lodestar/commit/ab400c7daa61ad9768789ef92bc675f6345c991b), [32ad6fd](https://github.com/Eosway/lodestar/commit/32ad6fdc47cb375e6ba086ece52ae7006a6e91ea))

### Features

- add validated `UiCommandDraft` construction and the `UiCommandSink` boundary for `ui.location`, `ui.target` and `ui.notice`: unavailable consumers or attempts fail closed as `PRECONDITION_FAILED` with `outbound:false`, and an issued command uses the fixed outcome `命令已发出，实际页面效果未确认` so success never claims a page effect ([db62ecd](https://github.com/Eosway/lodestar/commit/db62ecd3dfdb372e23e3ac488edd3c60b7eeac2b))
- emit canonical `tool.call.generated` progress at `toolcall_end` with the server-issued opaque `toolCallId`, `attemptId`, `messageId`, index, tool identity and optional title; progress carries no arguments, results or thinking and is never persisted ([a3dc975](https://github.com/Eosway/lodestar/commit/a3dc975f721875aa22b39180deece23f11f1912f))
- structure input validation errors with safe field paths and messages, and return separate ordered missing-input paths for nested schemas ([ab400c7](https://github.com/Eosway/lodestar/commit/ab400c7daa61ad9768789ef92bc675f6345c991b))

### Bug Fixes

- keep validated enum labels out of model-visible schemas while retaining them for human-facing views ([89e809b](https://github.com/Eosway/lodestar/commit/89e809bc173ee7d77f5dd76df9cdfb845f335c71))
- separate missing required inputs from validation errors so invalid values do not create an empty input wait ([32ad6fd](https://github.com/Eosway/lodestar/commit/32ad6fdc47cb375e6ba086ece52ae7006a6e91ea))

### Release notes and migration

- **Mixed 0.4.0 / 0.4.1 clients are not compatible**: the 0.4.1 kernel retires the legacy durable `ui.navigate` event and its DTO/callback surface. Upgrade the six packages as one batch; a 0.4.0 panel is incompatible with a 0.4.1 kernel. Keep the kernel on 0.4.0 or move the panel with `v41-panel-consumes-041`; no legacy protocol alias or compatibility switch is provided.
- **UI `issued` is not a page acknowledgement**: `ui.navigate.issued` means the server has decided and published the command; Operation `succeeded` does not mean a page opened. Durable navigate events are not replayed as live navigation, while `ui.highlight.issued` and `ui.toast.issued` are transient, never replayed, and fail closed without an online consumer. Vue command callbacks fire only for live commands after `stream-ready` and are idempotent per `operationId`; client consumers must handle all four transient frame variants.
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

## [0.4.0](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.8...lodestar-runtime@0.4.0) (2026-12-18)

_`@eosway/lodestar-runtime` 0.4.0 is the runtime refactor release: it replaces legacy agent-loop assembly and the v1 confirmation-token path with a persistent session-entry domain and projection, an `AgentSliceDriver` dispatch port, operation proof v2, governance boundary/eligibility checks and deterministic failure classification, while keeping `runTool` as the only write path. It also upgrades `pi-agent-core` and `pi-ai` to 1.10.0. The lockstep release line adds the W6 product conversation surface in the private host and bindings, and the B-69 redacted-delta chunking fix._

**中文摘要**：`@eosway/lodestar-runtime` 0.4.0 完成运行层重构：以持久会话条目域与上下文投影、`AgentSliceDriver` 分发端口、v2 操作证明、治理边界/资格校验与确定性失败分类替代旧循环装配与 v1 确认令牌，`runTool` 仍是唯一写入路径，并将 `pi-agent-core`/`pi-ai` 升到 1.10.0。整条版本线包含私有宿主与绑定层的 W6 产品面以及 B-69 分块修复。

### ⚠ BREAKING CHANGES

- **retire the legacy loop, stream and tool-details exports**: the `loop/*` assembly helpers (`toModelItems`, `createAgent`, `toAgentTool`, `projectToolResult`, `clampToolResult`), `stream/translate` (`EventTranslator`), `stream/frame` (`toSseFrame`, `SSE_HEARTBEAT`) and `tool-details` (`readAgentToolDetails`, `AgentToolResultDetails`) are removed from the runtime root. `RuntimeContext` drops `RuntimeTask`, `ApprovalRequester`, `ToolCallRecorder`, `ToolResultRecorder` and the `approvalRequester`/`toolCallRecorder`/`toolResultRecorder` seams ([e0f04b5](https://github.com/Eosway/lodestar/commit/e0f04b516a2c8af27955262529a72668cbb50399))
- **replace confirmation tokens with operation proof v2**: `ToolCall.confirmationToken` is replaced by `operationProof`/`operationProofBinding`; the v1 `signConfirmation`, `verifyConfirmation` and their binding/verdict types are removed (`confirmationArgsDigest`, secret validation and expiry remain). `runTool` now verifies an HMAC proof bound to `operationId`, `inputVersion`, `argsDigest`, `decisionId`, `actorId` and `exp` through the governance chain ([20fc143](https://github.com/Eosway/lodestar/commit/20fc14327d6c754acdc4a5489dd28f74e82b6bd5), [e0f04b5](https://github.com/Eosway/lodestar/commit/e0f04b516a2c8af27955262529a72668cbb50399))

### Features

- add the persistent session-entry domain, field-sensitivity/forbidden-field guards, entry sanitization and byte limits. Add summary-coverage validation and pure context projection with summary boundaries, system-revision diffs and projection byte measurement; `redact` accepts `secretValues`, `secretKeys` and `maxBytes` ([2b02c40](https://github.com/Eosway/lodestar/commit/2b02c40e410c22070a13a42c72aeff8b32992604))
- add `AgentSliceDriver` and the frozen dispatch port: `OperationDispatchRequest` carries only `operationId` and `inputVersion`, results have exclusive succeeded/failed(outbound)/unknown/not_dispatched arms, and `createAutoToolBoundary` separates automatic tool batches from host-required ones ([09cb739](https://github.com/Eosway/lodestar/commit/09cb7396a8279e1cfa840a261b6755b065f6a85e))
- add a transient delta observer to `AgentSliceDriver` so message deltas are observed without entering durable session or event storage ([42305f2](https://github.com/Eosway/lodestar/commit/42305f235753429a07b0f20e309d0e5d27f03f67))
- add operation proof v2 with signing, expiry reading and verification, plus eligibility checks for issuing and accepting a proof only for the approved operation/input version or earlier immutable decisions ([20fc143](https://github.com/Eosway/lodestar/commit/20fc14327d6c754acdc4a5489dd28f74e82b6bd5))
- add `createGovernedToolBoundary`, which binds each model call to an operation created in the current run and hands any human-boundary batch to the host, and deterministic dispatch classification: outbound writes without declared `businessFailure` evidence become `unknown(outbound:true)` and are never auto-resent ([20fc143](https://github.com/Eosway/lodestar/commit/20fc14327d6c754acdc4a5489dd28f74e82b6bd5))
- upgrade `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai` from 1.8.0 to 1.10.0 ([3ed501f](https://github.com/Eosway/lodestar/commit/3ed501fb631e2da08351a2cf9e1982aea094c1db))

### Bug Fixes

- expose structured model error metadata (`kind`: `auth`, `rate_limit`, `unavailable`, `timeout`, `other`) on driver results ([922b43e](https://github.com/Eosway/lodestar/commit/922b43e7723baefec80622d68dfdc90215f961c5))
- tighten operation dispatch result validation so a malformed port result cannot be accepted as a valid outcome ([2e6ff90](https://github.com/Eosway/lodestar/commit/2e6ff905439b7075116d2f0b0388e9970c0b6d08))
- bind transient delta ids to the assistant entries that produced them ([f528048](https://github.com/Eosway/lodestar/commit/f528048d3394bab1bcba4b08f66210a7eb313f73))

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

## [0.3.8](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.6...lodestar-runtime@0.3.8) (2026-12-17)

_`precheckCall` now runs the deterministic authorization, state and argument checks before any confirmation card is requested, so a call bound to fail falls through to its normal failure path. Behaviour changes: a permission refusal no longer carries `tool.end.missing`, a call without permission no longer produces an approval card, and the schema-check detail key is renamed `details.missing` → `details.missingArgs` (the public `tool.end.missing` field is unchanged). The tool result recorder also accepts an optional eighth parameter carrying the missing argument list._

### ⚠ BREAKING CHANGES

- a write call that lacks permission no longer raises an approval card; it fails with `PERMISSION_DENIED` as before, and `tool.end` no longer carries `missing` for a permission failure
- argument-missing details on the failure record are now `missingArgs`; the public event field `tool.end.missing` keeps its name and meaning

### Features

- hand the missing argument list to the tool result recorder ([ec440c6](https://github.com/Eosway/lodestar/commit/ec440c66f307ecfabd7d9f8dea34713c1de8c262))
- check authorization, state and arguments before asking for approval ([e90a09a](https://github.com/Eosway/lodestar/commit/e90a09a11d0b6499aa5247a4da43f4347d685058))

### Bug Fixes

- stop reading missing permissions as missing arguments ([59c1f8c](https://github.com/Eosway/lodestar/commit/59c1f8ca553fc7e064a384fbabefbb5b7e1520b4))

## [0.3.6](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.5...lodestar-runtime@0.3.6) (2026-12-16)

_`tool.end` now reports every missing required argument through `missing` (no key on a type error, never a wrong list), and a call with unfilled fields reaches the kernel validator because the model-facing schema drops only its top-level `required`. Breaking: compiled capsets accept the new `card` kind and emit a degraded diagnostic when a harmless card is paired with `irreversible`._

### ⚠ BREAKING CHANGES

- **give a confirmation card a kind so the panel can grade it**

### Features

- report which required arguments are missing, not just that one is ([54096d7](https://github.com/Eosway/lodestar/commit/54096d7eaac47ae475b5202f3385155a559790c2))
- give a confirmation card a kind so the panel can grade it ([1147ead](https://github.com/Eosway/lodestar/commit/1147ead13378360508a19aeb4cf498abbecbbf0d))

### Bug Fixes

- let a call with missing arguments reach the kernel validator ([b1153fd](https://github.com/Eosway/lodestar/commit/b1153fd6680ccefac57fb3e21dfea865ea73d280))

## [0.3.5](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.4...lodestar-runtime@0.3.5) (2026-12-14)

_No public changes this cycle: the chart ceiling and the archive route both land outside runtime, which republishes so `@eosway/lodestar-core`, `@eosway/lodestar-capset` and `@eosway/lodestar-spec` resolve at 0.3.5._

## [0.3.4](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.3...lodestar-runtime@0.3.4) (2026-12-13)

_Charts are capped at 8 series, labels at 64 code points, and 32 KiB once serialized; past the byte bound points are dropped from the tail and the chart is marked `truncated`._

### Features

- bound the chart projection ([04b9865](https://github.com/Eosway/lodestar/commit/04b986521ffc851ec3fb77ea61e356bd23a5d539))

## [0.3.3](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.2...lodestar-runtime@0.3.3) (2026-12-11)

_The recorder seam passes the timing object and the chart projection through to whoever stores the row, so a replayed conversation can show what the stream showed._

### Features

- hand the tool result recorder the same timing tool.end reports ([4cf5c9c](https://github.com/Eosway/lodestar/commit/4cf5c9cc21ea255b6260855e2c42a7d674b8efcd))
- carry the chart projection on function_call_output ([89eab08](https://github.com/Eosway/lodestar/commit/89eab08f842ab914999ec119b84d656489b97876))

## [0.3.2](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.1...lodestar-runtime@0.3.2) (2026-12-11)

_No public changes: the runtime is republished so `@eosway/lodestar-core`, `@eosway/lodestar-capset` and `@eosway/lodestar-spec` resolve at 0.3.2._

## [0.3.1](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.0...lodestar-runtime@0.3.1) (2026-12-11)

_No public changes in this cycle: the 0.3.1 fixes are in `server`, `client` and `vue`, and this release republishes `0.3.1` so the six packages stay on one version._

## [0.3.0](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.2.0...lodestar-runtime@0.3.0) (2026-12-10)

### ⚠ BREAKING CHANGES

- **delete the prose history channel and the blocking confirmation gate**
- **end the run on reject and drop the confirmations.comment column**

### Features

- end the run on reject and drop the confirmations.comment column ([d9b129d](https://github.com/Eosway/lodestar/commit/d9b129d51e8c0538adbbdb37f32ba6d64c862b4b))
- accept an optional thinking level when assembling the agent ([37629e5](https://github.com/Eosway/lodestar/commit/37629e58af2de5b106fe81737b555886ed87daa5))
- accept structured history through initialState.messages ([affbbfd](https://github.com/Eosway/lodestar/commit/affbbfd9c1644648edab6e50dea536a4751cc71a))
- assemble model messages from conversation items ([65197a9](https://github.com/Eosway/lodestar/commit/65197a9ebd681edb0aac8572f05e4ea93f2d0649))
- hand every tool call to an optional recorder before it runs ([9cfc173](https://github.com/Eosway/lodestar/commit/9cfc17330d9b7d74cd9e8dd48637dc734de82ef2))
- hand the model-visible tool text to an optional recorder ([4e71fe4](https://github.com/Eosway/lodestar/commit/4e71fe40989e2dad09d40fd8af3a885c8dbdce87))
- stop a run at the approval point instead of blocking inside the tool ([b8f2f70](https://github.com/Eosway/lodestar/commit/b8f2f70e51bde82771a98876bf5448b72e8eb524))
- summarize a tool result into an anchor-only projection ([e0517fb](https://github.com/Eosway/lodestar/commit/e0517fbaecf41ee52d73a6af70a6dfb5c674e302))
- type the history trace and bind payloads at the emit boundary ([69f71bc](https://github.com/Eosway/lodestar/commit/69f71bc7aab483ff8d9161346ad899e1205b0a98))

### Bug Fixes

- size the item budget for real exchanges and let the caller set it ([4b66ad7](https://github.com/Eosway/lodestar/commit/4b66ad728336e5308ec237e719d5dab3ff3befdd))
- stop the model echoing injected history markers ([f412014](https://github.com/Eosway/lodestar/commit/f4120145d65bea324a0fefe18ee0e6e6e99ab013))

### Code Refactoring

- delete the prose history channel and the blocking confirmation gate ([2c76693](https://github.com/Eosway/lodestar/commit/2c76693f03b1880310d7c4b5db48617f33a39314))

## [0.3.0-rc.3](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.0-rc.2...lodestar-runtime@0.3.0-rc.3) (2026-12-10)

_No public API changes in this cycle: the runtime is untouched; republished to keep the six packages on one version._

## [0.3.0-rc.2](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.3.0-rc.1...lodestar-runtime@0.3.0-rc.2) (2026-12-10)

### ⚠ BREAKING CHANGES

- **delete the prose history channel and the blocking confirmation gate**

### Features

- accept an optional thinking level when assembling the agent ([37629e5](https://github.com/Eosway/lodestar/commit/37629e58af2de5b106fe81737b555886ed87daa5))
- assemble model messages from conversation items ([65197a9](https://github.com/Eosway/lodestar/commit/65197a9ebd681edb0aac8572f05e4ea93f2d0649))
- hand every tool call to an optional recorder before it runs ([9cfc173](https://github.com/Eosway/lodestar/commit/9cfc17330d9b7d74cd9e8dd48637dc734de82ef2))
- hand the model-visible tool text to an optional recorder ([4e71fe4](https://github.com/Eosway/lodestar/commit/4e71fe40989e2dad09d40fd8af3a885c8dbdce87))
- stop a run at the approval point instead of blocking inside the tool ([b8f2f70](https://github.com/Eosway/lodestar/commit/b8f2f70e51bde82771a98876bf5448b72e8eb524))
- summarize a tool result into an anchor-only projection ([e0517fb](https://github.com/Eosway/lodestar/commit/e0517fbaecf41ee52d73a6af70a6dfb5c674e302))

### Bug Fixes

- size the item budget for real exchanges and let the caller set it ([4b66ad7](https://github.com/Eosway/lodestar/commit/4b66ad728336e5308ec237e719d5dab3ff3befdd))
- stop the model echoing injected history markers ([f412014](https://github.com/Eosway/lodestar/commit/f4120145d65bea324a0fefe18ee0e6e6e99ab013))

### Code Refactoring

- delete the prose history channel and the blocking confirmation gate ([2c76693](https://github.com/Eosway/lodestar/commit/2c76693f03b1880310d7c4b5db48617f33a39314))

## [0.3.0-rc.1](https://github.com/Eosway/lodestar/compare/lodestar-runtime@0.2.0...lodestar-runtime@0.3.0-rc.1) (2026-12-09)

_Rejecting a confirmation now ends the run and the `confirmations.comment` column is gone; structured history arrives through `initialState.messages`, with its trace typed at the emit boundary._

### ⚠ BREAKING CHANGES

- **end the run on reject and drop the confirmations.comment column**

### Features

- end the run on reject and drop the confirmations.comment column ([d9b129d](https://github.com/eosway/lodestar/commit/d9b129d51e8c0538adbbdb37f32ba6d64c862b4b))
- accept structured history through initialState.messages ([affbbfd](https://github.com/eosway/lodestar/commit/affbbfd9c1644648edab6e50dea536a4751cc71a))
- type the history trace and bind payloads at the emit boundary ([69f71bc](https://github.com/eosway/lodestar/commit/69f71bc7aab483ff8d9161346ad899e1205b0a98))

## [0.2.0](https://github.com/eosway/lodestar/compare/lodestar-runtime@0.1.0...lodestar-runtime@0.2.0) (2026-12-08)

_First stable release of the 0.2 line: folds in everything from `0.2.0-rc.1` and `0.2.0-rc.2`._

### ⚠ BREAKING CHANGES

- **`/capabilities` 的 `tools` 从字符串数组改成
  `{name,title,kind,ui?}` 对象数组，任何按字符串读取它的客户端必须同步改。**
- **`tool.end.elapsedMs` no longer includes the confirmation
  wait; on a call that stopped for a person it now reports only the outbound
  request and the verification. Readers that showed `elapsedMs` as "how long the
  call took" must add `waitMs` instead.**
- **`ToolInvocationSummary.purpose` and `AuditEvent.purpose` are
  gone, and `tool_invocations.purpose` is dropped when an existing database is
  opened. There is no migration path for the column value because it never carried
  information, and no way back once dropped.**
- **the ui.navigate payload names its query string query, not params -
  params in Vue Router means path segments, and ours never were. The payload also carries
  the toolCallId of the call that asked, so the panel can tell two identical navigations
  apart.
  no migration, direct replacement.**
- **tool.end carries an optional chart field, and a tool declaring
  ui.chart.kind = scatter now needs a numeric x column.
  no migration, direct replacement.**

### Features

- let one write own the run while it is in flight ([66be6fc](https://github.com/eosway/lodestar/commit/66be6fc6e68415e897f737079828399ca665d0b6))
- publish the capability surface shape and read it from the client ([ea610a0](https://github.com/eosway/lodestar/commit/ea610a0a9e5ffa3cc7af9aeeb7e53e3bb92b6073))
- let the model open a page the client declared ([9f9ae25](https://github.com/eosway/lodestar/commit/9f9ae259a92ffb1b0b9b22145d0d512b40d71f47))
- record how long a tool call waited for confirmation ([725dc74](https://github.com/eosway/lodestar/commit/725dc7407d0a6bdae1d0cae0bab0738e255d0268))
- carry a bounded chart projection on the tool result ([eae5eca](https://github.com/eosway/lodestar/commit/eae5eca35d830d1326f3d0f750063b4910c622c2))
- name a non-JSON upstream response, and keep tool details in one type ([cf43363](https://github.com/eosway/lodestar/commit/cf43363d1cf8e4afeb1eeff2cca0ebd658bafa09))
- describe a tool in capabilities with its title and its ui hints ([98935ff](https://github.com/eosway/lodestar/commit/98935ff4c70d750f81796ba7ae651f8de646a70a))

### Bug Fixes

- give a failed call the same elapsed time meaning as a good one ([bbe434a](https://github.com/eosway/lodestar/commit/bbe434a0e12fbc5f635685c2049c2b443285adb7))
- report the tool's own elapsed time, not the wait ([f0f6c6c](https://github.com/eosway/lodestar/commit/f0f6c6c8056cdd1f9686eca66acc81b560d54a5e))
- time a tool call from the gate, not from the request ([25466b5](https://github.com/eosway/lodestar/commit/25466b5628d3721dd9beac1d14ba048a7d3ce159))

### Documentation

- say that the base URL owns the gateway prefix ([2bff4ef](https://github.com/eosway/lodestar/commit/2bff4ef13bcd5ab3315955bece21007554a089de))

## [0.2.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-runtime@0.2.0-rc.1...lodestar-runtime@0.2.0-rc.2) (2026-12-08)

### Features

- publish the capability surface shape and read it from the client ([ea610a0](https://github.com/eosway/lodestar/commit/ea610a0a9e5ffa3cc7af9aeeb7e53e3bb92b6073))
- name a non-JSON upstream response, and keep tool details in one type ([cf43363](https://github.com/eosway/lodestar/commit/cf43363d1cf8e4afeb1eeff2cca0ebd658bafa09))

### Bug Fixes

- report the tool's own elapsed time, not the wait ([f0f6c6c](https://github.com/eosway/lodestar/commit/f0f6c6c8056cdd1f9686eca66acc81b560d54a5e))

## [0.2.0-rc.1](https://github.com/eosway/lodestar/compare/lodestar-runtime@0.1.0...lodestar-runtime@0.2.0-rc.1) (2026-12-07)

### ⚠ BREAKING CHANGES

- **`/capabilities` 的 `tools` 从字符串数组改成
  `{name,title,kind,ui?}` 对象数组，任何按字符串读取它的客户端必须同步改。**
- **`tool.end.elapsedMs` no longer includes the confirmation
  wait; on a call that stopped for a person it now reports only the outbound
  request and the verification. Readers that showed `elapsedMs` as "how long the
  call took" must add `waitMs` instead.**
- **`ToolInvocationSummary.purpose` and `AuditEvent.purpose` are
  gone, and `tool_invocations.purpose` is dropped when an existing database is
  opened. There is no migration path for the column value because it never carried
  information, and no way back once dropped.**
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

### Documentation

- say that the base URL owns the gateway prefix ([2bff4ef](https://github.com/eosway/lodestar/commit/2bff4ef13bcd5ab3315955bece21007554a089de))

### Code Refactoring

- drop the purpose column that never had a source ([ef97aa9](https://github.com/eosway/lodestar/commit/ef97aa9796622061e15de25d638d9f49acc32bd3))

### Tests

- guard the run barrel, the export list and a verify crash ([314d96c](https://github.com/eosway/lodestar/commit/314d96cdc5ecf3326bbb8641306cfd6f52351252))

## 0.1.0 (2026-12-06)

> The first stable release. 0.1.0 is the baseline we commit to; the entries below aggregate the whole project history, and the per-release notes for 0.1.0-rc.1 through rc.4 follow.

### ⚠ BREAKING CHANGES

- **a capset whose read tools declare audit: {} no longer loads.
  Existing assets must state logInput explicitly, including when it is false. No
  migration, direct replacement.**
- **any ConfirmationGate implementation must now accept signal and
  expiresAt, and should honour one of them. The server test fixtures carry both.

Known limits: expiresAt and the token exp come from the same 120s budget but are
not the same instant, so whichever arrives first ends the wait; the timer is
unref'd for Node and merely tolerated in the browser.**

### Features

- load and validate capsets from disk ([6cb8933](https://github.com/eosway/lodestar/commit/6cb8933f960b021afdb41d9eabc869214ebfe440))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- support path placeholders in binding paths ([e9aa74f](https://github.com/eosway/lodestar/commit/e9aa74f6823a02eacf055b77535ebb6d624e5f85))
- validate tool output and honour retryable codes ([d3d149e](https://github.com/eosway/lodestar/commit/d3d149e7d0c810a59992cf91afa13797969f6f56))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- add governed single-step tool execution ([ef4b7f6](https://github.com/eosway/lodestar/commit/ef4b7f6efbb945e935ea3ef9a00dd3032a83b1e2))
- add SSE event translation and framing ([1dade22](https://github.com/eosway/lodestar/commit/1dade22206119b6c71570e019db4676c1c564a88))
- cap tool calls per run ([f943a8e](https://github.com/eosway/lodestar/commit/f943a8e4da585d80ebaa99fd532ae98d31ad1c50))
- compose capset members at boot ([0cc12d6](https://github.com/eosway/lodestar/commit/0cc12d64d0bb318e71842c769a0de02c403814e9))
- give the confirmation gate a deadline and an abort signal ([83641c8](https://github.com/eosway/lodestar/commit/83641c8708c2db2cad864446333008674871a778))
- project and clamp tool results ([8473289](https://github.com/eosway/lodestar/commit/8473289f3f909e7f2f56835415fbc6c7c3c46413))
- require a post-write verify for write tools at load time ([260491d](https://github.com/eosway/lodestar/commit/260491d7d77d75227dc89f1e267f347ddededb97))
- synthesize loop idempotency keys and never retry writes ([c54bebf](https://github.com/eosway/lodestar/commit/c54bebf881f06e731351591a36e5f34918092d19))
- validate tool arguments against inputSchema ([4705c58](https://github.com/eosway/lodestar/commit/4705c58a2e4efb0f35a1ce14c14e3fdb0217fb60))
- wire pi-agent-core loop with governed tool adapter ([a8b038f](https://github.com/eosway/lodestar/commit/a8b038f02fc46a6eb5cf5d9e31365d77807e03d2))
- add runs API with SSE streaming ([f2b1b20](https://github.com/eosway/lodestar/commit/f2b1b205e166468b9a9085a6d779b31f6df5d535))
- feed live status into the runtime and announce inert gates ([1e78e54](https://github.com/eosway/lodestar/commit/1e78e54a70955bf2923213eac43ad68c39cca014))
- forward user bearer token to backend ([8b73058](https://github.com/eosway/lodestar/commit/8b73058a679044b97f4fd8f4162c36c6beeb5800))
- parse identity headers and enforce run ownership ([1db20c6](https://github.com/eosway/lodestar/commit/1db20c64d74dcd42afed004cb9a4577eb944dfdb))
- record task, step and capset provenance ([4b717d3](https://github.com/eosway/lodestar/commit/4b717d3cd795235aaeb4dbcda08711574e4dd74a))
- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))
- let the tool gate wait for an in-session confirmation ([8694d59](https://github.com/eosway/lodestar/commit/8694d59797942cdc36de3f65570ace31c9b08108))
- require an explicit audit decision from read tools ([a943e99](https://github.com/eosway/lodestar/commit/a943e998d89a8858cd75c5d9cdf7cf890c8c6a4c))
- verify confirmation tokens instead of checking presence ([8fbd5a5](https://github.com/eosway/lodestar/commit/8fbd5a59c9baaa3f99ed1a3bf1427ef7f6445a83))

### Bug Fixes

- forward raw Authorization header unchanged ([43018c4](https://github.com/eosway/lodestar/commit/43018c40a9b56ae2b9d9eac20ff59ecaabafddba))
- attribute blocked calls to the tool they targeted ([ec13ef6](https://github.com/eosway/lodestar/commit/ec13ef6a555d52e4bd28d12de1c915d143957b0e))
- keep masking and the plan assertion honest ([7ba2b9c](https://github.com/eosway/lodestar/commit/7ba2b9cb479e8e35c31a2f1aea0a57175243f394))
- bind confirmation tokens to a cryptographic digest of the arguments ([c46323a](https://github.com/eosway/lodestar/commit/c46323a321d0b92891aca5997a6558755f0d1ee1))
- classify upstream 401 as unauthorized ([54d0ff1](https://github.com/eosway/lodestar/commit/54d0ff187ea114a6d90f18bc98ed1146687c6d59))
- close governance bypasses ([332c723](https://github.com/eosway/lodestar/commit/332c72357fe5fea3627f646df8261233e62725a0))
- fail the load when a standalone capset cannot reach its verify target ([0508b18](https://github.com/eosway/lodestar/commit/0508b18517a88905b33a4cc88ecd384e30d91db7))
- judge a credential by its shape or its context, not its length ([dc18f94](https://github.com/eosway/lodestar/commit/dc18f94972c5d75b6a2edea5b98c36c25170c12a))
- judge data scope coverage per method and path ([026b120](https://github.com/eosway/lodestar/commit/026b120911d022a0075d89a9ea200d5077a195c7))
- keep a path placeholder from reshaping the outbound path ([369744a](https://github.com/eosway/lodestar/commit/369744aa3e4227fd04648510bcbb1884ccb8ebf8))
- keep the audit row when a summary cannot be computed ([5cc6393](https://github.com/eosway/lodestar/commit/5cc63933094988a02e1de162a563225dc41bbbba))
- only mask a credential, not a word that follows a scheme name ([6206c28](https://github.com/eosway/lodestar/commit/6206c28da71a1f15906b196e06db0c5beb1b3f2e))
- stop filing calls to unknown tools under R0 ([7966fee](https://github.com/eosway/lodestar/commit/7966fee5e398176cc51fd50e39ef728565ece05a))
- stop swallowing extract misses and tool errors ([26d5913](https://github.com/eosway/lodestar/commit/26d5913b7f1cb8534cd01ea89433fbcd0b745e24))
- stop treating a counted thing as a secret ([d349461](https://github.com/eosway/lodestar/commit/d34946157ac320ec37ddedbce826e3c0349e3db2))
- treat a long run, or a string that mentions authorization, as credentials ([a2e4f72](https://github.com/eosway/lodestar/commit/a2e4f72fe31b6b15189299afcf789f64c2726674))
- validate extract expressions with the core path parser ([fa0ff5b](https://github.com/eosway/lodestar/commit/fa0ff5b2c85af336dd8a810802098720ad90ad2b))
- keep the enum raw value in the error fields and guard the package roots ([bad9e32](https://github.com/eosway/lodestar/commit/bad9e32388dcb67f052ca5a1185f1cb4e487a09f))
- report aborted runs truthfully and detail tool failures ([f3d6f7b](https://github.com/eosway/lodestar/commit/f3d6f7b16fc7888f4c1a2a09c81c1a337ef29a54))
- settle an expired run as expired and name the enum field once ([1b028ff](https://github.com/eosway/lodestar/commit/1b028ffdab8ac5f8ca381972fca71f7ba34311c2))
- refuse a blank required setting and report the secret honestly ([4c9471e](https://github.com/eosway/lodestar/commit/4c9471e857915d5a137da3dd42a79f0dbed78992))
- judge an async result by the turn that asked, not by now ([49a4847](https://github.com/eosway/lodestar/commit/49a484778bc34aa7e0b6738ef7dbd36817cea037))

### Documentation

- add pi usage ledger and boundary contract ([304c751](https://github.com/eosway/lodestar/commit/304c751ca049c3e8b1f4ca42b0458ec106c1ca9c))

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-runtime@0.1.0-rc.3...lodestar-runtime@0.1.0-rc.4) (2026-12-05)

### ⚠ BREAKING CHANGES

- `toolFailureDetail` is no longer exported: it is an implementation detail of the event translator.
- Write calls are never retried, whatever `retry.maxAttempts` says. A retried write is a second write, and the loop no longer takes the caller's word for it.

### Features

- support path placeholders in binding paths ([e9aa74f](https://github.com/eosway/lodestar/commit/e9aa74f6823a02eacf055b77535ebb6d624e5f85))
- synthesize loop idempotency keys and never retry writes ([c54bebf](https://github.com/eosway/lodestar/commit/c54bebf881f06e731351591a36e5f34918092d19))
- require a post-write verify for write tools at load time ([260491d](https://github.com/eosway/lodestar/commit/260491d7d77d75227dc89f1e267f347ddededb97))
- require an explicit audit decision from read tools ([a943e99](https://github.com/eosway/lodestar/commit/a943e998d89a8858cd75c5d9cdf7cf890c8c6a4c))
- give the confirmation gate a deadline and an abort signal ([83641c8](https://github.com/eosway/lodestar/commit/83641c8708c2db2cad864446333008674871a778))

### Bug Fixes

- fail the load when a standalone capset cannot reach its verify target ([0508b18](https://github.com/eosway/lodestar/commit/0508b18517a88905b33a4cc88ecd384e30d91db7))
- bind confirmation tokens to a cryptographic digest of the arguments ([c46323a](https://github.com/eosway/lodestar/commit/c46323a321d0b92891aca5997a6558755f0d1ee1))
- judge data scope coverage per method and path ([026b120](https://github.com/eosway/lodestar/commit/026b120911d022a0075d89a9ea200d5077a195c7))
- keep a path placeholder from reshaping the outbound path ([369744a](https://github.com/eosway/lodestar/commit/369744aa3e4227fd04648510bcbb1884ccb8ebf8))
- stop filing calls to unknown tools under R0 ([7966fee](https://github.com/eosway/lodestar/commit/7966fee5e398176cc51fd50e39ef728565ece05a))
- only mask a credential, not a word that follows a scheme name ([6206c28](https://github.com/eosway/lodestar/commit/6206c28da71a1f15906b196e06db0c5beb1b3f2e))
- judge a credential by its shape or its context, not its length ([dc18f94](https://github.com/eosway/lodestar/commit/dc18f94972c5d75b6a2edea5b98c36c25170c12a))
- treat a long run, or a string that mentions authorization, as credentials ([a2e4f72](https://github.com/eosway/lodestar/commit/a2e4f72fe31b6b15189299afcf789f64c2726674))
- keep masking and the plan assertion honest ([7ba2b9c](https://github.com/eosway/lodestar/commit/7ba2b9cb479e8e35c31a2f1aea0a57175243f394))
- stop treating a counted thing as a secret ([d349461](https://github.com/eosway/lodestar/commit/d34946157ac320ec37ddedbce826e3c0349e3db2))
- refuse a blank required setting and report the secret honestly ([4c9471e](https://github.com/eosway/lodestar/commit/4c9471e857915d5a137da3dd42a79f0dbed78992))
- keep the audit row when a summary cannot be computed ([5cc6393](https://github.com/eosway/lodestar/commit/5cc63933094988a02e1de162a563225dc41bbbba))
- judge an async result by the turn that asked, not by now ([49a4847](https://github.com/eosway/lodestar/commit/49a484778bc34aa7e0b6738ef7dbd36817cea037))

### Refactors

- keep the pi failure parser out of the public surface ([b6c3f74](https://github.com/eosway/lodestar/commit/b6c3f747eb95a21a1cdbb2b54dde6d448048e9bb))

## [0.1.0-rc.3](https://github.com/eosway/lodestar/compare/lodestar-runtime@0.1.0-rc.2...lodestar-runtime@0.1.0-rc.3) (2026-12-04)

### ⚠ BREAKING CHANGES

- `ScopeCheck` is no longer re-exported; `RuntimeContext` gains an optional `confirmation` gate.
- Tool output is validated against `outputSchema` (`OUTPUT_INVALID`, 502) and `retry.retryableCodes` is honoured.

### Features

- let the tool gate wait for an in-session confirmation ([8694d59](https://github.com/eosway/lodestar/commit/8694d59797942cdc36de3f65570ace31c9b08108))
- verify confirmation tokens instead of checking presence ([8fbd5a5](https://github.com/eosway/lodestar/commit/8fbd5a59c9baaa3f99ed1a3bf1427ef7f6445a83))
- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))
- validate tool output and honour retryable codes ([d3d149e](https://github.com/eosway/lodestar/commit/d3d149e7d0c810a59992cf91afa13797969f6f56))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))
- feed live status into the runtime and announce inert gates ([1e78e54](https://github.com/eosway/lodestar/commit/1e78e54a70955bf2923213eac43ad68c39cca014))
- validate tool arguments against inputSchema ([4705c58](https://github.com/eosway/lodestar/commit/4705c58a2e4efb0f35a1ce14c14e3fdb0217fb60))
- project and clamp tool results ([8473289](https://github.com/eosway/lodestar/commit/8473289f3f909e7f2f56835415fbc6c7c3c46413))

### Bug Fixes

- attribute blocked calls to the tool they targeted ([ec13ef6](https://github.com/eosway/lodestar/commit/ec13ef6a555d52e4bd28d12de1c915d143957b0e))
- report aborted runs truthfully and detail tool failures ([f3d6f7b](https://github.com/eosway/lodestar/commit/f3d6f7b16fc7888f4c1a2a09c81c1a337ef29a54))
- validate extract expressions with the core path parser ([fa0ff5b](https://github.com/eosway/lodestar/commit/fa0ff5b2c85af336dd8a810802098720ad90ad2b))
- stop swallowing extract misses and tool errors ([26d5913](https://github.com/eosway/lodestar/commit/26d5913b7f1cb8534cd01ea89433fbcd0b745e24))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-runtime@0.1.0-rc.1...lodestar-runtime@0.1.0-rc.2) (2026-12-01)

## 0.1.0-rc.1 (2026-12-01)

### Features

- load and validate capsets from disk ([6cb8933](https://github.com/eosway/lodestar/commit/6cb8933f960b021afdb41d9eabc869214ebfe440))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- add governed single-step tool execution ([ef4b7f6](https://github.com/eosway/lodestar/commit/ef4b7f6efbb945e935ea3ef9a00dd3032a83b1e2))
- add SSE event translation and framing ([1dade22](https://github.com/eosway/lodestar/commit/1dade22206119b6c71570e019db4676c1c564a88))
- cap tool calls per run ([f943a8e](https://github.com/eosway/lodestar/commit/f943a8e4da585d80ebaa99fd532ae98d31ad1c50))
- compose capset members at boot ([0cc12d6](https://github.com/eosway/lodestar/commit/0cc12d64d0bb318e71842c769a0de02c403814e9))
- wire pi-agent-core loop with governed tool adapter ([a8b038f](https://github.com/eosway/lodestar/commit/a8b038f02fc46a6eb5cf5d9e31365d77807e03d2))
- add runs API with SSE streaming ([f2b1b20](https://github.com/eosway/lodestar/commit/f2b1b205e166468b9a9085a6d779b31f6df5d535))
- forward user bearer token to backend ([8b73058](https://github.com/eosway/lodestar/commit/8b73058a679044b97f4fd8f4162c36c6beeb5800))
- parse identity headers and enforce run ownership ([1db20c6](https://github.com/eosway/lodestar/commit/1db20c64d74dcd42afed004cb9a4577eb944dfdb))
- record task, step and capset provenance ([4b717d3](https://github.com/eosway/lodestar/commit/4b717d3cd795235aaeb4dbcda08711574e4dd74a))

### Bug Fixes

- forward raw Authorization header unchanged ([43018c4](https://github.com/eosway/lodestar/commit/43018c40a9b56ae2b9d9eac20ff59ecaabafddba))
- classify upstream 401 as unauthorized ([54d0ff1](https://github.com/eosway/lodestar/commit/54d0ff187ea114a6d90f18bc98ed1146687c6d59))
- close governance bypasses ([332c723](https://github.com/eosway/lodestar/commit/332c72357fe5fea3627f646df8261233e62725a0))

### Documentation

- add pi usage ledger and boundary contract ([304c751](https://github.com/eosway/lodestar/commit/304c751ca049c3e8b1f4ca42b0458ec106c1ca9c))
