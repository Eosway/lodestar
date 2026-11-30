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
  ', 'utf8'
