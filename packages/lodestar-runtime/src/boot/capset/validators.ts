import Ajv2020 from 'ajv/dist/2020.js'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { resolvePath } from '@eosway/lodestar-core'
import { describeError, isValidEnumLabel, isWriteKind } from '@eosway/lodestar-spec'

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

const ENUM_LABEL_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ENUM_LABEL_SCHEMA_RECORD_KEYWORDS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'] as const
const ENUM_LABEL_SCHEMA_SINGLE_KEYWORDS = [
  'additionalProperties',
  'propertyNames',
  'contains',
  'if',
  'then',
  'else',
  'not',
  'unevaluatedProperties',
  'unevaluatedItems',
] as const
const ENUM_LABEL_SCHEMA_ARRAY_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const

function isPlainEnumLabelSchemaNode(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * 装载期 fail-closed 校验 inputSchema 各层级的 enumLabels（含嵌套 properties/items/combinators）。
 *
 * 合法 enumLabels 原样保留；非法不是静默丢弃，而是抛出 CapsetIssue 让 capset 装载失败。
 * 标签判定与 spec 投影共用 `isValidEnumLabel`，禁字符集不会两处漂移。
 */
export function enumLabelsIssues(tool: ToolManifest, file: string): CapsetIssue[] {
  const issues: CapsetIssue[] = []
  const prefix = `工具 ${tool.name}（${tool.kind}）的 inputSchema enumLabels 非法`

  const visit = (node: unknown, path: string): void => {
    if (!isPlainEnumLabelSchemaNode(node)) return

    if (Object.hasOwn(node, 'enumLabels')) {
      const labelsPath = `${path}/enumLabels`
      const rawLabels = node['enumLabels']
      if (!isPlainEnumLabelSchemaNode(rawLabels)) {
        issues.push({ file, path: labelsPath, message: `${prefix}：enumLabels 必须是普通对象` })
      } else if (!Array.isArray(node['enum'])) {
        issues.push({ file, path: labelsPath, message: `${prefix}：enumLabels 只能出现在声明了 enum 的字段上` })
      } else {
        const allowedKeys = new Set<string>()
        for (const value of node['enum']) {
          if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') allowedKeys.add(String(value))
        }
        for (const key of Object.keys(rawLabels)) {
          const entryPath = `${labelsPath}/${escapePointerSegment(key)}`
          if (ENUM_LABEL_FORBIDDEN_KEYS.has(key)) {
            issues.push({ file, path: entryPath, message: `${prefix}：键不能是原型敏感键 ${JSON.stringify(key)}` })
            continue
          }
          if (!allowedKeys.has(key)) {
            issues.push({ file, path: entryPath, message: `${prefix}：键 ${JSON.stringify(key)} 不是对应 enum 内标量的规范字符串` })
            continue
          }
          const label = rawLabels[key]
          if (typeof label !== 'string') {
            issues.push({ file, path: entryPath, message: `${prefix}：键 ${JSON.stringify(key)} 的标签必须是字符串` })
            continue
          }
          if (!isValidEnumLabel(label)) {
            issues.push({
              file,
              path: entryPath,
              message: `${prefix}：键 ${JSON.stringify(key)} 的标签必须是非空纯文本、至多 64 码点且不含控制/双向/零宽/换行字符`,
            })
          }
        }
      }
    }

    for (const keyword of ENUM_LABEL_SCHEMA_RECORD_KEYWORDS) {
      const children = node[keyword]
      if (!isPlainEnumLabelSchemaNode(children)) continue
      for (const [name, child] of Object.entries(children)) visit(child, `${path}/${keyword}/${escapePointerSegment(name)}`)
    }
    if (Object.hasOwn(node, 'items')) {
      const items = node['items']
      if (Array.isArray(items)) {
        items.forEach((child, index) => visit(child, `${path}/items/${index}`))
      } else {
        visit(items, `${path}/items`)
      }
    }
    for (const keyword of ENUM_LABEL_SCHEMA_SINGLE_KEYWORDS) {
      if (Object.hasOwn(node, keyword)) visit(node[keyword], `${path}/${keyword}`)
    }
    for (const keyword of ENUM_LABEL_SCHEMA_ARRAY_KEYWORDS) {
      const children = node[keyword]
      if (Array.isArray(children)) children.forEach((child, index) => visit(child, `${path}/${keyword}/${index}`))
    }
  }

  visit(tool.inputSchema, '/inputSchema')
  return issues
}

const INPUT_ERROR_LIMIT = 100
const INPUT_ERROR_MESSAGE_MAX_CODE_POINTS = 500
const INPUT_ERROR_PATH_MAX_CODE_POINTS = 256

const INPUT_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  type: '类型不符',
  required: '必填字段缺失',
  additionalProperties: '字段不允许',
  enum: '取值不在允许范围内',
  const: '取值不符合要求',
  minLength: '长度不足',
  maxLength: '超出长度',
  pattern: '格式不符',
  format: '格式不符',
  minimum: '数值小于最小值',
  maximum: '数值超过最大值',
  exclusiveMinimum: '数值小于最小值',
  exclusiveMaximum: '数值超过最大值',
  multipleOf: '数值不符合要求',
  minItems: '数量不足',
  maxItems: '数量超出',
  uniqueItems: '存在重复项',
  minProperties: '字段数量不足',
  maxProperties: '字段数量超出',
  propertyNames: '字段名不符合要求',
}
const DEFAULT_INPUT_ERROR_MESSAGE = '字段校验失败'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function clipCodePoints(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : points.slice(0, max).join('')
}

