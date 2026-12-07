# @eosway/lodestar-vue

Vue 3 headless 绑定：只提供 `useLodestarTaskRun` 组合函数与类型面，不含任何渲染组件，也不绑定 Element Plus 等组件库。仓库里的 `examples/` 放了三个最小的示例组件（输入框、消息流、工具卡），**不随包发布**（`files: ["dist"]`），复制出去自己改即可。

## 0.2.0 迁移（从 0.1.0）

四处破坏性改动，都在公共面上，改名或删除后旧调用会立刻报错——除第三项，它是**静默**的：

1. `options.onEvent` 已删除。它原有的三种用途改由库直接投影：失败码读 `tool.code`，本轮错误读 `error.value.code`，`run.end` 时还挂着的卡读 `confirmationResult.origin === 'abandoned'`。
2. `confirm()` / `reject(comment)` / `cancel()` 合并为 `decide(kind, comment?)`：`decide('confirm')`、`decide('cancel')`、`decide('reject', '理由')`（理由必填）。`decide('cancel')` 只取消这一次调用，要结束整轮仍用 `stop()`。`kind` 拼错会**同步抛** `INVALID_ARGUMENT`——那是调用方的编程错误，别用 `try/catch` 把它当成一次「确认失败」处理。
3. `tool.end` 的 `elapsedMs` **不再包含**确认等待，只算出站与核验；等人那段时间在 `waitMs`。要显示「这次调用总共多久」，把两者相加。
4. `useLodestarClient` 已移除，改用 `createLodestarClient` + `identityHeaders(identity)` + `onUnauthorized`（0.1.0 之后的新形态）。

## 使用

装 `@eosway/lodestar-vue` 就同时得到 `@eosway/lodestar-client` 的对外面（构造函数、请求/响应类型、错误类型与身份头编码），**不需要再装 client**：client 的稳定面经 `@eosway/lodestar-client/contract` 从这里一并转出。

```vue
<script setup lang="ts">
import { createLodestarClient, identityHeaders, useLodestarTaskRun } from '@eosway/lodestar-vue'

const client = createLodestarClient({
  baseUrl: '/api/lodestar',
  // 身份三件事（Authorization、X-Lodestar-User、X-Lodestar-Permissions）由库里拼：
  // 每次请求重读身份，缺令牌本地就报 UNAUTHENTICATED，空权限不发头。
  headers: identityHeaders(() => ({
    // 业务系统的登录态原样作 Authorization：不假设 JWT，也不加 `Bearer`。
    token,
    id: userId,
    name: userName,
    permissions,
  })),
  // 401 只通知：跳页、清登录态由业务方决定；回调抛错不会影响这次请求的结果。
  onUnauthorized: () => notifyUnauthorized(),
})

const { status, messages, tools, start } = useLodestarTaskRun(client, {
  onNavigate(payload) {
    // payload 带 toolCallId（与同轮 tool.start 同一个值），需要按卡定位就用它。
    router.push({ name: payload.route, query: payload.query })
  },
})
</script>

<template>
  <!-- 渲染层由你自己写：消息、工具卡、输入框各是什么样子，只有业务方知道。 -->
  <MyMessageList :messages="messages" :tools="tools">
    <template #tool="{ tool }">
      <MyToolCard :tool="tool" />
    </template>
  </MyMessageList>

  <MyComposer :loading="status === 'streaming'" @submit="start" />
</template>
```

想省事的起点是仓库里的 `examples/composer.ts`、`examples/message-list.ts`、`examples/tool-card.ts`：三个 `defineComponent` 渲染组件，样式类名留着、不注入 CSS，复制到自己工程里改。

`<script setup>` 中从 composable 解构出的 ref 会在模板里自动解包。

## 终态校正：事件是视图，库是权威

收到 `run.end`（实时收到与重连补发都算）后 `useLodestarTaskRun` **不立即宣布终态**：`status` 落 `verifying`（服务端 `#finalizeRun` 的真实相位），展示收口但权威性待定，随后异步调用一次 `GET /runs/:runId` 校正，展示不等这次请求。

