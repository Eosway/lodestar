/**
 * 在「只有六个 tarball」的干净目录里跑的断言。
 *
 * 由 `scripts/tarball-smoke.mjs` 复制到临时工程后执行：只许 import 包名，不许 import 仓库里的相对
 * 路径——测的就是「发布出去的东西自己能不能用」。
 */
import assert from 'node:assert/strict'

const results = []
const check = async (name, run) => {
  try {
    await run()
    results.push(`ok   ${name}`)
  } catch (error) {
    results.push(`FAIL ${name}\n     ${error instanceof Error ? error.message : String(error)}`)
    throw error
  }
}

const spec = await import('@eosway/lodestar-spec')
const core = await import('@eosway/lodestar-core')
const capset = await import('@eosway/lodestar-capset')
const capsetNode = await import('@eosway/lodestar-capset/node')
const client = await import('@eosway/lodestar-client')
const vue = await import('@eosway/lodestar-vue')
const runtime = await import('@eosway/lodestar-runtime')

await check('spec: 30 个错误码，含确认令牌、条目/审批/驳回、中止、溢出、表单提交两码、被取代结局码、结果不明写操作码与授权结局码', () => {
  // 数字随词表变：0.3.5 退役了 `CONFIRMATION_REJECTED` / `CONFIRMATION_CANCELLED`
  // （0.3.0 删驳回理由后已无发射点），新增条目层结局码 `USER_REJECTED`；
  // s9a 再加 `CONFIRMATION_SUPERSEDED`（待批调用被新的表单提交取代）。
  // 0.4.0 W1a 再加任务级结局码 `OPERATION_OUTCOME_UNKNOWN`（结果不明写操作，非 wire 码，不可自动重试）。
  // A04-4 再加授权结局码 AUTHORIZATION_REVOKED / AUTHORIZATION_TIMEOUT（不可自动重试）。
  assert.equal(spec.ERROR_CODES.length, 30)
  assert.ok(spec.ERROR_CODES.includes('AUTHORIZATION_REVOKED'), '缺少错误码 AUTHORIZATION_REVOKED')
  assert.ok(spec.ERROR_CODES.includes('AUTHORIZATION_TIMEOUT'), '缺少错误码 AUTHORIZATION_TIMEOUT')
  for (const code of [
    'CONFIRMATION_REQUIRED',
    'CONFIRMATION_SUPERSEDED',
    'CONFIRMATION_INVALID',
    'USER_REJECTED',
    'RUN_CANCELLED',
    'UPSTREAM_NOT_JSON',
    'ITEM_NOT_FOUND',
    'APPROVAL_NOT_FOUND',
    'APPROVAL_ALREADY_DECIDED',
    'CONTEXT_OVERFLOW',
    // S6 的表单提交端点：工具不在注册表、入参没过资产 schema。
    'TOOL_NOT_FOUND',
    'INVALID_ARGUMENTS',
  ]) {
    assert.ok(spec.ERROR_CODES.includes(code), `缺少错误码 ${code}`)
  }
})

await check('spec: 发布的 tool schema 里审计只剩 logInput/logOutput（audit.level 已删）', async () => {
  const schema = await import('@eosway/lodestar-spec/schemas/tool.schema.json', { with: { type: 'json' } })
  const audit = (schema.default ?? schema).$defs?.audit
  assert.ok(audit, 'tool.schema.json 里没有 $defs.audit')
  assert.deepEqual(Object.keys(audit.properties).sort(), ['$schema', 'logInput', 'logOutput'])
  assert.equal(audit.required, undefined, '$defs.audit 不应有 required：读类不强制表态')
})

await check('spec: 根导出身份头编解码与 IdentityEncodingError', () => {
  assert.equal(typeof spec.formatIdentityHeader, 'function', 'spec 根缺少 formatIdentityHeader')
  assert.equal(typeof spec.formatPermissionsHeader, 'function', 'spec 根缺少 formatPermissionsHeader')
  assert.equal(typeof spec.IdentityEncodingError, 'function', 'spec 根缺少 IdentityEncodingError')
})

await check('core: 授权与断言求值函数可调用，已退役的 compose 不再导出', () => {
  for (const name of ['authorize', 'deny', 'evaluateAssertion', 'safeAssertion', 'resolvePath']) {
    assert.equal(typeof core[name], 'function', `${name} 不是函数`)
  }
  // 0.4.0 起组合判定收回运行时内部治理，core 只发布授权与断言求值原语。
  assert.equal('compose' in core, false, 'compose 已在 0.4.0 退役，不应再从 core 导出')
  assert.deepEqual(
    core.authorize({
      actor: { id: 'u-core', permissions: ['smoke:read'] },
      tool: { name: 'smoke.query', permissions: ['smoke:read'], riskLevel: 'R0' },
    }),
    { ok: true }
  )
  assert.equal(core.evaluateAssertion({ code: 0 }, { path: '$.code', equals: 0 }), true)
  assert.equal(core.safeAssertion({ code: 1 }, { path: '$.code', equals: 0 }), false)
})

