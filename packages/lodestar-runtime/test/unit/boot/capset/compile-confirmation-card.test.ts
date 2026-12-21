import { describe, expect, it } from 'vitest'

import { compileCapset } from '../../../../src/index.js'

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

const manifest = {
  name: 'water-alarm',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
}

describe('confirmation card diagnostics', () => {
  const purgeTool = {
    ...closeTool,
    name: 'alarm.purge',
    reversibility: 'irreversible',
    confirmation: { required: true, card: 'create' },
  }
  // 写类工具必须声明后置核验（`verify` 指一个真实存在的读工具），与 capset-water 的现场形状一致。
  const purgeBinding = {
    tool: 'alarm.purge',
    request: { type: 'http', method: 'POST', path: '/api/alert/purge' },
    verify: { tool: 'alarm.query', args: {}, expect: { path: '$.list', empty: true } },
  }
  const purgeFiles = (tool: Record<string, unknown>) => ({
    manifest: { ...manifest, capabilities: { supported: ['alarm.query', String(tool.name)] } },
    tools: { 'alarm.query.json': queryTool, 'alarm.purge.json': tool },
    bindings: { 'alarm.query.json': queryBinding, 'alarm.purge.json': purgeBinding },
  })

  it('degrades a tool that calls itself create while claiming to be irreversible, and still assembles it', () => {
    // 卡类别与可逆性互相矛盾：不装载失败（卡照样能渲染），而是降级并说清为什么分级不可信。
    const capset = compileCapset(purgeFiles(purgeTool), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query', 'alarm.purge'])
    expect(capset.diagnostics).toHaveLength(1)
    expect(capset.diagnostics[0]).toMatchObject({ kind: 'degraded', tool: 'alarm.purge' })
    expect(capset.diagnostics[0]?.reason.trim().length).toBeGreaterThan(0)
  })

  it('says nothing about a plain irreversible command that declares no card', () => {
    // device.command 就是「不可逆但不是删除」：schema 强制它 irreversible，它自己没写 card。
    // 反向蕴含（irreversible ⇒ delete/transition）会把它误杀，所以这里必须干净。
    const commandTool = {
      ...closeTool,
      name: 'device.command',
      kind: 'device.command',
      granularity: 'C3',
      domain: 'device',
      riskLevel: 'R3',
      executionPlane: 'device_gateway',
      reversibility: 'irreversible',
      permissions: ['device:write'],
      confirmation: { required: true },
    }
    const capset = compileCapset(
      {
        manifest: { ...manifest, capabilities: { supported: ['alarm.query', 'device.command'] } },
        tools: { 'alarm.query.json': queryTool, 'device.command.json': commandTool },
        bindings: {
          'alarm.query.json': queryBinding,
          'device.command.json': {
            tool: 'device.command',
            request: { type: 'http', method: 'POST', path: '/api/device/command' },
            verify: { tool: 'alarm.query', args: {}, expect: { path: '$.list', empty: true } },
          },
        },
      },
      schemas
    )

    expect(capset.registry.names()).toEqual(['alarm.query', 'device.command'])
    expect(capset.diagnostics).toEqual([])
  })

  it('is silent for a delete card that is honestly irreversible, and for a transition card', () => {
    const deleted = compileCapset(purgeFiles({ ...purgeTool, confirmation: { required: true, card: 'delete' } }), schemas)
    expect(deleted.diagnostics).toEqual([])

    const moved = compileCapset(purgeFiles({ ...purgeTool, reversibility: 'compensatable', confirmation: { required: true, card: 'transition' } }), schemas)
    expect(moved.diagnostics).toEqual([])
  })
})
