# @eosway/lodestar-spec

零依赖的契约层：JSON Schema、TypeScript 类型、事件名、错误码与状态枚举，是其余所有包的唯一事实来源。

## 工具的 `audit` 必须显式表态

`audit` 描述的是记录粒度，不是开关：审计不可关闭，但**记什么必须由资产作者选**。`tool.schema.json` 因此要求：

- 读类：`logInput` 必须出现，`false` 表示刻意不记入参；`logOutput` 可选。**建议写 `true`**——审计要能回答「谁在什么时候查了哪个时间窗、哪台设备」，只留哈希就答不了；`false` 只用于「入参本身就是敏感值」这种确实不该留的情况，并且应当在 `semantics.effect` 里写明理由。
- 写类：`logInput` 与 `logOutput` 都必须为 `true`。

缺 `logInput`（例如旧的 `"audit": {}`）在装载期即失败，issue 落在 `/audit/logInput`。no migration, direct replacement：把 `{}` 改成 `{ "logInput": true }` 或 `{ "logInput": false }` 即可，没有兼容层。
