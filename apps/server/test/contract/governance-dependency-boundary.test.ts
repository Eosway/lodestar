import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import type { ClaimLifecycleModelGrant, LifecycleModelExecutionOptions, LifecycleSyntheticModelInput } from '../../src/assembly/lifecycle-driver.js'
import * as lifecycleDriver from '../../src/assembly/lifecycle-driver.js'
import * as lifecycleCommon from '../../src/assembly/lifecycle-model-common.js'
import type { LifecycleModelExecutionOptions as CommonLifecycleModelExecutionOptions } from '../../src/assembly/lifecycle-model-common.js'
import * as governance from '../../src/assembly/governance.js'
import * as deltaBus from '../../src/run/delta-bus.js'
import * as waitIndex from '../../src/run/waits/index.js'
import * as waitService from '../../src/run/waits/wait-service.js'
import * as streamFrame from '../../src/http/stream-frame.js'
import * as wireErrors from '../../src/http/wire-errors.js'
import type { WaitWireErrorCode } from '../../src/http/wire-errors.js'
import * as runtimeRoutes from '../../src/http/runtime-routes.js'
import * as scopedRoutes from '../../src/http/scoped-runtime-routes.js'
import { SHARED_ROUTE_TABLE } from '../../src/http/shared-routes.js'
import * as protocolJson from '../../src/protocol/json.js'
import * as publicInputSchema from '../../src/protocol/public-input-schema.js'
import * as helpers from '../../src/store/runtime/helpers.js'

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function toPosix(value: string): string {
  return value.split(sep).join('/')
}

function sourceFile(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function relativeSpecifiers(file: string): string[] {
  const parsed = sourceFile(file)
  const specifiers: string[] = []
  for (const statement of parsed.statements) {
    if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier !== undefined) {
      if (ts.isStringLiteral(statement.moduleSpecifier)) specifiers.push(statement.moduleSpecifier.text)
    }
  }
  return specifiers
}

function resolveRelativeTypeScript(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const base = resolve(dirname(fromFile), specifier)
  const candidates = base.endsWith('.js') ? [base.slice(0, -3) + '.ts'] : [base + '.ts', resolve(base, 'index.ts')]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function productionClosure(roots: readonly string[]): { readonly visited: string[]; readonly forbidden: string[] } {
  const visited = new Set<string>()
  const queue = [...roots]
  const forbidden: string[] = []
  while (queue.length > 0) {
    const file = queue.shift()!
    if (visited.has(file)) continue
    visited.add(file)
    const rel = toPosix(relative(serverRoot, file))
    if (
      rel === 'src/http/runtime-routes.ts' ||
      rel === 'src/run/delta-bus.ts' ||
      rel.startsWith('src/store/runtime/') ||
      rel.startsWith('src/run/waits/') ||
      rel.startsWith('test/')
    ) {
      forbidden.push(rel)
    }
    for (const specifier of relativeSpecifiers(file)) {
      const target = resolveRelativeTypeScript(file, specifier)
      if (target !== undefined && !visited.has(target)) queue.push(target)
    }
  }
  return { visited: [...visited].map((file) => toPosix(relative(serverRoot, file))).sort(), forbidden: forbidden.sort() }
}

function importedNames(file: string): string[] {
  const parsed = sourceFile(file)
  const names: string[] = []
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const clause = statement.importClause
    if (clause === undefined) continue
    if (clause.name !== undefined) names.push(clause.name.text)
    if (clause.namedBindings !== undefined) {
      if (ts.isNamespaceImport(clause.namedBindings)) names.push(clause.namedBindings.name.text)
      else for (const element of clause.namedBindings.elements) names.push(element.name.text)
    }
  }
  return names
}

function declaredNames(file: string): string[] {
  const parsed = sourceFile(file)
  const names: string[] = []
  for (const statement of parsed.statements) {
    if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement)
    ) {
      if (statement.name !== undefined) names.push(statement.name.text)
    }
  }
  return names
}

function acceptsTypes(
  waitCode: WaitWireErrorCode,
  options: LifecycleModelExecutionOptions,
  commonOptions: CommonLifecycleModelExecutionOptions,
  input: LifecycleSyntheticModelInput,
  claim: ClaimLifecycleModelGrant
): void {
  void waitCode
  void options
  void commonOptions
  void input
  void claim
}