/** RFC 6901：先转义 `~` 再转义 `/`，避免把前者产生的 `~` 再编码。 */
function escapePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1')
}

function decodePointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~')
}

function pointerSegments(pointer: string): string[] {
  if (pointer.length === 0) return []
  return pointer.slice(1).split('/').map(decodePointerSegment)
}

/** 截断超长指针时保留完整码点与 `~0`/`~1` 转义对，截断后的结果仍是合法 JSON Pointer。 */
function clipPointer(pointer: string): string {
  const points = Array.from(pointer)
  if (points.length <= INPUT_ERROR_PATH_MAX_CODE_POINTS) return pointer
  let length = INPUT_ERROR_PATH_MAX_CODE_POINTS
  if (points[length - 1] === '~') length -= 1
  return points.slice(0, length).join('')
}

function pointerOfError(error: JsonError): string {
  const base = typeof error.instancePath === 'string' ? error.instancePath : ''
  const params = error.params
  if (error.keyword === 'required') {
    const property = params?.missingProperty
    if (typeof property === 'string') return `${base}/${escapePointerSegment(property)}`
  }
  if (error.keyword === 'additionalProperties') {
    const property = params?.additionalProperty
    if (typeof property === 'string') return `${base}/${escapePointerSegment(property)}`
  }
  return base
}

function schemaOrderKey(schema: unknown, segments: readonly string[]): readonly number[] {
  const key: number[] = []
  let node: unknown = schema
  for (const segment of segments) {
    if (!isRecord(node)) {
      key.push(Number.MAX_SAFE_INTEGER)
      continue
    }
    const properties = node.properties
    if (isRecord(properties) && hasOwn(properties, segment)) {
      key.push(Object.keys(properties).indexOf(segment))
      node = properties[segment]
      continue
    }
    const required = Array.isArray(node.required) ? node.required : undefined
    if (required !== undefined && required.includes(segment)) {
      const declared = isRecord(properties) ? Object.keys(properties).length : 0
      key.push(declared + required.indexOf(segment))
      node = undefined
      continue
    }
    if (/^(?:0|[1-9]\d*)$/.test(segment)) {
      const index = Number(segment)
      const items = node.items
      if (Array.isArray(items)) {
        key.push(index)
        node = items[index]
        continue
      }
      if (isRecord(items)) {
        key.push(index)
        node = items
        continue
      }
    }
    key.push(Number.MAX_SAFE_INTEGER)
    node = undefined
  }
  return key
}

function compareOrderKeys(left: readonly number[], right: readonly number[]): number {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const leftValue = left[index]
    const rightValue = right[index]
    if (leftValue === undefined && rightValue === undefined) return 0
    if (leftValue === undefined) return -1
    if (rightValue === undefined) return 1
    if (leftValue !== rightValue) return leftValue - rightValue
  }
  return 0
}

