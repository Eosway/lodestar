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

## 边界

- 不依赖 Vue；
- 不依赖 Node 文件系统；
- 不解析 JWT；
- 不解释业务权限；
- 不负责业务页面。
