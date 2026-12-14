# @eosway/lodestar-vue

Vue 3 headless 绑定：只提供 `useLodestarTaskRun` 组合函数与类型面，不含任何渲染组件，也不绑定 Element Plus 等组件库。仓库里的 `examples/` 放了三个最小的示例组件（输入框、消息流、工具卡），**不随包发布**（`files: ["dist"]`），复制出去自己改即可。

## 0.3.0 迁移（从 0.2.0）

五处破坏性改动，前四处都是「确认面整个删除」的后果，第五处跟着多轮来：

1. **确认面整个删除**：`pendingConfirmation` / `confirmationResult` / `confirmationRemainingMs` / `decide()` / `LodestarConfirmationResult` 全部移除，`confirmation.required` 与 `confirmation.expired` 两个事件本包不再处理。人工拍板只剩一条路——**条目审批**（`pendingApproval` + `decideApproval('approve' | 'reject')`）：原来接 `decide('confirm')` 的按钮改成 `decideApproval('approve')`，接 `decide('reject')` 的改成 `decideApproval('reject')`。**拒绝的理由跟着 `comment` 字段一起消失**：拒绝就结束这一轮，想说明理由由用户发下一条普通消息（那是下一轮对话，不是这次裁决的附言）。
2. **「结束本任务」改走 `stop()`**：`stop()` 语义是**整轮结束**（停订阅并 `cancelRun`），替换 0.2.0 的 `decide('cancel')`。
3. **client 面同步收窄**：`client.confirmRun()` 与 `client.listConversationMessages()` 删除，连同 `ConversationMessage` / `ConversationMessagesQuery` / `ConversationMessagesResponse` 三个类型。读历史只有一个入口 `client.listConversationItems(conversationId, { limit })`——条目带 `type` / `payload` / `approval_status`，消息页只是它的一个投影。`WireErrorCode` 同时少三个 `confirmation_*` 码。
4. **审批上行 `body` 只有 `{ decision }` 一个键**：`decision` 只有 `approve` / `reject`，别的值一律 400 `invalid_decision`。
5. **`reset()` 不再清屏**（vue 面）：多轮让 `messages` 与 `conversationId` 成了**会话**的东西，`reset()` 只停止并复位**这一轮**——**不清 `messages`、不清 `conversationId`**。这条是**静默的行为变更**：依赖「`reset()` 顺手清屏」的调用点不会编译失败，只会留下旧消息。改法：换 `newConversation()`（开新会话，屏自然空，返回新会话 id）或 `restoreConversation(id)`（切到已有会话并重建历史）；只想清空消息列表、仍留在当前会话时直接清 `messages.value`。见下文「多轮：一个会话里连续问」。

## 0.2.0 迁移（从 0.1.0）

四处破坏性改动，都在公共面上，改名或删除后旧调用会立刻报错——除第三项，它是**静默**的：

1. `options.onEvent` 已删除。它原有的三种用途改由库直接投影：失败码读 `tool.code`，本轮错误读 `error.value.code`，`run.end` 时还挂着的卡读 `confirmationResult.origin === 'abandoned'`。
2. `confirm()` / `reject(comment)` / `cancel()` 合并为 `decide(kind, comment?)`：`decide('confirm')`、`decide('cancel')`、`decide('reject', '理由')`（理由必填）。`decide('cancel')` 只取消这一次调用，要结束整轮仍用 `stop()`。`kind` 拼错会**同步抛** `INVALID_ARGUMENT`——那是调用方的编程错误，别用 `try/catch` 把它当成一次「确认失败」处理。**（0.3.0 起 `cancel` 与整个理由字段都已移除，`decide` 只收 kind，见上一节。）**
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

## 多轮：一个会话里连续问

会话 id 按**三级优先**取：

1. `start()` 第二参给了 `conversationId` → 用它（切会话是明确意图，哪怕与当前会话不同）；
2. 没给 → **续在当前会话**（上一轮 `run.start` 给的那个）；
3. 当前也没有会话 → 不带这个键，服务端按独立的一轮处理（与 0.2.0 的单轮行为一致）。

```ts
const { conversationId, messages, start, newConversation, restoreConversation } = useLodestarTaskRun(client)

await start('先看看 P-9 的报警') // 第一轮：没有当前会话 → 独立提交，服务端建会话并在 run.start 里回 id
await start('把 3 号阀门关掉') // 第二轮：自动续得上——第一轮的问答还在 messages 里，上下文也接上了
await start('换个话题', { conversationId: 'c2' }) // 显式切会话：用 c2，不用当前会话
```

**为什么不是「粘住一个常量」**：会话可切换（`restoreConversation` / `newConversation` / 显式传参），把 id 固定在构造时的配置里，切走之后还会往旧会话里发。

**会话 id 的真源是服务端**：`run.start` 载荷里的 `conversationId` 落在 `run.conversationId` 上。载荷**没有这个键**就是「这一轮不属于任何会话」，此时它是 `undefined`——不是 `runId`，也不是空串；本包不拿别的 id 顶替，也不会把上一轮的会话留在那里假装续写。

