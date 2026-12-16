import type { Item } from '@eosway/lodestar-client/contract'
import { CONFIRMATION_CARDS, type ConfirmationCard, type ToolChartPayload } from '@eosway/lodestar-spec'

import type { LodestarMessage, LodestarToolState } from '../types.js'

/**
 * 一条待审批的工具调用，直接从条目投影而来。
 *
 * 字段取自已过线的条目列，**不做二次加工**：`tool` / `arguments` 就是 `function_call` 条目
 * 载荷里的原文（`arguments` 是 JSON 字符串原样，不是对象），`expiresAtMs` 是 `approval_expires_at`
 * 那一列的数字（epoch ms），到期判断与倒计时都只用它，不按本地时钟重算。
 */
export interface ApprovalView {
  readonly itemId: string
  readonly tool: string
  readonly arguments: string
  readonly expiresAtMs: number | null
  /** `payload.summary`：内核填好的摘要；缺键、非字符串或空串就不设这个键（不要填空串）。 */
  readonly summary?: string
  /** `payload.card`：确认卡类别，取值必须在 `CONFIRMATION_CARDS` 里；不在词表里就当没有。 */
  readonly card?: ConfirmationCard
}

/**
 * 确认卡类别：只认 spec 词表里的值（`CONFIRMATION_CARDS`，单一真相源，这里不手抄五值）。
 * 非字符串、空串、不在词表里一律返回 `undefined`——面板按类别分级渲染，脏值比没有更糟。
 */
function cardOf(item: Item): ConfirmationCard | undefined {
  const value = payloadOf(item).card
  return typeof value === 'string' && (CONFIRMATION_CARDS as readonly string[]).includes(value) ? (value as ConfirmationCard) : undefined
}

