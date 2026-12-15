import { existsSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type CompiledCapset } from '@eosway/lodestar-runtime'
import { loadCapset } from '@eosway/lodestar-runtime/node'
import { afterEach, describe, expect, it } from 'vitest'

import { compose, readSettings, type LoadedCapset } from '../src/assembly/index.js'
import type { EnvSource } from '../src/env/index.js'
import { loadSchemas } from '../src/schemas.js'
import { MemoryRunStore } from '../src/store/index.js'
import { wireWriteTools } from '../src/write-tools.js'

/**
 * 能力面接线 `inputSchema`（s3b）。
 *
 * 投影函数住在 spec（`projectInputSchema`），这里只负责「每个工具都带上、只多不改旧键」。
 * T1–T4 用**真实资产**（`D:/Code/hrkj/capset-water`）量，T5 走真实 `compose()` 防「测试手接线、
 * 生产丢参数」，T6 钉住被扣下的写工具不会从 `withheld` 里漏出字段定义。
 */

/** 真实资产目录：不在就不跑那几条（CI 上不会伪装成通过，只会被跳过并说明原因）。 */
const REAL_CAPSET = 'D:/Code/hrkj/capset-water'
const hasRealCapset = existsSync(join(REAL_CAPSET, 'capset.json'))

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function loadRealCapset(): Promise<CompiledCapset> {
  return loadCapset({ dir: REAL_CAPSET, schemas: loadSchemas(), dataScopePolicy: 'off' })
}

const actor = { id: 'u1', name: 'alice' }

function fakeCapset(): LoadedCapset {
  const read = {
    manifest: {
      name: 'alarm.query',
      kind: 'business.query',
      title: '查询报警',
      description: '按站点查报警。',
      permissions: ['alarm:read'],
      inputSchema: {
        type: 'object',
        properties: { siteId: { type: 'number', title: '站点', description: '站点编号' } },
        required: ['siteId'],
      },
      timeoutMs: 1000,
      retry: { maxAttempts: 0 },
      audit: { logInput: true },
    } as unknown as ToolManifest,
    binding: { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } } as unknown as Binding,
  }
  const write = {
    manifest: {
      name: 'device.add',
      kind: 'device.command',
      title: '新增设备',
      description: '登记一台设备。',
      permissions: ['device:write'],
      inputSchema: { type: 'object', properties: { sn: { type: 'string', title: '序列号' } }, required: ['sn'] },
      timeoutMs: 1000,
      retry: { maxAttempts: 0 },
      executionPlane: 'backend',
      granularity: 'C2',
      audit: { logInput: true, logOutput: true },
      riskLevel: 'R2',
    } as unknown as ToolManifest,
    binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
  }
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry: new ToolRegistry().register(read).register(write),
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 2 }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://backend.test',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://model.test',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: 'demo-model',
  LODESTAR_SCOPE_POLICY: 'off',
  LODESTAR_RECONCILE_INTERVAL_MS: '0',
}

