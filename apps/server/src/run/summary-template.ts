/**
 * 确认卡摘要的唯一渲染点（方案 v3 / A 案 §3.3-C）。
 *
 * 摘要**只在内核拼**：模板住在工具清单的 `confirmation.summaryTemplate` 里，参数是模型当时
 * 真实递交的那串 JSON。面板只渲染结果，不自己拼——否则「这条调用是删哪台设备」的口径
 * 会随面板版本漂移，而审批是安全边界，口径必须只有一处。
 *
 * 三条规矩，都是为了「宁可没有摘要，也不给一句错的」：
 *
 * 1. **所有占位符必须命中**：缺一个就整条不返回。半截模板会把 `{{sn}}` 直接露给用户，
 *    那是比不显示更糟的形态——它看起来像系统坏了。
 * 2. **`argumentsJson` 解析失败即不返回**：参数是不可信输入（模型生成），不是每次都能 parse。
 * 3. **只有标量能渲染**：`null`/对象/数组一律当「没命中」。把 `[object Object]` 或 `null`
 *    贴进审批卡，等于让用户对着一个不知道是什么的东西点「批准」。
 */

/** `{{key}}`：键名与 JSON 的键同一字符集；两侧允许空白（模板是人手写的）。 */
const PLACEHOLDER = /\{\{\s*([^{}\s]+)\s*\}\}/g

/**
 * 按模板渲染摘要；任何一个占位符未命中就返回 `undefined`（调用方据此**不写** `summary` 键）。
 *
 * 不做 HTML 转义、不做截断：摘要进的是条目载荷，长度由工具清单的 schema 约束（`maxLength: 200`）。
 */
export function renderSummary(template: string, argumentsJson: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsJson)
  } catch {
    return undefined
  }
  // 顶层必须是对象：数组与标量都没有「键」可查，模板对它没有意义。
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const args = parsed as Record<string, unknown>

  let missed = false
  const rendered = template.replace(PLACEHOLDER, (match, key: string) => {
    // 只认自有键：`constructor`/`__proto__` 这类名字不该从原型链上取出一个值来。
    if (!Object.hasOwn(args, key)) {
      missed = true
      return match
    }
    const value = args[key]
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    missed = true
    return match
  })

  return missed ? undefined : rendered
}
