import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'

import type { ReauthorizeRunOptions } from '@eosway/lodestar-client'
import type { ReauthorizeRequest, ReauthorizeResponse, RunAuthorizationView, StreamReadyControl } from '@eosway/lodestar-spec'

import * as vue from '../../src/index.js'
import type { AttachRunOptions, RestoreConversationOptions, UseLodestarTaskRun, UseLodestarTaskRunOptions } from '../../src/index.js'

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
  it('keeps exactly useLodestarTaskRun as the runtime value and exports no SDK API', () => {
    expect(Object.keys(vue).sort()).toEqual(['useLodestarTaskRun'])
    for (const key of [
      'createLodestarClient',
      'LodestarClient',
      'LodestarError',
      'WIRE_ERROR_CODES',
      'errorForStatus',
      'identityHeaders',
      'formatIdentityHeader',
      'formatPermissionsHeader',
      'IdentityEncodingError',
    ]) {
      expect(vue, `Vue 根不得再导出 SDK 运行时 ${key}`).not.toHaveProperty(key)
    }
  })

  it('exposes typed task contracts without legacy run-switching options or receipt fields', () => {
    expectTypeOf<RunAuthorizationView>().toEqualTypeOf<import('@eosway/lodestar-spec').RunAuthorizationView>()
    expectTypeOf<RunAuthorizationView>().toHaveProperty('state')
    expectTypeOf<RunAuthorizationView>().toHaveProperty('blockId')
    expectTypeOf<RunAuthorizationView>().toHaveProperty('requestRevision')
    expectTypeOf<RunAuthorizationView>().toHaveProperty('deadline')
    expectTypeOf<ReauthorizeRequest>().toHaveProperty('blockId')
    expectTypeOf<ReauthorizeRequest>().toHaveProperty('requestRevision')
    expectTypeOf<ReauthorizeResponse>().toHaveProperty('acceptedRevision')
    expectTypeOf<ReauthorizeRunOptions>().toHaveProperty('idempotencyKey')
    expectTypeOf<StreamReadyControl>().toHaveProperty('throughSeq')
    expectTypeOf<StreamReadyControl>().toHaveProperty('terminal')
    expectTypeOf<UseLodestarTaskRun>().not.toHaveProperty('followRun')
    expectTypeOf<UseLodestarTaskRun>().not.toHaveProperty('pendingApproval')
    expectTypeOf<UseLodestarTaskRun>().not.toHaveProperty('activeRunId')
    expectTypeOf<UseLodestarTaskRun>().toHaveProperty('newConversation')
    expectTypeOf<UseLodestarTaskRun>().toHaveProperty('pendingToolCalls')
    expectTypeOf<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['decideApproval']>>>>().not.toHaveProperty('runId')
    expectTypeOf<NonNullable<Awaited<ReturnType<UseLodestarTaskRun['submitForm']>>>>().not.toHaveProperty('resumedRunId')
    expectTypeOf<AttachRunOptions>().not.toHaveProperty('resume')
    expectTypeOf<RestoreConversationOptions>().toHaveProperty('resume')
    expectTypeOf<keyof RestoreConversationOptions>().toEqualTypeOf<'resume'>()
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
      expect(text, `${file.slice(root.length + 1)} 不得再引用退役的 client contract 子路径`).not.toMatch(/@eosway\/lodestar-client\/contract/)
    }
  })
})
