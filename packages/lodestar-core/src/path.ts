/**
 * 解析数据路径，返回命中值的扁平数组。
 *
 * 只支持两种形态：`$.a.b` 与 `$.items[*].status`。
 *
 * 这里只做「按路径取值」，不带任何断言语义——断言（`assertion.ts`）与绑定投影
 * （`@eosway/lodestar-runtime` 的 `mapping.ts`）共用它。它曾经住在 `assertion.ts` 里，
 * 让一个「取值的工具」看起来像是断言的一部分。
 */

const EXPAND = '[*]'
const PATH_PATTERN = /^\$(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[\*\])?)*$/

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
