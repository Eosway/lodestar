import type { RegisteredTool } from '@eosway/lodestar-runtime'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import { describe, expect, it, vi } from 'vitest'

import { applyWriteToolSwitch, wireWriteTools } from '../../../src/write-tools.js'

type InputSchema = Record<string, unknown>

function tool(name: string, kind: string, inputSchema: InputSchema = { type: 'object', properties: {} }): RegisteredTool {
  return {
    manifest: {
      name,
      title: `Title ${name}`,
      kind,
      inputSchema,
    },
  } as unknown as RegisteredTool
}

const KINDS: ReadonlyArray<readonly [string, string]> = [
  ['query', 'business.query'],
  ['retrieve', 'knowledge.retrieve'],
  ['location', 'ui.location'],
  ['target', 'ui.target'],
  ['notice', 'ui.notice'],
  ['bizcmd', 'business.command'],
  ['devicecmd', 'device.command'],
  ['notify', 'external.notify'],
]

function registryOf(kinds: ReadonlyArray<readonly [string, string]> = KINDS): ToolRegistry {
  const registry = new ToolRegistry()
  for (const [name, kind] of kinds) registry.register(tool(name, kind))
  return registry
}

function capsetOf(registry: ToolRegistry, diagnostics: readonly { readonly kind: 'degraded'; readonly tool: string; readonly reason: string }[] = []) {
  return {
    manifest: { name: 'demo-capset', version: '1.2.3' },
    registry,
    diagnostics,
  } as unknown as Parameters<typeof wireWriteTools>[0]
}

describe('applyWriteToolSwitch: default off filters write tools before the model sees them', () => {
  it('off returns a filtered registry, keeps read tools, withholds every write kind with the switch reason, and leaves the input registry untouched', () => {
    const registry = registryOf()
    const result = applyWriteToolSwitch(registry, 'off')

    expect(result.registry).not.toBe(registry)
    expect(result.registry.names()).toEqual(['query', 'retrieve', 'location', 'target', 'notice'])
    expect(result.withheld).toEqual([
      { tool: 'bizcmd', kind: 'business.command', reason: 'WRITE_TOOLS_DISABLED' },
      { tool: 'devicecmd', kind: 'device.command', reason: 'WRITE_TOOLS_DISABLED' },
      { tool: 'notify', kind: 'external.notify', reason: 'WRITE_TOOLS_DISABLED' },
    ])
    for (const name of ['bizcmd', 'devicecmd', 'notify']) expect(result.registry.has(name)).toBe(false)
    for (const name of ['query', 'retrieve', 'location', 'target', 'notice']) {
      expect(result.registry.get(name)).toBe(registry.get(name))
    }
    expect(registry.names()).toEqual(KINDS.map(([name]) => name))
  })

  it('on returns the exact same registry instance and withholds nothing', () => {
    const registry = registryOf()
    const result = applyWriteToolSwitch(registry, 'on')
    expect(result.registry).toBe(registry)
    expect(result.withheld).toEqual([])
    expect(result.registry.names()).toEqual(KINDS.map(([name]) => name))
  })

  it('off on an empty registry returns an empty filtered registry without inventing withheld entries', () => {
    const registry = new ToolRegistry()
    const result = applyWriteToolSwitch(registry, 'off')
    expect(result.registry).not.toBe(registry)
    expect(result.registry.names()).toEqual([])
    expect(result.withheld).toEqual([])
  })
})

describe('wireWriteTools: registry, writeTools and capabilities stay from one switched source', () => {
  it('off exposes no write tool or writeTools entry, and capabilities mirrors the filtered registry and withheld list', () => {
    const registry = registryOf()
    const diagnostics = [{ kind: 'degraded' as const, tool: 'query', reason: 'timeout capped' }]
    const wired = wireWriteTools(capsetOf(registry, diagnostics), 'off')

    expect(wired.registry).not.toBe(registry)
    expect(wired.registry.names()).toEqual(['query', 'retrieve', 'location', 'target', 'notice'])
    expect(wired.writeTools).toEqual([])
    expect(wired.withheld).toEqual([
      { tool: 'bizcmd', kind: 'business.command', reason: 'WRITE_TOOLS_DISABLED' },
      { tool: 'devicecmd', kind: 'device.command', reason: 'WRITE_TOOLS_DISABLED' },
      { tool: 'notify', kind: 'external.notify', reason: 'WRITE_TOOLS_DISABLED' },
    ])
    expect(wired.capabilities.capset).toBe('demo-capset@1.2.3')
    expect(wired.capabilities.writeTools).toBe('off')
    expect(wired.capabilities.tools.map((item) => item.name)).toEqual(wired.registry.names())
    expect(wired.capabilities.tools.map((item) => item.kind)).toEqual(['business.query', 'knowledge.retrieve', 'ui.location', 'ui.target', 'ui.notice'])
    expect(wired.capabilities.withheld).toEqual(wired.withheld)
    expect(wired.capabilities.withheld.map((item) => item.tool)).toEqual(['bizcmd', 'devicecmd', 'notify'])
    expect(wired.capabilities.diagnostics).toEqual(diagnostics)
  })

  it('on keeps the same registry, lists all write tools in writeTools and exposes them in capabilities', () => {
    const registry = registryOf()
    const wired = wireWriteTools(capsetOf(registry), 'on')

    expect(wired.registry).toBe(registry)
    expect(wired.withheld).toEqual([])
    expect(wired.writeTools.map((item) => item.manifest.name)).toEqual(['bizcmd', 'devicecmd', 'notify'])
    expect(wired.capabilities.writeTools).toBe('on')
    expect(wired.capabilities.tools.map((item) => item.name)).toEqual(KINDS.map(([name]) => name))
    expect(wired.capabilities.withheld).toEqual([])
    for (const item of wired.writeTools) expect(wired.registry.has(item.manifest.name)).toBe(true)
  })

  it('warns once with tool name and byte count when the capability projection truncates an input schema, and stays silent without a logger', () => {
    const longDescription = 'x'.repeat(8000)
    const registry = new ToolRegistry().register(
      tool('truncated.read', 'business.query', {
        type: 'object',
        properties: { q: { type: 'string', description: longDescription } },
      })
    )
    const capset = capsetOf(registry)
    const logger = { warn: vi.fn(), error: vi.fn() }
    const wired = wireWriteTools(capset, 'off', { logger })

    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith({ tool: 'truncated.read', bytes: expect.any(Number) }, expect.any(String))
    const capability = wired.capabilities.tools.find((item) => item.name === 'truncated.read')
    expect(capability?.inputSchema).toBeDefined()
    const projected = JSON.stringify(capability?.inputSchema ?? {})
    expect(projected.length).toBeLessThan(longDescription.length)
    expect(projected).not.toContain(longDescription)

    const withoutLogger = wireWriteTools(capsetOf(registry), 'off')
    expect(withoutLogger.capabilities.tools[0]?.inputSchema).toEqual(wired.capabilities.tools[0]?.inputSchema)
  })
})
