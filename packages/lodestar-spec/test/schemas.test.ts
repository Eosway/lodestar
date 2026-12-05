import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

import * as spec from '../src/index.js'

const schemaDir = join(import.meta.dirname, '..', 'src', 'schemas')

const load = (file: string): Record<string, unknown> => JSON.parse(readFileSync(join(schemaDir, file), 'utf8')) as Record<string, unknown>

const toolSchema = load('tool.schema.json')
const bindingSchema = load('binding.schema.json')
const packSchema = load('capset.schema.json')

/** 按路径取出枚举数组，路径断开时直接失败，避免静默通过。 */
function enumAt(root: unknown, ...path: string[]): unknown[] {
  let node: unknown = root
  for (const key of path) {
    if (typeof node !== 'object' || node === null) throw new Error(`schema path broken at: ${key}`)
    node = (node as Record<string, unknown>)[key]
  }
  if (!Array.isArray(node)) throw new Error(`not an enum array: ${path.join('.')}`)
  return node
}

describe('schema 文件结构', () => {
  it('三份 schema 均声明 draft 2020-12', () => {
    for (const schema of [toolSchema, bindingSchema, packSchema]) {
      expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    }
  })
})

describe('schema 枚举与 TS 常量一致', () => {
  it('tool.kind', () => {
    expect(enumAt(toolSchema, 'properties', 'kind', 'enum')).toEqual([...spec.TOOL_KINDS])
  })

  it('tool.granularity', () => {
    expect(enumAt(toolSchema, 'properties', 'granularity', 'enum')).toEqual([...spec.GRANULARITIES])
  })

  it('tool.riskLevel', () => {
    expect(enumAt(toolSchema, 'properties', 'riskLevel', 'enum')).toEqual([...spec.RISK_LEVELS])
  })

  it('tool.executionPlane', () => {
    expect(enumAt(toolSchema, 'properties', 'executionPlane', 'enum')).toEqual([...spec.EXECUTION_PLANES])
  })

  it('tool.reversibility', () => {
    expect(enumAt(toolSchema, 'properties', 'reversibility', 'enum')).toEqual([...spec.REVERSIBILITIES])
  })

  it('tool.confirmation 只剩 required / ttlSeconds / summaryTemplate', () => {
    // 决策 35：只有一档策略时枚举没有信息量；审批链字段（dual / secondApprovalAbove）不在本契约内。
    const def = (toolSchema as { $defs: Record<string, { properties: Record<string, unknown>; required?: string[] }> }).$defs.confirmation
    expect(Object.keys(def.properties)).toEqual(['$schema', 'required', 'ttlSeconds', 'summaryTemplate'])
    expect(def.required).toEqual(['required'])
  })

  it('tool.confirmation 拒绝已删除的审批链字段', () => {
    const validate = ajv.compile(toolSchema)
    // `additionalProperties: false` 是这里的实际防线：外部 capset 若还写着 strategy，装载会被拒。
    expect(validate({ ...baseTool, confirmation: { required: true, strategy: 'single' } })).toBe(false)
    expect(validate({ ...baseTool, confirmation: { required: true, secondApprovalAbove: 10 } })).toBe(false)
  })

  it('tool.audit.logOutput', () => {
    expect(enumAt(toolSchema, '$defs', 'audit', 'properties', 'logOutput', 'enum')).toEqual([false, 'summary', true])
  })

  it('binding.request.method', () => {
    expect(enumAt(bindingSchema, 'properties', 'request', 'properties', 'method', 'enum')).toEqual([...spec.HTTP_METHODS])
  })

  it('tool.retry.retryableCodes 与 ERROR_CODES 完全一致', () => {
    // 手写枚举无法引用 TS 常量，所以用这条用例钉死：加码漏改 schema 时这里红。
    expect(enumAt(toolSchema, '$defs', 'retry', 'properties', 'retryableCodes', 'items', 'enum')).toEqual([...spec.ERROR_CODES])
  })

  it('capset.sources.method', () => {
    expect(enumAt(packSchema, '$defs', 'source', 'properties', 'method', 'enum')).toEqual([...spec.HTTP_METHODS])
  })

  it('capset.sources.dataScope', () => {
    // 决策 34：端点只表态「结果由谁收窄」，值域只有两个；不描述过滤实现。
    expect(enumAt(packSchema, '$defs', 'source', 'properties', 'dataScope', 'enum')).toEqual(['actor', 'global'])
  })
})

