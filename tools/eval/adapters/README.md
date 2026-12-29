# adapters

唯一允许接触产品表面的薄适配层：产品公开入口、`@eosway/lodestar-server/governed`、`@eosway/lodestar-persistence/sqlite` 或 HTTP。

- 只允许相对 import `adapters/**`、Node 标准库与产品公开包入口；server 仅 `@eosway/lodestar-server/governed`，persistence 仅 `@eosway/lodestar-persistence/sqlite`（不补根入口，不 import `/src` 或 `/dist` 子路径）。
- 不得用相对路径进入 `apps/**`、`packages/**`；不得 import `@eosway/lodestar-eval` 自身或其它 eval 层。
- 产品依赖方向只能是 eval → 产品；产品包不得反向依赖。
- Server 仅导出 `@eosway/lodestar-server/governed`。边界检查继续拒绝包根和已退场的 `/testing`。