describe.skipIf(!hasRealCapset)('T1–T4: every real tool ships a bounded field definition', () => {
  it('T1/T2/T3/T4: schemas exist, sum stays under 24 KiB, keys match the asset, and nothing leaks $schema/examples', async () => {
    const capset = await loadRealCapset()
    const wired = wireWriteTools(capset, 'on')
    const tools = wired.capabilities.tools
    expect(tools.length).toBe(38)

    // T1：每个工具都带字段定义。**不要求 properties 非空**：资产里确有零参工具
    // （`pipe.searchDevices` 的 `inputSchema` 是 `{type:'object', properties:{}}`），
    // 要求非空会把一件正确的事判成错。真正该钉的是「投影没有丢字段」——所以逐工具比键集合。
    for (const tool of tools) {
      expect(tool.inputSchema, `${tool.name} 缺 inputSchema`).toBeDefined()
      const original = capset.registry.get(tool.name)?.manifest.inputSchema as { properties?: Record<string, unknown> } | undefined
      expect(Object.keys(tool.inputSchema?.properties ?? {}).sort(), `${tool.name} 的字段集合与资产不一致`).toEqual(
        Object.keys(original?.properties ?? {}).sort()
      )
    }
    // 零参工具（资产里就是 `properties: {}`）不该被投影「造出」字段，非零参也不该被抹平：
    // 两边的计数必须相等——只比键集合的话，「一律给空对象」这类错会被掩盖。
    const assetWithFields = capset.registry
      .values()
      .filter((tool) => Object.keys((tool.manifest.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).length > 0)
      .map((tool) => tool.manifest.name)
    const projectedWithFields = tools.filter((tool) => Object.keys(tool.inputSchema?.properties ?? {}).length > 0).map((tool) => tool.name)
    expect(projectedWithFields.sort()).toEqual(assetWithFields.sort())

    // T2：总量受预算约束。
    const sizes = tools.map((tool) => ({ name: tool.name, bytes: Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8') }))
    const total = sizes.reduce((sum, entry) => sum + entry.bytes, 0)
    const largest = sizes.reduce((left, right) => (left.bytes >= right.bytes ? left : right))
    // 实测（写进报告）：合计 18342 B、最大 `alarm.search` 1258 B、`truncated` 0。
    expect(total, `合计 ${total} B（最大 ${largest.name} ${largest.bytes} B）`).toBeLessThanOrEqual(24576)

    // T3：`alarm.search` 单独再钉一次（它是最大的那份，裁描述的路径最可能在这里走偏）。
    const searchOriginal = capset.registry.get('alarm.search')?.manifest.inputSchema as { properties?: Record<string, unknown> } | undefined
    const projected = tools.find((tool) => tool.name === 'alarm.search')?.inputSchema
    expect(projected).toBeDefined()
    expect(Object.keys(projected?.properties ?? {}).sort()).toEqual(Object.keys(searchOriginal?.properties ?? {}).sort())

    // T4：这两个键只对模型有意义，对面板是纯噪声（`$schema` 还会把 URL 带进线上载荷）。
    const serialized = JSON.stringify(tools)
    expect(serialized).not.toContain('"$schema"')
    expect(serialized).not.toContain('"examples"')
  })
})

describe('T5: the assembled deployment carries the field definitions', () => {
  it.skipIf(!hasRealCapset)('real compose() exposes inputSchema on every capability tool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-s3b-'))
    cleanups.push(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // Windows 上偶发 EPERM：临时目录留着不影响结论。
      }
    })
    const capset = await loadRealCapset()
    const composed = await compose({
      settings: readSettings({ ...baseEnv, CAPSET_DIR: REAL_CAPSET, LODESTAR_DB_PATH: join(dir, 'runs.db'), LODESTAR_WRITE_TOOLS: 'on' }).settings,
      capset,
      store: new MemoryRunStore(),
      logger: silentLogger(),
    })
    cleanups.push(async () => {
      composed.reconcileLoop.stop()
      composed.approvalSweeper.stop()
      await composed.app.close()
    })

    expect(composed.capabilities.tools.length).toBe(38)
    for (const tool of composed.capabilities.tools) {
      // 装配层把字段抹掉时只有这一条会红：单测里手接 `wireWriteTools` 的用例仍然全绿。
      expect(tool.inputSchema, `${tool.name} 在装配产物里缺 inputSchema`).toBeDefined()
      const original = capset.registry.get(tool.name)?.manifest.inputSchema as { properties?: Record<string, unknown> } | undefined
      expect(Object.keys(tool.inputSchema?.properties ?? {}).length, `${tool.name} 的字段数在装配产物里变了`).toBe(
        Object.keys(original?.properties ?? {}).length
      )
    }
  })
})

