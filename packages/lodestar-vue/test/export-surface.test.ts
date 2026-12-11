import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { RunEndStatus } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import * as vue from '../src/index.js'
import type {
  AttachRunOptions,
  LodestarAuthoritativeTerminal,
  LodestarMessage,
  LodestarProvisionalTerminal,
  LodestarRunStatus,
  LodestarTerminal,
  LodestarTerminalDivergence,
  LodestarTerminalStatus,
  LodestarTerminalUnverifiedReason,
  LodestarToolState,
  LodestarUiError,
  RestoreConversationOptions,
  StartRunOptions,
  UseLodestarTaskRun,
  UseLodestarTaskRunOptions,
} from '../src/index.js'

/**
 * 包根的公开面：运行时键逐个列出，本包自己的类型名靠一个签名引一遍。
 *
 * 为什么要有这份守卫：这是**唯一对外发布**的包，而此前它是唯一没有键守卫的——
 * 往包根加一个 value 导出，119 条测试全绿，下游却从此多了兼容义务。
 *
 * 名单来自 `dist/index.d.ts`（10 个运行时键 = 2 个本包 + 8 个转出 client 契约面；
 * 本包自己的类型 15 个）。转出的那 8 个不在这里逐个列：它们是 client 契约面的镜像，
 * 列一遍等于把 client 的每次增删复制到这里。
 */
function describeSurface(input: {
  attachrunoptions?: AttachRunOptions
  lodestarauthoritativeterminal?: LodestarAuthoritativeTerminal
  lodestarmessage?: LodestarMessage
  lodestarprovisionalterminal?: LodestarProvisionalTerminal
  lodestarrunstatus?: LodestarRunStatus
  lodestarterminal?: LodestarTerminal
  lodestarterminaldivergence?: LodestarTerminalDivergence
  lodestarterminalstatus?: LodestarTerminalStatus
  lodestarterminalunverifiedreason?: LodestarTerminalUnverifiedReason
  lodestartoolstate?: LodestarToolState
  lodestarerror?: LodestarUiError
  restoreconversationoptions?: RestoreConversationOptions
  startrunoptions?: StartRunOptions
  uselodestartaskrun?: UseLodestarTaskRun
  uselodestartaskrunoptions?: UseLodestarTaskRunOptions
}): string {
  return Object.keys(input).join(',')
}

/** 两个类型是否互为同一组取值；任一侧多一个或少一个都是 `false`。 */
type SameValues<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

/**
 * 包根目录：vitest 在 happy-dom 下把 `import.meta.url` 换成 http 地址，读不到源码，
 * 所以从 `process.cwd()` 起找（`pnpm -C packages/lodestar-vue test` 时 cwd 就是包根，
 * 从仓库根跑 `pnpm -r test` 时是仓库根）。
 */
function packageRoot(): string {
  const candidates = [process.cwd(), join(process.cwd(), 'packages/lodestar-vue')]
  const hit = candidates.find((dir) => existsSync(join(dir, 'src/types.ts')))
  if (hit === undefined) throw new Error(`找不到 lodestar-vue 的 src 目录：cwd=${process.cwd()}`)
  return hit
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
    expect(Object.keys({} as Parameters<typeof describeSurface>[0]).length).toBe(0)
    expect(describeSurface({})).toBe('')

    const known: Array<keyof Parameters<typeof describeSurface>[0]> = [
      'attachrunoptions',
      'lodestarauthoritativeterminal',
      'lodestarmessage',
      'lodestarprovisionalterminal',
      'lodestarrunstatus',
      'lodestarterminal',
      'lodestarterminaldivergence',
      'lodestarterminalstatus',
      'lodestarterminalunverifiedreason',
      'lodestartoolstate',
      'lodestarerror',
      'restoreconversationoptions',
      'startrunoptions',
      'uselodestartaskrun',
      'uselodestartaskrunoptions',
    ]
    expect(known).toHaveLength(15)
  })

  it('takes the terminal vocabulary from spec instead of restating it', () => {
    // 类型侧：两个方向都可赋值才算同一组取值（抄成四字面量时，spec 加第五个就会变 false）。
    const same: SameValues<LodestarTerminalStatus, RunEndStatus> = true
    expect(same).toBe(true)
  })

  it('keeps the list itself honest by counting the declarations it claims to cover', () => {
    // 上面那份名单是可以被「顺手改绿」的：删一个名字再删一条断言里的项，测试照样过。
    // 这条从源码里数声明，名单少一个就红——名单与被它守卫的东西必须来自两处。
    // 本包的类型声明只剩 `types.ts` 一处：配置形状随 `useLodestarClient` 一起搬去了 client 包。
    const source = readFileSync(join(packageRoot(), 'src/types.ts'), 'utf8')
    const declared = source.match(/^export (?:type|interface) /gm) ?? []
    expect(declared).toHaveLength(15)
  })
})
