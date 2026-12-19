/**
 * 能力面里的输入 schema 视图：把资产的 `inputSchema` 裁成「面板画表单要用的那部分」。
 *
 * 裁的边界是刻意画清楚的：
 * - **只裁描述类文本**：字段 `title` 按码点截 8 字，`description` 在超预算时先截 120 字、再整个删；
 * - **enumLabels 是唯一可整块丢弃的标签层**：键必须命中该字段 enum 的规范字符串标量，值 ≤64 码点纯文本；
 *   与整张 schema 共用 6 KiB 预算，超限只从尾部丢弃 enumLabels，不截断 enum/required 等结构字段；
 * - **字段集合一个不动**：少一个字段就是少一个输入项，面板不会替你补回来；
 * - `required` 与 `additionalProperties` 原样保留：它们决定表单校验，不是展示层细节。
 *
 * 纯函数：不改入参，也不引用入参里的对象（`enum`/`default`/`enumLabels` 都复制一份），
 * 所以调用方可以安全地缓存、比对、复用同一份 manifest。
 */

/** 一张投影的 UTF-8 字节上限。38 个工具的 `inputSchema` 合计 19.5 KB，单张最大 1296 B——6 KiB 是余量不是常态。 */
export const INPUT_SCHEMA_MAX_BYTES = 6 * 1024

/** 字段标题最多几个字符（**码点**计数）。面板拿它当标签，截半个 emoji 会显示成方块。 */
export const INPUT_SCHEMA_TITLE_MAX_CHARS = 8

/** 字段描述在超预算时先退到几个字符，再退到「没有描述」。 */
export const INPUT_SCHEMA_DESC_MAX_CHARS = 120

/** `enumLabels` 单个标签最多几个码点。 */
export const INPUT_SCHEMA_ENUM_LABEL_MAX_CHARS = 64

/**
 * 字段视图白名单：唯一真源（服务端等待表单与客户端 schema 解析共用）。
 * 顺序即投影输出的键顺序；`enumLabels` 必须排在 `enum` 之后，便于只保留 enum 内存在的标量标签。
 */
export const INPUT_SCHEMA_FIELD_KEYS = [
  'type',
  'title',
  'description',
  'enum',
  'enumLabels',
  'default',
  'items',
  'properties',
  'required',
  'additionalProperties',
] as const

export type InputSchemaFieldKey = (typeof INPUT_SCHEMA_FIELD_KEYS)[number]

/** 根视图白名单：只在顶层出现的那四个键。 */
export const INPUT_SCHEMA_ROOT_KEYS = ['type', 'properties', 'required', 'additionalProperties'] as const

export type InputSchemaRootKey = (typeof INPUT_SCHEMA_ROOT_KEYS)[number]

/**
 * 一个字段的视图。
 *
 * `items` 与 `properties` 自引用：数组元素与嵌套对象也要出表单，所以投影是递归的。
 * 这里不认识的 JSON Schema 关键字（`minimum`/`pattern`/`oneOf`…）一律不进视图——
 * 面板只按 type/enum/default 出控件，多带的东西既用不上又占预算。
 */
export interface InputSchemaFieldView {
  readonly type?: string
  readonly title?: string
  readonly description?: string
  readonly enum?: readonly unknown[]
  /**
   * 枚举标签：只来自 capset/manifest 资产的 enumLabels，键 ∈ 该字段 enum 的规范字符串标量。
   * 标签不进入 prompt/模型上下文；面板只按文本节点渲染，提交仍使用 enum 原始标量类型。
   */
  readonly enumLabels?: Readonly<Record<string, string>>
  readonly items?: InputSchemaFieldView
  readonly default?: unknown
  readonly properties?: Readonly<Record<string, InputSchemaFieldView>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
}

/** 根视图：只在顶层出现的那四个键。 */
export interface InputSchemaView {
  readonly type?: string
  readonly properties?: Readonly<Record<string, InputSchemaFieldView>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
}

/** 建视图时的可写中间形态：裁描述要就地改，所以先建成可写的，再交出去当只读用。 */
interface MutableField {
  type?: string
  title?: string
  description?: string
  enum?: unknown[]
  enumLabels?: Readonly<Record<string, string>>
  items?: MutableField
  default?: unknown
  properties?: Record<string, MutableField>
  required?: string[]
  additionalProperties?: boolean
}

/** 原型链敏感键：即使 enum 的规范字符串标量恰好等于它们，也绝不写进标签对象。 */
const FORBIDDEN_ENUM_LABEL_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 标签禁止的码点：C0/C1 控制、换行/段落分隔、双向控制、零宽、软连字符、变体选择符、标签区。 */
function isForbiddenEnumLabelCodePoint(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0000 && code <= 0xe007f)
  )
}

