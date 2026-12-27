import { describe, expect, it } from 'vitest'

import * as capset from '../../src/index.js'
import type {
  CapsetDiagnostic,
  CapsetFiles,
  CapsetIssue,
  CapsetLoadErrorOptions,
  CompileCapsetOptions,
  CompiledCapset,
  CompiledIndex,
  CompiledLeaf,
  CompiledMember,
  DataScopeEndpoint,
  DataScopePolicy,
  DataScopeReport,
  InputCheck,
  InputValidator,
  MemberCompileInput,
  MissingMember,
  OutputCheck,
  OutputValidator,
  PendingVerify,
  RegisteredTool,
  SchemaSet,
  ToolProvenance,
  ToolRegistryView,
  UncoveredBinding,
} from '../../src/index.js'

type Reachable = [
  CapsetDiagnostic,
  CapsetFiles,
  CapsetIssue,
  CapsetLoadErrorOptions,
  CompileCapsetOptions,
  CompiledCapset,
  CompiledIndex,
  CompiledLeaf,
  CompiledMember,
  DataScopeEndpoint,
  DataScopePolicy,
  DataScopeReport,
  InputCheck,
  InputValidator,
  MemberCompileInput,
  MissingMember,
  OutputCheck,
  OutputValidator,
  PendingVerify,
  RegisteredTool,
  SchemaSet,
  ToolProvenance,
  ToolRegistryView,
  UncoveredBinding,
]

// @ts-expect-error loadCapset belongs to @eosway/lodestar-capset/node, not the pure root
export type _NoRootLoadCapset = typeof import('../../src/index.js').loadCapset

describe('capset package export surface', () => {
  it('keeps exactly the pure root values and does not expose the node loader', () => {
    expect(Object.keys(capset).sort()).toEqual([
      'CapsetLoadError',
      'ToolRegistry',
      'bindingLabel',
      'compileCapset',
      'compileIndex',
      'dataScopeReport',
      'defineBinding',
      'defineCapset',
      'defineTool',
      'endpointLabel',
      'isIndexManifest',
      'validateManifest',
    ])
    expect(Object.keys(capset)).not.toContain('loadCapset')
  })

  it('exposes the registry and compilation type surface through the root', () => {
    const registry = new capset.ToolRegistry()
    const view: ToolRegistryView = registry
    expect(view.has('missing.tool')).toBe(false)
    expect(view.names()).toEqual([])
    expect(view.values()).toEqual([])
    expect(view.manifests()).toEqual([])
    const reachable: Reachable | undefined = undefined
    expect(reachable).toBeUndefined()
  })
})
