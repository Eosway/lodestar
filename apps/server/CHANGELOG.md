# Changelog

## 0.3.0-rc.3 (2026-12-10)

_No server changes in this cycle: the private workspace app ships alongside the six packages on one version._

## 0.3.0-rc.2 (2026-12-10)

### ⚠ BREAKING CHANGES

- **decide approvals by item and resume in a new run**
- **drop the message and confirmation tables and read history from items alone**

### Features

- decide approvals by item and resume in a new run ([0e12585](https://github.com/Eosway/lodestar/commit/0e1258578cf5fbfb065db2b571e0a69c0bd60efc))
- add the items table and rebuild legacy databases ([aa83b6c](https://github.com/Eosway/lodestar/commit/aa83b6c307438fb4dff207f523f9d33692afc6e8))
- announce appended items and expire approvals on a timer ([ca2c891](https://github.com/Eosway/lodestar/commit/ca2c891508a7b607a0dd2b4fb02ca657457201e7))
- assemble runs from conversation items and record tool exchanges ([124ff33](https://github.com/Eosway/lodestar/commit/124ff33ff0ea3d665a58f280113e26e3537a06b7))
- default history injection to on ([abd6e88](https://github.com/Eosway/lodestar/commit/abd6e886564b1d782e3a98092ee1b4dc6daff6f1))
- end the run at the approval point and park the call as pending ([893d92e](https://github.com/Eosway/lodestar/commit/893d92e5e558176e7ae68815822beecd73e32fb1))
- keep the model-visible tool text on the invocation row ([05efa57](https://github.com/Eosway/lodestar/commit/05efa57e514cc66ed6068b1f28fc541e5394d326))
- let a thinking level reach the responses effort ([473d08f](https://github.com/Eosway/lodestar/commit/473d08f2847949611a5ce84640d60d4236be1dc7))
- record the provider call id on tool invocations ([7f28143](https://github.com/Eosway/lodestar/commit/7f281437364fea46b447a53a8d5d365fcfcff485))
- store the projection and feed it to the history steps ([45c0f4b](https://github.com/Eosway/lodestar/commit/45c0f4b0c82f240c1bbcc2f80e60130703baead7))
- switch the qwen thinking mode through the model compat ([6db9d23](https://github.com/Eosway/lodestar/commit/6db9d237c4721fed4889de18967e3fa9eb1aada6))
- write conversation items and serve them ([021fe44](https://github.com/Eosway/lodestar/commit/021fe44753d846bda7c4f332f00962e661de052c))

### Bug Fixes

- answer an overflow with the lowercase wire code ([026bdcb](https://github.com/Eosway/lodestar/commit/026bdcb5cf2470a1bb0b01071c90cbb35565d78f))
- finish a rejected approval as completed and pass the context ceiling through ([3e1e7a1](https://github.com/Eosway/lodestar/commit/3e1e7a162219310b5222bec398a204e6fbdb94d3))

### Code Refactoring

- drop the message and confirmation tables and read history from items alone ([f5db8ab](https://github.com/Eosway/lodestar/commit/f5db8abb7b653320b32d92e141b707e9c92d5ce2))
