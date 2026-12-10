import type { ConfirmationRequest } from '@eosway/lodestar-client/contract'
import { ref, shallowRef, type Ref, type ShallowRef } from 'vue'

import type {
  LodestarConfirmationResult,
  LodestarMessage,
  LodestarRunStatus,
  LodestarTerminal,
  LodestarTerminalStatus,
  LodestarToolState,
  LodestarUiError,
} from '../types.js'

import type { ApprovalView } from './items.js'

/**
 * 一次 run 的全部实例状态。
 *
 * 这里是**工厂**而不是模块级单例：每个 `useLodestarTaskRun()` 实例必须有自己的一份，
 * 否则两个面板会互相覆盖 `runId`、`generation` 与在飞请求。
 */
export interface RunState {
  status: Ref<LodestarRunStatus>
  terminal: ShallowRef<LodestarTerminal | undefined>
  runId: Ref<string | undefined>
  /**
   * 当前会话 id：多轮靠它把几轮串起来。
   *
   * 真源是服务端 `run.start` 事件：载荷没有 `conversationId` 这个键就表示「这一轮不属于任何会话」，
   * 此时它是 `undefined`。客户端不拿 `runId` 或别的 id 顶替——两处各算一次，就会出现
   * 「界面显示的会话」和「库里那一轮」不是同一个。
   */
  conversationId: Ref<string | undefined>
  messages: Ref<LodestarMessage[]>
  tools: Ref<LodestarToolState[]>
  /**
   * 会话里最早一张还在等人的工具调用（条目投影出来的，不是确认卡）。
   *
   * 它属于**会话**：切走会话要清（`resetConversation`），新一轮 `start()` 不清——同一会话里
   * 上一轮留下的审批还在库里等人，清掉只会让界面失去入口。它由 `projectItems` 写入，
   * 由 `decideApproval` 收口；不按本地时钟改（到期是服务端 sweeper 的事）。
   */
  pendingApproval: ShallowRef<ApprovalView | null>
  /**
   * 已经投影进 UI 的最大条目 `seq`（`undefined` = 还没投影过任何条目）。
   *
   * 增量同步的游标：拿它当 `afterSeq` 只读「比手上更新的」条目，不重复读整页。
   * 它属于会话，与 `messages` 同级复位。
   */
  itemsSeq: number | undefined
  /** 是否已经从条目投影过这个会话（恢复或增量同步都算）。没投影过的会话不补同步。 */
  itemsLoaded: boolean
  error: ShallowRef<LodestarUiError | undefined>
  pendingConfirmation: ShallowRef<ConfirmationRequest | null>
  confirmationResult: ShallowRef<LodestarConfirmationResult | undefined>
  confirmationRemainingMs: ShallowRef<number | null>
  confirmationTimer: ReturnType<typeof setInterval> | undefined
  confirmationInFlight: { confirmationId: string; promise: Promise<LodestarConfirmationResult | undefined> } | undefined
  errorConfirmationId: string | undefined
  controller: AbortController | undefined
  generation: number
  latestStart: number
  sawRunEnd: boolean
  eventTerminal: LodestarTerminalStatus | undefined
  streamLost: boolean
  reconcileInFlight: Promise<void> | undefined
  replayableSubmission: { text: string; key: string } | undefined
  stopConfirmationTimer(): void
  /**
   * 清掉待确认项与它的倒计时。
   *
   * 判定「这一轮确认已经过去」只靠事件流，不看本地是否提交过：用户可能在别的标签页确认、
   * 也可能提交失败后服务端照样推进。留着不清会让弹窗在结论已定后还挂着。
   *
   * 这里放唯一一份实现：`resetState()` 复位的是同一组字段，两处各写一份的结果就是
   * `46a82d1` 那个缺陷——复位点了，倒计时没跟着清。
   */
  clearPendingConfirmation(): void
  /**
   * **每轮**复位：`start()` 用。
   *
   * 这一轮的字段（`status` / 终态 / 待确认 / 倒计时 / `controller` / `replayableSubmission` / `tools`）
   * 归它；**`messages` 不归它**——会话里的问答要跨轮累积，每轮清屏等于把多轮退化成单轮。
   */
  resetState(): void
  /**
   * **会话**复位：切到另一个会话时用。
   *
   * 会话自己的东西（`messages` / `conversationId`）归它；这一轮的字段借 `resetState()` 收干净，
   * 不在这里抄第二份——两处各写一份的结果就是 `46a82d1` 那个缺陷（复位点了，倒计时没跟着清）。
   */
  resetConversation(): void
}