describe('static production dependency boundary', () => {
  it('keeps governed production closure free of legacy and test-support imports', () => {
    const roots = [resolve(serverRoot, 'src/assembly/governance.ts'), resolve(serverRoot, 'src/assembly/lifecycle-driver.ts')]
    const closure = productionClosure(roots)
    expect(closure.forbidden).toEqual([])
    expect(closure.visited).toContain('src/assembly/governance.ts')
    expect(closure.visited).toContain('src/assembly/lifecycle-model-common.ts')
    expect(closure.visited).toContain('src/http/scoped-runtime-routes.ts')

    const governanceFile = resolve(serverRoot, 'src/assembly/governance.ts')
    const driverFile = resolve(serverRoot, 'src/assembly/lifecycle-driver.ts')
    const forbiddenGovernanceNames = [
      'createGovernanceAssembly',
      'createLifecycleGovernanceAssembly',
      'createLifecycleModelExecution',
      'openGovernedSqliteStore',
      'openLifecycleGovernedSqliteStore',
    ]
    expect(importedNames(governanceFile).filter((name) => forbiddenGovernanceNames.includes(name))).toEqual([])
    expect(declaredNames(governanceFile).filter((name) => forbiddenGovernanceNames.includes(name))).toEqual([])
    expect(importedNames(driverFile)).not.toContain('createLifecycleModelExecution')
    expect(declaredNames(driverFile)).not.toContain('createLifecycleModelExecution')
    expect(declaredNames(driverFile)).not.toContain('createGovernanceAssembly')
    expect(declaredNames(driverFile)).not.toContain('createLifecycleGovernanceAssembly')
    const driverStatements = sourceFile(driverFile).statements
    expect(driverStatements.some((statement) => ts.isExportDeclaration(statement) && statement.exportClause === undefined)).toBe(false)
  })

  it('keeps SHARED_ROUTE_TABLE at exactly 15 routes in order', () => {
    expect(SHARED_ROUTE_TABLE).toEqual([
      { name: 'runs.waits', method: 'GET', path: '/runs/:runId/waits' },
      { name: 'runs.detail', method: 'GET', path: '/runs/:runId' },
      { name: 'runs.snapshot', method: 'GET', path: '/runs/:runId/snapshot' },
      { name: 'wait.decision', method: 'POST', path: '/runs/:runId/waits/:waitId/decision' },
      { name: 'wait.input', method: 'POST', path: '/runs/:runId/waits/:waitId/input' },
      { name: 'runs.create', method: 'POST', path: '/runs' },
      { name: 'runs.cancel', method: 'POST', path: '/runs/:runId/cancel' },
      { name: 'runs.reauthorize', method: 'POST', path: '/runs/:runId/reauthorize' },
      { name: 'conversations.create', method: 'POST', path: '/conversations' },
      { name: 'conversations.list', method: 'GET', path: '/conversations' },
      { name: 'conversations.detail', method: 'GET', path: '/conversations/:conversationId' },
      { name: 'conversations.patch', method: 'PATCH', path: '/conversations/:conversationId' },
      { name: 'capabilities', method: 'GET', path: '/capabilities' },
      { name: 'conversations.entries', method: 'GET', path: '/conversations/:conversationId/entries' },
      { name: 'events', method: 'GET', path: '/runs/:runId/events' },
    ])
  })
})

