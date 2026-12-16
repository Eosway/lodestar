# Changelog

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
