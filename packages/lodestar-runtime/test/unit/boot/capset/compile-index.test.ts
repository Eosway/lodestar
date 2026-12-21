import { describe, expect, it } from 'vitest'

import { CapsetLoadError, compileCapset, compileIndex, type CapsetFiles, type CompiledLeaf } from '../../../../src/index.js'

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
      expect(issues[0]).toMatchObject({ source: 'other', file: 'tools/', path: '/name' })
      expect(issues[0]?.message.trim().length).toBeGreaterThan(0)
      expect(issues[0]?.message).toContain('alarm.query')
      expect(issues[0]?.message).toContain('alarm')
      expect(issues[0]?.message).toContain('other')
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
        const issues = (error as CapsetLoadError).issues
        expect(issues).toHaveLength(1)
        expect(issues[0]).toMatchObject({
          source: 'alarm',
          file: 'bindings/alarm.close.json',
          path: '/bindings/alarm.close/verify/tool',
        })
        expect(issues[0]?.message.trim().length).toBeGreaterThan(0)
        expect(issues[0]?.message).toContain('ghost.read')
      }
    })

    it('a cross-member target that is a write tool is rejected too', () => {
      expect(() => indexOf('data.sync')).toThrow(CapsetLoadError)
      try {
        indexOf('data.sync')
      } catch (error) {
        const issues = (error as CapsetLoadError).issues
        expect(issues).toHaveLength(1)
        expect(issues[0]).toMatchObject({
          source: 'alarm',
          file: 'bindings/alarm.close.json',
          path: '/bindings/alarm.close/verify/tool',
        })
        expect(issues[0]?.message.trim().length).toBeGreaterThan(0)
        expect(issues[0]?.message).toContain('data.sync')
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
        const issues = (error as CapsetLoadError).issues
        const [issue] = issues
        expect(issues).toHaveLength(1)
        expect(issue).toMatchObject({
          source: 'alarm',
          file: 'bindings/alarm.close.json',
          path: '/bindings/alarm.close/verify/tool',
        })
        expect(issue?.message.trim().length).toBeGreaterThan(0)
        expect(issue?.message).toContain('pump.read')
        expect(issue?.message).toContain('pump')
      }
    })
  })
})
