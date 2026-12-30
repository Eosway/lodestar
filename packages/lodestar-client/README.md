# @eosway/lodestar-client

框架无关的 Lodestar 协议客户端：创建任务、订阅 SSE、查询任务；身份 Header 由业务系统提供。

## 使用

```ts
import { createLodestarClient, identityHeaders } from '@eosway/lodestar-client'

const client = createLodestarClient({
  baseUrl: '/api/lodestar',
  // 身份头由库里拼：每次请求重读身份，缺令牌本地就报 UNAUTHENTICATED，
  // 空权限不发 X-Lodestar-Permissions。业务只需要提供 token / id / name / permissions。
  headers: identityHeaders(() => ({
    // 业务系统的登录态原样作 Authorization：不假设 JWT，也不加 `Bearer`。
    token,
    id: userId,
    name: userName,
    permissions,
  })),
  // 协议身份错误只通知：跳页、清登录态由调用方决定。
  // 回调抛错（同步或 async）都不会影响这次请求的结果——协议错误仍按原样抛出。
  onUnauthorized: () => notifyUnauthorized(),
  // 不传 fetch 时用全局 fetch。库内部以 `globalThis.fetch(...)` 的形态调用它，
  // 浏览器里不会因为 `this` 丢失而抛 `Illegal invocation`。
})
```

不想用 `identityHeaders` 也可以自己给 `headers`（`() => HeadersInit | Promise<HeadersInit>`）。两条身份头的编码一律用 spec 的 formatter，不要手拼模板串：`identityHeaders` 内部就是 `formatIdentityHeader` / `formatPermissionsHeader`，编码、长度上限、去重归一都在里面，手拼迟早和服务端解析漂移。

治理服务以 HTTP `200` 返回协议错误，响应同时携带数字码 `error` 与字符串码 `code`。SDK 校验配对后抛出 `LodestarError`，调用方可按 `error.code` 分支，通过 `error.details` 读取原协议错误体。应配套升级旧 SDK，再切换到返回双码的 Server。

上层封装包（如 `@eosway/lodestar-vue`）与最终消费者一律从 `@eosway/lodestar-client` 根入口取 SDK 构造面、运行时错误与 client 专属类型；身份头编解码（`formatIdentityHeader`、`formatPermissionsHeader`、`IdentityEncodingError` 及 `Identity*` 类型）从 `@eosway/lodestar-spec` 直接导入。`@eosway/lodestar-client/contract` 子路径已移除，不再导出，也不再保留并列入口。

## API

```ts
const { runId } = await client.createRun('查一下一号泵站今天的报警')
const detail = await client.getRun(runId)
const list = await client.listRuns({ status: 'Completed', limit: 20 })

await client.subscribeEvents(runId, {
  lastEventId,
  reconnect: { maxAttempts: 3 },
  onStreamReset() {
    // 每次建立连接（含重连）开始读取前：此前的实时窗口已结束
  },
  onStreamReady() {
    // 首轮 catch-up 完成；此后到达的 ui.navigate.issued 才算实时
  },
  onDelta(frame) {
    // message.delta / tool.call.generated / ui.highlight.issued / ui.toast.issued
  },
  onDiagnostic(diagnostic) {
    console.warn(diagnostic.code, diagnostic.event, diagnostic.reason)
  },
  onEvent(event) {
    lastEventId = String(event.seq)
    console.log(event.type, event.payload)
  },
  onEnd() {},
})
```

SSE 使用 `fetch` + `ReadableStream`，不使用原生 `EventSource`，因此可以携带身份 Header 和 `Last-Event-ID`。

### 瞬态帧与流控制

