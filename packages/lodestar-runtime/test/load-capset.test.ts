import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { CapsetLoadError } from '../src/index.js'
import { loadCapset } from '../src/node/index.js'
import { schemas } from './support/schemas.js'

const queryTool = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { level: 'basic' },
}

const queryBinding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

const manifest = {
  name: 'water-alarm',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
}

const dirs: string[] = []

async function packDir(files: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'lodestar-capset-'))
  dirs.push(root)

  for (const [name, value] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  }
  return root
}

const validFiles = {
  'capset.json': manifest,
  'tools/alarm.query.json': queryTool,
  'bindings/alarm.query.json': queryBinding,
}

async function issuesOf(dir: string): Promise<readonly { file: string }[]> {
  try {
    await loadCapset({ dir, schemas })
  } catch (error) {
    if (error instanceof CapsetLoadError) return error.issues
    throw error
  }
  throw new Error('预期 loadCapset 失败')
}

describe('loadCapset', () => {
  it('读取目录并编译出注册表', async () => {
    const dir = await packDir(validFiles)
    const capset = await loadCapset({ dir, schemas })

    expect(capset.manifest.name).toBe('water-alarm')
    expect(capset.registry.names()).toEqual(['alarm.query'])
  })

  it('JSON 损坏时错误指向具体文件', async () => {
    const dir = await packDir({ ...validFiles, 'tools/alarm.query.json': '{oops' })
    const issues = await issuesOf(dir)

    expect(issues).toEqual([expect.objectContaining({ file: 'tools/alarm.query.json' })])
  })

  it('缺少 capset.json 时直接失败', async () => {
    const dir = await packDir({ 'tools/alarm.query.json': queryTool })

    await expect(loadCapset({ dir, schemas })).rejects.toBeInstanceOf(CapsetLoadError)
  })

  it('声明支持的能力没有工具时报错', async () => {
    const dir = await packDir({
      'capset.json': { ...manifest, capabilities: { supported: ['alarm.missing'] } },
      'tools/alarm.query.json': queryTool,
      'bindings/alarm.query.json': queryBinding,
    })
    const issues = await issuesOf(dir)

    expect(issues.some((issue) => issue.file === 'capset.json')).toBe(true)
  })
})

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
