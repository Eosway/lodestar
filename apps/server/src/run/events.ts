import { isTerminal, RUN_END_STATUSES } from '@eosway/lodestar-spec'
import type { ErrorCode, SseEnvelope } from '@eosway/lodestar-spec'

import type { RunEventRecord, RunStore } from '../store/index.js'
import type { RunEndStatus, RunEventDraft, RunHubContext, RunState, RunSubscription } from './contracts.js'

/** 序列化：库里的事件记录 → SSE 帧。 */
export function toEnvelope(record: RunEventRecord): SseEnvelope {
  return {
    v: 1,
    seq: record.seq,
    runId: record.runId,
    type: record.type,
    at: record.at,
    payload: record.payload,
  }
}

/**
 * `toEnvelope` 的逆：把内存缓冲里的 SSE 帧压回持久化记录形状。
 *
 * 逐字段显式搬运、不用对象展开，避免 `v` 混进历史端点；历史与 SSE 两条路径
 * 因此拿到同一种记录形状（`RunEventRecord` 由 `SseEnvelope` 派生）。
 */
export function toRecord(envelope: SseEnvelope): RunEventRecord {
  return {
    runId: envelope.runId,
    seq: envelope.seq,
    type: envelope.type,
    at: envelope.at,
    payload: envelope.payload,
  }
}

/**
 * 把一帧排队落库：保持 `eventWrites` 串行，写失败只记进 `state.writeError`。
 *
 * 与 `state.events.push` 分开放：那一处 push 与 `seq` 分配必须留在同一个函数里，
 * 否则「序号唯一分配」就散了（`run_events` 主键是 `(run_id, seq)`）。
 */
export function queueEventWrite(store: RunStore, state: RunState, envelope: SseEnvelope): void {
  state.eventWrites = state.eventWrites.then(async () => {
    try {
      await store.appendEvent({
        runId: envelope.runId,
        seq: envelope.seq,
        type: envelope.type,
        at: envelope.at,
        payload: envelope.payload,
      })
    } catch (error) {
      state.writeError = error
    }
  })
}

/** 广播给当前订阅者；单个连接异常只把自己摘掉，不阻断其他人。 */
export function broadcast(state: RunState, envelope: SseEnvelope): void {
  for (const listener of [...state.listeners]) {
    try {
      listener(envelope)
    } catch {
      state.listeners.delete(listener)
    }
  }
}

/**
 * 读本进程内存里的历史事件；返回 `undefined` 表示该 run 不在本进程，调用方应读库。
 *
 * 「读内存还是读库」这个判据**只**在这里，调用方不要自己查 `has()`：
 * 内存缓冲是库的超集（`emit` 先入缓冲再排队落库），且 run 从 `#runs` 消失发生在
 * `eventWrites` 与终态写入之后，所以读内存既不会漏事件，也不会与库交接出空隙。
 *
 * 多实例部署时别的进程的活跃 run 会走读库那条路，此时存在落库滞后；第一阶段单实例。
 */
export function readHistory(runs: ReadonlyMap<string, RunState>, runId: string, afterSeq = 0, limit?: number): readonly RunEventRecord[] | undefined {
  const state = runs.get(runId)
  if (state === undefined) return undefined

  const items = state.events
    .filter((event) => event.seq > afterSeq)
    .sort((left, right) => left.seq - right.seq)
    .map(toRecord)

  return limit === undefined ? items : items.slice(0, Math.max(0, limit))
}

/**
 * 这一帧是否正是被压住、还没放行的 `run.end`。
 *
 * 首帧回放必须和 `attach` 的补发走同一个判据：`run.end` 压着的意义就是「看到它 ⇒ 这一轮已可读」，
 * 提前从 `replay` 里漏出去，`Last-Event-ID` 重连的客户端就会先看到终点、再读到一个空历史。
 */
function isDeferredTerminal(state: RunState, event: SseEnvelope): boolean {
  return state.terminalEvent !== undefined && event.seq === state.terminalEvent.seq
}

