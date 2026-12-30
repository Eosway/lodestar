import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { enableLifecycleGovernance, openLifecycleGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type { WaitView } from '@eosway/lodestar-spec'
import { expect, it } from 'vitest'

const childScript = `
import { startGovernedServer } from '@eosway/lodestar-server/governed'
const start = await startGovernedServer(process.env, {
  governanceHost: {
    clock: { now: () => Date.now() + Number(process.env.TEST_CLOCK_OFFSET ?? 0) },
    authority: { async authorize(request) {
      if (process.env.TEST_DENY_EXECUTE === '1' && request.action === 'operation.execute') {
        return { outcome: 'denied', reason: 'host-denied' }
      }
      if (process.env.TEST_HOLD_EXECUTE === '1' && request.action === 'operation.execute') {
        process.send({ kind: 'before-execute' })
        return new Promise(() => {})
      }
      return { outcome: 'granted', scope: request.scope, validUntil: request.now + 60000,
        proofRef: 'secret-test-' + request.action, fieldScope: request.fieldScope }
    } },
  },
  signals: false,
  listen: app => app.listen({ host: '127.0.0.1', port: 0 }),
})
process.on('message', async message => {
  if (message !== 'stop') return
  await start.close()
  process.disconnect()
})
process.send(start.address)
`

function worker(env: NodeJS.ProcessEnv): {
  readonly child: ChildProcess
  readonly address: Promise<string>
  readonly beforeExecute: Promise<void>
  readonly logs: string[]
  readonly stop: (crash?: boolean) => Promise<void>
} {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childScript], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const logs: string[] = []
  child.stderr?.on('data', (chunk: Buffer) => logs.push(String(chunk)))
  child.stdout?.on('data', (chunk: Buffer) => logs.push(String(chunk)))
  const exit = once(child, 'exit')
  const beforeExecute = new Promise<void>((resolve) =>
    child.on('message', (message: unknown) => {
      if (typeof message === 'object' && message !== null && 'kind' in message && message.kind === 'before-execute') resolve()
    })
  )
  const address = Promise.race([
    once(child, 'message').then(([message]) => {
      if (typeof message !== 'string' || !message.startsWith('http://127.0.0.1:')) throw new Error('Invalid governed address')
      return message.replace(/\/$/, '')
    }),
    exit.then(([code]) => {
      throw new Error(`Governed child exited before listen (${code})`)
    }),
  ])
  return {
    child,
    address,
    logs,
    beforeExecute,
    async stop(crash = false) {
      if (child.exitCode === null && child.signalCode === null) {
        if (crash) child.kill()
        else child.send('stop')
      }
      const [code] = await exit
      if (!crash) expect(code).toBe(0)
    },
  }
}

