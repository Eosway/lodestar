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
  // 401 只通知：跳页、清登录态由调用方决定。
  // 回调抛错（同步或 async）都不会影响这次请求的结果——401 仍按原样抛出。
  onUnauthorized: () => notifyUnauthorized(),
  // 不传 fetch 时用全局 fetch。库内部以 `globalThis.fetch(...)` 的形态调用它，
  // 浏览器里不会因为 `this` 丢失而抛 `Illegal invocation`。
})
```

不想用 `identityHeaders` 也可以自己给 `headers`（`() => HeadersInit | Promise<HeadersInit>`）。两条身份头的编码一律用 spec 的 formatter，不要手拼模板串：`identityHeaders` 内部就是 `formatIdentityHeader` / `formatPermissionsHeader`，编码、长度上限、去重归一都在里面，手拼迟早和服务端解析漂移。

上层封装包（如 `@eosway/lodestar-vue`）请从 `@eosway/lodestar-client/contract` 取这些构造面与类型面——那是专门留给封装层的稳定入口，`index.ts` 的导出面与它并列、互不影响。

## API

```ts
const { runId } = await client.createRun('查一下一号泵站今天的报警')
const detail = await client.getRun(runId)
const list = await client.listRuns({ status: 'Completed', limit: 20 })

await client.subscribeEvents(runId, {
  lastEventId,
  reconnect: { maxAttempts: 3 },
  onEvent(event) {
    lastEventId = String(event.seq)
    console.log(event.type, event.payload)
  },
  onEnd() {},
})
```

SSE 使用 `fetch` + `ReadableStream`，不使用原生 `EventSource`，因此可以携带身份 Header 和 `Last-Event-ID`。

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

- **会话是私有的**：四个读端点都按身份头归属过滤，别人的会话一律 404 `conversation_not_found`——服务端刻意不区分「不存在」与「不是你的」，这是防探测。
- **同一会话同一时刻只允许一轮**：再提交拿 409 `conversation_busy`，body 带 `activeRunId`（那一轮还有调用在等审批时带 `pendingApprovalCount`，没有 `activeRunId`），`LodestarError.retryable` 为 `false`——它不是「稍后重试就好」。
- **改标题只有这一条路**：`renameConversation(id, title)`，`title` 1–100 字符；空串或超长是 400 `invalid_title`，别人的会话是 404 `conversation_not_found`（与「不存在」同码）。
- **归档是软删**：`archiveConversation(id, archived)` 走同一条 `PATCH /conversations/:id`，body 逐字节 `{"archived":true}` / `{"archived":false}`。归档后列表默认不出现（`listConversations({ includeArchived: true })` 仍在）；同一条 `PATCH` 上 `title` 与 `archived` 必须且只能给一个（都不给或都给都是 400 `invalid_body`），`archived` 不是布尔是 400 `invalid_archived`。
- `ConversationSummary` **不含 `actorId`**：归属由身份头决定，公开面上不提供可伪造、可探测的归属字段。
- `ConversationSummary` 带 `pendingApprovalCount: number` 与 `updatedAt: string`（列表项与详情里的 `conversation` 同形）：前者是该会话里还在等人的审批数（0 也会出现这个键），后者是最近一次活动时间（该会话最后一条条目的 `created_at` 转 ISO，没有条目时回落 `createdAt`）。只用来点亮角标与「最近活动」，不是读条目的前提。

## 边界

- 不依赖 Vue；
- 不依赖 Node 文件系统；
- 不解析 JWT；
- 不解释业务权限；
- 不负责业务页面。
