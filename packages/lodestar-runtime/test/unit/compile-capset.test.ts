import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, compileIndex, type CapsetFiles, type CompiledLeaf } from '../../src/index.js'
import { schemas } from '../support/unit/schemas.js'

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
const closeBinding = {
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close', successWhen: { path: '$.code', equals: 0 } },
}

const manifest = {
  name: 'water-alarm',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
}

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
  it('compiles a valid capset into a registry', () => {
    const capset = compileCapset(files(), schemas)

    expect(capset.manifest.name).toBe('water-alarm')
    expect(capset.registry.names()).toEqual(['alarm.query'])
    expect(capset.diagnostics).toEqual([])
  })

  it('rejects a C1 write tool in the schema and points at the offending file', () => {
    const bad = { ...closeTool, granularity: 'C1' }

    expect(() => compileCapset(files({ tools: { 'alarm.close.json': bad }, bindings: { 'alarm.close.json': closeBinding } }), schemas)).toThrow(CapsetLoadError)

    try {
      compileCapset(files({ tools: { 'alarm.close.json': bad }, bindings: { 'alarm.close.json': closeBinding } }), schemas)
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues[0].file).toBe('tools/alarm.close.json')
      expect(issues.length).toBeGreaterThan(0)
    }
  })

  it('fails when a tool has no binding of the same name', () => {
    expect(() => compileCapset(files({ bindings: {} }), schemas)).toThrow(CapsetLoadError)
  })

  it('fails when a binding points at a tool that does not exist', () => {
    expect(() =>
      compileCapset(files({ bindings: { 'ghost.json': { tool: 'ghost.tool', request: { type: 'http', method: 'GET', path: '/x' } } } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('tools listed under capabilities.missing are not registered and need no binding', () => {
    const capset = compileCapset(
      files({
        manifest: {
          ...manifest,
          capabilities: {
            supported: [],
            missing: [{ tool: 'alarm.close', reason: '无专用关闭接口', resolution: 'not_exposed', blocker: 'backend' }],
          },
        },
        tools: { 'alarm.close.json': closeTool },
        bindings: {},
      }),
      schemas
    )

    expect(capset.registry.names()).toEqual([])
    expect(capset.diagnostics).toEqual([{ kind: 'missing', tool: 'alarm.close', reason: '无专用关闭接口' }])
  })

  it('rejects a tool that is not declared under capabilities', () => {
    const badManifest = { ...manifest, capabilities: { supported: [] } }

    expect(() => compileCapset(files({ manifest: badManifest }), schemas)).toThrow(CapsetLoadError)
  })

  it('rejects the same binding name appearing in two files', () => {
    const bindings = { 'a.json': queryBinding, 'b.json': queryBinding }

    expect(() => compileCapset(files({ bindings }), schemas)).toThrow(CapsetLoadError)
  })

  it('read tools cannot bind PUT/PATCH/DELETE', () => {
    const badBinding = { ...queryBinding, request: { ...queryBinding.request, method: 'DELETE' } }

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': badBinding } }), schemas)).toThrow(CapsetLoadError)
  })

  it('write kinds cannot use GET', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    const badBinding = { ...closeBinding, request: { ...closeBinding.request, method: 'GET' } }

    expect(() =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': badBinding } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('loading fails when a write tool has no verify, and successWhen does not substitute', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    // closeBinding 自带 successWhen：旧规则下能过，新规则必须拦下——「回 0 就当成功」不是后置核验。
    const attempt = () =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': closeBinding } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      expect((error as CapsetLoadError).issues).toEqual([
        {
          file: 'bindings/alarm.close.json',
          path: '/bindings/alarm.close/verify',
          message: '写类工具必须声明后置核验 verify：alarm.close',
        },
      ])
    }
  })

  it('read tools are not required to declare verify', () => {
    // queryBinding 没有 verify：写类才必需，读类不误伤。
    const capset = compileCapset(files(), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query'])
  })

  it('a verify declared on a read tool is validated the same way, and deferred when its target is not visible in the member', () => {
    const badBinding = {
      ...queryBinding,
      verify: { tool: 'ghost.query', args: {}, expect: { path: '$.ok', equals: true } },
    }
    const capset = compileCapset(files({ bindings: { 'alarm.query.json': badBinding } }), schemas)

    expect(capset.pendingVerifies).toEqual([{ tool: 'alarm.query', target: 'ghost.query', file: 'bindings/alarm.query.json' }])
  })

  it('builds an input validator from inputSchema', () => {
    const constrained = {
      ...queryTool,
      inputSchema: { type: 'object', required: ['station'], properties: { station: { type: 'string' } } },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': constrained } }), schemas)
    const validate = capset.registry.get('alarm.query')?.validateInput

    expect(validate?.({ station: 'phase-1' })).toEqual({ ok: true })
    expect(validate?.({})).toEqual({
      ok: false,
      errors: [],
      missing: ['station'],
    })
  })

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

  it('startup fails when inputSchema cannot be compiled', () => {
    const broken = { ...queryTool, inputSchema: { type: 'nonsense' } }

    expect(() => compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas)).toThrow(CapsetLoadError)
  })

  it('builds an output validator from outputSchema and attaches it to the registry entry once', () => {
    const constrained = {
      ...queryTool,
      outputSchema: { type: 'object', required: ['items'], properties: { items: { type: 'array' } } },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': constrained } }), schemas)
    const validate = capset.registry.get('alarm.query')?.validateOutput

    expect(validate?.({ items: [] })).toEqual({ ok: true })
    expect(validate?.({})).toEqual({ ok: false, error: "outputSchema / must have required property 'items'" })
    // 同一个函数对象就是缓存下来的编译产物：不是每次调用现编译
    expect(capset.registry.get('alarm.query')?.validateOutput).toBe(validate)
  })

  it('startup fails when outputSchema cannot be compiled, pointing at /outputSchema', () => {
    const broken = { ...queryTool, outputSchema: { type: 'object', required: 'items' } }

    try {
      compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas)
      throw new Error('本应装载失败')
    } catch (error) {
      expect(error).toBeInstanceOf(CapsetLoadError)
      const issue = (error as CapsetLoadError).issues.find((entry) => entry.path === '/outputSchema')
      expect(issue?.message).toContain('outputSchema 无法编译')
    }
  })

  it('extract expressions reuse the core path syntax', () => {
    const build = (extract: Record<string, string>) => ({ ...queryBinding, request: { ...queryBinding.request, extract } })

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: 'result.list' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.1abc' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.a[' }) } }), schemas)).toThrow(CapsetLoadError)

    const ok = compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.result.list', ids: '$.items[*].id' }) } }), schemas)
    expect(ok.registry.names()).toEqual(['alarm.query'])
  })

  it('capset.json without capabilities is rejected', () => {
    const bad = { name: 'x', version: '1.0.0', requiresKernel: '^1.0.0' }

    expect(() => compileCapset(files({ manifest: bad }), schemas)).toThrow(CapsetLoadError)
  })

  describe('dataScope admission at load time', () => {
    const scoped = (patch: Record<string, unknown> = {}) => ({ ...manifest, ...patch })

    // binding 用的路径是 /api/alert/data/list；这里把它声明成 actor，隔离出「端点没表态」这一种缺陷。
    const covered = { accountAlarms: { method: 'GET', path: '/api/alert/data/list', dataScope: 'actor' } }

    const undeclaredManifest = scoped({
      sources: {
        ...covered,
        pipeHistory: { method: 'GET', path: '/api/pipeHistory' },
        deviceTypes: { method: 'GET', path: '/api/dict/types', dataScope: 'global' },
      },
    })

    it('under the off policy an undeclared endpoint still loads and is only named in the inventory', () => {
      const capset = compileCapset(files({ manifest: undeclaredManifest }), schemas)

      expect(capset.dataScopes.endpoints.map((endpoint) => endpoint.name)).toEqual(['accountAlarms', 'pipeHistory', 'deviceTypes'])
      expect(capset.dataScopes.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
      expect(capset.dataScopes.global.map((endpoint) => endpoint.name)).toEqual(['deviceTypes'])
      expect(capset.dataScopes.unsourced).toEqual([])
    })

    it('under require an undeclared endpoint blocks the load and names the source', () => {
      const attempt = () => compileCapset(files({ manifest: undeclaredManifest }), schemas, { dataScopePolicy: 'require' })

      expect(attempt).toThrow(CapsetLoadError)
      try {
        attempt()
      } catch (error) {
        const failure = error as CapsetLoadError
        expect(failure.message).toContain('pipeHistory')
        expect(failure.issues).toEqual([{ file: 'capset.json', path: '/sources/pipeHistory/dataScope', message: expect.stringContaining('pipeHistory') }])
        expect(failure.dataScopes?.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
      }
    })

    it('under require both actor and global are accepted', () => {
      const declared = scoped({
        sources: {
          ...covered,
          dictTypes: { method: 'GET', path: '/api/dict/types', dataScope: 'global' },
        },
      })

      const capset = compileCapset(files({ manifest: declared }), schemas, { dataScopePolicy: 'require' })

      expect(capset.dataScopes.undeclared).toEqual([])
      expect(capset.dataScopes.global.map((endpoint) => endpoint.name)).toEqual(['dictTypes'])
    })

    it('under require a binding path with no declared source blocks the load and the issue points at the binding', () => {
      const attempt = () => compileCapset(files({ manifest }), schemas, { dataScopePolicy: 'require' })

      expect(attempt).toThrow(CapsetLoadError)
      try {
        attempt()
      } catch (error) {
        const failure = error as CapsetLoadError
        expect(failure.message).toContain('alarm.query')
        expect(failure.issues).toEqual([
          {
            file: 'capset.json',
            path: '/bindings/alarm.query/request/path',
            message: '工具 alarm.query 的出站路径 GET /api/alert/data/list 未在 sources 中声明（或该 source 缺 dataScope）',
          },
        ])
      }
    })

    it('a frontend plane tool needs no source: its binding path is a placeholder, not an outbound endpoint', () => {
      // `ui.location` 不出站，`request.path` 只用来让装载器把工具和 binding 对上。
      // 把它算成「未声明的出站端点」，`require` 策略下每个导航工具都会要求一份不存在的 source。
      const navigateTool = { ...queryTool, name: 'alarm.openDetail', kind: 'ui.location', executionPlane: 'frontend', permissions: ['alarm:read'] }
      const navigateBinding = { tool: 'alarm.openDetail', request: { type: 'http', method: 'GET', path: '/ui/location' } }
      const onlyNavigate = {
        manifest: { ...manifest, capabilities: { supported: ['alarm.openDetail'] } },
        tools: { 'alarm.openDetail.json': navigateTool },
        bindings: { 'alarm.openDetail.json': navigateBinding },
      }

      const capset = compileCapset(files(onlyNavigate), schemas, { dataScopePolicy: 'require' })

      expect(capset.registry.names()).toEqual(['alarm.openDetail'])
      expect(capset.dataScopes.unsourced).toEqual([])
      expect(capset.dataScopes.undeclared).toEqual([])
    })

    it('under off a cross-miss is not blocked but is counted in the inventory', () => {
      const capset = compileCapset(files({ manifest }), schemas)

      expect(capset.dataScopes.unsourced).toEqual([{ tools: ['alarm.query'], method: 'GET', path: '/api/alert/data/list' }])
    })

    it('one path used by several tools yields a single issue naming all of them', () => {
      const second = { ...queryTool, name: 'alarm.list' }
      const secondBinding = { tool: 'alarm.list', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

      const failure = (() => {
        try {
          compileCapset(
            files({
              manifest: { ...manifest, sources: { dicts: { method: 'GET', path: '/api/dict/types', dataScope: 'global' } } },
              tools: { 'alarm.query.json': queryTool, 'alarm.list.json': second },
              bindings: { 'alarm.query.json': queryBinding, 'alarm.list.json': secondBinding },
            }),
            schemas,
            { dataScopePolicy: 'require' }
          )
        } catch (error) {
          return error as CapsetLoadError
        }
        throw new Error('预期 require 拦下装载')
      })()

      const pathIssues = failure.issues.filter((issue) => issue.path.includes('/request/path'))
      expect(pathIssues).toHaveLength(1)
      // 只点名第一个工具会让人以为第二个工具已经声明过了。
      expect(pathIssues[0].message).toContain('alarm.query、alarm.list')
      expect(failure.dataScopes?.unsourced).toEqual([{ tools: ['alarm.query', 'alarm.list'], method: 'GET', path: '/api/alert/data/list' }])
      // 与 server 启动日志同一个 `bindingLabel`：两边打印必须逐字相同，否则同一条缺陷会有两个名字。
      expect(failure.reason).toContain('绑定 alarm.query、alarm.list → GET /api/alert/data/list')
    })

    it('declaring GET does not cover POST on the same path: a write endpoint cannot ride on a read endpoint', () => {
      const attempt = () =>
        compileCapset(
          files({
            manifest: { ...manifest, sources: covered },
            bindings: { 'alarm.query.json': { ...queryBinding, request: { ...queryBinding.request, method: 'POST' } } },
          }),
          schemas,
          { dataScopePolicy: 'require' }
        )

      expect(attempt).toThrow(CapsetLoadError)
      try {
        attempt()
      } catch (error) {
        const failure = error as CapsetLoadError
        expect(failure.issues).toEqual([
          {
            file: 'capset.json',
            path: '/bindings/alarm.query/request/path',
            message: '工具 alarm.query 的出站路径 POST /api/alert/data/list 未在 sources 中声明（或该 source 缺 dataScope）',
          },
        ])
        expect(failure.dataScopes?.unsourced).toEqual([{ tools: ['alarm.query'], method: 'POST', path: '/api/alert/data/list' }])
      }
    })

    it('both GET and POST must be declared on the same path before it passes', () => {
      const both = {
        accountAlarms: { method: 'GET', path: '/api/alert/data/list', dataScope: 'actor' },
        accountAlarmsWrite: { method: 'POST', path: '/api/alert/data/list', dataScope: 'actor' },
      }

      const capset = compileCapset(
        files({
          manifest: { ...manifest, sources: both },
          bindings: { 'alarm.query.json': { ...queryBinding, request: { ...queryBinding.request, method: 'POST' } } },
        }),
        schemas,
        { dataScopePolicy: 'require' }
      )

      expect(capset.dataScopes.unsourced).toEqual([])
    })

    it('a placeholder name mismatch reports that templates must match verbatim instead of asking for a new source', () => {
      const templates = {
        manifest: {
          ...manifest,
          sources: {
            deviceTypes: { method: 'GET', path: '/api/dict/types', dataScope: 'global' },
            device: { method: 'GET', path: '/api/device/{id}', dataScope: 'actor' },
          },
        },
        tools: { 'device.get.json': { ...queryTool, name: 'device.get', domain: 'device', title: '查询设备', permissions: ['device:read'] } },
        bindings: {
          'device.get.json': {
            tool: 'device.get',
            request: { type: 'http', method: 'GET', path: '/api/device/{deviceId}', pathParams: { deviceId: '$.deviceId' as const } },
          },
        },
      }

      let failure: CapsetLoadError | undefined
      try {
        compileCapset(templates, schemas, { dataScopePolicy: 'require' })
      } catch (error) {
        failure = error as CapsetLoadError
      }

      expect(failure?.issues).toEqual([
        {
          file: 'capset.json',
          path: '/bindings/device.get/request/path',
          message: '工具 device.get 的出站路径 GET /api/device/{deviceId} 与 sources 里的 device GET /api/device/{id} 只差占位名，模板串必须逐字一致',
        },
      ])
    })
  })
})

describe('symmetry between path placeholders and pathParams', () => {
  const deviceTool = { ...queryTool, name: 'device.get', domain: 'device', title: '查询设备', permissions: ['device:read'] }
  const deviceFiles = (request: Record<string, unknown>): CapsetFiles => ({
    manifest: { ...manifest, capabilities: { supported: ['device.get'] } },
    tools: { 'device.get.json': deviceTool },
    bindings: { 'device.get.json': { tool: 'device.get', request: { type: 'http', method: 'GET', path: '/api/device/{deviceId}', ...request } } },
  })

  it('loads normally when placeholders and pathParams match one to one', () => {
    const capset = compileCapset(deviceFiles({ pathParams: { deviceId: '$.deviceId' } }), schemas)

    expect(capset.registry.names()).toEqual(['device.get'])
  })

  it('fails when a placeholder in path has no value, pointing at pathParams', () => {
    const attempt = () => compileCapset(deviceFiles({}), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      expect((error as CapsetLoadError).issues).toEqual([
        {
          file: 'bindings/device.get.json',
          path: '/bindings/device.get/request/pathParams',
          message: '路径占位 {deviceId} 没有在 pathParams 中给值：device.get',
        },
      ])
    }
  })

  it('fails when pathParams has a key that path does not use', () => {
    const attempt = () => compileCapset(deviceFiles({ pathParams: { deviceId: '$.deviceId', deviceName: '$.name' } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      expect((error as CapsetLoadError).issues).toEqual([
        {
          file: 'bindings/device.get.json',
          path: '/bindings/device.get/request/pathParams',
          message: 'pathParams 里的 deviceName 不是路径占位：device.get',
        },
      ])
    }
  })

  it('placeholder validation is independent of the dataScope policy: it still fails under off', () => {
    expect(() => compileCapset(deviceFiles({ pathParams: { wrong: '$.x' } }), schemas, { dataScopePolicy: 'off' })).toThrow(CapsetLoadError)
  })

  it('pathParams values must use the same expression syntax as query', () => {
    const attempt = () => compileCapset(deviceFiles({ pathParams: { deviceId: 'deviceId' } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues[0].file).toBe('bindings/device.get.json')
      expect(issues[0].path).toContain('/request/pathParams')
    }
  })
})

describe('audit declarations for read tools', () => {
  const readWith = (audit: unknown): CapsetFiles => ({
    manifest,
    tools: { 'alarm.query.json': { ...queryTool, audit } },
    bindings: { 'alarm.query.json': queryBinding },
  })

  it('loading fails when audit omits logInput, pointing at /audit/logInput', () => {
    const attempt = () => compileCapset(readWith({}), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      // 决策 45：`{}` 等于没表态，必须失败；路径要落到缺的那个键上，不是笼统指到 /audit。
      // 工具校验不过会被排除出注册表，后面还会连带报「绑定/能力找不到工具」，这里只钉审计那一条。
      expect((error as CapsetLoadError).issues).toContainEqual({
        file: 'tools/alarm.query.json',
        path: '/audit/logInput',
        message: "must have required property 'logInput'",
      })
    }
  })

  it('logInput: false is a valid declaration: the gate checks that a decision was made, not what it says', () => {
    const capset = compileCapset(readWith({ logInput: false }), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query'])
  })

  it('a non-boolean logInput is still rejected: the declaration must be real', () => {
    expect(() => compileCapset(readWith({ logInput: 'yes' }), schemas)).toThrow(CapsetLoadError)
  })
})

describe('post-write verify targets for write tools', () => {
  const ackTool = { ...closeTool, name: 'alarm.ack', title: '确认报警', permissions: ['alarm:read', 'alarm:ack'] }
  const verifyTo = (tool: string) => ({ tool, args: { ids: '$.ids' }, expect: { path: '$.ok', equals: true } })
  const writeManifest = { ...manifest, capabilities: { supported: ['alarm.query', 'alarm.close', 'alarm.ack'] } }
  /** 两个写类工具都声明了 verify，只把 `alarm.close` 的目标换掉，问题因此能唯一归属。 */
  const writeFiles = (target: string): CapsetFiles => ({
    manifest: writeManifest,
    tools: { 'alarm.query.json': queryTool, 'alarm.close.json': closeTool, 'alarm.ack.json': ackTool },
    bindings: {
      'alarm.query.json': queryBinding,
      'alarm.close.json': { ...closeBinding, verify: verifyTo(target) },
      'alarm.ack.json': { tool: 'alarm.ack', request: { type: 'http', method: 'POST', path: '/api/alert/data/ack' }, verify: verifyTo('alarm.query') },
    },
  })

  it('loads normally when the verify target is a read tool', () => {
    const capset = compileCapset(writeFiles('alarm.query'), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query', 'alarm.close', 'alarm.ack'])
  })

  it('the verify target cannot be a write tool', () => {
    const attempt = () => compileCapset(writeFiles('alarm.ack'), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      expect((error as CapsetLoadError).issues).toEqual([
        {
          file: 'bindings/alarm.close.json',
          path: '/bindings/alarm.close/verify/tool',
          message: '核验工具必须是只读工具：alarm.ack',
        },
      ])
    }
  })

  it('a verify target missing from the member is deferred to the index layer, which checks the merged registry', () => {
    // 单包编译时没有兄弟成员，「找不到」不等于「不存在」，所以这里不报错、只记录。
    const capset = compileCapset(writeFiles('ghost.query'), schemas)

    expect(capset.pendingVerifies).toEqual([{ tool: 'alarm.close', target: 'ghost.query', file: 'bindings/alarm.close.json' }])
  })
})

const pumpTool = { ...queryTool, name: 'pump.query', domain: 'pump', permissions: ['pump:read'] }
const pumpBinding = { tool: 'pump.query', request: { type: 'http', method: 'GET', path: '/api/pump/list' } }
const pumpManifest = { name: 'water-pump', version: '0.2.0', requiresKernel: '>=0.0.0', capabilities: { supported: ['pump.query'] } }

const indexFiles = (members: readonly unknown[], patch: Partial<CapsetFiles> = {}): CapsetFiles => ({
  manifest: { name: 'water', version: '1.0.0', requiresKernel: '>=0.0.0', members },
  tools: {},
  bindings: {},
  ...patch,
})

function memberOf(alarm: CompiledLeaf, pump: CompiledLeaf) {
  return [
    { dir: 'alarm', compiled: alarm },
    { dir: 'pump', compiled: pump },
  ]
}

describe('compileIndex', () => {
  const alarm = () => compileCapset(files(), schemas)
  const pump = () => compileCapset({ manifest: pumpManifest, tools: { 'pump.query.json': pumpTool }, bindings: { 'pump.query.json': pumpBinding } }, schemas)

  it('merging members yields a flat registry that records where each tool came from', () => {
    const index = compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump' }]), memberOf(alarm(), pump()), schemas)

    expect(index.kind).toBe('index')
    expect(index.registry.names()).toEqual(['alarm.query', 'pump.query'])
    expect(index.members.map((member) => [member.dir, member.manifest.name, member.toolCount])).toEqual([
      ['alarm', 'water-alarm', 1],
      ['pump', 'water-pump', 1],
    ])

    const provenance = index.registry.get('pump.query')?.provenance
    expect(provenance).toEqual({ capset: 'water-pump', version: '0.2.0', dir: 'pump' })
  })

  it('a tool name collision between members fails and names both members', () => {
    const duplicated = compileCapset(
      {
        manifest: { ...pumpManifest, capabilities: { supported: ['alarm.query'] }, name: 'water-other' },
        tools: { 'alarm.query.json': queryTool },
        bindings: { 'alarm.query.json': queryBinding },
      },
      schemas
    )

    try {
      compileIndex(
        indexFiles([{ dir: 'alarm' }, { dir: 'other' }]),
        [
          { dir: 'alarm', compiled: alarm() },
          { dir: 'other', compiled: duplicated },
        ],
        schemas
      )
      throw new Error('预期失败')
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toEqual(expect.objectContaining({ source: 'other' }))
      expect(issues[0].message).toContain('alarm 与 other')
    }
  })

  it('duplicate member directory names fail', () => {
    const twin = compileCapset(
      {
        manifest: { ...manifest, name: 'water-alarm', capabilities: { supported: ['alarm.query'] } },
        tools: { 'alarm.query.json': queryTool },
        bindings: { 'alarm.query.json': queryBinding },
      },
      schemas
    )

    expect(() =>
      compileIndex(
        indexFiles([{ dir: 'alarm' }, { dir: 'twin' }]),
        [
          { dir: 'alarm', compiled: alarm() },
          { dir: 'twin', compiled: twin },
        ],
        schemas
      )
    ).toThrow(CapsetLoadError)
  })

  it('an index directory must not contain tools/', () => {
    expect(() => compileIndex(indexFiles([{ dir: 'alarm' }], { tools: { 'x.json': queryTool } }), [{ dir: 'alarm', compiled: alarm() }], schemas)).toThrow(
      CapsetLoadError
    )
  })

  it('a missing optional member degrades to a diagnostic instead of blocking', () => {
    const index = compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump', optional: true }]), [{ dir: 'alarm', compiled: alarm() }], schemas, [
      { dir: 'pump', reason: '读取失败：ENOENT' },
    ])

    expect(index.registry.names()).toEqual(['alarm.query'])
    expect(index.diagnostics).toEqual([{ kind: 'member-missing', source: 'pump', reason: '读取失败：ENOENT' }])
  })

  it('member endpoints merge into one inventory whose labels carry the member directory', () => {
    const alarmWithSource = compileCapset(
      files({ manifest: { ...manifest, sources: { list: { method: 'GET', path: '/api/list', dataScope: 'global' } } } }),
      schemas
    )
    const index = compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump' }]), memberOf(alarmWithSource, pump()), schemas)

    expect(index.dataScopes.global).toEqual([{ name: 'list', method: 'GET', path: '/api/list', member: 'alarm', dataScope: 'global' }])
    expect(index.dataScopes.undeclared).toEqual([])
  })

  it('under require any member with an undeclared endpoint blocks the whole index', () => {
    const alarmWithSource = compileCapset(files({ manifest: { ...manifest, sources: { list: { method: 'GET', path: '/api/list' } } } }), schemas)

    expect(() =>
      compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump' }]), memberOf(alarmWithSource, pump()), schemas, [], {
        dataScopePolicy: 'require',
      })
    ).toThrow(CapsetLoadError)
  })

  it('a member cannot declare members again', () => {
    const nested = { ...manifest, members: [{ dir: 'alarm' }] }

    expect(() => compileCapset(files({ manifest: nested }), schemas)).toThrow(CapsetLoadError)
  })

  describe('verify targets across members', () => {
    const verifyTo = (tool: string) => ({ tool, args: {}, expect: { path: '$.ok', equals: true } })
    const readerTool = { ...queryTool, name: 'lookup.read', domain: 'lookup', permissions: ['lookup:read'] }
    const syncTool = { ...closeTool, name: 'data.sync', domain: 'data', permissions: ['data:read', 'data:sync'] }

    /** `alarm` 成员的写工具把核验指向另一个成员里的工具。 */
    const writerMember = (target: string) =>
      compileCapset(
        {
          manifest: { ...manifest, capabilities: { supported: ['alarm.close'] } },
          tools: { 'alarm.close.json': closeTool },
          bindings: { 'alarm.close.json': { ...closeBinding, verify: verifyTo(target) } },
        },
        schemas
      )

    const dataMember = () =>
      compileCapset(
        {
          manifest: { ...manifest, name: 'water-data', capabilities: { supported: ['data.sync', 'lookup.read'] } },
          tools: { 'data.sync.json': syncTool, 'lookup.read.json': readerTool },
          bindings: {
            'data.sync.json': { tool: 'data.sync', request: { type: 'http', method: 'POST', path: '/api/data/sync' }, verify: verifyTo('lookup.read') },
            'lookup.read.json': { tool: 'lookup.read', request: { type: 'http', method: 'GET', path: '/api/lookup' } },
          },
        },
        schemas
      )

    const indexOf = (target: string) =>
      compileIndex(
        indexFiles([{ dir: 'alarm' }, { dir: 'data' }]),
        [
          { dir: 'alarm', compiled: writerMember(target) },
          { dir: 'data', compiled: dataMember() },
        ],
        schemas
      )

    it('a verify target in a sibling member passes against the merged registry', () => {
      const index = indexOf('lookup.read')

      expect(index.registry.get('alarm.close')?.binding.verify?.tool).toBe('lookup.read')
    })

    it('it fails only when the merged registry still lacks the target, and the issue carries the member origin', () => {
      expect(() => indexOf('ghost.read')).toThrow(CapsetLoadError)
      try {
        indexOf('ghost.read')
      } catch (error) {
        expect((error as CapsetLoadError).issues).toEqual([
          {
            source: 'alarm',
            file: 'bindings/alarm.close.json',
            path: '/bindings/alarm.close/verify/tool',
            message: '核验工具不存在：ghost.read',
          },
        ])
      }
    })

    it('a cross-member target that is a write tool is rejected too', () => {
      expect(() => indexOf('data.sync')).toThrow(CapsetLoadError)
      try {
        indexOf('data.sync')
      } catch (error) {
        expect((error as CapsetLoadError).issues).toEqual([
          {
            source: 'alarm',
            file: 'bindings/alarm.close.json',
            path: '/bindings/alarm.close/verify/tool',
            message: '核验工具必须是只读工具：data.sync',
          },
        ])
      }
    })

    it('when the target may live in an absent optional member, the message states that the member is effectively required', () => {
      const attempt = () =>
        compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump', optional: true }]), [{ dir: 'alarm', compiled: writerMember('pump.read') }], schemas, [
          { dir: 'pump', reason: '读取失败：ENOENT' },
        ])

      expect(attempt).toThrow(CapsetLoadError)
      try {
        attempt()
      } catch (error) {
        const [issue] = (error as CapsetLoadError).issues
        expect(issue.message).toContain('pump.read')
        expect(issue.message).toContain('pump')
        expect(issue.message).toContain('因为核验依赖，它事实上是必需的')
      }
    })
  })
})