**不变式**：`status` 只表示「已经过权威确认的状态」。

- `completed | failed | cancelled | expired` 这四个终态只会由校正写入；`run.end` 本身不会让 `status` 变成终态——事件流只说「结束了」，不说「成功还是失败」；
- 校正前 `status === 'verifying'` 且 `terminal.authoritative === false`；校正成功后才 `status === terminal.status`，即 `terminal.authoritative === true` 时恒有 `status === terminal.status`；
- 库里有终态时以库为准，`terminal.status` 可以当事实用；
- 读库失败时 `reason: 'record-unavailable'`，`status` 停在 `verifying`；库里还是非终态（例如仍是 `Running`）时先做**一次**退避重试（300ms），仍非终态才 `reason: 'record-pending'`，`status` 继续停在 `verifying`。**只重试一次，绝不轮询**——收敛是服务端 `reconcile` 的职责，客户端只负责别撒谎；
- 非终态响应属**正常竞态**（终态写入略晚于 `run.end`），不回调 `onDivergence`；只有「库里已落终态且与事件终态不同」才回调 `onDivergence({ runId, eventStatus, recordStatus })`，缺省落一条 `console.warn`，回调抛错不影响收敛；
- **连接断了也走校正**：事件流在 `run.end` 之前结束（`STREAM_ERROR`）或订阅抛错时，`status` 同样落 `verifying`、保留 `error`，并发起一次校正——此时没有事件终态可比对，因此不判 divergence、不写 `provisionalStatus`。拿不到终态就停在 `verifying`，**不退回 `failed`**：连不上不等于任务失败，宣布失败本身就是撒谎。只有连 `runId` 都还没有（提交阶段就失败）才落 `failed`；
- `reconcile()` 供上层再校正（重连补发的 `run.end` 会自动走同一条路径）；
- 校正**不阻塞** `start()`：`start()` 的语义是「提交并开始跟踪」，`run.end` 一到就收口事件，校正结果落在 `terminal` 上。`await run.start()` 返回时 `terminal` 可能还是 `read-in-flight`、`status` 是 `verifying`；需要确定结果就 `await run.reconcile()`。

`terminal` 是判别联合：`authoritative: true` 才有 `status`，未校正时只有 `provisionalStatus`。任何「据此行动」（关面板、上报成功、通知用户）的判断都必须先窄化 `authoritative`；仅渲染取展示值时写 `terminal.authoritative ? terminal.status : terminal.provisionalStatus`——**它不区分权威性，禁止用于判断「是否已确认」**。

```ts
const run = useLodestarTaskRun(client, {
  onDivergence({ runId, eventStatus, recordStatus }) {
    // 是否重新拉取历史事件、是否告警，由上层决定
    console.info('终态不一致', { runId, eventStatus, recordStatus })
  },
})

// 可跳页面清单是**这一次提交的正文数据**，所以放在调用点（菜单异步加载时，加载完再给）：
// await run.start('查报警', { routes: [{ path: '/alarm/allAlarm', title: '报警查询' }] })
await run.start('查报警') // 只保证已开始跟踪
await run.reconcile() // 需要确定终态时再 await 一次校正
const terminal = run.terminal.value
if (terminal?.authoritative === true && terminal.status === 'failed') {
  // 已由库确认失败
}
```

## 会话内确认：一个入口，服务端说了算

需确认的工具调用会让 run 停在 `AwaitingConfirmation` 并发一条 `confirmation.required`。`useLodestarTaskRun` 把它原样落到 `pendingConfirmation`（`null` 表示当前没有待确认项），并由你决定弹窗长什么样。

**原样承载**：`argsRedacted` 与 `summary` 是服务端 `redact()` 与模板渲染的产物，本包不二次脱敏、不重新拼摘要——两边各做一套必然与审计记录对不上。`expiresAt` 只用于倒计时展示，客户端**不自行判断 TTL**（过期了服务端会拒绝，并以 409 告知）。