- `onDelta` 只接收 `v: 2` 的 `message.delta`、`tool.call.generated`、`ui.highlight.issued`、`ui.toast.issued` 判别联合帧；没有单独的 `onNavigate` / `onHighlight` / `onToast`。
- 已知瞬态事件必须与订阅的 `runId`、事件名一致，字段类型、字符集、上限与精确键集全部合法才交付；带 `seq` / `at` / `id` / `retry` 或多余字段的帧只触发 `onDiagnostic` 并丢弃，不终止持久流。
- `event: stream-ready` 是服务端 catch-up 完成后的无 id 控制标记：它只触发 `onStreamReady`，不进入 `onEvent` / `onDelta`，不占 `seq`、不推进游标。`onStreamReset` 在每次连接开始读流前调用。
- 瞬态帧不推进 `lastAppliedSeq` / `lastEventSeq`，不参与快照去重，不可回放，也不会清空游标；未知事件名被安全忽略，既不解析也不动游标。
- 持久 `ui.navigate.issued` 仍作为 `run-event` 经 `onEvent` 交付，带 `seq` 且可回放；旧 `ui.navigate` 持久事件与 `UiNavigateView` / `UiNavigatePayload` 已移除。上层只有在本连接收到 `onStreamReady` 后才把新到达的 `ui.navigate.issued` 当作实时命令。
- 持久 `run-event` 的畸形帧仍 fail-closed；观察诊断或流控回调（`onDiagnostic`/`onStreamReady`/`onStreamReset`）抛错不会打断订阅；`onEvent`/`onDelta` 用户回调异常按 A04-4 节不重试并拒绝订阅。

### 输入校验与 N14

- `capabilities()` 每次调用实时读取并动态带上身份 Header；`inputSchema.enumLabels` 只保留 `enum` 内规范字符串标量的自有标签，剔除原型键（`__proto__` / `constructor` / `prototype`）、非法文本与超长标签，结果对象无原型且冻结。
- N3 `submitForm` 的 `idempotencyKey` 原样作为 `Idempotency-Key` 发送；带 `conversationId` 的 N7 `createRun` 缺键时由服务端返回纯 `invalid_idempotency_key`，client 不自动补键。
- N3 的 201 `InputSubmissionView` 不再含 `validationErrors`，缺项看 `missing`；字段非法由治理服务返回 HTTP 200 和 `11453/invalid_wait_input`，结构化 `details` 位于 `LodestarError.details` 的响应包内（Vue 绑定提取到 `LodestarUiError.details`）。

## 会话（多轮）

```ts
// 会话 id 由服务端铸；第二轮起把它带上，服务端会按会话历史拼上下文。
const { conversationId } = await client.createConversation({ title: '排查一号泵站' })
await client.createRun('看看一号泵站今天的报警', { conversationId })

// 历史：读的是条目（消息只是其中一类）。seq 从 0 起，翻页用响应里的 nextAfter（null 即到头）。
const { items, nextAfter } = await client.listConversationItems(conversationId, { limit: 20 })

const list = await client.listConversations({ limit: 10 })
const { conversation } = await client.getConversation(conversationId)

// 改标题：PATCH，body 恰为 { title }，回 { conversationId, title }。
const renamed = await client.renameConversation(conversationId, '一号泵站排查')
// 归档（软删）：body 恰为 { archived }；取消归档的响应里**没有** archivedAt 这个键。
const archived = await client.archiveConversation(conversationId, true)
```

