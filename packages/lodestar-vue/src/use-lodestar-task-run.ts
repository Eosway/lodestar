import {
  LodestarError,
  type ArchiveConversationResponse,
  type IdempotencyLookup,
  type Item,
  type LodestarClient,
  type RenameConversationResponse,
} from '@eosway/lodestar-client/contract'
import {
  isTerminal,
  type ItemAppendedPayload,
  type MessageDeltaPayload,
  type RunEndPayload,
  type RunStartPayload,
  type SseEnvelope,
  type ToolEndPayload,
  type ToolStartPayload,
  type UiNavigatePayload,
} from '@eosway/lodestar-spec'
import { onScopeDispose } from 'vue'

import type { LodestarMessage, LodestarTerminal, LodestarToolState, StartRunOptions, UseLodestarTaskRunOptions } from './types.js'

import { createRunState, createTerminalCorrection, projectItems, uiError } from './run/index.js'

/** 提交一次 run 的总预算：首发 + 至多一次重试合计，重试用剩下的量。 */
const CREATE_RUN_BUDGET_MS = 20_000

/**
 * 重试门槛：剩余预算低于此值就不再发第二次。
 *
 * 一个注定超时的重试不会让它更可能成功，只会多留一条失败记录、多占一次连接。
 */
const CREATE_RUN_RETRY_FLOOR_MS = 500

/**
 * 中止后那次「这条提交落地了吗」的探测预算。
 *
 * 它只发一次、必须快速失败：探测是收尾的附加动作，不许把 stop() 变成一次等待。
 */
const ABORT_RECOVERY_BUDGET_MS = 5_000

/**
 * 一次恢复请求取多少条：服务端 `/items` 的 `limit` 上限就是 200
 * （`apps/server/src/http/routes-conversations.ts`），多要没用。
 */
const CONVERSATION_HISTORY_LIMIT = 200

/**
 * 恢复会话时最多翻多少页（200 × 50 = 10000 条）。
 *
 * 不设上限的话，一条 `nextAfter` 不前进的坏响应会让恢复永远转下去；到顶就停、保留已经读到的部分
 * 并 `console.warn` 一次——历史读不全是个遗憾，把界面卡死在「加载中」是事故。
 */
const CONVERSATION_HISTORY_MAX_PAGES = 50

/**
 * 一次提交一个键，本轮的至多一次重试复用同一个。
 *
 * 跨轮复用另有规则（见 `replayableSubmission`）：只有「上一轮没拿到响应」且「文本完全相同」才复用。
 *
 * `crypto.randomUUID` 只在安全上下文（https / localhost）里存在；非安全上下文退化成
 * 时间戳 + 随机串，仍满足「同一轮内唯一、跨轮不同」的用途——服务端只拿它做去重，不验强度。
 */
function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/**
 * 只有「没拿到任何 HTTP 响应」才值得重试。
 *
 * 请求可能已经到达服务端（写进去了、响应丢了），用同一个提交键重放由服务端去重；
 * 有 HTTP 状态码的错误（4xx/5xx）说明服务端已经表态，重试只会把同一个拒绝再演一遍。
 */
function withoutResponse(caught: unknown): boolean {
  return caught instanceof LodestarError && caught.code === 'NETWORK_ERROR'
}

