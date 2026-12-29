import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

const packageRoot = fileURLToPath(new URL('../../../', import.meta.url))

it('resolves governed to the built factory and rejects the retired package entry points', () => {
  const result = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          const governed = '@eosway/lodestar-server/governed';
          const entry = await import(governed);
          const codes = {};
          for (const specifier of ['@eosway/lodestar-server', '@eosway/lodestar-server/testing']) {
            try {
              await import(specifier);
              codes[specifier] = 'resolved';
            } catch (error) {
              codes[specifier] = error.code;
            }
          }
          console.log(JSON.stringify({
            codes,
            keys: Object.keys(entry).sort(),
            resolved: import.meta.resolve(governed),
            factory: typeof entry.startGovernedServer,
          }));
        `,
      ],
      { cwd: packageRoot, encoding: 'utf8' }
    )
  ) as { codes: Record<string, string>; keys: string[]; resolved: string; factory: string }

  expect(result.resolved).toMatch(/\/apps\/server\/dist\/governed\.js$/)
  expect(result.keys).toEqual(['GovernanceHostError', 'startGovernedServer'])
  expect(result.factory).toBe('function')
  expect(result.codes).toEqual({
    '@eosway/lodestar-server': 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    '@eosway/lodestar-server/testing': 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  })
})

it('does not emit the retired ordinary or testing artifacts', () => {
  for (const path of ['dist/index.js', 'dist/testing.js', 'src/index.ts', 'src/testing.ts']) {
    expect(existsSync(join(packageRoot, path)), path).toBe(false)
  }
})
