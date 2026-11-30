import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { SSE_HEARTBEAT, toSseFrame } from '@eosway/lodestar-runtime'

import { IdentityError, type IdentityResolver, type RequestIdentity } from './identity.js'
import type { RunHub, RunTask } from './run-hub.js'

export interface HttpOptions {
  readonly hub: RunHub
  readonly identity: IdentityResolver
  readonly createTask: (runId: string, identity: RequestIdentity) => RunTask
  readonly heartbeatMs?: number
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return undefined

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

function requireIdentity(options: HttpOptions, request: IncomingMessage, response: ServerResponse): RequestIdentity | undefined {
  try {
    return options.identity.resolve(request)
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error

    response.writeHead(401, {
      'content-type': 'application/json; charset=utf-8',
      'www-authenticate': 'Lodestar',
    })
    response.end(JSON.stringify({ error: error.code, message: error.message }))
    return undefined
  }
}

export function createHttpServer(options: HttpOptions): Server {
  const heartbeatMs = options.heartbeatMs ?? 15000

  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')

    if (request.method === 'POST' && url.pathname === '/runs') {
      const identity = requireIdentity(options, request, response)
      if (!identity) return

      const body = await readJson(request)
      const input = (body as { input?: unknown } | undefined)?.input

      if (typeof input !== 'string' || input.trim().length === 0) {
        sendJson(response, 400, { error: 'invalid_input', message: 'body.input 必须是非空字符串' })
        return
      }

      const runId = randomUUID()
      const { actor } = identity
      options.hub.start(runId, input, { id: actor.id, name: actor.name }, options.createTask(runId, identity))
      sendJson(response, 202, { runId })
      return
    }

    const match = /^\/runs\/([^/]+)\/events$/.exec(url.pathname)
    if (request.method === 'GET' && match) {
      const identity = requireIdentity(options, request, response)
      if (!identity) return

      const runId = decodeURIComponent(match[1])
      const subscription = options.hub.subscribe(
        runId,
        identity.actor.id,
        (envelope) => response.write(toSseFrame(envelope)),
        () => {
          clearInterval(heartbeat)
          response.end()
        }
      )

      if (!subscription) {
        sendJson(response, 404, { error: 'run_not_found' })
        return
      }

      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })

      const heartbeat = setInterval(() => response.write(SSE_HEARTBEAT), heartbeatMs)
      for (const envelope of subscription.replay) response.write(toSseFrame(envelope))

      request.on('close', () => {
        clearInterval(heartbeat)
        subscription.unsubscribe()
      })
      return
    }

    sendJson(response, 404, { error: 'not_found' })
  })
}
