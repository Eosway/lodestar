# Changelog

## [0.1.0-rc.2](https://github.com/eosway/lodestar/compare/lodestar-runtime@0.1.0-rc.1...lodestar-runtime@0.1.0-rc.2) (2026-12-01)

### Tests

- resolve workspace packages from source ([5ca2602](https://github.com/eosway/lodestar/commit/5ca26028b5c6df77a9361aad6e0a150dc753b23a))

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

### Miscellaneous Chores

- add workspace package skeleton and docs ([f91069e](https://github.com/eosway/lodestar/commit/f91069eedb559feeafd423588d14d8a5d634c5a6))
- publish English descriptions ([1f9bc3c](https://github.com/eosway/lodestar/commit/1f9bc3c28d892258dda54a1bbcebe8955767c225))

### Code Refactoring

- split node capset loader entry ([f7a81bf](https://github.com/eosway/lodestar/commit/f7a81bf67b9a18b8514fb3aa60456a6175049776))

### Tests

- move ledger checks into vitest contract project ([7f8a170](https://github.com/eosway/lodestar/commit/7f8a170dab0d984aeb8034766e5d5cf1a9516581))
- cover empty permissions and empty results ([57a4b8c](https://github.com/eosway/lodestar/commit/57a4b8c5017d8eac69b105d077786db1d0c8ee13))