/** 按码点截断：`slice` 数的是 UTF-16 码元，会把代理对切成两半。 */
function clip(value: string, max: number): string {
  const points = Array.from(value)
  return points.length <= max ? value : points.slice(0, max).join('')
}

function stringAt(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.every((item): item is string => typeof item === 'string') ? [...value] : undefined
}

/**
 * 复制一份可写的 JSON 值：视图一旦被缓存，调用方改它不该反噬 manifest。
 *
 * 走 `JSON.parse(JSON.stringify(...))` 而不是 `structuredClone`：这个包不给宿主定 lib
 * （浏览器与 node 都用），`structuredClone` 在没有 DOM/node 类型的工程里会编译失败；
 * 而 schema 里的 `default`/`enum` 本来就是 JSON 值，JSON 往返是同一件事。
 */
function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * `JSON.stringify` 之后的 UTF-8 字节数；逐码点算，不依赖 `TextEncoder` 与 `Buffer`。
 *
 * 与 `packages/lodestar-spec/src/items.ts` 的 `utf8Length` 同一口径（同样的理由、同样的算法）；
 * 这里保留一份私有副本而不是导出那个函数，是为了不把一个内部工具塞进包的公开面。
 */
function utf8Length(text: string): number {
  let bytes = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

/**
 * 校验单个 enumLabels 标签：非空/非全空白的纯文本字符串，最多 64 码点，且不含控制、双向、零宽、换行字符。
 * 投影与装载期校验共用这一判定，避免两处禁字符集漂移。
 */
export function isValidEnumLabel(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.trim().length === 0) return false
  const points = Array.from(value)
  if (points.length > INPUT_SCHEMA_ENUM_LABEL_MAX_CHARS) return false
  for (const point of points) {
    const code = point.codePointAt(0) ?? 0
    if (isForbiddenEnumLabelCodePoint(code)) return false
  }
  return true
}

/**
 * 只保留 enum 内实际存在的规范字符串标量键（string|number|boolean，`String(value)`）。
 * 标签对象无原型、属性不可写、整对象冻结；原型敏感键与非法标签一律跳过。
 */
function buildEnumLabels(rawLabels: unknown, enumValues: readonly unknown[] | undefined): Record<string, string> | undefined {
  if (enumValues === undefined || typeof rawLabels !== 'object' || rawLabels === null || Array.isArray(rawLabels)) {
    return undefined
  }
  const source = rawLabels as Record<string, unknown>
  const labels: Record<string, string> = Object.create(null) as Record<string, string>
  const seen = new Set<string>()
  let count = 0
  for (const value of enumValues) {
    const kind = typeof value
    if (kind !== 'string' && kind !== 'number' && kind !== 'boolean') continue
    const canonical = String(value)
    if (seen.has(canonical)) continue
    seen.add(canonical)
    if (FORBIDDEN_ENUM_LABEL_KEYS.has(canonical)) continue
    if (!Object.prototype.hasOwnProperty.call(source, canonical)) continue
    const label = source[canonical]
    if (!isValidEnumLabel(label)) continue
    Object.defineProperty(labels, canonical, { value: label, enumerable: true, writable: false, configurable: false })
    count += 1
  }
  if (count === 0) return undefined
  return Object.freeze(labels)
}

function buildProperties(record: Record<string, unknown>): Record<string, MutableField> | undefined {
  const raw = record.properties
  if (typeof raw !== 'object' || raw === null) return undefined
  const properties: Record<string, MutableField> = {}
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) properties[name] = buildField(value)
  return properties
}

function buildField(raw: unknown): MutableField {
  const field: MutableField = {}
  if (typeof raw !== 'object' || raw === null) return field
  const record = raw as Record<string, unknown>

  for (const key of INPUT_SCHEMA_FIELD_KEYS) {
    switch (key) {
      case 'type': {
        const type = stringAt(record, 'type')
        if (type !== undefined) field.type = type
        break
      }
      case 'title': {
        const title = stringAt(record, 'title')
        if (title !== undefined) field.title = clip(title, INPUT_SCHEMA_TITLE_MAX_CHARS)
        break
      }
      case 'description': {
        const description = stringAt(record, 'description')
        if (description !== undefined) field.description = description
        break
      }
      case 'enum': {
        if (Array.isArray(record.enum)) field.enum = cloneValue(record.enum)
        break
      }
      case 'enumLabels': {
        const enumLabels = buildEnumLabels(record.enumLabels, field.enum)
        if (enumLabels !== undefined) field.enumLabels = enumLabels
        break
      }
      case 'default': {
        if ('default' in record) field.default = cloneValue(record.default)
        break
      }
      case 'items': {
        const items = buildField(record.items)
        if (Object.keys(items).length > 0) field.items = items
        break
      }
      case 'properties': {
        const properties = buildProperties(record)
        if (properties !== undefined) field.properties = properties
        break
      }
      case 'required': {
        const required = stringList(record.required)
        if (required !== undefined) field.required = required
        break
      }
      case 'additionalProperties': {
        if (typeof record.additionalProperties === 'boolean') field.additionalProperties = record.additionalProperties
        break
      }
    }
  }
  return field
}