const ajv = new Ajv2020({ allErrors: true, strict: false })

const baseTool = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警，只读。',
  kind: 'business.query',
  granularity: 'C1',
  domain: 'alarm',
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

describe('tool schema 条件规则', () => {
  const validate = ajv.compile(toolSchema)

  const withBase = (patch: Record<string, unknown>) => ({ ...baseTool, ...patch })

  it('合法只读工具通过', () => {
    expect(validate(baseTool)).toBe(true)
  })

  it('只读工具也必须表态 logInput：缺字段被拒，false 合法，且审计没有 level 字段', () => {
    // 决策 45：闸门校验「有没有表态」，不校验「表态成什么」——`false` 是有人选的「不记」。
    expect(validate(withBase({ audit: { logInput: false } }))).toBe(true)
    expect(validate(withBase({ audit: { logInput: true } }))).toBe(true)
    expect(validate(withBase({ audit: {} }))).toBe(false)
    expect(validate(withBase({ audit: { logOutput: 'summary' } }))).toBe(false)

    // 决策 29：审计只有一个维度（记录粒度），没有「档位」；$schema 只是编辑器提示，不进 required。
    const auditDef = (toolSchema as { $defs: Record<string, { properties: Record<string, unknown>; required?: string[] }> }).$defs.audit
    expect(Object.keys(auditDef.properties)).toEqual(['$schema', 'logInput', 'logOutput'])
    expect(auditDef.required).toBeUndefined()
  })

  it('写类形态必须显式全量审计：缺字段或写成非 true 都被拒', () => {
    const writeBase = {
      kind: 'business.command',
      granularity: 'C2',
      riskLevel: 'R2',
      confirmation: { required: true },
      idempotency: { required: true },
    }

    expect(validate(withBase({ ...writeBase, audit: { logInput: true, logOutput: true } }))).toBe(true)
    expect(validate(withBase({ ...writeBase, audit: {} }))).toBe(false)
    expect(validate(withBase({ ...writeBase, audit: { logInput: true } }))).toBe(false)
    expect(validate(withBase({ ...writeBase, audit: { logInput: true, logOutput: 'summary' } }))).toBe(false)
    // `false` 是 `$defs.audit` 的合法值，也是文档示例里最常被顺手抄进写类的写法：
    // 只钉「缺字段/非法枚举」挡不住，必须单独钉住这个「值本身合法但对写类不合法」的格子。
    expect(validate(withBase({ ...writeBase, audit: { logInput: true, logOutput: false } }))).toBe(false)
    expect(validate(withBase({ ...writeBase, audit: { logInput: false, logOutput: true } }))).toBe(false)
  })

  it('工具契约不再声明 resourceScope', () => {
    // 决策 34：range 的本地判定已删除，剩一个零约束零读者的字段就是下一个 audit.level。
    const properties = (toolSchema as { properties: Record<string, unknown> }).properties
    expect(properties).not.toHaveProperty('resourceScope')
    expect(validate(withBase({ resourceScope: { from: 'input.deviceId' } }))).toBe(false)
  })

  it('写类形态不得搭配 C1', () => {
    expect(validate(withBase({ kind: 'business.command' }))).toBe(false)
  })

  it('写类形态必须声明幂等与全量审计', () => {
    const valid = withBase({
      kind: 'business.command',
      granularity: 'C2',
      riskLevel: 'R2',
      confirmation: { required: true },
      idempotency: { required: true },
      audit: { logInput: true, logOutput: true },
    })
    expect(validate(valid)).toBe(true)

    const withoutIdempotency = { ...valid } as Record<string, unknown>
    delete withoutIdempotency.idempotency
    expect(validate(withoutIdempotency)).toBe(false)
  })

  it('写类工具必须 idempotency.required=true', () => {
    const valid = withBase({
      kind: 'business.command',
      granularity: 'C2',
      riskLevel: 'R2',
      confirmation: { required: true },
      idempotency: { required: true },
      audit: { logInput: true, logOutput: true },
    })
    expect(validate(valid)).toBe(true)
    expect(validate({ ...valid, idempotency: { required: false } })).toBe(false)
  })

  it('retryableCodes 只接受 ERROR_CODES 里的码', () => {
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: ['RATE_LIMITED', 'CONFLICT'] } }))).toBe(true)
    // 拼错的码名在装载期就被拒，不留到运行期静默不生效
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: ['RATE_LIMIT'] } }))).toBe(false)
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: [503] } }))).toBe(false)
  })

  it('R2 起必须要求确认', () => {
    expect(
      validate(
        withBase({
          kind: 'business.command',
          granularity: 'C2',
          riskLevel: 'R2',
          idempotency: { required: true },
          audit: { logInput: true, logOutput: true },
        })
      )
    ).toBe(false)
  })

  it('knowledge.retrieve 必须声明 evidencePolicy', () => {
    expect(validate(withBase({ kind: 'knowledge.retrieve', granularity: 'C2' }))).toBe(false)
    expect(validate(withBase({ kind: 'knowledge.retrieve', granularity: 'C2', evidencePolicy: { required: true } }))).toBe(true)
  })

  it('ui.navigate 必须在前端执行且为 R0', () => {
    expect(validate(withBase({ kind: 'ui.navigate', executionPlane: 'backend' }))).toBe(false)
    expect(validate(withBase({ kind: 'ui.navigate', executionPlane: 'frontend' }))).toBe(true)
  })

  it('device.command 必须走设备网关且不可逆', () => {
    const base = {
      kind: 'device.command',
      granularity: 'C2',
      riskLevel: 'R2',
      executionPlane: 'backend',
      reversibility: 'irreversible',
      confirmation: { required: true },
      idempotency: { required: true },
      audit: { logInput: true, logOutput: true },
    }
    expect(validate(withBase(base))).toBe(false)
    expect(validate(withBase({ ...base, executionPlane: 'device_gateway' }))).toBe(true)
  })
})

