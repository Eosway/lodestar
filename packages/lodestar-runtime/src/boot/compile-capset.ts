import Ajv2020 from 'ajv/dist/2020.js'
import {
  isIndexManifest,
  type AssetManifest,
  type Binding,
  type CapsetManifest,
  type CapsetSource,
  type IndexManifest,
  type ToolManifest,
} from '@eosway/lodestar-capset'
import { resolvePath } from '@eosway/lodestar-core'
import { isWriteKind } from '@eosway/lodestar-spec'

import { ToolRegistry, type InputValidator, type OutputValidator } from '../registry.js'
import { placeholdersOf } from '../path-template.js'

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

function endpointOf(name: string, source: CapsetSource, member: string | undefined): DataScopeEndpoint {
  return {
    name,
    method: source.method,
    path: source.path,
    ...(member === undefined ? {} : { member }),
    ...(source.dataScope === undefined ? {} : { dataScope: source.dataScope }),
  }
}

/** 覆盖判定的键：方法与路径一起比，占位路径逐字比。 */
function scopeKey(method: string, path: string): string {
  return `${method} ${path}`
}

/** 整段就是一个占位（`{id}`），而不只是含占位。 */
const PLACEHOLDER_SEGMENT = /^\{[A-Za-z][A-Za-z0-9]*\}$/

type TemplateMatch = 'identical' | 'placeholder' | 'different'

/**
 * 比较两个路径模板：逐字相同 / 只差占位名 / 不同。
 *
 * 不做正则归一：`/api/device/{deviceId}` 与 `/api/device/{id}` 是两份不同的模板串，
 * 出站路径由 binding 的 `pathParams` 填，模板不一致就是配置错，不能靠「反正是占位」放过。
 */
function compareTemplate(left: string, right: string): TemplateMatch {
  if (left === right) return 'identical'

  const leftSegments = left.split('/')
  const rightSegments = right.split('/')
  if (leftSegments.length !== rightSegments.length) return 'different'

  let placeholderOnly = false
  for (let index = 0; index < leftSegments.length; index += 1) {
    if (leftSegments[index] === rightSegments[index]) continue
    if (!PLACEHOLDER_SEGMENT.test(leftSegments[index]) || !PLACEHOLDER_SEGMENT.test(rightSegments[index])) return 'different'
    placeholderOnly = true
  }
  return placeholderOnly ? 'placeholder' : 'identical'
}

interface BindingEndpoint {
  readonly tools: string[]
  readonly method: string
  readonly path: string
}

/**
 * 从 binding 原料里抽「方法 + 路径 → 工具」。
 *
 * 这里按未校验对象取字段：形状错误由编译循环的 schema 校验负责报，
 * 盘点不做第二套校验，字段缺失就跳过。同一端点被多个工具引用时合成一条并列出全部工具。
 */
function bindingEndpoints(bindings: Readonly<Record<string, unknown>>): readonly BindingEndpoint[] {
  const seen = new Map<string, BindingEndpoint>()
  for (const raw of Object.values(bindings)) {
    if (typeof raw !== 'object' || raw === null) continue

    const tool = (raw as { tool?: unknown }).tool
    const request = (raw as { request?: unknown }).request
    if (typeof tool !== 'string' || typeof request !== 'object' || request === null) continue

    const method = (request as { method?: unknown }).method
    const path = (request as { path?: unknown }).path
    if (typeof method !== 'string' || typeof path !== 'string') continue

    const key = scopeKey(method, path)
    const existing = seen.get(key)
    if (existing !== undefined) {
      if (!existing.tools.includes(tool)) existing.tools.push(tool)
      continue
    }

    seen.set(key, { tools: [tool], method, path })
  }
  return [...seen.values()]
}

/**
 * 占位与 `pathParams` 必须双向对齐：少写值会让出站路径缺段，多写值说明模板串本身写错了。
 * 这是结构性错误，与 dataScope 策略无关，任何策略下都报。
 */
