import { describe, expect, it } from 'vitest'

import { MemoryRunStore, RunHub, SqliteRunStore } from '../src/index.js'
import type { CapabilitiesView, RunHubLogger, RunHubOptions, WithheldCapability } from '../src/index.js'

/**
 * 类型面的守卫：下面这个签名引用四个只以类型存在的符号。
 *
 * 它们曾经通过 `http.ts` 的 `export *` 顺带到达包根；模块化搬移后一度消失而
 * 没有任何测试发现（本包 `private`、`dts: false`、仓库内无第二个消费者）。
 * 任何一个符号从包根消失，这里就会编译失败。
 */
function describeSurface(input: { capabilities?: CapabilitiesView; withheld?: WithheldCapability; logger?: RunHubLogger; options?: RunHubOptions }): string {
  return Object.keys(input).join(',')
}

describe('package export surface', () => {
  it('keeps the values the deployment and the tests import from the root', () => {
    expect(typeof RunHub).toBe('function')
    expect(typeof SqliteRunStore).toBe('function')
    expect(typeof MemoryRunStore).toBe('function')
  })

  it('keeps the capability types reachable from the root', () => {
    expect(describeSurface({})).toBe('')
  })
})
