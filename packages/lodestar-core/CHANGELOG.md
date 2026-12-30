# Changelog

## [0.4.3](https://github.com/Eosway/lodestar/compare/lodestar-core@0.4.2...lodestar-core@0.4.3) (2026-12-30)

**中文摘要**：导出纯路径模板工具，供能力集校验与运行时共享。

**English summary.** Exports pure path-template helpers for capability validation and runtime execution.

- 可从 `@eosway/lodestar-core` 导入 `PLACEHOLDER`、`PathParamMissError`、`placeholdersOf` 和 `fillPath`。原 runtime 根路径导入继续可用。

## [0.4.2](https://github.com/Eosway/lodestar/compare/lodestar-core@0.4.1...lodestar-core@0.4.2) (2026-12-23)

_`@eosway/lodestar-core` has no public API or implementation changes in 0.4.2. It is republished in lockstep with the six-package patch line; the wait-form execution-receipt feature ships in spec, runtime and the server, not here. This version also completes phases 1–5 of the 0.4.2 test-governance work: the core rule suite stays in its explicit unit layer and was trimmed to essential contract and safety anchors, the eval toolchain moved to the private `tools/eval` package, and the D3/release gates now come from one validated manifest._

**中文摘要**：`@eosway/lodestar-core` 0.4.2 无公共 API 或实现变更，仅随六包补丁版本线同步重发；wait-form 执行回执特性由 spec、runtime 与服务端交付，不涉及本包。同版本完成 0.4.2 测试治理 Phase 1–5：core 规则测试保留在显式 unit 层并精简到关键契约与安全锚点，评测工具链迁入私有 `tools/eval` 包，D3 与发布门禁改由同一份经校验的 manifest 驱动。

### Release notes and test governance

- **No package behaviour change**: the stateless rule layer (authorization, composition checks, assertion evaluation and audit models) ships unchanged; the bump keeps lockstep versions across the six packages.
- **Phase 1–3, product tests**: core's rule suite is unit-only and was slimmed to essential contract and safety anchors without changing the rules it guards.
- **Phase 4, internal eval toolchain**: the offline eval CLI/runner moved to the private, unpublished `tools/eval` workspace package; `eval:selftest` runs its self-tests and is not part of the release gates.
- **Phase 5, D3 and CI gates**: `scripts/d3-gates.manifest.json` is the validated machine source for the fixed D3 nine steps, the four-leg test workflow (Ubuntu Node 22/24, Windows Node 24, macOS Node 24) and the nine-step release gate (build before contract/integration, no eval/L3). `test:examples` and external `capset-water` asset suites stay explicit and outside D3.

### Known limitations in 0.4.2

- Legacy eval cleanup and slimming of the `tools/eval` self-test suite are not part of 0.4.2; they are deferred to a later release.

## [0.4.1](https://github.com/Eosway/lodestar/compare/lodestar-core@0.4.0...lodestar-core@0.4.1) (2026-12-20)

_`@eosway/lodestar-core` receives no public API or implementation changes in 0.4.1. It is republished in lockstep with the six-package patch line; the UI/wait contracts, runtime behaviour, client bindings and migration fixes in this line ship in their owning packages._

**中文摘要**：`@eosway/lodestar-core` 0.4.1 无公共 API 或实现变更，仅随六包补丁版本线同步重发；本版本的 UI/等待契约、运行时行为、客户端绑定及迁移修复均由各自所属包交付。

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

## [0.4.0](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.8...lodestar-core@0.4.0) (2026-12-18)

_`@eosway/lodestar-core` 0.4.0 removes the stateless plan-composition API: composition is now runtime policy, while authorization, assertions, path handling and decisions remain in core. It ships as part of the lockstep v0.4.0 release (runtime refactor W0–W5e, W6 product conversation surface and B-69 redacted-delta chunking)._

**中文摘要**：`@eosway/lodestar-core` 0.4.0 移除无状态的计划组合 API，组合合法性改由运行时内部策略负责；核心授权、断言、路径与裁决模型保留。本包随六包同步发布，整条版本线包含 W0–W5e 运行层重构、W6 产品面与 B-69 分块修复。

### ⚠ BREAKING CHANGES