```ts
const run = useLodestarTaskRun(client)

// 弹窗里：run.pendingConfirmation.value → { tool, riskLevel, argsRedacted, summary, expiresAt, … }
await run.decide('confirm') // 放行：服务端铸牌，工具出站
await run.decide('reject', '参数不对，改为关 2 号阀') // 提意见退回：该次调用失败回给模型，run 继续重新规划
await run.decide('cancel') // 只取消这次调用：该工具调用记成被取消，run 继续
```

**两个「取消」不是一个动作**：`decide('cancel')` 取消的是**这一次工具调用**（服务端记 `decision: 'cancel'`，模型拿到失败结果后继续规划）；要结束**整个任务**请用 `stop()`（停订阅并 `cancelRun`，这一轮就此收口）。

结论落在 `confirmationResult` 上：`{ confirmationId, decision, origin }`，`decision` 是**服务端记录**的结论（可能是 `expired`），`origin` 区分四种来源：`submitted`（本次提交生效）、`already-decided`（服务端早已决过，409）、`expired`（服务端通知到期）、`abandoned`（run 在卡还挂着时收口了，`decision` 缺省）。

- **409 `confirmation_already_decided` 不是错误**：连点两次、或在另一个标签页已经决过，都是常态。本包静默收敛到服务端结论，不写 `error`、不抛；界面应据此收起弹窗，而不是再弹一次错误。
- 404 `confirmation_not_found` 表示这条确认已经不存在（run 被清理、不属于你），弹窗照关，原因写进 `error`。
- 待确认项在收到下一次 `tool.start` / `tool.end` / `run.end` 时自动清空——判定「这一轮确认已经过去」只看事件流，不看本地是否提交过。`run.end` 时若卡还在，会把 `origin: 'abandoned'` 写进 `confirmationResult`，消费方不必自己判断「任务是不是结束了」。
- 等待期间 status 仍是 streaming：confirmation.required 是独立事件，不改变 run 的流式状态。判断「正在等用户确认」请用 pendingConfirmation !== null，不要去 status 里找。

### 倒计时：只显示，不判断

`confirmationRemainingMs` 是 `expiresAt - Date.now()` 的**展示值**，每 1s 重算、最小钳到 0，`expiresAt` 缺失或非法时为 `null`（界面自行决定不显示倒计时）。

**到 0 就停在 0**：本包不清空 `pendingConfirmation`、不写 `confirmationResult`、不调接口。过期判定是服务端的事——若由前端自己算，等于给同一事实造第二个真相源（decision 24：事件流是即时真相、库是终态权威），而前端时钟还可能与服务端不一致。收弹窗只由服务端的 `confirmation.expired` 事件触发。

定时器随 `pendingConfirmation` 的每一次变化重开或停掉：新一轮 `confirmation.required` 先停旧表再按新 `expiresAt` 重算；`tool.start` / `tool.end` / `run.end` / `stop()` / `reset()` / 组件卸载都会 `clearInterval`，不留悬空 interval。

## 范围

- `useLodestarTaskRun`：创建 run、订阅 SSE、合并消息与工具状态。**它创建并跟踪一条 run；`LodestarRunStatus` 是那条 run 的相位**——名字里的 `TaskRun` 指「一次任务执行」，不是任务级 API（没有列表、没有跨 run 历史）
- 类型面：`LodestarRunStatus`、`LodestarTerminal*`、`LodestarMessage`、`LodestarToolState`、`UseLodestarTaskRunOptions` 等，以及经 `@eosway/lodestar-client/contract` 转出的 client 契约

不提供：

- 渲染组件（示例在 `examples/`，不随包发布）；
- Element Plus / Ant Design Vue 主题；
- 完整聊天面板；
- 任务列表；
- 审批工作台；
- 业务专用工具卡。
