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

  it('declares only ./governed -> ./dist/governed.js and an explicit published file set', () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as {
      readonly exports?: Record<string, unknown>
      readonly files?: readonly string[]
      readonly scripts?: Readonly<Record<string, string>>
    }
    expect(manifest.exports).toEqual({
      './governed': { import: './dist/governed.js' },
    })
    expect([...(manifest.files ?? [])].sort()).toEqual(['dist', 'scripts/start-governed.mjs'])
    expect(manifest.scripts).not.toHaveProperty('smoke')
    expect(manifest.scripts?.start).toBe('node scripts/start-governed.mjs')
  })
})
