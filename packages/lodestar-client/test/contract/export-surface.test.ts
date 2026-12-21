import { describe, expect, expectTypeOf, it } from 'vitest'

import * as contract from '../../src/contract.js'
import * as index from '../../src/index.js'
import type {
  ArchiveConversationResponse,
  CapabilitiesCatalogView,
  ConversationDetail,
  ConversationListResponse,
  CreateConversationResponse,
  DecisionView,
  InvalidWaitInputDetails,
  InputSubmissionView,
  LodestarClient,
  RenameConversationResponse,
  TransientDeltaFrame,
  UiHighlightIssuedView,
  UiNavigateIssuedView,
  UiToastIssuedView,
} from '../../src/index.js'

describe('lodestar-client public surface', () => {
  it('exports the exact runtime value set from index and contract', () => {
    expect(Object.keys(index).sort()).toEqual([
      'LodestarClient',
      'LodestarError',
      'WIRE_ERROR_CODES',
      'createLodestarClient',
      'errorForStatus',
      'identityHeaders',
    ])
    expect(Object.keys(contract).sort()).toEqual([
      'IdentityEncodingError',
      'LodestarClient',
      'LodestarError',
      'WIRE_ERROR_CODES',
      'createLodestarClient',
      'errorForStatus',
      'formatIdentityHeader',
      'formatPermissionsHeader',
      'identityHeaders',
    ])
  })

  it('types N2/N3 receipts without run switching keys', () => {
    expectTypeOf<Awaited<ReturnType<LodestarClient['decideApproval']>>>().toEqualTypeOf<DecisionView>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['submitForm']>>>().toEqualTypeOf<InputSubmissionView>()
    expectTypeOf<DecisionView>().not.toHaveProperty('runId')
    expectTypeOf<DecisionView>().not.toHaveProperty('resumedRunId')
    expectTypeOf<InputSubmissionView>().not.toHaveProperty('runId')
    expectTypeOf<InputSubmissionView>().not.toHaveProperty('resumedRunId')
    expectTypeOf<InputSubmissionView>().not.toHaveProperty('validationErrors')
    expectTypeOf<InvalidWaitInputDetails>().toEqualTypeOf<{
      readonly missing: readonly string[]
      readonly errors: readonly { readonly path: string; readonly message: string; readonly keyword?: string }[]
    }>()
  })

  it('exposes only the v2 issued UI views and transient frame union', () => {
    expectTypeOf<UiNavigateIssuedView>().toHaveProperty('operationId')
    expectTypeOf<UiNavigateIssuedView>().toHaveProperty('route')
    expectTypeOf<UiNavigateIssuedView>().not.toHaveProperty('target')
    expectTypeOf<UiHighlightIssuedView>().toHaveProperty('target')
    expectTypeOf<UiToastIssuedView>().toHaveProperty('text')
    expectTypeOf<TransientDeltaFrame>().toMatchTypeOf<
      | { readonly type: 'message.delta'; readonly text: string }
      | { readonly type: 'tool.call.generated'; readonly toolCallId: string; readonly index: number }
      | { readonly type: 'ui.highlight.issued'; readonly target: string }
      | { readonly type: 'ui.toast.issued'; readonly text: string }
    >()
  })

  it('restores the six W6 methods with spec DTO result types', () => {
    expectTypeOf<Awaited<ReturnType<LodestarClient['capabilities']>>>().toEqualTypeOf<CapabilitiesCatalogView>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['createConversation']>>>().toEqualTypeOf<CreateConversationResponse>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['listConversations']>>>().toEqualTypeOf<ConversationListResponse>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['getConversation']>>>().toEqualTypeOf<ConversationDetail>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['renameConversation']>>>().toEqualTypeOf<RenameConversationResponse>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['archiveConversation']>>>().toEqualTypeOf<ArchiveConversationResponse>()
    expectTypeOf<ConversationDetail['conversation']>().toHaveProperty('activeRunId')
    expectTypeOf<LodestarClient>().not.toHaveProperty('request')
  })
})
