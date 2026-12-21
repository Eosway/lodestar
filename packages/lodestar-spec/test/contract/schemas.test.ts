import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const schemaDir = join(import.meta.dirname, '..', '..', 'src', 'schemas')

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

describe('schema file structure', () => {
  it('all three schemas declare draft 2020-12', () => {
    for (const schema of [toolSchema, bindingSchema, packSchema]) {
      expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    }
  })
})

describe('schema enums match the TS constants', () => {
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

  it('tool.confirmation keeps only required / ttlSeconds / summaryTemplate / card', () => {
    // 决策 35：只有一档策略时枚举没有信息量；审批链字段（dual / secondApprovalAbove）不在本契约内。
    // `card` 是后加的可选字段（面板分级渲染用），也不是审批链。
    const def = (toolSchema as { $defs: Record<string, { properties: Record<string, unknown>; required?: string[] }> }).$defs.confirmation
    expect(Object.keys(def.properties)).toEqual(['$schema', 'required', 'ttlSeconds', 'summaryTemplate', 'card'])
    expect(def.required).toEqual(['required'])
    expect(enumAt(toolSchema, '$defs', 'confirmation', 'properties', 'card', 'enum')).toEqual(['create', 'update', 'delete', 'transition', 'other'])
  })

  it('tool.confirmation.card matches CONFIRMATION_CARDS word for word, order included', () => {
    // 词表现在只有一处真相源（spec 的 `CONFIRMATION_CARDS`）与两处消费者（schema 枚举、条目载荷类型）。
    // 手写枚举无法引用 TS 常量，所以这条用例是「schema 加了值 TS 没加」和反向漂移的唯一抓手。
    expect(enumAt(toolSchema, '$defs', 'confirmation', 'properties', 'card', 'enum')).toEqual([...spec.CONFIRMATION_CARDS])
  })

  it('tool.confirmation.card rejects a word outside the five and a delete card that claims to be reversible', () => {
    const validate = ajv.compile(toolSchema)
    const withConfirmation = (confirmation: unknown, patch: Record<string, unknown> = {}) => validate({ ...baseTool, ...patch, confirmation })

    // 五值之外：拒绝（枚举是硬防线）。
    expect(withConfirmation({ required: true, card: 'nuke' })).toBe(false)
    // 单向蕴含：删除型必须不可逆。
    expect(withConfirmation({ required: true, card: 'delete' }, { reversibility: 'reversible' })).toBe(false)
    // 正例：状态切换可以是可补偿的。
    expect(withConfirmation({ required: true, card: 'transition' }, { reversibility: 'compensatable' })).toBe(true)
    // 正例：删除 + 不可逆通过。
    expect(withConfirmation({ required: true, card: 'delete' }, { reversibility: 'irreversible' })).toBe(true)
  })

  it('does not demand a card for an irreversible command: irreversible is not the same as delete', () => {
    const validate = ajv.compile(toolSchema)
    // `device.command` 的现场形状：schema 强制它 irreversible，它自己没写 card。
    // 反向蕴含（irreversible ⇒ card ∈ {delete, transition}）会把这个工具判死。
    expect(
      validate({
        ...baseTool,
        name: 'device.command',
        kind: 'device.command',
        granularity: 'C3',
        executionPlane: 'device_gateway',
        riskLevel: 'R3',
        reversibility: 'irreversible',
        permissions: ['device:write'],
        idempotency: { required: true },
        audit: { logInput: true, logOutput: true },
        confirmation: { required: true },
      })
    ).toBe(true)
  })

  it('tool.confirmation rejects the removed approval-chain fields', () => {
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

  it('tool.retry.retryableCodes is a subset of ERROR_CODES, without the codes a retry can never fix', () => {
    // 手写枚举无法引用 TS 常量，所以用这条用例钉死：加码漏改 schema 时这里红。
    const declared = enumAt(toolSchema, '$defs', 'retry', 'properties', 'retryableCodes', 'items', 'enum')
    for (const code of declared) expect(spec.ERROR_CODES).toContain(code)
    // 刻意**不是**全集：`TOOL_NOT_FOUND`（工具压根不存在）与 `INVALID_ARGUMENTS`（入参已被拒）
    // 重试永远不会成功，允许资产声明它们等于给无意义的重试开口子——别把这两个码「补齐」回来。
    expect(declared).not.toContain('TOOL_NOT_FOUND')
    expect(declared).not.toContain('INVALID_ARGUMENTS')
    // `CONFIRMATION_SUPERSEDED` 同理：条目层结局码（待批调用被新的表单提交取代、永远不会执行），
    // 重试没有意义；它进 ERROR_CODES 但**不进**资产可声明的 `retryableCodes`（手写枚举保持不动）。
    expect(declared).not.toContain('CONFIRMATION_SUPERSEDED')
    // `OPERATION_OUTCOME_UNKNOWN` 同理：结果不明写操作只能核验或人工处置，永不允许自动重发；
    // 它进 ERROR_CODES（28）但不进资产可声明的 retryableCodes 枚举，也不进 RETRYABLE_ERROR_CODES。
    expect(declared).not.toContain('OPERATION_OUTCOME_UNKNOWN')
    expect(declared).toHaveLength(spec.ERROR_CODES.length - 4)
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

describe('tool schema conditional rules', () => {
  const validate = ajv.compile(toolSchema)

  const withBase = (patch: Record<string, unknown>) => ({ ...baseTool, ...patch })

  it('a valid read-only tool passes', () => {
    expect(validate(baseTool)).toBe(true)
  })

  it('read tools must still declare logInput: a missing field is rejected, false is legal, and audit has no level field', () => {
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

  it('write kinds must opt into full audit: a missing field or any non-true value is rejected', () => {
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

  it('the tool contract no longer declares resourceScope', () => {
    // 决策 34：range 的本地判定已删除，剩一个零约束零读者的字段就是下一个 audit.level。
    const properties = (toolSchema as { properties: Record<string, unknown> }).properties
    expect(properties).not.toHaveProperty('resourceScope')
    expect(validate(withBase({ resourceScope: { from: 'input.deviceId' } }))).toBe(false)
  })

  it('write kinds cannot use C1 granularity', () => {
    expect(validate(withBase({ kind: 'business.command' }))).toBe(false)
  })

  it('a capset cannot declare a retry that can never succeed', () => {
    // 能被重试救回来的码照常能声明。
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: ['RATE_LIMITED'] } }))).toBe(true)
    // 工具不存在、入参被拒：重试一辈子也不会成功，装载期就拒，不给资产留这个口子。
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: ['TOOL_NOT_FOUND'] } }))).toBe(false)
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: ['INVALID_ARGUMENTS'] } }))).toBe(false)
  })

  it('write kinds must declare idempotency and full audit', () => {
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

  it('write tools must set idempotency.required=true', () => {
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

  it('retryableCodes only accepts codes from ERROR_CODES', () => {
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: ['RATE_LIMITED', 'CONFLICT'] } }))).toBe(true)
    // 拼错的码名在装载期就被拒，不留到运行期静默不生效
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: ['RATE_LIMIT'] } }))).toBe(false)
    expect(validate(withBase({ retry: { maxAttempts: 2, retryableCodes: [503] } }))).toBe(false)
  })

  it('R2 and above must require confirmation', () => {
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

  it('knowledge.retrieve must declare evidencePolicy', () => {
    expect(validate(withBase({ kind: 'knowledge.retrieve', granularity: 'C2' }))).toBe(false)
    expect(validate(withBase({ kind: 'knowledge.retrieve', granularity: 'C2', evidencePolicy: { required: true } }))).toBe(true)
  })

  it('ui.* kinds must run on the frontend plane as R0 and the old ui.navigate kind is rejected', () => {
    for (const kind of ['ui.location', 'ui.target', 'ui.notice']) {
      expect(validate(withBase({ kind, executionPlane: 'backend' }))).toBe(false)
      expect(validate(withBase({ kind, executionPlane: 'frontend' }))).toBe(true)
      expect(validate(withBase({ kind, executionPlane: 'frontend', riskLevel: 'R1' }))).toBe(false)
      expect(
        validate(
          withBase({
            kind,
            executionPlane: 'frontend',
            riskLevel: 'R2',
            confirmation: { required: true },
          })
        )
      ).toBe(false)
    }
    expect(validate(withBase({ kind: 'ui.navigate', executionPlane: 'frontend' }))).toBe(false)
    expect(enumAt(toolSchema, 'properties', 'kind', 'enum')).not.toContain('ui.navigate')
  })

  it('ui is optional and open, while a chart must declare a known kind plus both axes', () => {
    expect(validate(withBase({}))).toBe(true)
    expect(validate(withBase({ ui: {} }))).toBe(true)
    expect(validate(withBase({ ui: { chart: { kind: 'line', x: '$.at', series: [{ name: '压力', y: '$.value' }] } } }))).toBe(true)
    // 未知展示字段照旧允许：现有资产已经用 `card`/`title`，收紧成封闭对象会让它们装载失败。
    expect(validate(withBase({ ui: { card: 'table', title: '报警列表' } }))).toBe(true)
    // 四类形态都合法：line/bar 的 x 是「第几个」，scatter 的 x 是「多少」，pie 只有一个系列。
    expect(validate(withBase({ ui: { chart: { kind: 'pie', x: '$.at', series: [{ name: '压力', y: '$.value' }] } } }))).toBe(true)
    expect(validate(withBase({ ui: { chart: { kind: 'scatter', x: '$.flow', series: [{ name: '压力', y: '$.pressure' }] } } }))).toBe(true)
    expect(validate(withBase({ ui: { chart: { kind: 'radar', x: '$.at', series: [{ name: '压力', y: '$.value' }] } } }))).toBe(false)
    expect(validate(withBase({ ui: { chart: { kind: 'line', series: [{ name: '压力', y: '$.value' }] } } }))).toBe(false)
    expect(validate(withBase({ ui: { chart: { kind: 'line', x: '$.at', series: [] } } }))).toBe(false)
  })

  it('device.command must go through the device gateway and be irreversible', () => {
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
  const withBusinessFailure = (businessFailure?: unknown): Record<string, unknown> => ({
    tool: 'alarm.query',
    request: {
      type: 'http',
      method: 'POST',
      path: '/api/alert/data/close',
      ...(businessFailure === undefined ? {} : { businessFailure }),
    },
  })

  it('a minimal binding passes', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } })).toBe(true)
  })

  it('a binding without a path is rejected', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET' } })).toBe(false)
  })

  it('a relative path is rejected', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: 'api/list' } })).toBe(false)
  })

  it('businessFailure is optional and does not change the successWhen assertion reference', () => {
    const request = (bindingSchema as { properties: { request: { properties: Record<string, unknown> } } }).properties.request
    expect(request.properties.businessFailure).toBeDefined()
    expect(request.properties.successWhen).toEqual({ $ref: '#/$defs/assertion' })
    expect(validate(withBusinessFailure())).toBe(true)
  })

  it('businessFailure accepts declared business-rejection statuses in 400–499 and/or a 2xx when assertion', () => {
    expect(validate(withBusinessFailure({ httpStatuses: [409, 422] }))).toBe(true)
    expect(validate(withBusinessFailure({ httpStatuses: [400, 499] }))).toBe(true)
    expect(validate(withBusinessFailure({ when: { path: '$.code', equals: 5001 } }))).toBe(true)
    expect(validate(withBusinessFailure({ when: { path: '$.items[*].status', allEquals: 'rejected' } }))).toBe(true)
    expect(validate(withBusinessFailure({ httpStatuses: [409], when: { path: '$.error', equals: 'closed' } }))).toBe(true)
  })

  it('businessFailure rejects empty arrays, empty objects and unknown keys', () => {
    expect(validate(withBusinessFailure({}))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: [] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: [409], extra: true }))).toBe(false)
    expect(validate(withBusinessFailure({ when: { path: '$.code', equals: 1 }, extra: true }))).toBe(false)
    expect(validate(withBusinessFailure(null))).toBe(false)
    expect(validate(withBusinessFailure([]))).toBe(false)
  })

  it('businessFailure.httpStatuses rejects 401/403/408/429 and statuses outside 400–499', () => {
    for (const status of [401, 403, 408, 429, 500, 502, 399, 200, 0]) {
      expect(validate(withBusinessFailure({ httpStatuses: [status] }))).toBe(false)
    }
  })

  it('businessFailure.httpStatuses rejects non-integers and duplicates', () => {
    expect(validate(withBusinessFailure({ httpStatuses: [409, 409] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: [409.5] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: ['409'] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: ['409,422'] }))).toBe(false)
  })

  it('businessFailure.when uses the shared assertion definition and rejects malformed assertions', () => {
    expect(validate(withBusinessFailure({ when: { equals: 1 } }))).toBe(false)
    expect(validate(withBusinessFailure({ when: { path: '$.code', unknownOp: true } }))).toBe(false)
    expect(validate(withBusinessFailure({ when: { path: '$.code', equals: 1 } }))).toBe(true)
  })

  it('successWhen keeps its original pass/fail semantics alongside businessFailure', () => {
    const withSuccessWhen = (successWhen: unknown) => ({
      tool: 'alarm.query',
      request: { type: 'http', method: 'POST', path: '/api/alert/data/close', successWhen },
    })
    expect(validate(withSuccessWhen({ path: '$.code', equals: 0 }))).toBe(true)
    expect(validate(withSuccessWhen({ path: '$.code', equals: 0, businessFailure: { httpStatuses: [409] } }))).toBe(false)
    expect(validate(withSuccessWhen({ equals: 0 }))).toBe(false)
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

  it('a minimal asset manifest passes', () => {
    expect(validate(asset())).toBe(true)
  })

  it('a source may declare dataScope, and still passes without one', () => {
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'actor' } } }))).toBe(true)
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'global' } } }))).toBe(true)
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list' } } }))).toBe(true)
  })

  it('source dataScope only accepts actor and global', () => {
    expect(validate(asset({ sources: { list: { method: 'GET', path: '/api/list', dataScope: 'tenant' } } }))).toBe(false)
  })

  it('an asset manifest without capabilities is rejected', () => {
    expect(validate({ name: 'water-alarm', version: '1.0.0', requiresKernel: '>=0.0.0' })).toBe(false)
  })

  it('an index manifest that only lists members passes', () => {
    expect(validate(index())).toBe(true)
    expect(validate(index({ members: [{ dir: 'alarm' }, { dir: 'pump', optional: true }] }))).toBe(true)
  })

  it('an index manifest cannot also declare capabilities or sources', () => {
    expect(validate(index({ capabilities: { supported: [] } }))).toBe(false)
    expect(validate(index({ sources: { list: { method: 'GET', path: '/api/list' } } }))).toBe(false)
  })

  it('an asset manifest cannot declare members', () => {
    expect(validate(asset({ members: [{ dir: 'alarm' }] }))).toBe(false)
  })

  it('an index manifest needs at least one member', () => {
    expect(validate(index({ members: [] }))).toBe(false)
  })

  it('a member dir must be a safe lowercase directory name', () => {
    expect(validate(index({ members: [{ dir: '../alarm' }] }))).toBe(false)
    expect(validate(index({ members: [{ dir: 'a/b' }] }))).toBe(false)
    expect(validate(index({ members: [{ dir: 'Alarm' }] }))).toBe(false)
  })

  it('an index manifest rejects unknown fields', () => {
    expect(validate(index({ tools: [] }))).toBe(false)
  })
})
