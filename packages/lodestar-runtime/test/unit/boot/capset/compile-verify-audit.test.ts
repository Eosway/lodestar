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
  it('loading fails when a write tool has no verify, and successWhen does not substitute', () => {
    const closeManifest = { ...manifest, capabilities: { supported: ['alarm.close'] } }
    // closeBinding 自带 successWhen：旧规则下能过，新规则必须拦下——「回 0 就当成功」不是后置核验。
    const attempt = () =>
      compileCapset(files({ manifest: closeManifest, tools: { 'alarm.close.json': closeTool }, bindings: { 'alarm.close.json': closeBinding } }), schemas)

    expect(attempt).toThrow(CapsetLoadError)
    try {
      attempt()
    } catch (error) {
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({
        file: 'bindings/alarm.close.json',
        path: '/bindings/alarm.close/verify',
      })
      expect(issues[0]?.message.trim().length).toBeGreaterThan(0)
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
      const issue = (error as CapsetLoadError).issues.find((entry) => entry.file === 'tools/alarm.query.json' && entry.path === '/audit/logInput')
      expect(issue).toMatchObject({
        file: 'tools/alarm.query.json',
        path: '/audit/logInput',
      })
      expect(issue?.message.trim().length).toBeGreaterThan(0)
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
      const issues = (error as CapsetLoadError).issues
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({
        file: 'bindings/alarm.close.json',
        path: '/bindings/alarm.close/verify/tool',
      })
      expect(issues[0]?.message.trim().length).toBeGreaterThan(0)
    }
  })

  it('a verify target missing from the member is deferred to the index layer, which checks the merged registry', () => {
    // 单包编译时没有兄弟成员，「找不到」不等于「不存在」，所以这里不报错、只记录。
    const capset = compileCapset(writeFiles('ghost.query'), schemas)

    expect(capset.pendingVerifies).toEqual([{ tool: 'alarm.close', target: 'ghost.query', file: 'bindings/alarm.close.json' }])
  })
})
