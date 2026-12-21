// 由 runtime-enum-labels.test.ts（原 integration/external）拆出的纯内存组（Phase 2G：仅移动静态闭包纯内存的 it 与必要 pure helper/字面量；断言/it 标题/测试逻辑未改）。
import { describe, expect, it } from 'vitest'
import { type Api, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, createUserInputEntry, projectSessionEntries, type ProjectionConfig, type ProjectionSnapshot } from '@eosway/lodestar-runtime'
import { INPUT_SCHEMA_FIELD_KEYS, INPUT_SCHEMA_MAX_BYTES, INPUT_SCHEMA_ROOT_KEYS } from '@eosway/lodestar-spec'
import { projectPublicInputSchema, sanitizeWaitForm } from '../../../../src/store/runtime/helpers.js'

const T0 = '2026-12-19T00:00:00.000Z'

const TEST_MODEL: Model<Api> = {
  id: 'gpt-enum-labels-scripted',
  name: 'Enum Labels Scripted Model',
  api: 'enum-test-api',
  provider: 'enum-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

function assertOnlyViewKeys(view: Record<string, unknown>): void {
  const allowedRoot = new Set<string>(INPUT_SCHEMA_ROOT_KEYS)
  const allowedField = new Set<string>(INPUT_SCHEMA_FIELD_KEYS)
  for (const key of Object.keys(view)) expect(allowedRoot.has(key)).toBe(true)
  if (view.properties !== undefined) {
    const properties = view.properties as Record<string, unknown>
    for (const field of Object.values(properties)) assertOnlyFieldKeys(field, allowedField)
  }
}

function assertOnlyFieldKeys(field: unknown, allowed: ReadonlySet<string>): void {
  if (typeof field !== 'object' || field === null || Array.isArray(field)) return
  const record = field as Record<string, unknown>
  for (const key of Object.keys(record)) expect(allowed.has(key)).toBe(true)
  if (record.items !== undefined) assertOnlyFieldKeys(record.items, allowed)
  if (record.properties !== undefined) {
    for (const child of Object.values(record.properties as Record<string, unknown>)) assertOnlyFieldKeys(child, allowed)
  }
}

function fieldAtPath(root: Record<string, unknown>, path: string): Record<string, unknown> {
  let current: unknown = root
  for (const segment of path.split('.').filter((item) => item.length > 0)) {
    const record = current as Record<string, unknown>
    const properties = record.properties as Record<string, unknown> | undefined
    current = properties?.[segment]
  }
  return current as Record<string, unknown>
}

describe('v41-enum-labels: server schema projection, wait forms and model context', () => {
  it('keeps valid enum labels and drops malformed labels, keys and non-view schema fields', () => {
    const rawLabels = JSON.parse(
      JSON.stringify({
        '1': '流量计',
        '2': '',
        '3': '  \t ',
        '4': 123,
        '5': { nested: true },
        '6': null,
        '7': 'x'.repeat(64),
        '8': 'x'.repeat(65),
        '9': '😀'.repeat(64),
        '10': '😀'.repeat(65),
        '11': 'bad\nlabel',
        '12': 'bad\u202elabel',
        '13': 'bad\u200blabel',
        '14': 'bad\u00adlabel',
        '15': 'bad\ufefflabel',
        '16': 'bad\ufe0flabel',
        '17': 'bad\u0000label',
        '18': 'bad\u007flabel',
        '19': 'bad\u{E0001}label',
        '20': '  围   ',
        true: '有效',
        '999': 'orphan',
      })
    ) as Record<string, unknown>
    // JSON.parse 产生自有 __proto__ 键；这里再补两个原型敏感自有键，全部必须被丢弃。
    Object.defineProperty(rawLabels, '__proto__', { value: 'proto label', enumerable: true, configurable: true, writable: true })
    Object.defineProperty(rawLabels, 'constructor', { value: 'constructor label', enumerable: true, configurable: true, writable: true })
    Object.defineProperty(rawLabels, 'prototype', { value: 'prototype label', enumerable: true, configurable: true, writable: true })

    const enumValues: unknown[] = [
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      9,
      10,
      11,
      12,
      13,
      14,
      15,
      16,
      17,
      18,
      19,
      20,
      '1',
      true,
      '__proto__',
      'constructor',
      'prototype',
      null,
      NaN,
      { x: 1 },
      [1],
    ]
    const rawSchema: Record<string, unknown> = {
      $schema: 'https://example.invalid/schema.json',
      title: 'root',
      type: 'object',
      description: 'root description',
      required: ['type'],
      additionalProperties: false,
      properties: {
        type: {
          type: 'integer',
          title: '设备类型',
          description: '类型描述',
          enum: enumValues,
          enumLabels: rawLabels,
          maxLength: 99,
          minLength: 1,
          secret: true,
          writeOnly: true,
          format: 'password',
          'x-secret': true,
          pattern: '.*',
        },
      },
    }
    const { schema, bytes, truncated } = projectPublicInputSchema(rawSchema)
    expect(truncated).toBe(false)
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(schema), 'utf8'))
    assertOnlyViewKeys(schema)
    expect(schema).toMatchObject({ type: 'object', required: ['type'], additionalProperties: false })
    expect(Object.hasOwn(schema, '$schema')).toBe(false)
    expect(Object.hasOwn(schema, 'description')).toBe(false)
    expect(Object.hasOwn(schema, 'title')).toBe(false)

    const typeField = fieldAtPath(schema, 'type')
    expect(typeField).toMatchObject({ type: 'integer', title: '设备类型', description: '类型描述' })
    expect(Object.hasOwn(typeField, 'maxLength')).toBe(false)
    expect(Object.hasOwn(typeField, 'secret')).toBe(false)
    expect(Object.hasOwn(typeField, 'writeOnly')).toBe(false)
    expect(Object.hasOwn(typeField, 'x-secret')).toBe(false)
    expect(typeField.enum).toEqual([
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      9,
      10,
      11,
      12,
      13,
      14,
      15,
      16,
      17,
      18,
      19,
      20,
      '1',
      true,
      '__proto__',
      'constructor',
      'prototype',
      null,
      null,
      { x: 1 },
      [1],
    ])
    const labels = typeField.enumLabels as Record<string, string>
    expect(Object.getPrototypeOf(labels)).toBeNull()
    expect(Object.isFrozen(labels)).toBe(true)
    expect(Object.isFrozen(typeField)).toBe(false)
    expect(Object.keys(labels).sort()).toEqual(['1', '20', '7', '9', 'true'])
    expect(labels).toEqual({
      '1': '流量计',
      '7': 'x'.repeat(64),
      '9': '😀'.repeat(64),
      '20': '  围   ',
      true: '有效',
    })
    expect(Object.hasOwn(labels, '__proto__')).toBe(false)
    expect(Object.hasOwn(labels, 'constructor')).toBe(false)
    expect(Object.hasOwn(labels, 'prototype')).toBe(false)
    expect(Object.getOwnPropertyDescriptor(labels, '1')).toMatchObject({ writable: false, configurable: false, enumerable: true })
    expect(JSON.stringify(schema)).not.toContain('bad')
    expect(JSON.stringify(schema)).not.toContain('orphan')
    // 原始 manifest 不被投影改写。
    expect(rawSchema.required).toEqual(['type'])
    expect((rawSchema.properties as Record<string, Record<string, unknown>>).type?.enumLabels).toBe(rawLabels)
  })

  it('sanitizes wait forms with redaction, strict labels, nested labels and the same drop-whole-label budget', () => {
    const secret = 'SECRET-123'
    const form = {
      missing: ['type', 'state', 'kind', 'proto', 'nested.value'],
      fields: [
        {
          path: 'type',
          label: `类型-${secret}`,
          required: true as const,
          schema: {
            type: 'integer',
            enum: [1, 2, 3, 4, 5, 6],
            enumLabels: {
              '1': `机密标签-${secret}`,
              '2': '   ',
              '3': '有效',
              '4': 'bad\nlabel',
              '5': '',
              '6': 66,
              '9': 'orphan',
            },
            description: '类型',
            maxLength: 10,
            secret: true,
          },
        },
        {
          path: 'state',
          required: true as const,
          schema: { type: 'integer', enum: [0, 1], enumLabels: { '0': '关闭', '1': '开启' } },
        },
        {
          path: 'kind',
          required: true as const,
          schema: {
            type: 'string',
            enum: [secret, 'normal'],
            enumLabels: Object.assign(Object.create(null) as Record<string, unknown>, { [secret]: '密钥键标签', normal: '普通' }),
          },
        },
        {
          path: 'proto',
          required: true as const,
          schema: {
            type: 'string',
            enum: ['__proto__', 'constructor', 'prototype', 'safe'],
            enumLabels: Object.defineProperties(Object.create(null) as Record<string, unknown>, {
              ['__proto__']: { value: 'proto label', enumerable: true },
              constructor: { value: 'constructor label', enumerable: true },
              prototype: { value: 'prototype label', enumerable: true },
              safe: { value: '安全', enumerable: true },
            }),
          },
        },
        {
          path: 'nested.value',
          required: true as const,
          schema: {
            type: 'object',
            properties: {
              value: { type: 'string', enum: ['a', 'b'], enumLabels: { a: '甲', b: '' } },
            },
          },
        },
      ],
    }
    const view = sanitizeWaitForm(form, { secretValues: [secret] })
    expect(JSON.stringify(view)).not.toContain(secret)
    expect(view.missing).toEqual(form.missing)
    const fields = new Map(view.fields.map((field) => [field.path, field]))
    const typeSchema = fields.get('type')?.schema as Record<string, unknown>
    assertOnlyFieldKeys(typeSchema, new Set(INPUT_SCHEMA_FIELD_KEYS))
    expect(Object.hasOwn(typeSchema, 'maxLength')).toBe(false)
    expect(Object.hasOwn(typeSchema, 'secret')).toBe(false)
    expect(typeSchema.enum).toEqual([1, 2, 3, 4, 5, 6])
    const typeLabels = typeSchema.enumLabels as Record<string, string>
    expect(Object.getPrototypeOf(typeLabels)).toBeNull()
    expect(Object.isFrozen(typeLabels)).toBe(true)
    expect(typeLabels).toEqual({ '1': '机密标签-***', '3': '有效' })
    expect(fields.get('label')).toBeUndefined()
    expect(fields.get('type')?.label).toBe('类型-***')

    const stateSchema = fields.get('state')?.schema as Record<string, unknown>
    expect(stateSchema.enumLabels).toEqual({ '0': '关闭', '1': '开启' })
    const kindSchema = fields.get('kind')?.schema as Record<string, unknown>
    expect(kindSchema.enum).toEqual(['***', 'normal'])
    expect(kindSchema.enumLabels).toEqual({ normal: '普通' })
    const protoSchema = fields.get('proto')?.schema as Record<string, unknown>
    expect(protoSchema.enum).toEqual(['__proto__', 'constructor', 'prototype', 'safe'])
    const protoLabels = protoSchema.enumLabels as Record<string, string>
    expect(Object.getPrototypeOf(protoLabels)).toBeNull()
    expect(protoLabels).toEqual({ safe: '安全' })
    expect(Object.hasOwn(protoLabels, '__proto__')).toBe(false)
    expect(Object.hasOwn(protoLabels, 'constructor')).toBe(false)
    expect(Object.hasOwn(protoLabels, 'prototype')).toBe(false)
    const nestedValue = fieldAtPath(fields.get('nested.value')?.schema as Record<string, unknown>, 'value')
    expect(nestedValue.enumLabels).toEqual({ a: '甲' })

    const budgetFields = Array.from({ length: 30 }, (_, index) => ({
      path: `f${String(index).padStart(2, '0')}`,
      required: true as const,
      schema: {
        type: 'integer',
        enum: [1, 2, 3],
        enumLabels: { '1': 'x'.repeat(64), '2': 'y'.repeat(64), '3': 'z'.repeat(64) },
        description: 'desc',
      },
    }))
    const budgetForm = { missing: budgetFields.map((field) => field.path), fields: budgetFields }
    const budgetView = sanitizeWaitForm(budgetForm)
    const budgetBytes = Buffer.byteLength(JSON.stringify(budgetView), 'utf8')
    expect(budgetBytes).toBeLessThanOrEqual(INPUT_SCHEMA_MAX_BYTES)
    expect(budgetView.missing).toEqual(budgetForm.missing)
    expect(budgetView.fields.map((field) => field.path)).toEqual(budgetForm.fields.map((field) => field.path))
    const kept = budgetView.fields.filter((field) => Object.hasOwn(field.schema as object, 'enumLabels'))
    const dropped = budgetView.fields.filter((field) => !Object.hasOwn(field.schema as object, 'enumLabels'))
    expect(kept.length).toBeGreaterThan(0)
    expect(dropped.length).toBeGreaterThan(0)
    expect(kept.map((field) => field.path)).toEqual(budgetView.fields.slice(0, kept.length).map((field) => field.path))
    for (const field of budgetView.fields) {
      expect((field.schema as Record<string, unknown>).enum).toEqual([1, 2, 3])
      expect((field.schema as Record<string, unknown>).description).toBe('desc')
      expect(field.required).toBe(true)
    }
    expect(sanitizeWaitForm(budgetForm)).toEqual(budgetView)

    const hugeEnum = Array.from({ length: 2000 }, (_, index) => `value-${String(index).padStart(4, '0')}-xxxxxxxx`)
    expect(() =>
      sanitizeWaitForm({
        missing: ['big'],
        fields: [{ path: 'big', required: true, schema: { type: 'string', enum: hugeEnum } }],
      })
    ).toThrow(/exceeds 6144 bytes/)
  })

  it('strips enumLabels recursively from model-visible runtime projection while keeping enum and nested required', () => {
    const canaryLabels = { '1': '流量计-CANARY', '2': '水质监测仪-CANARY' }
    const inputSchema = {
      type: 'object',
      properties: {
        type: {
          type: 'integer',
          enum: [1, 2],
          enumLabels: canaryLabels,
          items: { type: 'integer', enum: [3], enumLabels: { '3': '深埋-CANARY' } },
          properties: { nested: { type: 'string', enum: ['a'], enumLabels: { a: '嵌套-CANARY' } } },
        },
      },
      required: ['type'],
    }
    const tool = {
      manifest: {
        name: 'device.enum.canary',
        kind: 'business.command',
        title: '枚举金丝雀',
        description: '测试枚举金丝雀。',
        permissions: ['device:write'],
        riskLevel: 'R2',
        inputSchema,
        executionPlane: 'backend',
        granularity: 'C2',
        timeoutMs: 1000,
        retry: { maxAttempts: 0 },
        audit: { logInput: true, logOutput: true },
      } as unknown as ToolManifest,
      binding: { tool: 'device.enum.canary', request: { type: 'http', method: 'POST', path: '/api/device' } } as unknown as Binding,
    }
    const registry = new ToolRegistry().register(tool)
    const config: ProjectionConfig = {
      systemSections: [{ id: 'base', order: 1, content: 'You are the v41 enum-labels canary test assistant.' }],
      toolLoadout: registry.values().map((registered) => ({
        name: registered.manifest.name,
        kind: registered.manifest.kind,
        description: registered.manifest.description,
        parameters: registered.manifest.inputSchema,
      })),
      budget: { maxContextBytes: 128_000 },
      model: { model: TEST_MODEL.id, provider: String(TEST_MODEL.provider), api: String(TEST_MODEL.api) },
    }
    const projected = projectSessionEntries(
      [
        createUserInputEntry({
          id: 'entry_enum_canary_user',
          conversationId: 'conv_enum_canary',
          seq: 1,
          createdAt: T0,
          text: '请调用枚举工具。',
        }),
      ],
      config
    )
    expect(projected.kind).toBe('complete')
    if (projected.kind !== 'complete') throw new Error('projection failed')
    const snapshot: ProjectionSnapshot = projected.snapshot
    const text = JSON.stringify(snapshot)
    expect(text).not.toContain('enumLabels')
    expect(text).not.toContain('CANARY')
    const projectedTool = snapshot.tools.find((item) => item.name === 'device.enum.canary')
    expect(projectedTool).toBeDefined()
    const parameters = projectedTool?.parameters as Record<string, unknown>
    expect(Object.hasOwn(parameters, 'required')).toBe(false)
    const properties = parameters.properties as Record<string, Record<string, unknown>>
    expect(properties.type?.enum).toEqual([1, 2])
    expect(properties.type?.items).toEqual({ type: 'integer', enum: [3] })
    expect(properties.type?.properties).toEqual({ nested: { type: 'string', enum: ['a'] } })
    expect((inputSchema.properties.type as Record<string, unknown>).enumLabels).toEqual(canaryLabels)
  })
})
