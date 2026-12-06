import { describe, expect, it } from 'vitest'

import { terminalStatusOf, useLodestarRun } from '../src/index.js'
import type {
  LodestarAuthoritativeTerminal,
  LodestarConfirmationResult,
  LodestarMessage,
  LodestarProvisionalTerminal,
  LodestarRunStatus,
  LodestarTerminal,
  LodestarTerminalDivergence,
  LodestarTerminalStatus,
  LodestarTerminalUnverifiedReason,
  LodestarToolState,
  LodestarUiError,
  UseLodestarRun,
  UseLodestarRunOptions,
} from '../src/index.js'

/**
 * 类型面的守卫：包根改成逐名 `export` 之后，「少写一个名字」不会再有任何运行时症状。
 *
 * 下面这个签名把 13 个只以类型存在的符号引了一遍；任何一条从 `src/index.ts` 消失，
 * `tsc -b packages/lodestar-vue/tsconfig.test.json` 都会 `TS2305` 报出来。
 * 名单来自改动前的 `src/types.ts`，不靠猜。
 */
function describeSurface(input: {
  status?: LodestarRunStatus
  terminalStatus?: LodestarTerminalStatus
  reason?: LodestarTerminalUnverifiedReason
  divergence?: LodestarTerminalDivergence
  authoritative?: LodestarAuthoritativeTerminal
  provisional?: LodestarProvisionalTerminal
  terminal?: LodestarTerminal
  message?: LodestarMessage
  tool?: LodestarToolState
  uiError?: LodestarUiError
  confirmation?: LodestarConfirmationResult
  options?: UseLodestarRunOptions
  run?: UseLodestarRun
}): string {
  return Object.keys(input).join(',')
}

describe('package export surface', () => {
  it('keeps the values the package root promises', () => {
    expect(typeof useLodestarRun).toBe('function')
    expect(typeof terminalStatusOf).toBe('function')
  })

  it('keeps every type reachable from the package root', () => {
    expect(describeSurface({})).toBe('')
  })
})
