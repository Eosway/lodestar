import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import { enableLifecycleGovernance, openLifecycleGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { startGovernedServer } from '../../../src/governed.js'
import { GovernanceHostError, type GovernedHost } from '../../../src/identity.js'
import { loadSchemas } from '../../../src/schemas.js'
import { createLogger } from '../../../src/logging.js'
import { composeGoverned } from '../../../src/assembly/compose.js'
import { readSettings } from '../../../src/assembly/settings.js'
import type { EnvSource } from '../../../src/env/index.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function prepareDatabase(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-50-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

async function minimalCapset() {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-50-capset-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(
    join(dir, 'capset.json'),
    JSON.stringify({ name: 'p02-50-minimal', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } }),
    'utf8'
  )
  return loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
}

function host(): GovernedHost {
  return {
    authority: {
      async authorize(request) {
        return {
          outcome: 'granted',
          scope: request.scope,
          validUntil: request.now + 60_000,
          proofRef: `proof-${request.action}`,
          fieldScope: request.fieldScope,
        }
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    observeInvalidation() {
      return () => {}
    },
  }
}

function baseEnv(databasePath: string, overrides: EnvSource = {}): EnvSource {
  return {
    BACKEND_BASE_URL: 'http://127.0.0.1:1/api',
    CAPSET_DIR: '/tmp/p02-50-unused-capset',
    MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
    MODEL_API_KEY: 'p02-50-model-key',
    MODEL_ID: 'p02-50-model',
    LODESTAR_SCOPE_POLICY: 'off',
    LODESTAR_WRITE_TOOLS: 'off',
    LODESTAR_DB_PATH: databasePath,
    LODESTAR_APPROVAL_SWEEP_MS: '1000',
    ...overrides,
  }
}

describe('P02-50 governed startup guard', () => {
  it('requires a valid governance host before reading the database or capset', async () => {
    await expect(startGovernedServer(baseEnv(prepareDatabase('no-host')), { governanceHost: undefined as never })).rejects.toMatchObject({
      name: 'GovernanceHostError',
      code: 'governance_host_required',
    })
    await expect(startGovernedServer(baseEnv(prepareDatabase('bad-host')), { governanceHost: {} as never })).rejects.toMatchObject({
      name: 'GovernanceHostError',
      code: 'governance_host_invalid',
    })
    expect(new GovernanceHostError('governance_host_invalid', 'x')).toBeInstanceOf(Error)
  })

  it('refuses legacy runtime, identity and plaintext credential environment switches', async () => {
    for (const [variable, value] of [
      ['LODESTAR_RUNTIME_MODE', 'governed'],
      ['IDENTITY_MODE', 'dev'],
      ['ACTOR_ID', 'actor-dev'],
      ['BACKEND_AUTHORIZATION', 'Bearer legacy-secret'],
      ['LODESTAR_DB_RESET', '1'],
    ] as const) {
      await expect(
        startGovernedServer(baseEnv(prepareDatabase(`legacy-${variable}`), { [variable]: value }), {
          governanceHost: host(),
          signals: false,
        })
      ).rejects.toMatchObject({ name: 'EnvError' })
    }
  })

  it('starts through the sole governed entry with injected listen and keeps the testing entry intact', async () => {
    const capset = await minimalCapset()
    let listenCalls = 0
    const started = await startGovernedServer(baseEnv(prepareDatabase('start')), {
      governanceHost: host(),
      signals: false,
      loadCapset: async () => capset,
      listen: async (_app, options) => {
        listenCalls += 1
        expect(options.port).toBeGreaterThanOrEqual(0)
        return 'http://127.0.0.1:40123'
      },
    })
    expect(started.mode).toBe('governed')
    expect(started.activePaths).toEqual(['lifecycle'])
    expect(started.address).toBe('http://127.0.0.1:40123')
    expect(started.credentials).toBeDefined()
    expect(listenCalls).toBe(1)
    expect(started.app.hasRoute({ method: 'POST', url: '/runs' })).toBe(true)
    await started.close()
    await started.close()
  })

  it('rejects governed composition before recovery or listen when businessAttemptBindings is missing', async () => {
    const path = prepareDatabase('missing-port')
    const store = openLifecycleGovernedSqliteStore(path)
    try {
      const capset = await minimalCapset()
      const settings = readSettings(baseEnv(path, { CAPSET_DIR: '/tmp/p02-50-unused-capset' })).settings
      await expect(
        composeGoverned({
          settings,
          store,
          host: host() as never,
          logger: createLogger({ level: 'silent' }),
          capset,
        } as never)
      ).rejects.toThrow('business_attempt_bindings_required')
    } finally {
      store.close()
    }
  })
})