- **会话是私有的**：四个读端点都按身份头归属过滤，别人的会话一律 HTTP 200 双码 `11436/conversation_not_found`——服务端刻意不区分「不存在」与「不是你的」，这是防探测。
- **同一会话同一时刻只允许一轮**：再提交会抛出 `conversation_busy`（数字码 11478），`LodestarError.retryable` 为 `false`——它不是「稍后重试就好」。
- **改标题只有这一条路**：`renameConversation(id, title)`，`title` 1–100 字符；空串或超长是 HTTP 200 双码 `11464/invalid_title`，别人的会话是 `11436/conversation_not_found`（与「不存在」同码）。
- **归档是软删**：`archiveConversation(id, archived)` 走同一条 `PATCH /conversations/:id`，body 逐字节 `{"archived":true}` / `{"archived":false}`。归档后列表默认不出现（`listConversations({ includeArchived: true })` 仍在）；同一条 `PATCH` 上 `title` 与 `archived` 必须且只能给一个（都不给或都给都是 HTTP 200 双码 `11452/invalid_body`），`archived` 不是布尔是 `11465/invalid_archived`。
- `ConversationSummary` **不含 `actorId`**：归属由身份头决定，公开面上不提供可伪造、可探测的归属字段。
- `ConversationSummary` 带 `pendingApprovalCount: number` 与 `updatedAt: string`（列表项与详情里的 `conversation` 同形）：前者是该会话里还在等人的审批数（0 也会出现这个键），后者是最近一次活动时间（该会话最后一条条目的 `created_at` 转 ISO，没有条目时回落 `createdAt`）。只用来点亮角标与「最近活动」，不是读条目的前提。

## 边界

- 不依赖 Vue；
- 不依赖 Node 文件系统；
- 不解析 JWT；
- 不解释业务权限；
- 不负责业务页面。

## A04-4 stream and reauthorize contract (unreleased)

`stream-ready` now carries exactly `{ v: 2, type: 'stream-ready', runId, throughSeq, terminal }`; both ordinary and governed SSE send no realtime persistent or transient frames before the five-key ready (ordinary route queues transients under the same frame/byte budget and flushes them only after ready). `onStreamReady` receives `{ throughSeq, terminal }` and `onEnd` receives `{ lastEventSeq, terminal: true }` at most once per subscription. A missing legal ready before EOF, or a `reader.read` failure after the stream was built, is a retryable interruption when reconnect is enabled: the same reconnect budget resumes from the last committed cursor with `Last-Event-ID`, replays already-committed events without duplicate `onEvent`/`onEnd` callbacks, and surfaces the final retryable `STREAM_ERROR` when the budget is exhausted. Protocol errors (persistent sequence gaps, wrong run IDs, malformed frames) surface as non-retryable `STREAM_ERROR` and exit immediately, as does cancellation. User callback failures from `onEvent` or `onDelta` are isolated from transport failures: they reject as non-retryable `STREAM_ERROR` after one connection attempt, do not retry, and an `onEvent` failure does not advance the committed cursor for the unapplied event; real `reader.read` failures still use the reconnect budget. The exported contract surface includes `RunAuthorizationView` (from the `@eosway/lodestar-client` root or directly from `@eosway/lodestar-spec`), `ReauthorizeRequest`, `ReauthorizeResponse`, `ReauthorizeRunOptions` and `StreamReadyControl`; the former `@eosway/lodestar-client/contract` subpath and Vue SDK re-exports are removed, so consumers import SDK values and client-specific types from the client root and wire DTO/identity codecs from `@eosway/lodestar-spec`. `client.reauthorizeRun(runId, { blockId, requestRevision }, { idempotencyKey })` posts the public reauthorize command and returns the exact 202 `ReauthorizeResponse`; protocol failures (HTTP 200 dual-code `11403/authorization_revoked`, `11503/authorization_unavailable`, `11470/run_finished` and the other registered codes) are non-retryable. Consumers should render `RunView.authorization` / `run.status.authorization` only and reconcile terminal state from snapshot, never synthesize terminal state from `ready.terminal`.

## P02-50 B1 凭据补交

SDK 保留旧 `reauthorizeRun()` 签名与线格式，新增 `client.resumeRunCredentials(runId, { idempotencyKey })`，向既有 `POST /runs/:runId/reauthorize` 发送 `{ "kind": "resume-credentials" }` 并严格校验 `{ runId, accepted: true }` 响应。`LodestarIdentity.permissions` 保留为 deprecated 兼容字段；governed 服务端忽略权限头。认证仍使用既有 `Authorization` 请求头，凭据不会被写入日志、模型请求或持久状态。