/** 订阅一个 run：内存里在飞的先回放再挂监听，已结束或不在本进程的直接读库回放。 */
export async function subscribe(ctx: RunHubContext, runId: string, viewerId: string, afterSeq = 0): Promise<RunSubscription | undefined> {
  const run = await ctx.store.get(runId)
  if (!run || run.actorId !== viewerId) return undefined

  const state = ctx.runs.get(runId)
  if (state === undefined) {
    return { replay: (await ctx.store.events(runId, afterSeq)).map(toEnvelope), done: true, attach: () => {}, unsubscribe: () => {} }
  }

  const settled = state.done || isTerminal(run.status)
  const inMemory = state.events.filter((event) => event.seq > afterSeq)
  // 终态已提交（`settled`）就不再压 `run.end`：F1 的顺序保证「终态提交之前消息已写」，
  // 此刻压着它，订阅者只会收到一条没有终止帧的流，客户端只能靠 reconcile 自愈。
  const replay = settled ? inMemory : inMemory.filter((event) => !isDeferredTerminal(state, event))

  if (settled) {
    return { replay, done: true, attach: () => {}, unsubscribe: () => {} }
  }

  let attached = false
  let onEventRef: ((event: SseEnvelope) => void) | undefined
  let onEndRef: (() => void) | undefined

  return {
    replay,
    done: false,
    attach(onEvent, onEnd) {
      if (attached) return
      attached = true
      onEventRef = onEvent
      onEndRef = onEnd
      state.listeners.add(onEvent)
      state.endListeners.add(onEnd)

      const lastSeq = replay.at(-1)?.seq ?? afterSeq
      for (const event of state.events) {
        // 被压住的 `run.end` 不随回放出门：它还没真正广播过，放出去会在 `releaseTerminalEvent`
        // 广播时重复一次；等那一帧来了照样收得到。
        if (isDeferredTerminal(state, event)) continue
        if (event.seq > lastSeq) onEvent(event)
      }
      if (state.done) onEnd()
    },
    unsubscribe() {
      if (onEventRef) state.listeners.delete(onEventRef)
      if (onEndRef) state.endListeners.delete(onEndRef)
    },
  }
}

/**
 * `#run` 里那唯一的 emit 闭包。
 *
 * **不变式**：`seq` 在这里分配，`state.events.push` 紧跟其后，全文只有这一处 push。
 * 任务侧（`EventTranslator`）也有一份自己的计数，两处各发会撞，而 `run_events` 的主键
 * 是 `(run_id, seq)`——撞号会让 `appendEvent` 抛约束错，整条 run 被当成「事件落库失败」
 * 收成 Failed。调用方因此只交草稿，不带 seq。
 *
 * `onFailed` 是把 `#run` 的局部标记（`failed`）交回来的唯一通道：`run.end{failed}` 到达时
 * 要让它知道「这次运行失败了」，而那是个闭包内局部变量，不能随函数搬走。
 */
export function createEmit(deps: { store: RunStore; state: RunState; onFailed: () => void }): (draft: RunEventDraft) => void {
  const { store, state, onFailed } = deps

  return (draft: RunEventDraft): void => {
    const envelope: SseEnvelope = { ...draft, seq: state.events.length + 1 }
    state.events.push(envelope)
    queueEventWrite(store, state, envelope)

    // 上游失败没有对应的工具调用，`#failureCode` 看不到它；在这里把那条 `error` 的码留下来，
    // 收口时终态才写得出 `UPSTREAM_UNAUTHORIZED` 这类可判别的原因（首个为准）。
    if (envelope.type === 'error') {
      const code = (envelope.payload as { code?: unknown } | undefined)?.code
      if (typeof code === 'string' && state.errorCode === undefined) state.errorCode = code as ErrorCode
    }

    if (envelope.type === 'run.end') {
      const payload = envelope.payload as { status?: unknown; needsInput?: unknown } | undefined
      const status = payload?.status
      // 词表只有一个真相（spec 的 `RUN_END_STATUSES`）：手抄三值会让 `expired` 静默丢失，
      // 而这里丢掉的正是 `#finalizeRun` 判定终态的唯一依据。
      if (typeof status === 'string' && (RUN_END_STATUSES as readonly string[]).includes(status)) state.runEndStatus ??= status as RunEndStatus
      // 即时视图里那一句「等你补字段」会随刷新消失，收口时写进 `runs.needs_input` 才留得住
      // （只认显式 `true`：别的收口不带这个键，也不该被任何真值近似过来）。
      if (payload?.needsInput === true) state.needsInput = true
      if (status === 'failed') onFailed()
      // `run.end` 是对外宣告「本轮结束」的那一帧，也是读者开始读这一轮历史的信号：先压住不广播，
      // 等 `#finish` 落完终态、写完这一轮的两条消息再放出去（`releaseTerminalEvent`）。
      // 记账、seq 分配与落库顺序仍在上面完成——事件顺序与 `run_events` 主键都不变。
      state.terminalEvent ??= envelope
      return
    }

    broadcast(state, envelope)
  }
}

/**
 * 放出被 `createEmit` 压住的 `run.end`：订阅者「看到终点」的唯一时点。
 *
 * 它排在终态与历史写入之后，所以「看到 `run.end`」⇒「库里这一轮已可读」。
 */
export function releaseTerminalEvent(state: RunState): void {
  const deferred = state.terminalEvent
  if (deferred === undefined) return
  state.terminalEvent = undefined
  broadcast(state, deferred)
}