**复位分三层：这一轮 / 新会话 / 已有会话，不要混用**：

- `start()` 每轮复位的是「这一轮」的东西（`status`、终态、`pendingApproval`、工具卡、`error`…），**不清 `messages`**——会话里的问答要跨轮累积；
- `reset()` 停止并复位这一轮，**不清 `messages`、不清 `conversationId`**（0.3.0 起；要清屏见下一条）；
- `newConversation()` 开新会话：先建会话（`POST /conversations`），成功后作废在飞的一轮、清空 `messages`/工具卡、把 `conversationId` 换成新 id，返回新 id。**它不发消息**，建完接着 `start()` 就是新会话的第一轮。失败（网络 / 4xx）不抛给调用方：写进 `error` 并返回 `undefined`，会话与在飞的一轮原样不动（宁可留在旧会话，也不挂一个不存在的 id）。**它只作废本地这一轮**（`generation` 与 SSE 订阅）——服务端那一轮会继续跑完、把消息落在**旧会话**里；要连服务端一起停，先调 `stop()`；
- `archiveConversation(id, archived)` 也只转发（软删，同一根 `PATCH`）：成功返回 `{ conversationId, archivedAt? }`——归档时有 `archivedAt`，取消归档时**没有**这个键；失败同样写进 `error` 并返回 `undefined`。不改本地状态、不动 `conversationId`，列表要不要摘掉那一项由面板自己决定。
- `renameConversation(id, title)` 只转发：`PATCH /conversations/:id`，成功返回 `{ conversationId, title }`，失败写进 `error` 并返回 `undefined`（不抛给调用方）。本包没有会话列表状态，**不改**任何本地列表，也**不动** `conversationId`——列表里那一项的标题由面板拿到返回值后自己改写。
- `restoreConversation(id)` 是会话复位 + 重建：先作废在飞的一轮（旧流的事件写不进来），再读这个会话的**全部条目**（`GET /conversations/:id/items`，每页 200 条、按 `afterSeq` 翻到没有下一页为止，最多 50 页即 10000 条——到顶停下并 `console.warn` 一次，不清屏；不读 `/messages`），按 `seq` 铺进 `messages` 与 `tools`；有条目还在等审批时顺带填 `pendingApproval`。`conversationId` 换成它，`status` 回 `idle`、`runId` 清空（恢复的是历史，不是一条正在跟踪的 run）。失败（404 / 网络）写进 `error`、不抛给调用方；更早的历史自己翻页，本包不做无限滚动。

**409 `conversation_busy`**：同一会话同一时刻只允许一轮在跑（服务端靠部分唯一索引兜底）。本包**不重试**，把 `conversation_busy` 写进 `error`、`status` 回 `idle`——这一轮根本没开始，界面上不该出现一条「执行失败」的结论；要处理的是那一轮（`details.activeRunId`，或它在等审批时的 `details.pendingApprovalCount`），或者等它结束。

气泡 id 由库生成，**跨轮不会重复**（同一轮内稳定），面板可以直接拿 `LodestarMessage.id` 当 `v-for` 的 `:key`。

## 切走再回来：`attachRun` 和 `restoreConversation(id, { resume })`

产品口径是**一次只看一个会话**：切走就断开 SSE（不做多会话并行直播、不保活连接），
但「这条 run 读到哪了」按会话记着，切回来从断点重新订阅。

```ts
const { restoreConversation, attachRun } = useLodestarTaskRun(client)
await restoreConversation('c1', { resume: true }) // 复原历史，若它在跑就接着看直播
await attachRun('run-9', { lastEventId: 41 }) // 或显式把屏切到某条 run 上
```

- 游标按会话存在内部（上限 20 个会话，超出按插入顺序丢最旧；**切会话不清空**）。它记的是 `SseEnvelope.seq`，只在「记下的正是这条 run」时才用来续读——拿 A 轮的游标去续 B 轮，等于把 B 的前半段剪掉。
- `attachRun(runId, options?)` 把**当前屏**切到这条 run 并订阅，**不换会话**：屏上还没有会话时直接抛 `Error('attachRun 需要屏上已有一个会话')`，面板应先 `restoreConversation`。
- `restoreConversation(id, { resume: true })` 在复原屏幕之后读一次 `GET /conversations/:id`：`conversation.activeRunId` 存在才 attach，**没有这个键就一次都不订阅**（会话说「空闲」）。取详情或 attach 失败**不动已经复原的屏**，只写 `error`、不抛。
- 切回来时那条 run 可能早就跑完了：订阅会立刻结束且**没有 `run.end`**。这走既有的「事件流在 `run.end` 前结束」路径做一次权威校正——`status` 落库里的终态（通常是 `completed`），不会停在 `streaming`，也不会留下一条「流丢了」的假故障。
- 每次 attach 都是新的一代：上一轮的权威终态与错误会被丢掉，否则新 run 的收口会被旧结论挡住。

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

## 条目审批：`pendingApproval` 与 `decideApproval`

