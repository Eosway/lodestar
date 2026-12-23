/**
 * P2 E0：v2 case（schemaVersion:2）的共享 lint / 离线逐轮适配 runner。
 *
 * 本模块顶层只依赖纯函数与 task 内模块，不导入 apps/server 或 runtime 的 dist；
 * 只有真正执行 `runCaseV2` 时才动态加载 runtime/harness.mjs，确保 clean clone 下 lint 可用。
 * expectation 校验唯一来源是 domain/judge.mjs 的 validateJudgeExpectationV2。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateJudgeExpectationV2 } from '../domain/judge.mjs'
import { looksLikeFixtureDocument, validateFixtureV2 } from '../domain/fixture-v2.mjs'
import { loadCaseFixture } from './shared.mjs'

export const CASE_V2_SCHEMA_VERSION = 2
export const CASE_V2_LAYERS = ['l2', 'l3-core', 'observation', 'holdout']
export const CASE_V2_KEYS = ['schemaVersion', 'id', 'group', 'layer', 'fixture', 'permissions', 'turns', 'expectation', 'timeoutMs', 'approvalWaitMs', 'gate']
export const CASE_V2_TURN_KEYS = ['input', 'actions']
export const CASE_V2_GATE = 'natural-missing-args'
export const DEFAULT_CASE_GROUPS = ['A', 'B', 'C', 'D', 'E']
export const DEFAULT_ACTION_TRIGGERS = ['pendingApproval', 'pendingInput']
export const DEFAULT_ACTION_DECISIONS = ['approve', 'reject']
export const CASE_V2_PERMISSIONS_LIMIT = 64
export const CASE_V2_PERMISSION_PATTERN = /^[A-Za-z][A-Za-z0-9:._-]*$/

const DEFAULT_FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../selftest/fixtures/eval-case-v2')

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

function validateActions(actions, path, add, triggers, decisions) {
  if (!Array.isArray(actions)) {
    add(path, '必须是数组')
    return
  }
  if (actions.length === 0) {
    add(path, '不能是空数组（要么不写，要么至少给一个动作）')
    return
  }
  actions.forEach((action, actionIndex) => {
    const at = `${path}[${actionIndex}]`
    if (!isPlainObject(action)) {
      add(at, '必须是对象')
      return
    }
    if (!triggers.includes(action.on)) {
      add(`${at}.on`, `必须是 ${triggers.join('/')} 之一，实际 ${JSON.stringify(action.on)}`)
    } else if (action.on === 'pendingApproval') {
      for (const key of Object.keys(action)) {
        if (key !== 'on' && key !== 'decision') add(`${at}.${key}`, 'pendingApproval 只允许 on / decision')
      }
      if (!decisions.includes(action.decision)) {
        add(`${at}.decision`, `必须是 ${decisions.join('/')} 之一，实际 ${JSON.stringify(action.decision)}`)
      }
    } else {
      for (const key of Object.keys(action)) {
        if (key !== 'on' && key !== 'values') add(`${at}.${key}`, 'pendingInput 只允许 on / values')
      }
      if (!isPlainObject(action.values)) add(`${at}.values`, '必须是对象（N3 补参的 values）')
    }
  })
}

/**
 * 校验迁移 case 文档。返回 `{errors, meta}`；errors 形状与 eval.mjs 的 checkCase 一致。
 */
