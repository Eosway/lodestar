import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import { loadSchemas, resolveSchemaDir } from '../src/schemas.js'

const require = createRequire(import.meta.url)
const specRoot = dirname(require.resolve('@eosway/lodestar-spec/package.json'))

describe('契约 Schema 的位置', () => {
  // 这条用例钉的是**优先级**，不是文件内容。dist 优先时会出现「测试走源码全绿、
  // 服务读陈旧 dist」，而 schema 收紧（读类 audit 必须表态）恰恰是那种失败最难发现的方向。
  it('源码目录存在时优先用源码，而不是构建产物', () => {
    const source = join(specRoot, 'src', 'schemas')
    expect(existsSync(source)).toBe(true)

    const resolved = resolveSchemaDir()
    expect(resolved).toBe(source)
    expect(resolved.split(sep).join('/')).toContain('/src/schemas')
  })

  it('三个 schema 都能从这个目录读出来且是合法 JSON 对象', () => {
    const dir = resolveSchemaDir()
    for (const name of ['capset.schema.json', 'tool.schema.json', 'binding.schema.json']) {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>
      expect(typeof parsed).toBe('object')
      expect(parsed).not.toBeNull()
    }
  })

  it('loadSchemas 返回的三份与磁盘上同一目录的内容一致', () => {
    const dir = resolveSchemaDir()
    const schemas = loadSchemas()
    const onDisk = (name: string): object => JSON.parse(readFileSync(join(dir, name), 'utf8')) as object

    expect(schemas.capset).toEqual(onDisk('capset.schema.json'))
    expect(schemas.tool).toEqual(onDisk('tool.schema.json'))
    expect(schemas.binding).toEqual(onDisk('binding.schema.json'))
  })
})
