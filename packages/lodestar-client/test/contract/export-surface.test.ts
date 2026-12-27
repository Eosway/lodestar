import { describe, expect, expectTypeOf, it } from 'vitest'

import * as contract from '../../src/contract.js'
import * as index from '../../src/index.js'
import type {
  ArchiveConversationResponse,
  RunAuthorizationView,
  CapabilitiesCatalogView,
  ConversationDetail,
  ConversationListResponse,
  CreateConversationResponse,
  DecisionView,
  InputSubmissionView,
  LodestarClient,
  RenameConversationResponse,
  TransientDeltaFrame,
  UiHighlightIssuedView,
  UiNavigateIssuedView,
  UiToastIssuedView,
} from '../../src/index.js'

describe('public package surface', () => {
  it('exports the exact runtime values from the root and wrapper contract', () => {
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

  it('exposes typed client contracts without legacy switching keys or a generic request method', () => {
    expectTypeOf<import('../../src/contract.js').RunAuthorizationView>().toEqualTypeOf<RunAuthorizationView>()
    expectTypeOf<RunAuthorizationView>().toEqualTypeOf<import('@eosway/lodestar-spec').RunAuthorizationView>()
    expectTypeOf<RunAuthorizationView>().toHaveProperty('state')
    expectTypeOf<RunAuthorizationView>().toHaveProperty('blockId')
    expectTypeOf<RunAuthorizationView>().toHaveProperty('requestRevision')
    expectTypeOf<RunAuthorizationView>().toHaveProperty('deadline')
    expectTypeOf<LodestarClient>().not.toHaveProperty('request')
    expectTypeOf<Awaited<ReturnType<LodestarClient['decideApproval']>>>().toEqualTypeOf<DecisionView>()
    expectTypeOf<DecisionView>().not.toHaveProperty('runId')
    expectTypeOf<DecisionView>().not.toHaveProperty('resumedRunId')
    expectTypeOf<Awaited<ReturnType<LodestarClient['submitForm']>>>().toEqualTypeOf<InputSubmissionView>()
    expectTypeOf<InputSubmissionView>().not.toHaveProperty('runId')
    expectTypeOf<InputSubmissionView>().not.toHaveProperty('resumedRunId')
    expectTypeOf<InputSubmissionView>().not.toHaveProperty('validationErrors')
    expectTypeOf<Awaited<ReturnType<LodestarClient['capabilities']>>>().toEqualTypeOf<CapabilitiesCatalogView>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['createConversation']>>>().toEqualTypeOf<CreateConversationResponse>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['listConversations']>>>().toEqualTypeOf<ConversationListResponse>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['getConversation']>>>().toEqualTypeOf<ConversationDetail>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['renameConversation']>>>().toEqualTypeOf<RenameConversationResponse>()
    expectTypeOf<Awaited<ReturnType<LodestarClient['archiveConversation']>>>().toEqualTypeOf<ArchiveConversationResponse>()
    expectTypeOf<ConversationDetail['conversation']>().toHaveProperty('activeRunId')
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
})
