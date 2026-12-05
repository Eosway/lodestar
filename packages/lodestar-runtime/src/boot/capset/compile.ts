import { isIndexManifest, type AssetManifest, type Binding, type CapsetManifest, type ToolManifest } from '@eosway/lodestar-capset'
import { isWriteKind } from '@eosway/lodestar-spec'

import { ToolRegistry, type InputValidator, type OutputValidator } from '../../registry.js'
import { assertDataScopePolicy, dataScopeReport, mergeDataScopes, pathParamIssues, verifyIssues } from './datascope.js'
import {
  CapsetLoadError,
  type CapsetDiagnostic,
  type CapsetFiles,
  type CapsetIssue,
  type CompileCapsetOptions,
  type CompiledIndex,
  type CompiledLeaf,
  type CompiledMember,
  type MemberCompileInput,
  type MissingMember,
  type PendingVerify,
  type SchemaSet,
} from './contracts.js'
import { compileInput, compileOutput, createValidators, extractPathProblem, issuesOf } from './validators.js'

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
