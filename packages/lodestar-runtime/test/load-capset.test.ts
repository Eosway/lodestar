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
  audit: { logInput: false },
}

const queryBinding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

const writeTool = {
  ...queryTool,
  name: 'alarm.close',
  title: '关闭报警',
  description: '关闭指定报警。',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  audit: { logInput: true, logOutput: true },
  idempotency: { required: true },
  confirmation: { required: true },
}

const writeBinding = (target: string) => ({
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
  verify: { tool: target, args: { ids: '$.ids' }, expect: { path: '$.ok', equals: true } },
})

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

/** 以 require 装载并取回失败对象：失败也要带出盘点，供启动日志使用。 */
async function requireFailure(dir: string): Promise<CapsetLoadError> {
  try {
    await loadCapset({ dir, schemas, dataScopePolicy: 'require' })
  } catch (error) {
    if (error instanceof CapsetLoadError) return error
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

  it('单包装载时核验目标不在本集内，装载即失败', async () => {
    // 单包没有兄弟成员接手跨成员核验目标：留到运行期才报，就等于「写已经出站、模型还重试」。
    const dir = await packDir({
      'capset.json': { ...manifest, capabilities: { supported: ['alarm.query', 'alarm.close'] } },
      'tools/alarm.query.json': queryTool,
      'tools/alarm.close.json': writeTool,
      'bindings/alarm.query.json': queryBinding,
      'bindings/alarm.close.json': writeBinding('pump.read'),
    })

    const issues = await issuesOf(dir)

    expect(issues).toEqual([
      {
        file: 'bindings/alarm.close.json',
        path: '/bindings/alarm.close/verify/tool',
        message: '核验目标不在本能力集内：alarm.close 的 verify.tool 指向 pump.read',
      },
    ])
  })

  it('单包装载时核验目标在本集内则照常装载', async () => {
    const dir = await packDir({
      'capset.json': { ...manifest, capabilities: { supported: ['alarm.query', 'alarm.close'] } },
      'tools/alarm.query.json': queryTool,
      'tools/alarm.close.json': writeTool,
      'bindings/alarm.query.json': queryBinding,
      'bindings/alarm.close.json': writeBinding('alarm.query'),
    })

    const capset = await loadCapset({ dir, schemas })
    if (capset.kind !== 'leaf') throw new Error(`预期单包产物，实际是 ${capset.kind}`)

    expect(capset.pendingVerifies).toEqual([])
    expect(capset.registry.names()).toEqual(['alarm.close', 'alarm.query'])
  })
})

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const pumpTool = { ...queryTool, name: 'pump.query', domain: 'pump', permissions: ['pump:read'] }
const pumpBinding = { tool: 'pump.query', request: { type: 'http', method: 'GET', path: '/api/pump/list' } }

const indexManifest = (members: readonly unknown[]) => ({
  name: 'water',
  version: '1.0.0',
  requiresKernel: '>=0.0.0',
  members,
})

const memberFiles = (dir: string, name: string) => ({
  [`${dir}/capset.json`]: { ...manifest, name, capabilities: { supported: ['alarm.query'] } },
  [`${dir}/tools/alarm.query.json`]: queryTool,
  [`${dir}/bindings/alarm.query.json`]: queryBinding,
})

describe('loadCapset 装配清单', () => {
  it('展开成员后得到扁平注册表', async () => {
    const dir = await packDir({
      'capset.json': indexManifest([{ dir: 'alarm' }, { dir: 'pump' }]),
      ...memberFiles('alarm', 'water-alarm'),
      'pump/capset.json': { ...manifest, name: 'water-pump', capabilities: { supported: ['pump.query'] } },
      'pump/tools/pump.query.json': pumpTool,
      'pump/bindings/pump.query.json': pumpBinding,
    })

    const capset = await loadCapset({ dir, schemas })

    expect(capset.kind).toBe('index')
    expect(capset.registry.names()).toEqual(['alarm.query', 'pump.query'])
    expect(capset.registry.get('pump.query')?.provenance).toEqual({ capset: 'water-pump', version: '1.0.0', dir: 'pump' })
  })

  it('必需成员缺失时报错并标注成员目录', async () => {
    const dir = await packDir({
      'capset.json': indexManifest([{ dir: 'alarm' }, { dir: 'pump' }]),
      ...memberFiles('alarm', 'water-alarm'),
    })

    const issues = await issuesOf(dir)

    expect(issues).toEqual([expect.objectContaining({ source: 'pump', file: 'pump/capset.json' })])
  })

  it('optional 成员缺失时降级为诊断', async () => {
    const dir = await packDir({
      'capset.json': indexManifest([{ dir: 'alarm' }, { dir: 'pump', optional: true }]),
      ...memberFiles('alarm', 'water-alarm'),
    })

    const capset = await loadCapset({ dir, schemas })

    expect(capset.registry.names()).toEqual(['alarm.query'])
    expect(capset.diagnostics).toEqual([expect.objectContaining({ kind: 'member-missing', source: 'pump' })])
  })

  it('成员不允许再次声明 members', async () => {
    const dir = await packDir({
      'capset.json': indexManifest([{ dir: 'alarm' }]),
      'alarm/capset.json': indexManifest([{ dir: 'pump' }]),
    })

    const issues = await issuesOf(dir)

    expect(issues).toEqual([expect.objectContaining({ source: 'alarm' })])
  })

  it('装配目录带 tools/ 时报错', async () => {
    const dir = await packDir({
      'capset.json': indexManifest([{ dir: 'alarm' }]),
      ...memberFiles('alarm', 'water-alarm'),
      'tools/alarm.query.json': queryTool,
    })

    const issues = await issuesOf(dir)

    expect(issues).toEqual([expect.objectContaining({ file: 'capset.json' })])
  })

  it('dataScopePolicy 透传到装载：缺声明时 require 失败、off 放行', async () => {
    const scoped = {
      ...manifest,
      sources: {
        accountAlarms: { method: 'GET', path: '/api/alert/data/list', dataScope: 'actor' },
        pipeHistory: { method: 'GET', path: '/api/pipeHistory' },
        deviceTypes: { method: 'GET', path: '/api/dict/types', dataScope: 'global' },
      },
    }
    const dir = await packDir({
      'capset.json': scoped,
      'tools/alarm.query.json': queryTool,
      'bindings/alarm.query.json': queryBinding,
    })

    // 失败也要把盘点带出来，启动日志才能先列「哪些端点没表态」再退出。
    const failure = await requireFailure(dir)
    expect(failure.message).toContain('pipeHistory')
    expect(failure.dataScopes?.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])

    const capset = await loadCapset({ dir, schemas, dataScopePolicy: 'off' })
    expect(capset.dataScopes.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
  })

  it('装配层面缺声明时，失败信息保留成员来源与盘点', async () => {
    const dir = await packDir({
      'capset.json': indexManifest([{ dir: 'alarm' }]),
      'alarm/capset.json': { ...manifest, sources: { pipeHistory: { method: 'GET', path: '/api/pipeHistory' } } },
      'alarm/tools/alarm.query.json': queryTool,
      'alarm/bindings/alarm.query.json': queryBinding,
    })

    const failure = await requireFailure(dir)

    expect(failure.issues.every((issue) => issue.source === 'alarm')).toBe(true)
    expect(failure.dataScopes?.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
  })
})
