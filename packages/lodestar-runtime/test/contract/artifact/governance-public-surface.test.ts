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

describe('E12/C7 public surface excludes proof and secrets', () => {
  it('finds no proof or secret symbols in spec/client dts or in spec/client/vue sources', () => {
    const publicDts = [
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-spec/dist'), (path) => path.endsWith('.d.ts')),
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-client/dist'), (path) => path.endsWith('.d.ts')),
    ]
    expect(publicDts.length).toBeGreaterThanOrEqual(4)
    expect(publicDts.filter(({ text }) => FORBIDDEN_PROOF_SYMBOLS.test(text)).map(({ file }) => file)).toEqual([])

    const publicSources = [
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-spec/src'), (path) => /\.(ts|json)$/.test(path)),
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-client/src'), (path) => path.endsWith('.ts')),
      ...readTree(resolve(REPO_ROOT, 'packages/lodestar-vue/src'), (path) => /\.(ts|vue)$/.test(path)),
    ]
    expect(publicSources.length).toBeGreaterThanOrEqual(10)
    expect(publicSources.filter(({ text }) => FORBIDDEN_PROOF_SYMBOLS.test(text)).map(({ file }) => file)).toEqual([])
  })

  it('marks every runtime proof export @internal and keeps the governance barrel internal', () => {
    const proofPath = resolve(REPO_ROOT, 'packages/lodestar-runtime/src/governance/proof.ts')
    const lines = readFileSync(proofPath, 'utf8').split(/\r?\n/)
    const exported: string[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^export (?:const|interface|type|function|class) (\w+)/.exec(lines[index] as string)
      if (match === null) continue
      exported.push(match[1] as string)
      let cursor = index - 1
      while (cursor >= 0 && (lines[cursor] as string).trim() === '') cursor -= 1
      const comment: string[] = []
      if ((lines[cursor] as string | undefined)?.trim().endsWith('*/') === true) {
        while (cursor >= 0) {
          const line = lines[cursor] as string
          comment.unshift(line)
          if (line.trim().startsWith('/**')) break
          cursor -= 1
        }
      }
      expect(comment.join('\n'), `${match[1]} must carry @internal in its own JSDoc`).toContain('@internal')
    }
    expect(exported).toEqual(
      expect.arrayContaining([
        'OPERATION_PROOF_VERSION',
        'OperationProofBinding',
        'OperationProofToken',
        'OperationProofVerifyFailureReason',
        'OperationProofVerdict',
        'readOperationProofExpiry',
        'signOperationProof',
        'verifyOperationProof',
      ])
    )
    expect(exported.length).toBe(8)

    const root = readFileSync(resolve(REPO_ROOT, 'packages/lodestar-runtime/src/index.ts'), 'utf8')
    const barrelLine = root.split(/\r?\n/).findIndex((line) => line.includes("export * from './governance/index.js'"))
    expect(barrelLine).toBeGreaterThan(0)
    const before = root
      .split(/\r?\n/)
      .slice(Math.max(0, barrelLine - 2), barrelLine)
      .join('\n')
    expect(before).toContain('@internal')
  })
})
