# @eosway/lodestar-client

框架无关的 Lodestar 协议客户端：创建任务、订阅 SSE、查询任务；身份 Header 由业务系统提供。

## 使用

```ts
import { createLodestarClient, formatIdentityHeader, formatPermissionsHeader } from '@eosway/lodestar-client'

const client = createLodestarClient({
  baseUrl: '/api/lodestar',
  headers: () => ({
    // 业务系统的登录态原样作 Authorization：不假设 JWT，也不加 `Bearer`。
    authorization: token,
    'x-lodestar-user': formatIdentityHeader({ id: userId, name: userName }),
    'x-lodestar-permissions': formatPermissionsHeader(permissions),
  }),
})
```

两个身份头一律用 spec 的 formatter 编码，不要手拼模板串：编码、长度上限、去重归一都在里面，手拼迟早和服务端解析漂移。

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
