import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

const load = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'src', 'schemas', `${name}.schema.json`), 'utf8')) as Record<string, unknown>

const schemas = { tool: load('tool'), binding: load('binding'), capset: load('capset') }
const ajv = new Ajv2020({ allErrors: true, strict: false })
const validates = {
  tool: ajv.compile(schemas.tool),
  binding: ajv.compile(schemas.binding),
  capset: ajv.compile(schemas.capset),
}

const readTool = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '只读查询。',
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

const writeTool = {
  ...readTool,
  name: 'alarm.close',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  confirmation: { required: true },
  idempotency: { required: true },
  audit: { logInput: true, logOutput: true },
}

describe('schema contracts', () => {
  it('accepts a read tool and a fully declared write tool but rejects missing audit, unsafe retry or wrong planes', () => {
    expect(schemas.tool.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    expect(validates.tool(readTool)).toBe(true)
    expect(validates.tool(writeTool)).toBe(true)
    expect(validates.tool({ ...readTool, audit: {} })).toBe(false)
    expect(validates.tool({ ...writeTool, audit: { logInput: true, logOutput: false } })).toBe(false)
    expect(validates.tool({ ...writeTool, idempotency: { required: false } })).toBe(false)
    expect(validates.tool({ ...writeTool, retry: { maxAttempts: 2, retryableCodes: ['TOOL_NOT_FOUND'] } })).toBe(false)
    expect(validates.tool({ ...readTool, resourceScope: { from: 'input.id' } })).toBe(false)
    expect(validates.tool({ ...readTool, kind: 'ui.location', executionPlane: 'backend' })).toBe(false)
    expect(validates.tool({ ...readTool, kind: 'ui.location', executionPlane: 'frontend' })).toBe(true)
    expect(validates.tool({ ...writeTool, confirmation: { required: true, card: 'delete' }, reversibility: 'reversible' })).toBe(false)
  })

  it('validates binding paths and business-failure declarations without treating forbidden statuses as declared', () => {
    const binding = (businessFailure?: unknown): Record<string, unknown> => ({
      tool: 'alarm.query',
      request: {
        type: 'http',
        method: 'POST',
        path: '/api/alert/close',
        ...(businessFailure === undefined ? {} : { businessFailure }),
      },
    })
    expect(validates.binding({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/list' } })).toBe(true)
    expect(validates.binding({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: 'api/list' } })).toBe(false)
    expect(validates.binding(binding({ httpStatuses: [409, 422], when: { path: '$.ok', equals: false } }))).toBe(true)
    expect(validates.binding(binding({ httpStatuses: [401] }))).toBe(false)
    expect(validates.binding(binding({ httpStatuses: [] }))).toBe(false)
    expect(validates.binding(binding({}))).toBe(false)
    expect(validates.binding(binding({ httpStatuses: [409, 409] }))).toBe(false)
    expect(validates.binding(binding({ when: { path: '$.ok', in: 'bad' } }))).toBe(false)
  })

  it('validates asset and index manifests and keeps source dataScope constrained to actor or global', () => {
    const asset = (patch: Record<string, unknown> = {}) => ({
      name: 'water-alarm',
      version: '1.0.0',
      requiresKernel: '>=0.0.0',
      capabilities: { supported: ['alarm.query'] },
      ...patch,
    })
    const index = (patch: Record<string, unknown> = {}) => ({
      name: 'water',
      version: '1.0.0',
      requiresKernel: '>=0.0.0',
      members: [{ dir: 'alarm' }],
      ...patch,
    })
    expect(schemas.capset.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    expect(validates.capset(asset())).toBe(true)
    expect(validates.capset(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'actor' } } }))).toBe(true)
    expect(validates.capset(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'tenant' } } }))).toBe(false)
    expect(validates.capset({ name: 'water-alarm', version: '1.0.0', requiresKernel: '>=0.0.0' })).toBe(false)
    expect(validates.capset(asset({ members: [{ dir: 'alarm' }] }))).toBe(false)
    expect(validates.capset(index())).toBe(true)
    expect(validates.capset(index({ capabilities: { supported: [] } }))).toBe(false)
    expect(validates.capset(index({ members: [] }))).toBe(false)
    expect(validates.capset(index({ members: [{ dir: '../alarm' }] }))).toBe(false)
    expect(validates.capset(index({ tools: [] }))).toBe(false)
  })
})
