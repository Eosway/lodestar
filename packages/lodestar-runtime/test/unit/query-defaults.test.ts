import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MemoryAuditSink, ToolRegistry, type RegisteredTool, type RuntimeContext } from '../../src/index.js'
import { CapsetLoadError, compileCapset, type CapsetFiles } from '../../src/boot/capset/index.js'
import { buildRequest } from '../../src/exec/request.js'
import { verify } from '../../src/exec/verify.js'
import { createFetchTransport } from '../../src/transport-fetch.js'
import { schemas } from '../support/unit/schemas.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

const TOOL_NAME = 'pump.efficiencyCurve'
const BASE_ARGS = {
  deviceId: 3,
  startTime: '2026-12-22 16:00:00',
  endTime: '2026-12-22 17:30:00',
} as const

function inputSchema(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['deviceId', 'startTime', 'endTime'],
    properties: {
      deviceId: { type: 'integer', enum: [1, 2, 3, 4] },
      startTime: { type: 'string' },
      endTime: { type: 'string' },
      pageIndex: { type: 'integer', minimum: 1, default: 1 },
      pageSize: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
    },
    ...patch,
  }
}

function baseTool(): Record<string, unknown> {
  return {
    name: TOOL_NAME,
    version: '0.1.0',
    title: '查询机组能效曲线',
    description: '查询机组能效评价数据。',
    kind: 'business.query',
    granularity: 'C1',
    domain: 'pump',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['pump:read'],
    inputSchema: inputSchema(),
    outputSchema: { type: 'object' },
    timeoutMs: 20000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true },
  }
}

function baseRequest(): Record<string, unknown> {
  return {
    type: 'http',
    method: 'GET',
    path: '/pumpIntelligentAnalysis/getDeviceEffCurve',
    query: {
      deviceId: '$.deviceId',
      startTime: '$.startTime',
      endTime: '$.endTime',
      pageIndex: '$.pageIndex',
      pageSize: '$.pageSize',
    },
    queryDefaults: { pageIndex: 1, pageSize: 100 },
    successWhen: { path: '$.error', equals: 0 },
  }
}

function filesFor(toolPatch: Record<string, unknown> = {}, requestPatch: Record<string, unknown> = {}): CapsetFiles {
  const tool = { ...baseTool(), ...toolPatch }
  const request = { ...baseRequest(), ...requestPatch }
  return {
    manifest: {
      name: 'water-pump',
      version: '0.2.0',
      requiresKernel: '>=0.0.0',
      capabilities: { supported: [TOOL_NAME] },
    },
    tools: { [`${TOOL_NAME}.json`]: tool },
    bindings: { [`${TOOL_NAME}.json`]: { tool: TOOL_NAME, request } },
  }
}

function compile(toolPatch: Record<string, unknown> = {}, requestPatch: Record<string, unknown> = {}) {
  return compileCapset(filesFor(toolPatch, requestPatch), schemas)
}

function issuesOf(toolPatch: Record<string, unknown> = {}, requestPatch: Record<string, unknown> = {}) {
  try {
    compile(toolPatch, requestPatch)
  } catch (error) {
    expect(error).toBeInstanceOf(CapsetLoadError)
    return (error as CapsetLoadError).issues
  }
  throw new Error('expected CapsetLoadError')
}

function registeredTool(name: string, binding: Binding, patch: Record<string, unknown> = {}): RegisteredTool {
  const manifest = {
    ...baseTool(),
    name,
    ...patch,
  } as unknown as ToolManifest
  return { manifest, binding, validateInput: () => ({ ok: true }) }
}

function contextWith(registry: ToolRegistry, transportCalls: unknown[], audit = new MemoryAuditSink()): RuntimeContext {
  return {
    registry,
    transport: {
      async request(request) {
        transportCalls.push(request)
        return { status: 200, data: { error: 0, errMsg: '', result: { points: [[1, 2]] } } }
      },
    },
    audit,
    actor: { id: 'actor-d02', permissions: ['pump:read'] },
    task: { id: 'task-d02', status: 'Running', granularity: 'C1' },
  }
}

