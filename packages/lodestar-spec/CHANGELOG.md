# Changelog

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
