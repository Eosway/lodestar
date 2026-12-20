# Eval fixture v2 契约

实现：`scripts/lib/eval-fixture.mjs`（校验/规范化）、`scripts/lib/eval-stub-v2.mjs`（状态化 HTTP stub）。
入口兼容：`scripts/lib/eval-stub.mjs` 的 `createStub(routes, options)` 在文档带 `schemaVersion` 时转交 `createStatefulStub`；`scripts/eval.mjs` 的 lint 同样按 `schemaVersion` 进入 v2 校验，不再落到 v1 的 `times`/`support`/`wildcard` 规则。

## 为什么需要 v2

v1 夹具按「method + path 命中第 N 次返回第 N 条静态响应」回放：读不到写入后的新状态，无法区分「写前/写后」，只能靠 `times`/`support`/`wildcard` 兜底。v2 改为**资源初始状态 + 路由操作**：

- 没有回放队列、没有 `support`、没有通配整段 query 的 `wildcard`；
- 请求命中后由状态机计算响应，写入成功才改变资源，失败不推进自增 id；
- 固定时钟来自夹具，不读宿主 `Date`；
- 未知字段/旧字段一律 lint 报错，避免「看起来仍在回放」的假绿。

## 顶层文档

```json
{
  "schemaVersion": 2,
  "fixtureId": "device-min",
  "clock": { "now": "2026-12-20T02:00:00.000Z" },
  "resources": { "devices": [{ "id": 1001, "sn": "SN-1", "type": 2, "state": 0 }] },
  "routes": []
}
```

| 字段            | 约束                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | 必须是 `2`。带该键即按 v2 校验，不再当 v1。                                                                                       |
| `fixtureId`     | `[A-Za-z0-9][A-Za-z0-9._-]*`，非空。                                                                                              |
| `clock.now`     | 带明确时区的 ISO-8601（`Z` 或 `±HH:MM`）。stub 所有 `$clock`/`from:clock` 都用它。                                                |
| `resources`     | resource 名 → 初始记录数组。名字匹配 `[A-Za-z_][A-Za-z0-9_]*`，每条记录须为对象。允许为空对象，但被路由引用的 resource 必须存在。 |
| `routes`        | 非空数组，见下。                                                                                                                  |

顶层不允许其它键；`times`/`support`/`wildcard` 会以 `legacy_field` 报错。

校验结果：`validateFixtureV2(document)` 返回 `{ ok, issues: [{ path, code, message }] }`，一次报全所有问题；`assertFixtureV2(document)` 失败时抛 `FixtureValidationError`（`.issues` 同结构）。

## routes

公共字段：

