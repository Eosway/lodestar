import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, createUserInputEntry, projectSessionEntries, type ProjectionConfig, type ProjectionSnapshot } from '@eosway/lodestar-runtime'
import { loadCapset } from '@eosway/lodestar-runtime/node'
import { INPUT_SCHEMA_FIELD_KEYS, INPUT_SCHEMA_MAX_BYTES, INPUT_SCHEMA_ROOT_KEYS } from '@eosway/lodestar-spec'

import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { projectCapabilitiesCatalog } from '../../../src/http/conversation-validation.js'
import { buildInputWaitForm } from '../../../src/run/waits/wait-form.js'
import { loadSchemas } from '../../../src/schemas.js'
import { openRuntimeStore } from '../../../src/store/index.js'
import { projectPublicInputSchema, sanitizeWaitForm } from '../../../src/store/runtime/helpers.js'

const ACTOR = 'actor_enum_labels'
const T0 = '2026-12-19T00:00:00.000Z'
const CAPSET_WATER_DIR = process.env.CAPSET_WATER_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../capset-water')
const HAS_REAL_CAPSET = existsSync(resolve(CAPSET_WATER_DIR, 'capset.json'))
const realCapsetTest = HAS_REAL_CAPSET ? it : it.skip

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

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

const IDENTITY = {
  actor: { id: ACTOR, name: 'Enum Labels Actor', permissions: ['device:read', 'device:write'], allowR4: false },
  authorization: 'Bearer enum-test-token',
} as const

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://127.0.0.1:1',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://127.0.0.1:1',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: TEST_MODEL.id,
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: 'Enum Labels Actor',
  ACTOR_PERMISSIONS: 'device:read,device:write',
}

class TestLogger {
  level = 'info'
  trace(): void {}
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
  fatal(): void {}
  silent(): void {}
  child(): TestLogger {
    return this
  }
}

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: 1_700_000_000_000,
  }
}

interface ScriptStep {
  readonly content: readonly unknown[]
  readonly stopReason?: AssistantMessage['stopReason']
}

function scriptedStream(steps: readonly ScriptStep[]): {
  readonly streamFn: StreamFn
  readonly contexts: Array<Record<string, unknown>>
} {
  const contexts: Array<Record<string, unknown>> = []
  let calls = 0
  const streamFn: StreamFn = (model, context) => {
    const step = steps[calls]
    calls += 1
    contexts.push(JSON.parse(JSON.stringify(context)) as Record<string, unknown>)
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      stream.push({ type: 'error', reason: 'error', error: { ...message, errorMessage: 'script out of steps' } })
      return stream
    }
    const stopReason = step.stopReason ?? 'stop'
    const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
    stream.push({ type: 'start', partial: message })
    for (let index = 0; index < message.content.length; index += 1) {
      const item = message.content[index]
      if (item?.type === 'toolCall') {
        stream.push({ type: 'toolcall_start', contentIndex: index, partial: message })
        stream.push({ type: 'toolcall_end', contentIndex: index, toolCall: item, partial: message })
      }
    }
    stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message })
    return stream
  }
  return { streamFn, contexts }
}

function toolCallStep(calls: readonly { id: string; name: string; arguments: Record<string, unknown> }[]): ScriptStep {
  return {
    content: calls.map((call) => ({ type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments })),
    stopReason: 'toolUse',
  }
}

function textStep(text: string): ScriptStep {
  return { content: [{ type: 'text', text }] }
}

