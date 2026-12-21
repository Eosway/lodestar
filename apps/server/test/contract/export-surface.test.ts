import { describe, expect, it } from 'vitest'

import * as root from '../../src/index.js'
import type {
  CapabilitiesView,
  CapabilityTool,
  ComposeInput,
  Composed,
  CoordinatorBudgets,
  CoordinatorRuntimeOverrides,
  DevIdentityOptions,
  IdentityErrorCode,
  IdentityResolver,
  LoadedCapset,
  OpenRuntimeStoreOptions,
  RequestIdentity,
  RunCoordinator,
  RunCoordinatorOptions,
  RuntimeHttpOptions,
  RuntimeStore,
  ServerLogger,
  WaitServiceOptions,
  WaitWireErrorCode,
  WithheldCapability,
} from '../../src/index.js'

/**
 * 包根公开面的守卫：断言收窄后的精确值集合与新运行时类型可达。
 * W5c 起旧 RunHub / MemoryRunStore / SqliteRunStore / 旧 createHttpServer 永久退场。
 */
function describeSurface(input: {
  http?: RuntimeHttpOptions
  compose?: ComposeInput
  composed?: Composed
  overrides?: CoordinatorRuntimeOverrides
  runtimeStore?: RuntimeStore
  openOptions?: OpenRuntimeStoreOptions
  resolver?: IdentityResolver
  identity?: RequestIdentity
  identityCode?: IdentityErrorCode
  devOptions?: DevIdentityOptions
  capabilities?: CapabilitiesView
  tool?: CapabilityTool
  withheld?: WithheldCapability
  coordinator?: RunCoordinator
  coordinatorOptions?: RunCoordinatorOptions
  budgets?: CoordinatorBudgets
  waits?: WaitServiceOptions
  waitCode?: WaitWireErrorCode
  logger?: ServerLogger
  capset?: LoadedCapset
}): string {
  return Object.keys(input).join(',')
}

describe('package export surface', () => {
  it('exports exactly the values an embedder needs to mount the runtime API', () => {
    expect(Object.keys(root).sort()).toEqual([
      'DeltaBus',
      'IdentityError',
      'WaitService',
      'WaitServiceError',
      'compose',
      'createDevIdentityResolver',
      'createHeaderIdentityResolver',
      'createRuntimeHttpServer',
      'openRuntimeStore',
    ])
  })

  it('keeps the values as values, not as types only', () => {
    expect(typeof root.compose).toBe('function')
    expect(typeof root.openRuntimeStore).toBe('function')
    expect(typeof root.DeltaBus).toBe('function')
    expect(typeof root.WaitService).toBe('function')
    expect(typeof root.WaitServiceError).toBe('function')
    expect(typeof root.createRuntimeHttpServer).toBe('function')
    expect(typeof root.createHeaderIdentityResolver).toBe('function')
    expect(typeof root.createDevIdentityResolver).toBe('function')
    expect(typeof root.IdentityError).toBe('function')
  })

  it('keeps the runtime mount surface reachable as types', () => {
    expect(describeSurface({})).toBe('')
  })

  /** 反向判据：旧路径值与装配内部实现都不许再从包根出去。 */
  it('does not hand out retired values or assembly internals', () => {
    for (const name of [
      'RunHub',
      'MemoryRunStore',
      'SqliteRunStore',
      'createHttpServer',
      'bootstrap',
      'readSettings',
      'REQUIRED_ENV_VARS',
      'readEnum',
      'requireEnum',
      'exitProcess',
      'exitWithMessage',
      'databaseBanner',
      'createAgentRunner',
      'createModelService',
      'loadCapsetFromDisk',
      'startReconcileLoop',
      'startApprovalSweeper',
      'RunStoreAuditSink',
    ]) {
      expect(root).not.toHaveProperty(name)
    }
  })
})
