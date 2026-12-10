import { describe, expect, it } from 'vitest'

import * as runtime from '../src/index.js'
import type {
  Actor,
  AgentHistory,
  AgentToolDetails,
  AgentToolFailureDetails,
  AgentToolResultDetails,
  AssembleBudget,
  AssembleOptions,
  AssembleResult,
  AuditEvent,
  AuditSink,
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
  ConfirmationGate,
  ConfirmationInvalidReason,
  ConfirmationPayload,
  ConfirmationReply,
  ConfirmationRequest,
  ConfirmationSecretState,
  ConfirmationVerdict,
  CreateAgentOptions,
  DataScopeEndpoint,
  DataScopePolicy,
  DataScopeReport,
  FetchTransportOptions,
  HistoryTurn,
  InputCheck,
  InputValidator,
  MappingContext,
  MemberCompileInput,
  MissingMember,
  OutputCheck,
  OutputValidator,
  PendingVerify,
  RedactResult,
  RegisteredTool,
  RuntimeContext,
  RuntimeTask,
  SchemaSet,
  StepCounter,
  ToolCall,
  ToolCallRecorder,
  ToolProvenance,
  ToolResultLimits,
  ToolResultProjection,
  ToolResultRecorder,
  ToolRunResult,
  TranslateOptions,
  Transport,
  TransportRequest,
  TransportResponse,
  UncoveredBinding,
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
  agenthistory?: AgentHistory
  agenttooldetails?: AgentToolDetails
  agenttoolfailuredetails?: AgentToolFailureDetails
  agenttoolresultdetails?: AgentToolResultDetails
  assemblebudget?: AssembleBudget
  assembleoptions?: AssembleOptions
  assembleresult?: AssembleResult
  auditevent?: AuditEvent
  auditsink?: AuditSink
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
  confirmationgate?: ConfirmationGate
  confirmationinvalidreason?: ConfirmationInvalidReason
  confirmationpayload?: ConfirmationPayload
  confirmationreply?: ConfirmationReply
  confirmationrequest?: ConfirmationRequest
  confirmationsecretstate?: ConfirmationSecretState
  confirmationverdict?: ConfirmationVerdict
  createagentoptions?: CreateAgentOptions
  datascopeendpoint?: DataScopeEndpoint
  datascopepolicy?: DataScopePolicy
  datascopereport?: DataScopeReport
  fetchtransportoptions?: FetchTransportOptions
  historyturn?: HistoryTurn
  inputcheck?: InputCheck
  inputvalidator?: InputValidator
  mappingcontext?: MappingContext
  membercompileinput?: MemberCompileInput
  missingmember?: MissingMember
  outputcheck?: OutputCheck
  outputvalidator?: OutputValidator
  pendingverify?: PendingVerify
  redactresult?: RedactResult
  registeredtool?: RegisteredTool
  runtimecontext?: RuntimeContext
  runtimetask?: RuntimeTask
  schemaset?: SchemaSet
  stepcounter?: StepCounter
  toolcall?: ToolCall
  toolcallrecorder?: ToolCallRecorder
  toolprovenance?: ToolProvenance
  toolresultlimits?: ToolResultLimits
  toolresultprojection?: ToolResultProjection
  toolresultrecorder?: ToolResultRecorder
  toolrunresult?: ToolRunResult
  translateoptions?: TranslateOptions
  transport?: Transport
  transportrequest?: TransportRequest
  transportresponse?: TransportResponse
  uncoveredbinding?: UncoveredBinding
}): string {
  return Object.keys(input).join(',')
}

describe('package export surface', () => {
  it('keeps exactly the runtime values the package root promises', () => {
    expect(Object.keys(runtime).sort()).toEqual([
      'CHART_MAX_POINTS',
      'CONFIRMATION_SECRET_MAX_BYTES',
      'CapsetLoadError',
      'DEFAULT_ASSEMBLE_BUDGET',
      'DEFAULT_CONFIRMATION_WAIT_MS',
      'DEFAULT_RESULT_LIMITS',
      'EventTranslator',
      'ExtractMissError',
      'MemoryAuditSink',
      'PLACEHOLDER',
      'PathParamMissError',
      'REDACT_MAX_BYTES',
      'SSE_HEARTBEAT',
      'SUMMARY_MAX_KEYS',
      'ToolRegistry',
      'applyExtract',
      'applyMapping',
      'bindingLabel',
      'chartHintOf',
      'clampToolResult',
      'compileCapset',
      'compileIndex',
      'confirmationArgsDigest',
      'confirmationExpiry',
      'confirmationSecretProblem',
      'confirmationSecretState',
      'createAgent',
      'createFetchTransport',
      'dataScopeReport',
      'endpointLabel',
      'fillPath',
      'hashInput',
      'mapValue',
      'normalizeConfirmationSecret',
      'placeholdersOf',
      'projectChart',
      'projectToolResult',
      'readAgentToolDetails',
      'redact',
      'runTool',
      'signConfirmation',
      'summarizeOutput',
      'toAgentMessages',
      'toAgentTool',
      'toModelItems',
      'toSseFrame',
      'validateManifest',
      'verifyConfirmation',
    ])
  })

  it('keeps every type reachable from the package root', () => {
    expect(Object.keys({} as Parameters<typeof describeSurface>[0]).length).toBe(0)
    expect(describeSurface({})).toBe('')
    const known: Array<keyof Parameters<typeof describeSurface>[0]> = [
      'actor',
      'agenthistory',
      'agenttooldetails',
      'agenttoolfailuredetails',
      'agenttoolresultdetails',
      'assemblebudget',
      'assembleoptions',
      'assembleresult',
      'auditevent',
      'auditsink',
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
      'confirmationgate',
      'confirmationinvalidreason',
      'confirmationpayload',
      'confirmationreply',
      'confirmationrequest',
      'confirmationsecretstate',
      'confirmationverdict',
      'createagentoptions',
      'datascopeendpoint',
      'datascopepolicy',
      'datascopereport',
      'fetchtransportoptions',
      'historyturn',
      'inputcheck',
      'inputvalidator',
      'mappingcontext',
      'membercompileinput',
      'missingmember',
      'outputcheck',
      'outputvalidator',
      'pendingverify',
      'redactresult',
      'registeredtool',
      'runtimecontext',
      'runtimetask',
      'schemaset',
      'stepcounter',
      'toolcall',
      'toolcallrecorder',
      'toolprovenance',
      'toolresultlimits',
      'toolresultprojection',
      'toolresultrecorder',
      'toolrunresult',
      'translateoptions',
      'transport',
      'transportrequest',
      'transportresponse',
      'uncoveredbinding',
    ]
    expect(known).toHaveLength(60)
  })

  it('keeps endpointKey out of the package root', () => {
    // 类型侧由上面那行 `@ts-expect-error` 钉住；这里钉运行时侧。
    const forbidden: Forbidden | undefined = undefined
    expect(forbidden).toBeUndefined()
    expect(Object.keys(runtime)).not.toContain('endpointKey')
    expect(typeof (runtime as Record<string, unknown>).endpointKey).toBe('undefined')
  })
})
