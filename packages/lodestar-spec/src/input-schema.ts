/**
 * 能力面里的输入 schema 视图：把资产的 `inputSchema` 裁成「面板画表单要用的那部分」。
 *
 * 裁的边界是刻意画清楚的：
 * - **只裁描述类文本**：字段 `title` 按码点截 8 字，`description` 在超预算时先截 120 字、再整个删；
 * - **字段集合一个不动**：少一个字段就是少一个输入项，面板不会替你补回来；
 * - `required` 与 `additionalProperties` 原样保留：它们决定表单校验，不是展示层细节。
 *
 * 纯函数：不改入参，也不引用入参里的对象（`enum` 与 `default` 都复制一份），
 * 所以调用方可以安全地缓存、比对、复用同一份 manifest。
 */

/** 一张投影的 UTF-8 字节上限。38 个工具的 `inputSchema` 合计 19.5 KB，单张最大 1296 B——6 KiB 是余量不是常态。 */
export const INPUT_SCHEMA_MAX_BYTES = 6 * 1024

/** 字段标题最多几个字符（**码点**计数）。面板拿它当标签，截半个 emoji 会显示成方块。 */
export const INPUT_SCHEMA_TITLE_MAX_CHARS = 8

/** 字段描述在超预算时先退到几个字符，再退到「没有描述」。 */
export const INPUT_SCHEMA_DESC_MAX_CHARS = 120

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
  items?: MutableField
  default?: unknown
  properties?: Record<string, MutableField>
  required?: string[]
  additionalProperties?: boolean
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

  const type = stringAt(record, 'type')
  if (type !== undefined) field.type = type
  const title = stringAt(record, 'title')
  if (title !== undefined) field.title = clip(title, INPUT_SCHEMA_TITLE_MAX_CHARS)
  const description = stringAt(record, 'description')
  if (description !== undefined) field.description = description
  if (Array.isArray(record.enum)) field.enum = cloneValue(record.enum)
  if ('default' in record) field.default = cloneValue(record.default)

  const items = buildField(record.items)
  if (Object.keys(items).length > 0) field.items = items
  const properties = buildProperties(record)
  if (properties !== undefined) field.properties = properties
  const required = stringList(record.required)
  if (required !== undefined) field.required = required
  if (typeof record.additionalProperties === 'boolean') field.additionalProperties = record.additionalProperties
  return field
}

function buildView(schema: Record<string, unknown>): MutableField {
  const view: MutableField = {}
  const type = stringAt(schema, 'type')
  if (type !== undefined) view.type = type
  const properties = buildProperties(schema)
  if (properties !== undefined) view.properties = properties
  const required = stringList(schema.required)
  if (required !== undefined) view.required = required
  if (typeof schema.additionalProperties === 'boolean') view.additionalProperties = schema.additionalProperties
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
 * 把一份资产的 `inputSchema` 投影成有界视图。
 *
 * 裁剪顺序固定：先截字段标题（建视图时就做了），再逆序把描述退到 120 字，
 * 再逆序把描述整个删掉。**任何一步都不删字段、不改 `required`**。
 *
 * `truncated` 的含义是「视图已经不等于原文」：描述被截短或删掉都算；裁完仍超预算时也照样为真
 * ——那种情况说明超预算的不是描述（枚举、默认值或字段名很长），读端据此决定要不要换展示方式。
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
      bytes = bytesOf(view)
      if (bytes <= INPUT_SCHEMA_MAX_BYTES) break
    }
  }

  return { view, bytes, truncated: truncated || bytes > INPUT_SCHEMA_MAX_BYTES }
}
