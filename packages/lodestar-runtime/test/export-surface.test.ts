import { describe, expect, it } from 'vitest'

import * as runtime from '../src/index.js'
import type {
  Actor,
  AgentSliceAssistantFact,
  AgentSliceCommand,
  AgentSliceContractErrorCode,
  AgentSliceCoordinatorPort,
  AgentSliceDeltaObserver,
  AgentSliceDriver,
  AgentSliceFact,
  AgentSliceModelError,
  AgentSliceModelErrorKind,
  AgentSliceModelToolCallFact,
  AgentSliceRequestCapture,
  AgentSliceResolvedToolCall,
  AgentSliceResult,
  AgentSliceResultStatus,
  AgentSliceToolBatchDisposition,
  AgentSliceToolBatchFact,
  AgentSliceToolBoundary,
  AgentSliceToolRequestResolver,
  AgentSliceToolResolution,
  AgentSliceToolResultFact,
  AgentToolDetails,
  AgentToolFailureDetails,
  AgentToolResultDetails,
  ApprovedOperationRecords,
  AssistantMessageEntry,
  AssistantMessageEntryInput,
  AssistantPrivateState,
  AssistantToolCall,
  AssistantToolCallInput,
  AssembleBudget,
  AssembleOptions,
  AssembleResult,
  AuditEvent,
  AuditSink,
  BusinessFailureDeclarationProblem,
  CapsetDiagnostic,
  CapsetFiles,
  CapsetIssue,
  CapsetLoadErrorOptions,
  ClampedResult,
  CompileCapsetOptions,
  CompiledCapset,
  CompiledIndex,
  CompiledLeaf,
  CompiledMember,
  ConfirmationBinding,
  ConfirmationInvalidReason,
  ConfirmationPayload,
  ConfirmationSecretState,
  ConfirmationVerdict,
  CreateAgentOptions,
  DataScopeEndpoint,
  DataScopePolicy,
  DataScopeReport,
  DispatchUnknownReason,
  EventPayloadValidation,
  FetchTransportOptions,
  FieldSensitivity,
  FieldSensitivityRow,
  ForbiddenSessionEntryField,
  GovernanceBatchCallBinding,
  GovernanceBoundaryErrorCode,
  GovernanceDecisionRecord,
  GovernanceOperationRecord,
  GovernanceRunRecord,
  GovernanceWaitRecord,
  GovernedToolBoundaryOptions,
  InputCheck,
  InputValidator,
  MappingContext,
  MemberCompileInput,
  MissingMember,
  IssueOperationProofInput,
  NamedSystemSection,
  OperationDispatchQualificationDenial,
  OperationDispatchQualificationResult,
  OperationProofBinding,
  OperationProofEligibilityDenial,
  OperationProofIssuanceDenial,
  OperationProofIssuanceResult,
  OperationProofToken,
  OperationProofVerdict,
  OperationProofVerifyFailureReason,
  OutputCheck,
  OutputValidator,
  OperationDispatchPort,
  OperationDispatchRequest,
  OperationDispatchResult,
  PendingVerify,
  ProjectionBudget,
  ProjectionConfig,
  ProjectionFailureSignal,
  ProjectionModelConfig,
  ProjectionResult,
  ProjectionSnapshot,
  RedactionMaskOptions,
  RedactionOptions,
  RedactResult,
  RegisteredTool,
  RuntimeContext,
  RuntimeTask,
  SchemaSet,
  SessionEntry,
  SessionEntryBase,
  SessionEntryErrorCode,
  SessionEntryKind,
  StepCounter,
  SummaryCoverageCandidate,
  SummaryCoverageValidation,
  SummaryCoverageViolation,
  SummaryEntry,
  SummaryEntryInput,
  SummaryStrategy,
  SystemPolicyView,
  SystemRevisionDiff,
  SystemRevisionEntry,
  SystemRevisionEntryInput,
  SystemSectionRef,
  ToolCall,
  ToolCallRecorder,
  ToolDispatchClassification,
  ToolDispatchClassificationInput,
  ToolFailureEvidence,
  ToolLoadoutItem,
  ToolProvenance,
  ToolResultEntry,
  ToolResultEntryInput,
  ToolResultLimits,
  ToolResultOutcome,
  ToolResultProjection,
  ToolResultRecorder,
  ToolRunResult,
  TranslateOptions,
  Transport,
  TransportRequest,
  TransportResponse,
  UserInputEntry,
  UserInputEntryInput,
  UncoveredBinding,
  VerifyOperationProofForDispatchInput,
} from '../src/index.js'

