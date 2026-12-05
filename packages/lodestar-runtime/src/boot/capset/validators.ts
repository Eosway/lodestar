import Ajv2020 from 'ajv/dist/2020.js'
import type { ToolManifest } from '@eosway/lodestar-capset'
import { resolvePath } from '@eosway/lodestar-core'
import { describeError } from '@eosway/lodestar-spec'

import type { InputValidator, OutputValidator } from '../../registry.js'
import type { CapsetIssue, SchemaSet } from './contracts.js'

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

    return { file, path, message: error.message ?? 'invalid' }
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

/** 按工具自己的 inputSchema 编译入参校验器，启动期一次完成。 */
export function compileInput(ajv: Ajv2020, tool: ToolManifest): InputValidator {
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
