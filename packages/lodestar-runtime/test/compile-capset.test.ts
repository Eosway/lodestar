import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, compileIndex, type CapsetFiles, type CompiledLeaf } from '../src/index.js'
import { schemas } from './support/schemas.js'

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

describe('compileCapset', () => {
  it('合法包编译出注册表', () => {
    const capset = compileCapset(files(), schemas)

    expect(capset.manifest.name).toBe('water-alarm')
    expect(capset.registry.names()).toEqual(['alarm.query'])
    expect(capset.diagnostics).toEqual([])
  })

  it('C1 写工具被 Schema 拒绝，错误指向具体文件', () => {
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

  it('缺少同名绑定时报错', () => {
    expect(() => compileCapset(files({ bindings: {} }), schemas)).toThrow(CapsetLoadError)
  })

  it('绑定指向不存在的工具时报错', () => {
    expect(() =>
      compileCapset(files({ bindings: { 'ghost.json': { tool: 'ghost.tool', request: { type: 'http', method: 'GET', path: '/x' } } } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('capabilities.missing 的工具不注册，也不要求绑定', () => {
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

  it('未在 capabilities 声明的工具被拒', () => {
    const badManifest = { ...manifest, capabilities: { supported: [] } }

    expect(() => compileCapset(files({ manifest: badManifest }), schemas)).toThrow(CapsetLoadError)
  })

  it('同名绑定出现在两个文件时被拒', () => {
    const bindings = { 'a.json': queryBinding, 'b.json': queryBinding }

    expect(() => compileCapset(files({ bindings }), schemas)).toThrow(CapsetLoadError)
  })

  it('只读工具不能绑定 PUT/PATCH/DELETE', () => {
    const badBinding = { ...queryBinding, request: { ...queryBinding.request, method: 'DELETE' } }

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': badBinding } }), schemas)).toThrow(CapsetLoadError)
  })

  it('写类工具不能使用 GET', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    const badBinding = { ...closeBinding, request: { ...closeBinding.request, method: 'GET' } }

    expect(() =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': badBinding } }), schemas)
    ).toThrow(CapsetLoadError)
  })

  it('写类工具缺 verify 时装载失败，successWhen 不能顶替', () => {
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

  it('只读工具缺 verify 不受约束', () => {
    // queryBinding 没有 verify：写类才必需，读类不误伤。
    const capset = compileCapset(files(), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query'])
  })

  it('只读工具上声明 verify 时目标同样要过校验（成员内看不到就挂起）', () => {
    const badBinding = {
      ...queryBinding,
      verify: { tool: 'ghost.query', args: {}, expect: { path: '$.ok', equals: true } },
    }
    const capset = compileCapset(files({ bindings: { 'alarm.query.json': badBinding } }), schemas)

    expect(capset.pendingVerifies).toEqual([{ tool: 'alarm.query', target: 'ghost.query', file: 'bindings/alarm.query.json' }])
  })

  it('按 inputSchema 生成入参校验器', () => {
    const constrained = {
      ...queryTool,
      inputSchema: { type: 'object', required: ['station'], properties: { station: { type: 'string' } } },
    }

    const capset = compileCapset(files({ tools: { 'alarm.query.json': constrained } }), schemas)
    const validate = capset.registry.get('alarm.query')?.validateInput

    expect(validate?.({ station: 'phase-1' })).toEqual({ ok: true })
    expect(validate?.({})).toMatchObject({ ok: false })
  })

  it('inputSchema 无法编译时启动失败', () => {
    const broken = { ...queryTool, inputSchema: { type: 'nonsense' } }

    expect(() => compileCapset(files({ tools: { 'alarm.query.json': broken } }), schemas)).toThrow(CapsetLoadError)
  })

  it('按 outputSchema 生成出参校验器，编译一次挂到注册项上', () => {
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

  it('outputSchema 无法编译时启动失败，错误指向 /outputSchema', () => {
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

  it('extract 表达式复用 core 的路径语法', () => {
    const build = (extract: Record<string, string>) => ({ ...queryBinding, request: { ...queryBinding.request, extract } })

    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: 'result.list' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.1abc' }) } }), schemas)).toThrow(CapsetLoadError)
    expect(() => compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.a[' }) } }), schemas)).toThrow(CapsetLoadError)

    const ok = compileCapset(files({ bindings: { 'alarm.query.json': build({ items: '$.result.list', ids: '$.items[*].id' }) } }), schemas)
    expect(ok.registry.names()).toEqual(['alarm.query'])
  })

  it('capset.json 缺 capabilities 时被拒', () => {
    const bad = { name: 'x', version: '1.0.0', requiresKernel: '^1.0.0' }

    expect(() => compileCapset(files({ manifest: bad }), schemas)).toThrow(CapsetLoadError)
  })

  describe('dataScope 装载期准入', () => {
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

    it('off 策略下未声明也能装载，只在盘点里点名', () => {
      const capset = compileCapset(files({ manifest: undeclaredManifest }), schemas)

      expect(capset.dataScopes.endpoints.map((endpoint) => endpoint.name)).toEqual(['accountAlarms', 'pipeHistory', 'deviceTypes'])
      expect(capset.dataScopes.undeclared.map((endpoint) => endpoint.name)).toEqual(['pipeHistory'])
      expect(capset.dataScopes.global.map((endpoint) => endpoint.name)).toEqual(['deviceTypes'])
      expect(capset.dataScopes.unsourced).toEqual([])
    })

    it('require 策略下未声明拒绝装载，并点名是哪个 source', () => {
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

    it('require 策略下 actor 与 global 都放行', () => {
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

    it('require 策略下出站路径没有 source 声明也拒绝装载，问题指向 binding', () => {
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

    it('off 策略下交叉缺失不拦，但计入盘点', () => {
      const capset = compileCapset(files({ manifest }), schemas)

      expect(capset.dataScopes.unsourced).toEqual([{ tools: ['alarm.query'], method: 'GET', path: '/api/alert/data/list' }])
    })

    it('同一路径被多个工具引用时只报一条，但点名全部工具', () => {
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
    })

    it('声明了 GET 不能覆盖同路径的 POST：写端点不许搭读端点的便车', () => {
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

    it('同一路径的 GET 与 POST 都声明后才放行', () => {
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

    it('占位名不一致时报「模板串必须逐字一致」，而不是让人去建 source', () => {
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

describe('path 占位与 pathParams 的对称性', () => {
  const deviceTool = { ...queryTool, name: 'device.get', domain: 'device', title: '查询设备', permissions: ['device:read'] }
  const deviceFiles = (request: Record<string, unknown>): CapsetFiles => ({
    manifest: { ...manifest, capabilities: { supported: ['device.get'] } },
    tools: { 'device.get.json': deviceTool },
    bindings: { 'device.get.json': { tool: 'device.get', request: { type: 'http', method: 'GET', path: '/api/device/{deviceId}', ...request } } },
  })

  it('占位与 pathParams 一一对应时正常装载', () => {
    const capset = compileCapset(deviceFiles({ pathParams: { deviceId: '$.deviceId' } }), schemas)

    expect(capset.registry.names()).toEqual(['device.get'])
  })

  it('path 里的占位没有给值时报错，问题指向 pathParams', () => {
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

  it('pathParams 里有 path 不存在的键时报错', () => {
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

  it('占位校验与 dataScope 策略无关：off 策略下照样报错', () => {
    expect(() => compileCapset(deviceFiles({ pathParams: { wrong: '$.x' } }), schemas, { dataScopePolicy: 'off' })).toThrow(CapsetLoadError)
  })

  it('pathParams 的值必须是与 query 同一套表达式', () => {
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

describe('读类工具的审计表态', () => {
  const readWith = (audit: unknown): CapsetFiles => ({
    manifest,
    tools: { 'alarm.query.json': { ...queryTool, audit } },
    bindings: { 'alarm.query.json': queryBinding },
  })

  it('audit 缺 logInput 时装载失败，问题指向 /audit/logInput', () => {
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

  it('logInput: false 是合法表态：闸门管有没有表态，不管表态成什么', () => {
    const capset = compileCapset(readWith({ logInput: false }), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query'])
  })

  it('logInput 不是布尔值时仍被拒（表态必须是真表态）', () => {
    expect(() => compileCapset(readWith({ logInput: 'yes' }), schemas)).toThrow(CapsetLoadError)
  })
})

describe('写类工具的后置核验目标', () => {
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

  it('核验目标指向只读工具时正常装载', () => {
    const capset = compileCapset(writeFiles('alarm.query'), schemas)

    expect(capset.registry.names()).toEqual(['alarm.query', 'alarm.close', 'alarm.ack'])
  })

  it('核验目标不能是写类工具', () => {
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

  it('成员里找不到的核验目标先挂起，留给装配层按合并 registry 判', () => {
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

  it('合并成员后是扁平注册表，并记录来源', () => {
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

  it('成员之间工具重名时报错并指出双方成员', () => {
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

  it('成员包名重复时报错', () => {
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

  it('装配清单目录不允许带 tools/', () => {
    expect(() => compileIndex(indexFiles([{ dir: 'alarm' }], { tools: { 'x.json': queryTool } }), [{ dir: 'alarm', compiled: alarm() }], schemas)).toThrow(
      CapsetLoadError
    )
  })

  it('optional 成员缺失降级为诊断，不阻断', () => {
    const index = compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump', optional: true }]), [{ dir: 'alarm', compiled: alarm() }], schemas, [
      { dir: 'pump', reason: '读取失败：ENOENT' },
    ])

    expect(index.registry.names()).toEqual(['alarm.query'])
    expect(index.diagnostics).toEqual([{ kind: 'member-missing', source: 'pump', reason: '读取失败：ENOENT' }])
  })

  it('成员端点合并成一份盘点，标签带成员目录', () => {
    const alarmWithSource = compileCapset(
      files({ manifest: { ...manifest, sources: { list: { method: 'GET', path: '/api/list', dataScope: 'global' } } } }),
      schemas
    )
    const index = compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump' }]), memberOf(alarmWithSource, pump()), schemas)

    expect(index.dataScopes.global).toEqual([{ name: 'list', method: 'GET', path: '/api/list', member: 'alarm', dataScope: 'global' }])
    expect(index.dataScopes.undeclared).toEqual([])
  })

  it('require 策略下任一成员缺声明，整包都装不起来', () => {
    const alarmWithSource = compileCapset(files({ manifest: { ...manifest, sources: { list: { method: 'GET', path: '/api/list' } } } }), schemas)

    expect(() =>
      compileIndex(indexFiles([{ dir: 'alarm' }, { dir: 'pump' }]), memberOf(alarmWithSource, pump()), schemas, [], {
        dataScopePolicy: 'require',
      })
    ).toThrow(CapsetLoadError)
  })

  it('成员不能再次声明 members', () => {
    const nested = { ...manifest, members: [{ dir: 'alarm' }] }

    expect(() => compileCapset(files({ manifest: nested }), schemas)).toThrow(CapsetLoadError)
  })

  describe('跨成员的核验目标', () => {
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

    it('目标在兄弟成员里时按合并后的 registry 通过', () => {
      const index = indexOf('lookup.read')

      expect(index.registry.get('alarm.close')?.binding.verify?.tool).toBe('lookup.read')
    })

    it('合并后仍然找不到才失败，问题带成员来源', () => {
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

    it('跨成员指向写类工具同样被拒', () => {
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

    it('目标可能住在缺席的 optional 成员里时，文案点明它事实上是必需的', () => {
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
