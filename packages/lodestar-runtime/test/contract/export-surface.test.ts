import { describe, expect, it } from 'vitest'

import * as runtime from '../../src/index.js'
import type { AgentSliceResult, OperationProofBinding, ProjectionSnapshot, RuntimeContext, ToolRunResult } from '../../src/index.js'

type Reachable = [AgentSliceResult, OperationProofBinding, ProjectionSnapshot, RuntimeContext, ToolRunResult]

// @ts-expect-error endpointKey stays internal to the runtime package
export type _NoEndpointKey = typeof import('../../src/index.js').endpointKey

// @ts-expect-error Capset compilation moved to @eosway/lodestar-capset
export type _NoCapsetLoadError = typeof import('../../src/index.js').CapsetLoadError
// @ts-expect-error Capset registry moved to @eosway/lodestar-capset
export type _NoToolRegistry = typeof import('../../src/index.js').ToolRegistry
// @ts-expect-error Capset compile moved to @eosway/lodestar-capset
export type _NoCompileCapset = typeof import('../../src/index.js').compileCapset
// @ts-expect-error Capset index compile moved to @eosway/lodestar-capset
export type _NoCompileIndex = typeof import('../../src/index.js').compileIndex
// @ts-expect-error Capset validation moved to @eosway/lodestar-capset
export type _NoValidateManifest = typeof import('../../src/index.js').validateManifest
// @ts-expect-error Capset diagnostics moved to @eosway/lodestar-capset
export type _NoDataScopeReport = typeof import('../../src/index.js').dataScopeReport
// @ts-expect-error Capset labels moved to @eosway/lodestar-capset
export type _NoBindingLabel = typeof import('../../src/index.js').bindingLabel
// @ts-expect-error Capset labels moved to @eosway/lodestar-capset
export type _NoEndpointLabel = typeof import('../../src/index.js').endpointLabel

describe('package export surface', () => {
  it('keeps exactly the runtime values the package root promises', () => {
    expect(Object.keys(runtime).sort()).toEqual([
      'ASSISTANT_TEXT_MAX_BYTES',
      'AgentSliceContractError',
      'CHART_MAX_BYTES',
      'CHART_MAX_POINTS',
      'CHART_MAX_POINT_CHARS',
      'CHART_MAX_SERIES',
      'CONFIRMATION_SECRET_MAX_BYTES',
      'EVENT_PAYLOAD_MAX_BYTES',
      'ExtractMissError',
      'FORBIDDEN_SESSION_ENTRY_FIELDS',
      'GovernanceBoundaryError',
      'MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS',
      'MemoryAuditSink',
      'OPERATION_PROOF_VERSION',
      'PLACEHOLDER',
      'PathParamMissError',
      'PiAgentSliceDriver',
      'REDACT_MAX_BYTES',
      'SESSION_ENTRY_FIELD_SENSITIVITY',
      'SESSION_ENTRY_KINDS',
      'SUMMARY_BOUNDARY_CLOSE',
      'SUMMARY_BOUNDARY_OPEN',
      'SUMMARY_MAX_KEYS',
      'SUMMARY_STRATEGIES',
      'SUMMARY_TEXT_MAX_BYTES',
      'SessionEntryError',
      'TOOL_ARGUMENTS_MAX_BYTES',
      'TOOL_EXECUTION_RECEIPT_CLOSE',
      'TOOL_EXECUTION_RECEIPT_OPEN',
      'TOOL_RESULT_CHART_MAX_BYTES',
      'TOOL_RESULT_CHART_MAX_POINTS',
      'TOOL_RESULT_CHART_MAX_SERIES',
      'TOOL_RESULT_OUTCOMES',
      'TOOL_RESULT_TEXT_MAX_BYTES',
      'TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES',
      'UI_COMMAND_ISSUED_TEXT',
      'UI_TOOL_KINDS',
      'USER_INPUT_MAX_CHARS',
      'applyExtract',
      'applyMapping',
      'approvedOperationEligibilityProblem',
      'assertOperationDispatchRequest',
      'assertOperationDispatchResult',
      'businessFailureDeclarationProblem',
      'chartHintOf',
      'classifyToolDispatchOutcome',
      'confirmationArgsDigest',
      'confirmationExpiry',
      'confirmationSecretProblem',
      'confirmationSecretState',
      'createAgentSliceDriver',
      'createAssistantMessageEntry',
      'createAutoToolBoundary',
      'createFetchTransport',
      'createGovernedToolBoundary',
      'createSummaryEntry',
      'createSystemRevisionEntry',
      'createToolResultEntry',
      'createUserInputEntry',
      'diffSystemRevision',
      'fillPath',
      'hashInput',
      'isUiCommand',
      'isUiToolKind',
      'issueOperationProofForApprovedOperation',
      'mapValue',
      'measureProjectionMessagesBytes',
      'measureSerializedBytes',
      'normalizeConfirmationSecret',
      'placeholdersOf',
      'projectChart',
      'projectSessionEntries',
      'readOperationProofExpiry',
      'redact',
      'redactApprovalSummary',
      'redactArguments',
      'redactToolProjection',
      'runTool',
      'sanitizeToolChart',
      'sanitizeToolResultText',
      'serializeToolUserSuppliedInputs',
      'signOperationProof',
      'summarizeOutput',
      'summaryCoverageClosure',
      'toSessionEntryView',
      'toSessionEntryViews',
      'validateEventPayload',
      'validateSummaryCoverage',
      'verifyOperationProof',
      'verifyOperationProofForDispatch',
    ])
  })

  it('keeps public types reachable and the endpointKey internal', () => {
    const reachable: Reachable | undefined = undefined
    expect(reachable).toBeUndefined()
    expect(Object.keys(runtime)).not.toContain('endpointKey')
  })

  it('retires the moved Capset compilation/validation values and keeps runtime path execution helpers', () => {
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
      expect(Object.keys(runtime)).not.toContain(name)
    }
    for (const name of ['PLACEHOLDER', 'PathParamMissError', 'fillPath', 'placeholdersOf']) {
      expect(runtime).toHaveProperty(name)
    }
  })
})
