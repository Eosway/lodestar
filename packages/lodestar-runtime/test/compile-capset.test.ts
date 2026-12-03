import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, compileIndex, type CapsetFiles, type CompiledLeaf } from '../src/index.js'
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
  audit: {},
}

const closeTool = {
  ...queryTool,
  name: 'alarm.close',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  audit: { logInput: true, logOutput: true },
  idempotency: { required: true },
  confirmation: { required: true, strategy: 'single' },
}

const queryBinding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }
const closeBinding = {
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close', successWhen: { path: '$.code', equals: 0 } },
}

const manifest = {
  name: 'water-alarm',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
}

const files = (patch: Partial<CapsetFiles> = {}): CapsetFiles => ({
  manifest,
  tools: { 'alarm.query.json': queryTool },
  bindings: { 'alarm.query.json': queryBinding },
  ...patch,
})

describe('compileCapset', () => {
  it('合法包编译出注册表', () => {
    const capset = compileCapset(files(), schemas)

    expect(capset.manifest.name).toBe('water-alarm')
    expect(capset.registry.names()).toEqual(['alarm.query'])
    expect(capset.diagnostics).toEqual([])
  })

  it('C1 写工具被 Schema 拒绝，错误指向具体文件', () => {
    const bad = { ...closeTool, granularity: 'C1' }

    expect(() => compileCapset(files({ tools: { 'alarm.close.json': bad }, bindings: { 'alarm.close.json': closeBinding } }), schemas)).toThrow(CapsetLoadError)

    try {
      compileCapset(files({ tools: { 'alarm.close.json': bad }, bindings: { 'alarm.close.json': closeBinding } }), schemas)
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues[0].file).toBe('tools/alarm.close.json')
      expect(issues.length).toBeGreaterThan(0)
    }
  })

  it('缺少同名绑定时报错', () => {
    expect(() => compileCapset(files({ bindings: {} }), schemas)).toThrow(CapsetLoadError)
  })

  it('绑定指向不存在的工具时报错', () => {
    expect(() =>
      compileCapset(files({ bindings: { 'ghost.json': { tool: 'ghost.tool', request: { type: 'http', method: 'GET', path: '/x' } } } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('capabilities.missing 的工具不注册，也不要求绑定', () => {
    const capset = compileCapset(
      files({
        manifest: {
          ...manifest,
          capabilities: {
            supported: [],
            missing: [{ tool: 'alarm.close', reason: '无专用关闭接口', resolution: 'not_exposed', blocker: 'backend' }],
          },
        },
        tools: { 'alarm.close.json': closeTool },
        bindings: {},
      }),
      schemas
    )

    expect(capset.registry.names()).toEqual([])
    expect(capset.diagnostics).toEqual([{ kind: 'missing', tool: 'alarm.close', reason: '无专用关闭接口' }])
  })

  it('未在 capabilities 声明的工具被拒', () => {
    const badManifest = { ...manifest, capabilities: { supported: [] } }

    expect(() => compileCapset(files({ manifest: badManifest }), schemas)).toThrow(CapsetLoadError)
  })

  it('同名绑定出现在两个文件时被拒', () => {
    const bindings = { 'a.json': queryBinding, 'b.json': queryBinding }

    expect(() => compileCapset(files({ bindings }), schemas)).toThrow(CapsetLoadError)
  })

  it('只读工具不能绑定 PUT/PATCH/DELETE', () => {
    const badBinding = { ...queryBinding, request: { ...queryBinding.request, method: 'DELETE' } }

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': badBinding } }), schemas)).toThrow(CapsetLoadError)
  })

  it('写类工具不能使用 GET', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    const badBinding = { ...closeBinding, request: { ...closeBinding.request, method: 'GET' } }

    expect(() =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': badBinding } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('写类工具必须有 successWhen 或 verify', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    const badBinding = { ...closeBinding, request: { type: 'http', method: 'POST', path: '/api/alert/data/close' } }

    expect(() =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': badBinding } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('verify.tool 必须存在且为只读工具', () => {
    const badBinding = {
      ...queryBinding,
      verify: { tool: 'ghost.query', args: {}, expect: { path: '$.ok', equals: true } },
    }

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': badBinding } }), schemas)).toThrow(CapsetLoadError)
  })

  it('按 inputSchema 生成入参校验器', () => {
    const constrained = {
      ...queryTool,
      inputSchema: { type: 'object', required: ['station'], properties: { station: { type: 'string' } } },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': constrained } }), schemas)
    const validate = capset.registry.get('alarm.query')?.validateInput

    expect(validate?.({ station: 'phase-1' })).toEqual({ ok: true })
    expect(validate?.({})).toMatchObject({ ok: false })
  })

  it('inputSchema 无法编译时启动失败', () => {
    const broken = { ...queryTool, inputSchema: { type: 'nonsense' } }

    expect(() => compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas)).toThrow(CapsetLoadError)
  })

  it('按 outputSchema 生成出参校验器，编译一次挂到注册项上', () => {
    const constrained = {
      ...queryTool,
      outputSchema: { type: 'object', required: ['items'], properties: { items: { type: 'array' } } },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': constrained } }), schemas)
    const validate = capset.registry.get('alarm.query')?.validateOutput

    expect(validate?.({ items: [] })).toEqual({ ok: true })
    expect(validate?.({})).toEqual({ ok: false, error: "outputSchema / must have required property 'items'" })
    // 同一个函数对象就是缓存下来的编译产物：不是每次调用现编译
    expect(capset.registry.get('alarm.query')?.validateOutput).toBe(validate)
  })

  it('outputSchema 无法编译时启动失败，错误指向 /outputSchema', () => {
    const broken = { ...queryTool, outputSchema: { type: 'object', required: 'items' } }

    try {
      compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas)
      throw new Error('本应装载失败')
    } catch (error) {
      expect(error).toBeInstanceOf(CapsetLoadError)
      const issue = (error as CapsetLoadError).issues.find((entry) => entry.path === '/outputSchema')
      expect(issue?.message).toContain('outputSchema 无法编译')
    }
  })

  it('extract 表达式复用 core 的路径语法', () => {
    const build = (extract: Record<string, string>) => ({ ...queryBinding, request: { ...queryBinding.request, extract } })

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: 'result.list' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.1abc' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.a[' }) } }), schemas)).toThrow(CapsetLoadError)

    const ok = compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.result.list', ids: '$.items[*].id' }) } }), schemas)
    expect(ok.registry.names()).toEqual(['alarm.query'])
  })

  it('capset.json 缺 capabilities 时被拒', () => {
    const bad = { name: 'x', version: '1.0.0', requiresKernel: '^1.0.0' }

    expect(() => compileCapset(files({ manifest: bad }), schemas)).toThrow(CapsetLoadError)
  })
})

