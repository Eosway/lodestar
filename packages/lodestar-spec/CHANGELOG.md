# Changelog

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

### Miscellaneous Chores

- initialize monorepo and engineering setup ([06b724c](https://github.com/eosway/lodestar/commit/06b724cbb732ff08a31a0a74a64ac942b5eb478d))
- publish English descriptions ([1f9bc3c](https://github.com/eosway/lodestar/commit/1f9bc3c28d892258dda54a1bbcebe8955767c225))

### Tests

- move ledger checks into vitest contract project ([7f8a170](https://github.com/eosway/lodestar/commit/7f8a170dab0d984aeb8034766e5d5cf1a9516581))