0.3.0 起工具调用的人工拍板**只有这一条路**：走**条目**（`GET /conversations/:id/items` + `POST /conversations/:id/items/:itemId/approval`），不走 `confirmation.required` 事件——那套（`pendingConfirmation` / `decide()` / 倒计时）已整个删除，事件流只剩 `item.appended` 用来通知「有新条目落库」。条目里带着 `approval_status` / `approval_expires_at`，一次读全，界面不必靠事件流猜「哪张卡还在等」。

```ts
const { pendingApproval, decideApproval, tools } = useLodestarTaskRun(client)

// 弹窗里：pendingApproval.value → { itemId, tool, arguments, expiresAtMs }
await decideApproval('approve') // 放行：服务端继续跑，本包自动订阅新 run
await decideApproval('reject') // 拒绝：这一轮同样由服务端收口
```

- `pendingApproval` 取**最早**一条还是 `pending` 的 `function_call`（`seq` 最小）；后面到期的卡排在它之后，不会抢焦点。
- 还等着拍板的工具卡在 `tools` 里 `status: 'running'` 且 `awaitingApproval: true`——**没有**为「等批准」新增一个状态值，那张按结局取色的表不用改。
- 工具卡的 `itemId` 是**条目** id（`function_call` 那一行的 `id`），审批端点锚定的就是它；`id` 是 `call_id ?? 条目 id`（列表键、配 `tool.end` 用）。实时由 `tool.start` 建出的卡没有 `itemId`（事件里没有条目 id），条目补读回来之后才补上。
- `decideApproval` 上行 body 恰为 `{ decision }` 一个键；成功（202）后 `pendingApproval` 清空，包自己订阅服务端继续跑的那一轮（`runId` 换成它、`status` 回 `streaming`，事件照常落 `messages` / `tools`）。
- **409 `approval_already_decided` 不是错误**：别人先决了、或已经到期，静默清卡并补一次条目同步，让工具卡的结局跟上库里的结论。
- **404 `approval_not_found`**：卡已失效（run 被清理 / 不属于你），清卡并把原因写进 `error`。
- 倒计时用 `expiresAtMs`，到 0 停表但**不改状态**：到期是服务端 sweeper 的事，下次同步会看到 `expired`。
- `item.appended` 只是「有新条目落库」的通知（载荷不含正文）：一轮里连来几条会**合并成一次**增量补读，游标是手上最大的 `seq`；`run.end` 后也会补一次（按条目 `id` 去重，不整表替换——整表替换会打断正在流式的气泡）。

## 溯源字段：把工具卡插回时间轴

`messages` 与 `tools` 是两条独立数组。要把它们排成一条时间轴（按轮分组、把工具卡插回对话中间），两个接口都带三个可选字段：

- `runId`：所属 run（来自条目 `run_id`）。条目不属于任何一轮时**这个键不出现**——不是空串，空串会被面板当成一个真有名字的组；
- `seq`：源序（会话内单调递增）。消息与条目投影出的工具卡取条目 `seq`；事件流实时建的卡取**事件信封**的 `seq`；
- `createdAtMs`：落库时间（epoch 毫秒，来自条目 `created_at`），本包不转 ISO 字符串。事件流实时建的卡**没有**它——事件不带落库时间，此时面板用本地时钟。

实时 `tool.start` 命中一张已由条目画出的卡（刷新后打开一条正在跑的会话）时，`seq` / `createdAtMs` 保留**条目侧**的值：事件的 `seq` 只是回放位置，不是这张卡的源序。

工具卡的结局与耗时也从条目来（收口 output 落库之后就有）：

- output 载荷带 `RUN_` 开头的 `code`（如 `RUN_CANCELLED`）→ `status: 'cancelled'`，`code` 一并搬到卡上；`is_error === true` 且没有该码才是 `'error'`；还没有 output 就是 `'running'`；
- `elapsedMs` 直接搬到卡上；`waitMs` **只在真的等过人时**出现（载荷里没这个键 = 没等过，不是 0）。

## 范围

- `useLodestarTaskRun`：创建 run、订阅 SSE、合并消息与工具状态。**它跟踪一条 run；`LodestarRunStatus` 是那条 run 的相位**——名字里的 `TaskRun` 指「一次任务执行」，不是任务级 API（没有任务列表、没有审批工作台）。多轮只做到「续在当前会话里」「新建会话」「读回某个会话的全部条目（每页 200、最多 50 页）」「改会话标题与归档会话（都只转发）」，不做历史分页、不做会话管理界面
- 类型面：`LodestarRunStatus`、`LodestarTerminal*`、`LodestarMessage`、`LodestarToolState`、`UseLodestarTaskRunOptions` 等，以及经 `@eosway/lodestar-client/contract` 转出的 client 契约

不提供：

- 渲染组件（示例在 `examples/`，不随包发布）；
- Element Plus / Ant Design Vue 主题；
- 完整聊天面板；
- 任务列表；
- 审批工作台；
- 业务专用工具卡。
