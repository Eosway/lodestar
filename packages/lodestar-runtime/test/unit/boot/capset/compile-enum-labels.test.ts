import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, type CapsetFiles } from '../../../../src/index.js'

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

const manifest = {
  name: 'water-alarm',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
}

const queryBinding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

const files = (patch: Partial<CapsetFiles> = {}): CapsetFiles => ({
  manifest,
  tools: { 'alarm.query.json': queryTool },
  bindings: { 'alarm.query.json': queryBinding },
  ...patch,
})

const enumLabelsFailure = (inputSchema: Record<string, unknown>): CapsetLoadError => {
  try {
    compileCapset(files({ tools: { 'alarm.query.json': { ...queryTool, inputSchema } } }), schemas)
  } catch (error) {
    if (error instanceof CapsetLoadError) return error
    throw error
  }
  throw new Error('expected enumLabels validation to reject the tool')
}

describe('compileCapset', () => {
  it('accepts valid enumLabels on string, number, boolean and nested schema nodes without dropping them', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'done'], enumLabels: { pending: '待处理', done: '已完成' } },
        count: { type: 'integer', enum: [1, 2], enumLabels: { '1': '一', '2': '二' } },
        enabled: { type: 'boolean', enum: [true, false], enumLabels: { true: '是', false: '否' } },
        nested: {
          type: 'object',
          properties: { level: { type: 'string', enum: ['low'], enumLabels: { low: '😀'.repeat(64) } } },
        },
        list: { type: 'array', items: { type: 'string', enum: ['a'], enumLabels: { a: '甲' } } },
      },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': { ...queryTool, inputSchema } } }), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query'])
    expect(capset.registry.get('alarm.query')?.manifest.inputSchema).toEqual(inputSchema)
  })

  it('rejects non-plain enumLabels containers at load time', () => {
    for (const bad of [[], 'label', null, true, 1]) {
      const inputSchema = { type: 'object', properties: { status: { type: 'string', enum: ['pending'], enumLabels: bad } } }
      const error = enumLabelsFailure(inputSchema)
      expect(error.issues).toHaveLength(1)
      expect(error.issues[0]).toMatchObject({
        file: 'tools/alarm.query.json',
        path: '/inputSchema/properties/status/enumLabels',
      })
      expect(error.issues[0]?.message).toContain('alarm.query')
      expect(error.issues[0]?.message).toContain('business.query')
      expect(error.issues[0]?.message).toContain('普通对象')
    }
  })

  it('rejects enumLabels when the field has no enum array', () => {
    const inputSchema = {
      type: 'object',
      properties: { status: { type: 'string', enumLabels: { pending: '待处理' } } },
    }
    const error = enumLabelsFailure(inputSchema)
    expect(error.issues).toHaveLength(1)
    expect(error.issues[0]).toMatchObject({
      file: 'tools/alarm.query.json',
      path: '/inputSchema/properties/status/enumLabels',
    })
    expect(error.issues[0]?.message).toContain('声明了 enum')
  })

  it('rejects enumLabels keys outside the canonical scalar enum values', () => {
    const cases: readonly { enumValues: readonly unknown[]; labels: Record<string, unknown>; key: string }[] = [
      { enumValues: ['pending', 'done'], labels: { pending: '待处理', ghost: '幽灵' }, key: 'ghost' },
      { enumValues: [{ code: 'pending' }, ['x'], null], labels: { '[object Object]': '对象' }, key: '[object Object]' },
      { enumValues: [1, 2], labels: { '01': '一' }, key: '01' },
    ]
    for (const { enumValues, labels, key } of cases) {
      const inputSchema = { type: 'object', properties: { status: { type: 'string', enum: enumValues, enumLabels: labels } } }
      const error = enumLabelsFailure(inputSchema)
      expect(error.issues).toHaveLength(1)
      expect(error.issues[0]).toMatchObject({
        file: 'tools/alarm.query.json',
        path: `/inputSchema/properties/status/enumLabels/${key}`,
      })
      expect(error.issues[0]?.message).toContain('规范字符串')
    }
  })

  it('rejects prototype-sensitive enumLabels keys even when the enum contains that string', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const labels = JSON.parse(`{"${key}":"待处理"}`) as Record<string, unknown>
      const inputSchema = { type: 'object', properties: { status: { type: 'string', enum: [key], enumLabels: labels } } }
      const error = enumLabelsFailure(inputSchema)
      expect(error.issues).toHaveLength(1)
      expect(error.issues[0]).toMatchObject({
        file: 'tools/alarm.query.json',
        path: `/inputSchema/properties/status/enumLabels/${key}`,
      })
      expect(error.issues[0]?.message).toContain('原型敏感键')
    }
  })

  it('rejects non-string enumLabels values', () => {
    for (const bad of [1, true, null, {}, ['标签']]) {
      const inputSchema = { type: 'object', properties: { status: { type: 'string', enum: ['pending'], enumLabels: { pending: bad } } } }
      const error = enumLabelsFailure(inputSchema)
      expect(error.issues).toHaveLength(1)
      expect(error.issues[0]).toMatchObject({
        file: 'tools/alarm.query.json',
        path: '/inputSchema/properties/status/enumLabels/pending',
      })
      expect(error.issues[0]?.message).toContain('必须是字符串')
    }
  })

  it('rejects empty, whitespace-only or overlong enumLabels values by code point', () => {
    for (const bad of ['', ' ', '   ', '\t', 'a'.repeat(65), '😀'.repeat(65)]) {
      const inputSchema = { type: 'object', properties: { status: { type: 'string', enum: ['pending'], enumLabels: { pending: bad } } } }
      const error = enumLabelsFailure(inputSchema)
      expect(error.issues).toHaveLength(1)
      expect(error.issues[0]).toMatchObject({
        file: 'tools/alarm.query.json',
        path: '/inputSchema/properties/status/enumLabels/pending',
      })
      expect(error.issues[0]?.message).toContain('非空纯文本')
    }
  })

  it('rejects control, bidi, zero-width and newline characters inside enumLabels values', () => {
    for (const forbidden of [
      '\n',
      '\r',
      '\u0007',
      '\u007f',
      '\u009f',
      '\u00ad',
      '\u061c',
      '\u200b',
      '\u200e',
      '\u2028',
      '\u202e',
      '\u2066',
      '\ufeff',
      '\ufe0f',
      '\u{e0001}',
    ]) {
      const inputSchema = {
        type: 'object',
        properties: { status: { type: 'string', enum: ['pending'], enumLabels: { pending: `待${forbidden}处理` } } },
      }
      const error = enumLabelsFailure(inputSchema)
      expect(error.issues).toHaveLength(1)
      expect(error.issues[0]).toMatchObject({
        file: 'tools/alarm.query.json',
        path: '/inputSchema/properties/status/enumLabels/pending',
      })
      expect(error.issues[0]?.message).toContain('非空纯文本')
    }
  })

  it('validates enumLabels on nested properties, array items and combinators with JSON Pointer paths', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        outer: {
          type: 'object',
          properties: {
            inner: { type: 'string', enum: ['x'], enumLabels: { x: '好', y: '未知' } },
          },
        },
        list: {
          type: 'array',
          items: { type: 'string', enum: ['a'], enumLabels: { a: '\u200b' } },
        },
        choice: {
          anyOf: [
            { type: 'string', enum: ['a'], enumLabels: { a: '甲' } },
            { type: 'string', enum: ['b'], enumLabels: { b: '' } },
          ],
        },
      },
    }

    const error = enumLabelsFailure(inputSchema)
    expect(error.issues.map((issue) => issue.path)).toEqual([
      '/inputSchema/properties/outer/properties/inner/enumLabels/y',
      '/inputSchema/properties/list/items/enumLabels/a',
      '/inputSchema/properties/choice/anyOf/1/enumLabels/b',
    ])
    expect(error.issues.every((issue) => issue.file === 'tools/alarm.query.json')).toBe(true)
  })
})