describe('legacy export identity', () => {
  it('preserves legacy helper and stream-frame exports without internal leaks', () => {
    expect(helpers.isPlainObject).toBe(protocolJson.isPlainObject)
    expect(helpers.canonicalJson).toBe(protocolJson.canonicalJson)
    expect(helpers.sha256Hex).toBe(protocolJson.sha256Hex)
    expect(helpers.requestBodyDigest).toBe(protocolJson.requestBodyDigest)
    expect(helpers.projectPublicInputSchema).toBe(publicInputSchema.projectPublicInputSchema)
    expect(Object.hasOwn(helpers, 'utf8ByteLength')).toBe(false)
    for (const name of [
      'FIELD_SCHEMA_KEYS',
      'FORM_SCHEMA_MAX_BYTES',
      'FORM_TITLE_MAX_CHARS',
      'FORM_DESCRIPTION_MAX_CHARS',
      'buildSafeEnumLabels',
      'collectSchemaNodes',
    ]) {
      expect(Object.hasOwn(helpers, name)).toBe(false)
    }

    expect(deltaBus.MAX_SSE_DELTA_FRAME_BYTES).toBe(streamFrame.MAX_SSE_DELTA_FRAME_BYTES)
    expect(deltaBus.MAX_SSE_PENDING_BYTES).toBe(streamFrame.MAX_SSE_PENDING_BYTES)
    expect(deltaBus.MAX_SSE_PENDING_FRAMES).toBe(streamFrame.MAX_SSE_PENDING_FRAMES)
    expect(deltaBus.MAX_SSE_DELTA_FRAME_BYTES).toBe(64 * 1024)
    expect(deltaBus.MAX_SSE_PENDING_BYTES).toBe(256 * 1024)
    expect(deltaBus.MAX_SSE_PENDING_FRAMES).toBe(256)
    expect(deltaBus.serializeTransientEvent).toBe(streamFrame.serializeTransientEvent)
    expect(deltaBus.measureTransientEventBytes).toBe(streamFrame.measureTransientEventBytes)
    expect(deltaBus.serializeMessageDeltaEvent).toBe(streamFrame.serializeMessageDeltaEvent)
    expect(deltaBus.measureMessageDeltaEventBytes).toBe(streamFrame.measureMessageDeltaEventBytes)
    expect(deltaBus.EXECUTION_ATTEMPT_ID_PATTERN).toBeInstanceOf(RegExp)
    expect(typeof deltaBus.isValidTransientFrame).toBe('function')
    expect(typeof deltaBus.DeltaBus).toBe('function')
  })

  it('preserves WaitServiceError and scoped route legacy export identities', () => {
    expect(waitService.WaitServiceError).toBe(wireErrors.WaitServiceError)
    expect(waitIndex.WaitServiceError).toBe(wireErrors.WaitServiceError)
    const error = new wireErrors.WaitServiceError('invalid_wait_input', 400, { missing: ['x'], errors: [] })
    expect(error.name).toBe('WaitServiceError')
    expect(error.code).toBe('invalid_wait_input')
    expect(error.status).toBe(400)
    expect(error.details).toEqual({ missing: ['x'], errors: [] })

    expect(runtimeRoutes.createScopedRuntimeHttpServer).toBe(scopedRoutes.createScopedRuntimeHttpServer)
    expect(typeof runtimeRoutes.createRuntimeHttpServer).toBe('function')
  })

  it('preserves governance production exports and lifecycle-driver exact named exports', () => {
    expect(typeof acceptsTypes).toBe('function')
    expect(typeof governance.createModelGrantController).toBe('function')
    expect(typeof governance.createGovernedLifecycleRuntime).toBe('function')
    expect(Object.keys(governance).sort()).toEqual(['createGovernedLifecycleRuntime', 'createModelGrantController'])
    expect('createGovernanceAssembly' in governance).toBe(false)
    expect('createLifecycleGovernanceAssembly' in governance).toBe(false)

    expect(typeof lifecycleDriver.createPersistentPiModelExecution).toBe('function')
    expect(typeof lifecycleDriver.createBoundModelStream).toBe('function')
    expect(lifecycleDriver.canonicalJsonV1).toBe(lifecycleCommon.canonicalJsonV1)
    expect(lifecycleDriver.toolCatalogRevisionV1).toBe(lifecycleCommon.toolCatalogRevisionV1)
    expect(lifecycleDriver.buildModelRequestPayload).toBe(lifecycleCommon.buildModelRequestPayload)
    expect(lifecycleDriver.captureActualTranscript).toBe(lifecycleCommon.captureActualTranscript)
    expect('createLifecycleModelExecution' in lifecycleDriver).toBe(false)
    expect(Object.keys(lifecycleDriver).sort()).toEqual([
      'buildModelRequestPayload',
      'canonicalJsonV1',
      'captureActualTranscript',
      'createBoundModelStream',
      'createPersistentPiModelExecution',
      'toolCatalogRevisionV1',
    ])
  })
})
