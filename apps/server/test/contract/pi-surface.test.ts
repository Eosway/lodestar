import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

// 台账实现只有一份，在 runtime 的 fixtures 里：两包各写一遍时，pi 升级要改两处，
// 漏一处只有其中一个包会红。跨包相对 import 而不是包依赖——server 发布时不带 fixtures。
import { checkPiSurface } from '../../../../packages/lodestar-runtime/fixtures/pi-surface/ledger.js'

const packageRoot = fileURLToPath(new URL('../..', import.meta.url))

describe('pi third-party dependency contract', () => {
  it('the ledger, source boundaries, and installed dependency agree', async () => {
    // server 只扫自己的 `src`、也不替其他包做边界检查：那两件事归 runtime 的契约测试。
    const result = await checkPiSurface({ packageRoot, includeTestSources: false, checkOtherPackages: false })

    expect(result.problems, result.problems.join('\n')).toEqual([])
  }, 20_000)
})
