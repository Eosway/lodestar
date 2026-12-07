import type { AssetManifest, IndexManifest } from '@eosway/lodestar-capset'
import type { CapsetDiagnosticView } from '@eosway/lodestar-spec'

import type { ToolRegistry } from '../../registry.js'

/** 三份契约 Schema，由调用方加载后传入，boot 本身不读文件。 */
export interface SchemaSet {
  readonly capset: object
  readonly tool: object
  readonly binding: object
}

/** 已经从目录读出来的原始内容：文件名 → 解析后的 JSON。 */
export interface CapsetFiles {
  readonly manifest: unknown
  readonly tools: Readonly<Record<string, unknown>>
  readonly bindings: Readonly<Record<string, unknown>>
}

export interface CapsetIssue {
  /** 出错成员目录；根清单自身的问题不设置。 */
  readonly source?: string
  readonly file: string
  readonly path: string
  readonly message: string
}

export interface CapsetLoadErrorOptions {
  /** 覆盖默认的「共 N 处问题」摘要：需要直接在 message 里点出问题对象时使用。 */
  readonly reason?: string
  /** 装载期盘点结果；失败路径也要打「哪些端点没表态」，所以跟着错误一起走。 */
  readonly dataScopes?: DataScopeReport
}

export class CapsetLoadError extends Error {
  readonly issues: readonly CapsetIssue[]
  /** 本次失败涉及的盘点；重新包装（补成员前缀）时原样带过去。 */
  readonly dataScopes?: DataScopeReport
  /** 摘要里点名的对象；重新包装时保留，避免 message 丢掉具体名字。 */
  readonly reason?: string

  constructor(issues: readonly CapsetIssue[], options: CapsetLoadErrorOptions = {}) {
    super(options.reason === undefined ? `capset 校验失败，共 ${issues.length} 处问题` : `capset 校验失败：${options.reason}`)
    this.name = 'CapsetLoadError'
    this.issues = issues
    this.reason = options.reason
    this.dataScopes = options.dataScopes
  }
}

/** 数据范围表决策略：`require` 要求每个端点都表态，`off` 只统计不拦。 */
export type DataScopePolicy = 'require' | 'off'

/** 一个已声明端点的范围表态；没有 `dataScope` 即「没表态」。 */
export interface DataScopeEndpoint {
  readonly name: string
  /** 方法参与覆盖判定：`GET /api/x` 的表态不能覆盖 `POST /api/x`。 */
  readonly method: string
  readonly path: string
  /** 装配清单下的成员目录；单包编译时不设置。 */
  readonly member?: string
  readonly dataScope?: 'actor' | 'global'
}

/**
 * 端点标签的**唯一**写法：装载错误文案（`assertDataScopePolicy`）与启动日志（server 的 `scopeLog`）共用它。
 *
 * 两处各写一遍时，同一个端点在报错里是 `alarm:dictTypes`、在日志里可能是 `dictTypes`——
 * 而看日志的人和看报错的人往往不是同一个人，两个名字就会被当成两个端点。
 * 成员目录必须带上：装配清单里同名端点分属不同成员时，去掉前缀会让两条缺陷看起来是一条。
 */
export function endpointLabel(endpoint: DataScopeEndpoint): string {
  // 空串按「没有成员目录」处理：它现在是包根公开函数，外部传 `member: ''` 会得到 `:dictTypes`
  // 这种看着像坏数据的标签。空串不该比 `undefined` 更有表达力。
  return endpoint.member === undefined || endpoint.member === '' ? endpoint.name : `${endpoint.member}:${endpoint.name}`
}

/**
 * binding 真出站、却没有 `sources` 声明的端点（同一「方法 + 路径」只记一次）。
 *
 * 键必须带方法：同一路径上「GET 列表 + POST 写入」是最常见的形态，只按路径建键会让
 * 写端点借读端点的表态过关（补评 M1）。
 */
export interface UncoveredBinding {
  /** 引用这个端点的全部工具；诊断要点名到底哪些工具受影响，不能只点第一个。 */
  readonly tools: readonly string[]
  readonly method: string
  readonly path: string
  /** 路径能对上、只是占位名不同时的那个已声明模板：此时该建的不是 source，而是改模板。 */
  readonly mismatch?: { readonly source: string; readonly path: string }
  /** 装配清单下的成员目录；单包编译时不设置。 */
  readonly member?: string
}

/**
 * 「方法 路径」的唯一模板：覆盖判定的键与给人看的标签都用它。
 *
 * 两种用法必须共用一个模板：键要逐字比，标签要能对上键名——分成两处写，
 * 改了其中一个空格就会出现「日志说 `GET  /api/x`、报错说 `GET /api/x`」这类对不上的输出。
 * 不导出到包根：它是内部拼装细节，对外只有 `endpointLabel` 与 `bindingLabel`。
 */
