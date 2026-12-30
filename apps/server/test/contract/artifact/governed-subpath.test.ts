import { execFileSync, spawnSync } from 'node:child_process'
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

it('does not emit the retired ordinary, testing, or direct-model smoke artifacts', () => {
  for (const path of [
    'dist/index.js',
    'dist/testing.js',
    'dist/dev/smoke.js',
    'dist/dev/smoke-cost.js',
    'src/index.ts',
    'src/testing.ts',
    'src/dev/smoke.ts',
    'src/dev/smoke-cost.ts',
  ]) {
    expect(existsSync(join(packageRoot, path)), path).toBe(false)
  }

  expect(existsSync(join(packageRoot, 'dist', 'dev', 'smoke.js'))).toBe(false)
  expect(existsSync(join(packageRoot, 'src', 'dev', 'smoke.ts'))).toBe(false)
  const direct = spawnSync(process.execPath, ['dist/dev/smoke.js'], {
    cwd: packageRoot,
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...process.env,
      MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
      MODEL_API_KEY: 'negative-probe',
      MODEL_ID: 'negative-probe',
    },
  })
  expect(direct.status).not.toBe(0)
  expect(direct.stdout).toBe('')
  expect(direct.stderr).toMatch(/Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/)
  expect(direct.stderr).toContain('smoke.js')
})