const pumpTool = { ...queryTool, name: 'pump.query', domain: 'pump', permissions: ['pump:read'] }
const pumpBinding = { tool: 'pump.query', request: { type: 'http', method: 'GET', path: '/api/pump/list' } }
const pumpManifest = { name: 'water-pump', version: '0.2.0', requiresKernel: '>=0.0.0', capabilities: { supported: ['pump.query'] } }

const indexFiles = (members: readonly unknown[], patch: Partial<CapsetFiles> = {}): CapsetFiles => ({
  manifest: { name: 'water', version: '1.0.0', requiresKernel: '>=0.0.0', members },
  tools: {},
  bindings: {},
  ...patch,
})

function memberOf(alarm: CompiledLeaf, pump: CompiledLeaf) {
  return [
    { dir: 'alarm', compiled: alarm },
    { dir: 'pump', compiled: pump },
  ]
}

describe('compileIndex', () => {
  const alarm = () => compileCapset(files(), schemas)
  const pump = () => compileCapset({ manifest: pumpManifest, tools: { 'pump.query.json': pumpTool }, bindings: { 'pump.query.json': pumpBinding } }, schemas)

  it('合并成员后是扁平注册表，并记录来源', () => {
    const index = compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump' }]), memberOf(alarm(), pump()), schemas)

    expect(index.kind).toBe('index')
    expect(index.registry.names()).toEqual(['alarm.query', 'pump.query'])
    expect(index.members.map((member) => [member.dir, member.manifest.name, member.toolCount])).toEqual([
      ['alarm', 'water-alarm', 1],
      ['pump', 'water-pump', 1],
    ])

    const provenance = index.registry.get('pump.query')?.provenance
    expect(provenance).toEqual({ capset: 'water-pump', version: '0.2.0', dir: 'pump' })
  })

  it('成员之间工具重名时报错并指出双方成员', () => {
    const duplicated = compileCapset(
      {
        manifest: { ...pumpManifest, capabilities: { supported: ['alarm.query'] }, name: 'water-other' },
        tools: { 'alarm.query.json': queryTool },
        bindings: { 'alarm.query.json': queryBinding },
      },
      schemas
    )

    try {
      compileIndex(
        indexFiles([{ dir: 'alarm' }, { dir: 'other' }]),
        [
          { dir: 'alarm', compiled: alarm() },
          { dir: 'other', compiled: duplicated },
        ],
        schemas
      )
      throw new Error('预期失败')
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toEqual(expect.objectContaining({ source: 'other' }))
      expect(issues[0].message).toContain('alarm 与 other')
    }
  })

  it('成员包名重复时报错', () => {
    const twin = compileCapset(
      {
        manifest: { ...manifest, name: 'water-alarm', capabilities: { supported: ['alarm.query'] } },
        tools: { 'alarm.query.json': queryTool },
        bindings: { 'alarm.query.json': queryBinding },
      },
      schemas
    )

    expect(() =>
      compileIndex(
        indexFiles([{ dir: 'alarm' }, { dir: 'twin' }]),
        [
          { dir: 'alarm', compiled: alarm() },
          { dir: 'twin', compiled: twin },
        ],
        schemas
      )
    ).toThrow(CapsetLoadError)
  })

  it('装配清单目录不允许带 tools/', () => {
    expect(() => compileIndex(indexFiles([{ dir: 'alarm' }], { tools: { 'x.json': queryTool } }), [{ dir: 'alarm', compiled: alarm() }], schemas)).toThrow(
      CapsetLoadError
    )
  })

  it('optional 成员缺失降级为诊断，不阻断', () => {
    const index = compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump', optional: true }]), [{ dir: 'alarm', compiled: alarm() }], schemas, [
      { dir: 'pump', reason: '读取失败：ENOENT' },
    ])

    expect(index.registry.names()).toEqual(['alarm.query'])
    expect(index.diagnostics).toEqual([{ kind: 'member-missing', source: 'pump', reason: '读取失败：ENOENT' }])
  })

  it('成员不能再次声明 members', () => {
    const nested = { ...manifest, members: [{ dir: 'alarm' }] }

    expect(() => compileCapset(files({ manifest: nested }), schemas)).toThrow(CapsetLoadError)
  })
})