function pathParamIssues(binding: Binding, file: string): CapsetIssue[] {
  const used = placeholdersOf(binding.request.path)
  const declared = Object.keys(binding.request.pathParams ?? {})
  const issues: CapsetIssue[] = []

  for (const name of used) {
    if (!declared.includes(name)) {
      issues.push({
        file,
        path: `/bindings/${binding.tool}/request/pathParams`,
        message: `路径占位 {${name}} 没有在 pathParams 中给值：${binding.tool}`,
      })
    }
  }

  for (const name of declared) {
    if (!used.includes(name)) {
      issues.push({
        file,
        path: `/bindings/${binding.tool}/request/pathParams`,
        message: `pathParams 里的 ${name} 不是路径占位：${binding.tool}`,
      })
    }
  }

  return issues
}

/**
 * 写类工具必须有后置核验：`verify` 回答「写完之后凭什么认为它生效了」，没有它只能靠后端口头保证。
 *
 * 目标必须是只读工具。目标**在不在**这里不下结论：成员是各自编译的，兄弟成员的工具这时还看不见，
 * 缺的那一半交给 `compileIndex` 按合并后的 registry 判（见 `pendingVerifies`）。
 */
function verifyIssues(
  tool: ToolManifest,
  binding: Binding,
  file: string,
  tools: ReadonlyMap<string, ToolManifest>
): { readonly issues: CapsetIssue[]; readonly pending?: PendingVerify } {
  const verify = binding.verify
  if (verify === undefined) {
    if (!isWriteKind(tool.kind)) return { issues: [] }
    return { issues: [{ file, path: `/bindings/${tool.name}/verify`, message: `写类工具必须声明后置核验 verify：${tool.name}` }] }
  }

  const target = tools.get(verify.tool)
  if (!target) {
    return { issues: [], pending: { tool: tool.name, target: verify.tool, file } }
  }
  if (isWriteKind(target.kind)) {
    return { issues: [{ file, path: `/bindings/${tool.name}/verify/tool`, message: `核验工具必须是只读工具：${verify.tool}` }] }
  }
  return { issues: [] }
}

function uncoveredOf(manifest: AssetManifest, member: string | undefined, bindings: Readonly<Record<string, unknown>>): readonly UncoveredBinding[] {
  const sources = Object.entries(manifest.sources ?? {})
  const declared = new Set(sources.map(([, source]) => scopeKey(source.method, source.path)))

  return bindingEndpoints(bindings)
    .filter((binding) => !declared.has(scopeKey(binding.method, binding.path)))
    .map((binding) => {
      // 同方法下若只有占位名不同，报错方向应当是「改模板」而不是「去建 source」。
      const mismatch = sources.find(([, source]) => source.method === binding.method && compareTemplate(source.path, binding.path) === 'placeholder')
      return {
        tools: binding.tools,
        method: binding.method,
        path: binding.path,
        ...(mismatch === undefined ? {} : { mismatch: { source: mismatch[0], path: mismatch[1].path } }),
        ...(member === undefined ? {} : { member }),
      }
    })
}

function reportOf(endpoints: readonly DataScopeEndpoint[], unsourced: readonly UncoveredBinding[] = []): DataScopeReport {
  return {
    endpoints,
    undeclared: endpoints.filter((endpoint) => endpoint.dataScope === undefined),
    global: endpoints.filter((endpoint) => endpoint.dataScope === 'global'),
    unsourced,
  }
}

/**
 * 盘点一份资产清单声明的端点，并核对 binding 的出站路径有没有声明。
 *
 * `member` 用于在装配层面区分同名单；`bindings` 传原始 binding 记录（文件 → 内容）。
 */
export function dataScopeReport(manifest: AssetManifest, member?: string, bindings: Readonly<Record<string, unknown>> = {}): DataScopeReport {
  const endpoints = Object.entries(manifest.sources ?? {}).map(([name, source]) => endpointOf(name, source, member))
  return reportOf(endpoints, uncoveredOf(manifest, member, bindings))
}

