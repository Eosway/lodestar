import { describe, expect, it, vi } from 'vitest'
import { ToolRegistry, type CompiledCapset } from '@eosway/lodestar-runtime'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { parseWriteTools, writeToolsMode } from '../src/env.js'
import { createHttpServer } from '../src/http.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run-hub.js'
import { MemoryRunStore } from '../src/store/index.js'
import { applyWriteToolSwitch, wireWriteTools } from '../src/write-tools.js'

function tool(name: string, kind: 'business.query' | 'device.command'): { manifest: ToolManifest; binding: Binding } {
  return {
    manifest: {
      name,
      kind,
      title: name,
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

describe('LODESTAR_WRITE_TOOLS 解析', () => {
  it('未设置或空串按 off：写侧默认关闭是 decision 18 的基线', () => {
    expect(parseWriteTools(undefined)).toBe('off')
    expect(parseWriteTools('')).toBe('off')
    expect(parseWriteTools('   ')).toBe('off')
  })

  it('取值大小写与空白不敏感，其余一律非法', () => {
    expect(parseWriteTools('on')).toBe('on')
    expect(parseWriteTools(' ON ')).toBe('on')
    expect(parseWriteTools('off')).toBe('off')
    expect(parseWriteTools('yes')).toBeUndefined()
    expect(parseWriteTools('true')).toBeUndefined()
  })

  it('非法值启动即失败，且报错里带允许值', () => {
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

  it('合法值原样通过，不退出', () => {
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

describe('写类工具的装载期扣下', () => {
  it('off：写类不在交给模型的注册表里，读类仍在，且记进 withheld 并指明是环境开关', () => {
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

  it('on：原样返回同一个注册表，写类在场，没有 withheld', () => {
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

describe('wireWriteTools：注册表、写类清单、能力面同源', () => {
  it('off：交给模型的不是装载结果本身，能力面也只列过滤后的工具', () => {
    const capset = compiled(registryWithBoth())
    const wired = wireWriteTools(capset, 'off')

    // 这一条钉住「off 的保证挂在交给模型的那个注册表上」：拿回装载结果就等于没扣。
    expect(wired.registry).not.toBe(capset.registry)
    expect(wired.registry.names()).toEqual(['alarm.query'])
    expect(wired.writeTools).toEqual([])
    expect(wired.capabilities.tools).toEqual(['alarm.query'])
    expect(wired.capabilities.withheld.map((entry) => entry.tool)).toEqual(['device.add', 'device.remove'])
    expect(wired.capabilities.writeTools).toBe('off')
  })

  it('off：能力面的 diagnostics 同时带 missing 与 degraded，不把降级滤掉', () => {
    const wired = wireWriteTools(compiled(registryWithBoth()), 'off')

    expect(wired.capabilities.diagnostics).toEqual([
      { kind: 'missing', tool: 'alarm.export', reason: 'backend-not-deployed', source: 'alarm' },
      { kind: 'degraded', tool: 'alarm.query', reason: 'timeout-ms 调低到 800', source: 'alarm' },
    ])
  })

  it('on：原样交回同一个注册表，写类在场且能力面照实列出', () => {
    const capset = compiled(registryWithBoth())
    const wired = wireWriteTools(capset, 'on')

    expect(wired.registry).toBe(capset.registry)
    expect(wired.writeTools.map((tool) => tool.manifest.name)).toEqual(['device.add', 'device.remove'])
    expect(wired.capabilities.tools).toEqual(['alarm.query', 'device.add', 'device.remove'])
    expect(wired.capabilities.withheld).toEqual([])
    expect(wired.capabilities.writeTools).toBe('on')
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

describe('GET /capabilities：把「被开关扣下」与「资产诊断」分开', () => {
  it('off 时写类只出现在 withheld，可用集里没有它；诊断里 missing 与 degraded 都在', async () => {
    const app = capabilitiesApp({ withCapabilities: true })
    try {
      const response = await app.inject({ method: 'GET', url: '/capabilities', headers: alice })

      expect(response.statusCode).toBe(200)
      const body = response.json() as {
        writeTools: string
        tools: string[]
        withheld: Array<{ tool: string; kind: string; reason: string }>
        diagnostics: Array<Record<string, unknown>>
      }
      expect(body.writeTools).toBe('off')
      expect(body.tools).toEqual(['alarm.query'])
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

  it('没有装配能力面时回 404，不拿空清单冒充「没有工具」', async () => {
    const app = capabilitiesApp({ withCapabilities: false })
    try {
      const response = await app.inject({ method: 'GET', url: '/capabilities', headers: alice })
      expect(response.statusCode).toBe(404)
      expect(response.json()).toEqual({ error: 'capabilities_unavailable' })
    } finally {
      await app.close()
    }
  })

  it('未认证时 401：能力面不是公开端点', async () => {
    const app = capabilitiesApp({ withCapabilities: true })
    try {
      const response = await app.inject({ method: 'GET', url: '/capabilities' })
      expect(response.statusCode).toBe(401)
    } finally {
      await app.close()
    }
  })
})
