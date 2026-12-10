import type { ConversationMessageRecord, RunStore, ToolResultProjectionView } from '../store/index.js'

/**
 * 一轮已结束对话在注入面上的样子。
 *
 * 形状与 runtime 的 `HistoryTurn` 逐字段相同，但**不 import 它的类型**：那边是注入口的实现细节，
 * 服务端只承诺「给出这三个字段，且不带第四个」。少一个 import 就少一条「runtime 改字段把服务端
 * 拖下水」的耦合，多一个字段则会被 runtime 的 `assertKnownFields` 直接拒绝——两边都拦得住。
 */
export interface HistoryStepView {
  readonly tool: string
  readonly outcome: string
  /**
   * 该次工具结果的结构投影（对象是谁、结果几条），由 runtime 在产生结果那一刻从结构生成。
   *
   * 这一格**替换**了原来的 `summary`（`"12ms"`）：耗时对下一轮毫无用处，而「上一轮查到的是
   * 三期3号泵、8 条」正是「那 4 号呢」能不能接上的关键。没有投影就不带这个键——渲染层据此退回旧样子。
   */
  readonly projection?: ToolResultProjectionView
}

export interface HistoryTurnView {
  readonly userText: string
  readonly steps: readonly HistoryStepView[]
  readonly terminal: string
}

/** 服务端能自己决定的两个上限；字节预算只有 runtime 知道，不在这里出现。 */
export interface HistoryLimits {
  readonly maxTurns: number
  readonly maxMessages: number
}

export interface LoadedHistory {
  /** 从早到晚；最后一条是最新一轮。 */
  readonly turns: readonly HistoryTurnView[]
  /** 被上限挡在历史之外、更早的轮数；注入文本里的省略提示由这里来的数字。 */
  readonly dropped: number
}

/**
 * 每轮最多带几条步骤。
 *
 * 一轮里的工具调用可能有几十次（重试、批处理），全带上等于把「历史」变成第二份审计日志。
 * 取前几条是因为注入文本要回答的是「这一轮大致做了什么」，不是「每一次调用的完整轨迹」。
 */
const STEPS_PER_TURN = 5

/** 一轮在库里恒为两条消息（用户 + 助手），所以消息条数上限换算成轮数要除以二。 */
const MESSAGES_PER_TURN = 2

interface RawTurn {
  readonly runId: string | undefined
  readonly user: ConversationMessageRecord
  readonly assistant: ConversationMessageRecord
}

/**
 * 把消息流切成轮次：一条 user 紧接一条 assistant，**且两条同属一个 run**，才算一轮。
 *
 * 相邻关系仍然是骨架，不改成按 `runId` 分组：`runId` 只是溯源指针，分组会把它当成排序键，
 * 于是会话内的真实顺序（两次 run 交错写进来时）被静默重排。相邻 + 同 run 是交集，
 * 两种错法都挡得住：缺 `runId` 的老行靠下面的退化规则仍能进历史，而「别人的答复被配成本轮的
 * 结论」这种错配不会发生——那种错配会让下一轮的模型把 A 轮的答案当成 B 轮的结果。
 *
 * 退化规则只在**两侧都没有** `runId` 时成立（老数据，整段没有溯源指针）；只有一侧缺、
 * 或两侧不相等，一律跳过：那说明这两条消息不属于同一轮，硬配就是编造。
 */
function pairTurns(messages: readonly ConversationMessageRecord[]): RawTurn[] {
  const turns: RawTurn[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const user = messages[index]
    if (user === undefined || user.role !== 'user') continue
    const assistant = messages[index + 1]
    if (assistant === undefined || assistant.role !== 'assistant') continue
    if (!sameRun(user.runId, assistant.runId)) continue
    turns.push({ runId: user.runId, user, assistant })
    index += 1
  }
  return turns
}

/** 两条消息是否同属一轮：两侧都缺 `runId` 是退化到「相邻即同轮」，其余必须相等。 */
function sameRun(userRunId: string | undefined, assistantRunId: string | undefined): boolean {
  if (userRunId === undefined && assistantRunId === undefined) return true
  return userRunId === assistantRunId
}

/**
 * 取一轮的步骤摘要：工具名、结果、以及结果的**结构投影**。
 *
 * **绝不取参数**：`tool_invocations.argsHash` 已经是不可逆的，原始载荷（`inputPayload`）
 * 再搬一份进会话就是第二套留存与删除语义。这里只读四个字段，隐私边界由字段清单本身守住。
 *
 * 投影是**搬运**不是生成：它由 runtime 在工具 settle 那一刻从结构化结果生成并落库，
 * 这里原样交出。回放时从正文反解析等于重新依赖文本格式，也因此这里绝不看 `modelVisibleText`。
 */
async function stepsOf(store: RunStore, runId: string | undefined): Promise<HistoryStepView[]> {
  if (runId === undefined) return []

  const invocations = await store.toolInvocations(runId)
  return [...invocations]
    .sort((left, right) => left.stepIndex - right.stepIndex)
    .slice(0, STEPS_PER_TURN)
    .map((invocation) => ({
      tool: invocation.tool,
      // 失败时给具体错误码（`UPSTREAM_UNAUTHORIZED` 这类），没有码才退回 `failed`：
      // 「上一次为什么没成」正是下一轮最需要的信息。
      outcome: invocation.ok ? 'ok' : (invocation.code ?? 'failed'),
      // 老行、或 runtime 那一侧还没给投影：不带这个键，渲染层照旧只读工具名与成败。
      ...(invocation.resultProjection === undefined ? {} : { projection: invocation.resultProjection }),
    }))
}

/**
 * 读回一个会话的历史，供下一轮注入。
 *
 * 只读 `conversation_messages`：那些行只在 run 收口后写入（`RunHub#recordConversation`），
 * 所以「读到的消息」本身就等于「已结束的轮」——不必再回查 `runs.status`。
 *
 * 上限取 `maxTurns` 与 `maxMessages / 2` 的较小者：轮数与条数是同一个预算的两种写法，
 * 哪个更紧就按哪个。取最近的轮次、丢最早的轮次，与 runtime 的字节裁剪同一个方向，
 * 于是「先被轮数丢掉的」和「先被字节丢掉的」不会互相打架。
 */
export async function loadHistory(store: RunStore, conversationId: string, limits: HistoryLimits): Promise<LoadedHistory> {
  const messages = await store.conversationMessages(conversationId)
  const turns = pairTurns(messages)

  const room = Math.min(limits.maxTurns, Math.floor(limits.maxMessages / MESSAGES_PER_TURN))
  const kept = room > 0 ? turns.slice(-room) : []
  const steps = await Promise.all(kept.map((turn) => stepsOf(store, turn.runId)))

  return {
    turns: kept.map((turn, index) => ({
      userText: turn.user.content,
      steps: steps[index] ?? [],
      terminal: turn.assistant.content,
    })),
    dropped: turns.length - kept.length,
  }
}
