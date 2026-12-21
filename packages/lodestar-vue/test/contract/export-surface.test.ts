import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { RunStatus as SpecRunStatus, RunTerminalStatus as SpecRunTerminalStatus } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import * as vue from '../../src/index.js'
import type {
  AttachRunOptions,
  LodestarMessage,
  LodestarPendingToolCall,
  LodestarStreamingMessage,
  LodestarToolState,
  LodestarUiError,
  RestoreConversationOptions,
  RunStatus,
  RunTerminalStatus,
  StartRunOptions,
  SubmitFormOptions,
  UseLodestarTaskRun,
  UseLodestarTaskRunOptions,
} from '../../src/index.js'

function describeSurface(input: {
  attachrunoptions?: AttachRunOptions
  lodestarmessage?: LodestarMessage
  lodestarpendingtoolcall?: LodestarPendingToolCall
  lodestarstreamingmessage?: LodestarStreamingMessage
  lodestartoolstate?: LodestarToolState
  lodestarerror?: LodestarUiError
  restoreconversationoptions?: RestoreConversationOptions
  startrunoptions?: StartRunOptions
  submitformoptions?: SubmitFormOptions
  uselodestartaskrun?: UseLodestarTaskRun
  uselodestartaskrunoptions?: UseLodestarTaskRunOptions
}): string {
  return Object.keys(input).join(',')
}

type SameValues<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

