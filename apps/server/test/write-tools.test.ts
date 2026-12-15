import { describe, expect, it, vi } from 'vitest'
import { ToolRegistry, type CompiledCapset } from '@eosway/lodestar-runtime'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { readEnum, WRITE_TOOLS, writeToolsMode } from '../src/env/index.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore } from '../src/store/index.js'
import { applyWriteToolSwitch, wireWriteTools } from '../src/write-tools.js'

function tool(name: string, kind: 'business.query' | 'device.command'): { manifest: ToolManifest; binding: Binding } {
  return {
    manifest: {
      name,
      kind,
      title: `标题:${name}`,
      description: `${name} 的描述`,
      inputSchema: { type: 'object' },
      permissions: [`${name}:run`],
      timeoutMs: 1000,
      retry: { maxAttempts: 0 },
      audit: kind === 'device.command' ? { logInput: true, logOutput: true } : { logInput: false },
    } as unknown as ToolManifest,
    binding: { tool: name, request: { type: 'http', method: 'GET', path: '/api/x' } } as unknown as Binding,
  }
}

function registryWithBoth(): ToolRegistry {
  return new ToolRegistry()
    .register(tool('alarm.query', 'business.query'))
    .register(tool('device.add', 'device.command'))
    .register(tool('device.remove', 'device.command'))
}

