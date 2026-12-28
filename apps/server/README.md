# @eosway/lodestar-server

可部署的服务外壳：模型装配、HTTP 路由与 SSE 推送。

> **文档状态**：W5c 起默认装配为协调器 + `runtime_*` 聚合存储 + N1–N9 HTTP/SSE；旧 `RunHub`/旧 store/旧事件路由已删除。本文多数 API 细节段落仍在旧口径，完整重写由 doc-keeper 收口；本轮只清理已删除脚本/命令与明确的旧架构过时描述。

## 模型连通性测试

必需三个参数：接口地址、密钥、模型名称。

```powershell
$env:MODEL_BASE_URL="https://your-gateway/v1"
$env:MODEL_API_KEY="sk-..."
$env:MODEL_ID="your-model"
pnpm --filter @eosway/lodestar-server run smoke
```

可选参数：

| 变量                                               | 用途                                                 | 默认                |
| -------------------------------------------------- | ---------------------------------------------------- | ------------------- |
| `MODEL_PROMPT`                                     | 提问内容                                             | 用一句话介绍你自己  |
| `MODEL_REASONING`                                  | 模型是否支持推理，`true` 时 pi 的 thinkingLevel 生效 | 关                  |
| `MODEL_CONTEXT_WINDOW`                             | 上下文窗口                                           | 128000              |
| `MODEL_MAX_TOKENS`                                 | 最大输出 token                                       | 8192                |
| `MODEL_COST_INPUT` / `MODEL_COST_OUTPUT`           | 每百万 token 单价                                    | 0（成本统计不可用） |
| `MODEL_COST_CACHE_READ` / `MODEL_COST_CACHE_WRITE` | 缓存读写单价                                         | 0                   |

> 成本四项目前**只有 `src/dev/smoke.ts`（经 `src/dev/smoke-cost.ts`）读**：服务端装配不带 `cost`，运行期恒按 0 计，runs 与事件里也不落成本。空白视为「未配置」（`undefined`），不视为 0。该 `smoke` 仅做模型连通性测试；旧 agent 冒烟脚本已退场。

单价不给时 `usage.cost.total` 恒为 0，成本治理无法生效。

## 契约

`/v1/chat/completions`（OpenAI 兼容，`stream: true`）即可，无需自定义协议。

## 分工

| 层                                 | 职责                                                                  |
| ---------------------------------- | --------------------------------------------------------------------- |
| `src/model.ts`                     | provider 注册、`Model` 构造、`StreamFn` 绑定                          |
| `src/assembly/compose.ts`          | 唯一装配工厂：运行时存储、协调器、等待服务、N1–N9 HTTP/SSE 与周期驱动 |
| `src/run/coordinator/**`           | 逻辑 run 状态机、pi AgentSliceDriver 调度、工具分发、等待恢复         |
| `src/run/waits/**`                 | 等待/决定/补参/取消/到期服务                                          |
| 引擎（`@eosway/lodestar-runtime`） | 只接收 `StreamFn`，不关心模型来源                                     |

pi 的使用登记见 `fixtures/pi-surface/`。

## 启动服务

除模型参数外，还需要能力集目录和业务后端地址：

```powershell
$env:CAPSET_DIR="D:\path\to\water-alarm-capset"
$env:BACKEND_BASE_URL="https://your-backend/api"
$env:PORT="8080"
$env:HOST="127.0.0.1"
$env:LOG_LEVEL="info"
pnpm --filter @eosway/lodestar-server run start
```

`BACKEND_BASE_URL` 是「前缀」，资产里的 `path` 是「应用内路径」，两者直接拼接。网关前缀（如 `/api`）写在这里，**不要写进资产**——资产要能换一个部署继续用。

能力集目录结构：

```text
capset.json
tools/*.json
bindings/*.json
```

`capset.json` 的 `capabilities` 是唯一暴露清单：未声明的工具、声明支持但没有工具、缺少同名绑定都会让启动直接失败，并打印文件名与 JSON 路径。

### 空白值的三种语义

空串（`PORT=` 这种引用未定义变量的常见形态）与纯空白是「运维以为配了值、实际没配」的典型现场。三种变量三种处理，全部在开库之前定案：