async function until<T>(check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 8000
  for (;;) {
    const result = await check()
    if (result !== undefined) return result
    if (Date.now() >= deadline) throw new Error('Governed state was not reached')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

it.each([
  { approved: false, restart: 'active' },
  { approved: true, restart: 'active' },
  { approved: true, restart: 'expired' },
  { approved: false, restart: 'unknown' },
  { approved: false, restart: 'denied' },
  { approved: false, restart: 'cancelled' },
])(
  'recovers a governed secret input (approved=$approved, restart=$restart)',
  async ({ approved, restart }) => {
    const unknown = restart === 'unknown'
    const directory = await mkdtemp(join(tmpdir(), 'lodestar-governed-secret-'))
    const databasePath = join(directory, 'runtime.db')
    const capset = fileURLToPath(new URL('../../../../../tools/eval/selftest/fixtures/eval-wait-form-context/capset/', import.meta.url))
    const discarded = 'discarded-' + randomUUID()
    const accepted = 'accepted-' + randomUUID()
    const ordinary = 'ordinary-display-name'
    let modelRequests = 0
    let writes = 0
    let verifyRequests = 0
    let requestLeaked = false
    let bodyMatched = false
    let toolReceiptChecks: { readonly call: boolean; readonly result: boolean; readonly fields: boolean } | undefined
    let modelSchemaSafe = true
    const loopback = createServer(async (request, response) => {
      const parts: Buffer[] = []
      for await (const part of request) parts.push(Buffer.from(part as Buffer))
      const body = Buffer.concat(parts).toString('utf8')
      if (request.url === '/v1/chat/completions') {
        modelRequests++
        requestLeaked ||= body.includes(discarded) || body.includes(accepted)
        const { messages, tools } = JSON.parse(body) as {
          readonly messages: readonly { role: string; content?: string; tool_call_id?: string }[]
          readonly tools?: readonly { function: { name: string; parameters: unknown } }[]
        }
        const modelSchema = tools?.find((tool) => tool.function.name === 'vault.configure')?.function.parameters
        if (modelRequests === 1) modelSchemaSafe = modelSchema !== undefined && !JSON.stringify(modelSchema).includes('unlockCode')
        const tool = messages.find((message) => message.role === 'tool')
        if (tool !== undefined) {
          const content = tool.content ?? ''
          const receipts = [...content.matchAll(/\[lodestar-tool-execution-receipt:v1\]\s*(.*?)\s*\[\/lodestar-tool-execution-receipt:v1\]/gs)]
          if (!requestLeaked && receipts.length === 1) {
            const receipt = JSON.parse(receipts[0]![1]!) as Record<string, unknown>
            toolReceiptChecks = {
              call: typeof tool.tool_call_id === 'string' && receipt.toolCallId === tool.tool_call_id,
              result: isDeepStrictEqual(receipt.result, { status: 'succeeded', isError: false, truncated: false }),
              fields: isDeepStrictEqual(receipt.userSuppliedInputs, {
                via: 'lodestar_wait_form',
                inputVersion: 3,
                fields: [
                  { path: 'displayName', value: ordinary },
                  { path: 'unlockCode', masked: true, value: '***' },
                ],
                truncated: false,
              }),
            }
          }
        }
        const delta =
          tool === undefined
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_vault',
                    type: 'function',
                    function: {
                      name: 'vault.configure',
                      arguments: JSON.stringify({ deviceId: 'pump-42' }),
                    },
                  },
                ],
              }
            : { role: 'assistant', content: `Configured. Echo: ${accepted}` }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const [value, finish] of [
          [delta, null],
          [{}, tool === undefined ? 'tool_calls' : 'stop'],
        ] as const) {
          response.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-vault',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'vault-model',
              choices: [{ index: 0, delta: value, finish_reason: finish }],
            })}\n\n`
          )
        }
        response.end('data: [DONE]\n\n')
      } else if (request.url === '/vault/configure' && request.method === 'POST') {
        writes++
        const value = JSON.parse(body) as Record<string, unknown>
        bodyMatched = value.unlockCode === accepted && value.deviceId === 'pump-42' && value.displayName === ordinary && Object.keys(value).length === 3
        if (!unknown) response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 0, msg: accepted }))
      } else if (request.method === 'GET' && new URL(request.url ?? '/', 'http://127.0.0.1').pathname === '/device') {
        verifyRequests++
        requestLeaked ||=
          (request.url ?? '').includes(discarded) ||
          (request.url ?? '').includes(accepted) ||
          JSON.stringify(request.headers).includes(accepted) ||
          body.includes(accepted)
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: 0, result: { list: [{ sn: 'SN-WFC-BASE' }], pagination: { total: 1 } }, msg: accepted }))
      } else {
        response.writeHead(404).end()
      }
    })
    const children: ReturnType<typeof worker>[] = []
    try {
      loopback.listen(0, '127.0.0.1')
      await once(loopback, 'listening')
      const address = loopback.address()
      if (address === null || typeof address === 'string') throw new Error('Loopback did not listen')
      const origin = `http://127.0.0.1:${address.port}`
      const initialStore = openSqliteStore(databasePath)
      initialStore.close()
      enableLifecycleGovernance(databasePath)
      const environment = {
        BACKEND_BASE_URL: origin,
        CAPSET_DIR: capset,
        LODESTAR_DB_PATH: databasePath,
        MODEL_BASE_URL: `${origin}/v1`,
        MODEL_API_KEY: 'test-model-key',
        MODEL_ID: 'vault-model',
        LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
        LODESTAR_SCOPE_POLICY: 'off',
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_APPROVAL_SWEEP_MS: '1000',
      }
      const headers = { 'x-lodestar-user': 'v1;id=vault_actor;u=Vault', authorization: 'Bearer test-token', 'content-type': 'application/json' }
      const safe = (raw: string) => {
        expect(raw.includes(discarded) || raw.includes(accepted)).toBe(false)
        return JSON.parse(raw) as Record<string, unknown>
      }
      let baseUrl = ''
      const start = async (hold = false, offset = 0, deny = false) => {
        const process = worker({
          ...environment,
          TEST_HOLD_EXECUTE: hold ? '1' : '0',
          TEST_DENY_EXECUTE: deny ? '1' : '0',
          TEST_CLOCK_OFFSET: String(offset),
        })
        children.push(process)
        baseUrl = await process.address
        return process
      }
      const post = (path: string, value: object, key: string) =>
        fetch(baseUrl + path, {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': key },
          body: JSON.stringify(value),
        })
      const get = async (path: string) => {
        const response = await fetch(baseUrl + path, { headers })
        expect(response.status).toBe(200)
        return safe(await response.text())
      }
      const a = await start(approved)
      const open = await post('/runs', { input: 'Configure the device' }, 'start-vault')
      expect(open.status).toBe(202)
      const { runId } = safe(await open.text()) as { runId: string }
      const runPath = `/runs/${runId}`
      const waitsPath = `${runPath}/waits`
      const wait = <K extends WaitView['kind']>(kind: K) =>
        until(async () =>
          ((await get(waitsPath)).waits as WaitView[]).find((item): item is Extract<WaitView, { kind: K }> => item.kind === kind && item.status === 'open')
        )
      const initial = await wait('input')
      expect(modelSchemaSafe).toBe(true)
      expect(initial.form?.fields).toContainEqual(expect.objectContaining({ path: 'unlockCode', secret: true }))
      const oldPath = `${waitsPath}/${initial.id}/input`
      const original = { inputVersion: initial.inputVersion, values: { displayName: ordinary, unlockCode: discarded } }
      const bad = await post(oldPath, { ...original, values: { ...original.values, unlockCode: 'x' } }, 'vault-invalid-input')
      expect(bad.status).toBe(200)
      expect(safe(await bad.text())).toMatchObject({ error: 11453, code: 'invalid_wait_input' })
      const duplicateValue = await post(oldPath, { ...original, values: { displayName: discarded, unlockCode: discarded } }, 'vault-duplicate-secret')
      expect(duplicateValue.status).toBe(200)
      expect(safe(await duplicateValue.text())).toMatchObject({ error: 11453, code: 'invalid_wait_input' })
      const faultDb = new DatabaseSync(databasePath)
      try {
        // A persistent SQLite trigger affects the server connection and is removed before reopening.
        faultDb.exec(`CREATE TRIGGER governed_secret_submission_rollback BEFORE INSERT ON runtime_lifecycle_receipts
        WHEN NEW.kind = 'wait.input' BEGIN SELECT RAISE(ABORT, 'forced submission rollback'); END`)
        const failed = await post(oldPath, original, 'vault-original-input')
        expect(failed.status).toBe(200)
        expect(safe(await failed.text())).toEqual({ error: 11500, code: 'INTERNAL', message: 'internal error' })
        expect((await wait('input')).id).toBe(initial.id)
        const count = faultDb.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'").get(runId)
        expect(count?.count).toBe(0)
      } finally {
        faultDb.exec('DROP TRIGGER main.governed_secret_submission_rollback')
        faultDb.close()
      }
      const first = await post(oldPath, original, 'vault-original-input')
      expect(first.status).toBe(201)
      const firstReceipt = safe(await first.text())
      expect(firstReceipt).toMatchObject({ operationStatus: 'awaiting_approval' })
      const replay = await post(oldPath, original, 'vault-original-input')
      expect(replay.status).toBe(200)
      expect(safe(await replay.text())).toEqual(firstReceipt)
      const changed = await post(oldPath, { ...original, values: { ...original.values, unlockCode: accepted } }, 'vault-original-input')
      expect(changed.status).toBe(200)
      expect(safe(await changed.text())).toEqual({ error: 11409, code: 'idempotency_key_conflict' })
      const oldApproval = await wait('approval')
      let historicalDecision: Record<string, unknown> | undefined
      if (approved) {
        const result = await post(`${waitsPath}/${oldApproval.id}/decision`, { decision: 'approve' }, 'old-approval')
        expect(result.status).toBe(201)
        historicalDecision = safe(await result.text())
        await a.beforeExecute
      }
      if (restart === 'cancelled') {
        const result = await post(`${runPath}/cancel`, {}, 'cancel-vault')
        expect([200, 202]).toContain(result.status)
        await until(async () => {
          const value = await get(`${runPath}/snapshot`)
          return (value.run as { status: string }).status === 'cancelled' ? value : undefined
        })
      }
      expect(writes).toBe(0)
      await a.stop(true)

      if (!approved && restart === 'active') {
        const corruptionPath = join(directory, 'corrupt.db')
        const originalDb = new DatabaseSync(databasePath, { readOnly: true })
        try {
          originalDb.prepare('VACUUM INTO ?').run(corruptionPath)
        } finally {
          originalDb.close()
        }
        const corruption = new DatabaseSync(corruptionPath)
        const row = corruption.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'").get(runId)
        const raw = String(row?.result_json)
        const acceptedReceipt = JSON.parse(raw) as Record<string, unknown>
        const immutableTrigger = String(corruption.prepare("SELECT sql FROM sqlite_schema WHERE name = 'runtime_lifecycle_receipts_no_update'").get()?.sql)
        const update = corruption.prepare("UPDATE runtime_lifecycle_receipts SET result_json = ? WHERE run_id = ? AND kind = 'wait.input'")
        try {
          const { secretInput, ...withoutSecretInput } = acceptedReceipt
          const variants = [
            raw.replace('"secretInput":{', '"secretInput":{"v":1,'),
            JSON.stringify({ ...acceptedReceipt, inputRevision: 3 }),
            JSON.stringify({ ...acceptedReceipt, secretInput: { ...(secretInput as object), unexpected: true } }),
            JSON.stringify(withoutSecretInput),
          ]
          for (const variant of variants) {
            expect(variant === raw).toBe(false)
            corruption.exec('DROP TRIGGER runtime_lifecycle_receipts_no_update')
            update.run(variant, runId)
            corruption.exec(immutableTrigger)
            expect(() => openLifecycleGovernedSqliteStore(corruptionPath).close()).toThrow('lifecycle secret input receipt mismatch')
          }
        } finally {
          corruption.close()
        }
      }

      const b = await start(false, restart === 'expired' ? Date.parse(oldApproval.expiresAt) - Date.now() + 1000 : 0, restart === 'denied')
      const snapshot = await get(`${runPath}/snapshot`)
      expect(snapshot).toBeDefined()
      const firstWaits = (snapshot.waits as WaitView[]).filter((item) => item.status === 'open')
      if (restart === 'expired') {
        expect(firstWaits).toEqual([])
        expect(snapshot.operations).toEqual([expect.objectContaining({ id: initial.operationId, outcome: expect.objectContaining({ kind: 'expired' }) })])
        expect(writes).toBe(0)
        expect(modelRequests).toBe(1)
        return
      }
      if (restart === 'denied' || restart === 'cancelled') {
        expect(firstWaits.map((item) => item.id)).toEqual(restart === 'denied' ? [oldApproval.id] : [])
        expect((snapshot.waits as WaitView[]).filter((item) => item.kind === 'input').map((item) => item.id)).toEqual([initial.id])
        const stale = await post(oldPath, original, 'vault-original-input')
        expect(stale.status).toBe(200)
        expect(safe(await stale.text())).toMatchObject({ error: 11473, code: 'wait_already_submitted' })
        const afterReplay = await get(`${runPath}/snapshot`)
        expect(afterReplay.lastEventSeq).toBe(snapshot.lastEventSeq)
        expect(modelRequests).toBe(1)
        expect(writes).toBe(0)
        expect(verifyRequests).toBe(0)
        return
      }
      // This synchronous post-listen check distinguishes the initial recovery RED from a later timeout.
      expect(firstWaits).toEqual([
        expect.objectContaining({
          kind: 'input',
          operationId: initial.operationId,
          expiresAt: initial.expiresAt,
          inputVersion: oldApproval.inputVersion,
          form: expect.objectContaining({ missing: ['unlockCode'] }),
        }),
      ])
      const reentry = firstWaits[0]!
      expect(reentry.id).not.toBe(initial.id)
      const stale = await post(oldPath, original, 'vault-original-input')
      expect(stale.status).toBe(200)
      expect(safe(await stale.text())).toMatchObject({ error: 11473, code: 'wait_already_submitted' })
      const oldDecision = await post(`${waitsPath}/${oldApproval.id}/decision`, { decision: 'approve' }, 'try-old-approval')
      expect(oldDecision.status).toBe(200)
      if (!approved) expect(safe(await oldDecision.text())).toMatchObject({ error: 11475, code: 'wait_cancelled' })
      if (approved) expect(safe(await oldDecision.text())).toEqual(historicalDecision)
      const afterReplay = await get(`${runPath}/snapshot`)
      expect(afterReplay.lastEventSeq).toBe(snapshot.lastEventSeq)
      expect(afterReplay.operations).toEqual(snapshot.operations)
      const replayDb = new DatabaseSync(databasePath, { readOnly: true })
      try {
        expect(replayDb.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'").get(runId)?.count).toBe(1)
        expect(replayDb.prepare('SELECT input_version FROM runtime_operations WHERE id = ?').get(initial.operationId)?.input_version).toBe(reentry.inputVersion)
      } finally {
        replayDb.close()
      }
      if (!approved && !unknown) {
        await new Promise((resolve) => setTimeout(resolve, 1200))
        expect((await get(`${runPath}/snapshot`)).waits).toEqual(snapshot.waits)
      }
      expect(modelRequests).toBe(1)
      expect(writes).toBe(0)
      const other = await fetch(baseUrl + `${waitsPath}/${reentry.id}/input`, {
        method: 'POST',
        headers: { ...headers, 'x-lodestar-user': 'v1;id=other_actor;u=Other' },
        body: JSON.stringify({ inputVersion: reentry.inputVersion, values: { unlockCode: accepted } }),
      })
      expect(other.status).toBe(200)
      expect(safe(await other.text())).toMatchObject({ error: 11435, code: 'run_not_found' })
      const replacement = await post(
        `${waitsPath}/${reentry.id}/input`,
        {
          inputVersion: reentry.inputVersion,
          values: { unlockCode: accepted },
        },
        'vault-replacement-input'
      )
      expect(replacement.status).toBe(201)
      const newApproval = await wait('approval')
      expect(newApproval).toMatchObject({ operationId: initial.operationId, expiresAt: initial.expiresAt, inputVersion: reentry.inputVersion + 1 })
      const decision = await post(`${waitsPath}/${newApproval.id}/decision`, { decision: 'approve' }, 'new-approval')
      expect(decision.status).toBe(201)
      if (unknown) {
        await until(async () => (writes === 1 ? true : undefined))
        expect(bodyMatched).toBe(true)
        await b.stop(true)
        await start()
        const afterCrash = await get(`${runPath}/snapshot`)
        expect((afterCrash.waits as WaitView[]).some((item) => item.status === 'open' && item.kind === 'input')).toBe(false)
        const resumed = await post(`${runPath}/reauthorize`, { kind: 'resume-credentials' }, 'vault-resume-original-dispatch')
        expect(resumed.status).toBe(202)
        await until(async () => (verifyRequests === 1 ? true : undefined))
        expect(writes).toBe(1)
        expect(requestLeaked).toBe(false)
        return
      }
      const final = await until(async () => {
        const value = await get(`${runPath}/snapshot`)
        return (value.run as { status: string }).status === 'completed' ? value : undefined
      })
      expect(final).toBeDefined()
      const stream = await fetch(baseUrl + `${runPath}/events`, { headers, signal: AbortSignal.timeout(4000) })
      expect(stream.status).toBe(200)
      const events = await stream.text()
      expect(events.includes(reentry.id) && events.includes('wait.opened')).toBe(true)
      expect(events.includes(discarded) || events.includes(accepted)).toBe(false)
      expect(events.includes('[REDACTED]')).toBe(true)
      expect(modelRequests).toBe(2)
      expect(writes).toBe(1)
      expect(verifyRequests).toBe(0)
      expect(bodyMatched).toBe(true)
      expect(toolReceiptChecks).toEqual({ call: true, result: true, fields: true })
      expect(requestLeaked).toBe(false)

      const db = new DatabaseSync(databasePath, { readOnly: true })
      try {
        const dispatch = db.prepare('SELECT approval_wait_id FROM runtime_lifecycle_dispatches WHERE operation_id = ?').all(initial.operationId)
        expect(dispatch.map((item) => item.approval_wait_id)).toEqual([newApproval.id])
        const approvals = db.prepare('SELECT wait_id FROM runtime_lifecycle_approvals WHERE operation_id = ? ORDER BY input_revision').all(initial.operationId)
        expect(approvals.map((item) => item.wait_id)).toEqual(approved ? [oldApproval.id, newApproval.id] : [newApproval.id])
      } finally {
        db.close()
      }
      for (const file of [databasePath, databasePath + '-wal']) {
        const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return Buffer.alloc(0)
        })
        expect(bytes.includes(discarded) || bytes.includes(accepted)).toBe(false)
      }
      for (const process of children) expect(process.logs.some((log) => log.includes(discarded) || log.includes(accepted))).toBe(false)
    } finally {
      await Promise.all(children.map((process) => process.stop(process.child.signalCode !== null)))
      loopback.closeAllConnections()
      await new Promise<void>((resolve) => loopback.close(() => resolve()))
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  },
  30_000
)
