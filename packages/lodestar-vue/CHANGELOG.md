# Changelog

## 0.1.0 (2026-12-06)

> The first stable release. 0.1.0 is the baseline we commit to; the entries below aggregate the whole project history, and the per-release notes for 0.1.0-rc.1 through rc.4 follow.

### Features

- answer an in-session confirmation from the client side ([69df265](https://github.com/eosway/lodestar/commit/69df265ee60e065f6df81db17c9906d12edb2c38))
- publish a contract entry so one package is enough ([df5fdb7](https://github.com/eosway/lodestar/commit/df5fdb722f5f31ed59f56428aa20554145564ce7))
- carry archive state and route-level error codes ([57c773f](https://github.com/eosway/lodestar/commit/57c773f2fce48753950931b0ea32fb4cc1d4e673))
- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- let stop reach a run the client can no longer name ([86a807c](https://github.com/eosway/lodestar/commit/86a807cf9c092fc071823725992c5b1c7443eb16))
- cancel and time-bound a run ([23797b1](https://github.com/eosway/lodestar/commit/23797b13a16721b21b5b774e88fb685bc0dcdb64))
- add headless run composable and components ([9b5a579](https://github.com/eosway/lodestar/commit/9b5a5790f4860bdb9a6d47aa6186441a702c28cf))
- hold status at verifying until the record confirms a terminal state ([2fe89ce](https://github.com/eosway/lodestar/commit/2fe89cef6240ed34e47e0217796d56399e86a67e))
- reconcile the terminal status against the authoritative record ([5dff65e](https://github.com/eosway/lodestar/commit/5dff65ee7193de88a016529dde7b327f4b9c0af1))
- send one idempotency key per message and retry once without a response ([1503278](https://github.com/eosway/lodestar/commit/1503278e5b34ce64d6fda6293c33001871d2861f))

### Bug Fixes

- settle an expired run as expired and name the enum field once ([1b028ff](https://github.com/eosway/lodestar/commit/1b028ffdab8ac5f8ca381972fca71f7ba34311c2))
- report expired confirmations and keep their redacted args ([6cc0267](https://github.com/eosway/lodestar/commit/6cc0267a4a2b15d1ad00a1f0dee215691e91d7bd))
- judge an async result by the turn that asked, not by now ([49a4847](https://github.com/eosway/lodestar/commit/49a484778bc34aa7e0b6738ef7dbd36817cea037))
- clear the countdown when the round is reset ([46a82d1](https://github.com/eosway/lodestar/commit/46a82d1e07c6003deab1d2d9a2749bb8f0acf040))
- guard run lifecycle and terminal state ([ced39d1](https://github.com/eosway/lodestar/commit/ced39d18026e7e91d5552947ce58c20f3cb5ebc0))
- keep a confirmation answerable after the stream dies ([df683e9](https://github.com/eosway/lodestar/commit/df683e906f311baab98da6b83dbbb662b2a2d363))
- keep a lost stream from announcing a failure ([1d45ec9](https://github.com/eosway/lodestar/commit/1d45ec954d3f0eb23d57d105378ecd0f65ebd5e8))
- let stop reach a run that is still being created ([96d1521](https://github.com/eosway/lodestar/commit/96d1521c6dde7f8e32330ca28aacf738b79737e3))
- reuse the submission key when the same message comes back ([0a4a2cb](https://github.com/eosway/lodestar/commit/0a4a2cb2873bde7987a1bbe5752687919150615b))

## [0.1.0-rc.4](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0-rc.3...lodestar-vue@0.1.0-rc.4) (2026-12-05)

### ⚠ BREAKING CHANGES

- `ToolCard.status` gains `'unknown'`: the run completed, but the card never saw `tool.end`. Exhaustive switches over the old four values need a fifth branch.

### Features

- send one idempotency key per message and retry once without a response ([1503278](https://github.com/eosway/lodestar/commit/1503278e5b34ce64d6fda6293c33001871d2861f))
- publish a contract entry so one package is enough ([df5fdb7](https://github.com/eosway/lodestar/commit/df5fdb722f5f31ed59f56428aa20554145564ce7))
- let stop reach a run the client can no longer name ([86a807c](https://github.com/eosway/lodestar/commit/86a807cf9c092fc071823725992c5b1c7443eb16))

### Bug Fixes

- reuse the submission key when the same message comes back ([0a4a2cb](https://github.com/eosway/lodestar/commit/0a4a2cb2873bde7987a1bbe5752687919150615b))
- keep a lost stream from announcing a failure ([1d45ec9](https://github.com/eosway/lodestar/commit/1d45ec954d3f0eb23d57d105378ecd0f65ebd5e8))
- keep a confirmation answerable after the stream dies ([df683e9](https://github.com/eosway/lodestar/commit/df683e906f311baab98da6b83dbbb662b2a2d363))
- let stop reach a run that is still being created ([96d1521](https://github.com/eosway/lodestar/commit/96d1521c6dde7f8e32330ca28aacf738b79737e3))
- judge an async result by the turn that asked, not by now ([49a4847](https://github.com/eosway/lodestar/commit/49a484778bc34aa7e0b6738ef7dbd36817cea037))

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

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-vue@0.1.0-rc.1...lodestar-vue@0.1.0-rc.2) (2026-12-01)

## 0.1.0-rc.1 (2026-12-01)

### Features

- gate and validate package publishing ([58054ad](https://github.com/eosway/lodestar/commit/58054ad9cc0321129813231bdd7a179a879dd917))
- cancel and time-bound a run ([23797b1](https://github.com/eosway/lodestar/commit/23797b13a16721b21b5b774e88fb685bc0dcdb64))
- add headless run composable and components ([9b5a579](https://github.com/eosway/lodestar/commit/9b5a5790f4860bdb9a6d47aa6186441a702c28cf))

### Bug Fixes

- guard run lifecycle and terminal state ([ced39d1](https://github.com/eosway/lodestar/commit/ced39d18026e7e91d5552947ce58c20f3cb5ebc0))
