import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { checkPiSurface } from '../../fixtures/pi-surface/ledger.js'

const packageRoot = fileURLToPath(new URL('../..', import.meta.url))

describe('pi third-party dependency contract', () => {
  it('the ledger, source boundaries, and installed dependency agree', async () => {
    const result = await checkPiSurface({
      packageRoot,
      includeTestSources: true,
      checkOtherPackages: true,
    })

    expect(result.problems, result.problems.join('\n')).toEqual([])
  }, 20_000)
})
