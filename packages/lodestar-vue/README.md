# @eosway/lodestar-vue

Vue 3 headless 绑定：`useLodestarRun` 组合函数，以及输入、消息流、工具卡等无样式小组件；不绑定 Element Plus 等组件库。

## 使用

```vue
<script setup lang="ts">
import { createLodestarClient } from '@eosway/lodestar-client'
import { LodestarComposer, LodestarMessageList, useLodestarRun } from '@eosway/lodestar-vue'

const client = createLodestarClient({
  baseUrl: '/api/lodestar',
  headers: () => ({
    Authorization: `Bearer ${token}`,
    'X-Lodestar-User': `v1;id=${userId};u=${userName}`,
    'X-Lodestar-Permissions': permissions.join(','),
  }),
})

const { status, messages, tools, start } = useLodestarRun(client, {
  onNavigate(payload) {
    router.push({ name: payload.route, params: payload.params })
  },
})
</script>

<template>
  <LodestarMessageList :messages="messages" :tools="tools">
    <template #tool="{ tool }">
      <MyToolCard :tool="tool" />
    </template>
  </LodestarMessageList>

  <LodestarComposer :loading="status === 'streaming'" @submit="start" />
</template>
```

`<script setup>` 中从 composable 解构出的 ref 会在模板里自动解包。

## 终态校正：事件是视图，库是权威

收到 `run.end`（实时收到与重连补发都算）后 `useLodestarRun` **不立即宣布终态**：`status` 落 `verifying`（服务端 `#finalizeRun` 的真实相位），展示收口但权威性待定，随后异步调用一次 `GET /runs/:runId` 校正，展示不等这次请求。

**不变式**：`status` 只表示「已经过权威确认的状态」。

- `completed | failed | cancelled | expired` 这四个终态只会由校正写入；`run.end` 本身不会让 `status` 变成终态——事件流只说「结束了」，不说「成功还是失败」；
- 校正前 `status === 'verifying'` 且 `terminal.authoritative === false`；校正成功后才 `status === terminal.status`，即 `terminal.authoritative === true` 时恒有 `status === terminal.status`；
- 库里有终态时以库为准，`terminal.status` 可以当事实用；
- 读库失败时 `reason: 'record-unavailable'`，`status` 停在 `verifying`；库里还是非终态（例如仍是 `Running`）时先做**一次**退避重试（300ms），仍非终态才 `reason: 'record-pending'`，`status` 继续停在 `verifying`。**只重试一次，绝不轮询**——收敛是服务端 `reconcile` 的职责，客户端只负责别撒谎；
- 非终态响应属**正常竞态**（终态写入略晚于 `run.end`），不回调 `onDivergence`；只有「库里已落终态且与事件终态不同」才回调 `onDivergence({ runId, eventStatus, recordStatus })`，缺省落一条 `console.warn`，回调抛错不影响收敛；
- `reconcile()` 供上层再校正（重连补发的 `run.end` 会自动走同一条路径）；
- 校正**不阻塞** `start()`：`start()` 的语义是「提交并开始跟踪」，`run.end` 一到就收口事件，校正结果落在 `terminal` 上。`await run.start()` 返回时 `terminal` 可能还是 `read-in-flight`、`status` 是 `verifying`；需要确定结果就 `await run.reconcile()`。

`terminal` 是判别联合：`authoritative: true` 才有 `status`，未校正时只有 `provisionalStatus`。任何「据此行动」（关面板、上报成功、通知用户）的判断都必须先窄化 `authoritative`；仅渲染可用 `terminalStatusOf(terminal)`——**它不区分权威性，禁止用于判断「是否已确认」**。

```ts
const run = useLodestarRun(client, {
  onDivergence({ runId, eventStatus, recordStatus }) {
    // 是否重新拉取历史事件、是否告警，由上层决定
    console.info('终态不一致', { runId, eventStatus, recordStatus })
  },
})

await run.start('查报警') // 只保证已开始跟踪
await run.reconcile() // 需要确定终态时再 await 一次校正
const terminal = run.terminal.value
if (terminal?.authoritative === true && terminal.status === 'failed') {
  // 已由库确认失败
}
```

## 范围

- `LodestarComposer`：输入与提交
- `LodestarMessageList`：消息流与工具插槽
- `LodestarToolCard`：通用工具卡
- `useLodestarRun`：创建 run、订阅 SSE、合并消息与工具状态

不提供：

- Element Plus / Ant Design Vue 主题；
- 完整聊天面板；
- 任务列表；
- 审批工作台；
- 业务专用工具卡。