describe('binding schema', () => {
  const validate = ajv.compile(bindingSchema)

  it('最小绑定通过', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } })).toBe(true)
  })

  it('缺少 path 的绑定被拒', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET' } })).toBe(false)
  })

  it('相对路径被拒', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: 'api/list' } })).toBe(false)
  })
})

describe('capset schema', () => {
  const validate = ajv.compile(packSchema)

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

  it('最小资产清单通过', () => {
    expect(validate(asset())).toBe(true)
  })

  it('端点可以声明 dataScope，不声明也仍然通过', () => {
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'actor' } } }))).toBe(true)
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'global' } } }))).toBe(true)
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list' } } }))).toBe(true)
  })

  it('端点 dataScope 只接受 actor 与 global', () => {
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'tenant' } } }))).toBe(false)
  })

  it('资产清单缺少 capabilities 被拒', () => {
    expect(validate({ name: 'water-alarm', version: '1.0.0', requiresKernel: '>=0.0.0' })).toBe(false)
  })

  it('装配清单只列成员时通过', () => {
    expect(validate(index())).toBe(true)
    expect(validate(index({ members: [{ dir: 'alarm' }, { dir: 'pump', optional: true }] }))).toBe(true)
  })

  it('装配清单不能同时声明 capabilities 或 sources', () => {
    expect(validate(index({ capabilities: { supported: [] } }))).toBe(false)
    expect(validate(index({ sources: { list: { method: 'GET', path: '/api/list' } } }))).toBe(false)
  })

  it('资产清单不能声明 members', () => {
    expect(validate(asset({ members: [{ dir: 'alarm' }] }))).toBe(false)
  })

  it('装配清单至少需要一个成员', () => {
    expect(validate(index({ members: [] }))).toBe(false)
  })

  it('成员目录必须是安全的小写目录名', () => {
    expect(validate(index({ members: [{ dir: '../alarm' }] }))).toBe(false)
    expect(validate(index({ members: [{ dir: 'a/b' }] }))).toBe(false)
    expect(validate(index({ members: [{ dir: 'Alarm' }] }))).toBe(false)
  })

  it('装配清单禁止未知字段', () => {
    expect(validate(index({ tools: [] }))).toBe(false)
  })
})
