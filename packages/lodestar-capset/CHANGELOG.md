# Changelog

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

### Tests

- gate the test trees and harden the harness ([2c9818a](https://github.com/eosway/lodestar/commit/2c9818a8060b10eb7247b540d2de9e7428b713b6))

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-capset@0.1.0-rc.1...lodestar-capset@0.1.0-rc.2) (2026-12-01)

## 0.1.0-rc.1 (2026-12-01)

### Features

- add tool, binding and capset authoring types ([0f38b3d](https://github.com/eosway/lodestar/commit/0f38b3d8636581fe80889007d5bd17ad22cf1819))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- add fetch transport and end-to-end agent smoke ([c977fb5](https://github.com/eosway/lodestar/commit/c977fb5ea934994a9e432b3f0687102ef4543076))
- compose capset members at boot ([0cc12d6](https://github.com/eosway/lodestar/commit/0cc12d64d0bb318e71842c769a0de02c403814e9))

### Bug Fixes

- fail closed assertions and composition ([ded8f72](https://github.com/eosway/lodestar/commit/ded8f72eaff4417527b5f75cab355bb9af25b8cc))

### Miscellaneous Chores

- add workspace package skeleton and docs ([f91069e](https://github.com/eosway/lodestar/commit/f91069eedb559feeafd423588d14d8a5d634c5a6))
- publish English descriptions ([1f9bc3c](https://github.com/eosway/lodestar/commit/1f9bc3c28d892258dda54a1bbcebe8955767c225))

### Tests

- move ledger checks into vitest contract project ([7f8a170](https://github.com/eosway/lodestar/commit/7f8a170dab0d984aeb8034766e5d5cf1a9516581))
