# Changelog

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0-rc.3...lodestar-core@0.1.0-rc.4) (2026-12-05)

_No public changes since `0.1.0-rc.3`._

## [0.1.0-rc.3](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0-rc.2...lodestar-core@0.1.0-rc.3) (2026-12-04)

### ⚠ BREAKING CHANGES

- `ScopeCheck` and the `scope` input of `authorize()` are gone: authorisation is permissions ∩ risk, and row visibility belongs to the business backend.

### Features

- gate endpoint data scope at load time ([c71a8e2](https://github.com/eosway/lodestar/commit/c71a8e2193638333eb13e57b9afadefb71b049a1))

### Tests

- gate the test trees and harden the harness ([2c9818a](https://github.com/eosway/lodestar/commit/2c9818a8060b10eb7247b540d2de9e7428b713b6))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-core@0.1.0-rc.1...lodestar-core@0.1.0-rc.2) (2026-12-01)

### Tests

- resolve workspace packages from source ([5ca2602](https://github.com/eosway/lodestar/commit/5ca26028b5c6df77a9361aad6e0a150dc753b23a))

## 0.1.0-rc.1 (2026-12-01)

### Features

- add authorization, composition and assertion rules ([35a98be](https://github.com/eosway/lodestar/commit/35a98be0042454c77e85b0f0699aa800518b082f))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- parse identity headers and enforce run ownership ([1db20c6](https://github.com/eosway/lodestar/commit/1db20c64d74dcd42afed004cb9a4577eb944dfdb))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))

### Miscellaneous Chores

- add workspace package skeleton and docs ([f91069e](https://github.com/eosway/lodestar/commit/f91069eedb559feeafd423588d14d8a5d634c5a6))
- publish English descriptions ([1f9bc3c](https://github.com/eosway/lodestar/commit/1f9bc3c28d892258dda54a1bbcebe8955767c225))

### Tests

- move ledger checks into vitest contract project ([7f8a170](https://github.com/eosway/lodestar/commit/7f8a170dab0d984aeb8034766e5d5cf1a9516581))
