import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, type CapsetFiles } from '../src/index.js'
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

const closeTool = {
  ...queryTool,
  name: 'alarm.close',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  audit: { level: 'full' },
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

  it('capset.json 缺 capabilities 时被拒', () => {
    const bad = { name: 'x', version: '1.0.0', requiresKernel: '^1.0.0' }

    expect(() => compileCapset(files({ manifest: bad }), schemas)).toThrow(CapsetLoadError)
  })
})
