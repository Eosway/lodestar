import type { Binding } from './binding.js'
import { isIndexManifest, type AssetManifest, type CapsetManifest } from './capset.js'
import type { ToolManifest } from './tool.js'
import { describeError, isWriteKind } from '@eosway/lodestar-spec'

import { ToolRegistry, type InputValidator, type OutputValidator } from './registry.js'
import { assertDataScopePolicy, dataScopeReport } from './datascope.js'
import {
  CapsetLoadError,
  type CapsetDiagnostic,
  type CapsetFiles,
  type CapsetIssue,
  type CompileCapsetOptions,
  type CompiledLeaf,
  type PendingVerify,
  type SchemaSet,
} from './contracts.js'
import {
  compileInput,
  compileOutput,
  createValidators,
  enumLabelsIssues,
  extractPathProblem,
  issuesOf,
  pathParamIssues,
  queryDefaultsIssues,
  uiChartIssues,
  verifyIssues,
} from './validators.js'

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
  // 前端平面的工具不出站，它们的 binding 路径只是占位；盘点时要先把这些工具名摘出去，
  // 否则 `require` 策略会要求为每个 UI 工具声明一份不存在的 source。
  const frontendTools = new Set(
    Object.values(files.tools)
      .filter((raw): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null)
      .filter((raw) => raw.executionPlane === 'frontend' && typeof raw.name === 'string')
      .map((raw) => raw.name as string)
  )
  const dataScopes = dataScopeReport(manifest, undefined, files.bindings, frontendTools)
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
    // enumLabels 是资产输入的展示标签：非法必须在装载期拒绝，不能静默丢弃或带病启动。
    issues.push(...enumLabelsIssues(tool, `tools/${file}`))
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

    // 卡类别与可逆性不一致：资产声明「新增/修改/其它」却又说不可逆。
    // 这不算装载失败——卡照样能渲染，只是分级提示不可信，所以降级并说明，让人去改资产。
    // 反方向（不可逆 ⇒ delete/transition）**不**判：`device.command` 就是「不可逆但不是删除」。
    const card = tool.confirmation?.card
    // 需要与「删除型」区分开的是这三类：它们声称自己不是破坏性操作。
    // `transition` 不在其中——状态切换本来就可以是不可逆的（执行器一旦动作就回不去）。
    const harmless = card === 'create' || card === 'update' || card === 'other'
    if (harmless && tool.reversibility === 'irreversible') {
      diagnostics.push({
        kind: 'degraded',
        tool: tool.name,
        reason: `确认卡类别是 ${card}，但 reversibility 是 irreversible：分级渲染会低估这次操作的破坏性`,
      })
    }

    try {
      inputs.set(tool.name, compileInput(validators.ajv, tool))
    } catch (error) {
      issues.push({
        file: `tools/${file}`,
        path: '/inputSchema',
        message: `inputSchema 无法编译：${describeError(error)}`,
      })
    }

    try {
      outputs.set(tool.name, compileOutput(validators.ajv, tool))
    } catch (error) {
      issues.push({
        file: `tools/${file}`,
        path: '/outputSchema',
        message: `outputSchema 无法编译：${describeError(error)}`,
      })
    }

    // `ui.chart` 的取值路径与 `extract` 同一套语法：资产写错一个点号，应该在装载期就说，
    // 而不是等面板画出空图再回头查。
    issues.push(...uiChartIssues(tool, `tools/${file}`))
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
    issues.push(...queryDefaultsIssues(tool, binding, extractFile, validators.ajv))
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