await check('capset: 定义工具的三件套存在', () => {
  for (const name of ['defineTool', 'defineBinding', 'defineCapset']) {
    assert.equal(typeof capset[name], 'function', `${name} 不是函数`)
  }
})

await check('capset: ToolRegistry 与 /node 文件加载入口存在', () => {
  assert.equal(typeof capset.ToolRegistry, 'function', 'capset 根缺少 ToolRegistry')
  assert.equal(typeof capsetNode.loadCapset, 'function', 'capset/node 缺少 loadCapset')
})

await check('client: 根精确导出六个运行时值，/contract 子路径退役', async () => {
  assert.deepEqual(Object.keys(client).sort(), [
    'LodestarClient',
    'LodestarError',
    'WIRE_ERROR_CODES',
    'createLodestarClient',
    'errorForStatus',
    'identityHeaders',
  ])
  assert.equal(typeof client.createLodestarClient, 'function')
  await assert.rejects(import('@eosway/lodestar-client/contract'), (error) => error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
})

await check('client: B1 resumeRunCredentials 方法可见且旧根导出集合不变', () => {
  assert.equal(typeof client.LodestarClient.prototype.resumeRunCredentials, 'function')
  assert.equal(typeof client.LodestarClient.prototype.reauthorizeRun, 'function')
})

await check('vue: 根只导出 useLodestarTaskRun，不代转出 SDK API', () => {
  assert.deepEqual(Object.keys(vue).sort(), ['useLodestarTaskRun'])
  assert.equal(typeof vue.useLodestarTaskRun, 'function')
  for (const name of [
    'createLodestarClient',
    'LodestarClient',
    'LodestarError',
    'WIRE_ERROR_CODES',
    'errorForStatus',
    'identityHeaders',
    'formatIdentityHeader',
    'formatPermissionsHeader',
    'IdentityEncodingError',
  ]) {
    assert.equal(Object.hasOwn(vue, name), false, `vue 根不应再导出 ${name}`)
  }
})

await check('runtime: 一次只读调用走完治理链并落审计', async () => {
  const calls = []
  const transport = {
    async request(request) {
      calls.push(request)
      return { status: 200, data: { code: 0, data: { items: [{ status: 'closed' }, { status: 'closed' }] } } }
    },
  }

  const manifest = {
    name: 'smoke.query',
    version: '1.0.0',
    title: '冒烟查询',
    description: '发布包冒烟测试用的只读查询。',
    domain: 'smoke',
    kind: 'business.query',
    granularity: 'C1',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['smoke:read'],
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    timeoutMs: 5000,
    retry: { maxAttempts: 0 },
    audit: { logInput: false },
  }

  const binding = {
    tool: 'smoke.query',
    request: {
      type: 'http',
      method: 'GET',
      path: '/api/smoke',
      successWhen: { path: '$.code', equals: 0 },
    },
  }

  const registry = new capset.ToolRegistry().register({ manifest, binding })
  const audit = new runtime.MemoryAuditSink()

  const result = await runtime.runTool(
    {
      registry,
      transport,
      audit,
      actor: { id: 'u-smoke', name: '冒烟', permissions: ['smoke:read'] },
      task: { id: 'task-smoke', status: 'Running', granularity: 'C3' },
      now: () => 1_700_000_000_000,
    },
    { tool: 'smoke.query', args: {} }
  )

  assert.equal(result.ok, true, `调用失败：${result.reason ?? result.code ?? '原因未知'}`)
  assert.equal(calls.length, 1, '出站请求数不是 1')
  assert.equal(audit.all().length, 1, '审计行数不是 1')
  assert.equal(audit.all()[0].ok, true)
  assert.equal(audit.all()[0].tool, 'smoke.query')
})

await check('runtime: 未登记的工具被拒且没有出站', async () => {
  const calls = []
  const registry = new capset.ToolRegistry()
  const audit = new runtime.MemoryAuditSink()
  const result = await runtime.runTool(
    {
      registry,
      transport: {
        async request(request) {
          calls.push(request)
          return { status: 200, data: {} }
        },
      },
      audit,
      actor: { id: 'u-smoke', permissions: [] },
      task: { id: 'task-smoke', status: 'Running', granularity: 'C3' },
    },
    { tool: 'smoke.absent', args: {} }
  )

  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_FOUND')
  assert.equal(calls.length, 0, '被拒的调用仍然出站了')
  assert.equal(audit.all().length, 1, '被拒的调用也应该留审计')
})

await check('runtime: 旧 Capset 编译/校验/加载导出与 /node 入口已退场', async () => {
  for (const name of [
    'CapsetLoadError',
    'ToolRegistry',
    'bindingLabel',
    'compileCapset',
    'compileIndex',
    'dataScopeReport',
    'endpointLabel',
    'validateManifest',
  ]) {
    assert.equal(name in runtime, false, `runtime 根不应再导出 ${name}`)
  }
  await assert.rejects(import('@eosway/lodestar-runtime/node'), (error) => error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
})

process.stdout.write(`${results.join('\n')}\n`)
process.stdout.write(`\ntarball smoke: ${results.length} 组断言全部通过\n`)
