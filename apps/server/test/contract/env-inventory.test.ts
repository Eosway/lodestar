import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { DEFAULT_LOG_LEVEL } from '../../src/env/enum.js'
import { DEFAULT_RUNTIME_MODE } from '../../src/env/enum.js'
import { ENV_GROUPS, ENV_INVENTORY } from '../../src/env/inventory.js'
import { DEFAULT_DATABASE_PATH } from '../../src/env/paths.js'
import { SCOPE_POLICY, WRITE_TOOLS } from '../../src/env/enum.js'
import { REQUIRED_ENV_VARS } from '../../src/assembly/settings.js'

/**
 * 「说明书与代码一致」的扫描。
 *
 * The check is bidirectional: read in code but missing from the table fails; present in the table but unused in code fails.
 * 只做单向的话，废弃的变量会永远留在表里，而这正是这类清单最常见的腐烂方式。
 *
 * 扫描不追求完整解析 TypeScript，只认仓库里实际出现的五种读取形状（见 `READ_SITE_RULES`）。
 * 换一种写法读环境变量时请同时加一条规则——规则本身也被用例钉着（见最后一组）。
 */

const SRC_ROOT = join(import.meta.dirname, '..', '..', 'src')

/** 这些文件不参与扫描：`script-entry.ts` 是通用读取器（名字由调用方传入），本文件是说明书。 */
const SKIPPED = new Set(['env/inventory.ts', 'env/script-entry.ts'])

const READ_SITE_RULES: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  // `env.X` / `process.env.X`
  { name: 'dot-access', pattern: /(?:process\.)?env\.([A-Z][A-Z0-9_]{2,})/g },
  // `readRequired(env, 'X')` 这类带字面量名字的读取器
  {
    name: 'reader-call',
    pattern: /(?:readRequired|readNonBlank|readBoundedInteger|readOptionalBoundedInteger|readCostNumber)\(\s*[^,]+,\s*'([A-Z][A-Z0-9_]{2,})'/g,
  },
  // `variable: 'X'`（`env/enum.ts` 里的设置对象）
  { name: 'setting-variable', pattern: /variable:\s*'([A-Z][A-Z0-9_]{2,})'/g },
  // `REQUIRED_ENV_VARS = ['X', …]`（必填清单被循环读取，名字只在这里出现）
  { name: 'required-list', pattern: /REQUIRED_ENV_VARS\s*=\s*\[([^\]]+)\]/g },
]

function listSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...listSourceFiles(full))
    else if (full.endsWith('.ts')) files.push(full)
  }
  return files
}

function collectNames(file: string, text: string): Set<string> {
  const found = new Set<string>()
  const constants = new Map<string, string>()

  // 先收「文件内常量指向的字面量」：`const DEV_ALLOW_PUBLIC = 'LODESTAR_DEV_ALLOW_PUBLIC'` 之后
  // 代码里用 `env[DEV_ALLOW_PUBLIC]` 读，字面量只出现一次。
  for (const match of text.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*=\s*'([A-Z][A-Z0-9_]{2,})'/g)) {
    constants.set(match[1], match[2])
  }

  for (const rule of READ_SITE_RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      if (rule.name === 'required-list') {
        for (const quoted of match[1].matchAll(/'([A-Z][A-Z0-9_]{2,})'/g)) found.add(quoted[1])
        continue
      }
      found.add(match[1])
    }
  }

  // `env[CONST]`：把常量解析成它指向的名字
  for (const match of text.matchAll(/env\[([A-Z][A-Z0-9_]*)\]/g)) {
    const resolved = constants.get(match[1])
    if (resolved !== undefined) found.add(resolved)
  }

  void file
  return found
}

function collectReadSites(): Map<string, string[]> {
  const sites = new Map<string, string[]>()
  for (const file of listSourceFiles(SRC_ROOT)) {
    const key = relative(SRC_ROOT, file).replace(/\\/g, '/')
    if (SKIPPED.has(key)) continue
    for (const name of collectNames(file, readFileSync(file, 'utf8'))) {
      const where = sites.get(name) ?? []
      where.push(key)
      sites.set(name, where)
    }
  }
  return sites
}

const SITES = collectReadSites()
const INVENTORY_NAMES = ENV_INVENTORY.map((entry) => entry.name)

describe('env inventory', () => {
  it('documents every variable the code reads', () => {
    const undocumented = [...SITES.keys()].filter((name) => !INVENTORY_NAMES.includes(name)).sort()
    expect(undocumented).toEqual([])
  })

  it('documents nothing the code does not read', () => {
    const unread = INVENTORY_NAMES.filter((name) => !SITES.has(name)).sort()
    expect(unread).toEqual([])
  })

  it('names each variable once', () => {
    expect(new Set(INVENTORY_NAMES).size).toBe(INVENTORY_NAMES.length)
  })

  it('agrees with the required list the settings parser enforces', () => {
    const requiredInInventory = ENV_INVENTORY.filter((entry) => entry.required)
      .map((entry) => entry.name)
      .sort()
    expect(requiredInInventory).toEqual([...REQUIRED_ENV_VARS].sort())
  })

  it('keeps every entry explainable', () => {
    for (const entry of ENV_INVENTORY) {
      expect(ENV_GROUPS).toContain(entry.group)
      expect(entry.purpose.trim().length).toBeGreaterThan(8)
    }
  })

  /**
   * 说明书里写了缺省值的那几处，与解析器里的单一来源常量互相钉住——
   * 只写个数字的话，改了解析器默认值不会有人发现。
   */
  it('keeps the documented defaults tied to the constants the parser uses', () => {
    const defaultOf = (name: string) => ENV_INVENTORY.find((entry) => entry.name === name)?.default
    expect(defaultOf('LODESTAR_SCOPE_POLICY')).toBe(SCOPE_POLICY.fallback)
    expect(defaultOf('LODESTAR_WRITE_TOOLS')).toBe(WRITE_TOOLS.fallback)
    expect(defaultOf('LOG_LEVEL')).toBe(DEFAULT_LOG_LEVEL)
    expect(defaultOf('LODESTAR_DB_PATH')).toBe(DEFAULT_DATABASE_PATH)
  })

  /**
   * 被跳过的那两个文件必须仍然「没有字面量」：`script-entry.ts` 是通用读取器（名字由调用方给），
   * 一旦有人往里写死一个变量名，上面的双向扫描就会漏掉它。
   */
  it('keeps the skipped generic reader free of literal variable names', () => {
    const text = readFileSync(join(SRC_ROOT, 'env', 'script-entry.ts'), 'utf8')
    expect([...text.matchAll(/'([A-Z][A-Z0-9_]{3,})'/g)].map((match) => match[1])).toEqual([])
  })
})

describe('runtime mode inventory default', () => {
  it('keeps the documented runtime mode default tied to DEFAULT_RUNTIME_MODE', () => {
    const runtimeMode = ENV_INVENTORY.find((entry) => entry.name === 'LODESTAR_RUNTIME_MODE')
    expect(runtimeMode).toMatchObject({ name: 'LODESTAR_RUNTIME_MODE', required: false, default: DEFAULT_RUNTIME_MODE })
    expect(DEFAULT_RUNTIME_MODE).toBe('ordinary')
  })
})