/**
 * 包根的公开面：运行时键逐个列出，类型名靠一个签名引一遍。
 *
 * 为什么要有这份守卫：包根改成逐名 `export` 之后，「少写一个名字」在源码里没有任何症状，
 * 只有下游 import 才会炸；而 `endpointKey` 这类内部拼装细节一旦被顺手导出，也不会有人发现。
 * 名单来自 `dist/index.d.ts`（89 个导出 = 40 运行时键 + 49 个类型），不靠猜。
 */
// `endpointKey` 是 `bindingLabel` 的实现细节，不得从包根导出：这一行在它被导出时会变成
// 「未使用的 @ts-expect-error」而编译失败——两个方向都钉住。
// @ts-expect-error 包根没有 endpointKey
type Forbidden = import('../src/index.js').endpointKey

function describeSurface(input: {
  actor?: Actor
  agentsliceassistantfact?: AgentSliceAssistantFact
  agentslicecommand?: AgentSliceCommand
  agentslicecontracterrorcode?: AgentSliceContractErrorCode
  agentslicecoordinatorport?: AgentSliceCoordinatorPort
  agentslicedeltaobserver?: AgentSliceDeltaObserver
  agentslicedriver?: AgentSliceDriver
  agentslicefact?: AgentSliceFact
  agentslicemodelerror?: AgentSliceModelError
  agentslicemodelerrorkind?: AgentSliceModelErrorKind
  agentslicemodeltoolcallfact?: AgentSliceModelToolCallFact
  agentslicerequestcapture?: AgentSliceRequestCapture
  agentsliceresolvedtoolcall?: AgentSliceResolvedToolCall
  agentsliceresult?: AgentSliceResult
  agentsliceresultstatus?: AgentSliceResultStatus
  agentslicetoolbatchdisposition?: AgentSliceToolBatchDisposition
  agentslicetoolbatchfact?: AgentSliceToolBatchFact
  agentslicetoolboundary?: AgentSliceToolBoundary
  agentslicetoolrequestresolver?: AgentSliceToolRequestResolver
  agentslicetoolresolution?: AgentSliceToolResolution
  agentslicetoolresultfact?: AgentSliceToolResultFact
  agenttooldetails?: AgentToolDetails
  agenttoolfailuredetails?: AgentToolFailureDetails
  agenttoolresultdetails?: AgentToolResultDetails
  approvedoperationrecords?: ApprovedOperationRecords
  assistantmessageentry?: AssistantMessageEntry
  assistantmessageentryinput?: AssistantMessageEntryInput
  assistantprivatestate?: AssistantPrivateState
  assistanttoolcall?: AssistantToolCall
  assistanttoolcallinput?: AssistantToolCallInput
  assemblebudget?: AssembleBudget
  assembleoptions?: AssembleOptions
  assembleresult?: AssembleResult
  auditevent?: AuditEvent
  auditsink?: AuditSink
  businessfailuredeclarationproblem?: BusinessFailureDeclarationProblem
  capsetdiagnostic?: CapsetDiagnostic
  capsetfiles?: CapsetFiles
  capsetissue?: CapsetIssue
  capsetloaderroroptions?: CapsetLoadErrorOptions
  clampedresult?: ClampedResult
  compilecapsetoptions?: CompileCapsetOptions
  compiledcapset?: CompiledCapset
  compiledindex?: CompiledIndex
  compiledleaf?: CompiledLeaf
  compiledmember?: CompiledMember
  confirmationbinding?: ConfirmationBinding
  confirmationinvalidreason?: ConfirmationInvalidReason
  confirmationpayload?: ConfirmationPayload
  confirmationsecretstate?: ConfirmationSecretState
  confirmationverdict?: ConfirmationVerdict
  createagentoptions?: CreateAgentOptions
  datascopeendpoint?: DataScopeEndpoint
  datascopepolicy?: DataScopePolicy
  datascopereport?: DataScopeReport
  dispatchunknownreason?: DispatchUnknownReason
  eventpayloadvalidation?: EventPayloadValidation
  fetchtransportoptions?: FetchTransportOptions
  fieldsensitivity?: FieldSensitivity
  fieldsensitivityrow?: FieldSensitivityRow
  forbiddensessionentryfield?: ForbiddenSessionEntryField
  governancebatchcallbinding?: GovernanceBatchCallBinding
  governanceboundaryerrorcode?: GovernanceBoundaryErrorCode
  governancedecisionrecord?: GovernanceDecisionRecord
  governanceoperationrecord?: GovernanceOperationRecord
  governancerunrecord?: GovernanceRunRecord
  governancewaitrecord?: GovernanceWaitRecord
  governedtoolboundaryoptions?: GovernedToolBoundaryOptions
  inputcheck?: InputCheck
  inputvalidator?: InputValidator
  mappingcontext?: MappingContext
  membercompileinput?: MemberCompileInput
  missingmember?: MissingMember
  issueoperationproofinput?: IssueOperationProofInput
  namedsystemsession?: NamedSystemSection
  operationdispatchqualificationdenial?: OperationDispatchQualificationDenial
  operationdispatchqualificationresult?: OperationDispatchQualificationResult
  operationproofbinding?: OperationProofBinding
  operationproofeligibilitydenial?: OperationProofEligibilityDenial
  operationproofissuancedenial?: OperationProofIssuanceDenial
  operationproofissuanceresult?: OperationProofIssuanceResult
  operationprooftoken?: OperationProofToken
  operationproofverdict?: OperationProofVerdict
  operationproofverifyfailurereason?: OperationProofVerifyFailureReason
  outputcheck?: OutputCheck
  outputvalidator?: OutputValidator
  operationdispatchport?: OperationDispatchPort
  operationdispatchrequest?: OperationDispatchRequest
  operationdispatchresult?: OperationDispatchResult
  pendingverify?: PendingVerify
  projectionbudget?: ProjectionBudget
  projectionconfig?: ProjectionConfig
  projectionfailuresignal?: ProjectionFailureSignal
  projectionmodelconfig?: ProjectionModelConfig
  projectionresult?: ProjectionResult
  projectionsnapshot?: ProjectionSnapshot
  redactionmaskoptions?: RedactionMaskOptions
  redactionoptions?: RedactionOptions
  redactresult?: RedactResult
  registeredtool?: RegisteredTool
  runtimecontext?: RuntimeContext
  runtimetask?: RuntimeTask
  schemaset?: SchemaSet
  sessionentry?: SessionEntry
  sessionentrybase?: SessionEntryBase
  sessionentryerrorcode?: SessionEntryErrorCode
  sessionentrykind?: SessionEntryKind
  stepcounter?: StepCounter
  summarycoveragecandidate?: SummaryCoverageCandidate
  summarycoveragevalidation?: SummaryCoverageValidation
  summarycoverageviolation?: SummaryCoverageViolation
  summaryentry?: SummaryEntry
  summaryentryinput?: SummaryEntryInput
  summarystrategy?: SummaryStrategy
  systempolicyview?: SystemPolicyView
  systemrevisiondiff?: SystemRevisionDiff
  systemrevisionentry?: SystemRevisionEntry
  systemrevisionentryinput?: SystemRevisionEntryInput
  systemsectionref?: SystemSectionRef
  toolcall?: ToolCall
  toolcallrecorder?: ToolCallRecorder
  tooldispatchclassification?: ToolDispatchClassification
  tooldispatchclassificationinput?: ToolDispatchClassificationInput
  toolfailureevidence?: ToolFailureEvidence
  toolloadoutitem?: ToolLoadoutItem
  toolprovenance?: ToolProvenance
  toolresultentry?: ToolResultEntry
  toolresultentryinput?: ToolResultEntryInput
  toolresultlimits?: ToolResultLimits
  toolresultoutcome?: ToolResultOutcome
  toolresultprojection?: ToolResultProjection
  toolresultrecorder?: ToolResultRecorder
  toolrunresult?: ToolRunResult
  translateoptions?: TranslateOptions
  transport?: Transport
  transportrequest?: TransportRequest
  transportresponse?: TransportResponse
  userinputentry?: UserInputEntry
  userinputentryinput?: UserInputEntryInput
  uncoveredbinding?: UncoveredBinding
  verifyoperationprooffordispatchinput?: VerifyOperationProofForDispatchInput
}): string {
  return Object.keys(input).join(',')
}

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
      'CapsetLoadError',
      'DEFAULT_ASSEMBLE_BUDGET',
      'DEFAULT_RESULT_LIMITS',
      'EVENT_PAYLOAD_MAX_BYTES',
      'EventTranslator',
      'ExtractMissError',
      'FORBIDDEN_SESSION_ENTRY_FIELDS',
      'GovernanceBoundaryError',
      'MemoryAuditSink',
      'OPERATION_PROOF_VERSION',
      'PLACEHOLDER',
      'PathParamMissError',
      'PiAgentSliceDriver',
      'REDACT_MAX_BYTES',
      'SESSION_ENTRY_FIELD_SENSITIVITY',
      'SESSION_ENTRY_KINDS',
      'SSE_HEARTBEAT',
      'SUMMARY_BOUNDARY_CLOSE',
      'SUMMARY_BOUNDARY_OPEN',
      'SUMMARY_MAX_KEYS',
      'SUMMARY_STRATEGIES',
      'SUMMARY_TEXT_MAX_BYTES',
      'SessionEntryError',
      'TOOL_ARGUMENTS_MAX_BYTES',
      'TOOL_RESULT_CHART_MAX_BYTES',
      'TOOL_RESULT_CHART_MAX_POINTS',
      'TOOL_RESULT_CHART_MAX_SERIES',
      'TOOL_RESULT_OUTCOMES',
      'TOOL_RESULT_TEXT_MAX_BYTES',
      'ToolRegistry',
      'USER_INPUT_MAX_CHARS',
      'applyExtract',
      'applyMapping',
      'approvedOperationEligibilityProblem',
      'assertOperationDispatchRequest',
      'assertOperationDispatchResult',
      'bindingLabel',
      'businessFailureDeclarationProblem',
      'chartHintOf',
      'clampToolResult',
      'classifyToolDispatchOutcome',
      'compileCapset',
      'compileIndex',
      'confirmationArgsDigest',
      'confirmationExpiry',
      'confirmationSecretProblem',
      'confirmationSecretState',
      'createAgent',
      'createAgentSliceDriver',
      'createAssistantMessageEntry',
      'createAutoToolBoundary',
      'createFetchTransport',
      'createGovernedToolBoundary',
      'createSummaryEntry',
      'createSystemRevisionEntry',
      'createToolResultEntry',
      'createUserInputEntry',
      'dataScopeReport',
      'diffSystemRevision',
      'endpointLabel',
      'fillPath',
      'hashInput',
      'issueOperationProofForApprovedOperation',
      'mapValue',
      'measureProjectionMessagesBytes',
      'measureSerializedBytes',
      'normalizeConfirmationSecret',
      'placeholdersOf',
      'projectChart',
      'projectSessionEntries',
      'projectToolResult',
      'readAgentToolDetails',
      'readOperationProofExpiry',
      'redact',
      'redactApprovalSummary',
      'redactArguments',
      'redactToolProjection',
      'runTool',
      'sanitizeToolChart',
      'sanitizeToolResultText',
      'signConfirmation',
      'signOperationProof',
      'summarizeOutput',
      'summaryCoverageClosure',
      'toAgentTool',
      'toModelItems',
      'toSessionEntryView',
      'toSessionEntryViews',
      'toSseFrame',
      'validateEventPayload',
      'validateManifest',
      'validateSummaryCoverage',
      'verifyConfirmation',
      'verifyOperationProof',
      'verifyOperationProofForDispatch',
    ])
  })

  it('keeps every type reachable from the package root', () => {
    expect(Object.keys({} as Parameters<typeof describeSurface>[0]).length).toBe(0)
    expect(describeSurface({})).toBe('')
    const known: Array<keyof Parameters<typeof describeSurface>[0]> = [
      'actor',
      'agentsliceassistantfact',
      'agentslicecommand',
      'agentslicecontracterrorcode',
      'agentslicecoordinatorport',
      'agentslicedeltaobserver',
      'agentslicedriver',
      'agentslicefact',
      'agentslicemodelerror',
      'agentslicemodelerrorkind',
      'agentslicemodeltoolcallfact',
      'agentslicerequestcapture',
      'agentsliceresolvedtoolcall',
      'agentsliceresult',
      'agentsliceresultstatus',
      'agentslicetoolbatchdisposition',
      'agentslicetoolbatchfact',
      'agentslicetoolboundary',
      'agentslicetoolrequestresolver',
      'agentslicetoolresolution',
      'agentslicetoolresultfact',
      'agenttooldetails',
      'agenttoolfailuredetails',
      'agenttoolresultdetails',
      'approvedoperationrecords',
      'assemblebudget',
      'assembleoptions',
      'assembleresult',
      'assistantmessageentry',
      'assistantmessageentryinput',
      'assistantprivatestate',
      'assistanttoolcall',
      'assistanttoolcallinput',
      'auditevent',
      'auditsink',
      'businessfailuredeclarationproblem',
      'capsetdiagnostic',
      'capsetfiles',
      'capsetissue',
      'capsetloaderroroptions',
      'clampedresult',
      'compilecapsetoptions',
      'compiledcapset',
      'compiledindex',
      'compiledleaf',
      'compiledmember',
      'confirmationbinding',
      'confirmationinvalidreason',
      'confirmationpayload',
      'confirmationsecretstate',
      'confirmationverdict',
      'createagentoptions',
      'datascopeendpoint',
      'datascopepolicy',
      'datascopereport',
      'dispatchunknownreason',
      'eventpayloadvalidation',
      'fetchtransportoptions',
      'fieldsensitivity',
      'fieldsensitivityrow',
      'forbiddensessionentryfield',
      'governancebatchcallbinding',
      'governanceboundaryerrorcode',
      'governancedecisionrecord',
      'governanceoperationrecord',
      'governancerunrecord',
      'governancewaitrecord',
      'governedtoolboundaryoptions',
      'inputcheck',
      'inputvalidator',
      'mappingcontext',
      'membercompileinput',
      'missingmember',
      'issueoperationproofinput',
      'namedsystemsession',
      'operationdispatchqualificationdenial',
      'operationdispatchqualificationresult',
      'operationproofbinding',
      'operationproofeligibilitydenial',
      'operationproofissuancedenial',
      'operationproofissuanceresult',
      'operationprooftoken',
      'operationproofverdict',
      'operationproofverifyfailurereason',
      'outputcheck',
      'outputvalidator',
      'operationdispatchport',
      'operationdispatchrequest',
      'operationdispatchresult',
      'pendingverify',
      'projectionbudget',
      'projectionconfig',
      'projectionfailuresignal',
      'projectionmodelconfig',
      'projectionresult',
      'projectionsnapshot',
      'redactionmaskoptions',
      'redactionoptions',
      'redactresult',
      'registeredtool',
      'runtimecontext',
      'runtimetask',
      'schemaset',
      'sessionentry',
      'sessionentrybase',
      'sessionentryerrorcode',
      'sessionentrykind',
      'stepcounter',
      'summarycoveragecandidate',
      'summarycoveragevalidation',
      'summarycoverageviolation',
      'summaryentry',
      'summaryentryinput',
      'summarystrategy',
      'systempolicyview',
      'systemrevisiondiff',
      'systemrevisionentry',
      'systemrevisionentryinput',
      'systemsectionref',
      'toolcall',
      'toolcallrecorder',
      'tooldispatchclassification',
      'tooldispatchclassificationinput',
      'toolfailureevidence',
      'toolloadoutitem',
      'toolprovenance',
      'toolresultentry',
      'toolresultentryinput',
      'toolresultlimits',
      'toolresultoutcome',
      'toolresultprojection',
      'toolresultrecorder',
      'toolrunresult',
      'translateoptions',
      'transport',
      'transportrequest',
      'transportresponse',
      'uncoveredbinding',
      'verifyoperationprooffordispatchinput',
      'userinputentry',
      'userinputentryinput',
    ]
    expect(known).toHaveLength(141)
  })

  it('keeps endpointKey out of the package root', () => {
    // 类型侧由上面那行 `@ts-expect-error` 钉住；这里钉运行时侧。
    const forbidden: Forbidden | undefined = undefined
    expect(forbidden).toBeUndefined()
    expect(Object.keys(runtime)).not.toContain('endpointKey')
    expect(typeof (runtime as Record<string, unknown>).endpointKey).toBe('undefined')
  })
})