export function validateCaseV2Document(input, options = {}) {
  const errors = []
  const fileName = options.fileName ?? `${input?.id ?? 'case'}.json`
  const add = (key, reason) => errors.push({ file: fileName, key, reason })
  const groups = options.groups ?? DEFAULT_CASE_GROUPS
  const triggers = options.actionTriggers ?? DEFAULT_ACTION_TRIGGERS
  const decisions = options.actionDecisions ?? DEFAULT_ACTION_DECISIONS
  const seenIds = options.seenIds
  const meta = { version: 'v2', id: typeof input?.id === 'string' ? input.id : fileName.replace(/\.json$/, ''), layer: null, gate: null, fixture: null }

  if (!isPlainObject(input)) {
    add('json', '顶层必须是对象')
    return { errors, meta }
  }

  for (const key of Object.keys(input)) {
    if (CASE_V2_KEYS.includes(key)) continue
    if (key === 'expect') add(key, 'legacy v1 字段 expect 不支持 schemaVersion:2；请改用 expectation（judge v2 结构化契约）')
    else if (key === 'holdout') add(key, 'legacy v1 字段 holdout 不支持 schemaVersion:2；请改用 layer:"holdout"')
    else if (key === 'naturalMissingArgs') add(key, 'legacy v1 字段 naturalMissingArgs 不支持 schemaVersion:2；请改用 turns/expectation 的 waiting 契约')
    else add(key, `未知键（允许：${CASE_V2_KEYS.join(', ')}）`)
  }

  if (input.schemaVersion !== CASE_V2_SCHEMA_VERSION) {
    add('schemaVersion', `必须是 ${CASE_V2_SCHEMA_VERSION}，实际 ${JSON.stringify(input.schemaVersion)}`)
  }

  const expectedId = fileName.replace(/\.json$/, '')
  if (typeof input.id !== 'string' || input.id.length === 0) {
    add('id', '必须是非空字符串')
  } else {
    meta.id = input.id
    if (input.id !== expectedId) {
      add('id', `与文件名不一致：应为 ${JSON.stringify(expectedId)}，实际 ${JSON.stringify(input.id)}`)
    } else if (seenIds !== undefined && seenIds.has(input.id)) {
      add('id', `重复：${input.id} 已出现在 ${seenIds.get(input.id)}`)
    } else {
      if (seenIds !== undefined) seenIds.set(input.id, fileName)
    }
  }

  if (!groups.includes(input.group)) {
    add('group', `必须是 ${groups.join('/')} 之一，实际 ${JSON.stringify(input.group)}`)
  }

  if (!CASE_V2_LAYERS.includes(input.layer)) {
    add('layer', `必须是 ${CASE_V2_LAYERS.join('/')} 之一，实际 ${JSON.stringify(input.layer)}`)
  } else {
    meta.layer = input.layer
  }

  if (input.fixture !== undefined) {
    if (typeof input.fixture !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.fixture) || input.fixture.includes('..')) {
      add('fixture', '必须是不含路径分隔符/.. 的夹具目录名（[A-Za-z0-9][A-Za-z0-9._-]*）')
    } else {
      meta.fixture = input.fixture
    }
  }

  if (input.permissions !== undefined) {
    if (!Array.isArray(input.permissions)) {
      add('permissions', '必须是字符串数组（每项为工具权限标识）')
    } else {
      if (input.permissions.length === 0) add('permissions', '不能是空数组；省略时沿用离线栈默认权限')
      if (input.permissions.length > CASE_V2_PERMISSIONS_LIMIT) {
        add('permissions', `最多允许 ${CASE_V2_PERMISSIONS_LIMIT} 项，实际 ${input.permissions.length} 项`)
      }
      const seenPermissions = new Set()
      input.permissions.forEach((permission, index) => {
        const path = `permissions[${index}]`
        if (typeof permission !== 'string' || permission.length === 0) {
          add(path, '必须是非空权限字符串')
          return
        }
        if (permission.length > CASE_V2_PERMISSIONS_LIMIT) {
          add(path, `单权限长度不得超过 ${CASE_V2_PERMISSIONS_LIMIT} 个字符`)
        }
        if (!CASE_V2_PERMISSION_PATTERN.test(permission)) {
          add(path, '只允许以字母开头并由字母、数字、冒号、点、下划线、连字符组成；不得含逗号、空白或控制字符')
        }
        if (seenPermissions.has(permission)) add(path, `重复权限：${JSON.stringify(permission)}`)
        else seenPermissions.add(permission)
      })
    }
  }

  for (const key of ['timeoutMs', 'approvalWaitMs']) {
    if (input[key] !== undefined && !isPositiveInteger(input[key])) add(key, `必须是正整数，实际 ${JSON.stringify(input[key])}`)
  }

  if (input.gate !== undefined) {
    if (input.gate !== CASE_V2_GATE) add('gate', `只允许闭集值 ${JSON.stringify(CASE_V2_GATE)}，实际 ${JSON.stringify(input.gate)}`)
    else meta.gate = input.gate
  }

  const turnsValid = Array.isArray(input.turns) && input.turns.length > 0
  if (!turnsValid) {
    add('turns', '必须是非空数组')
  } else {
    input.turns.forEach((turn, index) => {
      const path = `turns[${index}]`
      if (!isPlainObject(turn)) {
        add(path, '必须是对象')
        return
      }
      for (const key of Object.keys(turn)) {
        if (!CASE_V2_TURN_KEYS.includes(key)) add(`${path}.${key}`, `未知键（允许：${CASE_V2_TURN_KEYS.join(', ')}）`)
      }
      if (typeof turn.input !== 'string' || turn.input.trim().length === 0) {
        add(`${path}.input`, '必须是非空字符串')
      }
      if (turn.actions !== undefined) validateActions(turn.actions, `${path}.actions`, add, triggers, decisions)
    })
  }

  let expectationValid = false
  if (!isPlainObject(input.expectation)) {
    add('expectation', '必须是对象（judge v2 expectation）')
  } else {
    const validated = validateJudgeExpectationV2(input.expectation)
    for (const issue of validated.issues) {
      const key = issue.path === '$' ? 'expectation' : `expectation.${issue.path}`
      add(key, issue.message)
    }
    expectationValid = validated.ok
  }

  if (turnsValid && expectationValid) {
    if (input.expectation.turns.length !== input.turns.length) {
      add('expectation.turns', `case 有 ${input.turns.length} 个 input turn，expectation 有 ${input.expectation.turns.length} 个 turn；每一轮都必须判分`)
    }
    input.expectation.turns.forEach((expectedTurn, index) => {
      const caseTurn = input.turns[index]
      if (expectedTurn?.runStatus === 'waiting' && isPlainObject(caseTurn) && caseTurn.actions !== undefined) {
        add(`turns[${index}].actions`, 'waiting turn 不得声明 actions（首轮缺参 gate 不能预置补参/审批动作）')
      }
    })
  }

  if (input.gate === CASE_V2_GATE) {
    if (turnsValid && input.turns.length !== 1) add('turns', '自然门禁用例必须恰有一个 input turn')
    if (turnsValid && isPlainObject(input.turns[0]) && input.turns[0].actions !== undefined) {
      add('turns[0].actions', '自然门禁用例不允许 actions（不得预置审批/补参动作）')
    }
    if (expectationValid) {
      const expectedTurn = input.expectation.turns[0]
      if (input.expectation.turns.length !== 1 || expectedTurn?.runStatus !== 'waiting') {
        add('expectation.turns[0].runStatus', '自然门禁首轮 expectation 必须是唯一的 waiting turn')
      } else {
        if (expectedTurn.maxRequests !== 0) add('expectation.turns[0].maxRequests', '自然门禁首轮必须写 maxRequests:0（零业务出站）')
        const calls = Array.isArray(expectedTurn.calls) ? expectedTurn.calls : []
        if (calls.length !== 1) {
          add('expectation.turns[0].calls', '自然门禁首轮必须恰有一个目标工具 call')
        }
        const call = calls[0]
        if (isPlainObject(call)) {
          if (call.operationStatus !== 'awaiting_input') add('expectation.turns[0].calls[0].operationStatus', '自然门禁首轮必须是 awaiting_input')
          const forms = Array.isArray(call.waitForms) ? call.waitForms : []
          if (forms.length === 0) add('expectation.turns[0].calls[0].waitForms', '自然门禁首轮必须声明缺参 waitForm')
          forms.forEach((form, formIndex) => {
            if (isPlainObject(form) && form.domains === undefined) {
              add(`expectation.turns[0].calls[0].waitForms[${formIndex}].domains`, '自然门禁首轮必须为每个 missing 字段声明 domains 约束子集')
            }
          })
        }
      }
    }
  }

  return { errors, meta }
}