function fakeCapsetFor(tools: readonly unknown[]): LoadedCapset {
  const registry = new ToolRegistry()
  for (const tool of tools) registry.register(tool as never)
  return {
    kind: 'index',
    manifest: { name: 'enum-demo', version: '1.0.0' },
    registry,
    diagnostics: [],
    members: [{ dir: 'enum', manifest: { name: 'enum', version: '1.0.0' }, toolCount: tools.length }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

async function waitFor<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(10)
  }
}

function keysOf(value: unknown): string[] {
  return Object.keys(value as Record<string, unknown>).sort()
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

  it('N14 projection deep-clones and freezes safe views, preserving null-prototype labels and rejecting cyclic schemas without 500', () => {
    const rawSchema = {
      type: 'object',
      description: 'root',
      required: ['type'],
      properties: {
        type: {
          type: 'integer',
          enum: [1, 2],
          enumLabels: { '1': '流量计', '2': '水质监测仪' },
          description: '类型',
          secret: true,
          maxLength: 20,
        },
      },
    }
    const tool = { name: 'device.demo', title: '设备演示', kind: 'business.command', ui: { card: 'device' }, inputSchema: rawSchema }
    const first = projectCapabilitiesCatalog([tool])
    const second = projectCapabilitiesCatalog([tool])
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.tools)).toBe(true)
    expect(Object.isFrozen(first.tools[0])).toBe(true)
    expect(Object.isFrozen(first.tools[0]?.ui)).toBe(true)
    const schema = first.tools[0]?.inputSchema as Record<string, unknown>
    expect(schema).not.toBe(rawSchema)
    expect(Object.isFrozen(schema)).toBe(true)
    const properties = schema.properties as Record<string, Record<string, unknown>>
    expect(Object.isFrozen(properties)).toBe(true)
    expect(Object.isFrozen(properties.type)).toBe(true)
    expect(Object.isFrozen(properties.type?.enum)).toBe(true)
    expect(Object.isFrozen(properties.type?.enumLabels)).toBe(true)
    expect(Object.getPrototypeOf(properties.type?.enumLabels)).toBeNull()
    expect(properties.type?.enumLabels).toEqual({ '1': '流量计', '2': '水质监测仪' })
    expect(Object.hasOwn(properties.type as Record<string, unknown>, 'secret')).toBe(false)
    expect(Object.hasOwn(properties.type as Record<string, unknown>, 'maxLength')).toBe(false)
    expect(JSON.stringify(first)).not.toContain('"secret"')
    expect(JSON.stringify(first)).not.toContain('"maxLength"')
    expect((rawSchema.properties.type as Record<string, unknown>).secret).toBe(true)
    expect((rawSchema.properties.type as Record<string, unknown>).maxLength).toBe(20)

    const cyclic: Record<string, unknown> = { type: 'object' }
    cyclic.properties = cyclic
    const cyclicOut = projectCapabilitiesCatalog([{ name: 'cyclic', title: '循环', kind: 'business.query', inputSchema: cyclic }])
    expect(cyclicOut.tools[0]?.inputSchema).toEqual({})
    const nonObject = projectCapabilitiesCatalog([{ name: 'weird', title: '异常', kind: 'business.query', inputSchema: ['not', 'object'] }])
    expect(nonObject.tools[0]?.inputSchema).toEqual({})
  })

  it('drops enumLabels as whole fields under the 6 KiB budget deterministically without truncating enum or required', () => {
    const properties: Record<string, unknown> = {}
    for (let index = 0; index < 30; index += 1) {
      properties[`f${String(index).padStart(2, '0')}`] = {
        type: 'integer',
        enum: [1, 2, 3],
        enumLabels: { '1': 'x'.repeat(64), '2': 'y'.repeat(64), '3': 'z'.repeat(64) },
        description: 'desc',
      }
    }
    const rawSchema = { type: 'object', properties, required: ['f00', 'f29'], additionalProperties: false }
    expect(Buffer.byteLength(JSON.stringify({ type: 'object', properties, required: ['f00', 'f01'] }), 'utf8')).toBeGreaterThan(INPUT_SCHEMA_MAX_BYTES)
    const first = projectPublicInputSchema(rawSchema)
    const second = projectPublicInputSchema(rawSchema)
    expect(first.truncated).toBe(true)
    expect(first.bytes).toBeLessThanOrEqual(INPUT_SCHEMA_MAX_BYTES)
    expect(JSON.stringify(first.schema)).toBe(JSON.stringify(second.schema))
    expect(first.bytes).toBe(Buffer.byteLength(JSON.stringify(first.schema), 'utf8'))
    expect(first.schema.required).toEqual(['f00', 'f29'])
    expect(first.schema.additionalProperties).toBe(false)
    const outProperties = first.schema.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(outProperties)).toEqual(Object.keys(properties))
    const kept = Object.keys(outProperties).filter((name) => Object.hasOwn(outProperties[name] as object, 'enumLabels'))
    const dropped = Object.keys(outProperties).filter((name) => !Object.hasOwn(outProperties[name] as object, 'enumLabels'))
    expect(kept.length).toBeGreaterThan(0)
    expect(dropped.length).toBeGreaterThan(0)
    expect(kept).toEqual(Object.keys(outProperties).slice(0, kept.length))
    for (const name of kept) {
      expect(outProperties[name]?.enumLabels).toEqual({ '1': 'x'.repeat(64), '2': 'y'.repeat(64), '3': 'z'.repeat(64) })
    }
    for (const field of Object.values(outProperties)) {
      expect(field.enum).toEqual([1, 2, 3])
      if (Object.hasOwn(field, 'description')) expect(field.description).toBe('desc')
      expect(field.type).toBe('integer')
    }
    const n14 = projectCapabilitiesCatalog([{ name: 'budget.tool', title: '预算', kind: 'business.query', inputSchema: rawSchema }])
    const n14Schema = n14.tools[0]?.inputSchema as Record<string, unknown>
    expect(Buffer.byteLength(JSON.stringify(n14Schema), 'utf8')).toBeLessThanOrEqual(INPUT_SCHEMA_MAX_BYTES)
    expect(JSON.stringify(n14Schema)).toBe(JSON.stringify(first.schema))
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

  it('aligns buildInputWaitForm and sanitizeWaitForm field schemas with N14 byte-for-byte', () => {
    const rawSchema = {
      type: 'object',
      description: 'root desc',
      required: ['type', 'state', 'code', 'nested'],
      additionalProperties: false,
      properties: {
        type: {
          type: 'integer',
          enum: [1, 2, 3],
          enumLabels: { '1': '流量计', '2': '', '3': '水泵' },
          description: '设备类型',
          maxLength: 9,
          secret: true,
        },
        state: { type: 'integer', enum: [0, 1], enumLabels: { '0': '关闭', '1': '开启' }, description: '设备状态' },
        code: { type: 'string', description: '设备编号', minLength: 1 },
        nested: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['a', 'b'], enumLabels: { a: '甲', b: '乙' }, description: '类别' },
          },
          required: ['kind'],
        },
      },
    }
    const manifest = { inputSchema: rawSchema } as unknown as ToolManifest
    const missing = ['type', 'state', 'code', 'nested.kind']
    const rawForm = buildInputWaitForm(manifest, missing)
    const sanitized = sanitizeWaitForm(rawForm)
    const n14 = projectCapabilitiesCatalog([{ name: 'device.demo', title: '设备演示', kind: 'business.command', inputSchema: rawSchema }])
    const n14Schema = n14.tools[0]?.inputSchema as Record<string, unknown>
    for (const field of sanitized.fields) {
      const n14Field = fieldAtPath(n14Schema, field.path)
      expect(JSON.stringify(field.schema)).toBe(JSON.stringify(n14Field))
      expect(rawForm.fields.find((candidate) => candidate.path === field.path)?.schema).toEqual(field.schema)
    }
    const typeSchema = sanitized.fields.find((field) => field.path === 'type')?.schema as Record<string, unknown>
    expect(typeSchema.enumLabels).toEqual({ '1': '流量计', '3': '水泵' })
    expect(Object.hasOwn(typeSchema, 'secret')).toBe(false)
    expect(Object.hasOwn(typeSchema, 'maxLength')).toBe(false)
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

  realCapsetTest('real capset-water HTTP N14 serves safe canary enum labels while coordinator model context leaks none', async () => {
    const loaded = await loadCapset({ dir: CAPSET_WATER_DIR, schemas: loadSchemas() })
    const rawAdd = loaded.registry.get('device.add')
    expect(rawAdd).toBeDefined()
    const addProps = (rawAdd?.manifest.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties
    const listProps = (loaded.registry.get('device.list')?.manifest.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties
    const addTypeLabels = {
      '1': '流量计-CANARY-1',
      '2': '水质监测仪-CANARY-2',
      '4': '水泵-CANARY-4',
      '5': '合盛A0+020阀井边缘终端机-CANARY-5',
      '6': '压力音频监测RTU-CANARY-6',
    }
    const addStateLabels = { '0': '关闭-CANARY-0', '1': '开启-CANARY-1' }
    addProps.type.enumLabels = { ...addTypeLabels }
    addProps.state.enumLabels = { ...addStateLabels }
    listProps.type.enumLabels = { ...addTypeLabels }
    listProps.state.enumLabels = { ...addStateLabels }

    const path = tempDbPath('v41-enum-labels')
    const store = openRuntimeStore(path)
    store.createConversation(ACTOR, { id: 'conv_enum_real', title: '枚举标签会话', createdAt: T0 })
    const { streamFn, contexts } = scriptedStream([
      toolCallStep([{ id: 'call_enum_add', name: 'device.add', arguments: { sn: 'SN-ENUM-1' } }]),
      textStep('请补充设备类型、状态与名称。'),
    ])
    const backendServer = createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      const respond = (payload: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }
      if (request.method === 'POST' && pathname === '/device/add') {
        request.resume()
        request.on('end', () => respond({ error: 0, errMsg: '', result: null }))
        return
      }
      if (request.method === 'GET' && pathname === '/device') {
        respond({
          error: 0,
          result: {
            list: [{ id: 1, sn: 'SN-ENUM-1', type: 1, state: 1, description: '枚举标签测试设备' }],
            pagination: { total: 1 },
          },
        })
        return
      }
      request.resume()
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 1, errMsg: 'not found' }))
    })
    await new Promise<void>((resolveListen) => backendServer.listen(0, '127.0.0.1', resolveListen))
    const backendAddress = backendServer.address()
    if (backendAddress === null || typeof backendAddress === 'string') {
      backendServer.close()
      throw new Error('enum test backend server did not expose a TCP address')
    }
    const backendBaseUrl = `http://127.0.0.1:${backendAddress.port}`
    const composed = await compose({
      settings: readSettings({
        ...baseEnv,
        BACKEND_BASE_URL: backendBaseUrl,
        CAPSET_DIR: CAPSET_WATER_DIR,
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_CONFIRMATION_SECRET: 'enum-test-confirmation-secret',
        LODESTAR_DB_PATH: path,
      }).settings,
      capset: loaded as LoadedCapset,
      store,
      runtime: { streamFn, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
    const runId = 'run_enum_real'
    try {
      const response = await fetch(`${base}/capabilities`, { headers: { authorization: 'Bearer enum-test-token' } })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      const rawText = await response.text()
      const catalog = JSON.parse(rawText) as {
        tools: Array<{ name: string; title: string; kind: string; ui?: unknown; inputSchema?: Record<string, unknown> }>
      }
      expect(catalog.tools).toHaveLength(40)
      expect(keysOf(catalog)).toEqual(['tools'])
      for (const tool of catalog.tools) {
        for (const key of Object.keys(tool)) expect(['name', 'title', 'kind', 'ui', 'inputSchema'].includes(key)).toBe(true)
        expect(tool.inputSchema).toBeDefined()
        const schema = tool.inputSchema as Record<string, unknown>
        assertOnlyViewKeys(schema)
        expect(Buffer.byteLength(JSON.stringify(schema), 'utf8')).toBeLessThanOrEqual(INPUT_SCHEMA_MAX_BYTES)
      }
      const deviceAdd = catalog.tools.find((tool) => tool.name === 'device.add')
      const deviceList = catalog.tools.find((tool) => tool.name === 'device.list')
      expect(deviceAdd).toBeDefined()
      expect(deviceList).toBeDefined()
      for (const tool of [deviceAdd, deviceList]) {
        const schema = tool?.inputSchema as Record<string, unknown>
        const properties = schema.properties as Record<string, Record<string, unknown>>
        expect(properties.type?.enum).toEqual([1, 2, 4, 5, 6])
        expect(properties.type?.enumLabels).toEqual(addTypeLabels)
        expect(properties.state?.enum).toEqual([0, 1])
        expect(properties.state?.enumLabels).toEqual(addStateLabels)
        expect(Object.keys(properties.type?.enumLabels as Record<string, string>)).toEqual(['1', '2', '4', '5', '6'])
      }
      expect(rawText).not.toContain('"withheld"')
      expect(rawText).not.toContain('"diagnostics"')
      expect(rawText).not.toContain('"secret"')
      expect(rawText).not.toContain('"minLength"')
      expect(rawText).not.toContain('"maxLength"')

      const submitted = composed.coordinator.submit({
        idempotencyKey: 'enum-real-key',
        identity: IDENTITY,
        conversationId: 'conv_enum_real',
        text: '新增设备 SN-ENUM-1。',
        runId,
      })
      type RealWait = {
        id: string
        operationId: string
        kind: string
        status: string
        inputVersion: number
        form?: { missing: string[]; fields: Array<{ path: string; schema: Record<string, unknown> }> }
      }
      const waitList = async (): Promise<RealWait[]> => {
        const response = await fetch(`${base}/runs/${runId}/waits`, {
          headers: { authorization: 'Bearer enum-test-token' },
        })
        expect(response.status).toBe(200)
        return ((await response.json()) as { waits: RealWait[] }).waits
      }
      const inputWait = await waitFor(
        async () => (await waitList()).find((candidate) => candidate.kind === 'input' && candidate.status === 'open'),
        10000,
        'enum real input wait'
      )
      expect([...(inputWait.form?.missing ?? [])].sort()).toEqual(['description', 'state', 'type'])
      const inputResponse = await fetch(`${base}/runs/${runId}/waits/${inputWait.id}/input`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer enum-test-token',
          'content-type': 'application/json',
          'idempotency-key': inputWait.operationId,
        },
        body: JSON.stringify({
          inputVersion: inputWait.inputVersion,
          values: { type: 1, state: 1, description: '枚举标签测试设备' },
        }),
      })
      expect(inputResponse.status).toBe(201)
      const approvalWait = await waitFor(
        async () => (await waitList()).find((candidate) => candidate.kind === 'approval' && candidate.status === 'open'),
        10000,
        'enum real approval wait'
      )
      const decisionResponse = await fetch(`${base}/runs/${runId}/waits/${approvalWait.id}/decision`, {
        method: 'POST',
        headers: { authorization: 'Bearer enum-test-token', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(decisionResponse.status).toBe(201)
      const terminal = await submitted.completed
      expect(terminal.status).toBe('completed')

      expect(contexts.length).toBeGreaterThanOrEqual(2)
      for (const context of contexts) {
        const text = JSON.stringify(context)
        expect(text).not.toContain('enumLabels')
        expect(text).not.toContain('-CANARY-')
      }
      const firstContext = contexts[0] as {
        messages?: Array<{ role?: string; toolsAdded?: Array<{ name?: string; parameters?: Record<string, unknown> }> }>
      }
      const modelTools = firstContext.messages?.find((message) => message.role === 'system')?.toolsAdded
      expect(modelTools?.length).toBe(40)
      const modelAdd = modelTools?.find((tool) => tool.name === 'device.add')
      expect(modelAdd).toBeDefined()
      const modelAddParameters = modelAdd?.parameters as Record<string, unknown>
      expect(modelAddParameters.properties).toBeDefined()
      expect(JSON.stringify(modelAddParameters)).not.toContain('enumLabels')
      const modelType = (modelAddParameters.properties as Record<string, Record<string, unknown>>).type
      expect(modelType?.enum).toEqual([1, 2, 4, 5, 6])
      expect(modelType?.enumLabels).toBeUndefined()

      // 同一份真实 device.add/list manifest 经 wait.form builder + store sanitizer 后，与 N14 逐字节一致。
      const addSchema = deviceAdd?.inputSchema as Record<string, unknown>
      const listSchema = deviceList?.inputSchema as Record<string, unknown>
      const addForm = sanitizeWaitForm(buildInputWaitForm(rawAdd?.manifest as ToolManifest, ['type', 'state', 'description']))
      for (const field of addForm.fields) {
        expect(JSON.stringify(field.schema)).toBe(JSON.stringify(fieldAtPath(addSchema, field.path)))
      }
      const listForm = sanitizeWaitForm(buildInputWaitForm(loaded.registry.get('device.list')?.manifest as ToolManifest, ['type', 'state']))
      for (const field of listForm.fields) {
        expect(JSON.stringify(field.schema)).toBe(JSON.stringify(fieldAtPath(listSchema, field.path)))
      }
      expect((rawAdd?.manifest.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties.type.enumLabels).toEqual(addTypeLabels)
    } finally {
      await composed.coordinator.close()
      await composed.app.close()
      await new Promise<void>((resolveClose) => backendServer.close(() => resolveClose()))
      store.close()
    }
  })

  realCapsetTest('real device.add manifest wait.form over HTTP matches N14 field schemas byte-for-byte', async () => {
    const loaded = await loadCapset({ dir: CAPSET_WATER_DIR, schemas: loadSchemas() })
    const rawAdd = loaded.registry.get('device.add')
    expect(rawAdd).toBeDefined()
    const manifest = JSON.parse(JSON.stringify(rawAdd?.manifest)) as ToolManifest
    const properties = (manifest.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties
    const canaryTypeLabels = {
      '1': '流量计-CANARY-1',
      '2': '水质监测仪-CANARY-2',
      '4': '水泵-CANARY-4',
      '5': '合盛A0+020阀井边缘终端机-CANARY-5',
      '6': '压力音频监测RTU-CANARY-6',
    }
    const canaryStateLabels = { '0': '关闭-CANARY-0', '1': '开启-CANARY-1' }
    properties.type.enumLabels = { ...canaryTypeLabels }
    properties.state.enumLabels = { ...canaryStateLabels }
    const waitingTool = {
      manifest,
      binding: rawAdd?.binding as Binding,
      validateInput: (args: Record<string, unknown>) => {
        const missing = ['sn', 'type', 'state', 'description'].filter((name) => !Object.hasOwn(args, name))
        return missing.length > 0 ? { ok: false, errors: [], missing } : { ok: true }
      },
    }
    const path = tempDbPath('v41-enum-labels-wait')
    const store = openRuntimeStore(path)
    store.createConversation(ACTOR, { id: 'conv_enum_wait', title: '枚举等待表单', createdAt: T0 })
    const { streamFn, contexts } = scriptedStream([toolCallStep([{ id: 'call_enum_wait', name: 'device.add', arguments: { sn: 'SN-ENUM-1' } }])])
    const composed = await compose({
      settings: readSettings({
        ...baseEnv,
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_CONFIRMATION_SECRET: 'enum-test-confirmation-secret',
        LODESTAR_DB_PATH: path,
      } as EnvSource).settings,
      capset: fakeCapsetFor([waitingTool]),
      store,
      runtime: { streamFn, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
    const runId = 'run_enum_wait'
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'enum-wait-key',
        identity: IDENTITY,
        conversationId: 'conv_enum_wait',
        text: '新增设备 SN-ENUM-1。',
        runId,
      })
      type WaitList = {
        lastEventSeq: number
        waits: Array<{
          id: string
          kind: string
          status: string
          form?: { missing: string[]; fields: Array<{ path: string; schema: Record<string, unknown> }> }
        }>
      }
      const wait = await waitFor(
        async () => {
          const res = await fetch(`${base}/runs/${runId}/waits`, { headers: { authorization: 'Bearer enum-test-token' } })
          if (res.status !== 200) return undefined
          const body = (await res.json()) as WaitList
          return body.waits.find((candidate) => candidate.kind === 'input' && candidate.status === 'open')
        },
        10000,
        'wait form input wait'
      )
      expect(wait.form).toBeDefined()
      expect([...(wait.form?.missing ?? [])].sort()).toEqual(['description', 'state', 'type'])
      const capResponse = await fetch(`${base}/capabilities`, { headers: { authorization: 'Bearer enum-test-token' } })
      expect(capResponse.status).toBe(200)
      const catalog = (await capResponse.json()) as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }
      expect(catalog.tools).toHaveLength(1)
      const n14Schema = catalog.tools[0]?.inputSchema as Record<string, unknown>
      for (const field of wait.form?.fields ?? []) {
        const n14Field = fieldAtPath(n14Schema, field.path)
        expect(JSON.stringify(field.schema)).toBe(JSON.stringify(n14Field))
      }
      expect(contexts[0] && JSON.stringify(contexts[0])).not.toContain('enumLabels')
      expect(contexts[0] && JSON.stringify(contexts[0])).not.toContain('-CANARY-')
      const cancel = await fetch(`${base}/runs/${runId}/cancel`, {
        method: 'POST',
        headers: { authorization: 'Bearer enum-test-token', 'content-type': 'application/json' },
        body: '{}',
      })
      expect(cancel.ok).toBe(true)
      const terminal = await submitted.completed
      expect(terminal.status).toBe('cancelled')
    } finally {
      await composed.coordinator.close()
      await composed.app.close()
      store.close()
    }
  })
})