export function useLodestarTaskRun(client: LodestarClient, options: UseLodestarTaskRunOptions = {}) {
  const run = createRunState()
  const { status, terminal, runId, conversationId, messages, tools, error, pendingApproval } = run

  const correction = createTerminalCorrection({ run, client, onDivergence: options.onDivergence })
  const { finalize, markProvisional, markStreamLost, startReconcile } = correction

  async function recoverAfterAbort(key: string, myStart: number): Promise<boolean> {
    let found: IdempotencyLookup | undefined
    try {
      // 不传这一轮已中止的 signal（传了立刻失败）；给一个小的独立预算，探测不许拖住收口。
      found = await client.findRunByIdempotencyKey(key, { timeoutMs: ABORT_RECOVERY_BUDGET_MS })
    } catch {
      // 探测本身失败（网络断）：保持既有行为，键仍留在槽位里，重发同一句还能按 key 重放回来。
      return false
    }
    if (found === undefined) return false

    // 探测是异步的：回来时用户可能已经又发了一句（新一轮先填上了 `runId`）。
    // 这时只能「按 id 收拾旧 run」，绝不能写本代状态——`runId` 属于新的一轮，
    // 被旧值覆写会让界面短暂展示一条与新提交无关的旧 run。
    if (myStart !== run.latestStart) {
      if (!isTerminal(found.status)) {
        await client.cancelRun(found.runId, { timeoutMs: ABORT_RECOVERY_BUDGET_MS }).catch(() => {})
      }
      // 结果已知（服务端确实有这条 run），键的使命结束；但这条旧 run 不归本代显示。
      return true
    }

    runId.value = found.runId
    // 已经结束的任务不取消：停止只该停「还在跑的」。把一条已完成的任务取消掉才是真错。
    if (isTerminal(found.status)) {
      return true
    }
    // 409（刚好在探测与取消之间跑完）由 client 视为已结束，不冒到 `error` 上。
    await client.cancelRun(found.runId, { timeoutMs: ABORT_RECOVERY_BUDGET_MS }).catch(() => {})
    return true
  }

  function abortActive(): number {
    run.generation += 1
    run.controller?.abort()
    run.controller = undefined
    return run.generation
  }

  /**
   * 每个会话「这条 run 读到哪了」的游标：切走时记下 `event.seq`，切回来从它重新订阅。
   *
   * **按会话存、切会话不清空**——它就是这个功能的意义：`abortActive()` 关掉了连接，
   * 但「读到第几条」不能跟着连接一起丢。上限 20 个会话，超出按插入顺序删最旧（Map 保序），
   * 免得长跑的面板无界增长；被删掉的会话切回来只是从头回放，不丢正确性。
   */
  const cursors = new Map<string, { runId: string; lastEventId: number }>()
  const CURSOR_LIMIT = 20

  /** 记一次「这个会话读到了第几条」。`runId` 一起记：换了 run 的游标不能拿去给新 run 续。 */
  function rememberCursor(conversation: string, targetRunId: string, lastEventId: number): void {
    cursors.delete(conversation)
    cursors.set(conversation, { runId: targetRunId, lastEventId })
    while (cursors.size > CURSOR_LIMIT) {
      const oldest = cursors.keys().next()
      if (oldest.done === true) break
      cursors.delete(oldest.value)
    }
  }

  /** 一次增量同步最多读多少条：与恢复同一个上限（服务端 `/items` 的 `limit` 上限 200）。 */
  const ITEMS_SYNC_LIMIT = CONVERSATION_HISTORY_LIMIT

  /** 已经排进微任务队列的那次增量同步（同一刻只排一次）。 */
  let itemsSyncScheduled = false
  /** 在飞的增量同步：同一时刻最多一个，避免补读叠起来。 */
  let itemsSyncInFlight: Promise<boolean> | undefined

  /**
   * 把一页条目铺进状态。
   *
   * `replace`：恢复会话时用——屏幕换成这个会话的历史，消息与工具卡整份替换。
   * `merge`：流式收口后、或 `item.appended` 触发的补读用——**按条目 id 去重后追加**，
   * 绝不整表替换：整表替换会把正在流式的气泡打断（它的 id 不是条目 id，换掉就是消失再重现）。
   *
   * 流式气泡的「收编」：本轮回答在流里已经有气泡（id 形如 `assistant-<代>-<seq>`），条目里的
   * 同一条消息 id 不同。若复用流式气泡，界面就会把同一句话画两遍；所以在 merge 时，若末条是
   * 同文本的 assistant 气泡，就用条目那条**顶替**它（同一句话只留一条，且从此带条目 id）。
   * 这是 S11 把流式路径也切到 items 之前的过渡；`merge` 只在收口后发生，不会打断正在长的气泡。
   */
  function applyItems(items: readonly Item[], mode: 'replace' | 'merge', nextAfter?: number | null): void {
    const projection = projectItems(items)
    // 本地气泡（流里画出来的）与条目是同一句话的两个身份：`user-<轮次>` / `assistant-<代>-<seq>` 对 `msg_…`。
    // 条目是滞后的——只有认领，才不会把「已经读到的半句」抹掉，也不会把同一句话画两遍。
    const localId = (id: string): boolean => id.startsWith('user-') || id.startsWith('assistant-')
    const claims = (stored: LodestarMessage, local: LodestarMessage): boolean =>
      stored.role === local.role && (stored.text === local.text || stored.text.startsWith(local.text))

    if (mode === 'replace') {
      // 首读/恢复以条目为准重建，但正在长的气泡不许被打断：它还不在条目里。
      const inFlight = messages.value.filter((local) => local.streaming === true && !projection.messages.some((stored) => claims(stored, local)))
      messages.value = [...projection.messages, ...inFlight]
      tools.value = projection.tools
    } else {
      const known = new Set(messages.value.map((message) => message.id))
      for (const message of projection.messages) {
        if (known.has(message.id)) continue
        // 增量页带回这一轮刚落库的 user / assistant：认领本地那条（换成条目 id），不要另画一条。
        const claimed = messages.value.findIndex((candidate) => localId(candidate.id) && claims(message, candidate))
        if (claimed >= 0) {
          // 一个答复可能被流切成几段、各成一条本地气泡（`message.end` 之后再来 `message.delta` 会新开一条）：
          // 认领第一条之后，紧跟其后的同轮残段都已经在整段正文里，不一并收掉就会把同一句话说两遍。
          const fragments = messages.value
            .slice(claimed + 1)
            .filter(
              (candidate) => candidate.role === 'assistant' && localId(candidate.id) && candidate.text.length > 0 && message.text.includes(candidate.text)
            )
          if (fragments.length === 0) {
            messages.value[claimed] = message
            known.add(message.id)
            continue
          }
          const kept = messages.value.filter((candidate, index) => index !== claimed && !fragments.includes(candidate))
          const insertAt = messages.value.slice(0, claimed).filter((candidate) => !fragments.includes(candidate)).length
          kept.splice(insertAt, 0, message)
          messages.value = kept
          known.add(message.id)
          continue
        }
        const tail = messages.value[messages.value.length - 1]
        if (tail !== undefined && tail.role === 'assistant' && message.role === 'assistant' && tail.text === message.text) {
          messages.value[messages.value.length - 1] = message
          known.add(message.id)
          continue
        }
        messages.value.push(message)
        known.add(message.id)
      }
      for (const tool of projection.tools) {
        const existing = tools.value.find((state) => state.id === tool.id)
        if (existing === undefined) {
          tools.value.push(tool)
          continue
        }
        // 结局以条目为准：流里的 `tool.end` 与库里的 `is_error` 应当同源，冲突时信库。
        existing.status = tool.status
        // 「还在等」也是结局的一部分：条目说不再等（批准、驳回、到期）就得摘掉这个标记，
        // 否则拍完板的那张卡会在界面上一直画成「正在执行」——面板 e2e D2 的另一半。
        if (tool.awaitingApproval === true) existing.awaitingApproval = true
        else delete existing.awaitingApproval
      }
    }

    // 待审批以条目为准，但**只在能看见全量的时候**：`replace` 是整会话的绝对投影，
    // 「本页没有 pending」就是真的没有了。`merge` 吃的是增量页（`afterSeq` 之后的那几条），
    // 一张不含该卡的页不代表卡不存在——无条件写回会让审批入口在一轮里必然消失（下一轮撞 409）。
    // 增量页里**出现了**这张卡且已不是 pending（别人先决、或到期），才算结局变了。
    if (mode === 'replace' || projection.pending !== null) pendingApproval.value = projection.pending
    else if (pendingApproval.value !== null && items.some((item) => item.id === pendingApproval.value?.itemId)) pendingApproval.value = null

    // 游标以服务端的 `nextAfter` 为准：它是**原始页尾**的序号，而这一页里可能有不可见条目
    // （assistant 文本要等 run 终态才可见）。取可见页最大 seq 会在页尾不可见时重复读同一段。
    const maxSeq = items.reduce<number | undefined>((max, item) => (max === undefined || item.seq > max ? item.seq : max), run.itemsSeq)
    run.itemsSeq = nextAfter ?? maxSeq
    run.itemsLoaded = true
  }

  /**
   * 读条目：第一次是**整表首读**，之后是「比手上更新」的增量。
   *
   * 首读不可省：`itemsLoaded === false` 的会话（典型是刚 `start()` 的新会话）此前没有条目视图，
   * 若不读，第一轮就挂起的审批（`item.appended` 只是通知，正文在条目里）永远不会出现在
   * `pendingApproval` 上——用户看不到那张卡，下一轮还会撞 409 `conversation_busy`。
   * 首读是整页（不带游标），但填充仍是 merge：这条路径可能在轮次**正在跑**的时候重试，
   * 重建屏上的内容会把已经流出来的半句与正在执行的卡抹掉（`replace` 只属于 `restoreConversation`）。
   *
   * 增量的游标是已经投影过的最大 `seq`（`run.itemsSeq`），不是最后一条可见条目的 `seq`：
   * 服务端按原始页尾给 `nextAfter`，拿可见条目的 `seq` 会漏读不可见条目。
   * 失败**静默**：这是后台补读，把一次补读失败写成界面错误会盖掉真正的原因；
   * 下一次 `item.appended` 或 `run.end` 会再试（首读没成功时 `itemsLoaded` 仍是 `false`，下次还是首读）。
   */
  async function syncItems(): Promise<boolean> {
    const id = conversationId.value
    if (id === undefined) return true
    if (itemsSyncInFlight !== undefined) {
      await itemsSyncInFlight
      return true
    }
    const myGeneration = run.generation
    const firstRead = !run.itemsLoaded
    const query = firstRead ? { limit: ITEMS_SYNC_LIMIT } : { afterSeq: run.itemsSeq ?? 0, limit: ITEMS_SYNC_LIMIT }
    const task = (async (): Promise<boolean> => {
      try {
        const page = await client.listConversationItems(id, query)
        // 迟到的一页不许写进别的会话：await 期间可能已经切走、或已经又发了一句。
        if (myGeneration !== run.generation || conversationId.value !== id) return true
        // 一律 merge：首读也是。`replace` 会重建屏上的消息与工具卡，而这条路径是**在跑的时候**补读的
        // （首读失败之后尤其如此），重建会把已经流出来的半句和正在执行的卡抹掉。
        applyItems(page.items, 'merge', page.nextAfter)
        return true
      } catch {
        // 有意静默：这是后台补读，把一次补读失败写成界面错误会盖掉真正的原因。
        // 但要告诉调度方「这次没成」：调用方据此再试一次（只一次）。
        return false
      }
    })()
    itemsSyncInFlight = task
    try {
      return await task
    } finally {
      if (itemsSyncInFlight === task) itemsSyncInFlight = undefined
    }
  }

  /**
   * 把一次补读合并进**一次微任务**，并在失败时重试**一次**。
   *
   * `item.appended` 是「有条目落库了」的通知，一轮里会连来好几条；每条都拉一次会把同一页
   * 重复读 N 遍，而且先在的事件还读不全后在的事件。合并到微任务后，同一刻到达的几条只拉一次。
   *
   * 重试只给一次：一次抖动就该自愈，持久失败（服务端没起）不该变成忙等循环。
   */
  function scheduleItemsSync(retry = false): void {
    if (itemsSyncScheduled) return
    itemsSyncScheduled = true
    queueMicrotask(() => {
      itemsSyncScheduled = false
      void syncItems().then((ok) => {
        if (!ok && !retry) scheduleItemsSync(true)
      })
    })
  }

  /**
   * 开始一次流式：换掉在飞的那一代、清掉属于**上一轮**的收口状态、挂上订阅。
   *
   * `followRun`（审批放行后续跑的那一轮）与 `attachRun`（切回会话接着看）共用这一段，
   * **不复制两份**：两者的差别只有「从哪开始回放」（`lastEventId`），其余状态迁移一模一样。
   *
   * 不复用 `start()`：它要发一次 `createRun`，且会 `resetState()`——那会把 `messages`/`tools`
   * 之外的轮内字段清空（`tools` 清空尤其错：审批前那些工具卡还在屏幕上，用户刚拍完板就全消失）。
   * 这里只换代、换 controller、换 `runId`，再挂上订阅。
   *
   * 返回这一次的代际：调用方据此判断「等订阅结束时，屏上还是不是这一代」。
   */
  async function streamRun(nextRunId: string, lastEventId?: number | string): Promise<number> {
    const myGeneration = abortActive()
    run.sawRunEnd = false
    run.eventTerminal = undefined
    run.streamLost = false
    // 终态属于**某一轮**，而这是新的一轮：上一轮已经校正成权威的 `terminal` 必须在这里丢掉。
    // 留着它，新 run 的 `run.end` 会命中「`authoritative === true` 就跳过校正」的两处守卫，
    // 于是 `status` 停在 `verifying` 再也不动（面板 e2e D2：审批放行后续跑的界面永不收口，4/4 复现）。
    // `messages`/`tools` 仍不清：那是屏幕上的会话内容，审批前一直摆着，见上方注释。
    run.terminal.value = undefined
    run.reconcileInFlight = undefined
    // 同一轮的错误也属于上一轮：续跑成功之后还挂着上一轮的红字，用户会以为这一轮也失败了。
    error.value = undefined
    run.controller = new AbortController()
    const signal = run.controller.signal
    runId.value = nextRunId
    status.value = 'streaming'
    try {
      await client.subscribeEvents(nextRunId, {
        signal,
        // 缺省不带这个键：服务端从事件头开始回放（`initialSeq` 也把 0 当「没有游标」）。
        ...(lastEventId === undefined ? {} : { lastEventId }),
        onEvent: (event) => handleEvent(event, myGeneration, nextRunId),
      })
      if (myGeneration !== run.generation) return myGeneration
      if (!run.sawRunEnd) markStreamLost(myGeneration, { code: 'STREAM_ERROR', message: '事件流在 run.end 前结束' })
    } catch (caught) {
      if (myGeneration !== run.generation) return myGeneration
      // 订阅期出错：这一轮已经落地（`runId` 就是它），断的是读这一侧，结论仍然只能问库。
      markStreamLost(myGeneration, uiError(caught))
    }
    return myGeneration
  }

  /** 跟踪一条**已经在跑**的 run（审批放行后服务端继续跑的那一轮），事件路径与 `start()` 相同。 */
  async function followRun(nextRunId: string): Promise<void> {
    await streamRun(nextRunId)
  }

  /**
   * 把**当前屏**切到这条 run 并订阅（不换会话）。语义见 `UseLodestarTaskRun.attachRun`。
   *
   * 游标缺省从 `cursors` 里取：只有「这个会话记下的正是这条 run」才用它续读；否则不传，
   * 让服务端从头回放——拿 A 轮游标去续 B 轮，等于把 B 的前半段剪掉。
   *
   * 订阅之前先判归属（`GET /runs/:runId` → `run.conversationId`）：不属于屏上这个会话就**抛**。
   * 只判「屏上有没有会话」不够——回放的 `run.start` 会把 `conversationId` 写成**别人**的值，
   * 整屏被悄悄换掉，而界面不会有任何异常可看。
   */
  async function attachRun(targetRunId: string, options?: { lastEventId?: number | string }): Promise<void> {
    const id = conversationId.value
    // 屏上没有会话就没有「切到这条 run」这件事可言：发出去的事件会落进一个不属于任何会话的屏，
    // 用户看到一条接不上的回答。面板要先 `restoreConversation`。
    if (id === undefined) throw new Error('attachRun 需要屏上已有一个会话')
    // 归属校验：这条 run 必须属于屏上的这个会话。错传一个别人的 runId 时，回放的 `run.start`
    // 会把 `conversationId` 改掉——整屏被悄悄换成另一个会话的历史，调用方什么都没做错。
    // 读不到归属就不订阅（失败原样抛给调用方）；判定之前不改任何状态。
    const detail = await client.getRun(targetRunId)
    // 服务端 `GET /runs/:runId` 把 run 行原样返回，归属就在 `run.conversationId`（独立提交没有这个键）。
    const owner = detail.run.conversationId
    // 比对**此刻**的会话：等 `getRun` 期间用户可能已经切走，那时也不该把这条 run 接上来。
    const current = conversationId.value
    if (current === undefined || owner !== current) {
      throw new Error(`attachRun 拒绝：run ${targetRunId} 不属于屏上的会话 ${current ?? '(已离开)'}`)
    }
    const cursor = cursors.get(current)
    const lastEventId = options?.lastEventId ?? (cursor?.runId === targetRunId ? cursor.lastEventId : undefined)
    const myGeneration = await streamRun(targetRunId, lastEventId)
    // 已终态的 run：订阅会立刻 EOF、没有 `run.end`，这**不是**故障——切回来时它早就跑完了。
    // `markStreamLost` 已按既有路径落 `verifying` 并发起校正（库若说 Completed，它也会把那条
    // 「流在 run.end 前结束」的 error 清掉）；这里 await 一次，让调用方拿到的是库给的结论，
    // 而不是「还在 verifying」的中间态。
    if (myGeneration === run.generation && !run.sawRunEnd) await reconcile()
  }

  /**
   * 对条目里那张等着的工具调用拍板。语义见 `UseLodestarTaskRun.decideApproval`。
   */
  async function decideApproval(decision: 'approve' | 'reject'): Promise<void> {
    const target = pendingApproval.value
    const id = conversationId.value
    // 没有卡或没有会话：不发请求。界面上的按钮本就该是禁用的，这里再判一次是为了不把
    // 「idle 面板被误点」变成一次 `POST /conversations/undefined/...`。
    if (target === null || id === undefined) return
    // 这一拍板属于「此刻这个代、这个会话」：请求回来之前用户可能已经切走、或又发了一句。
    // 不做这个判据，旧会话的续跑 run 会接管面板（`conversationId` 说 c2、`runId` 说 c1 的 run）。
    const myGeneration = run.generation
    try {
      const resumed = await client.decideApproval(id, target.itemId, { decision })
      if (myGeneration !== run.generation || conversationId.value !== id) return
      pendingApproval.value = null
      await followRun(resumed.runId)
    } catch (caught) {
      if (caught instanceof LodestarError && caught.code === 'approval_already_decided') {
        // 常态：别人先决了、或已经到期。清卡 + 补一次同步，让工具卡的结局跟上库里的结论。
        pendingApproval.value = null
        await syncItems()
        return
      }
      if (caught instanceof LodestarError && caught.code === 'approval_not_found') {
        pendingApproval.value = null
        error.value = { code: caught.code, message: '这张审批卡已失效，请刷新会话后再看结果' }
        return
      }
      error.value = uiError(caught)
    }
  }

  /**
   * 事件处理的顺序契约（改这个 switch 之前先读这张表）。
   *
   * 图例：**「守着」= 有测试能为它变红**；**「现状」= 只是当前写法如此，没有测试拦着改动**。
   *
   * | case | 依赖的前置 | 约束 | 性质 |
   * | --- | --- | --- | --- |
   * | 全部 | `myGeneration === run.generation` 且 `event.runId === expectedRunId` | 守卫必须最先：代已作废或 run 不匹配的事件一个字段都不许写 | 守着（迟到读/迟到提交各有用例） |
   * | `run.start` | 无 | 只写 `conversationId`，原样取服务端载荷；载荷没有这个键即「无会话」，客户端不拿别的东西顶替 | 守着（拿到 id 一条 + 键不出现时为 `undefined` 一条） |
   * | `message.delta` | 无 | 末条是 `streaming` 的 assistant 就续写，否则新开一条 `streaming` 气泡 | 守着 |
   * | `message.end` | 无 | 末条是 assistant → 覆盖文本并关掉 `streaming`；**末条不是 assistant 且文本非空 → 新开一条（不置 `streaming`）**；末条不是 assistant 且文本为空 → 什么都不做 | 现状（「新开一条」这半句没有专测） |
   * | `tool.start` | 无 | `toolCallId` 缺失时 id 退化成 `tool-${seq}`；**命中已有同 id 的卡就地更新，不重复入栈**（无游标回放时条目已画过一张） | 守着（无游标回放：工具卡恰一张） |
   * | `tool.end` | 栈上有可匹配的 `tool.start` | 有 `toolCallId` 按 id 找并更新**全部**匹配的卡；没有时按 `name` + `running` 从尾部反向找最近一张；找不到就丢弃，不凭空造卡 | 现状（反向匹配无专测） |
   * | `error` | 无 | 写 `error`：流里的错误就是这一轮的错误 | 守着 |
   * | `item.appended` | 无 | 只当「有条目落库」的通知（载荷没有正文）：`seq` 不大于已投影的最大 `seq` 时直接丢（重连重发），否则排一次微任务合并的增量补读 | 守着（连来 3 条只拉 1 次） |
   * | `run.end` | 无 | 见下方五步 | 见各步标注 |
   *
   * `run.end` 的四步：
   *
   * 1. `sawRunEnd = true`：它是「流正常收口」的唯一证据，`start()` 事后靠它区分「读完」与「提前断」—— **守着**
   *    （`a stream that ends after run.end is a finished read, not a lost connection`）；`markStreamLost` 里那条
   *    `authoritative` 早退答的是另一个问题（是否已有权威结论），今天不可达、按契约保留，见 `run/terminal.ts`；
   * 2. 补 `answer` 气泡：只在还没有任何非空 assistant 文本时补，否则会与 `message.end` 重复 —— 守着；
   * 3. `eventTerminal = payload.status` + 条件 `markProvisional`（仅当还没有权威结论）：先给事件视图供渲染，
   *    权威性留给校正 —— 守着；
   * 4. `status = 'verifying'` **先于**发校正：校正读库时观察到的必须是 `verifying`，否则界面会把「已收口但未定论」
   *    的中间态当成 `streaming` —— **守着**（`run.end` 落 `verifying` 早于 `getRun` 被调用那条用例）。
   */
  function handleEvent(event: SseEnvelope, myGeneration: number, expectedRunId: string): void {
    if (myGeneration !== run.generation || event.runId !== expectedRunId) return

    // 记游标：切走会 `abortActive()` 断流，但「这个会话读到第几条」必须留下来，
    // 切回来的 `restoreConversation(id, { resume: true })` 就靠它从断点续订。
    // `run.start` 到达时 `conversationId` 可能还是空的（它正是那条事件带来的），那几帧不记即可：
    // 会话一旦定下来，后面的帧都会记。
    const cursorConversation = conversationId.value
    if (cursorConversation !== undefined && typeof event.seq === 'number') rememberCursor(cursorConversation, expectedRunId, event.seq)

    // 气泡 id 带上代际：消息现在**跨轮累积**（多轮），两轮里同一个 `seq` 会被拼成同一个 id，
    // 面板的 `v-for :key` 就会把两条气泡当成一条。代际每轮必变（`start()` 里的 `abortActive()`），
    // 拼上它即唯一，且同一轮内仍然稳定。
    const assistantId = `assistant-${myGeneration}-${event.seq}`

    switch (event.type) {
      case 'run.start': {
        // 会话 id 的真源是服务端，而且**只有服务端说过才算数**：载荷带 `conversationId` 就是这一轮所在的
        // 会话，**没有这个键**就是「这一轮不属于任何会话」（服务端不再拿 `runId` 顶替它）。
        // 所以这里原样赋值一次，既不用 `runId` 凑，也不把旧值留着——留着会让界面把一个独立的单轮
        // 显示成上一轮的续写。代与 runId 守卫已在本函数开头判过（见上方顺序契约表），这里不重复。
        conversationId.value = (event.payload as RunStartPayload).conversationId
        return
      }
      case 'message.delta': {
        const { text } = event.payload as MessageDeltaPayload
        if (typeof text !== 'string' || text.length === 0) return

        const last = messages.value[messages.value.length - 1]
        if (last?.role === 'assistant' && last.streaming) last.text += text
        else {
          // 实时气泡也带轮次归属：面板要把「过程块 → 答复」按 `runId` 归组，流式阶段就得知道它属于哪一轮。
          // `seq` 不给——条目还没落库，落库后由增量补读认领这条本地气泡并补上源序。
          messages.value.push({ id: assistantId, role: 'assistant', text, streaming: true, runId: expectedRunId })
        }
        return
      }
      case 'message.end': {
        const payload = event.payload as MessageDeltaPayload
        const last = messages.value[messages.value.length - 1]
        if (last?.role === 'assistant') {
          if (typeof payload.text === 'string' && payload.text.length > 0) last.text = payload.text
          last.streaming = false
        } else if (typeof payload.text === 'string' && payload.text.length > 0) {
          messages.value.push({ id: assistantId, role: 'assistant', text: payload.text, runId: expectedRunId })
        }
        return
      }
      case 'tool.start': {
        const payload = event.payload as ToolStartPayload
        const id = payload.toolCallId ?? `tool-${event.seq}`
        // `cursors` 为空时（刷新页面 / 新标签页打开一个正在跑的会话）`attachRun` 从事件头回放：
        // 条目投影已经把这张卡画出来了，再 push 一张同 id 的卡就会画成两张，而 `tool.end`
        // 只认第一张——第二张永远停在「运行中」。命中已有同 id 的卡就**就地更新**它
        // （字段语义与首次收到时一致），绝不重复入栈。
        const index = tools.value.findIndex((item) => item.id === id)
        if (index >= 0) {
          // 结局属于 `tool.end`：回放按顺序照样会收到它，所以这里不把一张已有结局的卡
          // （条目先给了 ok / error）改回「运行中」——连接再断也不该把结论丢掉。
          tools.value[index] = {
            ...tools.value[index]!,
            toolCallId: payload.toolCallId,
            name: payload.toolName,
            kind: payload.kind,
            argsSummary: payload.argsSummary,
          }
          return
        }
        tools.value.push({
          id,
          toolCallId: payload.toolCallId,
          name: payload.toolName,
          kind: payload.kind,
          status: 'running',
          argsSummary: payload.argsSummary,
          // 实时建的卡只有事件来源：归属就是这一轮，源序取信封的 `seq`。
          // `createdAtMs` 不给——事件没有落库时间，面板实时阶段用本地时钟。
          runId: expectedRunId,
          seq: event.seq,
        })
        return
      }
      case 'tool.end': {
        const payload = event.payload as ToolEndPayload
        // 按 id 找到**全部**匹配的卡：去重之后通常只有一张，但历史遗留的重复卡也要一起收口，
        // 否则漏掉的那张会永远画成「运行中」。
        const targets: LodestarToolState[] = payload.toolCallId
          ? tools.value.filter((item) => item.toolCallId === payload.toolCallId || item.id === payload.toolCallId)
          : []
        if (payload.toolCallId === undefined) {
          // 没有调用 id 时退化成「按 `name` + `running` 从尾部反向找最近一张」；找不到就丢弃，不凭空造卡。
          const fallback = [...tools.value].reverse().find((item) => item.name === payload.toolName && item.status === 'running')
          if (fallback !== undefined) targets.push(fallback)
        }
        if (targets.length === 0) return
        for (const tool of targets) {
          tool.status = payload.ok ? 'ok' : 'error'
          tool.elapsedMs = payload.elapsedMs
          // 线上契约本来就有这两个字段（`ToolEndPayload`），此前只投影了一半：
          // 消费方拿不到失败码，只好自己在事件回调里抄一份影子状态（`onEvent` 逃生舱已删）。
          if (payload.code !== undefined) tool.code = payload.code
          // 没等过确认时**不出现**（不是 0）：`0` 是「问过、没人等」，缺省是「不知道」。
          if (payload.waitMs !== undefined && payload.waitMs > 0) tool.waitMs = payload.waitMs
          // 图表原样引用（已是有界投影），不深拷贝：抄一份会让同一张图在内存里存两份。
          if (payload.chart !== undefined) tool.chart = payload.chart
          // 缺参清单只在 `payload.missing` 是**非空数组**时写入；空数组、非数组、缺键都当「没缺」，
          // 并把同一张卡上可能残留的旧值摘掉（先失败报缺参、随后一条成功 `tool.end` → 不再有该键）。
          const missing = Array.isArray(payload.missing) ? payload.missing.filter((name): name is string => typeof name === 'string') : []
          if (missing.length > 0) tool.missing = missing
          else delete tool.missing
        }
        return
      }
      case 'ui.navigate': {
        // 回调跑在 `onEvent` 里，而 `onEvent` 在事件解析循环内：它一抛错，这一轮剩余事件
        // 全丢（用户看到失败，服务端还在按计划执行）。跳转失败是消费方的事，不是流的事，
        // 所以这里吞掉异常、不改状态、不写 `error`——同 `2843696` 对通知回调的处理。
        try {
          options.onNavigate?.(event.payload as UiNavigatePayload)
        } catch {
          // 有意静默：回调抛错不影响事件流的收口与终态校正。
        }
        return
      }
      case 'error': {
        const payload = event.payload as { code?: string; message?: string }
        error.value = { code: payload.code, message: payload.message ?? '任务执行失败' }
        return
      }
      case 'run.end': {
        const payload = event.payload as RunEndPayload
        run.sawRunEnd = true
        // 判「本轮」：多轮之后会话里总有更早的 assistant，按会话判会恒假，某一个 delta 全丢的轮次
        // 就再也补不出答复。本轮已经有气泡（流里的，或已被条目认领的）就不再补一条。
        const answeredThisRound = messages.value.some(
          (message) => message.role === 'assistant' && (message.id.startsWith(`assistant-${myGeneration}-`) || message.text === payload.answer)
        )
        if (payload.answer && !answeredThisRound) {
          messages.value.push({ id: assistantId, role: 'assistant', text: payload.answer })
        }
        run.eventTerminal = payload.status
        // 缺参只有 `needsInput === true` 才算数；缺键、`false` 都写回 `undefined`（不让上一轮的值留下）。
        // 它只喂临时终态——权威终态读库记录的 `run.needsInput`，与这里无关。
        run.eventNeedsInput = payload.needsInput === true
        // 展示不等校正：先给事件视图，权威性由随后的读取补齐。
        if (terminal.value?.authoritative !== true) markProvisional(payload.status, 'read-in-flight')
        // 事件流只说「结束了」，不说「成功还是失败」：status 落 Verifying（服务端 #finalizeRun 的真实相位），
        // 终态一律由权威校正 finalize（decision 26）。收口消息流但不动 status。
        status.value = 'verifying'
        for (const message of messages.value) message.streaming = false
        if (run.reconcileInFlight === undefined && terminal.value?.authoritative !== true) startReconcile(myGeneration, expectedRunId, payload.status)
        // 收口后补一次条目同步：这一轮落库的 assistant 消息与工具结局以条目为准，
        // 而流里只投影了一部分（尤其 `tool.end` 之外的结局）。**无条件**补读：首读失败过的会话
        // `itemsLoaded` 仍是 false，若在这里也跳过，这一轮就再也没有第二次读——审批入口永远不出现。
        // 补读本身是 merge（见 `syncItems`），不会覆盖屏上的流式结果。
        scheduleItemsSync()
        return
      }
      case 'item.appended': {
        const appended = event.payload as ItemAppendedPayload
        // 只是「有新条目」的通知：载荷只有 id / seq / type / role，**没有正文**，解析它拼不出消息。
        // 已经投影过的条目（重连补发的同一帧）不必再拉一次。
        if (run.itemsSeq !== undefined && appended.seq <= run.itemsSeq) return
        // 一轮里会连来好几条：合并到一次微任务，只补读一次。
        scheduleItemsSync()
        return
      }
      default:
        return
    }
  }

  async function start(input: string, startOptions?: StartRunOptions): Promise<void> {
    const text = input.trim()
    if (text.length === 0) return

    // 文本不同就作废：留着一个别的句子的键，下次比对必然失败，只会白白带着它跨轮。
    const replayKey = run.replayableSubmission?.text === text ? run.replayableSubmission.key : undefined
    if (replayKey === undefined) run.replayableSubmission = undefined

    // 同一会话同时只许一条在跑的 run（服务端 409 `conversation_busy`）。上一轮若还在流式，
    // 这里必须**显式取消**它：只 abort 本地订阅的话，服务端那一轮照跑照计费，而这一句必然撞 409。
    // 创建阶段（还没有 runId）不取消：那个请求可能已到服务端，由提交键认领（见 `replayableSubmission`）。
    const previousRunId = runId.value
    if (status.value === 'streaming' && previousRunId !== undefined) {
      void client.cancelRun(previousRunId).catch(() => {
        // 取消失败不挡新提交：服务端若已收口，这一句会正常开一轮；若仍占着会话，409 会说明原因。
      })
    }
    const myGeneration = abortActive()
    run.latestStart += 1
    const myStart = run.latestStart
    // 会话 id 与清单同层：这一次提交的正文，首发与重试共用同一份。
    //
    // 三级优先：调用方显式给了就用它（切会话是明确意图，哪怕与当前会话不同）；没给就续在**当前会话**里
    // （`run.start` 拿到的那个）——不续的话，面板在会话 A 里连发第二句会变成一次独立提交，
    // 用户看到的是「同一个对话里的第二句丢了上下文」。当前也没有会话时才不带这个键（一轮一跑，同 0.2.0）。
    // 不粘住一个常量：会话可切换，粘住会留下脏值（切到别的会话后还往旧 id 里发）。
    const targetConversationId = startOptions?.conversationId ?? conversationId.value
    // 切到别的会话＝换一段历史：会话级字段（`messages` / `itemsSeq` / `itemsLoaded`）必须一起清。
    // 只复位轮级会留下「旧会话的消息 + 新会话的输入」混屏，而且旧游标会把新会话里 `seq` 更小的条目
    // 当成重连重发丢掉，那个会话的历史就再也补不回来。
    const switchesConversation = targetConversationId !== undefined && targetConversationId !== conversationId.value
    if (switchesConversation) run.resetConversation()
    else run.resetState()
    status.value = 'creating'
    // 用户气泡的 id 用轮次序号而不是时间戳：多轮累积之后两轮的 id 必须不同，
    // 而 `latestStart` 就是「这是第几轮」，比同毫秒内的 `Date.now()` 更强。
    messages.value.push({ id: `user-${run.latestStart}`, role: 'user', text })
    run.controller = new AbortController()
    const signal = run.controller.signal

    // 同步生成：`sending` 的守卫靠 `status === 'creating'`，这里不能插入 await。
    const idempotencyKey = replayKey ?? newIdempotencyKey()
    const startedAt = Date.now()
    const remainingBudget = (): number => CREATE_RUN_BUDGET_MS - (Date.now() - startedAt)
    // 清单是这一次提交的正文数据：调用时给什么就发什么，第一发与重试共用同一份。
    const routes = startOptions?.routes
    const routeOption = routes === undefined ? {} : { routes }
    const conversationOption = targetConversationId === undefined ? {} : { conversationId: targetConversationId }
    /**
     * 本代是否已经拿到自己的 runId。
     *
     * 判它而不是 `runId.value`：`runId` 是共享状态，快速重发时新的一轮会先把它填上，
     * 于是这一支读到的「有 runId」其实是别人的——探测就不会发，停止也失去落点。
     */
    let established = false

    try {
      let created: Awaited<ReturnType<LodestarClient['createRun']>>
      try {
        created = await client.createRun(text, { idempotencyKey, timeoutMs: remainingBudget(), signal, ...routeOption, ...conversationOption })
      } catch (caught) {
        // 只在「没有任何 HTTP 响应」且这一轮还活着、预算还有剩时重试一次，键不变。
        // 一轮作废的唯一入口是 `abortActive()`，它必定 abort 这个 signal（generation 同步前进），
        // 所以这里只判 signal：判据只留一个，删掉它就必须有用例变红。
        const remaining = remainingBudget()
        if (!withoutResponse(caught) || signal.aborted || remaining < CREATE_RUN_RETRY_FLOOR_MS) throw caught
        created = await client.createRun(text, { idempotencyKey, timeoutMs: remaining, signal, ...routeOption, ...conversationOption })
      }
      if (myGeneration !== run.generation) {
        // 中止之后响应才到：run 已经在服务端落地，而这一轮没人再跟踪它。
        // 结果已知（有 runId），键的使命结束，别让它跨轮继续生效；尽力取消这个 run，
        // 不 await、也不写进 `error`——用户按下停止是明确意图，不该在界面上报错。
        run.replayableSubmission = undefined
        void client.cancelRun(created.runId).catch(() => {})
        return
      }

      // 拿到 runId 说明这一轮已经落地：键的使命结束，别让它跨轮继续生效。
      run.replayableSubmission = undefined
      established = true
      runId.value = created.runId
      status.value = 'streaming'
      await client.subscribeEvents(created.runId, {
        signal,
        onEvent: (event) => handleEvent(event, myGeneration, created.runId),
      })

      if (myGeneration !== run.generation) return
      // 流在 run.end 前结束：本地只是读不到事件了，这一轮到底成没成要问库。
      if (!run.sawRunEnd) markStreamLost(myGeneration, { code: 'STREAM_ERROR', message: '事件流在 run.end 前结束' })
      // 校正自行发射、结果落在 terminal 上：start() 的语义是「提交并开始跟踪」，
      // 不为一网络请求延长它的生命周期；需要确定结果的调用方走 reconcile()。
    } catch (caught) {
      // 这一轮已被中止时不做收尾，也不该在界面上报错：中止是用户的明确意图。
      // 但「中止」不等于「请求没到达」——没有 runId 时请求可能已经在服务端落地，
      // 所以键要留住：用户重发同一句时服务端按 (actor, key) 把既有的 run 还回来，
      // 他才能看见并取消它。这是「不留下无人认领的 run」的最后一道兜底。
      if (myGeneration !== run.generation) {
        // 中止且本代没有自己的 runId：请求可能已经在服务端落地（run 与 POST 请求解耦）。
        // 查一次（唯一调用点）：命中就取消或记下它，没命中才把键留在槽位里等重发。
        // `replayableSubmission` 的语义是「可能已到达服务端的提交」——查清了就不再是「可能」。
        // 判 `established` 而不是 `runId.value`：快速重发时新的一轮会先填上 `runId`，
        // 拿它当判据会让这一支永远跳过探测，旧 run 就此无人认领。
        if (!established) {
          const found = await recoverAfterAbort(idempotencyKey, myStart)
          if (!found) run.replayableSubmission = { text, key: idempotencyKey }
        }
        return
      }
      if (caught instanceof LodestarError && caught.code === 'ABORTED') {
        finalize('stopped')
        return
      }
      // 会话忙：这一轮**根本没开始**（没有 runId、没有事件、服务端什么都没执行）。
      // 它不是「执行失败」——落 `failed` 会让界面显示一条不存在的失败结论，而用户该做的是去处理
      // 那一轮（body 里的 `activeRunId`，或它在等审批时的 `pendingApprovalCount`），或者等它结束。
      // 故回到 `idle`（界面仍可直接再发），只把原因留在 `error` 上；也**不重试**——
      // 服务端靠部分唯一索引兜底，同一会话同一时刻只允许一轮，重试只会再撞同一个 409。
      if (caught instanceof LodestarError && caught.code === 'conversation_busy') {
        error.value = uiError(caught)
        status.value = 'idle'
        run.controller = undefined
        return
      }
      // 订阅期出错：本代已经落地（有自己的 runId），断的是「读」这一侧，结论仍然只能问库。
      // 判 `established` 而不是 `runId.value`：快速重发时后者可能已经是新的一轮的 id。
      if (established) {
        markStreamLost(myGeneration, uiError(caught))
        return
      }
      // 没拿到响应、本代也没有 runId：请求可能已经到达服务端。留住这一轮的 {text, key}，
      // 用户重发同一句时复用它，服务端按 (actor, key) 去重，把既有的那个 run 还回来。
      if (withoutResponse(caught)) run.replayableSubmission = { text, key: idempotencyKey }
      finalize('failed', uiError(caught))
    }
  }

  /**
   * 主动再校正：重连补发同一条 `run.end` 走的是同一条路径，这里供 UI 手动重试。
   *
   * 进入条件是「已收口 **或** 连接已断」：正常流式过程中不去打扰服务端，但连接断掉时
   * 已经没有 `eventTerminal` 可等，再不给一条路就等于把这一轮永远留在 `verifying`。
   */
  async function reconcile(): Promise<LodestarTerminal | undefined> {
    const targetRunId = runId.value
    if (targetRunId === undefined) return terminal.value
    if (run.eventTerminal === undefined && !run.streamLost) return terminal.value
    if (run.reconcileInFlight !== undefined) {
      await run.reconcileInFlight
      return terminal.value
    }
    if (terminal.value?.authoritative === true) return terminal.value
    await startReconcile(run.generation, targetRunId, run.eventTerminal)
    return terminal.value
  }

  function stop(): void {
    const stage = status.value
    const wasActive = stage === 'creating' || stage === 'streaming'
    const activeRunId = runId.value
    // 提交键不在这里动：它的清空条件是「结果已知」，而那要到 `start()` 的收尾分支才成立
    // （创建阶段中止时请求可能已经在服务端落地，键必须留着等下一位复用来认领那个 run）。
    abortActive()
    // 本地断流只停止订阅；服务端还需要显式取消，否则 run 会继续执行并计费。
    if (wasActive && activeRunId !== undefined) void client.cancelRun(activeRunId).catch(() => {})
    // 创建阶段中止：这时候还没有任何 run 属于这轮，界面回到空闲，不假装「停掉了一个 run」。
    if (stage === 'creating') status.value = 'idle'
    else if (wasActive) finalize('stopped')
    // `verifying` / `stopped`：run 已经结束了，缺的不是取消而是一次读取。这时候点「停止」
    // 此前是彻底的 no-op（按钮点了没反应），而它恰恰是连接断掉时唯一能手动重试的入口。
    else if (activeRunId !== undefined) void reconcile()
  }

  /**
   * 只停止 + 复位**这一轮**。会话（`messages` / `conversationId`）原样保留：见
   * `UseLodestarTaskRun.reset` 的语义说明——0.3.0 起它不再清屏。
   */
  function reset(): void {
    run.replayableSubmission = undefined
    abortActive()
    run.resetState()
    status.value = 'idle'
  }

  /**
   * 开一个新会话（只建会话，不发消息）：语义见 `UseLodestarTaskRun.newConversation`。
   *
   * 顺序是「先建、后作废」：建会话失败时这一轮还在跑，不该被牵连——宁可按原样继续，
   * 也不要为了「清屏」先把它掐了、再发现新会话没建起来（那时屏幕上既没有旧会话、也没有新会话）。
   */
  async function newConversation(): Promise<string | undefined> {
    // 建会话是一次网络往返：回来时用户可能已经在这个会话里发了一句（或切去了别处）。
    // 那种情况下会话照建，但**不接管界面**——否则刚提交的那句被清屏吞掉、在飞的一轮被 abort，
    // 而服务端的那一轮还在跑、还在计费。
    const myGeneration = run.generation
    try {
      const created = await client.createConversation()
      if (myGeneration !== run.generation) return created.conversationId
      // 建好了才作废在飞的一轮：generation 前进之后，旧流的事件与迟到的响应都写不进来。
      abortActive()
      run.resetConversation()
      conversationId.value = created.conversationId
      status.value = 'idle'
      return created.conversationId
    } catch (caught) {
      // 面板上的一次点击，不是一次可能失败的提交：不抛给调用方，也不动会话与跟踪态——
      // `conversationId` 仍是旧会话，`status` 仍是调用前的那个（在飞的一轮没有被作废）。
      error.value = uiError(caught)
      return undefined
    }
  }

  /**
   * 读**条目**重建会话（消息 + 工具卡 + 待审批），不再走 `/messages`。语义见
   * `UseLodestarTaskRun.restoreConversation`。
   *
   * 为什么不读 `/messages`：消息只是条目里的一类，工具卡、审批状态都只在条目上；两条路各读一遍
   * 会让「历史里有几个工具卡」只能靠事件流猜出来。条目一次给全，且 `id`/`seq` 与下载路径同源。
   */
  async function restoreConversation(id: string, options?: { resume?: boolean }): Promise<void> {
    // 先作废在飞的一轮：generation 前进之后，旧流的事件与迟到的响应都写不进来。
    const myGeneration = abortActive()
    // 屏上先留着原会话：读失败（会话已删 / 无权限 / 断网）时用户至少还在原处。
    // 清屏放到读成功之后——先清后读的写法会让一次失败的点击把主界面变成空白，只能刷新恢复。
    try {
      // 翻完所有页再铺：只读一页会让超过一页的会话历史被静默截断（面板看到一个说了一半的对话）。
      // 逐页累积而不是边读边 merge：中途任何一页失败都还没动屏幕，`catch` 里保留原会话即可。
      const collected: Item[] = []
      let afterSeq: number | undefined
      let nextAfter: number | null = null
      for (let pages = 0; ;) {
        const effectiveAfter = afterSeq ?? -1
        const page = await client.listConversationItems(id, {
          ...(afterSeq === undefined ? {} : { afterSeq }),
          limit: CONVERSATION_HISTORY_LIMIT,
        })
        // 迟到的响应不许写进别的会话：await 期间用户可能已经切走，或者已经又发了一句。
        // 每读一页都查：切走之后不再为别人的会话继续翻页。
        if (myGeneration !== run.generation) return
        // 只收游标之后的条目：服务端契约如此，坏响应重复给同一页时也不会把历史叠成两遍。
        for (const item of page.items) if (afterSeq === undefined || item.seq > afterSeq) collected.push(item)
        pages += 1
        nextAfter = page.nextAfter
        if (nextAfter === null) break
        // `nextAfter` 不前进 = 没有下一页（坏响应 / 原地打转）：停，不再空转。
        if (nextAfter <= effectiveAfter) break
        // 这一页没装满 ⇒ 后面没有了。`seq` 在会话内严格递增无空洞，所以「页尾 seq − 游标」就是
        // 本页**原始**条数（服务端过滤掉暂时不可见的 assistant 消息时，可见条数会少于它，
        // 但差值不受影响）。据此判断就不必再打一次空请求去换那个 `null`。
        if (nextAfter - effectiveAfter < CONVERSATION_HISTORY_LIMIT) break
        if (pages >= CONVERSATION_HISTORY_MAX_PAGES) {
          // eslint-disable-next-line no-console -- 到顶只留一条线索，不抛错也不清屏
          console.warn(`[lodestar-vue] 会话 ${id} 的历史超过 ${CONVERSATION_HISTORY_MAX_PAGES} 页，先铺已读到的 ${collected.length} 条`)
          break
        }
        afterSeq = nextAfter
      }
      run.resetConversation()
      // 游标仍走 `applyItems` 的老规矩：最后一页的 `nextAfter`，为 `null` 时回落到条目里最大的 `seq`。
      applyItems(collected, 'replace', nextAfter)
      // 恢复的是一段历史，不是一条正在跟踪的 run。三样都显式落一遍：它们是这条路径的语义，
      // 而不是「resetConversation 恰好做到了」的副作用——删掉就得靠读者去读复位实现。
      conversationId.value = id
      runId.value = undefined
      status.value = 'idle'
    } catch (caught) {
      // 切会话失败是「面板上的一次点击」，不是一次可能失败的提交：不抛给调用方，也不改跟踪态。
      if (myGeneration !== run.generation) return
      error.value = uiError(caught)
      status.value = 'idle'
      return
    }
    if (options?.resume !== true) return
    // 屏已经复原了。接下来只是「要不要接着看直播」：这一段失败**不许**把屏清掉，
    // 也不许抛——用户切回来是为了看历史，历史已经在屏幕上了。
    try {
      const detail = await client.getConversation(id)
      if (myGeneration !== run.generation) return
      const activeRunId = detail.conversation.activeRunId
      // 没有在跑的 run 是常态（会话空闲）：一次都不订阅。
      if (activeRunId === undefined) return
      await attachRun(activeRunId)
    } catch (caught) {
      if (myGeneration !== run.generation) return
      error.value = uiError(caught)
    }
  }

  onScopeDispose(() => {
    abortActive()
  })

  /**
   * 改会话标题。语义见 `UseLodestarTaskRun.renameConversation`。
   *
   * 本包没有会话列表状态（列表归面板自己管），所以这里只是把请求转发给 client，
   * 不写任何本地状态——尤其**不动** `conversationId`：改的是标题，不是「当前在哪个会话」。
   */
  async function renameConversation(conversationId: string, title: string): Promise<RenameConversationResponse | undefined> {
    try {
      return await client.renameConversation(conversationId, title)
    } catch (caught) {
      // 面板上的一次点击，不是一次可能失败的提交：不抛给调用方，与 newConversation 同规矩。
      error.value = uiError(caught)
      return undefined
    }
  }

  /**
   * 归档 / 取消归档一个会话。语义见 `UseLodestarTaskRun.archiveConversation`。
   *
   * 与 `renameConversation` 同一套规矩：只转发、不写本地状态，失败写 `error` 并返回 `undefined`。
   */
  async function archiveConversation(conversationId: string, archived: boolean): Promise<ArchiveConversationResponse | undefined> {
    try {
      return await client.archiveConversation(conversationId, archived)
    } catch (caught) {
      // 面板上的一次点击，不是一次可能失败的提交：不抛给调用方。
      error.value = uiError(caught)
      return undefined
    }
  }

  return {
    status,
    terminal,
    runId,
    conversationId,
    messages,
    tools,
    pendingApproval,
    error,
    start,
    stop,
    reset,
    newConversation,
    restoreConversation,
    attachRun,
    renameConversation,
    archiveConversation,
    decideApproval,
    reconcile,
  }
}
