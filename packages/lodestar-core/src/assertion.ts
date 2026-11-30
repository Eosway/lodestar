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

/**
 * 解析数据路径，返回命中值的扁平数组。
 *
 * 只支持两种形态：`$.a.b` 与 `$.items[*].status`。
 */
export function resolvePath(data: unknown, path: string): unknown[] {
  if (!path.startsWith('$')) {
    throw new Error(`invalid assertion path: ${path}`)
  }

  const tokens = path
    .slice(1)
    .split('.')
    .filter((token) => token.length > 0)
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

      if (typeof node !== 'object' || node === null) continue
      const value = (node as Record<string, unknown>)[key]

      if (expand) {
        if (Array.isArray(value)) next.push(...value)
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

  // empty / notEmpty 判断的是「命中集合是否为空」，路径无命中也算空。
  if (assertion.empty === true) return values.length === 0 || values.every(isEmptyValue)
  if (assertion.notEmpty === true) return values.some((value) => !isEmptyValue(value))
  if (values.length === 0) return false

  if (has('equals')) return values.every((value) => deepEqual(value, assertion.equals))
  if (has('allEquals')) return values.every((value) => deepEqual(value, assertion.allEquals))

  if (Array.isArray(assertion.in)) {
    const allowed = assertion.in
    return values.every((value) => allowed.some((candidate) => deepEqual(value, candidate)))
  }

  if (typeof assertion.gte === 'number') {
    const bound = assertion.gte
    return values.every((value) => typeof value === 'number' && value >= bound)
  }

  if (typeof assertion.lte === 'number') {
    const bound = assertion.lte
    return values.every((value) => typeof value === 'number' && value <= bound)
  }

  return true
}
