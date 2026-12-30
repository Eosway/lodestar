import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import { enableLifecycleGovernance, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import type { EnvSource } from '../../../src/env/index.js'
import { startGovernedServer, type StartedGovernedServer } from '../../../src/governed.js'
import type { GovernedHost } from '../../../src/identity.js'
import { loadSchemas } from '../../../src/schemas.js'

const fixtureCapset = fileURLToPath(new URL('../../../../../tools/eval/selftest/fixtures/eval-harness-capset/', import.meta.url))
const tempDirs: string[] = []
const started: StartedGovernedServer[] = []

afterEach(async () => {
  while (started.length > 0) await started.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function prepareDatabase(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-n14-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

function capsetCopyWithSensitiveMarkers(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-n14-capset-'))
  tempDirs.push(dir)
  cpSync(fixtureCapset, dir, { recursive: true })
  const readToolPath = join(dir, 'tools', 'device.list.json')
  const readTool = JSON.parse(readFileSync(readToolPath, 'utf8')) as {
    readonly inputSchema: { readonly properties: Record<string, Record<string, unknown>> }
  }
  readTool.inputSchema.properties.sn = { ...readTool.inputSchema.properties.sn, secret: true, writeOnly: true }
  writeFileSync(readToolPath, JSON.stringify(readTool), 'utf8')
  return dir
}

function baseEnv(databasePath: string, capsetDir: string, writeToolsMode: 'off' | 'on'): EnvSource {
  return {
    BACKEND_BASE_URL: 'http://127.0.0.1:1/api',
    CAPSET_DIR: capsetDir,
    MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
    MODEL_API_KEY: 'n14-catalog-test-key',
    MODEL_ID: 'n14-catalog-test-model',
    LODESTAR_SCOPE_POLICY: 'off',
    LODESTAR_WRITE_TOOLS: writeToolsMode,
    LODESTAR_DB_PATH: databasePath,
    LODESTAR_APPROVAL_SWEEP_MS: '1000',
  }
}

const identityHeaders = {
  'x-lodestar-user': 'v1;id=actor_a;u=Actor%20A',
  authorization: 'Bearer n14-catalog-test',
  'content-type': 'application/json',
}
const otherIdentityHeaders = {
  'x-lodestar-user': 'v1;id=actor_b;u=Actor%20B',
  authorization: 'Bearer n14-catalog-test',
  'content-type': 'application/json',
}

function recordingHost(): {
  readonly host: GovernedHost
  readonly calls: Array<{ readonly action: string; readonly subjectId: string; readonly domainId: string; readonly fieldScope?: readonly string[] }>
} {
  const calls: Array<{ readonly action: string; readonly subjectId: string; readonly domainId: string; readonly fieldScope?: readonly string[] }> = []
  const host: GovernedHost = {
    authority: {
      async authorize(request) {
        calls.push({
          action: request.action,
          subjectId: request.scope.subjectId,
          domainId: request.scope.domainId,
          ...(request.fieldScope === undefined ? {} : { fieldScope: request.fieldScope }),
        })
        if (request.action !== 'capability.list' || request.scope.subjectId !== 'actor_a' || request.scope.domainId !== 'default') {
          return { outcome: 'denied', reason: 'outside N14 catalog acceptance' }
        }
        return {
          outcome: 'granted',
          scope: request.scope,
          fieldScope: request.fieldScope,
          validUntil: request.now + 60_000,
          proofRef: 'n14-catalog-read',
        }
      },
    },
    clock: { now: () => 1_700_000_000_000 },
  }
  return { host, calls }
}

async function startLauncher(capsetDir: string, writeToolsMode: 'off' | 'on', host: GovernedHost): Promise<StartedGovernedServer> {
  const server = await startGovernedServer(baseEnv(prepareDatabase(writeToolsMode), capsetDir, writeToolsMode), {
    governanceHost: host,
    signals: false,
    listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
  })
  started.push(server)
  return server
}

function expectMinimalCatalogShape(body: unknown): Array<Record<string, unknown>> {
  expect(body).toEqual(expect.any(Object))
  const record = body as Record<string, unknown>
  expect(Object.keys(record)).toEqual(['tools'])
  expect(Array.isArray(record.tools)).toBe(true)
  const tools = record.tools as Array<Record<string, unknown>>
  for (const tool of tools) {
    expect(Object.keys(tool)).toEqual(expect.arrayContaining(['name', 'title', 'kind', 'inputSchema']))
    expect(Object.keys(tool).every((key) => ['name', 'title', 'kind', 'ui', 'inputSchema'].includes(key))).toBe(true)
    expect(tool).not.toHaveProperty('withheld')
    expect(tool).not.toHaveProperty('diagnostics')
    expect(tool).not.toHaveProperty('writeTools')
    expect(tool).not.toHaveProperty('capset')
  }
  const serialized = JSON.stringify(tools)
  expect(serialized).not.toContain('WRITE_TOOLS_DISABLED')
  expect(serialized).not.toContain('withheld')
  expect(serialized).not.toContain('diagnostics')
  expect(serialized).not.toContain('writeTools')
  expect(serialized).not.toContain('"secret"')
  expect(serialized).not.toContain('"writeOnly"')
  expect(serialized).not.toContain('"maxLength"')
  return tools
}

describe('N14 capabilities catalog on the production governed launcher', () => {
  it('off exposes only the filtered read tool with minimal public fields and enforces identity/domain authorization', async () => {
    const capsetDir = capsetCopyWithSensitiveMarkers()
    const capset = await loadCapsetFromDisk({ dir: capsetDir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    expect(capset.registry.names().sort()).toEqual(['device.add', 'device.list'])
    const { host, calls } = recordingHost()
    const server = await startLauncher(capsetDir, 'off', host)
    const base = server.address.replace(/\/$/, '')

    const response = await fetch(`${base}/capabilities`, { headers: identityHeaders })
    expect(response.status).toBe(200)
    const tools = expectMinimalCatalogShape(await response.json())
    expect(tools.map((tool) => tool.name)).toEqual(['device.list'])
    expect(tools[0]).toMatchObject({ name: 'device.list', title: '查询设备列表', kind: 'business.query' })
    expect(calls).toEqual([
      {
        action: 'capability.list',
        subjectId: 'actor_a',
        domainId: 'default',
        fieldScope: ['catalog.tools', 'tool.name', 'tool.title', 'tool.kind', 'tool.ui', 'tool.inputSchema'],
      },
    ])

    const anonymous = await fetch(`${base}/capabilities`)
    expect(anonymous.status).toBe(200)
    await expect(anonymous.json()).resolves.toEqual({ error: 11432, code: 'missing_identity' })

    const missingCredential = await fetch(`${base}/capabilities`, { headers: { 'x-lodestar-user': identityHeaders['x-lodestar-user'] } })
    expect(missingCredential.status).toBe(200)
    await expect(missingCredential.json()).resolves.toEqual({ error: 11401, code: 'missing_credential' })

    const denied = await fetch(`${base}/capabilities`, { headers: otherIdentityHeaders })
    expect(denied.status).toBe(200)
    await expect(denied.json()).resolves.toEqual({ error: 11404, code: 'not_found' })
    expect(calls.at(-1)).toMatchObject({ action: 'capability.list', subjectId: 'actor_b', domainId: 'default' })
  })

  it('on exposes both read and write tools from the same filtered source without internal fields', async () => {
    const capsetDir = capsetCopyWithSensitiveMarkers()
    const { host } = recordingHost()
    const server = await startLauncher(capsetDir, 'on', host)
    const base = server.address.replace(/\/$/, '')

    const response = await fetch(`${base}/capabilities`, { headers: identityHeaders })
    expect(response.status).toBe(200)
    const tools = expectMinimalCatalogShape(await response.json())
    expect(tools.map((tool) => tool.name).sort()).toEqual(['device.add', 'device.list'])
    expect(tools.find((tool) => tool.name === 'device.add')).toMatchObject({ title: '新增设备', kind: 'business.command' })
  })
})