function buildView(schema: Record<string, unknown>): MutableField {
  const view: MutableField = {}
  for (const key of INPUT_SCHEMA_ROOT_KEYS) {
    switch (key) {
      case 'type': {
        const type = stringAt(schema, 'type')
        if (type !== undefined) view.type = type
        break
      }
      case 'properties': {
        const properties = buildProperties(schema)
        if (properties !== undefined) view.properties = properties
        break
      }
      case 'required': {
        const required = stringList(schema.required)
        if (required !== undefined) view.required = required
        break
      }
      case 'additionalProperties': {
        if (typeof schema.additionalProperties === 'boolean') view.additionalProperties = schema.additionalProperties
        break
      }
    }
  }
  return view
}

function bytesOf(view: MutableField): number {
  return utf8Length(JSON.stringify(view))
}

/** 逆序产出字段：预算不够时先削后面的字段，前面的（通常是主键/筛选条件）保持完整描述。 */
function reversedFields(view: MutableField): MutableField[] {
  const properties = view.properties
  if (properties === undefined) return []
  return Object.keys(properties)
    .reverse()
    .map((name) => properties[name])
}

/**
 * 按声明顺序收集所有嵌套字段（含 items 与 properties 子字段）；预算超限时反向逐个丢弃 enumLabels，
 * 先丢尾部标签，保留前部标签，直到回到 6 KiB 内。若整块标签丢完仍超限，保持结构字段不动并置 truncated。
 */
function collectFields(view: MutableField): MutableField[] {
  const fields: MutableField[] = []
  const visit = (field: MutableField): void => {
    fields.push(field)
    if (field.items !== undefined) visit(field.items)
    if (field.properties !== undefined) {
      for (const name of Object.keys(field.properties)) visit(field.properties[name])
    }
  }
  if (view.properties !== undefined) {
    for (const name of Object.keys(view.properties)) visit(view.properties[name])
  }
  return fields
}

/**
 * 把一份资产的 `inputSchema` 投影成有界视图。
 *
 * 裁剪顺序固定：先截字段标题（建视图时就做了），再逆序把描述退到 120 字，
 * 再逆序把描述整个删掉，最后逆序整块丢弃 enumLabels。**任何一步都不删字段、不改 `required`**。
 *
 * `truncated` 的含义是「视图已经不等于原文」：标题/描述被截短或删掉、enumLabels 因预算被丢弃都算；
 * 裁完仍超预算时也照样为真——那种情况说明超预算的不是可裁层（枚举、默认值或字段名很长），
 * 读端据此决定要不要换展示方式。
 */
export function projectInputSchema(schema: Record<string, unknown>): {
  readonly view: InputSchemaView
  readonly bytes: number
  readonly truncated: boolean
} {
  const view = buildView(schema)
  let bytes = bytesOf(view)
  let truncated = false

  if (bytes > INPUT_SCHEMA_MAX_BYTES) {
    for (const field of reversedFields(view)) {
      if (field.description === undefined) continue
      field.description = clip(field.description, INPUT_SCHEMA_DESC_MAX_CHARS)
      truncated = true
      bytes = bytesOf(view)
      if (bytes <= INPUT_SCHEMA_MAX_BYTES) break
    }
  }

  if (bytes > INPUT_SCHEMA_MAX_BYTES) {
    for (const field of reversedFields(view)) {
      if (field.description === undefined) continue
      delete field.description
      truncated = true
      bytes = bytesOf(view)
      if (bytes <= INPUT_SCHEMA_MAX_BYTES) break
    }
  }

  if (bytes > INPUT_SCHEMA_MAX_BYTES) {
    for (const field of collectFields(view).reverse()) {
      if (field.enumLabels === undefined) continue
      delete field.enumLabels
      truncated = true
      bytes = bytesOf(view)
      if (bytes <= INPUT_SCHEMA_MAX_BYTES) break
    }
  }

  return { view, bytes, truncated: truncated || bytes > INPUT_SCHEMA_MAX_BYTES }
}
