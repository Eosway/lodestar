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
  it('projects all 40 tools under 24 KiB without truncation, dropping schema metadata or overlong field titles', () => {
    const projected = tools.map((tool) => ({ tool, ...spec.projectInputSchema(tool.inputSchema) }))
    expect(tools).toHaveLength(40)
    expect(projected.every((entry) => typeof entry.view === 'object')).toBe(true)
    expect(projected.filter((entry) => entry.truncated)).toHaveLength(0)
    expect(projected.reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThanOrEqual(24576)
    const serialized = JSON.stringify(projected.map((entry) => entry.view))
    expect(serialized.split('"$schema"').length - 1).toBe(0)
    expect(serialized.split('"examples"').length - 1).toBe(0)
    const titles = projected.flatMap((entry) => Object.values(entry.view.properties ?? {}).map((field) => field.title))
    for (const title of titles) if (title !== undefined) expect(Array.from(title).length).toBeLessThanOrEqual(8)
  })
})
