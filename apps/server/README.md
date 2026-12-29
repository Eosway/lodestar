# @eosway/lodestar-server

可部署的服务外壳：模型装配、HTTP 路由与 SSE 推送。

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

## 启动服务

构建后运行 `node apps/server/scripts/start-governed.mjs`，或运行 `pnpm --filter @eosway/lodestar-server start`。将 `LODESTAR_GOVERNANCE_HOST_MODULE` 设为部署方宿主模块的绝对文件路径。模块通过具名导出 `governanceHost` 提供 `authority.authorize` 与 `clock.now`，可按需提供续权和失效通知。包装通过唯一公开工厂 `@eosway/lodestar-server/governed` 启动服务。

部署前显式准备 SQLite v3，并配置 `LODESTAR_DB_PATH`、能力集、业务后端和模型。工厂在监听前校验现有库并完成初扫，收到 SIGINT 或 SIGTERM 时关停服务并释放锁。

Docker 默认运行同一包装。使用 Compose 时，将含 `host.mjs` 和模块依赖的目录设为 `LODESTAR_GOVERNANCE_HOST_DIR`，Compose 会将其只读挂载。非回环监听必须显式设置 `LODESTAR_GOVERNED_TRUSTED_GATEWAY=true`，并由部署方确保可信网关重写身份头且客户端无法绕过网关直连服务。

`node apps/server/dist/main.js` 直接运行时会以 `governance_host_required` 退出，退出码为 1。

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
| 回退默认值 + 一条 warn         | `PORT`                                                                                                                                  | 默认值本身是合理的（8080），但「以为配了 9000」必须留痕                                                                                                           |
| 静默回退到「未配置」           | `LODESTAR_SCOPE_POLICY`→`require`、`LODESTAR_WRITE_TOOLS`→`off`、`LOG_LEVEL`→`info`、`MODEL_CONTEXT_WINDOW` / `MODEL_MAX_TOKENS`→不设置 | 这些变量的缺省形态本就是「不表态」，空白等同未设置                                                                                                                |
| 硬失败（`EnvError`，退出码 1） | 必填项（`BACKEND_BASE_URL` / `CAPSET_DIR` / `MODEL_*`）、`HOST`、`LODESTAR_DB_PATH`                                                     | 没有合理的回退值：空白会静默改变对外形态或**丢失数据**——`LODESTAR_DB_PATH=''` 会让 SQLite 开一个「连接关闭即删除」的私有临时库，服务照跑照写，重启后 `/runs` 全空 |

`MODEL_CONTEXT_WINDOW` / `MODEL_MAX_TOKENS` 走与端口同一套整数解析：`0`、负数、`1e3`、`0x10`、`0b101` 一律拒绝。原因不是洁癖——pi 把 `contextWindow <= 0` 解释成「不限制」（上下文压缩永不触发），`maxTokens: 0` 会原样变成 `max_tokens: 0`。

### 后台恢复与到期驱动

启动完成初扫后按 `LODESTAR_APPROVAL_SWEEP_MS` 驱动恢复与到期处理，默认间隔 60000ms。恢复从空凭据开始。涉及业务出站的恢复步骤需要合法命令或显式补交凭据。已消费的写操作只结算或只读补验。

### 数据库路径

`LODESTAR_DB_PATH` 相对部署包装的工作目录解析，默认值为 `.data/lodestar.db`。生产部署可指定绝对路径。工厂只接受准备好的当前 SQLite v3 库。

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

请求经可信网关提供 `X-Lodestar-User: v1;id=...;u=...` 和完整的 `Authorization` 值。`id` 是 run 归属依据，`u` 用于显示。用户字段采用 UTF-8 URL 编码。服务忽略调用方的权限头，由治理宿主授权业务步骤。业务凭据按 run 保存在进程内存，随请求接纳或显式补交。

浏览器订阅 SSE 时使用能设置身份头的 `fetch` 流式读取。

## 数据范围

