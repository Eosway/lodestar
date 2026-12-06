import type { RunEndStatus } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import * as vue from '../src/index.js'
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
 * 包根的公开面：运行时键逐个列出，本包自己的类型名靠一个签名引一遍。
 *
 * 为什么要有这份守卫：这是**唯一对外发布**的包，而此前它是唯一没有键守卫的——
 * 往包根加一个 value 导出，119 条测试全绿，下游却从此多了兼容义务。
 *
 * 名单来自 `dist/index.d.ts`（10 个运行时键 = 2 个本包 + 8 个转出 client 契约面；
 * 本包自己的类型 13 个）。转出的那 8 个不在这里逐个列：它们是 client 契约面的镜像，
 * 列一遍等于把 client 的每次增删复制到这里。
 */
function describeSurface(input: {
  lodestarauthoritativeterminal?: LodestarAuthoritativeTerminal
  lodestarconfirmationresult?: LodestarConfirmationResult
  lodestarmessage?: LodestarMessage
  lodestarprovisionalterminal?: LodestarProvisionalTerminal
  lodestarrunstatus?: LodestarRunStatus
  lodestarterminal?: LodestarTerminal
  lodestarterminaldivergence?: LodestarTerminalDivergence
  lodestarterminalstatus?: LodestarTerminalStatus
  lodestarterminalunverifiedreason?: LodestarTerminalUnverifiedReason
  lodestartoolstate?: LodestarToolState
  lodestarerror?: LodestarUiError
  uselodestarrun?: UseLodestarRun
  uselodestarrunoptions?: UseLodestarRunOptions
}): string {
  return Object.keys(input).join(',')
}

/** 两个类型是否互为同一组取值；任一侧多一个或少一个都是 `false`。 */
type SameValues<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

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
      'terminalStatusOf',
      'useLodestarRun',
    ])
  })

  it('keeps every type the package itself declares reachable from the root', () => {
    expect(Object.keys({} as Parameters<typeof describeSurface>[0]).length).toBe(0)
    expect(describeSurface({})).toBe('')

    const known: Array<keyof Parameters<typeof describeSurface>[0]> = [
      'lodestarauthoritativeterminal',
      'lodestarconfirmationresult',
      'lodestarmessage',
      'lodestarprovisionalterminal',
      'lodestarrunstatus',
      'lodestarterminal',
      'lodestarterminaldivergence',
      'lodestarterminalstatus',
      'lodestarterminalunverifiedreason',
      'lodestartoolstate',
      'lodestarerror',
      'uselodestarrun',
      'uselodestarrunoptions',
    ]
    expect(known).toHaveLength(13)
  })

  it('takes the terminal vocabulary from spec instead of restating it', () => {
    // 类型侧：两个方向都可赋值才算同一组取值（抄成四字面量时，spec 加第五个就会变 false）。
    const same: SameValues<LodestarTerminalStatus, RunEndStatus> = true
    expect(same).toBe(true)
  })
})