export function summarizeCaseMetas(metas, fixtureStats = {}) {
  const v2 = metas.filter((meta) => meta.version === 'v2')
  const layers = { l2: 0, l3Core: 0, observation: 0, holdout: 0 }
  for (const meta of v2) {
    if (meta.layer === 'l2') layers.l2 += 1
    else if (meta.layer === 'l3-core') layers.l3Core += 1
    else if (meta.layer === 'observation') layers.observation += 1
    else if (meta.layer === 'holdout') layers.holdout += 1
  }
  return {
    totalCases: metas.length,
    versions: { v2: v2.length },
    l2: layers.l2,
    l3Core: layers.l3Core,
    observation: layers.observation,
    holdout: layers.holdout,
    migrationSet: layers.l2 + layers.l3Core,
    gateCases: metas.filter((meta) => meta.gate === CASE_V2_GATE).length,
    fixtureFiles: fixtureStats.fixtureFiles ?? 0,
    routes: fixtureStats.routeCount ?? 0,
    v2Routes: fixtureStats.v2Routes ?? 0,
    resources: fixtureStats.resources ?? 0,
    resourceRecords: fixtureStats.resourceRecords ?? 0,
  }
}

/** v2-only lint：非 v2 case/fixture 明确报错，不静默跳过。 */
export function lintCasesV2({ casesDir, fixturesDir }) {
  const errors = []
  const resolvedCases = resolve(casesDir)
  const resolvedFixtures = resolve(fixturesDir ?? join(dirname(resolvedCases), 'fixtures'))
  if (!existsSync(resolvedCases) || !statSync(resolvedCases).isDirectory()) {
    errors.push({ file: 'cases', key: 'dir', reason: `目录不存在：${resolvedCases}` })
    return { errors, caseCount: 0, fixtureCount: 0, summary: summarizeCaseMetas([], {}) }
  }
  const files = readdirSync(resolvedCases)
    .filter((name) => name.endsWith('.json'))
    .sort()
  if (files.length === 0) errors.push({ file: 'cases', key: 'dir', reason: `目录里没有 *.json：${resolvedCases}` })
  const seenIds = new Map()
  const metas = []
  for (const fileName of files) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(join(resolvedCases, fileName), 'utf8'))
    } catch (error) {
      errors.push({ file: fileName, key: 'json', reason: `不是合法 JSON（${error instanceof Error ? error.message : String(error)}）` })
      continue
    }
    if (!isPlainObject(parsed) || parsed.schemaVersion !== CASE_V2_SCHEMA_VERSION) {
      errors.push({ file: fileName, key: 'schemaVersion', reason: 'legacy eval v1 case is not supported; schemaVersion:2 required' })
      continue
    }
    const result = validateCaseV2Document(parsed, {
      fileName,
      seenIds,
      groups: DEFAULT_CASE_GROUPS,
      actionTriggers: DEFAULT_ACTION_TRIGGERS,
      actionDecisions: DEFAULT_ACTION_DECISIONS,
    })
    errors.push(...result.errors)
    metas.push({ ...result.meta, fixture: parsed.fixture ?? parsed.id })
  }
  const stats = { fixtureFiles: 0, routeCount: 0, v2Routes: 0, resources: 0, resourceRecords: 0 }
  const addFixtureError = (key, reason) => errors.push({ file: 'fixtures', key, reason })
  if (!existsSync(resolvedFixtures) || !statSync(resolvedFixtures).isDirectory()) addFixtureError('fixtures', `目录不存在：${resolvedFixtures}`)
  else {
    const check = (routesPath, label) => {
      let doc
      try {
        doc = JSON.parse(readFileSync(routesPath, 'utf8'))
      } catch (error) {
        addFixtureError(`${label}json`, `routes.json 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`)
        return
      }
      if (!looksLikeFixtureDocument(doc)) {
        addFixtureError(`${label}schemaVersion`, 'legacy fixture v1 is not supported; schemaVersion:2 required')
        return
      }
      const validated = validateFixtureV2(doc)
      for (const issue of validated.issues) {
        const key = issue.path === '$' ? 'fixture' : issue.path.startsWith('$.') ? issue.path.slice(2) : issue.path
        addFixtureError(`${label}${key}`, issue.message)
      }
      const routes = Array.isArray(doc.routes) ? doc.routes.length : 0
      const resourcesObj = isPlainObject(doc.resources) ? doc.resources : {}
      stats.fixtureFiles += 1
      stats.routeCount += routes
      stats.v2Routes += routes
      stats.resources += Object.keys(resourcesObj).length
      stats.resourceRecords += Object.values(resourcesObj).reduce((total, list) => total + (Array.isArray(list) ? list.length : 0), 0)
    }
    const single = join(resolvedFixtures, 'routes.json')
    if (existsSync(single)) check(single, '')
    else {
      const seen = new Set()
      for (const meta of metas) {
        const key = meta.fixture
        if (typeof key !== 'string' || key.length === 0 || seen.has(key)) continue
        seen.add(key)
        const routesPath = join(resolvedFixtures, key, 'routes.json')
        if (!existsSync(routesPath)) {
          addFixtureError(`${key}.routes`, `缺少夹具：${routesPath}`)
          continue
        }
        check(routesPath, `${key}.`)
      }
    }
  }
  return {
    errors,
    caseCount: files.length,
    fixtureCount: stats.routeCount,
    summary: summarizeCaseMetas(metas, { ...stats, fixtureFiles: stats.fixtureFiles, routeCount: stats.routeCount }),
  }
}