结果集是否按调用者收窄，由业务后端按自己的登录态判定，Lodestar 只在装载期要求每个出站端点表态：

| 变量                    | 取值               | 默认      | 含义                                                                                                                                        |
| ----------------------- | ------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `LODESTAR_SCOPE_POLICY` | `require` \| `off` | `require` | `require` 下任一已声明的 `sources` 缺 `dataScope`、或 binding 的出站端点没有对应 `sources` 声明，装载即失败；`off` 只统计并在启动日志里告警 |

`dataScope` 只有两个合法值：`actor`（结果按调用者收窄）、`global`（与调用者无关）。闸门校验的是「有没有表态」，不是「表态成什么」。

覆盖判定按「方法 + 路径」逐字比对：同一路径上 `GET` 的表态**不能**覆盖 `POST`，写端点必须自己声明；`/api/device/{id}` 与 `/api/device/{deviceId}` 是两份不同的模板串，占位名不一致会直接装载失败（错误文案会指出只差占位名）。启动日志把「端点没表态」与「出站端点没被任何 source 覆盖」分开计数。

旧取值 `enforce` / `ignore` 已移除：现在传入任何非 `require|off` 的值都会在启动时报错退出。启动日志在两种模式下都会统计未声明数量并列出全部 `global` 端点。

旧资产里的 `resourceScope` 已从契约中删除：留着它的能力集会装载失败（`additionalProperties: false`），把这个键删掉即可——工具用哪个入参过滤是后端自己的事，不是这里要声明的。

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

写工具进入执行前必须通过治理授权和审批。旧模式、开发身份、固定业务凭据与旧确认令牌环境变量会在启动前被拒绝。

## HTTP 与日志

服务使用 Fastify，日志使用 Fastify 内置的 pino。

- 默认输出 JSON 结构化日志；
- `LOG_LEVEL` 控制级别，默认 `info`；
- `HOST` 控制监听地址，默认 `127.0.0.1`；
- 日志打码按「敏感键名 × 形态族 × 深度」生成（`src/logging.ts` 的 `REDACT_PATHS`）：先按驼峰与连字符把键名拆词，再拼出无分隔符 / 下划线 / 连字符 × 小写 / 逐词大写 / 全大写的所有等值写法，最后按 1–4 层铺开。fast-redact 的等值匹配既**大小写敏感**也**分隔符敏感**——只写 `accessToken` 会让 `access_token`、`Access_Token`、`Set-Cookie` 原文落盘，而审计侧 `redact()` 会盖掉它们，同一份数据两个通道给相反答案最误导人；刻意**不**覆盖混合大小写（`aUTHORIZATION`）与子串匹配（`designId` 不该被误伤）；
- `err` 必须用 `err` 键（`{ err }`）而不是 `{ error }`：pino 只对 `err` 套错误序列化器，用普通键会把 `message`/`stack` 丢掉、而错误对象上的自定义属性反而明文输出；
- 字符串型敏感字段（`diagnosticDetails.url`、`diagnosticDetails.body`）**整串**打码：paths 打不进字符串内部，而 `url` 的 query 可能带 `?api-key=`。排障用的 `status`/`statusText`/`error`/`timestampMs` 是同级字段，不受影响；
- 本仓锁定的 pi 只抛 `ModelsError{code,cause?}` 与 `PiMessagesResponseError{code?,diagnosticDetails}`，**`diagnosticDetails` 没有 `headers`**；第 4 层深度是留给宿主自行传入的形状（如 `{ err: { request: { headers } } }`），不是「pi 一定会带 headers」；
- 工厂启动失败向部署包装抛出错误，包装负责记录并结束进程；
- SSE 仍使用现有帧协议，通过 `reply.raw` 输出；
- `POST /runs` 与 `GET /runs/:id/events` 的行为保持不变。
- `POST /runs/:id/cancel` 需要 JSON 请求体（内容为空对象 `{}` 即可）。带 `Content-Type: application/json` 却发送空 body 会被 Fastify 判成非法 JSON 而返回 `400`，与取消本身无关。