describe('reading LODESTAR_WRITE_TOOLS', () => {
  const read = (raw: string | undefined) => readEnum({ LODESTAR_WRITE_TOOLS: raw }, WRITE_TOOLS)

  it('unset or empty means off, since decision 18 makes write tools off by default', () => {
    expect(read(undefined)).toBe('off')
    expect(read('')).toBe('off')
    expect(read('   ')).toBe('off')
  })

  it('values are case- and whitespace-insensitive and anything else is illegal', () => {
    expect(read('on')).toBe('on')
    expect(read(' ON ')).toBe('on')
    expect(read('off')).toBe('off')
    expect(read('yes')).toBeUndefined()
    expect(read('true')).toBeUndefined()
  })

  it('an illegal value fails at startup and the error names the allowed values', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${String(code)}`)
    }) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const previous = process.env.LODESTAR_WRITE_TOOLS
    process.env.LODESTAR_WRITE_TOOLS = 'yes'

    try {
      expect(() => writeToolsMode()).toThrow('exit:1')
      const printed = error.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(printed).toContain('LODESTAR_WRITE_TOOLS')
      expect(printed).toContain('off')
      expect(printed).toContain('on')
      expect(printed).toContain('yes')
    } finally {
      process.env.LODESTAR_WRITE_TOOLS = previous
      exit.mockRestore()
      error.mockRestore()
    }
  })

  it('a legal value passes through without exiting', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const previous = process.env.LODESTAR_WRITE_TOOLS
    try {
      process.env.LODESTAR_WRITE_TOOLS = 'on'
      expect(writeToolsMode()).toBe('on')
      delete process.env.LODESTAR_WRITE_TOOLS
      expect(writeToolsMode()).toBe('off')
      expect(exit).not.toHaveBeenCalled()
    } finally {
      process.env.LODESTAR_WRITE_TOOLS = previous
      exit.mockRestore()
    }
  })
})

describe('write tools withheld at load time', () => {
  it('with off, write kinds are absent from the registry the model sees, read kinds remain, and each is recorded in withheld with the environment switch as the reason', () => {
    const loaded = registryWithBoth()
    const { registry, withheld } = applyWriteToolSwitch(loaded, 'off')

    expect(registry.names()).toEqual(['alarm.query'])
    expect(registry.get('device.add')).toBeUndefined()
    // 描述也不该拿得到：模型不该在 system prompt 里看到它。
    expect(registry.values().map((item) => item.manifest.description)).toEqual(['alarm.query 的描述'])
    expect(withheld).toEqual([
      { tool: 'device.add', kind: 'device.command', reason: 'WRITE_TOOLS_DISABLED' },
      { tool: 'device.remove', kind: 'device.command', reason: 'WRITE_TOOLS_DISABLED' },
    ])
    // 装载结果本身不被改写：同一个 capset 换模式重新装配时不该少东西。
    expect(loaded.names()).toEqual(['alarm.query', 'device.add', 'device.remove'])
  })

  it('with on, the same registry is returned with write kinds present and nothing withheld', () => {
    const loaded = registryWithBoth()
    const { registry, withheld } = applyWriteToolSwitch(loaded, 'on')

    expect(registry).toBe(loaded)
    expect(registry.names()).toEqual(['alarm.query', 'device.add', 'device.remove'])
    expect(withheld).toEqual([])
  })
})

const alice = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'alarm:read',
}

const DIAGNOSTICS = [
  { kind: 'missing', tool: 'alarm.export', reason: 'backend-not-deployed', source: 'alarm' },
  { kind: 'degraded', tool: 'alarm.query', reason: 'timeout-ms 调低到 800', source: 'alarm' },
] as const

function compiled(registry: ToolRegistry, diagnostics = DIAGNOSTICS): CompiledCapset {
  return {
    kind: 'leaf',
    manifest: { name: 'water', version: '1.0.0' },
    registry,
    diagnostics,
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
    pendingVerifies: [],
  } as unknown as CompiledCapset
}

describe('wireWriteTools: registry, write-tool list, and capability view share one source', () => {
  it('with off the model does not receive the loaded registry itself and the capability view lists only the filtered tools', () => {
    const capset = compiled(registryWithBoth())
    const wired = wireWriteTools(capset, 'off')

    // 这一条钉住「off 的保证挂在交给模型的那个注册表上」：拿回装载结果就等于没扣。
    expect(wired.registry).not.toBe(capset.registry)
    expect(wired.registry.names()).toEqual(['alarm.query'])
    expect(wired.writeTools).toEqual([])
    // `inputSchema` 由 s3b 起恒在：`manifest.inputSchema` 是必填字段，所以能力面上没有「没声明」的形态。
    expect(wired.capabilities.tools).toEqual([{ name: 'alarm.query', title: '标题:alarm.query', kind: 'business.query', inputSchema: { type: 'object' } }])
    // 没有声明 ui 时这个键**不存在**，而不是 `ui: undefined`：JSON 会把后者抹掉，
    // 于是只有对象层的键集合才能钉住「不声明就不出现」。
    expect(Object.keys(wired.capabilities.tools[0]!)).toEqual(['name', 'title', 'kind', 'inputSchema'])
    expect(wired.capabilities.withheld.map((entry) => entry.tool)).toEqual(['device.add', 'device.remove'])
    expect(wired.capabilities.writeTools).toBe('off')
  })

  it('with off the capability diagnostics carry both missing and degraded without filtering the degradation out', () => {
    const wired = wireWriteTools(compiled(registryWithBoth()), 'off')

    expect(wired.capabilities.diagnostics).toEqual([
      { kind: 'missing', tool: 'alarm.export', reason: 'backend-not-deployed', source: 'alarm' },
      { kind: 'degraded', tool: 'alarm.query', reason: 'timeout-ms 调低到 800', source: 'alarm' },
    ])
  })

  it('with on the same registry comes back with write kinds present and the capability view reports them', () => {
    const capset = compiled(registryWithBoth())
    const wired = wireWriteTools(capset, 'on')

    expect(wired.registry).toBe(capset.registry)
    expect(wired.writeTools.map((tool) => tool.manifest.name)).toEqual(['device.add', 'device.remove'])
    expect(wired.capabilities.tools.map((tool) => [tool.name, tool.title, tool.kind])).toEqual([
      ['alarm.query', '标题:alarm.query', 'business.query'],
      ['device.add', '标题:device.add', 'device.command'],
      ['device.remove', '标题:device.remove', 'device.command'],
    ])
    expect(wired.capabilities.withheld).toEqual([])
    expect(wired.capabilities.writeTools).toBe('on')
  })

  it('carries a declared ui hint through, and only then: the rendering hint never becomes an execution requirement', () => {
    const declared = { kind: 'line', x: '$.at', series: [{ name: '压力', y: '$.value' }] } as const
    const hinted = new ToolRegistry().register({
      manifest: { ...tool('alarm.trend', 'business.query').manifest, ui: { chart: declared } } as unknown as ToolManifest,
      binding: tool('alarm.trend', 'business.query').binding,
    })

    const [entry] = wireWriteTools(compiled(hinted), 'on').capabilities.tools

    expect(entry).toEqual({
      name: 'alarm.trend',
      title: '标题:alarm.trend',
      kind: 'business.query',
      ui: { chart: declared },
      inputSchema: { type: 'object' },
    })
  })
})

function capabilitiesApp(options: { readonly withCapabilities: boolean }) {
  const wired = wireWriteTools(compiled(registryWithBoth()), 'off')
  return createHttpServer({
    hub: new RunHub({ store: new MemoryRunStore() }),
    identity: createHeaderIdentityResolver(),
    createTask: () => async () => {},
    logger: false,
    capabilities: options.withCapabilities ? wired.capabilities : undefined,
  })
}

describe('GET /capabilities separates withheld-by-switch from asset diagnostics', () => {
  it('with off a write kind appears only in withheld and never in the available set, while diagnostics keep both missing and degraded', async () => {
    const app = capabilitiesApp({ withCapabilities: true })
    try {
      const response = await app.inject({ method: 'GET', url: '/capabilities', headers: alice })

      expect(response.statusCode).toBe(200)
      const body = response.json() as {
        writeTools: string
        tools: Array<{ name: string; title: string; kind: string; ui?: unknown; inputSchema?: unknown }>
        withheld: Array<{ tool: string; kind: string; reason: string }>
        diagnostics: Array<Record<string, unknown>>
      }
      expect(body.writeTools).toBe('off')
      expect(body.tools).toEqual([{ name: 'alarm.query', title: '标题:alarm.query', kind: 'business.query', inputSchema: { type: 'object' } }])
      // 没声明 ui 就不出现这个键：{} 与「没有」对面板是两件事。
      expect('ui' in body.tools[0]!).toBe(false)
      expect(body.withheld.map((entry) => [entry.tool, entry.reason])).toEqual([
        ['device.add', 'WRITE_TOOLS_DISABLED'],
        ['device.remove', 'WRITE_TOOLS_DISABLED'],
      ])
      // 两类原因不混，也不许把 degraded 滤掉：运维要能回答「为什么只回 50 条」。
      expect(body.diagnostics).toEqual([
        { kind: 'missing', tool: 'alarm.export', reason: 'backend-not-deployed', source: 'alarm' },
        { kind: 'degraded', tool: 'alarm.query', reason: 'timeout-ms 调低到 800', source: 'alarm' },
      ])
    } finally {
      await app.close()
    }
  })

  it('without a capability view wired it returns 404 instead of passing an empty list off as no tools', async () => {
    const app = capabilitiesApp({ withCapabilities: false })
    try {
      const response = await app.inject({ method: 'GET', url: '/capabilities', headers: alice })
      expect(response.statusCode).toBe(404)
      expect(response.json()).toEqual({ error: 'capabilities_unavailable' })
    } finally {
      await app.close()
    }
  })

  it('an unauthenticated call gets 401: the capability view is not a public endpoint', async () => {
    const app = capabilitiesApp({ withCapabilities: true })
    try {
      const response = await app.inject({ method: 'GET', url: '/capabilities' })
      expect(response.statusCode).toBe(401)
    } finally {
      await app.close()
    }
  })
})
