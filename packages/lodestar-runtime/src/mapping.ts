import { resolvePath } from '@eosway/lodestar-core'

export interface MappingContext {
  readonly args: Record<string, unknown>
  readonly actor?: { readonly id: string }
  readonly task?: { readonly id: string }
}

const CTX_PATTERN = /^\{\{ctx\.([a-zA-Z0-9_.]+)\}\}$/
const EXPAND = '[*]'

function readContext(context: MappingContext, key: string): unknown {
  switch (key) {
    case 'actor.id':
      return context.actor?.id
    case 'task.id':
      return context.task?.id
    default:
      return undefined
  }
}

// 本文件里 `$` 出现两次、根不同：`mapValue` 的 `$.a.b` 走**入参**（`context.args`），`applyExtract` 的 `$` 走**上游响应体**（`data`）。
/**
 * 解析绑定表达式。
 *
 * 只支持四种形态：字面量、`$.a.b`、`$.items[*].x`、`{{ctx.x}}`。
 */
export function mapValue(expression: unknown, context: MappingContext): unknown {
  if (typeof expression !== 'string') return expression
  if (expression.startsWith('$.')) {
    return expression.includes(EXPAND) ? resolvePath(context.args, expression) : resolvePath(context.args, expression)[0]
  }

  const match = CTX_PATTERN.exec(expression)
  if (match) return readContext(context, match[1])

  return expression
}

/** 对一组表达式求值。 */
export function applyMapping(template: Record<string, unknown> | undefined, context: MappingContext): Record<string, unknown> | undefined {
  if (!template) return undefined

  const result: Record<string, unknown> = {}
  for (const [key, expression] of Object.entries(template)) {
    result[key] = mapValue(expression, context)
  }
  return result
}

/** 投影规则未取到值时抛出，由调用方转成可观测的失败。 */
export class ExtractMissError extends Error {
  readonly key: string
  readonly expression: string

  constructor(key: string, expression: string) {
    super(`extract 未命中：${key} <- ${expression}`)
    this.name = 'ExtractMissError'
    this.key = key
    this.expression = expression
  }
}

/**
 * 按绑定声明的投影规则从响应体取值。
 *
 * 带 `[*]` 的路径返回数组，否则取单值；取不到值抛 `ExtractMissError`，
 * 不做静默丢弃。未声明 `extract` 时原样返回响应体。
 */
export function applyExtract(extract: Record<string, string> | undefined, data: unknown): unknown {
  if (extract === undefined) return data

  const output: Record<string, unknown> = {}
  for (const [key, expression] of Object.entries(extract)) {
    if (!expression.startsWith('$')) {
      output[key] = expression
      continue
    }

    const matched = resolvePath(data, expression)
    const value = expression.includes('[*]') ? matched : matched[0]
    if (value === undefined) throw new ExtractMissError(key, expression)

    output[key] = value
  }
  return output
}
