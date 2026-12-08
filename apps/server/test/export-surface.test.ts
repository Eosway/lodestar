import { describe, expect, it } from 'vitest'

import * as root from '../src/index.js'
import type {
  CapabilitiesView,
  CapabilityTool,
  CreateTaskOptions,
  DevIdentityOptions,
  HttpOptions,
  IdentityErrorCode,
  IdentityResolver,
  RequestIdentity,
  RunHubLogger,
  RunHubOptions,
  RunRecord,
  RunStore,
  RunTask,
  WithheldCapability,
} from '../src/index.js'

/**
 * 包根的守卫：断言**收窄后的精确集合**，而不是「还剩下些什么」。
 *
 * 这个包 `private`、不发布 `d.ts`、仓内没有第二个消费者，所以公开面的唯一含义是
 * 「部署方想在自己的进程里挂起 run API 时能拿到的东西」（见 `src/index.ts` 的注释）。
 * 多导出一个名字不会有人立刻报错，但会让下一个读包根的人以为那是受支持的契约；
 * 少导出一个名字则会让部署方的代码在升级后编译不过。两个方向都钉住。
 *
 * 类型面靠下面的签名引用：任何类型从包根消失，这个文件就编译不过（`pnpm typecheck` 的两段
 * 里第二段包含本目录）。
 */
function describeSurface(input: {
  http?: HttpOptions
  hubOptions?: RunHubOptions
  logger?: RunHubLogger
  store?: RunStore
  record?: RunRecord
  resolver?: IdentityResolver
  identity?: RequestIdentity
  identityCode?: IdentityErrorCode
  devOptions?: DevIdentityOptions
  capabilities?: CapabilitiesView
  tool?: CapabilityTool
  withheld?: WithheldCapability
  task?: RunTask
  taskOptions?: CreateTaskOptions
}): string {
  return Object.keys(input).join(',')
}

describe('package export surface', () => {
  it('exports exactly the values an embedder needs to mount the run API', () => {
    expect(Object.keys(root).sort()).toEqual([
      'IdentityError',
      'MemoryRunStore',
      'RunHub',
      'SqliteRunStore',
      'createDevIdentityResolver',
      'createHeaderIdentityResolver',
      'createHttpServer',
    ])
  })

  it('keeps the values as values, not as types only', () => {
    expect(typeof root.createHttpServer).toBe('function')
    expect(typeof root.RunHub).toBe('function')
    expect(typeof root.SqliteRunStore).toBe('function')
    expect(typeof root.MemoryRunStore).toBe('function')
    expect(typeof root.createHeaderIdentityResolver).toBe('function')
    expect(typeof root.createDevIdentityResolver).toBe('function')
    expect(typeof root.IdentityError).toBe('function')
  })

  it('keeps the mount surface reachable as types', () => {
    expect(describeSurface({})).toBe('')
  })

  /**
   * 反向判据：**内部装配用的东西不许从包根出去**。它们曾经通过 `export *` 顺带到达包根，
   * 于是「包根有什么」等于「哪天谁写了什么」——环境变量读取、退出点、终态纯函数都算过。
   */
  it('does not hand out the assembly internals', () => {
    for (const name of [
      'bootstrap',
      'readSettings',
      'REQUIRED_ENV_VARS',
      'readEnum',
      'requireEnum',
      'exitProcess',
      'exitWithMessage',
      'databaseBanner',
      'resolveRunStatus',
      'resolveTerminalOutcome',
      'loadCapsetFromDisk',
      'createAgentRunner',
      'createModelService',
    ]) {
      expect(root).not.toHaveProperty(name)
    }
  })
})
