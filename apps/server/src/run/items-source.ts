import type { Item } from '@eosway/lodestar-spec'
import { DEFAULT_ASSEMBLE_BUDGET, toModelItems } from '@eosway/lodestar-runtime'

import type { RunStore } from '../store/index.js'

/**
 * 一个会话的条目与「装不装得下」。
 *
 * `overflow` 用的是与 `createAgent` 相同的投影（`toModelItems`），预算只换 `maxBytes`——
 * `maxExchanges` 仍取 runtime 缺省，本卡不开放。调用方拿它当 413 的判据是安全的：
 * 同一个函数、同一批条目、同一个上限，答案不会两边不一致。
 */
export interface ConversationItems {
  readonly items: readonly Item[]
  readonly overflow: boolean
}

/** 读会话条目并判断是否溢出；条目本身不改写，投影是视图。 */
export async function loadConversationItems(store: RunStore, conversationId: string, maxBytes?: number): Promise<ConversationItems> {
  const items = await store.items(conversationId)
  // 与 runner 里 `assembleMessages` 同一口径：不带 routes、不带 includeReasoning；
  // 预算只换 `maxBytes`（`maxExchanges` 仍取 runtime 缺省）。两边一旦分叉，
  // 「预检说装得下、真组装说装不下」就会出现——那时 413 与失败的 run 各说各话。
  const assembled = maxBytes === undefined ? toModelItems(items) : toModelItems(items, { budget: { ...DEFAULT_ASSEMBLE_BUDGET, maxBytes } })
  return { items, overflow: assembled.overflow }
}

/**
 * HTTP 层的预检：这一轮的上下文装不装得下。
 *
 * 读库失败按「装得下」处理：预检是**拦截**，不是前置条件——库读不到时该由 runner 那条路径
 * （读失败 → 按没有上下文继续）来兜，而不是让一次提交因为读不到历史直接 413。
 */
export async function conversationOverflows(store: RunStore, conversationId: string, maxBytes?: number): Promise<boolean> {
  try {
    return (await loadConversationItems(store, conversationId, maxBytes)).overflow
  } catch {
    return false
  }
}
