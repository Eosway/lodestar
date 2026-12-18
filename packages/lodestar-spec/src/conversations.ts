/**
 * W6 产品会话层与工具目录的公开契约（W6a）：
 * 会话摘要/详情/列表、新建/改名/归档响应与最小工具目录。
 *
 * 本文件只定义公开 DTO 形状：不暴露存储来源列（`origin`），也不携带
 * 服务端内部诊断字段（`CapabilitiesView` 的 `capset`/`writeTools`/`withheld`/`diagnostics`）。
 */

import type { CapabilityToolView } from './capabilities.js'

/**
 * 产品会话摘要。
 *
 * `title` 与三个 pending 计数恒出现（0 也出现）；未归档省略 `archivedAt`，不写成 `null`。
 */
export interface ConversationSummary {
  readonly id: string
  readonly title: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly pendingApprovalCount: number
  readonly pendingInputCount: number
  readonly pendingWaitCount: number
  readonly archivedAt?: string
}

/**
 * N12 会话详情响应：会话摘要 + 最早创建的已落账非终态 run。
 *
 * 无活跃 run 时省略 `activeRunId`，不写成 `null`。
 */
export interface ConversationDetail {
  readonly conversation: ConversationSummary & { readonly activeRunId?: string }
}

/** N11 会话列表响应。 */
export interface ConversationListResponse {
  readonly items: readonly ConversationSummary[]
}

/** N10 新建会话请求体：仅可选 `title`。 */
export interface CreateConversationOptions {
  readonly title?: string
}

/** N10 新建会话响应。 */
export interface CreateConversationResponse {
  readonly conversationId: string
  readonly title: string
  readonly createdAt: string
}

/** N13 重命名会话响应。 */
export interface RenameConversationResponse {
  readonly conversationId: string
  readonly title: string
}

/** N13 归档/取消归档响应：未归档省略 `archivedAt`，不写成 `null`。 */
export interface ArchiveConversationResponse {
  readonly conversationId: string
  readonly archivedAt?: string
}

/**
 * N14 公开工具目录：最小只读目录，响应只含 `tools`。
 *
 * 它是服务端工具目录，不是当前 actor 的授权声明，也不是某个 run 的实际工具 loadout；
 * 权限、风险、确认仍只由 `runTool` 判定。不携带 `withheld`/`diagnostics`/`writeTools`/`capset`。
 */
export interface CapabilitiesCatalogView {
  readonly tools: readonly CapabilityToolView[]
}
