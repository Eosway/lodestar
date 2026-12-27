import type { ConfirmationCard, ErrorCode, ExecutionPlane, Granularity, Reversibility, RiskLevel, ToolKind } from '@eosway/lodestar-spec'

/**
 * 确认卡词表归 spec（`CONFIRMATION_CARDS`），这里只转发。
 *
 * 为什么不在资产侧重新定义：`card` 同时出现在工具声明与条目载荷两处线上形状里，
 * 两份定义就意味着两处会漂——`ErrorCode` 早就这么收敛过。要加值就去改 spec。
 */
export type { ConfirmationCard } from '@eosway/lodestar-spec'

/** 工具语义：给模型看的能力说明。 */
export interface ToolSemantics {
  readonly effect: string
  readonly requires?: readonly string[]
  readonly postcondition?: string
}

/**
 * 确认策略：只有一档。`required` 是闸门开关，`ttlSeconds` 与 `summaryTemplate` 供铸令牌与展示摘要时用。
 *
 * 双人复核与「改动超过 N 条要第二个人批」属于审批链，不在本契约内（decision 35）。
 */
export interface ConfirmationPolicy {
  readonly required: boolean
  readonly ttlSeconds?: number
  readonly summaryTemplate?: string
  /**
   * 这张卡属于哪一类。可选：现有资产一个都没写，加上它不改变装载结果。
   *
   * 单向约束由 schema 表达：`card === 'delete'` ⇒ `reversibility === 'irreversible'`。
   * 反过来不成立（`device.command` 是反例：schema 强制它 `irreversible`，但它不是删除）。
   */
  readonly card?: ConfirmationCard
}

export interface IdempotencyPolicy {
  readonly required: boolean
  readonly ttlSeconds?: number
  readonly keyFrom?: readonly string[]
}

export interface CompensationPolicy {
  readonly tool: string
  readonly availableForSeconds?: number
}

export interface EvidencePolicy {
  readonly required: boolean
  readonly includeVersion?: boolean
  readonly includeEffectiveDate?: boolean
}

export interface RetryPolicy {
  /** 额外重试次数：总尝试 = maxAttempts + 1。 */
  readonly maxAttempts: number
  /**
   * 可重试的错误码（ErrorCode 子集）。**声明即替换默认** ['RATE_LIMITED','UPSTREAM_UNAVAILABLE']，
   * 不是追加——「只想重试 503、不想重试 429」这种收紧必须表达得出来。
   */
  readonly retryableCodes?: readonly ErrorCode[]
}

/**
 * 审计策略：只表达「记到什么粒度」，不表达「要不要记」——审计不可关闭。
 * 缺省（两个字段都省略）等价于 `logInput: false` / `logOutput: false`，即只落哈希与元数据。
 */
export interface AuditPolicy {
  /** 为 `true` 时追加脱敏后的入参（不是原文）；入参哈希始终照落。 */
  readonly logInput?: boolean
  /** `'summary'` 落输出的键列表与字节数，`true` 落脱敏后的输出。 */
  readonly logOutput?: false | 'summary' | true
}

interface ToolBase {
  readonly name: string
  readonly version: string
  readonly title: string
  readonly description: string
  readonly domain: string
  readonly riskLevel: RiskLevel
  readonly executionPlane: ExecutionPlane
  readonly reversibility: Reversibility
  readonly permissions: readonly string[]
  readonly inputSchema: Record<string, unknown>
  readonly outputSchema: Record<string, unknown>
  readonly semantics?: ToolSemantics
  readonly confirmation?: ConfirmationPolicy
  readonly compensation?: CompensationPolicy
  readonly evidencePolicy?: EvidencePolicy
  readonly timeoutMs: number
  readonly retry: RetryPolicy
  readonly audit: AuditPolicy
  readonly ui?: Record<string, unknown>
}

/** 只读形态：不要求幂等与确认。 */
export interface ReadTool extends ToolBase {
  readonly kind: Extract<ToolKind, 'business.query' | 'knowledge.retrieve' | 'ui.location' | 'ui.target' | 'ui.notice'>
  readonly granularity: Granularity
}

/**
 * 写形态：C1 在类型层面被排除，且必须声明幂等与全量审计（入参与输出都要落）。
 *
 * 风险等级与确认策略的联动（R2 起必须确认）由启动期 Schema 校验保证。
 */
export interface WriteTool extends ToolBase {
  readonly kind: Extract<ToolKind, 'business.command' | 'device.command' | 'external.notify'>
  readonly granularity: Exclude<Granularity, 'C1'>
  readonly idempotency: IdempotencyPolicy & { readonly required: true }
  readonly audit: AuditPolicy & { readonly logInput: true; readonly logOutput: true }
}

export type ToolManifest = ReadTool | WriteTool

/** 声明一个工具；返回原对象，仅用于类型收窄。 */
export function defineTool<T extends ToolManifest>(tool: T): T {
  return tool
}