describe('T6: a withheld write tool leaks no field definition', () => {
  it('keeps the withheld shape unchanged while the tool drops out of tools', () => {
    const wired = wireWriteTools(fakeCapset(), 'off')
    expect(wired.capabilities.tools.map((tool) => tool.name)).toEqual(['alarm.query'])
    expect(wired.capabilities.withheld).toEqual([{ tool: 'device.add', kind: 'device.command', reason: 'WRITE_TOOLS_DISABLED' }])
    // `withheld` 只有三个键：往里塞 `inputSchema` 等于把被扣下的工具又描述了一遍。
    for (const entry of wired.capabilities.withheld) expect(Object.keys(entry).sort()).toEqual(['kind', 'reason', 'tool'])
  })

  it('adds nothing to the pre-existing keys when the policy is on', () => {
    const wired = wireWriteTools(fakeCapset(), 'on')
    const alarm = wired.capabilities.tools.find((tool) => tool.name === 'alarm.query')
    // 旧键逐字节不变，新键只多不改。
    expect(Object.keys(alarm ?? {}).sort()).toEqual(['inputSchema', 'kind', 'name', 'title'])
    expect(alarm?.title).toBe('查询报警')
    expect(alarm?.kind).toBe('business.query')
  })
})

describe('a trimmed field definition is written to the log', () => {
  /** 一份刻意带噪声的 schema：`$schema` 与 `examples` 只对模型有参考价值，对面板是纯体积。 */
  function noisyCapset(): CompiledCapset {
    const base = fakeCapset()
    const registry = new ToolRegistry()
    for (const tool of base.registry.values()) registry.register(tool)
    registry.register({
      manifest: {
        ...(base.registry.get('alarm.query')!.manifest as ToolManifest),
        name: 'noisy.query',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            siteId: { type: 'number', title: '场馆站点编号', description: '站点编号，取值见 examples', examples: [1, 2, 3] },
          },
        },
      } as unknown as ToolManifest,
      binding: { tool: 'noisy.query', request: { type: 'http', method: 'GET', path: '/api/x' } } as unknown as Binding,
    })
    return { ...base, registry } as CompiledCapset
  }

  it('T4: the panel-facing schema carries neither $schema nor examples', () => {
    // 真实资产里这两个键本来就不出现，所以「透传原文」在真实资产上是**不可观测**的；
    // 这一条用带噪声的 schema 把投影真正在做的事钉住。
    const wired = wireWriteTools(noisyCapset(), 'on')
    const serialized = JSON.stringify(wired.capabilities.tools)
    // 按**键**判，不按子串：描述里出现「examples」这个词是正常的（那正是它要说明的东西）。
    expect(serialized).not.toContain('"$schema":')
    expect(serialized).not.toContain('"examples":')
    expect(serialized).toContain('"siteId"')
  })

  it('warns with the tool name and the projected size, and never with the schema body', () => {
    const warnings: Array<Record<string, unknown>> = []
    // 一个必然超预算的 schema：四十个字段、每个都带长描述。投影只削描述，所以它必然 truncated。
    const properties: Record<string, unknown> = {}
    for (let index = 0; index < 40; index += 1) {
      properties[`field${index}`] = { type: 'string', title: `字段${index}`, description: '这是一段很长的说明。'.repeat(12) }
    }
    const capset = fakeCapset()
    const registry = new ToolRegistry()
    for (const tool of capset.registry.values()) registry.register(tool)
    registry.register({
      manifest: {
        ...(capset.registry.get('alarm.query')!.manifest as ToolManifest),
        name: 'huge.query',
        inputSchema: { type: 'object', properties },
      } as ToolManifest,
      binding: { tool: 'huge.query', request: { type: 'http', method: 'GET', path: '/api/x' } } as unknown as Binding,
    })
    const wired = wireWriteTools({ ...capset, registry } as CompiledCapset, 'on', {
      logger: { error: () => {}, warn: (context: Record<string, unknown>) => warnings.push(context) },
    })

    const huge = wired.capabilities.tools.find((tool) => tool.name === 'huge.query')
    expect(huge?.inputSchema).toBeDefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ tool: 'huge.query' })
    expect(typeof warnings[0]?.bytes).toBe('number')
    // 日志里只报「谁、多大」：把整份 schema 打进去等于把资产内容抄进日志。
    expect(JSON.stringify(warnings[0])).not.toContain('这是一段很长的说明')
  })
})

/** compose 要把 logger 交给 Fastify：它要求的形状比 `ServerLogger` 更宽（`fatal`/`trace`/`child`）。 */
function silentLogger(): never {
  const noop = (): void => {}
  const logger = { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop, child: () => logger }
  return logger as never
}

void actor
