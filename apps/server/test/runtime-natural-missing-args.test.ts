import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import {
  ToolRegistry,
  createUserInputEntry,
  projectSessionEntries,
  type InputValidator,
  type ProjectionConfig,
  type RegisteredTool,
} from '@eosway/lodestar-runtime'
import { describe, expect, it } from 'vitest'

const AT = '2026-12-19T00:00:00.000Z'
const CONVERSATION = 'conv_natural_missing_args'

const inputSchema = {
  type: 'object',
  properties: {
    deviceId: { type: 'string', title: '设备编号' },
    note: { type: 'string' },
    target: {
      type: 'object',
      properties: { code: { type: 'string' } },
      required: ['code'],
    },
  },
  required: ['deviceId'],
  additionalProperties: false,
}

const manifest = {
  name: 'device.register',
  kind: 'device.command',
  title: '登记设备',
  description: '登记一台设备。',
  permissions: ['alarm:write'],
  riskLevel: 'R2',
  inputSchema,
  executionPlane: 'backend',
  granularity: 'C2',
  timeoutMs: 1000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const validateInput: InputValidator = (value) => {
  const args = (value ?? {}) as Record<string, unknown>
  if (typeof args.deviceId !== 'string' || args.deviceId.length === 0) return { ok: false, errors: [], missing: ['deviceId'] }
  return { ok: true }
}

const hostTool: RegisteredTool = {
  manifest,
  binding: {
    tool: 'device.register',
    request: { type: 'http', method: 'POST', path: '/api/device/register' },
  } as unknown as Binding,
  validateInput,
}

function projectionConfig(registry: ToolRegistry): ProjectionConfig {
  return {
    systemSections: [{ id: 'base', order: 1, content: 'You are the W41 natural-missing-args test assistant.' }],
    toolLoadout: registry.values().map((tool) => ({
      name: tool.manifest.name,
      kind: tool.manifest.kind,
      description: tool.manifest.description,
      parameters: tool.manifest.inputSchema,
    })),
    budget: { maxContextBytes: 128_000 },
    model: { model: 'natural-test-model', provider: 'natural-test-provider', api: 'natural-test-api' },
  }
}

describe('natural missing arguments: model-visible schema vs host validation', () => {
  it('removes only the top-level required from the model-visible schema and leaves nested required rules intact', () => {
    const registry = new ToolRegistry().register(hostTool)
    const projection = projectSessionEntries(
      [
        createUserInputEntry({
          id: 'entry_natural_user',
          conversationId: CONVERSATION,
          seq: 1,
          createdAt: AT,
          text: '把编号 D-1 的设备登记到台账。',
        }),
      ],
      projectionConfig(registry)
    )
    expect(projection.kind).toBe('complete')
    if (projection.kind !== 'complete') throw new Error('projection failed')
    const projectedTool = projection.snapshot.tools.find((tool) => tool.name === 'device.register')
    expect(projectedTool).toBeDefined()
    const parameters = projectedTool?.parameters as Record<string, unknown>
    expect(Object.hasOwn(parameters, 'required')).toBe(false)
    expect((parameters.properties as { target: { required?: unknown } }).target.required).toEqual(['code'])
  })

  it('keeps the host manifest required and validateInput checking after the model projection strips top-level required', () => {
    const registry = new ToolRegistry().register(hostTool)
    const projection = projectSessionEntries(
      [
        createUserInputEntry({
          id: 'entry_natural_user_host',
          conversationId: CONVERSATION,
          seq: 1,
          createdAt: AT,
          text: '把编号 D-1 的设备登记到台账。',
        }),
      ],
      projectionConfig(registry)
    )
    expect(projection.kind).toBe('complete')
    const registered = registry.get('device.register')
    expect(registered?.manifest.inputSchema).toBe(inputSchema)
    expect((registered?.manifest.inputSchema as { required?: readonly string[] }).required).toEqual(['deviceId'])
    expect(registered?.validateInput).toBe(validateInput)
    expect(registered?.validateInput?.({})).toEqual({ ok: false, errors: [], missing: ['deviceId'] })
    expect(registered?.validateInput?.({ deviceId: 'D-1' })).toEqual({ ok: true })
  })
})
