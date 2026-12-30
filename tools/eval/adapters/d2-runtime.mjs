/**
 * D2 薄适配层：唯一允许接触产品的 tools/eval 模块。
 * 只经公开入口：server 仅 governed 子路径（startGovernedServer），persistence 仅 sqlite 子路径，
 * runtime 仅公开 root，capset 仅公开 root/node；不读取 server src、不相对 import dist、
 * 不调用 compose/openRuntimeStore/私有注入面，也不使用私表授权。
 */
import { isIP } from 'node:net'

import { createFetchTransport } from '@eosway/lodestar-runtime'
import { loadCapset } from '@eosway/lodestar-capset/node'
import { enableLifecycleGovernance, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import { startGovernedServer } from '@eosway/lodestar-server/governed'
import { HTTP_ERROR_NUMBERS, isHttpErrorCode } from '@eosway/lodestar-spec'

export function isRegisteredProtocolError(body) {
  return isHttpErrorCode(body?.code) && HTTP_ERROR_NUMBERS[body.code] === body.error
}

const TOOL_EXECUTE_ACTION = 'operation.execute'
const TOOL_EXECUTE_TARGET = /^\/runs\/[^/]+\/operations\/[^/]+\/execute$/

function requireNonBlank(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`in-process runtime requires a non-empty ${name}`)
}

function isLoopbackHost(host) {
  return host.toLowerCase() === 'localhost' || (isIP(host) === 4 && host.split('.')[0] === '127') || host === '::1' || host === '0:0:0:0:0:0:0:1'
}

function isTrustedScope(scope) {
  return (
    scope !== null &&
    typeof scope === 'object' &&
    typeof scope.subjectId === 'string' &&
    scope.subjectId.trim() !== '' &&
    typeof scope.domainId === 'string' &&
    scope.domainId.trim() !== ''
  )
}

function isOperationExecuteRequest(request) {
  return request?.action === TOOL_EXECUTE_ACTION || request?.purpose === 'tool'
}

function validateToolExecuteRequest(request, trustedScope) {
  if (request.purpose !== 'tool') return 'unexpected-tool-purpose'
  if (request.action !== TOOL_EXECUTE_ACTION) return 'unexpected-tool-action'
  if (!isTrustedScope(request.scope)) return 'scope-invalid'
  if (trustedScope !== undefined && (request.scope.subjectId !== trustedScope.subjectId || request.scope.domainId !== trustedScope.domainId)) {
    return 'scope-mismatch'
  }
  if (typeof request.target !== 'string' || !TOOL_EXECUTE_TARGET.test(request.target)) return 'target-invalid'
  if (!Object.hasOwn(request, 'toolName')) return 'tool-name-missing'
  const toolName = request.toolName
  if (typeof toolName !== 'string' || toolName.trim() === '' || toolName.trim() !== toolName) return 'tool-name-invalid'
  return null
}

function granted(request, now, proofPrefix) {
  return {
    outcome: 'granted',
    scope: request.scope,
    proofRef: `${proofPrefix}-${request.action}`,
    validUntil: now + 60_000,
    fieldScope: request.fieldScope,
  }
}

function denied(reason) {
  return { outcome: 'denied', reason }
}

/** 可单独测试的 eval 治理授权宿主；只消费真实 request.toolName 与可信 scope/target。 */
export function createEvalAuthority(options = {}) {
  const authorizeTool = options.authorizeTool
  const trustedScope = options.trustedScope
  const onAuthorityDecision = options.onAuthorityDecision
  if (authorizeTool !== undefined && typeof authorizeTool !== 'function') {
    throw new Error('in-process runtime authorizeTool must be a function')
  }
  if (trustedScope !== undefined && !isTrustedScope(trustedScope)) {
    throw new Error('in-process runtime trustedScope must contain subjectId and domainId')
  }
  if (onAuthorityDecision !== undefined && typeof onAuthorityDecision !== 'function') {
    throw new Error('in-process runtime onAuthorityDecision must be a function')
  }
  return {
    async authorize(request) {
      let decision
      if (isOperationExecuteRequest(request)) {
        const invalid = validateToolExecuteRequest(request, trustedScope)
        if (invalid !== null) {
          decision = denied(invalid)
        } else if (authorizeTool !== undefined) {
          let allowed
          try {
            allowed = authorizeTool(request.toolName, request) === true
          } catch {
            allowed = false
          }
          decision = allowed ? granted(request, request.now, 'eval') : denied('permission-denied')
        } else {
          decision = granted(request, request.now, 'eval')
        }
      } else if (Object.hasOwn(request, 'toolName')) {
        decision = denied('unexpected-tool-name')
      } else if (request.purpose === 'tool') {
        decision = denied('unexpected-tool-action')
      } else {
        decision = granted(request, request.now, 'eval')
      }
      if (typeof onAuthorityDecision === 'function') onAuthorityDecision(request, decision)
      return decision
    },
  }
}