function packageRoot(): string {
  const candidates = [process.cwd(), join(process.cwd(), 'packages/lodestar-vue')]
  const hit = candidates.find((dir) => existsSync(join(dir, 'src/types.ts')))
  if (hit === undefined) throw new Error(`找不到 lodestar-vue 的 src 目录：cwd=${process.cwd()}`)
  return hit
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

const noDecisionRunId: HasKey<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['decideApproval']>>>, 'runId'> = false
const noDecisionResumedRunId: HasKey<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['decideApproval']>>>, 'resumedRunId'> = false
const noSubmissionRunId: HasKey<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['submitForm']>>>, 'runId'> = false
const noSubmissionResumedRunId: HasKey<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['submitForm']>>>, 'resumedRunId'> = false
const noFollowRun: HasKey<UseLodestarTaskRun, 'followRun'> = false
const hasNewConversation: HasKey<UseLodestarTaskRun, 'newConversation'> = true
const noPendingApproval: HasKey<UseLodestarTaskRun, 'pendingApproval'> = false
const hasRenameConversation: HasKey<UseLodestarTaskRun, 'renameConversation'> = true
const hasArchiveConversation: HasKey<UseLodestarTaskRun, 'archiveConversation'> = true
const noActiveRunId: HasKey<UseLodestarTaskRun, 'activeRunId'> = false
const noAttachResume: HasKey<AttachRunOptions, 'resume'> = false
const hasRestoreResume: HasKey<RestoreConversationOptions, 'resume'> = true
const restoreOnlyResume: SameValues<keyof RestoreConversationOptions, 'resume'> = true
type RestoreParameters = Parameters<UseLodestarTaskRun['restoreConversation']>
const restoreFirstIsString: RestoreParameters[0] extends string ? true : false = true
const restoreSecondHasResume: HasKey<NonNullable<RestoreParameters[1]>, 'resume'> = true
const restoreReturnsVoid: SameValues<Awaited<ReturnType<UseLodestarTaskRun['restoreConversation']>>, void> = true
const newConversationReturnsId: SameValues<Awaited<ReturnType<UseLodestarTaskRun['newConversation']>>, string | undefined> = true
const sameRunStatus: SameValues<RunStatus, SpecRunStatus> = true
const sameTerminalStatus: SameValues<RunTerminalStatus, SpecRunTerminalStatus> = true
const hasPendingToolCalls: HasKey<UseLodestarTaskRun, 'pendingToolCalls'> = true
const uiErrorHasDetails: HasKey<LodestarUiError, 'details'> = true
type NavigateView = Parameters<NonNullable<UseLodestarTaskRunOptions['onNavigate']>>[0]
type HighlightView = Parameters<NonNullable<UseLodestarTaskRunOptions['onHighlight']>>[0]
type ToastView = Parameters<NonNullable<UseLodestarTaskRunOptions['onToast']>>[0]
const navigateHasRoute: HasKey<NavigateView, 'route'> = true
const highlightHasTarget: HasKey<HighlightView, 'target'> = true
const toastHasText: HasKey<ToastView, 'text'> = true

describe('package export surface', () => {
  it('keeps exactly the runtime values the package root promises', () => {
    expect(Object.keys(vue).sort()).toEqual([
      'IdentityEncodingError',
      'LodestarClient',
      'LodestarError',
      'WIRE_ERROR_CODES',
      'createLodestarClient',
      'errorForStatus',
      'formatIdentityHeader',
      'formatPermissionsHeader',
      'identityHeaders',
      'useLodestarTaskRun',
    ])
  })

  it('keeps every type the package itself declares reachable from the root', () => {
    expect(Object.keys({} as Parameters<typeof describeSurface>[0]).length).toBe(0)
    expect(describeSurface({})).toBe('')

    const known: Array<keyof Parameters<typeof describeSurface>[0]> = [
      'attachrunoptions',
      'lodestarmessage',
      'lodestarpendingtoolcall',
      'lodestarstreamingmessage',
      'lodestartoolstate',
      'lodestarerror',
      'restoreconversationoptions',
      'startrunoptions',
      'submitformoptions',
      'uselodestartaskrun',
      'uselodestartaskrunoptions',
    ]
    expect(known).toHaveLength(11)
  })

  it('takes the six-value run vocabulary from spec instead of restating it', () => {
    expect(sameRunStatus).toBe(true)
    expect(sameTerminalStatus).toBe(true)
  })

  it('keeps the list itself honest by counting the interfaces it claims to cover', () => {
    const source = readFileSync(join(packageRoot(), 'src/types.ts'), 'utf8')
    const declared = source.match(/^export interface (\w+)/gm) ?? []
    expect(declared).toHaveLength(11)
  })

  it('forbids legacy task methods and run-switching receipt fields at the type level', () => {
    expect([
      noDecisionRunId,
      noDecisionResumedRunId,
      noSubmissionRunId,
      noSubmissionResumedRunId,
      noFollowRun,
      noPendingApproval,
      noActiveRunId,
      noAttachResume,
    ]).toEqual(new Array(8).fill(false))
    expect([hasNewConversation, hasRenameConversation, hasArchiveConversation, hasRestoreResume, restoreOnlyResume]).toEqual(new Array(5).fill(true))
    expect([restoreFirstIsString, restoreSecondHasResume, restoreReturnsVoid, newConversationReturnsId]).toEqual([true, true, true, true])
    expect([hasPendingToolCalls, uiErrorHasDetails, navigateHasRoute, highlightHasTarget, toastHasText]).toEqual(new Array(5).fill(true))
  })

  it('keeps removed legacy symbols out of every vue source file', () => {
    const banned = [
      'RunEndStatus',
      'TaskStatus',
      'TerminalStatus',
      'SseEnvelope',
      'Item',
      'ItemPayload',
      'ApprovalStatus',
      'UiNavigatePayload',
      'UiNavigateView',
      'needsInput',
    ]
    const files = sourceFiles(join(packageRoot(), 'src'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const symbol of banned) {
        const pattern = new RegExp(`\\b${symbol}\\b`)
        expect(pattern.test(text), `${file.slice(packageRoot().length + 1)} 仍引用旧符号 ${symbol}`).toBe(false)
      }
      expect(text, `${file.slice(packageRoot().length + 1)} 仍含旧路由`).not.toMatch(/\/invocations|\/by-idempotency-key|\/items\b/)
      expect(text, `${file.slice(packageRoot().length + 1)} 仍含旧 ui.navigate 事件`).not.toMatch(/['"]ui\.navigate['"]/)
    }
  })

  it('keeps removed legacy methods and run-switching words out of vue sources and examples', () => {
    const banned = /\b(followRun|pendingApproval|resumedRunId)\b/
    const root = packageRoot()
    const files = [...sourceFiles(join(root, 'src')), ...sourceFiles(join(root, 'examples'))]
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(banned.test(text), `${file.slice(root.length + 1)} 仍出现已删除/禁用的旧方法或换 run 词`).toBe(false)
    }
  })

  it('keeps Vue sources free of tool catalog consumption and HTML injection sinks', () => {
    const root = packageRoot()
    const files = [...sourceFiles(join(root, 'src')), ...sourceFiles(join(root, 'examples'))]
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, `${file.slice(root.length + 1)} 不得消费工具目录或缓存工具标题`).not.toMatch(/\b(capabilities|toolTitle)\b/)
      expect(text, `${file.slice(root.length + 1)} 不得写入原始 HTML`).not.toMatch(/v-html|innerHTML|outerHTML|insertAdjacentHTML/)
    }
  })
})