/** 装配层的合并盘点：成员报告拼成一份，并补上成员目录。 */
function mergeDataScopes(members: readonly MemberCompileInput[]): DataScopeReport {
  const endpoints = members.flatMap((input) => input.compiled.dataScopes.endpoints.map((endpoint) => ({ ...endpoint, member: input.dir })))
  const unsourced = members.flatMap((input) => input.compiled.dataScopes.unsourced.map((binding) => ({ ...binding, member: input.dir })))
  return reportOf(endpoints, unsourced)
}

function endpointLabel(endpoint: DataScopeEndpoint): string {
  return endpoint.member === undefined ? endpoint.name : `${endpoint.member}:${endpoint.name}`
}

function bindingLabel(binding: UncoveredBinding): string {
  const prefix = binding.member === undefined ? '' : `${binding.member}:`
  const tools = binding.tools.map((tool) => `${prefix}${tool}`).join('、')
  return `${tools} → ${scopeKey(binding.method, binding.path)}`
}

function unsourcedIssue(binding: UncoveredBinding): CapsetIssue {
  const message =
    binding.mismatch === undefined
      ? `工具 ${binding.tools.join('、')} 的出站路径 ${scopeKey(binding.method, binding.path)} 未在 sources 中声明（或该 source 缺 dataScope）`
      : `工具 ${binding.tools.join('、')} 的出站路径 ${scopeKey(binding.method, binding.path)} 与 sources 里的 ${binding.mismatch.source} ${scopeKey(binding.method, binding.mismatch.path)} 只差占位名，模板串必须逐字一致`

  return { file: 'capset.json', path: `/bindings/${binding.tools[0]}/request/path`, message }
}

/**
 * 按策略放行或拦下装载。
 *
 * 两类缺陷：声明了但没表态（`undeclared`）、真出站的端点根本没声明（`unsourced`）。
 * 只校验「有没有表态」，不校验「表态成什么」：`actor` 与 `global` 都放行。
 */
function assertDataScopePolicy(report: DataScopeReport, policy: DataScopePolicy): void {
  if (policy !== 'require') return
  if (report.undeclared.length === 0 && report.unsourced.length === 0) return

  const issues: CapsetIssue[] = [
    ...report.undeclared.map((endpoint) => ({
      file: 'capset.json',
      path: `/sources/${endpoint.name}/dataScope`,
      message: `端点源 ${endpoint.name} 缺少 dataScope 声明，require 策略下必须写明 actor 或 global`,
    })),
    ...report.unsourced.map(unsourcedIssue),
  ]

  const reasons = [
    ...(report.undeclared.length === 0 ? [] : [`端点源 ${report.undeclared.map(endpointLabel).join('、')} 缺少 dataScope 声明`]),
    ...(report.unsourced.length === 0 ? [] : [`绑定 ${report.unsourced.map(bindingLabel).join('、')} 的出站端点与 sources 不匹配`]),
  ]

  throw new CapsetLoadError(issues, { reason: reasons.join('；'), dataScopes: report })
}

export interface CapsetDiagnostic {
  readonly kind: 'degraded' | 'missing' | 'member-missing'
  readonly source?: string
  readonly tool?: string
  readonly reason: string
}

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

/** extract 只接受 $.a.b 或 $.a[*].b 形式的路径。 */

interface JsonError {
  readonly instancePath?: string
  readonly message?: string
  /** ajv 只对部分关键字给：`required` 时 `params.missingProperty` 就是缺的那个键名。 */
  readonly keyword?: string
  readonly params?: Record<string, unknown>
}

interface Validators {
  readonly ajv: Ajv2020
  readonly capset: (value: unknown) => boolean
  readonly tool: (value: unknown) => boolean
  readonly binding: (value: unknown) => boolean
  readonly errorsOf: (kind: 'capset' | 'tool' | 'binding') => readonly JsonError[] | null | undefined
}

function createValidators(schemas: SchemaSet): Validators {
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  const capset = ajv.compile(schemas.capset)
  const tool = ajv.compile(schemas.tool)
  const binding = ajv.compile(schemas.binding)

  return {
    ajv,
    capset: (value) => capset(value),
    tool: (value) => tool(value),
    binding: (value) => binding(value),
    errorsOf: (kind) => (kind === 'capset' ? capset.errors : kind === 'tool' ? tool.errors : binding.errors),
  }
}