describe('endpoint queryDefaults', () => {
  it('applies queryDefaults only when mapped query value is undefined', () => {
    const compiled = compile()
    const registered = compiled.registry.get(TOOL_NAME)
    expect(registered).toBeDefined()
    const args = { ...BASE_ARGS }
    const request = buildRequest(registered?.binding as Binding, { args })
    expect(request.query).toEqual({ ...BASE_ARGS, pageIndex: 1, pageSize: 100 })
    expect(args).toEqual(BASE_ARGS)
    expect(Object.hasOwn(args, 'pageIndex')).toBe(false)
    expect(Object.hasOwn(args, 'pageSize')).toBe(false)
  })

  it('keeps explicit query values and applies independent partial defaults', () => {
    const compiled = compile()
    const binding = compiled.registry.get(TOOL_NAME)?.binding as Binding
    expect(buildRequest(binding, { args: { ...BASE_ARGS, pageIndex: 2, pageSize: 50 } }).query).toEqual({
      ...BASE_ARGS,
      pageIndex: 2,
      pageSize: 50,
    })
    expect(buildRequest(binding, { args: { ...BASE_ARGS, pageSize: 50 } }).query).toEqual({
      ...BASE_ARGS,
      pageIndex: 1,
      pageSize: 50,
    })
    expect(buildRequest(binding, { args: { ...BASE_ARGS, pageIndex: 2 } }).query).toEqual({
      ...BASE_ARGS,
      pageIndex: 2,
      pageSize: 100,
    })
    expect(buildRequest(binding, { args: { ...BASE_ARGS, pageIndex: 1, pageSize: 100 } }).query).toEqual({
      ...BASE_ARGS,
      pageIndex: 1,
      pageSize: 100,
    })
  })

  it('does not apply queryDefaults to headers, body, or pathParams', () => {
    const compiled = compile(
      {},
      {
        path: '/pump/{deviceId}',
        pathParams: { deviceId: '$.deviceId' },
        headers: { 'x-static': 'keep' },
        body: { deviceId: '$.deviceId' },
        query: { deviceId: '$.deviceId', pageIndex: '$.pageIndex', pageSize: '$.pageSize' },
        queryDefaults: { pageIndex: 1, pageSize: 100 },
      }
    )
    const binding = compiled.registry.get(TOOL_NAME)?.binding as Binding
    const request = buildRequest(binding, { args: { deviceId: 3 } })
    expect(request.path).toBe('/pump/3')
    expect(request.headers).toEqual({ 'x-static': 'keep' })
    expect(request.body).toEqual({ deviceId: 3 })
    expect(request.query).toEqual({ deviceId: 3, pageIndex: 1, pageSize: 100 })
    expect(JSON.stringify(request.headers)).not.toContain('pageIndex')
    expect(JSON.stringify(request.body)).not.toContain('pageIndex')
    expect(request.path).not.toContain('pageIndex')
  })

  it('applies queryDefaults in verify requests through buildRequest', async () => {
    const target = registeredTool(
      'pump.verifyTarget',
      {
        tool: 'pump.verifyTarget',
        request: {
          type: 'http',
          method: 'GET',
          path: '/pumpIntelligentAnalysis/getDeviceEffCurve',
          query: { deviceId: '$.deviceId', pageIndex: '$.pageIndex', pageSize: '$.pageSize' },
          queryDefaults: { pageIndex: 1, pageSize: 100 },
          successWhen: { path: '$.error', equals: 0 },
        },
      },
      { permissions: ['pump:read'], inputSchema: { type: 'object', properties: { deviceId: { type: 'integer' } } } }
    )
    const main = registeredTool('pump.main', {
      tool: 'pump.main',
      request: {
        type: 'http',
        method: 'POST',
        path: '/pump/main',
        query: { deviceId: '$.deviceId' },
        queryDefaults: { pageIndex: 9, pageSize: 999 },
      },
      verify: { tool: 'pump.verifyTarget', args: { deviceId: '$.deviceId' }, expect: { path: '$.error', equals: 0 } },
    })
    const registry = new ToolRegistry().register(target).register(main)
    const transportCalls: unknown[] = []
    const outcome = await verify(contextWith(registry, transportCalls), main, { args: { deviceId: 3 } }, 1)
    expect(outcome).toEqual({ ok: true })
    expect(transportCalls).toHaveLength(1)
    expect((transportCalls[0] as { query?: unknown }).query).toEqual({ deviceId: 3, pageIndex: 1, pageSize: 100 })
  })

  it('keeps explicit null for nullable property and does not fill default', async () => {
    const tool = {
      ...baseTool(),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['deviceId', 'startTime', 'endTime'],
        properties: {
          deviceId: { type: 'integer', enum: [1, 2, 3, 4] },
          startTime: { type: 'string' },
          endTime: { type: 'string' },
          cursor: { type: ['integer', 'null'], default: 7 },
        },
      },
    }
    const request = {
      ...baseRequest(),
      query: { deviceId: '$.deviceId', startTime: '$.startTime', endTime: '$.endTime', cursor: '$.cursor' },
      queryDefaults: { cursor: 7 },
    }
    const compiled = compile(tool, request)
    const registered = compiled.registry.get(TOOL_NAME)
    const binding = registered?.binding as Binding
    const validate = registered?.validateInput as (value: unknown) => unknown

    expect(validate({ ...BASE_ARGS })).toEqual({ ok: true })
    expect(validate({ ...BASE_ARGS, cursor: null })).toEqual({ ok: true })
    expect(buildRequest(binding, { args: { ...BASE_ARGS } }).query).toEqual({ ...BASE_ARGS, cursor: 7 })

    const explicitNullRequest = buildRequest(binding, { args: { ...BASE_ARGS, cursor: null } })
    expect(Object.hasOwn(explicitNullRequest.query as object, 'cursor')).toBe(true)
    expect((explicitNullRequest.query as Record<string, unknown>)['cursor']).toBeNull()

    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ error: 0, errMsg: '', result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetchMock)
    const transport = createFetchTransport({ baseUrl: 'https://example.test' })
    await transport.request(explicitNullRequest)
    const sentUrl = fetchMock.mock.calls[0]?.[0] as string
    expect(sentUrl).not.toContain('cursor=')
  })

  it('rejects prototype keys in queryDefaults, query, and inputSchema properties', () => {
    const defaults = issuesOf({}, { queryDefaults: JSON.parse('{"constructor":1}') })
    expect(defaults).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/request/queryDefaults/constructor', message: 'queryDefaults 含非法原型键：constructor' })])
    )

    const queryPrototype = issuesOf({}, { query: JSON.parse('{"__proto__":"$.pageIndex","pageIndex":"$.pageIndex"}'), queryDefaults: { pageIndex: 1 } })
    expect(queryPrototype).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/request/query/__proto__', message: 'queryDefaults 含非法原型键：__proto__' })])
    )

    const propertyPrototype = issuesOf(
      {
        inputSchema: {
          ...inputSchema(),
          properties: JSON.parse('{"toString":{"type":"integer"},"pageIndex":{"type":"integer","minimum":1,"default":1}}'),
        },
      },
      { query: { pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 1 } }
    )
    expect(propertyPrototype).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/inputSchema/properties/toString', message: 'queryDefaults 含非法原型键：toString' })])
    )
  })

  it('rejects queryDefaults whose key is not in request.query', () => {
    const issues = issuesOf({}, { query: { deviceId: '$.deviceId' }, queryDefaults: { pageIndex: 1 } })
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: `bindings/${TOOL_NAME}.json`,
          path: '/request/queryDefaults/pageIndex',
          message: 'queryDefaults 键不在 request.query 中：pageIndex',
        }),
      ])
    )
  })

  it('rejects queryDefaults with non-direct query mapping', () => {
    const mappings: readonly unknown[] = ['$.nested.pageIndex', '$.items[*].pageIndex', '{{ctx.actor.id}}', 1, '$pageIndex']
    for (const mapping of mappings) {
      const issues = issuesOf({}, { query: { pageIndex: mapping }, queryDefaults: { pageIndex: 1 } })
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: '/request/queryDefaults/pageIndex',
            message: 'queryDefaults 只允许直接映射 $.prop：pageIndex',
          }),
        ])
      )
    }
  })

  it('rejects queryDefaults targeting missing or required input property', () => {
    const noProperties = issuesOf({ inputSchema: { type: 'object' } }, { query: { pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 1 } })
    expect(noProperties).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 目标入参不存在：pageIndex' })])
    )

    const nonObjectProperties = issuesOf(
      { inputSchema: { type: 'object', properties: null } },
      { query: { pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 1 } }
    )
    expect(nonObjectProperties).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 目标入参不存在：pageIndex' })])
    )

    const missingProp = issuesOf(
      { inputSchema: { type: 'object', properties: { deviceId: { type: 'integer' } } } },
      { query: { pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 1 } }
    )
    expect(missingProp).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 目标入参不存在：pageIndex' })])
    )

    const requiredProp = issuesOf(
      {
        inputSchema: {
          ...inputSchema(),
          required: ['deviceId', 'startTime', 'endTime', 'pageIndex'],
        },
      },
      { queryDefaults: { pageIndex: 1 } }
    )
    expect(requiredProp).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 不能作用于必填入参：pageIndex' })])
    )
  })

  it('rejects queryDefaults violating inputSchema property schema or declared default', () => {
    const refSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['deviceId'],
      $defs: { Page: { type: 'integer', minimum: 1 } },
      properties: { deviceId: { type: 'integer' }, pageIndex: { $ref: '#/$defs/Page' } },
    }
    const refIssues = issuesOf({ inputSchema: refSchema }, { query: { deviceId: '$.deviceId', pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 0 } })
    expect(refIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 默认值不符合入参 schema：pageIndex' }),
      ])
    )
    expect(() =>
      compile({ inputSchema: refSchema }, { query: { deviceId: '$.deviceId', pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 2 } })
    ).not.toThrow()

    const comboIssues = issuesOf(
      {
        inputSchema: {
          type: 'object',
          properties: {
            pageIndex: {
              anyOf: [
                { type: 'integer', minimum: 1 },
                { type: 'string', pattern: '^x' },
              ],
            },
          },
        },
      },
      { query: { pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 0 } }
    )
    expect(comboIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 默认值不符合入参 schema：pageIndex' }),
      ])
    )

    const mismatchIssues = issuesOf(
      { inputSchema: { type: 'object', properties: { pageIndex: { type: 'integer', minimum: 1, default: 5 } } } },
      { query: { pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 1 } }
    )
    expect(mismatchIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 默认值与 inputSchema default 不一致：pageIndex' }),
      ])
    )

    const rootComboIssues = issuesOf(
      {
        inputSchema: {
          type: 'object',
          allOf: [{ properties: { pageIndex: { type: 'integer' } } }],
          properties: { pageIndex: { type: 'integer' } },
        },
      },
      { query: { pageIndex: '$.pageIndex' }, queryDefaults: { pageIndex: 1 } }
    )
    expect(rootComboIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/request/queryDefaults/pageIndex', message: 'queryDefaults 无法校验默认值：根 inputSchema 含无法隔离的关键字 allOf' }),
      ])
    )
  })
})