| 语义                           | 变量                                                                                                                                    | 行为                                                                                                                                                              |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 回退默认值 + 一条 warn         | `PORT`、`LODESTAR_RUN_TIMEOUT_MS`、`LODESTAR_MAX_TOOL_CALLS`                                                                            | 默认值本身是合理的（8080 / 60 秒 / 8 步），但「以为配了 9000」必须留痕                                                                                            |
| 静默回退到「未配置」           | `LODESTAR_SCOPE_POLICY`→`require`、`LODESTAR_WRITE_TOOLS`→`off`、`LOG_LEVEL`→`info`、`MODEL_CONTEXT_WINDOW` / `MODEL_MAX_TOKENS`→不设置 | 这些变量的缺省形态本就是「不表态」，空白等同未设置                                                                                                                |
| 硬失败（`EnvError`，退出码 1） | 必填项（`BACKEND_BASE_URL` / `CAPSET_DIR` / `MODEL_*`）、`IDENTITY_MODE`、`HOST`、`LODESTAR_DB_PATH`                                    | 没有合理的回退值：空白会静默改变对外形态或**丢失数据**——`LODESTAR_DB_PATH=''` 会让 SQLite 开一个「连接关闭即删除」的私有临时库，服务照跑照写，重启后 `/runs` 全空 |

`MODEL_CONTEXT_WINDOW` / `MODEL_MAX_TOKENS` 走与端口同一套整数解析：`0`、负数、`1e3`、`0x10`、`0b101` 一律拒绝。原因不是洁癖——pi 把 `contextWindow <= 0` 解释成「不限制」（上下文压缩永不触发），`maxTokens: 0` 会原样变成 `max_tokens: 0`。

### 后台恢复与到期驱动

默认装配在 `listen` 前执行一次 `coordinator.recover()`：恢复持久化中的 queued/running/waiting run；`dispatching` 无证据收口为 `unknown(recovery_unconfirmed)`，绝不自动重投；审批权限不可还原时 fail-closed。此后由 `unref()` 周期计时器（间隔取 `LODESTAR_APPROVAL_SWEEP_MS`，默认 60000ms）驱动恢复与开放等待到期；一轮未结束会跳过下一 tick，`close()` 先停计时器再关 HTTP/SSE 与存储。旧 `LODESTAR_RECONCILE_INTERVAL_MS` 对默认协调器装配不再驱动旧对账循环。

「一个库只有一个实例」由启动时的 `<db>.lock` 强制（见「数据库路径在哪」）。周期恢复只读 `runtime_*` 新表；旧库与旧表保持原样不写（旧库只增不毁）。

### dev 身份只能绑回环地址

`IDENTITY_MODE=dev` 的解析器**不看请求头**：谁能连上来，谁就是 `ACTOR_ID` 及其全部权限。所以 `HOST` 非回环时必须显式 opt-in，否则启动直接失败：

| 情况                                                                                       | 结果                                                        |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `HOST` 是回环（`127.0.0.0/8`、`::1`、`localhost`、`[::1]`）                                | 正常启动，不需要 opt-in                                     |
| `HOST` 非回环（`0.0.0.0`、`::`、具体网卡地址、任何主机名），无 `LODESTAR_DEV_ALLOW_PUBLIC` | `EnvError` 退出，文案点名变量与后果                         |
| 同上，`LODESTAR_DEV_ALLOW_PUBLIC=1`（或 `true`，大小写与空白不敏感）                       | 放行，启动日志打一条 warn「dev 身份对网络公开」             |
| `LODESTAR_DEV_ALLOW_PUBLIC=nonsense`                                                       | `EnvError` 退出——猜错了就是「以为开了其实没开」，比报错更糟 |

回环判定不用字符串前缀：`127.0.0.1.evil.com` 不是回环，`::` 也不是「本机」而是所有网卡。header 模式的 `TRUSTED_GATEWAY` 是另一条规则（绑非回环要求真实身份头），两条不合并。

### 数据库路径在哪

`LODESTAR_DB_PATH` **相对 cwd 解析**（默认 `.data/lodestar.db`）。这意味着同一个仓库里两条启动命令可以是两个库：

- `pnpm --filter @eosway/lodestar-server start` → cwd 是 `apps/server/`，库在 `apps/server/.data/lodestar.db`；
- 在仓库根跑 `node apps/server/dist/main.js` → cwd 是仓库根，库在 `.data/lodestar.db`。

所以启动行同时打印**绝对路径、原样配置值、cwd** 三样（`databasePath` / `configuredDatabasePath` / `cwd`）——配错库比跑错库严重。生产环境建议直接给绝对路径。

