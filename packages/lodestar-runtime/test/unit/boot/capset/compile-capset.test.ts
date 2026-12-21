import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, type CapsetFiles } from '../../../../src/index.js'

import { schemas } from '../../../support/unit/schemas.js'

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
  confirmation: { required: true },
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
  it('compiles a valid capset into a registry', () => {
    const capset = compileCapset(files(), schemas)

    expect(capset.manifest.name).toBe('water-alarm')
    expect(capset.registry.names()).toEqual(['alarm.query'])
    expect(capset.diagnostics).toEqual([])
  })

  it('rejects a C1 write tool in the schema and points at the offending file', () => {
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

  it('fails when a tool has no binding of the same name', () => {
    expect(() => compileCapset(files({ bindings: {} }), schemas)).toThrow(CapsetLoadError)
  })

  it('fails when a binding points at a tool that does not exist', () => {
    expect(() =>
      compileCapset(files({ bindings: { 'ghost.json': { tool: 'ghost.tool', request: { type: 'http', method: 'GET', path: '/x' } } } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('tools listed under capabilities.missing are not registered and need no binding', () => {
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

  it('rejects a tool that is not declared under capabilities', () => {
    const badManifest = { ...manifest, capabilities: { supported: [] } }

    expect(() => compileCapset(files({ manifest: badManifest }), schemas)).toThrow(CapsetLoadError)
  })

  it('rejects the same binding name appearing in two files', () => {
    const bindings = { 'a.json': queryBinding, 'b.json': queryBinding }

    expect(() => compileCapset(files({ bindings }), schemas)).toThrow(CapsetLoadError)
  })

  it('read tools cannot bind PUT/PATCH/DELETE', () => {
    const badBinding = { ...queryBinding, request: { ...queryBinding.request, method: 'DELETE' } }

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': badBinding } }), schemas)).toThrow(CapsetLoadError)
  })

  it('write kinds cannot use GET', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    const badBinding = { ...closeBinding, request: { ...closeBinding.request, method: 'GET' } }

    expect(() =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': badBinding } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('builds an input validator from inputSchema', () => {
    const constrained = {
      ...queryTool,
      inputSchema: { type: 'object', required: ['station'], properties: { station: { type: 'string' } } },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': constrained } }), schemas)
    const validate = capset.registry.get('alarm.query')?.validateInput

    expect(validate?.({ station: 'phase-1' })).toEqual({ ok: true })
    expect(validate?.({})).toEqual({
      ok: false,
      errors: [],
      missing: ['station'],
    })
  })

  it('startup fails when inputSchema cannot be compiled', () => {
    const broken = { ...queryTool, inputSchema: { type: 'nonsense' } }

    expect(() => compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas)).toThrow(CapsetLoadError)
  })

  it('builds an output validator from outputSchema and attaches it to the registry entry once', () => {
    const constrained = {
      ...queryTool,
      outputSchema: { type: 'object', required: ['items'], properties: { items: { type: 'array' } } },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': constrained } }), schemas)
    const validate = capset.registry.get('alarm.query')?.validateOutput

    expect(validate?.({ items: [] })).toEqual({ ok: true })
    const invalid = validate?.({})
    expect(invalid).toMatchObject({ ok: false, error: expect.any(String) })
    if (invalid !== undefined && !invalid.ok) {
      expect(invalid.error.trim().length).toBeGreaterThan(0)
      expect(invalid.error).toContain('/')
    }
    // 同一个函数对象就是缓存下来的编译产物：不是每次调用现编译
    expect(capset.registry.get('alarm.query')?.validateOutput).toBe(validate)
  })

  it('startup fails when outputSchema cannot be compiled, pointing at /outputSchema', () => {
    const broken = { ...queryTool, outputSchema: { type: 'object', required: 'items' } }

    try {
      compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas)
      throw new Error('本应装载失败')
    } catch (error) {
      expect(error).toBeInstanceOf(CapsetLoadError)
      const issue = (error as CapsetLoadError).issues.find((entry) => entry.path === '/outputSchema')
      expect(issue).toMatchObject({ file: 'tools/alarm.query.json', path: '/outputSchema' })
      expect(issue?.message.trim().length).toBeGreaterThan(0)
    }
  })

  it('extract expressions reuse the core path syntax', () => {
    const build = (extract: Record<string, string>) => ({ ...queryBinding, request: { ...queryBinding.request, extract } })

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: 'result.list' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.1abc' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.a[' }) } }), schemas)).toThrow(CapsetLoadError)

    const ok = compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.result.list', ids: '$.items[*].id' }) } }), schemas)
    expect(ok.registry.names()).toEqual(['alarm.query'])
  })

  it('capset.json without capabilities is rejected', () => {
    const bad = { name: 'x', version: '1.0.0', requiresKernel: '^1.0.0' }

    expect(() => compileCapset(files({ manifest: bad }), schemas)).toThrow(CapsetLoadError)
  })
})
