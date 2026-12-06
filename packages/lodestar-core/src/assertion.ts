/** 绑定层断言：只有结构化比较，不引入表达式引擎。 */
export interface Assertion {
  readonly path: string
  readonly equals?: unknown
  readonly allEquals?: unknown
  readonly in?: readonly unknown[]
  readonly notEmpty?: boolean
  readonly empty?: boolean
  readonly gte?: number
  readonly lte?: number
}

const EXPAND = '[*]'
const PATH_PATTERN = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[\*\])?)*$/

/**
 * 解析数据路径，返回命中值的扁平数组。
 *
 * 只支持两种形态：`$.a.b` 与 `$.items[*].status`。
 */
export function resolvePath(data: unknown, path: string): unknown[] {
  if (!PATH_PATTERN.test(path)) {
    throw new Error(`invalid assertion path: ${path}`)
  }

  const tokens = path === '$' ? [] : path.slice(1).split('.')
  let current: unknown[] = [data]

  for (const token of tokens) {
    const expand = token.endsWith(EXPAND)
    const key = expand ? token.slice(0, -EXPAND.length) : token
    const next: unknown[] = []

    for (const node of current) {
      if (key.length === 0) {
        if (expand) {
          if (Array.isArray(node)) next.push(...node)
        } else {
          next.push(node)
        }
        continue
      }

      if (typeof node !== 'object' || node === null) {
        next.push(undefined)
        continue
      }
      const value = Object.prototype.hasOwnProperty.call(node, key) ? (node as Record<string, unknown>)[key] : undefined

      if (expand) {
        if (Array.isArray(value)) next.push(...value)
        else next.push(undefined)
        continue
      }

      next.push(value)
    }

    current = next
  }

  return current
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== typeof right) return false

  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => deepEqual(value, right[index]))
  }

  if (Array.isArray(left) !== Array.isArray(right)) return false

  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    const a = left as Record<string, unknown>
    const b = right as Record<string, unknown>
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    return aKeys.length === bKeys.length && aKeys.every((key) => deepEqual(a[key], b[key]))
  }

  return false
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string' || Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

/** 按断言求值；任一条件不满足即返回 false。 */
export function evaluateAssertion(data: unknown, assertion: Assertion): boolean {
  const values = resolvePath(data, assertion.path)
  const has = (key: keyof Assertion) => Object.prototype.hasOwnProperty.call(assertion, key)

  let checked = false

  if (has('empty')) {
    checked = true
    if (typeof assertion.empty !== 'boolean') return false
    const empty = values.length === 0 || values.every(isEmptyValue)
    if (assertion.empty !== empty) return false
  }

  if (has('notEmpty')) {
    checked = true
    if (typeof assertion.notEmpty !== 'boolean') return false
    const notEmpty = values.length > 0 && values.some((value) => !isEmptyValue(value))
    if (assertion.notEmpty !== notEmpty) return false
  }

  if (has('equals')) {
    checked = true
    if (values.length === 0 || !values.every((value) => deepEqual(value, assertion.equals))) return false
  }

  if (has('allEquals')) {
    checked = true
    if (values.length === 0 || !values.every((value) => deepEqual(value, assertion.allEquals))) return false
  }

  if (has('in')) {
    checked = true
    if (!Array.isArray(assertion.in) || values.length === 0) return false
    const allowed = assertion.in
    if (!values.every((value) => allowed.some((candidate) => deepEqual(value, candidate)))) return false
  }

  if (has('gte')) {
    checked = true
    if (typeof assertion.gte !== 'number' || values.length === 0) return false
    if (!values.every((value) => typeof value === 'number' && value >= assertion.gte!)) return false
  }

  if (has('lte')) {
    checked = true
    if (typeof assertion.lte !== 'number' || values.length === 0) return false
    if (!values.every((value) => typeof value === 'number' && value <= assertion.lte!)) return false
  }

  return checked ? true : values.some((value) => value !== undefined)
}

/**
 * 求值断言，但把「断言本身写坏了」折成 `false`：调用方要的是「这条没通过」，不是进程崩掉。
 */
export function safeAssertion(data: unknown, assertion: Assertion): boolean {
  try {
    return evaluateAssertion(data, assertion)
  } catch {
    return false
  }
}
