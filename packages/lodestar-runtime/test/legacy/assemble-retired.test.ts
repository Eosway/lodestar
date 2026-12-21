import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import * as runtime from '../../src/index.js'

const runtimeRoot = fileURLToPath(new URL('../..', import.meta.url))

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

describe('old silent-drop assembly path is retired (W5d)', () => {
  it('loop/assemble.ts and its silent truncation/drop helpers are gone', () => {
    expect(existsSync(join(runtimeRoot, 'src/loop/assemble.ts'))).toBe(false)
    expect(existsSync(join(runtimeRoot, 'src/loop/create-agent.ts'))).toBe(false)
    const forbidden = /\b(toModelItems|DEFAULT_ASSEMBLE_BUDGET|AssembleOptions|AssembleResult|maxExchanges)\b/
    const findings = sourceFiles(join(runtimeRoot, 'src'))
      .filter((file) => forbidden.test(readFileSync(file, 'utf8')))
      .map((file) => relative(runtimeRoot, file))
    expect(findings).toEqual([])
    expect(Object.keys(runtime)).not.toContain('toModelItems')
    expect(Object.keys(runtime)).not.toContain('DEFAULT_ASSEMBLE_BUDGET')
  })

  it('keeps the W1b explicit budget signal instead of dropping old exchanges', () => {
    expect(typeof runtime.projectSessionEntries).toBe('function')
    expect(typeof runtime.validateSummaryCoverage).toBe('function')
  })
})
