# Changelog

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

### Code Refactoring

- drop the unproduced tool.end resultSummary field ([ebf2a2e](https://github.com/eosway/lodestar/commit/ebf2a2edd2f9a1bee56c320164de0c31a59d33db))

### Tests

- gate the test trees and harden the harness ([2c9818a](https://github.com/eosway/lodestar/commit/2c9818a8060b10eb7247b540d2de9e7428b713b6))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0-rc.1...lodestar-vue@0.1.0-rc.2) (2026-12-01)

### Tests

- resolve workspace packages from source ([5ca2602](https://github.com/eosway/lodestar/commit/5ca26028b5c6df77a9361aad6e0a150dc753b23a))

## 0.1.0-rc.1 (2026-12-01)

### Features

- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- cancel and time-bound a run ([23797b1](https://github.com/eosway/lodestar/commit/23797b13a16721b21b5b774e88fb685bc0dcdb64))
- add headless run composable and components ([9b5a579](https://github.com/eosway/lodestar/commit/9b5a5790f4860bdb9a6d47aa6186441a702c28cf))

### Bug Fixes

- guard run lifecycle and terminal state ([ced39d1](https://github.com/eosway/lodestar/commit/ced39d18026e7e91d5552947ce58c20f3cb5ebc0))

### Miscellaneous Chores

- add workspace package skeleton and docs ([f91069e](https://github.com/eosway/lodestar/commit/f91069eedb559feeafd423588d14d8a5d634c5a6))
- publish English descriptions ([1f9bc3c](https://github.com/eosway/lodestar/commit/1f9bc3c28d892258dda54a1bbcebe8955767c225))
