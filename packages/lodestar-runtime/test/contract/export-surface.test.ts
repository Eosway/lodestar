import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import * as runtime from '../../src/index.js'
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
  ApprovedOperationRecords,
  AssistantMessageEntry,
  AssistantMessageEntryInput,
  AssistantPrivateState,
  AssistantToolCall,
  AssistantToolCallInput,
  AuditEvent,
  AuditSink,
  BusinessFailureDeclarationProblem,
  CapsetDiagnostic,
  CapsetFiles,
  CapsetIssue,
  CapsetLoadErrorOptions,
  CompileCapsetOptions,
  CompiledCapset,
  CompiledIndex,
  CompiledLeaf,
  CompiledMember,
  ConfirmationSecretState,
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
  ToolDispatchClassification,
  ToolDispatchClassificationInput,
  ToolFailureEvidence,
  ToolLoadoutItem,
  ToolProvenance,
  ToolResultEntry,
  ToolResultEntryInput,
  ToolResultOutcome,
  ToolRunResult,
  Transport,
  TransportRequest,
  TransportResponse,
  UiCommand,
  UiCommandDraft,
  UiCommandSink,
  UiCommandSinkResult,
  UiCommandSinkUnavailableReason,
  UiToolKind,
  UserInputEntry,
  UserInputEntryInput,
  UncoveredBinding,
  VerifyOperationProofForDispatchInput,
} from '../../src/index.js'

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
type Forbidden = import('../../src/index.js').endpointKey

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
  approvedoperationrecords?: ApprovedOperationRecords
  assistantmessageentry?: AssistantMessageEntry
  assistantmessageentryinput?: AssistantMessageEntryInput
  assistantprivatestate?: AssistantPrivateState
  assistanttoolcall?: AssistantToolCall
  assistanttoolcallinput?: AssistantToolCallInput
  auditevent?: AuditEvent
  auditsink?: AuditSink
  businessfailuredeclarationproblem?: BusinessFailureDeclarationProblem
  capsetdiagnostic?: CapsetDiagnostic
  capsetfiles?: CapsetFiles
  capsetissue?: CapsetIssue
  capsetloaderroroptions?: CapsetLoadErrorOptions
  compilecapsetoptions?: CompileCapsetOptions
  compiledcapset?: CompiledCapset
  compiledindex?: CompiledIndex
  compiledleaf?: CompiledLeaf
  compiledmember?: CompiledMember
  confirmationsecretstate?: ConfirmationSecretState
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
  tooldispatchclassification?: ToolDispatchClassification
  tooldispatchclassificationinput?: ToolDispatchClassificationInput
  toolfailureevidence?: ToolFailureEvidence
  toolloadoutitem?: ToolLoadoutItem
  toolprovenance?: ToolProvenance
  toolresultentry?: ToolResultEntry
  toolresultentryinput?: ToolResultEntryInput
  toolresultoutcome?: ToolResultOutcome
  toolrunresult?: ToolRunResult
  transport?: Transport
  transportrequest?: TransportRequest
  transportresponse?: TransportResponse
  uicommand?: UiCommand
  uicommanddraft?: UiCommandDraft
  uicommandsink?: UiCommandSink
  uicommandsinkresult?: UiCommandSinkResult
  uicommandsinkunavailablereason?: UiCommandSinkUnavailableReason
  uitoolkind?: UiToolKind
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
      'EVENT_PAYLOAD_MAX_BYTES',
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
      'UI_COMMAND_ISSUED_TEXT',
      'UI_TOOL_KINDS',
      'USER_INPUT_MAX_CHARS',
      'applyExtract',
      'applyMapping',
      'approvedOperationEligibilityProblem',
      'assertOperationDispatchRequest',
      'assertOperationDispatchResult',
      'bindingLabel',
      'businessFailureDeclarationProblem',
      'chartHintOf',
      'classifyToolDispatchOutcome',
      'compileCapset',
      'compileIndex',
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
      'dataScopeReport',
      'diffSystemRevision',
      'endpointLabel',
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
      'signOperationProof',
      'summarizeOutput',
      'summaryCoverageClosure',
      'toSessionEntryView',
      'toSessionEntryViews',
      'validateEventPayload',
      'validateManifest',
      'validateSummaryCoverage',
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
      'approvedoperationrecords',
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
      'compilecapsetoptions',
      'compiledcapset',
      'compiledindex',
      'compiledleaf',
      'compiledmember',
      'confirmationsecretstate',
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
      'tooldispatchclassification',
      'tooldispatchclassificationinput',
      'toolfailureevidence',
      'toolloadoutitem',
      'toolprovenance',
      'toolresultentry',
      'toolresultentryinput',
      'toolresultoutcome',
      'toolrunresult',
      'transport',
      'transportrequest',
      'transportresponse',
      'uicommand',
      'uicommanddraft',
      'uicommandsink',
      'uicommandsinkresult',
      'uicommandsinkunavailablereason',
      'uitoolkind',
      'uncoveredbinding',
      'verifyoperationprooffordispatchinput',
      'userinputentry',
      'userinputentryinput',
    ]
    expect(known).toHaveLength(129)
  })

  it('keeps endpointKey out of the package root', () => {
    // 类型侧由上面那行 `@ts-expect-error` 钉住；这里钉运行时侧。
    const forbidden: Forbidden | undefined = undefined
    expect(forbidden).toBeUndefined()
    expect(Object.keys(runtime)).not.toContain('endpointKey')
    expect(typeof (runtime as Record<string, unknown>).endpointKey).toBe('undefined')
  })

  it('retires old public symbols from runtime/spec/core/client/vue sources (internal exec allowlist only)', () => {
    const runtimeRoot = fileURLToPath(new URL('../..', import.meta.url))
    const repoRoot = join(runtimeRoot, '..', '..')
    const files = (dir: string): string[] => {
      const out: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          out.push(...files(full))
        } else if (entry.name.endsWith('.ts')) out.push(full)
      }
      return out
    }
    const retiredRuntime = [
      'DEFAULT_ASSEMBLE_BUDGET',
      'DEFAULT_RESULT_LIMITS',
      'EventTranslator',
      'clampToolResult',
      'createAgent',
      'projectToolResult',
      'readAgentToolDetails',
      'signConfirmation',
      'toAgentTool',
      'toModelItems',
      'toSseFrame',
      'verifyConfirmation',
      'ConfirmationBinding',
      'ConfirmationPayload',
      'ConfirmationVerdict',
      'AgentToolDetails',
      'AssembleBudget',
      'ToolCallRecorder',
      'ToolResultRecorder',
      'ToolResultProjection',
      'TranslateOptions',
    ]
    const allow = new Set(['src/exec/policy.ts', 'src/exec/compose.ts', 'src/exec/contracts.ts', 'src/exec/run.ts', 'src/exec/verify.ts'])
    const runtimeFindings = files(join(runtimeRoot, 'src'))
      .map((file) => ({ rel: relative(runtimeRoot, file).replaceAll('\\', '/'), text: readFileSync(file, 'utf8') }))
      .filter((entry) => !allow.has(entry.rel))
      .flatMap((entry) => retiredRuntime.filter((name) => new RegExp(`\\b${name}\\b`).test(entry.text)).map((name) => `${entry.rel}: ${name}`))
    expect(runtimeFindings).toEqual([])

    const retiredSpec = [
      'TaskStatus',
      'TASK_STATUSES',
      'TERMINAL_STATUSES',
      'isTaskStatus',
      'isTerminal',
      'POLICY_CLASSES',
      'POLICY_CLASS_OF',
      'policyClassOf',
      'TASK_TRANSITIONS',
      'canTransition',
      'TOOL_POLICIES',
      'ToolPolicy',
      'policyFor',
      'STATE_TOOL_MATRIX',
      'canInvoke',
      'RUN_END_STATUSES',
      'RunEndStatus',
      'SSE_PROTOCOL_VERSION',
      'SSE_EVENT_TYPES',
      'SseEnvelope',
      'SseEventType',
      'SsePayloadMap',
      'LodestarEvent',
      'ItemPayload',
      'ItemType',
      'ItemAppendedPayload',
      'parseItem',
      'newItemId',
      'Item',
    ]
    const specFindings = files(join(repoRoot, 'packages/lodestar-spec/src')).flatMap((file) => {
      const rel = relative(repoRoot, file).replaceAll('\\', '/')
      const text = readFileSync(file, 'utf8')
      return retiredSpec.filter((name) => new RegExp(`\\b${name}\\b`).test(text)).map((name) => `${rel}: ${name}`)
    })
    expect(specFindings).toEqual([])

    const coreFindings = files(join(repoRoot, 'packages/lodestar-core/src')).flatMap((file) => {
      const rel = relative(repoRoot, file).replaceAll('\\', '/')
      const text = readFileSync(file, 'utf8')
      return ['compose', 'PlanContext', 'ToolRef', 'TaskStatus', 'policyFor', 'isTaskStatus']
        .filter((name) => new RegExp(`\\b${name}\\b`).test(text))
        .map((name) => `${rel}: ${name}`)
    })
    expect(coreFindings).toEqual([])

    const hostSeam = /\b(RuntimeContext|StepCounter|ToolRunResult|runTool|ToolCall)\b/
    const publicFindings = ['packages/lodestar-spec/src', 'packages/lodestar-client/src', 'packages/lodestar-vue/src'].flatMap((dir) =>
      files(join(repoRoot, dir))
        .filter((file) => hostSeam.test(readFileSync(file, 'utf8')))
        .map((file) => relative(repoRoot, file))
    )
    expect(publicFindings).toEqual([])
  })
})
