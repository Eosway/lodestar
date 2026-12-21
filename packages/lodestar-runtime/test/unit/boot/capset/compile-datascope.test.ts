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

describe('compileCapset', () => {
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
        const [issue] = failure.issues
        expect(failure.issues).toHaveLength(1)
        expect(issue).toMatchObject({ file: 'capset.json', path: '/sources/pipeHistory/dataScope' })
        expect(failure.message.trim().length).toBeGreaterThan(0)
        expect(issue?.message.trim().length).toBeGreaterThan(0)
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
        const [issue] = failure.issues
        expect(failure.issues).toHaveLength(1)
        expect(issue).toMatchObject({ file: 'capset.json', path: '/bindings/alarm.query/request/path' })
        expect(failure.message.trim().length).toBeGreaterThan(0)
        expect(issue?.message.trim().length).toBeGreaterThan(0)
        expect(failure.dataScopes?.unsourced).toEqual([{ tools: ['alarm.query'], method: 'GET', path: '/api/alert/data/list' }])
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
      expect(pathIssues[0]).toMatchObject({ file: 'capset.json', path: '/bindings/alarm.query/request/path' })
      expect(pathIssues[0]?.message.trim().length).toBeGreaterThan(0)
      expect(failure.message.trim().length).toBeGreaterThan(0)
      expect(failure.dataScopes?.unsourced).toEqual([{ tools: ['alarm.query', 'alarm.list'], method: 'GET', path: '/api/alert/data/list' }])
      expect(failure.reason?.trim().length ?? 0).toBeGreaterThan(0)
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
        const [issue] = failure.issues
        expect(failure.issues).toHaveLength(1)
        expect(issue).toMatchObject({ file: 'capset.json', path: '/bindings/alarm.query/request/path' })
        expect(failure.message.trim().length).toBeGreaterThan(0)
        expect(issue?.message.trim().length).toBeGreaterThan(0)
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

      expect(failure).toBeInstanceOf(CapsetLoadError)
      const issues = failure?.issues ?? []
      const [issue] = issues
      const unsourced = failure?.dataScopes?.unsourced ?? []
      expect(issues).toHaveLength(1)
      expect(issue).toMatchObject({ file: 'capset.json', path: '/bindings/device.get/request/path' })
      expect(failure?.message.trim().length ?? 0).toBeGreaterThan(0)
      expect(issue?.message.trim().length ?? 0).toBeGreaterThan(0)
      expect(unsourced).toHaveLength(1)
      expect(unsourced[0]).toMatchObject({
        tools: ['device.get'],
        method: 'GET',
        path: '/api/device/{deviceId}',
        mismatch: { source: 'device', path: '/api/device/{id}' },
      })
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
      const issues = (error as CapsetLoadError).issues
      const [issue] = issues
      expect(issues).toHaveLength(1)
      expect(issue).toMatchObject({ file: 'bindings/device.get.json', path: '/bindings/device.get/request/pathParams' })
      expect(issue?.message.trim().length).toBeGreaterThan(0)
      expect(issue?.message).toContain('deviceId')
    }
  })

  it('fails when pathParams has a key that path does not use', () => {
    const attempt = () => compileCapset(deviceFiles({ pathParams: { deviceId: '$.deviceId', deviceName: '$.name' } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      const [issue] = issues
      expect(issues).toHaveLength(1)
      expect(issue).toMatchObject({ file: 'bindings/device.get.json', path: '/bindings/device.get/request/pathParams' })
      expect(issue?.message.trim().length).toBeGreaterThan(0)
      expect(issue?.message).toContain('deviceName')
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
