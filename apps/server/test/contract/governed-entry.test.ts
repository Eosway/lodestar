import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import * as governed from '../../src/governed.js'

function packageRoot(): string {
  return process.cwd()
}

describe('governed package entry contract', () => {
  it('exports the exact governed entry values', () => {
    expect(Object.keys(governed).sort()).toEqual(['GovernanceHostError', 'startGovernedServer'])
    expect(typeof governed.startGovernedServer).toBe('function')
    expect(governed.GovernanceHostError.prototype).toBeInstanceOf(Error)
  })

  it('declares only ./governed -> ./dist/governed.js', () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as {
      readonly exports?: Record<string, unknown>
    }
    expect(manifest.exports).toEqual({
      './governed': { import: './dist/governed.js' },
    })
  })
})
