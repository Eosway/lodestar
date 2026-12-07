import { describe, expect, it } from 'vitest'

import * as root from '../src/index.js'
import { MemoryRunStore, RunHub, SqliteRunStore } from '../src/index.js'
import type { CapabilitiesView, EnumSetting, LogLevel, RunHubLogger, RunHubOptions, WriteToolsMode, WithheldCapability } from '../src/index.js'

/**
 * 类型面的守卫：下面这个签名引用只以类型存在的符号。
 *
 * 它们曾经通过 `http.ts` 的 `export *` 顺带到达包根；模块化搬移后一度消失而
 * 没有任何测试发现（本包 `private`、`dts: false`、仓库内无第二个消费者）。
 * 任何一个符号从包根消失，这里就会编译失败。
 */
function describeSurface(input: {
  capabilities?: CapabilitiesView
  withheld?: WithheldCapability
  logger?: RunHubLogger
  options?: RunHubOptions
  enumSetting?: EnumSetting<'off' | 'on'>
  logLevel?: LogLevel
  writeToolsMode?: WriteToolsMode
}): string {
  return Object.keys(input).join(',')
}

describe('package export surface', () => {
  it('keeps the values the deployment and the tests import from the root', () => {
    expect(typeof RunHub).toBe('function')
    expect(typeof SqliteRunStore).toBe('function')
    expect(typeof MemoryRunStore).toBe('function')
  })

  /**
   * 终态判定是纯函数，住在 `run/terminal.ts`；它靠 `run/index.ts` 的 re-export 才到达包根。
   * 删掉那两行 re-export 时全仓测试曾经全绿（只有 typecheck 会红），所以这里逐个钉值。
   */
  it('keeps the terminal decision helpers the runner imports from the root', () => {
    expect(typeof root.resolveRunStatus).toBe('function')
    expect(typeof root.resolveTerminalOutcome).toBe('function')
  })

  it('keeps the capability types reachable from the root', () => {
    expect(describeSurface({})).toBe('')
  })

  /**
   * env 收口之后，配置读取的入口全在这里：`env.ts` 被拆成目录、退出点搬到 `src/exit.ts`。
   * 仓内消费者（`dev/smoke*`、`assembly/*`）都从包根取，少一个名字就只会在启动时才炸。
   */
  it('keeps the configuration surface the scripts and the assembly import', () => {
    expect(typeof root.readEnum).toBe('function')
    expect(typeof root.requireEnum).toBe('function')
    expect(root.SCOPE_POLICY.variable).toBe('LODESTAR_SCOPE_POLICY')
    expect(root.WRITE_TOOLS.variable).toBe('LODESTAR_WRITE_TOOLS')
    expect(root.LOG_LEVEL.variable).toBe('LOG_LEVEL')
    expect(root.DEFAULT_LOG_LEVEL).toBe('info')
    expect(typeof root.exitProcess).toBe('function')
    expect(typeof root.exitWithMessage).toBe('function')
    expect(typeof root.databaseBanner).toBe('function')
  })
})
