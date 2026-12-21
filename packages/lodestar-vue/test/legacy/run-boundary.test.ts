import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * `src/run/` 的对外唯一出口是 `src/run/index.ts`。
 *
 * 目录内部的文件之间直接相对 import（那是同一件事的内部结构，走桶文件只会制造循环）；目录**之外**
 * 一律从 `./run/index.js` 进——否则 `run/` 拆成几个文件就对外泄露几个入口，下一次重命名会同时打到
 * `use-lodestar-task-run.ts` 与包入口两处，而且这种破坏在行为测试里看不出来。
 */
function packageRoot(): string {
  const candidates = [process.cwd(), join(process.cwd(), 'packages/lodestar-vue')]
  const hit = candidates.find((dir) => existsSync(join(dir, 'src/run/index.ts')))
  if (hit === undefined) throw new Error(`找不到 lodestar-vue 的 src/run 目录：cwd=${process.cwd()}`)
  return hit
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'run' ? [] : sources(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

describe('run/ directory boundary', () => {
  it('keeps only the projection module behind the run barrel', () => {
    const entries = readdirSync(join(packageRoot(), 'src/run'), { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort()
    expect(entries).toEqual(['index.ts', 'project.ts'])
  })

  it('lets nothing outside src/run reach past the barrel', () => {
    const root = packageRoot()
    const offenders = sources(join(root, 'src')).flatMap((path) => {
      const text = readFileSync(path, 'utf8')
      const imports = [...text.matchAll(/from '(\.{1,2}\/[^']*run\/[^']*)'/g)].map((match) => match[1])
      return imports.filter((specifier) => !specifier.endsWith('/run/index.js')).map((specifier) => `${path.slice(root.length + 1)} → ${specifier}`)
    })

    expect(offenders).toEqual([])
  })
})
