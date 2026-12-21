import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-18T09:00:00.000Z'

/** 键是否存在（含可选键）。 */
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

/** 键是否必填：空记录不能赋值给只含该键的 Pick。 */
type IsRequired<T, K extends keyof T> = Record<never, never> extends Pick<T, K> ? false : true

/** 键是否可省略：空记录可以赋值给只含该键的 Pick。 */
type IsOptional<T, K extends keyof T> = Record<never, never> extends Pick<T, K> ? true : false

/** 结构相等（含可选性与 readonly）；类型漂移时 `const x: true = ...` 编译失败。 */
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false

const summary: spec.ConversationSummary = {
  id: 'conv_1',
  title: '新会话 2026-12-18 09:00',
  createdAt: AT,
  updatedAt: AT,
  pendingApprovalCount: 0,
  pendingInputCount: 1,
  pendingWaitCount: 1,
}

// ---- 正向类型断言：字段形状、必填/可省略语义（由 tsc 检查） ----
const summaryTitleRequired: IsRequired<spec.ConversationSummary, 'title'> = true
const pendingApprovalRequired: IsRequired<spec.ConversationSummary, 'pendingApprovalCount'> = true
const pendingInputRequired: IsRequired<spec.ConversationSummary, 'pendingInputCount'> = true
const pendingWaitRequired: IsRequired<spec.ConversationSummary, 'pendingWaitCount'> = true
const summaryKeys: Equal<
  keyof spec.ConversationSummary,
  'id' | 'title' | 'createdAt' | 'updatedAt' | 'pendingApprovalCount' | 'pendingInputCount' | 'pendingWaitCount' | 'archivedAt'
> = true
const archivedAtOptional: IsOptional<spec.ConversationSummary, 'archivedAt'> = true
const archivedAtKeyExists: HasKey<spec.ConversationSummary, 'archivedAt'> = true
const archivedAtType: Equal<spec.ConversationSummary['archivedAt'], string | undefined> = true
const noOriginOnSummary: HasKey<spec.ConversationSummary, 'origin'> = false
const detailKeys: Equal<keyof spec.ConversationDetail, 'conversation'> = true
const detailConversationKeys: Equal<keyof spec.ConversationDetail['conversation'], keyof spec.ConversationSummary | 'activeRunId'> = true
const activeRunIdOptional: IsOptional<spec.ConversationDetail['conversation'], 'activeRunId'> = true
const activeRunIdKeyExists: HasKey<spec.ConversationDetail['conversation'], 'activeRunId'> = true
const activeRunIdType: Equal<spec.ConversationDetail['conversation']['activeRunId'], string | undefined> = true
const noOriginOnDetail: HasKey<spec.ConversationDetail['conversation'], 'origin'> = false
const listKeys: Equal<keyof spec.ConversationListResponse, 'items'> = true
const listItemsReadonly: Equal<spec.ConversationListResponse['items'], readonly spec.ConversationSummary[]> = true
const createOptionsKeys: Equal<keyof spec.CreateConversationOptions, 'title'> = true
const createOptionsTitleOptional: IsOptional<spec.CreateConversationOptions, 'title'> = true
const createResponseKeys: Equal<keyof spec.CreateConversationResponse, 'conversationId' | 'title' | 'createdAt'> = true
const renameResponseKeys: Equal<keyof spec.RenameConversationResponse, 'conversationId' | 'title'> = true
const archiveResponseKeys: Equal<keyof spec.ArchiveConversationResponse, 'conversationId' | 'archivedAt'> = true
const archiveArchivedAtOptional: IsOptional<spec.ArchiveConversationResponse, 'archivedAt'> = true
const archiveArchivedAtType: Equal<spec.ArchiveConversationResponse['archivedAt'], string | undefined> = true
const catalogKeys: Equal<keyof spec.CapabilitiesCatalogView, 'tools'> = true
const catalogToolsExact: Equal<spec.CapabilitiesCatalogView['tools'], readonly spec.CapabilityToolView[]> = true
const capabilityToolKeys: Equal<keyof spec.CapabilityToolView, 'name' | 'title' | 'kind' | 'inputSchema' | 'ui'> = true
const catalogNoCapset: HasKey<spec.CapabilitiesCatalogView, 'capset'> = false
const catalogNoWriteTools: HasKey<spec.CapabilitiesCatalogView, 'writeTools'> = false
const catalogNoWithheld: HasKey<spec.CapabilitiesCatalogView, 'withheld'> = false
const catalogNoDiagnostics: HasKey<spec.CapabilitiesCatalogView, 'diagnostics'> = false