export function actionsToSteps(actions) {
  if (!Array.isArray(actions)) return []
  return actions.map((action) => {
    if (action.on === 'pendingApproval') return { type: 'decide', decision: action.decision }
    return { type: 'submitInput', values: clone(action.values) }
  })
}

/**
 * 默认脚本：把 expectation 的每轮 calls（按 provided 参数）翻译成唯一一次真实 Responses 脚本。
 * 终态轮在 calls 后补一条 text 响应，供 runtime 在工具结果后请求最终答复。
 */
export function scriptFromExpectation(expectation) {
  const script = []
  for (const turn of expectation.turns) {
    const calls = Array.isArray(turn.calls) ? turn.calls : []
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex]
      script.push({
        toolCalls: [
          {
            id: `call_${script.length}_${callIndex}`,
            name: call.toolName,
            arguments: clone(call.provided),
          },
        ],
      })
    }
    if (turn.runStatus !== 'waiting') script.push({ text: '评测完成。' })
  }
  return script
}

/**
 * 离线执行一条 v2 case：真实 server + 状态化 v2 fixture + scripted model，逐轮判分。
 * options.script 可覆盖默认脚本（用于负向轨迹验证）；默认不写 evidence。
 */
export async function runCaseV2(caseSpec, options = {}) {
  const validation = validateCaseV2Document(caseSpec, { fileName: options.fileName ?? `${caseSpec?.id ?? 'case'}.json` })
  if (validation.errors.length > 0) {
    const error = new Error(`case v2 invalid: ${validation.errors.map((item) => `${item.key}: ${item.reason}`).join('; ')}`)
    error.name = 'CaseV2ValidationError'
    error.errors = validation.errors
    throw error
  }
  const fixturesDir = resolve(options.fixturesDir ?? DEFAULT_FIXTURES_DIR)
  const fixture = loadCaseFixture(fixturesDir, caseSpec.id, caseSpec.fixture ?? caseSpec.id)
  if (fixture.format !== 'v2') {
    throw new Error(`case ${caseSpec.id} requires a schemaVersion:2 fixture document; loaded format=${fixture.format}`)
  }
  const { runOfflineScenario } = await import('./harness.mjs')
  const scenario = {
    id: caseSpec.id,
    layer: caseSpec.layer,
    fixtureDocument: fixture.value,
    clockNow: fixture.value.clock?.now,
    ...(caseSpec.permissions === undefined ? {} : { permissions: [...caseSpec.permissions] }),
    turns: caseSpec.turns.map((turn) => ({ input: turn.input, steps: actionsToSteps(turn.actions) })),
    script: options.script ?? scriptFromExpectation(caseSpec.expectation),
    expectation: caseSpec.expectation,
    ...(caseSpec.timeoutMs === undefined ? {} : { timeoutMs: caseSpec.timeoutMs }),
    ...(options.capsetDir === undefined ? {} : { capsetDir: options.capsetDir }),
    ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
    ...(options.evidenceRoot === undefined ? {} : { evidenceRoot: options.evidenceRoot }),
  }
  try {
    const result = await runOfflineScenario(scenario, options.evidenceRoot === undefined ? {} : { evidenceRoot: options.evidenceRoot })
    return {
      id: caseSpec.id,
      layer: caseSpec.layer,
      fixtureId: fixture.value.fixtureId,
      passed: result.verdict?.passed === true,
      summary: result.verdict?.summary ?? 'FAIL',
      verdict: result.verdict,
      failures: result.verdict?.failures ?? [],
      trajectory: result.trajectory,
      exchanges: result.exchanges,
      meta: result.meta,
      state: result.state,
      durationMs: result.durationMs,
      error: null,
    }
  } catch (error) {
    return {
      id: caseSpec.id,
      layer: caseSpec.layer,
      fixtureId: fixture.value.fixtureId,
      passed: false,
      summary: 'FAIL',
      verdict: null,
      failures: [
        {
          code: 'harness.run_error',
          category: 'harness',
          message: error instanceof Error ? error.message : String(error),
        },
      ],
      trajectory: null,
      exchanges: [],
      meta: null,
      state: null,
      durationMs: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 运行 casesDir 下的 v2 cases；遇到非 schemaVersion:2 case 显式抛错拒绝（不再跳过）。
 */
export async function runSuiteV2(options = {}) {
  const casesDir = resolve(options.casesDir)
  const fixturesDir = resolve(options.fixturesDir ?? join(casesDir, '..', 'fixtures'))
  if (!existsSync(casesDir) || !statSync(casesDir).isDirectory()) throw new Error(`cases directory not found: ${casesDir}`)
  const only =
    options.only === undefined
      ? undefined
      : new Set(
          String(options.only)
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        )
  const files = readdirSync(casesDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
  const results = []
  for (const fileName of files) {
    const parsed = JSON.parse(readFileSync(join(casesDir, fileName), 'utf8'))
    if (!isPlainObject(parsed) || parsed.schemaVersion !== 2) {
      throw new Error(`legacy eval v1 case is no longer supported; schemaVersion:2 required: ${fileName}`)
    }
    if (only !== undefined && !only.has(parsed.id)) continue
    const result = await runCaseV2(parsed, {
      fileName,
      fixturesDir,
      capsetDir: options.capsetDir,
      evidenceRoot: options.evidenceRoot,
      modelId: options.modelId,
      script: options.script,
    })
    results.push(result)
  }
  return {
    total: results.length,
    passed: results.filter((item) => item.passed).length,
    failed: results.filter((item) => !item.passed).length,
    results,
  }
}