### 一个库只允许一个实例写（`<db>.lock`）

SQLite 只有一个写者，而本服务的周期对账、幂等键重放、run 收口都建立在「这个库归我一个进程」之上。启动时在库旁边抢一个锁文件 `<databasePath>.lock`（`openSync(path, 'wx')`，内容 `{pid, hostname, startedAt}`）：

| 抢占时发现                                     | 行为                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 没有锁文件                                     | 创建并继续启动                                                                                                 |
| 锁属于**本机一个还活着的 pid**                 | 拒绝启动、退出码 1，stderr 首行点名占用进程 pid 与锁文件路径                                                   |
| 锁属于本机一个**已不存在的 pid**（上次被强杀） | 原子接管：`rename` 到 `<db>.lock.stale.<pid>`、核对内容后删掉再建，打一条 `接管陈旧锁（pid N 已不在）` 的 warn |
| 锁属于**另一台主机**，或内容读不懂             | 拒绝启动，**绝不自动接管**：那台机器上的进程可能正在写，共享盘上更不能猜                                       |

`close()` 只删除**自己创建**的锁：释放前会重读锁文件，`pid + hostname + startedAt` 三项都与自己写入的一致才删；文件已被别人重建、或内容已读不懂，都留着不删并打一条 warn（与「抢锁时读不懂就拒绝」同一口径——不替别人判在场）。`lock: false`（测试与内存装配）不参与。没有心跳、没有租约：进程被 `kill -9` 后留下的是陈旧锁，下一次启动会按上表接管。想确认当前占用者，直接看锁文件内容。

接管用 `rename` 而不是「读 → 删 → 建」：崩溃后两个 supervisor 同时拉起时，两边都可能先读到同一把陈旧锁，然后互相删掉对方刚建的新锁，最后**双双启动**——那正是锁要防的事。只动陈旧锁这一支；正常抢锁仍是 `wx` 独占创建。接管失败时锁文件会被放回原位（发现是被别人刚换上的新锁），极端情况下放不回去会留在 `<db>.lock.stale.<pid>` 并 warn，需要人工确认。

判断「pid 活着」靠 `process.kill(pid, 0)`，所以有一个已知边界：**操作系统复用 pid** 后，一把真正的陈旧锁可能被误判成「有人正在写」而拒绝启动。这种误判只会让启动失败（安全方向），处理办法是确认无人使用后手动删掉锁文件——不要为了自动恢复去放宽这条判据。

## 身份头

默认 `IDENTITY_MODE=header`。调用 `POST /runs` 和 `GET /runs/:id/events` 都必须携带同一组身份头：

```http
Authorization: Bearer <管理端 JWT>
X-Lodestar-User: v1;id=10086;u=zhangsan
X-Lodestar-Permissions: alarm:read,alarm:rule:write
```

规则：

- `v1` 必须在第一位；
- `id` 是稳定用户标识，用于 run 归属与审计；
- `u` 是可读用户名，只用于展示，不参与授权；
- `id`、`u` 的值使用 URL 编码的 UTF-8；
- `X-Lodestar-Permissions` 是逗号分隔的权限字符串，**必需**：缺头或空值返回 `401 missing_permissions`，不会降级成「无权限」（网关漏发头与用户确实没权限必须能区分）；
- `Authorization` 必须是完整 Header 值（例如 `Bearer <JWT>`）；Lodestar 不验签、不拆分、不补前缀，原样转发给 Java；
- 可信网关必须保证身份头与 Bearer token 属于同一用户；
- 其他用户订阅同一个 run 返回 `404`。

本地没有可信网关注入身份时，可显式启用开发身份：

```powershell
$env:IDENTITY_MODE="dev"
$env:ACTOR_ID="dev-user"
$env:ACTOR_NAME="开发用户"
$env:ACTOR_PERMISSIONS="alarm:read"
$env:BACKEND_AUTHORIZATION="Bearer dev-backend-token"
```

生产环境禁止 `IDENTITY_MODE=dev`。这组 Header 不是认证机制，只适用于 Lodestar 位于可信网关之后、且不直接暴露公网的部署形态。若 `HOST` 不是回环地址，必须显式设置 `TRUSTED_GATEWAY=true`。

浏览器原生 `EventSource` 不能设置自定义 Header，前端订阅事件时应使用 `fetch` 流式读取。

## 数据范围

结果集是否按调用者收窄，由业务后端按自己的登录态判定，Lodestar 只在装载期要求每个出站端点表态：

