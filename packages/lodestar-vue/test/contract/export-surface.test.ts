import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { RunStatus as SpecRunStatus, RunTerminalStatus as SpecRunTerminalStatus } from '@eosway/lodestar-spec'
import { describe, expect, expectTypeOf, it } from 'vitest'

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
    expectTypeOf<AttachRunOptions>().not.toBeAny()
    expectTypeOf<LodestarMessage>().not.toBeAny()
    expectTypeOf<LodestarPendingToolCall>().not.toBeAny()
    expectTypeOf<LodestarStreamingMessage>().not.toBeAny()
    expectTypeOf<LodestarToolState>().not.toBeAny()
    expectTypeOf<LodestarUiError>().not.toBeAny()
    expectTypeOf<RestoreConversationOptions>().not.toBeAny()
    expectTypeOf<StartRunOptions>().not.toBeAny()
    expectTypeOf<SubmitFormOptions>().not.toBeAny()
    expectTypeOf<UseLodestarTaskRun>().not.toBeAny()
    expectTypeOf<UseLodestarTaskRunOptions>().not.toBeAny()
  })

  it('takes the six-value run vocabulary from spec instead of restating it', () => {
    expectTypeOf<RunStatus>().toEqualTypeOf<SpecRunStatus>()
    expectTypeOf<RunTerminalStatus>().toEqualTypeOf<SpecRunTerminalStatus>()
  })

  it('forbids legacy task methods and run-switching receipt fields at the type level', () => {
    expectTypeOf<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['decideApproval']>>>>().not.toHaveProperty('runId')
    expectTypeOf<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['decideApproval']>>>>().not.toHaveProperty('resumedRunId')
    expectTypeOf<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['submitForm']>>>>().not.toHaveProperty('runId')
    expectTypeOf<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['submitForm']>>>>().not.toHaveProperty('resumedRunId')
    expectTypeOf<UseLodestarTaskRun>().not.toHaveProperty('followRun')
    expectTypeOf<UseLodestarTaskRun>().not.toHaveProperty('pendingApproval')
    expectTypeOf<UseLodestarTaskRun>().not.toHaveProperty('activeRunId')
    expectTypeOf<UseLodestarTaskRun>().toHaveProperty('newConversation')
    expectTypeOf<UseLodestarTaskRun>().toHaveProperty('renameConversation')
    expectTypeOf<UseLodestarTaskRun>().toHaveProperty('archiveConversation')
    expectTypeOf<AttachRunOptions>().not.toHaveProperty('resume')
    expectTypeOf<RestoreConversationOptions>().toHaveProperty('resume')
    expectTypeOf<keyof RestoreConversationOptions>().toEqualTypeOf<'resume'>()

    type RestoreParameters = Parameters<UseLodestarTaskRun['restoreConversation']>
    expectTypeOf<RestoreParameters[0]>().toEqualTypeOf<string>()
    expectTypeOf<NonNullable<RestoreParameters[1]>>().toHaveProperty('resume')
    expectTypeOf<Awaited<ReturnType<UseLodestarTaskRun['restoreConversation']>>>().toEqualTypeOf<void>()
    expectTypeOf<Awaited<ReturnType<UseLodestarTaskRun['newConversation']>>>().toEqualTypeOf<string | undefined>()

    expectTypeOf<UseLodestarTaskRun>().toHaveProperty('pendingToolCalls')
    expectTypeOf<LodestarUiError>().toHaveProperty('details')

    type NavigateView = Parameters<NonNullable<UseLodestarTaskRunOptions['onNavigate']>>[0]
    type HighlightView = Parameters<NonNullable<UseLodestarTaskRunOptions['onHighlight']>>[0]
    type ToastView = Parameters<NonNullable<UseLodestarTaskRunOptions['onToast']>>[0]
    expectTypeOf<NavigateView>().toHaveProperty('route')
    expectTypeOf<HighlightView>().toHaveProperty('target')
    expectTypeOf<ToastView>().toHaveProperty('text')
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
