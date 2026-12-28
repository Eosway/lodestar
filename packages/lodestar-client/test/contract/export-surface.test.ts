import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'

import * as index from '../../src/index.js'
import type {
  ArchiveConversationResponse,
  ResumeCredentialsResponse,
  RunAuthorizationView,
  CapabilitiesCatalogView,
  ConversationDetail,
  ConversationListResponse,
  CreateConversationResponse,
  DecisionView,
  InputSubmissionView,
  LodestarClient,
  LodestarIdentity,
  RenameConversationResponse,
  TransientDeltaFrame,
  UiHighlightIssuedView,
  UiNavigateIssuedView,
  UiToastIssuedView,
} from '../../src/index.js'

function packageRoot(): string {
  const candidates = [process.cwd(), join(process.cwd(), 'packages/lodestar-client')]
  const hit = candidates.find((dir) => existsSync(join(dir, 'src/index.ts')) && existsSync(join(dir, 'package.json')))
  if (hit === undefined) throw new Error(`找不到 lodestar-client 的包根：cwd=${process.cwd()}`)
  return hit
}

describe('public package surface', () => {
  it('exports the exact runtime values from the root', () => {
    expect(Object.keys(index).sort()).toEqual([
      'LodestarClient',
      'LodestarError',
      'WIRE_ERROR_CODES',
      'createLodestarClient',
      'errorForStatus',
      'identityHeaders',
    ])
  })

  it('retires the contract subpath, source file, and build outputs', () => {
    const root = packageRoot()
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { exports?: Record<string, unknown> }
    expect(Object.keys(manifest.exports ?? {})).toEqual(['.'])
    expect(existsSync(join(root, 'src/contract.ts'))).toBe(false)
    expect(existsSync(join(root, 'dist/contract.js'))).toBe(false)
    expect(existsSync(join(root, 'dist/contract.d.ts'))).toBe(false)
  })

  it('exposes typed client contracts without legacy switching keys or a generic request method', () => {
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
    expectTypeOf<Awaited<ReturnType<LodestarClient['resumeRunCredentials']>>>().toEqualTypeOf<ResumeCredentialsResponse>()
    expectTypeOf<Parameters<LodestarClient['resumeRunCredentials']>[0]>().toEqualTypeOf<string>()
    expectTypeOf<LodestarIdentity>().toHaveProperty('permissions')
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
