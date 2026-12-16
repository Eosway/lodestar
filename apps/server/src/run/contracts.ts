import type { ErrorCode, RunEndStatus, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'

import type { RunEventRecord, RunRecord, RunStore } from '../store/index.js'
import type { RunHubLogger } from '../logging.js'

export type RunTask = (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal) => Promise<void>

export interface RunStartOptions {
  /** 墙钟上限；缺省或非正数表示不限制。 */
  readonly timeoutMs?: number
  /** 提交层幂等键；同 owner 下唯一。 */
  readonly idempotencyKey?: string
  /**
   * 这一轮所属的会话；缺省即独立提交（`runs.conversation_id` 落 `NULL`）。
   *
   * 带上它就同时承诺两件事：库里那一轮挂在该会话下（部分唯一索引保证同会话不会同时有两轮），
   * 以及终态后往会话历史里补两条消息（用户的输入 + 这一轮的答复）。
   */
  readonly conversationId?: string
  /**
   * 这一轮是「人对某条待批调用拍了板」触发的：指向那条 `function_call` 条目。
   *
   * 有它就意味着**没有新的用户输入**：`hub.start` 因此不写 user message 条目，
   * 模型看到的下一句是那次调用的结果，而不是一句新问题。
   */
  readonly triggerItemId?: string
  /** 被这次裁决打断的那一轮；写进 `runs.previous_run_id`，因果一次查询就能串起来。 */
  readonly previousRunId?: string
  /**
   * 这一轮的行**已经由调用方写过**（审批那条路：裁决与建 run 在同一事务里落地）。
   *
   * 只有这一种情况会置真：不置真时 `start` 必须自己 `store.create`，否则库里根本没有这一轮；
   * 置真时再建一次只会撞主键（`run 已存在：<id>`）。
   */
  readonly rowCreated?: boolean
}

export type CancelOutcome = 'accepted' | 'not_found' | 'finished'

/**
 * run.end 载荷里的终态；它只是即时视图，库里的 `runs.status` 才是权威终态。
 *
 * 词表不在这里：它由 spec 的 `RUN_END_STATUSES` 推导（`events.ts:122`）。本地再写一份
 * 就是第二个真相——曾经本地只有三个值（没有 `expired`），而 vue 与 spec 有四个，
 * 于是 `run.end{expired}` 会被静默当成「完成」。
 */
export type { RunEndStatus }

export interface RunOwner {
  readonly id: string
  readonly name?: string
}

/** 事件的草稿：`seq` 由 `#run` 里的 emit 唯一分配，调用方不该也知道怎么编号。 */
export type RunEventDraft = Omit<SseEnvelope, 'seq'>

export interface RunState {
  readonly id: string
  /** 所属会话；缺省表示独立提交，不给会话写历史。 */
  readonly conversationId?: string
  readonly owner: RunOwner
  readonly events: SseEnvelope[]
  readonly listeners: Set<(event: SseEnvelope) => void>
  readonly endListeners: Set<() => void>
  readonly controller: AbortController
  status: TaskStatus
  /** 本次中止的来由：只有 run 级两个入口（人取消、墙钟超时）会写它。 */
  stopReason?: 'cancelled' | 'timeout'
  /** 已发出的 run.end 终态（即时视图）；取消不得改写它。 */
  runEndStatus?: RunEndStatus
  /**
   * `run.end` 载荷里带 `needsInput: true`（这一轮是「缺必填参数、等用户补字段」收的口）。
   *
   * 只用来在 `#finish` 把它交给 `store.finalize` 落库：即时视图里的信号刷新一下就没了，
   * 面板要靠 `GET /runs/:id` 的 `needsInput` 才能把这一轮说成「等你补字段」。
   */
  needsInput?: boolean
  /**
   * 已生成但还没广播出去的 `run.end`。
   *
   * 订阅者看到 `run.end` 就会去读这一轮的历史，所以那一帧要压到终态与两条消息都写完之后
   * 才放行（`releaseTerminalEvent`）：它是「可以读了」的信号，不是「即将结束」的预告。
   */
  terminalEvent?: SseEnvelope
  /**
   * 这一轮的 assistant 条目是否已经写进 `items`。**置位与否不看成败**——
   * 条目是这一轮的可读副本，只写一次；写失败就是少一句，不在兜底路径里补。
   */
  itemsRecorded?: boolean
  /**
   * 本轮是「到确认处挂起」结束的：工具没执行，条目里留了一条 `pending` 的 `function_call`。
   *
   * 它的用途有两处，都在别处读：`#run` 的 emit 包装据此丢掉 `tool.end`（那次调用
   * 一次都没跑，发「工具结束」会让客户端以为它跑完了），收口则由 `terminal.ts` 的
   * `approval_pending` 一支读成 **completed**。
   *
   * 它**不写 `stopReason`**：那张表记的是「谁中止了任务」，而挂起不是中止，是这一轮
   * 正常停下等人——写进去就会在收口时被读成 Cancelled。
   */
  approvalSuspended?: boolean
  /**
   * 已挂起的调用 id：这一对 `tool.start`/`tool.end` 整对不发给客户端。
   *
   * 记 id 而不是只看 `approvalSuspended`，是因为一个 run 里可能已经跑过别的工具：
   * 只按那个布尔滤，会把挂起之前那些**真的跑过**的调用的帧一起吞掉。
   */
  suspendedCalls?: Set<string>
  /**
   * 压着还没发的 `tool.start`：键是调用 id。
   *
   * 挂不挂起只有走到工具执行里才知道（`approvalRequesterFor`），而 pi 的 `tool_start`
   * 比那更早——只要这个工具**可能**要确认，它的开始帧就先压在这里，等这次调用的结局：
   * 真挂起了就整对丢掉，跑下去了就与 `tool.end` 一起补发（相对顺序不变）。
   */
  heldStarts?: Map<string, RunEventDraft>
  /** 收口只执行一次。 */
  finalizing?: Promise<void>
  /** 本次收口要写的目标终态，供写入失败时定位与兜底。 */
  terminalTarget?: TaskStatus
  /**
   * 这一轮发过的那条 `error` 事件里的码（首个为准）。
   *
   * 为什么要在 Hub 里记下来：终态落库用的 `#failureCode` 只看得见**工具调用**的失败码，
   * 而「上游模型挂了」这类失败没有任何一次工具调用可看——不把它接过来，一次上游 401
   * 在库里就只是 `Failed/INTERNAL`，运维分不清是凭据错还是我们自己崩了。
   */
  errorCode?: ErrorCode
  eventWrites: Promise<void>
  writeError?: unknown
  /**
   * 墙钟剩余预算（毫秒）；`undefined` 表示不限时。
   *
   * 等待人工确认期间暂停并扣减：人看卡片的时间不该算进 run 的执行预算，
   * 否则闸门会在用户还没看完时就把这次调用判成超时。
   */
  budgetMs?: number
  /** 本段墙钟的截止时刻；暂停后清空。 */
  deadline?: number
  /** 当前墙钟定时器；暂停后清空。 */
  timer?: ReturnType<typeof setTimeout>
  /** `#run` 里那唯一的 emit 闭包：让类方法（如 `#expirePending`）也能发事件，而不是另开一条通道。 */
  emit?: (draft: RunEventDraft) => void
  finished: Promise<void>
  done: boolean
}

export interface RunSubscription {
  readonly replay: readonly SseEnvelope[]
  readonly done: boolean
  attach(onEvent: (event: SseEnvelope) => void, onEnd: () => void): void
  unsubscribe(): void
}

/**
 * 日志能力本身定义在 `logging.ts`（基础设施侧）；这里只做转出，方便模块内一次 import 拿到。
 */
export type { RunHubLogger }

export interface RunHubOptions {
  readonly store: RunStore
  /** 终态写入失败等异常的上报出口；缺省不记录。 */
  readonly logger?: RunHubLogger
  /**
   * 这个工具是不是「可能要被批」：交给装配方回答，Hub 不认识工具清单。
   *
   * 只为了一件事：这类工具的 `tool.start` 要先压着，等知道它到底挂没挂起再决定发不发。
   * 缺省当作「都不要批」——不压任何帧，行为与加这个能力之前完全一致。
   */
  readonly requiresApproval?: (toolName: string) => boolean
}

/**
 * 拆分后各子模块拿到的句柄：它们不是类的私有字段，而是 Hub 构造时交出的同一份可变状态
 * （`runs` 是同一个 Map）加三个转发回调。这样子模块能互相调用，类里不必把私有实现变成公开方法。
 */
export interface RunHubContext {
  readonly store: RunStore
  readonly logger: RunHubLogger | undefined
  readonly runs: Map<string, RunState>
  /** 状态迁移。 */
  transition(runId: string, to: TaskStatus, patch?: Parameters<RunStore['updateStatus']>[2]): Promise<void>
  /** 墙钟恢复。 */
  resumeTimeout(state: RunState): void
}

export type { RunEventRecord, RunRecord }