| 变量                    | 取值               | 默认      | 含义                                                                                                                                        |
| ----------------------- | ------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `LODESTAR_SCOPE_POLICY` | `require` \| `off` | `require` | `require` 下任一已声明的 `sources` 缺 `dataScope`、或 binding 的出站端点没有对应 `sources` 声明，装载即失败；`off` 只统计并在启动日志里告警 |

`dataScope` 只有两个合法值：`actor`（结果按调用者收窄）、`global`（与调用者无关）。闸门校验的是「有没有表态」，不是「表态成什么」。

覆盖判定按「方法 + 路径」逐字比对：同一路径上 `GET` 的表态**不能**覆盖 `POST`，写端点必须自己声明；`/api/device/{id}` 与 `/api/device/{deviceId}` 是两份不同的模板串，占位名不一致会直接装载失败（错误文案会指出只差占位名）。启动日志把「端点没表态」与「出站端点没被任何 source 覆盖」分开计数。

旧取值 `enforce` / `ignore` 已移除：现在传入任何非 `require|off` 的值都会在启动时报错退出。启动日志在两种模式下都会统计未声明数量并列出全部 `global` 端点。

旧资产里的 `resourceScope` 已从契约中删除：留着它的能力集会装载失败（`additionalProperties: false`），把这个键删掉即可——工具用哪个入参过滤是后端自己的事，不是这里要声明的。

## 确认令牌

写形态工具的调用必须携带确认令牌，令牌用 HMAC-SHA256 签在「这一次调用」上（`runId`、`stepIndex`、工具名、入参摘要、调用者、过期时刻），任一不符即失效。入参摘要用 SHA-256 对规范化后的参数（递归按 key 排序、数组保持顺序）取值——它是抗碰撞的绑定，而审计表里的 `inputHash` 只是 32 位指纹（用于归类，不用于授权）。

## 写侧开关

