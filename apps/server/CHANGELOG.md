# Changelog

## 0.3.5 (2026-12-14)

_Upstream failures are no longer recorded as completed runs, a rejected call carries its outcome code on the item, and conversations can be archived instead of deleted._

### Features

- archive a conversation instead of deleting it ([681eafc](https://github.com/Eosway/lodestar/commit/681eafc4d7cee42c43829d46cf43c6517d97a08b))
- carry the outcome code into the tool result item ([8ebaaad](https://github.com/Eosway/lodestar/commit/8ebaaad2e0bd7eef2c7515c8b832e27c4c4f0657))

### Bug Fixes

- fail a run when the upstream model reports an error ([e8f7cd5](https://github.com/Eosway/lodestar/commit/e8f7cd5f97202c33bedad95250802062e446433b))
- cut conversation titles at a sentence break ([9bf4a91](https://github.com/Eosway/lodestar/commit/9bf4a911347cfc6049651284c18e730f0463b769))

## 0.3.4 (2026-12-13)

_The composed recorder now forwards all seven parameters, so `timing` and `chart` reach the stored tool call instead of being dropped at that layer; `elapsedMs` had been stuck at 0._

### Bug Fixes

- forward timing and chart through the composed recorder ([ef5d14b](https://github.com/Eosway/lodestar/commit/ef5d14b5f9b1eca6883a27a794eca7314fc6d713))

## 0.3.3 (2026-12-11)

_A conversation now stores the tool timing, the chart projection, and a closing output for calls left dangling by a non-completed round; list rows report the pending approval count and the last activity time._

### Features

- keep tool timing, close dangling calls, describe list activity ([9af8799](https://github.com/Eosway/lodestar/commit/9af87990a5fed9b9fce28273030b37bc2439a488))
- carry the chart projection on function_call_output ([89eab08](https://github.com/Eosway/lodestar/commit/89eab08f842ab914999ec119b84d656489b97876))

## 0.3.2 (2026-12-11)

_No server changes in this patch: the private app follows the 0.3.2 line so the workspace runs on one version._

## 0.3.1 (2026-12-11)

_0.3.1 is a bug-fix release on the items model. A conversation now records only what the user said and the assistant's finished answer — a completed round that never spoke, and an unfinished one, write no assistant item — a default title is derived from the first input and cut by code points, the conversation detail reports the run that is still in progress, and a conversation can be renamed with `PATCH /conversations/:id`._

### ⚠ BREAKING CHANGES

- **keep conversation items honest about what the assistant said**

### Features

- keep conversation items honest about what the assistant said ([f2f6af8](https://github.com/Eosway/lodestar/commit/f2f6af82239501df5ac2c401c1ee9dba989c663d))
- report the in-progress run on the conversation detail ([808055b](https://github.com/Eosway/lodestar/commit/808055b532a76dfd1e8c76ce5736dad4184598ce))
- rename a conversation through `PATCH /conversations/:id` ([f2f6af8](https://github.com/Eosway/lodestar/commit/f2f6af82239501df5ac2c401c1ee9dba989c663d))

### Bug Fixes

- bind a rename to its actor and cut the title by code points ([6c730ea](https://github.com/Eosway/lodestar/commit/6c730ea1329bb42856045367878a95e7cc801566))

## 0.3.0 (2026-12-10)

_0.3.0 drops the pre-items schema without a migration: an existing database is refused at startup unless `LODESTAR_DB_RESET=1` opts into the rebuild, and that rebuild discards the old conversations._

### ⚠ BREAKING CHANGES

- **decide approvals by item and resume in a new run**
- **drop the message and confirmation tables and read history from items alone**
- **end the run on reject and drop the confirmations.comment column**
- **make run.start conversationId optional and ban the runId stand-in**
- **refuse to start on a legacy database unless LODESTAR_DB_RESET asks for a rebuild**
- **stop inventing a session id for a run without a conversation**

### Features

- end the run on reject and drop the confirmations.comment column ([d9b129d](https://github.com/Eosway/lodestar/commit/d9b129d51e8c0538adbbdb37f32ba6d64c862b4b))
- decide approvals by item and resume in a new run ([0e12585](https://github.com/Eosway/lodestar/commit/0e1258578cf5fbfb065db2b571e0a69c0bd60efc))
- add the conversation foundation multi-turn needs ([e955253](https://github.com/Eosway/lodestar/commit/e955253ead0dd4b1e50a323fbb6f4573a6953f9d))
- add the items table and rebuild legacy databases ([aa83b6c](https://github.com/Eosway/lodestar/commit/aa83b6c307438fb4dff207f523f9d33692afc6e8))
- announce a destructive migration before it drops the old column ([1b51f88](https://github.com/Eosway/lodestar/commit/1b51f882280c4fcf4ba716d4680bd9d2de1e6a1c))
- announce appended items and expire approvals on a timer ([ca2c891](https://github.com/Eosway/lodestar/commit/ca2c891508a7b607a0dd2b4fb02ca657457201e7))
- assemble runs from conversation items and record tool exchanges ([124ff33](https://github.com/Eosway/lodestar/commit/124ff33ff0ea3d665a58f280113e26e3537a06b7))
- default history injection to on ([abd6e88](https://github.com/Eosway/lodestar/commit/abd6e886564b1d782e3a98092ee1b4dc6daff6f1))
- end the run at the approval point and park the call as pending ([893d92e](https://github.com/Eosway/lodestar/commit/893d92e5e558176e7ae68815822beecd73e32fb1))
- inject prior turns when the flag is on, and say why a round ended ([4899661](https://github.com/Eosway/lodestar/commit/48996610b9f64362e1a9d5aa17a0ba801d553b7d))
- keep the model-visible tool text on the invocation row ([05efa57](https://github.com/Eosway/lodestar/commit/05efa57e514cc66ed6068b1f28fc541e5394d326))
- let a thinking level reach the responses effort ([473d08f](https://github.com/Eosway/lodestar/commit/473d08f2847949611a5ce84640d60d4236be1dc7))
- record the provider call id on tool invocations ([7f28143](https://github.com/Eosway/lodestar/commit/7f281437364fea46b447a53a8d5d365fcfcff485))
- refuse to start on a legacy database unless LODESTAR_DB_RESET asks for a rebuild ([308a230](https://github.com/Eosway/lodestar/commit/308a230a1fb4fec240107aab372edeb99feb7d15))
- stop inventing a session id for a run without a conversation ([e71fed2](https://github.com/Eosway/lodestar/commit/e71fed2c5b315df59b568a7d7c0664475207c38e))
- store the projection and feed it to the history steps ([45c0f4b](https://github.com/Eosway/lodestar/commit/45c0f4b0c82f240c1bbcc2f80e60130703baead7))
- switch the qwen thinking mode through the model compat ([6db9d23](https://github.com/Eosway/lodestar/commit/6db9d237c4721fed4889de18967e3fa9eb1aada6))
- write conversation items and serve them ([021fe44](https://github.com/Eosway/lodestar/commit/021fe44753d846bda7c4f332f00962e661de052c))
- make run.start conversationId optional and ban the runId stand-in ([42be032](https://github.com/Eosway/lodestar/commit/42be0323164d5cb5d3fa5214a7fda21fa1ce65f2))

### Bug Fixes

- answer an overflow with the lowercase wire code ([026bdcb](https://github.com/Eosway/lodestar/commit/026bdcb5cf2470a1bb0b01071c90cbb35565d78f))
- define a turn by run_id and reject a history budget below one turn ([c023d70](https://github.com/Eosway/lodestar/commit/c023d70cdfa1d081526c26bb2c37ecb64778d55a))
- finish a rejected approval as completed and pass the context ceiling through ([3e1e7a1](https://github.com/Eosway/lodestar/commit/3e1e7a162219310b5222bec398a204e6fbdb94d3))
- let a settled run replay its terminal frame ([b55450d](https://github.com/Eosway/lodestar/commit/b55450d1a8519226b2534fa245aea2eadffb69e6))
- let run.end mean the turn is readable, and let the decision pick the reason ([23e3282](https://github.com/Eosway/lodestar/commit/23e32825714121097b264c384663a9036c3725d1))
- write a turn's messages once, and hold run.end out of the first replay ([ebe56df](https://github.com/Eosway/lodestar/commit/ebe56df188a2425ace506783a4fc5c20928815fa))

### Code Refactoring

- drop the message and confirmation tables and read history from items alone ([f5db8ab](https://github.com/Eosway/lodestar/commit/f5db8abb7b653320b32d92e141b707e9c92d5ce2))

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
