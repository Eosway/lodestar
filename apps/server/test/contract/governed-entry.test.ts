import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import * as governed from '../../src/governed.js'

function packageRoot(): string {
  return process.cwd()
}

describe('B1 governed package entry contract', () => {
  it('exports the narrow governed entry while keeping the legacy testing subpath export', () => {
    expect(Object.keys(governed).sort()).toEqual(['GovernanceHostError', 'startGovernedServer'])
    expect(typeof governed.startGovernedServer).toBe('function')
    expect(governed.GovernanceHostError.prototype).toBeInstanceOf(Error)
  })

  it('declares ./governed -> ./dist/governed.js alongside ./testing', () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as {
      readonly exports?: Record<string, unknown>
    }
    expect(manifest.exports).toEqual({
      './testing': { import: './dist/testing.js' },
      './governed': { import: './dist/governed.js' },
    })
  })

  it('does not leak governed-only helpers from the legacy server root', async () => {
    const root = await import('../../src/index.js')
    expect(Object.keys(root).sort()).toEqual([
      'DeltaBus',
      'IdentityError',
      'WaitService',
      'WaitServiceError',
      'compose',
      'createDevIdentityResolver',
      'createHeaderIdentityResolver',
      'createRuntimeHttpServer',
      'openRuntimeStore',
    ])
    expect(Object.keys(root)).not.toContain('startGovernedServer')
    expect(Object.keys(root)).not.toContain('GovernanceHostError')
  })
})
