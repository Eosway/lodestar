import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, type CapsetFiles } from '../../src/index.js'

import { schemas } from '../support/unit/schemas.js'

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
  request: {
    type: 'http',
    method: 'POST',
    path: '/api/alert/data/close',
    successWhen: { path: '$.code', equals: 0 },
  },
  verify: { tool: 'alarm.query', args: {}, expect: { path: '$.ok', equals: true } },
}
const manifest = { name: 'water-alarm', version: '1.0.0', requiresKernel: '^1.0.0', capabilities: { supported: ['alarm.query'] } }
const files = (patch: Partial<CapsetFiles> = {}): CapsetFiles => ({
  manifest,
  tools: { 'alarm.query.json': queryTool },
  bindings: { 'alarm.query.json': queryBinding },
  ...patch,
})

function failureOf(run: () => unknown): CapsetLoadError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(CapsetLoadError)
    return error as CapsetLoadError
  }
  throw new Error('expected CapsetLoadError')
}

describe('compileCapset', () => {
  it('compiles a valid capset into a registry with input and output validators', () => {
    const capset = compileCapset(files(), schemas)
    expect(capset.manifest.name).toBe('water-alarm')
    expect(capset.registry.names()).toEqual(['alarm.query'])
    expect(capset.diagnostics).toEqual([])
    expect(capset.registry.get('alarm.query')?.validateInput?.({})).toEqual({ ok: true })
    expect(capset.registry.get('alarm.query')?.validateOutput?.({})).toEqual({ ok: true })
  })

  it('rejects tools or bindings that miss schema rules or cross references', () => {
    expect(() => compileCapset(files({ bindings: {} }), schemas)).toThrow(CapsetLoadError)
    expect(() =>
      compileCapset(files({ bindings: { 'ghost.json': { tool: 'ghost.tool', request: { type: 'http', method: 'GET', path: '/x' } } } }), schemas)
    ).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ tools: { 'alarm.query.json': { ...queryTool, audit: {} } } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ tools: { 'alarm.query.json': { ...closeTool, granularity: 'C1' } } }), schemas)).toThrow(CapsetLoadError)
  })

  it('applies dataScope policy: off reports undeclared endpoints, require blocks with an actionable issue', () => {
    const scoped = {
      ...manifest,
      sources: {
        accountAlarms: { method: 'GET', path: '/api/alert/data/list', dataScope: 'actor' },
        pipeHistory: { method: 'GET', path: '/api/pipeHistory' },
        deviceTypes: { method: 'GET', path: '/api/dict/types', dataScope: 'global' },
      },
    }
    const off = compileCapset(files({ manifest: scoped }), schemas)
    expect(off.dataScopes.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
    expect(off.dataScopes.global.map((endpoint) => endpoint.name)).toEqual(['deviceTypes'])
    expect(off.dataScopes.unsourced).toEqual([])

    const failure = failureOf(() => compileCapset(files({ manifest: scoped }), schemas, { dataScopePolicy: 'require' }))
    expect(failure.issues[0]).toMatchObject({ file: 'capset.json', path: '/sources/pipeHistory/dataScope' })
    expect(failure.dataScopes?.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
  })

  it('rejects illegal enumLabels while keeping valid labels on compiled schemas', () => {
    const valid = {
      ...queryTool,
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'done'], enumLabels: { pending: '待处理', done: '已完成' } },
          count: { type: 'integer', enum: [1, 2], enumLabels: { '1': '一' } },
        },
      },
    }
    const ok = compileCapset(files({ tools: { 'alarm.query.json': valid } }), schemas)
    expect(ok.registry.get('alarm.query')?.manifest.inputSchema).toEqual(valid.inputSchema)

    const noEnum = { ...queryTool, inputSchema: { type: 'object', properties: { status: { type: 'string', enumLabels: { pending: 'x' } } } } }
    expect(failureOf(() => compileCapset(files({ tools: { 'alarm.query.json': noEnum } }), schemas)).issues[0]).toMatchObject({
      file: 'tools/alarm.query.json',
      path: '/inputSchema/properties/status/enumLabels',
    })
    const prototypeKey = {
      ...queryTool,
      inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['constructor'], enumLabels: JSON.parse('{"constructor":"x"}') } } },
    }
    expect(failureOf(() => compileCapset(files({ tools: { 'alarm.query.json': prototypeKey } }), schemas)).issues[0]).toMatchObject({
      path: '/inputSchema/properties/status/enumLabels/constructor',
    })
  })

  it('validates ui.chart paths and pie series at load time while retaining valid chart hints', () => {
    const valid = { ...queryTool, ui: { chart: { kind: 'line', x: '$.at', series: [{ name: '压力', y: '$.value' }] } } }
    expect(compileCapset(files({ tools: { 'alarm.query.json': valid } }), schemas).registry.get('alarm.query')?.manifest.ui).toEqual(valid.ui)

    const badX = { ...queryTool, ui: { chart: { kind: 'line', x: 'at', series: [{ name: '压力', y: '$.value' }] } } }
    expect(failureOf(() => compileCapset(files({ tools: { 'alarm.query.json': badX } }), schemas)).issues[0]).toMatchObject({
      file: 'tools/alarm.query.json',
      path: '/ui/chart/x',
    })
    const pie = {
      ...queryTool,
      ui: {
        chart: {
          kind: 'pie',
          x: '$.at',
          series: [
            { name: 'a', y: '$.a' },
            { name: 'b', y: '$.b' },
          ],
        },
      },
    }
    expect(failureOf(() => compileCapset(files({ tools: { 'alarm.query.json': pie } }), schemas)).issues[0]).toMatchObject({
      path: '/ui/chart/series',
    })
  })

  it('degrades a mismatched confirmation card without blocking and stays silent for honest cards', () => {
    const purge = {
      ...closeTool,
      name: 'alarm.purge',
      reversibility: 'irreversible',
      confirmation: { required: true, card: 'create' },
    }
    const purgeBinding = { ...closeBinding, tool: 'alarm.purge', request: { ...closeBinding.request, path: '/api/alert/purge' } }
    const purgeFiles = (tool: Record<string, unknown>) => ({
      manifest: { ...manifest, capabilities: { supported: ['alarm.query', 'alarm.purge'] } },
      tools: { 'alarm.query.json': queryTool, 'alarm.purge.json': tool },
      bindings: { 'alarm.query.json': queryBinding, 'alarm.purge.json': purgeBinding },
    })
    const degraded = compileCapset(purgeFiles(purge), schemas)
    expect(degraded.registry.names()).toEqual(['alarm.query', 'alarm.purge'])
    expect(degraded.diagnostics).toHaveLength(1)
    expect(degraded.diagnostics[0]).toMatchObject({ kind: 'degraded', tool: 'alarm.purge' })
    expect(degraded.diagnostics[0]?.reason.trim().length).toBeGreaterThan(0)

    const honest = compileCapset(purgeFiles({ ...purge, confirmation: { required: true, card: 'delete' } }), schemas)
    expect(honest.diagnostics).toEqual([])
  })

  it('requires verify for write tools and restricts verify targets to read tools', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    const noVerify = { tool: closeBinding.tool, request: closeBinding.request }
    expect(() =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': noVerify } }), schemas)
    ).toThrow(CapsetLoadError)

    const writeManifest = { ...manifest, capabilities: { supported: ['alarm.query', 'alarm.close', 'alarm.ack'] } }
    const ack = { ...closeTool, name: 'alarm.ack', title: '确认报警', permissions: ['alarm:read', 'alarm:ack'] }
    const ackBinding = { ...closeBinding, tool: 'alarm.ack', request: { ...closeBinding.request, path: '/api/alert/ack' } }
    const toWrite = {
      ...closeBinding,
      verify: { tool: 'alarm.ack', args: {}, expect: { path: '$.ok', equals: true } },
    }
    const failure = failureOf(() =>
      compileCapset(
        files({
          manifest: writeManifest,
          tools: { 'alarm.query.json': queryTool, 'alarm.close.json': closeTool, 'alarm.ack.json': ack },
          bindings: { 'alarm.query.json': queryBinding, 'alarm.close.json': toWrite, 'alarm.ack.json': ackBinding },
        }),
        schemas
      )
    )
    expect(failure.issues[0]).toMatchObject({ file: 'bindings/alarm.close.json', path: '/bindings/alarm.close/verify/tool' })
    expect(
      compileCapset(
        files({
          manifest: { ...manifest, capabilities: { supported: ['alarm.query', 'alarm.close'] } },
          tools: { 'alarm.query.json': queryTool, 'alarm.close.json': closeTool },
          bindings: { 'alarm.query.json': queryBinding, 'alarm.close.json': closeBinding },
        }),
        schemas
      ).registry.names()
    ).toEqual(['alarm.query', 'alarm.close'])
  })

  it('fails closed when audit omits logInput or schemas cannot be compiled', () => {
    const noAudit = failureOf(() => compileCapset(files({ tools: { 'alarm.query.json': { ...queryTool, audit: {} } } }), schemas))
    expect(noAudit.issues[0]).toMatchObject({ file: 'tools/alarm.query.json', path: '/audit/logInput' })
    const broken = { ...queryTool, outputSchema: { type: 'object', required: 'items' } }
    const schemaFailure = failureOf(() => compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas))
    expect(schemaFailure.issues.find((issue) => issue.path === '/outputSchema')).toMatchObject({ file: 'tools/alarm.query.json', path: '/outputSchema' })
  })
})
