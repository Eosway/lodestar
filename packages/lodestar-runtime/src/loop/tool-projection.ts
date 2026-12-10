import { isWriteKind, type ToolKind } from '@eosway/lodestar-spec'

/**
 * 工具结果的最小语义投影：只回答「对象是谁、结果几条」。
 *
 * 由**结构化结果**在写入时生成，绝不从渲染文本里解析回来——解析文本等于重新依赖格式，
 * 而格式正是这一步要摆脱的东西。抽到 0 个实体是正常结果：投影宁可少说，也不编造。
 */
export interface ToolResultProjection {
  readonly action: 'query' | 'write'
  /** 结果条数；给不出就不带。 */
  readonly count?: number
  /** 指代锚点：最多 5 个，按出现顺序。 */
  readonly entities: readonly {
    readonly id: string
    readonly name?: string
  }[]
}

/** 指代锚点上限：再多就不是「指代」而是「列表」了，历史里放不下也用不上。 */
const MAX_ENTITIES = 5
const MAX_ID_CHARS = 64
const MAX_NAME_CHARS = 32
/** 遍历深度上限：结果的外壳通常两三层，再深就是正文内容，不是指代所需。 */
const MAX_DEPTH = 3

const ID_SUFFIXES = ['id', 'Id'] as const
const NAME_SUFFIXES = ['name', 'label', 'title'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number'
}

function endsWithAny(key: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => key.endsWith(suffix))
}

/**
 * 条数：数组长度、`total`/`count` 数值、`data` 数组长度，按这个顺序取第一个能确定的。
 *
 * `data` 既是常见的信封（`{data:{total:8,…}}`）也是常见的数组字段名，所以往下再看一层：
 * 取 `data.total` / `data.count` / `data.data` 的长度，仍然是结构，不是猜。
 */
function countOf(data: unknown): number | undefined {
  if (Array.isArray(data)) return data.length
  if (!isRecord(data)) return undefined
  if (typeof data.total === 'number') return data.total
  if (typeof data.count === 'number') return data.count
  if (Array.isArray(data.data)) return data.data.length
  if (isRecord(data.data)) {
    if (typeof data.data.total === 'number') return data.data.total
    if (typeof data.data.count === 'number') return data.data.count
    if (Array.isArray(data.data.data)) return data.data.data.length
  }
  return undefined
}

interface FoundEntity {
  readonly id: string
  readonly name?: string
}

/** 同一个对象里，`id` 与它的 `name`/`label`/`title` 是同一层的兄弟键。 */
function entityOf(node: Record<string, unknown>, idKey: string): FoundEntity {
  const id = String(node[idKey]).slice(0, MAX_ID_CHARS)
  const nameKey = Object.keys(node).find((key) => endsWithAny(key, NAME_SUFFIXES) && isScalar(node[key]))
  if (nameKey === undefined) return { id }
  return { id, name: String(node[nameKey]).slice(0, MAX_NAME_CHARS) }
}

function collectEntities(value: unknown, depth: number, found: FoundEntity[], seen: Set<string>): void {
  if (depth > MAX_DEPTH || found.length >= MAX_ENTITIES) return

  if (Array.isArray(value)) {
    for (const item of value) collectEntities(item, depth + 1, found, seen)
    return
  }

  if (!isRecord(value)) return

  for (const key of Object.keys(value)) {
    if (!endsWithAny(key, ID_SUFFIXES) || !isScalar(value[key])) continue
    const entity = entityOf(value, key)
    if (seen.has(entity.id)) continue
    seen.add(entity.id)
    found.push(entity)
    if (found.length >= MAX_ENTITIES) return
  }

  // 先收同层兄弟，再往下走：深度遍历时「先出现的对象」才是模型最先提到的那个。
  for (const key of Object.keys(value)) collectEntities(value[key], depth + 1, found, seen)
}

/**
 * 从结构化结果派生投影。
 *
 * 只读结构（数组/对象的形状与键名），不读正文：正文字符串里出现 `"id":` 也不算实体。
 * 失败调用没有结果可投影，直接传 `undefined`——`entities` 为空，条数不带，不伪造。
 */
export function projectToolResult(data: unknown, kind: ToolKind): ToolResultProjection {
  const found: FoundEntity[] = []
  collectEntities(data, 0, found, new Set<string>())
  const count = countOf(data)

  return {
    action: isWriteKind(kind) ? 'write' : 'query',
    ...(count === undefined ? {} : { count }),
    entities: found,
  }
}
