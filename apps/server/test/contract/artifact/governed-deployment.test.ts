import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { expect, it } from 'vitest'

import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const command = ['scripts/start-governed.mjs']

it('starts the deployment wrapper over TCP with an explicit host and releases the v3 database on shutdown', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lodestar-deployment-'))
  const database = join(directory, 'runtime.sqlite')
  const module = join(directory, 'host.mjs')
  const port = await findSafeLoopbackPort()
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    CAPSET_DIR: directory,
    BACKEND_BASE_URL: 'http://127.0.0.1:1/api',
    MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
    MODEL_API_KEY: 'deployment-test',
    MODEL_ID: 'deployment-test',
    LODESTAR_SCOPE_POLICY: 'off',
    LODESTAR_WRITE_TOOLS: 'off',
    LODESTAR_DB_PATH: database,
    LODESTAR_GOVERNANCE_HOST_MODULE: module,
  }

  try {
    writeFileSync(
      join(directory, 'capset.json'),
      JSON.stringify({ name: 'deployment-test', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } })
    )
    writeFileSync(
      module,
      `
      export const governanceHost = {
        authority: {
          async authorize(request) {
            if (request.action !== 'conversation.list' || request.scope.subjectId !== 'deployment-test') {
              return { outcome: 'denied', reason: 'outside the startup test' }
            }
            return { outcome: 'granted', scope: request.scope, fieldScope: request.fieldScope,
              validUntil: request.now + 60_000, proofRef: 'deployment-read' }
          },
        },
        clock: { now: Date.now },
      }
      // Windows child.kill terminates the process without delivering a JS signal.
      if (process.platform === 'win32') process.once('message', () => {
        process.disconnect()
        process.emit('SIGTERM')
      })
      `
    )
    const missingHost = spawnSync(process.execPath, command, {
      env: { ...env, LODESTAR_GOVERNANCE_HOST_MODULE: '' },
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(missingHost.status).toBe(1)
    expect(missingHost.stderr).toContain('governance_host_required')
    expect(existsSync(database)).toBe(false)
    expect(existsSync(`${database}.lock`)).toBe(false)

    const trustedBind = spawnSync(process.execPath, command, {
      env: { ...env, HOST: '0.0.0.0', LODESTAR_GOVERNED_TRUSTED_GATEWAY: 'true' },
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(trustedBind.status).toBe(1)
    expect(trustedBind.stderr).toContain('invalid_input')
    expect(existsSync(database)).toBe(false)
    expect(existsSync(`${database}.lock`)).toBe(false)

    const untrustedBind = spawnSync(process.execPath, command, {
      env: { ...env, HOST: '0.0.0.0', LODESTAR_GOVERNED_TRUSTED_GATEWAY: 'false' },
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(untrustedBind.status).toBe(1)
    expect(untrustedBind.stderr).toContain('LODESTAR_GOVERNED_TRUSTED_GATEWAY')
    expect(existsSync(database)).toBe(false)
    expect(existsSync(`${database}.lock`)).toBe(false)

    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { openSqliteStore, enableLifecycleGovernance } from '@eosway/lodestar-persistence/sqlite'; openSqliteStore(process.argv[1]).close(); enableLifecycleGovernance(process.argv[1])",
        database,
      ],
      { timeout: 5000 }
    )

    const baseline = readFileSync(database)
    const child = spawn(process.execPath, command, { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const exited = once(child, 'close')
    let startupOutput = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      startupOutput += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      startupOutput += chunk.toString('utf8')
    })
    try {
      const url = `http://127.0.0.1:${port}/conversations`
      for (let attempt = 0; attempt < 100 && !startupOutput.includes('lodestar-server listening'); attempt += 1) {
        if (child.exitCode !== null) break
        await delay(50)
      }
      expect(startupOutput).toContain('lodestar-server listening')
      expect(existsSync(`${database}.lock`)).toBe(true)
      const unauthenticated = await fetch(url, { signal: AbortSignal.timeout(3000) })
      expect(unauthenticated.status).toBe(200)
      expect(await unauthenticated.json()).toMatchObject({ error: 11432, code: 'missing_identity' })
      const readable = await fetch(url, {
        headers: { 'x-lodestar-user': 'v1;id=deployment-test;u=Deployment', authorization: 'Bearer startup-test' },
        signal: AbortSignal.timeout(3000),
      })
      expect(readable.status).toBe(200)
      expect(await readable.json()).toMatchObject({ items: [] })

      if (process.platform === 'win32') child.send('shutdown')
      else child.kill('SIGTERM')
      const result = await Promise.race([exited, delay(5000, undefined, { ref: false })])
      expect(result, startupOutput).toEqual([0, null])
      expect(startupOutput).toContain('lodestar-server shutting down')
      expect(existsSync(`${database}.lock`)).toBe(false)
      expect(readFileSync(database).equals(baseline)).toBe(true)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)

it.each([
  [200, 'application/json', { error: 11432, code: 'missing_identity' }, 0],
  [200, 'application/json', { items: [] }, 1],
  [200, 'application/json', { code: 'missing_identity' }, 1],
  [200, 'application/json', { error: 11401, code: 'missing_identity' }, 1],
  [401, 'application/json', { error: 11432, code: 'missing_identity' }, 1],
  [200, 'text/html', { error: 11432, code: 'missing_identity' }, 1],
] as const)('Docker health check requires the paired anonymous error (HTTP %i, %s, %j)', (status, contentType, body, expected) => {
  const dockerfile = readFileSync('../../Dockerfile', 'utf8').replaceAll('\r\n', '\n')
  const probe = dockerfile.match(/^ {2}CMD node -e "([^"]+)"$/m)?.[1]
  expect(probe).toBeDefined()
  const fetchStub = `globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify(body))}, ${JSON.stringify({
    status,
    headers: { 'content-type': contentType },
  })});`
  expect(spawnSync(process.execPath, ['-e', fetchStub + probe], { encoding: 'utf8' }).status).toBe(expected)
})