/**
 * 把 ajv 错误转成 issue。
 *
 * `required` 类错误的 `instancePath` 只指到对象本身（`/audit`），缺的是哪个键只在 message 里，
 * 调用方按路径定位不到具体字段，所以这里把缺失键名接到 path 上（`/audit/logInput`）。
 */
function issuesOf(validators: Validators, kind: 'capset' | 'tool' | 'binding', file: string): CapsetIssue[] {
  return (validators.errorsOf(kind) ?? []).map((error) => {
    const where = error.instancePath ?? ''
    // `required` 类错误的 instancePath 只指到对象本身（`/audit`），缺的是哪个键只在 params 里，
    // 调用方按路径定位不到具体字段，所以把缺失键名接到 path 上（`/audit/logInput`）。
    const missing = error.keyword === 'required' ? (error.params as Record<string, unknown>).missingProperty : undefined
    const path = typeof missing === 'string' && missing.length > 0 ? `${where}/${missing}` : where.length > 0 ? where : '/'

    return { file, path, message: error.message ?? 'invalid' }
  })
}

/**
 * 校验 extract 表达式：必须以 `$` 开头，且能被 core 的路径解析器接受。
 *
 * 直接复用 `resolvePath`，保证编译期与运行期只有一套语法。
 */
function extractPathProblem(expression: unknown): string | undefined {
  if (typeof expression !== 'string') return '必须是字符串'
  if (!expression.startsWith('$')) return '必须以 $ 开头'

  try {
    resolvePath({}, expression)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** 按工具自己的 inputSchema 编译入参校验器，启动期一次完成。 */
function compileInput(ajv: Ajv2020, tool: ToolManifest): InputValidator {
  const validate = ajv.compile(tool.inputSchema)

  return (value) => {
    if (validate(value)) return { ok: true }

    return {
      ok: false,
      errors: (validate.errors ?? []).map((error) => {
        const where = error.instancePath.length > 0 ? error.instancePath : '/'
        const extra = (error.params as { additionalProperty?: string } | undefined)?.additionalProperty
        return extra === undefined ? `${where} ${error.message ?? 'invalid'}` : `${where} 不允许未知字段 ${extra}`
      }),
    }
  }
}

/**
 * 按工具自己的 outputSchema 编译出参校验器，启动期一次完成。
 *
 * {} 天然接受一切，不需要为「没声明」造特例。
 */
function compileOutput(ajv: Ajv2020, tool: ToolManifest): OutputValidator {
  const validate = ajv.compile(tool.outputSchema)

  return (value) => {
    if (validate(value)) return { ok: true }

    const [first] = validate.errors ?? []
    if (first === undefined) return { ok: false, error: '输出不符合 outputSchema' }

    const where = first.instancePath.length > 0 ? first.instancePath : '/'
    return { ok: false, error: `outputSchema ${where} ${first.message ?? 'invalid'}` }
  }
}

/**
 * 只校验清单形态，不编译。
 *
 * 加载器在读取成员目录前必须先走这一步，确保 `members[].dir` 已通过目录名约束。
 */
export function validateManifest(value: unknown, schemas: SchemaSet): CapsetManifest {
  const validators = createValidators(schemas)

  if (!validators.capset(value)) throw new CapsetLoadError(issuesOf(validators, 'capset', 'capset.json'))
  return value as CapsetManifest
}

/**
 * 校验并编译一个资产清单。
 *
 * 顺序固定：manifest → tools → bindings → 交叉校验 → 按 capabilities 过滤。
 * 任何一步有问题都抛 `CapsetLoadError`，不返回半成品。
 */
export function compileCapset(files: CapsetFiles, schemas: SchemaSet, options: CompileCapsetOptions = {}): CompiledLeaf {
  const validators = createValidators(schemas)
  const issues: CapsetIssue[] = []
  const diagnostics: CapsetDiagnostic[] = []
  const pendingVerifies: PendingVerify[] = []

  if (!validators.capset(files.manifest)) {
    issues.push(...issuesOf(validators, 'capset', 'capset.json'))
  }

  if (issues.length > 0) throw new CapsetLoadError(issues)

  if (isIndexManifest(files.manifest)) {
    throw new CapsetLoadError([{ file: 'capset.json', path: '/members', message: '装配清单不能作为资产编译，成员目录不允许声明 members' }])
  }

  const manifest = files.manifest as AssetManifest
  const dataScopes = dataScopeReport(manifest, undefined, files.bindings)
  assertDataScopePolicy(dataScopes, options.dataScopePolicy ?? 'off')

  const missing = new Set((manifest.capabilities.missing ?? []).map((entry) => entry.tool))

  for (const entry of manifest.capabilities.degraded ?? []) {
    diagnostics.push({ kind: 'degraded', tool: entry.tool, reason: entry.reason })
  }

  const tools = new Map<string, ToolManifest>()
  const toolFiles = new Map<string, string>()
  const inputs = new Map<string, InputValidator>()
  const outputs = new Map<string, OutputValidator>()
  for (const [file, raw] of Object.entries(files.tools)) {
    if (!validators.tool(raw)) {
      issues.push(...issuesOf(validators, 'tool', `tools/${file}`))
      continue
    }

    const tool = raw as ToolManifest
    if (missing.has(tool.name)) {
      const reason = manifest.capabilities.missing?.find((entry) => entry.tool === tool.name)?.reason ?? 'missing'
      diagnostics.push({ kind: 'missing', tool: tool.name, reason })
      continue
    }

    if (tools.has(tool.name)) {
      issues.push({ file: `tools/${file}`, path: '/name', message: `工具名重复：${tool.name}` })
      continue
    }
    tools.set(tool.name, tool)
    toolFiles.set(tool.name, `tools/${file}`)

    try {
      inputs.set(tool.name, compileInput(validators.ajv, tool))
    } catch (error) {
      issues.push({
        file: `tools/${file}`,
        path: '/inputSchema',
        message: `inputSchema 无法编译：${error instanceof Error ? error.message : String(error)}`,
      })
    }

    try {
      outputs.set(tool.name, compileOutput(validators.ajv, tool))
    } catch (error) {
      issues.push({
        file: `tools/${file}`,
        path: '/outputSchema',
        message: `outputSchema 无法编译：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  const bindings = new Map<string, Binding>()
  const bindingFiles = new Map<string, string>()
  for (const [file, raw] of Object.entries(files.bindings)) {
    if (!validators.binding(raw)) {
      issues.push(...issuesOf(validators, 'binding', `bindings/${file}`))
      continue
    }
    const tool = (raw as Binding).tool
    if (bindings.has(tool)) {
      issues.push({ file: `bindings/${file}`, path: '/tool', message: `绑定重复：${tool}` })
      continue
    }
    bindings.set(tool, raw as Binding)
    bindingFiles.set(tool, `bindings/${file}`)
  }

  const supported = new Set(manifest.capabilities.supported)
  const degraded = new Set((manifest.capabilities.degraded ?? []).map((entry) => entry.tool))

  for (const name of tools.keys()) {
    if (!bindings.has(name)) {
      issues.push({ file: toolFiles.get(name) ?? `tools/${name}.json`, path: '/name', message: `缺少同名绑定：${name}` })
    }
    if (!supported.has(name) && !missing.has(name)) {
      issues.push({ file: toolFiles.get(name) ?? `tools/${name}.json`, path: '/name', message: `工具未在 capabilities 中声明：${name}` })
    }
  }

  for (const name of supported) {
    if (missing.has(name)) {
      issues.push({ file: 'capset.json', path: '/capabilities', message: `能力同时出现在 supported 与 missing：${name}` })
    } else if (!tools.has(name)) {
      issues.push({ file: 'capset.json', path: '/capabilities/supported', message: `声明支持的能力没有工具：${name}` })
    }
  }

  for (const name of degraded) {
    if (missing.has(name)) {
      issues.push({ file: 'capset.json', path: '/capabilities', message: `能力同时出现在 degraded 与 missing：${name}` })
    }
  }

  for (const name of bindings.keys()) {
    if (!tools.has(name) && !missing.has(name)) {
      issues.push({ file: bindingFiles.get(name) ?? `bindings/${name}.json`, path: '/tool', message: `绑定的工具不存在：${name}` })
    }
  }

  for (const [name, tool] of tools) {
    const binding = bindings.get(name)
    if (!binding) continue

    const method = binding.request.method
    if (isWriteKind(tool.kind) && method === 'GET') {
      issues.push({ file: bindingFiles.get(name) ?? `bindings/${name}.json`, path: '/request/method', message: `写类工具不能使用 GET：${name}` })
    }
    if (!isWriteKind(tool.kind) && ['PUT', 'PATCH', 'DELETE'].includes(method)) {
      issues.push({ file: bindingFiles.get(name) ?? `bindings/${name}.json`, path: '/request/method', message: `只读工具不能使用 ${method}：${name}` })
    }

    const extractFile = bindingFiles.get(name) ?? `bindings/${name}.json`
    const verifyCheck = verifyIssues(tool, binding, extractFile, tools)
    issues.push(...verifyCheck.issues)
    if (verifyCheck.pending !== undefined) pendingVerifies.push(verifyCheck.pending)
    issues.push(...pathParamIssues(binding, extractFile))
    for (const [key, expression] of Object.entries(binding.request.extract ?? {})) {
      const problem = extractPathProblem(expression)
      if (problem !== undefined) {
        issues.push({ file: extractFile, path: `/request/extract/${key}`, message: `extract 表达式非法：${String(expression)}（${problem}）` })
      }
    }

    if (!tool.name.startsWith(`${tool.domain}.`)) {
      issues.push({ file: toolFiles.get(name) ?? `tools/${name}.json`, path: '/name', message: `工具名必须以 domain 开头：${tool.name}` })
    }
  }

  for (const entry of manifest.capabilities.degraded ?? []) {
    if (!tools.has(entry.tool)) {
      issues.push({ file: 'capset.json', path: '/capabilities/degraded', message: `degraded 工具不存在：${entry.tool}` })
    }
  }

  if (issues.length > 0) throw new CapsetLoadError(issues)

  const registry = new ToolRegistry()
  for (const [name, tool] of tools)
    registry.register({ manifest: tool, binding: bindings.get(name)!, validateInput: inputs.get(name), validateOutput: outputs.get(name) })

  return { kind: 'leaf', manifest, registry, diagnostics, dataScopes, pendingVerifies }
}

/**
 * 校验并编译一份装配清单。
 *
 * 成员已在加载阶段展开成 `CompiledLeaf`；这里只做合并与冲突检测，
 * 产物是扁平注册表，运行期不感知成员层级。
 */
export function compileIndex(
  files: CapsetFiles,
  members: readonly MemberCompileInput[],
  schemas: SchemaSet,
  missingMembers: readonly MissingMember[] = [],
  options: CompileCapsetOptions = {}
): CompiledIndex {
  const validators = createValidators(schemas)
  const issues: CapsetIssue[] = []

  if (!validators.capset(files.manifest)) {
    issues.push(...issuesOf(validators, 'capset', 'capset.json'))
  }
  if (issues.length > 0) throw new CapsetLoadError(issues)

  if (!isIndexManifest(files.manifest)) {
    throw new CapsetLoadError([{ file: 'capset.json', path: '/members', message: '装配清单必须声明 members' }])
  }
  const manifest = files.manifest

  if (Object.keys(files.tools).length > 0) {
    issues.push({ file: 'capset.json', path: '/', message: '装配清单目录不允许包含 tools/' })
  }
  if (Object.keys(files.bindings).length > 0) {
    issues.push({ file: 'capset.json', path: '/', message: '装配清单目录不允许包含 bindings/' })
  }

  const byDir = new Map<string, CompiledLeaf>()
  for (const input of members) byDir.set(input.dir, input.compiled)

  const missingByDir = new Map<string, string>()
  for (const entry of missingMembers) missingByDir.set(entry.dir, entry.reason)

  const dataScopes = mergeDataScopes(members)
  assertDataScopePolicy(dataScopes, options.dataScopePolicy ?? 'off')

  const registry = new ToolRegistry()
  const mergedMembers: CompiledMember[] = []
  const diagnostics: CapsetDiagnostic[] = []
  const seenDirs = new Set<string>()
  const memberNameOwners = new Map<string, string>()
  const toolOwners = new Map<string, string>()

  for (const ref of manifest.members) {
    if (seenDirs.has(ref.dir)) {
      issues.push({ file: 'capset.json', path: '/members', message: `成员目录重复：${ref.dir}` })
      continue
    }
    seenDirs.add(ref.dir)

    const missingReason = missingByDir.get(ref.dir)
    if (missingReason !== undefined) {
      diagnostics.push({ kind: 'member-missing', source: ref.dir, reason: missingReason })
      continue
    }

    const compiled = byDir.get(ref.dir)
    if (compiled === undefined) {
      issues.push({ source: ref.dir, file: 'capset.json', path: '/members', message: `成员未装载：${ref.dir}` })
      continue
    }

    const nameOwner = memberNameOwners.get(compiled.manifest.name)
    if (nameOwner !== undefined) {
      issues.push({
        source: ref.dir,
        file: 'capset.json',
        path: '/name',
        message: `成员包名重复：${compiled.manifest.name}（${nameOwner} 与 ${ref.dir}）`,
      })
      continue
    }
    memberNameOwners.set(compiled.manifest.name, ref.dir)

    for (const tool of compiled.registry.values()) {
      const toolName = tool.manifest.name
      const owner = toolOwners.get(toolName)
      if (owner !== undefined) {
        issues.push({
          source: ref.dir,
          file: 'tools/',
          path: '/name',
          message: `工具名冲突：${toolName}（成员 ${owner} 与 ${ref.dir}）`,
        })
        continue
      }
      toolOwners.set(toolName, ref.dir)
      registry.register({
        manifest: tool.manifest,
        binding: tool.binding,
        provenance: { capset: compiled.manifest.name, version: compiled.manifest.version, dir: ref.dir },
        validateInput: tool.validateInput,
        validateOutput: tool.validateOutput,
      })
    }

    for (const diagnostic of compiled.diagnostics) {
      diagnostics.push({ ...diagnostic, source: ref.dir })
    }

    mergedMembers.push({ dir: ref.dir, manifest: compiled.manifest, toolCount: compiled.registry.names().length })
  }

  // 成员各自编译时看不见兄弟工具，核验目标到这里按合并后的 registry 一次性定性。
  // 缺席的 optional 成员里可能就住着这个目标：那它其实不是可选的，文案要把这层说清楚，
  // 否则「核验工具不存在」会让人去改 verify，而真正该做的是把成员补上。
  const absentOptionals = missingMembers.map((entry) => entry.dir)
  for (const input of members) {
    for (const pending of input.compiled.pendingVerifies) {
      const target = registry.get(pending.target)
      if (target === undefined) {
        issues.push({
          source: input.dir,
          file: pending.file,
          path: `/bindings/${pending.tool}/verify/tool`,
          message:
            absentOptionals.length === 0
              ? `核验工具不存在：${pending.target}`
              : `核验工具不存在：${pending.target}；缺席的可选成员 ${absentOptionals.join('、')} 若包含该核验目标，则因为核验依赖，它事实上是必需的`,
        })
        continue
      }
      if (isWriteKind(target.manifest.kind)) {
        issues.push({
          source: input.dir,
          file: pending.file,
          path: `/bindings/${pending.tool}/verify/tool`,
          message: `核验工具必须是只读工具：${pending.target}`,
        })
      }
    }
  }

  if (issues.length > 0) throw new CapsetLoadError(issues)

  return { kind: 'index', manifest, registry, diagnostics, members: mergedMembers, dataScopes }
}
