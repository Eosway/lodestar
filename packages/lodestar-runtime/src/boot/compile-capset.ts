import Ajv2020 from 'ajv/dist/2020.js'
import { isIndexManifest, type AssetManifest, type Binding, type CapsetManifest, type IndexManifest, type ToolManifest } from '@eosway/lodestar-capset'
import { resolvePath } from '@eosway/lodestar-core'
import { isWriteKind } from '@eosway/lodestar-spec'

import { ToolRegistry, type InputValidator, type OutputValidator } from '../registry.js'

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

export class CapsetLoadError extends Error {
  readonly issues: readonly CapsetIssue[]

  constructor(issues: readonly CapsetIssue[]) {
    super(`capset 校验失败，共 ${issues.length} 处问题`)
    this.name = 'CapsetLoadError'
    this.issues = issues
  }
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
}

/** 组合编译产物：成员已展开成扁平注册表。 */
export interface CompiledIndex {
  readonly kind: 'index'
  readonly manifest: IndexManifest
  readonly registry: ToolRegistry
  readonly diagnostics: readonly CapsetDiagnostic[]
  readonly members: readonly CompiledMember[]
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

function issuesOf(validators: Validators, kind: 'capset' | 'tool' | 'binding', file: string): CapsetIssue[] {
  return (validators.errorsOf(kind) ?? []).map((error) => ({
    file,
    path: error.instancePath && error.instancePath.length > 0 ? error.instancePath : '/',
    message: error.message ?? 'invalid',
  }))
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
export function compileCapset(files: CapsetFiles, schemas: SchemaSet): CompiledLeaf {
  const validators = createValidators(schemas)
  const issues: CapsetIssue[] = []
  const diagnostics: CapsetDiagnostic[] = []

  if (!validators.capset(files.manifest)) {
    issues.push(...issuesOf(validators, 'capset', 'capset.json'))
  }

  if (issues.length > 0) throw new CapsetLoadError(issues)

  if (isIndexManifest(files.manifest)) {
    throw new CapsetLoadError([{ file: 'capset.json', path: '/members', message: '装配清单不能作为资产编译，成员目录不允许声明 members' }])
  }

  const manifest = files.manifest as AssetManifest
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
    if (isWriteKind(tool.kind) && binding.request.successWhen === undefined && binding.verify === undefined) {
      issues.push({ file: bindingFiles.get(name) ?? `bindings/${name}.json`, path: '/request', message: `写类工具必须声明 successWhen 或 verify：${name}` })
    }

    const extractFile = bindingFiles.get(name) ?? `bindings/${name}.json`
    for (const [key, expression] of Object.entries(binding.request.extract ?? {})) {
      const problem = extractPathProblem(expression)
      if (problem !== undefined) {
        issues.push({ file: extractFile, path: `/request/extract/${key}`, message: `extract 表达式非法：${String(expression)}（${problem}）` })
      }
    }

    const verifyTool = binding.verify?.tool
    if (verifyTool !== undefined) {
      const target = tools.get(verifyTool)
      if (!target) {
        issues.push({ file: bindingFiles.get(name) ?? `bindings/${name}.json`, path: '/verify/tool', message: `核验工具不存在：${verifyTool}` })
      } else if (isWriteKind(target.kind)) {
        issues.push({ file: bindingFiles.get(name) ?? `bindings/${name}.json`, path: '/verify/tool', message: `核验工具必须是只读工具：${verifyTool}` })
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

  return { kind: 'leaf', manifest, registry, diagnostics }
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
  missingMembers: readonly MissingMember[] = []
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

  if (issues.length > 0) throw new CapsetLoadError(issues)

  return { kind: 'index', manifest, registry, diagnostics, members: mergedMembers }
}
