import type { InvalidWaitInputDetails } from '@eosway/lodestar-spec'

type WaitInputFieldError = InvalidWaitInputDetails['errors'][number]

const KEYWORD_MESSAGES: Readonly<Record<string, string>> = {
  type: '类型不符合字段约束',
  required: '缺少必填字段',
  additionalProperties: '包含未声明的字段',
  enum: '取值不在允许范围内',
  const: '取值不符合允许值',
  minLength: '长度低于允许下限',
  maxLength: '长度超过允许上限',
  pattern: '格式不符合约束',
  format: '格式不符合约束',
  minimum: '数值低于允许下限',
  maximum: '数值超过允许上限',
  exclusiveMinimum: '数值不符合范围约束',
  exclusiveMaximum: '数值不符合范围约束',
  multipleOf: '数值不符合约束',
  minItems: '数组长度低于允许下限',
  maxItems: '数组长度超过允许上限',
  uniqueItems: '数组包含重复项',
  items: '数组元素不符合约束',
  anyOf: '字段不符合组合约束',
  oneOf: '字段不符合组合约束',
  allOf: '字段不符合组合约束',
  not: '字段不符合组合约束',
}

const MAX_PATH_CODE_POINTS = 256
const MAX_ERRORS = 100

function clampCodePoints(value: string, max: number): string {
  const points = Array.from(value)
  if (points.length <= max) return value
  return points.slice(0, max).join('')
}

/** 校验并归一化 InputCheck：任何违约形状都抛出调用方指定的固定纯错误。 */
export function normalizeInputCheck(raw: unknown):
  | {
      readonly ok: true
    }
  | {
      readonly ok: false
      readonly missing: readonly string[]
      readonly errors: readonly WaitInputFieldError[]
    } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || typeof (raw as { ok?: unknown }).ok !== 'boolean') {
    throw new Error('validator_contract')
  }
  const check = raw as { ok: boolean; missing?: unknown; errors?: unknown }
  if (check.ok) return { ok: true }
  if (!Array.isArray(check.missing) || !check.missing.every((item) => typeof item === 'string')) {
    throw new Error('validator_contract')
  }
  if (
    !Array.isArray(check.errors) ||
    !check.errors.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        typeof (item as { path?: unknown }).path === 'string' &&
        typeof (item as { message?: unknown }).message === 'string' &&
        ((item as { keyword?: unknown }).keyword === undefined || typeof (item as { keyword?: unknown }).keyword === 'string')
    )
  ) {
    throw new Error('validator_contract')
  }
  const missing: string[] = []
  const seenMissing = new Set<string>()
  for (const item of check.missing) {
    const normalized = clampCodePoints(item, MAX_PATH_CODE_POINTS)
    if (seenMissing.has(normalized)) continue
    seenMissing.add(normalized)
    missing.push(normalized)
  }
  const errors: WaitInputFieldError[] = []
  for (const item of check.errors as readonly { path: string; message: string; keyword?: string }[]) {
    let path = clampCodePoints(item.path, MAX_PATH_CODE_POINTS)
    if (path.endsWith('~')) path = path.slice(0, -1)
    const keyword = item.keyword !== undefined && KEYWORD_MESSAGES[item.keyword] !== undefined ? item.keyword : undefined
    errors.push({
      path,
      message: keyword === undefined ? '字段校验失败' : (KEYWORD_MESSAGES[keyword] as string),
      ...(keyword === undefined ? {} : { keyword }),
    })
    if (errors.length >= MAX_ERRORS) break
  }
  return { ok: false, missing, errors }
}
