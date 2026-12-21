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
 * The legacy RunHub / MemoryRunStore / SqliteRunStore / createHttpServer surface stays permanently retired.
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
    expect(typeof root.createRuntimeHttpServer).toBe('function')
  })

  it('keeps the runtime mount surface reachable as types', () => {
    expect(describeSurface({})).toBe('')
  })
})
