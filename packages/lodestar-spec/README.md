# @eosway/lodestar-spec

零依赖的契约层：JSON Schema、TypeScript 类型、事件名、错误码与状态枚举，是其余所有包的唯一事实来源。

## 工具的 `audit` 必须显式表态

`audit` 描述的是记录粒度，不是开关：审计不可关闭，但**记什么必须由资产作者选**。`tool.schema.json` 因此要求：

- 读类：`logInput` 必须出现，`false` 表示刻意不记入参；`logOutput` 可选。**建议写 `true`**——审计要能回答「谁在什么时候查了哪个时间窗、哪台设备」，只留哈希就答不了；`false` 只用于「入参本身就是敏感值」这种确实不该留的情况，并且应当在 `semantics.effect` 里写明理由。
- 写类：`logInput` 与 `logOutput` 都必须为 `true`。

缺 `logInput`（例如旧的 `"audit": {}`）在装载期即失败，issue 落在 `/audit/logInput`。no migration, direct replacement：把 `{}` 改成 `{ "logInput": true }` 或 `{ "logInput": false }` 即可，没有兼容层。

## A04-4 authorization contract (unreleased)

`RunView` / `RunStatusPayload` accept an optional public `authorization` projection with exactly `{ state, blockId, requestRevision, deadline }`; absent means no current public block or terminal. `ReauthorizeRequest` is exactly `{ blockId, requestRevision }`, `ReauthorizeResponse` exactly `{ runId, blockId, requestRevision, acceptedRevision, deadline }`, and `StreamReadyControl` exactly `{ v: 2, type: 'stream-ready', runId, throughSeq, terminal }`. New wire errors are returned as HTTP 200 with paired numeric `error` and string `code` from `HTTP_ERROR_NUMBERS`: `authorization_revoked` (`11403`), `authorization_unavailable` (`11503`), and `run_not_resumable` (`11471`) / `stale_authorization_revision` (`11481`) / `reauthorization_not_required` (`11482`) / `authorization_context_lost` (`11480`) / `event_cursor_out_of_range` (`11483`). Internal round, context, proof and grant fields never appear in these public shapes. See `packages/lodestar-vue/README.md` for the panel upgrade checklist.

## P02-50 B1 DTO

新增独立窄 DTO `ResumeCredentialsRequest = { kind: 'resume-credentials' }` 与 `ResumeCredentialsResponse = { runId: string; accepted: true }`。旧 `ReauthorizeRequest` / `ReauthorizeResponse` 的字段与精确形状保持不变；两者在服务端按严格 union 解析，不能混合。
