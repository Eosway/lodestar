# Changelog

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
