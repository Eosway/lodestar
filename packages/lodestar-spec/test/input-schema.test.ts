import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import * as spec from '../src/index.js'

/**
 * 真实 capset 不在本仓（它是资产，单独发布），所以按「环境变量优先、同级目录兜底」找。
 * 找不到就跳过实测那组：用例的价值在数字，不在替不存在的东西编数。
 */
const capsetDir = process.env.LODESTAR_CAPSET_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', 'capset-water')

/** 成员包的 `tools/` 下的 json 才是工具声明；`capset.json`、`bindings/`、`evals/` 都不是。 */
function toolFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...toolFiles(path))
      continue
    }
    if (entry.name.endsWith('.json') && path.split(sep).includes('tools')) found.push(path)
  }
  return found
}

interface ToolFile {
  readonly name: string
  readonly inputSchema: Record<string, unknown>
}

const tools: ToolFile[] = existsSync(capsetDir)
  ? toolFiles(capsetDir)
      .map((file) => JSON.parse(readFileSync(file, 'utf8')) as ToolFile)
      .filter((tool) => typeof tool.inputSchema === 'object' && tool.inputSchema !== null)
  : []

describe.skipIf(tools.length === 0)('projectInputSchema over the real capset', () => {
  const projected = tools.map((tool) => ({ tool, ...spec.projectInputSchema(tool.inputSchema) }))

  it('projects all 38 tools, and today not one of them needs cutting', () => {
    expect(tools).toHaveLength(38)
    expect(projected.every((entry) => typeof entry.view === 'object')).toBe(true)
    expect(projected.filter((entry) => entry.truncated)).toHaveLength(0)
  })

  it('keeps the whole capability surface under 24 KiB', () => {
    const total = projected.reduce((sum, entry) => sum + entry.bytes, 0)
    expect(total).toBeLessThanOrEqual(24576)
  })

  it('keeps every field of alarm.search, in the same set as the asset', () => {
    const entry = projected.find((candidate) => candidate.tool.name === 'alarm.search')
    expect(entry).toBeDefined()
    const assetFields = (entry?.tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(entry?.view.properties ?? {}).sort()).toStrictEqual(Object.keys(assetFields).sort())
  })

  it('carries no $schema and no examples into the view', () => {
    const text = JSON.stringify(projected.map((entry) => entry.view))
    expect(text.split('"$schema"').length - 1).toBe(0)
    expect(text.split('"examples"').length - 1).toBe(0)
  })

  it('never leaves a field title longer than 8 code points', () => {
    const titles = projected.flatMap((entry) => Object.values(entry.view.properties ?? {}).map((field) => field.title))
    for (const title of titles) if (title !== undefined) expect(Array.from(title).length).toBeLessThanOrEqual(8)
  })
})

describe('projectInputSchema', () => {
  it('drops the keys the panel cannot use and keeps the ones it needs', () => {
    const { view, bytes } = spec.projectInputSchema({
      $schema: 'https://eosway.dev/lodestar/schemas/tool.schema.json',
      $id: 'https://example.test/input.json',
      title: '工具级标题',
      examples: [{ a: 1 }],
      type: 'object',
      additionalProperties: false,
      required: ['a'],
      properties: { a: { type: 'string', description: '甲' }, b: { type: 'integer', default: 1 } },
    })

    expect(Object.keys(view).sort()).toStrictEqual(['additionalProperties', 'properties', 'required', 'type'])
    expect(Object.keys(view.properties ?? {})).toStrictEqual(['a', 'b'])
    expect(view.required).toStrictEqual(['a'])
    expect(bytes).toBe(new TextEncoder().encode(JSON.stringify(view)).length)
  })

  it('clips a long title by code point, so an emoji is never cut in half', () => {
    const title = 'a🔧🔧🔧🔧🔧🔧🔧🔧🔧🔧🔧'
    expect(Array.from(title)).toHaveLength(12)

    const { view } = spec.projectInputSchema({ type: 'object', properties: { x: { type: 'string', title } } })
    const clipped = view.properties?.x?.title
    expect(clipped).toBe(`a${'🔧'.repeat(7)}`)
    expect(Array.from(clipped as string)).toHaveLength(8)
  })

  it('recurses into array items and nested objects', () => {
    const { view } = spec.projectInputSchema({
      type: 'object',
      properties: {
        rows: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' }, note: { type: 'string', description: '备注' } },
          },
        },
      },
    })

    expect(view.properties?.rows?.items?.type).toBe('object')
    expect(view.properties?.rows?.items?.required).toStrictEqual(['id'])
    expect(Object.keys(view.properties?.rows?.items?.properties ?? {})).toStrictEqual(['id', 'note'])
  })

  it('is a pure function: the input is untouched and two calls agree', () => {
    const input = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'string', title: '一二三四五六七八九十', description: '描述', default: { keep: true }, enum: ['x'] } },
    }
    const snapshot = structuredClone(input)

    const first = spec.projectInputSchema(input)
    const second = spec.projectInputSchema(input)

    expect(input).toStrictEqual(snapshot)
    expect(JSON.stringify(first.view)).toBe(JSON.stringify(second.view))
    // 视图里的 default/enum 是副本：改视图不该反噬入参。
    ;(first.view.properties?.a?.default as { keep: boolean }).keep = false
    expect(input).toStrictEqual(snapshot)
    expect(second.view.properties?.a?.default).toStrictEqual({ keep: true })
  })

  it('cuts descriptions instead of fields when the projection blows the byte bound', () => {
    const properties: Record<string, unknown> = {}
    for (let index = 0; index < 30; index += 1) {
      properties[`field${index}`] = { type: 'string', description: '中'.repeat(200) }
    }
    const input = { type: 'object', additionalProperties: false, properties }

    const { view, bytes, truncated } = spec.projectInputSchema(input)

    expect(bytes).toBeLessThanOrEqual(spec.INPUT_SCHEMA_MAX_BYTES)
    expect(truncated).toBe(true)
    expect(Object.keys(view.properties ?? {})).toHaveLength(30)
    expect(view.additionalProperties).toBe(false)
    const longest = Math.max(...Object.values(view.properties ?? {}).map((field) => Array.from(field.description ?? '').length))
    expect(longest).toBeLessThanOrEqual(spec.INPUT_SCHEMA_DESC_MAX_CHARS)
  })

  it('states its own bounds so a change to them cannot pass unnoticed', () => {
    expect(spec.INPUT_SCHEMA_MAX_BYTES).toBe(6144)
    expect(spec.INPUT_SCHEMA_TITLE_MAX_CHARS).toBe(8)
    expect(spec.INPUT_SCHEMA_DESC_MAX_CHARS).toBe(120)
  })
})
