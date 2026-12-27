# Changelog

## Migration to Capset A1 (breaking, next release; version/release handled separately)

The authoring, compilation, validation, registry, labels and file-loading ownership moved from `@eosway/lodestar-runtime` to this package. No production compatibility alias, re-export or forwarding entry is kept for the retired runtime Capset surface.

| Old import (removed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | New import                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `import { CapsetLoadError, ToolRegistry, bindingLabel, compileCapset, compileIndex, dataScopeReport, endpointLabel, validateManifest } from '@eosway/lodestar-runtime'`                                                                                                                                                                                                                                                                                                                           | from `@eosway/lodestar-capset`                                                                       |
| runtime-root Capset compilation/validation/registry/DTO types (`CapsetFiles`, `CapsetIssue`, `CapsetLoadErrorOptions`, `CompileCapsetOptions`, `CompiledCapset`, `CompiledLeaf`, `CompiledIndex`, `CompiledMember`, `DataScopeEndpoint`, `DataScopePolicy`, `DataScopeReport`, `MemberCompileInput`, `MissingMember`, `PendingVerify`, `SchemaSet`, `UncoveredBinding`, `CapsetDiagnostic`, `RegisteredTool`, `ToolProvenance`, `InputCheck`, `InputValidator`, `OutputCheck`, `OutputValidator`) | from `@eosway/lodestar-capset` (runtime exposes `ToolRegistryView` for runtime execution boundaries) |
| `import { loadCapset, type LoadCapsetOptions } from '@eosway/lodestar-runtime/node'`                                                                                                                                                                                                                                                                                                                                                                                                              | from `@eosway/lodestar-capset/node`                                                                  |

- **Root is pure**: `@eosway/lodestar-capset` has no Node built-in I/O; `@eosway/lodestar-capset/node` is the sole loader and built to `dist/node/index.js` / `dist/node/index.d.ts`.
- **Dependency ownership**: `ajv` is a production dependency of this package; runtime keeps `ajv` only as a devDependency for its existing governance-classification contract test.
- **Unchanged behaviour**: `bindingRevision` / capability revisions remain computed in the server assembly with byte-identical values; input error paths/messages, binding/revision/schema/labels/dataScope, runtime capability selection and API behaviour are unchanged. The 15 governance routes (N1–N15) are unchanged.
- **External consumers**: migrate imports at the next breaking release; old runtime Capset imports and `@eosway/lodestar-runtime/node` are intentionally absent (no compatibility shim). Package versions and release tags are not changed by this migration card.

## [0.4.2](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.4.1...lodestar-capset@0.4.2) (2026-12-23)

_`@eosway/lodestar-capset` has no authoring-type or implementation changes in 0.4.2. The 0.4.1 read-only UI kind vocabulary (`ui.location`, `ui.target`, `ui.notice`) is unchanged, and the wait-form execution receipt is a runtime/spec contract that does not alter capset tool, binding or manifest types. It is republished in lockstep with the six-package patch line; the same version completes phases 1–5 of the 0.4.2 test-governance work._

**中文摘要**：`@eosway/lodestar-capset` 0.4.2 无编写类型或实现变更：0.4.1 的只读 UI 种类词表（`ui.location`、`ui.target`、`ui.notice`）保持不变，wait-form 执行回执属于 runtime/spec 契约，不改动 capset 工具、binding 或清单类型；本包仅随六包补丁版本线同步重发。同版本完成 0.4.2 测试治理 Phase 1–5，改造的是 capset 编写套件与门禁的组织方式，不改变其对外行为。

### Release notes and test governance

- **No package behaviour change**: the authoring kit types and `define*` helpers ship unchanged; the bump keeps lockstep versions across the six packages.
- **Phase 1–3, product tests**: the capset authoring suite is an explicit unit layer and was slimmed to essential contract and safety anchors, keeping the coverage that guards `ReadTool.kind` typing and manifest helpers.
- **Phase 4, internal eval toolchain**: the offline eval CLI/runner moved to the private, unpublished `tools/eval` workspace package; `eval:selftest` runs its self-tests and is not part of the release gates.
- **Phase 5, D3 and CI gates**: `scripts/d3-gates.manifest.json` is the validated machine source for the fixed D3 nine steps, the four-leg test workflow (Ubuntu Node 22/24, Windows Node 24, macOS Node 24) and the nine-step release gate (build before contract/integration, no eval/L3). `test:examples` and external `capset-water` asset suites stay explicit and outside D3.

### Known limitations in 0.4.2

- Legacy eval cleanup and slimming of the `tools/eval` self-test suite are not part of 0.4.2; they are deferred to a later release.

## [0.4.1](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.4.0...lodestar-capset@0.4.1) (2026-12-20)

_`@eosway/lodestar-capset` 0.4.1 migrates the read-only UI tool kind typing to the runtime v0.4.1 vocabulary: `ReadTool.kind` accepts `ui.location`, `ui.target` and `ui.notice`, while the retired `ui.navigate` kind is no longer accepted. The package ships in the lockstep six-package release; tool names such as `ui.navigate` may remain when declared with `ui.location`._

**中文摘要**：`@eosway/lodestar-capset` 0.4.1 将只读 UI 工具类型迁到运行时 v0.4.1 词表：`ReadTool.kind` 接受 `ui.location`、`ui.target`、`ui.notice`，不再接受已退场的 `ui.navigate` 种类；工具名 `ui.navigate` 可保留，但须以 `ui.location` 声明。本包随六包同步发布。

### ⚠ BREAKING CHANGES

- **replace the read-only UI kind vocabulary**: `ReadTool.kind` now extracts `ui.location`, `ui.target` and `ui.notice` instead of `ui.navigate`. Custom capset definitions using `kind: 'ui.navigate'` must migrate to the new kind for the same tool; the removed kind is not kept as a compatibility alias ([bb9a79c](https://github.com/Eosway/lodestar/commit/bb9a79c28ae1fe5932c8cc1ed1ebe61bd60404c9))

### Release notes and migration

- **Mixed 0.4.0 / 0.4.1 clients are not compatible**: the 0.4.1 runtime retires the legacy durable `ui.navigate` event and its DTO/callback surface, and this package drops the matching legacy UI kind. Upgrade the six packages as one batch; a 0.4.0 panel is incompatible with a 0.4.1 kernel. Keep the kernel on 0.4.0 or move the panel with `v41-panel-consumes-041`; no legacy protocol alias or compatibility switch is provided.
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

## [0.4.0](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.8...lodestar-capset@0.4.0) (2026-12-18)

_`@eosway/lodestar-capset` 0.4.0 adds an optional `businessFailure` declaration to HTTP tool bindings so write tools can state deterministic business-failure evidence. The field is additive: assets that do not declare it load unchanged and are treated as having no declared failure evidence. The package ships as part of the lockstep v0.4.0 release (runtime refactor W0–W5e, W6 product conversation surface and B-69 redacted-delta chunking)._

**中文摘要**：`@eosway/lodestar-capset` 0.4.0 为 HTTP 工具绑定新增可选的 `businessFailure` 声明，用于声明写操作可判定的业务失败证据；该字段为加性变更，既有未声明资产加载行为不变。本包随六包同步发布，整条版本线包含 W0–W5e 运行层重构、W6 产品面与 B-69 分块修复。

### Features

- add `BusinessFailureDeclaration` and optional `HttpRequestSpec.businessFailure` so write tools can declare deterministic business-failure evidence through `httpStatuses` and/or `when` ([20fc143](https://github.com/Eosway/lodestar/commit/20fc14327d6c754acdc4a5489dd28f74e82b6bd5))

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

## [0.3.8](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.6...lodestar-capset@0.3.8) (2026-12-17)

_No public changes this cycle: the capability assets and the tool declaration types in capset's `src/` are untouched since 0.3.6, and capset republishes at 0.3.8 only to keep the six-package line in lockstep._

## [0.3.6](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.5...lodestar-capset@0.3.6) (2026-12-16)

_`ConfirmationPolicy` gains an optional `card` kind, and `ConfirmationCard` is re-exported from spec as the single word list. Existing assets declare no card, so their loading result is unchanged; a card that reads as harmless (`create`/`update`/`other`) while the tool is `irreversible` is reported as a degraded diagnostic by the runtime when the capset is compiled._

### ⚠ BREAKING CHANGES

- **give a confirmation card a kind so the panel can grade it**

### Features

- give a confirmation card a kind so the panel can grade it ([1147ead](https://github.com/Eosway/lodestar/commit/1147ead13378360508a19aeb4cf498abbecbbf0d))

## [0.3.5](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.4...lodestar-capset@0.3.5) (2026-12-14)

_No public changes this cycle: the capability assets and their schema are untouched, and capset republishes to keep the 0.3.5 line in lockstep._

## [0.3.4](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.3...lodestar-capset@0.3.4) (2026-12-13)

_No public changes in this patch: the chart bounds touch runtime and spec only and the asset format is untouched; capset republishes to keep the line on one version._

## [0.3.3](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.2...lodestar-capset@0.3.3) (2026-12-11)

_No public changes in this patch: the asset format is untouched, and it republishes so the six packages stay on one version._

## [0.3.2](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.1...lodestar-capset@0.3.2) (2026-12-11)

_The capability surface is unchanged; this release exists so the packaged dependency graph carries a single 0.3.2 everywhere._

## [0.3.1](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.0...lodestar-capset@0.3.1) (2026-12-11)

_The capability surface is unchanged in this cycle; this release republishes `0.3.1` to keep the six packages on one version._

## [0.3.0](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.2.0...lodestar-capset@0.3.0) (2026-12-10)

_The capability surface is unchanged in the 0.3 line; this release republishes it at `0.3.0` so `@eosway/lodestar-core` and `@eosway/lodestar-spec` resolve to the same version._

## [0.3.0-rc.3](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.0-rc.2...lodestar-capset@0.3.0-rc.3) (2026-12-10)

_No public API changes in this cycle: the capability surface is untouched; republished to keep the six packages on one version._

## [0.3.0-rc.2](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.3.0-rc.1...lodestar-capset@0.3.0-rc.2) (2026-12-10)

_The capability surface is untouched: this release keeps capset on the same version line as `core` and `spec` so the dependency graph resolves, with no shape changes for capability authors._

## [0.3.0-rc.1](https://github.com/Eosway/lodestar/compare/lodestar-capset@0.2.0...lodestar-capset@0.3.0-rc.1) (2026-12-09)

_The capability surface itself is unchanged; this release republishes it so `@eosway/lodestar-core` and `@eosway/lodestar-spec` resolve to the `0.3.0-rc.1` line._

## [0.2.0](https://github.com/eosway/lodestar/compare/lodestar-capset@0.1.0...lodestar-capset@0.2.0) (2026-12-08)

_First stable release of the 0.2 line: folds in everything from `0.2.0-rc.1` and `0.2.0-rc.2`._

## [0.2.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-capset@0.2.0-rc.1...lodestar-capset@0.2.0-rc.2) (2026-12-08)

_No public changes since 0.2.0-rc.1._

## [0.2.0-rc.1](https://github.com/eosway/lodestar/compare/lodestar-capset@0.1.0...lodestar-capset@0.2.0-rc.1) (2026-12-07)

## 0.1.0 (2026-12-06)

> The first stable release. 0.1.0 is the baseline we commit to; the entries below aggregate the whole project history, and the per-release notes for 0.1.0-rc.1 through rc.4 follow.

### Features

- add tool, binding and capset authoring types ([0f38b3d](https://github.com/eosway/lodestar/commit/0f38b3d8636581fe80889007d5bd17ad22cf1819))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- support path placeholders in binding paths ([e9aa74f](https://github.com/eosway/lodestar/commit/e9aa74f6823a02eacf055b77535ebb6d624e5f85))
- validate tool output and honour retryable codes ([d3d149e](https://github.com/eosway/lodestar/commit/d3d149e7d0c810a59992cf91afa13797969f6f56))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- compose capset members at boot ([0cc12d6](https://github.com/eosway/lodestar/commit/0cc12d64d0bb318e71842c769a0de02c403814e9))
- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))
- verify confirmation tokens instead of checking presence ([8fbd5a5](https://github.com/eosway/lodestar/commit/8fbd5a59c9baaa3f99ed1a3bf1427ef7f6445a83))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-capset@0.1.0-rc.3...lodestar-capset@0.1.0-rc.4) (2026-12-05)

### Features

- support path placeholders in binding paths ([e9aa74f](https://github.com/eosway/lodestar/commit/e9aa74f6823a02eacf055b77535ebb6d624e5f85))

## [0.1.0-rc.3](https://github.com/eosway/lodestar/compare/lodestar-capset@0.1.0-rc.2...lodestar-capset@0.1.0-rc.3) (2026-12-04)

### ⚠ BREAKING CHANGES

- Write tools must declare `audit` as `{ "logInput": true, "logOutput": true }`; read tools may declare `{ "logInput": true }`.

### Features

- verify confirmation tokens instead of checking presence ([8fbd5a5](https://github.com/eosway/lodestar/commit/8fbd5a59c9baaa3f99ed1a3bf1427ef7f6445a83))
- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))
- validate tool output and honour retryable codes ([d3d149e](https://github.com/eosway/lodestar/commit/d3d149e7d0c810a59992cf91afa13797969f6f56))
- keep log granularity and record redacted payloads ([e4c7d1b](https://github.com/eosway/lodestar/commit/e4c7d1bed1f8d00430fc0f0fc228fbb3d9cca2f7))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-capset@0.1.0-rc.1...lodestar-capset@0.1.0-rc.2) (2026-12-01)

## 0.1.0-rc.1 (2026-12-01)

### Features

- add tool, binding and capset authoring types ([0f38b3d](https://github.com/eosway/lodestar/commit/0f38b3d8636581fe80889007d5bd17ad22cf1819))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- compose capset members at boot ([0cc12d6](https://github.com/eosway/lodestar/commit/0cc12d64d0bb318e71842c769a0de02c403814e9))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))