| 字段        | 约束                                                                                                                                                                                                                             |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | 非空、全局唯一，匹配 `[A-Za-z0-9][A-Za-z0-9._-]*`。                                                                                                                                                                              |
| `operation` | `query` / `insert` / `delete`。                                                                                                                                                                                                  |
| `method`    | `query`→`GET`，`insert`→`POST`，`delete`→`DELETE`，其它方法报错。                                                                                                                                                                |
| `path`      | 以 `/` 开头，不含 `? # *`、空白或 `:`（参数段除外），不以 `/` 结尾，无空段。静态段可含非 ASCII 或 percent 编码，逐段安全解码后校验；解码失败、空段、`.`/`..`、解码后含 `/` 或 `\` 均报错。只有 `delete` 可含 `:param` 整段参数。 |
| `resource`  | 必须已存在于 `resources`。                                                                                                                                                                                                       |
| `response`  | `{ status, body }`；`status` 只允许 `200–299`。错误状态由状态机产生，不允许夹具声明「成功的错误响应」。                                                                                                                          |

同一 `method` 下路径模式若有重叠（静态段相同或任一方为参数段且段数相同）直接报错，保证运行时不会出现 ambiguous 匹配。

路径规范化按段进行：路由静态段在加载时先 `decodeURIComponent`，入站请求也从原始 `rawPath`（不经 WHATWG URL 的 `.`/`..` 归一化）逐段解码后匹配，因此 `/设备/list`、`/%E8%AE%BE%E5%A4%87/list` 与声明为 `/设备/list` 的路由等价，`/devices/%6cist` 与 `/devices/list` 等价。声明含坏 percent、`.`/`..` 或解码后分隔符时是夹具校验错误；入站路径含坏 percent、`.`/`..`、空段或编码后的分隔符时返回 400 `fixture_invalid_request` 并计入 `invalidRequests`，不会当作 404 miss。

响应模板可用占位符，占位对象必须**只含一个** `$...` 键且值为 `true`：

| 操作     | 允许占位符                                                                                            |
| -------- | ----------------------------------------------------------------------------------------------------- |
| `query`  | `$items`（必须有至少一个）、`$total`、`$page`、`$pageSize`（后两者要求声明了 `pagination`）、`$clock` |
| `insert` | `$record`、`$clock`                                                                                   |
| `delete` | `$deleted`、`$clock`                                                                                  |

### query

额外字段：

```json
{
  "filter": {
    "sn": { "field": "sn", "type": "string", "required": false },
    "type": { "field": "type", "type": "integer", "required": true }
  },
  "pagination": { "pageParam": "current", "sizeParam": "pageSize", "defaultPage": 1, "defaultSize": 10, "maxSize": 50 },
  "response": {
    "status": 200,
    "body": { "error": 0, "result": { "list": { "$items": true }, "total": { "$total": true } }, "serverTime": { "$clock": true } }
  }
}
```

- `filter`：query 参数名 → `{ field, type, required? }`。`type` ∈ `string/integer/number/boolean`；query/path 来源按字符串严格解析（`"12"`→12，非数字串/布尔非 `"true"/"false"` 拒绝）。
- 请求出现未声明参数、重复参数、缺少 `required: true` 参数、或类型不对，都返回 400。
- 所有比较按记录字段与解析后的值深度相等；缺少字段不算匹配。
- `pagination` 可选。参数名不得相同、不得与 filter 冲突；`defaultPage`/`defaultSize`/`maxSize` 正整数，`defaultSize ≤ maxSize`。显式 `page` 须正整数；显式 `size` 须 `1..maxSize`，超限 400。`$total` 是过滤后的总数，先过滤再分页。
- 无 `pagination` 时 `items` 为全部过滤结果。

### insert

额外字段：

```json
{
  "record": {
    "id": { "generate": "increment", "start": 1004 },
    "sn": { "from": "body", "name": "sn", "type": "string" },
    "state": { "from": "body", "name": "state", "type": "integer", "required": false },
    "source": { "const": "eval" },
    "createdAt": { "from": "clock" }
  },
  "unique": ["id", "sn"],
  "response": { "status": 201, "body": { "error": 0, "result": { "device": { "$record": true } } } }
}
```

- `record` 非空；字段名匹配 `[A-Za-z_][A-Za-z0-9_]*`。
- 每个字段来源四选一：
  - `{ "from": "body", "name", "type", "required"? }`：`name` 是请求 JSON 的键，不得重复映射；`required` 默认 `true`；body 类型必须严格匹配（integer 必须是安全整数，number 必须有限，boolean 必须是布尔，string 必须是字符串），不做字符串转数字。
  - `{ "const": <任意 JSON 值> }`
  - `{ "from": "clock" }`
  - `{ "generate": "increment", "start": <safe integer> }`：同一 route id + 字段维护独立游标，成功提交后 +1。
- `unique` 必须是非空字段名数组，且每个字段都在 `record` 中声明。
- 请求 JSON 必须是对象；出现未声明的 body 字段、缺少必填字段、类型不对均 400。
- 先校验、生成候选记录、检查 `unique` 冲突；冲突返回 409 `fixture_conflict`，**不推进自增游标、不写记录**。全部通过后才同时推进生成器、追加记录并返回成功响应。
- 写成功后同一夹具下的后续 query 立即看到新记录（含 `clock` 时间戳与常量字段）。

### delete

额外字段：

```json
{
  "path": "/device/:id",
  "match": { "id": { "from": "path", "name": "id", "type": "integer" } },
  "response": { "status": 200, "body": { "error": 0, "result": { "deleted": { "$deleted": true } } } }
}
```

- `match` 非空；每个 selector 是 `{ from: "path" | "query", name, type }`。
- 每个路径参数必须被某个 `from: "path"` selector 使用；`from: "query"` 的参数必须出现在请求中且不得多余；query 名不得与允许集合外参数共存（未声明参数/重复参数 400）。
- 按所有 selector 等值匹配当前资源：0 条 → 404 `fixture_not_found`；多于 1 条 → 409 `fixture_conflict`（`reason: "ambiguous_match"`），均不改状态。
- 恰好 1 条时删除并返回 `$deleted` 快照；再次删除同一条件为 404。

## 状态机 HTTP 契约

| 场景                                        | HTTP         | `{ error }`                                                        | hit `outcome`                        | 计数                                |
| ------------------------------------------- | ------------ | ------------------------------------------------------------------ | ------------------------------------ | ----------------------------------- |
| 成功 query/insert/delete                    | 路由声明 2xx | —                                                                  | `ok`                                 | `hits["METHOD /path?query"]++`      |
| 匹配路由但请求畸形（含坏路径编码/`.`/`..`） | 400          | `fixture_invalid_request`（带 `reason`，匹配到路由时带 `routeId`） | `invalid_request`                    | hits + `invalidRequests.push`       |
| 未知路由                                    | 404          | `fixture_unknown_route`（带 `method`,`path` 原始 URL）             | `missing`                            | hits + `misses.push({method,path})` |
| insert 唯一冲突 / delete 歧义               | 409          | `fixture_conflict`（`reason`）                                     | `business_error`                     | hits                                |
| delete 0 匹配                               | 404          | `fixture_not_found`（带 `routeId`）                                | `business_error`                     | hits                                |
| 理论上的多路由匹配 / 内部异常               | 500          | `fixture_ambiguous_route` / `fixture_internal_error`               | `ambiguous_route` / `internal_error` | hits + `invalidRequests.push`       |

v2 计数器中 `exhausts` 与 `supportHits` 恒为 0，没有旧版队列/支撑路由语义。

stub 实例（`createStatefulStub(document, options)`）：

| 成员                                         | 说明                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `url` / `ready`                              | 监听 `127.0.0.1:0`；`await stub.ready` 后 `url` 可用。                                                       |
| `fixtureId` / `clock`                        | 夹具标识与固定时钟（`clock` 为副本）。                                                                       |
| `counters` / `hits`                          | 实时计数与逐请求事件 `{ seq, method, path, status, outcome, routeId?, operation? }`；`path` 保留原始 query。 |
| `snapshot()`                                 | `counters` 深拷贝（含 `hits`,`exhausts`,`supportHits`,`misses`,`invalidRequests`）。                         |
| `state()`                                    | 当前资源与时钟的深拷贝，供写前后断言。                                                                       |
| `exportRecording()` / `serializeRecording()` | 无条件抛错：v2 不支持录制。                                                                                  |
| `close()`                                    | 关闭服务并终止连接。                                                                                         |

`options.record` 为真值时同步抛错；畸形夹具在 `createStatefulStub` 调用时同步抛 `FixtureValidationError`，不会启动监听。`createStub(document, options)` 对 v2 文档走同一入口。

## 与 v1 的边界

- `looksLikeFixtureDocument(value)`：普通对象且自身含 `schemaVersion` 键即视为 v2 文档。
- 共享加载器 `prepareFixtureDocument(parsed)`（`scripts/lib/eval-fixture.mjs`）对 v2 文档执行 `assertFixtureV2` 并返回 `{ format: 'v2', value, routeCount }`，对 v1 数组返回 `{ format: 'v1', value, routeCount }`。`eval-runner` 的 `loadCaseFixture`（`runCase` 使用）与 `eval-gate` 的 `loadNaturalGateRoutes`/`createNaturalGateStub` 都消费该结果，因此同一 v2 文档可同时被 lint、runner 与自然门禁加载运行。
- `scripts/eval.mjs` lint：v2 分支把校验 issue 映射为 `{ key: "routes[i]...", reason: message }`，根路径 issue 记为 `fixture`，顶层未知键去掉 `$.`；`fixtureCount` 为 `routes` 数组长度。v1 规则（`times` 正整数、`wildcard` 显式声明、`support` 配套等）原样保留，只作用于无 `schemaVersion` 的旧文档。
- v1 的 `createStub` 行为、录制/回放队列、`eval-stub.mjs` 其余导出均未改变；录制模式仍是 v1 工作流。

## 最小示例

```json
{
  "schemaVersion": 2,
  "fixtureId": "eval-fixture-v2-min",
  "clock": { "now": "2026-12-20T02:00:00.000Z" },
  "resources": {
    "devices": [
      { "id": 1001, "sn": "SN-1", "type": 2, "state": 0 },
      { "id": 1002, "sn": "SN-2", "type": 2, "state": 1 }
    ]
  },
  "routes": [
    {
      "id": "device.list",
      "operation": "query",
      "method": "GET",
      "path": "/device/list",
      "resource": "devices",
      "filter": { "sn": { "field": "sn", "type": "string" }, "type": { "field": "type", "type": "integer" } },
      "response": { "status": 200, "body": { "error": 0, "result": { "list": { "$items": true }, "total": { "$total": true } } } }
    },
    {
      "id": "device.add",
      "operation": "insert",
      "method": "POST",
      "path": "/device/add",
      "resource": "devices",
      "record": {
        "id": { "generate": "increment", "start": 1003 },
        "sn": { "from": "body", "name": "sn", "type": "string" },
        "type": { "from": "body", "name": "type", "type": "integer" },
        "createdAt": { "from": "clock" }
      },
      "unique": ["id", "sn"],
      "response": { "status": 201, "body": { "error": 0, "result": { "device": { "$record": true } } } }
    }
  ]
}
```

对应测试：`scripts/test/eval-fixture-v2.test.mjs`（校验、状态机读写、错误计数、并发写、lint/CLI 分支）。
