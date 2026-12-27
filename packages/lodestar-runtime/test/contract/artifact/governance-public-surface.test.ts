import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../..', import.meta.url)))
const FORBIDDEN_PROOF_SYMBOLS = /OperationProofToken|OperationProofBinding|confirmationSecret|signOperationProof|verifyOperationProof/

function filesUnder(root: string, accept: (path: string) => boolean): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (accept(path)) found.push(path)
    }
  }
  walk(root)
  return found.sort()
}

function readTree(root: string, accept: (path: string) => boolean): Array<{ file: string; text: string }> {
  return filesUnder(root, accept).map((file) => ({
    file: relative(REPO_ROOT, file).replaceAll('\\', '/'),
    text: readFileSync(file, 'utf8'),
  }))
}

describe('public surface excludes proof and secrets', () => {
  it('finds no proof or secret symbols in spec/client dts or in spec/client/vue sources', () => {
    const publicDts = [
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-spec/dist'), (path) => path.endsWith('.d.ts')),
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-client/dist'), (path) => path.endsWith('.d.ts')),
    ]
    // 公开 dts 根入口为 spec 与 client 各一份；旧 client `/contract` 入口已退役。
    const scannedDts = new Set(publicDts.map(({ file }) => file))
    const expectedRootDts = ['packages/lodestar-spec/dist/index.d.ts', 'packages/lodestar-client/dist/index.d.ts']
    expect(expectedRootDts.filter((file) => !scannedDts.has(file))).toEqual([])
    expect(publicDts.filter(({ text }) => FORBIDDEN_PROOF_SYMBOLS.test(text)).map(({ file }) => file)).toEqual([])

    const publicSources = [
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-spec/src'), (path) => /\.(ts|json)$/.test(path)),
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-client/src'), (path) => path.endsWith('.ts')),
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-vue/src'), (path) => /\.(ts|vue)$/.test(path)),
    ]
    expect(publicSources.length).toBeGreaterThanOrEqual(10)
    expect(publicSources.filter(({ text }) => FORBIDDEN_PROOF_SYMBOLS.test(text)).map(({ file }) => file)).toEqual([])
  })
})
