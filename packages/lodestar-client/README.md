# @eosway/lodestar-client

框架无关的 Lodestar 协议客户端：创建任务、订阅 SSE、查询任务；身份 Header 由业务系统提供。

## 使用

```ts
import { createLodestarClient } from '@eosway/lodestar-client'

const client = createLodestarClient({
  baseUrl: '/api/lodestar',
  headers: () => ({
    Authorization: `Bearer ${token}`,
    'X-Lodestar-User': `v1;id=${encodeURIComponent(userId)};u=${encodeURIComponent(userName)}`,
    'X-Lodestar-Permissions': permissions.join(','),
  }),
})
```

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
