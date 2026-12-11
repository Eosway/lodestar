import type { Item } from '@eosway/lodestar-client/contract'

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
    // 「还在等批准」= 没有结果，且审批列是 pending。有结果了就按 `is_error` 定成败，
    // 审批列此时是 approved / rejected / expired，与「卡还在不在」无关。
    const awaitingApproval = output === undefined && item.approval_status === 'pending'
    tools.push({
      id: callId,
      toolCallId: item.call_id ?? undefined,
      name: stringField(item, 'name'),
      status: output === undefined ? 'running' : payloadOf(output).is_error === true ? 'error' : 'ok',
      ...(awaitingApproval ? { awaitingApproval: true } : {}),
      ...originOf(item),
    })
    // 最少 `seq` 的那条就是**最早**的那张：`ordered` 已升序，先到先得即可。
    // 取最后一条会让「一次恢复里同时有两张卡」时弹出较新的那张，而更早那张永远不会被看见。
    if (awaitingApproval && pending === null) {
      pending = {
        itemId: item.id,
        tool: stringField(item, 'name'),
        arguments: stringField(item, 'arguments'),
        expiresAtMs: item.approval_expires_at,
      }
    }
  }

  return { messages, tools, pending }
}