describe('ui.chart paths', () => {
  const withChart = (chart: unknown): Record<string, unknown> => ({ ...queryTool, ui: { chart } })

  it('loads a chart whose x and y paths parse, and keeps the hint on the compiled manifest', () => {
    const chart = { kind: 'line', x: '$.at', series: [{ name: '压力', y: '$.value' }] }
    const capset = compileCapset(files({ tools: { 'alarm.query.json': withChart(chart) } }), schemas)

    expect(capset.registry.get('alarm.query')?.manifest.ui).toEqual({ chart })
  })

  it('rejects an x path the renderer could never resolve, pointing at /ui/chart/x', () => {
    const attempt = () =>
      compileCapset(files({ tools: { 'alarm.query.json': withChart({ kind: 'line', x: 'at', series: [{ name: '压力', y: '$.value' }] }) } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ file: 'tools/alarm.query.json', path: '/ui/chart/x' })
      expect(issues[0]?.message).toContain('ui.chart.x')
      expect(issues[0]?.message).toContain('必须以 $ 开头')
    }
  })

  it('rejects a series y path and names the index, so a chart with eight series is still locatable', () => {
    const attempt = () =>
      compileCapset(
        files({
          tools: {
            'alarm.query.json': withChart({
              kind: 'line',
              x: '$.at',
              series: [
                { name: '压力', y: '$.pressure' },
                { name: '流量', y: '$.flow[0].value' },
              ],
            }),
          },
        }),
        schemas
      )

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ path: '/ui/chart/series/1/y' })
      expect(issues[0]?.message).toContain('ui.chart.series[1].y')
    }
  })

  it('rejects a kind that is not one of the four supported shapes, naming the allowed ones', () => {
    const attempt = () =>
      compileCapset(files({ tools: { 'alarm.query.json': withChart({ kind: 'radar', x: '$.at', series: [{ name: '压力', y: '$.value' }] }) } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      // 工具被 schema 判非法后不再进注册表，于是还会连带报「能力没有工具」「绑定找不到工具」。
      // 这里只钉那条内容性的：kind 的 enum 失败。
      const kindIssue = issues.find((item) => item.path === '/ui/chart/kind')
      expect(kindIssue).toMatchObject({ file: 'tools/alarm.query.json' })
      expect(kindIssue?.message).toContain('line')
      expect(kindIssue?.message).toContain('pie')
      expect(kindIssue?.message).toContain('scatter')
    }
  })

  it('loads a scatter whose x is a numeric column, one point per x', () => {
    const chart = {
      kind: 'scatter',
      x: '$.flow',
      series: [
        { name: '压力', y: '$.pressure' },
        { name: '功率', y: '$.power' },
      ],
    }
    const capset = compileCapset(files({ tools: { 'alarm.query.json': withChart(chart) } }), schemas)

    expect(capset.registry.get('alarm.query')?.manifest.ui).toEqual({ chart })
  })

  it('rejects a pie chart with more than one series, pointing at /ui/chart/series', () => {
    const attempt = () =>
      compileCapset(
        files({
          tools: {
            'alarm.query.json': withChart({
              kind: 'pie',
              x: '$.at',
              series: [
                { name: '压力', y: '$.pressure' },
                { name: '流量', y: '$.flow' },
              ],
            }),
          },
        }),
        schemas
      )

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ file: 'tools/alarm.query.json', path: '/ui/chart/series' })
      expect(issues[0]?.message).toBe('ui.chart.series: a pie chart takes exactly one series, got 2')
    }
  })

  it('accepts a pie chart with exactly one series, where x is the label and y the value', () => {
    const chart = { kind: 'pie', x: '$.at', series: [{ name: '告警级别', y: '$.count' }] }
    const capset = compileCapset(files({ tools: { 'alarm.query.json': withChart(chart) } }), schemas)

    expect(capset.registry.get('alarm.query')?.manifest.ui).toEqual({ chart })
  })
})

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
    expect(capset.diagnostics[0]?.reason).toContain('irreversible')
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
