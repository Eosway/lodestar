/**
 * 共享的 wait-form domain 约束校验。
 *
 * natural gate 的旧 v1 规则与 judge v2 的 waitForms.domains 都从这里取同一份
 * 约束白名单、类型检查与 observed form 对齐逻辑，避免两套规则漂移。
 */

import { isDeepStrictEqual } from 'node:util'

/**
 * validator 与旧 natural gate 生成值使用的完整约束白名单。
 * 其中只有 PUBLIC_FORM_CONSTRAINT_KEYS 会出现在 runtime 公开的 wait.form schema；
 * 其余约束仍严格校验 domains spec 与用于生成合法/非法输入，但 observed form 不要求包含。
 */
export const DOMAIN_CONSTRAINT_KEYS = [
  'type',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
  'items',
]

/**
 * runtime 公开 wait.form schema 投影实际暴露的约束子集（参见 server 的 FIELD_SCHEMA_KEYS）。
 * observed form 对齐只严格校验 expectation 已声明的这三类约束。
 */
export const PUBLIC_FORM_CONSTRAINT_KEYS = ['type', 'enum', 'items']

const CONSTRAINT_KEY_SET = new Set(DOMAIN_CONSTRAINT_KEYS)
const SCALAR_TYPE_NAMES = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isScalarValue(value) {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/**
 * 校验单个 domain 的 schema 约束子集。返回 `[{constraint, reason}]`；`constraint=null`
 * 表示 domain 本身不是非空普通对象。
 */
export function validateDomainConstraints(domain) {
  const errors = []
  if (!isPlainObject(domain) || Object.keys(domain).length === 0) {
    return [{ constraint: null, reason: '必须是 schema 约束子集对象' }]
  }
  for (const [constraint, value] of Object.entries(domain)) {
    if (!CONSTRAINT_KEY_SET.has(constraint)) {
      errors.push({ constraint, reason: `不支持的 schema 约束键（允许：${DOMAIN_CONSTRAINT_KEYS.join(', ')}）` })
      continue
    }
    if (constraint === 'type') {
      if (
        !(typeof value === 'string' && SCALAR_TYPE_NAMES.has(value)) &&
        !(Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && SCALAR_TYPE_NAMES.has(item)))
      ) {
        errors.push({ constraint, reason: 'type 必须是合法标量类型字符串或类型数组' })
      }
    } else if (constraint === 'enum') {
      if (!Array.isArray(value) || value.length === 0 || !value.every(isScalarValue)) {
        errors.push({ constraint, reason: 'enum 必须是非空格量数组' })
      }
    } else if (constraint === 'minLength' || constraint === 'maxLength' || constraint === 'minItems' || constraint === 'maxItems') {
      if (!Number.isInteger(value) || value < 0) errors.push({ constraint, reason: `${constraint} 必须是非负整数` })
    } else if (
      constraint === 'minimum' ||
      constraint === 'maximum' ||
      constraint === 'exclusiveMinimum' ||
      constraint === 'exclusiveMaximum' ||
      constraint === 'multipleOf'
    ) {
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push({ constraint, reason: `${constraint} 必须是有限 number` })
    } else if (constraint === 'pattern' || constraint === 'format') {
      if (typeof value !== 'string') errors.push({ constraint, reason: `${constraint} 必须是字符串` })
    } else if (constraint === 'uniqueItems') {
      if (typeof value !== 'boolean') errors.push({ constraint, reason: 'uniqueItems 必须是 boolean' })
    } else if (constraint === 'items') {
      if (!isPlainObject(value)) errors.push({ constraint, reason: 'items 必须是对象' })
    }
  }
  return errors
}

/**
 * 校验 expectation 里的 domains：键集合必须恰等于 missing，每个值走共享约束校验。
 * 返回 `[{path, message}]`，path 相对 domains 所在对象（如 `domains.foo.enum`）。
 */
export function validateWaitFormDomainsSpec(missing, domains) {
  const issues = []
  if (!isPlainObject(domains)) {
    return [{ path: 'domains', message: '必须是普通对象（missing 字段 → schema 约束子集）' }]
  }
  const missingValid = Array.isArray(missing) && missing.every((item) => typeof item === 'string')
  const domainKeys = Object.keys(domains)
  if (missingValid) {
    const missingSet = new Set(missing)
    for (const key of missing) {
      if (!hasOwn(domains, key)) issues.push({ path: `domains.${key}`, message: '缺少该 missing 字段的 schema 约束' })
    }
    for (const key of domainKeys) {
      if (!missingSet.has(key)) issues.push({ path: `domains.${key}`, message: 'domains 键必须只包含 waitForms.missing 中的字段' })
    }
  }
  for (const key of domainKeys) {
    const domain = domains[key]
    if (isPlainObject(domain) && Object.keys(domain).length === 0) {
      issues.push({ path: `domains.${key}`, message: '必须是 schema 约束子集对象' })
      continue
    }
    for (const problem of validateDomainConstraints(domain)) {
      issues.push({
        path: problem.constraint === null ? `domains.${key}` : `domains.${key}.${problem.constraint}`,
        message: problem.reason,
      })
    }
  }
  return issues
}

/**
 * 比较一个已观察的 input wait form 与 expectation 的 domains。
 * 仅对齐公开 wait.form schema 实际暴露的约束子集（type/enum/items）：
 * - type/enum 保持严格：缺键或深度不等报 mismatch；
 * - items 若 expectation 声明而 observed 缺键报 missing，存在但不等报 mismatch；
 * - minimum/minLength 等非公开 validator 约束不参与 observed 对齐，不要求 observed 包含也不因缺键失败；
 * - expectation 未声明的公开约束（如 observed 多出 enum）按子集语义允许。
 * 返回可读 problem 描述数组；空数组表示字段路径、required 与公开约束一致。
 */
export function validateObservedFormAgainstDomains({ missing, domains, form }) {
  const problems = []
  if (!isPlainObject(form)) return ['input wait is missing form']
  if (!isDeepStrictEqual(form.missing, missing)) {
    problems.push(`form.missing expected ${JSON.stringify(missing)}, observed ${JSON.stringify(form.missing)}`)
  }
  const fields = Array.isArray(form.fields) ? form.fields : []
  const paths = fields.map((field) => field?.path)
  if (!isDeepStrictEqual(paths, missing)) {
    problems.push(`form.fields paths expected ${JSON.stringify(missing)}, observed ${JSON.stringify(paths)}`)
  }
  for (let index = 0; index < missing.length; index += 1) {
    const path = missing[index]
    const field = fields[index]
    const domain = isPlainObject(domains) ? domains[path] : undefined
    if (!isPlainObject(field) || field.path !== path || field.required !== true || !isPlainObject(field.schema) || !isPlainObject(domain)) {
      problems.push(`${path}: field/domain missing`)
      continue
    }
    for (const constraint of PUBLIC_FORM_CONSTRAINT_KEYS) {
      const value = domain[constraint]
      if (value === undefined) continue
      if (constraint === 'items' && !hasOwn(field.schema, constraint)) {
        problems.push(`${path}.${constraint} missing`)
      } else if (!isDeepStrictEqual(field.schema[constraint], value)) {
        problems.push(`${path}.${constraint} mismatch`)
      }
    }
  }
  return problems
}