/** 以 schema 声明顺序走一遍入参与 `required`；调用方再用 Ajv 的 required 错误集合过滤。 */
function collectMissingPaths(schema: unknown, value: unknown): string[] {
  const paths: string[] = []
  const visit = (node: unknown, current: unknown, prefix: string): void => {
    if (!isRecord(node)) return
    if (isRecord(current) && Array.isArray(node.required)) {
      for (const property of node.required) {
        if (typeof property !== 'string' || hasOwn(current, property)) continue
        paths.push(prefix.length === 0 ? property : `${prefix}.${property}`)
      }
    }
    if (Array.isArray(current) && isRecord(node.items)) {
      current.forEach((item, index) => visit(node.items, item, prefix.length === 0 ? String(index) : `${prefix}.${index}`))
    }
    if (isRecord(current) && isRecord(node.properties)) {
      for (const [property, childSchema] of Object.entries(node.properties)) {
        if (hasOwn(current, property)) visit(childSchema, current[property], prefix.length === 0 ? property : `${prefix}.${property}`)
      }
    }
  }
  visit(schema, value, '')
  return paths
}

/** 按工具自己的 inputSchema 编译入参校验器，启动期一次完成。 */
export function compileInput(ajv: Ajv2020, tool: ToolManifest): InputValidator {
  const validate = ajv.compile(tool.inputSchema)

  return (value) => {
    if (validate(value)) return { ok: true }

    const found: readonly JsonError[] = validate.errors ?? []
    // 「缺必填字段」只从 Ajv 的结构化信息里取：`keyword === 'required'` 的 `params.missingProperty`。
    // **不许**从 `message` 里正则抠字段名——类型错的消息里也有字段名，抠出来的「缺参」会把
    // 「传错类型」误判成「没填」，那在用户眼里就是「明明填了却说我没填」。
    const ajvMissing = new Map<string, true>()
    for (const error of found) {
      if (error.keyword !== 'required') continue
      const property = error.params?.missingProperty
      if (typeof property !== 'string') continue
      const parent = pointerSegments(typeof error.instancePath === 'string' ? error.instancePath : '').join('.')
      const dotted = parent.length === 0 ? property : `${parent}.${property}`
      ajvMissing.set(dotted, true)
    }
    const missing: string[] = []
    for (const dotted of collectMissingPaths(tool.inputSchema, value)) {
      if (ajvMissing.has(dotted) && !missing.includes(dotted)) missing.push(dotted)
    }
    for (const dotted of ajvMissing.keys()) {
      if (!missing.includes(dotted)) missing.push(dotted)
    }

    // 缺失必填已全部进入 `missing`，不能再列为字段错误：上层只有「errors 为空且 missing 非空」
    // 才会创建补参等待；把 required 塞回 errors 会把自然缺参误路由成整批非法调用。
    const fieldErrors = found.filter((error) => error.keyword !== 'required')
    const ordered = fieldErrors.map((error, index) => {
      const pointer = pointerOfError(error)
      const keyword = typeof error.keyword === 'string' && error.keyword.length > 0 ? error.keyword : undefined
      const template = keyword === undefined ? undefined : INPUT_ERROR_MESSAGES[keyword]
      return {
        index,
        keyword,
        segments: pointerSegments(pointer),
        path: clipPointer(pointer),
        message: clipCodePoints(template ?? DEFAULT_INPUT_ERROR_MESSAGE, INPUT_ERROR_MESSAGE_MAX_CODE_POINTS),
      }
    })
    ordered.sort((left, right) => {
      const leftUnknown = left.keyword === 'additionalProperties'
      const rightUnknown = right.keyword === 'additionalProperties'
      if (leftUnknown !== rightUnknown) return leftUnknown ? 1 : -1
      if (!leftUnknown) {
        const order = compareOrderKeys(schemaOrderKey(tool.inputSchema, left.segments), schemaOrderKey(tool.inputSchema, right.segments))
        if (order !== 0) return order
      }
      return left.index - right.index
    })
    const errors = ordered.slice(0, INPUT_ERROR_LIMIT).map(({ path, message, keyword }) => ({
      path,
      message,
      ...(keyword === undefined ? {} : { keyword }),
    }))

    return {
      ok: false,
      errors,
      missing,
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

const QUERY_DEFAULT_ROOT_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  '$schema',
  '$id',
  'title',
  'description',
  '$defs',
  'definitions',
])

function isPrototypeKey(key: string): boolean {
  return key === '__proto__' || key === 'prototype' || key in Object.prototype
}

function validateQueryDefaultValue(
  ajv: Ajv2020,
  rootSchema: Record<string, unknown>,
  propertySchema: Record<string, unknown>,
  value: unknown
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  for (const key of Object.keys(rootSchema)) {
    if (!QUERY_DEFAULT_ROOT_SCHEMA_KEYWORDS.has(key)) {
      return { ok: false, reason: `根 inputSchema 含无法隔离的关键字 ${key}` }
    }
  }
  const wrapper: Record<string, unknown> = {
    type: 'object',
    properties: { value: propertySchema },
    required: ['value'],
    additionalProperties: false,
  }
  if (Object.hasOwn(rootSchema, '$defs')) wrapper['$defs'] = rootSchema['$defs']
  if (Object.hasOwn(rootSchema, 'definitions')) wrapper['definitions'] = rootSchema['definitions']
  try {
    const validate = ajv.compile(wrapper)
    if (validate({ value })) return { ok: true }
    return { ok: false, reason: '不符合入参 schema' }
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
}

/**
 * 端点级 queryDefaults 的装载期不变量：只允许直接映射可选根入参的标量缺省值。
 * 路径与消息是 B-125 预审冻结契约（/request/queryDefaults/<key>）。
 */
export function queryDefaultsIssues(tool: ToolManifest, binding: Binding, file: string, ajv: Ajv2020): CapsetIssue[] {
  const request = binding.request as unknown as Record<string, unknown>
  if (!hasOwn(request, 'queryDefaults')) return []

  const rawDefaults = request['queryDefaults']
  const issues: CapsetIssue[] = []
  if (!isRecord(rawDefaults)) return []

  const query = request['query']
  const queryRecord = isRecord(query) ? query : undefined
  const schema = tool.inputSchema
  const properties = isRecord(schema) && isRecord(schema['properties']) ? schema['properties'] : undefined
  const required = isRecord(schema) && Array.isArray(schema['required']) ? schema['required'].filter((item): item is string => typeof item === 'string') : []

  for (const key of Object.keys(rawDefaults)) {
    const path = `/request/queryDefaults/${escapePointerSegment(key)}`
    if (isPrototypeKey(key)) {
      issues.push({ file, path, message: `queryDefaults 含非法原型键：${key}` })
      continue
    }
    if (queryRecord === undefined || !hasOwn(queryRecord, key)) {
      issues.push({ file, path, message: `queryDefaults 键不在 request.query 中：${key}` })
      continue
    }
    const expression = queryRecord[key]
    if (typeof expression !== 'string' || !/^\$\.[^.[\]]+$/.test(expression)) {
      issues.push({ file, path, message: `queryDefaults 只允许直接映射 $.prop：${key}` })
      continue
    }
    const prop = expression.slice(2)
    if (isPrototypeKey(prop)) {
      issues.push({ file, path, message: `queryDefaults 含非法原型键：${key}` })
      continue
    }
    if (properties === undefined || !hasOwn(properties, prop) || !isRecord(properties[prop])) {
      issues.push({ file, path, message: `queryDefaults 目标入参不存在：${prop}` })
      continue
    }
    if (required.includes(prop)) {
      issues.push({ file, path, message: `queryDefaults 不能作用于必填入参：${prop}` })
      continue
    }
    const propertySchema = properties[prop] as Record<string, unknown>
    const value = rawDefaults[key]
    if (Object.hasOwn(propertySchema, 'default') && propertySchema['default'] !== value) {
      issues.push({ file, path, message: `queryDefaults 默认值与 inputSchema default 不一致：${prop}` })
      continue
    }
    if (!isRecord(schema)) {
      issues.push({ file, path, message: `queryDefaults 无法校验默认值：inputSchema 不是对象` })
      continue
    }
    const validation = validateQueryDefaultValue(ajv, schema, propertySchema, value)
    if (!validation.ok) {
      const message =
        validation.reason === '不符合入参 schema' ? `queryDefaults 默认值不符合入参 schema：${prop}` : `queryDefaults 无法校验默认值：${validation.reason}`
      issues.push({ file, path, message })
    }
  }

  if (queryRecord !== undefined) {
    for (const key of Object.keys(queryRecord)) {
      if (isPrototypeKey(key)) {
        issues.push({
          file,
          path: `/request/query/${escapePointerSegment(key)}`,
          message: `queryDefaults 含非法原型键：${key}`,
        })
      }
    }
  }
  if (properties !== undefined) {
    for (const key of Object.keys(properties)) {
      if (isPrototypeKey(key)) {
        issues.push({
          file,
          path: `/inputSchema/properties/${escapePointerSegment(key)}`,
          message: `queryDefaults 含非法原型键：${key}`,
        })
      }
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