export function createRunState(): RunState {
  const state: RunState = {
    status: ref<LodestarRunStatus>('idle'),
    terminal: shallowRef<LodestarTerminal>(),
    runId: ref<string>(),
    conversationId: ref<string>(),
    messages: ref<LodestarMessage[]>([]),
    tools: ref<LodestarToolState[]>([]),
    pendingApproval: shallowRef<ApprovalView | null>(null),
    itemsSeq: undefined,
    itemsLoaded: false,
    error: shallowRef<LodestarUiError>(),
    /** 待确认请求：原样承载事件载荷，不在本包脱敏或拼摘要。 */
    pendingConfirmation: shallowRef<ConfirmationRequest | null>(null),
    confirmationResult: shallowRef<LodestarConfirmationResult>(),
    /**
     * 剩余毫秒，**纯展示**：到 0 就停在 0，不清挂起项、不写结论、不调接口。
     * `expiresAt` 缺失或解析失败时为 `null`（界面自行决定不显示倒计时）。
     */
    confirmationRemainingMs: shallowRef<number | null>(null),
    confirmationTimer: undefined,
    /**
     * 同一 `confirmationId` 的在飞提交。
     *
     * 连点两次必须是**一次** POST：第二次请求到得晚，服务端会回 409 `confirmation_already_decided`，
     * 于是第一次真实结果被改写成 `already-decided`——自己抹掉自己的结论。
     * 后续调用直接复用这个 promise，不再发请求。
     */
    confirmationInFlight: undefined,
    /**
     * 当前 `error` 归属哪条确认（提交/校验失败才有）。
     *
     * `confirmation.required` 到达时只清「不属于这张新卡」的旧错误：上一轮的 `STREAM_ERROR` 该消失，
     * 而当前卡自己的报错不该被同一张卡的重发抹掉。
     */
    errorConfirmationId: undefined,
    controller: undefined,
    generation: 0,
    /**
     * 已经发起过几轮 `start()`。
     *
     * 与 `generation` 的区别：`generation` 在**中止**时也会前进（`abortActive()` 就做这件事），
     * 所以「`myGeneration !== generation`」只说明「这一轮被中止了」，分不出「用户又发了下一句」。
     * 探测回来时要判的正是后者：新的一轮已经开始，本代不得再写 `runId`。
     */
    latestStart: 0,
    sawRunEnd: false,
    /** 事件流给出的终态；校正与再校正都以它为「事件视图」。连接断掉时它可能始终缺位。 */
    eventTerminal: undefined,
    /**
     * 事件流提前断了（没收到 `run.end`，或订阅抛错）。
     *
     * 它只表示「本地不再有事件可读」，不是结论：结论仍然只能由权威校正给。
     * 存在的意义是给 `reconcile()` 一个显式的进入条件——否则没有 `run.end` 时
     * `eventTerminal` 一直缺位，校正永远发不出去。
     */
    streamLost: false,
    /** 在飞的校正请求；同一时刻最多一个，避免补发把请求叠起来。 */
    reconcileInFlight: undefined,
    /**
     * 上一次「请求可能已到达服务端、但本地始终没拿到结果」的提交。
     *
     * 服务端按 `(actor, idempotency-key)` 去重、**不比对 body**，所以丢掉键的代价是同一个句子变成第二个 run
     * （第一次可能已经写了）；反过来，文本不同却复用键，会把旧 run 当成新提交返回。故复用条件是：
     * 「上一轮无响应失败」且「文本完全相同」。清空时机是「**结果已知**」：拿到 runId（run 已经落地，
     * 要么继续跟踪、要么被 cancelRun 兜住），或根本没有请求在飞（还没开始、或早已收口）；
     * **用户中止本身不算结果已知**——创建阶段中止时请求可能已经到达服务端，键必须留着。
     */
    replayableSubmission: undefined,
    stopConfirmationTimer,
    clearPendingConfirmation,
    resetState,
    resetConversation,
  }

  /**
   * 停掉倒计时。没有守卫：`clearInterval(undefined)` 是 no-op，字段再赋一次 `undefined` 也还是它，
   * 所以「先判有没有表」这条分支无论真假都不改变任何观察结果——留着只会让读者以为有两条路径。
   */
  function stopConfirmationTimer(): void {
    clearInterval(state.confirmationTimer)
    state.confirmationTimer = undefined
  }

  function clearPendingConfirmation(): void {
    state.pendingConfirmation.value = null
    stopConfirmationTimer()
    state.confirmationRemainingMs.value = null
  }

  function resetState(): void {
    state.runId.value = undefined
    // `messages` 不在这里清：它是**会话**的，不是这一轮的（见 `resetConversation`）。
    state.tools.value = []
    state.error.value = undefined
    state.terminal.value = undefined
    state.pendingConfirmation.value = null
    state.confirmationResult.value = undefined
    // 剩余毫秒是「那一张卡」的展示值：卡没了它就必然过期，留着会让下一轮带着旧数字起算。
    state.confirmationRemainingMs.value = null
    stopConfirmationTimer()
    state.confirmationInFlight = undefined
    state.errorConfirmationId = undefined
    state.eventTerminal = undefined
    state.status.value = 'idle'
    state.controller = undefined
    state.replayableSubmission = undefined
    state.reconcileInFlight = undefined
    state.sawRunEnd = false
    state.streamLost = false
  }

  /**
   * 会话复位。先 `resetState()` 收掉「这一轮」的字段（含 `tools`——工具卡属于某一轮的执行），
   * 再清本会话自己的两样：`messages` 与 `conversationId`。
   *
   * 顺序有意义：反过来先清会话字段、后复位这一轮，中间那一步若抛错就留下「消息没了、状态还在」的半截态。
   */
  function resetConversation(): void {
    resetState()
    state.messages.value = []
    state.conversationId.value = undefined
    // 条目投影的三样都属于会话：换会话之后它们描述的是上一个会话，留着会画成「新会话里也有这些卡」。
    state.pendingApproval.value = null
    state.itemsSeq = undefined
    state.itemsLoaded = false
  }

  return state
}