// ---- 负向类型断言：每条 @ts-expect-error 都必须命中真实编译错误 ----
// @ts-expect-error title 必填，缺失应在编译期被拒
const summaryMissingTitle: spec.ConversationSummary = {
  id: 'conv_1',
  createdAt: AT,
  updatedAt: AT,
  pendingApprovalCount: 0,
  pendingInputCount: 0,
  pendingWaitCount: 0,
}
// @ts-expect-error pendingApprovalCount 必填，缺失应在编译期被拒
const summaryMissingApprovalCount: spec.ConversationSummary = {
  id: 'conv_1',
  title: 't',
  createdAt: AT,
  updatedAt: AT,
  pendingInputCount: 0,
  pendingWaitCount: 0,
}
// @ts-expect-error pendingInputCount 必填，缺失应在编译期被拒
const summaryMissingInputCount: spec.ConversationSummary = {
  id: 'conv_1',
  title: 't',
  createdAt: AT,
  updatedAt: AT,
  pendingApprovalCount: 0,
  pendingWaitCount: 0,
}
// @ts-expect-error pendingWaitCount 必填，缺失应在编译期被拒
const summaryMissingWaitCount: spec.ConversationSummary = {
  id: 'conv_1',
  title: 't',
  createdAt: AT,
  updatedAt: AT,
  pendingApprovalCount: 0,
  pendingInputCount: 0,
}
// @ts-expect-error archivedAt 是省略语义，不接受 null
const summaryArchivedNull: spec.ConversationSummary = { ...summary, archivedAt: null }
// @ts-expect-error activeRunId 是省略语义，不接受 null
const detailActiveNull: spec.ConversationDetail = { conversation: { ...summary, activeRunId: null } }
const summaryWithOrigin: spec.ConversationSummary = {
  id: 'conv_1',
  title: '新会话',
  createdAt: AT,
  updatedAt: AT,
  pendingApprovalCount: 0,
  pendingInputCount: 0,
  pendingWaitCount: 0,
  // @ts-expect-error 公开会话摘要不暴露来源列 origin
  origin: 'product',
}
const detailWithOrigin: spec.ConversationDetail = {
  conversation: {
    id: 'conv_1',
    title: '新会话',
    createdAt: AT,
    updatedAt: AT,
    pendingApprovalCount: 0,
    pendingInputCount: 0,
    pendingWaitCount: 0,
    activeRunId: 'run_1',
    // @ts-expect-error 公开详情会话不暴露来源列 origin
    origin: 'internal',
  },
}
// @ts-expect-error N10 请求体仅允许可选 title
const createOptionsExtraKey: spec.CreateConversationOptions = { title: '会话', id: 'conv_1' }
// @ts-expect-error 归档响应的 archivedAt 不接受 null
const archiveNull: spec.ArchiveConversationResponse = { conversationId: 'conv_1', archivedAt: null }
// @ts-expect-error 公开工具目录只含 tools，不得带出 withheld
const catalogWithWithheld: spec.CapabilitiesCatalogView = { tools: [], withheld: [] }
const catalogWithDiagnostics: spec.CapabilitiesCatalogView = {
  tools: [],
  // @ts-expect-error 公开工具目录不得带出服务端内部诊断字段
  capset: 'default',
  writeTools: 'on',
  diagnostics: [],
}

// 正/负类型断言仅由 tsc 校验；显式消费变量避免 noUnusedLocals，不做运行时自证。
void [
  summaryTitleRequired,
  pendingApprovalRequired,
  pendingInputRequired,
  pendingWaitRequired,
  summaryKeys,
  archivedAtOptional,
  archivedAtKeyExists,
  archivedAtType,
  noOriginOnSummary,
  detailKeys,
  detailConversationKeys,
  activeRunIdOptional,
  activeRunIdKeyExists,
  activeRunIdType,
  noOriginOnDetail,
  listKeys,
  listItemsReadonly,
  createOptionsKeys,
  createOptionsTitleOptional,
  createResponseKeys,
  renameResponseKeys,
  archiveResponseKeys,
  archiveArchivedAtOptional,
  archiveArchivedAtType,
  catalogKeys,
  catalogToolsExact,
  capabilityToolKeys,
  catalogNoCapset,
  catalogNoWriteTools,
  catalogNoWithheld,
  catalogNoDiagnostics,
]

void [
  summaryMissingTitle,
  summaryMissingApprovalCount,
  summaryMissingInputCount,
  summaryMissingWaitCount,
  summaryArchivedNull,
  detailActiveNull,
  summaryWithOrigin,
  detailWithOrigin,
  createOptionsExtraKey,
  archiveNull,
  catalogWithWithheld,
  catalogWithDiagnostics,
]

describe('W6 conversation DTO contract', () => {
  it('keeps the W6 DTOs type-only on the spec root and preserves existing runtime exports', () => {
    const keys = Object.keys(spec)
    for (const typeOnlyName of [
      'ConversationSummary',
      'ConversationDetail',
      'ConversationListResponse',
      'CreateConversationOptions',
      'CreateConversationResponse',
      'RenameConversationResponse',
      'ArchiveConversationResponse',
      'CapabilitiesCatalogView',
      'CapabilityToolView',
      'CapabilitiesView',
    ]) {
      expect(keys).not.toContain(typeOnlyName)
    }
    for (const runtimeName of ['RUN_STATUSES', 'RUN_TERMINAL_STATUSES', 'isRunTerminal', 'ERROR_CODES', 'ERROR_HTTP_STATUS']) {
      expect(keys).toContain(runtimeName)
    }
  })
})
