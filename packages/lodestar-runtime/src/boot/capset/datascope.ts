import type { AssetManifest, Binding, CapsetSource, ToolManifest } from '@eosway/lodestar-capset'
import { isWriteKind } from '@eosway/lodestar-spec'

import { placeholdersOf } from '../../path-template.js'
import {
  CapsetLoadError,
  type CapsetIssue,
  type DataScopeEndpoint,
  type DataScopePolicy,
  type DataScopeReport,
  type MemberCompileInput,
  type PendingVerify,
  type UncoveredBinding,
} from './contracts.js'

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
export function pathParamIssues(binding: Binding, file: string): CapsetIssue[] {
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
export function verifyIssues(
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
export function mergeDataScopes(members: readonly MemberCompileInput[]): DataScopeReport {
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
export function assertDataScopePolicy(report: DataScopeReport, policy: DataScopePolicy): void {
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