- **remove `compose`, `PlanContext` and `ToolRef` from `@eosway/lodestar-core`**: tool-plan composition legality is internal to `@eosway/lodestar-runtime` and is no longer a public core/spec contract; callers must stop importing these symbols ([e0f04b5](https://github.com/Eosway/lodestar/commit/e0f04b516a2c8af27955262529a72668cbb50399))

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

## [0.3.8](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.6...lodestar-core@0.3.8) (2026-12-17)

_No public changes this cycle: nothing in core's `src/` changed since 0.3.6, so 0.3.8 is a lockstep republish of the same code._

## [0.3.6](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.5...lodestar-core@0.3.6) (2026-12-16)

_No public changes this cycle: core's `src/` is untouched since 0.3.5, and it republishes at 0.3.6 only so the lockstep line keeps one version across the workspace._

## [0.3.5](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.4...lodestar-core@0.3.5) (2026-12-14)

_No public changes this cycle: the release work stayed in spec, the server and the bindings, and core republishes so the six packages stay on one version._

## [0.3.4](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.3...lodestar-core@0.3.4) (2026-12-13)

_No public changes in this patch: the chart ceiling lives in runtime and spec, and core republishes so the six packages stay on one version._

## [0.3.3](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.2...lodestar-core@0.3.3) (2026-12-11)

_No public changes in this patch: the runtime-only fixes leave core untouched, and it republishes so the six packages stay on one version._

## [0.3.2](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.1...lodestar-core@0.3.2) (2026-12-11)

_No public changes: core is republished so the 0.3.2 line resolves as one version and `@eosway/lodestar-spec` keeps pointing at the same release._

## [0.3.1](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.0...lodestar-core@0.3.1) (2026-12-11)

_No public changes in this cycle: the fixes landed in the packages built on core, and this release republishes `0.3.1` so the dependency graph keeps resolving._

## [0.3.0](https://github.com/Eosway/lodestar/compare/lodestar-core@0.2.0...lodestar-core@0.3.0) (2026-12-10)

_No public changes in the 0.3 line: the work landed in the packages built on core, and this release carries `@eosway/lodestar-spec` at `0.3.0` so the dependency graph still resolves._

## [0.3.0-rc.3](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.0-rc.2...lodestar-core@0.3.0-rc.3) (2026-12-10)

_No public API changes in this cycle: core republishes only so its `@eosway/lodestar-spec` range points at `0.3.0-rc.3`._

## [0.3.0-rc.2](https://github.com/Eosway/lodestar/compare/lodestar-core@0.3.0-rc.1...lodestar-core@0.3.0-rc.2) (2026-12-10)

_No public API changes in this cycle: the item model landed in `spec` and the assembly in `runtime`, so core republishes to carry `@eosway/lodestar-spec` at `0.3.0-rc.2`._

## [0.3.0-rc.1](https://github.com/Eosway/lodestar/compare/lodestar-core@0.2.0...lodestar-core@0.3.0-rc.1) (2026-12-09)

_No public API changes in this cycle: the 0.3 work landed in the packages that depend on core, and this release carries `@eosway/lodestar-spec` at `0.3.0-rc.1` so the dependency graph keeps resolving._

## [0.2.0](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0...lodestar-core@0.2.0) (2026-12-08)

_First stable release of the 0.2 line: folds in everything from `0.2.0-rc.1` and `0.2.0-rc.2`._

## [0.2.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-core@0.2.0-rc.1...lodestar-core@0.2.0-rc.2) (2026-12-08)

_No public changes since 0.2.0-rc.1._

## [0.2.0-rc.1](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0...lodestar-core@0.2.0-rc.1) (2026-12-07)

## 0.1.0 (2026-12-06)

> The first stable release. 0.1.0 is the baseline we commit to; the entries below aggregate the whole project history, and the per-release notes for 0.1.0-rc.1 through rc.4 follow.

### Features

- add authorization, composition and assertion rules ([35a98be](https://github.com/eosway/lodestar/commit/35a98be0042454c77e85b0f0699aa800518b082f))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- parse identity headers and enforce run ownership ([1db20c6](https://github.com/eosway/lodestar/commit/1db20c64d74dcd42afed004cb9a4577eb944dfdb))
- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0-rc.3...lodestar-core@0.1.0-rc.4) (2026-12-05)

_No public changes since `0.1.0-rc.3`._

## [0.1.0-rc.3](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0-rc.2...lodestar-core@0.1.0-rc.3) (2026-12-04)

### ⚠ BREAKING CHANGES

- `ScopeCheck` and the `scope` input of `authorize()` are gone: authorisation is permissions ∩ risk, and row visibility belongs to the business backend.

### Features

- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0-rc.1...lodestar-core@0.1.0-rc.2) (2026-12-01)

## 0.1.0-rc.1 (2026-12-01)

### Features

- add authorization, composition and assertion rules ([35a98be](https://github.com/eosway/lodestar/commit/35a98be0042454c77e85b0f0699aa800518b082f))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- parse identity headers and enforce run ownership ([1db20c6](https://github.com/eosway/lodestar/commit/1db20c64d74dcd42afed004cb9a4577eb944dfdb))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))