| 变量                   | 取值          | 默认  | 含义                                                                                                                                                                          |
| ---------------------- | ------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LODESTAR_WRITE_TOOLS` | `off` \| `on` | `off` | `off` 时写形态工具在**装载期**就从注册表扣下：模型看不到它的名字与描述、system prompt 里也不会出现，因此不会出现「照着描述调、然后连着失败」。`on` 时行为与没有这个开关时一致 |

默认 `off` 是基线的一部分：写类工具背后往往是「后端没有端点级授权」这种事实，开关的默认值决定了默认暴露面。非法取值启动即失败并在报错里列出允许值（把非法值当 `on` 是最坏的一种宽容）。

被扣下的工具进入装配结果的 `withheld`（`reason: WRITE_TOOLS_DISABLED`），与资产层面的 `diagnostics` 分列——「工具少了」有两种原因，运维要能分辨是哪一种（旧 `GET /capabilities` 路由已退场，统一 404）。

`diagnostics` 同时包含两类资产诊断，都原样回出：

- `missing`：资产里声明了该工具，但能力面缺失（后端没部署、同名绑定缺失等）——「这个工具为什么点不到」。
- `degraded`：工具可用但受接口限制（超时、条数上限等）——「这个查询为什么超时 / 为什么只回 50 条」。

这两类不能合并，也不能塞进 `withheld`（那是环境开关，不是资产事实）。

| 变量                           | 取值     | 默认   | 含义                                                                                                       |
| ------------------------------ | -------- | ------ | ---------------------------------------------------------------------------------------------------------- |
| `LODESTAR_CONFIRMATION_SECRET` | ≤64 字节 | 未配置 | 验签密钥。未配置（含空串、纯空白）时写工具的令牌一律按验签失败处理（`CONFIRMATION_INVALID`），不会静默放行 |

空密钥等于公开密钥：两侧都先 `trim`，`LODESTAR_CONFIRMATION_SECRET=` 这种「compose 引用了未定义变量」的空串按未配置处理，绝不会拿空密钥去签或去验。`0.1.0-rc.3` 之前用 32 位指纹做入参绑定、空串密钥也算已配置，升级后旧令牌必然失效（令牌本就 120 秒过期，无需迁移）。

`confirmation.strategy` 与 `confirmation.secondApprovalAbove` 已从契约中移除（决策 29）：审计不可关闭，也不存在「严格程度」这种轴。旧能力集若仍写着这两个字段，装载会直接失败（schema 的 `additionalProperties: false`），需删掉这两个键；发布包里也不再导出 `CONFIRMATION_STRATEGIES`。

审批令牌由协调器在 `POST /runs/:runId/waits/:waitId/decision` 批准落地后，按持久决定/等待/操作记录签发短期审批证明并在分发时校验；未批准操作不会进入 `runTool`，重启丢失审批者身份时 fail-closed。

## 墙钟预算

每次 run 的执行时长上限（`LODESTAR_RUN_TIMEOUT_MS`，缺省 60000，不接受请求级覆盖）由墙钟计时，但**等待人工确认的时间不计入**：从确认卡片发出到人给出结论，墙钟暂停；结论落地后按剩余预算继续计时。超时仍会取消 run 并落 `Failed`/`TIMEOUT`，只是不会在人还没看完卡片时抢先掐断。

不设总等待上限：单张卡片的有效期（`confirmation.ttlSeconds`，缺省 120 秒）与 agent 的步数上限共同兜底。

## HTTP 与日志

服务使用 Fastify，日志使用 Fastify 内置的 pino。

- 默认输出 JSON 结构化日志；
- `LOG_LEVEL` 控制级别，默认 `info`；
- `HOST` 控制监听地址，默认 `127.0.0.1`；header 模式绑定非回环地址必须显式设置 `TRUSTED_GATEWAY=true`；
- 日志打码按「敏感键名 × 形态族 × 深度」生成（`src/logging.ts` 的 `REDACT_PATHS`）：先按驼峰与连字符把键名拆词，再拼出无分隔符 / 下划线 / 连字符 × 小写 / 逐词大写 / 全大写的所有等值写法，最后按 1–4 层铺开。fast-redact 的等值匹配既**大小写敏感**也**分隔符敏感**——只写 `accessToken` 会让 `access_token`、`Access_Token`、`Set-Cookie` 原文落盘，而审计侧 `redact()` 会盖掉它们，同一份数据两个通道给相反答案最误导人；刻意**不**覆盖混合大小写（`aUTHORIZATION`）与子串匹配（`designId` 不该被误伤）；
- `err` 必须用 `err` 键（`{ err }`）而不是 `{ error }`：pino 只对 `err` 套错误序列化器，用普通键会把 `message`/`stack` 丢掉、而错误对象上的自定义属性反而明文输出；
- 字符串型敏感字段（`diagnosticDetails.url`、`diagnosticDetails.body`）**整串**打码：paths 打不进字符串内部，而 `url` 的 query 可能带 `?api-key=`。排障用的 `status`/`statusText`/`error`/`timestampMs` 是同级字段，不受影响；
- 本仓锁定的 pi 只抛 `ModelsError{code,cause?}` 与 `PiMessagesResponseError{code?,diagnosticDetails}`，**`diagnosticDetails` 没有 `headers`**；第 4 层深度是留给宿主自行传入的形状（如 `{ err: { request: { headers } } }`），不是「pi 一定会带 headers」；
- 启动失败（非法配置等）走 **stderr**（fd 2）并只打一行，便于只收 stderr 的部署看见；
- SSE 仍使用现有帧协议，通过 `reply.raw` 输出；
- `POST /runs` 与 `GET /runs/:id/events` 的行为保持不变。
- `POST /runs/:id/cancel` 需要 JSON 请求体（内容为空对象 `{}` 即可）。带 `Content-Type: application/json` 却发送空 body 会被 Fastify 判成非法 JSON 而返回 `400`，与取消本身无关。

## P02-50 B1 governed entry

`@eosway/lodestar-server/governed` 提供唯一的 `startGovernedServer(env, { governanceHost })` 入口：拒绝 legacy runtime/identity/dev/plaintext 环境变量；入站身份解析严格读取 `x-lodestar-user` 与 `Authorization` 双头并忽略权限头；业务凭据由请求绑定到当前 run 的内存 `RunCredentialBindings`，不回落 env/host，不写入日志/模型/持久化。旧普通入口、`./testing` 导出与 `dist/testing.js` 在 B1 保持兼容；B2 才退场旧链。

### governed 启动与旧链兼容

- 新启动：`startGovernedServer(env, { governanceHost })`，失败时零持久副作用、无回落凭据。
- 请求头：`x-lodestar-user: v1;id=...;u=...` + `Authorization`；权限头被忽略。
- 旧 `compose` / `bootstrap` / `/testing` 与 `Lodestar` ordinary 文档保持原样，B1 不删除。