export function endpointKey(method: string, path: string): string {
  return `${method} ${path}`
}

/**
 * 未声明绑定标签的**唯一**写法：装载错误文案（`unsourcedIssue`）与启动日志（server 的 `scopeLog`）共用它。
 *
 * 与 `endpointLabel` 同一类问题：两处各写一遍时，同一条缺陷在报错里与日志里会长得不一样，
 * 而看报错的人和看日志的人往往不是同一个人。成员目录同样要带上，理由见 `endpointLabel`；
 * 工具列表用 `、` 连接并逐项带成员前缀，因为一个路径可能被多个成员里的同名工具引用。
 */
export function bindingLabel(binding: UncoveredBinding): string {
  const prefix = binding.member === undefined || binding.member === '' ? '' : `${binding.member}:`
  const endpoint = endpointKey(binding.method, binding.path)
  // 没有工具列表时只输出端点：包根公开函数，外部会传空数组，
  // 而 `" → GET /api/x"` 那截前导箭头是「缺了左半边」的坏标签，不是「没有工具」的表达方式。
  if (binding.tools.length === 0) return endpoint
  return `${binding.tools.map((tool) => `${prefix}${tool}`).join('、')} → ${endpoint}`
}

/**
 * 装载期的数据范围盘点，两种策略共用。
 *
 * `require` 用 `undeclared` 与 `unsourced` 决定拦不拦；启动日志用 `global` 把
 * 「用户数据端点被标成 global」摆到明面上。`unsourced` 按「方法 + 路径」去重。
 */
export interface DataScopeReport {
  readonly endpoints: readonly DataScopeEndpoint[]
  readonly undeclared: readonly DataScopeEndpoint[]
  readonly global: readonly DataScopeEndpoint[]
  /** 出站路径没有任何 source 声明；按 path 去重。 */
  readonly unsourced: readonly UncoveredBinding[]
}

/** 编译选项：只影响装载期闸门，不影响运行期。 */
export interface CompileCapsetOptions {
  /** 缺省 `off`，保持既有行为。 */
  readonly dataScopePolicy?: DataScopePolicy
}

/** 成员里判不了、要等合并 registry 才能定性的核验目标（跨成员引用）。 */
export interface PendingVerify {
  readonly tool: string
  readonly target: string
  /** binding 文件，报问题时指回原文件。 */
  readonly file: string
}

/**
 * 资产层面的诊断：`missing`（声明了但能力缺失）、`degraded`（可用但受接口限制）、
 * `member-missing`（索引里的成员包缺文件）。
 *
 * 形状的**唯一来源**在 spec（`CapsetDiagnosticView`）：它随 `GET /capabilities` 过线，
 * 属于线上契约。这里只留一个别名，让运行期内部沿用旧名字；值域与注释都跟着 spec 走。
 */
export type CapsetDiagnostic = CapsetDiagnosticView

export interface CompiledMember {
  readonly dir: string
  readonly manifest: AssetManifest
  readonly toolCount: number
}

/** 单包编译产物。 */
export interface CompiledLeaf {
  readonly kind: 'leaf'
  readonly manifest: AssetManifest
  readonly registry: ToolRegistry
  readonly diagnostics: readonly CapsetDiagnostic[]
  /** 端点数据范围盘点；`require` 下在这里拦装载，`off` 下供启动日志统计。 */
  readonly dataScopes: DataScopeReport
  /**
   * 本包判不了的核验目标；`compileIndex` 按合并 registry 接着判。
   * 单包装载（没有兄弟成员会接手）时，调用方必须在装载期就判它失败——见 `loadCapset`。
   */
  readonly pendingVerifies: readonly PendingVerify[]
}

/** 组合编译产物：成员已展开成扁平注册表。 */
export interface CompiledIndex {
  readonly kind: 'index'
  readonly manifest: IndexManifest
  readonly registry: ToolRegistry
  readonly diagnostics: readonly CapsetDiagnostic[]
  readonly members: readonly CompiledMember[]
  /** 成员端点合并后的数据范围盘点。 */
  readonly dataScopes: DataScopeReport
}

export type CompiledCapset = CompiledLeaf | CompiledIndex

/** 已成功读取的成员。 */
export interface MemberCompileInput {
  readonly dir: string
  readonly compiled: CompiledLeaf
}

/** 读取失败的成员：optional 成员缺失走这里，降级为诊断。 */
export interface MissingMember {
  readonly dir: string
  readonly reason: string
}
