import Ajv2020 from 'ajv/dist/2020.js'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { resolvePath } from '@eosway/lodestar-core'
import { describeError, isWriteKind } from '@eosway/lodestar-spec'

import { placeholdersOf } from '../../path-template.js'
import type { InputValidator, OutputValidator } from '../../registry.js'
import type { CapsetIssue, PendingVerify, SchemaSet } from './contracts.js'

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

export function createValidators(schemas: SchemaSet): Validators {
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
export function issuesOf(validators: Validators, kind: 'capset' | 'tool' | 'binding', file: string): CapsetIssue[] {
  return (validators.errorsOf(kind) ?? []).map((error) => {
    const where = error.instancePath ?? ''
    // `required` 类错误的 instancePath 只指到对象本身（`/audit`），缺的是哪个键只在 params 里，
    // 调用方按路径定位不到具体字段，所以把缺失键名接到 path 上（`/audit/logInput`）。
    const missing = error.keyword === 'required' ? (error.params as Record<string, unknown>).missingProperty : undefined
    const path = typeof missing === 'string' && missing.length > 0 ? `${where}/${missing}` : where.length > 0 ? where : '/'

    // `enum` 类错误的原因也只写在 params 里（ajv 的 message 是「must be equal to one of the
    // allowed values」）。不把允许值带上，读错误的人得去翻 schema 才知道该写什么。
    const allowed = error.keyword === 'enum' ? (error.params as Record<string, unknown>).allowedValues : undefined
    const message = error.message ?? 'invalid'
    const detail = Array.isArray(allowed) && allowed.length > 0 ? ` (${allowed.map(String).join(' | ')})` : ''

    return { file, path, message: `${message}${detail}` }
  })
}

/**
 * 校验 extract 表达式：必须以 `$` 开头，且能被 core 的路径解析器接受。
 *
 * 直接复用 `resolvePath`，保证编译期与运行期只有一套语法。
 */
/** extract 只接受 $.a.b 或 $.a[*].b 形式的路径。 */
export function extractPathProblem(expression: unknown): string | undefined {
  if (typeof expression !== 'string') return '必须是字符串'
  if (!expression.startsWith('$')) return '必须以 $ 开头'

  try {
    resolvePath({}, expression)
    return undefined
  } catch (error) {
    return describeError(error)
  }
}

/**
 * 校验 `ui.chart` 的取值路径：与 `extract` 同一套语法（`$.a.b` / `$.a[*].b`）。
 *
 * 为什么装载期就拦：渲染期才报错会把「曲线画不出来」变成一个界面 bug，而它其实是资产写错了字段。
 * 形状（键名、类型、enum、必填项）由 `tool.schema.json` 的 `$defs.chart` 保证，本函数管两件
 * 跨字段的事：取值路径的语法，以及「饼图恰好一个系列」。
 */
export function uiChartIssues(tool: ToolManifest, file: string): CapsetIssue[] {
  const chart = tool.ui?.['chart']
  if (chart === undefined) return []

  // 形状已过 schema；这里只把未知结构当「没声明」，不重复判定一遍键名与类型。
  if (typeof chart !== 'object' || chart === null) return []
  const entry = chart as { kind?: unknown; x?: unknown; series?: unknown }
  const issues: CapsetIssue[] = []

  // 饼图只有一个数据系列：多条没有意义，装载期报错比让面板随机挑一条诚实。
  // 数量上界（8）由 schema 的 `maxItems` 保证，这里只判「恰好一条」。
  if (entry.kind === 'pie' && Array.isArray(entry.series) && entry.series.length !== 1) {
    issues.push({
      file,
      path: '/ui/chart/series',
      message: `ui.chart.series: a pie chart takes exactly one series, got ${entry.series.length}`,
    })
  }

  const xProblem = extractPathProblem(entry.x)
  if (xProblem !== undefined) {
    issues.push({
      file,
      path: '/ui/chart/x',
      message: `ui.chart.x 不是可解析的取值路径：${String(entry.x)}（${xProblem}）`,
    })
  }

  if (Array.isArray(entry.series)) {
    entry.series.forEach((item, index) => {
      const y = (item as { y?: unknown } | null | undefined)?.y
      const problem = extractPathProblem(y)
      if (problem !== undefined) {
        issues.push({
          file,
          path: `/ui/chart/series/${index}/y`,
          message: `ui.chart.series[${index}].y 不是可解析的取值路径：${String(y)}（${problem}）`,
        })
      }
    })
  }

  return issues
}

/** 按工具自己的 inputSchema 编译入参校验器，启动期一次完成。 */
export function compileInput(ajv: Ajv2020, tool: ToolManifest): InputValidator {
  const validate = ajv.compile(tool.inputSchema)

  return (value) => {
    if (validate(value)) return { ok: true }

    const found = validate.errors ?? []
    // 「缺必填字段」只从 Ajv 的结构化信息里取：`keyword === 'required'` 的 `params.missingProperty`。
    // **不许**从 `message` 里正则抠字段名——类型错的消息里也有字段名，抠出来的「缺参」会把
    // 「传错类型」误判成「没填」，那在用户眼里就是「明明填了却说我没填」。
    const missing: string[] = []
    for (const error of found) {
      if (error.keyword !== 'required') continue
      const property = (error.params as { missingProperty?: unknown } | undefined)?.missingProperty
      if (typeof property === 'string' && !missing.includes(property)) missing.push(property)
    }

    return {
      ok: false,
      errors: found.map((error) => {
        const where = error.instancePath.length > 0 ? error.instancePath : '/'
        const extra = (error.params as { additionalProperty?: string } | undefined)?.additionalProperty
        return extra === undefined ? `${where} ${error.message ?? 'invalid'}` : `${where} 不允许未知字段 ${extra}`
      }),
      // 没有缺参就**不设键**：空数组会让读端看见一个「有值但没内容」的字段（与 `reason` 同一取舍）。
      ...(missing.length === 0 ? {} : { missing }),
    }
  }
}

/**
 * 按工具自己的 outputSchema 编译出参校验器，启动期一次完成。
 *
 * {} 天然接受一切，不需要为「没声明」造特例。
 */
export function compileOutput(ajv: Ajv2020, tool: ToolManifest): OutputValidator {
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
