import {
  LodestarError,
  WIRE_ERROR_CODES,
  createLodestarClient,
  errorForStatus,
  identityHeaders,
  type EventStreamCursor,
  type ReauthorizeRunOptions,
  type SubscribeEventsOptions,
} from '@eosway/lodestar-client'
import {
  IdentityEncodingError,
  formatIdentityHeader,
  formatPermissionsHeader,
  type ReauthorizeRequest,
  type ReauthorizeResponse,
  type ResumeCredentialsRequest,
  type ResumeCredentialsResponse,
  type RunAuthorizationView,
  type StreamReadyControl,
} from '@eosway/lodestar-spec'
import { useLodestarTaskRun, type AttachRunOptions, type LodestarToolState, type UseLodestarTaskRun } from '@eosway/lodestar-vue'

// @ts-expect-error `@eosway/lodestar-client/contract` 子路径已退役，不得再被解析
import '@eosway/lodestar-client/contract'
// @ts-expect-error Vue 根不得再代转出 SDK 运行时
import { createLodestarClient as vueCreateLodestarClient } from '@eosway/lodestar-vue'
// @ts-expect-error Vue 根不得再代转出 SDK 错误类型
import { LodestarError as VueLodestarError } from '@eosway/lodestar-vue'
// @ts-expect-error Vue 根不得再代转出 SDK/wire 类型
export type VueAuthorizationView = import('@eosway/lodestar-vue').RunAuthorizationView

declare const authorization: RunAuthorizationView
declare const reauthorizeRequest: ReauthorizeRequest
declare const reauthorizeResponse: ReauthorizeResponse
declare const resumeCredentialsRequest: ResumeCredentialsRequest
declare const resumeCredentialsResponse: ResumeCredentialsResponse
declare const identityPermissions: import('@eosway/lodestar-client').LodestarIdentity['permissions']
declare const streamReady: StreamReadyControl
declare const reauthorizeOptions: ReauthorizeRunOptions
declare const cursor: EventStreamCursor
declare const subscribeOptions: SubscribeEventsOptions
declare const attachOptions: AttachRunOptions
declare const toolState: LodestarToolState

const client = createLodestarClient({ baseUrl: 'https://example.test' })
const task: UseLodestarTaskRun = useLodestarTaskRun(client)

void LodestarError
void WIRE_ERROR_CODES
void errorForStatus
void identityHeaders
void IdentityEncodingError
void formatIdentityHeader
void formatPermissionsHeader
void authorization
void reauthorizeRequest
void reauthorizeResponse
void resumeCredentialsRequest
void resumeCredentialsResponse
void identityPermissions
void client.resumeRunCredentials
void streamReady
void reauthorizeOptions
void cursor
void subscribeOptions
void attachOptions
void toolState
void task
void vueCreateLodestarClient
void VueLodestarError
