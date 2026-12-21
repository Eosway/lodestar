import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import { loadSchemas, resolveSchemaDir } from '../../src/schemas.js'

const require = createRequire(import.meta.url)
const specRoot = dirname(require.resolve('@eosway/lodestar-spec/package.json'))

describe('where the contract schemas live', () => {
  // 这条用例钉的是**优先级**，不是文件内容。dist 优先时会出现「测试走源码全绿、
  // 服务读陈旧 dist」，而 schema 收紧（读类 audit 必须表态）恰恰是那种失败最难发现的方向。
  it('the source directory is preferred over build output when it exists', () => {
    const source = join(specRoot, 'src', 'schemas')
    expect(existsSync(source)).toBe(true)

    const resolved = resolveSchemaDir()
    expect(resolved).toBe(source)
    expect(resolved.split(sep).join('/')).toContain('/src/schemas')
  })

  it('all three schemas read from that directory as valid JSON objects', () => {
    const dir = resolveSchemaDir()
    for (const name of ['capset.schema.json', 'tool.schema.json', 'binding.schema.json']) {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>
      expect(typeof parsed).toBe('object')
      expect(parsed).not.toBeNull()
    }
  })

  it('the three schemas loadSchemas returns match the directory on disk', () => {
    const dir = resolveSchemaDir()
    const schemas = loadSchemas()
    const onDisk = (name: string): object => JSON.parse(readFileSync(join(dir, name), 'utf8')) as object

    expect(schemas.capset).toEqual(onDisk('capset.schema.json'))
    expect(schemas.tool).toEqual(onDisk('tool.schema.json'))
    expect(schemas.binding).toEqual(onDisk('binding.schema.json'))
  })
})