/** 启动真实 governed server，并只用公开的 persistence 精确子路径准备 v3 评测数据库。 */
export async function startEvalRuntime(options) {
  if (options === null || typeof options !== 'object') throw new Error('in-process runtime options are required')
  requireNonBlank(options.capsetDir, 'capsetDir')
  requireNonBlank(options.databasePath, 'databasePath')
  requireNonBlank(options.backendBaseUrl, 'backendBaseUrl')
  requireNonBlank(options.model?.baseUrl, 'model.baseUrl')
  requireNonBlank(options.model?.apiKey, 'model.apiKey')
  requireNonBlank(options.model?.modelId, 'model.modelId')
  const host = (options.host ?? '127.0.0.1').replace(/^\[(.+)\]$/, '$1')
  if (!isLoopbackHost(host)) throw new Error('in-process runtime requires a loopback host')
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('in-process runtime requires a valid port')
  if (options.authorizeRunExecution !== undefined && typeof options.authorizeRunExecution !== 'function') {
    throw new Error('in-process runtime authorizeRunExecution must be a function')
  }

  const env = {
    BACKEND_BASE_URL: options.backendBaseUrl,
    CAPSET_DIR: options.capsetDir,
    LODESTAR_DB_PATH: options.databasePath,
    LODESTAR_SCOPE_POLICY: options.scopePolicy ?? 'off',
    LODESTAR_WRITE_TOOLS: options.writeToolsMode ?? 'on',
    LODESTAR_APPROVAL_SWEEP_MS: String(options.approvalSweepMs ?? 60000),
    LOG_LEVEL: 'silent',
    HOST: host,
    MODEL_BASE_URL: options.model.baseUrl,
    MODEL_API_KEY: options.model.apiKey,
    MODEL_ID: options.model.modelId,
    MODEL_REASONING: String(options.model.reasoning === true),
    ...(Number.isInteger(options.model.contextWindow) ? { MODEL_CONTEXT_WINDOW: String(options.model.contextWindow) } : {}),
    ...(Number.isInteger(options.model.maxTokens) ? { MODEL_MAX_TOKENS: String(options.model.maxTokens) } : {}),
  }

  openSqliteStore(options.databasePath).close()
  enableLifecycleGovernance(options.databasePath)

  const now = () => (typeof options.clock?.now === 'function' ? options.clock.now() : Date.now())
  const authority = createEvalAuthority({
    authorizeTool: options.authorizeTool,
    trustedScope: options.trustedScope,
    onAuthorityDecision: options.onAuthorityDecision,
  })

  const started = await startGovernedServer(env, {
    signals: false,
    governanceHost: {
      clock: { now },
      observeInvalidation() {
        return () => {}
      },
      authority,
      ...(options.authorizeRunExecution === undefined ? {} : { authorizeRunExecution: (input) => options.authorizeRunExecution(input) }),
    },
    async listen(app) {
      if (port !== 0 || options.pickLoopbackPort === undefined) return app.listen({ host, port })
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const candidate = await options.pickLoopbackPort({ host })
        try {
          return await app.listen({ host, port: candidate })
        } catch (error) {
          if (error?.code !== 'EADDRINUSE') throw error
        }
      }
      throw new Error('in-process runtime could not bind a fetch-safe loopback port')
    },
  })
  let closePromise
  const close = () => {
    closePromise ??= started.close()
    return closePromise
  }
  return Object.freeze({
    baseUrl: started.address,
    port: Number(new URL(started.address).port),
    dispatchingOperations() {
      if (closePromise !== undefined) throw new Error('in-process runtime is closed')
      // No private runtime table is read by the governed adapter. The legacy narrow reading
      // stays empty until an approved observation seam exists.
      return Object.freeze([])
    },
    close,
  })
}

/** 经 runtime 公开入口创建出站 fetch transport；保留旧适配器导出，governed 路径不使用它。 */
export function createEvalFetchTransport(options) {
  return createFetchTransport(options)
}

/** 经 capset/node 公开入口加载夹具 capset（schema 由 runtime harness 读 dist JSON 提供）。 */
export async function loadEvalCapset(options) {
  return loadCapset(options)
}