/** `payload.summary`：只有非空字符串才算数；空串与缺键同义（没有摘要，不设键）。 */
function summaryOf(item: Item): string | undefined {
  const value = payloadOf(item).summary
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** `payload.arguments`：入参原文（JSON 字符串，不解析、不重排）；缺键、空串、非字符串都不设键。 */
function argumentsOf(item: Item): string | undefined {
  const value = payloadOf(item).arguments
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** `payload.missing`：只认非空、逐项为字符串的数组；缺键、空数组、脏值都不设键（与实时 `tool.end` 投影同一口径）。 */
function missingOf(result: Record<string, unknown> | undefined): readonly string[] | undefined {
  const value = result?.missing
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string') ? (value as readonly string[]) : undefined
}

export interface ItemsProjection {
  readonly messages: LodestarMessage[]
  readonly tools: LodestarToolState[]
  /** 最早一条 `approval_status === 'pending'` 的 `function_call`；没有则为 `null`。 */
  readonly pending: ApprovalView | null
}

function payloadOf(item: Item): Record<string, unknown> {
  return item.payload as Record<string, unknown>
}

function stringField(item: Item, key: string): string {
  const value = payloadOf(item)[key]
  return typeof value === 'string' ? value : ''
}

/**
 * 三个溯源字段（`runId` / `seq` / `createdAtMs`）：面板要按 `run_id` 分组、按 `seq` 把消息与
 * 工具卡归并成一条时间轴，全靠它们。
 *
 * `run_id` 为 null 时**不写这个键**（不是 `''`）：开场的 system 与不在任何一轮里的条目确实
 * 没有归属，写空串会让面板把它当成一个有名字的组。
 */
function originOf(item: Item): { readonly runId?: string; readonly seq: number; readonly createdAtMs: number } {
  return {
    ...(typeof item.run_id === 'string' ? { runId: item.run_id } : {}),
    seq: item.seq,
    createdAtMs: item.created_at,
  }
}

/**
 * 把会话条目投影成面板能画的三样东西：消息、工具卡、待审批。
 *
 * 纯函数：不读响应式、不发请求、不改入参（内部先按 `seq` 排一份副本）。
 * 条目是**存储行**，一次恢复就能同时给出历史消息与工具结局，不必再去 `/messages` 各读一遍；
 * 也不再需要靠事件流补齐才能画出「这张工具卡当时是成功还是失败」。
 *
 * 不进 UI 的三类：`system`（提示词）、`summary`（压缩产物）、`reasoning`（模型的思考）——
 * 它们是模型上下文的一部分，不是用户读到的对话内容。
 */
export function projectItems(items: readonly Item[]): ItemsProjection {
  const ordered = [...items].sort((left, right) => left.seq - right.seq)

  // `function_call_output` 靠 `call_id` 与调用配对：同一 `call_id` 只认第一条，
  // 重试留下的重复结果不该把一张卡画成两张。
  const outputs = new Map<string, Item>()
  for (const item of ordered) {
    if (item.type === 'function_call_output' && item.call_id !== null && !outputs.has(item.call_id)) outputs.set(item.call_id, item)
  }

  const messages: LodestarMessage[] = []
  const tools: LodestarToolState[] = []
  let pending: ApprovalView | null = null

  for (const item of ordered) {
    if (item.type === 'message') {
      if (item.role !== 'user' && item.role !== 'assistant') continue
      // `id` 直接用条目 id：同一条消息在两次恢复里必须是同一个 id，否则列表 diff 会把整页当新增。
      // 不给 `streaming`：历史里没有「正在长」的气泡，给了会让面板显示一个永远不结束的打字机。
      messages.push({ id: item.id, role: item.role, text: stringField(item, 'content'), ...originOf(item) })
      continue
    }

    if (item.type !== 'function_call') continue

    const callId = item.call_id ?? item.id
    const output = item.call_id === null ? undefined : outputs.get(item.call_id)
    const result = output === undefined ? undefined : payloadOf(output)
    // 被中止的那一轮服务端会补写一条收口 output（`code: 'RUN_CANCELLED'`）。`is_error` 也是 true，
    // 但「取消」与「失败」在界面上是两种颜色、两句话：`RUN_` 前缀的码优先判取消。
    const code = result !== undefined && typeof result.code === 'string' ? result.code : undefined
    const status = result === undefined ? 'running' : code !== undefined && code.startsWith('RUN_') ? 'cancelled' : result.is_error === true ? 'error' : 'ok'
    // 「还在等批准」= 没有结果，且审批列是 pending。有结果了就按 `is_error` 定成败，
    // 审批列此时是 approved / rejected / expired，与「卡还在不在」无关。
    const awaitingApproval = output === undefined && item.approval_status === 'pending'
    const toolArguments = argumentsOf(item)
    // 缺参清单只随收口 output 落库：没有 output（在跑 / 待批）就无从谈起，不设键。
    const missing = missingOf(result)
    tools.push({
      id: callId,
      // 审批端点锚定的是**条目** id（`POST /conversations/:cid/items/:itemId/approval`），
      // 与 `id`（`call_id ?? 条目 id`，面板撞不到同一张卡用的）不是一回事。
      itemId: item.id,
      toolCallId: item.call_id ?? undefined,
      name: stringField(item, 'name'),
      status,
      // 入参原文只在条目里：缺参表单靠它预填已填过的字段。实时 `tool.start` 没有它，那边不伪造。
      ...(toolArguments === undefined ? {} : { arguments: toolArguments }),
      ...(awaitingApproval ? { awaitingApproval: true } : {}),
      // 耗时随收口 output 落库；没有这个键的调用（还没收口）就不写，面板不拿 0 冒充。
      ...(result !== undefined && typeof result.elapsedMs === 'number' ? { elapsedMs: result.elapsedMs } : {}),
      // `waitMs` 只在真的等过人时才有：库里没这个键 = 没等过，与 0 是两回事。
      ...(result !== undefined && typeof result.waitMs === 'number' && result.waitMs > 0 ? { waitMs: result.waitMs } : {}),
      // 图表与耗时同源（都在收口 output 的载荷里）。条目是重放唯一来源：这里不挂，历史会话就画不出图。
      ...(result?.chart === undefined ? {} : { chart: result.chart as ToolChartPayload }),
      // 缺参清单与实时 `tool.end` 同一语义：只在非空数组时出现，成功或没有这个键就不写（不是 `[]`）。
      ...(missing === undefined ? {} : { missing }),
      ...(code === undefined ? {} : { code }),
      ...originOf(item),
    })
    // 最少 `seq` 的那条就是**最早**的那张：`ordered` 已升序，先到先得即可。
    // 取最后一条会让「一次恢复里同时有两张卡」时弹出较新的那张，而更早那张永远不会被看见。
    if (awaitingApproval && pending === null) {
      const summary = summaryOf(item)
      const card = cardOf(item)
      pending = {
        itemId: item.id,
        tool: stringField(item, 'name'),
        arguments: stringField(item, 'arguments'),
        expiresAtMs: item.approval_expires_at,
        // 两个可选键都只在确有合法值时才出现：面板用 `Object.hasOwn` 区分「没填」与「填了空」。
        ...(summary === undefined ? {} : { summary }),
        ...(card === undefined ? {} : { card }),
      }
    }
  }

  return { messages, tools, pending }
}
