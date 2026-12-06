import { isIndexManifest } from '@eosway/lodestar-capset'
import { isWriteKind } from '@eosway/lodestar-spec'

import { ToolRegistry } from '../../registry.js'
import { assertDataScopePolicy, mergeDataScopes } from './datascope.js'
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
  type SchemaSet,
} from './contracts.js'
import { createValidators, issuesOf } from './validators.js'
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
