import Ajv2020 from 'ajv/dist/2020.js'
import type { Binding, CapsetManifest, ToolManifest } from '@eosway/lodestar-capset'
import { isWriteKind } from '@eosway/lodestar-spec'

import { ToolRegistry } from '../registry.js'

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
  readonly kind: 'degraded' | 'missing'
  readonly tool: string
  readonly reason: string
}

export interface CompiledCapset {
  readonly manifest: CapsetManifest
  readonly registry: ToolRegistry
  readonly diagnostics: readonly CapsetDiagnostic[]
}

interface JsonError {
  readonly instancePath?: string
  readonly message?: string
}

function issuesOf(validate: { errors?: JsonError[] | null }, file: string): CapsetIssue[] {
  return (validate.errors ?? []).map((error) => ({
    file,
    path: error.instancePath && error.instancePath.length > 0 ? error.instancePath : '/',
    message: error.message ?? 'invalid',
  }))
}

/**
 * 校验并编译一个包。
 *
 * 顺序固定：manifest → tools → bindings → 交叉校验 → 按 capabilities 过滤。
 * 任何一步有问题都抛 `CapsetLoadError`，不返回半成品。
 */
export function compileCapset(files: CapsetFiles, schemas: SchemaSet): CompiledCapset {
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  const validateCapset = ajv.compile(schemas.capset)
  const validateTool = ajv.compile(schemas.tool)
  const validateBinding = ajv.compile(schemas.binding)

  const issues: CapsetIssue[] = []
  const diagnostics: CapsetDiagnostic[] = []

  if (!validateCapset(files.manifest)) {
    issues.push(...issuesOf(validateCapset, 'capset.json'))
  }

  if (issues.length > 0) throw new CapsetLoadError(issues)

  const manifest = files.manifest as CapsetManifest
  const missing = new Set((manifest.capabilities.missing ?? []).map((entry) => entry.tool))

  for (const entry of manifest.capabilities.degraded ?? []) {
    diagnostics.push({ kind: 'degraded', tool: entry.tool, reason: entry.reason })
  }

  const tools = new Map<string, ToolManifest>()
  const toolFiles = new Map<string, string>()
  for (const [file, raw] of Object.entries(files.tools)) {
    if (!validateTool(raw)) {
      issues.push(...issuesOf(validateTool, `tools/${file}`))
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
  }

  const bindings = new Map<string, Binding>()
  const bindingFiles = new Map<string, string>()
  for (const [file, raw] of Object.entries(files.bindings)) {
    if (!validateBinding(raw)) {
      issues.push(...issuesOf(validateBinding, `bindings/${file}`))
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
  for (const [name, tool] of tools) registry.register({ manifest: tool, binding: bindings.get(name)! })

  return { manifest, registry, diagnostics }
}
