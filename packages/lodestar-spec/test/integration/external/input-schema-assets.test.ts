import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import * as spec from '../../../src/index.js'

/**
 * 真实 capset 不在本仓（它是资产，单独发布），所以按「环境变量优先、同级目录兜底」找。
 * 找不到就跳过实测那组：用例的价值在数字，不在替不存在的东西编数。
 */
const capsetDir = process.env.LODESTAR_CAPSET_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', '..', '..', 'capset-water')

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

  it('projects all 40 tools, and today not one of them needs cutting', () => {
    expect(tools).toHaveLength(40)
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
